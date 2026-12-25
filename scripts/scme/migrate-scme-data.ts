/**
 * CS-SCME — Controlled SCME Data Migration & Reconciliation CLI
 *
 * Usage:
 *   npx tsx scripts/scme/migrate-scme-data.ts --inventory
 *   npx tsx scripts/scme/migrate-scme-data.ts --dry-run
 *   npx tsx scripts/scme/migrate-scme-data.ts --execute --write-freeze-confirmed
 *
 * Environment Variables (for --dry-run / --execute):
 *   SCME_SOURCE_DATABASE_URL  Read-only central Curriculum Server (Supabase) PostgreSQL 17 URL
 *   SCME_TARGET_DATABASE_URL  Dedicated SCME Cloud SQL PostgreSQL 17 migration URL (`curriculum_scme`)
 *
 * Security Invariants:
 *  - Refuses to write to Supabase/Supavisor, `curriculum_platform`, `postgres`, or shared Curriculum Flow DBs.
 *  - Refuses to execute live cutover unless `--write-freeze-confirmed` is explicitly passed.
 *  - Never modifies or deletes central Supabase source data.
 *  - Never prints database URLs, passwords, or secret values.
 */

import fs from 'node:fs';
import { Pool } from 'pg';
import {
  SCME_DATABASE_DEPENDENCY_INVENTORY,
  SCME_MIGRATION_TABLE_ALLOWLIST,
  executeControlledScmeDataMigration
} from '../../server/scme/scmeDataMigrationEngine';

const FORBIDDEN_TARGET_HOST_FRAGMENTS = ['supabase.co', 'supabase.com', 'pooler.supabase.com'];
const FORBIDDEN_TARGET_DBS = new Set(['curriculum_platform', 'postgres', 'template0', 'template1']);
const FORBIDDEN_TARGET_USERS = new Set(['scme_runtime_user', 'curriculum_runtime']);

function validateTargetDatabaseUrl(urlStr: string): { dbName: string } {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error('SCME_TARGET_DATABASE_URL is not a valid PostgreSQL connection URI.');
  }
  const host = parsed.hostname.toLowerCase();
  if (FORBIDDEN_TARGET_HOST_FRAGMENTS.some((f) => host.includes(f))) {
    throw new Error(
      'SCME_TARGET_PROHIBITED_SUPABASE: SCME_TARGET_DATABASE_URL must point to dedicated SCME Cloud SQL PostgreSQL 17, never Supabase/Supavisor.'
    );
  }
  const dbName = parsed.pathname.replace(/^\//, '').toLowerCase();
  if (!dbName || FORBIDDEN_TARGET_DBS.has(dbName)) {
    throw new Error(
      `SCME_TARGET_PROHIBITED_DATABASE: Target database '${dbName || '<unset>'}' is prohibited; dedicated SCME database 'curriculum_scme' is required.`
    );
  }
  const username = decodeURIComponent(parsed.username || '').toLowerCase();
  if (FORBIDDEN_TARGET_USERS.has(username)) {
    throw new Error(
      `SCME_TARGET_PROHIBITED_RUNTIME_USER: Data migration must use dedicated migration identity (e.g., scme_migrator), never runtime identity '${username}'.`
    );
  }
  return { dbName };
}

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const showInventory = args.includes('--inventory');
  const dryRun = args.includes('--dry-run');
  const execute = args.includes('--execute');
  const writeFreezeConfirmed = args.includes('--write-freeze-confirmed');
  const resumeFromTable = getArgValue(args, '--resume-from-table');
  const reportOut = getArgValue(args, '--report-out');

  if (showInventory) {
    console.log(
      JSON.stringify(
        {
          allowlistedTableCount: SCME_MIGRATION_TABLE_ALLOWLIST.length,
          allowlistedTablesInFkOrder: SCME_MIGRATION_TABLE_ALLOWLIST.map((t) => t.qualifiedName),
          dependencyInventory: SCME_DATABASE_DEPENDENCY_INVENTORY
        },
        null,
        2
      )
    );
    return;
  }

  if (!dryRun && !execute) {
    console.error(
      'Usage: npx tsx scripts/scme/migrate-scme-data.ts [--inventory | --dry-run | --execute --write-freeze-confirmed]'
    );
    process.exit(1);
  }

  const sourceUrl = process.env.SCME_SOURCE_DATABASE_URL?.trim();
  const targetUrl = process.env.SCME_TARGET_DATABASE_URL?.trim();
  if (!sourceUrl || !targetUrl) {
    console.error(
      'ERROR: Both SCME_SOURCE_DATABASE_URL and SCME_TARGET_DATABASE_URL are required.'
    );
    process.exit(1);
  }

  const { dbName: targetDbName } = validateTargetDatabaseUrl(targetUrl);
  const sourceIdentity =
    getArgValue(args, '--source-db-identity') ||
    process.env.SCME_SOURCE_DATABASE_IDENTITY ||
    'central-curriculum-server-supabase-pg17';
  const targetIdentity =
    getArgValue(args, '--target-db-identity') ||
    process.env.SCME_TARGET_DATABASE_IDENTITY ||
    `curriculum-scme-postgres/${targetDbName}`;

  const sourcePool = new Pool({ connectionString: sourceUrl, max: 2 });
  const targetPool = new Pool({ connectionString: targetUrl, max: 2 });

  try {
    const report = await executeControlledScmeDataMigration(sourcePool, targetPool, {
      mode: execute ? 'execute' : 'dry_run',
      writeFreezeConfirmed,
      sourceDatabaseIdentity: sourceIdentity,
      targetDatabaseIdentity: targetIdentity,
      resumeFromTable,
      previousCloudRunRevisionRef: process.env.SCME_PREVIOUS_REVISION_REF,
      previousRuntimeSecretRef: process.env.SCME_PREVIOUS_SECRET_REF
    });

    const json = JSON.stringify(report, null, 2);
    if (reportOut) {
      fs.writeFileSync(reportOut, `${json}\n`, 'utf8');
    }
    console.log(json);
    if (!report.reconciliationPassed) {
      process.exit(1);
    }
  } finally {
    await sourcePool.end();
    await targetPool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
