# cloud typer bot

a telegram bot that types your code in the cloud and logs wakatime/hackatime hours while your laptop stays off.

you give it code, tell it how long, and it:

- "types" the file char by char with human pacing (realtime mode)
- or backfills the hours in one shot (instant mode)
- sends heartbeats to hackatime/wakatime exactly like the vscode plugin does
- hands the finished file back to you on telegram

## setup (~10 min)

1. telegram → @BotFather → `/newbot` → copy the token
2. hackatime → settings → copy your api key (wakatime.com works too, see `WAKA_API_URL` below)
3. push this folder to a private github repo
4. render.com → new → web service → connect the repo
   - build command: `npm install`
   - start command: `npm start`
   - instance type: free
5. add env vars in render:

| var | value |
| --- | --- |
| `BOT_TOKEN` | the botfather token |
| `WAKA_API_KEY` | your hackatime/wakatime api key |
| `WAKA_API_URL` | `https://hackatime.hackclub.com/api/hackatime/v1` (default) — for wakatime.com use `https://wakatime.com/api/v1` |
| `OWNER_ID` | your telegram id — see step 7 |
| `DEFAULT_PROJECT` | fallback project name if a run ever launches with no project picked — the wizard always asks, so in practice this only fires as a defensive fallback (`myproject` if this is unset too) |
| `WAKA_USER` | hackatime username/id — only needed if `current` 404s on your server |
| `PORT` | health server port — render sets this automatically, leave unset locally |

6. deploy, wait for it to go live
7. open your bot in telegram → `/id` → copy the number → set `OWNER_ID` in render → redeploy. this locks the bot so only you can use it
8. uptimerobot → new monitor → `https://your-app.onrender.com/health` → every 5 min (keeps the free instance awake)

## usage

1. send the bot a code file (1MB max, counted in bytes — a file of multi-byte characters counts more than its character count) or paste 200+ chars of code. the queue holds up to 25 files — /start a run to consume it, or /clearqueue to make room for more
2. `/start` → pick duration → mode → speed → project → ▶ start
3. `/status` to watch progress, `/stop` to end early (partial file is sent), `/getfile` to grab the file anytime

### the /start wizard

the wizard walks you through five steps:

1. **duration** — preset buttons (2h, 4h, 6h, 8h, 10h) or a custom minute count (15–840, 14h max — keep it human)
2. **mode** — realtime (types live, safest) or instant (backfills the hours in one bulk sync, top-up only)
3. **speed** — slow / normal / fast typing pace
4. **project** — quick-pick `webos`, `eswebsite`, or type a custom name
5. **confirm** — shows the files, total hours, and an estimated heartbeat count before you hit ▶ start

the total duration is split across your files by size — a bigger file gets a bigger share of the time.

each wizard step waits up to 30 minutes — after that the wizard expires and its buttons stop working, so `/start` again from the top.

finished files arrive on telegram automatically as each completes. launching a run consumes the queue — anything you upload mid-run stacks up for the next one. every run also saves its files to `out/` with a timestamped filename, so reruns never overwrite earlier ones.

### command reference

| command | what it does |
| ------- | ------------ |
| `/start` | configure and launch a run (duration → mode → speed → project) |
| `/status` | live progress — percent, ETA, heartbeats sent/failed |
| `/stop` | end the run early; the partial file is sent |
| `/getfile` | download the typed files — the current run's files first, falling back to the 5 newest files in `out/` |
| `/queue` | see what's loaded |
| `/clearqueue` | drop all loaded files |
| `/name <file>` | rename the last loaded file (letters, digits, `_ . -` and space only, max 80 chars — the bot rejects anything else to keep filenames safe on disk) |
| `/id` | your chat id (for `OWNER_ID`) |
| `/help` | list of commands |

file naming matters: the dashboard language comes from the extension, so `style.css` shows up as CSS, `app.js` as JavaScript. rename a pasted source with `/name style.css`. uploaded filenames are made safe automatically — dots-only names (`..`) become `uploaded-code.txt`, and names over 100 chars (or 100 bytes, for multibyte names) are shortened (extension kept) so the saved file always fits filesystem limits. custom project names are capped at 50 chars the same way.

## the two modes

**realtime** — runs live for the full duration. heartbeats go out throttled (~1 per 2 min plus "saves"), same cadence as the real vscode plugin. the first beat goes out after ~8s so the dashboard shows the run as active right away, and between files it takes a 20–60s pause like a person switching documents. safest and most natural — recommended.

**instant** — sends heartbeats covering the past N hours in one bulk sync. this is the same "offline sync" pattern the official plugins use when you code without internet and sync later. every 15th heartbeat is marked a save (plus a save at the end of each file and a final save), mirroring the realtime pattern. good as an occasional top-up. don't run it daily with huge numbers — keep your totals human (6–10h a day max).

## how the dashboard reads it

- language ← file extension of the entity path
- project ← the project you pick at launch
- editor/os ← we send the vscode-on-windows user agent, so it blends with your existing stats instead of showing a random linux box
- category ← plain `coding`, which counts as human coding, never ai

## file map

- `server.js` — boots the express health server first (`/` + `/health`, JSON 404 for anything else), then starts the telegram bot
- `package.json` — `npm start` entry point (`server.js`) and the three dependencies (dotenv, express, node-telegram-bot-api)
- `.env.example` — placeholder template for the env vars in the setup table above; copy it to `.env` and fill it in (`.env` itself is gitignored)
- `.gitignore` — keeps `node_modules/`, `.env` (your bot token + api key) and `out/` (typed output) out of git
- `bot.js` — the whole telegram surface: commands, the `/start` wizard, file uploads, and delivering finished files
- `typer.js` — `TyperRun`: realtime char-by-char typing with human pacing, or instant backfill; owns the per-run state and the `/status` snapshot
- `waka.js` — heartbeat payloads and POSTs to the hackatime/wakatime api (single + bulk)
- `test/app.test.js` — node:test coverage for TyperRun (realtime + instant, stop), the waka single + bulk heartbeat sync, the bot wizard (stubbed Telegram + fetch, no network) and the health server's routes + SIGTERM shutdown; run with `npm test`
- `out/` — gitignored; created automatically at boot by `typer.js`, so no manual setup — every run's typed files land here with a timestamped name, so reruns never overwrite earlier ones

## rules

- realistic hours. 24h/day looks non-human on any system
- custom durations are capped at 840 min (14h max) — in the /start wizard and in `TyperRun` itself, so a stale or hand-crafted duration button (or a direct caller) above 840 min is rejected the same way
- realtime by default, instant sparingly
- one run at a time — `/start` won't launch a new run while one is active; check `/status` or end it with `/stop`
- until `OWNER_ID` is set the bot is unlocked — anyone who finds it can use it. don't share the bot username until after setup step 7
- never commit your `.env` — it holds the bot token and api key. `.gitignore` already excludes it; `.env.example` is the template to copy from
- don't run copilot chat / claude code on the same tracked account mid-run

## troubleshooting

- bot silent → `OWNER_ID` wrong (check `/id`), or render logs show a polling error (bad token)
- heartbeats failing → check `WAKA_API_KEY` / `WAKA_API_URL` in render env; `/status` shows the failed count. if you see 404s on hackatime, set `WAKA_USER` to your hackatime username/id
- a mistyped `WAKA_API_URL` (missing `https://`, wrong scheme) no longer fails every heartbeat — the bot logs it at boot and falls back to the hackatime default; check the render logs if beats land on the wrong server
- heartbeat posts time out after 15s — a stalled api fails fast and the loop keeps going instead of freezing the run; if `/status` shows the failed count climbing, the api or key is still the problem
- render sleeping → uptimerobot monitor on `/health`
- redeploy wipes in-memory state → the queue, the `/start` wizard step and any live run all live in memory. after a redeploy, re-send your files and `/start` again
- stale inline buttons → buttons from a pre-redeploy wizard (duration, mode, project, ▶ start) are expired on purpose: tapping one tells you to `/start` again instead of launching a run with missing options
- run failed to start → the files stay queued — just `/start` again (a failed launch no longer wedges the bot on "a run is already active")
- added a file (or renamed one, or cleared the queue) after the confirm screen → the confirm screen is re-sent with the updated file list — check it, then ▶ start
- env vars pasted with stray spaces/newlines are trimmed automatically — a padded `BOT_TOKEN` / `WAKA_API_KEY` / `WAKA_API_URL` / `WAKA_USER` no longer breaks auth or heartbeats
- run stops early with no error in chat → its output file couldn't be written (`out/` deleted mid-run, or the disk full). the run stops itself instead of crashing the bot — check the render logs for "typing write failed", then `/start` again
- stopping an instant run mid-backfill halts it — heartbeats already sent stay on the dashboard, but no files are written or delivered
- in instant mode a failed output write is logged as "instant write failed" and the run still completes — the file just isn't delivered; check the render logs, then `/start` again
- empty or binary file uploads are rejected — send a plain text/code file (1MB max)
- sent a photo/screenshot of code → the bot can't read photos; it replies asking you to send the code as a file (attach → file/document) or paste it as text instead
- pasted code starting with a `//` or `/*` comment queues like any other paste — only real commands (`/start`, `/queue`, …) are treated as commands
- queue is full (25 files max) — /start a run to consume the queue, or /clearqueue to drop it; the queue recap also lists only the first names that fit, then counts the rest, so a long queue never overflows telegram's message limit
- file upload fails with 'could not read that file' → fetching the file from telegram failed or timed out after 30s (slow link, a file near the 1MB cap, or an expired file link) — send it again, or paste the code instead
- local test: `npm install`, copy `.env.example` to `.env`, fill it, `npm test` (syntax-checks the four source files, then runs the unit tests in `test/`), then `npm start`
