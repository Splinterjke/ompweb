import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { listShippedBunLicenses, resolveBunLicense } from "./bun-license";

function fixture(files: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), "bun-license-"));
  for (const file of files) writeFileSync(path.join(dir, file), "licence");
  return dir;
}

test("resolveBunLicense prefers the exact version file", (t) => {
  const dir = fixture(["bun-LICENSE-1.4.4.md", "bun-LICENSE-1.4.5.md"]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(resolveBunLicense(dir, "1.4.5"), {
    file: path.join(dir, "bun-LICENSE-1.4.5.md"),
    version: "1.4.5",
    exact: true,
  });
});

test("resolveBunLicense falls back to the newest vendored licence (#582)", (t) => {
  const dir = fixture(["bun-LICENSE-1.4.4.md"]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A machine on Bun 1.4.5 must still build instead of failing before
  // compilation starts.
  assert.deepEqual(resolveBunLicense(dir, "1.4.5"), {
    file: path.join(dir, "bun-LICENSE-1.4.4.md"),
    version: "1.4.4",
    exact: false,
  });
});

test("resolveBunLicense picks the newest version numerically, not lexically", (t) => {
  const dir = fixture(["bun-LICENSE-1.4.4.md", "bun-LICENSE-1.4.10.md", "bun-LICENSE-1.3.9.md"]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(
    listShippedBunLicenses(dir).map((entry) => entry.version),
    ["1.4.10", "1.4.4", "1.3.9"],
  );
  assert.equal(resolveBunLicense(dir, "1.4.11")?.version, "1.4.10");
});

test("resolveBunLicense returns null when no licence is vendored", (t) => {
  const dir = fixture(["README.md"]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(resolveBunLicense(dir, "1.4.5"), null);
  assert.deepEqual(listShippedBunLicenses(dir), []);
});
