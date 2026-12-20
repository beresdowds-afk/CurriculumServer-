/**
 * CS-SCME — Independent Standalone Database Runtime (Dedicated Cloud SQL PostgreSQL 17 Database)
 *
 * AUTHORITATIVE DATABASE ALLOCATION DECISION:
 *  - Central shared Curriculum Server (`unified-backend`) remains on Supabase PostgreSQL 17.
 *  - Standalone `curriculum-scme` MUST use a dedicated PostgreSQL 17 database (`curriculum_scme`)
 *    hosted on the existing shared-core Google Cloud SQL PostgreSQL 17 instance (outside Supabase).
 *  - ZERO Supabase fallback is permitted in SCME runtime.
 *  - NEVER shares the central shared platform database (`curriculum_platform` / `postgres`) or
 *    any standalone school-instance database (`tenant_*`, `school_*`, `inst_*`).
 *  - Requires a dedicated restricted non-owner SCME runtime role (`scme_runtime_user` / `scme_runtime`),
 *    strictly separated from `scme_migrator`, `curriculum_runtime`, and superuser/owner roles.
 *  - Connection Budget (Shared-Core Cloud SQL Safety):
 *      - Cloud Run maxScale: 6 instances
 *      - SCME PG_POOL_MAX: <= 3 connections per instance
 *      - Maximum total SCME connections against shared-core Cloud SQL: 18
 */

import {
  CloudSqlPostgresAdapter,
  PostgresRuntime,
  isCloudSqlSocketPath,
  isSupabaseDirectHostname,
  isSupabaseHostname,
  isSupabasePoolerHostname,
  parseCloudSqlInstanceConnectionName,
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
export const SCME_SHARED_CORE_CLOUD_SQL_MAX_CONNECTIONS = 100;
export const SCME_CANONICAL_DATABASE_NAME = 'curriculum_scme';
export const SCME_CANONICAL_RUNTIME_SECRET_NAME = 'curriculum-scme-postgres-runtime-url';
export const SCME_CANONICAL_MIGRATION_SECRET_NAME = 'curriculum-scme-postgres-migration-url';

export interface ScmeDatabaseValidationSummary {
  provider: 'cloud_sql_postgres';
  poolMode: 'direct';
  databaseName: string;
  runtimeUser: string;
  cloudSqlConnectionName: string | null;
  transportMode: 'cloud_sql_unix_socket' | 'encrypted_tcp';
  sslMode: string;
  poolMax: number;
  maxInstances: number;
  connectionBudget: DatabaseConnectionBudgetResult;
}

const PROHIBITED_SCME_DB_USERS = new Set([
  'postgres',
  'supabase_admin',
  'supabase_auth_admin',
  'curriculum_runtime',
  'curriculum_migrator',
  'curriculum_owner',
  'scme_migrator',
  'scme_owner',
  'migration_runner',
  'migrator',
  'cloudsqlsuperuser',
  'cloudsqladmin'
]);

const PROHIBITED_SCME_DATABASE_NAMES = new Set([
  'postgres',
  'template0',
  'template1',
  'curriculum_platform',
  'curriculum_server',
  'curriculum_flow',
  'unified_backend'
]);

const STANDALONE_SCHOOL_DATABASE_NAME_RE = /^(?:tenant|school|inst|instance|academy|college|campus)_/i;

function extractDatabaseUrlDetails(rawUrl: string): {
  username: string;
  hostname: string;
  port: string;
  databaseName: string;
  socketHostParam: string | null;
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
  const databaseName = decodeURIComponent((parsed.pathname || '').replace(/^\/+/, '')).trim().toLowerCase();
  const socketHostParam = parsed.searchParams.get('host')?.trim() || null;
  return {
    username: baseUsername,
    hostname: parsed.hostname.toLowerCase(),
    port: parsed.port || '5432',
    databaseName,
    socketHostParam,
    sslmode: parsed.searchParams.get('sslmode')?.trim().toLowerCase() || null
  };
}

/**
 * Validates all dedicated Cloud SQL PostgreSQL 17 runtime invariants for standalone `curriculum-scme`.
 * Fails closed on any Supabase fallback, shared-platform or school DB collision, migration credential
 * leakage, weak TLS, unconfigured Cloud SQL target, or shared-core connection pool overflow.
 */
export function validateScmeDatabaseEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  options: { strictProduction?: boolean } = {}
): ScmeDatabaseValidationSummary {
  const strictProduction =
    options.strictProduction ??
    (env.NODE_ENV === 'production' ||
      (env.SCME_ENVIRONMENT || '').trim().toUpperCase() === 'PRODUCTION');

  // 1. Enforce Cloud SQL PostgreSQL 17 provider and unconditionally prohibit Supabase fallback
  const rawProvider = (env.DATABASE_PROVIDER || '').trim().toLowerCase();
  if (rawProvider && rawProvider !== 'cloud_sql_postgres') {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme requires DATABASE_PROVIDER=cloud_sql_postgres (received '${rawProvider}'). Supabase PostgreSQL and non-Cloud-SQL fallbacks are strictly prohibited for SCME.`,
      503
    );
  }
  if (strictProduction && rawProvider !== 'cloud_sql_postgres') {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      'DATABASE_PROVIDER=cloud_sql_postgres must be explicitly configured for standalone curriculum-scme (zero Supabase fallback).',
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
      `DATABASE_URL is required for standalone curriculum-scme (sourced from dedicated Secret Manager secret ${SCME_CANONICAL_RUNTIME_SECRET_NAME}).`,
      503
    );
  }

  const urlDetails = extractDatabaseUrlDetails(databaseUrl);

  // 3. Unconditionally block Supabase endpoints & Supavisor pooling in SCME
  if (
    isSupabaseHostname(urlDetails.hostname) ||
    isSupabasePoolerHostname(urlDetails.hostname) ||
    isSupabaseDirectHostname(urlDetails.hostname) ||
    urlDetails.port === '6543'
  ) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      'curriculum-scme cannot connect to Supabase or Supavisor (:6543). SCME must use its dedicated PostgreSQL 17 database on the existing shared-core Google Cloud SQL instance.',
      503
    );
  }

  const poolMode = (env.DATABASE_POOL_MODE || '').trim().toLowerCase() || 'direct';
  if (poolMode !== 'direct') {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme requires DATABASE_POOL_MODE=direct for Cloud SQL PostgreSQL (received '${poolMode}'). Supavisor pooling modes are prohibited.`,
      503
    );
  }

  // 4. Enforce dedicated SCME database separation (neither shared platform DB nor standalone school DB)
  const expectedDbName = (env.SCME_DATABASE_NAME || SCME_CANONICAL_DATABASE_NAME).trim().toLowerCase();
  const actualDbName = urlDetails.databaseName;
  if (!actualDbName) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      'curriculum-scme DATABASE_URL must explicitly specify the dedicated SCME database name (curriculum_scme).',
      503
    );
  }
  if (PROHIBITED_SCME_DATABASE_NAMES.has(actualDbName)) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme cannot use shared/default database '${actualDbName}'; a dedicated SCME database (${SCME_CANONICAL_DATABASE_NAME}) is required.`,
      503
    );
  }
  if (STANDALONE_SCHOOL_DATABASE_NAME_RE.test(actualDbName)) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme database '${actualDbName}' collides with standalone school-instance database naming; SCME must remain isolated in '${SCME_CANONICAL_DATABASE_NAME}'.`,
      503
    );
  }
  if (strictProduction && actualDbName !== SCME_CANONICAL_DATABASE_NAME) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme production runtime requires dedicated database '${SCME_CANONICAL_DATABASE_NAME}' (received '${actualDbName}').`,
      503
    );
  }
  if (expectedDbName && actualDbName !== expectedDbName) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme DATABASE_URL database '${actualDbName}' does not match configured SCME_DATABASE_NAME '${expectedDbName}'.`,
      503
    );
  }

  // 5. Enforce dedicated restricted non-owner SCME DB runtime user
  if (
    !urlDetails.username ||
    PROHIBITED_SCME_DB_USERS.has(urlDetails.username) ||
    /migrat|admin|owner|superuser|service_role/i.test(urlDetails.username)
  ) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      'curriculum-scme runtime must use a dedicated least-privilege SCME runtime database user (e.g. scme_runtime_user); shared-platform, migration, owner, or superuser credentials are prohibited.',
      503
    );
  }

  // 6. Validate Cloud SQL instance connection & encrypted transport (Cloud SQL Unix socket or verify-full TLS)
  const rawConnA = env.CLOUD_SQL_CONNECTION_NAME?.trim() || '';
  const rawConnB = env.CLOUD_SQL_INSTANCE_CONNECTION_NAME?.trim() || '';
  if (rawConnA && rawConnB && rawConnA !== rawConnB) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      'Conflicting Cloud SQL instance identifiers between CLOUD_SQL_CONNECTION_NAME and CLOUD_SQL_INSTANCE_CONNECTION_NAME.',
      503
    );
  }
  const rawCloudSqlConnection = rawConnA || rawConnB || '';
  const socketCandidate = urlDetails.socketHostParam || env.PGHOST?.trim() || '';
  const usesCloudSqlSocket = isCloudSqlSocketPath(socketCandidate);
  let resolvedCloudSqlConnection: string | null = null;

  if (rawCloudSqlConnection) {
    const parsedConn = parseCloudSqlInstanceConnectionName(rawCloudSqlConnection);
    if (!parsedConn) {
      throw new ScmeError(
        'SCME_DATABASE_CONFIGURATION_INVALID',
        `CLOUD_SQL_CONNECTION_NAME must follow <project>:<region>:<instance> format (received '${rawCloudSqlConnection}').`,
        503
      );
    }
    resolvedCloudSqlConnection = parsedConn;
  }

  if (usesCloudSqlSocket) {
    const socketInstance = parseCloudSqlInstanceConnectionName(socketCandidate);
    if (!socketInstance) {
      throw new ScmeError(
        'SCME_DATABASE_CONFIGURATION_INVALID',
        'Cloud SQL Unix socket path must follow /cloudsql/<project>:<region>:<instance>.',
        503
      );
    }
    if (resolvedCloudSqlConnection && resolvedCloudSqlConnection !== socketInstance) {
      throw new ScmeError(
        'SCME_DATABASE_CONFIGURATION_INVALID',
        `Cloud SQL Unix socket instance '${socketInstance}' does not match CLOUD_SQL_CONNECTION_NAME '${resolvedCloudSqlConnection}'.`,
        503
      );
    }
    resolvedCloudSqlConnection = socketInstance;
  }

  if (strictProduction && !resolvedCloudSqlConnection) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      'CLOUD_SQL_CONNECTION_NAME (<project>:<region>:<instance>) or a /cloudsql/<project>:<region>:<instance> Unix socket is required for standalone curriculum-scme in production.',
      503
    );
  }

  const sslMode = (env.PGSSLMODE || urlDetails.sslmode || '').trim().toLowerCase();
  if (strictProduction && !usesCloudSqlSocket && sslMode !== 'verify-full') {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme Cloud SQL TCP connections require PGSSLMODE=verify-full in production (received '${sslMode || 'unset'}').`,
      503
    );
  }
  if (strictProduction && usesCloudSqlSocket && sslMode && sslMode !== 'verify-full' && sslMode !== 'require' && sslMode !== 'disable') {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme received unsupported PGSSLMODE '${sslMode}' for Cloud SQL Unix socket transport.`,
      503
    );
  }

  // 7. Enforce conservative shared-core Cloud SQL connection pool sizing (PG_POOL_MAX <= 3) and total budget
  const rawPoolMax = env.PG_POOL_MAX?.trim();
  const poolMax = rawPoolMax ? Number(rawPoolMax) : SCME_MAX_ALLOWED_POOL_MAX;
  if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > SCME_MAX_ALLOWED_POOL_MAX) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme PG_POOL_MAX must be an integer between 1 and ${SCME_MAX_ALLOWED_POOL_MAX} for shared-core Cloud SQL safety (received '${rawPoolMax ?? ''}').`,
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
    databaseMaxConnections: SCME_SHARED_CORE_CLOUD_SQL_MAX_CONNECTIONS
  });

  if (!connectionBudget.valid) {
    throw new ScmeError(
      'SCME_DATABASE_CONFIGURATION_INVALID',
      `curriculum-scme shared-core Cloud SQL connection budget exceeded (${connectionBudget.requiredConnections} required connections).`,
      503
    );
  }

  return {
    provider: 'cloud_sql_postgres',
    poolMode: 'direct',
    databaseName: actualDbName,
    runtimeUser: urlDetails.username,
    cloudSqlConnectionName: resolvedCloudSqlConnection,
    transportMode: usesCloudSqlSocket ? 'cloud_sql_unix_socket' : 'encrypted_tcp',
    sslMode: sslMode || 'verify-full',
    poolMax,
    maxInstances,
    connectionBudget
  };
}

/**
 * Independent Cloud SQL PostgreSQL 17 pool owner for standalone `curriculum-scme`.
 * Creates its own `PostgresRuntime` instance — never shares Unified Backend's Supabase global pool.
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
      DATABASE_PROVIDER: 'cloud_sql_postgres',
      DATABASE_POOL_MODE: 'direct',
      PGSSLMODE: this.validation.sslMode,
      PG_POOL_MAX: String(this.validation.poolMax),
      ...(this.validation.cloudSqlConnectionName
        ? { CLOUD_SQL_CONNECTION_NAME: this.validation.cloudSqlConnectionName }
        : {})
    };
    delete normalizedEnv.DATABASE_DEPLOYMENT_TYPE;

    this.runtime = new PostgresRuntime(normalizedEnv, options.PoolType);
    if (!this.runtime.configured) {
      throw new ScmeError(
        'SCME_DATABASE_CONFIGURATION_INVALID',
        `Standalone curriculum-scme Cloud SQL PostgreSQL runtime failed configuration (${this.runtime.configurationFailureKind || 'unknown'}).`,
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
    if (!(adapter instanceof CloudSqlPostgresAdapter)) {
      return {
        valid: false,
        roleName: null,
        isSuperuser: false,
        hasBypassRls: false,
        isPrivilegedDefaultRole: false,
        reasons: ['Standalone SCME requires CloudSqlPostgresAdapter (Supabase fallback is prohibited).']
      };
    }
    const base = await adapter.validateRuntimeIdentity();
    const reasons = [...base.reasons];
    const roleLower = (base.roleName || '').trim().toLowerCase();
    if (roleLower && (PROHIBITED_SCME_DB_USERS.has(roleLower) || /migrat|admin|owner|superuser/i.test(roleLower))) {
      reasons.push(`SCME runtime role '${base.roleName}' is prohibited; use a dedicated restricted SCME runtime user.`);
    }
    return {
      ...base,
      valid: base.valid && reasons.length === 0,
      reasons
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.runtime.close();
  }
}
