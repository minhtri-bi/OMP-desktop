import { getActiveChat, type ShellContext } from "../state/shell-state";

export function renderWorkspaces(ctx: ShellContext): void {
  const { state, els, api } = ctx;
  els.workspaceListEl.innerHTML = "";
  if (state.activeWorkspaceId && state.workspaces.some((w) => w.workspaceId === state.activeWorkspaceId)) {
    els.newProjectChatBtn.classList.remove("hidden");
  } else {
    els.newProjectChatBtn.classList.add("hidden");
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

    const label = document.createElement("span");
    label.textContent = chat.title;

    const pendingCount = state.pendingDialogsByChatId.get(chat.chatId)?.length ?? 0;
    const meta = document.createElement("span");
    meta.className = pendingCount > 0 ? "nav-item-meta pending-pill" : "nav-item-meta";
    meta.textContent =
      pendingCount > 0
        ? `approval (${pendingCount})`
        : chat.owningBinding.kind === "project"
          ? chat.owningBinding.workspaceDisplayName
          : "standalone";
    btn.append(label, meta);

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
      state.activeChatId = chat.chatId;
      ctx.clearError();
      ctx.renderChatList();
      ctx.renderActiveChat();
    });
    els.chatListEl.append(btn);
  }
}
