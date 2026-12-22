#!/usr/bin/env tsx
/**
 * Curriculum Server — Machine-Enforced Production Readiness Gate CLI.
 *
 * Usage:
 *   npx tsx scripts/governance/evaluate-production-readiness-gate.ts
 *   npx tsx scripts/governance/evaluate-production-readiness-gate.ts --write-json docs/production-readiness/production-readiness-gate-result.json
 *   npx tsx scripts/governance/evaluate-production-readiness-gate.ts --strict-production
 *
 * By default exits 0 when repository gates pass (even while overallProductionVerdict is NOT_READY),
 * and exits 1 if ANY repository gate FAILS or if `--strict-production` is passed while productionReady=false.
 */

import fs from 'node:fs';
import path from 'node:path';
import { evaluateProductionReadinessGate } from '../../server/verification/productionReadinessGate';

function main() {
  const args = process.argv.slice(2);
  const writeIdx = args.indexOf('--write-json');
  const writePath = writeIdx >= 0 ? args[writeIdx + 1] : null;
  const strictProduction = args.includes('--strict-production');

  const result = evaluateProductionReadinessGate({ workspaceRoot: process.cwd() });
  const serialized = JSON.stringify(result, null, 2) + '\n';

  if (writePath) {
    const absTarget = path.resolve(process.cwd(), writePath);
    if (!absTarget.startsWith(path.resolve(process.cwd()) + path.sep)) {
      throw new Error('Refusing to write gate output outside workspace root.');
    }
    fs.mkdirSync(path.dirname(absTarget), { recursive: true });
    fs.writeFileSync(absTarget, serialized, 'utf8');
  }

  process.stdout.write(serialized);

  if (!result.repositoryReady) {
    process.exitCode = 1;
    return;
  }
  if (strictProduction && !result.productionReady) {
    process.exitCode = 2;
  }
}

main();
