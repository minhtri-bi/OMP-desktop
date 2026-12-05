import type {
  ChatWorkspaceBinding,
  HostOpenPreviewEvent,
  HostToolCallRequest,
  HostToolDefinition,
  HostToolResultFrame,
  HostToolsToggleResult,
  LineAnchor,
  OpenTabSummary,
} from "../shared/contracts";
import type { OmpRuntimeAdapter } from "./omp-adapter";
import { resolveMessageFileLink } from "./path-resolver";

export const DESKTOP_HOST_TOOL_DEFINITIONS: HostToolDefinition[] = [
  {
    name: "desktop_open_preview",
    label: "Open Desktop Preview",
    description:
      "Open or focus a workspace-contained file or folder in the OMP Desktop right-hand preview pane.",
    parameters: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Workspace-relative or workspace-contained path to open.",
        },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
        preferSourceView: { type: "boolean" },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "desktop_list_open_tabs",
    label: "List Desktop Open Tabs",
    description: "List the preview tabs currently open in the calling chat's right-hand pane.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

function errorFrame(
  id: string,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): HostToolResultFrame {
  return {
    id,
    isError: true,
    result: {
      content: [{ type: "text", text: `${code}: ${message}` }],
      details: { ok: false, code, ...(extra ?? {}) },
    },
  };
}

function parseAnchor(args: Record<string, unknown>): LineAnchor | undefined {
  const startRaw = args.startLine;
  if (typeof startRaw !== "number" || !Number.isInteger(startRaw) || startRaw < 1) {
    return undefined;
  }
  const endRaw = args.endLine;
  if (typeof endRaw === "number" && Number.isInteger(endRaw) && endRaw >= startRaw) {
    return { startLine: startRaw, endLine: endRaw };
  }
  return { startLine: startRaw };
}

export function executeDesktopHostToolCall(params: {
  chatId: string;
  hostToolsEnabled: boolean;
  owningBinding?: ChatWorkspaceBinding;
  request: HostToolCallRequest;
  openTabs: readonly OpenTabSummary[];
  onOpenPreview?: (event: HostOpenPreviewEvent) => void;
}): HostToolResultFrame {
  const { chatId, hostToolsEnabled, owningBinding, request, openTabs, onOpenPreview } = params;

  if (!hostToolsEnabled) {
    return errorFrame(
      request.id,
      "HOST_TOOLS_DISABLED",
      "Desktop host tools are disabled for this chat. Enable Host Tools in OMP Desktop first.",
    );
  }

  if (request.toolName === "desktop_list_open_tabs") {
    const tabs = openTabs.map((t) => ({
      tabKey: t.tabKey,
      kind: t.kind,
      title: t.title,
      ...(t.displayPath ? { displayPath: t.displayPath } : {}),
      active: t.active,
    }));
    return {
      id: request.id,
      isError: false,
      result: {
        content: [{ type: "text", text: JSON.stringify(tabs) }],
        details: { ok: true, tabs },
      },
    };
  }

  if (request.toolName === "desktop_open_preview") {
    if (!owningBinding) {
      return errorFrame(request.id, "WORKSPACE_UNAVAILABLE", "Chat workspace binding is unavailable.");
    }
    const target = typeof request.arguments.target === "string" ? request.arguments.target.trim() : "";
    if (!target) {
      return errorFrame(request.id, "INVALID_ARGUMENTS", "Missing required string parameter 'target'.");
    }
    const anchor = parseAnchor(request.arguments);
    const preferSourceView = request.arguments.preferSourceView === true;
    const resolved = resolveMessageFileLink({
      chatId,
      messageId: request.toolCallId || request.id,
      isRestoredMessage: false,
      owningBinding,
      rawTarget: target,
      anchor,
      preferSourceView,
    });
    if (!resolved.ok) {
      return errorFrame(request.id, resolved.code, resolved.message, {
        displayTarget: resolved.displayTarget,
      });
    }
    onOpenPreview?.({
      chatId,
      descriptor: resolved.descriptor,
      owningBinding,
      preferSourceView,
    });
    const anchorText = anchor
      ? ` (L${anchor.startLine}${anchor.endLine ? `-L${anchor.endLine}` : ""})`
      : "";
    return {
      id: request.id,
      isError: false,
      result: {
        content: [
          {
            type: "text",
            text: `Opened ${resolved.descriptor.viewerKind} preview for ${resolved.descriptor.displayPath}${anchorText}.`,
          },
        ],
        details: {
          ok: true,
          viewerKind: resolved.descriptor.viewerKind,
          displayPath: resolved.descriptor.displayPath,
          tabKey: resolved.descriptor.tabKey,
        },
      },
    };
  }

  return errorFrame(
    request.id,
    "UNKNOWN_HOST_TOOL",
    `Tool "${request.toolName}" is not in the desktop host-tools allowlist.`,
  );
}

export class HostToolsController {
  private readonly enabledByChatId = new Set<string>();
  private readonly openTabsByChatId = new Map<string, OpenTabSummary[]>();

  constructor(private readonly onOpenPreview: (event: HostOpenPreviewEvent) => void) {}

  isEnabled(chatId: string): boolean {
    return this.enabledByChatId.has(chatId);
  }

  syncOpenTabs(chatId: string, tabs: OpenTabSummary[]): void {
    if (!chatId || !Array.isArray(tabs)) return;
    const safeTabs: OpenTabSummary[] = tabs.slice(0, 64).map((t) => ({
      tabKey: String(t.tabKey ?? ""),
      kind: String(t.kind ?? ""),
      title: String(t.title ?? ""),
      ...(typeof t.displayPath === "string" && t.displayPath ? { displayPath: t.displayPath } : {}),
      active: Boolean(t.active),
    }));
    this.openTabsByChatId.set(chatId, safeTabs);
  }

  getOpenTabs(chatId: string): OpenTabSummary[] {
    return this.openTabsByChatId.get(chatId) ?? [];
  }

  async setEnabled(
    chatId: string,
    enabled: boolean,
    adapter: OmpRuntimeAdapter | null,
  ): Promise<HostToolsToggleResult> {
    if (!chatId) {
      return { ok: false, error: "Unknown chat thread." };
    }
    if (enabled) {
      this.enabledByChatId.add(chatId);
    } else {
      this.enabledByChatId.delete(chatId);
    }
    const desiredTools = enabled ? DESKTOP_HOST_TOOL_DEFINITIONS : [];
    if (adapter && adapter.isRunning()) {
      try {
        const registeredTools = await adapter.setHostTools(desiredTools);
        return { ok: true, enabled, registeredTools };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    return { ok: true, enabled, registeredTools: desiredTools.map((t) => t.name) };
  }

  async registerOnAdapterStart(chatId: string, adapter: OmpRuntimeAdapter): Promise<void> {
    if (!this.enabledByChatId.has(chatId) || !adapter.isRunning()) {
      return;
    }
    try {
      await adapter.setHostTools(DESKTOP_HOST_TOOL_DEFINITIONS);
    } catch {
      // keep session startup resilient if an older runtime rejects set_host_tools
    }
  }

  handleInboundCall(
    chatId: string,
    request: HostToolCallRequest,
    owningBinding: ChatWorkspaceBinding | undefined,
    adapter: OmpRuntimeAdapter,
  ): void {
    const frame = executeDesktopHostToolCall({
      chatId,
      hostToolsEnabled: this.enabledByChatId.has(chatId),
      owningBinding,
      request,
      openTabs: this.getOpenTabs(chatId),
      onOpenPreview: this.onOpenPreview,
    });
    if (adapter.isTransportWritable()) {
      void adapter.respondToHostTool(frame).catch(() => {
        // ignore if transport closed while responding
      });
    }
  }
}
