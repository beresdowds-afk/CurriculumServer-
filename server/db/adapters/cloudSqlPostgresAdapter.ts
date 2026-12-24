import { Pool } from 'pg';
import {
  buildSharedPoolConfig,
  configError,
  parseBasePostgresEnvironment,
  parseBoundedIntEnv,
  resolveOptionalCaCert,
  SharedPostgresAdapterBase,
  validateConnectionBudget,
  type DatabaseConnectionBudgetInput,
  type DatabaseConnectionBudgetResult,
  type DatabaseProviderProfile,
  type MigrationValidationResult,
  type ParsedPostgresConnectionInput,
  type PoolConstructor
} from './databaseAdapter';
import type { ResolvedAdapterConfig } from './supabasePostgresAdapter';

export function resolveCloudSqlPostgresConfig(
  parsed: ParsedPostgresConnectionInput
): ResolvedAdapterConfig {
  const {
    env,
    port,
    sslMode,
    rawPoolMode,
    rawDeploymentType,
    parsedUrl,
    isUnixSocket,
    isCloudSqlSocket,
    isSupabaseHost,
    cloudSqlInstanceConnectionName
  } = parsed;

  if (rawDeploymentType === 'shared_platform' || rawDeploymentType === 'shared_school_tenant') {
    throw configError(
      'configuration_malformed',
      `Google Cloud SQL cannot be used for '${rawDeploymentType}'; shared Curriculum Server deployments must use Supabase PostgreSQL.`
    );
  }

  if (isSupabaseHost) {
    throw configError(
      'configuration_malformed',
      'Google Cloud SQL provider cannot target a Supabase hostname (*.supabase.co / *.pooler.supabase.com).'
    );
  }

  if (rawPoolMode && rawPoolMode !== 'direct') {
    throw configError(
      'configuration_malformed',
      `Google Cloud SQL provider does not support DATABASE_POOL_MODE=${rawPoolMode}; use 'direct'.`
    );
  }

  const urlPoolModeParam = parsedUrl?.searchParams.get('pool_mode')?.toLowerCase();
  const urlPgBouncerParam = parsedUrl?.searchParams.get('pgbouncer')?.toLowerCase();
  if (urlPoolModeParam === 'transaction' || urlPgBouncerParam === 'true') {
    throw configError(
      'configuration_malformed',
      'Google Cloud SQL connections must not specify Supavisor/pgbouncer transaction pooling parameters.'
    );
  }

  if (isUnixSocket && !isCloudSqlSocket) {
    throw configError(
      'configuration_malformed',
      'Google Cloud SQL Unix socket connections must use /cloudsql/<project>:<region>:<instance>.'
    );
  }

  if (sslMode === 'disable' && env.NODE_ENV === 'production' && !isUnixSocket) {
    throw configError(
      'configuration_malformed',
      'Google Cloud SQL TCP connections in production require TLS verification (PGSSLMODE=disable is prohibited).'
    );
  }

  const caCert = sslMode === 'disable' || isUnixSocket ? undefined : resolveOptionalCaCert(env);
  const ssl = sslMode === 'disable' || isUnixSocket
    ? false
    : caCert
      ? { rejectUnauthorized: true, ca: caCert }
      : { rejectUnauthorized: true };

  const poolMax = parseBoundedIntEnv(env.PG_POOL_MAX, 10, 1, 100);
  const connectionTimeoutMillis = parseBoundedIntEnv(env.PG_CONNECTION_TIMEOUT_MS, 5_000, 1_000, 60_000);
  const idleTimeoutMillis = parseBoundedIntEnv(env.PG_IDLE_TIMEOUT_MS, 30_000, 1_000, 300_000);
  const statementTimeoutMillis = parseBoundedIntEnv(env.PG_STATEMENT_TIMEOUT_MS, 15_000, 1_000, 300_000);

  // Optional connection budget guard for standalone Cloud SQL deployments when explicitly configured.
  const rawMaxInstances = env.CLOUD_SQL_MAX_INSTANCES?.trim();
  const rawInstanceMaxConn = env.CLOUD_SQL_INSTANCE_MAX_CONNECTIONS?.trim();
  if (rawMaxInstances || rawInstanceMaxConn) {
    const maxInstances = parseBoundedIntEnv(rawMaxInstances, 1, 1, 1000);
    const databaseMaxConnections = parseBoundedIntEnv(rawInstanceMaxConn, 100, 10, 100_000);
    const reservedConnections = parseBoundedIntEnv(env.CLOUD_SQL_RESERVED_CONNECTIONS, 10, 0, 1000);
    const budget = validateConnectionBudget({
      maxInstances,
      poolMaxPerInstance: poolMax,
      databaseMaxConnections,
      reservedConnections
    });
    if (!budget.valid) {
      throw configError('configuration_malformed', budget.reason);
    }
  }

  const config = buildSharedPoolConfig(parsed, {
    ssl,
    poolMax,
    connectionTimeoutMillis,
    idleTimeoutMillis,
    statementTimeoutMillis
  });

  const profile: DatabaseProviderProfile = {
    provider: 'cloud_sql_postgres',
    poolMode: 'direct',
    sslMode,
    hostKind: isUnixSocket ? 'unix_socket' : 'tcp',
    isSupabaseHost: false,
    supportsAdvisoryLocks: true,
    supportsPreparedStatements: true,
    port,
    poolMax,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    statementTimeoutMillis,
    usesCustomCaCert: Boolean(caCert),
    ...(cloudSqlInstanceConnectionName ? { cloudSqlInstanceConnectionName } : {}),
    ...(rawDeploymentType ? { deploymentType: rawDeploymentType } : {})
  };

  return { config, profile, rawUrl: parsedUrl };
}

export function validateCloudSqlPostgresMigrationEnvironment(env: NodeJS.ProcessEnv = process.env): MigrationValidationResult {
    const migrationUrl = env.MIGRATION_DATABASE_URL?.trim();
    const runtimeUrl = env.DATABASE_URL?.trim();

    if (!migrationUrl) {
      throw configError(
        'configuration_missing',
        'MIGRATION_DATABASE_URL must be explicitly set for Cloud SQL migrations; falling back to runtime DATABASE_URL is prohibited.'
      );
    }
    if (runtimeUrl && migrationUrl === runtimeUrl) {
      throw configError(
        'configuration_malformed',
        'MIGRATION_DATABASE_URL must use separate privileged migration credentials and must not match runtime DATABASE_URL.'
      );
    }

    const migrationEnv: NodeJS.ProcessEnv = { ...env };
    migrationEnv.DATABASE_URL = migrationUrl;
    migrationEnv.DATABASE_PROVIDER = 'cloud_sql_postgres';
    for (const name of ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD']) {
      delete migrationEnv[name];
    }
    if (!env.MIGRATION_PGSSLMODE) {
      delete migrationEnv.PGSSLMODE;
    } else {
      migrationEnv.PGSSLMODE = env.MIGRATION_PGSSLMODE;
    }
    migrationEnv.DATABASE_POOL_MODE = 'direct';
    if (!migrationEnv.PG_STATEMENT_TIMEOUT_MS) {
      migrationEnv.PG_STATEMENT_TIMEOUT_MS = '120000';
    }
    if (!migrationEnv.PG_POOL_MAX) {
      migrationEnv.PG_POOL_MAX = '2';
    }

    const parsed = parseBasePostgresEnvironment(migrationEnv);
    const resolved = resolveCloudSqlPostgresConfig(parsed);
    return {
      config: resolved.config,
      profile: resolved.profile,
      environment: migrationEnv
    };

}

export class CloudSqlPostgresAdapter extends SharedPostgresAdapterBase {
  public readonly provider = 'cloud_sql_postgres' as const;

  constructor(
    resolved: ResolvedAdapterConfig,
    PoolType: PoolConstructor = Pool
  ) {
    if (resolved.profile.provider !== 'cloud_sql_postgres') {
      throw configError(
        'configuration_malformed',
        'CloudSqlPostgresAdapter requires a cloud_sql_postgres provider profile.'
      );
    }
    super(resolved.config, resolved.profile, PoolType);
  }

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    PoolType: PoolConstructor = Pool
  ): CloudSqlPostgresAdapter {
    const parsed = parseBasePostgresEnvironment(env);
    const resolved = resolveCloudSqlPostgresConfig(parsed);
    return new CloudSqlPostgresAdapter(resolved, PoolType);
  }

  validateConnectionBudget(input: DatabaseConnectionBudgetInput): DatabaseConnectionBudgetResult {
    return validateConnectionBudget(input);
  }

  validateMigrationEnvironment(env: NodeJS.ProcessEnv = process.env): MigrationValidationResult {
    return validateCloudSqlPostgresMigrationEnvironment(env);
  }
}
