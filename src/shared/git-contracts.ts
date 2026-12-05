export type GitFileStatusKind = "modified" | "added" | "deleted" | "renamed" | "untracked";

export interface WorkspaceGitChangedFile {
  relativePath: string;
  previousPath?: string;
  status: GitFileStatusKind;
  statusCode: string;
  staged: boolean;
  unstaged: boolean;
}

export interface WorkspaceGitStatus {
  workspaceId: string;
  workspaceDisplayName: string;
  isGitRepo: boolean;
  branch: string | null;
  entries: WorkspaceGitChangedFile[];
  truncated: boolean;
}

export interface GitDiffLine {
  kind: "context" | "add" | "del" | "meta";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface GitDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: GitDiffLine[];
}

export interface WorkspaceGitDiff {
  workspaceId: string;
  workspaceDisplayName: string;
  relativePath: string;
  status: GitFileStatusKind | "clean";
  isBinary: boolean;
  truncated: boolean;
  additions: number;
  deletions: number;
  hunks: GitDiffHunk[];
  error?: string;
}

export type TerminalCreateErrorCode =
  | "OUT_OF_WORKSPACE"
  | "STANDALONE_DISABLED"
  | "SESSION_LIMIT_REACHED"
  | "JOB_SUPERVISION_FAILED"
  | "SPAWN_FAILED";

export type TerminalCreateResult =
  | {
      ok: true;
      sessionId: string;
      workspaceId: string;
      workspaceDisplayName: string;
      canonicalCwd: string;
      shellLabel: string;
    }
  | {
      ok: false;
      code: TerminalCreateErrorCode;
      message: string;
    };

export interface TerminalOutputEvent {
  sessionId: string;
  stream: "stdout" | "stderr";
  data: string;
}

export interface TerminalExitEvent {
  sessionId: string;
  exitCode: number | null;
  signal: string | null;
}

export interface CreateWorktreeRequest {
  workspaceId: string;
  name: string;
  branchName?: string;
}

export type CreateWorktreeErrorCode =
  | "OUT_OF_WORKSPACE"
  | "NOT_GIT_REPO"
  | "INVALID_NAME"
  | "ALREADY_EXISTS"
  | "UNBORN_HEAD"
  | "GIT_FAILED";

export interface BrowserNavState {
  tabKey: string;
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  isLoading: boolean;
  devToolsOpen: boolean;
  profileLabel: string;
  profilePath: string;
}

export type BrowserControlAction = "back" | "forward" | "reload" | "toggle-devtools";

export type BrowserActionResult =
  | { ok: true; state: BrowserNavState }
  | { ok: false; error: string };

export interface BlockedNavigationEvent {
  tabKey: string;
  url: string;
  reason: string;
}
