#!/usr/bin/env tsx
/**
 * Curriculum Server — Machine-Enforced Production Readiness Gate CLI.
 *
 * Usage:
 *   npx tsx scripts/governance/evaluate-production-readiness-gate.ts
 *   npx tsx scripts/governance/evaluate-production-readiness-gate.ts --write-json docs/production-readiness/production-readiness-gate-result.json
 *   npx tsx scripts/governance/evaluate-production-readiness-gate.ts --commit-sha <40-hex-sha>
 *   npx tsx scripts/governance/evaluate-production-readiness-gate.ts --strict-production
 *
 * By default exits 0 when repository structural gates pass (even while overallProductionVerdict
 * is NOT_READY and repositoryExecutionVerified is false), exits 1 if ANY repository gate FAILS,
 * and exits 2 if `--strict-production` is passed while productionReady=false.
 */

import fs from 'node:fs';
import path from 'node:path';
import { evaluateProductionReadinessGate } from '../../server/verification/productionReadinessGate';

function readArgValue(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx < 0 || idx + 1 >= args.length) return null;
  return args[idx + 1] ?? null;
}

function main() {
  const args = process.argv.slice(2);
  const writePath = readArgValue(args, '--write-json');
  const commitSha =
    readArgValue(args, '--commit-sha') ??
    process.env.BUILD_COMMIT_SHA ??
    process.env.COMMIT_SHA ??
    null;
  const strictProduction = args.includes('--strict-production');

  const result = evaluateProductionReadinessGate({
    workspaceRoot: process.cwd(),
    executionVerification: {
      evaluatedCommitSha: commitSha
    }
  });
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
