const fs = require('fs');
const path = require('path');
const waka = require('./waka');

// Typed output lands here: one timestamped file per queued source file,
// named so reruns never overwrite earlier runs. Created at require time so
// the bot's /getfile fallback can always list it, even before any run.
const OUT_DIR = path.join(__dirname, 'out');
if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

// pace multiplies the base per-char delay: 1.0 = normal, above 1 = slower,
// below 1 = faster. picking 'slow' simply stretches the same run over ~1.35x
// the inter-char pauses — duration and heartbeat cadence are untouched.
const SPEED_PROFILES = {
  slow: { pace: 1.35 },
  normal: { pace: 1.0 },
  fast: { pace: 0.7 },
};

// uniform random float in [min, max) — every pacing jitter below (typing
// pauses, heartbeat intervals, break lengths) flows through this one helper.
const rand = (min, max) => min + Math.random() * (max - min);

class TyperRun {
  /**
   * Build a run from the bot's wizard options. Normalizes each queued file
   * (see the inline comment below) and snapshots the run config; timers
   * and tallies start empty until start() is called.
   *
   * @param {object} opts
   * @param {Array<{content: string, fileName: string}>} opts.files queued source files
   * @param {string} [opts.project] dashboard project name (or DEFAULT_PROJECT env, else 'myproject')
   * @param {number} opts.durationMin total run duration in minutes
   * @param {string} opts.mode 'realtime' | 'instant'
   * @param {string} [opts.speed] 'slow' | 'normal' | 'fast' (unknown names fall back to normal)
   * @param {Function} [opts.onFileDone] called with (run, fileIndex) per finished file
   * @param {Function} [opts.onFinish] called with (run) when the run completes
   */
  constructor(opts) {
    // A missing options object used to throw a bare TypeError on
    // opts.files below; default it so start() rejects the run with its
    // own clear 'no files queued' error instead — the same
    // never-throw-raw posture as waka's payload guards, for direct
    // TyperRun users.
    opts = opts || {};
    // Normalize each queued file up front: \r\n and lone \r -> \n so char math
    // matches the content we type and send (a lone-\r file used to count as
    // one line, so every heartbeat reported line 1 with a runaway cursor);
    // precompute line-start offsets so lineInfo() can binary-search them
    // later; give every run a unique outPath (timestamp + random suffix) so
    // reruns never overwrite earlier files.
    // A non-array files value (a stray string/object from a direct caller)
    // used to throw a bare TypeError on .map, and a null entry threw on
    // f.content — treat both as "no usable file" so start() reports its
    // own clear 'no files queued' error instead.
    this.files = (Array.isArray(opts.files) ? opts.files : []).map((entry, fi) => {
      const f = entry || {};
      const content = String(f.content || '').replace(/\r\n?/g, '\n');
      const lineStarts = [0];
      for (let i = 0; i < content.length; i++) {
        if (content[i] === '\n') lineStarts.push(i + 1);
      }
      // basename up front, not just in the outPath below: the bot sanitizes
      // names at intake, but TyperRun is also usable directly — a fileName
      // like '../../../evil.js' would otherwise stay raw on the file record
      // and leak into /status, delivery captions and the sendDocument
      // filename (the outPath already stripped it, the rest did not).
      // Backslashes count as separators too: path.basename on linux leaves
      // 'dir\evil.js' untouched, and the name then reads as a subfolder in
      // the windows-style dashboard entity path.
      let fileName = path.basename(String(f.fileName || 'code.txt').split('\\').pop()).trim() || 'code.txt';
      // Dots-only names ('..', '...') survive basename but are not usable
      // filenames — they leak into /status, delivery captions and the
      // dashboard entity, and Telegram rejects them as attachment names
      // (the bot's /name handler already rejects them for the same reason).
      if (/^\.+$/.test(fileName)) fileName = 'code.txt';
      // Cap the length: the outPath prefixes a timestamp + index + random
      // suffix, so a ~300-char upload name pushed the basename past the
      // 255-byte filesystem limit and the first write died ENAMETOOLONG,
      // stopping the run. 100 chars leaves ample room; a short extension
      // is kept because it sets the dashboard language.
      if (fileName.length > 100) {
        const ext = path.extname(fileName);
        const keep = ext.length <= 10 ? ext : '';
        // Slice by code point, not UTF-16 unit: a plain slice can split a
        // surrogate pair (emoji names) and leave a lone half that renders
        // as � in /status, captions and the dashboard entity.
        fileName = [...fileName].slice(0, 100 - keep.length).join('') + keep;
      }
      // Same byte check as the bot's upload intake: the char cap counts
      // UTF-16 units, so 100 three-byte characters still made a ~314-byte
      // outPath basename and the first write died ENAMETOOLONG. Trim whole
      // code points until the name fits 100 bytes (extension kept).
      if (Buffer.byteLength(fileName) > 100) {
        const ext = path.extname(fileName);
        const keep = ext.length <= 10 ? ext : '';
        let stem = keep ? fileName.slice(0, -keep.length) : fileName;
        while (stem && Buffer.byteLength(stem + keep) > 100) stem = [...stem].slice(0, -1).join('');
        fileName = (stem || 'code') + (keep || '.txt');
      }
      return {
        content,
        fileName,
        lineStarts,
        totalLines: lineStarts.length,
        outPath: path.join(
          OUT_DIR,
          // The per-file index is part of the name on purpose: files in one
          // run are constructed within the same millisecond, so timestamp +
          // random suffix alone could collide (1-in-900 per pair) when two
          // files share a name — pasted code is always 'pasted-code.txt' —
          // and the second file's writes would silently overwrite the first.
          `${Date.now()}-${fi}-${Math.floor(rand(100, 999))}-${fileName}`
        ),
      };
    });
    // Same rule as the bot's intake (see bot.js sanitizeProjectName): a
    // project name with anything but letters/digits/dash/underscore/space
    // — or nothing but whitespace, which the || fallback below would miss
    // because a blank string is truthy — is not a usable dashboard project.
    // Normalized here too so a direct TyperRun user gets the same guarantee.
    // Same 50-char cap and space collapsing as the bot's
    // sanitizeProjectName, so a direct caller (or a huge DEFAULT_PROJECT)
    // can't push an unbounded name into every heartbeat either.
    this.project = String(opts.project || process.env.DEFAULT_PROJECT || 'myproject')
      .trim().toLowerCase().replace(/[^a-z0-9\-_ ]/g, '')
      .replace(/ {2,}/g, ' ').slice(0, 50).trim() || 'myproject';
    this.durationMin = opts.durationMin;
    this.mode = opts.mode; // 'realtime' | 'instant'
    // Unknown speed names fall back to normal — the wizard only offers known
    // ones, so this is just a safety net. hasOwn, not a bare lookup:
    // SPEED_PROFILES['constructor'] / ['__proto__'] resolve through
    // Object.prototype to truthy non-profiles with pace undefined, which
    // made baseDelay NaN and setTimeout(NaN) fire every burst immediately.
    this.speed = Object.hasOwn(SPEED_PROFILES, opts.speed)
      ? SPEED_PROFILES[opts.speed]
      : SPEED_PROFILES.normal;
    this.fileIndex = 0; // which file is being typed
    this.index = 0; // char index inside the current file
    this.heartbeatsSent = 0;
    this.heartbeatsFailed = 0;
    this.bulkDone = 0; // instant mode: beats attempted so far (status progress)
    this.bulkTotal = 0; // instant mode: beats to send in total
    this.startedAt = Date.now();
    this.done = false;
    this.stopped = false;
    this.timer = null;
    this.hbTimer = null;
    // typeof, not just truthiness: a non-function value (a stray string or
    // options object) is truthy, so it survived the || fallback and only
    // threw later — inside a typing timer or finish(), where the throw
    // could take the whole process down mid-run.
    this.onFileDone = typeof opts.onFileDone === 'function' ? opts.onFileDone : () => {};
    this.onFinish = typeof opts.onFinish === 'function' ? opts.onFinish : () => {};
    this.totalCharsAll = this.files.reduce((s, f) => s + f.content.length, 0);
  }

  /**
   * Spoofed file path shown on the dashboard. A static windows-style path
   * blends the run with the existing machine's stats (see the README's
   * "how the dashboard reads it") instead of exposing the render box —
   * only the language (from the extension) and project are real.
   */
  entityFor(f) {
    // basename, like the outPath above: the bot sanitizes names at intake,
    // but TyperRun is usable directly — a fileName with separators
    // ('../../evil.js') would otherwise leak into the dashboard entity
    // path instead of showing as a plain filename.
    return `C:\\Users\\WELCOME\\${this.project}\\${path.basename(f.fileName)}`;
  }

  /**
   * Binary-search the precomputed line-start offsets to find which line a
   * character index falls on.
   *
   * @param {object} f   normalized file from the constructor (lineStarts, content)
   * @param {number} idx 0-based character index inside the file
   * @returns {{lineno: number, cursorpos: number}} 1-based line number and
   *          1-based cursor column, the shape the wakatime heartbeat payload expects
   */
  lineInfo(f, idx) {
    // heartbeatFor clamps before calling, but lineInfo is reachable
    // directly: a negative or NaN idx used to yield cursorpos <= 0 (or
    // NaN, which JSON-encodes as null in a heartbeat). Clamp to the file
    // start here too, so the 1-based contract holds for every caller.
    if (!Number.isFinite(idx) || idx < 0) idx = 0;
    // Floor and cap at the file end too: a fractional idx reported a
    // fractional cursor column, and an idx past the content reported a
    // column beyond the last line's end — both ship straight into a
    // heartbeat payload when lineInfo is called directly.
    idx = Math.min(Math.floor(idx), f.content ? f.content.length : idx);
    const arr = f.lineStarts;
    let lo = 0;
    let hi = arr.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] <= idx) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return { lineno: ans + 1, cursorpos: idx - arr[ans] + 1 };
  }

  /**
   * Build the heartbeat payload for the current cursor position. idx is
   * clamped to the file bounds; timeOverride (unix seconds) lets instant
   * mode backdate beats, while realtime leaves it unset for "now".
   *
   * @param {object} f normalized file from the constructor
   * @param {number} idx 0-based char index of the cursor
   * @param {boolean} isWrite true = save beat, false = passive typing beat
   * @param {number} [timeOverride] unix-seconds timestamp for backfilled beats
   * @returns {object} wakatime heartbeat payload for the clamped cursor position
   */
  heartbeatFor(f, idx, isWrite, timeOverride) {
    // A non-finite idx (NaN from a caller's arithmetic) slips through the
    // clamp untouched — Math.min(NaN, n) is NaN — and lineInfo then
    // reports a NaN cursor, which JSON-encodes as null in the heartbeat
    // payload. Treat it as the file start, like a negative idx. Same for
    // a non-finite timeOverride: fall back to now instead of stamping NaN.
    const clamped = Math.max(0, Math.min(Number.isFinite(idx) ? idx : 0, f.content.length));
    const { lineno, cursorpos } = this.lineInfo(f, clamped);
    return waka.makeHeartbeat({
      entity: this.entityFor(f),
      project: this.project,
      time: Number.isFinite(timeOverride) ? timeOverride : Date.now() / 1000,
      lineno,
      cursorpos,
      lines: f.totalLines,
      isWrite,
    });
  }

  /**
   * Fire one heartbeat for the current cursor position. Never throws —
   * bumps the heartbeatsSent/heartbeatsFailed tallies so /status can
   * report them.
   *
   * @param {boolean} isWrite true = save beat, false = passive typing beat
   */
  async fireHeartbeat(isWrite) {
    // Clamp fileIndex: it can point one past the last file in the gap between
    // a file finishing (onFileDone) and finish() marking the run done.
    const f = this.files[Math.min(this.fileIndex, this.files.length - 1)];
    if (!f) return;
    const res = await waka.sendHeartbeat(this.heartbeatFor(f, this.index, isWrite));
    if (res.ok) this.heartbeatsSent += 1;
    else {
      this.heartbeatsFailed += 1;
      // no log here: waka.sendHeartbeat already logs the failure once with
      // the status and the (sliced) error body — logging again would make
      // one failed beat look like two in the render logs.
    }
  }

  /**
   * Live typing loop on timers. Each file gets a share of the total duration
   * proportional to its size; chars land in 1-4 bursts with human jitter, a
   * longer pause at line ends and an occasional thinking pause. A separate
   * ~2min heartbeat loop runs alongside (first beat after 8s so the
   * dashboard lights up right away). Both timers live on this.timer /
   * this.hbTimer so stop() can clear them.
   */
  startRealtime() {
    const totalMs = this.durationMin * 60 * 1000;

    const runFile = () => {
      if (this.stopped || this.done) return;
      const f = this.files[this.fileIndex];
      // bigger file gets a bigger share of the total duration
      const share = f.content.length / Math.max(1, this.totalCharsAll);
      const fileMs = Math.max(30000, totalMs * share);
      // per-char base delay: the file's share of the total run time divided
      // by its char count, scaled by the speed pace (slow 1.35x ... fast
      // 0.7x). the 20ms floor stops long files collapsing to zero-delay bursts.
      const baseDelay = Math.max(20, (fileMs / Math.max(1, f.content.length)) * this.speed.pace);
      // runFile/step run on timers, so an uncaught throw here (out/ deleted
      // mid-run, disk full) would crash the whole process — stop the run
      // instead: the typed prefix stays on disk and /status reports it.
      try {
        fs.writeFileSync(f.outPath, ''); // fresh file — realtime appends chars below, instant mode writes it whole later
      } catch (e) {
        console.error('typing write failed:', e.message);
        this.stop();
        return;
      }

      const step = () => {
        if (this.stopped || this.done) return;
        // small bursts of 1-4 chars feel more like a person than a fixed metronome
        const burst = Math.min(1 + Math.floor(rand(0, 3.2)), f.content.length - this.index);
        if (burst > 0) {
          try {
            fs.appendFileSync(f.outPath, f.content.slice(this.index, this.index + burst));
          } catch (e) {
            console.error('typing write failed:', e.message);
            this.stop();
            return;
          }
          this.index += burst;
        }
        if (this.index >= f.content.length) {
          this.fireHeartbeat(true); // save on file finish
          const doneIdx = this.fileIndex;
          this.onFileDone(this, doneIdx);
          this.fileIndex += 1;
          this.index = 0;
          if (this.fileIndex >= this.files.length) {
            this.finish();
            return;
          }
          // human-ish break between files (heartbeats keep flowing on the next file)
          this.timer = setTimeout(runFile, rand(20000, 60000));
          return;
        }
        let delay = baseDelay * burst * rand(0.45, 1.6);
        if (f.content[this.index - 1] === '\n') delay += rand(250, 1400); // end-of-line pause
        if (Math.random() < 0.006) delay += rand(2500, 9000); // occasional thinking pause
        this.timer = setTimeout(step, delay);
      };
      step();
    };
    // small delay before the first file starts typing (kick off on the next
    // tick rather than synchronously inside the telegram message handler).
    this.timer = setTimeout(runFile, 500);

    // throttled like the real plugin: ~1 heartbeat per 2 min while active, plus saves
    const hbLoop = async () => {
      if (this.stopped || this.done) return;
      // Count attempted beats (sent + failed), not sent alone: with the api
      // down, heartbeatsSent never moves, so no beat was ever marked a save
      // for the whole outage — the instant path counts by index (attempts)
      // and keeps the same 1-in-15 ratio either way.
      await this.fireHeartbeat((this.heartbeatsSent + this.heartbeatsFailed) % 15 === 14); // every 15th beat = a "save"
      // stop()/finish() may have landed while the beat was in flight —
      // they already cleared both timers, so scheduling here would
      // resurrect a ~2min timer on a dead run (it would fire once, see
      // stopped, and return, but stop() promises no timers survive it).
      if (this.stopped || this.done) return;
      this.hbTimer = setTimeout(hbLoop, rand(105000, 135000));
    };
    // the first beat fires after just 8s (not ~2 min) so the dashboard shows
    // the run as active right away; the loop above then settles into the
    // steady ~2min cadence for the rest of the run.
    this.hbTimer = setTimeout(hbLoop, 8000);
  }

  /**
   * Instant mode: backfill the whole run in one bulk sync instead of
   * typing live. Heartbeats are swept from the run's start to now at the
   * realtime ~2min cadence, each mapped back to the file in progress at
   * that moment; the finished files are then written whole to out/ and
   * delivered via onFileDone, and the run finishes immediately.
   */
  async startInstant() {
    const now = Date.now() / 1000;
    const start = now - this.durationMin * 60;
    const beats = [];

    // map global progress -> which file we're in (proportional by size)
    const bounds = [];
    let acc = 0;
    for (const f of this.files) {
      acc += f.content.length;
      bounds.push(acc);
    }

    // sweep from the run's start to now, emitting one heartbeat every ~2 min
    // (the same cadence as the realtime loop) and mapping each timestamp back
    // to the file the typist would have been on at that moment.
    let t = start;
    let i = 0;
    while (t < now) {
      const frac = (t - start) / (now - start);
      const globalIdx = Math.floor(frac * this.totalCharsAll);
      let fi = 0;
      while (fi < bounds.length - 1 && globalIdx >= bounds[fi]) fi += 1;
      const prevBound = fi === 0 ? 0 : bounds[fi - 1];
      const f = this.files[fi];
      const localIdx = Math.min(globalIdx - prevBound, f.content.length);
      const atFileEnd = localIdx >= f.content.length - 1;
      // every 15th beat is marked a "save" — the same ratio as the realtime
      // loop — plus a save at the end of each file, so the backfilled pattern
      // looks like a live typing session.
      beats.push(this.heartbeatFor(f, localIdx, i % 15 === 14 || atFileEnd, t));
      i += 1;
      t += rand(100, 135); // one beat every ~2 min, same cadence as a throttled plugin
    }
    const last = this.files[this.files.length - 1];
    beats.push(this.heartbeatFor(last, last.content.length, true, now)); // final save

    const res = await waka.sendBulk(beats, (done, total) => {
      this.bulkDone = done;
      this.bulkTotal = total;
    });
    this.heartbeatsSent = res.sent;
    this.heartbeatsFailed = res.failed;
    // /stop can land while the bulk sync is in flight: the beats already
    // sent stay on the dashboard (they went out), but the run is over —
    // don't write or deliver files for a stopped run, and don't call
    // finish() (it would post a "run complete" message after the stop).
    if (this.stopped) return;
    for (let fi = 0; fi < this.files.length; fi++) {
      // A failed write (out/ deleted mid-run, disk full) used to throw out
      // of start() after the beats were already sent — launchRun then
      // misreported "run failed to start" and restored the queue. Log it
      // and skip that file instead: the run still completes, and /status
      // still shows the beats that went out.
      try {
        fs.writeFileSync(this.files[fi].outPath, this.files[fi].content);
      } catch (e) {
        console.error('instant write failed:', e.message);
        continue;
      }
      this.onFileDone(this, fi);
    }
    this.fileIndex = this.files.length;
    this.finish();
  }

  /**
   * Start the run in the configured mode. Instant mode backfills everything
   * in one promise (await it); realtime runs on timers and returns
   * undefined — track it via .done or the bot's /status.
   *
   * @throws {Error} when no files are queued, the duration is invalid, or the mode is unknown
   * @returns {Promise<void>|undefined} the instant-mode promise, or
   *          undefined for a realtime run
   */
  start() {
    if (!this.files.length) throw new Error('no files queued');
    // A non-finite or non-positive duration would silently poison every
    // timer below (NaN delays fire immediately, NaN shares break file
    // pacing), so fail loudly here instead of starting a broken run.
    if (!Number.isFinite(this.durationMin) || this.durationMin <= 0) {
      throw new Error('invalid durationMin');
    }
    // Same 840-minute (14h) ceiling the wizard enforces: a direct caller
    // past it would backfill tens of thousands of instant beats (or type
    // for days in realtime) — the cap is a product rule, not just a
    // wizard nicety, so it belongs here where every run starts.
    if (this.durationMin > 840) {
      throw new Error('durationMin exceeds the 840 minute maximum');
    }
    if (this.mode === 'instant') return this.startInstant();
    // An unknown mode used to fall through to realtime silently — a
    // mistyped or stale wizard button would then run for hours under the
    // wrong mode. Fail loudly instead (launchRun reports it and restores
    // the queue).
    if (this.mode !== 'realtime') throw new Error('invalid mode');
    this.startRealtime();
    return undefined;
  }

  /**
   * Halt an active run: sets stopped AND done (done alone would leave
   * /start and /status thinking a finished run is still live), and clears
   * both timers so no more typing steps or heartbeats fire after this.
   */
  stop() {
    this.stopped = true;
    this.done = true; // mark done too, otherwise /start and /status think it's still running
    if (this.timer) clearTimeout(this.timer);
    if (this.hbTimer) clearTimeout(this.hbTimer);
  }

  // Mark the run done, clear both timers (no further typing or heartbeats),
  // then hand the completed run back to the bot via onFinish. Idempotent:
  // a second call (or one landing after stop(), which also sets done) must
  // not fire onFinish again — the bot posts a "run complete" message per
  // call, so a double finish would announce the same run twice, and a
  // finish after stop would announce a stopped run as completed.
  finish() {
    if (this.done) return;
    this.done = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.hbTimer) clearTimeout(this.hbTimer);
    this.onFinish(this);
  }

  /**
   * Point-in-time snapshot of the run, consumed by the bot's /status command.
   * percent/charsDone/charsTotal track typing progress; elapsedMin is measured
   * from construction while etaMin is remaining scheduled time for realtime
   * runs (0 in instant mode, and 0 once the run is done or stopped — a
   * finished run has nothing left to wait for). filesDone counts completed
   * files, so the currently-typing file is filesDone + 1. In instant mode
   * percent tracks the bulk sync while it runs (files are only written once
   * the sync finishes), and a run stopped mid-sync reports 0% with filesDone
   * 0 — the beats already sent still show in heartbeatsSent.
   *
   * @returns {object} run snapshot (percent, charsDone/charsTotal,
   *          filesDone/filesTotal, currentFile, elapsedMin, etaMin,
   *          heartbeatsSent/heartbeatsFailed, done, stopped, mode, project)
   */
  status() {
    // A stopped instant run never wrote its files (startInstant returns
    // early once stopped), so it must not report 100% — it used to, because
    // stop() sets done and the instant branch trusted done alone. During a
    // live instant sync the bulk progress is the honest percent: the files
    // are only written once the sync finishes.
    const instantFinished = this.mode === 'instant' && this.done && !this.stopped;
    let completedChars;
    if (instantFinished) {
      completedChars = this.totalCharsAll;
    } else if (this.mode === 'instant' && !this.done && this.bulkTotal) {
      completedChars = Math.round((this.bulkDone / this.bulkTotal) * this.totalCharsAll);
    } else {
      completedChars =
        this.files.slice(0, this.fileIndex).reduce((s, f) => s + f.content.length, 0) + this.index;
    }
    // Bound the snapshot: status() is callable before start() validates
    // the run, so a NaN duration reported eta "NaN", and a fileIndex/index
    // past the end (the finish gap) could push percent over 100.
    completedChars = Math.min(Math.max(0, completedChars), this.totalCharsAll);
    const pct = this.totalCharsAll ? (completedChars / this.totalCharsAll) * 100 : 100;
    const elapsedMin = (Date.now() - this.startedAt) / 60000;
    const etaMin = this.mode === 'instant' || this.done || !Number.isFinite(this.durationMin)
      ? 0
      : Math.max(0, this.durationMin - elapsedMin);
    const cur = this.files[Math.min(this.fileIndex, this.files.length - 1)];
    return {
      stopped: this.stopped,
      percent: pct.toFixed(1),
      charsDone: completedChars,
      charsTotal: this.totalCharsAll,
      filesDone: instantFinished ? this.files.length : this.fileIndex,
      filesTotal: this.files.length,
      currentFile: cur ? cur.fileName : '',
      elapsedMin: elapsedMin.toFixed(1),
      etaMin: etaMin.toFixed(0),
      heartbeatsSent: this.heartbeatsSent,
      heartbeatsFailed: this.heartbeatsFailed,
      done: this.done,
      mode: this.mode,
      project: this.project,
    };
  }
}

module.exports = { TyperRun, OUT_DIR };
