import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MainAppStore } from "../../src/main/app-store";
import {
  createWorkspaceWorktreeSession,
  validateBranchName,
  validateWorktreeSlug,
} from "../../src/main/workspace-worktree";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test User",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test User",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: GIT_ENV,
  });
}

async function removeDirWithRetry(targetDir: string): Promise<void> {
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
      if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY") {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  }
  fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

describe("workspace-worktree (Slice 4C)", () => {
  it("validates worktree slugs and Git branch names strictly", () => {
    expect(validateWorktreeSlug("feature-auth_1.0")).toBe("feature-auth_1.0");
    expect(validateWorktreeSlug("../escape")).toBeNull();
    expect(validateWorktreeSlug("a/b")).toBeNull();
    expect(validateWorktreeSlug("CON")).toBeNull();
    expect(validateWorktreeSlug("-leading-dash")).toBeNull();
    expect(validateWorktreeSlug("")).toBeNull();

    expect(validateBranchName("work/feature-auth")).toBe("work/feature-auth");
    expect(validateBranchName("bad..ref")).toBeNull();
    expect(validateBranchName("bad//ref")).toBeNull();
    expect(validateBranchName("bad.lock")).toBeNull();
  });

  it("creates an isolated .worktrees/<slug> Git worktree, registers workspace + chat, and blocks duplicates & escapes", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-worktree-test-"));
    try {
      const repoDir = path.join(tmp, "demo-repo");
      const nonGitDir = path.join(tmp, "plain-folder");
      const unbornDir = path.join(tmp, "unborn-repo");
      const escapedDir = path.join(tmp, "outside-escape");
      const userDataDir = path.join(tmp, "user-data");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(nonGitDir, { recursive: true });
      fs.mkdirSync(unbornDir, { recursive: true });
      fs.mkdirSync(escapedDir, { recursive: true });
      fs.mkdirSync(userDataDir, { recursive: true });

      fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo Repo\n", "utf8");
      runGit(repoDir, ["init"]);
      runGit(repoDir, ["add", "README.md"]);
      runGit(repoDir, ["commit", "-m", "initial commit"]);

      runGit(unbornDir, ["init"]);

      const store = new MainAppStore();
      store.initStore(userDataDir);
      const wsRepo = store.addWorkspace(repoDir, "ws-repo", "demo-repo");
      const wsPlain = store.addWorkspace(nonGitDir, "ws-plain", "plain-folder");
      const wsUnborn = store.addWorkspace(unbornDir, "ws-unborn", "unborn-repo");

      const addedWorkspaces: string[] = [];
      const created = await createWorkspaceWorktreeSession({
        store,
        request: { workspaceId: wsRepo.workspaceId, name: "feature-auth" },
        onWorkspaceAdded: (ws) => addedWorkspaces.push(ws.workspaceId),
      });

      expect(created.ok).toBe(true);
      if (created.ok) {
        expect(created.branch).toBe("work/feature-auth");
        expect(fs.existsSync(path.join(created.worktreePath, "README.md"))).toBe(true);
        expect(created.workspace.displayName).toBe("demo-repo [feature-auth]");
        expect(created.chat.title).toBe("demo-repo · feature-auth");
        expect(created.chat.owningBinding.kind).toBe("project");
        expect(addedWorkspaces).toContain(created.workspace.workspaceId);
        const branchOut = runGit(created.worktreePath, ["symbolic-ref", "--short", "HEAD"]).trim();
        expect(branchOut).toBe("work/feature-auth");
      }

      // Duplicate slug fails closed with ALREADY_EXISTS
      const dup = await createWorkspaceWorktreeSession({
        store,
        request: { workspaceId: wsRepo.workspaceId, name: "feature-auth" },
      });
      expect(dup).toMatchObject({ ok: false, code: "ALREADY_EXISTS" });

      // Non-Git workspace fails with NOT_GIT_REPO
      const notGit = await createWorkspaceWorktreeSession({
        store,
        request: { workspaceId: wsPlain.workspaceId, name: "x" },
      });
      expect(notGit).toMatchObject({ ok: false, code: "NOT_GIT_REPO" });

      // Unborn Git repo fails with UNBORN_HEAD
      const unborn = await createWorkspaceWorktreeSession({
        store,
        request: { workspaceId: wsUnborn.workspaceId, name: "x" },
      });
      expect(unborn).toMatchObject({ ok: false, code: "UNBORN_HEAD" });

      // Unknown workspace fails with OUT_OF_WORKSPACE
      const unknown = await createWorkspaceWorktreeSession({
        store,
        request: { workspaceId: "ws-forged", name: "x" },
      });
      expect(unknown).toMatchObject({ ok: false, code: "OUT_OF_WORKSPACE" });

      // Escaping junction/symlink `.worktrees` fails closed with OUT_OF_WORKSPACE
      const escapeRepo = path.join(tmp, "symlink-wt-repo");
      fs.mkdirSync(escapeRepo, { recursive: true });
      fs.writeFileSync(path.join(escapeRepo, "a.txt"), "hello\n", "utf8");
      runGit(escapeRepo, ["init"]);
      runGit(escapeRepo, ["add", "a.txt"]);
      runGit(escapeRepo, ["commit", "-m", "init"]);
      fs.symlinkSync(
        escapedDir,
        path.join(escapeRepo, ".worktrees"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const wsEsc = store.addWorkspace(escapeRepo, "ws-esc", "symlink-wt-repo");
      const escRes = await createWorkspaceWorktreeSession({
        store,
        request: { workspaceId: wsEsc.workspaceId, name: "sneaky" },
      });
      expect(escRes).toMatchObject({ ok: false, code: "OUT_OF_WORKSPACE" });
    } finally {
      await removeDirWithRetry(tmp);
    }
  });
});
