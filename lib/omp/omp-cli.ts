import { execFile } from "child_process";
import { existsSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import { delimiter, dirname, join } from "path";
import { fileURLToPath } from "node:url";
import packageJson from "../../package.json";
import { createChildProcessEnvironment } from "../project-command-env";
import { getAgentDir } from "./paths";

/**
 * Locating and probing ompweb's own omp build (`ompweb-omp`, built from runner/). omp-web never
 * embeds the (Bun-only) @oh-my-pi SDK — every live-agent capability goes through that binary, so
 * its absence is a first-class, user-visible state.
 */

let cachedBin: string | null = null;
let binMissAt = 0;
// Keyed by the executable's identity: a replaced or updated runner must never be answered from the old probe (upstream b112755c).
let cachedVersion: { fingerprint: string; value: string; expiresAt: number } | null = null;
let versionMiss: { fingerprint: string | null; retryAt: number } | null = null;

const BIN_NAME = process.platform === "win32" ? "ompweb-omp.exe" : "ompweb-omp";
/** This platform's runner: `runner/release/<name>` in a source checkout and the asset of that name on each release. */
export const OMP_RUNNER_ASSET = `ompweb-omp-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`;
/** Pinned package updates require this shipped-source capability before executing the candidate. */
export const OMP_PACKAGED_RUNNER_CAPABILITY = "ompweb-packaged-runner-v1";
// Retry missing binaries and failed version probes after a short backoff so
// a later install or repair is picked up without a web server restart.
const MISS_TTL_MS = 30_000;
// Launchers can stay unchanged while their underlying package is updated.
const VERSION_TTL_MS = 5 * 60_000;

/** Clear probes after an explicit `omp update` so the next request rechecks it. */
export function invalidateOmpCliCache(): void {
  cachedBin = null;
  binMissAt = 0;
  cachedVersion = null;
  versionMiss = null;
}

/** Identity of the binary on disk; changes when it is replaced or updated. */
export function versionFingerprint(bin: string): string | null {
  try {
    const target = realpathSync(bin);
    const stat = statSync(target, { bigint: true });
    return [target, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  } catch {
    return null;
  }
}

/** Where this install keeps the runner it fetches from its own release (lib/omp/runner-fetch.ts): beside a compiled
 * ompweb, else in a per-version cache under the agent dir (an npm install's package dir may not be writable). */
export function fetchedOmpBin(): string {
  return typeof Bun !== "undefined" && Bun.isStandaloneExecutable
    ? join(dirname(process.execPath), BIN_NAME)
    : join(getAgentDir(), "omp-web", "omp", packageJson.version, BIN_NAME);
}

/** A source checkout builds its runner (`bun runner/scripts/build-binary.ts`) instead of fetching one. */
export function sourceCheckoutOmpBin(): string | null {
  const packageDir = process.env.OMP_WEB_PACKAGE_DIR ?? process.cwd();
  return existsSync(join(packageDir, "runner", "package.json")) ? join(packageDir, "runner", "release", OMP_RUNNER_ASSET) : null;
}

function probeOmpBin(): string | null {
  const override = process.env.OMP_WEB_OMP_BIN;
  if (override) return existsSync(override) ? override : null;
  const source = sourceCheckoutOmpBin();
  if (source) return existsSync(source) ? source : null;
  if (typeof Bun !== "undefined" && Bun.isStandaloneExecutable) {
    const adjacent = fetchedOmpBin();
    return existsSync(adjacent) ? adjacent : null;
  }
  const packaged = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), BIN_NAME);
  if (existsSync(packaged)) return packaged;
  const fetched = fetchedOmpBin();
  return existsSync(fetched) ? fetched : null;
}

/** What every caller that needs omp reports when resolveOmpBin finds none. */
export const OMP_NOT_FOUND = "ompweb's omp binary (ompweb-omp) not found. Reinstall ompweb or set OMP_WEB_OMP_BIN.";

/** Resolve ompweb's omp binary: OMP_WEB_OMP_BIN override, else the source checkout's build or the fetched runner
 * (see probeOmpBin). Returns null when none exists. A hit is cached while the file exists; a miss is re-probed after
 * MISS_TTL_MS, or at once with `fresh` (after a fetch). */
export function resolveOmpBin(fresh = false): string | null {
  if (fresh) binMissAt = 0;
  // A global Bun/npm update can replace or remove its launcher while this
  // server process is still alive. Never keep returning a stale cache entry.
  if (cachedBin && existsSync(cachedBin)) return cachedBin;
  cachedBin = null;
  if (Date.now() - binMissAt < MISS_TTL_MS) return null;
  const found = probeOmpBin();
  if (found) {
    cachedBin = found;
    binMissAt = 0;
    return found;
  }
  binMissAt = Date.now();
  return null;
}

// Windows npm/bun installs resolve to `omp.cmd`/`omp.bat` launchers; Node
// cannot spawn them directly without a shell. Route them through
// `cmd.exe /d /c` with one argument per value; every other platform and binary
// passes through byte-for-byte.
const WINDOWS_SCRIPT_RE = /\.cmd$|\.bat$/i;

/**
 * Spawn target for `bin args`, routing Windows script launchers through cmd.exe.
 *
 * The launcher and its arguments stay SEPARATE argv entries: the spawner quotes
 * each value that needs it, which is the only form cmd.exe hands to a batch
 * launcher intact. Pre-quoting them into one `/s /c "<command line>"` string
 * escapes the inner quotes for the C runtime, and cmd.exe passes those
 * backslashes through verbatim — a `--cwd "C:\my work"` then reaches the batch
 * as `--cwd \"C:\my work\"`, i.e. a corrupt path.
 *
 * Known issue (every cmd.exe shape, not specific to this helper): a launcher
 * path containing a space *and* a spaced argument still breaks. Each is quoted
 * separately, so the command line carries four quotes, and cmd.exe's
 * quote-stripping heuristic removes the first and last of them — the launcher
 * name is cut at its first space. Avoiding it needs `shell: true` or the 8.3
 * short path; nothing in the product installs under a spaced directory.
 */
export function wrapWindowsScript(bin: string, args: string[]): { file: string; args: string[] } {
  if (process.platform === "win32" && WINDOWS_SCRIPT_RE.test(bin)) {
    // /d: never run the registry's AutoRun command — it would print into the
    // child's stdout and corrupt the NDJSON channel.
    return { file: "cmd.exe", args: ["/d", "/c", bin, ...args] };
  }
  return { file: bin, args };
}

/** `omp --version` output (e.g. "omp/17.1.3"), or null when unavailable.
 * Cached against the executable's identity (upstream b112755c): a replaced or updated runner re-probes at once;
 * failures are retried after MISS_TTL_MS so a later install is picked up without a server restart. */
export async function getOmpVersion(): Promise<string | null> {
  const bin = resolveOmpBin();
  const fingerprint = bin ? versionFingerprint(bin) : null;
  const now = Date.now();
  if (fingerprint && cachedVersion?.fingerprint === fingerprint && now < cachedVersion.expiresAt) {
    return cachedVersion.value;
  }
  if (versionMiss?.fingerprint === fingerprint && now < versionMiss.retryAt) return null;
  cachedVersion = null;
  if (!bin) {
    versionMiss = { fingerprint, retryAt: now + MISS_TTL_MS };
    return null;
  }
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const target = wrapWindowsScript(bin, ["--version"]);
  // Without an explicit env this probe would inherit the server's full
  // environment, including omp-web's own secrets, into the child.
  // 30 s: a fresh ~120 MB runner binary's first start on Windows waits on the antivirus scan.
  execFile(target.file, target.args, { timeout: 30_000, windowsHide: true, env: createChildProcessEnvironment() }, (error, stdout) => {
    if (error) reject(error);
    else resolve(stdout);
  });
  try {
    const version = (await promise).trim();
    if (version) {
      versionMiss = null;
      // Do not cache a probe across an executable replacement.
      if (fingerprint && versionFingerprint(bin) === fingerprint) {
        cachedVersion = { fingerprint, value: version, expiresAt: Date.now() + VERSION_TTL_MS };
      }
      return version;
    }
  } catch {
    // Fall through to the miss path: retry after the TTL.
  }
  versionMiss = { fingerprint, retryAt: Date.now() + MISS_TTL_MS };
  return null;
}

/**
 * PATH for child processes: the server's own PATH plus well-known install
 * locations that daemons, GUI launches, and container launchers often miss.
 * The scheduler spawns user scripts (e.g. `npm run build`) with this
 * repaired PATH so `npm`/`npx` resolve even when the launcher environment
 * is minimal. Order: existing entries first, extras appended, duplicates
 * dropped — applying it to an already-repaired PATH is a no-op.
 */
const CHILD_PATH_EXTRA_DIRS = [
  "/opt/node24/bin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
  join(homedir(), ".bun", "bin"),
  join(homedir(), ".local", "bin"),
];

export function repairedChildPath(base: string | undefined): string {
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of [...(base ?? "").split(delimiter), ...CHILD_PATH_EXTRA_DIRS]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    dirs.push(dir);
  }
  return dirs.join(delimiter);
}
