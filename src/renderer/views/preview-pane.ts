import type { ChatWorkspaceBinding, SourceFileContent } from "../../shared/contracts";
import { normalizeBrowserUrlInput } from "../../shared/localhost-detector";
import {
  getActiveTab,
  type OpenFileReferenceParams,
  type OpenTab,
  type ShellContext,
} from "../state/shell-state";
import { renderGitDiffContent } from "./git-diff-viewer";
import { renderTerminalTab } from "./terminal-pane";

function computeSourceReadOnlyReason(owningBinding: ChatWorkspaceBinding, sourceData: SourceFileContent): string | null {
  if (owningBinding.kind === "standalone") return "Read-only (attached)";
  if (sourceData.truncated) return "Read-only (>2 MB truncated)";
  return null;
}

function mountSourceTabEditor(ctx: ShellContext, tab: OpenTab): void {
  ctx.sourceEditor.mountTab(tab, {
    onDocChanged: (tabKey, content, lineCount) => {
      const target = ctx.state.openTabs.find((t) => t.tabKey === tabKey);
      if (!target || !target.sourceData) return;
      target.draftContent = content;
      const nextDirty = content !== target.sourceData.content;
      const dirtyChanged = nextDirty !== Boolean(target.dirty);
      target.dirty = nextDirty;
      if (dirtyChanged) {
        ctx.renderTabStrip();
        if (ctx.state.activeTabKey === target.tabKey) {
          ctx.renderToolbar(target);
        }
      } else if (ctx.state.activeTabKey === target.tabKey) {
        const metaEl = ctx.els.previewToolbarEl.querySelector<HTMLElement>(
          '[data-testid="source-meta"]',
        );
        if (metaEl) {
          const anchorText = target.descriptor?.anchor
            ? ` · L${target.descriptor.anchor.startLine}${target.descriptor.anchor.endLine ? `-L${target.descriptor.anchor.endLine}` : ""}`
            : "";
          metaEl.textContent = `${target.sourceData.language} · ${lineCount} lines${anchorText}`;
        }
      }
    },
    onSaveRequested: (tabKey) => {
      void ctx.saveSourceTab(tabKey);
    },
  });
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
  let nextTabs = state.openTabsByChatId.get(nextChatId);
  if (!nextTabs) {
    nextTabs = [];
    state.openTabsByChatId.set(nextChatId, nextTabs);
  }
  state.openTabs = nextTabs;
  state.activeTabKey = state.activeTabKeyByChatId.get(nextChatId) ?? null;
  ctx.clearError();
  ctx.hideSiblingPopover();
  ctx.renderChatList();
  ctx.renderActiveChat();
  await ctx.activateTab(state.activeTabKey);
}

export async function syncActiveIsolatedViewBounds(ctx: ShellContext): Promise<void> {
  const tab = getActiveTab(ctx.state);
  if (!tab || (tab.kind !== "html-isolated-browser" && tab.kind !== "browser")) {
    return;
  }
  if (hasVisibleShellOverlay(ctx)) {
    await ctx.api.hideIsolatedViews();
    return;
  }
  const bounds = getIsolatedHostBounds(ctx);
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
      if (existing.kind === "source") {
        ctx.sourceEditor.updateAnchor(existing.tabKey, params.anchor);
      }
    }
    await ctx.activateTab(existing.tabKey);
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

  if (descriptor.viewerKind === "source") {
    newTab.sourceData = await api.readSourceFile(descriptor.canonicalPath, params.owningBinding);
    newTab.draftContent = newTab.sourceData.content;
    newTab.dirty = false;
    newTab.saving = false;
    newTab.saveConflict = null;
    newTab.readOnlyReason = computeSourceReadOnlyReason(params.owningBinding, newTab.sourceData);
    newTab.externallyModified = false;
  } else if (descriptor.viewerKind === "pdf") {
    newTab.pdfBytes = await api.readPdfBytes(descriptor.canonicalPath, params.owningBinding);
    newTab.pdfPage = 1;
    newTab.pdfZoom = 1.0;
  } else if (descriptor.viewerKind === "html-isolated-browser") {
    newTab.browserUrl = descriptor.isolatedPreviewUrl;
    newTab.allowExternalNetwork = false;
  }

  state.openTabs.push(newTab);
  await ctx.activateTab(newTab.tabKey);
}

export async function reloadSourceTab(ctx: ShellContext, tabKey: string): Promise<void> {
  const { state, api } = ctx;
  const tab = state.openTabs.find((t) => t.tabKey === tabKey);
  if (!tab || tab.kind !== "source" || !tab.descriptor || !tab.owningBinding) {
    return;
  }

  try {
    const fresh = await api.readSourceFile(tab.descriptor.canonicalPath, tab.owningBinding);
    tab.sourceData = fresh;
    tab.draftContent = fresh.content;
    tab.dirty = false;
    tab.externallyModified = false;
    tab.saveConflict = null;
    tab.readOnlyReason = computeSourceReadOnlyReason(tab.owningBinding, fresh);
    ctx.sourceEditor.replaceDocument(tab, fresh.content);
    ctx.clearError();
    ctx.renderTabStrip();
    if (state.activeTabKey === tab.tabKey) {
      ctx.renderToolbar(tab);
      ctx.renderConflictBanner(tab);
    }
  } catch (err) {
    ctx.showError(
      "MISSING_FILE",
      `Could not reload "${tab.title}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function saveSourceTab(
  ctx: ShellContext,
  tabKey: string,
  options?: { forceOverwrite?: boolean },
): Promise<void> {
  const { state, api } = ctx;
  const tab = state.openTabs.find((t) => t.tabKey === tabKey);
  if (
    !tab ||
    tab.kind !== "source" ||
    !tab.descriptor ||
    !tab.owningBinding ||
    !tab.sourceData ||
    tab.saving ||
    tab.readOnlyReason
  ) {
    return;
  }
  if (!options?.forceOverwrite && !tab.dirty && !tab.saveConflict) {
    return;
  }

  const content = ctx.sourceEditor.getContent(tabKey) ?? tab.draftContent ?? tab.sourceData.content;
  tab.saving = true;
  if (state.activeTabKey === tab.tabKey) {
    ctx.renderToolbar(tab);
  }

  try {
    const res = await api.writeSourceFile({
      canonicalPath: tab.descriptor.canonicalPath,
      owningBinding: tab.owningBinding,
      content,
      expectedMtimeMs: tab.sourceData.mtimeMs,
      expectedContentHash: tab.sourceData.contentHash,
      forceOverwrite: options?.forceOverwrite,
    });

    if (res.ok) {
      tab.sourceData = {
        ...tab.sourceData,
        content,
        mtimeMs: res.mtimeMs,
        contentHash: res.contentHash,
        lineCount: res.lineCount,
      };
      tab.draftContent = content;
      tab.dirty = false;
      tab.externallyModified = false;
      tab.saveConflict = null;
      tab.recentlySavedAt = Date.now();
      ctx.clearError();
      void ctx.renderGitRail();
    } else if (res.code === "CONFLICT") {
      tab.saveConflict = {
        diskMtimeMs: res.diskMtimeMs,
        message: res.message,
      };
      tab.externallyModified = true;
    } else {
      ctx.showError(res.code, res.message);
    }
  } catch (err) {
    ctx.showError(
      "WRITE_FAILED",
      `Could not save "${tab.title}": ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    tab.saving = false;
    ctx.renderTabStrip();
    if (state.activeTabKey === tab.tabKey) {
      ctx.renderToolbar(tab);
      ctx.renderConflictBanner(tab);
    }
  }
}

export function revertSourceTab(ctx: ShellContext, tabKey: string): void {
  const { state } = ctx;
  const tab = state.openTabs.find((t) => t.tabKey === tabKey);
  if (!tab || tab.kind !== "source" || !tab.sourceData) {
    return;
  }
  tab.draftContent = tab.sourceData.content;
  tab.dirty = false;
  tab.saveConflict = null;
  ctx.sourceEditor.replaceDocument(tab, tab.sourceData.content);
  ctx.clearError();
  ctx.renderTabStrip();
  if (state.activeTabKey === tab.tabKey) {
    ctx.renderToolbar(tab);
    ctx.renderConflictBanner(tab);
  }
}

export async function openBrowserTab(ctx: ShellContext, initialUrl = "about:blank"): Promise<void> {
  const { state } = ctx;
  ctx.clearError();
  ctx.hideSiblingPopover();
  state.browserTabCounter += 1;
  const tabKey = `browser:${state.browserTabCounter}`;
  const normalized = normalizeBrowserUrlInput(initialUrl);
  const url = /^https?:\/\//i.test(normalized) ? normalized : "https://example.com";
  const tab: OpenTab = {
    tabKey,
    kind: "browser",
    title: "Browser",
    browserUrl: url,
    browserProfileLabel: "Isolated: browser-profiles",
    allowExternalNetwork: true,
  };
  state.openTabs.push(tab);
  await ctx.activateTab(tabKey);
}

export async function activateTab(ctx: ShellContext, tabKey: string | null): Promise<void> {
  const { state, els, api, pdfController } = ctx;
  state.activeTabKey = tabKey;
  ctx.renderTabStrip();

  const tab = getActiveTab(state);
  if (!tab) {
    await api.hideIsolatedViews();
    els.breadcrumbsBarEl.classList.add("hidden");
    els.previewToolbarEl.classList.add("hidden");
    ctx.renderConflictBanner(undefined);
    els.sourceViewerEl.classList.add("hidden");
    els.gitDiffViewerEl.classList.add("hidden");
    els.terminalViewerEl.classList.add("hidden");
    els.pdfViewerEl.classList.add("hidden");
    els.isolatedViewHostEl.classList.add("hidden");
    els.previewEmptyEl.classList.remove("hidden");
    return;
  }

  els.previewEmptyEl.classList.add("hidden");
  ctx.renderBreadcrumbs(tab);
  ctx.renderToolbar(tab);
  ctx.renderConflictBanner(tab);

  if (tab.kind === "source") {
    await api.hideIsolatedViews();
    els.gitDiffViewerEl.classList.add("hidden");
    els.terminalViewerEl.classList.add("hidden");
    els.pdfViewerEl.classList.add("hidden");
    els.isolatedViewHostEl.classList.add("hidden");
    els.sourceViewerEl.classList.remove("hidden");
    mountSourceTabEditor(ctx, tab);
    return;
  }

  if (tab.kind === "git-diff") {
    await api.hideIsolatedViews();
    els.sourceViewerEl.classList.add("hidden");
    els.terminalViewerEl.classList.add("hidden");
    els.pdfViewerEl.classList.add("hidden");
    els.isolatedViewHostEl.classList.add("hidden");
    els.gitDiffViewerEl.classList.remove("hidden");
    renderGitDiffContent(ctx, tab);
    return;
  }

  if (tab.kind === "terminal") {
    await api.hideIsolatedViews();
    els.sourceViewerEl.classList.add("hidden");
    els.gitDiffViewerEl.classList.add("hidden");
    els.pdfViewerEl.classList.add("hidden");
    els.isolatedViewHostEl.classList.add("hidden");
    els.terminalViewerEl.classList.remove("hidden");
    renderTerminalTab(ctx, tab);
    return;
  }

  if (tab.kind === "pdf") {
    await api.hideIsolatedViews();
    els.sourceViewerEl.classList.add("hidden");
    els.gitDiffViewerEl.classList.add("hidden");
    els.terminalViewerEl.classList.add("hidden");
    els.isolatedViewHostEl.classList.add("hidden");
    els.pdfViewerEl.classList.add("hidden");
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
    els.sourceViewerEl.classList.add("hidden");
    els.gitDiffViewerEl.classList.add("hidden");
    els.terminalViewerEl.classList.add("hidden");
    els.pdfViewerEl.classList.add("hidden");
    delete els.isolatedViewHostEl.dataset.viewReady;
    els.isolatedViewHostEl.classList.remove("hidden");
    // Wait one layout frame so isolatedViewHostEl has final non-zero bounds
    await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    const bounds = getIsolatedHostBounds(ctx);
    const res = await api.openIsolatedView({
      tabKey: tab.tabKey,
      kind: tab.kind === "html-isolated-browser" ? "html-preview" : "browser",
      url: tab.browserUrl ?? "about:blank",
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
      els.isolatedViewHostEl.dataset.viewReady = "true";
      if (state.activeTabKey === tab.tabKey) ctx.renderToolbar(tab);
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
  if (removed && removed.kind === "terminal" && removed.terminalSessionId) {
    await api.killTerminalSession(removed.terminalSessionId);
  }
  if (removed && (removed.kind === "html-isolated-browser" || removed.kind === "browser")) {
    await api.closeIsolatedView(tabKey);
  }
  if (state.activeTabKey === tabKey) {
    const next = state.openTabs[idx] ?? state.openTabs[idx - 1] ?? null;
    await ctx.activateTab(next ? next.tabKey : null);
  } else {
    ctx.renderTabStrip();
  }
}
