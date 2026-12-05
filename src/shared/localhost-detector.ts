export const DEFAULT_BROWSER_HOME_URL = "https://www.google.com/";

const GOOGLE_SEARCH_BASE = "https://www.google.com/search?q=";

const LOCALHOST_URL_RE =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5})(?:\/[^\s<>'"`)\]}]*|\?[^\s<>'"`)\]}]*|#[^\s<>'"`)\]}]*)?/gi;

const EXPLICIT_SCHEME_WITH_SLASHES_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const EXPLICIT_COLON_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const WINDOWS_DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/;
const BARE_LOOPBACK_RE = /^(localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?(?:[/?#].*)?$/i;
const BARE_IPV4_RE = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d+))?(?:[/?#].*)?$/;
const AUTHORITY_AND_REST_RE = /^([^/?#]+)([/?#].*)?$/;
const HOST_PORT_RE = /^(.+):(\d+)$/;
const DOMAIN_LABEL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const TLD_LABEL_RE = /^(?:[a-zA-Z]{2,63}|xn--[a-zA-Z0-9-]{2,59})$/;

// Known URI schemes (including dangerous schemes) that may appear without `//`
// and MUST be preserved verbatim so Main-process `validateNavigationUrl` explicitly rejects them.
const PRESERVED_COLON_SCHEMES = new Set([
  "http",
  "https",
  "file",
  "javascript",
  "data",
  "vbscript",
  "ms-msdt",
  "cmd",
  "shell",
  "powershell",
  "smb",
  "ftp",
  "ws",
  "wss",
  "chrome",
  "chrome-extension",
  "devtools",
  "omp-shell",
  "omp-preview",
  "about",
  "blob",
  "mailto",
  "tel",
  "view-source",
]);

function isValidPort(portStr: string): boolean {
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isValidIpv4Host(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) {
    return false;
  }
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const value = Number(part);
    return Number.isInteger(value) && value >= 0 && value <= 255;
  });
}

function isValidBareDomain(host: string): boolean {
  if (!host || host.length > 253 || !host.includes(".") || host.startsWith(".") || host.endsWith(".")) {
    return false;
  }
  const labels = host.split(".");
  if (labels.length < 2) {
    return false;
  }
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) {
      return false;
    }
  }
  const tld = labels[labels.length - 1] ?? "";
  return TLD_LABEL_RE.test(tld);
}

function isSingleLabelHost(host: string): boolean {
  return Boolean(host) && !host.includes(".") && DOMAIN_LABEL_RE.test(host);
}

function stripTrailingPunctuation(raw: string): string {
  return raw.replace(/[.,;:!?)\]}"'`]+$/g, "");
}

function canParseUrl(candidate: string): boolean {
  try {
    new URL(candidate);
    return true;
  } catch {
    return false;
  }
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
 * Normalizes user address-bar input for Browser Pro:
 * - Keeps explicit schemes (`http://`, `https://`, and dangerous schemes like `file://`,
 *   `javascript:`, `data:`, `omp-shell://`, `omp-preview://`, `ms-msdt:`, etc.) verbatim so
 *   Main-process `validateNavigationUrl` explicitly validates or blocks them.
 * - Normalizes bare `localhost` / `127.0.0.1` / `[::1]` (with or without port/path) to `http://...`.
 * - Normalizes bare domains (e.g. `google.com`, `github.com/org/repo`, `docs.python.org/3/`) to `https://...`.
 * - Normalizes plain search queries (contains whitespace or no dot/port and not loopback) to Google Search.
 */
export function normalizeBrowserUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }

  // 1. Preserve explicit `scheme://...` URLs verbatim (including dangerous ones).
  if (EXPLICIT_SCHEME_WITH_SLASHES_RE.test(trimmed)) {
    return trimmed;
  }

  // 2. Preserve Windows local paths (`C:\...`) verbatim so policy rejects them instead of searching Google.
  if (WINDOWS_DRIVE_PATH_RE.test(trimmed)) {
    return trimmed;
  }

  // 3. Preserve known colon-only URI schemes (e.g. `javascript:`, `data:`, `ms-msdt:`, `cmd:`, `shell:`).
  const schemeMatch = EXPLICIT_COLON_SCHEME_RE.exec(trimmed);
  if (schemeMatch) {
    const scheme = (schemeMatch[1] ?? "").toLowerCase();
    if (PRESERVED_COLON_SCHEMES.has(scheme) || scheme.startsWith("ms-")) {
      return trimmed;
    }
  }

  // 4. Normalize bare loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) with or without port/path.
  const loopbackMatch = BARE_LOOPBACK_RE.exec(trimmed);
  if (loopbackMatch) {
    const portStr = loopbackMatch[2];
    if (portStr !== undefined && !isValidPort(portStr)) {
      return trimmed;
    }
    const candidate = `http://${trimmed}`;
    return canParseUrl(candidate) ? candidate : trimmed;
  }

  // 5. Any input containing whitespace (and not a preserved dangerous scheme) is a web search query.
  if (/\s/.test(trimmed)) {
    return `${GOOGLE_SEARCH_BASE}${encodeURIComponent(trimmed)}`;
  }

  // 6. Bare IPv4 address (e.g. `192.168.1.10:8080/app`) -> `http://...`
  const ipv4Match = BARE_IPV4_RE.exec(trimmed);
  if (ipv4Match) {
    const ipHost = ipv4Match[1] ?? "";
    const portStr = ipv4Match[2];
    if (isValidIpv4Host(ipHost)) {
      if (portStr !== undefined && !isValidPort(portStr)) {
        return trimmed;
      }
      const candidate = `http://${trimmed}`;
      return canParseUrl(candidate) ? candidate : trimmed;
    }
  }

  // 7. Bare domain or host:port (e.g. `google.com`, `github.com/org/repo`, `docs.python.org/3/`, `devbox:3000`).
  const parts = AUTHORITY_AND_REST_RE.exec(trimmed);
  if (parts) {
    const authority = parts[1] ?? "";
    const hostPortMatch = HOST_PORT_RE.exec(authority);
    if (hostPortMatch) {
      const host = hostPortMatch[1] ?? "";
      const portStr = hostPortMatch[2] ?? "";
      if (isValidBareDomain(host)) {
        if (!isValidPort(portStr)) {
          return trimmed;
        }
        const candidate = `https://${trimmed}`;
        return canParseUrl(candidate) ? candidate : trimmed;
      }
      if (isSingleLabelHost(host)) {
        if (!isValidPort(portStr)) {
          return trimmed;
        }
        const candidate = `http://${trimmed}`;
        return canParseUrl(candidate) ? candidate : trimmed;
      }
    } else if (isValidBareDomain(authority)) {
      const candidate = `https://${trimmed}`;
      return canParseUrl(candidate) ? candidate : trimmed;
    }
  }

  // 8. Plain search text (no dot/port and not localhost, e.g. `electron`).
  return `${GOOGLE_SEARCH_BASE}${encodeURIComponent(trimmed)}`;
}
