import fs from "node:fs";
import path from "node:path";
import type {
  BreadcrumbSegment,
  ChatWorkspaceBinding,
  MessageFileLinkRequest,
  PathResolutionErrorCode,
  PathResolutionResult,
  PreviewViewerKind,
  ResolvedPreviewDescriptor,
} from "../shared/contracts";
import { safeWalkWithinCanonicalRoot } from "./path-safe-walk";
import {
  canonicalizeExistingPath,
  deriveWorkspaceDisplayName,
  isAbsolutePathCrossPlatform,
  isPathWithinRoot,
  normalizeForComparison,
  normalizePathSlashes,
  stripWin32ExtendedPrefix,
  validatePathSyntax,
  validatePreviewRelativePath,
} from "./path-syntax";

export {
  canonicalizeExistingPath,
  deriveWorkspaceDisplayName,
  isAbsolutePathCrossPlatform,
  isPathWithinRoot,
  normalizeForComparison,
  normalizePathSlashes,
  stripWin32ExtendedPrefix,
  validatePathSyntax,
};

function fail(
  code: PathResolutionErrorCode,
  message: string,
  displayTarget: string,
): PathResolutionResult {
  return { ok: false, code, message, displayTarget };
}

const IMAGE_PREVIEW_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".svg",
]);

const SPREADSHEET_PREVIEW_EXTS = new Set([".xlsx", ".csv", ".tsv"]);

function classifyViewer(
  canonicalPath: string,
  isDirectory: boolean,
  preferSourceView?: boolean,
): PreviewViewerKind {
  if (isDirectory) {
    return "folder-explorer";
  }
  const ext = path.extname(canonicalPath).toLowerCase();
  if (ext === ".pdf") {
    return "pdf";
  }
  if ((ext === ".html" || ext === ".htm") && !preferSourceView) {
    return "html-isolated-browser";
  }
  if (IMAGE_PREVIEW_EXTS.has(ext)) {
    if (ext === ".svg" && preferSourceView) {
      return "source";
    }
    return "image";
  }
  if (SPREADSHEET_PREVIEW_EXTS.has(ext)) {
    if ((ext === ".csv" || ext === ".tsv") && preferSourceView) {
      return "source";
    }
    return "spreadsheet";
  }
  if (ext === ".docx") {
    return "docx";
  }
  return "source";
}

function buildProjectBreadcrumbs(
  workspaceDisplayName: string,
  relativePosixPath: string,
  isDirectory: boolean,
): BreadcrumbSegment[] {
  const segments: BreadcrumbSegment[] = [
    { label: workspaceDisplayName, browsableRelativePath: "" },
  ];
  if (!relativePosixPath || relativePosixPath === ".") {
    return segments;
  }
  const parts = relativePosixPath.split("/").filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const rel = parts.slice(0, i + 1).join("/");
    const isLast = i === parts.length - 1;
    segments.push({
      label: part,
      browsableRelativePath: !isLast || isDirectory ? rel : null,
    });
  }
  return segments;
}

export function buildPreviewTabKey(
  owningBinding: ChatWorkspaceBinding,
  canonicalPath: string,
  preferSourceView?: boolean,
): string {
  const normKey = normalizeForComparison(canonicalPath, true);
  const baseKey =
    owningBinding.kind === "project"
      ? `file:${owningBinding.workspaceId}:${normKey}`
      : `standalone-file:${owningBinding.chatId}:${normKey}`;
  return preferSourceView ? `source:${baseKey}` : baseKey;
}

/**
 * Authorizes an already-resolved filesystem path (e.g. from readSourceFile / readPdfBytes)
 * without reparsing trusted root path segments (like POSIX folders containing colons) as raw link syntax.
 */
export function authorizeCanonicalReadPath(
  candidatePath: string,
  owningBinding: ChatWorkspaceBinding,
): string {
  if (!candidatePath || /[\x00-\x1f]/.test(candidatePath)) {
    throw new Error("Access denied: invalid file path.");
  }
  if (candidatePath.startsWith("\\\\") || candidatePath.startsWith("//")) {
    throw new Error("Access denied: UNC or device path is blocked.");
  }

  if (owningBinding.kind === "standalone") {
    const allowlist = new Set(
      owningBinding.attachedCanonicalPaths.map((p) =>
        normalizeForComparison(p, process.platform === "win32"),
      ),
    );
    const normalizedCandidate = normalizeForComparison(
      path.resolve(candidatePath),
      process.platform === "win32",
    );
    if (!allowlist.has(normalizedCandidate)) {
      throw new Error("Access denied: file is outside standalone chat attachments.");
    }
    const ls = fs.lstatSync(candidatePath);
    if (ls.isSymbolicLink()) {
      const target = stripWin32ExtendedPrefix(fs.readlinkSync(candidatePath));
      if (target.startsWith("\\\\") || target.startsWith("//")) {
        throw new Error("Access denied: unsafe symlink target.");
      }
    }
    const real = canonicalizeExistingPath(candidatePath);
    const exactAllowlist = new Set(
      owningBinding.attachedCanonicalPaths.map((p) => normalizePathSlashes(p)),
    );
    if (!exactAllowlist.has(normalizePathSlashes(real))) {
      throw new Error("Access denied: attached file resolved outside allowlist.");
    }
    if (fs.statSync(real).isDirectory()) {
      throw new Error("Access denied: target is a directory.");
    }
    return real;
  }

  if (
    owningBinding.workspaceRoot.startsWith("\\\\") ||
    owningBinding.workspaceRoot.startsWith("//")
  ) {
    throw new Error("Access denied: unsafe workspace root.");
  }
  const rootLs = fs.lstatSync(owningBinding.workspaceRoot);
  if (rootLs.isSymbolicLink() || !rootLs.isDirectory()) {
    throw new Error("Access denied: workspace root is unavailable or was replaced with a symlink.");
  }
  const canonicalRoot = canonicalizeExistingPath(owningBinding.workspaceRoot);
  const walked = safeWalkWithinCanonicalRoot(canonicalRoot, candidatePath);
  if (!walked.ok) {
    throw new Error(`Access denied (${walked.code}): ${walked.reason}`);
  }
  if (walked.stat.isDirectory()) {
    throw new Error("Access denied: target is a directory.");
  }
  return walked.canonicalPath;
}

export function resolveMessageFileLink(request: MessageFileLinkRequest): PathResolutionResult {
  const displayTarget = request.rawTarget.trim() || "(empty path)";
  const syntax = validatePathSyntax(request.rawTarget);
  if (!syntax.ok) {
    return fail("UNSAFE_PATH_SYNTAX", syntax.reason, displayTarget);
  }

  const cleaned = syntax.cleanedTarget;

  if (request.owningBinding.kind === "standalone") {
    if (!isAbsolutePathCrossPlatform(cleaned)) {
      return fail(
        "UNATTACHED_STANDALONE_PATH",
        "Standalone chats can only open explicitly attached files, not relative or arbitrary paths.",
        displayTarget,
      );
    }

    const allowlist = new Set(
      request.owningBinding.attachedCanonicalPaths.map((p) =>
        normalizeForComparison(p, process.platform === "win32"),
      ),
    );
    const normalizedCandidate = normalizeForComparison(
      path.resolve(cleaned),
      process.platform === "win32",
    );
    if (!allowlist.has(normalizedCandidate)) {
      return fail(
        "UNATTACHED_STANDALONE_PATH",
        "This file is not attached to the active standalone chat.",
        displayTarget,
      );
    }

    // Check lstat first so a swapped symlink to a UNC share is rejected without contacting SMB
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(cleaned);
    } catch {
      return fail(
        request.isRestoredMessage ? "STALE_LINK" : "MISSING_FILE",
        request.isRestoredMessage
          ? "Attached file from restored chat is no longer available."
          : "Attached file could not be found.",
        displayTarget,
      );
    }

    if (lstat.isSymbolicLink()) {
      let linkTarget: string;
      try {
        linkTarget = stripWin32ExtendedPrefix(fs.readlinkSync(cleaned));
      } catch {
        return fail("UNATTACHED_STANDALONE_PATH", "Attached symlink could not be read.", displayTarget);
      }
      if (linkTarget.startsWith("\\\\") || linkTarget.startsWith("//") || /[\x00-\x1f]/.test(linkTarget)) {
        return fail("UNSAFE_PATH_SYNTAX", "Blocked unsafe symlink target.", displayTarget);
      }
    }

    let canonicalTarget: string;
    let stat: fs.Stats;
    try {
      canonicalTarget = canonicalizeExistingPath(cleaned);
      stat = fs.statSync(canonicalTarget);
    } catch {
      return fail(
        request.isRestoredMessage ? "STALE_LINK" : "MISSING_FILE",
        "Attached file could not be accessed.",
        displayTarget,
      );
    }

    const exactAllowlist = new Set(
      request.owningBinding.attachedCanonicalPaths.map((p) => normalizePathSlashes(p)),
    );
    if (!exactAllowlist.has(normalizePathSlashes(canonicalTarget))) {
      return fail(
        "UNATTACHED_STANDALONE_PATH",
        "Attached path now resolves outside the explicit standalone attachment allowlist.",
        displayTarget,
      );
    }
    if (stat.isDirectory()) {
      return fail(
        "UNATTACHED_STANDALONE_PATH",
        "Standalone chats cannot browse folders; open the folder as a project instead.",
        displayTarget,
      );
    }

    const baseName = path.basename(canonicalTarget);
    const viewerKind = classifyViewer(canonicalTarget, false, request.preferSourceView);
    const descriptor: ResolvedPreviewDescriptor = {
      tabKey: buildPreviewTabKey(request.owningBinding, canonicalTarget, request.preferSourceView),
      viewerKind,
      canonicalPath: canonicalTarget,
      displayPath: baseName,
      breadcrumbs: [
        { label: "Attached", browsableRelativePath: null },
        { label: baseName, browsableRelativePath: null },
      ],
      parentBrowsingAllowed: false,
      anchor: request.anchor,
    };
    return { ok: true, descriptor };
  }

  // Project workspace binding
  const { workspaceRoot, workspaceDisplayName } = request.owningBinding;
  if (workspaceRoot.startsWith("\\\\") || workspaceRoot.startsWith("//")) {
    return fail("UNSAFE_PATH_SYNTAX", "UNC or device workspace root is blocked.", displayTarget);
  }
  let rootLs: fs.Stats;
  try {
    rootLs = fs.lstatSync(workspaceRoot);
  } catch {
    return fail(
      "WORKSPACE_UNAVAILABLE",
      `Owning workspace "${workspaceDisplayName}" is no longer available on disk.`,
      displayTarget,
    );
  }
  if (rootLs.isSymbolicLink() || !rootLs.isDirectory()) {
    return fail(
      "OUT_OF_WORKSPACE",
      `Owning workspace "${workspaceDisplayName}" was replaced with a symlink or non-directory.`,
      displayTarget,
    );
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = canonicalizeExistingPath(workspaceRoot);
  } catch {
    return fail(
      "WORKSPACE_UNAVAILABLE",
      `Owning workspace "${workspaceDisplayName}" could not be canonicalized.`,
      displayTarget,
    );
  }

  const platformRelative =
    process.platform === "win32" ? cleaned.replace(/\\/g, path.sep) : cleaned;
  const candidatePath = isAbsolutePathCrossPlatform(cleaned)
    ? cleaned
    : path.resolve(canonicalRoot, platformRelative);

  const walked = safeWalkWithinCanonicalRoot(canonicalRoot, candidatePath);
  if (!walked.ok) {
    if (walked.code === "MISSING") {
      return fail(
        request.isRestoredMessage ? "STALE_LINK" : "MISSING_FILE",
        request.isRestoredMessage
          ? `Stale link: "${displayTarget}" no longer exists in "${workspaceDisplayName}".`
          : `File not found: "${displayTarget}" does not exist in "${workspaceDisplayName}".`,
        displayTarget,
      );
    }
    return fail(walked.code, walked.reason, displayTarget);
  }

  const relativePosix = path.relative(canonicalRoot, walked.canonicalPath).replace(/\\/g, "/");
  const isDirectory = walked.stat.isDirectory();
  const viewerKind = classifyViewer(walked.canonicalPath, isDirectory, request.preferSourceView);

  const descriptor: ResolvedPreviewDescriptor = {
    tabKey: buildPreviewTabKey(request.owningBinding, walked.canonicalPath, request.preferSourceView),
    viewerKind,
    canonicalPath: walked.canonicalPath,
    displayPath: relativePosix || workspaceDisplayName,
    breadcrumbs: buildProjectBreadcrumbs(workspaceDisplayName, relativePosix, isDirectory),
    parentBrowsingAllowed: true,
    anchor: request.anchor,
  };

  return { ok: true, descriptor };
}

export function resolvePreviewSubresource(
  canonicalScopeRoot: string,
  relativeUrlPath: string,
  singleFileOnlyCanonicalPath?: string,
): { ok: true; canonicalPath: string } | { ok: false; statusCode: 403 | 404; reason: string } {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(relativeUrlPath);
  } catch {
    return { ok: false, statusCode: 403, reason: "Invalid URL encoding." };
  }

  const trimmed = decodedPath.replace(/^\/+/, "");
  const syntax = validatePreviewRelativePath(trimmed);
  if (!syntax.ok) {
    return { ok: false, statusCode: 403, reason: syntax.reason };
  }

  if (singleFileOnlyCanonicalPath) {
    const allowedName = path.basename(singleFileOnlyCanonicalPath);
    if (
      normalizeForComparison(trimmed, process.platform === "win32") !==
      normalizeForComparison(allowedName, process.platform === "win32")
    ) {
      return {
        ok: false,
        statusCode: 403,
        reason: "Standalone preview cannot access sibling files.",
      };
    }

    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(singleFileOnlyCanonicalPath);
    } catch {
      return { ok: false, statusCode: 404, reason: "Attached preview file missing." };
    }
    if (lstat.isSymbolicLink()) {
      try {
        const target = stripWin32ExtendedPrefix(fs.readlinkSync(singleFileOnlyCanonicalPath));
        if (target.startsWith("\\\\") || target.startsWith("//") || /[\x00-\x1f]/.test(target)) {
          return { ok: false, statusCode: 403, reason: "Unsafe standalone symlink target." };
        }
      } catch {
        return { ok: false, statusCode: 403, reason: "Standalone preview symlink unreadable." };
      }
    }

    const real = canonicalizeExistingPath(singleFileOnlyCanonicalPath);
    if (normalizePathSlashes(real) !== normalizePathSlashes(singleFileOnlyCanonicalPath)) {
      return { ok: false, statusCode: 403, reason: "Standalone preview realpath mismatch." };
    }
    return { ok: true, canonicalPath: real };
  }

  const candidate = path.resolve(canonicalScopeRoot, syntax.cleanedTarget);
  const walked = safeWalkWithinCanonicalRoot(canonicalScopeRoot, candidate);
  if (!walked.ok) {
    return {
      ok: false,
      statusCode: walked.code === "MISSING" ? 404 : 403,
      reason: walked.reason,
    };
  }
  return { ok: true, canonicalPath: walked.canonicalPath };
}
