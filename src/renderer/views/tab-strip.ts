import type { ShellContext } from "../state/shell-state";

export function renderTabStrip(ctx: ShellContext): void {
  const { state, els } = ctx;
  els.tabStripEl.innerHTML = "";
  for (const tab of state.openTabs) {
    const item = document.createElement("div");
    item.className = `tab-item${tab.tabKey === state.activeTabKey ? " active" : ""}`;
    item.dataset.testid = "preview-tab-item";
    item.dataset.tabKey = tab.tabKey;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "tab";
    btn.className = "tab-btn";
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
