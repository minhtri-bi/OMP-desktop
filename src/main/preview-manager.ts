import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app, protocol, session, WebContentsView, type BaseWindow, type Session } from "electron";
import type {
  BrowserActionResult,
  BrowserControlAction,
  BrowserNavState,
  PreviewBounds,
} from "../shared/contracts";
import { normalizeBrowserUrlInput } from "../shared/localhost-detector";
import { canonicalizeExistingPath, normalizeForComparison, resolvePreviewSubresource } from "./path-resolver";
import {
  mimeTypeForPath,
  PREVIEW_PROTOCOL_SCHEME,
  shouldAllowPreviewNetworkRequest,
  validateNavigationUrl,
} from "./preview-policy";

interface ScopeRegistration {
  token: string;
  canonicalRoot: string;
  singleFileOnlyCanonicalPath?: string;
}

interface ManagedIsolatedView {
  tabKey: string;
  kind: "html-preview" | "browser";
  workspaceToken?: string;
  allowExternalNetwork: boolean;
  view: WebContentsView;
  currentUrl: string;
  bounds: PreviewBounds;
}

export function registerPreviewProtocolScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: PREVIEW_PROTOCOL_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: false,
        stream: true,
      },
    },
  ]);
}

export class IsolatedPreviewManager {
  private readonly hostWindow: BaseWindow;
  private readonly profileDir: string;
  private readonly previewSession: Session;
  private readonly browserSession: Session;
  private readonly scopesByToken = new Map<string, ScopeRegistration>();
  private readonly tokenByScopeKey = new Map<string, string>();
  private readonly views = new Map<string, ManagedIsolatedView>();
  private readonly viewMetaByWebContentsId = new Map<number, ManagedIsolatedView>();
  private activeTabKey: string | null = null;
  private readonly onRequestNewBrowserTab: (url: string) => void;
  private readonly onBlockedNavigation: (tabKey: string, url: string, reason: string) => void;
  private readonly onRequestQuickSearch?: () => void;
  private readonly onBrowserNavState?: (state: BrowserNavState) => void;

  constructor(params: {
    hostWindow: BaseWindow;
    onRequestNewBrowserTab: (url: string) => void;
    onBlockedNavigation: (tabKey: string, url: string, reason: string) => void;
    onRequestQuickSearch?: () => void;
    onBrowserNavState?: (state: BrowserNavState) => void;
  }) {
    this.hostWindow = params.hostWindow;
    this.onRequestNewBrowserTab = params.onRequestNewBrowserTab;
    this.onBlockedNavigation = params.onBlockedNavigation;
    this.onRequestQuickSearch = params.onRequestQuickSearch;
    this.onBrowserNavState = params.onBrowserNavState;

    // Separate profiles stored outside project folders under Electron userData/browser-profiles
    this.profileDir = path.join(app.getPath("userData"), "browser-profiles");
    fs.mkdirSync(this.profileDir, { recursive: true });

    // Non-persistent isolated partition for local HTML previews
    this.previewSession = session.fromPartition("omp-preview-isolated");
    // Dedicated persistent profile for visible browser tabs (never shares shell or personal browser profile)
    this.browserSession = session.fromPartition("persist:omp-browser-default");

    this.installPermissionDenial(this.previewSession);
    this.installPermissionDenial(this.browserSession);
    this.installProtocolHandler();
    this.installNetworkGuard(this.previewSession, "html-preview");
    this.installNetworkGuard(this.browserSession, "browser");
  }

  private installPermissionDenial(targetSession: Session): void {
    targetSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false);
    });
    targetSession.setPermissionCheckHandler(() => false);
    targetSession.setDevicePermissionHandler(() => false);
  }

  private installProtocolHandler(): void {
    this.previewSession.protocol.handle(PREVIEW_PROTOCOL_SCHEME, async (request) => {
      let parsed: URL;
      try {
        parsed = new URL(request.url);
      } catch {
        return new Response("Invalid preview URL", { status: 400 });
      }

      const token = parsed.hostname.toLowerCase();
      const scope = this.scopesByToken.get(token);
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

  private installNetworkGuard(targetSession: Session, defaultKind: "html-preview" | "browser"): void {
    targetSession.webRequest.onBeforeRequest((details, callback) => {
      const managed =
        typeof details.webContentsId === "number"
          ? this.viewMetaByWebContentsId.get(details.webContentsId)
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
      if (!decision.allowed) {
        callback({ cancel: true });
        return;
      }
      callback({ cancel: false });
    });
  }

  registerWorkspaceScope(workspaceRoot: string): { token: string; canonicalRoot: string } {
    const canonicalRoot = canonicalizeExistingPath(workspaceRoot);
    const key = `workspace:${normalizeForComparison(canonicalRoot)}`;
    const existing = this.tokenByScopeKey.get(key);
    if (existing) {
      return { token: existing, canonicalRoot };
    }
    const token = `ws-${crypto.createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
    this.tokenByScopeKey.set(key, token);
    this.scopesByToken.set(token, { token, canonicalRoot });
    return { token, canonicalRoot };
  }

  registerStandaloneFileScope(canonicalFilePath: string): { token: string; previewUrl: string } {
    const canonical = canonicalizeExistingPath(canonicalFilePath);
    const key = `standalone:${normalizeForComparison(canonical)}`;
    let token = this.tokenByScopeKey.get(key);
    if (!token) {
      token = `sa-${crypto.createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
      this.tokenByScopeKey.set(key, token);
      this.scopesByToken.set(token, {
        token,
        canonicalRoot: path.dirname(canonical),
        singleFileOnlyCanonicalPath: canonical,
      });
    }
    const encodedName = encodeURIComponent(path.basename(canonical));
    return {
      token,
      previewUrl: `${PREVIEW_PROTOCOL_SCHEME}://${token}/${encodedName}`,
    };
  }

  buildWorkspacePreviewUrl(workspaceRoot: string, canonicalFilePath: string): { token: string; previewUrl: string } {
    const { token, canonicalRoot } = this.registerWorkspaceScope(workspaceRoot);
    const rel = path
      .relative(canonicalRoot, canonicalFilePath)
      .replace(/\\/g, "/")
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    return {
      token,
      previewUrl: `${PREVIEW_PROTOCOL_SCHEME}://${token}/${rel}`,
    };
  }

  private buildNavState(managed: ManagedIsolatedView): BrowserNavState {
    const wc = managed.view.webContents;
    const destroyed = wc.isDestroyed();
    return {
      tabKey: managed.tabKey,
      url: destroyed ? managed.currentUrl : wc.getURL() || managed.currentUrl,
      title: destroyed ? "" : wc.getTitle(),
      canGoBack: destroyed ? false : wc.navigationHistory.canGoBack(),
      canGoForward: destroyed ? false : wc.navigationHistory.canGoForward(),
      isLoading: destroyed ? false : wc.isLoading(),
      devToolsOpen: destroyed ? false : wc.isDevToolsOpened(),
      profileLabel:
        managed.kind === "browser" ? "Isolated: browser-profiles" : "Isolated: preview",
      profilePath: this.profileDir,
    };
  }

  private emitNavState(managed: ManagedIsolatedView): void {
    this.onBrowserNavState?.(this.buildNavState(managed));
  }

  async openOrFocusView(params: {
    tabKey: string;
    kind: "html-preview" | "browser";
    url: string;
    workspaceToken?: string;
    allowExternalNetwork: boolean;
    bounds: PreviewBounds;
  }): Promise<
    | {
        ok: true;
        url: string;
        allowExternalNetwork: boolean;
        profileLabel?: string;
        profilePath?: string;
        canGoBack?: boolean;
        canGoForward?: boolean;
        devToolsOpen?: boolean;
      }
    | { ok: false; error: string }
  > {
    const targetUrl = params.kind === "browser" ? normalizeBrowserUrlInput(params.url) : params.url;
    const navCheck = validateNavigationUrl(targetUrl, params.kind, params.workspaceToken);
    if (!navCheck.allowed) {
      return { ok: false, error: navCheck.reason ?? "Blocked navigation URL." };
    }

    let managed = this.views.get(params.tabKey);
    if (!managed) {
      // Security invariant: ZERO preload, ZERO desktop IPC bridge, sandbox=true, contextIsolation=true, nodeIntegration=false
      const targetSession = params.kind === "html-preview" ? this.previewSession : this.browserSession;
      const view = new WebContentsView({
        webPreferences: {
          session: targetSession,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          spellcheck: false,
        },
      });

      managed = {
        tabKey: params.tabKey,
        kind: params.kind,
        workspaceToken: params.workspaceToken,
        allowExternalNetwork: params.kind === "browser" ? true : params.allowExternalNetwork,
        view,
        currentUrl: targetUrl,
        bounds: params.bounds,
      };
      this.views.set(params.tabKey, managed);
      this.viewMetaByWebContentsId.set(view.webContents.id, managed);

      const currentManaged = managed;
      view.webContents.on("will-navigate", (event, nextUrl) => {
        const check = validateNavigationUrl(nextUrl, currentManaged.kind, currentManaged.workspaceToken);
        if (!check.allowed) {
          event.preventDefault();
          this.onBlockedNavigation(currentManaged.tabKey, nextUrl, check.reason ?? "Blocked URI.");
        }
      });

      view.webContents.on("did-navigate", (_event, nextUrl) => {
        currentManaged.currentUrl = nextUrl;
        this.emitNavState(currentManaged);
      });
      view.webContents.on("did-navigate-in-page", (_event, nextUrl) => {
        currentManaged.currentUrl = nextUrl;
        this.emitNavState(currentManaged);
      });
      view.webContents.on("did-start-loading", () => this.emitNavState(currentManaged));
      view.webContents.on("did-stop-loading", () => this.emitNavState(currentManaged));
      view.webContents.on("page-title-updated", () => this.emitNavState(currentManaged));
      view.webContents.on("devtools-opened", () => this.emitNavState(currentManaged));
      view.webContents.on("devtools-closed", () => this.emitNavState(currentManaged));

      view.webContents.setWindowOpenHandler(({ url }) => {
        const browserCheck = validateNavigationUrl(url, "browser");
        if (browserCheck.allowed && currentManaged.kind === "browser") {
          this.onRequestNewBrowserTab(url);
        } else {
          this.onBlockedNavigation(
            currentManaged.tabKey,
            url,
            "Popup window blocked in isolated preview/browser view.",
          );
        }
        return { action: "deny" };
      });

      // Route Ctrl/Cmd+P and Ctrl/Cmd+K back to the desktop shell without adding any preload or IPC bridge.
      view.webContents.on("before-input-event", (event, input) => {
        const key = input.key.toLowerCase();
        if (
          input.type === "keyDown" &&
          (input.control || input.meta) &&
          !input.alt &&
          !input.shift &&
          (key === "p" || key === "k")
        ) {
          event.preventDefault();
          this.onRequestQuickSearch?.();
        }
      });

      this.hostWindow.contentView.addChildView(view);
      await view.webContents.loadURL(targetUrl);
    }

    managed.bounds = params.bounds;
    this.showOnly(params.tabKey, params.bounds);
    const navState = this.buildNavState(managed);
    this.emitNavState(managed);
    return {
      ok: true,
      url: navState.url,
      allowExternalNetwork: managed.allowExternalNetwork,
      profileLabel: navState.profileLabel,
      profilePath: navState.profilePath,
      canGoBack: navState.canGoBack,
      canGoForward: navState.canGoForward,
      devToolsOpen: navState.devToolsOpen,
    };
  }

  private showOnly(tabKey: string | null, bounds?: PreviewBounds): void {
    this.activeTabKey = tabKey;
    for (const [key, item] of this.views.entries()) {
      if (key === tabKey && bounds && bounds.width > 0 && bounds.height > 0) {
        item.bounds = bounds;
        item.view.setVisible(true);
        item.view.setBounds({
          x: Math.round(bounds.x),
          y: Math.round(bounds.y),
          width: Math.round(bounds.width),
          height: Math.round(bounds.height),
        });
      } else {
        item.view.setVisible(false);
      }
    }
  }

  setBounds(tabKey: string, bounds: PreviewBounds): void {
    const managed = this.views.get(tabKey);
    if (!managed) return;
    managed.bounds = bounds;
    if (this.activeTabKey === tabKey) {
      if (bounds.width <= 0 || bounds.height <= 0) {
        managed.view.setVisible(false);
      } else {
        managed.view.setVisible(true);
        managed.view.setBounds({
          x: Math.round(bounds.x),
          y: Math.round(bounds.y),
          width: Math.round(bounds.width),
          height: Math.round(bounds.height),
        });
      }
    }
  }

  hideAll(): void {
    this.showOnly(null);
  }

  async setExternalNetworkPolicy(
    tabKey: string,
    allowExternalNetwork: boolean,
  ): Promise<{ ok: boolean; allowExternalNetwork: boolean }> {
    const managed = this.views.get(tabKey);
    if (!managed || managed.kind !== "html-preview") {
      return { ok: false, allowExternalNetwork: false };
    }
    managed.allowExternalNetwork = allowExternalNetwork;
    await managed.view.webContents.reload();
    return { ok: true, allowExternalNetwork: managed.allowExternalNetwork };
  }

  async navigateBrowser(
    tabKey: string,
    url: string,
  ): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
    const managed = this.views.get(tabKey);
    if (!managed || managed.kind !== "browser") {
      return { ok: false, error: "Browser tab not found." };
    }
    const normalized = normalizeBrowserUrlInput(url);
    const check = validateNavigationUrl(normalized, "browser");
    if (!check.allowed) {
      return { ok: false, error: check.reason ?? "Blocked URL." };
    }
    managed.currentUrl = normalized;
    await managed.view.webContents.loadURL(normalized);
    this.emitNavState(managed);
    return { ok: true, url: managed.view.webContents.getURL() || normalized };
  }

  async controlBrowserView(
    tabKey: string,
    action: BrowserControlAction,
  ): Promise<BrowserActionResult> {
    const managed = this.views.get(tabKey);
    if (!managed || managed.view.webContents.isDestroyed()) {
      return { ok: false, error: "Isolated view tab not found." };
    }
    const wc = managed.view.webContents;
    if (action === "back") {
      if (managed.kind === "browser" && wc.navigationHistory.canGoBack()) {
        wc.navigationHistory.goBack();
      }
    } else if (action === "forward") {
      if (managed.kind === "browser" && wc.navigationHistory.canGoForward()) {
        wc.navigationHistory.goForward();
      }
    } else if (action === "reload") {
      wc.reload();
    } else if (action === "toggle-devtools") {
      if (wc.isDevToolsOpened()) {
        wc.closeDevTools();
      } else {
        wc.openDevTools({ mode: "detach" });
      }
    }
    const state = this.buildNavState(managed);
    this.emitNavState(managed);
    return { ok: true, state };
  }

  closeView(tabKey: string): void {
    const managed = this.views.get(tabKey);
    if (!managed) return;
    if (this.activeTabKey === tabKey) {
      this.activeTabKey = null;
    }
    this.views.delete(tabKey);
    this.viewMetaByWebContentsId.delete(managed.view.webContents.id);
    try {
      this.hostWindow.contentView.removeChildView(managed.view);
    } catch {
      // ignore if window already closing
    }
    if (!managed.view.webContents.isDestroyed()) {
      if (managed.view.webContents.isDevToolsOpened()) {
        managed.view.webContents.closeDevTools();
      }
      managed.view.webContents.close();
    }
  }

  disposeAll(): void {
    for (const key of Array.from(this.views.keys())) {
      this.closeView(key);
    }
  }
}
