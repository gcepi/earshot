// Sends a session to the relay in order: create, chunks and markers as they
// come, then finish. Every job retries with backoff until it lands, so a dead
// spot in a building only delays the upload. Jobs live in memory: closing the
// app mid-meeting loses what hasn't uploaded yet (each chunk is 30 s), so the
// app refuses to exit or change settings while uploads are pending.

const REQUEST_TIMEOUT_MS = 120_000; // a hung request should retry, not stall the queue forever

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Uploader {
  constructor({ relayUrl, token, onChange = () => {} }) {
    this.base = relayUrl.replace(/\/+$/, "");
    this.token = token;
    this.onChange = onChange;
    this.queue = [];
    this.running = false;
    this.lastError = null;
  }

  get pending() {
    return this.queue.length;
  }

  async #request(method, path, body, headers = {}) {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, ...headers },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  #enqueue(job) {
    return new Promise((resolve, reject) => {
      this.queue.push({ ...job, resolve, reject });
      this.onChange();
      this.#run();
    });
  }

  async #run() {
    if (this.running) return;
    this.running = true;
    while (this.queue.length) {
      const job = this.queue[0];
      let delay = 1000;
      for (;;) {
        try {
          const out = await job.exec();
          this.lastError = null;
          job.resolve(out);
          break;
        } catch (err) {
          // A 4xx other than 429 will not fix itself: report and drop.
          if (err.status && err.status < 500 && err.status !== 429) {
            this.lastError = err.message;
            job.reject(err);
            break;
          }
          this.lastError = err.message;
          this.onChange();
          await sleep(delay);
          delay = Math.min(delay * 2, 60_000);
        }
      }
      this.queue.shift();
      this.onChange();
    }
    this.running = false;
  }

  startSession(session) {
    const body = JSON.stringify({ id: session.id, startedAt: session.startedAt, micSource: session.micSource });
    return this.#enqueue({ exec: () => this.#request("POST", "/sessions", body, { "Content-Type": "application/json" }) });
  }

  sendChunk(sessionId, seq, chunk) {
    return this.#enqueue({
      exec: () =>
        this.#request("PUT", `/sessions/${sessionId}/chunks/${seq}`, chunk.bytes, {
          "Content-Type": "application/octet-stream",
          "X-Roles": chunk.roles,
          "X-Bucket-Ms": String(chunk.bucketMs),
        }),
    });
  }

  sendMarker(sessionId, offsetMs, markerId) {
    const body = JSON.stringify({ offsetMs, kind: "action", id: markerId });
    return this.#enqueue({ exec: () => this.#request("POST", `/sessions/${sessionId}/markers`, body, { "Content-Type": "application/json" }) });
  }

  finish(sessionId, endedAt, chunkCount, onUploadsSettled) {
    const body = JSON.stringify({ endedAt, chunkCount });
    return this.#enqueue({ exec: () => {
      const request = this.#request("POST", `/sessions/${sessionId}/finish`, body, { "Content-Type": "application/json" });
      onUploadsSettled?.();
      onUploadsSettled = undefined;
      return request;
    } });
  }

  /** Queued after any pending chunks, so nothing lands once the relay has deleted the session's audio. */
  discard(sessionId) {
    return this.#enqueue({ exec: () => this.#request("POST", `/sessions/${sessionId}/discard`, "{}", { "Content-Type": "application/json" }) });
  }

    /** Short-lived key for live captions; the relay holds the real one. */
  liveToken() {
    return this.#request("POST", "/live-token");
  }

  status(sessionId) {
    return this.#request("GET", `/sessions/${sessionId}`);
  }
}
