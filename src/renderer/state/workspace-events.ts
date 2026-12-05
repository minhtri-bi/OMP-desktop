import type { WorkspaceFsChangeEvent } from "../../shared/contracts";
import { getActiveChat, getActiveTab, getAllOpenTabs, type OpenTab, type ShellContext } from "./shell-state";

const SELF_SAVE_VERIFY_WINDOW_MS = 2_000;
const MTIME_EPSILON_MS = 0.001;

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

async function verifyExternalChangeAfterRecentSave(
  ctx: ShellContext,
  tab: OpenTab,
): Promise<void> {
  if (!tab.descriptor || !tab.owningBinding || !tab.sourceData) {
    return;
  }
  try {
    const fresh = await ctx.api.readSourceFile(tab.descriptor.canonicalPath, tab.owningBinding);
    if (!getAllOpenTabs(ctx.state).includes(tab) || !tab.sourceData) {
      return;
    }
    const hashDiffers =
      fresh.contentHash !== undefined &&
      tab.sourceData.contentHash !== undefined &&
      fresh.contentHash !== tab.sourceData.contentHash;
    const mtimeDiffers =
      fresh.contentHash === undefined &&
      fresh.mtimeMs !== undefined &&
      tab.sourceData.mtimeMs !== undefined &&
      Math.abs(fresh.mtimeMs - tab.sourceData.mtimeMs) > MTIME_EPSILON_MS;

    if (hashDiffers || mtimeDiffers) {
      if (!tab.externallyModified) {
        tab.externallyModified = true;
        if (ctx.state.openTabs.includes(tab)) {
          ctx.renderTabStrip();
        }
        if (ctx.state.activeTabKey === tab.tabKey) {
          ctx.renderToolbar(tab);
        }
      }
    }
  } catch {
    if (getAllOpenTabs(ctx.state).includes(tab) && !tab.externallyModified) {
      tab.externallyModified = true;
      if (ctx.state.openTabs.includes(tab)) {
        ctx.renderTabStrip();
      }
      if (ctx.state.activeTabKey === tab.tabKey) {
        ctx.renderToolbar(tab);
      }
    }
  }
}

export function handleWorkspaceFsChanged(
  ctx: ShellContext,
  event: WorkspaceFsChangeEvent,
): void {
  const { state } = ctx;

  if (state.activeWorkspaceId === event.workspaceId) {
    void ctx.renderFileTree();
  }
  const activeChat = getActiveChat(state);
  if (
    activeChat?.owningBinding.kind === "project" &&
    activeChat.owningBinding.workspaceId === event.workspaceId
  ) {
    void ctx.renderGitRail();
  }

  let anyTabMarked = false;
  let activeTabMarked = false;
  const now = Date.now();

  for (const tab of getAllOpenTabs(state)) {
    if (
      tab.kind !== "source" ||
      !tab.descriptor ||
      tab.owningBinding?.kind !== "project" ||
      tab.owningBinding.workspaceId !== event.workspaceId
    ) {
      continue;
    }

    if (isSourceTabAffectedByFsChange(tab.descriptor.displayPath, event.changedRelativePaths)) {
      if (tab.recentlySavedAt && now - tab.recentlySavedAt < SELF_SAVE_VERIFY_WINDOW_MS) {
        void verifyExternalChangeAfterRecentSave(ctx, tab);
        continue;
      }
      if (!tab.externallyModified) {
        tab.externallyModified = true;
        if (state.openTabs.includes(tab)) {
          anyTabMarked = true;
        }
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
