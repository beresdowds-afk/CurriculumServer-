/**
 * CS-SCME — Dedicated Standalone Cloud SQL PostgreSQL 17 Migration Runner & Ledger
 *
 * Manages the SCME-only schema migration chain under `src/db/scme-migrations/`
 * and the dedicated ledger table `control_plane.scme_schema_migrations` on the
 * dedicated SCME Cloud SQL PostgreSQL 17 database (`curriculum_scme`).
 *
 * Security & Governance Invariants:
 *  - Completely decoupled from central Curriculum Server migrations (`src/db/migrations/001..096`).
 *  - Historical central migration files are NEVER modified.
 *  - Rejects duplicate versions, non-contiguous numbering, checksum drift, and failed/incomplete prior migrations.
 *  - Rejects Supabase-only extensions/roles (`anon`, `authenticated`, `auth.users`, `supabase_admin`)
 *    and rejects runtime role privilege escalation (`SUPERUSER`, `BYPASSRLS`).
 *  - Never logs database URLs, passwords, or `CONTROL_PLANE_SECRET`.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabasePool } from '../db/postgres';
import { inTransaction } from '../db/postgres';

import { STANDALONE_SCME_MIGRATION_MANIFEST } from '../../packages/shared-types/src/canonicalMigrationRegistry';

export const SCME_MIGRATION_LEDGER_TABLE = 'control_plane.scme_schema_migrations';
export const REQUIRED_STANDALONE_SCME_MIGRATIONS: readonly number[] = Object.freeze([1, 2, 3, 4, 5, 6, 7]);

export interface ScmeMigrationFile {
  readonly version: number;
  readonly filename: string;
  readonly fullPath: string;
  readonly sql: string;
  readonly checksumSha256: string;
}

export interface ScmeMigrationLedgerEntry {
  readonly version: number;
  readonly filename: string;
  readonly checksumSha256: string;
  readonly status: 'running' | 'applied' | 'failed';
  readonly executedAt: string;
  readonly durationMs: number;
  readonly errorDetail: string | null;
  readonly databaseIdentity: string;
  readonly releaseCommitSha: string;
}

export interface ScmeMigrationStaticValidationResult {
  readonly valid: boolean;
  readonly migrationsDir: string;
  readonly count: number;
  readonly versions: readonly number[];
  readonly checksums: Readonly<Record<string, string>>;
  readonly errors: readonly string[];
}

export interface ScmeMigrationExecutionReport {
  readonly databaseIdentity: string;
  readonly releaseCommitSha: string;
  readonly totalMigrations: number;
  readonly newlyAppliedVersions: readonly number[];
  readonly skippedAlreadyAppliedVersions: readonly number[];
  readonly authorizationContextKeyBootstrapped: boolean;
  readonly ledgerEntries: readonly ScmeMigrationLedgerEntry[];
}

export interface ScmeMigrationStatusReport {
  readonly ledgerPresent: boolean;
  readonly expectedVersions: readonly number[];
  readonly appliedVersions: readonly number[];
  readonly pendingVersions: readonly number[];
  readonly failedVersions: readonly number[];
  readonly checksumMismatches: readonly {
    readonly version: number;
    readonly filename: string;
    readonly expectedChecksum: string;
    readonly recordedChecksum: string;
  }[];
  readonly completeAndValid: boolean;
}

const MIGRATION_FILE_RE = /^(\d{3})_([a-z0-9_]+)\.sql$/;

const FORBIDDEN_SCME_SQL_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: 'supabase_auth_schema', pattern: /\bauth\.(?:users|uid|jwt|role)\b/i },
  { name: 'supabase_storage_schema', pattern: /\bstorage\.(?:objects|buckets)\b/i },
  { name: 'supabase_api_role_grant', pattern: /\bGRANT\b[^;]*\bTO\s+(?:anon|authenticated)\b/i },
  { name: 'central_platform_table_creation', pattern: /\bCREATE\s+TABLE\b[^;]*\b(?:production\.(?:users|tenants|memberships|permissions|central_textbooks)|billing\.|curriculum_flow\.|school_finance\.)/i },
  { name: 'runtime_bypassrls_grant', pattern: /\bALTER\s+ROLE\s+scme_runtime_user\b[^;]*\b(?:SUPERUSER|BYPASSRLS|CREATEDB|CREATEROLE)\b/i },
  { name: 'nested_transaction_control', pattern: /^\s*(?:BEGIN|COMMIT)\s*;/im }
];

export function computeSqlSha256(sql: string): string {
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

export function resolveScmeMigrationsDir(repoRoot = process.cwd()): string {
  return path.join(repoRoot, 'src', 'db', 'scme-migrations');
}

export function loadScmeMigrations(migrationsDir = resolveScmeMigrationsDir()): ScmeMigrationFile[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`SCME migrations directory not found: ${migrationsDir}`);
  }
  const entries = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const seenVersions = new Set<number>();
  const files: ScmeMigrationFile[] = [];

  for (const filename of entries) {
    const match = MIGRATION_FILE_RE.exec(filename);
    if (!match) {
      throw new Error(
        `Invalid SCME migration filename '${filename}'; expected NNN_snake_case_name.sql.`
      );
    }
    const version = Number(match[1]);
    if (seenVersions.has(version)) {
      throw new Error(`Duplicate SCME migration version detected: ${version} (${filename}).`);
    }
    seenVersions.add(version);
    const fullPath = path.join(migrationsDir, filename);
    const sql = fs.readFileSync(fullPath, 'utf8');
    if (!sql.trim()) {
      throw new Error(`SCME migration file '${filename}' is empty.`);
    }
    files.push({
      version,
      filename,
      fullPath,
      sql,
      checksumSha256: computeSqlSha256(sql)
    });
  }

  return files.sort((a, b) => a.version - b.version);
}

export function validateScmeMigrationChainStatic(
  migrationsDir = resolveScmeMigrationsDir()
): ScmeMigrationStaticValidationResult {
  const errors: string[] = [];
  const checksums: Record<string, string> = {};
  let files: ScmeMigrationFile[] = [];

  try {
    files = loadScmeMigrations(migrationsDir);
  } catch (err) {
    return {
      valid: false,
      migrationsDir,
      count: 0,
      versions: [],
      checksums,
      errors: [err instanceof Error ? err.message : String(err)]
    };
  }

  if (files.length === 0) {
    errors.push('SCME migration directory contains zero SQL migration files.');
  }

  // Enforce contiguous 1..N ordering
  for (let i = 0; i < files.length; i++) {
    const expectedVersion = i + 1;
    const f = files[i];
    checksums[f.filename] = f.checksumSha256;
    if (f.version !== expectedVersion) {
      errors.push(
        `Non-contiguous SCME migration version: expected ${expectedVersion}, found ${f.version} (${f.filename}).`
      );
    }
    for (const rule of FORBIDDEN_SCME_SQL_PATTERNS) {
      if (rule.pattern.test(f.sql)) {
        errors.push(`SCME migration '${f.filename}' violated forbidden SQL rule '${rule.name}'.`);
      }
    }
  }

  for (const reqVer of REQUIRED_STANDALONE_SCME_MIGRATIONS) {
    if (!files.some((f) => f.version === reqVer)) {
      errors.push(`Missing required standalone SCME migration version ${reqVer}.`);
    }
  }

  // Confirm all 14 SCME-owned tables and ledger table are declared across the chain
  const combinedSql = files.map((f) => f.sql).join('\n');
  const requiredTables = [
    'control_plane.scme_schema_migrations',
    'control_plane.authorization_context_keys',
    'control_plane.scme_credential_owners',
    'control_plane.scme_rotation_policies',
    'control_plane.scme_integrations',
    'control_plane.scme_credentials',
    'control_plane.scme_credential_versions',
    'control_plane.scme_access_policies',
    'control_plane.scme_lifecycle_operations',
    'control_plane.scme_approvals',
    'control_plane.scme_credential_dependencies',
    'control_plane.scme_security_alerts',
    'control_plane.scme_access_events',
    'control_plane.scme_encrypted_envelopes',
    'control_plane.scme_persistence_outbox',
    'control_plane.scme_dependency_access_dedup',
    'control_plane.scme_school_payment_credentials',
    'control_plane.scme_school_payment_credential_versions',
    'control_plane.scme_school_payment_webhook_secrets',
    'control_plane.scme_school_payment_credential_audit',
    'control_plane.scme_school_payment_access_policies',
    'control_plane.scme_school_payment_assertion_jti_replay'
  ];
  for (const table of requiredTables) {
    if (!combinedSql.includes(table)) {
      errors.push(`SCME standalone migration chain is missing table definition for '${table}'.`);
    }
  }

  // Reconcile disk SCME migrations against STANDALONE_SCME_MIGRATION_MANIFEST
  for (const entry of STANDALONE_SCME_MIGRATION_MANIFEST) {
    const matched = files.find((f) => f.version === entry.version);
    if (!matched) {
      errors.push(`Standalone SCME manifest entry v${entry.version} (${entry.filename}) is missing on disk.`);
    } else if (matched.filename !== entry.filename) {
      errors.push(`Standalone SCME manifest filename mismatch at v${entry.version}: expected '${entry.filename}', found '${matched.filename}'.`);
    }
  }
  if (files.length !== STANDALONE_SCME_MIGRATION_MANIFEST.length) {
    errors.push(
      `Standalone SCME migration count (${files.length}) diverges from STANDALONE_SCME_MIGRATION_MANIFEST (${STANDALONE_SCME_MIGRATION_MANIFEST.length}).`
    );
  }

  return {
    valid: errors.length === 0,
    migrationsDir,
    count: files.length,
    versions: files.map((f) => f.version),
    checksums,
    errors
  };
}

async function ensureScmeLedgerTable(pool: DatabasePool): Promise<void> {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS control_plane;
    CREATE TABLE IF NOT EXISTS control_plane.scme_schema_migrations (
      version            INTEGER PRIMARY KEY CHECK (version >= 1),
      filename           TEXT NOT NULL UNIQUE,
      checksum_sha256    TEXT NOT NULL CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$'),
      status             TEXT NOT NULL CHECK (status IN ('running', 'applied', 'failed')),
      executed_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      duration_ms        INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
      error_detail       TEXT,
      database_identity  TEXT NOT NULL,
      release_commit_sha TEXT NOT NULL,
      applied_by         TEXT NOT NULL DEFAULT current_user
    );
  `);
}

export async function inspectScmeMigrationStatus(
  pool: DatabasePool,
  migrationsDir = resolveScmeMigrationsDir()
): Promise<ScmeMigrationStatusReport> {
  const files = loadScmeMigrations(migrationsDir);
  const expectedVersions = files.map((f) => f.version);

  const presentRes = await pool.query<{ present: boolean }>(
    `SELECT to_regclass('control_plane.scme_schema_migrations') IS NOT NULL AS present`
  );
  if (!presentRes.rows[0]?.present) {
    return {
      ledgerPresent: false,
      expectedVersions,
      appliedVersions: [],
      pendingVersions: expectedVersions,
      failedVersions: [],
      checksumMismatches: [],
      completeAndValid: false
    };
  }

  const rowsRes = await pool.query<{
    version: number;
    filename: string;
    checksum_sha256: string;
    status: 'running' | 'applied' | 'failed';
  }>(
    `SELECT version, filename, checksum_sha256, status
     FROM control_plane.scme_schema_migrations
     ORDER BY version ASC`
  );

  const byVersion = new Map(rowsRes.rows.map((r) => [Number(r.version), r]));
  const appliedVersions: number[] = [];
  const pendingVersions: number[] = [];
  const failedVersions: number[] = [];
  const checksumMismatches: {
    version: number;
    filename: string;
    expectedChecksum: string;
    recordedChecksum: string;
  }[] = [];

  for (const file of files) {
    const rec = byVersion.get(file.version);
    if (!rec) {
      pendingVersions.push(file.version);
      continue;
    }
    if (rec.status !== 'applied') {
      failedVersions.push(file.version);
    } else {
      appliedVersions.push(file.version);
    }
    if (rec.checksum_sha256 !== file.checksumSha256) {
      checksumMismatches.push({
        version: file.version,
        filename: file.filename,
        expectedChecksum: file.checksumSha256,
        recordedChecksum: rec.checksum_sha256
      });
    }
  }

  return {
    ledgerPresent: true,
    expectedVersions,
    appliedVersions,
    pendingVersions,
    failedVersions,
    checksumMismatches,
    completeAndValid:
      pendingVersions.length === 0 &&
      failedVersions.length === 0 &&
      checksumMismatches.length === 0
  };
}

export async function applyScmeMigrations(
  pool: DatabasePool,
  options: {
    readonly migrationsDir?: string;
    readonly databaseIdentity: string;
    readonly releaseCommitSha: string;
    readonly authorizationContextSecret?: string | null;
  }
): Promise<ScmeMigrationExecutionReport> {
  const migrationsDir = options.migrationsDir ?? resolveScmeMigrationsDir();
  const staticCheck = validateScmeMigrationChainStatic(migrationsDir);
  if (!staticCheck.valid) {
    throw new Error(
      `SCME_MIGRATION_STATIC_VALIDATION_FAILED: ${staticCheck.errors.join('; ')}`
    );
  }
  const files = loadScmeMigrations(migrationsDir);

  await ensureScmeLedgerTable(pool);

  const existingRes = await pool.query<{
    version: number;
    filename: string;
    checksum_sha256: string;
    status: 'running' | 'applied' | 'failed';
    executed_at: string;
    duration_ms: number;
    error_detail: string | null;
    database_identity: string;
    release_commit_sha: string;
  }>(
    `SELECT version, filename, checksum_sha256, status, executed_at, duration_ms,
            error_detail, database_identity, release_commit_sha
     FROM control_plane.scme_schema_migrations
     ORDER BY version ASC`
  );

  const existingByVersion = new Map(existingRes.rows.map((r) => [Number(r.version), r]));
  const newlyAppliedVersions: number[] = [];
  const skippedAlreadyAppliedVersions: number[] = [];

  for (const file of files) {
    const existing = existingByVersion.get(file.version);
    if (existing) {
      if (existing.status !== 'applied') {
        throw new Error(
          `SCME_MIGRATION_INCOMPLETE_OR_FAILED: Version ${file.version} (${existing.filename}) has status '${existing.status}'. Resolve and reconcile before re-running.`
        );
      }
      if (existing.checksum_sha256 !== file.checksumSha256) {
        throw new Error(
          `SCME_MIGRATION_CHECKSUM_MISMATCH: Version ${file.version} (${file.filename}) expected checksum ${file.checksumSha256}, ledger recorded ${existing.checksum_sha256}. Historical migrations must never be rewritten.`
        );
      }
      if (existing.filename !== file.filename) {
        throw new Error(
          `SCME_MIGRATION_FILENAME_DRIFT: Version ${file.version} expected '${file.filename}', ledger recorded '${existing.filename}'.`
        );
      }
      skippedAlreadyAppliedVersions.push(file.version);
      continue;
    }

    const startedAt = Date.now();
    try {
      await inTransaction(pool, async (client) => {
        await client.query(file.sql);
        const durationMs = Math.max(0, Date.now() - startedAt);
        await client.query(
          `INSERT INTO control_plane.scme_schema_migrations (
             version, filename, checksum_sha256, status, executed_at,
             duration_ms, error_detail, database_identity, release_commit_sha
           ) VALUES ($1, $2, $3, 'applied', now(), $4, NULL, $5, $6)`,
          [
            file.version,
            file.filename,
            file.checksumSha256,
            durationMs,
            options.databaseIdentity,
            options.releaseCommitSha
          ]
        );
      });
      newlyAppliedVersions.push(file.version);
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const safeError = err instanceof Error ? err.message.slice(0, 300) : 'Migration execution failed';
      await pool.query(
        `INSERT INTO control_plane.scme_schema_migrations (
           version, filename, checksum_sha256, status, executed_at,
           duration_ms, error_detail, database_identity, release_commit_sha
         ) VALUES ($1, $2, $3, 'failed', now(), $4, $5, $6, $7)
         ON CONFLICT (version) DO UPDATE SET
           status = 'failed',
           duration_ms = EXCLUDED.duration_ms,
           error_detail = EXCLUDED.error_detail,
           executed_at = now()`,
        [
          file.version,
          file.filename,
          file.checksumSha256,
          durationMs,
          safeError,
          options.databaseIdentity,
          options.releaseCommitSha
        ]
      );
      throw new Error(
        `SCME_MIGRATION_EXECUTION_FAILED (version=${file.version}, file=${file.filename}): ${safeError}`
      );
    }
  }

  let authorizationContextKeyBootstrapped = false;
  const ctxSecret = options.authorizationContextSecret?.trim();
  if (ctxSecret && ctxSecret.length >= 32) {
    await pool.query(
      `INSERT INTO control_plane.authorization_context_keys (key_name, key_value, rotated_at)
       VALUES ('authorization_context', convert_to($1, 'UTF8'), now())
       ON CONFLICT (key_name) DO UPDATE SET
         key_value = EXCLUDED.key_value,
         rotated_at = now()`,
      [ctxSecret]
    );
    authorizationContextKeyBootstrapped = true;
  }

  const finalLedger = await pool.query<{
    version: number;
    filename: string;
    checksum_sha256: string;
    status: 'running' | 'applied' | 'failed';
    executed_at: string;
    duration_ms: number;
    error_detail: string | null;
    database_identity: string;
    release_commit_sha: string;
  }>(
    `SELECT version, filename, checksum_sha256, status, executed_at, duration_ms,
            error_detail, database_identity, release_commit_sha
     FROM control_plane.scme_schema_migrations
     ORDER BY version ASC`
  );

  return {
    databaseIdentity: options.databaseIdentity,
    releaseCommitSha: options.releaseCommitSha,
    totalMigrations: files.length,
    newlyAppliedVersions,
    skippedAlreadyAppliedVersions,
    authorizationContextKeyBootstrapped,
    ledgerEntries: finalLedger.rows.map((r) => ({
      version: Number(r.version),
      filename: String(r.filename),
      checksumSha256: String(r.checksum_sha256),
      status: r.status,
      executedAt: String(r.executed_at),
      durationMs: Number(r.duration_ms),
      errorDetail: r.error_detail ? String(r.error_detail) : null,
      databaseIdentity: String(r.database_identity),
      releaseCommitSha: String(r.release_commit_sha)
    }))
  };
}
