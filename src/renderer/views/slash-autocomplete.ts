import type { OmpAvailableCommandsResult, OmpSlashCommand, OmpSlashCommandKind } from "../../shared/contracts";
import { getActiveChat, type ShellContext } from "../state/shell-state";

type SlashFilterId = "all" | "command" | "skill" | "tools-mcp" | "extension" | "prompt";

const MAX_VISIBLE = 60;
const VALID_KINDS = new Set<OmpSlashCommandKind>(["command", "skill", "extension", "prompt", "mcp", "tool"]);
const KIND_ORDER: Record<OmpSlashCommandKind, number> = { command: 0, skill: 1, extension: 2, prompt: 3, mcp: 4, tool: 5 };
const KIND_BADGE: Record<OmpSlashCommandKind, string> = {
  command: "CMD", skill: "SKILL", tool: "TOOL", mcp: "MCP", extension: "EXT", prompt: "PROMPT",
};
const FILTERS: ReadonlyArray<{ id: SlashFilterId; label: string; match: (k: OmpSlashCommandKind) => boolean }> = [
  { id: "all", label: "All", match: () => true },
  { id: "command", label: "Commands", match: (k) => k === "command" },
  { id: "skill", label: "Skills", match: (k) => k === "skill" },
  { id: "tools-mcp", label: "Tools/MCP", match: (k) => k === "tool" || k === "mcp" },
  { id: "extension", label: "Extensions", match: (k) => k === "extension" },
  { id: "prompt", label: "Prompts", match: (k) => k === "prompt" },
];

let visibleItems: OmpSlashCommand[] = [];
let selectedIndex = 0;
let activeFilter: SlashFilterId = "all";
let currentQuery = "";
let dismissedValue: string | null = null;
let pointerInsidePopover = false;
const inFlightByChatId = new Map<string, Promise<void>>();
const fetchedSourceByChatId = new Map<string, OmpAvailableCommandsResult["source"] | "error">();

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, className?: string, text?: string, testId?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (testId) node.dataset.testid = testId;
  return node;
}

function inferSlashKind(raw: Record<string, unknown>, name: string): OmpSlashCommandKind {
  const direct = typeof raw.kind === "string" ? raw.kind.trim().toLowerCase() : "";
  if (VALID_KINDS.has(direct as OmpSlashCommandKind)) return direct as OmpSlashCommandKind;
  const meta = [raw.type, raw.category, raw.source, raw.location, raw.path]
    .filter((v): v is string => typeof v === "string").join(" ").toLowerCase();
  const lower = name.toLowerCase();
  if (meta.includes("mcp") || lower.startsWith("mcp__") || lower.startsWith("mcp:")) return "mcp";
  if (meta.includes("skill") || lower.startsWith("skill:")) return "skill";
  if (meta.includes("ext") || meta.includes("workbench")) return "extension";
  if (meta.includes("prompt") || meta.includes("template") || meta.includes("custom") || meta.includes("file")) return "prompt";
  return meta.includes("tool") ? "tool" : "command";
}

export function normalizeRendererSlashCommands(rawItems: unknown[]): OmpSlashCommand[] {
  const byName = new Map<string, OmpSlashCommand>();
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim().replace(/^\/+/, "") : "";
    if (!name) continue;
    const description = typeof rec.description === "string" ? rec.description.trim() : "";
    const source = typeof rec.source === "string" && rec.source.trim() ? rec.source.trim() : undefined;
    const inputObj = rec.input && typeof rec.input === "object" ? (rec.input as Record<string, unknown>) : null;
    const rawHint = rec.argsHint ?? inputObj?.hint ?? rec.usage ?? rec.args;
    const argsHint = typeof rawHint === "string" && rawHint.trim() ? rawHint.trim() : undefined;
    const key = name.toLowerCase();
    const prev = byName.get(key);
    if (!prev || (!prev.description && description)) {
      byName.set(key, {
        name,
        description: description || prev?.description || "",
        kind: inferSlashKind(rec, name),
        source: source ?? prev?.source,
        argsHint: argsHint ?? prev?.argsHint,
      });
    }
  }
  return Array.from(byName.values());
}

function extractSlashQuery(input: HTMLTextAreaElement): string | null {
  const match = /^\/([^\s]*)$/.exec(input.value);
  if (!match) return null;
  const { selectionStart: start, selectionEnd: end } = input;
  if (start !== null && end !== null && start === end && start === 0 && document.activeElement === input) return null;
  return match[1] ?? null;
}

function rankCommands(commands: OmpSlashCommand[], query: string): OmpSlashCommand[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return [...commands].sort((a, b) =>
      KIND_ORDER[a.kind] !== KIND_ORDER[b.kind]
        ? KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
        : a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
    );
  }
  const scored: Array<{ cmd: OmpSlashCommand; tier: number; lower: string }> = [];
  for (const cmd of commands) {
    const lower = cmd.name.toLowerCase();
    const hay = `${cmd.description} ${cmd.kind} ${KIND_BADGE[cmd.kind]} ${cmd.source ?? ""}`.toLowerCase();
    const tier = lower === q ? 0 : lower.startsWith(q) ? 1 : lower.includes(q) ? 2 : hay.includes(q) ? 3 : -1;
    if (tier >= 0) scored.push({ cmd, tier, lower });
  }
  scored.sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.lower.localeCompare(b.lower)));
  return scored.map((s) => s.cmd);
}

export function isSlashPopoverOpen(ctx: ShellContext): boolean {
  return !ctx.els.slashPopoverEl.classList.contains("hidden");
}

export function closeSlashAutocomplete(ctx: ShellContext, options?: { recordDismissed?: boolean }): void {
  const { els } = ctx;
  dismissedValue = options?.recordDismissed ? els.composerInput.value : null;
  visibleItems = [];
  selectedIndex = 0;
  activeFilter = "all";
  els.slashPopoverEl.classList.add("hidden");
  els.slashPopoverEl.replaceChildren();
  els.composerInput.setAttribute("aria-expanded", "false");
  els.composerInput.removeAttribute("aria-activedescendant");
}

function insertSlashCommand(ctx: ShellContext, cmd: OmpSlashCommand): void {
  const { state, els, api } = ctx;
  const nextValue = `/${cmd.name} `;
  els.composerInput.value = nextValue;
  els.composerInput.setSelectionRange(nextValue.length, nextValue.length);
  const chat = getActiveChat(state);
  if (chat) {
    chat.composerDraft = nextValue;
    if (state.draftSyncTimer) { clearTimeout(state.draftSyncTimer); state.draftSyncTimer = null; }
    void api.syncUiState({ draftUpdate: { chatId: chat.chatId, draft: nextValue } });
  }
  dismissedValue = null;
  closeSlashAutocomplete(ctx);
  els.composerInput.focus();
}

function updateSelectedRow(ctx: ShellContext, scrollIntoView: boolean): void {
  ctx.els.slashPopoverEl.querySelectorAll<HTMLButtonElement>(".slash-item").forEach((row, idx) => {
    const isSel = idx === selectedIndex;
    row.classList.toggle("selected", isSel);
    row.setAttribute("aria-selected", String(isSel));
    if (isSel) {
      ctx.els.composerInput.setAttribute("aria-activedescendant", row.id);
      if (scrollIntoView) row.scrollIntoView({ block: "nearest" });
    }
  });
}

function buildSlashRow(ctx: ShellContext, cmd: OmpSlashCommand, idx: number): HTMLButtonElement {
  const btn = el("button", idx === selectedIndex ? "slash-item selected" : "slash-item", undefined, `slash-item-${cmd.name}`);
  btn.type = "button";
  btn.id = `slash-option-${idx}`;
  btn.setAttribute("role", "option");
  btn.setAttribute("aria-selected", String(idx === selectedIndex));
  btn.dataset.kind = cmd.kind;
  const topRow = el("div", "slash-item-top");
  const titleWrap = el("span", "slash-item-title");
  titleWrap.append(el("span", "slash-item-name", `/${cmd.name}`));
  if (cmd.argsHint) titleWrap.append(el("span", "slash-item-args", cmd.argsHint));
  const badge = el("span", `slash-kind-badge slash-kind-${cmd.kind}`, KIND_BADGE[cmd.kind]);
  badge.dataset.kind = cmd.kind;
  topRow.append(titleWrap, badge);
  btn.append(topRow);
  if (cmd.description) btn.append(el("span", "slash-item-desc", cmd.description));
  btn.addEventListener("mousedown", (ev) => ev.preventDefault());
  btn.addEventListener("mouseenter", () => {
    if (selectedIndex !== idx) { selectedIndex = idx; updateSelectedRow(ctx, false); }
  });
  btn.addEventListener("click", () => insertSlashCommand(ctx, cmd));
  return btn;
}

function renderSlashPopover(ctx: ShellContext, query: string): void {
  const { state, els } = ctx;
  const chat = getActiveChat(state);
  if (!chat) return closeSlashAutocomplete(ctx);

  const cached = state.availableCommandsByChatId.get(chat.chatId) ?? [];
  els.slashPopoverEl.replaceChildren();
  if (cached.length === 0 && state.loadingCommandsChatIds.has(chat.chatId)) {
    const header = el("div", "slash-popover-header");
    header.append(el("span", "slash-popover-count", "Slash Commands"), el("span", "slash-popover-count", "Loading...", "slash-popover-count"));
    els.slashPopoverEl.append(header, el("div", "slash-popover-state", "Loading OMP/LGBT commands & skills...", "slash-popover-loading"));
    els.slashPopoverEl.classList.remove("hidden");
    els.composerInput.setAttribute("aria-expanded", "true");
    visibleItems = [];
    selectedIndex = 0;
    return;
  }

  const queryMatches = rankCommands(cached, query);
  const activeDef = FILTERS.find((f) => f.id === activeFilter);
  let filtered = activeDef ? queryMatches.filter((cmd) => activeDef.match(cmd.kind)) : queryMatches;
  if (filtered.length === 0 && activeFilter !== "all" && queryMatches.length > 0) {
    activeFilter = "all";
    filtered = queryMatches;
  }
  visibleItems = filtered.slice(0, MAX_VISIBLE);
  if (selectedIndex >= visibleItems.length) selectedIndex = 0;

  const header = el("div", "slash-popover-header");
  const chipsWrap = el("div", "slash-filter-chips");
  chipsWrap.setAttribute("role", "group");
  chipsWrap.setAttribute("aria-label", "Filter command categories");
  for (const def of FILTERS) {
    const count = def.id === "all" ? queryMatches.length : queryMatches.filter((c) => def.match(c.kind)).length;
    if (count === 0) continue;
    const chip = el("button", def.id === activeFilter ? "slash-chip active" : "slash-chip", undefined, `slash-filter-${def.id}`);
    chip.type = "button";
    chip.setAttribute("aria-pressed", String(def.id === activeFilter));
    chip.append(el("span", undefined, def.label), el("span", "slash-chip-count", String(count)));
    chip.addEventListener("mousedown", (ev) => ev.preventDefault());
    chip.addEventListener("click", () => { activeFilter = def.id; selectedIndex = 0; renderSlashPopover(ctx, currentQuery); });
    chipsWrap.append(chip);
  }
  const countText = filtered.length > MAX_VISIBLE
    ? `Showing ${MAX_VISIBLE} of ${filtered.length}`
    : `${filtered.length} ${filtered.length === 1 ? "item" : "items"}`;
  header.append(chipsWrap, el("span", "slash-popover-count", countText, "slash-popover-count"));
  els.slashPopoverEl.append(header);

  if (visibleItems.length === 0) {
    const emptyText = query ? `No commands matching "/${query}".` : "No slash commands available.";
    els.slashPopoverEl.append(el("div", "slash-popover-state", emptyText, "slash-popover-empty"));
  } else {
    const list = el("div", "slash-popover-list", undefined, "slash-popover-list");
    visibleItems.forEach((cmd, idx) => list.append(buildSlashRow(ctx, cmd, idx)));
    els.slashPopoverEl.append(list);
  }

  const footer = el("div", "slash-popover-footer");
  footer.append(el("span", undefined, "↑/↓ navigate · Tab/Enter insert · Esc dismiss"));
  els.slashPopoverEl.append(footer);
  els.slashPopoverEl.classList.remove("hidden");
  els.composerInput.setAttribute("aria-expanded", "true");
  if (visibleItems.length > 0) els.composerInput.setAttribute("aria-activedescendant", `slash-option-${selectedIndex}`);
  else els.composerInput.removeAttribute("aria-activedescendant");
}

export function prefetchAvailableCommands(ctx: ShellContext, chatId: string, options?: { force?: boolean }): void {
  if (!chatId || inFlightByChatId.has(chatId)) return;
  const prevSource = fetchedSourceByChatId.get(chatId);
  if ((!options?.force && prevSource !== undefined) || (options?.force && prevSource === "rpc-live")) return;
  const { state, api } = ctx;
  state.loadingCommandsChatIds.add(chatId);
  const task = api.getAvailableCommands(chatId)
    .then((res) => {
      if (res && Array.isArray(res.commands)) {
        const normalized = normalizeRendererSlashCommands(res.commands);
        if (normalized.length > 0 || !state.availableCommandsByChatId.has(chatId)) {
          state.availableCommandsByChatId.set(chatId, normalized);
        }
        fetchedSourceByChatId.set(chatId, res.source);
      } else {
        fetchedSourceByChatId.set(chatId, "error");
      }
    })
    .catch(() => { fetchedSourceByChatId.set(chatId, "error"); })
    .finally(() => {
      state.loadingCommandsChatIds.delete(chatId);
      inFlightByChatId.delete(chatId);
      if (chatId === state.activeChatId && isSlashPopoverOpen(ctx)) refreshSlashAutocomplete(ctx);
    });
  inFlightByChatId.set(chatId, task);
}

export function applyAvailableCommandsUpdate(ctx: ShellContext, chatId: string, rawCommands: unknown[]): void {
  const normalized = normalizeRendererSlashCommands(rawCommands);
  if (normalized.length > 0 || !ctx.state.availableCommandsByChatId.has(chatId)) {
    ctx.state.availableCommandsByChatId.set(chatId, normalized);
  }
  ctx.state.loadingCommandsChatIds.delete(chatId);
  fetchedSourceByChatId.set(chatId, "rpc-live");
  if (chatId === ctx.state.activeChatId) refreshSlashAutocomplete(ctx);
}

export function refreshSlashAutocomplete(ctx: ShellContext): void {
  if (!isSlashPopoverOpen(ctx)) return;
  const query = extractSlashQuery(ctx.els.composerInput);
  if (query === null) return closeSlashAutocomplete(ctx);
  currentQuery = query;
  renderSlashPopover(ctx, query);
}

export function handleSlashAutocompleteInput(ctx: ShellContext): void {
  const { state, els } = ctx;
  const query = extractSlashQuery(els.composerInput);
  if (query === null) {
    dismissedValue = null;
    if (isSlashPopoverOpen(ctx)) closeSlashAutocomplete(ctx);
    return;
  }
  if (dismissedValue !== null) {
    if (els.composerInput.value === dismissedValue) return;
    dismissedValue = null;
  }
  if (query !== currentQuery) { currentQuery = query; activeFilter = "all"; selectedIndex = 0; }
  const chat = getActiveChat(state);
  if (chat && !fetchedSourceByChatId.has(chat.chatId)) prefetchAvailableCommands(ctx, chat.chatId);
  renderSlashPopover(ctx, query);
}

export function handleSlashAutocompleteKeydown(ctx: ShellContext, ev: KeyboardEvent): boolean {
  if (!isSlashPopoverOpen(ctx)) return false;
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    ev.preventDefault();
    if (visibleItems.length > 0) {
      selectedIndex = (selectedIndex + (ev.key === "ArrowDown" ? 1 : -1) + visibleItems.length) % visibleItems.length;
      updateSelectedRow(ctx, true);
    }
    return true;
  }
  if (ev.key === "Escape") {
    ev.preventDefault();
    ev.stopPropagation();
    closeSlashAutocomplete(ctx, { recordDismissed: true });
    return true;
  }
  if ((ev.key === "Tab" || ev.key === "Enter") && !ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
    const chosen = visibleItems[selectedIndex];
    if (chosen) { ev.preventDefault(); ev.stopPropagation(); insertSlashCommand(ctx, chosen); return true; }
    if (ev.key === "Tab") { ev.preventDefault(); return true; }
    closeSlashAutocomplete(ctx);
  }
  return false;
}

export function wireSlashAutocompleteEvents(ctx: ShellContext): void {
  const { els } = ctx;
  els.slashPopoverEl.addEventListener("mousedown", () => { pointerInsidePopover = true; });
  window.addEventListener("mouseup", () => { pointerInsidePopover = false; });
  window.addEventListener("mousedown", (ev) => {
    if (isSlashPopoverOpen(ctx) && ev.target instanceof Node && !els.composerForm.contains(ev.target)) closeSlashAutocomplete(ctx);
  });
  els.composerInput.addEventListener("blur", (ev) => {
    if (pointerInsidePopover || (ev.relatedTarget instanceof Node && els.composerForm.contains(ev.relatedTarget))) return;
    closeSlashAutocomplete(ctx);
  });
  const closeOnInvalidCaret = () => {
    if (isSlashPopoverOpen(ctx) && extractSlashQuery(els.composerInput) === null) closeSlashAutocomplete(ctx);
  };
  els.composerInput.addEventListener("click", closeOnInvalidCaret);
  els.composerInput.addEventListener("keyup", (ev) => {
    if (ev.key === "ArrowLeft" || ev.key === "ArrowRight" || ev.key === "Home" || ev.key === "End") closeOnInvalidCaret();
  });
}
