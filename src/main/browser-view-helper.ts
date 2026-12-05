import fs from "node:fs";
import type { Session, WebContentsView } from "electron";
import { resolvePreviewSubresource } from "./path-resolver";
import {
  mimeTypeForPath,
  PREVIEW_PROTOCOL_SCHEME,
  shouldAllowPreviewNetworkRequest,
  validateNavigationUrl,
} from "./preview-policy";

export interface PreviewScopeRegistration {
  token: string;
  canonicalRoot: string;
  singleFileOnlyCanonicalPath?: string;
}

export interface IsolatedViewEventTarget {
  tabKey: string;
  kind: "html-preview" | "browser";
  workspaceToken?: string;
  allowExternalNetwork: boolean;
  currentUrl: string;
  loadFailureReported: boolean;
}

export interface IsolatedViewEventCallbacks {
  emitNavState: () => void;
  onRequestNewBrowserTab: (url: string) => void;
  onBlockedNavigation: (tabKey: string, url: string, reason: string) => void;
  onRequestQuickSearch?: () => void;
}

export interface LoadErrorDetails {
  code: number;
  description: string;
  isBenignAbort: boolean;
}

/**
 * Strips Electron and desktop-app tokens from Chromium's default User-Agent string
 * so modern websites (Google, GitHub, Cloudflare, etc.) treat Browser Pro as standard Chrome.
 */
export function buildCleanBrowserUserAgent(defaultUserAgent: string): string {
  const cleaned = defaultUserAgent
    .replace(/(\(KHTML,\s*like\s*Gecko\))\s+.*?(?=Chrome\/)/i, "$1 ")
    .replace(/\s+Electron\/[^\s]+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || defaultUserAgent;
}

export function isBenignLoadAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const errObj = error as { errno?: unknown; errorCode?: unknown; code?: unknown; message?: unknown };
  if (errObj.errno === -3 || errObj.errorCode === -3 || errObj.code === "ERR_ABORTED") {
    return true;
  }
  if (typeof errObj.message === "string") {
    return errObj.message.includes("ERR_ABORTED") || errObj.message.includes("(-3)");
  }
  return false;
}

export function extractLoadErrorDetails(error: unknown): LoadErrorDetails {
  const isBenignAbort = isBenignLoadAbortError(error);
  if (error && typeof error === "object") {
    const errObj = error as { errno?: unknown; errorCode?: unknown; code?: unknown; message?: unknown };
    const code =
      typeof errObj.errno === "number"
        ? errObj.errno
        : typeof errObj.errorCode === "number"
          ? errObj.errorCode
          : -2;
    const description =
      typeof errObj.code === "string" && errObj.code.trim()
        ? errObj.code.trim()
        : typeof errObj.message === "string" && errObj.message.trim()
          ? errObj.message.trim()
          : `ERR_FAILED (${code})`;
    return { code, description, isBenignAbort };
  }
  return {
    code: -2,
    description: typeof error === "string" && error.trim() ? error.trim() : "ERR_FAILED",
    isBenignAbort,
  };
}

export function formatBrowserLoadFailure(url: string, errorCode: number, errorDescription: string): string {
  const desc = errorDescription.trim() || `error ${errorCode}`;
  if (errorCode === -105 || desc.includes("ERR_NAME_NOT_RESOLVED")) {
    return `Could not resolve host for ${url} (${desc}). Check the address or network connection.`;
  }
  if (errorCode === -102 || desc.includes("ERR_CONNECTION_REFUSED")) {
    return `Connection refused by ${url} (${desc}). Check that the server is running.`;
  }
  if (errorCode === -106 || desc.includes("ERR_INTERNET_DISCONNECTED")) {
    return `No internet connection while loading ${url} (${desc}).`;
  }
  if (
    errorCode === -118 ||
    errorCode === -7 ||
    desc.includes("ERR_CONNECTION_TIMED_OUT") ||
    desc.includes("ERR_TIMED_OUT")
  ) {
    return `Connection timed out while loading ${url} (${desc}).`;
  }
  if ((errorCode <= -200 && errorCode >= -219) || desc.includes("ERR_CERT_")) {
    return `TLS certificate error while loading ${url} (${desc}).`;
  }
  return `Failed to load ${url}: ${desc}`;
}

export function installSessionPermissionDenial(targetSession: Session): void {
  targetSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  targetSession.setPermissionCheckHandler(() => false);
  targetSession.setDevicePermissionHandler(() => false);
}

export function installPreviewProtocolHandler(
  previewSession: Session,
  getScopeByToken: (token: string) => PreviewScopeRegistration | undefined,
): void {
  previewSession.protocol.handle(PREVIEW_PROTOCOL_SCHEME, async (request) => {
    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return new Response("Invalid preview URL", { status: 400 });
    }

    const scope = getScopeByToken(parsed.hostname.toLowerCase());
    if (!scope) {
      return new Response("Unknown preview workspace scope", { status: 403 });
    }

    const resolved = resolvePreviewSubresource(
      scope.canonicalRoot,
      parsed.pathname,
      scope.singleFileOnlyCanonicalPath,
    );
    if (!resolved.ok) {
      return new Response(resolved.reason, { status: resolved.statusCode });
    }

    try {
      const body = await fs.promises.readFile(resolved.canonicalPath);
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": mimeTypeForPath(resolved.canonicalPath),
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    } catch {
      return new Response("Failed to read preview resource", { status: 404 });
    }
  });
}

export function installIsolatedNetworkGuard(
  targetSession: Session,
  defaultKind: "html-preview" | "browser",
  getViewByWebContentsId: (id: number) => Pick<
    IsolatedViewEventTarget,
    "kind" | "workspaceToken" | "allowExternalNetwork"
  > | undefined,
): void {
  targetSession.webRequest.onBeforeRequest((details, callback) => {
    const managed =
      typeof details.webContentsId === "number"
        ? getViewByWebContentsId(details.webContentsId)
        : undefined;
    if (!managed && details.url.startsWith("devtools://devtools/")) {
      callback({ cancel: false });
      return;
    }
    const decision = shouldAllowPreviewNetworkRequest({
      requestUrl: details.url,
      viewKind: managed?.kind ?? defaultKind,
      workspaceToken: managed?.workspaceToken,
      allowExternalNetwork: managed?.allowExternalNetwork ?? (defaultKind === "browser"),
    });
    callback({ cancel: !decision.allowed });
  });
}

export async function loadIsolatedViewUrl(params: {
  managed: IsolatedViewEventTarget;
  view: WebContentsView;
  url: string;
  reportFailureBanner: boolean;
  onBlockedNavigation: (tabKey: string, url: string, reason: string) => void;
  emitNavState: () => void;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { managed, view, url, reportFailureBanner, onBlockedNavigation, emitNavState } = params;
  managed.loadFailureReported = false;
  try {
    await view.webContents.loadURL(url);
    return { ok: true };
  } catch (err) {
    const details = extractLoadErrorDetails(err);
    if (details.isBenignAbort) {
      return { ok: true };
    }
    const message = formatBrowserLoadFailure(url, details.code, details.description);
    if (reportFailureBanner && !managed.loadFailureReported) {
      managed.loadFailureReported = true;
      onBlockedNavigation(managed.tabKey, url, message);
    }
    emitNavState();
    return { ok: false, error: message };
  }
}

export function attachIsolatedViewEvents(
  view: WebContentsView,
  managed: IsolatedViewEventTarget,
  callbacks: IsolatedViewEventCallbacks,
): void {
  const wc = view.webContents;

  wc.on("will-navigate", (event, nextUrl) => {
    const check = validateNavigationUrl(nextUrl, managed.kind, managed.workspaceToken);
    if (!check.allowed) {
      event.preventDefault();
      callbacks.onBlockedNavigation(managed.tabKey, nextUrl, check.reason ?? "Blocked URI.");
    }
  });

  wc.on("will-redirect", (details) => {
    if (!details.isMainFrame) {
      return;
    }
    const check = validateNavigationUrl(details.url, managed.kind, managed.workspaceToken);
    if (!check.allowed) {
      details.preventDefault();
      callbacks.onBlockedNavigation(managed.tabKey, details.url, check.reason ?? "Blocked redirect URI.");
    }
  });

  wc.on("did-redirect-navigation", (details) => {
    if (!details.isMainFrame) {
      return;
    }
    managed.currentUrl = details.url;
    callbacks.emitNavState();
  });

  wc.on("did-navigate", (_event, nextUrl) => {
    managed.currentUrl = nextUrl;
    managed.loadFailureReported = false;
    callbacks.emitNavState();
  });

  wc.on("did-navigate-in-page", (_event, nextUrl) => {
    managed.currentUrl = nextUrl;
    callbacks.emitNavState();
  });

  wc.on("did-start-loading", () => callbacks.emitNavState());
  wc.on("did-stop-loading", () => callbacks.emitNavState());
  wc.on("page-title-updated", () => callbacks.emitNavState());
  wc.on("devtools-opened", () => callbacks.emitNavState());
  wc.on("devtools-closed", () => callbacks.emitNavState());

  wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) {
      return;
    }
    const failedUrl = validatedURL || managed.currentUrl;
    const message = formatBrowserLoadFailure(failedUrl, errorCode, errorDescription);
    managed.loadFailureReported = true;
    callbacks.onBlockedNavigation(managed.tabKey, failedUrl, message);
    callbacks.emitNavState();
  });

  wc.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit") {
      return;
    }
    callbacks.onBlockedNavigation(
      managed.tabKey,
      managed.currentUrl,
      `Browser page exited unexpectedly (${details.reason}). Click Reload to retry.`,
    );
    callbacks.emitNavState();
  });

  wc.setWindowOpenHandler(({ url }) => {
    const browserCheck = validateNavigationUrl(url, "browser");
    if (browserCheck.allowed && managed.kind === "browser") {
      callbacks.onRequestNewBrowserTab(url);
    } else if (managed.kind === "browser" && (!url || url === "about:blank")) {
      // Quietly deny blank popup probes while keeping the active browser tab uninterrupted.
    } else {
      callbacks.onBlockedNavigation(
        managed.tabKey,
        url,
        "Popup window blocked in isolated preview/browser view.",
      );
    }
    return { action: "deny" };
  });

  // Route Ctrl/Cmd+P and Ctrl/Cmd+K back to the desktop shell without adding any preload or IPC bridge.
  wc.on("before-input-event", (event, input) => {
    const key = input.key.toLowerCase();
    if (
      input.type === "keyDown" &&
      (input.control || input.meta) &&
      !input.alt &&
      !input.shift &&
      (key === "p" || key === "k")
    ) {
      event.preventDefault();
      callbacks.onRequestQuickSearch?.();
    }
  });
}
