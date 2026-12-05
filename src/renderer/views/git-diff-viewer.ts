import type { ChatWorkspaceBinding, GitDiffHunk } from "../../shared/contracts";
import type { OpenTab, ShellContext } from "../state/shell-state";

function buildHunkReviewComment(relativePath: string, hunk: GitDiffHunk): string {
  const start = hunk.newStart > 0 ? hunk.newStart : Math.max(1, hunk.oldStart);
  const count = hunk.newLines > 0 ? hunk.newLines : Math.max(1, hunk.oldLines);
  const end = start + Math.max(0, count - 1);
  const range = end > start ? `L${start}-L${end}` : `L${start}`;
  return `Review \`${relativePath}#${range}\` (${hunk.header}):\n`;
}

export async function openGitDiffTab(
  ctx: ShellContext,
  owningBinding: Extract<ChatWorkspaceBinding, { kind: "project" }>,
  relativePath: string,
): Promise<void> {
  const { state, api } = ctx;
  ctx.clearError();
  ctx.hideSiblingPopover();

  const tabKey = `${state.activeChatId}::git-diff:${owningBinding.workspaceId}:${relativePath.toLowerCase()}`;
  const diff = await api.getWorkspaceGitDiff(owningBinding.workspaceId, relativePath);
  if (!diff) {
    ctx.showError("OUT_OF_WORKSPACE", `Unable to inspect Git diff for "${relativePath}".`);
    return;
  }

  const existing = state.openTabs.find((t) => t.tabKey === tabKey);
  if (existing) {
    existing.gitDiffData = diff;
    existing.gitRelativePath = diff.relativePath;
    await ctx.activateTab(existing.tabKey);
    return;
  }

  const baseName = diff.relativePath.split("/").pop() ?? diff.relativePath;
  const tab: OpenTab = {
    tabKey,
    kind: "git-diff",
    title: `${baseName} (diff)`,
    owningBinding,
    gitDiffData: diff,
    gitRelativePath: diff.relativePath,
  };
  state.openTabs.push(tab);
  await ctx.activateTab(tabKey);
}

export async function refreshGitDiffTab(ctx: ShellContext, tabKey: string): Promise<void> {
  const { state, api } = ctx;
  const tab = state.openTabs.find((t) => t.tabKey === tabKey);
  if (
    !tab ||
    tab.kind !== "git-diff" ||
    tab.owningBinding?.kind !== "project" ||
    !tab.gitRelativePath
  ) {
    return;
  }

  const diff = await api.getWorkspaceGitDiff(tab.owningBinding.workspaceId, tab.gitRelativePath);
  if (!diff) {
    return;
  }
  tab.gitDiffData = diff;
  if (state.activeTabKey === tab.tabKey) {
    ctx.renderToolbar(tab);
    renderGitDiffContent(ctx, tab);
  }
}

export function renderGitDiffContent(ctx: ShellContext, tab: OpenTab): void {
  const host = ctx.els.gitDiffViewerEl;
  host.innerHTML = "";
  const diff = tab.gitDiffData;
  if (!diff) {
    return;
  }

  if (diff.error) {
    const box = document.createElement("div");
    box.className = "diff-notice diff-notice-error";
    box.dataset.testid = "git-diff-error";
    box.textContent = diff.error;
    host.append(box);
    return;
  }

  if (diff.truncated) {
    const notice = document.createElement("div");
    notice.className = "diff-notice";
    notice.dataset.testid = "git-diff-truncated";
    notice.textContent = "Diff output was truncated at 512 KiB for safety.";
    host.append(notice);
  }

  if (diff.isBinary) {
    const bin = document.createElement("div");
    bin.className = "diff-notice";
    bin.dataset.testid = "git-diff-binary";
    bin.textContent = `Binary file changed (${diff.relativePath}). Inline text hunks are unavailable.`;
    host.append(bin);
    return;
  }

  if (diff.hunks.length === 0) {
    const clean = document.createElement("div");
    clean.className = "diff-notice";
    clean.dataset.testid = "git-diff-empty";
    clean.textContent = `No textual diff hunks for ${diff.relativePath} (${diff.status}).`;
    host.append(clean);
    return;
  }

  const fragment = document.createDocumentFragment();

  diff.hunks.forEach((hunk, idx) => {
    const card = document.createElement("section");
    card.className = "diff-hunk";
    card.dataset.testid = `git-diff-hunk-${idx}`;

    const header = document.createElement("div");
    header.className = "diff-hunk-header";

    const headerTitle = document.createElement("span");
    headerTitle.className = "diff-hunk-range";
    headerTitle.textContent = hunk.header;

    const commentBtn = document.createElement("button");
    commentBtn.type = "button";
    commentBtn.className = "btn-inline";
    commentBtn.dataset.testid = `git-diff-comment-hunk-${idx}`;
    commentBtn.textContent = "Comment in Chat";
    commentBtn.addEventListener("click", () => {
      ctx.insertReviewCommentIntoComposer(buildHunkReviewComment(diff.relativePath, hunk));
    });

    header.append(headerTitle, commentBtn);

    const body = document.createElement("div");
    body.className = "diff-hunk-body";

    for (const line of hunk.lines) {
      const row = document.createElement("div");
      row.className = `diff-line diff-line-${line.kind}`;

      const oldCol = document.createElement("span");
      oldCol.className = "diff-gutter";
      oldCol.textContent = line.oldLine !== null ? String(line.oldLine) : "";

      const newCol = document.createElement("span");
      newCol.className = "diff-gutter";
      newCol.textContent = line.newLine !== null ? String(line.newLine) : "";

      const signCol = document.createElement("span");
      signCol.className = "diff-sign";
      signCol.textContent =
        line.kind === "add" ? "+" : line.kind === "del" ? "-" : line.kind === "context" ? " " : "";

      const textCol = document.createElement("span");
      textCol.className = "diff-code";
      textCol.textContent = line.text;

      row.append(oldCol, newCol, signCol, textCol);
      body.append(row);
    }

    card.append(header, body);
    fragment.append(card);
  });

  host.append(fragment);
}
