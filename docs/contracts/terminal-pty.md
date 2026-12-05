# Contract: Integrated Project Terminal (`terminal-pty`)

- **Status**: Accepted v1.0 (frozen for Stage 3 / Slice 3D)
- **Decision basis**: [`docs/decisions/omp-runtime.md`](../decisions/omp-runtime.md), [`docs/decisions/workspace-ux.md`](../decisions/workspace-ux.md), and [`docs/roadmap.md`](../roadmap.md)

## 1. Core Security & Lifecycle Invariants

1. **Project-workspace CWD containment**: Terminal sessions MUST ONLY start for a registered project workspace resolved strictly in memory via `MainAppStore` (`workspaceId` lookup, never an arbitrary renderer path) and verified on disk as a non-symlink canonical directory (`canonicalizeExistingPath`). Standalone chats (`kind: "standalone"`) have no project workspace and MUST NOT launch terminal sessions (`STANDALONE_DISABLED`).
2. **Mandatory fail-closed Win32 Job Object supervision (`ACC-11`)**: On Windows, `TerminalSessionManager` MUST prepare a `Win32JobObject` (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, [`src/main/win32-job.ts`](../../src/main/win32-job.ts)) BEFORE spawning the shell and assign the spawned PID immediately after `spawn`. If Job Object preparation or assignment fails on a live process, Main MUST immediately terminate the child and return `JOB_SUPERVISION_FAILED` — never leaving an unsupervised terminal process running.
3. **Zero orphaned processes on exit (`ACC-11`)**: Closing a terminal tab calls `killTerminalSession(sessionId)`, and `app.on("before-quit")` calls `terminalManager.disposeAll()`, terminating every active `Win32JobObject` so both the shell host and any spawned grandchild processes exit cleanly with zero Windows orphans.
4. **Zero-native-addon backend seam**: To avoid native C++ ABI rebuild fragility across Electron upgrades (e.g. Electron 45 + `node-pty`), Slice 3D ships the `Win32JobObject`-supervised interactive shell backend (`powershell.exe -NoLogo -NoProfile -Command -` on Windows; `/bin/sh` on POSIX) behind the `TerminalSessionManager` contract while exposing `resizeTerminal(sessionId, cols, rows)` so a full ConPTY backend can drop in without breaking IPC or UI contracts.
5. **Resource bounds & declarative rendering (`ARCH-02`, `ACC-08`)**:
   - Cap concurrent terminal sessions (`MAX_TERMINAL_SESSIONS = 8`), single stdin writes (`MAX_TERMINAL_INPUT_BYTES = 64 KiB`), and renderer scrollback (`MAX_SCROLLBACK_LINES = 2000`).
   - Parse ANSI SGR color sequences into declarative `<span>` nodes using `.textContent` only (`src/shared/terminal-ansi.ts`), stripping non-SGR CSI/OSC sequences; zero `.innerHTML`.
   - Terminal sessions are strictly local developer tools and never send prompts or output to OMP (`ACC-08`).

---

## 2. Shared Types (`src/shared/contracts.ts`)

```ts
export type TerminalCreateErrorCode =
  | "OUT_OF_WORKSPACE"
  | "STANDALONE_DISABLED"
  | "SESSION_LIMIT_REACHED"
  | "JOB_SUPERVISION_FAILED"
  | "SPAWN_FAILED";

export type TerminalCreateResult =
  | {
      ok: true;
      sessionId: string;
      workspaceId: string;
      workspaceDisplayName: string;
      canonicalCwd: string;
      shellLabel: string;
    }
  | {
      ok: false;
      code: TerminalCreateErrorCode;
      message: string;
    };

export interface TerminalOutputEvent {
  sessionId: string;
  stream: "stdout" | "stderr";
  data: string;
}

export interface TerminalExitEvent {
  sessionId: string;
  exitCode: number | null;
  signal: string | null;
}
```

---

## 3. IPC Channels (`DesktopBridgeApi` ↔ `src/preload/preload.ts` ↔ `src/main/ipc/terminal-ipc.ts`)

- `createTerminalSession(workspaceId: string, cols?: number, rows?: number): Promise<TerminalCreateResult>`
  - Channel: `omp-desktop:terminal-create`
- `writeTerminalInput(sessionId: string, data: string): Promise<{ ok: boolean; error?: string }>`
  - Channel: `omp-desktop:terminal-write`
- `resizeTerminal(sessionId: string, cols: number, rows: number): Promise<{ ok: boolean }>`
  - Channel: `omp-desktop:terminal-resize`
- `killTerminalSession(sessionId: string): Promise<void>`
  - Channel: `omp-desktop:terminal-kill`
- `onTerminalOutput(listener: (event: TerminalOutputEvent) => void): () => void`
  - Channel: `omp-desktop:terminal-output`
- `onTerminalExit(listener: (event: TerminalExitEvent) => void): () => void`
  - Channel: `omp-desktop:terminal-exit`
