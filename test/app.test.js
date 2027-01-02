'use strict';
// Unit tests for TyperRun, the waka bulk sync and the bot wizard.
// Env is set before requiring the modules because bot.js / waka.js read
// their config at require time; node-telegram-bot-api is stubbed via
// Module._load so no network or polling happens, and fetch is stubbed for
// the file download and the heartbeat POSTs.
// Run with: node --test test/  (wired into `npm test`)
process.env.BOT_TOKEN = 'test-token';
process.env.OWNER_ID = '';
process.env.WAKA_API_KEY = 'test-key-for-unit-tests';

const Module = require('node:module');
const fs = require('node:fs');
const test = require('node:test');
const assert = require('node:assert/strict');

// Minimal stand-in for node-telegram-bot-api: records sends, lets the test
// drive onText / on / callback_query handlers in the same order the real
// library would (text handlers first, then plain message handlers).
class FakeBot {
  constructor() {
    this.textHandlers = [];
    this.handlers = {};
    this.sent = [];
    this.documents = [];
  }
  on(event, fn) {
    (this.handlers[event] ||= []).push(fn);
  }
  onText(regex, fn) {
    this.textHandlers.push({ regex, fn });
  }
  async sendMessage(chatId, text) {
    this.sent.push({ chatId, text });
    return { message_id: this.sent.length };
  }
  async sendDocument(chatId, file, opts, extra) {
    this.documents.push({ chatId, file, opts, extra });
    return {};
  }
  async answerCallbackQuery() {
    return true;
  }
  async getFileLink() {
    return 'https://example.invalid/file.txt';
  }
  async emitMessage(msg) {
    for (const { regex, fn } of this.textHandlers) {
      const m = regex.exec(msg.text || '');
      if (m) await fn(msg, m);
    }
    for (const fn of this.handlers.message || []) await fn(msg);
  }
  async emit(event, data) {
    for (const fn of this.handlers[event] || []) await fn(data);
  }
}
let fake;
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'node-telegram-bot-api') {
    return class extends FakeBot {
      constructor() {
        super();
        fake = this;
      }
    };
  }
  return origLoad.call(this, request, ...rest);
};
let fetchCalls = 0;
global.fetch = async () => {
  fetchCalls += 1;
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => 'x'.repeat(300),
  };
};
const { TyperRun } = require('../typer');
const { sendHeartbeat, sendBulk, makeHeartbeat } = require('../waka');
const { startBot, sanitizeProjectName } = require('../bot');
Module._load = origLoad;
startBot();

function makeRun(files, extra = {}) {
  return new TyperRun({ files, durationMin: 60, mode: 'realtime', ...extra });
}

test('constructor normalizes the project name like the bot intake', () => {
  assert.equal(makeRun([{ content: 'x', fileName: 'a.js' }], { project: 'WebOS!' }).project, 'webos');
  assert.equal(makeRun([{ content: 'x', fileName: 'a.js' }], { project: '   ' }).project, 'myproject');
  assert.equal(makeRun([{ content: 'x', fileName: 'a.js' }], { project: 'my project-2_x' }).project, 'my project-2_x');
  assert.equal(makeRun([{ content: 'x', fileName: 'a.js' }]).project, 'myproject');
});

test('constructor basenames fileName so directories never reach status/captions', () => {
  const r = makeRun([{ content: 'x', fileName: '../../evil.js' }]);
  assert.equal(r.files[0].fileName, 'evil.js');
  assert.equal(r.files[0].outPath.includes('..'), false);
  assert.equal(r.entityFor(r.files[0]), 'C:\\Users\\WELCOME\\myproject\\evil.js');
  assert.equal(makeRun([{ content: 'x', fileName: '' }]).files[0].fileName, 'code.txt');
  // dots-only names survive basename but are not usable filenames
  assert.equal(makeRun([{ content: 'x', fileName: '..' }]).files[0].fileName, 'code.txt');
  assert.equal(makeRun([{ content: 'x', fileName: '   ' }]).files[0].fileName, 'code.txt');
  // over-long names are capped (extension kept) so the timestamped outPath
  // stays under the 255-byte filesystem limit instead of dying ENAMETOOLONG
  const long = makeRun([{ content: 'x', fileName: 'a'.repeat(296) + '.js' }]).files[0];
  assert.equal(long.fileName.length, 100);
  assert.ok(long.fileName.endsWith('.js'));
});

test('unknown speed names fall back to normal, prototype keys included', () => {
  const f = [{ content: 'x', fileName: 'a.js' }];
  assert.equal(makeRun(f, { speed: 'slow' }).speed.pace, 1.35);
  assert.equal(makeRun(f, { speed: 'bogus' }).speed.pace, 1.0);
  // bare SPEED_PROFILES[name] resolves these through Object.prototype to
  // truthy non-profiles (pace undefined -> NaN delays -> instant bursts)
  for (const s of ['constructor', '__proto__', 'toString']) {
    assert.equal(makeRun(f, { speed: s }).speed.pace, 1.0, s);
  }
});

test('lineInfo binary-searches line starts', () => {
  const r = makeRun([{ content: 'ab\ncd\nef', fileName: 'a.js' }]);
  const f = r.files[0];
  assert.deepEqual(r.lineInfo(f, 0), { lineno: 1, cursorpos: 1 });
  assert.deepEqual(r.lineInfo(f, 2), { lineno: 1, cursorpos: 3 });
  assert.deepEqual(r.lineInfo(f, 3), { lineno: 2, cursorpos: 1 });
  assert.deepEqual(r.lineInfo(f, 5), { lineno: 2, cursorpos: 3 });
  assert.deepEqual(r.lineInfo(f, 8), { lineno: 3, cursorpos: 3 });
});

test('constructor normalizes lone-CR line endings like CRLF', () => {
  const r = makeRun([{ content: 'ab\rcd\r\nef', fileName: 'a.js' }]);
  assert.equal(r.files[0].content, 'ab\ncd\nef');
  assert.equal(r.files[0].totalLines, 3);
  assert.deepEqual(r.lineInfo(r.files[0], 3), { lineno: 2, cursorpos: 1 });
});

test('heartbeatFor clamps the cursor into the file', () => {
  const r = makeRun([{ content: 'ab\ncd', fileName: 'a.js' }]);
  const f = r.files[0];
  assert.equal(r.heartbeatFor(f, -5, false).lineno, 1);
  assert.equal(r.heartbeatFor(f, -5, false).cursorpos, 1);
  const end = r.heartbeatFor(f, 999, true);
  assert.equal(end.lineno, 2);
  assert.equal(end.cursorpos, 3);
  assert.equal(end.is_write, true);
});

test('status reports bulk progress during an instant sync', () => {
  const r = makeRun([{ content: 'a'.repeat(100), fileName: 'a.js' }], { mode: 'instant' });
  r.bulkDone = 30;
  r.bulkTotal = 60;
  const s = r.status();
  assert.equal(s.percent, '50.0');
  assert.equal(s.charsDone, 50);
  assert.equal(s.filesDone, 0);
});

test('status of a stopped instant run is not 100%', () => {
  const r = makeRun([{ content: 'abcdef', fileName: 'a.js' }], { mode: 'instant' });
  r.done = true;
  r.stopped = true;
  const s = r.status();
  assert.equal(s.percent, '0.0');
  assert.equal(s.filesDone, 0);
  assert.equal(s.charsDone, 0);
});

test('status of a finished instant run is 100%', () => {
  const r = makeRun([{ content: 'abcdef', fileName: 'a.js' }], { mode: 'instant' });
  r.done = true;
  const s = r.status();
  assert.equal(s.percent, '100.0');
  assert.equal(s.filesDone, 1);
});

test('start throws on empty queue, bad duration and unknown mode', () => {
  assert.throws(() => new TyperRun({ files: [], durationMin: 60, mode: 'realtime' }).start(), /no files queued/);
  assert.throws(() => makeRun([{ content: 'x', fileName: 'a.js' }], { durationMin: NaN }).start(), /invalid durationMin/);
  assert.throws(() => makeRun([{ content: 'x', fileName: 'a.js' }], { durationMin: 0 }).start(), /invalid durationMin/);
  assert.throws(() => makeRun([{ content: 'x', fileName: 'a.js' }], { mode: 'bogus' }).start(), /invalid mode/);
});

test('sendBulk slices into 25-beat chunks and reports progress per chunk', async () => {
  fetchCalls = 0;
  const beats = Array.from({ length: 60 }, (_, i) => ({ time: i }));
  const progress = [];
  const res = await sendBulk(beats, (done, total) => progress.push([done, total]));
  assert.deepEqual(res, { sent: 60, failed: 0 });
  assert.equal(fetchCalls, 3);
  assert.deepEqual(progress, [[25, 60], [50, 60], [60, 60]]);
});

test('sanitizeProjectName matches the bot intake rule', () => {
  assert.equal(sanitizeProjectName('WebOS!'), 'webos');
  assert.equal(sanitizeProjectName('   '), 'myproject');
  assert.equal(sanitizeProjectName('a b-c_d'), 'a b-c_d');
  assert.equal(sanitizeProjectName(''), 'myproject');
  assert.equal(sanitizeProjectName(undefined), 'myproject');
});

test('wizard: confirm screen is re-sent when a file lands or is renamed mid-confirm', async () => {
  const C = 111;
  const last = () => fake.sent[fake.sent.length - 1].text;
  await fake.emit('document', { chat: { id: C }, document: { file_id: 'f', file_size: 300, file_name: 'a.js' } });
  assert.ok(last().includes('added a.js'), 'upload reply');
  await fake.emitMessage({ chat: { id: C }, text: '/start' });
  assert.ok(last().includes('pick total duration'), 'askDuration');
  await fake.emit('callback_query', { id: '1', message: { chat: { id: C } }, data: 'dur:120' });
  await fake.emit('callback_query', { id: '2', message: { chat: { id: C } }, data: 'mode:realtime' });
  await fake.emit('callback_query', { id: '3', message: { chat: { id: C } }, data: 'spd:normal' });
  await fake.emit('callback_query', { id: '4', message: { chat: { id: C } }, data: 'proj:webos' });
  assert.ok(last().includes('ready:') && last().includes('a.js'), 'confirm shows a.js');
  // rename mid-confirm -> confirm re-sent with the new name
  await fake.emitMessage({ chat: { id: C }, text: '/name renamed.js' });
  assert.ok(last().includes('ready:') && last().includes('renamed.js'), 'confirm re-sent after rename');
  assert.ok(!last().includes('a.js'), 'old name gone from confirm');
  // upload mid-confirm -> confirm re-sent with both files
  await fake.emit('document', { chat: { id: C }, document: { file_id: 'f', file_size: 300, file_name: 'b.js' } });
  assert.ok(fake.sent.some((s) => s.text.includes('confirm screen updated')), 'updated notice sent');
  assert.ok(last().includes('ready:') && last().includes('renamed.js') && last().includes('b.js'), 'confirm re-sent after upload');
  // paste mid-confirm -> confirm re-sent again
  const nBefore = fake.sent.length;
  await fake.emitMessage({ chat: { id: C }, text: 'y'.repeat(250) });
  assert.ok(fake.sent.length > nBefore + 1 && last().includes('ready:') && last().includes('pasted-code.txt'), 'confirm re-sent after paste');
  await fake.emit('callback_query', { id: '5', message: { chat: { id: C } }, data: 'go:cancel' });
  assert.ok(last().includes('cancelled'), 'cancel works');
});

test('wizard: a whitespace-only crafted proj: button falls back to myproject', async () => {
  const C = 333;
  const last = () => fake.sent[fake.sent.length - 1].text;
  await fake.emit('document', { chat: { id: C }, document: { file_id: 'f', file_size: 300, file_name: 'c.js' } });
  await fake.emitMessage({ chat: { id: C }, text: '/start' });
  await fake.emit('callback_query', { id: '1', message: { chat: { id: C } }, data: 'dur:120' });
  await fake.emit('callback_query', { id: '2', message: { chat: { id: C } }, data: 'mode:realtime' });
  await fake.emit('callback_query', { id: '3', message: { chat: { id: C } }, data: 'spd:fast' });
  await fake.emit('callback_query', { id: '4', message: { chat: { id: C } }, data: 'proj:   ' });
  assert.ok(last().includes('ready:') && last().includes('project: myproject'), 'blank project falls back: ' + last());
  await fake.emit('callback_query', { id: '5', message: { chat: { id: C } }, data: 'go:cancel' });
  assert.ok(last().includes('cancelled'), 'cancel works');
});

test('run: files uploaded mid-run queue for the next run and /stop ends it', async () => {
  const C = 222;
  const last = () => fake.sent[fake.sent.length - 1].text;
  await fake.emitMessage({ chat: { id: C }, text: '/clearqueue' });
  await fake.emit('document', { chat: { id: C }, document: { file_id: 'f', file_size: 300, file_name: 'c.js' } });
  await fake.emitMessage({ chat: { id: C }, text: '/start' });
  await fake.emit('callback_query', { id: '1', message: { chat: { id: C } }, data: 'dur:120' });
  await fake.emit('callback_query', { id: '2', message: { chat: { id: C } }, data: 'mode:realtime' });
  await fake.emit('callback_query', { id: '3', message: { chat: { id: C } }, data: 'spd:normal' });
  await fake.emit('callback_query', { id: '4', message: { chat: { id: C } }, data: 'proj:webos' });
  await fake.emit('callback_query', { id: '5', message: { chat: { id: C } }, data: 'go:start' });
  assert.ok(last().includes('realtime run started'), 'run launched: ' + last());
  // upload while the run is active -> lands in the fresh queue
  await fake.emit('document', { chat: { id: C }, document: { file_id: 'f', file_size: 300, file_name: 'd.js' } });
  assert.ok(last().includes('these will be used for the next one'), 'mid-run upload queued for next run');
  await fake.emitMessage({ chat: { id: C }, text: '/queue' });
  assert.ok(last().includes('d.js') && last().includes('1 file'), 'queue shows the next-run file: ' + last());
  await fake.emitMessage({ chat: { id: C }, text: '/stop' });
  assert.ok(last().includes('stopped at'), 'stop reply: ' + last());
  await fake.emitMessage({ chat: { id: C }, text: '/status' });
  assert.ok(last().includes('stopped'), 'status shows stopped: ' + last());
});

test('sendHeartbeat returns ok on success, status on failure, error on throw', async () => {
  const realFetch = global.fetch;
  try {
    global.fetch = async () => ({ ok: true, status: 201, text: async () => '' });
    assert.deepEqual(await sendHeartbeat({ entity: 'a.js' }), { ok: true, status: 201 });
    global.fetch = async () => ({ ok: false, status: 401, text: async () => 'unauthorized' });
    assert.deepEqual(await sendHeartbeat({ entity: 'a.js' }), { ok: false, status: 401 });
    global.fetch = async () => { throw new Error('boom'); };
    const res = await sendHeartbeat({ entity: 'a.js' });
    assert.equal(res.ok, false);
    assert.match(res.error, /boom/);
  } finally {
    global.fetch = realFetch;
  }
});

test('makeHeartbeat shapes a wakatime-compatible payload', () => {
  assert.deepEqual(
    makeHeartbeat({ entity: 'C:\\Users\\WELCOME\\webos\\a.js', project: 'webos', time: 1700000000, lineno: 3, cursorpos: 5, lines: 10, isWrite: true }),
    { entity: 'C:\\Users\\WELCOME\\webos\\a.js', type: 'file', category: 'coding', time: 1700000000, project: 'webos', lineno: 3, cursorpos: 5, lines: 10, is_write: true }
  );
  assert.equal(makeHeartbeat({ entity: 'a.js', project: 'p', time: 1, lineno: 1, cursorpos: 1, lines: 1, isWrite: 0 }).is_write, false);
});

test('startInstant backfills beats, writes files and fires both callbacks', async () => {
  const doneFiles = [];
  let finished = null;
  const r = new TyperRun({
    files: [
      { content: 'line1\nline2\n', fileName: 'a.js' },
      { content: 'body', fileName: 'b.css' },
    ],
    durationMin: 15,
    mode: 'instant',
    onFileDone: (run, fi) => doneFiles.push(fi),
    onFinish: (run) => { finished = run; },
  });
  try {
    await r.start();
    assert.equal(r.done, true);
    assert.ok(r.heartbeatsSent > 0, 'beats sent: ' + r.heartbeatsSent);
    assert.equal(r.heartbeatsFailed, 0);
    assert.deepEqual(doneFiles, [0, 1]);
    assert.equal(finished, r);
    for (const f of r.files) {
      assert.equal(fs.readFileSync(f.outPath, 'utf8'), f.content);
    }
    assert.equal(r.status().percent, '100.0');
  } finally {
    for (const f of r.files) { try { fs.unlinkSync(f.outPath); } catch {} }
  }
});

test('stop() halts a realtime run and clears its timers', () => {
  const r = makeRun([{ content: 'abcdef', fileName: 'a.js' }], { durationMin: 60 });
  assert.equal(r.start(), undefined);
  r.stop();
  assert.equal(r.done, true);
  assert.equal(r.stopped, true);
  assert.equal(r.status().percent, '0.0');
});

test('upload: dots-only and over-long filenames are made safe at intake', async () => {
  const C = 444;
  const last = () => fake.sent[fake.sent.length - 1].text;
  await fake.emitMessage({ chat: { id: C }, text: '/clearqueue' });
  await fake.emit('document', { chat: { id: C }, document: { file_id: 'f', file_size: 300, file_name: '..' } });
  assert.ok(last().startsWith('added uploaded-code.txt'), 'dots-only renamed: ' + last().split('\n')[0]);
  await fake.emitMessage({ chat: { id: C }, text: '/clearqueue' });
  await fake.emit('document', { chat: { id: C }, document: { file_id: 'f', file_size: 300, file_name: 'b'.repeat(296) + '.js' } });
  const added = last().split('\n')[0];
  assert.ok(added.startsWith('added ' + 'b'.repeat(97) + '.js'), 'long name capped, extension kept: ' + added.slice(0, 40));
  await fake.emitMessage({ chat: { id: C }, text: '/clearqueue' });
});

test('upload: concurrent uploads cannot push the queue past the 25-file cap', async () => {
  const C = 555;
  const last = () => fake.sent[fake.sent.length - 1].text;
  await fake.emitMessage({ chat: { id: C }, text: '/clearqueue' });
  for (let i = 0; i < 24; i++) await fake.emitMessage({ chat: { id: C }, text: 'y'.repeat(250) });
  // hold both downloads open so both handlers pass the pre-download cap
  // check at 24 files, then release them together
  let release;
  const gate = new Promise((res) => { release = res; });
  const realFetch = global.fetch;
  global.fetch = async () => {
    await gate;
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'x'.repeat(300) };
  };
  try {
    const p1 = fake.emit('document', { chat: { id: C }, document: { file_id: 'f', file_size: 300, file_name: 'r1.js' } });
    const p2 = fake.emit('document', { chat: { id: C }, document: { file_id: 'f', file_size: 300, file_name: 'r2.js' } });
    await new Promise((r) => setTimeout(r, 50));
    release();
    await Promise.all([p1, p2]);
  } finally {
    global.fetch = realFetch;
  }
  await fake.emitMessage({ chat: { id: C }, text: '/queue' });
  assert.ok(last().includes('25 files'), 'queue capped at 25: ' + last().split('\n')[0].slice(0, 60));
  assert.ok(fake.sent.some((s) => s.text.includes('queue is full')), 'overflow upload told why');
  await fake.emitMessage({ chat: { id: C }, text: '/clearqueue' });
});

test('wizard: /clearqueue mid-confirm re-sends the confirm screen', async () => {
  const C = 666;
  const last = () => fake.sent[fake.sent.length - 1].text;
  await fake.emitMessage({ chat: { id: C }, text: '/clearqueue' });
  await fake.emit('document', { chat: { id: C }, document: { file_id: 'f', file_size: 300, file_name: 'a.js' } });
  await fake.emitMessage({ chat: { id: C }, text: '/start' });
  await fake.emit('callback_query', { id: '1', message: { chat: { id: C } }, data: 'dur:120' });
  await fake.emit('callback_query', { id: '2', message: { chat: { id: C } }, data: 'mode:realtime' });
  await fake.emit('callback_query', { id: '3', message: { chat: { id: C } }, data: 'spd:normal' });
  await fake.emit('callback_query', { id: '4', message: { chat: { id: C } }, data: 'proj:webos' });
  assert.ok(last().includes('ready:') && last().includes('a.js'), 'confirm shows a.js');
  await fake.emitMessage({ chat: { id: C }, text: '/clearqueue' });
  assert.ok(last().includes('ready:') && last().includes('queue is empty'), 'confirm re-sent empty: ' + last().split('\n')[1]);
  await fake.emit('callback_query', { id: '5', message: { chat: { id: C } }, data: 'go:cancel' });
  assert.ok(last().includes('cancelled'), 'cancel works');
});

test('stop() during an in-flight heartbeat leaves no timer behind', async () => {
  // capture timers instead of arming them: startRealtime schedules the
  // typing step (500ms) and the first heartbeat (8s)
  const timers = [];
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, delay) => { timers.push({ fn, delay }); return timers.length; };
  let releaseHb;
  const realFetch = global.fetch;
  global.fetch = async () => {
    await new Promise((res) => { releaseHb = res; });
    return { ok: true, status: 200, text: async () => '' };
  };
  try {
    const r = makeRun([{ content: 'abcdef', fileName: 'a.js' }]);
    r.start();
    const hb = timers.find((t) => t.delay === 8000);
    assert.ok(hb, 'first heartbeat timer scheduled');
    const hbPromise = hb.fn();
    await new Promise((res) => realSetTimeout(res, 20)); // beat now in flight
    r.stop();
    const atStop = timers.length;
    releaseHb();
    await hbPromise;
    assert.equal(timers.length, atStop, 'no heartbeat timer rescheduled after stop');
  } finally {
    global.setTimeout = realSetTimeout;
    global.fetch = realFetch;
  }
});

test('paste: code starting with a // comment queues instead of reading as a command', async () => {
  const C = 777;
  const last = () => fake.sent[fake.sent.length - 1].text;
  await fake.emitMessage({ chat: { id: C }, text: '/clearqueue' });
  await fake.emitMessage({ chat: { id: C }, text: '// my code\n' + 'x'.repeat(250) });
  assert.ok(last().includes('got it'), 'comment-led paste queued: ' + last().split('\n')[0]);
  // a real command still routes to its handler, not the paste path
  await fake.emitMessage({ chat: { id: C }, text: '/queue' });
  assert.ok(last().includes('pasted-code.txt'), 'queue shows the paste: ' + last().split('\n')[0]);
  await fake.emitMessage({ chat: { id: C }, text: '/clearqueue' });
});

test('realtime: the 15th attempted beat is a save even while beats are failing', async () => {
  const timers = [];
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, delay) => { timers.push({ fn, delay }); return timers.length; };
  const bodies = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => { bodies.push(JSON.parse(opts.body)); return { ok: false, status: 500, text: async () => 'err' }; };
  try {
    const r = makeRun([{ content: 'abcdef', fileName: 'a.js' }]);
    r.start();
    for (let i = 0; i < 15; i++) {
      const hb = timers.find((t) => t.delay === 8000) || timers[timers.length - 1];
      timers.length = 0;
      await hb.fn();
    }
    r.stop();
    assert.equal(bodies.length, 15);
    assert.equal(bodies[0].is_write, false);
    assert.equal(bodies[14].is_write, true, 'save marking counts attempts, not only sent beats');
  } finally {
    global.setTimeout = realSetTimeout;
    global.fetch = realFetch;
  }
});

test('sendBulk: non-array input returns a zero tally instead of throwing', async () => {
  assert.deepEqual(await sendBulk(undefined), { sent: 0, failed: 0 });
  assert.deepEqual(await sendBulk(null), { sent: 0, failed: 0 });
  assert.deepEqual(await sendBulk('nope'), { sent: 0, failed: 0 });
});

test('sendHeartbeat: a non-object payload fails locally without a POST', async () => {
  let calls = 0;
  const realFetch = global.fetch;
  global.fetch = async () => { calls++; return { ok: true, status: 200, text: async () => '' }; };
  try {
    const res = await sendHeartbeat(null);
    assert.equal(res.ok, false);
    assert.match(res.error, /invalid/);
    assert.equal((await sendHeartbeat('a.js')).ok, false);
    assert.equal(calls, 0, 'no heartbeat POST fired');
  } finally {
    global.fetch = realFetch;
  }
});

test('photo: a photo upload gets a send-as-file hint instead of silence', async () => {
  const C = 888;
  const before = fake.sent.length;
  await fake.emit('photo', { chat: { id: C }, photo: [{ file_id: 'p' }] });
  assert.ok(fake.sent.slice(before).some((s) => /file|document/i.test(s.text)), 'hint sent');
});

test('server: unknown routes answer a JSON 404, /health stays JSON', async () => {
  const { spawn } = require('node:child_process');
  const path = require('node:path');
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), BOT_TOKEN: '', WAKA_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // global.fetch is stubbed for the other tests — use a fresh http get
  const httpGet = (p) => new Promise((resolve, reject) => {
    require('node:http').get({ host: '127.0.0.1', port, path: p }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await httpGet('/health')).status === 200; } catch {}
      if (!up) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(up, 'health server came up');
    const res = await httpGet('/nope');
    assert.equal(res.status, 404);
    assert.match(res.headers['content-type'] || '', /application\/json/);
    assert.equal(JSON.parse(res.body).ok, false);
  } finally {
    child.kill('SIGKILL');
  }
});

test('waka env config is trimmed (padded paste into render still works)', () => {
  // waka.js reads env at require time, so this needs a fresh child process
  // with padded values; the child stubs fetch and prints the url it built
  const { execFileSync } = require('node:child_process');
  const path = require('node:path');
  const script = `
    global.fetch = async (url, opts) => {
      console.log(url);
      console.log(opts.headers.Authorization);
      return { ok: true, status: 200, text: async () => '' };
    };
    require(${JSON.stringify(path.join(__dirname, '..', 'waka'))})
      .sendHeartbeat({ entity: 'a.js' });
  `;
  const out = execFileSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      WAKA_API_URL: '  https://example.com/api/  ',
      WAKA_API_KEY: '  test-key  ',
      WAKA_USER: '  some user  ',
    },
  });
  const [url, auth] = out.trim().split('\n');
  assert.equal(url, 'https://example.com/api/users/some%20user/heartbeats?api_key=test-key');
  assert.equal(auth, 'Basic ' + Buffer.from('test-key').toString('base64'));
});

test('finish() fires onFinish once, and not at all after stop()', () => {
  let calls = 0;
  const r = makeRun([{ content: 'x', fileName: 'a.js' }], { onFinish: () => { calls += 1; } });
  r.finish();
  r.finish();
  assert.equal(calls, 1, 'a double finish must not announce the run twice');
  let stoppedCalls = 0;
  const s = makeRun([{ content: 'x', fileName: 'a.js' }], { onFinish: () => { stoppedCalls += 1; } });
  s.stop();
  s.finish();
  assert.equal(stoppedCalls, 0, 'a stopped run must not be announced as completed');
});

test('heartbeatFor treats a non-finite cursor and timestamp as start-of-file / now', () => {
  const r = makeRun([{ content: 'ab\ncd', fileName: 'a.js' }]);
  const f = r.files[0];
  const hb = r.heartbeatFor(f, NaN, false);
  assert.equal(hb.lineno, 1);
  assert.equal(hb.cursorpos, 1);
  const hb2 = r.heartbeatFor(f, 0, false, NaN);
  assert.ok(Number.isFinite(hb2.time) && hb2.time > 0, 'NaN timeOverride falls back to now');
});

test('constructor without options defers to the no-files error in start()', () => {
  assert.throws(() => new TyperRun().start(), /no files queued/);
  assert.throws(() => new TyperRun(null).start(), /no files queued/);
});

test('sendBulk: a throwing progress callback cannot reject the sync', async () => {
  const res = await sendBulk([{ time: 1 }, { time: 2 }], () => { throw new Error('cb boom'); });
  assert.deepEqual(res, { sent: 2, failed: 0 });
});

test('makeHeartbeat sanitizes non-finite and non-positive numeric fields', () => {
  const hb = makeHeartbeat({ entity: 'a.js', project: 'p', time: NaN, lineno: NaN, cursorpos: -3, lines: 0, isWrite: false });
  assert.equal(hb.lineno, 1);
  assert.equal(hb.cursorpos, 1);
  assert.equal(hb.lines, 1);
  assert.ok(Number.isFinite(hb.time) && hb.time > 0, 'non-finite time falls back to now');
});

test('server: SIGTERM shuts the health server down once with exit code 0', async () => {
  const { spawn } = require('node:child_process');
  const path = require('node:path');
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), BOT_TOKEN: '', WAKA_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const httpGet = (p) => new Promise((resolve, reject) => {
    require('node:http').get({ host: '127.0.0.1', port, path: p }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await httpGet('/health')) === 200; } catch {}
      if (!up) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(up, 'health server came up');
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    child.kill('SIGTERM');
    child.kill('SIGINT'); // a second signal mid-close must not re-run the shutdown
    const code = await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error('server did not exit within 5s of SIGTERM')), 5000)),
    ]);
    assert.equal(code, 0, 'graceful shutdown exits 0');
    assert.equal(out.split('shutting down').length - 1, 1, 'shutdown ran exactly once: ' + out);
  } finally {
    child.kill('SIGKILL');
  }
});

test('makeHeartbeat tolerates a missing or null payload', () => {
  assert.equal(makeHeartbeat().entity, 'untitled.txt');
  assert.equal(makeHeartbeat(null).project, 'myproject');
});

test('sendBulk counts invalid entries as failed without poisoning the chunk', async () => {
  const bodies = [];
  const prevFetch = global.fetch;
  global.fetch = async (_url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return { ok: true, status: 200, text: async () => '' };
  };
  try {
    const res = await sendBulk([null, { time: 1 }, 'nope', { time: 2 }]);
    assert.deepEqual(res, { sent: 2, failed: 2 });
    assert.deepEqual(bodies, [[{ time: 1 }, { time: 2 }]], 'only valid beats are posted');
  } finally {
    global.fetch = prevFetch;
  }
});

test('lineInfo floors and caps the cursor inside the file', () => {
  const r = makeRun([{ content: 'ab\ncd', fileName: 'a.js' }]);
  assert.deepEqual(r.lineInfo(r.files[0], 3.7), { lineno: 2, cursorpos: 1 });
  assert.deepEqual(r.lineInfo(r.files[0], 999), { lineno: 2, cursorpos: 3 });
});

test('status stays in range before start() validates the run', () => {
  const r = makeRun([{ content: 'abc', fileName: 'a.js' }], { durationMin: NaN });
  r.index = 99;
  const s = r.status();
  assert.equal(s.percent, '100.0');
  assert.equal(s.charsDone, 3);
  assert.equal(s.etaMin, '0');
});

test('start rejects durations past the 840 minute maximum', () => {
  const r = makeRun([{ content: 'x', fileName: 'a.js' }], { durationMin: 841, mode: 'instant' });
  assert.throws(() => r.start(), /840/);
});

test('makeHeartbeat falls back to now for a non-positive timestamp', () => {
  for (const time of [0, -1700000000]) {
    const hb = makeHeartbeat({ entity: 'a.js', project: 'p', time, lineno: 1, cursorpos: 1, lines: 1, isWrite: false });
    assert.ok(hb.time > 0, 'time ' + time + ' replaced with now');
  }
});

test('constructor treats backslashes as path separators in fileName', () => {
  const r = makeRun([{ content: 'abc', fileName: 'dir\\evil.js' }]);
  assert.equal(r.files[0].fileName, 'evil.js');
  assert.ok(!r.entityFor(r.files[0]).includes('dir'), 'no fake subfolder in the entity path');
});

test('upload: an over-long emoji filename is capped without splitting pairs', async () => {
  const C = 445;
  const last = () => fake.sent[fake.sent.length - 1].text;
  await fake.emitMessage({ chat: { id: C }, text: '/clearqueue' });
  await fake.emit('document', { chat: { id: C }, document: { file_id: 'f', file_size: 300, file_name: '😀'.repeat(60) + '.js' } });
  const added = last().split('\n')[0];
  assert.ok(added.startsWith('added '), 'queued: ' + added);
  assert.ok(added.isWellFormed(), 'no lone surrogate halves: ' + added);
  assert.ok(added.endsWith('.js (300 chars)'), 'extension kept: ' + added);
  await fake.emitMessage({ chat: { id: C }, text: '/clearqueue' });
});

test('sticker and voice uploads get the send-as-file hint instead of silence', async () => {
  const C = 446;
  const before = fake.sent.length;
  await fake.emit('sticker', { chat: { id: C } });
  await fake.emit('voice', { chat: { id: C } });
  const hints = fake.sent.slice(before).filter((s) => /file\/document/.test(s.text));
  assert.equal(hints.length, 2, 'both media types answered');
});
