import type { ChatWorkspaceBinding } from "../../shared/contracts";
import { getActiveTab, type OpenTab, type ShellContext } from "../state/shell-state";
import { installModalFocusTrap } from "./a11y-overlay";

let popoverCleanup: (() => void) | null = null;
let previouslyFocusedEl: HTMLElement | null = null;

function clearPopoverListeners(): void {
  if (popoverCleanup) {
    popoverCleanup();
    popoverCleanup = null;
  }
}

export function hideSiblingPopover(ctx: ShellContext): void {
  clearPopoverListeners();
  ctx.els.breadcrumbSiblingsEl.classList.add("hidden");
  ctx.els.breadcrumbSiblingsEl.innerHTML = "";
  previouslyFocusedEl = null;
}

async function closeSiblingPopover(
  ctx: ShellContext,
  options?: { restoreIsolatedView?: boolean },
): Promise<void> {
  const { state, els } = ctx;
  clearPopoverListeners();
  if (els.breadcrumbSiblingsEl.classList.contains("hidden")) {
    previouslyFocusedEl = null;
    return;
  }
  const toFocus = previouslyFocusedEl;
  previouslyFocusedEl = null;
  els.breadcrumbSiblingsEl.classList.add("hidden");
  els.breadcrumbSiblingsEl.innerHTML = "";

  if (options?.restoreIsolatedView !== false) {
    const active = getActiveTab(state);
    if (active && (active.kind === "html-isolated-browser" || active.kind === "browser")) {
      await ctx.activateTab(state.activeTabKey);
    }
    toFocus?.focus();
  }
}

export async function toggleBreadcrumbSiblings(
  ctx: ShellContext,
  projectBinding: Extract<ChatWorkspaceBinding, { kind: "project" }>,
  relativeDir: string,
): Promise<void> {
  const { state, els, api } = ctx;
  if (!els.breadcrumbSiblingsEl.classList.contains("hidden")) {
    await closeSiblingPopover(ctx, { restoreIsolatedView: true });
    return;
  }

  previouslyFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // Hide active isolated WebContentsView while popover is open to prevent Windows HWND/overlay overlap
  delete els.isolatedViewHostEl.dataset.viewReady;
  await api.hideIsolatedViews();
  const entries = await api.listDirectory(projectBinding.workspaceRoot, relativeDir);
  els.breadcrumbSiblingsEl.innerHTML = "";
  els.breadcrumbSiblingsEl.setAttribute("role", "menu");
  els.breadcrumbSiblingsEl.setAttribute("aria-label", "Folder siblings");

  const items: HTMLButtonElement[] = [];
  for (const entry of entries) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "tree-row";
    row.setAttribute("role", "menuitem");
    row.textContent = entry.isDirectory ? `▸ ${entry.name}/` : `· ${entry.name}`;
    row.addEventListener("click", async () => {
      hideSiblingPopover(ctx);
      await ctx.openFileReference({
        chatId: state.activeChatId,
        messageId: "breadcrumb",
        isRestoredMessage: false,
        owningBinding: projectBinding,
        rawTarget: entry.relativePath,
      });
    });
    els.breadcrumbSiblingsEl.append(row);
    items.push(row);
  }
  els.breadcrumbSiblingsEl.classList.remove("hidden");

  const trapCleanup = installModalFocusTrap(els.breadcrumbSiblingsEl, () => {
    void closeSiblingPopover(ctx, { restoreIsolatedView: true });
  });
  const onMenuKeyDown = (ev: KeyboardEvent): void => {
    if (items.length === 0) return;
    const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      items[(currentIdx + 1) % items.length]?.focus();
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      items[(currentIdx - 1 + items.length) % items.length]?.focus();
    } else if (ev.key === "Home") {
      ev.preventDefault();
      items[0]?.focus();
    } else if (ev.key === "End") {
      ev.preventDefault();
      items[items.length - 1]?.focus();
    }
  };
  const onOutsideMouseDown = (ev: MouseEvent): void => {
    const target = ev.target as Node | null;
    if (
      target &&
      !els.breadcrumbSiblingsEl.contains(target) &&
      !els.breadcrumbsNavEl.contains(target)
    ) {
      void closeSiblingPopover(ctx, { restoreIsolatedView: true });
    }
  };
  els.breadcrumbSiblingsEl.addEventListener("keydown", onMenuKeyDown);
  window.addEventListener("mousedown", onOutsideMouseDown, true);
  popoverCleanup = () => {
    trapCleanup();
    els.breadcrumbSiblingsEl.removeEventListener("keydown", onMenuKeyDown);
    window.removeEventListener("mousedown", onOutsideMouseDown, true);
  };
  items[0]?.focus();
}

export function renderBreadcrumbs(ctx: ShellContext, tab: OpenTab): void {
  const { els } = ctx;
  hideSiblingPopover(ctx);
  if (!tab.descriptor) {
    els.breadcrumbsBarEl.classList.add("hidden");
    return;
  }

  els.breadcrumbsBarEl.classList.remove("hidden");
  els.breadcrumbsNavEl.innerHTML = "";
  const crumbs = tab.descriptor.breadcrumbs;

  crumbs.forEach((crumb, index) => {
    if (index > 0) {
      const sep = document.createElement("span");
      sep.className = "crumb-sep";
      sep.textContent = "/";
      els.breadcrumbsNavEl.append(sep);
    }

    if (
      tab.descriptor!.parentBrowsingAllowed &&
      crumb.browsableRelativePath !== null &&
      tab.owningBinding?.kind === "project"
    ) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "crumb-btn";
      btn.dataset.testid = `breadcrumb-browsable-${index}`;
      btn.textContent = crumb.label;
      const projectBinding = tab.owningBinding;
      const targetRel = crumb.browsableRelativePath;
      btn.addEventListener("click", async () => {
        await toggleBreadcrumbSiblings(ctx, projectBinding, targetRel);
      });
      els.breadcrumbsNavEl.append(btn);
    } else {
      const span = document.createElement("span");
      span.className = "crumb-static";
      span.dataset.testid = `breadcrumb-static-${index}`;
      span.textContent = crumb.label;
      els.breadcrumbsNavEl.append(span);
    }
  });
}
