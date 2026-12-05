const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const FUSE_NAME_TO_BUILDER_KEY = {
  RunAsNode: "runAsNode",
  EnableCookieEncryption: "enableCookieEncryption",
  EnableNodeOptionsEnvironmentVariable: "enableNodeOptionsEnvironmentVariable",
  EnableNodeCliInspectArguments: "enableNodeCliInspectArguments",
  EnableEmbeddedAsarIntegrityValidation: "enableEmbeddedAsarIntegrityValidation",
  OnlyLoadAppFromAsar: "onlyLoadAppFromAsar",
  GrantFileProtocolExtraPrivileges: "grantFileProtocolExtraPrivileges",
};

/**
 * electron-builder afterPack hook:
 * Runs right before electron-builder's native doAddElectronFuses() step.
 * Enforces parity between electron-builder.yml electronFuses and scripts/fuses-policy.mjs,
 * and confirms app.asar + unpacked native koffi binaries exist before installer packaging.
 */
exports.default = async function afterPackFuses(context) {
  if (context.electronPlatformName !== "win32") {
    return;
  }

  const policyUrl = pathToFileURL(path.join(__dirname, "fuses-policy.mjs")).href;
  const { REQUIRED_FUSE_ENTRIES, validateFusePolicyConfig } = await import(policyUrl);

  const policyCheck = validateFusePolicyConfig();
  if (!policyCheck.ok) {
    throw new Error(
      `[after-pack-fuses] Fuse policy config invalid:\n- ${policyCheck.errors.join("\n- ")}`,
    );
  }

  const configuredFuses = context.packager.config.electronFuses;
  if (!configuredFuses || typeof configuredFuses !== "object") {
    throw new Error(
      "[after-pack-fuses] electron-builder.yml must declare electronFuses matching scripts/fuses-policy.mjs.",
    );
  }

  const mismatches = [];
  for (const entry of REQUIRED_FUSE_ENTRIES) {
    const key = FUSE_NAME_TO_BUILDER_KEY[entry.name];
    if (!key) {
      mismatches.push(`Unmapped required fuse policy entry: ${entry.name}`);
      continue;
    }
    if (configuredFuses[key] !== entry.expected) {
      mismatches.push(
        `electronFuses.${key}: expected ${String(entry.expected)}, got ${String(configuredFuses[key])}`,
      );
    }
  }
  if (mismatches.length > 0) {
    throw new Error(
      `[after-pack-fuses] electron-builder.yml electronFuses drifted from scripts/fuses-policy.mjs:\n- ${mismatches.join("\n- ")}`,
    );
  }

  const appOutDir = context.appOutDir;
  const exePath = path.join(appOutDir, `${context.packager.appInfo.productFilename}.exe`);
  const asarPath = path.join(appOutDir, "resources", "app.asar");
  const unpackedNodeModules = path.join(appOutDir, "resources", "app.asar.unpacked", "node_modules");

  for (const [label, target] of [
    ["packaged executable", exePath],
    ["app.asar", asarPath],
    ["unpacked node_modules directory", unpackedNodeModules],
  ]) {
    if (!fs.existsSync(target)) {
      throw new Error(`[after-pack-fuses] Missing ${label}: ${target}`);
    }
  }

  const koffiNodes = fs
    .readdirSync(unpackedNodeModules, { recursive: true })
    .filter((entry) => path.basename(String(entry)).toLowerCase() === "koffi.node");
  if (koffiNodes.length === 0) {
    throw new Error(
      `[after-pack-fuses] Missing unpacked koffi.node binary under ${unpackedNodeModules}`,
    );
  }

  console.log(
    `[after-pack-fuses] Verified electronFuses parity (${REQUIRED_FUSE_ENTRIES.length}/7) and unpacked koffi.node (${koffiNodes.join(", ")}) for ${path.basename(exePath)}.`,
  );
};
