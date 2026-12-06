import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { linkHost, linkLocalDaemon, listedSession } from "./hosts/link-driver.test-helper.mjs";

const { MAX_SESSION_PINS, parseSessionPins, partitionPinnedSessions, pinBeforeForDrop, restoreSessionPin, withSessionPinMoved, withSessionPinned, withSessionPinPlaced } = await import("./session-pins.ts");
const { moveSessionPin } = await import("./session-pin-registry.ts");
const listRoute = await import("../app/api/sessions/route.ts");
const sessionRoute = await import("../app/api/sessions/[id]/route.ts");
const archiveRoute = await import("../app/api/sessions/[id]/archive/route.ts");
const { invalidateSessionListCache } = await import("./session-reader.ts");
const { closeHostLink, getHost } = await import("./hosts/hub.ts");

test("parseSessionPins keeps valid ids in order and ignores everything else", () => {
  assert.deepEqual(parseSessionPins(JSON.stringify({ version: 1, pins: ["b", 7, " a ", "", "b", null, "c"] })), ["b", "a", "c"]);
  assert.deepEqual(parseSessionPins("not json"), []);
  assert.deepEqual(parseSessionPins(JSON.stringify(["a"])), []);
  assert.deepEqual(parseSessionPins(JSON.stringify({ pins: "a" })), []);
  const many = Array.from({ length: MAX_SESSION_PINS + 5 }, (_, index) => `s${index}`);
  assert.equal(parseSessionPins(JSON.stringify({ pins: many })).length, MAX_SESSION_PINS);
});

test("withSessionPinned appends new pins, keeps existing positions, and removes unpinned ids", () => {
  const pins = ["a", "b"];
  assert.deepEqual(withSessionPinned(pins, "c", true), ["a", "b", "c"]);
  assert.equal(withSessionPinned(pins, "a", true), pins, "re-pinning keeps the same list (no write)");
  assert.deepEqual(withSessionPinned(pins, "a", false), ["b"]);
  assert.equal(withSessionPinned(pins, "zzz", false), pins, "unpinning an unknown id is a no-op");
});

test("restoreSessionPin undoes one failed toggle and keeps toggles made meanwhile", () => {
  const before = ["a", "b", "c"];
  // A failed unpin returns the session to its old place, not the end.
  assert.deepEqual(restoreSessionPin(["a", "c"], before, "b"), ["a", "b", "c"]);
  assert.deepEqual(restoreSessionPin(["b", "c"], before, "a"), ["a", "b", "c"]);
  // Another session was unpinned and one pinned while the request was out.
  assert.deepEqual(restoreSessionPin(["c", "d"], before, "b"), ["b", "c", "d"]);
  assert.deepEqual(restoreSessionPin(["a", "c", "d"], before, "b"), ["a", "b", "c", "d"]);
  // A failed pin drops just that session.
  assert.deepEqual(restoreSessionPin(["a", "d", "x"], ["a"], "x"), ["a", "d"]);
  const unchanged = ["a", "b"];
  assert.equal(restoreSessionPin(unchanged, ["a", "b"], "b"), unchanged, "a pin that is already back stays put");
});

test("withSessionPinPlaced pins or moves a session before another pin, or last", () => {
  const pins = ["a", "b", "c"];
  assert.deepEqual(withSessionPinPlaced(pins, "x", "b"), ["a", "x", "b", "c"], "a new pin goes before its target");
  assert.deepEqual(withSessionPinPlaced(pins, "c", "a"), ["c", "a", "b"], "a pinned session moves");
  assert.deepEqual(withSessionPinPlaced(pins, "a", null), ["b", "c", "a"], "null puts it last");
  assert.deepEqual(withSessionPinPlaced(pins, "x", "gone"), ["a", "b", "c", "x"], "a target unpinned meanwhile puts it last");
  assert.equal(withSessionPinPlaced(pins, "b", "c"), pins, "already in place: the same list, no write");
  assert.equal(withSessionPinPlaced(pins, "c", null), pins);
});

test("withSessionPinMoved keeps a moved conversation's pin in its place under the new id", () => {
  const pins = ["a", "b", "c"];
  assert.deepEqual(withSessionPinMoved(pins, "b", "b2"), ["a", "b2", "c"]);
  assert.deepEqual(withSessionPinMoved(pins, "b", "c"), ["a", "c"], "a new id that is already pinned keeps its own place");
  assert.equal(withSessionPinMoved(pins, "x", "x2"), pins, "an unpinned session's move writes nothing");
});

test("pinBeforeForDrop puts a dropped session above or below the target row, where the line showed", () => {
  const pins = ["a", "b", "c", "d"];
  const drop = (id, target, side) => withSessionPinPlaced(pins, id, pinBeforeForDrop(pins, id, target, side));
  // Moving down: above c lands between b and c, below c between c and d.
  assert.deepEqual(drop("a", "c", "before"), ["b", "a", "c", "d"]);
  assert.deepEqual(drop("a", "c", "after"), ["b", "c", "a", "d"]);
  assert.equal(pinBeforeForDrop(pins, "a", "d", "after"), null);
  // Moving up, and pinning anew.
  assert.deepEqual(drop("d", "b", "before"), ["a", "d", "b", "c"]);
  assert.deepEqual(drop("d", "b", "after"), ["a", "b", "d", "c"]);
  assert.deepEqual(drop("x", "a", "after"), ["a", "x", "b", "c", "d"]);
  // Either edge next to the session's own place leaves the order as it is.
  assert.equal(drop("b", "a", "after"), pins);
  assert.equal(drop("b", "c", "before"), pins);
});

test("partitionPinnedSessions lists pinned sessions in pin order and leaves the rest in place", () => {
  const sessions = ["s1", "s2", "s3", "s4"].map((id) => ({ id }));
  const { pinned, rest } = partitionPinnedSessions(sessions, ["s3", "gone", "s1"]);
  assert.deepEqual(pinned.map((session) => session.id), ["s3", "s1"]);
  assert.deepEqual(rest.map((session) => session.id), ["s2", "s4"]);
  assert.deepEqual(partitionPinnedSessions(sessions, []).rest.map((session) => session.id), ["s1", "s2", "s3", "s4"]);
});

/** A throwaway agent dir holding the given sessions (id → file name). */
async function withSessions(ids, run) {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-session-pins-"));
  const projectDir = join(agentDir, "sessions", "-project");
  mkdirSync(projectDir, { recursive: true });
  const cwd = join(tmpdir(), "omp-web-missing-project");
  const files = {};
  for (const [index, id] of ids.entries()) {
    const timestamp = `2026-01-0${index + 1}T00:00:00.000Z`;
    files[id] = join(projectDir, `${timestamp.replaceAll(":", "-")}_${id}.jsonl`);
    writeFileSync(files[id], [
      JSON.stringify({ type: "session", version: 3, id, cwd, timestamp }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: id } }),
    ].join("\n") + "\n");
  }
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  invalidateSessionListCache();
  globalThis.__ompHostLists = undefined;
  await linkLocalDaemon();
  try {
    await run({ agentDir, files, pinsFile: join(agentDir, "omp-web", "session-pins.json") });
  } finally {
    closeHostLink("local");
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    invalidateSessionListCache();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// Host lists only hold valid session ids (lib/session-file-references-core.ts).
const ALPHA = "0a000000-0000-4000-8000-00000000000a";
const BETA = "0a000000-0000-4000-8000-00000000000b";
const GAMMA = "0a000000-0000-4000-8000-00000000000c";
const KEEP = "0a000000-0000-4000-8000-00000000000d";
const DOOMED = "0a000000-0000-4000-8000-00000000000e";
const SHELVED = "0a000000-0000-4000-8000-00000000000f";
const NO_SUCH_SESSION = "0a000000-0000-4000-8000-000000000010";
const LIVE_BEFORE_FLUSH = "0a000000-0000-4000-8000-000000000011";

const patch = (id, body) => sessionRoute.PATCH(
  new Request(`http://localhost/api/sessions/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  { params: Promise.resolve({ id }) },
);
const listedPins = async () => (await (await listRoute.GET(new Request("http://localhost/api/sessions"))).json()).pinnedSessionIds;

test("PATCH { pinned } stores pins in pin order and the session list reports them", async () => {
  await withSessions([ALPHA, BETA, GAMMA], async ({ pinsFile }) => {
    assert.deepEqual(await listedPins(), []);
    for (const id of [GAMMA, ALPHA]) {
      const res = await patch(id, { pinned: true });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, pinned: true });
    }
    assert.deepEqual(await listedPins(), [GAMMA, ALPHA]);
    assert.deepEqual(JSON.parse(readFileSync(pinsFile, "utf8")), { version: 1, pins: [GAMMA, ALPHA] });

    assert.equal((await patch(GAMMA, { pinned: false })).status, 200);
    assert.deepEqual(await listedPins(), [ALPHA]);
  });
});

test("PATCH rejects bad pin requests without touching the pin file", async () => {
  await withSessions([ALPHA], async ({ pinsFile }) => {
    const missing = await patch(NO_SUCH_SESSION, { pinned: true });
    assert.equal(missing.status, 404);
    const invalid = await patch(ALPHA, { pinned: "yes" });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, "invalid_session_pinned");
    const empty = await patch(ALPHA, {});
    assert.equal(empty.status, 400);
    assert.equal((await empty.json()).code, "session_name_required");
    assert.equal(existsSync(pinsFile), false);
    // Unpinning never needs the session: a stale pin must stay clearable.
    assert.equal((await patch(NO_SUCH_SESSION, { pinned: false })).status, 200);
  });
});

test("PATCH { pinned, pinBefore } places or moves a pin; a misplaced pinBefore is refused", async () => {
  await withSessions([ALPHA, BETA, GAMMA], async ({ pinsFile }) => {
    await patch(ALPHA, { pinned: true });
    await patch(BETA, { pinned: true });
    const placed = await patch(GAMMA, { pinned: true, pinBefore: ALPHA });
    assert.equal(placed.status, 200);
    assert.deepEqual(await placed.json(), { ok: true, pinned: true });
    assert.deepEqual(await listedPins(), [GAMMA, ALPHA, BETA]);
    assert.equal((await patch(GAMMA, { pinned: true, pinBefore: null })).status, 200);
    assert.deepEqual(await listedPins(), [ALPHA, BETA, GAMMA]);

    for (const body of [{ pinBefore: ALPHA }, { pinned: false, pinBefore: ALPHA }, { pinned: true, pinBefore: 7 }, { pinned: true, pinBefore: "" }, { pinned: true, pinBefore: "x".repeat(257) }]) {
      const refused = await patch(BETA, body);
      assert.equal(refused.status, 400, JSON.stringify(body).slice(0, 80));
      assert.equal((await refused.json()).code, "invalid_session_pin_before");
    }
    assert.deepEqual(JSON.parse(readFileSync(pinsFile, "utf8")).pins, [ALPHA, BETA, GAMMA], "refused requests leave the pins alone");
    // Moving needs the session, like pinning.
    assert.equal((await patch(NO_SUCH_SESSION, { pinned: true, pinBefore: ALPHA })).status, 404);
  });
});

test("deleting or archiving a pinned session drops its pin", async () => {
  await withSessions([KEEP, DOOMED, SHELVED], async ({ pinsFile }) => {
    for (const id of [KEEP, DOOMED, SHELVED]) await patch(id, { pinned: true });

    const deleted = await sessionRoute.DELETE(new Request(`http://localhost/api/sessions/${DOOMED}`), { params: Promise.resolve({ id: DOOMED }) });
    assert.equal(deleted.status, 200);
    const archived = await archiveRoute.POST(new Request(`http://localhost/api/sessions/${SHELVED}/archive`, { method: "POST" }), { params: Promise.resolve({ id: SHELVED }) });
    assert.equal(archived.status, 200);

    assert.deepEqual(JSON.parse(readFileSync(pinsFile, "utf8")).pins, [KEEP]);
    assert.deepEqual(await listedPins(), [KEEP]);
  });
});

test("PATCH { name, pinned } renames and pins in one request", async () => {
  await withSessions([ALPHA], async () => {
    const res = await patch(ALPHA, { name: "Renamed", pinned: true });
    assert.equal(res.status, 200);
    const body = await (await listRoute.GET(new Request("http://localhost/api/sessions"))).json();
    assert.deepEqual(body.pinnedSessionIds, [ALPHA]);
    assert.equal(body.sessions.find((session) => session.id === ALPHA)?.name, "Renamed");
  });
});

test("pins of sessions deleted elsewhere never block a new pin at the limit", async () => {
  await withSessions([ALPHA], async ({ pinsFile }) => {
    const stale = Array.from({ length: MAX_SESSION_PINS }, (_, index) => `deleted-by-cli-${index}`);
    mkdirSync(join(pinsFile, ".."), { recursive: true });
    writeFileSync(pinsFile, JSON.stringify({ version: 1, pins: stale }));
    const res = await patch(ALPHA, { pinned: true });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(readFileSync(pinsFile, "utf8")).pins, [ALPHA]);
  });
});

test("a live session pinned before its file exists stays listed as pinned", async (t) => {
  const previous = globalThis.__ompSessions;
  const id = LIVE_BEFORE_FLUSH;
  globalThis.__ompSessions = new Map([[id, { sessionId: id, cwd: tmpdir(), host: getHost("local"), isAlive: () => true, isRunning: () => true, isAwaitingInput: () => false }]]);
  t.after(() => {
    globalThis.__ompSessions = previous;
  });
  await withSessions([ALPHA], async () => {
    assert.equal((await patch(id, { pinned: true })).status, 200);
    assert.deepEqual(await listedPins(), [id]);
  });
});

test("a session on a linked host pins like a local one, and archiving it there drops the pin", async () => {
  await withSessions([ALPHA], async ({ pinsFile }) => {
    const remote = await linkHost("Remote");
    remote.serve({
      listSessions: () => [listedSession(BETA)],
      archiveSession: () => ({ ok: true, value: { archivedPath: `/remote/archive/${BETA}.jsonl` } }),
    });
    assert.equal((await patch(BETA, { pinned: true })).status, 200);
    assert.deepEqual(await listedPins(), [BETA]);

    // Archive works on linked hosts (and restores from there), so it drops the pin like a local archive.
    const archived = await archiveRoute.POST(new Request(`http://localhost/api/sessions/${BETA}/archive`, { method: "POST" }), { params: Promise.resolve({ id: BETA }) });
    assert.equal(archived.status, 200);
    assert.deepEqual(JSON.parse(readFileSync(pinsFile, "utf8")).pins, []);
    closeHostLink(remote.id);
  });
});

test("a pinned conversation that omp moves to a new session id stays pinned in its place", async () => {
  await withSessions([ALPHA, BETA], async ({ pinsFile }) => {
    for (const id of [ALPHA, BETA]) assert.equal((await patch(id, { pinned: true })).status, 200);
    moveSessionPin(ALPHA, GAMMA);
    assert.deepEqual(JSON.parse(readFileSync(pinsFile, "utf8")).pins, [GAMMA, BETA]);
    moveSessionPin(KEEP, DOOMED);
    assert.deepEqual(JSON.parse(readFileSync(pinsFile, "utf8")).pins, [GAMMA, BETA], "a move of an unpinned session leaves the pins alone");
  });
});
