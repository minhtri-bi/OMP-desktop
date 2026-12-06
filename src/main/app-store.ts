import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  BootstrapPayload,
  ChatLinkItem,
  ChatMessage,
  ChatThread,
  DeleteChatResult,
  RemoveWorkspaceResult,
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
  private nextStandaloneSeq = 1;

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
    const existingForWorkspace = Array.from(this.chats.values()).filter((c) =>
      this.chatMatchesWorkspace(c, ws.workspaceId, targetRoot),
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

  private chatMatchesWorkspace(chat: ChatThread, workspaceId: string, normalizedRoot: string): boolean {
    return (
      chat.owningBinding.kind === "project" &&
      (chat.owningBinding.workspaceId === workspaceId ||
        normalizeForComparison(chat.owningBinding.workspaceRoot) === normalizedRoot)
    );
  }

  private createStandaloneThread(chatId: string, title: string, messageId: string, welcomeText: string): ChatThread {
    return {
      chatId,
      title,
      owningBinding: { kind: "standalone", chatId, attachedCanonicalPaths: [] },
      messages: [{ messageId, role: "system", isRestoredMessage: false, text: welcomeText }],
      composerDraft: "",
    };
  }

  private createDefaultStandaloneChat(): ChatThread {
    return this.createStandaloneThread(
      "chat-standalone-default",
      "Standalone Chat",
      "welcome-001",
      "Open a local folder to start a project chat, or attach explicit files in standalone chat.",
    );
  }

  private ensureNonEmptyChats(): void {
    if (this.chats.size === 0) {
      const fallback = this.createDefaultStandaloneChat();
      this.chats.set(fallback.chatId, fallback);
    }
  }

  createStandaloneChat(): ChatThread {
    let seq = Math.max(this.chats.size + 1, this.nextStandaloneSeq);
    let chatId = `chat-standalone-${seq}`;
    while (this.chats.has(chatId)) {
      seq += 1;
      chatId = `chat-standalone-${seq}`;
    }
    this.nextStandaloneSeq = seq + 1;

    const existingStandalone = Array.from(this.chats.values()).filter((c) => c.owningBinding.kind === "standalone");
    const usedTitles = new Set(existingStandalone.map((c) => c.title.trim().toLowerCase()));
    let title: string;
    if (existingStandalone.length === 0) {
      title = "Standalone Chat";
    } else {
      let chatNumber = existingStandalone.length + 1;
      title = `Direct Chat ${chatNumber}`;
      while (usedTitles.has(title.toLowerCase())) {
        chatNumber += 1;
        title = `Direct Chat ${chatNumber}`;
      }
    }

    const chat = this.createStandaloneThread(
      chatId,
      title,
      `${chatId}-welcome`,
      "Direct chat is independent of project folders. Attach explicit files to preview local files here.",
    );
    this.chats.set(chatId, chat);
    this.activeChatId = chatId;
    this.persistState();
    return chat;
  }

  deleteChat(chatId: string): DeleteChatResult {
    const target = typeof chatId === "string" ? this.chats.get(chatId) : undefined;
    if (!target) {
      return {
        ok: false,
        deletedChatId: typeof chatId === "string" ? chatId : "",
        chats: Array.from(this.chats.values()),
        activeChatId: this.activeChatId,
        activeWorkspaceId: this.activeWorkspaceId,
        error: "Unknown chat thread.",
      };
    }

    this.chats.delete(chatId);
    this.ensureNonEmptyChats();

    if (this.activeChatId === chatId || !this.chats.has(this.activeChatId)) {
      let nextChat: ChatThread | undefined;
      if (target.owningBinding.kind === "project") {
        const targetWsId = target.owningBinding.workspaceId;
        const targetRoot = normalizeForComparison(target.owningBinding.workspaceRoot);
        for (const candidate of this.chats.values()) {
          if (this.chatMatchesWorkspace(candidate, targetWsId, targetRoot)) {
            nextChat = candidate;
            break;
          }
        }
      }
      nextChat ??= this.chats.values().next().value!;
      this.activeChatId = nextChat.chatId;
      if (nextChat.owningBinding.kind === "project" && this.workspaces.has(nextChat.owningBinding.workspaceId)) {
        this.activeWorkspaceId = nextChat.owningBinding.workspaceId;
      } else if (this.activeWorkspaceId !== null && !this.workspaces.has(this.activeWorkspaceId)) {
        this.activeWorkspaceId = this.workspaces.values().next().value?.workspaceId ?? null;
      }
    }

    this.persistState();
    return {
      ok: true,
      deletedChatId: chatId,
      chats: Array.from(this.chats.values()),
      activeChatId: this.activeChatId,
      activeWorkspaceId: this.activeWorkspaceId,
    };
  }

  removeWorkspace(workspaceId: string): RemoveWorkspaceResult {
    // Safety invariant: ONLY unregister in-memory/persisted workspace state; NEVER delete files on disk.
    const targetWs = typeof workspaceId === "string" ? this.workspaces.get(workspaceId) : undefined;
    if (!targetWs) {
      return {
        ok: false,
        removedWorkspaceId: typeof workspaceId === "string" ? workspaceId : "",
        removedChatIds: [],
        workspaces: Array.from(this.workspaces.values()),
        chats: Array.from(this.chats.values()),
        activeChatId: this.activeChatId,
        activeWorkspaceId: this.activeWorkspaceId,
        error: "Unknown workspace.",
      };
    }

    this.workspaces.delete(workspaceId);
    const targetRoot = normalizeForComparison(targetWs.workspaceRoot);
    const removedChatIds: string[] = [];
    for (const [cid, chat] of Array.from(this.chats.entries())) {
      if (this.chatMatchesWorkspace(chat, workspaceId, targetRoot)) {
        this.chats.delete(cid);
        removedChatIds.push(cid);
      }
    }

    this.ensureNonEmptyChats();

    if (
      this.activeWorkspaceId === workspaceId ||
      (this.activeWorkspaceId !== null && !this.workspaces.has(this.activeWorkspaceId))
    ) {
      this.activeWorkspaceId = this.workspaces.values().next().value?.workspaceId ?? null;
    }

    if (!this.chats.has(this.activeChatId)) {
      this.activeChatId = this.chats.values().next().value!.chatId;
    }

    this.persistState();
    return {
      ok: true,
      removedWorkspaceId: workspaceId,
      removedChatIds,
      workspaces: Array.from(this.workspaces.values()),
      chats: Array.from(this.chats.values()),
      activeChatId: this.activeChatId,
      activeWorkspaceId: this.activeWorkspaceId,
    };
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
    const standalone = this.createDefaultStandaloneChat();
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
