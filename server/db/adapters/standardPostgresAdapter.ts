import { Pool } from 'pg';
import {
  buildSharedPoolConfig,
  configError,
  parseBasePostgresEnvironment,
  parseBoundedIntEnv,
  resolveOptionalCaCert,
  SharedPostgresAdapterBase,
  type DatabaseProviderProfile,
  type MigrationValidationResult,
  type ParsedPostgresConnectionInput,
  type PoolConstructor
} from './databaseAdapter';
import type { ResolvedAdapterConfig } from './supabasePostgresAdapter';

export function resolveStandardPostgresConfig(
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
    isCloudSqlSocket
  } = parsed;

  if (isCloudSqlSocket || env.CLOUD_SQL_CONNECTION_NAME?.trim()) {
    throw configError(
      'configuration_malformed',
      'Standard PostgreSQL provider cannot use a Cloud SQL Unix socket or CLOUD_SQL_CONNECTION_NAME; set DATABASE_PROVIDER=cloud_sql_postgres.'
    );
  }

  if (rawPoolMode && rawPoolMode !== 'direct') {
    throw configError(
      'configuration_malformed',
      `Standard PostgreSQL provider does not support DATABASE_POOL_MODE=${rawPoolMode}; use 'direct'.`
    );
  }

  const urlPoolModeParam = parsedUrl?.searchParams.get('pool_mode')?.toLowerCase();
  const urlPgBouncerParam = parsedUrl?.searchParams.get('pgbouncer')?.toLowerCase();
  if (urlPoolModeParam === 'transaction' || urlPgBouncerParam === 'true') {
    throw configError(
      'configuration_malformed',
      'Standard PostgreSQL direct mode conflicts with transaction pooling/pgbouncer=true URL parameters.'
    );
  }

  if (sslMode === 'disable' && env.NODE_ENV === 'production' && !isUnixSocket) {
    throw configError(
      'configuration_malformed',
      'Production PostgreSQL TCP connections require TLS verification (PGSSLMODE=disable is prohibited).'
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

  const config = buildSharedPoolConfig(parsed, {
    ssl,
    poolMax,
    connectionTimeoutMillis,
    idleTimeoutMillis,
    statementTimeoutMillis
  });

  const profile: DatabaseProviderProfile = {
    provider: 'standard_postgres',
    poolMode: 'direct',
    sslMode,
    hostKind: isUnixSocket ? 'unix_socket' : 'tcp',
    isSupabaseHost: parsed.isSupabaseHost,
    supportsAdvisoryLocks: true,
    supportsPreparedStatements: true,
    port,
    poolMax,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    statementTimeoutMillis,
    usesCustomCaCert: Boolean(caCert),
    ...(rawDeploymentType ? { deploymentType: rawDeploymentType } : {})
  };

  return { config, profile, rawUrl: parsedUrl };
}

export function validateStandardPostgresMigrationEnvironment(env: NodeJS.ProcessEnv = process.env): MigrationValidationResult {
    const migrationUrl = env.MIGRATION_DATABASE_URL?.trim();
    const runtimeUrl = env.DATABASE_URL?.trim();

    if (!migrationUrl) {
      throw configError(
        'configuration_missing',
        'MIGRATION_DATABASE_URL must be explicitly set for migrations; falling back to runtime DATABASE_URL is prohibited.'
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
    const resolved = resolveStandardPostgresConfig(parsed);
    return {
      config: resolved.config,
      profile: resolved.profile,
      environment: migrationEnv
    };

}

export class StandardPostgresAdapter extends SharedPostgresAdapterBase {
  public readonly provider = 'standard_postgres' as const;

  constructor(
    resolved: ResolvedAdapterConfig,
    PoolType: PoolConstructor = Pool
  ) {
    if (resolved.profile.provider !== 'standard_postgres') {
      throw configError(
        'configuration_malformed',
        'StandardPostgresAdapter requires a standard_postgres provider profile.'
      );
    }
    super(resolved.config, resolved.profile, PoolType);
  }

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    PoolType: PoolConstructor = Pool
  ): StandardPostgresAdapter {
    const parsed = parseBasePostgresEnvironment(env);
    const resolved = resolveStandardPostgresConfig(parsed);
    return new StandardPostgresAdapter(resolved, PoolType);
  }

  validateMigrationEnvironment(env: NodeJS.ProcessEnv = process.env): MigrationValidationResult {
    return validateStandardPostgresMigrationEnvironment(env);
  }
}
