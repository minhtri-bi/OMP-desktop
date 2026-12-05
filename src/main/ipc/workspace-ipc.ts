import fs from "node:fs";
import path from "node:path";
import { type BrowserWindow, dialog, ipcMain } from "electron";
import type {
  BootstrapPayload,
  ChatThread,
  ChatWorkspaceBinding,
  FolderEntry,
  MessageFileLinkRequest,
  PathResolutionResult,
  SourceFileContent,
  WorkspaceDescriptor,
} from "../../shared/contracts";
import type { MainAppStore } from "../app-store";
import {
  authorizeCanonicalReadPath,
  canonicalizeExistingPath,
  deriveWorkspaceDisplayName,
  normalizeForComparison,
  resolveMessageFileLink,
} from "../path-resolver";
import type { IsolatedPreviewManager } from "../preview-manager";

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_PDF_BYTES = 50 * 1024 * 1024;

function languageForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".ts": "typescript",
    ".tsx": "typescript",
    ".js": "javascript",
    ".mjs": "javascript",
    ".json": "json",
    ".md": "markdown",
    ".yml": "yaml",
    ".yaml": "yaml",
    ".ps1": "powershell",
    ".html": "html",
    ".htm": "html",
    ".css": "css",
    ".py": "python",
    ".rs": "rust",
    ".txt": "plaintext",
  };
  return map[ext] ?? "plaintext";
}

function authorizeFileAccess(canonicalPath: string, owningBinding: ChatWorkspaceBinding): string {
  return authorizeCanonicalReadPath(canonicalPath, owningBinding);
}

export function registerWorkspaceIpcHandlers(deps: {
  store: MainAppStore;
  getMainWindow: () => BrowserWindow | null;
  getPreviewManager: () => IsolatedPreviewManager | null;
}): void {
  const { store, getMainWindow, getPreviewManager } = deps;

  ipcMain.handle("omp-desktop:get-bootstrap", (): BootstrapPayload => store.getBootstrapPayload());

  ipcMain.handle(
    "omp-desktop:open-folder-dialog",
    async (): Promise<{ workspace: WorkspaceDescriptor; chat: ChatThread } | null> => {
      const mainWindow = getMainWindow();
      if (!mainWindow) return null;
      const result = await dialog.showOpenDialog(mainWindow, {
        properties: ["openDirectory"],
        title: "Open Workspace Folder",
      });
      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }
      const ws = store.addWorkspace(result.filePaths[0]!);
      const chat = store.getOrCreateProjectChat(ws, false);
      store.activeWorkspaceId = ws.workspaceId;
      store.activeChatId = chat.chatId;
      store.persistState();
      return { workspace: ws, chat };
    },
  );

  ipcMain.handle(
    "omp-desktop:create-project-chat",
    (_event, workspaceId: string): ChatThread | null => {
      const ws = store.workspaces.get(workspaceId);
      if (!ws) return null;
      const chat = store.getOrCreateProjectChat(ws, true);
      store.activeChatId = chat.chatId;
      store.persistState();
      return chat;
    },
  );

  ipcMain.handle(
    "omp-desktop:list-directory",
    (_event, workspaceRoot: string, relativeDir: string): FolderEntry[] => {
      const realRoot = canonicalizeExistingPath(workspaceRoot);
      const resolved = relativeDir
        ? resolveMessageFileLink({
            chatId: "explorer",
            messageId: "explorer",
            isRestoredMessage: false,
            owningBinding: {
              kind: "project",
              workspaceId: "explorer",
              workspaceRoot: realRoot,
              workspaceDisplayName: deriveWorkspaceDisplayName(realRoot),
            },
            rawTarget: relativeDir,
          })
        : null;
      if (resolved && (!resolved.ok || resolved.descriptor.viewerKind !== "folder-explorer")) {
        return [];
      }
      const realTarget = resolved && resolved.ok ? resolved.descriptor.canonicalPath : realRoot;
      const entries = fs.readdirSync(realTarget, { withFileTypes: true });
      return entries
        .filter((e) => !e.name.startsWith(".git"))
        .map((e) => ({
          name: e.name,
          relativePath: path
            .relative(realRoot, path.join(realTarget, e.name))
            .replace(/\\/g, "/"),
          isDirectory: e.isDirectory(),
        }))
        .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
    },
  );

  ipcMain.handle(
    "omp-desktop:resolve-link",
    (_event, request: MessageFileLinkRequest): PathResolutionResult => {
      // Strictly resolve against the owningBinding stored on the chat/message.
      // Previewing never triggers any OMP prompt or implicit attachment.
      const resolved = resolveMessageFileLink(request);
      if (!resolved.ok) {
        return resolved;
      }

      const previewManager = getPreviewManager();
      if (resolved.descriptor.viewerKind === "html-isolated-browser" && previewManager) {
        if (request.owningBinding.kind === "project") {
          const { token, previewUrl } = previewManager.buildWorkspacePreviewUrl(
            request.owningBinding.workspaceRoot,
            resolved.descriptor.canonicalPath,
          );
          resolved.descriptor.isolatedPreviewUrl = previewUrl;
          resolved.descriptor.workspaceToken = token;
        } else {
          const { token, previewUrl } = previewManager.registerStandaloneFileScope(
            resolved.descriptor.canonicalPath,
          );
          resolved.descriptor.isolatedPreviewUrl = previewUrl;
          resolved.descriptor.workspaceToken = token;
        }
      }
      return resolved;
    },
  );

  ipcMain.handle(
    "omp-desktop:read-source",
    (_event, canonicalPath: string, owningBinding: ChatWorkspaceBinding): SourceFileContent => {
      const safePath = authorizeFileAccess(canonicalPath, owningBinding);
      const stat = fs.statSync(safePath);
      const truncated = stat.size > MAX_SOURCE_BYTES;
      const fd = fs.openSync(safePath, "r");
      try {
        const len = Math.min(stat.size, MAX_SOURCE_BYTES);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, 0);
        const content = buf.toString("utf8");
        const displayPath =
          owningBinding.kind === "project"
            ? path.relative(canonicalizeExistingPath(owningBinding.workspaceRoot), safePath).replace(/\\/g, "/")
            : path.basename(safePath);
        return {
          canonicalPath: safePath,
          displayPath,
          language: languageForPath(safePath),
          content,
          lineCount: content.split(/\r?\n/).length,
          truncated,
        };
      } finally {
        fs.closeSync(fd);
      }
    },
  );

  ipcMain.handle(
    "omp-desktop:read-pdf-bytes",
    (_event, canonicalPath: string, owningBinding: ChatWorkspaceBinding): Uint8Array => {
      const safePath = authorizeFileAccess(canonicalPath, owningBinding);
      const stat = fs.statSync(safePath);
      if (stat.size > MAX_PDF_BYTES) {
        throw new Error("PDF exceeds maximum preview size limit.");
      }
      return new Uint8Array(fs.readFileSync(safePath));
    },
  );

  ipcMain.handle(
    "omp-desktop:attach-standalone-file",
    async (_event, chatId: string): Promise<string | null> => {
      const mainWindow = getMainWindow();
      if (!mainWindow) return null;
      const chat = store.chats.get(chatId);
      if (!chat || chat.owningBinding.kind !== "standalone") return null;
      const picked = await dialog.showOpenDialog(mainWindow, {
        properties: ["openFile"],
        title: "Attach File to Standalone Chat",
      });
      if (picked.canceled || picked.filePaths.length === 0) {
        return null;
      }
      const canonical = canonicalizeExistingPath(picked.filePaths[0]!);
      if (
        !chat.owningBinding.attachedCanonicalPaths.some(
          (p) => normalizeForComparison(p) === normalizeForComparison(canonical),
        )
      ) {
        chat.owningBinding.attachedCanonicalPaths.push(canonical);
        store.persistState();
      }
      return canonical;
    },
  );

  ipcMain.handle(
    "omp-desktop:sync-ui-state",
    (
      _event,
      update: {
        activeWorkspaceId?: string | null;
        activeChatId?: string;
        draftUpdate?: { chatId: string; draft: string };
      },
    ) => {
      store.syncUiState(update);
    },
  );
}
