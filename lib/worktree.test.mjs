import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const { addWorktree, listWorktrees, removeWorktree, repairWorktreeGitdirs, resolveProject } = await import("./worktree.ts");
const { samePath } = await import("./paths.ts");
function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

test("discovers the main checkout and linked worktrees without retaining prunable paths", async (t) => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
  } catch {
    t.skip("git is not installed");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "omp-web-worktree-test-"));
  const repo = join(root, "repo");
  const worktreeBase = `${repo}-worktrees`;
  try {
    git(root, ["init", repo]);
    git(repo, ["config", "user.email", "omp-web@example.invalid"]);
    git(repo, ["config", "user.name", "omp-web test"]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "fixture"]);

    const main = await resolveProject(repo);
    // macOS /var is a symlink to /private/var — compare resolved forms.
    assert.equal(realpathSync(main.projectRoot), realpathSync(repo));
    assert.equal(main.isWorktree, false);
    assert.equal(main.isTopLevel, true);
    assert.ok(main.branch);

    const created = await addWorktree(repo, "feature/test");
    assert.equal(created.branch, "feature/test");
    assert.equal(existsSync(created.path), true);

    const worktrees = await listWorktrees(repo);
    assert.equal(worktrees.length, 2);
    assert.equal(worktrees[0].isMain, true);
    assert.ok(worktrees.some((entry) => entry.path === created.path && entry.branch === "feature/test"));

    const linked = await resolveProject(created.path);
    assert.equal(realpathSync(linked.projectRoot), realpathSync(repo));
    assert.equal(linked.isWorktree, true);
    assert.equal(linked.branch, "feature/test");

    await removeWorktree(repo, created.path, true);
    assert.equal(existsSync(created.path), false);
  } finally {
    rmSync(worktreeBase, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("marks worktrees under omp's agent-managed base and refuses to remove them", async (t) => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
  } catch {
    t.skip("git is not installed");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "omp-web-worktree-agent-"));
  const repo = join(root, "repo");
  const agentBase = join(root, "wt");
  const previousBase = process.env.OMP_WORKTREE_DIR;
  process.env.OMP_WORKTREE_DIR = agentBase;
  try {
    git(root, ["init", repo]);
    git(repo, ["config", "user.email", "omp-web@example.invalid"]);
    git(repo, ["config", "user.name", "omp-web test"]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "fixture"]);
    mkdirSync(agentBase);

    const agentPath = join(agentBase, "sess-1");
    git(repo, ["worktree", "add", "-b", "omp/sess-1", agentPath, "HEAD"]);

    const worktrees = await listWorktrees(repo);
    const agent = worktrees.find((entry) => entry.path === resolve(agentPath));
    assert.ok(agent, "agent-managed tree is listed");
    assert.equal(agent.agentManaged, true);
    assert.equal(worktrees.find((entry) => entry.isMain).agentManaged, false);

    // Refused even with force: only omp knows whether a session still runs there.
    await assert.rejects(() => removeWorktree(repo, agentPath, true), /Agent-managed worktree/);
    assert.ok(existsSync(agentPath));

    // A regular worktree outside the base keeps the normal removal path.
    const other = await addWorktree(repo, "feature/normal");
    const refreshed = await listWorktrees(repo);
    assert.equal(refreshed.find((entry) => entry.path === other.path).agentManaged, false);
    await removeWorktree(repo, other.path, true);
    assert.equal(existsSync(other.path), false);
  } finally {
    if (previousBase === undefined) delete process.env.OMP_WORKTREE_DIR;
    else process.env.OMP_WORKTREE_DIR = previousBase;
    rmSync(`${repo}-worktrees`, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("slash and dash branches with the same sanitized name get distinct worktree dirs", async (t) => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
  } catch {
    t.skip("git is not installed");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "omp-web-worktree-test-"));
  const repo = join(root, "repo");
  const worktreeBase = `${repo}-worktrees`;
  try {
    git(root, ["init", repo]);
    git(repo, ["config", "user.email", "omp-web@example.invalid"]);
    git(repo, ["config", "user.name", "omp-web test"]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "fixture"]);

    // The pre-existing dir for a-b must keep its name (backwards compat).
    const dashed = await addWorktree(repo, "a-b");
    assert.equal(dashed.branch, "a-b");
    assert.ok(dashed.path.endsWith("a-b"));
    // a/b sanitizes to the same base name; it must not be refused, and it
    // must not reuse the a-b worktree's directory.
    const slashed = await addWorktree(repo, "a/b");
    assert.equal(slashed.branch, "a/b");
    assert.notEqual(slashed.path, dashed.path);
    assert.equal(existsSync(slashed.path), true);
    const worktrees = await listWorktrees(repo);
    assert.ok(worktrees.some((entry) => samePath(entry.path, dashed.path) && entry.branch === "a-b"));
    assert.ok(worktrees.some((entry) => samePath(entry.path, slashed.path) && entry.branch === "a/b"));
    // Re-adding the same branch is still refused with the plain error.
    await assert.rejects(() => addWorktree(repo, "a-b"), /Directory already exists/);
  } finally {
    rmSync(worktreeBase, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
