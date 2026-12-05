import fs from "node:fs";
import type { WorkspaceDescriptor, WorkspaceFsChangeEvent } from "../shared/contracts";
import { canonicalizeExistingPath, normalizeForComparison } from "./path-syntax";

const IGNORED_WATCH_DIRS = new Set([".git", "node_modules", ".worktrees", "dist"]);
const MAX_BATCHED_PATHS = 100;

interface ActiveWorkspaceWatch {
  canonicalRoot: string;
  watcher: fs.FSWatcher;
  pendingPaths: Set<string>;
  broadRescan: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

function normalizeWatchFilename(rawFilename: string | Buffer | null): string | "broad" | "ignore" {
  if (rawFilename === null || rawFilename === undefined) {
    return "broad";
  }
  const text = Buffer.isBuffer(rawFilename) ? rawFilename.toString("utf8") : rawFilename;
  const normalized = text
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .trim();

  if (!normalized) {
    return "broad";
  }
  if (/[\x00-\x1f]/.test(normalized) || normalized.endsWith(".tmp")) {
    return "ignore";
  }

  const segments = normalized.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === ".." || IGNORED_WATCH_DIRS.has(seg)) {
      return "ignore";
    }
  }

  return segments.join("/");
}

export class WorkspaceWatcherManager {
  private readonly watchers = new Map<string, ActiveWorkspaceWatch>();
  private readonly debounceMs: number;
  private disposed = false;

  constructor(
    private readonly onChange: (event: WorkspaceFsChangeEvent) => void,
    options?: { debounceMs?: number },
  ) {
    this.debounceMs = options?.debounceMs ?? 150;
  }

  watchWorkspace(workspaceId: string, workspaceRoot: string): boolean {
    if (this.disposed) {
      return false;
    }
    if (!workspaceRoot || workspaceRoot.startsWith("\\\\") || workspaceRoot.startsWith("//")) {
      return false;
    }

    let canonicalRoot: string;
    try {
      const ls = fs.lstatSync(workspaceRoot);
      if (ls.isSymbolicLink() || !ls.isDirectory()) {
        return false;
      }
      canonicalRoot = canonicalizeExistingPath(workspaceRoot);
    } catch {
      return false;
    }

    const existing = this.watchers.get(workspaceId);
    if (existing) {
      if (normalizeForComparison(existing.canonicalRoot) === normalizeForComparison(canonicalRoot)) {
        return true;
      }
      this.unwatchWorkspace(workspaceId);
    }

    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(canonicalRoot, { recursive: true }, (_eventType, rawFilename) => {
        this.recordFsEvent(workspaceId, rawFilename);
      });
    } catch {
      return false;
    }

    const entry: ActiveWorkspaceWatch = {
      canonicalRoot,
      watcher,
      pendingPaths: new Set<string>(),
      broadRescan: false,
      timer: null,
    };

    watcher.on("error", () => {
      this.unwatchWorkspace(workspaceId);
    });

    this.watchers.set(workspaceId, entry);
    return true;
  }

  private recordFsEvent(workspaceId: string, rawFilename: string | Buffer | null): void {
    if (this.disposed) {
      return;
    }
    const entry = this.watchers.get(workspaceId);
    if (!entry) {
      return;
    }

    const parsed = normalizeWatchFilename(rawFilename);
    if (parsed === "ignore") {
      return;
    }
    if (parsed === "broad") {
      entry.broadRescan = true;
    } else if (!entry.broadRescan) {
      entry.pendingPaths.add(parsed);
      if (entry.pendingPaths.size > MAX_BATCHED_PATHS) {
        entry.broadRescan = true;
        entry.pendingPaths.clear();
      }
    }

    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (this.disposed || this.watchers.get(workspaceId) !== entry) {
        return;
      }
      const changedRelativePaths = entry.broadRescan
        ? []
        : Array.from(entry.pendingPaths).sort();
      entry.pendingPaths.clear();
      entry.broadRescan = false;
      this.onChange({ workspaceId, changedRelativePaths });
    }, this.debounceMs);
  }

  unwatchWorkspace(workspaceId: string): void {
    const entry = this.watchers.get(workspaceId);
    if (!entry) {
      return;
    }
    this.watchers.delete(workspaceId);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    try {
      entry.watcher.close();
    } catch {
      // ignore already-closed watcher
    }
  }

  syncWorkspaces(workspaces: Iterable<WorkspaceDescriptor>): void {
    if (this.disposed) {
      return;
    }
    const activeIds = new Set<string>();
    for (const ws of workspaces) {
      activeIds.add(ws.workspaceId);
      this.watchWorkspace(ws.workspaceId, ws.workspaceRoot);
    }
    for (const existingId of Array.from(this.watchers.keys())) {
      if (!activeIds.has(existingId)) {
        this.unwatchWorkspace(existingId);
      }
    }
  }

  disposeAll(): void {
    this.disposed = true;
    for (const workspaceId of Array.from(this.watchers.keys())) {
      this.unwatchWorkspace(workspaceId);
    }
  }
}
