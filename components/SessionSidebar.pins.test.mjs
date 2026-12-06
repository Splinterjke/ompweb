import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } = await import("@testing-library/react/pure.js");
const { default: userEvent } = await import("@testing-library/user-event");

// The live-event stream needs a worker; this test drives the list by fetches only.
globalThis.Worker ??= class { onmessage = null; onerror = null; postMessage() {} };
const { SessionSidebar } = await import("./SessionSidebar.tsx");
const { ToastProvider } = await import("./ui/toast.tsx");
const { withSessionPinned, withSessionPinPlaced } = await import("../lib/session-pins.ts");

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  localStorage.clear();
});

/** A session menu item's accessible name: its label, then the shortcut key in its `<kbd>` (no space between inline elements). */
const withShortcut = (label, key) => `${label}${key}`;

const noop = () => {};
const session = {
  path: "/work/proj/s-x.jsonl",
  id: "s-x",
  cwd: "/work/proj",
  name: "Pinned elsewhere",
  created: "2026-01-01T00:00:00.000Z",
  modified: "2026-01-01T00:00:00.000Z",
  messageCount: 1,
  firstMessage: "hello",
};

test("a failed pin write refetches the list without its ETag so the server's pins win", async () => {
  // The server's pin list; the session list ETag follows it like the real route.
  let serverPins = ["s-x"];
  const etag = () => `"pins-${serverPins.join(",")}"`;
  const listRequests = [];
  let failPatch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url === "/api/sessions") {
      const ifNoneMatch = init.headers?.["If-None-Match"] ?? null;
      listRequests.push(ifNoneMatch);
      if (ifNoneMatch === etag()) return new Response(null, { status: 304 });
      return new Response(JSON.stringify({ sessions: [session], runningSessionIds: [], runningSessions: [], pinnedSessionIds: serverPins }), { status: 200, headers: { ETag: etag() } });
    }
    if (url === "/api/sessions/s-x" && init.method === "PATCH") {
      return new Promise((resolve) => { failPatch = () => resolve(new Response("{}", { status: 500 })); });
    }
    if (url === "/api/projects") return new Response(JSON.stringify({ projects: [] }), { status: 200 });
    return new Response("{}", { status: 404 });
  };

  localStorage.setItem("omp-web:expanded-projects", JSON.stringify(["/work/proj"]));
  render(React.createElement(SessionSidebar, { selectedSessionId: null, onSelectSession: noop, addProjectOpen: false, setAddProjectOpen: noop, onOpenArchive: noop }));
  await waitFor(() => assert.ok(document.querySelector(".sidebar-pinned-sessions")?.textContent.includes("Pinned elsewhere")));

  // Unpin here; the write is still in flight when another device unpins the
  // same session and a refresh commits that list (and its new ETag).
  const user = userEvent.setup();
  const group = document.querySelector(".sidebar-pinned-sessions");
  await user.hover(within(group).getByRole("button", { name: "Pinned elsewhere" }).closest(".session-item-row"));
  await user.click(within(group).getByRole("button", { name: "Project actions" }));
  await user.click(await screen.findByRole("menuitem", { name: withShortcut("Unpin", "P") }));
  assert.equal(document.querySelector(".sidebar-pinned-sessions"), null, "the unpin shows at once");
  serverPins = [];
  // The browser reporting the network is back triggers the sidebar's refresh.
  await act(async () => { window.dispatchEvent(new window.Event("online")); });
  await waitFor(() => assert.equal(listRequests.length, 2));

  // This device's write fails: the local rollback re-pins the session, but the
  // server no longer pins it, so the refetch must not be answered with a 304.
  await act(async () => { failPatch(); });
  await waitFor(() => assert.equal(listRequests.length, 3));
  assert.equal(listRequests[2], null, "the refetch after a failed pin write is unconditional");
  await waitFor(() => assert.equal(document.querySelector(".sidebar-pinned-sessions"), null, "the server's pins win over the rollback"));
});

const parent = { ...session, path: "/work/proj/s-parent.jsonl", id: "s-parent", name: "Parent session" };
const pinnedFork = { ...session, path: "/work/proj/s-fork.jsonl", id: "s-fork", name: "Pinned fork", parentSessionId: "s-parent" };

function serveList(sessions, pinnedSessionIds, onArchive) {
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url === "/api/sessions") {
      return new Response(JSON.stringify({ sessions, runningSessionIds: [], runningSessions: [], pinnedSessionIds }), { status: 200 });
    }
    if (url === "/api/projects") return new Response(JSON.stringify({ projects: [{ path: "/work/proj" }] }), { status: 200 });
    if (url === "/api/sessions/s-parent/archive" && init.method === "POST") return onArchive(init);
    return new Response("{}", { status: 404 });
  };
}

for (const pinned of [false, true]) {
  test(`an open subagent sits under its ${pinned ? "pinned" : "workspace"} session, including a fork`, async () => {
    serveList([parent, pinnedFork, session], pinned ? [pinnedFork.id] : []);
    const subagent = { id: "Review.Tests", agent: "worker", index: 0, status: "started" };
    const selected = [];
    const props = {
      selectedCwd: parent.cwd, selectedSessionId: pinnedFork.id,
      onSelectSession: (entry) => selected.push(entry.id),
      onSelectSubagent: (agent) => selected.push(agent.id),
      addProjectOpen: false, setAddProjectOpen: noop, onOpenArchive: noop,
    };
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify(["/work/proj"]));
    const { rerender } = render(React.createElement(SessionSidebar, props));
    const fork = await screen.findByRole("button", { name: pinnedFork.name, current: true });
    assert.equal(screen.queryByRole("button", { name: /Review\.Tests/ }), null, "no subagent rows while the session itself is shown");

    rerender(React.createElement(SessionSidebar, { ...props, subagent }));
    const child = screen.getByRole("button", { name: /Review\.Tests.*Running/, current: true });
    assert.ok(fork.parentElement.parentElement.parentElement.contains(child), "the child sits under its own session row");
    assert.equal(fork.hasAttribute("aria-current"), false);
    const user = userEvent.setup();
    await user.click(fork);
    assert.equal(selected.at(-1), pinnedFork.id);

    rerender(React.createElement(SessionSidebar, props));
    assert.equal(screen.queryByRole("button", { name: /Review\.Tests/ }), null, "the child row leaves with the child view");
    assert.ok(screen.getByRole("button", { name: pinnedFork.name, current: true }));
  });
}

async function openWorkspaceRowMenu(name) {
  const row = await waitFor(() => {
    const found = [...document.querySelectorAll(".sidebar-project-sessions .session-item-row")].find((element) => element.textContent.includes(name));
    assert.ok(found, `${name} is listed in its workspace`);
    return found;
  });
  const user = userEvent.setup();
  await user.hover(row);
  await user.click(within(row).getByRole("button", { name: "Project actions" }));
  return { row, user, archive: await screen.findByRole("menuitem", { name: withShortcut("Archive", "A") }) };
}

test("a session whose only fork is pinned cannot be archived from its workspace", async () => {
  let archiveRequests = 0;
  serveList([parent, pinnedFork], ["s-fork"], () => { archiveRequests += 1; return new Response("{}", { status: 200 }); });
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify(["/work/proj"]));
  render(React.createElement(SessionSidebar, { selectedSessionId: null, onSelectSession: noop, addProjectOpen: false, setAddProjectOpen: noop, onOpenArchive: noop }));
  await waitFor(() => assert.ok(document.querySelector(".sidebar-pinned-sessions")?.textContent.includes("Pinned fork")));

  const { archive } = await openWorkspaceRowMenu("Parent session");
  assert.equal(archive.disabled, true, "the server only archives leaf sessions");
  assert.equal(archive.title, "Archive child sessions first");
  assert.equal(archiveRequests, 0);
});

test("a pinned session on another host archives like a local one", async () => {
  const remote = { ...session, id: "s-remote", name: "Remote session", hostId: "host-1" };
  serveList([remote], ["s-remote"], () => new Response("{}", { status: 200 }));
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify(["/work/proj"]));
  render(React.createElement(SessionSidebar, { selectedSessionId: null, onSelectSession: noop, addProjectOpen: false, setAddProjectOpen: noop, onOpenArchive: noop }));
  await waitFor(() => assert.ok(document.querySelector(".sidebar-pinned-sessions")?.textContent.includes("Remote session")));

  const { archive } = await openWorkspaceRowMenu("Remote session");
  assert.equal(archive.disabled, false, "linked hosts archive and restore their own sessions");
  assert.equal(archive.title, "Archive");
});

test("a server refusal to archive a session with forks explains the leaf-only rule", async () => {
  // A stale list still shows the parent as a leaf; the server knows better.
  serveList([parent], [], () => new Response(JSON.stringify({ error: "has children", code: "session_has_children" }), { status: 409 }));
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify(["/work/proj"]));
  render(React.createElement(ToastProvider, null, React.createElement(SessionSidebar, { selectedSessionId: null, onSelectSession: noop, addProjectOpen: false, setAddProjectOpen: noop, onOpenArchive: noop })));

  const { row, user, archive } = await openWorkspaceRowMenu("Parent session");
  assert.equal(archive.disabled, false);
  await user.click(archive);
  // The fork confirms in place: the row asks, its Archive button fires the request.
  await user.click(within(row).getByRole("button", { name: "Archive" }));
  await waitFor(() => assert.ok(document.body.textContent.includes("Archive child sessions first"), "the toast names the leaf-only rule"));
  assert.ok(!document.body.textContent.includes("Failed to archive the session"));
});

test("a stalled archive error body times out into the generic failure toast", async (t) => {
  // Headers arrive, the body never does; aborting the request's signal errors
  // the body stream as real fetch does.
  serveList([parent], [], ({ signal }) => new Response(new ReadableStream({
    start(controller) { signal?.addEventListener("abort", () => controller.error(signal.reason)); },
  }), { status: 500 }));
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify(["/work/proj"]));
  render(React.createElement(ToastProvider, null, React.createElement(SessionSidebar, { selectedSessionId: null, onSelectSession: noop, addProjectOpen: false, setAddProjectOpen: noop, onOpenArchive: noop })));

  const { row, user, archive } = await openWorkspaceRowMenu("Parent session");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    // Testing Library settles each action on a zero-delay timer, which a mocked clock runs only on a tick.
    let clicked = false;
    const click = (async () => {
      await user.click(archive);
      await user.click(within(row).getByRole("button", { name: "Archive" }));
    })().finally(() => { clicked = true; });
    while (!clicked) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(0);
    }
    await click;
    assert.equal(row.style.opacity, "0.5", "the row is busy while the error body stalls");

    await act(async () => { t.mock.timers.tick(15_000); });
    assert.ok(document.body.textContent.includes("Failed to archive the session"), "the timeout surfaces the generic failure");
    assert.equal(row.style.opacity, "1", "the row leaves its busy state");
  } finally {
    // Unmounting in afterEach must clear its timers on the real clock.
    t.mock.timers.reset();
  }
});

test("the row's pin button pins and unpins in one click, without opening the session or its menu", async () => {
  let serverPins = [];
  const writes = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url === "/api/sessions") {
      return new Response(JSON.stringify({ sessions: [parent], runningSessionIds: [], runningSessions: [], pinnedSessionIds: serverPins }), { status: 200 });
    }
    if (url === "/api/projects") return new Response(JSON.stringify({ projects: [{ path: "/work/proj" }] }), { status: 200 });
    if (url === "/api/sessions/s-parent" && init.method === "PATCH") {
      const { pinned } = JSON.parse(init.body);
      writes.push(pinned);
      serverPins = pinned ? ["s-parent"] : [];
      return new Response(JSON.stringify({ ok: true, pinned }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
  const selected = [];
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify(["/work/proj"]));
  // The fork sidebar auto-opens the most recent session once its list
  // restores (upstream never did). That pick is marked as restored; what
  // matters here is what the clicks themselves open.
  render(React.createElement(SessionSidebar, { selectedSessionId: null, onSelectSession: (session, restored) => { if (!restored) selected.push(session.id); }, addProjectOpen: false, setAddProjectOpen: noop, onOpenArchive: noop }));
  const row = await waitFor(() => {
    const found = [...document.querySelectorAll(".sidebar-project-sessions .session-item-row")].find((element) => element.textContent.includes("Parent session"));
    assert.ok(found);
    return found;
  });

  const user = userEvent.setup();
  await user.click(within(row).getByRole("button", { name: "Pin" }));
  await waitFor(() => assert.ok(document.querySelector(".sidebar-pinned-sessions")?.textContent.includes("Parent session")));
  assert.deepEqual(writes, [true]);
  assert.equal(screen.queryByRole("menu"), null, "no menu opened on the way");
  assert.deepEqual(selected, [], "pinning does not open the session");

  const unpin = within(document.querySelector(".sidebar-pinned-sessions")).getByRole("button", { name: "Unpin" });
  assert.equal(unpin.getAttribute("aria-pressed"), "true");
  await user.click(unpin);
  await waitFor(() => assert.equal(document.querySelector(".sidebar-pinned-sessions"), null));
  assert.deepEqual(writes, [true, false]);
  assert.deepEqual(selected, []);
});

const dragSessions = ["a", "b", "w"].map((key) => ({ ...session, path: `/work/proj/s-${key}.jsonl`, id: `s-${key}`, name: `Session ${key.toUpperCase()}` }));

/** A server holding `pins` that applies PATCH pin writes the way the route does. */
function servePins(pins) {
  const server = { pins, writes: [] };
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url === "/api/sessions") {
      return new Response(JSON.stringify({ sessions: dragSessions, runningSessionIds: [], runningSessions: [], pinnedSessionIds: server.pins }), { status: 200 });
    }
    if (url === "/api/projects") return new Response(JSON.stringify({ projects: [{ path: "/work/proj" }] }), { status: 200 });
    const patch = /^\/api\/sessions\/([^/]+)$/.exec(url);
    if (patch && init.method === "PATCH") {
      const id = decodeURIComponent(patch[1]);
      const body = JSON.parse(init.body);
      server.writes.push({ id, ...body });
      server.pins = body.pinBefore === undefined ? withSessionPinned(server.pins, id, body.pinned) : withSessionPinPlaced(server.pins, id, body.pinBefore);
      return new Response(JSON.stringify({ ok: true, pinned: body.pinned }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
  return server;
}

const pinnedOrder = () => [...document.querySelectorAll(".sidebar-pinned-sessions .session-item-row")].map((row) => row.querySelector(".session-item-button").textContent.trim());

function pinnedRow(name) {
  const found = [...document.querySelectorAll(".sidebar-pinned-sessions .session-item-row")].find((row) => row.textContent.includes(name));
  assert.ok(found, `${name} is pinned`);
  return found;
}

function workspaceRow(name) {
  return waitFor(() => {
    const found = [...document.querySelectorAll(".sidebar-project:not(.sidebar-pinned-sessions) .session-item-row")].find((row) => row.textContent.includes(name));
    assert.ok(found, `${name} is listed in its workspace`);
    return found;
  });
}

/** jsdom has no DataTransfer; this one keeps what the drag source sets. */
function sessionDataTransfer() {
  const data = new Map();
  return {
    setData: (type, value) => { data.set(type, value); },
    getData: (type) => data.get(type) ?? "",
    get types() { return [...data.keys()]; },
    dropEffect: "none",
    effectAllowed: "all",
  };
}

/** jsdom has no DragEvent, so its events drop `clientY`; give each one the pointer's height. */
function dragAt(type, target, dataTransfer, clientY) {
  const event = createEvent[type](target, { dataTransfer });
  Object.defineProperty(event, "clientY", { value: clientY });
  return fireEvent(target, event);
}

/** jsdom lays nothing out: a 30 px row at y 100, so 105 is its upper half and 125 its lower. */
function layOutRow(row) {
  row.getBoundingClientRect = () => ({ top: 100, bottom: 130, height: 30, left: 0, right: 240, width: 240, x: 0, y: 100 });
  return row;
}

/** Drag `source` onto the element `findTarget` returns once the drag is under
 *  way, as a browser does, with the pointer over the target's upper or lower
 *  half (`side`); reports whether the target accepted the drag. */
async function dragOnto(source, findTarget, side = "before") {
  const dataTransfer = sessionDataTransfer();
  fireEvent.dragStart(source, { dataTransfer });
  const target = layOutRow(await waitFor(findTarget));
  const clientY = side === "before" ? 105 : 125;
  const accepted = !dragAt("dragOver", target, dataTransfer, clientY);
  if (accepted) dragAt("drop", target, dataTransfer, clientY);
  fireEvent.dragEnd(source, { dataTransfer });
  return accepted;
}

test("with nothing pinned, dragging a session shows a drop zone that pins it", async () => {
  const server = servePins([]);
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify(["/work/proj"]));
  render(React.createElement(SessionSidebar, { selectedSessionId: null, onSelectSession: noop, addProjectOpen: false, setAddProjectOpen: noop, onOpenArchive: noop }));
  const source = await workspaceRow("Session W");
  assert.equal(source.getAttribute("draggable"), "true");
  assert.equal(document.querySelector(".sidebar-pinned-drop-zone"), null, "no drop zone at rest");

  // A drag that ends anywhere else takes the zone away again.
  fireEvent.dragStart(source, { dataTransfer: sessionDataTransfer() });
  await waitFor(() => assert.ok(document.querySelector(".sidebar-pinned-drop-zone")));
  fireEvent.dragEnd(source);
  await waitFor(() => assert.equal(document.querySelector(".sidebar-pinned-drop-zone"), null));
  assert.deepEqual(server.writes, []);

  const accepted = await dragOnto(source, () => {
    const zone = document.querySelector(".sidebar-pinned-drop-zone");
    assert.ok(zone, "the drop zone shows during the drag");
    assert.ok(zone.textContent.includes("Drop here to pin"));
    return zone;
  });
  assert.equal(accepted, true);
  await waitFor(() => assert.deepEqual(pinnedOrder(), ["Session W"]));
  assert.deepEqual(server.writes, [{ id: "s-w", pinned: true, pinBefore: null }]);
});

test("a session dropped on a pinned row goes above or below it, by the half it is dropped on, and on the group header last", async () => {
  const server = servePins(["s-a", "s-b"]);
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify(["/work/proj"]));
  render(React.createElement(SessionSidebar, { selectedSessionId: null, onSelectSession: noop, addProjectOpen: false, setAddProjectOpen: noop, onOpenArchive: noop }));
  await waitFor(() => assert.deepEqual(pinnedOrder(), ["Session A", "Session B"]));

  // The upper half of a row puts a new pin above it...
  assert.equal(await dragOnto(await workspaceRow("Session W"), () => pinnedRow("Session B"), "before"), true);
  await waitFor(() => assert.deepEqual(pinnedOrder(), ["Session A", "Session W", "Session B"]));
  // ...the lower half below it, moving down...
  await dragOnto(pinnedRow("Session A"), () => pinnedRow("Session B"), "after");
  await waitFor(() => assert.deepEqual(pinnedOrder(), ["Session W", "Session B", "Session A"]));
  // ...or up.
  await dragOnto(pinnedRow("Session A"), () => pinnedRow("Session W"), "after");
  await waitFor(() => assert.deepEqual(pinnedOrder(), ["Session W", "Session A", "Session B"]));
  // Moving down onto a row's upper half lands just above it.
  await dragOnto(pinnedRow("Session W"), () => pinnedRow("Session B"), "before");
  await waitFor(() => assert.deepEqual(pinnedOrder(), ["Session A", "Session W", "Session B"]));
  // A row is never its own drop target.
  assert.equal(await dragOnto(pinnedRow("Session A"), () => pinnedRow("Session A")), false);
  // The group header takes it to the end.
  await dragOnto(pinnedRow("Session A"), () => document.querySelector(".sidebar-pinned-sessions .sidebar-project-header"));
  await waitFor(() => assert.deepEqual(pinnedOrder(), ["Session W", "Session B", "Session A"]));

  assert.deepEqual(server.writes.map(({ id, pinBefore }) => [id, pinBefore]),
    [["s-w", "s-b"], ["s-a", null], ["s-a", "s-b"], ["s-w", "s-b"], ["s-a", null]]);
  assert.deepEqual(server.pins, ["s-w", "s-b", "s-a"], "the server stored the order shown");
});

test("while a session is dragged over a pinned row, a line on its top or bottom edge shows where it will go", async () => {
  servePins(["s-a", "s-b"]);
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify(["/work/proj"]));
  render(React.createElement(SessionSidebar, { selectedSessionId: null, onSelectSession: noop, addProjectOpen: false, setAddProjectOpen: noop, onOpenArchive: noop }));
  await waitFor(() => assert.deepEqual(pinnedOrder(), ["Session A", "Session B"]));
  const dataTransfer = sessionDataTransfer();
  const source = pinnedRow("Session A");
  fireEvent.dragStart(source, { dataTransfer });
  const target = layOutRow(pinnedRow("Session B"));
  dragAt("dragOver", target, dataTransfer, 105);
  await waitFor(() => assert.match(target.style.boxShadow, /inset 0 2px 0/));
  dragAt("dragOver", target, dataTransfer, 125);
  await waitFor(() => assert.match(target.style.boxShadow, /inset 0 -2px 0/));
  assert.equal(target.style.outline, "", "no frame around the whole row");
  fireEvent.dragLeave(target, { dataTransfer });
  await waitFor(() => assert.equal(target.style.boxShadow, ""));
  fireEvent.dragEnd(source, { dataTransfer });
});

test("Move up and Move down in a pinned row's menu reorder the Pinned group", async () => {
  const server = servePins(["s-a", "s-b"]);
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify(["/work/proj"]));
  render(React.createElement(SessionSidebar, { selectedSessionId: null, onSelectSession: noop, addProjectOpen: false, setAddProjectOpen: noop, onOpenArchive: noop }));
  await waitFor(() => assert.deepEqual(pinnedOrder(), ["Session A", "Session B"]));
  const user = userEvent.setup();

  // jsdom virtual pointer never leaves (0,0), so a re-render under the parked
  // pointer re-enters nothing: raise the row's hover state directly.
  await act(async () => { fireEvent.mouseOver(pinnedRow("Session A"), { relatedTarget: document.body }); });
  await user.click(within(pinnedRow("Session A")).getByRole("button", { name: "Project actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Move down" }));
  await waitFor(() => assert.deepEqual(pinnedOrder(), ["Session B", "Session A"]));
  // jsdom virtual pointer never leaves (0,0), so a re-render under the parked
  // pointer re-enters nothing: raise the row's hover state directly.
  await act(async () => { fireEvent.mouseOver(pinnedRow("Session A"), { relatedTarget: document.body }); });
  await user.click(within(pinnedRow("Session A")).getByRole("button", { name: "Project actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Move up" }));
  await waitFor(() => assert.deepEqual(pinnedOrder(), ["Session A", "Session B"]));
  // At the top, Move up does nothing.
  // jsdom virtual pointer never leaves (0,0), so a re-render under the parked
  // pointer re-enters nothing: raise the row's hover state directly.
  await act(async () => { fireEvent.mouseOver(pinnedRow("Session A"), { relatedTarget: document.body }); });
  await user.click(within(pinnedRow("Session A")).getByRole("button", { name: "Project actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Move up" }));
  assert.deepEqual(server.writes.map(({ id, pinBefore }) => [id, pinBefore]), [["s-a", null], ["s-a", "s-b"]]);

  // Workspace rows are ordered by time, so their menu has no Move items.
  const wRow = await workspaceRow("Session W");
  await act(async () => { fireEvent.mouseOver(wRow, { relatedTarget: document.body }); });
  await user.click(within(wRow).getByRole("button", { name: "Project actions" }));
  const pin = await screen.findByRole("menuitem", { name: withShortcut("Pin", "P") });
  assert.equal(screen.queryByRole("menuitem", { name: "Move up" }), null);
  // P is the menu's Pin shortcut, beside upstream's Archive/Rename/Copy/Delete keys.
  await waitFor(() => assert.equal(document.activeElement, pin));
  await user.keyboard("p");
  await waitFor(() => assert.deepEqual(pinnedOrder(), ["Session A", "Session B", "Session W"]));
  assert.deepEqual(server.writes.at(-1), { id: "s-w", pinned: true });
});
