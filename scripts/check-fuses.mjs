import path from "node:path";
import { auditElectronFuses, validateFusePolicyConfig } from "./fuses-policy.mjs";

function parseArgs(argv) {
  let policyOnly = false;
  let binaryPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--policy-only") {
      policyOnly = true;
    } else if (argv[i] === "--binary" && argv[i + 1]) {
      binaryPath = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { policyOnly, binaryPath };
}

async function main() {
  const { policyOnly, binaryPath } = parseArgs(process.argv.slice(2));
  const policyCheck = validateFusePolicyConfig();
  if (!policyCheck.ok) {
    console.error("Electron Fuses policy check failed:");
    for (const err of policyCheck.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  if (policyOnly || !binaryPath) {
    console.log("Electron Fuses policy check passed (7 locked FuseV1Options verified).");
    return;
  }

  const audit = await auditElectronFuses(binaryPath);
  if (!audit.ok) {
    console.error(`Electron Fuses binary audit failed for ${binaryPath}:`);
    for (const v of audit.violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  console.log(`Electron Fuses binary audit passed for ${binaryPath} (all 7 locked fuses verified).`);
}

await main();
