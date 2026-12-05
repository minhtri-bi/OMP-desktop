import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MainAppStore } from "../../src/main/app-store";
import {
  getWorkspaceGitDiff,
  getWorkspaceGitStatus,
  MAX_GIT_DIFF_BYTES,
  parsePorcelainStatusZ,
  parseUnifiedDiff,
} from "../../src/main/workspace-git";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    windowsHide: true,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("workspace-git (ACC-10)", () => {
  it("lists modified, added, deleted, renamed, and untracked files and parses unified hunks accurately", async () => {
    const base = createTempDir("omp-git-test-");
    const repoDir = path.join(base, "repo");
    const userData = path.join(base, "user-data");
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.mkdirSync(userData, { recursive: true });

    git(repoDir, ["init"]);
    fs.writeFileSync(path.join(repoDir, "src", "main.ts"), "line1\nline2\nline3\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "remove.ts"), "goodbye\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "old-name.ts"), "export const x = 1;\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "initial"]);

    // Modify, stage-add, delete, rename, and leave untracked
    fs.writeFileSync(path.join(repoDir, "src", "main.ts"), "line1\nline2-edited\nline3\nline4\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "staged.ts"), "export const staged = true;\n", "utf8");
    git(repoDir, ["add", "src/staged.ts"]);
    fs.unlinkSync(path.join(repoDir, "src", "remove.ts"));
    git(repoDir, ["mv", "src/old-name.ts", "src/new-name.ts"]);
    fs.writeFileSync(path.join(repoDir, "src", "untracked.ts"), "hello untracked\nsecond line\n", "utf8");

    const store = new MainAppStore();
    store.initStore(userData);
    const ws = store.addWorkspace(repoDir);

    const status = await getWorkspaceGitStatus(store, ws.workspaceId);
    expect(status).not.toBeNull();
    expect(status?.isGitRepo).toBe(true);
    expect(status?.branch).toBeTruthy();

    const byPath = new Map(status?.entries.map((e) => [e.relativePath, e]));
    expect(byPath.get("src/main.ts")?.status).toBe("modified");
    expect(byPath.get("src/staged.ts")?.status).toBe("added");
    expect(byPath.get("src/remove.ts")?.status).toBe("deleted");
    expect(byPath.get("src/new-name.ts")?.status).toBe("renamed");
    expect(byPath.get("src/new-name.ts")?.previousPath).toBe("src/old-name.ts");
    expect(byPath.get("src/untracked.ts")?.status).toBe("untracked");

    // Modified file diff
    const modDiff = await getWorkspaceGitDiff(store, ws.workspaceId, "src/main.ts");
    expect(modDiff?.error).toBeUndefined();
    expect(modDiff?.additions).toBe(2);
    expect(modDiff?.deletions).toBe(1);
    expect(modDiff?.hunks.length).toBe(1);
    expect(modDiff?.hunks[0]?.lines.some((l) => l.kind === "add" && l.text === "line2-edited")).toBe(true);

    // Untracked file diff
    const untrackedDiff = await getWorkspaceGitDiff(store, ws.workspaceId, "src/untracked.ts");
    expect(untrackedDiff?.status).toBe("untracked");
    expect(untrackedDiff?.additions).toBe(2);
    expect(untrackedDiff?.deletions).toBe(0);
    expect(untrackedDiff?.hunks[0]?.lines.map((l) => l.text)).toEqual([
      "hello untracked",
      "second line",
    ]);

    // Deleted file diff
    const delDiff = await getWorkspaceGitDiff(store, ws.workspaceId, "src/remove.ts");
    expect(delDiff?.status).toBe("deleted");
    expect(delDiff?.deletions).toBe(1);
  });

  it("isolates nested non-git subfolders from parent repositories via GIT_CEILING_DIRECTORIES", async () => {
    const base = createTempDir("omp-git-ceiling-");
    const parentRepo = path.join(base, "parent-repo");
    const nestedFolder = path.join(parentRepo, "nested-workspace");
    const userData = path.join(base, "user-data");
    fs.mkdirSync(nestedFolder, { recursive: true });
    fs.mkdirSync(userData, { recursive: true });

    git(parentRepo, ["init"]);
    fs.writeFileSync(path.join(parentRepo, "parent-secret.txt"), "parent\n", "utf8");
    fs.writeFileSync(path.join(nestedFolder, "child.txt"), "child\n", "utf8");

    const store = new MainAppStore();
    store.initStore(userData);
    const ws = store.addWorkspace(nestedFolder);

    const status = await getWorkspaceGitStatus(store, ws.workspaceId);
    expect(status?.isGitRepo).toBe(false);
    expect(status?.entries).toEqual([]);
  });

  it("rejects unregistered workspaceIds before touching fs and blocks unsafe/escaping diff paths", async () => {
    const base = createTempDir("omp-git-sec-");
    const repoDir = path.join(base, "repo");
    const outsideDir = path.join(base, "outside");
    const userData = path.join(base, "user-data");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(userData, { recursive: true });

    git(repoDir, ["init"]);
    fs.writeFileSync(path.join(repoDir, "a.txt"), "a\n", "utf8");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "SECRET\n", "utf8");
    git(repoDir, ["add", "a.txt"]);
    git(repoDir, ["commit", "-m", "init"]);

    const store = new MainAppStore();
    store.initStore(userData);
    const ws = store.addWorkspace(repoDir);

    // Unknown workspaceId triggers zero fs calls
    const lstatSpy = vi.spyOn(fs, "lstatSync");
    expect(await getWorkspaceGitStatus(store, "ws-unregistered")).toBeNull();
    expect(await getWorkspaceGitDiff(store, "ws-unregistered", "a.txt")).toBeNull();
    expect(lstatSpy).not.toHaveBeenCalled();
    lstatSpy.mockRestore();

    // Unsafe path syntax rejected
    for (const badPath of [
      "../outside/secret.txt",
      "\\\\server\\share\\x.txt",
      "a.txt:ads",
      "CON.txt",
      "/etc/passwd",
    ]) {
      const res = await getWorkspaceGitDiff(store, ws.workspaceId, badPath);
      expect(res?.error).toContain("UNSAFE_PATH_SYNTAX");
      expect(res?.hunks).toEqual([]);
    }

    // Escaping symlink / junction rejected
    let escapeRel: string | null = null;
    try {
      fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(repoDir, "escape.txt"), "file");
      escapeRel = "escape.txt";
    } catch {
      try {
        fs.symlinkSync(outsideDir, path.join(repoDir, "escape-dir"), "junction");
        escapeRel = "escape-dir/secret.txt";
      } catch {
        // skip if restricted
      }
    }
    if (escapeRel) {
      const escRes = await getWorkspaceGitDiff(store, ws.workspaceId, escapeRel);
      expect(escRes?.error).toContain("OUT_OF_WORKSPACE");
      expect(escRes?.hunks).toEqual([]);
    }
  });

  it("caps oversized diffs cleanly and parses porcelain -z / unified hunks deterministically", async () => {
    const base = createTempDir("omp-git-cap-");
    const repoDir = path.join(base, "repo");
    const userData = path.join(base, "user-data");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(userData, { recursive: true });

    git(repoDir, ["init"]);
    fs.writeFileSync(path.join(repoDir, "huge.txt"), "init\n", "utf8");
    git(repoDir, ["add", "huge.txt"]);
    git(repoDir, ["commit", "-m", "init"]);

    const bigBody = `${"0123456789abcdef".repeat(64)}\n`.repeat(
      Math.ceil((MAX_GIT_DIFF_BYTES + 64_000) / 1025),
    );
    fs.writeFileSync(path.join(repoDir, "huge.txt"), bigBody, "utf8");

    const store = new MainAppStore();
    store.initStore(userData);
    const ws = store.addWorkspace(repoDir);

    const diff = await getWorkspaceGitDiff(store, ws.workspaceId, "huge.txt");
    expect(diff?.truncated).toBe(true);
    expect((diff?.hunks.length ?? 0)).toBeGreaterThan(0);

    // Pure parser checks
    const porcelain = parsePorcelainStatusZ(" M src/a b.ts\0R  new.ts\0old.ts\0?? untracked.md\0");
    expect(porcelain.entries.map((e) => [e.relativePath, e.status, e.previousPath])).toEqual([
      ["new.ts", "renamed", "old.ts"],
      ["src/a b.ts", "modified", undefined],
      ["untracked.md", "untracked", undefined],
    ]);

    const parsedBin = parseUnifiedDiff("Binary files a/img.png and b/img.png differ\n");
    expect(parsedBin.isBinary).toBe(true);
  });
});
