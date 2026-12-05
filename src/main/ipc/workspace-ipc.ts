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
  PreviewAssetPayload,
  SourceFileContent,
  WorkspaceDescriptor,
  WorkspaceSearchResult,
  WriteSourceFileRequest,
  WriteSourceFileResult,
} from "../../shared/contracts";
import type { MainAppStore } from "../app-store";
import {
  authorizeCanonicalReadPath,
  canonicalizeExistingPath,
  deriveWorkspaceDisplayName,
  normalizeForComparison,
  normalizePathSlashes,
  resolveMessageFileLink,
} from "../path-resolver";
import type { IsolatedPreviewManager } from "../preview-manager";
import { detectBinaryBuffer, readPreviewAssetFile } from "../office-preview";
import { computeContentHash, writeWorkspaceSourceFile } from "../workspace-file-writer";
import { searchWorkspaceFiles } from "../workspace-search";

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
    ".markdown": "markdown",
    ".yml": "yaml",
    ".yaml": "yaml",
    ".ps1": "powershell",
    ".html": "html",
    ".htm": "html",
    ".svg": "html",
    ".css": "css",
    ".py": "python",
    ".rs": "rust",
    ".csv": "plaintext",
    ".tsv": "plaintext",
    ".txt": "plaintext",
  };
  return map[ext] ?? "plaintext";
}

function authorizeFileAccess(canonicalPath: string, owningBinding: ChatWorkspaceBinding): string {
  return authorizeCanonicalReadPath(canonicalPath, owningBinding);
}

function findAuthorizedWorkspace(
  store: MainAppStore,
  workspaceId: string,
): WorkspaceDescriptor | null {
  const registered = store.workspaces.get(workspaceId);
  if (registered) {
    return registered;
  }
  for (const chat of store.chats.values()) {
    if (chat.owningBinding.kind === "project" && chat.owningBinding.workspaceId === workspaceId) {
      return {
        workspaceId: chat.owningBinding.workspaceId,
        workspaceRoot: chat.owningBinding.workspaceRoot,
        displayName: chat.owningBinding.workspaceDisplayName,
      };
    }
  }
  return null;
}

export function resolveAuthorizedWorkspaceRoot(
  store: MainAppStore,
  workspaceRoot: string,
): string | null {
  if (
    !workspaceRoot ||
    /[\x00-\x1f]/.test(workspaceRoot) ||
    workspaceRoot.startsWith("\\\\") ||
    workspaceRoot.startsWith("//")
  ) {
    return null;
  }

  // Step 1: Pure in-memory exact case-sensitive match against registered workspace roots BEFORE
  // touching the filesystem so unapproved paths (or case-differing NTFS siblings) never trigger
  // OS filesystem probes or Windows SMB/NTLM traffic.
  const requestedNorm = normalizePathSlashes(workspaceRoot);
  let registeredRoot: string | null = null;
  for (const ws of store.workspaces.values()) {
    if (normalizePathSlashes(ws.workspaceRoot) === requestedNorm) {
      registeredRoot = ws.workspaceRoot;
      break;
    }
  }
  if (!registeredRoot) {
    for (const chat of store.chats.values()) {
      if (
        chat.owningBinding.kind === "project" &&
        normalizePathSlashes(chat.owningBinding.workspaceRoot) === requestedNorm
      ) {
        registeredRoot = chat.owningBinding.workspaceRoot;
        break;
      }
    }
  }
  if (!registeredRoot) {
    return null;
  }

  // Step 2: Re-verify ONLY the store's trusted registered root on disk (never the raw IPC arg).
  try {
    const ls = fs.lstatSync(registeredRoot);
    if (ls.isSymbolicLink() || !ls.isDirectory()) {
      return null;
    }
    const canonicalRoot = canonicalizeExistingPath(registeredRoot);
    if (normalizePathSlashes(canonicalRoot) !== normalizePathSlashes(registeredRoot)) {
      return null;
    }
    return canonicalRoot;
  } catch {
    return null;
  }
}

export function registerWorkspaceIpcHandlers(deps: {
  store: MainAppStore;
  getMainWindow: () => BrowserWindow | null;
  getPreviewManager: () => IsolatedPreviewManager | null;
  onWorkspaceAdded?: (ws: WorkspaceDescriptor) => void;
}): void {
  const { store, getMainWindow, getPreviewManager, onWorkspaceAdded } = deps;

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
      onWorkspaceAdded?.(ws);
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
      if (typeof workspaceId !== "string" || !workspaceId) {
        return null;
      }
      const ws = findAuthorizedWorkspace(store, workspaceId);
      if (!ws) return null;
      const verifiedRoot = resolveAuthorizedWorkspaceRoot(store, ws.workspaceRoot);
      if (!verifiedRoot) return null;
      const targetWs = store.workspaces.get(ws.workspaceId) ?? {
        ...ws,
        workspaceRoot: verifiedRoot,
      };
      const chat = store.getOrCreateProjectChat(targetWs, true);
      if (store.workspaces.has(targetWs.workspaceId)) {
        store.activeWorkspaceId = targetWs.workspaceId;
      }
      store.activeChatId = chat.chatId;
      store.persistState();
      return chat;
    },
  );

  ipcMain.handle(
    "omp-desktop:list-directory",
    (_event, workspaceRoot: string, relativeDir: string): FolderEntry[] => {
      const realRoot = resolveAuthorizedWorkspaceRoot(store, workspaceRoot);
      if (!realRoot) {
        return [];
      }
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
    "omp-desktop:search-workspace-files",
    (
      _event,
      workspaceId: string,
      query: string,
      limit?: number,
    ): WorkspaceSearchResult | null => {
      if (typeof workspaceId !== "string" || typeof query !== "string") {
        return null;
      }
      const ws = findAuthorizedWorkspace(store, workspaceId);
      if (!ws) {
        return null;
      }
      return searchWorkspaceFiles({
        workspaceId: ws.workspaceId,
        workspaceRoot: ws.workspaceRoot,
        workspaceDisplayName: ws.displayName,
        query,
        limit,
      });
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
      const displayPath =
        owningBinding.kind === "project"
          ? path.relative(canonicalizeExistingPath(owningBinding.workspaceRoot), safePath).replace(/\\/g, "/")
          : path.basename(safePath);
      const fd = fs.openSync(safePath, "r");
      try {
        const probeLen = Math.min(stat.size, 8_192);
        const probeBuf = Buffer.alloc(probeLen);
        if (probeLen > 0) {
          fs.readSync(fd, probeBuf, 0, probeLen, 0);
        }
        if (detectBinaryBuffer(probeBuf)) {
          return {
            canonicalPath: safePath,
            displayPath,
            language: "binary",
            content: "",
            lineCount: 0,
            truncated: false,
            isBinary: true,
            byteLength: stat.size,
            mtimeMs: stat.mtimeMs,
          };
        }

        const truncated = stat.size > MAX_SOURCE_BYTES;
        const len = Math.min(stat.size, MAX_SOURCE_BYTES);
        const buf = Buffer.alloc(len);
        if (len <= probeLen) {
          probeBuf.copy(buf, 0, 0, len);
        } else {
          probeBuf.copy(buf, 0, 0, probeLen);
          fs.readSync(fd, buf, probeLen, len - probeLen, probeLen);
        }
        const content = buf.toString("utf8");
        return {
          canonicalPath: safePath,
          displayPath,
          language: languageForPath(safePath),
          content,
          lineCount: content.split(/\r?\n/).length,
          truncated,
          isBinary: false,
          byteLength: stat.size,
          mtimeMs: stat.mtimeMs,
          contentHash: truncated ? undefined : computeContentHash(buf),
        };
      } finally {
        fs.closeSync(fd);
      }
    },
  );

  ipcMain.handle(
    "omp-desktop:write-source",
    (_event, request: WriteSourceFileRequest): WriteSourceFileResult =>
      writeWorkspaceSourceFile({ store, request }),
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
    "omp-desktop:read-preview-asset",
    (_event, canonicalPath: string, owningBinding: ChatWorkspaceBinding): PreviewAssetPayload => {
      const safePath = authorizeFileAccess(canonicalPath, owningBinding);
      const displayPath =
        owningBinding.kind === "project"
          ? path.relative(canonicalizeExistingPath(owningBinding.workspaceRoot), safePath).replace(/\\/g, "/")
          : path.basename(safePath);
      return readPreviewAssetFile(safePath, displayPath);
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
