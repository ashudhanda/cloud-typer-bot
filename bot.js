// Telegram surface of cloud-typer-bot: commands, the /start wizard, file
// uploads and the live run. Typing + heartbeat mechanics live in typer.js;
// waka.js talks to the hackatime/wakatime api. Boot order (health server
// first, bot last) is in server.js — this file only exports startBot().
const fs = require('fs');
const path = require('path');
const TelegramBot = require('node-telegram-bot-api');
const { TyperRun, OUT_DIR } = require('./typer');

// Trimmed like OWNER_ID below: a token pasted into render's env form with
// a stray space/newline failed telegram auth on every poll, and a
// whitespace-only value counted as "set" so the missing-token guard in
// startBot() never fired.
const TOKEN = String(process.env.BOT_TOKEN || '').trim();
const OWNER_ID = String(process.env.OWNER_ID || '').trim();

// hard cap on uploaded source files — keeps memory bounded and matches the
// "1MB max" the bot's own messages and the README promise.
const MAX_UPLOAD_BYTES = 1024 * 1024;

// hard cap on how many files can sit in the queue — each queued file holds
// up to 1MB of text in memory, so an uncapped queue lets a bulk upload grow
// past the free instance's RAM; 25 files is far more than a run ever needs.
// Enforced at both intake points (document upload and pasted code) so the
// cap can't be dodged by pasting instead of uploading.
const MAX_QUEUE_FILES = 25;

let bot = null;
let currentRun = null;
let queue = []; // [{ content, fileName }] — send as many files as you like, they stack up
// Mid-wizard state for the /start flow. The steps run: duration → mode →
// speed → project → confirm (with customDur/customProj detours in between),
// and every chatId in here is waiting on an inline button or a free-text reply.
// Entries expire after 30 min: a wizard resumed hours later would confirm a
// run against a queue that has long since changed, so getPending() treats a
// stale entry as gone (the proj:/go: stale-button guards then expire it).
const WIZARD_TTL_MS = 30 * 60 * 1000;
const pending = new Map(); // chatId -> { step, at, durationMin, mode, speed, project }
function getPending(chatId) {
  const p = pending.get(chatId);
  if (!p) return undefined;
  if (Date.now() - (p.at || 0) > WIZARD_TTL_MS) {
    pending.delete(chatId);
    return undefined;
  }
  return p;
}
function setPending(chatId, p) {
  p.at = Date.now();
  pending.set(chatId, p);
  // prune stale entries: getPending() only expires the entry being read, so
  // a wizard abandoned mid-flow would otherwise sit in the map forever —
  // one small object per abandoned wizard, accumulating over months of
  // uptime. The sweep rides on the write that already happened, so it costs
  // one map scan per wizard step and needs no timer.
  for (const [id, entry] of pending) {
    if (Date.now() - (entry.at || 0) > WIZARD_TTL_MS) pending.delete(id);
  }
}

// The bot is deliberately wide open until OWNER_ID is set — otherwise /id
// (the way you learn your chat id) would have no way to run on first boot.
// Once set, every command, upload and callback below refuses non-owner ids.
/**
 * Owner gate for every handler below. Returns true for any chat while
 * OWNER_ID is unset (the bot is unlocked on first boot so /id can run),
 * and only for the matching chat id once OWNER_ID is set.
 *
 * @param {number|string} chatId Telegram chat id of the sender
 * @returns {boolean} true when the sender may use the bot
 */
function isOwner(chatId) {
  if (!OWNER_ID) return true; // unlocked until OWNER_ID is set
  return String(chatId) === OWNER_ID;
}

// One project-name rule for both entry points below (the proj: quick-pick
// buttons and the free-text custom name): lowercased, stripped to letters /
// digits / dash / underscore / space. The trim matters: a crafted proj:
// button carrying only spaces ('proj:   ') used to survive as a blank
// project name, because a whitespace-only string is truthy and skipped the
// || 'myproject' fallback — trim first so it falls back like any other
// empty name. Exported for the tests in test/app.test.js.
function sanitizeProjectName(raw) {
  // Collapse runs of spaces and cap the length: a free-text custom name
  // can be a whole 4096-char telegram message, which would otherwise ride
  // into every heartbeat's entity path and overflow the confirm screen.
  // 50 chars is far more than any real project name needs; trim again
  // after the cap so it never ends on a dangling space.
  return String(raw || '').trim().toLowerCase().replace(/[^a-z0-9\-_ ]/g, '')
    .replace(/ {2,}/g, ' ').slice(0, 50).trim() || 'myproject';
}

// the second step of the /start wizard: realtime vs instant as inline buttons
function modeKeyboard() {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: '⏱ realtime (types live, safest)', callback_data: 'mode:realtime' }],
        [{ text: '⚡ instant (backfills now, top-up only)', callback_data: 'mode:instant' }],
      ],
    },
  };
}

// one-line queue recap reused by /start, /queue and the confirm screen, e.g.
// "2 files (12,340 chars) — app.js, style.css"
// Telegram caps messages at 4096 chars, and this recap goes out on /start,
// /queue, the confirm screen and every upload reply — a long queue of
// long-named files would otherwise push it over the limit, and the send
// would fail silently via safeSend, stalling the wizard with no feedback.
// So names are listed only while they fit in a ~3000-char budget (each name
// also capped at 150 chars), and the rest are counted, not listed.
function queueSummary() {
  // Empty queue — reachable when /clearqueue lands mid-wizard, between
  // /start and the project tap: the confirm screen used to read
  // "0 file (0 chars) — ", a dangling dash and a wrong singular. Say so
  // plainly instead. Every other caller guards non-empty, so this only
  // ever shows on the confirm screen.
  if (!queue.length) return 'queue is empty';
  const total = queue.reduce((s, f) => s + f.content.length, 0);
  const BUDGET = 3000;
  const shown = [];
  let used = 0;
  for (const f of queue) {
    // Slice by code point, not UTF-16 unit (same rule as typer.js): a
    // plain slice can split an emoji's surrogate pair and leave a lone
    // half that renders as � in the recap.
    const name = f.fileName.length > 150 ? [...f.fileName].slice(0, 147).join('') + '…' : f.fileName;
    const piece = (shown.length ? ', ' : '') + name;
    if (used + piece.length > BUDGET && shown.length) break;
    shown.push(name);
    used += piece.length;
  }
  const rest = queue.length - shown.length;
  const names = shown.join(', ') + (rest ? ` … +${rest} more` : '');
  return `${queue.length} file${queue.length > 1 ? 's' : ''} (${total.toLocaleString()} chars) — ${names}`;
}

/**
 * Start Telegram long-polling. Guards on BOT_TOKEN (logs and returns
 * without polling when unset, so the health server in server.js still
 * stays up); registers every command, upload, callback and free-text
 * handler above, then hands the live run to the /start wizard. Called
 * once, last, from server.js after the health server binds its port.
 */
function startBot() {
  if (!TOKEN) {
    console.error('BOT_TOKEN missing — set it in env vars');
    return;
  }
  bot = new TelegramBot(TOKEN, { polling: true });
  bot.on('polling_error', (e) => console.error('polling error:', e.message));
  // TelegramBot is an EventEmitter: an 'error' event with no listener
  // throws and takes the health server down with the bot. Log it like a
  // polling error instead — same last-resort posture as server.js.
  bot.on('error', (e) => console.error('bot error:', e && e.message ? e.message : e));

  // Fire-and-forget send for the sync command handlers below (/id, /help,
  // /start, /queue, /clearqueue, /name, /status): those handlers can't await,
  // so a bare sendMessage rejection used to surface as an unhandled rejection
  // and crash the whole process on a Telegram API hiccup — log it instead.
  // It is also used for the last message of the async handlers (/stop,
  // /getfile, the document-upload failure notice, the free-text replies and
  // showConfirm): those sends sit outside any try/catch, so awaiting them
  // directly has the same crash risk — the callback handler and launchRun
  // keep awaiting sendMessage directly because their try/catch already
  // covers failures.
  const safeSend = (chatId, text, opts) =>
    bot.sendMessage(chatId, text, opts).catch((e) => console.error('send failed:', e.message));

  // /id: replies with the sender's chat id — the number that goes into
  // OWNER_ID to lock the bot down. Works even while the bot is unlocked.
  // Anchored (^... \b): unanchored patterns also fired on ordinary text
  // that merely mentioned a command, e.g. "check /start for me".
  bot.onText(/^\/id\b/, (msg) => {
    safeSend(msg.chat.id, `your chat id: ${msg.chat.id}`);
  });

  bot.onText(/^\/help\b/, (msg) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    safeSend(chatId,
      'commands:\n' +
        '/start — configure + launch a run\n' +
        '/status — live progress\n' +
        '/stop — end run, get the partial file\n' +
        '/getfile — download the typed files (the current run first, else the 5 newest in out/)\n' +
        '/queue — see what\'s loaded\n' +
        '/clearqueue — drop all loaded files\n' +
        '/name <file> — rename the last loaded file\n' +
        '/id — your chat id (for OWNER_ID)\n' +
        '/help — this list\n\n' +
        'flow: send files one by one (they stack up) → /start → duration → mode → speed → project → ▶ start. one total duration is split across the files by size.'
    );
  });

  bot.onText(/^\/start\b/, (msg) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    if (!OWNER_ID) {
      safeSend(chatId, '⚠ bot is unlocked — anyone who finds it can use it. send /id, put that number in the OWNER_ID env var, redeploy.');
    }
    if (currentRun && !currentRun.done) {
      safeSend(chatId, 'a run is already active. /status to check, /stop to end it.');
      return;
    }
    if (!queue.length) {
      safeSend(chatId, 'send me the code first — upload files (html/css/js anything) or paste code (min 200 chars). send as many as you like, they stack up.');
      return;
    }
    askDuration(chatId);
  });

  bot.onText(/^\/queue\b/, (msg) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    if (!queue.length) {
      safeSend(chatId, 'queue is empty — send files or paste code.');
      return;
    }
    safeSend(chatId, `loaded: ${queueSummary()}\n\n/start to run, /clearqueue to reset.`);
  });

  bot.onText(/^\/clearqueue\b/, (msg) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    queue = [];
    safeSend(chatId, 'queue cleared. send fresh files when ready.');
    // clearing during confirm leaves a confirm screen listing files that
    // are no longer queued — same staleness as a rename/upload landing
    // mid-confirm, so re-send it (it now reads "queue is empty", and a
    // fresh upload re-sends it again with the true file list).
    const p = getPending(chatId);
    if (p && p.step === 'confirm') showConfirm(chatId, p);
  });

  bot.onText(/^\/name\s+(.+)/, (msg, match) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    if (!queue.length) {
      safeSend(chatId, 'no file loaded yet — upload or paste code first.');
      return;
    }
    const name = (match[1] || '').trim();
    // allowed: letters, digits, underscore, dot, dash, space (up to 80 chars) — anything
    // else (slashes, quotes, ..) is rejected so renamed files stay safe on disk
    // "." and ".." pass the character class above but are directory
    // references, not filenames — reject them explicitly, and "..." and
    // other all-dots names with them (same class, same problem: not a
    // usable filename, and Telegram rejects it as an attachment name).
    if (!/^[\w.\- ]{1,80}$/.test(name) || name === '.' || name === '..' || /^\.+$/.test(name)) {
      safeSend(chatId, 'weird name — keep it simple, like style.css');
      return;
    }
    queue[queue.length - 1].fileName = name; // renames the last added file
    safeSend(chatId, `renamed to ${name}\n\nloaded: ${queueSummary()}`);
    // a rename during confirm changes a name the confirm screen shows —
    // same staleness as a file landing mid-confirm, so re-send it.
    const p = getPending(chatId);
    if (p && p.step === 'confirm') showConfirm(chatId, p);
  });

  // Bare /name with no argument matches neither the handler above (it needs
  // "\s+(.+)") nor the free-text handler (it ignores "/" text), so it was
  // silently ignored — answer with the usage instead.
  bot.onText(/^\/name\s*$/, (msg) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    safeSend(chatId, 'usage: /name <file> — renames the last loaded file, e.g. /name style.css');
  });

  bot.onText(/^\/status\b/, (msg) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    if (!currentRun) {
      safeSend(chatId, 'no run yet. send files, then /start.');
      return;
    }
    const s = currentRun.status();
    const label = s.done ? (s.stopped ? '🛑 stopped' : '✅ finished') : '⏳ running';
    safeSend(chatId,
      `${label} — file ${Math.min(s.filesDone + (s.done ? 0 : 1), s.filesTotal)}/${s.filesTotal}: ${s.currentFile}\n` +
        `• overall: ${s.percent}% (${s.charsDone}/${s.charsTotal} chars)\n` +
        `• elapsed: ${s.elapsedMin} min${s.done ? '' : `  • eta: ~${s.etaMin} min`}\n` +
        `• heartbeats: ${s.heartbeatsSent} sent${s.heartbeatsFailed ? `, ${s.heartbeatsFailed} failed` : ''}\n` +
        `• mode: ${s.mode}  • project: ${s.project}`
    );
  });

  bot.onText(/^\/stop\b/, async (msg) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    if (!currentRun || currentRun.done) {
      safeSend(chatId, 'nothing running right now.');
      return;
    }
    currentRun.stop();
    const s = currentRun.status();
    // send whatever got typed in the current (partial) file
    try {
      // clamp fileIndex: it can point one past the last file in the gap
      // between a file finishing (onFileDone) and finish() marking the run
      // done — same clamp as typer.js's fireHeartbeat.
      const f = currentRun.files[Math.min(currentRun.fileIndex, currentRun.files.length - 1)];
      if (f && fs.existsSync(f.outPath) && fs.statSync(f.outPath).size > 0) {
        await bot.sendDocument(chatId, f.outPath, { caption: 'partial (stopped mid-file)' }, { filename: f.fileName });
      }
    } catch {} // best-effort: a failed file send must not break the stop flow
    safeSend(
      chatId,
      // clamp: filesDone + 1 can overshoot filesTotal when the last file
      // finished just before the stop landed (same clamp as /status).
      `🛑 stopped at ${s.percent}% overall (file ${Math.min(s.filesDone + 1, s.filesTotal)}/${s.filesTotal}). completed files were already delivered. heartbeats sent so far (${s.heartbeatsSent}) stay on the dashboard.`
    );
  });

  bot.onText(/^\/getfile\b/, async (msg) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    let sent = 0;
    if (currentRun) {
      for (const f of currentRun.files) {
        try {
          if (fs.existsSync(f.outPath) && fs.statSync(f.outPath).size > 0) {
            await bot.sendDocument(chatId, f.outPath, {}, { filename: f.fileName });
            sent += 1;
          }
        } catch {} // best-effort: skipped files just lower the sent count
      }
    }
    if (!sent) {
      // fall back to the newest files in the out dir. Dirent.isFile() skips
      // the first statSync, and one shared stat per file feeds both the size
      // filter and the mtime sort — the old chain stat'ed every file 3+ times.
      // Wrapped: out/ is created at boot but can be deleted at runtime, and
      // an uncaught readdirSync throw here would kill the handler. A stat
      // failure on ONE file (deleted between readdir and stat) used to throw
      // out of the map and wipe the whole fallback list via the catch below
      // — so one vanished file answered "no file yet" even with files
      // present. Stat each entry on its own and skip the unreadable ones.
      let files = [];
      try {
        files = fs
          .readdirSync(OUT_DIR, { withFileTypes: true })
          .filter((d) => d.isFile())
          .map((d) => {
            const p = path.join(OUT_DIR, d.name);
            try {
              return { p, st: fs.statSync(p) };
            } catch {
              return null;
            }
          })
          .filter((e) => e && e.st.size > 0)
          .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
          .map((e) => e.p);
      } catch {
        files = [];
      }
      // cap at the 5 newest files — a big out/ dir should never spam the chat.
      // captions name each fallback file: without them a chat full of
      // timestamped out/ filenames is hard to tell apart.
      for (const f of files.slice(0, 5)) {
        try {
          const caption = path.basename(f);
          await bot.sendDocument(chatId, f, { caption }, { filename: caption });
          sent += 1;
        } catch {} // best-effort, same as above
      }
    }
    if (!sent) safeSend(chatId, 'no file yet — load files and /start a run first.');
  });

  // incoming source as a file upload — stacks into the queue. Validation
  // notices below go through safeSend, not await: a Telegram hiccup while
  // reporting "file too big" would otherwise land in the catch and misreport
  // the outcome as "could not read that file" (the file itself is already
  // queued by then, so the error would be wrong as well as unhelpful).
  bot.on('document', async (msg) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    // fail fast before the download: a full queue would reject the file
    // after fetching it anyway, and the download is the slow part.
    if (queue.length >= MAX_QUEUE_FILES) {
      safeSend(chatId, 'queue is full (25 files max) — /start a run or /clearqueue to make room.');
      return;
    }
    try {
      if (msg.document.file_size && msg.document.file_size > MAX_UPLOAD_BYTES) {
        safeSend(chatId, 'file too big (1MB max) — code files should be tiny.');
        return;
      }
      // getFileLink is a plain api call with no timeout of its own — a
      // stalled telegram api would hang this handler (and the queue) the
      // same way the download used to before its 30s abort below, so race
      // it against the same 30s cap. The timer is cleared on settle: the
      // race already swallows a late settle from the losing side, but the
      // timer itself must not linger.
      let linkTimeout;
      let link;
      try {
        link = await Promise.race([
          bot.getFileLink(msg.document.file_id),
          new Promise((_, reject) => {
            linkTimeout = setTimeout(() => reject(new Error('file link timed out')), 30000);
          }),
        ]);
      } finally {
        clearTimeout(linkTimeout);
      }
      // Telegram file links can stall — abort after 30s instead of hanging
      // the handler (and the queue) on a dead download. The outer catch
      // already reports the failure to the chat. The timer covers the body
      // read too, not just the fetch: fetch resolves once the headers land,
      // so clearing it there left a stalled res.text() hanging forever.
      const dlCtrl = new AbortController();
      const dlTimer = setTimeout(() => dlCtrl.abort(), 30000);
      let text;
      try {
        const res = await fetch(link, { signal: dlCtrl.signal });
        // fetch() only throws on network failure, not on HTTP errors — without
        // this check a 404/expired link body would be queued as "code".
        if (!res.ok) throw new Error(`file download failed: ${res.status}`);
        // Refuse a body the server already says is over the cap instead of
        // buffering it first — a multi-megabyte download would otherwise sit
        // in memory (as text) before the byte check below ever runs. A missing
        // header just falls through to that check.
        const declaredBytes = Number(res.headers?.get?.('content-length'));
        if (Number.isFinite(declaredBytes) && declaredBytes > MAX_UPLOAD_BYTES) {
          safeSend(chatId, 'file too big (1MB max) — code files should be tiny.');
          return;
        }
        text = await res.text();
      } finally {
        clearTimeout(dlTimer);
      }
      // the file_size check above trusts Telegram's declared size — enforce
      // the same 1MB cap on the bytes actually received, so a file whose
      // declared size is missing or wrong can't queue megabytes of text.
      // Byte length, not string length: a file of multi-byte characters can
      // be far over 1MB on disk while its char count stays under the cap.
      if (Buffer.byteLength(text) > MAX_UPLOAD_BYTES) {
        safeSend(chatId, 'file too big (1MB max) — code files should be tiny.');
        return;
      }
      // an empty file types nothing but still burns a run slot and a
      // "file done" delivery — reject it here instead of queueing it. A
      // whitespace-only file is the same non-code (spaces and newlines
      // still "type", but the run burns its duration on nothing), so the
      // trim check covers both.
      if (!text.trim().length) {
        safeSend(chatId, 'that file is empty — send a file with some code in it.');
        return;
      }
      // NUL bytes mean binary, not code — a photo or zip queued as "code"
      // would type unreadable bytes and burn the run's duration on garbage.
      if (text.includes('\0')) {
        safeSend(chatId, 'that looks like a binary file, not code — send a plain text/code file.');
        return;
      }
      // sanitize the telegram-provided filename — it could contain slashes or
      // "..", which would walk out of out/ when typer.js builds the outPath.
      // basename keeps normal names ("style.css") exactly as-is.
      let safeName = path.basename(msg.document.file_name || 'uploaded-code.txt').trim() || 'uploaded-code.txt';
      // Same dots-only / over-long guard as typer.js's constructor (which
      // re-checks for direct users): '..' is not a usable filename, and a
      // ~300-char name makes the timestamped outPath exceed the 255-byte
      // filesystem limit, so the run's first write dies ENAMETOOLONG.
      // Cap at 100 chars, keeping a short extension (dashboard language).
      if (/^\.+$/.test(safeName)) safeName = 'uploaded-code.txt';
      if (safeName.length > 100) {
        const ext = path.extname(safeName);
        const keep = ext.length <= 10 ? ext : '';
        // Slice by code point, not UTF-16 unit (same rule as typer.js's
        // constructor): a plain slice can split an emoji's surrogate pair
        // and queue a name with a lone half that renders as �.
        safeName = [...safeName].slice(0, 100 - keep.length).join('') + keep;
      }
      // The cap above counts UTF-16 units, not bytes: 100 three-byte
      // characters are ~300 bytes, so the timestamped outPath still blew
      // the 255-byte filesystem limit and the first write died
      // ENAMETOOLONG. Trim whole code points until the name fits 100
      // bytes too (extension kept, same as above).
      if (Buffer.byteLength(safeName) > 100) {
        const ext = path.extname(safeName);
        const keep = ext.length <= 10 ? ext : '';
        let stem = keep ? safeName.slice(0, -keep.length) : safeName;
        while (stem && Buffer.byteLength(stem + keep) > 100) stem = [...stem].slice(0, -1).join('');
        safeName = (stem || 'uploaded-code') + (keep || '.txt');
      }
      // Re-check the cap at push time: the fail-fast check above ran before
      // the async download, so concurrent uploads could all pass it at 24
      // files and then all push, growing the queue past the cap (each file
      // holds up to 1MB of text in memory). The download was not wasted
      // work to guard against — correctness of the cap comes first here.
      if (queue.length >= MAX_QUEUE_FILES) {
        safeSend(chatId, 'queue is full (25 files max) — /start a run or /clearqueue to make room.');
        return;
      }
      queue.push({ content: text, fileName: safeName });
      const busy = currentRun && !currentRun.done;
      // name the sanitized file that was actually queued, not the raw
      // telegram name — with a hostile name ("../../evil.js") the reply
      // used to show the raw path while the queue held "evil.js".
      const p = getPending(chatId);
      if (p && p.step === 'confirm') {
        // the confirm screen already listed the old queue — a run launched
        // from it would silently include this file, so re-send the confirm
        // with the true file list instead of letting the stale screen stand.
        safeSend(
          chatId,
          `added ${safeName} (${text.length} chars)\nloaded: ${queueSummary()}\n\nconfirm screen updated below — check the files, then ▶ start.`
        );
        await showConfirm(chatId, p);
      } else {
        safeSend(
          chatId,
          `added ${safeName} (${text.length} chars)\nloaded: ${queueSummary()}${busy ? '\n\n(a run is active — these will be used for the next one)' : '\n\n/start when ready, /clearqueue to reset.'}`
        );
      }
    } catch {
      // safeSend: this notice sits outside any try — a failed send here
      // would otherwise surface as an unhandled rejection and crash the bot.
      safeSend(chatId, 'could not read that file — send a plain text/code file.');
    }
  });

  // Photos get a hint, not silence: a screenshot of code sent as a photo
  // (the natural first try on mobile) used to vanish with no reply at
  // all, which reads as "the bot is broken". Point at the two inputs
  // that do work — a file/document upload or a 200+ char paste.
  bot.on('photo', (msg) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    safeSend(chatId, 'that came through as a photo, so I can\'t read the code in it — send it as a file (attach → file/document) or paste the code as text (200+ chars).');
  });

  // Same hint for the other non-code media types: a sticker, video or
  // voice note sent by mistake used to get the same silence as a photo
  // did, which reads as a dead bot. One shared reply, like the photo one.
  for (const kind of ['sticker', 'video', 'video_note', 'animation', 'voice', 'audio']) {
    bot.on(kind, (msg) => {
      const chatId = msg.chat.id;
      if (!isOwner(chatId)) return;
      safeSend(chatId, 'I can only read code sent as a file (attach → file/document) or pasted as text (200+ chars) — that one I can\'t use.');
    });
  }

  // inline button flow
  bot.on('callback_query', async (q) => {
    // Inline-message callbacks carry no q.message — without this guard the
    // chatId read below throws outside the try and the handler dies.
    if (!q.message) {
      bot.answerCallbackQuery(q.id).catch(() => {});
      return;
    }
    const chatId = q.message.chat.id;
    if (!isOwner(chatId)) {
      // answer so the button stops spinning — the early return skips the
      // answerCallbackQuery at the end of the handler.
      bot.answerCallbackQuery(q.id).catch(() => {});
      return;
    }
    // callbacks resume the /start wizard from the pending map — if the bot
    // restarted mid-wizard the map is empty and we start from a blank slate
    const p = getPending(chatId) || {};
    const data = q.data || '';

    try {
      if (data.startsWith('dur:')) {
        if (data === 'dur:custom') {
          p.step = 'customDur';
          setPending(chatId, p);
          await bot.sendMessage(chatId, 'type the total duration in minutes (e.g. 300 for 5h) — it gets split across the queued files by size:');
        } else {
          const raw = data.slice(4);
          const mins = parseInt(raw, 10);
          // callback_data is owner-only, but a stale or hand-crafted button
          // can still carry a non-number — NaN here would only surface
          // later as a failed launch, so reject it at the source instead.
          // Same for absurd values: the wizard caps custom durations at
          // 840 min (14h max), and parseInt('120abc') is 120, so require
          // clean digits inside the cap — a button above it can only be
          // crafted, never one the wizard itself sent. The 15-min floor
          // matches the custom-duration entry below: without it a crafted
          // dur:1 button launched a run the wizard would never offer.
          if (!/^\d+$/.test(raw) || !Number.isFinite(mins) || mins < 15 || mins > 840) {
            await bot.sendMessage(chatId, 'that duration button looks stale — /start to pick a duration again.');
          } else {
            p.durationMin = mins;
            p.step = 'mode';
            setPending(chatId, p);
            await bot.sendMessage(chatId, `duration: ${p.durationMin} min total\n\npick mode:`, modeKeyboard());
          }
        }
      } else if (data.startsWith('mode:')) {
        // Stale-button guard, same as proj: below: the mode keyboard is only
        // sent after a duration is picked, so a mode tap with no duration
        // means the wizard expired (restart or 30-min TTL) — expire it now
        // instead of walking the user through speed and project first and
        // only telling them at the confirm screen.
        const mode = data.slice(5);
        if (p.durationMin == null) {
          pending.delete(chatId);
          await bot.sendMessage(chatId, 'that button is from an old wizard (the bot restarted since) — /start to begin again.');
        } else if (mode !== 'realtime' && mode !== 'instant') {
          // callback_data is owner-only, but a stale or hand-crafted button can
          // still carry an unknown mode — TyperRun.start() would only reject it
          // at launch, after the confirm screen, so reject it at the source
          // like the dur: branch does (same for spd: below).
          await bot.sendMessage(chatId, 'that mode button looks stale — /start to pick a mode again.');
        } else {
          p.mode = mode;
          p.step = 'speed';
          setPending(chatId, p);
          await bot.sendMessage(chatId, 'typing speed:', {
            reply_markup: {
              inline_keyboard: [
                [
                  { text: '🐢 slow', callback_data: 'spd:slow' },
                  { text: '🚶 normal', callback_data: 'spd:normal' },
                  { text: '🏃 fast', callback_data: 'spd:fast' },
                ],
              ],
            },
          });
        }
      } else if (data.startsWith('spd:')) {
        // Same stale-button guard as mode: above — the speed keyboard is only
        // sent after a mode is picked, so a speed tap with no duration/mode
        // means the wizard expired; expire it now instead of walking on to
        // the project step first.
        const speed = data.slice(4);
        if (p.durationMin == null || !p.mode) {
          pending.delete(chatId);
          await bot.sendMessage(chatId, 'that button is from an old wizard (the bot restarted since) — /start to begin again.');
        } else if (speed !== 'slow' && speed !== 'normal' && speed !== 'fast') {
          await bot.sendMessage(chatId, 'that speed button looks stale — /start to pick a speed again.');
        } else {
          p.speed = speed;
          p.step = 'project';
          setPending(chatId, p);
          await bot.sendMessage(chatId, 'project name (shows on the dashboard):', {
            reply_markup: {
              inline_keyboard: [
                [
                  { text: 'webos', callback_data: 'proj:webos' },
                  { text: 'eswebsite', callback_data: 'proj:eswebsite' },
                ],
                [{ text: 'custom', callback_data: 'proj:custom' }],
              ],
            },
          });
        }
      } else if (data.startsWith('proj:')) {
        // Stale-button guard: after a restart the pending map is empty, so
        // an old project button arrives with no duration/mode/speed. Letting
        // it through would confirm a run with undefined options (see the
        // go:start guard below), so expire the wizard instead.
        if (p.durationMin == null || !p.mode || !p.speed) {
          pending.delete(chatId);
          await bot.sendMessage(chatId, 'that button is from an old wizard (the bot restarted since) — /start to begin again.');
        } else if (data === 'proj:custom') {
          p.step = 'customProj';
          setPending(chatId, p);
          await bot.sendMessage(chatId, 'type the project name:');
        } else {
          // sanitize a hand-crafted project button exactly like a typed
          // custom name (same helper) — the two real buttons are already
          // clean, so this only bites on crafted callbacks, which would
          // otherwise smuggle arbitrary text into the dashboard project name.
          p.project = sanitizeProjectName(data.slice(5));
          await showConfirm(chatId, p);
        }
      } else if (data === 'go:start') {
        // Same stale-button guard as the proj: branch: a ▶ start tapped on
        // a pre-restart confirm screen has step !== 'confirm' (or an empty
        // pending entry), and launching it would build a TyperRun with
        // undefined duration/mode/speed. Expire it instead of launching.
        if (p.step !== 'confirm') {
          pending.delete(chatId);
          await bot.sendMessage(chatId, 'that start button is from an old wizard (the bot restarted since) — /start to begin again.');
        } else {
          await launchRun(chatId, p);
        }
      } else if (data === 'go:cancel') {
        pending.delete(chatId);
        await bot.sendMessage(chatId, 'cancelled. /start to begin again.');
      }
    } catch (e) {
      console.error('callback error:', e);
    }
    // every callback_query must be answered or the inline button keeps its
    // loading spinner — the empty catch covers races where it already timed out.
    bot.answerCallbackQuery(q.id).catch(() => {});
  });

  // free-text: custom duration, custom project, or pasted source code
  bot.on('message', async (msg) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    // Skip commands only, not every '/'-led text: pasted code routinely
    // starts with a // or /* comment, and the old startsWith('/') check
    // silently dropped those pastes (no queue reply, no error — the code
    // just vanished). The onText handlers above are anchored to real
    // commands, so command-like text (/ + a letter) is the only thing to
    // skip here; a paste starting with a regex literal (/foo/.test(...))
    // still reads as a command, the same ambiguity Telegram itself has.
    if (!msg.text || /^\/[a-zA-Z]/.test(msg.text)) return;
    const p = getPending(chatId);

    if (p && p.step === 'customDur') {
      const text = msg.text.trim();
      const mins = parseInt(text, 10);
      // parseInt('300abc') is 300 — require clean digits so a trailing
      // unit or typo can't silently pass as a valid duration.
      if (!/^\d+$/.test(text) || !Number.isFinite(mins) || mins < 15 || mins > 840) {
        safeSend(chatId, 'give a number between 15 and 840 (14h max — keep it human).');
        return;
      }
      p.durationMin = mins;
      p.step = 'mode';
      setPending(chatId, p);
      safeSend(chatId, `duration: ${mins} min total\n\npick mode:`, modeKeyboard());
      return;
    }

    if (p && p.step === 'customProj') {
      // same sanitizer as the proj: buttons above — one rule, not two copies
      // that can drift (the button copy used to skip the trim).
      p.project = sanitizeProjectName(msg.text);
      await showConfirm(chatId, p);
      return;
    }

    // Anything shorter falls through silently: a short free-text message is
    // most likely a chat reply, not code, so it is ignored rather than
    // queued — only 200+ char pastes become files. A 200+ char paste of
    // only whitespace is the same non-code (see the empty-file rejection
    // in the document handler), so it falls through silently too.
    if (msg.text.length >= 200 && msg.text.trim().length) {
      // 200 chars is the "real code" floor from the README — anything shorter
      // is probably a chat reply, not a file worth queueing for typing.
      // Same 25-file cap as the document upload: pastes bypass that path,
      // so they need the same guard or the cap is trivially dodged.
      if (queue.length >= MAX_QUEUE_FILES) {
        safeSend(chatId, 'queue is full (25 files max) — /start a run or /clearqueue to make room.');
        return;
      }
      queue.push({ content: msg.text, fileName: 'pasted-code.txt' });
      const busy = currentRun && !currentRun.done;
      const p = getPending(chatId);
      if (p && p.step === 'confirm') {
        // same staleness as the document upload above: the confirm screen
        // listed the old queue, so re-send it with this paste included.
        safeSend(
          chatId,
          `got it — ${msg.text.length} chars added as pasted-code.txt (use /name style.css to rename — the extension sets the language on the dashboard).\nloaded: ${queueSummary()}\n\nconfirm screen updated below — check the files, then ▶ start.`
        );
        await showConfirm(chatId, p);
      } else {
        safeSend(
          chatId,
          `got it — ${msg.text.length} chars added as pasted-code.txt (use /name style.css to rename — the extension sets the language on the dashboard).\nloaded: ${queueSummary()}${busy ? '\n\n(a run is active — these will be used for the next one)' : '\n\n/start when ready.'}`
        );
      }
    }
  });

  // the "~N heartbeats" number is just duration / 117s. typer.js's actual
  // heartbeat jitter window is 105–135s (midpoint 120s), so 117s lands within
  // a beat or two of the real count, leaning slightly high rather than low.
  async function showConfirm(chatId, p) {
    p.step = 'confirm';
    setPending(chatId, p);
    const hrs = (p.durationMin / 60).toFixed(1);
    const beats = Math.round((p.durationMin * 60) / 117);
    // safeSend, not await: showConfirm is also reached from the free-text
    // message handler, which has no try/catch — awaiting this send there
    // would crash the process on a Telegram hiccup (same for the callback
    // path, where the send is the last action of its branch anyway).
    safeSend(
      chatId,
      `ready:\n• files: ${queueSummary()}\n• duration: ${hrs}h total (split by file size)\n• mode: ${p.mode}\n• speed: ${p.speed}\n• project: ${p.project}\n• ~${beats} heartbeats will be sent\n\nstart?`,
      {
        reply_markup: {
          inline_keyboard: [
            [
              { text: '▶ start', callback_data: 'go:start' },
              { text: '❌ cancel', callback_data: 'go:cancel' },
            ],
          ],
        },
      }
    );
  }

  // Launch a run from the wizard's confirmed pending state. Guards against
  // a run already active and an emptied queue, then hands the queued files
  // to a new TyperRun wired with onFileDone (delivers each finished file to
  // the chat) and onFinish (posts the run summary). The queue rebind below
  // is deliberate — see the inline comment there.
  async function launchRun(chatId, p) {
    if (currentRun && !currentRun.done) {
      await bot.sendMessage(chatId, 'already running. /stop first.');
      return;
    }
    if (!queue.length) {
      await bot.sendMessage(chatId, 'queue is empty — send files first.');
      return;
    }
    pending.delete(chatId);
    const filesForRun = queue;
    // rebind, don't clear: the active run takes the old queue, and anything
    // uploaded mid-run lands in the fresh array for the NEXT run instead.
    queue = [];
    currentRun = new TyperRun({
      files: filesForRun,
      project: p.project,
      durationMin: p.durationMin,
      mode: p.mode,
      speed: p.speed,
      onFileDone: async (run, fi) => {
        const f = run.files[fi];
        try {
          await bot.sendDocument(chatId, f.outPath, { caption: `✅ file ${fi + 1}/${run.files.length} done: ${f.fileName}` }, { filename: f.fileName });
        } catch {} // best-effort: the file is safe in out/ even if telegram delivery fails
      },
      onFinish: async (run) => {
        const s = run.status();
        try {
          await bot.sendMessage(
            chatId,
            `✅ run complete — ${s.filesTotal} file${s.filesTotal > 1 ? 's' : ''} typed\n• heartbeats sent: ${s.heartbeatsSent}${s.heartbeatsFailed ? ` (failed: ${s.heartbeatsFailed})` : ''}\n• project: ${s.project}\n• mode: ${s.mode}\n\nsend more files and /start for the next run.`
          );
        } catch {} // best-effort: finish() calls this fire-and-forget, so a
        // failed summary send must not surface as an unhandled rejection
      },
    });
    try {
      // The instant notice goes out BEFORE start(): instant mode backfills
      // in one awaited bulk sync, so after start() the run is already done
      // and onFinish has already posted "run complete" — sending it after
      // would announce a run that already finished. Realtime runs on
      // timers, so its notice still goes out after start() returns.
      if (p.mode === 'instant') {
        await bot.sendMessage(chatId, '⚡ instant run — backfilling heartbeats now, files land in a few seconds...');
      }
      await currentRun.start();
    } catch (e) {
      // the failed run never started: drop it, or /start stays wedged on "a
      // run is already active" until a /stop — and hand the files back to
      // the queue, since the launch above already consumed them (anything
      // uploaded while the launch was in flight stays queued behind them).
      currentRun = null;
      queue = filesForRun.concat(queue);
      await bot.sendMessage(chatId, `run failed to start: ${e.message || e}`);
      return;
    }
    // The realtime notice goes out AFTER start() — but it must not sit
    // inside the try above: start() already armed the timers, so a failed
    // notice send would otherwise take the launch-failure path, null the
    // run and restore the queue while the run keeps typing in the
    // background — orphaned, unstoppable via /stop, and /start would launch
    // a second run on top of it. Best-effort instead: if Telegram hiccups
    // here the run still lives and /status still sees it.
    if (p.mode !== 'instant') {
      safeSend(
        chatId,
        `⏱ realtime run started — typing ${filesForRun.length} file${filesForRun.length > 1 ? 's' : ''} over ~${(p.durationMin / 60).toFixed(1)}h. each file arrives here as it finishes. /status anytime, /stop to end early.`
      );
    }
  }

  // the first step of the /start wizard: preset durations (2h-10h) as inline
  // buttons, or a free-text prompt for a custom minute count (dur:custom).
  function askDuration(chatId) {
    setPending(chatId, { step: 'duration' });
    safeSend(chatId, `loaded: ${queueSummary()}\n\npick total duration:`, {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '2h', callback_data: 'dur:120' },
            { text: '4h', callback_data: 'dur:240' },
            { text: '6h', callback_data: 'dur:360' },
          ],
          [
            { text: '8h', callback_data: 'dur:480' },
            { text: '10h', callback_data: 'dur:600' },
          ],
          [{ text: 'custom (minutes)', callback_data: 'dur:custom' }],
        ],
      },
    });
  }

  console.log('telegram bot polling started');
}

module.exports = { startBot, sanitizeProjectName };
