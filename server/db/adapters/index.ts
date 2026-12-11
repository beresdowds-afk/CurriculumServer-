import { Pool } from 'pg';
import {
  configError,
  parseBasePostgresEnvironment,
  selectDatabaseProviderForDeployment,
  type DatabaseProvider,
  type DatabaseProviderAdapter,
  type ParsedPostgresConnectionInput,
  type PoolConstructor
} from './databaseAdapter';
import {
  resolveSupabasePostgresConfig,
  SupabasePostgresAdapter,
  type ResolvedAdapterConfig
} from './supabasePostgresAdapter';
import {
  CloudSqlPostgresAdapter,
  resolveCloudSqlPostgresConfig
} from './cloudSqlPostgresAdapter';
import {
  resolveStandardPostgresConfig,
  StandardPostgresAdapter
} from './standardPostgresAdapter';

export * from './databaseAdapter';
export * from './supabasePostgresAdapter';
export * from './cloudSqlPostgresAdapter';
export * from './standardPostgresAdapter';

/**
 * Resolves the active database provider strictly from explicit configuration and
 * deployment-architecture rules.
 *
 * Important invariants:
 * - Presence of GCP_PROJECT_ID / GOOGLE_CLOUD_PROJECT NEVER triggers Cloud SQL.
 * - Presence of Supabase metadata env vars NEVER overrides an explicit Cloud SQL configuration.
 * - Conflicting hints (e.g., CLOUD_SQL_CONNECTION_NAME + Supabase host) fail closed.
 */
export function resolveActiveDatabaseProvider(
  parsed: ParsedPostgresConnectionInput
): DatabaseProvider {
  const {
    rawProvider,
    rawDeploymentType,
    isCloudSqlSocket,
    isSupabaseHost,
    cloudSqlInstanceConnectionName,
    env
  } = parsed;

  if (cloudSqlInstanceConnectionName && isSupabaseHost) {
    throw configError(
      'configuration_malformed',
      'Conflicting database provider configuration: CLOUD_SQL_CONNECTION_NAME cannot be combined with a Supabase hostname.'
    );
  }

  if (rawDeploymentType) {
    const selected = selectDatabaseProviderForDeployment({
      deploymentType: rawDeploymentType,
      configuredProvider: rawProvider,
      customerProjectId: env.CUSTOMER_GCP_PROJECT_ID?.trim() || null,
      nodeEnv: env.NODE_ENV
    });
    if (selected.provider === 'supabase_postgres' && (isCloudSqlSocket || cloudSqlInstanceConnectionName)) {
      throw configError(
        'configuration_malformed',
        `Deployment type '${rawDeploymentType}' selected Supabase PostgreSQL, which conflicts with Cloud SQL socket/connection configuration.`
      );
    }
    if (selected.provider === 'cloud_sql_postgres' && isSupabaseHost) {
      throw configError(
        'configuration_malformed',
        `Deployment type '${rawDeploymentType}' selected Google Cloud SQL, which conflicts with a Supabase hostname.`
      );
    }
    return selected.provider;
  }

  if (rawProvider) {
    return rawProvider;
  }

  if (isCloudSqlSocket) {
    return 'cloud_sql_postgres';
  }

  if (cloudSqlInstanceConnectionName && !isSupabaseHost) {
    // Ambiguous unless explicitly declared via DATABASE_PROVIDER=cloud_sql_postgres or /cloudsql/ socket.
    throw configError(
      'configuration_malformed',
      'CLOUD_SQL_CONNECTION_NAME is set without DATABASE_PROVIDER=cloud_sql_postgres or a /cloudsql/ socket path.'
    );
  }

  if (isSupabaseHost || env.NODE_ENV === 'production') {
    return 'supabase_postgres';
  }

  return 'standard_postgres';
}

export function resolveAdapterConnection(
  env: NodeJS.ProcessEnv = process.env
): ResolvedAdapterConfig {
  const parsed = parseBasePostgresEnvironment(env);
  const provider = resolveActiveDatabaseProvider(parsed);

  switch (provider) {
    case 'supabase_postgres':
      return resolveSupabasePostgresConfig(parsed);
    case 'cloud_sql_postgres':
      return resolveCloudSqlPostgresConfig(parsed);
    case 'standard_postgres':
      return resolveStandardPostgresConfig(parsed);
  }
}

export function createDatabaseProviderAdapter(
  env: NodeJS.ProcessEnv = process.env,
  PoolType: PoolConstructor = Pool
): DatabaseProviderAdapter {
  const resolved = resolveAdapterConnection(env);
  switch (resolved.profile.provider) {
    case 'supabase_postgres':
      return new SupabasePostgresAdapter(resolved, PoolType);
    case 'cloud_sql_postgres':
      return new CloudSqlPostgresAdapter(resolved, PoolType);
    case 'standard_postgres':
      return new StandardPostgresAdapter(resolved, PoolType);
  }
}
