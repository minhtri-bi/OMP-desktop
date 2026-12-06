import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";

let tempBase: string;
let fixtureCopyRoot: string;
let userDataDir: string;
let symlinkRelativeTarget: string;
let electronApp: ElectronApplication;
let page: Page;
let probeServer: http.Server;
let probeServerPort = 0;
let probeServerHits = 0;

function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

test.beforeAll(async () => {
  probeServer = http.createServer((_req, res) => {
    probeServerHits += 1;
    res.writeHead(200, {
      "Content-Type": "text/plain",
      "Access-Control-Allow-Origin": "*",
    });
    res.end("probe-ok");
  });
  await new Promise<void>((resolve) => {
    probeServer.listen(0, "127.0.0.1", () => {
      const addr = probeServer.address();
      if (addr && typeof addr === "object") {
        probeServerPort = addr.port;
      }
      resolve();
    });
  });

  tempBase = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-e2e-"));
  fixtureCopyRoot = path.join(tempBase, "fixtures");
  userDataDir = path.join(tempBase, "user-data");
  fs.mkdirSync(userDataDir, { recursive: true });

  const sourceFixtures = path.resolve(process.cwd(), "tests", "fixtures");
  copyDirRecursive(sourceFixtures, fixtureCopyRoot);

  // Dynamically create a symlink (or Windows directory junction) inside workspace-a pointing outside workspace-a
  const wsA = path.join(fixtureCopyRoot, "workspace-a");
  const outsideDir = path.join(fixtureCopyRoot, "outside-workspace");
  fs.writeFileSync(path.join(wsA, "docs", "corrupt.pdf"), "NOT_A_VALID_PDF_HEADER\n", "utf8");
  try {
    fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(wsA, "escaped-link.txt"), "file");
    symlinkRelativeTarget = "escaped-link.txt";
  } catch {
    fs.symlinkSync(outsideDir, path.join(wsA, "escaped-dir"), "junction");
    symlinkRelativeTarget = "escaped-dir/secret.txt";
  }

  const launchArgs = [path.resolve(process.cwd())];
  if (process.platform === "linux") {
    launchArgs.push("--no-sandbox", "--disable-gpu-sandbox");
  }

  electronApp = await electron.launch({
    args: launchArgs,
    env: {
      ...process.env,
      OMP_DESKTOP_FIXTURE_ROOT: fixtureCopyRoot,
      OMP_DESKTOP_USER_DATA: userDataDir,
      OMP_DESKTOP_TEST_SYMLINK_LINK: symlinkRelativeTarget,
    },
  });

  page = await electronApp.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await expect(page.getByTestId("active-chat-title")).toHaveText("Restored Workspace A Chat");
});

test.afterAll(async () => {
  if (electronApp) {
    await electronApp.close();
  }
  if (probeServer) {
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));
  }
  if (tempBase && fs.existsSync(tempBase)) {
    fs.rmSync(tempBase, { recursive: true, force: true });
  }
});

test("ACC-01..ACC-08: real click-to-preview journey, project switching, standalone scope, and security boundaries", async () => {
  // ACC-01: Click real PDF link in restored chat -> renders beside chat with page navigation and zoom
  await page.getByTestId("chat-link-link-pdf").click();
  await expect(page.getByTestId("pdf-viewer")).toBeVisible();
  await expect(page.getByTestId("composer-input")).toBeVisible();
  await expect(page.getByTestId("pdf-page-indicator")).toHaveText("Page 1 / 2");
  await expect(page.getByTestId("pdf-zoom-indicator")).toHaveText("100%");
  await expect(page.getByTestId("breadcrumb-browsable-0")).toHaveText("workspace-a");

  const initialCanvasWidth = await page
    .getByTestId("pdf-canvas")
    .evaluate((el) => (el as HTMLCanvasElement).width);
  expect(initialCanvasWidth).toBeGreaterThan(100);

  await page.getByTestId("pdf-next-page").click();
  await expect(page.getByTestId("pdf-page-indicator")).toHaveText("Page 2 / 2");

  await page.getByTestId("pdf-zoom-in").click();
  await expect(page.getByTestId("pdf-zoom-indicator")).toHaveText("125%");
  const zoomedCanvasWidth = await page
    .getByTestId("pdf-canvas")
    .evaluate((el) => (el as HTMLCanvasElement).width);
  expect(zoomedCanvasWidth).toBeGreaterThan(initialCanvasWidth);

  // Regression: opening and closing breadcrumb popover on a PDF tab keeps current page and zoom
  await page.getByTestId("breadcrumb-browsable-0").click();
  await expect(page.getByTestId("breadcrumb-siblings")).toBeVisible();
  await page.getByTestId("breadcrumb-browsable-0").click();
  await expect(page.getByTestId("breadcrumb-siblings")).toBeHidden();
  await expect(page.getByTestId("pdf-page-indicator")).toHaveText("Page 2 / 2");
  await expect(page.getByTestId("pdf-zoom-indicator")).toHaveText("125%");

  // ACC-02: Click source link with line range + case-insensitive second click focuses same tab without duplicate
  await page.getByTestId("chat-link-link-source").click();
  await expect(page.getByTestId("source-viewer")).toBeVisible();
  await expect(page.getByTestId("source-viewer")).toContainText("WORKSPACE_A_HELLO_TS");
  await expect(page.locator(".source-line.highlighted")).toHaveCount(6); // lines 5..10 inclusive

  const tabsAfterSource = await page.getByTestId("preview-tab-item").count();
  expect(tabsAfterSource).toBe(2);

  await page.getByTestId("chat-link-link-source-case-variant").click();
  await expect(page.getByTestId("preview-tab-item")).toHaveCount(2);

  // ACC-03: Click HTML link -> opens interactive page in isolated Electron WebContentsView (NOT raw source text)
  await page.getByTestId("chat-link-link-html").click();
  await expect(page.getByTestId("isolated-view-host")).toBeVisible();
  await expect(page.getByTestId("isolated-view-host")).toHaveAttribute("data-view-ready", "true");
  await expect(page.getByTestId("source-viewer")).toBeHidden();
  await expect(page.getByTestId("html-preview-origin")).toContainText("omp-preview://");
  await expect(page.getByTestId("html-network-toggle")).toHaveText("External Network: Blocked");

  // Inspect the REAL isolated Electron WebContentsView inside the main process
  const probeUrl = `http://127.0.0.1:${probeServerPort}/probe`;
  const isolatedHtmlCheck = await electronApp.evaluate(async ({ BrowserWindow }, targetProbeUrl) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) throw new Error("No BrowserWindow");
    const children = win.contentView.children as Array<{ webContents?: Electron.WebContents }>;
    const previewView = children.find((c) => c.webContents?.getURL().startsWith("omp-preview://"));
    if (!previewView?.webContents) {
      throw new Error("Expected isolated omp-preview WebContentsView");
    }
    const wc = previewView.webContents;
    await wc.executeJavaScript(`
      new Promise((resolve) => {
        if (document.readyState === 'complete') resolve(true);
        else window.addEventListener('load', () => resolve(true), { once: true });
      })
    `);
    const before = await wc.executeJavaScript(`({
      origin: document.getElementById('probe-origin')?.textContent,
      ompDesktop: document.getElementById('probe-omp-desktop')?.textContent,
      ipc: document.getElementById('probe-ipc')?.textContent,
      tauri: document.getElementById('probe-tauri')?.textContent,
      counterBefore: document.getElementById('counter-value')?.textContent,
    })`);
    await wc.executeJavaScript(`document.getElementById('increment-btn')?.click()`);
    const counterAfter = await wc.executeJavaScript(
      `document.getElementById('counter-value')?.textContent`,
    );
    const blockedFetch = await wc.executeJavaScript(
      `fetch(${JSON.stringify(targetProbeUrl)}).then(() => 'allowed', () => 'blocked')`,
    );
    return { ...before, counterAfter, blockedFetch, url: wc.getURL() };
  }, probeUrl);

  expect(isolatedHtmlCheck.url.startsWith("omp-preview://")).toBe(true);
  expect(isolatedHtmlCheck.origin.startsWith("omp-preview://")).toBe(true);
  expect(isolatedHtmlCheck.ompDesktop).toBe("undefined");
  expect(isolatedHtmlCheck.ipc).toBe("undefined");
  expect(isolatedHtmlCheck.tauri).toBe("undefined");
  expect(isolatedHtmlCheck.counterBefore).toBe("0");
  expect(isolatedHtmlCheck.counterAfter).toBe("1");
  expect(isolatedHtmlCheck.blockedFetch).toBe("blocked");
  expect(probeServerHits).toBe(0);

  // Verify per-tab opt-in external network toggle enables HTTP fetch cleanly
  await page.getByTestId("html-network-toggle").click();
  await expect(page.getByTestId("html-network-toggle")).toHaveText("External Network: Allowed");

  const allowedFetch = await electronApp.evaluate(async ({ BrowserWindow }, targetProbeUrl) => {
    const win = BrowserWindow.getAllWindows()[0];
    const children = (win?.contentView.children ?? []) as Array<{ webContents?: Electron.WebContents }>;
    const previewView = children.find((c) => c.webContents?.getURL().startsWith("omp-preview://"));
    if (!previewView?.webContents) throw new Error("Missing preview view");
    const fetchResult = await previewView.webContents.executeJavaScript(
      `fetch(${JSON.stringify(targetProbeUrl)}).then((r) => r.text(), () => 'blocked')`,
    );
    const notifPerm = await previewView.webContents.executeJavaScript(
      `typeof Notification !== 'undefined' ? Notification.requestPermission() : 'denied'`,
    );
    return { fetchResult, notifPerm };
  }, probeUrl);
  expect(allowedFetch.fetchResult).toBe("probe-ok");
  expect(allowedFetch.notifPerm).toBe("denied");
  expect(probeServerHits).toBe(1);

  // Regression: opening and closing breadcrumb popover on an HTML preview restores the isolated WebContentsView
  await page.getByTestId("breadcrumb-browsable-0").click();
  await expect(page.getByTestId("breadcrumb-siblings")).toBeVisible();
  await page.getByTestId("breadcrumb-browsable-0").click();
  await expect(page.getByTestId("breadcrumb-siblings")).toBeHidden();
  await expect(page.getByTestId("isolated-view-host")).toHaveAttribute("data-view-ready", "true");
  const htmlViewVisibleAfterBreadcrumb = await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const children = (win?.contentView.children ?? []) as Array<{
      webContents?: Electron.WebContents;
      getVisible?: () => boolean;
      getBounds?: () => { width: number; height: number };
    }>;
    const previewView = children.find((c) => c.webContents?.getURL().startsWith("omp-preview://"));
    return {
      visible: previewView?.getVisible?.() ?? false,
      width: previewView?.getBounds?.().width ?? 0,
    };
  });
  expect(htmlViewVisibleAfterBreadcrumb.visible).toBe(true);
  expect(htmlViewVisibleAfterBreadcrumb.width).toBeGreaterThan(100);

  // Regression: opening a corrupt PDF after a valid PDF clears the previous canvas and reports PDF_LOAD_ERROR
  await page.getByTestId("tree-entry-docs/corrupt.pdf").click();
  await expect(page.getByTestId("link-error-code")).toHaveText("PDF_LOAD_ERROR");
  await expect(page.getByTestId("pdf-viewer")).toBeHidden();
  const corruptCanvasWidth = await page
    .getByTestId("pdf-canvas")
    .evaluate((el) => (el as HTMLCanvasElement).width);
  expect(corruptCanvasWidth).toBe(0);

  // ACC-04: Switch visible project sidebar to Workspace B -> restored Workspace A chat links STILL resolve to Workspace A
  await page.getByTestId("workspace-item-ws-fixture-b").click();
  await expect(page.getByTestId("explorer-heading")).toHaveText("Explorer · workspace-b");
  await expect(page.getByTestId("active-chat-scope")).toHaveText("Workspace: workspace-a");

  await page.getByTestId("chat-link-link-source").click();
  await expect(page.getByTestId("source-viewer")).toContainText("WORKSPACE_A_HELLO_TS");
  await expect(page.getByTestId("source-viewer")).not.toContainText("WORKSPACE_B_MARKER");

  // Regression: creating a project chat for Workspace B binds to Workspace B without mutating Workspace A's chat
  const createdWsBChat = await page.evaluate(() => window.ompDesktop.createProjectChat("ws-fixture-b"));
  expect(createdWsBChat?.owningBinding.kind).toBe("project");
  if (createdWsBChat?.owningBinding.kind === "project") {
    expect(createdWsBChat.owningBinding.workspaceId).toBe("ws-fixture-b");
  }
  await expect(page.getByTestId("active-chat-scope")).toHaveText("Workspace: workspace-a");

  // ACC-06 & ACC-07: Stale link, traversal, prefix collision, symlink/junction escape, UNC, ADS, reserved DOS name
  const tabCountBeforeBadLinks = await page.getByTestId("preview-tab-item").count();

  await page.getByTestId("chat-link-link-stale").click();
  await expect(page.getByTestId("link-error-banner")).toBeVisible();
  await expect(page.getByTestId("link-error-code")).toHaveText("STALE_LINK");
  await expect(page.getByTestId("preview-tab-item")).toHaveCount(tabCountBeforeBadLinks);

  for (const [linkTestId, expectedCode] of [
    ["chat-link-link-traversal", "OUT_OF_WORKSPACE"],
    ["chat-link-link-prefix-collision", "OUT_OF_WORKSPACE"],
    ["chat-link-link-symlink-escape", "OUT_OF_WORKSPACE"],
    ["chat-link-link-unc", "UNSAFE_PATH_SYNTAX"],
    ["chat-link-link-ads", "UNSAFE_PATH_SYNTAX"],
    ["chat-link-link-reserved-dos", "UNSAFE_PATH_SYNTAX"],
  ] as const) {
    await page.getByTestId(linkTestId).click();
    await expect(page.getByTestId("link-error-code")).toHaveText(expectedCode);
    await expect(page.getByTestId("preview-tab-item")).toHaveCount(tabCountBeforeBadLinks);
  }

  const bodyText = await page.locator("body").innerText();
  expect(bodyText).not.toContain("OUTSIDE_WORKSPACE_SENTINEL_DO_NOT_OPEN");
  expect(bodyText).not.toContain("PREFIX_COLLISION_SENTINEL_DO_NOT_OPEN");

  // ACC-05: Switch to Standalone chat -> preserves independent context & draft, opens attached file without parent browsing, rejects unattached path
  await page.getByTestId("chat-item-chat-standalone-default").click();
  await expect(page.getByTestId("active-chat-scope")).toHaveText("Standalone (no project folder)");
  await page.getByTestId("composer-input").fill("Summarize this attached file");
  await expect(page.getByTestId("composer-input")).toHaveValue("Summarize this attached file");

  await page.getByTestId("chat-link-standalone-attached-link").click();
  await expect(page.getByTestId("source-viewer")).toBeVisible();
  await expect(page.getByTestId("source-viewer")).toContainText("WORKSPACE_A_HELLO_TS");
  await expect(page.getByTestId("breadcrumb-static-0")).toHaveText("Attached");
  await expect(page.locator('[data-testid^="breadcrumb-browsable-"]')).toHaveCount(0);

  const tabsBeforeUnattached = await page.getByTestId("preview-tab-item").count();
  await page.getByTestId("chat-link-standalone-unattached-link").click();
  await expect(page.getByTestId("link-error-code")).toHaveText("UNATTACHED_STANDALONE_PATH");
  await expect(page.getByTestId("preview-tab-item")).toHaveCount(tabsBeforeUnattached);

  // Return to Workspace A chat and back to Standalone to verify draft and bindings remain intact
  await page.getByTestId("chat-item-chat-restored-workspace-a-001").click();
  await expect(page.getByTestId("active-chat-scope")).toHaveText("Workspace: workspace-a");
  await page.getByTestId("chat-item-chat-standalone-default").click();
  await expect(page.getByTestId("composer-input")).toHaveValue("Summarize this attached file");
  await page.getByTestId("chat-item-chat-restored-workspace-a-001").click();

  // ACC-08: Verify previewing files never triggered any prompt or implicit attachment to OMP
  const diagnostics = await page.evaluate(() => window.ompDesktop.getDiagnostics());
  expect(diagnostics.promptRequestCount).toBe(0);
  expect(diagnostics.attachmentUploadCount).toBe(0);
});

test("Slice 3A: Cross-project folder-link popover, Quick File Search (Ctrl+P) with WebContentsView airspace, and live File Watcher refresh/reload", async () => {
  // 1. Cross-project folder-link popover: Workspace B stays visible in sidebar while browsing Workspace A's docs/
  await expect(page.getByTestId("explorer-heading")).toHaveText("Explorer · workspace-b");
  await expect(page.getByTestId("active-chat-scope")).toHaveText("Workspace: workspace-a");

  await page.getByTestId("chat-link-link-folder-docs").click();
  await expect(page.getByTestId("scoped-folder-modal")).toBeVisible();
  await expect(page.getByTestId("scoped-folder-title")).toHaveText("workspace-a / docs");
  await expect(page.getByTestId("explorer-heading")).toHaveText("Explorer · workspace-b");

  await page.getByTestId("scoped-folder-entry-docs/sample.pdf").click();
  await expect(page.getByTestId("scoped-folder-modal")).toBeHidden();
  await expect(page.getByTestId("pdf-viewer")).toBeVisible();
  await expect(page.getByTestId("explorer-heading")).toHaveText("Explorer · workspace-b");

  // Explicit "Switch Explorer to workspace-a" switches sidebar & reveals docs/
  await page.getByTestId("chat-link-link-folder-docs").click();
  await expect(page.getByTestId("scoped-folder-modal")).toBeVisible();
  await page.getByTestId("scoped-folder-switch-workspace-btn").click();
  await expect(page.getByTestId("scoped-folder-modal")).toBeHidden();
  await expect(page.getByTestId("explorer-heading")).toHaveText("Explorer · workspace-a");

  // 2. Quick File Search (Ctrl+P) over active isolated HTML preview (WebContentsView airspace)
  await page.getByTestId("chat-link-link-html").click();
  await expect(page.getByTestId("isolated-view-host")).toHaveAttribute("data-view-ready", "true");

  // Regression (BUG_0002): Ctrl+P dispatched while the isolated WebContentsView holds focus
  // still opens Quick File Search via Main before-input-event without adding any preload bridge.
  await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const children = (win?.contentView.children ?? []) as Array<{
      webContents?: Electron.WebContents;
    }>;
    const previewView = children.find((c) => c.webContents?.getURL().startsWith("omp-preview://"));
    if (!previewView?.webContents) {
      throw new Error("Missing preview WebContentsView for focused Ctrl+P test");
    }
    previewView.webContents.focus();
    previewView.webContents.sendInputEvent({
      type: "keyDown",
      keyCode: "P",
      modifiers: ["control"],
    });
  });
  await expect(page.getByTestId("quick-search-modal")).toBeVisible();
  await expect(page.getByTestId("quick-search-scope")).toHaveText("Workspace: workspace-a");

  // Regression (BUG_0001): Pressing Enter while the Close button is focused closes the modal
  // instead of hijacking Enter to open the highlighted search result.
  await expect(page.getByTestId("quick-search-item-src/hello.ts")).toBeVisible();
  await page.getByTestId("quick-search-close-btn").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("quick-search-modal")).toBeHidden();
  await expect(page.getByTestId("isolated-view-host")).toHaveAttribute("data-view-ready", "true");

  await page.keyboard.press("Control+p");
  await expect(page.getByTestId("quick-search-modal")).toBeVisible();
  await expect(page.getByTestId("quick-search-scope")).toHaveText("Workspace: workspace-a");

  const viewHiddenDuringSearch = await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const children = (win?.contentView.children ?? []) as Array<{
      webContents?: Electron.WebContents;
      getVisible?: () => boolean;
    }>;
    const previewView = children.find((c) => c.webContents?.getURL().startsWith("omp-preview://"));
    return previewView?.getVisible?.() ?? true;
  });
  expect(viewHiddenDuringSearch).toBe(false);

  // Escaping symlink/junction targets never appear in Quick File Search
  await page.getByTestId("quick-search-input").fill("escaped");
  await expect(page.getByTestId("quick-search-empty")).toBeVisible();

  // Escape closes Quick File Search and restores the isolated HTML WebContentsView
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("quick-search-modal")).toBeHidden();
  await expect(page.getByTestId("isolated-view-host")).toHaveAttribute("data-view-ready", "true");
  const viewRestoredAfterEsc = await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const children = (win?.contentView.children ?? []) as Array<{
      webContents?: Electron.WebContents;
      getVisible?: () => boolean;
      getBounds?: () => { width: number; height: number };
    }>;
    const previewView = children.find((c) => c.webContents?.getURL().startsWith("omp-preview://"));
    return {
      visible: previewView?.getVisible?.() ?? false,
      width: previewView?.getBounds?.().width ?? 0,
    };
  });
  expect(viewRestoredAfterEsc.visible).toBe(true);
  expect(viewRestoredAfterEsc.width).toBeGreaterThan(100);

  // Ctrl+P -> type "hello.ts" -> Enter opens src/hello.ts in Source Viewer
  await page.keyboard.press("Control+p");
  await expect(page.getByTestId("quick-search-modal")).toBeVisible();
  await page.getByTestId("quick-search-input").fill("hello.ts");
  await expect(page.getByTestId("quick-search-item-src/hello.ts")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("quick-search-modal")).toBeHidden();
  await expect(page.getByTestId("source-viewer")).toBeVisible();
  await expect(page.getByTestId("source-viewer")).toContainText("WORKSPACE_A_HELLO_TS");

  // 3. Live File Watcher: new file appears in Explorer and external edit triggers Source Reload
  const wsA = path.join(fixtureCopyRoot, "workspace-a");
  fs.writeFileSync(
    path.join(wsA, "src", "watched-new.ts"),
    "export const WATCHED_NEW_FILE = true;\n",
    "utf8",
  );
  await expect(page.getByTestId("tree-entry-src/watched-new.ts")).toBeVisible({ timeout: 5_000 });

  fs.appendFileSync(path.join(wsA, "src", "hello.ts"), "\n// EXTERNAL_WATCHER_MARKER\n", "utf8");
  await expect(page.getByTestId("source-external-change-badge")).toBeVisible({ timeout: 5_000 });
  await page.getByTestId("source-reload-btn").click();
  await expect(page.getByTestId("source-viewer")).toContainText("EXTERNAL_WATCHER_MARKER");
  await expect(page.getByTestId("source-external-change-badge")).toBeHidden();

  // ACC-08 preserved: search, watch, and folder popover emit zero OMP prompts or uploads
  const diagnostics = await page.evaluate(() => window.ompDesktop.getDiagnostics());
  expect(diagnostics.promptRequestCount).toBe(0);
  expect(diagnostics.attachmentUploadCount).toBe(0);
});

test("Slice 3B (ACC-09): CodeMirror 6 editor edit/revert/save (Ctrl+S), external disk conflict resolution, read-only standalone guard, and write containment", async () => {
  const wsA = path.join(fixtureCopyRoot, "workspace-a");
  const helloPath = path.join(wsA, "src", "hello.ts");
  const outsideSecretPath = path.join(fixtureCopyRoot, "outside-workspace", "secret.txt");

  // 1. Verify CodeMirror 6 renders src/hello.ts with preserved .source-line / .highlighted decorations
  await page.getByTestId("chat-link-link-source").click();
  await expect(page.getByTestId("source-viewer").locator(".cm-editor")).toBeVisible();
  const cmContent = page.getByTestId("source-viewer").locator(".cm-content");
  await expect(cmContent).toBeVisible();
  await expect(cmContent).toContainText("WORKSPACE_A_HELLO_TS");
  await expect(page.locator(".source-line.highlighted")).toHaveCount(6);
  await expect(page.getByTestId("source-save-btn")).toBeDisabled();
  await expect(page.getByTestId("source-revert-btn")).toBeDisabled();

  // 2. Edit buffer -> verify dirty state & Revert restores disk content cleanly
  await cmContent.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\n// SLICE3B_REVERT_TEMP");
  await expect(cmContent).toContainText("SLICE3B_REVERT_TEMP");
  await expect(page.getByTestId("tab-dirty-dot")).toBeVisible();
  await expect(page.getByTestId("source-dirty-badge")).toHaveText("Unsaved");
  await expect(page.getByTestId("source-save-btn")).toBeEnabled();
  await expect(page.getByTestId("source-revert-btn")).toBeEnabled();

  await page.getByTestId("source-revert-btn").click();
  await expect(cmContent).not.toContainText("SLICE3B_REVERT_TEMP");
  await expect(page.getByTestId("tab-dirty-dot")).toBeHidden();
  await expect(page.getByTestId("source-save-btn")).toBeDisabled();

  // 3. Edit buffer -> switch to another tab and back preserves unsaved edits & ACC-02 deduplication
  const tabsBeforeEdit = await page.getByTestId("preview-tab-item").count();
  await cmContent.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\n// SLICE3B_SAVED_EDIT");
  await expect(page.getByTestId("tab-dirty-dot")).toBeVisible();

  await page.getByTestId("chat-link-link-pdf").click();
  await expect(page.getByTestId("pdf-viewer")).toBeVisible();
  await page.getByTestId("chat-link-link-source-case-variant").click();
  await expect(page.getByTestId("preview-tab-item")).toHaveCount(tabsBeforeEdit);
  await expect(cmContent).toContainText("SLICE3B_SAVED_EDIT");
  await expect(page.getByTestId("tab-dirty-dot")).toBeVisible();

  // 4. Save via Ctrl+S -> writes atomically to disk, clears dirty, and does NOT trigger false "Changed on disk"
  await cmContent.click();
  await page.keyboard.press("Control+s");
  await expect(page.getByTestId("tab-dirty-dot")).toBeHidden();
  await expect(page.getByTestId("source-save-btn")).toBeDisabled();
  expect(fs.readFileSync(helloPath, "utf8")).toContain("// SLICE3B_SAVED_EDIT");

  // Wait past watcher debounce (150ms) to confirm self-save does not raise a false external change badge
  await page.waitForTimeout(450);
  await expect(page.getByTestId("source-external-change-badge")).toBeHidden();

  // 5. External disk conflict detection (simulating OMP editing the file while user has unsaved changes)
  await cmContent.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\n// SLICE3B_LOCAL_CONFLICT");
  await expect(page.getByTestId("source-save-btn")).toBeEnabled();

  fs.appendFileSync(helloPath, "\n// SLICE3B_OMP_DISK_EDIT\n", "utf8");
  await page.getByTestId("source-save-btn").click();
  await expect(page.getByTestId("source-conflict-banner")).toBeVisible();
  // Disk must NOT have been silently overwritten
  expect(fs.readFileSync(helloPath, "utf8")).toContain("// SLICE3B_OMP_DISK_EDIT");
  expect(fs.readFileSync(helloPath, "utf8")).not.toContain("// SLICE3B_LOCAL_CONFLICT");

  // Resolve via Overwrite Disk
  await page.getByTestId("source-conflict-overwrite-btn").click();
  await expect(page.getByTestId("source-conflict-banner")).toBeHidden();
  await expect(page.getByTestId("tab-dirty-dot")).toBeHidden();
  expect(fs.readFileSync(helloPath, "utf8")).toContain("// SLICE3B_LOCAL_CONFLICT");

  // Trigger a second conflict and resolve via Reload from Disk
  await cmContent.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\n// SLICE3B_DISCARD_ME");
  fs.appendFileSync(helloPath, "\n// SLICE3B_DISK_RELOAD_WINS\n", "utf8");
  await page.getByTestId("source-save-btn").click();
  await expect(page.getByTestId("source-conflict-banner")).toBeVisible();
  await page.getByTestId("source-conflict-reload-btn").click();
  await expect(page.getByTestId("source-conflict-banner")).toBeHidden();
  await expect(cmContent).toContainText("SLICE3B_DISK_RELOAD_WINS");
  await expect(cmContent).not.toContainText("SLICE3B_DISCARD_ME");
  await expect(page.getByTestId("tab-dirty-dot")).toBeHidden();

  // 6. Standalone attached file opens read-only and direct IPC writes are blocked
  await page.getByTestId("chat-item-chat-standalone-default").click();
  await page.getByTestId("chat-link-standalone-attached-link").click();
  await expect(page.getByTestId("source-readonly-badge")).toHaveText("Read-only (attached)");
  await expect(page.getByTestId("source-save-btn")).toHaveCount(0);

  const ipcGuardResults = await page.evaluate(
    async ({ helloFile, escapeTarget, outsideDir }) => {
      const standaloneRes = await window.ompDesktop.writeSourceFile({
        canonicalPath: helloFile,
        owningBinding: {
          kind: "standalone",
          chatId: "chat-standalone-default",
          attachedCanonicalPaths: [helloFile],
        },
        content: "blocked standalone write",
      });

      const forgedRes = await window.ompDesktop.writeSourceFile({
        canonicalPath: `${outsideDir}/secret.txt`,
        owningBinding: {
          kind: "project",
          workspaceId: "ws-forged",
          workspaceRoot: outsideDir,
          workspaceDisplayName: "outside-workspace",
        },
        content: "blocked forged write",
      });

      const escapeRes = await window.ompDesktop.writeSourceFile({
        canonicalPath: escapeTarget,
        owningBinding: {
          kind: "project",
          workspaceId: "ws-fixture-a",
          workspaceRoot: helloFile.replace(/[\\/]src[\\/]hello\.ts$/i, ""),
          workspaceDisplayName: "workspace-a",
        },
        content: "blocked symlink write",
      });

      return { standaloneRes, forgedRes, escapeRes };
    },
    {
      helloFile: helloPath,
      escapeTarget: path.join(wsA, symlinkRelativeTarget),
      outsideDir: path.join(fixtureCopyRoot, "outside-workspace"),
    },
  );

  expect(ipcGuardResults.standaloneRes.ok).toBe(false);
  if (!ipcGuardResults.standaloneRes.ok) {
    expect(ipcGuardResults.standaloneRes.code).toBe("STANDALONE_READ_ONLY");
  }
  expect(ipcGuardResults.forgedRes.ok).toBe(false);
  if (!ipcGuardResults.forgedRes.ok) {
    expect(ipcGuardResults.forgedRes.code).toBe("OUT_OF_WORKSPACE");
  }
  expect(ipcGuardResults.escapeRes.ok).toBe(false);
  if (!ipcGuardResults.escapeRes.ok) {
    expect(ipcGuardResults.escapeRes.code).toBe("OUT_OF_WORKSPACE");
  }
  expect(fs.readFileSync(outsideSecretPath, "utf8")).toContain("OUTSIDE_WORKSPACE_SENTINEL_DO_NOT_OPEN");

  // ACC-08 preserved: editing, saving, and conflict resolution emit zero OMP prompts or uploads
  const diagnostics = await page.evaluate(() => window.ompDesktop.getDiagnostics());
  expect(diagnostics.promptRequestCount).toBe(0);
  expect(diagnostics.attachmentUploadCount).toBe(0);
});

test("Slice 3C (ACC-10): Git Changed-Files review rail follows owning workspace, renders inline hunks, inserts composer review comments, and isolates standalone chat", async () => {
  const wsA = path.join(fixtureCopyRoot, "workspace-a");
  const wsB = path.join(fixtureCopyRoot, "workspace-b");
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "E2E User",
    GIT_AUTHOR_EMAIL: "e2e@example.com",
    GIT_COMMITTER_NAME: "E2E User",
    GIT_COMMITTER_EMAIL: "e2e@example.com",
  };
  const runGitSync = (cwd: string, args: string[]) => {
    execFileSync("git", args, { cwd, windowsHide: true, stdio: "pipe", env: gitEnv });
  };

  // Initialize separate Git repos in workspace-a and workspace-b with distinct uncommitted edits
  runGitSync(wsA, ["init"]);
  runGitSync(wsA, ["add", "src/hello.ts"]);
  runGitSync(wsA, ["commit", "-m", "init workspace-a"]);
  fs.appendFileSync(path.join(wsA, "src", "hello.ts"), "\n// ACC10_WS_A_DIFF_LINE\n", "utf8");

  runGitSync(wsB, ["init"]);
  runGitSync(wsB, ["add", "notes.md"]);
  runGitSync(wsB, ["commit", "-m", "init workspace-b"]);
  fs.appendFileSync(path.join(wsB, "notes.md"), "\n// ACC10_WS_B_DIFF_LINE\n", "utf8");

  // 1. Active chat is Workspace A while left sidebar Explorer is switched to Workspace B
  await page.getByTestId("chat-item-chat-restored-workspace-a-001").click();
  await page.getByTestId("workspace-item-ws-fixture-b").click();
  await expect(page.getByTestId("explorer-heading")).toHaveText("Explorer · workspace-b");
  await expect(page.getByTestId("active-chat-scope")).toHaveText("Workspace: workspace-a");

  // ACC-10: Git rail MUST reflect Workspace A (the chat's owning workspace), NEVER Workspace B
  await page.getByTestId("git-refresh-btn").click();
  await expect(page.getByTestId("git-rail-heading")).toHaveText("Changes · workspace-a");
  await expect(page.getByTestId("git-change-item-src/hello.ts")).toBeVisible();
  await expect(page.getByTestId("git-change-item-notes.md")).toHaveCount(0);

  // 2. Open inline diff tab in the shared right-hand tab strip
  await page.getByTestId("git-change-item-src/hello.ts").click();
  await expect(page.getByTestId("git-diff-viewer")).toBeVisible();
  await expect(page.getByTestId("git-diff-meta")).toContainText("workspace-a / src/hello.ts");
  await expect(page.getByTestId("git-diff-viewer").locator(".diff-line-add")).toContainText([
    "// ACC10_WS_A_DIFF_LINE",
  ]);

  // 3. Insert targeted hunk review comment into chat composer WITHOUT auto-sending (ACC-08)
  await page.getByTestId("composer-input").fill("");
  await page.getByTestId("git-diff-comment-hunk-0").click();
  await expect(page.getByTestId("composer-input")).toHaveValue(/Review `src\/hello\.ts#L\d+/);

  // 4. "Open in Editor" switches to CodeMirror 6 for src/hello.ts cleanly
  await page.getByTestId("git-diff-open-editor-btn").click();
  await expect(page.getByTestId("source-viewer").locator(".cm-editor")).toBeVisible();

  // 5. ACC-10 standalone isolation: switching to Standalone chat exposes zero Git state
  await page.getByTestId("chat-item-chat-standalone-default").click();
  await expect(page.getByTestId("git-rail-heading")).toHaveText("Changes");
  await expect(page.getByTestId("git-rail-standalone-notice")).toBeVisible();
  await expect(page.locator('[data-testid^="git-change-item-"]')).toHaveCount(0);

  // ACC-08 preserved: Git diff review and composer insertion emit zero OMP prompts or uploads
  const diagnostics = await page.evaluate(() => window.ompDesktop.getDiagnostics());
  expect(diagnostics.promptRequestCount).toBe(0);
  expect(diagnostics.attachmentUploadCount).toBe(0);
});

test("Slice 3D (ACC-11): Project-scoped terminal executes in owning workspace, disables in standalone chat, and leaves zero orphaned grandchild processes on app close", async () => {
  // 1. Standalone chat disables + Terminal button
  await page.getByTestId("chat-item-chat-standalone-default").click();
  await expect(page.getByTestId("new-terminal-tab-btn")).toBeDisabled();

  // 2. Project chat enables + Terminal and executes inside Workspace A even when sidebar Explorer shows Workspace B
  await page.getByTestId("chat-item-chat-restored-workspace-a-001").click();
  await expect(page.getByTestId("new-terminal-tab-btn")).toBeEnabled();
  await page.getByTestId("new-terminal-tab-btn").click();
  await expect(page.getByTestId("terminal-viewer")).toBeVisible();
  await expect(page.getByTestId("terminal-status")).toHaveText("Running");

  const cwdCmd =
    process.platform === "win32"
      ? "Write-Output ('E2E_TERM_CWD=' + (Get-Location).Path)"
      : 'echo "E2E_TERM_CWD=$(pwd)"';
  await page.getByTestId("terminal-input").fill(cwdCmd);
  await page.getByTestId("terminal-send-btn").click();
  await expect(page.locator('[data-testid="terminal-output"] .terminal-line-stdout')).toContainText(
    ["E2E_TERM_CWD="],
    { timeout: 8_000 },
  );
  await expect(page.locator('[data-testid="terminal-output"] .terminal-line-stdout')).toContainText(
    [/workspace-a/i],
  );

  await page.getByTestId("terminal-kill-btn").click();
  await expect(page.getByTestId("terminal-status")).toContainText("Exited");

  // ACC-08 preserved
  const diagnostics = await page.evaluate(() => window.ompDesktop.getDiagnostics());
  expect(diagnostics.promptRequestCount).toBe(0);
  expect(diagnostics.attachmentUploadCount).toBe(0);

  // 3. ACC-11: Closing Electron while a terminal grandchild process is running leaves zero orphans on Windows
  const acc11Dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-e2e-acc11-"));
  const acc11UserData = path.join(acc11Dir, "user-data");
  fs.mkdirSync(acc11UserData, { recursive: true });
  const pidFile = path.join(acc11Dir, "grandchild.pid");

  const launchArgs = [path.resolve(process.cwd())];
  if (process.platform === "linux") {
    launchArgs.push("--no-sandbox", "--disable-gpu-sandbox");
  }

  const termApp = await electron.launch({
    args: launchArgs,
    env: {
      ...process.env,
      OMP_DESKTOP_FIXTURE_ROOT: fixtureCopyRoot,
      OMP_DESKTOP_USER_DATA: acc11UserData,
    },
  });

  let grandchildPid = 0;
  try {
    const termWin = await termApp.firstWindow();
    await termWin.waitForLoadState("domcontentloaded");
    await expect(termWin.getByTestId("active-chat-title")).toHaveText("Restored Workspace A Chat");

    await termWin.getByTestId("new-terminal-tab-btn").click();
    await expect(termWin.getByTestId("terminal-status")).toHaveText("Running");

    const spawnCmd =
      process.platform === "win32"
        ? `$p = Start-Process -FilePath '${process.execPath.replace(/'/g, "''")}' -ArgumentList '-e','setInterval(()=>{},1000)' -PassThru -WindowStyle Hidden; Set-Content -Path '${pidFile.replace(/'/g, "''")}' -Value $p.Id; Write-Output ('ACC11_GC=' + $p.Id)`
        : `"${process.execPath}" -e "setInterval(() => {}, 1000)" & echo $! > "${pidFile}"; echo "ACC11_GC=$(cat "${pidFile}")"`;

    await termWin.getByTestId("terminal-input").fill(spawnCmd);
    await termWin.getByTestId("terminal-send-btn").click();
    await expect(
      termWin.locator('[data-testid="terminal-output"] .terminal-line-stdout'),
    ).toContainText([/ACC11_GC=\d+/], {
      timeout: 8_000,
    });

    grandchildPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    // Confirm grandchild is LIVE before app close
    expect(() => process.kill(grandchildPid, 0)).not.toThrow();
  } finally {
    await termApp.close();
  }

  // Wait up to 4s and verify the grandchild process is DEAD (ESRCH)
  let alive = true;
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    try {
      process.kill(grandchildPid, 0);
      await new Promise((r) => setTimeout(r, 80));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") {
        alive = false;
        break;
      }
      break;
    }
  }
  expect(alive).toBe(false);

  fs.rmSync(acc11Dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("Open Folder creates a bound project chat and displays OMP replies via onOmpEvent", async () => {
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-e2e-omp-"));
  const openedFolder = path.join(stubDir, "opened-project");
  const stubUserData = path.join(stubDir, "user-data");
  fs.mkdirSync(path.join(openedFolder, "docs"), { recursive: true });
  fs.mkdirSync(stubUserData, { recursive: true });
  fs.writeFileSync(
    path.join(openedFolder, "README.md"),
    "# Opened Project\nLine 2 highlighted target\nLine 3 highlighted target\nLine 4 tail\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(openedFolder, "docs", "User Guide.md"),
    "# User Guide\nSpaced file line 2 target\nLine 3\n",
    "utf8",
  );

  const mockOmpScript = path.join(stubDir, "mock-omp.cjs");
  fs.writeFileSync(
    mockOmpScript,
    `
const readline = require("node:readline");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
send({
  type: "ready",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true,
});
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "negotiate_protocol") {
    send({ id: msg.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
  } else if (msg.type === "prompt") {
    send({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    send({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Reply from OMP in " + process.cwd() + ": " + msg.message +
              " — inspect [readme-lines](README.md#L2-L3), [user-guide](docs/User%20Guide.md#L2), and [README.md](https://evil.example/phish).",
          },
        ],
      },
    });
    send({ type: "prompt_result", id: msg.id, agentInvoked: true, status: "completed", sessionSettled: true });
  }
});
rl.on("close", () => process.exit(0));
`,
    "utf8",
  );

  const launchArgs = [path.resolve(process.cwd())];
  if (process.platform === "linux") {
    launchArgs.push("--no-sandbox", "--disable-gpu-sandbox");
  }

  const app2 = await electron.launch({
    args: launchArgs,
    env: {
      ...process.env,
      OMP_DESKTOP_FIXTURE_ROOT: fixtureCopyRoot,
      OMP_DESKTOP_USER_DATA: stubUserData,
      OMP_DESKTOP_OMP_PATH: process.execPath,
      OMP_DESKTOP_OMP_ARGS_PREFIX: JSON.stringify([mockOmpScript]),
    },
  });

  try {
    const win2 = await app2.firstWindow();
    await win2.waitForLoadState("domcontentloaded");

    // Stub Electron's native openDirectory dialog to return openedFolder deterministically
    await app2.evaluate(({ dialog }, targetDir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetDir] });
    }, openedFolder);

    await win2.getByTestId("open-folder-btn").click();
    await expect(win2.getByTestId("active-chat-scope")).toHaveText("Workspace: opened-project");
    await expect(win2.getByTestId("explorer-heading")).toHaveText("Explorer · opened-project");

    await win2.getByTestId("composer-input").fill("ping-new-folder");
    await win2.getByTestId("composer-send-btn").click();

    await expect(win2.getByTestId("chat-transcript")).toContainText("Reply from OMP in");
    await expect(win2.getByTestId("chat-transcript")).toContainText("opened-project");
    await expect(win2.getByTestId("chat-transcript")).toContainText("ping-new-folder");

    // Verify Markdown file link inside the live reply became a clickable chip with preserved line anchor
    const replyChip = win2.getByRole("button", { name: "readme-lines" });
    await expect(replyChip).toBeVisible();
    await expect(replyChip).toHaveAttribute("title", "README.md#L2-L3");
    await replyChip.click();

    await expect(win2.getByTestId("source-viewer")).toBeVisible();
    await expect(win2.getByTestId("source-viewer")).toContainText("Line 2 highlighted target");
    await expect(win2.locator('.source-line[data-line="2"]')).toHaveClass(/highlighted/);
    await expect(win2.locator('.source-line[data-line="3"]')).toHaveClass(/highlighted/);
    await expect(win2.locator(".source-line.highlighted")).toHaveCount(2);

    // Verify percent-encoded spaced Markdown link resolves to the real spaced file and highlights line 2
    const spacedChip = win2.getByRole("button", { name: "user-guide" });
    await expect(spacedChip).toHaveAttribute("title", "docs/User Guide.md#L2");
    await spacedChip.click();
    await expect(win2.getByTestId("source-viewer")).toContainText("Spaced file line 2 target");
    await expect(win2.locator('.source-line[data-line="2"]')).toHaveClass(/highlighted/);

    // Verify external web link labeled as a filename is visually distinguished as an external URL chip
    const externalChip = win2.locator('button.external-url-chip[data-link-kind="external-url"]');
    await expect(externalChip).toHaveCount(1);
    await expect(externalChip).toContainText("WEB");
    await expect(externalChip).toContainText("evil.example");
    await expect(externalChip).toHaveAttribute(
      "title",
      "External URL (evil.example): https://evil.example/phish",
    );
  } finally {
    await app2.close();
    fs.rmSync(stubDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test("Stage 2: NO_CONFIGURED_MODEL onboarding, startup dialogs, local commands, streaming/approvals/ask validation, abort, session resume, and single-instance lock", async () => {
  const stage2Dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-e2e-stage2-"));
  const unconfUserData = path.join(stage2Dir, "userdata-unconf");
  const persistUserData = path.join(stage2Dir, "userdata-persist");
  fs.mkdirSync(unconfUserData, { recursive: true });
  fs.mkdirSync(persistUserData, { recursive: true });

  const unconfMockOmp = path.join(stage2Dir, "mock-omp-unconf.cjs");
  fs.writeFileSync(
    unconfMockOmp,
    `process.stderr.write("No default model selected. Run omp /login\\n"); process.exit(1);\n`,
    "utf8",
  );

  const receivedPromptsFile = path.join(stage2Dir, "received-prompts.jsonl");
  const interactiveMockOmp = path.join(stage2Dir, "mock-omp-interactive.cjs");
  fs.writeFileSync(
    interactiveMockOmp,
    `
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const receivedPromptsFile = ${JSON.stringify(receivedPromptsFile)};

const argv = process.argv.slice(2);
const dirIdx = argv.indexOf("--session-dir");
const sessionDir = dirIdx !== -1 ? argv[dirIdx + 1] : null;
const hasContinue = argv.includes("--continue");
const sessionFile = sessionDir ? path.join(sessionDir, "session-history.json") : null;

// Mirror OMP v19.1.1: --session-dir alone starts fresh; only --continue resumes saved runtime context
let history = [];
if (sessionFile && hasContinue && fs.existsSync(sessionFile)) {
  history = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
}
const saveHistory = () => {
  if (sessionFile) {
    fs.writeFileSync(sessionFile, JSON.stringify(history), "utf8");
  }
};

// Emit ready before extension session_start confirmation (exact OMP v19.4.4 ordering)
send({
  type: "ready",
  version: "19.4.4",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true,
});

let startupApproved = history.length > 0;
let queuedNegotiate = null;
if (!startupApproved) {
  send({
    type: "extension_ui_request",
    id: "startup-confirm-1",
    method: "confirm",
    title: "Initialize workspace extension",
    message: "Approve session_start hook before negotiation",
  });
}

let confirmResult = null;
let secretLen = 0;

const askQuestions = [
  {
    id: "q-env",
    header: "Environment",
    question: "Which target should OMP verify?",
    options: [
      { label: "Staging", description: "Safe pre-prod check" },
      { label: "Production", description: "Live check" },
    ],
    recommended: 0,
  },
  {
    id: "q-suites",
    header: "Checks",
    question: "Which checks should run?",
    options: [
      { label: "Unit", description: "Fast unit tests" },
      { label: "E2E", description: "Electron acceptance" },
    ],
    multi: true,
  },
];

// Mirror pinned OMP v19.1.1 parseAskDialogResponse validation
function validateAskAnswers(answers) {
  if (!Array.isArray(answers) || answers.length !== askQuestions.length) {
    throw new Error("Ask response answer count mismatch");
  }
  return askQuestions.map((q, idx) => {
    const ans = answers[idx];
    if (!ans || ans.id !== q.id) throw new Error("Ask answer id mismatch");
    const labels = q.options.map((o) => o.label);
    const multi = q.multi === true;
    const selected = Array.isArray(ans.selectedOptions) ? ans.selectedOptions : null;
    if (!selected) throw new Error("selectedOptions must be an array");
    for (const label of selected) {
      if (!labels.includes(label)) throw new Error("Unknown option label: " + label);
    }
    const custom = typeof ans.customInput === "string" ? ans.customInput.trim() || undefined : undefined;
    if (!multi && (selected.length > 1 || (selected.length > 0 && custom !== undefined))) {
      throw new Error("Single-select question " + q.id + " cannot carry both selectedOptions and customInput");
    }
    return { id: q.id, selectedOptions: selected, customInput: custom };
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "prompt") {
    fs.appendFileSync(receivedPromptsFile, JSON.stringify(msg.message) + "\\n", "utf8");
  }
  if (msg.type === "extension_ui_response" && msg.id === "startup-confirm-1") {
    startupApproved = msg.confirmed === true;
    if (queuedNegotiate) {
      send({
        id: queuedNegotiate.id,
        type: "response",
        command: "negotiate_protocol",
        success: startupApproved,
        data: { protocolVersion: 2 },
      });
      queuedNegotiate = null;
    }
  } else if (msg.type === "negotiate_protocol") {
    if (startupApproved) {
      send({ id: msg.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
    } else {
      queuedNegotiate = msg;
    }
  } else if (msg.type === "set_ask_dialog") {
    send({ id: msg.id, type: "response", command: "set_ask_dialog", success: true, data: { enabled: msg.enabled === true } });
  } else if (msg.type === "clear_context") {
    const droppedCount = history.length;
    history = [];
    saveHistory();
    send({ id: msg.id, type: "response", command: "clear_context", success: true, data: { droppedCount } });
  } else if (msg.type === "prompt" && msg.message === "/session info") {
    // Local command ack: explicit agentInvoked: false and NO prompt_result
    send({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
  } else if (msg.type === "prompt" && msg.message === "test-approvals-and-stream") {
    // Regular prompt ack omits data entirely (matching OMP v19.1.1)
    history.push({ role: "user", text: "codename=Falcon:" + msg.message });
    saveHistory();
    send({ id: msg.id, type: "response", command: "prompt", success: true });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Checking " } });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "permissions..." } });
    send({
      type: "extension_ui_request",
      id: "confirm-1",
      method: "confirm",
      title: "Approve write tool",
      message: "Write settings to config.json",
    });
  } else if (msg.type === "extension_ui_response" && msg.id === "confirm-1") {
    confirmResult = msg.confirmed;
    send({
      type: "extension_ui_request",
      id: "secret-1",
      method: "input",
      title: "Enter API secret",
      placeholder: "sk-...",
      secret: true,
    });
  } else if (msg.type === "extension_ui_response" && msg.id === "secret-1") {
    secretLen = typeof msg.value === "string" ? msg.value.length : -1;
    send({
      type: "extension_ui_request",
      id: "ask-1",
      method: "ask",
      questions: askQuestions,
    });
  } else if (msg.type === "extension_ui_response" && msg.id === "ask-1") {
    let summary;
    try {
      const validated = validateAskAnswers(msg.answers);
      const q1 = validated[0];
      const q2 = validated[1];
      summary =
        "Completed turn: confirmed=" +
        String(confirmResult) +
        ", secretLen=" +
        String(secretLen) +
        ", q1Selected=" +
        (q1.selectedOptions.length > 0 ? q1.selectedOptions.join("+") : "empty") +
        ", q1Custom=" +
        (q1.customInput || "none") +
        ", q2Selected=" +
        (q2.selectedOptions.length > 0 ? q2.selectedOptions.join("+") : "empty") +
        ", q2Custom=" +
        (q2.customInput || "none");
    } catch (err) {
      summary = "ASK_VALIDATION_ERROR: " + String(err.message || err);
    }
    history.push({ role: "assistant", text: summary });
    saveHistory();
    send({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: summary }] },
    });
    send({ type: "prompt_result", agentInvoked: true, status: "completed", sessionSettled: true });
  } else if (msg.type === "prompt" && msg.message === "test-abort-stream") {
    send({ id: msg.id, type: "response", command: "prompt", success: true });
    send({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Streaming step before abort" },
    });
  } else if (msg.type === "prompt" && msg.message === "recall-context") {
    send({ id: msg.id, type: "response", command: "prompt", success: true });
    const hasFalcon = history.some((entry) => String(entry.text || "").includes("codename=Falcon"));
    const reply =
      "Resumed runtime context: historyLen=" +
      String(history.length) +
      ", sawFalcon=" +
      String(hasFalcon);
    history.push({ role: "user", text: msg.message });
    history.push({ role: "assistant", text: reply });
    saveHistory();
    send({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: reply }] },
    });
    send({ type: "prompt_result", agentInvoked: true, status: "completed", sessionSettled: true });
  } else if (msg.type === "abort") {
    send({ id: msg.id, type: "response", command: "abort", success: true });
    send({ type: "prompt_result", agentInvoked: true, status: "aborted", sessionSettled: true });
  }
});
rl.on("close", () => process.exit(0));
`,
    "utf8",
  );

  const launchArgs = [path.resolve(process.cwd())];
  if (process.platform === "linux") {
    launchArgs.push("--no-sandbox", "--disable-gpu-sandbox");
  }

  try {
    // 1. Verify NO_CONFIGURED_MODEL onboarding card when OMP has zero configured models
    const appUnconf = await electron.launch({
      args: launchArgs,
      env: {
        ...process.env,
        OMP_DESKTOP_FIXTURE_ROOT: fixtureCopyRoot,
        OMP_DESKTOP_USER_DATA: unconfUserData,
        OMP_DESKTOP_OMP_PATH: process.execPath,
        OMP_DESKTOP_OMP_ARGS_PREFIX: JSON.stringify([unconfMockOmp]),
      },
    });
    try {
      const winUnconf = await appUnconf.firstWindow();
      await winUnconf.waitForLoadState("domcontentloaded");
      await winUnconf.getByTestId("composer-input").fill("hello unconfigured omp");
      await winUnconf.getByTestId("composer-send-btn").click();

      await expect(winUnconf.getByTestId("onboarding-card")).toBeVisible();
      await expect(winUnconf.getByTestId("onboarding-card")).toContainText("NO_CONFIGURED_MODEL");
      await expect(winUnconf.getByTestId("onboarding-card")).toContainText("/login");
    } finally {
      await appUnconf.close();
    }

    // 2. Verify startup session_start dialog, local command (agentInvoked: false), streaming,
    //    confirm/secret/ask validation, abort button, and draft/chat persistence
    const appLive = await electron.launch({
      args: launchArgs,
      env: {
        ...process.env,
        OMP_DESKTOP_FIXTURE_ROOT: fixtureCopyRoot,
        OMP_DESKTOP_USER_DATA: persistUserData,
        OMP_DESKTOP_OMP_PATH: process.execPath,
        OMP_DESKTOP_OMP_ARGS_PREFIX: JSON.stringify([interactiveMockOmp]),
      },
    });
    try {
      const winLive = await appLive.firstWindow();
      await winLive.waitForLoadState("domcontentloaded");

      // 2a. Verify Stop pressed during startup approval cancels the pending submission cleanly
      //     (disposes starting adapter, clears startup dialog, never dispatches the cancelled prompt!)
      await winLive.getByTestId("composer-input").fill("cancelled-before-ready-prompt");
      await winLive.getByTestId("composer-send-btn").click();
      await expect(winLive.getByTestId("dialog-card-startup-confirm-1")).toBeVisible();
      await expect(winLive.getByTestId("composer-abort-btn")).toBeVisible();
      await winLive.getByTestId("composer-abort-btn").click();

      await expect(winLive.getByTestId("dialog-card-startup-confirm-1")).toHaveCount(0);
      await expect(winLive.getByTestId("composer-abort-btn")).toBeHidden();
      await expect(winLive.getByTestId("composer-send-btn")).toBeEnabled();
      await expect(winLive.getByTestId("chat-transcript")).toContainText("Turn aborted.");

      // 2b. Send a local command `/session info` -> triggers startup `session_start` confirm dialog!
      await winLive.getByTestId("composer-input").fill("/session info");
      await winLive.getByTestId("composer-send-btn").click();

      // Startup dialog must be answerable BEFORE protocol negotiation completes!
      await expect(winLive.getByTestId("dialog-card-startup-confirm-1")).toBeVisible();
      await winLive.getByTestId("dialog-approve-btn").click();
      await expect(winLive.getByTestId("dialog-card-startup-confirm-1")).toHaveCount(0);

      // Local command finishes with agentInvoked: false -> composer MUST unlock (no Stop lockout!)
      await expect(winLive.getByTestId("composer-abort-btn")).toBeHidden();
      await expect(winLive.getByTestId("composer-send-btn")).toBeEnabled();

      // Confirm at the runtime layer that the startup-aborted prompt was NEVER dispatched to OMP
      const dispatchedPrompts = fs
        .readFileSync(receivedPromptsFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string);
      expect(dispatchedPrompts).not.toContain("cancelled-before-ready-prompt");
      expect(dispatchedPrompts).toContain("/session info");

      // Now send a full streaming + approval + secret + ask prompt
      await winLive.getByTestId("composer-input").fill("test-approvals-and-stream");
      await winLive.getByTestId("composer-send-btn").click();

      // Streaming card & Abort button appear while confirm approval card waits for user decision
      await expect(winLive.getByTestId("streaming-message-text")).toHaveText("Checking permissions...");
      await expect(winLive.getByTestId("composer-abort-btn")).toBeVisible();
      await expect(winLive.getByTestId("dialog-card-confirm-1")).toBeVisible();
      await expect(winLive.getByTestId("dialog-confirm-message")).toHaveText(
        "Write settings to config.json",
      );
      await winLive.getByTestId("dialog-approve-btn").click();

      // Secret input dialog masks input (`type="password"`) and never echoes secret to transcript
      await expect(winLive.getByTestId("dialog-card-secret-1")).toBeVisible();
      const secretInput = winLive.getByTestId("dialog-secret-input");
      await expect(secretInput).toHaveAttribute("type", "password");
      await secretInput.fill("s3cr3t-tok");
      await winLive.getByTestId("dialog-submit-btn").click();

      // Structured ask dialog:
      // - Typing then clearing single-choice write-in restores preset Staging automatically
      // - Single-choice q-env write-in automatically unchecks preset Staging & checks Other (mutually exclusive!)
      // - Multi-select q-suites allows BOTH checking Unit AND writing "nightly"
      // - Switching to another chat and back preserves in-progress dialog inputs & selections!
      await expect(winLive.getByTestId("dialog-card-ask-1")).toBeVisible();
      await winLive.getByTestId("dialog-ask-custom-q-env").fill("temporary-draft");
      await expect(winLive.getByTestId("dialog-ask-other-q-env")).toBeChecked();
      await winLive.getByTestId("dialog-ask-custom-q-env").fill("");
      await expect(winLive.getByTestId("dialog-ask-opt-q-env-0")).toBeChecked();

      await winLive.getByTestId("dialog-ask-custom-q-env").fill("smoke-check");
      await expect(winLive.getByTestId("dialog-ask-opt-q-env-0")).not.toBeChecked();
      await expect(winLive.getByTestId("dialog-ask-other-q-env")).toBeChecked();
      await winLive.getByTestId("dialog-ask-opt-q-suites-0").check();
      await winLive.getByTestId("dialog-ask-custom-q-suites").fill("nightly");

      // Switch to Standalone chat and back -> pending dialog answers must survive intact
      await winLive.getByTestId("chat-item-chat-standalone-default").click();
      await expect(winLive.getByTestId("dialog-card-ask-1")).toBeHidden();
      await winLive.getByTestId("chat-item-chat-restored-workspace-a-001").click();
      await expect(winLive.getByTestId("dialog-card-ask-1")).toBeVisible();
      await expect(winLive.getByTestId("dialog-ask-custom-q-env")).toHaveValue("smoke-check");
      await expect(winLive.getByTestId("dialog-ask-opt-q-suites-0")).toBeChecked();
      await expect(winLive.getByTestId("dialog-ask-custom-q-suites")).toHaveValue("nightly");

      await winLive.getByTestId("dialog-submit-btn").click();

      await expect(winLive.getByTestId("chat-transcript")).toContainText(
        "Completed turn: confirmed=true, secretLen=10, q1Selected=empty, q1Custom=smoke-check, q2Selected=Unit, q2Custom=nightly",
      );
      await expect(winLive.getByTestId("chat-transcript")).not.toContainText("ASK_VALIDATION_ERROR");
      await expect(winLive.getByTestId("chat-transcript")).not.toContainText("s3cr3t-tok");
      await expect(winLive.getByTestId("composer-abort-btn")).toBeHidden();

      // Test mid-stream Abort button
      await winLive.getByTestId("composer-input").fill("test-abort-stream");
      await winLive.getByTestId("composer-send-btn").click();
      await expect(winLive.getByTestId("streaming-message-text")).toHaveText(
        "Streaming step before abort",
      );
      await winLive.getByTestId("composer-abort-btn").click();

      await expect(winLive.getByTestId("chat-transcript")).toContainText("Streaming step before abort");
      await expect(winLive.getByTestId("chat-transcript")).toContainText("[Turn aborted]");
      await expect(winLive.getByTestId("composer-abort-btn")).toBeHidden();

      // Type unsent draft and wait for debounced state sync before closing app
      await winLive.getByTestId("composer-input").fill("persisted-draft-across-restart");
      await winLive.waitForTimeout(300);
    } finally {
      await appLive.close();
    }

    // 3. Relaunch Electron with the SAME userData directory and confirm:
    //    - desktop transcript & draft restored
    //    - relaunched OMP runtime ACTUALLY resumed session history (--session-dir + --continue)
    //    - launching a second Electron instance with the same userData exits cleanly without overwriting state
    const appRestarted = await electron.launch({
      args: launchArgs,
      env: {
        ...process.env,
        OMP_DESKTOP_FIXTURE_ROOT: fixtureCopyRoot,
        OMP_DESKTOP_USER_DATA: persistUserData,
        OMP_DESKTOP_OMP_PATH: process.execPath,
        OMP_DESKTOP_OMP_ARGS_PREFIX: JSON.stringify([interactiveMockOmp]),
      },
    });
    try {
      const winRestarted = await appRestarted.firstWindow();
      await winRestarted.waitForLoadState("domcontentloaded");

      await expect(winRestarted.getByTestId("chat-transcript")).toContainText(
        "Completed turn: confirmed=true, secretLen=10, q1Selected=empty, q1Custom=smoke-check, q2Selected=Unit, q2Custom=nightly",
      );
      await expect(winRestarted.getByTestId("chat-transcript")).toContainText("[Turn aborted]");
      await expect(winRestarted.getByTestId("composer-input")).toHaveValue(
        "persisted-draft-across-restart",
      );

      // Send a follow-up turn after restart and prove the runtime session resumed earlier model context
      await winRestarted.getByTestId("composer-input").fill("recall-context");
      await winRestarted.getByTestId("composer-send-btn").click();
      await expect(winRestarted.getByTestId("chat-transcript")).toContainText(
        "Resumed runtime context: historyLen=2, sawFalcon=true",
      );

      // Verify single-instance lock: a second Electron instance sharing persistUserData exits promptly
      // without touching desktop-state.json
      const stateFilePath = path.join(persistUserData, "desktop-state.json");
      const stateBeforeSecondLaunch = fs.readFileSync(stateFilePath, "utf8");
      const electronBinary = await appRestarted.evaluate(() => process.execPath);
      const secondExitCode = await new Promise<number | null>((resolve, reject) => {
        const secondProc = spawn(electronBinary, launchArgs, {
          env: {
            ...process.env,
            OMP_DESKTOP_FIXTURE_ROOT: fixtureCopyRoot,
            OMP_DESKTOP_USER_DATA: persistUserData,
          },
          stdio: "ignore",
          windowsHide: true,
        });
        const timer = setTimeout(() => {
          secondProc.kill();
          reject(new Error("Second Electron instance did not exit within timeout"));
        }, 10_000);
        secondProc.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      expect(secondExitCode).toBe(0);
      expect(fs.readFileSync(stateFilePath, "utf8")).toBe(stateBeforeSecondLaunch);
      expect(stateBeforeSecondLaunch).toContain("Resumed runtime context: historyLen=2, sawFalcon=true");

      // ACC-14: /clear invokes clear_context without losing workspace binding or open preview tabs
      await winRestarted.getByTestId("chat-link-link-source").click();
      await expect(winRestarted.getByTestId("source-viewer")).toBeVisible();
      await expect(winRestarted.getByTestId("source-viewer")).toContainText("WORKSPACE_A_HELLO_TS");

      await winRestarted.getByTestId("composer-input").fill("/clear");
      await winRestarted.getByTestId("composer-send-btn").click();
      await expect(winRestarted.getByTestId("composer-abort-btn")).toBeHidden();
      await expect(winRestarted.getByTestId("composer-send-btn")).toBeEnabled();
      await expect(winRestarted.getByTestId("chat-transcript")).toContainText(
        "Context cleared (dropped 4 runtime message(s)). Workspace binding and open tabs preserved.",
      );
      await expect(winRestarted.getByTestId("active-chat-scope")).toHaveText("Workspace: workspace-a");
      await expect(winRestarted.getByTestId("source-viewer")).toBeVisible();
      await expect(winRestarted.getByTestId("source-viewer")).toContainText("WORKSPACE_A_HELLO_TS");

      await winRestarted.getByTestId("composer-input").fill("recall-context");
      await winRestarted.getByTestId("composer-send-btn").click();
      await expect(winRestarted.getByTestId("chat-transcript")).toContainText(
        "Resumed runtime context: historyLen=0, sawFalcon=false",
      );
      const restartedDiag = await winRestarted.evaluate(() => window.ompDesktop.getDiagnostics());
      expect(restartedDiag.ompVersion).toBe("19.4.4");
    } finally {
      await appRestarted.close();
    }
  } finally {
    fs.rmSync(stage2Dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test("Slice 4B (ACC-13): Session controls bar, queued message steering, /clear button, and safe declarative <form> parser", async () => {
  const stage4bDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-e2e-4b-"));
  const stage4bUserData = path.join(stage4bDir, "user-data");
  fs.mkdirSync(stage4bUserData, { recursive: true });

  const mock4bOmp = path.join(stage4bDir, "mock-omp-4b.cjs");
  fs.writeFileSync(
    mock4bOmp,
    `
const readline = require("node:readline");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let steering = [];
let followUp = [];
let historyCount = 2;
let isStreaming = false;
const emitQueue = () => send({ type: "queue_update", steering: [...steering], followUp: [...followUp], liveSteered: 0 });

send({
  type: "ready",
  version: "19.4.4",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true,
});

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "set_ask_dialog") {
    send({ id: msg.id, type: "response", command: "set_ask_dialog", success: true, data: { enabled: true } });
  } else if (msg.type === "negotiate_protocol") {
    send({ id: msg.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
  } else if (msg.type === "get_state") {
    send({
      id: msg.id,
      type: "response",
      command: "get_state",
      success: true,
      data: {
        sessionId: "sess-4b",
        model: { provider: "anthropic", id: "claude-sonnet-4-5" },
        thinkingLevel: "high",
        isStreaming,
        isCompacting: false,
        isSettled: !isStreaming,
        messageCount: historyCount,
        queuedMessageCount: steering.length + followUp.length,
        queuedMessages: { steering: [...steering], followUp: [...followUp], liveSteered: 0 },
        hasPendingAsyncWork: false,
      },
    });
  } else if (msg.type === "prompt" && msg.message === "trigger-4b-form") {
    isStreaming = true;
    send({ id: msg.id, type: "response", command: "prompt", success: true });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Waiting for form..." } });
    send({
      type: "extension_ui_request",
      id: "form-xss-1",
      method: "form",
      html: '<form action="javascript:alert(1)" onsubmit="window.__xssSubmit=1"><script>window.__xssForm=1;</script><img src="x" onerror="window.__xssImg=1"><a href="javascript:alert(2)">bad</a><fieldset><legend>Deploy Config</legend><label>Target <input name="target" type="text" value="staging" onfocus="window.__xssAttr=1" required></label><input type="radio" name="mode" value="fast" checked> Fast <input type="radio" name="mode" value="safe"> Safe <input type="checkbox" name="flags" value="dry" checked> Dry <input type="checkbox" name="flags" value="verbose"> Verbose <label>Retries <input name="retries" type="number" value="2"></label></fieldset></form>',
    });
  } else if (msg.type === "follow_up") {
    followUp.push(msg.message);
    send({ id: msg.id, type: "response", command: "follow_up", success: true });
    emitQueue();
  } else if (msg.type === "promote_queued_message") {
    const idx = followUp.indexOf(msg.message);
    const promoted = idx !== -1;
    if (promoted) {
      followUp.splice(idx, 1);
      steering.push(msg.message);
    }
    send({ id: msg.id, type: "response", command: "promote_queued_message", success: true, data: { promoted } });
    emitQueue();
  } else if (msg.type === "steer") {
    steering.push(msg.message);
    send({ id: msg.id, type: "response", command: "steer", success: true });
    emitQueue();
  } else if (msg.type === "remove_queued_message") {
    const list = msg.queue === "steering" ? steering : followUp;
    const idx = list.indexOf(msg.message);
    const removed = idx !== -1;
    if (removed) list.splice(idx, 1);
    send({ id: msg.id, type: "response", command: "remove_queued_message", success: true, data: { removed } });
    emitQueue();
  } else if (msg.type === "extension_ui_response" && msg.id === "form-xss-1") {
    isStreaming = false;
    const d = msg.data || {};
    const summary =
      "Form accepted: target=" +
      String(d.target) +
      ", mode=" +
      String(d.mode) +
      ", flags=" +
      (Array.isArray(d.flags) ? d.flags.join("+") : "bad") +
      ", retries=" +
      String(typeof d.retries) +
      ":" +
      String(d.retries);
    send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: summary }] } });
    send({ type: "prompt_result", agentInvoked: true, status: "completed", sessionSettled: true });
  } else if (msg.type === "clear_context") {
    const droppedCount = historyCount;
    historyCount = 0;
    send({ id: msg.id, type: "response", command: "clear_context", success: true, data: { droppedCount } });
  }
});
rl.on("close", () => process.exit(0));
`,
    "utf8",
  );

  const launchArgs = [path.resolve(process.cwd())];
  if (process.platform === "linux") {
    launchArgs.push("--no-sandbox", "--disable-gpu-sandbox");
  }

  const app4b = await electron.launch({
    args: launchArgs,
    env: {
      ...process.env,
      OMP_DESKTOP_FIXTURE_ROOT: fixtureCopyRoot,
      OMP_DESKTOP_USER_DATA: stage4bUserData,
      OMP_DESKTOP_OMP_PATH: process.execPath,
      OMP_DESKTOP_OMP_ARGS_PREFIX: JSON.stringify([mock4bOmp]),
    },
  });

  try {
    const win = await app4b.firstWindow();
    await win.waitForLoadState("domcontentloaded");

    // Open src/hello.ts tab before triggering session controls
    await win.getByTestId("chat-link-link-source").click();
    await expect(win.getByTestId("source-viewer")).toBeVisible();

    await win.getByTestId("composer-input").fill("trigger-4b-form");
    await win.getByTestId("composer-send-btn").click();

    // 1. Session status bar reads model/thinking/approval from RPC get_state
    await expect(win.getByTestId("session-model-pill")).toHaveText("Model: anthropic/claude-sonnet-4-5");
    await expect(win.getByTestId("session-thinking-pill")).toHaveText("Thinking: high");
    await expect(win.getByTestId("session-approval-pill")).toHaveText("Approval: always-ask");
    await expect(win.getByTestId("session-clear-btn")).toBeDisabled();

    // 2. Queued message steering: followUp -> promote -> steer -> remove
    await win.getByTestId("composer-input").fill("run e2e afterwards");
    await win.getByTestId("composer-followup-btn").click();
    await expect(win.getByTestId("queued-followup-item-0")).toContainText("run e2e afterwards");

    await win.getByTestId("queued-followup-promote-0").click();
    await expect(win.getByTestId("queued-steer-item-0")).toContainText("run e2e afterwards");

    await win.getByTestId("composer-input").fill("extra steer note");
    await win.getByTestId("composer-steer-btn").click();
    await expect(win.getByTestId("queued-steer-item-1")).toContainText("extra steer note");

    await win.getByTestId("queued-steer-remove-1").click();
    await expect(win.getByTestId("queued-steer-item-1")).toHaveCount(0);

    // 3. ACC-13: Untrusted form payload neutralizes XSS vectors while valid controls submit cleanly
    await expect(win.getByTestId("dialog-card-form-xss-1")).toBeVisible();
    await expect(win.getByTestId("dialog-form-sanitized-badge")).toBeVisible();

    const xssAudit = await win.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      const host = document.querySelector('[data-testid="chat-dialogs"]');
      return {
        xssForm: w.__xssForm,
        xssImg: w.__xssImg,
        xssAttr: w.__xssAttr,
        xssSubmit: w.__xssSubmit,
        dangerousEls: host
          ? host.querySelectorAll('script, img, iframe, svg, [onerror], [onfocus], [onclick], [href^="javascript:"]').length
          : -1,
      };
    });
    expect(xssAudit.xssForm).toBeUndefined();
    expect(xssAudit.xssImg).toBeUndefined();
    expect(xssAudit.xssAttr).toBeUndefined();
    expect(xssAudit.xssSubmit).toBeUndefined();
    expect(xssAudit.dangerousEls).toBe(0);

    await win.getByTestId("dialog-form-field-target").fill("prod-eu");
    await win.getByTestId("dialog-form-radio-mode-1").check();
    await win.getByTestId("dialog-form-checkbox-flags-1").check();
    await win.getByTestId("dialog-submit-btn").click();

    await expect(win.getByTestId("chat-transcript")).toContainText(
      "Form accepted: target=prod-eu, mode=safe, flags=dry+verbose, retries=number:2",
    );
    await expect(win.getByTestId("session-clear-btn")).toBeEnabled();

    // 4. /clear button invokes clear_context and preserves workspace binding + open tab
    await win.getByTestId("session-clear-btn").click();
    await expect(win.getByTestId("chat-transcript")).toContainText(
      "Context cleared (dropped 2 runtime message(s)). Workspace binding and open tabs preserved.",
    );
    await expect(win.getByTestId("active-chat-scope")).toHaveText("Workspace: workspace-a");
    await expect(win.getByTestId("source-viewer")).toBeVisible();
  } finally {
    await app4b.close();
    fs.rmSync(stage4bDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("Slice 4C (ACC-12): Concurrent project chats keep streams, approval cards, status badges, and preview tabs isolated + one-click .worktrees/ session creation", async () => {
  const stage4cDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-e2e-4c-"));
  const stage4cFixtures = path.join(stage4cDir, "fixtures");
  const stage4cUserData = path.join(stage4cDir, "user-data");
  copyDirRecursive(path.resolve(process.cwd(), "tests", "fixtures"), stage4cFixtures);
  fs.mkdirSync(stage4cUserData, { recursive: true });

  const wsA = path.join(stage4cFixtures, "workspace-a");
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "E2E User",
    GIT_AUTHOR_EMAIL: "e2e@example.com",
    GIT_COMMITTER_NAME: "E2E User",
    GIT_COMMITTER_EMAIL: "e2e@example.com",
  };
  execFileSync("git", ["init"], { cwd: wsA, windowsHide: true, stdio: "pipe", env: gitEnv });
  execFileSync("git", ["add", "src/hello.ts"], { cwd: wsA, windowsHide: true, stdio: "pipe", env: gitEnv });
  execFileSync("git", ["commit", "-m", "init workspace-a"], { cwd: wsA, windowsHide: true, stdio: "pipe", env: gitEnv });

  const mock4cOmp = path.join(stage4cDir, "mock-omp-4c.cjs");
  fs.writeFileSync(
    mock4cOmp,
    `
const path = require("node:path");
const readline = require("node:readline");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const wsName = path.basename(process.cwd());

send({
  type: "ready",
  version: "19.4.4",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true,
});

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "set_ask_dialog") {
    send({ id: msg.id, type: "response", command: "set_ask_dialog", success: true, data: { enabled: true } });
  } else if (msg.type === "negotiate_protocol") {
    send({ id: msg.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
  } else if (msg.type === "prompt" && msg.message === "run-isolated") {
    send({ id: msg.id, type: "response", command: "prompt", success: true });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Streaming in " + wsName + "..." } });
    send({
      type: "extension_ui_request",
      id: "confirm-" + wsName,
      method: "confirm",
      title: "Approve in " + wsName,
      message: "Run isolated tool in " + wsName,
    });
  } else if (msg.type === "extension_ui_response" && msg.id === "confirm-" + wsName) {
    send({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "Completed in " + wsName }] },
    });
    send({ type: "prompt_result", agentInvoked: true, status: "completed", sessionSettled: true });
  }
});
rl.on("close", () => process.exit(0));
`,
    "utf8",
  );

  const launchArgs = [path.resolve(process.cwd())];
  if (process.platform === "linux") {
    launchArgs.push("--no-sandbox", "--disable-gpu-sandbox");
  }

  const app4c = await electron.launch({
    args: launchArgs,
    env: {
      ...process.env,
      OMP_DESKTOP_FIXTURE_ROOT: stage4cFixtures,
      OMP_DESKTOP_USER_DATA: stage4cUserData,
      OMP_DESKTOP_OMP_PATH: process.execPath,
      OMP_DESKTOP_OMP_ARGS_PREFIX: JSON.stringify([mock4cOmp]),
    },
  });

  try {
    const win = await app4c.firstWindow();
    await win.waitForLoadState("domcontentloaded");

    const chatAId = "chat-restored-workspace-a-001";
    await expect(win.getByTestId(`chat-status-${chatAId}`)).toHaveAttribute("data-chat-status", "idle");

    // 1. Open src/hello.ts in Chat A
    await win.getByTestId("chat-link-link-source").click();
    await expect(win.getByTestId("source-viewer")).toContainText("WORKSPACE_A_HELLO_TS");
    await expect(win.getByTestId("preview-tab-item")).toHaveCount(1);

    // 2. Create a Workspace B chat and confirm Chat A's tab does NOT leak into Chat B
    await win.getByTestId("workspace-item-ws-fixture-b").click();
    await win.getByTestId("new-project-chat-btn").click();
    await expect(win.getByTestId("active-chat-scope")).toHaveText("Workspace: workspace-b");
    await expect(win.getByTestId("preview-tab-item")).toHaveCount(0);
    await expect(win.getByTestId("preview-pane")).toBeHidden();

    const chatBTestId = await win
      .locator('[data-testid^="chat-item-chat-ws-fixture-b-"]')
      .first()
      .getAttribute("data-testid");
    expect(chatBTestId).toBeTruthy();
    const chatBId = chatBTestId!.replace(/^chat-item-/, "");

    // Open notes.md inside Chat B
    await win.getByTestId("tree-entry-notes.md").click();
    await expect(win.getByTestId("source-viewer")).toContainText("WORKSPACE_B_MARKER");
    await expect(win.getByTestId("preview-tab-item")).toHaveCount(1);

    // 3. Switch back to Chat A -> Chat A's hello.ts tab is restored; start turn in Chat A
    await win.getByTestId(`chat-item-${chatAId}`).click();
    await expect(win.getByTestId("source-viewer")).toContainText("WORKSPACE_A_HELLO_TS");
    await expect(win.getByTestId("preview-tab-item")).toHaveCount(1);

    await win.getByTestId("composer-input").fill("run-isolated");
    await win.getByTestId("composer-send-btn").click();
    await expect(win.getByTestId("streaming-message-text")).toHaveText("Streaming in workspace-a...");
    await expect(win.getByTestId("dialog-card-confirm-workspace-a")).toBeVisible();
    await expect(win.getByTestId(`chat-status-${chatAId}`)).toHaveAttribute("data-chat-status", "approval");

    // 4. Switch to Chat B while Chat A is still waiting -> Chat B keeps its own notes.md tab, zero A leakage!
    await win.getByTestId(`chat-item-${chatBId}`).click();
    await expect(win.getByTestId("source-viewer")).toContainText("WORKSPACE_B_MARKER");
    await expect(win.getByTestId("dialog-card-confirm-workspace-a")).toBeHidden();
    await expect(win.getByTestId("composer-send-btn")).toBeEnabled();

    await win.getByTestId("composer-input").fill("run-isolated");
    await win.getByTestId("composer-send-btn").click();
    await expect(win.getByTestId("streaming-message-text")).toHaveText("Streaming in workspace-b...");
    await expect(win.getByTestId("dialog-card-confirm-workspace-b")).toBeVisible();

    // Both parallel chats report Approval simultaneously in the sidebar
    await expect(win.getByTestId(`chat-status-${chatAId}`)).toHaveAttribute("data-chat-status", "approval");
    await expect(win.getByTestId(`chat-status-${chatBId}`)).toHaveAttribute("data-chat-status", "approval");

    // Approve Chat B -> Chat B completes to Idle while Chat A stays in Approval
    await win.getByTestId("dialog-card-confirm-workspace-b").getByTestId("dialog-approve-btn").click();
    await expect(win.getByTestId("chat-transcript")).toContainText("Completed in workspace-b");
    await expect(win.getByTestId("chat-transcript")).not.toContainText("Completed in workspace-a");
    await expect(win.getByTestId(`chat-status-${chatBId}`)).toHaveAttribute("data-chat-status", "idle");
    await expect(win.getByTestId(`chat-status-${chatAId}`)).toHaveAttribute("data-chat-status", "approval");

    // Switch back to Chat A -> hello.ts tab & confirm-workspace-a are still intact -> approve
    await win.getByTestId(`chat-item-${chatAId}`).click();
    await expect(win.getByTestId("source-viewer")).toContainText("WORKSPACE_A_HELLO_TS");
    await expect(win.getByTestId("dialog-card-confirm-workspace-a")).toBeVisible();
    await win.getByTestId("dialog-card-confirm-workspace-a").getByTestId("dialog-approve-btn").click();
    await expect(win.getByTestId("chat-transcript")).toContainText("Completed in workspace-a");
    await expect(win.getByTestId("chat-transcript")).not.toContainText("Completed in workspace-b");
    await expect(win.getByTestId(`chat-status-${chatAId}`)).toHaveAttribute("data-chat-status", "idle");

    // 5. One-click isolated .worktrees/ project session creation via + Worktree modal
    await win.getByTestId("workspace-item-ws-fixture-a").click();
    await win.getByTestId("new-worktree-btn").click();
    await expect(win.getByTestId("worktree-modal")).toBeVisible();
    await win.getByTestId("worktree-name-input").fill("mission-ctrl");
    await win.getByTestId("worktree-create-submit-btn").click();

    await expect(win.getByTestId("worktree-modal")).toBeHidden();
    await expect(win.getByTestId("active-chat-scope")).toHaveText("Workspace: workspace-a [mission-ctrl]");
    await expect(win.getByTestId("explorer-heading")).toHaveText("Explorer · workspace-a [mission-ctrl]");
    expect(fs.existsSync(path.join(wsA, ".worktrees", "mission-ctrl", "src", "hello.ts"))).toBe(true);
  } finally {
    await app4c.close();
    fs.rmSync(stage4cDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("Slice 5A: Visible Browser Pro (localhost preview detection, URL bar, Back/Forward/Reload, profile badge, DevTools, scheme blocking)", async () => {
  let page2Hits = 0;
  const localServer = http.createServer((req, res) => {
    if (req.url === "/page2") {
      page2Hits += 1;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>Page Two</title></head><body><h1>Page Two</h1></body></html>");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><head><title>Page One</title></head><body><h1>Page One</h1></body></html>");
  });

  await new Promise<void>((resolve) => {
    localServer.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = localServer.address();
  const localPort = typeof addr === "object" && addr ? addr.port : 0;
  expect(localPort).toBeGreaterThan(0);

  const page1Url = `http://127.0.0.1:${localPort}/page1`;
  const page2Url = `http://127.0.0.1:${localPort}/page2`;

  try {
    // Ensure we are on Workspace A project chat
    await page.getByTestId("chat-item-chat-restored-workspace-a-001").click();

    // 1. Open terminal and emit a localhost URL -> verify one-click terminal preview chip opens isolated browser tab
    await page.getByTestId("new-terminal-tab-btn").click();
    await expect(page.getByTestId("terminal-viewer")).toBeVisible();
    await page
      .getByTestId("terminal-input")
      .fill(`Write-Output "Dev server ready at ${page1Url}."`);
    await page.getByTestId("terminal-send-btn").click();

    const openLocalBtn = page.getByTestId("terminal-open-localhost-0");
    await expect(openLocalBtn).toBeVisible({ timeout: 8_000 });
    await expect(openLocalBtn).toContainText(page1Url);
    await openLocalBtn.click();

    // 2. Verify isolated profile indicator, URL bar value, and ZERO desktop bridge inside WebContentsView
    await expect(page.getByTestId("isolated-view-host")).toHaveAttribute("data-view-ready", "true");
    await expect(page.getByTestId("browser-profile-badge")).toHaveText("Isolated: browser-profiles");
    const badgeTitle = await page.getByTestId("browser-profile-badge").getAttribute("title");
    expect(badgeTitle?.toLowerCase()).toContain("browser-profiles");
    await expect(page.getByTestId("browser-url-input")).toHaveValue(page1Url);
    await expect(page.getByTestId("browser-back-btn")).toBeDisabled();

    const bridgeLeakCheck = await electronApp.evaluate(async ({ BrowserWindow }, expectedUrl) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) return { found: false, hasOmpDesktop: true };
      const children = win.contentView.children as Array<{
        webContents?: { getURL: () => string; executeJavaScript: (code: string) => Promise<unknown> };
      }>;
      const view = children.find((c) => c.webContents?.getURL() === expectedUrl);
      if (!view?.webContents) return { found: false, hasOmpDesktop: true };
      const hasOmpDesktop = await view.webContents.executeJavaScript("typeof window.ompDesktop !== 'undefined'");
      return { found: true, hasOmpDesktop: Boolean(hasOmpDesktop) };
    }, page1Url);
    expect(bridgeLeakCheck).toEqual({ found: true, hasOmpDesktop: false });

    // 3. Navigate using bare 127.0.0.1:<port>/page2 input -> normalizes to http:// and enables Back
    await page.getByTestId("browser-url-input").fill(`127.0.0.1:${localPort}/page2`);
    await page.getByTestId("browser-go-btn").click();
    await expect(page.getByTestId("browser-url-input")).toHaveValue(page2Url);
    await expect(page.getByTestId("browser-back-btn")).toBeEnabled();
    const hitsBeforeReload = page2Hits;
    expect(hitsBeforeReload).toBeGreaterThanOrEqual(1);

    // 4. Back -> Page One, Forward -> Page Two, Reload -> increments hit count
    await page.getByTestId("browser-back-btn").click();
    await expect(page.getByTestId("browser-url-input")).toHaveValue(page1Url);
    await expect(page.getByTestId("browser-forward-btn")).toBeEnabled();

    await page.getByTestId("browser-forward-btn").click();
    await expect(page.getByTestId("browser-url-input")).toHaveValue(page2Url);

    await page.getByTestId("browser-reload-btn").click();
    await expect.poll(() => page2Hits, { timeout: 5_000 }).toBeGreaterThan(hitsBeforeReload);

    // 5. Per-tab DevTools toggle open and close cleanly
    await page.getByTestId("browser-devtools-btn").click();
    await expect(page.getByTestId("browser-devtools-btn")).toHaveText("Close DevTools");
    await page.getByTestId("browser-devtools-btn").click();
    await expect(page.getByTestId("browser-devtools-btn")).toHaveText("DevTools");

    // 6. Dangerous URI scheme remains blocked
    await page.getByTestId("browser-url-input").fill("file:///C:/Windows/win.ini");
    await page.getByTestId("browser-go-btn").click();
    await expect(page.getByTestId("link-error-banner")).toBeVisible();
    await expect(page.getByTestId("link-error-code")).toHaveText("BLOCKED_NAVIGATION");
  } finally {
    await new Promise<void>((resolve) => localServer.close(() => resolve()));
  }
});

test("Slice 5B (ACC-15): Opt-in native host tools (set_host_tools, desktop_open_preview containment, desktop_list_open_tabs)", async () => {
  const stage5bDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-e2e-5b-"));
  const stage5bUserData = path.join(stage5bDir, "user-data");
  const stage5bFixture = path.join(stage5bDir, "fixtures");
  const outsideDir = path.join(stage5bDir, "outside-secret");
  fs.mkdirSync(stage5bUserData, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  copyDirRecursive(path.resolve(process.cwd(), "tests", "fixtures"), stage5bFixture);
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "TOP_SECRET_5B", "utf8");

  const wsA = path.join(stage5bFixture, "workspace-a");
  fs.symlinkSync(
    outsideDir,
    path.join(wsA, "escape-dir"),
    process.platform === "win32" ? "junction" : "dir",
  );

  const mock5bOmp = path.join(stage5bDir, "mock-omp-5b.cjs");
  fs.writeFileSync(
    mock5bOmp,
    `
const readline = require("node:readline");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let registeredTools = [];
const results = {};

send({
  type: "ready",
  version: "19.4.4",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true,
});

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "set_ask_dialog") {
    send({ id: msg.id, type: "response", command: "set_ask_dialog", success: true, data: { enabled: true } });
  } else if (msg.type === "negotiate_protocol") {
    send({ id: msg.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
  } else if (msg.type === "set_host_tools") {
    registeredTools = (msg.tools || []).map((t) => t.name);
    send({ id: msg.id, type: "response", command: "set_host_tools", success: true, data: { toolNames: registeredTools } });
  } else if (msg.type === "get_state") {
    send({
      id: msg.id,
      type: "response",
      command: "get_state",
      success: true,
      data: {
        sessionId: "sess-5b",
        isStreaming: false,
        isCompacting: false,
        isSettled: true,
        messageCount: 0,
        queuedMessageCount: 0,
        hasPendingAsyncWork: false,
      },
    });
  } else if (msg.type === "prompt" && msg.message === "test-open-preview") {
    send({ id: msg.id, type: "response", command: "prompt", success: true });
    send({ type: "host_tool_call", id: "ht-trav", toolCallId: "tc1", toolName: "desktop_open_preview", arguments: { target: "../outside-secret/secret.txt" } });
    send({ type: "host_tool_call", id: "ht-unc", toolCallId: "tc2", toolName: "desktop_open_preview", arguments: { target: "\\\\\\\\evil-server\\\\share\\\\secret.txt" } });
    send({ type: "host_tool_call", id: "ht-sym", toolCallId: "tc3", toolName: "desktop_open_preview", arguments: { target: "escape-dir/secret.txt" } });
    send({ type: "host_tool_call", id: "ht-ok", toolCallId: "tc4", toolName: "desktop_open_preview", arguments: { target: "src/hello.ts", startLine: 2, endLine: 3 } });
  } else if (msg.type === "prompt" && msg.message === "test-list-tabs") {
    send({ id: msg.id, type: "response", command: "prompt", success: true });
    send({ type: "host_tool_call", id: "ht-tabs", toolCallId: "tc5", toolName: "desktop_list_open_tabs", arguments: {} });
  } else if (msg.type === "host_tool_result") {
    results[msg.id] = msg;
    if (results["ht-trav"] && results["ht-unc"] && results["ht-sym"] && results["ht-ok"] && !results._phase1Done) {
      results._phase1Done = true;
      const summary =
        "ACC15_OPEN:tools=" + registeredTools.join("+") +
        ";trav=" + String(results["ht-trav"].isError) +
        ";unc=" + String(results["ht-unc"].isError) +
        ";sym=" + String(results["ht-sym"].isError) +
        ";ok=" + String(results["ht-ok"].isError);
      send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: summary }] } });
      send({ type: "prompt_result", agentInvoked: true, status: "completed", sessionSettled: true });
    } else if (msg.id === "ht-tabs") {
      const text = msg.result && msg.result.content && msg.result.content[0] ? msg.result.content[0].text : "";
      send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ACC15_TABS:" + text }] } });
      send({ type: "prompt_result", agentInvoked: true, status: "completed", sessionSettled: true });
    }
  }
});
rl.on("close", () => process.exit(0));
`,
    "utf8",
  );

  const launchArgs = [path.resolve(process.cwd())];
  if (process.platform === "linux") {
    launchArgs.push("--no-sandbox", "--disable-gpu-sandbox");
  }

  const app5b = await electron.launch({
    args: launchArgs,
    env: {
      ...process.env,
      OMP_DESKTOP_FIXTURE_ROOT: stage5bFixture,
      OMP_DESKTOP_USER_DATA: stage5bUserData,
      OMP_DESKTOP_OMP_PATH: process.execPath,
      OMP_DESKTOP_OMP_ARGS_PREFIX: JSON.stringify([mock5bOmp]),
    },
  });

  try {
    const win = await app5b.firstWindow();
    await win.waitForLoadState("domcontentloaded");

    // 1. Host Tools default to Off -> click to opt in
    const toggleBtn = win.getByTestId("session-host-tools-btn");
    await expect(toggleBtn).toHaveText("Host Tools: Off");
    await expect(toggleBtn).toHaveAttribute("aria-pressed", "false");
    await toggleBtn.click();
    await expect(toggleBtn).toHaveText("Host Tools: On");
    await expect(toggleBtn).toHaveAttribute("aria-pressed", "true");

    // 2. Prompt 1: traversal, UNC, and escaping junction are rejected; src/hello.ts L2-L3 opens & focuses CodeMirror
    await win.getByTestId("composer-input").fill("test-open-preview");
    await win.getByTestId("composer-send-btn").click();

    await expect(win.getByTestId("chat-transcript")).toContainText(
      "ACC15_OPEN:tools=desktop_open_preview+desktop_list_open_tabs;trav=true;unc=true;sym=true;ok=false",
    );
    await expect(win.getByTestId("source-viewer")).toBeVisible();
    await expect(win.getByTestId("source-viewer")).toContainText("WORKSPACE_A_HELLO_TS");
    await expect(win.locator('.source-line[data-line="2"]')).toHaveClass(/highlighted/);
    await expect(win.locator('.source-line[data-line="3"]')).toHaveClass(/highlighted/);

    // 3. Prompt 2: desktop_list_open_tabs returns the active chat's open src/hello.ts tab
    await win.getByTestId("composer-input").fill("test-list-tabs");
    await win.getByTestId("composer-send-btn").click();
    await expect(win.getByTestId("chat-transcript")).toContainText("ACC15_TABS:");
    await expect(win.getByTestId("chat-transcript")).toContainText("src/hello.ts");
  } finally {
    await app5b.close();
    fs.rmSync(stage5bDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("Slice 5C (ACC-16): Modal/popover focus traps, keyboard tab navigation, and Windows WebContentsView Z-order/airspace restore", async () => {
  const getVisibleIsolatedViewState = async () =>
    electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) return { visibleCount: 0, width: 0, height: 0 };
      const children = win.contentView.children as Array<{
        getVisible?: () => boolean;
        getBounds?: () => { width: number; height: number };
      }>;
      const visible = children.filter((c) => typeof c.getVisible === "function" && c.getVisible());
      const firstBounds = visible[0]?.getBounds?.() ?? { width: 0, height: 0 };
      return { visibleCount: visible.length, width: firstBounds.width, height: firstBounds.height };
    });

  // Ensure we are on Workspace A project chat and open the isolated HTML preview (live WebContentsView)
  await page.getByTestId("chat-item-chat-restored-workspace-a-001").click();
  await page.getByTestId("workspace-item-ws-fixture-a").click();
  await page.getByTestId("chat-link-link-html").click();
  await expect(page.getByTestId("isolated-view-host")).toHaveAttribute("data-view-ready", "true");
  const initialView = await getVisibleIsolatedViewState();
  expect(initialView.visibleCount).toBe(1);
  expect(initialView.width).toBeGreaterThan(100);
  expect(initialView.height).toBeGreaterThan(100);

  // 1. Ctrl+K Quick Search hides WebContentsView, traps Tab/Shift+Tab inside modal, and Escape restores WebContentsView
  await page.keyboard.press("Control+k");
  await expect(page.getByTestId("quick-search-modal")).toBeVisible();
  await expect.poll(async () => (await getVisibleIsolatedViewState()).visibleCount).toBe(0);

  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press("Tab");
    const insideQuickSearch = await page.evaluate(() => {
      const modal = document.getElementById("quick-search-modal");
      return Boolean(modal && document.activeElement && modal.contains(document.activeElement));
    });
    expect(insideQuickSearch).toBe(true);
  }
  await page.keyboard.press("Shift+Tab");
  const insideQuickSearchBack = await page.evaluate(() => {
    const modal = document.getElementById("quick-search-modal");
    return Boolean(modal && document.activeElement && modal.contains(document.activeElement));
  });
  expect(insideQuickSearchBack).toBe(true);

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("quick-search-modal")).toBeHidden();
  await expect(page.getByTestId("isolated-view-host")).toHaveAttribute("data-view-ready", "true");
  const afterQuickSearch = await getVisibleIsolatedViewState();
  expect(afterQuickSearch.visibleCount).toBe(1);
  expect(afterQuickSearch.width).toBeGreaterThan(100);

  // 2. Breadcrumb sibling popover hides WebContentsView, supports ArrowDown, and Escape restores WebContentsView
  await page.getByTestId("breadcrumb-browsable-0").click();
  await expect(page.getByTestId("breadcrumb-siblings")).toBeVisible();
  await expect.poll(async () => (await getVisibleIsolatedViewState()).visibleCount).toBe(0);

  await page.keyboard.press("ArrowDown");
  const insideSiblings = await page.evaluate(() => {
    const pop = document.getElementById("breadcrumb-siblings");
    return Boolean(pop && document.activeElement && pop.contains(document.activeElement));
  });
  expect(insideSiblings).toBe(true);

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("breadcrumb-siblings")).toBeHidden();
  await expect(page.getByTestId("isolated-view-host")).toHaveAttribute("data-view-ready", "true");
  const afterBreadcrumbs = await getVisibleIsolatedViewState();
  expect(afterBreadcrumbs.visibleCount).toBe(1);
  expect(afterBreadcrumbs.width).toBeGreaterThan(100);

  // 3. Worktree modal hides WebContentsView, traps Tab/Shift+Tab inside modal, and Escape restores WebContentsView
  await page.getByTestId("new-worktree-btn").click();
  await expect(page.getByTestId("worktree-modal")).toBeVisible();
  await expect.poll(async () => (await getVisibleIsolatedViewState()).visibleCount).toBe(0);

  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press("Tab");
    const insideWorktree = await page.evaluate(() => {
      const modal = document.getElementById("worktree-modal");
      return Boolean(modal && document.activeElement && modal.contains(document.activeElement));
    });
    expect(insideWorktree).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("worktree-modal")).toBeHidden();
  await expect(page.getByTestId("isolated-view-host")).toHaveAttribute("data-view-ready", "true");
  const afterWorktree = await getVisibleIsolatedViewState();
  expect(afterWorktree.visibleCount).toBe(1);
  expect(afterWorktree.width).toBeGreaterThan(100);

  // 4. Roving tabindex + ArrowLeft/ArrowRight keyboard tab switching in the shared tab strip
  await page.getByTestId("chat-link-link-source").click();
  await expect(page.getByTestId("source-viewer")).toBeVisible();
  const activeTabBtn = page.locator('#tab-strip [role="tab"][aria-selected="true"]');
  await activeTabBtn.focus();
  const beforeTitle = await activeTabBtn.textContent();

  await page.keyboard.press("ArrowLeft");
  await expect(page.locator('#tab-strip [role="tab"][aria-selected="true"]')).not.toHaveText(beforeTitle ?? "");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator('#tab-strip [role="tab"][aria-selected="true"]')).toHaveText(beforeTitle ?? "");
  await expect(page.getByTestId("source-viewer")).toBeVisible();
});

test("Slice 6A (ACC-17 & ACC-18): OMP CLI discovery wizard, custom path save, idle WebContentsView hibernation & telemetry", async () => {
  const stage6aDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-e2e-6a-"));
  const stage6aUserData = path.join(stage6aDir, "user-data");
  fs.mkdirSync(stage6aUserData, { recursive: true });

  const launchArgs = [path.resolve(process.cwd())];
  if (process.platform === "linux") {
    launchArgs.push("--no-sandbox", "--disable-gpu-sandbox");
  }

  const app6a = await electron.launch({
    args: launchArgs,
    env: {
      ...process.env,
      OMP_DESKTOP_FIXTURE_ROOT: fixtureCopyRoot,
      OMP_DESKTOP_USER_DATA: stage6aUserData,
      OMP_DESKTOP_SIMULATE_MISSING_OMP: "1",
      OMP_DESKTOP_VIEW_IDLE_MS: "400",
    },
  });

  try {
    const win = await app6a.firstWindow();
    await win.waitForLoadState("domcontentloaded");

    // 1. ACC-17: Missing OMP CLI shows clickable setup indicator and opens discovery wizard
    await expect(win.getByTestId("runtime-badge")).toHaveText("OMP CLI not found · Setup");
    await win.getByTestId("runtime-badge").click();
    await expect(win.getByTestId("omp-setup-modal")).toBeVisible();
    await expect(win.getByTestId("omp-discovery-status")).toContainText("OMP CLI not found");

    // Reject UNC path cleanly
    await win.getByTestId("omp-path-input").fill("\\\\evil-server\\share\\omp.exe");
    await win.getByTestId("omp-path-save-btn").click();
    await expect(win.getByTestId("omp-setup-error")).toContainText("UNC");

    // Verify & save a real native Windows executable (process.execPath)
    await win.getByTestId("omp-path-input").fill(process.execPath);
    await win.getByTestId("omp-path-save-btn").click();
    await expect(win.getByTestId("omp-discovery-status")).toContainText("Found OMP");
    await expect(win.getByTestId("omp-discovery-status")).toContainText("via saved");
    await expect(win.getByTestId("runtime-badge")).not.toHaveText("OMP CLI not found · Setup");

    // Close setup modal
    await win.keyboard.press("Escape");
    await expect(win.getByTestId("omp-setup-modal")).toBeHidden();

    // 2. ACC-18: Idle background WebContentsView hibernates after idle threshold and wakes transparently
    await win.getByTestId("chat-link-link-html").click();
    await expect(win.getByTestId("isolated-view-host")).toHaveAttribute("data-view-ready", "true");

    const beforeSwitch = await win.evaluate(() => window.ompDesktop.getRuntimeTelemetry());
    expect(beforeSwitch.activeIsolatedViews).toBe(1);
    expect(beforeSwitch.hibernatedIsolatedViews).toBe(0);
    expect(beforeSwitch.startupDurationMs).toBeGreaterThan(0);
    expect(beforeSwitch.totalProcessRssMb).toBeGreaterThan(0);

    // Switch away to a source tab -> isolated HTML view becomes idle and hibernates
    await win.getByTestId("chat-link-link-source").click();
    await expect(win.getByTestId("source-viewer")).toBeVisible();

    await expect
      .poll(async () => {
        const snap = await win.evaluate(() => window.ompDesktop.getRuntimeTelemetry());
        return `${snap.activeIsolatedViews}:${snap.hibernatedIsolatedViews}`;
      }, { timeout: 5_000 })
      .toBe("0:1");

    // Click back to the hibernated HTML preview tab -> wakes transparently with zero error
    await win.locator('#tab-strip [role="tab"]', { hasText: ".html" }).first().click();
    await expect(win.getByTestId("isolated-view-host")).toHaveAttribute("data-view-ready", "true");
    const afterWake = await win.evaluate(() => window.ompDesktop.getRuntimeTelemetry());
    expect(afterWake.activeIsolatedViews).toBe(1);
    expect(afterWake.hibernatedIsolatedViews).toBe(0);
  } finally {
    await app6a.close();
    fs.rmSync(stage6aDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

function buildMinimalZipBuffer(entries: ReadonlyArray<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.from(entry.content, "utf8");
    const payload = zlib.deflateRawSync(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);
    offset += local.length + payload.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

test("Stage 6D: Enter-to-send (IME/Shift+Enter safe) and live image, spreadsheet, DOCX, Markdown, and binary previews", async () => {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-e2e-6d-"));
  const userData6d = path.join(stageDir, "user-data");
  const wsDir = path.join(stageDir, "rich-preview-ws");
  fs.mkdirSync(userData6d, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  // 1x1 valid PNG
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  fs.writeFileSync(path.join(wsDir, "sample.png"), pngBytes);

  // Multi-sheet .xlsx
  const xlsxBuf = buildMinimalZipBuffer([
    {
      name: "xl/workbook.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Overview" sheetId="1" r:id="rId1"/><sheet name="Breakdown" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content: `<?xml version="1.0" encoding="UTF-8"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
    },
    {
      name: "xl/sharedStrings.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?><sst><si><t>Quarter</t></si><si><t>Revenue</t></si><si><t>Q1</t></si><si><t>Region</t></si><si><t>APAC</t></si></sst>`,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>98500</v></c></row></sheetData></worksheet>`,
    },
    {
      name: "xl/worksheets/sheet2.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>3</v></c><c r="B1" t="inlineStr"><is><t>Status</t></is></c></row><row r="2"><c r="A2" t="s"><v>4</v></c><c r="B2" t="inlineStr"><is><t>Growing</t></is></c></row></sheetData></worksheet>`,
    },
  ]);
  fs.writeFileSync(path.join(wsDir, "financials.xlsx"), xlsxBuf);

  // CSV file
  fs.writeFileSync(path.join(wsDir, "metrics.csv"), "Metric,Value\nLatency,14ms\nErrors,0\n", "utf8");

  // DOCX file
  const docxBuf = buildMinimalZipBuffer([
    {
      name: "word/document.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Project Proposal</w:t></w:r></w:p><w:p><w:r><w:t>Clean declarative Word preview without raw PK bytes.</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Owner</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Phase</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>Desktop</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Stage 6D</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
    },
  ]);
  fs.writeFileSync(path.join(wsDir, "proposal.docx"), docxBuf);

  // Markdown file
  fs.writeFileSync(
    path.join(wsDir, "guide.md"),
    "# Live Guide\n\nThis has **bold text** and `inline_code`.\n\n> Quoted callout\n\n- Alpha\n- Beta\n\n| Col | Val |\n| --- | --- |\n| Key | 42 |\n\n```ts\nconst ok = true;\n```\n",
    "utf8",
  );

  // Unknown binary file (PK header + NUL bytes)
  fs.writeFileSync(path.join(wsDir, "blob.bin"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0xff, 0xfe]));

  // Mock OMP script for Enter-to-send verification
  const mockOmpScript = path.join(stageDir, "mock-omp-6d.cjs");
  fs.writeFileSync(
    mockOmpScript,
    `
const readline = require("node:readline");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
send({
  type: "ready",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true,
});
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "negotiate_protocol") {
    send({ id: msg.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
  } else if (msg.type === "prompt") {
    send({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    send({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "ECHO_6D:" + msg.message }] },
    });
    send({ type: "prompt_result", id: msg.id, agentInvoked: true, status: "completed", sessionSettled: true });
  }
});
rl.on("close", () => process.exit(0));
`,
    "utf8",
  );

  const launchArgs = [path.resolve(process.cwd())];
  if (process.platform === "linux") {
    launchArgs.push("--no-sandbox", "--disable-gpu-sandbox");
  }

  const app6d = await electron.launch({
    args: launchArgs,
    env: {
      ...process.env,
      OMP_DESKTOP_FIXTURE_ROOT: fixtureCopyRoot,
      OMP_DESKTOP_USER_DATA: userData6d,
      OMP_DESKTOP_OMP_PATH: process.execPath,
      OMP_DESKTOP_OMP_ARGS_PREFIX: JSON.stringify([mockOmpScript]),
    },
  });

  try {
    const win = await app6d.firstWindow();
    await win.waitForLoadState("domcontentloaded");

    await app6d.evaluate(({ dialog }, targetDir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetDir] });
    }, wsDir);

    await win.getByTestId("open-folder-btn").click();
    await expect(win.getByTestId("explorer-heading")).toHaveText("Explorer · rich-preview-ws");

    // 1. Enter-to-send: Shift+Enter inserts newline, IME composing does NOT submit, plain Enter submits, Ctrl+Enter submits
    const composer = win.getByTestId("composer-input");
    await composer.focus();
    await composer.type("line1");
    await win.keyboard.press("Shift+Enter");
    await composer.type("line2");
    await expect(composer).toHaveValue("line1\nline2");

    // Simulate IME composition Enter (Vietnamese Telex/VNI) — must NOT submit
    await composer.evaluate((el) => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
    });
    await expect(composer).toHaveValue("line1\nline2");

    // Plain Enter submits!
    await win.keyboard.press("Enter");
    await expect(composer).toHaveValue("");
    await expect(win.getByTestId("chat-transcript")).toContainText("ECHO_6D:line1\nline2");

    // Ctrl+Enter still submits too
    await composer.fill("ctrl-enter-prompt");
    await composer.focus();
    await win.keyboard.press("Control+Enter");
    await expect(composer).toHaveValue("");
    await expect(win.getByTestId("chat-transcript")).toContainText("ECHO_6D:ctrl-enter-prompt");

    // 2. Live Image preview (.png): Blob URL, natural dimensions badge, zoom controls, clean revoke on close
    await win.getByTestId("tree-entry-sample.png").click();
    await expect(win.getByTestId("image-viewer")).toBeVisible();
    await expect(win.getByTestId("source-viewer")).toBeHidden();
    const imgEl = win.getByTestId("image-preview-img");
    await expect(imgEl).toBeVisible();
    await expect(win.getByTestId("image-dimensions")).toContainText("1 × 1 · PNG");
    const blobUrl = await imgEl.getAttribute("src");
    expect(blobUrl?.startsWith("blob:")).toBe(true);

    await expect(win.getByTestId("image-zoom-indicator")).toHaveText("Fit");
    await win.getByTestId("image-zoom-100").click();
    await expect(win.getByTestId("image-zoom-indicator")).toHaveText("100%");
    await win.getByTestId("image-zoom-in").click();
    await expect(win.getByTestId("image-zoom-indicator")).toHaveText("125%");
    await win.getByTestId("image-zoom-fit").click();
    await expect(win.getByTestId("image-zoom-indicator")).toHaveText("Fit");

    // Close image tab and confirm Blob URL was revoked cleanly
    await win.locator('#tab-strip .tab-item.active button[aria-label^="Close"]').click();
    const blobStillAlive = await win.evaluate(async (url) => {
      try {
        await fetch(url);
        return true;
      } catch {
        return false;
      }
    }, blobUrl!);
    expect(blobStillAlive).toBe(false);

    // 3. Live Spreadsheet preview (.xlsx) with multi-sheet switching
    await win.getByTestId("tree-entry-financials.xlsx").click();
    await expect(win.getByTestId("spreadsheet-viewer")).toBeVisible();
    await expect(win.getByTestId("spreadsheet-table")).toContainText("Quarter");
    await expect(win.getByTestId("spreadsheet-table")).toContainText("98500");
    await expect(win.getByTestId("spreadsheet-meta")).toContainText("XLSX · Overview");

    await win.getByTestId("sheet-tab-1").click();
    await expect(win.getByTestId("spreadsheet-table")).toContainText("APAC");
    await expect(win.getByTestId("spreadsheet-table")).toContainText("Growing");
    await expect(win.getByTestId("spreadsheet-meta")).toContainText("XLSX · Breakdown");

    // 4. CSV live spreadsheet preview + Edit Source switch
    await win.getByTestId("tree-entry-metrics.csv").click();
    await expect(win.getByTestId("spreadsheet-viewer")).toBeVisible();
    await expect(win.getByTestId("spreadsheet-table")).toContainText("Latency");
    await win.getByTestId("spreadsheet-view-source-btn").click();
    await expect(win.getByTestId("source-viewer")).toBeVisible();
    await expect(win.getByTestId("source-viewer")).toContainText("Latency,14ms");

    // 5. Live DOCX preview
    await win.getByTestId("tree-entry-proposal.docx").click();
    await expect(win.getByTestId("docx-viewer")).toBeVisible();
    await expect(win.getByTestId("docx-viewer").locator("h1")).toHaveText("Project Proposal");
    await expect(win.getByTestId("docx-viewer")).toContainText("Clean declarative Word preview");
    await expect(win.getByTestId("docx-viewer").locator("table")).toContainText("Stage 6D");

    // 6. Markdown Source / Preview toggle
    await win.getByTestId("tree-entry-guide.md").click();
    await expect(win.getByTestId("source-viewer")).toBeVisible();
    await win.getByTestId("markdown-preview-btn").click();
    await expect(win.getByTestId("source-viewer")).toBeHidden();
    await expect(win.getByTestId("markdown-preview")).toBeVisible();
    await expect(win.getByTestId("markdown-preview").locator("h1")).toHaveText("Live Guide");
    await expect(win.getByTestId("markdown-preview").locator("strong")).toHaveText("bold text");
    await expect(win.getByTestId("markdown-preview").locator("code.md-inline-code")).toHaveText("inline_code");
    await expect(win.getByTestId("markdown-preview").locator("blockquote")).toContainText("Quoted callout");
    await expect(win.getByTestId("markdown-preview").locator("table")).toContainText("42");

    await win.getByTestId("markdown-source-btn").click();
    await expect(win.getByTestId("source-viewer")).toBeVisible();

    // 7. Unknown binary file safety guard (no CodeMirror binary dump)
    await win.getByTestId("tree-entry-blob.bin").click();
    await expect(win.getByTestId("binary-file-notice")).toBeVisible();
    await expect(win.getByTestId("source-viewer")).toBeHidden();
    await expect(win.getByTestId("source-readonly-badge")).toHaveText("Read-only (binary)");
  } finally {
    await app6d.close();
    fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("Stage 6E: Collapsible right preview pane on demand and multiple independent chats for the same project folder", async () => {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-e2e-6e-"));
  const userData6e = path.join(stageDir, "user-data");
  const fixtures6e = path.join(stageDir, "fixtures");
  fs.mkdirSync(userData6e, { recursive: true });
  copyDirRecursive(path.resolve(process.cwd(), "tests", "fixtures"), fixtures6e);

  const localServer = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><head><title>Local 6E</title></head><body><h1>Local 6E OK</h1></body></html>");
  });
  await new Promise<void>((resolve) => {
    localServer.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = localServer.address();
  const localPort = typeof addr === "object" && addr ? addr.port : 0;
  const localUrl = `http://127.0.0.1:${localPort}/`;

  const launchArgs = [path.resolve(process.cwd())];
  if (process.platform === "linux") {
    launchArgs.push("--no-sandbox", "--disable-gpu-sandbox");
  }

  const app6e = await electron.launch({
    args: launchArgs,
    env: {
      ...process.env,
      OMP_DESKTOP_FIXTURE_ROOT: fixtures6e,
      OMP_DESKTOP_USER_DATA: userData6e,
    },
  });

  const getVisibleIsolatedViewState = async () =>
    app6e.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) return { visibleCount: 0, width: 0 };
      const children = win.contentView.children as Array<{
        getVisible?: () => boolean;
        getBounds?: () => { width: number; height: number };
      }>;
      const visible = children.filter((c) => typeof c.getVisible === "function" && c.getVisible());
      return {
        visibleCount: visible.length,
        width: visible[0]?.getBounds?.().width ?? 0,
      };
    });

  try {
    const win = await app6e.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.getByTestId("active-chat-title")).toHaveText("Restored Workspace A Chat");

    // 1. Right pane is collapsed by default when 0 tabs are open and chat spans full width
    await expect(win.getByTestId("workspace-grid")).toHaveClass(/right-pane-collapsed/);
    await expect(win.getByTestId("preview-pane")).toBeHidden();
    await expect(win.getByTestId("toggle-preview-pane-btn")).toHaveText("Preview");
    await expect(win.getByTestId("toggle-preview-pane-btn")).toHaveAttribute("aria-pressed", "false");
    const widthsCollapsed = await win.evaluate(() => ({
      winW: window.innerWidth,
      chatW: document.querySelector(".chat-pane")?.getBoundingClientRect().width ?? 0,
    }));
    expect(widthsCollapsed.chatW).toBeGreaterThan(widthsCollapsed.winW * 0.7);

    // 2. Manual toggle via topbar button & right-pane collapse button
    await win.getByTestId("toggle-preview-pane-btn").click();
    await expect(win.getByTestId("preview-pane")).toBeVisible();
    await expect(win.getByTestId("preview-empty")).toBeVisible();
    await expect(win.getByTestId("toggle-preview-pane-btn")).toHaveText("Hide Panel");
    await expect(win.getByTestId("toggle-preview-pane-btn")).toHaveAttribute("aria-pressed", "true");

    await win.getByTestId("collapse-preview-pane-btn").click();
    await expect(win.getByTestId("preview-pane")).toBeHidden();
    await expect(win.getByTestId("toggle-preview-pane-btn")).toHaveText("Preview");

    // 3. Auto-open when clicking a file and auto-collapse when closing the last tab
    await win.getByTestId("chat-link-link-source").click();
    await expect(win.getByTestId("preview-pane")).toBeVisible();
    await expect(win.getByTestId("source-viewer")).toBeVisible();
    await expect(win.getByTestId("toggle-preview-pane-btn")).toHaveText("Hide Panel (1)");

    await win.locator('#tab-strip .tab-item.active button[aria-label^="Close"]').click();
    await expect(win.getByTestId("preview-tab-item")).toHaveCount(0);
    await expect(win.getByTestId("preview-pane")).toBeHidden();
    await expect(win.getByTestId("toggle-preview-pane-btn")).toHaveText("Preview");

    // 4. Auto-open on + Terminal and auto-collapse when closing the terminal tab
    await win.getByTestId("new-terminal-tab-btn").click();
    await expect(win.getByTestId("preview-pane")).toBeVisible();
    await expect(win.getByTestId("terminal-viewer")).toBeVisible();
    await expect(win.getByTestId("toggle-preview-pane-btn")).toHaveText("Hide Panel (1)");

    await win.locator('#tab-strip .tab-item.active button[aria-label^="Close"]').click();
    await expect(win.getByTestId("preview-pane")).toBeHidden();

    // 5. Auto-open on + Browser Tab (focuses URL input immediately) and toggle hides WebContentsView cleanly
    await win.getByTestId("new-browser-tab-btn").click();
    await expect(win.getByTestId("preview-pane")).toBeVisible();
    const urlInput = win.getByTestId("browser-url-input");
    await expect(urlInput).toBeVisible();
    await expect(urlInput).toBeFocused();
    await expect(urlInput).toHaveValue(/^https:\/\/www\.google\.com\/?/);

    await urlInput.fill(localUrl);
    await win.getByTestId("browser-go-btn").click();
    await expect(urlInput).toHaveValue(localUrl);
    await expect.poll(async () => (await getVisibleIsolatedViewState()).visibleCount).toBe(1);

    // Collapsing via toggle button hides both #preview-pane AND native WebContentsView
    await win.getByTestId("toggle-preview-pane-btn").click();
    await expect(win.getByTestId("preview-pane")).toBeHidden();
    await expect(win.getByTestId("toggle-preview-pane-btn")).toHaveText("Preview (1)");
    await expect.poll(async () => (await getVisibleIsolatedViewState()).visibleCount).toBe(0);

    // Opening & dismissing Quick Search while collapsed must NOT reopen the pane or leak WebContentsView
    await win.keyboard.press("Control+k");
    await expect(win.getByTestId("quick-search-modal")).toBeVisible();
    await win.keyboard.press("Escape");
    await expect(win.getByTestId("quick-search-modal")).toBeHidden();
    await expect(win.getByTestId("preview-pane")).toBeHidden();
    expect((await getVisibleIsolatedViewState()).visibleCount).toBe(0);

    // Re-opening via toggle button restores #preview-pane AND WebContentsView with non-zero bounds
    await win.getByTestId("toggle-preview-pane-btn").click();
    await expect(win.getByTestId("preview-pane")).toBeVisible();
    await expect(win.getByTestId("isolated-view-host")).toHaveAttribute("data-view-ready", "true");
    await expect.poll(async () => (await getVisibleIsolatedViewState()).visibleCount).toBe(1);
    expect((await getVisibleIsolatedViewState()).width).toBeGreaterThan(100);

    // 6. Multiple independent chats for the SAME project folder via both #new-project-chat-btn and per-project + Chat
    await win.getByTestId("composer-input").fill("Draft in workspace-a Chat 1");
    await expect(win.getByTestId("new-project-chat-btn")).toBeVisible();
    await expect(win.getByTestId("new-project-chat-btn")).toBeEnabled();
    await expect(win.getByTestId("new-project-chat-btn")).toHaveText("+ New Chat");

    // Create Chat 2 for workspace-a via #new-project-chat-btn
    await win.getByTestId("new-project-chat-btn").click();
    await expect(win.getByTestId("active-chat-title")).toHaveText("workspace-a Chat 2");
    await expect(win.getByTestId("active-chat-scope")).toHaveText("Workspace: workspace-a");
    await expect(win.getByTestId("composer-input")).toHaveValue("");
    await expect(win.getByTestId("preview-pane")).toBeHidden();
    await expect.poll(async () => (await getVisibleIsolatedViewState()).visibleCount).toBe(0);
    await win.getByTestId("composer-input").fill("Draft in workspace-a Chat 2");

    // Create Chat 3 for workspace-a via inline per-project + Chat button
    await win.getByTestId("workspace-new-chat-ws-fixture-a").click();
    await expect(win.getByTestId("active-chat-title")).toHaveText("workspace-a Chat 3");
    await expect(win.getByTestId("active-chat-scope")).toHaveText("Workspace: workspace-a");
    await expect(win.getByTestId("composer-input")).toHaveValue("");
    await expect(win.getByTestId("preview-pane")).toBeHidden();
    await win.getByTestId("composer-input").fill("Draft in workspace-a Chat 3");

    // Create two independent chats for workspace-b directly via its inline + Chat button
    await win.getByTestId("workspace-new-chat-ws-fixture-b").click();
    await expect(win.getByTestId("active-chat-title")).toHaveText("workspace-b Chat");
    await expect(win.getByTestId("active-chat-scope")).toHaveText("Workspace: workspace-b");
    await expect(win.getByTestId("explorer-heading")).toHaveText("Explorer · workspace-b");

    await win.getByTestId("workspace-new-chat-ws-fixture-b").click();
    await expect(win.getByTestId("active-chat-title")).toHaveText("workspace-b Chat 2");
    await expect(win.getByTestId("active-chat-scope")).toHaveText("Workspace: workspace-b");

    // Switching back to Chat 1 restores its independent draft AND auto-reopens its browser tab
    await win.getByTestId("chat-item-chat-restored-workspace-a-001").click();
    await expect(win.getByTestId("active-chat-title")).toHaveText("Restored Workspace A Chat");
    await expect(win.getByTestId("composer-input")).toHaveValue("Draft in workspace-a Chat 1");
    await expect(win.getByTestId("preview-pane")).toBeVisible();
    await expect.poll(async () => (await getVisibleIsolatedViewState()).visibleCount).toBe(1);

    // Verify Chat 2 and Chat 3 kept distinct chatIds, drafts, and persisted to desktop-state.json
    const chat2Item = win.locator('#chat-list .nav-item', { hasText: "workspace-a Chat 2" });
    await expect(chat2Item).toHaveCount(1);
    await chat2Item.click();
    await expect(win.getByTestId("composer-input")).toHaveValue("Draft in workspace-a Chat 2");
    await expect(win.getByTestId("preview-pane")).toBeHidden();

    const chat3Item = win.locator('#chat-list .nav-item', { hasText: "workspace-a Chat 3" });
    await expect(chat3Item).toHaveCount(1);
    await chat3Item.click();
    await expect(win.getByTestId("composer-input")).toHaveValue("Draft in workspace-a Chat 3");

    // 7. Unified Chat Tree: direct standalone chat at top level, project chats nested under collapsible folder branches
    await expect(
      win.locator('#chat-list > .chat-tree-direct-row [data-testid="chat-item-chat-standalone-default"]'),
    ).toHaveCount(1);
    const wsABranchChats = win.getByTestId("workspace-chats-ws-fixture-a");
    await expect(wsABranchChats).toBeVisible();
    await expect(wsABranchChats.getByTestId("chat-item-chat-restored-workspace-a-001")).toBeVisible();
    await expect(wsABranchChats.locator(".chat-tree-child-item")).toHaveCount(3);
    const wsBBranchChats = win.getByTestId("workspace-chats-ws-fixture-b");
    await expect(wsBBranchChats.locator(".chat-tree-child-item")).toHaveCount(2);

    // Collapsing & expanding folder branch toggles child chat visibility cleanly
    await win.getByTestId("workspace-toggle-ws-fixture-a").click();
    await expect(wsABranchChats).toBeHidden();
    await win.getByTestId("workspace-toggle-ws-fixture-a").click();
    await expect(wsABranchChats).toBeVisible();

    const persistedRaw = JSON.parse(
      fs.readFileSync(path.join(userData6e, "desktop-state.json"), "utf8"),
    ) as { chats: Array<{ chatId: string; title: string; owningBinding: { kind: string; workspaceId?: string } }> };
    const wsAChats = persistedRaw.chats.filter(
      (c) => c.owningBinding.kind === "project" && c.owningBinding.workspaceId === "ws-fixture-a",
    );
    const wsBChats = persistedRaw.chats.filter(
      (c) => c.owningBinding.kind === "project" && c.owningBinding.workspaceId === "ws-fixture-b",
    );
    expect(wsAChats.length).toBe(3);
    expect(new Set(wsAChats.map((c) => c.chatId)).size).toBe(3);
    expect(wsBChats.length).toBe(2);
    expect(new Set(wsBChats.map((c) => c.chatId)).size).toBe(2);
  } finally {
    await app6e.close();
    await new Promise<void>((resolve) => localServer.close(() => resolve()));
    fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("Stage 6F: Composer / slash-command, skill, and tool autocomplete popover", async () => {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-e2e-6f-"));
  const userData6f = path.join(stageDir, "user-data");
  const fixtures6f = path.join(stageDir, "fixtures");
  fs.mkdirSync(userData6f, { recursive: true });
  copyDirRecursive(path.resolve(process.cwd(), "tests", "fixtures"), fixtures6f);

  const mockOmpScript = path.join(stageDir, "mock-omp-6f.cjs");
  fs.writeFileSync(
    mockOmpScript,
    `
const readline = require("node:readline");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
send({
  type: "ready",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true,
});
const baseCommands = [
  { name: "clear", description: "Clear runtime context", kind: "command", source: "builtin" },
  { name: "help", description: "Show available commands", kind: "command", source: "builtin" },
  { name: "skill:brainstorm", description: "Explore requirements before coding", kind: "skill", source: "skill", argsHint: "<topic>" },
  { name: "skill:security-audit", description: "Run security audit checklist", kind: "skill", source: "skill" },
  { name: "workbench", description: "Toggle workbench extension controls", kind: "extension", source: "extension" },
  { name: "mcp__github__search", description: "Search GitHub repositories via MCP", kind: "mcp", source: "mcp" },
  { name: "read", description: "Inspect file contents", kind: "tool", source: "tool" },
];
let currentCommands = [...baseCommands];
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "negotiate_protocol") {
    send({ id: msg.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
  } else if (msg.type === "get_available_commands") {
    send({ id: msg.id, type: "response", command: "get_available_commands", success: true, data: { commands: currentCommands } });
  } else if (msg.type === "prompt") {
    send({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    send({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "ECHO_6F:" + msg.message }] },
    });
    currentCommands = [
      ...baseCommands,
      { name: "skill:live-added", description: "Announced live via available_commands_update", kind: "skill", source: "skill" },
    ];
    send({ type: "prompt_result", id: msg.id, agentInvoked: true, status: "completed", sessionSettled: true });
    setTimeout(() => {
      send({ type: "available_commands_update", commands: currentCommands });
    }, 60);
  }
});
rl.on("close", () => process.exit(0));
`,
    "utf8",
  );

  const launchArgs = [path.resolve(process.cwd())];
  if (process.platform === "linux") {
    launchArgs.push("--no-sandbox", "--disable-gpu-sandbox");
  }

  const app6f = await electron.launch({
    args: launchArgs,
    env: {
      ...process.env,
      OMP_DESKTOP_FIXTURE_ROOT: fixtures6f,
      OMP_DESKTOP_USER_DATA: userData6f,
      OMP_DESKTOP_OMP_PATH: process.execPath,
      OMP_DESKTOP_OMP_ARGS_PREFIX: JSON.stringify([mockOmpScript]),
    },
  });

  try {
    const win = await app6f.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.getByTestId("active-chat-title")).toHaveText("Restored Workspace A Chat");

    const composer = win.getByTestId("composer-input");
    const popover = win.getByTestId("slash-command-popover");

    // 1. Typing "/" opens the popover showing commands, skills, extensions, and MCP/tools with kind badges
    await composer.click();
    await composer.type("/");
    await expect(popover).toBeVisible();
    await expect(win.getByTestId("slash-item-clear")).toBeVisible({ timeout: 8_000 });
    await expect(win.getByTestId("slash-item-clear").locator(".slash-kind-badge")).toHaveText("CMD");
    await expect(win.getByTestId("slash-item-skill:brainstorm").locator(".slash-kind-badge")).toHaveText("SKILL");
    await expect(win.getByTestId("slash-item-workbench").locator(".slash-kind-badge")).toHaveText("EXT");
    await expect(win.getByTestId("slash-item-mcp__github__search").locator(".slash-kind-badge")).toHaveText("MCP");
    await expect(win.getByTestId("slash-item-read").locator(".slash-kind-badge")).toHaveText("TOOL");

    // Category filter chips: only non-empty categories are shown (Prompts has 0 items -> hidden)
    await expect(win.getByTestId("slash-filter-all")).toBeVisible();
    await expect(win.getByTestId("slash-filter-command")).toBeVisible();
    await expect(win.getByTestId("slash-filter-skill")).toBeVisible();
    await expect(win.getByTestId("slash-filter-tools-mcp")).toBeVisible();
    await expect(win.getByTestId("slash-filter-extension")).toBeVisible();
    await expect(win.getByTestId("slash-filter-prompt")).toHaveCount(0);

    // 2. Clicking category filter chips filters by kind cleanly while keeping focus in composer
    await win.getByTestId("slash-filter-skill").click();
    await expect(win.getByTestId("slash-item-skill:brainstorm")).toBeVisible();
    await expect(win.getByTestId("slash-item-skill:security-audit")).toBeVisible();
    await expect(win.getByTestId("slash-item-clear")).toHaveCount(0);
    await expect(win.getByTestId("slash-item-mcp__github__search")).toHaveCount(0);

    await win.getByTestId("slash-filter-tools-mcp").click();
    await expect(win.getByTestId("slash-item-mcp__github__search")).toBeVisible();
    await expect(win.getByTestId("slash-item-read")).toBeVisible();
    await expect(win.getByTestId("slash-item-skill:brainstorm")).toHaveCount(0);

    await win.getByTestId("slash-filter-all").click();
    await expect(win.getByTestId("slash-item-clear")).toBeVisible();
    await expect(composer).toBeFocused();

    // 3. Typing "/sk" filters to matching skill items; ArrowDown + Enter inserts without sending yet; 2nd Enter submits
    await win.keyboard.type("sk");
    await expect(composer).toHaveValue("/sk");
    await expect(win.getByTestId("slash-item-skill:brainstorm")).toBeVisible();
    await expect(win.getByTestId("slash-item-skill:security-audit")).toBeVisible();
    await expect(win.getByTestId("slash-item-clear")).toHaveCount(0);

    await win.keyboard.press("ArrowDown");
    await expect(win.getByTestId("slash-item-skill:security-audit")).toHaveClass(/selected/);
    await win.keyboard.press("Enter");

    await expect(popover).toBeHidden();
    await expect(composer).toHaveValue("/skill:security-audit ");
    await expect(win.getByTestId("chat-transcript")).not.toContainText("ECHO_6F:");

    // Second Enter submits cleanly and triggers live available_commands_update
    await win.keyboard.press("Enter");
    await expect(composer).toHaveValue("");
    await expect(win.getByTestId("chat-transcript")).toContainText("ECHO_6F:/skill:security-audit");

    // 4. Live available_commands_update adds /skill:live-added to autocomplete cache
    await composer.click();
    await composer.type("/live");
    await expect(popover).toBeVisible();
    await expect(win.getByTestId("slash-item-skill:live-added")).toBeVisible({ timeout: 5_000 });
    await expect(win.getByTestId("slash-item-skill:live-added").locator(".slash-kind-badge")).toHaveText("SKILL");

    // 5. Typing "/" then pressing Escape closes the popover without clearing "/"
    await composer.fill("");
    await composer.type("/");
    await expect(popover).toBeVisible();
    await win.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await expect(composer).toHaveValue("/");

    // 6. Mouse click inserts command with trailing space and typing a space closes popover
    await composer.fill("");
    await composer.type("/work");
    await expect(win.getByTestId("slash-item-workbench")).toBeVisible();
    await win.getByTestId("slash-item-workbench").click();
    await expect(popover).toBeHidden();
    await expect(composer).toHaveValue("/workbench ");
    await expect(composer).toBeFocused();

    await composer.fill("");
    await composer.type("/cl");
    await expect(popover).toBeVisible();
    await composer.type(" now");
    await expect(popover).toBeHidden();
  } finally {
    await app6f.close();
    fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("Stage 6G: Create & delete Direct Chats, delete folder child chats, and safely remove folders (leaving disk files untouched)", async () => {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-e2e-6g-"));
  const userData6g = path.join(stageDir, "user-data");
  const fixtures6g = path.join(stageDir, "fixtures");
  fs.mkdirSync(userData6g, { recursive: true });
  copyDirRecursive(path.resolve(process.cwd(), "tests", "fixtures"), fixtures6g);

  const wsBSentinel = path.join(fixtures6g, "workspace-b", "DO_NOT_DELETE_ME.txt");
  const wsASentinel = path.join(fixtures6g, "workspace-a", "KEEP_ME_ON_DISK.txt");
  fs.writeFileSync(wsBSentinel, "workspace-b-disk-intact", "utf8");
  fs.writeFileSync(wsASentinel, "workspace-a-disk-intact", "utf8");

  const launchArgs = [path.resolve(process.cwd())];
  if (process.platform === "linux") {
    launchArgs.push("--no-sandbox", "--disable-gpu-sandbox");
  }

  const launchApp = async (): Promise<ElectronApplication> =>
    electron.launch({
      args: launchArgs,
      env: {
        ...process.env,
        OMP_DESKTOP_FIXTURE_ROOT: fixtures6g,
        OMP_DESKTOP_USER_DATA: userData6g,
      },
    });

  let app6g: ElectronApplication | null = await launchApp();
  let app6gRestart: ElectronApplication | null = null;

  try {
    const win = await app6g.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.getByTestId("active-chat-title")).toHaveText("Restored Workspace A Chat");

    // 1. Create Direct Chats via + Direct button
    const directBtn = win.getByTestId("new-standalone-chat-btn");
    await expect(directBtn).toBeVisible();
    await expect(directBtn).toHaveText("+ Direct");

    await directBtn.click();
    await expect(win.getByTestId("active-chat-title")).toHaveText("Direct Chat 2");
    await expect(win.getByTestId("active-chat-scope")).toHaveText("Standalone (no project folder)");
    await expect(win.getByTestId("composer-input")).toBeFocused();
    await expect(win.getByTestId("composer-input")).toHaveValue("");
    await expect(win.locator("#chat-list > .chat-tree-direct-row")).toHaveCount(2);

    await win.getByTestId("composer-input").fill("Draft in Direct Chat 2");
    const direct2Row = win.locator("#chat-list > .chat-tree-direct-row", { hasText: "Direct Chat 2" });
    await expect(direct2Row).toHaveCount(1);
    const direct2Id = (await direct2Row.getAttribute("data-testid"))!.replace(/^chat-row-/, "");

    await directBtn.click();
    await expect(win.getByTestId("active-chat-title")).toHaveText("Direct Chat 3");
    await expect(win.locator("#chat-list > .chat-tree-direct-row")).toHaveCount(3);
    const direct3Row = win.locator("#chat-list > .chat-tree-direct-row", { hasText: "Direct Chat 3" });
    const direct3Id = (await direct3Row.getAttribute("data-testid"))!.replace(/^chat-row-/, "");

    // 2. Delete active Direct Chat 3, then delete background default standalone chat
    await win.getByTestId(`chat-delete-${direct3Id}`).click();
    await expect(win.getByTestId(`chat-item-${direct3Id}`)).toHaveCount(0);
    await expect(win.locator("#chat-list > .chat-tree-direct-row")).toHaveCount(2);

    await win.getByTestId(`chat-item-${direct2Id}`).click();
    await expect(win.getByTestId("active-chat-title")).toHaveText("Direct Chat 2");
    await expect(win.getByTestId("composer-input")).toHaveValue("Draft in Direct Chat 2");

    await win.getByTestId("chat-delete-chat-standalone-default").click();
    await expect(win.getByTestId("chat-item-chat-standalone-default")).toHaveCount(0);
    await expect(win.locator("#chat-list > .chat-tree-direct-row")).toHaveCount(1);
    await expect(win.getByTestId("active-chat-title")).toHaveText("Direct Chat 2");
    await expect(win.getByTestId("composer-input")).toHaveValue("Draft in Direct Chat 2");

    // 3. Create & delete a Project Child Chat (verifies open tab cleanup & sibling fallback)
    await win.getByTestId("workspace-new-chat-ws-fixture-a").click();
    await expect(win.getByTestId("active-chat-title")).toHaveText("workspace-a Chat 2");
    const wsAChildren = win.getByTestId("workspace-chats-ws-fixture-a");
    await expect(wsAChildren.locator(".chat-tree-child-item")).toHaveCount(2);
    const wsAChat2Row = wsAChildren.locator(".chat-tree-child-row", { hasText: "workspace-a Chat 2" });
    const wsAChat2Id = (await wsAChat2Row.getAttribute("data-testid"))!.replace(/^chat-row-/, "");

    await win.getByTestId("tree-entry-src/hello.ts").click();
    await expect(win.getByTestId("preview-pane")).toBeVisible();
    await expect(win.getByTestId("source-viewer")).toBeVisible();

    await win.getByTestId(`chat-delete-${wsAChat2Id}`).click();
    await expect(win.getByTestId(`chat-item-${wsAChat2Id}`)).toHaveCount(0);
    await expect(wsAChildren.locator(".chat-tree-child-item")).toHaveCount(1);
    await expect(win.getByTestId("active-chat-title")).toHaveText("Restored Workspace A Chat");
    await expect(win.getByTestId("preview-pane")).toBeHidden();

    // 4. Safely remove workspace-b via Clay confirmation modal (Cancel, Escape, airspace, Confirm + disk intact)
    await win.getByTestId("workspace-new-chat-ws-fixture-b").click();
    await expect(win.getByTestId("active-chat-title")).toHaveText("workspace-b Chat");
    const wsBChatRow = win.getByTestId("workspace-chats-ws-fixture-b").locator(".chat-tree-child-row");
    await expect(wsBChatRow).toHaveCount(1);
    const wsBChatId = (await wsBChatRow.first().getAttribute("data-testid"))!.replace(/^chat-row-/, "");

    const getVisibleViews = async (): Promise<number> =>
      app6g!.evaluate(({ BrowserWindow }) => {
        const mainWin = BrowserWindow.getAllWindows()[0];
        if (!mainWin) return 0;
        const children = mainWin.contentView.children as Array<{ getVisible?: () => boolean }>;
        return children.filter((c) => typeof c.getVisible === "function" && c.getVisible()).length;
      });

    await win.getByTestId("new-browser-tab-btn").click();
    await expect(win.getByTestId("preview-pane")).toBeVisible();
    const urlInput = win.getByTestId("browser-url-input");
    await urlInput.fill(`http://127.0.0.1:${probeServerPort}/`);
    await win.getByTestId("browser-go-btn").click();
    await expect.poll(getVisibleViews).toBe(1);

    const removeModal = win.getByTestId("remove-workspace-modal");
    await win.getByTestId("workspace-remove-ws-fixture-b").click();
    await expect(removeModal).toBeVisible();
    await expect.poll(getVisibleViews).toBe(0);
    await expect(removeModal).toContainText("workspace-b");
    await expect(win.getByTestId("remove-workspace-chat-count")).toContainText("1 linked chat");
    await expect(win.getByTestId("remove-workspace-safe-notice")).toContainText(
      "Files and folders on your disk will NOT be deleted.",
    );

    // Cancel leaves workspace-b intact and restores WebContentsView airspace
    await win.getByTestId("cancel-remove-workspace-btn").click();
    await expect(removeModal).toBeHidden();
    await expect(win.getByTestId("chat-tree-branch-ws-fixture-b")).toBeVisible();
    await expect.poll(getVisibleViews).toBe(1);

    // Escape closes modal without removing workspace-b
    await win.getByTestId("workspace-remove-ws-fixture-b").click();
    await expect(removeModal).toBeVisible();
    await expect.poll(getVisibleViews).toBe(0);
    await win.keyboard.press("Escape");
    await expect(removeModal).toBeHidden();
    await expect(win.getByTestId("chat-tree-branch-ws-fixture-b")).toBeVisible();
    await expect.poll(getVisibleViews).toBe(1);

    // Confirm removes folder + child chats from sidebar while leaving disk files untouched
    await win.getByTestId("workspace-remove-ws-fixture-b").click();
    await expect(removeModal).toBeVisible();
    await win.getByTestId("confirm-remove-workspace-btn").click();
    await expect(removeModal).toBeHidden();
    await expect(win.getByTestId("chat-tree-branch-ws-fixture-b")).toHaveCount(0);
    await expect(win.getByTestId(`chat-item-${wsBChatId}`)).toHaveCount(0);
    await expect(win.getByTestId("preview-pane")).toBeHidden();
    await expect.poll(getVisibleViews).toBe(0);

    // Verify disk files inside workspace-b are 100% untouched
    expect(fs.existsSync(path.join(fixtures6g, "workspace-b"))).toBe(true);
    expect(fs.readFileSync(wsBSentinel, "utf8")).toBe("workspace-b-disk-intact");

    // Verify desktop-state.json persisted exact removals
    const persisted = JSON.parse(
      fs.readFileSync(path.join(userData6g, "desktop-state.json"), "utf8"),
    ) as {
      workspaces: Array<{ workspaceId: string }>;
      chats: Array<{ chatId: string; title: string }>;
    };
    expect(persisted.workspaces.some((w) => w.workspaceId === "ws-fixture-b")).toBe(false);
    expect(persisted.workspaces.some((w) => w.workspaceId === "ws-fixture-a")).toBe(true);
    expect(persisted.chats.some((c) => c.chatId === wsBChatId)).toBe(false);
    expect(persisted.chats.some((c) => c.chatId === direct3Id)).toBe(false);
    expect(persisted.chats.some((c) => c.chatId === wsAChat2Id)).toBe(false);
    expect(persisted.chats.some((c) => c.chatId === direct2Id)).toBe(true);

    // 5. Relaunch against same userData -> removals persist; deleting last chat auto-provisions fallback
    await app6g.close();
    app6g = null;

    app6gRestart = await launchApp();
    const win2 = await app6gRestart.firstWindow();
    await win2.waitForLoadState("domcontentloaded");
    await expect(win2.getByTestId("chat-tree-branch-ws-fixture-b")).toHaveCount(0);
    await expect(win2.getByTestId("chat-item-chat-standalone-default")).toHaveCount(0);
    await expect(win2.getByTestId(`chat-item-${direct2Id}`)).toBeVisible();
    await expect(win2.getByTestId("chat-tree-branch-ws-fixture-a")).toBeVisible();

    // Remove remaining workspace-a, then delete the very last chat -> fresh fallback Standalone Chat
    await win2.getByTestId("workspace-remove-ws-fixture-a").click();
    await expect(win2.getByTestId("remove-workspace-modal")).toBeVisible();
    await win2.getByTestId("confirm-remove-workspace-btn").click();
    await expect(win2.getByTestId("remove-workspace-modal")).toBeHidden();
    await expect(win2.getByTestId("chat-tree-branch-ws-fixture-a")).toHaveCount(0);
    expect(fs.readFileSync(wsASentinel, "utf8")).toBe("workspace-a-disk-intact");

    await win2.getByTestId(`chat-delete-${direct2Id}`).click();
    await expect(win2.getByTestId(`chat-item-${direct2Id}`)).toHaveCount(0);
    await expect(win2.locator("#chat-list > .chat-tree-direct-row")).toHaveCount(1);
    await expect(win2.getByTestId("active-chat-title")).toHaveText("Standalone Chat");
    await expect(win2.getByTestId("active-chat-scope")).toHaveText("Standalone (no project folder)");
  } finally {
    if (app6g) await app6g.close();
    if (app6gRestart) await app6gRestart.close();
    fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
