# Contract: Workspace Search, Watcher, Editor & Git Diff (`workspace-editor-and-diff`)

- **Status**: Accepted v1.0 (frozen for Stage 3 Slices 3A, 3B, and 3C)
- **Decision basis**: [`docs/decisions/workspace-ux.md`](../decisions/workspace-ux.md), [`docs/contracts/file-reference-and-preview.md`](file-reference-and-preview.md), and [`docs/roadmap.md`](../roadmap.md)

## 1. Core Security & Isolation Invariants

1. **Main-process canonical containment**: Every file search, directory listing, filesystem watch, editor save, and Git query MUST validate workspace ownership and canonical realpath containment in the Main process (`src/main/path-resolver.ts` / `src/main/path-safe-walk.ts`). Renderer inputs are untrusted.
2. **Zero symlink/junction escape**: Directory walks and watchers MUST reject UNC/device roots, symlinked workspace roots, symlinked subdirectories, and file symlinks whose targets resolve outside `canonicalRoot` without triggering Windows SMB/NTLM traffic.
3. **Standalone chat isolation**: Standalone chats (`kind: "standalone"`) have no project workspace root. Quick File Search without an open project workspace, filesystem watching, editor saves into arbitrary directories, and Git status/diff rails are disabled for standalone chats.
4. **Zero untrusted HTML sinks**: Filenames, search results, external modification notices, source code, and Git diff hunks MUST be rendered declaratively (`document.createElement` + `.textContent`), never via non-empty `.innerHTML`, `.insertAdjacentHTML`, or `DOMParser` (`ARCH-02`).
5. **Windows `WebContentsView` airspace**: Shell overlays (Quick File Search modal, cross-project scoped folder popover, breadcrumb sibling popover) MUST hide active isolated `WebContentsView` instances while visible and restore the active isolated tab cleanly on close.
6. **Zero implicit upload (`ACC-08`)**: Searching, watching, opening, saving, or diffing local files MUST NEVER implicitly attach files or send prompts to the OMP runtime.

---

## 2. Slice 3A — Quick File Search (`Ctrl+P`), File Watcher & Cross-Project Folder Links

### Shared Types (`src/shared/contracts.ts`)

```ts
export interface WorkspaceSearchEntry {
  name: string;
  relativePath: string;
  isDirectory: boolean;
}

export interface WorkspaceSearchResult {
  workspaceId: string;
  workspaceDisplayName: string;
  entries: WorkspaceSearchEntry[];
  truncated: boolean;
}

export interface WorkspaceFsChangeEvent {
  workspaceId: string;
  /** Normalized workspace-relative POSIX paths; empty array signals a broad rescan. */
  changedRelativePaths: string[];
}
```

`SourceFileContent` includes `mtimeMs?: number` populated from `fs.statSync(safePath).mtimeMs` on read so open source tabs know their loaded disk revision.

### IPC Channels (`DesktopBridgeApi` ↔ `src/preload/preload.ts` ↔ `src/main/`)

- `searchWorkspaceFiles(workspaceId: string, query: string, limit?: number): Promise<WorkspaceSearchResult | null>`
  - Channel: `omp-desktop:search-workspace-files`
  - Main resolves `workspaceId` strictly against registered workspaces or project chat bindings (never arbitrary renderer paths), excludes noisy directories (`.git`, `node_modules`, `.worktrees`, `dist`, `out`, `.next`, `.turbo`, `target`, `__pycache__`), excludes escaping symlinks/junctions, bounds traversal (`<= 10,000` entries) and result count (`1..200`, default `50`), and ranks matches deterministically (exact basename > prefix > basename substring > path substring > fuzzy subsequence).
- `onWorkspaceFsChanged(listener: (event: WorkspaceFsChangeEvent) => void): () => void`
  - Channel: `omp-desktop:workspace-fs-changed`
  - Main watches registered project workspaces with debounced events (`150ms`), ignores `.git`/`node_modules`/`.worktrees`/`dist`/`*.tmp`, catches OS watch errors without crashing, and closes all `fs.FSWatcher` handles in `app.on("before-quit")` so Windows directories are never locked on shutdown.
  - Renderer refreshes the active File Explorer race-safely (monotonic render sequence + `DocumentFragment`) and flags matching open `source` tabs as externally modified (both direct file events and separator-bounded ancestor directory renames) with a non-destructive `Changed on disk` indicator and `Reload` button.
- `onQuickSearchRequested(listener: () => void): () => void`
  - Channel: `omp-desktop:open-quick-search`
  - Main intercepts `Ctrl/Cmd+P` via `before-input-event` on preload-free `WebContentsView` instances, focuses the shell `BrowserWindow`, and emits `omp-desktop:open-quick-search` so Quick File Search opens even when an isolated HTML preview or browser tab holds keyboard focus.

### Cross-Project Folder-Link Resolution

- When `resolveMessageFileLink` returns `viewerKind: "folder-explorer"` for a project chat:
  - **Same workspace (`owningBinding.workspaceId === activeWorkspaceId`)**: expand every ancestor folder segment in the left File Explorer and highlight/scroll to the revealed folder.
  - **Different workspace (`owningBinding.workspaceId !== activeWorkspaceId`)**: preserve the currently visible sidebar workspace and open a **scoped folder popover** showing `WorkspaceName / relativeDir`, bounded to `owningBinding.workspaceRoot`, with clickable files opening under `owningBinding` and an explicit **"Switch Explorer to `<WorkspaceName>`"** button.

---

## 3. Slice 3B — Validated Workspace-Contained Code Editor (Frozen for 3B)

- **Write containment (`ACC-09`)**: `writeSourceFile(canonicalPath, owningBinding, content, expectedMtimeMs?)` MUST authorize the target through `authorizeCanonicalReadPath` (rejecting standalone arbitrary paths, symlink/junction escapes, UNC, ADS, and reserved DOS names).
- **Atomic writes**: Write to a sibling temporary file inside the target directory, flush, and atomically rename into place so partial writes never corrupt workspace files.
- **External modification conflict detection**: Compare current disk `mtimeMs` against `expectedMtimeMs` before overwriting. If OMP or an external process modified the file since load, refuse silent overwrite (`CONFLICT`) and present a non-destructive conflict banner (`Reload from Disk` / `Overwrite Disk`).
- **Tab deduplication**: Preserves `ACC-02` case-insensitive `PreviewTabKey` deduplication and dirty-state indicator in the shared tab strip.

---

## 4. Slice 3C — Read-Only Git Changed-Files Rail & Inline Diff (Frozen for 3C)

- **Workspace scoping (`ACC-10`)**: Git status and diff queries (`getWorkspaceGitStatus(workspaceId)`, `getWorkspaceGitDiff(workspaceId, relativePath)`) execute exclusively against the owning workspace's canonical root using `child_process.execFile("git", [...], { cwd: canonicalRoot, windowsHide: true })` with `--` argument separators and zero shell interpolation.
- **Standalone isolation**: Standalone chats expose zero Git repository state.
- **Bounded output**: Cap diff payload bytes cleanly and render inline hunks declaratively with zero `.innerHTML`.
