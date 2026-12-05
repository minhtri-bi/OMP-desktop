import { ipcMain } from "electron";
import type { TerminalCreateResult } from "../../shared/contracts";
import type { TerminalSessionManager } from "../terminal-manager";

export function registerTerminalIpcHandlers(deps: {
  terminalManager: TerminalSessionManager;
}): void {
  const { terminalManager } = deps;

  ipcMain.handle(
    "omp-desktop:terminal-create",
    (_event, workspaceId: string, cols?: number, rows?: number): TerminalCreateResult =>
      terminalManager.createSession(workspaceId, cols, rows),
  );

  ipcMain.handle(
    "omp-desktop:terminal-write",
    (_event, sessionId: string, data: string): { ok: boolean; error?: string } =>
      terminalManager.writeInput(sessionId, data),
  );

  ipcMain.handle(
    "omp-desktop:terminal-resize",
    (_event, sessionId: string, cols: number, rows: number): { ok: boolean } =>
      terminalManager.resize(sessionId, cols, rows),
  );

  ipcMain.handle("omp-desktop:terminal-kill", (_event, sessionId: string): void => {
    terminalManager.killSession(sessionId);
  });
}
