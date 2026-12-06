import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import type {
  TerminalCreateResult,
  TerminalExitEvent,
  TerminalOutputEvent,
  WorkspaceDescriptor,
} from "../shared/contracts";
import type { MainAppStore } from "./app-store";
import { canonicalizeExistingPath, normalizePathSlashes } from "./path-resolver";
import { type JobObjectSupervisor, Win32JobObject } from "./win32-job";

export const MAX_TERMINAL_SESSIONS = 8;
export const MAX_TERMINAL_INPUT_BYTES = 64 * 1024;

interface ActiveTerminalSession {
  sessionId: string;
  workspaceId: string;
  canonicalCwd: string;
  child: ChildProcessWithoutNullStreams;
  job: JobObjectSupervisor | null;
  cols: number;
  rows: number;
  closed: boolean;
}

export interface TerminalManagerOptions {
  store: MainAppStore;
  onOutput: (event: TerminalOutputEvent) => void;
  onExit: (event: TerminalExitEvent) => void;
  createJobSupervisor?: () => JobObjectSupervisor;
  shellOverride?: { command: string; args: string[]; label: string };
}

function findAuthorizedWorkspace(
  store: MainAppStore,
  workspaceId: string,
): WorkspaceDescriptor | null {
  if (!workspaceId || typeof workspaceId !== "string") {
    return null;
  }
  const registered = store.workspaces.get(workspaceId);
  if (registered) {
    return registered;
  }
  for (const chat of store.chats.values()) {
    if (chat.owningBinding.kind === "project" && chat.owningBinding.workspaceId === workspaceId) {
      return {
        workspaceId: chat.owningBinding.workspaceId,
        workspaceRoot: chat.owningBinding.workspaceRoot,
        displayName: chat.owningBinding.workspaceDisplayName,
      };
    }
  }
  return null;
}

function verifyWorkspaceCanonicalRoot(workspaceRoot: string): string | null {
  if (
    !workspaceRoot ||
    /[\x00-\x1f]/.test(workspaceRoot) ||
    workspaceRoot.startsWith("\\\\") ||
    workspaceRoot.startsWith("//")
  ) {
    return null;
  }
  try {
    const ls = fs.lstatSync(workspaceRoot);
    if (ls.isSymbolicLink() || !ls.isDirectory()) {
      return null;
    }
    const canonical = canonicalizeExistingPath(workspaceRoot);
    return normalizePathSlashes(canonical) === normalizePathSlashes(workspaceRoot) ? canonical : null;
  } catch {
    return null;
  }
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

function defaultShellSpec(): { command: string; args: string[]; label: string } {
  if (process.platform === "win32") {
    return {
      command: "powershell.exe",
      args: ["-NoLogo", "-NoProfile", "-Command", "-"],
      label: "PowerShell",
    };
  }
  return {
    command: "/bin/sh",
    args: [],
    label: "sh",
  };
}

export class TerminalSessionManager {
  private readonly sessions = new Map<string, ActiveTerminalSession>();
  private disposed = false;

  constructor(private readonly options: TerminalManagerOptions) {}

  getActiveSessionCount(): number {
    return this.sessions.size;
  }

  getActiveSessionPid(sessionId: string): number | null {
    return this.sessions.get(sessionId)?.child.pid ?? null;
  }

  createSession(workspaceId: string, cols = 100, rows = 30): TerminalCreateResult {
    if (this.disposed) {
      return { ok: false, code: "SPAWN_FAILED", message: "Terminal manager is shutting down." };
    }
    if (!workspaceId || typeof workspaceId !== "string") {
      return {
        ok: false,
        code: "STANDALONE_DISABLED",
        message: "Integrated terminal requires an open project workspace.",
      };
    }

    // Pure in-memory lookup before touching the filesystem
    const ws = findAuthorizedWorkspace(this.options.store, workspaceId);
    if (!ws) {
      return {
        ok: false,
        code: "OUT_OF_WORKSPACE",
        message: "Workspace is not registered or authorized for terminal execution.",
      };
    }

    if (this.sessions.size >= MAX_TERMINAL_SESSIONS) {
      return {
        ok: false,
        code: "SESSION_LIMIT_REACHED",
        message: `Maximum concurrent terminal sessions (${MAX_TERMINAL_SESSIONS}) reached.`,
      };
    }

    const canonicalCwd = verifyWorkspaceCanonicalRoot(ws.workspaceRoot);
    if (!canonicalCwd) {
      return {
        ok: false,
        code: "OUT_OF_WORKSPACE",
        message: "Workspace root is unavailable or was replaced with a symlink.",
      };
    }

    const clampedCols = clampInt(cols, 20, 400, 100);
    const clampedRows = clampInt(rows, 5, 200, 30);

    let job: JobObjectSupervisor | null = null;
    if (process.platform === "win32") {
      job = this.options.createJobSupervisor
        ? this.options.createJobSupervisor()
        : new Win32JobObject();
      if (job.prepare) {
        const prepared = job.prepare();
        if (!prepared.ok) {
          return {
            ok: false,
            code: "JOB_SUPERVISION_FAILED",
            message: `Failed to initialize Win32 Job Object supervision: ${prepared.reason}`,
          };
        }
      }
    }

    const shell = this.options.shellOverride ?? defaultShellSpec();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(shell.command, shell.args, {
        cwd: canonicalCwd,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          TERM: "xterm-256color",
          COLUMNS: String(clampedCols),
          LINES: String(clampedRows),
          OMP_DESKTOP_TERMINAL: "1",
        },
      });
    } catch (err) {
      job?.terminateAndClose(1);
      return {
        ok: false,
        code: "SPAWN_FAILED",
        message: `Failed to spawn terminal shell: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (process.platform === "win32" && job) {
      if (!child.pid) {
        try {
          child.kill();
        } catch {
          // ignore
        }
        job.terminateAndClose(1);
        return {
          ok: false,
          code: "JOB_SUPERVISION_FAILED",
          message: "Spawned terminal process had no PID for Win32 Job Object supervision.",
        };
      }
      const assigned = job.assignProcess(child.pid);
      if (!assigned.ok && !assigned.processAlreadyExited) {
        try {
          child.kill();
        } catch {
          // ignore
        }
        job.terminateAndClose(1);
        return {
          ok: false,
          code: "JOB_SUPERVISION_FAILED",
          message: `Failed to assign terminal shell to Win32 Job Object: ${assigned.reason}`,
        };
      }
    }

    const sessionId = `term-${crypto.randomBytes(6).toString("hex")}`;
    const session: ActiveTerminalSession = {
      sessionId,
      workspaceId: ws.workspaceId,
      canonicalCwd,
      child,
      job,
      cols: clampedCols,
      rows: clampedRows,
      closed: false,
    };
    this.sessions.set(sessionId, session);

    child.stdout.on("data", (chunk: Buffer) => {
      if (!session.closed && !this.disposed) {
        this.options.onOutput({
          sessionId,
          stream: "stdout",
          data: chunk.toString("utf8"),
        });
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (!session.closed && !this.disposed) {
        this.options.onOutput({
          sessionId,
          stream: "stderr",
          data: chunk.toString("utf8"),
        });
      }
    });

    child.on("error", (err) => {
      if (!session.closed && !this.disposed) {
        this.options.onOutput({
          sessionId,
          stream: "stderr",
          data: `Terminal process error: ${err.message}\n`,
        });
      }
    });

    child.on("close", (exitCode, signal) => {
      const wasOpen = !session.closed;
      session.closed = true;
      this.sessions.delete(sessionId);
      session.job?.terminateAndClose(exitCode ?? 0);
      if (wasOpen && !this.disposed) {
        this.options.onExit({
          sessionId,
          exitCode: exitCode ?? null,
          signal: signal ? String(signal) : null,
        });
      }
    });

    return {
      ok: true,
      sessionId,
      workspaceId: ws.workspaceId,
      workspaceDisplayName: ws.displayName,
      canonicalCwd,
      shellLabel: shell.label,
    };
  }

  writeInput(sessionId: string, data: string): { ok: boolean; error?: string } {
    if (typeof sessionId !== "string" || typeof data !== "string") {
      return { ok: false, error: "Invalid terminal input payload." };
    }
    if (Buffer.byteLength(data, "utf8") > MAX_TERMINAL_INPUT_BYTES) {
      return {
        ok: false,
        error: `Input exceeds maximum write size (${MAX_TERMINAL_INPUT_BYTES} bytes).`,
      };
    }
    const session = this.sessions.get(sessionId);
    if (!session || session.closed || !session.child.stdin.writable) {
      return { ok: false, error: "Terminal session is not running." };
    }
    try {
      session.child.stdin.write(data, "utf8");
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: `Failed to write terminal input: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  resize(sessionId: string, cols: number, rows: number): { ok: boolean } {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) {
      return { ok: false };
    }
    session.cols = clampInt(cols, 20, 400, session.cols);
    session.rows = clampInt(rows, 5, 200, session.rows);
    return { ok: true };
  }

  killSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    session.closed = true;
    this.sessions.delete(sessionId);
    try {
      session.child.stdin.end();
    } catch {
      // ignore
    }
    if (session.job) {
      session.job.terminateAndClose(1);
    }
    try {
      session.child.kill();
    } catch {
      // ignore already exited
    }
    if (!this.disposed) {
      this.options.onExit({ sessionId, exitCode: 1, signal: "SIGTERM" });
    }
  }

  disposeWorkspaceSessions(workspaceId: string): void {
    if (!workspaceId || typeof workspaceId !== "string") {
      return;
    }
    for (const [sessionId, session] of Array.from(this.sessions.entries())) {
      if (session.workspaceId === workspaceId) {
        this.killSession(sessionId);
      }
    }
  }

  disposeAll(): void {
    this.disposed = true;
    for (const sessionId of Array.from(this.sessions.keys())) {
      this.killSession(sessionId);
    }
  }
}
