import type { BrowserNavState } from "../../shared/contracts";
import { getAllOpenTabs, type OpenTab, type ShellContext } from "../state/shell-state";

interface UrlDraftState {
  value: string;
  dirty: boolean;
}

const urlDraftByTabKey = new Map<string, UrlDraftState>();

function pruneStaleDrafts(ctx: ShellContext): void {
  const activeKeys = new Set(getAllOpenTabs(ctx.state).map((t) => t.tabKey));
  for (const key of urlDraftByTabKey.keys()) {
    if (!activeKeys.has(key)) {
      urlDraftByTabKey.delete(key);
    }
  }
}

function getMountedBrowserForm(toolbarEl: HTMLElement, tabKey: string): HTMLFormElement | null {
  const form = toolbarEl.querySelector<HTMLFormElement>("form[data-browser-toolbar-tab-key]");
  if (!form || form.dataset.browserToolbarTabKey !== tabKey) {
    return null;
  }
  return form;
}

function updateBrowserToolbarInPlace(
  toolbarEl: HTMLElement,
  tab: OpenTab,
  options?: { forceSyncUrl?: boolean },
): boolean {
  const form = getMountedBrowserForm(toolbarEl, tab.tabKey);
  if (!form) {
    return false;
  }

  const backBtn = toolbarEl.querySelector<HTMLButtonElement>('[data-testid="browser-back-btn"]');
  const forwardBtn = toolbarEl.querySelector<HTMLButtonElement>('[data-testid="browser-forward-btn"]');
  const reloadBtn = toolbarEl.querySelector<HTMLButtonElement>('[data-testid="browser-reload-btn"]');
  const urlInput = toolbarEl.querySelector<HTMLInputElement>('[data-testid="browser-url-input"]');
  const loadingBadge = toolbarEl.querySelector<HTMLElement>('[data-testid="browser-loading-indicator"]');
  const devToolsBtn = toolbarEl.querySelector<HTMLButtonElement>('[data-testid="browser-devtools-btn"]');
  const badge = toolbarEl.querySelector<HTMLElement>('[data-testid="browser-profile-badge"]');

  const isLoading = Boolean(tab.browserIsLoading);
  if (backBtn) {
    backBtn.disabled = !tab.browserCanGoBack;
  }
  if (forwardBtn) {
    forwardBtn.disabled = !tab.browserCanGoForward;
  }
  if (reloadBtn) {
    reloadBtn.textContent = isLoading ? "…" : "↻";
    reloadBtn.title = isLoading ? "Loading… (click to reload)" : "Reload";
    reloadBtn.setAttribute("aria-busy", String(isLoading));
  }
  if (loadingBadge) {
    loadingBadge.textContent = "Loading…";
    loadingBadge.classList.toggle("hidden", !isLoading);
  }
  if (devToolsBtn) {
    devToolsBtn.className = tab.browserDevToolsOpen ? "btn btn-primary" : "btn btn-subtle";
    devToolsBtn.textContent = tab.browserDevToolsOpen ? "Close DevTools" : "DevTools";
  }
  if (badge) {
    badge.textContent = tab.browserProfileLabel ?? "Isolated: browser-profiles";
    badge.title = tab.browserProfilePath ?? "Isolated Electron browser profile";
  }
  if (urlInput) {
    const isFocused = document.activeElement === urlInput;
    const draft = urlDraftByTabKey.get(tab.tabKey);
    if (!isFocused && (options?.forceSyncUrl || !draft?.dirty)) {
      urlInput.value = tab.browserUrl ?? "";
    }
  }
  return true;
}

export function renderBrowserToolbar(ctx: ShellContext, tab: OpenTab): void {
  const { els, api } = ctx;
  pruneStaleDrafts(ctx);

  // Reuse existing browser toolbar DOM in-place for the same tab so #browser-url-input never loses focus.
  if (updateBrowserToolbarInPlace(els.previewToolbarEl, tab)) {
    return;
  }

  els.previewToolbarEl.replaceChildren();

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
    urlDraftByTabKey.delete(tab.tabKey);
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
    urlDraftByTabKey.delete(tab.tabKey);
    void api.browserControl(tab.tabKey, "forward");
  });

  const reloadBtn = document.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.className = "btn btn-subtle browser-nav-btn";
  reloadBtn.dataset.testid = "browser-reload-btn";
  reloadBtn.title = tab.browserIsLoading ? "Loading… (click to reload)" : "Reload";
  reloadBtn.textContent = tab.browserIsLoading ? "…" : "↻";
  reloadBtn.setAttribute("aria-busy", String(Boolean(tab.browserIsLoading)));
  reloadBtn.addEventListener("click", () => {
    urlDraftByTabKey.delete(tab.tabKey);
    void api.browserControl(tab.tabKey, "reload");
  });

  navGroup.append(backBtn, forwardBtn, reloadBtn);

  const form = document.createElement("form");
  form.className = "toolbar-group browser-url-form";
  form.dataset.browserToolbarTabKey = tab.tabKey;

  const input = document.createElement("input");
  input.id = "browser-url-input";
  input.type = "text";
  input.className = "url-input";
  const existingDraft = urlDraftByTabKey.get(tab.tabKey);
  input.value = existingDraft?.dirty ? existingDraft.value : (tab.browserUrl ?? "");
  input.placeholder = "Search Google or enter URL (e.g. github.com, localhost:3000)";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.dataset.testid = "browser-url-input";

  let selectAllOnNextMouseUp = false;
  input.addEventListener("mousedown", () => {
    if (document.activeElement !== input) {
      selectAllOnNextMouseUp = true;
    }
  });
  input.addEventListener("focus", () => {
    input.select();
  });
  input.addEventListener("blur", () => {
    selectAllOnNextMouseUp = false;
  });
  input.addEventListener("mouseup", (ev) => {
    if (selectAllOnNextMouseUp) {
      ev.preventDefault();
      input.select();
      selectAllOnNextMouseUp = false;
    }
  });
  input.addEventListener("input", () => {
    selectAllOnNextMouseUp = false;
    urlDraftByTabKey.set(tab.tabKey, { value: input.value, dirty: true });
  });
  input.addEventListener("keydown", (ev) => {
    if (ev.isComposing || ev.keyCode === 229) {
      return;
    }
    if (ev.key === "Enter") {
      ev.preventDefault();
      form.requestSubmit();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      urlDraftByTabKey.delete(tab.tabKey);
      input.value = tab.browserUrl ?? "";
      input.select();
    }
  });

  const goBtn = document.createElement("button");
  goBtn.type = "submit";
  goBtn.className = "btn btn-subtle";
  goBtn.dataset.testid = "browser-go-btn";
  goBtn.textContent = "Go";
  goBtn.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
  });

  const loadingIndicator = document.createElement("span");
  loadingIndicator.className = tab.browserIsLoading ? "dirty-badge" : "dirty-badge hidden";
  loadingIndicator.dataset.testid = "browser-loading-indicator";
  loadingIndicator.textContent = "Loading…";

  form.append(input, goBtn, loadingIndicator);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const submittedRaw = input.value.trim();
    if (!submittedRaw) {
      input.focus();
      return;
    }
    ctx.clearError();
    urlDraftByTabKey.delete(tab.tabKey);
    tab.browserIsLoading = true;
    updateBrowserToolbarInPlace(els.previewToolbarEl, tab);

    let res: { ok: true; url: string } | { ok: false; error: string };
    try {
      res = await api.navigateBrowserView(tab.tabKey, submittedRaw);
    } catch (err) {
      res = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    if (!res.ok) {
      tab.browserIsLoading = false;
      updateBrowserToolbarInPlace(els.previewToolbarEl, tab);
      ctx.showError("BLOCKED_NAVIGATION", res.error);
      return;
    }

    tab.browserUrl = res.url;
    tab.browserIsLoading = false;
    const latestDraft = urlDraftByTabKey.get(tab.tabKey);
    if (!latestDraft?.dirty) {
      input.value = res.url;
      if (document.activeElement === input) {
        input.blur();
      }
    }
    updateBrowserToolbarInPlace(els.previewToolbarEl, tab);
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
        if (!updateBrowserToolbarInPlace(els.previewToolbarEl, tab)) {
          ctx.renderToolbar(tab);
        }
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
  let urlChanged = false;
  if (tab.kind === "browser") {
    if (navState.url && navState.url !== tab.browserUrl) {
      urlChanged = true;
    }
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
    const isFocused = Boolean(urlInput && document.activeElement === urlInput);
    // If navigation actually changed the page URL while the URL input is unfocused, clear any stale draft.
    if (urlChanged && !isFocused) {
      urlDraftByTabKey.delete(tab.tabKey);
    }
    if (updateBrowserToolbarInPlace(ctx.els.previewToolbarEl, tab, { forceSyncUrl: urlChanged && !isFocused })) {
      return;
    }
  }

  ctx.renderToolbar(tab);
}
