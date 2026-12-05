import { ipcMain } from "electron";
import type { WorkspaceGitDiff, WorkspaceGitStatus } from "../../shared/contracts";
import type { MainAppStore } from "../app-store";
import { getWorkspaceGitDiff, getWorkspaceGitStatus } from "../workspace-git";

export function registerGitIpcHandlers(deps: { store: MainAppStore }): void {
  const { store } = deps;

  ipcMain.handle(
    "omp-desktop:get-workspace-git-status",
    async (_event, workspaceId: string): Promise<WorkspaceGitStatus | null> =>
      getWorkspaceGitStatus(store, workspaceId),
  );

  ipcMain.handle(
    "omp-desktop:get-workspace-git-diff",
    async (_event, workspaceId: string, relativePath: string): Promise<WorkspaceGitDiff | null> =>
      getWorkspaceGitDiff(store, workspaceId, relativePath),
  );
}
