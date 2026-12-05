import type { WorkspaceDescriptor, WorkspaceSearchEntry } from "../../shared/contracts";
import {
  getActiveChat,
  getActiveTab,
  getActiveWorkspace,
  type ShellContext,
} from "../state/shell-state";

let searchSeq = 0;
let previouslyFocusedEl: HTMLElement | null = null;
let keydownCleanup: (() => void) | null = null;

export function isQuickSearchOpen(ctx: ShellContext): boolean {
  return !ctx.els.quickSearchModalEl.classList.contains("hidden");
}

function resolveSearchWorkspace(ctx: ShellContext): WorkspaceDescriptor | null {
  const activeWs = getActiveWorkspace(ctx.state);
  if (activeWs) {
    return activeWs;
  }
  const activeChat = getActiveChat(ctx.state);
  if (activeChat && activeChat.owningBinding.kind === "project") {
    return {
      workspaceId: activeChat.owningBinding.workspaceId,
      workspaceRoot: activeChat.owningBinding.workspaceRoot,
      displayName: activeChat.owningBinding.workspaceDisplayName,
    };
  }
  return null;
}

export async function closeQuickSearch(
  ctx: ShellContext,
  options?: { restoreIsolatedView?: boolean },
): Promise<void> {
  const { els, state } = ctx;
  if (keydownCleanup) {
    keydownCleanup();
    keydownCleanup = null;
  }
  if (els.quickSearchModalEl.classList.contains("hidden")) {
    return;
  }
  searchSeq += 1;
  els.quickSearchModalEl.classList.add("hidden");
  els.quickSearchModalEl.innerHTML = "";

  const shouldRestore = options?.restoreIsolatedView !== false;
  if (shouldRestore) {
    const activeTab = getActiveTab(state);
    if (activeTab && (activeTab.kind === "html-isolated-browser" || activeTab.kind === "browser")) {
      await ctx.activateTab(state.activeTabKey);
    }
    previouslyFocusedEl?.focus();
  }
  previouslyFocusedEl = null;
}

export async function openQuickSearch(ctx: ShellContext): Promise<void> {
  const { els, state, api } = ctx;
  if (isQuickSearchOpen(ctx)) {
    const existingInput = els.quickSearchModalEl.querySelector<HTMLInputElement>(
      '[data-testid="quick-search-input"]',
    );
    existingInput?.focus();
    existingInput?.select();
    return;
  }

  previouslyFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  ctx.hideSiblingPopover();
  await ctx.closeScopedFolderPopover({ restoreIsolatedView: false });
  // Hide any active isolated WebContentsView before displaying modal to prevent Windows HWND overlap.
  delete els.isolatedViewHostEl.dataset.viewReady;
  await api.hideIsolatedViews();

  const targetWorkspace = resolveSearchWorkspace(ctx);
  els.quickSearchModalEl.innerHTML = "";

  const card = document.createElement("div");
  card.className = "overlay-card";
  card.addEventListener("click", (ev) => ev.stopPropagation());

  const header = document.createElement("div");
  header.className = "overlay-header";

  const titleGroup = document.createElement("div");
  titleGroup.className = "overlay-title-group";

  const title = document.createElement("h2");
  title.className = "overlay-title";
  title.textContent = "Quick File Search";

  const scopeBadge = document.createElement("span");
  scopeBadge.className = targetWorkspace ? "scope-badge" : "scope-badge standalone";
  scopeBadge.dataset.testid = "quick-search-scope";
  scopeBadge.textContent = targetWorkspace
    ? `Workspace: ${targetWorkspace.displayName}`
    : "No workspace open";

  titleGroup.append(title, scopeBadge);

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "icon-btn";
  closeBtn.dataset.testid = "quick-search-close-btn";
  closeBtn.setAttribute("aria-label", "Close quick file search");
  closeBtn.textContent = "×";
  closeBtn.addEventListener("click", () => {
    void closeQuickSearch(ctx);
  });

  header.append(titleGroup, closeBtn);
  card.append(header);

  const onBackdropClick = (ev: MouseEvent) => {
    if (ev.target === els.quickSearchModalEl) {
      void closeQuickSearch(ctx);
    }
  };
  els.quickSearchModalEl.onclick = onBackdropClick;

  if (!targetWorkspace) {
    const emptyMsg = document.createElement("div");
    emptyMsg.className = "overlay-empty";
    emptyMsg.dataset.testid = "quick-search-empty";
    emptyMsg.textContent =
      "Open a folder first to search workspace files. Standalone chats do not have folder scope.";
    card.append(emptyMsg);
    els.quickSearchModalEl.append(card);
    els.quickSearchModalEl.classList.remove("hidden");

    const onEsc = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        void closeQuickSearch(ctx);
      }
    };
    window.addEventListener("keydown", onEsc);
    keydownCleanup = () => window.removeEventListener("keydown", onEsc);
    closeBtn.focus();
    return;
  }

  const searchRow = document.createElement("div");
  searchRow.className = "overlay-search-row";

  const input = document.createElement("input");
  input.type = "text";
  input.className = "quick-search-input";
  input.placeholder = `Search files in ${targetWorkspace.displayName}...`;
  input.autocomplete = "off";
  input.spellcheck = false;
  input.dataset.testid = "quick-search-input";
  searchRow.append(input);
  card.append(searchRow);

  const resultsList = document.createElement("div");
  resultsList.className = "overlay-list";
  resultsList.setAttribute("role", "listbox");
  resultsList.dataset.testid = "quick-search-results";
  card.append(resultsList);

  const footer = document.createElement("div");
  footer.className = "overlay-footer";
  const hint = document.createElement("span");
  hint.textContent = "↑/↓ to navigate · Enter to open · Esc to close";
  const countEl = document.createElement("span");
  countEl.dataset.testid = "quick-search-count";
  footer.append(hint, countEl);
  card.append(footer);

  els.quickSearchModalEl.append(card);
  els.quickSearchModalEl.classList.remove("hidden");

  let entries: WorkspaceSearchEntry[] = [];
  let selectedIndex = 0;

  const openEntry = async (entry: WorkspaceSearchEntry): Promise<void> => {
    await closeQuickSearch(ctx, { restoreIsolatedView: false });
    await ctx.openFileReference({
      chatId: state.activeChatId,
      messageId: "quick-search",
      isRestoredMessage: false,
      owningBinding: {
        kind: "project",
        workspaceId: targetWorkspace.workspaceId,
        workspaceRoot: targetWorkspace.workspaceRoot,
        workspaceDisplayName: targetWorkspace.displayName,
      },
      rawTarget: entry.relativePath,
    });
    const activeTab = getActiveTab(state);
    if (
      activeTab &&
      (activeTab.kind === "html-isolated-browser" || activeTab.kind === "browser") &&
      !els.linkErrorBannerEl.classList.contains("hidden")
    ) {
      await ctx.activateTab(state.activeTabKey);
    }
  };

  const renderResults = (): void => {
    resultsList.innerHTML = "";
    if (entries.length === 0) {
      const emptyEl = document.createElement("div");
      emptyEl.className = "overlay-empty";
      emptyEl.dataset.testid = "quick-search-empty";
      emptyEl.textContent = "No matching files inside this workspace.";
      resultsList.append(emptyEl);
      countEl.textContent = "0 files";
      return;
    }

    if (selectedIndex >= entries.length) {
      selectedIndex = 0;
    }
    countEl.textContent = `${entries.length} file${entries.length === 1 ? "" : "s"}`;

    entries.forEach((entry, idx) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = idx === selectedIndex ? "overlay-item selected" : "overlay-item";
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(idx === selectedIndex));
      item.dataset.testid = `quick-search-item-${entry.relativePath}`;

      const nameEl = document.createElement("span");
      nameEl.className = "overlay-item-name";
      nameEl.textContent = entry.name;

      const pathEl = document.createElement("span");
      pathEl.className = "overlay-item-path";
      pathEl.textContent = entry.relativePath;

      item.append(nameEl, pathEl);
      item.addEventListener("mouseenter", () => {
        if (selectedIndex !== idx) {
          selectedIndex = idx;
          renderResults();
        }
      });
      item.addEventListener("click", () => {
        void openEntry(entry);
      });
      resultsList.append(item);
      if (idx === selectedIndex) {
        item.scrollIntoView({ block: "nearest" });
      }
    });
  };

  const runSearch = async (query: string): Promise<void> => {
    const mySeq = ++searchSeq;
    const res = await api.searchWorkspaceFiles(targetWorkspace.workspaceId, query, 50);
    if (mySeq !== searchSeq || !isQuickSearchOpen(ctx)) {
      return;
    }
    entries = res?.entries ?? [];
    selectedIndex = 0;
    renderResults();
  };

  input.addEventListener("input", () => {
    void runSearch(input.value);
  });

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      void closeQuickSearch(ctx);
      return;
    }
    if (ev.key === "ArrowDown" && entries.length > 0) {
      ev.preventDefault();
      selectedIndex = (selectedIndex + 1) % entries.length;
      renderResults();
      return;
    }
    if (ev.key === "ArrowUp" && entries.length > 0) {
      ev.preventDefault();
      selectedIndex = (selectedIndex - 1 + entries.length) % entries.length;
      renderResults();
      return;
    }
    if (ev.key === "Enter" && ev.target === input && entries.length > 0) {
      ev.preventDefault();
      const chosen = entries[selectedIndex];
      if (chosen) {
        void openEntry(chosen);
      }
    }
  };
  window.addEventListener("keydown", onKeyDown);
  keydownCleanup = () => window.removeEventListener("keydown", onKeyDown);

  input.focus();
  await runSearch("");
}
