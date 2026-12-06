// Pure helpers for the glasses app, kept free of the SDK so `node --test` can run them.

export const BYTES_PER_MS = 32; // 16 kHz, 16-bit, mono PCM
export const BUCKET_MS = 500;
export const CHUNK_MS = 30_000;

const ROLE_CHAR = { self: "s", other: "o" };

/**
 * Collects PCM frames into ~30 s chunks and summarises the Even app's
 * per-frame speaker role ("self" = the wearer) into one character per 500 ms
 * bucket: s / o / u. The relay uses that string to find the wearer's voice.
 */
export class ChunkBuilder {
  constructor({ chunkMs = CHUNK_MS, bucketMs = BUCKET_MS } = {}) {
    this.chunkBytes = chunkMs * BYTES_PER_MS;
    this.bucketBytes = bucketMs * BYTES_PER_MS;
    this.bucketMs = bucketMs;
    this.totalBytes = 0;
    this.#reset();
  }

  #reset() {
    this.parts = [];
    this.bytes = 0;
    this.roles = "";
    this.bucketFill = 0;
    this.bucketVotes = { s: 0, o: 0, u: 0 };
  }

  /** Audio time since recording started, in ms. Tap markers use this clock. */
  get elapsedMs() {
    return Math.floor(this.totalBytes / BYTES_PER_MS);
  }

  /** Returns a finished chunk when this frame completes one, else null. */
  push(pcm, role) {
    const c = ROLE_CHAR[role] || "u";
    this.parts.push(pcm);
    this.bytes += pcm.length;
    this.totalBytes += pcm.length;
    let left = pcm.length;
    while (left > 0) {
      const take = Math.min(left, this.bucketBytes - this.bucketFill);
      this.bucketVotes[c] += take;
      this.bucketFill += take;
      left -= take;
      if (this.bucketFill >= this.bucketBytes) this.#closeBucket();
    }
    return this.bytes >= this.chunkBytes ? this.take() : null;
  }

  #closeBucket() {
    const v = this.bucketVotes;
    this.roles += v.s >= v.o && v.s >= v.u ? "s" : v.o >= v.u ? "o" : "u";
    this.bucketFill = 0;
    this.bucketVotes = { s: 0, o: 0, u: 0 };
  }

  /** Flush whatever is buffered (also used at stop). Null when empty. */
  take() {
    if (this.bytes === 0) return null;
    if (this.bucketFill > 0) this.#closeBucket();
    const out = new Uint8Array(this.bytes - (this.bytes % 2)); // whole 16-bit samples only
    let off = 0;
    for (const p of this.parts) {
      const n = Math.min(p.length, out.length - off);
      out.set(p.subarray(0, n), off);
      off += n;
    }
    const chunk = { bytes: out, roles: this.roles, bucketMs: this.bucketMs };
    this.#reset();
    return chunk;
  }
}

/** The SDK says audioPcm can arrive as Uint8Array, number[] or base64. */
export function toBytes(pcm) {
  if (pcm instanceof Uint8Array) return pcm;
  if (Array.isArray(pcm)) return Uint8Array.from(pcm);
  if (typeof pcm === "string") {
    const bin = atob(pcm);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(0);
}

/** ISO 8601 with the phone's local offset, e.g. 2026-11-30T09:05:00-05:00 (Granola needs the offset). */
export function isoWithOffset(d = new Date()) {
  const pad = (n) => String(Math.abs(n)).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

export function newSessionId() {
  const rand = crypto.getRandomValues(new Uint8Array(6));
  return `g${Date.now().toString(36)}${[...rand].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function formatElapsed(ms) {
  const m = Math.floor(ms / 60000);
  const h = Math.floor(m / 60);
  return h > 0 ? `${h}h ${String(m % 60).padStart(2, "0")}m` : `${m} min`;
}

/** Stopwatch for the glasses: 0:07, 12:34, 1:02:03. */
export function formatStopwatch(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** One subtle tally line per flag, capped so the corner never overflows: "|||", "||||| +3". */
export function tallyMarks(n, cap = 5) {
  if (!n || n < 1) return "";
  return n <= cap ? "|".repeat(n) : `${"|".repeat(cap)} +${n - cap}`;
}

/**
 * Normalise an EvenHub event into one input word. Event type numbers follow
 * the SDK's OsEventTypeList. Protobuf drops a zero value, so a text or system
 * event with no eventType is a plain click.
 */
export function inputKind(event) {
  const e = event?.sysEvent || event?.textEvent || event?.listEvent;
  if (!e) return null;
  if (event.sysEvent?.imuData) return null;
  switch (e.eventType ?? 0) {
    case 0: return "click";
    case 1: return "scrollUp";
    case 2: return "scrollDown";
    case 3: return "doubleClick";
    case 4: return "foreground";
    case 5: return "background";
    case 6:
    case 7: return "exit";
    case 9: return "longPress";
    case 10: return "longPressRelease";
    default: return null;
  }
}

/**
 * Caption text from live speech-to-text tokens (Soniox format). With one-way
 * translation to English, speech in another language arrives twice: the spoken
 * words ("original") and the English ("translation"). Speech already in English
 * is not translated ("none", or "original" tagged en). Show what reads as
 * English: translations, untranslated tokens, and English originals.
 */
export function captionTokens(tokens) {
  return tokens.filter((t) => {
    const st = t.translation_status;
    if (!st || st === "none" || st === "translation") return true;
    return st === "original" && (t.language === "en" || !t.language);
  });
}

/** The last `max` characters of a caption, cut at a word boundary. */
export function captionTail(text, max = 110) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const tail = clean.slice(-max);
  const cut = tail.indexOf(" ");
  return cut >= 0 && cut < 20 ? tail.slice(cut + 1) : tail;
}
