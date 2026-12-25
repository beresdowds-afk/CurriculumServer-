import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { PoolClient, PoolConfig, QueryResult, QueryResultRow } from 'pg';
import {
  buildMigrationEnvironment,
  CloudSqlPostgresAdapter,
  createDatabaseProviderAdapter,
  DatabaseFailure,
  PostgresRuntime,
  readMigrationPostgresConfig,
  readPostgresConfig,
  resolveDatabaseProviderProfile,
  selectDatabaseProviderForDeployment,
  StandardPostgresAdapter,
  SupabasePostgresAdapter,
  validateConnectionBudget,
  type DatabaseClient,
  type DatabasePool,
  type PoolConstructor
} from './postgres';
import { createVerifiedTenantPrincipal } from './tenantContext';
import { PostgresScmeRepository } from '../scme/postgresScmeRepository';
import {
  resolveContractDatabaseProvider,
  signTenantProvisioningContract,
  TenantDatabaseProvisioningService,
  TenantProvisioningError,
  verifyTenantProvisioningContract,
  type ApprovedProvisioningDecision,
  type ProvisioningRepository,
  type ProvisioningResource,
  type TenantProvisioningContract,
  type TenantProvisioningProviders
} from '../tenantDatabaseProvisioner';
import type {
  PiamVerificationAdapter,
  PiamVerificationRequest,
  PiamVerificationResult
} from '../piamVerificationAdapter';

const TEST_CONTROL_PLANE_SECRET = 'adapter-test-control-plane-key-at-least-32-chars';
process.env.CONTROL_PLANE_SECRET ||= TEST_CONTROL_PLANE_SECRET;

function fakeResult<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] };
}

class MockAdapterPool implements DatabasePool {
  ended = false;
  released = 0;
  queries: Array<{ text: string; values?: unknown[] }> = [];
  queryHandler?: (text: string, values?: unknown[]) => Promise<QueryResult<Record<string, unknown>>> | QueryResult<Record<string, unknown>>;
  txQueryHandler?: (text: string, values?: unknown[]) => Promise<QueryResult<Record<string, unknown>>> | QueryResult<Record<string, unknown>>;

  constructor(public readonly config: PoolConfig = {}) {}

  async query<R extends QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>> {
    this.queries.push({ text, values });
    if (this.queryHandler) {
      return (await this.queryHandler(text, values)) as unknown as QueryResult<R>;
    }
    return fakeResult<R>();
  }

  async connect(): Promise<DatabaseClient> {
    return {
      query: async <R extends QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>> => {
        this.queries.push({ text, values });
        if (this.txQueryHandler) {
          return (await this.txQueryHandler(text, values)) as unknown as QueryResult<R>;
        }
        return fakeResult<R>();
      },
      release: () => {
        this.released += 1;
      }
    };
  }

  async end(): Promise<void> {
    this.ended = true;
  }

  on(): this {
    return this;
  }
}

function poolFactory(capture: { pool?: MockAdapterPool }): PoolConstructor {
  return class extends MockAdapterPool {
    constructor(config: PoolConfig) {
      super(config);
      capture.pool = this;
    }
  } as PoolConstructor;
}

class CallbackQueryPool implements DatabasePool {
  ended = false;
  released = 0;
  queries: Array<{ text: string; values?: unknown[] }> = [];

  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> {
    return new Promise((resolve, reject) => {
      this.connect((err, client, done) => {
        if (err || !client) {
          reject(err ?? new Error('Callback connection returned no client.'));
          return;
        }

        void client.query<R>(text, values).then(resolve, reject).finally(() => done());
      });
    });
  }

  connect(): Promise<DatabaseClient>;
  connect(
    callback: (
      err: Error | undefined,
      client: PoolClient | undefined,
      done: PoolClient['release']
    ) => void
  ): void;
  connect(
    callback?: (
      err: Error | undefined,
      client: PoolClient | undefined,
      done: PoolClient['release']
    ) => void
  ): Promise<DatabaseClient> | void {
    const client: DatabaseClient = {
      query: async <R extends QueryResultRow>(
        text: string,
        values?: unknown[]
      ): Promise<QueryResult<R>> => {
        this.queries.push({ text, values });
        return fakeResult<R>();
      },
      release: () => {
        this.released += 1;
      }
    };

    if (callback) {
      callback(undefined, client as PoolClient, () => {
        this.released += 1;
      });
      return;
    }

    return Promise.resolve(client);
  }

  async end(): Promise<void> {
    this.ended = true;
  }

  on(): this {
    return this;
  }
}

test('shared pool preserves callback and Promise connect overloads', async () => {
  const capture: { pool?: CallbackQueryPool } = {};

  const factory: PoolConstructor = class extends CallbackQueryPool {
    constructor(_config: PoolConfig) {
      super();
      capture.pool = this;
    }
  };

  const runtime = new PostgresRuntime(
    {
      NODE_ENV: 'development',
      DATABASE_PROVIDER: 'standard_postgres',
      DATABASE_URL:
        'postgresql://curriculum_runtime:local-test@127.0.0.1:5432/curriculum_test?sslmode=disable'
    },
    factory
  );

  assert.equal(runtime.configured, true);

  const result = await runtime.query('SELECT 1');
  assert.equal(result.rowCount, 0);
  assert.equal(capture.pool!.queries.length, 1);
  assert.equal(capture.pool!.released, 1);

  let callbackCount = 0;

  await new Promise<void>((resolve, reject) => {
    runtime.getPool().connect((err, client, done) => {
      callbackCount += 1;

      if (err || !client) {
        reject(err ?? new Error('Callback connection returned no client.'));
        return;
      }

      done();
      resolve();
    });
  });

  assert.equal(callbackCount, 1);
  assert.equal(capture.pool!.released, 2);

  const client = await runtime.getPool().connect();
  client.release();

  assert.equal(capture.pool!.released, 3);
  assert.ok(runtime.getPoolMetrics().sampleCount >= 3);

  await runtime.close();
  assert.equal(capture.pool!.ended, true);
});

// ---------------------------------------------------------------------------
// 1. Provider Selection Tests
// ---------------------------------------------------------------------------

test('Provider selection enforces governing deployment-architecture matrix deterministically', () => {
  const sharedPlatform = selectDatabaseProviderForDeployment({
    deploymentType: 'shared_platform',
    nodeEnv: 'production'
  });
  assert.equal(sharedPlatform.provider, 'supabase_postgres');
  assert.equal(sharedPlatform.isolationModel, 'shared_schema_isolated');
  assert.equal(sharedPlatform.defaultPoolMode, 'supavisor_transaction');
  assert.equal(sharedPlatform.ownership, 'platform_managed_supabase');

  const sharedSchool = selectDatabaseProviderForDeployment({
    deploymentType: 'shared_school_tenant',
    nodeEnv: 'production'
  });
  assert.equal(sharedSchool.provider, 'supabase_postgres');
  assert.equal(sharedSchool.isolationModel, 'shared_schema_isolated');

  const customerGcp = selectDatabaseProviderForDeployment({
    deploymentType: 'customer_owned_gcp_project',
    customerProjectId: 'customer-school-prod-01',
    nodeEnv: 'production'
  });
  assert.equal(customerGcp.provider, 'cloud_sql_postgres');
  assert.equal(customerGcp.isolationModel, 'standalone_cloud_sql');
  assert.equal(customerGcp.defaultPoolMode, 'direct');
  assert.equal(customerGcp.ownership, 'customer_owned_cloud_sql');

  const standaloneCloudSql = selectDatabaseProviderForDeployment({
    deploymentType: 'standalone_school',
    configuredProvider: 'cloud_sql_postgres',
    nodeEnv: 'production'
  });
  assert.equal(standaloneCloudSql.provider, 'cloud_sql_postgres');
  assert.equal(standaloneCloudSql.isolationModel, 'standalone_cloud_sql');

  const dedicatedSupabaseProject = selectDatabaseProviderForDeployment({
    deploymentType: 'dedicated_school_database',
    configuredProvider: 'supabase_postgres',
    requestedIsolationModel: 'separate_supabase_project',
    nodeEnv: 'production'
  });
  assert.equal(dedicatedSupabaseProject.provider, 'supabase_postgres');
  assert.equal(dedicatedSupabaseProject.isolationModel, 'separate_supabase_project');

  const localDev = selectDatabaseProviderForDeployment({
    deploymentType: 'local_development',
    nodeEnv: 'development'
  });
  assert.equal(localDev.provider, 'standard_postgres');
  assert.equal(localDev.defaultPoolMode, 'direct');

  // Shared platform and shared school tenant MUST reject Cloud SQL
  assert.throws(
    () =>
      selectDatabaseProviderForDeployment({
        deploymentType: 'shared_platform',
        configuredProvider: 'cloud_sql_postgres',
        nodeEnv: 'production'
      }),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );
  assert.throws(
    () =>
      selectDatabaseProviderForDeployment({
        deploymentType: 'shared_school_tenant',
        configuredProvider: 'cloud_sql_postgres',
        nodeEnv: 'production'
      }),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );
  // Shared school tenant MUST NOT allocate a separate database
  assert.throws(
    () =>
      selectDatabaseProviderForDeployment({
        deploymentType: 'shared_school_tenant',
        requestedIsolationModel: 'separate_database',
        nodeEnv: 'production'
      }),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );
  // Customer-owned GCP project requires valid project ID and rejects Supabase
  assert.throws(
    () =>
      selectDatabaseProviderForDeployment({
        deploymentType: 'customer_owned_gcp_project',
        nodeEnv: 'production'
      }),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );
  assert.throws(
    () =>
      selectDatabaseProviderForDeployment({
        deploymentType: 'customer_owned_gcp_project',
        customerProjectId: 'customer-school-prod-01',
        configuredProvider: 'supabase_postgres',
        nodeEnv: 'production'
      }),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );
});

test('Provider selection ignores ambient GCP_PROJECT_ID and rejects conflicting or ambiguous env configs fail-closed', () => {
  // Presence of GCP_PROJECT_ID / GOOGLE_CLOUD_PROJECT MUST NOT select Cloud SQL
  const supabaseWithGcpEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    GCP_PROJECT_ID: 'curious-subject-477114-e4',
    GOOGLE_CLOUD_PROJECT: 'curious-subject-477114-e4',
    DATABASE_URL:
      'postgresql://curriculum_runtime.projref:StrongPass!2026@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
  };
  const supabaseAdapter = createDatabaseProviderAdapter(supabaseWithGcpEnv, MockAdapterPool as PoolConstructor);
  assert.ok(supabaseAdapter instanceof SupabasePostgresAdapter);
  assert.equal(supabaseAdapter.provider, 'supabase_postgres');

  // Presence of ambient SUPABASE_URL MUST NOT override explicit Cloud SQL configuration
  const cloudSqlWithAmbientSupabaseVar: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'cloud_sql_postgres',
    SUPABASE_URL: 'https://unused.supabase.co',
    PGHOST: '/cloudsql/customer-proj-01:europe-west1:school-db-01',
    PGDATABASE: 'school_prod',
    PGUSER: 'curriculum_runtime',
    PGPASSWORD: 'StrongCloudSqlPassword!2026',
    PGSSLMODE: 'disable'
  };
  const cloudSqlAdapter = createDatabaseProviderAdapter(
    cloudSqlWithAmbientSupabaseVar,
    MockAdapterPool as PoolConstructor
  );
  assert.ok(cloudSqlAdapter instanceof CloudSqlPostgresAdapter);
  assert.equal(cloudSqlAdapter.provider, 'cloud_sql_postgres');

  // Missing configuration fails closed with configuration_missing
  assert.throws(
    () => createDatabaseProviderAdapter({}, MockAdapterPool as PoolConstructor),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_missing'
  );

  // Conflicting provider + host combinations fail closed
  const conflictingEnvs: NodeJS.ProcessEnv[] = [
    // Cloud SQL provider + Supabase hostname
    {
      NODE_ENV: 'production',
      DATABASE_PROVIDER: 'cloud_sql_postgres',
      DATABASE_URL:
        'postgresql://curriculum_runtime:secret@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
    },
    // Cloud SQL provider + supavisor_transaction pool mode
    {
      NODE_ENV: 'production',
      DATABASE_PROVIDER: 'cloud_sql_postgres',
      DATABASE_POOL_MODE: 'supavisor_transaction',
      DATABASE_URL: 'postgresql://curriculum_runtime:secret@10.20.0.5:5432/school_db?sslmode=verify-full'
    },
    // Supabase provider + CLOUD_SQL_CONNECTION_NAME
    {
      NODE_ENV: 'production',
      DATABASE_PROVIDER: 'supabase_postgres',
      CLOUD_SQL_CONNECTION_NAME: 'customer-proj-01:europe-west1:school-db-01',
      DATABASE_URL:
        'postgresql://curriculum_runtime.projref:secret@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
    },
    // Standard provider + /cloudsql/ socket
    {
      NODE_ENV: 'development',
      DATABASE_PROVIDER: 'standard_postgres',
      PGHOST: '/cloudsql/customer-proj-01:europe-west1:school-db-01',
      PGDATABASE: 'school_db',
      PGUSER: 'curriculum_runtime',
      PGPASSWORD: 'secret'
    },
    // Ambiguous CLOUD_SQL_CONNECTION_NAME without DATABASE_PROVIDER=cloud_sql_postgres
    {
      NODE_ENV: 'production',
      CLOUD_SQL_CONNECTION_NAME: 'customer-proj-01:europe-west1:school-db-01',
      DATABASE_URL: 'postgresql://curriculum_runtime:secret@10.20.0.5:5432/school_db?sslmode=verify-full'
    },
    // Shared platform deployment type assigned to Cloud SQL
    {
      NODE_ENV: 'production',
      DATABASE_DEPLOYMENT_TYPE: 'shared_platform',
      DATABASE_PROVIDER: 'cloud_sql_postgres',
      PGHOST: '/cloudsql/customer-proj-01:europe-west1:school-db-01',
      PGDATABASE: 'curriculum',
      PGUSER: 'curriculum_runtime',
      PGPASSWORD: 'secret'
    },
    // Supabase management token accidentally passed as DATABASE_URL password
    {
      NODE_ENV: 'production',
      DATABASE_PROVIDER: 'supabase_postgres',
      DATABASE_URL:
        'postgresql://curriculum_runtime.projref:sbp_1234567890abcdef1234567890abcdef@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
    }
  ];

  for (const badEnv of conflictingEnvs) {
    assert.throws(
      () => createDatabaseProviderAdapter(badEnv, MockAdapterPool as PoolConstructor),
      (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
    );
  }
});

// ---------------------------------------------------------------------------
// 2. Supabase Adapter Tests
// ---------------------------------------------------------------------------

test('SupabasePostgresAdapter supports direct, session, and transaction pooling, TLS/CA, restricted runtime identity, and migration separation', async () => {
  const caPem = '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----';

  // Transaction pooling (:6543) with Root CA
  const txCapture: { pool?: MockAdapterPool } = {};
  const txAdapter = SupabasePostgresAdapter.fromEnv(
    {
      NODE_ENV: 'production',
      DATABASE_PROVIDER: 'supabase_postgres',
      DATABASE_POOL_MODE: 'supavisor_transaction',
      DATABASE_URL:
        'postgresql://curriculum_runtime.projref:StrongRuntimePass!2026@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full',
      DATABASE_SSL_CA_CERT: caPem,
      ENFORCE_RESTRICTED_SUPABASE_RUNTIME_USER: 'true',
      PG_POOL_MAX: '5'
    },
    poolFactory(txCapture)
  );
  assert.equal(txAdapter.provider, 'supabase_postgres');
  assert.equal(txAdapter.profile.poolMode, 'supavisor_transaction');
  assert.equal(txAdapter.profile.supportsAdvisoryLocks, false);
  assert.equal(txAdapter.profile.supportsPreparedStatements, false);
  assert.equal(txAdapter.profile.usesCustomCaCert, true);
  assert.deepEqual(txCapture.pool?.config.ssl, { rejectUnauthorized: true, ca: caPem });

  // Validate restricted runtime identity succeeds for curriculum_runtime
  txCapture.pool!.queryHandler = async () =>
    fakeResult([{ role_name: 'curriculum_runtime', superuser: false, bypass_rls: false }]);
  const goodIdentity = await txAdapter.validateRuntimeIdentity();
  assert.equal(goodIdentity.valid, true);
  assert.equal(goodIdentity.roleName, 'curriculum_runtime');

  // Validate restricted runtime identity fails for privileged roles / BYPASSRLS / superuser
  txCapture.pool!.queryHandler = async () =>
    fakeResult([{ role_name: 'postgres', superuser: true, bypass_rls: true }]);
  const badIdentity = await txAdapter.validateRuntimeIdentity();
  assert.equal(badIdentity.valid, false);
  assert.equal(badIdentity.isSuperuser, true);
  assert.equal(badIdentity.hasBypassRls, true);
  assert.equal(badIdentity.isPrivilegedDefaultRole, true);
  assert.ok(badIdentity.reasons.length >= 3);

  // Rejects postgres user at config level when ENFORCE_RESTRICTED_SUPABASE_RUNTIME_USER=true
  assert.throws(
    () =>
      SupabasePostgresAdapter.fromEnv(
        {
          NODE_ENV: 'production',
          DATABASE_PROVIDER: 'supabase_postgres',
          ENFORCE_RESTRICTED_SUPABASE_RUNTIME_USER: 'true',
          DATABASE_URL:
            'postgresql://postgres.projref:StrongPass!2026@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
        },
        MockAdapterPool as PoolConstructor
      ),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );

  // Session pooling (:5432) and Direct (:5432)
  const sessionAdapter = SupabasePostgresAdapter.fromEnv(
    {
      NODE_ENV: 'production',
      DATABASE_PROVIDER: 'supabase_postgres',
      DATABASE_POOL_MODE: 'supavisor_session',
      DATABASE_URL:
        'postgresql://curriculum_runtime.projref:StrongPass!2026@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=verify-full'
    },
    MockAdapterPool as PoolConstructor
  );
  assert.equal(sessionAdapter.profile.poolMode, 'supavisor_session');
  assert.equal(sessionAdapter.profile.supportsAdvisoryLocks, true);

  const directAdapter = SupabasePostgresAdapter.fromEnv(
    {
      NODE_ENV: 'production',
      DATABASE_PROVIDER: 'supabase_postgres',
      DATABASE_POOL_MODE: 'direct',
      DATABASE_URL:
        'postgresql://curriculum_runtime:StrongPass!2026@db.projref.supabase.co:5432/postgres?sslmode=verify-full'
    },
    MockAdapterPool as PoolConstructor
  );
  assert.equal(directAdapter.profile.poolMode, 'direct');
  assert.equal(directAdapter.profile.supportsAdvisoryLocks, true);

  // Migrations reject transaction pooling (:6543) and identical runtime URL, succeed on :5432 session/direct
  assert.throws(
    () =>
      txAdapter.validateMigrationEnvironment({
        NODE_ENV: 'production',
        DATABASE_PROVIDER: 'supabase_postgres',
        DATABASE_URL:
          'postgresql://curriculum_runtime.projref:RuntimePass!2026@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full',
        MIGRATION_DATABASE_URL:
          'postgresql://curriculum_migrator.projref:MigratorPass!2026@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
      }),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );

  const validMigration = txAdapter.validateMigrationEnvironment({
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'supabase_postgres',
    DATABASE_POOL_MODE: 'supavisor_transaction',
    DATABASE_URL:
      'postgresql://curriculum_runtime.projref:RuntimePass!2026@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full',
    MIGRATION_DATABASE_URL:
      'postgresql://curriculum_migrator.projref:MigratorPass!2026@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=verify-full'
  });
  assert.equal(validMigration.profile.provider, 'supabase_postgres');
  assert.equal(validMigration.profile.poolMode, 'supavisor_session');
  assert.equal(validMigration.profile.supportsAdvisoryLocks, true);

  // Readiness check surfaces provider profile metadata cleanly
  txCapture.pool!.queryHandler = async () => {
    throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
  };
  const readiness = await txAdapter.verifyReadiness({ scmeHydrated: true });
  assert.equal(readiness.database.provider, 'supabase_postgres');
  assert.equal(readiness.database.poolMode, 'supavisor_transaction');
  assert.equal(readiness.database.hostKind, 'tcp');
  assert.equal(readiness.database.sslMode, 'verify-full');
  assert.equal(readiness.database.error, 'unavailable');

  await txAdapter.close();
  await sessionAdapter.close();
  await directAdapter.close();
});

// ---------------------------------------------------------------------------
// 3. Cloud SQL Adapter Tests
// ---------------------------------------------------------------------------

test('CloudSqlPostgresAdapter supports Unix sockets (PGHOST, URL ?host=, CLOUD_SQL_CONNECTION_NAME), TLS TCP, budgets, migrations, and readiness', async () => {
  const caPem = '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----';

  // (a) Unix socket via PGHOST
  const socketCapture: { pool?: MockAdapterPool } = {};
  const socketAdapter = CloudSqlPostgresAdapter.fromEnv(
    {
      NODE_ENV: 'production',
      DATABASE_PROVIDER: 'cloud_sql_postgres',
      DATABASE_DEPLOYMENT_TYPE: 'customer_owned_gcp_project',
      CUSTOMER_GCP_PROJECT_ID: 'customer-school-prod-01',
      PGHOST: '/cloudsql/customer-school-prod-01:europe-west1:school-db-01',
      PGDATABASE: 'school_prod',
      PGUSER: 'curriculum_runtime',
      PGPASSWORD: 'StrongCloudSqlPass!2026',
      PGSSLMODE: 'disable',
      PG_POOL_MAX: '6',
      CLOUD_SQL_MAX_INSTANCES: '10',
      CLOUD_SQL_INSTANCE_MAX_CONNECTIONS: '100',
      CLOUD_SQL_RESERVED_CONNECTIONS: '20'
    },
    poolFactory(socketCapture)
  );
  assert.equal(socketAdapter.provider, 'cloud_sql_postgres');
  assert.equal(socketAdapter.profile.hostKind, 'unix_socket');
  assert.equal(socketAdapter.profile.poolMode, 'direct');
  assert.equal(socketAdapter.profile.supportsAdvisoryLocks, true);
  assert.equal(
    socketAdapter.profile.cloudSqlInstanceConnectionName,
    'customer-school-prod-01:europe-west1:school-db-01'
  );
  assert.equal(socketCapture.pool?.config.ssl, false);

  // (b) Unix socket via DATABASE_URL ?host=/cloudsql/...
  const urlSocketProfile = resolveDatabaseProviderProfile({
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'cloud_sql_postgres',
    DATABASE_URL:
      'postgresql://curriculum_runtime:StrongPass!2026@/school_prod?host=/cloudsql/customer-school-prod-01:europe-west1:school-db-01'
  });
  assert.equal(urlSocketProfile.provider, 'cloud_sql_postgres');
  assert.equal(urlSocketProfile.hostKind, 'unix_socket');
  assert.equal(
    urlSocketProfile.cloudSqlInstanceConnectionName,
    'customer-school-prod-01:europe-west1:school-db-01'
  );

  // (c) Unix socket derived from CLOUD_SQL_CONNECTION_NAME when PGHOST is omitted
  const derivedCfg = readPostgresConfig({
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'cloud_sql_postgres',
    CLOUD_SQL_CONNECTION_NAME: 'customer-school-prod-01:europe-west1:school-db-01',
    PGDATABASE: 'school_prod',
    PGUSER: 'curriculum_runtime',
    PGPASSWORD: 'StrongCloudSqlPass!2026'
  });
  assert.equal(derivedCfg.host, '/cloudsql/customer-school-prod-01:europe-west1:school-db-01');

  // (d) Direct TCP with TLS verification + server CA cert
  const tcpCapture: { pool?: MockAdapterPool } = {};
  const tcpAdapter = CloudSqlPostgresAdapter.fromEnv(
    {
      NODE_ENV: 'production',
      DATABASE_PROVIDER: 'cloud_sql_postgres',
      DATABASE_URL: 'postgresql://curriculum_runtime:StrongPass!2026@10.42.0.12:5432/school_prod?sslmode=verify-full',
      DATABASE_SSL_CA_CERT: caPem,
      PG_POOL_MAX: '8'
    },
    poolFactory(tcpCapture)
  );
  assert.equal(tcpAdapter.profile.hostKind, 'tcp');
  assert.equal(tcpAdapter.profile.usesCustomCaCert, true);
  assert.deepEqual(tcpCapture.pool?.config.ssl, { rejectUnauthorized: true, ca: caPem });

  // Rejects disabled TLS over TCP in production
  assert.throws(
    () =>
      CloudSqlPostgresAdapter.fromEnv(
        {
          NODE_ENV: 'production',
          DATABASE_PROVIDER: 'cloud_sql_postgres',
          DATABASE_URL: 'postgresql://curriculum_runtime:StrongPass!2026@10.42.0.12:5432/school_prod?sslmode=disable'
        },
        MockAdapterPool as PoolConstructor
      ),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );

  // Rejects malformed /cloudsql/ socket path (traversal or invalid format)
  assert.throws(
    () =>
      CloudSqlPostgresAdapter.fromEnv(
        {
          NODE_ENV: 'production',
          DATABASE_PROVIDER: 'cloud_sql_postgres',
          PGHOST: '/cloudsql/../../etc/passwd',
          PGDATABASE: 'school_prod',
          PGUSER: 'curriculum_runtime',
          PGPASSWORD: 'secret'
        },
        MockAdapterPool as PoolConstructor
      ),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );

  // Connection budget enforcement
  assert.equal(
    validateConnectionBudget({
      maxInstances: 10,
      poolMaxPerInstance: 6,
      databaseMaxConnections: 100,
      reservedConnections: 20
    }).valid,
    true
  );
  assert.equal(
    validateConnectionBudget({
      maxInstances: 20,
      poolMaxPerInstance: 6,
      databaseMaxConnections: 100,
      reservedConnections: 20
    }).valid,
    false
  );
  assert.throws(
    () =>
      CloudSqlPostgresAdapter.fromEnv(
        {
          NODE_ENV: 'production',
          DATABASE_PROVIDER: 'cloud_sql_postgres',
          PGHOST: '/cloudsql/customer-school-prod-01:europe-west1:school-db-01',
          PGDATABASE: 'school_prod',
          PGUSER: 'curriculum_runtime',
          PGPASSWORD: 'StrongCloudSqlPass!2026',
          PG_POOL_MAX: '10',
          CLOUD_SQL_MAX_INSTANCES: '15',
          CLOUD_SQL_INSTANCE_MAX_CONNECTIONS: '100',
          CLOUD_SQL_RESERVED_CONNECTIONS: '20'
        },
        MockAdapterPool as PoolConstructor
      ),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );

  // Controlled Cloud SQL migration validation (separate MIGRATION_DATABASE_URL required)
  const cloudSqlMigration = socketAdapter.validateMigrationEnvironment({
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'cloud_sql_postgres',
    DATABASE_URL:
      'postgresql://curriculum_runtime:RuntimePass!2026@/school_prod?host=/cloudsql/customer-school-prod-01:europe-west1:school-db-01',
    MIGRATION_DATABASE_URL:
      'postgresql://curriculum_migrator:MigratorPass!2026@/school_prod?host=/cloudsql/customer-school-prod-01:europe-west1:school-db-01'
  });
  assert.equal(cloudSqlMigration.profile.provider, 'cloud_sql_postgres');
  assert.equal(cloudSqlMigration.profile.hostKind, 'unix_socket');
  assert.equal(cloudSqlMigration.profile.supportsAdvisoryLocks, true);

  // readMigrationPostgresConfig also supports Cloud SQL direct/socket targets
  const readMig = readMigrationPostgresConfig({
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'cloud_sql_postgres',
    DATABASE_URL: 'postgresql://curriculum_runtime:RuntimePass!2026@10.42.0.12:5432/school_prod?sslmode=verify-full',
    MIGRATION_DATABASE_URL:
      'postgresql://curriculum_migrator:MigratorPass!2026@10.42.0.12:5432/school_prod?sslmode=verify-full'
  });
  assert.equal(readMig.profile.provider, 'cloud_sql_postgres');
  assert.equal(readMig.profile.poolMode, 'direct');

  // Readiness check works identically over Cloud SQL adapter
  socketCapture.pool!.queryHandler = async () => {
    throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
  };
  const readiness = await socketAdapter.verifyReadiness({ scmeHydrated: true });
  assert.equal(readiness.database.provider, 'cloud_sql_postgres');
  assert.equal(readiness.database.poolMode, 'direct');
  assert.equal(readiness.database.hostKind, 'unix_socket');
  assert.equal(readiness.database.error, 'unavailable');

  await socketAdapter.close();
  await tcpAdapter.close();
});

// ---------------------------------------------------------------------------

test('shared migration entry point validates the selected provider without mixing provider rules', () => {
  const standardEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'development',
    DATABASE_PROVIDER: 'standard_postgres',
    DATABASE_URL: 'postgresql://curriculum_runtime:RuntimePass!2026@127.0.0.1:5432/curriculum_dev?sslmode=disable',
    MIGRATION_DATABASE_URL: 'postgresql://curriculum_migrator:MigratorPass!2026@127.0.0.1:5432/curriculum_dev?sslmode=disable',
    PGHOST: 'legacy-host',
    PGPORT: '5433',
    PGDATABASE: 'legacy_db',
    PGUSER: 'legacy_user',
    PGPASSWORD: 'legacy_password'
  };

  const standardMigrationEnv = buildMigrationEnvironment(standardEnv);
  assert.equal(standardMigrationEnv.DATABASE_URL, standardEnv.MIGRATION_DATABASE_URL);
  assert.equal(standardMigrationEnv.DATABASE_POOL_MODE, 'direct');
  for (const name of ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD']) {
    assert.equal(standardMigrationEnv[name], undefined);
  }
  const standardConfig = readMigrationPostgresConfig(standardEnv);
  assert.equal(standardConfig.profile.provider, 'standard_postgres');
  assert.equal(standardConfig.profile.poolMode, 'direct');

  assert.throws(
    () => buildMigrationEnvironment({
      ...standardEnv,
      MIGRATION_DATABASE_URL: standardEnv.DATABASE_URL
    }),
    /separate privileged migration credentials/
  );

  const cloudSqlEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'cloud_sql_postgres',
    DATABASE_URL: 'postgresql://curriculum_runtime:RuntimePass!2026@10.42.0.12:5432/school_prod?sslmode=verify-full',
    MIGRATION_DATABASE_URL: 'postgresql://curriculum_migrator:MigratorPass!2026@10.42.0.12:5432/school_prod?sslmode=verify-full',
    PGHOST: 'legacy-host'
  };
  const cloudSqlMigrationEnv = buildMigrationEnvironment(cloudSqlEnv);
  assert.equal(cloudSqlMigrationEnv.DATABASE_PROVIDER, 'cloud_sql_postgres');
  assert.equal(cloudSqlMigrationEnv.DATABASE_URL, cloudSqlEnv.MIGRATION_DATABASE_URL);
  assert.equal(cloudSqlMigrationEnv.PGHOST, undefined);
  const cloudSqlConfig = readMigrationPostgresConfig(cloudSqlEnv);
  assert.equal(cloudSqlConfig.profile.provider, 'cloud_sql_postgres');
  assert.equal(cloudSqlConfig.profile.poolMode, 'direct');

  const supabaseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'supabase_postgres',
    DATABASE_URL: 'postgresql://runtime:RuntimePass!2026@aws-0-eu-west-1.pooler.supabase.com:6543/postgres',
    MIGRATION_DATABASE_URL: 'postgresql://migrator:MigratorPass!2026@db.example.supabase.co:5432/postgres'
  };
  const supabaseMigrationEnv = buildMigrationEnvironment(supabaseEnv);
  assert.equal(supabaseMigrationEnv.DATABASE_URL, supabaseEnv.MIGRATION_DATABASE_URL);
  const supabaseConfig = readMigrationPostgresConfig(supabaseEnv);
  assert.equal(supabaseConfig.profile.provider, 'supabase_postgres');
  assert.equal(supabaseConfig.profile.supportsAdvisoryLocks, true);

  assert.throws(
    () => buildMigrationEnvironment({
      ...supabaseEnv,
      MIGRATION_DATABASE_URL: 'postgresql://migrator:MigratorPass!2026@aws-0-eu-west-1.pooler.supabase.com:6543/postgres'
    }),
    /transaction pooling|advisory locks/
  );
});

// 4. Cross-Provider Compatibility Tests
// ---------------------------------------------------------------------------

test('Cross-provider contract guarantees identical query, transaction, tenant RLS context, safe errors, and shutdown across Supabase, Cloud SQL, and Standard adapters', async () => {
  const providerEnvs: Array<{ name: string; env: NodeJS.ProcessEnv; expectedClass: unknown }> = [
    {
      name: 'supabase_postgres',
      env: {
        NODE_ENV: 'production',
        DATABASE_PROVIDER: 'supabase_postgres',
        DATABASE_POOL_MODE: 'supavisor_transaction',
        DATABASE_URL:
          'postgresql://curriculum_runtime.projref:TopSecretSupabasePass!@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
      },
      expectedClass: SupabasePostgresAdapter
    },
    {
      name: 'cloud_sql_postgres',
      env: {
        NODE_ENV: 'production',
        DATABASE_PROVIDER: 'cloud_sql_postgres',
        PGHOST: '/cloudsql/customer-school-prod-01:europe-west1:school-db-01',
        PGDATABASE: 'school_prod',
        PGUSER: 'curriculum_runtime',
        PGPASSWORD: 'TopSecretCloudSqlPass!'
      },
      expectedClass: CloudSqlPostgresAdapter
    },
    {
      name: 'standard_postgres',
      env: {
        NODE_ENV: 'development',
        DATABASE_PROVIDER: 'standard_postgres',
        DATABASE_URL: 'postgresql://curriculum_runtime:TopSecretLocalPass!@127.0.0.1:5432/curriculum_dev?sslmode=disable'
      },
      expectedClass: StandardPostgresAdapter
    }
  ];

  const principal = createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: '11111111-2222-4333-8444-555555555555',
      appId: 'curriculum-unified-backend',
      schoolName: 'Cross Provider Academy',
      subscriptionTier: 'standard',
      status: 'ACTIVE',
      databaseName: 'curriculum_platform',
      storageNamespace: 'tenant-11111111',
      issuer: 'central-iam',
      audience: 'curriculum-server',
      role: 'tenant_admin',
      issuedAt: Math.floor(Date.now() / 1000),
      expiresAt: Math.floor(Date.now() / 1000) + 300,
      tokenSignature: 'verified-sig',
      permissions: ['school:read']
    }
  });

  for (const scenario of providerEnvs) {
    const capture: { pool?: MockAdapterPool } = {};
    const runtime = new PostgresRuntime(scenario.env, poolFactory(capture));
    assert.equal(runtime.configured, true, `${scenario.name} should be configured`);
    assert.ok(
      runtime.getAdapter() instanceof (scenario.expectedClass as new (...args: unknown[]) => unknown),
      `${scenario.name} should instantiate expected adapter class`
    );

    // Health check passes
    const health = await runtime.healthCheck();
    assert.equal(health.configured, true);
    assert.equal(health.connectionVerified, true);

    // Transaction commit + tenant context uses transaction-local set_config(..., true)
    await runtime.withTenantContext(principal, async client => {
      await client.query('SELECT id FROM production.schools WHERE tenant_id = $1', [principal.tenantId]);
    });
    const sqlTexts = capture.pool!.queries.map(q => q.text);
    assert.ok(sqlTexts.includes('BEGIN'), `${scenario.name} must begin transaction`);
    assert.ok(sqlTexts.includes('COMMIT'), `${scenario.name} must commit transaction`);
    assert.ok(
      sqlTexts.some(sql => sql.includes('set_config') && sql.includes('true')),
      `${scenario.name} must set transaction-local RLS context`
    );

    // Transaction rollback releases connection
    const releasedBefore = capture.pool!.released;
    await assert.rejects(
      runtime.inTransaction(async client => {
        await client.query('SELECT 1');
        throw new Error('intentional rollback');
      }),
      /intentional rollback/
    );
    assert.ok(capture.pool!.queries.some(q => q.text === 'ROLLBACK'));
    assert.equal(capture.pool!.released, releasedBefore + 1);

    // Safe error classification never leaks secrets
    capture.pool!.queryHandler = async () => {
      throw Object.assign(new Error('FATAL: password TopSecretLeak rejected'), { code: '28P01' });
    };
    await assert.rejects(
      runtime.query('SELECT 1'),
      (err: unknown) =>
        err instanceof DatabaseFailure &&
        err.kind === 'authentication' &&
        !err.message.includes('TopSecretLeak')
    );

    // Pool metrics & graceful shutdown
    const metrics = runtime.getPoolMetrics();
    assert.ok(metrics.configuredPoolMax >= 1);
    assert.ok(metrics.sampleCount >= 2);
    await runtime.close();
    assert.equal(capture.pool!.ended, true);
  }
});

// ---------------------------------------------------------------------------
// 5. CS-SCME Provider-Neutral Integration Tests
// ---------------------------------------------------------------------------

test('CS-SCME PostgresScmeRepository operates identically over Supabase and Cloud SQL adapters without plaintext secret persistence', async () => {
  const configs: NodeJS.ProcessEnv[] = [
    {
      NODE_ENV: 'production',
      DATABASE_PROVIDER: 'supabase_postgres',
      DATABASE_POOL_MODE: 'supavisor_transaction',
      DATABASE_URL:
        'postgresql://curriculum_runtime.projref:RuntimePass!2026@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
    },
    {
      NODE_ENV: 'production',
      DATABASE_PROVIDER: 'cloud_sql_postgres',
      PGHOST: '/cloudsql/customer-school-prod-01:europe-west1:school-db-01',
      PGDATABASE: 'school_prod',
      PGUSER: 'curriculum_runtime',
      PGPASSWORD: 'RuntimePass!2026'
    }
  ];

  for (const env of configs) {
    const capture: { pool?: MockAdapterPool } = {};
    const runtime = new PostgresRuntime(env, poolFactory(capture));
    capture.pool!.txQueryHandler = async () => fakeResult([]);

    const repo = new PostgresScmeRepository(runtime.getPool());
    const hydrated = await repo.loadAllState();
    assert.deepEqual(hydrated.credentials, []);
    assert.deepEqual(hydrated.versions, []);

    // Verify all hydration queries executed through the provider-neutral pool inside a transaction
    assert.ok(capture.pool!.queries.some(q => q.text === 'BEGIN'));
    assert.ok(capture.pool!.queries.some(q => q.text.includes('control_plane.scme_credentials')));
    // Ensure no query references plaintext secret storage columns
    for (const q of capture.pool!.queries) {
      assert.equal(/plaintext_secret|raw_secret_value/i.test(q.text), false);
    }
    await runtime.close();
  }
});

// ---------------------------------------------------------------------------
// 6. Unified Backend & CS-SCME Cloud Run Deployment Boundary Tests
// ---------------------------------------------------------------------------

test('Unified Backend and CS-SCME Cloud Run manifests enforce authoritative DB separation, separate service accounts, and zero migration credential exposure', () => {
  const root = process.cwd();
  const backendYaml = readFileSync(
    path.join(root, 'deploy/cloud-run/unified-backend-service.yaml'),
    'utf8'
  );
  const scmeYaml = readFileSync(
    path.join(root, 'deploy/cloud-run/curriculum-scme-service.yaml'),
    'utf8'
  );

  // Unified Backend: Supabase PG17 shared central platform
  assert.match(backendYaml, /DATABASE_PROVIDER[\s\S]{0,80}supabase_postgres/, 'unified-backend must default to supabase_postgres');
  assert.match(backendYaml, /DATABASE_POOL_MODE[\s\S]{0,80}supavisor_transaction/, 'unified-backend must use supavisor_transaction');
  assert.match(backendYaml, /PGSSLMODE[\s\S]{0,80}verify-full/, 'unified-backend must require verify-full TLS');
  assert.match(backendYaml, /curriculum-postgres-runtime-url/, 'unified-backend must use restricted central runtime DB secret');
  assert.equal(backendYaml.includes('MIGRATION_DATABASE_URL'), false, 'unified-backend must never expose MIGRATION_DATABASE_URL');
  assert.equal(backendYaml.includes('cloudsql-instances'), false, 'unified-backend shared manifest must not bind Cloud SQL');

  // CS-SCME: Dedicated SCME Cloud SQL PG17 instance (`curriculum-scme-postgres` / `curriculum_scme`), ZERO Supabase or Curriculum Flow sharing
  assert.match(scmeYaml, /DATABASE_PROVIDER[\s\S]{0,80}cloud_sql_postgres/, 'curriculum-scme must use cloud_sql_postgres');
  assert.match(scmeYaml, /DATABASE_POOL_MODE[\s\S]{0,80}direct/, 'curriculum-scme must use direct Cloud SQL pool mode');
  assert.match(scmeYaml, /SCME_DATABASE_NAME[\s\S]{0,80}curriculum_scme/, 'curriculum-scme must target dedicated curriculum_scme DB');
  assert.match(scmeYaml, /PGSSLMODE[\s\S]{0,80}verify-full/, 'curriculum-scme must require verify-full TLS');
  assert.match(scmeYaml, /curriculum-scme-postgres-runtime-url/, 'curriculum-scme must use dedicated SCME runtime DB secret');
  assert.equal(scmeYaml.includes('run.googleapis.com/cloudsql-instances'), true, 'curriculum-scme must bind dedicated SCME Cloud SQL instance');
  assert.equal(scmeYaml.includes('curriculum-scme-postgres'), true, 'curriculum-scme must bind canonical curriculum-scme-postgres');
  assert.equal(scmeYaml.includes('curriculum-postgres-prod'), false, 'curriculum-scme must never share Curriculum Flow Cloud SQL instance');
  assert.equal(scmeYaml.includes('supabase_postgres'), false, 'curriculum-scme must never allow Supabase fallback');
  assert.equal(scmeYaml.includes('curriculum-postgres-runtime-url'), false, 'curriculum-scme must never reuse central Supabase DB secret');
  assert.equal(scmeYaml.includes('MIGRATION_DATABASE_URL'), false, 'curriculum-scme must never expose MIGRATION_DATABASE_URL');

  const backendSaMatch = backendYaml.match(/serviceAccountName:\s*([^\s]+)/);
  const scmeSaMatch = scmeYaml.match(/serviceAccountName:\s*([^\s]+)/);
  assert.ok(backendSaMatch?.[1] && scmeSaMatch?.[1], 'Both services must declare explicit service accounts');
  assert.notEqual(backendSaMatch[1], scmeSaMatch[1], 'Unified Backend and CS-SCME must use separate service accounts');
});

// ---------------------------------------------------------------------------
// 7. Tenant Provisioning Provider Integration Tests
// ---------------------------------------------------------------------------

test('Tenant provisioning enforces Supabase for shared schools and Cloud SQL for customer-owned GCP projects without cross-provider leakage', async () => {
  const signingKey = 'tenant-provider-test-signing-key-with-more-than-32-chars';
  const issuer = 'cipa@curriculumserver.example';
  const issuedAt = new Date(Date.now() - 1_000).toISOString();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();

  const makeContract = (overrides: Partial<TenantProvisioningContract> = {}): TenantProvisioningContract => ({
    version: 1,
    contractId: '01234567-89ab-4cde-8fab-0123456789ab',
    approvalId: '11234567-89ab-4cde-8fab-0123456789ab',
    tenantId: '21234567-89ab-4cde-8fab-0123456789ab',
    applicationInstanceId: '31234567-89ab-4cde-8fab-0123456789ab',
    issuer,
    audience: 'curriculum-tenant-database-provisioner',
    issuedAt,
    expiresAt,
    databaseStrategy: 'shared_schema_isolated',
    storageStrategy: 'platform_storage',
    region: 'europe-west1',
    ...overrides
  });

  // Shared school resolves to Supabase and rejects Cloud SQL assignment at contract verification
  assert.equal(resolveContractDatabaseProvider(makeContract()).provider, 'supabase_postgres');
  assert.throws(
    () => {
      const bad = makeContract({ databaseProvider: 'cloud_sql_postgres' });
      verifyTenantProvisioningContract(
        { payload: bad, signature: signTenantProvisioningContract(bad, signingKey) },
        { signingKey, expectedIssuer: issuer }
      );
    },
    (err: unknown) => err instanceof TenantProvisioningError && err.code === 'INVALID_DATABASE_PROVIDER'
  );

  // Customer-owned GCP project resolves to Cloud SQL and rejects Supabase assignment
  const customerContract = makeContract({
    databaseStrategy: 'dedicated_customer_gcp_project',
    customerProjectId: 'customer-school-gcp-01'
  });
  assert.equal(resolveContractDatabaseProvider(customerContract).provider, 'cloud_sql_postgres');
  assert.throws(
    () => {
      const badCustomer = makeContract({
        databaseStrategy: 'dedicated_customer_gcp_project',
        customerProjectId: 'customer-school-gcp-01',
        databaseProvider: 'supabase_postgres'
      });
      verifyTenantProvisioningContract(
        { payload: badCustomer, signature: signTenantProvisioningContract(badCustomer, signingKey) },
        { signingKey, expectedIssuer: issuer }
      );
    },
    (err: unknown) => err instanceof TenantProvisioningError && err.code === 'INVALID_DATABASE_PROVIDER'
  );

  // Dedicated school database honors explicit architecture-selected provider
  assert.equal(
    resolveContractDatabaseProvider(
      makeContract({ databaseStrategy: 'dedicated_database', databaseProvider: 'supabase_postgres' })
    ).provider,
    'supabase_postgres'
  );
  assert.equal(
    resolveContractDatabaseProvider(
      makeContract({ databaseStrategy: 'dedicated_database', databaseProvider: 'cloud_sql_postgres' })
    ).provider,
    'cloud_sql_postgres'
  );

  // Execution guard: rejects a Cloud SQL Unix socket resource returned for a Supabase-assigned shared school
  const sharedContract = makeContract({ databaseStrategy: 'shared_schema_isolated' });
  let recordedDatabaseResources = 0;
  let recordedFailure: { code: string; retryable: boolean } | undefined;
  const repo: ProvisioningRepository = {
    async findApprovedDecision(input): Promise<ApprovedProvisioningDecision> {
      return {
        approvalId: input.approvalId,
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        approvalSubject: issuer,
        decision: 'approved',
        databaseStrategy: input.databaseStrategy,
        databaseProvider: 'supabase_postgres',
        isolationModel: 'shared_schema_isolated',
        postgresqlVersion: 'PostgreSQL 17',
        storageStrategy: input.storageStrategy,
        region: input.region,
        customerProjectId: null,
        approvedAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString()
      };
    },
    async recordPiamVerification() {},
    async begin() {
      return { operationId: '41234567-89ab-4cde-8fab-0123456789ab', attemptNumber: 1, status: 'running', claimed: true };
    },
    async recordAttempt() {},
    async recordDatabaseResource() {
      recordedDatabaseResources += 1;
    },
    async recordStorageResource() {},
    async recordVerificationEvidence() {},
    async complete() {},
    async fail(_contract, _operationId, errorCode, retryable) {
      recordedFailure = { code: errorCode, retryable };
    }
  };

  const piam: PiamVerificationAdapter = {
    async verifyAndConsume(req: PiamVerificationRequest): Promise<PiamVerificationResult> {
      return {
        status: 'verified',
        verifier: 'mock-piam',
        approvalId: req.approvalId,
        contractHash: req.contractHash,
        tenantId: req.contract.tenantId,
        applicationInstanceId: req.contract.applicationInstanceId,
        operation: req.operation,
        targetProjectId: null,
        approverIdentity: 'approver@example.invalid',
        authenticationAssurance: 'mfa_verified',
        requesterApproverSeparated: true,
        consumed: true,
        evidenceReference: 'ev-1',
        evidenceHash: 'b'.repeat(64)
      };
    }
  };

  const badProviders: TenantProvisioningProviders = {
    async provisionDatabase(): Promise<ProvisioningResource> {
      return {
        providerResourceId: 'cloudsql-accidental',
        host: '/cloudsql/curious-subject-477114-e4:europe-west1:forbidden-shared-instance',
        port: 5432,
        databaseName: 'curriculum_prod',
        schemaName: 'tenant_21234567',
        runtimeRoleName: 'curriculum_runtime',
        secretManagerReference: 'projects/staging-123/secrets/tenant-db/versions/latest',
        evidence: { providerOperation: 'accidental-cloudsql' }
      };
    },
    async provisionStorage() {
      return { providerConfiguration: { strategy: 'platform_storage' }, evidence: { ok: true } };
    },
    async runMigrations() {
      return { migrationVersions: [81], evidence: { ok: true } };
    },
    async verifyDatabase() {
      return { providerResourceId: 'cloudsql-accidental', verifier: 'probe', checks: {} };
    },
    async verifyStorage() {
      return { providerResourceId: 'storage-1', verifier: 'probe', checks: {} };
    }
  };

  const service = new TenantDatabaseProvisioningService(
    repo,
    badProviders,
    { signingKey, expectedIssuer: issuer },
    piam
  );

  const outcome = await service.execute({
    payload: sharedContract,
    signature: signTenantProvisioningContract(sharedContract, signingKey)
  });
  assert.equal(outcome.status, 'failed');
  assert.equal(recordedDatabaseResources, 0);
  assert.deepEqual(recordedFailure, { code: 'DATABASE_PROVIDER_MISMATCH', retryable: false });
});
