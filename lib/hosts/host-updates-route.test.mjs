import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { after } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "ompweb-host-updates-route-"));
const previous = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = dir;
// This server's own release is published, so an old daemon also offers forced recovery (hub.ts, recoveryHelperRelease).
// Served here: on GitHub it exists once the version under test is released, and a normal update must still be normal.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const tag = /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/releases\/tags\/(.+)$/.exec(String(url))?.[1];
  if (!tag) return realFetch(url, init);
  return Response.json({ tag_name: decodeURIComponent(tag), draft: false, assets: [{ name: "ompweb-linux-x64.tar.gz", digest: `sha256:${"a".repeat(64)}` }] });
};
const hub = await import("./hub.ts");
const { linkHost, linkLocalHost } = await import("./link-driver.test-helper.mjs");
const { HostOpError, MIN_LINK_PROTOCOL_VERSION, LINK_PROTOCOL_VERSION } = await import("./link-protocol.ts");
after(() => {
  globalThis.fetch = realFetch;
  hub.flushLinkSamples();
  if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});

const info = (protocol = LINK_PROTOCOL_VERSION) => ({
  ompweb: { currentVersion: "0.6.0", availableVersion: "0.7.0", updateAvailable: true, canUpdate: true, blockedReason: null, updateCommand: "npm install -g @Splinterjke/ompweb@0.7.0", installMethod: "npm", protocolVersion: protocol },
  omp: { currentVersion: "18.20.0-int.202611130355.gd2c2eff" },
  operation: null,
});
const body = { target: "ompweb", version: "0.7.0" };
const operation = { id: "attempt-1", target: "ompweb", version: "0.7.0", state: "running" };
async function route() {
  assert.equal(typeof hub.getHostSoftwareUpdates, "function", "host update checks are exposed through the host link");
  return import("../../app/api/hosts/[id]/updates/route.ts");
}
const context = (id) => ({ params: Promise.resolve({ id }) });
const post = (r, id, data = body, headers = {}) => r.POST(new Request(`http://main.test/api/hosts/${id}/updates`, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(data),
}), context(id));

for (const local of [false, true]) test(`software checks and updates target only the ${local ? "local" : "chosen remote"} daemon`, async (t) => {
  const r = await route();
  const link = local ? await linkLocalHost() : await linkHost("Chosen host", { hello: { ompwebVersion: "0.6.0" } });
  t.after(() => {
    link.drop();
    if (local) {
      hub.closeHostLink("local");
      globalThis.__ompHostHub.links.delete("local");
    }
  });
  const seen = [];
  link.serve({
    checkUpdates: (args) => { seen.push(["check", args]); return info(); },
    updateSoftware: (args) => { seen.push(["update", args]); return { accepted: true, operation }; },
  });
  const res = await r.GET(new Request(`http://main.test/api/hosts/${link.id}/updates?force=1`), context(link.id));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ompweb.currentVersion, "0.6.0");
  assert.equal(res.headers.get("cache-control"), "no-store");
  if (!local) assert.equal(hub.hostsSnapshot().hosts.find((host) => host.id === link.id).ompwebVersion, "0.6.0");
  const updated = await post(r, link.id);
  assert.equal(updated.status, 202);
  assert.deepEqual((await updated.json()).operation, operation);
  assert.ok(seen.some(([name, args]) => name === "check" && args.force === true));
  for (const [, args] of seen) assert.deepEqual(args.compatibility, { min: MIN_LINK_PROTOCOL_VERSION, max: LINK_PROTOCOL_VERSION });
});

for (const state of ["running", "succeeded", "failed"]) test(`retry returns the existing ${state} operation even when no update is eligible`, async (t) => {
  const link = await linkHost("Retry host");
  t.after(() => link.drop());
  const operationId = "12345678-1234-4234-8234-123456789012";
  const existing = { ...operation, id: operationId, state };
  let installs = 0;
  link.serve({
    checkUpdates: () => ({ ...info(), ompweb: { ...info().ompweb, updateAvailable: false, canUpdate: false, canForceUpdate: false }, operation: existing }),
    updateSoftware: () => { installs++; throw new Error("a replay must not launch another update"); },
  });
  const replayed = await hub.updateHostSoftware(link.id, body.target, body.version, { operationId });
  assert.deepEqual(replayed.operation, existing);
  await assert.rejects(hub.updateHostSoftware(link.id, body.target, "0.8.0", { operationId }), (error) => error.code === "host_update_blocked");
  await assert.rejects(hub.updateHostSoftware(link.id, body.target, body.version, { operationId: "87654321-1234-4234-8234-123456789012" }), (error) => error.code === "host_update_blocked");
  assert.equal(installs, 0);
});

for (const protocol of [null, LINK_PROTOCOL_VERSION + 1, MIN_LINK_PROTOCOL_VERSION - 1]) test(`an available daemon protocol ${protocol} is visible but cannot be installed even if its host says canUpdate`, async (t) => {
  const r = await route();
  const link = await linkHost("Incompatible host");
  t.after(() => link.drop());
  let installs = 0;
  link.serve({ checkUpdates: () => info(protocol), updateSoftware: (args) => { installs++; return { accepted: true, operation: { ...operation, target: args.target, version: args.version } }; } });
  const checked = await r.GET(new Request(`http://main.test/api/hosts/${link.id}/updates`), context(link.id));
  const result = await checked.json();
  assert.equal(result.ompweb.updateAvailable, true);
  assert.equal(result.ompweb.canUpdate, false);
  assert.ok(result.ompweb.blockedReason);
  assert.equal((await post(r, link.id)).status, 409);
  assert.equal(installs, 0);
  assert.equal((await post(r, link.id, { target: "omp", version: "19.0.0" })).status, 409, "a daemon without the runner channel updates omp only with ompweb");
  assert.equal(installs, 0);
});

test("the omp row carries only the host's omp version, also from a daemon that still reports omp updates", async (t) => {
  const r = await route();
  const link = await linkHost("Older daemon with omp updates");
  t.after(() => link.drop());
  link.serve({ checkUpdates: () => ({ ...info(), omp: { currentVersion: "18.20.0-int.202611130355.gd2c2eff", availableVersion: "19.0.0", updateAvailable: true, canUpdate: true, blockedReason: null, updateCommand: "omp update" } }) });
  const result = await (await r.GET(new Request(`http://main.test/api/hosts/${link.id}/updates`), context(link.id))).json();
  assert.deepEqual(result.omp, { currentVersion: "18.20.0-int.202611130355.gd2c2eff" });
});

test("a daemon with the runner channel reports omp updates and takes the omp target, never with force", async (t) => {
  const r = await route();
  const link = await linkHost("Runner channel host");
  t.after(() => link.drop());
  const ompVersion = "18.23.0-int.202611201200.gabc1234";
  const omp = { currentVersion: "18.22.0-int.202611171027.gec3956c", availableVersion: ompVersion, updateAvailable: true, canUpdate: true, blockedReason: null, blockers: [], operation: null, runnerChannel: true };
  const seen = [];
  link.serve({
    checkUpdates: () => ({ ...info(), omp: { ...omp, undeclared: "dropped" } }),
    updateSoftware: (args) => { seen.push(args); return { accepted: true, operation: { id: "omp-1", target: "omp", version: ompVersion, state: "running" } }; },
  });
  const status = await (await r.GET(new Request(`http://main.test/api/hosts/${link.id}/updates`), context(link.id))).json();
  assert.deepEqual(status.omp, omp);

  const accepted = await post(r, link.id, { target: "omp", version: ompVersion });
  assert.equal(accepted.status, 202);
  assert.equal((await accepted.json()).operation.target, "omp");
  assert.deepEqual(seen.map(({ target, version, force }) => [target, version, force]), [["omp", ompVersion, undefined]]);
  const forced = await post(r, link.id, { target: "omp", version: ompVersion, force: true });
  assert.deepEqual([forced.status, (await forced.json()).code], [400, "invalid_host_update"]);
  assert.equal(seen.length, 1);

  omp.canUpdate = false;
  omp.blockedReason = "An ompweb update is active on this host; update omp once it has settled";
  omp.blockers = [{ code: "ompweb_update_active", message: omp.blockedReason, forceable: false }];
  omp.operation = { id: "omp-1", target: "omp", version: ompVersion, state: "failed", error: "earlier attempt" };
  const reported = await (await r.GET(new Request(`http://main.test/api/hosts/${link.id}/updates`), context(link.id))).json();
  assert.deepEqual([reported.omp.blockers, reported.omp.operation.state, reported.operation], [omp.blockers, "failed", null], "the omp record rides beside ompweb's, which stays null");
  const blocked = await post(r, link.id, { target: "omp", version: ompVersion });
  assert.deepEqual([blocked.status, (await blocked.json()).code], [409, "ompweb_update_active"], "a blocked omp update is not sent, and names its blocker");
  assert.equal(seen.length, 1);
  omp.canUpdate = true;
  omp.blockedReason = null;
  omp.blockers = [];
  assert.equal((await post(r, link.id, { target: "omp", version: "18.99.0" })).status, 409, "only the version the host offers");
  assert.equal(seen.length, 1);
});

test("a recorded omp update operation from before omp updated with ompweb still reads; a bad omp version does not", async (t) => {
  const r = await route();
  const link = await linkHost("Leftover omp operation");
  t.after(() => link.drop());
  const old = { id: "attempt-0", target: "omp", version: "18.19.0", state: "succeeded" };
  let result = info();
  link.serve({ checkUpdates: () => result });
  const get = () => r.GET(new Request(`http://main.test/api/hosts/${link.id}/updates`), context(link.id));
  result = { ...info(), operation: old };
  const checked = await get();
  assert.equal(checked.status, 200);
  assert.deepEqual((await checked.json()).operation, old);
  for (const omp of [undefined, {}, { currentVersion: 18 }]) {
    result = { ...info(), omp };
    assert.equal((await get()).status, 502, JSON.stringify(omp));
  }
});

test("unknown hosts, offline hosts and old daemons give explicit failures, never run locally", async (t) => {
  const r = await route();
  assert.equal((await r.GET(new Request("http://main.test/api/hosts/missing/updates"), context("missing"))).status, 404);
  const link = await linkHost("Older daemon");
  t.after(() => link.drop());
  link.serve({ checkUpdates: () => { throw new HostOpError(501, "unknown_op", "Unknown host op: checkUpdates"); } });
  assert.equal((await r.GET(new Request(`http://main.test/api/hosts/${link.id}/updates`), context(link.id))).status, 501);
  link.drop();
  assert.equal((await r.GET(new Request(`http://main.test/api/hosts/${link.id}/updates`), context(link.id))).status, 503);
});

test("the browser cannot supply compatibility, commands or an arbitrary target version", async (t) => {
  const r = await route();
  const link = await linkHost("Boundary");
  t.after(() => link.drop());
  let installs = 0;
  link.serve({ checkUpdates: () => info(), updateSoftware: () => { installs++; return { accepted: true, operation }; } });
  for (const bad of [{ ...body, compatibility: { min: 1, max: 99 } }, { target: "shell", version: "1.0.0" }, { target: "omp", version: "0.7.0", force: true }, { ...body, version: "$(touch x)" }, { ...body, command: "reboot" }]) {
    assert.equal((await post(r, link.id, bad)).status, 400);
  }
  assert.equal((await post(r, link.id, { ...body, version: "0.8.0" })).status, 409, "a stale candidate cannot be installed");
  assert.equal((await post(r, link.id, body, { origin: "https://other.test" })).status, 403);
  assert.equal(installs, 0);
});

test("the web server's disabled-update policy blocks host checks and installs before any host operation", async (t) => {
  const r = await route();
  const link = await linkHost("Disabled updates");
  t.after(() => link.drop());
  const previous = process.env.OMP_WEB_DISABLE_AUTOUPDATE;
  process.env.OMP_WEB_DISABLE_AUTOUPDATE = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.OMP_WEB_DISABLE_AUTOUPDATE;
    else process.env.OMP_WEB_DISABLE_AUTOUPDATE = previous;
  });
  let checks = 0;
  link.serve({ checkUpdates: () => { checks++; return info(); } });
  assert.equal((await r.GET(new Request(`http://main.test/api/hosts/${link.id}/updates`), context(link.id))).status, 403);
  assert.equal((await post(r, link.id)).status, 403);
  assert.equal(checks, 0);
});

test("an old local daemon is force-updated through its private control endpoint and the recovery, never through its runner or a downloaded helper", async (t) => {
  const r = await route();
  const { createHostControlServer } = await import("./host-control.ts");
  const recovery = await import("./recovery.ts");
  // This machine's old daemon: an installed package whose host answers on the private control endpoint.
  const install = join(dir, "npm", "lib", "node_modules", "@Splinterjke", "ompweb");
  mkdirSync(join(install, "bin"), { recursive: true });
  writeFileSync(join(install, "package.json"), JSON.stringify({ name: "@Splinterjke/ompweb", version: "0.6.0" }));
  writeFileSync(join(install, "bin", "omp-web-host.js"), "");
  const manager = join(dir, "bin");
  mkdirSync(manager);
  writeFileSync(join(manager, process.platform === "win32" ? "npm.cmd" : "npm"), process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = manager + delimiter + path;
  let drained = false;
  const endpoint = await createHostControlServer(() => ({ pid: process.pid, version: "0.6.0", protocol: 10, linked: true, drained, executable: process.execPath, entrypoint: join(install, "bin", "omp-web-host.js") }), dir);
  // What a test cannot do for real: the release protocol lookup, the lifecycle inspection of a stand-in pid and the detached worker (update-worker.test.mjs covers its flow).
  const launches = [];
  let launchFailure;
  const real = { ...recovery.hostRecoveryDependencies };
  Object.assign(recovery.hostRecoveryDependencies, {
    protocol: async (version) => version === "0.7.1" ? LINK_PROTOCOL_VERSION + 1 : LINK_PROTOCOL_VERSION,
    inspect: async () => ({ role: "host", platform: process.platform, pid: process.pid, identity: "stand-in", executable: process.execPath, args: [], installDir: install, supervisor: { kind: "foreground" }, current: { pid: process.pid, identity: "stand-in" } }),
    assertControl: async () => {},
    launchWorker: async (_root, descriptor) => {
      if (launchFailure) throw launchFailure;
      launches.push(descriptor);
      return 4242;
    },
  });
  // Neither the public release channel nor anything else on the network may be asked.
  const fetched = [];
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url) => { fetched.push(String(url)); throw new Error("no network in this test"); };
  const link = await linkLocalHost();
  t.after(async () => {
    globalThis.fetch = fetch;
    Object.assign(recovery.hostRecoveryDependencies, real);
    process.env.PATH = path;
    link.drop();
    hub.closeHostLink("local");
    globalThis.__ompHostHub.links.delete("local");
    await endpoint.close();
    rmSync(join(dir, "omp-web"), { recursive: true, force: true });
  });
  // The old daemon answers only its own check: a request for anything else (its runner's `open`, its updater) is recorded.
  const asked = [];
  let latest = "0.7.0";
  link.serve({
    checkUpdates: () => ({
      ompweb: { currentVersion: "0.6.0", availableVersion: latest, updateAvailable: true, canUpdate: false, blockedReason: "Close this host's sessions before updating its daemon.", updateCommand: "npm install -g @Splinterjke/ompweb@0.7.0", installMethod: "npm", protocolVersion: latest === "0.7.1" ? LINK_PROTOCOL_VERSION + 1 : LINK_PROTOCOL_VERSION },
      omp: { currentVersion: "18.20.0-int.202611130355.gd2c2eff" },
      operation: null,
    }),
  }, (message) => { if (message.type === "req") asked.push(message.op); });
  const check = async () => (await r.GET(new Request("http://main.test/api/hosts/local/updates"), context("local"))).json();
  const force = { ...body, force: true };

  const checked = await check();
  assert.deepEqual([checked.ompweb.canForceUpdate, checked.ompweb.forceMethod], [true, "recovery"]);

  // A force never waives a local maintenance drain: the check says so, and so does the install.
  drained = true;
  const blocked = await check();
  assert.equal(blocked.ompweb.canForceUpdate, false);
  const refused = await post(r, "local", force);
  assert.deepEqual([refused.status, (await refused.json()).code], [409, "host_update_blocked"]);
  drained = false;

  // A recovery that cannot start is reported as what it is, with the recovery's own code.
  launchFailure = new Error("cannot start the worker");
  const failed = await post(r, "local", force);
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: "cannot start the worker", code: "recovery_failed" });
  assert.equal(launches.length, 0);

  launchFailure = undefined;
  latest = "0.7.1";
  const pin = { version: "0.7.0", releaseRepo: "Splinterjke/ompweb", assets: { "ompweb-linux-x64.tar.gz": "a".repeat(64) } };
  const pinned = await hub.getHostSoftwareUpdates("local", true, { min: LINK_PROTOCOL_VERSION, max: LINK_PROTOCOL_VERSION }, pin, true);
  assert.equal(pinned.ompweb.canForceUpdate, true, "an incompatible moving latest cannot block recovery to the approved version");
  latest = "0.7.0";
  const accepted = await post(r, "local", force);
  assert.equal(accepted.status, 202);
  const { operation: started } = await accepted.json();
  assert.deepEqual([started.version, started.force, started.state], ["0.7.0", true, "running"]);
  assert.equal(launches.length, 1);
  assert.deepEqual([launches[0].id, launches[0].force, launches[0].installDir, launches[0].restartOnly], [started.id, true, install, undefined]);
  assert.match(launches[0].managerPath, /npm(\.cmd)?$/);
  assert.deepEqual(asked, [], "the old daemon's runner and updater were never asked");
  assert.deepEqual(fetched, [], "no helper or release was downloaded");
  // The old daemon cannot report the operation that is replacing it; the recovery's own record is shown, and force is not offered again.
  const running = await check();
  assert.deepEqual([running.operation.id, running.operation.state, running.ompweb.canForceUpdate], [started.id, "running", undefined]);
});
