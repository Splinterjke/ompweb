import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const { PinnedSessionsGroup } = await import("./SessionSidebar.tsx");

const noop = () => {};
const session = (id) => ({
  path: `/tmp/${id}.jsonl`,
  id,
  cwd: "/tmp/project",
  name: id,
  created: "2026-01-01T00:00:00.000Z",
  modified: "2026-01-01T00:00:00.000Z",
  messageCount: 1,
  firstMessage: id,
});

const renderPinnedRows = ({ running = [], awaiting = [], unread = [], hostNodes }) => renderToStaticMarkup(React.createElement(PinnedSessionsGroup, {
  sessions: [session("done"), session("idle")],
  collapsed: false,
  onToggleCollapsed: noop,
  selectedSessionId: null,
  runningSessionIds: new Set(running),
  awaitingInputIds: new Set(awaiting),
  unreadSessionIds: new Set(unread),
  exitedSessions: new Map(),
  relativeTimeNow: Date.parse("2026-01-02T00:00:00.000Z"),
  onSelectSession: noop,
  pinnedSessionIds: new Set(["done", "idle"]),
  onToggleSessionPin: noop,
  parentSessionIds: new Set(),
  hostNodes,
}));

test("pinned rows show the fork's unread marker on unread pins only", () => {
  // The fork renders the `useRunBadges` unread pair (`UnreadSessionIndicator`,
  // aria-label "New session activity"), not upstream's finished-and-not-opened
  // check; the marker must appear on exactly the unread row.
  const html = renderPinnedRows({ unread: ["done"] });
  assert.equal(html.match(/aria-label="New session activity"/g)?.length, 1, "only the unread pin carries the marker");
});

test("a pinned session waiting for input shows upstream's waiting mark", () => {
  const html = renderPinnedRows({ running: ["done"], awaiting: ["done"] });
  assert.equal(html.match(/aria-label="Waiting for your input"/g)?.length, 1, "only the waiting pin carries the mark");
});

test("with hosts named, each pinned row says where its session lives and an unreachable host dims its row", () => {
  const html = renderPinnedRows({ hostNodes: new Map([
    ["done", { label: "Build box", statusText: "offline", unavailableReason: "Build box is offline." }],
    ["idle", { label: "This machine", statusText: null, unavailableReason: null }],
  ]) });
  assert.ok(html.includes(">Build box · offline<"), "the offline host is named with its status");
  assert.ok(html.includes(">This machine<"));
  assert.equal(html.match(/On Build box/g)?.length, 2, "screen readers hear the host too (and the label's tooltip names it)");
  const describedBy = html.match(/aria-describedby="([^"]+)"/g) ?? [];
  assert.equal(describedBy.length, 1, "only the unreachable host's row carries a description");
  assert.ok(html.includes(">Build box is offline.<"));
  assert.equal(html.match(/opacity:0.55/g)?.length, 1, "only that row is dimmed");
  assert.ok(!renderPinnedRows({}).includes("This machine"), "a single-host list names no host");
});
