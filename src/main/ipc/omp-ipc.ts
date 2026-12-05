import { app, type BrowserWindow, dialog, ipcMain } from "electron";
import type {
  OmpDialogResponse,
  OmpDiscoveryResult,
  OmpSavePathResult,
  OpenTabSummary,
  RuntimeDiagnostics,
  RuntimeTelemetrySnapshot,
} from "../../shared/contracts";
import type { MainAppStore } from "../app-store";
import type { HostToolsController } from "../host-tools-bridge";
import { discoverOmpExecutable, probeOmpExecutable } from "../omp-discovery";
import { collectRuntimeTelemetry, DEFAULT_IDLE_HIBERNATION_MS } from "../preview-hibernation";
import type { IsolatedPreviewManager } from "../preview-manager";
import type { OmpSessionRegistry } from "../session-registry";

export function registerOmpIpcHandlers(deps: {
  store: MainAppStore;
  sessionRegistry: OmpSessionRegistry;
  hostTools: HostToolsController;
  getMainWindow: () => BrowserWindow | null;
  getPreviewManager: () => IsolatedPreviewManager | null;
  getStartupDurationMs: () => number | null;
}): void {
  const { store, sessionRegistry, hostTools, getMainWindow, getPreviewManager, getStartupDurationMs } = deps;

  ipcMain.handle("omp-desktop:get-diagnostics", (): RuntimeDiagnostics =>
    sessionRegistry.getDiagnostics(),
  );

  ipcMain.handle("omp-desktop:discover-omp-cli", async (): Promise<OmpDiscoveryResult> =>
    discoverOmpExecutable({
      envPath: process.env.OMP_DESKTOP_OMP_PATH,
      savedPath: store.ompExecutablePath,
      simulateMissing: process.env.OMP_DESKTOP_SIMULATE_MISSING_OMP === "1",
    }),
  );

  ipcMain.handle("omp-desktop:browse-omp-executable", async (): Promise<string | null> => {
    const win = getMainWindow();
    if (!win) return null;
    const picked = await dialog.showOpenDialog(win, {
      title: "Select OMP CLI Executable",
      properties: ["openFile"],
      filters:
        process.platform === "win32"
          ? [{ name: "Executable", extensions: ["exe"] }]
          : undefined,
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return null;
    }
    return picked.filePaths[0] ?? null;
  });

  ipcMain.handle(
    "omp-desktop:save-omp-executable",
    async (_event, executablePath: string | null): Promise<OmpSavePathResult> => {
      if (executablePath === null || executablePath.trim() === "") {
        store.ompExecutablePath = null;
        store.persistState();
        sessionRegistry.invalidateCommandCache();
        const discovery = await discoverOmpExecutable({
          envPath: process.env.OMP_DESKTOP_OMP_PATH,
          savedPath: null,
          simulateMissing: process.env.OMP_DESKTOP_SIMULATE_MISSING_OMP === "1",
        });
        return { ok: true, discovery };
      }

      const probe = await probeOmpExecutable(executablePath);
      if (!probe.ok) {
        return { ok: false, error: probe.error ?? "Invalid OMP executable path." };
      }
      store.ompExecutablePath = probe.executablePath;
      store.persistState();
      sessionRegistry.invalidateCommandCache();
      const discovery = await discoverOmpExecutable({
        envPath: process.env.OMP_DESKTOP_OMP_PATH,
        savedPath: store.ompExecutablePath,
        simulateMissing: process.env.OMP_DESKTOP_SIMULATE_MISSING_OMP === "1",
      });
      return { ok: true, discovery };
    },
  );

  ipcMain.handle("omp-desktop:get-runtime-telemetry", (): RuntimeTelemetrySnapshot => {
    const viewMetrics = getPreviewManager()?.getViewMetrics() ?? {
      activeIsolatedViews: 0,
      hibernatedIsolatedViews: 0,
      idleHibernationMs: DEFAULT_IDLE_HIBERNATION_MS,
    };
    return collectRuntimeTelemetry({
      startupDurationMs: getStartupDurationMs(),
      mainProcessRssBytes: process.memoryUsage().rss,
      appMetrics: app.getAppMetrics(),
      viewMetrics,
    });
  });

  ipcMain.handle("omp-desktop:get-session-state", async (_event, chatId: string) =>
    sessionRegistry.getSessionState(chatId),
  );

  ipcMain.handle("omp-desktop:get-available-commands", async (_event, chatId: string) =>
    sessionRegistry.getAvailableCommands(chatId),
  );

  ipcMain.handle("omp-desktop:send-prompt", async (_event, chatId: string, text: string) =>
    sessionRegistry.sendPrompt(chatId, text),
  );

  ipcMain.handle("omp-desktop:steer-prompt", async (_event, chatId: string, text: string) =>
    sessionRegistry.steerPrompt(chatId, text),
  );

  ipcMain.handle("omp-desktop:follow-up-prompt", async (_event, chatId: string, text: string) =>
    sessionRegistry.followUpPrompt(chatId, text),
  );

  ipcMain.handle(
    "omp-desktop:remove-queued-message",
    async (_event, chatId: string, message: string, queue: "steering" | "followUp") =>
      sessionRegistry.removeQueuedMessage(chatId, message, queue),
  );

  ipcMain.handle(
    "omp-desktop:promote-queued-message",
    async (_event, chatId: string, message: string) =>
      sessionRegistry.promoteQueuedMessage(chatId, message),
  );

  ipcMain.handle("omp-desktop:clear-context", async (_event, chatId: string) =>
    sessionRegistry.clearContext(chatId),
  );

  ipcMain.handle(
    "omp-desktop:set-host-tools-enabled",
    async (_event, chatId: string, enabled: boolean) =>
      hostTools.setEnabled(chatId, Boolean(enabled), sessionRegistry.getRunningAdapter(chatId)),
  );

  ipcMain.handle(
    "omp-desktop:sync-open-tabs",
    (_event, chatId: string, tabs: OpenTabSummary[]) => {
      hostTools.syncOpenTabs(chatId, tabs);
    },
  );

  ipcMain.handle("omp-desktop:abort-turn", async (_event, chatId: string) =>
    sessionRegistry.abortTurn(chatId),
  );

  ipcMain.handle(
    "omp-desktop:respond-dialog",
    async (_event, chatId: string, response: OmpDialogResponse) =>
      sessionRegistry.respondToDialog(chatId, response),
  );
}
