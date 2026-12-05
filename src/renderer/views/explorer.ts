import type { ChatWorkspaceBinding, FolderEntry } from "../../shared/contracts";
import { getActiveWorkspace, type ShellContext } from "../state/shell-state";

export async function renderFileTree(ctx: ShellContext): Promise<void> {
  const { state, els, api } = ctx;
  const ws = getActiveWorkspace(state);
  els.fileTreeEl.innerHTML = "";
  if (!ws) {
    els.explorerHeadingEl.textContent = "Explorer";
    return;
  }
  els.explorerHeadingEl.textContent = `Explorer · ${ws.displayName}`;

  if (!state.expandedDirsByWorkspace.has(ws.workspaceId)) {
    state.expandedDirsByWorkspace.set(ws.workspaceId, new Set(["docs", "src", "web"]));
  }
  const expanded = state.expandedDirsByWorkspace.get(ws.workspaceId)!;

  async function renderDir(relativeDir: string, depth: number): Promise<void> {
    const entries: FolderEntry[] = await api.listDirectory(ws!.workspaceRoot, relativeDir);
    for (const entry of entries) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "tree-row";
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

      els.fileTreeEl.append(row);
      if (isExpanded) {
        await renderDir(entry.relativePath, depth + 1);
      }
    }
  }

  await renderDir("", 0);
}
