import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { after, afterEach, beforeEach } from "node:test";
import React, { act } from "react";
const { cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react/pure.js");
const { default: userEvent } = await import("@testing-library/user-event");

const { ChatInput } = await import("./ChatInput.tsx");
const { clearDraft, getDraft } = await import("@/lib/draft-store");

// jsdom ships neither matchMedia nor object URLs, and Node no FileReader; the
// composer touches all three when a draft or an image attachment is edited.
// setup-dom.mjs tears the DOM globals back down after this file's tests, so
// hold the window reference now and restore only what this file replaces.
const domWindow = window;
const previousMatchMedia = domWindow.matchMedia;
const previousFileReader = globalThis.FileReader;
URL.createObjectURL = () => `blob:btw-${Math.random().toString(36).slice(2)}`;
URL.revokeObjectURL = () => {};
class TestFileReader {
  result = null;
  error = null;
  onload = null;
  onerror = null;

  readAsDataURL(blob) {
    setTimeout(() => {
      blob
        .arrayBuffer()
        .then((buffer) => {
          this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString("base64")}`;
          this.onload?.();
        })
        .catch((error) => {
          this.error = error;
          this.onerror?.(error);
        });
    }, 0);
  }
}

beforeEach(() => {
  domWindow.matchMedia = (media) => ({ media, matches: false, addEventListener() {}, removeEventListener() {} });
  // Typing "/" opens the slash menu, which scrolls its active row into view.
  domWindow.HTMLElement.prototype.scrollIntoView = () => {};
  globalThis.FileReader = TestFileReader;
});
afterEach(() => {
  cleanup();
  clearDraft("btw-draft");
  localStorage.clear();
});
after(() => {
  if (previousMatchMedia) domWindow.matchMedia = previousMatchMedia;
  else delete domWindow.matchMedia;
  if (previousFileReader) globalThis.FileReader = previousFileReader;
  else delete globalThis.FileReader;
  delete domWindow.HTMLElement.prototype.scrollIntoView;
});

/** Pump timers inside act() until `done()` or the budget is spent. */
async function pump(done = () => false, attempts = 200) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    if (done()) return;
  }
}

/** Every way the composer can hand text to the agent, recorded by name. */
function renderComposer(props) {
  const calls = [];
  const record = (name) => (...args) => { calls.push([name, args[0]]); return name === "onSend" ? { status: "accepted" } : undefined; };
  const ref = React.createRef();
  render(React.createElement(ChatInput, {
    ref,
    draftKey: "btw-draft",
    onAbort() {},
    isStreaming: false,
    onSend: record("onSend"),
    onSteer: record("onSteer"),
    onFollowUp: record("onFollowUp"),
    onBuiltinCommand: async (text) => { calls.push(["onBuiltinCommand", text]); return { handled: true }; },
    ...props,
  }));
  return { calls, ref };
}

async function submitText(text) {
  const textbox = screen.getByRole("textbox");
  await act(async () => { fireEvent.change(textbox, { target: { value: text } }); });
  await act(async () => { fireEvent.keyDown(textbox, { key: "Enter" }); });
}

for (const isStreaming of [false, true]) {
  test(`/btw goes to the side-question command, never the agent, ${isStreaming ? "while a run streams" : "when idle"}`, async () => {
    const { calls } = renderComposer({ isStreaming });
    await submitText("/btw what is 2+2");
    await pump(() => calls.length > 0, 100);
    assert.deepEqual(calls, [["onBuiltinCommand", "/btw what is 2+2"]]);
    await pump(() => screen.getByRole("textbox").value === "", 100);
    assert.equal(screen.getByRole("textbox").value, "");
  });
}

for (const behavior of ["queue", "steer"]) {
  test(`/btw offers Send during a run regardless of the ${behavior} preference`, async () => {
    localStorage.setItem("omp-web:submit-during-run", behavior);
    const user = userEvent.setup();
    const { calls } = renderComposer({ isStreaming: true });
    await user.type(screen.getByRole("textbox"), "/btw what is 2+2");
    await user.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => assert.deepEqual(calls, [["onBuiltinCommand", "/btw what is 2+2"]]));
    await waitFor(() => assert.equal(screen.getByRole("textbox").value, ""));
  });
}

test("without builtin dispatch, /btw during a run keeps the Queue button and queues as ordinary text", async () => {
  localStorage.setItem("omp-web:submit-during-run", "queue");
  const user = userEvent.setup();
  const { calls } = renderComposer({ isStreaming: true, onBuiltinCommand: undefined });
  await user.type(screen.getByRole("textbox"), "/btw what is 2+2");
  assert.equal(screen.queryByRole("button", { name: "Send", exact: true }), null);
  await user.keyboard("{Enter}");
  await waitFor(() => assert.deepEqual(calls, [["onFollowUp", "/btw what is 2+2"]]));
});

test("/btw with an attachment is refused and keeps the draft and the attachment", async () => {
  const { calls, ref } = renderComposer({ isStreaming: false });
  await act(async () => {
    ref.current.addFiles([new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" })]);
  });
  // The attachment must land in the draft before the refusal is meaningful:
  // the read goes through the modeled FileReader on a macrotask.
  await pump(() => (getDraft("btw-draft")?.images.length ?? 0) > 0);
  assert.equal(getDraft("btw-draft")?.images.length, 1);
  await submitText("/btw what is this");
  await pump(() => calls.length > 0, 20);
  assert.deepEqual(calls, []);
  assert.equal(screen.getByRole("textbox").value, "/btw what is this");
  assert.equal(getDraft("btw-draft")?.images.length, 1);
});

test("slash palette keeps /btw available during a streaming run", async () => {
  const user = userEvent.setup();
  renderComposer({ isStreaming: true });
  await user.type(screen.getByRole("textbox"), "/bt");
  await waitFor(() => assert.ok(screen.getByText("/btw")));
});

test("/btw Send button refuses pending uploads immediately with the attachment error", async () => {
  const user = userEvent.setup();
  const { calls, ref } = renderComposer({ isStreaming: true });
  // Attach an uploading file (20 MB exceeds inline text limit -> staged upload).
  await act(async () => {
    ref.current.addFiles([new File([new Uint8Array(6 * 1024 * 1024)], "big.bin", { type: "application/octet-stream" })]);
  });
  await user.type(screen.getByRole("textbox"), "/btw what is this");
  const sendBtn = screen.getByRole("button", { name: "Send", exact: true });
  assert.equal(sendBtn.disabled, false);
  await user.click(sendBtn);
  assert.deepEqual(calls, []);
  assert.equal(screen.getByRole("textbox").value, "/btw what is this");
});
