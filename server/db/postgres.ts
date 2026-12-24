import 'dotenv/config';
import { Pool } from 'pg';
import type { QueryResult, QueryResultRow } from 'pg';
import type { VerifiedTenantPrincipal } from './tenantContext';
import type { PlatformReadiness } from './readiness';
import {
  validateSupabasePostgresMigrationEnvironment,
  validateCloudSqlPostgresMigrationEnvironment,
  validateStandardPostgresMigrationEnvironment,
  classifyDatabaseError,
  configError,
  createDatabaseProviderAdapter,
  DatabaseFailure,
  inTransaction,
  isCloudSqlSocketPath,
  isSupabaseDirectHostname,
  isSupabaseHostname,
  isSupabaseManagementCredential,
  isSupabasePoolerHostname,
  parseBasePostgresEnvironment,
  parseCloudSqlInstanceConnectionName,
  resolveActiveDatabaseProvider,
  resolveAdapterConnection,
  selectDatabaseProviderForDeployment,
  validateConnectionBudget,
  SupabasePostgresAdapter,
  CloudSqlPostgresAdapter,
  StandardPostgresAdapter,
  SharedPostgresAdapterBase,
  type DatabaseClient,
  type DatabaseConnectionBudgetInput,
  type DatabaseConnectionBudgetResult,
  type DatabaseDeploymentType,
  type DatabaseFailureKind,
  type DatabaseHealth,
  type DatabaseIsolationModel,
  type DatabasePool,
  type DatabasePoolMode,
  type DatabaseProvider,
  type DatabaseProviderAdapter,
  type DatabaseProviderProfile,
  type DatabaseProviderSelectionInput,
  type DatabaseProviderSelectionResult,
  type MigrationValidationResult,
  type PoolConstructor,
  type PostgreSqlConfig,
  type PostgresPoolLiveMetrics,
  type RuntimeIdentityCheckResult
} from './adapters';

export {
  classifyDatabaseError,
  createDatabaseProviderAdapter,
  DatabaseFailure,
  inTransaction,
  isCloudSqlSocketPath,
  isSupabaseDirectHostname,
  isSupabaseHostname,
  isSupabaseManagementCredential,
  isSupabasePoolerHostname,
  parseCloudSqlInstanceConnectionName,
  resolveActiveDatabaseProvider,
  resolveAdapterConnection,
  selectDatabaseProviderForDeployment,
  validateConnectionBudget,
  SupabasePostgresAdapter,
  CloudSqlPostgresAdapter,
  StandardPostgresAdapter,
  SharedPostgresAdapterBase,
  type DatabaseClient,
  type DatabaseConnectionBudgetInput,
  type DatabaseConnectionBudgetResult,
  type DatabaseDeploymentType,
  type DatabaseFailureKind,
  type DatabaseHealth,
  type DatabaseIsolationModel,
  type DatabasePool,
  type DatabasePoolMode,
  type DatabaseProvider,
  type DatabaseProviderAdapter,
  type DatabaseProviderProfile,
  type DatabaseProviderSelectionInput,
  type DatabaseProviderSelectionResult,
  type MigrationValidationResult,
  type PoolConstructor,
  type PostgreSqlConfig,
  type PostgresPoolLiveMetrics,
  type RuntimeIdentityCheckResult
};

export function readPostgresConfig(
  env: NodeJS.ProcessEnv = process.env
): PostgreSqlConfig {
  return resolveAdapterConnection(env).config;
}

export function resolveDatabaseProviderProfile(
  env: NodeJS.ProcessEnv = process.env
): DatabaseProviderProfile {
  return resolveAdapterConnection(env).profile;
}

/**
 * Builds an isolated migration environment enforcing strict runtime-vs-migration
 * credential separation and rejecting Supavisor transaction pooling (:6543)
 * because the migration runner requires session-level pg_advisory_lock.
 */
function validateProviderMigrationEnvironment(
  env: NodeJS.ProcessEnv = process.env
): MigrationValidationResult {
  const providerDiscoveryEnv: NodeJS.ProcessEnv = { ...env };
  if (env.MIGRATION_DATABASE_URL?.trim()) {
    providerDiscoveryEnv.DATABASE_URL = env.MIGRATION_DATABASE_URL.trim();
  }

  for (const name of ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD']) {
    delete providerDiscoveryEnv[name];
  }

  const provider = resolveActiveDatabaseProvider(
    parseBasePostgresEnvironment(providerDiscoveryEnv)
  );

  switch (provider) {
    case 'supabase_postgres':
      return validateSupabasePostgresMigrationEnvironment(env);
    case 'cloud_sql_postgres':
      return validateCloudSqlPostgresMigrationEnvironment(env);
    case 'standard_postgres':
      return validateStandardPostgresMigrationEnvironment(env);
  }
}

export function buildMigrationEnvironment(
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  return validateProviderMigrationEnvironment(env).environment;
}

export function readMigrationPostgresConfig(
  env: NodeJS.ProcessEnv = process.env
): { config: PostgreSqlConfig; profile: DatabaseProviderProfile } {
  const { config, profile } = validateProviderMigrationEnvironment(env);
  return { config, profile };
}

export class PostgresRuntime {
  private readonly adapter?: DatabaseProviderAdapter;
  private readonly configurationFailure?: DatabaseFailure;

  constructor(
    env: NodeJS.ProcessEnv = process.env,
    PoolType: PoolConstructor = Pool
  ) {
    try {
      this.adapter = createDatabaseProviderAdapter(env, PoolType);
    } catch (error) {
      if (!(error instanceof DatabaseFailure)) throw error;
      this.configurationFailure = error;
    }
  }

  getAdapter(): DatabaseProviderAdapter {
    if (!this.adapter) {
      throw this.configurationFailure || configError('configuration_missing');
    }
    return this.adapter;
  }

  getProviderProfile(): DatabaseProviderProfile | undefined {
    return this.adapter?.profile;
  }

  getPoolMetrics(): PostgresPoolLiveMetrics {
    if (!this.adapter) {
      return {
        configuredPoolMax: 10,
        totalCount: 0,
        idleCount: 0,
        activeCount: 0,
        waitingCount: 0,
        acquisitionWaitMs: { p50: 0, p95: 0, max: 0 },
        connectionTimeouts: 0,
        connectionFailures: 0,
        sampleCount: 0
      };
    }
    return this.adapter.getPoolMetrics();
  }

  get configured(): boolean {
    return Boolean(this.adapter);
  }

  get configurationFailureKind(): DatabaseFailureKind | undefined {
    return this.configurationFailure?.kind;
  }

  getPool(): DatabasePool {
    return this.getAdapter().getPool();
  }

  async healthCheck(): Promise<DatabaseHealth> {
    if (!this.adapter) {
      return {
        configured: false,
        connectionVerified: false,
        error: this.configurationFailure?.kind || 'configuration_missing'
      };
    }
    const result = await this.adapter.healthCheck();
    return result.error
      ? {
          configured: result.configured,
          connectionVerified: result.connectionVerified,
          error: result.error
        }
      : {
          configured: result.configured,
          connectionVerified: result.connectionVerified
        };
  }

  async verifyReadiness(options?: { scmeHydrated?: boolean }): Promise<PlatformReadiness> {
    if (!this.adapter) {
      const { inspectPlatformReadiness } = await import('./readiness');
      return inspectPlatformReadiness(undefined, false, this.configurationFailure?.kind, {
        scmeHydrated: options?.scmeHydrated
      });
    }
    return this.adapter.verifyReadiness(options);
  }

  async inTransaction<T>(operation: (client: DatabaseClient) => Promise<T>): Promise<T> {
    return this.getAdapter().inTransaction(operation);
  }

  async withTenantContext<T>(
    principal: VerifiedTenantPrincipal,
    operation: (client: DatabaseClient) => Promise<T>
  ): Promise<T> {
    return this.getAdapter().withTenantContext(principal, operation);
  }

  async withControlPlaneContext<T>(
    principal: VerifiedTenantPrincipal,
    operation: (client: DatabaseClient) => Promise<T>
  ): Promise<T> {
    return this.getAdapter().withControlPlaneContext(principal, operation);
  }

  async close(): Promise<void> {
    if (this.adapter) await this.adapter.close();
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> {
    return this.getAdapter().query<R>(text, values);
  }
}

export const postgresRuntime = new PostgresRuntime();
