import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { PoolConfig, QueryResult, QueryResultRow } from 'pg';
import {
  DatabaseFailure,
  PostgresRuntime,
  isSupabaseHostname,
  readMigrationPostgresConfig,
  readPostgresConfig,
  resolveDatabaseProviderProfile,
  type DatabaseClient,
  type DatabasePool,
  type PoolConstructor
} from './postgres';
import { discoverMigrations } from './migrations';
import { inspectPlatformReadiness } from './readiness';
import {
  createVerifiedTenantPrincipal,
  withControlPlaneTransaction,
  withTenantTransaction
} from './tenantContext';
import { resolveMigrationDatabaseTarget } from '../cfipre/migrationOrchestrationService';
import { loadAndValidateCsTameConfig } from '../cstame/config';
import {
  signTenantProvisioningContract,
  verifyTenantProvisioningContract,
  type TenantProvisioningContract
} from '../tenantDatabaseProvisioner';

const TEST_CONTROL_PLANE_SECRET = 'supabase-compat-test-control-plane-key-32chars';
process.env.CONTROL_PLANE_SECRET ||= TEST_CONTROL_PLANE_SECRET;

function fakeResult<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] };
}

class RecordingPool implements DatabasePool {
  released = 0;
  queries: Array<{ text: string; values?: unknown[] }> = [];
  shouldFailNextQuery = false;

  constructor(public readonly config: PoolConfig = {}) {}

  async query<R extends QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>> {
    this.queries.push({ text, values });
    if (this.shouldFailNextQuery) {
      this.shouldFailNextQuery = false;
      throw Object.assign(new Error('synthetic statement failure'), { code: '42000' });
    }
    return fakeResult<R>();
  }

  async connect(): Promise<DatabaseClient> {
    return {
      query: async <R extends QueryResultRow>(text: string, values?: unknown[]) => {
        this.queries.push({ text, values });
        if (this.shouldFailNextQuery) {
          this.shouldFailNextQuery = false;
          throw Object.assign(new Error('synthetic tx failure'), { code: '40001' });
        }
        return fakeResult<R>();
      },
      release: () => {
        this.released += 1;
      }
    };
  }

  async end(): Promise<void> {}
  on(): this {
    return this;
  }
}

test('Supabase PostgreSQL provider auto-detects Supavisor transaction, session, and direct modes with TLS enforcement', () => {
  assert.equal(isSupabaseHostname('aws-0-eu-west-1.pooler.supabase.com'), true);
  assert.equal(isSupabaseHostname('db.abcdefghijklmnop.supabase.co'), true);
  assert.equal(isSupabaseHostname('localhost'), false);

  const txEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'supabase_postgres',
    DATABASE_URL:
      'postgresql://curriculum_runtime.projref:StrongRuntimePass!2026@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full',
    PG_POOL_MAX: '4'
  };
  const txCfg = readPostgresConfig(txEnv);
  const txProfile = resolveDatabaseProviderProfile(txEnv);
  assert.equal(txProfile.provider, 'supabase_postgres');
  assert.equal(txProfile.poolMode, 'supavisor_transaction');
  assert.equal(txProfile.isSupabaseHost, true);
  assert.equal(txProfile.supportsAdvisoryLocks, false);
  assert.equal(txProfile.supportsPreparedStatements, false);
  assert.equal(txProfile.port, 6543);
  assert.equal(txCfg.max, 4);
  assert.deepEqual(txCfg.ssl, { rejectUnauthorized: true });

  const sessionProfile = resolveDatabaseProviderProfile({
    NODE_ENV: 'production',
    DATABASE_URL:
      'postgresql://curriculum_runtime.projref:StrongRuntimePass!2026@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=verify-full'
  });
  assert.equal(sessionProfile.provider, 'supabase_postgres');
  assert.equal(sessionProfile.poolMode, 'supavisor_session');
  assert.equal(sessionProfile.supportsAdvisoryLocks, true);

  const directProfile = resolveDatabaseProviderProfile({
    NODE_ENV: 'production',
    DATABASE_URL:
      'postgresql://curriculum_runtime:StrongRuntimePass!2026@db.projref.supabase.co:5432/postgres?sslmode=verify-full'
  });
  assert.equal(directProfile.provider, 'supabase_postgres');
  assert.equal(directProfile.poolMode, 'direct');
  assert.equal(directProfile.supportsAdvisoryLocks, true);

  // Supports optional inline Supabase Root CA certificate for verify-full
  const caPem = '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----';
  const caCfg = readPostgresConfig({
    ...txEnv,
    DATABASE_SSL_CA_CERT: caPem
  });
  assert.deepEqual(caCfg.ssl, { rejectUnauthorized: true, ca: caPem });
  assert.equal(resolveDatabaseProviderProfile({ ...txEnv, DATABASE_SSL_CA_CERT: caPem }).usesCustomCaCert, true);
});

test('Supabase provider rejects Cloud SQL Unix sockets, disabled TLS in production, and invalid CA certificates', () => {
  assert.throws(
    () =>
      readPostgresConfig({
        NODE_ENV: 'production',
        DATABASE_PROVIDER: 'supabase_postgres',
        PGHOST: '/cloudsql/curious-subject-477114-e4:europe-west1:curriculum-postgres-prod',
        PGDATABASE: 'curriculum_platform',
        PGUSER: 'curriculum_runtime',
        PGPASSWORD: 'secret-value',
        PGSSLMODE: 'disable'
      }),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );

  assert.throws(
    () =>
      readPostgresConfig({
        NODE_ENV: 'production',
        DATABASE_PROVIDER: 'supabase_postgres',
        DATABASE_URL:
          'postgresql://curriculum_runtime:secret@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=disable'
      }),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );

  assert.throws(
    () =>
      readPostgresConfig({
        NODE_ENV: 'production',
        DATABASE_URL:
          'postgresql://curriculum_runtime:secret@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full',
        DATABASE_SSL_CA_CERT: 'not-a-valid-pem-certificate'
      }),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );

  // Optional standard PostgreSQL and Cloud SQL providers remain portable when explicitly configured
  const standardProfile = resolveDatabaseProviderProfile({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://app:secret@localhost:5432/curriculum_platform?sslmode=disable'
  });
  assert.equal(standardProfile.provider, 'standard_postgres');
  assert.equal(standardProfile.poolMode, 'direct');
});

test('Migration credentials strictly separate from runtime credentials and reject Supavisor transaction pooling (:6543)', () => {
  const runtimeUrl =
    'postgresql://curriculum_runtime.projref:RuntimePass123!@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full';
  const txMigrationUrl =
    'postgresql://postgres.projref:MigratorPass123!@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full';
  const sessionMigrationUrl =
    'postgresql://postgres.projref:MigratorPass123!@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=verify-full';

  // Production fails closed when MIGRATION_DATABASE_URL is missing
  assert.throws(
    () =>
      readMigrationPostgresConfig({
        NODE_ENV: 'production',
        DATABASE_URL: runtimeUrl
      }),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_missing'
  );

  // Production fails closed when MIGRATION_DATABASE_URL matches runtime DATABASE_URL
  assert.throws(
    () =>
      readMigrationPostgresConfig({
        NODE_ENV: 'production',
        DATABASE_URL: sessionMigrationUrl,
        MIGRATION_DATABASE_URL: sessionMigrationUrl
      }),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );

  // Always rejects Supavisor transaction pooler (:6543) for migrations because of pg_advisory_lock
  assert.throws(
    () =>
      readMigrationPostgresConfig({
        NODE_ENV: 'production',
        DATABASE_URL: runtimeUrl,
        MIGRATION_DATABASE_URL: txMigrationUrl
      }),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );

  // Succeeds with distinct Supavisor session/direct connection on port 5432 even if runtime env specifies supavisor_transaction
  const { config, profile } = readMigrationPostgresConfig({
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'supabase_postgres',
    DATABASE_POOL_MODE: 'supavisor_transaction',
    DATABASE_URL: runtimeUrl,
    MIGRATION_DATABASE_URL: sessionMigrationUrl
  });
  assert.equal(profile.provider, 'supabase_postgres');
  assert.equal(profile.poolMode, 'supavisor_session');
  assert.equal(profile.supportsAdvisoryLocks, true);
  assert.equal(config.port, 5432);
  assert.equal(config.max, 2);
  assert.equal(config.statement_timeout, 120_000);

  // CFIPRE migration target resolution enforces the same rules without leaking credentials
  const cfipreRejected = resolveMigrationDatabaseTarget({
    NODE_ENV: 'production',
    DATABASE_URL: runtimeUrl,
    MIGRATION_DATABASE_URL: txMigrationUrl
  });
  assert.equal(cfipreRejected.resolved, false);
  assert.match(cfipreRejected.error || '', /transaction pooling/i);
  assert.equal((cfipreRejected.targetIdentifier || '').includes('MigratorPass123!'), false);

  const cfipreAccepted = resolveMigrationDatabaseTarget({
    NODE_ENV: 'production',
    DATABASE_URL: runtimeUrl,
    MIGRATION_DATABASE_URL: sessionMigrationUrl
  });
  assert.equal(cfipreAccepted.resolved, true);
  assert.equal(cfipreAccepted.sourceEnvVar, 'MIGRATION_DATABASE_URL');
  assert.equal(cfipreAccepted.targetIdentifier, 'postgres://aws-0-eu-west-1.pooler.supabase.com:5432/postgres');
});

test('Migration 079 fixes Supabase pgcrypto/extensions compatibility cleanly without superuser or Cloud SQL DDL', async () => {
  const migrationsDir = path.join(process.cwd(), 'src', 'db', 'migrations');
  const migrations = await discoverMigrations(migrationsDir);
  assert.ok(migrations.length >= 79, `Expected >= 79 migrations, found ${migrations.length}`);
  const m079 = migrations.find(m => m.version === 79);
  assert.ok(m079, 'Expected migration 079 to exist');
  assert.match(m079.checksum, /^[0-9a-f]{64}$/);

  const executableSql = m079.sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ');
  assert.equal(/(?:^|\n)\s*BEGIN\s*;/i.test(executableSql), false);
  assert.equal(/\b(?:cloudsql|ALTER\s+SYSTEM|CREATE\s+TABLESPACE|SUPERUSER)\b/i.test(executableSql), false);
  assert.equal(/\bpublic\.hmac\s*\(/i.test(executableSql), false);
  assert.match(executableSql, /SET search_path = pg_catalog, public, extensions, production, control_plane/i);
  assert.match(executableSql, /CREATE OR REPLACE FUNCTION production\.verified_authorization_context_kind\(\)/i);
  assert.match(executableSql, /CREATE OR REPLACE FUNCTION production\.current_invitation_token_hash\(\)/i);
  assert.match(executableSql, /CREATE OR REPLACE FUNCTION production\.pgcrypto_hmac_available\(\)/i);
});

test('Transaction-local signed RLS contexts prevent cross-tenant leakage across recycled pooled connections', async () => {
  const pool = new RecordingPool();
  const makePrincipal = (tenantId: string) =>
    createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId,
        role: 'tenant_admin',
        appId: 'curriculum-flow',
        schoolName: `School ${tenantId}`,
        subscriptionTier: 'standard',
        status: 'ACTIVE',
        databaseName: 'postgres',
        storageNamespace: `/${tenantId}`,
        issuer: 'central-iam',
        audience: tenantId,
        issuedAt: 1,
        expiresAt: 2,
        tokenSignature: 'verified',
        permissions: []
      }
    });

  await withTenantTransaction(pool, makePrincipal('tenant-alpha'), async client => {
    await client.query('SELECT id FROM production.students');
  });
  await withTenantTransaction(pool, makePrincipal('tenant-beta'), async client => {
    await client.query('SELECT id FROM production.students');
  });

  assert.equal(pool.released, 2);
  const setConfigCalls = pool.queries.filter(q => q.text.includes('set_config'));
  assert.equal(setConfigCalls.length, 2);
  // Every set_config call uses is_local=true (3rd arg) so Supavisor transaction pooling resets context on COMMIT/ROLLBACK
  for (const call of setConfigCalls) {
    assert.match(call.text, /set_config\('app\.tenant_id', \$1, true\)/);
    assert.match(call.text, /set_config\('app\.authorization_context', \$2, true\)/);
    assert.match(call.text, /set_config\('app\.authorization_context_signature', \$3, true\)/);
  }
  assert.equal(setConfigCalls[0].values?.[0], 'tenant-alpha');
  assert.equal(setConfigCalls[1].values?.[0], 'tenant-beta');

  // Failed transaction rolls back cleanly and releases connection back to pool
  pool.shouldFailNextQuery = false;
  await assert.rejects(
    withTenantTransaction(pool, makePrincipal('tenant-gamma'), async client => {
      pool.shouldFailNextQuery = true;
      await client.query('UPDATE production.students SET name = $1', ['x']);
    })
  );
  assert.equal(pool.queries.at(-1)?.text, 'ROLLBACK');
  assert.equal(pool.released, 3);

  // Control plane principal uses explicit transaction-local scope and rejects tenant roles
  const cpPrincipal = createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: 'control-plane',
      role: 'super_admin',
      userId: 'admin-1',
      email: 'admin@curriculumserver.ng',
      appId: 'curriculum-server',
      schoolName: 'Control Plane',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE',
      databaseName: 'postgres',
      storageNamespace: '/control-plane',
      issuer: 'central-iam',
      audience: 'control-plane',
      issuedAt: 1,
      expiresAt: 2,
      tokenSignature: 'verified',
      permissions: []
    }
  });
  await withControlPlaneTransaction(pool, cpPrincipal, async client => {
    await client.query('SELECT 1');
  });
  assert.equal(pool.released, 4);
  await assert.rejects(
    withControlPlaneTransaction(pool, makePrincipal('tenant-alpha'), async () => undefined),
    /Privileged control-plane authorization is required/
  );
});

test('PlatformReadiness reports Supabase provider profile, pgcrypto extensions, runtime permissions, and SCME hydration distinctly', async () => {
  const runtime = new PostgresRuntime(
    {
      NODE_ENV: 'production',
      DATABASE_PROVIDER: 'supabase_postgres',
      DATABASE_URL:
        'postgresql://curriculum_runtime.projref:StrongRuntimePass!2026@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full',
      PG_POOL_MAX: '4'
    },
    RecordingPool as unknown as PoolConstructor
  );
  const profile = runtime.getProviderProfile();
  assert.ok(profile);
  assert.equal(profile.provider, 'supabase_postgres');
  assert.equal(profile.poolMode, 'supavisor_transaction');

  // Unconfigured / SCME not hydrated reports structured status without leaking secrets
  const unconfigured = await inspectPlatformReadiness(undefined, false, 'configuration_missing', {
    providerProfile: profile,
    scmeHydrated: false
  });
  assert.equal(unconfigured.ready, false);
  assert.equal(unconfigured.database.provider, 'supabase_postgres');
  assert.equal(unconfigured.database.poolMode, 'supavisor_transaction');
  assert.equal(unconfigured.database.extensionsAvailable, false);
  assert.equal(unconfigured.database.rolesAndPermissionsVerified, false);
  assert.equal(unconfigured.database.scmeHydrated, false);
  assert.equal(JSON.stringify(unconfigured).includes('StrongRuntimePass!2026'), false);

  await runtime.close();
});

test('CS-TAME accepts provider-neutral CSTAME_DB_MAX_CONNECTIONS & CSTAME_DB_RESERVED_HEADROOM', () => {
  const valid = loadAndValidateCsTameConfig({
    NODE_ENV: 'production',
    DATABASE_URL:
      'postgresql://curriculum_runtime.projref:StrongRuntimePass!2026@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full',
    CSTAME_COORDINATOR_BACKEND: 'postgresql',
    CSTAME_REQUIRE_DISTRIBUTED_COORDINATOR: 'true',
    CSTAME_DB_MAX_CONNECTIONS: '120',
    CSTAME_DB_RESERVED_HEADROOM: '20',
    CSTAME_UNIFIED_BACKEND_MAX_INSTANCES: '20',
    PG_POOL_MAX: '4',
    CSTAME_MIGRATION_DB_CONNECTIONS: '2',
    CSTAME_ADMIN_DB_CONNECTIONS: '2'
  });
  assert.equal(valid.valid, true);
  assert.equal(valid.capacity.cloudSqlMaxConnections, 120);
  assert.equal(valid.capacity.cloudSqlReservedHeadroom, 20);

  const oversubscribed = loadAndValidateCsTameConfig({
    NODE_ENV: 'production',
    DATABASE_URL:
      'postgresql://curriculum_runtime.projref:StrongRuntimePass!2026@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full',
    CSTAME_COORDINATOR_BACKEND: 'postgresql',
    CSTAME_REQUIRE_DISTRIBUTED_COORDINATOR: 'true',
    CSTAME_DB_MAX_CONNECTIONS: '60',
    CSTAME_DB_RESERVED_HEADROOM: '15',
    CSTAME_UNIFIED_BACKEND_MAX_INSTANCES: '20',
    PG_POOL_MAX: '4'
  });
  assert.equal(oversubscribed.valid, false);
});

test('Cloud Run manifests enforce authoritative DB allocation (unified-backend -> Supabase PG17, curriculum-scme -> dedicated Cloud SQL PG17) and frontend never exposes DB/service-role secrets', () => {
  const unifiedManifest = readFileSync(
    path.join(process.cwd(), 'deploy', 'cloud-run', 'unified-backend-service.yaml'),
    'utf8'
  );
  const scmeManifest = readFileSync(
    path.join(process.cwd(), 'deploy', 'cloud-run', 'curriculum-scme-service.yaml'),
    'utf8'
  );

  // Central shared platform (`unified-backend`): MUST remain on Supabase PostgreSQL 17 with zero Cloud SQL attachment
  assert.equal(
    unifiedManifest.includes('run.googleapis.com/cloudsql-instances'),
    false,
    'unified-backend-service.yaml must not attach Cloud SQL instances in Supabase production mode'
  );
  assert.match(unifiedManifest, /name:\s*DATABASE_PROVIDER\s*\n\s*value:\s*"supabase_postgres"/);
  assert.match(unifiedManifest, /name:\s*DATABASE_POOL_MODE\s*\n\s*value:\s*"supavisor_transaction"/);
  assert.match(unifiedManifest, /name:\s*PGSSLMODE\s*\n\s*value:\s*"verify-full"/);
  assert.match(unifiedManifest, /name:\s*curriculum-postgres-runtime-url/);

  // Standalone SCME (`curriculum-scme`): MUST target dedicated Cloud SQL PG17 database (`curriculum_scme`) with ZERO Supabase fallback
  assert.equal(
    scmeManifest.includes('run.googleapis.com/cloudsql-instances'),
    true,
    'curriculum-scme-service.yaml must attach the existing shared-core Cloud SQL instance'
  );
  assert.match(scmeManifest, /name:\s*DATABASE_PROVIDER\s*\n\s*value:\s*"cloud_sql_postgres"/);
  assert.match(scmeManifest, /name:\s*DATABASE_POOL_MODE\s*\n\s*value:\s*"direct"/);
  assert.match(scmeManifest, /name:\s*SCME_DATABASE_NAME\s*\n\s*value:\s*"curriculum_scme"/);
  assert.match(scmeManifest, /name:\s*PGSSLMODE\s*\n\s*value:\s*"verify-full"/);
  assert.match(scmeManifest, /name:\s*curriculum-scme-postgres-runtime-url/);
  assert.equal(scmeManifest.includes('supabase_postgres'), false, 'SCME manifest must never fall back to Supabase');
  assert.equal(scmeManifest.includes('supavisor_transaction'), false, 'SCME manifest must never use Supavisor pooling');
  assert.equal(scmeManifest.includes('curriculum-postgres-runtime-url'), false, 'SCME manifest must never reuse central Supabase DB secret');

  // Scan frontend src/ (excluding src/db/) to verify zero DB URL or Supabase service-role exposure
  const srcRoot = path.join(process.cwd(), 'src');
  const violations: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (full === path.join(srcRoot, 'db')) continue;
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx|js|jsx|html)$/.test(entry)) {
        const text = readFileSync(full, 'utf8');
        if (/\b(?:DATABASE_URL|MIGRATION_DATABASE_URL|SUPABASE_SERVICE_ROLE_KEY)\b/.test(text)) {
          violations.push(path.relative(process.cwd(), full));
        }
      }
    }
  };
  walk(srcRoot);
  assert.deepEqual(violations, [], `Frontend files must never reference server DB/Supabase secrets: ${violations.join(', ')}`);
});

test('School provisioning contract verification preserves both shared-database and standalone school database strategies', () => {
  const signingKey = 'school-provisioning-contract-signing-key-32-chars';
  const now = Date.now();
  const baseContract = {
    version: 1 as const,
    contractId: '11111111-1111-4111-8111-111111111111',
    approvalId: '22222222-2222-4222-8222-222222222222',
    tenantId: '33333333-3333-4333-8333-333333333333',
    applicationInstanceId: '44444444-4444-4444-8444-444444444444',
    issuer: 'cipa-control-plane',
    audience: 'curriculum-tenant-database-provisioner' as const,
    issuedAt: new Date(now - 5_000).toISOString(),
    expiresAt: new Date(now + 120_000).toISOString(),
    storageStrategy: 'platform_storage' as const,
    region: 'europe-west1'
  };

  for (const strategy of ['shared_schema_isolated', 'dedicated_database'] as const) {
    const payload: TenantProvisioningContract = { ...baseContract, databaseStrategy: strategy };
    const signature = signTenantProvisioningContract(payload, signingKey);
    const verified = verifyTenantProvisioningContract(
      { payload, signature },
      { signingKey, expectedIssuer: 'cipa-control-plane', now }
    );
    assert.equal(verified.databaseStrategy, strategy);
  }
});

// ============================================================================
// PHASE C: Unconditional Migration Credential Separation (TypeScript + Shell)
// ============================================================================

test('Phase C [1-5]: Migration credential separation fails closed without MIGRATION_DATABASE_URL across all environments, rejects shell fallback, and keeps runtime manifests isolated', () => {
  const runtimeUrl =
    'postgresql://curriculum_runtime.projref:RuntimePass123!@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full';
  const sessionMigrationUrl =
    'postgresql://postgres.projref:MigratorPass123!@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=verify-full';
  const directMigrationUrl =
    'postgresql://postgres:MigratorPass123!@db.projref.supabase.co:5432/postgres?sslmode=verify-full';

  // 1 & 2. Missing MIGRATION_DATABASE_URL (and DATABASE_URL-only) fails immediately in BOTH production and non-production
  for (const nodeEnv of ['production', 'staging', 'development', 'test']) {
    assert.throws(
      () => readMigrationPostgresConfig({ NODE_ENV: nodeEnv }),
      (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_missing'
    );
    assert.throws(
      () => readMigrationPostgresConfig({ NODE_ENV: nodeEnv, DATABASE_URL: runtimeUrl }),
      (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_missing'
    );
    const cfipreOnlyRuntime = resolveMigrationDatabaseTarget({ NODE_ENV: nodeEnv, DATABASE_URL: runtimeUrl });
    assert.equal(cfipreOnlyRuntime.resolved, false);
    assert.equal(cfipreOnlyRuntime.sourceEnvVar, 'none');
    assert.match(cfipreOnlyRuntime.error || '', /prohibited/i);

    // 3. Identical MIGRATION_DATABASE_URL === DATABASE_URL fails immediately in ALL environments
    assert.throws(
      () =>
        readMigrationPostgresConfig({
          NODE_ENV: nodeEnv,
          DATABASE_URL: sessionMigrationUrl,
          MIGRATION_DATABASE_URL: sessionMigrationUrl
        }),
      (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
    );
    const cfipreIdentical = resolveMigrationDatabaseTarget({
      NODE_ENV: nodeEnv,
      DATABASE_URL: sessionMigrationUrl,
      MIGRATION_DATABASE_URL: sessionMigrationUrl
    });
    assert.equal(cfipreIdentical.resolved, false);
    assert.match(cfipreIdentical.error || '', /must not match runtime DATABASE_URL/i);
  }

  // 4. Distinct valid MIGRATION_DATABASE_URL on direct or Supavisor session (:5432) succeeds
  const directResult = readMigrationPostgresConfig({
    NODE_ENV: 'production',
    DATABASE_URL: runtimeUrl,
    MIGRATION_DATABASE_URL: directMigrationUrl
  });
  assert.equal(directResult.profile.poolMode, 'direct');
  assert.equal(directResult.config.port, 5432);
  assert.equal(directResult.profile.supportsAdvisoryLocks, true);

  // 2b. Shell scripts MUST fail immediately with non-zero exit when only DATABASE_URL is provided
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: runtimeUrl, NODE_ENV: 'development' };
  delete baseEnv.MIGRATION_DATABASE_URL;

  const runMigShell = spawnSync('bash', ['scripts/run-migrations.sh', '--dry-run'], {
    cwd: process.cwd(),
    env: baseEnv,
    encoding: 'utf8'
  });
  assert.notEqual(runMigShell.status, 0, 'scripts/run-migrations.sh must exit non-zero when only DATABASE_URL is set');
  assert.match(runMigShell.stderr, /MIGRATION_DATABASE_URL must be explicitly set/i);

  const provisionShell = spawnSync(
    'bash',
    ['deploy/provision-postgresql-databases.sh', '--mode=supabase', '--action=dry-run'],
    {
      cwd: process.cwd(),
      env: baseEnv,
      encoding: 'utf8'
    }
  );
  assert.notEqual(
    provisionShell.status,
    0,
    'deploy/provision-postgresql-databases.sh must exit non-zero when only DATABASE_URL is set'
  );
  assert.match(provisionShell.stderr, /MIGRATION_DATABASE_URL/i);

  const tenantShell = spawnSync(
    'bash',
    ['scripts/provision-tenant-db.sh', '11111111-1111-4111-8111-111111111111', '--dry-run'],
    {
      cwd: process.cwd(),
      env: baseEnv,
      encoding: 'utf8'
    }
  );
  assert.notEqual(tenantShell.status, 0, 'scripts/provision-tenant-db.sh must exit non-zero when only DATABASE_URL is set');
  assert.match(tenantShell.stderr, /MIGRATION_DATABASE_URL must be explicitly set/i);

  // 5. Runtime Cloud Run manifests MUST NEVER mount MIGRATION_DATABASE_URL
  for (const manifestFile of ['unified-backend-service.yaml', 'curriculum-scme-service.yaml']) {
    const content = readFileSync(path.join(process.cwd(), 'deploy', 'cloud-run', manifestFile), 'utf8');
    assert.equal(
      content.includes('MIGRATION_DATABASE_URL'),
      false,
      `Runtime Cloud Run manifest ${manifestFile} must never mount MIGRATION_DATABASE_URL`
    );
  }
});

// ============================================================================
// PHASE D: Supavisor Pool Mode, Port, Hostname & .env.example Consistency
// ============================================================================

test('Phase D: Supavisor connection validation rejects every inconsistent mode/port/host/query combination and preserves DATABASE_URL port over ambient PGPORT', () => {
  // 1. .env.example MUST keep DATABASE_POOL_MODE and PGPORT mutually consistent
  const envExample = readFileSync(path.join(process.cwd(), '.env.example'), 'utf8');
  const poolModeMatch = envExample.match(/^DATABASE_POOL_MODE=(.+)$/m);
  const pgPortMatch = envExample.match(/^PGPORT=(.+)$/m);
  assert.ok(poolModeMatch && pgPortMatch, '.env.example must define DATABASE_POOL_MODE and PGPORT');
  if (poolModeMatch[1].trim() === 'supavisor_transaction') {
    assert.equal(pgPortMatch[1].trim(), '6543', '.env.example with DATABASE_POOL_MODE=supavisor_transaction MUST set PGPORT=6543');
  }

  // 2. Valid profiles succeed
  const validDirect = resolveDatabaseProviderProfile({
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'supabase_postgres',
    DATABASE_POOL_MODE: 'direct',
    DATABASE_URL: 'postgresql://app:SecretPass123!@db.projref.supabase.co:5432/postgres?sslmode=verify-full'
  });
  assert.equal(validDirect.poolMode, 'direct');
  assert.equal(validDirect.port, 5432);

  const validSession = resolveDatabaseProviderProfile({
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'supabase_postgres',
    DATABASE_POOL_MODE: 'supavisor_session',
    DATABASE_URL: 'postgresql://app.projref:SecretPass123!@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=verify-full'
  });
  assert.equal(validSession.poolMode, 'supavisor_session');
  assert.equal(validSession.port, 5432);

  const validTransaction = resolveDatabaseProviderProfile({
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'supabase_postgres',
    DATABASE_POOL_MODE: 'supavisor_transaction',
    DATABASE_URL: 'postgresql://app.projref:SecretPass123!@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
  });
  assert.equal(validTransaction.poolMode, 'supavisor_transaction');
  assert.equal(validTransaction.port, 6543);

  // 3. Ambient PGPORT=5432 MUST NOT override port 6543 in DATABASE_URL
  const urlWithAmbientPgPort = readPostgresConfig({
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'supabase_postgres',
    DATABASE_POOL_MODE: 'supavisor_transaction',
    PGPORT: '5432',
    DATABASE_URL: 'postgresql://app.projref:SecretPass123!@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
  });
  assert.equal(urlWithAmbientPgPort.port, 6543);

  // 4. Every inconsistent mode / port / host / query combination MUST fail closed with configuration_malformed
  const invalidEnvs: Array<{ label: string; env: NodeJS.ProcessEnv }> = [
    {
      label: 'supavisor_transaction + PGPORT=5432 (explicit PG*)',
      env: {
        NODE_ENV: 'production',
        DATABASE_PROVIDER: 'supabase_postgres',
        DATABASE_POOL_MODE: 'supavisor_transaction',
        PGHOST: 'aws-0-eu-west-1.pooler.supabase.com',
        PGPORT: '5432',
        PGDATABASE: 'postgres',
        PGUSER: 'curriculum_runtime.projref',
        PGPASSWORD: 'SecretPass123!',
        PGSSLMODE: 'verify-full'
      }
    },
    {
      label: 'supavisor_transaction + URL :5432',
      env: {
        NODE_ENV: 'production',
        DATABASE_POOL_MODE: 'supavisor_transaction',
        DATABASE_URL: 'postgresql://app.projref:SecretPass123!@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=verify-full'
      }
    },
    {
      label: 'supavisor_transaction + direct Supabase host db.<ref>.supabase.co',
      env: {
        NODE_ENV: 'production',
        DATABASE_POOL_MODE: 'supavisor_transaction',
        DATABASE_URL: 'postgresql://app:SecretPass123!@db.projref.supabase.co:6543/postgres?sslmode=verify-full'
      }
    },
    {
      label: 'supavisor_session + port 6543',
      env: {
        NODE_ENV: 'production',
        DATABASE_POOL_MODE: 'supavisor_session',
        DATABASE_URL: 'postgresql://app.projref:SecretPass123!@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
      }
    },
    {
      label: 'supavisor_session + direct Supabase host db.<ref>.supabase.co',
      env: {
        NODE_ENV: 'production',
        DATABASE_POOL_MODE: 'supavisor_session',
        DATABASE_URL: 'postgresql://app:SecretPass123!@db.projref.supabase.co:5432/postgres?sslmode=verify-full'
      }
    },
    {
      label: 'direct + pooler host *.pooler.supabase.com',
      env: {
        NODE_ENV: 'production',
        DATABASE_POOL_MODE: 'direct',
        DATABASE_URL: 'postgresql://app.projref:SecretPass123!@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=verify-full'
      }
    },
    {
      label: 'supavisor_session + ?pgbouncer=true conflict',
      env: {
        NODE_ENV: 'production',
        DATABASE_POOL_MODE: 'supavisor_session',
        DATABASE_URL: 'postgresql://app.projref:SecretPass123!@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=verify-full&pgbouncer=true'
      }
    },
    {
      label: 'supavisor_transaction + ?pool_mode=session conflict',
      env: {
        NODE_ENV: 'production',
        DATABASE_POOL_MODE: 'supavisor_transaction',
        DATABASE_URL: 'postgresql://app.projref:SecretPass123!@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full&pool_mode=session'
      }
    }
  ];

  for (const tc of invalidEnvs) {
    assert.throws(
      () => readPostgresConfig(tc.env),
      (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed',
      `Expected configuration_malformed for invalid profile: ${tc.label}`
    );
  }
});

