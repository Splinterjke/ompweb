import assert from "node:assert/strict";
import test from "node:test";

const {
  clearLastOpenSession,
  clearLastOpenSessionGlobal,
  getLastOpenSession,
  getLastOpenSessionGlobal,
  setLastOpenSession,
  setLastOpenSessionGlobal,
  workspaceKeyOf,
} = await import("./workspace-memory.ts");

test("uses the shared project root so worktrees restore the same workspace", () => {
  assert.equal(workspaceKeyOf({ cwd: "D:/repo-worktrees/feature", projectRoot: "D:/repo" }), "D:/repo");
  assert.equal(workspaceKeyOf({ cwd: "/scratch" }), "/scratch");
});

test("empty-string fields fall through to the next workspace key", () => {
  // Headers from hand-edited or partially written session files can carry
  // "" instead of a missing field; ?? would keep the empty string and the
  // session would group under no project.
  assert.equal(workspaceKeyOf({ cwd: "/scratch", projectRoot: "", projectKey: "" }), "/scratch");
  assert.equal(workspaceKeyOf({ cwd: "", projectRoot: "/repo", projectKey: "" }), "/repo");
  assert.equal(workspaceKeyOf({ cwd: "", projectRoot: "", projectKey: "" }), "");
  assert.equal(workspaceKeyOf({ cwd: "", projectRoot: "", projectKey: "", poolId: "pool-1", projectId: "proj-1" }), "pool:pool-1:proj-1");
});

test("restores and clears path aliases left by older desktop builds", () => {
  const storage = createStorage();
  storage.setItem("omp-web:last-open-by-project", JSON.stringify({
    ["D:/Repo/"]: "session-a",
  }));
  assert.equal(getLastOpenSession("d:/repo", storage), "session-a");
  clearLastOpenSession("d:/repo", storage);
  assert.equal(getLastOpenSession("D:/Repo", storage), null);
});

test("tracks the globally last-opened session across workspaces", () => {
  const storage = createStorage();
  setLastOpenSessionGlobal("session-a", storage);
  setLastOpenSessionGlobal("session-b", storage);
  assert.equal(getLastOpenSessionGlobal(storage), "session-b");
});

test("clears the global last-open only when it still holds the stale id", () => {
  const storage = createStorage();
  setLastOpenSessionGlobal("session-a", storage);
  clearLastOpenSessionGlobal("session-b", storage);
  assert.equal(getLastOpenSessionGlobal(storage), "session-a");
  clearLastOpenSessionGlobal("session-a", storage);
  assert.equal(getLastOpenSessionGlobal(storage), null);
});
