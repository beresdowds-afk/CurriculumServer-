#!/usr/bin/env tsx
/**
 * CS-IIME 15-Step Google Cloud Build Connectivity Diagnostic CLI (Section 13).
 *
 * Usage:
 *   npx tsx scripts/cloudbuild/test-cloud-build-connectivity.ts --mode=live
 *   npx tsx scripts/cloudbuild/test-cloud-build-connectivity.ts --mode=mocked
 *
 * Defaults to `--mode=live`, which uses a dedicated NON-MUTATING validation build
 * and honestly reports `NOT_TESTED` when Google Cloud ADC/OIDC credentials are unavailable.
 */

import { runCloudBuildConnectivitySuite } from '../../server/csiime/cloudBuildConnectivitySuite';

async function main() {
  const modeArg = process.argv.find((a) => a.startsWith('--mode='))?.split('=')[1] ?? 'live';
  const mode = modeArg === 'mocked' || modeArg === 'mocked_contract' ? 'mocked_contract' : 'live';

  const report = await runCloudBuildConnectivitySuite({ mode });
  console.log(JSON.stringify(report, null, 2));

  if (report.overallStatus === 'FAIL') {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
