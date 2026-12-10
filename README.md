# Earshot

Record an in-person meeting from Even G2 glasses, act on what Graham flagged, and file the transcript in Granola.

```
G2 glasses ──Bluetooth──▶ Earshot app (inside the Even app on the iPhone)
   open: start, exit: stop     │  30 s PCM chunks + "who is speaking" tags + tap markers
   tap: flag for action        ▼
                         relay/  Cloudflare Worker "earshot-relay" + R2 "earshot-audio"
                               │  signed WAV URL ──▶ Deepgram (speakers labelled) ──callback──┐
                               ▼                                                              │
             gOS: 03 System/Inbox/Glasses/<date> <time> glasses <id>.md ◀─ transcript note ◀───┘
                               │  fires
                               ▼
             gOS routine "Glasses inflow": import to Granola, act on taps and
             "Claude, ..." requests, mark processed. The C-3PO sweep handles the rest later.
```

Scoping doc: https://claude.ai/artifact/4kc4qAX7U1nZue6tdsua6W. The gOS side (inflow routine, C-3PO sweep note) is gOS PR #78, merged once the app is validated.

## Pieces

| Folder | What it is |
| --- | --- |
| `app/` | Even Hub app (SDK 0.0.16). HTML/JS in the Even app's WebView, built with Vite, packed with the Even Hub CLI. `src/main.js` is the glasses and phone UI, `src/uploader.js` a retrying upload queue, `src/lib.js` chunking and the speaker-role summary. `icon.png` follows Even's 24x24 icon rules. |
| `relay/` | Cloudflare Worker. Stores chunks in R2, gives Deepgram a signed WAV URL, turns the callback into a Granola-format transcript, labels Graham's voice from the glasses' own self/other speaker tags, commits the note to gOS, fires the inflow routine, deletes the audio. `src/transcribe.js` is the swappable speech-to-text boundary. |

Glasses: **opening Earshot from the glasses menu starts recording right away. Opening it from the phone's app menu does not**; there the phone page's Start/Stop button starts it, and the idle glasses stay blank. (The Even app tells Earshot which menu opened it; if it says nothing within 3 s, Earshot assumes the phone and waits.) While recording, the corner shows just a stopwatch and one tally line per flag. A **tap** flags the moment for action (or resumes a paused mic). Taps wait about a third of a second so a double tap never leaves a stray flag. **Double tap** opens a centered, outlined "Save and exit?" box with Yes over No (a `<` marks the choice; scroll moves only between the two, tap confirms; Yes is selected first). No keeps recording. Yes asks a second question in the same box, **"Send to Claude and Granola?"**: Yes saves and files it as usual; No is the exit ramp for an accidental or unimportant recording, which deletes the audio on the relay and files nothing (no gOS note, no Granola import, no routine run). Another double tap or 10 s of nothing closes either box and keeps recording. The phone's Save and exit button always sends. When idle, double tap exits. Save and exit waits up to 10 s for the relay to accept the recording before closing, so the transcript lands in gOS within about a minute; if the relay is slower, Earshot closes anyway and the relay finishes the session on its own 5 to 12 minutes later. If offline, keep the phone online to finish saving.

**Live captions (optional, off by default):** tick "Live captions (translated to English)" on the phone. While recording, the glasses show a rolling caption of what is said, with any other language translated to English, about a second behind speech and refreshed at most about three times a second. It streams the same audio to Soniox (one model does transcription and translation; about $0.18 per hour) using a short-lived key the relay mints, so the Soniox key never reaches the phone. It is separate from the saved transcript: the Deepgram recording, gOS note and routine work exactly as before, and if captions fail the recording carries on with a one-line notice. Needs `SONIOX_API_KEY` on the relay. Recordings with no speech at all file nothing (no gOS note, no routine run).

Display: nearly empty on purpose. While recording, only a stopwatch counting up from 0:00 in the top right and one tally line per flag beside it (`12:34  ||`). A short "Mic paused" line appears if the mic drops, and the "Saving... / Transcribing now" confirmations show after you stop.

Relay backstop: every 5 minutes the Worker finishes any session that is still "recording" but has had no audio for 5 minutes (force-quit, phone died, closed from the Even app), using the chunks that arrived.

Tests: `npm test` in `app/` and `relay/`; CI runs both, packs the app and dry-runs the Worker deploy. The relay has also run end to end under `wrangler dev` with `DRY_RUN=1`.

## Setup (once, on the Mac)

Never paste a key into chat; paste it only at the terminal prompt or into the phone app.

**1. Relay (Cloudflare).** Its own Worker and bucket; nothing else on the account is touched.
```bash
cd relay && npm install
npx wrangler login
npx wrangler r2 bucket create earshot-audio
openssl rand -hex 32                     # copy: this is APP_TOKEN, also typed into the phone
npx wrangler secret put APP_TOKEN
openssl rand -hex 32 | npx wrangler secret put SIGNING_SECRET
npx wrangler secret put DEEPGRAM_API_KEY # console.deepgram.com > API Keys > Create (Member role)
npx wrangler secret put GITHUB_TOKEN     # fine-grained PAT: gcepi/gOS only, Contents read and write
npx wrangler secret put SONIOX_API_KEY   # optional, live captions: console.soniox.com > API keys
npx wrangler deploy                      # prints https://earshot-relay.<subdomain>.workers.dev
curl https://earshot-relay.<subdomain>.workers.dev/health
```
Required backstop, so abandoned or failed sessions never keep audio forever (14 days leaves time to re-run a failed transcription):
```bash
npx wrangler r2 bucket lifecycle add earshot-audio expire-sessions sessions/ --expire-days 14 -y
```
If a transcription fails, the relay keeps the audio and marks the session `failed` (the phone shows it). Re-run it with
`curl -X POST -H "Authorization: Bearer $APP_TOKEN" -H "Content-Type: application/json" -d '{"chunkCount":0}' https://earshot-relay.<subdomain>.workers.dev/sessions/<id>/finish`.

**2. App (Even Hub).**
```bash
cd ../app && npm install
# app.json: replace REPLACE-WITH-YOUR-SUBDOMAIN in the network whitelist with the Worker host
npx evenhub login
npm run pack && npm run create           # later versions: bump version in app.json, npm run pack, npm run upload -- -m "what changed"
npx evenhub promote 0.1.0 --to beta
npx evenhub testers add <your Even account email>
```
Accept the tester invite, then install Earshot from the Even app. Earshot shows **Installed version** at the top of the phone screen, using the version in `app.json`. To send an update to beta testers, upload the new package, promote that version to beta, and update Earshot in the Even app. A GitHub merge or a local package build alone does not update the beta. For quick iteration instead: `npm run dev`, then `npm run qr` and scan from the Even app (phone and Mac on the same Wi-Fi).

**3. Phone.** Open Earshot in the Even app, enter the relay address and APP_TOKEN, Save. It should say "Relay reachable."

**4. Glasses inflow routine** (after gOS PR #78 merges): claude.ai/code/routines, name "Glasses inflow", repo gOS, connectors Granola, Google Calendar, Gmail, Todoist, prompt `Follow "03 System/Agent/routines/glasses-inflow.md" in the gOS repo.` Add an API trigger if offered and store it on the relay with `npx wrangler secret put ROUTINE_FIRE_URL` and `ROUTINE_FIRE_TOKEN`; add a fallback schedule 30 minutes before the C-3PO sweep, so anything a missed fire left behind is in Granola before the sweep reads it: cron `30 5,16 * * *` (the routine page's cron is UTC; that is 12:30 AM and 11:30 AM Eastern in winter, an hour later in summer). The fire call needs the `anthropic-version` and `anthropic-beta: experimental-cc-routine-2026-04-01` headers; the relay sends them.

**Pull now (Apple Shortcut):** `POST /pull` with `Authorization: Bearer <APP_TOKEN>` fires the inflow routine on demand, so the routine token never leaves the relay. It answers 202 with a `message` that also says how many recordings are still being transcribed.

## Tests

1. **Two minutes:** open Earshot from the glasses menu (recording starts on its own), talk with someone (or play a video), tap once, say "Claude, add a task to test Earshot", then double tap and tap Yes twice (save and exit, then send). Expect a note in gOS `03 System/Inbox/Glasses/` within a few minutes. `npx wrangler tail` in `relay/` shows the flow.
2. **One hour,** on a real meeting: recording survives the phone locking, battery drain is acceptable, and "Graham" lines really are Graham.

## Known limits

- Uploads are held in memory; force-quitting the app mid-meeting loses anything not yet uploaded (about 30 s plus whatever was queued offline); the relay's 5-minute backstop still files the rest. Exiting from the glasses waits for uploads to finish.
- A Hub app runs only while its page is open in the Even app: leaving Earshot for another part of the Even app ends it (the Even app warns first). Even's built-in features such as Conversate run at the system level; the Hub SDK (0.0.16) offers no background mode for third-party apps.
- Android can suspend the app and stop the mic; it re-opens the mic on return to the foreground. iPhone keeps it running.
- Speakers other than Graham are generic (`Speaker 2`, `Speaker 3`).
