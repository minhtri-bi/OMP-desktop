import { getActiveTab, getActiveWorkspace, type ShellContext } from "../state/shell-state";
import { installModalFocusTrap } from "./a11y-overlay";

let trapCleanup: (() => void) | null = null;
let previouslyFocusedEl: HTMLElement | null = null;

export async function closeWorktreeModal(
  ctx: ShellContext,
  options?: { restoreIsolatedView?: boolean },
): Promise<void> {
  if (trapCleanup) {
    trapCleanup();
    trapCleanup = null;
  }
  const host = ctx.els.worktreeModalEl;
  if (host.classList.contains("hidden")) {
    previouslyFocusedEl = null;
    return;
  }
  host.classList.add("hidden");
  host.innerHTML = "";
  if (options?.restoreIsolatedView !== false) {
    const activeTab = getActiveTab(ctx.state);
    if (activeTab && (activeTab.kind === "html-isolated-browser" || activeTab.kind === "browser")) {
      await ctx.activateTab(ctx.state.activeTabKey);
    } else {
      await ctx.syncActiveIsolatedViewBounds();
    }
    previouslyFocusedEl?.focus();
  }
  previouslyFocusedEl = null;
}

export async function openWorktreeModal(ctx: ShellContext): Promise<void> {
  const { state, els, api } = ctx;
  const ws = getActiveWorkspace(state);
  if (!ws) return;

  previouslyFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  ctx.hideSiblingPopover();
  await ctx.closeQuickSearch({ restoreIsolatedView: false });
  await ctx.closeScopedFolderPopover({ restoreIsolatedView: false });
  delete els.isolatedViewHostEl.dataset.viewReady;
  await api.hideIsolatedViews();

  const host = els.worktreeModalEl;
  host.innerHTML = "";
  host.classList.remove("hidden");

  const card = document.createElement("div");
  card.className = "overlay-card";

  const header = document.createElement("div");
  header.className = "overlay-header";
  const title = document.createElement("h3");
  title.className = "overlay-title";
  title.textContent = `New Isolated Worktree · ${ws.displayName}`;

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "icon-btn";
  closeBtn.dataset.testid = "worktree-close-btn";
  closeBtn.setAttribute("aria-label", "Close worktree dialog");
  closeBtn.textContent = "\u00d7";
  closeBtn.addEventListener("click", () => {
    void closeWorktreeModal(ctx);
  });
  header.append(title, closeBtn);

  const form = document.createElement("form");
  form.className = "worktree-form-body";

  const nameLabel = document.createElement("label");
  nameLabel.className = "worktree-field-label";
  nameLabel.textContent = "Worktree slug (created under .worktrees/<slug>)";

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.className = "quick-search-input";
  nameInput.dataset.testid = "worktree-name-input";
  nameInput.placeholder = "e.g. feature-auth";
  nameInput.autocomplete = "off";
  nameInput.spellcheck = false;

  const branchLabel = document.createElement("label");
  branchLabel.className = "worktree-field-label";
  branchLabel.textContent = "Branch name (optional, defaults to work/<slug>)";

  const branchInput = document.createElement("input");
  branchInput.type = "text";
  branchInput.className = "quick-search-input";
  branchInput.dataset.testid = "worktree-branch-input";
  branchInput.placeholder = "work/feature-auth";
  branchInput.autocomplete = "off";
  branchInput.spellcheck = false;

  const pathPreview = document.createElement("div");
  pathPreview.className = "worktree-path-preview";
  pathPreview.dataset.testid = "worktree-path-preview";
  const updatePreview = (): void => {
    const slug = nameInput.value.trim() || "<slug>";
    const branch = branchInput.value.trim() || `work/${slug}`;
    pathPreview.textContent = `Target: ${ws.displayName}/.worktrees/${slug} · Branch: ${branch}`;
  };
  nameInput.addEventListener("input", updatePreview);
  branchInput.addEventListener("input", updatePreview);
  updatePreview();

  const errorEl = document.createElement("p");
  errorEl.className = "dialog-form-error hidden";
  errorEl.dataset.testid = "worktree-modal-error";

  const footer = document.createElement("div");
  footer.className = "overlay-footer";
  const hint = document.createElement("span");
  hint.textContent = "Creates a real Git worktree and opens an isolated project chat.";

  const actions = document.createElement("div");
  actions.className = "overlay-footer-actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn-subtle";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", () => {
    void closeWorktreeModal(ctx);
  });

  const submitBtn = document.createElement("button");
  submitBtn.type = "submit";
  submitBtn.className = "btn btn-primary";
  submitBtn.dataset.testid = "worktree-create-submit-btn";
  submitBtn.textContent = "Create Worktree";

  actions.append(cancelBtn, submitBtn);
  footer.append(hint, actions);

  form.append(nameLabel, nameInput, branchLabel, branchInput, pathPreview, errorEl, footer);

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const slug = nameInput.value.trim();
    const branch = branchInput.value.trim();
    if (!slug) {
      errorEl.textContent = "Enter a worktree slug first.";
      errorEl.classList.remove("hidden");
      return;
    }
    submitBtn.disabled = true;
    errorEl.classList.add("hidden");
    try {
      const res = await api.createWorkspaceWorktree({
        workspaceId: ws.workspaceId,
        name: slug,
        ...(branch ? { branchName: branch } : {}),
      });
      if (!res.ok) {
        errorEl.textContent = `${res.code}: ${res.message}`;
        errorEl.classList.remove("hidden");
        submitBtn.disabled = false;
        return;
      }
      if (!state.workspaces.some((w) => w.workspaceId === res.workspace.workspaceId)) {
        state.workspaces.push(res.workspace);
      }
      if (!state.chats.some((c) => c.chatId === res.chat.chatId)) {
        state.chats.push(res.chat);
      }
      state.activeWorkspaceId = res.workspace.workspaceId;
      await closeWorktreeModal(ctx, { restoreIsolatedView: false });
      ctx.renderWorkspaces();
      await ctx.switchActiveChat(res.chat.chatId);
      await ctx.renderFileTree();
      await ctx.renderGitRail();
    } catch (err) {
      errorEl.textContent = err instanceof Error ? err.message : String(err);
      errorEl.classList.remove("hidden");
      submitBtn.disabled = false;
    }
  });

  card.append(header, form);
  host.append(card);

  host.onclick = (ev) => {
    if (ev.target === host) {
      void closeWorktreeModal(ctx);
    }
  };
  trapCleanup = installModalFocusTrap(card, () => {
    void closeWorktreeModal(ctx);
  });
  nameInput.focus();
}
