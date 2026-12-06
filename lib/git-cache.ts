/**
 * Short-TTL, single-flight, stale-while-revalidate cache for git read
 * endpoints (status).
 *
 * The git tab, the composer git bar, the sidebar project badges and the
 * git-graph workspace probe all poll /api/git/status for the same repository,
 * and each miss spawns several `git` processes. The cache collapses
 * concurrent calls into one in-flight git run; once a key has any value,
 * calls past the fresh window are served the last result immediately while
 * one background refresh runs, so a slow repository never makes a request
 * wait (see withGitStaleCache).
 *
 * Held on globalThis so hot-reload / module re-evaluation cannot split the
 * cache across module instances (same pattern as the session-list and
 * github-status caches).
 */

interface StaleEntry {
  /** Whether `value` holds a resolved result (a cold entry has none yet). */
  has: boolean;
  value: unknown;
  /** When the value was fetched; 0 before the first result. */
  at: number;
  inFlight: Promise<unknown> | null;
}

declare global {
  var __ompGitStatusSwr: Map<string, StaleEntry> | undefined;
}

function getStaleMap(): Map<string, StaleEntry> {
  if (!globalThis.__ompGitStatusSwr) globalThis.__ompGitStatusSwr = new Map();
  return globalThis.__ompGitStatusSwr;
}

/**
 * Stale-while-revalidate read: within `freshMs` the cached value is served;
 * past it the LAST known value is served immediately while one background
 * refresh runs (its failure keeps the stale value, retried by the next call).
 *
 * This exists for `git status` on big Windows repositories, where one cold
 * scan measures 11–16 s. A poller cannot wait on that: every waiting request
 * holds one of the browser's six HTTP/1.1 connections per origin and starves
 * the requests the user actually waits for — the session transcript among
 * them (the measured "opening ANY session is slow", 2026-12-06: 86 status
 * polls, max 15.3 s, while opening one small session). The first cold reader
 * of a key still pays for the scan; every later reader gets the last result
 * at once and a fresher one a poll later.
 */
export function withGitStaleCache<T>(
  key: string,
  freshMs: number,
  factory: () => Promise<T>,
): Promise<T> {
  const map = getStaleMap();
  const entry = map.get(key);
  if (entry?.has) {
    if (Date.now() - entry.at < freshMs) return Promise.resolve(entry.value as T);
    if (!entry.inFlight) {
      const refresh = factory().then(
        (value) => {
          map.set(key, { has: true, value, at: Date.now(), inFlight: null });
          return value;
        },
        (error: unknown) => {
          const current = map.get(key);
          // Keep serving the stale value; only clear the flight marker when
          // this promise is still the one recorded (an invalidation otherwise
          // already reset the entry).
          if (current?.inFlight === refresh) current.inFlight = null;
          throw error;
        },
      );
      entry.inFlight = refresh;
      // Background refresh: its rejection is not this caller's problem.
      refresh.catch(() => {});
    }
    return Promise.resolve(entry.value as T);
  }
  if (entry?.inFlight) return entry.inFlight as Promise<T>;
  const first: Promise<T> = factory().then(
    (value) => {
      map.set(key, { has: true, value, at: Date.now(), inFlight: null });
      return value;
    },
    (error: unknown) => {
      const current = map.get(key);
      if (current?.inFlight === first) map.delete(key);
      throw error;
    },
  );
  map.set(key, { has: false, value: undefined, at: 0, inFlight: first });
  return first;
}

/**
 * Drop all cached git read results. Called after a mutating git operation
 * (commit / push / checkout) so the next read is always fresh. The cache is
 * small (a few entries per repo), so a full clear is the simplest correct
 * invalidation: any cwd in the repo is affected by any mutation.
 */
export function invalidateGitReadCache(): void {
  if (globalThis.__ompGitStatusSwr) globalThis.__ompGitStatusSwr.clear();
}
