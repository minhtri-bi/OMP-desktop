import type { ChatMessage, OmpAdapterEvent } from "../../shared/contracts";
import { extractStreamingUpdateText } from "../../shared/omp-message";
import { applyAvailableCommandsUpdate } from "../views/slash-autocomplete";
import type { ShellContext } from "./shell-state";

export function handleIncomingChatMessage(
  ctx: ShellContext,
  payload: { chatId: string; message: ChatMessage },
): void {
  const targetChat = ctx.state.chats.find((c) => c.chatId === payload.chatId);
  if (!targetChat) {
    return;
  }
  if (!targetChat.messages.some((m) => m.messageId === payload.message.messageId)) {
    targetChat.messages.push(payload.message);
  }
  if (payload.chatId === ctx.state.activeChatId) {
    ctx.renderActiveChat();
  }
}

export function handleIncomingOmpEvent(
  ctx: ShellContext,
  payload: { chatId: string; event: OmpAdapterEvent },
): void {
  const { chatId, event } = payload;
  const { state, els } = ctx;

  if (event.type === "ready") {
    state.unconfiguredModelChatIds.delete(chatId);
    if (els.runtimeBadgeEl) {
      const prefix = els.runtimeBadgeEl.dataset.runtimeKind === "lgbt" ? "LGBT · " : "";
      els.runtimeBadgeEl.textContent = `${prefix}OMP v${event.metadata.ompVersion} · RPC v2 · always-ask`;
    }
    ctx.prefetchAvailableCommands(chatId, { force: true });
    if (chatId === state.activeChatId) {
      ctx.renderOnboardingSlot();
    }
    return;
  }

  if (event.type === "state") {
    const prevMeta = state.sessionMetaByChatId.get(chatId);
    const m = event.state.model;
    const modelLabel =
      m?.provider && m?.id
        ? `${m.provider}/${m.id}`
        : m?.id || m?.name || prevMeta?.modelLabel || "(idle)";
    const thinkingLevel =
      event.state.thinkingLevel ??
      event.state.configuredThinkingLevel ??
      prevMeta?.thinkingLevel ??
      "default";
    const approvalMode = event.state.approvalMode ?? prevMeta?.approvalMode ?? "always-ask";
    state.sessionMetaByChatId.set(chatId, { modelLabel, thinkingLevel, approvalMode });
    if (event.state.queuedMessages) {
      state.queuedMessagesByChatId.set(chatId, event.state.queuedMessages);
    }
    const wasActive = state.turnActiveChats.has(chatId);
    if (event.state.isStreaming) {
      state.turnActiveChats.add(chatId);
    } else if (event.state.isSettled) {
      state.turnActiveChats.delete(chatId);
      state.streamingTextByChatId.delete(chatId);
    }
    if (wasActive !== state.turnActiveChats.has(chatId)) {
      ctx.renderChatList();
    }
    if (chatId === state.activeChatId) {
      ctx.renderSessionControls();
      ctx.renderQueuedMessages();
      ctx.syncStreamingCardInTranscript();
      ctx.syncComposerStreamingControls();
    }
    return;
  }

  if (event.type === "queue_update") {
    state.queuedMessagesByChatId.set(chatId, event.queue);
    if (chatId === state.activeChatId) {
      ctx.renderQueuedMessages();
    }
    return;
  }

  if (event.type === "config_update") {
    const prevMeta = state.sessionMetaByChatId.get(chatId);
    state.sessionMetaByChatId.set(chatId, {
      modelLabel: event.modelLabel ?? prevMeta?.modelLabel ?? "(idle)",
      thinkingLevel: event.thinkingLevel ?? prevMeta?.thinkingLevel ?? "default",
      approvalMode: prevMeta?.approvalMode ?? "always-ask",
    });
    if (chatId === state.activeChatId) {
      ctx.renderSessionControls();
    }
    return;
  }

  if (event.type === "message_update") {
    const wasActive = state.turnActiveChats.has(chatId);
    state.turnActiveChats.add(chatId);
    if (!wasActive) {
      ctx.renderChatList();
    }
    const prev = state.streamingTextByChatId.get(chatId) ?? "";
    const next = extractStreamingUpdateText(event.payload, prev);
    if (next !== null) {
      state.streamingTextByChatId.set(chatId, next);
    }
    if (chatId === state.activeChatId) {
      ctx.syncStreamingCardInTranscript();
      ctx.syncComposerStreamingControls();
    }
    return;
  }

  if (event.type === "message_end") {
    state.streamingTextByChatId.delete(chatId);
    if (chatId === state.activeChatId) {
      ctx.syncStreamingCardInTranscript();
    }
    return;
  }

  if (event.type === "prompt_result") {
    state.streamingTextByChatId.delete(chatId);
    state.turnActiveChats.delete(chatId);
    if (event.status === "aborted" && state.pendingDialogsByChatId.has(chatId)) {
      state.pendingDialogsByChatId.delete(chatId);
      ctx.renderChatDialogs();
    }
    ctx.renderChatList();
    if (chatId === state.activeChatId) {
      ctx.syncStreamingCardInTranscript();
      ctx.syncComposerStreamingControls();
      if (event.status === "error" && event.error) {
        ctx.showError("OMP_PROMPT_ERROR", event.error);
      }
    }
    return;
  }

  if (event.type === "session_settled") {
    state.streamingTextByChatId.delete(chatId);
    state.turnActiveChats.delete(chatId);
    ctx.renderChatList();
    if (chatId === state.activeChatId) {
      ctx.syncStreamingCardInTranscript();
      ctx.syncComposerStreamingControls();
    }
    return;
  }

  if (event.type === "dialog_request") {
    const list = state.pendingDialogsByChatId.get(chatId) ?? [];
    const filtered = list.filter((d) => d.id !== event.request.id);
    filtered.push(event.request);
    state.pendingDialogsByChatId.set(chatId, filtered);
    ctx.renderChatList();
    ctx.renderChatDialogs();
    return;
  }

  if (event.type === "dialog_cancel") {
    const list = state.pendingDialogsByChatId.get(chatId);
    if (list) {
      const remaining = list.filter((d) => d.id !== event.targetId);
      if (remaining.length > 0) {
        state.pendingDialogsByChatId.set(chatId, remaining);
      } else {
        state.pendingDialogsByChatId.delete(chatId);
      }
      ctx.renderChatList();
      ctx.renderChatDialogs();
    }
    return;
  }

  if (event.type === "open_url") {
    const targetUrl = event.launchUrl ?? event.url;
    if (/^https?:\/\//i.test(targetUrl)) {
      state.pendingOpenUrlByChatId.set(chatId, {
        url: targetUrl,
        displayUrl: event.url,
        instructions: event.instructions,
      });
      ctx.renderChatDialogs();
    } else if (chatId === state.activeChatId) {
      ctx.showError("BLOCKED_URL_SCHEME", "OMP requested an unsupported non-HTTP URL scheme.");
    }
    return;
  }

  if (event.type === "notify") {
    if (event.level === "error" && chatId === state.activeChatId) {
      ctx.showError("OMP_NOTIFY", event.message);
    }
    return;
  }

  if (event.type === "available_commands_update") {
    applyAvailableCommandsUpdate(ctx, chatId, event.commands);
    return;
  }

  if (event.type === "transport_error") {
    if (!event.recoverable) {
      state.streamingTextByChatId.delete(chatId);
      state.turnActiveChats.delete(chatId);
      state.pendingDialogsByChatId.delete(chatId);
      ctx.renderChatList();
      ctx.renderChatDialogs();
    }
    if (event.code === "NO_CONFIGURED_MODEL") {
      state.unconfiguredModelChatIds.add(chatId);
      if (chatId === state.activeChatId) {
        ctx.clearError();
        ctx.renderOnboardingSlot();
        ctx.syncStreamingCardInTranscript();
        ctx.syncComposerStreamingControls();
      }
      return;
    }
    if (chatId === state.activeChatId) {
      ctx.syncStreamingCardInTranscript();
      ctx.syncComposerStreamingControls();
      ctx.showError(event.code, event.message);
    }
  }
}
