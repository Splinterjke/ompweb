// Regression tests for the durable last-run-error record (the persistent
// card behind "the session just stopped" after a reload) and the silence
// clock formatting.
import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

const {
  readLastRunErrorRecord,
  writeLastRunErrorRecord,
  clearLastRunErrorRecord,
} = await import("./useAgentSession.ts");
const { formatSilence } = await import("../components/ChatWindow.tsx");

const STORAGE_KEY = "omp-web:last-run-error";

beforeEach(() => localStorage.clear());

test("the record survives the write/read round trip", () => {
  const record = { sessionId: "s-1", message: "Provider stalled", at: 1797169877628 };
  writeLastRunErrorRecord(record);
  assert.deepEqual(readLastRunErrorRecord(), record);
});

test("a malformed stored record reads as absent, never as a card", () => {
  localStorage.setItem(STORAGE_KEY, "not json");
  assert.equal(readLastRunErrorRecord(), null);
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ sessionId: 7 }));
  assert.equal(readLastRunErrorRecord(), null);
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ sessionId: "s", message: "m" }));
  assert.equal(readLastRunErrorRecord(), null);
});

test("a clean run clears only its own session's record", () => {
  writeLastRunErrorRecord({ sessionId: "s-1", message: "boom", at: 1 });
  clearLastRunErrorRecord("s-2");
  assert.ok(readLastRunErrorRecord(), "another session's record must survive");
  clearLastRunErrorRecord("s-1");
  assert.equal(readLastRunErrorRecord(), null);
});

test("the silence clock formats under a minute as seconds, above as m:ss", () => {
  assert.equal(formatSilence(0), "0s");
  assert.equal(formatSilence(-3), "0s");
  assert.equal(formatSilence(15), "15s");
  assert.equal(formatSilence(59), "59s");
  assert.equal(formatSilence(60), "1:00");
  assert.equal(formatSilence(127), "2:07");
});
