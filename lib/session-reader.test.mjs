import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
const { sessionPathKey } = await import("./paths.ts");
const {
  buildSessionContext,
  buildSessionContextSummary,
  cacheSessionPath,
  getSessionEntries,
  getTodoPhasesFromEntries,
  invalidateSessionListCache,
  invalidateSessionPathCache,
  listAllSessions,
  isUserVisibleSession,
  readSessionHeader,
  resolveSessionIdByPath,
  resolveSessionPath,
} = await import("./session-reader.ts");

test("does not treat metadata-only ensure_session files as conversations", () => {
  assert.equal(isUserVisibleSession({ messageCount: 0, title: undefined, firstMessage: "" }), false);
  assert.equal(isUserVisibleSession({ messageCount: 0, title: "(no messages)", firstMessage: "(no messages)" }), false);
  assert.equal(isUserVisibleSession({ messageCount: 0, title: "", firstMessage: "hello" }), true);
  assert.equal(isUserVisibleSession({ messageCount: 0, title: "hello", firstMessage: "(no messages)" }), false);
  assert.equal(isUserVisibleSession({ messageCount: 1, title: undefined, firstMessage: "" }), true);
});

function userEntry(id, parentId, content, timestamp = "2026-01-01T00:00:00.000Z") {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "user",
      content,
    },
  };
}

test("thinking metadata follows the selected branch in full and summary reads", () => {
  const entries = [
    userEntry("root", null, "hello"),
    { type: "thinking_level_change", id: "auto", parentId: "root", configured: "auto", thinkingLevel: "low" },
    { type: "thinking_level_change", id: "effective", parentId: "auto", thinkingLevel: "high" },
    { type: "thinking_level_change", id: "legacy", parentId: "root", thinkingLevel: "low" },
    { type: "thinking_level_change", id: "off", parentId: "root", configured: "off", thinkingLevel: "off" },
  ];
  for (const build of [buildSessionContext, buildSessionContextSummary]) {
    for (const [leaf, configured, observed] of [
      ["auto", "auto", "low"], ["effective", "auto", "high"], ["legacy", undefined, "low"],
      ["off", "off", "off"], ["root", undefined, undefined], [null, undefined, undefined],
    ]) {
      const state = build(entries, leaf);
      assert.deepEqual([state.configuredThinkingLevel, state.observedThinkingLevel, state.thinkingLevel], [configured, observed, observed ?? "off"], `${build.name}: ${leaf}`);
    }
  }
});

test("an explicit null selector clears the previous setting; an absent selector preserves it", () => withAgentDir(async (dir) => {
  const entries = [
    userEntry("root", null, "hello"),
    { type: "thinking_level_change", id: "fixed", parentId: "root", configured: "high", thinkingLevel: "high" },
    { type: "thinking_level_change", id: "cleared", parentId: "fixed", configured: null, thinkingLevel: null },
    { type: "thinking_level_change", id: "legacy", parentId: "fixed", thinkingLevel: "low" },
  ];
  const file = writeSessionFile(dir, "thinking-clear.jsonl", { id: "thinking-clear", cwd: dir }, entries);
  for (const [leaf, expected] of [["cleared", [undefined, undefined, "off"]], ["legacy", ["high", "low", "low"]]]) {
    for (const [reader, state] of [
      ["full", buildSessionContext(entries, leaf)],
      ["summary", buildSessionContextSummary(entries, leaf)],
      // Upstream's third reader is its paged history API (`getSessionHistoryPage`),
      // which this fork does not have — the fork's routes read full/summary only.
    ]) {
      assert.deepEqual([state.configuredThinkingLevel, state.observedThinkingLevel, state.thinkingLevel], expected, `${reader}: ${leaf}`);
    }
  }
}));

test("resume restores pre-fallback thinking on the selected branch, not the temporary fixed effort", () => {
  const level = (id, parentId, configured, thinkingLevel) => ({ type: "thinking_level_change", id, parentId, configured, thinkingLevel });
  const model = (id, parentId, name, resolvedModelIsFallback) => ({
    type: "model_change", id, parentId, role: "fallback", model: name, resolvedModelIsFallback,
  });
  const entries = [
    level("auto", null, "auto", "high"),
    model("hop", "auto", "test/secondary", true),
    level("fixed", "hop", "low", "low"),
    userEntry("on-fallback", "fixed", "continue"),
    model("next-hop", "on-fallback", "test/tertiary", true),
    level("next-fixed", "next-hop", "medium", "medium"),
    level("user-pick", "on-fallback", "high", "high"),
    level("pick-after-hop", "next-fixed", "high", "high"),
    model("hop-3", "pick-after-hop", "test/primary", true),
    level("fixed-3", "hop-3", "min", "min"),
    model("primary", "next-fixed", "test/primary", false),
    level("restored", "primary", "auto", "medium"),
  ];
  for (const build of [buildSessionContext, buildSessionContextSummary]) {
    for (const [leaf, configured, observed] of [
      ["on-fallback", "auto", "high"], ["next-fixed", "auto", "high"],
      ["fixed-3", "high", "high"],
      ["user-pick", "high", "high"], ["restored", "auto", "medium"],
    ]) {
      const state = build(entries, leaf);
      assert.deepEqual([state.configuredThinkingLevel, state.observedThinkingLevel, state.thinkingLevel],
        [configured, observed, observed], `${build.name}: ${leaf}`);
    }
  }
});

function assistantEntry(id, parentId, text, timestamp = "2026-01-01T00:00:00.000Z") {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "assistant",
      provider: "test",
      model: "test-model",
      content: [{ type: "text", text }],
    },
  };
}

function todoResult(id, parentId, phases, timestamp) {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role: "toolResult", toolName: "todo", content: [], details: { phases } },
  };
}

test("renders the SDK compaction-aware context with aligned entry IDs", () => {
  const entries = [
    userEntry("u1", null, "old user request"),
    assistantEntry("a1", "u1", "old assistant answer"),
    userEntry("u2", "a1", "kept user request"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "old exchange summary",
      firstKeptEntryId: "u2",
      tokensBefore: 123,
    },
    userEntry("u3", "cmp", "after compaction"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["cmp", "u2", "u3"]);
  assert.deepEqual(
    context.messages.map((message) => [message.role, message.customType, message.content]),
    [
      ["custom", "compaction", "old exchange summary"],
      ["user", undefined, "kept user request"],
      ["user", undefined, "after compaction"],
    ],
  );
});

test("can expose pre-compaction entries for read-only transcript browsing", () => {
  const entries = [
    userEntry("u1", null, "old user request"),
    assistantEntry("a1", "u1", "old assistant answer"),
    userEntry("u2", "a1", "kept user request"),
    {
      type: "compaction", id: "cmp", parentId: "u2", timestamp: "2026-01-01T00:00:03.000Z",
      summary: "old exchange summary", firstKeptEntryId: "u2", tokensBefore: 123,
    },
    userEntry("u3", "cmp", "after compaction"),
  ];

  const context = buildSessionContext(entries, undefined, { includePreCompaction: true });

  assert.deepEqual(context.entryIds, ["u1", "a1", "u2", "cmp", "u3"]);
  assert.deepEqual(
    context.messages.map((message) => message.role === "custom" ? message.customType : message.content),
    ["old user request", [{ type: "text", text: "old assistant answer" }], "kept user request", "compaction", "after compaction"],
  );
});

test("uses only the latest compaction on the active path", () => {
  const entries = [
    userEntry("u1", null, "old request"),
    assistantEntry("a1", "u1", "old answer"),
    userEntry("u2", "a1", "first kept request"),
    {
      type: "compaction",
      id: "cmp1",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "first summary",
      firstKeptEntryId: "u2",
      tokensBefore: 100,
    },
    assistantEntry("a2", "cmp1", "second kept answer"),
    userEntry("u3", "a2", "second kept request"),
    {
      type: "compaction",
      id: "cmp2",
      parentId: "u3",
      timestamp: "2026-01-01T00:00:06.000Z",
      summary: "latest summary",
      firstKeptEntryId: "a2",
      tokensBefore: 200,
    },
    assistantEntry("a3", "cmp2", "latest answer"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["cmp2", "a2", "u3", "a3"]);
  assert.equal(context.messages[0].role, "custom");
  assert.equal(context.messages[0].content, "latest summary");
  assert.equal(context.messages.length, context.entryIds.length);
});

test("uses the selected leaf's path before a later compaction", () => {
  const entries = [
    userEntry("u1", null, "root request"),
    assistantEntry("a1", "u1", "root answer"),
    userEntry("u2", "a1", "main branch"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "main branch summary",
      firstKeptEntryId: "u2",
      tokensBefore: 100,
    },
    userEntry("alt", "a1", "alternate branch"),
  ];

  const context = buildSessionContext(entries, "alt");

  assert.deepEqual(context.entryIds, ["u1", "a1", "alt"]);
  assert.equal(context.messages.some((message) => message.role === "custom"), false);
});

test("returns an empty context for a null leaf", () => {
  const context = buildSessionContext([
    userEntry("u1", null, "not active"),
  ], null);

  assert.deepEqual(context.messages, []);
  assert.deepEqual(context.entryIds, []);
});

test("reads the latest valid persisted todo snapshot from the selected branch", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "message",
      id: "todo-main",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "toolResult",
        toolName: "todo",
        content: [],
        details: { phases: [{ name: "Main", tasks: [{ content: "Keep", status: "in_progress" }] }] },
      },
    },
    {
      type: "message",
      id: "todo-main-later",
      parentId: "todo-main",
      timestamp: "2026-01-01T00:00:03.000Z",
      message: {
        role: "toolResult",
        toolName: "todo",
        content: [],
        details: { phases: [{ name: "Later", tasks: [{ content: "Newest wins", status: "pending" }] }] },
      },
    },
    {
      type: "custom",
      id: "todo-alt",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:02.000Z",
      customType: "user_todo_edit",
      data: { phases: [{ name: "Alternate", tasks: [{ content: "Use this", status: "pending" }] }] },
    },
  ];

  assert.deepEqual(getTodoPhasesFromEntries(entries, "todo-main"), [
    { name: "Main", tasks: [{ content: "Keep", status: "in_progress" }] },
  ]);
  // The branch's LATEST snapshot wins — not the first one made on the branch.
  assert.deepEqual(getTodoPhasesFromEntries(entries, "todo-main-later"), [
    { name: "Later", tasks: [{ content: "Newest wins", status: "pending" }] },
  ]);
  assert.deepEqual(buildSessionContext(entries, "todo-alt").todoPhases, [
    { name: "Alternate", tasks: [{ content: "Use this", status: "pending" }] },
  ]);
});

test("normalizes mangled and emptied todo snapshots read from disk", () => {
  const mangled = JSON.stringify({ phase: "Implement", items: ["Do it", "Ship it"] });
  const entries = [
    userEntry("u1", null, "start"),
    todoResult("todo-mangled", "u1", [{ name: "Tasks", tasks: [{ content: mangled, status: "pending" }] }], "2026-01-01T00:00:01.000Z"),
  ];
  // The JSON-stringified phase object omp stored is re-expanded for the client.
  assert.deepEqual(getTodoPhasesFromEntries(entries, "todo-mangled"), [
    { name: "Implement", tasks: [{ content: "Do it", status: "pending" }, { content: "Ship it", status: "pending" }] },
  ]);
  // A cleanup `rm` leaves [{name:"Tasks",tasks:[]}] behind — an empty list,
  // not a ghost phase the Tasks bar would render as "0 / 0 complete".
  const emptied = [
    ...entries,
    todoResult("todo-empty", "todo-mangled", [{ name: "Tasks", tasks: [] }], "2026-01-01T00:00:02.000Z"),
  ];
  assert.deepEqual(getTodoPhasesFromEntries(emptied, "todo-empty"), []);
});

test("a finished session's context reports the FINAL completion state, not the first snapshot", () => {
  // Regression (page refresh on a finished session showed "0 / 2 complete"):
  // the history walk must return the todo snapshot closest to the leaf, so an
  // init → done → done chain reads as fully completed, never as the initial
  // all-pending snapshot.
  const entries = [
    userEntry("u1", null, "start"),
    todoResult("todo-init", "u1", [{ name: "Ship", tasks: [{ content: "Code", status: "pending" }, { content: "Test", status: "pending" }] }], "2026-01-01T00:00:01.000Z"),
    todoResult("todo-01", "todo-init", [{ name: "Ship", tasks: [{ content: "Code", status: "completed" }, { content: "Test", status: "pending" }] }], "2026-01-01T00:00:02.000Z"),
    todoResult("todo-02", "todo-01", [{ name: "Ship", tasks: [{ content: "Code", status: "completed" }, { content: "Test", status: "completed" }] }], "2026-01-01T00:00:03.000Z"),
    assistantEntry("a1", "todo-02", "all shipped"),
  ];
  const context = buildSessionContext(entries, "a1");
  const tasks = context.todoPhases.flatMap((phase) => phase.tasks);
  assert.equal(tasks.length, 2);
  assert.equal(tasks.filter((task) => task.status === "completed").length, 2);
});

test("defers historical thinking without changing live-session content", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "thinking", thinking: "large reasoning" },
          { type: "text", text: "answer" },
        ],
      },
    },
  ];

  const deferred = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.deepEqual(deferred.messages[1].content[0], {
    type: "thinking",
    deferred: true,
  });

  const full = buildSessionContext(entries);
  assert.equal(full.messages[1].content[0].thinking, "large reasoning");
});

test("strips unused per-message fields from assistant messages in the display context (#307)", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          // Real payloads nest the signatures inside content blocks too
          // (thinkingSignature on thinking blocks, textSignature on text
          // blocks — see tests/fixtures/omp-delta-stream.ndjson); the strip
          // must drop those as well, not just the message-level fields.
          { type: "thinking", thinking: "large reasoning", thinkingSignature: "c2lnbmF0dXJlLWJsb2Nr" },
          { type: "text", text: "answer", textSignature: "c2lnbmF0dXJlLXRleHQ" },
        ],
        inputTransformations: [{ type: "thinking_dropped", path: "messages.0.content.0", reason: "prefix_binding_mismatch" }],
        thinkingSignature: "c2lnbmF0dXJl",
        requestControls: { maxTokens: 100 },
        contextSnapshot: { tokens: 123 },
      },
    },
  ];

  // Stripped with and without deferThinking: the UI never reads these fields.
  for (const options of [undefined, { deferThinking: true }]) {
    const context = buildSessionContext(entries, undefined, options);
    const assistant = context.messages[1];
    assert.equal("inputTransformations" in assistant, false);
    assert.equal("thinkingSignature" in assistant, false);
    assert.equal("requestControls" in assistant, false);
    assert.equal("contextSnapshot" in assistant, false);
    assert.equal("thinkingSignature" in assistant.content[0], false);
    assert.equal("textSignature" in assistant.content[1], false);
    assert.equal(assistant.content[1].text, "answer");
    assert.equal(assistant.model, "test-model");
  }
  // Without deferThinking the thinking text survives the strip.
  const full = buildSessionContext(entries);
  assert.equal(full.messages[1].content[0].thinking, "large reasoning");
});

test("does not defer empty historical thinking blocks", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: "answer" },
        ],
      },
    },
  ];

  const context = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.deepEqual(context.messages[1].content[0], { type: "thinking", thinking: "" });
});

test("deferThinking tolerates string-content assistant entries without crashing", () => {
  // normalizeToolCalls passes non-array content through unchanged; the
  // defer-thinking branch must not 500 the context route for legacy entries.
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "assistant", content: "legacy plain-text answer" },
    },
  ];

  const context = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.equal(context.messages[1].role, "assistant");
  assert.equal(context.messages[1].content, "legacy plain-text answer");
});

test("deferred history sends tool-result images as media URLs and keeps user images inline", () => withAgentDir(() => {
  const userImage = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "QUJDRA==" },
  };
  const toolImage = {
    type: "image",
    source: { type: "base64", media_type: "image/jpeg", data: "QUJDRA==" },
  };
  const toolUrlImage = {
    type: "image",
    source: { type: "url", url: "https://example.com/result.png" },
  };
  const flatToolImage = { type: "image", data: "QUJDRA==", mimeType: "image/png" };
  const blobHash = "a".repeat(64);
  const blobToolImage = { type: "image", data: `blob:sha256:${blobHash}`, mimeType: "image/webp" };
  mkdirSync(join(process.env.PI_CODING_AGENT_DIR, "blobs"), { recursive: true });
  writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "blobs", blobHash), "webp bytes");
  const missingHash = "b".repeat(64);
  const missingToolImage = { type: "image", data: `blob:sha256:${missingHash}`, mimeType: "image/webp" };
  const entries = [
    userEntry("u1", null, [{ type: "text", text: "inspect this" }, userImage]),
    assistantEntry("a1", "u1", "reading"),
    {
      type: "message",
      id: "tr1",
      parentId: "a1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call1",
        content: [{ type: "text", text: "Read image file" }, toolImage, flatToolImage, blobToolImage, missingToolImage, toolUrlImage],
      },
    },
  ];
  // omp's blob address: sha256 of the decoded bytes ("ABCD").
  const abcd = createHash("sha256").update("ABCD").digest("hex");

  const deferred = buildSessionContext(entries, undefined, { deferToolResultImages: true });
  assert.deepEqual(deferred.messages[0].content[1], userImage);
  assert.deepEqual(deferred.messages[2].content, [
    { type: "text", text: "Read image file" },
    { type: "image", mimeType: "image/jpeg", url: `/api/media/${abcd}` },
    { type: "image", mimeType: "image/png", url: `/api/media/${abcd}` },
    { type: "image", mimeType: "image/webp", url: `/api/media/${blobHash}` },
    // Same placeholder as the non-deferred path, instead of a URL that 404s.
    { type: "text", text: `[image unavailable: blob ${missingHash.slice(0, 12)}… not found]` },
    toolUrlImage,
  ]);
  // Inline bytes omp never externalized are kept for the media route.
  assert.equal(readFileSync(join(process.env.PI_CODING_AGENT_DIR, "omp-web", "media", abcd), "utf8"), "ABCD");

  const full = buildSessionContext(entries);
  assert.deepEqual(full.messages[2].content.slice(1, 3), [toolImage, flatToolImage]);
}));

test("preserves hidden custom messages so the UI can render them collapsed", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "custom_message",
      id: "c1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      customType: "extension_debug",
      content: "hidden extension payload",
      display: false,
      details: { source: "test" },
    },
    assistantEntry("a1", "c1", "done"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["u1", "c1", "a1"]);
  assert.equal(context.messages[1].role, "custom");
  assert.equal(context.messages[1].customType, "extension_debug");
  assert.equal(context.messages[1].display, false);
  assert.equal(context.messages[1].content, "hidden extension payload");
});

test("preserves valid epoch timestamps on synthetic UI messages", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u1",
      timestamp: "1970-01-01T00:00:00.000Z",
      summary: "epoch summary",
      firstKeptEntryId: "u1",
      tokensBefore: 10,
    },
  ];

  const context = buildSessionContext(entries);

  assert.equal(context.messages[0].role, "custom");
  assert.equal(context.messages[0].customType, "compaction");
  assert.equal(context.messages[0].timestamp, 0);
});

test("reads only a bounded session header, including headers larger than 4 KiB", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-header-"));
  const filePath = join(dir, "session.jsonl");
  const parentSession = `/tmp/${"p".repeat(5_000)}.jsonl`;
  writeFileSync(filePath, `${JSON.stringify({
    type: "session",
    version: 3,
    id: "session",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: dir,
    parentSession,
  })}\n${JSON.stringify(userEntry("u1", null, "message"))}\n`);

  try {
    assert.equal(readSessionHeader(filePath)?.parentSession, parentSession);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("returns null for malformed or unbounded session headers", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-header-invalid-"));
  const malformedPath = join(dir, "malformed.jsonl");
  const oversizedPath = join(dir, "oversized.jsonl");
  writeFileSync(malformedPath, "{not-json}\n");
  writeFileSync(oversizedPath, "x".repeat(64 * 1024));

  try {
    assert.equal(readSessionHeader(malformedPath), null);
    assert.equal(readSessionHeader(oversizedPath), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Build a throwaway agent dir with one project directory of session files. */
function withAgentDir(run) {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-agent-"));
  const projectDir = join(agentDir, "sessions", "-project");
  mkdirSync(projectDir, { recursive: true });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  invalidateSessionListCache();
  return Promise.resolve(run(projectDir)).finally(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    invalidateSessionListCache();
    rmSync(agentDir, { recursive: true, force: true });
  });
}

function writeSessionFile(dir, name, header, entries = []) {
  const filePath = join(dir, name);
  const lines = [JSON.stringify({ type: "session", version: 3, ...header })];
  for (const entry of entries) lines.push(JSON.stringify(entry));
  writeFileSync(filePath, `${lines.join("\n")}\n`);
  return filePath;
}

// omp writes header.parentSession as a file path (RPC branch) OR as a bare
// session id (TUI /fork, `omp --fork`, /tan). Both must link to the parent.
test("links forked children whose parentSession is a bare session id", async () => {
  await withAgentDir(async (dir) => {
    const cwd = join(tmpdir(), "omp-web-missing-project");
    const parentPath = writeSessionFile(dir, "2026-01-01_parent.jsonl", {
      id: "parent-id",
      cwd,
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "root")]);
    writeSessionFile(dir, "2026-01-02_by-path.jsonl", {
      id: "child-by-path",
      cwd,
      timestamp: "2026-01-02T00:00:00.000Z",
      parentSession: parentPath,
    }, [userEntry("u1", null, "branched")]);
    writeSessionFile(dir, "2026-01-03_by-id.jsonl", {
      id: "child-by-id",
      cwd,
      timestamp: "2026-01-03T00:00:00.000Z",
      parentSession: "parent-id",
    }, [userEntry("u1", null, "forked")]);
    writeSessionFile(dir, "2026-01-04_orphan.jsonl", {
      id: "orphan",
      cwd,
      timestamp: "2026-01-04T00:00:00.000Z",
      parentSession: "gone-id",
    }, [userEntry("u1", null, "orphan")]);

    const byId = new Map((await listAllSessions()).map((s) => [s.id, s]));
    assert.equal(byId.get("child-by-path")?.parentSessionId, "parent-id");
    assert.equal(byId.get("child-by-id")?.parentSessionId, "parent-id");
    assert.equal(byId.get("orphan")?.parentSessionId, undefined);
  });
});

// "Last updated" workspace sorting needs the last message time, which a later
// non-message write (a rename, an auto-name) must not move.
test("lists each session's last message time from the tail, not the file mtime", async () => {
  await withAgentDir(async (dir) => {
    const cwd = join(tmpdir(), "omp-web-missing-project");
    writeSessionFile(dir, "2026-01-01_a.jsonl", { id: "with-messages", cwd, timestamp: "2026-01-01T00:00:00.000Z" }, [
      { ...userEntry("u1", null, "first"), timestamp: "2026-01-01T00:00:01.000Z" },
      { ...userEntry("u2", "u1", "second"), timestamp: "2026-01-02T00:00:00.000Z" },
      { type: "title_change", id: "t1", parentId: "u2", title: "Renamed", timestamp: "2026-03-01T00:00:00.000Z" },
    ]);
    writeSessionFile(dir, "2026-01-02_b.jsonl", { id: "no-messages", cwd, timestamp: "2026-01-02T00:00:00.000Z" });
    const byId = new Map((await listAllSessions()).map((s) => [s.id, s]));
    assert.equal(byId.get("with-messages")?.lastMessageAt, "2026-01-02T00:00:00.000Z");
    assert.equal(byId.get("no-messages")?.lastMessageAt, undefined);
  });
});

// Rules/skills/memory injections land before the first user message and can
// exceed the 4 KiB list-scan prefix; the sidebar and auto-name need that text.
test("lists the first user message even when injected context precedes it beyond the scan prefix", async () => {
  await withAgentDir(async (dir) => {
    const injected = { type: "custom_message", customType: "rules", content: "r".repeat(20_000), display: false };
    writeSessionFile(dir, "2026-01-01_injected.jsonl", {
      id: "injected",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [injected, userEntry("u1", null, "Integrate and deploy"), assistantEntry("a1", "u1", "ok")]);
    // A torn line mentioning "user" must be skipped, not end the scan.
    const tornPath = writeSessionFile(dir, "2026-01-02_torn.jsonl", {
      id: "torn",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-02T00:00:00.000Z",
    }, [injected]);
    appendFileSync(tornPath, `{"type":"message","message":{"role":"user" torn\n${JSON.stringify(userEntry("u1", null, "after torn"))}\n`);
    writeSessionFile(dir, "2026-01-03_huge.jsonl", {
      id: "huge",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-03T00:00:00.000Z",
    }, [injected, userEntry("u1", null, "x".repeat(300_000))]);
    // No fixed read window: the scan reaches a user entry behind 300 KB of context.
    writeSessionFile(dir, "2026-01-04_deep.jsonl", {
      id: "deep",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-04T00:00:00.000Z",
    }, [...Array(15).fill(injected), userEntry("u1", null, "deep prompt")]);

    const byId = new Map((await listAllSessions()).map((s) => [s.id, s]));
    assert.equal(byId.get("injected")?.firstMessage, "Integrate and deploy");
    assert.equal(byId.get("torn")?.firstMessage, "after torn");
    // The list ships firstMessage for every session, so it stays bounded.
    assert.equal(byId.get("huge")?.firstMessage, "x".repeat(4096));
    assert.equal(byId.get("deep")?.firstMessage, "deep prompt");
  });
});

// Local fork: prefix assistant text must not shadow a real user message past
// the prefix (fallback runs AFTER the streaming scan), and a /skill: prompt
// deeper than any window still recovers its "User: " trailer.
test("prefers a user message past the prefix over prefix-only assistant text", async () => {
  await withAgentDir(async (dir) => {
    const injected = { type: "custom_message", customType: "rules", content: "r".repeat(20_000), display: false };
    writeSessionFile(dir, "2026-01-05_prefallback.jsonl", {
      id: "prefallback",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-05T00:00:00.000Z",
    }, [assistantEntry("a1", null, "prefilled"), injected, userEntry("u1", "a1", "real question")]);
    const skill = { type: "custom_message", customType: "skill-prompt", content: `${"s".repeat(80_000)}\nUser: find the bug` };
    writeSessionFile(dir, "2026-01-06_skilldeep.jsonl", {
      id: "skilldeep",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-06T00:00:00.000Z",
    }, [injected, skill]);
    const byId = new Map((await listAllSessions()).map((s) => [s.id, s]));
    assert.equal(byId.get("prefallback")?.firstMessage, "real question");
    assert.equal(byId.get("skilldeep")?.firstMessage, "find the bug");
  });
});

test("stops resolving a session path once the file is deleted", async () => {
  await withAgentDir(async (dir) => {
    const filePath = writeSessionFile(dir, "2026-01-01_doomed.jsonl", {
      id: "doomed",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "hello")]);

    assert.equal(await resolveSessionPath("doomed"), filePath);
    unlinkSync(filePath);
    // A stale cache hit here would make the agent routes spawn omp with
    // --resume against a missing file, silently creating a new session.
    assert.equal(await resolveSessionPath("doomed"), null);
    assert.equal(globalThis.__piSessionPathCache?.has("doomed"), false);
  });
});

test("loads sessions larger than the line-reader chunk without corrupting text", () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-large-"));
  const filePath = join(dir, "large.jsonl");
  // Multi-byte content and >1 MiB of it, so lines and characters both straddle
  // the reader's chunk boundaries.
  const count = 900;
  const lines = [JSON.stringify({
    type: "session",
    version: 3,
    id: "large",
    cwd: dir,
    timestamp: "2026-01-01T00:00:00.000Z",
  })];
  for (let i = 0; i < count; i++) {
    lines.push(JSON.stringify(userEntry(`u${i}`, i === 0 ? null : `u${i - 1}`, `${"あ".repeat(500)}${i}`)));
  }
  writeFileSync(filePath, `${lines.join("\n")}\n`);

  try {
    const entries = getSessionEntries(filePath);
    assert.equal(entries.length, count);
    assert.equal(entries[450].message.content, `${"あ".repeat(500)}450`);
    assert.equal(entries[count - 1].message.content, `${"あ".repeat(500)}${count - 1}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keeps forward and reverse session path caches in sync", async () => {
  const sessionId = "cache-test-session";
  const filePath = join(tmpdir(), "pi-web-cache-test", "..", "cache-test", "session.jsonl");

  cacheSessionPath(sessionId, filePath);
  try {
    assert.equal(
      await resolveSessionIdByPath(filePath),
      sessionId,
    );
  } finally {
    invalidateSessionPathCache(sessionId);
  }

  assert.equal(globalThis.__piSessionPathCache?.has(sessionId), false);
  assert.equal(globalThis.__piPathToSessionIdCache?.has(sessionPathKey(filePath)), false);
});

// The session-file walk cache keys on the sessions-root mtime, which does not
// change when a file is added inside an existing project subdirectory on some
// filesystems (Windows/NTFS). invalidateSessionListCache() must clear it so a
// brand-new session appears in the sidebar without a full app reload.
test("invalidateSessionListCache clears the session-file walk cache", async () => {
  await withAgentDir(async (dir) => {
    writeSessionFile(dir, "2026-01-01_first.jsonl", {
      id: "first",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "first")]);

    const before = await listAllSessions();
    assert.equal(before.some((s) => s.id === "first"), true);

    // Simulate the walk cache being populated; the root mtime does not change
    // when the new file lands inside the project subdirectory.
    writeSessionFile(dir, "2026-01-02_second.jsonl", {
      id: "second",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-02T00:00:00.000Z",
    }, [userEntry("u1", null, "second")]);

    // Without invalidation the stale walk cache would hide the new session.
    invalidateSessionListCache();
    const after = await listAllSessions();
    assert.equal(after.some((s) => s.id === "second"), true);
  });
});


test("task toolResults keep size-bounded details; other toolResults stay stripped", () => {
  const entries = [
    {
      type: "message",
      id: "t1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "task",
        content: [],
        details: {
          projectAgentsDir: "C:\work\agents",
          totalDurationMs: 360000,
          progress: [{ id: "Scout", agent: "scout", status: "running", task: "Map", tokens: 100, cost: 0.001 }],
          results: [{
            id: "Scout", agent: "scout", task: "Map", exitCode: 0, tokens: 999000, cost: 1.25,
            output: "x".repeat(5000),
            stderr: "err",
            aborted: false,
            resolvedModel: "m".repeat(5000),
            outputPath: "p".repeat(5000),
          }],
          async: { state: "completed", jobId: "Scout", type: "task", message: "x".repeat(10000) },
          agent: "a".repeat(5000),
        },
      },
    },
    {
      type: "message",
      id: "t2",
      parentId: "t1",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc2",
        toolName: "edit",
        content: [],
        details: { huge: "x".repeat(10000), patch: "the patch" },
      },
    },
  ];
  const context = buildSessionContext(entries);
  const taskMessage = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === "tc1");
  const editMessage = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === "tc2");
  assert.ok(taskMessage);
  const taskDetails = taskMessage.details ?? {};
  assert.ok(Array.isArray(taskDetails.results));
  assert.equal(taskDetails.results[0].tokens, 999000);
  // bulky output is not shipped to the client
  assert.equal("output" in taskDetails.results[0], false);
  assert.equal("stderr" in taskDetails.results[0], false);
  assert.equal(taskDetails.progress[0].id, "Scout");
  assert.equal(taskDetails.async.jobId, "Scout");
  // async is projected: extra payload fields never ride the response
  assert.equal("message" in taskDetails.async, false);
  // long scalar strings are truncated to the 240-char bound
  assert.equal(taskDetails.results[0].resolvedModel.length <= 241, true);
  assert.equal(taskDetails.results[0].outputPath.length <= 241, true);
  // agent is an allowlisted (truncated) field — present but bounded
  assert.equal(taskDetails.results[0].agent.length <= 241, true);
  // non-task details keep only the allowlisted patch/diff keys
  assert.deepEqual(editMessage.details, { patch: "the patch" });
});


test("message entries without a message object are skipped, not fatal", () => {
  // Imports and hand-edited files can contain type:"message" entries whose
  // `message` object is missing entirely. Every reader (context build, todo
  // phases, model inference) must skip them instead of throwing.
  const entries = [
    {
      type: "session",
      version: 3,
      id: "s1",
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/tmp",
    },
    {
      type: "message",
      id: "bad1",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
    },
    userEntry("u1", "bad1", "still readable"),
    {
      type: "message",
      id: "bad2",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: null,
    },
  ];

  const context = buildSessionContext(entries);
  assert.equal(context.messages.length, 1);
  assert.equal(context.messages[0].role, "user");
  assert.deepEqual(context.entryIds, ["u1"]);

  assert.doesNotThrow(() => getTodoPhasesFromEntries(entries, "u1"));
});



test("a client-message-entry journal attaches valid origin on the active branch only", async () => {
  await withAgentDir(async (dir) => {
    const origin = {
      v: 1, kind: "session", sentAt: "2026-11-15T12:41:00.000Z",
      session: {
        id: "source", name: "Source", hostId: "local", hostLabel: "This machine",
        tool: "send_to_session", delivery: "prompt",
      },
    };
    const journal = (id, parentId, entryId, clientMessageId, messageOrigin) => ({
      type: "custom", id, parentId, timestamp: "2026-01-01T00:00:01.000Z",
      customType: "client-message-entry",
      data: { clientMessageId, entryId, ...(messageOrigin === undefined ? {} : { origin: messageOrigin }) },
    });
    const forged = userEntry("root", null, "root");
    forged.message.origin = origin;
    const filePath = writeSessionFile(dir, "journal-correlation.jsonl", {
      id: "journal-correlation", cwd: dir, timestamp: "2026-01-01T00:00:00.000Z",
    }, [
      forged,
      userEntry("active", "root", "active"),
      journal("active-journal", "active", "active", "client-active", origin),
      userEntry("malformed", "active-journal", "malformed"),
      journal("malformed-journal", "malformed", "malformed", "client-malformed", { v: 2, kind: "session" }),
      { ...userEntry("inline", "malformed-journal", "inline"), clientMessageId: "client-inline" },
      userEntry("abandoned", "root", "abandoned"),
      journal("abandoned-journal", "abandoned", "abandoned", "client-abandoned", {
        ...origin, session: { ...origin.session, name: "Abandoned" },
      }),
    ]);
    const leaf = "inline";
    const expected = [
      ["root", undefined, undefined],
      ["active", "client-active", origin],
      ["malformed", "client-malformed", undefined],
      ["inline", "client-inline", undefined],
    ];
    const context = buildSessionContext(getSessionEntries(filePath), leaf);
    assert.deepEqual(context.messages.map((message, index) => [
      context.entryIds[index], message.clientMessageId, message.origin,
    ]), expected);
    assert.deepEqual([...context.persistedClientMessageIds].sort(), ["client-active", "client-inline", "client-malformed"]);
  });
});

// A session file that is NOT user-visible (metadata-only) must still be resolvable
// by id — resolveSessionPath feeds spawn --resume, export and archive, which run on
// the real file regardless of whether it earns a sidebar row. The visibility filter
// only hides rows; it must never hide a file from id→path resolution.
test("a metadata-only session is hidden from the list but still resolves by id", async () => {
  await withAgentDir(async (dir) => {
    const hiddenPath = writeSessionFile(dir, "2026-01-01_hidden.jsonl", {
      id: "hidden-id",
      cwd: dir,
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    const visiblePath = writeSessionFile(dir, "2026-01-02_visible.jsonl", {
      id: "visible-id",
      cwd: dir,
      timestamp: "2026-01-02T00:00:00.000Z",
    }, [userEntry("u1", null, "hello")]);

    const listed = await listAllSessions();
    assert.deepEqual(listed.map((s) => s.id).sort(), ["visible-id"], "only the real conversation is listed");
    assert.equal(await resolveSessionPath("hidden-id"), hiddenPath, "the hidden file still resolves by id");
    assert.equal(await resolveSessionPath("visible-id"), visiblePath);
  });
});
