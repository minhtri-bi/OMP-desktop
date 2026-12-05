import fs from "node:fs";
import path from "node:path";
import type { WorkspaceSearchEntry, WorkspaceSearchResult } from "../shared/contracts";
import { safeWalkWithinCanonicalRoot } from "./path-safe-walk";
import { canonicalizeExistingPath } from "./path-syntax";

export const DEFAULT_IGNORED_SEARCH_DIRS = new Set([
  ".git",
  "node_modules",
  ".worktrees",
  "dist",
  "out",
  ".next",
  ".turbo",
  "target",
  "__pycache__",
]);

const MAX_WALKED_ENTRIES = 10_000;
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;

export function scoreWorkspaceSearchMatch(
  relativePath: string,
  name: string,
  normalizedQuery: string,
): number | null {
  if (!normalizedQuery) {
    return 0;
  }

  const nameLower = name.toLowerCase();
  const relLower = relativePath.toLowerCase();

  if (nameLower === normalizedQuery) {
    return 1000 - relativePath.length * 0.01;
  }
  if (nameLower.startsWith(normalizedQuery)) {
    return 800 - relativePath.length * 0.01;
  }
  if (nameLower.includes(normalizedQuery)) {
    return 600 - relativePath.length * 0.01;
  }
  if (relLower.includes(normalizedQuery)) {
    return 450 - relativePath.length * 0.01;
  }

  // Ordered subsequence fuzzy match across relativePath
  let qIdx = 0;
  let score = 100;
  let prevMatchIdx = -2;

  for (let i = 0; i < relLower.length && qIdx < normalizedQuery.length; i += 1) {
    if (relLower[i] === normalizedQuery[qIdx]) {
      if (i === 0 || relLower[i - 1] === "/" || relLower[i - 1] === "-" || relLower[i - 1] === "_" || relLower[i - 1] === ".") {
        score += 12;
      }
      if (i === prevMatchIdx + 1) {
        score += 8;
      }
      prevMatchIdx = i;
      qIdx += 1;
    }
  }

  if (qIdx < normalizedQuery.length) {
    return null;
  }

  return score - relativePath.length * 0.05;
}

function validateAndCanonicalizeRoot(workspaceRoot: string): string | null {
  if (!workspaceRoot || workspaceRoot.startsWith("\\\\") || workspaceRoot.startsWith("//")) {
    return null;
  }
  try {
    const rootLstat = fs.lstatSync(workspaceRoot);
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
      return null;
    }
    return canonicalizeExistingPath(workspaceRoot);
  } catch {
    return null;
  }
}

export function searchWorkspaceFiles(params: {
  workspaceId: string;
  workspaceRoot: string;
  workspaceDisplayName: string;
  query: string;
  limit?: number;
}): WorkspaceSearchResult | null {
  const canonicalRoot = validateAndCanonicalizeRoot(params.workspaceRoot);
  if (!canonicalRoot) {
    return null;
  }

  const normalizedQuery = params.query.trim().replace(/\\/g, "/").toLowerCase();
  const limit = Math.max(
    1,
    Math.min(
      MAX_SEARCH_LIMIT,
      typeof params.limit === "number" && Number.isFinite(params.limit)
        ? Math.floor(params.limit)
        : DEFAULT_SEARCH_LIMIT,
    ),
  );

  const scored: Array<{ entry: WorkspaceSearchEntry; score: number }> = [];
  const queue: string[] = [canonicalRoot];
  let walkedCount = 0;
  let walkTruncated = false;

  while (queue.length > 0 && !walkTruncated) {
    const currentDir = queue.shift()!;
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of dirEntries) {
      walkedCount += 1;
      if (walkedCount > MAX_WALKED_ENTRIES) {
        walkTruncated = true;
        break;
      }

      const fullPath = path.join(currentDir, dirent.name);
      const relPosix = path.relative(canonicalRoot, fullPath).replace(/\\/g, "/");

      if (dirent.isSymbolicLink()) {
        // Security invariant: never traverse symlinked/junction directories and validate
        // symlinked files strictly against canonicalRoot before exposing them in search results.
        const walked = safeWalkWithinCanonicalRoot(canonicalRoot, fullPath);
        if (!walked.ok || walked.stat.isDirectory()) {
          continue;
        }
        const score = scoreWorkspaceSearchMatch(relPosix, dirent.name, normalizedQuery);
        if (score !== null) {
          scored.push({
            entry: { name: dirent.name, relativePath: relPosix, isDirectory: false },
            score,
          });
        }
        continue;
      }

      if (dirent.isDirectory()) {
        if (DEFAULT_IGNORED_SEARCH_DIRS.has(dirent.name)) {
          continue;
        }
        queue.push(fullPath);
        continue;
      }

      if (dirent.isFile()) {
        const score = scoreWorkspaceSearchMatch(relPosix, dirent.name, normalizedQuery);
        if (score !== null) {
          scored.push({
            entry: { name: dirent.name, relativePath: relPosix, isDirectory: false },
            score,
          });
        }
      }
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score || a.entry.relativePath.localeCompare(b.entry.relativePath),
  );

  const truncated = walkTruncated || scored.length > limit;
  return {
    workspaceId: params.workspaceId,
    workspaceDisplayName: params.workspaceDisplayName,
    entries: scored.slice(0, limit).map((item) => item.entry),
    truncated,
  };
}
