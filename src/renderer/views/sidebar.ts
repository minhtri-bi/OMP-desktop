import type { ChatThread, WorkspaceDescriptor } from "../../shared/contracts";
import {
  cancelDraftSyncTimer,
  chatBelongsToWorkspace,
  clearChatClientMaps,
  collectChatOpenTabs,
  getActiveChat,
  resolveTargetWorkspaceForNewChat,
  type ShellContext,
} from "../state/shell-state";
import { closeRemoveWorkspaceModal, openRemoveWorkspaceOverlay } from "./a11y-overlay";
import { revokeTabMediaResources } from "./media-preview";

const deletingChatIds = new Set<string>();

function makeBtn(cls: string, testId: string, text?: string, title?: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = cls;
  btn.dataset.testid = testId;
  if (text !== undefined) btn.textContent = text;
  if (title !== undefined) btn.title = title;
  return btn;
}

function makeSpan(cls: string, text?: string): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = cls;
  if (text !== undefined) span.textContent = text;
  return span;
}

function createDeleteBtn(
  testId: string,
  ariaLabel: string,
  title: string,
  onClick: () => void,
  extraClass?: string,
): HTMLButtonElement {
  const cls = extraClass ? `chat-tree-delete-btn ${extraClass}` : "chat-tree-delete-btn";
  const btn = makeBtn(cls, testId, "\u00d7", title);
  btn.setAttribute("aria-label", ariaLabel);
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    onClick();
  });
  return btn;
}

function buildStatusPill(ctx: ShellContext, chat: ChatThread): HTMLSpanElement {
  const pendingCount = ctx.state.pendingDialogsByChatId.get(chat.chatId)?.length ?? 0;
  const isStreaming = ctx.state.turnActiveChats.has(chat.chatId);
  const kind = pendingCount > 0 ? "approval" : isStreaming ? "streaming" : "idle";
  const text = kind === "approval" ? `Approval (${pendingCount})` : kind === "streaming" ? "Streaming" : "Idle";
  const pill = makeSpan(`chat-status-pill status-pill-${kind}`, text);
  pill.dataset.testid = `chat-status-${chat.chatId}`;
  pill.dataset.chatStatus = kind;
  return pill;
}

function bindChatSwitchClick(ctx: ShellContext, btn: HTMLButtonElement, chat: ChatThread): void {
  btn.addEventListener("click", () => {
    const current = getActiveChat(ctx.state);
    if (current) {
      current.composerDraft = ctx.els.composerInput.value;
      void ctx.api.syncUiState({
        activeChatId: chat.chatId,
        draftUpdate: { chatId: current.chatId, draft: current.composerDraft },
      });
    } else {
      void ctx.api.syncUiState({ activeChatId: chat.chatId });
    }
    void ctx.switchActiveChat(chat.chatId);
  });
}

function createChatRowNode(ctx: ShellContext, chat: ChatThread, variant: "direct" | "child"): HTMLDivElement {
  const isDirect = variant === "direct";
  const activeCls = chat.chatId === ctx.state.activeChatId ? " active" : "";

  const row = document.createElement("div");
  row.className = `chat-tree-item-row ${isDirect ? "chat-tree-direct-row" : "chat-tree-child-row"}${activeCls}`;
  row.role = "none";
  row.dataset.testid = `chat-row-${chat.chatId}`;
  if (isDirect) row.dataset.treeLevel = "root";

  const btn = makeBtn(
    `nav-item ${isDirect ? "chat-tree-direct-item" : "chat-tree-child-item"}${activeCls}`,
    `chat-item-${chat.chatId}`,
    undefined,
    chat.title,
  );
  btn.role = "treeitem";
  const label = makeSpan("chat-item-title", chat.title);

  if (isDirect) {
    const left = makeSpan("chat-tree-item-main");
    const icon = makeSpan("chat-tree-node-icon", "\u25c7");
    icon.setAttribute("aria-hidden", "true");
    const labelWrap = makeSpan("chat-item-label-group");
    const scopeText =
      chat.owningBinding.kind === "project" ? chat.owningBinding.workspaceDisplayName : "direct";
    labelWrap.append(label, makeSpan("nav-item-meta", scopeText));
    left.append(icon, labelWrap);
    btn.append(left, buildStatusPill(ctx, chat));
  } else {
    btn.append(label, buildStatusPill(ctx, chat));
  }

  bindChatSwitchClick(ctx, btn, chat);
  const deleteBtn = createDeleteBtn(
    `chat-delete-${chat.chatId}`,
    `Delete ${chat.title}`,
    "Delete chat",
    () => void ctx.deleteChat(chat.chatId),
  );
  row.append(btn, deleteBtn);
  return row;
}

function createFolderBranchNode(
  ctx: ShellContext,
  ws: WorkspaceDescriptor,
  childChats: ChatThread[],
): HTMLDivElement {
  const { state, api } = ctx;
  const isCollapsed = state.collapsedWorkspaceIds.has(ws.workspaceId);
  const activeCls = ws.workspaceId === state.activeWorkspaceId ? " active" : "";

  const branch = document.createElement("div");
  branch.className = "chat-tree-branch";
  branch.role = "treeitem";
  branch.setAttribute("aria-expanded", String(!isCollapsed));
  branch.dataset.testid = `chat-tree-branch-${ws.workspaceId}`;

  const row = document.createElement("div");
  row.className = `workspace-row chat-tree-folder-row${activeCls}`;
  row.dataset.testid = `workspace-row-${ws.workspaceId}`;

  const toggleBtn = makeBtn(
    "chat-tree-toggle-btn",
    `workspace-toggle-${ws.workspaceId}`,
    isCollapsed ? "\u25b8" : "\u25be",
  );
  toggleBtn.setAttribute("aria-label", `Toggle ${ws.displayName} chats`);
  toggleBtn.setAttribute("aria-expanded", String(!isCollapsed));
  toggleBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (state.collapsedWorkspaceIds.has(ws.workspaceId)) state.collapsedWorkspaceIds.delete(ws.workspaceId);
    else state.collapsedWorkspaceIds.add(ws.workspaceId);
    renderChatTree(ctx);
  });

  const selectBtn = makeBtn(
    `nav-item workspace-select-btn chat-tree-folder-btn${activeCls}`,
    `workspace-item-${ws.workspaceId}`,
    undefined,
    ws.workspaceRoot,
  );
  const folderMain = makeSpan("chat-tree-folder-main");
  folderMain.append(makeSpan("workspace-item-label", ws.displayName));
  if (childChats.length > 0) folderMain.append(makeSpan("chat-tree-count", String(childChats.length)));
  selectBtn.append(folderMain);
  selectBtn.addEventListener("click", async () => {
    // Switching the visible sidebar project NEVER mutates the active chat's recorded workspace!
    state.activeWorkspaceId = ws.workspaceId;
    void api.syncUiState({ activeWorkspaceId: state.activeWorkspaceId });
    renderChatTree(ctx);
    await ctx.renderFileTree();
  });

  const newChatBtn = makeBtn(
    "btn-inline workspace-new-chat-btn",
    `workspace-new-chat-${ws.workspaceId}`,
    "+ Chat",
    `Start a new independent chat in ${ws.displayName}`,
  );
  newChatBtn.setAttribute("aria-label", `New chat in ${ws.displayName}`);
  newChatBtn.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    await ctx.createProjectChat(ws.workspaceId);
  });

  const removeBtn = createDeleteBtn(
    `workspace-remove-${ws.workspaceId}`,
    `Remove folder ${ws.displayName}`,
    "Remove folder from workspace list (files on disk are untouched)",
    () => void requestRemoveWorkspace(ctx, ws),
    "workspace-remove-btn",
  );

  row.append(toggleBtn, selectBtn, newChatBtn, removeBtn);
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
      childrenGroup.append(createChatRowNode(ctx, chat, "child"));
    }
  }

  branch.append(childrenGroup);
  return branch;
}

export async function persistActiveChatDraft(ctx: ShellContext): Promise<void> {
  cancelDraftSyncTimer(ctx.state);
  const current = getActiveChat(ctx.state);
  if (current) {
    current.composerDraft = ctx.els.composerInput.value;
    await ctx.api.syncUiState({
      draftUpdate: { chatId: current.chatId, draft: current.composerDraft },
    });
  }
}

export async function createStandaloneChat(ctx: ShellContext): Promise<void> {
  const { state, els, api } = ctx;
  els.newStandaloneChatBtn.disabled = true;
  try {
    await persistActiveChatDraft(ctx);
    const created = await api.createStandaloneChat();
    if (!created) return;
    if (!state.chats.some((c) => c.chatId === created.chatId)) state.chats.push(created);
    await ctx.switchActiveChat(created.chatId);
    els.composerInput.focus();
  } finally {
    els.newStandaloneChatBtn.disabled = false;
  }
}

export async function createProjectChat(ctx: ShellContext, workspaceId: string): Promise<void> {
  const { state, els, api } = ctx;
  if (!workspaceId) return;
  await persistActiveChatDraft(ctx);
  const created = await api.createProjectChat(workspaceId);
  if (!created) return;
  if (!state.chats.some((c) => c.chatId === created.chatId)) state.chats.push(created);
  state.collapsedWorkspaceIds.delete(workspaceId);
  const workspaceChanged =
    state.workspaces.some((w) => w.workspaceId === workspaceId) &&
    state.activeWorkspaceId !== workspaceId;
  if (workspaceChanged) state.activeWorkspaceId = workspaceId;
  await ctx.switchActiveChat(created.chatId);
  if (workspaceChanged) await ctx.renderFileTree();
  els.composerInput.focus();
}

export async function cleanupRemovedChatClientState(ctx: ShellContext, chatId: string): Promise<void> {
  const { state, api } = ctx;
  for (const tab of collectChatOpenTabs(state, chatId)) {
    if (tab.kind === "source") ctx.sourceEditor.disposeTab(tab.tabKey);
    revokeTabMediaResources(tab);
    if (tab.kind === "terminal" && tab.terminalSessionId) {
      await api.killTerminalSession(tab.terminalSessionId).catch(() => {});
    }
    if (tab.kind === "html-isolated-browser" || tab.kind === "browser") {
      await api.closeIsolatedView(tab.tabKey).catch(() => {});
    }
    if (tab.kind === "pdf" && state.activeChatId === chatId && state.activeTabKey === tab.tabKey) {
      await ctx.pdfController.destroy().catch(() => {});
    }
  }
  clearChatClientMaps(state, chatId);
}

async function applyPostRemovalSync(
  ctx: ShellContext,
  removedChatIds: readonly string[],
  next: { chats: ChatThread[]; activeChatId: string; activeWorkspaceId: string | null },
  beforeSwitch?: (needsChatSwitch: boolean) => Promise<void>,
): Promise<void> {
  const { state } = ctx;
  const prevActiveChatId = state.activeChatId;
  const removedSet = new Set(removedChatIds);
  for (const removedId of removedChatIds) {
    await cleanupRemovedChatClientState(ctx, removedId);
  }
  if (removedSet.has(prevActiveChatId)) {
    state.activeChatId = "";
    state.openTabs = [];
    state.activeTabKey = null;
  }
  state.chats = next.chats;
  state.activeWorkspaceId = next.activeWorkspaceId;

  const needsChatSwitch = removedSet.has(prevActiveChatId) || next.activeChatId !== prevActiveChatId;
  if (beforeSwitch) await beforeSwitch(needsChatSwitch);
  if (needsChatSwitch) await ctx.switchActiveChat(next.activeChatId);
  else renderChatTree(ctx);
  await ctx.renderFileTree();
  await ctx.renderGitRail();
}

export async function deleteChat(ctx: ShellContext, chatId: string): Promise<void> {
  const { state, api } = ctx;
  if (!chatId || deletingChatIds.has(chatId)) return;
  deletingChatIds.add(chatId);
  try {
    if (state.activeChatId === chatId) cancelDraftSyncTimer(state);
    else await persistActiveChatDraft(ctx);

    const res = await api.deleteChat(chatId);
    if (!res.ok) {
      ctx.showError("DELETE_CHAT_FAILED", res.error ?? "Could not delete chat.");
      return;
    }
    await applyPostRemovalSync(ctx, [chatId], res);
  } finally {
    deletingChatIds.delete(chatId);
  }
}

export async function requestRemoveWorkspace(ctx: ShellContext, ws: WorkspaceDescriptor): Promise<void> {
  const { state, api } = ctx;
  const childChatCount = state.chats.filter((chat) => chatBelongsToWorkspace(chat, ws)).length;

  await openRemoveWorkspaceOverlay(ctx, ws, childChatCount, async () => {
    const activeChat = getActiveChat(state);
    if (activeChat && chatBelongsToWorkspace(activeChat, ws)) cancelDraftSyncTimer(state);
    else await persistActiveChatDraft(ctx);

    const res = await api.removeWorkspace(ws.workspaceId);
    if (!res.ok) return { ok: false, error: res.error };

    state.collapsedWorkspaceIds.delete(ws.workspaceId);
    state.expandedDirsByWorkspace.delete(ws.workspaceId);
    if (state.activeWorkspaceId === ws.workspaceId) state.revealedTreePath = null;
    state.workspaces = res.workspaces;
    await applyPostRemovalSync(ctx, res.removedChatIds, res, async (needsChatSwitch) => {
      await closeRemoveWorkspaceModal(ctx, { restoreIsolatedView: !needsChatSwitch });
    });
    return { ok: true };
  });
}

export function wireSidebarActions(ctx: ShellContext): void {
  ctx.els.newStandaloneChatBtn.addEventListener("click", () => void ctx.createStandaloneChat());
  ctx.els.newWorktreeBtn.addEventListener("click", () => void ctx.openWorktreeModal());
  ctx.els.newProjectChatBtn.addEventListener("click", () => {
    const target = resolveTargetWorkspaceForNewChat(ctx.state);
    if (target) void ctx.createProjectChat(target.workspaceId);
  });
}

export function renderChatTree(ctx: ShellContext): void {
  const { state, els } = ctx;
  const hasActiveWorkspace = Boolean(
    state.activeWorkspaceId && state.workspaces.some((w) => w.workspaceId === state.activeWorkspaceId),
  );
  els.newWorktreeBtn.classList.toggle("hidden", !hasActiveWorkspace);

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

  for (const chat of state.chats) {
    if (chat.owningBinding.kind === "standalone") {
      placedChatIds.add(chat.chatId);
      els.chatListEl.append(createChatRowNode(ctx, chat, "direct"));
    }
  }
  for (const ws of state.workspaces) {
    const childChats = state.chats.filter((chat) => {
      if (placedChatIds.has(chat.chatId) || !chatBelongsToWorkspace(chat, ws)) return false;
      placedChatIds.add(chat.chatId);
      return true;
    });
    els.chatListEl.append(createFolderBranchNode(ctx, ws, childChats));
  }
  for (const chat of state.chats) {
    if (!placedChatIds.has(chat.chatId)) {
      placedChatIds.add(chat.chatId);
      els.chatListEl.append(createChatRowNode(ctx, chat, "direct"));
    }
  }
}

export const renderWorkspaces = renderChatTree;
export const renderChatList = renderChatTree;
export { closeRemoveWorkspaceModal };
