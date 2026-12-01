import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REQUIRED_IGNORES = [
  { relPath: ".omp/STATUS.md", pattern: "/.omp/STATUS.md" },
  { relPath: ".omp/agent/__harness_probe__", pattern: "/.omp/agent/" },
  { relPath: ".omp/local/__harness_probe__", pattern: "/.omp/local/" },
  { relPath: ".omp/roadmap/__harness_probe__", pattern: "/.omp/roadmap/" },
  { relPath: ".worktrees/__harness_probe__/", pattern: "/.worktrees/" },
  { relPath: "graphify-out/__harness_probe__", pattern: "/graphify-out/" },
  { relPath: ".env", pattern: ".env" },
  { relPath: ".env.local", pattern: ".env.*" },
];

const REQUIRED_HARNESS_FILES = [
  ".omp/AGENTS.md",
  ".omp/config.yml",
  ".omp/STATUS.md.example",
  "docs/design.md",
  "docs/roadmap.md",
  "docs/templates/sprint-contract.md",
  "docs/templates/evaluator-checklist.md",
  "scripts/check-harness.ps1",
  "scripts/check-harness-static.mjs",
  "scripts/check-arch.mjs",
  "scripts/check-docs-sync.mjs",
  "scripts/check-pr-gate.mjs",
  "scripts/probe-omp-rpc.ps1",
  ".github/pull_request_template.md",
  ".github/workflows/verify.yml",
];

function parseArgs(argv) {
  let root = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) {
      root = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { root };
}

/**
 * Minimal indentation-based YAML parser for flat/nested boolean keys in `.omp/config.yml`.
 */
function parseSimpleYamlBooleans(content) {
  const result = new Map();
  const stack = [];
  const lines = content.replace(/\r\n/g, "\n").split("\n");

  for (const rawLine of lines) {
    const withoutComment = rawLine.replace(/#.*$/, "");
    if (!withoutComment.trim()) continue;
    const match = /^(\s*)([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(withoutComment);
    if (!match) continue;

    const indent = match[1].length;
    const key = match[2];
    const valueRaw = match[3].trim();

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }

    if (!valueRaw) {
      stack.push({ indent, key });
      continue;
    }

    const fullKey = [...stack.map((item) => item.key), key].join(".");
    if (valueRaw === "true") {
      result.set(fullKey, true);
    } else if (valueRaw === "false") {
      result.set(fullKey, false);
    } else {
      result.set(fullKey, valueRaw);
    }
  }

  return result;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function runGit(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function main() {
  const { root } = parseArgs(process.argv.slice(2));
  const errors = [];

  // 1. Verify required Harness v2 files exist
  for (const rel of REQUIRED_HARNESS_FILES) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) {
      errors.push(
        `[HARNESS-01] Missing required harness file: ${rel}. Fix: restore or create ${rel} before committing.`,
      );
    }
  }

  // 2. Verify `.omp/config.yml` safety switches are explicitly false
  const ompConfigPath = path.join(root, ".omp/config.yml");
  if (fs.existsSync(ompConfigPath)) {
    const parsed = parseSimpleYamlBooleans(fs.readFileSync(ompConfigPath, "utf8"));
    for (const key of ["task.isolation.apply", "task.speculativeLaunch", "worktree.clone"]) {
      if (parsed.get(key) !== false) {
        errors.push(
          `[HARNESS-02] .omp/config.yml must explicitly set ${key}: false (observed: ${String(parsed.get(key))}). Fix: restore ${key}: false so OMP never auto-applies subagent edits or clones local state into worktrees.`,
        );
      }
    }
  }

  // 3. Verify .gitignore exclusions via git check-ignore (only if inside a git repo)
  const hasGitDir = fs.existsSync(path.join(root, ".git"));
  if (hasGitDir) {
    for (const entry of REQUIRED_IGNORES) {
      try {
        const out = runGit(root, ["check-ignore", "-v", "--", entry.relPath]).trim();
        const lines = out.split(/\r?\n/).filter(Boolean);
        const expected = new RegExp(
          `^\\.gitignore:\\d+:${escapeRegex(entry.pattern)}\\t${escapeRegex(entry.relPath)}$`,
        );
        if (lines.length !== 1 || !expected.test(lines[0])) {
          errors.push(
            `[HARNESS-03] .gitignore must exclude ${entry.relPath} via exact rule "${entry.pattern}" (got: "${out}"). Fix: restore "${entry.pattern}" in .gitignore.`,
          );
        }
      } catch {
        errors.push(
          `[HARNESS-03] .gitignore does not ignore ${entry.relPath} via "${entry.pattern}". Fix: add "${entry.pattern}" to .gitignore.`,
        );
      }
    }

    // 4. Verify no forbidden local coordination, worktree, graph, or secret files are tracked
    try {
      const trackedOut = runGit(root, ["-c", "core.quotepath=false", "ls-files"]);
      const trackedFiles = trackedOut
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

      const forbidden = trackedFiles.filter((file) => {
        if (/^\.omp\/(status\.md(?:$|\/)|agent\/|local\/|roadmap\/)/i.test(file)) return true;
        if (/^\.worktrees\//i.test(file)) return true;
        if (/^graphify-out\//i.test(file)) return true;
        if (/(^|\/)\.env($|\.)/i.test(file) && !/(^|\/)\.env\.example$/i.test(file)) return true;
        return false;
      });

      if (forbidden.length > 0) {
        errors.push(
          `[HARNESS-04] Forbidden local coordination, worktree, graph, or env files are tracked in Git: ${forbidden.join(", ")}. Fix: untrack them with "git rm --cached <path>" and keep them gitignored.`,
        );
      }
    } catch (err) {
      errors.push(`[HARNESS-04] Failed to inspect git ls-files: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 5. Verify mandatory Devin Review stage-done gate stays codified in AGENTS.md & evaluator checklist
  const agentsMdPath = path.join(root, ".omp/AGENTS.md");
  const evalChecklistPath = path.join(root, "docs/templates/evaluator-checklist.md");
  if (fs.existsSync(agentsMdPath)) {
    const agentsMd = fs.readFileSync(agentsMdPath, "utf8");
    if (!/devin review/i.test(agentsMd)) {
      errors.push(
        `[HARNESS-05] .omp/AGENTS.md must enforce the mandatory Devin Review stage-done gate. Fix: keep the Devin Review completion requirement in .omp/AGENTS.md.`,
      );
    }
  }
  if (fs.existsSync(evalChecklistPath)) {
    const checklist = fs.readFileSync(evalChecklistPath, "utf8");
    if (!/devin review/i.test(checklist)) {
      errors.push(
        `[HARNESS-05] docs/templates/evaluator-checklist.md must include the Devin Review completion gate section. Fix: keep Section 8 (Devin Review Gate) in evaluator-checklist.md.`,
      );
    }
  }

  if (errors.length > 0) {
    console.error(`Harness static check failed (${errors.length} issue${errors.length === 1 ? "" : "s"}):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log("Harness static check passed (config, required files, .gitignore, tracked cleanliness, Devin gate).");
}

main();
