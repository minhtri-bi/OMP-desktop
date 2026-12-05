import type { BrowserNavState } from "../../shared/contracts";
import { getAllOpenTabs, type OpenTab, type ShellContext } from "../state/shell-state";

export function renderBrowserToolbar(ctx: ShellContext, tab: OpenTab): void {
  const { els, api } = ctx;

  const navGroup = document.createElement("div");
  navGroup.className = "toolbar-group browser-nav-group";

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "btn btn-subtle browser-nav-btn";
  backBtn.dataset.testid = "browser-back-btn";
  backBtn.title = "Back";
  backBtn.textContent = "←";
  backBtn.disabled = !tab.browserCanGoBack;
  backBtn.addEventListener("click", () => {
    void api.browserControl(tab.tabKey, "back");
  });

  const forwardBtn = document.createElement("button");
  forwardBtn.type = "button";
  forwardBtn.className = "btn btn-subtle browser-nav-btn";
  forwardBtn.dataset.testid = "browser-forward-btn";
  forwardBtn.title = "Forward";
  forwardBtn.textContent = "→";
  forwardBtn.disabled = !tab.browserCanGoForward;
  forwardBtn.addEventListener("click", () => {
    void api.browserControl(tab.tabKey, "forward");
  });

  const reloadBtn = document.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.className = "btn btn-subtle browser-nav-btn";
  reloadBtn.dataset.testid = "browser-reload-btn";
  reloadBtn.title = "Reload";
  reloadBtn.textContent = tab.browserIsLoading ? "…" : "↻";
  reloadBtn.addEventListener("click", () => {
    void api.browserControl(tab.tabKey, "reload");
  });

  navGroup.append(backBtn, forwardBtn, reloadBtn);

  const form = document.createElement("form");
  form.className = "toolbar-group browser-url-form";

  const input = document.createElement("input");
  input.type = "text";
  input.className = "url-input";
  input.value = tab.browserUrl ?? "";
  input.placeholder = "https://... or localhost:3000";
  input.dataset.testid = "browser-url-input";

  const goBtn = document.createElement("button");
  goBtn.type = "submit";
  goBtn.className = "btn btn-subtle";
  goBtn.dataset.testid = "browser-go-btn";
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
      input.value = res.url;
    }
  });

  const rightGroup = document.createElement("div");
  rightGroup.className = "toolbar-group browser-right-group";

  const devToolsBtn = document.createElement("button");
  devToolsBtn.type = "button";
  devToolsBtn.className = tab.browserDevToolsOpen ? "btn btn-primary" : "btn btn-subtle";
  devToolsBtn.dataset.testid = "browser-devtools-btn";
  devToolsBtn.textContent = tab.browserDevToolsOpen ? "Close DevTools" : "DevTools";
  devToolsBtn.addEventListener("click", async () => {
    const res = await api.browserControl(tab.tabKey, "toggle-devtools");
    if (res.ok) {
      tab.browserDevToolsOpen = res.state.devToolsOpen;
      if (ctx.state.activeTabKey === tab.tabKey) {
        ctx.renderToolbar(tab);
      }
    }
  });

  const badge = document.createElement("span");
  badge.className = "browser-profile-badge";
  badge.dataset.testid = "browser-profile-badge";
  badge.textContent = tab.browserProfileLabel ?? "Isolated: browser-profiles";
  badge.title = tab.browserProfilePath ?? "Isolated Electron browser profile";

  rightGroup.append(devToolsBtn, badge);
  els.previewToolbarEl.append(navGroup, form, rightGroup);
}

export function handleBrowserNavState(ctx: ShellContext, navState: BrowserNavState): void {
  const tab = getAllOpenTabs(ctx.state).find((t) => t.tabKey === navState.tabKey);
  if (!tab) {
    return;
  }

  let titleChanged = false;
  if (tab.kind === "browser") {
    tab.browserUrl = navState.url;
    if (navState.title && navState.title.trim()) {
      const nextTitle = navState.title.trim().slice(0, 32);
      if (tab.title !== nextTitle) {
        tab.title = nextTitle;
        titleChanged = true;
      }
    }
  }
  tab.browserCanGoBack = navState.canGoBack;
  tab.browserCanGoForward = navState.canGoForward;
  tab.browserIsLoading = navState.isLoading;
  tab.browserDevToolsOpen = navState.devToolsOpen;
  tab.browserProfileLabel = navState.profileLabel;
  tab.browserProfilePath = navState.profilePath;

  if (titleChanged && ctx.state.openTabs.includes(tab)) {
    ctx.renderTabStrip();
  }

  if (ctx.state.activeTabKey !== tab.tabKey) {
    return;
  }

  if (tab.kind === "browser") {
    const urlInput = ctx.els.previewToolbarEl.querySelector<HTMLInputElement>(
      '[data-testid="browser-url-input"]',
    );
    if (urlInput && document.activeElement === urlInput) {
      const backBtn = ctx.els.previewToolbarEl.querySelector<HTMLButtonElement>(
        '[data-testid="browser-back-btn"]',
      );
      const fwdBtn = ctx.els.previewToolbarEl.querySelector<HTMLButtonElement>(
        '[data-testid="browser-forward-btn"]',
      );
      const reloadBtn = ctx.els.previewToolbarEl.querySelector<HTMLButtonElement>(
        '[data-testid="browser-reload-btn"]',
      );
      const dtBtn = ctx.els.previewToolbarEl.querySelector<HTMLButtonElement>(
        '[data-testid="browser-devtools-btn"]',
      );
      if (backBtn) backBtn.disabled = !navState.canGoBack;
      if (fwdBtn) fwdBtn.disabled = !navState.canGoForward;
      if (reloadBtn) reloadBtn.textContent = navState.isLoading ? "…" : "↻";
      if (dtBtn) {
        dtBtn.className = navState.devToolsOpen ? "btn btn-primary" : "btn btn-subtle";
        dtBtn.textContent = navState.devToolsOpen ? "Close DevTools" : "DevTools";
      }
      return;
    }
  }

  ctx.renderToolbar(tab);
}
