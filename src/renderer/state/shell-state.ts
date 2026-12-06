import type {
  ChatThread,
  ChatWorkspaceBinding,
  DesktopBridgeApi,
  DocxPreviewData,
  LineAnchor,
  OmpApprovalMode,
  OmpDialogRequest,
  OmpQueueSnapshot,
  OmpSlashCommand,
  ResolvedPreviewDescriptor,
  SourceFileContent,
  SpreadsheetPreviewData,
  WorkspaceDescriptor,
  WorkspaceGitDiff,
} from "../../shared/contracts";
import type { OpenUrlPromptItem } from "../dialog-cards";
import type { PdfPreviewController } from "../pdf-viewer";
import type { SourceEditorController } from "../views/source-editor";

declare global {
  interface Window {
    ompDesktop: DesktopBridgeApi;
  }
}

export interface TerminalScrollbackLine {
  stream: "stdout" | "stderr" | "input" | "system";
  text: string;
}

export interface ImageTabAsset {
  mimeType: string;
  byteLength: number;
  blobUrl: string;
  naturalWidth?: number;
  naturalHeight?: number;
}

export interface OpenTab {
  tabKey: string;
  kind:
    | "pdf"
    | "source"
    | "image"
    | "spreadsheet"
    | "docx"
    | "git-diff"
    | "terminal"
    | "html-isolated-browser"
    | "browser";
  title: string;
  descriptor?: ResolvedPreviewDescriptor;
  owningBinding?: ChatWorkspaceBinding;
  sourceData?: SourceFileContent;
  markdownViewMode?: "source" | "preview";
  imageData?: ImageTabAsset;
  imageZoom?: number | "fit";
  spreadsheetData?: SpreadsheetPreviewData;
  activeSheetIndex?: number;
  docxData?: DocxPreviewData;
  gitDiffData?: WorkspaceGitDiff;
  gitRelativePath?: string;
  terminalSessionId?: string | null;
  terminalShellLabel?: string;
  terminalLines?: TerminalScrollbackLine[];
  terminalRunning?: boolean;
  terminalExitCode?: number | null;
  terminalHistory?: string[];
  terminalHistoryIdx?: number;
  terminalLocalhostUrls?: string[];
  draftContent?: string;
  dirty?: boolean;
  saving?: boolean;
  readOnlyReason?: string | null;
  saveConflict?: { diskMtimeMs?: number; message: string } | null;
  recentlySavedAt?: number;
  externallyModified?: boolean;
  pdfBytes?: Uint8Array;
  pdfPage?: number;
  pdfTotalPages?: number;
  pdfZoom?: number;
  browserUrl?: string;
  browserCanGoBack?: boolean;
  browserCanGoForward?: boolean;
  browserIsLoading?: boolean;
  browserDevToolsOpen?: boolean;
  browserProfileLabel?: string;
  browserProfilePath?: string;
  allowExternalNetwork?: boolean;
}

export interface ShellElements {
  workspaceGridEl: HTMLElement;
  previewPaneEl: HTMLElement;
  togglePreviewPaneBtn: HTMLButtonElement;
  collapsePreviewPaneBtn: HTMLButtonElement;
  newWorktreeBtn: HTMLButtonElement;
  chatListEl: HTMLElement;
  newStandaloneChatBtn: HTMLButtonElement;
  newProjectChatBtn: HTMLButtonElement;
  explorerHeadingEl: HTMLElement;
  fileTreeEl: HTMLElement;
  gitRailSectionEl: HTMLElement;
  gitRailHeadingEl: HTMLElement;
  gitChangesCountEl: HTMLElement;
  gitRefreshBtn: HTMLButtonElement;
  gitChangesListEl: HTMLElement;
  activeChatTitleEl: HTMLElement;
  activeChatScopeEl: HTMLElement;
  attachStandaloneBtn: HTMLElement;
  sessionModelPillEl: HTMLElement;
  sessionThinkingPillEl: HTMLElement;
  sessionApprovalPillEl: HTMLElement;
  sessionHostToolsBtn: HTMLButtonElement;
  sessionClearBtn: HTMLButtonElement;
  linkErrorBannerEl: HTMLElement;
  linkErrorCodeEl: HTMLElement;
  linkErrorMessageEl: HTMLElement;
  dismissErrorBtn: HTMLElement;
  onboardingSlotEl: HTMLElement;
  chatTranscriptEl: HTMLElement;
  chatDialogsEl: HTMLElement;
  queuedMessagesBarEl: HTMLElement;
  standaloneAttachmentsEl: HTMLElement;
  slashPopoverEl: HTMLElement;
  composerForm: HTMLFormElement;
  composerInput: HTMLTextAreaElement;
  composerSteerBtn: HTMLButtonElement;
  composerFollowUpBtn: HTMLButtonElement;
  composerAbortBtn: HTMLButtonElement;
  composerSendBtn: HTMLButtonElement;
  tabStripEl: HTMLElement;
  breadcrumbsBarEl: HTMLElement;
  breadcrumbsNavEl: HTMLElement;
  breadcrumbSiblingsEl: HTMLElement;
  previewToolbarEl: HTMLElement;
  previewEmptyEl: HTMLElement;
  sourceConflictBannerEl: HTMLElement;
  sourceViewerEl: HTMLElement;
  mediaPreviewEl: HTMLElement;
  gitDiffViewerEl: HTMLElement;
  terminalViewerEl: HTMLElement;
  pdfViewerEl: HTMLElement;
  pdfCanvasEl: HTMLCanvasElement;
  isolatedViewHostEl: HTMLElement;
  quickSearchBtn: HTMLElement;
  openFolderBtn: HTMLElement;
  newTerminalTabBtn: HTMLButtonElement;
  newBrowserTabBtn: HTMLElement;
  quickSearchModalEl: HTMLElement;
  scopedFolderModalEl: HTMLElement;
  worktreeModalEl: HTMLElement;
  ompSetupModalEl: HTMLElement;
  removeWorkspaceModalEl: HTMLElement;
  runtimeBadgeEl: HTMLElement | null;
}

export interface ShellState {
  workspaces: WorkspaceDescriptor[];
  activeWorkspaceId: string | null;
  chats: ChatThread[];
  activeChatId: string;
  openTabs: OpenTab[];
  activeTabKey: string | null;
  rightPaneOpen: boolean;
  autoOpenRightPaneDepth: number;
  openTabsByChatId: Map<string, OpenTab[]>;
  activeTabKeyByChatId: Map<string, string | null>;
  browserTabCounter: number;
  collapsedWorkspaceIds: Set<string>;
  expandedDirsByWorkspace: Map<string, Set<string>>;
  revealedTreePath: string | null;
  turnActiveChats: Set<string>;
  streamingTextByChatId: Map<string, string>;
  pendingDialogsByChatId: Map<string, OmpDialogRequest[]>;
  pendingOpenUrlByChatId: Map<string, OpenUrlPromptItem>;
  unconfiguredModelChatIds: Set<string>;
  dialogContainerByChatId: Map<string, HTMLElement>;
  sessionMetaByChatId: Map<
    string,
    { modelLabel: string; thinkingLevel: string; approvalMode: OmpApprovalMode }
  >;
  queuedMessagesByChatId: Map<string, OmpQueueSnapshot>;
  hostToolsEnabledByChatId: Set<string>;
  availableCommandsByChatId: Map<string, OmpSlashCommand[]>;
  loadingCommandsChatIds: Set<string>;
  draftSyncTimer: ReturnType<typeof setTimeout> | null;
}

export interface OpenFileReferenceParams {
  chatId: string;
  messageId: string;
  isRestoredMessage: boolean;
  owningBinding: ChatWorkspaceBinding;
  rawTarget: string;
  anchor?: LineAnchor;
  preferSourceView?: boolean;
}

export interface ShellContext {
  api: DesktopBridgeApi;
  state: ShellState;
  els: ShellElements;
  pdfController: PdfPreviewController;
  sourceEditor: SourceEditorController;
  showError: (code: string, message: string) => void;
  clearError: () => void;
  hideSiblingPopover: () => void;
  renderWorkspaces: () => void;
  renderChatList: () => void;
  renderFileTree: () => Promise<void>;
  renderGitRail: () => Promise<void>;
  openGitDiffTab: (
    owningBinding: Extract<ChatWorkspaceBinding, { kind: "project" }>,
    relativePath: string,
  ) => Promise<void>;
  refreshGitDiffTab: (tabKey: string) => Promise<void>;
  insertReviewCommentIntoComposer: (commentText: string) => void;
  renderOnboardingSlot: () => void;
  syncComposerStreamingControls: () => void;
  syncStreamingCardInTranscript: () => void;
  renderChatDialogs: () => void;
  renderSessionControls: () => void;
  renderQueuedMessages: () => void;
  refreshSlashAutocomplete: () => void;
  prefetchAvailableCommands: (chatId: string, options?: { force?: boolean }) => void;
  closeSlashAutocomplete: () => void;
  renderActiveChat: () => void;
  createStandaloneChat: () => Promise<void>;
  createProjectChat: (workspaceId: string) => Promise<void>;
  deleteChat: (chatId: string) => Promise<void>;
  closeRemoveWorkspaceModal: (options?: { restoreIsolatedView?: boolean }) => Promise<void>;
  switchActiveChat: (nextChatId: string) => Promise<void>;
  syncRightPaneLayout: () => void;
  setRightPaneOpen: (open: boolean) => Promise<void>;
  openWorktreeModal: () => Promise<void>;
  closeWorktreeModal: (options?: { restoreIsolatedView?: boolean }) => Promise<void>;
  openOmpSetupModal: () => Promise<void>;
  closeOmpSetupModal: (options?: { restoreIsolatedView?: boolean }) => Promise<void>;
  openFileReference: (params: OpenFileReferenceParams) => Promise<void>;
  openBrowserTab: (initialUrl?: string) => Promise<void>;
  openTerminalTab: () => Promise<void>;
  restartTerminalTab: (tabKey: string) => Promise<void>;
  clearTerminalTab: (tabKey: string) => void;
  killTerminalTab: (tabKey: string) => Promise<void>;
  renderTabStrip: () => void;
  renderBreadcrumbs: (tab: OpenTab) => void;
  renderToolbar: (tab: OpenTab) => void;
  renderConflictBanner: (tab: OpenTab | undefined) => void;
  activateTab: (tabKey: string | null, options?: { revealPane?: boolean }) => Promise<void>;
  closeTab: (tabKey: string) => Promise<void>;
  syncActiveIsolatedViewBounds: () => Promise<void>;
  openQuickSearch: () => Promise<void>;
  closeQuickSearch: (options?: { restoreIsolatedView?: boolean }) => Promise<void>;
  openScopedFolderPopover: (
    owningBinding: Extract<ChatWorkspaceBinding, { kind: "project" }>,
    relativeDir: string,
  ) => Promise<void>;
  closeScopedFolderPopover: (options?: { restoreIsolatedView?: boolean }) => Promise<void>;
  reloadSourceTab: (tabKey: string) => Promise<void>;
  saveSourceTab: (tabKey: string, options?: { forceOverwrite?: boolean }) => Promise<void>;
  revertSourceTab: (tabKey: string) => void;
}

export function createShellState(): ShellState {
  return {
    workspaces: [],
    activeWorkspaceId: null,
    chats: [],
    activeChatId: "",
    openTabs: [],
    activeTabKey: null,
    rightPaneOpen: false,
    autoOpenRightPaneDepth: 0,
    openTabsByChatId: new Map<string, OpenTab[]>(),
    activeTabKeyByChatId: new Map<string, string | null>(),
    browserTabCounter: 0,
    collapsedWorkspaceIds: new Set<string>(),
    expandedDirsByWorkspace: new Map<string, Set<string>>(),
    revealedTreePath: null,
    turnActiveChats: new Set<string>(),
    streamingTextByChatId: new Map<string, string>(),
    pendingDialogsByChatId: new Map<string, OmpDialogRequest[]>(),
    pendingOpenUrlByChatId: new Map<string, OpenUrlPromptItem>(),
    unconfiguredModelChatIds: new Set<string>(),
    dialogContainerByChatId: new Map<string, HTMLElement>(),
    sessionMetaByChatId: new Map(),
    queuedMessagesByChatId: new Map<string, OmpQueueSnapshot>(),
    hostToolsEnabledByChatId: new Set<string>(),
    availableCommandsByChatId: new Map<string, OmpSlashCommand[]>(),
    loadingCommandsChatIds: new Set<string>(),
    draftSyncTimer: null,
  };
}

export function queryShellElements(): ShellElements {
  return {
    workspaceGridEl: document.getElementById("workspace-grid")!,
    previewPaneEl: document.getElementById("preview-pane")!,
    togglePreviewPaneBtn: document.getElementById("toggle-preview-pane-btn") as HTMLButtonElement,
    collapsePreviewPaneBtn: document.getElementById("collapse-preview-pane-btn") as HTMLButtonElement,
    newWorktreeBtn: document.getElementById("new-worktree-btn") as HTMLButtonElement,
    chatListEl: document.getElementById("chat-list")!,
    newStandaloneChatBtn: document.getElementById("new-standalone-chat-btn") as HTMLButtonElement,
    newProjectChatBtn: document.getElementById("new-project-chat-btn") as HTMLButtonElement,
    explorerHeadingEl: document.getElementById("explorer-heading")!,
    fileTreeEl: document.getElementById("file-tree")!,
    gitRailSectionEl: document.getElementById("git-rail-section")!,
    gitRailHeadingEl: document.getElementById("git-rail-heading")!,
    gitChangesCountEl: document.getElementById("git-changes-count")!,
    gitRefreshBtn: document.getElementById("git-refresh-btn") as HTMLButtonElement,
    gitChangesListEl: document.getElementById("git-changes-list")!,
    activeChatTitleEl: document.getElementById("active-chat-title")!,
    activeChatScopeEl: document.getElementById("active-chat-scope")!,
    attachStandaloneBtn: document.getElementById("attach-standalone-btn")!,
    sessionModelPillEl: document.getElementById("session-model-pill")!,
    sessionThinkingPillEl: document.getElementById("session-thinking-pill")!,
    sessionApprovalPillEl: document.getElementById("session-approval-pill")!,
    sessionHostToolsBtn: document.getElementById("session-host-tools-btn") as HTMLButtonElement,
    sessionClearBtn: document.getElementById("session-clear-btn") as HTMLButtonElement,
    linkErrorBannerEl: document.getElementById("link-error-banner")!,
    linkErrorCodeEl: document.getElementById("link-error-code")!,
    linkErrorMessageEl: document.getElementById("link-error-message")!,
    dismissErrorBtn: document.getElementById("dismiss-error-btn")!,
    onboardingSlotEl: document.getElementById("onboarding-slot")!,
    chatTranscriptEl: document.getElementById("chat-transcript")!,
    chatDialogsEl: document.getElementById("chat-dialogs")!,
    queuedMessagesBarEl: document.getElementById("queued-messages-bar")!,
    standaloneAttachmentsEl: document.getElementById("standalone-attachments")!,
    slashPopoverEl: document.getElementById("slash-command-popover")!,
    composerForm: document.getElementById("composer-form") as HTMLFormElement,
    composerInput: document.getElementById("composer-input") as HTMLTextAreaElement,
    composerSteerBtn: document.getElementById("composer-steer-btn") as HTMLButtonElement,
    composerFollowUpBtn: document.getElementById("composer-followup-btn") as HTMLButtonElement,
    composerAbortBtn: document.getElementById("composer-abort-btn") as HTMLButtonElement,
    composerSendBtn: document.getElementById("composer-send-btn") as HTMLButtonElement,
    tabStripEl: document.getElementById("tab-strip")!,
    breadcrumbsBarEl: document.getElementById("breadcrumbs-bar")!,
    breadcrumbsNavEl: document.getElementById("breadcrumbs-nav")!,
    breadcrumbSiblingsEl: document.getElementById("breadcrumb-siblings")!,
    previewToolbarEl: document.getElementById("preview-toolbar")!,
    previewEmptyEl: document.getElementById("preview-empty")!,
    sourceConflictBannerEl: document.getElementById("source-conflict-banner")!,
    sourceViewerEl: document.getElementById("source-viewer")!,
    mediaPreviewEl: document.getElementById("media-preview-viewer")!,
    gitDiffViewerEl: document.getElementById("git-diff-viewer")!,
    terminalViewerEl: document.getElementById("terminal-viewer")!,
    pdfViewerEl: document.getElementById("pdf-viewer")!,
    pdfCanvasEl: document.getElementById("pdf-canvas") as HTMLCanvasElement,
    isolatedViewHostEl: document.getElementById("isolated-view-host")!,
    quickSearchBtn: document.getElementById("quick-search-btn")!,
    openFolderBtn: document.getElementById("open-folder-btn")!,
    newTerminalTabBtn: document.getElementById("new-terminal-tab-btn") as HTMLButtonElement,
    newBrowserTabBtn: document.getElementById("new-browser-tab-btn")!,
    quickSearchModalEl: document.getElementById("quick-search-modal")!,
    scopedFolderModalEl: document.getElementById("scoped-folder-modal")!,
    worktreeModalEl: document.getElementById("worktree-modal")!,
    ompSetupModalEl: document.getElementById("omp-setup-modal")!,
    removeWorkspaceModalEl: document.getElementById("remove-workspace-modal")!,
    runtimeBadgeEl: document.getElementById("runtime-badge"),
  };
}

export function getAllOpenTabs(state: ShellState): OpenTab[] {
  const seen = new Set<OpenTab>();
  const all: OpenTab[] = [];
  for (const tab of state.openTabs) {
    if (!seen.has(tab)) {
      seen.add(tab);
      all.push(tab);
    }
  }
  for (const bucket of state.openTabsByChatId.values()) {
    for (const tab of bucket) {
      if (!seen.has(tab)) {
        seen.add(tab);
        all.push(tab);
      }
    }
  }
  return all;
}

export function getActiveChat(state: ShellState): ChatThread | undefined {
  return state.chats.find((c) => c.chatId === state.activeChatId);
}

export function getActiveWorkspace(state: ShellState): WorkspaceDescriptor | undefined {
  return state.workspaces.find((w) => w.workspaceId === state.activeWorkspaceId);
}

export function getActiveTab(state: ShellState): OpenTab | undefined {
  return state.openTabs.find((t) => t.tabKey === state.activeTabKey);
}

export function resolveTargetWorkspaceForNewChat(state: ShellState): WorkspaceDescriptor | null {
  const activeWs = getActiveWorkspace(state);
  if (activeWs) {
    return activeWs;
  }
  const activeChat = getActiveChat(state);
  if (activeChat && activeChat.owningBinding.kind === "project") {
    const binding = activeChat.owningBinding;
    const bound = state.workspaces.find((w) => w.workspaceId === binding.workspaceId);
    if (bound) {
      return bound;
    }
    return {
      workspaceId: binding.workspaceId,
      workspaceRoot: binding.workspaceRoot,
      displayName: binding.workspaceDisplayName,
    };
  }
  return null;
}

export function chatBelongsToWorkspace(chat: ChatThread, ws: WorkspaceDescriptor): boolean {
  if (chat.owningBinding.kind !== "project") return false;
  const norm = (p: string) => p.replace(/[\\/]+$/, "").toLowerCase();
  return (
    chat.owningBinding.workspaceId === ws.workspaceId ||
    norm(chat.owningBinding.workspaceRoot) === norm(ws.workspaceRoot)
  );
}

export function cancelDraftSyncTimer(state: ShellState): void {
  if (state.draftSyncTimer) {
    clearTimeout(state.draftSyncTimer);
    state.draftSyncTimer = null;
  }
}

export function collectChatOpenTabs(state: ShellState, chatId: string): OpenTab[] {
  const seen = new Set<OpenTab>();
  for (const tab of state.openTabsByChatId.get(chatId) ?? []) {
    seen.add(tab);
  }
  if (state.activeChatId === chatId) {
    for (const tab of state.openTabs) {
      seen.add(tab);
    }
  }
  return Array.from(seen);
}

export function clearChatClientMaps(state: ShellState, chatId: string): void {
  if (state.activeChatId === chatId) {
    cancelDraftSyncTimer(state);
  }
  state.openTabsByChatId.delete(chatId);
  state.activeTabKeyByChatId.delete(chatId);
  state.turnActiveChats.delete(chatId);
  state.streamingTextByChatId.delete(chatId);
  state.pendingDialogsByChatId.delete(chatId);
  state.pendingOpenUrlByChatId.delete(chatId);
  state.unconfiguredModelChatIds.delete(chatId);
  const dialogContainer = state.dialogContainerByChatId.get(chatId);
  if (dialogContainer) {
    dialogContainer.remove();
    state.dialogContainerByChatId.delete(chatId);
  }
  state.sessionMetaByChatId.delete(chatId);
  state.queuedMessagesByChatId.delete(chatId);
  state.hostToolsEnabledByChatId.delete(chatId);
  state.availableCommandsByChatId.delete(chatId);
  state.loadingCommandsChatIds.delete(chatId);
}
