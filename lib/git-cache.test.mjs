import { test } from "node:test";
import assert from "node:assert/strict";
import { withGitStaleCache, invalidateGitReadCache } from "./git-cache.ts";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("fresh entries are served without calling the factory again", async () => {
  invalidateGitReadCache();
  let calls = 0;
  const factory = async () => `v${++calls}`;
  assert.equal(await withGitStaleCache("t-fresh", 1000, factory), "v1");
  assert.equal(await withGitStaleCache("t-fresh", 1000, factory), "v1");
  assert.equal(calls, 1);
});

test("a stale entry is served immediately while one background refresh runs", async () => {
  invalidateGitReadCache();
  let calls = 0;
  let release;
  const factory = () => {
    calls += 1;
    // The background refresh (second call) is held until the test releases it.
    return calls === 2 ? new Promise((resolve) => { release = (v) => resolve(v); }) : Promise.resolve(`v${calls}`);
  };
  assert.equal(await withGitStaleCache("t-stale", 10, factory), "v1");
  await sleep(20);
  // Past the fresh window: the last value comes back at once, no waiting.
  assert.equal(await withGitStaleCache("t-stale", 10, factory), "v1");
  // A second caller shares the one in-flight refresh instead of starting another.
  assert.equal(await withGitStaleCache("t-stale", 10, factory), "v1");
  assert.equal(calls, 2);
  release("v2");
  await sleep(10);
  // A long fresh window here: the point is the refreshed value arrived.
  assert.equal(await withGitStaleCache("t-stale", 50_000, factory), "v2");
  assert.equal(calls, 2);
});

test("concurrent cold callers share one flight; failures are not cached", async () => {
  invalidateGitReadCache();
  let calls = 0;
  let release;
  const p1 = withGitStaleCache("t-cold", 1000, () => { calls += 1; return new Promise((resolve) => { release = resolve; }); });
  const p2 = withGitStaleCache("t-cold", 1000, () => { calls += 1; return Promise.resolve("never"); });
  assert.equal(calls, 1);
  release("x");
  assert.deepEqual(await Promise.all([p1, p2]), ["x", "x"]);

  let fail = true;
  const factory = () => (fail ? Promise.reject(new Error("boom")) : Promise.resolve("ok"));
  await assert.rejects(withGitStaleCache("t-fail", 1000, factory), /boom/);
  fail = false;
  assert.equal(await withGitStaleCache("t-fail", 1000, factory), "ok");
});

test("a failed background refresh keeps serving the stale value", async () => {
  invalidateGitReadCache();
  let calls = 0;
  const factory = () => {
    calls += 1;
    return calls === 1 ? Promise.resolve("first") : Promise.reject(new Error("transient"));
  };
  assert.equal(await withGitStaleCache("t-keep", 10, factory), "first");
  await sleep(20);
  assert.equal(await withGitStaleCache("t-keep", 10, factory), "first");
  await sleep(10); // the background refresh failed; the stale value survives
  assert.equal(await withGitStaleCache("t-keep", 10, factory), "first");
  assert.equal(calls, 3); // and the next call tries again
});

test("invalidate drops stale entries so the next read is fresh", async () => {
  invalidateGitReadCache();
  let calls = 0;
  const factory = async () => `v${++calls}`;
  assert.equal(await withGitStaleCache("t-inv", 10_000, factory), "v1");
  invalidateGitReadCache();
  assert.equal(await withGitStaleCache("t-inv", 10_000, factory), "v2");
});
