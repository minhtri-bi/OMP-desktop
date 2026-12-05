import fs from "node:fs";
import path from "node:path";

const DEFAULT_MAX_LINES = 500;

/**
 * Stage 2.5B modularized all legacy large modules under DEFAULT_MAX_LINES (500).
 * Keep this map empty unless an explicit ADR/PR exception is temporarily required.
 */
const LEGACY_LINE_CAPS = {};

const NODE_BUILTINS = new Set([
  "assert",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "events",
  "fs",
  "http",
  "http2",
  "https",
  "inspector",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "readline",
  "repl",
  "stream",
  "string_decoder",
  "timers",
  "tls",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "worker_threads",
  "zlib",
]);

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

function listSourceFiles(dir, root) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listSourceFiles(full, root));
    } else if (/\.(?:ts|tsx|mts|js|mjs|cjs)$/i.test(entry.name)) {
      results.push({
        fullPath: full,
        relPath: path.relative(root, full).replace(/\\/g, "/"),
      });
    }
  }
  return results;
}

/**
 * Strip single-line and multi-line comments while preserving newline count so line numbers remain accurate.
 */
function stripCommentsPreserveLines(source) {
  let out = "";
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inRegex = false;
  let inRegexClass = false;
  let inLineComment = false;
  let inBlockComment = false;
  let lastSigChar = "";

  const canStartRegex = (prev) =>
    prev === "" || "([{:;,=!?&|+-*~%^<>".includes(prev);

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      } else {
        out += " ";
      }
      i += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        out += "  ";
        i += 2;
      } else {
        out += ch === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    if (inRegex) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "[") inRegexClass = true;
      else if (ch === "]") inRegexClass = false;
      else if (ch === "/" && !inRegexClass) {
        inRegex = false;
        lastSigChar = "/";
      } else if (ch === "\n") {
        inRegex = false;
        inRegexClass = false;
      }
      i += 1;
      continue;
    }

    if (inSingle) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingle = false;
        lastSigChar = "'";
      }
      i += 1;
      continue;
    }

    if (inDouble) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        lastSigChar = '"';
      }
      i += 1;
      continue;
    }

    if (inTemplate) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "`") {
        inTemplate = false;
        lastSigChar = "`";
      }
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      out += "  ";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      out += "  ";
      i += 2;
      continue;
    }
    if (ch === "/" && canStartRegex(lastSigChar)) {
      inRegex = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inTemplate = true;
    else if (!/\s/.test(ch)) lastSigChar = ch;

    out += ch;
    i += 1;
  }

  return out;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

function extractImportSpecifiers(code) {
  const specs = [];
  const patterns = [
    /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const regex of patterns) {
    for (const match of code.matchAll(regex)) {
      specs.push({
        specifier: match[1],
        line: lineNumberAt(code, match.index ?? 0),
      });
    }
  }
  return specs;
}

function isNodeModule(specifier) {
  if (specifier.startsWith("node:")) return true;
  const base = specifier.split("/")[0];
  return NODE_BUILTINS.has(base);
}

function resolvesIntoLayer(relPath, specifier, targetLayer) {
  if (!specifier.startsWith(".")) return false;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relPath), specifier));
  return resolved === `src/${targetLayer}` || resolved.startsWith(`src/${targetLayer}/`);
}

function checkProcessBoundaries(relPath, code, errors) {
  const specs = extractImportSpecifiers(code);

  if (relPath.startsWith("src/renderer/")) {
    for (const { specifier, line } of specs) {
      if (specifier === "electron" || specifier.startsWith("electron/")) {
        errors.push(
          `[ARCH-01] ${relPath}:${line} imports "${specifier}" in renderer. Fix: route desktop capabilities through src/preload/preload.ts and DesktopBridgeApi in src/shared/contracts.ts.`,
        );
      } else if (isNodeModule(specifier)) {
        errors.push(
          `[ARCH-01] ${relPath}:${line} imports Node built-in "${specifier}" in renderer. Fix: move OS/filesystem logic into src/main/ and expose a validated IPC call.`,
        );
      } else if (resolvesIntoLayer(relPath, specifier, "main") || resolvesIntoLayer(relPath, specifier, "preload")) {
        errors.push(
          `[ARCH-01] ${relPath}:${line} crosses process boundary into "${specifier}". Fix: share pure types/helpers via src/shared/ only.`,
        );
      }
    }
  } else if (relPath.startsWith("src/shared/")) {
    for (const { specifier, line } of specs) {
      if (specifier === "electron" || specifier.startsWith("electron/") || isNodeModule(specifier)) {
        errors.push(
          `[ARCH-01] ${relPath}:${line} imports runtime-specific "${specifier}" in src/shared/. Fix: keep src/shared/ pure and runtime-agnostic (browser + Node safe).`,
        );
      } else if (
        resolvesIntoLayer(relPath, specifier, "main") ||
        resolvesIntoLayer(relPath, specifier, "preload") ||
        resolvesIntoLayer(relPath, specifier, "renderer")
      ) {
        errors.push(
          `[ARCH-01] ${relPath}:${line} imports process-layer code "${specifier}" from src/shared/. Fix: invert the dependency so layers depend on src/shared/, never vice versa.`,
        );
      }
    }
  } else if (relPath.startsWith("src/preload/")) {
    for (const { specifier, line } of specs) {
      if (isNodeModule(specifier)) {
        errors.push(
          `[ARCH-01] ${relPath}:${line} imports Node built-in "${specifier}" in preload. Fix: keep preload as a thin typed contextBridge wrapper calling ipcRenderer.invoke/on.`,
        );
      } else if (resolvesIntoLayer(relPath, specifier, "main") || resolvesIntoLayer(relPath, specifier, "renderer")) {
        errors.push(
          `[ARCH-01] ${relPath}:${line} imports "${specifier}" across process boundary in preload. Fix: only import from "electron" and "../shared/*".`,
        );
      }
    }
  }
}

function checkUntrustedDomAndEval(relPath, code, errors) {
  if (!relPath.startsWith("src/renderer/") && !relPath.startsWith("src/preload/")) {
    return;
  }

  // Allow `.innerHTML = ""` or `.innerHTML = ''` clearing only; reject any non-empty, bracketed, or HTML-parsing sink.
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;

    if (/\.innerHTML\s*\+=/.test(line)) {
      errors.push(
        `[ARCH-02] ${relPath}:${lineNo} uses ".innerHTML +=". Fix: build DOM nodes with document.createElement() and .textContent to prevent XSS from untrusted OMP output.`,
      );
    } else if (/\.innerHTML\s*=/.test(line) && !/\.innerHTML\s*=\s*(?:""|'')\s*;?\s*$/.test(line)) {
      errors.push(
        `[ARCH-02] ${relPath}:${lineNo} assigns non-empty content to ".innerHTML". Fix: use document.createElement() + .textContent (or .replaceChildren() to clear) so untrusted HTML cannot execute in the desktop shell.`,
      );
    }

    if (/\[\s*["'](?:innerHTML|outerHTML)["']\s*\]\s*(?:\+?=)/.test(line)) {
      errors.push(
        `[ARCH-02] ${relPath}:${lineNo} writes to bracketed ["innerHTML"/"outerHTML"]. Fix: use declarative DOM APIs (createElement + textContent) instead.`,
      );
    }
    if (/\.outerHTML\s*(?:\+?=)/.test(line)) {
      errors.push(
        `[ARCH-02] ${relPath}:${lineNo} writes to ".outerHTML". Fix: replace DOM nodes declaratively via DOM APIs.`,
      );
    }
    if (/\.insertAdjacentHTML\s*\(/.test(line)) {
      errors.push(
        `[ARCH-02] ${relPath}:${lineNo} calls ".insertAdjacentHTML()". Fix: create elements safely with createElement() + textContent.`,
      );
    }
    if (/\.setHTMLUnsafe\s*\(/.test(line)) {
      errors.push(
        `[ARCH-02] ${relPath}:${lineNo} calls ".setHTMLUnsafe()". Fix: construct DOM nodes declaratively with createElement() + textContent.`,
      );
    }
    if (/\.createContextualFragment\s*\(/.test(line)) {
      errors.push(
        `[ARCH-02] ${relPath}:${lineNo} calls ".createContextualFragment()". Fix: avoid HTML fragment parsing in shell renderer; build nodes declaratively.`,
      );
    }
    if (/\bnew\s+DOMParser\s*\(/.test(line) || /\.parseFromString\s*\(/.test(line)) {
      errors.push(
        `[ARCH-02] ${relPath}:${lineNo} invokes DOMParser/parseFromString in shell renderer. Fix: parse structured payloads in src/shared/ with an allowlist parser and render via createElement() + textContent.`,
      );
    }
    if (/\bdocument\.write(?:ln)?\s*\(/.test(line)) {
      errors.push(
        `[ARCH-02] ${relPath}:${lineNo} calls "document.write()". Fix: render declaratively using DOM APIs.`,
      );
    }
    if (/\beval\s*\(/.test(line) || /\bnew\s+Function\s*\(/.test(line)) {
      errors.push(
        `[ARCH-02] ${relPath}:${lineNo} uses dynamic code execution (eval / new Function). Fix: remove dynamic evaluation to preserve shell CSP and isolation.`,
      );
    }
  }
}

function extractBalancedBlock(text, openBraceIndex) {
  let depth = 0;
  for (let i = openBraceIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(openBraceIndex, i + 1);
      }
    }
  }
  return text.slice(openBraceIndex);
}

function checkElectronSecurityAndApproval(relPath, code, errors) {
  if (!relPath.startsWith("src/main/")) return;

  const forbiddenFlags = [
    { regex: /\bnodeIntegration\s*:\s*true\b/g, name: "nodeIntegration: true" },
    { regex: /\bcontextIsolation\s*:\s*false\b/g, name: "contextIsolation: false" },
    { regex: /\bsandbox\s*:\s*false\b/g, name: "sandbox: false" },
    { regex: /\bwebSecurity\s*:\s*false\b/g, name: "webSecurity: false" },
    { regex: /\ballowRunningInsecureContent\s*:\s*true\b/g, name: "allowRunningInsecureContent: true" },
    { regex: /\bexperimentalFeatures\s*:\s*true\b/g, name: "experimentalFeatures: true" },
  ];

  for (const { regex, name } of forbiddenFlags) {
    for (const match of code.matchAll(regex)) {
      const line = lineNumberAt(code, match.index ?? 0);
      errors.push(
        `[ARCH-03] ${relPath}:${line} sets insecure Electron webPreferences flag "${name}". Fix: enforce sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true.`,
      );
    }
  }

  const requiredPrefs = [
    { regex: /\bsandbox\s*:\s*true\b/, label: "sandbox: true" },
    { regex: /\bcontextIsolation\s*:\s*true\b/, label: "contextIsolation: true" },
    { regex: /\bnodeIntegration\s*:\s*false\b/, label: "nodeIntegration: false" },
    { regex: /\bwebSecurity\s*:\s*true\b/, label: "webSecurity: true" },
  ];

  // Enforce zero-preload and full-sandbox invariants on EVERY `new WebContentsView(...)` across src/main/**
  for (const match of code.matchAll(/\bnew\s+WebContentsView\s*\(\s*\{/g)) {
    const startIdx = (match.index ?? 0) + match[0].length - 1;
    const block = extractBalancedBlock(code, startIdx);
    const line = lineNumberAt(code, match.index ?? 0);
    for (const req of requiredPrefs) {
      if (!req.regex.test(block)) {
        errors.push(
          `[ARCH-03] ${relPath}:${line} creates WebContentsView without explicit "${req.label}". Fix: set sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true on every WebContentsView.`,
        );
      }
    }
    if (/\bpreload\s*:/.test(block)) {
      errors.push(
        `[ARCH-03] ${relPath}:${line} configures a "preload" script inside WebContentsView. Fix: isolated preview/browser WebContentsViews MUST have zero preload scripts and zero desktop IPC bridges.`,
      );
    }
  }

  // Enforce full-sandbox invariants on EVERY `new BrowserWindow(...)` across src/main/**
  for (const match of code.matchAll(/\bnew\s+BrowserWindow\s*\(\s*\{/g)) {
    const startIdx = (match.index ?? 0) + match[0].length - 1;
    const block = extractBalancedBlock(code, startIdx);
    const line = lineNumberAt(code, match.index ?? 0);
    for (const req of requiredPrefs) {
      if (!req.regex.test(block)) {
        errors.push(
          `[ARCH-03] ${relPath}:${line} creates BrowserWindow without explicit "${req.label}". Fix: set sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true on every BrowserWindow.`,
        );
      }
    }
  }

  // Keep file-level guard if preview-manager.ts exists (even for helper config objects)
  if (relPath === "src/main/preview-manager.ts") {
    const preloadMatch = /\bpreload\s*:/.exec(code);
    if (preloadMatch) {
      const line = lineNumberAt(code, preloadMatch.index);
      errors.push(
        `[ARCH-03] ${relPath}:${line} configures a "preload" script in preview-manager.ts. Fix: isolated preview/browser WebContentsViews MUST have zero preload scripts and zero desktop IPC bridges.`,
      );
    }
  }

  // Enforce default approval mode is never hardcoded to "yolo"
  const yoloDefaultPatterns = [
    /\bapprovalMode\s*:\s*["']yolo["']/g,
    /--approval-mode["',\s]+yolo\b/g,
  ];
  for (const regex of yoloDefaultPatterns) {
    for (const match of code.matchAll(regex)) {
      const line = lineNumberAt(code, match.index ?? 0);
      errors.push(
        `[ARCH-04] ${relPath}:${line} hardcodes default OMP approval mode to "yolo". Fix: default to "always-ask" per docs/decisions/omp-runtime.md; only allow non-default modes via explicit user selection.`,
      );
    }
  }
}

function checkFileSizeRatchet(relPath, rawSource, errors) {
  if (!relPath.endsWith(".ts")) return;
  const lineCount = rawSource.replace(/\r\n/g, "\n").split("\n").length;
  const maxAllowed = LEGACY_LINE_CAPS[relPath] ?? DEFAULT_MAX_LINES;
  if (lineCount > maxAllowed) {
    const reason =
      relPath in LEGACY_LINE_CAPS
        ? `legacy ratchet cap (${maxAllowed} lines)`
        : `default modularity cap (${DEFAULT_MAX_LINES} lines)`;
    errors.push(
      `[ARCH-05] ${relPath} has ${lineCount} lines, exceeding ${reason}. Fix: split cohesive responsibilities into smaller modules (see Stage 2.5B in docs/roadmap.md) instead of growing monoliths.`,
    );
  }
}

function checkShellCsp(root, errors) {
  const indexHtmlPath = path.join(root, "src/renderer/index.html");
  if (!fs.existsSync(indexHtmlPath)) return;
  const html = fs.readFileSync(indexHtmlPath, "utf8");
  const metaTagMatch = /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/i.exec(html);
  const cspMatch = metaTagMatch
    ? /\bcontent\s*=\s*"([^"]+)"/i.exec(metaTagMatch[0]) ?? /\bcontent\s*=\s*'([^']+)'/i.exec(metaTagMatch[0])
    : null;
  if (!cspMatch) {
    errors.push(
      `[ARCH-06] src/renderer/index.html is missing a Content-Security-Policy <meta> tag. Fix: declare strict CSP per docs/decisions/packaging-and-fuses.md.`,
    );
    return;
  }
  const csp = cspMatch[1];
  const requiredDirectives = [
    "default-src 'self'",
    "script-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
  ];
  for (const dir of requiredDirectives) {
    if (!csp.includes(dir)) {
      errors.push(
        `[ARCH-06] src/renderer/index.html CSP must include "${dir}". Fix: tighten Content-Security-Policy per docs/decisions/packaging-and-fuses.md.`,
      );
    }
  }
  if (/'unsafe-eval'/i.test(csp)) {
    errors.push(
      `[ARCH-06] src/renderer/index.html CSP must not allow 'unsafe-eval'. Fix: remove 'unsafe-eval' from Content-Security-Policy.`,
    );
  }
  const scriptSrc = /script-src\s+([^;]+)/i.exec(csp)?.[1] ?? "";
  if (/'unsafe-inline'|https?:|\*/i.test(scriptSrc)) {
    errors.push(
      `[ARCH-06] src/renderer/index.html script-src ("${scriptSrc.trim()}") allows inline or remote scripts. Fix: restrict script-src strictly to 'self'.`,
    );
  }
}

function main() {
  const { root } = parseArgs(process.argv.slice(2));
  const srcDir = path.join(root, "src");
  const files = listSourceFiles(srcDir, root);
  const errors = [];

  for (const file of files) {
    const raw = fs.readFileSync(file.fullPath, "utf8");
    const code = stripCommentsPreserveLines(raw);
    checkProcessBoundaries(file.relPath, code, errors);
    checkUntrustedDomAndEval(file.relPath, code, errors);
    checkElectronSecurityAndApproval(file.relPath, code, errors);
    checkFileSizeRatchet(file.relPath, raw, errors);
  }
  checkShellCsp(root, errors);

  if (errors.length > 0) {
    console.error(`Architecture fitness check failed (${errors.length} issue${errors.length === 1 ? "" : "s"}):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `Architecture fitness check passed (${files.length} source files verified across ARCH-01..ARCH-06).`,
  );
}

main();
