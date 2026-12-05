import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  GitDiffHunk,
  GitDiffLine,
  GitFileStatusKind,
  WorkspaceDescriptor,
  WorkspaceGitChangedFile,
  WorkspaceGitDiff,
  WorkspaceGitStatus,
} from "../shared/contracts";
import type { MainAppStore } from "./app-store";
import { canonicalizeExistingPath, normalizePathSlashes } from "./path-resolver";
import { safeWalkWithinCanonicalRoot } from "./path-safe-walk";

export const MAX_GIT_STATUS_ENTRIES = 500;
export const MAX_GIT_DIFF_BYTES = 512 * 1024;
const GIT_EXEC_MAX_BUFFER = 4 * 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;
const RESERVED_DOS_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface GitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  truncatedBuffer: boolean;
}

function buildSafeGitEnv(canonicalRoot: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CEILING_DIRECTORIES: path.dirname(canonicalRoot),
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

function runGit(canonicalRoot: string, args: string[]): Promise<GitExecResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.quotepath=false", "-c", "core.fsmonitor=false", ...args],
      {
        cwd: canonicalRoot,
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_EXEC_MAX_BUFFER,
        encoding: "utf8",
        env: buildSafeGitEnv(canonicalRoot),
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, stdout: stdout ?? "", stderr: stderr ?? "", truncatedBuffer: false });
          return;
        }
        const errCode = (err as NodeJS.ErrnoException).code;
        resolve({
          ok: false,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : err.message,
          truncatedBuffer: errCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        });
      },
    );
  });
}

function findAuthorizedWorkspace(store: MainAppStore, workspaceId: string): WorkspaceDescriptor | null {
  if (!workspaceId || typeof workspaceId !== "string") return null;
  const registered = store.workspaces.get(workspaceId);
  if (registered) return registered;
  for (const chat of store.chats.values()) {
    if (chat.owningBinding.kind === "project" && chat.owningBinding.workspaceId === workspaceId) {
      return {
        workspaceId: chat.owningBinding.workspaceId,
        workspaceRoot: chat.owningBinding.workspaceRoot,
        displayName: chat.owningBinding.workspaceDisplayName,
      };
    }
  }
  return null;
}

function verifyWorkspaceCanonicalRoot(workspaceRoot: string): string | null {
  if (
    !workspaceRoot ||
    /[\x00-\x1f]/.test(workspaceRoot) ||
    workspaceRoot.startsWith("\\\\") ||
    workspaceRoot.startsWith("//")
  ) {
    return null;
  }
  try {
    const ls = fs.lstatSync(workspaceRoot);
    if (ls.isSymbolicLink() || !ls.isDirectory()) return null;
    const canonical = canonicalizeExistingPath(workspaceRoot);
    return normalizePathSlashes(canonical) === normalizePathSlashes(workspaceRoot) ? canonical : null;
  } catch {
    return null;
  }
}

export function validateGitRelativePath(rawPath: string): string | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (
    !trimmed ||
    /[\x00-\x1f]/.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//") ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.includes(":")
  ) {
    return null;
  }
  const segments = trimmed.replace(/\\/g, "/").split("/").filter(Boolean);
  if (segments.length === 0) return null;
  for (const seg of segments) {
    if (seg === "." || seg === "..") return null;
    const baseName = seg.replace(/[. ]+$/, "").split(".")[0] ?? "";
    if (RESERVED_DOS_NAME_RE.test(baseName)) return null;
  }
  return segments.join("/");
}

function classifyStatusCode(xy: string): GitFileStatusKind {
  if (xy === "??") return "untracked";
  const x = xy[0] ?? " ";
  const y = xy[1] ?? " ";
  if (x === "R" || y === "R" || x === "C" || y === "C") return "renamed";
  if (x === "D" || y === "D") return "deleted";
  if (x === "A" || y === "A") return "added";
  return "modified";
}

export function parsePorcelainStatusZ(output: string): {
  entries: WorkspaceGitChangedFile[];
  truncated: boolean;
} {
  if (!output) return { entries: [], truncated: false };
  const tokens = output.split("\0");
  const entries: WorkspaceGitChangedFile[] = [];
  let truncated = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4 || token[2] !== " ") continue;
    const xy = token.slice(0, 2);
    const rawRel = token.slice(3);
    const x = xy[0] ?? " ";
    const y = xy[1] ?? " ";
    let previousPath: string | undefined;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const rawPrev = tokens[i + 1];
      i += 1;
      if (rawPrev) previousPath = validateGitRelativePath(rawPrev) ?? undefined;
    }
    const safeRel = validateGitRelativePath(rawRel);
    if (!safeRel) continue;
    if (entries.length >= MAX_GIT_STATUS_ENTRIES) {
      truncated = true;
      break;
    }
    entries.push({
      relativePath: safeRel,
      previousPath,
      status: classifyStatusCode(xy),
      statusCode: xy.trim() || "M",
      staged: x !== " " && x !== "?",
      unstaged: y !== " " && y !== "?",
    });
  }

  entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { entries, truncated };
}

export function parseUnifiedDiff(rawDiff: string): {
  hunks: GitDiffHunk[];
  additions: number;
  deletions: number;
  isBinary: boolean;
} {
  if (!rawDiff) return { hunks: [], additions: 0, deletions: 0, isBinary: false };
  const rawLines = rawDiff.replace(/\r\n/g, "\n").split("\n");
  const hunks: GitDiffHunk[] = [];
  let currentHunk: GitDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let additions = 0;
  let deletions = 0;
  let isBinary = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    if (i === rawLines.length - 1 && line === "") break;
    if (!currentHunk && (/^Binary files .* differ$/.test(line) || line === "GIT binary patch")) {
      isBinary = true;
      continue;
    }
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1]!, 10);
      newLine = Number.parseInt(hunkMatch[3]!, 10);
      currentHunk = {
        header: line,
        oldStart: oldLine,
        oldLines: hunkMatch[2] ? Number.parseInt(hunkMatch[2], 10) : 1,
        newStart: newLine,
        newLines: hunkMatch[4] ? Number.parseInt(hunkMatch[4], 10) : 1,
        lines: [],
      };
      hunks.push(currentHunk);
      continue;
    }
    if (!currentHunk) continue;
    if (line.startsWith("+")) {
      additions += 1;
      currentHunk.lines.push({ kind: "add", oldLine: null, newLine, text: line.slice(1) });
      newLine += 1;
    } else if (line.startsWith("-")) {
      deletions += 1;
      currentHunk.lines.push({ kind: "del", oldLine, newLine: null, text: line.slice(1) });
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      currentHunk.lines.push({ kind: "context", oldLine, newLine, text: line.slice(1) });
      oldLine += 1;
      newLine += 1;
    } else if (line.startsWith("\\")) {
      currentHunk.lines.push({ kind: "meta", oldLine: null, newLine: null, text: line });
    }
  }

  return { hunks, additions, deletions, isBinary };
}

async function isExactWorkspaceGitRoot(canonicalRoot: string): Promise<boolean> {
  const top = await runGit(canonicalRoot, ["rev-parse", "--show-toplevel"]);
  const rawTop = top.ok ? top.stdout.trim() : "";
  if (!rawTop) return false;
  try {
    return normalizePathSlashes(canonicalizeExistingPath(rawTop)) === normalizePathSlashes(canonicalRoot);
  } catch {
    return false;
  }
}

function capDiffText(raw: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(raw, "utf8") <= MAX_GIT_DIFF_BYTES) {
    return { text: raw, truncated: false };
  }
  let sliced = Buffer.from(raw, "utf8").subarray(0, MAX_GIT_DIFF_BYTES).toString("utf8");
  const lastNl = sliced.lastIndexOf("\n");
  if (lastNl > 0) sliced = sliced.slice(0, lastNl + 1);
  return { text: sliced, truncated: true };
}

function diffError(ws: WorkspaceDescriptor, relativePath: string, error: string): WorkspaceGitDiff {
  return {
    workspaceId: ws.workspaceId,
    workspaceDisplayName: ws.displayName,
    relativePath,
    status: "clean",
    isBinary: false,
    truncated: false,
    additions: 0,
    deletions: 0,
    hunks: [],
    error,
  };
}

function buildUntrackedFileDiff(
  ws: WorkspaceDescriptor,
  relativePath: string,
  safeFilePath: string,
): WorkspaceGitDiff {
  const stat = fs.statSync(safeFilePath);
  const truncated = stat.size > MAX_GIT_DIFF_BYTES;
  const len = Math.min(stat.size, MAX_GIT_DIFF_BYTES);
  const fd = fs.openSync(safeFilePath, "r");
  let buf: Buffer;
  try {
    buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
  } finally {
    fs.closeSync(fd);
  }

  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) {
      return {
        workspaceId: ws.workspaceId,
        workspaceDisplayName: ws.displayName,
        relativePath,
        status: "untracked",
        isBinary: true,
        truncated,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
    }
  }

  const rawLines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const lines: GitDiffLine[] = rawLines.map((text, idx) => ({
    kind: "add",
    oldLine: null,
    newLine: idx + 1,
    text,
  }));

  return {
    workspaceId: ws.workspaceId,
    workspaceDisplayName: ws.displayName,
    relativePath,
    status: "untracked",
    isBinary: false,
    truncated,
    additions: lines.length,
    deletions: 0,
    hunks:
      lines.length > 0
        ? [
            {
              header: `@@ -0,0 +1,${lines.length} @@ (untracked file)`,
              oldStart: 0,
              oldLines: 0,
              newStart: 1,
              newLines: lines.length,
              lines,
            },
          ]
        : [],
  };
}

export async function getWorkspaceGitStatus(
  store: MainAppStore,
  workspaceId: string,
): Promise<WorkspaceGitStatus | null> {
  const ws = findAuthorizedWorkspace(store, workspaceId);
  if (!ws) return null;
  const canonicalRoot = verifyWorkspaceCanonicalRoot(ws.workspaceRoot);
  if (!canonicalRoot) return null;

  if (!(await isExactWorkspaceGitRoot(canonicalRoot))) {
    return {
      workspaceId: ws.workspaceId,
      workspaceDisplayName: ws.displayName,
      isGitRepo: false,
      branch: null,
      entries: [],
      truncated: false,
    };
  }

  const sym = await runGit(canonicalRoot, ["symbolic-ref", "--short", "HEAD"]);
  let branch = sym.ok && sym.stdout.trim() ? sym.stdout.trim() : null;
  if (!branch) {
    const rev = await runGit(canonicalRoot, ["rev-parse", "--short", "HEAD"]);
    branch = rev.ok && rev.stdout.trim() ? rev.stdout.trim() : "unborn";
  }

  const statusRes = await runGit(canonicalRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  const parsed = statusRes.ok
    ? parsePorcelainStatusZ(statusRes.stdout)
    : { entries: [], truncated: false };

  return {
    workspaceId: ws.workspaceId,
    workspaceDisplayName: ws.displayName,
    isGitRepo: true,
    branch,
    entries: parsed.entries,
    truncated: parsed.truncated,
  };
}

export async function getWorkspaceGitDiff(
  store: MainAppStore,
  workspaceId: string,
  relativePath: string,
): Promise<WorkspaceGitDiff | null> {
  const ws = findAuthorizedWorkspace(store, workspaceId);
  if (!ws) return null;
  const canonicalRoot = verifyWorkspaceCanonicalRoot(ws.workspaceRoot);
  if (!canonicalRoot) return null;

  const safeRel = validateGitRelativePath(relativePath);
  if (!safeRel) {
    return diffError(
      ws,
      String(relativePath ?? ""),
      "UNSAFE_PATH_SYNTAX: Diff path must be a safe workspace-relative file path.",
    );
  }
  if (!(await isExactWorkspaceGitRoot(canonicalRoot))) {
    return diffError(ws, safeRel, "Workspace is not a Git repository.");
  }

  const platformRel = process.platform === "win32" ? safeRel.replace(/\//g, path.sep) : safeRel;
  const candidateAbs = path.resolve(canonicalRoot, platformRel);
  let verifiedDiskFile: string | null = null;
  let existsOnDisk = false;
  try {
    fs.lstatSync(candidateAbs);
    existsOnDisk = true;
  } catch {
    existsOnDisk = false;
  }

  if (existsOnDisk) {
    const walked = safeWalkWithinCanonicalRoot(canonicalRoot, candidateAbs);
    if (!walked.ok || walked.stat.isDirectory()) {
      return diffError(
        ws,
        safeRel,
        "OUT_OF_WORKSPACE: Diff target escapes workspace containment or is a directory.",
      );
    }
    verifiedDiskFile = walked.canonicalPath;
  }

  const fileStatusRes = await runGit(canonicalRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--",
    safeRel,
  ]);
  const parsedStatus = fileStatusRes.ok
    ? parsePorcelainStatusZ(fileStatusRes.stdout).entries.find((e) => e.relativePath === safeRel)
    : undefined;

  if (parsedStatus?.status === "untracked" && verifiedDiskFile) {
    return buildUntrackedFileDiff(ws, safeRel, verifiedDiskFile);
  }

  const hasHead = (await runGit(canonicalRoot, ["rev-parse", "--verify", "HEAD"])).ok;
  const diffArgs = hasHead
    ? ["diff", "--no-color", "--no-ext-diff", "--unified=3", "HEAD", "--", safeRel]
    : ["diff", "--cached", "--no-color", "--no-ext-diff", "--unified=3", "--", safeRel];
  const diffRes = await runGit(canonicalRoot, diffArgs);
  const capped = capDiffText(diffRes.stdout);
  const parsed = parseUnifiedDiff(capped.text);

  return {
    workspaceId: ws.workspaceId,
    workspaceDisplayName: ws.displayName,
    relativePath: safeRel,
    status: parsedStatus?.status ?? (parsed.hunks.length > 0 ? "modified" : "clean"),
    isBinary: parsed.isBinary,
    truncated: capped.truncated || diffRes.truncatedBuffer,
    additions: parsed.additions,
    deletions: parsed.deletions,
    hunks: parsed.hunks,
  };
}
