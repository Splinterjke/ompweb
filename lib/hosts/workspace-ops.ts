import { execFile } from "node:child_process";
import fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { authorizeFileAccess } from "../file-authorization";
import { existingPathWithinRootsChecker, isAbsoluteFileRequestPath, isExistingFilePathAllowed, isFilePathAllowed } from "../file-access";
import { resolveDirentIsDirectory } from "../file-dirent";
import { indexWorkspaceFiles } from "../file-index";
import { inspectUploadTargets, validateUploadFileNames } from "../file-upload";
import type { StagedUploads } from "./uploads";
import { MAX_RESULT_LIMIT } from "../file-fuzzy";
import { documentPreviewKind, getAudioMime, getDocumentMime, getFileLanguage, getImageMime, getVideoMime, TEXT_PREVIEW_MAX_BYTES, TEXT_PREVIEW_MAX_PAGE_BYTES } from "../file-types";
import { readTextFilePage } from "../file-read-page";
import { MAX_INLINE_BASH_OUTPUT_BYTES, openRegularFileNoFollow, readUtf8FileWithinLimit, resolveBashOutputPath } from "../bash-output";
import { isBashOutputPathReferencedBySession } from "../session-file-references";
import { isRecord } from "../type-guards";
import type { GitOrigin, WorkspaceFileEvent, WorkspaceFileInfo, WorkspaceFileRequest, WorkspaceOps } from "../workspace-types";
import { HostOpError } from "./link-protocol";
import type { OpResult } from "./session-ops";
import { authorizeWorkspaceDirectory, getWorkspaceRoots } from "./workspace-roots";
import { WorkspaceReads } from "./workspace-reads";
import { WorkspaceWatches } from "./workspace-watch";
import { getGitFileDiff, getGitStatus } from "../git-changes";
import { applyPerFileStats } from "../git-numstat";
import { withGitStaleCache } from "../git-cache";
import { resolveGithubRepo } from "../github-repo";
import { repositoryKey } from "../git-clone";
import { createGitEnvironment } from "../project-command-env";
import { addWorktree, findCurrentWorktreePath, listWorktrees, removeWorktree, resolveProject, type WorktreeInfo } from "../worktree";
import { projectIdentityKey } from "../paths";
import { invalidateSessionListCache } from "../session-reader";
import { grantWorkspaceRoot, invalidateWorkspaceRoots } from "./workspace-roots";
import { getBrowseStartDirectory, getParentDirectory, listDirectories, listWindowsDrives, resolveDirectory, shouldShowWindowsDrivePicker } from "../directory-browser";
import { WorkspaceClones } from "./workspace-clone";
import { parseLocalUri } from "../local-uri";
import { resolveSessionLocalFile } from "../session-local-files";
import { filePathApiSegments } from "../file-paths";

const invalid = () => new HostOpError(400, "invalid_request", "Invalid workspace request");
async function result<T>(action: () => Promise<T>): Promise<OpResult<T>> {
  try { return { ok: true, value: await action() }; }
  catch (error) {
    if (error instanceof HostOpError) return { ok: false, status: error.status, code: error.code, error: error.message };
    throw error;
  }
}

const MAX_GIT_ORIGIN_PATHS = 500;
const MAX_GIT_ORIGIN_PATH_LENGTH = 4096;
const MAX_GIT_ORIGIN_LENGTH = 2048;
const NO_GIT_ORIGIN = { origin: null, mainCheckout: false } as const;
/** Tests shorten the budget. */
export const gitOriginLimits = { concurrency: 8, budgetMs: 20_000 };
const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", ["-C", cwd, ...args], {
  encoding: "utf8", timeout: 5_000, windowsHide: true, env: createGitEnvironment({ LC_ALL: "C" }),
})).stdout;

/** Unauthorized, missing and non-repository paths answer the same as a plain folder. */
async function gitOrigin(requested: string): Promise<Omit<GitOrigin, "path">> {
  try {
    const directory = await authorizeWorkspaceDirectory(requested);
    // --show-cdup is empty only at a worktree's top (and in a bare repository, which is not inside one): no comparison
    // between Git's and the caller's path spelling (8.3 names, drive-letter case, separators), as pool preparation does.
    const atTop = (await git(directory, "rev-parse", "--is-inside-work-tree", "--show-cdup")).trim() === "true";
    const dotGit = fs.lstatSync(path.join(directory, ".git"), { throwIfNoEntry: false });
    const mainCheckout = !!dotGit?.isDirectory() && atTop;
    const urls = await git(directory, "config", "--null", "--get-all", "remote.origin.url").catch(() => "");
    const values = urls.split("\0").slice(0, -1);
    const [value] = values;
    // Only a plain repository URL (no credentials, no local path) of sane length is reported.
    return { origin: values.length === 1 && value.length <= MAX_GIT_ORIGIN_LENGTH && repositoryKey(value) !== null ? value : null, mainCheckout };
  } catch {
    return NO_GIT_ORIGIN;
  }
}

async function worktreeMutation<T>(action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (error) {
    if (error instanceof HostOpError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const codes: Array<[string, string]> = [
      ["Branch name is required", "branch_required"], ["Invalid branch name", "invalid_branch_name"],
      ["Directory already exists", "worktree_directory_exists"], ["Not a worktree", "not_a_worktree"],
      ["Cannot remove the main worktree", "cannot_remove_main_worktree"],
      ["Agent-managed worktree", "agent_managed_worktree"],
    ];
    const dirty = /contains modified or untracked files|is dirty/i.test(message);
    const code = dirty ? "worktree_dirty" : codes.find(([prefix]) => message.startsWith(prefix))?.[1] ?? "worktree_failed";
    // A dirty tree and an omp-managed tree are state conflicts (409): the UI
    // reacts (force confirmation / no-delete affordance), not a bad request.
    throw new HostOpError(dirty || code === "agent_managed_worktree" ? 409 : 400, code, message);
  }
}
function fileInfo(filePath: string, stat: fs.Stats): WorkspaceFileInfo {
  return { path: filePath, name: path.basename(filePath), size: stat.size, mtimeMs: stat.mtimeMs,
    isDirectory: stat.isDirectory(), language: getFileLanguage(filePath),
    mime: getImageMime(filePath) ?? getAudioMime(filePath) ?? getVideoMime(filePath) ?? getDocumentMime(filePath) ?? "text/plain",
    previewKind: documentPreviewKind(filePath) };
}
async function access(input: WorkspaceFileRequest, reference: boolean) {
  if (!isRecord(input) || !Array.isArray(input.segments) || !input.segments.every((part) => typeof part === "string")
    || !(input.sessionId === null || typeof input.sessionId === "string")
    || !(input.sessionFile === undefined || input.sessionFile === null || typeof input.sessionFile === "string")) throw invalid();
  if (input.owner && input.owner.sessionId !== input.sessionId) throw invalid();
  // Untrusted input: only an explicit `true` widens the gate, and only where
  // the caller already authorized the read paths (the route sets it for `read`).
  const checked = await authorizeFileAccess(input.segments, input.sessionId, reference, await getWorkspaceRoots(input.owner), input.allowOmpGeneratedImageRead === true, input.sessionFile);
  if (!checked.ok) throw new HostOpError(checked.status, checked.code, checked.error);
  return checked;
}
async function listDirectory(input: WorkspaceFileRequest, root: string | null) {
  if (root !== null && typeof root !== "string") throw invalid();
  const checked = await access(input, false);
  if (!checked.stat.isDirectory()) throw new HostOpError(400, "not_a_directory", "Not a directory");
  let insideRoot: ((target: string) => boolean) | null = null;
  if (root !== null) {
    // The listed path is authorized already; the root can only narrow it.
    if (!isAbsoluteFileRequestPath(root)) throw new HostOpError(403, "outside_root", "Outside the explorer root");
    insideRoot = existingPathWithinRootsChecker(new Set([root]));
    if (!insideRoot(checked.filePath)) throw new HostOpError(403, "outside_root", "Outside the explorer root");
  }
  const entries = fs.readdirSync(checked.filePath, { withFileTypes: true });
  // The directory was authorized above, but readdir runs after that check: a
  // parent swap in between would list a directory outside the authorized
  // root. Mirror openFile(): re-stat the same path and refuse when it is no
  // longer the authorized directory (409 file_changed).
  let listed: fs.Stats;
  try {
    listed = fs.statSync(checked.filePath);
  } catch {
    throw new HostOpError(409, "file_changed", "The directory changed while it was being listed");
  }
  if (listed.dev !== checked.stat.dev || listed.ino !== checked.stat.ino) {
    throw new HostOpError(409, "file_changed", "The directory changed while it was being listed");
  }
  return { path: checked.filePath, entries: entries
    .flatMap((entry) => {
      const entryPath = path.join(checked.filePath, entry.name);
      const isDir = resolveDirentIsDirectory(entry, entryPath);
      const isLink = entry.isSymbolicLink();
      if (isDir === null && !isLink) return [];
      let linkTarget: string | undefined;
      if (isLink) {
        try { linkTarget = fs.readlinkSync(entryPath); }
        catch { /* Replaced since readdir: list it without a target. */ }
      }
      const outsideRoot = insideRoot !== null && isLink && !insideRoot(entryPath);
      return [{ name: entry.name, isDir: isDir ?? false, size: 0, modified: "",
        ...(linkTarget !== undefined && { linkTarget }), ...(outsideRoot && { outsideRoot }) }];
    }).sort((a, b) => a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)) };
}
async function openFile(input: WorkspaceFileRequest) {
  const checked = await access(input, true);
  if (!checked.stat.isFile()) throw new HostOpError(400, "not_a_file", "Not a file");
  const opened = await openRegularFileNoFollow(fs.realpathSync(checked.filePath));
  if (opened.fileInfo.dev !== checked.stat.dev || opened.fileInfo.ino !== checked.stat.ino) {
    await opened.handle.close();
    throw new HostOpError(409, "file_changed", "The file changed while it was being opened");
  }
  return { handle: opened.handle, info: fileInfo(checked.filePath, opened.fileInfo) };
}
async function bashPath(sessionId: string, requested: string): Promise<string> {
  if (typeof sessionId !== "string" || typeof requested !== "string") throw invalid();
  const resolved = resolveBashOutputPath(requested, tmpdir());
  if (!resolved) throw new HostOpError(400, "invalid_path", "Invalid bash output path");
  if (!await isBashOutputPathReferencedBySession(resolved, sessionId)) throw new HostOpError(403, "access_denied", "Access denied");
  return resolved;
}
export interface WorkspaceService {
  ops: WorkspaceOps;
  busy(): boolean;
  onDisconnect(): void;
  stop(): Promise<void>;
}

export function createWorkspaceService(uploads: StagedUploads, emit: (id: string, epoch: string, event: WorkspaceFileEvent) => void): WorkspaceService {
  const reads = new WorkspaceReads();
  const clones = new WorkspaceClones();
  let epoch = 0;
  const watches = new WorkspaceWatches(async (input) => { const checked = await access(input, true); return fileInfo(checked.filePath, checked.stat); }, emit);
  const ops: WorkspaceOps = {
    home: () => result(async () => ({ home: homedir() })),
    browseDirectories: (requested) => result(async () => {
      if (requested !== null && typeof requested !== "string") throw invalid();
      const input = requested?.trim();
      if (shouldShowWindowsDrivePicker(input)) return { path: "" as const, parentPath: null, directories: [], drives: await listWindowsDrives() };
      let directory: string;
      try { directory = await resolveDirectory(getBrowseStartDirectory(input)); }
      catch { throw new HostOpError(404, "directory_not_found", "Directory does not exist"); }
      if (!fs.statSync(directory).isDirectory()) throw new HostOpError(400, "not_a_directory", "Path is not a directory");
      return { path: directory, parentPath: getParentDirectory(directory), directories: await listDirectories(directory) };
    }),
    defaultCwd: () => result(async () => {
      const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      const directory = path.join(homedir(), `omp-cwd-${date}`);
      fs.mkdirSync(directory, { recursive: true });
      const cwd = fs.realpathSync(directory);
      grantWorkspaceRoot(cwd);
      return { cwd };
    }),
    startClone: (id, parent, url) => result(() => clones.start(id, parent, url)),
    readClone: (id, cursor) => result(() => clones.read(id, cursor)),
    cancelClone: (id) => result(() => clones.cancel(id)),
    resolveLocalFile: (id, uri, sessionFile) => result(async () => {
      if (typeof id !== "string" || typeof uri !== "string" || !(sessionFile === null || typeof sessionFile === "string")) throw invalid();
      // Parsed again here: this host's platform decides what an absolute or drive-lettered name is.
      const parsed = parseLocalUri(uri);
      if (!parsed.ok) throw new HostOpError(400, "invalid_local_uri", parsed.error);
      const located = await resolveSessionLocalFile(id, parsed.relative, sessionFile);
      if (!located.ok) throw new HostOpError(located.status, located.code, located.error);
      return { path: located.path };
    }),
    // Fork parity: per-file +/- stats are augmented inside the short-TTL read
    // cache, so the pollers (Git tab, composer bar, sidebar badges, the
    // per-workspace GitGraph probe) still collapse into one `git status` here.
    // Stale-while-revalidate: a cold scan of a big Windows repository runs
    // 11–16 s, and every poller waiting on one holds a browser connection and
    // starves session hydration. Past the fresh window the last result is
    // served at once and refreshed in the background. The cache key is
    // case/separator-normalized on Windows: the same repository reaches the
    // daemon as `C:/Work/x`, `C:\work\x` and `C:\Work\x` depending on which
    // poller spells it, and each spelling used to pay its own cold scan.
    gitStatus: (cwd, owner) => result(async () => {
      const directory = await authorizeWorkspaceDirectory(cwd, owner);
      const key = process.platform === "win32" ? directory.replace(/\//g, "\\").toLowerCase() : directory;
      return withGitStaleCache(`status:${key}`, 10_000, () => getGitStatus(directory).then(applyPerFileStats));
    }),
    gitDiff: (cwd, requested, owner) => result(async () => {
      const directory = await authorizeWorkspaceDirectory(cwd, owner);
      if (typeof requested !== "string" || !path.isAbsolute(requested)) throw invalid();
      const checked = await access({ segments: filePathApiSegments(requested), sessionId: owner?.sessionId ?? null, owner }, false);
      return getGitFileDiff(directory, checked.filePath);
    }),
    githubRepo: (cwd) => result(async () => ({ repo: await resolveGithubRepo(await authorizeWorkspaceDirectory(cwd)) })),
    gitOrigins: (paths) => result(async () => {
      if (!Array.isArray(paths) || paths.length > MAX_GIT_ORIGIN_PATHS
        || !paths.every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= MAX_GIT_ORIGIN_PATH_LENGTH)) throw invalid();
      const deadline = Date.now() + gitOriginLimits.budgetMs;
      const origins: GitOrigin[] = new Array(paths.length);
      let next = 0;
      // A path whose turn starts after the budget is spent answers like a plain folder, so the op outlasts neither a stalled mount nor the link deadline.
      const worker = async () => {
        for (let index = next++; index < paths.length; index = next++) {
          origins[index] = { path: paths[index], ...(Date.now() < deadline ? await gitOrigin(paths[index]) : NO_GIT_ORIGIN) };
        }
      };
      await Promise.all(Array.from({ length: Math.min(gitOriginLimits.concurrency, paths.length) }, worker));
      return { origins };
    }),
    listWorktrees: (cwd) => result(async () => {
      const directory = await authorizeWorkspaceDirectory(cwd);
      const project = await resolveProject(directory);
      let worktrees: WorktreeInfo[] = [];
      let isGit = true;
      try { worktrees = await listWorktrees(fs.existsSync(path.join(directory, ".git")) ? directory : project.projectRoot); }
      catch { isGit = false; }
      worktrees = worktrees.filter((tree) => !fs.lstatSync(tree.path).isSymbolicLink());
      for (const tree of worktrees) grantWorkspaceRoot(tree.path);
      return { projectRoot: project.projectRoot, projectKey: projectIdentityKey(project.projectRoot), isGit,
        isTopLevel: project.isTopLevel, currentWorktreePath: findCurrentWorktreePath(worktrees, directory), worktrees };
    }),
    addWorktree: (cwd, branch) => result(() => worktreeMutation(async () => {
      const directory = await authorizeWorkspaceDirectory(cwd);
      if (typeof branch !== "string") throw invalid();
      const added = await addWorktree(directory, branch);
      grantWorkspaceRoot(added.path); invalidateSessionListCache(); invalidateWorkspaceRoots();
      return added;
    })),
    removeWorktree: (cwd, requested, force) => result(() => worktreeMutation(async () => {
      const directory = await authorizeWorkspaceDirectory(cwd);
      if (typeof requested !== "string" || !path.isAbsolute(requested) || typeof force !== "boolean") throw invalid();
      const trees = await listWorktrees(directory);
      const selected = trees.find((tree) => findCurrentWorktreePath([tree], requested) !== null);
      if (!selected || fs.lstatSync(selected.path).isSymbolicLink()) throw new HostOpError(400, "not_a_worktree", "Not a worktree of this repository");
      await removeWorktree(directory, selected.path, force);
      invalidateSessionListCache(); invalidateWorkspaceRoots();
      return null;
    })),
    watchFile: (id, epoch, input) => result(() => watches.watch(id, epoch, input)),
    unwatchFile: (id, epoch) => result(async () => { watches.unwatch(id, epoch); return null; }),
    inspectUploads: (directory, names, owner) => result(async () => {
      if (!Array.isArray(names) || names.length > 1000 || !names.every((name) => typeof name === "string")) throw invalid();
      const error = validateUploadFileNames(names);
      if (error) throw new HostOpError(400, "invalid_file_name", error);
      return inspectUploadTargets(await authorizeWorkspaceDirectory(directory, owner), names);
    }),
    publishUpload: (id, directory, name, conflict, owner) => result(() => uploads.publish(id, directory, name, conflict, owner)),
    listFiles: (input, showHidden) => result(async () => {
      if (typeof showHidden !== "boolean") throw invalid();
      return listDirectory(input, null);
    }),
    listFilesInRoot: (input, root) => result(() => listDirectory(input, root)),
    fileInfo: (input) => result(async () => { const checked = await access(input, true); return fileInfo(checked.filePath, checked.stat); }),
    openFile: (input) => result(async () => {
      const started = epoch;
      const opened = await openFile(input);
      if (started !== epoch) { await opened.handle.close(); throw new HostOpError(503, "host_offline", "The owner link closed"); }
      return reads.add(opened.handle, opened.info);
    }),
    readFileChunk: (id, offset, length) => result(() => reads.read(id, offset, length)),
    closeFile: (id) => result(async () => { if (typeof id !== "string") throw invalid(); await reads.close(id); return null; }),
    readTextFile: (input) => result(async () => {
      const started = epoch;
      const checked = await access(input, true);
      if (started !== epoch) throw new HostOpError(503, "host_offline", "The owner link closed");
      if (!checked.stat.isFile()) throw new HostOpError(400, "not_a_file", "Not a file");
      // Fork feature (lib/file-read-page.ts): paged text reads replace the old
      // 256 KiB preview cap — one UTF-8-boundary-snapped page per request,
      // chained through `nextOffset`. Untrusted window: integers only, default
      // page and hard clamp, offset past EOF reads as an empty tail.
      const offset = Number.isSafeInteger(input.offset) && (input.offset as number) > 0 ? (input.offset as number) : 0;
      const limit = Number.isSafeInteger(input.limit) && (input.limit as number) > 0
        ? Math.min(input.limit as number, TEXT_PREVIEW_MAX_PAGE_BYTES)
        : TEXT_PREVIEW_MAX_BYTES;
      const page = readTextFilePage(checked.filePath, checked.stat.size, offset, limit);
      return { ...page, language: getFileLanguage(checked.filePath), size: checked.stat.size };
    }),
    fileIndex: (cwd, query, limit, kind, refresh, owner) => result(async () => {
      if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new HostOpError(400, "cwd_must_be_absolute", "cwd must be an absolute path");
      if (typeof query !== "string" || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RESULT_LIMIT
        || (kind !== "all" && kind !== "file") || typeof refresh !== "boolean") throw invalid();
      const roots = await getWorkspaceRoots(owner);
      if (!isFilePathAllowed(cwd, roots)) throw new HostOpError(403, "access_denied", "Access denied");
      let stat: fs.Stats;
      try { stat = fs.statSync(cwd); } catch { throw new HostOpError(404, "directory_not_found", "Directory not found"); }
      if (!stat.isDirectory()) throw new HostOpError(400, "not_a_directory", "Not a directory");
      if (!isExistingFilePathAllowed(cwd, roots)) throw new HostOpError(403, "access_denied", "Access denied");
      return indexWorkspaceFiles(cwd, query.slice(0, 500), limit, kind, refresh);
    }),
    readBashOutput: (id, requested) => result(async () => {
      const read = await readUtf8FileWithinLimit(await bashPath(id, requested));
      return read.tooLarge ? { tooLarge: true as const, size: read.size, maxBytes: MAX_INLINE_BASH_OUTPUT_BYTES }
        : { tooLarge: false as const, output: read.content };
    }),
    openBashOutput: (id, requested) => result(async () => {
      const started = epoch;
      const resolved = await bashPath(id, requested);
      const opened = await openRegularFileNoFollow(resolved);
      if (started !== epoch) { await opened.handle.close(); throw new HostOpError(503, "host_offline", "The owner link closed"); }
      return reads.add(opened.handle, fileInfo(resolved, opened.fileInfo));
    }),
  };
  return {
    ops,
    busy: () => reads.size > 0 || clones.busy(),
    onDisconnect: () => { epoch++; watches.closeAll(); void reads.closeAll().catch(() => {}); },
    stop: async () => { epoch++; watches.closeAll(); await Promise.all([reads.closeAll(), clones.stop()]); },
  };
}
