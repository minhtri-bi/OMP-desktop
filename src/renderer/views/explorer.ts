import type { ChatWorkspaceBinding, FolderEntry } from "../../shared/contracts";
import { getActiveWorkspace, type ShellContext } from "../state/shell-state";

let renderSequence = 0;

export async function renderFileTree(ctx: ShellContext): Promise<void> {
  const mySeq = ++renderSequence;
  const { state, els, api } = ctx;
  const ws = getActiveWorkspace(state);
  if (!ws) {
    els.fileTreeEl.innerHTML = "";
    els.explorerHeadingEl.textContent = "Explorer";
    return;
  }

  if (!state.expandedDirsByWorkspace.has(ws.workspaceId)) {
    state.expandedDirsByWorkspace.set(ws.workspaceId, new Set(["docs", "src", "web"]));
  }
  const expanded = state.expandedDirsByWorkspace.get(ws.workspaceId)!;
  const fragment = document.createDocumentFragment();
  let revealedRowEl: HTMLButtonElement | null = null;

  async function renderDir(relativeDir: string, depth: number): Promise<boolean> {
    const entries: FolderEntry[] = await api.listDirectory(ws!.workspaceRoot, relativeDir);
    if (mySeq !== renderSequence) {
      return false;
    }

    for (const entry of entries) {
      const row = document.createElement("button");
      row.type = "button";
      const isRevealed = state.revealedTreePath === entry.relativePath;
      row.className = isRevealed ? "tree-row revealed" : "tree-row";
      row.style.paddingLeft = `${8 + depth * 14}px`;
      row.dataset.testid = `tree-entry-${entry.relativePath}`;

      const icon = document.createElement("span");
      icon.className = "tree-icon";
      const isExpanded = entry.isDirectory && expanded.has(entry.relativePath);
      icon.textContent = entry.isDirectory ? (isExpanded ? "▾" : "▸") : "·";

      const name = document.createElement("span");
      name.textContent = entry.name;
      row.append(icon, name);

      row.addEventListener("click", async () => {
        state.revealedTreePath = null;
        if (entry.isDirectory) {
          if (expanded.has(entry.relativePath)) {
            expanded.delete(entry.relativePath);
          } else {
            expanded.add(entry.relativePath);
          }
          await renderFileTree(ctx);
          return;
        }
        const projectBinding: ChatWorkspaceBinding = {
          kind: "project",
          workspaceId: ws!.workspaceId,
          workspaceRoot: ws!.workspaceRoot,
          workspaceDisplayName: ws!.displayName,
        };
        await ctx.openFileReference({
          chatId: state.activeChatId,
          messageId: "file-tree",
          isRestoredMessage: false,
          owningBinding: projectBinding,
          rawTarget: entry.relativePath,
        });
      });

      fragment.append(row);
      if (isRevealed) {
        revealedRowEl = row;
      }
      if (isExpanded) {
        const ok = await renderDir(entry.relativePath, depth + 1);
        if (!ok) {
          return false;
        }
      }
    }
    return true;
  }

  const completed = await renderDir("", 0);
  if (!completed || mySeq !== renderSequence) {
    return;
  }

  els.explorerHeadingEl.textContent = `Explorer · ${ws.displayName}`;
  els.fileTreeEl.replaceChildren(fragment);
  if (revealedRowEl) {
    (revealedRowEl as HTMLButtonElement).scrollIntoView({ block: "nearest" });
  }
}
