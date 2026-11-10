import { clearExitedRpcSession, getExitedRpcSession, getRpcSession } from "@/lib/rpc-manager";
import { apiErrorResponse, opErrorResponse, resolveSessionHostOr404 } from "@/lib/api-utils";
import { LOCAL_HOST_ID } from "@/lib/hosts/registry";
import { isExternallyActive, heldSessionsWithLivePendingTurn, EXTERNAL_ACTIVITY_WINDOW_MS } from "@/lib/session-watcher";
import { outboxScope, outboxSnapshot } from "@/lib/message-outbox";

// An external omp goes quiet while the model is thinking or a long tool runs
// (no session-file writes). Silence alone must not idle the page: a LIVE
// holder process whose committed tail still shows a pending turn is the
// authority (heldSessionsWithLivePendingTurn), or a visiting tab would show
// an idle composer with a running tool call in the transcript until the next
// write. The stale-holder silence cut applies to the sidebar badge only.
/** Every answer, an offline host's 503 included, carries the session's held messages (`outbox`): a tab opening a
 * session with no omp running learns from it that there is an outbox to subscribe to. */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const response = await sessionState(id);
  const { entries, settledIds, ...settlements } = outboxSnapshot(id);
  return Response.json({
    ...(await response.json() as object),
    outbox: entries,
    outboxScope: outboxScope(),
    outboxSettledIds: settledIds,
    ...settlements,
  }, { status: response.status });
}

async function sessionState(id: string): Promise<Response> {
  try {
    // A live web-owned process is the authority for this session: its own
    // writes to the session file (the just-finished turn) must never make
    // the route report the session as externally running, so trust the RPC
    // state here. The file-activity branch below covers sessions with no
    // live RPC — terminal `omp` and the post-restart case.
    //
    // One exception: an IDLE web process sharing the session file with
    // another live omp process (a terminal run, or a child that outlived an
    // ompweb restart) is not the turn's authority — the external process is
    // driving the turn. Report external so the client shows the running UI
    // and follows the transcript from the file instead of an idle Send
    // button. A busy RPC keeps authority: it is the run the user is
    // watching.
    const rpc = getRpcSession(id);
    if (rpc?.isAlive()) {
      try {
        const state = await rpc.send({ type: "get_state" }) as { isPromptRunning?: boolean; isStreaming?: boolean; isBashRunning?: boolean; isCompacting?: boolean } | undefined;
        const idle = !state?.isStreaming && !state?.isPromptRunning && !state?.isBashRunning && !state?.isCompacting;
        if (idle) {
          const externallyHeld = heldSessionsWithLivePendingTurn().includes(id);
          return Response.json(externallyHeld
            ? { running: true, external: true, state: null }
            : { running: true, external: false, state });
        }
        return Response.json({ running: true, state });
      } catch {
        // RPC unavailable (e.g. the external CLI took over the session) —
        // fall through to file-based mode below.
      }
    }
    // A failed web-side spawn (the session file is owned by another omp
    // process — an orphaned child from before a restart, a terminal run — so
    // `--resume` fails with "already in use") leaves a crash record. The
    // session is not dead in that case: the external writer keeps appending.
    // Recent file activity or a live holder with a turn in flight (long
    // thinking/tool gaps outlive the activity window) wins over the stale
    // exit so the client shows the external-running UI instead of a false
    // "process exited" state; the record is dropped so the sidebar badge and
    // later fetches agree.
    const exited = getExitedRpcSession(id);
    if (exited) {
      const externallyActive =
        (await isExternallyActive(id, EXTERNAL_ACTIVITY_WINDOW_MS)) ||
        heldSessionsWithLivePendingTurn().includes(id);
      if (externallyActive) {
        clearExitedRpcSession(id);
        return Response.json({ running: true, external: true, state: null });
      }
      return Response.json({ running: false, exited });
    }

    const resolved = await resolveSessionHostOr404(id);
    if ("response" in resolved) return resolved.response;
    // Another host owns the file: this machine's watcher cannot see its holders
    // or its activity log, so ask that host's own state probe instead.
    if (resolved.host?.id !== LOCAL_HOST_ID) {
      const result = await resolved.host.sessionOps.readSessionState(id);
      return result.ok ? Response.json(result.value) : opErrorResponse(result);
    }
    // File activity alone lapses after EXTERNAL_ACTIVITY_WINDOW_MS of silence,
    // but a live external holder goes quiet while the model thinks or a long
    // tool runs. The holder's process being alive with a pending committed
    // tail (heldSessionsWithLivePendingTurn) is the authority for that case —
    // the client's external poller bounds a hung holder back to idle, and a
    // live run re-enters external mode on its next write.
    const externallyActive =
      (await isExternallyActive(id, EXTERNAL_ACTIVITY_WINDOW_MS)) ||
      heldSessionsWithLivePendingTurn().includes(id);
    return Response.json({
      running: externallyActive,
      external: externallyActive,
      state: null,
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
