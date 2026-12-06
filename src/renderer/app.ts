import { PdfPreviewController } from "./pdf-viewer";
import { handleIncomingChatMessage, handleIncomingOmpEvent } from "./state/omp-events";
import {
  createShellState,
  getActiveChat,
  getActiveTab,
  getAllOpenTabs,
  queryShellElements,
  type ShellContext,
} from "./state/shell-state";
import { handleWorkspaceFsChanged } from "./state/workspace-events";
import { hasVisibleShellOverlay } from "./views/a11y-overlay";
import { hideSiblingPopover, renderBreadcrumbs } from "./views/breadcrumbs";
import { handleBrowserNavState } from "./views/browser-toolbar";
import {
  clearError,
  insertReviewCommentIntoComposer,
  renderActiveChat,
  renderChatDialogs,
  renderOnboardingSlot,
  showError,
  syncComposerStreamingControls,
  syncStreamingCardInTranscript,
} from "./views/chat-pane";
import { renderFileTree } from "./views/explorer";
import { openGitDiffTab, refreshGitDiffTab } from "./views/git-diff-viewer";
import { renderGitRail } from "./views/git-rail";
import { revokeTabMediaResources } from "./views/media-preview";
import {
  activateTab,
  closeTab,
  openBrowserTab,
  openFileReference,
  reloadSourceTab,
  revertSourceTab,
  saveSourceTab,
  setRightPaneOpen,
  switchActiveChat,
  syncActiveIsolatedViewBounds,
  syncRightPaneLayout,
} from "./views/preview-pane";
import { renderConflictBanner, renderToolbar } from "./views/preview-toolbar";
import { closeQuickSearch, openQuickSearch } from "./views/quick-search";
import {
  closeScopedFolderPopover,
  openScopedFolderPopover,
} from "./views/scoped-folder-popover";
import {
  renderQueuedMessages,
  renderSessionControls,
  wireSessionControlActions,
} from "./views/session-controls";
import {
  closeRemoveWorkspaceModal,
  createProjectChat,
  createStandaloneChat,
  deleteChat,
  persistActiveChatDraft,
  renderChatList,
  renderWorkspaces,
  wireSidebarActions,
} from "./views/sidebar";
import {
  closeSlashAutocomplete,
  handleSlashAutocompleteInput,
  handleSlashAutocompleteKeydown,
  prefetchAvailableCommands,
  refreshSlashAutocomplete,
  wireSlashAutocompleteEvents,
} from "./views/slash-autocomplete";
import { SourceEditorController } from "./views/source-editor";
import { renderTabStrip } from "./views/tab-strip";
import {
  clearTerminalTab,
  handleTerminalExit,
  handleTerminalOutput,
  killTerminalTab,
  openTerminalTab,
  restartTerminalTab,
} from "./views/terminal-pane";
import { closeWorktreeModal, openWorktreeModal } from "./views/worktree-modal";
import {
  closeOmpSetupModal,
  openOmpSetupModal,
  updateRuntimeBadgeFromDiscovery,
} from "./views/omp-setup-modal";

const api = window.ompDesktop;
const state = createShellState();
const els = queryShellElements();
const pdfController = new PdfPreviewController(els.pdfCanvasEl);
const sourceEditor = new SourceEditorController(els.sourceViewerEl);

async function runWithAutoOpenRightPane(task: () => Promise<void>): Promise<void> {
  state.autoOpenRightPaneDepth += 1;
  try {
    await task();
  } finally {
    state.autoOpenRightPaneDepth -= 1;
  }
}

function focusBrowserUrlInput(forceSelect: boolean): void {
  const urlInput =
    (document.getElementById("browser-url-input") as HTMLInputElement | null) ??
    els.previewToolbarEl.querySelector<HTMLInputElement>('[data-testid="browser-url-input"]');
  if (!urlInput) return;
  const activeEl = document.activeElement;
  if (forceSelect || !activeEl || activeEl === document.body || activeEl === els.newBrowserTabBtn) {
    urlInput.focus();
    urlInput.select();
  }
}

async function withRemoveModalClosed(task: () => Promise<void>): Promise<void> {
  await closeRemoveWorkspaceModal(ctx, { restoreIsolatedView: false });
  await task();
}

const ctx: ShellContext = {
  api,
  state,
  els,
  pdfController,
  sourceEditor,
  showError: (code, message) => showError(ctx, code, message),
  clearError: () => clearError(ctx),
  hideSiblingPopover: () => hideSiblingPopover(ctx),
  renderWorkspaces: () => renderWorkspaces(ctx),
  renderChatList: () => renderChatList(ctx),
  renderFileTree: () => renderFileTree(ctx),
  renderGitRail: () => renderGitRail(ctx),
  openGitDiffTab: (owningBinding, relativePath) =>
    runWithAutoOpenRightPane(() => openGitDiffTab(ctx, owningBinding, relativePath)),
  refreshGitDiffTab: (tabKey) => refreshGitDiffTab(ctx, tabKey),
  insertReviewCommentIntoComposer: (commentText) => insertReviewCommentIntoComposer(ctx, commentText),
  renderOnboardingSlot: () => renderOnboardingSlot(ctx),
  syncComposerStreamingControls: () => syncComposerStreamingControls(ctx),
  syncStreamingCardInTranscript: () => syncStreamingCardInTranscript(ctx),
  renderChatDialogs: () => renderChatDialogs(ctx),
  renderSessionControls: () => renderSessionControls(ctx),
  renderQueuedMessages: () => renderQueuedMessages(ctx),
  refreshSlashAutocomplete: () => refreshSlashAutocomplete(ctx),
  prefetchAvailableCommands: (chatId, options) => prefetchAvailableCommands(ctx, chatId, options),
  closeSlashAutocomplete: () => closeSlashAutocomplete(ctx),
  renderActiveChat: () => renderActiveChat(ctx),
  createStandaloneChat: () => createStandaloneChat(ctx),
  createProjectChat: (workspaceId) => createProjectChat(ctx, workspaceId),
  deleteChat: (chatId) => deleteChat(ctx, chatId),
  closeRemoveWorkspaceModal: (options) => closeRemoveWorkspaceModal(ctx, options),
  switchActiveChat: async (nextChatId) => {
    closeSlashAutocomplete(ctx);
    await switchActiveChat(ctx, nextChatId);
    prefetchAvailableCommands(ctx, nextChatId);
  },
  syncRightPaneLayout: () => syncRightPaneLayout(ctx),
  setRightPaneOpen: (open) => setRightPaneOpen(ctx, open),
  openWorktreeModal: () => withRemoveModalClosed(() => openWorktreeModal(ctx)),
  closeWorktreeModal: (options) => closeWorktreeModal(ctx, options),
  openOmpSetupModal: () => withRemoveModalClosed(() => openOmpSetupModal(ctx)),
  closeOmpSetupModal: (options) => closeOmpSetupModal(ctx, options),
  openFileReference: (params) => openFileReference(ctx, params),
  openBrowserTab: (initialUrl) => openBrowserTab(ctx, initialUrl),
  openTerminalTab: () => runWithAutoOpenRightPane(() => openTerminalTab(ctx)),
  restartTerminalTab: (tabKey) => restartTerminalTab(ctx, tabKey),
  clearTerminalTab: (tabKey) => clearTerminalTab(ctx, tabKey),
  killTerminalTab: (tabKey) => killTerminalTab(ctx, tabKey),
  renderTabStrip: () => renderTabStrip(ctx),
  renderBreadcrumbs: (tab) => renderBreadcrumbs(ctx, tab),
  renderToolbar: (tab) => renderToolbar(ctx, tab),
  renderConflictBanner: (tab) => renderConflictBanner(ctx, tab),
  activateTab: async (tabKey, options) => {
    await activateTab(ctx, tabKey, options);
    if (!els.removeWorkspaceModalEl.classList.contains("hidden")) await api.hideIsolatedViews();
  },
  closeTab: (tabKey) => closeTab(ctx, tabKey),
  syncActiveIsolatedViewBounds: async () => {
    if (!els.removeWorkspaceModalEl.classList.contains("hidden")) {
      await api.hideIsolatedViews();
      return;
    }
    await syncActiveIsolatedViewBounds(ctx);
  },
  openQuickSearch: () => {
    closeSlashAutocomplete(ctx);
    return withRemoveModalClosed(() => openQuickSearch(ctx));
  },
  closeQuickSearch: (options) => closeQuickSearch(ctx, options),
  openScopedFolderPopover: (owningBinding, relativeDir) =>
    withRemoveModalClosed(() => openScopedFolderPopover(ctx, owningBinding, relativeDir)),
  closeScopedFolderPopover: (options) => closeScopedFolderPopover(ctx, options),
  reloadSourceTab: (tabKey) => reloadSourceTab(ctx, tabKey),
  saveSourceTab: (tabKey, options) => saveSourceTab(ctx, tabKey, options),
  revertSourceTab: (tabKey) => revertSourceTab(ctx, tabKey),
};

function flushPendingDraftSync(): void {
  if (!state.draftSyncTimer) {
    return;
  }
  clearTimeout(state.draftSyncTimer);
  state.draftSyncTimer = null;
  const chat = getActiveChat(state);
  if (chat) {
    chat.composerDraft = els.composerInput.value;
    void api.syncUiState({
      draftUpdate: { chatId: chat.chatId, draft: chat.composerDraft },
    });
  }
}

els.dismissErrorBtn.addEventListener("click", () => ctx.clearError());
wireSessionControlActions(ctx);
wireSlashAutocompleteEvents(ctx);
wireSidebarActions(ctx);

els.quickSearchBtn.addEventListener("click", () => {
  void ctx.openQuickSearch();
});

els.gitRefreshBtn.addEventListener("click", () => {
  void ctx.renderGitRail();
});

els.runtimeBadgeEl?.addEventListener("click", () => {
  void ctx.openOmpSetupModal();
});

els.togglePreviewPaneBtn.addEventListener("click", () => {
  void ctx.setRightPaneOpen(!state.rightPaneOpen);
});

els.collapsePreviewPaneBtn.addEventListener("click", () => {
  void ctx.setRightPaneOpen(false);
});

window.addEventListener("keydown", (ev) => {
  const key = ev.key.toLowerCase();
  if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && (key === "p" || key === "k")) {
    ev.preventDefault();
    void ctx.openQuickSearch();
    return;
  }
  const hasOpenModal = hasVisibleShellOverlay(els);
  if (ev.ctrlKey && !ev.altKey && !ev.metaKey && ev.key === "Tab" && !hasOpenModal && state.openTabs.length > 1) {
    ev.preventDefault();
    const curIdx = state.openTabs.findIndex((t) => t.tabKey === state.activeTabKey);
    const delta = ev.shiftKey ? -1 : 1;
    const nextIdx = curIdx === -1 ? 0 : (curIdx + delta + state.openTabs.length) % state.openTabs.length;
    const nextTab = state.openTabs[nextIdx];
    if (nextTab) {
      void ctx.activateTab(nextTab.tabKey, { revealPane: true });
    }
    return;
  }
  if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && key === "s") {
    const active = getActiveTab(state);
    if (!hasOpenModal && active?.kind === "source" && !active.readOnlyReason) {
      ev.preventDefault();
      void ctx.saveSourceTab(active.tabKey);
    }
  }
});

els.openFolderBtn.addEventListener("click", async () => {
  await persistActiveChatDraft(ctx);
  const opened = await api.openFolderDialog();
  if (!opened) return;
  const { workspace: ws, chat } = opened;
  if (!state.workspaces.some((w) => w.workspaceId === ws.workspaceId)) {
    state.workspaces.push(ws);
  }
  if (!state.chats.some((c) => c.chatId === chat.chatId)) {
    state.chats.push(chat);
  }
  state.activeWorkspaceId = ws.workspaceId;
  ctx.renderWorkspaces();
  await ctx.switchActiveChat(chat.chatId);
  await ctx.renderFileTree();
  await ctx.renderGitRail();
});

els.newTerminalTabBtn.addEventListener("click", async () => {
  await ctx.openTerminalTab();
});

els.newBrowserTabBtn.addEventListener("click", async () => {
  const openPromise = ctx.openBrowserTab();
  requestAnimationFrame(() => focusBrowserUrlInput(true));
  await openPromise;
  focusBrowserUrlInput(false);
});

els.attachStandaloneBtn.addEventListener("click", async () => {
  const chat = getActiveChat(state);
  if (!chat || chat.owningBinding.kind !== "standalone") return;
  chat.composerDraft = els.composerInput.value;
  await api.syncUiState({
    draftUpdate: { chatId: chat.chatId, draft: chat.composerDraft },
  });
  const attachedPath = await api.attachStandaloneFileDialog(chat.chatId);
  if (!attachedPath) return;
  if (!chat.owningBinding.attachedCanonicalPaths.includes(attachedPath)) {
    chat.owningBinding.attachedCanonicalPaths.push(attachedPath);
  }
  ctx.renderActiveChat();
});

els.composerInput.addEventListener("input", () => {
  handleSlashAutocompleteInput(ctx);
  const chat = getActiveChat(state);
  if (!chat) return;
  const draftValue = els.composerInput.value;
  chat.composerDraft = draftValue;
  const targetChatId = chat.chatId;
  if (state.draftSyncTimer) {
    clearTimeout(state.draftSyncTimer);
  }
  state.draftSyncTimer = setTimeout(() => {
    state.draftSyncTimer = null;
    void api.syncUiState({
      draftUpdate: { chatId: targetChatId, draft: draftValue },
    });
  }, 180);
});

els.composerInput.addEventListener("blur", () => {
  flushPendingDraftSync();
});

window.addEventListener("beforeunload", () => {
  flushPendingDraftSync();
  for (const tab of getAllOpenTabs(state)) {
    revokeTabMediaResources(tab);
  }
});

els.composerInput.addEventListener("keydown", (ev) => {
  if (ev.isComposing || ev.keyCode === 229) {
    return;
  }
  if (handleSlashAutocompleteKeydown(ctx, ev)) {
    return;
  }
  const isPlainEnter =
    !ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey && ev.key === "Enter";
  const isModEnter = (ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key === "Enter";
  if (isPlainEnter || isModEnter) {
    ev.preventDefault();
    els.composerForm.requestSubmit();
  }
});

els.composerAbortBtn.addEventListener("click", async () => {
  const targetChatId = state.activeChatId;
  if (!targetChatId) return;
  els.composerAbortBtn.disabled = true;
  try {
    await api.abortTurn(targetChatId);
  } finally {
    els.composerAbortBtn.disabled = false;
  }
});

els.composerForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  closeSlashAutocomplete(ctx);
  const chat = getActiveChat(state);
  const text = els.composerInput.value.trim();
  if (!chat || !text || state.turnActiveChats.has(chat.chatId)) return;

  if (state.draftSyncTimer) {
    clearTimeout(state.draftSyncTimer);
    state.draftSyncTimer = null;
  }
  els.composerInput.value = "";
  chat.composerDraft = "";

  state.turnActiveChats.add(chat.chatId);
  state.streamingTextByChatId.set(chat.chatId, "");
  ctx.clearError();
  ctx.renderChatList();
  ctx.syncStreamingCardInTranscript();
  ctx.syncComposerStreamingControls();

  const submittedChatId = chat.chatId;
  const res = await api.sendPrompt(submittedChatId, text);
  if (!res.ok) {
    state.turnActiveChats.delete(submittedChatId);
    state.streamingTextByChatId.delete(submittedChatId);
    ctx.renderChatList();
    if (state.activeChatId === submittedChatId) {
      ctx.syncStreamingCardInTranscript();
      ctx.syncComposerStreamingControls();
      if (
        res.error &&
        !state.unconfiguredModelChatIds.has(submittedChatId) &&
        els.linkErrorBannerEl.classList.contains("hidden")
      ) {
        ctx.showError("OMP_RUNTIME", res.error);
      }
    }
  } else if (res.agentInvoked === false) {
    // Local commands (e.g. /session info) complete on the prompt ack without a later prompt_result.
    state.turnActiveChats.delete(submittedChatId);
    state.streamingTextByChatId.delete(submittedChatId);
    ctx.renderChatList();
    if (state.activeChatId === submittedChatId) {
      ctx.syncStreamingCardInTranscript();
      ctx.syncComposerStreamingControls();
    }
  }
});

const resizeObserver = new ResizeObserver(() => {
  void ctx.syncActiveIsolatedViewBounds();
});
resizeObserver.observe(els.isolatedViewHostEl);
window.addEventListener("resize", () => {
  void ctx.syncActiveIsolatedViewBounds();
});

async function boot(): Promise<void> {
  api.onChatMessage((payload) => {
    handleIncomingChatMessage(ctx, payload);
  });
  api.onOmpEvent((payload) => {
    if (state.chats.some((c) => c.chatId === payload.chatId)) handleIncomingOmpEvent(ctx, payload);
  });
  api.onWorkspaceFsChanged((event) => {
    handleWorkspaceFsChanged(ctx, event);
  });
  api.onQuickSearchRequested(() => {
    void ctx.openQuickSearch();
  });
  api.onTerminalOutput((event) => {
    handleTerminalOutput(ctx, event);
  });
  api.onTerminalExit((event) => {
    handleTerminalExit(ctx, event);
  });
  api.onBrowserNavState((navState) => {
    handleBrowserNavState(ctx, navState);
  });
  api.onOpenBrowserTab((url) => {
    void ctx.openBrowserTab(url);
  });
  api.onBlockedNavigation((ev) => {
    ctx.showError("BLOCKED_NAVIGATION", `${ev.reason} (${ev.url})`);
  });
  api.onHostOpenPreview((ev) => {
    if (ev.chatId !== state.activeChatId) {
      return;
    }
    void ctx.openFileReference({
      chatId: ev.chatId,
      messageId: "host-tool",
      isRestoredMessage: false,
      owningBinding: ev.owningBinding,
      rawTarget: ev.descriptor.canonicalPath,
      anchor: ev.descriptor.anchor,
      preferSourceView: ev.preferSourceView,
    });
  });

  const bootstrap = await api.getBootstrap();
  state.workspaces = bootstrap.workspaces;
  state.activeWorkspaceId = bootstrap.activeWorkspaceId;
  state.chats = bootstrap.chats;
  state.activeChatId = bootstrap.activeChatId;
  state.openTabsByChatId.set(state.activeChatId, state.openTabs);

  if (bootstrap.diagnostics.ompStatus === "no-configured-model") {
    state.unconfiguredModelChatIds.add(state.activeChatId);
  } else if (bootstrap.diagnostics.ompVersion && els.runtimeBadgeEl) {
    els.runtimeBadgeEl.textContent = `OMP v${bootstrap.diagnostics.ompVersion} · RPC v2 · always-ask`;
  }

  ctx.renderWorkspaces();
  ctx.renderChatList();
  ctx.renderActiveChat();
  ctx.syncRightPaneLayout();
  await ctx.renderFileTree();
  await ctx.renderGitRail();

  void api.discoverOmpCli().then((discovery) => {
    if (!bootstrap.diagnostics.ompVersion || discovery.runtimeKind === "lgbt") {
      updateRuntimeBadgeFromDiscovery(ctx, discovery);
    }
  });
  if (state.activeChatId) {
    ctx.prefetchAvailableCommands(state.activeChatId);
  }
}

void boot();
