// Env config, read once at require time: changing an env var on a running
// instance has no effect until the process restarts (redeploy on render).
// Values are trimmed first: pasting into render's env form easily adds a
// stray space/newline, and a padded url/key/user silently broke every
// heartbeat (leading space in the fetch url, %20 around the user segment,
// a key the api never matches). The base url is then normalized (trailing
// slashes stripped) so the url joins below never produce "//users".
const DEFAULT_API_URL = 'https://hackatime.hackclub.com/api/hackatime/v1';
const API_URL = (() => {
  const raw = (process.env.WAKA_API_URL || '').trim().replace(/\/+$/, '');
  if (!raw) return DEFAULT_API_URL;
  // A scheme-less or mistyped value ("hackatime.hackclub.com/api/...",
  // "htps://...") used to sail through here and make every fetch throw,
  // so heartbeats failed for the whole run with only a growing failed
  // count to show for it. Validate once at boot: anything that is not an
  // http(s) URL falls back to the default, loudly, in the logs.
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' || u.protocol === 'http:') return raw;
  } catch {}
  console.error(`WAKA_API_URL is not a valid http(s) URL (${raw}) — falling back to ${DEFAULT_API_URL}`);
  return DEFAULT_API_URL;
})();
const API_KEY = (process.env.WAKA_API_KEY || '').trim();
// user segment in the heartbeat url — 'current' works on wakatime; hackatime
// may 404 on it, in which case set WAKA_USER to your hackatime username/id.
// Encoded at the source: a username/id with a space or slash would otherwise
// break the url join below (fetch throws, every beat fails).
const USER_SEGMENT = encodeURIComponent((process.env.WAKA_USER || '').trim() || 'current');

// Heartbeat POSTs get a 15s timeout: a stalled api connection used to hang
// the fetch promise forever, and the realtime loop awaits each beat before
// scheduling the next — one hung connection froze heartbeats for the rest
// of the run. AbortSignal.timeout needs Node 17.3+ (engines say >= 18).
const HEARTBEAT_TIMEOUT_MS = 15000;

// the real plugins just run wakatime-cli under the hood, and wakatime parses
// editor + os from the User-Agent header. so we mirror the vscode plugin agent
// on windows — blends in with the existing stats instead of showing "linux".
const USER_AGENT = 'wakatime/v1.102.5 (windows-10.0.22631-x86_64) go1.22.5 vscode/1.95.3 vscode-wakatime/25.0.3';
// pinned to a real plugin release — don't bump these versions casually. if you
// update it, match an actual vscode-wakatime release (agent + plugin versions)
// so the beats stay indistinguishable from a genuine plugin install.

// Warn once, not per heartbeat: with no api key every beat fails, and
// logging each one would spam the render logs every ~2 min for the whole run.
let warnedMissingKey = false;
function warnMissingKey() {
  if (!warnedMissingKey) {
    warnedMissingKey = true;
    console.error('WAKA_API_KEY is not set — heartbeats will not be sent');
  }
}

// wakatime auth is just the api key base64'd as a Basic credential —
// the username part is unused, so the key itself goes through the encoder.
/**
 * Headers shared by every heartbeat POST: Basic auth from the api key,
 * the pinned vscode-plugin User-Agent, and JSON content type.
 *
 * @returns {object} Authorization, User-Agent and Content-Type headers
 */
function headers() {
  return {
    'Authorization': 'Basic ' + Buffer.from(API_KEY).toString('base64'),
    'User-Agent': USER_AGENT,
    'Content-Type': 'application/json',
  };
}

/**
 * Single-shot heartbeat POST. Never throws — returns { ok } plus a status
 * code or error string, so the caller can keep its own sent/failed tallies.
 * The api key goes out twice on purpose: the Basic auth header above (the
 * wakatime-cli convention) and the api_key query param below — both servers
 * accept the param, so it works as a compat fallback if one path is rejected.
 * Returns { ok: false } immediately when WAKA_API_KEY is unset (and logs a
 * one-time warning the first time that happens, so the reason for a growing
 * "failed" count in /status is visible in the logs instead of silent).
 *
 * @param {object} hb heartbeat payload from makeHeartbeat()
 * @returns {Promise<{ok: boolean, status?: number, error?: string}>}
 */
async function sendHeartbeat(hb) {
  // A non-object payload (null, a stray string) would otherwise POST the
  // literal body "null" and count whatever the api answered — fail it
  // locally with a reason instead, like the missing-key return below.
  if (!hb || typeof hb !== 'object') return { ok: false, error: 'invalid heartbeat payload' };
  if (!API_KEY) {
    warnMissingKey();
    return { ok: false, error: 'missing WAKA_API_KEY' };
  }
  try {
    // encodeURIComponent: api keys are base64-ish and can carry + / =,
    // which are meaningful in a query string — unencoded, the api would
    // receive a corrupted key and every beat would 401.
    const res = await fetch(`${API_URL}/users/${USER_SEGMENT}/heartbeats?api_key=${encodeURIComponent(API_KEY)}`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(hb),
      signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
    });
    // A bare status tells the operator nothing — read the error body (the
    // bulk path already does this) so a 401/404 shows its reason in the
    // logs instead of just a number in /status's failed count.
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error('heartbeat failed:', res.status, body.slice(0, 200));
    }
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/**
 * Bulk-sync heartbeats in one shot (instant mode). The api accepts at most
 * 25 heartbeats per bulk post, so long runs are sliced into chunks; the 1.2s
 * pause between chunks keeps the burst inside the api's rate limits. Chunk
 * failures are counted per heartbeat, never thrown — the run reports sent /
 * failed tallies from the returned object. When WAKA_API_KEY is unset every
 * beat is counted failed up front, like sendHeartbeat's early return: the
 * tally is identical to firing the posts, but a long instant run no longer
 * spams the api with dozens of doomed requests first. The missing-key case
 * logs the same one-time warning as sendHeartbeat.
 *
 * @param {Array} hbs heartbeat payloads, in chronological order
 * @param {Function} [onProgress] called after each chunk with
 *          (beatsAttempted, beatsTotal) — attempted, not just sent, so a
 *          caller's progress readout advances on a failed chunk too instead
 *          of stalling at the last good one for the whole sync
 * @returns {Promise<{sent: number, failed: number}>}
 */
async function sendBulk(hbs, onProgress) {
  // Non-array input (a caller bug) used to throw on hbs.length below —
  // the one path in this module that could reject instead of returning a
  // tally. Treat it as an empty sync: nothing sent, nothing failed.
  if (!Array.isArray(hbs)) return { sent: 0, failed: 0 };
  // Drop non-object entries before chunking, counting them as failed: one
  // null in a chunk JSON-encodes into the bulk body and can get the whole
  // 25-beat post rejected, failing 24 good beats with it. Progress below
  // then tracks the beats actually attempted.
  const valid = hbs.filter((hb) => hb && typeof hb === 'object');
  const invalid = hbs.length - valid.length;
  if (!API_KEY) {
    warnMissingKey();
    return { sent: 0, failed: hbs.length }; // valid + invalid alike
  }
  const results = { sent: 0, failed: invalid };
  for (let i = 0; i < valid.length; i += 25) {
    const chunk = valid.slice(i, i + 25);
    try {
      const res = await fetch(`${API_URL}/users/${USER_SEGMENT}/heartbeats.bulk?api_key=${encodeURIComponent(API_KEY)}`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(chunk),
        signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
      });
      if (res.ok) results.sent += chunk.length;
      else {
        results.failed += chunk.length;
        // Sliced to 200 chars like the single-heartbeat path — an api error
        // page would otherwise spam the render logs in full, once per chunk.
        console.error('bulk heartbeat failed:', res.status, (await res.text().catch(() => '')).slice(0, 200));
      }
    } catch (err) {
      results.failed += chunk.length;
      console.error('bulk heartbeat error:', String(err));
    }
    // report attempted beats after every chunk, failed or not (see JSDoc).
    // Isolated: a throwing progress callback must not reject the sync —
    // the beats are already sent by then, and the rejection would make
    // startInstant report a delivered backfill as a failed run.
    if (onProgress) {
      try { onProgress(Math.min(i + 25, valid.length), valid.length); } catch {}
    }
    // 1.2s pause between chunks — instant mode can fire dozens of posts in a
    // burst, so this keeps the bulk sync inside the api's rate limits. no
    // pause after the final chunk: the sync is over, nothing else is waiting.
    if (i + 25 < valid.length) await new Promise((r) => setTimeout(r, 1200));
  }
  return results;
}

/**
 * Shape a wakatime-compatible heartbeat payload. entity is the (spoofed) file
 * path, category 'coding' counts as human coding on the dashboard, time is
 * unix seconds, and is_write marks a file save rather than passive editing.
 *
 * @param {string} entity    file path shown on the dashboard
 * @param {string} project   project name the heartbeat is filed under
 * @param {number} time      unix timestamp in seconds
 * @param {number} lineno    1-based line of the cursor
 * @param {number} cursorpos 1-based cursor column
 * @param {number} lines     total lines in the file
 * @param {boolean} isWrite  true = file save, false = passive editing
 * @returns {object} wakatime heartbeat payload (entity, type, category,
 *          time, project, lineno, cursorpos, lines, is_write)
 */
function makeHeartbeat(input) {
  const { entity, project, time, lineno, cursorpos, lines, isWrite } = input || {};
  // A missing/null argument used to throw on the destructuring itself —
  // the one input this boundary sanitizer could not sanitize. Defaulting
  // it lets the fallbacks below produce a usable payload instead.
  // Numeric fields are sanitized at this boundary: heartbeatFor always
  // passes clean values, but makeHeartbeat is exported — a direct caller
  // handing it NaN or negative positions would otherwise ship a payload
  // the api rejects (NaN JSON-encodes as null). Positions floor to
  // 1-based ints (0, NaN and negatives all become 1); a non-finite or
  // non-positive time falls back to now (a finite-but-negative timestamp
  // is just as unusable to the api as NaN, it just fails quieter).
  const posInt = (v) => Math.max(1, Math.floor(v) || 1);
  // Same boundary rule for the string fields: a missing/non-string entity
  // or project shipped as undefined/null and the api rejected the whole
  // beat. Fall back to plain usable values instead.
  const cleanEntity = typeof entity === 'string' && entity.trim() ? entity : 'untitled.txt';
  const cleanProject = typeof project === 'string' && project.trim() ? project : 'myproject';
  return {
    entity: cleanEntity,
    type: 'file',
    category: 'coding', // plain coding = human coding on the dashboard, never ai
    time: Number.isFinite(time) && time > 0 ? time : Date.now() / 1000,
    project: cleanProject,
    lineno: posInt(lineno),
    cursorpos: posInt(cursorpos),
    lines: posInt(lines),
    is_write: !!isWrite,
  };
}

module.exports = { sendHeartbeat, sendBulk, makeHeartbeat };
