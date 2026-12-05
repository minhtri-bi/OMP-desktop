import type { OpenTab, ShellContext } from "../state/shell-state";
import { renderBrowserToolbar } from "./browser-toolbar";
import { formatByteSize } from "./media-preview";
import { renderMediaToolbar } from "./media-toolbar";

export function renderConflictBanner(ctx: ShellContext, tab: OpenTab | undefined): void {
  const banner = ctx.els.sourceConflictBannerEl;
  banner.innerHTML = "";
  if (!tab || tab.kind !== "source" || !tab.saveConflict) {
    banner.classList.add("hidden");
    return;
  }

  const body = document.createElement("div");
  body.className = "conflict-banner-body";

  const title = document.createElement("strong");
  title.textContent = "Disk Conflict";

  const msg = document.createElement("span");
  msg.textContent =
    tab.saveConflict.message ||
    "File changed on disk by another process (e.g., OMP). Choose how to resolve:";

  body.append(title, msg);

  const actions = document.createElement("div");
  actions.className = "conflict-banner-actions";

  const reloadBtn = document.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.className = "btn btn-subtle";
  reloadBtn.dataset.testid = "source-conflict-reload-btn";
  reloadBtn.textContent = "Reload from Disk";
  reloadBtn.disabled = Boolean(tab.saving);
  reloadBtn.addEventListener("click", () => {
    void ctx.reloadSourceTab(tab.tabKey);
  });

  const overwriteBtn = document.createElement("button");
  overwriteBtn.type = "button";
  overwriteBtn.className = "btn btn-danger";
  overwriteBtn.dataset.testid = "source-conflict-overwrite-btn";
  overwriteBtn.textContent = "Overwrite Disk";
  overwriteBtn.disabled = Boolean(tab.saving);
  overwriteBtn.addEventListener("click", () => {
    void ctx.saveSourceTab(tab.tabKey, { forceOverwrite: true });
  });

  actions.append(reloadBtn, overwriteBtn);
  banner.append(body, actions);
  banner.classList.remove("hidden");
}

export function renderToolbar(ctx: ShellContext, tab: OpenTab): void {
  const { state, els, api, pdfController } = ctx;
  els.previewToolbarEl.classList.remove("hidden");

  if (tab.kind === "browser") {
    // Reuse mounted in-place browser toolbar when supported (#browser-url-input present),
    // clearing stale non-browser or legacy toolbar DOM otherwise.
    if (!els.previewToolbarEl.querySelector("#browser-url-input")) {
      els.previewToolbarEl.innerHTML = "";
    }
    renderBrowserToolbar(ctx, tab);
    return;
  }

  els.previewToolbarEl.innerHTML = "";

  if (tab.kind === "pdf") {
    const navGroup = document.createElement("div");
    navGroup.className = "toolbar-group";

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "btn btn-subtle";
    prevBtn.textContent = "Prev";
    prevBtn.dataset.testid = "pdf-prev-page";

    const pageIndicator = document.createElement("span");
    pageIndicator.className = "toolbar-label";
    pageIndicator.dataset.testid = "pdf-page-indicator";
    pageIndicator.textContent = `Page ${tab.pdfPage ?? 1} / ${tab.pdfTotalPages ?? "?"}`;

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "btn btn-subtle";
    nextBtn.textContent = "Next";
    nextBtn.dataset.testid = "pdf-next-page";

    prevBtn.addEventListener("click", async () => {
      const next = await pdfController.goToPage((tab.pdfPage ?? 1) - 1);
      tab.pdfPage = next.currentPage;
      tab.pdfTotalPages = next.totalPages;
      renderToolbar(ctx, tab);
    });
    nextBtn.addEventListener("click", async () => {
      const next = await pdfController.goToPage((tab.pdfPage ?? 1) + 1);
      tab.pdfPage = next.currentPage;
      tab.pdfTotalPages = next.totalPages;
      renderToolbar(ctx, tab);
    });

    navGroup.append(prevBtn, pageIndicator, nextBtn);

    const zoomGroup = document.createElement("div");
    zoomGroup.className = "toolbar-group";

    const zoomOutBtn = document.createElement("button");
    zoomOutBtn.type = "button";
    zoomOutBtn.className = "btn btn-subtle";
    zoomOutBtn.textContent = "-";
    zoomOutBtn.dataset.testid = "pdf-zoom-out";

    const zoomIndicator = document.createElement("span");
    zoomIndicator.className = "toolbar-label";
    zoomIndicator.dataset.testid = "pdf-zoom-indicator";
    zoomIndicator.textContent = `${Math.round((tab.pdfZoom ?? 1) * 100)}%`;

    const zoomInBtn = document.createElement("button");
    zoomInBtn.type = "button";
    zoomInBtn.className = "btn btn-subtle";
    zoomInBtn.textContent = "+";
    zoomInBtn.dataset.testid = "pdf-zoom-in";

    zoomOutBtn.addEventListener("click", async () => {
      const next = await pdfController.setZoom((tab.pdfZoom ?? 1) - 0.25);
      tab.pdfZoom = next.zoom;
      renderToolbar(ctx, tab);
    });
    zoomInBtn.addEventListener("click", async () => {
      const next = await pdfController.setZoom((tab.pdfZoom ?? 1) + 0.25);
      tab.pdfZoom = next.zoom;
      renderToolbar(ctx, tab);
    });

    zoomGroup.append(zoomOutBtn, zoomIndicator, zoomInBtn);
    els.previewToolbarEl.append(navGroup, zoomGroup);
    return;
  }

  if (tab.kind === "source") {
    const left = document.createElement("div");
    left.className = "toolbar-group";
    const info = document.createElement("span");
    info.className = "toolbar-label";
    info.dataset.testid = "source-meta";
    if (tab.sourceData?.isBinary) {
      info.textContent = `binary · ${formatByteSize(tab.sourceData.byteLength ?? 0)}`;
    } else {
      const anchorText = tab.descriptor?.anchor
        ? ` · L${tab.descriptor.anchor.startLine}${tab.descriptor.anchor.endLine ? `-L${tab.descriptor.anchor.endLine}` : ""}`
        : "";
      const liveLineCount = (tab.draftContent ?? tab.sourceData?.content ?? "").split(/\r?\n/).length;
      info.textContent = `${tab.sourceData?.language ?? "text"} · ${liveLineCount} lines${anchorText}`;
    }
    left.append(info);

    if (tab.readOnlyReason) {
      const roBadge = document.createElement("span");
      roBadge.className = "readonly-badge";
      roBadge.dataset.testid = "source-readonly-badge";
      roBadge.textContent = tab.readOnlyReason;
      left.append(roBadge);
    } else if (tab.dirty) {
      const dirtyBadge = document.createElement("span");
      dirtyBadge.className = "dirty-badge";
      dirtyBadge.dataset.testid = "source-dirty-badge";
      dirtyBadge.textContent = tab.saving ? "Saving…" : "Unsaved";
      left.append(dirtyBadge);
    }

    const right = document.createElement("div");
    right.className = "toolbar-group";

    if (tab.sourceData?.language === "markdown" && !tab.sourceData.isBinary) {
      const toggleGroup = document.createElement("div");
      toggleGroup.className = "toolbar-segmented";
      toggleGroup.dataset.testid = "markdown-mode-toggle";

      const isPreview = tab.markdownViewMode === "preview";

      const srcBtn = document.createElement("button");
      srcBtn.type = "button";
      srcBtn.className = isPreview ? "btn btn-subtle" : "btn btn-primary";
      srcBtn.dataset.testid = "markdown-source-btn";
      srcBtn.setAttribute("aria-pressed", String(!isPreview));
      srcBtn.textContent = "Source";
      srcBtn.addEventListener("click", () => {
        if (tab.markdownViewMode === "source") return;
        tab.markdownViewMode = "source";
        void ctx.activateTab(tab.tabKey);
      });

      const prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = isPreview ? "btn btn-primary" : "btn btn-subtle";
      prevBtn.dataset.testid = "markdown-preview-btn";
      prevBtn.setAttribute("aria-pressed", String(isPreview));
      prevBtn.textContent = "Preview";
      prevBtn.addEventListener("click", () => {
        if (tab.markdownViewMode === "preview") return;
        tab.markdownViewMode = "preview";
        void ctx.activateTab(tab.tabKey);
      });

      toggleGroup.append(srcBtn, prevBtn);
      right.append(toggleGroup);
    }

    if (tab.externallyModified && !tab.saveConflict) {
      const badge = document.createElement("span");
      badge.className = "external-change-badge";
      badge.dataset.testid = "source-external-change-badge";
      badge.textContent = "Changed on disk";

      const reloadBtn = document.createElement("button");
      reloadBtn.type = "button";
      reloadBtn.className = "btn btn-subtle";
      reloadBtn.dataset.testid = "source-reload-btn";
      reloadBtn.textContent = "Reload";
      reloadBtn.addEventListener("click", () => {
        void ctx.reloadSourceTab(tab.tabKey);
      });

      right.append(badge, reloadBtn);
    }

    if (!tab.readOnlyReason) {
      const revertBtn = document.createElement("button");
      revertBtn.type = "button";
      revertBtn.className = "btn btn-subtle";
      revertBtn.dataset.testid = "source-revert-btn";
      revertBtn.textContent = "Revert";
      revertBtn.disabled = !tab.dirty || Boolean(tab.saving);
      revertBtn.addEventListener("click", () => {
        ctx.revertSourceTab(tab.tabKey);
      });

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = tab.dirty ? "btn btn-primary" : "btn btn-subtle";
      saveBtn.dataset.testid = "source-save-btn";
      saveBtn.title = "Save (Ctrl+S)";
      saveBtn.textContent = tab.saving ? "Saving…" : "Save";
      saveBtn.disabled = !tab.dirty || Boolean(tab.saving);
      saveBtn.addEventListener("click", () => {
        void ctx.saveSourceTab(tab.tabKey);
      });

      right.append(revertBtn, saveBtn);
    }

    els.previewToolbarEl.append(left, right);
    return;
  }

  if (tab.kind === "git-diff") {
    const diff = tab.gitDiffData;
    const left = document.createElement("div");
    left.className = "toolbar-group";

    const pathLabel = document.createElement("span");
    pathLabel.className = "toolbar-label";
    pathLabel.dataset.testid = "git-diff-meta";
    pathLabel.textContent = diff
      ? `${diff.workspaceDisplayName} / ${diff.relativePath} · ${diff.status}`
      : tab.title;

    const stats = document.createElement("span");
    stats.className = "diff-stats-pill";
    stats.dataset.testid = "git-diff-stats";
    stats.textContent = diff ? `+${diff.additions} -${diff.deletions}` : "";
    left.append(pathLabel, stats);

    const right = document.createElement("div");
    right.className = "toolbar-group";

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "btn btn-subtle";
    refreshBtn.dataset.testid = "git-diff-refresh-btn";
    refreshBtn.textContent = "Refresh";
    refreshBtn.addEventListener("click", () => {
      void ctx.refreshGitDiffTab(tab.tabKey);
    });

    const commentFileBtn = document.createElement("button");
    commentFileBtn.type = "button";
    commentFileBtn.className = "btn btn-subtle";
    commentFileBtn.dataset.testid = "git-diff-comment-file-btn";
    commentFileBtn.textContent = "Comment on File";
    commentFileBtn.addEventListener("click", () => {
      if (!diff) return;
      ctx.insertReviewCommentIntoComposer(`Review changes in \`${diff.relativePath}\`:\n`);
    });

    const openEditorBtn = document.createElement("button");
    openEditorBtn.type = "button";
    openEditorBtn.className = "btn btn-subtle";
    openEditorBtn.dataset.testid = "git-diff-open-editor-btn";
    openEditorBtn.textContent = "Open in Editor";
    openEditorBtn.disabled = !diff || diff.status === "deleted" || !tab.owningBinding;
    openEditorBtn.addEventListener("click", () => {
      if (!diff || !tab.owningBinding) return;
      void ctx.openFileReference({
        chatId: state.activeChatId,
        messageId: "git-diff",
        isRestoredMessage: false,
        owningBinding: tab.owningBinding,
        rawTarget: diff.relativePath,
        preferSourceView: true,
      });
    });

    right.append(refreshBtn, commentFileBtn, openEditorBtn);
    els.previewToolbarEl.append(left, right);
    return;
  }

  if (tab.kind === "terminal") {
    const left = document.createElement("div");
    left.className = "toolbar-group";

    const wsName =
      tab.owningBinding?.kind === "project" ? tab.owningBinding.workspaceDisplayName : "workspace";
    const info = document.createElement("span");
    info.className = "toolbar-label";
    info.textContent = `${wsName} · ${tab.terminalShellLabel ?? "Shell"}`;

    const status = document.createElement("span");
    status.className = tab.terminalRunning ? "dirty-badge" : "readonly-badge";
    status.dataset.testid = "terminal-status";
    status.textContent = tab.terminalRunning
      ? "Running"
      : `Exited (${tab.terminalExitCode ?? 0})`;
    left.append(info, status);

    const right = document.createElement("div");
    right.className = "toolbar-group";

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "btn btn-subtle";
    clearBtn.dataset.testid = "terminal-clear-btn";
    clearBtn.textContent = "Clear";
    clearBtn.addEventListener("click", () => {
      ctx.clearTerminalTab(tab.tabKey);
    });

    const restartBtn = document.createElement("button");
    restartBtn.type = "button";
    restartBtn.className = "btn btn-subtle";
    restartBtn.dataset.testid = "terminal-restart-btn";
    restartBtn.textContent = "Restart";
    restartBtn.addEventListener("click", () => {
      void ctx.restartTerminalTab(tab.tabKey);
    });

    const killBtn = document.createElement("button");
    killBtn.type = "button";
    killBtn.className = "btn btn-danger";
    killBtn.dataset.testid = "terminal-kill-btn";
    killBtn.textContent = "Kill";
    killBtn.disabled = !tab.terminalRunning;
    killBtn.addEventListener("click", () => {
      void ctx.killTerminalTab(tab.tabKey);
    });

    right.append(clearBtn, restartBtn, killBtn);
    els.previewToolbarEl.append(left, right);
    return;
  }

  if (tab.kind === "html-isolated-browser") {
    const left = document.createElement("div");
    left.className = "toolbar-group";
    const originBadge = document.createElement("span");
    originBadge.className = "toolbar-label";
    originBadge.dataset.testid = "html-preview-origin";
    originBadge.textContent = tab.browserUrl ?? "";
    left.append(originBadge);

    const right = document.createElement("div");
    right.className = "toolbar-group";

    const netToggleBtn = document.createElement("button");
    netToggleBtn.type = "button";
    netToggleBtn.className = "btn btn-subtle";
    netToggleBtn.dataset.testid = "html-network-toggle";
    netToggleBtn.textContent = tab.allowExternalNetwork
      ? "External Network: Allowed"
      : "External Network: Blocked";
    netToggleBtn.addEventListener("click", async () => {
      const res = await api.setIsolatedViewNetworkPolicy(tab.tabKey, !tab.allowExternalNetwork);
      if (res.ok) {
        tab.allowExternalNetwork = res.allowExternalNetwork;
        renderToolbar(ctx, tab);
      }
    });

    const viewSourceBtn = document.createElement("button");
    viewSourceBtn.type = "button";
    viewSourceBtn.className = "btn btn-subtle";
    viewSourceBtn.dataset.testid = "html-view-source-btn";
    viewSourceBtn.textContent = "View Source";
    viewSourceBtn.addEventListener("click", async () => {
      if (!tab.descriptor || !tab.owningBinding) return;
      await ctx.openFileReference({
        chatId: state.activeChatId,
        messageId: "view-source",
        isRestoredMessage: false,
        owningBinding: tab.owningBinding,
        rawTarget: tab.descriptor.canonicalPath,
        preferSourceView: true,
      });
    });

    const devToolsBtn = document.createElement("button");
    devToolsBtn.type = "button";
    devToolsBtn.className = tab.browserDevToolsOpen ? "btn btn-primary" : "btn btn-subtle";
    devToolsBtn.dataset.testid = "html-devtools-btn";
    devToolsBtn.textContent = tab.browserDevToolsOpen ? "Close DevTools" : "DevTools";
    devToolsBtn.addEventListener("click", async () => {
      const res = await api.browserControl(tab.tabKey, "toggle-devtools");
      if (res.ok) {
        tab.browserDevToolsOpen = res.state.devToolsOpen;
        renderToolbar(ctx, tab);
      }
    });

    right.append(netToggleBtn, devToolsBtn, viewSourceBtn);
    els.previewToolbarEl.append(left, right);
    return;
  }

  if (tab.kind === "image" || tab.kind === "spreadsheet" || tab.kind === "docx") {
    renderMediaToolbar(ctx, tab);
  }
}
