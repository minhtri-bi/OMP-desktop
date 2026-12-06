import { ipcMain } from "electron";
import type {
  ChatThread,
  DeleteChatResult,
  RemoveWorkspaceResult,
} from "../../shared/contracts";
import type { MainAppStore } from "../app-store";
import type { OmpSessionRegistry } from "../session-registry";
import type { TerminalSessionManager } from "../terminal-manager";
import type { WorkspaceWatcherManager } from "../workspace-watcher";

export interface ChatCrudIpcDeps {
  store: MainAppStore;
  sessionRegistry: Pick<OmpSessionRegistry, "disposeChatSession">;
  workspaceWatcher: Pick<WorkspaceWatcherManager, "unwatchWorkspace">;
  terminalManager: Pick<TerminalSessionManager, "disposeWorkspaceSessions">;
}

export async function handleDeleteChat(
  deps: Pick<ChatCrudIpcDeps, "store" | "sessionRegistry">,
  chatId: string,
): Promise<DeleteChatResult> {
  const { store, sessionRegistry } = deps;
  if (typeof chatId !== "string" || !chatId.trim()) {
    return {
      ok: false,
      deletedChatId: "",
      chats: Array.from(store.chats.values()),
      activeChatId: store.activeChatId,
      activeWorkspaceId: store.activeWorkspaceId,
      error: "Invalid chat ID.",
    };
  }
  await sessionRegistry.disposeChatSession(chatId);
  return store.deleteChat(chatId);
}

export async function handleRemoveWorkspace(
  deps: ChatCrudIpcDeps,
  workspaceId: string,
): Promise<RemoveWorkspaceResult> {
  const { store, sessionRegistry, workspaceWatcher, terminalManager } = deps;
  if (typeof workspaceId !== "string" || !workspaceId.trim()) {
    return {
      ok: false,
      removedWorkspaceId: "",
      removedChatIds: [],
      workspaces: Array.from(store.workspaces.values()),
      chats: Array.from(store.chats.values()),
      activeChatId: store.activeChatId,
      activeWorkspaceId: store.activeWorkspaceId,
      error: "Invalid workspace ID.",
    };
  }
  if (!store.workspaces.has(workspaceId)) {
    return store.removeWorkspace(workspaceId);
  }
  workspaceWatcher.unwatchWorkspace(workspaceId);
  terminalManager.disposeWorkspaceSessions(workspaceId);
  const res = store.removeWorkspace(workspaceId);
  await Promise.all(res.removedChatIds.map((id) => sessionRegistry.disposeChatSession(id)));
  return res;
}

export function registerChatCrudIpcHandlers(deps: ChatCrudIpcDeps): void {
  const { store } = deps;

  ipcMain.handle(
    "omp-desktop:create-standalone-chat",
    (): ChatThread => store.createStandaloneChat(),
  );

  ipcMain.handle(
    "omp-desktop:delete-chat",
    async (_event, chatId: string): Promise<DeleteChatResult> => handleDeleteChat(deps, chatId),
  );

  ipcMain.handle(
    "omp-desktop:remove-workspace",
    async (_event, workspaceId: string): Promise<RemoveWorkspaceResult> =>
      handleRemoveWorkspace(deps, workspaceId),
  );
}
