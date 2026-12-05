import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build as esbuild } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(process.cwd());
const SCRIPTS = {
  harnessStatic: path.join(REPO_ROOT, "scripts", "check-harness-static.mjs"),
  arch: path.join(REPO_ROOT, "scripts", "check-arch.mjs"),
  docs: path.join(REPO_ROOT, "scripts", "check-docs-sync.mjs"),
};

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-harness-sensor-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function runSensor(scriptPath: string, targetRoot: string): { ok: boolean; output: string } {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, "--root", targetRoot], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output: stdout };
  } catch (err) {
    const error = err as { stdout?: string; stderr?: string };
    return {
      ok: false,
      output: `${error.stdout ?? ""}\n${error.stderr ?? ""}`,
    };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Harness v2 computational sensors", () => {
  it("passes all three sensors against the real repository", () => {
    const staticRes = runSensor(SCRIPTS.harnessStatic, REPO_ROOT);
    expect(staticRes.ok, staticRes.output).toBe(true);

    const archRes = runSensor(SCRIPTS.arch, REPO_ROOT);
    expect(archRes.ok, archRes.output).toBe(true);

    const docsRes = runSensor(SCRIPTS.docs, REPO_ROOT);
    expect(docsRes.ok, docsRes.output).toBe(true);
  });

  it("check-arch catches process boundary, untrusted innerHTML, insecure Electron flags, preload in preview-manager, yolo defaults, and oversized new files", () => {
    const dir = createTempRepo();
    writeFile(
      dir,
      "src/renderer/bad-boundary.ts",
      `import fs from "node:fs";\nimport { app } from "electron";\nexport function x(el: HTMLElement, s: string) {\n  el.innerHTML = s;\n  eval(s);\n  return [fs, app];\n}\n`,
    );
    writeFile(
      dir,
      "src/shared/bad-shared.ts",
      `import path from "node:path";\nexport const p = path.join("a", "b");\n`,
    );
    writeFile(
      dir,
      "src/main/preview-manager.ts",
      `export const bad = { webPreferences: { sandbox: false, contextIsolation: false, nodeIntegration: true, webSecurity: false, preload: "evil.js" }, approvalMode: "yolo" };\n`,
    );
    writeFile(
      dir,
      "src/renderer/too-big.ts",
      `${Array.from({ length: 520 }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`,
    );

    const res = runSensor(SCRIPTS.arch, dir);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("[ARCH-01]");
    expect(res.output).toContain("[ARCH-02]");
    expect(res.output).toContain("[ARCH-03]");
    expect(res.output).toContain("[ARCH-04]");
    expect(res.output).toContain("[ARCH-05]");
  });

  it("check-arch allows empty-string innerHTML clearing and comment mentions of forbidden tokens", () => {
    const dir = createTempRepo();
    writeFile(
      dir,
      "src/renderer/clean.ts",
      `// Never set innerHTML = untrusted or import node:fs\nexport const quoteRe = /["']/;\nexport function clear(el: HTMLElement) {\n  el.innerHTML = "";\n}\n`,
    );
    writeFile(
      dir,
      "src/main/preview-manager.ts",
      `// Zero preload invariant\nexport const ok = { webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true } };\n`,
    );

    const res = runSensor(SCRIPTS.arch, dir);
    expect(res.ok, res.output).toBe(true);
  });

  it("check-arch still catches violations after a regex containing an unpaired quote", () => {
    const dir = createTempRepo();
    writeFile(
      dir,
      "src/renderer/after-regex.ts",
      `export const singleQuote = /'/;\nexport function bad(el: HTMLElement, x: string) {\n  el.innerHTML = x;\n}\n`,
    );

    const res = runSensor(SCRIPTS.arch, dir);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("[ARCH-02]");
  });

  it("check-arch blocks bracketed innerHTML, setHTMLUnsafe, createContextualFragment, DOMParser, and WebContentsView/BrowserWindow violations in any src/main file", () => {
    const dir = createTempRepo();
    writeFile(
      dir,
      "src/renderer/sinks.ts",
      [
        `export function badSinks(el: HTMLElement, raw: string) {`,
        `  el["innerHTML"] = raw;`,
        `  (el as any).setHTMLUnsafe(raw);`,
        `  document.createRange().createContextualFragment(raw);`,
        `  new DOMParser().parseFromString(raw, "text/html");`,
        `}`,
      ].join("\n"),
    );
    writeFile(
      dir,
      "src/main/custom-view-factory.ts",
      [
        `export function makeViews() {`,
        `  const v = new WebContentsView({ webPreferences: { preload: "leak.js", contextIsolation: true, nodeIntegration: false, webSecurity: true } });`,
        `  const w = new BrowserWindow({ webPreferences: { contextIsolation: true, nodeIntegration: false, webSecurity: true } });`,
        `  return [v, w];`,
        `}`,
      ].join("\n"),
    );

    const res = runSensor(SCRIPTS.arch, dir);
    expect(res.ok).toBe(false);
    expect(res.output).toContain('bracketed ["innerHTML"/"outerHTML"]');
    expect(res.output).toContain("setHTMLUnsafe");
    expect(res.output).toContain("createContextualFragment");
    expect(res.output).toContain("DOMParser");
    expect(res.output).toContain('configures a "preload" script inside WebContentsView');
    expect(res.output).toContain('creates WebContentsView without explicit "sandbox: true"');
    expect(res.output).toContain('creates BrowserWindow without explicit "sandbox: true"');
  });

  it("check-docs-sync catches OMP SHA mismatch, missing preload method, missing/orphan IPC handlers, stale design text, and broken links across docs/**/*.md", () => {
    const dir = createTempRepo();
    writeFile(
      dir,
      ".github/workflows/verify.yml",
      `url: https://github.com/can1357/oh-my-pi/releases/download/v19.9.9/omp-windows-x64.exe\n$expectedHash = '${"a".repeat(64)}'\n`,
    );
    writeFile(
      dir,
      "docs/decisions/omp-runtime.md",
      `Pinned v19.1.1 with hash ${"b".repeat(64)}. Broken ADR ref: [missing](../contracts/missing.md).\n`,
    );
    writeFile(
      dir,
      "src/shared/contracts.ts",
      `export interface DesktopBridgeApi {\n  getBootstrap(): Promise<void>;\n  missingMethod(): Promise<void>;\n}\n`,
    );
    writeFile(
      dir,
      "src/preload/preload.ts",
      `const bridge = {\n  getBootstrap: () => ipcRenderer.invoke("omp-desktop:missing-handler"),\n};\n`,
    );
    writeFile(
      dir,
      "src/main/main.ts",
      `ipcMain.handle("omp-desktop:orphan-handler", () => null);\n`,
    );
    writeFile(
      dir,
      "docs/design.md",
      `The desktop framework and browser host are still open decisions. See [missing](does-not-exist.md).\n`,
    );

    const res = runSensor(SCRIPTS.docs, dir);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("[DOC-01]");
    expect(res.output).toContain("[DOC-02]");
    expect(res.output).toContain("[DOC-03]");
    expect(res.output).toContain('Orphan ipcMain.handle("omp-desktop:orphan-handler")');
    expect(res.output).toContain("[DOC-04]");
    expect(res.output).toContain("docs/decisions/omp-runtime.md");
  });

  it("check-harness-static catches unsafe .omp/config.yml flags, missing harness files, and removed Devin Review gate", () => {
    const dir = createTempRepo();
    writeFile(
      dir,
      ".omp/config.yml",
      `task:\n  isolation:\n    apply: true\n  speculativeLaunch: true\nworktree:\n  clone: true\n`,
    );
    writeFile(dir, ".omp/AGENTS.md", `# Rules without review gate\n`);
    writeFile(dir, "docs/templates/evaluator-checklist.md", `# Checklist without review gate\n`);

    const res = runSensor(SCRIPTS.harnessStatic, dir);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("[HARNESS-01]");
    expect(res.output).toContain("[HARNESS-02]");
    expect(res.output).toContain("[HARNESS-05]");
  });

  it("check-pr-gate enforces Windows harness + Devin Review pass, blocks open bugs/analysis, and surfaces Autoapprover escalation", () => {
    const dir = createTempRepo();
    const prGateScript = path.join(REPO_ROOT, "scripts", "check-pr-gate.mjs");

    const runPrGate = (fixtureObj: unknown, extraArgs: string[] = []) => {
      const fixturePath = path.join(dir, `fixture-${Math.random().toString(16).slice(2)}.json`);
      fs.writeFileSync(fixturePath, JSON.stringify(fixtureObj), "utf8");
      try {
        const stdout = execFileSync(
          process.execPath,
          [prGateScript, "--fixture", fixturePath, ...extraArgs],
          { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
        return { ok: true, output: stdout };
      } catch (err) {
        const error = err as { stdout?: string; stderr?: string };
        return { ok: false, output: `${error.stdout ?? ""}\n${error.stderr ?? ""}` };
      }
    };

    // 1. Clean pass with Autoapprover escalation notice
    const cleanRes = runPrGate({
      number: 6,
      headRefOid: "c5a7bd25c86a7c6d7f9a7761eb7378f980309183",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      checks: [
        { name: "Windows harness", status: "COMPLETED", conclusion: "SUCCESS" },
        { name: "Devin Review", status: "COMPLETED", conclusion: "SUCCESS" },
      ],
      reviews: [
        {
          author: "devin-ai-integration",
          commitOid: "c5a7bd25c86a7c6d7f9a7761eb7378f980309183",
          body: "**Autoapprover left this pull request for human review.** <!-- devin-autoapprover-escalation -->",
        },
      ],
      unresolvedThreads: [],
    });
    expect(cleanRes.ok, cleanRes.output).toBe(true);
    expect(cleanRes.output).toContain("[GATE-05]");

    // 2. Blocked when Devin Review is still pending and an open bug exists
    const blockedRes = runPrGate({
      number: 7,
      headRefOid: "1234567000000000000000000000000000000000",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      checks: [
        { name: "Windows harness", status: "COMPLETED", conclusion: "SUCCESS" },
        { name: "Devin Review", status: "IN_PROGRESS", conclusion: "" },
      ],
      reviews: [],
      unresolvedThreads: [
        {
          path: "src/main/state-store.ts",
          line: 42,
          author: "devin-ai-integration",
          body: `<!-- devin-review-comment {"kind": "bug"} --> 🔴 **Critical bug**`,
        },
      ],
    });
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.output).toContain("[GATE-02]");
    expect(blockedRes.output).toContain("[GATE-03]");

    // 3. Open analysis blocks by default, passes when explicitly acknowledged via --allow-open-analysis
    const analysisSnapshot = {
      number: 8,
      headRefOid: "abcdef1000000000000000000000000000000000",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      checks: [
        { name: "Windows harness", status: "COMPLETED", conclusion: "SUCCESS" },
        { name: "Devin Review", status: "COMPLETED", conclusion: "SUCCESS" },
      ],
      reviews: [],
      unresolvedThreads: [
        {
          path: "tests/unit/omp-adapter.test.ts",
          line: 994,
          author: "devin-ai-integration",
          body: `<!-- devin-review-comment {"kind": "analysis"} --> 🔍 **Analysis note**`,
        },
      ],
    };
    expect(runPrGate(analysisSnapshot).ok).toBe(false);
    expect(runPrGate(analysisSnapshot, ["--allow-open-analysis"]).ok).toBe(true);
  });

  it("check-arch enforces the 500-line cap on former legacy files and esbuild bundles modular CSS", async () => {
    const dir = createTempRepo();
    const oversized = `${Array.from({ length: 505 }, (_, i) => `export const x${i} = ${i};`).join("\n")}\n`;
    writeFile(dir, "src/renderer/app.ts", oversized);
    writeFile(dir, "src/main/main.ts", oversized);

    const archRes = runSensor(SCRIPTS.arch, dir);
    expect(archRes.ok).toBe(false);
    expect(archRes.output).toContain("src/renderer/app.ts has 506 lines, exceeding default modularity cap (500 lines)");
    expect(archRes.output).toContain("src/main/main.ts has 506 lines, exceeding default modularity cap (500 lines)");

    const cssResult = await esbuild({
      entryPoints: [path.join(REPO_ROOT, "src/renderer/styles.css")],
      bundle: true,
      write: false,
    });
    const bundledCss = cssResult.outputFiles[0]?.text ?? "";
    expect(bundledCss).not.toMatch(/@import\b/);
    expect(bundledCss).toContain(".app-shell");
    expect(bundledCss).toContain(".sidebar");
    expect(bundledCss).toContain(".chat-pane");
    expect(bundledCss).toContain(".preview-pane");
    expect(bundledCss).toContain(".dialog-card");
  });
});
