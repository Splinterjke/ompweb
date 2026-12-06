import { apiErrorResponse, hostOfflineResponse, resolveSessionHostOr404 } from "@/lib/api-utils";
import { startRpcSession, getRpcSession, getRpcSessionKeys, resetAgentToolChainDepth, WebRpcError, type AgentSessionWrapper } from "@/lib/rpc-manager";
import { sessionSpawnTarget } from "@/lib/hosts/session-index";
import { RpcCommandError } from "@/lib/omp/rpc-process";
import { RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { modelSwitchRepairBinding, parseSessionStartupBinding } from "@/lib/session-model-check";
import { attachUploads, forgetUploads, takeUploads, type OutboxUploadReceipt } from "@/lib/uploads";
import { runOutboxCommand } from "@/lib/message-outbox";
import { readClientMessageIds } from "@/lib/client-message-ids";
import { reconcileOutboxHandoffs } from "@/lib/outbox-handoff";
import type { MessageOrigin } from "@/lib/message-origin";

// Commands that ride whatever child is alive and never spawn or replace one:
// keystroke predictions, and the side-question reads/cancel omp-web sends in
// the background (SSE connect, reconcile). Without a live process there is no
// ghost text, no running side question and nothing to cancel, so the reply is
// known without omp. Asking (`btw`) and opening the history start omp first.
export const NO_SPAWN_REPLIES: Record<string, unknown> = {
  predict_word: { suffix: null },
  predict_word_feedback: null,
  get_btw_history: { records: [] },
  btw_cancel: { cancelled: false },
  // Goal reads are silent background refreshes (SSE open, reconcile poll).
  // With no live child the session has no web-visible goal: a goal restored
  // from disk surfaces on the first run (the wrapper is then alive for the
  // next refresh). Mutating goal ops must NEVER be here — they would return
  // a fake success without touching any session.
  goal_get: { goal: null },
};

// Live diagnostics of a skill-resolving omp. A saved or exited session has none,
// and resuming a full child (MCP, LSP) just to answer a read-only inspection or
// flip one setting is not what the click asked for: with no live wrapper these
// answer 409 instead of starting omp, and a live idle child is never replaced
// because the advisor flag differs.
const LIVE_SESSION_ONLY = new Set(["get_skill_diagnostics", "set_skill_startup_diagnostics"]);

/** omp-web's own failures carry a stable code the client can localize; omp's
 * errors stay opaque English text. */
export function commandErrorResponse(error: unknown): Response {
  if (error instanceof RequestBodyTooLargeError) {
    return Response.json({ error: "Agent command is too large", code: "request_too_large" }, { status: 413 });
  }
  if (error instanceof SyntaxError) {
    return Response.json({ error: "Invalid JSON request body", code: "invalid_json" }, { status: 400 });
  }
  // host_offline falls through to apiErrorResponse: 503 {hostOffline: true}.
  if (error instanceof WebRpcError && error.code !== "host_offline") {
    return Response.json(
      { error: error.message, code: error.code, ...(error.data !== undefined ? { data: error.data } : {}) },
      { status: error.code === "thinking_level_timeout" ? 504 : 400 },
    );
  }
  if (error instanceof RpcCommandError) {
    return Response.json({ error: error.message, code: error.code ?? "rpc_command_failed" }, { status: 400 });
  }
  return apiErrorResponse(error);
}

/** Commands that carry a message into the conversation. */
const HUMAN_MESSAGE_COMMANDS = new Set(["prompt", "steer", "follow_up"]);

declare global {
  var __ompSendFences: Map<string, Promise<void>> | undefined;
}

// globalThis, like the rpc-manager registry: survives a `bun --hot` re-evaluation.
function sendFences(): Map<string, Promise<void>> {
  return (globalThis.__ompSendFences ??= new Map());
}

/** Everything POST /api/agent/[id] does once the body is parsed; shared with
 * the browser socket. `owner`: the caller's web session (lib/web-auth.ts
 * `requestOwner`), whose uploads a prompt may attach. Never throws: failures
 * become `commandErrorResponse`. */
export async function runAgentCommand(id: string, body: unknown, advisor: boolean, owner: string, trustedUploads?: OutboxUploadReceipt[], trustedOrigin?: MessageOrigin): Promise<Response> {
  let release = () => {}; // frees this command's send fence; idempotent
  try {
    const command = body as { type?: unknown; [key: string]: unknown } | null;
    if (typeof command?.type !== "string" || !command.type.trim()) {
      return Response.json({ error: "command type is required", code: "command_type_required" }, { status: 400 });
    }
    const type = command.type;
    if (command.origin !== undefined) {
      return Response.json({ error: "Message origin is server-owned.", code: "origin_not_allowed" }, { status: 400 });
    }
    // Held messages: stored and answered here; the outbox's dispatcher sends them to omp (lib/message-outbox.ts).
    if (type === "outbox_add" || type === "outbox_remove" || type === "outbox_scope") return await runOutboxCommand(id, command, advisor, owner);
    // Optional spawn-time binding ({ modelOverride } rebinds an unrestorable
    // saved model, { forceModelCheck } skips the pre-flight; a bare set_model
    // carries its own rebind). omp must never see it: it is stripped before
    // the command is forwarded.
    const startup = parseSessionStartupBinding(command.startup) ?? modelSwitchRepairBinding(command);
    delete command.startup;
    if (type === "get_client_message_status") {
      const ids = readClientMessageIds(command.clientMessageIds);
      if (!ids) return Response.json({ error: "clientMessageIds must contain 1 to 32 unique valid IDs", code: "invalid_client_message_ids" }, { status: 400 });
      return Response.json({ success: true, data: await reconcileOutboxHandoffs(id, ids) });
    }
    // Attached files go to the session's host first; nothing reaches omp when one fails (spec U3).
    const uploads = takeUploads(command, owner, trustedUploads);
    // Hold later wrapper selection as well as dispatch behind attachment preparation, so an
    // advisor toggle cannot replace the child and a Stop cannot overtake the preparing prompt.
    // A moved session answers to several ids: a command through any of them waits.
    const held = getRpcSessionKeys(id).flatMap((key) => sendFences().get(key) ?? []);
    const prior = held.length ? Promise.all(held).then(() => {}) : undefined;
    if (uploads) {
      const gate = new Promise<void>((resolve) => (release = resolve));
      const fence = prior ? prior.then(() => gate) : gate;
      sendFences().set(id, fence);
      void fence.then(() => {
        if (sendFences().get(id) === fence) sendFences().delete(id);
      });
    }
    if (prior) await prior;
    // A message with no server-authored origin was written by a person (#591): it ends the
    // agent-tool chain the session was part of. Only once omp accepted it; a refusal changes nothing.
    const fromPerson = !trustedOrigin && HUMAN_MESSAGE_COMMANDS.has(type);
    const send = async (session: AgentSessionWrapper) => {
      const options = type === "set_thinking_level" || type === "cycle_thinking_level"
        ? { preserveUnknownDelivery: true, origin: trustedOrigin }
        : trustedOrigin ? { origin: trustedOrigin } : undefined;
      if (!uploads) {
        const result = await session.send(command, options);
        if (fromPerson) resetAgentToolChainDepth(id, session.sessionId);
        return result;
      }
      return session.withPendingCommand(async () => {
        let sending: Promise<unknown>;
        try {
          await attachUploads(uploads.ids, owner, session, command, uploads.receipts);
          sending = session.send(command, options);
        } finally {
          release();
        }
        const result = await sending;
        if (uploads) forgetUploads(uploads.ids, owner, uploads.receipts);
        if (fromPerson) resetAgentToolChainDepth(id, session.sessionId);
        return result;
      });
    };

    // Fast path: already-running session. --advisor is a spawn-time flag with
    // no runtime RPC, so a toggle that now differs from the live child's spawn
    // flag must replace an idle child to take effect; busy children keep
    // running and pick the flag up at the next natural respawn.
    const existing = getRpcSession(id);
    let resumeId = id;
    let resumeHost: AgentSessionWrapper["host"] | undefined;
    const noSpawnKey =
      type === "goal" ? (command.op === "get" ? "goal_get" : undefined) : Object.hasOwn(NO_SPAWN_REPLIES, type) ? type : undefined;
    const liveOnly = LIVE_SESSION_ONLY.has(type);
    if (existing?.isAlive()) {
      if (noSpawnKey || liveOnly || (existing.adopted && !existing.hostOwnedLifecycle)
        || existing.advisorSpawned === (advisor === true || existing.launchAdvisor === true) || existing.isRunning() || existing.isEditingHistory()) {
        const result = await send(existing);
        return Response.json({ success: true, data: result });
      }
      // Disposing a child behind a down link would wait for the link to return.
      const offline = hostOfflineResponse(existing.host);
      if (offline) return offline;
      resumeId = existing.sessionId;
      resumeHost = existing.host;
      if (!existing.hostOwnedLifecycle) await existing.destroyAndWait("advisor", true);
    }
    if (noSpawnKey) return Response.json({ success: true, data: NO_SPAWN_REPLIES[noSpawnKey] });
    if (liveOnly) {
      return Response.json(
        { error: "Skill diagnostics require a running session", code: "skill_diagnostics_unavailable" },
        { status: 409 },
      );
    }

    const resolved = resumeHost ? { host: resumeHost } : await resolveSessionHostOr404(resumeId);
    if ("response" in resolved) return resolved.response;
    const { host } = resolved;
    const offline = hostOfflineResponse(host);
    if (offline) return offline;
    const target = await sessionSpawnTarget(resumeId, host);
    if (!target) return Response.json({ error: "Session not found", code: "session_not_found" }, { status: 404 });

    // A cold set_model must reach omp before the saved model is restored:
    // spawning with only --resume lets omp exit on an unrestorable saved
    // model before the RPC below ever runs (#277). The startup binding (or a
    // bare set_model's own rebind) carries the requested model into `--model`,
    // so the spawn is already bound and omp skips that restore check. Live
    // children never reach this path (they take the fast path above), and any
    // other command keeps the previous spawn behavior.
    const { session } = await startRpcSession(id, target.sessionFile, target.cwd, undefined, advisor, target.recordedCwd, startup, host, true);
    // This command inherits the open's preparation lease, so the shared child cannot idle out before it is sent.
    return await session.withPendingCommand(async () => {
      if (startup?.modelOverride && type === "set_model") {
        // Try the normal RPC first: when it succeeds it also records the new
        // model in the session, so later spawns restore it without an override.
        // But in omp 18.12.6 set_model can fail spuriously with "Model not
        // found" for a catalog model whose provider has no credentials
        // configured, even though the spawn already bound it. In that case the
        // switch itself succeeded — verify from live state and report success
        // rather than a false failure. A mismatch (e.g. an omp without --model
        // precedence) rethrows the RPC error, so a real failure still surfaces.
        try {
          const result = await session.send(command);
          return Response.json({ success: true, data: result });
        } catch (error) {
          const state = (await session.send({ type: "get_state" })) as {
            model?: { id?: unknown; provider?: unknown };
          } | null;
          if (state?.model?.provider === command.provider && state?.model?.id === command.modelId) {
            return Response.json({ success: true, data: { id: command.modelId, provider: command.provider } });
          }
          throw error;
        }
      }
      const result = await send(session);
      return Response.json({ success: true, data: result });
    }, true);
  } catch (error) {
    return commandErrorResponse(error);
  } finally {
    release();
  }
}
