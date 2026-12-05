import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OmpDiscoveryResult, OmpRuntimeKind } from "../shared/contracts";
import { getKnownLgbtLauncherPaths, lookupLgbtOnPath, parseLgbtCmdFile } from "./lgbt-runtime";
import { isAbsolutePathCrossPlatform } from "./path-resolver";

export interface OmpProbeResult {
  ok: boolean;
  executablePath: string;
  version: string | null;
  error?: string;
}

function isUnsafeExecutablePath(candidate: string): string | null {
  if (!candidate || /[\x00-\x1f]/.test(candidate)) {
    return "Executable path contains invalid control characters or is empty.";
  }
  if (candidate.startsWith("\\\\") || candidate.startsWith("//")) {
    return "UNC and device executable paths are blocked.";
  }
  if (!isAbsolutePathCrossPlatform(candidate)) {
    return "Executable path must be an absolute local path.";
  }
  if (process.platform === "win32" && /\.(?:cmd|bat|ps1|vbs|js)$/i.test(candidate)) {
    return "Script wrappers (.cmd/.bat/.ps1) are rejected; select a native executable (.exe).";
  }
  return null;
}

function extractVersionString(output: string): string {
  const cleaned = output.replace(/\r/g, "").trim();
  const firstLine = cleaned.split("\n").find((l) => l.trim().length > 0) ?? cleaned;
  const semver = /v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(firstLine);
  return semver ? semver[0].replace(/^v/i, "") : firstLine.slice(0, 64) || "unknown";
}

export async function probeOmpExecutable(
  candidatePath: string,
  timeoutMs = 3_000,
): Promise<OmpProbeResult> {
  const trimmed = candidatePath.trim();
  const syntaxErr = isUnsafeExecutablePath(trimmed);
  if (syntaxErr) {
    return { ok: false, executablePath: trimmed, version: null, error: syntaxErr };
  }

  let resolvedPath: string;
  try {
    const stat = fs.statSync(trimmed);
    if (!stat.isFile()) {
      return { ok: false, executablePath: trimmed, version: null, error: "Path is not a file." };
    }
    resolvedPath = fs.realpathSync.native(trimmed);
  } catch {
    return { ok: false, executablePath: trimmed, version: null, error: "Executable file not found." };
  }

  const realErr = isUnsafeExecutablePath(resolvedPath);
  if (realErr) {
    return { ok: false, executablePath: trimmed, version: null, error: realErr };
  }

  return new Promise<OmpProbeResult>((resolve) => {
    execFile(
      resolvedPath,
      ["--version"],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            executablePath: resolvedPath,
            version: null,
            error: `Failed to execute --version: ${err.message}`,
          });
          return;
        }
        const combined = `${stdout ?? ""}\n${stderr ?? ""}`;
        resolve({
          ok: true,
          executablePath: resolvedPath,
          version: extractVersionString(combined),
        });
      },
    );
  });
}

function lookupOnPath(timeoutMs = 2_000): Promise<string[]> {
  const locator = process.platform === "win32" ? "where.exe" : "which";
  return new Promise<string[]>((resolve) => {
    execFile(
      locator,
      ["omp"],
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
          .filter(Boolean);
        resolve(lines);
      },
    );
  });
}

export function getKnownOmpInstallPaths(): string[] {
  const home = os.homedir();
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return [
      path.join(localAppData, "Programs", "omp", "omp.exe"),
      path.join(localAppData, "omp", "omp.exe"),
      path.join(home, ".local", "bin", "omp.exe"),
      path.join(home, ".bun", "bin", "omp.exe"),
      path.join(home, ".cargo", "bin", "omp.exe"),
    ];
  }
  return [
    path.join(home, ".local", "bin", "omp"),
    path.join(home, ".bun", "bin", "omp"),
    "/usr/local/bin/omp",
  ];
}

export async function discoverOmpExecutable(params: {
  envPath?: string;
  savedPath?: string | null;
  simulateMissing?: boolean;
  extraKnownPaths?: string[];
  extraLgbtPaths?: string[];
  disableLgbtDiscovery?: boolean;
}): Promise<OmpDiscoveryResult> {
  const savedPath = params.savedPath ?? null;
  const checked: string[] = [];
  const seen = new Set<string>();

  const markChecked = (candidate: string): boolean => {
    const key = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) return false;
    seen.add(key);
    checked.push(candidate);
    return true;
  };

  const tryCandidate = async (
    candidate: string,
    source: "env" | "saved" | "path" | "known-dir",
  ): Promise<OmpDiscoveryResult | null> => {
    if (!markChecked(candidate)) return null;

    const probe = await probeOmpExecutable(candidate);
    if (probe.ok) {
      return {
        found: true,
        executablePath: probe.executablePath,
        version: probe.version,
        source,
        runtimeKind: "omp",
        argsPrefix: [],
        launcherPath: null,
        savedPath,
        candidatesChecked: checked,
      };
    }
    return null;
  };

  const tryLgbtCandidate = async (
    candidate: string,
    source: "path" | "known-dir",
  ): Promise<OmpDiscoveryResult | null> => {
    if (!markChecked(candidate)) return null;

    const parsed = parseLgbtCmdFile(candidate);
    if (!parsed.ok) {
      return null;
    }

    const probe = await probeOmpExecutable(parsed.ompExecutablePath);
    if (probe.ok) {
      return {
        found: true,
        executablePath: probe.executablePath,
        version: probe.version,
        source,
        runtimeKind: "lgbt",
        argsPrefix: parsed.argsPrefix,
        launcherPath: parsed.launcherPath,
        savedPath,
        candidatesChecked: checked,
      };
    }
    return null;
  };

  if (params.envPath && params.envPath.trim()) {
    const hit = await tryCandidate(params.envPath.trim(), "env");
    if (hit) return hit;
  }

  if (savedPath && savedPath.trim()) {
    const hit = await tryCandidate(savedPath.trim(), "saved");
    if (hit) return hit;
  }

  if (!params.simulateMissing) {
    if (!params.disableLgbtDiscovery) {
      for (const candidate of params.extraLgbtPaths ?? []) {
        if (!fs.existsSync(candidate)) continue;
        const hit = await tryLgbtCandidate(candidate, "known-dir");
        if (hit) return hit;
      }

      const lgbtPathHits = await lookupLgbtOnPath();
      for (const candidate of lgbtPathHits) {
        const hit = await tryLgbtCandidate(candidate, "path");
        if (hit) return hit;
      }

      for (const candidate of getKnownLgbtLauncherPaths()) {
        if (!fs.existsSync(candidate)) continue;
        const hit = await tryLgbtCandidate(candidate, "known-dir");
        if (hit) return hit;
      }
    }

    const pathHits = await lookupOnPath();
    for (const candidate of pathHits) {
      const hit = await tryCandidate(candidate, "path");
      if (hit) return hit;
    }

    const known = [...(params.extraKnownPaths ?? []), ...getKnownOmpInstallPaths()];
    for (const candidate of known) {
      if (!fs.existsSync(candidate)) continue;
      const hit = await tryCandidate(candidate, "known-dir");
      if (hit) return hit;
    }
  }

  return {
    found: false,
    executablePath: null,
    version: null,
    source: "none",
    argsPrefix: [],
    launcherPath: null,
    savedPath,
    candidatesChecked: checked,
    error: "OMP CLI executable was not found in PATH or standard install directories.",
  };
}

export interface ResolvedOmpLaunchSpec {
  executablePath: string;
  argsPrefix?: string[];
  runtimeKind: OmpRuntimeKind;
  launcherPath: string | null;
}

function parseOptionalArgsPrefix(rawJson?: string): string[] | undefined {
  if (!rawJson) return undefined;
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return parsed;
    }
  } catch {
    // ignore malformed optional test override
  }
  return undefined;
}

export async function resolveOmpLaunchSpec(params: {
  envPath?: string;
  envArgsPrefixJson?: string;
  savedPath?: string | null;
  simulateMissing?: boolean;
  extraLgbtPaths?: string[];
  extraKnownPaths?: string[];
  disableLgbtDiscovery?: boolean;
}): Promise<ResolvedOmpLaunchSpec> {
  const envArgsPrefix = parseOptionalArgsPrefix(params.envArgsPrefixJson);

  if (params.envPath && params.envPath.trim()) {
    return {
      executablePath: params.envPath.trim(),
      argsPrefix: envArgsPrefix,
      runtimeKind: "omp",
      launcherPath: null,
    };
  }

  if (params.savedPath && params.savedPath.trim()) {
    return {
      executablePath: params.savedPath.trim(),
      argsPrefix: envArgsPrefix,
      runtimeKind: "omp",
      launcherPath: null,
    };
  }

  const discovery = await discoverOmpExecutable({
    simulateMissing: params.simulateMissing,
    extraLgbtPaths: params.extraLgbtPaths,
    extraKnownPaths: params.extraKnownPaths,
    disableLgbtDiscovery: params.disableLgbtDiscovery,
  });
  if (discovery.found && discovery.executablePath) {
    const combinedPrefix = [...(discovery.argsPrefix ?? []), ...(envArgsPrefix ?? [])];
    return {
      executablePath: discovery.executablePath,
      argsPrefix: combinedPrefix.length > 0 ? combinedPrefix : undefined,
      runtimeKind: discovery.runtimeKind ?? "omp",
      launcherPath: discovery.launcherPath ?? null,
    };
  }

  return {
    executablePath: "omp",
    argsPrefix: envArgsPrefix,
    runtimeKind: "omp",
    launcherPath: null,
  };
}
