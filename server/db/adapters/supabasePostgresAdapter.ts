import { Pool } from 'pg';
import {
  buildSharedPoolConfig,
  configError,
  parseBasePostgresEnvironment,
  parseBoundedIntEnv,
  resolveOptionalCaCert,
  SharedPostgresAdapterBase,
  type DatabasePool,
  type DatabasePoolMode,
  type DatabaseProviderProfile,
  type MigrationValidationResult,
  type ParsedPostgresConnectionInput,
  type PoolConstructor,
  type PostgreSqlConfig,
  type RuntimeIdentityCheckResult
} from './databaseAdapter';

const FORBIDDEN_SUPABASE_RUNTIME_USERS = new Set([
  'postgres',
  'supabase_admin',
  'supabase_auth_admin',
  'supabase_storage_admin',
  'service_role'
]);

export interface ResolvedAdapterConfig {
  readonly config: PostgreSqlConfig;
  readonly profile: DatabaseProviderProfile;
  readonly rawUrl?: URL;
}

export function resolveSupabasePostgresConfig(
  parsed: ParsedPostgresConnectionInput
): ResolvedAdapterConfig {
  const { env, host: _host, port, sslMode, rawPoolMode, parsedUrl, isUnixSocket, isCloudSqlSocket } = parsed;

  if (isCloudSqlSocket || env.CLOUD_SQL_CONNECTION_NAME?.trim()) {
    throw configError(
      'configuration_malformed',
      'Supabase PostgreSQL provider cannot use a Cloud SQL Unix socket path or CLOUD_SQL_CONNECTION_NAME.'
    );
  }
  if (isUnixSocket) {
    throw configError(
      'configuration_malformed',
      'Supabase PostgreSQL provider requires a TCP TLS connection and cannot use a Unix socket path.'
    );
  }
  if (sslMode === 'disable' && env.NODE_ENV === 'production') {
    throw configError(
      'configuration_malformed',
      'Supabase PostgreSQL production connections require TLS verification (PGSSLMODE=disable is prohibited).'
    );
  }

  const urlPoolModeParam = parsedUrl?.searchParams.get('pool_mode')?.toLowerCase();
  const urlPgBouncerParam = parsedUrl?.searchParams.get('pgbouncer')?.toLowerCase();
  if (urlPoolModeParam && urlPoolModeParam !== 'transaction' && urlPoolModeParam !== 'session') {
    throw configError('configuration_malformed', `Unsupported URL pool_mode parameter '${urlPoolModeParam}'.`);
  }
  if (urlPgBouncerParam && urlPgBouncerParam !== 'true' && urlPgBouncerParam !== 'false') {
    throw configError('configuration_malformed', `Unsupported URL pgbouncer parameter '${urlPgBouncerParam}'.`);
  }

  const inferredPoolMode: DatabasePoolMode =
    rawPoolMode ||
    (urlPoolModeParam === 'transaction' || urlPgBouncerParam === 'true' || port === 6543
      ? 'supavisor_transaction'
      : parsed.isSupabasePoolerHost
        ? 'supavisor_session'
        : 'direct');

  // Strict cross-validation of Supabase pool mode, port, host kind, and URL query parameters.
  if (inferredPoolMode === 'supavisor_transaction') {
    if (port === 5432) {
      throw configError(
        'configuration_malformed',
        'DATABASE_POOL_MODE=supavisor_transaction is inconsistent with port 5432; Supavisor transaction pooling requires port 6543.'
      );
    }
    if (parsed.isSupabaseDirectHost) {
      throw configError(
        'configuration_malformed',
        'DATABASE_POOL_MODE=supavisor_transaction cannot target a direct Supabase host (db.<ref>.supabase.co); use *.pooler.supabase.com:6543.'
      );
    }
    if (urlPoolModeParam === 'session' || urlPgBouncerParam === 'false') {
      throw configError(
        'configuration_malformed',
        'DATABASE_POOL_MODE=supavisor_transaction conflicts with URL session/non-pgbouncer query parameters.'
      );
    }
  } else if (inferredPoolMode === 'supavisor_session') {
    if (port === 6543) {
      throw configError(
        'configuration_malformed',
        'DATABASE_POOL_MODE=supavisor_session is inconsistent with port 6543; Supavisor session pooling uses port 5432.'
      );
    }
    if (parsed.isSupabaseDirectHost) {
      throw configError(
        'configuration_malformed',
        'DATABASE_POOL_MODE=supavisor_session cannot target a direct Supabase host (db.<ref>.supabase.co); use *.pooler.supabase.com:5432 or DATABASE_POOL_MODE=direct.'
      );
    }
    if (urlPoolModeParam === 'transaction' || urlPgBouncerParam === 'true') {
      throw configError(
        'configuration_malformed',
        'DATABASE_POOL_MODE=supavisor_session conflicts with URL transaction/pgbouncer=true query parameters.'
      );
    }
  } else if (inferredPoolMode === 'direct') {
    if (port === 6543 && parsed.isSupabaseHost) {
      throw configError(
        'configuration_malformed',
        'Port 6543 on Supabase is Supavisor transaction pooling and cannot be declared as direct.'
      );
    }
    if (parsed.isSupabasePoolerHost) {
      throw configError(
        'configuration_malformed',
        'DATABASE_POOL_MODE=direct cannot target a Supabase Supavisor pooler host (*.pooler.supabase.com); use supavisor_session (:5432) or supavisor_transaction (:6543).'
      );
    }
    if (urlPoolModeParam === 'transaction' || urlPgBouncerParam === 'true') {
      throw configError(
        'configuration_malformed',
        'DATABASE_POOL_MODE=direct conflicts with URL transaction/pgbouncer=true query parameters.'
      );
    }
  }

  if (parsed.isSupabaseDirectHost && (port === 6543 || urlPoolModeParam === 'transaction' || urlPgBouncerParam === 'true')) {
    throw configError(
      'configuration_malformed',
      'Direct Supabase host db.<ref>.supabase.co does not support Supavisor transaction pooling (:6543).'
    );
  }
  if (parsed.isSupabaseHost && port === 5432 && (urlPoolModeParam === 'transaction' || urlPgBouncerParam === 'true')) {
    throw configError(
      'configuration_malformed',
      'Supabase port 5432 is direct/session mode and conflicts with transaction pooling URL parameters.'
    );
  }

  // Enforce restricted runtime username hygiene when strict check is enabled or targeting production runtime pooler.
  const baseUsername = parsed.user.split('.')[0]?.trim().toLowerCase() ?? '';
  if (
    env.ENFORCE_RESTRICTED_SUPABASE_RUNTIME_USER === 'true' &&
    FORBIDDEN_SUPABASE_RUNTIME_USERS.has(baseUsername)
  ) {
    throw configError(
      'configuration_malformed',
      `Supabase runtime connection must use a restricted application role such as 'curriculum_runtime', not '${baseUsername}'.`
    );
  }

  const caCert = sslMode === 'disable' ? undefined : resolveOptionalCaCert(env);
  const ssl = sslMode === 'disable'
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
    provider: 'supabase_postgres',
    poolMode: inferredPoolMode,
    sslMode,
    hostKind: 'tcp',
    isSupabaseHost: parsed.isSupabaseHost,
    supportsAdvisoryLocks: inferredPoolMode !== 'supavisor_transaction',
    supportsPreparedStatements: inferredPoolMode !== 'supavisor_transaction',
    port,
    poolMax,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    statementTimeoutMillis,
    usesCustomCaCert: Boolean(caCert),
    ...(parsed.rawDeploymentType ? { deploymentType: parsed.rawDeploymentType } : {})
  };

  return { config, profile, rawUrl: parsedUrl };
}

export function buildSupabaseMigrationEnvironment(
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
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
  delete migrationEnv.ENFORCE_RESTRICTED_SUPABASE_RUNTIME_USER;
  for (const name of ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD']) {
    delete migrationEnv[name];
  }
  if (!env.MIGRATION_PGSSLMODE) {
    delete migrationEnv.PGSSLMODE;
  } else {
    migrationEnv.PGSSLMODE = env.MIGRATION_PGSSLMODE;
  }
  if (env.MIGRATION_POOL_MODE) {
    migrationEnv.DATABASE_POOL_MODE = env.MIGRATION_POOL_MODE;
  } else if (migrationEnv.DATABASE_POOL_MODE?.trim().toLowerCase() === 'supavisor_transaction') {
    delete migrationEnv.DATABASE_POOL_MODE;
  }
  if (!migrationEnv.PG_STATEMENT_TIMEOUT_MS) {
    migrationEnv.PG_STATEMENT_TIMEOUT_MS = '120000';
  }
  if (!migrationEnv.PG_POOL_MAX) {
    migrationEnv.PG_POOL_MAX = '2';
  }
  return migrationEnv;
}

export function validateSupabasePostgresMigrationEnvironment(env: NodeJS.ProcessEnv = process.env): MigrationValidationResult {
    const migrationEnv = buildSupabaseMigrationEnvironment(env);
    const parsed = parseBasePostgresEnvironment(migrationEnv);
    const resolved = resolveSupabasePostgresConfig(parsed);
    if (!resolved.profile.supportsAdvisoryLocks || resolved.profile.poolMode === 'supavisor_transaction') {
      throw configError(
        'configuration_malformed',
        'Migrations require a direct or Supavisor session-pooled PostgreSQL connection (port 5432); Supavisor transaction pooling (port 6543) does not support session advisory locks.'
      );
    }
    return {
      config: resolved.config,
      profile: resolved.profile,
      environment: migrationEnv
    };

}

export class SupabasePostgresAdapter extends SharedPostgresAdapterBase {
  public readonly provider = 'supabase_postgres' as const;

  constructor(
    resolved: ResolvedAdapterConfig,
    PoolType: PoolConstructor = Pool
  ) {
    if (resolved.profile.provider !== 'supabase_postgres') {
      throw configError(
        'configuration_malformed',
        'SupabasePostgresAdapter requires a supabase_postgres provider profile.'
      );
    }
    super(resolved.config, resolved.profile, PoolType);
  }

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    PoolType: PoolConstructor = Pool
  ): SupabasePostgresAdapter {
    const parsed = parseBasePostgresEnvironment(env);
    const resolved = resolveSupabasePostgresConfig(parsed);
    return new SupabasePostgresAdapter(resolved, PoolType);
  }

  override async validateRuntimeIdentity(
    pool: DatabasePool = this.getPool()
  ): Promise<RuntimeIdentityCheckResult> {
    const base = await super.validateRuntimeIdentity(pool);
    const reasons = [...base.reasons];
    if (base.roleName) {
      const normalized = base.roleName.trim().toLowerCase();
      if (FORBIDDEN_SUPABASE_RUNTIME_USERS.has(normalized) && !base.isPrivilegedDefaultRole) {
        reasons.push(`Supabase runtime role '${base.roleName}' is not an allowed restricted runtime identity.`);
      }
    }
    return {
      ...base,
      valid: reasons.length === 0,
      reasons
    };
  }

  validateMigrationEnvironment(env: NodeJS.ProcessEnv = process.env): MigrationValidationResult {
    return validateSupabasePostgresMigrationEnvironment(env);
  }
}
