// `npm run build:binary [-- --target bun-<os>-<arch>]` (after the client build): compiles server/binary.ts into
// release/ompweb-<os>-<arch>/ompweb (ompweb.exe for Windows) next to the files it serves, the omp runner it spawns
// (ompweb-omp, downloaded from the fork release omp-runner.json pins: scripts/fetch-runner.ts; not with --no-runner, where
// ompweb fetches it from that release itself, lib/omp/runner-fetch.ts) and the licenses of what it redistributes, then
// archives that directory as release/ompweb-<os>-<arch>.tar.gz (.zip for Windows). Default target: this machine.
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { resolveBunLicense } from "./bun-license";
import { pinnedRunner } from "./fetch-runner";
import { bundledPackageDirs, writeLicenses } from "./licenses";
import packageJson from "../package.json";

const root = path.join(import.meta.dir, "..");
const { values } = parseArgs({ args: Bun.argv.slice(2), options: { target: { type: "string" }, "no-runner": { type: "boolean" } } });
const target = (values.target ?? `bun-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`) as Bun.Build.CompileTarget;
const windows = target.startsWith("bun-windows-");
// A -baseline target (x64 without AVX2, what releases ship) keeps the plain name, which the README and the update notice use.
const name = `ompweb-${target.replace(/^bun-/, "").replace(/-baseline$/, "")}`;
const release = path.join(root, "release");
const out = path.join(release, name);
rmSync(out, { recursive: true, force: true });

// build-client.ts lists the npm packages in the client bundle; the binary embeds this Bun's runtime.
const clientPackagesFile = path.join(root, "build", "client-packages.json");
if (!existsSync(clientPackagesFile)) {
  console.error("No build/client-packages.json: run `npm run build` first.");
  process.exit(1);
}
// The vendored licence of the embedded Bun runtime. An exact file for this
// Bun wins; otherwise the newest vendored one is used with a warning naming
// both versions, so a newer patch release still builds (#582: the old check
// failed before compilation started on Bun 1.4.5, whose licence is
// byte-identical to the vendored 1.4.4 one). Bun exposes no licence text at
// runtime, so the build cannot verify the fallback's bytes — a packager
// should check them against the upstream file.
const license = resolveBunLicense(import.meta.dir, Bun.version);
if (!license) {
  console.error(`No scripts/bun-LICENSE-*.md: save https://github.com/oven-sh/bun/blob/bun-v${Bun.version}/LICENSE.md as scripts/bun-LICENSE-${Bun.version}.md.`);
  process.exit(1);
}
if (!license.exact) {
  console.warn(`No scripts/bun-LICENSE-${Bun.version}.md: using bun-LICENSE-${license.version}.md (Bun ${license.version}); verify it matches https://github.com/oven-sh/bun/blob/bun-v${Bun.version}/LICENSE.md.`);
}
const bunLicense = license.file;

const result = await Bun.build({
  entrypoints: [path.join(root, "server", "binary.ts")],
  // A .env or bunfig.toml in the directory ompweb is started from belongs to the user's project, not to ompweb.
  compile: { target, outfile: path.join(out, windows ? "ompweb.exe" : "ompweb"), autoloadDotenv: false, autoloadBunfig: false },
  // What `bun build --compile --production` sets. Without the define the bundle reads NODE_ENV as "development", and
  // the server never writes the local daemon link (instrumentation.node.ts), so no session ever lists.
  minify: true,
  metafile: true,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  throw: false,
});
for (const log of result.logs) console.log(log);
if (!result.success) process.exit(1);

// The static root (server/binary.ts): the client, the public files, the KaTeX CSS and fonts (where the server
// resolves the katex package), and the licenses of what ships. Beside the binary, unless --no-runner: the omp runner
// it spawns (`ompweb-omp`, lib/omp/omp-cli.ts), downloaded from the pinned fork release.
const copy = (from: string, to: string) => cpSync(from, path.join(out, to), { recursive: true });
for (const file of ["dist", "public", "LICENSE"]) copy(path.join(root, file), file);
const releaseTag = process.env.OMP_WEB_RELEASE_TAG || (process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : undefined);
if (releaseTag) {
  if (!/^(?:v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?|\d{8}T\d{6}Z-[a-f0-9]{7,40})$/.test(releaseTag)) throw new Error("Invalid binary release tag");
  writeFileSync(path.join(out, "build-info.json"), JSON.stringify({ version: packageJson.version, releaseTag }) + "\n");
}
if (!values["no-runner"]) copy(await pinnedRunner(name.slice("ompweb-".length)), windows ? "ompweb-omp.exe" : "ompweb-omp");
for (const file of new Bun.Glob("app/fonts/*-{OFL.txt,LICENSE.*}").scanSync(root)) copy(path.join(root, file), file);
const katex = path.dirname(Bun.resolveSync("katex/package.json", root));
for (const file of ["package.json", "LICENSE", "dist/katex.min.css", "dist/fonts"]) copy(path.join(katex, file), `node_modules/katex/${file}`);
// node-pty ships as a real package beside the exe: its native pty.node / conpty.node cannot be dlopened from the
// virtual $bunfs bundle, so lib/terminal-session-manager.ts lazily createRequires it from the executable's directory
// on first spawn. Only this target's prebuild is kept. (Copy then prune, not cpSync's filter: Bun's filter argument
// form dropped package files here.)
const ptyPlatform = (target.includes("windows") ? "win32" : target.includes("darwin") ? "darwin" : "linux") + "-" + (target.includes("arm64") ? "arm64" : "x64");
copy(path.join(root, "node_modules/node-pty"), "node_modules/node-pty");
const ptyPrebuilds = path.join(out, "node_modules/node-pty/prebuilds");
for (const dir of readdirSync(ptyPrebuilds, { withFileTypes: true })) {
  if (dir.isDirectory() && dir.name !== ptyPlatform) rmSync(path.join(ptyPrebuilds, dir.name), { recursive: true, force: true });
}
const clientPackages = (JSON.parse(readFileSync(clientPackagesFile, "utf8")) as string[]).map((dir) => path.resolve(root, dir));
writeLicenses(out, [...new Set([...bundledPackageDirs(result.metafile!, process.cwd()), ...clientPackages])].sort(), bunLicense);

// Bun.Archive writes every entry as 0644 (the binary would lose its execute bit) and makes no zip: the system tools do.
// On Windows that is its own bsdtar, which makes zips: a GNU tar from Git Bash on PATH makes none.
// shortcut: a Linux or macOS archive built on Windows loses the execute bit the same way; build releases on Linux (CI).
const archive = path.join(release, `${name}${windows ? ".zip" : ".tar.gz"}`);
rmSync(archive, { force: true });
const tar = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
const command = !windows ? [tar, "-czf", path.basename(archive), name] : process.platform === "win32" ? [tar, "-a", "-cf", path.basename(archive), name] : ["zip", "-qr", path.basename(archive), name];
if (Bun.spawnSync(command, { cwd: release, stdio: ["ignore", "inherit", "inherit"] }).exitCode !== 0) process.exit(1);
console.log(`built ${path.relative(root, out)} and ${path.relative(root, archive)}`);
