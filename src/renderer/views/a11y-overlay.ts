import type { WorkspaceDescriptor } from "../../shared/contracts";
import { getActiveTab, type ShellContext, type ShellElements } from "../state/shell-state";

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

let removeModalTrapCleanup: (() => void) | null = null;
let removeModalPrevFocus: HTMLElement | null = null;

export function hasVisibleShellOverlay(els: ShellElements): boolean {
  return (
    !els.breadcrumbSiblingsEl.classList.contains("hidden") ||
    !els.quickSearchModalEl.classList.contains("hidden") ||
    !els.scopedFolderModalEl.classList.contains("hidden") ||
    !els.worktreeModalEl.classList.contains("hidden") ||
    !els.ompSetupModalEl.classList.contains("hidden") ||
    !els.removeWorkspaceModalEl.classList.contains("hidden")
  );
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.classList.contains("hidden") && el.offsetParent !== null,
  );
}

/**
 * Installs a keyboard focus trap for a modal or popover container:
 * - Traps Tab / Shift+Tab strictly within visible focusable descendants
 * - Invokes `onEscape` on Escape
 * Returns a cleanup callback that removes the listener.
 */
export function installModalFocusTrap(container: HTMLElement, onEscape: () => void): () => void {
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      onEscape();
      return;
    }
    if (ev.key !== "Tab") {
      return;
    }
    const focusables = getFocusableElements(container);
    if (focusables.length === 0) {
      ev.preventDefault();
      return;
    }
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement as HTMLElement | null;
    const inside = active !== null && container.contains(active);

    if (ev.shiftKey) {
      if (!inside || active === first) {
        ev.preventDefault();
        last.focus();
      }
    } else if (!inside || active === last) {
      ev.preventDefault();
      first.focus();
    }
  };

  window.addEventListener("keydown", onKeyDown, true);
  return () => {
    window.removeEventListener("keydown", onKeyDown, true);
  };
}

export async function closeRemoveWorkspaceModal(
  ctx: ShellContext,
  options?: { restoreIsolatedView?: boolean },
): Promise<void> {
  if (removeModalTrapCleanup) {
    removeModalTrapCleanup();
    removeModalTrapCleanup = null;
  }
  const host = ctx.els.removeWorkspaceModalEl;
  if (host.classList.contains("hidden")) {
    removeModalPrevFocus = null;
    return;
  }
  host.classList.add("hidden");
  host.replaceChildren();
  host.onclick = null;
  if (options?.restoreIsolatedView !== false) {
    const activeTab = getActiveTab(ctx.state);
    if (activeTab && (activeTab.kind === "html-isolated-browser" || activeTab.kind === "browser")) {
      await ctx.activateTab(ctx.state.activeTabKey);
    } else {
      await ctx.syncActiveIsolatedViewBounds();
    }
    if (removeModalPrevFocus?.isConnected) {
      removeModalPrevFocus.focus();
    }
  }
  removeModalPrevFocus = null;
}

export async function openRemoveWorkspaceOverlay(
  ctx: ShellContext,
  ws: WorkspaceDescriptor,
  childChatCount: number,
  onConfirm: () => Promise<{ ok: boolean; error?: string }>,
): Promise<void> {
  const { els, api } = ctx;
  removeModalPrevFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;

  ctx.hideSiblingPopover();
  await ctx.closeQuickSearch({ restoreIsolatedView: false });
  await ctx.closeScopedFolderPopover({ restoreIsolatedView: false });
  await ctx.closeWorktreeModal({ restoreIsolatedView: false });
  await ctx.closeOmpSetupModal({ restoreIsolatedView: false });
  if (removeModalTrapCleanup) {
    removeModalTrapCleanup();
    removeModalTrapCleanup = null;
  }
  delete els.isolatedViewHostEl.dataset.viewReady;
  await api.hideIsolatedViews();

  const host = els.removeWorkspaceModalEl;
  host.replaceChildren();
  host.classList.remove("hidden");

  let confirming = false;
  const dismiss = (): void => {
    if (!confirming) {
      void closeRemoveWorkspaceModal(ctx);
    }
  };

  const card = document.createElement("div");
  card.className = "overlay-card remove-workspace-card";
  card.addEventListener("click", (ev) => ev.stopPropagation());

  const header = document.createElement("div");
  header.className = "overlay-header";

  const title = document.createElement("h3");
  title.className = "overlay-title";
  title.textContent = "Remove Folder from Workspace";

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "icon-btn";
  closeBtn.dataset.testid = "close-remove-workspace-btn";
  closeBtn.setAttribute("aria-label", "Close remove folder dialog");
  closeBtn.textContent = "\u00d7";
  closeBtn.addEventListener("click", dismiss);
  header.append(title, closeBtn);

  const body = document.createElement("div");
  body.className = "remove-workspace-body";

  const lead = document.createElement("p");
  lead.className = "remove-workspace-lead";
  const folderStrong = document.createElement("strong");
  folderStrong.textContent = ws.displayName;
  lead.append(
    document.createTextNode("Remove "),
    folderStrong,
    document.createTextNode(" from your workspace sidebar?"),
  );

  const metaWell = document.createElement("div");
  metaWell.className = "remove-workspace-meta";

  const pathLine = document.createElement("div");
  pathLine.className = "remove-workspace-path";
  pathLine.dataset.testid = "remove-workspace-path";
  pathLine.textContent = ws.workspaceRoot;

  const countLine = document.createElement("div");
  countLine.className = "remove-workspace-chat-count";
  countLine.dataset.testid = "remove-workspace-chat-count";
  countLine.textContent =
    childChatCount === 0
      ? "0 linked chats in this folder."
      : childChatCount === 1
        ? "1 linked chat in this folder will be cleared from the sidebar."
        : `${childChatCount} linked chats in this folder will be cleared from the sidebar.`;

  metaWell.append(pathLine, countLine);

  const safeNotice = document.createElement("div");
  safeNotice.className = "remove-workspace-safe-notice";
  safeNotice.dataset.testid = "remove-workspace-safe-notice";

  const safeBadge = document.createElement("span");
  safeBadge.className = "remove-workspace-safe-badge";
  safeBadge.setAttribute("aria-hidden", "true");
  safeBadge.textContent = "\u2713";

  const safeCopy = document.createElement("div");
  safeCopy.className = "remove-workspace-safe-copy";
  const safeLead = document.createElement("strong");
  safeLead.textContent = "Files and folders on your disk will NOT be deleted.";
  const safeDetail = document.createElement("span");
  safeDetail.textContent =
    " Only the sidebar entry and its chat threads are removed; you can re-open this folder anytime via Open Folder.";
  safeCopy.append(safeLead, safeDetail);
  safeNotice.append(safeBadge, safeCopy);

  const errorEl = document.createElement("p");
  errorEl.className = "dialog-form-error hidden";
  errorEl.dataset.testid = "remove-workspace-error";

  body.append(lead, metaWell, safeNotice, errorEl);

  const footer = document.createElement("div");
  footer.className = "overlay-footer";

  const footerNote = document.createElement("span");
  footerNote.textContent = "Sidebar list only \u00b7 disk untouched";

  const actions = document.createElement("div");
  actions.className = "overlay-footer-actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn-subtle";
  cancelBtn.dataset.testid = "cancel-remove-workspace-btn";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", dismiss);

  const confirmBtn = document.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = "btn btn-danger";
  confirmBtn.dataset.testid = "confirm-remove-workspace-btn";
  confirmBtn.textContent = "Remove Folder";
  confirmBtn.addEventListener("click", async () => {
    if (confirming) return;
    confirming = true;
    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    closeBtn.disabled = true;
    confirmBtn.textContent = "Removing...";
    errorEl.classList.add("hidden");
    try {
      const result = await onConfirm();
      if (!result.ok) {
        errorEl.textContent = result.error ?? "Could not remove folder from workspace list.";
        errorEl.classList.remove("hidden");
        confirming = false;
        confirmBtn.disabled = false;
        cancelBtn.disabled = false;
        closeBtn.disabled = false;
        confirmBtn.textContent = "Remove Folder";
      }
    } catch (err) {
      errorEl.textContent = err instanceof Error ? err.message : String(err);
      errorEl.classList.remove("hidden");
      confirming = false;
      confirmBtn.disabled = false;
      cancelBtn.disabled = false;
      closeBtn.disabled = false;
      confirmBtn.textContent = "Remove Folder";
    }
  });

  actions.append(cancelBtn, confirmBtn);
  footer.append(footerNote, actions);

  card.append(header, body, footer);
  host.append(card);

  host.onclick = (ev) => {
    if (ev.target === host) {
      dismiss();
    }
  };
  removeModalTrapCleanup = installModalFocusTrap(card, dismiss);
  cancelBtn.focus();
}
