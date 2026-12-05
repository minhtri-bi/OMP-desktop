import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAbsolutePathCrossPlatform } from "./path-resolver";

const MAX_LGBT_CMD_BYTES = 32 * 1024;
const BATCH_SET_QUOTED_RE = /^\s*set\s+"(LGBT_OMP|LGBT_RUNTIME_CONFIG|WORKBENCH)=([^"\r\n]+)"\s*$/i;
const FORBIDDEN_PATH_CHARS_RE = /[\x00-\x1f|&<>^!%]/;

export type ParsedLgbtLauncherResult =
  | {
      ok: true;
      launcherPath: string;
      ompExecutablePath: string;
      argsPrefix: string[];
      workbenchDir: string;
      runtimeConfigPath: string;
      workbenchConfigPath: string | null;
      workbenchExtensionPath: string | null;
    }
  | {
      ok: false;
      launcherPath: string;
      error: string;
    };

function validateLocalPathSyntax(candidate: string, label: string): string | null {
  if (!candidate || FORBIDDEN_PATH_CHARS_RE.test(candidate)) {
    return `${label} contains forbidden characters or unresolved batch variables.`;
  }
  if (candidate.startsWith("\\\\") || candidate.startsWith("//")) {
    return `${label} cannot use UNC or device paths.`;
  }
  if (!isAbsolutePathCrossPlatform(candidate)) {
    return `${label} must be an absolute local path.`;
  }
  return null;
}

function resolveVerifiedFile(
  candidate: string,
  label: string,
  allowedExtensions?: RegExp,
): { ok: true; realPath: string } | { ok: false; error: string } {
  const syntaxErr = validateLocalPathSyntax(candidate, label);
  if (syntaxErr) {
    return { ok: false, error: syntaxErr };
  }
  let realPath: string;
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) {
      return { ok: false, error: `${label} is not a regular file.` };
    }
    realPath = fs.realpathSync.native(candidate);
  } catch {
    return { ok: false, error: `${label} does not exist on disk.` };
  }
  const realErr = validateLocalPathSyntax(realPath, label);
  if (realErr) {
    return { ok: false, error: realErr };
  }
  if (allowedExtensions && !allowedExtensions.test(realPath)) {
    return { ok: false, error: `${label} does not have an expected file extension.` };
  }
  return { ok: true, realPath };
}

function resolveVerifiedDirectory(
  candidate: string,
  label: string,
): { ok: true; realPath: string } | { ok: false; error: string } {
  const syntaxErr = validateLocalPathSyntax(candidate, label);
  if (syntaxErr) {
    return { ok: false, error: syntaxErr };
  }
  let realPath: string;
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isDirectory()) {
      return { ok: false, error: `${label} is not a directory.` };
    }
    realPath = fs.realpathSync.native(candidate);
  } catch {
    return { ok: false, error: `${label} directory does not exist on disk.` };
  }
  const realErr = validateLocalPathSyntax(realPath, label);
  if (realErr) {
    return { ok: false, error: realErr };
  }
  return { ok: true, realPath };
}

function expandBatchVar(value: string, varRegex: RegExp, replacement: string): string {
  return value.replace(varRegex, () => replacement);
}

/**
 * Safely parses a Windows `lgbt.cmd` launcher WITHOUT invoking `cmd.exe` or executing any script.
 * Extracts the native `omp.exe` binary plus shell-free RPC launch arguments (`--config` and `--extension`)
 * while rejecting UNC paths, batch metacharacters, unresolved `%VAR%` tokens, and test-launcher chains.
 */
export function parseLgbtCmdFile(candidateCmdPath: string): ParsedLgbtLauncherResult {
  const trimmed = candidateCmdPath.trim();
  const cmdCheck = resolveVerifiedFile(trimmed, "LGBT launcher", /\.cmd$/i);
  if (!cmdCheck.ok) {
    return { ok: false, launcherPath: trimmed, error: cmdCheck.error };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(cmdCheck.realPath);
  } catch {
    return { ok: false, launcherPath: cmdCheck.realPath, error: "LGBT launcher is unreadable." };
  }
  if (stat.size <= 0 || stat.size > MAX_LGBT_CMD_BYTES) {
    return {
      ok: false,
      launcherPath: cmdCheck.realPath,
      error: `LGBT launcher size (${stat.size} bytes) is outside allowed bounds.`,
    };
  }

  let rawContent: string;
  try {
    rawContent = fs.readFileSync(cmdCheck.realPath, "utf8");
  } catch {
    return { ok: false, launcherPath: cmdCheck.realPath, error: "Failed to read LGBT launcher." };
  }

  if (/Start-LGBT\.cmd/i.test(rawContent)) {
    return {
      ok: false,
      launcherPath: cmdCheck.realPath,
      error: "Chained Start-LGBT.cmd test launchers are not supported.",
    };
  }

  const vars = new Map<string, string>();
  for (const line of rawContent.split(/\r?\n/)) {
    const match = BATCH_SET_QUOTED_RE.exec(line);
    if (match && match[1] && match[2] !== undefined) {
      vars.set(match[1].toUpperCase(), match[2].trim());
    }
  }

  const rawOmp = vars.get("LGBT_OMP");
  const rawRuntimeConfig = vars.get("LGBT_RUNTIME_CONFIG");
  const rawWorkbench = vars.get("WORKBENCH");
  if (!rawOmp || !rawRuntimeConfig || !rawWorkbench) {
    return {
      ok: false,
      launcherPath: cmdCheck.realPath,
      error: "LGBT launcher is missing required LGBT_OMP, LGBT_RUNTIME_CONFIG, or WORKBENCH definitions.",
    };
  }

  const cmdDirWithSep = `${path.dirname(cmdCheck.realPath)}${path.sep}`;

  const expandedWorkbench = expandBatchVar(rawWorkbench, /%~dp0/gi, cmdDirWithSep);
  const workbenchCheck = resolveVerifiedDirectory(expandedWorkbench, "WORKBENCH");
  if (!workbenchCheck.ok) {
    return { ok: false, launcherPath: cmdCheck.realPath, error: workbenchCheck.error };
  }

  const expandPath = (rawValue: string): string => {
    const withDp0 = expandBatchVar(rawValue, /%~dp0/gi, cmdDirWithSep);
    return expandBatchVar(withDp0, /%WORKBENCH%/gi, workbenchCheck.realPath);
  };

  const ompExtensionRule = process.platform === "win32" ? /\.exe$/i : undefined;
  const ompCheck = resolveVerifiedFile(expandPath(rawOmp), "LGBT_OMP", ompExtensionRule);
  if (!ompCheck.ok) {
    return { ok: false, launcherPath: cmdCheck.realPath, error: ompCheck.error };
  }

  const runtimeConfigCheck = resolveVerifiedFile(
    expandPath(rawRuntimeConfig),
    "LGBT_RUNTIME_CONFIG",
    /\.ya?ml$/i,
  );
  if (!runtimeConfigCheck.ok) {
    return { ok: false, launcherPath: cmdCheck.realPath, error: runtimeConfigCheck.error };
  }

  // Preserve exact config order: WORKBENCH\config.yml first, LGBT_RUNTIME_CONFIG second
  // so runtime.yml (startup.checkUpdate: false, update.auto: false) takes precedence.
  const argsPrefix: string[] = [];
  let workbenchConfigPath: string | null = null;
  const wbConfigCandidate = path.join(workbenchCheck.realPath, "config.yml");
  const wbConfigCheck = resolveVerifiedFile(wbConfigCandidate, "WORKBENCH config.yml", /\.ya?ml$/i);
  if (wbConfigCheck.ok) {
    workbenchConfigPath = wbConfigCheck.realPath;
    argsPrefix.push("--config", wbConfigCheck.realPath);
  }

  argsPrefix.push("--config", runtimeConfigCheck.realPath);

  let workbenchExtensionPath: string | null = null;
  const wbExtCandidate = path.join(workbenchCheck.realPath, "workbench.ts");
  const wbExtCheck = resolveVerifiedFile(wbExtCandidate, "WORKBENCH workbench.ts", /\.ts$/i);
  if (wbExtCheck.ok) {
    workbenchExtensionPath = wbExtCheck.realPath;
    argsPrefix.push("--extension", wbExtCheck.realPath);
  }

  return {
    ok: true,
    launcherPath: cmdCheck.realPath,
    ompExecutablePath: ompCheck.realPath,
    argsPrefix,
    workbenchDir: workbenchCheck.realPath,
    runtimeConfigPath: runtimeConfigCheck.realPath,
    workbenchConfigPath,
    workbenchExtensionPath,
  };
}

export function getKnownLgbtLauncherPaths(): string[] {
  if (process.platform !== "win32") {
    return [];
  }
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  return [
    path.join(localAppData, "omp", "lgbt.cmd"),
    path.join(localAppData, "Programs", "omp", "lgbt.cmd"),
  ];
}

export function lookupLgbtOnPath(timeoutMs = 2_000): Promise<string[]> {
  if (process.platform !== "win32") {
    return Promise.resolve([]);
  }
  return new Promise<string[]>((resolve) => {
    execFile(
      "where.exe",
      ["lgbt"],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        const lines = stdout
          .replace(/\r\n/g, "\n")
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => /\.cmd$/i.test(l));
        resolve(lines);
      },
    );
  });
}
