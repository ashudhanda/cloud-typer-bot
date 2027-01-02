// Boot order: the health server comes first, then the Telegram bot. Render
// needs a bound port to mark the service live, and UptimeRobot pings
// `/health` to keep the free instance awake — the bot's long-polling then
// runs on top of it.
// dotenv must load before ./bot is required below: bot.js reads BOT_TOKEN
// and OWNER_ID at require time, so requiring it first would lock in empty
// values for the whole process even if .env were loaded afterwards.
require('dotenv').config();
const express = require('express');

const app = express();
// Express advertises itself via X-Powered-By on every response; the health
// endpoints are public (UptimeRobot/Render probe them), so don't hand out
// framework fingerprinting for free.
app.disable('x-powered-by');
// Parsed strictly with Number(), not parseInt: parseInt('1e3') is 1 — a
// privileged port, so listen() throws EACCES and the error handler below
// kills the process — and parseInt('3000abc') silently binds 3000.
// Number() takes the whole string, so only a clean integer in 1-65535 is
// used; anything else falls back to 3000, like a missing PORT. A
// non-numeric PORT string passed straight to listen() would make express
// treat it as a unix-socket path, not a port.
const PORT_RAW = Number(process.env.PORT);
const PORT = Number.isInteger(PORT_RAW) && PORT_RAW >= 1 && PORT_RAW <= 65535 ? PORT_RAW : 3000; // render injects PORT; 3000 is for local runs

// '/' only proves the service is up — uptimerobot and render's health checks live on /health.
app.get('/', (_req, res) => res.send('cloud-typer-bot alive'));
// no-store: a cached /health answer would tell UptimeRobot the service is
// up even after it died — the probe must always reach the live process.
app.get('/health', (_req, res) => res.set('Cache-Control', 'no-store').json({ ok: true, ts: Date.now() }));
// Unknown routes answer JSON like /health does — express's default 404 is
// an HTML "Cannot GET" page, which reads as a broken deploy to anything
// probing the service (and says nothing machine-readable).
app.use((_req, res) => res.status(404).json({ ok: false, error: 'not found' }));

const server = app.listen(PORT, () => console.log(`health server on :${PORT}`));
// Without this, a port clash (or a bad PORT value) throws uncaught and kills
// the process with a bare stack trace — log it plainly and exit non-zero so
// Render restarts the service instead of leaving it wedged.
server.on('error', (err) => {
  console.error(`health server failed to bind :${PORT} — ${err.message}`);
  process.exit(1);
});

// Render stops the service with SIGTERM (SIGKILL follows ~30s later): close
// the health server and exit promptly instead of dying mid-request, so a
// redeploy never leaves a health check hanging. The 5s cap bounds the wait —
// telegram polling holds the loop open, so an unref'd timer forces the exit
// once the grace period is up.
let shuttingDown = false;
function shutdown(signal) {
  // SIGTERM and SIGINT can both arrive (a deploy stop plus a Ctrl+C, or a
  // second signal while the first close is still draining): run the
  // close once — a repeat would log a second shutdown, call close() on
  // an already-closing server and arm a second force-exit timer.
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`received ${signal} — shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// A stray unhandled promise rejection would otherwise crash the process
// (Node's default) and take the health server down with the bot — log it
// and keep running instead. This is the last-resort net only: the handlers
// above already catch the failures they know about.
process.on('unhandledRejection', (reason) => {
  console.error('unhandled rejection:', reason);
});

// unhandledRejection above only covers rejected promises — a synchronous
// throw outside every try/catch (e.g. inside a timer callback) is an
// uncaught exception instead, and Node's default is to crash with a bare
// stack trace. Log it plainly and exit non-zero, like the bind-error
// handler above: Render restarts the service, and the log line says what
// died instead of a raw dump. State may be corrupt after an uncaught
// throw, so keep running is not safe here the way it is for rejections.
process.on('uncaughtException', (err) => {
  console.error('uncaught exception:', err);
  process.exit(1);
});

// starts last, after the health server binds its port — render marks the
// service live only once something is listening, so telegram polling must
// never block or precede the bind above.
require('./bot').startBot();
