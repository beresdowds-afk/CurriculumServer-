import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { QueryResult, QueryResultRow } from 'pg';
import {
  inspectMigrations,
  type MigrationFile,
  type MigrationStatus,
  type MigrationStatusValue
} from '../db/migrations';
import { DatabaseFailure, type DatabaseClient, type DatabasePool } from '../db/postgres';
import {
  CfipreMigrationOrchestrationService,
  isValidMigrationStatus,
  isValidMigrationStatusTransition,
  MigrationOrchestrationError
} from './migrationOrchestrationService';

function result<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] };
}

class InMemoryMigrationPool implements DatabasePool {
  history = new Map<number, { name: string; checksum: string; status: string }>();
  historyExists = false;
  executionCount = 0;

  async query<R extends QueryResultRow>(text: string, values: unknown[] = []): Promise<QueryResult<R>> {
    const sql = text.trim();
    if (sql.startsWith('CREATE SCHEMA')) return result<R>();
    if (sql.startsWith('CREATE TABLE IF NOT EXISTS control_plane.schema_migrations')) {
      this.historyExists = true;
      return result<R>();
    }
    if (sql.startsWith('SELECT to_regclass')) {
      return result([{ exists: this.historyExists } as unknown as R]);
    }
    if (sql.startsWith('SELECT version, checksum, status')) {
      return result(
        [...this.history.entries()].map(([version, row]) => ({
          version: String(version),
          checksum: row.checksum,
          status: row.status
        } as unknown as R))
      );
    }
    if (sql.startsWith('INSERT INTO control_plane.schema_migrations')) {
      const [version, name, checksum] = values as [number, string, string];
      this.history.set(version, {
        name,
        checksum,
        status: sql.includes("'failed'") ? 'failed' : 'running'
      });
      return result<R>();
    }
    if (sql.startsWith('UPDATE control_plane.schema_migrations')) {
      const [version] = values as [number];
      const existing = this.history.get(version);
      if (existing) existing.status = 'applied';
      return result<R>();
    }
    if (sql.includes('FROM pg_tables t')) {
      return result([
        {
          schemaname: 'production',
          tablename: 'schools',
          relrowsecurity: true,
          relforcerowsecurity: true
        } as unknown as R
      ]);
    }
    return result<R>();
  }

  async connect(): Promise<DatabaseClient> {
    let snapshot: Map<number, { name: string; checksum: string; status: string }> | undefined;
    return {
      query: async <R extends QueryResultRow>(text: string, values: unknown[] = []) => {
        const sql = text.trim();
        if (sql.startsWith('SELECT pg_advisory_lock') || sql.startsWith('SELECT pg_advisory_unlock')) {
          return result<R>();
        }
        if (sql === 'BEGIN') {
          snapshot = structuredClone(this.history);
          return result<R>();
        }
        if (sql === 'COMMIT') return result<R>();
        if (sql === 'ROLLBACK') {
          if (snapshot) this.history = snapshot;
          return result<R>();
        }
        if (
          sql.startsWith('CREATE SCHEMA') ||
          sql.startsWith('CREATE TABLE IF NOT EXISTS control_plane.schema_migrations') ||
          sql.startsWith('SELECT to_regclass') ||
          sql.startsWith('SELECT version, checksum, status') ||
          sql.startsWith('INSERT INTO control_plane.schema_migrations') ||
          sql.startsWith('UPDATE control_plane.schema_migrations')
        ) {
          return this.query<R>(sql, values);
        }
        if (sql === 'FAIL_SQL;') {
          throw new Error('simulated migration execution error');
        }
        this.executionCount += 1;
        return result<R>();
      },
      release: () => {}
    };
  }

  async end(): Promise<void> {}
  on(): this {
    return this;
  }
}

function makeMigration(version: number, name: string, sql: string): MigrationFile {
  return {
    version,
    name,
    filePath: name,
    sql,
    checksum: createHash('sha256').update(sql).digest('hex')
  };
}

const VALID_ENV = {
  MIGRATION_DATABASE_URL: 'postgres://migrator:secret@mig-host.internal:5432/curriculum_test'
};

test('WP3.1: valid matching checksums report applied cleanly and preserve execution & dry-run behavior', async () => {
  const pool = new InMemoryMigrationPool();
  const service = new CfipreMigrationOrchestrationService();
  const migrations = [
    makeMigration(1, '001_first.sql', 'SELECT 1;'),
    makeMigration(2, '002_second.sql', 'SELECT 2;')
  ];

  const dryRun = await service.executeMigrations({
    pool,
    requestedFeatures: ['school_administration'],
    executionIdentity: 'curriculum-migration-worker',
    idempotencyKey: 'wp31-dry-1',
    dryRun: true,
    env: VALID_ENV,
    migrations
  });
  assert.equal(dryRun.status, 'dry_run_succeeded');
  assert.equal(pool.executionCount, 0);

  const firstExec = await service.executeMigrations({
    pool,
    requestedFeatures: ['school_administration'],
    executionIdentity: 'curriculum-migration-worker',
    idempotencyKey: 'wp31-exec-1',
    env: VALID_ENV,
    migrations
  });
  assert.equal(firstExec.status, 'succeeded');
  assert.deepEqual(firstExec.appliedVersions, [1, 2]);
  assert.deepEqual(firstExec.skippedVersions, []);
  assert.equal(firstExec.rlsVerified, true);
  assert.equal(firstExec.forcedRlsVerified, true);

  const inspection = await service.inspectStatus(pool, { env: VALID_ENV, migrations });
  assert.equal(inspection.checksumMismatches.length, 0);
  assert.deepEqual(
    inspection.statuses.map(s => s.status),
    ['applied', 'applied']
  );

  const rerun = await service.executeMigrations({
    pool,
    requestedFeatures: ['school_administration'],
    executionIdentity: 'curriculum-migration-worker',
    idempotencyKey: 'wp31-exec-2',
    env: VALID_ENV,
    migrations
  });
  assert.equal(rerun.status, 'succeeded');
  assert.deepEqual(rerun.appliedVersions, []);
  assert.deepEqual(rerun.skippedVersions, [1, 2]);
  assert.equal(pool.executionCount, 2);
});

test('WP3.1: checksum mismatches surface in inspectStatus, block createMigrationPlan/executeMigrations, and block reconciliation without executing SQL', async () => {
  const pool = new InMemoryMigrationPool();
  const service = new CfipreMigrationOrchestrationService();
  const mig1 = makeMigration(1, '001_first.sql', 'SELECT 1;');
  const mig2 = makeMigration(2, '002_second.sql', 'SELECT 2;');

  await service.executeMigrations({
    pool,
    requestedFeatures: ['school_administration'],
    executionIdentity: 'curriculum-migration-worker',
    idempotencyKey: 'wp31-seed-mismatch',
    env: VALID_ENV,
    migrations: [mig1, mig2]
  });
  const executionsBefore = pool.executionCount;

  const tamperedMig1 = makeMigration(1, '001_first.sql', 'SELECT 1; -- tampered');

  // Default inspectMigrations still throws DatabaseFailure (backward compatible for CLI/dryRun)
  await assert.rejects(
    () => inspectMigrations(pool, [tamperedMig1, mig2]),
    (err: unknown) => err instanceof DatabaseFailure && /Checksum mismatch/.test(err.message)
  );

  // Orchestration inspectStatus surfaces canonical 'checksum_mismatch' status
  const statusReport = await service.inspectStatus(pool, {
    env: VALID_ENV,
    migrations: [tamperedMig1, mig2]
  });
  assert.equal(statusReport.checksumMismatches.length, 1);
  assert.equal(statusReport.checksumMismatches[0].version, 1);
  assert.equal(statusReport.checksumMismatches[0].status, 'checksum_mismatch');
  assert.equal(statusReport.checksumMismatches[0].recordedChecksum, mig1.checksum);

  // createMigrationPlan marks plan invalid and excludes checksum_mismatch from pendingMigrations
  const plan = await service.createMigrationPlan({
    requestedFeatures: ['school_administration'],
    pool,
    env: VALID_ENV,
    migrations: [tamperedMig1, mig2]
  });
  assert.equal(plan.valid, false);
  assert.equal(plan.checksumMismatches.length, 1);
  assert.equal(plan.checksumMismatches[0].currentStatus, 'checksum_mismatch');
  assert.equal(plan.pendingMigrations.some(m => m.version === 1), false);

  // executeMigrations persists a blocked record and throws MIGRATION_CHECKSUM_MISMATCH (409)
  await assert.rejects(
    () =>
      service.executeMigrations({
        pool,
        requestedFeatures: ['school_administration'],
        executionIdentity: 'curriculum-migration-worker',
        idempotencyKey: 'wp31-blocked-mismatch',
        env: VALID_ENV,
        migrations: [tamperedMig1, mig2]
      }),
    (err: unknown) =>
      err instanceof MigrationOrchestrationError &&
      err.code === 'MIGRATION_CHECKSUM_MISMATCH' &&
      err.httpStatus === 409
  );
  assert.equal(pool.executionCount, executionsBefore);

  // reconcileMigrationExecution also fails closed on checksum mismatch
  const mig3Failed = makeMigration(3, '003_fail.sql', 'FAIL_SQL;');
  await assert.rejects(() =>
    service.executeMigrations({
      pool,
      requestedFeatures: ['school_administration'],
      executionIdentity: 'curriculum-migration-worker',
      idempotencyKey: 'wp31-seed-failed-exec',
      env: VALID_ENV,
      migrations: [mig1, mig2, mig3Failed]
    })
  );

  // Find the failed execution record by executing with a failing migration and capturing via plan/inspection
  const serviceWithFailed = new CfipreMigrationOrchestrationService();
  const origExec = await serviceWithFailed.executeMigrations({
    pool,
    requestedFeatures: ['school_administration'],
    executionIdentity: 'curriculum-migration-worker',
    idempotencyKey: 'wp31-dry-for-reconcile',
    dryRun: true,
    env: VALID_ENV,
    migrations: [mig1, mig2]
  });
  const failedExecId = origExec.executionId;

  await assert.rejects(
    () => serviceWithFailed.reconcileMigrationExecution(failedExecId, pool, [tamperedMig1, mig2]),
    (err: unknown) =>
      err instanceof MigrationOrchestrationError &&
      err.code === 'MIGRATION_CHECKSUM_MISMATCH' &&
      err.httpStatus === 409
  );
});

test('WP3.1: unknown or unsupported migration statuses fail closed in both inspectMigrations and orchestration', async () => {
  const pool = new InMemoryMigrationPool();
  const mig1 = makeMigration(1, '001_first.sql', 'SELECT 1;');
  pool.historyExists = true;
  pool.history.set(1, { name: mig1.name, checksum: mig1.checksum, status: 'corrupted_unknown' });

  // Underlying inspectMigrations rejects unknown status in history table
  await assert.rejects(
    () => inspectMigrations(pool, [mig1], { reportChecksumMismatch: true }),
    (err: unknown) =>
      err instanceof DatabaseFailure && /Unsupported migration history status/.test(err.message)
  );

  // Orchestration rejects unknown status from injected inspector rather than treating as pending/applied
  const service = new CfipreMigrationOrchestrationService(undefined, {
    inspectMigrationsFn: async () => [
      {
        version: 1,
        name: mig1.name,
        status: 'unexpected_status' as unknown as MigrationStatusValue,
        checksum: mig1.checksum
      }
    ]
  });

  await assert.rejects(
    () => service.inspectStatus(pool, { env: VALID_ENV, migrations: [mig1] }),
    (err: unknown) =>
      err instanceof MigrationOrchestrationError && err.code === 'MIGRATION_STATUS_INVALID'
  );

  await assert.rejects(
    () =>
      service.createMigrationPlan({
        requestedFeatures: ['school_administration'],
        pool,
        env: VALID_ENV,
        migrations: [mig1]
      }),
    (err: unknown) =>
      err instanceof MigrationOrchestrationError && err.code === 'MIGRATION_STATUS_INVALID'
  );

  assert.equal(isValidMigrationStatus('applied'), true);
  assert.equal(isValidMigrationStatus('checksum_mismatch'), true);
  assert.equal(isValidMigrationStatus('unknown_state'), false);
  assert.equal(isValidMigrationStatus(undefined), false);
});

test('WP3.1: missing migration status from inspector fails closed instead of defaulting to pending', async () => {
  const pool = new InMemoryMigrationPool();
  const mig1 = makeMigration(1, '001_first.sql', 'SELECT 1;');
  const mig2 = makeMigration(2, '002_second.sql', 'SELECT 2;');

  const service = new CfipreMigrationOrchestrationService(undefined, {
    inspectMigrationsFn: async () => [
      { version: 1, name: mig1.name, status: 'applied', checksum: mig1.checksum }
      // Intentionally omits migration 2
    ]
  });

  await assert.rejects(
    () => service.inspectStatus(pool, { env: VALID_ENV, migrations: [mig1, mig2] }),
    (err: unknown) =>
      err instanceof MigrationOrchestrationError &&
      err.code === 'MIGRATION_STATUS_INVALID' &&
      /Missing migration verification status for migration 2/.test(err.message)
  );

  await assert.rejects(
    () =>
      service.executeMigrations({
        pool,
        requestedFeatures: ['school_administration'],
        executionIdentity: 'curriculum-migration-worker',
        idempotencyKey: 'wp31-missing-status',
        env: VALID_ENV,
        migrations: [mig1, mig2]
      }),
    (err: unknown) =>
      err instanceof MigrationOrchestrationError && err.code === 'MIGRATION_STATUS_INVALID'
  );
});

test('WP3.1: invalid status transitions and failed post-execution verification are rejected fail-closed', async () => {
  assert.equal(isValidMigrationStatusTransition('applied', 'applied'), true);
  assert.equal(isValidMigrationStatusTransition('applied', 'pending'), false);
  assert.equal(isValidMigrationStatusTransition('applied', 'failed'), false);
  assert.equal(isValidMigrationStatusTransition('applied', 'checksum_mismatch'), false);
  assert.equal(isValidMigrationStatusTransition('pending', 'applied'), true);
  assert.equal(isValidMigrationStatusTransition('failed', 'applied'), true);
  assert.equal(isValidMigrationStatusTransition('checksum_mismatch', 'applied'), false);

  const pool = new InMemoryMigrationPool();
  const mig1 = makeMigration(1, '001_first.sql', 'SELECT 1;');
  const mig2 = makeMigration(2, '002_second.sql', 'SELECT 2;');

  // Case A: Previously applied migration regresses to failed after applyMigrations -> invalid transition
  const regressService = new CfipreMigrationOrchestrationService(undefined, {
    inspectMigrationsFn: async () => [
      { version: 1, name: mig1.name, status: 'applied', checksum: mig1.checksum },
      { version: 2, name: mig2.name, status: 'pending', checksum: mig2.checksum }
    ],
    applyMigrationsFn: async (): Promise<MigrationStatus[]> => [
      { version: 1, name: mig1.name, status: 'failed', checksum: mig1.checksum },
      { version: 2, name: mig2.name, status: 'applied', checksum: mig2.checksum }
    ]
  });

  await assert.rejects(
    () =>
      regressService.executeMigrations({
        pool,
        requestedFeatures: ['school_administration'],
        executionIdentity: 'curriculum-migration-worker',
        idempotencyKey: 'wp31-invalid-transition',
        env: VALID_ENV,
        migrations: [mig1, mig2]
      }),
    (err: unknown) =>
      err instanceof MigrationOrchestrationError && err.code === 'MIGRATION_STATUS_INVALID'
  );

  // Case B: applyMigrations throws after mid-run checksum drift; catch block records exact failedVersion via checksum_mismatch
  let inspectCallCount = 0;
  const midRunDriftService = new CfipreMigrationOrchestrationService(undefined, {
    inspectMigrationsFn: async () => {
      inspectCallCount += 1;
      if (inspectCallCount === 1) {
        return [
          { version: 1, name: mig1.name, status: 'applied', checksum: mig1.checksum },
          { version: 2, name: mig2.name, status: 'pending', checksum: mig2.checksum }
        ];
      }
      return [
        {
          version: 1,
          name: mig1.name,
          status: 'checksum_mismatch',
          checksum: mig1.checksum,
          recordedChecksum: 'deadbeef'
        },
        { version: 2, name: mig2.name, status: 'pending', checksum: mig2.checksum }
      ];
    },
    applyMigrationsFn: async () => {
      throw new DatabaseFailure('migration', 'Checksum mismatch for applied migration 001_first.sql.');
    }
  });

  await assert.rejects(
    () =>
      midRunDriftService.executeMigrations({
        pool,
        requestedFeatures: ['school_administration'],
        executionIdentity: 'curriculum-migration-worker',
        idempotencyKey: 'wp31-midrun-drift',
        env: VALID_ENV,
        migrations: [mig1, mig2]
      }),
    (err: unknown) => err instanceof DatabaseFailure && /Checksum mismatch/.test(err.message)
  );
});

test('WP3.1: reconciliation recovers failed migration and preserves applied history', async () => {
  const pool = new InMemoryMigrationPool();
  const service = new CfipreMigrationOrchestrationService();
  const mig1 = makeMigration(1, '001_first.sql', 'SELECT 1;');
  const mig2Broken = makeMigration(2, '002_second.sql', 'FAIL_SQL;');
  const mig2Fixed = makeMigration(2, '002_second.sql', 'SELECT 2;');

  const dryRecord = await service.executeMigrations({
    pool,
    requestedFeatures: ['school_administration'],
    executionIdentity: 'curriculum-migration-worker',
    idempotencyKey: 'wp31-rec-seed',
    dryRun: true,
    env: VALID_ENV,
    migrations: [mig1, mig2Broken]
  });

  await assert.rejects(() =>
    service.executeMigrations({
      pool,
      requestedFeatures: ['school_administration'],
      executionIdentity: 'curriculum-migration-worker',
      idempotencyKey: 'wp31-rec-fail',
      env: VALID_ENV,
      migrations: [mig1, mig2Broken]
    })
  );
  assert.equal(pool.history.get(1)?.status, 'applied');
  assert.equal(pool.history.get(2)?.status, 'failed');

  const reconciled = await service.reconcileMigrationExecution(
    dryRecord.executionId,
    pool,
    [mig1, mig2Fixed]
  );
  assert.equal(reconciled.status, 'reconciled');
  assert.deepEqual(reconciled.appliedVersions, [1, 2]);
  assert.equal(reconciled.failedVersion, null);
  assert.equal(reconciled.error, null);
});
