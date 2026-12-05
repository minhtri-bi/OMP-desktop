import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { OmpProcessConfig } from "../shared/contracts";
import type { JobObjectSupervisor } from "./win32-job";

export interface OmpSpawnSpec {
  cwd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export function buildOmpSpawnSpec(config: OmpProcessConfig): OmpSpawnSpec {
  const cwd =
    config.scope.kind === "project"
      ? config.scope.canonicalWorkspaceRoot
      : config.scope.standaloneCwd;
  if (config.scope.kind === "standalone") {
    // Place an empty .git sentinel inside standalone-cwd so OMP's ancestor AGENTS.md / repo-root
    // discovery halts at standalone-cwd and never walks up into %USERPROFILE%.
    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  }

  const args = [
    ...(config.ompArgsPrefix ?? []),
    "--mode",
    "rpc-ui",
    "--approval-mode",
    config.approvalMode,
  ];
  if (config.sessionDir) {
    fs.mkdirSync(config.sessionDir, { recursive: true });
    args.push("--session-dir", config.sessionDir);
    if (config.resumeSession !== false) {
      // OMP v19.1.1 creates a fresh session for `--session-dir` alone; pass `--continue`
      // so restored chats resume their latest persisted runtime session in the dedicated dir.
      args.push("--continue");
    }
  } else {
    args.push("--no-session");
  }
  if (config.modelOverride) {
    args.push("--model", config.modelOverride);
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (config.agentDirOverride) {
    env.PI_CODING_AGENT_DIR = config.agentDirOverride;
    delete env.OMP_PROFILE;
    delete env.PI_PROFILE;
  }

  return { cwd, args, env };
}

export function terminateChildProcessTree(child: ChildProcessWithoutNullStreams): void {
  try {
    child.stdin.end();
  } catch {
    // ignore already-closed stdin
  }
  if (process.platform === "win32" && typeof child.pid === "number") {
    try {
      // Run taskkill /T /F synchronously BEFORE child.kill so Windows can walk the full process tree
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 3_000,
      });
    } catch {
      // fall through to child.kill
    }
  }
  if (child.exitCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore already-exited child
    }
  }
}

export type SupervisedSpawnResult =
  | { ok: true; child: ChildProcessWithoutNullStreams; jobObject: JobObjectSupervisor | null }
  | { ok: false; error: unknown; emitStartupError: boolean; markDisposed: boolean };

export function spawnSupervisedOmpProcess(params: {
  config: OmpProcessConfig;
  requireJobObject: boolean;
  createJobObject: () => JobObjectSupervisor;
}): SupervisedSpawnResult {
  const { config, requireJobObject, createJobObject } = params;
  const { cwd, args, env } = buildOmpSpawnSpec(config);

  // Create and configure the Win32 Job Object AFTER filesystem/arg setup and BEFORE spawning
  // so setup errors never leak native handles and Job Object failures never spawn an unsupervised child.
  let preparedJob: JobObjectSupervisor | null = null;
  if (requireJobObject) {
    preparedJob = createJobObject();
    if (preparedJob.prepare) {
      const prep = preparedJob.prepare();
      if (!prep.ok) {
        preparedJob.terminateAndClose(1);
        return {
          ok: false,
          error: new Error(`Failed to prepare Windows Job Object for OMP: ${prep.reason}`),
          emitStartupError: true,
          markDisposed: false,
        };
      }
    }
  }

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(config.ompExecutablePath, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (spawnErr) {
    preparedJob?.terminateAndClose(1);
    return {
      ok: false,
      error: spawnErr,
      emitStartupError: false,
      markDisposed: false,
    };
  }

  let assignedJob: JobObjectSupervisor | null = null;
  // Assign immediately on the very next synchronous statement after spawn() to minimize
  // any window before Win32 Job Object supervision is active.
  if (preparedJob) {
    if (typeof child.pid === "number") {
      const assignRes = preparedJob.assignProcess(child.pid);
      if (assignRes.ok) {
        assignedJob = preparedJob;
      } else {
        preparedJob.terminateAndClose(1);
        if (!assignRes.processAlreadyExited && child.exitCode === null) {
          terminateChildProcessTree(child);
          return {
            ok: false,
            error: new Error(
              `Failed to assign OMP process (pid=${child.pid}) to Windows Job Object: ${assignRes.reason}`,
            ),
            emitStartupError: true,
            markDisposed: true,
          };
        }
      }
    } else {
      preparedJob.terminateAndClose(1);
    }
  }

  return { ok: true, child, jobObject: assignedJob };
}

export async function disposeOmpChildProcess(params: {
  child: ChildProcessWithoutNullStreams;
  isStreamingTurn: boolean;
  timeoutMs: number;
  releaseJobObject: (exitCode: number) => void;
}): Promise<void> {
  const { child, isStreamingTurn, timeoutMs, releaseJobObject } = params;

  const exitPromise = new Promise<void>((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    child.once("exit", () => resolve());
  });

  try {
    if (isStreamingTurn && child.exitCode === null && child.stdin.writable) {
      child.stdin.write(`${JSON.stringify({ id: "omp-shutdown-abort", type: "abort" })}\n`, "utf8");
    }
    child.stdin.end();
  } catch {
    // ignore already-closed stdin
  }

  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  await Promise.race([
    exitPromise,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        if (child.exitCode === null) {
          if (process.platform === "win32") {
            releaseJobObject(1);
            if (child.exitCode === null && child.pid) {
              spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
                windowsHide: true,
                timeout: 3_000,
              });
            }
          } else {
            child.kill("SIGKILL");
          }
        }
        resolve();
      }, timeoutMs);
    }),
  ]);

  if (timer) {
    clearTimeout(timer);
  }

  if (timedOut && child.exitCode === null) {
    await Promise.race([
      exitPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 500)),
    ]);
  }

  // Sweep any lingering grandchild tool processes inside the Job Object and close the kernel handle once.
  releaseJobObject(0);
}
