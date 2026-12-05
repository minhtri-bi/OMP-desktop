import { ipcMain } from "electron";
import type { BrowserControlAction, PreviewBounds } from "../../shared/contracts";
import type { IsolatedPreviewManager } from "../preview-manager";

export function registerPreviewIpcHandlers(deps: {
  getPreviewManager: () => IsolatedPreviewManager | null;
}): void {
  const { getPreviewManager } = deps;

  ipcMain.handle(
    "omp-desktop:open-isolated-view",
    async (
      _event,
      params: {
        tabKey: string;
        kind: "html-preview" | "browser";
        url: string;
        workspaceToken?: string;
        allowExternalNetwork: boolean;
        bounds: PreviewBounds;
      },
    ) => {
      const previewManager = getPreviewManager();
      if (!previewManager) {
        return { ok: false as const, error: "Preview manager is not initialized." };
      }
      return previewManager.openOrFocusView(params);
    },
  );

  ipcMain.handle(
    "omp-desktop:set-isolated-view-bounds",
    (_event, tabKey: string, bounds: PreviewBounds) => {
      getPreviewManager()?.setBounds(tabKey, bounds);
    },
  );

  ipcMain.handle(
    "omp-desktop:set-isolated-view-network",
    async (_event, tabKey: string, allowExternalNetwork: boolean) => {
      const previewManager = getPreviewManager();
      if (!previewManager) {
        return { ok: false, allowExternalNetwork: false };
      }
      return previewManager.setExternalNetworkPolicy(tabKey, allowExternalNetwork);
    },
  );

  ipcMain.handle("omp-desktop:navigate-browser-view", async (_event, tabKey: string, url: string) => {
    const previewManager = getPreviewManager();
    if (!previewManager) {
      return { ok: false as const, error: "Preview manager is not initialized." };
    }
    return previewManager.navigateBrowser(tabKey, url);
  });

  ipcMain.handle(
    "omp-desktop:browser-control",
    async (_event, tabKey: string, action: BrowserControlAction) => {
      const previewManager = getPreviewManager();
      if (!previewManager) {
        return { ok: false as const, error: "Preview manager is not initialized." };
      }
      return previewManager.controlBrowserView(tabKey, action);
    },
  );

  ipcMain.handle("omp-desktop:hide-isolated-views", () => {
    getPreviewManager()?.hideAll();
  });

  ipcMain.handle("omp-desktop:close-isolated-view", (_event, tabKey: string) => {
    getPreviewManager()?.closeView(tabKey);
  });
}
