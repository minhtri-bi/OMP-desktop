import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverOmpExecutable, probeOmpExecutable } from "../../src/main/omp-discovery";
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
});
