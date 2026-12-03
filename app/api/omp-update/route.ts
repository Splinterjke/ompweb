import { pidOnPort, terminateInstanceProcess, waitForPortRelease } from "@/lib/instance-stop";
import { clearRpcFailures, restartAllRpcSessions } from "@/lib/rpc-manager";
import { isApiRequestOriginAllowed, shouldCheckApiRequestOrigin } from "@/lib/request-security";
import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";

/** Restarts every running omp session, plus the fork's instance maintenance.
 * omp itself updates with ompweb: the release ships the pinned runner, so this
 * route no longer installs omp — a server-side update could only overwrite the
 * runner every session spawns. Per-host software stays Settings → Hosts.
 * `repair` (clear the backend error ring, never touch a session) and
 * `stop-instance` (stop an extra local listener holding a session directory)
 * serve the diagnostics panel; neither runs an installer. */
export async function POST(request: Request) {
  if (shouldCheckApiRequestOrigin(request) && !isApiRequestOriginAllowed(request)) {
    return Response.json({ error: "Cross-origin API requests are not allowed", code: "cross_origin_forbidden" }, { status: 403 });
  }
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return Response.json({ error: "Content-Type must be application/json", code: "unsupported_media_type" }, { status: 415 });
  }
  try {
    const body = await parseJsonWithinLimit<Record<string, unknown> | null>(request, 4_096);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Response.json({ error: "Request body must be valid JSON", code: "invalid_json" }, { status: 400 });
    }
    if (body.action === "restart") {
      const stoppedInstances = await stopOtherOmpWebInstances();
      const sessionsRestarted = await restartAllRpcSessions();
      clearRpcFailures();
      return Response.json({ success: true, sessionsRestarted, stoppedInstances, reconnectRequired: true });
    }
    if (body.action === "repair") {
      // Lossless repair for the auto-fix and the panel's Repair button: only the
      // error ring is cleared, so an in-flight conversation is never interrupted.
      clearRpcFailures();
      return Response.json({ success: true, reconnectRequired: false });
    }
    if (body.action === "stop-instance") {
      // Close stale local ompweb instances (leftover dev servers / old app)
      // on other ports of this machine, clearing session-lock contention.
      // Only a port other than this server's own may be stopped.
      const port = Number(body.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        return Response.json({ error: "invalid port", code: "invalid_port" }, { status: 400 });
      }
      const selfPort = Number(
        process.env.OMP_WEB_PORT ?? process.env.OMP_WEB_APP_PORT ?? process.env.PORT ?? (process.env.NODE_ENV === "production" ? "30177" : "30178"),
      );
      if (port === selfPort) {
        return Response.json({ error: "refusing to stop self", code: "stop_self" }, { status: 400 });
      }
      const pid = pidOnPort(port);
      if (pid === null) {
        return Response.json({ success: true, stopped: false, reason: "nothing listening" });
      }
      if (pid === process.pid) {
        return Response.json({ error: "refusing to stop self", code: "stop_self" }, { status: 400 });
      }
      try {
        await terminateInstanceProcess(pid);
      } catch (error) {
        return Response.json({
          error: `failed to stop pid ${pid}: ${error instanceof Error ? error.message : String(error)}`,
          code: "stop_failed",
        }, { status: 500 });
      }
      // The listener, not the kill call, decides: on Windows taskkill exits
      // nonzero both for an already-gone process and for a refused elevated
      // one, and on POSIX SIGTERM needs its escalation window. A success
      // answer is only made once the port stopped answering — the previous
      // silent no-op on Windows (lsof is not shipped there, so the lookup
      // always failed) toasted "instance stopped" while both instances kept
      // running behind the still-occupied ports.
      if (!(await waitForPortRelease(port, 3000))) {
        return Response.json({
          error: `pid ${pid} is still listening on :${port} — if that instance was started from an elevated shell, stop it from an elevated shell too`,
          code: "stop_failed",
        }, { status: 500 });
      }
      return Response.json({ success: true, stopped: true, pid });
    }
    return Response.json(
      { error: "action must be restart, repair or stop-instance", code: "invalid_action" },
      { status: 400 },
    );
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return Response.json({ error: error.message, code: "body_too_large" }, { status: 413 });
    if (error instanceof SyntaxError) return Response.json({ error: "Request body must be valid JSON", code: "invalid_json" }, { status: 400 });
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

/** Best-effort self-healing for stale local ompweb servers. Never targets the
 * current listener and never uses a broad pkill pattern; a port is counted as
 * stopped only when its listener is actually gone. */
async function stopOtherOmpWebInstances(): Promise<number[]> {
  const selfPort = Number(process.env.OMP_WEB_PORT ?? process.env.OMP_WEB_APP_PORT ?? process.env.PORT ?? (process.env.NODE_ENV === "production" ? "30177" : "30178"));
  const stopped: number[] = [];
  for (const port of [30177, 30178, 30179, 30180]) {
    if (port === selfPort) continue;
    const pid = pidOnPort(port);
    if (!pid || pid === process.pid) continue;
    try {
      await terminateInstanceProcess(pid);
      if (await waitForPortRelease(port, 2000)) stopped.push(port);
    } catch { /* stale race / permission: leave it visible to diagnostics */ }
  }
  return stopped;
}
