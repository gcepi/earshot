// Earshot for Even G2.
//
// Glasses: opening Earshot does not record. A tap starts recording (or the
// phone's Start button); a tap while recording flags the moment for action.
// Double tap while recording opens a centred, outlined "Exit Earshot?" box with
// Yes and No stacked: scroll moves the selection, tap picks it. Yes stops,
// saves and exits; idle, double tap just exits. The display stays almost
// empty: a stopwatch and one tally line per flag in the top right. The phone page shows status and
// holds the relay settings. Audio goes to the relay in 30 s chunks;
// the relay transcribes it, commits the transcript to gOS, and a Claude
// routine acts on Graham's explicit prompts and files it in Granola.

import { AudioInputSource, StartUpPageCreateResult, waitForEvenAppBridge } from "@evenrealities/even_hub_sdk";
import { ChunkBuilder, formatStopwatch, inputKind, isoWithOffset, newSessionId, tallyMarks, toBytes } from "./lib.js";
import { Uploader } from "./uploader.js";
import { LiveCaptions } from "./live.js";

// Two text containers on the 576x288 display: messages (captures input) and the
// small stopwatch corner at the top right.
const MAIN = { containerID: 1, containerName: "main" };
const CORNER = { containerID: 2, containerName: "corner" };
// Exit prompt page: an outlined box in the middle with a title and a Yes/No list.
const BOX = { containerID: 3, containerName: "exitbox" };
const CHOICES = { containerID: 4, containerName: "exitchoices" };
const TAP_HOLD_MS = 350; // a double tap arrives as tap, tap, double tap: hold single taps this long
const STALL_MS = 15_000; // no audio for this long while recording = mic paused
const DISPLAY_TICK_MS = 1_000; // stopwatch; only the short corner text is resent, and only when it changes
const CONFIRM_TIMEOUT_MS = 10_000; // an unanswered exit prompt closes itself (recording continues)
const EXIT_AFTER_SAVE_MS = 3_500; // time to read the "Transcribing now" confirmation before exiting

const DEFAULT_RELAY = "https://earshot-relay.gcepica.workers.dev";
const $ = (id) => document.getElementById(id);

const state = {
  bridge: null,
  settings: { relayUrl: DEFAULT_RELAY, token: "", micSource: "glasses", live: false },
  live: null, // LiveCaptions while recording with live captions on
  caption: "", // latest caption text for the glasses
  uploader: null,
  rec: null, // { id, startedAt, builder, seq, markers, lastAudioAt, stalled }
  flash: null,
  confirm: null, // { choice: "no" | "yes", timer } while the exit prompt is up
  shown: {}, // last text sent to each container, so unchanged text is never resent over Bluetooth
  history: [],
};

/* ---------------------------------------------------------------- display */

async function send(container, text) {
  if (state.shown[container.containerName] === text) return;
  state.shown[container.containerName] = text;
  if (!state.bridge) return;
  await state.bridge.textContainerUpgrade({ ...container, content: text }).catch(() => {});
}

function cornerText() {
  const r = state.rec;
  if (!r) return "";
  const marks = tallyMarks(r.markers);
  return marks ? `${formatStopwatch(Date.now() - r.startMs)}  ${marks}` : formatStopwatch(Date.now() - r.startMs);
}

function mainText() {
  const r = state.rec;
  let text = "";
  if (!configured()) text = "Earshot\n\nOpen the phone app to set\nthe relay address and token.";
  else if (!r && !state.uploader?.pending && !state.flash) text = "Tap to start recording";
  else if (r?.stalled) text = "Mic paused. Tap to resume.";
  else if (r && state.caption) text = state.caption;
  else if (!r && state.uploader?.pending) text = `Saving... ${state.uploader.pending} left\nKeep the phone online.`;
  if (state.flash) text = text ? `${state.flash}\n\n${text}` : state.flash;
  return text;
}

function render() {
  if (state.confirm) {
    $("glasses-preview").textContent = "[ Exit Earshot? ]\n  Yes\n  No";
    send(CORNER, cornerText());
    renderPhone();
    return;
  }
  const main = mainText();
  $("glasses-preview").textContent = [cornerText(), main].filter(Boolean).join("\n\n") || "(blank)";
  send(CORNER, cornerText());
  send(MAIN, main);
  renderPhone();
}

function flash(msg, ms = 4000) {
  state.flash = msg;
  render();
  setTimeout(() => {
    if (state.flash === msg) {
      state.flash = null;
      render();
    }
  }, ms);
}

/* ---------------------------------------------------------------- pages */

function normalPage() {
  return {
    containerTotalNum: 2,
    textObject: [
      { xPosition: 0, yPosition: 48, width: 576, height: 240, ...MAIN, content: "", isEventCapture: 1 },
      { xPosition: 400, yPosition: 0, width: 176, height: 44, ...CORNER, content: "", isEventCapture: 0 },
    ],
  };
}

function exitPage() {
  // Centred outlined box (title text) with the Yes/No list stacked inside it.
  // Every container sets zOrderIndex because they overlap.
  return {
    containerTotalNum: 3,
    textObject: [
      { xPosition: 400, yPosition: 0, width: 176, height: 44, ...CORNER, content: cornerText(), isEventCapture: 0, zOrderIndex: 1 },
      { xPosition: 168, yPosition: 54, width: 240, height: 180, ...BOX, content: "Exit Earshot?", borderWidth: 2, borderColor: 15, borderRadius: 8, paddingLength: 10, isEventCapture: 0, zOrderIndex: 2 },
    ],
    listObject: [
      {
        xPosition: 208, yPosition: 104, width: 160, height: 110, ...CHOICES, zOrderIndex: 3, isEventCapture: 1,
        itemContainer: { itemCount: 2, itemWidth: 160, isItemSelectBorderEn: 1, itemName: ["Yes", "No"] },
      },
    ],
  };
}

async function showPage(page) {
  state.shown = {}; // a rebuilt page starts empty, so resend everything
  await state.bridge.rebuildPageContainer(page).catch((e) => console.warn("rebuild failed", e));
}

/* ------------------------------------------------------------- recording */

function configured() {
  return Boolean(state.settings.relayUrl && state.settings.token);
}

function micSource() {
  return state.settings.micSource === "phone" ? AudioInputSource.Phone : AudioInputSource.Glasses;
}

const CAPTION_MIN_MS = 300; // at most ~3 caption updates a second over Bluetooth
let captionTimer = null;
function setCaption(text) {
  state.caption = text;
  if (captionTimer) return;
  captionTimer = setTimeout(() => {
    captionTimer = null;
    render();
  }, CAPTION_MIN_MS);
}

function startLive() {
  if (!state.settings.live) return;
  state.caption = "";
  state.live = new LiveCaptions({
    getToken: () => state.uploader.liveToken(),
    onText: setCaption,
    onError: (msg) => {
      state.live = null;
      state.caption = "";
      flash(`Live captions off: ${msg}`, 5000); // recording continues either way
    },
  });
  state.live.start();
}

function stopLive() {
  state.live?.stop();
  state.live = null;
  state.caption = "";
}

async function startRecording() {
  if (state.rec || !configured()) return;
  const rec = {
    id: newSessionId(),
    startMs: Date.now(),
    startedAt: isoWithOffset(),
    micSource: state.settings.micSource,
    builder: new ChunkBuilder(),
    seq: 0,
    markers: 0,
    lastAudioAt: Date.now(),
    stalled: false,
  };
  state.rec = rec;
  state.uploader.startSession(rec).catch((e) => flash(`Relay refused start: ${e.message}`, 8000));
  const ok = await state.bridge.audioControl(true, micSource()).catch(() => false);
  if (!ok) {
    state.rec = null;
    flash("Could not open the mic.");
    return;
  }
  remember({ id: rec.id, startedAt: rec.startedAt, status: "recording" });
  startLive();
  render();
}

function sendChunk(chunk) {
  const r = state.rec;
  if (!chunk || !r) return;
  const seq = r.seq++;
  state.uploader.sendChunk(r.id, seq, chunk).catch((e) => flash(`Chunk ${seq} rejected: ${e.message}`, 8000));
}

function onAudio(audio) {
  const r = state.rec;
  if (!r) return;
  const pcm = toBytes(audio.audioPcm);
  if (!pcm.length) return;
  r.lastAudioAt = Date.now();
  if (r.stalled) {
    r.stalled = false;
    render();
  }
  state.live?.push(pcm);
  sendChunk(r.builder.push(pcm, audio.speakerRole));
}

function flagAction() {
  const r = state.rec;
  if (!r) return;
  r.markers += 1;
  const markerId = `m${r.markers}${Math.random().toString(36).slice(2, 8)}`; // one id per tap, so a retry can't double it
  state.uploader.sendMarker(r.id, r.builder.elapsedMs, markerId).catch((e) => flash(`Flag ${r.markers} not saved: ${e.message}`, 8000));
  render(); // the new tally line in the corner is the confirmation
}

/** Stops, flushes and finishes. Resolves true once the relay has the whole session. */
async function stopRecording() {
  const r = state.rec;
  if (!r) return false;
  state.rec = null; // first, so a second stop gesture during the await is a no-op
  stopLive();
  const endedAt = isoWithOffset();
  const closed = await state.bridge.audioControl(false).catch(() => false);
  if (closed === false) console.warn("mic close was not confirmed");
  const last = r.builder.take();
  if (last) state.uploader.sendChunk(r.id, r.seq++, last).catch((e) => flash(`Last chunk rejected: ${e.message}`, 8000));
  remember({ id: r.id, startedAt: r.startedAt, status: "uploading" });
  flash("Stopped. Saving...");
  try {
    const meta = await state.uploader.finish(r.id, endedAt, r.seq);
    remember({ id: r.id, startedAt: r.startedAt, status: meta.status });
    if (meta.status === "empty") flash("Nothing was recorded.", 6000);
    else flash("Uploaded. Transcribing now; check gOS and Granola shortly.", 6000);
    return true;
  } catch (e) {
    remember({ id: r.id, startedAt: r.startedAt, status: `failed: ${e.message}` });
    flash(`Save failed: ${e.message}`, 10000);
    return false;
  }
}

async function resumeMic() {
  const r = state.rec;
  if (!r) return;
  await state.bridge.audioControl(true, micSource()).catch(() => {});
  r.lastAudioAt = Date.now();
  r.stalled = false;
  render();
}

setInterval(() => {
  const r = state.rec;
  if (r && !r.stalled && Date.now() - r.lastAudioAt > STALL_MS) {
    r.stalled = true;
    render();
  }
}, 5000);
setInterval(() => state.rec && render(), DISPLAY_TICK_MS);

/* ----------------------------------------------------------------- input */

async function openConfirm() {
  if (state.confirm) return;
  state.confirm = { timer: setTimeout(() => closeConfirm(true), CONFIRM_TIMEOUT_MS) };
  await showPage(exitPage());
  render();
}

async function closeConfirm(rerender = false) {
  if (!state.confirm) return;
  clearTimeout(state.confirm.timer);
  state.confirm = null;
  if (rerender) {
    await showPage(normalPage());
    render();
  }
}

// Single taps wait TAP_HOLD_MS so the first taps of a double tap never flag or start anything.
let pendingTap = null;
function holdTap(fn) {
  clearTimeout(pendingTap);
  pendingTap = setTimeout(() => {
    pendingTap = null;
    fn();
  }, TAP_HOLD_MS);
}
function cancelTap() {
  clearTimeout(pendingTap);
  pendingTap = null;
}

async function exitApp() {
  if (state.rec) {
    const saved = await stopRecording();
    if (!saved) return; // stay open: the error is on screen and the phone keeps retrying
    await new Promise((res) => setTimeout(res, EXIT_AFTER_SAVE_MS));
  }
  if (state.uploader?.pending) return flash("Still saving. Keep the phone online.");
  await state.bridge.shutDownPageContainer(0);
}

async function onInput(kind, event) {
  if (state.confirm) {
    switch (kind) {
      case "scrollUp":
      case "scrollDown":
        // The list moves its own highlight; just keep the prompt open while choosing.
        clearTimeout(state.confirm.timer);
        state.confirm.timer = setTimeout(() => closeConfirm(true), CONFIRM_TIMEOUT_MS);
        return;
      case "click": {
        const le = event?.listEvent;
        const yes = le ? le.currentSelectItemName === "Yes" || le.currentSelectItemIndex === 0 : false;
        await closeConfirm(true);
        return yes ? exitApp() : undefined;
      }
      case "doubleClick":
        return closeConfirm(true);
      default:
        break; // exit and lifecycle events fall through below
    }
  }
  switch (kind) {
    case "click":
      return holdTap(() => {
        if (state.confirm) return;
        if (state.rec?.stalled) return resumeMic();
        if (state.rec) return flagAction();
        if (configured() && !state.uploader?.pending) return startRecording();
      });
    case "doubleClick":
      cancelTap();
      if (state.rec) return openConfirm();
      return exitApp();
    case "exit":
      // Closed from outside (the Even app's own exit): save what we have. If the
      // page dies first, the relay's 5-minute backstop finishes the session.
      closeConfirm();
      if (state.rec) return stopRecording();
      return;
    case "foreground":
      // Android can suspend the WebView; re-open the mic when we come back.
      if (state.rec) return resumeMic();
      return;
    default:
      return;
  }
}

/* ------------------------------------------------------------ phone page */

function renderPhone() {
  const r = state.rec;
  $("status").textContent = r
    ? `Recording, ${formatStopwatch(Date.now() - r.startMs)}, ${r.markers} flags${r.stalled ? ", mic paused" : ""}`
    : configured()
      ? "Ready"
      : "Add the relay settings below";
  $("pending").textContent = state.uploader ? `${state.uploader.pending} uploads pending${state.uploader.lastError ? ` (retrying: ${state.uploader.lastError})` : ""}` : "";
  $("toggle").textContent = r ? "Stop recording" : "Start recording";
  $("toggle").disabled = !configured();
  // Built with textContent: statuses can carry relay error text, which must never be parsed as HTML.
  $("history").replaceChildren(
    ...state.history
      .filter((h) => h && typeof h.startedAt === "string")
      .map((h) => {
        const li = document.createElement("li");
        const when = document.createElement("strong");
        when.textContent = h.startedAt.slice(0, 16).replace("T", " ");
        li.append(when, ` ${String(h.status ?? "")}`);
        return li;
      }),
  );
}

async function remember(entry) {
  state.history = [entry, ...state.history.filter((h) => h.id !== entry.id)].slice(0, 8);
  renderPhone();
  await state.bridge?.setLocalStorage("history", JSON.stringify(state.history)).catch(() => {});
}

async function loadSettings() {
  try {
    const raw = await state.bridge.getLocalStorage("settings");
    if (raw) Object.assign(state.settings, JSON.parse(raw));
    const hist = await state.bridge.getLocalStorage("history");
    if (hist) state.history = JSON.parse(hist);
  } catch {
    /* first run */
  }
  $("relayUrl").value = state.settings.relayUrl;
  $("token").value = state.settings.token;
  $("micSource").value = state.settings.micSource;
  $("live").checked = Boolean(state.settings.live);
  // First run: put Settings at the top, so it can be reached without scrolling
  // (the Even app's page view does not always scroll).
  if (!configured()) document.querySelector("h1").after($("settings"));
}

function makeUploader() {
  state.uploader = configured() ? new Uploader({ relayUrl: state.settings.relayUrl, token: state.settings.token, onChange: renderPhone }) : null;
}

async function saveSettings(ev) {
  ev.preventDefault();
  if (state.rec) return flash("Stop recording before changing settings.");
  if (state.uploader?.pending) return flash("Wait for pending uploads before changing settings.");
  state.settings = { relayUrl: $("relayUrl").value.trim(), token: $("token").value.trim(), micSource: $("micSource").value, live: $("live").checked };
  await state.bridge.setLocalStorage("settings", JSON.stringify(state.settings));
  makeUploader();
  try {
    // An authenticated probe: 404 (unknown session) means the token works, 401 means it doesn't.
    const res = await fetch(`${state.settings.relayUrl.replace(/\/+$/, "")}/sessions/tokencheck00`, {
      headers: { Authorization: `Bearer ${state.settings.token}` },
    });
    if (res.status === 401) flash("Saved, but the relay rejected the token. Check it before recording.", 10000);
    else if (res.status === 404 || res.ok) flash("Settings saved. Relay reachable and token accepted.");
    else flash(`Saved, but relay answered ${res.status}.`);
  } catch {
    flash("Saved, but the relay could not be reached.");
  }
}

async function refreshHistory() {
  if (!state.uploader) return;
  for (const h of state.history.filter((x) => ["uploading", "submitting", "transcribing"].includes(x.status))) {
    const meta = await state.uploader.status(h.id).catch(() => null);
    if (meta && meta.status !== h.status) remember({ ...h, status: meta.status === "done" ? "done, in gOS" : meta.status === "failed" ? `failed: ${meta.error || "transcription"}` : meta.status === "empty" ? "no speech, nothing filed" : meta.status });
  }
}

/* ------------------------------------------------------------------ boot */

async function main() {
  state.bridge = await waitForEvenAppBridge();
  await loadSettings();
  makeUploader();

  const created = await state.bridge.createStartUpPageContainer(normalPage());
  if (created !== StartUpPageCreateResult.success) console.warn("startup page result", created);

  state.bridge.onEvenHubEvent((event) => {
    if (event.audioEvent) return onAudio(event.audioEvent);
    const kind = inputKind(event);
    if (kind) onInput(kind, event);
  });

  $("settings").addEventListener("submit", saveSettings);
  $("toggle").addEventListener("click", () => (state.rec ? stopRecording() : startRecording()));
  $("refresh").addEventListener("click", refreshHistory);
  render(); // opening Earshot never records on its own: tap on the glasses or Start on the phone
}

main().catch((e) => {
  $("status").textContent = `Startup failed: ${e.message}`;
  console.error(e);
});
