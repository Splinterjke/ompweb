import { isValidSubagentId } from "./subagent-types";

export interface InitialNavigation {
  requestedCwd: string | null;
  sessionId: string | null;
  hostId?: string;
  subagentId?: string;
}

export function getInitialNavigation(searchParams: Pick<URLSearchParams, "get">): InitialNavigation {
  const requestedCwd = searchParams.get("cwd")?.trim() || null;
  const hostId = searchParams.get(requestedCwd ? "hostId" : "host");
  const sessionId = requestedCwd ? null : searchParams.get("session");
  const child = sessionId && searchParams.get("subagent");

  return {
    requestedCwd,
    sessionId,
    ...(child && isValidSubagentId(child) ? { subagentId: child } : {}),
    ...(hostId !== null ? { hostId } : {}),
  };
}

export function initialSessionMatches(
  session: { id: string; hostId?: string },
  navigation: Pick<InitialNavigation, "sessionId" | "hostId">,
): boolean {
  return session.id === navigation.sessionId
    && (navigation.hostId === undefined || (session.hostId ?? "local") === navigation.hostId);
}

type SessionTarget = { id: string; hostId?: string };

export function sameSessionTarget(left: SessionTarget, right: SessionTarget): boolean {
  return left.id === right.id && (left.hostId ?? "local") === (right.hostId ?? "local");
}

export function sessionNavigationUrl(session: SessionTarget, subagentId?: string): string {
  const url = `?session=${encodeURIComponent(session.id)}&host=${encodeURIComponent(session.hostId ?? "local")}`;
  return subagentId ? `${url}&subagent=${encodeURIComponent(subagentId)}` : url;
}

export function findSessionTarget<T extends SessionTarget>(
  sessions: readonly T[],
  target: SessionTarget,
): T | undefined {
  return sessions.find((session) => sameSessionTarget(session, target));
}
