import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseLgbtCmdFile } from "../../src/main/lgbt-runtime";
import {
  discoverOmpExecutable,
  probeOmpExecutable,
  resolveOmpLaunchSpec,
} from "../../src/main/omp-discovery";
import {
  collectRuntimeTelemetry,
  DEFAULT_IDLE_HIBERNATION_MS,
  RAM_BUDGET_MB,
  resolveIdleHibernationMs,
  STARTUP_BUDGET_MS,
} from "../../src/main/preview-hibernation";
import { DesktopStateStore } from "../../src/main/state-store";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

describe("OMP CLI discovery & hibernation telemetry (ACC-17 & ACC-18)", () => {
  it("rejects UNC, relative, missing, and script wrapper paths while probing native executables", async () => {
    const unc = await probeOmpExecutable("\\\\evil-server\\share\\omp.exe");
    expect(unc.ok).toBe(false);
    expect(unc.error).toContain("UNC");

    const relative = await probeOmpExecutable("omp.exe");
    expect(relative.ok).toBe(false);

    const missing = await probeOmpExecutable(path.join(os.tmpdir(), "nonexistent-omp-99999.exe"));
    expect(missing.ok).toBe(false);

    if (process.platform === "win32") {
      const tmp = makeTempDir("omp-cmd-reject-");
      const cmdFile = path.join(tmp, "fake-omp.cmd");
      fs.writeFileSync(cmdFile, "@echo off\r\necho 19.4.4\r\n", "utf8");
      const cmdProbe = await probeOmpExecutable(cmdFile);
      expect(cmdProbe.ok).toBe(false);
      expect(cmdProbe.error).toContain("Script wrappers");
    }

    const valid = await probeOmpExecutable(process.execPath);
    expect(valid.ok).toBe(true);
    expect(valid.version).toBeTruthy();
  });

  it("discovers executables in env -> saved priority and honors simulateMissing", async () => {
    const missing = await discoverOmpExecutable({ simulateMissing: true });
    expect(missing.found).toBe(false);
    expect(missing.source).toBe("none");

    const saved = await discoverOmpExecutable({
      savedPath: process.execPath,
      simulateMissing: true,
    });
    expect(saved.found).toBe(true);
    expect(saved.source).toBe("saved");

    const envRes = await discoverOmpExecutable({
      envPath: process.execPath,
      savedPath: path.join(os.tmpdir(), "missing-saved.exe"),
      simulateMissing: true,
    });
    expect(envRes.found).toBe(true);
    expect(envRes.source).toBe("env");
  });

  it("persists and sanitizes custom ompExecutablePath in DesktopStateStore", () => {
    const tmp = makeTempDir("omp-state-path-");
    const store = new DesktopStateStore(tmp);
    store.save({
      workspaces: [],
      activeWorkspaceId: null,
      chats: [
        {
          chatId: "chat-standalone-default",
          title: "Standalone Chat",
          owningBinding: { kind: "standalone", chatId: "chat-standalone-default", attachedCanonicalPaths: [] },
          messages: [],
          composerDraft: "",
        },
      ],
      activeChatId: "chat-standalone-default",
      ompExecutablePath: process.execPath,
    });

    const loaded = store.load();
    expect(loaded?.ompExecutablePath).toBe(process.execPath);

    // UNC path in persisted JSON must be stripped to null on load
    const raw = JSON.parse(fs.readFileSync(store.getFilePath(), "utf8")) as Record<string, unknown>;
    raw.ompExecutablePath = "\\\\evil-host\\share\\omp.exe";
    fs.writeFileSync(store.getFilePath(), JSON.stringify(raw), "utf8");
    const sanitized = store.load();
    expect(sanitized?.ompExecutablePath).toBeNull();
  });

  it("resolves idle hibernation threshold and evaluates startup/RAM telemetry budgets", () => {
    expect(resolveIdleHibernationMs(undefined)).toBe(DEFAULT_IDLE_HIBERNATION_MS);
    expect(resolveIdleHibernationMs("50")).toBe(DEFAULT_IDLE_HIBERNATION_MS);
    expect(resolveIdleHibernationMs("500")).toBe(500);

    const snap = collectRuntimeTelemetry({
      startupDurationMs: 1200,
      mainProcessRssBytes: 90 * 1024 * 1024,
      appMetrics: [
        { memory: { workingSetSize: 100 * 1024, peakWorkingSetSize: 120 * 1024 } },
        { memory: { workingSetSize: 150 * 1024, peakWorkingSetSize: 180 * 1024 } },
      ],
      viewMetrics: {
        activeIsolatedViews: 1,
        hibernatedIsolatedViews: 2,
        idleHibernationMs: 500,
      },
    });
    expect(snap.startupDurationMs).toBe(1200);
    expect(snap.mainProcessRssMb).toBe(90);
    expect(snap.totalProcessRssMb).toBe(250);
    expect(snap.activeIsolatedViews).toBe(1);
    expect(snap.hibernatedIsolatedViews).toBe(2);
    expect(snap.budgets).toEqual({ startupMs: STARTUP_BUDGET_MS, ramMb: RAM_BUDGET_MB });
    expect(snap.withinStartupBudget).toBe(true);
    expect(snap.withinRamBudget).toBe(true);
  });

  it("safely parses lgbt.cmd without shell execution, preserves config order, and rejects unsafe launchers", () => {
    const tmp = makeTempDir("omp-lgbt-parse-");
    const workbenchDir = path.join(tmp, "OMP-Workbench");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(workbenchDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const wbConfig = path.join(workbenchDir, "config.yml");
    const wbExt = path.join(workbenchDir, "workbench.ts");
    const runtimeYml = path.join(stateDir, "runtime.yml");
    fs.writeFileSync(wbConfig, "startup:\n  checkUpdate: true\n", "utf8");
    fs.writeFileSync(wbExt, "export default function () {}\n", "utf8");
    fs.writeFileSync(runtimeYml, "startup:\n  checkUpdate: false\nupdate:\n  auto: false\n", "utf8");

    // Valid launcher using %~dp0 (when exe is beside cmd) or absolute path + %WORKBENCH%
    const lgbtCmd = path.join(tmp, "lgbt.cmd");
    fs.writeFileSync(
      lgbtCmd,
      [
        "@echo off",
        `set "LGBT_OMP=${process.execPath}"`,
        `set "LGBT_RUNTIME_CONFIG=${runtimeYml}"`,
        `set "WORKBENCH=%~dp0OMP-Workbench"`,
        `"%LGBT_OMP%" --config "%WORKBENCH%\\config.yml" --config "%LGBT_RUNTIME_CONFIG%" --extension "%WORKBENCH%\\workbench.ts" --motion full %*`,
      ].join("\r\n"),
      "utf8",
    );

    const parsed = parseLgbtCmdFile(lgbtCmd);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.ompExecutablePath).toBe(fs.realpathSync.native(process.execPath));
      expect(parsed.argsPrefix).toEqual([
        "--config",
        fs.realpathSync.native(wbConfig),
        "--config",
        fs.realpathSync.native(runtimeYml),
        "--extension",
        fs.realpathSync.native(wbExt),
      ]);
      // Ensure --motion full is never propagated into headless RPC mode
      expect(parsed.argsPrefix).not.toContain("--motion");
    }

    // Reject missing optional workbench files gracefully while still requiring runtime.yml
    fs.unlinkSync(wbConfig);
    fs.unlinkSync(wbExt);
    const parsedMinimal = parseLgbtCmdFile(lgbtCmd);
    expect(parsedMinimal.ok).toBe(true);
    if (parsedMinimal.ok) {
      expect(parsedMinimal.argsPrefix).toEqual(["--config", fs.realpathSync.native(runtimeYml)]);
    }

    // Reject UNC paths
    const uncCmd = path.join(tmp, "unc-lgbt.cmd");
    fs.writeFileSync(
      uncCmd,
      [
        `set "LGBT_OMP=\\\\evil-host\\share\\omp.exe"`,
        `set "LGBT_RUNTIME_CONFIG=${runtimeYml}"`,
        `set "WORKBENCH=${workbenchDir}"`,
      ].join("\r\n"),
      "utf8",
    );
    expect(parseLgbtCmdFile(uncCmd).ok).toBe(false);

    // Reject batch injection metacharacters & unexpanded env vars
    const injectCmd = path.join(tmp, "inject-lgbt.cmd");
    fs.writeFileSync(
      injectCmd,
      [
        `set "LGBT_OMP=${process.execPath} & calc.exe"`,
        `set "LGBT_RUNTIME_CONFIG=${runtimeYml}"`,
        `set "WORKBENCH=${workbenchDir}"`,
      ].join("\r\n"),
      "utf8",
    );
    expect(parseLgbtCmdFile(injectCmd).ok).toBe(false);

    const unexpandedCmd = path.join(tmp, "unexpanded-lgbt.cmd");
    fs.writeFileSync(
      unexpandedCmd,
      [
        `set "LGBT_OMP=%COMSPEC%"`,
        `set "LGBT_RUNTIME_CONFIG=${runtimeYml}"`,
        `set "WORKBENCH=${workbenchDir}"`,
      ].join("\r\n"),
      "utf8",
    );
    expect(parseLgbtCmdFile(unexpandedCmd).ok).toBe(false);

    // Reject Start-LGBT.cmd chained test launcher
    const chainedCmd = path.join(tmp, "chained-lgbt.cmd");
    fs.writeFileSync(
      chainedCmd,
      [
        `set "LGBT_OMP=${process.execPath}"`,
        `set "LGBT_RUNTIME_CONFIG=${runtimeYml}"`,
        `set "WORKBENCH=${workbenchDir}"`,
        `call "%~dp0Start-LGBT.cmd" %*`,
      ].join("\r\n"),
      "utf8",
    );
    expect(parseLgbtCmdFile(chainedCmd).ok).toBe(false);

    // Reject missing LGBT_RUNTIME_CONFIG file
    fs.unlinkSync(runtimeYml);
    expect(parseLgbtCmdFile(lgbtCmd).ok).toBe(false);
  });

  it("prioritizes discovered LGBT runtime by default while preserving env/saved overrides and plain OMP fallback", async () => {
    const tmp = makeTempDir("omp-lgbt-discover-");
    const workbenchDir = path.join(tmp, "OMP-Workbench");
    fs.mkdirSync(workbenchDir, { recursive: true });
    const wbConfig = path.join(workbenchDir, "config.yml");
    const wbExt = path.join(workbenchDir, "workbench.ts");
    const runtimeYml = path.join(tmp, "runtime.yml");
    fs.writeFileSync(wbConfig, "startup:\n  checkUpdate: false\n", "utf8");
    fs.writeFileSync(wbExt, "export default function () {}\n", "utf8");
    fs.writeFileSync(runtimeYml, "update:\n  auto: false\n", "utf8");

    const lgbtCmd = path.join(tmp, "lgbt.cmd");
    fs.writeFileSync(
      lgbtCmd,
      [
        "@echo off",
        `set "LGBT_OMP=${process.execPath}"`,
        `set "LGBT_RUNTIME_CONFIG=${runtimeYml}"`,
        `set "WORKBENCH=${workbenchDir}"`,
      ].join("\r\n"),
      "utf8",
    );

    // 1. Auto-discovery prioritizes LGBT over plain OMP
    const lgbtDiscovery = await discoverOmpExecutable({
      extraLgbtPaths: [lgbtCmd],
      extraKnownPaths: [process.execPath],
    });
    expect(lgbtDiscovery.found).toBe(true);
    expect(lgbtDiscovery.runtimeKind).toBe("lgbt");
    expect(lgbtDiscovery.launcherPath).toBe(fs.realpathSync.native(lgbtCmd));
    expect(lgbtDiscovery.argsPrefix).toEqual([
      "--config",
      fs.realpathSync.native(wbConfig),
      "--config",
      fs.realpathSync.native(runtimeYml),
      "--extension",
      fs.realpathSync.native(wbExt),
    ]);

    // 2. Explicit envPath and savedPath overrides NEVER inject LGBT args
    const envOverride = await discoverOmpExecutable({
      envPath: process.execPath,
      extraLgbtPaths: [lgbtCmd],
    });
    expect(envOverride.source).toBe("env");
    expect(envOverride.runtimeKind).toBe("omp");
    expect(envOverride.argsPrefix).toEqual([]);

    const savedOverride = await discoverOmpExecutable({
      savedPath: process.execPath,
      extraLgbtPaths: [lgbtCmd],
    });
    expect(savedOverride.source).toBe("saved");
    expect(savedOverride.runtimeKind).toBe("omp");
    expect(savedOverride.argsPrefix).toEqual([]);

    // 3. resolveOmpLaunchSpec uses LGBT by default and preserves env/saved overrides
    const defaultLaunch = await resolveOmpLaunchSpec({ extraLgbtPaths: [lgbtCmd] });
    expect(defaultLaunch.runtimeKind).toBe("lgbt");
    expect(defaultLaunch.executablePath).toBe(fs.realpathSync.native(process.execPath));
    expect(defaultLaunch.argsPrefix).toEqual([
      "--config",
      fs.realpathSync.native(wbConfig),
      "--config",
      fs.realpathSync.native(runtimeYml),
      "--extension",
      fs.realpathSync.native(wbExt),
    ]);

    const envLaunch = await resolveOmpLaunchSpec({
      envPath: process.execPath,
      envArgsPrefixJson: JSON.stringify(["mock-script.cjs"]),
      extraLgbtPaths: [lgbtCmd],
    });
    expect(envLaunch.runtimeKind).toBe("omp");
    expect(envLaunch.argsPrefix).toEqual(["mock-script.cjs"]);

    const savedLaunch = await resolveOmpLaunchSpec({
      savedPath: process.execPath,
      extraLgbtPaths: [lgbtCmd],
    });
    expect(savedLaunch.runtimeKind).toBe("omp");
    expect(savedLaunch.argsPrefix).toBeUndefined();

    // 4. Graceful fallback to plain OMP when LGBT discovery is disabled/absent
    const plainFallback = await discoverOmpExecutable({
      disableLgbtDiscovery: true,
      extraKnownPaths: [process.execPath],
    });
    expect(plainFallback.found).toBe(true);
    expect(plainFallback.runtimeKind).toBe("omp");
    expect(plainFallback.argsPrefix).toEqual([]);
  });
});
