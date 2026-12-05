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

function killWindowsProcessTree(child) {
  if (child.pid) {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      return;
    } catch {
      // Fall through if process already exited
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // ignore if already exited
  }
}

function cleanupTempDir(dirPath) {
  try {
    fs.rmSync(dirPath, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 200,
    });
  } catch {
    // Best-effort cleanup if Windows AV holds a transient handle
  }
}

function assertNoFatalStartupErrors(stderr, contextLabel) {
  const forbidden = [
    "Failed to find file integrity info",
    "archive_win.cc",
    "Failed to load URL",
    "ERR_FILE_NOT_FOUND",
    "UnhandledPromiseRejection",
  ];
  for (const needle of forbidden) {
    if (stderr.includes(needle)) {
      fail(`${contextLabel} emitted fatal startup error (${needle}):\n${stderr.trim()}`);
    }
  }
}

async function runSpawnedPackagedProbe(exePath, spawnArgs, extraEnv, timeoutMs) {
  const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-pack-probe-"));
  let stdout = "";
  let stderr = "";
  let timedOut = false;

  try {
    await new Promise((resolve, reject) => {
      const child = spawn(exePath, spawnArgs, {
        env: {
          ...process.env,
          ...extraEnv,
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

      const timer = setTimeout(() => {
        timedOut = true;
        killWindowsProcessTree(child);
        finish();
      }, timeoutMs);
    });
  } finally {
    cleanupTempDir(tempUserData);
  }

  return { stdout, stderr, timedOut };
}

async function runRunAsNodeProbe(exePath) {
  const { stdout, stderr } = await runSpawnedPackagedProbe(
    exePath,
    ["-e", "console.log('RUN_AS_NODE_LEAK')"],
    { ELECTRON_RUN_AS_NODE: "1" },
    2500,
  );

  if (stdout.includes("RUN_AS_NODE_LEAK")) {
    fail("Packaged binary executed JS via ELECTRON_RUN_AS_NODE=1 (RunAsNode fuse is NOT locked).");
  }
  assertNoFatalStartupErrors(stderr, "RunAsNode probe");
  console.log(
    "[verify-packaged-win] OK runtime probe: ELECTRON_RUN_AS_NODE=1 blocked and zero ASAR/load errors.",
  );
}

async function runPackagedUiSmokeProbe(exePath) {
  const { stdout, stderr, timedOut } = await runSpawnedPackagedProbe(
    exePath,
    [],
    { OMP_DESKTOP_SMOKE_EXIT: "1" },
    15000,
  );

  assertNoFatalStartupErrors(stderr, "Packaged UI smoke probe");

  const marker = "OMP_DESKTOP_PACKAGED_SMOKE_JSON:";
  const line = stdout
    .split(/\r?\n/)
    .find((entry) => entry.includes(marker));

  if (!line) {
    fail(
      `Packaged UI smoke probe did not emit ${marker} (timedOut=${String(timedOut)}).\nSTDOUT:\n${stdout.trim()}\nSTDERR:\n${stderr.trim()}`,
    );
  }

  let payload;
  try {
    payload = JSON.parse(line.slice(line.indexOf(marker) + marker.length));
  } catch (err) {
    fail(`Failed to parse packaged UI smoke JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  const failures = [];
  if (payload.ok !== true) failures.push("payload.ok !== true");
  if (payload.url !== "omp-shell://app/index.html") failures.push(`unexpected url=${String(payload.url)}`);
  if (payload.hasBridge !== true) failures.push("preload window.ompDesktop bridge missing");
  if (!(payload.stylesheetsCount >= 1)) failures.push(`stylesheetsCount=${String(payload.stylesheetsCount)}`);
  if (!(payload.chatItemsCount >= 1)) failures.push(`chatItemsCount=${String(payload.chatItemsCount)}`);
  if (payload.hasOpenFolderBtn !== true) failures.push("open-folder-btn missing");
  if (payload.hasRuntimeBadge !== true) failures.push("runtime-badge missing");
  if (payload.hasComposerInput !== true) failures.push("composer-input missing");
  if (Array.isArray(payload.loadFailures) && payload.loadFailures.length > 0) {
    failures.push(`loadFailures=${JSON.stringify(payload.loadFailures)}`);
  }
  if (Array.isArray(payload.consoleErrors) && payload.consoleErrors.length > 0) {
    failures.push(`consoleErrors=${JSON.stringify(payload.consoleErrors)}`);
  }

  if (failures.length > 0) {
    fail(`Packaged UI smoke probe failed:\n- ${failures.join("\n- ")}\nPayload: ${JSON.stringify(payload)}`);
  }

  console.log(
    `[verify-packaged-win] OK packaged UI smoke probe: loaded ${payload.url} (bridge=${String(payload.hasBridge)}, stylesheets=${payload.stylesheetsCount}, chats=${payload.chatItemsCount}, errors=0).`,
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
  await runPackagedUiSmokeProbe(EXE_PATH);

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
