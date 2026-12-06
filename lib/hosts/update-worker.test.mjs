import assert from "node:assert/strict";
import nodeTest, { after, before } from "node:test";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { FIXTURE_UNAVAILABLE, fixtureTestWrapper, holdWindowsDirectory, jitiPath, nodeBinary, releaseArchive, spawnNodeOutsideService, stopFixtureProcesses, writeManager, writeRelease } from "./update-fixture.test-helper.mjs";

// A suite running under a script supervisor cannot host the fixture's outside-service daemon; those tests skip (see the helper).
const test = fixtureTestWrapper(nodeTest);

const base = realpathSync(mkdtempSync(join(tmpdir(), "host-update-worker-")));
const saved = { ...process.env };
const stateRoot = join(base, "agent", "omp-web", "host-update");
const windows = process.platform === "win32";
const posixOnly = windows ? "The disposable binary release is a POSIX shell script; archive, digest and state validation still run on Windows" : false;
let worker;
let ids; // lib/process-identity.ts
let lifecycle; // lib/upgrade-process.ts
let updates;
const hostPids = join(base, "host-pids"); // every fake host the worker launches appends its own pid here, health.json or not
const pidFiles = [hostPids]; // plus the web a fake manager starts
const children = [];

before(async () => {
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.PI_CODING_AGENT_DIR = join(base, "agent");
  delete process.env.OMP_WEB_PACKAGE_DIR;
  delete process.env.OMP_WEB_OMP_BIN;
  delete process.env.OMP_WEB_DISABLE_AUTOUPDATE;
  worker = await import("./update-worker.ts");
  ids = await import("../process-identity.ts");
  lifecycle = await import("../upgrade-process.ts");
  updates = await import("./updates.ts");
});
after(async () => {
  // Everything that may still hold `base` (its cwd or an open file): the stand-ins, every launched host and the fake manager's web.
  const pids = new Set(children.filter((child) => child.exitCode === null && child.signalCode === null).map((child) => child.pid));
  for (const file of pidFiles) { try { for (const pid of readFileSync(file, "utf8").split("\n")) pids.add(Number(pid)); } catch {} }
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
  const running = stopFixtureProcesses(base, pids);
  // A kill is asynchronous and on Windows the process keeps its cwd and handles until it is gone: wait, or rmSync hits EBUSY.
  for (const stop = Date.now() + 10000; running.some(alive) && Date.now() < stop;) await wait(50);
  // Key by key, not `process.env = saved`: Bun on Windows writes process.env through to the OS (os.homedir() reads USERPROFILE).
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  // Bun ignores maxRetries/retryDelay (EBUSY comes back at once), so retry here as well.
  for (let tries = 0; ; tries++) {
    try { return rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch (error) { if (tries === 50) throw error; await wait(100); }
  }
});

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const status = () => read(join(stateRoot, "status.json"));
const versionOf = (dir) => read(join(dir, "package.json")).version;
const alive = (pid) => ids.isProcessAlive(pid);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** The idle child ("a session": it runs a script of the installed runner) a daemon fixture spawns; it ends with its daemon unless `orphan`. */
const sessionDaemonScript = (idle, pidFile, orphan) => `const s=require("node:child_process").spawn(process.execPath,[${JSON.stringify(idle)}],{stdio:"ignore"});require("node:fs").appendFileSync(${JSON.stringify(pidFile)},s.pid+"\\n");${orphan ? "" : `process.on("SIGTERM",()=>{s.kill();process.exit(0);});`}setInterval(()=>{},1000);`;

/**
 * One update attempt on disk exactly as the engine leaves it, with a real old release and a real candidate release. The
 * old daemon is a real process started the way its release starts a host and inspected by the real lifecycle, so the
 * descriptor carries a real process snapshot. `sessions`: the daemon also runs a session process of the install ("owned":
 * it ends with the daemon; "orphan": it outlives it). `loop`: the daemon runs under a README-style restart-loop script.
 */
async function fixture(id, { candidate = "ack", installKind = "ack", method = "npm", from = "1.0.0", to = "2.0.0", binary = false, restartOnly = false, prepareOnly = false, webDuringInstall = false, identity, force = false, receipt, sessions, loop = false, shutdownDelay = 0 } = {}) {
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const attempt = join(stateRoot, id);
  mkdirSync(attempt, { mode: 0o700 });
  const work = join(base, id);
  const webPidFile = join(work, "web.pid");
  const sessionPids = join(work, "session.pid");
  pidFiles.push(webPidFile, sessionPids);
  const install = binary ? join(work, "renamed-release") : join(work, "node_modules", "@Splinterjke", "ompweb");
  writeRelease(install, restartOnly ? to : from, installKind, { binary, pidFile: hostPids });
  for (let dir = install; dir !== base; dir = dirname(dir)) chmodSync(dir, 0o755);
  const release = join(work, "candidate");
  writeRelease(release, to, candidate, { binary, pidFile: hostPids });
  const manager = binary ? undefined : writeManager(work, { method, version: to, releaseDir: release, dependenciesDir: join(work, "candidate-modules"), webDuringInstall: webDuringInstall && { script: join(install, "bin", "idle-web.js"), pidFile: webPidFile } });
  const layout = { installMethod: binary ? "binary" : method, installDir: install, runtime: nodeBinary(), hostArgs: ["--allow-http"], cwd: tmpdir() }; // the daemons run in cwd: not inside `base`, which a live process blocks removing
  const launch = worker.hostLaunch(layout);
  let starter;
  let daemonPid;
  const ready = join(work, "daemon-ready");
  const starterScript = join(work, "starter.cjs");
  if (loop) {
    const hostPidFile = join(work, "host.pid");
    const script = join(work, "ompweb-host-run");
    writeFileSync(script, `#!/bin/sh\nwhile true; do\n  ${[launch.command, ...launch.args].map((arg) => `"${arg}"`).join(" ")} &\n  echo $! > "${hostPidFile}"\n  wait $!\n  code=$?\n  [ "$code" -eq 0 ] && break\n  sleep 1\ndone\n`, { mode: 0o700 });
    writeFileSync(starterScript, `const child=require("node:child_process").spawn("sh",[${JSON.stringify(script)}],{env:process.env,stdio:"ignore"});child.unref();`);
    starter = await spawnNodeOutsideService(starterScript, launch.env);
    if (!starter) throw FIXTURE_UNAVAILABLE;
    pidFiles.push(hostPidFile);
    for (let tries = 0; !existsSync(hostPidFile) || !readFileSync(hostPidFile, "utf8").trim(); tries++) { assert.ok(tries < 100, "the restart loop never started its host"); await wait(100); }
    daemonPid = Number(readFileSync(hostPidFile, "utf8"));
  } else {
    const host = join(install, "bin", "omp-web-host.js");
    writeFileSync(starterScript, `require("node:fs").writeFileSync(${JSON.stringify(ready)},String(process.pid));\n` + (shutdownDelay ? `process.on("SIGTERM",()=>setTimeout(()=>process.exit(0),${shutdownDelay}));\n` : "") + (sessions ? sessionDaemonScript(join(install, "bin", "idle-web.js"), sessionPids, sessions === "orphan") : `require(${JSON.stringify(host)});`));
    starter = await spawnNodeOutsideService(starterScript, launch.env, [host, ...layout.hostArgs]);
    if (!starter) throw FIXTURE_UNAVAILABLE;
    // The starter writes its pid with writeFileSync, which can be seen empty before the write lands.
    for (let tries = 0; !existsSync(ready) || !readFileSync(ready, "utf8").trim() || (sessions && !existsSync(sessionPids)); tries++) {
      assert.ok(tries < 100, "the scoped daemon never became ready");
      await wait(100);
    }
    daemonPid = Number(readFileSync(ready, "utf8"));
  }
  children.push(starter);
  const daemon = { pid: daemonPid, kill: (signal) => process.kill(daemonPid, signal) };
  const snapshot = await lifecycle.inspectUpgradeProcess({ pid: daemonPid, installDir: install, role: "host", launch });
  const operation = { id, target: "ompweb", version: to, state: "running", ...(force ? { force: true } : {}) };
  writeFileSync(join(stateRoot, "status.json"), JSON.stringify({ operation, daemonPid, workerPid: process.pid, startedAt: Date.now() }), { mode: 0o600 });
  const descriptor = {
    id, target: "ompweb", version: to, fromVersion: from, installMethod: layout.installMethod, installDir: install, runtime: layout.runtime,
    hostArgs: layout.hostArgs, cwd: layout.cwd, daemonPid,
    // `identity` fakes a recycled pid: the snapshot names another process start.
    process: identity ? { ...snapshot, identity, current: { ...snapshot.current, identity } } : snapshot,
    managerPath: manager, restartOnly: restartOnly || undefined, prepareOnly: prepareOnly || undefined, releaseRepo: "Splinterjke/ompweb", force: force || undefined, receipt,
  };
  const descriptorPath = join(attempt, "descriptor.json");
  writeFileSync(descriptorPath, JSON.stringify(descriptor), { mode: 0o600 });
  return { descriptorPath, install, daemon, starter, snapshot, attempt, work, sessionPids, backup: join(dirname(install), `.ompweb-backup-${id}`), failed: join(dirname(install), `.ompweb-failed-${id}`), webPidFile };
}
const sessionPidsOf = (f) => readFileSync(f.sessionPids, "utf8").split("\n").filter(Boolean).map(Number);
const outcome = (f) => `${JSON.stringify(status().operation)} ${f.descriptorPath}`;
async function idleWebOn(install) {
  const web = spawn(nodeBinary(), [join(install, "bin", "idle-web.js")], { stdio: "ignore" });
  children.push(web);
  await wait(300);
  return web;
}
function stubReleaseFetch(archive, asset) {
  const original = globalThis.fetch;
  const digest = asset.digest ?? "sha256:" + createHash("sha256").update(archive).digest("hex");
  globalThis.fetch = async (url) => {
    if (String(url) === "https://api.github.com/repos/Splinterjke/ompweb/releases/tags/v2.0.0") return Response.json({ tag_name: "v2.0.0", assets: [{ name: `${worker.hostReleaseName()}.tar.gz`, digest }] });
    assert.equal(String(url), `https://github.com/Splinterjke/ompweb/releases/download/v2.0.0/${worker.hostReleaseName()}.tar.gz`);
    return new Response(archive);
  };
  return () => { globalThis.fetch = original; };
}

const pin = (digest) => ({ version: "2.0.0", releaseRepo: "Splinterjke/ompweb",
  assets: { [`${worker.hostReleaseName()}${windows ? ".zip" : ".tar.gz"}`]: digest },
  npm: { tarball: "https://registry.npmjs.org/@Splinterjke/ompweb/-/ompweb-2.0.0.tgz", integrity: `sha512-${Buffer.alloc(64).toString("base64")}` } });
async function prepared(f) {
  for (const deadline = Date.now() + 10000; ; await wait(20)) {
    const operation = status().operation;
    if (operation.prepared) return operation;
    assert.ok(Date.now() < deadline, `worker did not prepare: ${outcome(f)}`);
  }
}


test("approved binary A refuses refreshed metadata B even when B bytes match B", async () => {
  const staging = join(base, "pin-binary-metadata");
  mkdirSync(staging, { mode: 0o700 });
  const archive = Buffer.from("replacement B");
  const restore = stubReleaseFetch(archive, {});
  try {
    await assert.rejects(worker.stageBinary({ version: "2.0.0", releaseRepo: "Splinterjke/ompweb", releasePin: pin("a".repeat(64)), requireReleasePin: true }, staging), /approved|digest/i);
  } finally { restore(); }
});

for (const installMethod of ["npm", "bun"]) test(`approved ${installMethod} tarball A rejects replacement B before manager execution`, async () => {
  const staging = join(base, `pin-${installMethod}`);
  mkdirSync(staging, { mode: 0o700 });
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response("replacement B");
  try {
    await assert.rejects(worker.stagePackage({ version: "2.0.0", installMethod, managerPath: join(staging, "must-not-execute"), releasePin: pin("a".repeat(64)), requireReleasePin: true }, staging), /integrity|digest/i);
  } finally { globalThis.fetch = original; }
});

test("pin validation canonicalizes assets and refuses missing, malformed and unknown evidence", async () => {
  const approved = pin("a".repeat(64));
  const second = { ...approved, assets: { "ompweb-windows-x64.zip": "b".repeat(64), "ompweb-linux-arm64.tar.gz": "c".repeat(64) } };
  assert.deepEqual(Object.keys(worker.validateApprovedReleasePin(second).assets), ["ompweb-linux-arm64.tar.gz", "ompweb-windows-x64.zip"]);
  for (const value of [null, {}, { ...approved, unexpected: true }, { ...approved, version: "1.0.0" }, { ...approved, assets: {} }, { ...approved, npm: { ...approved.npm, tarball: "https://evil.test/payload.tgz" } }, { ...approved, npm: { ...approved.npm, integrity: "sha512-AAAA" } }]) {
    assert.throws(() => worker.validateApprovedReleasePin(value, "2.0.0", "Splinterjke/ompweb"), /approved release pin/);
  }
  await assert.rejects(worker.stageBinary({ version: "2.0.0", releaseRepo: "Splinterjke/ompweb", requireReleasePin: true }, base), /Missing approved release pin/);
  const binaryPin = { ...approved };
  delete binaryPin.npm;
  await assert.rejects(worker.stagePackage({ version: "2.0.0", installMethod: "npm", releasePin: binaryPin, requireReleasePin: true }, base), /npm.*missing/i);
});

test("a pinned restart-only descriptor cannot adopt same-version unverified disk bytes", { skip: posixOnly }, async () => {
  const f = await fixture("pin-restart-only", { restartOnly: true });
  const descriptor = read(f.descriptorPath);
  writeFileSync(f.descriptorPath, JSON.stringify({ ...descriptor, releasePin: pin("a".repeat(64)), requireReleasePin: true }), { mode: 0o600 });
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
  assert.equal(alive(f.daemon.pid), true, "unverified existing bytes must not stop the old host");
  assert.equal(existsSync(f.backup), false);
});

for (const installMethod of ["npm", "bun"]) test(`approved ${installMethod} bytes are installed from a private local tarball`, async () => {
  const staging = join(base, `pin-local-${installMethod}`);
  mkdirSync(staging, { mode: 0o700 });
  const bytes = Buffer.from("approved package A");
  const approved = pin("a".repeat(64));
  approved.npm.integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const argsPath = join(staging, "manager-args.json");
  const script = join(staging, "manager.cjs");
  writeFileSync(script, `#!/usr/bin/env node
const fs=require("node:fs"),p=require("node:path"),args=process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsPath)},JSON.stringify(args));
const prefix=args[args.indexOf(${JSON.stringify(installMethod === "bun" ? "--cwd" : "--prefix")})+1];
const pkg=p.join(prefix,"node_modules","@Splinterjke","ompweb");
fs.mkdirSync(p.join(pkg,"bin"),{recursive:true});
fs.writeFileSync(p.join(pkg,"package.json"),JSON.stringify({name:"@Splinterjke/ompweb",version:"2.0.0"}));
fs.writeFileSync(p.join(pkg,"bin","omp-web-host.js"),"");
`, { mode: 0o700 });
  const managerPath = windows ? join(staging, "manager.cmd") : script;
  if (windows) writeFileSync(managerPath, `@echo off\r\n"${nodeBinary()}" "${script}" %*\r\n`);
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => { assert.equal(String(url), approved.npm.tarball); return new Response(bytes); };
  try {
    const release = await worker.stagePackage({ version: "2.0.0", installMethod, managerPath, releasePin: approved, requireReleasePin: true }, staging);
    const args = read(argsPath);
    assert.equal(args.at(-1), join(staging, "approved-package.tgz"));
    assert.ok(!args.includes("@Splinterjke/ompweb@2.0.0"));
    assert.deepEqual(readFileSync(args.at(-1)), bytes);
    assert.equal(read(join(release, "package.json")).version, "2.0.0");
  } finally { globalThis.fetch = original; }
});

test("an independently staged host rejects matching replacement B metadata and bytes under approval A before stop", { skip: posixOnly }, async () => {
  const f = await fixture("pin-independent-binary", { binary: true });
  const archive = gzipSync(releaseArchive(join(f.work, "candidate"), worker.hostReleaseName()));
  const descriptor = read(f.descriptorPath);
  writeFileSync(f.descriptorPath, JSON.stringify({ ...descriptor, releasePin: pin("a".repeat(64)), requireReleasePin: true }), { mode: 0o600 });
  const restore = stubReleaseFetch(archive, {});
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
    assert.equal(alive(f.daemon.pid), true);
    assert.equal(existsSync(f.backup), false);
    assert.match(status().operation.error, /approved digest/);
  } finally { restore(); }
});

test("npm install pins the candidate, swaps the whole release and the new daemon acknowledges for real", async () => {
  const f = await fixture("npm-success");
  writeFileSync(join(f.attempt, "runtime"), "a copied runtime");
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 0, outcome(f));
  assert.equal(status().operation.state, "succeeded");
  assert.equal(versionOf(f.install), "2.0.0");
  assert.equal(versionOf(f.backup), "1.0.0");
  const health = read(join(f.attempt, "health.json"));
  assert.equal(health.version, "2.0.0");
  assert.notEqual(health.pid, f.daemon.pid);
  assert.equal(alive(health.pid), true);
  assert.equal(alive(f.daemon.pid), false);
  assert.equal(existsSync(join(f.attempt, "runtime")), false, "the finished attempt's copied runtime is removed");
  assert.equal(existsSync(join(f.attempt, "descriptor.json")), true, "the latest attempt keeps its small evidence files");
});

test("bun install pins the candidate and keeps its private dependencies inside the swapped release", async () => {
  const f = await fixture("bun-success", { method: "bun" });
  mkdirSync(join(f.work, "candidate-modules", "private-dep"), { recursive: true });
  writeFileSync(join(f.work, "candidate-modules", "private-dep", "index.js"), "module.exports = 1;");
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 0, outcome(f));
  assert.equal(versionOf(f.install), "2.0.0");
  assert.equal(existsSync(join(f.install, "node_modules", "private-dep", "index.js")), true);
});

test("a candidate that dies at launch restores the old release, relaunches it and leaves a durable failure", async () => {
  const f = await fixture("rollback", { candidate: "exit" });
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1, outcome(f));
  assert.equal(versionOf(f.install), "1.0.0", outcome(f));
  const { operation } = status();
  assert.equal(operation.state, "failed");
  const health = read(join(f.attempt, "health.json"));
  assert.equal(health.version, "1.0.0");
  assert.equal(alive(health.pid), true);
  assert.equal(versionOf(f.failed), "2.0.0");
});

test("Windows: a foreground candidate that exits before identity capture clears the stopped instance", { skip: windows ? false : "Windows captures start identity through a separate PowerShell process" }, async () => {
  const f = await fixture("fast-exit-instance");
  await lifecycle.stopUpgradeProcess(f.snapshot);
  await assert.rejects(lifecycle.restartUpgradeProcess(f.snapshot, {
    command: nodeBinary(), args: ["-e", "process.exit(4)"], cwd: tmpdir(),
  }), /not running|start identity/);
  assert.deepEqual(f.snapshot.current, { pid: null, identity: null });
  await lifecycle.stopUpgradeProcess(f.snapshot);
});

test("a daemon acknowledging another version is rejected and rolled back, not accepted for its id and pid", async () => {
  const f = await fixture("wrong-version", { candidate: "wrong-version" });
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
  assert.match(status().operation.error, /acknowledged version 0\.0\.1/);
  assert.equal(versionOf(f.install), "1.0.0");
  assert.equal(read(join(f.attempt, "health.json")).version, "1.0.0");
});

test("an acknowledgement from a live process other than the launched daemon is ignored: the dead candidate is rolled back", async () => {
  const f = await fixture("forged-ack", { candidate: "forged-ack" });
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1, outcome(f));
  assert.equal(versionOf(f.install), "1.0.0");
  assert.equal(read(join(f.attempt, "health.json")).version, "1.0.0");
});

test("owned descriptor is required and a symlink is refused before execution", { skip: windows ? "Creating file symlinks requires Windows Developer Mode or administrator privileges" : false }, async () => {
  const f = await fixture("unsafe");
  const link = join(f.attempt, "symlink.json");
  symlinkSync(f.descriptorPath, link);
  assert.equal(await worker.runHostUpdateWorker(link), 1);
  assert.equal(versionOf(f.install), "1.0.0");
  assert.equal(alive(f.daemon.pid), true);
});

test("repository metadata remains required for installation and malformed metadata cannot authorize a restart", async () => {
  for (const restartOnly of [false, true]) {
    const f = await fixture(`repository-boundary-${restartOnly}`, { restartOnly });
    const descriptor = read(f.descriptorPath);
    if (restartOnly) descriptor.releaseRepo = "not/a/repository";
    else delete descriptor.releaseRepo;
    writeFileSync(f.descriptorPath, JSON.stringify(descriptor), { mode: 0o600 });
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
    assert.match(status().operation.error, /descriptor/);
    assert.equal(alive(f.daemon.pid), true);
    assert.equal(versionOf(f.install), restartOnly ? "2.0.0" : "1.0.0");
  }
});

test("binary archives reject path traversal, links and excessive sizes; a release with its omp runner fits", () => {
  const tar = new Uint8Array(2048);
  function entry(name, type = "0", size = "00000000000") {
    tar.fill(0); Buffer.from(name).copy(tar); Buffer.from(size).copy(tar, 124); tar[156] = type.charCodeAt(0); return tar;
  }
  assert.throws(() => worker.validateHostReleaseArchive(entry("../outside"), "ompweb-linux-x64"), /path|member/i);
  assert.throws(() => worker.validateHostReleaseArchive(entry("ompweb-linux-x64/link", "2"), "ompweb-linux-x64"), /type|link/i);
  assert.throws(() => worker.validateHostReleaseArchive(entry("ompweb-linux-x64/huge", "0", "77777777777"), "ompweb-linux-x64"), /size|large/i);
  // The measured linux-x64 runner is 283,711,664 B and ompweb 111.6 MB: both must fit with headroom.
  assert.ok(worker.HOST_RELEASE_MAX_MEMBER >= 1.5 * 283_711_664);
  assert.ok(worker.HOST_RELEASE_MAX_EXPANDED >= 2 * (283_711_664 + 111_600_000));
  assert.ok(worker.HOST_RELEASE_MAX_ARCHIVE >= 2 * 231_000_000, "the gzipped release is about 231 MB");
  const sized = (size) => { entry("ompweb-linux-x64/ompweb-omp", "0", size.toString(8).padStart(11, "0")); Buffer.from("        ").copy(tar, 148); Buffer.from(tar.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ").copy(tar, 148); return tar; };
  // The header alone claims the size: past the limit it is refused before the (missing) data is looked at.
  assert.throws(() => worker.validateHostReleaseArchive(sized(worker.HOST_RELEASE_MAX_MEMBER + 1), "ompweb-linux-x64"), /too large/i);
  assert.throws(() => worker.validateHostReleaseArchive(sized(283_711_664), "ompweb-linux-x64"), /invalid release tar header or size/i, "a runner-sized member passes the size limits and fails only on the missing data");
});

test("a release download streams to disk with its digest and stops at the size limit", async () => {
  const original = globalThis.fetch;
  const dir = mkdtempSync(join(base, "download-"));
  const chunk = new Uint8Array(64 * 1024).fill(7);
  let pulled = 0;
  globalThis.fetch = async () => new Response(new ReadableStream({ pull(controller) { if (pulled++ < 16) controller.enqueue(chunk); else controller.close(); } }));
  try {
    const file = join(dir, "ok.tar.gz");
    const digest = await worker.downloadHostUpdateFile("https://github.com/x", file, 16 * chunk.length);
    const expected = createHash("sha256");
    for (let index = 0; index < 16; index++) expected.update(chunk);
    assert.equal(digest, `sha256:${expected.digest("hex")}`);
    assert.equal(readFileSync(file).length, 16 * chunk.length);
    pulled = 0;
    await assert.rejects(worker.downloadHostUpdateFile("https://github.com/x", join(dir, "big.tar.gz"), 4 * chunk.length), /too large/i);
    assert.ok(pulled < 16, "the body is cancelled at the limit, not read to the end");
    globalThis.fetch = async (_url, init) => new Response(new ReadableStream({ start(controller) { init.signal.addEventListener("abort", () => controller.error(init.signal.reason)); } }));
    await assert.rejects(worker.downloadHostUpdateFile("https://github.com/x", join(dir, "slow.tar.gz"), 1024, 50), /abort/i);
  } finally { globalThis.fetch = original; rmSync(dir, { recursive: true, force: true }); }
});

test("a dropped release download resumes with a Range request, and a server that ignores the range restarts it", async () => {
  const original = globalThis.fetch;
  const dir = mkdtempSync(join(base, "resume-"));
  const body = Buffer.alloc(300_000);
  for (let index = 0; index < body.length; index++) body[index] = index % 251;
  const ranges = [];
  let drops = 1;
  let honorRange = true;
  globalThis.fetch = async (_url, init) => {
    const range = init.headers.Range ?? null;
    ranges.push(range);
    const from = range && honorRange ? Number(/^bytes=(\d+)-$/.exec(range)[1]) : 0;
    const rest = body.subarray(from);
    const headers = from ? { "content-range": `bytes ${from}-${body.length - 1}/${body.length}` } : {};
    // The first response drops after 100 000 bytes, as a broken connection does.
    const drop = drops-- > 0;
    let pulls = 0;
    const stream = new ReadableStream({ pull(controller) {
      if (pulls++ === 0) controller.enqueue(drop ? rest.subarray(0, 100_000) : rest);
      else if (drop) controller.error(new TypeError("terminated"));
      else controller.close();
    } });
    return new Response(stream, { status: from ? 206 : 200, headers });
  };
  const expected = `sha256:${createHash("sha256").update(body).digest("hex")}`;
  try {
    const file = join(dir, "runner");
    assert.equal(await worker.downloadHostUpdateFile("https://github.com/x", file, body.length), expected);
    assert.deepEqual(ranges, [null, "bytes=100000-"]);
    assert.deepEqual(readFileSync(file), body);

    // With `resume`, an earlier attempt's bytes are continued; a 200 answer to the range starts the file over.
    const partial = join(dir, "partial");
    writeFileSync(partial, body.subarray(0, 50_000));
    ranges.length = 0;
    assert.equal(await worker.downloadHostUpdateFile("https://github.com/x", partial, body.length, undefined, true), expected);
    assert.deepEqual(ranges, ["bytes=50000-"]);
    writeFileSync(partial, body.subarray(0, 50_000));
    honorRange = false;
    ranges.length = 0;
    assert.equal(await worker.downloadHostUpdateFile("https://github.com/x", partial, body.length, undefined, true), expected);
    assert.deepEqual(readFileSync(partial), body);

    // A server that sends less of a range than asked for is asked for the rest.
    ranges.length = 0;
    globalThis.fetch = async (_url, init) => {
      const range = init.headers.Range ?? null;
      ranges.push(range);
      const from = Number(/^bytes=(\d+)-$/.exec(range)[1]);
      const end = Math.min(from + 100_000, body.length);
      return new Response(body.subarray(from, end), { status: 206, headers: { "content-range": `bytes ${from}-${end - 1}/${body.length}` } });
    };
    writeFileSync(join(dir, "short"), body.subarray(0, 100_000));
    assert.equal(await worker.downloadHostUpdateFile("https://github.com/x", join(dir, "short"), body.length, undefined, true), expected);
    assert.deepEqual(ranges, ["bytes=100000-", "bytes=200000-"]);

    // A server error is retried; any other HTTP refusal is not.
    let failing = 1;
    globalThis.fetch = async () => (failing-- > 0 ? new Response("busy", { status: 503 }) : new Response(body));
    assert.equal(await worker.downloadHostUpdateFile("https://github.com/x", join(dir, "busy"), body.length), expected);
    ranges.length = 0;
    globalThis.fetch = async (_url, init) => { ranges.push(init.headers.Range ?? null); return new Response("missing", { status: 404 }); };
    await assert.rejects(worker.downloadHostUpdateFile("https://github.com/x", join(dir, "missing"), body.length), /\(404\)/);
    assert.equal(ranges.length, 1);
  } finally { globalThis.fetch = original; rmSync(dir, { recursive: true, force: true }); }
});

test("Windows ZIP entries are extracted from bounded central metadata and symlinks are rejected", () => {
  const name = Buffer.from("ompweb-windows-x64/ompweb.exe");
  const data = Buffer.from("hello");
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(0x3610a686, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(0x0314, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(0x3610a686, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE((0o100755 << 16) >>> 0, 38);
  name.copy(central, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + data.length, 16);
  let archive = Buffer.concat([local, data, central, end]);
  const [entry] = worker.validateHostReleaseArchive(archive, "ompweb-windows-x64");
  assert.equal(entry.name, "ompweb-windows-x64/ompweb.exe");
  const out = join(mkdtempSync(join(base, "zip-")), "ompweb.exe");
  entry.write(out);
  assert.equal(readFileSync(out, "utf8"), "hello");
  central.writeUInt32LE((0o120777 << 16) >>> 0, 38);
  archive = Buffer.concat([local, data, central, end]);
  assert.throws(() => worker.validateHostReleaseArchive(archive, "ompweb-windows-x64"), /type/i);
});

test("binary release verifies the official digest and restarts a renamed host release", { skip: posixOnly }, async () => {
  const f = await fixture("binary", { binary: true });
  const archive = gzipSync(releaseArchive(join(f.work, "candidate"), worker.hostReleaseName()));
  const restore = stubReleaseFetch(archive, {});
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 0, outcome(f));
    assert.equal(readFileSync(join(f.install, "dist", "index.html"), "utf8"), "static files 2.0.0");
    assert.equal(readFileSync(join(f.backup, "dist", "index.html"), "utf8"), "static files 1.0.0");
    assert.equal(read(join(f.attempt, "health.json")).version, "2.0.0");
  } finally { restore(); }
});

test("a valid archive whose digest differs from the official asset digest never reaches the install", { skip: posixOnly }, async () => {
  const f = await fixture("wrong-digest", { binary: true });
  const archive = gzipSync(releaseArchive(join(f.work, "candidate"), worker.hostReleaseName()));
  const restore = stubReleaseFetch(archive, { digest: "sha256:" + createHash("sha256").update("some other asset").digest("hex") });
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
    assert.match(status().operation.error, /digest/i);
    assert.equal(alive(f.daemon.pid), true);
    assert.equal(readFileSync(join(f.install, "dist", "index.html"), "utf8"), "static files 1.0.0");
    assert.equal(existsSync(f.backup), false);
  } finally { restore(); }
});

test("a release without an official digest fails before any daemon stop", { skip: posixOnly }, async () => {
  const f = await fixture("no-digest", { binary: true });
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ tag_name: "v2.0.0", assets: [{ name: `${worker.hostReleaseName()}.tar.gz` }] });
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
    assert.match(status().operation.error, /digest/i);
    assert.equal(alive(f.daemon.pid), true);
  } finally { globalThis.fetch = original; }
});

test("a binary candidate that dies at launch restores the whole old release including its static files", { skip: posixOnly }, async () => {
  const f = await fixture("binary-rollback", { binary: true, candidate: "exit" });
  const archive = gzipSync(releaseArchive(join(f.work, "candidate"), worker.hostReleaseName()));
  const restore = stubReleaseFetch(archive, {});
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
    assert.equal(readFileSync(join(f.install, "dist", "index.html"), "utf8"), "static files 1.0.0");
    assert.equal(read(join(f.attempt, "health.json")).version, "1.0.0");
    assert.match(status().operation.error, /previous host release restored/);
  } finally { restore(); }
});

test("a binary candidate whose omp fails its preflight never stops the daemon or touches the install", { skip: posixOnly }, async () => {
  const f = await fixture("binary-preflight", { binary: true, candidate: "no-hello" });
  const archive = gzipSync(releaseArchive(join(f.work, "candidate"), worker.hostReleaseName()));
  const restore = stubReleaseFetch(archive, {});
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
    assert.match(status().operation.error, /cannot start a session: preflight failed: .*ompweb-omp: no hello within 30 s/);
    assert.equal(alive(f.daemon.pid), true);
    assert.equal(readFileSync(join(f.install, "dist", "index.html"), "utf8"), "static files 1.0.0");
    assert.equal(existsSync(f.backup), false);
  } finally { restore(); }
});

test("a binary release without its runner fetches it with its own fetch-omp before its preflight", { skip: posixOnly }, async () => {
  const f = await fixture("binary-fetch", { binary: true, candidate: "fetch-omp" });
  const archive = gzipSync(releaseArchive(join(f.work, "candidate"), worker.hostReleaseName()));
  const restore = stubReleaseFetch(archive, {});
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 0, outcome(f));
    assert.equal(readFileSync(join(f.install, "steps"), "utf8"), "fetch-omp\npreflight\n");
    assert.equal(existsSync(join(f.install, "ompweb-omp")), true, "the fetched runner is part of the new install");
  } finally { restore(); }
});

test("a binary candidate that cannot fetch its runner never stops the daemon", { skip: posixOnly }, async () => {
  const f = await fixture("binary-fetch-fails", { binary: true, candidate: "fetch-fails" });
  const archive = gzipSync(releaseArchive(join(f.work, "candidate"), worker.hostReleaseName()));
  const restore = stubReleaseFetch(archive, {});
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
    assert.match(status().operation.error, /could not fetch its omp: fetch-omp failed: Could not fetch ompweb's omp from https:\/\/github\.com\/x/);
    assert.equal(alive(f.daemon.pid), true);
    assert.equal(readFileSync(join(f.install, "dist", "index.html"), "utf8"), "static files 1.0.0");
  } finally { restore(); }
});

test("a binary candidate built before the preflight command ships a runner, so it is refused before any stop", { skip: posixOnly }, async () => {
  const f = await fixture("binary-no-preflight", { binary: true, candidate: "no-preflight" });
  const archive = gzipSync(releaseArchive(join(f.work, "candidate"), worker.hostReleaseName()));
  const restore = stubReleaseFetch(archive, {});
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
    assert.equal(status().operation.error, "The new host release has no preflight command to check its omp with");
    assert.equal(alive(f.daemon.pid), true);
    assert.equal(readFileSync(join(f.install, "dist", "index.html"), "utf8"), "static files 1.0.0");
  } finally { restore(); }
});

test("the updater looks for the marker only lib/hosts/preflight.ts embeds", async () => {
  const { PREFLIGHT_MARKER } = await import("./preflight.ts");
  assert.equal(Buffer.from(worker.PREFLIGHT_MARKER_BASE64, "base64").toString(), PREFLIGHT_MARKER);
});

test("an installation already used by another process is refused without stopping the daemon", async () => {
  const f = await fixture("shared");
  await idleWebOn(f.install);
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
  assert.match(status().operation.error, /web server first.*shared/i);
  assert.equal(versionOf(f.install), "1.0.0");
  assert.equal(alive(f.daemon.pid), true);
});

test("a process that starts using the installation while the candidate stages is caught before the daemon stops", async () => {
  const f = await fixture("shared-after-stage", { webDuringInstall: true });
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
    assert.match(status().operation.error, /shared/i);
    assert.equal(versionOf(f.install), "1.0.0");
    assert.equal(alive(f.daemon.pid), true);
    assert.equal(existsSync(f.backup), false);
  } finally { try { process.kill(Number(readFileSync(f.webPidFile, "utf8")), "SIGTERM"); } catch {} }
});

test("a shared npm installation already holding the candidate restarts only the host", async () => {
  const f = await fixture("restart-only", { restartOnly: true });
  const web = await idleWebOn(f.install);
  rmSync(f.work + "/manager.cjs", { force: true });
  rmSync(f.work + "/manager.cmd", { force: true });
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 0, outcome(f));
  assert.equal(alive(web.pid), true);
  assert.equal(versionOf(f.install), "2.0.0");
  assert.equal(existsSync(f.backup), false);
  assert.equal(read(join(f.attempt, "health.json")).version, "2.0.0");
});

test("a shared binary installation already holding the candidate restarts only the host", { skip: posixOnly }, async () => {
  const f = await fixture("restart-only-binary", { binary: true, restartOnly: true });
  const web = await idleWebOn(f.install);
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("restart-only must not download a release"); };
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 0, outcome(f));
    assert.equal(alive(web.pid), true);
    assert.equal(existsSync(f.backup), false);
    assert.equal(read(join(f.attempt, "health.json")).version, "2.0.0");
  } finally { globalThis.fetch = original; }
});

test("restart-only of a binary installation from before the preflight command restarts it unchecked", { skip: posixOnly }, async () => {
  const f = await fixture("restart-only-no-preflight", { binary: true, restartOnly: true, installKind: "no-preflight" });
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("restart-only must not download a release"); };
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 0, outcome(f));
    assert.equal(read(join(f.attempt, "health.json")).version, "2.0.0");
  } finally { globalThis.fetch = original; }
});

test("restart-only refuses an installation that no longer holds the candidate and leaves the daemon running", async () => {
  const f = await fixture("restart-stale", { restartOnly: true });
  writeFileSync(join(f.install, "package.json"), JSON.stringify({ name: "@Splinterjke/ompweb", version: "1.0.0" }));
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
  assert.match(status().operation.error, /no longer contains/);
  assert.equal(alive(f.daemon.pid), true);
});

test("restart-only binary refuses an executable that reports another version", { skip: posixOnly }, async () => {
  const f = await fixture("restart-stale-binary", { binary: true, restartOnly: true });
  writeRelease(f.install, "1.0.0", "ack", { binary: true });
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
  assert.match(status().operation.error, /no longer contains/);
  assert.equal(alive(f.daemon.pid), true);
});

test("restart-only launch failure is durable and does not claim the old runtime can be restored", async () => {
  const f = await fixture("restart-failure", { restartOnly: true });
  writeRelease(f.install, "2.0.0", "exit");
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
  const { operation } = status();
  assert.equal(operation.state, "failed");
  assert.match(operation.error, /previous loaded runtime cannot be restored/);
});

test("a prepare-only worker stages and preflights without stopping, then cancellation leaves the host unchanged", async () => {
  const f = await fixture("prepared-cancel", { prepareOnly: true });
  const running = worker.runHostUpdateWorker(f.descriptorPath);
  assert.equal((await prepared(f)).state, "running");
  assert.equal(alive(f.daemon.pid), true);
  assert.equal(versionOf(f.install), "1.0.0");
  worker.writeHostUpdateDecision("prepared-cancel", "cancel");
  assert.equal(await running, 1);
  assert.equal(alive(f.daemon.pid), true);
  assert.equal(versionOf(f.install), "1.0.0");
  assert.match(status().operation.error, /cancel/i);
});

test("an expired prepare gate cancels before stop and removes only its staged candidate", async () => {
  const f = await fixture("prepared-expired", { prepareOnly: true });
  writeFileSync(join(stateRoot, "status.json"), JSON.stringify({ ...status(), startedAt: Date.now() - 30 * 60 * 1000 - 1 }), { mode: 0o600 });
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
  assert.equal(alive(f.daemon.pid), true);
  assert.equal(versionOf(f.install), "1.0.0");
  assert.equal(existsSync(join(dirname(f.install), ".ompweb-staging-prepared-expired")), false);
  assert.match(status().operation.error, /expired/i);
});

test("a prepared worker accepts the matching commit idempotently and executes it once", async () => {
  const f = await fixture("prepared-commit", { prepareOnly: true });
  const running = worker.runHostUpdateWorker(f.descriptorPath);
  await prepared(f);
  const first = worker.writeHostUpdateDecision("prepared-commit", "commit");
  assert.equal(first.prepared, true);
  assert.deepEqual(worker.writeHostUpdateDecision("prepared-commit", "commit"), first);
  assert.throws(() => worker.writeHostUpdateDecision("prepared-commit", "cancel"), /different decision/i);
  assert.equal(await running, 0, outcome(f));
  assert.equal(versionOf(f.install), "2.0.0");
  assert.equal(status().operation.state, "succeeded");
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1, "the worker lease prevents a second execution");
});

test("a repeated worker descriptor cannot install or start a second daemon", async () => {
  const f = await fixture("duplicate");
  writeFileSync(join(f.attempt, "worker.lock"), "123", { mode: 0o600 });
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
  assert.equal(alive(f.daemon.pid), true);
  assert.equal(versionOf(f.install), "1.0.0");
});

test("a recycled daemon pid is never signalled: the recorded process identity must still match", async () => {
  const f = await fixture("identity-mismatch", { identity: "recycled:not-the-recorded-start-time" });
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
  assert.match(status().operation.error, /process identity/i);
  assert.equal(alive(f.daemon.pid), true);
  assert.equal(versionOf(f.install), "1.0.0");
});

test("a daemon that already exited is not an error: the update proceeds without signalling anything", async () => {
  const f = await fixture("dead-original");
  f.daemon.kill("SIGKILL");
  while (alive(f.daemon.pid)) await wait(50);
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 0, outcome(f));
  assert.equal(versionOf(f.install), "2.0.0");
});

test("a prepared update of an exited daemon keeps its immutable descriptor while retiring the old instance", async () => {
  const f = await fixture("prepared-dead-original", { prepareOnly: true });
  f.daemon.kill("SIGKILL");
  while (alive(f.daemon.pid)) await wait(50);
  const descriptor = readFileSync(f.descriptorPath, "utf8");
  const running = worker.runHostUpdateWorker(f.descriptorPath);
  await prepared(f);
  worker.writeHostUpdateDecision("prepared-dead-original", "commit");
  assert.equal(await running, 0, outcome(f));
  assert.equal(readFileSync(f.descriptorPath, "utf8"), descriptor);
  assert.equal(versionOf(f.install), "2.0.0");
});

test("the process identity is stable and paired with its separately recorded pid", async () => {
  const other = spawn(nodeBinary(), ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  children.push(other);
  const first = await ids.processStartIdentity(process.pid);
  assert.ok(first && first === await ids.processStartIdentity(process.pid));
  if (process.platform === "linux") {
    const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    assert.equal(first, `linux:${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${start}`, "immutable historical descriptors retain the same identity format");
  }
  if (process.platform === "win32") assert.match(first, /^win32:\d+$/, "Windows persisted identities contain only the start ticks");
  const otherIdentity = await ids.processStartIdentity(other.pid);
  assert.ok(otherIdentity);
  assert.notDeepEqual({ pid: other.pid, identity: otherIdentity }, { pid: process.pid, identity: first });
  other.kill();
  while (alive(other.pid)) await wait(50);
  assert.equal(await ids.processStartIdentity(other.pid), null);
});

test("copied standalone worker runs on Node without the original package or Bun globals", async () => {
  const f = await fixture("standalone");
  writeFileSync(join(f.attempt, "package.json"), '{"type":"commonjs"}');
  // The same copy the engine makes: the worker and the modules it imports at runtime, beside it as .mts.
  const copy = updates.copyHostWorkerSources(fileURLToPath(new URL("./update-worker.ts", import.meta.url)), f.attempt);
  const child = spawn(nodeBinary(), [copy, "--host-update-descriptor", f.descriptorPath], { env: process.env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (data) => { stderr += data; });
  const code = await new Promise((done, reject) => { child.once("exit", done); child.once("error", reject); });
  assert.equal(code, 0, `${stderr}\n${outcome(f)}`);
  assert.equal(status().operation.state, "succeeded");
});

/** Runs `copy` as a launched worker runs: `runtime` with the descriptor. */
async function runCopiedWorker(runtime, copy, f) {
  const child = spawn(runtime, [copy, "--host-update-descriptor", f.descriptorPath], { env: process.env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (data) => { stderr += data; });
  const code = await new Promise((done, reject) => { child.once("exit", done); child.once("error", reject); });
  return { code, stderr };
}

test("a copied worker runs under Bun too, from the private copies beside it and not the install it replaces", { skip: process.versions.bun ? false : "the suite runs under Bun; this test needs the Bun that runs it" }, async () => {
  // A web server on Bun (npm install) starts local recovery with this same loose copy; it is not a compiled binary with embedded modules.
  const f = await fixture("standalone-bun");
  const copy = updates.copyHostWorkerSources(fileURLToPath(new URL("./update-worker.ts", import.meta.url)), f.attempt);
  const { code, stderr } = await runCopiedWorker(process.execPath, copy, f);
  assert.equal(code, 0, `${stderr}\n${outcome(f)}`);
  assert.equal(status().operation.state, "succeeded");
  assert.equal(versionOf(f.install), "2.0.0");
  assert.equal(read(join(f.attempt, "health.json")).version, "2.0.0");
});

test("a copied worker launched through a symlinked directory still runs the update", async (t) => {
  const f = await fixture("symlink-entry");
  updates.copyHostWorkerSources(fileURLToPath(new URL("./update-worker.ts", import.meta.url)), f.attempt);
  const linkDir = join(f.work, "linked-agent");
  try { symlinkSync(f.attempt, linkDir, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if (error?.code === "EPERM") return t.skip("Creating symbolic links requires additional privileges on this platform");
    throw error;
  }
  const linked = join(linkDir, "worker.mts");
  assert.notEqual(realpathSync(linked), linked);
  const { code, stderr } = await runCopiedWorker(nodeBinary(), linked, f);
  assert.equal(code, 0, `${stderr}\n${outcome(f)}`);
  assert.equal(status().operation.state, "succeeded");
  assert.equal(versionOf(f.install), "2.0.0");
});

test("a historical updater that copies only the worker file still runs it on Node, loading the lifecycle from the owned installation", async () => {
  // The restart-only worker of a daemon that predates the flat copies: no dependencies beside it, no release repository.
  const f = await fixture("single-file", { restartOnly: true });
  const shim = join(f.work, "node_modules", "jiti");
  mkdirSync(shim, { recursive: true });
  writeFileSync(join(shim, "package.json"), '{"name":"jiti","main":"index.js"}');
  writeFileSync(join(shim, "index.js"), `module.exports = require(${JSON.stringify(jitiPath)});`);
  const descriptor = read(f.descriptorPath);
  delete descriptor.releaseRepo;
  writeFileSync(f.descriptorPath, JSON.stringify(descriptor), { mode: 0o600 });
  const copy = join(f.attempt, "worker.mts");
  copyFileSync(fileURLToPath(new URL("./update-worker.ts", import.meta.url)), copy);
  assert.deepEqual(readdirSync(f.attempt).filter((name) => name.endsWith(".mts")), ["worker.mts"]);
  const { code, stderr } = await runCopiedWorker(nodeBinary(), copy, f);
  assert.equal(code, 0, `${stderr}\n${outcome(f)}`);
  assert.equal(status().operation.state, "succeeded");
  assert.equal(read(join(f.attempt, "health.json")).version, "2.0.0");
  assert.equal(alive(f.daemon.pid), false);
});

/** The artifacts of a finished attempt the way the worker leaves them. */
function finishedAttempt(id, install, seconds, siblings = ["backup", "failed", "staging"]) {
  const attempt = join(stateRoot, id);
  mkdirSync(attempt, { recursive: true, mode: 0o700 });
  const descriptor = join(attempt, "descriptor.json");
  writeFileSync(descriptor, JSON.stringify({ id, installDir: install }), { mode: 0o600 });
  utimesSync(descriptor, seconds, seconds);
  writeFileSync(join(attempt, "runtime"), "a copied executable");
  writeFileSync(join(attempt, "worker.mts"), "worker");
  for (const kind of siblings) {
    const dir = join(dirname(install), `.ompweb-${kind}-${id}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "release.txt"), id);
  }
  return attempt;
}
function pruneScenario(name) {
  const install = join(base, name, "node_modules", "@Splinterjke", "ompweb");
  mkdirSync(install, { recursive: true });
  for (let dir = install; dir !== base; dir = dirname(dir)) chmodSync(dir, 0o755);
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  return { install, parent: dirname(install) };
}
const latestStatus = (id, state = "succeeded") => writeFileSync(join(stateRoot, "status.json"), JSON.stringify({ operation: { id, target: "ompweb", version: "2.0.0", state }, startedAt: Date.now(), daemonPid: 4242 }), { mode: 0o600 });

test("pruning keeps only the newest rollback backup and deletes only what a trusted attempt proves it created", () => {
  const { install, parent } = pruneScenario("prune");
  finishedAttempt("prune-a", install, 1000);
  finishedAttempt("prune-b", install, 2000);
  const latest = finishedAttempt("prune-c", install, 3000);
  latestStatus("prune-c");
  // Not provably ours: no attempt descriptor, a descriptor for another install, and a symlink named like a staging dir.
  mkdirSync(join(parent, ".ompweb-backup-user-data"));
  const otherInstall = join(base, "prune-other", "node_modules", "@Splinterjke", "ompweb");
  mkdirSync(otherInstall, { recursive: true });
  const other = finishedAttempt("prune-other-install", otherInstall, 500);
  mkdirSync(join(parent, ".ompweb-failed-prune-other-install"));
  const outside = join(base, "outside-the-install");
  mkdirSync(outside);
  writeFileSync(join(outside, "precious.txt"), "keep");
  const link = finishedAttempt("prune-link", install, 100, []);
  if (!windows) symlinkSync(outside, join(parent, ".ompweb-staging-prune-link"));

  worker.pruneHostUpdateArtifacts(install);

  assert.equal(existsSync(join(parent, ".ompweb-backup-prune-c")), true);
  for (const id of ["prune-a", "prune-b"]) assert.equal(existsSync(join(parent, `.ompweb-backup-${id}`)), false, `old backup ${id}`);
  for (const id of ["prune-a", "prune-b", "prune-c"]) {
    assert.equal(existsSync(join(parent, `.ompweb-failed-${id}`)), false, `failed ${id}`);
    assert.equal(existsSync(join(parent, `.ompweb-staging-${id}`)), false, `staging ${id}`);
  }
  assert.equal(existsSync(join(stateRoot, "prune-a")), false);
  assert.equal(existsSync(join(stateRoot, "prune-b")), false);
  assert.equal(existsSync(join(latest, "descriptor.json")), true);
  assert.equal(existsSync(join(latest, "runtime")), false);
  assert.equal(existsSync(join(latest, "worker.mts")), false);
  assert.equal(existsSync(join(parent, ".ompweb-backup-user-data")), true);
  assert.equal(existsSync(join(parent, ".ompweb-failed-prune-other-install")), true);
  assert.equal(existsSync(join(other, "runtime")), true);
  assert.equal(readFileSync(join(outside, "precious.txt"), "utf8"), "keep");
  if (!windows) {
    assert.equal(existsSync(join(parent, ".ompweb-staging-prune-link")), true);
    assert.equal(existsSync(link), true, "an attempt whose staging path is a link is not provably ours");
  }
});

test("pruning leaves everything alone while an update is running and keeps the finishing attempt's failed candidate", () => {
  const { install, parent } = pruneScenario("prune-running");
  finishedAttempt("running-a", install, 1000);
  latestStatus("running-a", "running");
  worker.pruneHostUpdateArtifacts(install);
  assert.equal(existsSync(join(parent, ".ompweb-staging-running-a")), true);
  assert.equal(existsSync(join(stateRoot, "running-a", "runtime")), true);

  finishedAttempt("keep-b", install, 2000);
  latestStatus("keep-b");
  worker.pruneHostUpdateArtifacts(install, { keepAttempt: "keep-b" });
  assert.equal(existsSync(join(parent, ".ompweb-failed-keep-b")), true, "the finishing attempt's failed candidate stays for diagnosis");
  assert.equal(existsSync(join(parent, ".ompweb-failed-running-a")), false);
  assert.equal(existsSync(join(stateRoot, "keep-b", "runtime")), false);
});

test("a legacy restart-only descriptor needs no release repository and still verifies the new daemon", async () => {
  const f = await fixture("legacy-restart-only", { restartOnly: true });
  const descriptor = read(f.descriptorPath);
  delete descriptor.releaseRepo;
  writeFileSync(f.descriptorPath, JSON.stringify(descriptor), { mode: 0o600 });
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 0, outcome(f));
  assert.equal(read(join(f.attempt, "health.json")).version, "2.0.0");
  assert.equal(existsSync(f.backup), false);
  assert.equal(alive(f.daemon.pid), false);
});

test("a normal update records neither a force nor a commit", async () => {
  const f = await fixture("normal-record");
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 0, outcome(f));
  const { operation } = status();
  assert.deepEqual([operation.state, operation.force, operation.committing], ["succeeded", undefined, undefined]);
});

test("a descriptor an earlier engine wrote is inspected before updating", async () => {
  const good = await fixture("legacy-descriptor");
  const descriptor = read(good.descriptorPath);
  delete descriptor.process;
  writeFileSync(good.descriptorPath, JSON.stringify({ ...descriptor, daemonIdentity: good.snapshot.identity, systemd: null }), { mode: 0o600 });
  assert.equal(await worker.runHostUpdateWorker(good.descriptorPath), 0, outcome(good));
  assert.equal(versionOf(good.install), "2.0.0");
});

test("an earlier engine's descriptor remains bound to its recorded process identity", async () => {
  const recycled = await fixture("legacy-recycled");
  const descriptor = read(recycled.descriptorPath);
  delete descriptor.process;
  writeFileSync(recycled.descriptorPath, JSON.stringify({ ...descriptor, daemonIdentity: "recycled:not-the-recorded-start-time", systemd: null }), { mode: 0o600 });
  assert.equal(await worker.runHostUpdateWorker(recycled.descriptorPath), 1);
  assert.match(status().operation.error, /process identity/i);
  assert.equal(alive(recycled.daemon.pid), true);
  assert.equal(versionOf(recycled.install), "1.0.0");
});

test("a forced update ends the daemon and the sessions it owns without taking them for sharers, then the new daemon acknowledges", { skip: windows ? "the stand-in daemon ends its session on SIGTERM; Windows has no such signal" : false }, async () => {
  const f = await fixture("force-sessions", { force: true, sessions: "owned" });
  const [session] = sessionPidsOf(f);
  assert.equal(alive(session), true);
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 0, outcome(f));
  const { operation } = status();
  assert.deepEqual([operation.state, operation.force, operation.committing], ["succeeded", true, true], "the commit that freezes new sessions is recorded before the stop");
  assert.equal(versionOf(f.install), "2.0.0");
  assert.equal(alive(f.daemon.pid), false);
  assert.equal(alive(session), false);
  assert.equal(read(join(f.attempt, "health.json")).version, "2.0.0");
});

test("force never replaces an installation an independent process uses, and ends nothing", { skip: windows ? "the stand-in daemon ends its session on SIGTERM; Windows has no such signal" : false }, async () => {
  const f = await fixture("force-shared", { force: true, sessions: "owned" });
  const [session] = sessionPidsOf(f);
  await idleWebOn(f.install);
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
  assert.match(status().operation.error, /web server first.*shared/i);
  assert.equal(status().operation.committing, undefined, "refused before the commit");
  assert.equal(alive(f.daemon.pid), true);
  assert.equal(alive(session), true);
  assert.equal(versionOf(f.install), "1.0.0");
});

test("a session that outlives the stopped daemon stops the swap and the old release is restarted", { skip: windows ? "the stand-in daemon leaves its session on SIGTERM; Windows has no such signal" : false, timeout: 120_000 }, async () => {
  const f = await fixture("force-orphan", { force: true, sessions: "orphan" });
  const [session] = sessionPidsOf(f);
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1, outcome(f));
  const { operation } = status();
  assert.match(operation.error, /shared with another running process.*did not free it/);
  assert.match(operation.error, /previous host release restored/);
  assert.equal(versionOf(f.install), "1.0.0");
  assert.equal(existsSync(f.backup), false, "nothing was swapped");
  assert.equal(alive(f.daemon.pid), false);
  assert.equal(read(join(f.attempt, "health.json")).version, "1.0.0");
  assert.equal(alive(session), true, "the independent process is untouched");
});

test("force never waives the disable setting", async () => {
  const disabled = await fixture("force-disabled", { force: true });
  process.env.OMP_WEB_DISABLE_AUTOUPDATE = "1";
  try { assert.equal(await worker.runHostUpdateWorker(disabled.descriptorPath), 1); } finally { delete process.env.OMP_WEB_DISABLE_AUTOUPDATE; }
  assert.match(status().operation.error, /disabled/i);
  assert.equal(alive(disabled.daemon.pid), true);
  assert.equal(versionOf(disabled.install), "1.0.0");
});

test("force never waives the daemon's process identity", async () => {
  const recycled = await fixture("force-recycled", { force: true, identity: "recycled:not-the-recorded-start-time" });
  assert.equal(await worker.runHostUpdateWorker(recycled.descriptorPath), 1);
  assert.match(status().operation.error, /process identity/i);
  assert.equal(alive(recycled.daemon.pid), true);
  assert.equal(versionOf(recycled.install), "1.0.0");
});

test("force never waives release integrity: a digest mismatch leaves the daemon and the install untouched", { skip: posixOnly }, async () => {
  const f = await fixture("force-wrong-digest", { binary: true, force: true });
  const archive = gzipSync(releaseArchive(join(f.work, "candidate"), worker.hostReleaseName()));
  const restore = stubReleaseFetch(archive, { digest: "sha256:" + createHash("sha256").update("some other asset").digest("hex") });
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
    assert.match(status().operation.error, /digest/i);
    assert.equal(status().operation.committing, undefined, "staging failed before the commit");
    assert.equal(alive(f.daemon.pid), true);
    assert.equal(readFileSync(join(f.install, "dist", "index.html"), "utf8"), "static files 1.0.0");
  } finally { restore(); }
});

// If a test deadline expires, do not let its still-running worker mutate the next fixture's shared status.
async function receiptWorker(t, f) {
  const completion = worker.runHostUpdateWorker(f.descriptorPath);
  t.after(async () => { await completion; });
  return completion;
}

test("a maintenance receipt acknowledges this operation's preflight proof and approved protocol", { timeout: 30_000 }, async (t) => {
  const accepted = await fixture("receipt-accepted", { candidate: "receipt", receipt: { min: 12, max: 12 } });
  assert.equal(await receiptWorker(t, accepted), 0, outcome(accepted));
  const health = read(join(accepted.attempt, "health.json"));
  assert.equal(health.receipt, read(join(accepted.attempt, "preflight.json")).nonce);
  assert.equal(health.protocol, 12);
  assert.equal(versionOf(accepted.install), "2.0.0");
});

for (const [id, candidate, receipt] of [["receipt-forged", "forged-receipt", { min: 12, max: 12 }], ["receipt-range", "out-of-range-receipt", { min: 12, max: 12 }], ["receipt-unapproved", "forged-receipt", undefined]]) {
  test(`a maintenance receipt rejects ${id} and restores the previous host`, { timeout: 30_000 }, async (t) => {
    const f = await fixture(id, { candidate, receipt });
    assert.equal(await receiptWorker(t, f), 1, outcome(f));
    assert.match(status().operation.error, /maintenance receipt does not match/, outcome(f));
    assert.match(status().operation.error, /previous host release restored/, outcome(f));
    assert.equal(versionOf(f.install), "1.0.0", outcome(f));
    assert.equal(read(join(f.attempt, "health.json")).version, "1.0.0", outcome(f));
  });
}

test("a live candidate's bare acknowledgement cannot satisfy a required maintenance receipt", { timeout: 30_000 }, async (t) => {
  const f = await fixture("receipt-missing", { receipt: { min: 12, max: 12 } });
  writeFileSync(join(f.work, "candidate", "bin", "omp-web-host.js"), `
    const fs=require("node:fs"),path=require("node:path");
    const root=path.join(process.env.PI_CODING_AGENT_DIR,"omp-web","host-update");
    const {id,version}=JSON.parse(fs.readFileSync(path.join(root,"status.json"),"utf8")).operation;
    fs.writeFileSync(path.join(root,id,"health.json"),JSON.stringify({id,version,pid:process.pid}),{mode:0o600});
    setInterval(()=>{},1000);
  `);
  assert.equal(await receiptWorker(t, f), 1, outcome(f));
  assert.equal(status().operation.state, "failed", outcome(f));
  assert.equal(versionOf(f.install), "1.0.0");
  assert.equal(read(join(f.attempt, "health.json")).version, "1.0.0");
});

test("a signalled daemon exiting beyond one stop wait is reconciled and the unchanged old release restarts", { skip: windows ? "delayed SIGTERM shutdown is POSIX behaviour" : false, timeout: 90_000 }, async () => {
  const f = await fixture("delayed-stop", { shutdownDelay: 11_000 });
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1, outcome(f));
  assert.equal(status().operation.state, "failed", outcome(f));
  assert.equal(versionOf(f.install), "1.0.0");
  assert.equal(alive(f.daemon.pid), false);
  const health = read(join(f.attempt, "health.json"));
  assert.equal(health.version, "1.0.0");
  assert.equal(alive(health.pid), true);
  assert.equal(existsSync(f.backup), false);
});

test("a pending stop reconciles an exit during the asynchronous start-identity read", { skip: windows ? "delayed SIGTERM shutdown is POSIX behaviour" : false, timeout: 90_000 }, async () => {
  const f = await fixture("stop-identity-exit-race", { shutdownDelay: 11_000 });
  const copy = updates.copyHostWorkerSources(fileURLToPath(new URL("./update-worker.ts", import.meta.url)), f.attempt);
  const pending = join(f.attempt, "stop-pending");
  renameSync(join(f.attempt, "upgrade-process.mts"), join(f.attempt, "actual-upgrade-process.mts"));
  renameSync(join(f.attempt, "process-identity.mts"), join(f.attempt, "actual-process-identity.mts"));
  writeFileSync(join(f.attempt, "upgrade-process.mts"), `
    export * from "./actual-upgrade-process.mts";
    import { stopUpgradeProcess as stop } from "./actual-upgrade-process.mts";
    import { writeFileSync } from "node:fs";
    export async function stopUpgradeProcess(plan) {
      try { return await stop(plan); }
      catch (error) { if(error.code==="stop_pending") writeFileSync(${JSON.stringify(pending)},"yes"); throw error; }
    }
  `, { mode: 0o600 });
  writeFileSync(join(f.attempt, "process-identity.mts"), `
    export * from "./actual-process-identity.mts";
    import { isProcessAlive, processStartIdentity as identity } from "./actual-process-identity.mts";
    import { existsSync } from "node:fs";
    export async function processStartIdentity(pid) {
      if(pid===${f.daemon.pid} && existsSync(${JSON.stringify(pending)})) {
        if(!isProcessAlive(pid)) throw new Error("Race fixture did not observe the original alive");
        const deadline=Date.now()+15000;
        while(isProcessAlive(pid)) {
          if(Date.now()>deadline) throw new Error("Race fixture daemon did not exit");
          await new Promise(resolve=>setTimeout(resolve,20));
        }
        return null;
      }
      return identity(pid);
    }
  `, { mode: 0o600 });
  const { code, stderr } = await runCopiedWorker(nodeBinary(), copy, f);
  assert.equal(code, 1, stderr);
  assert.equal(existsSync(pending), true, "the real first stop wait timed out");
  assert.equal(status().operation.state, "failed", outcome(f));
  assert.match(status().operation.error, /previous host release restored/, outcome(f));
  assert.equal(alive(f.daemon.pid), false);
  const health = read(join(f.attempt, "health.json"));
  assert.equal(health.version, "1.0.0");
  assert.equal(alive(health.pid), true);
  assert.equal(versionOf(f.install), "1.0.0");
  assert.equal(existsSync(f.backup), false);
});

test("a pending stop whose process identity changes retains recovery-required state and its claim", { skip: windows ? "delayed SIGTERM shutdown is POSIX behaviour" : false, timeout: 90_000 }, async () => {
  // The daemon must still be alive when reconciliation reads its identity: the stop wait is 10 s, so an 11 s
  // shutdown left a ~1 s margin, and a loaded runner (a slow identity read, a stalled worker) observed the
  // daemon as already gone — reconcilePendingStop then returned success, the worker rolled back and a
  // replacement started beside the uncertain original (health.json appeared, :1127 failed on Ubuntu and macOS).
  // 60 s keeps the daemon alive through reconciliation with a wide margin; the test still ends at ~11 s
  // because the identity mismatch fails reconciliation on its first read, and the after-hook SIGKILLs the
  // lingering daemon. The neighbouring delayed-stop / stop-identity-exit-race tests keep 11 s on purpose:
  // they need the daemon to exit for their own reconciliation path.
  const f = await fixture("unreconciled-stop", { shutdownDelay: 60_000 });
  const lock = join(stateRoot, "lock.json");
  writeFileSync(lock, JSON.stringify({ id: "unreconciled-stop", pid: process.pid, at: Date.now() }), { mode: 0o600 });
  const copy = updates.copyHostWorkerSources(fileURLToPath(new URL("./update-worker.ts", import.meta.url)), f.attempt);
  renameSync(join(f.attempt, "upgrade-process.mts"), join(f.attempt, "actual-upgrade-process.mts"));
  // Real signalling and its bounded wait, then a recycled/unverifiable identity during reconciliation.
  writeFileSync(join(f.attempt, "upgrade-process.mts"), `
    export * from "./actual-upgrade-process.mts";
    import { stopUpgradeProcess as stop } from "./actual-upgrade-process.mts";
    export async function stopUpgradeProcess(plan) {
      try { return await stop(plan); }
      catch (error) { if(error.code==="stop_pending") plan.current.identity="no-longer-the-inspected-start"; throw error; }
    }
  `, { mode: 0o600 });
  const { code, stderr } = await runCopiedWorker(nodeBinary(), copy, f);
  assert.equal(code, 1, stderr);
  assert.equal(status().operation.state, "running", outcome(f));
  assert.equal(status().operation.recoveryRequired, true, outcome(f));
  assert.equal(status().operation.committing, true, outcome(f));
  assert.equal(read(lock).id, "unreconciled-stop");
  assert.equal(existsSync(join(f.attempt, "health.json")), false, "no replacement starts beside an uncertain original");
  assert.equal(versionOf(f.install), "1.0.0");
  rmSync(lock); // End this test's deliberately retained admission before creating an unrelated fixture.
});

test("supervisor control denial refuses the host worker before staging or signalling", async () => {
  const f = await fixture("control-denied");
  const invoked = join(f.work, "manager-invoked");
  writeFileSync(join(f.work, "manager.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(invoked)},"yes");process.exit(1);`);
  const copy = updates.copyHostWorkerSources(fileURLToPath(new URL("./update-worker.ts", import.meta.url)), f.attempt);
  renameSync(join(f.attempt, "upgrade-process.mts"), join(f.attempt, "actual-upgrade-process.mts"));
  writeFileSync(join(f.attempt, "upgrade-process.mts"), `
    export * from "./actual-upgrade-process.mts";
    export async function assertUpgradeProcessControl() { throw new Error("service control denied"); }
  `, { mode: 0o600 });
  const { code, stderr } = await runCopiedWorker(nodeBinary(), copy, f);
  assert.equal(code, 1, stderr);
  assert.equal(existsSync(invoked), false);
  assert.equal(alive(f.daemon.pid), true);
  assert.equal(versionOf(f.install), "1.0.0");
  assert.equal(status().operation.state, "failed");
});

test("a host under a restart-loop script is stopped and restarted through the loop, never beside it", { skip: windows ? "the restart loop is a POSIX shell script; Windows supervisors are inspected by their own native tests" : false, timeout: 120_000 }, async () => {
  const f = await fixture("restart-loop", { loop: true });
  assert.equal(f.snapshot.supervisor.kind, "restart-loop");
  assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 0, outcome(f));
  assert.equal(versionOf(f.install), "2.0.0");
  const health = read(join(f.attempt, "health.json"));
  assert.equal(health.version, "2.0.0");
  assert.equal(alive(f.snapshot.supervisor.pid), true, "the loop survives the update it supervises");
  assert.equal(Number(execFileSync("ps", ["-o", "ppid=", "-p", String(health.pid)], { encoding: "utf8" }).trim()), f.snapshot.supervisor.pid, "the new host is the loop's own child, not a second daemon beside it");
  assert.equal(alive(f.daemon.pid), false);
});

test("an exclusive Windows directory handle delays the swap until released", { skip: windows ? false : "native Windows directory handle" }, async (t) => {
  const dir = join(base, "locked-release");
  mkdirSync(dir);
  const release = await holdWindowsDirectory(dir);
  t.after(release);
  let released = false;
  const timer = setTimeout(async () => { await release(); released = true; }, 1200);
  t.after(() => clearTimeout(timer));
  await worker.moveHostRelease(dir, `${dir}-moved`);
  await release();
  assert.equal(released, true, "the directory must not move before the no-delete-sharing handle closes");
  assert.equal(existsSync(`${dir}-moved`), true);
  assert.equal(existsSync(dir), false);
});

test("a copied recovery worker resumes its drained daemon when staging fails", async () => {
  const f = await fixture("recovery-stage-failure");
  const descriptor = read(f.descriptorPath);
  descriptor.recovery = { drained: true };
  writeFileSync(f.descriptorPath, JSON.stringify(descriptor), { mode: 0o600 });
  // The real manager command fails before anything is stopped.
  writeFileSync(join(f.work, "manager.cjs"), "process.exit(1);");
  const { createHostControlServer } = await import("./host-control.ts");
  let drained = true;
  const endpoint = await createHostControlServer((command) => {
    if (command === "resume") drained = false;
    return { pid: f.daemon.pid, version: "1.0.0", protocol: 12, linked: true, drained, executable: nodeBinary(), entrypoint: join(f.install, "bin", "omp-web-host.js") };
  });
  try {
    const copy = updates.copyHostWorkerSources(fileURLToPath(new URL("./update-worker.ts", import.meta.url)), f.attempt);
    const { code, stderr } = await runCopiedWorker(nodeBinary(), copy, f);
    assert.equal(code, 1, stderr);
    assert.equal(drained, false, outcome(f));
    assert.equal(status().operation.state, "failed");
    assert.equal(alive(f.daemon.pid), true);
    assert.equal(versionOf(f.install), "1.0.0");
  } finally { await endpoint.close(); }
});

test("cancelling a copied prepared recovery resumes its owned drain without stopping the host", async () => {
  const f = await fixture("recovery-prepared-cancel", { prepareOnly: true });
  const descriptor = read(f.descriptorPath);
  descriptor.recovery = { drained: true };
  writeFileSync(f.descriptorPath, JSON.stringify(descriptor), { mode: 0o600 });
  const { createHostControlServer } = await import("./host-control.ts");
  let drained = true;
  const endpoint = await createHostControlServer((command) => {
    if (command === "resume") drained = false;
    return { pid: f.daemon.pid, version: "1.0.0", protocol: 12, linked: true, drained, executable: nodeBinary(), entrypoint: join(f.install, "bin", "omp-web-host.js") };
  });
  try {
    const copy = updates.copyHostWorkerSources(fileURLToPath(new URL("./update-worker.ts", import.meta.url)), f.attempt);
    const running = runCopiedWorker(nodeBinary(), copy, f);
    await prepared(f);
    worker.writeHostUpdateDecision("recovery-prepared-cancel", "cancel");
    const { code, stderr } = await running;
    assert.equal(code, 1, stderr);
    assert.equal(drained, false, outcome(f));
    assert.equal(alive(f.daemon.pid), true);
    assert.equal(versionOf(f.install), "1.0.0");
  } finally { await endpoint.close(); }
});

test("the health acknowledgement gets its full window after the awaited restart", async () => {
  const f = await fixture("restart-health-window");
  const copy = updates.copyHostWorkerSources(fileURLToPath(new URL("./update-worker.ts", import.meta.url)), f.attempt);
  renameSync(join(f.attempt, "upgrade-process.mts"), join(f.attempt, "actual-upgrade-process.mts"));
  // Advance the worker's clock only after the real restart resolves, without a 31-second test sleep.
  writeFileSync(join(f.attempt, "upgrade-process.mts"), `
    export * from "./actual-upgrade-process.mts";
    import { restartUpgradeProcess as restart } from "./actual-upgrade-process.mts";
    export async function restartUpgradeProcess(...args) {
      const pid = await restart(...args);
      const now = Date.now;
      Date.now = () => now() + 31_000;
      return pid;
    }
  `, { mode: 0o600 });
  const { code, stderr } = await runCopiedWorker(nodeBinary(), copy, f);
  assert.equal(code, 0, stderr + outcome(f));
  assert.equal(status().operation.state, "succeeded");
  assert.equal(read(join(f.attempt, "health.json")).version, "2.0.0");
});

for (const installMethod of ["binary", "npm", "bun"]) test(`pinned ${installMethod} preflight rejects replaced external runner B before executing candidate code`, { skip: installMethod === "binary" ? posixOnly : false }, async () => {
  const release = join(base, `runner-pin-replaced-${installMethod}`);
  writeRelease(release, "2.0.0", "fetch-omp", { binary: installMethod === "binary" });
  if (installMethod !== "binary") {
    mkdirSync(join(release, "lib", "hosts"), { recursive: true });
    writeFileSync(join(release, "lib", "hosts", "preflight.ts"), "// preflight marker");
    writeFileSync(join(release, "bin", "omp-web.js"), 'require("node:fs").writeFileSync("candidate-executed", "unsafe");');
  }
  const asset = `ompweb-omp-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}${windows ? ".exe" : ""}`;
  const approved = pin("a".repeat(64));
  approved.assets[asset] = createHash("sha256").update("runner A").digest("hex");
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), `https://github.com/Splinterjke/ompweb/releases/download/v2.0.0/${asset}`);
    return new Response("runner B");
  };
  try {
    await assert.rejects(worker.preflightHostRelease({ version: "2.0.0", installMethod, runtime: nodeBinary(), releasePin: approved, requireReleasePin: true }, release), /approved.*runner.*digest|runner.*digest/i);
    assert.equal(existsSync(join(release, "candidate-executed")), false);
    assert.equal(existsSync(join(release, "steps")), false);
    assert.equal(existsSync(join(release, windows ? "ompweb-omp.exe" : "ompweb-omp")), false);
  } finally { globalThis.fetch = original; }
});

test("pinned binary preflight installs runner A atomically and never invokes mutable fetch-omp", { skip: posixOnly }, async () => {
  const release = join(base, "runner-pin-accepted");
  writeRelease(release, "2.0.0", "fetch-omp", { binary: true });
  const bytes = Buffer.from("#!/bin/sh\necho approved-runner-A\n");
  const asset = `ompweb-omp-${process.platform}-${process.arch}`;
  const approved = pin("a".repeat(64));
  approved.assets[asset] = createHash("sha256").update(bytes).digest("hex");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(bytes);
  try {
    await worker.preflightHostRelease({ version: "2.0.0", installMethod: "binary", releasePin: approved, requireReleasePin: true }, release);
    assert.deepEqual(readFileSync(join(release, "ompweb-omp")), bytes);
    assert.equal(readFileSync(join(release, "steps"), "utf8"), "preflight\n");
    assert.ok(!readdirSync(release).some((name) => name.endsWith(".partial")));
  } finally { globalThis.fetch = original; }
});

test("a pinned release missing its required external runner pin fails before candidate execution", { skip: posixOnly }, async () => {
  const release = join(base, "runner-pin-missing");
  writeRelease(release, "2.0.0", "fetch-omp", { binary: true });
  await assert.rejects(worker.preflightHostRelease({ version: "2.0.0", installMethod: "binary", releasePin: pin("a".repeat(64)), requireReleasePin: true }, release), /missing.*runner.*pin|runner.*pin.*missing/i);
  assert.equal(existsSync(join(release, "steps")), false);
});

test("an unchanged pinned web archive cannot execute replacement external runner B or stop the old daemon", { skip: posixOnly }, async () => {
  const f = await fixture("pin-external-runner-swap", { binary: true, candidate: "fetch-omp" });
  const archive = gzipSync(releaseArchive(join(f.work, "candidate"), worker.hostReleaseName()));
  const archiveDigest = createHash("sha256").update(archive).digest("hex");
  const asset = `ompweb-omp-${process.platform}-${process.arch}`;
  const approved = pin(archiveDigest);
  approved.assets[asset] = createHash("sha256").update("runner A").digest("hex");
  writeFileSync(f.descriptorPath, JSON.stringify({ ...read(f.descriptorPath), releasePin: approved, requireReleasePin: true }), { mode: 0o600 });
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const address = String(url);
    if (address.startsWith("https://api.github.com/")) return Response.json({ tag_name: "v2.0.0", assets: [
      { name: `${worker.hostReleaseName()}.tar.gz`, digest: `sha256:${archiveDigest}` },
      { name: asset, digest: `sha256:${createHash("sha256").update("runner B").digest("hex")}` },
    ] });
    return new Response(address.endsWith(`/${asset}`) ? "runner B" : archive);
  };
  try {
    assert.equal(await worker.runHostUpdateWorker(f.descriptorPath), 1);
    assert.match(status().operation.error, /approved runner digest mismatch/i);
    assert.equal(alive(f.daemon.pid), true);
    assert.equal(existsSync(f.backup), false);
    assert.equal(readFileSync(join(f.install, "dist", "index.html"), "utf8"), "static files 1.0.0");
  } finally { globalThis.fetch = original; }
});

test("an explicit operator runner override remains authoritative over managed runner pins", { skip: posixOnly }, async () => {
  const release = join(base, "runner-pin-explicit-override");
  writeRelease(release, "2.0.0", "ack", { binary: true });
  const override = join(base, "operator-runner");
  writeFileSync(override, "#!/bin/sh\necho operator-runner\n", { mode: 0o700 });
  const previous = process.env.OMP_WEB_OMP_BIN;
  process.env.OMP_WEB_OMP_BIN = override;
  const approved = pin("a".repeat(64));
  approved.assets[`ompweb-omp-${process.platform}-${process.arch}`] = "b".repeat(64);
  try {
    await worker.preflightHostRelease({ version: "2.0.0", installMethod: "binary", releasePin: approved, requireReleasePin: true }, release);
  } finally {
    if (previous === undefined) delete process.env.OMP_WEB_OMP_BIN;
    else process.env.OMP_WEB_OMP_BIN = previous;
  }
});

for (const installMethod of ["npm", "bun"]) test(`pinned ${installMethod} preflight receives only its installed runner A, never the shared runner cache`, async () => {
  const release = join(base, `runner-package-preflight-${installMethod}`);
  writeRelease(release, "2.0.0");
  mkdirSync(join(release, "lib", "hosts"), { recursive: true });
  writeFileSync(join(release, "lib", "hosts", "preflight.ts"), "// candidate preflight");
  const runner = join(release, windows ? "ompweb-omp.exe" : "ompweb-omp");
  const bytes = Buffer.from("approved package runner A");
  const asset = `ompweb-omp-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}${windows ? ".exe" : ""}`;
  const approved = pin("a".repeat(64));
  approved.assets[asset] = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(join(release, "bin", "omp-web.js"), `
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
assert.equal(process.argv[2],"preflight","a pinned candidate must not fetch mutable runner metadata");
assert.equal(process.env.OMP_WEB_OMP_BIN,undefined,"no managed override may hide an unsupported post-swap resolver");
require(${JSON.stringify(jitiPath)}).createJiti(__filename).import(path.join(__dirname,"..","lib","omp","omp-cli.ts")).then((api)=>{
  const chosen=api.resolveOmpBin(true);
  assert.equal(chosen,${JSON.stringify(runner)});
  assert.equal(fs.readFileSync(chosen,"utf8"),"approved package runner A");
  fs.writeFileSync("checked-runner","A");
}).catch((error)=>{console.error(error);process.exit(1);});
`);
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), `https://github.com/Splinterjke/ompweb/releases/download/v2.0.0/${asset}`);
    return new Response(bytes);
  };
  try {
    await worker.preflightHostRelease({ version: "2.0.0", installMethod, runtime: nodeBinary(), releasePin: approved, requireReleasePin: true }, release);
    assert.equal(readFileSync(join(release, "checked-runner"), "utf8"), "A");
  } finally { globalThis.fetch = original; }
});

test("a pinned historical package without per-install runner resolution is refused before execution", async () => {
  const release = join(base, "runner-package-legacy-resolver");
  writeRelease(release, "2.0.0");
  mkdirSync(join(release, "lib", "hosts"), { recursive: true });
  writeFileSync(join(release, "lib", "hosts", "preflight.ts"), "// historical preflight");
  writeFileSync(join(release, "lib", "omp", "omp-cli.ts"), "// historical shared version-cache resolver");
  writeFileSync(join(release, "bin", "omp-web.js"), 'require("node:fs").writeFileSync("candidate-executed", "unsafe");');
  await assert.rejects(worker.preflightHostRelease({ version: "2.0.0", installMethod: "npm", runtime: nodeBinary(), releasePin: pin("a".repeat(64)), requireReleasePin: true }, release), /per-install.*runner|runner.*resolution/i);
  assert.equal(existsSync(join(release, "candidate-executed")), false);
});

test("an existing explicit operator runner override permits historical package preflight without adopting a managed cache", async () => {
  const release = join(base, "runner-package-legacy-override");
  writeRelease(release, "2.0.0");
  mkdirSync(join(release, "lib", "hosts"), { recursive: true });
  writeFileSync(join(release, "lib", "hosts", "preflight.ts"), "// historical preflight");
  writeFileSync(join(release, "lib", "omp", "omp-cli.ts"), "// historical resolver");
  const override = join(base, "operator-package-runner");
  writeFileSync(override, "operator-selected runner");
  writeFileSync(join(release, "bin", "omp-web.js"), `
require("node:assert/strict").equal(process.env.OMP_WEB_OMP_BIN,${JSON.stringify(override)});
require("node:fs").writeFileSync("checked-override","operator");
`);
  const previous = process.env.OMP_WEB_OMP_BIN;
  process.env.OMP_WEB_OMP_BIN = override;
  try {
    await worker.preflightHostRelease({ version: "2.0.0", installMethod: "npm", runtime: nodeBinary(), releasePin: pin("a".repeat(64)), requireReleasePin: true }, release);
    assert.equal(readFileSync(join(release, "checked-override"), "utf8"), "operator");
  } finally {
    if (previous === undefined) delete process.env.OMP_WEB_OMP_BIN;
    else process.env.OMP_WEB_OMP_BIN = previous;
  }
});
