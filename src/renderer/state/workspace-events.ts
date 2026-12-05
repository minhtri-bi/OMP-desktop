import type { WorkspaceFsChangeEvent } from "../../shared/contracts";
import { getActiveTab, type ShellContext } from "./shell-state";

function normalizeRelPathLower(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
}

export function isSourceTabAffectedByFsChange(
  tabRelativePath: string,
  changedRelativePaths: readonly string[],
): boolean {
  if (changedRelativePaths.length === 0) {
    return true;
  }
  const tabRel = normalizeRelPathLower(tabRelativePath);
  for (const rawChanged of changedRelativePaths) {
    const changed = normalizeRelPathLower(rawChanged);
    if (!changed || tabRel === changed || tabRel.startsWith(`${changed}/`)) {
      return true;
    }
  }
  return false;
}

export function handleWorkspaceFsChanged(
  ctx: ShellContext,
  event: WorkspaceFsChangeEvent,
): void {
  const { state } = ctx;

  if (state.activeWorkspaceId === event.workspaceId) {
    void ctx.renderFileTree();
  }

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

    if (isSourceTabAffectedByFsChange(tab.descriptor.displayPath, event.changedRelativePaths)) {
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
