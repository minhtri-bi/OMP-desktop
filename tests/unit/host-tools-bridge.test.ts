import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatWorkspaceBinding, HostOpenPreviewEvent, HostToolCallRequest } from "../../src/shared/contracts";
import {
  DESKTOP_HOST_TOOL_DEFINITIONS,
  executeDesktopHostToolCall,
  HostToolsController,
} from "../../src/main/host-tools-bridge";
import { OmpRuntimeAdapter } from "../../src/main/omp-adapter";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function removeDirWithRetry(targetDir: string): void {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
      return;
    } catch {
      const waitUntil = Date.now() + 80;
      while (Date.now() < waitUntil) {
        // brief backoff for Windows handle release
      }
    }
  }
  fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      removeDirWithRetry(dir);
    }
  }
});

describe("host-tools-bridge (ACC-15)", () => {
  it("fails closed when host tools are disabled and rejects unknown tools", () => {
    const disabled = executeDesktopHostToolCall({
      chatId: "chat-1",
      hostToolsEnabled: false,
      request: {
        id: "call-1",
        toolCallId: "tc-1",
        toolName: "desktop_list_open_tabs",
        arguments: {},
      },
      openTabs: [],
    });
    expect(disabled.isError).toBe(true);
    expect(disabled.result.content[0]?.text).toContain("HOST_TOOLS_DISABLED");

    const unknown = executeDesktopHostToolCall({
      chatId: "chat-1",
      hostToolsEnabled: true,
      request: {
        id: "call-2",
        toolCallId: "tc-2",
        toolName: "desktop_exec_shell",
        arguments: {},
      },
      openTabs: [],
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.result.content[0]?.text).toContain("UNKNOWN_HOST_TOOL");
  });

  it("enforces workspace containment on desktop_open_preview and returns per-chat tabs", () => {
    const root = makeTempDir("omp-host-tools-");
    const workspaceDir = path.join(root, "ws-a");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "src", "hello.ts"), "line1\nline2\nline3\n", "utf8");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "TOP_SECRET", "utf8");

    const escapeLink = path.join(workspaceDir, "escape-link");
    fs.symlinkSync(outsideDir, escapeLink, process.platform === "win32" ? "junction" : "dir");

    const binding: ChatWorkspaceBinding = {
      kind: "project",
      workspaceId: "ws-a",
      workspaceRoot: workspaceDir,
      workspaceDisplayName: "ws-a",
    };

    const openedEvents: HostOpenPreviewEvent[] = [];

    // 1. Traversal blocked
    const traversal = executeDesktopHostToolCall({
      chatId: "chat-a",
      hostToolsEnabled: true,
      owningBinding: binding,
      request: {
        id: "r1",
        toolCallId: "tc1",
        toolName: "desktop_open_preview",
        arguments: { target: "../outside/secret.txt" },
      },
      openTabs: [],
      onOpenPreview: (ev) => openedEvents.push(ev),
    });
    expect(traversal.isError).toBe(true);
    expect(traversal.result.details?.code).toBe("OUT_OF_WORKSPACE");

    // 2. UNC path blocked
    const unc = executeDesktopHostToolCall({
      chatId: "chat-a",
      hostToolsEnabled: true,
      owningBinding: binding,
      request: {
        id: "r2",
        toolCallId: "tc2",
        toolName: "desktop_open_preview",
        arguments: { target: "\\\\evil-server\\share\\secret.txt" },
      },
      openTabs: [],
      onOpenPreview: (ev) => openedEvents.push(ev),
    });
    expect(unc.isError).toBe(true);
    expect(unc.result.details?.code).toBe("UNSAFE_PATH_SYNTAX");

    // 3. Escaping symlink/junction blocked
    const symlink = executeDesktopHostToolCall({
      chatId: "chat-a",
      hostToolsEnabled: true,
      owningBinding: binding,
      request: {
        id: "r3",
        toolCallId: "tc3",
        toolName: "desktop_open_preview",
        arguments: { target: "escape-link/secret.txt" },
      },
      openTabs: [],
      onOpenPreview: (ev) => openedEvents.push(ev),
    });
    expect(symlink.isError).toBe(true);
    expect(symlink.result.details?.code).toBe("OUT_OF_WORKSPACE");
    expect(openedEvents).toHaveLength(0);

    // 4. Valid workspace file with anchor succeeds
    const valid = executeDesktopHostToolCall({
      chatId: "chat-a",
      hostToolsEnabled: true,
      owningBinding: binding,
      request: {
        id: "r4",
        toolCallId: "tc4",
        toolName: "desktop_open_preview",
        arguments: { target: "src/hello.ts", startLine: 2, endLine: 3 },
      },
      openTabs: [],
      onOpenPreview: (ev) => openedEvents.push(ev),
    });
    expect(valid.isError).toBe(false);
    expect(openedEvents).toHaveLength(1);
    expect(openedEvents[0]?.descriptor.displayPath).toBe("src/hello.ts");
    expect(openedEvents[0]?.descriptor.anchor).toEqual({ startLine: 2, endLine: 3 });

    // 5. Per-chat tab isolation via HostToolsController
    const controller = new HostToolsController(() => {});
    controller.syncOpenTabs("chat-a", [
      { tabKey: "chat-a::src/hello.ts", kind: "source", title: "hello.ts", displayPath: "src/hello.ts", active: true },
    ]);
    controller.syncOpenTabs("chat-b", [
      { tabKey: "chat-b::notes.md", kind: "source", title: "notes.md", displayPath: "notes.md", active: true },
    ]);
    const listA = executeDesktopHostToolCall({
      chatId: "chat-a",
      hostToolsEnabled: true,
      owningBinding: binding,
      request: { id: "r5", toolCallId: "tc5", toolName: "desktop_list_open_tabs", arguments: {} },
      openTabs: controller.getOpenTabs("chat-a"),
    });
    expect(listA.isError).toBe(false);
    expect(listA.result.content[0]?.text).toContain("src/hello.ts");
    expect(listA.result.content[0]?.text).not.toContain("notes.md");
  });

  it("round-trips set_host_tools and host_tool_call -> host_tool_result through OmpRuntimeAdapter", async () => {
    const tmp = makeTempDir("omp-host-rpc-");
    const ws = path.join(tmp, "ws");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "README.md"), "# Hello\n", "utf8");

    const mockOmp = path.join(tmp, "mock-omp-host-tools.cjs");
    fs.writeFileSync(
      mockOmp,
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
let registered = [];
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "negotiate_protocol") {
    send({ id: msg.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
  } else if (msg.type === "set_host_tools") {
    registered = (msg.tools || []).map((t) => t.name);
    send({ id: msg.id, type: "response", command: "set_host_tools", success: true, data: { toolNames: registered } });
  } else if (msg.type === "prompt") {
    send({ id: msg.id, type: "response", command: "prompt", success: true });
    send({
      type: "host_tool_call",
      id: "htc-1",
      toolCallId: "tc-1",
      toolName: "desktop_open_preview",
      arguments: { target: "README.md" },
    });
  } else if (msg.type === "host_tool_result" && msg.id === "htc-1") {
    const text = msg.result && msg.result.content && msg.result.content[0] ? msg.result.content[0].text : "";
    send({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "HOST_TOOL_ACK:" + String(msg.isError) + ":" + text }] },
    });
    send({ type: "prompt_result", agentInvoked: true, status: "completed", sessionSettled: true });
  }
});
rl.on("close", () => process.exit(0));
`,
      "utf8",
    );

    const adapter = new OmpRuntimeAdapter({ requireJobObject: false });
    const receivedCalls: HostToolCallRequest[] = [];
    const replies: string[] = [];

    try {
      adapter.onEvent((ev) => {
        if (ev.type === "host_tool_call") {
          receivedCalls.push(ev.request);
          const frame = executeDesktopHostToolCall({
            chatId: "chat-rpc",
            hostToolsEnabled: true,
            owningBinding: {
              kind: "project",
              workspaceId: "ws-rpc",
              workspaceRoot: ws,
              workspaceDisplayName: "ws",
            },
            request: ev.request,
            openTabs: [],
          });
          void adapter.respondToHostTool(frame);
        } else if (ev.type === "message_end") {
          const msg = ev.message as { content?: Array<{ text?: string }> };
          replies.push(msg.content?.[0]?.text ?? "");
        }
      });

      await adapter.start({
        ompExecutablePath: process.execPath,
        ompArgsPrefix: [mockOmp],
        scope: { kind: "project", workspaceId: "ws-rpc", canonicalWorkspaceRoot: ws },
        approvalMode: "always-ask",
        requireProtocolV2: true,
        shutdownTimeoutMs: 2_000,
      });

      const names = await adapter.setHostTools(DESKTOP_HOST_TOOL_DEFINITIONS);
      expect(names).toEqual(["desktop_open_preview", "desktop_list_open_tabs"]);

      const done = new Promise<void>((resolve) => {
        adapter.onEvent((ev) => {
          if (ev.type === "prompt_result") resolve();
        });
      });
      await adapter.sendPrompt("open readme");
      await done;

      expect(receivedCalls).toHaveLength(1);
      expect(receivedCalls[0]?.toolName).toBe("desktop_open_preview");
      expect(replies[0]).toContain("HOST_TOOL_ACK:false:Opened source preview for README.md");
    } finally {
      await adapter.dispose();
    }
  });
});
