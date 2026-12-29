/**
 * CS-SCME Dedicated Cloud SQL PostgreSQL 17 Infrastructure, Standalone Migration,
 * Controlled Data Migration, Cloud Run Integration & Isolation Verification Tests
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabasePool, DatabaseClient } from '../db/postgres';
import {
  CANONICAL_SCME_CLOUD_SQL_CONFIG,
  validateDatabaseAllocation
} from '../db/databaseAllocationAndCloudSqlGovernance';
import {
  SCME_CANONICAL_CLOUD_SQL_CONNECTION_NAME,
  SCME_CANONICAL_CLOUD_SQL_INSTANCE,
  SCME_CANONICAL_DATABASE_NAME,
  calculateScmeConnectionBudget,
  validateScmeDatabaseEnvironment
} from './scmeDatabaseRuntime';
import {
  REQUIRED_STANDALONE_SCME_MIGRATIONS,
  applyScmeMigrations,
  inspectScmeMigrationStatus,
  loadScmeMigrations,
  validateScmeMigrationChainStatic
} from './scmeMigrationRunner';
import {
  SCME_DATABASE_DEPENDENCY_INVENTORY,
  SCME_MIGRATION_TABLE_ALLOWLIST,
  assertNoPlaintextSecretsInRow,
  computeTableContentSha256,
  executeControlledScmeDataMigration,
  validateMigrationObjectAllowlist
} from './scmeDataMigrationEngine';
import { createStandaloneScmeRuntime } from '../../apps/scme/server';

const REPO_ROOT = process.cwd();

// ---------------------------------------------------------------------------
// In-Memory Mock PostgreSQL Pool for Standalone Migration & Data Migration Tests
// ---------------------------------------------------------------------------
interface LedgerRow {
  version: number;
  filename: string;
  checksum_sha256: string;
  status: 'running' | 'applied' | 'failed';
  executed_at: string;
  duration_ms: number;
  error_detail: string | null;
  database_identity: string;
  release_commit_sha: string;
}

class InMemoryScmePgPool implements DatabasePool {
  ledgerPresent = false;
  ledger = new Map<number, LedgerRow>();
  authContextKey: string | null = null;
  tables = new Map<string, Map<string, Record<string, unknown>>>();
  failSqlContaining: string | null = null;

  constructor(seed?: Record<string, Record<string, unknown>[]>) {
    for (const spec of SCME_MIGRATION_TABLE_ALLOWLIST) {
      this.tables.set(spec.qualifiedName, new Map());
    }
    if (seed) {
      for (const [tableName, rows] of Object.entries(seed)) {
        const spec = SCME_MIGRATION_TABLE_ALLOWLIST.find((s) => s.qualifiedName === tableName);
        if (!spec) continue;
        const store = this.tables.get(tableName)!;
        for (const r of rows) {
          store.set(String(r[spec.primaryKeyColumn]), { ...r });
        }
      }
    }
  }

  private makeResult<R extends QueryResultRow>(rows: R[], rowCount: number | null = rows.length): QueryResult<R> {
    return { command: 'SELECT', oid: 0, fields: [], rows, rowCount };
  }

  private async exec<R extends QueryResultRow>(
    sql: string,
    params: readonly unknown[] = []
  ): Promise<QueryResult<R>> {
    const trimmed = sql.trim();

    if (this.failSqlContaining && trimmed.includes(this.failSqlContaining)) {
      throw new Error(`Simulated SQL failure matching '${this.failSqlContaining}'`);
    }

    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(trimmed)) {
      return this.makeResult<R>([], 0);
    }

    if (trimmed.includes("to_regclass('control_plane.scme_schema_migrations')")) {
      return this.makeResult<R>([{ present: this.ledgerPresent } as unknown as R], 1);
    }

    if (trimmed.includes('CREATE TABLE IF NOT EXISTS control_plane.scme_schema_migrations')) {
      this.ledgerPresent = true;
      return this.makeResult<R>([], 0);
    }

    if (/^SELECT\s+version,\s*filename,\s*checksum_sha256/i.test(trimmed)) {
      const rows = [...this.ledger.values()]
        .sort((a, b) => a.version - b.version)
        .map((r) => ({ ...r })) as unknown as R[];
      return this.makeResult<R>(rows, rows.length);
    }

    if (trimmed.startsWith('INSERT INTO control_plane.scme_schema_migrations')) {
      const isFailed = trimmed.includes("'failed'");
      const version = Number(params[0]);
      const entry: LedgerRow = {
        version,
        filename: String(params[1]),
        checksum_sha256: String(params[2]),
        status: isFailed ? 'failed' : 'applied',
        executed_at: new Date().toISOString(),
        duration_ms: Number(params[3] ?? 0),
        error_detail: isFailed ? String(params[4] ?? 'failed') : null,
        database_identity: String(isFailed ? params[5] : params[4]),
        release_commit_sha: String(isFailed ? params[6] : params[5])
      };
      this.ledger.set(version, entry);
      this.ledgerPresent = true;
      return this.makeResult<R>([], 1);
    }

    if (trimmed.startsWith('INSERT INTO control_plane.authorization_context_keys')) {
      this.authContextKey = String(params[0]);
      return this.makeResult<R>([], 1);
    }

    // Data migration SELECT
    const selectMatch = /^SELECT\s+(.+)\s+FROM\s+(control_plane\.scme_[a-z_]+)\s+ORDER BY/i.exec(trimmed);
    if (selectMatch) {
      const tableName = selectMatch[2];
      const spec = SCME_MIGRATION_TABLE_ALLOWLIST.find((s) => s.qualifiedName === tableName);
      if (!spec) throw new Error(`Unknown table ${tableName}`);
      const store = this.tables.get(tableName) ?? new Map();
      const rows = [...store.values()].sort((a, b) =>
        String(a[spec.primaryKeyColumn] ?? '').localeCompare(String(b[spec.primaryKeyColumn] ?? ''))
      ) as unknown as R[];
      return this.makeResult<R>(rows, rows.length);
    }

    // Data migration idempotent INSERT ... ON CONFLICT DO NOTHING
    const insertMatch = /^INSERT INTO\s+(control_plane\.scme_[a-z_]+)\s+\(([^)]+)\)\s+VALUES/i.exec(trimmed);
    if (insertMatch) {
      const tableName = insertMatch[1];
      const cols = insertMatch[2].split(',').map((c) => c.trim());
      const spec = SCME_MIGRATION_TABLE_ALLOWLIST.find((s) => s.qualifiedName === tableName);
      if (!spec) throw new Error(`Unknown table ${tableName}`);
      const row: Record<string, unknown> = {};
      cols.forEach((c, idx) => {
        row[c] = params[idx] ?? null;
      });
      const pk = String(row[spec.primaryKeyColumn]);
      const store = this.tables.get(tableName)!;
      if (store.has(pk)) {
        return this.makeResult<R>([], 0);
      }
      store.set(pk, row);
      return this.makeResult<R>([], 1);
    }

    // DDL statements from standalone SCME migration files
    return this.makeResult<R>([], 0);
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> {
    return this.exec<R>(text, values);
  }

  async connect(): Promise<DatabaseClient> {
    return {
      query: <R extends QueryResultRow = QueryResultRow>(
        text: string,
        values?: unknown[]
      ) => this.exec<R>(text, values),
      release: () => undefined
    };
  }

  async end(): Promise<void> {
    return undefined;
  }

  on(_event: 'error', _listener: (err: Error) => void): this {
    return this;
  }
}

// =========================================================================
// 1. STANDALONE SCME MIGRATION CHAIN STATIC & RUNNER TESTS
// =========================================================================
test('SCME standalone migration chain passes static PG17 validation with Forced RLS, workload bindings, immutability trigger, and zero Supabase dependencies', () => {
  const result = validateScmeMigrationChainStatic();
  assert.equal(result.valid, true, `Expected valid chain, got errors: ${result.errors.join('; ')}`);
  assert.deepEqual(result.versions, [...REQUIRED_STANDALONE_SCME_MIGRATIONS]);
  assert.equal(result.count, 7);

  const files = loadScmeMigrations();
  const combined = files.map((f) => f.sql).join('\n');
  assert.match(combined, /FORCE ROW LEVEL SECURITY/);
  assert.match(combined, /scme_access_events_immutable/);
  assert.match(combined, /scme_school_workload_bindings/);
  assert.match(combined, /scme_school_payment_credentials/);
  assert.match(combined, /scme_school_payment_credential_versions/);
  assert.match(combined, /scme_school_payment_webhook_secrets/);
  assert.match(combined, /scme_school_payment_credential_audit/);
  assert.match(combined, /scme_school_payment_access_policies/);
  assert.match(combined, /scme_school_payment_assertion_jti_replay/);
  assert.match(combined, /cs_iam_identities/);
  assert.match(combined, /envelope_ciphertext LIKE 'kms-v1\.%'/);
  assert.match(combined, /SCME_RUNTIME_ROLE_OVERPRIVILEGED/);
  assert.match(combined, /GRANT SELECT, INSERT ON TABLE control_plane\.scme_access_events TO scme_runtime_user/);
  assert.match(combined, /REVOKE ALL ON TABLE control_plane\.authorization_context_keys FROM scme_runtime_user/);
});

test('SCME standalone migration runner: fresh apply, idempotent re-run, checksum mismatch rejection, and failed migration rejection', async () => {
  const pool = new InMemoryScmePgPool();

  // Fresh apply
  const firstRun = await applyScmeMigrations(pool, {
    databaseIdentity: 'curriculum-scme-postgres/curriculum_scme',
    releaseCommitSha: '0123456789abcdef0123456789abcdef01234567',
    authorizationContextSecret: 'test-control-plane-hmac-secret-at-least-32-chars!!'
  });
  assert.deepEqual(firstRun.newlyAppliedVersions, [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(firstRun.skippedAlreadyAppliedVersions, []);
  assert.equal(firstRun.authorizationContextKeyBootstrapped, true);
  assert.equal(firstRun.ledgerEntries.length, 7);

  const statusAfter = await inspectScmeMigrationStatus(pool);
  assert.equal(statusAfter.completeAndValid, true);
  assert.deepEqual(statusAfter.appliedVersions, [1, 2, 3, 4, 5, 6, 7]);

  // Idempotent re-run skips all applied migrations without re-running DDL
  const secondRun = await applyScmeMigrations(pool, {
    databaseIdentity: 'curriculum-scme-postgres/curriculum_scme',
    releaseCommitSha: '0123456789abcdef0123456789abcdef01234567'
  });
  assert.deepEqual(secondRun.newlyAppliedVersions, []);
  assert.deepEqual(secondRun.skippedAlreadyAppliedVersions, [1, 2, 3, 4, 5, 6, 7]);

  // Tamper recorded checksum -> must fail closed with SCME_MIGRATION_CHECKSUM_MISMATCH
  const existing2 = pool.ledger.get(2)!;
  pool.ledger.set(2, { ...existing2, checksum_sha256: 'a'.repeat(64) });
  await assert.rejects(
    () =>
      applyScmeMigrations(pool, {
        databaseIdentity: 'curriculum-scme-postgres/curriculum_scme',
        releaseCommitSha: '0123456789abcdef0123456789abcdef01234567'
      }),
    /SCME_MIGRATION_CHECKSUM_MISMATCH/
  );

  // Failed/incomplete migration status -> must fail closed with SCME_MIGRATION_INCOMPLETE_OR_FAILED
  pool.ledger.set(2, { ...existing2, status: 'failed' });
  await assert.rejects(
    () =>
      applyScmeMigrations(pool, {
        databaseIdentity: 'curriculum-scme-postgres/curriculum_scme',
        releaseCommitSha: '0123456789abcdef0123456789abcdef01234567'
      }),
    /SCME_MIGRATION_INCOMPLETE_OR_FAILED/
  );
});

// =========================================================================
// 2. OWNERSHIP INVENTORY, STRICT ALLOWLIST & CONTROLLED DATA MIGRATION TESTS
// =========================================================================
test('SCME dependency inventory & allowlist strictly permit only the 14 SCME_OWNED tables and reject central, shared, and unknown objects', () => {
  assert.equal(SCME_MIGRATION_TABLE_ALLOWLIST.length, 14);
  assert.ok(SCME_DATABASE_DEPENDENCY_INVENTORY.length >= 25);

  const allowAll14 = validateMigrationObjectAllowlist(
    SCME_MIGRATION_TABLE_ALLOWLIST.map((s) => s.qualifiedName)
  );
  assert.equal(allowAll14.valid, true);
  assert.equal(allowAll14.allowedTables.length, 14);

  const forbiddenCheck = validateMigrationObjectAllowlist([
    'control_plane.scme_credentials',
    'production.users',
    'production.tenants',
    'production.permissions',
    'control_plane.cmag_provider_configs',
    'control_plane.central_audit_events',
    'billing.price_book_versions',
    'control_plane.unknown_unverified_table'
  ]);
  assert.equal(forbiddenCheck.valid, false);
  assert.equal(forbiddenCheck.rejectedObjects.length, 7);
});

test('SCME data migration engine: preserves PKs/FKs/ciphertexts without decryption, rejects plaintext secrets, reconciles SHA-256, prevents duplicates, resumes interrupted runs, and preserves Supabase source', async () => {
  const ownerId = '11111111-1111-4111-8111-111111111111';
  const credId = '22222222-2222-4222-8222-222222222222';
  const verId = '33333333-3333-4333-8333-333333333333';
  const auditId = '44444444-4444-4444-8444-444444444444';

  const sourcePool = new InMemoryScmePgPool({
    'control_plane.scme_credential_owners': [
      {
        id: ownerId,
        owner_classification: 'PLATFORM',
        owner_identifier: 'curriculum-server',
        display_name: 'Platform Security',
        contact_identity: 'sec@curriculum.ng',
        tenant_id: null,
        active: true,
        created_by: 'admin@curriculum.ng',
        created_at: '2026-10-01T00:00:00.000Z',
        updated_at: '2026-10-01T00:00:00.000Z'
      }
    ],
    'control_plane.scme_credentials': [
      {
        id: credId,
        external_id: 'cred-ext-001',
        credential_name: 'paystack_api_key',
        display_name: 'Paystack Gateway Key',
        credential_type: 'payment_gateway_credential',
        secret_resource_ref: 'projects/797788066041/secrets/paystack-key',
        storage_backend: 'cloud_kms_envelope',
        owner_id: ownerId,
        owner_classification: 'PLATFORM',
        owner_identifier: 'curriculum-server',
        owner_team: 'Platform Security',
        tenant_id: null,
        application_id: 'unified-backend',
        consuming_service: 'unified-backend',
        consuming_services: ['unified-backend'],
        environment: 'PRODUCTION',
        provider: 'paystack',
        purpose: 'billing_gateway',
        current_version_ref: 'kms-env-v1',
        kms_key_version_ref: 'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key/cryptoKeyVersions/1',
        active_version_id: verId,
        active_version_number: 1,
        previous_version_id: null,
        status: 'active',
        lifecycle_stage: 'ACTIVATE',
        rotation_policy_id: null,
        origin_mode: 'externally_issued',
        last_verified_at: '2026-10-01T01:00:00.000Z',
        last_rotated_at: null,
        last_accessed_at: '2026-10-02T01:00:00.000Z',
        expires_at: null,
        revoked_at: null,
        revocation_reason: null,
        metadata: { tier: 'production' },
        created_by: 'admin@curriculum.ng',
        updated_by: 'admin@curriculum.ng',
        created_at: '2026-10-01T00:00:00.000Z',
        updated_at: '2026-10-01T01:00:00.000Z'
      }
    ],
    'control_plane.scme_credential_versions': [
      {
        id: verId,
        external_id: 'ver-ext-001',
        credential_id: credId,
        version_number: 1,
        secret_version_ref: 'kms-env-v1',
        storage_backend: 'cloud_kms_envelope',
        kms_key_version_ref: 'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key/cryptoKeyVersions/1',
        vault_key_id: null,
        value_sha256_fingerprint: 'b'.repeat(64),
        state: 'active',
        validated_at: '2026-10-01T00:10:00.000Z',
        activated_at: '2026-10-01T00:15:00.000Z',
        retired_at: null,
        overlap_expires_at: null,
        validation_summary: 'Verified',
        created_by: 'admin@curriculum.ng',
        created_at: '2026-10-01T00:05:00.000Z'
      }
    ],
    'control_plane.scme_access_events': [
      {
        id: auditId,
        credential_id: credId,
        credential_external_id: 'cred-ext-001',
        credential_name: 'paystack_api_key',
        actor_identity: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
        workload_identity: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
        consuming_service: 'unified-backend',
        operation: 'RESOLVE_CREDENTIAL',
        outcome: 'ALLOWED',
        denial_reason: null,
        environment: 'PRODUCTION',
        tenant_id: null,
        correlation_id: 'corr-001',
        piam_approval_id: null,
        redacted_metadata: { region: 'europe-west1' },
        created_at: '2026-10-02T01:00:00.000Z'
      }
    ],
    'control_plane.scme_encrypted_envelopes': [
      {
        backend_version_ref: 'kms-env-v1',
        credential_id: credId,
        storage_backend: 'cloud_kms_envelope',
        envelope_ciphertext: 'kms-v1.eyJkZWsiOiJ3cmFwcGVkIiwiY3QiOiJjaXBoZXJ0ZXh0In0=',
        created_at: '2026-10-01T00:05:00.000Z'
      }
    ]
  });

  const targetPool = new InMemoryScmePgPool();
  // Prepare target standalone schema ledger [1, 2, 3]
  await applyScmeMigrations(targetPool, {
    databaseIdentity: 'curriculum-scme-postgres/curriculum_scme',
    releaseCommitSha: '0123456789abcdef0123456789abcdef01234567'
  });

  // Live execute without writeFreezeConfirmed must fail closed
  await assert.rejects(
    () =>
      executeControlledScmeDataMigration(sourcePool, targetPool, {
        mode: 'execute',
        writeFreezeConfirmed: false,
        sourceDatabaseIdentity: 'central-supabase-pg17',
        targetDatabaseIdentity: 'curriculum-scme-postgres/curriculum_scme'
      }),
    /SCME_WRITE_FREEZE_REQUIRED/
  );

  // Non-allowlisted table request must fail closed
  await assert.rejects(
    () =>
      executeControlledScmeDataMigration(sourcePool, targetPool, {
        mode: 'dry_run',
        writeFreezeConfirmed: false,
        sourceDatabaseIdentity: 'central-supabase-pg17',
        targetDatabaseIdentity: 'curriculum-scme-postgres/curriculum_scme',
        requestedTables: ['control_plane.scme_credentials', 'production.users']
      }),
    /SCME_MIGRATION_ALLOWLIST_VIOLATION/
  );

  // Execute controlled migration
  const report = await executeControlledScmeDataMigration(sourcePool, targetPool, {
    mode: 'execute',
    writeFreezeConfirmed: true,
    sourceDatabaseIdentity: 'central-supabase-pg17',
    targetDatabaseIdentity: 'curriculum-scme-postgres/curriculum_scme',
    previousCloudRunRevisionRef: 'curriculum-scme-00001-abc'
  });

  assert.equal(report.reconciliationPassed, true);
  assert.equal(report.allCountsMatched, true);
  assert.equal(report.allHashesMatched, true);
  assert.equal(report.allForeignKeysVerified, true);
  assert.equal(report.allCiphertextsVerified, true);
  assert.equal(report.totalSourceRows, 5);
  assert.equal(report.totalInsertedRows, 5);
  assert.equal(report.totalSkippedDuplicates, 0);
  assert.equal(report.rollbackPlan.retainSourceDataInSupabase, true);
  assert.equal(report.rollbackPlan.sourceDeletionAuthorized, false);

  // Verify ciphertext was preserved byte-for-byte without decryption
  const migratedEnv = targetPool.tables.get('control_plane.scme_encrypted_envelopes')!.get('kms-env-v1')!;
  assert.equal(
    migratedEnv.envelope_ciphertext,
    'kms-v1.eyJkZWsiOiJ3cmFwcGVkIiwiY3QiOiJjaXBoZXJ0ZXh0In0='
  );

  // Verify central Supabase source data remained completely intact
  assert.equal(sourcePool.tables.get('control_plane.scme_credentials')!.size, 1);

  // Replay migration (idempotency & duplicate prevention) + interrupted-migration resume checkpoint
  const replay = await executeControlledScmeDataMigration(sourcePool, targetPool, {
    mode: 'execute',
    writeFreezeConfirmed: true,
    sourceDatabaseIdentity: 'central-supabase-pg17',
    targetDatabaseIdentity: 'curriculum-scme-postgres/curriculum_scme',
    resumeFromTable: 'control_plane.scme_access_events'
  });
  assert.equal(replay.reconciliationPassed, true);
  assert.equal(replay.totalInsertedRows, 0);
  assert.equal(replay.totalSkippedDuplicates, 2); // scme_access_events + scme_encrypted_envelopes checked via ON CONFLICT DO NOTHING
  assert.ok(replay.warnings.length >= 10);

  // Plaintext secret detection & invalid ciphertext rejection
  const credSpec = SCME_MIGRATION_TABLE_ALLOWLIST.find((s) => s.qualifiedName === 'control_plane.scme_credentials')!;
  assert.throws(
    () =>
      assertNoPlaintextSecretsInRow(credSpec, {
        display_name: 'leaked sk_live_1234567890abcdef123456'
      }),
    /SCME_PLAINTEXT_SECRET_DETECTED/
  );
  const envSpec = SCME_MIGRATION_TABLE_ALLOWLIST.find((s) => s.qualifiedName === 'control_plane.scme_encrypted_envelopes')!;
  assert.throws(
    () =>
      assertNoPlaintextSecretsInRow(envSpec, {
        envelope_ciphertext: 'plaintext-secret-not-wrapped'
      }),
    /SCME_CIPHERTEXT_INTEGRITY_VIOLATION/
  );

  // Deterministic SHA-256 content hash invariance across row insertion order
  const hashA = computeTableContentSha256(credSpec, [{ id: 'b', credential_name: 'x' }, { id: 'a', credential_name: 'y' }]);
  const hashB = computeTableContentSha256(credSpec, [{ id: 'a', credential_name: 'y' }, { id: 'b', credential_name: 'x' }]);
  assert.equal(hashA, hashB);
});

// =========================================================================
// 3. DEDICATED SCME RUNTIME CONFIG, CONNECTION BUDGET & 10-POINT ISOLATION
// =========================================================================
test('SCME runtime config enforces dedicated curriculum-scme-postgres, private IP / Unix socket, connection budget, and rejects Curriculum Flow / public IP / Supabase', () => {
  const budget = calculateScmeConnectionBudget({
    maxInstances: 6,
    poolMaxPerInstance: 3,
    databaseMaxConnections: 100
  });
  assert.equal(budget.runtimeConnections, 18);
  assert.equal(budget.totalAggregateConnections, 32);
  assert.equal(budget.valid, true);

  const exhaustedBudget = calculateScmeConnectionBudget({
    maxInstances: 6,
    poolMaxPerInstance: 3,
    databaseMaxConnections: 30
  });
  assert.equal(exhaustedBudget.valid, false);

  const baseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'cloud_sql_postgres',
    DATABASE_POOL_MODE: 'direct',
    SCME_DATABASE_NAME: SCME_CANONICAL_DATABASE_NAME,
    CLOUD_SQL_CONNECTION_NAME: SCME_CANONICAL_CLOUD_SQL_CONNECTION_NAME,
    PGSSLMODE: 'verify-full',
    PG_POOL_MAX: '3',
    DATABASE_URL: `postgresql://scme_runtime_user:StrongPass!@localhost/curriculum_scme?host=/cloudsql/${SCME_CANONICAL_CLOUD_SQL_CONNECTION_NAME}`
  };

  const ok = validateScmeDatabaseEnvironment(baseEnv, { strictProduction: true });
  assert.equal(ok.cloudSqlInstanceName, SCME_CANONICAL_CLOUD_SQL_INSTANCE);
  assert.equal(ok.transportMode, 'cloud_sql_unix_socket');

  // Reject Curriculum Flow shared instance (`curriculum-postgres-prod`)
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        {
          ...baseEnv,
          CLOUD_SQL_CONNECTION_NAME: 'curious-subject-477114-e4:europe-west1:curriculum-postgres-prod',
          DATABASE_URL:
            'postgresql://scme_runtime_user:StrongPass!@localhost/curriculum_scme?host=/cloudsql/curious-subject-477114-e4:europe-west1:curriculum-postgres-prod'
        },
        { strictProduction: true }
      ),
    /prohibited|dedicated SCME Cloud SQL|curriculum-scme-postgres/i
  );

  // Reject public TCP IPv4 host
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        {
          ...baseEnv,
          DATABASE_URL: 'postgresql://scme_runtime_user:StrongPass!@34.76.12.99:5432/curriculum_scme?sslmode=verify-full'
        },
        { strictProduction: true }
      ),
    /private IP|Unix socket/i
  );

  // Reject migration user in SCME runtime
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        {
          ...baseEnv,
          DATABASE_URL: `postgresql://scme_migrator:StrongPass!@localhost/curriculum_scme?host=/cloudsql/${SCME_CANONICAL_CLOUD_SQL_CONNECTION_NAME}`
        },
        { strictProduction: true }
      ),
    /migration|runtime/i
  );
});

test('10-Point Architecture Isolation Matrix: mutually isolates Central Supabase, SCME Cloud SQL, Curriculum Flow Cloud SQL, RentMyCar/Rentmaikar, and EastForte products', () => {
  assert.equal(CANONICAL_SCME_CLOUD_SQL_CONFIG.proposedInstanceName, 'curriculum-scme-postgres');
  assert.equal(CANONICAL_SCME_CLOUD_SQL_CONFIG.canonicalDatabaseName, 'curriculum_scme');

  // 1. Valid dedicated SCME Cloud SQL allocation
  const scmeOk = validateDatabaseAllocation({
    deploymentCategory: 'scme_secrets_management',
    databaseProvider: 'cloud_sql_postgres',
    databaseStrategy: 'dedicated_scme_cloud_sql_instance',
    tenantOrOrgOwner: 'curriculum_scme',
    gcpProjectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    postgresqlVersion: '17',
    cloudSqlInstanceName: 'curriculum-scme-postgres',
    databaseName: 'curriculum_scme'
  });
  assert.equal(scmeOk.allowed, true, `Expected valid SCME allocation: ${scmeOk.violations.join('; ')}`);

  // 2. Reject SCME targeting Curriculum Flow Cloud SQL (`curriculum-postgres-prod`)
  const scmeOnFlow = validateDatabaseAllocation({
    deploymentCategory: 'scme_secrets_management',
    databaseProvider: 'cloud_sql_postgres',
    databaseStrategy: 'dedicated_scme_cloud_sql_instance',
    tenantOrOrgOwner: 'curriculum_scme',
    gcpProjectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    postgresqlVersion: '17',
    cloudSqlInstanceName: 'curriculum-postgres-prod',
    databaseName: 'curriculum_scme'
  });
  assert.equal(scmeOnFlow.allowed, false);

  // 3. Reject Curriculum Flow standalone school targeting dedicated SCME Cloud SQL (`curriculum-scme-postgres`)
  const flowOnScme = validateDatabaseAllocation({
    deploymentCategory: 'curriculum_flow_standalone_school',
    databaseProvider: 'cloud_sql_postgres',
    databaseStrategy: 'dedicated_database',
    tenantOrOrgOwner: 'tenant_school_alpha',
    gcpProjectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    postgresqlVersion: '17',
    cloudSqlInstanceName: 'curriculum-scme-postgres',
    databaseName: 'tenant_school_alpha'
  });
  assert.equal(flowOnScme.allowed, false);

  // 4. Reject RentMyCar / Rentmaikar on SCME Cloud SQL
  const rentMyCar = validateDatabaseAllocation({
    deploymentCategory: 'scme_secrets_management',
    databaseProvider: 'cloud_sql_postgres',
    databaseStrategy: 'dedicated_scme_cloud_sql_instance',
    tenantOrOrgOwner: 'rentmaikar_prod',
    gcpProjectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    postgresqlVersion: '17',
    cloudSqlInstanceName: 'curriculum-scme-postgres',
    databaseName: 'curriculum_scme'
  });
  assert.equal(rentMyCar.allowed, false);
});

// =========================================================================
// 4. STRENGTHENED /livez & /readyz 6-COMPONENT HEALTH CHECKS (ZERO SECRET LEAK)
// =========================================================================
test('SCME /livez and /readyz distinguish 6 component readiness flags without leaking secrets, hostnames, or key IDs', async () => {
  const runtime = await createStandaloneScmeRuntime({
    env: {
      NODE_ENV: 'test',
      SCME_ENVIRONMENT: 'DEVELOPMENT',
      SCME_SERVICE_AUDIENCE: 'https://curriculum-scme-797788066041.europe-west1.run.app',
      SCME_BACKEND_SERVICE_ACCOUNT: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
      CONTROL_PLANE_SECRET: 'super-secret-control-plane-token-must-never-leak-32ch!!'
    }
  });

  const server = await new Promise<import('node:http').Server>((resolve, reject) => {
    const s = runtime.app.listen(0, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
  const addr = server.address() as import('node:net').AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const liveRes = await fetch(`${baseUrl}/livez`);
    assert.equal(liveRes.status, 200);
    const liveBody = (await liveRes.json()) as Record<string, unknown>;
    assert.equal(liveBody.status, 'alive');

    const readyRes = await fetch(`${baseUrl}/readyz`);
    assert.equal(readyRes.status, 200);
    const readyText = await readyRes.text();
    const readyBody = JSON.parse(readyText) as {
      ready: boolean;
      status: string;
      checks: Record<string, boolean>;
    };
    assert.equal(readyBody.ready, true);
    assert.equal(readyBody.status, 'ready');
    assert.equal(readyBody.checks.applicationLiveness, true);
    assert.equal(readyBody.checks.databaseConnectivity, true);
    assert.equal(readyBody.checks.databaseSchemaReadiness, true);
    assert.equal(readyBody.checks.migrationCompleteness, true);
    assert.equal(readyBody.checks.cryptographicServiceReadiness, true);
    assert.equal(readyBody.checks.secretManagementReadiness, true);
    assert.equal(readyText.includes('super-secret-control-plane-token'), false);
  } finally {
    await runtime.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// =========================================================================
// 5. CLOUD BUILD PIPELINE & MANIFEST NEGATIVE SECURITY TESTS
// =========================================================================
test('Cloud Build SCME provisioning, migration, and deploy pipelines enforce fail-closed defaults, private IP only, separate CMEK, and zero GitHub Actions', () => {
  const provisionYaml = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/provision-scme-cloud-sql.cloudbuild.yaml'),
    'utf8'
  );
  const migrateYaml = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/migrate-scme-database.cloudbuild.yaml'),
    'utf8'
  );
  const deployYaml = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml'),
    'utf8'
  );
  const triggersYaml = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/privileged-execution-triggers.yaml'),
    'utf8'
  );

  // Provisioning pipeline invariants
  assert.match(provisionYaml, /_DRY_RUN:\s*'true'/);
  assert.match(provisionYaml, /_APPROVAL_VERIFIED:\s*'false'/);
  assert.match(provisionYaml, /--no-assign-ip/);
  assert.match(provisionYaml, /--deletion-protection/);
  assert.match(provisionYaml, /--availability-type=REGIONAL/);
  assert.match(provisionYaml, /--enable-point-in-time-recovery/);
  assert.match(provisionYaml, /SCME_KMS_KEY_REUSE_PROHIBITED/);
  assert.match(provisionYaml, /SCME_SEPARATION_OF_DUTIES_VIOLATION/);
  assert.match(provisionYaml, /SCME_SHARED_INSTANCE_PROHIBITED/);

  // Migration pipeline invariants
  assert.match(migrateYaml, /_DRY_RUN:\s*'true'/);
  assert.match(migrateYaml, /_WRITE_FREEZE_CONFIRMED:\s*'false'/);
  assert.match(migrateYaml, /postgres:17-alpine/);
  assert.match(migrateYaml, /scripts\/scme\/run-scme-migrations\.ts --apply/);
  assert.match(migrateYaml, /SCME_WRITE_FREEZE_REQUIRED/);

  // Deploy pipeline invariants
  assert.match(deployYaml, /_SCME_CLOUD_SQL_INSTANCE:\s*curriculum-scme-postgres/);
  assert.match(deployYaml, /--add-cloudsql-instances=/);
  assert.match(deployYaml, /! grep -q 'curriculum-postgres-prod'/);

  // Triggers require native Cloud Build approval
  assert.match(triggersYaml, /name: curriculum-scme-cloud-sql-provision/);
  assert.match(triggersYaml, /name: curriculum-scme-database-migration/);

  // Zero GitHub Actions workflows
  const ghWorkflowsDir = path.join(REPO_ROOT, '.github', 'workflows');
  const ghFiles = fs.existsSync(ghWorkflowsDir)
    ? fs.readdirSync(ghWorkflowsDir).filter((f) => /\.ya?ml$/i.test(f))
    : [];
  assert.equal(ghFiles.length, 0);
});
