import { contextBridge, ipcRenderer } from "electron";
import type {
  BlockedNavigationEvent,
  BrowserControlAction,
  BrowserNavState,
  ChatMessage,
  ChatWorkspaceBinding,
  CreateWorktreeRequest,
  DesktopBridgeApi,
  HostOpenPreviewEvent,
  MessageFileLinkRequest,
  OmpAdapterEvent,
  OpenTabSummary,
  PreviewBounds,
  TerminalExitEvent,
  TerminalOutputEvent,
  WorkspaceFsChangeEvent,
  WriteSourceFileRequest,
} from "../shared/contracts";

const bridge: DesktopBridgeApi = {
  getBootstrap: () => ipcRenderer.invoke("omp-desktop:get-bootstrap"),
  openFolderDialog: () => ipcRenderer.invoke("omp-desktop:open-folder-dialog"),
  createProjectChat: (workspaceId: string) =>
    ipcRenderer.invoke("omp-desktop:create-project-chat", workspaceId),
  createStandaloneChat: () => ipcRenderer.invoke("omp-desktop:create-standalone-chat"),
  deleteChat: (chatId: string) => ipcRenderer.invoke("omp-desktop:delete-chat", chatId),
  removeWorkspace: (workspaceId: string) =>
    ipcRenderer.invoke("omp-desktop:remove-workspace", workspaceId),
  listDirectory: (workspaceRoot: string, relativeDir: string) =>
    ipcRenderer.invoke("omp-desktop:list-directory", workspaceRoot, relativeDir),
  searchWorkspaceFiles: (workspaceId: string, query: string, limit?: number) =>
    ipcRenderer.invoke("omp-desktop:search-workspace-files", workspaceId, query, limit),
  getWorkspaceGitStatus: (workspaceId: string) =>
    ipcRenderer.invoke("omp-desktop:get-workspace-git-status", workspaceId),
  getWorkspaceGitDiff: (workspaceId: string, relativePath: string) =>
    ipcRenderer.invoke("omp-desktop:get-workspace-git-diff", workspaceId, relativePath),
  createWorkspaceWorktree: (request: CreateWorktreeRequest) =>
    ipcRenderer.invoke("omp-desktop:create-workspace-worktree", request),
  createTerminalSession: (workspaceId: string, cols?: number, rows?: number) =>
    ipcRenderer.invoke("omp-desktop:terminal-create", workspaceId, cols, rows),
  writeTerminalInput: (sessionId: string, data: string) =>
    ipcRenderer.invoke("omp-desktop:terminal-write", sessionId, data),
  resizeTerminal: (sessionId: string, cols: number, rows: number) =>
    ipcRenderer.invoke("omp-desktop:terminal-resize", sessionId, cols, rows),
  killTerminalSession: (sessionId: string) =>
    ipcRenderer.invoke("omp-desktop:terminal-kill", sessionId),
  resolveAndOpenLink: (request: MessageFileLinkRequest) =>
    ipcRenderer.invoke("omp-desktop:resolve-link", request),
  readSourceFile: (canonicalPath: string, owningBinding: ChatWorkspaceBinding) =>
    ipcRenderer.invoke("omp-desktop:read-source", canonicalPath, owningBinding),
  writeSourceFile: (request: WriteSourceFileRequest) =>
    ipcRenderer.invoke("omp-desktop:write-source", request),
  readPdfBytes: (canonicalPath: string, owningBinding: ChatWorkspaceBinding) =>
    ipcRenderer.invoke("omp-desktop:read-pdf-bytes", canonicalPath, owningBinding),
  readPreviewAsset: (canonicalPath: string, owningBinding: ChatWorkspaceBinding) =>
    ipcRenderer.invoke("omp-desktop:read-preview-asset", canonicalPath, owningBinding),
  openIsolatedView: (params) => ipcRenderer.invoke("omp-desktop:open-isolated-view", params),
  setIsolatedViewBounds: (tabKey: string, bounds: PreviewBounds) =>
    ipcRenderer.invoke("omp-desktop:set-isolated-view-bounds", tabKey, bounds),
  setIsolatedViewNetworkPolicy: (tabKey: string, allowExternalNetwork: boolean) =>
    ipcRenderer.invoke("omp-desktop:set-isolated-view-network", tabKey, allowExternalNetwork),
  navigateBrowserView: (tabKey: string, url: string) =>
    ipcRenderer.invoke("omp-desktop:navigate-browser-view", tabKey, url),
  browserControl: (tabKey: string, action: BrowserControlAction) =>
    ipcRenderer.invoke("omp-desktop:browser-control", tabKey, action),
  hideIsolatedViews: () => ipcRenderer.invoke("omp-desktop:hide-isolated-views"),
  closeIsolatedView: (tabKey: string) =>
    ipcRenderer.invoke("omp-desktop:close-isolated-view", tabKey),
  attachStandaloneFileDialog: (chatId: string) =>
    ipcRenderer.invoke("omp-desktop:attach-standalone-file", chatId),
  getDiagnostics: () => ipcRenderer.invoke("omp-desktop:get-diagnostics"),
  discoverOmpCli: () => ipcRenderer.invoke("omp-desktop:discover-omp-cli"),
  browseOmpExecutable: () => ipcRenderer.invoke("omp-desktop:browse-omp-executable"),
  saveOmpExecutablePath: (executablePath: string | null) =>
    ipcRenderer.invoke("omp-desktop:save-omp-executable", executablePath),
  getRuntimeTelemetry: () => ipcRenderer.invoke("omp-desktop:get-runtime-telemetry"),
  getSessionState: (chatId: string) => ipcRenderer.invoke("omp-desktop:get-session-state", chatId),
  getAvailableCommands: (chatId: string) =>
    ipcRenderer.invoke("omp-desktop:get-available-commands", chatId),
  sendPrompt: (chatId: string, text: string) =>
    ipcRenderer.invoke("omp-desktop:send-prompt", chatId, text),
  steerPrompt: (chatId: string, text: string) =>
    ipcRenderer.invoke("omp-desktop:steer-prompt", chatId, text),
  followUpPrompt: (chatId: string, text: string) =>
    ipcRenderer.invoke("omp-desktop:follow-up-prompt", chatId, text),
  removeQueuedMessage: (chatId: string, message: string, queue: "steering" | "followUp") =>
    ipcRenderer.invoke("omp-desktop:remove-queued-message", chatId, message, queue),
  promoteQueuedMessage: (chatId: string, message: string) =>
    ipcRenderer.invoke("omp-desktop:promote-queued-message", chatId, message),
  clearContext: (chatId: string) => ipcRenderer.invoke("omp-desktop:clear-context", chatId),
  setHostToolsEnabled: (chatId: string, enabled: boolean) =>
    ipcRenderer.invoke("omp-desktop:set-host-tools-enabled", chatId, enabled),
  syncOpenTabsSnapshot: (chatId: string, tabs: OpenTabSummary[]) =>
    ipcRenderer.invoke("omp-desktop:sync-open-tabs", chatId, tabs),
  abortTurn: (chatId: string) => ipcRenderer.invoke("omp-desktop:abort-turn", chatId),
  respondToDialog: (chatId, response) =>
    ipcRenderer.invoke("omp-desktop:respond-dialog", chatId, response),
  syncUiState: (update) => ipcRenderer.invoke("omp-desktop:sync-ui-state", update),
  onChatMessage: (listener: (payload: { chatId: string; message: ChatMessage }) => void) => {
    const wrapped = (
      _ev: Electron.IpcRendererEvent,
      payload: { chatId: string; message: ChatMessage },
    ) => {
      listener(payload);
    };
    ipcRenderer.on("omp-desktop:chat-message", wrapped);
    return () => {
      ipcRenderer.removeListener("omp-desktop:chat-message", wrapped);
    };
  },
  onOmpEvent: (listener: (event: { chatId: string; event: OmpAdapterEvent }) => void) => {
    const wrapped = (_ev: Electron.IpcRendererEvent, payload: { chatId: string; event: OmpAdapterEvent }) => {
      listener(payload);
    };
    ipcRenderer.on("omp-desktop:omp-event", wrapped);
    return () => {
      ipcRenderer.removeListener("omp-desktop:omp-event", wrapped);
    };
  },
  onWorkspaceFsChanged: (listener: (event: WorkspaceFsChangeEvent) => void) => {
    const wrapped = (_ev: Electron.IpcRendererEvent, payload: WorkspaceFsChangeEvent) => {
      listener(payload);
    };
    ipcRenderer.on("omp-desktop:workspace-fs-changed", wrapped);
    return () => {
      ipcRenderer.removeListener("omp-desktop:workspace-fs-changed", wrapped);
    };
  },
  onQuickSearchRequested: (listener: () => void) => {
    const wrapped = () => {
      listener();
    };
    ipcRenderer.on("omp-desktop:open-quick-search", wrapped);
    return () => {
      ipcRenderer.removeListener("omp-desktop:open-quick-search", wrapped);
    };
  },
  onTerminalOutput: (listener: (event: TerminalOutputEvent) => void) => {
    const wrapped = (_ev: Electron.IpcRendererEvent, payload: TerminalOutputEvent) => {
      listener(payload);
    };
    ipcRenderer.on("omp-desktop:terminal-output", wrapped);
    return () => {
      ipcRenderer.removeListener("omp-desktop:terminal-output", wrapped);
    };
  },
  onTerminalExit: (listener: (event: TerminalExitEvent) => void) => {
    const wrapped = (_ev: Electron.IpcRendererEvent, payload: TerminalExitEvent) => {
      listener(payload);
    };
    ipcRenderer.on("omp-desktop:terminal-exit", wrapped);
    return () => {
      ipcRenderer.removeListener("omp-desktop:terminal-exit", wrapped);
    };
  },
  onBrowserNavState: (listener: (state: BrowserNavState) => void) => {
    const wrapped = (_ev: Electron.IpcRendererEvent, payload: BrowserNavState) => {
      listener(payload);
    };
    ipcRenderer.on("omp-desktop:browser-nav-state", wrapped);
    return () => {
      ipcRenderer.removeListener("omp-desktop:browser-nav-state", wrapped);
    };
  },
  onOpenBrowserTab: (listener: (url: string) => void) => {
    const wrapped = (_ev: Electron.IpcRendererEvent, url: string) => {
      listener(url);
    };
    ipcRenderer.on("omp-desktop:open-browser-tab", wrapped);
    return () => {
      ipcRenderer.removeListener("omp-desktop:open-browser-tab", wrapped);
    };
  },
  onBlockedNavigation: (listener: (event: BlockedNavigationEvent) => void) => {
    const wrapped = (_ev: Electron.IpcRendererEvent, payload: BlockedNavigationEvent) => {
      listener(payload);
    };
    ipcRenderer.on("omp-desktop:blocked-navigation", wrapped);
    return () => {
      ipcRenderer.removeListener("omp-desktop:blocked-navigation", wrapped);
    };
  },
  onHostOpenPreview: (listener: (event: HostOpenPreviewEvent) => void) => {
    const wrapped = (_ev: Electron.IpcRendererEvent, payload: HostOpenPreviewEvent) => {
      listener(payload);
    };
    ipcRenderer.on("omp-desktop:host-open-preview", wrapped);
    return () => {
      ipcRenderer.removeListener("omp-desktop:host-open-preview", wrapped);
    };
  },
};

contextBridge.exposeInMainWorld("ompDesktop", bridge);
