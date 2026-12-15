/**
 * CS-SCME — Independent Standalone Database Runtime (Supabase PostgreSQL ONLY)
 *
 * Strictly reuses the repository's canonical `PostgresRuntime` and Supabase PostgreSQL
 * adapter from `server/db/postgres.ts` without importing Unified Backend's global pool
 * singleton, without adding Cloud SQL dependencies, and without permitting migration
 * or superuser credentials in SCME runtime.
 *
 * Connection Budget (Option A):
 *  - Cloud Run maxScale: 6 instances
 *  - SCME PG_POOL_MAX: <= 3 connections per instance
 *  - Maximum total SCME connections against Supavisor transaction pool (:6543): 18
 */

import {
  PostgresRuntime,
  SupabasePostgresAdapter,
  isCloudSqlSocketPath,
  isSupabaseDirectHostname,
  validateConnectionBudget,
  type DatabaseConnectionBudgetResult,
  type DatabaseHealth,
  type DatabasePool,
  type DatabaseProviderProfile,
  type PoolConstructor,
  type PostgresPoolLiveMetrics,
  type RuntimeIdentityCheckResult
} from '../db/postgres';
import { ScmeError } from './scmeErrors';

export const SCME_MAX_ALLOWED_POOL_MAX = 3;
export const SCME_DEFAULT_MAX_INSTANCES = 6;
export const SCME_RECOMMENDED_SUPABASE_MAX_CONNECTIONS = 100;

export interface ScmeDatabaseValidationSummary {
  provider: 'supabase_postgres';
  poolMode: string;
  sslMode: string;
  poolMax: number;
  maxInstances: number;
  connectionBudget: DatabaseConnectionBudgetResult;
}

const MIGRATION_OR_PRIVILEGED_DB_USERS = new Set([
  'postgres',
  'supabase_admin',
  'supabase_auth_admin',
  'curriculum_migrator',
  'curriculum_owner',
  'migration_runner',
  'migrator'
]);

function extractDatabaseUrlDetails(rawUrl: string): {
  username: string;
  hostname: string;
  port: string;
  sslmode: string | null;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      'DATABASE_URL for curriculum-scme is malformed.',
      503
    );
  }
  const username = decodeURIComponent(parsed.username || '').trim();
  const baseUsername = username.split('.')[0]?.toLowerCase() || '';
  return {
    username: baseUsername,
    hostname: parsed.hostname.toLowerCase(),
    port: parsed.port || '5432',
    sslmode: parsed.searchParams.get('sslmode')?.trim().toLowerCase() || null
  };
}

/**
 * Validates all Option A Supabase PostgreSQL runtime invariants for standalone `curriculum-scme`.
 * Fails closed on any Cloud SQL config, migration credential leakage, weak TLS, or pool budget overflow.
 */
export function validateScmeDatabaseEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  options: { strictProduction?: boolean } = {}
): ScmeDatabaseValidationSummary {
  const strictProduction =
    options.strictProduction ??
    (env.NODE_ENV === 'production' ||
      (env.SCME_ENVIRONMENT || '').trim().toUpperCase() === 'PRODUCTION');

  // 1. Explicitly reject any Cloud SQL configuration or connector usage
  const rawProvider = (env.DATABASE_PROVIDER || '').trim().toLowerCase();
  if (rawProvider && rawProvider !== 'supabase_postgres') {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme requires DATABASE_PROVIDER=supabase_postgres (received '${rawProvider}'). Cloud SQL and non-Supabase providers are prohibited.`,
      503
    );
  }
  if (strictProduction && rawProvider !== 'supabase_postgres') {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      'DATABASE_PROVIDER=supabase_postgres must be explicitly configured for standalone curriculum-scme.',
      503
    );
  }
  if (env.CLOUD_SQL_INSTANCE_CONNECTION_NAME?.trim()) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      'CLOUD_SQL_INSTANCE_CONNECTION_NAME is prohibited in curriculum-scme (Supabase PostgreSQL only).',
      503
    );
  }
  if (env.PGHOST && isCloudSqlSocketPath(env.PGHOST)) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      'Cloud SQL Unix socket paths (/cloudsql/...) are prohibited in curriculum-scme.',
      503
    );
  }

  // 2. Reject migration credentials in SCME runtime environment
  if (env.MIGRATION_DATABASE_URL?.trim()) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      'MIGRATION_DATABASE_URL must never be injected into curriculum-scme runtime.',
      503
    );
  }

  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      'DATABASE_URL is required for standalone curriculum-scme (sourced from curriculum-postgres-runtime-url).',
      503
    );
  }

  const urlDetails = extractDatabaseUrlDetails(databaseUrl);
  if (
    MIGRATION_OR_PRIVILEGED_DB_USERS.has(urlDetails.username) ||
    /migrat|admin|owner|superuser|service_role/i.test(urlDetails.username)
  ) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      'curriculum-scme runtime must use the least-privilege runtime database role (curriculum_runtime); migration or owner credentials are prohibited.',
      503
    );
  }

  // 3. Enforce Supavisor transaction pooling mode & prohibit direct :5432 migration URLs in production
  const poolMode = (env.DATABASE_POOL_MODE || '').trim().toLowerCase() || (strictProduction ? '' : 'supavisor_transaction');
  if (strictProduction && poolMode !== 'supavisor_transaction') {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme requires DATABASE_POOL_MODE=supavisor_transaction in production (received '${poolMode || 'unset'}').`,
      503
    );
  }
  if (poolMode === 'supavisor_transaction' && strictProduction) {
    if (isSupabaseDirectHostname(urlDetails.hostname) || urlDetails.port === '5432') {
      throw new ScmeError(
        'SCME_DATABASE_CONFIGURATION_INVALID',
        'curriculum-scme must connect through Supabase Supavisor transaction pooler (port 6543), not a direct session/migration endpoint (port 5432).',
        503
      );
    }
  }

  // 4. Enforce verify-full TLS
  const sslMode = (env.PGSSLMODE || urlDetails.sslmode || '').trim().toLowerCase();
  if (strictProduction && sslMode !== 'verify-full') {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme requires PGSSLMODE=verify-full in production (received '${sslMode || 'unset'}').`,
      503
    );
  }

  // 5. Enforce conservative connection pool sizing (PG_POOL_MAX <= 3) and total budget
  const rawPoolMax = env.PG_POOL_MAX?.trim();
  const poolMax = rawPoolMax ? Number(rawPoolMax) : SCME_MAX_ALLOWED_POOL_MAX;
  if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > SCME_MAX_ALLOWED_POOL_MAX) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme PG_POOL_MAX must be an integer between 1 and ${SCME_MAX_ALLOWED_POOL_MAX} (received '${rawPoolMax ?? ''}').`,
      503
    );
  }

  const maxInstances = Math.max(
    1,
    Number(env.SCME_MAX_INSTANCES || SCME_DEFAULT_MAX_INSTANCES) || SCME_DEFAULT_MAX_INSTANCES
  );
  const connectionBudget = validateConnectionBudget({
    maxInstances,
    poolMaxPerInstance: poolMax,
    databaseMaxConnections: SCME_RECOMMENDED_SUPABASE_MAX_CONNECTIONS
  });

  if (!connectionBudget.valid) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme connection budget exceeded (${connectionBudget.requiredConnections} required connections).`,
      503
    );
  }

  return {
    provider: 'supabase_postgres',
    poolMode: poolMode || 'supavisor_transaction',
    sslMode: sslMode || 'verify-full',
    poolMax,
    maxInstances,
    connectionBudget
  };
}

/**
 * Independent PostgreSQL pool owner for standalone `curriculum-scme`.
 * Creates its own `PostgresRuntime` instance — never shares Unified Backend's global pool.
 */
export class ScmeDatabaseRuntime {
  public readonly validation: ScmeDatabaseValidationSummary;
  private readonly runtime: PostgresRuntime;
  private closed = false;

  constructor(
    env: NodeJS.ProcessEnv = process.env,
    options: { strictProduction?: boolean; PoolType?: PoolConstructor } = {}
  ) {
    this.validation = validateScmeDatabaseEnvironment(env, {
      strictProduction: options.strictProduction
    });

    const normalizedEnv: NodeJS.ProcessEnv = {
      ...env,
      DATABASE_PROVIDER: 'supabase_postgres',
      DATABASE_POOL_MODE: this.validation.poolMode,
      PGSSLMODE: this.validation.sslMode,
      PG_POOL_MAX: String(this.validation.poolMax)
    };

    this.runtime = new PostgresRuntime(normalizedEnv, options.PoolType);
    if (!this.runtime.configured) {
      throw new ScmeError(
        'SCME_DATABASE_CONFIGURATION_INVALID',
        `Standalone curriculum-scme PostgreSQL runtime failed configuration (${this.runtime.configurationFailureKind || 'unknown'}).`,
        503
      );
    }
  }

  getPool(): DatabasePool {
    if (this.closed) {
      throw new ScmeError('SCME_DATABASE_UNAVAILABLE', 'SCME database pool has been closed.', 503);
    }
    return this.runtime.getPool();
  }

  getProviderProfile(): DatabaseProviderProfile | undefined {
    return this.runtime.getProviderProfile();
  }

  getPoolMetrics(): PostgresPoolLiveMetrics {
    return this.runtime.getPoolMetrics();
  }

  async healthCheck(): Promise<DatabaseHealth> {
    if (this.closed) {
      return {
        configured: false,
        connectionVerified: false,
        error: 'unavailable'
      };
    }
    return this.runtime.healthCheck();
  }

  async verifyRuntimeIdentity(): Promise<RuntimeIdentityCheckResult> {
    const adapter = this.runtime.getAdapter();
    if (adapter instanceof SupabasePostgresAdapter) {
      return adapter.validateRuntimeIdentity();
    }
    return {
      valid: false,
      roleName: null,
      isSuperuser: false,
      hasBypassRls: false,
      isPrivilegedDefaultRole: false,
      reasons: ['Standalone SCME requires SupabasePostgresAdapter.']
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.runtime.close();
  }
}
