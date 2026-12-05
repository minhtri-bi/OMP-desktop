import type { GitFileStatusKind } from "../../shared/contracts";
import { getActiveChat, type ShellContext } from "../state/shell-state";

let gitRenderSequence = 0;

function statusShortLabel(kind: GitFileStatusKind): string {
  switch (kind) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "untracked":
      return "?";
    default:
      return "M";
  }
}

export async function renderGitRail(ctx: ShellContext): Promise<void> {
  const mySeq = ++gitRenderSequence;
  const { state, els, api } = ctx;
  const activeChat = getActiveChat(state);

  // ACC-10: Git review rail strictly follows the active chat's owning workspace,
  // never the sidebar Explorer workspace; standalone chats expose zero Git state.
  if (!activeChat || activeChat.owningBinding.kind === "standalone") {
    els.gitRailHeadingEl.textContent = "Changes";
    els.gitChangesCountEl.textContent = "";
    els.gitRefreshBtn.classList.add("hidden");
    const notice = document.createElement("div");
    notice.className = "git-rail-notice";
    notice.dataset.testid = "git-rail-standalone-notice";
    notice.textContent = "Standalone chat — Git disabled";
    els.gitChangesListEl.replaceChildren(notice);
    return;
  }

  const owningBinding = activeChat.owningBinding;
  els.gitRefreshBtn.classList.remove("hidden");

  const status = await api.getWorkspaceGitStatus(owningBinding.workspaceId);
  if (mySeq !== gitRenderSequence) {
    return;
  }

  els.gitRailHeadingEl.textContent = `Changes · ${owningBinding.workspaceDisplayName}`;

  if (!status || !status.isGitRepo) {
    els.gitChangesCountEl.textContent = "";
    const empty = document.createElement("div");
    empty.className = "git-rail-notice";
    empty.dataset.testid = "git-rail-empty";
    empty.textContent = "Not a Git repository";
    els.gitChangesListEl.replaceChildren(empty);
    return;
  }

  const branchLabel = status.branch ? `${status.branch} · ` : "";
  els.gitChangesCountEl.textContent = `${branchLabel}${status.entries.length}${status.truncated ? "+" : ""}`;

  if (status.entries.length === 0) {
    const clean = document.createElement("div");
    clean.className = "git-rail-notice";
    clean.dataset.testid = "git-rail-empty";
    clean.textContent = "Working tree clean";
    els.gitChangesListEl.replaceChildren(clean);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const entry of status.entries) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "git-change-row";
    row.dataset.testid = `git-change-item-${entry.relativePath}`;
    row.title = entry.previousPath
      ? `${entry.previousPath} -> ${entry.relativePath} (${entry.status})`
      : `${entry.relativePath} (${entry.status})`;

    const badge = document.createElement("span");
    badge.className = `git-status-badge git-status-${entry.status}`;
    badge.textContent = statusShortLabel(entry.status);

    const pathEl = document.createElement("span");
    pathEl.className = "git-change-path";
    pathEl.textContent = entry.relativePath;

    row.append(badge, pathEl);
    row.addEventListener("click", () => {
      void ctx.openGitDiffTab(owningBinding, entry.relativePath);
    });
    fragment.append(row);
  }

  els.gitChangesListEl.replaceChildren(fragment);
}
