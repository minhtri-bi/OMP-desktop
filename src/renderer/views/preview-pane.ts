import { DEFAULT_BROWSER_HOME_URL, normalizeBrowserUrlInput } from "../../shared/localhost-detector";
import {
  getActiveTab,
  type OpenFileReferenceParams,
  type OpenTab,
  type ShellContext,
  type ShellElements,
} from "../state/shell-state";
import { renderGitDiffContent } from "./git-diff-viewer";
import {
  renderBinaryFileNotice,
  renderDocxPreview,
  renderImagePreview,
  renderMarkdownLivePreview,
  renderSpreadsheetPreview,
  revokeTabMediaResources,
} from "./media-preview";
import {
  computeSourceReadOnlyReason,
  mountSourceTabEditor,
  reloadSourceTab,
  revertSourceTab,
  saveSourceTab,
} from "./source-preview-actions";
import { renderTerminalTab } from "./terminal-pane";

export { reloadSourceTab, revertSourceTab, saveSourceTab };

export function syncRightPaneLayout(ctx: ShellContext): void {
  const { state, els } = ctx;
  const isOpen = state.rightPaneOpen;
  const tabCount = state.openTabs.length;
  els.workspaceGridEl.classList.toggle("right-pane-collapsed", !isOpen);
  els.previewPaneEl.setAttribute("aria-hidden", String(!isOpen));
  els.togglePreviewPaneBtn.setAttribute("aria-pressed", String(isOpen));
  els.togglePreviewPaneBtn.classList.toggle("btn-primary", isOpen);
  els.togglePreviewPaneBtn.classList.toggle("btn-subtle", !isOpen);
  const countSuffix = tabCount > 0 ? ` (${tabCount})` : "";
  els.togglePreviewPaneBtn.textContent = isOpen ? `Hide Panel${countSuffix}` : `Preview${countSuffix}`;
  els.togglePreviewPaneBtn.title = isOpen
    ? "Hide preview & browser panel"
    : tabCount > 0
      ? `Show preview & browser panel (${tabCount} open tab${tabCount === 1 ? "" : "s"})`
      : "Show preview & browser panel";
}

export async function setRightPaneOpen(ctx: ShellContext, open: boolean): Promise<void> {
  const { state, els, api } = ctx;
  state.rightPaneOpen = open;
  if (!open) {
    ctx.hideSiblingPopover();
    delete els.isolatedViewHostEl.dataset.viewReady;
    syncRightPaneLayout(ctx);
    await api.hideIsolatedViews();
    return;
  }
  syncRightPaneLayout(ctx);
  const activeTab = getActiveTab(state);
  if (activeTab && (activeTab.kind === "html-isolated-browser" || activeTab.kind === "browser")) {
    await ctx.activateTab(activeTab.tabKey);
  } else if (activeTab) {
    await ctx.syncActiveIsolatedViewBounds();
  }
}

function hideAllPreviewContainers(els: ShellElements): void {
  els.sourceViewerEl.classList.add("hidden");
  els.mediaPreviewEl.classList.add("hidden");
  els.gitDiffViewerEl.classList.add("hidden");
  els.terminalViewerEl.classList.add("hidden");
  els.pdfViewerEl.classList.add("hidden");
  els.isolatedViewHostEl.classList.add("hidden");
}

export function getIsolatedHostBounds(ctx: ShellContext): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const rect = ctx.els.isolatedViewHostEl.getBoundingClientRect();
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

function hasVisibleShellOverlay(ctx: ShellContext): boolean {
  return (
    !ctx.els.breadcrumbSiblingsEl.classList.contains("hidden") ||
    !ctx.els.quickSearchModalEl.classList.contains("hidden") ||
    !ctx.els.scopedFolderModalEl.classList.contains("hidden") ||
    !ctx.els.worktreeModalEl.classList.contains("hidden") ||
    !ctx.els.ompSetupModalEl.classList.contains("hidden")
  );
}

export async function switchActiveChat(ctx: ShellContext, nextChatId: string): Promise<void> {
  const { state } = ctx;
  if (state.activeChatId) {
    state.openTabsByChatId.set(state.activeChatId, state.openTabs);
    state.activeTabKeyByChatId.set(state.activeChatId, state.activeTabKey);
  }
  state.activeChatId = nextChatId;
  const nextChat = state.chats.find((c) => c.chatId === nextChatId);
  if (nextChat?.owningBinding.kind === "project") {
    state.collapsedWorkspaceIds.delete(nextChat.owningBinding.workspaceId);
  }
  let nextTabs = state.openTabsByChatId.get(nextChatId);
  if (!nextTabs) {
    nextTabs = [];
    state.openTabsByChatId.set(nextChatId, nextTabs);
  }
  state.openTabs = nextTabs;
  state.activeTabKey = state.activeTabKeyByChatId.get(nextChatId) ?? state.openTabs[0]?.tabKey ?? null;
  state.rightPaneOpen = state.openTabs.length > 0;
  ctx.clearError();
  ctx.hideSiblingPopover();
  ctx.renderWorkspaces();
  ctx.renderChatList();
  ctx.renderActiveChat();
  await ctx.activateTab(state.activeTabKey);
}

export async function syncActiveIsolatedViewBounds(ctx: ShellContext): Promise<void> {
  const tab = getActiveTab(ctx.state);
  if (!tab || (tab.kind !== "html-isolated-browser" && tab.kind !== "browser")) {
    return;
  }
  if (!ctx.state.rightPaneOpen || hasVisibleShellOverlay(ctx)) {
    await ctx.api.hideIsolatedViews();
    return;
  }
  const bounds = getIsolatedHostBounds(ctx);
  if (bounds.width <= 0 || bounds.height <= 0) {
    await ctx.api.hideIsolatedViews();
    return;
  }
  await ctx.api.setIsolatedViewBounds(tab.tabKey, bounds);
}

function expandAllAncestors(
  expandedDirsByWorkspace: Map<string, Set<string>>,
  workspaceId: string,
  relativeDir: string,
): void {
  const expanded = expandedDirsByWorkspace.get(workspaceId) ?? new Set<string>();
  const parts = relativeDir.split("/").filter(Boolean);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    expanded.add(cur);
  }
  expandedDirsByWorkspace.set(workspaceId, expanded);
}

export async function openFileReference(
  ctx: ShellContext,
  params: OpenFileReferenceParams,
): Promise<void> {
  const { state, api } = ctx;
  ctx.clearError();
  ctx.hideSiblingPopover();

  const resolved = await api.resolveAndOpenLink(params);
  if (!resolved.ok) {
    ctx.showError(resolved.code, resolved.message);
    return;
  }

  const descriptor = resolved.descriptor;
  if (descriptor.viewerKind === "folder-explorer") {
    if (params.owningBinding.kind === "project") {
      const lastCrumb = descriptor.breadcrumbs[descriptor.breadcrumbs.length - 1];
      const targetRelativeDir = lastCrumb?.browsableRelativePath ?? "";
      if (params.owningBinding.workspaceId === state.activeWorkspaceId) {
        expandAllAncestors(
          state.expandedDirsByWorkspace,
          params.owningBinding.workspaceId,
          targetRelativeDir,
        );
        state.revealedTreePath = targetRelativeDir || null;
        ctx.renderWorkspaces();
        await ctx.renderFileTree();
      } else {
        // Cross-project folder link: keep the visible sidebar workspace untouched and open a
        // scoped folder popover for the message's owning workspace.
        await ctx.openScopedFolderPopover(params.owningBinding, targetRelativeDir);
      }
    }
    return;
  }

  // Case-insensitive tab deduplication within the active chat: second click focuses existing tab!
  const scopedTabKey = `${state.activeChatId}::${descriptor.tabKey}`;
  const existing = state.openTabs.find(
    (t) => t.tabKey === scopedTabKey || t.descriptor?.tabKey === descriptor.tabKey,
  );
  if (existing) {
    if (params.anchor && existing.descriptor) {
      existing.descriptor.anchor = params.anchor;
      if (existing.kind === "source" && !existing.sourceData?.isBinary) {
        existing.markdownViewMode = existing.sourceData?.language === "markdown" ? "source" : undefined;
        ctx.sourceEditor.updateAnchor(existing.tabKey, params.anchor);
      }
    }
    await ctx.activateTab(existing.tabKey, { revealPane: true });
    return;
  }

  const title = descriptor.displayPath.split("/").pop() ?? descriptor.displayPath;
  const newTab: OpenTab = {
    tabKey: scopedTabKey,
    kind: descriptor.viewerKind,
    title: params.preferSourceView ? `${title} (source)` : title,
    descriptor,
    owningBinding: params.owningBinding,
    allowExternalNetwork: false,
  };

  try {
    if (descriptor.viewerKind === "source") {
      newTab.sourceData = await api.readSourceFile(descriptor.canonicalPath, params.owningBinding);
      newTab.draftContent = newTab.sourceData.content;
      newTab.dirty = false;
      newTab.saving = false;
      newTab.saveConflict = null;
      newTab.readOnlyReason = computeSourceReadOnlyReason(params.owningBinding, newTab.sourceData);
      newTab.externallyModified = false;
      if (newTab.sourceData.language === "markdown" && !newTab.sourceData.isBinary) {
        newTab.markdownViewMode = "source";
      }
    } else if (descriptor.viewerKind === "pdf") {
      newTab.pdfBytes = await api.readPdfBytes(descriptor.canonicalPath, params.owningBinding);
      newTab.pdfPage = 1;
      newTab.pdfZoom = 1.0;
    } else if (
      descriptor.viewerKind === "image" ||
      descriptor.viewerKind === "spreadsheet" ||
      descriptor.viewerKind === "docx"
    ) {
      const asset = await api.readPreviewAsset(descriptor.canonicalPath, params.owningBinding);
      if (asset.kind === "image") {
        const blobBytes = new Uint8Array(asset.bytes);
        const blob = new Blob([blobBytes], { type: asset.mimeType });
        newTab.imageData = {
          mimeType: asset.mimeType,
          byteLength: asset.byteLength,
          blobUrl: URL.createObjectURL(blob),
        };
        newTab.imageZoom = "fit";
      } else if (asset.kind === "spreadsheet") {
        newTab.spreadsheetData = asset;
        newTab.activeSheetIndex = 0;
      } else if (asset.kind === "docx") {
        newTab.docxData = asset;
      }
    } else if (descriptor.viewerKind === "html-isolated-browser") {
      newTab.browserUrl = descriptor.isolatedPreviewUrl;
      newTab.allowExternalNetwork = false;
    }
  } catch (err) {
    revokeTabMediaResources(newTab);
    ctx.showError(
      "PREVIEW_LOAD_ERROR",
      `Could not open "${title}": ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }

  state.openTabs.push(newTab);
  await ctx.activateTab(newTab.tabKey, { revealPane: true });
}

export async function openBrowserTab(ctx: ShellContext, initialUrl?: string): Promise<void> {
  const { state } = ctx;
  ctx.clearError();
  ctx.hideSiblingPopover();
  state.browserTabCounter += 1;
  const tabKey = `browser:${state.browserTabCounter}`;
  const rawTarget = initialUrl && initialUrl.trim() ? initialUrl : DEFAULT_BROWSER_HOME_URL;
  const normalized = normalizeBrowserUrlInput(rawTarget);
  const url = /^https?:\/\//i.test(normalized) ? normalized : DEFAULT_BROWSER_HOME_URL;
  const tab: OpenTab = {
    tabKey,
    kind: "browser",
    title: "Browser",
    browserUrl: url,
    browserProfileLabel: "Isolated: browser-profiles",
    allowExternalNetwork: true,
  };
  state.openTabs.push(tab);
  await ctx.activateTab(tabKey, { revealPane: true });
}

export async function activateTab(
  ctx: ShellContext,
  tabKey: string | null,
  options?: { revealPane?: boolean },
): Promise<void> {
  const { state, els, api, pdfController } = ctx;
  state.activeTabKey = tabKey;
  if (tabKey !== null && (options?.revealPane || state.autoOpenRightPaneDepth > 0)) {
    state.rightPaneOpen = true;
  }
  syncRightPaneLayout(ctx);
  ctx.renderTabStrip();

  const tab = getActiveTab(state);
  if (!tab) {
    await api.hideIsolatedViews();
    els.breadcrumbsBarEl.classList.add("hidden");
    els.previewToolbarEl.classList.add("hidden");
    els.previewToolbarEl.replaceChildren();
    ctx.renderConflictBanner(undefined);
    hideAllPreviewContainers(els);
    els.mediaPreviewEl.replaceChildren();
    els.previewEmptyEl.classList.remove("hidden");
    return;
  }

  els.previewEmptyEl.classList.add("hidden");
  ctx.renderBreadcrumbs(tab);
  ctx.renderToolbar(tab);
  ctx.renderConflictBanner(tab);

  if (tab.kind === "source") {
    await api.hideIsolatedViews();
    hideAllPreviewContainers(els);
    if (tab.sourceData?.isBinary) {
      els.mediaPreviewEl.classList.remove("hidden");
      renderBinaryFileNotice(ctx, tab);
    } else if (tab.sourceData?.language === "markdown" && tab.markdownViewMode === "preview") {
      els.mediaPreviewEl.classList.remove("hidden");
      renderMarkdownLivePreview(ctx, tab);
    } else {
      els.sourceViewerEl.classList.remove("hidden");
      mountSourceTabEditor(ctx, tab);
    }
    return;
  }

  if (tab.kind === "image" || tab.kind === "spreadsheet" || tab.kind === "docx") {
    await api.hideIsolatedViews();
    hideAllPreviewContainers(els);
    els.mediaPreviewEl.classList.remove("hidden");
    if (tab.kind === "image") renderImagePreview(ctx, tab);
    else if (tab.kind === "spreadsheet") renderSpreadsheetPreview(ctx, tab);
    else renderDocxPreview(ctx, tab);
    return;
  }

  if (tab.kind === "git-diff") {
    await api.hideIsolatedViews();
    hideAllPreviewContainers(els);
    els.gitDiffViewerEl.classList.remove("hidden");
    renderGitDiffContent(ctx, tab);
    return;
  }

  if (tab.kind === "terminal") {
    await api.hideIsolatedViews();
    hideAllPreviewContainers(els);
    els.terminalViewerEl.classList.remove("hidden");
    renderTerminalTab(ctx, tab);
    return;
  }

  if (tab.kind === "pdf") {
    await api.hideIsolatedViews();
    hideAllPreviewContainers(els);
    await pdfController.destroy();
    if (tab.pdfBytes) {
      try {
        const pdfState = await pdfController.loadBytes(tab.pdfBytes.slice());
        tab.pdfPage = pdfState.currentPage;
        tab.pdfTotalPages = pdfState.totalPages;
        tab.pdfZoom = pdfState.zoom;
        els.pdfViewerEl.classList.remove("hidden");
        ctx.renderToolbar(tab);
      } catch (err) {
        await pdfController.destroy();
        tab.pdfPage = 0;
        tab.pdfTotalPages = 0;
        ctx.renderToolbar(tab);
        ctx.showError(
          "PDF_LOAD_ERROR",
          `Could not render PDF "${tab.title}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return;
  }

  if (tab.kind === "html-isolated-browser" || tab.kind === "browser") {
    hideAllPreviewContainers(els);
    delete els.isolatedViewHostEl.dataset.viewReady;
    els.isolatedViewHostEl.classList.remove("hidden");
    if (!state.rightPaneOpen || hasVisibleShellOverlay(ctx)) {
      await api.hideIsolatedViews();
      return;
    }
    // Wait one layout frame so isolatedViewHostEl has final non-zero bounds
    await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    if (!state.rightPaneOpen || hasVisibleShellOverlay(ctx) || state.activeTabKey !== tab.tabKey) {
      await api.hideIsolatedViews();
      return;
    }
    const bounds = getIsolatedHostBounds(ctx);
    if (bounds.width <= 0 || bounds.height <= 0) {
      await api.hideIsolatedViews();
      return;
    }
    try {
      const res = await api.openIsolatedView({
        tabKey: tab.tabKey,
        kind: tab.kind === "html-isolated-browser" ? "html-preview" : "browser",
        url: tab.browserUrl ?? DEFAULT_BROWSER_HOME_URL,
        workspaceToken: tab.descriptor?.workspaceToken,
        allowExternalNetwork: tab.allowExternalNetwork ?? false,
        bounds,
      });
      if (!res.ok) {
        ctx.showError("PREVIEW_BLOCKED", res.error);
      } else {
        tab.browserUrl = res.url;
        tab.browserProfileLabel = res.profileLabel ?? tab.browserProfileLabel;
        tab.browserProfilePath = res.profilePath ?? tab.browserProfilePath;
        tab.browserCanGoBack = res.canGoBack ?? tab.browserCanGoBack;
        tab.browserCanGoForward = res.canGoForward ?? tab.browserCanGoForward;
        tab.browserDevToolsOpen = res.devToolsOpen ?? tab.browserDevToolsOpen;
        if (!state.rightPaneOpen || hasVisibleShellOverlay(ctx) || state.activeTabKey !== tab.tabKey) {
          await api.hideIsolatedViews();
          return;
        }
        els.isolatedViewHostEl.dataset.viewReady = "true";
        const supportsInPlace = Boolean(els.previewToolbarEl.querySelector("#browser-url-input"));
        const legacyInput = els.previewToolbarEl.querySelector<HTMLInputElement>('[data-testid="browser-url-input"]');
        if (supportsInPlace || !(tab.kind === "browser" && legacyInput && document.activeElement === legacyInput)) {
          ctx.renderToolbar(tab);
        }
      }
    } catch (err) {
      ctx.showError("PREVIEW_LOAD_ERROR", err instanceof Error ? err.message : String(err));
    }
  }
}

export async function closeTab(ctx: ShellContext, tabKey: string): Promise<void> {
  const { state, api } = ctx;
  const idx = state.openTabs.findIndex((t) => t.tabKey === tabKey);
  if (idx === -1) return;
  const [removed] = state.openTabs.splice(idx, 1);
  if (removed && removed.kind === "source") {
    ctx.sourceEditor.disposeTab(tabKey);
  }
  revokeTabMediaResources(removed);
  if (removed && removed.kind === "terminal" && removed.terminalSessionId) {
    await api.killTerminalSession(removed.terminalSessionId);
  }
  if (removed && (removed.kind === "html-isolated-browser" || removed.kind === "browser")) {
    await api.closeIsolatedView(tabKey);
  }
  if (state.openTabs.length === 0) {
    state.rightPaneOpen = false;
  }
  if (state.activeTabKey === tabKey) {
    const next = state.openTabs[idx] ?? state.openTabs[idx - 1] ?? null;
    await ctx.activateTab(next ? next.tabKey : null);
  } else {
    ctx.renderTabStrip();
    syncRightPaneLayout(ctx);
  }
}
