import type { ChatWorkspaceBinding, SourceFileContent } from "../../shared/contracts";
import type { OpenTab, ShellContext } from "../state/shell-state";
import { renderMarkdownLivePreview } from "./media-preview";

export function computeSourceReadOnlyReason(
  owningBinding: ChatWorkspaceBinding,
  sourceData: SourceFileContent,
): string | null {
  if (sourceData.isBinary) return "Read-only (binary)";
  if (owningBinding.kind === "standalone") return "Read-only (attached)";
  if (sourceData.truncated) return "Read-only (>2 MB truncated)";
  return null;
}

export function mountSourceTabEditor(ctx: ShellContext, tab: OpenTab): void {
  ctx.sourceEditor.mountTab(tab, {
    onDocChanged: (tabKey, content, lineCount) => {
      const target = ctx.state.openTabs.find((t) => t.tabKey === tabKey);
      if (!target || !target.sourceData) return;
      target.draftContent = content;
      const nextDirty = content !== target.sourceData.content;
      const dirtyChanged = nextDirty !== Boolean(target.dirty);
      target.dirty = nextDirty;
      if (dirtyChanged) {
        ctx.renderTabStrip();
        if (ctx.state.activeTabKey === target.tabKey) {
          ctx.renderToolbar(target);
        }
      } else if (ctx.state.activeTabKey === target.tabKey) {
        const metaEl = ctx.els.previewToolbarEl.querySelector<HTMLElement>(
          '[data-testid="source-meta"]',
        );
        if (metaEl) {
          const anchorText = target.descriptor?.anchor
            ? ` · L${target.descriptor.anchor.startLine}${target.descriptor.anchor.endLine ? `-L${target.descriptor.anchor.endLine}` : ""}`
            : "";
          metaEl.textContent = `${target.sourceData.language} · ${lineCount} lines${anchorText}`;
        }
      }
    },
    onSaveRequested: (tabKey) => {
      void ctx.saveSourceTab(tabKey);
    },
  });
}

export async function reloadSourceTab(ctx: ShellContext, tabKey: string): Promise<void> {
  const { state, api } = ctx;
  const tab = state.openTabs.find((t) => t.tabKey === tabKey);
  if (!tab || tab.kind !== "source" || !tab.descriptor || !tab.owningBinding) {
    return;
  }

  try {
    const fresh = await api.readSourceFile(tab.descriptor.canonicalPath, tab.owningBinding);
    tab.sourceData = fresh;
    tab.draftContent = fresh.content;
    tab.dirty = false;
    tab.externallyModified = false;
    tab.saveConflict = null;
    tab.readOnlyReason = computeSourceReadOnlyReason(tab.owningBinding, fresh);
    if (fresh.isBinary) {
      ctx.sourceEditor.disposeTab(tab.tabKey);
    } else {
      ctx.sourceEditor.replaceDocument(tab, fresh.content);
    }
    ctx.clearError();
    ctx.renderTabStrip();
    if (state.activeTabKey === tab.tabKey) {
      await ctx.activateTab(tab.tabKey);
    }
  } catch (err) {
    ctx.showError(
      "MISSING_FILE",
      `Could not reload "${tab.title}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function saveSourceTab(
  ctx: ShellContext,
  tabKey: string,
  options?: { forceOverwrite?: boolean },
): Promise<void> {
  const { state, api } = ctx;
  const tab = state.openTabs.find((t) => t.tabKey === tabKey);
  if (
    !tab ||
    tab.kind !== "source" ||
    !tab.descriptor ||
    !tab.owningBinding ||
    !tab.sourceData ||
    tab.saving ||
    tab.readOnlyReason
  ) {
    return;
  }
  if (!options?.forceOverwrite && !tab.dirty && !tab.saveConflict) {
    return;
  }

  const content = ctx.sourceEditor.getContent(tabKey) ?? tab.draftContent ?? tab.sourceData.content;
  tab.saving = true;
  if (state.activeTabKey === tab.tabKey) {
    ctx.renderToolbar(tab);
  }

  try {
    const res = await api.writeSourceFile({
      canonicalPath: tab.descriptor.canonicalPath,
      owningBinding: tab.owningBinding,
      content,
      expectedMtimeMs: tab.sourceData.mtimeMs,
      expectedContentHash: tab.sourceData.contentHash,
      forceOverwrite: options?.forceOverwrite,
    });

    if (res.ok) {
      tab.sourceData = {
        ...tab.sourceData,
        content,
        mtimeMs: res.mtimeMs,
        contentHash: res.contentHash,
        lineCount: res.lineCount,
      };
      tab.draftContent = content;
      tab.dirty = false;
      tab.externallyModified = false;
      tab.saveConflict = null;
      tab.recentlySavedAt = Date.now();
      ctx.clearError();
      void ctx.renderGitRail();
    } else if (res.code === "CONFLICT") {
      tab.saveConflict = {
        diskMtimeMs: res.diskMtimeMs,
        message: res.message,
      };
      tab.externallyModified = true;
    } else {
      ctx.showError(res.code, res.message);
    }
  } catch (err) {
    ctx.showError(
      "WRITE_FAILED",
      `Could not save "${tab.title}": ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    tab.saving = false;
    ctx.renderTabStrip();
    if (state.activeTabKey === tab.tabKey) {
      ctx.renderToolbar(tab);
      ctx.renderConflictBanner(tab);
    }
  }
}

export function revertSourceTab(ctx: ShellContext, tabKey: string): void {
  const { state } = ctx;
  const tab = state.openTabs.find((t) => t.tabKey === tabKey);
  if (!tab || tab.kind !== "source" || !tab.sourceData) {
    return;
  }
  tab.draftContent = tab.sourceData.content;
  tab.dirty = false;
  tab.saveConflict = null;
  ctx.sourceEditor.replaceDocument(tab, tab.sourceData.content);
  ctx.clearError();
  ctx.renderTabStrip();
  if (state.activeTabKey === tab.tabKey) {
    if (tab.sourceData.language === "markdown" && tab.markdownViewMode === "preview") {
      renderMarkdownLivePreview(ctx, tab);
    }
    ctx.renderToolbar(tab);
    ctx.renderConflictBanner(tab);
  }
}
