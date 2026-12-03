import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { TEXT_PREVIEW_MAX_BYTES } from "./file-types";
import type {
  GitCollapseReason,
  GitFileDiffResponse,
  GitFileStatus,
  GitStatusResponse,
} from "./git-types";
import {
  classifyGitStatus,
  GIT_REVIEW_ATTRIBUTES,
  parseGitCollapseReasons,
  parseGitPorcelainV1,
  type GitPorcelainEntry,
} from "./git-status";
import { readRefFile } from "./git-blob.ts";
import { NotGitRepositoryError } from "./git-nonrepo";
import { createGitEnvironment } from "./project-command-env";

const execFileAsync = promisify(execFile);
// `git status --untracked-files=all` and `git diff HEAD --shortstat` on a
// large working tree can each take 15–30 s (measured 11 s + 27 s on a real
// repo); 10 s timed those out on every background poll.
const GIT_TIMEOUT_MS = 45_000;
const GIT_STATUS_MAX_BUFFER = 8 * 1024 * 1024;

async function git(cwd: string, args: string[], maxBuffer = GIT_STATUS_MAX_BUFFER, input?: string): Promise<string> {
  const pending = execFileAsync("git", ["-c", "safe.directory=*", "-C", cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    env: createGitEnvironment({ LC_ALL: "C" }),
  });
  if (input !== undefined) {
    // git may exit before reading stdin (EPIPE); that failure surfaces through `pending`.
    pending.child.stdin?.on("error", () => {});
    pending.child.stdin?.end(input);
  }
  return (await pending).stdout;
}

export async function commitGitChanges(cwd: string, message: string): Promise<{ hash: string; output: string }> {
  const repositoryRoot = await findRepositoryRoot(cwd);
  if (!repositoryRoot) throw new NotGitRepositoryError();
  const trimmedMessage = message.trim();
  if (!trimmedMessage) throw new Error("Commit message is required");
  const status = await getGitStatus(repositoryRoot);
  if (status.files.length === 0) throw new Error("No changes to commit");
  await git(repositoryRoot, ["add", "-A"]);
  const output = await git(repositoryRoot, ["commit", "-m", trimmedMessage]);
  const hash = (await git(repositoryRoot, ["rev-parse", "--short", "HEAD"])).trim();
  return { hash, output: output.trim() };
}

export async function pushGitChanges(cwd: string): Promise<{ branch: string; output: string }> {
  const repositoryRoot = await findRepositoryRoot(cwd);
  if (!repositoryRoot) throw new NotGitRepositoryError();
  const branch = (await git(repositoryRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
  if (!branch || branch === "HEAD") throw new Error("Cannot push from detached HEAD");
  const upstream = await git(repositoryRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]).then((value) => value.trim()).catch(() => "");
  const args = upstream ? ["push"] : ["push", "--set-upstream", "origin", branch];
  const output = await git(repositoryRoot, args, GIT_STATUS_MAX_BUFFER);
  return { branch, output: output.trim() };
}

export async function listGitBranches(cwd: string): Promise<{ name: string; current: boolean }[]> {
  const repositoryRoot = await findRepositoryRoot(cwd);
  if (!repositoryRoot) throw new NotGitRepositoryError();
  const output = await git(repositoryRoot, ["for-each-ref", "--format=%(HEAD)\t%(refname:short)", "refs/heads/"]);
  // git emits a leading tab for non-current branches ("\tmain"); split BEFORE
  // trimming — trimming first would swallow the tab and drop the name.
  return output.split(/\r?\n/).filter((line) => line.trim() !== "").map((line) => {
    const [head, name] = line.split("\t", 2);
    return { name, current: head === "*" };
  });
}

export async function checkoutGitBranch(cwd: string, branch: string): Promise<{ branch: string }> {
  const repositoryRoot = await findRepositoryRoot(cwd);
  if (!repositoryRoot) throw new NotGitRepositoryError();
  const target = branch.trim();
  if (!/^[A-Za-z0-9._\/-]+$/.test(target) || target.startsWith("-") || target.includes("..")) throw new Error("Invalid branch name");
  await git(repositoryRoot, ["checkout", target]);
  return { branch: (await git(repositoryRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim() };
}

/** The worktree toplevel in `cwd`'s own spelling: Git's --show-toplevel can differ in separators, 8.3 names and symlinks.
 * Null outside a worktree; a bare repository has a Git directory but no toplevel. */
async function findRepositoryRoot(cwd: string): Promise<string | null> {
  try {
    const [insideWorkTree, cdup = ""] = (await git(cwd, ["rev-parse", "--is-inside-work-tree", "--show-cdup"])).split("\n");
    return insideWorkTree === "true" ? path.resolve(cwd, cdup.trim()) : null;
  } catch {
    return null;
  }
}

function isWithinPath(parent: string, target: string): boolean {
  // realpath both sides: `git rev-parse --show-toplevel` returns canonical
  // paths (e.g. /private/var/...) while callers may pass symlink forms like
  // /var/... — an unresolved lexical compare would drop every file.
  const resolve = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const relative = path.relative(resolve(parent), resolve(target));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function toGitPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

async function readStatusEntries(repositoryRoot: string): Promise<GitPorcelainEntry[]> {
  const output = await git(repositoryRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  return parseGitPorcelainV1(output);
}

// Honors .gitattributes, $GIT_DIR/info/attributes and core.attributesFile.
// Paths go over stdin so large change sets cannot exceed the argv limit.
// Marking is a presentation hint: on failure every file stays in the main list.
async function readCollapseReasons(repositoryRoot: string, relativePaths: string[]): Promise<Map<string, GitCollapseReason>> {
  if (relativePaths.length === 0) return new Map();
  try {
    const output = await git(
      repositoryRoot,
      ["check-attr", "-z", "--stdin", ...GIT_REVIEW_ATTRIBUTES],
      // One record per queried attribute per path, so scale with the list.
      GIT_STATUS_MAX_BUFFER * GIT_REVIEW_ATTRIBUTES.length,
      `${relativePaths.join("\0")}\0`,
    );
    return parseGitCollapseReasons(output);
  } catch {
    return new Map();
  }
}

// Find the single status entry for `relativePath`. Scoped to that file
// (git honours the pathspec): a full-tree `--untracked-files=all` scan takes
// seconds on large repos and made every single-file diff request feel like
// it never loaded. The scoped form returns the identical per-file entry in
// ~250 ms. `:(literal)` keeps glob metacharacters in file names from being
// read as pathspec patterns. A staged new file can only be recognised as a
// rename target over the full tree (rename detection pairs its deletion
// with the new file), so fall back to the full scan in that rare case to
// preserve the original-path pairing the diff preview depends on.
async function findStatusEntry(
  repositoryRoot: string,
  relativePath: string,
): Promise<GitPorcelainEntry | null> {
  const scoped = await git(repositoryRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--",
    `:(literal)${relativePath}`,
  ]);
  const entry = parseGitPorcelainV1(scoped).find((candidate) => candidate.path === relativePath);
  if (entry && entry.indexStatus !== "A") return entry;
  const entries = await readStatusEntries(repositoryRoot);
  return entries.find((candidate) => candidate.path === relativePath) ?? null;
}

/** Parse `git diff --shortstat` output ("3 files changed, 42 insertions(+), 7 deletions(-)"). */
function parseShortStat(output: string): { added: number; deleted: number } {
  const s = output.trim();
  const numBefore = (needle: string): number => {
    const idx = s.lastIndexOf(needle);
    if (idx < 0) return 0;
    const tokens = s.slice(0, idx).trim().split(/\s+/);
    const last = tokens[tokens.length - 1];
    const n = Number(last);
    return Number.isFinite(n) ? n : 0;
  };
  return { added: numBefore(" insertions"), deleted: numBefore(" deletions") };
}

export async function getGitStatus(cwd: string): Promise<GitStatusResponse> {
  const repositoryRoot = await findRepositoryRoot(cwd);
  if (!repositoryRoot) {
    return { isGitRepository: false, repositoryRoot: null, files: [], branch: null, upstream: null, ahead: 0, behind: 0, diffAdded: 0, diffDeleted: 0 };
  }

  const entries = (await readStatusEntries(repositoryRoot))
    .filter((entry) => isWithinPath(cwd, path.resolve(repositoryRoot, entry.path)));
  const reasons = await readCollapseReasons(repositoryRoot, entries.map((entry) => entry.path));
  const files = entries.map((entry): GitFileStatus => {
    // Omit `collapseReason` entirely when the file has no .gitattributes
    // reason: the Rust host (the default backend) never emits the key, and
    // lib/git-parity.test.mjs deep-equals the two implementations, where an
    // explicit `undefined` property is not equal to an absent one.
    const reason = reasons.get(entry.path);
    return {
      filePath: path.resolve(repositoryRoot, entry.path),
      ...classifyGitStatus(entry),
      indexStatus: entry.indexStatus,
      worktreeStatus: entry.worktreeStatus,
      ...(reason !== undefined ? { collapseReason: reason } : {}),
    };
  });

  const [branch, upstream, counts, shortstat] = await Promise.all([
    git(repositoryRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then((value) => value.trim()).catch(() => "HEAD"),
    git(repositoryRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]).then((value) => value.trim()).catch(() => null),
    git(repositoryRoot, ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"]).then((value) => value.trim().split(/\s+/).map(Number)).catch(() => [0, 0]),
    // Tracked changes vs HEAD (staged + unstaged); untracked files have no
    // diff against HEAD and are excluded by design.
    git(repositoryRoot, ["diff", "HEAD", "--shortstat"]).then(parseShortStat).catch(() => ({ added: 0, deleted: 0 })),
  ]);
  const behind = Number.isFinite(counts[0]) ? counts[0] : 0;
  const ahead = Number.isFinite(counts[1]) ? counts[1] : 0;
  return { isGitRepository: true, repositoryRoot, files, branch, upstream, ahead, behind, diffAdded: shortstat.added, diffDeleted: shortstat.deleted };
}

function hasNullByte(content: Buffer): boolean {
  return content.includes(0);
}

function createAddedFilePatch(gitPath: string, content: string): string {
  const hasTrailingNewline = content.endsWith("\n");
  const lines = content.split("\n");
  if (hasTrailingNewline) lines.pop();
  const body = lines.map((line) => `+${line}`).join("\n");
  const noNewlineMarker = !hasTrailingNewline && lines.length > 0
    ? "\n\\ No newline at end of file"
    : "";
  return [
    `diff --git a/${gitPath} b/${gitPath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${gitPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    `${body}${noNewlineMarker}`,
  ].join("\n");
}

async function createTrackedFilePatch(
  repositoryRoot: string,
  relativePath: string,
  originalPath?: string,
): Promise<string | null> {
  const paths = originalPath && originalPath !== relativePath
    ? [originalPath, relativePath]
    : [relativePath];
  try {
    return await git(repositoryRoot, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--unified=3",
      "HEAD",
      "--",
      ...paths,
    ], TEXT_PREVIEW_MAX_BYTES * 4);
  } catch {
    return null;
  }
}

/**
 * Working-tree diff of a file MISSING from disk (deleted in the worktree or
 * the index): the patch comes from `git diff HEAD -- path` and the old side
 * from HEAD, so no working-tree copy is needed. Returns null when the path is
 * not a diffable deletion. The DEFAULT (no-contents) contract stays
 * `{ supported: false }` for deleted files — that shape is frozen by the
 * Rust parity tests (lib/git-parity.test.mjs); only the Node-only contents=1
 * path, which the Git tab and FileViewer always request, serves the deletion.
 */
async function getDeletedFileDiff(
  repositoryRoot: string,
  resolvedFilePath: string,
  withContents: boolean,
): Promise<GitFileDiffResponse | null> {
  let realRepositoryRoot: string;
  try {
    realRepositoryRoot = fs.realpathSync(repositoryRoot);
  } catch {
    return null;
  }
  const relativePath = toGitPath(path.relative(realRepositoryRoot, resolvedFilePath));
  if (!relativePath || relativePath.startsWith("..")) return null;
  const entry = await findStatusEntry(realRepositoryRoot, relativePath);
  if (!entry) return null;
  if (classifyGitStatus(entry).status !== "deleted") return null;
  if ((await readCollapseReasons(realRepositoryRoot, [relativePath])).get(relativePath) === "no-diff") return null;
  const patch = await createTrackedFilePatch(realRepositoryRoot, relativePath, entry.originalPath);
  if (!patch || !patch.includes("\n@@ ")) return null;
  if (!withContents) return null;
  const oldSide = await readRefFile(realRepositoryRoot, "HEAD", entry.originalPath ?? relativePath);
  return {
    supported: true,
    status: "deleted",
    patch,
    oldText: oldSide.text,
    newText: "",
    ...(oldSide.oversize ? { contentsTruncated: true } : {}),
  };
}

export async function getGitFileDiff(cwd: string, filePath: string, withContents = false): Promise<GitFileDiffResponse> {
  const repositoryRoot = await findRepositoryRoot(cwd);
  if (!repositoryRoot || !isWithinPath(repositoryRoot, filePath)) return { supported: false };

  const resolvedFilePath = path.resolve(filePath);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolvedFilePath);
  } catch {
    const deleted = await getDeletedFileDiff(repositoryRoot, resolvedFilePath, withContents);
    return deleted ?? { supported: false };
  }
  if (!stat.isFile() || stat.size > TEXT_PREVIEW_MAX_BYTES) return { supported: false };

  // realpath the file before deriving the git-relative path: `git rev-parse
  // --show-toplevel` returns canonical paths (/private/var/... on macOS) while
  // callers may pass the symlink form (/var/...) — path.relative against the
  // raw form would produce a traversal string and drop every candidate. Same
  // realpath discipline isWithinPath already applies to both sides.
  let realFilePath = resolvedFilePath;
  try {
    realFilePath = fs.realpathSync(resolvedFilePath);
  } catch {
    // lstat succeeded, so realpath failing means the path vanished mid-check.
    return { supported: false };
  }
  let realRepositoryRoot = repositoryRoot;
  try {
    realRepositoryRoot = fs.realpathSync(repositoryRoot);
  } catch {
    return { supported: false };
  }
  const relativePath = toGitPath(path.relative(realRepositoryRoot, realFilePath));
  const entry = await findStatusEntry(realRepositoryRoot, relativePath);
  if (!entry) return { supported: false };

  const { status } = classifyGitStatus(entry);
  if (status === "deleted") return { supported: false };

  const currentBuffer = fs.readFileSync(realFilePath);
  if (hasNullByte(currentBuffer)) return { supported: false };
  // `-diff` files: git itself prints no textual diff, so neither do we.
  if ((await readCollapseReasons(realRepositoryRoot, [relativePath])).get(relativePath) === "no-diff") {
    return { supported: false };
  }
  const newContent = currentBuffer.toString("utf8");

  let patch: string;
  if (status === "untracked") {
    patch = createAddedFilePatch(relativePath, newContent);
  } else {
    const trackedPatch = await createTrackedFilePatch(realRepositoryRoot, relativePath, entry.originalPath);
    if (trackedPatch === null) {
      if (status !== "added") return { supported: false };
      patch = createAddedFilePatch(relativePath, newContent);
    } else {
      patch = trackedPatch;
    }
  }

  if (!patch.includes("\n@@ ")) return { supported: false };
  if (!withContents) return { supported: true, status, patch };
  // The patch compares against HEAD, so that is the old side (renames read
  // their original path). Untracked files have no old side at all.
  const oldSide = status === "untracked"
    ? { text: "", oversize: false }
    : await readRefFile(realRepositoryRoot, "HEAD", entry.originalPath ?? relativePath);
  return {
    supported: true,
    status,
    patch,
    oldText: oldSide.text,
    newText: newContent,
    ...(oldSide.oversize ? { contentsTruncated: true } : {}),
  };
}
