import type {
  ChatThread,
  ChatWorkspaceBinding,
  CreateWorktreeErrorCode,
  OmpApprovalMode,
  OmpSessionSnapshot,
  ResolvedPreviewDescriptor,
  WorkspaceDescriptor,
} from "./contracts";

export type CreateWorktreeResult =
  | {
      ok: true;
      workspace: WorkspaceDescriptor;
      chat: ChatThread;
      branch: string;
      worktreePath: string;
    }
  | {
      ok: false;
      code: CreateWorktreeErrorCode;
      message: string;
    };

export type ClearContextResult =
  | { ok: true; droppedCount: number }
  | { ok: false; code?: string; error: string };

export type SessionStateResult =
  | {
      ok: true;
      running: boolean;
      approvalMode: OmpApprovalMode;
      state: OmpSessionSnapshot | null;
    }
  | { ok: false; error: string };

export type QueueActionResult =
  | { ok: true; removed?: boolean; promoted?: boolean }
  | { ok: false; error: string };

export interface HostToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface HostToolCallRequest {
  id: string;
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
}

export interface HostToolResultFrame {
  id: string;
  result: { content: Array<{ type: "text"; text: string }>; details?: Record<string, unknown> };
  isError: boolean;
}

export interface OpenTabSummary {
  tabKey: string;
  kind: string;
  title: string;
  displayPath?: string;
  active: boolean;
}

export interface HostOpenPreviewEvent {
  chatId: string;
  descriptor: ResolvedPreviewDescriptor;
  owningBinding: ChatWorkspaceBinding;
  preferSourceView?: boolean;
}

export type HostToolsToggleResult =
  | { ok: true; enabled: boolean; registeredTools: string[] }
  | { ok: false; error: string };

export type OmpDiscoverySource = "env" | "saved" | "path" | "known-dir" | "none";
export type OmpRuntimeKind = "lgbt" | "omp";

export interface OmpDiscoveryResult {
  found: boolean;
  executablePath: string | null;
  version: string | null;
  source: OmpDiscoverySource;
  savedPath: string | null;
  candidatesChecked: string[];
  runtimeKind?: OmpRuntimeKind;
  argsPrefix?: string[];
  launcherPath?: string | null;
  error?: string;
}

export type OmpSavePathResult =
  | { ok: true; discovery: OmpDiscoveryResult }
  | { ok: false; error: string };

export interface RuntimeTelemetrySnapshot {
  startupDurationMs: number | null;
  mainProcessRssMb: number;
  totalProcessRssMb: number;
  activeIsolatedViews: number;
  hibernatedIsolatedViews: number;
  idleHibernationMs: number;
  budgets: { startupMs: number; ramMb: number };
  withinStartupBudget: boolean;
  withinRamBudget: boolean;
}

export type OmpSlashCommandKind = "command" | "skill" | "extension" | "prompt" | "mcp" | "tool";

export interface OmpSlashCommand {
  name: string; // normalized WITHOUT leading "/"
  description: string;
  kind: OmpSlashCommandKind;
  source?: string;
  argsHint?: string;
}

export interface OmpAvailableCommandsResult {
  ok: boolean;
  commands: OmpSlashCommand[];
  source: "rpc-live" | "rpc-cached" | "fallback";
  error?: string;
}
