import type { ChatThread, WorkspaceDescriptor } from "../../shared/contracts";
import {
  getActiveChat,
  resolveTargetWorkspaceForNewChat,
  type ShellContext,
} from "../state/shell-state";

function normalizeRootKey(rootPath: string): string {
  return rootPath.replace(/[\\/]+$/, "").toLowerCase();
}

function buildStatusPill(ctx: ShellContext, chat: ChatThread): HTMLSpanElement {
  const { state } = ctx;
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
  return statusPill;
}

function bindChatSwitchClick(ctx: ShellContext, btn: HTMLButtonElement, chat: ChatThread): void {
  const { state, els, api } = ctx;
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
}

function createDirectChatNode(ctx: ShellContext, chat: ChatThread): HTMLButtonElement {
  const { state } = ctx;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.role = "treeitem";
  btn.className = `nav-item chat-tree-direct-item${chat.chatId === state.activeChatId ? " active" : ""}`;
  btn.dataset.testid = `chat-item-${chat.chatId}`;

  const left = document.createElement("span");
  left.className = "chat-tree-item-main";

  const icon = document.createElement("span");
  icon.className = "chat-tree-node-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "◇";

  const labelWrap = document.createElement("span");
  labelWrap.className = "chat-item-label-group";

  const label = document.createElement("span");
  label.className = "chat-item-title";
  label.textContent = chat.title;

  const scopeSub = document.createElement("span");
  scopeSub.className = "nav-item-meta";
  scopeSub.textContent =
    chat.owningBinding.kind === "project" ? chat.owningBinding.workspaceDisplayName : "direct";

  labelWrap.append(label, scopeSub);
  left.append(icon, labelWrap);

  btn.append(left, buildStatusPill(ctx, chat));
  bindChatSwitchClick(ctx, btn, chat);
  return btn;
}

function createChildChatNode(ctx: ShellContext, chat: ChatThread): HTMLButtonElement {
  const { state } = ctx;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.role = "treeitem";
  btn.className = `nav-item chat-tree-child-item${chat.chatId === state.activeChatId ? " active" : ""}`;
  btn.dataset.testid = `chat-item-${chat.chatId}`;
  btn.title = chat.title;

  const label = document.createElement("span");
  label.className = "chat-item-title";
  label.textContent = chat.title;

  btn.append(label, buildStatusPill(ctx, chat));
  bindChatSwitchClick(ctx, btn, chat);
  return btn;
}

function createFolderBranchNode(
  ctx: ShellContext,
  ws: WorkspaceDescriptor,
  childChats: ChatThread[],
): HTMLDivElement {
  const { state, api } = ctx;
  const isActiveWorkspace = ws.workspaceId === state.activeWorkspaceId;
  const isCollapsed = state.collapsedWorkspaceIds.has(ws.workspaceId);

  const branch = document.createElement("div");
  branch.className = "chat-tree-branch";
  branch.role = "treeitem";
  branch.setAttribute("aria-expanded", String(!isCollapsed));
  branch.dataset.testid = `chat-tree-branch-${ws.workspaceId}`;

  const row = document.createElement("div");
  row.className = `workspace-row chat-tree-folder-row${isActiveWorkspace ? " active" : ""}`;
  row.dataset.testid = `workspace-row-${ws.workspaceId}`;

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "chat-tree-toggle-btn";
  toggleBtn.dataset.testid = `workspace-toggle-${ws.workspaceId}`;
  toggleBtn.setAttribute("aria-label", `Toggle ${ws.displayName} chats`);
  toggleBtn.setAttribute("aria-expanded", String(!isCollapsed));
  toggleBtn.textContent = isCollapsed ? "▸" : "▾";
  toggleBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (state.collapsedWorkspaceIds.has(ws.workspaceId)) {
      state.collapsedWorkspaceIds.delete(ws.workspaceId);
    } else {
      state.collapsedWorkspaceIds.add(ws.workspaceId);
    }
    renderChatTree(ctx);
  });

  const selectBtn = document.createElement("button");
  selectBtn.type = "button";
  selectBtn.className = `nav-item workspace-select-btn chat-tree-folder-btn${isActiveWorkspace ? " active" : ""}`;
  selectBtn.dataset.testid = `workspace-item-${ws.workspaceId}`;
  selectBtn.title = ws.workspaceRoot;

  const folderMain = document.createElement("span");
  folderMain.className = "chat-tree-folder-main";

  const label = document.createElement("span");
  label.className = "workspace-item-label";
  label.textContent = ws.displayName;
  folderMain.append(label);

  if (childChats.length > 0) {
    const count = document.createElement("span");
    count.className = "chat-tree-count";
    count.textContent = String(childChats.length);
    folderMain.append(count);
  }
  selectBtn.append(folderMain);

  selectBtn.addEventListener("click", async () => {
    // Switching the visible sidebar project NEVER mutates the active chat's recorded workspace!
    state.activeWorkspaceId = ws.workspaceId;
    void api.syncUiState({ activeWorkspaceId: state.activeWorkspaceId });
    renderChatTree(ctx);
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

  row.append(toggleBtn, selectBtn, newChatBtn);
  branch.append(row);

  const childrenGroup = document.createElement("div");
  childrenGroup.className = `chat-tree-children${isCollapsed ? " hidden" : ""}`;
  childrenGroup.role = "group";
  childrenGroup.dataset.testid = `workspace-chats-${ws.workspaceId}`;

  if (childChats.length === 0) {
    const emptyHint = document.createElement("div");
    emptyHint.className = "chat-tree-empty";
    emptyHint.textContent = "No chats yet";
    childrenGroup.append(emptyHint);
  } else {
    for (const chat of childChats) {
      childrenGroup.append(createChildChatNode(ctx, chat));
    }
  }

  branch.append(childrenGroup);
  return branch;
}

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
  state.collapsedWorkspaceIds.delete(workspaceId);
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

export function renderChatTree(ctx: ShellContext): void {
  const { state, els } = ctx;
  const hasActiveWorkspace = Boolean(
    state.activeWorkspaceId &&
      state.workspaces.some((w) => w.workspaceId === state.activeWorkspaceId),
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

  els.chatListEl.replaceChildren();
  const placedChatIds = new Set<string>();

  // 1. Direct / Standalone chats at top level of the tree
  for (const chat of state.chats) {
    if (chat.owningBinding.kind === "standalone") {
      placedChatIds.add(chat.chatId);
      els.chatListEl.append(createDirectChatNode(ctx, chat));
    }
  }

  // 2. Folder branches with nested child chats underneath each folder
  for (const ws of state.workspaces) {
    const wsRootKey = normalizeRootKey(ws.workspaceRoot);
    const childChats: ChatThread[] = [];
    for (const chat of state.chats) {
      if (placedChatIds.has(chat.chatId) || chat.owningBinding.kind !== "project") {
        continue;
      }
      if (
        chat.owningBinding.workspaceId === ws.workspaceId ||
        normalizeRootKey(chat.owningBinding.workspaceRoot) === wsRootKey
      ) {
        placedChatIds.add(chat.chatId);
        childChats.push(chat);
      }
    }
    els.chatListEl.append(createFolderBranchNode(ctx, ws, childChats));
  }

  // 3. Orphan project chats whose workspace isn't currently registered
  for (const chat of state.chats) {
    if (!placedChatIds.has(chat.chatId)) {
      placedChatIds.add(chat.chatId);
      els.chatListEl.append(createDirectChatNode(ctx, chat));
    }
  }
}

export function renderWorkspaces(ctx: ShellContext): void {
  renderChatTree(ctx);
}

export function renderChatList(ctx: ShellContext): void {
  renderChatTree(ctx);
}
