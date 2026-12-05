import type { WorkspaceFsChangeEvent } from "../../shared/contracts";
import { getActiveTab, type ShellContext } from "./shell-state";

export function handleWorkspaceFsChanged(
  ctx: ShellContext,
  event: WorkspaceFsChangeEvent,
): void {
  const { state } = ctx;

  if (state.activeWorkspaceId === event.workspaceId) {
    void ctx.renderFileTree();
  }

  const changedLower = new Set(event.changedRelativePaths.map((p) => p.toLowerCase()));
  const broadRescan = event.changedRelativePaths.length === 0;

  let anyTabMarked = false;
  let activeTabMarked = false;

  for (const tab of state.openTabs) {
    if (
      tab.kind !== "source" ||
      !tab.descriptor ||
      tab.owningBinding?.kind !== "project" ||
      tab.owningBinding.workspaceId !== event.workspaceId
    ) {
      continue;
    }

    const tabRelLower = tab.descriptor.displayPath.toLowerCase();
    if (broadRescan || changedLower.has(tabRelLower)) {
      if (!tab.externallyModified) {
        tab.externallyModified = true;
        anyTabMarked = true;
      }
      if (tab.tabKey === state.activeTabKey) {
        activeTabMarked = true;
      }
    }
  }

  if (anyTabMarked) {
    ctx.renderTabStrip();
  }
  if (activeTabMarked) {
    const active = getActiveTab(state);
    if (active) {
      ctx.renderToolbar(active);
    }
  }
}
