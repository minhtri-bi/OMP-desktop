import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authorizeCanonicalReadPath,
  buildPreviewTabKey,
  canonicalizeExistingPath,
  isPathWithinRoot,
  resolveMessageFileLink,
  resolvePreviewSubresource,
  validatePathSyntax,
} from "../../src/main/path-resolver";
import type { ChatWorkspaceBinding } from "../../src/shared/contracts";

describe("path-resolver (Windows-first canonicalization & isolation)", () => {
  let tempDir: string;
  let wsA: string;
  let wsASibling: string;
  let wsB: string;
  let outsideDir: string;
  let bindingA: Extract<ChatWorkspaceBinding, { kind: "project" }>;
  let symlinkPathInA: string | null = null;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-path-test-"));
    wsA = path.join(tempDir, "workspace-a");
    wsASibling = path.join(tempDir, "workspace-a-sibling");
    wsB = path.join(tempDir, "workspace-b");
    outsideDir = path.join(tempDir, "outside-workspace");

    fs.mkdirSync(path.join(wsA, "docs"), { recursive: true });
    fs.mkdirSync(path.join(wsA, "src"), { recursive: true });
    fs.mkdirSync(path.join(wsA, "web"), { recursive: true });
    fs.mkdirSync(wsASibling, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(wsA, "docs", "sample.pdf"), "%PDF-1.4\n%%EOF\n");
    fs.writeFileSync(path.join(wsA, "docs", "chart.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(wsA, "docs", "icon.svg"), "<svg></svg>");
    fs.writeFileSync(path.join(wsA, "docs", "data.xlsx"), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    fs.writeFileSync(path.join(wsA, "docs", "metrics.csv"), "a,b\n1,2\n");
    fs.writeFileSync(path.join(wsA, "docs", "memo.docx"), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    fs.writeFileSync(path.join(wsA, "src", "hello.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(wsA, "web", "preview.html"), "<h1>hi</h1>\n");
    fs.writeFileSync(path.join(wsASibling, "file.txt"), "PREFIX_COLLISION_SENTINEL");
    fs.writeFileSync(path.join(wsB, "notes.md"), "# Workspace B\n");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "OUTSIDE_WORKSPACE_SENTINEL");

    // Create a symlink or Windows directory junction pointing outside workspace-a
    const fileLink = path.join(wsA, "escaped-file.txt");
    try {
      fs.symlinkSync(path.join(outsideDir, "secret.txt"), fileLink, "file");
      symlinkPathInA = "escaped-file.txt";
    } catch {
      const dirLink = path.join(wsA, "escaped-dir");
      fs.symlinkSync(outsideDir, dirLink, "junction");
      symlinkPathInA = "escaped-dir/secret.txt";
    }

    bindingA = {
      kind: "project",
      workspaceId: "ws-a",
      workspaceRoot: canonicalizeExistingPath(wsA),
      workspaceDisplayName: "workspace-a",
    };
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("rejects dangerous Windows path syntax before touching disk", () => {
    const dangerousInputs = [
      "",
      "   ",
      "src/hello.ts\0.txt",
      "\\\\127.0.0.1\\c$\\Windows\\win.ini",
      "//server/share/file.txt",
      "\\\\?\\C:\\Windows\\win.ini",
      "\\\\.\\PhysicalDrive0",
      "file://server/share/file.txt",
      "C:relative.txt",
      "\\drive-root-relative.txt",
      "src/hello.ts:hidden:$DATA",
      "CON",
      "docs/NUL.pdf",
      "src/COM1.txt",
      "LPT9 ",
      "ms-msdt:/id",
      "cmd:/c calc",
      "javascript:alert(1)",
    ];

    for (const rawTarget of dangerousInputs) {
      const syntax = validatePathSyntax(rawTarget);
      expect(syntax.ok, `Expected unsafe syntax rejection for ${JSON.stringify(rawTarget)}`).toBe(
        false,
      );
      const res = resolveMessageFileLink({
        chatId: "chat-1",
        messageId: "msg-1",
        isRestoredMessage: true,
        owningBinding: bindingA,
        rawTarget,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("UNSAFE_PATH_SYNTAX");
      }
    }
  });

  it("resolves PDF, source, HTML, and folders within owning workspace", () => {
    const pdf = resolveMessageFileLink({
      chatId: "chat-1",
      messageId: "msg-1",
      isRestoredMessage: true,
      owningBinding: bindingA,
      rawTarget: "docs/sample.pdf",
    });
    expect(pdf.ok).toBe(true);
    if (pdf.ok) {
      expect(pdf.descriptor.viewerKind).toBe("pdf");
      expect(pdf.descriptor.parentBrowsingAllowed).toBe(true);
      expect(pdf.descriptor.breadcrumbs.map((b) => b.label)).toEqual([
        "workspace-a",
        "docs",
        "sample.pdf",
      ]);
    }

    const html = resolveMessageFileLink({
      chatId: "chat-1",
      messageId: "msg-1",
      isRestoredMessage: true,
      owningBinding: bindingA,
      rawTarget: "web/preview.html",
    });
    expect(html.ok).toBe(true);
    if (html.ok) {
      expect(html.descriptor.viewerKind).toBe("html-isolated-browser");
    }

    const htmlAsSource = resolveMessageFileLink({
      chatId: "chat-1",
      messageId: "msg-1",
      isRestoredMessage: false,
      owningBinding: bindingA,
      rawTarget: "web/preview.html",
      preferSourceView: true,
    });
    expect(htmlAsSource.ok).toBe(true);
    if (htmlAsSource.ok) {
      expect(htmlAsSource.descriptor.viewerKind).toBe("source");
    }

    const folder = resolveMessageFileLink({
      chatId: "chat-1",
      messageId: "msg-1",
      isRestoredMessage: false,
      owningBinding: bindingA,
      rawTarget: "src",
    });
    expect(folder.ok).toBe(true);
    if (folder.ok) {
      expect(folder.descriptor.viewerKind).toBe("folder-explorer");
    }

    const richCases: Array<[string, string, boolean | undefined]> = [
      ["docs/chart.png", "image", undefined],
      ["docs/icon.svg", "image", undefined],
      ["docs/icon.svg", "source", true],
      ["docs/data.xlsx", "spreadsheet", undefined],
      ["docs/metrics.csv", "spreadsheet", undefined],
      ["docs/metrics.csv", "source", true],
      ["docs/memo.docx", "docx", undefined],
    ];
    for (const [rawTarget, expectedKind, preferSourceView] of richCases) {
      const res = resolveMessageFileLink({
        chatId: "chat-1",
        messageId: "msg-rich",
        isRestoredMessage: false,
        owningBinding: bindingA,
        rawTarget,
        preferSourceView,
      });
      expect(res.ok, `Expected ok for ${rawTarget}`).toBe(true);
      if (res.ok) {
        expect(res.descriptor.viewerKind).toBe(expectedKind);
      }
    }
  });

  it("produces identical case-insensitive tab keys across Windows path variants", () => {
    const winForward = buildPreviewTabKey(bindingA, "C:/Work/workspace-a/src/hello.ts");
    const winBackslash = buildPreviewTabKey(bindingA, "c:\\work\\WORKSPACE-A\\SRC\\HELLO.TS");
    const winExtended = buildPreviewTabKey(bindingA, "\\\\?\\C:\\Work\\workspace-a\\src\\hello.ts");
    expect(winForward).toBe(winBackslash);
    expect(winForward).toBe(winExtended);
  });

  it("distinguishes STALE_LINK (restored) from MISSING_FILE (live)", () => {
    const stale = resolveMessageFileLink({
      chatId: "chat-1",
      messageId: "msg-1",
      isRestoredMessage: true,
      owningBinding: bindingA,
      rawTarget: "docs/deleted.pdf",
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe("STALE_LINK");

    const missing = resolveMessageFileLink({
      chatId: "chat-1",
      messageId: "msg-2",
      isRestoredMessage: false,
      owningBinding: bindingA,
      rawTarget: "docs/deleted.pdf",
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("MISSING_FILE");
  });

  it("blocks traversal, prefix collisions, and symlink/junction escapes outside workspace", () => {
    for (const escapeTarget of [
      "../outside-workspace/secret.txt",
      "../workspace-a-sibling/file.txt",
      path.join(wsB, "notes.md"),
      ...(symlinkPathInA ? [symlinkPathInA] : []),
    ]) {
      const res = resolveMessageFileLink({
        chatId: "chat-1",
        messageId: "msg-1",
        isRestoredMessage: true,
        owningBinding: bindingA,
        rawTarget: escapeTarget,
      });
      expect(res.ok, `Expected OUT_OF_WORKSPACE for ${escapeTarget}`).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("OUT_OF_WORKSPACE");
      }
    }
  });

  it("enforces standalone chat explicit-attachment allowlist and disables parent browsing", () => {
    const attached = canonicalizeExistingPath(path.join(wsA, "src", "hello.ts"));
    const unattached = canonicalizeExistingPath(path.join(wsB, "notes.md"));
    const standaloneBinding: ChatWorkspaceBinding = {
      kind: "standalone",
      chatId: "standalone-1",
      attachedCanonicalPaths: [attached],
    };

    const allowed = resolveMessageFileLink({
      chatId: "standalone-1",
      messageId: "m1",
      isRestoredMessage: false,
      owningBinding: standaloneBinding,
      rawTarget: attached,
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.descriptor.parentBrowsingAllowed).toBe(false);
      expect(allowed.descriptor.breadcrumbs.every((b) => b.browsableRelativePath === null)).toBe(
        true,
      );
    }

    for (const blockedTarget of [unattached, "src/hello.ts", wsA]) {
      const res = resolveMessageFileLink({
        chatId: "standalone-1",
        messageId: "m1",
        isRestoredMessage: false,
        owningBinding: standaloneBinding,
        rawTarget: blockedTarget,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("UNATTACHED_STANDALONE_PATH");
      }
    }
  });

  it("blocks preview subresource traversal and standalone sibling access with 403", () => {
    const rootA = canonicalizeExistingPath(wsA);
    const okSub = resolvePreviewSubresource(rootA, "/web/preview.html");
    expect(okSub.ok).toBe(true);

    const traversal = resolvePreviewSubresource(rootA, "/../outside-workspace/secret.txt");
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.statusCode).toBe(403);

    if (symlinkPathInA) {
      const symSub = resolvePreviewSubresource(rootA, `/${symlinkPathInA}`);
      expect(symSub.ok).toBe(false);
      if (!symSub.ok) expect(symSub.statusCode).toBe(403);
    }

    const singleFile = canonicalizeExistingPath(path.join(wsA, "web", "preview.html"));
    const siblingBlocked = resolvePreviewSubresource(path.dirname(singleFile), "/other.js", singleFile);
    expect(siblingBlocked.ok).toBe(false);
    if (!siblingBlocked.ok) expect(siblingBlocked.statusCode).toBe(403);
  });

  it("enforces strict case-sensitive canonical containment so differing-case sibling directories cannot bypass isolation", () => {
    expect(isPathWithinRoot("/tmp/Workspace-A/secret.txt", "/tmp/workspace-a")).toBe(false);
    expect(isPathWithinRoot("C:\\Work\\App\\secret.txt", "C:\\Work\\app")).toBe(false);
    expect(isPathWithinRoot("c:\\work\\app\\file.txt", "C:\\work\\app")).toBe(true);

    if (process.platform !== "win32") {
      const upperSibling = path.join(tempDir, "Workspace-A");
      fs.mkdirSync(upperSibling, { recursive: true });
      fs.writeFileSync(path.join(upperSibling, "case-secret.txt"), "CASE_SECRET");
      const caseLink = path.join(wsA, "case-escape.txt");
      fs.symlinkSync(path.join(upperSibling, "case-secret.txt"), caseLink, "file");

      const linkRes = resolveMessageFileLink({
        chatId: "chat-1",
        messageId: "msg-case",
        isRestoredMessage: false,
        owningBinding: bindingA,
        rawTarget: "case-escape.txt",
      });
      expect(linkRes.ok).toBe(false);
      if (!linkRes.ok) expect(linkRes.code).toBe("OUT_OF_WORKSPACE");

      const subRes = resolvePreviewSubresource(canonicalizeExistingPath(wsA), "/case-escape.txt");
      expect(subRes.ok).toBe(false);
      if (!subRes.ok) expect(subRes.statusCode).toBe(403);
    }
  });

  it("rejects workspace symlinks targeting UNC shares via lstat/readlink without contacting the share", () => {
    const uncLinkName = "unc-share-link.txt";
    const uncLinkPath = path.join(wsA, uncLinkName);
    let created = false;
    try {
      fs.symlinkSync("\\\\192.0.2.1\\share\\secret.txt", uncLinkPath, "file");
      created = true;
    } catch {
      // Unprivileged Windows environments without SeCreateSymbolicLinkPrivilege cannot create file symlinks;
      // direct UNC syntax rejection is still covered above.
    }

    if (created) {
      const linkRes = resolveMessageFileLink({
        chatId: "chat-1",
        messageId: "msg-unc-sym",
        isRestoredMessage: false,
        owningBinding: bindingA,
        rawTarget: uncLinkName,
      });
      expect(linkRes.ok).toBe(false);
      if (!linkRes.ok) expect(linkRes.code).toBe("UNSAFE_PATH_SYNTAX");

      const subRes = resolvePreviewSubresource(canonicalizeExistingPath(wsA), `/${uncLinkName}`);
      expect(subRes.ok).toBe(false);
      if (!subRes.ok) expect(subRes.statusCode).toBe(403);
    }
  });

  it("allows reading files inside POSIX folders whose names contain colons without reparsing root as Windows link syntax", () => {
    if (process.platform === "win32") return;
    const colonDir = path.join(tempDir, "release:2026");
    fs.mkdirSync(colonDir, { recursive: true });
    const readmePath = path.join(colonDir, "README.md");
    fs.writeFileSync(readmePath, "# Release 2026\n", "utf8");

    const colonBinding: Extract<ChatWorkspaceBinding, { kind: "project" }> = {
      kind: "project",
      workspaceId: "ws-colon",
      workspaceRoot: canonicalizeExistingPath(colonDir),
      workspaceDisplayName: "release:2026",
    };

    const resolved = resolveMessageFileLink({
      chatId: "chat-colon",
      messageId: "m1",
      isRestoredMessage: false,
      owningBinding: colonBinding,
      rawTarget: "README.md",
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      const authorized = authorizeCanonicalReadPath(resolved.descriptor.canonicalPath, colonBinding);
      expect(authorized).toBe(canonicalizeExistingPath(readmePath));
    }

    // End-to-end POSIX symlink into a workspace subfolder with a colon -> encoded preview URL -> subresource served
    const subColonDir = path.join(wsA, "release:2026");
    fs.mkdirSync(subColonDir, { recursive: true });
    const htmlInColon = path.join(subColonDir, "index.html");
    fs.writeFileSync(htmlInColon, "<h1>Release 2026 Preview</h1>", "utf8");
    const symHtml = path.join(wsA, "colon-preview.html");
    fs.symlinkSync(path.join("release:2026", "index.html"), symHtml, "file");

    const symResolved = resolveMessageFileLink({
      chatId: "chat-1",
      messageId: "m-colon-sym",
      isRestoredMessage: false,
      owningBinding: bindingA,
      rawTarget: "colon-preview.html",
    });
    expect(symResolved.ok).toBe(true);
    if (symResolved.ok) {
      expect(symResolved.descriptor.viewerKind).toBe("html-isolated-browser");
      const relUrl =
        "/" +
        path
          .relative(canonicalizeExistingPath(wsA), symResolved.descriptor.canonicalPath)
          .split(path.sep)
          .map((seg) => encodeURIComponent(seg))
          .join("/");
      expect(relUrl).toBe("/release%3A2026/index.html");
      const served = resolvePreviewSubresource(canonicalizeExistingPath(wsA), relUrl);
      expect(served.ok).toBe(true);
      if (served.ok) {
        expect(served.canonicalPath).toBe(canonicalizeExistingPath(htmlInColon));
      }
    }
  });

  it("does not treat literal backslashes on POSIX as path separators and rejects root symlink swaps", () => {
    if (process.platform === "win32") return;
    expect(isPathWithinRoot("/tmp/workspace-a\\evil/secret.txt", "/tmp/workspace-a")).toBe(false);

    const backslashSibling = path.join(tempDir, "workspace-a\\evil");
    fs.mkdirSync(backslashSibling, { recursive: true });
    const siblingSecret = path.join(backslashSibling, "secret.txt");
    fs.writeFileSync(siblingSecret, "BACKSLASH_SIBLING_SECRET", "utf8");

    const symName = "backslash-escape.txt";
    fs.symlinkSync(siblingSecret, path.join(wsA, symName), "file");

    const subRes = resolvePreviewSubresource(canonicalizeExistingPath(wsA), `/${symName}`);
    expect(subRes.ok).toBe(false);
    if (!subRes.ok) expect(subRes.statusCode).toBe(403);

    // Swap a workspace root itself to a symlink pointing outside and confirm preview subresource rejects it
    const swappable = path.join(tempDir, "ws-swappable");
    fs.mkdirSync(swappable, { recursive: true });
    fs.writeFileSync(path.join(swappable, "index.html"), "<h1>ok</h1>", "utf8");
    const registeredRoot = canonicalizeExistingPath(swappable);

    fs.rmSync(swappable, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, swappable, "dir");

    const afterSwap = resolvePreviewSubresource(registeredRoot, "/secret.txt");
    expect(afterSwap.ok).toBe(false);
    if (!afterSwap.ok) expect(afterSwap.statusCode).toBe(403);
  });
});
