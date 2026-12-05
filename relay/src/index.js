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

      if (parts[0] !== "sessions") return json({ error: "not found" }, 404);
      if (!(await bearerOk(request, env))) return json({ error: "unauthorized" }, 401);

      const id = parts[1];
      if (request.method === "POST" && parts.length === 1) return await createSession(request, env);
      if (!isValidId(id)) return json({ error: "bad session id" }, 400);
      if (request.method === "GET" && parts.length === 2) return await getSession(env, id);
      if (request.method === "PUT" && parts[2] === "chunks") return await putChunk(request, env, id, parts[3]);
      if (request.method === "POST" && parts[2] === "markers") return await putMarker(request, env, id);
      if (request.method === "POST" && parts[2] === "finish") return await finish(request, url, env, id);
      return json({ error: "not found" }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: String(err.message || err) }, 500);
    }
  },
};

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
  if (!(await readMeta(env, id))) return json({ error: "unknown session" }, 404);
  const roles = (request.headers.get("X-Roles") || "").replace(/[^sou]/g, "").slice(0, 1500);
  const bucketMs = String(Number(request.headers.get("X-Bucket-Ms")) || 500);
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0 || bytes.byteLength % 2 !== 0) return json({ error: "PCM chunk must be non-empty 16-bit samples" }, 400);
  await env.AUDIO.put(`${chunkPrefix(id)}${String(seq).padStart(6, "0")}`, bytes, { customMetadata: { roles, bucketMs } });
  return json({ ok: true, seq, bytes: bytes.byteLength });
}

async function putMarker(request, env, id) {
  const body = await request.json();
  const offsetMs = Math.max(0, Math.round(Number(body.offsetMs) || 0));
  const kind = "action"; // the only marker type today
  await env.AUDIO.put(`${markerPrefix(id)}${String(offsetMs).padStart(10, "0")}-${crypto.randomUUID().slice(0, 8)}.json`, JSON.stringify({ offsetMs, kind }));
  return json({ ok: true });
}

async function finish(request, url, env, id) {
  const meta = await readMeta(env, id);
  if (!meta) return json({ error: "unknown session" }, 404);
  if (meta.status === "transcribing" || meta.status === "done") return json(meta); // retry-safe
  const body = await request.json();
  const chunkCount = Number(body.chunkCount);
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

  meta.endedAt = body.endedAt || new Date().toISOString();
  meta.chunkCount = chunkCount;
  const exp = Math.floor(Date.now() / 1000) + AUDIO_URL_TTL_SEC;
  const origin = env.PUBLIC_ORIGIN || url.origin;
  const audioUrl = `${origin}/audio/${id}.wav?exp=${exp}&sig=${await hmac(env, `audio:${id}:${exp}`)}`;
  const callbackUrl = `${origin}/stt-callback?session=${id}&sig=${await hmac(env, `callback:${id}`)}`;
  const job = await provider(env).start(env, { audioUrl, callbackUrl });
  meta.status = "transcribing";
  meta.jobId = job.jobId;
  await writeMeta(env, meta);
  return json(meta, 202);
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
  if (meta.status === "done") return new Response("ok");

  const result = await request.json();
  const utterances = provider(env).parse(result);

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

  const owner = pickOwnerSpeaker(utterances, selfIntervals(roleChunks));
  const transcript = buildTranscript({ utterances, markers, ownerSpeaker: owner, ownerName: env.OWNER_NAME || "Graham" });
  meta.markerCount = markers.length;
  const note = buildNote({ session: meta, transcript: transcript || "(no speech detected)", ownerFound: owner !== null, durationSec: cursorMs / 1000 });
  const path = `${env.INBOX_PATH}/${transcriptFileName(meta.startedAt)}`;
  await commitToGitHub(env, path, note, `Glasses transcript ${transcriptFileName(meta.startedAt).replace(/\.md$/, "")}`);

  meta.status = "done";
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
  // A same-minute rerun overwrites the earlier file, which needs its sha.
  let sha;
  const head = await fetch(`${api}?ref=${encodeURIComponent(env.GITHUB_BRANCH)}`, { headers });
  if (head.ok) sha = (await head.json()).sha;
  const res = await fetch(api, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ message, content: toBase64(content), branch: env.GITHUB_BRANCH, ...(sha ? { sha } : {}) }),
  });
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

async function fireRoutine(env, path) {
  if (env.DRY_RUN === "1" || !env.ROUTINE_FIRE_URL || !env.ROUTINE_FIRE_TOKEN) return; // the hourly fallback run picks it up
  const res = await fetch(env.ROUTINE_FIRE_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.ROUTINE_FIRE_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text: `New glasses transcript: ${path}` }),
  });
  if (!res.ok) throw new Error(`Routine fire ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

async function deleteAudio(env, id, chunkObjs) {
  const keys = chunkObjs.map((o) => o.key);
  for (let i = 0; i < keys.length; i += 1000) await env.AUDIO.delete(keys.slice(i, i + 1000));
}
