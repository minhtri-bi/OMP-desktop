import { ipcMain } from "electron";
import type {
  CreateWorktreeRequest,
  CreateWorktreeResult,
  WorkspaceDescriptor,
  WorkspaceGitDiff,
  WorkspaceGitStatus,
} from "../../shared/contracts";
import type { MainAppStore } from "../app-store";
import { getWorkspaceGitDiff, getWorkspaceGitStatus } from "../workspace-git";
import { createWorkspaceWorktreeSession } from "../workspace-worktree";

export function registerGitIpcHandlers(deps: {
  store: MainAppStore;
  onWorkspaceAdded?: (ws: WorkspaceDescriptor) => void;
}): void {
  const { store, onWorkspaceAdded } = deps;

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

  ipcMain.handle(
    "omp-desktop:create-workspace-worktree",
    async (_event, request: CreateWorktreeRequest): Promise<CreateWorktreeResult> =>
      createWorkspaceWorktreeSession({ store, request, onWorkspaceAdded }),
  );
}
