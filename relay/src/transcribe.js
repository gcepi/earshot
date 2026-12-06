// Speech-to-text provider boundary. The relay only needs two things from a
// provider: start a job on a WAV URL with a callback, and turn the callback
// body into utterances { start, end, speaker, transcript } (seconds, speaker
// as a number). Deepgram is the only provider today; add another by exporting
// the same pair and pointing STT_PROVIDER at it.
//
// Why Deepgram: it takes a whole hour of audio in one request (by URL, so the
// Worker never holds the file), labels speakers consistently across the full
// recording, and calls back when done. OpenAI's transcription endpoints cap
// uploads at 25 MB (about 13 minutes of this audio), so an hour would be split
// and speaker labels would not line up between pieces.

const deepgram = {
  async start(env, { audioUrl, callbackUrl }) {
    const params = new URLSearchParams({
      model: env.DEEPGRAM_MODEL || "nova-3",
      language: env.DEEPGRAM_LANGUAGE || "en",
      diarize: "true",
      utterances: "true",
      punctuate: "true",
      smart_format: "true",
      callback: callbackUrl,
    });
    const res = await fetch(`https://api.deepgram.com/v1/listen?${params}`, {
      method: "POST",
      headers: {
        Authorization: `Token ${env.DEEPGRAM_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url: audioUrl }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Deepgram ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
    return { jobId: body.request_id || null };
  },

  // Throws when the body is not a successful transcription, so the caller keeps
  // the audio instead of filing an empty note and deleting the recording.
  parse(body) {
    if (!body || typeof body !== "object") throw new Error("Deepgram callback had no JSON body");
    if (body.err_code || body.err_msg || body.error) {
      throw new Error(`Deepgram error: ${String(body.err_msg || body.err_code || body.error).slice(0, 200)}`);
    }
    if (!body.results) throw new Error("Deepgram callback had no results");
    const utterances = body.results.utterances;
    if (Array.isArray(utterances) && utterances.length) {
      return utterances.map((u) => ({
        start: u.start,
        end: u.end,
        speaker: u.speaker ?? 0,
        transcript: u.transcript || "",
      }));
    }
    // Fallback: no (or empty) utterances block, build one line per speaker turn from words.
    // A real silent recording ends up here with no words and returns [].
    const alt = body.results.channels?.[0]?.alternatives?.[0];
    if (!alt) throw new Error("Deepgram callback had no results");
    const words = alt.words || [];
    const out = [];
    for (const w of words) {
      const last = out.at(-1);
      const text = w.punctuated_word || w.word;
      if (last && last.speaker === (w.speaker ?? 0)) {
        last.end = w.end;
        last.transcript += ` ${text}`;
      } else {
        out.push({ start: w.start, end: w.end, speaker: w.speaker ?? 0, transcript: text });
      }
    }
    return out;
  },

  requestId(body) {
    return body?.metadata?.request_id || body?.request_id || null;
  },
};

const PROVIDERS = { deepgram };

export function provider(env) {
  const name = (env.STT_PROVIDER || "deepgram").toLowerCase();
  const p = PROVIDERS[name];
  if (!p) throw new Error(`Unknown STT_PROVIDER "${name}"`);
  return p;
}
