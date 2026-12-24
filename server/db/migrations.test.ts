import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { QueryResult, QueryResultRow } from 'pg';
import {
  applyMigrations,
  discoverMigrations,
  inspectMigrations,
  type MigrationFile
} from './migrations';
import { DatabaseFailure, type DatabaseClient, type DatabasePool } from './postgres';

function result<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] };
}

class MigrationMemoryPool implements DatabasePool {
  history = new Map<number, { name: string; checksum: string; status: string; errorMessage?: string }>();
  executionCount = 0;
  executedSql: string[] = [];
  lockAcquisitions = 0;
  lockReleases = 0;
  activeLocks = 0;
  clientReleases = 0;
  destroyedClients = 0;
  activeConnections = 0;
  maxConcurrentConnections = 0;
  maxConnections = Infinity;
  historyExists = false;
  failRollback = false;
  failUnlock = false;
  failCommitMode: 'none' | 'committed_on_server' | 'rolled_back_on_server' | 'probe_unreachable' = 'none';
  private commitFailureTriggered = false;
  private lockTail: Promise<void> = Promise.resolve();

  async query<R extends QueryResultRow>(text: string, values: unknown[] = []): Promise<QueryResult<R>> {
    if (this.activeConnections >= this.maxConnections) {
      throw new Error('POOL_DEADLOCK_SIMULATED: pool.query requested while all connections are checked out');
    }
    return this.executeBookkeepingQuery<R>(text, values);
  }

  private async executeBookkeepingQuery<R extends QueryResultRow>(
    text: string,
    values: unknown[] = []
  ): Promise<QueryResult<R>> {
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
      if (this.failCommitMode === 'probe_unreachable' && this.commitFailureTriggered) {
        throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
      }
      return result([...this.history.entries()].map(([version, row]) =>
        ({ version, checksum: row.checksum, status: row.status } as unknown as R)
      ));
    }
    if (sql.startsWith('INSERT INTO control_plane.schema_migrations')) {
      const [version, name, checksum] = values as [number, string, string];
      const existing = this.history.get(version);
      if (sql.includes("status <> 'applied'") && existing?.status === 'applied') {
        return result<R>();
      }
      const isFailed = sql.includes("'failed'");
      const errorMessage = isFailed ? String(values[5] ?? '') : undefined;
      this.history.set(version, {
        name,
        checksum,
        status: isFailed ? 'failed' : 'running',
        errorMessage
      });
      return result<R>();
    }
    if (sql.startsWith('UPDATE control_plane.schema_migrations')) {
      const [version] = values as [number];
      const migration = this.history.get(version);
      if (migration) migration.status = 'applied';
      return result<R>();
    }
    return result<R>();
  }

  async connect(): Promise<DatabaseClient> {
    if (this.activeConnections >= this.maxConnections) {
      throw new Error('POOL_DEADLOCK_SIMULATED: pool.connect requested while all connections are checked out');
    }
    this.activeConnections += 1;
    this.maxConcurrentConnections = Math.max(this.maxConcurrentConnections, this.activeConnections);
    let unlock: (() => void) | undefined;
    let released = false;
    let transactionSnapshot: Map<number, { name: string; checksum: string; status: string; errorMessage?: string }> | undefined;
    return {
      query: async <R extends QueryResultRow>(text: string, values: unknown[] = []) => {
        const sql = text.trim();
        if (sql.startsWith('SELECT pg_advisory_lock')) {
          const previous = this.lockTail;
          this.lockTail = new Promise<void>(resolve => { unlock = resolve; });
          await previous;
          this.lockAcquisitions += 1;
          this.activeLocks += 1;
          return result<R>();
        }
        if (sql.startsWith('SELECT pg_advisory_unlock')) {
          if (this.failUnlock) {
            throw Object.assign(new Error('unlock socket dropped'), { code: '08006' });
          }
          this.lockReleases += 1;
          this.activeLocks -= 1;
          unlock?.();
          unlock = undefined;
          return result<R>();
        }
        if (sql === 'BEGIN') {
          transactionSnapshot = structuredClone(this.history);
          return result<R>();
        }
        if (sql === 'COMMIT') {
          if (this.failCommitMode !== 'none' && !this.commitFailureTriggered) {
            this.commitFailureTriggered = true;
            if (this.failCommitMode === 'rolled_back_on_server' || this.failCommitMode === 'probe_unreachable') {
              if (transactionSnapshot) this.history = transactionSnapshot;
            }
            throw Object.assign(new Error('connection terminated unexpectedly'), { code: '08006' });
          }
          return result<R>();
        }
        if (sql === 'ROLLBACK') {
          if (this.failRollback) {
            throw Object.assign(new Error('rollback failed: socket closed'), { code: '08006' });
          }
          if (transactionSnapshot) this.history = transactionSnapshot;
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
          return this.executeBookkeepingQuery<R>(sql, values);
        }
        if (sql === 'FAIL') throw new Error('driver message must not escape');
        if (sql === 'FAIL_PG_DIAG') {
          throw Object.assign(new Error('postgres://user:supersecret@db:5432/app driver secret leak'), {
            code: '42703',
            schema: 'production',
            table: 'roles',
            column: 'name',
            position: '42',
            detail: 'sensitive row value must never appear'
          });
        }
        if (sql.startsWith('SELECT') && sql.includes('MIGRATION_MARKER')) {
          this.executionCount += 1;
          this.executedSql.push(sql);
          return result<R>();
        }
        this.executionCount += 1;
        this.executedSql.push(sql);
        return this.executeBookkeepingQuery<R>(sql, values);
      },
      release: (err?: Error | boolean) => {
        if (released) return;
        released = true;
        this.activeConnections -= 1;
        this.clientReleases += 1;
        if (err) {
          this.destroyedClients += 1;
          if (unlock) {
            this.activeLocks = Math.max(0, this.activeLocks - 1);
            unlock();
            unlock = undefined;
          }
        }
      }
    };
  }

  async end(): Promise<void> {}
  on(): this { return this; }
}

function migration(version: number, name: string, sql: string): MigrationFile {
  return {
    version,
    name,
    filePath: name,
    sql,
    checksum: createHash('sha256').update(sql).digest('hex')
  };
}

test('migration discovery recognizes the preserved initial migration and sorts versions', async () => {
  const root = process.cwd();
  const discovered = await discoverMigrations(path.join(root, 'src/db/migrations'));
  assert.ok(discovered.length >= 34);
  assert.deepEqual(discovered.map(item => item.version), Array.from({ length: discovered.length }, (_, index) => index + 1));
  assert.equal(discovered[0].name, '001_initial_control_plane.sql');
  assert.equal(discovered[1].name, '002_durable_control_plane.sql');
  assert.equal(discovered[2].name, '003_tenant_relationship_integrity.sql');
  assert.equal(discovered[3].name, '004_historical_record_provenance.sql');
  assert.equal(discovered[4].name, '005_production_tenant_boundary.sql');
  assert.equal(discovered[5].name, '006_school_instance_provisioning.sql');
  assert.equal(discovered[6].name, '007_durable_school_application_provisioning.sql');
  assert.equal(discovered[8].name, '009_school_administration_domain.sql');
  assert.equal(discovered[9].name, '010_verified_database_authorization_context.sql');
  assert.equal(discovered[10].name, '011_campus_logistics_foundation.sql');
  assert.equal(discovered[11].name, '012_logistics_capacity_and_gate_idempotency.sql');
  assert.equal(discovered[12].name, '013_logistics_operational_workflows.sql');
  assert.equal(discovered[13].name, '014_central_shared_services_foundation.sql');
  assert.equal(discovered[14].name, '015_central_curriculum_and_textbooks.sql');
  assert.equal(discovered[15].name, '016_central_curriculum_and_textbook_domains.sql');
  assert.equal(discovered[16].name, '017_central_ai_gateway.sql');
  assert.equal(discovered[17].name, '018_invitation_role_and_assignment_lifecycle.sql');
  assert.equal(discovered.filter(item => item.version === 18).length, 1);
  assert.deepEqual(discovered.slice(18, 24).map(item => item.name), [
    '019_ai_gateway_execution_hardening.sql',
    '020_billing_payments_and_cloud_billing.sql',
    '021_tenant_database_storage_provisioning.sql',
    '022_tenant_provisioning_authorization.sql',
    '023_piam_verification_evidence.sql',
    '024_project_approval_notifications.sql'
  ]);
  assert.equal(discovered.filter(item => item.version === 25).length, 1);
  assert.equal(discovered[24].name, '025_teacher_academic_progress_authority.sql');
  assert.equal(discovered[25].name, '026_boarding_transport_workflows.sql');
  assert.equal(discovered[33].name, '034_prompt1_school_admin_iam_provisioning.sql');

  const directory = await mkdtemp(path.join(os.tmpdir(), 'migration-order-'));
  try {
    await writeFile(path.join(directory, '003_later.sql'), 'SELECT 3;');
    await writeFile(path.join(directory, '001_first.sql'), 'SELECT 1;');
    assert.deepEqual((await discoverMigrations(directory)).map(item => item.version), [1, 3]);
    await writeFile(path.join(directory, '001_duplicate.sql'), 'SELECT 1;');
    await assert.rejects(discoverMigrations(directory), /Duplicate migration version/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('migration runner rejects duplicate versions before executing or recording migrations', async () => {
  const pool = new MigrationMemoryPool();
  const duplicate = migration(25, '025_teacher_academic_progress_authority.sql', 'SELECT MIGRATION_MARKER;');
  await assert.rejects(applyMigrations(pool, [duplicate, duplicate]), /Duplicate migration version 25/);
  assert.equal(pool.executionCount, 0);
  assert.equal(pool.historyExists, false);
});

test('migration runner applies out-of-order input in numeric version order', async () => {
  const pool = new MigrationMemoryPool();
  await applyMigrations(pool, [
    migration(2, '002_second.sql', 'SELECT MIGRATION_MARKER;'),
    migration(1, '001_first.sql', 'SELECT MIGRATION_MARKER;')
  ]);
  assert.deepEqual([...pool.history.keys()], [1, 2]);
});

test('migration 025 and 034 execute once on a clean database and are skipped on rerun', async () => {
  const discovered = await discoverMigrations(path.join(process.cwd(), 'src/db/migrations'));
  const teacherAuthorityMigration = discovered.find(item => item.version === 25);
  const prompt1Migration = discovered.find(item => item.version === 34);
  assert.ok(teacherAuthorityMigration);
  assert.ok(prompt1Migration);
  const pool = new MigrationMemoryPool();

  await applyMigrations(pool, [teacherAuthorityMigration, prompt1Migration]);
  assert.equal(pool.executionCount, 2);
  assert.equal(pool.history.get(25)?.name, '025_teacher_academic_progress_authority.sql');
  assert.equal(pool.history.get(25)?.status, 'applied');
  assert.equal(pool.history.get(34)?.name, '034_prompt1_school_admin_iam_provisioning.sql');
  assert.equal(pool.history.get(34)?.status, 'applied');

  await applyMigrations(pool, [teacherAuthorityMigration, prompt1Migration]);
  assert.equal(pool.executionCount, 2);
});

test('migration runner applies once, records status, and detects checksum changes', async () => {
  const pool = new MigrationMemoryPool();
  const first = migration(1, '001_first.sql', 'SELECT MIGRATION_MARKER;');
  assert.deepEqual(await applyMigrations(pool, [first]), [{
    version: 1, name: first.name, status: 'applied', checksum: first.checksum
  }]);
  await applyMigrations(pool, [first]);
  assert.equal(pool.executionCount, 1);
  assert.equal(pool.history.get(1)?.status, 'applied');

  const edited = migration(1, '001_first.sql', 'SELECT MIGRATION_MARKER; -- changed');
  await assert.rejects(applyMigrations(pool, [edited]), (error: unknown) =>
    error instanceof DatabaseFailure && /Checksum mismatch/.test(error.message)
  );
});

test('failed migrations roll back and remain explicitly failed', async () => {
  const pool = new MigrationMemoryPool();
  const failed = migration(2, '002_failure.sql', 'FAIL');
  await assert.rejects(applyMigrations(pool, [failed]), (error: unknown) =>
    error instanceof DatabaseFailure && error.kind === 'migration'
  );
  assert.equal(pool.history.get(2)?.status, 'failed');
  assert.doesNotMatch(pool.history.get(2)?.name || '', /secret|password/i);
});

test('concurrent migration runners serialize on the advisory lock', async () => {
  const pool = new MigrationMemoryPool();
  const item = migration(1, '001_first.sql', 'SELECT MIGRATION_MARKER;');
  await Promise.all([applyMigrations(pool, [item]), applyMigrations(pool, [item])]);
  assert.equal(pool.executionCount, 1);
});

test('migration status is read-only when history has not yet been created', async () => {
  const pool = new MigrationMemoryPool();
  const statuses = await inspectMigrations(pool, [migration(1, '001_first.sql', 'SELECT 1;')]);
  assert.equal(statuses[0].status, 'pending');
  assert.equal(pool.historyExists, false);
});

test('WP-C CS-PROD-05: migrations 061-064 are discovered cleanly, avoid nested transactions and UUID=TEXT RLS bugs, and recover cleanly after failed migration rollback', async () => {
  const discovered = await discoverMigrations(path.join(process.cwd(), 'src/db/migrations'));
  assert.ok(discovered.length >= 64, `Expected >= 64 migrations, found ${discovered.length}`);
  const m061 = discovered.find(m => m.version === 61);
  const m062 = discovered.find(m => m.version === 62);
  const m063 = discovered.find(m => m.version === 63);
  const m064 = discovered.find(m => m.version === 64);
  assert.ok(m061 && m062 && m063 && m064);

  // Verify no nested BEGIN/COMMIT in 061-064 and verify 063 uses UUID::text cast for current_tenant_id()
  for (const m of [m061, m062, m063, m064]) {
    assert.doesNotMatch(m.sql, /(?:^|\n)\s*BEGIN\s*;/i, `${m.name} must not contain nested BEGIN;`);
    assert.match(m.sql, /FORCE ROW LEVEL SECURITY/i, `${m.name} must enforce FORCE ROW LEVEL SECURITY`);
  }
  assert.doesNotMatch(m063.sql, /USING\s*\(\s*tenant_id\s*=\s*production\.current_tenant_id\(\)\s*\)/i);
  assert.match(m063.sql, /tenant_id::text\s*=\s*production\.current_tenant_id\(\)::text/i);
  assert.match(m064.sql, /production\.current_application_instance_id\(\)/i);

  // Verify failed migration rolls back and subsequent fixed migration recovers cleanly
  const pool = new MigrationMemoryPool();
  const m1 = migration(1, '001_ok.sql', 'SELECT MIGRATION_MARKER;');
  const m2Bad = migration(2, '002_broken.sql', 'FAIL');
  await assert.rejects(applyMigrations(pool, [m1, m2Bad]), (err: unknown) => err instanceof DatabaseFailure);
  assert.equal(pool.history.get(1)?.status, 'applied');
  assert.equal(pool.history.get(2)?.status, 'failed');

  const m2Fixed = migration(2, '002_broken.sql', 'SELECT MIGRATION_MARKER;');
  const recovered = await applyMigrations(pool, [m1, m2Fixed]);
  assert.equal(recovered.find(r => r.version === 2)?.status, 'applied');
  assert.equal(pool.history.get(2)?.status, 'applied');
});

test('WP3-A: engine-level preflight permits clean execution and blocks first or later checksum mismatches before running any SQL', async () => {
  // 1. Clean migration history permits execution and releases advisory lock cleanly.
  const cleanPool = new MigrationMemoryPool();
  const m1 = migration(1, '001_first.sql', 'SELECT MIGRATION_MARKER_1;');
  const m2 = migration(2, '002_second.sql', 'SELECT MIGRATION_MARKER_2;');
  const m3 = migration(3, '003_third.sql', 'SELECT MIGRATION_MARKER_3;');

  const applied = await applyMigrations(cleanPool, [m1, m2]);
  assert.deepEqual(applied.map(s => s.status), ['applied', 'applied']);
  assert.equal(cleanPool.executionCount, 2);
  assert.equal(cleanPool.activeLocks, 0);
  assert.equal(cleanPool.lockAcquisitions, 1);
  assert.equal(cleanPool.lockReleases, 1);

  // 2. Mismatch in the first applied migration blocks execution of pending m3 and releases advisory lock.
  const m1Tampered = migration(1, '001_first.sql', 'SELECT MIGRATION_MARKER_1_TAMPERED;');
  await assert.rejects(
    () => applyMigrations(cleanPool, [m1Tampered, m2, m3]),
    (err: unknown) =>
      err instanceof DatabaseFailure &&
      err.kind === 'migration' &&
      /Checksum mismatch for applied migration 001_first\.sql/.test(err.message)
  );
  assert.equal(cleanPool.executionCount, 2);
  assert.equal(cleanPool.history.has(3), false);
  assert.equal(cleanPool.activeLocks, 0);
  assert.equal(cleanPool.lockAcquisitions, 2);
  assert.equal(cleanPool.lockReleases, 2);

  // 3. Mismatch in a later applied migration (m2) blocks execution of pending m3 and releases advisory lock.
  const m2Tampered = migration(2, '002_second.sql', 'SELECT MIGRATION_MARKER_2_TAMPERED;');
  await assert.rejects(
    () => applyMigrations(cleanPool, [m1, m2Tampered, m3]),
    (err: unknown) =>
      err instanceof DatabaseFailure &&
      err.kind === 'migration' &&
      /Checksum mismatch for applied migration 002_second\.sql/.test(err.message)
  );
  assert.equal(cleanPool.executionCount, 2);
  assert.equal(cleanPool.history.has(3), false);
  assert.equal(cleanPool.activeLocks, 0);
  assert.equal(cleanPool.lockAcquisitions, 3);
  assert.equal(cleanPool.lockReleases, 3);

  // 4. Dry-run and default inspectMigrations still reject checksum mismatch without executing SQL.
  await assert.rejects(
    () => applyMigrations(cleanPool, [m1, m2Tampered, m3], { dryRun: true }),
    (err: unknown) =>
      err instanceof DatabaseFailure && /Checksum mismatch for applied migration 002_second\.sql/.test(err.message)
  );
  await assert.rejects(
    () => inspectMigrations(cleanPool, [m1, m2Tampered, m3]),
    (err: unknown) =>
      err instanceof DatabaseFailure && /Checksum mismatch for applied migration 002_second\.sql/.test(err.message)
  );
  assert.equal(cleanPool.executionCount, 2);
});

test('WP3-A critical regression: earlier pending migration is NOT executed when a later applied migration has a checksum mismatch or unsupported history status', async () => {
  const pool = new MigrationMemoryPool();
  const m1Pending = migration(1, '001_earlier_pending.sql', 'SELECT MIGRATION_MARKER_EARLIER_PENDING;');
  const m2AppliedOriginal = migration(2, '002_later_applied.sql', 'SELECT MIGRATION_MARKER_LATER_ORIGINAL;');
  const m2AppliedTampered = migration(2, '002_later_applied.sql', 'SELECT MIGRATION_MARKER_LATER_TAMPERED;');
  const m3Pending = migration(3, '003_later_pending.sql', 'SELECT MIGRATION_MARKER_LATER_PENDING;');

  // Seed history where migration 2 is already applied, while migration 1 is still pending.
  pool.historyExists = true;
  pool.history.set(2, {
    name: m2AppliedOriginal.name,
    checksum: m2AppliedOriginal.checksum,
    status: 'applied'
  });

  // Preflight must detect m2's checksum mismatch BEFORE executing pending m1 or m3.
  await assert.rejects(
    () => applyMigrations(pool, [m1Pending, m2AppliedTampered, m3Pending]),
    (err: unknown) =>
      err instanceof DatabaseFailure &&
      err.kind === 'migration' &&
      /Checksum mismatch for applied migration 002_later_applied\.sql/.test(err.message)
  );

  // Zero migration SQL executed, earlier pending m1 was NOT applied or recorded, advisory lock released.
  assert.equal(pool.executionCount, 0);
  assert.deepEqual(pool.executedSql, []);
  assert.equal(pool.history.has(1), false);
  assert.equal(pool.history.has(3), false);
  assert.equal(pool.activeLocks, 0);
  assert.equal(pool.lockAcquisitions, 1);
  assert.equal(pool.lockReleases, 1);
  assert.equal(pool.clientReleases, 1);

  // Unsupported history status on a later migration also blocks earlier pending m1 before any SQL runs.
  pool.history.set(2, {
    name: m2AppliedOriginal.name,
    checksum: m2AppliedOriginal.checksum,
    status: 'corrupted_unknown_status'
  });
  await assert.rejects(
    () => applyMigrations(pool, [m1Pending, m2AppliedOriginal, m3Pending]),
    (err: unknown) =>
      err instanceof DatabaseFailure &&
      err.kind === 'migration' &&
      /Unsupported migration history status 'corrupted_unknown_status'/.test(err.message)
  );
  assert.equal(pool.executionCount, 0);
  assert.deepEqual(pool.executedSql, []);
  assert.equal(pool.history.has(1), false);
  assert.equal(pool.activeLocks, 0);
  assert.equal(pool.lockAcquisitions, 2);
  assert.equal(pool.lockReleases, 2);
  assert.equal(pool.clientReleases, 2);

  // Restore valid applied status on m2 and verify subsequent execution acquires the released lock and runs m1 and m3.
  pool.history.set(2, {
    name: m2AppliedOriginal.name,
    checksum: m2AppliedOriginal.checksum,
    status: 'applied'
  });
  const recovered = await applyMigrations(pool, [m1Pending, m2AppliedOriginal, m3Pending]);
  assert.deepEqual(recovered.map(s => [s.version, s.status]), [
    [1, 'applied'],
    [2, 'applied'],
    [3, 'applied']
  ]);
  assert.equal(pool.executionCount, 2);
  assert.deepEqual(pool.executedSql, [m1Pending.sql, m3Pending.sql]);
  assert.equal(pool.activeLocks, 0);
  assert.equal(pool.lockAcquisitions, 3);
  assert.equal(pool.lockReleases, 3);
});

test('migration runner executes cleanly with PG_POOL_MAX=1 (single connection, zero pool deadlocks)', async () => {
  const pool = new MigrationMemoryPool();
  pool.maxConnections = 1;
  const m1 = migration(1, '001_single_conn.sql', 'SELECT MIGRATION_MARKER_1;');
  const m2 = migration(2, '002_single_conn.sql', 'SELECT MIGRATION_MARKER_2;');

  const applied = await applyMigrations(pool, [m1, m2]);
  assert.deepEqual(applied.map(s => [s.version, s.status]), [
    [1, 'applied'],
    [2, 'applied']
  ]);
  assert.equal(pool.maxConcurrentConnections, 1);
  assert.equal(pool.activeConnections, 0);
  assert.equal(pool.activeLocks, 0);

  // Idempotent rerun also respects maxConnections=1
  const rerun = await applyMigrations(pool, [m1, m2]);
  assert.deepEqual(rerun.map(s => s.status), ['applied', 'applied']);
  assert.equal(pool.executionCount, 2);
  assert.equal(pool.maxConcurrentConnections, 1);
  assert.equal(pool.activeConnections, 0);
  assert.equal(pool.activeLocks, 0);

  // Failure + rollback + recovery under maxConnections=1
  const m3Bad = migration(3, '003_single_conn_bad.sql', 'FAIL');
  await assert.rejects(
    () => applyMigrations(pool, [m1, m2, m3Bad]),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'migration'
  );
  assert.equal(pool.history.get(3)?.status, 'failed');
  assert.equal(pool.maxConcurrentConnections, 1);
  assert.equal(pool.activeConnections, 0);
  assert.equal(pool.activeLocks, 0);

  const m3Fixed = migration(3, '003_single_conn_bad.sql', 'SELECT MIGRATION_MARKER_3;');
  const recovered = await applyMigrations(pool, [m1, m2, m3Fixed]);
  assert.equal(recovered.find(s => s.version === 3)?.status, 'applied');
  assert.equal(pool.maxConcurrentConnections, 1);
  assert.equal(pool.activeConnections, 0);
  assert.equal(pool.activeLocks, 0);
});

test('migration runner surfaces only allowlisted PostgreSQL diagnostics and never leaks raw driver messages or credentials', async () => {
  const pool = new MigrationMemoryPool();
  const bad = migration(53, '053_diag_redaction.sql', 'FAIL_PG_DIAG');

  let caught: unknown;
  try {
    await applyMigrations(pool, [bad]);
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof DatabaseFailure);
  assert.equal(caught.kind, 'migration');
  assert.match(caught.message, /SQLSTATE=42703/);
  assert.match(caught.message, /schema=production/);
  assert.match(caught.message, /table=roles/);
  assert.match(caught.message, /column=name/);
  assert.match(caught.message, /position=42/);

  // Must NEVER expose credentials, raw driver message, or detail field
  const recordedError = pool.history.get(53)?.errorMessage ?? '';
  for (const surface of [caught.message, recordedError]) {
    assert.doesNotMatch(surface, /supersecret/i);
    assert.doesNotMatch(surface, /postgres:\/\//i);
    assert.doesNotMatch(surface, /driver secret leak/i);
    assert.doesNotMatch(surface, /sensitive row value/i);
  }
  assert.match(recordedError, /SQLSTATE=42703/);
  assert.equal(pool.history.get(53)?.status, 'failed');
  assert.equal(pool.activeLocks, 0);
  assert.equal(pool.activeConnections, 0);
});

test('migration runner destroys broken client and preserves primary error when ROLLBACK fails', async () => {
  const pool = new MigrationMemoryPool();
  pool.failRollback = true;
  const bad = migration(53, '053_rollback_failure.sql', 'FAIL_PG_DIAG');

  await assert.rejects(
    () => applyMigrations(pool, [bad]),
    (err: unknown) =>
      err instanceof DatabaseFailure &&
      err.kind === 'migration' &&
      /053_rollback_failure\.sql/.test(err.message) &&
      /SQLSTATE=42703/.test(err.message)
  );
  assert.equal(pool.destroyedClients, 1);
  assert.equal(pool.activeLocks, 0);
  assert.equal(pool.activeConnections, 0);
});

test('migration runner destroys client on unlock failure without masking primary migration error, and throws on standalone unlock failure', async () => {
  // Case 1: migration fails AND unlock fails -> primary migration error is preserved
  const failingPool = new MigrationMemoryPool();
  failingPool.failUnlock = true;
  const bad = migration(53, '053_unlock_after_fail.sql', 'FAIL_PG_DIAG');

  await assert.rejects(
    () => applyMigrations(failingPool, [bad]),
    (err: unknown) =>
      err instanceof DatabaseFailure &&
      err.kind === 'migration' &&
      /053_unlock_after_fail\.sql/.test(err.message) &&
      /SQLSTATE=42703/.test(err.message)
  );
  assert.equal(failingPool.destroyedClients, 1);
  assert.equal(failingPool.activeLocks, 0);
  assert.equal(failingPool.activeConnections, 0);

  // Case 2: migration succeeds, unlock fails -> client destroyed and explicit unlock error thrown
  const unlockOnlyPool = new MigrationMemoryPool();
  unlockOnlyPool.failUnlock = true;
  const ok = migration(1, '001_unlock_only_fail.sql', 'SELECT MIGRATION_MARKER_OK;');

  await assert.rejects(
    () => applyMigrations(unlockOnlyPool, [ok]),
    (err: unknown) =>
      err instanceof DatabaseFailure &&
      err.kind === 'migration' &&
      /advisory lock/i.test(err.message) &&
      /SQLSTATE=08006/.test(err.message)
  );
  assert.equal(unlockOnlyPool.destroyedClients, 1);
  assert.equal(unlockOnlyPool.activeLocks, 0);
  assert.equal(unlockOnlyPool.activeConnections, 0);
});

test('migration runner handles ambiguous COMMIT outcomes safely under PG_POOL_MAX=1 (committed, rolled back, and unreachable probe)', async () => {
  const m1 = migration(1, '001_commit_ambig.sql', 'SELECT MIGRATION_MARKER_1;');
  const m2 = migration(2, '002_after_recovery.sql', 'SELECT MIGRATION_MARKER_2;');

  // Path A: Server actually committed before socket dropped -> runner destroys broken client, probes history, reconciles m1 as applied, re-acquires lock, and applies m2
  const committedPool = new MigrationMemoryPool();
  committedPool.maxConnections = 1;
  committedPool.failCommitMode = 'committed_on_server';
  const recovered = await applyMigrations(committedPool, [m1, m2]);
  assert.deepEqual(recovered.map(s => [s.version, s.status]), [
    [1, 'applied'],
    [2, 'applied']
  ]);
  assert.equal(committedPool.destroyedClients, 1);
  assert.equal(committedPool.maxConcurrentConnections, 1);
  assert.equal(committedPool.activeLocks, 0);
  assert.equal(committedPool.activeConnections, 0);

  // Path B: Server rolled back before socket dropped -> runner destroys broken client, probes history, records 'failed', and throws
  const rolledBackPool = new MigrationMemoryPool();
  rolledBackPool.maxConnections = 1;
  rolledBackPool.failCommitMode = 'rolled_back_on_server';
  await assert.rejects(
    () => applyMigrations(rolledBackPool, [m1, m2]),
    (err: unknown) =>
      err instanceof DatabaseFailure &&
      err.kind === 'migration' &&
      /001_commit_ambig\.sql/.test(err.message) &&
      /SQLSTATE=08006/.test(err.message)
  );
  assert.equal(rolledBackPool.destroyedClients, 1);
  assert.equal(rolledBackPool.history.get(1)?.status, 'failed');
  assert.equal(rolledBackPool.history.has(2), false);
  assert.equal(rolledBackPool.maxConcurrentConnections, 1);
  assert.equal(rolledBackPool.activeLocks, 0);
  assert.equal(rolledBackPool.activeConnections, 0);

  // Path C: Probe unreachable after COMMIT error -> runner destroys broken client, does NOT clobber history with 'failed', and throws explicit ambiguous COMMIT error
  const unreachablePool = new MigrationMemoryPool();
  unreachablePool.maxConnections = 1;
  unreachablePool.failCommitMode = 'probe_unreachable';
  await assert.rejects(
    () => applyMigrations(unreachablePool, [m1, m2]),
    (err: unknown) =>
      err instanceof DatabaseFailure &&
      err.kind === 'migration' &&
      /ambiguous COMMIT outcome/i.test(err.message)
  );
  assert.equal(unreachablePool.destroyedClients, 1);
  assert.equal(unreachablePool.history.has(1), false);
  assert.equal(unreachablePool.history.has(2), false);
  assert.equal(unreachablePool.maxConcurrentConnections, 1);
  assert.equal(unreachablePool.activeLocks, 0);
  assert.equal(unreachablePool.activeConnections, 0);
});

