import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MainAppStore } from "../../src/main/app-store";
import { canonicalizeExistingPath } from "../../src/main/path-resolver";
import {
  computeContentHash,
  MAX_WRITABLE_SOURCE_BYTES,
  writeWorkspaceSourceFile,
} from "../../src/main/workspace-file-writer";
import type { ChatWorkspaceBinding } from "../../src/shared/contracts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setupStoreWithWorkspace(): {
  base: string;
  wsRoot: string;
  outsideDir: string;
  siblingPrefixDir: string;
  store: MainAppStore;
  binding: Extract<ChatWorkspaceBinding, { kind: "project" }>;
} {
  const base = createTempDir("omp-writer-test-");
  const wsRoot = path.join(base, "workspace");
  const outsideDir = path.join(base, "outside");
  const siblingPrefixDir = path.join(base, "workspace-evil");
  const userData = path.join(base, "user-data");
  fs.mkdirSync(wsRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(siblingPrefixDir, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });

  const store = new MainAppStore();
  store.initStore(userData);
  const ws = store.addWorkspace(wsRoot);
  const canonicalWsRoot = canonicalizeExistingPath(ws.workspaceRoot);

  return {
    base,
    wsRoot: canonicalWsRoot,
    outsideDir: canonicalizeExistingPath(outsideDir),
    siblingPrefixDir: canonicalizeExistingPath(siblingPrefixDir),
    store,
    binding: {
      kind: "project",
      workspaceId: ws.workspaceId,
      workspaceRoot: canonicalWsRoot,
      workspaceDisplayName: ws.displayName,
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("writeWorkspaceSourceFile (ACC-09)", () => {
  it("atomically writes valid workspace files, updates metadata, and leaves zero .tmp files", () => {
    const { wsRoot, store, binding } = setupStoreWithWorkspace();
    const targetFile = path.join(wsRoot, "src", "app.ts");
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    const initial = "export const version = 1;\r\n";
    fs.writeFileSync(targetFile, initial, "utf8");
    const beforeStat = fs.statSync(targetFile);

    const updated = "export const version = 2;\r\nexport const ready = true;\r\n";
    const res = writeWorkspaceSourceFile({
      store,
      request: {
        canonicalPath: targetFile,
        owningBinding: binding,
        content: updated,
        expectedMtimeMs: beforeStat.mtimeMs,
        expectedContentHash: computeContentHash(initial),
      },
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.contentHash).toBe(computeContentHash(updated));
      expect(res.lineCount).toBe(3);
      expect(res.mtimeMs).toBeGreaterThanOrEqual(beforeStat.mtimeMs);
    }
    expect(fs.readFileSync(targetFile, "utf8")).toBe(updated);
    const siblings = fs.readdirSync(path.dirname(targetFile));
    expect(siblings.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("detects external disk modifications via hash or mtime and refuses silent overwrite until forceOverwrite", () => {
    const { wsRoot, store, binding } = setupStoreWithWorkspace();
    const targetFile = path.join(wsRoot, "notes.ts");
    const initial = "const a = 1;\n";
    fs.writeFileSync(targetFile, initial, "utf8");
    const loadedStat = fs.statSync(targetFile);
    const loadedHash = computeContentHash(initial);

    // Simulate OMP editing the file externally (even if mtime stays identical via utimesSync)
    const externalDisk = "const a = 999;\n";
    fs.writeFileSync(targetFile, externalDisk, "utf8");
    fs.utimesSync(targetFile, loadedStat.atime, loadedStat.mtime);

    const conflictByHash = writeWorkspaceSourceFile({
      store,
      request: {
        canonicalPath: targetFile,
        owningBinding: binding,
        content: "const a = 2;\n",
        expectedMtimeMs: loadedStat.mtimeMs,
        expectedContentHash: loadedHash,
      },
    });
    expect(conflictByHash.ok).toBe(false);
    if (!conflictByHash.ok) {
      expect(conflictByHash.code).toBe("CONFLICT");
      expect(conflictByHash.diskContentHash).toBe(computeContentHash(externalDisk));
    }
    // Disk was NOT overwritten
    expect(fs.readFileSync(targetFile, "utf8")).toBe(externalDisk);

    // Explicit forceOverwrite succeeds atomically
    const forced = writeWorkspaceSourceFile({
      store,
      request: {
        canonicalPath: targetFile,
        owningBinding: binding,
        content: "const a = 2;\n",
        expectedMtimeMs: loadedStat.mtimeMs,
        expectedContentHash: loadedHash,
        forceOverwrite: true,
      },
    });
    expect(forced.ok).toBe(true);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("const a = 2;\n");
  });

  it("rejects standalone bindings, forged/unregistered roots, and wrong-case Windows roots before touching fs", () => {
    const { wsRoot, outsideDir, store, binding } = setupStoreWithWorkspace();
    const outsideFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(outsideFile, "SECRET\n", "utf8");

    const lstatSpy = vi.spyOn(fs, "lstatSync");

    // 1. Standalone binding rejected without fs probe
    const standaloneRes = writeWorkspaceSourceFile({
      store,
      request: {
        canonicalPath: outsideFile,
        owningBinding: {
          kind: "standalone",
          chatId: "chat-standalone",
          attachedCanonicalPaths: [outsideFile],
        },
        content: "pwned",
      },
    });
    expect(standaloneRes.ok).toBe(false);
    if (!standaloneRes.ok) {
      expect(standaloneRes.code).toBe("STANDALONE_READ_ONLY");
    }

    // 2. Forged/unregistered workspace root rejected without fs probe
    const forgedRes = writeWorkspaceSourceFile({
      store,
      request: {
        canonicalPath: outsideFile,
        owningBinding: {
          kind: "project",
          workspaceId: "ws-forged",
          workspaceRoot: outsideDir,
          workspaceDisplayName: "outside",
        },
        content: "pwned",
      },
    });
    expect(forgedRes.ok).toBe(false);
    if (!forgedRes.ok) {
      expect(forgedRes.code).toBe("OUT_OF_WORKSPACE");
    }

    // 3. Wrong-case Windows root rejected without fs probe
    const flippedRoot = wsRoot.replace(/workspace$/, "WORKSPACE");
    const wrongCaseRes = writeWorkspaceSourceFile({
      store,
      request: {
        canonicalPath: path.join(flippedRoot, "file.ts"),
        owningBinding: {
          ...binding,
          workspaceRoot: flippedRoot,
        },
        content: "pwned",
      },
    });
    expect(wrongCaseRes.ok).toBe(false);
    if (!wrongCaseRes.ok) {
      expect(wrongCaseRes.code).toBe("OUT_OF_WORKSPACE");
    }

    expect(lstatSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("SECRET\n");
  });

  it("blocks traversal, prefix collision, UNC, ADS, reserved DOS names, escaping symlinks, and >2 MiB payloads", () => {
    const { wsRoot, outsideDir, siblingPrefixDir, store, binding } = setupStoreWithWorkspace();
    const outsideFile = path.join(outsideDir, "secret.txt");
    const prefixFile = path.join(siblingPrefixDir, "evil.txt");
    fs.writeFileSync(outsideFile, "OUTSIDE\n", "utf8");
    fs.writeFileSync(prefixFile, "PREFIX\n", "utf8");

    const cases: Array<[string, string]> = [
      [path.join(wsRoot, "..", "outside", "secret.txt"), "OUT_OF_WORKSPACE"],
      [prefixFile, "OUT_OF_WORKSPACE"],
      ["\\\\evil-server\\share\\file.txt", "UNSAFE_PATH_SYNTAX"],
      [`${path.join(wsRoot, "ok.txt")}:hidden`, "UNSAFE_PATH_SYNTAX"],
      [path.join(wsRoot, "CON.txt"), "UNSAFE_PATH_SYNTAX"],
    ];

    for (const [targetPath, expectedCode] of cases) {
      const res = writeWorkspaceSourceFile({
        store,
        request: { canonicalPath: targetPath, owningBinding: binding, content: "nope" },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe(expectedCode);
      }
    }

    // Escaping symlink / junction target
    let escapePath: string | null = null;
    try {
      const linkPath = path.join(wsRoot, "escaped-link.txt");
      fs.symlinkSync(outsideFile, linkPath, "file");
      escapePath = linkPath;
    } catch {
      try {
        const juncPath = path.join(wsRoot, "escaped-dir");
        fs.symlinkSync(outsideDir, juncPath, "junction");
        escapePath = path.join(juncPath, "secret.txt");
      } catch {
        // skip symlink sub-check if restricted
      }
    }
    if (escapePath) {
      const escRes = writeWorkspaceSourceFile({
        store,
        request: { canonicalPath: escapePath, owningBinding: binding, content: "pwned" },
      });
      expect(escRes.ok).toBe(false);
      if (!escRes.ok) {
        expect(escRes.code).toBe("OUT_OF_WORKSPACE");
      }
    }

    // Oversized payload rejected cleanly
    const validFile = path.join(wsRoot, "big.txt");
    fs.writeFileSync(validFile, "ok\n", "utf8");
    const bigRes = writeWorkspaceSourceFile({
      store,
      request: {
        canonicalPath: validFile,
        owningBinding: binding,
        content: "x".repeat(MAX_WRITABLE_SOURCE_BYTES + 1),
      },
    });
    expect(bigRes.ok).toBe(false);
    if (!bigRes.ok) {
      expect(bigRes.code).toBe("FILE_TOO_LARGE");
    }

    expect(fs.readFileSync(outsideFile, "utf8")).toBe("OUTSIDE\n");
    expect(fs.readFileSync(prefixFile, "utf8")).toBe("PREFIX\n");
  });

  it("blocks mid-save TOCTOU symlink replacement before rename and cleans up sibling .tmp file", () => {
    const { wsRoot, outsideDir, store, binding } = setupStoreWithWorkspace();
    const targetFile = path.join(wsRoot, "swap-me.txt");
    const outsideFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(targetFile, "original\n", "utf8");
    fs.writeFileSync(outsideFile, "SECRET\n", "utf8");
    const stat = fs.statSync(targetFile);

    let swapped = false;
    const res = writeWorkspaceSourceFile({
      store,
      request: {
        canonicalPath: targetFile,
        owningBinding: binding,
        content: "new content\n",
        expectedMtimeMs: stat.mtimeMs,
        expectedContentHash: computeContentHash("original\n"),
      },
      beforeRename: (safePath) => {
        fs.unlinkSync(safePath);
        try {
          fs.symlinkSync(outsideFile, safePath, "file");
          swapped = true;
        } catch {
          // If file symlinks are restricted without Developer Mode, replace with a directory to prove recheck triggers
          fs.mkdirSync(safePath);
          swapped = true;
        }
      },
    });

    expect(swapped).toBe(true);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("OUT_OF_WORKSPACE");
    }
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("SECRET\n");
    expect(fs.readdirSync(wsRoot).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
