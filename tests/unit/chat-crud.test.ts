import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MainAppStore } from "../../src/main/app-store";
import { handleDeleteChat, handleRemoveWorkspace } from "../../src/main/ipc/chat-crud-ipc";
import type { OmpRuntimeAdapter } from "../../src/main/omp-adapter";
import { OmpSessionRegistry } from "../../src/main/session-registry";
import { DesktopStateStore } from "../../src/main/state-store";
import { TerminalSessionManager } from "../../src/main/terminal-manager";
import type { OmpAdapterEvent, TerminalExitEvent } from "../../src/shared/contracts";

const tempDirs: string[] = [];
const activeManagers: TerminalSessionManager[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function removeDirWithRetry(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    if (!fs.existsSync(dir)) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt === 24 || (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY")) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeManagers.length > 0) {
    activeManagers.pop()?.disposeAll();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await removeDirWithRetry(dir);
    }
  }
});

describe("MainAppStore chat and workspace CRUD", () => {
  it("creates standalone chats with unique IDs, case-insensitive deduplicated titles, and persists state", () => {
    const base = createTempDir("omp-crud-standalone-");
    const userData = path.join(base, "user-data");
    const store = new MainAppStore();
    store.initStore(userData);
    store.initializeFixtureOrDefaultState(path.join(base, "no-fixtures"));

    // Starts with default "Standalone Chat"
    expect(store.chats.size).toBe(1);
    expect(store.activeChatId).toBe("chat-standalone-default");

    const second = store.createStandaloneChat();
    expect(second.chatId).toMatch(/^chat-standalone-\d+$/);
    expect(second.title).toBe("Direct Chat 2");
    expect(second.owningBinding).toEqual({
      kind: "standalone",
      chatId: second.chatId,
      attachedCanonicalPaths: [],
    });
    expect(store.activeChatId).toBe(second.chatId);

    // Force a case-variant collision on "Direct Chat 3" to prove case-insensitive deduplication
    second.title = "direct chat 3";
    const third = store.createStandaloneChat();
    expect(third.chatId).not.toBe(second.chatId);
    expect(third.title).toBe("Direct Chat 4");
    expect(store.activeChatId).toBe(third.chatId);

    // Persisted cleanly on disk
    const persisted = new DesktopStateStore(userData).load();
    expect(persisted).not.toBeNull();
    expect(persisted!.activeChatId).toBe(third.chatId);
    expect(persisted!.chats.map((c) => c.chatId)).toContain(second.chatId);
    expect(persisted!.chats.map((c) => c.chatId)).toContain(third.chatId);

    // When zero standalone chats remain (only a project chat exists), creating one titles it "Standalone Chat"
    const wsDir = path.join(base, "proj-only");
    fs.mkdirSync(wsDir, { recursive: true });
    const ws = store.addWorkspace(wsDir);
    const projChat = store.getOrCreateProjectChat(ws);
    store.activeWorkspaceId = ws.workspaceId;
    store.activeChatId = projChat.chatId;
    for (const chat of Array.from(store.chats.values())) {
      if (chat.owningBinding.kind === "standalone") {
        store.chats.delete(chat.chatId);
      }
    }

    const recreated = store.createStandaloneChat();
    expect(recreated.title).toBe("Standalone Chat");
    expect(recreated.chatId).toMatch(/^chat-standalone-\d+$/);
    expect(recreated.chatId).not.toBe(second.chatId);
    expect(recreated.chatId).not.toBe(third.chatId);
  });

  it("deletes direct and project chats, prefers sibling project chat, rejects unknown IDs, and never leaves 0 chats", () => {
    const base = createTempDir("omp-crud-delete-chat-");
    const userData = path.join(base, "user-data");
    const wsADir = path.join(base, "workspace-alpha");
    const wsBDir = path.join(base, "workspace-beta");
    fs.mkdirSync(wsADir, { recursive: true });
    fs.mkdirSync(wsBDir, { recursive: true });

    const store = new MainAppStore();
    store.initStore(userData);
    store.initializeFixtureOrDefaultState(path.join(base, "no-fixtures"));

    const wsA = store.addWorkspace(wsADir);
    const wsB = store.addWorkspace(wsBDir);
    const chatA1 = store.getOrCreateProjectChat(wsA, true);
    const chatA2 = store.getOrCreateProjectChat(wsA, true);
    const chatB1 = store.getOrCreateProjectChat(wsB, true);
    const direct2 = store.createStandaloneChat();

    // Unknown chatId returns ok: false without mutating chats
    const unknownRes = store.deleteChat("chat-does-not-exist");
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.deletedChatId).toBe("chat-does-not-exist");
    expect(unknownRes.error).toBeTruthy();
    expect(unknownRes.chats.length).toBe(store.chats.size);

    // Deleting active direct chat selects the first remaining chat
    expect(store.activeChatId).toBe(direct2.chatId);
    const delDirect = store.deleteChat(direct2.chatId);
    expect(delDirect.ok).toBe(true);
    expect(delDirect.deletedChatId).toBe(direct2.chatId);
    expect(delDirect.chats.some((c) => c.chatId === direct2.chatId)).toBe(false);
    expect(delDirect.activeChatId).toBe("chat-standalone-default");

    // Deleting active child project chat prefers sibling in the SAME workspace over unrelated chats
    store.activeWorkspaceId = wsA.workspaceId;
    store.activeChatId = chatA1.chatId;
    const delA1 = store.deleteChat(chatA1.chatId);
    expect(delA1.ok).toBe(true);
    expect(delA1.activeChatId).toBe(chatA2.chatId);
    expect(delA1.activeWorkspaceId).toBe(wsA.workspaceId);

    // Deleting inactive chat preserves activeChatId
    const delB1 = store.deleteChat(chatB1.chatId);
    expect(delB1.ok).toBe(true);
    expect(delB1.activeChatId).toBe(chatA2.chatId);

    // Delete remaining chats until deleting the VERY LAST chat auto-provisions fallback "Standalone Chat"
    expect(store.deleteChat(chatA2.chatId).ok).toBe(true);
    expect(store.chats.size).toBe(1);
    expect(store.activeChatId).toBe("chat-standalone-default");

    const delLast = store.deleteChat("chat-standalone-default");
    expect(delLast.ok).toBe(true);
    expect(delLast.deletedChatId).toBe("chat-standalone-default");
    expect(delLast.chats).toHaveLength(1);
    expect(delLast.chats[0]!.chatId).toBe("chat-standalone-default");
    expect(delLast.chats[0]!.title).toBe("Standalone Chat");
    expect(delLast.activeChatId).toBe("chat-standalone-default");

    // Verify persistence reflects fallback state
    const reloaded = new DesktopStateStore(userData).load();
    expect(reloaded).not.toBeNull();
    expect(reloaded!.chats).toHaveLength(1);
    expect(reloaded!.chats[0]!.chatId).toBe("chat-standalone-default");
  });

  it("safely unregisters a workspace and its child chats while leaving disk files 100% untouched", () => {
    const base = createTempDir("omp-crud-remove-ws-");
    const userData = path.join(base, "user-data");
    const wsADir = path.join(base, "keep-disk-alpha");
    const wsBDir = path.join(base, "keep-disk-beta");
    const nestedDir = path.join(wsADir, "src");
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(wsBDir, { recursive: true });

    const readmePath = path.join(wsADir, "README.md");
    const codePath = path.join(nestedDir, "index.ts");
    fs.writeFileSync(readmePath, "# Critical User Project\n", "utf8");
    fs.writeFileSync(codePath, "export const value = 42;\n", "utf8");

    const store = new MainAppStore();
    store.initStore(userData);
    store.initializeFixtureOrDefaultState(path.join(base, "no-fixtures"));

    const wsA = store.addWorkspace(wsADir);
    const wsB = store.addWorkspace(wsBDir);
    const chatA1 = store.getOrCreateProjectChat(wsA, true);
    const chatA2 = store.getOrCreateProjectChat(wsA, true);
    const chatB1 = store.getOrCreateProjectChat(wsB, true);
    store.activeWorkspaceId = wsA.workspaceId;
    store.activeChatId = chatA1.chatId;

    const unknownWs = store.removeWorkspace("ws-missing");
    expect(unknownWs.ok).toBe(false);
    expect(unknownWs.removedChatIds).toEqual([]);

    const res = store.removeWorkspace(wsA.workspaceId);
    expect(res.ok).toBe(true);
    expect(res.removedWorkspaceId).toBe(wsA.workspaceId);
    expect(res.removedChatIds.sort()).toEqual([chatA1.chatId, chatA2.chatId].sort());
    expect(res.workspaces.map((w) => w.workspaceId)).toEqual([wsB.workspaceId]);
    expect(res.chats.map((c) => c.chatId)).toEqual(["chat-standalone-default", chatB1.chatId]);
    expect(res.activeWorkspaceId).toBe(wsB.workspaceId);
    expect(res.activeChatId).toBe("chat-standalone-default");

    // CRITICAL SAFETY: Real directory and all files on disk are 100% untouched!
    expect(fs.existsSync(wsADir)).toBe(true);
    expect(fs.existsSync(nestedDir)).toBe(true);
    expect(fs.readFileSync(readmePath, "utf8")).toBe("# Critical User Project\n");
    expect(fs.readFileSync(codePath, "utf8")).toBe("export const value = 42;\n");

    // Verify persisted state reflects removal cleanly
    const reloaded = new DesktopStateStore(userData).load();
    expect(reloaded).not.toBeNull();
    expect(reloaded!.workspaces.map((w) => w.workspaceId)).toEqual([wsB.workspaceId]);
    expect(reloaded!.chats.map((c) => c.chatId)).toEqual(["chat-standalone-default", chatB1.chatId]);

    // Removing the last workspace when ONLY its project chat exists auto-provisions fallback Standalone Chat
    store.deleteChat("chat-standalone-default");
    store.activeWorkspaceId = wsB.workspaceId;
    store.activeChatId = chatB1.chatId;
    const resLast = store.removeWorkspace(wsB.workspaceId);
    expect(resLast.ok).toBe(true);
    expect(resLast.workspaces).toEqual([]);
    expect(resLast.activeWorkspaceId).toBeNull();
    expect(resLast.chats).toHaveLength(1);
    expect(resLast.chats[0]!.chatId).toBe("chat-standalone-default");
    expect(resLast.activeChatId).toBe("chat-standalone-default");
    expect(fs.existsSync(wsBDir)).toBe(true);
  });
});

describe("Session, terminal, and IPC cleanup orchestration", () => {
  it("disposes only terminals belonging to the removed workspace", () => {
    const base = createTempDir("omp-crud-term-cleanup-");
    const wsADir = path.join(base, "ws-a");
    const wsBDir = path.join(base, "ws-b");
    fs.mkdirSync(wsADir, { recursive: true });
    fs.mkdirSync(wsBDir, { recursive: true });

    const store = new MainAppStore();
    const wsA = store.addWorkspace(wsADir);
    const wsB = store.addWorkspace(wsBDir);

    const exits: TerminalExitEvent[] = [];
    const manager = new TerminalSessionManager({
      store,
      onOutput: () => {},
      onExit: (ev) => exits.push(ev),
      shellOverride: {
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        label: "node-stub",
      },
    });
    activeManagers.push(manager);

    const tA1 = manager.createSession(wsA.workspaceId);
    const tA2 = manager.createSession(wsA.workspaceId);
    const tB1 = manager.createSession(wsB.workspaceId);
    expect(tA1.ok && tA2.ok && tB1.ok).toBe(true);
    if (!tA1.ok || !tA2.ok || !tB1.ok) return;

    expect(manager.getActiveSessionCount()).toBe(3);

    manager.disposeWorkspaceSessions(wsA.workspaceId);
    expect(manager.getActiveSessionCount()).toBe(1);
    expect(manager.getActiveSessionPid(tA1.sessionId)).toBeNull();
    expect(manager.getActiveSessionPid(tA2.sessionId)).toBeNull();
    expect(manager.getActiveSessionPid(tB1.sessionId)).toBeGreaterThan(0);
    expect(exits.map((e) => e.sessionId).sort()).toEqual([tA1.sessionId, tA2.sessionId].sort());
  });

  it("disposes active/starting chat sessions, clears pending prompts, and emits aborted prompt_result", async () => {
    const store = new MainAppStore();
    const events: Array<{ chatId: string; event: OmpAdapterEvent }> = [];
    const registry = new OmpSessionRegistry({
      store,
      getUserDataPath: () => os.tmpdir(),
      sendOmpEvent: (chatId, event) => events.push({ chatId, event }),
      broadcastChatMessage: () => {},
    });

    const readyDispose = vi.fn().mockResolvedValue(undefined);
    const startingDispose = vi.fn().mockResolvedValue(undefined);
    const fakeReady = {
      isRunning: () => true,
      getPromptRequestCount: () => 3,
      dispose: readyDispose,
    } as unknown as OmpRuntimeAdapter;
    const fakeStarting = {
      isRunning: () => false,
      getPromptRequestCount: () => 0,
      dispose: startingDispose,
    } as unknown as OmpRuntimeAdapter;

    // Seed internal maps to test full disposal path deterministically without spawning OMP
    const internals = registry as unknown as {
      adaptersByChatId: Map<string, OmpRuntimeAdapter>;
      startingAdapterInstancesByChatId: Map<string, OmpRuntimeAdapter>;
      startingAdaptersByChatId: Map<string, Promise<OmpRuntimeAdapter>>;
      activePromptByChatId: Map<string, { token: number; aborted: boolean; dispatched: boolean }>;
    };
    const attempt = { token: 1, aborted: false, dispatched: true };
    internals.adaptersByChatId.set("chat-1", fakeReady);
    internals.startingAdapterInstancesByChatId.set("chat-1", fakeStarting);
    internals.startingAdaptersByChatId.set("chat-1", Promise.resolve(fakeStarting));
    internals.activePromptByChatId.set("chat-1", attempt);

    await registry.disposeChatSession("chat-1");

    expect(attempt.aborted).toBe(true);
    expect(readyDispose).toHaveBeenCalledTimes(1);
    expect(startingDispose).toHaveBeenCalledTimes(1);
    expect(internals.adaptersByChatId.has("chat-1")).toBe(false);
    expect(internals.startingAdapterInstancesByChatId.has("chat-1")).toBe(false);
    expect(internals.startingAdaptersByChatId.has("chat-1")).toBe(false);
    expect(internals.activePromptByChatId.has("chat-1")).toBe(false);
    expect(store.diagnostics.promptRequestCount).toBe(3);
    expect(events).toEqual([
      {
        chatId: "chat-1",
        event: {
          type: "prompt_result",
          agentInvoked: false,
          status: "aborted",
          sessionSettled: true,
        },
      },
    ]);

    // Disposing an unknown chatId is a clean no-op
    await registry.disposeChatSession("chat-nonexistent");
    expect(events).toHaveLength(1);
  });

  it("validates IPC arguments and runs cleanup hooks in exact order for delete-chat and remove-workspace", async () => {
    const base = createTempDir("omp-crud-ipc-");
    const wsDir = path.join(base, "proj");
    fs.mkdirSync(wsDir, { recursive: true });
    const markerFile = path.join(wsDir, "keep.txt");
    fs.writeFileSync(markerFile, "safe", "utf8");

    const store = new MainAppStore();
    store.initStore(path.join(base, "user-data"));
    store.initializeFixtureOrDefaultState(path.join(base, "no-fixtures"));
    const ws = store.addWorkspace(wsDir);
    const c1 = store.getOrCreateProjectChat(ws, true);
    const c2 = store.getOrCreateProjectChat(ws, true);

    const callOrder: string[] = [];
    const deps = {
      store,
      sessionRegistry: {
        disposeChatSession: vi.fn(async (id: string) => {
          callOrder.push(`dispose-chat:${id}`);
        }),
      },
      workspaceWatcher: {
        unwatchWorkspace: vi.fn((id: string) => {
          callOrder.push(`unwatch:${id}`);
        }),
      },
      terminalManager: {
        disposeWorkspaceSessions: vi.fn((id: string) => {
          callOrder.push(`dispose-term:${id}`);
        }),
      },
    };

    // Invalid empty inputs fail closed without invoking cleanup
    const badChat = await handleDeleteChat(deps, "   ");
    expect(badChat.ok).toBe(false);
    const badWs = await handleRemoveWorkspace(deps, "");
    expect(badWs.ok).toBe(false);
    const missingWs = await handleRemoveWorkspace(deps, "ws-not-found");
    expect(missingWs.ok).toBe(false);
    expect(callOrder).toEqual([]);

    // Valid delete-chat disposes session then removes from store
    const delChatRes = await handleDeleteChat(deps, c1.chatId);
    expect(delChatRes.ok).toBe(true);
    expect(callOrder).toEqual([`dispose-chat:${c1.chatId}`]);

    // Valid remove-workspace unwatches, disposes terminals, removes workspace/chats, disposes child sessions
    callOrder.length = 0;
    const remWsRes = await handleRemoveWorkspace(deps, ws.workspaceId);
    expect(remWsRes.ok).toBe(true);
    expect(remWsRes.removedChatIds).toEqual([c2.chatId]);
    expect(callOrder).toEqual([
      `unwatch:${ws.workspaceId}`,
      `dispose-term:${ws.workspaceId}`,
      `dispose-chat:${c2.chatId}`,
    ]);
    expect(fs.readFileSync(markerFile, "utf8")).toBe("safe");
  });
});
