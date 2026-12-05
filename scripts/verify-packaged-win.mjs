import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { auditElectronFuses } from "./fuses-policy.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE_DIR = path.join(REPO_ROOT, "release");
const UNPACKED_DIR = path.join(RELEASE_DIR, "win-unpacked");
const EXE_PATH = path.join(UNPACKED_DIR, "OMP Desktop.exe");
const ASAR_PATH = path.join(UNPACKED_DIR, "resources", "app.asar");
const UNPACKED_NODE_MODULES_DIR = path.join(
  UNPACKED_DIR,
  "resources",
  "app.asar.unpacked",
  "node_modules",
);

const args = new Set(process.argv.slice(2));
const verifyInstallers = args.has("--installers");

function fail(message) {
  console.error(`[verify-packaged-win] FAIL: ${message}`);
  process.exit(1);
}

function assertExists(targetPath, label) {
  if (!fs.existsSync(targetPath)) {
    fail(`Missing ${label}: ${targetPath}`);
  }
}

function verifyPeHeaderAndSize(filePath, minBytes, label) {
  assertExists(filePath, label);
  const stat = fs.statSync(filePath);
  if (stat.size < minBytes) {
    fail(`${label} is unexpectedly small (${stat.size} bytes < ${minBytes} bytes): ${filePath}`);
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const magic = Buffer.alloc(2);
    fs.readSync(fd, magic, 0, 2, 0);
    if (magic[0] !== 0x4d || magic[1] !== 0x5a) {
      fail(`${label} does not start with Windows PE 'MZ' header: ${filePath}`);
    }
  } finally {
    fs.closeSync(fd);
  }
  console.log(
    `[verify-packaged-win] OK ${label}: ${path.basename(filePath)} (${(stat.size / (1024 * 1024)).toFixed(1)} MB, PE MZ)`,
  );
}

async function runRunAsNodeProbe(exePath) {
  const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-pack-probe-"));
  let stdout = "";
  let stderr = "";

  try {
    await new Promise((resolve, reject) => {
      const child = spawn(exePath, ["-e", "console.log('RUN_AS_NODE_LEAK')"], {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          OMP_DESKTOP_USER_DATA: tempUserData,
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      let settled = false;
      const finish = (err) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      child.stdout?.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (err) => finish(err));
      child.on("exit", () => finish());

      const killTree = () => {
        if (child.pid) {
          try {
            execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
            });
            return;
          } catch {
            // Fall through to direct kill if process already exited
          }
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore if process already exited
        }
      };

      const timer = setTimeout(() => {
        killTree();
        finish();
      }, 2500);
    });
  } finally {
    try {
      fs.rmSync(tempUserData, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 200,
      });
    } catch {
      // Best-effort cleanup if Windows AV holds a transient handle
    }
  }

  if (stdout.includes("RUN_AS_NODE_LEAK")) {
    fail("Packaged binary executed JS via ELECTRON_RUN_AS_NODE=1 (RunAsNode fuse is NOT locked).");
  }
  if (
    stderr.includes("Failed to find file integrity info") ||
    stderr.includes("archive_win.cc")
  ) {
    fail(`Packaged binary reported ASAR integrity error on startup:\n${stderr.trim()}`);
  }
  console.log(
    "[verify-packaged-win] OK runtime probe: ELECTRON_RUN_AS_NODE=1 blocked and zero ASAR integrity errors.",
  );
}

async function main() {
  if (process.platform !== "win32") {
    fail("scripts/verify-packaged-win.mjs must run on Windows (win32).");
  }

  assertExists(EXE_PATH, "packaged Windows executable");
  assertExists(ASAR_PATH, "app.asar archive");
  assertExists(UNPACKED_NODE_MODULES_DIR, "unpacked native node_modules directory");

  const koffiNodes = fs
    .readdirSync(UNPACKED_NODE_MODULES_DIR, { recursive: true })
    .filter((entry) => path.basename(String(entry)).toLowerCase() === "koffi.node");
  if (koffiNodes.length === 0) {
    fail(`No unpacked koffi.node native binary found under ${UNPACKED_NODE_MODULES_DIR}`);
  }
  console.log(
    `[verify-packaged-win] OK unpacked native addon: ${koffiNodes.join(", ")} present alongside app.asar.`,
  );

  const fuseAudit = await auditElectronFuses(EXE_PATH);
  if (!fuseAudit.ok) {
    fail(`Electron Fuses audit failed:\n- ${fuseAudit.violations.join("\n- ")}`);
  }
  console.log(
    `[verify-packaged-win] OK Electron Fuses audit passed (${Object.keys(fuseAudit.actual).length}/7 locked):`,
    JSON.stringify(fuseAudit.actual),
  );

  await runRunAsNodeProbe(EXE_PATH);

  if (verifyInstallers) {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    const version = String(pkg.version);
    const minBytes = 10 * 1024 * 1024;
    verifyPeHeaderAndSize(
      path.join(RELEASE_DIR, `OMP-Desktop-${version}-Setup-x64.exe`),
      minBytes,
      "NSIS Setup installer",
    );
    verifyPeHeaderAndSize(
      path.join(RELEASE_DIR, `OMP-Desktop-${version}-Portable-x64.exe`),
      minBytes,
      "Portable executable",
    );
  }

  console.log("[verify-packaged-win] ALL PACKAGED WINDOWS CHECKS PASSED.");
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
});
