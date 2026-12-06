import { test } from "node:test";
import assert from "node:assert/strict";
import { ChunkBuilder, formatElapsed, formatStopwatch, inputKind, isoWithOffset, tallyMarks, toBytes } from "../src/lib.js";

const frame = (ms) => new Uint8Array(ms * 32); // 16 kHz 16-bit mono

test("ChunkBuilder emits a chunk every 30 s of audio with one role char per 500 ms", () => {
  const b = new ChunkBuilder();
  let chunk = null;
  for (let i = 0; i < 300 && !chunk; i++) chunk = b.push(frame(100), i < 150 ? "self" : "other");
  assert.ok(chunk);
  assert.equal(chunk.bytes.length, 30_000 * 32);
  assert.equal(chunk.roles.length, 60);
  assert.equal(chunk.roles, "s".repeat(30) + "o".repeat(30));
  assert.equal(b.elapsedMs, 30_000);
});

test("ChunkBuilder.take flushes a partial chunk and closes the last bucket", () => {
  const b = new ChunkBuilder();
  b.push(frame(700), "unknown");
  const c = b.take();
  assert.equal(c.bytes.length, 700 * 32);
  assert.equal(c.roles, "uu");
  assert.equal(b.take(), null);
});

test("inputKind maps SDK events, treating a missing eventType as a click", () => {
  assert.equal(inputKind({ textEvent: {} }), "click");
  assert.equal(inputKind({ sysEvent: { eventType: 9 } }), "longPress");
  assert.equal(inputKind({ sysEvent: { eventType: 3 } }), "doubleClick");
  assert.equal(inputKind({ sysEvent: { eventType: 8, imuData: { x: 1 } } }), null);
  assert.equal(inputKind({ audioEvent: {} }), null);
});

test("isoWithOffset always carries a timezone offset", () => {
  assert.match(isoWithOffset(new Date()), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
});

test("toBytes accepts arrays and base64", () => {
  assert.deepEqual([...toBytes([1, 2])], [1, 2]);
  assert.deepEqual([...toBytes(btoa("\x01\x02"))], [1, 2]);
});

test("formatElapsed", () => {
  assert.equal(formatElapsed(12 * 60000), "12 min");
  assert.equal(formatElapsed(65 * 60000), "1h 05m");
});

test("stopwatch counts up from 0:00", () => {
  assert.equal(formatStopwatch(0), "0:00");
  assert.equal(formatStopwatch(7_400), "0:07");
  assert.equal(formatStopwatch(754_000), "12:34");
  assert.equal(formatStopwatch(3_723_000), "1:02:03");
});

test("tally marks: one line per flag, capped", () => {
  assert.equal(tallyMarks(0), "");
  assert.equal(tallyMarks(3), "|||");
  assert.equal(tallyMarks(8), "||||| +3");
});

test("captionTokens keeps English speech and translations, drops foreign originals", async () => {
  const { captionTokens } = await import("../src/lib.js");
  const toks = [
    { text: "Hola", translation_status: "original", language: "es" },
    { text: "Hello", translation_status: "translation", language: "en" },
    { text: " there", translation_status: "none", language: "en" },
    { text: " okay", translation_status: "original", language: "en" },
    { text: " plain" },
  ];
  assert.equal(captionTokens(toks).map((t) => t.text).join(""), "Hello there okay plain");
});

test("captionTail keeps the end of a long caption at a word boundary", async () => {
  const { captionTail } = await import("../src/lib.js");
  assert.equal(captionTail("short one"), "short one");
  const out = captionTail("word ".repeat(60), 30);
  assert.ok(out.length <= 30 && !out.startsWith(" ") && out.startsWith("word"));
});
