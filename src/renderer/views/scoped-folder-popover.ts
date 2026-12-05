import type { ChatWorkspaceBinding, FolderEntry } from "../../shared/contracts";
import { getActiveTab, type ShellContext } from "../state/shell-state";
import { installModalFocusTrap } from "./a11y-overlay";

type ProjectBinding = Extract<ChatWorkspaceBinding, { kind: "project" }>;

let keydownCleanup: (() => void) | null = null;
let previouslyFocusedEl: HTMLElement | null = null;
let loadSeq = 0;

export function isScopedFolderPopoverOpen(ctx: ShellContext): boolean {
  return !ctx.els.scopedFolderModalEl.classList.contains("hidden");
}

function expandAncestorDirs(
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

export async function closeScopedFolderPopover(
  ctx: ShellContext,
  options?: { restoreIsolatedView?: boolean },
): Promise<void> {
  const { els, state } = ctx;
  if (keydownCleanup) {
    keydownCleanup();
    keydownCleanup = null;
  }
  if (els.scopedFolderModalEl.classList.contains("hidden")) {
    return;
  }
  loadSeq += 1;
  els.scopedFolderModalEl.classList.add("hidden");
  els.scopedFolderModalEl.innerHTML = "";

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

export async function openScopedFolderPopover(
  ctx: ShellContext,
  owningBinding: ProjectBinding,
  initialRelativeDir: string,
): Promise<void> {
  const { els, state, api } = ctx;
  previouslyFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  ctx.hideSiblingPopover();
  await ctx.closeQuickSearch({ restoreIsolatedView: false });
  if (keydownCleanup) {
    keydownCleanup();
    keydownCleanup = null;
  }
  // Hide any active isolated WebContentsView while popover is open to prevent Windows HWND overlap.
  delete els.isolatedViewHostEl.dataset.viewReady;
  await api.hideIsolatedViews();

  let currentRelDir = initialRelativeDir.replace(/^\/+|\/+$/g, "");

  els.scopedFolderModalEl.innerHTML = "";
  const card = document.createElement("div");
  card.className = "overlay-card";
  card.addEventListener("click", (ev) => ev.stopPropagation());

  const header = document.createElement("div");
  header.className = "overlay-header";

  const titleGroup = document.createElement("div");
  titleGroup.className = "overlay-title-group";

  const scopeBadge = document.createElement("span");
  scopeBadge.className = "scope-badge";
  scopeBadge.textContent = "Scoped Folder";

  const titleEl = document.createElement("h2");
  titleEl.className = "overlay-title";
  titleEl.dataset.testid = "scoped-folder-title";

  titleGroup.append(scopeBadge, titleEl);

  const closeIconBtn = document.createElement("button");
  closeIconBtn.type = "button";
  closeIconBtn.className = "icon-btn";
  closeIconBtn.setAttribute("aria-label", "Close scoped folder popover");
  closeIconBtn.textContent = "×";
  closeIconBtn.addEventListener("click", () => {
    void closeScopedFolderPopover(ctx);
  });

  header.append(titleGroup, closeIconBtn);
  card.append(header);

  const listEl = document.createElement("div");
  listEl.className = "overlay-list";
  listEl.dataset.testid = "scoped-folder-list";
  card.append(listEl);

  const footer = document.createElement("div");
  footer.className = "overlay-footer";

  const note = document.createElement("span");
  note.textContent = "Sidebar workspace unchanged";

  const actions = document.createElement("div");
  actions.className = "overlay-footer-actions";

  const canSwitchSidebar = state.workspaces.some(
    (w) => w.workspaceId === owningBinding.workspaceId,
  );
  if (canSwitchSidebar) {
    const switchBtn = document.createElement("button");
    switchBtn.type = "button";
    switchBtn.className = "btn btn-primary";
    switchBtn.dataset.testid = "scoped-folder-switch-workspace-btn";
    switchBtn.textContent = `Switch Explorer to ${owningBinding.workspaceDisplayName}`;
    switchBtn.addEventListener("click", async () => {
      state.activeWorkspaceId = owningBinding.workspaceId;
      void api.syncUiState({ activeWorkspaceId: state.activeWorkspaceId });
      expandAncestorDirs(state.expandedDirsByWorkspace, owningBinding.workspaceId, currentRelDir);
      state.revealedTreePath = currentRelDir || null;
      await closeScopedFolderPopover(ctx, { restoreIsolatedView: true });
      ctx.renderWorkspaces();
      await ctx.renderFileTree();
    });
    actions.append(switchBtn);
  }

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "btn btn-subtle";
  closeBtn.dataset.testid = "scoped-folder-close-btn";
  closeBtn.textContent = "Close";
  closeBtn.addEventListener("click", () => {
    void closeScopedFolderPopover(ctx);
  });
  actions.append(closeBtn);

  footer.append(note, actions);
  card.append(footer);
  els.scopedFolderModalEl.append(card);
  els.scopedFolderModalEl.classList.remove("hidden");

  els.scopedFolderModalEl.onclick = (ev: MouseEvent) => {
    if (ev.target === els.scopedFolderModalEl) {
      void closeScopedFolderPopover(ctx);
    }
  };

  keydownCleanup = installModalFocusTrap(card, () => {
    void closeScopedFolderPopover(ctx);
  });

  const renderDir = async (relDir: string): Promise<void> => {
    const mySeq = ++loadSeq;
    currentRelDir = relDir;
    titleEl.textContent = relDir
      ? `${owningBinding.workspaceDisplayName} / ${relDir}`
      : owningBinding.workspaceDisplayName;

    const entries: FolderEntry[] = await api.listDirectory(owningBinding.workspaceRoot, relDir);
    if (mySeq !== loadSeq || !isScopedFolderPopoverOpen(ctx)) {
      return;
    }

    listEl.innerHTML = "";
    if (relDir !== "") {
      const parentRel = relDir.includes("/") ? relDir.slice(0, relDir.lastIndexOf("/")) : "";
      const upBtn = document.createElement("button");
      upBtn.type = "button";
      upBtn.className = "overlay-item";
      upBtn.dataset.testid = "scoped-folder-up-btn";
      const upLabel = document.createElement("span");
      upLabel.className = "overlay-item-name";
      upLabel.textContent = ".. (Parent folder)";
      upBtn.append(upLabel);
      upBtn.addEventListener("click", () => {
        void renderDir(parentRel);
      });
      listEl.append(upBtn);
    }

    if (entries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "overlay-empty";
      empty.textContent = "Folder is empty.";
      listEl.append(empty);
      return;
    }

    for (const entry of entries) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "overlay-item";
      item.dataset.testid = `scoped-folder-entry-${entry.relativePath}`;

      const nameEl = document.createElement("span");
      nameEl.className = "overlay-item-name";
      nameEl.textContent = entry.isDirectory ? `▸ ${entry.name}/` : `· ${entry.name}`;

      const pathEl = document.createElement("span");
      pathEl.className = "overlay-item-path";
      pathEl.textContent = entry.relativePath;

      item.append(nameEl, pathEl);
      item.addEventListener("click", async () => {
        if (entry.isDirectory) {
          await renderDir(entry.relativePath);
          return;
        }
        await closeScopedFolderPopover(ctx, { restoreIsolatedView: false });
        await ctx.openFileReference({
          chatId: state.activeChatId,
          messageId: "scoped-folder-popover",
          isRestoredMessage: false,
          owningBinding,
          rawTarget: entry.relativePath,
        });
      });
      listEl.append(item);
    }
  };

  await renderDir(currentRelDir);
  closeBtn.focus();
}
