# Earshot

Record an in-person meeting from Even G2 glasses, act on what Graham flagged, and file the transcript in Granola.

```
G2 glasses ──Bluetooth──▶ Earshot app (inside the Even app on the iPhone)
   long press: start/stop      │  30 s PCM chunks + "who is speaking" tags + tap markers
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

Glasses controls: **long press** starts or stops; **tap** while recording flags the moment for action (or resumes a paused mic); **double tap** exits when idle.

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
Accept the tester invite, then install Earshot from the Even app. For quick iteration instead: `npm run dev`, then `npm run qr` and scan from the Even app (phone and Mac on the same Wi-Fi).

**3. Phone.** Open Earshot in the Even app, enter the relay address and APP_TOKEN, Save. It should say "Relay reachable."

**4. Glasses inflow routine** (after gOS PR #78 merges): claude.ai/code/routines, name "Glasses inflow", repo gOS, connectors Granola, Google Calendar, Gmail, Todoist, prompt `Follow "03 System/Agent/routines/glasses-inflow.md" in the gOS repo.` Add an API trigger if offered and store it on the relay with `npx wrangler secret put ROUTINE_FIRE_URL` and `ROUTINE_FIRE_TOKEN`; add a fallback schedule 30 minutes before the C-3PO sweep, so anything a missed fire left behind is in Granola before the sweep reads it: cron `30 5,16 * * *` (the routine page's cron is UTC; that is 12:30 AM and 11:30 AM Eastern in winter, an hour later in summer). The fire call needs the `anthropic-version` and `anthropic-beta: experimental-cc-routine-2026-04-01` headers; the relay sends them.

## Tests

1. **Two minutes:** long press, talk with someone (or play a video), tap once, say "Claude, add a task to test Earshot", long press to stop. Expect a note in gOS `03 System/Inbox/Glasses/` within a few minutes. `npx wrangler tail` in `relay/` shows the flow.
2. **One hour,** on a real meeting: recording survives the phone locking, battery drain is acceptable, and "Graham" lines really are Graham.

## Known limits

- Uploads are held in memory; force-quitting the app mid-meeting loses anything not yet uploaded (about 30 s plus whatever was queued offline). The app refuses to exit from the glasses while uploads are pending.
- Android can suspend the app and stop the mic; it re-opens the mic on return to the foreground. iPhone keeps it running.
- Speakers other than Graham are generic (`Speaker 2`, `Speaker 3`).
