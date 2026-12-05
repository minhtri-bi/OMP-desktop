import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  BootstrapPayload,
  ChatLinkItem,
  ChatMessage,
  ChatThread,
  RuntimeDiagnostics,
  WorkspaceDescriptor,
} from "../shared/contracts";
import {
  canonicalizeExistingPath,
  deriveWorkspaceDisplayName,
  normalizeForComparison,
} from "./path-resolver";
import {
  allocateWorkspaceId,
  DesktopStateStore,
  findMatchingProjectChat,
} from "./state-store";

export class MainAppStore {
  readonly workspaces = new Map<string, WorkspaceDescriptor>();
  readonly chats = new Map<string, ChatThread>();
  activeWorkspaceId: string | null = null;
  activeChatId = "chat-standalone-default";
  ompExecutablePath: string | null = null;
  readonly diagnostics: RuntimeDiagnostics = {
    ompStatus: "idle",
    ompVersion: null,
    approvalMode: "always-ask",
    promptRequestCount: 0,
    attachmentUploadCount: 0,
    lastError: null,
  };
  private stateStore: DesktopStateStore | null = null;

  initStore(userDataPath: string): void {
    this.stateStore = new DesktopStateStore(userDataPath);
  }

  persistState(): void {
    if (!this.stateStore) {
      return;
    }
    try {
      this.stateStore.save({
        workspaces: Array.from(this.workspaces.values()),
        activeWorkspaceId: this.activeWorkspaceId,
        chats: Array.from(this.chats.values()),
        activeChatId: this.activeChatId,
        ompExecutablePath: this.ompExecutablePath,
      });
    } catch (err) {
      this.diagnostics.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  appendAndPersistChatMessage(chatId: string, message: ChatMessage): ChatMessage | null {
    const targetChat = this.chats.get(chatId);
    if (!targetChat) {
      return null;
    }
    targetChat.messages.push(message);
    this.persistState();
    return message;
  }

  sessionDirForChat(chatId: string, userDataPath: string): string {
    const sanitized = chatId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const key =
      sanitized === chatId
        ? sanitized
        : `${sanitized}-${crypto.createHash("sha256").update(chatId).digest("hex").slice(0, 8)}`;
    return path.join(userDataPath, "omp-sessions", key);
  }

  addWorkspace(rootPath: string, explicitId?: string, explicitName?: string): WorkspaceDescriptor {
    const canonicalRoot = canonicalizeExistingPath(rootPath);
    for (const existing of this.workspaces.values()) {
      if (normalizeForComparison(existing.workspaceRoot) === normalizeForComparison(canonicalRoot)) {
        return existing;
      }
    }
    const workspaceId = allocateWorkspaceId(
      this.workspaces.values(),
      this.chats.values(),
      explicitId,
      canonicalRoot,
    );
    const displayName =
      explicitName && explicitName.trim()
        ? explicitName
        : deriveWorkspaceDisplayName(canonicalRoot);
    const descriptor: WorkspaceDescriptor = {
      workspaceId,
      workspaceRoot: canonicalRoot,
      displayName,
    };
    this.workspaces.set(workspaceId, descriptor);
    return descriptor;
  }

  getOrCreateProjectChat(ws: WorkspaceDescriptor, forceNew = false): ChatThread {
    if (!forceNew) {
      const existing = findMatchingProjectChat(this.chats.values(), ws);
      if (existing) {
        return existing;
      }
    }
    let seq = this.chats.size + 1;
    let chatId = `chat-${ws.workspaceId}-${seq}`;
    while (this.chats.has(chatId)) {
      seq += 1;
      chatId = `chat-${ws.workspaceId}-${seq}`;
    }
    const targetRoot = normalizeForComparison(ws.workspaceRoot);
    const existingForWorkspace = Array.from(this.chats.values()).filter(
      (c) =>
        c.owningBinding.kind === "project" &&
        (c.owningBinding.workspaceId === ws.workspaceId ||
          normalizeForComparison(c.owningBinding.workspaceRoot) === targetRoot),
    );
    const usedTitles = new Set(existingForWorkspace.map((c) => c.title.toLowerCase()));
    let title: string;
    if (existingForWorkspace.length === 0) {
      title = `${ws.displayName} Chat`;
    } else {
      let chatNumber = existingForWorkspace.length + 1;
      title = `${ws.displayName} Chat ${chatNumber}`;
      while (usedTitles.has(title.toLowerCase())) {
        chatNumber += 1;
        title = `${ws.displayName} Chat ${chatNumber}`;
      }
    }
    const chat: ChatThread = {
      chatId,
      title,
      owningBinding: {
        kind: "project",
        workspaceId: ws.workspaceId,
        workspaceRoot: ws.workspaceRoot,
        workspaceDisplayName: ws.displayName,
      },
      messages: [
        {
          messageId: `${chatId}-welcome`,
          role: "system",
          isRestoredMessage: false,
          text: `Project chat bound to ${ws.displayName}. Switching projects in the sidebar will not change this chat's workspace.`,
        },
      ],
      composerDraft: "",
    };
    this.chats.set(chatId, chat);
    return chat;
  }

  initializeFixtureOrDefaultState(repoRoot: string): void {
    const persisted = this.stateStore?.load();
    if (persisted) {
      this.workspaces.clear();
      for (const ws of persisted.workspaces) {
        this.workspaces.set(ws.workspaceId, ws);
      }
      this.chats.clear();
      for (const chat of persisted.chats) {
        this.chats.set(chat.chatId, chat);
      }
      this.activeWorkspaceId = persisted.activeWorkspaceId;
      this.activeChatId = persisted.activeChatId;
      this.ompExecutablePath = persisted.ompExecutablePath ?? null;
      return;
    }

    const fixtureRootEnv = process.env.OMP_DESKTOP_FIXTURE_ROOT;
    const candidateFixturesDir = fixtureRootEnv
      ? path.resolve(fixtureRootEnv)
      : path.join(repoRoot, "tests", "fixtures");

    const wsADir = path.join(candidateFixturesDir, "workspace-a");
    const wsBDir = path.join(candidateFixturesDir, "workspace-b");
    const restoredJsonPath = path.join(candidateFixturesDir, "restored-chat.sample.json");

    if (fs.existsSync(wsADir) && fs.existsSync(restoredJsonPath)) {
      const wsA = this.addWorkspace(wsADir, "ws-fixture-a", "workspace-a");
      if (fs.existsSync(wsBDir)) {
        this.addWorkspace(wsBDir, "ws-fixture-b", "workspace-b");
      }
      this.activeWorkspaceId = wsA.workspaceId;

      const raw = JSON.parse(fs.readFileSync(restoredJsonPath, "utf8")) as {
        chatId: string;
        messages: Array<{
          messageId: string;
          role: "user" | "assistant" | "system";
          isRestoredMessage: boolean;
          links: ChatLinkItem[];
        }>;
      };

      const extraLinks: ChatLinkItem[] = [];
      const symlinkTarget = process.env.OMP_DESKTOP_TEST_SYMLINK_LINK;
      if (symlinkTarget) {
        extraLinks.push({
          id: "link-symlink-escape",
          label: "escaped-link.txt",
          rawTarget: symlinkTarget,
        });
      }
      extraLinks.push(
        { id: "link-ads", label: "hello.ts:hidden", rawTarget: "src/hello.ts:hidden" },
        { id: "link-reserved-dos", label: "CON", rawTarget: "CON" },
      );

      const restoredMessages = raw.messages.map((m) => ({
        messageId: m.messageId,
        role: m.role,
        isRestoredMessage: m.isRestoredMessage,
        text: "Restored Workspace A analysis with clickable file chips and preview links:",
        links: [...m.links, ...extraLinks],
      }));

      const projectChat: ChatThread = {
        chatId: raw.chatId,
        title: "Restored Workspace A Chat",
        owningBinding: {
          kind: "project",
          workspaceId: wsA.workspaceId,
          workspaceRoot: wsA.workspaceRoot,
          workspaceDisplayName: wsA.displayName,
        },
        messages: restoredMessages,
        composerDraft: "",
      };
      this.chats.set(projectChat.chatId, projectChat);
      this.activeChatId = projectChat.chatId;

      // Standalone chat with one explicitly attached file + one unattached local link to test ACC-05
      const attachedFile = canonicalizeExistingPath(path.join(wsA.workspaceRoot, "src", "hello.ts"));
      const unattachedFile = fs.existsSync(path.join(wsBDir, "notes.md"))
        ? canonicalizeExistingPath(path.join(wsBDir, "notes.md"))
        : path.join(candidateFixturesDir, "outside-workspace", "secret.txt");

      const standaloneChat: ChatThread = {
        chatId: "chat-standalone-default",
        title: "Standalone Chat",
        owningBinding: {
          kind: "standalone",
          chatId: "chat-standalone-default",
          attachedCanonicalPaths: [attachedFile],
        },
        messages: [
          {
            messageId: "standalone-msg-001",
            role: "assistant",
            isRestoredMessage: false,
            text: "Standalone chat is independent of project folders. Only explicitly attached files may open:",
            links: [
              {
                id: "standalone-attached-link",
                label: "hello.ts (attached)",
                rawTarget: attachedFile,
              },
              {
                id: "standalone-unattached-link",
                label: "notes.md (unattached)",
                rawTarget: unattachedFile,
              },
            ],
          },
        ],
        composerDraft: "",
      };
      this.chats.set(standaloneChat.chatId, standaloneChat);
      return;
    }

    // Fallback clean startup with an empty standalone chat
    const standalone: ChatThread = {
      chatId: "chat-standalone-default",
      title: "Standalone Chat",
      owningBinding: {
        kind: "standalone",
        chatId: "chat-standalone-default",
        attachedCanonicalPaths: [],
      },
      messages: [
        {
          messageId: "welcome-001",
          role: "system",
          isRestoredMessage: false,
          text: "Open a local folder to start a project chat, or attach explicit files in standalone chat.",
        },
      ],
      composerDraft: "",
    };
    this.chats.set(standalone.chatId, standalone);
    this.activeChatId = standalone.chatId;
  }

  getBootstrapPayload(): BootstrapPayload {
    return {
      workspaces: Array.from(this.workspaces.values()),
      activeWorkspaceId: this.activeWorkspaceId,
      chats: Array.from(this.chats.values()),
      activeChatId: this.activeChatId,
      diagnostics: { ...this.diagnostics },
    };
  }

  syncUiState(update: {
    activeWorkspaceId?: string | null;
    activeChatId?: string;
    draftUpdate?: { chatId: string; draft: string };
  }): void {
    if (!update || typeof update !== "object") {
      return;
    }
    if (update.activeWorkspaceId !== undefined) {
      if (update.activeWorkspaceId === null || this.workspaces.has(update.activeWorkspaceId)) {
        this.activeWorkspaceId = update.activeWorkspaceId;
      }
    }
    if (typeof update.activeChatId === "string" && this.chats.has(update.activeChatId)) {
      this.activeChatId = update.activeChatId;
    }
    if (
      update.draftUpdate &&
      typeof update.draftUpdate.chatId === "string" &&
      typeof update.draftUpdate.draft === "string"
    ) {
      const target = this.chats.get(update.draftUpdate.chatId);
      if (target) {
        target.composerDraft = update.draftUpdate.draft;
      }
    }
    this.persistState();
  }
}
