import fs from "node:fs";
import path from "node:path";

const RESERVED_DOS_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:/;
const DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![\\/])/;

export function stripWin32ExtendedPrefix(input: string): string {
  if (input.startsWith("\\\\?\\UNC\\")) {
    return "\\\\" + input.slice("\\\\?\\UNC\\".length);
  }
  if (input.startsWith("\\\\?\\")) {
    return input.slice("\\\\?\\".length);
  }
  return input;
}

function isWindowsStylePath(input: string): boolean {
  return process.platform === "win32" || /^[a-zA-Z]:[\\/]/.test(input) || /^[a-zA-Z]:$/.test(input);
}

export function normalizePathSlashes(input: string): string {
  const cleaned = stripWin32ExtendedPrefix(input);
  // Security: on POSIX, backslash is a legal filename character, NOT a path separator.
  // Only convert backslashes on Windows or explicit Windows drive paths.
  const normalizedSep = isWindowsStylePath(cleaned) ? cleaned.replace(/\\/g, "/") : cleaned;
  const trimmed = normalizedSep.replace(/\/+$/, "");
  if (trimmed === "") {
    return "/";
  }
  if (/^[a-zA-Z]:$/.test(trimmed)) {
    return `${trimmed.toUpperCase()}/`;
  }
  // Normalize Windows drive letter casing (e.g., c:/ -> C:/) without folding directory names
  if (/^[a-zA-Z]:\//.test(trimmed)) {
    return `${trimmed[0]!.toUpperCase()}${trimmed.slice(1)}`;
  }
  return trimmed;
}

export function normalizeForComparison(
  input: string,
  caseInsensitive = process.platform === "win32",
): string {
  const normalized = normalizePathSlashes(input);
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

/**
 * Derives a guaranteed non-empty workspace display name.
 * Falls back to the canonical normalized root (e.g. "D:/" or "/") when `path.basename` is empty for drive/filesystem roots.
 */
export function deriveWorkspaceDisplayName(rootPath: string): string {
  const trimmed = stripWin32ExtendedPrefix(rootPath).trim();
  if (!trimmed) {
    return "/";
  }
  if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
    return normalizePathSlashes(trimmed);
  }
  const base = /^[a-zA-Z]:[\\/]/.test(trimmed)
    ? path.win32.basename(trimmed)
    : path.basename(trimmed);
  if (base && base !== "/" && base !== "\\") {
    return base;
  }
  return normalizePathSlashes(trimmed);
}

/**
 * Verifies containment using exact case on canonicalized paths by default so
 * case-sensitive filesystems (Linux, or NTFS per-directory case-sensitive dirs)
 * cannot be bypassed by case-folding. Pass `caseInsensitive: true` only for
 * pre-canonicalization syntactic matching on Windows.
 */
export function isPathWithinRoot(
  canonicalTarget: string,
  canonicalRoot: string,
  caseInsensitive = false,
): boolean {
  const normRoot = normalizeForComparison(canonicalRoot, caseInsensitive);
  const normTarget = normalizeForComparison(canonicalTarget, caseInsensitive);
  if (normTarget === normRoot) {
    return true;
  }
  const prefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  return normTarget.startsWith(prefix);
}

export function canonicalizeExistingPath(targetPath: string): string {
  return stripWin32ExtendedPrefix(fs.realpathSync.native(targetPath));
}

export function isAbsolutePathCrossPlatform(p: string): boolean {
  return path.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p);
}

function unwrapFileUriIfPresent(raw: string): { ok: true; value: string } | { ok: false; reason: string } {
  if (!/^file:/i.test(raw)) {
    return { ok: true, value: raw };
  }
  if (!/^file:\/\//i.test(raw)) {
    return { ok: false, reason: "Malformed file URI." };
  }
  const withoutScheme = raw.slice("file://".length);
  const firstSlash = withoutScheme.indexOf("/");
  if (firstSlash === -1) {
    return { ok: false, reason: "File URI is missing a path." };
  }
  const host = withoutScheme.slice(0, firstSlash);
  if (host !== "" && host.toLowerCase() !== "localhost") {
    return { ok: false, reason: "UNC or remote host in file URI is forbidden." };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutScheme.slice(firstSlash));
  } catch {
    return { ok: false, reason: "File URI contains invalid percent-encoding." };
  }
  // Convert /C:/path -> C:/path on Windows-style file:/// URIs
  if (/^\/[a-zA-Z]:[\\/]/.test(decoded)) {
    decoded = decoded.slice(1);
  }
  return { ok: true, value: decoded };
}

export function validatePathSyntax(
  rawTarget: string,
): { ok: true; cleanedTarget: string } | { ok: false; reason: string } {
  const trimmed = rawTarget.trim();
  if (!trimmed) {
    return { ok: false, reason: "Path is empty." };
  }
  if (/[\x00-\x1f]/.test(trimmed)) {
    return { ok: false, reason: "Path contains control or NUL characters." };
  }

  const unwrapped = unwrapFileUriIfPresent(trimmed);
  if (!unwrapped.ok) {
    return unwrapped;
  }
  const candidate = unwrapped.value;

  if (/[\x00-\x1f]/.test(candidate)) {
    return { ok: false, reason: "Decoded path contains control or NUL characters." };
  }

  // Reject Win32 extended/device prefixes and UNC paths before touching filesystem
  if (candidate.startsWith("\\\\") || candidate.startsWith("//")) {
    return { ok: false, reason: "UNC, extended, and device paths are blocked." };
  }

  // Reject any URI scheme (file: already unwrapped; single-letter drive C: has length 1 before colon)
  if (URI_SCHEME_RE.test(candidate)) {
    return { ok: false, reason: "URI scheme is not permitted for local file resolution." };
  }

  // Reject drive-relative paths such as C:foo.txt or \foo.txt
  if (DRIVE_RELATIVE_RE.test(candidate) || candidate.startsWith("\\")) {
    return { ok: false, reason: "Drive-relative paths are blocked." };
  }

  // Reject NTFS Alternate Data Streams (any colon other than index 1 Windows drive letter)
  for (let i = 0; i < candidate.length; i += 1) {
    if (candidate[i] === ":") {
      if (!(i === 1 && /^[a-zA-Z]$/.test(candidate[0] ?? ""))) {
        return { ok: false, reason: "Alternate Data Stream syntax is blocked." };
      }
    }
  }

  // Reject Windows reserved DOS device names in any path component
  const segments = candidate.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    // Skip drive specifier segment like "C:"
    if (/^[a-zA-Z]:$/.test(seg)) {
      continue;
    }
    const stripped = seg.replace(/[. ]+$/, "");
    const baseName = stripped.split(".")[0] ?? "";
    if (RESERVED_DOS_NAME_RE.test(baseName)) {
      return { ok: false, reason: `Reserved Windows device name "${seg}" is blocked.` };
    }
  }

  return { ok: true, cleanedTarget: candidate };
}

export function validatePreviewRelativePath(
  trimmed: string,
): { ok: true; cleanedTarget: string } | { ok: false; reason: string } {
  if (!trimmed) {
    return { ok: false, reason: "Preview path is empty." };
  }
  if (/[\x00-\x1f]/.test(trimmed)) {
    return { ok: false, reason: "Preview path contains control or NUL characters." };
  }
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    return { ok: false, reason: "UNC, extended, and device paths are blocked." };
  }

  if (process.platform === "win32") {
    if (trimmed.startsWith("\\") || trimmed.includes(":")) {
      return {
        ok: false,
        reason: "Drive letters, drive-relative paths, and ADS syntax are blocked in preview URLs.",
      };
    }
    const segments = trimmed.split(/[\\/]+/).filter(Boolean);
    for (const seg of segments) {
      if (seg === "..") {
        return { ok: false, reason: "Parent traversal is blocked in preview URLs." };
      }
      const stripped = seg.replace(/[. ]+$/, "");
      const baseName = stripped.split(".")[0] ?? "";
      if (RESERVED_DOS_NAME_RE.test(baseName)) {
        return { ok: false, reason: `Reserved Windows device name "${seg}" is blocked.` };
      }
    }
    return { ok: true, cleanedTarget: trimmed.replace(/\\/g, path.sep) };
  }

  // On POSIX, colons and other legal filename characters are allowed inside workspace-relative
  // preview URLs (such as symlink targets into a `release:2026` subfolder), while parent traversal
  // segments ("..") and literal backslash separator coercion remain blocked.
  const segments = trimmed.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === "..") {
      return { ok: false, reason: "Parent traversal is blocked in preview URLs." };
    }
  }
  return { ok: true, cleanedTarget: trimmed };
}
