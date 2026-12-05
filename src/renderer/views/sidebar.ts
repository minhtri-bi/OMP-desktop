import { getActiveChat, type ShellContext } from "../state/shell-state";

export function renderWorkspaces(ctx: ShellContext): void {
  const { state, els, api } = ctx;
  els.workspaceListEl.innerHTML = "";
  const hasActiveWorkspace = Boolean(
    state.activeWorkspaceId && state.workspaces.some((w) => w.workspaceId === state.activeWorkspaceId),
  );
  if (hasActiveWorkspace) {
    els.newProjectChatBtn.classList.remove("hidden");
    els.newWorktreeBtn.classList.remove("hidden");
  } else {
    els.newProjectChatBtn.classList.add("hidden");
    els.newWorktreeBtn.classList.add("hidden");
  }
  for (const ws of state.workspaces) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `nav-item${ws.workspaceId === state.activeWorkspaceId ? " active" : ""}`;
    btn.dataset.testid = `workspace-item-${ws.workspaceId}`;
    btn.title = ws.workspaceRoot;

    const label = document.createElement("span");
    label.textContent = ws.displayName;
    const tag = document.createElement("span");
    tag.className = "nav-item-meta";
    tag.textContent = "folder";
    btn.append(label, tag);

    btn.addEventListener("click", async () => {
      // Switching the visible sidebar project NEVER mutates the active chat's recorded workspace!
      state.activeWorkspaceId = ws.workspaceId;
      void api.syncUiState({ activeWorkspaceId: state.activeWorkspaceId });
      ctx.renderWorkspaces();
      await ctx.renderFileTree();
    });
    els.workspaceListEl.append(btn);
  }
}

export function renderChatList(ctx: ShellContext): void {
  const { state, els, api } = ctx;
  els.chatListEl.innerHTML = "";
  for (const chat of state.chats) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `nav-item${chat.chatId === state.activeChatId ? " active" : ""}`;
    btn.dataset.testid = `chat-item-${chat.chatId}`;

    const labelWrap = document.createElement("span");
    labelWrap.className = "chat-item-label-group";

    const label = document.createElement("span");
    label.className = "chat-item-title";
    label.textContent = chat.title;

    const scopeSub = document.createElement("span");
    scopeSub.className = "nav-item-meta";
    scopeSub.textContent =
      chat.owningBinding.kind === "project"
        ? chat.owningBinding.workspaceDisplayName
        : "standalone";
    labelWrap.append(label, scopeSub);

    const pendingCount = state.pendingDialogsByChatId.get(chat.chatId)?.length ?? 0;
    const isStreaming = state.turnActiveChats.has(chat.chatId);
    const statusKind = pendingCount > 0 ? "approval" : isStreaming ? "streaming" : "idle";
    const statusPill = document.createElement("span");
    statusPill.className = `chat-status-pill status-pill-${statusKind}`;
    statusPill.dataset.testid = `chat-status-${chat.chatId}`;
    statusPill.dataset.chatStatus = statusKind;
    statusPill.textContent =
      statusKind === "approval"
        ? `Approval (${pendingCount})`
        : statusKind === "streaming"
          ? "Streaming"
          : "Idle";

    btn.append(labelWrap, statusPill);

    btn.addEventListener("click", () => {
      const current = getActiveChat(state);
      if (current) {
        current.composerDraft = els.composerInput.value;
        void api.syncUiState({
          activeChatId: chat.chatId,
          draftUpdate: { chatId: current.chatId, draft: current.composerDraft },
        });
      } else {
        void api.syncUiState({ activeChatId: chat.chatId });
      }
      void ctx.switchActiveChat(chat.chatId);
    });
    els.chatListEl.append(btn);
  }
}
