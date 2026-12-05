import type { ChatLinkItem, ChatThread } from "../../shared/contracts";
import { detectLocalhostUrls } from "../../shared/localhost-detector";
import {
  buildNoConfiguredModelCard,
  buildOmpDialogCard,
  buildOpenUrlCard,
} from "../dialog-cards";
import { getActiveChat, type ShellContext } from "../state/shell-state";

export function showError(ctx: ShellContext, code: string, message: string): void {
  ctx.els.linkErrorCodeEl.textContent = code;
  ctx.els.linkErrorMessageEl.textContent = message;
  ctx.els.linkErrorBannerEl.classList.remove("hidden");
}

export function clearError(ctx: ShellContext): void {
  ctx.els.linkErrorBannerEl.classList.add("hidden");
  ctx.els.linkErrorCodeEl.textContent = "";
  ctx.els.linkErrorMessageEl.textContent = "";
}

export function renderOnboardingSlot(ctx: ShellContext): void {
  const { state, els } = ctx;
  els.onboardingSlotEl.innerHTML = "";
  if (!state.unconfiguredModelChatIds.has(state.activeChatId)) {
    return;
  }
  const card = buildNoConfiguredModelCard(() => {
    state.unconfiguredModelChatIds.delete(state.activeChatId);
    renderOnboardingSlot(ctx);
  });
  els.onboardingSlotEl.append(card);
}

export function syncComposerStreamingControls(ctx: ShellContext): void {
  const { state, els } = ctx;
  const isTurnActive = state.turnActiveChats.has(state.activeChatId);
  if (isTurnActive) {
    els.composerAbortBtn.classList.remove("hidden");
    els.composerSteerBtn.classList.remove("hidden");
    els.composerFollowUpBtn.classList.remove("hidden");
    els.composerSendBtn.disabled = true;
    els.sessionClearBtn.disabled = true;
  } else {
    els.composerAbortBtn.classList.add("hidden");
    els.composerSteerBtn.classList.add("hidden");
    els.composerFollowUpBtn.classList.add("hidden");
    els.composerSendBtn.disabled = false;
    els.sessionClearBtn.disabled = false;
  }
}

export function syncStreamingCardInTranscript(ctx: ShellContext): void {
  const { state, els } = ctx;
  const existingCard = els.chatTranscriptEl.querySelector<HTMLElement>(
    '[data-testid="streaming-message-card"]',
  );
  const isTurnActive = state.turnActiveChats.has(state.activeChatId);
  const partialText = state.streamingTextByChatId.get(state.activeChatId);

  if (!isTurnActive && partialText === undefined) {
    existingCard?.remove();
    return;
  }

  let card = existingCard;
  let textEl: HTMLElement | null = card?.querySelector(".streaming-text") ?? null;
  if (!card || !textEl) {
    card = document.createElement("article");
    card.className = "message-card role-assistant streaming-card";
    card.dataset.testid = "streaming-message-card";

    const roleEl = document.createElement("div");
    roleEl.className = "message-role";
    roleEl.textContent = "assistant · streaming";

    textEl = document.createElement("p");
    textEl.className = "message-text streaming-text";
    textEl.dataset.testid = "streaming-message-text";

    card.append(roleEl, textEl);
    els.chatTranscriptEl.append(card);
  }

  textEl.textContent =
    partialText && partialText.length > 0 ? partialText : "Waiting for OMP response...";
  els.chatTranscriptEl.scrollTop = els.chatTranscriptEl.scrollHeight;
}

function reconcileChatDialogContainer(ctx: ShellContext, chatId: string): HTMLElement | null {
  const { state, els, api } = ctx;
  const pendingDialogs = state.pendingDialogsByChatId.get(chatId) ?? [];
  const pendingOpenUrl = state.pendingOpenUrlByChatId.get(chatId);
  let container = state.dialogContainerByChatId.get(chatId) ?? null;

  if (pendingDialogs.length === 0 && !pendingOpenUrl) {
    if (container) {
      container.remove();
      state.dialogContainerByChatId.delete(chatId);
    }
    return null;
  }

  if (!container) {
    container = document.createElement("div");
    container.className = "chat-dialog-group";
    container.dataset.chatId = chatId;
    state.dialogContainerByChatId.set(chatId, container);
    els.chatDialogsEl.append(container);
  }

  // Reconcile open_url card inside this chat's container
  const existingOpenUrlEl = container.querySelector<HTMLElement>('[data-open-url-card="true"]');
  if (!pendingOpenUrl) {
    existingOpenUrlEl?.remove();
  } else if (!existingOpenUrlEl || existingOpenUrlEl.dataset.targetUrl !== pendingOpenUrl.url) {
    existingOpenUrlEl?.remove();
    const urlCard = buildOpenUrlCard(
      pendingOpenUrl,
      async (url) => {
        await ctx.openBrowserTab(url);
      },
      () => {
        state.pendingOpenUrlByChatId.delete(chatId);
        renderChatDialogs(ctx);
      },
    );
    urlCard.dataset.openUrlCard = "true";
    urlCard.dataset.targetUrl = pendingOpenUrl.url;
    container.prepend(urlCard);
  }

  // Reconcile dialog request cards by id so in-progress user typing/focus is preserved across
  // both streaming updates and chat switches.
  const activeIds = new Set(pendingDialogs.map((d) => d.id));
  for (const child of Array.from(container.querySelectorAll<HTMLElement>("[data-dialog-id]"))) {
    if (!activeIds.has(child.dataset.dialogId ?? "")) {
      child.remove();
    }
  }

  for (const req of pendingDialogs) {
    const alreadyMounted = Array.from(container.children).some(
      (el) => (el as HTMLElement).dataset.dialogId === req.id,
    );
    if (alreadyMounted) {
      continue;
    }
    const card = buildOmpDialogCard(
      req,
      async (response) => {
        const res = await api.respondToDialog(chatId, response);
        if (!res.ok) {
          if (res.error) {
            ctx.showError("OMP_DIALOG", res.error);
          }
          return false;
        }
        const remaining = (state.pendingDialogsByChatId.get(chatId) ?? []).filter(
          (item) => item.id !== req.id,
        );
        if (remaining.length > 0) {
          state.pendingDialogsByChatId.set(chatId, remaining);
        } else {
          state.pendingDialogsByChatId.delete(chatId);
        }
        ctx.renderChatList();
        renderChatDialogs(ctx);
        return true;
      },
      chatId,
    );
    card.dataset.dialogId = req.id;
    container.append(card);
  }

  return container;
}

export function renderChatDialogs(ctx: ShellContext): void {
  const { state, els } = ctx;
  // Clean up any stale background chat containers that no longer have pending prompts
  for (const chatId of Array.from(state.dialogContainerByChatId.keys())) {
    if (chatId !== state.activeChatId) {
      const c = reconcileChatDialogContainer(ctx, chatId);
      if (c) {
        c.classList.add("hidden");
      }
    }
  }

  const activeContainer = reconcileChatDialogContainer(ctx, state.activeChatId);
  if (activeContainer) {
    activeContainer.classList.remove("hidden");
    els.chatDialogsEl.classList.remove("hidden");
  } else {
    els.chatDialogsEl.classList.add("hidden");
  }
}

export async function handleChatLinkClick(
  ctx: ShellContext,
  chat: ChatThread,
  messageId: string,
  isRestoredMessage: boolean,
  link: ChatLinkItem,
): Promise<void> {
  if (link.kind === "external-url" || /^https?:\/\//i.test(link.rawTarget)) {
    await ctx.openBrowserTab(link.rawTarget);
    return;
  }

  await ctx.openFileReference({
    chatId: chat.chatId,
    messageId,
    isRestoredMessage,
    owningBinding: chat.owningBinding,
    rawTarget: link.rawTarget,
    anchor: link.anchor,
  });
}

export function renderActiveChat(ctx: ShellContext): void {
  const { state, els } = ctx;
  const chat = getActiveChat(state);
  if (!chat) return;

  els.activeChatTitleEl.textContent = chat.title;
  if (chat.owningBinding.kind === "project") {
    els.activeChatScopeEl.textContent = `Workspace: ${chat.owningBinding.workspaceDisplayName}`;
    els.activeChatScopeEl.classList.remove("standalone");
    els.attachStandaloneBtn.classList.add("hidden");
    els.standaloneAttachmentsEl.classList.add("hidden");
    els.standaloneAttachmentsEl.innerHTML = "";
    els.newTerminalTabBtn.disabled = false;
    els.newTerminalTabBtn.title = `Open terminal in ${chat.owningBinding.workspaceDisplayName}`;
  } else {
    els.activeChatScopeEl.textContent = "Standalone (no project folder)";
    els.activeChatScopeEl.classList.add("standalone");
    els.attachStandaloneBtn.classList.remove("hidden");
    els.standaloneAttachmentsEl.classList.remove("hidden");
    els.standaloneAttachmentsEl.innerHTML = "";
    els.newTerminalTabBtn.disabled = true;
    els.newTerminalTabBtn.title = "Terminal is disabled in standalone chats";
    for (const attached of chat.owningBinding.attachedCanonicalPaths) {
      const pill = document.createElement("span");
      pill.className = "attachment-pill";
      pill.textContent = `Attached: ${attached.split(/[\\/]/).pop() ?? attached}`;
      pill.title = attached;
      els.standaloneAttachmentsEl.append(pill);
    }
  }

  els.composerInput.value = chat.composerDraft;
  renderOnboardingSlot(ctx);
  ctx.renderSessionControls();
  ctx.renderQueuedMessages();
  syncComposerStreamingControls(ctx);
  renderChatDialogs(ctx);

  els.chatTranscriptEl.innerHTML = "";
  for (const msg of chat.messages) {
    const card = document.createElement("article");
    card.className = `message-card role-${msg.role}`;

    const roleEl = document.createElement("div");
    roleEl.className = "message-role";
    roleEl.textContent = msg.isRestoredMessage ? `${msg.role} · restored` : msg.role;

    const textEl = document.createElement("p");
    textEl.className = "message-text";
    textEl.textContent = msg.text;

    card.append(roleEl, textEl);

    if (msg.links && msg.links.length > 0) {
      const chipList = document.createElement("div");
      chipList.className = "chip-list";
      for (const link of msg.links) {
        const isExternalUrl = link.kind === "external-url" || /^https?:\/\//i.test(link.rawTarget);
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = isExternalUrl ? "file-chip external-url-chip" : "file-chip";
        chip.dataset.testid = `chat-link-${link.id}`;
        chip.dataset.linkKind = isExternalUrl ? "external-url" : "file";

        if (isExternalUrl) {
          let hostLabel = link.rawTarget;
          try {
            hostLabel = new URL(link.rawTarget).host || link.rawTarget;
          } catch {
            // keep rawTarget fallback
          }
          // Untrusted-link protection: external web links MUST be visually distinguished from local file chips
          chip.title = `External URL (${hostLabel}): ${link.rawTarget}`;

          const badgeEl = document.createElement("span");
          badgeEl.className = "chip-badge";
          badgeEl.textContent = "WEB";

          const labelEl = document.createElement("span");
          labelEl.textContent = link.label;

          const hostEl = document.createElement("span");
          hostEl.className = "chip-host";
          hostEl.textContent = hostLabel;

          chip.append(badgeEl, labelEl, hostEl);
        } else {
          // Untrusted-link protection: expose true target in tooltip so deceptive labels cannot disguise path
          chip.title = link.anchor
            ? `${link.rawTarget}#L${link.anchor.startLine}${link.anchor.endLine ? `-L${link.anchor.endLine}` : ""}`
            : link.rawTarget;
          chip.textContent = link.label;
        }

        chip.addEventListener("click", async () => {
          await handleChatLinkClick(ctx, chat, msg.messageId, msg.isRestoredMessage, link);
        });
        chipList.append(chip);
      }
      card.append(chipList);
    }

    const localhostUrls = detectLocalhostUrls(msg.text);
    if (localhostUrls.length > 0) {
      const localList = document.createElement("div");
      localList.className = "chip-list";
      localhostUrls.forEach((url, idx) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "file-chip external-url-chip localhost-chip";
        chip.dataset.testid = `localhost-preview-chip-${idx}`;
        chip.title = `Open ${url} in isolated browser tab`;

        const badgeEl = document.createElement("span");
        badgeEl.className = "chip-badge";
        badgeEl.textContent = "LOCAL";

        const labelEl = document.createElement("span");
        labelEl.textContent = url;

        chip.append(badgeEl, labelEl);
        chip.addEventListener("click", () => {
          void ctx.openBrowserTab(url);
        });
        localList.append(chip);
      });
      card.append(localList);
    }

    els.chatTranscriptEl.append(card);
  }

  syncStreamingCardInTranscript(ctx);
  void ctx.renderGitRail();
}

export function insertReviewCommentIntoComposer(ctx: ShellContext, commentText: string): void {
  const { state, els, api } = ctx;
  const chat = getActiveChat(state);
  if (!chat) return;

  const existing = els.composerInput.value;
  const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n\n" : "";
  const nextDraft = `${existing}${separator}${commentText}`;
  els.composerInput.value = nextDraft;
  chat.composerDraft = nextDraft;
  void api.syncUiState({
    draftUpdate: { chatId: chat.chatId, draft: nextDraft },
  });
  els.composerInput.focus();
  els.composerInput.setSelectionRange(nextDraft.length, nextDraft.length);
}
