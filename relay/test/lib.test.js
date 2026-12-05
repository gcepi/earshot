import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildNote,
  buildTranscript,
  fmtOffset,
  overlapMs,
  pickOwnerSpeaker,
  selfIntervals,
  toBase64,
  transcriptFileName,
  wavHeader,
} from "../src/lib.js";
import { provider } from "../src/transcribe.js";

test("wavHeader describes 16 kHz mono 16-bit PCM", () => {
  const h = wavHeader(32000);
  const v = new DataView(h.buffer);
  assert.equal(h.length, 44);
  assert.equal(String.fromCharCode(...h.slice(0, 4)), "RIFF");
  assert.equal(v.getUint32(4, true), 36 + 32000);
  assert.equal(v.getUint32(24, true), 16000);
  assert.equal(v.getUint16(34, true), 16);
  assert.equal(v.getUint32(40, true), 32000);
});

test("fmtOffset matches Granola's [mm:ss] and [h:mm:ss]", () => {
  assert.equal(fmtOffset(0), "00:00");
  assert.equal(fmtOffset(83.9), "01:23");
  assert.equal(fmtOffset(3725), "1:02:05");
});

test("selfIntervals merges adjacent self buckets across chunks", () => {
  const iv = selfIntervals([
    { startMs: 0, roles: "ssou", bucketMs: 500 },
    { startMs: 2000, roles: "sso", bucketMs: 500 },
  ]);
  assert.deepEqual(iv, [[0, 1000], [2000, 3000]]);
  assert.equal(overlapMs(500, 2500, iv), 1000);
});

test("pickOwnerSpeaker chooses the speaker who overlaps the wearer's speech", () => {
  const utterances = [
    { start: 0, end: 4, speaker: 0, transcript: "Hi" },
    { start: 4, end: 10, speaker: 1, transcript: "Hello" },
    { start: 10, end: 14, speaker: 0, transcript: "Next" },
  ];
  const iv = [[4000, 9500]];
  assert.equal(pickOwnerSpeaker(utterances, iv), 1);
  assert.equal(pickOwnerSpeaker(utterances, []), null);
});

test("buildTranscript labels the owner, numbers others, and interleaves markers", () => {
  const text = buildTranscript({
    utterances: [
      { start: 1, end: 3, speaker: 0, transcript: "Can you send\nthe lease?" },
      { start: 5, end: 8, speaker: 1, transcript: "Claude, draft the lease email to Ruth." },
    ],
    markers: [{ offsetMs: 6000, kind: "action" }],
    ownerSpeaker: 1,
  });
  const lines = text.split("\n");
  assert.equal(lines[0], "Speaker 2 [00:01]: Can you send the lease?");
  assert.equal(lines[1], "Graham [00:05]: Claude, draft the lease email to Ruth.");
  assert.match(lines[2], /^Graham \(marker\) \[00:06\]: \[ACTION MARKER\]/);
  // Every line fits Granola's "Speaker [mm:ss]: text" shape.
  for (const l of lines) assert.match(l, /^[^\[\]]+ \[\d{1,2}:\d{2}(:\d{2})?\]: \S/);
});

test("file name uses the meeting's own local time", () => {
  assert.equal(transcriptFileName("2026-11-30T09:05:00-05:00"), "2026-11-30 0905 glasses.md");
});

test("buildNote carries the routine's frontmatter and the transcript", () => {
  const note = buildNote({
    session: { id: "abc12345", startedAt: "2026-11-30T09:05:00-05:00", endedAt: "2026-11-30T09:40:00-05:00", markerCount: 2 },
    transcript: "Graham [00:01]: Hi",
    ownerFound: true,
    durationSec: 2100,
  });
  assert.match(note, /^---\ntype: "transcript"/);
  assert.match(note, /status: "new"/);
  assert.match(note, /duration_min: 35/);
  assert.match(note, /```text\nGraham \[00:01\]: Hi\n```/);
});

test("toBase64 round-trips UTF-8", () => {
  const s = "Café — 12 min";
  assert.equal(Buffer.from(toBase64(s), "base64").toString("utf8"), s);
});

test("Deepgram parser reads utterances, or rebuilds them from words", () => {
  const dg = provider({});
  assert.deepEqual(dg.parse({ results: { utterances: [{ start: 1, end: 2, speaker: 3, transcript: "Hey" }] } }), [
    { start: 1, end: 2, speaker: 3, transcript: "Hey" },
  ]);
  const fromWords = dg.parse({
    results: { channels: [{ alternatives: [{ words: [
      { word: "hi", punctuated_word: "Hi", start: 0, end: 0.4, speaker: 0 },
      { word: "there", punctuated_word: "there.", start: 0.4, end: 0.8, speaker: 0 },
      { word: "yes", punctuated_word: "Yes.", start: 1, end: 1.3, speaker: 1 },
    ] }] }] },
  });
  assert.deepEqual(fromWords.map((u) => [u.speaker, u.transcript]), [[0, "Hi there."], [1, "Yes."]]);
});
