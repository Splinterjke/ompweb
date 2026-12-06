// Bundles the SPA (app/index.html) into dist/: index.html plus hashed files under dist/assets/, and the event-stream
// worker as dist/event-stream-worker.js (its content hash versions its URL). Lists the npm packages in the bundle in
// build/client-packages.json, for the binary release's licenses (scripts/build-binary.ts); the worker bundles none.
import { readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { BunPlugin } from "bun";
import { bundledPackageDirs } from "./licenses";
import tailwind from "./tailwind-plugin";
import { buildEventStreamWorker, clientEnv } from "../server/client-env";
import { stylesheetFirst } from "../server/http";

const root = path.join(import.meta.dir, "..");
const outdir = path.join(root, "dist");
// No full wipe: a server serving the previous build's in-memory index.html (and
// tabs that keep lazy-importing chunks by their old hashes) must not have those
// files deleted under it; stale assets are pruned below once they are a day old.

// Bun's CSS bundler inlines every url() asset under 128 KiB as a base64 data: URL and has no option to stop it
// (oven-sh/bun#24599; `loader: { ".woff2": "file" }` is ignored there). That would put ~250 KB of fonts into the
// render-blocking entry CSS, so woff2 files resolve as external /assets URLs and are copied after the build.
const fonts = new Map<string, string>();
const emitFonts: BunPlugin = {
  name: "emit-fonts",
  setup(build) {
    build.onResolve({ filter: /\.woff2$/ }, async (args) => {
      const source = path.resolve(args.resolveDir, args.path);
      const hash = Bun.hash(await Bun.file(source).arrayBuffer()).toString(36);
      const url = `/assets/${path.basename(source, ".woff2")}-${hash}.woff2`;
      fonts.set(url, source);
      return { path: url, external: true };
    });
  },
};

const worker = await buildEventStreamWorker(root);
const result = await Bun.build({
  entrypoints: [path.join(root, "app", "index.html")],
  outdir,
  target: "browser",
  minify: true,
  metafile: true,
  splitting: true,
  sourcemap: "none",
  publicPath: "/",
  naming: { entry: "[name].[ext]", chunk: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
  plugins: [tailwind, emitFonts],
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
    ...Object.fromEntries(Object.entries(clientEnv(root, worker)).map(([key, value]) => [`process.env.${key}`, JSON.stringify(value)])),
  },
  throw: false,
});

for (const log of result.logs) console.log(log);
if (!result.success) process.exit(1);
for (const [url, source] of fonts) await Bun.write(path.join(outdir, url), Bun.file(source));
await Bun.write(path.join(outdir, "event-stream-worker.js"), worker);
const indexPath = path.join(outdir, "index.html");
await Bun.write(indexPath, stylesheetFirst(await Bun.file(indexPath).text()));
// Tailwind's plugin writes its CSS (preflight included) into the bundle, so the metafile never names tailwindcss.
const tailwindcss = path.dirname(Bun.resolveSync("tailwindcss/package.json", root));
const clientPackages = [...new Set([...bundledPackageDirs(result.metafile!, process.cwd()), tailwindcss])].sort();
await Bun.write(path.join(root, "build", "client-packages.json"), `${JSON.stringify(clientPackages.map((dir) => path.relative(root, dir)), null, 2)}\n`);
console.log(`built ${result.outputs.length + fonts.size + 1} files into ${path.relative(process.cwd(), outdir) || "."}`);
// Prune superseded build output: a running server reads dist/index.html once at
// boot (until its per-file re-check updates it) and open tabs lazy-import chunks
// by their old hashes, so the previous build's files must survive a deploy —
// only assets this build did not emit AND older than the keep window go away.
const KEEP_OLD_ASSETS_MS = 24 * 60 * 60 * 1000;
const written = new Set<string>([
  ...result.outputs.map((output) => path.resolve(output.path)),
  path.join(outdir, "event-stream-worker.js"),
  indexPath,
  ...[...fonts.keys()].map((url) => path.resolve(outdir, url.slice(1))),
]);
const assetsDir = path.join(outdir, "assets");
let pruned = 0;
for (const name of readdirSync(assetsDir)) {
  const file = path.join(assetsDir, name);
  if (written.has(path.resolve(file))) continue;
  const stat = statSync(file);
  if (!stat.isFile() || Date.now() - stat.mtimeMs < KEEP_OLD_ASSETS_MS) continue;
  try { rmSync(file); pruned++; } catch { /* another process holds it; next build retries */ }
}
if (pruned) console.log(`pruned ${pruned} stale asset(s) older than ${KEEP_OLD_ASSETS_MS / 3_600_000} h`);
