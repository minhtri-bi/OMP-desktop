import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { validateNavigationUrl } from "../../src/main/preview-policy";
import {
  resolveShellAssetPath,
  SHELL_CSP_HEADER,
  SHELL_CSP_META,
  SHELL_ENTRY_URL,
} from "../../src/main/shell-security";

const REPO_ROOT = path.resolve(process.cwd());
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

describe("Electron Fuses hardening & strict CSP audit (ACC-19)", () => {
  it("flips and audits all 7 locked Electron Fuses on a real Electron PE binary copy", async () => {
    const electronExe = path.join(REPO_ROOT, "node_modules", "electron", "dist", "electron.exe");
    expect(fs.existsSync(electronExe)).toBe(true);

    const tmp = makeTempDir("omp-fuses-bin-");
    const binaryCopy = path.join(tmp, "omp-desktop-test.exe");
    fs.copyFileSync(electronExe, binaryCopy);

    const policyHref = pathToFileURL(path.join(REPO_ROOT, "scripts", "fuses-policy.mjs")).href;
    const policyMod = (await import(policyHref)) as {
      validateFusePolicyConfig: () => { ok: boolean; errors: string[] };
      applyElectronFuses: (bin: string) => Promise<void>;
      auditElectronFuses: (
        bin: string,
      ) => Promise<{ ok: boolean; violations: string[]; actual: Record<string, unknown> }>;
    };

    expect(policyMod.validateFusePolicyConfig().ok).toBe(true);

    // 1. Unpatched stock Electron binary MUST fail the hardened fuse audit
    const beforeAudit = await policyMod.auditElectronFuses(binaryCopy);
    expect(beforeAudit.ok).toBe(false);
    expect(beforeAudit.violations.some((v) => v.includes("RunAsNode"))).toBe(true);
    expect(beforeAudit.violations.some((v) => v.includes("OnlyLoadAppFromAsar"))).toBe(true);

    // 2. Flip fuses and confirm all 7 locked fuses pass audit
    await policyMod.applyElectronFuses(binaryCopy);
    const afterAudit = await policyMod.auditElectronFuses(binaryCopy);
    expect(afterAudit.ok, afterAudit.violations.join("; ")).toBe(true);
    expect(afterAudit.actual).toEqual({
      RunAsNode: false,
      EnableCookieEncryption: true,
      EnableNodeOptionsEnvironmentVariable: false,
      EnableNodeCliInspectArguments: false,
      EnableEmbeddedAsarIntegrityValidation: true,
      OnlyLoadAppFromAsar: true,
      GrantFileProtocolExtraPrivileges: false,
    });
  });

  it("keeps shell CSP synchronized with index.html and catches unsafe CSP via ARCH-06", () => {
    const indexHtml = fs.readFileSync(path.join(REPO_ROOT, "src/renderer/index.html"), "utf8");
    expect(indexHtml).toContain(SHELL_CSP_META);
    expect(SHELL_CSP_HEADER).toContain("frame-ancestors 'none'");

    const badRepo = makeTempDir("omp-arch06-bad-");
    const badHtmlPath = path.join(badRepo, "src/renderer/index.html");
    fs.mkdirSync(path.dirname(badHtmlPath), { recursive: true });
    fs.writeFileSync(
      badHtmlPath,
      `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.example;" /></head><body></body></html>`,
      "utf8",
    );

    let failedOutput = "";
    try {
      execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts/check-arch.mjs"), "--root", badRepo], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      failedOutput = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
    }
    expect(failedOutput).toContain("[ARCH-06]");
    expect(failedOutput).toContain("unsafe-eval");
    expect(failedOutput).toContain("object-src 'none'");
  });

  it("resolves omp-shell://app/ assets safely inside renderer root and blocks omp-shell:// in isolated views", () => {
    const rendererRoot = path.join(REPO_ROOT, "dist", "renderer");

    const entry = resolveShellAssetPath(rendererRoot, SHELL_ENTRY_URL);
    expect(entry).toEqual({ ok: true, filePath: path.join(rendererRoot, "index.html") });

    const rootDefault = resolveShellAssetPath(rendererRoot, "omp-shell://app/");
    expect(rootDefault).toEqual({ ok: true, filePath: path.join(rendererRoot, "index.html") });

    const worker = resolveShellAssetPath(rendererRoot, "omp-shell://app/pdf.worker.min.mjs");
    expect(worker).toEqual({ ok: true, filePath: path.join(rendererRoot, "pdf.worker.min.mjs") });

    expect(resolveShellAssetPath(rendererRoot, "omp-shell://app/../main/main.cjs").ok).toBe(false);
    expect(resolveShellAssetPath(rendererRoot, "omp-shell://app/%2e%2e/package.json").ok).toBe(false);
    expect(resolveShellAssetPath(rendererRoot, "omp-shell://app/..\\main\\main.cjs").ok).toBe(false);
    expect(resolveShellAssetPath(rendererRoot, "omp-shell://evil/index.html").ok).toBe(false);
    expect(resolveShellAssetPath(rendererRoot, "file:///C:/Windows/win.ini").ok).toBe(false);

    expect(validateNavigationUrl(SHELL_ENTRY_URL, "html-preview", "ws-abc").allowed).toBe(false);
    expect(validateNavigationUrl(SHELL_ENTRY_URL, "browser").allowed).toBe(false);
  });
});
