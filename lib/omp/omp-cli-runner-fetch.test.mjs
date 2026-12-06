import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { mock } from "bun:test";

// A runner that vanishes after the process started must bring itself back: `resolveOmpBin` nudges the same
// background fetch the process start performs, once per disappearance. `runner-fetch` is mocked so the test
// never touches the network; omp-cli's dynamic `import("./runner-fetch")` resolves to these specifiers.
const scratch = mkdtempSync(join(tmpdir(), "ompweb-runner-nudge-"));
const old = { agent: process.env.PI_CODING_AGENT_DIR, bin: process.env.OMP_WEB_OMP_BIN, pkg: process.env.OMP_WEB_PACKAGE_DIR };
process.env.PI_CODING_AGENT_DIR = join(scratch, "agent");
// A package dir without a runner/: the source-checkout build never answers, so the probe chain really misses.
process.env.OMP_WEB_PACKAGE_DIR = scratch;
delete process.env.OMP_WEB_OMP_BIN;

const fetches = [];
const fake = () => ({ ensureOmpRunner: async () => { fetches.push("fetch"); return null; } });
mock.module("./runner-fetch", fake);
mock.module("./runner-fetch.ts", fake);
const { OMP_RUNNER_PIN, ompRunnerPath, resolveOmpBin } = await import("./omp-cli.ts");
const fetchedExe = ompRunnerPath(OMP_RUNNER_PIN.tag);
const settle = async (above = 0) => { for (let i = 0; i < 40 && fetches.length <= above; i++) await new Promise(r => setTimeout(r, 5)); };
after(() => {
  for (const [key, value] of Object.entries(old)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

test("the fetched runner lives under the agent dir alone", () => {
  assert.ok(fetchedExe.startsWith(process.env.PI_CODING_AGENT_DIR), fetchedExe);
  assert.ok(fetchedExe.includes(OMP_RUNNER_PIN.tag), fetchedExe);
});

test("a resolve miss fetches the runner back in the background, once per disappearance", async () => {
  assert.equal(resolveOmpBin(), null);
  await settle();
  assert.equal(fetches.length, 1, "the miss fired one background fetch");
  // The miss TTL and an explicit re-probe must not stack fetches: one disappearance is one nudge.
  assert.equal(resolveOmpBin(), null);
  assert.equal(resolveOmpBin(true), null);
  assert.equal(fetches.length, 1);
});

test("a runner that appears again resolves and re-arms the nudge for the next disappearance", async () => {
  assert.equal(resolveOmpBin(true), null); // still missing; no extra fetch
  assert.equal(fetches.length, 1);
  mkdirSync(join(fetchedExe, ".."), { recursive: true });
  writeFileSync(fetchedExe, "#!/bin/sh\nexit 0\n");
  assert.equal(resolveOmpBin(true), fetchedExe);
  rmSync(fetchedExe);
  assert.equal(resolveOmpBin(true), null);
  await settle(1);
  assert.equal(fetches.length, 2, "the second disappearance earns its own fetch");
});

test("OMP_WEB_OMP_BIN owns the runner: a miss with an override set never fetches", async () => {
  process.env.OMP_WEB_OMP_BIN = join(scratch, "named-but-absent");
  try {
    assert.equal(resolveOmpBin(true), null);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(fetches.length, 2, "the override suppressed both nudges");
    // A named runner that exists is a hit like any other: it resolves and never fetches.
    writeFileSync(process.env.OMP_WEB_OMP_BIN, "runner");
    assert.equal(resolveOmpBin(true), process.env.OMP_WEB_OMP_BIN);
  } finally {
    delete process.env.OMP_WEB_OMP_BIN;
  }
});
