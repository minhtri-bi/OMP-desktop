import path from "node:path";
import type {
  ChatMessage, ChatThread, ClearContextResult, OmpAdapterEvent, OmpAvailableCommandsResult,
  OmpDialogResponse, OmpSessionSnapshot, QueueActionResult, RuntimeDiagnostics, SessionStateResult,
} from "../shared/contracts";
import { parseReplyLinks } from "../shared/link-parser";
import { extractAssistantText, extractStreamingUpdateText, isUserFacingOmpMessage } from "../shared/omp-message";
import type { MainAppStore } from "./app-store";
import type { HostToolsController } from "./host-tools-bridge";
import { OmpRuntimeAdapter } from "./omp-adapter";
import { OmpCommandCatalog, validateProjectWorkspaceRoot } from "./omp-commands";
import { resolveOmpLaunchSpec } from "./omp-discovery";

interface ActivePromptAttempt { token: number; aborted: boolean; dispatched: boolean; }

export interface SessionRegistryDeps {
  store: MainAppStore;
  getUserDataPath: () => string;
  sendOmpEvent: (chatId: string, event: OmpAdapterEvent) => void;
  broadcastChatMessage: (chatId: string, message: ChatMessage) => void;
  hostTools?: HostToolsController;
  resolveOmpExecutable?: () => string | null;
}

export class OmpSessionRegistry {
  private readonly adaptersByChatId = new Map<string, OmpRuntimeAdapter>();
  private readonly startingAdaptersByChatId = new Map<string, Promise<OmpRuntimeAdapter>>();
  private readonly startingAdapterInstancesByChatId = new Map<string, OmpRuntimeAdapter>();
  private readonly activePromptByChatId = new Map<string, ActivePromptAttempt>();
  private readonly commandCatalog: OmpCommandCatalog;
  private nextPromptToken = 0;

  constructor(private readonly deps: SessionRegistryDeps) {
    this.commandCatalog = new OmpCommandCatalog({
      getUserDataPath: deps.getUserDataPath,
      resolveOmpExecutable: deps.resolveOmpExecutable,
    });
  }

  getDiagnostics(): RuntimeDiagnostics {
    let totalPrompts = this.deps.store.diagnostics.promptRequestCount;
    for (const adapter of this.adaptersByChatId.values()) totalPrompts += adapter.getPromptRequestCount();
    return { ...this.deps.store.diagnostics, promptRequestCount: totalPrompts };
  }

  getRunningAdapter(chatId: string): OmpRuntimeAdapter | null {
    const adapter = this.adaptersByChatId.get(chatId);
    return adapter && adapter.isRunning() ? adapter : null;
  }

  private async ensureRunningAdapter(chat: ChatThread): Promise<OmpRuntimeAdapter> {
    const { store } = this.deps;
    const chatId = chat.chatId;

    const existing = this.adaptersByChatId.get(chatId);
    if (existing && existing.isRunning()) return existing;
    if (existing) {
      store.diagnostics.promptRequestCount += existing.getPromptRequestCount();
      this.adaptersByChatId.delete(chatId);
      await existing.dispose();
    }

    const inflight = this.startingAdaptersByChatId.get(chatId);
    if (inflight) return inflight;

    let startPromise!: Promise<OmpRuntimeAdapter>;
    startPromise = (async () => {
      const canonicalWorkspaceRoot =
        chat.owningBinding.kind === "project"
          ? validateProjectWorkspaceRoot(chat.owningBinding.workspaceRoot, chat.owningBinding.workspaceDisplayName)
          : null;

      const launchSpec = await resolveOmpLaunchSpec({
        envPath: process.env.OMP_DESKTOP_OMP_PATH,
        envArgsPrefixJson: process.env.OMP_DESKTOP_OMP_ARGS_PREFIX,
        savedPath: this.deps.resolveOmpExecutable?.(),
        simulateMissing: process.env.OMP_DESKTOP_SIMULATE_MISSING_OMP === "1",
      });
      if (this.startingAdaptersByChatId.get(chatId) !== startPromise) {
        throw new Error("Chat session disposed during startup.");
      }
      const ompBin = launchSpec.executablePath;
      const ompArgsPrefix = launchSpec.argsPrefix;

      const adapter = new OmpRuntimeAdapter();
      // Register the starting instance immediately so extension `session_start` dialogs
      // can receive `extension_ui_response` frames before protocol v2 negotiation completes.
      this.startingAdapterInstancesByChatId.set(chatId, adapter);

      let adapterPartialText = "";
      adapter.onEvent((ev) => {
        let appendedMessage: ChatMessage | null = null;
        let forwardEvent = true;
        if (ev.type === "ready") {
          store.diagnostics.ompStatus = "ready";
          store.diagnostics.ompVersion = ev.metadata.ompVersion;
        } else if (ev.type === "message_update") {
          const next = extractStreamingUpdateText(ev.payload, adapterPartialText);
          if (next !== null) adapterPartialText = next;
          else forwardEvent = false;
        } else if (ev.type === "message_end") {
          if (!isUserFacingOmpMessage(ev.message)) {
            forwardEvent = false;
          } else {
            adapterPartialText = "";
            const targetChat = store.chats.get(chatId);
            const extracted = extractAssistantText(ev.message);
            if (targetChat && extracted) {
              const messageId = `omp-${Date.now()}-${targetChat.messages.length}`;
              const parsedLinks = parseReplyLinks(extracted.text, messageId);
              appendedMessage = store.appendAndPersistChatMessage(chatId, {
                messageId,
                role: extracted.role,
                text: extracted.text,
                links: parsedLinks.length > 0 ? parsedLinks : undefined,
                isRestoredMessage: false,
              });
            }
          }
        } else if (ev.type === "prompt_result") {
          const trimmedPartial = adapterPartialText.trim();
          adapterPartialText = "";
          if (ev.status === "aborted") {
            const targetChat = store.chats.get(chatId);
            if (targetChat) {
              if (trimmedPartial.length > 0) {
                const messageId = `omp-aborted-${Date.now()}-${targetChat.messages.length}`;
                const parsedLinks = parseReplyLinks(trimmedPartial, messageId);
                appendedMessage = store.appendAndPersistChatMessage(chatId, {
                  messageId,
                  role: "assistant",
                  text: `${trimmedPartial}\n\n[Turn aborted]`,
                  links: parsedLinks.length > 0 ? parsedLinks : undefined,
                  isRestoredMessage: false,
                });
              } else {
                appendedMessage = store.appendAndPersistChatMessage(chatId, {
                  messageId: `sys-aborted-${Date.now()}-${targetChat.messages.length}`,
                  role: "system",
                  text: "Turn aborted.",
                  isRestoredMessage: false,
                });
              }
            }
          }
        } else if (ev.type === "available_commands_update") {
          const normalized = this.commandCatalog.recordPushUpdate(store.chats.get(chatId), ev.commands);
          ev = { type: "available_commands_update", commands: normalized };
        } else if (ev.type === "host_tool_call") {
          this.deps.hostTools?.handleInboundCall(chatId, ev.request, store.chats.get(chatId)?.owningBinding, adapter);
        } else if (ev.type === "session_settled") {
          adapterPartialText = "";
        } else if (ev.type === "transport_error") {
          if (!ev.recoverable) {
            adapterPartialText = "";
          }
          if (ev.code === "NO_CONFIGURED_MODEL") {
            store.diagnostics.ompStatus = "no-configured-model";
            store.diagnostics.lastError = ev.message;
          } else if (!ev.recoverable) {
            store.diagnostics.ompStatus = "error";
            store.diagnostics.lastError = ev.message;
          }
          if (!ev.recoverable) {
            if (this.adaptersByChatId.get(chatId) === adapter) {
              store.diagnostics.promptRequestCount += adapter.getPromptRequestCount();
              this.adaptersByChatId.delete(chatId);
            }
            if (this.startingAdapterInstancesByChatId.get(chatId) === adapter) {
              this.startingAdapterInstancesByChatId.delete(chatId);
            }
            // Ensure idempotent disposal (including Job Object cleanup) on every fatal eviction.
            void adapter.dispose();
          }
        }
        if (forwardEvent) this.deps.sendOmpEvent(chatId, ev);
        if (appendedMessage) this.deps.broadcastChatMessage(chatId, appendedMessage);
      });

      const userDataPath = this.deps.getUserDataPath();
      const standaloneCwd = path.join(userDataPath, "standalone-cwd");
      const sessionDir = store.sessionDirForChat(chatId, userDataPath);

      try {
        await adapter.start({
          ompExecutablePath: ompBin,
          ompArgsPrefix,
          scope: chat.owningBinding.kind === "project"
            ? { kind: "project", workspaceId: chat.owningBinding.workspaceId, canonicalWorkspaceRoot: canonicalWorkspaceRoot! }
            : { kind: "standalone", standaloneCwd },
          approvalMode: "always-ask",
          sessionDir,
          resumeSession: true,
          supportsFormDialog: true,
          supportsAskDialog: true,
          requireProtocolV2: true,
          shutdownTimeoutMs: 5_000,
        });
        if (!adapter.isRunning() || this.startingAdaptersByChatId.get(chatId) !== startPromise) {
          await adapter.dispose();
          throw new Error("OMP runtime exited before startup completed.");
        }
        this.adaptersByChatId.set(chatId, adapter);
        await this.deps.hostTools?.registerOnAdapterStart(chatId, adapter);
        this.syncStateSnapshot(chatId, adapter);
        this.commandCatalog.warmFromAdapter(chat, adapter, (commands) => {
          if (this.adaptersByChatId.get(chatId) === adapter) {
            this.deps.sendOmpEvent(chatId, { type: "available_commands_update", commands });
          }
        });
        return adapter;
      } finally {
        if (this.startingAdapterInstancesByChatId.get(chatId) === adapter) {
          this.startingAdapterInstancesByChatId.delete(chatId);
        }
      }
    })();

    this.startingAdaptersByChatId.set(chatId, startPromise);
    try {
      return await startPromise;
    } finally {
      if (this.startingAdaptersByChatId.get(chatId) === startPromise) {
        this.startingAdaptersByChatId.delete(chatId);
      }
    }
  }

  async sendPrompt(
    chatId: string,
    text: string,
  ): Promise<{ ok: true; agentInvoked: boolean } | { ok: false; error: string }> {
    const { store } = this.deps;
    const chat = store.chats.get(chatId);
    if (!chat) return { ok: false, error: "Unknown chat thread." };
    const trimmed = text.trim();
    if (!trimmed) return { ok: false, error: "Prompt text cannot be empty." };

    const recordUserPrompt = () => {
      chat.composerDraft = "";
      const userMessage: ChatMessage = {
        messageId: `user-${Date.now()}-${chat.messages.length}`,
        role: "user",
        text: trimmed,
        isRestoredMessage: false,
      };
      store.appendAndPersistChatMessage(chatId, userMessage);
      this.deps.broadcastChatMessage(chatId, userMessage);
    };

    if (trimmed === "/clear") {
      if (this.activePromptByChatId.has(chatId) || this.startingAdaptersByChatId.has(chatId)) {
        return { ok: false, error: "Cannot clear context while a turn or runtime startup is in progress." };
      }
      recordUserPrompt();
      const res = await this.clearContext(chatId);
      return res.ok ? { ok: true, agentInvoked: false } : { ok: false, error: res.error };
    }

    const attempt: ActivePromptAttempt = { token: ++this.nextPromptToken, aborted: false, dispatched: false };
    this.activePromptByChatId.set(chatId, attempt);
    // Main process is the single source of truth for transcript messages and persistence.
    recordUserPrompt();

    try {
      let adapter: OmpRuntimeAdapter;
      try {
        adapter = await this.ensureRunningAdapter(chat);
      } catch (err) {
        if (attempt.aborted) return { ok: true, agentInvoked: false };
        store.diagnostics.lastError = err instanceof Error ? err.message : String(err);
        return { ok: false, error: store.diagnostics.lastError };
      }

      // Guard dispatch after startup completes so a prompt cancelled during startup never reaches OMP.
      if (attempt.aborted || this.activePromptByChatId.get(chatId)?.token !== attempt.token) {
        return { ok: true, agentInvoked: false };
      }

      attempt.dispatched = true;
      try {
        const promptRes = await adapter.sendPrompt(trimmed);
        return { ok: true, agentInvoked: promptRes.agentInvoked };
      } catch (err) {
        if (attempt.aborted) return { ok: true, agentInvoked: false };
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    } finally {
      if (this.activePromptByChatId.get(chatId)?.token === attempt.token) {
        this.activePromptByChatId.delete(chatId);
      }
    }
  }

  async clearContext(chatId: string): Promise<ClearContextResult> {
    const { store } = this.deps;
    const chat = store.chats.get(chatId);
    if (!chat) return { ok: false, error: "Unknown chat thread." };
    if (this.activePromptByChatId.has(chatId) || this.startingAdaptersByChatId.has(chatId)) {
      return { ok: false, code: "session_busy", error: "Cannot clear context while a turn or runtime startup is in progress." };
    }
    let droppedCount = 0;
    const readyAdapter = this.adaptersByChatId.get(chatId);
    if (readyAdapter && readyAdapter.isRunning()) {
      try {
        droppedCount = (await readyAdapter.clearContext()).droppedCount;
      } catch (err) {
        const errCode = err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : undefined;
        return { ok: false, ...(errCode ? { code: errCode } : {}), error: err instanceof Error ? err.message : String(err) };
      }
    }
    const notice = store.appendAndPersistChatMessage(chatId, {
      messageId: `sys-clear-${Date.now()}-${chat.messages.length}`,
      role: "system",
      text: `Context cleared (dropped ${droppedCount} runtime message(s)). Workspace binding and open tabs preserved.`,
      isRestoredMessage: false,
    });
    if (notice) this.deps.broadcastChatMessage(chatId, notice);
    return { ok: true, droppedCount };
  }

  async abortTurn(chatId: string): Promise<void> {
    const { store } = this.deps;
    const attempt = this.activePromptByChatId.get(chatId);
    const startingAdapter = this.startingAdapterInstancesByChatId.get(chatId);
    const readyAdapter = this.adaptersByChatId.get(chatId);

    if (attempt) attempt.aborted = true;

    // If the prompt was already dispatched to a running adapter, send RPC abort.
    if (readyAdapter && readyAdapter.isRunning() && (!attempt || attempt.dispatched)) {
      await readyAdapter.abort();
      return;
    }

    // Otherwise Stop was pressed during startup (e.g. while a session_start dialog was waiting)
    // or before prompt dispatch: cancel submission, dispose any starting adapter, clear startup
    // dialogs, and settle the turn cleanly so the original prompt never runs.
    if (startingAdapter) {
      this.startingAdapterInstancesByChatId.delete(chatId);
      await startingAdapter.dispose();
    }

    if (attempt || startingAdapter) {
      this.deps.sendOmpEvent(chatId, { type: "prompt_result", agentInvoked: false, status: "aborted", sessionSettled: true });
      const targetChat = store.chats.get(chatId);
      if (targetChat) {
        const abortedMsg = store.appendAndPersistChatMessage(chatId, {
          messageId: `sys-aborted-${Date.now()}-${targetChat.messages.length}`,
          role: "system",
          text: "Turn aborted.",
          isRestoredMessage: false,
        });
        if (abortedMsg) this.deps.broadcastChatMessage(chatId, abortedMsg);
      }
    }
  }

  async respondToDialog(
    chatId: string,
    response: OmpDialogResponse,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!response || typeof response !== "object" || typeof response.id !== "string" || !response.id) {
      return { ok: false, error: "Invalid dialog response payload." };
    }
    // Permit dialog responses for both running and starting adapters as soon as stdin is writable,
    // so startup `session_start` extension dialogs can unblock protocol negotiation.
    const adapter =
      this.adaptersByChatId.get(chatId) ?? this.startingAdapterInstancesByChatId.get(chatId);
    if (!adapter || !adapter.isTransportWritable()) {
      return { ok: false, error: "OMP runtime is not active for this chat." };
    }
    try {
      await adapter.respondToDialog(response);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async readStateBounded(adapter: OmpRuntimeAdapter): Promise<OmpSessionSnapshot | null> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const snap = await Promise.race<OmpSessionSnapshot | null>([
        adapter.getState(),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 2_500); }),
      ]);
      return snap ? { ...snap, approvalMode: snap.approvalMode ?? "always-ask" } : null;
    } catch { return null; } finally { if (timer) clearTimeout(timer); }
  }

  private syncStateSnapshot(chatId: string, adapter: OmpRuntimeAdapter): void {
    void this.readStateBounded(adapter).then((state) => {
      if (state && this.adaptersByChatId.get(chatId) === adapter) {
        this.deps.sendOmpEvent(chatId, { type: "state", state });
      }
    });
  }

  async getSessionState(chatId: string): Promise<SessionStateResult> {
    if (!this.deps.store.chats.has(chatId)) return { ok: false, error: "Unknown chat thread." };
    const adapter = this.adaptersByChatId.get(chatId);
    if (!adapter || !adapter.isRunning()) {
      return { ok: true, running: false, approvalMode: "always-ask", state: null };
    }
    const state = await this.readStateBounded(adapter);
    return { ok: true, running: true, approvalMode: state?.approvalMode ?? "always-ask", state };
  }

  getAvailableCommands(chatId: string): Promise<OmpAvailableCommandsResult> {
    return this.commandCatalog.getAvailableCommands(
      this.deps.store.chats.get(chatId),
      this.getRunningAdapter(chatId),
    );
  }

  invalidateCommandCache(): void {
    this.commandCatalog.invalidateAll();
  }

  private async runQueueAction(
    chatId: string,
    exec: (adapter: OmpRuntimeAdapter) => Promise<{ removed?: boolean; promoted?: boolean } | void>,
  ): Promise<QueueActionResult> {
    const adapter = this.adaptersByChatId.get(chatId);
    if (!adapter || !adapter.isRunning()) return { ok: false, error: "OMP runtime is not active for this chat." };
    try {
      const res = await exec(adapter);
      this.syncStateSnapshot(chatId, adapter);
      return { ok: true, ...(res ?? {}) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async steerPrompt(chatId: string, text: string): Promise<QueueActionResult> {
    const trimmed = text.trim();
    return trimmed ? this.runQueueAction(chatId, (a) => a.steer(trimmed)) : { ok: false, error: "Steer text cannot be empty." };
  }

  async followUpPrompt(chatId: string, text: string): Promise<QueueActionResult> {
    const trimmed = text.trim();
    return trimmed ? this.runQueueAction(chatId, (a) => a.followUp(trimmed)) : { ok: false, error: "Follow-up text cannot be empty." };
  }

  async removeQueuedMessage(chatId: string, message: string, queue: "steering" | "followUp"): Promise<QueueActionResult> {
    return queue === "steering" || queue === "followUp"
      ? this.runQueueAction(chatId, (a) => a.removeQueuedMessage(message, queue))
      : { ok: false, error: "Invalid queue target." };
  }

  async promoteQueuedMessage(chatId: string, message: string): Promise<QueueActionResult> {
    return this.runQueueAction(chatId, (a) => a.promoteQueuedMessage(message));
  }

  async disposeChatSession(chatId: string): Promise<void> {
    const attempt = this.activePromptByChatId.get(chatId);
    if (attempt) {
      attempt.aborted = true;
      this.activePromptByChatId.delete(chatId);
    }
    const ready = this.adaptersByChatId.get(chatId);
    const starting = this.startingAdapterInstancesByChatId.get(chatId);
    const hadInflightStart = this.startingAdaptersByChatId.delete(chatId);
    if (ready) {
      this.deps.store.diagnostics.promptRequestCount += ready.getPromptRequestCount();
      this.adaptersByChatId.delete(chatId);
    }
    this.startingAdapterInstancesByChatId.delete(chatId);
    const targets = Array.from(new Set<OmpRuntimeAdapter>([...(ready ? [ready] : []), ...(starting ? [starting] : [])]));
    if (targets.length > 0) await Promise.allSettled(targets.map((adapter) => adapter.dispose()));
    if (attempt || starting || ready || hadInflightStart) {
      this.deps.sendOmpEvent(chatId, { type: "prompt_result", agentInvoked: false, status: "aborted", sessionSettled: true });
    }
  }

  async disposeAll(): Promise<void> {
    for (const attempt of this.activePromptByChatId.values()) attempt.aborted = true;
    this.activePromptByChatId.clear();
    const activeAdapters = Array.from(new Set<OmpRuntimeAdapter>([
      ...this.adaptersByChatId.values(), ...this.startingAdapterInstancesByChatId.values(),
    ]));
    this.adaptersByChatId.clear();
    this.startingAdapterInstancesByChatId.clear();
    this.startingAdaptersByChatId.clear();
    await Promise.allSettled([
      ...activeAdapters.map((adapter) => adapter.dispose()),
      this.commandCatalog.disposeAll(),
    ]);
  }
}
