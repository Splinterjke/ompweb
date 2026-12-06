import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { readFile } from "node:fs/promises";
import React from "react";
const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react/pure.js");
import { renderToStaticMarkup } from "react-dom/server";

const messageViewSource = await readFile(new URL("./MessageView.tsx", import.meta.url), "utf8");
const { HeldMessageView, MessageView, SafeMarkdownBody, isInterruptedMessage, haveSameRelevantToolResults } = await import("./MessageView.tsx");
const { CodeBlock } = await import("./MermaidBlock.tsx");
const { AgentLinkContext } = await import("../lib/agent-links.ts");
const { buildSessionContext } = await import("../lib/session-reader.ts");
const { collectToolResults } = await import("../lib/passive-tool-context.ts");
const { planTurnSegments } = await import("../lib/chat-segments.ts");
afterEach(cleanup);

test("held messages name every delivery leg and only offer Delete before dispatch", () => {
  const base = { id: "held", mode: "prompt", message: "Keep this safe.", createdAt: Date.now(), local: false };
  for (const [state, label, actions, spinner] of [
    ["sending", "Sending…", false, true],
    ["waiting_host", "Waiting for Build box", true, false],
    ["delivering", "Delivering…", false, true],
    ["failed", "Not sent", true, false],
  ]) {
    const html = renderToStaticMarkup(React.createElement(HeldMessageView, { held: { ...base, state }, hostLabel: "Build box", onDelete() {} }));
    assert.ok(html.includes(label), state);
    assert.equal(html.includes("Delete this held message"), actions, state);
    assert.equal(html.includes("<select"), false, state);
    assert.equal(html.includes("activity-row-spinner"), spinner, state);
  }
});

test("only a failed held message offers Retry, and one that may have reached omp asks first", async () => {
  const base = { id: "held", mode: "prompt", message: "Again.", createdAt: Date.now(), local: false };
  for (const state of ["sending", "waiting_host", "held", "delivering"]) {
    assert.equal(renderToStaticMarkup(React.createElement(HeldMessageView, { held: { ...base, state }, onRetry() {} })).includes("Retry sending this message"), false, state);
  }
  const retried = [];
  const plain = render(React.createElement(HeldMessageView, { held: { ...base, state: "failed" }, onRetry: (id) => retried.push(id) }));
  await act(async () => { fireEvent.click(plain.getByRole("button", { name: "Retry sending this message" })); });
  assert.deepEqual(retried, ["held"]);
  assert.equal(plain.queryByRole("dialog"), null);
  plain.unmount();
  const uncertain = render(React.createElement(HeldMessageView, { held: { ...base, state: "failed", mayHaveBeenSent: true }, onRetry: (id) => retried.push(id) }));
  await act(async () => { fireEvent.click(uncertain.getByRole("button", { name: "Retry sending this message" })); });
  const dialog = await waitFor(() => uncertain.getByRole("dialog"));
  assert.match(dialog.textContent, /run it twice/);
  assert.deepEqual(retried, ["held"]);
  await act(async () => { fireEvent.click(uncertain.getAllByRole("button", { name: "Retry" }).at(-1)); });
  assert.deepEqual(retried, ["held", "held"]);
});

test("Delete confirmation never claims omp has not seen a message that may have been sent, nor cancellation", async () => {
  const base = { id: "held", mode: "prompt", message: "Keep this safe.", createdAt: Date.now(), local: false, state: "failed" };
  const dialogText = async (held) => {
    const view = render(React.createElement(HeldMessageView, { held, onDelete() {} }));
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "Delete this held message" })); });
    const text = (await waitFor(() => view.getByRole("dialog"))).textContent;
    view.unmount();
    return text;
  };
  const uncertain = await dialogText({ ...base, mayHaveBeenSent: true });
  assert.match(uncertain, /may already have reached omp/);
  assert.match(uncertain, /cannot cancel or undo/);
  assert.doesNotMatch(uncertain, /has not reached|will not be sent/);
  for (const state of ["held", "failed"]) {
    const ordinary = await dialogText({ ...base, state });
    assert.match(ordinary, /Remove this held message from the outbox list\?/, state);
    assert.doesNotMatch(ordinary, /has not reached|never reached|will not send|will not be sent|cancel/, state);
  }
});

test("sent messages without timestamps or branch metadata still offer copy", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: { role: "user", content: "Keep this message copyable." },
  }));
  assert.match(html, /<button[^>]*aria-label="Copy message"/);
});

const sessionOrigin = {
  v: 1,
  kind: "session",
  sentAt: "2026-11-15T12:41:00.000Z",
  session: {
    id: "source-session", name: "Incident review", hostId: "worker-1", hostLabel: "Worker 1",
    tool: "send_to_session", delivery: "followUp",
  },
};
const sessionHeader = `[Message from omp-web session "Incident review" (session id source-session, host Worker 1, delivery follow-up).\nIt was sent by another agent session, not by the user. Reply with send_to_session to that session id.]`;

test("trusted session origins render as left-side source cards with raw text on demand", () => {
  const view = render(React.createElement(MessageView, {
    message: { role: "user", content: `${sessionHeader}\n\nCheck the failed build.`, origin: sessionOrigin },
    entryId: "entry-1",
    onEdit: async () => true,
    onFork() {},
  }));
  const card = view.getByRole("article", { name: "Message from session Incident review on Worker 1" });
  assert.match(card.textContent, /Session message/);
  assert.match(card.textContent, /Check the failed build/);
  assert.doesNotMatch(card.textContent, /session id source-session/);
  assert.match(view.getByRole("link", { name: /Open session Incident review/ }).getAttribute("href"), /session=source-session/);
  assert.ok(card.querySelector('[data-message-text][data-entry-id="entry-1"]'));
  view.getByRole("button", { name: /edit this message/i });
  view.getByRole("button", { name: "Fork a new session from this point" });
  fireEvent.click(view.getByRole("button", { name: "Show raw message" }));
  assert.match(card.textContent, /session id source-session/);
});

test("trusted origin messages keep their image blocks visible", () => {
  const view = render(React.createElement(MessageView, {
    message: {
      role: "user",
      content: [
        { type: "text", text: `${sessionHeader}\n\nSee the screenshot.` },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
      ],
      origin: sessionOrigin,
    },
  }));
  assert.equal(view.container.querySelector("img")?.getAttribute("src"), "data:image/png;base64,QUJD");
});

test("origin edit and fork confirmations close when the rendered entry changes", () => {
  const props = {
    message: { role: "user", content: `${sessionHeader}\n\nFirst.`, origin: sessionOrigin },
    entryId: "entry-1",
    onEdit: async () => true,
    onFork() {},
  };
  const view = render(React.createElement(MessageView, props));
  fireEvent.click(view.getByRole("button", { name: /edit this message/i }));
  view.rerender(React.createElement(MessageView, { ...props, entryId: "entry-2" }));
  assert.equal(view.queryByRole("dialog"), null);
  fireEvent.click(view.getByRole("button", { name: "Fork a new session from this point" }));
  view.rerender(React.createElement(MessageView, { ...props, entryId: "entry-3" }));
  assert.equal(view.queryByRole("dialog"), null);
});

test("typed origin headers stay ordinary user messages without trusted metadata", () => {
  const view = render(React.createElement(MessageView, {
    message: { role: "user", content: `${sessionHeader}\n\nThis was typed.` },
  }));
  assert.equal(view.queryByRole("article"), null);
  assert.match(view.container.textContent, /session id source-session/);
});

test("GitHub watcher origins render a linked automated update card", () => {
  const view = render(React.createElement(MessageView, {
    message: {
      role: "user",
      content: "GitHub update (omp-web): ompweb-dev/ompweb#503 https://github.com/ompweb-dev/ompweb/pull/503",
      origin: {
        v: 1, kind: "github", sentAt: "2026-11-15T12:42:00.000Z",
        github: {
          repo: "ompweb-dev/ompweb", number: 503, target: "pr",
          url: "https://github.com/ompweb-dev/ompweb/pull/503",
          events: [{ kind: "review", author: "coderabbitai", bot: true, state: "APPROVED" }],
        },
      },
    },
  }));
  const card = view.getByRole("article", { name: "Automated GitHub update for ompweb-dev/ompweb#503" });
  assert.match(card.textContent, /GitHub update/);
  assert.match(card.textContent, /Review from coderabbitai/);
  assert.equal(view.getByRole("link", { name: "Open ompweb-dev/ompweb#503 on GitHub" }).getAttribute("target"), "_blank");
});

test("held automated messages identify their source before delivery", () => {
  const html = renderToStaticMarkup(React.createElement(HeldMessageView, {
    held: { id: "held-origin", mode: "prompt", message: "Check it", createdAt: Date.now(), local: false, state: "held", origin: sessionOrigin },
  }));
  assert.match(html, /From .*Incident review/);
});

test("cross-session tool rows link the named target and show every delivery state", () => {
  const targetSession = { id: "target-uuid", name: "Deploy", hostId: "worker", hostLabel: "Worker 1", cwd: "/srv/app" };
  const cases = [
    ["Accepted", { accepted: true, targetSessionId: "target-uuid", targetSessionName: "Deploy", targetSession, delivery: "followUp", waited: false }],
    ["Response received", { accepted: true, targetSessionId: "target-uuid", targetSessionName: "Deploy", targetSession, delivery: "followUp", waited: true, responseText: "Done" }],
    ["Declined", { accepted: false, declined: true, targetSessionId: "target-uuid", targetSessionName: "Deploy", targetSession, delivery: "followUp", waited: false }],
  ];
  for (const [state, payload] of cases) {
    const result = { role: "toolResult", toolCallId: "send-1", content: [{ type: "text", text: JSON.stringify(payload) }] };
    const view = render(React.createElement(MessageView, {
      message: {
        role: "assistant", model: "m", provider: "p",
        content: [{ type: "toolCall", toolCallId: "send-1", toolName: "send_to_session", input: { sessionId: "target-uuid", message: "Run checks", delivery: "followUp" } }],
      },
      toolResults: new Map([["send-1", result]]),
    }));
    assert.match(view.container.textContent, new RegExp(state));
    assert.match(view.getByRole("link", { name: "Open session Deploy on Worker 1" }).getAttribute("href"), /session=target-uuid/);
    view.unmount();
  }
  const failed = render(React.createElement(MessageView, {
    message: {
      role: "assistant", model: "m", provider: "p",
      content: [{ type: "toolCall", toolCallId: "send-1", toolName: "send_to_session", input: { sessionId: "target-uuid", message: "Run checks" } }],
    },
    toolResults: new Map([["send-1", { role: "toolResult", toolCallId: "send-1", isError: true, content: [{ type: "text", text: "boom" }] }]]),
  }));
  assert.match(failed.container.textContent, /Failed/);
  failed.unmount();
});

test("a pending cross-session tool row resolves and links its current target name", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => String(input).startsWith("/api/hosts")
    ? Response.json({ hosts: [{ id: "worker", label: "Worker 1" }] })
    : Response.json({ sessions: [{ id: "target-uuid", name: "Deploy", hostId: "worker", cwd: "/srv/app", created: "2026-11-15T12:41:00.000Z" }] });
  try {
    const view = render(React.createElement(MessageView, {
      message: {
        role: "assistant", model: "m", provider: "p",
        content: [{ type: "toolCall", toolCallId: "send-1", toolName: "send_to_session", input: { sessionId: "target-uuid", message: "Run checks" } }],
      },
    }));
    assert.match(view.container.textContent, /Sending/);
    await waitFor(() => view.getByRole("link", { name: "Open session Deploy on Worker 1" }));
    view.unmount();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// Plain Copy needs the browser's layout-aware innerText (not implemented by
// jsdom). Verify code gutters, math, tables, images and spacing in Chromium;
// do not substitute textContent and claim equivalent coverage here.
test("message Markdown copy preserves source, excludes activity, and confirms success in Strict Mode", async (t) => {
  let clipboard = "";
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text) => { clipboard = text; } },
  });
  t.after(() => {
    delete navigator.clipboard;
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete window.matchMedia;
  });
  const source = "# Heading\n\n**Bold** and [link](https://example.com)\n\n```js\n  code();\n```";
  const messages = [
    { role: "user", content: source },
    { role: "assistant", content: [
      { type: "text", text: source },
      { type: "thinking", thinking: "Do not copy thinking" },
      { type: "toolCall", toolCallId: "copy-tool", toolName: "read", input: { path: "not copied" } },
      { type: "text", text: "## Conclusion\n\nDone." },
    ] },
  ];
  for (const message of messages) {
    const view = render(React.createElement(React.StrictMode, null, React.createElement(MessageView, { message })));
    const button = view.getByRole("button", { name: "Copy as Markdown" });
    await act(async () => { fireEvent.click(button); });
    assert.equal(clipboard, message.role === "user" ? source : `${source}\n\n## Conclusion\n\nDone.`);
    // The click handler's copy chain (clipboard write -> setCopied) resolves on a
    // microtask that can land AFTER act's flush under load, leaving the "Copied"
    // label uncommitted when this line reads the DOM. waitFor lets React commit
    // instead of racing the scheduler (flaked under parallel suite load).
    await waitFor(() => assert.equal(button.textContent, "Copied"));
    view.unmount();
  }
});

test("plain Copy keeps full oversized message source instead of the reveal control", async (t) => {
  let clipboard = "";
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text) => { clipboard = text; } },
  });
  t.after(() => { delete navigator.clipboard; });
  const source = "# Keep the full raw source\n\n".repeat(5000);
  for (const message of [
    { role: "user", content: source },
    { role: "assistant", content: [
      { type: "thinking", thinking: "Do not copy thinking" },
      { type: "text", text: source },
    ] },
  ]) {
    const view = render(React.createElement(MessageView, { message }));
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "Copy message" })); });
    assert.equal(clipboard, source);
    view.unmount();
  }
});

test("expanded oversized user message can be collapsed again", (t) => {
  // Layout stub: capped bubbles overflow; an uncapped bubble fits its content.
  const observers = [];
  const originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe() {}
    disconnect() {}
  };
  const proto = window.HTMLElement.prototype;
  const scrollHeight = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
  const clientHeight = Object.getOwnPropertyDescriptor(proto, "clientHeight");
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get() { return 1000; } });
  Object.defineProperty(proto, "clientHeight", {
    configurable: true,
    get() { return this.style.maxHeight === "none" ? 1000 : 300; },
  });
  t.after(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    for (const [name, descriptor] of [["scrollHeight", scrollHeight], ["clientHeight", clientHeight]]) {
      if (descriptor) Object.defineProperty(proto, name, descriptor);
      else delete proto[name];
    }
  });

  const view = render(React.createElement(MessageView, { message: { role: "user", content: "long\n\n".repeat(200) } }));
  const resize = () => act(() => { for (const observer of observers) observer.callback([]); });
  fireEvent.click(view.getByRole("button", { name: "Show full input" }));
  resize();
  const toggle = view.getByRole("button", { name: "Collapse input" });
  toggle.focus();
  fireEvent.click(toggle);
  // Before re-measuring, the same toggle must stay mounted and focused.
  assert.equal(document.activeElement, toggle);
  resize();
  assert.equal(view.getByRole("button", { name: "Show full input" }), toggle);
  assert.equal(document.activeElement, toggle);
});

test("expanded tool inputs follow streaming arguments without toggling output", () => {
  const code = "print('first')\nprint('complete')";
  const editInput = { path: "/tmp/example.ts", patch: "-old\n+new", options: { dryRun: false } };
  const toolResults = new Map([["edit-call", {
    role: "toolResult", toolCallId: "edit-call", content: [{ type: "text", text: "Edit complete" }],
  }]]);
  const props = (input) => ({
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    toolResults,
    message: {
      role: "assistant", model: "test", provider: "test",
      content: [
        { type: "toolCall", toolCallId: "eval-call", toolName: "eval", input: { language: "py", code: input } },
        { type: "toolCall", toolCallId: "edit-call", toolName: "edit", input: editInput },
      ],
    },
  });
  const { container, rerender } = render(React.createElement(MessageView, props("print('first')")));
  // With collapse off, each tool call is its own already-open row.
  const rowTriggers = () => [...container.querySelectorAll("button.activity-row-trigger")];
  assert.equal(rowTriggers().length, 2);
  const toggles = (label) => [...container.querySelectorAll("button.tool-call-input-toggle")]
    .filter((button) => (button.textContent ?? "").includes(label));
  const inputPanels = () => [...container.querySelectorAll("div.tool-call-input")];
  const pres = (panel) => [...panel.querySelectorAll("pre")];
  assert.equal(toggles("Show full input").length, 2);
  assert.ok(inputPanels().every((panel) => panel.hidden));
  for (const toggle of toggles("Show full input")) fireEvent.click(toggle);
  assert.equal(pres(inputPanels()[0])[1].textContent, "print('first')");
  assert.equal(pres(inputPanels()[1])[1].textContent, editInput.patch);
  assert.deepEqual(JSON.parse(pres(inputPanels()[1])[2].textContent ?? ""), editInput.options);
  rerender(React.createElement(MessageView, props(code)));
  assert.equal(pres(inputPanels()[0])[1].textContent, code);
  const output = () => [...container.querySelectorAll('pre[data-tool-output="true"]')].map((node) => node.textContent);
  assert.deepEqual(output(), ["Edit complete"]);
  for (const toggle of toggles("Collapse input")) fireEvent.click(toggle);
  assert.ok(inputPanels().every((panel) => panel.hidden));
  assert.deepEqual(output(), ["Edit complete"]);
});

test("large message content avoids the markdown pipeline until requested", () => {
  const largeMessage = "x".repeat(100_001);
  const html = renderToStaticMarkup(React.createElement(SafeMarkdownBody, null, largeMessage));

  assert.match(html, /Large message \(100 KB\)/);
  assert.doesNotMatch(html, /markdown-body/);
});

test("streaming code blocks avoid syntax-highlighter line markup", () => {
  const html = renderToStaticMarkup(React.createElement(CodeBlock, {
    code: "const value = 1;",
    lang: "ts",
    isStreaming: true,
  }));

  assert.match(html, /const value = 1;/);
  assert.doesNotMatch(html, /linenumber/);
});

test("MCP mount notices stay out of the transcript", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "xdev-mount-notice",
      content: "The xd:// device inventory changed.",
      display: false,
    },
  }));

  assert.equal(html, "");
});

test("streaming tool calls start collapsed when the interface preference is enabled", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: true,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "foo.ts" } }],
    },
  }));

  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /<pre/);
});

test("expanded tool calls show the compact command header", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "foo.ts" } }],
    },
  }));

  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /tool-call-details/);
  assert.match(html, /\$<\/span><code>read foo\.ts<\/code>/);
});

// "Keep tool calls collapsed" off means nothing stays folded: a finished row
// is as open as the running one (it used to expand only while it executed).
test("a finished tool call expands as well when the preference keeps nothing collapsed", () => {
  const message = {
    role: "assistant",
    content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "foo.ts" } }],
  };
  const toolResults = new Map([[
    "call-1",
    { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "the file" }] },
  ]]);

  const open = renderToStaticMarkup(React.createElement(MessageView, {
    message, toolResults, toolCallsDefaultCollapsed: false,
  }));
  assert.match(open, /aria-expanded="true"/, "the committed row stays open");
  assert.match(open, /the file/, "and its result is in the markup, not a collapsed header");

  const closed = renderToStaticMarkup(React.createElement(MessageView, {
    message, toolResults, toolCallsDefaultCollapsed: true,
  }));
  assert.match(closed, /aria-expanded="false"/, "the preference on keeps finished rows folded");
});

// "Show full tool input" (off by default) decides whether the row's arguments
// are rendered at rest, instead of asking for a "Show full input" press.
test("the full-input preference renders the arguments without a press", () => {
  const message = {
    role: "assistant",
    content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "foo.ts" } }],
  };

  const expanded = renderToStaticMarkup(React.createElement(MessageView, {
    message, toolCallsDefaultCollapsed: false, toolInputExpanded: true,
  }));
  assert.match(expanded, /<dt>path<\/dt><dd><pre>foo\.ts<\/pre><\/dd>/);
  assert.match(expanded, /Collapse input/);

  const folded = renderToStaticMarkup(React.createElement(MessageView, {
    message, toolCallsDefaultCollapsed: false,
  }));
  assert.doesNotMatch(folded, /<dt>path<\/dt>/, "off by default: the arguments wait for the press");
  assert.match(folded, /Show full input/);
});

test("tool-row file links keep Windows drive paths and colon filenames intact", () => {
  const cases = [
    // Drive-letter colon is not a line suffix: splitting on ":" opened "C".
    ["C:\\Users\\me\\proj\\src\\file.ts", "C:\\Users\\me\\proj\\src\\file.ts"],
    ["C:/Users/me/proj/src/file.ts:42", "C:/Users/me/proj/src/file.ts"],
    ["C:/Users/me/proj/src/file.ts:42-50", "C:/Users/me/proj/src/file.ts"],
    ["src/my:file.txt", "src/my:file.txt"],
    // A :start-end range used to reach onOpenFile verbatim and open a
    // "Not found" tab named `file.rs:290-300` (#584).
    ["crates/audigma-configurator/tests/live.rs:290-300", "crates/audigma-configurator/tests/live.rs"],
    ["src/foo.ts:10:5", "src/foo.ts"],
  ];
  for (const [path, expected] of cases) {
    const openedFiles = [];
    const { container } = render(React.createElement(MessageView, {
      onOpenFile(file) { openedFiles.push(file); },
      message: {
        role: "assistant",
        content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path } }],
      },
    }));
    // File links render as a clickable span (role="button"), unlike web URLs.
    fireEvent.click(container.querySelector(".activity-file-link"));
    assert.deepEqual(openedFiles, [expected], path);
    cleanup();
  }
});

test("write and edit rows open the literal path without stripping a range suffix", () => {
  // A write/edit path is the file the tool wrote, not a read selector: a
  // colon filename such as `report:2024-01` must reach onOpenFile unchanged.
  for (const toolName of ["write", "edit"]) {
    const openedFiles = [];
    const { container } = render(React.createElement(MessageView, {
      onOpenFile(file) { openedFiles.push(file); },
      message: {
        role: "assistant",
        content: [{ type: "toolCall", toolCallId: "call-1", toolName, input: { path: "src/report:2024-01" } }],
      },
    }));
    fireEvent.click(container.querySelector(".activity-file-link"));
    assert.deepEqual(openedFiles, ["src/report:2024-01"], toolName);
    cleanup();
  }
});

test("expanded read output uses compact terminal text without line gutters", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "foo.ts" } }],
    },
    toolResults: new Map([[
      "call-1",
      { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "1: const value = 1;\\n2: return value;" }] },
    ]]),
  }));

  assert.match(html, /data-tool-output="true"/);
  assert.match(html, /const value = 1;/);
  assert.doesNotMatch(html, /1: const value/);
});

test("tool operations render as compact timeline rows", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      timestamp: 1000,
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "bash", input: { command: "npm test" } }],
    },
    toolResults: new Map([[
      "call-1",
      { role: "toolResult", toolCallId: "call-1", content: [], timestamp: 3000 },
    ]]),
  }));

  assert.match(html, /data-activity-operation="true"/);
  assert.match(html, /activity-row-indicator/);
  assert.match(html, /activity-row-duration/);
  assert.doesNotMatch(html, /border-radius:7px/);
});

test("parallel tool calls each render as their own row, never a merged group", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    toolCallsDefaultCollapsed: true,
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "a.ts" } },
        { type: "toolCall", toolCallId: "call-2", toolName: "read", input: { path: "b.ts" } },
        { type: "toolCall", toolCallId: "call-3", toolName: "grep", input: { pattern: "test" } },
      ],
    },
  }));

  assert.equal(html.match(/class="activity-row-trigger"/g)?.length, 3);
  for (const target of ["a.ts", "b.ts", "test"]) assert.match(html, new RegExp(target));
});

test("ask tool calls show the question text, not [object Object]", () => {
  // Malformed (header present, question missing) — falls back to the header.
  const malformed = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{
        type: "toolCall",
        toolCallId: "call-ask",
        toolName: "ask",
        input: {
          questions: [
            { header: "Resume engine", id: "resume-engine", options: [{ description: "a" }] },
            { header: "Prompt", id: "prompt", options: [{ description: "b" }] },
          ],
        },
      }],
    },
  }));
  assert.doesNotMatch(malformed, /\[object Object\]/);
  assert.match(malformed, /Resume engine/);
  assert.match(malformed, /Prompt/);

  // Valid (question present) — shows the question text.
  const valid = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{
        type: "toolCall",
        toolCallId: "call-ask",
        toolName: "ask",
        input: {
          questions: [
            { id: "q1", question: "Which resume engine should I use?", options: [] },
          ],
        },
      }],
    },
  }));
  assert.doesNotMatch(valid, /\[object Object\]/);
  assert.match(valid, /Which resume engine should I use\?/);
});

test("committed assistant messages offer copy actions before the fork button", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      timestamp: 1000,
      content: [{ type: "text", text: "Hello world" }],
    },
    forkEntryId: "entry-user",
    onFork: () => {},
  }));

  // Text blocks are wrapped for extraction; copy actions render next to the
  // fork button, ordered before it.
  assert.match(html, /data-message-text/);
  assert.match(html, /message-copy-actions/);
  assert.match(html, /Fork/);
  assert.ok(
    html.indexOf("message-copy-actions") < html.indexOf("Fork"),
    "copy actions must appear before the Fork button"
  );
});

test("streaming assistant messages do not show copy actions", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      timestamp: 1000,
      content: [{ type: "text", text: "Hello world" }],
    },
    isStreaming: true,
  }));

  assert.doesNotMatch(html, /message-copy-actions/);
});
test("copy actions anchor under the reply even when a stray text block follows a tool call", () => {
  // Mirrors a real committed entry: reply text, a tool call, then a
  // whitespace-only text block (omp commits a stray "\n" between tool calls)
  // followed by a second tool call. The stray block must not claim the
  // action-row anchor — the buttons belong under the reply text, above the
  // tool calls.
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      timestamp: 1000,
      content: [
        { type: "text", text: "The edit hit wrong lines — rewriting the file cleanly." },
        { type: "toolCall", toolCallId: "call-1", toolName: "write", input: { path: "a.test.mjs", content: "x" } },
        { type: "text", text: "\n" },
        { type: "toolCall", toolCallId: "call-2", toolName: "edit", input: { i: "update test", input: "edit body" } },
      ],
    },
  }));

  assert.match(html, /message-copy-actions/);
  assert.ok(
    html.indexOf("message-copy-actions") < html.indexOf('data-activity-operation="true"'),
    "copy actions must render directly under the reply text, before the tool calls"
  );
});
test("irc:incoming custom messages title with the sender name", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "irc:incoming",
      content: "<irc>\nIncoming IRC message from agent `AuditUiComponents`:\n\nPlease review the current tree.\nThanks.",
      display: true,
    },
  }));
  assert.match(html, /AuditUiComponents/);
  assert.doesNotMatch(html, /irc:incoming/);
  assert.match(html, /Please review the current tree/);
  assert.doesNotMatch(html, /Incoming IRC message from agent/);
});

test("advisor custom messages use the localized advisor label", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: { role: "custom", customType: "advisor", content: "Consider handling the edge case.", display: true },
  }));
  assert.match(html, /Advisor/);
  assert.match(html, /Consider handling the edge case/);
  assert.doesNotMatch(html, /customType/);
});

test("a deferred thinking block rendered from a block subset loads its source block", async (t) => {
  const requested = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    return new Response(JSON.stringify({ thinking: "loaded" }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const view = render(React.createElement(MessageView, {
    message: { role: "assistant", provider: "t", model: "m", content: [{ type: "thinking", thinking: "", deferred: true }] },
    sessionId: "s1",
    entryId: "e1",
    sourceBlockIndices: [2],
  }));
  await act(async () => { fireEvent.click(view.container.querySelector(".activity-row-trigger")); });
  assert.equal(requested.length, 1);
  assert.match(requested[0], /\/entries\/e1\/thinking\?blockIndex=2$/);
});

test("the model label hides on activity-only rows but stays on a row that also carries reply text", () => {
  const html = (content) => renderToStaticMarkup(React.createElement(MessageView, {
    message: { role: "assistant", provider: "t", model: "label-model", content },
    modelNames: { "t:label-model": "Label Model" },
  }));
  const labelShown = (markup) => /display:flex[^>]*><span>Label Model<\/span>/.test(markup);
  assert.equal(labelShown(html([{ type: "thinking", thinking: "plan" }])), false);
  // Unfolded thinking rides in the reply's segment; the reply keeps its attribution.
  assert.equal(labelShown(html([{ type: "thinking", thinking: "plan" }, { type: "text", text: "Answer" }])), true);
  assert.equal(labelShown(html([{ type: "text", text: "Answer" }])), true);
});

test("a running tool call shows a spinner instead of the no-result marker", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "bash", input: { command: "long-job" } }],
    },
    toolResults: new Map([[
      "call-1",
      { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [], partial: true },
    ]]),
  }));

  assert.match(html, /activity-row-spinner/);
  assert.doesNotMatch(html, /lucide-check/);
  assert.doesNotMatch(html, /lucide-circle-slash/);
});

test("a running tool with no output yet says so instead of reporting no output", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "bash", input: { command: "long-job" } }],
    },
    toolResults: new Map([[
      "call-1",
      { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [], partial: true },
    ]]),
  }));

  assert.match(html, /data-tool-running="true"/);
  assert.doesNotMatch(html, /no output/i);
});

test("a running tool streams its output before the result is committed", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "bash", input: { command: "long-job" } }],
    },
    toolResults: new Map([[
      "call-1",
      { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "line-1\nline-2" }], partial: true },
    ]]),
  }));

  assert.match(html, /data-tool-output="true"/);
  assert.match(html, /line-1/);
  assert.match(html, /line-2/);
  assert.doesNotMatch(html, /data-tool-running="true"/);
});

test("a committed tool result replaces the running affordances", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "bash", input: { command: "long-job" } }],
    },
    toolResults: new Map([[
      "call-1",
      { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "done" }], timestamp: 3000 },
    ]]),
  }));

  assert.doesNotMatch(html, /activity-row-spinner/);
  assert.doesNotMatch(html, /data-tool-running="true"/);
  assert.match(html, /lucide-check/);
});


test("skill-file reads stay collapsed even when tool calls default expanded", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: ".agents/skills/60fps-animation/SKILL.md" } },
        { type: "toolCall", toolCallId: "call-2", toolName: "read", input: { path: "src/plain.ts" } },
      ],
    },
  }));

  // 两个 toolCall 块：第一个 aria-expanded=false（skill 强制收起），
  // 第二个 =true（全局展开设置对普通文件生效）。仅统计主折叠触发器
  // （activity-row-trigger），排除工具输入展开按钮（tool-call-input-toggle）。
  const expandedFlags = [...html.matchAll(/<button[^>]*aria-expanded="(true|false)"[^>]*>/g)]
    .map((m) => m[0])
    .filter((tag) => !tag.includes("tool-call-input-toggle"))
    .map((tag) => /aria-expanded="(true|false)"/.exec(tag)[1]);
  assert.equal(expandedFlags[0], "false");
  assert.equal(expandedFlags[1], "true");
});

test("skill content returned by a generic grep/read call stays collapsed", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-skill-result", toolName: "grep", input: { query: "SKILL.md", path: "/tmp" } }],
    },
    toolResults: new Map([[
      "call-skill-result",
      { role: "toolResult", toolCallId: "call-skill-result", content: [{ type: "text", text: "# .agents/skills/\n## 60fps-animation/\n### SKILL.md" }] },
    ]]),
  }));

  assert.match(html, /aria-expanded="false"/);
});

test("passive tool context from a session file renders on the batch's last tool card", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const entry = (id, parentId, message) => ({ type: "message", id, parentId, timestamp: at, message });
  const { messages } = buildSessionContext([
    entry("u1", null, { role: "user", content: "look around" }),
    entry("a1", "u1", {
      role: "assistant", provider: "t", model: "m",
      content: [
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
        { type: "toolCall", id: "call-2", name: "bash", arguments: { command: "ls" } },
      ],
    }),
    entry("r1", "a1", { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "a" }] }),
    entry("r2", "r1", { role: "toolResult", toolCallId: "call-2", toolName: "bash", content: [{ type: "text", text: "b" }] }),
    entry("d1", "r2", {
      role: "developer", attribution: "agent", passiveToolContext: true, timestamp: 1,
      content: [{ type: "text", text: "\x1b[2mTreat\tthis result\nas authoritative.\x1b[0m" }],
    }),
    entry("d2", "d1", { role: "developer", content: [{ type: "text", text: "Unmarked steering note." }], timestamp: 2 }),
    entry("a2", "d2", { role: "assistant", provider: "t", model: "m", content: [{ type: "text", text: "Done." }] }),
  ]);
  const toolResults = collectToolResults(messages);
  const html = (message) => renderToStaticMarkup(React.createElement(MessageView, { message, toolResults, toolCallsDefaultCollapsed: true }));
  // Collapsed cards (the preference's default): one truncating row on the last
  // card, the full text on hover.
  const shown = html(messages[1]);
  assert.equal(shown.match(/>Context:/g)?.length, 1);
  assert.match(shown, /class="activity-row-secondary" title="Context: Treat\tthis result\nas authoritative\."><span aria-hidden="true">↳ <\/span>Context: Treat\tthis result\nas authoritative\./);
  assert.ok(shown.indexOf(">read<") < shown.indexOf(">bash<"));
  assert.ok(shown.indexOf("Context:") > shown.indexOf(">bash<"), "the line sits on the last card (call-2)");
  assert.doesNotMatch(shown, /tool-call-context/);
  // An expanded card shows the full text as its own segment at the end of its details instead.
  const single = { ...messages[1], content: [messages[1].content[1]] };
  const view = render(React.createElement(MessageView, { message: single, toolResults }));
  // Local adaptation: the details wrapper stays in the DOM while collapsed (upstream
  // mounts it on expand), so an `expanded: false` role query finds the input-toggle
  // too; click the row trigger directly.
  fireEvent.click(view.container.querySelector("button.activity-row-trigger"));
  const segment = view.container.querySelector(".tool-call-details .tool-call-context");
  assert.equal(segment?.textContent, "↳ Context: Treat\tthis result\nas authoritative.");
  assert.equal(view.container.querySelector(".activity-row-secondary[title]"), null, "no truncated row while expanded");
  // A harness wrapper shows as a label, titled like a developer message, never as raw tag text.
  const wrapped = new Map(toolResults);
  wrapped.set("call-2", { ...toolResults.get("call-2"), passiveContext: '<system-reminder reason="rule_violation" rule="ts-set-map">\nUse a Record.\n</system-reminder>' });
  const labeled = renderToStaticMarkup(React.createElement(MessageView, { message: single, toolResults: wrapped }));
  assert.match(labeled, /↳ <\/span>Context \(system-reminder · reason=rule_violation · rule=ts-set-map\): Use a Record\.<\/div>/);
  assert.doesNotMatch(labeled, /&lt;/);
  // The length cap can cut the closing tag; the opening tag still never leaks, and empty values drop out.
  wrapped.set("call-2", { ...toolResults.get("call-2"), passiveContext: '<system-reminder reason="" rule="ts-set-map">\nUse a Rec' });
  const cut = renderToStaticMarkup(React.createElement(MessageView, { message: single, toolResults: wrapped }));
  assert.match(cut, /↳ <\/span>Context \(system-reminder · rule=ts-set-map\): Use a Rec<\/div>/);
  assert.doesNotMatch(cut, /&lt;|reason=/);
  // Expanded, the wrapper becomes a nested card: its title as the header, the body below.
  wrapped.set("call-2", { ...toolResults.get("call-2"), passiveContext: '<system-reminder source="graphify">\nMANDATORY: run `graphify query`.\n</system-reminder>' });
  const card = render(React.createElement(MessageView, { message: single, toolResults: wrapped }));
  // Local adaptation: the details wrapper stays in the DOM while collapsed, so click the row trigger directly.
  fireEvent.click(card.container.querySelector("button.activity-row-trigger"));
  const nested = card.container.querySelector(".tool-call-details .tool-call-context-card");
  assert.equal(nested?.querySelector(".tool-call-context-title")?.textContent, "↳ system-reminder · source=graphify");
  assert.equal(nested?.querySelector(".tool-call-context-body")?.textContent, "MANDATORY: run `graphify query`.");
  // The marked message is no row of its own; the unmarked one still is.
  assert.equal(messages[4].customType, "passive-tool-context");
  assert.equal(html(messages[4]), "");
  assert.equal(messages[5].customType, "developer");
  assert.equal(messages[5].display, true);
  assert.match(html(messages[5]), /Unmarked steering note\./);
  assert.deepEqual(
    planTurnSegments(messages, 0, messages.length).map((segment) => segment.kind === "text" ? "text" : segment.pieces.map((piece) => piece.index)),
    [[1, 5], "text"],
  );
});

test("deferred thinking rows prefetch their body instead of relying on click-time fetch", () => {
  // The behavior is intentionally implemented as a mount prefetch so the
  // collapsed row never has to expose an empty shell after a user opens it.
  assert.match(messageViewSource, /Prefetch once when the row mounts/);
});

test("streaming thinking auto-expands only while it is the latest block", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "first attempt reasoning" },
        { type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "a.ts" } },
        { type: "thinking", thinking: "second attempt reasoning" },
      ],
    },
  }));

  // 仅统计主折叠触发器（activity-row-trigger），排除工具输入展开按钮
  // （tool-call-input-toggle）——后者默认收起，会多出一个 false。
  const expandedFlags = [...html.matchAll(/<button[^>]*aria-expanded="(true|false)"[^>]*>/g)]
    .map((m) => m[0])
    .filter((tag) => !tag.includes("tool-call-input-toggle"))
    .map((tag) => /aria-expanded="(true|false)"/.exec(tag)[1]);
  // 第一段思考（已过时）收起；toolCall 收起；最新一段思考展开。
  assert.equal(expandedFlags[0], "false");
  assert.equal(expandedFlags[2], "true");
});

test("committed thinking blocks default collapsed", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      content: [{ type: "thinking", thinking: "finished reasoning" }],
    },
  }));

  assert.match(html, /aria-expanded="false"/);
});

test("the model label hides on activity-only rows but stays on a row that also carries reply text", () => {
  const html = (content) => renderToStaticMarkup(React.createElement(MessageView, {
    message: { role: "assistant", provider: "t", model: "label-model", content },
    modelNames: { "t:label-model": "Label Model" },
  }));
  const labelShown = (markup) => /display:flex[^>]*><span>Label Model<\/span>/.test(markup);
  assert.equal(labelShown(html([{ type: "thinking", thinking: "plan" }])), false);
  // Unfolded thinking rides in the reply's segment; the reply keeps its attribution.
  assert.equal(labelShown(html([{ type: "thinking", thinking: "plan" }, { type: "text", text: "Answer" }])), true);
  assert.equal(labelShown(html([{ type: "text", text: "Answer" }])), true);
});

test("provider errors render as a persistent assistant error row", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      content: [],
      provider: "opencodex",
      model: "pro/gpt-5.6",
      stopReason: "error",
      errorStatus: 403,
      errorMessage: "预扣费失败，用户剩余额度不足",
    },
  }));

  assert.match(html, /data-message-error="true"/);
  assert.match(html, /Error: 403/);
  assert.match(html, /预扣费失败/);
});

test("isInterruptedMessage identifies user interruptions accurately", () => {
  assert.equal(isInterruptedMessage("Interrupted by user"), true);
  assert.equal(isInterruptedMessage("interrupted by user"), true);
  assert.equal(isInterruptedMessage("Interrupted"), true);
  assert.equal(isInterruptedMessage("Request aborted"), true);
  assert.equal(isInterruptedMessage("Aborted"), true);
  assert.equal(isInterruptedMessage(null, "aborted"), true);
  assert.equal(isInterruptedMessage("Generation stopped by user"), true);
  assert.equal(isInterruptedMessage("429 Too Many Requests"), false);
  assert.equal(isInterruptedMessage("Provider connection failed"), false);
  assert.equal(isInterruptedMessage(null), false);
});

test("interrupted assistant message renders a status badge, not an error alert", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      content: [],
      provider: "omp",
      model: "x",
      stopReason: "aborted",
    },
  }));

  assert.match(html, /role="status"/);
  assert.match(html, /data-message-interrupted="true"/);
  assert.doesNotMatch(html, /role="alert"/);
  assert.doesNotMatch(html, /Error: /);
});

test("actual error assistant message keeps the alert row", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      content: [],
      provider: "omp",
      model: "x",
      stopReason: "error",
      errorStatus: 429,
      errorMessage: "429 Too Many Requests: Rate limit exceeded",
    },
  }));

  assert.match(html, /role="alert"/);
  assert.match(html, /data-message-error="true"/);
  assert.match(html, /429 Too Many Requests/);
  assert.doesNotMatch(html, /data-message-interrupted="true"/);
});

test("interrupted message with partial content renders content before the badge", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Partial generated response text" }],
      provider: "omp",
      model: "x",
      stopReason: "aborted",
      errorMessage: "Interrupted by user",
    },
  }));

  const contentIdx = html.indexOf("Partial generated response text");
  const badgeIdx = html.indexOf("data-message-interrupted");
  assert.ok(contentIdx !== -1, "partial content must be rendered");
  assert.ok(badgeIdx !== -1, "badge must be rendered");
  assert.ok(contentIdx < badgeIdx, "content must precede the interrupted badge");

});

test("a settled tool call with no committed result shows the done marker, not a spinner", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "bash", input: { command: "long-job" } }],
    },
    toolResults: new Map(),
    settled: true,
  }));
  assert.match(html, /lucide-check/);
  assert.doesNotMatch(html, /activity-row-spinner/);
  assert.doesNotMatch(html, /lucide-loader-circle/);
});

test("an in-flight tool call with no committed result keeps the spinner", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "bash", input: { command: "long-job" } }],
    },
    toolResults: new Map(),
  }));
  assert.match(html, /activity-row-spinner/);
  assert.doesNotMatch(html, /lucide-check/);
});

test("async-result notices keep their exact line layout and drop the wrapper tag", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "async-result",
      content: "<system-notice>\nBackground job bg_1 has completed. Resume your work using the result below.\n/root/repo\n---\nWall time: 0.16 seconds\n</system-notice>",
      display: true,
    },
  }));
  assert.match(html, /<pre style="[^"]*white-space:pre;[^"]*">Background job bg_1 has completed\. Resume your work using the result below\.\n\/root\/repo\n---\nWall time: 0\.16 seconds<\/pre>/);
  assert.doesNotMatch(html, /word-break/);
  assert.doesNotMatch(html, /system-notice|<h2/);
});

test("late LSP diagnostic notices keep their exact line layout and drop the wrapper tag", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "lsp-late-diagnostic",
      content: "<system-notice>\nLate LSP diagnostics arrived after the edit returned:\n/repo/a.py — 0 error(s), 1 warning(s)\n/repo/a.py:8:1 [warning] [Ruff] Import block is un-sorted or un-formatted\n\nhelp: Organize imports (I001)\n</system-notice>",
      display: true,
    },
  }));
  assert.match(html, /<pre style="[^"]*white-space:pre;[^"]*">Late LSP diagnostics arrived after the edit returned:\n\/repo\/a\.py — 0 error\(s\), 1 warning\(s\)\n\/repo\/a\.py:8:1 \[warning\] \[Ruff\] Import block is un-sorted or un-formatted\n\nhelp: Organize imports \(I001\)<\/pre>/);
  assert.doesNotMatch(html, /system-notice/);
});

test("read paths with an internal URL scheme are not links", () => {
  const renderRow = (path) => renderToStaticMarkup(React.createElement(MessageView, {
    onOpenFile() {},
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path } }],
    },
  }));

  for (const path of ["history://ScoutAgent", "proc://Job1", "local://notes.md", "ftp://example.com/a.ts", "javascript://x%0Aalert(1)", "file:///etc/passwd"]) {
    assert.doesNotMatch(renderRow(path), /role="link"/, path);
  }
});

test("read paths with a web URL render a link to the fetched page without read selectors", () => {
  const renderRow = (path) => renderToStaticMarkup(React.createElement(MessageView, {
    onOpenFile() {},
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path } }],
    },
  }));

  const html = renderRow("https://example.com/docs:raw");
  assert.match(html, /role="link"/);
  assert.match(html, /title="https:\/\/example\.com\/docs"/);

  const html2 = renderRow("https://example.com:8080/a.md:10-20");
  assert.match(html2, /role="link"/);
  assert.match(html2, /title="https:\/\/example\.com:8080\/a\.md"/);
});

test("read of an agent:// handle renders a link when a chat provider is present", () => {
  const html = renderToStaticMarkup(React.createElement(AgentLinkContext.Provider, { value() {} },
    React.createElement(MessageView, {
      message: {
        role: "assistant",
        content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "agent://Scout" } }],
      },
    })));
  assert.match(html, /role="link"/);
  assert.match(html, /agent:\/\/Scout/);
});

const FORK_LABEL = "Fork a new session from this point";

test("agent replies offer copy and fork at their resolved target", async (t) => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  t.after(() => {
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete window.matchMedia;
  });
  const forked = [];
  const props = {
    message: { role: "assistant", model: "test", provider: "test", content: [{ type: "text", text: "Done." }] },
    entryId: "assistant-1",
    // Resolved by resolveForkTargets: the newest reply falls back to its own
    // turn's prompt with edit-and-resend.
    forkEntryId: "user-1",
    forkEditsPrompt: true,
    onFork: (entryId, editPrompt) => forked.push([entryId, editPrompt]),
  };
  const view = render(React.createElement(MessageView, props));
  assert.ok(view.getByRole("button", { name: "Copy message" }));
  await act(async () => { fireEvent.click(view.getByRole("button", { name: FORK_LABEL })); });
  assert.deepEqual(forked, [], "the fork button only asks for confirmation");
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Cancel" })); });
  assert.deepEqual(forked, []);
  await act(async () => { fireEvent.click(view.getByRole("button", { name: FORK_LABEL })); });
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Fork" })); });
  assert.deepEqual(forked, [["user-1", true]]);

  await act(async () => { fireEvent.click(view.getByRole("button", { name: FORK_LABEL })); });
  view.rerender(React.createElement(MessageView, { ...props, forkDisabled: true }));
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Fork" })); });
  assert.deepEqual(forked, [["user-1", true]], "a row blocked while the dialog was open does not fork");
  view.unmount();
});

test("user messages fork at their own entry and edit the prompt", async (t) => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  t.after(() => {
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete window.matchMedia;
  });
  const forked = [];
  const view = render(React.createElement(MessageView, {
    message: { role: "user", content: "Keep this forkable." },
    entryId: "user-7",
    forkEntryId: "user-7",
    onFork: (entryId, editPrompt) => forked.push([entryId, editPrompt]),
  }));
  await act(async () => { fireEvent.click(view.getByRole("button", { name: FORK_LABEL })); });
  assert.deepEqual(forked, []);
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Fork" })); });
  assert.deepEqual(forked, [["user-7", true]]);
  view.unmount();
});

test("async-result details render job metadata rows with a working transcript action", () => {
  const opened = [];
  const view = render(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "async-result",
      content: "<system-notice>Background job finished.</system-notice>",
      details: {
        jobs: [
          { jobId: "Worker-t1-2", type: "task", status: "failed", agentId: "Worker-t1", label: "audit pass", durationMs: 65_000 },
          { jobId: "plain-job", status: "completed" },
        ],
      },
    },
    onOpenSubagent: (agentId, fallback) => opened.push([agentId, fallback]),
  }));
  assert.match(view.container.textContent, /audit pass/);
  assert.match(view.container.textContent, /failed/);
  assert.match(view.container.textContent, /1m/);
  // The second job has no agentId: its row shows the jobId and no button.
  assert.match(view.container.textContent, /plain-job/);
  fireEvent.click(view.getByRole("button", { name: /Worker-t1/ }));
  assert.deepEqual(opened, [["Worker-t1", { label: "audit pass", status: "failed" }]]);
  view.unmount();
});

test("async-result messages without job details render no metadata rows", () => {
  const view = render(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "async-result",
      content: "<system-notice>Job output body.</system-notice>",
    },
  }));
  assert.match(view.container.textContent, /Job output body/);
  assert.doesNotMatch(view.container.textContent, /completed/);
  view.unmount();
});
test("SafeMarkdownBody is wrapped in React.memo", () => {
  assert.equal(SafeMarkdownBody.$$typeof, React.memo(() => null).$$typeof);
});

test("the memo comparator ignores unrelated toolResults changes", () => {
  const msg1 = {
    role: "assistant",
    content: [
      { type: "text", text: "Running tool..." },
      { type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "a.ts" } },
    ],
  };
  const res1 = { role: "toolResult", toolCallId: "call-1", content: "file content" };
  const res2 = { role: "toolResult", toolCallId: "call-2", content: "another content" };

  const mapA = new Map([["call-1", res1]]);
  const mapB = new Map([["call-1", res1], ["call-2", res2]]);
  const mapC = new Map([["call-1", { ...res1, content: "modified" }]]);

  // The comparator delegates relevance filtering to haveSameRelevantToolResults:
  // a new tool in mapB is unrelated to msg1, so the rows compare equal.
  assert.equal(haveSameRelevantToolResults(msg1, mapA, mapB), true);
  // Change in msg1's own tool: props should NOT be equal
  assert.equal(haveSameRelevantToolResults(msg1, mapA, mapC), false);
});

test("haveSameRelevantToolResults and MessageView re-render look up hybrid toolCall blocks by toolCallId over id", () => {
  const hybridMsg = {
    role: "assistant",
    content: [
      { type: "toolCall", id: "fc_item_1", toolCallId: "call_A", toolName: "bash", input: {} },
    ],
  };
  const resA1 = { role: "toolResult", toolCallId: "call_A", content: [{ type: "text", text: "initial output" }] };
  const resA2 = { role: "toolResult", toolCallId: "call_A", content: [{ type: "text", text: "updated output" }] };
  const resLegacyId = { role: "toolResult", toolCallId: "fc_item_1", content: [{ type: "text", text: "wrong lookup" }] };

  const mapA1 = new Map([["call_A", resA1], ["fc_item_1", resLegacyId]]);
  const mapA1Same = new Map([["call_A", resA1], ["fc_item_1", { ...resLegacyId, content: [{ type: "text", text: "changed legacy" }] }]]);
  const mapA2 = new Map([["call_A", resA2], ["fc_item_1", resLegacyId]]);

  // Looking up by toolCallId ("call_A") means changing legacy "fc_item_1" does NOT trigger difference
  assert.equal(haveSameRelevantToolResults(hybridMsg, mapA1, mapA1Same), true);
  // Changing "call_A" returns false
  assert.equal(haveSameRelevantToolResults(hybridMsg, mapA1, mapA2), false);

  // Verify MessageView re-renders with updated tool result when toolResults changes for "call_A"
  const initialProps = {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: hybridMsg,
    toolResults: mapA1,
  };
  const { container, rerender } = render(React.createElement(MessageView, initialProps));
  assert.match(container.textContent, /initial output/);
  assert.doesNotMatch(container.textContent, /wrong lookup/);

  rerender(React.createElement(MessageView, { ...initialProps, toolResults: mapA2 }));
  assert.match(container.textContent, /updated output/);
  assert.doesNotMatch(container.textContent, /initial output/);
});

test("haveSameRelevantToolResults handles toolCall with empty string toolCallId", () => {
  const emptyIdMsg = {
    role: "assistant",
    content: [
      { type: "toolCall", toolCallId: "", toolName: "bash", input: {} },
    ],
  };
  const resEmpty1 = { role: "toolResult", toolCallId: "", content: [{ type: "text", text: "empty id output 1" }] };
  const resEmpty2 = { role: "toolResult", toolCallId: "", content: [{ type: "text", text: "empty id output 2" }] };
  const resUnrelated = { role: "toolResult", toolCallId: "other", content: [{ type: "text", text: "other" }] };

  const mapEmpty1 = new Map([["", resEmpty1]]);
  const mapEmpty2 = new Map([["", resEmpty2]]);
  const mapEmpty1WithUnrelated = new Map([["", resEmpty1], ["other", resUnrelated]]);
  const mapEmptyWithoutResult = new Map();

  // Adding a result under "" causes unequal comparison
  assert.equal(haveSameRelevantToolResults(emptyIdMsg, mapEmptyWithoutResult, mapEmpty1), false);
  // Updating result under "" causes unequal comparison
  assert.equal(haveSameRelevantToolResults(emptyIdMsg, mapEmpty1, mapEmpty2), false);
  // Unrelated key changing while "" is unchanged causes equal comparison
  assert.equal(haveSameRelevantToolResults(emptyIdMsg, mapEmpty1, mapEmpty1WithUnrelated), true);
});


test("user-message Edit only runs after confirmation, and not once blocked", async (t) => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  t.after(() => {
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete window.matchMedia;
  });
  const edited = [];
  const props = {
    message: { role: "user", content: "Rewind to here." },
    entryId: "user-9",
    onEdit: async (entryId, content) => { edited.push([entryId, content]); return true; },
  };
  const view = render(React.createElement(MessageView, props));
  const editButton = view.getByRole("button", { name: "Jump back here and edit this message" });
  await act(async () => { fireEvent.click(editButton); });
  assert.deepEqual(edited, [], "the Edit button only asks for confirmation");
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Cancel" })); });
  assert.deepEqual(edited, []);
  await act(async () => { fireEvent.click(editButton); });
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Edit" })); });
  assert.deepEqual(edited, [["user-9", "Rewind to here."]]);

  await act(async () => { fireEvent.click(editButton); });
  view.rerender(React.createElement(MessageView, { ...props, editDisabled: true }));
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Edit" })); });
  assert.deepEqual(edited, [["user-9", "Rewind to here."]], "a row blocked while the dialog was open does not edit");
  assert.equal(view.queryByRole("button", { name: "Edit" }), null, "confirming closes the dialog");
  view.unmount();
});

test("an open confirmation closes when the row starts showing another message", async (t) => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  t.after(() => {
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete window.matchMedia;
  });
  const calls = [];
  const row = (entryId, content) => React.createElement(MessageView, {
    message: { role: "user", content },
    entryId,
    onEdit: async (id, text) => { calls.push(["edit", id, text]); return true; },
    onFork: (id) => calls.push(["fork", id]),
  });
  // ChatWindow keys rows by index, so a history swap reuses this component for another entry.
  const view = render(row("user-1", "Selected."));
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Jump back here and edit this message" })); });
  view.rerender(row("user-2", "Someone else."));
  assert.equal(view.queryByRole("button", { name: "Edit" }), null, "the Edit dialog closes");

  await act(async () => { fireEvent.click(view.getByRole("button", { name: FORK_LABEL })); });
  view.rerender(row("user-3", "Another one."));
  assert.equal(view.queryByRole("button", { name: "Fork" }), null, "the Fork dialog closes");

  view.rerender(row("user-1", "Selected."));
  assert.equal(view.queryByRole("button", { name: "Edit" }), null, "returning to the entry does not reopen its Edit dialog");
  view.rerender(row("user-2", "Someone else."));
  view.rerender(row("user-3", "Another one."));
  assert.equal(view.queryByRole("button", { name: "Fork" }), null, "returning to the entry does not reopen its Fork dialog");

  // Edit can drop out (onEdit withdrawn) while its dialog is open; it must not come back by itself.
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Jump back here and edit this message" })); });
  view.rerender(React.createElement(MessageView, { message: { role: "user", content: "Another one." }, entryId: "user-3" }));
  view.rerender(row("user-3", "Another one."));
  assert.equal(view.queryByRole("button", { name: "Edit" }), null, "Edit returning does not reopen its dialog");
  assert.deepEqual(calls, []);
  view.unmount();
});

test("a `!` run renders as a shell card with its command, status and output", () => {
  const shell = (message) => {
    const view = render(React.createElement(MessageView, { message: { role: "bashExecution", ...message } }));
    return { view, header: view.container.querySelector(".shell-run-header") };
  };

  const ok = shell({ command: "git status", output: "clean\n", exitCode: 0 });
  assert.equal(ok.header.querySelector(".shell-run-command").textContent, "git status");
  assert.equal(ok.view.container.querySelector(".shell-run-output"), null, "collapsed until opened");
  fireEvent.click(ok.header);
  assert.equal(ok.view.container.querySelector(".shell-run-output").textContent, "clean\n");
  assert.equal(ok.view.container.querySelector(".shell-run-failed"), null);
  assert.equal(ok.header.querySelector(".shell-run-tag"), null, "only excluded runs are tagged");
  fireEvent.click(ok.header);
  assert.equal(ok.view.container.querySelector(".shell-run-output"), null, "the header closes it again");
  cleanup();

  const failed = shell({ command: "false", output: "", exitCode: 1 });
  assert.match(failed.header.querySelector(".shell-run-status").textContent, /exit 1/);
  assert.ok(failed.view.container.querySelector(".shell-run-failed"));
  fireEvent.click(failed.header);
  assert.equal(failed.view.container.querySelector(".shell-run-output").textContent, "(no output)");
  cleanup();

  const cancelled = shell({ command: "sleep 9", output: "", cancelled: true });
  assert.match(cancelled.header.querySelector(".shell-run-status").textContent, /cancelled/);
  cleanup();

  const pending = shell({ command: "make", output: "" });
  assert.ok(pending.header.querySelector(".activity-row-spinner"), "a running command shows a spinner");
  assert.equal(pending.header.getAttribute("aria-disabled"), "true", "the header cannot be toggled while it runs");
  fireEvent.click(pending.header);
  assert.equal(pending.header.getAttribute("aria-expanded"), "false");
  assert.equal(pending.view.container.querySelector(".shell-run-output"), null, "no empty output while it runs");
});

test("shell card expansion resets for a different run but survives output updates", () => {
  const message = { role: "bashExecution", command: "printf hello", output: "hello", exitCode: 0, timestamp: 10 };
  const view = render(React.createElement(MessageView, { message }));
  const header = () => view.container.querySelector(".shell-run-header");
  fireEvent.click(header());
  assert.equal(header().getAttribute("aria-expanded"), "true");
  view.rerender(React.createElement(MessageView, { message: { ...message, output: "hello\n" } }));
  assert.equal(header().getAttribute("aria-expanded"), "true", "refreshing the same run keeps the reader's expansion");
  view.rerender(React.createElement(MessageView, { message: { ...message, timestamp: 20 } }));
  assert.equal(header().getAttribute("aria-expanded"), "false", "a different run of the same command starts collapsed");
});

test("a branch switch that reuses the card for another untimed run of the same command starts it collapsed", () => {
  const message = { role: "bashExecution", command: "ls", output: "a", exitCode: 0 };
  const view = render(React.createElement(MessageView, { message, entryId: "e1" }));
  const header = () => view.container.querySelector(".shell-run-header");
  fireEvent.click(header());
  view.rerender(React.createElement(MessageView, { message: { ...message }, entryId: "e1" }));
  assert.equal(header().getAttribute("aria-expanded"), "true", "a reload of the same entry keeps it open");
  view.rerender(React.createElement(MessageView, { message: { ...message, output: "b" }, entryId: "e2" }));
  assert.equal(header().getAttribute("aria-expanded"), "false");
});

test("a successful shell card exposes its outcome in its accessible name", () => {
  const view = render(React.createElement(MessageView, {
    message: { role: "bashExecution", command: "true", output: "", exitCode: 0 },
  }));
  assert.ok(view.getByRole("button", { name: /true.*succeeded/i }));
});

test("a long text-only user message collapses to a one-line preview", () => {
  const view = render(React.createElement(MessageView, { message: { role: "user", content: "first line\nsecond line\nthird line\n".repeat(50) } }));
  const bubble = view.container.querySelector(".chat-message-card");
  assert.ok(bubble, "no user bubble rendered");
  assert.match(bubble.style.maxHeight, /calc\(/, "a long user message must collapse to one line, not the old 300px cap");
  assert.ok(bubble.style.maxHeight.includes("--chat-user-font-size"), bubble.style.maxHeight);
});

test("a user message with images keeps the taller collapsed cap", () => {
  const view = render(React.createElement(MessageView, { message: { role: "user", content: [
    { type: "text", text: "see this" },
    { type: "image", source: { type: "base64", data: "iVBORw0KGgo=", media_type: "image/png" } },
  ] } }));
  const bubble = view.container.querySelector(".chat-message-card");
  assert.ok(bubble, "no user bubble rendered");
  assert.equal(bubble.style.maxHeight, "300px");
});

test("user-bubble overflow toggle appears when a late-loading image pushes past the cap", (t) => {
  // Layout stub: the bubble fits its text at first; a loaded image grows
  // its scroll height past the 300px cap without resizing the capped box,
  // so the ResizeObserver never fires and only an image-load re-measure
  // can reveal the overflow.
  const originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe() {}
    disconnect() {}
  };
  const proto = window.HTMLElement.prototype;
  const scrollHeight = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
  const clientHeight = Object.getOwnPropertyDescriptor(proto, "clientHeight");
  let grown = false;
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get() { return grown ? 900 : 300; } });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get() { return 300; } });
  t.after(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    for (const [name, descriptor] of [["scrollHeight", scrollHeight], ["clientHeight", clientHeight]]) {
      if (descriptor) Object.defineProperty(proto, name, descriptor);
      else delete proto[name];
    }
  });

  const view = render(React.createElement(MessageView, {
    message: {
      role: "user",
      content: [{ type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", mimeType: "image/png" }],
    },
  }));
  assert.equal(view.queryByRole("button", { name: "Show full input" }), null);
  const img = view.container.querySelector("img");
  assert.ok(img, "user-bubble image must render");
  grown = true;
  fireEvent.load(img);
  assert.ok(view.getByRole("button", { name: "Show full input" }), "image load must re-measure overflow and reveal the toggle");
});
