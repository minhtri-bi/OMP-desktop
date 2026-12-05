const LOCALHOST_URL_RE =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5})(?:\/[^\s<>'"`)\]}]*|\?[^\s<>'"`)\]}]*|#[^\s<>'"`)\]}]*)?/gi;

const BARE_LOCALHOST_RE = /^(localhost|127\.0\.0\.1):(\d{1,5})(?:[/?#].*)?$/i;

function isValidPort(portStr: string): boolean {
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function stripTrailingPunctuation(raw: string): string {
  return raw.replace(/[.,;:!?)\]}"'`]+$/g, "");
}

/**
 * Extracts unique localhost / 127.0.0.1 HTTP(S) preview URLs with valid ports (1..65535)
 * from terminal output or assistant messages.
 */
export function detectLocalhostUrls(text: string): string[] {
  if (!text) {
    return [];
  }
  const seen = new Set<string>();
  const results: string[] = [];

  for (const match of text.matchAll(LOCALHOST_URL_RE)) {
    const portStr = match[1] ?? "";
    if (!isValidPort(portStr)) {
      continue;
    }
    const candidate = stripTrailingPunctuation(match[0]);
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        continue;
      }
      const host = parsed.hostname.toLowerCase();
      if (host !== "localhost" && host !== "127.0.0.1") {
        continue;
      }
      const normalized = parsed.href;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        results.push(normalized);
      }
    } catch {
      // ignore malformed match
    }
  }
  return results;
}

/**
 * Normalizes bare `localhost:<port>[/path]` or `127.0.0.1:<port>[/path]` inputs into `http://...`.
 * Leaves explicit schemes (including dangerous schemes like `file://` or `javascript:`) intact
 * so the Main-process navigation policy validates or rejects them explicitly.
 */
export function normalizeBrowserUrlInput(raw: string): string {
  const trimmed = raw.trim();
  const match = BARE_LOCALHOST_RE.exec(trimmed);
  if (match && isValidPort(match[2] ?? "")) {
    return `http://${trimmed}`;
  }
  return trimmed;
}
