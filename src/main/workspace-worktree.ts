import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  CreateWorktreeRequest,
  CreateWorktreeResult,
  WorkspaceDescriptor,
} from "../shared/contracts";
import type { MainAppStore } from "./app-store";
import { canonicalizeExistingPath, normalizePathSlashes } from "./path-resolver";
import { safeWalkWithinCanonicalRoot } from "./path-safe-walk";

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/i;
const BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$/;
const RESERVED_DOS_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const GIT_TIMEOUT_MS = 15_000;

interface GitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function runGitWorktreeCmd(canonicalRoot: string, args: string[]): Promise<GitExecResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.quotepath=false", "-c", "core.fsmonitor=false", ...args],
      {
        cwd: canonicalRoot,
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CEILING_DIRECTORIES: path.dirname(canonicalRoot),
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
        },
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        resolve({
          ok: false,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" && stderr.trim() ? stderr.trim() : err.message,
        });
      },
    );
  });
}

export function validateWorktreeSlug(rawName: string): string | null {
  if (typeof rawName !== "string") return null;
  const trimmed = rawName.trim();
  if (!trimmed || !SLUG_RE.test(trimmed)) return null;
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) return null;
  const baseName = trimmed.replace(/[. ]+$/, "").split(".")[0] ?? "";
  if (RESERVED_DOS_NAME_RE.test(baseName)) return null;
  return trimmed;
}

export function validateBranchName(rawBranch: string): string | null {
  if (typeof rawBranch !== "string") return null;
  const trimmed = rawBranch.trim();
  if (
    !trimmed ||
    !BRANCH_RE.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock")
  ) {
    return null;
  }
  return trimmed;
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

export async function createWorkspaceWorktreeSession(deps: {
  store: MainAppStore;
  request: CreateWorktreeRequest;
  onWorkspaceAdded?: (ws: WorkspaceDescriptor) => void;
}): Promise<CreateWorktreeResult> {
  const { store, request, onWorkspaceAdded } = deps;
  if (!request || typeof request !== "object") {
    return { ok: false, code: "INVALID_NAME", message: "Invalid worktree creation request." };
  }

  const ws = findAuthorizedWorkspace(store, request.workspaceId);
  if (!ws) {
    return { ok: false, code: "OUT_OF_WORKSPACE", message: "Unknown or unauthorized workspace." };
  }

  const canonicalRoot = verifyWorkspaceCanonicalRoot(ws.workspaceRoot);
  if (!canonicalRoot) {
    return {
      ok: false,
      code: "OUT_OF_WORKSPACE",
      message: "Workspace directory is unavailable or invalid on disk.",
    };
  }

  const slug = validateWorktreeSlug(request.name);
  if (!slug) {
    return {
      ok: false,
      code: "INVALID_NAME",
      message:
        "Worktree name must be 1–48 characters (letters, digits, '.', '_', '-') and not a reserved Windows device name.",
    };
  }

  const branchInput = request.branchName?.trim() ? request.branchName : `work/${slug}`;
  const safeBranch = validateBranchName(branchInput);
  if (!safeBranch) {
    return {
      ok: false,
      code: "INVALID_NAME",
      message: "Branch name contains unsupported characters or Git ref syntax.",
    };
  }

  const top = await runGitWorktreeCmd(canonicalRoot, ["rev-parse", "--show-toplevel"]);
  const rawTop = top.ok ? top.stdout.trim() : "";
  let isExactRepo = false;
  if (rawTop) {
    try {
      isExactRepo =
        normalizePathSlashes(canonicalizeExistingPath(rawTop)) === normalizePathSlashes(canonicalRoot);
    } catch {
      isExactRepo = false;
    }
  }
  if (!isExactRepo) {
    return {
      ok: false,
      code: "NOT_GIT_REPO",
      message: `Workspace "${ws.displayName}" is not a Git repository root.`,
    };
  }

  const hasHead = (await runGitWorktreeCmd(canonicalRoot, ["rev-parse", "--verify", "HEAD"])).ok;
  if (!hasHead) {
    return {
      ok: false,
      code: "UNBORN_HEAD",
      message: "Cannot create a worktree before the repository has at least one commit (HEAD).",
    };
  }

  const worktreesDir = path.join(canonicalRoot, ".worktrees");
  let worktreesExists = false;
  try {
    fs.lstatSync(worktreesDir);
    worktreesExists = true;
  } catch {
    worktreesExists = false;
  }

  if (worktreesExists) {
    const walked = safeWalkWithinCanonicalRoot(canonicalRoot, worktreesDir);
    if (!walked.ok || !walked.stat.isDirectory()) {
      return {
        ok: false,
        code: "OUT_OF_WORKSPACE",
        message: "`.worktrees` is not a safe directory inside the workspace root.",
      };
    }
  } else {
    fs.mkdirSync(worktreesDir, { recursive: true });
  }

  const targetDir = path.join(worktreesDir, slug);
  try {
    fs.lstatSync(targetDir);
    return {
      ok: false,
      code: "ALREADY_EXISTS",
      message: `Worktree path ".worktrees/${slug}" already exists.`,
    };
  } catch {
    // Expected: target path does not exist yet
  }

  const addRes = await runGitWorktreeCmd(canonicalRoot, [
    "worktree",
    "add",
    "-b",
    safeBranch,
    targetDir,
    "HEAD",
  ]);
  if (!addRes.ok) {
    return {
      ok: false,
      code: "GIT_FAILED",
      message: addRes.stderr || "git worktree add failed.",
    };
  }

  const canonicalTarget = canonicalizeExistingPath(targetDir);
  const worktreeWs = store.addWorkspace(canonicalTarget, undefined, `${ws.displayName} [${slug}]`);
  onWorkspaceAdded?.(worktreeWs);
  const chat = store.getOrCreateProjectChat(worktreeWs, true);
  chat.title = `${ws.displayName} · ${slug}`;
  store.activeWorkspaceId = worktreeWs.workspaceId;
  store.activeChatId = chat.chatId;
  store.persistState();

  return {
    ok: true,
    workspace: worktreeWs,
    chat,
    branch: safeBranch,
    worktreePath: canonicalTarget,
  };
}
