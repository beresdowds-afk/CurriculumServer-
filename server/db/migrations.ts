import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from './postgres';
import { classifyDatabaseError, DatabaseFailure } from './postgres';

const ADVISORY_LOCK_KEY = 1_940_861_112;
const HISTORY_TABLE = 'control_plane.schema_migrations';
const MIGRATION_PATTERN = /^(\d{3,})_[a-z0-9_]+\.sql$/;
const SAFE_SQLSTATE_RE = /^[0-9A-Z]{5}$/;
const SAFE_PG_IDENT_RE = /^[a-zA-Z0-9_.$]{1,128}$/;
const SAFE_PG_POSITION_RE = /^\d{1,12}$/;

interface QueryExecutor {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>>;
}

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

type MigrationTransactionPhase = 'idle' | 'in_transaction' | 'committing' | 'committed';

/**
 * Extracts strictly allowlisted, credential-free PostgreSQL ErrorResponse metadata
 * (SQLSTATE and object identifiers). Never reads raw driver messages, query text,
 * detail/hint payloads, or connection strings so credentials and driver internals
 * can never escape into thrown errors or persisted migration history.
 */
function formatSafePostgresDiagnostics(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const candidate = error as Record<string, unknown>;
  const parts: string[] = [];

  if (typeof candidate.code === 'string' && SAFE_SQLSTATE_RE.test(candidate.code)) {
    parts.push(`SQLSTATE=${candidate.code}`);
  }
  const identFields: ReadonlyArray<readonly [string, string]> = [
    ['schema', 'schema'],
    ['table', 'table'],
    ['constraint', 'constraint'],
    ['column', 'column'],
    ['routine', 'routine']
  ];
  for (const [prop, label] of identFields) {
    const val = candidate[prop];
    if (typeof val === 'string' && SAFE_PG_IDENT_RE.test(val)) {
      parts.push(`${label}=${val}`);
    }
  }
  if (typeof candidate.position === 'string' && SAFE_PG_POSITION_RE.test(candidate.position)) {
    parts.push(`position=${candidate.position}`);
  } else if (typeof candidate.position === 'number' && Number.isInteger(candidate.position) && candidate.position >= 0) {
    parts.push(`position=${candidate.position}`);
  }

  return parts.length > 0 ? ` [${parts.join(' ')}]` : '';
}

function isConnectionClassFailure(error: unknown): boolean {
  const kind = classifyDatabaseError(error);
  return kind === 'unavailable' || kind === 'timeout' || kind === 'authentication';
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

async function ensureHistoryTable(executor: QueryExecutor): Promise<void> {
  await executor.query('CREATE SCHEMA IF NOT EXISTS control_plane');
  await executor.query(`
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

async function readHistory(executor: QueryExecutor): Promise<Map<number, { checksum: string; status: string }>> {
  const result = await executor.query<{ version: string; checksum: string; status: string }>(
    `SELECT version, checksum, status FROM ${HISTORY_TABLE}`
  );
  return new Map(result.rows.map(row => [
    Number(row.version),
    { checksum: row.checksum.trim(), status: row.status }
  ]));
}

async function recordFailedMigration(
  executor: QueryExecutor,
  migration: MigrationFile,
  startedAt: number,
  safeMessage: string
): Promise<void> {
  await executor.query(
    `INSERT INTO ${HISTORY_TABLE} (version, name, checksum, status, started_at, executed_at, duration_ms, error_message)
     VALUES ($1, $2, $3, 'failed', $4, now(), $5, $6)
     ON CONFLICT (version) DO UPDATE SET status = 'failed', started_at = EXCLUDED.started_at,
       executed_at = now(), duration_ms = EXCLUDED.duration_ms, error_message = EXCLUDED.error_message
     WHERE ${HISTORY_TABLE}.status <> 'applied'`,
    [migration.version, migration.name, migration.checksum, new Date(startedAt),
      Date.now() - startedAt, safeMessage]
  );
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

async function inspectMigrationsOnExecutor(
  executor: QueryExecutor,
  ordered: readonly MigrationFile[],
  options: InspectMigrationsOptions = {}
): Promise<MigrationStatus[]> {
  const historyExists = await executor.query<{ exists: boolean }>(
    `SELECT to_regclass('${HISTORY_TABLE}') IS NOT NULL AS exists`
  );
  const history = historyExists.rows[0]?.exists
    ? await readHistory(executor)
    : new Map<number, { checksum: string; status: string }>();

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

export async function inspectMigrations(
  pool: DatabasePool,
  migrations: MigrationFile[],
  options: InspectMigrationsOptions = {}
): Promise<MigrationStatus[]> {
  const ordered = orderMigrations(migrations);
  return inspectMigrationsOnExecutor(pool, ordered, options);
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
  if (options.dryRun) return inspectMigrationsOnExecutor(pool, ordered);

  let lockClient: DatabaseClient = await pool.connect();
  let locked = false;
  let released = false;
  let destroyClient = false;
  let primaryError: unknown;

  const acquireSessionLock = async (client: DatabaseClient): Promise<void> => {
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    locked = true;
  };

  const releaseCurrentClient = (destroy: boolean): void => {
    if (released) return;
    released = true;
    lockClient.release(destroy ? true : undefined);
  };

  try {
    await acquireSessionLock(lockClient);
    await ensureHistoryTable(lockClient);
    let history = await readHistory(lockClient);
    preflightMigrationHistory(ordered, history);

    for (let idx = 0; idx < ordered.length; idx += 1) {
      const migration = ordered[idx];
      const applied = history.get(migration.version);
      if (applied?.status === 'applied') {
        if (applied.checksum !== migration.checksum) {
          throw new DatabaseFailure('migration', `Checksum mismatch for applied migration ${migration.name}.`);
        }
        continue;
      }

      const startedAt = Date.now();
      let phase: MigrationTransactionPhase = 'idle';

      try {
        await lockClient.query('BEGIN');
        phase = 'in_transaction';
        await lockClient.query(
          `INSERT INTO ${HISTORY_TABLE} (version, name, checksum, status, started_at, executed_at, duration_ms, error_message)
           VALUES ($1, $2, $3, 'running', now(), NULL, NULL, NULL)
           ON CONFLICT (version) DO UPDATE SET
             name = EXCLUDED.name, checksum = EXCLUDED.checksum, status = 'running',
             started_at = now(), executed_at = NULL, duration_ms = NULL, error_message = NULL`,
          [migration.version, migration.name, migration.checksum]
        );
        await lockClient.query(migration.sql);
        await lockClient.query(
          `UPDATE ${HISTORY_TABLE}
           SET status = 'applied', executed_at = now(), duration_ms = $2
           WHERE version = $1`,
          [migration.version, Date.now() - startedAt]
        );
        phase = 'committing';
        await lockClient.query('COMMIT');
        phase = 'committed';
      } catch (migrationError: unknown) {
        const diag = formatSafePostgresDiagnostics(migrationError);

        if (phase === 'committing') {
          // Ambiguous COMMIT outcome:
          // 1. Destroy the uncertain socket immediately (freeing the connection slot even
          //    when PG_POOL_MAX=1 and letting PostgreSQL release any server-side session lock).
          // 2. Reconnect a fresh client AND reacquire the advisory lock BEFORE reading or
          //    writing schema_migrations or selecting any remaining migration.
          // 3. Under the reacquired lock, reload the COMPLETE migration history and re-run
          //    preflight so any migrations applied by a concurrent runner during the gap are
          //    observed and never replayed, and any checksum mismatch is caught immediately.
          // 4. Fail closed if reconnect, lock reacquisition, or history reload fails.
          destroyClient = true;
          locked = false;
          releaseCurrentClient(true);

          let recoveryClient: DatabaseClient | undefined;
          let recoveryLocked = false;
          let refreshedHistory: Map<number, { checksum: string; status: string }>;

          try {
            recoveryClient = await pool.connect();
            lockClient = recoveryClient;
            released = false;
            destroyClient = false;
            await acquireSessionLock(lockClient);
            recoveryLocked = true;
            refreshedHistory = await readHistory(lockClient);
          } catch (recoveryError: unknown) {
            if (recoveryClient && !released) {
              destroyClient = true;
              locked = recoveryLocked;
            }
            const recoveryDiag = formatSafePostgresDiagnostics(recoveryError);
            throw new DatabaseFailure(
              'migration',
              `Migration ${migration.name} failed with ambiguous COMMIT outcome${diag} and locked recovery could not verify history${recoveryDiag}; inspect control_plane.schema_migrations without exposing credentials before retrying.`
            );
          }

          // Replace in-memory snapshot with authoritative complete history loaded under lock
          // and validate every recorded migration before proceeding.
          history = refreshedHistory;
          preflightMigrationHistory(ordered, history);

          const recoveredRecord = history.get(migration.version);
          if (recoveredRecord?.status === 'applied') {
            if (recoveredRecord.checksum !== migration.checksum) {
              throw new DatabaseFailure(
                'migration',
                `Checksum mismatch for applied migration ${migration.name}.`
              );
            }
            continue;
          }

          const rolledBackMessage = `Migration ${migration.name} failed during COMMIT and did not persist${diag}; inspect PostgreSQL migration logs without exposing credentials.`;
          try {
            await recordFailedMigration(lockClient, migration, startedAt, rolledBackMessage);
          } catch (recordError: unknown) {
            if (isConnectionClassFailure(recordError)) {
              destroyClient = true;
            }
            // Preserve the primary migration failure.
          }
          throw new DatabaseFailure('migration', rolledBackMessage);
        }

        const safeMessage = `Migration ${migration.name} failed${diag}; inspect PostgreSQL migration logs without exposing credentials.`;
        let rollbackOk = phase === 'idle';

        if (phase === 'in_transaction') {
          try {
            await lockClient.query('ROLLBACK');
            phase = 'idle';
            rollbackOk = true;
          } catch {
            destroyClient = true;
            rollbackOk = false;
          }
        } else if (isConnectionClassFailure(migrationError)) {
          destroyClient = true;
        }

        if (rollbackOk && !destroyClient) {
          try {
            await recordFailedMigration(lockClient, migration, startedAt, safeMessage);
          } catch (recordError: unknown) {
            if (isConnectionClassFailure(recordError)) {
              destroyClient = true;
            }
            // Preserve the migration failure as the primary error.
          }
        }

        throw new DatabaseFailure('migration', safeMessage);
      }

      history.set(migration.version, { checksum: migration.checksum, status: 'applied' });
    }

    return await inspectMigrationsOnExecutor(lockClient, ordered);
  } catch (error: unknown) {
    primaryError = error;
    throw error;
  } finally {
    if (!released) {
      let unlockError: unknown;
      if (locked && !destroyClient) {
        try {
          await lockClient.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]);
          locked = false;
        } catch (err: unknown) {
          destroyClient = true;
          unlockError = err;
        }
      }
      releaseCurrentClient(destroyClient);
      if (unlockError && !primaryError) {
        throw new DatabaseFailure(
          'migration',
          `Migration advisory lock release failed${formatSafePostgresDiagnostics(unlockError)}; connection destroyed.`
        );
      }
    }
  }
}
