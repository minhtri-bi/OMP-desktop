import { getActiveChat, type ShellContext } from "../state/shell-state";

export function renderSessionControls(ctx: ShellContext): void {
  const { state, els } = ctx;
  const meta = state.sessionMetaByChatId.get(state.activeChatId);
  const modelLabel = meta?.modelLabel || "(idle)";
  const thinkingLabel = meta?.thinkingLevel || "default";
  const approvalLabel = meta?.approvalMode || "always-ask";

  els.sessionModelPillEl.textContent = `Model: ${modelLabel}`;
  els.sessionThinkingPillEl.textContent = `Thinking: ${thinkingLabel}`;
  els.sessionApprovalPillEl.textContent = `Approval: ${approvalLabel}`;
  const hostEnabled = state.hostToolsEnabledByChatId.has(state.activeChatId);
  els.sessionHostToolsBtn.textContent = hostEnabled ? "Host Tools: On" : "Host Tools: Off";
  els.sessionHostToolsBtn.setAttribute("aria-pressed", String(hostEnabled));
  els.sessionClearBtn.disabled = state.turnActiveChats.has(state.activeChatId);
}

export function renderQueuedMessages(ctx: ShellContext): void {
  const { state, els, api } = ctx;
  const chatId = state.activeChatId;
  const queue = state.queuedMessagesByChatId.get(chatId);
  els.queuedMessagesBarEl.innerHTML = "";

  if (!queue || (queue.steering.length === 0 && queue.followUp.length === 0)) {
    els.queuedMessagesBarEl.classList.add("hidden");
    return;
  }

  els.queuedMessagesBarEl.classList.remove("hidden");

  const header = document.createElement("div");
  header.className = "queued-messages-header";
  header.textContent = `Queued (${queue.steering.length} steer · ${queue.followUp.length} follow-up)`;
  els.queuedMessagesBarEl.append(header);

  const list = document.createElement("div");
  list.className = "queued-messages-list";

  queue.steering.forEach((msgText, idx) => {
    const chip = document.createElement("div");
    chip.className = "queued-chip queued-chip-steer";
    chip.dataset.testid = `queued-steer-item-${idx}`;

    const badge = document.createElement("span");
    badge.className = "queued-badge queued-badge-steer";
    badge.textContent = idx < queue.liveSteered ? "LIVE STEER" : "STEER";

    const text = document.createElement("span");
    text.className = "queued-chip-text";
    text.textContent = msgText;

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "btn-inline";
    removeBtn.dataset.testid = `queued-steer-remove-${idx}`;
    removeBtn.textContent = "Remove";
    removeBtn.disabled = idx < queue.liveSteered;
    removeBtn.addEventListener("click", async () => {
      removeBtn.disabled = true;
      const res = await api.removeQueuedMessage(chatId, msgText, "steering");
      if (!res.ok) {
        removeBtn.disabled = false;
        ctx.showError("OMP_QUEUE", res.error);
      }
    });

    chip.append(badge, text, removeBtn);
    list.append(chip);
  });

  queue.followUp.forEach((msgText, idx) => {
    const chip = document.createElement("div");
    chip.className = "queued-chip queued-chip-followup";
    chip.dataset.testid = `queued-followup-item-${idx}`;

    const badge = document.createElement("span");
    badge.className = "queued-badge queued-badge-followup";
    badge.textContent = "FOLLOW-UP";

    const text = document.createElement("span");
    text.className = "queued-chip-text";
    text.textContent = msgText;

    const promoteBtn = document.createElement("button");
    promoteBtn.type = "button";
    promoteBtn.className = "btn-inline";
    promoteBtn.dataset.testid = `queued-followup-promote-${idx}`;
    promoteBtn.textContent = "Promote";
    promoteBtn.addEventListener("click", async () => {
      promoteBtn.disabled = true;
      const res = await api.promoteQueuedMessage(chatId, msgText);
      if (!res.ok) {
        promoteBtn.disabled = false;
        ctx.showError("OMP_QUEUE", res.error);
      }
    });

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "btn-inline";
    removeBtn.dataset.testid = `queued-followup-remove-${idx}`;
    removeBtn.textContent = "Remove";
    removeBtn.addEventListener("click", async () => {
      removeBtn.disabled = true;
      const res = await api.removeQueuedMessage(chatId, msgText, "followUp");
      if (!res.ok) {
        removeBtn.disabled = false;
        ctx.showError("OMP_QUEUE", res.error);
      }
    });

    chip.append(badge, text, promoteBtn, removeBtn);
    list.append(chip);
  });

  els.queuedMessagesBarEl.append(list);
}

export function wireSessionControlActions(ctx: ShellContext): void {
  const { state, els, api } = ctx;

  els.sessionHostToolsBtn.addEventListener("click", async () => {
    const chat = getActiveChat(state);
    if (!chat) return;
    const nextEnabled = !state.hostToolsEnabledByChatId.has(chat.chatId);
    els.sessionHostToolsBtn.disabled = true;
    try {
      const res = await api.setHostToolsEnabled(chat.chatId, nextEnabled);
      if (!res.ok) {
        ctx.showError("HOST_TOOLS", res.error);
      } else {
        if (res.enabled) {
          state.hostToolsEnabledByChatId.add(chat.chatId);
        } else {
          state.hostToolsEnabledByChatId.delete(chat.chatId);
        }
        ctx.clearError();
        renderSessionControls(ctx);
      }
    } finally {
      els.sessionHostToolsBtn.disabled = false;
    }
  });

  els.sessionClearBtn.addEventListener("click", async () => {
    const chat = getActiveChat(state);
    if (!chat || state.turnActiveChats.has(chat.chatId)) return;
    els.sessionClearBtn.disabled = true;
    try {
      const res = await api.clearContext(chat.chatId);
      if (!res.ok) {
        ctx.showError(res.code ?? "OMP_CLEAR_CONTEXT", res.error);
      } else {
        ctx.clearError();
      }
    } finally {
      els.sessionClearBtn.disabled = state.turnActiveChats.has(state.activeChatId);
    }
  });

  const dispatchQueuedInput = async (mode: "steer" | "followUp"): Promise<void> => {
    const chat = getActiveChat(state);
    const text = els.composerInput.value.trim();
    if (!chat || !text || !state.turnActiveChats.has(chat.chatId)) return;

    if (state.draftSyncTimer) {
      clearTimeout(state.draftSyncTimer);
      state.draftSyncTimer = null;
    }
    els.composerInput.value = "";
    chat.composerDraft = "";
    void api.syncUiState({ draftUpdate: { chatId: chat.chatId, draft: "" } });

    const res =
      mode === "steer"
        ? await api.steerPrompt(chat.chatId, text)
        : await api.followUpPrompt(chat.chatId, text);
    if (!res.ok) {
      ctx.showError("OMP_QUEUE", res.error);
    }
  };

  els.composerSteerBtn.addEventListener("click", () => {
    void dispatchQueuedInput("steer");
  });

  els.composerFollowUpBtn.addEventListener("click", () => {
    void dispatchQueuedInput("followUp");
  });
}
