export * from "./git-contracts";
export * from "./runtime-contracts";
import type {
  BlockedNavigationEvent,
  BrowserActionResult,
  BrowserControlAction,
  BrowserNavState,
  CreateWorktreeRequest,
  TerminalCreateResult,
  TerminalExitEvent,
  TerminalOutputEvent,
  WorkspaceGitDiff,
  WorkspaceGitStatus,
} from "./git-contracts";
import type {
  ClearContextResult,
  CreateWorktreeResult,
  HostOpenPreviewEvent,
  HostToolCallRequest,
  HostToolsToggleResult,
  OmpAvailableCommandsResult,
  OmpDiscoveryResult,
  OmpSavePathResult,
  OpenTabSummary,
  QueueActionResult,
  RuntimeTelemetrySnapshot,
  SessionStateResult,
} from "./runtime-contracts";

export type OmpApprovalMode = "always-ask" | "always-ask-cached" | "write" | "yolo";

export type ChatScope =
  | { kind: "project"; workspaceId: string; canonicalWorkspaceRoot: string }
  | { kind: "standalone"; standaloneCwd: string };

export interface OmpProcessConfig {
  ompExecutablePath: string;
  ompArgsPrefix?: string[];
  scope: ChatScope;
  approvalMode: OmpApprovalMode;
  sessionDir?: string;
  /** Resume the latest session in sessionDir via --continue (defaults to true when sessionDir is set). */
  resumeSession?: boolean;
  agentDirOverride?: string;
  modelOverride?: string;
  /** Explicit opt-in when the UI implements a safe declarative form renderer; defaults to false (auto-cancel forms). */
  supportsFormDialog?: boolean;
  /** Explicit opt-in to enable structured ask dialogs via set_ask_dialog after protocol v2 negotiation. */
  supportsAskDialog?: boolean;
  requireProtocolV2: true;
  shutdownTimeoutMs: number;
}

export interface OmpReadyMetadata {
  ompVersion: string;
  negotiatedProtocolVersion: 2;
  maxFrameBytes: number;
  maxReassembledFrameBytes: number;
  supportsBashExcludeFromContext: boolean;
}

export interface OmpQueueSnapshot {
  steering: string[];
  followUp: string[];
  liveSteered: number;
}

export interface OmpSessionSnapshot {
  sessionId: string;
  sessionFile?: string;
  sessionName?: string;
  model?: { id?: string; name?: string; provider?: string };
  thinkingLevel?: string;
  configuredThinkingLevel?: string;
  approvalMode?: OmpApprovalMode;
  isStreaming: boolean;
  isCompacting: boolean;
  isSettled: boolean;
  messageCount: number;
  queuedMessageCount: number;
  queuedMessages?: OmpQueueSnapshot;
  hasPendingAsyncWork: boolean;
}

export type OmpDialogRequest =
  | {
      id: string;
      method: "confirm";
      title: string;
      message: string;
      timeoutMs?: number;
    }
  | {
      id: string;
      method: "select";
      title: string;
      options: string[];
      optionDetails?: Array<{ description?: string }>;
      initialIndex?: number;
      selectionMarker?: "radio" | "checkbox";
      checkedIndices?: number[];
      markableCount?: number;
      timeoutMs?: number;
    }
  | {
      id: string;
      method: "input" | "editor";
      title: string;
      placeholder?: string;
      secret?: boolean;
      timeoutMs?: number;
    }
  | {
      id: string;
      method: "ask";
      questions: Array<{
        id: string;
        question: string;
        header?: string;
        options: Array<{ label: string; description?: string; preview?: string }>;
        multi?: boolean;
        recommended?: number;
      }>;
      timeoutMs?: number;
    }
  | {
      id: string;
      method: "form";
      rawHtmlForm: string;
      timeoutMs?: number;
    };

export type OmpDialogResponse =
  | { id: string; kind: "confirm"; confirmed: boolean }
  | { id: string; kind: "value"; value: string }
  | {
      id: string;
      kind: "ask";
      answers: Array<{ id: string; selectedOptions: string[]; customInput?: string }>;
    }
  | { id: string; kind: "form"; data: Record<string, string | number | string[]> }
  | { id: string; kind: "cancel"; timedOut?: boolean };

export type OmpAdapterEvent =
  | { type: "ready"; metadata: OmpReadyMetadata }
  | { type: "state"; state: OmpSessionSnapshot }
  | { type: "queue_update"; queue: OmpQueueSnapshot }
  | { type: "config_update"; modelLabel?: string; thinkingLevel?: string }
  | { type: "message_update"; payload: unknown }
  | { type: "message_end"; message: unknown }
  | {
      type: "prompt_result";
      id?: string;
      agentInvoked: boolean;
      status: "completed" | "aborted" | "error";
      error?: string;
      sessionSettled: boolean;
    }
  | { type: "session_settled" }
  | { type: "dialog_request"; request: OmpDialogRequest }
  | { type: "dialog_cancel"; targetId: string }
  | { type: "open_url"; url: string; launchUrl?: string; instructions?: string }
  | { type: "notify"; message: string; level?: string }
  | { type: "available_commands_update"; commands: unknown[] }
  | { type: "host_tool_call"; request: HostToolCallRequest }
  | { type: "host_tool_cancel"; targetId: string }
  | {
      type: "transport_error";
      code:
        | "NO_CONFIGURED_MODEL"
        | "PARSE_ERROR"
        | "CHUNK_PROTOCOL_ERROR"
        | "FRAME_OVERFLOW"
        | "PROCESS_EXITED";
      message: string;
      recoverable: boolean;
    };

export type ChatWorkspaceBinding =
  | {
      kind: "project";
      workspaceId: string;
      workspaceRoot: string;
      workspaceDisplayName: string;
    }
  | {
      kind: "standalone";
      chatId: string;
      attachedCanonicalPaths: string[];
    };

export interface LineAnchor {
  startLine: number;
  endLine?: number;
}

export interface MessageFileLinkRequest {
  chatId: string;
  messageId: string;
  isRestoredMessage: boolean;
  owningBinding: ChatWorkspaceBinding;
  rawTarget: string;
  anchor?: LineAnchor;
  preferSourceView?: boolean;
}

export type PathResolutionErrorCode =
  | "UNSAFE_PATH_SYNTAX"
  | "WORKSPACE_UNAVAILABLE"
  | "MISSING_FILE"
  | "STALE_LINK"
  | "OUT_OF_WORKSPACE"
  | "UNATTACHED_STANDALONE_PATH";

export type PreviewViewerKind =
  | "pdf"
  | "source"
  | "image"
  | "spreadsheet"
  | "docx"
  | "html-isolated-browser"
  | "folder-explorer";

export interface BreadcrumbSegment {
  label: string;
  browsableRelativePath: string | null;
}

export interface ResolvedPreviewDescriptor {
  tabKey: string;
  viewerKind: PreviewViewerKind;
  canonicalPath: string;
  displayPath: string;
  breadcrumbs: BreadcrumbSegment[];
  parentBrowsingAllowed: boolean;
  anchor?: LineAnchor;
  isolatedPreviewUrl?: string;
  workspaceToken?: string;
}

export type PathResolutionResult =
  | { ok: true; descriptor: ResolvedPreviewDescriptor }
  | { ok: false; code: PathResolutionErrorCode; message: string; displayTarget: string };

export interface SourceFileContent {
  canonicalPath: string;
  displayPath: string;
  language: string;
  content: string;
  lineCount: number;
  truncated: boolean;
  isBinary?: boolean;
  byteLength?: number;
  mtimeMs?: number;
  contentHash?: string;
}

export interface ImagePreviewData {
  kind: "image";
  canonicalPath: string;
  displayPath: string;
  mimeType: string;
  bytes: Uint8Array;
  byteLength: number;
}

export interface SpreadsheetSheetData {
  name: string;
  rows: string[][];
  totalRows: number;
  totalCols: number;
  truncatedRows: boolean;
  truncatedCols: boolean;
}

export interface SpreadsheetPreviewData {
  kind: "spreadsheet";
  canonicalPath: string;
  displayPath: string;
  format: "xlsx" | "csv" | "tsv";
  sheets: SpreadsheetSheetData[];
  byteLength: number;
  warning?: string;
}

export type DocxBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list-item"; text: string; ordered: boolean }
  | { kind: "table"; rows: string[][] };

export interface DocxPreviewData {
  kind: "docx";
  canonicalPath: string;
  displayPath: string;
  blocks: DocxBlock[];
  truncated: boolean;
  byteLength: number;
  warning?: string;
}

export type PreviewAssetPayload = ImagePreviewData | SpreadsheetPreviewData | DocxPreviewData;

export interface WriteSourceFileRequest {
  canonicalPath: string;
  owningBinding: ChatWorkspaceBinding;
  content: string;
  expectedMtimeMs?: number;
  expectedContentHash?: string;
  forceOverwrite?: boolean;
}

export type WriteSourceFileErrorCode =
  | "CONFLICT"
  | "OUT_OF_WORKSPACE"
  | "UNSAFE_PATH_SYNTAX"
  | "STANDALONE_READ_ONLY"
  | "FILE_TOO_LARGE"
  | "MISSING_FILE"
  | "WRITE_FAILED";

export type WriteSourceFileResult =
  | {
      ok: true;
      canonicalPath: string;
      mtimeMs: number;
      contentHash: string;
      lineCount: number;
    }
  | {
      ok: false;
      code: WriteSourceFileErrorCode;
      message: string;
      diskMtimeMs?: number;
      diskContentHash?: string;
    };

export interface FolderEntry {
  name: string;
  relativePath: string;
  isDirectory: boolean;
}

export interface WorkspaceSearchEntry {
  name: string;
  relativePath: string;
  isDirectory: boolean;
}

export interface WorkspaceSearchResult {
  workspaceId: string;
  workspaceDisplayName: string;
  entries: WorkspaceSearchEntry[];
  truncated: boolean;
}

export interface WorkspaceFsChangeEvent {
  workspaceId: string;
  /** Normalized workspace-relative POSIX paths; empty array signals a broad rescan. */
  changedRelativePaths: string[];
}

export interface WorkspaceDescriptor {
  workspaceId: string;
  workspaceRoot: string;
  displayName: string;
}

export interface ChatLinkItem {
  id: string;
  label: string;
  rawTarget: string;
  anchor?: LineAnchor;
  kind?: "file" | "external-url";
}

export interface ChatMessage {
  messageId: string;
  role: "user" | "assistant" | "system";
  text: string;
  isRestoredMessage: boolean;
  links?: ChatLinkItem[];
}

export interface ChatThread {
  chatId: string;
  title: string;
  owningBinding: ChatWorkspaceBinding;
  messages: ChatMessage[];
  composerDraft: string;
}

export interface PreviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RuntimeDiagnostics {
  ompStatus: "idle" | "ready" | "no-configured-model" | "error";
  ompVersion: string | null;
  approvalMode: OmpApprovalMode;
  promptRequestCount: number;
  attachmentUploadCount: number;
  lastError: string | null;
}

export interface BootstrapPayload {
  workspaces: WorkspaceDescriptor[];
  activeWorkspaceId: string | null;
  chats: ChatThread[];
  activeChatId: string;
  diagnostics: RuntimeDiagnostics;
}

export interface OpenFolderResult {
  workspace: WorkspaceDescriptor;
  chat: ChatThread;
}

export interface DesktopBridgeApi {
  getBootstrap(): Promise<BootstrapPayload>;
  openFolderDialog(): Promise<OpenFolderResult | null>;
  createProjectChat(workspaceId: string): Promise<ChatThread | null>;
  listDirectory(workspaceRoot: string, relativeDir: string): Promise<FolderEntry[]>;
  searchWorkspaceFiles(workspaceId: string, query: string, limit?: number): Promise<WorkspaceSearchResult | null>;
  getWorkspaceGitStatus(workspaceId: string): Promise<WorkspaceGitStatus | null>;
  getWorkspaceGitDiff(workspaceId: string, relativePath: string): Promise<WorkspaceGitDiff | null>;
  createWorkspaceWorktree(request: CreateWorktreeRequest): Promise<CreateWorktreeResult>;
  createTerminalSession(workspaceId: string, cols?: number, rows?: number): Promise<TerminalCreateResult>;
  writeTerminalInput(sessionId: string, data: string): Promise<{ ok: boolean; error?: string }>;
  resizeTerminal(sessionId: string, cols: number, rows: number): Promise<{ ok: boolean }>;
  killTerminalSession(sessionId: string): Promise<void>;
  resolveAndOpenLink(request: MessageFileLinkRequest): Promise<PathResolutionResult>;
  readSourceFile(canonicalPath: string, owningBinding: ChatWorkspaceBinding): Promise<SourceFileContent>;
  writeSourceFile(request: WriteSourceFileRequest): Promise<WriteSourceFileResult>;
  readPdfBytes(canonicalPath: string, owningBinding: ChatWorkspaceBinding): Promise<Uint8Array>;
  readPreviewAsset(canonicalPath: string, owningBinding: ChatWorkspaceBinding): Promise<PreviewAssetPayload>;
  openIsolatedView(params: {
    tabKey: string;
    kind: "html-preview" | "browser";
    url: string;
    workspaceToken?: string;
    allowExternalNetwork: boolean;
    bounds: PreviewBounds;
  }): Promise<
    | {
        ok: true;
        url: string;
        allowExternalNetwork: boolean;
        profileLabel?: string;
        profilePath?: string;
        canGoBack?: boolean;
        canGoForward?: boolean;
        devToolsOpen?: boolean;
      }
    | { ok: false; error: string }
  >;
  setIsolatedViewBounds(tabKey: string, bounds: PreviewBounds): Promise<void>;
  setIsolatedViewNetworkPolicy(tabKey: string, allowExternalNetwork: boolean): Promise<{ ok: boolean; allowExternalNetwork: boolean }>;
  navigateBrowserView(tabKey: string, url: string): Promise<{ ok: true; url: string } | { ok: false; error: string }>;
  browserControl(tabKey: string, action: BrowserControlAction): Promise<BrowserActionResult>;
  hideIsolatedViews(): Promise<void>;
  closeIsolatedView(tabKey: string): Promise<void>;
  attachStandaloneFileDialog(chatId: string): Promise<string | null>;
  getDiagnostics(): Promise<RuntimeDiagnostics>;
  discoverOmpCli(): Promise<OmpDiscoveryResult>;
  browseOmpExecutable(): Promise<string | null>;
  saveOmpExecutablePath(executablePath: string | null): Promise<OmpSavePathResult>;
  getRuntimeTelemetry(): Promise<RuntimeTelemetrySnapshot>;
  getSessionState(chatId: string): Promise<SessionStateResult>;
  getAvailableCommands(chatId: string): Promise<OmpAvailableCommandsResult>;
  sendPrompt(chatId: string, text: string): Promise<{ ok: boolean; agentInvoked?: boolean; error?: string }>;
  steerPrompt(chatId: string, text: string): Promise<QueueActionResult>;
  followUpPrompt(chatId: string, text: string): Promise<QueueActionResult>;
  removeQueuedMessage(chatId: string, message: string, queue: "steering" | "followUp"): Promise<QueueActionResult>;
  promoteQueuedMessage(chatId: string, message: string): Promise<QueueActionResult>;
  clearContext(chatId: string): Promise<ClearContextResult>;
  setHostToolsEnabled(chatId: string, enabled: boolean): Promise<HostToolsToggleResult>;
  syncOpenTabsSnapshot(chatId: string, tabs: OpenTabSummary[]): Promise<void>;
  abortTurn(chatId: string): Promise<void>;
  respondToDialog(chatId: string, response: OmpDialogResponse): Promise<{ ok: boolean; error?: string }>;
  syncUiState(update: {
    activeWorkspaceId?: string | null;
    activeChatId?: string;
    draftUpdate?: { chatId: string; draft: string };
  }): Promise<void>;
  onChatMessage(listener: (payload: { chatId: string; message: ChatMessage }) => void): () => void;
  onOmpEvent(listener: (event: { chatId: string; event: OmpAdapterEvent }) => void): () => void;
  onWorkspaceFsChanged(listener: (event: WorkspaceFsChangeEvent) => void): () => void;
  onQuickSearchRequested(listener: () => void): () => void;
  onTerminalOutput(listener: (event: TerminalOutputEvent) => void): () => void;
  onTerminalExit(listener: (event: TerminalExitEvent) => void): () => void;
  onBrowserNavState(listener: (state: BrowserNavState) => void): () => void;
  onOpenBrowserTab(listener: (url: string) => void): () => void;
  onBlockedNavigation(listener: (event: BlockedNavigationEvent) => void): () => void;
  onHostOpenPreview(listener: (event: HostOpenPreviewEvent) => void): () => void;
}
