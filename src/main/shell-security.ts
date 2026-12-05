import fs from "node:fs";
import path from "node:path";
import type { BrowserWindow, CustomScheme, Session } from "electron";
import { mimeTypeForPath } from "./preview-policy";

export const SHELL_PROTOCOL_SCHEME = "omp-shell";
export const SHELL_ORIGIN = `${SHELL_PROTOCOL_SCHEME}://app`;
export const SHELL_ENTRY_URL = `${SHELL_ORIGIN}/index.html`;

export const SHELL_CSP_META =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; worker-src 'self' blob:; connect-src 'self';";

export const SHELL_CSP_HEADER = `${SHELL_CSP_META} frame-ancestors 'none';`;

export function getShellSchemePrivilege(): CustomScheme {
  return {
    scheme: SHELL_PROTOCOL_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  };
}

export type ShellAssetResolution =
  | { ok: true; filePath: string }
  | { ok: false; status: number; reason: string };

/**
 * Resolves an `omp-shell://app/...` request strictly inside the packaged/built renderer root.
 */
export function resolveShellAssetPath(
  rendererRoot: string,
  requestUrl: string,
): ShellAssetResolution {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return { ok: false, status: 400, reason: "Invalid shell asset URL." };
  }

  if (parsed.protocol.toLowerCase() !== `${SHELL_PROTOCOL_SCHEME}:`) {
    return { ok: false, status: 403, reason: "Unsupported shell protocol scheme." };
  }
  if (parsed.hostname.toLowerCase() !== "app") {
    return { ok: false, status: 403, reason: "Unknown shell host." };
  }
  const rawAfterScheme = requestUrl.slice(`${SHELL_PROTOCOL_SCHEME}://`.length);
  if (/(?:^|[\\/])(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:[\\/?#]|$)/i.test(rawAfterScheme)) {
    return { ok: false, status: 403, reason: "Path traversal segments are not allowed." };
  }

  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(parsed.pathname);
  } catch {
    return { ok: false, status: 400, reason: "Malformed shell asset path encoding." };
  }

  if (decodedPathname.includes("\0") || decodedPathname.includes("\\")) {
    return { ok: false, status: 403, reason: "Disallowed characters in shell asset path." };
  }

  const rawSegments = decodedPathname.replace(/^\/+/, "").split("/").filter(Boolean);
  const segments = rawSegments.length === 0 ? ["index.html"] : rawSegments;
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return { ok: false, status: 403, reason: "Path traversal segments are not allowed." };
  }

  const normalizedRoot = path.resolve(rendererRoot);
  const candidate = path.resolve(normalizedRoot, ...segments);
  const rootPrefix = normalizedRoot.endsWith(path.sep)
    ? normalizedRoot
    : `${normalizedRoot}${path.sep}`;

  if (
    candidate.toLowerCase() !== normalizedRoot.toLowerCase() &&
    !candidate.toLowerCase().startsWith(rootPrefix.toLowerCase())
  ) {
    return { ok: false, status: 403, reason: "Shell asset path escaped renderer root." };
  }

  return { ok: true, filePath: candidate };
}

/**
 * Enforces the strict shell Content-Security-Policy response header on the default shell session
 * without altering isolated preview/browser partitions.
 */
export function installShellCspHeaderGuard(targetSession: Session): void {
  targetSession.webRequest.onHeadersReceived((details, callback) => {
    if (
      !details.url.startsWith(`${SHELL_ORIGIN}/`) &&
      !details.url.startsWith("file://")
    ) {
      callback({ responseHeaders: details.responseHeaders });
      return;
    }
    const headers: Record<string, string | string[]> = { ...(details.responseHeaders ?? {}) };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "content-security-policy") {
        delete headers[key];
      }
    }
    headers["Content-Security-Policy"] = [SHELL_CSP_HEADER];
    callback({ responseHeaders: headers });
  });
}

/**
 * Serves the desktop shell renderer assets from `omp-shell://app/` on the default session so
 * `GrantFileProtocolExtraPrivileges: false` stays locked while ES modules & PDF.js workers work
 * identically inside `app.asar` and unpacked dev builds.
 */
export function installShellProtocolAndCsp(targetSession: Session, rendererRoot: string): void {
  targetSession.protocol.handle(SHELL_PROTOCOL_SCHEME, async (request) => {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const resolved = resolveShellAssetPath(rendererRoot, request.url);
    if (!resolved.ok) {
      return new Response(resolved.reason, { status: resolved.status });
    }

    try {
      const body = await fs.promises.readFile(resolved.filePath);
      return new Response(method === "HEAD" ? null : body, {
        status: 200,
        headers: {
          "Content-Type": mimeTypeForPath(resolved.filePath),
          "Content-Security-Policy": SHELL_CSP_HEADER,
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    } catch {
      return new Response("Shell asset not found", { status: 404 });
    }
  });

  installShellCspHeaderGuard(targetSession);
}

export interface PackagedSmokePayload {
  ok: boolean;
  url: string;
  title: string;
  hasBridge: boolean;
  stylesheetsCount: number;
  chatItemsCount: number;
  hasOpenFolderBtn: boolean;
  hasRuntimeBadge: boolean;
  hasComposerInput: boolean;
  loadFailures: string[];
  consoleErrors: string[];
}

/**
 * Test-only packaged startup verification helper (gated on `OMP_DESKTOP_SMOKE_EXIT=1`).
 * Proves that the real packaged Electron binary loads `omp-shell://app/index.html`, stylesheet,
 * ES module renderer, preload `window.ompDesktop` bridge, and initial IPC bootstrap cleanly.
 */
export function attachPackagedSmokeProbe(mainWindow: BrowserWindow): {
  recordLoadError: (reason: string) => void;
  waitAndEmit: () => Promise<void>;
} {
  const loadFailures: string[] = [];
  const consoleErrors: string[] = [];
  const wc = mainWindow.webContents;

  wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    loadFailures.push(`${errorCode}:${errorDescription}:${validatedURL}`);
  });
  wc.on("console-message", (event: unknown, legacyLevel?: number, legacyMessage?: string) => {
    const evObj = event as { level?: number; message?: string } | null;
    const level = typeof legacyLevel === "number" ? legacyLevel : evObj?.level ?? 0;
    const message = typeof legacyMessage === "string" ? legacyMessage : evObj?.message ?? "";
    if (level >= 2 && message) {
      consoleErrors.push(message);
    }
  });

  const probeDom = async (): Promise<Omit<PackagedSmokePayload, "ok" | "loadFailures" | "consoleErrors">> => {
    const raw = (await wc.executeJavaScript(
      `(() => ({
        url: window.location.href,
        title: document.title,
        hasBridge: typeof window.ompDesktop === "object" && window.ompDesktop !== null,
        stylesheetsCount: document.styleSheets.length,
        chatItemsCount: document.querySelector("#chat-list")?.children.length ?? 0,
        hasOpenFolderBtn: Boolean(document.querySelector('[data-testid="open-folder-btn"]')),
        hasRuntimeBadge: Boolean(document.querySelector('[data-testid="runtime-badge"]')),
        hasComposerInput: Boolean(document.querySelector('[data-testid="composer-input"]'))
      }))()`,
      true,
    )) as Omit<PackagedSmokePayload, "ok" | "loadFailures" | "consoleErrors">;
    return raw;
  };

  return {
    recordLoadError(reason: string): void {
      loadFailures.push(reason);
    },
    async waitAndEmit(): Promise<void> {
      const deadline = Date.now() + 5000;
      let snapshot: Omit<PackagedSmokePayload, "ok" | "loadFailures" | "consoleErrors"> = {
        url: wc.getURL(),
        title: "",
        hasBridge: false,
        stylesheetsCount: 0,
        chatItemsCount: 0,
        hasOpenFolderBtn: false,
        hasRuntimeBadge: false,
        hasComposerInput: false,
      };

      while (Date.now() < deadline && !mainWindow.isDestroyed()) {
        try {
          snapshot = await probeDom();
          if (
            snapshot.hasBridge &&
            snapshot.stylesheetsCount >= 1 &&
            snapshot.chatItemsCount >= 1 &&
            snapshot.hasOpenFolderBtn &&
            snapshot.hasRuntimeBadge &&
            snapshot.hasComposerInput
          ) {
            break;
          }
        } catch {
          // Wait until renderer finishes booting
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      const payload: PackagedSmokePayload = {
        ...snapshot,
        loadFailures,
        consoleErrors,
        ok:
          snapshot.url === SHELL_ENTRY_URL &&
          snapshot.hasBridge &&
          snapshot.stylesheetsCount >= 1 &&
          snapshot.chatItemsCount >= 1 &&
          snapshot.hasOpenFolderBtn &&
          snapshot.hasRuntimeBadge &&
          snapshot.hasComposerInput &&
          loadFailures.length === 0 &&
          consoleErrors.length === 0,
      };
      process.stdout.write(`OMP_DESKTOP_PACKAGED_SMOKE_JSON:${JSON.stringify(payload)}\n`);
    },
  };
}
