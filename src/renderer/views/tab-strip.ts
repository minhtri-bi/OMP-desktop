import type { ShellContext } from "../state/shell-state";

export function renderTabStrip(ctx: ShellContext): void {
  const { state, els } = ctx;
  const preserveTabFocus =
    document.activeElement instanceof HTMLElement &&
    els.tabStripEl.contains(document.activeElement) &&
    document.activeElement.getAttribute("role") === "tab";
  els.tabStripEl.innerHTML = "";
  state.openTabs.forEach((tab, index) => {
    const item = document.createElement("div");
    item.className = `tab-item${tab.tabKey === state.activeTabKey ? " active" : ""}`;
    item.dataset.testid = "preview-tab-item";
    item.dataset.tabKey = tab.tabKey;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "tab";
    btn.className = "tab-btn";
    btn.tabIndex = tab.tabKey === state.activeTabKey ? 0 : -1;
    btn.setAttribute("aria-selected", String(tab.tabKey === state.activeTabKey));
    btn.dataset.testid = `preview-tab-${tab.tabKey}`;

    const kindTag = document.createElement("span");
    kindTag.className = "tab-kind-tag";
    kindTag.textContent =
      tab.kind === "html-isolated-browser"
        ? "html"
        : tab.kind === "browser"
          ? "web"
          : tab.kind === "git-diff"
            ? "diff"
            : tab.kind === "terminal"
              ? "term"
              : tab.kind;

    const label = document.createElement("span");
    label.textContent = tab.title;
    btn.append(kindTag, label);
    if (tab.dirty) {
      const dirtyDot = document.createElement("span");
      dirtyDot.className = "tab-dirty-dot";
      dirtyDot.dataset.testid = "tab-dirty-dot";
      dirtyDot.title = "Unsaved changes";
      dirtyDot.setAttribute("aria-label", "Unsaved changes");
      dirtyDot.textContent = "●";
      btn.append(dirtyDot);
    }
    if (tab.externallyModified) {
      const dot = document.createElement("span");
      dot.className = "tab-modified-dot";
      dot.title = "Changed on disk";
      dot.setAttribute("aria-label", "Changed on disk");
      dot.textContent = "●";
      btn.append(dot);
    }
    btn.addEventListener("click", async () => {
      await ctx.activateTab(tab.tabKey);
    });
    btn.addEventListener("keydown", async (ev) => {
      const count = state.openTabs.length;
      if (count <= 1) return;
      let nextIdx = -1;
      if (ev.key === "ArrowRight") nextIdx = (index + 1) % count;
      else if (ev.key === "ArrowLeft") nextIdx = (index - 1 + count) % count;
      else if (ev.key === "Home") nextIdx = 0;
      else if (ev.key === "End") nextIdx = count - 1;
      if (nextIdx === -1) return;
      ev.preventDefault();
      const targetTab = state.openTabs[nextIdx];
      if (!targetTab) return;
      await ctx.activateTab(targetTab.tabKey);
      const nextBtn = Array.from(els.tabStripEl.querySelectorAll<HTMLButtonElement>('[role="tab"]'))[nextIdx];
      nextBtn?.focus();
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "icon-btn";
    closeBtn.setAttribute("aria-label", `Close ${tab.title}`);
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      await ctx.closeTab(tab.tabKey);
    });

    item.append(btn, closeBtn);
    els.tabStripEl.append(item);
  });

  if (preserveTabFocus) {
    els.tabStripEl.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
  }

  if (state.activeChatId) {
    void ctx.api.syncOpenTabsSnapshot(
      state.activeChatId,
      state.openTabs.map((tab) => ({
        tabKey: tab.tabKey,
        kind: tab.kind,
        title: tab.title,
        ...(tab.descriptor?.displayPath ? { displayPath: tab.descriptor.displayPath } : {}),
        active: tab.tabKey === state.activeTabKey,
      })),
    );
  }
}
