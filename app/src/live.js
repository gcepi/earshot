// Live captions with translation to English, streamed while recording.
//
// Optional and separate from the recording: the same microphone frames that go
// to the relay in 30 s chunks are also sent to Soniox's real-time API, which
// returns words (and English translations of other languages) within about a
// second. If the live stream fails, recording carries on untouched.
//
// The Soniox key stays on the relay: /live-token hands out a short-lived,
// single-use key for one session.

import { captionTail, captionTokens } from "./lib.js";

const MAX_RECONNECTS = 3;

export class LiveCaptions {
  constructor({ getToken, onText, onError }) {
    this.getToken = getToken;
    this.onText = onText;
    this.onError = onError;
    this.finalText = "";
    this.partialText = "";
    this.ws = null;
    this.closed = false;
    this.reconnects = 0;
  }

  async start() {
    this.closed = false;
    let cfg;
    try {
      cfg = await this.getToken();
    } catch (e) {
      return this.onError(e.message || String(e));
    }
    if (this.closed) return;
    const ws = new WebSocket(cfg.wsUrl);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          api_key: cfg.apiKey,
          model: cfg.model,
          audio_format: "pcm_s16le",
          sample_rate: 16000,
          num_channels: 1,
          enable_language_identification: true,
          enable_endpoint_detection: true,
          translation: { type: "one_way", target_language: cfg.targetLanguage || "en" },
        }),
      );
    };
    ws.onmessage = (ev) => this.#onMessage(ev.data);
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      if (!this.closed && this.reconnects < MAX_RECONNECTS) {
        this.reconnects += 1;
        setTimeout(() => !this.closed && this.start(), 1000);
      }
    };
    ws.onerror = () => {}; // onclose follows and handles it
  }

  #onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
    } catch {
      return;
    }
    if (msg.error_code || msg.error_message) {
      this.closed = true; // a config or auth error will not fix itself on reconnect
      return this.onError(msg.error_message || `live captions error ${msg.error_code}`);
    }
    const tokens = captionTokens(msg.tokens || []);
    let partial = "";
    for (const t of tokens) {
      if (t.is_final) this.finalText += t.text;
      else partial += t.text;
    }
    this.partialText = partial;
    if (this.finalText.length > 2000) this.finalText = this.finalText.slice(-1000);
    this.onText(captionTail(this.finalText + this.partialText));
  }

  /** Raw 16 kHz 16-bit mono PCM, the same frames the recorder gets. */
  push(pcm) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(pcm);
  }

  stop() {
    this.closed = true;
    const ws = this.ws;
    this.ws = null;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(""); // empty text frame = end of audio
      setTimeout(() => ws.close(), 1500);
    } else if (ws) ws.close();
  }
}
