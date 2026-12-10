#!/usr/bin/env npx tsx
/**
 * Priority 3 (P3.6) — Machine-Readable 15-Check Production Readiness CLI.
 *
 * Exit codes:
 *   0 = READY_FOR_PRODUCTION (15/15 PASS, 0 FAIL, 0 BLOCKED, 0 NOT_VERIFIED)
 *   1 = BLOCKED_SECURITY_OR_INTEGRITY_FAILURE (>= 1 FAIL or BLOCKED)
 *   2 = NOT_VERIFIED_FOR_PRODUCTION (0 FAIL/BLOCKED, >= 1 NOT_VERIFIED)
 */

import { postgresRuntime } from '../server/db/postgres';
import { evaluateP3ProductionReadiness } from '../server/security/p3ProductionReadiness';

async function main(): Promise<void> {
  const jsonOnly = process.argv.includes('--json');
  const report = await evaluateP3ProductionReadiness({
    repoRoot: process.cwd(),
    env: process.env,
    pool: postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
    postgresConfigured: postgresRuntime.configured,
    postgresConfigError: postgresRuntime.configurationFailureKind
  });

  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`=== Priority 3 Production Readiness Assessment (${report.overallStatus}) ===`);
    console.log(
      `Summary: total=${report.summary.total} PASS=${report.summary.passed} FAIL=${report.summary.failed} BLOCKED=${report.summary.blocked} NOT_VERIFIED=${report.summary.notVerified}`
    );
    console.log('');
    for (const check of report.checks) {
      console.log(`[${check.status.padEnd(12)}] ${check.checkId} ${check.name} (${check.affectedService})`);
      console.log(`  Evidence   : ${check.evidence}`);
      if (check.failureReason) {
        console.log(`  Reason     : ${check.failureReason}`);
      }
      if (check.recommendedRemediation && check.recommendedRemediation !== 'None') {
        console.log(`  Remediation: ${check.recommendedRemediation}`);
      }
    }
    console.log('\n--- JSON ---');
    console.log(JSON.stringify(report, null, 2));
  }

  if (report.overallStatus === 'BLOCKED_SECURITY_OR_INTEGRITY_FAILURE') {
    process.exitCode = 1;
  } else if (report.overallStatus === 'NOT_VERIFIED_FOR_PRODUCTION') {
    process.exitCode = 2;
  }
}

main()
  .catch(err => {
    console.error(err instanceof Error ? err.message : 'Readiness evaluation failed.');
    process.exitCode = 1;
  })
  .finally(async () => {
    await postgresRuntime.close();
  });
