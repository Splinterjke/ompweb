import { execFile } from "child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { homedir } from "os";
import { delimiter, dirname, join } from "path";
import { fileURLToPath } from "node:url";
import packageJson from "../../package.json";
import runnerPin from "../../omp-runner.json";
import { createChildProcessEnvironment } from "../project-command-env";
import { getAgentDir } from "./paths";

/**
 * Locating and probing ompweb's own omp build (`ompweb-omp`, built and released by the oh-my-pi fork: omp-runner.json
 * names the release this ompweb build fetches). omp-web never embeds the (Bun-only) @oh-my-pi SDK — every live-agent
 * capability goes through that binary, so its absence is a first-class, user-visible state.
 */

let cachedBin: string | null = null;
let binMissAt = 0;
/** A runner deleted or moved while the process runs is fetched back in the background (the start-time
 * `ensureOmpRunner` alone never re-runs until the next start, so every spawn would keep failing "omp binary
 * not found" forever — what turned a stale daemon into hours of browser "Not sent"). One nudge per
 * disappearance: a resolve hit re-arms it; the miss TTL throttles the next one. */
let runnerFetchNudged = false;
// Keyed by the executable's identity: a replaced or updated runner must never be answered from the old probe (upstream b112755c).
let cachedVersion: { fingerprint: string; value: string; expiresAt: number } | null = null;
let versionMiss: { fingerprint: string | null; retryAt: number } | null = null;
let versionProbe: Promise<string | null> | null = null;

const BIN_NAME = process.platform === "win32" ? "ompweb-omp.exe" : "ompweb-omp";
/** The release asset of `<os>-<arch>`'s runner (`linux-x64`, `windows-x64`...): `ompweb-omp-<os>-<arch>[.exe]`. */
export const runnerAsset = (target: string): string => `ompweb-omp-${target}${target.startsWith("windows-") ? ".exe" : ""}`;
/** This platform's runner asset. */
export const OMP_RUNNER_ASSET = runnerAsset(`${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`);
/** Pinned package updates require this shipped-source capability before executing the candidate. */
export const OMP_PACKAGED_RUNNER_CAPABILITY = "ompweb-packaged-runner-v1";
// Retry missing binaries and failed version probes after a short backoff so
// a later install or repair is picked up without a web server restart.
const MISS_TTL_MS = 30_000;
// Launchers can stay unchanged while their underlying package is updated.
const VERSION_TTL_MS = 5 * 60_000;

/** An omp integration build, `v<ompVersion>-int.<YYYYMMDDHHMM>.g<sha7>`: the tag of a fork release. */
export const OMP_TAG = /^v\d+\.\d+\.\d+-int\.\d{12}\.g[0-9a-f]{7}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;

/** The protocol this ompweb speaks with its runner: the runner prints its own with `--runner-info` and in its release's
 * `ompweb-omp.json`. Bump it only with a change an older runner cannot speak; hosts then take no runner whose protocol differs. */
export const RUNNER_PROTOCOL = 1;

/** The fork release this ompweb build fetches its runner from (root `omp-runner.json`; a release build records the
 * newest one with a matching protocol, scripts/fetch-runner.ts). `tag` becomes a path segment: an OMP_TAG (a test checks). */
export const OMP_RUNNER_PIN: { repo: string; tag: string } = runnerPin;

/** This ompweb version's runner directory under the agent dir (an npm install's package dir may not be writable): one
 * `<omp tag>/ompweb-omp` per fork release (the pinned one this build fetches, and each "Update omp" install) and the
 * pointer `current.json` that names the "Update omp" one in use. */
export function ompRunnerRoot(version = packageJson.version): string {
  return join(getAgentDir(), "omp-web", "omp", version);
}
/** `tag` must already be an OMP_TAG: it becomes a path segment. */
export function ompRunnerPath(tag: string, version = packageJson.version): string {
  return join(ompRunnerRoot(version), tag, BIN_NAME);
}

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

/** Where this install keeps the runner it fetches from the pinned release (lib/omp/runner-fetch.ts): beside a compiled
 * ompweb, else the pinned tag's directory in ompRunnerRoot (a new pin has a new directory, never a stale runner). */
export function fetchedOmpBin(): string {
  return typeof Bun !== "undefined" && Bun.isStandaloneExecutable
    ? join(dirname(process.execPath), BIN_NAME)
    : ompRunnerPath(OMP_RUNNER_PIN.tag);
}

/** A source checkout builds its runner (`bun runner/scripts/build-binary.ts`) instead of fetching one. This is how the
 * fork pins its omp: the checkout's `runner/release/<asset>` is the runner a dev tree runs. */
export function sourceCheckoutOmpBin(): string | null {
  const packageDir = process.env.OMP_WEB_PACKAGE_DIR ?? process.cwd();
  return existsSync(join(packageDir, "runner", "package.json")) ? join(packageDir, "runner", "release", OMP_RUNNER_ASSET) : null;
}

/** What "Update omp" installed: a fork release's runner (lib/omp/runner-fetch.ts `installOmpRunner`) and the SHA-256 it was verified with. */
export interface OmpPointer {
  tag: string;
  path: string;
  sha256: string;
}

/** The pointer of `version`, or null when absent, malformed, or naming anything but that version's own `<tag>/ompweb-omp`. */
export function readOmpPointer(version = packageJson.version): OmpPointer | null {
  try {
    const value: unknown = JSON.parse(readFileSync(join(ompRunnerRoot(version), "current.json"), "utf8"));
    if (typeof value !== "object" || value === null) return null;
    const { tag, path, sha256 } = value as Record<string, unknown>;
    return typeof tag === "string" && OMP_TAG.test(tag) && typeof sha256 === "string" && SHA256_HEX.test(sha256) && path === ompRunnerPath(tag, version) ? { tag, path, sha256 } : null;
  } catch {
    return null;
  }
}

/** Atomically points `version` at an installed runner: a reader sees the old pointer or the new one. */
export function writeOmpPointer(pointer: OmpPointer, version = packageJson.version): void {
  const file = join(ompRunnerRoot(version), "current.json");
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, JSON.stringify(pointer), { flag: "wx" });
  try { renameSync(temporary, file); }
  catch (error) { rmSync(temporary, { force: true }); throw error; }
}

function fileSha256(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const chunk = Buffer.allocUnsafe(1 << 20);
    for (let read = readSync(fd, chunk, 0, chunk.length, null); read > 0; read = readSync(fd, chunk, 0, chunk.length, null)) hash.update(chunk.subarray(0, read));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

// The verdict on the pointed binary, per pointer and file identity: a ~120 MB hash is paid again only when either changes.
let pointerVerdict: { key: string; fingerprint: string; ok: boolean } | null = null;

/** The pointed runner while it still is the file whose SHA-256 the pointer records; null for the override (it names its
 * own runner), a missing, replaced or damaged binary, and no pointer. */
function pointedOmpBin(): string | null {
  const pointer = readOmpPointer();
  if (!pointer || process.env.OMP_WEB_OMP_BIN) return null;
  const fingerprint = versionFingerprint(pointer.path);
  if (!fingerprint) return null;
  const key = `${pointer.tag}:${pointer.sha256}`;
  if (pointerVerdict?.key !== key || pointerVerdict.fingerprint !== fingerprint) {
    let ok = false;
    try { ok = fileSha256(pointer.path) === pointer.sha256; } catch { /* unreadable: not the recorded file */ }
    pointerVerdict = { key, fingerprint, ok };
  }
  return pointerVerdict.ok ? pointer.path : null;
}

/** OMP_WEB_OMP_BIN must name a FILE. An override pointing at a directory or a missing path (the classic setx slip:
 * the runner's folder without the exe) fails every spawn with an "Executable not found" that reads like a broken
 * install; the daemon says once, plainly, what the variable points at instead. */
let overrideWarned = false;
function overrideOmpBin(): string | null {
  const override = process.env.OMP_WEB_OMP_BIN;
  if (!override) return null;
  let isFile = false;
  try { isFile = statSync(override).isFile(); } catch { /* absent */ }
  if (isFile) return override;
  if (!overrideWarned) {
    overrideWarned = true;
    console.error(`[omp-web] OMP_WEB_OMP_BIN points at "${override}", which is not a file. Unset it or point it at the ompweb-omp${process.platform === "win32" ? ".exe" : ""} binary; without a runner every agent run fails as "omp binary not found".`);
  }
  return null;
}

function probeOmpBin(): string | null {
  const override = overrideOmpBin();
  if (process.env.OMP_WEB_OMP_BIN) return override;
  // A source checkout pins its own build: nothing fetched or packaged below
  // it applies, and a checkout without a built runner resolves to none.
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

/** Resolve ompweb's omp binary: OMP_WEB_OMP_BIN override, else the source checkout's own build, else the runner
 * "Update omp" pointed at (pointedOmpBin), else the fetched runner (see probeOmpBin). Returns null when none exists.
 * A hit is cached while the file exists; a miss is re-probed after MISS_TTL_MS, or at once with `fresh` (after a
 * fetch). The pointer is read on every call, so a new session after an update starts the new runner and running ones
 * keep theirs. */
export function resolveOmpBin(fresh = false): string | null {
  if (fresh) binMissAt = 0;
  const hit = (bin: string) => {
    runnerFetchNudged = false;
    return bin;
  };
  // OMP_WEB_OMP_BIN names its own runner and suppresses everything below it.
  // Next: the checkout's own build — it beats even a pointed runner, so a dev
  // tree runs what it just built, and ensureOmpRunner (lib/omp/runner-fetch.ts)
  // then never fetches.
  if (!process.env.OMP_WEB_OMP_BIN) {
    const source = sourceCheckoutOmpBin();
    if (source && existsSync(source)) return hit(source);
  }
  const pointed = pointedOmpBin();
  if (pointed) return hit(pointed);
  // A global Bun/npm update can replace or remove its launcher while this
  // server process is still alive. Never keep returning a stale cache entry.
  if (cachedBin && existsSync(cachedBin)) return hit(cachedBin);
  cachedBin = null;
  if (Date.now() - binMissAt < MISS_TTL_MS) return null;
  const found = probeOmpBin();
  if (found) {
    cachedBin = found;
    binMissAt = 0;
    return hit(found);
  }
  binMissAt = Date.now();
  // Runtime self-heal: the same fetch the process start performs, fired once per disappearance. Without it a
  // runner deleted after start (or an install layout this build no longer writes) keeps failing every session
  // until someone restarts the server or the daemon. The override names its own runner, so it stays silent.
  if (!process.env.OMP_WEB_OMP_BIN && !runnerFetchNudged) {
    runnerFetchNudged = true;
    void import("./runner-fetch")
      .then(({ ensureOmpRunner }) => ensureOmpRunner())
      .then(
        (bin) => { if (bin) console.log(`[omp-web] the omp runner was missing; fetched it back: ${bin}`); },
        (error) => console.error(`[omp-web] background omp runner fetch failed: ${error instanceof Error ? error.message : String(error)}`),
      );
  }
  return null;
}

/** Return the installed CLI version, using file metadata to invalidate cached
 * results without launching omp on every visit. An expiry covers opaque
 * launchers; concurrent callers share a probe. */
export function getOmpVersion(fresh = false): Promise<string | null> {
  // fresh: a probe of its own, past the miss caches; one in flight may have looked before the binary arrived.
  if (fresh) { binMissAt = 0; versionMiss = null; return probeOmpVersion(); }
  versionProbe ??= probeOmpVersion().finally(() => {
    versionProbe = null;
  });
  return versionProbe;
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
async function probeOmpVersion(): Promise<string | null> {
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
