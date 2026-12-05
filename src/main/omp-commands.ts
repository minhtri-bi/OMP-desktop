import fs from "node:fs";
import path from "node:path";
import type {
  ChatScope,
  ChatThread,
  OmpAvailableCommandsResult,
  OmpSlashCommand,
  OmpSlashCommandKind,
} from "../shared/contracts";
import { OmpRuntimeAdapter } from "./omp-adapter";
import { discoverOmpExecutable, resolveOmpLaunchSpec, type ResolvedOmpLaunchSpec } from "./omp-discovery";
import { canonicalizeExistingPath } from "./path-resolver";

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_RPC_TIMEOUT_MS = 6_000;
const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
const MAX_DESCRIPTION_LENGTH = 600;

const VALID_KINDS = new Set<OmpSlashCommandKind>(["command", "skill", "extension", "prompt", "mcp", "tool"]);
const SKILL_META = new Set(["skill", "skills"]);
const TOOL_META = new Set(["tool", "tools", "host-tool", "host_tool", "hosttool", "function"]);
const EXTENSION_META = new Set(["extension", "extensions", "ext", "plugin", "plugins", "workbench", "lgbt"]);
const PROMPT_META = new Set(["prompt", "prompts", "template", "templates", "custom", "file", "markdown", "md", "user", "project"]);
const COMMAND_META = new Set(["builtin", "built-in", "core", "command", "commands", "slash", "desktop", "system"]);
const KNOWN_EXTENSION_NAMES = new Set([
  "workbench", "lgbt", "quota", "autoresearch", "omp-caveman", "claude-hooks", "orca-model",
  "account-warmup", "account-order", "code-context", "skill-inspect", "skill-search", "skill-pilot", "skill-audit",
]);

const DESKTOP_REQUIRED_BUILTINS: readonly OmpSlashCommand[] = [
  { name: "clear", description: "Clear runtime context and start fresh in this chat", kind: "command", source: "desktop" },
  { name: "session", description: "Show or configure the current session", kind: "command", source: "builtin", argsHint: "[info|delete|pin [account]]" },
];

export const BUILTIN_FALLBACK_COMMANDS: OmpSlashCommand[] = [
  ...DESKTOP_REQUIRED_BUILTINS.map((cmd) => ({ ...cmd })),
  { name: "model", description: "Show current model selection", kind: "command", source: "builtin" },
  { name: "switch", description: "Switch model for this session only", kind: "command", source: "builtin", argsHint: "[model]" },
  { name: "compact", description: "Compact conversation context", kind: "command", source: "builtin", argsHint: "[soft|remote|snapcompact|handoff] [focus]" },
  { name: "tools", description: "List available tools", kind: "command", source: "builtin" },
  { name: "mcp", description: "Manage MCP servers", kind: "command", source: "builtin", argsHint: "<subcommand>" },
  { name: "retry", description: "Retry the last turn", kind: "command", source: "builtin" },
];

function cleanInlineText(value: unknown, maxLen?: number): string {
  if (typeof value !== "string") return "";
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  return maxLen && collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1).trimEnd()}…` : collapsed;
}

function normalizeCommandName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^\/+/, "").trim();
  return !cleaned || /[\s\x00-\x1f]/.test(cleaned) ? null : cleaned;
}

function extractMetaTokens(rec: Record<string, unknown>): string[] {
  const tokens: string[] = [];
  for (const field of [rec.source, rec.type, rec.category, rec.origin]) {
    if (typeof field === "string") {
      const lowered = field.trim().toLowerCase();
      if (lowered) tokens.push(lowered);
    }
  }
  return tokens;
}

function isMcpMeta(token: string): boolean {
  return token === "mcp" || token.startsWith("mcp-") || token.startsWith("mcp_") || token.startsWith("mcp:") || token.startsWith("mcp/");
}

function classifyCommandKind(name: string, rec: Record<string, unknown>): OmpSlashCommandKind {
  if (typeof rec.kind === "string") {
    const explicit = rec.kind.trim().toLowerCase() as OmpSlashCommandKind;
    if (VALID_KINDS.has(explicit)) return explicit;
  }

  const nameLower = name.toLowerCase();
  const meta = extractMetaTokens(rec);

  if (nameLower.startsWith("skill:") || nameLower.startsWith("skills:") || rec.skill === true || meta.some((t) => SKILL_META.has(t))) {
    return "skill";
  }
  if (nameLower.startsWith("mcp__") || nameLower.startsWith("mcp:") || nameLower.startsWith("mcp/") || rec.mcp === true || meta.some(isMcpMeta)) {
    return "mcp";
  }
  if (nameLower.startsWith("tool:") || nameLower.startsWith("tools:") || rec.tool === true || meta.some((t) => TOOL_META.has(t))) {
    return "tool";
  }
  if (rec.extension === true || meta.some((t) => EXTENSION_META.has(t))) {
    return "extension";
  }
  if (nameLower.startsWith("prompt:") || rec.prompt === true || meta.some((t) => PROMPT_META.has(t))) {
    return "prompt";
  }
  if (meta.some((t) => COMMAND_META.has(t))) {
    return "command";
  }
  if (KNOWN_EXTENSION_NAMES.has(nameLower)) {
    return "extension";
  }
  return "command";
}

function extractArgsHint(rec: Record<string, unknown>): string | undefined {
  const inputObj = rec.input && typeof rec.input === "object" && !Array.isArray(rec.input)
    ? (rec.input as Record<string, unknown>)
    : undefined;
  for (const candidate of [rec.argsHint, rec.args_hint, inputObj?.hint, rec.usage, rec.arguments]) {
    const cleaned = cleanInlineText(candidate, 120);
    if (cleaned) return cleaned;
  }
  return undefined;
}

function extractSourceLabel(rec: Record<string, unknown>): string | undefined {
  for (const candidate of [rec.source, rec.location, rec.origin, rec.provider]) {
    const cleaned = cleanInlineText(candidate, 64);
    if (cleaned) return cleaned;
  }
  return undefined;
}

function mergeDuplicateCommand(existing: OmpSlashCommand, candidate: OmpSlashCommand): OmpSlashCommand {
  const candidateRicher = candidate.description.length > existing.description.length;
  const sameDescLen = candidate.description.length === existing.description.length;
  const primary = candidateRicher ? candidate : existing;
  const secondary = candidateRicher ? existing : candidate;
  const kind = primary.kind === "command" && secondary.kind !== "command" && (sameDescLen || candidateRicher)
    ? secondary.kind
    : primary.kind;
  const source = primary.source ?? secondary.source;
  const argsHint = primary.argsHint ?? secondary.argsHint;
  return {
    name: primary.name,
    description: primary.description,
    kind,
    ...(source ? { source } : {}),
    ...(argsHint ? { argsHint } : {}),
  };
}

export function normalizeAvailableCommands(rawItems: unknown[]): OmpSlashCommand[] {
  const items = Array.isArray(rawItems) ? rawItems : [];
  const byKey = new Map<string, OmpSlashCommand>();

  for (const raw of items) {
    let rec: Record<string, unknown>;
    if (typeof raw === "string") rec = { name: raw };
    else if (raw && typeof raw === "object" && !Array.isArray(raw)) rec = raw as Record<string, unknown>;
    else continue;

    const name = normalizeCommandName(rec.name ?? rec.command ?? rec.id);
    if (!name) continue;

    const description = cleanInlineText(rec.description ?? rec.summary ?? rec.help, MAX_DESCRIPTION_LENGTH);
    const kind = classifyCommandKind(name, rec);
    const source = extractSourceLabel(rec);
    const argsHint = extractArgsHint(rec);

    const normalized: OmpSlashCommand = {
      name,
      description,
      kind,
      ...(source ? { source } : {}),
      ...(argsHint ? { argsHint } : {}),
    };

    const key = name.toLowerCase();
    const existing = byKey.get(key);
    byKey.set(key, existing ? mergeDuplicateCommand(existing, normalized) : normalized);
  }

  const prependedBuiltins: OmpSlashCommand[] = [];
  for (const builtin of DESKTOP_REQUIRED_BUILTINS) {
    const key = builtin.name.toLowerCase();
    const existing = byKey.get(key);
    if (!existing) {
      prependedBuiltins.push({ ...builtin });
    } else if (!existing.description) {
      byKey.set(key, {
        ...existing,
        description: builtin.description,
        ...(existing.argsHint || !builtin.argsHint ? {} : { argsHint: builtin.argsHint }),
        ...(existing.source || !builtin.source ? {} : { source: builtin.source }),
      });
    }
  }

  return [...prependedBuiltins, ...byKey.values()];
}

export function validateProjectWorkspaceRoot(rootCandidate: string, displayName: string): string {
  if (rootCandidate.startsWith("\\\\") || rootCandidate.startsWith("//")) {
    throw new Error("Owning workspace uses an unsupported UNC or device path.");
  }
  let rootLs: fs.Stats;
  try {
    rootLs = fs.lstatSync(rootCandidate);
  } catch {
    throw new Error(`Owning workspace "${displayName}" is no longer available on disk.`);
  }
  if (rootLs.isSymbolicLink() || !rootLs.isDirectory()) {
    throw new Error(`Owning workspace "${displayName}" is not a valid local directory.`);
  }
  return canonicalizeExistingPath(rootCandidate);
}

interface CachedCommandsEntry {
  commands: OmpSlashCommand[];
  updatedAt: number;
}

export interface CommandCatalogDeps {
  getUserDataPath: () => string;
  resolveOmpExecutable?: () => string | null;
  createAdapter?: () => OmpRuntimeAdapter;
  resolveLaunchSpec?: () => Promise<ResolvedOmpLaunchSpec | null>;
  cacheTtlMs?: number;
  rpcTimeoutMs?: number;
  probeTimeoutMs?: number;
  now?: () => number;
}

function parseOptionalArgsPrefix(rawJson?: string): string[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) return parsed;
  } catch {
    // ignore malformed optional env override
  }
  return [];
}

async function resolveProbeLaunchSpec(savedPath?: string | null): Promise<ResolvedOmpLaunchSpec | null> {
  const envPath = process.env.OMP_DESKTOP_OMP_PATH?.trim();
  const envArgsPrefixJson = process.env.OMP_DESKTOP_OMP_ARGS_PREFIX;
  const simulateMissing = process.env.OMP_DESKTOP_SIMULATE_MISSING_OMP === "1";

  if (envPath || (savedPath && savedPath.trim())) {
    return resolveOmpLaunchSpec({ envPath, envArgsPrefixJson, savedPath, simulateMissing });
  }
  if (simulateMissing) return null;

  const discovery = await discoverOmpExecutable({ simulateMissing: false });
  if (!discovery.found || !discovery.executablePath) return null;

  const combined = [...(discovery.argsPrefix ?? []), ...parseOptionalArgsPrefix(envArgsPrefixJson)];
  return {
    executablePath: discovery.executablePath,
    argsPrefix: combined.length > 0 ? combined : undefined,
    runtimeKind: discovery.runtimeKind ?? "omp",
    launcherPath: discovery.launcherPath ?? null,
  };
}

function cloneFallback(error?: string, ok = true): OmpAvailableCommandsResult {
  return {
    ok,
    commands: BUILTIN_FALLBACK_COMMANDS.map((cmd) => ({ ...cmd })),
    source: "fallback",
    ...(error ? { error } : {}),
  };
}

export class OmpCommandCatalog {
  private readonly cacheByKey = new Map<string, CachedCommandsEntry>();
  private readonly inflightByKey = new Map<string, Promise<OmpAvailableCommandsResult>>();
  private readonly activeProbeAdapters = new Set<OmpRuntimeAdapter>();
  private readonly cacheTtlMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly now: () => number;
  private readonly createAdapter: () => OmpRuntimeAdapter;

  constructor(private readonly deps: CommandCatalogDeps) {
    this.cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.rpcTimeoutMs = deps.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.probeTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.now = deps.now ?? (() => Date.now());
    this.createAdapter = deps.createAdapter ?? (() => new OmpRuntimeAdapter());
  }

  private getRuntimeFingerprint(): string {
    return [
      process.env.OMP_DESKTOP_OMP_PATH ?? "",
      process.env.OMP_DESKTOP_OMP_ARGS_PREFIX ?? "",
      process.env.OMP_DESKTOP_SIMULATE_MISSING_OMP ?? "",
      this.deps.resolveOmpExecutable?.() ?? "",
    ].join("\0");
  }

  private resolveScopeAndKey(chat: ChatThread): { scope: ChatScope; cacheKey: string } {
    const runtimeKey = this.getRuntimeFingerprint();
    if (chat.owningBinding.kind === "project") {
      const canonicalRoot = validateProjectWorkspaceRoot(
        chat.owningBinding.workspaceRoot,
        chat.owningBinding.workspaceDisplayName,
      );
      const normRoot = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
      return {
        scope: { kind: "project", workspaceId: chat.owningBinding.workspaceId, canonicalWorkspaceRoot: canonicalRoot },
        cacheKey: `project:${normRoot}\0${runtimeKey}`,
      };
    }
    const standaloneCwd = path.join(this.deps.getUserDataPath(), "standalone-cwd");
    const normStandalone = process.platform === "win32" ? standaloneCwd.toLowerCase() : standaloneCwd;
    return {
      scope: { kind: "standalone", standaloneCwd },
      cacheKey: `standalone:${normStandalone}\0${runtimeKey}`,
    };
  }

  private storeCache(cacheKey: string, commands: OmpSlashCommand[]): void {
    this.cacheByKey.set(cacheKey, {
      commands: commands.map((cmd) => ({ ...cmd })),
      updatedAt: this.now(),
    });
  }

  recordPushUpdate(chat: ChatThread | undefined, rawCommands: unknown[]): OmpSlashCommand[] {
    const normalized = normalizeAvailableCommands(rawCommands);
    if (chat) {
      try {
        const { cacheKey } = this.resolveScopeAndKey(chat);
        this.storeCache(cacheKey, normalized);
      } catch {
        // ignore invalid workspace root on cache write
      }
    }
    return normalized;
  }

  warmFromAdapter(
    chat: ChatThread,
    adapter: OmpRuntimeAdapter,
    onCommands?: (commands: OmpSlashCommand[]) => void,
  ): void {
    void adapter
      .getAvailableCommands(this.rpcTimeoutMs)
      .then((raw) => {
        if (!adapter.isRunning()) return;
        const normalized = this.recordPushUpdate(chat, raw);
        onCommands?.(normalized);
      })
      .catch(() => {
        // Non-blocking warm-up: ignore unsupported mock RPCs or early disposal.
      });
  }

  async getAvailableCommands(
    chat: ChatThread | undefined,
    liveAdapter: OmpRuntimeAdapter | null,
  ): Promise<OmpAvailableCommandsResult> {
    if (!chat) return cloneFallback("Unknown chat thread.", false);

    let resolved: { scope: ChatScope; cacheKey: string };
    try {
      resolved = this.resolveScopeAndKey(chat);
    } catch (err) {
      return cloneFallback(err instanceof Error ? err.message : String(err), true);
    }
    const { scope, cacheKey } = resolved;

    if (liveAdapter && liveAdapter.isRunning()) {
      try {
        const raw = await liveAdapter.getAvailableCommands(this.rpcTimeoutMs);
        const commands = normalizeAvailableCommands(raw);
        this.storeCache(cacheKey, commands);
        return { ok: true, commands, source: "rpc-live" };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const cached = this.cacheByKey.get(cacheKey);
        if (cached) {
          return { ok: true, commands: cached.commands.map((cmd) => ({ ...cmd })), source: "rpc-cached", error: errMsg };
        }
        return cloneFallback(errMsg, true);
      }
    }

    const cached = this.cacheByKey.get(cacheKey);
    if (cached && this.now() - cached.updatedAt < this.cacheTtlMs) {
      return { ok: true, commands: cached.commands.map((cmd) => ({ ...cmd })), source: "rpc-cached" };
    }

    const inflight = this.inflightByKey.get(cacheKey);
    if (inflight) return inflight;

    const probePromise = this.queryCommandsForScope(scope, cacheKey).finally(() => {
      if (this.inflightByKey.get(cacheKey) === probePromise) this.inflightByKey.delete(cacheKey);
    });
    this.inflightByKey.set(cacheKey, probePromise);
    return probePromise;
  }

  private async queryCommandsForScope(scope: ChatScope, cacheKey: string): Promise<OmpAvailableCommandsResult> {
    const launchSpec = this.deps.resolveLaunchSpec
      ? await this.deps.resolveLaunchSpec()
      : await resolveProbeLaunchSpec(this.deps.resolveOmpExecutable?.());
    if (!launchSpec) return cloneFallback("OMP CLI executable was not found.", true);

    const probeAdapter = this.createAdapter();
    this.activeProbeAdapters.add(probeAdapter);

    const pushed: { commands: unknown[] | null } = { commands: null };
    probeAdapter.onEvent((ev) => {
      if (ev.type === "available_commands_update") {
        pushed.commands = ev.commands;
      } else if (ev.type === "dialog_request") {
        void probeAdapter.respondToDialog({ id: ev.request.id, kind: "cancel" }).catch(() => undefined);
      }
    });

    let probeTimer: ReturnType<typeof setTimeout> | null = null;
    const probeTimeout = new Promise<never>((_, reject) => {
      probeTimer = setTimeout(() => {
        void probeAdapter.dispose();
        reject(new Error(`OMP command probe timed out after ${this.probeTimeoutMs}ms.`));
      }, this.probeTimeoutMs);
      probeTimer.unref?.();
    });
    probeTimeout.catch(() => undefined);

    try {
      const startPromise = probeAdapter.start({
        ompExecutablePath: launchSpec.executablePath,
        ompArgsPrefix: launchSpec.argsPrefix,
        scope,
        approvalMode: "always-ask",
        supportsFormDialog: false,
        supportsAskDialog: false,
        requireProtocolV2: true,
        shutdownTimeoutMs: 2_000,
      });
      startPromise.catch(() => undefined);
      await Promise.race([startPromise, probeTimeout]);

      let rawItems: unknown[];
      try {
        const cmdPromise = probeAdapter.getAvailableCommands(this.rpcTimeoutMs);
        cmdPromise.catch(() => undefined);
        rawItems = await Promise.race([cmdPromise, probeTimeout]);
        if (rawItems.length === 0 && pushed.commands && pushed.commands.length > 0) {
          rawItems = pushed.commands;
        }
      } catch (rpcErr) {
        if (pushed.commands) rawItems = pushed.commands;
        else throw rpcErr;
      }

      const commands = normalizeAvailableCommands(rawItems);
      this.storeCache(cacheKey, commands);
      return { ok: true, commands, source: "rpc-live" };
    } catch (err) {
      if (pushed.commands) {
        const commands = normalizeAvailableCommands(pushed.commands);
        this.storeCache(cacheKey, commands);
        return { ok: true, commands, source: "rpc-live" };
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const stale = this.cacheByKey.get(cacheKey);
      if (stale) {
        return { ok: true, commands: stale.commands.map((cmd) => ({ ...cmd })), source: "rpc-cached", error: errMsg };
      }
      return cloneFallback(errMsg, true);
    } finally {
      if (probeTimer) clearTimeout(probeTimer);
      this.activeProbeAdapters.delete(probeAdapter);
      await probeAdapter.dispose();
    }
  }

  invalidateAll(): void {
    this.cacheByKey.clear();
  }

  async disposeAll(): Promise<void> {
    const probes = Array.from(this.activeProbeAdapters);
    this.activeProbeAdapters.clear();
    this.inflightByKey.clear();
    this.cacheByKey.clear();
    await Promise.allSettled(probes.map((adapter) => adapter.dispose()));
  }
}
