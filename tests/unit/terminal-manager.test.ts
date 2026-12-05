import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MainAppStore } from "../../src/main/app-store";
import {
  MAX_TERMINAL_INPUT_BYTES,
  MAX_TERMINAL_SESSIONS,
  TerminalSessionManager,
} from "../../src/main/terminal-manager";
import type { JobObjectSupervisor } from "../../src/main/win32-job";
import type { TerminalExitEvent, TerminalOutputEvent } from "../../src/shared/contracts";
import { parseAnsiText } from "../../src/shared/terminal-ansi";

const tempDirs: string[] = [];
const activeManagers: TerminalSessionManager[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 6000, intervalMs = 50): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return predicate();
}

async function removeDirWithRetry(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    if (!fs.existsSync(dir)) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt === 24 || (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY")) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeManagers.length > 0) {
    activeManagers.pop()?.disposeAll();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await removeDirWithRetry(dir);
    }
  }
});

describe("TerminalSessionManager (ACC-11)", () => {
  it("runs commands inside canonical workspace root and kills grandchild processes via Win32 Job Object on disposeAll", async () => {
    const base = createTempDir("omp-term-test-");
    const wsRoot = path.join(base, "proj-alpha");
    const userData = path.join(base, "user-data");
    fs.mkdirSync(wsRoot, { recursive: true });
    fs.mkdirSync(userData, { recursive: true });

    const store = new MainAppStore();
    store.initStore(userData);
    const ws = store.addWorkspace(wsRoot);

    const outputs: TerminalOutputEvent[] = [];
    const exits: TerminalExitEvent[] = [];
    const manager = new TerminalSessionManager({
      store,
      onOutput: (ev) => outputs.push(ev),
      onExit: (ev) => exits.push(ev),
    });
    activeManagers.push(manager);

    const created = manager.createSession(ws.workspaceId, 100, 30);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const shellPid = manager.getActiveSessionPid(created.sessionId);
    expect(shellPid).toBeGreaterThan(0);

    // Verify CWD & spawn a persistent grandchild Node process
    const pidFile = path.join(base, "grandchild.pid");
    if (process.platform === "win32") {
      const nodeExe = process.execPath.replace(/'/g, "''");
      const escapedPidFile = pidFile.replace(/'/g, "''");
      const cmd =
        `Write-Output ('TERM_CWD=' + (Get-Location).Path); ` +
        `$p = Start-Process -FilePath '${nodeExe}' -ArgumentList '-e','setInterval(() => {}, 1000)' -PassThru -WindowStyle Hidden; ` +
        `Set-Content -Path '${escapedPidFile}' -Value $p.Id; ` +
        `Write-Output ('GRANDCHILD_PID=' + $p.Id)\r\n`;
      expect(manager.writeInput(created.sessionId, cmd).ok).toBe(true);
    } else {
      const cmd = `echo "TERM_CWD=$(pwd)"; "${process.execPath}" -e "setInterval(() => {}, 1000)" & echo $! > "${pidFile}"; echo "GRANDCHILD_PID=$(cat "${pidFile}")"\n`;
      expect(manager.writeInput(created.sessionId, cmd).ok).toBe(true);
    }

    const gotGrandchild = await waitFor(
      () => outputs.map((o) => o.data).join("").includes("GRANDCHILD_PID=") && fs.existsSync(pidFile),
      8000,
    );
    expect(gotGrandchild).toBe(true);

    const combinedOut = outputs.map((o) => o.data).join("");
    expect(combinedOut.toLowerCase()).toContain("proj-alpha");

    const grandchildPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    expect(isPidAlive(grandchildPid)).toBe(true);

    // ACC-11: disposeAll terminates the Win32 Job Object so BOTH shell and grandchild die immediately
    manager.disposeAll();
    expect(manager.getActiveSessionCount()).toBe(0);

    const bothDead = await waitFor(
      () => !isPidAlive(grandchildPid) && (!shellPid || !isPidAlive(shellPid)),
      4000,
    );
    expect(bothDead).toBe(true);
    expect(exits.length).toBe(0); // disposeAll suppresses spurious renderer exit events during app quit
  });

  it("fails closed and terminates child when Win32 Job Object assignment fails", () => {
    if (process.platform !== "win32") return;

    const base = createTempDir("omp-term-failclosed-");
    const wsRoot = path.join(base, "proj");
    const userData = path.join(base, "user-data");
    fs.mkdirSync(wsRoot, { recursive: true });
    fs.mkdirSync(userData, { recursive: true });

    const store = new MainAppStore();
    store.initStore(userData);
    const ws = store.addWorkspace(wsRoot);

    let terminated = false;
    const failingJob: JobObjectSupervisor = {
      isAssigned: () => false,
      prepare: () => ({ ok: true }),
      assignProcess: () => ({
        ok: false,
        reason: "Injected AssignProcessToJobObject failure",
        processAlreadyExited: false,
      }),
      terminateAndClose: () => {
        terminated = true;
      },
    };

    const manager = new TerminalSessionManager({
      store,
      onOutput: () => {},
      onExit: () => {},
      createJobSupervisor: () => failingJob,
    });
    activeManagers.push(manager);

    const res = manager.createSession(ws.workspaceId);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("JOB_SUPERVISION_FAILED");
    }
    expect(terminated).toBe(true);
    expect(manager.getActiveSessionCount()).toBe(0);
  });

  it("rejects empty/unregistered workspaceIds without touching fs, enforces session cap, and bounds writes", () => {
    const base = createTempDir("omp-term-bounds-");
    const wsRoot = path.join(base, "proj");
    const userData = path.join(base, "user-data");
    fs.mkdirSync(wsRoot, { recursive: true });
    fs.mkdirSync(userData, { recursive: true });

    const store = new MainAppStore();
    store.initStore(userData);
    const ws = store.addWorkspace(wsRoot);

    const manager = new TerminalSessionManager({
      store,
      onOutput: () => {},
      onExit: () => {},
      shellOverride: {
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        label: "node-stub",
      },
    });
    activeManagers.push(manager);

    const lstatSpy = vi.spyOn(fs, "lstatSync");
    const emptyRes = manager.createSession("");
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.code).toBe("STANDALONE_DISABLED");

    const unknownRes = manager.createSession("ws-unknown");
    expect(unknownRes.ok).toBe(false);
    if (!unknownRes.ok) expect(unknownRes.code).toBe("OUT_OF_WORKSPACE");
    expect(lstatSpy).not.toHaveBeenCalled();
    lstatSpy.mockRestore();

    // Fill up to MAX_TERMINAL_SESSIONS and verify cap
    let firstId = "";
    for (let i = 0; i < MAX_TERMINAL_SESSIONS; i += 1) {
      const created = manager.createSession(ws.workspaceId);
      expect(created.ok).toBe(true);
      if (created.ok && !firstId) firstId = created.sessionId;
    }
    const overCap = manager.createSession(ws.workspaceId);
    expect(overCap.ok).toBe(false);
    if (!overCap.ok) expect(overCap.code).toBe("SESSION_LIMIT_REACHED");

    // Oversized input rejected
    const bigWrite = manager.writeInput(firstId, "a".repeat(MAX_TERMINAL_INPUT_BYTES + 1));
    expect(bigWrite.ok).toBe(false);

    // Resize clamps cleanly
    expect(manager.resize(firstId, 120, 40).ok).toBe(true);
    expect(manager.resize("missing", 120, 40).ok).toBe(false);
  });

  it("parses ANSI SGR colors cleanly while stripping OSC/CSI and keeping HTML literal", () => {
    const raw = "\x1b]0;Window Title\x07\x1b[1;32mPASS\x1b[0m \x1b[2K<script>alert(1)</script>";
    const segments = parseAnsiText(raw);
    expect(segments).toEqual([
      { text: "PASS", fgClass: "term-fg-green", bold: true, dim: undefined },
      { text: " ", fgClass: undefined, bold: undefined, dim: undefined },
      { text: "<script>alert(1)</script>", fgClass: undefined, bold: undefined, dim: undefined },
    ]);
  });
});
