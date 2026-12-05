import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  ChatWorkspaceBinding,
  WorkspaceDescriptor,
  WriteSourceFileErrorCode,
  WriteSourceFileRequest,
  WriteSourceFileResult,
} from "../shared/contracts";
import type { MainAppStore } from "./app-store";
import {
  authorizeCanonicalReadPath,
  canonicalizeExistingPath,
  normalizePathSlashes,
} from "./path-resolver";
import { safeWalkWithinCanonicalRoot } from "./path-safe-walk";

export const MAX_WRITABLE_SOURCE_BYTES = 2 * 1024 * 1024;

const RESERVED_DOS_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const MTIME_EPSILON_MS = 0.001;

export function computeContentHash(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function fail(
  code: WriteSourceFileErrorCode,
  message: string,
  extra?: { diskMtimeMs?: number; diskContentHash?: string },
): WriteSourceFileResult {
  return { ok: false, code, message, ...extra };
}

function findExactRegisteredProjectWorkspace(
  store: MainAppStore,
  workspaceId: string,
  requestedRoot: string,
): WorkspaceDescriptor | null {
  if (
    !workspaceId ||
    !requestedRoot ||
    /[\x00-\x1f]/.test(requestedRoot) ||
    requestedRoot.startsWith("\\\\") ||
    requestedRoot.startsWith("//")
  ) {
    return null;
  }

  // Strict in-memory case-sensitive allowlist check BEFORE any filesystem probe
  const requestedNorm = normalizePathSlashes(requestedRoot);
  const direct = store.workspaces.get(workspaceId);
  if (direct && normalizePathSlashes(direct.workspaceRoot) === requestedNorm) {
    return direct;
  }

  for (const chat of store.chats.values()) {
    if (
      chat.owningBinding.kind === "project" &&
      chat.owningBinding.workspaceId === workspaceId &&
      normalizePathSlashes(chat.owningBinding.workspaceRoot) === requestedNorm
    ) {
      return {
        workspaceId: chat.owningBinding.workspaceId,
        workspaceRoot: chat.owningBinding.workspaceRoot,
        displayName: chat.owningBinding.workspaceDisplayName,
      };
    }
  }

  return null;
}

function validateWriteTargetSyntax(candidatePath: string, registeredRoot: string): string | null {
  if (!candidatePath || /[\x00-\x1f]/.test(candidatePath)) {
    return "Target path is empty or contains control characters.";
  }
  if (candidatePath.startsWith("\\\\") || candidatePath.startsWith("//")) {
    return "UNC, extended, and device paths are blocked.";
  }

  const normRoot = normalizePathSlashes(registeredRoot);
  const normCandidate = normalizePathSlashes(candidatePath);
  const rootPrefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;

  // Inspect relative portion when inside root, or full candidate otherwise, for ADS & DOS reserved names
  let suffixToCheck = normCandidate;
  if (normCandidate.startsWith(rootPrefix)) {
    suffixToCheck = normCandidate.slice(rootPrefix.length);
  } else if (
    process.platform === "win32" &&
    normCandidate.toLowerCase().startsWith(rootPrefix.toLowerCase())
  ) {
    suffixToCheck = normCandidate.slice(rootPrefix.length);
  } else if (/^[a-zA-Z]:\//.test(normCandidate)) {
    suffixToCheck = normCandidate.slice(3);
  }

  if (suffixToCheck.includes(":")) {
    return "Alternate Data Stream syntax is blocked.";
  }

  const segments = suffixToCheck.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    const stripped = seg.replace(/[. ]+$/, "");
    const baseName = stripped.split(".")[0] ?? "";
    if (RESERVED_DOS_NAME_RE.test(baseName)) {
      return `Reserved Windows device name "${seg}" is blocked.`;
    }
  }

  return null;
}

function readDiskBytesForConflict(safePath: string): { stat: fs.Stats; hash: string } | "TOO_LARGE" {
  const stat = fs.statSync(safePath);
  if (stat.size > MAX_WRITABLE_SOURCE_BYTES) {
    return "TOO_LARGE";
  }
  const buf = fs.readFileSync(safePath);
  return { stat, hash: computeContentHash(buf) };
}

export function writeWorkspaceSourceFile(params: {
  store: MainAppStore;
  request: WriteSourceFileRequest;
  beforeRename?: (safePath: string) => void;
}): WriteSourceFileResult {
  const { store, request, beforeRename } = params;

  if (!request || typeof request.content !== "string" || typeof request.canonicalPath !== "string") {
    return fail("UNSAFE_PATH_SYNTAX", "Invalid write request payload.");
  }

  if (!request.owningBinding || request.owningBinding.kind !== "project") {
    return fail("STANDALONE_READ_ONLY", "Standalone attached files are read-only.");
  }

  const contentBuf = Buffer.from(request.content, "utf8");
  if (contentBuf.byteLength > MAX_WRITABLE_SOURCE_BYTES) {
    return fail(
      "FILE_TOO_LARGE",
      `File exceeds maximum writable size (${MAX_WRITABLE_SOURCE_BYTES} bytes).`,
    );
  }

  // Step 1: Pure in-memory exact match against MainAppStore before touching disk
  const registeredWs = findExactRegisteredProjectWorkspace(
    store,
    request.owningBinding.workspaceId,
    request.owningBinding.workspaceRoot,
  );
  if (!registeredWs) {
    return fail("OUT_OF_WORKSPACE", "Workspace is not registered or authorized for writing.");
  }

  // Step 2: Pre-filesystem syntax check for UNC, control chars, ADS, and reserved DOS names
  const syntaxError = validateWriteTargetSyntax(request.canonicalPath, registeredWs.workspaceRoot);
  if (syntaxError) {
    return fail("UNSAFE_PATH_SYNTAX", syntaxError);
  }

  // Step 3: Verify ONLY the store's trusted workspace root on disk
  let canonicalRoot: string;
  try {
    const rootLs = fs.lstatSync(registeredWs.workspaceRoot);
    if (rootLs.isSymbolicLink() || !rootLs.isDirectory()) {
      return fail("OUT_OF_WORKSPACE", "Owning workspace root is unavailable or was replaced with a symlink.");
    }
    canonicalRoot = canonicalizeExistingPath(registeredWs.workspaceRoot);
    if (normalizePathSlashes(canonicalRoot) !== normalizePathSlashes(registeredWs.workspaceRoot)) {
      return fail("OUT_OF_WORKSPACE", "Owning workspace root changed on disk.");
    }
  } catch {
    return fail("OUT_OF_WORKSPACE", "Owning workspace root could not be accessed.");
  }

  const trustedBinding: ChatWorkspaceBinding = {
    kind: "project",
    workspaceId: registeredWs.workspaceId,
    workspaceRoot: canonicalRoot,
    workspaceDisplayName: registeredWs.displayName,
  };

  // Step 4: Authorize target path via canonical safe walk
  let safePath: string;
  try {
    safePath = authorizeCanonicalReadPath(request.canonicalPath, trustedBinding);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("MISSING")) {
      return fail("MISSING_FILE", msg);
    }
    if (msg.includes("UNSAFE_PATH_SYNTAX") || msg.includes("UNC") || msg.includes("invalid file path")) {
      return fail("UNSAFE_PATH_SYNTAX", msg);
    }
    return fail("OUT_OF_WORKSPACE", msg);
  }

  // Reject symlink targets directly and verify parent directory containment
  try {
    const targetLs = fs.lstatSync(safePath);
    if (targetLs.isSymbolicLink() || !targetLs.isFile()) {
      return fail("OUT_OF_WORKSPACE", "Target must be a regular non-symlink file inside the workspace.");
    }
  } catch {
    return fail("MISSING_FILE", "Target file no longer exists on disk.");
  }

  const parentDir = path.dirname(safePath);
  const parentWalk = safeWalkWithinCanonicalRoot(canonicalRoot, parentDir);
  if (!parentWalk.ok || !parentWalk.stat.isDirectory()) {
    return fail("OUT_OF_WORKSPACE", "Target parent directory is outside canonical workspace root.");
  }

  // Step 5: Conflict detection against disk revision (mtimeMs + contentHash)
  let beforeStat: fs.Stats;
  try {
    const diskState = readDiskBytesForConflict(safePath);
    if (diskState === "TOO_LARGE") {
      if (!request.forceOverwrite) {
        return fail("CONFLICT", "File on disk grew beyond editable size limit since it was loaded.");
      }
      beforeStat = fs.statSync(safePath);
    } else {
      beforeStat = diskState.stat;
      if (!request.forceOverwrite) {
        const hashChanged =
          request.expectedContentHash !== undefined && diskState.hash !== request.expectedContentHash;
        const mtimeChanged =
          request.expectedMtimeMs !== undefined &&
          Math.abs(beforeStat.mtimeMs - request.expectedMtimeMs) > MTIME_EPSILON_MS;
        if (hashChanged || mtimeChanged) {
          return fail("CONFLICT", "File changed on disk since it was loaded.", {
            diskMtimeMs: beforeStat.mtimeMs,
            diskContentHash: diskState.hash,
          });
        }
      }
    }
  } catch (err) {
    return fail("WRITE_FAILED", `Could not inspect target file: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Step 6: Atomic write to sibling .tmp file (ignored by WorkspaceWatcherManager)
  const tmpName = `.omp-save-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(parentDir, tmpName);
  let tmpCreated = false;

  try {
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    tmpCreated = true;
    try {
      fs.writeFileSync(fd, contentBuf);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    beforeRename?.(safePath);

    // Re-verify immediately before rename to close TOCTOU symlink swaps or concurrent edits
    const recheckLs = fs.lstatSync(safePath);
    if (recheckLs.isSymbolicLink() || !recheckLs.isFile()) {
      return fail("OUT_OF_WORKSPACE", "Target was replaced with a symlink or non-file during save.");
    }
    const recheckWalk = safeWalkWithinCanonicalRoot(canonicalRoot, safePath);
    if (
      !recheckWalk.ok ||
      normalizePathSlashes(recheckWalk.canonicalPath) !== normalizePathSlashes(safePath)
    ) {
      return fail("OUT_OF_WORKSPACE", "Target escaped workspace containment during save.");
    }
    if (
      !request.forceOverwrite &&
      Math.abs(recheckWalk.stat.mtimeMs - beforeStat.mtimeMs) > MTIME_EPSILON_MS
    ) {
      return fail("CONFLICT", "File changed on disk during save.", {
        diskMtimeMs: recheckWalk.stat.mtimeMs,
      });
    }

    fs.renameSync(tmpPath, safePath);
    tmpCreated = false;

    const afterStat = fs.statSync(safePath);
    return {
      ok: true,
      canonicalPath: safePath,
      mtimeMs: afterStat.mtimeMs,
      contentHash: computeContentHash(contentBuf),
      lineCount: request.content.split(/\r?\n/).length,
    };
  } catch (err) {
    return fail(
      "WRITE_FAILED",
      `Could not save file atomically: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (tmpCreated) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // best-effort cleanup
      }
    }
  }
}
