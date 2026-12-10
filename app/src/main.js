import { AudioInputSource, StartUpPageCreateResult, waitForEvenAppBridge } from "@evenrealities/even_hub_sdk";
import { ChunkBuilder, formatStopwatch, inputKind, isoWithOffset, newSessionId, tallyMarks, toBytes } from "./lib.js";
import { Uploader } from "./uploader.js";
import { LiveCaptions } from "./live.js";

// Fixed positions on the 576x288 glasses display.
const MAIN = { containerID: 1, containerName: "main" };
const CORNER = { containerID: 2, containerName: "corner" };
const EXIT_PROMPT = { containerID: 3, containerName: "exitPrompt" };
const TAP_HOLD_MS = 350; // a double tap arrives as tap, tap, double tap: hold single taps this long
const STALL_MS = 15_000; // no audio for this long while recording = mic paused
const DISPLAY_TICK_MS = 1_000; // stopwatch; only the short corner text is resent, and only when it changes
const CONFIRM_TIMEOUT_MS = 10_000; // an unanswered exit prompt closes itself (recording continues)
// Save and exit waits this long for the relay to accept the finish call before
// closing the page. Closing kills the request in flight, and the relay's
// quiet-session sweep then files the transcript 5 to 12 minutes late.
const FINISH_GRACE_MS = 10_000;

const DEFAULT_RELAY = "https://earshot-relay.gcepica.workers.dev";
const $ = (id) => document.getElementById(id);
// Opening Earshot from the glasses menu starts recording; opening it from the
// phone's app menu waits for the phone's Start button. The Even app pushes the
// source once, after the page loads, possibly before the bridge is ready, so
// listen on window from the first line. No answer in time counts as the phone.
const LAUNCH_SOURCE_WAIT_MS = 3_000;
let launchSource = null;
const launchListeners = [];
function setLaunchSource(raw) {
  if (launchSource || !raw) return;
  launchSource = /glass/i.test(String(raw)) ? "glassesMenu" : "appMenu";
  launchListeners.splice(0).forEach((fn) => fn(launchSource));
}
window.addEventListener("evenAppLaunchSource", (e) => setLaunchSource(e.detail?.launchSource ?? e.detail));
function waitForLaunchSource() {
  if (launchSource) return Promise.resolve(launchSource);
  return new Promise((resolve) => {
    launchListeners.push(resolve);
    setTimeout(() => resolve(launchSource || "appMenu"), LAUNCH_SOURCE_WAIT_MS);
  });
}

const state = {
  bridge: null,
  busy: "",
  exitAfterSave: false,
  sendOnExit: undefined, // false when the exit prompt's "Send to Claude and Granola?" got No
  closing: false,
  closed: false,
  audioDelivered: false,
  finishSettled: false, // the relay answered the finish call, or FINISH_GRACE_MS ran out
  settings: { relayUrl: DEFAULT_RELAY, token: "", micSource: "glasses", live: false },
  live: null, // LiveCaptions while recording with live captions on
  caption: "", // latest caption text for the glasses
  uploader: null,
  rec: null, // { id, startedAt, builder, seq, markers, lastAudioAt, stalled }
  flash: null,
  confirm: null, // { step: "exit" | "send", yes, timer } while an outlined prompt is visible
  history: [],
};

/* ---------------------------------------------------------------- display */

const display = new Map();

async function send(container, text) {
  const name = container.containerName;
  if (!display.has(name)) display.set(name, { shown: undefined, wanted: undefined, sending: false });
  const view = display.get(name);
  view.wanted = text;
  if (!state.bridge || state.closing || state.closed || view.sending || view.shown === text) return;
  view.sending = true;
  try {
    while (!state.closing && !state.closed && view.shown !== view.wanted) {
      const content = view.wanted;
      const ok = await bridgeResult(state.bridge.textContainerUpgrade({ ...container, content }));
      if (ok) view.shown = content;
      // If the host rejected the current text, let the next render retry.
      if (!ok && view.wanted === content) break;
    }
  } finally {
    view.sending = false;
  }
}

function cornerText() {
  const r = state.rec;
  // A space clears the corner on hosts that ignore empty updates.
  if (!r) return " ";
  const marks = tallyMarks(r.markers);
  return marks ? `${formatStopwatch(Date.now() - r.startMs)}  ${marks}` : formatStopwatch(Date.now() - r.startMs);
}

function mainText() {
  const r = state.rec;
  let text = "";
  if (!configured()) text = "Earshot\n\nOpen the phone app to set\nthe relay address and token.";
  else if (!r && !state.uploader?.pending && !state.flash) text = ""; // idle: blank; start from the phone
  else if (r?.stalled) text = "Mic paused. Tap to resume.";
  else if (r && state.caption) text = state.caption;
  else if (!r && state.uploader?.pending) text = `Saving... ${state.uploader.pending} left\nKeep the phone online.`;
  if (state.flash) text = text ? `${state.flash}\n\n${text}` : state.flash;
  return text;
}

function render() {
  const confirm = state.confirm;
  const question = confirm?.step === "send" ? "Send to Claude\nand Granola?" : "Save and exit?";
  const prompt = confirm
    ? [question, confirm.yes ? "Yes  <" : "Yes", confirm.yes ? "No" : "No  <"].join("\n")
    : " ";
  const main = confirm ? " " : (state.busy || mainText() || " ");
  const corner = cornerText();
  $("glasses-preview").textContent = [corner.trim(), confirm ? prompt : main.trim()].filter(Boolean).join("\n\n") || "(blank)";
  send(CORNER, corner);
  send(MAIN, main);
  send(EXIT_PROMPT, prompt);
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

// The same three text containers on every page; only the prompt's outline differs.
// The main container keeps input capture throughout, so scrolling only moves the
// selection and never scrolls the prompt. Its border can't change through a text
// update, so showing or hiding the outline rebuilds the page with the current text.
function page({ outline = false, main = "", corner = "", prompt = "" } = {}) {
  const box = outline ? { borderWidth: 2, borderColor: 15, borderRadius: 8, paddingLength: 10 } : { borderWidth: 0 };
  return {
    containerTotalNum: 3,
    textObject: [
      { xPosition: 0, yPosition: 48, width: 576, height: 240, ...MAIN, content: main, isEventCapture: 1, zOrderIndex: 1 },
      { xPosition: 376, yPosition: 0, width: 200, height: 44, ...CORNER, content: corner, isEventCapture: 0, zOrderIndex: 2 },
      { xPosition: 178, yPosition: 64, width: 220, height: 150, ...EXIT_PROMPT, content: prompt, isEventCapture: 0, zOrderIndex: 3, ...box },
    ],
  };
}

const normalPage = () => page();

let outlined = false;
async function setOutline(on) {
  if (outlined === on || !state.bridge || state.closing || state.closed) return;
  outlined = on;
  const text = (name) => display.get(name)?.wanted ?? "";
  const ok = await bridgeResult(state.bridge.rebuildPageContainer(page({ outline: on, main: text("main"), corner: text("corner"), prompt: text("exitPrompt") })));
  // A rebuilt page shows exactly what we passed; anything newer is resent on the next render.
  for (const [name, view] of display) view.shown = ok ? text(name) : undefined;
  if (!ok) console.warn("prompt outline rebuild was not confirmed");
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
  if (state.rec || state.busy || state.uploader?.pending || !configured()) return;
  state.busy = "Opening microphone…";
  state.flash = null;
  state.audioDelivered = false;
  state.finishSettled = false;
  render();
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
  // A PCM frame proves capture is active even when the host delays its reply.
  const firstFrame = new Promise(resolve => { rec.confirmAudio = () => resolve(true); });
  const ok = await Promise.race([state.bridge.audioControl(true, micSource()).catch(() => false), firstFrame]);
  delete rec.confirmAudio;
  state.busy = "";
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
  state.uploader.sendChunk(r.id, seq, chunk).catch((e) => {
    r.uploadError = e;
    flash(`Chunk ${seq} rejected: ${e.message}`, 8000);
  });
}

function onAudio(audio) {
  const r = state.rec;
  if (!r) return;
  const pcm = toBytes(audio.audioPcm);
  if (!pcm.length) return;
  r.confirmAudio?.();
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
  state.uploader.sendMarker(r.id, r.builder.elapsedMs, markerId).catch((e) => {
    r.uploadError = e;
    flash(`Flag not saved: ${e.message}`, 8000);
  });
  render(); // the new tally line in the corner is the confirmation
}

/** Stops without filing anything: no transcript, no gOS note, no routine run. */
async function discardRecording() {
  const r = state.rec;
  if (!r || state.busy) return false;
  cancelTap();
  closeConfirm();
  state.busy = "Discarding…";
  render();
  state.rec = null;
  stopLive();
  await bridgeResult(state.bridge.audioControl(false));
  try {
    await state.uploader.discard(r.id);
    remember({ id: r.id, startedAt: r.startedAt, status: "discarded" });
    flash("Discarded. Nothing sent.", 3000);
    return true;
  } catch (e) {
    remember({ id: r.id, startedAt: r.startedAt, status: `discard failed: ${e.message}` });
    flash(`Discard failed: ${e.message}`, 10000);
    return false;
  } finally {
    state.busy = "";
    render();
  }
}

/** Stops, flushes and finishes. Resolves true once the relay has the whole session. */
async function stopRecording() {
  const r = state.rec;
  if (!r || state.busy) return false;
  cancelTap();
  closeConfirm();
  state.busy = "Saving recording…";
  render();
  const last = r.builder.take();
  sendChunk(last);
  state.rec = null;
  stopLive();
  const endedAt = isoWithOffset();
  const closed = await bridgeResult(state.bridge.audioControl(false));
  if (closed === false) console.warn("mic close was not confirmed");
  remember({ id: r.id, startedAt: r.startedAt, status: "uploading" });
  flash("Stopped. Saving...");
  let grace;
  try {
    const meta = await state.uploader.finish(r.id, endedAt, r.seq, () => {
      // The FIFO has delivered every preceding chunk and marker. Give the finish
      // call FINISH_GRACE_MS to land; past that, exit anyway and let the relay's
      // quiet-session sweep finish the session.
      state.audioDelivered = !r.uploadError;
      if (!state.audioDelivered) return;
      grace = setTimeout(() => {
        state.finishSettled = true;
        if (state.exitAfterSave) void closeGlasses();
      }, FINISH_GRACE_MS);
    });
    clearTimeout(grace);
    state.finishSettled = true;
    if (r.uploadError) throw r.uploadError;
    remember({ id: r.id, startedAt: r.startedAt, status: meta.status });
    if (meta.status === "empty") flash("Nothing was recorded.", 6000);
    else flash("Uploaded. Transcribing now; check gOS and Granola shortly.", 6000);
    return true;
  } catch (e) {
    clearTimeout(grace);
    remember({ id: r.id, startedAt: r.startedAt, status: `failed: ${e.message}` });
    flash(`Save failed: ${e.message}`, 10000);
    return false;
  } finally {
    state.busy = "";
    render();
  }
}

async function resumeMic() {
  const r = state.rec;
  if (!r) return;
  const ok = await state.bridge.audioControl(true, micSource()).catch(() => false);
  if (state.rec !== r) return;
  if (!ok) return flash("Microphone paused. Tap to retry.");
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

function openConfirm(step = "exit") {
  if (state.confirm) clearTimeout(state.confirm.timer);
  state.confirm = { step, yes: true, timer: setTimeout(closeConfirm, CONFIRM_TIMEOUT_MS) };
  render();
  void setOutline(true);
}

function closeConfirm() {
  if (!state.confirm) return;
  clearTimeout(state.confirm.timer);
  state.confirm = null;
  render();
  void setOutline(false);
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

// The native host can leave a bridge call unanswered during a page transition.
async function bridgeResult(request, timeoutMs = 4000) {
  let timer;
  try {
    return await Promise.race([
      request,
      new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function exitApp() {
  cancelTap();
  closeConfirm();
  if (state.busy) {
    if (state.busy === "Saving recording…") {
      state.exitAfterSave = true;
      if (state.audioDelivered && state.finishSettled) return closeGlasses();
      render();
    }
    return;
  }
  if (state.rec) {
    state.exitAfterSave = true;
    await finishFromControls();
    return;
  }
  if (state.uploader?.pending) return flash("Uploads pending. Keep Earshot open.");
  return closeGlasses();
}

async function closeGlasses() {
  if (state.closing || state.closed) return;
  state.closing = true;
  state.exitAfterSave = false;
  renderPhone();
  const closed = await bridgeResult(state.bridge.shutDownPageContainer(0));
  const prompted = !closed && await bridgeResult(state.bridge.shutDownPageContainer(1));
  state.closed = Boolean(closed);
  state.closing = false;
  if (closed) renderPhone();
  else flash(prompted ? "Confirm Exit on the glasses." : "Even did not confirm exit. Retry Exit.", 8000);
}

async function finishFromControls() {
  const send = state.sendOnExit !== false;
  state.sendOnExit = undefined;
  const saved = send ? await stopRecording() : await discardRecording();
  const exit = state.exitAfterSave;
  state.exitAfterSave = false;
  if (saved && exit) await exitApp();
}

async function onInput(kind) {
  if (state.closing || state.closed) return;
  if (kind === "exit") {
    cancelTap();
    closeConfirm();
    if (state.rec && !state.busy) return finishFromControls();
    return;
  }
  if (state.busy) {
    if (kind === "doubleClick") return exitApp();
    return;
  }
  if (state.confirm) {
    if (kind === "scrollUp" || kind === "scrollDown") {
      const yes = kind === "scrollUp";
      clearTimeout(state.confirm.timer);
      state.confirm.timer = setTimeout(closeConfirm, CONFIRM_TIMEOUT_MS);
      if (state.confirm.yes !== yes) {
        state.confirm.yes = yes;
        render();
      }
    }
    if (kind === "click") {
      const { step, yes } = state.confirm;
      if (step === "exit") return yes ? openConfirm("send") : closeConfirm();
      // step "send": Yes files it as usual; No is the exit ramp that sends nothing.
      state.sendOnExit = yes;
      return exitApp();
    }
    if (kind === "doubleClick") {
      cancelTap();
      closeConfirm();
    }
    return;
  }
  switch (kind) {
    case "click":
      return holdTap(() => {
        if (state.confirm) return;
        if (state.rec?.stalled) return resumeMic();
        if (state.rec) return flagAction();
      });
    case "doubleClick":
      cancelTap();
      if (state.rec) return openConfirm();
      return exitApp();
    case "foreground":
      // Android can suspend the WebView; re-open the mic when we come back.
      if (state.rec) return resumeMic();
      return;
    default:
      return;
  }
}

/* ------------------------------------------------------------ phone page */

let renderedHistory;
function renderPhone() {
  const r = state.rec;
  const recording = Boolean(r && !state.busy && !state.closed && !state.closing);
  const ready = configured();
  $("recording").dataset.state = recording
    ? (r.stalled ? "attention" : "recording")
    : (ready && !state.busy && !state.closed && !state.closing ? "ready" : "attention");
  $("recording-state").hidden = Boolean(recording && !r.stalled);
  $("recording-metrics").hidden = !recording;
  if (recording) {
    $("elapsed").textContent = formatStopwatch(Date.now() - r.startMs);
    $("flags").textContent = `${r.markers} ${r.markers === 1 ? "flag" : "flags"}`;
  }
  $("gesture-help").textContent = recording
    ? (r.stalled ? "Tap the glasses to resume." : "Tap the glasses to flag a moment. Double tap to end.")
    : (ready && !state.closed && !state.closing && !state.busy && !state.uploader?.pending
      ? "You can also tap the glasses to start."
      : "");
  $("notice").textContent = state.closed ? "Glasses view closed. Use Back to leave Earshot on the phone." : state.flash || "";
  $("exit").textContent = state.exitAfterSave ? "Exiting after save…" : r ? "Save and exit" : "Exit Earshot";
  $("exit").disabled = Boolean(state.closed || state.closing || state.exitAfterSave || (state.busy && state.busy !== "Saving recording…"));
  $("status").textContent = (state.closed ? "Meeting closed" : state.closing ? "Closing glasses…" : "") || state.busy || (recording
    ? (r.stalled ? "Microphone paused" : "Recording")
    : ready ? "Ready to record" : "Connect your relay in Settings");
  $("pending").textContent = state.uploader?.pending ? `${state.uploader.pending} uploads pending${state.uploader.lastError ? ` (retrying: ${state.uploader.lastError})` : ""}` : "";
  $("toggle").textContent = state.busy || (r ? "Stop and save" : "Start recording");
  $("toggle").disabled = Boolean(state.closed || state.closing || !configured() || state.busy || (!r && state.uploader?.pending));
  // Built with textContent: statuses can carry relay error text, which must never be parsed as HTML.
  if (renderedHistory === state.history) return;
  renderedHistory = state.history;
  const entries = state.history.filter((h) => h && typeof h.startedAt === "string");
  $("history-empty").hidden = entries.length > 0;
  $("history").replaceChildren(
    ...entries
      .map((h) => {
        const li = document.createElement("li");
        const when = document.createElement("strong");
        when.textContent = h.startedAt.slice(0, 16).replace("T", " ");
        const status = document.createElement("span");
        status.textContent = ({
          recording: "Recording", uploading: "Uploading", submitting: "Submitting",
          transcribing: "Transcribing", done: "Filed in gOS", "done, in gOS": "Filed in gOS",
          empty: "Nothing recorded", "no speech, nothing filed": "No speech detected",
          discarded: "Discarded, nothing sent",
        })[h.status] ?? String(h.status ?? "");
        li.append(when, status);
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
    const entries = hist && JSON.parse(hist);
    if (Array.isArray(entries)) state.history = entries.filter(entry => entry && typeof entry.id === "string");
  } catch {
    /* first run */
  }
  $("relayUrl").value = state.settings.relayUrl;
  $("token").value = state.settings.token;
  $("micSource").value = state.settings.micSource;
  $("live").checked = Boolean(state.settings.live);
  // First run: put Settings at the top, so it can be reached without scrolling
  // (the Even app's page view does not always scroll).
  $("settings-panel").open = !configured();
}

function makeUploader() {
  state.uploader = configured() ? new Uploader({ relayUrl: state.settings.relayUrl, token: state.settings.token, onChange: renderPhone }) : null;
}

async function saveSettings(ev) {
  ev.preventDefault();
  if (state.rec || state.busy) return flash("Finish recording and saving before changing settings.");
  if (state.uploader?.pending) return flash("Wait for pending uploads before changing settings.");
  state.settings = { relayUrl: $("relayUrl").value.trim(), token: $("token").value.trim(), micSource: $("micSource").value, live: $("live").checked };
  await state.bridge.setLocalStorage("settings", JSON.stringify(state.settings));
  flash("Checking relay…");
  makeUploader();
  try {
    // An authenticated probe: 404 (unknown session) means the token works, 401 means it doesn't.
    const res = await fetch(`${state.settings.relayUrl.replace(/\/+$/, "")}/sessions/tokencheck00`, {
      headers: { Authorization: `Bearer ${state.settings.token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 404 || res.ok) $("settings-panel").open = false;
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
  state.bridge.onLaunchSource?.(setLaunchSource);
  await loadSettings();
  makeUploader();

  const created = await state.bridge.createStartUpPageContainer(normalPage());
  if (created !== StartUpPageCreateResult.success) console.warn("startup page result", created);

  state.bridge.onEvenHubEvent((event) => {
    if (event.audioEvent) return onAudio(event.audioEvent);
    const kind = inputKind(event);
    if (kind) onInput(kind);
  });

  $("settings").addEventListener("submit", saveSettings);
  $("toggle").addEventListener("click", () => { cancelTap(); return state.rec ? finishFromControls() : startRecording(); });
  $("exit").addEventListener("click", exitApp);
  const refresh = $("refresh");
  refresh.disabled = false;
  refresh.addEventListener("click", async () => {
    refresh.disabled = true;
    refresh.textContent = "Refreshing…";
    try {
      await refreshHistory();
    } finally {
      refresh.textContent = "Refresh";
      refresh.disabled = false;
    }
  });
  render();
  if ((await waitForLaunchSource()) === "glassesMenu" && configured() && !state.rec && !state.busy) await startRecording();
}

main().catch((e) => {
  $("status").textContent = `Startup failed: ${e.message}`;
  console.error(e);
});
