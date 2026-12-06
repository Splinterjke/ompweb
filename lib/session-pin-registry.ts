import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { resolve } from "path";
import { getAgentDir } from "./omp/paths";
import { MAX_SESSION_PINS, parseSessionPins, withSessionPinMoved, withSessionPinned, withSessionPinPlaced } from "./session-pins";

// Pinned sessions on disk: ~/.omp/agent/omp-web/session-pins.json, shared by
// every browser and device (and every omp-web instance on the agent dir).
// Session files belong to omp, so pins live beside them rather than in them.
// Written atomically (temp file + rename), like the project registry.

export class SessionPinLimitError extends Error {
  code = "session_pin_limit";
  constructor() {
    super(`At most ${MAX_SESSION_PINS} sessions can be pinned`);
    this.name = "SessionPinLimitError";
  }
}

function pinsPath(): string {
  return resolve(getAgentDir(), "omp-web", "session-pins.json");
}

/** Pinned session ids in sidebar order; unreadable files yield none. */
export function loadSessionPins(): string[] {
  const path = pinsPath();
  if (!existsSync(path)) return [];
  try {
    return parseSessionPins(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

function saveSessionPins(pins: readonly string[]): void {
  const path = pinsPath();
  mkdirSync(resolve(path, ".."), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(temp, `${JSON.stringify({ version: 1, pins }, null, 2)}\n`, "utf8");
    renameSync(temp, path);
  } finally {
    try {
      if (existsSync(temp)) rmSync(temp);
    } catch {
      // ignore cleanup failures
    }
  }
}

/** Pin or unpin one session. `exists` lets a pin that would exceed the limit
 *  first drop pins whose session is gone (deleted outside omp-web, e.g. with
 *  the omp CLI), so stale entries never block a new pin. */
export function setSessionPinned(id: string, pinned: boolean, exists?: (pin: string) => boolean): void {
  const current = loadSessionPins();
  writeSessionPins(current, withSessionPinned(current, id, pinned), exists);
}

/** Pin one session just before pinned session `before` (null: last), or move
 *  it there if it is already pinned (drag and drop, Move up/down). */
export function placeSessionPin(id: string, before: string | null, exists?: (pin: string) => boolean): void {
  const current = loadSessionPins();
  writeSessionPins(current, withSessionPinPlaced(current, id, before), exists);
}

function writeSessionPins(current: readonly string[], proposed: readonly string[], exists?: (pin: string) => boolean): void {
  if (proposed === current) return;
  let next = proposed;
  if (next.length > MAX_SESSION_PINS && exists) next = next.filter(exists);
  if (next.length > MAX_SESSION_PINS) throw new SessionPinLimitError();
  saveSessionPins(next);
}

/** Drop pins for sessions that were deleted or archived. Best effort: a pin
 *  file failure must never fail the deletion that triggered it. */
export function forgetSessionPins(ids: Iterable<string>): void {
  try {
    let pins: readonly string[] = loadSessionPins();
    const before = pins;
    for (const id of ids) pins = withSessionPinned(pins, id, false);
    if (pins !== before) saveSessionPins(pins);
  } catch {
    // A stale pin is harmless: the sidebar skips pins with no session.
  }
}

/** Keep a pin on its conversation when omp moves it to a new session id (a
 *  second process wrote the file, rpc-manager `onSessionMove`). Best effort,
 *  like `forgetSessionPins`: it runs inside rpc-manager's move listeners. */
export function moveSessionPin(from: string, to: string): void {
  try {
    const pins = loadSessionPins();
    const next = withSessionPinMoved(pins, from, to);
    if (next !== pins) saveSessionPins(next);
  } catch (error) {
    console.warn(`[omp-web] the pin of ${from} did not follow its move to ${to}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
