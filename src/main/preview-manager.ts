import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app, session, WebContentsView, type BaseWindow, type CustomScheme, type Session } from "electron";
import type {
  BrowserActionResult,
  BrowserControlAction,
  BrowserNavState,
  PreviewBounds,
} from "../shared/contracts";
import { normalizeBrowserUrlInput } from "../shared/localhost-detector";
import {
  attachIsolatedViewEvents,
  buildCleanBrowserUserAgent,
  installIsolatedNetworkGuard,
  installPreviewProtocolHandler,
  installSessionPermissionDenial,
  loadIsolatedViewUrl,
  type PreviewScopeRegistration,
} from "./browser-view-helper";
import { canonicalizeExistingPath, normalizeForComparison } from "./path-resolver";
import {
  buildIsolatedNavState,
  detachAndCloseView,
  resolveIdleHibernationMs,
} from "./preview-hibernation";
import { PREVIEW_PROTOCOL_SCHEME, validateNavigationUrl } from "./preview-policy";

interface ManagedIsolatedView {
  tabKey: string;
  kind: "html-preview" | "browser";
  workspaceToken?: string;
  allowExternalNetwork: boolean;
  view: WebContentsView | null;
  hibernated: boolean;
  lastActiveAt: number;
  currentUrl: string;
  loadFailureReported: boolean;
  bounds: PreviewBounds;
}

export function getPreviewSchemePrivilege(): CustomScheme {
  return {
    scheme: PREVIEW_PROTOCOL_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: false,
      stream: true,
    },
  };
}

export class IsolatedPreviewManager {
  private readonly hostWindow: BaseWindow;
  private readonly profileDir: string;
  private readonly previewSession: Session;
  private readonly browserSession: Session;
  private readonly browserUserAgent: string;
  private readonly scopesByToken = new Map<string, PreviewScopeRegistration>();
  private readonly tokenByScopeKey = new Map<string, string>();
  private readonly views = new Map<string, ManagedIsolatedView>();
  private readonly viewMetaByWebContentsId = new Map<number, ManagedIsolatedView>();
  private activeTabKey: string | null = null;
  private readonly idleHibernationMs: number;
  private readonly hibernationTimer: ReturnType<typeof setInterval>;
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
    this.browserUserAgent = buildCleanBrowserUserAgent(this.browserSession.getUserAgent());
    this.browserSession.setUserAgent(this.browserUserAgent);

    installSessionPermissionDenial(this.previewSession);
    installSessionPermissionDenial(this.browserSession);
    installPreviewProtocolHandler(this.previewSession, (token) => this.scopesByToken.get(token));
    installIsolatedNetworkGuard(this.previewSession, "html-preview", (id) =>
      this.viewMetaByWebContentsId.get(id),
    );
    installIsolatedNetworkGuard(this.browserSession, "browser", (id) =>
      this.viewMetaByWebContentsId.get(id),
    );

    this.idleHibernationMs = resolveIdleHibernationMs(process.env.OMP_DESKTOP_VIEW_IDLE_MS);
    const sweepMs = Math.min(30_000, Math.max(100, Math.floor(this.idleHibernationMs / 2)));
    this.hibernationTimer = setInterval(() => this.hibernateIdleViews(), sweepMs);
    this.hibernationTimer.unref();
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
    return buildIsolatedNavState({
      tabKey: managed.tabKey,
      kind: managed.kind,
      currentUrl: managed.currentUrl,
      view: managed.view,
      profileDir: this.profileDir,
    });
  }

  private emitNavState(managed: ManagedIsolatedView): void {
    this.onBrowserNavState?.(this.buildNavState(managed));
  }

  private attachSandboxedView(managed: ManagedIsolatedView): WebContentsView {
    // Security invariant: ZERO preload, ZERO desktop IPC bridge, sandbox=true, contextIsolation=true, nodeIntegration=false
    const targetSession = managed.kind === "html-preview" ? this.previewSession : this.browserSession;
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
    if (managed.kind === "browser") {
      view.webContents.setUserAgent(this.browserUserAgent);
    }
    managed.view = view;
    managed.hibernated = false;
    managed.lastActiveAt = Date.now();
    this.viewMetaByWebContentsId.set(view.webContents.id, managed);

    attachIsolatedViewEvents(view, managed, {
      emitNavState: () => this.emitNavState(managed),
      onRequestNewBrowserTab: this.onRequestNewBrowserTab,
      onBlockedNavigation: this.onBlockedNavigation,
      onRequestQuickSearch: this.onRequestQuickSearch,
    });

    this.hostWindow.contentView.addChildView(view);
    return view;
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
      managed = {
        tabKey: params.tabKey,
        kind: params.kind,
        workspaceToken: params.workspaceToken,
        allowExternalNetwork: params.kind === "browser" ? true : params.allowExternalNetwork,
        view: null,
        hibernated: false,
        lastActiveAt: Date.now(),
        currentUrl: targetUrl,
        loadFailureReported: false,
        bounds: params.bounds,
      };
      this.views.set(params.tabKey, managed);
    }

    managed.bounds = params.bounds;
    const needsLoad = !managed.view || managed.view.webContents.isDestroyed();
    const view = needsLoad ? this.attachSandboxedView(managed) : managed.view!;

    // Size and display the WebContentsView BEFORE awaiting loadURL so progressive rendering is visible,
    // ResizeObserver updates apply immediately, and switching away during load cannot be clobbered later.
    this.showOnly(params.tabKey, params.bounds);

    if (needsLoad) {
      await loadIsolatedViewUrl({
        managed,
        view,
        url: managed.currentUrl || targetUrl,
        reportFailureBanner: true,
        onBlockedNavigation: this.onBlockedNavigation,
        emitNavState: () => this.emitNavState(managed),
      });
      if (
        this.activeTabKey === params.tabKey &&
        this.views.get(params.tabKey) === managed &&
        managed.view === view &&
        !view.webContents.isDestroyed()
      ) {
        this.showOnly(params.tabKey, managed.bounds);
      }
    }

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
    const prevActive = this.activeTabKey;
    const now = Date.now();
    this.activeTabKey = tabKey;
    for (const [key, item] of this.views.entries()) {
      if (key === tabKey && item.view && bounds && bounds.width > 0 && bounds.height > 0) {
        item.bounds = bounds;
        item.lastActiveAt = now;
        item.view.setVisible(true);
        item.view.setBounds({
          x: Math.round(bounds.x),
          y: Math.round(bounds.y),
          width: Math.round(bounds.width),
          height: Math.round(bounds.height),
        });
      } else {
        if (key === prevActive && key !== tabKey) {
          item.lastActiveAt = now;
        }
        item.view?.setVisible(false);
      }
    }
  }

  hibernateIdleViews(now = Date.now()): number {
    let hibernatedNow = 0;
    for (const [key, managed] of this.views.entries()) {
      if (key === this.activeTabKey || managed.hibernated || !managed.view) continue;
      if (now - managed.lastActiveAt < this.idleHibernationMs) continue;
      const view = managed.view;
      this.viewMetaByWebContentsId.delete(view.webContents.id);
      managed.view = null;
      managed.hibernated = true;
      detachAndCloseView(this.hostWindow, view);
      hibernatedNow += 1;
    }
    return hibernatedNow;
  }

  getViewMetrics(): { activeIsolatedViews: number; hibernatedIsolatedViews: number; idleHibernationMs: number } {
    let activeIsolatedViews = 0;
    let hibernatedIsolatedViews = 0;
    for (const managed of this.views.values()) {
      if (managed.hibernated || !managed.view) hibernatedIsolatedViews += 1;
      else activeIsolatedViews += 1;
    }
    return { activeIsolatedViews, hibernatedIsolatedViews, idleHibernationMs: this.idleHibernationMs };
  }

  setBounds(tabKey: string, bounds: PreviewBounds): void {
    const managed = this.views.get(tabKey);
    if (!managed) return;
    managed.bounds = bounds;
    if (this.activeTabKey === tabKey && managed.view) {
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

  hideAll(): void { this.showOnly(null); }

  async setExternalNetworkPolicy(tabKey: string, allowExternalNetwork: boolean): Promise<{ ok: boolean; allowExternalNetwork: boolean }> {
    const managed = this.views.get(tabKey);
    if (!managed || managed.kind !== "html-preview") return { ok: false, allowExternalNetwork: false };
    managed.allowExternalNetwork = allowExternalNetwork;
    if (managed.view && !managed.view.webContents.isDestroyed()) {
      await managed.view.webContents.reload();
    }
    return { ok: true, allowExternalNetwork: managed.allowExternalNetwork };
  }

  async navigateBrowser(tabKey: string, url: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
    const managed = this.views.get(tabKey);
    if (!managed || managed.kind !== "browser") return { ok: false, error: "Browser tab not found." };
    const normalized = normalizeBrowserUrlInput(url);
    const check = validateNavigationUrl(normalized, "browser");
    if (!check.allowed) return { ok: false, error: check.reason ?? "Blocked URL." };

    managed.currentUrl = normalized;
    const view =
      managed.view && !managed.view.webContents.isDestroyed()
        ? managed.view
        : this.attachSandboxedView(managed);
    if (this.activeTabKey === tabKey || this.activeTabKey === null) {
      this.showOnly(tabKey, managed.bounds);
    }

    const loadRes = await loadIsolatedViewUrl({
      managed,
      view,
      url: normalized,
      reportFailureBanner: false,
      onBlockedNavigation: this.onBlockedNavigation,
      emitNavState: () => this.emitNavState(managed),
    });
    if (!loadRes.ok) {
      return loadRes;
    }

    const finalUrl = view.webContents.isDestroyed() ? normalized : view.webContents.getURL() || normalized;
    managed.currentUrl = finalUrl;
    this.emitNavState(managed);
    return { ok: true, url: finalUrl };
  }

  async controlBrowserView(tabKey: string, action: BrowserControlAction): Promise<BrowserActionResult> {
    const managed = this.views.get(tabKey);
    if (!managed || !managed.view || managed.view.webContents.isDestroyed()) {
      return { ok: false, error: "Isolated view tab not found." };
    }
    const wc = managed.view.webContents;
    if (action === "back") {
      if (managed.kind === "browser" && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    } else if (action === "forward") {
      if (managed.kind === "browser" && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    } else if (action === "reload") {
      wc.reload();
    } else if (action === "toggle-devtools") {
      if (wc.isDevToolsOpened()) wc.closeDevTools();
      else wc.openDevTools({ mode: "detach" });
    }
    const state = this.buildNavState(managed);
    this.emitNavState(managed);
    return { ok: true, state };
  }

  closeView(tabKey: string): void {
    const managed = this.views.get(tabKey);
    if (!managed) return;
    if (this.activeTabKey === tabKey) this.activeTabKey = null;
    this.views.delete(tabKey);
    if (managed.view) {
      this.viewMetaByWebContentsId.delete(managed.view.webContents.id);
      detachAndCloseView(this.hostWindow, managed.view);
      managed.view = null;
    }
  }

  disposeAll(): void {
    clearInterval(this.hibernationTimer);
    for (const key of Array.from(this.views.keys())) {
      this.closeView(key);
    }
  }
}
