import type { OpenTab, ShellContext } from "../state/shell-state";

export function renderToolbar(ctx: ShellContext, tab: OpenTab): void {
  const { state, els, api, pdfController } = ctx;
  els.previewToolbarEl.innerHTML = "";
  els.previewToolbarEl.classList.remove("hidden");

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
    const anchorText = tab.descriptor?.anchor
      ? ` · L${tab.descriptor.anchor.startLine}${tab.descriptor.anchor.endLine ? `-L${tab.descriptor.anchor.endLine}` : ""}`
      : "";
    info.textContent = `${tab.sourceData?.language ?? "text"} · ${tab.sourceData?.lineCount ?? 0} lines${anchorText}`;
    left.append(info);
    els.previewToolbarEl.append(left);

    if (tab.externallyModified) {
      const right = document.createElement("div");
      right.className = "toolbar-group";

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
      els.previewToolbarEl.append(right);
    }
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

    right.append(netToggleBtn, viewSourceBtn);
    els.previewToolbarEl.append(left, right);
    return;
  }

  if (tab.kind === "browser") {
    const form = document.createElement("form");
    form.className = "toolbar-group";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "url-input";
    input.value = tab.browserUrl ?? "";
    input.dataset.testid = "browser-url-input";
    const goBtn = document.createElement("button");
    goBtn.type = "submit";
    goBtn.className = "btn btn-subtle";
    goBtn.textContent = "Go";
    form.append(input, goBtn);

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      ctx.clearError();
      const res = await api.navigateBrowserView(tab.tabKey, input.value.trim());
      if (!res.ok) {
        ctx.showError("BLOCKED_NAVIGATION", res.error);
      } else {
        tab.browserUrl = res.url;
      }
    });

    const badge = document.createElement("span");
    badge.className = "toolbar-label";
    badge.textContent = "Isolated profile";
    els.previewToolbarEl.append(form, badge);
  }
}
