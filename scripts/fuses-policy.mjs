import fs from "node:fs";
import {
  flipFuses,
  FuseState,
  FuseV1Options,
  FuseVersion,
  getCurrentFuseWire,
} from "@electron/fuses";

/**
 * Locked Electron Fuse v1 security policy per docs/decisions/packaging-and-fuses.md.
 */
export const REQUIRED_ELECTRON_FUSES = {
  version: FuseVersion.V1,
  resetAdHocDarwinSignature: false,
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableCookieEncryption]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
  [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
};

export const REQUIRED_FUSE_ENTRIES = [
  { name: "RunAsNode", option: FuseV1Options.RunAsNode, expected: false },
  { name: "EnableCookieEncryption", option: FuseV1Options.EnableCookieEncryption, expected: true },
  {
    name: "EnableNodeOptionsEnvironmentVariable",
    option: FuseV1Options.EnableNodeOptionsEnvironmentVariable,
    expected: false,
  },
  {
    name: "EnableNodeCliInspectArguments",
    option: FuseV1Options.EnableNodeCliInspectArguments,
    expected: false,
  },
  {
    name: "EnableEmbeddedAsarIntegrityValidation",
    option: FuseV1Options.EnableEmbeddedAsarIntegrityValidation,
    expected: true,
  },
  { name: "OnlyLoadAppFromAsar", option: FuseV1Options.OnlyLoadAppFromAsar, expected: true },
  {
    name: "GrantFileProtocolExtraPrivileges",
    option: FuseV1Options.GrantFileProtocolExtraPrivileges,
    expected: false,
  },
];

export function validateFusePolicyConfig() {
  const errors = [];
  if (REQUIRED_ELECTRON_FUSES.version !== FuseVersion.V1) {
    errors.push("REQUIRED_ELECTRON_FUSES.version must be FuseVersion.V1.");
  }
  for (const entry of REQUIRED_FUSE_ENTRIES) {
    if (REQUIRED_ELECTRON_FUSES[entry.option] !== entry.expected) {
      errors.push(
        `Fuse policy drift for ${entry.name}: expected ${String(entry.expected)}, got ${String(REQUIRED_ELECTRON_FUSES[entry.option])}.`,
      );
    }
  }
  return { ok: errors.length === 0, errors };
}

export async function applyElectronFuses(binaryPath) {
  if (!fs.existsSync(binaryPath)) {
    throw new Error(`Electron binary not found for fuse flipping: ${binaryPath}`);
  }
  await flipFuses(binaryPath, REQUIRED_ELECTRON_FUSES);
}

export async function auditElectronFuses(binaryPath) {
  if (!fs.existsSync(binaryPath)) {
    return {
      ok: false,
      violations: [`Electron binary not found: ${binaryPath}`],
      actual: {},
    };
  }
  const wire = await getCurrentFuseWire(binaryPath);
  const violations = [];
  const actual = {};

  for (const entry of REQUIRED_FUSE_ENTRIES) {
    const rawState = wire[entry.option];
    const isEnabled = rawState === FuseState.ENABLE;
    const isDisabled = rawState === FuseState.DISABLE;
    actual[entry.name] = isEnabled ? true : isDisabled ? false : `state(${String(rawState)})`;

    const expectedState = entry.expected ? FuseState.ENABLE : FuseState.DISABLE;
    if (rawState !== expectedState) {
      violations.push(
        `${entry.name}: expected ${entry.expected ? "ENABLE" : "DISABLE"}, observed ${String(actual[entry.name])}`,
      );
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    actual,
  };
}
