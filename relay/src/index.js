// Glasses relay: a Cloudflare Worker between the Even G2 app and gOS.
//
//   app ──PCM chunks──▶ R2 ──signed WAV URL──▶ speech-to-text ──callback──▶
//   transcript note committed to gOS ──▶ Claude inflow routine fired
//
// Audio lives in R2 only until the transcript is written, then it is deleted.
// Secrets (set with `wrangler secret put`): APP_TOKEN, SIGNING_SECRET,
// DEEPGRAM_API_KEY, GITHUB_TOKEN, and optionally ROUTINE_FIRE_URL +
// ROUTINE_FIRE_TOKEN. Plain settings live in wrangler.toml [vars].

import {
  BYTES_PER_MS,
  buildNote,
  buildTranscript,
  isValidId,
  pickOwnerSpeaker,
  selfIntervals,
  toBase64,
  transcriptFileName,
  wavHeader,
} from "./lib.js";
import { provider } from "./transcribe.js";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Roles, X-Bucket-Ms",
  "Access-Control-Max-Age": "86400",
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...CORS } });

const AUDIO_URL_TTL_SEC = 6 * 3600;

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    try {
      if (parts[0] === "health") return json({ ok: true });

      // Unauthenticated by bearer, authenticated by signature: called by the STT provider.
      if (parts[0] === "audio" && request.method === "GET") return await serveAudio(url, env, parts[1]);
      if (parts[0] === "stt-callback" && request.method === "POST") return await sttCallback(request, url, env, ctx);

      if (parts[0] === "live-token" && request.method === "POST") {
        if (!(await bearerOk(request, env))) return json({ error: "unauthorized" }, 401);
        return await liveToken(env);
      }

      // "Pull now", e.g. from an Apple Shortcut: runs the inflow routine on demand.
      if (parts[0] === "pull" && request.method === "POST") {
        if (!(await bearerOk(request, env))) return json({ error: "unauthorized" }, 401);
        return await pullNow(env);
      }

      if (parts[0] !== "sessions") return json({ error: "not found" }, 404);
      if (!(await bearerOk(request, env))) return json({ error: "unauthorized" }, 401);

      const id = parts[1];
      if (request.method === "POST" && parts.length === 1) return await createSession(request, env);
      if (!isValidId(id)) return json({ error: "bad session id" }, 400);
      if (request.method === "GET" && parts.length === 2) return await getSession(env, id);
      if (request.method === "PUT" && parts[2] === "chunks") return await putChunk(request, env, id, parts[3]);
      if (request.method === "POST" && parts[2] === "markers") return await putMarker(request, env, id);
      if (request.method === "POST" && parts[2] === "finish") return await finish(request, url, env, id);
      if (request.method === "POST" && parts[2] === "discard") return await discard(env, id);
      return json({ error: "not found" }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: String(err.message || err) }, 500);
    }
  },

  // Backstop, every 5 minutes: a session still "recording" with no new audio for
  // QUIET_MS (app force-quit, phone died, exit before the finish call) is finished
  // here with whatever chunks arrived, so audio is never stranded.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(finishQuietSessions(env).catch((err) => console.error("quiet-session sweep failed", err)));
  },
};

const QUIET_MS = 5 * 60_000;

async function finishQuietSessions(env, now = Date.now()) {
  if (!env.PUBLIC_ORIGIN) return console.error("PUBLIC_ORIGIN is not set; skipping the quiet-session sweep");
  const metas = (await listAll(env, "sessions/")).filter((o) => o.key.endsWith("/meta.json"));
  for (const m of metas) {
    if (now - m.uploaded.getTime() < QUIET_MS) continue; // meta just written: too new to judge
    const id = m.key.split("/")[1];
    const meta = await readMeta(env, id);
    if (!meta || meta.status !== "recording") continue;
    const chunks = await listAll(env, chunkPrefix(id));
    const last = Math.max(Date.parse(meta.createdAt) || 0, ...chunks.map((o) => o.uploaded.getTime()));
    if (now - last < QUIET_MS) continue;
    // Count only the unbroken run from chunk 0; a later chunk past a gap could never be stitched in order.
    const have = new Set(chunks.map((o) => Number(o.key.slice(-6))));
    let chunkCount = 0;
    while (have.has(chunkCount)) chunkCount++;
    try {
      const res = await finishSession(env, env.PUBLIC_ORIGIN, id, { chunkCount, endedAt: new Date(last).toISOString() });
      console.log(`auto-finished quiet session ${id}: ${res.status}`);
    } catch (err) {
      console.error(`auto-finish failed for ${id}: ${err.message || err}`); // retried on the next sweep
    }
  }
}

/* ------------------------------------------------------------ auth + keys */

async function bearerOk(request, env) {
  const got = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!env.APP_TOKEN || !got) return false;
  return timingSafeEqual(got, env.APP_TOKEN);
}

function timingSafeEqual(a, b) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function hmac(env, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.SIGNING_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const metaKey = (id) => `sessions/${id}/meta.json`;
const chunkPrefix = (id) => `sessions/${id}/chunks/`;
const markerPrefix = (id) => `sessions/${id}/markers/`;

async function readMeta(env, id) {
  const obj = await env.AUDIO.get(metaKey(id));
  return obj ? obj.json() : null;
}
const writeMeta = (env, meta) => env.AUDIO.put(metaKey(meta.id), JSON.stringify(meta));

async function listAll(env, prefix, include) {
  const out = [];
  let cursor;
  do {
    const page = await env.AUDIO.list({ prefix, cursor, include });
    out.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

/* ---------------------------------------------------------- app endpoints */

async function createSession(request, env) {
  const body = await request.json();
  if (!isValidId(body.id)) return json({ error: "bad session id" }, 400);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(body.startedAt || "")) return json({ error: "startedAt must be ISO 8601 with offset" }, 400);
  const existing = await readMeta(env, body.id);
  if (existing) return json(existing); // idempotent retry
  const meta = { id: body.id, startedAt: body.startedAt, micSource: body.micSource || "glasses", status: "recording", createdAt: new Date().toISOString() };
  await writeMeta(env, meta);
  return json(meta, 201);
}

async function getSession(env, id) {
  const meta = await readMeta(env, id);
  return meta ? json(meta) : json({ error: "not found" }, 404);
}

async function putChunk(request, env, id, seqRaw) {
  const seq = Number(seqRaw);
  if (!Number.isInteger(seq) || seq < 0 || seq > 99999) return json({ error: "bad seq" }, 400);
  const meta = await readMeta(env, id);
  if (!meta) return json({ error: "unknown session" }, 404);
  if (meta.status !== "recording") return json({ error: `session is ${meta.status}` }, 409);
  const roles = (request.headers.get("X-Roles") || "").replace(/[^sou]/g, "").slice(0, 1500);
  const bucketMs = String(Number(request.headers.get("X-Bucket-Ms")) || 500);
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0 || bytes.byteLength % 2 !== 0) return json({ error: "PCM chunk must be non-empty 16-bit samples" }, 400);
  await env.AUDIO.put(`${chunkPrefix(id)}${String(seq).padStart(6, "0")}`, bytes, { customMetadata: { roles, bucketMs } });
  return json({ ok: true, seq, bytes: bytes.byteLength });
}

async function putMarker(request, env, id) {
  const meta = await readMeta(env, id);
  if (!meta) return json({ error: "unknown session" }, 404);
  if (meta.status !== "recording") return json({ error: `session is ${meta.status}` }, 409);
  const body = await request.json();
  const offsetMs = Math.max(0, Math.round(Number(body.offsetMs) || 0));
  const kind = "action"; // the only marker type today
  // The app sends one id per physical tap, so a retried upload overwrites itself instead of doubling the flag.
  const markerId = /^[A-Za-z0-9_-]{4,40}$/.test(body.id || "") ? body.id : crypto.randomUUID().slice(0, 8);
  await env.AUDIO.put(`${markerPrefix(id)}${String(offsetMs).padStart(10, "0")}-${markerId}.json`, JSON.stringify({ offsetMs, kind }));
  return json({ ok: true });
}

// "Send to Claude and Granola?" answered No: delete the audio and markers and file
// nothing. Only a session that has not been sent for transcription can be discarded.
async function discard(env, id) {
  const meta = await readMeta(env, id);
  if (!meta) return json({ error: "unknown session" }, 404);
  if (meta.status === "discarded") return json(meta);
  if (!["recording", "failed", "empty"].includes(meta.status)) return json({ error: `session is ${meta.status}` }, 409);
  meta.status = "discarded"; // first, so late chunk uploads are refused and the quiet-session sweep skips it
  meta.discardedAt = new Date().toISOString();
  await writeMeta(env, meta);
  const keys = [...(await listAll(env, chunkPrefix(id))), ...(await listAll(env, markerPrefix(id)))].map((o) => o.key);
  for (let i = 0; i < keys.length; i += 1000) await env.AUDIO.delete(keys.slice(i, i + 1000));
  return json(meta);
}

async function finish(request, url, env, id) {
  return finishSession(env, env.PUBLIC_ORIGIN || url.origin, id, await request.json());
}

async function finishSession(env, origin, id, body) {
  const meta = await readMeta(env, id);
  if (!meta) return json({ error: "unknown session" }, 404);
  // retry-safe; "failed" falls through, so POST /finish again re-submits a failed transcription.
  // {"retry": true} also re-submits a session stuck in "transcribing" for over 10 minutes (lost callback).
  const stuck = meta.status === "transcribing" && body.retry === true && Date.now() - Date.parse(meta.endedAt || meta.createdAt) > 10 * 60_000;
  if (!stuck && ["submitting", "transcribing", "done", "empty", "discarded"].includes(meta.status)) return json(meta);
  const chunkCount = stuck || body.chunkCount === undefined ? Number(meta.chunkCount || 0) : Number(body.chunkCount);
  const chunks = await listAll(env, chunkPrefix(id));
  const have = new Set(chunks.map((o) => Number(o.key.slice(-6))));
  const missing = [];
  for (let i = 0; i < chunkCount; i++) if (!have.has(i)) missing.push(i);
  if (missing.length) return json({ error: "missing chunks", missing }, 409);
  if (chunks.length === 0) {
    meta.status = "empty";
    await writeMeta(env, meta);
    return json(meta);
  }

  meta.endedAt = meta.endedAt || body.endedAt || new Date().toISOString();
  meta.chunkCount = chunkCount;
  const exp = Math.floor(Date.now() / 1000) + AUDIO_URL_TTL_SEC;
  const audioUrl = `${origin}/audio/${id}.wav?exp=${exp}&sig=${await hmac(env, `audio:${id}:${exp}`)}`;
  const callbackUrl = `${origin}/stt-callback?session=${id}&sig=${await hmac(env, `callback:${id}`)}`;
  const resumeStatus = meta.status;
  meta.status = "submitting"; // claims the session so a concurrent finish does not submit twice
  delete meta.error;
  await writeMeta(env, meta);
  let job;
  try {
    job = await provider(env).start(env, { audioUrl, callbackUrl });
  } catch (err) {
    meta.status = resumeStatus;
    meta.error = String(err.message || err).slice(0, 300);
    await writeMeta(env, meta);
    throw err;
  }
  // A very fast callback may already have finished the session; never move it backwards.
  const latest = await readMeta(env, id);
  if (latest && (latest.status === "done" || latest.status === "failed")) return json(latest, 202);
  meta.status = "transcribing";
  meta.jobId = job.jobId;
  await writeMeta(env, meta);
  return json(meta, 202);
}

/* ------------------------------------------------------------ live captions */

// A short-lived, single-use Soniox key for the phone's live caption stream. The
// project key (SONIOX_API_KEY) never leaves the relay. Live captions are an
// optional extra: without the secret this answers 503 and recording is unaffected.
async function liveToken(env) {
  if (!env.SONIOX_API_KEY) return json({ error: "live captions are not set up on the relay" }, 503);
  const res = await fetch("https://api.soniox.com/v1/auth/temporary-api-key", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.SONIOX_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ usage_type: "transcribe_websocket", expires_in_seconds: 120, single_use: true, max_session_duration_seconds: 4 * 3600 }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.api_key) return json({ error: `Soniox ${res.status}: ${String(body.message || body.error_message || "").slice(0, 200)}` }, 502);
  return json({
    apiKey: body.api_key,
    wsUrl: "wss://stt-rt.soniox.com/transcribe-websocket",
    model: env.SONIOX_MODEL || "stt-rt-v6",
    targetLanguage: env.LIVE_TARGET_LANGUAGE || "en",
  });
}

/* ------------------------------------------------- provider-facing endpoints */

async function serveAudio(url, env, file) {
  const id = (file || "").replace(/\.wav$/, "");
  const exp = Number(url.searchParams.get("exp"));
  const sig = url.searchParams.get("sig") || "";
  if (!isValidId(id) || !exp || exp < Date.now() / 1000) return new Response("expired", { status: 403 });
  if (!timingSafeEqual(sig, await hmac(env, `audio:${id}:${exp}`))) return new Response("forbidden", { status: 403 });

  const chunks = (await listAll(env, chunkPrefix(id))).sort((a, b) => a.key.localeCompare(b.key));
  const dataBytes = chunks.reduce((n, o) => n + o.size, 0);
  const { readable, writable } = new FixedLengthStream(44 + dataBytes);
  const pump = async () => {
    const writer = writable.getWriter();
    await writer.write(wavHeader(dataBytes));
    writer.releaseLock();
    for (const o of chunks) {
      const obj = await env.AUDIO.get(o.key);
      await obj.body.pipeTo(writable, { preventClose: true });
    }
    await writable.close();
  };
  pump().catch((err) => console.error("audio stream failed", err));
  return new Response(readable, { headers: { "Content-Type": "audio/wav", "Content-Length": String(44 + dataBytes) } });
}

async function sttCallback(request, url, env, ctx) {
  const id = url.searchParams.get("session") || "";
  const sig = url.searchParams.get("sig") || "";
  if (!isValidId(id) || !timingSafeEqual(sig, await hmac(env, `callback:${id}`))) return new Response("forbidden", { status: 403 });
  const meta = await readMeta(env, id);
  if (!meta) return new Response("unknown session", { status: 404 });
  if (meta.status === "done" || meta.status === "empty") return new Response("ok");

  const result = await request.json().catch(() => null);
  const stt = provider(env);
  const reqId = stt.requestId(result);
  if (meta.jobId && reqId && reqId !== meta.jobId) {
    console.error(`callback for ${id} carried request ${reqId}, expected ${meta.jobId}; ignored`);
    return new Response("ignored");
  }
  let utterances;
  try {
    utterances = stt.parse(result);
  } catch (err) {
    // Keep the audio: no note, no delete. Re-run with POST /sessions/<id>/finish once the cause is fixed.
    meta.status = "failed";
    meta.error = String(err.message || err).slice(0, 300);
    meta.failedAt = new Date().toISOString();
    await writeMeta(env, meta);
    console.error(`transcription failed for ${id}: ${meta.error}`);
    return new Response("ok"); // 2xx so Deepgram stops retrying a result that will not change
  }

  // Chunk start times come from byte offsets, so a mic pause shortens the timeline instead of drifting it.
  const chunkObjs = (await listAll(env, chunkPrefix(id), ["customMetadata"])).sort((a, b) => a.key.localeCompare(b.key));
  let cursorMs = 0;
  const roleChunks = chunkObjs.map((o) => {
    const c = { startMs: cursorMs, roles: o.customMetadata?.roles || "", bucketMs: Number(o.customMetadata?.bucketMs) || 500 };
    cursorMs += o.size / BYTES_PER_MS;
    return c;
  });
  const markers = [];
  for (const o of await listAll(env, markerPrefix(id))) markers.push(await (await env.AUDIO.get(o.key)).json());

  // No speech at all (an accidental start, taps only): file nothing and fire nothing.
  if (!utterances.some((u) => String(u.transcript || "").trim())) {
    meta.status = "empty";
    meta.markerCount = markers.length;
    meta.doneAt = new Date().toISOString();
    delete meta.error;
    await writeMeta(env, meta);
    ctx.waitUntil(deleteAudio(env, id, chunkObjs).catch((e) => console.error(e)));
    console.log(`session ${id} had no speech; nothing filed`);
    return new Response("ok");
  }

  const owner = pickOwnerSpeaker(utterances, selfIntervals(roleChunks));
  const transcript = buildTranscript({ utterances, markers, ownerSpeaker: owner, ownerName: env.OWNER_NAME || "Graham" });
  meta.markerCount = markers.length;
  const note = buildNote({ session: meta, transcript: transcript || "(no speech detected)", ownerFound: owner !== null, durationSec: cursorMs / 1000 });
  const fileName = transcriptFileName(meta.startedAt, meta.id);
  const path = `${env.INBOX_PATH}/${fileName}`;
  try {
    await commitToGitHub(env, path, note, `Glasses transcript ${fileName.replace(/\.md$/, "")}`);
  } catch (err) {
    // Keep the audio and mark the session failed, so POST /finish can re-run it once the cause is fixed.
    meta.status = "failed";
    meta.error = String(err.message || err).slice(0, 300);
    meta.failedAt = new Date().toISOString();
    await writeMeta(env, meta);
    console.error(`note commit failed for ${id}: ${meta.error}`);
    return new Response("ok"); // 2xx: retrying the same callback would hit the same error
  }

  meta.status = "done";
  delete meta.error;
  meta.notePath = path;
  meta.doneAt = new Date().toISOString();
  await writeMeta(env, meta);

  ctx.waitUntil(
    Promise.allSettled([fireRoutine(env, path), deleteAudio(env, id, chunkObjs)]).then((r) =>
      r.filter((x) => x.status === "rejected").forEach((x) => console.error(x.reason)),
    ),
  );
  return new Response("ok");
}

/* ------------------------------------------------------------- side effects */

async function commitToGitHub(env, path, content, message) {
  if (env.DRY_RUN === "1") {
    console.log(`[dry run] would commit ${path}\n${content}`);
    return;
  }
  const repoPath = path.split("/").map(encodeURIComponent).join("/");
  const api = `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${repoPath}`;
  const headers = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "earshot-relay",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  // Create only, never overwrite: the file name is unique per session, so an
  // existing file means a repeated callback already committed it (and the
  // routine may have marked it processed since).
  const res = await fetch(api, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ message, content: toBase64(content), branch: env.GITHUB_BRANCH }),
  });
  if (res.ok) return;
  if (res.status === 422) {
    const head = await fetch(`${api}?ref=${encodeURIComponent(env.GITHUB_BRANCH)}`, { headers });
    if (head.ok) {
      console.log(`${path} already exists; leaving it as is`);
      return;
    }
  }
  throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

// Fires the inflow routine now. The routine token stays on the relay; the caller
// only needs the app token. Recordings still in flight are listed so a pull made
// right after stopping can say the transcript isn't ready yet.
async function pullNow(env) {
  if (!env.ROUTINE_FIRE_URL || !env.ROUTINE_FIRE_TOKEN) return json({ error: "routine fire URL and token are not set on the relay" }, 503);
  const inFlight = [];
  const recent = Date.now() - 6 * 3600_000; // older sessions are long finished or swept
  for (const m of (await listAll(env, "sessions/")).filter((o) => o.key.endsWith("/meta.json") && o.uploaded.getTime() > recent)) {
    const meta = await readMeta(env, m.key.split("/")[1]);
    if (meta && ["recording", "submitting", "transcribing"].includes(meta.status)) inFlight.push(meta.status);
  }
  await fireRoutine(env, null, "Manual pull: process any new glasses transcripts.");
  const message = inFlight.length
    ? `Routine started. ${inFlight.length} recording${inFlight.length > 1 ? "s are" : " is"} still being transcribed and will file on its own when ready.`
    : "Routine started.";
  return json({ ok: true, inFlight: inFlight.length, message }, 202);
}

async function fireRoutine(env, path, text = `New glasses transcript: ${path}`) {
  if (env.DRY_RUN === "1" || !env.ROUTINE_FIRE_URL || !env.ROUTINE_FIRE_TOKEN) return; // the scheduled fallback run picks it up
  const res = await fetch(env.ROUTINE_FIRE_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.ROUTINE_FIRE_TOKEN}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "experimental-cc-routine-2026-04-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`Routine fire ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

async function deleteAudio(env, id, chunkObjs) {
  const keys = chunkObjs.map((o) => o.key);
  for (let i = 0; i < keys.length; i += 1000) await env.AUDIO.delete(keys.slice(i, i + 1000));
}
