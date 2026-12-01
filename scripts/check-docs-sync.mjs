import fs from "node:fs";
import path from "node:path";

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

function readIfExists(fullPath) {
  return fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : null;
}

function collectMainFilesText(root) {
  const mainDir = path.join(root, "src/main");
  if (!fs.existsSync(mainDir)) return "";
  const chunks = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:ts|mts|js|mjs)$/i.test(entry.name)) {
        chunks.push(fs.readFileSync(full, "utf8"));
      }
    }
  }
  walk(mainDir);
  return chunks.join("\n");
}

function checkPinnedOmpParity(root, errors) {
  const verifyPath = path.join(root, ".github/workflows/verify.yml");
  const runtimeDocPath = path.join(root, "docs/decisions/omp-runtime.md");
  const verifyText = readIfExists(verifyPath);
  const runtimeDoc = readIfExists(runtimeDocPath);
  if (!verifyText || !runtimeDoc) return;

  const tagMatch = /releases\/download\/(v[0-9]+\.[0-9]+\.[0-9]+)\/omp-windows-x64\.exe/.exec(verifyText);
  const hashMatch = /\$expectedHash\s*=\s*['"]([0-9a-fA-F]{64})['"]/.exec(verifyText);

  if (!tagMatch) {
    errors.push(
      `[DOC-01] Could not find pinned OMP release tag in .github/workflows/verify.yml. Fix: keep the release URL pinned to an explicit version tag.`,
    );
  } else if (!runtimeDoc.includes(tagMatch[1])) {
    errors.push(
      `[DOC-01] Pinned OMP version ${tagMatch[1]} in .github/workflows/verify.yml is missing from docs/decisions/omp-runtime.md. Fix: update docs/decisions/omp-runtime.md when upgrading the pinned OMP release.`,
    );
  }

  if (!hashMatch) {
    errors.push(
      `[DOC-01] Could not find 64-char SHA-256 $expectedHash in .github/workflows/verify.yml. Fix: pin an explicit SHA-256 hash for the downloaded OMP release.`,
    );
  } else if (!runtimeDoc.toLowerCase().includes(hashMatch[1].toLowerCase())) {
    errors.push(
      `[DOC-01] Pinned OMP SHA-256 (${hashMatch[1]}) in .github/workflows/verify.yml does not match docs/decisions/omp-runtime.md. Fix: keep the SHA-256 synchronized across CI and the ADR.`,
    );
  }
}

function extractDesktopBridgeMethods(contractsText) {
  const startMatch = /export\s+interface\s+DesktopBridgeApi\s*\{/.exec(contractsText);
  if (!startMatch) return [];

  let depth = 1;
  let pos = startMatch.index + startMatch[0].length;
  const startBody = pos;
  while (pos < contractsText.length && depth > 0) {
    const ch = contractsText[pos];
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    pos += 1;
  }
  const body = contractsText.slice(startBody, Math.max(startBody, pos - 1));

  // Extract top-level method names inside DesktopBridgeApi (depth 0 relative to interface body)
  const methods = [];
  let braceDepth = 0;
  let parenDepth = 0;
  for (const rawLine of body.replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (braceDepth === 0 && parenDepth === 0 && line) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(line);
      if (m) methods.push(m[1]);
    }
    for (const ch of line) {
      if (ch === "{") braceDepth += 1;
      else if (ch === "}") braceDepth -= 1;
      else if (ch === "(") parenDepth += 1;
      else if (ch === ")") parenDepth -= 1;
    }
  }
  return methods;
}

function collectMarkdownDocs(root) {
  const docs = [];
  for (const rel of ["README.md", ".omp/AGENTS.md"]) {
    if (fs.existsSync(path.join(root, rel))) docs.push(rel);
  }
  const docsDir = path.join(root, "docs");
  if (fs.existsSync(docsDir)) {
    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.md$/i.test(entry.name)) {
          docs.push(path.relative(root, full).replace(/\\/g, "/"));
        }
      }
    }
    walk(docsDir);
  }
  return docs;
}

function checkIpcAndContractParity(root, errors) {
  const contractsText = readIfExists(path.join(root, "src/shared/contracts.ts"));
  const preloadText = readIfExists(path.join(root, "src/preload/preload.ts"));
  const mainText = collectMainFilesText(root);

  if (contractsText && preloadText) {
    const methods = extractDesktopBridgeMethods(contractsText);
    for (const method of methods) {
      const hasProp = new RegExp(`\\b${method}\\s*(?::|\\()`).test(preloadText);
      if (!hasProp) {
        errors.push(
          `[DOC-02] DesktopBridgeApi.${method}() in src/shared/contracts.ts is not exposed in src/preload/preload.ts. Fix: wire ${method} in preload.ts or remove it from DesktopBridgeApi.`,
        );
      }
    }
  }

  if (preloadText && mainText) {
    const invokedChannels = new Set();
    for (const match of preloadText.matchAll(/ipcRenderer\.invoke\s*\(\s*["'](omp-desktop:[^"']+)["']/g)) {
      const channel = match[1];
      invokedChannels.add(channel);
      const handleRe = new RegExp(`ipcMain\\.handle\\s*\\(\\s*["']${channel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`);
      if (!handleRe.test(mainText)) {
        errors.push(
          `[DOC-03] Preload invokes IPC channel "${channel}", but no matching ipcMain.handle("${channel}", ...) exists under src/main/. Fix: register the handler in src/main/ or remove the dead invoke.`,
        );
      }
    }

    // Reverse check: every ipcMain.handle("omp-desktop:...") in src/main/ must be invoked by preload.ts
    for (const match of mainText.matchAll(/ipcMain\.handle\s*\(\s*["'](omp-desktop:[^"']+)["']/g)) {
      const channel = match[1];
      if (!invokedChannels.has(channel)) {
        errors.push(
          `[DOC-03] Orphan ipcMain.handle("${channel}") registered in src/main/ without a matching ipcRenderer.invoke in src/preload/preload.ts. Fix: expose it via DesktopBridgeApi or remove the unused privileged IPC handler.`,
        );
      }
    }

    for (const match of preloadText.matchAll(/ipcRenderer\.on\s*\(\s*["'](omp-desktop:[^"']+)["']/g)) {
      const channel = match[1];
      const sendRe = new RegExp(`\\.send\\s*\\(\\s*["']${channel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`);
      if (!sendRe.test(mainText)) {
        errors.push(
          `[DOC-03] Preload subscribes to IPC event "${channel}", but no matching .send("${channel}", ...) exists under src/main/. Fix: emit the event from src/main/ or remove the unused listener.`,
        );
      }
    }
  }
}

function checkDesignAndLocalLinks(root, errors) {
  const designText = readIfExists(path.join(root, "docs/design.md"));
  if (designText && /still open decisions/i.test(designText)) {
    errors.push(
      `[DOC-04] docs/design.md still contains stale "still open decisions" wording. Fix: keep docs/design.md aligned with accepted ADRs in docs/decisions/.`,
    );
  }

  for (const relDoc of collectMarkdownDocs(root)) {
    const fullDoc = path.join(root, relDoc);
    const content = readIfExists(fullDoc);
    if (!content) continue;

    // Strip fenced code blocks and inline code spans before scanning markdown links
    const withoutCode = content.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]+`/g, "");
    for (const match of withoutCode.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
      const target = match[1];
      if (
        target.startsWith("#") ||
        target.startsWith("<") ||
        target.startsWith("http://") ||
        target.startsWith("https://") ||
        target.startsWith("mailto:") ||
        target.startsWith("skill://") ||
        target.startsWith("file://")
      ) {
        continue;
      }

      const [filePart] = target.split("#");
      if (!filePart) continue;
      const resolved = path.resolve(path.dirname(fullDoc), filePart);
      if (!fs.existsSync(resolved)) {
        errors.push(
          `[DOC-04] Broken local link "${target}" in ${relDoc} (resolved to missing path). Fix: update the path or create the referenced file.`,
        );
      }
    }
  }
}

function main() {
  const { root } = parseArgs(process.argv.slice(2));
  const errors = [];

  checkPinnedOmpParity(root, errors);
  checkIpcAndContractParity(root, errors);
  checkDesignAndLocalLinks(root, errors);

  if (errors.length > 0) {
    console.error(`Docs & contract sync check failed (${errors.length} issue${errors.length === 1 ? "" : "s"}):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log("Docs & contract sync check passed (DOC-01..DOC-04).");
}

main();
