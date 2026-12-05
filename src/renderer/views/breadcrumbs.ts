import type { ChatWorkspaceBinding } from "../../shared/contracts";
import { getActiveTab, type OpenTab, type ShellContext } from "../state/shell-state";

export function hideSiblingPopover(ctx: ShellContext): void {
  ctx.els.breadcrumbSiblingsEl.classList.add("hidden");
  ctx.els.breadcrumbSiblingsEl.innerHTML = "";
}

export async function toggleBreadcrumbSiblings(
  ctx: ShellContext,
  projectBinding: Extract<ChatWorkspaceBinding, { kind: "project" }>,
  relativeDir: string,
): Promise<void> {
  const { state, els, api } = ctx;
  if (!els.breadcrumbSiblingsEl.classList.contains("hidden")) {
    hideSiblingPopover(ctx);
    const active = getActiveTab(state);
    if (active && (active.kind === "html-isolated-browser" || active.kind === "browser")) {
      await ctx.activateTab(state.activeTabKey);
    }
    return;
  }

  // Hide active isolated WebContentsView while popover is open to prevent HWND/overlay overlap
  await api.hideIsolatedViews();
  const entries = await api.listDirectory(projectBinding.workspaceRoot, relativeDir);
  els.breadcrumbSiblingsEl.innerHTML = "";
  for (const entry of entries) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "tree-row";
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
  }
  els.breadcrumbSiblingsEl.classList.remove("hidden");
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
