import type { Session } from "electron";

export const SHELL_CSP_META =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; worker-src 'self' blob:; connect-src 'self';";

export const SHELL_CSP_HEADER = `${SHELL_CSP_META} frame-ancestors 'none';`;

/**
 * Enforces the strict shell Content-Security-Policy response header on the default shell session
 * for local `file://` shell assets without altering isolated preview/browser partitions.
 */
export function installShellCspHeaderGuard(targetSession: Session): void {
  targetSession.webRequest.onHeadersReceived((details, callback) => {
    if (!details.url.startsWith("file://")) {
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
