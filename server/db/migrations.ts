import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseClient, DatabasePool } from './postgres';
import { DatabaseFailure, inTransaction } from './postgres';

const ADVISORY_LOCK_KEY = 1_940_861_112;
const HISTORY_TABLE = 'control_plane.schema_migrations';
const MIGRATION_PATTERN = /^(\d{3,})_[a-z0-9_]+\.sql$/;

export interface MigrationFile {
  version: number;
  name: string;
  filePath: string;
  checksum: string;
  sql: string;
}

export type MigrationStatusValue = 'pending' | 'applied' | 'failed' | 'checksum_mismatch';

export interface MigrationStatus {
  version: number;
  name: string;
  status: MigrationStatusValue;
  checksum: string;
  recordedChecksum?: string;
}

function orderMigrations<T extends { version: number }>(migrations: T[]): T[] {
  const ordered = [...migrations].sort((left, right) => left.version - right.version);
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index - 1].version === ordered[index].version) {
      throw new DatabaseFailure('migration', `Duplicate migration version ${ordered[index].version}.`);
    }
  }
  return ordered;
}

export async function discoverMigrations(directory: string): Promise<MigrationFile[]> {
  const { readdir } = await import('node:fs/promises');
  const entries = orderMigrations((await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile())
    .flatMap(entry => {
      const match = MIGRATION_PATTERN.exec(entry.name);
      if (!match) return [];
      return [{ version: Number(match[1]), name: entry.name, filePath: path.join(directory, entry.name) }];
    }));
  return Promise.all(entries.map(async entry => {
    const sql = await readFile(entry.filePath, 'utf8');
    return {
      ...entry,
      sql,
      checksum: createHash('sha256').update(sql).digest('hex')
    };
  }));
}

async function ensureHistoryTable(pool: DatabasePool): Promise<void> {
  await pool.query('CREATE SCHEMA IF NOT EXISTS control_plane');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${HISTORY_TABLE} (
      version BIGINT PRIMARY KEY,
      name TEXT NOT NULL,
      checksum CHAR(64) NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'applied', 'failed')),
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      executed_at TIMESTAMPTZ,
      duration_ms BIGINT,
      error_message TEXT
    )
  `);
}

async function readHistory(pool: DatabasePool): Promise<Map<number, { checksum: string; status: string }>> {
  const result = await pool.query<{ version: string; checksum: string; status: string }>(
    `SELECT version, checksum, status FROM ${HISTORY_TABLE}`
  );
  return new Map(result.rows.map(row => [
    Number(row.version),
    { checksum: row.checksum.trim(), status: row.status }
  ]));
}

export type Migration060Status =
  | 'not_present'
  | 'present_not_applied'
  | 'applied_checksum_mismatch'
  | 'applied_verified'
  | 'blocked_by_earlier_migration';

export interface MigrationChecksumMismatch {
  version: number;
  name: string;
  recordedChecksum: string;
  fileChecksum: string;
}

export interface MigrationIntegrityReport {
  migrationFilesAvailable: boolean;
  migrationCount: number;
  highestVersion: number;
  historyTableAvailable: boolean;
  checksumValid: boolean;
  checksumMismatches: MigrationChecksumMismatch[];
  appliedCount: number;
  pendingVersions: number[];
  failedVersions: number[];
  migration060Status: Migration060Status;
  migration060FileChecksum: string | null;
  migrationsCurrent: boolean;
}

export async function inspectLocalMigrationFiles(directory: string): Promise<{
  available: boolean;
  count: number;
  highestVersion: number;
  versions: number[];
  migration060Present: boolean;
  migration060Checksum: string | null;
  error?: string;
}> {
  try {
    const migrations = await discoverMigrations(directory);
    const m060 = migrations.find(m => m.version === 60) ?? null;
    return {
      available: migrations.length > 0,
      count: migrations.length,
      highestVersion: migrations.length > 0 ? migrations[migrations.length - 1].version : 0,
      versions: migrations.map(m => m.version),
      migration060Present: Boolean(m060),
      migration060Checksum: m060?.checksum ?? null
    };
  } catch (err: unknown) {
    return {
      available: false,
      count: 0,
      highestVersion: 0,
      versions: [],
      migration060Present: false,
      migration060Checksum: null,
      error: err instanceof Error ? err.message : 'Unable to discover migration files.'
    };
  }
}

export async function inspectMigrationIntegrity(
  pool: DatabasePool,
  migrations: MigrationFile[]
): Promise<MigrationIntegrityReport> {
  const ordered = orderMigrations(migrations);
  const historyExists = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('${HISTORY_TABLE}') IS NOT NULL AS exists`
  );
  const historyTableAvailable = historyExists.rows[0]?.exists === true;
  const history = historyTableAvailable ? await readHistory(pool) : new Map();

  const checksumMismatches: MigrationChecksumMismatch[] = [];
  const pendingVersions: number[] = [];
  const failedVersions: number[] = [];
  let appliedCount = 0;

  for (const migration of ordered) {
    const record = history.get(migration.version);
    if (record?.status === 'applied') {
      if (record.checksum !== migration.checksum) {
        checksumMismatches.push({
          version: migration.version,
          name: migration.name,
          recordedChecksum: record.checksum,
          fileChecksum: migration.checksum
        });
      } else {
        appliedCount += 1;
      }
    } else if (record?.status === 'failed') {
      failedVersions.push(migration.version);
    } else {
      pendingVersions.push(migration.version);
    }
  }

  const m060 = ordered.find(m => m.version === 60) ?? null;
  let migration060Status: Migration060Status = 'not_present';
  if (m060) {
    const rec060 = history.get(60);
    if (rec060?.status === 'applied') {
      migration060Status =
        rec060.checksum === m060.checksum ? 'applied_verified' : 'applied_checksum_mismatch';
    } else {
      const blockedByEarlier = ordered
        .filter(m => m.version < 60)
        .some(earlier => {
          const rec = history.get(earlier.version);
          return !rec || rec.status !== 'applied' || rec.checksum !== earlier.checksum;
        });
      migration060Status = blockedByEarlier
        ? 'blocked_by_earlier_migration'
        : 'present_not_applied';
    }
  }

  const checksumValid = checksumMismatches.length === 0;
  const migrationsCurrent =
    ordered.length > 0 &&
    checksumValid &&
    pendingVersions.length === 0 &&
    failedVersions.length === 0;

  return {
    migrationFilesAvailable: ordered.length > 0,
    migrationCount: ordered.length,
    highestVersion: ordered.length > 0 ? ordered[ordered.length - 1].version : 0,
    historyTableAvailable,
    checksumValid,
    checksumMismatches,
    appliedCount,
    pendingVersions,
    failedVersions,
    migration060Status,
    migration060FileChecksum: m060?.checksum ?? null,
    migrationsCurrent
  };
}

export interface InspectMigrationsOptions {
  reportChecksumMismatch?: boolean;
}

export async function inspectMigrations(
  pool: DatabasePool,
  migrations: MigrationFile[],
  options: InspectMigrationsOptions = {}
): Promise<MigrationStatus[]> {
  const ordered = orderMigrations(migrations);
  const historyExists = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('${HISTORY_TABLE}') IS NOT NULL AS exists`
  );
  const history = historyExists.rows[0]?.exists ? await readHistory(pool) : new Map<number, { checksum: string; status: string }>();
  return ordered.map(migration => {
    const applied = history.get(migration.version);
    if (!applied) {
      return {
        version: migration.version,
        name: migration.name,
        status: 'pending',
        checksum: migration.checksum
      };
    }

    if (applied.status === 'applied') {
      if (applied.checksum !== migration.checksum) {
        if (options.reportChecksumMismatch) {
          return {
            version: migration.version,
            name: migration.name,
            status: 'checksum_mismatch',
            checksum: migration.checksum,
            recordedChecksum: applied.checksum
          };
        }
        throw new DatabaseFailure('migration', `Checksum mismatch for applied migration ${migration.name}.`);
      }
      return {
        version: migration.version,
        name: migration.name,
        status: 'applied',
        checksum: migration.checksum
      };
    }

    if (applied.status === 'failed') {
      return {
        version: migration.version,
        name: migration.name,
        status: 'failed',
        checksum: migration.checksum
      };
    }

    if (applied.status === 'running' || applied.status === 'pending') {
      return {
        version: migration.version,
        name: migration.name,
        status: 'pending',
        checksum: migration.checksum
      };
    }

    throw new DatabaseFailure(
      'migration',
      `Unsupported migration history status '${String(applied.status)}' for migration ${migration.name}.`
    );
  });
}

function preflightMigrationHistory(
  ordered: readonly MigrationFile[],
  history: ReadonlyMap<number, { checksum: string; status: string }>
): void {
  for (const migration of ordered) {
    const recorded = history.get(migration.version);
    if (!recorded) {
      continue;
    }
    if (recorded.status === 'applied') {
      if (recorded.checksum !== migration.checksum) {
        throw new DatabaseFailure('migration', `Checksum mismatch for applied migration ${migration.name}.`);
      }
      continue;
    }
    if (recorded.status === 'failed' || recorded.status === 'running' || recorded.status === 'pending') {
      continue;
    }
    throw new DatabaseFailure(
      'migration',
      `Unsupported migration history status '${String(recorded.status)}' for migration ${migration.name}.`
    );
  }
}

export async function applyMigrations(
  pool: DatabasePool,
  migrations: MigrationFile[],
  options: { dryRun?: boolean } = {}
): Promise<MigrationStatus[]> {
  const ordered = orderMigrations(migrations);
  if (options.dryRun) return inspectMigrations(pool, ordered);
  const lockClient: DatabaseClient = await pool.connect();
  let locked = false;
  try {
    await lockClient.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    locked = true;
    await ensureHistoryTable(pool);
    const history = await readHistory(pool);
    preflightMigrationHistory(ordered, history);
    for (const migration of ordered) {
      const applied = history.get(migration.version);
      if (applied?.status === 'applied') {
        if (applied.checksum !== migration.checksum) {
          throw new DatabaseFailure('migration', `Checksum mismatch for applied migration ${migration.name}.`);
        }
        continue;
      }

      const startedAt = Date.now();
      try {
        await inTransaction(pool, async client => {
          await client.query(
            `INSERT INTO ${HISTORY_TABLE} (version, name, checksum, status, started_at, executed_at, duration_ms, error_message)
             VALUES ($1, $2, $3, 'running', now(), NULL, NULL, NULL)
             ON CONFLICT (version) DO UPDATE SET
               name = EXCLUDED.name, checksum = EXCLUDED.checksum, status = 'running',
               started_at = now(), executed_at = NULL, duration_ms = NULL, error_message = NULL`,
            [migration.version, migration.name, migration.checksum]
          );
          await client.query(migration.sql);
          await client.query(
            `UPDATE ${HISTORY_TABLE}
             SET status = 'applied', executed_at = now(), duration_ms = $2
             WHERE version = $1`,
            [migration.version, Date.now() - startedAt]
          );
        });
      } catch {
        const safeMessage = `Migration ${migration.name} failed; inspect PostgreSQL migration logs without exposing credentials.`;
        try {
          await pool.query(
            `INSERT INTO ${HISTORY_TABLE} (version, name, checksum, status, started_at, executed_at, duration_ms, error_message)
             VALUES ($1, $2, $3, 'failed', $4, now(), $5, $6)
             ON CONFLICT (version) DO UPDATE SET status = 'failed', started_at = EXCLUDED.started_at,
               executed_at = now(), duration_ms = EXCLUDED.duration_ms, error_message = EXCLUDED.error_message`,
            [migration.version, migration.name, migration.checksum, new Date(startedAt),
              Date.now() - startedAt, safeMessage]
          );
        } catch {
          // Preserve the migration failure as the primary error.
        }
        throw new DatabaseFailure('migration', safeMessage);
      }
      history.set(migration.version, { checksum: migration.checksum, status: 'applied' });
    }
    return inspectMigrations(pool, ordered);
  } finally {
    if (locked) {
      try {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]);
      } finally {
        lockClient.release();
      }
    } else {
      lockClient.release();
    }
  }
}
