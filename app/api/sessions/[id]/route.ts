import { closeSync, openSync, readFileSync, readdirSync, readSync, statSync } from "fs";
import * as fsRuntime from "fs";
import { dirname, join } from "path";
import {
  deleteSessionFileWithArtifacts,
  MAX_SESSION_LOAD_BYTES,
  parseTitleSlotLine,
  setSessionTitle,
  writeSessionFileAtomicSync,
} from "@/lib/omp/session-files";
import {
  buildSessionContext,
  invalidateSessionListCache,
  invalidateSessionPathCache,
  readSessionHeader,
  resolveParentSessionId,
  resolveSessionIdByPath,
  resolveSessionPath,
} from "@/lib/session-reader";
import { apiErrorResponse, hostOfflineResponse, opErrorResponse, resolveSessionHostOr404 } from "@/lib/api-utils";
import { sessionPathKey } from "@/lib/paths";
import { HostOpError } from "@/lib/hosts/link-protocol";
import { LOCAL_HOST_ID } from "@/lib/hosts/registry";
import { getHost } from "@/lib/hosts/hub";
import { hostForSessionId, invalidateHostSessionList, listSessionsAllHosts } from "@/lib/hosts/session-index";
import type { SessionReadValue } from "@/lib/hosts/session-ops";
import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { clearExitedRpcSession, getLiveRpcSessionIds, getRpcSession, getRunningRpcSessions, WebRpcError } from "@/lib/rpc-manager";
import { forgetSessionReplacementMappings } from "@/lib/message-outbox";
import { removeSessionWatches } from "@/lib/github/watch-store";
import { RpcCommandError, RpcCommandTimeoutError } from "@/lib/omp/rpc-process";
import { forgetSessionPins, placeSessionPin, SessionPinLimitError, setSessionPinned } from "@/lib/session-pin-registry";

/** Session-level failures a client retries instead of treating the request as
 *  applied: omp is busy, restarting or was reset, and the session keeps going.
 *  `session_slow` and `session_state_timeout` are the codes the wrapper and the
 *  `get_state` dispatch use for "the completion is unknown"; this route answers
 *  its own `RpcCommandTimeoutError` with `session_slow` below, and accepts the
 *  rest from any wrapper that raises them, so a client sees one stable name. */
const RETRIABLE_SESSION_CODES: Record<string, true> = {
  session_slow: true,
  session_state_timeout: true,
  session_restarting: true,
  session_unresponsive: true,
};

/** Stable, client-safe error body for the catch-all handlers: a WebRpcError
 *  fence (e.g. a live history edit holding the session) keeps its 409; every
 *  other error goes through the generic stable-body mapper. */
function sessionsErrorResponse(error: unknown): Response {
  if (error instanceof WebRpcError && error.code === "session_busy") {
    return Response.json({ error: error.message, code: error.code }, { status: 409 });
  }
  // omp is busy, restarting or was reset — not gone: the session keeps running,
  // so a client retries instead of treating the rename as applied.
  if (error instanceof WebRpcError && RETRIABLE_SESSION_CODES[error.code]) {
    return Response.json({ error: error.message, code: error.code }, { status: 503 });
  }
  // A command timeout leaves the completion unknown. Nothing was written here
  // and the child still owns the file, so the client retries and re-reads the
  // title instead of assuming the rename stuck.
  if (error instanceof RpcCommandTimeoutError) {
    return Response.json(
      { error: "The session did not confirm the change in time. It keeps running — retry shortly.", code: "session_slow" },
      { status: 503 },
    );
  }
  if (error instanceof RequestBodyTooLargeError) {
    return Response.json({ error: "Request body is too large", code: "request_too_large" }, { status: 413 });
  }
  if (error instanceof SyntaxError) {
    return Response.json({ error: "Invalid JSON request body", code: "invalid_json" }, { status: 400 });
  }
  // A host link failure keeps its status: 503 offline, 504 timeout. A live
  // wrapper whose link dropped answers 503 `{hostOffline: true}` plus its
  // `delivery` ("refused": nothing left this server).
  if (error instanceof HostOpError || (error instanceof WebRpcError && error.code === "host_offline")) return apiErrorResponse(error);
  if (error instanceof SessionPinLimitError) {
    return Response.json({ error: error.message, code: error.code }, { status: 409 });
  }
  console.error("[api/sessions]", error);
  // Every other typed error keeps its own stable code through the generic
  // mapper, so clients branch on the failure class instead of parsing the
  // message.
  return apiErrorResponse(error);
}

/** `?meta=1` against a daemon that predates the option: it ignores `meta` and
 *  answers the full transcript. Derive the navigation shape from it — the same
 *  context supplies the branch metadata — so the client never receives the
 *  second copy. `lastMessageAt` stays absent: that daemon never scanned it. */
function navigationShape(value: SessionReadValue): SessionReadValue {
  if (!value.context) return value;
  return {
    ...value,
    info: {
      ...value.info,
      model: value.context.model,
      thinkingLevel: value.context.thinkingLevel,
      observedThinkingLevel: value.context.observedThinkingLevel,
      configuredThinkingLevel: value.context.configuredThinkingLevel,
    },
    context: null,
  };
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const resolved = await resolveSessionHostOr404(id);
    if ("response" in resolved) return resolved.response;

    const searchParams = new URL(req.url).searchParams;
    const meta = searchParams.get("meta") === "1";
    const includeState = searchParams.has("includeState");
    const deferThinking = searchParams.has("deferThinking");
    const deferToolResultImages = searchParams.has("deferMedia");
    // `?includeState=alive` opts into the split liveness shape; every other
    // value (including bare `?includeState`) keeps the historical meaning.
    const stateAlive = searchParams.get("includeState") === "alive";
    const read = await resolved.host.sessionOps.readSession(id, { deferThinking, deferMedia: deferToolResultImages, meta });
    if (!read.ok) {
      // omp does not create the session file until the first assistant message
      // commits, so a live web-owned session (e.g. its first turn still running)
      // can have no file yet — on a linked host, none there. A live wrapper
      // proves the session exists — answer with an empty transcript instead of a
      // 404 so the client can attach its event stream and show the running
      // state; a 404 would leave the UI frozen (no running indicator, no
      // streaming) until a manual refresh.
      const live = getRpcSession(id);
      if (read.code === "session_not_found" && live?.isAlive() && live.host === resolved.host) {
        const now = new Date().toISOString();
        let agent: { running: boolean; alive?: boolean; state?: unknown } | undefined;
        if (includeState) {
          try {
            const state = await live.send({ type: "get_state" });
            if (live.isAlive()) {
              agent = stateAlive ? { running: live.isRunning(), alive: true, state } : { running: true, state };
            } else {
              agent = stateAlive ? { running: false, alive: false } : { running: false };
            }
          } catch {
            // Leave agent unset; the session payload is still valid without it.
          }
        }
        return Response.json({
          sessionId: id,
          filePath: "",
          info: {
            path: "",
            id,
            cwd: live.cwd,
            created: now,
            modified: now,
            messageCount: 0,
            firstMessage: "(no messages)",
          },
          leafId: null,
          tree: [],
          context: buildSessionContext([], null, { deferThinking, deferToolResultImages }),
          ...(agent ? { agent } : {}),
        });
      }
      return opErrorResponse(read);
    }
    // A daemon that predates `meta` ignores the option and answers the full
    // transcript; derive the navigation shape here so the client never gets it.
    const value = meta ? navigationShape(read.value) : read.value;

    // ?includeState=1 inlines the wrapper's live agent state (same shape as
    // GET /api/agent/[id]) so the client's post-turn refresh is one request
    // instead of two. On a get_state failure the field is omitted entirely —
    // callers treat a missing `agent` as "fetch it separately".
    //
    // The historical shape says `running: true` for any live wrapper, idle
    // included (that is what /api/agent and /state answer). The idle/running
    // split is opt-in (`?includeState=alive`), so an existing caller keeps its
    // meaning: `running` there is the child's liveness, not a turn in flight.
    let agent: { running: boolean; alive?: boolean; state?: unknown } | undefined;
    if (includeState) {
      const rpc = getRpcSession(id);
      if (rpc?.isAlive()) {
        try {
          const state = await rpc.send({ type: "get_state" });
          // The child can exit between its reply and this line: its state is
          // stale then, so answer the not-live shape instead of reporting it.
          if (rpc.isAlive()) {
            agent = stateAlive
              ? { running: rpc.isRunning(), alive: true, state }
              : { running: true, state };
          } else {
            agent = stateAlive ? { running: false, alive: false } : { running: false };
          }
        } catch {
          // Leave agent unset; the session payload is still valid without it.
        }
      } else {
        agent = stateAlive ? { running: false, alive: false } : { running: false };
      }
    }

    // ?meta=1 is the navigation shape: the tree and leaf the native client
    // reads from this route, without a second transcript copy. `context` is
    // omitted entirely (not null) so clients keyed on its presence keep their
    // historical shape; the transcript comes from /api/sessions/[id]/context.
    const { context, ...navigation } = value;
    return Response.json({
      sessionId: id,
      ...navigation,
      ...(context ? { context } : {}),
      ...(agent ? { agent } : {}),
    });
  } catch (error) {
    return sessionsErrorResponse(error);
  }
}

// PATCH /api/sessions/[id]  body: { name?: string, pinned?: boolean, pinBefore?: string | null } (name or pinned)
// pinBefore (with pinned: true only) places the pin just before that pinned
// session, or last when null, moving it if it is already pinned.
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const body = await parseJsonWithinLimit<{ name?: unknown; pinned?: unknown; pinBefore?: unknown }>(req, 64 * 1024);
    const pinned = body.pinned;
    if (pinned !== undefined && typeof pinned !== "boolean") {
      return Response.json({ error: "pinned must be a boolean", code: "invalid_session_pinned" }, { status: 400 });
    }
    const rawPinBefore = body.pinBefore;
    const pinBefore = rawPinBefore === null || typeof rawPinBefore === "string" ? rawPinBefore : undefined;
    if (rawPinBefore !== undefined && (pinned !== true || pinBefore === undefined || pinBefore === "" || (pinBefore?.length ?? 0) > 256)) {
      return Response.json({ error: "pinBefore must be a session id or null, sent with pinned: true", code: "invalid_session_pin_before" }, { status: 400 });
    }
    // name is optional only in a pin-only request.
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (body.name !== undefined || pinned === undefined) {
      if (!name) return Response.json({ error: "name is required", code: "session_name_required" }, { status: 400 });
    }
    if (pinned !== undefined) {
      // Unpinning always succeeds so a stale pin can be cleared; pinning needs
      // a session that exists (on any host, or live before its first flush).
      if (pinned) {
        const resolved = await resolveSessionHostOr404(id);
        if ("response" in resolved) return resolved.response;
        const existing = new Set([id, ...(await listSessionsAllHosts()).map((s) => s.id), ...getRunningRpcSessions().map((s) => s.id)]);
        const exists = (pin: string) => existing.has(pin);
        if (pinBefore === undefined) setSessionPinned(id, true, exists);
        else placeSessionPin(id, pinBefore, exists);
      } else {
        setSessionPinned(id, false);
      }
      if (!name) return Response.json({ ok: true, pinned });
    }
    // Update the in-memory title in the live omp process so the next file
    // flush cannot clobber the on-disk rename. omp does not create the session
    // file until the history holds an assistant message, so the in-memory update
    // may be the only place the title exists for a moment.
    const rpc = getRpcSession(id);
    let rpcRenamed = false;
    if (rpc?.isAlive?.() && typeof rpc.send === "function") {
      try {
        await rpc.send({ type: "set_session_name", name });
        rpcRenamed = true;
      } catch (error) {
        // The file fallback is only for "nothing was applied": omp answered
        // with a rejection (`RpcCommandError`), or the child died before
        // answering, so no live process can flush over our write. Everything
        // else keeps its own answer: a timeout leaves the completion unknown
        // while the child still owns the file, and a busy/restarting/offline
        // session is retried by the client instead of being written behind
        // omp's back (its next flush would clobber the slot).
        if (error instanceof RpcCommandError) {
          // omp rejected the command outright; fall through to the file.
        } else if (error instanceof RpcCommandTimeoutError || error instanceof WebRpcError) {
          throw error;
        } else if (rpc.isAlive?.()) {
          throw error;
        }
      }
    }
    // Also write the title to disk (when the file exists) so the sidebar list
    // reflects the rename immediately instead of waiting for the next flush.
    let diskWritten = false;
    // This machine's cached path lookup first; only when there is no local file
    // do we ask the linked hosts. A session on another host has no file here.
    const filePath = await resolveSessionPath(id);
    const host = filePath ? getHost(LOCAL_HOST_ID) : await hostForSessionId(id);
    // Resolution awaited: an Edit may have started on the current wrapper
    // since the failed native rename. Never bypass its fence with a file write.
    if (getRpcSession(id)?.isEditingHistory?.()) {
      throw new WebRpcError("Wait for the history edit to finish", "session_busy");
    }
    if (host && host.id !== LOCAL_HOST_ID) {
      // The title slot lives on the owning host: write it through the facade.
      const result = await host.sessionOps.renameSessionFile(id, name);
      if (!result.ok) return opErrorResponse(result);
      diskWritten = true;
    } else if (filePath) {
      diskWritten = setSessionTitle(filePath, name, "user");
    }
    if (!rpcRenamed && !diskWritten) {
      return Response.json({ error: "Session not found", code: "session_not_found" }, { status: 404 });
    }
    invalidateSessionListCache();
    // A linked host caches its own list on main; its title just changed there.
    if (host) invalidateHostSessionList(host.id);
    return Response.json({ ok: true });
  } catch (error) {
    return sessionsErrorResponse(error);
  }
}

// DELETE /api/sessions/[id]
export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const resolved = await resolveSessionHostOr404(id);
    if ("response" in resolved) return resolved.response;
    // A session on another host is re-parented and deleted there (the host
    // facade call below). This machine's files keep the local cascade: live
    // children are re-attached before the file goes away.
    let filePath = "";
    const skippedChildren: Array<{ id: string; reason: string }> = [];
    if (resolved.host?.id === LOCAL_HOST_ID) {
      const localPath = await resolveSessionPath(id);
      if (!localPath) {
        return Response.json({ error: "Session not found", code: "session_not_found" }, { status: 404 });
      }
      filePath = localPath;

      // Read only the bounded header before deleting.
      const deletedHeader = readSessionHeader(filePath);
      const deletedSessionId = deletedHeader?.id ?? id;
      const parentSession = deletedHeader?.parentSession;

      // Children reference their parent either by file path or by bare session id
      // (see resolveParentSessionId), so the grandparent has to be written back in
      // whichever form each child used. Resolve both forms up front.
      let grandparentPath: string | undefined;
      let grandparentId: string | undefined;
      if (parentSession) {
        const idForPath = await resolveSessionIdByPath(parentSession);
        if (idForPath) {
          grandparentPath = parentSession;
          grandparentId = idForPath;
        } else {
          const pathForId = await resolveSessionPath(parentSession);
          if (pathForId) {
            grandparentPath = pathForId;
            grandparentId = parentSession;
          }
        }
      }

      // Re-attach all direct children to this session's parent (cascade re-parent)
      // Scan sibling files in the same directory
      const targetPathKey = sessionPathKey(filePath);
      const dir = dirname(filePath);
      try {
        const readDirectorySync = Reflect.get(fsRuntime, "readdirSync") as typeof readdirSync;
        const files = readDirectorySync(dir).filter(
          (file) => file.endsWith(".jsonl") && sessionPathKey(join(dir, file)) !== targetPathKey,
        );
        for (const file of files) {
          const childPath = join(dir, file);

          // Re-parenting rewrites the whole child file; a child at/above the
          // load ceiling would cause a huge allocation (RangeError) during the
          // read and a full-file rewrite. Skip it like a live session.
          try {
            if (statSync(childPath).size > MAX_SESSION_LOAD_BYTES) {
              // Report the real session id when the header is readable without
              // loading the whole file (bounded 64KB prefix read).
              let oversizedId = file;
              try {
                const fd = openSync(childPath, "r");
                try {
                  const head = Buffer.alloc(64 * 1024);
                  const bytes = readSync(fd, head, 0, head.length, 0);
                  const lines = head.toString("utf8", 0, bytes).split("\n");
                  const headerIndex = parseTitleSlotLine(lines[0] ?? "") ? 1 : 0;
                  const parsed = JSON.parse(lines[headerIndex] ?? "{}") as { id?: unknown };
                  if (typeof parsed.id === "string") oversizedId = parsed.id;
                } finally {
                  closeSync(fd);
                }
              } catch {
                // Header unreadable — fall back to the basename.
              }
              skippedChildren.push({ id: oversizedId, reason: "session_child_too_large" });
              continue;
            }
          } catch {
            continue; // vanished between readdir and stat — not a child we can fix
          }
          // Parse phase: an unreadable or non-matching sibling is simply not a
          // child of the deleted session, so it must not be reported as skipped.
          let lines: string[];
          let headerIndex: number;
          let header: { type?: string; id?: string; parentSession?: string };
          let linkedByPath: boolean;
          try {
            lines = readFileSync(childPath, "utf8").split("\n");
            // v3 files carry a fixed-width title slot on line 1; the session
            // header is then line 2. The slot line is left byte-identical.
            headerIndex = parseTitleSlotLine(lines[0] ?? "") ? 1 : 0;
            header = JSON.parse(lines[headerIndex]) as typeof header;
            if (header.type !== "session" || !header.parentSession) continue;
            linkedByPath = sessionPathKey(header.parentSession) === targetPathKey;
            if (!linkedByPath && header.parentSession !== deletedSessionId) continue;
          } catch {
            continue;
          }

          // A live omp process owns its session file and flushes its whole
          // in-memory state on write — our rewrite would be clobbered by (or
          // interleaved with) its next flush.
          const childId = typeof header.id === "string" ? header.id : undefined;
          if (childId && getRpcSession(childId)?.isAlive?.()) {
            skippedChildren.push({ id: childId, reason: "session_child_live" });
            continue;
          }

          // Write the replacement in the same form the child used.
          header.parentSession = linkedByPath
            ? (grandparentPath ?? parentSession)
            : (grandparentId ?? parentSession);
          lines[headerIndex] = JSON.stringify(header);
          try {
            // Atomic: writeFileSync truncates first, so a crash or ENOSPC here
            // would permanently truncate a session the user did NOT delete.
            writeSessionFileAtomicSync(childPath, lines.join("\n"), "reparent");
          } catch {
            skippedChildren.push({ id: childId ?? file, reason: "session_child_rewrite_failed" });
          }
        }
      } catch { /* skip if dir unreadable */ }
    }

    // Await the child's exit before unlinking: omp flushes session state on
    // shutdown and would recreate the file if it were still running.
    // Disposing a child behind a down link would wait for the link to return.
    const offline = hostOfflineResponse(resolved.host);
    if (offline) return offline;
    const live = getRpcSession(id);
    if (!live?.hostOwnedLifecycle) await live?.destroyAndWait?.("delete", true);
    if (resolved.host?.id === LOCAL_HOST_ID) {
      deleteSessionFileWithArtifacts(filePath);
      clearExitedRpcSession(id);
      invalidateSessionPathCache(id);
      invalidateSessionListCache();
      return Response.json({
        ok: true,
        ...(skippedChildren.length > 0 ? { skippedChildren } : {}),
      });
    }

    // Live children are skipped by the re-parent rewrite: their omp process
    // owns the file and would clobber it on its next flush. The host re-parents
    // and deletes on its own machine; main's live child ids travel with the call
    // because the wrappers are registered here.
    const result = await resolved.host.sessionOps.deleteSession(id, getLiveRpcSessionIds());
    if (!result.ok) return opErrorResponse(result);
    // Remove only this deleted session's content-free retry-lineage metadata.
    try {
      forgetSessionReplacementMappings(id);
    } catch (error) {
      console.warn(`[omp-web] could not clear deleted-session retry metadata: ${error instanceof Error ? error.message : String(error)}`);
    }
    invalidateHostSessionList(resolved.host.id);
    clearExitedRpcSession(id);
    try {
      removeSessionWatches(id);
    } catch (error) {
      // The delete succeeded; a watch left behind ends at the outbox's 404 for this session.
      console.warn(`[omp-web] GitHub watches of ${id} were not removed: ${error instanceof Error ? error.message : String(error)}`);
    }
    forgetSessionPins([id]);
    return Response.json({ ok: true, ...result.value });
  } catch (error) {
    return sessionsErrorResponse(error);
  }
}
