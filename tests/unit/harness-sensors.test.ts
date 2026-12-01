import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

  it("check-docs-sync catches OMP SHA mismatch, missing preload method, missing IPC handler, stale design text, and broken links", () => {
    const dir = createTempRepo();
    writeFile(
      dir,
      ".github/workflows/verify.yml",
      `url: https://github.com/can1357/oh-my-pi/releases/download/v19.9.9/omp-windows-x64.exe\n$expectedHash = '${"a".repeat(64)}'\n`,
    );
    writeFile(dir, "docs/decisions/omp-runtime.md", `Pinned v19.1.1 with hash ${"b".repeat(64)}\n`);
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
    writeFile(dir, "src/main/main.ts", `// no ipcMain.handle registered\n`);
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
    expect(res.output).toContain("[DOC-04]");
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
});
