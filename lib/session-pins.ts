import type { SessionInfo } from "./types";

// ============================================================================
// Pinned sessions — pure helpers shared by the server registry
// (lib/session-pin-registry.ts) and the sidebar.
//
// Pins are an ordered list of session ids: the first id is the top row of the
// sidebar's Pinned group, and a newly pinned session joins the end of the
// group, like pinned workspaces. Ids are omp session ids, so a pin survives a
// rename, a restart, and the session moving between workspaces.
// ============================================================================

/** Upper bound on stored pins; a hand-edited or runaway file cannot grow the
 *  sidebar (or the session-list response) without limit. */
export const MAX_SESSION_PINS = 200;

/** Parse the pin file; missing, corrupt, or foreign-shaped input yields no
 *  pins. Non-string and blank ids are dropped and duplicates collapse to their
 *  first position. */
export function parseSessionPins(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || !("pins" in parsed)) return [];
  const list = parsed.pins;
  if (!Array.isArray(list)) return [];
  const pins: string[] = [];
  const seen = new Set<string>();
  for (const value of list) {
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    pins.push(id);
    if (pins.length >= MAX_SESSION_PINS) break;
  }
  return pins;
}

/** The pin list after pinning (appended last; an already pinned id keeps its
 *  place) or unpinning (removed) one session. Returns the same array when
 *  nothing changes, so callers can skip a write. */
export function withSessionPinned(pins: readonly string[], id: string, pinned: boolean): readonly string[] {
  const index = pins.indexOf(id);
  if (pinned) return index === -1 ? [...pins, id] : pins;
  return index === -1 ? pins : pins.filter((pin) => pin !== id);
}

/** The pin list with `id` pinned just before `before`, moving it if it is
 *  already pinned. A `before` that is null, `id` itself, or no longer pinned
 *  (another device unpinned it meanwhile) puts `id` last. Returns the same
 *  array when nothing changes, so callers can skip a write. */
export function withSessionPinPlaced(pins: readonly string[], id: string, before: string | null): readonly string[] {
  const rest = pins.filter((pin) => pin !== id);
  const at = before === null || before === id ? -1 : rest.indexOf(before);
  const next = at === -1 ? [...rest, id] : [...rest.slice(0, at), id, ...rest.slice(at)];
  return next.length === pins.length && next.every((pin, index) => pin === pins[index]) ? pins : next;
}

/** The pin list after omp moved conversation `from` to session id `to`: the
 *  pin keeps its place under the new id (dropped when `to` is already pinned).
 *  Returns the same array when `from` was not pinned. */
export function withSessionPinMoved(pins: readonly string[], from: string, to: string): readonly string[] {
  const index = pins.indexOf(from);
  if (index === -1 || from === to) return pins;
  return pins.includes(to) ? pins.filter((pin) => pin !== from) : pins.map((pin) => (pin === from ? to : pin));
}

/** The `before` for a session dropped beside pinned row `target`: above it
 *  (`side` "before") or below it ("after"), exactly where the drop line
 *  showed. Null means last. Callers skip a drop onto the session itself. */
export function pinBeforeForDrop(pins: readonly string[], id: string, target: string, side: "before" | "after"): string | null {
  if (side === "before") return target;
  const rest = pins.filter((pin) => pin !== id);
  const at = rest.indexOf(target);
  return at === -1 ? null : rest[at + 1] ?? null;
}

/** Undo one optimistic pin toggle: give `id` back the pinned state it had in
 *  `before`, leaving every other entry of `current` as is (other toggles may
 *  have landed meanwhile). A restored pin returns to its old place: right
 *  after the nearest pin that preceded it and is still pinned. */
export function restoreSessionPin(current: readonly string[], before: readonly string[], id: string): readonly string[] {
  const index = before.indexOf(id);
  if (index === -1) return withSessionPinned(current, id, false);
  if (current.includes(id)) return current;
  for (let previous = index - 1; previous >= 0; previous--) {
    const at = current.indexOf(before[previous]);
    if (at !== -1) return [...current.slice(0, at + 1), id, ...current.slice(at + 1)];
  }
  return [id, ...current];
}

/** Split sessions into the sidebar's Pinned group (in pin order; pins whose
 *  session is gone are skipped) and the rest (input order kept). */
export function partitionPinnedSessions(
  sessions: readonly SessionInfo[],
  pinnedIds: readonly string[],
): { pinned: SessionInfo[]; rest: SessionInfo[] } {
  if (pinnedIds.length === 0) return { pinned: [], rest: [...sessions] };
  const byId = new Map(sessions.map((session) => [session.id, session] as const));
  const pinned: SessionInfo[] = [];
  const pinnedSet = new Set<string>();
  for (const id of pinnedIds) {
    const session = byId.get(id);
    if (!session || pinnedSet.has(id)) continue;
    pinnedSet.add(id);
    pinned.push(session);
  }
  return { pinned, rest: sessions.filter((session) => !pinnedSet.has(session.id)) };
}
