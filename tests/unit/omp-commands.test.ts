import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MainAppStore } from "../../src/main/app-store";
import { OmpRuntimeAdapter } from "../../src/main/omp-adapter";
import {
  BUILTIN_FALLBACK_COMMANDS,
  OmpCommandCatalog,
  normalizeAvailableCommands,
} from "../../src/main/omp-commands";
import { OmpSessionRegistry } from "../../src/main/session-registry";
import type { ChatThread, OmpAdapterEvent, OmpSlashCommand } from "../../src/shared/contracts";

function writeMockScript(dir: string, name: string, body: string): string {
  const full = path.join(dir, `${name}.cjs`);
  fs.writeFileSync(full, body, "utf8");
  return full;
}

async function removeDirWithRetry(targetDir: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
      if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY") throw err;
      await new Promise((r) => setTimeout(r, 60));
    }
  }
  fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

describe("normalizeAvailableCommands", () => {
  it("classifies real OMP/LGBT command, skill, extension, prompt, mcp, and tool shapes accurately", () => {
    const raw: unknown[] = [
      {
        name: "security",
        description: "Plan, run, inspect, import, and compare OMP-native security scans",
        input: { hint: "<plan|scan|status>" },
        subcommands: [{ name: "plan", description: "Create plan" }],
        source: "builtin",
      },
      {
        name: "session",
        description: "Show or configure the current session",
        input: { hint: "[info|delete|pin [account]]" },
        source: "builtin",
      },
      {
        name: "mcp",
        description: "Manage MCP servers",
        input: { hint: "<subcommand>" },
        source: "builtin",
      },
      {
        name: "tools",
        description: "List available tools",
        source: "builtin",
      },
      {
        name: "skill:6-4-1/verification-before-completion",
        description: "Evidence before assertions.\nRun verification commands first.\n",
        input: { hint: "arguments" },
        source: "skill",
      },
      {
        name: "quota",
        description: "Quota: /quota [credits|demo|fetch]",
        input: { hint: "arguments" },
        source: "extension",
      },
      {
        name: "skill-audit",
        description: "Inspect or scan offline without a model turn",
        input: { hint: "arguments" },
        source: "extension",
      },
      {
        name: "workbench",
        description: "Open Workbench views",
      },
      {
        name: "lgbt",
        description: "Inspect status, policy, or compatibility",
      },
      {
        name: "review",
        description: "Launch interactive code review",
        input: { hint: "arguments" },
        source: "custom",
      },
      {
        name: "init",
        description: "Generate AGENTS.md for current codebase",
        source: "file",
      },
      {
        name: "mcp__github__search_code",
        description: "Search repositories on GitHub via MCP",
        source: "mcp",
        argsHint: "<query>",
      },
      {
        name: "mcp:filesystem:read",
        description: "Read via MCP filesystem server",
      },
      {
        name: "desktop_open_preview",
        description: "Open a workspace file inside the side preview pane",
        source: "host-tool",
        argsHint: "<path>",
      },
      {
        name: "tool:grep_code",
        description: "Search code with ripgrep",
      },
    ];

    const normalized = normalizeAvailableCommands(raw);
    const byName = new Map(normalized.map((c) => [c.name, c]));

    // Desktop /clear injected because OMP builtins did not include it; /session preserved from runtime
    expect(byName.get("clear")).toMatchObject({ name: "clear", kind: "command", source: "desktop" });
    expect(normalized.filter((c) => c.name === "session")).toHaveLength(1);
    expect(byName.get("session")).toMatchObject({
      name: "session",
      kind: "command",
      source: "builtin",
      argsHint: "[info|delete|pin [account]]",
    });

    expect(byName.get("security")).toMatchObject({
      kind: "command",
      source: "builtin",
      argsHint: "<plan|scan|status>",
    });
    // Builtin `/mcp` and `/tools` remain commands (not misclassified as mcp/tool instances)
    expect(byName.get("mcp")?.kind).toBe("command");
    expect(byName.get("tools")?.kind).toBe("command");

    expect(byName.get("skill:6-4-1/verification-before-completion")).toEqual({
      name: "skill:6-4-1/verification-before-completion",
      description: "Evidence before assertions. Run verification commands first.",
      kind: "skill",
      source: "skill",
      argsHint: "arguments",
    });

    // Extension `skill-audit` stays extension (not misclassified as skill), and known LGBT names without `source` map to extension
    expect(byName.get("quota")?.kind).toBe("extension");
    expect(byName.get("skill-audit")?.kind).toBe("extension");
    expect(byName.get("workbench")?.kind).toBe("extension");
    expect(byName.get("lgbt")?.kind).toBe("extension");

    // Custom / file prompt templates classify as prompt
    expect(byName.get("review")?.kind).toBe("prompt");
    expect(byName.get("init")?.kind).toBe("prompt");

    // MCP & tools classify accurately
    expect(byName.get("mcp__github__search_code")).toMatchObject({
      kind: "mcp",
      source: "mcp",
      argsHint: "<query>",
    });
    expect(byName.get("mcp:filesystem:read")?.kind).toBe("mcp");
    expect(byName.get("desktop_open_preview")).toMatchObject({
      kind: "tool",
      source: "host-tool",
      argsHint: "<path>",
    });
    expect(byName.get("tool:grep_code")?.kind).toBe("tool");

    // Normalization is idempotent when re-applied to already-normalized items
    expect(normalizeAvailableCommands(normalized)).toEqual(normalized);
  });

  it("strips leading slashes, skips invalid items, deduplicates case-insensitively keeping richer descriptions, and ensures fallback built-ins", () => {
    const raw: unknown[] = [
      null,
      undefined,
      42,
      {},
      { name: "" },
      { name: "   ///   " },
      { name: "bad name with spaces", description: "invalid" },
      { name: "/model", description: "Short", source: "builtin" },
      { name: "///MODEL", description: "Show current model selection with detailed provider info", argsHint: "[provider/id]" },
      "/skill:tdd",
      { name: "skill:tdd", description: "Test-driven development workflow", source: "skill" },
    ];

    const normalized = normalizeAvailableCommands(raw);
    const byLower = new Map(normalized.map((c) => [c.name.toLowerCase(), c]));

    expect(byLower.has("bad name with spaces")).toBe(false);
    expect(byLower.get("model")).toEqual({
      name: "MODEL",
      description: "Show current model selection with detailed provider info",
      kind: "command",
      source: "builtin",
      argsHint: "[provider/id]",
    });
    expect(byLower.get("skill:tdd")).toEqual({
      name: "skill:tdd",
      description: "Test-driven development workflow",
      kind: "skill",
      source: "skill",
    });

    // Empty input still includes desktop built-ins /clear and /session
    const emptyRes = normalizeAvailableCommands([]);
    expect(emptyRes.map((c) => c.name)).toEqual(["clear", "session"]);
    expect(BUILTIN_FALLBACK_COMMANDS.some((c) => c.name === "clear")).toBe(true);
    expect(BUILTIN_FALLBACK_COMMANDS.some((c) => c.name === "session")).toBe(true);
  });
});

describe("OmpRuntimeAdapter.getAvailableCommands and available_commands_update", () => {
  it("fetches commands via get_available_commands RPC and emits available_commands_update events", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cmds-adapter-"));
    try {
      const script = writeMockScript(
        tmp,
        "mock-omp-commands",
        `
const readline = require("node:readline");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
send({
  type: "ready",
  version: "19.4.4",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true,
});
let callCount = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "negotiate_protocol") {
    send({ id: msg.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
    send({
      type: "available_commands_update",
      commands: [
        { name: "lgbt", description: "LGBT governance", source: "extension" },
        { name: "skill:audit", description: "Audit skill", source: "skill" },
      ],
    });
  } else if (msg.type === "get_available_commands") {
    callCount += 1;
    if (callCount === 1) {
      send({
        id: msg.id,
        type: "response",
        command: "get_available_commands",
        success: true,
        data: {
          commands: [
            { name: "model", description: "Show model", source: "builtin" },
            { name: "skill:tdd", description: "Run TDD", input: { hint: "arguments" }, source: "skill" },
            { name: "mcp__docs__search", description: "Search docs", source: "mcp" },
          ],
        },
      });
    } else {
      // Also verify top-level res.commands fallback shape
      send({
        id: msg.id,
        type: "response",
        command: "get_available_commands",
        success: true,
        commands: [{ name: "workbench", description: "Open workbench", source: "extension" }],
      });
    }
  }
});
rl.on("close", () => process.exit(0));
        `,
      );

      const adapter = new OmpRuntimeAdapter();
      const events: OmpAdapterEvent[] = [];
      adapter.onEvent((ev) => events.push(ev));

      try {
        await adapter.start({
          ompExecutablePath: process.execPath,
          ompArgsPrefix: [script],
          scope: { kind: "standalone", standaloneCwd: path.join(tmp, "standalone") },
          approvalMode: "always-ask",
          requireProtocolV2: true,
          shutdownTimeoutMs: 2_000,
        });

        const first = await adapter.getAvailableCommands();
        expect(first).toHaveLength(3);
        const normalizedFirst = normalizeAvailableCommands(first);
        expect(normalizedFirst.find((c) => c.name === "skill:tdd")).toMatchObject({
          kind: "skill",
          argsHint: "arguments",
        });
        expect(normalizedFirst.find((c) => c.name === "mcp__docs__search")?.kind).toBe("mcp");

        const second = await adapter.getAvailableCommands();
        expect(second).toEqual([{ name: "workbench", description: "Open workbench", source: "extension" }]);

        const pushEvents = events.filter((e) => e.type === "available_commands_update");
        expect(pushEvents.length).toBeGreaterThanOrEqual(1);
      } finally {
        await adapter.dispose();
      }
    } finally {
      await removeDirWithRetry(tmp);
    }
  });

  it("times out cleanly when get_available_commands receives no response", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cmds-timeout-"));
    try {
      const script = writeMockScript(
        tmp,
        "mock-omp-silent",
        `
const readline = require("node:readline");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
send({
  type: "ready",
  version: "19.4.4",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true,
});
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "negotiate_protocol") {
    send({ id: msg.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
  }
});
rl.on("close", () => process.exit(0));
        `,
      );

      const adapter = new OmpRuntimeAdapter();
      try {
        await adapter.start({
          ompExecutablePath: process.execPath,
          ompArgsPrefix: [script],
          scope: { kind: "standalone", standaloneCwd: path.join(tmp, "standalone") },
          approvalMode: "always-ask",
          requireProtocolV2: true,
          shutdownTimeoutMs: 2_000,
        });
        await expect(adapter.getAvailableCommands(120)).rejects.toThrow(/timed out/i);
      } finally {
        await adapter.dispose();
      }
    } finally {
      await removeDirWithRetry(tmp);
    }
  });
});

describe("OmpCommandCatalog & OmpSessionRegistry command discovery pipeline", () => {
  it("probes idle chats with --no-session, caches per workspace with TTL, coalesces concurrent probes, and falls back when OMP is missing", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cmds-catalog-"));
    try {
      const workspaceDir = path.join(tmp, "project-a");
      fs.mkdirSync(workspaceDir, { recursive: true });
      const spawnLog = path.join(tmp, "spawns.jsonl");

      const script = writeMockScript(
        tmp,
        "mock-omp-probe",
        `
const fs = require("node:fs");
const readline = require("node:readline");
fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
send({
  type: "ready",
  version: "19.4.4",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true,
});
// Verify startup dialogs are auto-cancelled during background probe without stalling
send({
  type: "extension_ui_request",
  id: "probe-confirm-1",
  method: "confirm",
  title: "Init",
  message: "Allow startup hook?",
});
let dialogSettled = false;
let queuedNeg = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "extension_ui_response" && msg.id === "probe-confirm-1") {
    dialogSettled = msg.cancelled === true;
    if (queuedNeg) {
      send({ id: queuedNeg.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
      queuedNeg = null;
    }
  } else if (msg.type === "negotiate_protocol") {
    if (dialogSettled) {
      send({ id: msg.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
    } else {
      queuedNeg = msg;
    }
  } else if (msg.type === "get_available_commands") {
    send({
      id: msg.id,
      type: "response",
      command: "get_available_commands",
      success: true,
      data: {
        commands: [
          { name: "quota", description: "Check quota", source: "extension" },
          { name: "skill:caveman", description: "Brief output", input: { hint: "arguments" }, source: "skill" },
          { name: "review", description: "Code review", source: "custom" },
        ],
      },
    });
  }
});
rl.on("close", () => process.exit(0));
        `,
      );

      let fakeNow = 1_000;
      const catalog = new OmpCommandCatalog({
        getUserDataPath: () => path.join(tmp, "user-data"),
        resolveLaunchSpec: async () => ({
          executablePath: process.execPath,
          argsPrefix: [script],
          runtimeKind: "lgbt",
          launcherPath: null,
        }),
        cacheTtlMs: 60_000,
        now: () => fakeNow,
      });

      const chatA1: ChatThread = {
        chatId: "chat-a-1",
        title: "Project A Chat 1",
        owningBinding: {
          kind: "project",
          workspaceId: "ws-a",
          workspaceRoot: workspaceDir,
          workspaceDisplayName: "project-a",
        },
        messages: [],
        composerDraft: "",
      };
      const chatA2: ChatThread = {
        ...chatA1,
        chatId: "chat-a-2",
        title: "Project A Chat 2",
      };

      try {
        // Concurrent idle calls coalesce into ONE --no-session probe
        const [r1, r2] = await Promise.all([
          catalog.getAvailableCommands(chatA1, null),
          catalog.getAvailableCommands(chatA2, null),
        ]);
        expect(r1.ok).toBe(true);
        expect(r1.source).toBe("rpc-live");
        expect(r2.source).toBe("rpc-live");
        expect(r1.commands.some((c) => c.name === "quota" && c.kind === "extension")).toBe(true);
        expect(r1.commands.some((c) => c.name === "skill:caveman" && c.kind === "skill")).toBe(true);
        expect(r1.commands.some((c) => c.name === "review" && c.kind === "prompt")).toBe(true);
        expect(r1.commands.some((c) => c.name === "clear" && c.kind === "command")).toBe(true);

        const spawnsAfterFirst = fs.readFileSync(spawnLog, "utf8").trim().split("\n");
        expect(spawnsAfterFirst).toHaveLength(1);
        expect(JSON.parse(spawnsAfterFirst[0]!)).toContain("--no-session");

        // Subsequent idle lookup within 60s TTL hits workspace cache without spawning
        fakeNow += 10_000;
        const cached = await catalog.getAvailableCommands(chatA2, null);
        expect(cached.ok).toBe(true);
        expect(cached.source).toBe("rpc-cached");
        expect(fs.readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(1);

        // After TTL expiry, probes fresh again
        fakeNow += 61_000;
        const refreshed = await catalog.getAvailableCommands(chatA1, null);
        expect(refreshed.ok).toBe(true);
        expect(refreshed.source).toBe("rpc-live");
        expect(fs.readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(2);

        // Unknown chat returns ok: false with fallback built-ins
        const unknown = await catalog.getAvailableCommands(undefined, null);
        expect(unknown.ok).toBe(false);
        expect(unknown.source).toBe("fallback");
        expect(unknown.commands.length).toBe(BUILTIN_FALLBACK_COMMANDS.length);
      } finally {
        await catalog.disposeAll();
      }

      // Missing binary gracefully returns fallback without spawning
      const missingCatalog = new OmpCommandCatalog({
        getUserDataPath: () => path.join(tmp, "user-data"),
        resolveLaunchSpec: async () => null,
      });
      const fallback = await missingCatalog.getAvailableCommands(chatA1, null);
      expect(fallback.ok).toBe(true);
      expect(fallback.source).toBe("fallback");
      expect(fallback.commands.map((c) => c.name)).toContain("clear");
      await missingCatalog.disposeAll();
    } finally {
      await removeDirWithRetry(tmp);
    }
  });

  it("wires live adapter warm-up, available_commands_update cache invalidation, and registry IPC retrieval", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cmds-registry-"));
    const prevOmpPath = process.env.OMP_DESKTOP_OMP_PATH;
    const prevArgsPrefix = process.env.OMP_DESKTOP_OMP_ARGS_PREFIX;
    const prevSimMissing = process.env.OMP_DESKTOP_SIMULATE_MISSING_OMP;
    try {
      const script = writeMockScript(
        tmp,
        "mock-omp-live-registry",
        `
const readline = require("node:readline");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let phase = 1;
send({
  type: "ready",
  version: "19.4.4",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true,
});
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "set_ask_dialog") {
    send({ id: msg.id, type: "response", command: "set_ask_dialog", success: true, data: { enabled: true } });
  } else if (msg.type === "negotiate_protocol") {
    send({ id: msg.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
  } else if (msg.type === "get_state") {
    send({
      id: msg.id,
      type: "response",
      command: "get_state",
      success: true,
      data: {
        sessionId: "sess-cmd-1",
        isStreaming: false,
        isCompacting: false,
        isSettled: true,
        messageCount: 0,
        queuedMessageCount: 0,
        hasPendingAsyncWork: false,
      },
    });
  } else if (msg.type === "get_available_commands") {
    send({
      id: msg.id,
      type: "response",
      command: "get_available_commands",
      success: true,
      data: {
        commands: phase === 1
          ? [{ name: "workbench", description: "Open workbench", source: "extension" }]
          : [
              { name: "workbench", description: "Open workbench", source: "extension" },
              { name: "mcp__git__status", description: "Git status via MCP", source: "mcp" },
            ],
      },
    });
  } else if (msg.type === "prompt") {
    send({ id: msg.id, type: "response", command: "prompt", success: true });
    if (msg.message === "reload-cmds") {
      phase = 2;
      send({
        type: "available_commands_update",
        commands: [
          { name: "workbench", description: "Open workbench", source: "extension" },
          { name: "mcp__git__status", description: "Git status via MCP", source: "mcp" },
          { name: "skill:new-skill", description: "Dynamically loaded skill", source: "skill" },
        ],
      });
    }
    send({ type: "prompt_result", id: msg.id, agentInvoked: true, status: "completed", sessionSettled: true });
  }
});
rl.on("close", () => process.exit(0));
        `,
      );

      process.env.OMP_DESKTOP_OMP_PATH = process.execPath;
      process.env.OMP_DESKTOP_OMP_ARGS_PREFIX = JSON.stringify([script]);
      delete process.env.OMP_DESKTOP_SIMULATE_MISSING_OMP;

      const store = new MainAppStore();
      store.initStore(path.join(tmp, "user-data"));
      store.chats.set("chat-1", {
        chatId: "chat-1",
        title: "Live Chat",
        owningBinding: { kind: "standalone", chatId: "chat-1", attachedCanonicalPaths: [] },
        messages: [],
        composerDraft: "",
      });
      store.chats.set("chat-2", {
        chatId: "chat-2",
        title: "Second Idle Standalone Chat",
        owningBinding: { kind: "standalone", chatId: "chat-2", attachedCanonicalPaths: [] },
        messages: [],
        composerDraft: "",
      });

      const forwarded: OmpAdapterEvent[] = [];
      const registry = new OmpSessionRegistry({
        store,
        getUserDataPath: () => path.join(tmp, "user-data"),
        sendOmpEvent: (_chatId, ev) => forwarded.push(ev),
        broadcastChatMessage: () => undefined,
      });

      try {
        const promptRes = await registry.sendPrompt("chat-1", "hello");
        expect(promptRes).toEqual({ ok: true, agentInvoked: true });

        // Wait briefly for non-blocking post-ready getAvailableCommands() warm-up
        await new Promise((r) => setTimeout(r, 150));
        const warmEvents = forwarded.filter((e) => e.type === "available_commands_update");
        expect(warmEvents.length).toBeGreaterThanOrEqual(1);
        const firstWarmCmds = (warmEvents[0] as Extract<OmpAdapterEvent, { type: "available_commands_update" }>)
          .commands as OmpSlashCommand[];
        expect(firstWarmCmds.some((c) => c.name === "workbench" && c.kind === "extension")).toBe(true);
        expect(firstWarmCmds.some((c) => c.name === "clear" && c.kind === "command")).toBe(true);

        // Live adapter push update immediately invalidates/updates cache for the shared standalone scope
        await registry.sendPrompt("chat-1", "reload-cmds");
        await new Promise((r) => setTimeout(r, 100));

        // Idle chat-2 sharing the same scope immediately sees the updated pushed commands from cache!
        const fromCache = await registry.getAvailableCommands("chat-2");
        expect(fromCache.ok).toBe(true);
        expect(fromCache.source).toBe("rpc-cached");
        expect(fromCache.commands.some((c) => c.name === "skill:new-skill" && c.kind === "skill")).toBe(true);
        expect(fromCache.commands.some((c) => c.name === "mcp__git__status" && c.kind === "mcp")).toBe(true);

        // Live chat-1 fetches live from its active adapter
        const fromLive = await registry.getAvailableCommands("chat-1");
        expect(fromLive.ok).toBe(true);
        expect(fromLive.source).toBe("rpc-live");
        expect(fromLive.commands.some((c) => c.name === "mcp__git__status" && c.kind === "mcp")).toBe(true);

        // Simulate missing OMP without env override -> graceful fallback
        delete process.env.OMP_DESKTOP_OMP_PATH;
        delete process.env.OMP_DESKTOP_OMP_ARGS_PREFIX;
        process.env.OMP_DESKTOP_SIMULATE_MISSING_OMP = "1";
        registry.invalidateCommandCache();
        const fallbackRes = await registry.getAvailableCommands("chat-2");
        expect(fallbackRes.ok).toBe(true);
        expect(fallbackRes.source).toBe("fallback");
        expect(fallbackRes.commands.some((c) => c.name === "clear")).toBe(true);
      } finally {
        await registry.disposeAll();
      }
    } finally {
      if (prevOmpPath === undefined) delete process.env.OMP_DESKTOP_OMP_PATH;
      else process.env.OMP_DESKTOP_OMP_PATH = prevOmpPath;
      if (prevArgsPrefix === undefined) delete process.env.OMP_DESKTOP_OMP_ARGS_PREFIX;
      else process.env.OMP_DESKTOP_OMP_ARGS_PREFIX = prevArgsPrefix;
      if (prevSimMissing === undefined) delete process.env.OMP_DESKTOP_SIMULATE_MISSING_OMP;
      else process.env.OMP_DESKTOP_SIMULATE_MISSING_OMP = prevSimMissing;
      await removeDirWithRetry(tmp);
    }
  });
});
