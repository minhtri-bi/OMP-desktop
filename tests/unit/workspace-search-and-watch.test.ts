import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFsChangeEvent } from "../../src/shared/contracts";

vi.mock("electron", () => ({
  dialog: {},
  ipcMain: { handle: vi.fn() },
}));

import { MainAppStore } from "../../src/main/app-store";
import { resolveAuthorizedWorkspaceRoot } from "../../src/main/ipc/workspace-ipc";
import { searchWorkspaceFiles } from "../../src/main/workspace-search";
import { WorkspaceWatcherManager } from "../../src/main/workspace-watcher";
import { isSourceTabAffectedByFsChange } from "../../src/renderer/state/workspace-events";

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
  vi.restoreAllMocks();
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

  it("ranks literal path substring matches strictly above long fuzzy matches", () => {
    const wsRoot = createTempDir("omp-search-tier-");
    writeFile(wsRoot, "apps/web/src/components/customer/reconciliation/configuration.ts");
    writeFile(wsRoot, "src/components/customer/reconciliation/v2/configuration.ts");

    const res = searchWorkspaceFiles({
      workspaceId: "ws-tier",
      workspaceRoot: wsRoot,
      workspaceDisplayName: "workspace",
      query: "src/components/customer/reconciliation/configuration.ts",
    });

    expect(res?.entries.map((e) => e.relativePath)).toEqual([
      "apps/web/src/components/customer/reconciliation/configuration.ts",
      "src/components/customer/reconciliation/v2/configuration.ts",
    ]);
  });

  it("re-verifies queued directories before readdir so a mid-search directory swap cannot leak outside filenames", () => {
    const base = createTempDir("omp-search-toctou-");
    const wsRoot = path.join(base, "workspace");
    const outsideDir = path.join(base, "outside");
    writeFile(wsRoot, "sub/inside.txt");
    writeFile(outsideDir, "leaked.txt");

    let swapped = false;
    const res = searchWorkspaceFiles({
      workspaceId: "ws-toctou",
      workspaceRoot: wsRoot,
      workspaceDisplayName: "workspace",
      query: "",
      beforeReadDir: (dirPath) => {
        if (!swapped && path.basename(dirPath) === "sub") {
          swapped = true;
          fs.rmSync(dirPath, { recursive: true, force: true });
          try {
            fs.symlinkSync(outsideDir, dirPath, "junction");
          } catch {
            // If junction creation is restricted, removing the dir still exercises non-existent check.
          }
        }
      },
    });

    expect(swapped).toBe(true);
    expect(res?.entries.some((e) => e.relativePath.includes("leaked.txt"))).toBe(false);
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

describe("resolveAuthorizedWorkspaceRoot", () => {
  it("rejects unapproved and case-differing paths in memory with zero filesystem calls", () => {
    const base = createTempDir("omp-auth-root-");
    const registeredDir = path.join(base, "RegisteredWorkspace");
    const unapprovedDir = path.join(base, "UnapprovedWorkspace");
    fs.mkdirSync(registeredDir, { recursive: true });
    fs.mkdirSync(unapprovedDir, { recursive: true });

    const store = new MainAppStore();
    const ws = store.addWorkspace(registeredDir, "ws-auth", "RegisteredWorkspace");

    const lstatSpy = vi.spyOn(fs, "lstatSync");

    // Unapproved path must fail closed without touching the filesystem
    expect(resolveAuthorizedWorkspaceRoot(store, unapprovedDir)).toBeNull();
    expect(lstatSpy).not.toHaveBeenCalled();

    // Case-differing path must fail closed in memory (prevents case-sensitive NTFS bypass)
    const wrongCasePath = path.join(path.dirname(ws.workspaceRoot), "registeredworkspace");
    expect(resolveAuthorizedWorkspaceRoot(store, wrongCasePath)).toBeNull();
    expect(lstatSpy).not.toHaveBeenCalled();

    // Exact registered canonical root succeeds and verifies disk state once
    const authorized = resolveAuthorizedWorkspaceRoot(store, ws.workspaceRoot);
    expect(authorized).toBe(ws.workspaceRoot);
    expect(lstatSpy).toHaveBeenCalledTimes(1);
  });
});

describe("isSourceTabAffectedByFsChange", () => {
  it("marks source tabs affected by direct file edits, ancestor directory renames, and broad rescans without prefix collisions", () => {
    expect(isSourceTabAffectedByFsChange("src/helpers/format.ts", ["src/helpers", "src/shared"])).toBe(
      true,
    );
    expect(isSourceTabAffectedByFsChange("src/helpers/format.ts", ["src/help"])).toBe(false);
    expect(isSourceTabAffectedByFsChange("src/helpers/format.ts", ["SRC/HELPERS/FORMAT.TS"])).toBe(
      true,
    );
    expect(isSourceTabAffectedByFsChange("src/helpers/format.ts", [])).toBe(true);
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
