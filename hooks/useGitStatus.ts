"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createOmpwebClient } from "@/lib/client";
import type { GitStatusResponse } from "@/lib/git-types";

const client = createOmpwebClient("legacy-http");
const POLL_INTERVAL_MS = 5000;

/**
 * Polls the local git working tree (/api/git/status) while `enabled`.
 * Backs the composer git-changes bar: the 5s silent poll keeps the diff
 * counts in sync with commits made by the agent or a terminal, and the
 * server-side TTL cache collapses these polls into a single git process.
 */
export function useGitStatus(cwd: string | null | undefined, enabled: boolean = true) {
  const [status, setStatus] = useState<GitStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const aliveRef = useRef(true);
  const inFlightRef = useRef(false);
  const load = useCallback(
    async (silent: boolean) => {
      if (!cwd) return;
      // A slow repository can outlive the 5s interval; never stack polls —
      // at most one in-flight request per cwd, the next tick catches up.
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const result = await client.git.changes(cwd);
        if (!aliveRef.current) return;
        setStatus(result);
        setError(null);
      } catch (e) {
        if (!aliveRef.current) return;
        if (silent) return; // keep the last good data on a transient failure
        setStatus(null);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        inFlightRef.current = false;
        if (!aliveRef.current || silent) return;
        setLoading(false);
      }
    },
    [cwd],
  );

  useEffect(() => {
    aliveRef.current = true;
    if (!enabled || !cwd) {
      setStatus(null);
      setLoading(false);
      return;
    }
    void load(false);
    const interval = window.setInterval(() => void load(true), POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void load(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
      return () => {
        aliveRef.current = false;
        inFlightRef.current = false;
        window.clearInterval(interval);
        document.removeEventListener("visibilitychange", onVisibility);
      };
  }, [cwd, enabled, load]);

  const refresh = useCallback(() => void load(false), [load]);

  return { status, loading, error, refresh };
}

/** Per-cwd summary of a dirty git working tree. */
export interface CwdGitStats {
  /** Total files with local changes vs HEAD. */
  files: number;
  added: number;
  modified: number;
  deleted: number;
  untracked: number;
  /** Tracked diff lines vs HEAD (untracked excluded). */
  diffAdded: number;
  diffDeleted: number;
}

const MAX_STATS_CWDS = 12;

/**
 * The stats chips are informational and cover EVERY visible workspace, so
 * they run on a slower cadence than the composer bar and one request at a
 * time: firing all cwds in parallel saturates the browser's per-host
 * connection pool (HTTP/1.1: 6 connections), which queues the session
 * hydration fetch behind a dozen git polls — the "opening any session is
 * slow" bug measured 2026-12-06 (86 git/status calls while opening one
 * small session). The daemon's short-TTL status cache absorbs the burst;
 * this poller must not create one.
 */
const STATS_POLL_INTERVAL_MS = 15_000;

/**
 * Polls /api/git/status for a set of working directories and returns a
 * dirty-only summary per cwd (empty record when a repo is clean).
 * Backs the workspace-header git stats chip in the sidebar: one shared
 * poller for all tracked cwds (deduped + capped), sequential (one request
 * in flight) at STATS_POLL_INTERVAL_MS. The returned record keeps a stable
 * reference while the data is unchanged, so memoized rows don't re-render.
 */
export function useGitStats(cwds: string[], enabled: boolean = true): Record<string, CwdGitStats> {
  const [stats, setStats] = useState<Record<string, CwdGitStats>>({});
  // Success timestamps per cwd (across effect restarts) so a restart only
  // fetches what is missing, never the whole set again.
  const stampRef = useRef(new Map<string, number>());
  // Dedupe + cap so a huge session list can't spawn an unbounded number of
  // status polls. The key is ORDER-INDEPENDENT: the project list re-sorts on
  // every activity update, and an order-sensitive key would restart the whole
  // poller (immediate full re-poll) several times a minute — that restart
  // storm, not the interval, produced the observed 86 git/status calls.
  const listKey = enabled ? [...new Set(cwds)].sort().slice(0, MAX_STATS_CWDS).join("\u0000") : "";

  useEffect(() => {
    const list = listKey ? listKey.split("\u0000") : [];
    if (list.length === 0) {
      // Placement hidden (or no visible workspaces): stop polling but keep
      // the last-known stats, so re-enabling the placement shows them
      // immediately instead of waiting for a fresh (potentially slow) scan.
      return;
    }
    let disposed = false;
    // A slow repository can outlive the interval; never stack rounds —
    // at most one request in flight across the whole batch.
    let inFlight = false;

    const applyOne = (cwd: string, response: GitStatusResponse) => {
      if (!response.isGitRepository || response.files.length === 0) {
        // Repo clean or not a git repo: drop its entry so the chip
        // disappears, keeping a stable reference when it was absent.
        setStats((prev) => {
          if (!(cwd in prev)) return prev;
          const next = { ...prev };
          delete next[cwd];
          return next;
        });
        return;
      }
      let added = 0;
      let modified = 0;
      let deleted = 0;
      let untracked = 0;
      for (const file of response.files) {
        if (file.status === "added") added += 1;
        else if (file.status === "deleted") deleted += 1;
        else if (file.status === "untracked") untracked += 1;
        else modified += 1; // modified | renamed | conflict
      }
      const entry: CwdGitStats = {
        files: response.files.length,
        added,
        modified,
        deleted,
        untracked,
        diffAdded: response.diffAdded ?? 0,
        diffDeleted: response.diffDeleted ?? 0,
      };
      // Stable reference while this repo's data is unchanged.
      setStats((prev) => (JSON.stringify(prev[cwd]) === JSON.stringify(entry) ? prev : { ...prev, [cwd]: entry }));
    };

    const poll = async (missingOnly = false) => {
      if (inFlight) return;
      inFlight = true;
      try {
        // Sequential, but apply each repo's result the moment it arrives so
        // fast repos show their stats without waiting for the slowest.
        for (const cwd of list) {
          if (disposed) return;
          if (missingOnly) {
            const at = stampRef.current.get(cwd) ?? 0;
            if (Date.now() - at < STATS_POLL_INTERVAL_MS * 2) continue;
          }
          try {
            applyOne(cwd, await client.git.changes(cwd));
            stampRef.current.set(cwd, Date.now());
          } catch {
            /* keep the last-known stats for this cwd */
          }
        }
      } finally {
        inFlight = false;
      }
    };

    // A restart (a workspace added or removed) fetches only what is missing
    // or stale; full rounds belong to the interval.
    void poll(true);
    const interval = window.setInterval(() => {
      // A hidden tab must not keep polling: the git scans keep running on the
      // host for chips nobody can see, stealing daemon and connection slots.
      if (document.visibilityState === "visible") void poll(false);
    }, STATS_POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void poll(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [listKey]);

  return stats;
}
