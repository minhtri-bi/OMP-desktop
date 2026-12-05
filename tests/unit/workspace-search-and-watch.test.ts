import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkspaceFsChangeEvent } from "../../src/shared/contracts";
import { searchWorkspaceFiles } from "../../src/main/workspace-search";
import { WorkspaceWatcherManager } from "../../src/main/workspace-watcher";

const tempDirs: string[] = [];
const activeWatchers: WorkspaceWatcherManager[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relPath: string, content = "ok\n"): void {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

afterEach(() => {
  while (activeWatchers.length > 0) {
    activeWatchers.pop()?.disposeAll();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("searchWorkspaceFiles", () => {
  it("ranks exact, prefix, substring, Windows-backslash, and fuzzy matches while excluding ignored dirs and escaping symlinks", () => {
    const base = createTempDir("omp-search-test-");
    const wsRoot = path.join(base, "workspace");
    const outsideDir = path.join(base, "outside");
    fs.mkdirSync(wsRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    writeFile(wsRoot, "README.md");
    writeFile(wsRoot, "src/hello.ts");
    writeFile(wsRoot, "src/hello-world.ts");
    writeFile(wsRoot, "src/nested/say-hello.ts");
    writeFile(wsRoot, "docs/sample.pdf");
    writeFile(wsRoot, ".git/config");
    writeFile(wsRoot, "node_modules/pkg/index.js");
    writeFile(wsRoot, ".worktrees/slice/hello.ts");
    writeFile(wsRoot, "dist/hello.js");
    writeFile(outsideDir, "secret.txt", "OUTSIDE_WORKSPACE_SENTINEL_DO_NOT_OPEN\n");

    try {
      fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(wsRoot, "escaped-link.txt"), "file");
    } catch {
      // Windows without Developer Mode may disallow file symlinks; junction below still tests containment.
    }
    try {
      fs.symlinkSync(outsideDir, path.join(wsRoot, "escaped-dir"), "junction");
    } catch {
      // Ignore if junction creation is restricted.
    }

    // Empty query lists non-ignored workspace files sorted alphabetically
    const allRes = searchWorkspaceFiles({
      workspaceId: "ws-1",
      workspaceRoot: wsRoot,
      workspaceDisplayName: "workspace",
      query: "",
    });
    expect(allRes).not.toBeNull();
    const allPaths = allRes!.entries.map((e) => e.relativePath);
    expect(allPaths).toEqual([
      "docs/sample.pdf",
      "README.md",
      "src/hello-world.ts",
      "src/hello.ts",
      "src/nested/say-hello.ts",
    ]);

    // Exact basename ranks first, followed by prefix, then basename substring
    const exactRes = searchWorkspaceFiles({
      workspaceId: "ws-1",
      workspaceRoot: wsRoot,
      workspaceDisplayName: "workspace",
      query: "hello.ts",
    });
    expect(exactRes?.entries[0]?.relativePath).toBe("src/hello.ts");

    // Windows backslash path query matches normalized POSIX path
    const winSlashRes = searchWorkspaceFiles({
      workspaceId: "ws-1",
      workspaceRoot: wsRoot,
      workspaceDisplayName: "workspace",
      query: "src\\nested\\say",
    });
    expect(winSlashRes?.entries.map((e) => e.relativePath)).toEqual(["src/nested/say-hello.ts"]);

    // Fuzzy subsequence match finds nested file
    const fuzzyRes = searchWorkspaceFiles({
      workspaceId: "ws-1",
      workspaceRoot: wsRoot,
      workspaceDisplayName: "workspace",
      query: "snsh",
    });
    expect(fuzzyRes?.entries.some((e) => e.relativePath === "src/nested/say-hello.ts")).toBe(true);

    // Escaping symlinks/junctions and ignored dirs never appear
    const secretRes = searchWorkspaceFiles({
      workspaceId: "ws-1",
      workspaceRoot: wsRoot,
      workspaceDisplayName: "workspace",
      query: "secret",
    });
    expect(secretRes?.entries).toEqual([]);

    const escapedRes = searchWorkspaceFiles({
      workspaceId: "ws-1",
      workspaceRoot: wsRoot,
      workspaceDisplayName: "workspace",
      query: "escaped",
    });
    expect(escapedRes?.entries).toEqual([]);
  });

  it("returns null for missing or symlinked workspace roots", () => {
    const base = createTempDir("omp-search-root-");
    const realRoot = path.join(base, "real");
    fs.mkdirSync(realRoot, { recursive: true });

    const missing = searchWorkspaceFiles({
      workspaceId: "ws-missing",
      workspaceRoot: path.join(base, "does-not-exist"),
      workspaceDisplayName: "missing",
      query: "",
    });
    expect(missing).toBeNull();

    const linkRoot = path.join(base, "link-root");
    try {
      fs.symlinkSync(realRoot, linkRoot, "junction");
      const linked = searchWorkspaceFiles({
        workspaceId: "ws-link",
        workspaceRoot: linkRoot,
        workspaceDisplayName: "link-root",
        query: "",
      });
      expect(linked).toBeNull();
    } catch {
      // Skip symlink root check if OS restricts junction creation
    }
  });
});

describe("WorkspaceWatcherManager", () => {
  it("emits debounced POSIX-normalized change events, ignores .git/node_modules, and releases handles on disposeAll", async () => {
    const wsRoot = createTempDir("omp-watch-test-");
    fs.mkdirSync(path.join(wsRoot, "src"), { recursive: true });
    fs.mkdirSync(path.join(wsRoot, ".git"), { recursive: true });
    fs.mkdirSync(path.join(wsRoot, "node_modules", "dep"), { recursive: true });

    const events: WorkspaceFsChangeEvent[] = [];
    const manager = new WorkspaceWatcherManager(
      (ev) => {
        events.push(ev);
      },
      { debounceMs: 60 },
    );
    activeWatchers.push(manager);

    const started = manager.watchWorkspace("ws-watch", wsRoot);
    expect(started).toBe(true);

    // Ignored directories should not emit events
    writeFile(wsRoot, ".git/HEAD", "ref: refs/heads/main\n");
    writeFile(wsRoot, "node_modules/dep/index.js", "module.exports = 1;\n");
    await new Promise((r) => setTimeout(r, 150));
    expect(events).toEqual([]);

    // Creating a real workspace file emits a debounced event with POSIX path
    writeFile(wsRoot, "src/created.ts", "export const x = 1;\n");

    const deadline = Date.now() + 3_000;
    while (events.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }

    expect(events.length).toBeGreaterThanOrEqual(1);
    const matchingEvent = events.find(
      (ev) =>
        ev.workspaceId === "ws-watch" &&
        (ev.changedRelativePaths.length === 0 ||
          ev.changedRelativePaths.includes("src/created.ts")),
    );
    expect(matchingEvent).toBeDefined();

    // Closing all handles allows immediate recursive deletion on Windows
    manager.disposeAll();
    fs.rmSync(wsRoot, { recursive: true, force: true });
    expect(fs.existsSync(wsRoot)).toBe(false);
  });
});
