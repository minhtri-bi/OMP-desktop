import type { BaseWindow, ProcessMetric, WebContentsView } from "electron";
import type { BrowserNavState, RuntimeTelemetrySnapshot } from "../shared/contracts";

export const DEFAULT_IDLE_HIBERNATION_MS = 10 * 60 * 1000;
export const STARTUP_BUDGET_MS = 3_000;
export const RAM_BUDGET_MB = 600;

export function resolveIdleHibernationMs(rawEnv?: string): number {
  if (!rawEnv) {
    return DEFAULT_IDLE_HIBERNATION_MS;
  }
  const parsed = Number.parseInt(rawEnv.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 100) {
    return DEFAULT_IDLE_HIBERNATION_MS;
  }
  return parsed;
}

export function buildIsolatedNavState(params: {
  tabKey: string;
  kind: "html-preview" | "browser";
  currentUrl: string;
  view: WebContentsView | null;
  profileDir: string;
}): BrowserNavState {
  const wc = params.view?.webContents;
  const destroyed = !wc || wc.isDestroyed();
  return {
    tabKey: params.tabKey,
    url: destroyed ? params.currentUrl : wc.getURL() || params.currentUrl,
    title: destroyed ? "" : wc.getTitle(),
    canGoBack: destroyed ? false : wc.navigationHistory.canGoBack(),
    canGoForward: destroyed ? false : wc.navigationHistory.canGoForward(),
    isLoading: destroyed ? false : wc.isLoading(),
    devToolsOpen: destroyed ? false : wc.isDevToolsOpened(),
    profileLabel:
      params.kind === "browser" ? "Isolated: browser-profiles" : "Isolated: preview",
    profilePath: params.profileDir,
  };
}

export function detachAndCloseView(hostWindow: BaseWindow, view: WebContentsView): void {
  try {
    hostWindow.contentView.removeChildView(view);
  } catch {
    // ignore if window already closing
  }
  if (!view.webContents.isDestroyed()) {
    if (view.webContents.isDevToolsOpened()) {
      view.webContents.closeDevTools();
    }
    view.webContents.close();
  }
}

export function collectRuntimeTelemetry(params: {
  startupDurationMs: number | null;
  mainProcessRssBytes: number;
  appMetrics: ReadonlyArray<Pick<ProcessMetric, "memory">>;
  viewMetrics: {
    activeIsolatedViews: number;
    hibernatedIsolatedViews: number;
    idleHibernationMs: number;
  };
}): RuntimeTelemetrySnapshot {
  const mainProcessRssMb = Math.round((params.mainProcessRssBytes / (1024 * 1024)) * 10) / 10;
  let totalKb = 0;
  for (const metric of params.appMetrics) {
    const wsKb = metric.memory?.workingSetSize ?? 0;
    if (Number.isFinite(wsKb) && wsKb > 0) {
      totalKb += wsKb;
    }
  }
  const totalProcessRssMb =
    totalKb > 0 ? Math.round((totalKb / 1024) * 10) / 10 : mainProcessRssMb;

  return {
    startupDurationMs: params.startupDurationMs,
    mainProcessRssMb,
    totalProcessRssMb,
    activeIsolatedViews: params.viewMetrics.activeIsolatedViews,
    hibernatedIsolatedViews: params.viewMetrics.hibernatedIsolatedViews,
    idleHibernationMs: params.viewMetrics.idleHibernationMs,
    budgets: { startupMs: STARTUP_BUDGET_MS, ramMb: RAM_BUDGET_MB },
    withinStartupBudget:
      params.startupDurationMs === null || params.startupDurationMs <= STARTUP_BUDGET_MS,
    withinRamBudget: totalProcessRssMb <= RAM_BUDGET_MB,
  };
}
