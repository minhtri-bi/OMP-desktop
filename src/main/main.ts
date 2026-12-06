import fs from "node:fs";
import path from "node:path";
import { app, BrowserWindow, protocol, session } from "electron";
import type {
  ChatMessage,
  HostOpenPreviewEvent,
  OmpAdapterEvent,
  TerminalExitEvent,
  TerminalOutputEvent,
  WorkspaceFsChangeEvent,
} from "../shared/contracts";
import { MainAppStore } from "./app-store";
import { HostToolsController } from "./host-tools-bridge";
import { registerChatCrudIpcHandlers } from "./ipc/chat-crud-ipc";
import { registerGitIpcHandlers } from "./ipc/git-ipc";
import { registerOmpIpcHandlers } from "./ipc/omp-ipc";
import { registerPreviewIpcHandlers } from "./ipc/preview-ipc";
import { registerTerminalIpcHandlers } from "./ipc/terminal-ipc";
import { registerWorkspaceIpcHandlers } from "./ipc/workspace-ipc";
import { getPreviewSchemePrivilege, IsolatedPreviewManager } from "./preview-manager";
import { OmpSessionRegistry } from "./session-registry";
import {
  attachPackagedSmokeProbe,
  getShellSchemePrivilege,
  installShellProtocolAndCsp,
  SHELL_ENTRY_URL,
  SHELL_ORIGIN,
} from "./shell-security";
import { TerminalSessionManager } from "./terminal-manager";
import { WorkspaceWatcherManager } from "./workspace-watcher";

// Must be called synchronously ONCE BEFORE app.whenReady()
protocol.registerSchemesAsPrivileged([getShellSchemePrivilege(), getPreviewSchemePrivilege()]);

// Configure isolated userData path BEFORE acquiring the single-instance lock so distinct test
// profiles do not block each other while two launches sharing one profile enforce a single writer.
if (process.env.OMP_DESKTOP_USER_DATA) {
  const customUserData = path.resolve(process.env.OMP_DESKTOP_USER_DATA);
  fs.mkdirSync(customUserData, { recursive: true });
  app.setPath("userData", customUserData);
}

const appStartTimeMs = Date.now();
let startupDurationMs: number | null = null;
const hasSingleInstanceLock = app.requestSingleInstanceLock();

let mainWindow: BrowserWindow | null = null;
let previewManager: IsolatedPreviewManager | null = null;

const store = new MainAppStore();

function broadcastChatMessage(chatId: string, message: ChatMessage): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("omp-desktop:chat-message", { chatId, message });
  }
}

function sendOmpEvent(chatId: string, event: OmpAdapterEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("omp-desktop:omp-event", { chatId, event });
  }
}

function sendWorkspaceFsChanged(event: WorkspaceFsChangeEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("omp-desktop:workspace-fs-changed", event);
  }
}

function sendTerminalOutput(event: TerminalOutputEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("omp-desktop:terminal-output", event);
  }
}

function sendTerminalExit(event: TerminalExitEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("omp-desktop:terminal-exit", event);
  }
}

function sendHostOpenPreview(event: HostOpenPreviewEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("omp-desktop:host-open-preview", event);
  }
}

const workspaceWatcher = new WorkspaceWatcherManager(sendWorkspaceFsChanged);
const terminalManager = new TerminalSessionManager({
  store,
  onOutput: sendTerminalOutput,
  onExit: sendTerminalExit,
});
const hostTools = new HostToolsController(sendHostOpenPreview);

const sessionRegistry = new OmpSessionRegistry({
  store,
  getUserDataPath: () => app.getPath("userData"),
  sendOmpEvent,
  broadcastChatMessage,
  hostTools,
  resolveOmpExecutable: () => store.ompExecutablePath,
});

function registerIpcHandlers(): void {
  registerWorkspaceIpcHandlers({
    store,
    getMainWindow: () => mainWindow,
    getPreviewManager: () => previewManager,
    onWorkspaceAdded: (ws) => {
      workspaceWatcher.watchWorkspace(ws.workspaceId, ws.workspaceRoot);
    },
  });
  registerPreviewIpcHandlers({
    getPreviewManager: () => previewManager,
  });
  registerOmpIpcHandlers({
    store,
    sessionRegistry,
    hostTools,
    getMainWindow: () => mainWindow,
    getPreviewManager: () => previewManager,
    getStartupDurationMs: () => startupDurationMs,
  });
  registerGitIpcHandlers({
    store,
    onWorkspaceAdded: (ws) => {
      workspaceWatcher.watchWorkspace(ws.workspaceId, ws.workspaceRoot);
    },
  });
  registerTerminalIpcHandlers({
    terminalManager,
  });
  registerChatCrudIpcHandlers({
    store,
    sessionRegistry,
    workspaceWatcher,
    terminalManager,
  });
}

async function createMainWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    title: "OMP Desktop",
    backgroundColor: "#ECE8E1",
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  previewManager = new IsolatedPreviewManager({
    hostWindow: mainWindow,
    onRequestNewBrowserTab: (url) => {
      mainWindow?.webContents.send("omp-desktop:open-browser-tab", url);
    },
    onBlockedNavigation: (tabKey, url, reason) => {
      mainWindow?.webContents.send("omp-desktop:blocked-navigation", { tabKey, url, reason });
    },
    onRequestQuickSearch: () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.focus();
        mainWindow.webContents.send("omp-desktop:open-quick-search");
      }
    },
    onBrowserNavState: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("omp-desktop:browser-nav-state", state);
      }
    },
  });

  // Block untrusted navigation in the desktop shell window itself
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(`${SHELL_ORIGIN}/`)) {
      event.preventDefault();
    }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  const smoke =
    process.env.OMP_DESKTOP_SMOKE_EXIT === "1" ? attachPackagedSmokeProbe(mainWindow) : null;

  try {
    await mainWindow.loadURL(SHELL_ENTRY_URL);
  } catch (err) {
    if (smoke) {
      smoke.recordLoadError(err instanceof Error ? err.message : String(err));
      await smoke.waitAndEmit();
      setTimeout(() => app.quit(), 150);
      return;
    }
    throw err;
  }
  startupDurationMs = Math.max(1, Date.now() - appStartTimeMs);

  if (smoke) {
    void smoke.waitAndEmit().finally(() => {
      setTimeout(() => app.quit(), 150);
    });
  }
}

let quitPhase: "idle" | "disposing" | "ready" = "idle";

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    installShellProtocolAndCsp(session.defaultSession, path.join(__dirname, "..", "renderer"));
    store.initStore(app.getPath("userData"));
    store.initializeFixtureOrDefaultState(path.resolve(__dirname, "..", ".."));
    workspaceWatcher.syncWorkspaces(store.workspaces.values());
    registerIpcHandlers();
    await createMainWindow();
  });

  app.on("before-quit", (event) => {
    if (quitPhase === "ready") {
      return;
    }
    event.preventDefault();
    if (quitPhase === "disposing") {
      return;
    }
    quitPhase = "disposing";
    store.persistState();
    workspaceWatcher.disposeAll();
    terminalManager.disposeAll();
    previewManager?.disposeAll();
    void sessionRegistry.disposeAll().finally(() => {
      quitPhase = "ready";
      app.quit();
    });
  });

  app.on("window-all-closed", () => {
    app.quit();
  });
}
