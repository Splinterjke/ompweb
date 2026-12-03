import { apiErrorResponse, opErrorResponse, resolveHostOrError } from "@/lib/api-utils";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { LOCAL_HOST_ID } from "@/lib/hosts/registry";
import { WebRpcError, startNewRpcSession, type AgentSessionWrapper } from "@/lib/rpc-manager";
import { RpcCommandError } from "@/lib/omp/rpc-process";
import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { setSessionAdvisorEnabled } from "@/lib/session-preferences";
import { MAX_AGENT_COMMAND_REQUEST_BYTES } from "@/lib/image-attachments";
import { validateAgentImages } from "@/lib/image-attachments";
import { PoolStartError, startPooledSession } from "@/lib/hosts/pool-starts";
import { HostOpError } from "@/lib/hosts/link-protocol";
import { isRecord } from "@/lib/type-guards";

function newSessionErrorResponse(error: unknown) {
  if (error instanceof PoolStartError) {
    return Response.json({ error: error.message, code: error.code, sessionId: error.sessionId, hostId: error.hostId, cwd: error.cwd, delivery: error.delivery }, { status: error.status });
  }
  if (error instanceof RequestBodyTooLargeError) {
    return Response.json({ error: "New session request is too large", code: "request_too_large" }, { status: 413 });
  }
  if (error instanceof SyntaxError) {
    return Response.json({ error: "Invalid JSON request body", code: "invalid_json" }, { status: 400 });
  }
  // host_offline falls through to apiErrorResponse: 503 {hostOffline: true}.
  if ((error instanceof WebRpcError && error.code !== "host_offline") || error instanceof RpcCommandError) {
    return Response.json(
      { error: error.message, code: error instanceof WebRpcError ? error.code : (error.code ?? "rpc_command_failed") },
      { status: 400 },
    );
  }
  return apiErrorResponse(error);
}
// Pooled creation carries creationId/poolId/projectId, never physical host/cwd.
// Standalone creation keeps its existing checked host-local cwd and cleanup.
export async function POST(req: Request) {
  let spawnedSession: AgentSessionWrapper | undefined;
  // Surfaced on a 503 so a dropped host link lets the client open the session
  // the host may still be running instead of starting a second one.
  let spawnedSessionId: string | undefined;
  try {
    const body = await parseJsonWithinLimit<{ cwd?: string; hostId?: unknown; [key: string]: unknown }>(req, MAX_AGENT_COMMAND_REQUEST_BYTES);
    if (!isRecord(body)) return Response.json({ error: "A session request object is required", code: "invalid_request" }, { status: 400 });
    const { cwd: requestedCwd, hostId, poolId, projectId, creationId, ref, ...command } = body;
    delete command.intentHash;
    if (Object.hasOwn(command, "uploadProofs") || Object.hasOwn(command, "uploads")) {
      return Response.json({ error: "Files attach only to an existing session", code: "invalid_uploads" }, { status: 400 });
    }
    const pooled = poolId !== undefined || projectId !== undefined || creationId !== undefined || ref !== undefined;
    if (pooled && (hostId !== undefined || requestedCwd !== undefined || typeof poolId !== "string" || typeof projectId !== "string" || typeof creationId !== "string" || (ref !== undefined && typeof ref !== "string"))) {
      return Response.json({ error: "Pool creation requires creationId, poolId and projectId, without hostId or cwd", code: "invalid_pool_target" }, { status: 400 });
    }

    const { provider, modelId, toolNames, thinkingLevel, advisor, name, ...promptCommand } = command as { provider?: string; modelId?: string; toolNames?: string[]; thinkingLevel?: string; advisor?: boolean; name?: string; [key: string]: unknown };
    // A fresh child owns the id it receives from omp. Never forward a stale or
    // forged request id into its first command, where it could target another
    // session after a reconnect.
    delete promptCommand.sessionId;
    if (typeof promptCommand.type !== "string" || !promptCommand.type.trim()) {
      return Response.json({ error: "command type is required", code: "command_type_required" }, { status: 400 });
    }
    if ([provider, modelId, thinkingLevel, name].some((value) => value !== undefined && (typeof value !== "string" || !value.trim()))
      || (toolNames !== undefined && (!Array.isArray(toolNames) || toolNames.some((value) => typeof value !== "string" || !value.trim())))
      || (advisor !== undefined && typeof advisor !== "boolean")
      || (promptCommand.message !== undefined && typeof promptCommand.message !== "string")) {
      return Response.json({ error: "Invalid session initialization fields", code: "invalid_creation_intent" }, { status: 400 });
    }
    const imageError = validateAgentImages(promptCommand.images);
    if (imageError) return Response.json({ error: imageError, code: "invalid_images" }, { status: 400 });

    const initialize = async (session: AgentSessionWrapper, preserveUnknownDelivery: boolean) => {
      if (provider && modelId) await session.send({ type: "set_model", provider, modelId }, { preserveUnknownDelivery });
      if (thinkingLevel) await session.send({ type: "set_thinking_level", level: thinkingLevel }, { preserveUnknownDelivery });
      if (name) await session.send({ type: "set_session_name", name }, { preserveUnknownDelivery });
      if (promptCommand.type === "ensure_session") return null;
      return session.send(promptCommand, { preserveUnknownDelivery });
    };
    const preparing = promptCommand.type !== "ensure_session" || !!(provider && modelId) || !!thinkingLevel || !!name;

    if (pooled) {
      // The hash is derived here from every effectful field, including unknown command options.
      const intent = { ...promptCommand, provider, modelId, toolNames, thinkingLevel, advisor, name };
      const result = await startPooledSession({ creationId: creationId as string, poolId: poolId as string, projectId: projectId as string, ...(ref === undefined ? {} : { ref: ref as string }), intent }, async (host, prepared, id, onStarted) => {
        const started = await startNewRpcSession(host, prepared.cwd, toolNames, advisor === true, preparing, id);
        if (!started.ok) throw new HostOpError(started.status, started.code, started.error);
        const { session, realSessionId } = started.value;
        setSessionAdvisorEnabled(realSessionId, advisor === true);
        await onStarted(realSessionId);
        const run = () => initialize(session, true);
        return { sessionId: realSessionId, data: await (preparing ? session.withPendingCommand(run, true) : run()) };
      });
      return Response.json({ success: true, ...result });
    }

    if (!requestedCwd || typeof requestedCwd !== "string") {
      return Response.json({ error: "cwd is required", code: "cwd_required" }, { status: 400 });
    }
    const target = resolveHostOrError(hostId);
    if ("response" in target) return target.response;
    // Enforce workspace authorization before spawning: a caller may only start
    // a session in a directory that is already an allowed root (registered via
    // /api/cwd/validate, /api/projects, an existing session's cwd/projectRoot, or
    // an explicit allowFileRoot). This prevents spawning into arbitrary absolute
    // paths that were never browsed/validated. The allowlist holds this
    // machine's paths, so a remote cwd is checked by that host instead.
    if (target.host.id === LOCAL_HOST_ID) {
      const allowedRoots = await getAllowedFileRoots();
      if (!isExistingFilePathAllowed(requestedCwd, allowedRoots)) {
        return Response.json({ error: "Access denied", code: "access_denied" }, { status: 403 });
      }
    }
    const started = await startNewRpcSession(target.host, requestedCwd, toolNames, advisor === true, preparing);
    if (!started.ok) return opErrorResponse(started);
    const { session, realSessionId } = started.value;
    setSessionAdvisorEnabled(realSessionId, advisor === true);
    spawnedSession = session;
    spawnedSessionId = realSessionId;
    try {
      const run = async () => Response.json({ success: true, sessionId: realSessionId, data: await initialize(session, false) });
      return await (preparing ? session.withPendingCommand(run, true) : run());
    } catch (error) {
      if (error instanceof WebRpcError && error.code === "host_offline") {
        return Response.json({ error: error.message, code: error.code, hostOffline: true, delivery: error.delivery, sessionId: realSessionId }, { status: 503 });
      }
      await session.destroyAndWait();
      throw error;
    }
  } catch (error) {
    // The link dropped: the first command may be running there, so the wrapper
    // stays for the reconnect (and disposing it would wait for the link). Its
    // id lets the client open it instead of starting a second session.
    if (error instanceof WebRpcError && error.code === "host_offline") {
      return Response.json(
        { error: error.message, code: error.code, hostOffline: true, delivery: error.delivery, ...(spawnedSessionId ? { sessionId: spawnedSessionId } : {}) },
        { status: 503 },
      );
    }
    // Setup runs after spawn (model/thinking/first prompt) can fail. Leaving
    // that brand-new child alive creates an orphan with no owner and can keep
    // its session file or database lock around for the next retry.
    await spawnedSession?.destroyAndWait().catch(() => {});
    return newSessionErrorResponse(error);
  }
}
