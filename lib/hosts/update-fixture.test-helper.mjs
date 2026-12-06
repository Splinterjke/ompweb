// Disposable releases for the host-update tests: a copy of the repo's real update modules, whose host calls the
// production acknowledgeHostUpdateHealth() exactly as the daemon does on its welcome. No test writes a health marker
// for a host that is meant to succeed.
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const repo = fileURLToPath(new URL("../../", import.meta.url));
export const repoVersion = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version;
export const jitiPath = createRequire(import.meta.url).resolve("jiti");
const RELEASE_MODULES = [
  "lib/hosts/updates.ts",
  "lib/hosts/update-worker.ts",
  "lib/hosts/update-types.ts",
  "lib/npm-update.ts",
  "lib/version-compare.ts",
  "lib/update-policy.ts",
  "lib/project-command-env.ts",
  "lib/omp/omp-cli.ts",
  "lib/omp/runner-fetch.ts",
  "lib/omp/paths.ts",
  "lib/release-repo.ts",
  "omp-runner.json",
  "lib/process-identity.ts",
  "lib/upgrade-process.ts",
  "lib/type-guards.ts",
];

export function nodeBinary() {
  const name = process.platform === "win32" ? "node.exe" : "node";
  for (const dir of (process.env.PATH ?? "").split(delimiter)) if (dir && existsSync(join(dir, name))) return join(dir, name);
  throw new Error("node is required on PATH for the host update tests");
}

/** Windows PowerShell cannot load built-in Security from pwsh's exported Core module directory. */
export function windowsPowerShellEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PSModulePath|PSHOME)$/i.test(key)));
}

/** A real directory handle without FILE_SHARE_DELETE: unlike a mapped executable, this prevents renaming the directory. */
export async function holdWindowsDirectory(dir) {
  const script = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles; public class DirectoryLock { [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template); }'
$handle = [DirectoryLock]::CreateFile('${dir.replaceAll("'", "''")}', 1, 3, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
if ($handle.IsInvalid) { throw ('CreateFile failed: ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error()) }
try { [Console]::WriteLine('locked'); [Console]::ReadLine() | Out-Null } finally { $handle.Dispose() }
`;
  const child = spawn(join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from("$ErrorActionPreference='Stop';" + script, "utf16le").toString("base64")], { env: windowsPowerShellEnvironment(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr.on("data", (data) => { stderr += data; });
  const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`Directory lock exited ${code}: ${stderr}`))); });
  await Promise.race([
    new Promise((resolve) => { let out = ""; child.stdout.on("data", (data) => { out += data; if (out.includes("locked")) resolve(); }); }),
    exited.then(() => { throw new Error("Directory lock exited before readiness"); }),
  ]);
  let released = false;
  return async () => { if (!released) { released = true; child.stdin.end("\n"); } await exited; };
}

function hostScript(kind, pidFile) {
  // The detached daemon the worker launches is only known by pid once it writes health.json: record it from its first line.
  const record = pidFile ? `require("node:fs").appendFileSync(${JSON.stringify(pidFile)},process.pid+"\\n");\n` : "";
  return record + hostBody(kind);
}
function hostBody(kind) {
  if (kind === "exit") return "process.exit(4);\n";
  if (kind === "wrong-version") {
    // A daemon that acknowledges a version other than the one being installed.
    return `const fs=require("node:fs"),path=require("node:path");
const root=path.join(process.env.PI_CODING_AGENT_DIR,"omp-web","host-update");
const id=JSON.parse(fs.readFileSync(path.join(root,"status.json"),"utf8")).operation.id;
fs.writeFileSync(path.join(root,id,"health.json"),JSON.stringify({id,version:"0.0.1",pid:process.pid}),{mode:0o600});
setInterval(()=>{},1000);
`;
  }
  if (kind === "forged-ack") {
    // A candidate that never acknowledges and dies, while another live process (its parent, the worker) seems to vouch for it.
    return `const fs=require("node:fs"),path=require("node:path");
const root=path.join(process.env.PI_CODING_AGENT_DIR,"omp-web","host-update");
const {id,version}=JSON.parse(fs.readFileSync(path.join(root,"status.json"),"utf8")).operation;
fs.writeFileSync(path.join(root,id,"health.json"),JSON.stringify({id,version,pid:process.ppid}),{mode:0o600});
setTimeout(()=>process.exit(5),1000);
`;
  }
  if (kind === "receipt" || kind === "forged-receipt" || kind === "out-of-range-receipt") {
    // A candidate awaiting its server's cutover: it acknowledges through a maintenance receipt as acknowledgeHostUpdateReceipt does, from the nonce its worker recorded after the preflight ("forged-receipt" echoes another one, "out-of-range-receipt" speaks an unapproved protocol).
    return `const fs=require("node:fs"),path=require("node:path");
const root=path.join(process.env.PI_CODING_AGENT_DIR,"omp-web","host-update");
const {id,version}=JSON.parse(fs.readFileSync(path.join(root,"status.json"),"utf8")).operation;
const nonce=${kind === "forged-receipt" ? JSON.stringify("forged-nonce") : `JSON.parse(fs.readFileSync(path.join(root,id,"preflight.json"),"utf8")).nonce`};
fs.writeFileSync(path.join(root,id,"health.json"),JSON.stringify({id,version,pid:process.pid,protocol:${kind === "out-of-range-receipt" ? 99 : 12},receipt:nonce}),{mode:0o600});
setInterval(()=>{},1000);
`;
  }
  return `const path=require("node:path");
require(${JSON.stringify(jitiPath)}).createJiti(__filename).import(path.join(__dirname,"..","lib","hosts","updates.ts")).then((api)=>{api.acknowledgeHostUpdateHealth();setInterval(()=>{},1000);},(error)=>{console.error(error);process.exit(3);});
`;
}

/** `kind`: "ack" (production health acknowledgement), "exit" (dies at launch), "wrong-version" (acknowledges 0.0.1),
 * "forged-ack" (another live process acknowledges for it, then it dies), "no-hello" (binary: its preflight fails),
 * "no-preflight" (binary: built before the command existed), "fetch-omp" (binary: no runner in the archive; `fetch-omp`
 * writes it, and `preflight` fails without it; both append their name to `steps`), "fetch-fails" (binary: no runner, and
 * `fetch-omp` fails). `pidFile`: each launched host appends its pid to it. */
export function writeRelease(dir, version, kind = "ack", { binary = false, pidFile } = {}) {
  mkdirSync(join(dir, "bin"), { recursive: true });
  for (const file of RELEASE_MODULES) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    cpSync(join(repo, file), join(dir, file));
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@Splinterjke/ompweb", version, repository: { type: "git", url: "git+https://github.com/Splinterjke/ompweb.git" } }));
  writeFileSync(join(dir, "bin", "omp-web-host.js"), hostScript(kind, pidFile));
  writeFileSync(join(dir, "bin", "idle-web.js"), "setInterval(()=>{},1000);\n");
  if (!binary) return;
  // The compiled release: an executable that answers --version and otherwise runs this release's host.
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "index.html"), `static files ${version}`);
  const fetching = kind === "fetch-omp" || kind === "fetch-fails";
  if (!fetching) writeFileSync(join(dir, "ompweb-omp"), `#!/bin/sh\necho "runner ${version}"\n`, { mode: 0o755 });
  const fetch = !fetching ? "" : kind === "fetch-fails"
    ? `if [ "$1" = "fetch-omp" ]; then echo "fetch-omp failed: Could not fetch ompweb's omp from https://github.com/x: offline" >&2; exit 1; fi\n`
    : `if [ "$1" = "fetch-omp" ]; then echo fetch-omp >> "$(dirname "$0")/steps"; printf '#!/bin/sh\\necho runner\\n' > "$(dirname "$0")/ompweb-omp"; chmod 755 "$(dirname "$0")/ompweb-omp"; exit 0; fi\nif [ "$1" = "preflight" ]; then echo preflight >> "$(dirname "$0")/steps"; [ -x "$(dirname "$0")/ompweb-omp" ] || { echo "preflight failed: ompweb-omp: not found" >&2; exit 1; }; fi\n`;
  // `preflight` answers as lib/hosts/preflight.ts does; "no-hello" as it does for an omp that never says hello. The
  // comment carries PREFLIGHT_MARKER, by which the updater finds the command in a compiled release.
  const preflight = kind === "no-preflight" ? "" : `# ompweb-preflight-scratch-\nif [ "$1" = "preflight" ]; then if [ "${kind === "no-hello" ? "" : "hello"}" ]; then echo "preflight ok: $(dirname "$0")/ompweb-omp runner ${version}"; exit 0; fi; echo "preflight failed: $(dirname "$0")/ompweb-omp: no hello within 30 s" >&2; exit 1; fi\n`;
  writeFileSync(join(dir, "ompweb"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\n${fetch}${preflight}exec "${nodeBinary()}" "$(dirname "$0")/bin/omp-web-host.js"\n`, { mode: 0o755 });
  chmodSync(join(dir, "ompweb"), 0o755);
}

/** A stand-in for npm/bun: refuses anything but the exact pinned package, then "installs" releaseDir. */
export function writeManager(dir, { method, version, releaseDir, dependenciesDir, webDuringInstall }) {
  const script = join(dir, "manager.cjs");
  const flag = method === "bun" ? "--cwd" : "--prefix";
  writeFileSync(script, `#!/usr/bin/env node
const fs=require("node:fs"),p=require("node:path"),cp=require("node:child_process");
const a=process.argv.slice(2);const prefix=a[a.indexOf(${JSON.stringify(flag)})+1];
if(!a.includes(${JSON.stringify(`@Splinterjke/ompweb@${version}`)}))process.exit(8);
if(fs.existsSync(${JSON.stringify(dependenciesDir)}))fs.cpSync(${JSON.stringify(dependenciesDir)},p.join(prefix,"node_modules"),{recursive:true});
fs.cpSync(${JSON.stringify(releaseDir)},p.join(prefix,"node_modules","@Splinterjke","ompweb"),{recursive:true});
${webDuringInstall ? `const web=cp.spawn(process.execPath,[${JSON.stringify(webDuringInstall.script)}],{detached:true,stdio:"ignore"});fs.writeFileSync(${JSON.stringify(webDuringInstall.pidFile)},String(web.pid));web.unref();Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,300);` : ""}
`, { mode: 0o700 });
  chmodSync(script, 0o700);
  if (process.platform !== "win32") return script;
  const launcher = join(dir, "manager.cmd");
  writeFileSync(launcher, `@echo off\r\n"${nodeBinary()}" "${script}" %*\r\n`);
  return launcher;
}

function directoryFiles(dir, prefix) {
  const files = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else files[`${prefix}/${relative(dir, path).split(sep).join("/")}`] = { data: readFileSync(path), mode: statSync(path).mode & 0o777 };
    }
  };
  walk(dir);
  return files;
}

/** A ustar archive of `files` ({ name: string | { data, mode } }). */
export function tarArchive(files) {
  const chunks = [];
  for (const [name, value] of Object.entries(files)) {
    const { data, mode } = typeof value === "string" || Buffer.isBuffer(value) ? { data: Buffer.from(value), mode: 0o644 } : value;
    if (Buffer.byteLength(name) > 100) throw new Error(`tar member name too long: ${name}`);
    const header = Buffer.alloc(512);
    header.write(name);
    header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    header.fill(32, 148, 156);
    header[156] = 48;
    header.write("ustar\0", 257);
    header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
    chunks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...chunks, Buffer.alloc(1024)]);
}

/** The release archive of a writeRelease(..., { binary: true }) directory, rooted at `rootName`. */
export function releaseArchive(dir, rootName) {
  return tarArchive(directoryFiles(dir, rootName));
}

/** True when this process is inside a systemd service, where the engine (correctly) refuses to guess the unit. */
export function insideSystemdService() {
  try {
    return readFileSync("/proc/self/cgroup", "utf8").split("\n").some((line) => (line.startsWith("0::") || line.includes(":name=systemd:")) && line.split("/").at(-1)?.trim().endsWith(".service"));
  } catch { return false; }
}

let underScriptSupervisor = null;
/** Thrown by a fixture whose outside-service process cannot be made; `fixtureTestWrapper` turns it into a skip. */
export const FIXTURE_UNAVAILABLE = Symbol("ompweb-fixture-outside-service-unavailable");

/** Wraps `test` from `node:test` so a fixture that throws FIXTURE_UNAVAILABLE reports a skip, not a failure: the suite
 * itself running under a script supervisor (ompweb.ps1) or an unremovable service is an environment limit, not a defect —
 * the same contract as the systemd-run "no scope" skip on Linux. */
export function fixtureTestWrapper(baseTest) {
  return (name, ...rest) => {
    const fn = rest.at(-1);
    const options = rest.length > 1 ? rest[0] : undefined;
    const body = async (t) => {
      try { return await fn(t); }
      catch (error) {
        if (error === FIXTURE_UNAVAILABLE) { t.skip("the fixture needs a process outside the suite's supervisor, which this tree cannot create"); return; }
        throw error;
      }
    };
    return options === undefined ? baseTest(name, body) : baseTest(name, options, body);
  };
}

/** True when THIS process tree already runs under a script supervisor (`ompweb.ps1`, `.cmd`, …): then no fixture child can
 * spawn outside it, and the engine would (correctly) refuse every update on the inherited ancestry — like the systemd-run
 * fallback on Linux, the harness reports "no outside-service spawn" and the test skips. Cached per process. */
export function windowsUnderScriptSupervisor() {
  underScriptSupervisor ??= (async () => {
    try {
      const script = String.raw`
$ErrorActionPreference = 'Stop'
$id = [int]$PID
for ($i = 0; $i -lt 12 -and $id -gt 4; $i++) {
  $row = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $id) -ErrorAction SilentlyContinue
  if (-not $row) { break }
  $line = [string]$row.CommandLine
  if ($line -and $line -notmatch 'EncodedCommand') {
    foreach ($m in [regex]::Matches($line, '"[^"]*"|\S+')) {
      $tok = $m.Value.Trim('"').Replace('\', '/').ToLowerInvariant()
      if ($tok.EndsWith('.ps1') -or $tok.EndsWith('.cmd') -or $tok.EndsWith('.bat') -or $tok.EndsWith('.vbs')) { Write-Output 'True'; exit }
    }
  }
  $id = [int]$row.ParentProcessId
}
Write-Output 'False'
`;
      // EncodedCommand rows are this harness's own PowerShell hops; their base64 carries no script token to match anyway.
      const out = execFileSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
        { env: windowsPowerShellEnvironment(), encoding: "utf8", windowsHide: true, timeout: 30_000 });
      return out.trim() === "True";
    } catch { return false; }
  })();
  return underScriptSupervisor;
}

/** Starts `node script ...args` outside any service unit (a transient scope when this process runs in one); null when no scope can be made. An engine stand-in passes its host script (`<install>/bin/omp-web-host.js`) and `--allow-http` as `args`: the lifecycle inspects the real command line, which must name the installation. */
export async function spawnNodeOutsideService(script, env, args = []) {
  const stdio = ["ignore", "pipe", "pipe"];
  if (process.platform === "win32") {
    // The engine restarts only a Windows host started from an interactive shell: type the command into a plain cmd.exe.
    if (await windowsUnderScriptSupervisor()) return null;
    const shell = spawn(process.env.ComSpec || "cmd.exe", [], { env, stdio: ["pipe", "pipe", "pipe"] });
    shell.stdin.end(`"${nodeBinary()}" "${script}" ${args.map((arg) => `"${arg}"`).join(" ")} <NUL\r\nexit %errorlevel%\r\n`);
    return shell;
  }
  if (process.platform === "darwin") {
    // The macOS engine also requires a real foreground interactive-shell parent, not Bun's test worker.
    const shell = spawn("/bin/sh", ["-i"], { env, stdio: ["pipe", "pipe", "pipe"] });
    const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
    shell.stdin.end(`${quote(nodeBinary())} ${quote(script)} ${args.map(quote).join(" ")}\nexit $?\n`);
    return shell;
  }
  if (!insideSystemdService()) return spawn(nodeBinary(), [script, ...args], { env, stdio });
  const scope = ["--scope", "--quiet", "--collect", "--no-ask-password"];
  const probe = await new Promise((done) => {
    const child = spawn("systemd-run", [...scope, "true"], { stdio: "ignore" });
    child.once("error", () => done(-1));
    child.once("exit", done);
  });
  if (probe !== 0 && process.env.CI) throw new Error("Native fixture requires permission to create a systemd scope outside the CI service");
  return probe === 0 ? spawn("systemd-run", [...scope, nodeBinary(), script, ...args], { env, stdio }) : null;
}

/** Historical fixture PID lists are not ownership: the OS may already have reused those numbers. */
export function stopFixtureProcesses(root, candidates) {
  if (!isAbsolute(root) || root === dirname(root)) throw new Error("Fixture cleanup needs a dedicated absolute directory");
  const pids = [...new Set(candidates)].filter((pid) => Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
  if (!pids.length) return [];
  const prefix = root.replace(/[\\/]+$/, "") + sep;
  if (process.platform === "win32") {
    const script = `
$ErrorActionPreference = 'Stop'
$owned = New-Object 'System.Collections.Generic.List[int]'
foreach ($id in @(${pids.join(",")})) {
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $p) { continue }
  try {
    try { [void]$p.Handle } catch { continue }
    $row = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $id)
    if (-not $p.HasExited -and $row.CommandLine -and $row.CommandLine.IndexOf('${prefix.replaceAll("'", "''")}', [StringComparison]::OrdinalIgnoreCase) -ge 0) {
      try { $p.Kill() } catch { if (-not $p.HasExited) { throw } }
      if (-not $p.WaitForExit(10000)) { throw "Fixture process $id did not exit" }
      $owned.Add($id)
    }
  } finally { $p.Dispose() }
}
ConvertTo-Json -Compress -InputObject @($owned.ToArray())
`;
    // Holding Process.Handle across the ownership check and Kill prevents PID reuse during cleanup.
    return JSON.parse(execFileSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { env: windowsPowerShellEnvironment(), encoding: "utf8", windowsHide: true, timeout: 60_000 }));
  }
  const stopped = [];
  for (const pid of pids) {
    let command;
    try { command = process.platform === "linux" ? readFileSync(`/proc/${pid}/cmdline`, "utf8") : execFileSync("ps", ["-ww", "-p", String(pid), "-o", "args="], { encoding: "utf8" }); }
    catch { continue; }
    if (!command.includes(prefix)) continue;
    try { process.kill(pid, "SIGKILL"); stopped.push(pid); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  return stopped;
}
