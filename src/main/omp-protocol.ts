import type {
  HostToolResultFrame,
  OmpAdapterEvent,
  OmpDialogRequest,
  OmpDialogResponse,
  OmpReadyMetadata,
  OmpSessionSnapshot,
} from "../shared/contracts";

export type ParsedExtensionUiAction =
  | { kind: "event"; event: OmpAdapterEvent }
  | { kind: "cancel-form"; id: string; notifyEvent: OmpAdapterEvent }
  | { kind: "ignore" };

export type ParsedInboundFrameAction =
  | { kind: "state"; state: OmpSessionSnapshot }
  | { kind: "message_update"; event: OmpAdapterEvent }
  | { kind: "message_end"; message: unknown; event: OmpAdapterEvent }
  | { kind: "prompt_result"; event: OmpAdapterEvent }
  | { kind: "session_settled"; event: OmpAdapterEvent }
  | ParsedExtensionUiAction;

export function extractModelLabel(model: unknown): string | undefined {
  if (typeof model === "string" && model.trim()) {
    return model.trim();
  }
  if (!model || typeof model !== "object") {
    return undefined;
  }
  const rec = model as Record<string, unknown>;
  const provider = typeof rec.provider === "string" && rec.provider.trim() ? rec.provider.trim() : "";
  const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : "";
  const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "";
  if (provider && id) return `${provider}/${id}`;
  return id || name || undefined;
}

export function parseReadyMetadata(
  frame: Record<string, unknown>,
): { ok: true; metadata: OmpReadyMetadata } | { ok: false; error: Error } {
  const supported = Array.isArray(frame.supportedProtocolVersions)
    ? (frame.supportedProtocolVersions as number[])
    : [];
  const maxFrameBytes =
    typeof frame.maxFrameBytes === "number" ? frame.maxFrameBytes : 1024 * 1024;
  const maxReassembledFrameBytes =
    typeof frame.maxReassembledFrameBytes === "number"
      ? frame.maxReassembledFrameBytes
      : 64 * 1024 * 1024;

  if (!supported.includes(2)) {
    return {
      ok: false,
      error: new Error("OMP runtime does not advertise RPC protocol v2."),
    };
  }

  return {
    ok: true,
    metadata: {
      ompVersion: typeof frame.version === "string" ? frame.version : "19.4.4",
      negotiatedProtocolVersion: 2,
      maxFrameBytes,
      maxReassembledFrameBytes,
      supportsBashExcludeFromContext: frame.supportsBashExcludeFromContext === true,
    },
  };
}

export function parseExtensionUiRequestFrame(
  frame: Record<string, unknown>,
  supportsFormDialog: boolean,
): ParsedExtensionUiAction {
  const id = typeof frame.id === "string" ? frame.id : "";
  const method = typeof frame.method === "string" ? frame.method : "";

  if (method === "cancel" && typeof frame.targetId === "string") {
    return { kind: "event", event: { type: "dialog_cancel", targetId: frame.targetId } };
  }
  if (method === "open_url" && typeof frame.url === "string") {
    return {
      kind: "event",
      event: {
        type: "open_url",
        url: frame.url,
        launchUrl: typeof frame.launchUrl === "string" ? frame.launchUrl : undefined,
        instructions: typeof frame.instructions === "string" ? frame.instructions : undefined,
      },
    };
  }
  if (method === "notify" && typeof frame.message === "string") {
    return {
      kind: "event",
      event: {
        type: "notify",
        message: frame.message,
        level: typeof frame.level === "string" ? frame.level : undefined,
      },
    };
  }

  if (!id) {
    return { kind: "ignore" };
  }

  // Security invariant: never inject raw form HTML into the desktop shell; always cancel unless a safe declarative form renderer is explicitly enabled.
  if (method === "form") {
    if (!supportsFormDialog) {
      return {
        kind: "cancel-form",
        id,
        notifyEvent: {
          type: "notify",
          message: "Cancelled unsupported OMP HTML form dialog to prevent turn stall.",
          level: "warning",
        },
      };
    }
    const request: OmpDialogRequest = {
      id,
      method: "form",
      rawHtmlForm: typeof frame.html === "string" ? frame.html : "",
      timeoutMs: typeof frame.timeout === "number" ? frame.timeout : undefined,
    };
    return { kind: "event", event: { type: "dialog_request", request } };
  }

  if (method === "confirm") {
    return {
      kind: "event",
      event: {
        type: "dialog_request",
        request: {
          id,
          method: "confirm",
          title: String(frame.title ?? "Confirm"),
          message: String(frame.message ?? ""),
          timeoutMs: typeof frame.timeout === "number" ? frame.timeout : undefined,
        },
      },
    };
  }

  if (method === "select" && Array.isArray(frame.options)) {
    return {
      kind: "event",
      event: {
        type: "dialog_request",
        request: {
          id,
          method: "select",
          title: String(frame.title ?? "Select"),
          options: frame.options.map(String),
          optionDetails: Array.isArray(frame.optionDetails)
            ? (frame.optionDetails as Array<{ description?: string }>)
            : undefined,
          initialIndex: typeof frame.initialIndex === "number" ? frame.initialIndex : undefined,
          selectionMarker:
            frame.selectionMarker === "radio" || frame.selectionMarker === "checkbox"
              ? frame.selectionMarker
              : undefined,
          checkedIndices: Array.isArray(frame.checkedIndices)
            ? (frame.checkedIndices as number[])
            : undefined,
          markableCount: typeof frame.markableCount === "number" ? frame.markableCount : undefined,
          timeoutMs: typeof frame.timeout === "number" ? frame.timeout : undefined,
        },
      },
    };
  }

  if (method === "input" || method === "editor") {
    return {
      kind: "event",
      event: {
        type: "dialog_request",
        request: {
          id,
          method,
          title: String(frame.title ?? "Input"),
          placeholder: typeof frame.placeholder === "string" ? frame.placeholder : undefined,
          secret: frame.secret === true,
          timeoutMs: typeof frame.timeout === "number" ? frame.timeout : undefined,
        },
      },
    };
  }

  if (method === "ask" && Array.isArray(frame.questions)) {
    return {
      kind: "event",
      event: {
        type: "dialog_request",
        request: {
          id,
          method: "ask",
          questions: frame.questions as Extract<OmpDialogRequest, { method: "ask" }>["questions"],
          timeoutMs: typeof frame.timeout === "number" ? frame.timeout : undefined,
        },
      },
    };
  }

  return { kind: "ignore" };
}

export function parseInboundEventFrame(
  frame: Record<string, unknown>,
  supportsFormDialog: boolean,
): ParsedInboundFrameAction {
  const type = frame.type;

  if (type === "state" && frame.state && typeof frame.state === "object") {
    return { kind: "state", state: frame.state as OmpSessionSnapshot };
  }

  if (type === "queue_update") {
    const steering = Array.isArray(frame.steering) ? frame.steering.map(String) : [];
    const followUp = Array.isArray(frame.followUp) ? frame.followUp.map(String) : [];
    const liveSteered =
      typeof frame.liveSteered === "number" && Number.isFinite(frame.liveSteered)
        ? Math.max(0, Math.floor(frame.liveSteered))
        : 0;
    return {
      kind: "event",
      event: { type: "queue_update", queue: { steering, followUp, liveSteered } },
    };
  }

  if (type === "config_update") {
    return {
      kind: "event",
      event: {
        type: "config_update",
        modelLabel: extractModelLabel(frame.model),
        thinkingLevel: typeof frame.thinkingLevel === "string" ? frame.thinkingLevel : undefined,
      },
    };
  }

  if (type === "message_update") {
    return { kind: "message_update", event: { type: "message_update", payload: frame } };
  }

  if (type === "message_end") {
    const message = frame.message ?? frame;
    return { kind: "message_end", message, event: { type: "message_end", message } };
  }

  if (type === "prompt_result") {
    return {
      kind: "prompt_result",
      event: {
        type: "prompt_result",
        id: typeof frame.id === "string" ? frame.id : undefined,
        agentInvoked: frame.agentInvoked === true,
        status:
          frame.status === "aborted" || frame.status === "error"
            ? frame.status
            : "completed",
        error: typeof frame.error === "string" ? frame.error : undefined,
        sessionSettled: frame.sessionSettled === true,
      },
    };
  }

  if (type === "session_settled") {
    return { kind: "session_settled", event: { type: "session_settled" } };
  }

  if (type === "available_commands_update" && Array.isArray(frame.commands)) {
    return {
      kind: "event",
      event: { type: "available_commands_update", commands: frame.commands },
    };
  }

  if (type === "rpc_frame_error") {
    return {
      kind: "event",
      event: {
        type: "transport_error",
        code: "FRAME_OVERFLOW",
        message: String(frame.error ?? "OMP frame exceeded transport limit."),
        recoverable: true,
      },
    };
  }

  if (type === "extension_ui_request") {
    return parseExtensionUiRequestFrame(frame, supportsFormDialog);
  }

  if (type === "host_tool_call" && typeof frame.id === "string" && typeof frame.toolName === "string") {
    const rawArgs =
      frame.arguments && typeof frame.arguments === "object" && !Array.isArray(frame.arguments)
        ? (frame.arguments as Record<string, unknown>)
        : {};
    return {
      kind: "event",
      event: {
        type: "host_tool_call",
        request: {
          id: frame.id,
          toolCallId: typeof frame.toolCallId === "string" ? frame.toolCallId : frame.id,
          toolName: frame.toolName,
          arguments: rawArgs,
        },
      },
    };
  }

  if (type === "host_tool_cancel" && typeof frame.targetId === "string") {
    return { kind: "event", event: { type: "host_tool_cancel", targetId: frame.targetId } };
  }

  return { kind: "ignore" };
}

export function serializeDialogResponseFrame(
  response: OmpDialogResponse,
): Record<string, unknown> {
  if (response.kind === "confirm") {
    return {
      type: "extension_ui_response",
      id: response.id,
      confirmed: response.confirmed,
    };
  }
  if (response.kind === "value") {
    return {
      type: "extension_ui_response",
      id: response.id,
      value: response.value,
    };
  }
  if (response.kind === "ask") {
    return {
      type: "extension_ui_response",
      id: response.id,
      answers: response.answers,
    };
  }
  if (response.kind === "form") {
    return {
      type: "extension_ui_response",
      id: response.id,
      data: response.data,
    };
  }
  return {
    type: "extension_ui_response",
    id: response.id,
    cancelled: true,
    ...(response.timedOut ? { timedOut: true } : {}),
  };
}

export function serializeHostToolResultFrame(frame: HostToolResultFrame): Record<string, unknown> {
  return {
    type: "host_tool_result",
    id: frame.id,
    result: frame.result,
    isError: frame.isError,
  };
}
