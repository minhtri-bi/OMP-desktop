import type { TerminalExitEvent, TerminalOutputEvent } from "../../shared/contracts";
import { detectLocalhostUrls } from "../../shared/localhost-detector";
import { parseAnsiText } from "../../shared/terminal-ansi";
import {
  getActiveChat,
  getAllOpenTabs,
  type OpenTab,
  type ShellContext,
  type TerminalScrollbackLine,
} from "../state/shell-state";

const MAX_SCROLLBACK_LINES = 2000;
const MAX_LOCALHOST_URLS = 8;
let terminalTabCounter = 0;

function recordTerminalLocalhostUrls(tab: OpenTab, rawText: string): boolean {
  const detected = detectLocalhostUrls(rawText);
  if (detected.length === 0) return false;
  tab.terminalLocalhostUrls = tab.terminalLocalhostUrls ?? [];
  let changed = false;
  for (const url of detected) {
    if (!tab.terminalLocalhostUrls.includes(url)) {
      tab.terminalLocalhostUrls.push(url);
      changed = true;
    }
  }
  if (tab.terminalLocalhostUrls.length > MAX_LOCALHOST_URLS) {
    tab.terminalLocalhostUrls.splice(0, tab.terminalLocalhostUrls.length - MAX_LOCALHOST_URLS);
  }
  return changed;
}

function renderLocalhostBar(ctx: ShellContext, barEl: HTMLElement, urls: readonly string[]): void {
  barEl.replaceChildren();
  if (urls.length === 0) {
    barEl.classList.add("hidden");
    return;
  }
  barEl.classList.remove("hidden");
  const label = document.createElement("span");
  label.className = "terminal-localhost-label";
  label.textContent = "Detected localhost:";
  barEl.append(label);

  urls.forEach((url, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-subtle localhost-chip";
    btn.dataset.testid = `terminal-open-localhost-${idx}`;
    btn.title = `Open ${url} in isolated browser tab`;
    btn.textContent = `Open ${url}`;
    btn.addEventListener("click", () => {
      void ctx.openBrowserTab(url);
    });
    barEl.append(btn);
  });
}

function appendTerminalLines(
  tab: OpenTab,
  stream: TerminalScrollbackLine["stream"],
  rawText: string,
): void {
  if (!tab.terminalLines) {
    tab.terminalLines = [];
  }
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const parts = normalized.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
  }
  for (const part of parts) {
    tab.terminalLines.push({ stream, text: part });
  }
  if (tab.terminalLines.length > MAX_SCROLLBACK_LINES) {
    tab.terminalLines.splice(0, tab.terminalLines.length - MAX_SCROLLBACK_LINES);
  }
}

function renderOutputLines(outputEl: HTMLElement, lines: readonly TerminalScrollbackLine[]): void {
  const fragment = document.createDocumentFragment();
  for (const entry of lines) {
    const row = document.createElement("div");
    row.className = `terminal-line terminal-line-${entry.stream}`;
    const segments = parseAnsiText(entry.text);
    if (segments.length === 0) {
      row.textContent = " ";
    } else {
      for (const seg of segments) {
        const span = document.createElement("span");
        const classes: string[] = [];
        if (seg.fgClass) classes.push(seg.fgClass);
        if (seg.bold) classes.push("term-bold");
        if (seg.dim) classes.push("term-dim");
        if (classes.length > 0) {
          span.className = classes.join(" ");
        }
        span.textContent = seg.text;
        row.append(span);
      }
    }
    fragment.append(row);
  }
  outputEl.replaceChildren(fragment);
  outputEl.scrollTop = outputEl.scrollHeight;
}

export async function openTerminalTab(ctx: ShellContext): Promise<void> {
  const { state, api } = ctx;
  ctx.clearError();
  ctx.hideSiblingPopover();

  const activeChat = getActiveChat(state);
  if (!activeChat || activeChat.owningBinding.kind !== "project") {
    ctx.showError(
      "STANDALONE_DISABLED",
      "Integrated terminal is disabled in standalone chats; open a project workspace first.",
    );
    return;
  }

  const owningBinding = activeChat.owningBinding;
  const created = await api.createTerminalSession(owningBinding.workspaceId, 100, 30);
  if (!created.ok) {
    ctx.showError(created.code, created.message);
    return;
  }

  terminalTabCounter += 1;
  const tabKey = `terminal:${owningBinding.workspaceId}:${terminalTabCounter}`;
  const tab: OpenTab = {
    tabKey,
    kind: "terminal",
    title: `${owningBinding.workspaceDisplayName} (${created.shellLabel})`,
    owningBinding,
    terminalSessionId: created.sessionId,
    terminalShellLabel: created.shellLabel,
    terminalLines: [
      {
        stream: "system",
        text: `Started ${created.shellLabel} in ${created.canonicalCwd} (Win32 Job Object supervised)`,
      },
    ],
    terminalRunning: true,
    terminalExitCode: null,
    terminalHistory: [],
    terminalHistoryIdx: -1,
  };

  state.openTabs.push(tab);
  await ctx.activateTab(tabKey);
}

export async function restartTerminalTab(ctx: ShellContext, tabKey: string): Promise<void> {
  const { state, api } = ctx;
  const tab = state.openTabs.find((t) => t.tabKey === tabKey);
  if (!tab || tab.kind !== "terminal" || tab.owningBinding?.kind !== "project") {
    return;
  }

  if (tab.terminalSessionId) {
    await api.killTerminalSession(tab.terminalSessionId);
  }

  const created = await api.createTerminalSession(tab.owningBinding.workspaceId, 100, 30);
  if (!created.ok) {
    ctx.showError(created.code, created.message);
    return;
  }

  tab.terminalSessionId = created.sessionId;
  tab.terminalShellLabel = created.shellLabel;
  tab.terminalRunning = true;
  tab.terminalExitCode = null;
  appendTerminalLines(tab, "system", `Restarted ${created.shellLabel} in ${created.canonicalCwd}`);

  if (state.activeTabKey === tab.tabKey) {
    ctx.renderToolbar(tab);
    renderTerminalTab(ctx, tab);
  }
}

export function clearTerminalTab(ctx: ShellContext, tabKey: string): void {
  const tab = ctx.state.openTabs.find((t) => t.tabKey === tabKey);
  if (!tab || tab.kind !== "terminal") {
    return;
  }
  tab.terminalLines = [];
  if (ctx.state.activeTabKey === tab.tabKey) {
    const outputEl = ctx.els.terminalViewerEl.querySelector<HTMLElement>(
      '[data-testid="terminal-output"]',
    );
    if (outputEl) {
      outputEl.replaceChildren();
    }
  }
}

export async function killTerminalTab(ctx: ShellContext, tabKey: string): Promise<void> {
  const tab = ctx.state.openTabs.find((t) => t.tabKey === tabKey);
  if (!tab || tab.kind !== "terminal" || !tab.terminalSessionId) {
    return;
  }
  const sid = tab.terminalSessionId;
  tab.terminalRunning = false;
  await ctx.api.killTerminalSession(sid);
  if (ctx.state.activeTabKey === tab.tabKey) {
    ctx.renderToolbar(tab);
    renderTerminalTab(ctx, tab);
  }
}

export function handleTerminalOutput(ctx: ShellContext, event: TerminalOutputEvent): void {
  const tab = getAllOpenTabs(ctx.state).find(
    (t) => t.kind === "terminal" && t.terminalSessionId === event.sessionId,
  );
  if (!tab) return;

  appendTerminalLines(tab, event.stream, event.data);
  const urlsChanged = recordTerminalLocalhostUrls(tab, event.data);
  if (ctx.state.activeTabKey === tab.tabKey) {
    const outputEl = ctx.els.terminalViewerEl.querySelector<HTMLElement>(
      '[data-testid="terminal-output"]',
    );
    if (outputEl) {
      renderOutputLines(outputEl, tab.terminalLines ?? []);
    }
    if (urlsChanged) {
      const barEl = ctx.els.terminalViewerEl.querySelector<HTMLElement>(
        '[data-testid="terminal-localhost-bar"]',
      );
      if (barEl) {
        renderLocalhostBar(ctx, barEl, tab.terminalLocalhostUrls ?? []);
      }
    }
  }
}

export function handleTerminalExit(ctx: ShellContext, event: TerminalExitEvent): void {
  const tab = getAllOpenTabs(ctx.state).find(
    (t) => t.kind === "terminal" && t.terminalSessionId === event.sessionId,
  );
  if (!tab) return;

  tab.terminalRunning = false;
  tab.terminalExitCode = event.exitCode;
  appendTerminalLines(
    tab,
    "system",
    `Process exited (code: ${event.exitCode ?? "null"}${event.signal ? `, signal: ${event.signal}` : ""}).`,
  );
  if (ctx.state.activeTabKey === tab.tabKey) {
    ctx.renderToolbar(tab);
    renderTerminalTab(ctx, tab);
  }
}

export function renderTerminalTab(ctx: ShellContext, tab: OpenTab): void {
  const host = ctx.els.terminalViewerEl;
  host.innerHTML = "";
  if (tab.kind !== "terminal") {
    return;
  }

  const localhostBar = document.createElement("div");
  localhostBar.className = "terminal-localhost-bar hidden";
  localhostBar.dataset.testid = "terminal-localhost-bar";
  renderLocalhostBar(ctx, localhostBar, tab.terminalLocalhostUrls ?? []);

  const outputEl = document.createElement("div");
  outputEl.className = "terminal-output";
  outputEl.dataset.testid = "terminal-output";
  renderOutputLines(outputEl, tab.terminalLines ?? []);

  const form = document.createElement("form");
  form.className = "terminal-input-bar";

  const prompt = document.createElement("span");
  prompt.className = "terminal-prompt";
  const wsName =
    tab.owningBinding?.kind === "project" ? tab.owningBinding.workspaceDisplayName : "shell";
  prompt.textContent = `${wsName}>`;

  const input = document.createElement("input");
  input.type = "text";
  input.className = "terminal-input";
  input.dataset.testid = "terminal-input";
  input.placeholder = tab.terminalRunning
    ? "Type a command and press Enter..."
    : "Terminal exited — click Restart to start a new session";
  input.disabled = !tab.terminalRunning;

  const sendBtn = document.createElement("button");
  sendBtn.type = "submit";
  sendBtn.className = "btn btn-primary";
  sendBtn.dataset.testid = "terminal-send-btn";
  sendBtn.textContent = "Run";
  sendBtn.disabled = !tab.terminalRunning;

  input.addEventListener("keydown", (ev) => {
    const history = tab.terminalHistory ?? [];
    if (history.length === 0) return;
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      const idx =
        tab.terminalHistoryIdx === undefined || tab.terminalHistoryIdx === -1
          ? history.length - 1
          : Math.max(0, tab.terminalHistoryIdx - 1);
      tab.terminalHistoryIdx = idx;
      input.value = history[idx] ?? "";
    } else if (ev.key === "ArrowDown") {
      ev.preventDefault();
      if (tab.terminalHistoryIdx === undefined || tab.terminalHistoryIdx === -1) return;
      const nextIdx = tab.terminalHistoryIdx + 1;
      if (nextIdx >= history.length) {
        tab.terminalHistoryIdx = -1;
        input.value = "";
      } else {
        tab.terminalHistoryIdx = nextIdx;
        input.value = history[nextIdx] ?? "";
      }
    }
  });

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const cmd = input.value;
    if (!cmd.trim() || !tab.terminalSessionId || !tab.terminalRunning) {
      return;
    }
    input.value = "";
    tab.terminalHistory = tab.terminalHistory ?? [];
    tab.terminalHistory.push(cmd);
    if (tab.terminalHistory.length > 200) {
      tab.terminalHistory.shift();
    }
    tab.terminalHistoryIdx = -1;

    appendTerminalLines(tab, "input", `> ${cmd}`);
    renderOutputLines(outputEl, tab.terminalLines ?? []);

    const res = await ctx.api.writeTerminalInput(tab.terminalSessionId, `${cmd}\r\n`);
    if (!res.ok && res.error) {
      appendTerminalLines(tab, "stderr", res.error);
      renderOutputLines(outputEl, tab.terminalLines ?? []);
    }
  });

  form.append(prompt, input, sendBtn);
  host.append(localhostBar, outputEl, form);

  if (tab.terminalRunning) {
    input.focus();
  }
}
