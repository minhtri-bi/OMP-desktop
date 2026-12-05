import { ipcMain } from "electron";
import type { OmpDialogResponse, RuntimeDiagnostics } from "../../shared/contracts";
import type { OmpSessionRegistry } from "../session-registry";

export function registerOmpIpcHandlers(deps: { sessionRegistry: OmpSessionRegistry }): void {
  const { sessionRegistry } = deps;

  ipcMain.handle("omp-desktop:get-diagnostics", (): RuntimeDiagnostics =>
    sessionRegistry.getDiagnostics(),
  );

  ipcMain.handle("omp-desktop:send-prompt", async (_event, chatId: string, text: string) =>
    sessionRegistry.sendPrompt(chatId, text),
  );

  ipcMain.handle("omp-desktop:clear-context", async (_event, chatId: string) =>
    sessionRegistry.clearContext(chatId),
  );

  ipcMain.handle("omp-desktop:abort-turn", async (_event, chatId: string) =>
    sessionRegistry.abortTurn(chatId),
  );

  ipcMain.handle(
    "omp-desktop:respond-dialog",
    async (_event, chatId: string, response: OmpDialogResponse) =>
      sessionRegistry.respondToDialog(chatId, response),
  );
}
