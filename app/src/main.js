// Earshot for Even G2.
//
// Glasses: recording starts when Earshot opens (map the launch shortcut in
// Even's own settings; the app claims no gesture for start/stop). A tap while
// recording flags the moment for action; double tap asks "Exit Earshot?" and
// Yes stops, saves and exits. The display stays almost empty: a stopwatch and
// one tally line per flag in the top right. The phone page shows status and
// holds the relay settings. Audio goes to the relay in 30 s chunks;
// the relay transcribes it, commits the transcript to gOS, and a Claude
// routine acts on Graham's explicit prompts and files it in Granola.

import { AudioInputSource, StartUpPageCreateResult, waitForEvenAppBridge } from "@evenrealities/even_hub_sdk";
import { ChunkBuilder, formatStopwatch, inputKind, isoWithOffset, newSessionId, tallyMarks, toBytes } from "./lib.js";
import { Uploader } from "./uploader.js";

// Two text containers on the 576x288 display: messages (captures input) and the
// small stopwatch corner at the top right.
const MAIN = { containerID: 1, containerName: "main" };
const CORNER = { containerID: 2, containerName: "corner" };
const STALL_MS = 15_000; // no audio for this long while recording = mic paused
const DISPLAY_TICK_MS = 1_000; // stopwatch; only the short corner text is resent, and only when it changes
const CONFIRM_TIMEOUT_MS = 10_000; // an unanswered exit prompt closes itself (recording continues)
const EXIT_AFTER_SAVE_MS = 3_500; // time to read the "Transcribing now" confirmation before exiting

const DEFAULT_RELAY = "https://earshot-relay.gcepica.workers.dev";
const $ = (id) => document.getElementById(id);

const state = {
  bridge: null,
  settings: { relayUrl: DEFAULT_RELAY, token: "", micSource: "glasses" },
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
  if (state.confirm) {
    const yes = state.confirm.choice === "yes" ? "> Yes" : "  Yes";
    const no = state.confirm.choice === "no" ? "> No" : "  No";
    return `Exit Earshot?\nThis stops the recording.\n\n${yes}      ${no}`;
  }
  let text = "";
  if (!configured()) text = "Earshot\n\nOpen the phone app to set\nthe relay address and token.";
  else if (r?.stalled) text = "Mic paused. Tap to resume.";
  else if (!r && state.uploader?.pending) text = `Saving... ${state.uploader.pending} left\nKeep the phone online.`;
  if (state.flash) text = text ? `${state.flash}\n\n${text}` : state.flash;
  return text;
}

function render() {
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

/* ------------------------------------------------------------- recording */

function configured() {
  return Boolean(state.settings.relayUrl && state.settings.token);
}

function micSource() {
  return state.settings.micSource === "phone" ? AudioInputSource.Phone : AudioInputSource.Glasses;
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

function openConfirm() {
  closeConfirm();
  state.confirm = { choice: "no", timer: setTimeout(() => closeConfirm(true), CONFIRM_TIMEOUT_MS) };
  render();
}

function closeConfirm(rerender = false) {
  if (state.confirm) clearTimeout(state.confirm.timer);
  state.confirm = null;
  if (rerender) render();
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

async function onInput(kind) {
  if (state.confirm) {
    switch (kind) {
      case "scrollUp":
      case "scrollDown":
        state.confirm.choice = state.confirm.choice === "yes" ? "no" : "yes";
        clearTimeout(state.confirm.timer);
        state.confirm.timer = setTimeout(() => closeConfirm(true), CONFIRM_TIMEOUT_MS);
        return render();
      case "click": {
        const yes = state.confirm.choice === "yes";
        closeConfirm(true);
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
      if (state.rec?.stalled) return resumeMic();
      if (state.rec) return flagAction();
      if (configured() && !state.uploader?.pending) return startRecording();
      return;
    case "doubleClick":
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
  state.settings = { relayUrl: $("relayUrl").value.trim(), token: $("token").value.trim(), micSource: $("micSource").value };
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
    if (meta && meta.status !== h.status) remember({ ...h, status: meta.status === "done" ? "done, in gOS" : meta.status === "failed" ? `failed: ${meta.error || "transcription"}` : meta.status });
  }
}

/* ------------------------------------------------------------------ boot */

async function main() {
  state.bridge = await waitForEvenAppBridge();
  await loadSettings();
  makeUploader();

  const created = await state.bridge.createStartUpPageContainer({
    containerTotalNum: 2,
    textObject: [
      { xPosition: 0, yPosition: 48, width: 576, height: 240, ...MAIN, content: "", isEventCapture: 1 },
      { xPosition: 400, yPosition: 0, width: 176, height: 44, ...CORNER, content: "", isEventCapture: 0 },
    ],
  });
  if (created !== StartUpPageCreateResult.success) console.warn("startup page result", created);

  state.bridge.onEvenHubEvent((event) => {
    if (event.audioEvent) return onAudio(event.audioEvent);
    const kind = inputKind(event);
    if (kind) onInput(kind);
  });

  $("settings").addEventListener("submit", saveSettings);
  $("toggle").addEventListener("click", () => (state.rec ? stopRecording() : startRecording()));
  $("refresh").addEventListener("click", refreshHistory);
  render();
  // Opening Earshot starts a recording; exiting stops it.
  if (configured()) startRecording();
}

main().catch((e) => {
  $("status").textContent = `Startup failed: ${e.message}`;
  console.error(e);
});
