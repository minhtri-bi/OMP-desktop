const SYSTEM_NOTICE_BLOCK_RE = /<system-notice\b[^>]*>[\s\S]*?<\/system-notice>/gi;
const UNCLOSED_SYSTEM_NOTICE_RE = /<system-notice\b[^>]*>[\s\S]*$/i;

function hasSystemNoticeMarkup(text: string): boolean {
  return /<system-notice\b/i.test(text);
}

/**
 * Strips internal `<system-notice>...</system-notice>` blocks emitted by OMP or extensions.
 * When `stripUnclosedTail` is true (streaming updates), also hides an incomplete trailing
 * `<system-notice...` block so internal prompts never flash in the live streaming card.
 */
export function stripSystemNotices(text: string, stripUnclosedTail = false): string {
  if (!hasSystemNoticeMarkup(text)) {
    return text;
  }
  let cleaned = text.replace(SYSTEM_NOTICE_BLOCK_RE, "");
  if (stripUnclosedTail) {
    cleaned = cleaned.replace(UNCLOSED_SYSTEM_NOTICE_RE, "");
  }
  return cleaned.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/(?:\r?\n[ \t]*)+$/, "");
}

function isAllowedChatRole(role: unknown): role is "assistant" | "system" {
  return role === "assistant" || role === "system";
}

function isHiddenOrInternalMessage(msg: Record<string, unknown>): boolean {
  if (!isAllowedChatRole(msg.role)) {
    return true;
  }
  if (msg.display === false) {
    return true;
  }
  if (typeof msg.customType === "string" && msg.customType.length > 0) {
    return true;
  }
  return false;
}

/**
 * Returns true only for genuine user-facing assistant/system messages whose completion
 * should finalize streaming state (excludes internal roles, `display: false`, custom
 * extension notices, and pure `<system-notice>` frames).
 */
export function isUserFacingOmpMessage(rawMessage: unknown): boolean {
  if (!rawMessage || typeof rawMessage !== "object") {
    return false;
  }
  const msg = rawMessage as Record<string, unknown>;
  if (isHiddenOrInternalMessage(msg)) {
    return false;
  }
  const rawText = extractRawText(msg);
  if (
    rawText !== null &&
    hasSystemNoticeMarkup(rawText) &&
    stripSystemNotices(rawText, false).trim().length === 0
  ) {
    return false;
  }
  return true;
}

function extractRawText(msg: Record<string, unknown>): string | null {
  if (typeof msg.text === "string" && msg.text.length > 0) {
    return msg.text;
  }
  if (typeof msg.content === "string" && msg.content.length > 0) {
    return msg.content;
  }
  if (Array.isArray(msg.content)) {
    const parts: string[] = [];
    for (const block of msg.content) {
      if (block && typeof block === "object") {
        const record = block as Record<string, unknown>;
        if (record.type === "text" && typeof record.text === "string") {
          parts.push(record.text);
        }
      }
    }
    const joined = parts.join("\n");
    if (joined.length > 0) {
      return joined;
    }
  }
  return null;
}

export function extractAssistantText(
  rawMessage: unknown,
): { role: "assistant" | "system"; text: string } | null {
  if (!rawMessage || typeof rawMessage !== "object") {
    return null;
  }
  const msg = rawMessage as Record<string, unknown>;
  if (isHiddenOrInternalMessage(msg)) {
    return null;
  }
  const normalizedRole: "assistant" | "system" = msg.role === "system" ? "system" : "assistant";
  const rawText = extractRawText(msg);
  if (rawText === null) {
    return null;
  }
  const cleaned = stripSystemNotices(rawText, false);
  if (cleaned.trim().length === 0) {
    return null;
  }
  return { role: normalizedRole, text: cleaned };
}

/**
 * Extracts updated partial assistant text from an OMP `message_update` frame.
 * Prefers authoritative partial `message` snapshots when present, falling back to `text_delta` / `delta`.
 * Drops internal/hidden roles (`developer`, `custom`, `tool`, `toolResult`, `user`, `display: false`)
 * and strips `<system-notice>...</system-notice>` blocks.
 */
export function extractStreamingUpdateText(rawPayload: unknown, previousText: string): string | null {
  if (!rawPayload || typeof rawPayload !== "object") {
    return null;
  }
  const payload = rawPayload as Record<string, unknown>;

  if (payload.message && typeof payload.message === "object") {
    const msgRecord = payload.message as Record<string, unknown>;
    if (isHiddenOrInternalMessage(msgRecord)) {
      return null;
    }
    const rawText = extractRawText(msgRecord);
    if (rawText !== null) {
      const cleaned = stripSystemNotices(rawText, true);
      if (cleaned.trim().length === 0) {
        return hasSystemNoticeMarkup(rawText) ? null : previousText;
      }
      return cleaned;
    }
  }

  if (payload.assistantMessageEvent && typeof payload.assistantMessageEvent === "object") {
    const ev = payload.assistantMessageEvent as Record<string, unknown>;
    if (
      (ev.type === "text_delta" || ev.type === undefined) &&
      typeof ev.delta === "string"
    ) {
      const combined = previousText + ev.delta;
      const cleaned = stripSystemNotices(combined, true);
      if (hasSystemNoticeMarkup(combined) && cleaned.trim().length === 0) {
        return null;
      }
      return cleaned;
    }
    // Non-text streaming activity (e.g., thinking_delta / toolcall_delta) keeps streaming card visible
    return previousText;
  }

  if (typeof payload.delta === "string") {
    const combined = previousText + payload.delta;
    const cleaned = stripSystemNotices(combined, true);
    if (hasSystemNoticeMarkup(combined) && cleaned.trim().length === 0) {
      return null;
    }
    return cleaned;
  }

  if (typeof payload.text === "string") {
    const cleaned = stripSystemNotices(payload.text, true);
    if (hasSystemNoticeMarkup(payload.text) && cleaned.trim().length === 0) {
      return null;
    }
    return cleaned;
  }

  return previousText;
}
