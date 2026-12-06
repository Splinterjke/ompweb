import { DatabaseSync } from "node:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { resolve } from "path";
import { getAgentDir } from "./omp/paths";
import { BROWSER_TRANSPORTS, type BrowserTransport, type BrowserTransportState } from "./event-stream-protocol";
import { DEFAULT_UPLOAD_RETENTION_DAYS, isUploadRetentionDays } from "./upload-limits";
import { isRecord } from "./type-guards";
import { DEFAULT_AGENT_TOOL_CHAIN_DEPTH, isAgentToolChainDepth } from "./agent-tool-limits";

export type GithubActionsOperation = "dispatch" | "cancel" | "rerun";
export type GithubActionsPermission = "deny" | "ask" | "allow";
export type GithubActionsPermissions = Record<GithubActionsOperation, GithubActionsPermission>;

/** omp-web's own server-side settings (omp's config.yml stays omp's). */
export interface WebServerSettings {
  /** Resume sessions that were mid-run when omp-web stopped, asking each
   * to continue without repeating completed side effects. ON by default. */
  autoResumeSessions: boolean;
  /**
   * Server-side agent tools (issue #275: list_sessions / new_session /
   * send_to_session). OFF by default: when on, any agent session may call
   * them to reach other sessions, with no browser tab required. Sessions
   * pick the tools up on their next host-tool registration (session start
   * or SSE reconnect).
   */
  agentToolsEnabled: boolean;
  /** Agent-to-agent hops before a cross-session chain is stopped, 0 for no cap (lib/agent-tool-limits.ts); a message from a person resets it. */
  agentToolChainDepth: number;
  /** The GitHub agent tools may post and resolve threads as the server's `gh` account without asking the user each time. */
  githubWritesUnasked: boolean;
  /** Per-operation approval policy for GitHub Actions mutations. */
  githubActionsPermissions: GithubActionsPermissions;
  /**
   * Generate a session title automatically when a session's FIRST run
   * completes (omp's own generator, tried in role order tiny → commit →
   * smol). OFF by default: the fallback first-message naming is unaffected
   * by this setting and the top-bar wand stays available either way.
   */
  autoGenerateSessionTitles: boolean;
  /**
   * Environment variables merged into the `omp` child process (issue #104).
   * Stored as a validated record; lib/omp/agent-env.ts owns the policy and
   * re-checks every name before handing it to a spawn.
   */
  agentEnv: Record<string, string>;
  /** Live-event transport the browser uses; "ws" unless the file says "sse" (a missing or unknown value, the experiment's ws-* values included, reads as "ws"). */
  browserTransport: BrowserTransport;
  /** Days a sent upload stays in its session's `local://uploads/` on every host; `null` keeps them for ever (docs/specs/2026-11-02-file-uploads-design.md, U6). */
  uploadRetentionDays: number | null;
}

// auto-resume defaults ON (it preserves the previous always-on behavior —
// the local restoreActiveRpcSessions had no off switch); auto-title
// generation defaults OFF, so naming stays a deliberate opt-in.
const DEFAULTS: WebServerSettings = {
  autoResumeSessions: true,
  agentToolsEnabled: false,
  agentToolChainDepth: DEFAULT_AGENT_TOOL_CHAIN_DEPTH,
  autoGenerateSessionTitles: false,
  githubWritesUnasked: false,
  githubActionsPermissions: { dispatch: "ask", cancel: "ask", rerun: "ask" },
  agentEnv: {},
  browserTransport: "ws",
  uploadRetentionDays: DEFAULT_UPLOAD_RETENTION_DAYS,
};

/** What every hello and `transport` frame tells the browser. */
export function browserTransportState(settings = loadWebServerSettings()): BrowserTransportState {
  return { transport: settings.browserTransport };
}

/** String-valued entries only — the allow-list lives in lib/omp/agent-env.ts. */
function readAgentEnvRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const entries: Array<[string, string]> = [];
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry === "string") entries.push([name, entry]);
  }
  return Object.fromEntries(entries);
}

function readGithubActionsPermissions(value: unknown): GithubActionsPermissions {
  if (value === undefined) return { ...DEFAULTS.githubActionsPermissions };
  if (!isRecord(value)) return { dispatch: "deny", cancel: "deny", rerun: "deny" };
  const operations: GithubActionsOperation[] = ["dispatch", "cancel", "rerun"];
  if (Object.keys(value).some((operation) => !operations.includes(operation as GithubActionsOperation))) {
    return { dispatch: "deny", cancel: "deny", rerun: "deny" };
  }
  const invalid = operations.some((operation) => {
    const permission = value[operation];
    return permission !== undefined && permission !== "deny" && permission !== "ask" && permission !== "allow";
  });
  if (invalid) return { dispatch: "deny", cancel: "deny", rerun: "deny" };
  return {
    dispatch: (value.dispatch as GithubActionsPermission | undefined) ?? "ask",
    cancel: (value.cancel as GithubActionsPermission | undefined) ?? "ask",
    rerun: (value.rerun as GithubActionsPermission | undefined) ?? "ask",
  };
}

function settingsPath(): string {
  return resolve(getAgentDir(), "omp-web-settings.json");
}

function settingsLockPath(): string {
  return resolve(getAgentDir(), "omp-web-settings.lock.sqlite");
}

function normalizeSettings(raw: Record<string, unknown>): WebServerSettings {
  return {
    autoResumeSessions: raw.autoResumeSessions === true,
    agentToolsEnabled: raw.agentToolsEnabled === true,
    agentToolChainDepth: isAgentToolChainDepth(raw.agentToolChainDepth) ? raw.agentToolChainDepth : DEFAULT_AGENT_TOOL_CHAIN_DEPTH,
    autoGenerateSessionTitles: raw.autoGenerateSessionTitles === true,
    githubWritesUnasked: raw.githubWritesUnasked === true,
    githubActionsPermissions: readGithubActionsPermissions(raw.githubActionsPermissions),
    agentEnv: readAgentEnvRecord(raw.agentEnv),
    browserTransport: BROWSER_TRANSPORTS.find((transport) => transport === raw.browserTransport) ?? "ws",
    uploadRetentionDays: isUploadRetentionDays(raw.uploadRetentionDays) ? raw.uploadRetentionDays : DEFAULT_UPLOAD_RETENTION_DAYS,
  };
}

function parseSettingsRecord(text: string): Record<string, unknown> {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw)) throw new Error("The settings file must contain a JSON object.");
  return raw;
}

function freshSettingsRecord(): Record<string, unknown> | null {
  try {
    return parseSettingsRecord(readFileSync(settingsPath(), "utf8"));
  } catch {
    return null;
  }
}

/** Permission reconciliation must use current disk state rather than another process's cached value. */
export function readWebServerSettingsFromDisk(): WebServerSettings {
  try {
    return normalizeSettings(parseSettingsRecord(readFileSync(settingsPath(), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULTS;
    throw error;
  }
}

declare global {
  // Survives `bun --hot` re-evaluation, which creates fresh module instances.
  var __ompWebSettingsCache: { path: string; settings: WebServerSettings } | undefined;
}

export function loadWebServerSettings(): WebServerSettings {
  const path = settingsPath();
  const cached = globalThis.__ompWebSettingsCache;
  if (cached?.path === path) return cached.settings;
  let settings = DEFAULTS;
  try {
    if (existsSync(path)) settings = normalizeSettings(parseSettingsRecord(readFileSync(path, "utf8")));
  } catch {
    // Unreadable settings fall back to the defaults.
  }
  globalThis.__ompWebSettingsCache = { path, settings };
  return settings;
}

/** Fresh permission gates for shared-agent-dir decisions; neither reader touches the process cache. */
export function readAgentToolsEnabledFromDisk(): boolean {
  return freshSettingsRecord()?.agentToolsEnabled === true;
}

export function readGithubWritesUnaskedFromDisk(): boolean {
  return freshSettingsRecord()?.githubWritesUnasked === true;
}

export function readGithubActionsPermissionFromDisk(operation: GithubActionsOperation): GithubActionsPermission {
  try {
    return readGithubActionsPermissions(parseSettingsRecord(readFileSync(settingsPath(), "utf8")).githubActionsPermissions)[operation];
  } catch {
    return "deny";
  }
}

type WebServerSettingsPatch = Omit<Partial<WebServerSettings>, "githubActionsPermissions"> & {
  githubActionsPermissions?: Partial<GithubActionsPermissions>;
};
/** Atomic write (temp file + rename), like the project registry. Private to its user: it holds agentEnv. */
export function saveWebServerSettings(patch: WebServerSettingsPatch): WebServerSettings {
  const path = settingsPath();
  mkdirSync(resolve(path, ".."), { recursive: true });
  const lockPath = settingsLockPath();
  closeSync(openSync(lockPath, "a", 0o600));
  chmodSync(lockPath, 0o600);
  const lock = new DatabaseSync(lockPath);
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    lock.exec("PRAGMA busy_timeout = 5000");
    lock.exec("BEGIN IMMEDIATE");
    const current = readWebServerSettingsFromDisk();
    const settings = {
      ...current,
      ...patch,
      githubActionsPermissions: patch.githubActionsPermissions
        ? { ...current.githubActionsPermissions, ...patch.githubActionsPermissions }
        : current.githubActionsPermissions,
    };
    writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, path);
    globalThis.__ompWebSettingsCache = { path, settings };
    lock.exec("COMMIT");
    return settings;
  } catch (error) {
    if (lock.isTransaction) lock.exec("ROLLBACK");
    throw error;
  } finally {
    try {
      if (existsSync(temp)) rmSync(temp);
    } catch {
      // ignore cleanup failures
    }
    lock.close();
  }
}
