// Earshot for Even G2.
//
// Glasses: long press starts or stops recording, a tap while recording flags
// the moment for action, double tap exits when idle. The phone page shows
// status and holds the relay settings. Audio goes to the relay in 30 s chunks;
// the relay transcribes it, commits the transcript to gOS, and a Claude
// routine acts on Graham's explicit prompts and files it in Granola.

import { AudioInputSource, StartUpPageCreateResult, waitForEvenAppBridge } from "@evenrealities/even_hub_sdk";
import { ChunkBuilder, formatElapsed, inputKind, isoWithOffset, newSessionId, toBytes } from "./lib.js";
import { Uploader } from "./uploader.js";

const MAIN = { containerID: 1, containerName: "main" };
const STALL_MS = 15_000; // no audio for this long while recording = mic paused
const DISPLAY_TICK_MS = 10_000; // Bluetooth is precious; refresh the clock every 10 s

const DEFAULT_RELAY = "https://earshot-relay.gcepica.workers.dev";
const $ = (id) => document.getElementById(id);

const state = {
  bridge: null,
  settings: { relayUrl: DEFAULT_RELAY, token: "", micSource: "glasses" },
  uploader: null,
  rec: null, // { id, startedAt, builder, seq, markers, lastAudioAt, stalled }
  flash: null,
  history: [],
};

/* ---------------------------------------------------------------- display */

async function show(text) {
  $("glasses-preview").textContent = text;
  if (!state.bridge) return;
  await state.bridge.textContainerUpgrade({ ...MAIN, content: text }).catch(() => {});
}

function render() {
  const r = state.rec;
  let text;
  if (!configured()) {
    text = "Earshot\n\nOpen the phone app to set\nthe relay address and token.";
  } else if (r) {
    const flag = r.markers ? `   Flags: ${r.markers}` : "";
    const warn = r.stalled ? "\nMic paused. Tap to resume." : "\nTap: flag for action";
    text = `REC  ${formatElapsed(r.builder.elapsedMs)}${flag}${warn}\nLong press: stop`;
  } else if (state.uploader?.pending) {
    text = `Saving... ${state.uploader.pending} left\nKeep the phone online.`;
  } else {
    text = "Earshot\n\nLong press: start recording\nDouble tap: exit";
  }
  if (state.flash) text = `${state.flash}\n\n${text}`;
  show(text);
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
  flash("Recording started");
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
  flash(`Flagged for action (${r.markers})`, 2500);
}

async function stopRecording() {
  const r = state.rec;
  if (!r) return;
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
  } catch (e) {
    remember({ id: r.id, startedAt: r.startedAt, status: `failed: ${e.message}` });
    flash(`Save failed: ${e.message}`, 10000);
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

async function onInput(kind) {
  switch (kind) {
    case "longPress":
      return state.rec ? stopRecording() : startRecording();
    case "click":
      if (state.rec?.stalled) return resumeMic();
      return flagAction();
    case "doubleClick":
      if (state.rec) return flash("Long press to stop first.");
      if (state.uploader?.pending) return flash("Still saving. Keep the phone online.");
      return state.bridge.shutDownPageContainer(1);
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
    ? `Recording, ${formatElapsed(r.builder.elapsedMs)}, ${r.markers} flags${r.stalled ? ", mic paused" : ""}`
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
    containerTotalNum: 1,
    textObject: [{ xPosition: 0, yPosition: 0, width: 576, height: 288, ...MAIN, content: "Earshot", isEventCapture: 1 }],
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
}

main().catch((e) => {
  $("status").textContent = `Startup failed: ${e.message}`;
  console.error(e);
});
