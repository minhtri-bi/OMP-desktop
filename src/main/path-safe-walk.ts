import fs from "node:fs";
import path from "node:path";
import {
  canonicalizeExistingPath,
  isAbsolutePathCrossPlatform,
  isPathWithinRoot,
  normalizePathSlashes,
  stripWin32ExtendedPrefix,
  validatePathSyntax,
} from "./path-syntax";

const MAX_SYMLINK_DEPTH = 32;

export type SafeWalkResult =
  | { ok: true; canonicalPath: string; stat: fs.Stats }
  | { ok: false; code: "UNSAFE_PATH_SYNTAX" | "OUT_OF_WORKSPACE" | "MISSING"; reason: string };

/**
 * Verifies that a differently-cased Windows prefix actually identifies the exact same
 * directory as `canonicalRoot` (preventing case-sensitive NTFS sibling rebasing).
 */
function verifyWindowsPrefixMatchesRoot(candidatePrefix: string, canonicalRoot: string): boolean {
  const normRoot = normalizePathSlashes(canonicalRoot);
  const normPrefix = normalizePathSlashes(candidatePrefix);
  if (normPrefix === normRoot) {
    return true;
  }
  if (process.platform !== "win32") {
    return false;
  }
  // Walk each segment of candidatePrefix from the drive root using lstatSync so we
  // never follow an unverified symlink/junction anywhere along a differently-cased prefix.
  try {
    const driveMatch = /^([a-zA-Z]:)\/(.*)$/.exec(normPrefix);
    if (!driveMatch) {
      return false;
    }
    let cur = `${driveMatch[1]}\\`;
    const parts = driveMatch[2] ? driveMatch[2].split("/").filter(Boolean) : [];
    for (const part of parts) {
      cur = path.join(cur, part);
      const ls = fs.lstatSync(cur);
      if (ls.isSymbolicLink()) {
        return false;
      }
    }
    const realPrefix = canonicalizeExistingPath(candidatePrefix);
    return normalizePathSlashes(realPrefix) === normRoot;
  } catch {
    return false;
  }
}

/**
 * Walks path segments starting from `canonicalRoot` using `lstatSync` and `readlinkSync`
 * before ever calling `realpathSync` or `statSync`. This guarantees symlinks/junctions
 * pointing to UNC shares (`\\server\share`) or outside directories are rejected locally
 * without Windows ever attempting SMB/NTLM network authentication.
 */
export function safeWalkWithinCanonicalRoot(
  canonicalRoot: string,
  candidatePath: string,
  depth = 0,
): SafeWalkResult {
  if (depth > MAX_SYMLINK_DEPTH) {
    return { ok: false, code: "OUT_OF_WORKSPACE", reason: "Exceeded maximum symlink depth." };
  }

  // Re-verify that the registered root itself has not been replaced with a symlink to another directory
  let currentRootCanonical: string;
  try {
    const rootLstat = fs.lstatSync(canonicalRoot);
    if (rootLstat.isSymbolicLink()) {
      return {
        ok: false,
        code: "OUT_OF_WORKSPACE",
        reason: "Owning workspace root was replaced with a symlink.",
      };
    }
    currentRootCanonical = canonicalizeExistingPath(canonicalRoot);
  } catch {
    return { ok: false, code: "OUT_OF_WORKSPACE", reason: "Owning workspace root is unavailable." };
  }
  if (normalizePathSlashes(currentRootCanonical) !== normalizePathSlashes(canonicalRoot)) {
    return {
      ok: false,
      code: "OUT_OF_WORKSPACE",
      reason: "Owning workspace root changed on disk (possible symlink swap).",
    };
  }

  // Pre-check candidate containment (allow case-insensitive prefix only on Windows after verifying identity)
  if (!isPathWithinRoot(candidatePath, canonicalRoot, process.platform === "win32")) {
    return { ok: false, code: "OUT_OF_WORKSPACE", reason: "Path escapes owning workspace root." };
  }

  const normRoot = normalizePathSlashes(canonicalRoot);
  const normCandidate = normalizePathSlashes(candidatePath);
  const rootPrefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;

  let relativePart = "";
  if (normCandidate === normRoot) {
    relativePart = "";
  } else if (normCandidate.startsWith(rootPrefix)) {
    relativePart = normCandidate.slice(rootPrefix.length);
  } else if (process.platform === "win32") {
    const lowerRoot = normRoot.toLowerCase();
    const lowerCandidate = normCandidate.toLowerCase();
    const lowerPrefix = rootPrefix.toLowerCase();
    if (lowerCandidate === lowerRoot) {
      if (!verifyWindowsPrefixMatchesRoot(normCandidate, canonicalRoot)) {
        return {
          ok: false,
          code: "OUT_OF_WORKSPACE",
          reason: "Case-differing Windows path identifies a different directory.",
        };
      }
      relativePart = "";
    } else if (lowerCandidate.startsWith(lowerPrefix)) {
      const candidatePrefix = normCandidate.slice(0, normRoot.length);
      if (!verifyWindowsPrefixMatchesRoot(candidatePrefix, canonicalRoot)) {
        return {
          ok: false,
          code: "OUT_OF_WORKSPACE",
          reason: "Case-differing Windows path identifies a different directory.",
        };
      }
      relativePart = normCandidate.slice(rootPrefix.length);
    } else {
      return { ok: false, code: "OUT_OF_WORKSPACE", reason: "Path escapes owning workspace root." };
    }
  } else {
    return { ok: false, code: "OUT_OF_WORKSPACE", reason: "Path escapes owning workspace root." };
  }

  const segments = relativePart.split("/").filter(Boolean);
  let current = canonicalRoot;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const next = path.join(current, seg);

    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(next);
    } catch {
      return { ok: false, code: "MISSING", reason: "Target does not exist." };
    }

    if (lstat.isSymbolicLink()) {
      let rawLinkTarget: string;
      try {
        rawLinkTarget = fs.readlinkSync(next);
      } catch {
        return { ok: false, code: "OUT_OF_WORKSPACE", reason: "Unreadable symlink target." };
      }

      const strippedLink = stripWin32ExtendedPrefix(rawLinkTarget);
      // Validate dangerous symlink targets (UNC, device, NUL); note POSIX absolute symlinks may live in colon dirs,
      // so check UNC/device/control/ADS carefully without breaking legitimate POSIX workspace directories with colons.
      if (/[\x00-\x1f]/.test(strippedLink) || strippedLink.startsWith("\\\\") || strippedLink.startsWith("//")) {
        return {
          ok: false,
          code: "UNSAFE_PATH_SYNTAX",
          reason: "Blocked unsafe symlink target (UNC, extended, device, or control characters).",
        };
      }
      if (process.platform === "win32") {
        const linkSyntax = validatePathSyntax(strippedLink);
        if (!linkSyntax.ok) {
          return {
            ok: false,
            code: "UNSAFE_PATH_SYNTAX",
            reason: `Blocked unsafe symlink target: ${linkSyntax.reason}`,
          };
        }
      }

      const resolvedLinkTarget = isAbsolutePathCrossPlatform(strippedLink)
        ? strippedLink
        : path.resolve(current, process.platform === "win32" ? strippedLink.replace(/\\/g, path.sep) : strippedLink);

      const remaining = segments.slice(i + 1);
      const combinedTarget =
        remaining.length > 0 ? path.resolve(resolvedLinkTarget, ...remaining) : resolvedLinkTarget;

      // Reject escapes BEFORE walking or touching the outside destination
      if (!isPathWithinRoot(combinedTarget, canonicalRoot, process.platform === "win32")) {
        return {
          ok: false,
          code: "OUT_OF_WORKSPACE",
          reason: "Symlink or junction target escapes owning workspace root.",
        };
      }

      return safeWalkWithinCanonicalRoot(canonicalRoot, combinedTarget, depth + 1);
    }

    current = next;
  }

  let canonicalTarget: string;
  let finalStat: fs.Stats;
  try {
    canonicalTarget = canonicalizeExistingPath(current);
    finalStat = fs.statSync(canonicalTarget);
  } catch {
    return { ok: false, code: "MISSING", reason: "Target could not be canonicalized." };
  }

  // Strict case-sensitive containment on canonical realpaths prevents case-folding bypasses
  if (!isPathWithinRoot(canonicalTarget, canonicalRoot, false)) {
    return {
      ok: false,
      code: "OUT_OF_WORKSPACE",
      reason: "Canonical target escapes owning workspace root.",
    };
  }

  return { ok: true, canonicalPath: canonicalTarget, stat: finalStat };
}
