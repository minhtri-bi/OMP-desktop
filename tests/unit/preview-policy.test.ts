import { describe, expect, it } from "vitest";
import {
  buildCleanBrowserUserAgent,
  extractLoadErrorDetails,
  formatBrowserLoadFailure,
  isBenignLoadAbortError,
} from "../../src/main/browser-view-helper";
import {
  PREVIEW_PROTOCOL_SCHEME,
  shouldAllowPreviewNetworkRequest,
  validateNavigationUrl,
} from "../../src/main/preview-policy";

describe("preview-policy (origin isolation, URI blocking, default-blocked network)", () => {
  it("allows same-workspace omp-preview navigation and blocks cross-workspace navigation", () => {
    expect(
      validateNavigationUrl(`${PREVIEW_PROTOCOL_SCHEME}://ws-aaa/web/preview.html`, "html-preview", "ws-aaa")
        .allowed,
    ).toBe(true);

    expect(
      validateNavigationUrl(`${PREVIEW_PROTOCOL_SCHEME}://ws-bbb/web/preview.html`, "html-preview", "ws-aaa")
        .allowed,
    ).toBe(false);
  });

  it("blocks dangerous URI schemes across both html-preview and browser views", () => {
    const blocked = [
      "file:///C:/Windows/win.ini",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "ms-msdt:/id%20PCWDiagnostic",
      "cmd:/c%20calc",
      "shell:AppsFolder",
      "powershell:Get-Process",
      "smb://127.0.0.1/c$",
      "ftp://example.com/file",
      "ws://localhost:5173/hmr",
      "wss://realtime.example.com/socket",
      "omp-shell://app/index.html",
    ];

    for (const url of blocked) {
      expect(validateNavigationUrl(url, "html-preview", "ws-aaa").allowed, url).toBe(false);
      expect(validateNavigationUrl(url, "browser").allowed, url).toBe(false);
    }
    expect(validateNavigationUrl(`${PREVIEW_PROTOCOL_SCHEME}://ws-aaa/web/preview.html`, "browser").allowed).toBe(
      false,
    );
  });

  it("allows ws/wss/http/https/data/blob in browser views while strictly blocking dangerous schemes", () => {
    const allowedBrowserRequests = [
      "https://www.google.com/",
      "http://localhost:5173/app.js",
      "ws://localhost:5173/hmr",
      "wss://realtime.github.com/socket",
      "data:image/png;base64,iVBORw0KGgo=",
      "blob:https://www.google.com/abc-123",
    ];
    for (const requestUrl of allowedBrowserRequests) {
      expect(
        shouldAllowPreviewNetworkRequest({
          requestUrl,
          viewKind: "browser",
          allowExternalNetwork: true,
        }).allowed,
        requestUrl,
      ).toBe(true);
    }

    const blockedBrowserRequests = [
      "file:///C:/Windows/win.ini",
      "ms-msdt:/id%20PCWDiagnostic",
      "cmd:/c%20calc",
      "shell:AppsFolder",
      "powershell:Get-Process",
      "smb://127.0.0.1/c$",
      "javascript:alert(1)",
      "omp-shell://app/index.html",
      `${PREVIEW_PROTOCOL_SCHEME}://ws-aaa/web/preview.html`,
      "ftp://example.com/file",
    ];
    for (const requestUrl of blockedBrowserRequests) {
      expect(
        shouldAllowPreviewNetworkRequest({
          requestUrl,
          viewKind: "browser",
          allowExternalNetwork: true,
        }).allowed,
        requestUrl,
      ).toBe(false);
    }
  });

  it("blocks external HTTP/HTTPS and WebSocket requests on local HTML previews by default and permits HTTP opt-in only", () => {
    const defaultBlocked = shouldAllowPreviewNetworkRequest({
      requestUrl: "https://exfil.example.com/steal",
      viewKind: "html-preview",
      workspaceToken: "ws-aaa",
      allowExternalNetwork: false,
    });
    expect(defaultBlocked.allowed).toBe(false);

    const optInAllowed = shouldAllowPreviewNetworkRequest({
      requestUrl: "https://cdn.example.com/lib.js",
      viewKind: "html-preview",
      workspaceToken: "ws-aaa",
      allowExternalNetwork: true,
    });
    expect(optInAllowed.allowed).toBe(true);

    // WebSockets remain blocked for local html-preview views (allowed for browser views ONLY)
    expect(
      shouldAllowPreviewNetworkRequest({
        requestUrl: "ws://localhost:5173/hmr",
        viewKind: "html-preview",
        workspaceToken: "ws-aaa",
        allowExternalNetwork: true,
      }).allowed,
    ).toBe(false);
    expect(
      shouldAllowPreviewNetworkRequest({
        requestUrl: "wss://realtime.example.com/socket",
        viewKind: "html-preview",
        workspaceToken: "ws-aaa",
        allowExternalNetwork: true,
      }).allowed,
    ).toBe(false);

    // Same-workspace subresources always allowed even when external network is blocked
    const localAsset = shouldAllowPreviewNetworkRequest({
      requestUrl: `${PREVIEW_PROTOCOL_SCHEME}://ws-aaa/web/preview.js`,
      viewKind: "html-preview",
      workspaceToken: "ws-aaa",
      allowExternalNetwork: false,
    });
    expect(localAsset.allowed).toBe(true);

    // Cross-workspace subresources remain blocked even when external network opt-in is enabled
    const crossWorkspace = shouldAllowPreviewNetworkRequest({
      requestUrl: `${PREVIEW_PROTOCOL_SCHEME}://ws-bbb/secret.js`,
      viewKind: "html-preview",
      workspaceToken: "ws-aaa",
      allowExternalNetwork: true,
    });
    expect(crossWorkspace.allowed).toBe(false);
  });
});

describe("browser-view-helper", () => {
  it("strips Electron and app tokens from User-Agent while keeping desktop Chrome identity", () => {
    const devUa =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) omp-desktop/1.0.0-rc.1 Chrome/142.0.7339.128 Electron/45.4.1 Safari/537.36";
    const packagedUa =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) OMP Desktop/1.0.0-rc.1 Chrome/142.0.7339.128 Electron/45.4.1 Safari/537.36";

    expect(buildCleanBrowserUserAgent(devUa)).toBe(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.7339.128 Safari/537.36",
    );
    expect(buildCleanBrowserUserAgent(packagedUa)).toBe(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.7339.128 Safari/537.36",
    );
  });

  it("identifies benign ERR_ABORTED (-3) errors and formats user-readable load failures", () => {
    expect(isBenignLoadAbortError({ errno: -3, code: "ERR_ABORTED" })).toBe(true);
    expect(isBenignLoadAbortError(new Error("ERR_ABORTED (-3) loading 'https://google.com/'"))).toBe(true);
    expect(isBenignLoadAbortError({ errno: -105, code: "ERR_NAME_NOT_RESOLVED" })).toBe(false);

    const details = extractLoadErrorDetails({ errno: -102, code: "ERR_CONNECTION_REFUSED" });
    expect(details).toEqual({ code: -102, description: "ERR_CONNECTION_REFUSED", isBenignAbort: false });

    expect(formatBrowserLoadFailure("http://localhost:3000/", -102, "ERR_CONNECTION_REFUSED")).toContain(
      "Connection refused by http://localhost:3000/",
    );
    expect(formatBrowserLoadFailure("https://bad.invalid/", -105, "ERR_NAME_NOT_RESOLVED")).toContain(
      "Could not resolve host for https://bad.invalid/",
    );
  });
});
