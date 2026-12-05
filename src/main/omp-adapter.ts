import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  HostToolDefinition,
  HostToolResultFrame,
  OmpAdapterEvent,
  OmpDialogResponse,
  OmpProcessConfig,
  OmpReadyMetadata,
  OmpSessionSnapshot,
} from "../shared/contracts";
import {
  RpcV2FrameReassembler,
  drainStdoutJsonLines,
  parseAndReassembleJsonLine,
} from "./omp-frame-reassembler";
import { disposeOmpChildProcess, spawnSupervisedOmpProcess } from "./omp-process";
import {
  parseInboundEventFrame,
  parseReadyMetadata,
  serializeDialogResponseFrame,
  serializeHostToolResultFrame,
} from "./omp-protocol";
import { type JobObjectSupervisor, Win32JobObject } from "./win32-job";

export { RpcV2FrameReassembler } from "./omp-frame-reassembler";

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface OmpRuntimeAdapterOptions {
  createJobObject?: () => JobObjectSupervisor;
  requireJobObject?: boolean;
}

export class OmpRuntimeAdapter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private jobObject: JobObjectSupervisor | null = null;
  private readonly createJobObject: () => JobObjectSupervisor;
  private readonly requireJobObject: boolean;
  private config: OmpProcessConfig | null = null;
  private readyMetadata: OmpReadyMetadata | null = null;
  private readonly reassembler = new RpcV2FrameReassembler();
  private readonly listeners = new Set<(event: OmpAdapterEvent) => void>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly retainedMessages: unknown[] = [];
  private stdoutBuffer = "";
  private stderrText = "";
  private requestCounter = 0;
  private promptRequestCount = 0;
  private isStreamingTurn = false;
  private askDialogEnabled = false;
  private readyResolve: ((meta: OmpReadyMetadata) => void) | null = null;
  private readyReject: ((err: Error) => void) | null = null;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(options?: OmpRuntimeAdapterOptions) {
    this.createJobObject = options?.createJobObject ?? (() => new Win32JobObject());
    this.requireJobObject = options?.requireJobObject ?? process.platform === "win32";
  }

  getPromptRequestCount(): number { return this.promptRequestCount; }
  getRetainedMessages(): readonly unknown[] { return this.retainedMessages; }
  isAskDialogEnabled(): boolean { return this.askDialogEnabled; }
  isRunning(): boolean { return this.child !== null && this.child.exitCode === null && !this.disposed; }
  isTransportWritable(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.disposed && this.child.stdin.writable;
  }
  isAssignedToJobObject(): boolean { return this.jobObject?.isAssigned() ?? false; }

  private releaseJobObject(exitCode: number): void {
    const job = this.jobObject;
    this.jobObject = null;
    job?.terminateAndClose(exitCode);
  }

  onEvent(listener: (event: OmpAdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: OmpAdapterEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async start(config: OmpProcessConfig): Promise<OmpReadyMetadata> {
    if (this.child) {
      throw new Error("OMP adapter is already started.");
    }
    this.config = config;
    this.disposed = false;
    this.disposePromise = null;
    this.isStreamingTurn = false;
    this.askDialogEnabled = false;
    this.stderrText = "";
    this.stdoutBuffer = "";

    const spawned = spawnSupervisedOmpProcess({
      config,
      requireJobObject: this.requireJobObject,
      createJobObject: this.createJobObject,
    });
    if (!spawned.ok) {
      if (spawned.markDisposed) {
        this.disposed = true;
        this.child = null;
      }
      if (spawned.emitStartupError && spawned.error instanceof Error) {
        this.failStartupOrPending(spawned.error, "PROCESS_EXITED");
      }
      throw spawned.error;
    }

    const { child, jobObject } = spawned;
    this.child = child;
    this.jobObject = jobObject;

    const readyPromise = new Promise<OmpReadyMetadata>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });

    this.attachChildListeners(child);

    try {
      const initialMeta = await readyPromise;
      if (config.supportsAskDialog === true) {
        // Send set_ask_dialog immediately after `ready` and BEFORE `negotiate_protocol`:
        // OMP handles `set_ask_dialog` during `session_start` hooks while queuing
        // `negotiate_protocol` until startup hooks finish.
        this.writeRawFrame({
          id: "omp-ask-init",
          type: "set_ask_dialog",
          enabled: true,
        });
      }

      if (config.requireProtocolV2) {
        const negResp = await this.sendCommand({
          type: "negotiate_protocol",
          protocolVersion: 2,
        });
        if (negResp.success !== true) {
          throw new Error(
            `OMP RPC protocol v2 negotiation failed: ${String(negResp.error ?? "unknown")}`,
          );
        }
      }

      this.readyMetadata = {
        ...initialMeta,
        negotiatedProtocolVersion: 2,
      };
      this.emit({ type: "ready", metadata: this.readyMetadata });
      return this.readyMetadata;
    } catch (err) {
      await this.dispose();
      throw err;
    }
  }

  private attachChildListeners(child: ChildProcessWithoutNullStreams): void {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.handleStdoutChunk(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { this.stderrText += chunk; });

    child.on("error", (err) => {
      this.releaseJobObject(1);
      const wrapped = new Error(`Failed to spawn OMP: ${err.message}`);
      this.failStartupOrPending(wrapped, "PROCESS_EXITED");
    });

    child.on("exit", (code, signal) => {
      this.child = null;
      this.isStreamingTurn = false;
      // Immediately terminate any surviving tool grandchildren in the Job Object and close
      // its native handle so crashed runtimes never leave orphaned child tools running.
      this.releaseJobObject(code === 0 ? 0 : 1);
      const isUnconfigured = /No default model selected|No models available/i.test(this.stderrText);
      if (!this.readyMetadata && isUnconfigured) {
        const err = new Error(
          "OMP exited before ready: no default model or provider credentials configured.",
        );
        this.emit({
          type: "transport_error",
          code: "NO_CONFIGURED_MODEL",
          message: err.message,
          recoverable: false,
        });
        this.failStartupOrPending(err, "NO_CONFIGURED_MODEL", true);
        return;
      }
      if (!this.disposed) {
        const err = new Error(
          `OMP process exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"}).`,
        );
        this.emit({
          type: "transport_error",
          code: "PROCESS_EXITED",
          message: err.message,
          recoverable: false,
        });
        this.failStartupOrPending(err, "PROCESS_EXITED", true);
      }
    });
  }

  private rejectStartupAndPending(err: Error): void {
    if (this.readyReject) {
      const rej = this.readyReject;
      this.readyResolve = null;
      this.readyReject = null;
      rej(err);
    }
    for (const [id, req] of this.pending.entries()) {
      this.pending.delete(id);
      if (req.timer) clearTimeout(req.timer);
      req.reject(err);
    }
  }

  private failStartupOrPending(
    err: Error,
    code: "NO_CONFIGURED_MODEL" | "PROCESS_EXITED",
    alreadyEmitted = false,
  ): void {
    if (!alreadyEmitted) {
      this.emit({ type: "transport_error", code, message: err.message, recoverable: false });
    }
    this.rejectStartupAndPending(err);
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuffer = drainStdoutJsonLines(this.stdoutBuffer + chunk, (line) => {
      const res = parseAndReassembleJsonLine(this.reassembler, line);
      if (res.kind === "ignore") return;
      if (res.kind === "error") {
        this.emit({ type: "transport_error", code: res.code, message: res.message, recoverable: res.recoverable });
        return;
      }
      this.dispatchFrame(res.frame);
    });
  }

  private dispatchFrame(frame: Record<string, unknown>): void {
    const type = frame.type;

    if (type === "ready" && this.readyResolve) {
      const parsedReady = parseReadyMetadata(frame);
      if (!parsedReady.ok) {
        this.failStartupOrPending(parsedReady.error, "PROCESS_EXITED");
        return;
      }
      this.reassembler.setMaxReassembledBytes(parsedReady.metadata.maxReassembledFrameBytes);
      const resolve = this.readyResolve;
      this.readyResolve = null;
      this.readyReject = null;
      resolve(parsedReady.metadata);
      return;
    }

    if (type === "response") {
      const id = typeof frame.id === "string" ? frame.id : undefined;
      if (id === "omp-ask-init" && frame.command === "set_ask_dialog" && frame.success === true) {
        const data = frame.data && typeof frame.data === "object" ? (frame.data as Record<string, unknown>) : undefined;
        this.askDialogEnabled = data?.enabled !== false;
        return;
      }
      if (id && this.pending.has(id)) {
        const entry = this.pending.get(id)!;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.resolve(frame);
        return;
      }
      if (frame.command === "parse" && frame.success === false) {
        this.emit({
          type: "transport_error",
          code: "PARSE_ERROR",
          message: String(frame.error ?? "OMP rejected malformed inbound JSON."),
          recoverable: true,
        });
      }
      return;
    }

    const action = parseInboundEventFrame(frame, this.config?.supportsFormDialog === true);
    if (action.kind === "ignore") {
      return;
    }
    if (action.kind === "state") {
      this.isStreamingTurn = Boolean(action.state.isStreaming);
      this.emit({ type: "state", state: action.state });
      return;
    }
    if (action.kind === "message_update") {
      this.isStreamingTurn = true;
      this.emit(action.event);
      return;
    }
    if (action.kind === "message_end") {
      this.retainedMessages.push(action.message);
      this.emit(action.event);
      return;
    }
    if (action.kind === "prompt_result" || action.kind === "session_settled") {
      this.isStreamingTurn = false;
      this.emit(action.event);
      return;
    }
    if (action.kind === "cancel-form") {
      void this.respondToDialog({ id: action.id, kind: "cancel" });
      this.emit(action.notifyEvent);
      return;
    }
    this.emit(action.event);
  }

  private writeRawFrame(payload: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) {
      throw new Error("OMP RPC process is not running.");
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
  }

  private sendCommand(command: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    this.requestCounter += 1;
    const id = `omp-${this.requestCounter}`;
    return new Promise((resolve, reject) => {
      const entry: PendingRequest = { resolve, reject };
      if (typeof timeoutMs === "number" && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            reject(new Error(`OMP RPC command "${String(command.type ?? "unknown")}" timed out after ${timeoutMs}ms.`));
          }
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      try {
        this.writeRawFrame({ id, ...command });
      } catch (err) {
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async sendCheckedCommand(
    command: Record<string, unknown>,
    label: string,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    const resp = await this.sendCommand(command, timeoutMs);
    if (resp.success !== true) {
      const code = typeof resp.code === "string" ? resp.code : undefined;
      const err = new Error(
        `${label} failed${code ? ` (${code})` : ""}: ${String(resp.error ?? "unknown")}`,
      ) as Error & { code?: string };
      if (code) err.code = code;
      throw err;
    }
    return resp;
  }

  async getState(): Promise<OmpSessionSnapshot> {
    const resp = await this.sendCheckedCommand({ type: "get_state" }, "get_state");
    if (!resp.data || typeof resp.data !== "object") {
      throw new Error("get_state failed: missing state payload");
    }
    return resp.data as OmpSessionSnapshot;
  }

  async getAvailableCommands(timeoutMs = 6_000): Promise<unknown[]> {
    const resp = await this.sendCheckedCommand({ type: "get_available_commands" }, "get_available_commands", timeoutMs);
    const dataObj =
      resp.data && typeof resp.data === "object" && !Array.isArray(resp.data)
        ? (resp.data as Record<string, unknown>)
        : undefined;
    const raw = dataObj?.commands ?? (Array.isArray(resp.data) ? resp.data : resp.commands);
    return Array.isArray(raw) ? raw : [];
  }

  async openSession(sessionDir: string): Promise<OmpSessionSnapshot> {
    await this.sendCheckedCommand({ type: "open_session", sessionDir }, "open_session");
    return this.getState();
  }

  async getMessagesPage(cursor?: string, limit = 100): Promise<{
    messages: unknown[];
    nextCursor?: string;
    totalMessages: number;
  }> {
    const resp = await this.sendCheckedCommand(
      { type: "get_messages_page", ...(cursor ? { cursor } : {}), limit },
      "get_messages_page",
    );
    if (!resp.data || typeof resp.data !== "object") {
      throw new Error("get_messages_page failed: missing page payload");
    }
    return resp.data as { messages: unknown[]; nextCursor?: string; totalMessages: number };
  }

  async sendPrompt(
    message: string,
    streamingBehavior?: "steer" | "followUp",
  ): Promise<{ id: string; agentInvoked: boolean }> {
    this.promptRequestCount += 1;
    this.isStreamingTurn = true;
    try {
      const resp = await this.sendCheckedCommand(
        { type: "prompt", message, ...(streamingBehavior ? { streamingBehavior } : {}) },
        "prompt",
      );
      const data = resp.data && typeof resp.data === "object" ? (resp.data as Record<string, unknown>) : undefined;
      // Only explicit `agentInvoked: false` marks immediate local-command completion;
      // regular prompt acknowledgements may omit `data` or `agentInvoked`.
      const agentInvoked = data?.agentInvoked === false ? false : true;
      if (!agentInvoked) this.isStreamingTurn = false;
      return { id: String(resp.id ?? ""), agentInvoked };
    } catch (err) {
      this.isStreamingTurn = false;
      throw err;
    }
  }

  async steer(message: string): Promise<void> {
    await this.sendCheckedCommand({ type: "steer", message }, "steer");
  }

  async followUp(message: string): Promise<void> {
    await this.sendCheckedCommand({ type: "follow_up", message }, "follow_up");
  }

  async removeQueuedMessage(message: string, queue: "steering" | "followUp"): Promise<{ removed: boolean }> {
    const resp = await this.sendCheckedCommand({ type: "remove_queued_message", message, queue }, "remove_queued_message");
    const data = resp.data && typeof resp.data === "object" ? (resp.data as Record<string, unknown>) : undefined;
    return { removed: data?.removed === true };
  }

  async promoteQueuedMessage(message: string): Promise<{ promoted: boolean }> {
    const resp = await this.sendCheckedCommand({ type: "promote_queued_message", message }, "promote_queued_message");
    const data = resp.data && typeof resp.data === "object" ? (resp.data as Record<string, unknown>) : undefined;
    return { promoted: data?.promoted === true };
  }

  async clearContext(): Promise<{ droppedCount: number }> {
    const resp = await this.sendCheckedCommand({ type: "clear_context" }, "clear_context");
    this.retainedMessages.length = 0;
    const data = resp.data && typeof resp.data === "object" ? (resp.data as Record<string, unknown>) : undefined;
    const droppedCount = typeof data?.droppedCount === "number" && Number.isFinite(data.droppedCount) ? data.droppedCount : 0;
    return { droppedCount };
  }

  async abort(): Promise<void> { await this.sendCheckedCommand({ type: "abort" }, "abort"); }
  async setHostTools(tools: HostToolDefinition[]): Promise<string[]> {
    const resp = await this.sendCheckedCommand({ type: "set_host_tools", tools }, "set_host_tools");
    const data = resp.data && typeof resp.data === "object" ? (resp.data as Record<string, unknown>) : undefined;
    return Array.isArray(data?.toolNames) ? data.toolNames.map(String) : tools.map((t) => t.name);
  }
  async respondToHostTool(frame: HostToolResultFrame): Promise<void> { this.writeRawFrame(serializeHostToolResultFrame(frame)); }
  async respondToDialog(response: OmpDialogResponse): Promise<void> { this.writeRawFrame(serializeDialogResponseFrame(response)); }
  async dispose(): Promise<void> {
    if (!this.disposePromise) this.disposePromise = this.performDispose();
    return this.disposePromise;
  }

  private async performDispose(): Promise<void> {
    this.disposed = true;
    this.rejectStartupAndPending(new Error("OMP adapter disposed."));

    const child = this.child;
    if (!child) {
      this.releaseJobObject(0);
      this.isStreamingTurn = false;
      return;
    }

    await disposeOmpChildProcess({
      child,
      isStreamingTurn: this.isStreamingTurn,
      timeoutMs: this.config?.shutdownTimeoutMs ?? 5_000,
      releaseJobObject: (exitCode) => this.releaseJobObject(exitCode),
    });

    this.child = null;
    this.isStreamingTurn = false;
  }
}
