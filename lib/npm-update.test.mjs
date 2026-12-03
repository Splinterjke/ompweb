import assert from "node:assert/strict";
import test from "node:test";

const { detectInstallMethod } = await import("./npm-update.ts");
const { isNewerVersion } = await import("./version-compare.ts");
// Restored key by key: Bun on Windows writes process.env through to the OS, where os.homedir() reads USERPROFILE.
const oldProfile = process.env.USERPROFILE;
test.after(() => {
  if (oldProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldProfile;
});

test("recognizes newer npm package versions", () => {
  assert.equal(isNewerVersion("0.2.1", "0.2.0"), true);
  assert.equal(isNewerVersion("1.0.0", "0.9.9"), true);
  assert.equal(isNewerVersion("0.2.0", "0.2.0"), false);
  assert.equal(isNewerVersion("0.1.9", "0.2.0"), false);
});

test("only treats a stable build as newer than the matching prerelease", () => {
  assert.equal(isNewerVersion("0.2.0", "0.2.0-beta.1"), true);
  assert.equal(isNewerVersion("0.2.0-beta.2", "0.2.0"), false);
  assert.equal(isNewerVersion("latest", "0.2.0"), false);
});