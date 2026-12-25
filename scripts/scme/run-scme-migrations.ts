/**
 * CLI for Dedicated SCME Cloud SQL PostgreSQL 17 Schema Migrations
 *
 * Usage:
 *   npx tsx scripts/scme/run-scme-migrations.ts --verify-static
 *   npx tsx scripts/scme/run-scme-migrations.ts --status
 *   npx tsx scripts/scme/run-scme-migrations.ts --apply
 *
 * Security Invariants:
 *  - Requires dedicated `SCME_MIGRATION_DATABASE_URL` (never `DATABASE_URL` runtime credential).
 *  - Unconditionally rejects Supabase endpoints (`*.supabase.co`, `*.pooler.supabase.com`, port `6543`).
 *  - Unconditionally rejects central/shared database names (`curriculum_platform`, `postgres`).
 *  - Never logs connection URLs, passwords, or `CONTROL_PLANE_SECRET`.
 */

import { PostgresRuntime, isSupabaseDirectHostname, isSupabaseHostname, isSupabasePoolerHostname } from '../../server/db/postgres';
import {
  applyScmeMigrations,
  inspectScmeMigrationStatus,
  validateScmeMigrationChainStatic
} from '../../server/scme/scmeMigrationRunner';

function assertDedicatedScmeMigrationUrl(rawUrl: string): { databaseIdentity: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('SCME_MIGRATION_DATABASE_URL is malformed.');
  }
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port || '5432';
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, '')).trim().toLowerCase();
  const user = decodeURIComponent(parsed.username || '').trim().toLowerCase();

  if (isSupabaseHostname(host) || isSupabasePoolerHostname(host) || isSupabaseDirectHostname(host) || port === '6543') {
    throw new Error('Refusing to run standalone SCME migrations against Supabase or Supavisor.');
  }
  if (!dbName || dbName === 'curriculum_platform' || dbName === 'postgres') {
    throw new Error(`Refusing to run standalone SCME migrations against non-SCME database '${dbName}'.`);
  }
  if (user === 'scme_runtime_user' || user === 'curriculum_runtime') {
    throw new Error(`Refusing to run SCME schema migrations using runtime identity '${user}'; use dedicated scme_migrator.`);
  }
  return {
    databaseIdentity: `${process.env.SCME_CLOUD_SQL_INSTANCE || host}/${dbName}`
  };
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  if (args.has('--verify-static') || args.size === 0) {
    const result = validateScmeMigrationChainStatic();
    console.log(JSON.stringify(result, null, 2));
    if (!result.valid) process.exit(1);
    if (args.has('--verify-static') && !args.has('--status') && !args.has('--apply')) {
      return;
    }
  }

  const migrationUrl = process.env.SCME_MIGRATION_DATABASE_URL?.trim();
  if (!migrationUrl) {
    console.error('ERROR: SCME_MIGRATION_DATABASE_URL is required for --status or --apply.');
    process.exit(1);
  }

  const { databaseIdentity } = assertDedicatedScmeMigrationUrl(migrationUrl);
  const runtime = new PostgresRuntime({
    ...process.env,
    DATABASE_URL: migrationUrl,
    DATABASE_PROVIDER: process.env.SCME_MIGRATION_PROVIDER || 'cloud_sql_postgres',
    DATABASE_POOL_MODE: 'direct',
    PG_POOL_MAX: '2'
  });
  if (!runtime.configured) {
    console.error(`ERROR: Failed to configure SCME migration pool (${runtime.configurationFailureKind}).`);
    process.exit(1);
  }

  try {
    const pool = runtime.getPool();
    if (args.has('--apply')) {
      const report = await applyScmeMigrations(pool, {
        databaseIdentity,
        releaseCommitSha: process.env.BUILD_COMMIT_SHA || process.env.COMMIT_SHA || 'local',
        authorizationContextSecret: process.env.CONTROL_PLANE_SECRET || null
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    const status = await inspectScmeMigrationStatus(pool);
    console.log(JSON.stringify(status, null, 2));
    if (!status.completeAndValid) {
      process.exit(1);
    }
  } finally {
    await runtime.close();
  }
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
