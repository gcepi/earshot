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

test("buildTranscript merges a speaker's short fragments, but not across speakers, long gaps or markers", () => {
  const text = buildTranscript({
    utterances: [
      { start: 0.0, end: 0.4, speaker: 0, transcript: "I" },
      { start: 1.2, end: 1.9, speaker: 0, transcript: "don't like" },
      { start: 2.5, end: 4.0, speaker: 0, transcript: "how it shows things." },
      { start: 4.5, end: 6.0, speaker: 1, transcript: "Fair enough." },
      { start: 6.5, end: 7.0, speaker: 0, transcript: "So" },
      { start: 12.0, end: 13.0, speaker: 0, transcript: "after a long pause." },
      { start: 13.5, end: 14.0, speaker: 0, transcript: "Claude," },
      { start: 14.5, end: 16.0, speaker: 0, transcript: "add a task." },
    ],
    markers: [{ offsetMs: 14200, kind: "action" }],
    ownerSpeaker: 0,
  });
  const lines = text.split("\n");
  assert.equal(lines[0], "Graham [00:00]: I don't like how it shows things.");
  assert.equal(lines[1], "Speaker 2 [00:04]: Fair enough.");
  assert.equal(lines[2], "Graham [00:06]: So");
  assert.equal(lines[3], "Graham [00:12]: after a long pause. Claude,");
  assert.match(lines[4], /^Graham \(marker\) \[00:14\]/);
  assert.equal(lines[5], "Graham [00:14]: add a task.");
});

test("file name uses the meeting's own local time", () => {
  assert.equal(transcriptFileName("2026-11-30T09:05:00-05:00"), "2026-11-30 0905 glasses.md");
  assert.equal(transcriptFileName("2026-11-30T09:05:00-05:00", "gmil3k2a0a1b2c3d4e5f6"), "2026-11-30 0905 glasses d4e5f6.md");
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

test("pickOwnerSpeaker ignores a short interjection that sits inside the wearer's speech", () => {
  const utterances = [
    { start: 0, end: 60, speaker: 0, transcript: "long wearer turn" },
    { start: 30, end: 30.2, speaker: 1, transcript: "mm" },
  ];
  const iv = [[0, 54000]]; // 90% of speaker 0, all of speaker 1's 200 ms
  assert.equal(pickOwnerSpeaker(utterances, iv), 0);
});

test("pickOwnerSpeaker abstains on a near tie", () => {
  const utterances = [
    { start: 0, end: 20, speaker: 0, transcript: "a" },
    { start: 20, end: 40, speaker: 1, transcript: "b" },
  ];
  const iv = [[0, 12000], [20000, 31000]]; // 60% vs 55%
  assert.equal(pickOwnerSpeaker(utterances, iv), null);
});

test("deepgram parse refuses error and unrecognized callbacks instead of returning an empty transcript", () => {
  const dg = provider({});
  assert.throws(() => dg.parse({ err_code: "Bad Request", err_msg: "could not fetch audio" }), /Deepgram error/);
  assert.throws(() => dg.parse({ metadata: { request_id: "x" } }), /no results/);
  assert.throws(() => dg.parse(null), /no JSON body/);
});

test("deepgram parse falls back to words when utterances is empty, and treats true silence as []", () => {
  const dg = provider({});
  const words = [
    { word: "hi", punctuated_word: "Hi", start: 0, end: 0.5, speaker: 0 },
    { word: "there", punctuated_word: "there.", start: 0.5, end: 1, speaker: 0 },
  ];
  const out = dg.parse({ results: { utterances: [], channels: [{ alternatives: [{ words }] }] } });
  assert.equal(out.length, 1);
  assert.equal(out[0].transcript, "Hi there.");
  assert.deepEqual(dg.parse({ results: { utterances: [], channels: [{ alternatives: [{ transcript: "", words: [] }] }] } }), []);
  assert.equal(dg.requestId({ metadata: { request_id: "abc" } }), "abc");
});
