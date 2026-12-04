import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./initial-navigation.ts");
}

test("uses cwd instead of session when both parameters are present", async () => {
  const { getInitialNavigation } = await loadSubject();
  const result = getInitialNavigation(new URLSearchParams({
    cwd: " /work/project ",
    session: "saved-session",
  }));

  assert.deepEqual(result, {
    requestedCwd: "/work/project",
    sessionId: null,
  });
});

test("restores session when cwd is absent", async () => {
  const { getInitialNavigation } = await loadSubject();

  assert.deepEqual(
    getInitialNavigation(new URLSearchParams({ session: "saved-session" })),
    { requestedCwd: null, sessionId: "saved-session" },
  );
});

test("restores the requested host when session IDs overlap", async () => {
  const { getInitialNavigation, initialSessionMatches } = await loadSubject();
  const navigation = getInitialNavigation(new URLSearchParams({ session: "shared-id", host: "worker-2" }));
  assert.deepEqual(navigation, { requestedCwd: null, sessionId: "shared-id", hostId: "worker-2" });
  assert.equal(initialSessionMatches({ id: "shared-id", hostId: "local" }, navigation), false);
  assert.equal(initialSessionMatches({ id: "shared-id", hostId: "worker-2" }, navigation), true);
});

test("selected session identity and URLs retain the host", async () => {
  const { sameSessionTarget, sessionNavigationUrl } = await loadSubject();
  assert.equal(sameSessionTarget(
    { id: "shared-id", hostId: "local" },
    { id: "shared-id", hostId: "worker-2" },
  ), false);
  assert.equal(sameSessionTarget(
    { id: "shared-id" },
    { id: "shared-id", hostId: "local" },
  ), true);
  assert.equal(sessionNavigationUrl({ id: "shared id", hostId: "worker 2" }), "?session=shared%20id&host=worker%202");
});

test("a child link restores only within the session it names", async () => {
  const { getInitialNavigation, sessionNavigationUrl } = await loadSubject();
  const query = new URLSearchParams(sessionNavigationUrl({ id: "shared", hostId: "remote" }, "Trace.Cache"));
  assert.deepEqual(getInitialNavigation(query), { requestedCwd: null, sessionId: "shared", hostId: "remote", subagentId: "Trace.Cache" });
  query.set("subagent", "../foreign");
  assert.equal(getInitialNavigation(query).subagentId, undefined);
  query.set("cwd", "/new");
  query.set("subagent", "Trace.Cache");
  assert.equal(getInitialNavigation(query).subagentId, undefined);
});

test("finds a session by host as well as copied id", async () => {
  const { findSessionTarget } = await loadSubject();
  const sessions = [
    { id: "shared-id", hostId: "local", name: "Local" },
    { id: "shared-id", hostId: "worker-2", name: "Remote" },
  ];
  assert.equal(findSessionTarget(sessions, { id: "shared-id", hostId: "worker-2" })?.name, "Remote");
  assert.equal(findSessionTarget(sessions, { id: "shared-id" })?.name, "Local");
});

test("treats an empty cwd as absent", async () => {
  const { getInitialNavigation } = await loadSubject();

  assert.deepEqual(
    getInitialNavigation(new URLSearchParams({ cwd: "  ", session: "saved-session" })),
    { requestedCwd: null, sessionId: "saved-session" },
  );
});

test("preserves a URL-encoded Windows path", async () => {
  const { getInitialNavigation } = await loadSubject();

  assert.deepEqual(
    getInitialNavigation(new URLSearchParams("cwd=C%3A%5CProjects%5Cpi-web")),
    { requestedCwd: "C:\\Projects\\pi-web", sessionId: null },
  );
});

test("a URL workspace retains its host instead of validating the same path locally", async () => {
  const { getInitialNavigation } = await loadSubject();
  const result = getInitialNavigation(new URLSearchParams({ cwd: "C:\\\\Projects\\\\remote", hostId: "remote-windows" }));
  assert.equal(result.hostId, "remote-windows");
  assert.equal(result.requestedCwd, "C:\\\\Projects\\\\remote");
});
