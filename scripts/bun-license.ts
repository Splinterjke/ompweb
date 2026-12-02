// Resolving the Bun licence a binary build embeds (scripts/build-binary.ts).
// The tree vendors one `bun-LICENSE-<version>.md` per Bun release it has built
// with. A machine whose Bun is a newer patch release must still build: Bun
// exposes no licence text at runtime, so the build cannot check the bytes
// against the running Bun — it takes the newest vendored licence and says so,
// naming both versions for the packager to verify (1.4.4 and 1.4.5 are
// byte-identical, SHA-256 362fe32c954ec829240bd7429c53d705eef08c6bfa45ffc2d02005f857cba4dd).
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

export interface BunLicenseFile {
  file: string;
  version: string;
}

const LICENSE_NAME = /^bun-LICENSE-(.+)\.md$/;

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((part) => Number(part));
  const pb = b.split(".").map((part) => Number(part));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Every `bun-LICENSE-*.md` in `dir`, newest version first. */
export function listShippedBunLicenses(dir: string): BunLicenseFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((name) => {
      const match = LICENSE_NAME.exec(name);
      return match ? { file: path.join(dir, name), version: match[1]! } : null;
    })
    .filter((entry): entry is BunLicenseFile => entry !== null)
    .sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * The licence file for `bunVersion`: the exact vendored file when present,
 * else the newest vendored one (`exact: false`), else null when the tree
 * vendors no Bun licence at all.
 */
export function resolveBunLicense(
  dir: string,
  bunVersion: string,
): { file: string; version: string; exact: boolean } | null {
  const exact = path.join(dir, `bun-LICENSE-${bunVersion}.md`);
  if (existsSync(exact)) return { file: exact, version: bunVersion, exact: true };
  const [newest] = listShippedBunLicenses(dir);
  if (!newest) return null;
  return { file: newest.file, version: newest.version, exact: false };
}
