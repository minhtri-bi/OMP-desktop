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

- **IPC Channel (`DesktopBridgeApi` ↔ `src/preload/preload.ts` ↔ `src/main/`)**:
  - `writeSourceFile(request: WriteSourceFileRequest): Promise<WriteSourceFileResult>`
  - Channel: `omp-desktop:write-source`
  - `SourceFileContent` includes `contentHash?: string` (SHA-256 hex for non-truncated reads) alongside `mtimeMs?: number` so save conflict checks detect same-millisecond external edits deterministically.
- **Write containment & read-only rules (`ACC-09`)**:
  - Standalone chat attachments (`kind: "standalone"`) and truncated files (`> 2 MB`) are strictly read-only in the editor; Main rejects standalone writes before touching disk with `STANDALONE_READ_ONLY` and rejects payloads `> 2 MB` with `FILE_TOO_LARGE`.
  - For project workspaces, Main validates `owningBinding.workspaceId` and exact case-sensitive `owningBinding.workspaceRoot` purely in memory against `MainAppStore` before any filesystem call, reconstructs a trusted binding from the store, and authorizes the target via `authorizeCanonicalReadPath` + `safeWalkWithinCanonicalRoot` (rejecting symlink/junction escapes, symlinked roots, directories, UNC, ADS, and reserved DOS names).
- **Atomic writes**: Write UTF-8 bytes to a sibling `.omp-save-*.tmp` file (`O_CREAT | O_EXCL`, ignored by `WorkspaceWatcherManager`), flush via `fs.fsyncSync`, re-verify the target path is still a non-symlink regular file inside `canonicalRoot`, and atomically rename into place (always unlinking the temp file on failure).
- **External modification conflict detection**: Compare current disk `contentHash` and `mtimeMs` against `expectedContentHash` / `expectedMtimeMs` before overwriting. If OMP or an external process modified the file since load (and `forceOverwrite` is not set), refuse silent overwrite (`CONFLICT`) and present a non-destructive conflict banner (`Reload from Disk` / `Overwrite Disk`). Self-saves verify disk hash/mtime before displaying `"Changed on disk"` to avoid false-positive watcher banners.
- **Tab deduplication & state preservation**: Preserves `ACC-02` case-insensitive `PreviewTabKey` deduplication, per-tab CodeMirror 6 undo history and unsaved buffer across tab switches, line-anchor highlighting (`.source-line.highlighted`), and dirty-state indicators in the shared tab strip.

---

## 4. Slice 3C — Read-Only Git Changed-Files Rail & Inline Diff (Frozen for 3C)

- **IPC Channels (`DesktopBridgeApi` ↔ `src/preload/preload.ts` ↔ `src/main/ipc/git-ipc.ts`)**:
  - `getWorkspaceGitStatus(workspaceId: string): Promise<WorkspaceGitStatus | null>` — Channel: `omp-desktop:get-workspace-git-status`
  - `getWorkspaceGitDiff(workspaceId: string, relativePath: string): Promise<WorkspaceGitDiff | null>` — Channel: `omp-desktop:get-workspace-git-diff`
- **Workspace & repo-root containment (`ACC-10`)**:
  - Main resolves `workspaceId` strictly against `MainAppStore` (never accepting arbitrary renderer paths), verifies the workspace root is a non-symlink canonical directory, and runs Git solely via `child_process.execFile("git", [...], { cwd: canonicalRoot, windowsHide: true })` with `--` pathspec separators, `-c core.quotepath=false -c core.fsmonitor=false`, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, and `GIT_CEILING_DIRECTORIES=path.dirname(canonicalRoot)`.
  - Main verifies `git rev-parse --show-toplevel` matches `canonicalRoot` exactly so non-Git folders nested inside a parent repository return `isGitRepo: false` with zero parent-repo leakage.
  - Status uses NUL-delimited `git status --porcelain=v1 -z --untracked-files=all` (bounded to `500` entries). Diff validates `relativePath` syntax + `safeWalkWithinCanonicalRoot` containment before inspecting tracked (`HEAD` / unborn `--cached`) or untracked files.
- **Owning-chat scoping & standalone isolation (`ACC-10`)**:
  - The Git Changed-Files Review Rail ALWAYS tracks the active chat's `owningBinding.workspaceId` (not the left sidebar's Explorer workspace switch). Standalone chats (`kind: "standalone"`) expose zero Git repository state and never invoke Git IPC.
- **Bounded output & composer-only comments (`ACC-08`, `ARCH-02`)**:
  - Diff payloads are capped at `512 KiB` (`truncated: true`), parsed into structured hunks, and rendered declaratively with `document.createElement` + `.textContent` (zero `.innerHTML`).
  - Clicking a hunk or file review-comment action inserts a targeted reference into the chat composer draft and focuses it without auto-sending a prompt to OMP.
