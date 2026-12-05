import {
  getActiveChat,
  resolveTargetWorkspaceForNewChat,
  type ShellContext,
} from "../state/shell-state";

export async function persistActiveChatDraft(ctx: ShellContext): Promise<void> {
  const { state, els, api } = ctx;
  if (state.draftSyncTimer) {
    clearTimeout(state.draftSyncTimer);
    state.draftSyncTimer = null;
  }
  const current = getActiveChat(state);
  if (current) {
    current.composerDraft = els.composerInput.value;
    await api.syncUiState({
      draftUpdate: { chatId: current.chatId, draft: current.composerDraft },
    });
  }
}

export async function createProjectChat(ctx: ShellContext, workspaceId: string): Promise<void> {
  const { state, els, api } = ctx;
  if (!workspaceId) return;
  await persistActiveChatDraft(ctx);
  const created = await api.createProjectChat(workspaceId);
  if (!created) return;
  if (!state.chats.some((c) => c.chatId === created.chatId)) {
    state.chats.push(created);
  }
  const workspaceChanged =
    state.workspaces.some((w) => w.workspaceId === workspaceId) &&
    state.activeWorkspaceId !== workspaceId;
  if (workspaceChanged) {
    state.activeWorkspaceId = workspaceId;
  }
  await ctx.switchActiveChat(created.chatId);
  if (workspaceChanged) {
    await ctx.renderFileTree();
  }
  els.composerInput.focus();
}

export function renderWorkspaces(ctx: ShellContext): void {
  const { state, els, api } = ctx;
  els.workspaceListEl.replaceChildren();
  const hasActiveWorkspace = Boolean(
    state.activeWorkspaceId && state.workspaces.some((w) => w.workspaceId === state.activeWorkspaceId),
  );
  if (hasActiveWorkspace) {
    els.newWorktreeBtn.classList.remove("hidden");
  } else {
    els.newWorktreeBtn.classList.add("hidden");
  }

  const targetChatWorkspace = resolveTargetWorkspaceForNewChat(state);
  if (targetChatWorkspace) {
    els.newProjectChatBtn.classList.remove("hidden");
    els.newProjectChatBtn.disabled = false;
    els.newProjectChatBtn.textContent = "+ New Chat";
    els.newProjectChatBtn.title = `Start a new independent chat in ${targetChatWorkspace.displayName}`;
  } else {
    els.newProjectChatBtn.classList.add("hidden");
    els.newProjectChatBtn.disabled = true;
  }

  for (const ws of state.workspaces) {
    const isActive = ws.workspaceId === state.activeWorkspaceId;
    const row = document.createElement("div");
    row.className = `workspace-row${isActive ? " active" : ""}`;
    row.dataset.testid = `workspace-row-${ws.workspaceId}`;

    const selectBtn = document.createElement("button");
    selectBtn.type = "button";
    selectBtn.className = `nav-item workspace-select-btn${isActive ? " active" : ""}`;
    selectBtn.dataset.testid = `workspace-item-${ws.workspaceId}`;
    selectBtn.title = ws.workspaceRoot;

    const label = document.createElement("span");
    label.className = "workspace-item-label";
    label.textContent = ws.displayName;
    selectBtn.append(label);

    selectBtn.addEventListener("click", async () => {
      // Switching the visible sidebar project NEVER mutates the active chat's recorded workspace!
      state.activeWorkspaceId = ws.workspaceId;
      void api.syncUiState({ activeWorkspaceId: state.activeWorkspaceId });
      ctx.renderWorkspaces();
      await ctx.renderFileTree();
    });

    const newChatBtn = document.createElement("button");
    newChatBtn.type = "button";
    newChatBtn.className = "btn-inline workspace-new-chat-btn";
    newChatBtn.dataset.testid = `workspace-new-chat-${ws.workspaceId}`;
    newChatBtn.title = `Start a new independent chat in ${ws.displayName}`;
    newChatBtn.setAttribute("aria-label", `New chat in ${ws.displayName}`);
    newChatBtn.textContent = "+ Chat";
    newChatBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      await ctx.createProjectChat(ws.workspaceId);
    });

    row.append(selectBtn, newChatBtn);
    els.workspaceListEl.append(row);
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
