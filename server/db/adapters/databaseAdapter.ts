import { existsSync, readFileSync } from 'node:fs';
import { Pool } from 'pg';
import type { PoolConfig, PoolClient, QueryResult, QueryResultRow } from 'pg';
import type { VerifiedTenantPrincipal } from '../tenantContext';
import type { PlatformReadiness } from '../readiness';

export type DatabaseProvider =
  | 'supabase_postgres'
  | 'standard_postgres'
  | 'cloud_sql_postgres';

export type DatabasePoolMode =
  | 'direct'
  | 'supavisor_session'
  | 'supavisor_transaction';

export type DatabaseDeploymentType =
  | 'shared_platform'
  | 'shared_school_tenant'
  | 'standalone_school'
  | 'dedicated_school_database'
  | 'customer_owned_gcp_project'
  | 'local_development';

export type DatabaseIsolationModel =
  | 'shared_schema_isolated'
  | 'separate_database'
  | 'separate_supabase_project'
  | 'standalone_cloud_sql'
  | 'standard_external';

export interface DatabaseProviderProfile {
  readonly provider: DatabaseProvider;
  readonly poolMode: DatabasePoolMode;
  readonly sslMode: 'disable' | 'require' | 'verify-ca' | 'verify-full';
  readonly hostKind: 'tcp' | 'unix_socket';
  readonly isSupabaseHost: boolean;
  readonly supportsAdvisoryLocks: boolean;
  readonly supportsPreparedStatements: boolean;
  readonly port: number;
  readonly poolMax: number;
  readonly idleTimeoutMillis: number;
  readonly connectionTimeoutMillis: number;
  readonly statementTimeoutMillis: number;
  readonly usesCustomCaCert: boolean;
  readonly cloudSqlInstanceConnectionName?: string;
  readonly deploymentType?: DatabaseDeploymentType;
}

export type DatabaseFailureKind =
  | 'configuration_missing'
  | 'configuration_malformed'
  | 'unavailable'
  | 'authentication'
  | 'timeout'
  | 'migration'
  | 'query';

export class DatabaseFailure extends Error {
  constructor(
    public readonly kind: DatabaseFailureKind,
    message: string
  ) {
    super(message);
    this.name = 'DatabaseFailure';
  }
}

export type PostgreSqlConfig = PoolConfig;

export interface DatabasePool {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>>;
  connect(
    callback: (
      err: Error | undefined,
      client: PoolClient | undefined,
      done: PoolClient['release']
    ) => void
  ): void;
  connect(): Promise<DatabaseClient>;
  end(): Promise<void>;
  on(event: 'error', listener: (error: Error) => void): this;
}

export interface DatabaseClient {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>>;
  release(err?: Error | boolean): void;
}

export type PoolConstructor = new (config: PostgreSqlConfig) => DatabasePool;

export interface DatabaseHealth {
  configured: boolean;
  connectionVerified: boolean;
  provider?: DatabaseProvider;
  poolMode?: DatabasePoolMode;
  error?: DatabaseFailureKind;
}

export interface PostgresPoolLiveMetrics {
  readonly configuredPoolMax: number;
  readonly totalCount: number;
  readonly idleCount: number;
  readonly activeCount: number;
  readonly waitingCount: number;
  readonly acquisitionWaitMs: { p50: number; p95: number; max: number };
  readonly connectionTimeouts: number;
  readonly connectionFailures: number;
  readonly sampleCount: number;
}

export interface RuntimeIdentityCheckResult {
  readonly valid: boolean;
  readonly roleName: string | null;
  readonly isSuperuser: boolean;
  readonly hasBypassRls: boolean;
  readonly isPrivilegedDefaultRole: boolean;
  readonly reasons: readonly string[];
}

export interface MigrationValidationResult {
  readonly config: PostgreSqlConfig;
  readonly profile: DatabaseProviderProfile;
  readonly environment: NodeJS.ProcessEnv;
}

export interface DatabaseConnectionBudgetInput {
  readonly maxInstances: number;
  readonly poolMaxPerInstance: number;
  readonly databaseMaxConnections: number;
  readonly reservedConnections?: number;
}

export interface DatabaseConnectionBudgetResult {
  readonly valid: boolean;
  readonly requiredConnections: number;
  readonly availableConnections: number;
  readonly headroomConnections: number;
  readonly reason?: string;
}

export interface DatabaseProviderSelectionInput {
  readonly deploymentType: DatabaseDeploymentType;
  readonly configuredProvider?: DatabaseProvider;
  readonly requestedIsolationModel?: DatabaseIsolationModel;
  readonly customerProjectId?: string | null;
  readonly nodeEnv?: string;
}

export interface DatabaseProviderSelectionResult {
  readonly provider: DatabaseProvider;
  readonly isolationModel: DatabaseIsolationModel;
  readonly defaultPoolMode: DatabasePoolMode;
  readonly deploymentType: DatabaseDeploymentType;
  readonly ownership: 'platform_managed_supabase' | 'platform_managed_cloud_sql' | 'customer_owned_cloud_sql' | 'local_or_external';
}

export interface DatabaseProviderAdapter {
  readonly provider: DatabaseProvider;
  readonly profile: DatabaseProviderProfile;
  readonly config: PostgreSqlConfig;
  getPool(): DatabasePool;
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>>;
  inTransaction<T>(operation: (client: DatabaseClient) => Promise<T>): Promise<T>;
  withTenantContext<T>(
    principal: VerifiedTenantPrincipal,
    operation: (client: DatabaseClient) => Promise<T>
  ): Promise<T>;
  withControlPlaneContext<T>(
    principal: VerifiedTenantPrincipal,
    operation: (client: DatabaseClient) => Promise<T>
  ): Promise<T>;
  healthCheck(): Promise<DatabaseHealth>;
  verifyReadiness(options?: { scmeHydrated?: boolean }): Promise<PlatformReadiness>;
  validateRuntimeIdentity(pool?: DatabasePool): Promise<RuntimeIdentityCheckResult>;
  validateMigrationEnvironment(env: NodeJS.ProcessEnv): MigrationValidationResult;
  classifyError(error: unknown): DatabaseFailureKind;
  getPoolMetrics(): PostgresPoolLiveMetrics;
  close(): Promise<void>;
}

export const SSL_MODES = new Set(['disable', 'require', 'verify-ca', 'verify-full']);
export const DATABASE_PROVIDERS = new Set<DatabaseProvider>([
  'supabase_postgres',
  'standard_postgres',
  'cloud_sql_postgres'
]);
export const DATABASE_POOL_MODES = new Set<DatabasePoolMode>([
  'direct',
  'supavisor_session',
  'supavisor_transaction'
]);
export const DATABASE_DEPLOYMENT_TYPES = new Set<DatabaseDeploymentType>([
  'shared_platform',
  'shared_school_tenant',
  'standalone_school',
  'dedicated_school_database',
  'customer_owned_gcp_project',
  'local_development'
]);

const CLOUD_SQL_INSTANCE_CONNECTION_NAME_RE =
  /^[a-z][a-z0-9-]{4,28}[a-z0-9]:[a-z]+-[a-z0-9-]+\d:[a-z][a-z0-9-]{0,97}$/;

const PRIVILEGED_DEFAULT_ROLES = new Set([
  'postgres',
  'supabase_admin',
  'supabase_auth_admin',
  'supabase_storage_admin',
  'service_role',
  'cloudsqlsuperuser',
  'cloudsqladmin'
]);

export function configError(
  kind: 'configuration_missing' | 'configuration_malformed',
  detail?: string
): DatabaseFailure {
  return new DatabaseFailure(
    kind,
    detail ||
      (kind === 'configuration_missing'
        ? 'PostgreSQL configuration is missing.'
        : 'PostgreSQL configuration is malformed.')
  );
}

export function isSupabaseHostname(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized.endsWith('.supabase.co') ||
    normalized.endsWith('.supabase.com') ||
    normalized.endsWith('.pooler.supabase.com')
  );
}

export function isSupabasePoolerHostname(host: string): boolean {
  return host.trim().toLowerCase().endsWith('.pooler.supabase.com');
}

export function isSupabaseDirectHostname(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized.startsWith('db.') && normalized.endsWith('.supabase.co');
}

export function isCloudSqlSocketPath(host: string): boolean {
  return host.trim().startsWith('/cloudsql/');
}

export function parseCloudSqlInstanceConnectionName(value: string): string | null {
  const trimmed = value.trim();
  const candidate = trimmed.startsWith('/cloudsql/')
    ? trimmed.slice('/cloudsql/'.length)
    : trimmed;
  if (!candidate || candidate.includes('/') || candidate.includes('..')) {
    return null;
  }
  return CLOUD_SQL_INSTANCE_CONNECTION_NAME_RE.test(candidate) ? candidate : null;
}

export function isSupabaseManagementCredential(value: string, env: NodeJS.ProcessEnv): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^sbp_[A-Za-z0-9_-]{16,}$/.test(trimmed) || /^sb_secret_[A-Za-z0-9_-]{16,}$/.test(trimmed)) {
    return true;
  }
  const managementToken = env.SUPABASE_ACCESS_TOKEN?.trim();
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (managementToken && trimmed === managementToken) return true;
  if (serviceRoleKey && trimmed === serviceRoleKey) return true;
  return false;
}

export function parseBoundedIntEnv(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw configError('configuration_malformed');
  }
  return parsed;
}

export function resolveOptionalCaCert(env: NodeJS.ProcessEnv): string | undefined {
  const inlinePem = env.DATABASE_SSL_CA_CERT?.trim();
  if (inlinePem) {
    const normalized = inlinePem.replace(/\\n/g, '\n');
    if (!normalized.includes('BEGIN CERTIFICATE')) {
      throw configError('configuration_malformed', 'PostgreSQL TLS CA certificate is malformed.');
    }
    return normalized;
  }
  const certPath = env.PGSSLROOTCERT?.trim();
  if (certPath) {
    if (!existsSync(certPath)) {
      throw configError('configuration_malformed', 'PostgreSQL TLS root certificate file does not exist.');
    }
    const content = readFileSync(certPath, 'utf8');
    if (!content.includes('BEGIN CERTIFICATE')) {
      throw configError('configuration_malformed', 'PostgreSQL TLS root certificate file is malformed.');
    }
    return content;
  }
  return undefined;
}

export function classifyDatabaseError(error: unknown): DatabaseFailureKind {
  const candidate = error as { code?: string; message?: string };
  if (candidate?.code === '28P01' || candidate?.code === '28000') {
    return 'authentication';
  }
  if (
    candidate?.code === 'ETIMEDOUT' ||
    candidate?.code === 'CONNECTION_TIMEOUT' ||
    /timeout/i.test(candidate?.message || '')
  ) {
    return 'timeout';
  }
  if (
    candidate?.code?.startsWith('08') ||
    ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND'].includes(candidate?.code || '')
  ) {
    return 'unavailable';
  }
  return 'query';
}

export async function inTransaction<T>(
  pool: DatabasePool,
  operation: (client: DatabaseClient) => Promise<T>
): Promise<T> {
  const client: PoolClient | DatabaseClient = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const result = await operation(client);
    await client.query('COMMIT');
    transactionOpen = false;
    return result;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch {
        throw new DatabaseFailure('query', 'PostgreSQL transaction rollback failed.');
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

export function validateConnectionBudget(
  input: DatabaseConnectionBudgetInput
): DatabaseConnectionBudgetResult {
  const reserved = input.reservedConnections ?? 10;
  if (
    !Number.isInteger(input.maxInstances) ||
    input.maxInstances < 1 ||
    !Number.isInteger(input.poolMaxPerInstance) ||
    input.poolMaxPerInstance < 1 ||
    !Number.isInteger(input.databaseMaxConnections) ||
    input.databaseMaxConnections < 1 ||
    !Number.isInteger(reserved) ||
    reserved < 0
  ) {
    return {
      valid: false,
      requiredConnections: 0,
      availableConnections: 0,
      headroomConnections: 0,
      reason: 'Connection budget parameters must be valid positive integers.'
    };
  }
  const availableConnections = Math.max(0, input.databaseMaxConnections - reserved);
  const requiredConnections = input.maxInstances * input.poolMaxPerInstance;
  const headroomConnections = availableConnections - requiredConnections;
  if (headroomConnections < 0) {
    return {
      valid: false,
      requiredConnections,
      availableConnections,
      headroomConnections,
      reason: `Required connections (${requiredConnections}) exceed available database connection budget (${availableConnections} after reserving ${reserved}).`
    };
  }
  return {
    valid: true,
    requiredConnections,
    availableConnections,
    headroomConnections
  };
}

/**
 * Deterministic deployment-architecture database provider selection.
 *
 * Enforces the governing Curriculum Server provider policy:
 * - Shared platform & shared school tenants MUST use Supabase PostgreSQL (`supabase_postgres`).
 * - Standalone schools & dedicated school databases use the architecture-selected provider.
 * - Customer-owned GCP projects default to Google Cloud SQL (`cloud_sql_postgres`) where approved.
 * - Local development defaults to `standard_postgres`.
 * - Rejects conflicting or policy-violating provider assignments fail-closed.
 */
export function selectDatabaseProviderForDeployment(
  input: DatabaseProviderSelectionInput
): DatabaseProviderSelectionResult {
  const { deploymentType, configuredProvider, requestedIsolationModel, customerProjectId, nodeEnv } = input;
  if (!DATABASE_DEPLOYMENT_TYPES.has(deploymentType)) {
    throw configError('configuration_malformed', `Unsupported database deployment type '${String(deploymentType)}'.`);
  }
  if (configuredProvider && !DATABASE_PROVIDERS.has(configuredProvider)) {
    throw configError('configuration_malformed', `Unsupported database provider '${String(configuredProvider)}'.`);
  }

  const isProd = nodeEnv === 'production';

  switch (deploymentType) {
    case 'shared_platform':
    case 'shared_school_tenant': {
      if (configuredProvider === 'cloud_sql_postgres') {
        throw configError(
          'configuration_malformed',
          `Deployment type '${deploymentType}' must use Supabase PostgreSQL and cannot be assigned to Google Cloud SQL.`
        );
      }
      if (configuredProvider === 'standard_postgres' && isProd) {
        throw configError(
          'configuration_malformed',
          `Production deployment type '${deploymentType}' requires Supabase PostgreSQL ('supabase_postgres').`
        );
      }
      if (
        requestedIsolationModel &&
        requestedIsolationModel !== 'shared_schema_isolated'
      ) {
        throw configError(
          'configuration_malformed',
          `Deployment type '${deploymentType}' requires 'shared_schema_isolated' isolation and must not allocate a separate database.`
        );
      }
      return {
        provider: configuredProvider ?? 'supabase_postgres',
        isolationModel: 'shared_schema_isolated',
        defaultPoolMode: 'supavisor_transaction',
        deploymentType,
        ownership: 'platform_managed_supabase'
      };
    }

    case 'customer_owned_gcp_project': {
      if (!customerProjectId || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(customerProjectId.trim())) {
        throw configError(
          'configuration_malformed',
          'Customer-owned GCP project deployments require a valid approved customerProjectId.'
        );
      }
      if (configuredProvider === 'supabase_postgres') {
        throw configError(
          'configuration_malformed',
          'Customer-owned GCP project deployments target Google Cloud SQL (cloud_sql_postgres) and cannot select Supabase.'
        );
      }
      if (configuredProvider === 'standard_postgres' && isProd) {
        throw configError(
          'configuration_malformed',
          'Production customer-owned GCP project deployments require Google Cloud SQL (cloud_sql_postgres).'
        );
      }
      return {
        provider: configuredProvider ?? 'cloud_sql_postgres',
        isolationModel: 'standalone_cloud_sql',
        defaultPoolMode: 'direct',
        deploymentType,
        ownership: 'customer_owned_cloud_sql'
      };
    }

    case 'standalone_school':
    case 'dedicated_school_database': {
      const provider: DatabaseProvider = configuredProvider ?? (
        requestedIsolationModel === 'standalone_cloud_sql'
          ? 'cloud_sql_postgres'
          : 'supabase_postgres'
      );
      if (provider === 'cloud_sql_postgres') {
        if (
          requestedIsolationModel === 'shared_schema_isolated' ||
          requestedIsolationModel === 'separate_supabase_project'
        ) {
          throw configError(
            'configuration_malformed',
            `Isolation model '${requestedIsolationModel}' conflicts with provider 'cloud_sql_postgres'.`
          );
        }
        return {
          provider: 'cloud_sql_postgres',
          isolationModel: 'standalone_cloud_sql',
          defaultPoolMode: 'direct',
          deploymentType,
          ownership: customerProjectId ? 'customer_owned_cloud_sql' : 'platform_managed_cloud_sql'
        };
      }
      if (provider === 'supabase_postgres') {
        if (requestedIsolationModel === 'standalone_cloud_sql') {
          throw configError(
            'configuration_malformed',
            "Isolation model 'standalone_cloud_sql' conflicts with provider 'supabase_postgres'."
          );
        }
        const isolationModel: DatabaseIsolationModel =
          requestedIsolationModel === 'separate_supabase_project'
            ? 'separate_supabase_project'
            : 'separate_database';
        return {
          provider: 'supabase_postgres',
          isolationModel,
          defaultPoolMode: 'supavisor_transaction',
          deploymentType,
          ownership: 'platform_managed_supabase'
        };
      }
      if (isProd) {
        throw configError(
          'configuration_malformed',
          `Production '${deploymentType}' requires an approved provider ('supabase_postgres' or 'cloud_sql_postgres').`
        );
      }
      return {
        provider: 'standard_postgres',
        isolationModel: requestedIsolationModel ?? 'standard_external',
        defaultPoolMode: 'direct',
        deploymentType,
        ownership: 'local_or_external'
      };
    }

    case 'local_development': {
      const provider = configuredProvider ?? 'standard_postgres';
      return {
        provider,
        isolationModel: provider === 'cloud_sql_postgres'
          ? 'standalone_cloud_sql'
          : provider === 'supabase_postgres'
            ? 'shared_schema_isolated'
            : 'standard_external',
        defaultPoolMode: provider === 'supabase_postgres' ? 'supavisor_transaction' : 'direct',
        deploymentType,
        ownership: 'local_or_external'
      };
    }
  }
}

export interface ParsedPostgresConnectionInput {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly sslMode: 'disable' | 'require' | 'verify-ca' | 'verify-full';
  readonly rawProvider?: DatabaseProvider;
  readonly rawPoolMode?: DatabasePoolMode;
  readonly rawDeploymentType?: DatabaseDeploymentType;
  readonly parsedUrl?: URL;
  readonly isUnixSocket: boolean;
  readonly isCloudSqlSocket: boolean;
  readonly cloudSqlInstanceConnectionName?: string;
  readonly isSupabaseHost: boolean;
  readonly isSupabasePoolerHost: boolean;
  readonly isSupabaseDirectHost: boolean;
  readonly env: NodeJS.ProcessEnv;
}

export function parseBasePostgresEnvironment(
  env: NodeJS.ProcessEnv = process.env
): ParsedPostgresConnectionInput {
  const databaseUrl = env.DATABASE_URL?.trim();
  const explicitNames = ['PGHOST', 'PGDATABASE', 'PGUSER', 'PGPASSWORD'];
  const explicitValues = explicitNames.map(name => env[name]?.trim());
  const hasExplicit = explicitValues.some(Boolean);
  const cloudSqlConnectionNameEnv = env.CLOUD_SQL_CONNECTION_NAME?.trim();

  let sslMode = env.PGSSLMODE?.trim().toLowerCase();
  if (sslMode && !SSL_MODES.has(sslMode)) {
    throw configError('configuration_malformed');
  }
  if (databaseUrl && hasExplicit) {
    throw configError('configuration_malformed');
  }

  const rawProvider = env.DATABASE_PROVIDER?.trim().toLowerCase() as DatabaseProvider | undefined;
  if (rawProvider && !DATABASE_PROVIDERS.has(rawProvider)) {
    throw configError('configuration_malformed', 'Unsupported DATABASE_PROVIDER value.');
  }

  const rawPoolMode = env.DATABASE_POOL_MODE?.trim().toLowerCase() as DatabasePoolMode | undefined;
  if (rawPoolMode && !DATABASE_POOL_MODES.has(rawPoolMode)) {
    throw configError('configuration_malformed', 'Unsupported DATABASE_POOL_MODE value.');
  }

  const rawDeploymentType = env.DATABASE_DEPLOYMENT_TYPE?.trim().toLowerCase() as
    | DatabaseDeploymentType
    | undefined;
  if (rawDeploymentType && !DATABASE_DEPLOYMENT_TYPES.has(rawDeploymentType)) {
    throw configError('configuration_malformed', 'Unsupported DATABASE_DEPLOYMENT_TYPE value.');
  }

  let host: string;
  let port: number;
  let database: string;
  let user: string;
  let password: string;
  let parsedUrl: URL | undefined;

  if (databaseUrl) {
    if (isSupabaseManagementCredential(databaseUrl, env)) {
      throw configError(
        'configuration_malformed',
        'Supabase management or service-role API credentials cannot be used as DATABASE_URL.'
      );
    }
    let url: URL;
    let usedEmptyHostUnixSocketUrl = false;
    try {
      const emptyHostSocketMatch = databaseUrl.match(/^(postgres(?:ql)?:\/\/[^/@]+)@(\/[^?]*\?.*)$/i);
      if (emptyHostSocketMatch) {
        usedEmptyHostUnixSocketUrl = true;
        url = new URL(`${emptyHostSocketMatch[1]}@unix-socket.invalid${emptyHostSocketMatch[2]}`);
      } else {
        url = new URL(databaseUrl);
      }
    } catch {
      throw configError('configuration_malformed');
    }
    const urlHostParam = url.searchParams.get('host')?.trim();
    const urlHostname = usedEmptyHostUnixSocketUrl ? '' : url.hostname;
    const effectiveHost = urlHostname || urlHostParam || '';
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !effectiveHost ||
      !url.username ||
      !url.password ||
      !url.pathname ||
      url.pathname === '/'
    ) {
      throw configError('configuration_malformed');
    }
    if (urlHostname && urlHostParam && urlHostParam !== urlHostname) {
      throw configError(
        'configuration_malformed',
        'DATABASE_URL contains conflicting hostname and host query parameter.'
      );
    }
    const urlSslMode = url.searchParams.get('sslmode')?.toLowerCase();
    if (urlSslMode && (!SSL_MODES.has(urlSslMode) || (sslMode && urlSslMode !== sslMode))) {
      throw configError('configuration_malformed');
    }
    sslMode = sslMode || urlSslMode || 'verify-full';
    host = effectiveHost;
    port = url.port ? Number(url.port) : 5432;
    parsedUrl = url;
    try {
      database = decodeURIComponent(url.pathname.slice(1));
      user = decodeURIComponent(url.username);
      password = decodeURIComponent(url.password);
    } catch {
      throw configError('configuration_malformed');
    }
  } else {
    const canDeriveCloudSqlHost =
      rawProvider === 'cloud_sql_postgres' &&
      Boolean(cloudSqlConnectionNameEnv) &&
      !env.PGHOST?.trim() &&
      Boolean(env.PGDATABASE?.trim()) &&
      Boolean(env.PGUSER?.trim()) &&
      Boolean(env.PGPASSWORD?.trim());

    if (!hasExplicit && !canDeriveCloudSqlHost) {
      throw configError('configuration_missing');
    }
    if (canDeriveCloudSqlHost) {
      const validatedInstance = parseCloudSqlInstanceConnectionName(cloudSqlConnectionNameEnv!);
      if (!validatedInstance) {
        throw configError(
          'configuration_malformed',
          'CLOUD_SQL_CONNECTION_NAME must follow <project>:<region>:<instance> format.'
        );
      }
      host = `/cloudsql/${validatedInstance}`;
      database = env.PGDATABASE!.trim();
      user = env.PGUSER!.trim();
      password = env.PGPASSWORD!;
      port = env.PGPORT?.trim() ? Number(env.PGPORT) : 5432;
      sslMode = sslMode || 'verify-full';
    } else {
      if (explicitValues.some(value => !value)) {
        throw configError('configuration_malformed');
      }
      host = env.PGHOST!.trim();
      database = env.PGDATABASE!.trim();
      user = env.PGUSER!.trim();
      password = env.PGPASSWORD!;
      port = env.PGPORT?.trim() ? Number(env.PGPORT) : 5432;
      sslMode = sslMode || 'verify-full';
    }
  }

  const hasAsciiControlChar = (value: string): boolean => {
    for (let i = 0; i < value.length; i += 1) {
      if (value.charCodeAt(i) <= 0x1f) return true;
    }
    return false;
  };

  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !host ||
    !database ||
    !user ||
    !password ||
    hasAsciiControlChar(host + database + user)
  ) {
    throw configError('configuration_malformed');
  }

  if (isSupabaseManagementCredential(password, env)) {
    throw configError(
      'configuration_malformed',
      'Supabase management or service-role API tokens must not be used as PostgreSQL runtime passwords.'
    );
  }

  const isUnixSocket = host.startsWith('/');
  const isCloudSqlSocket = isCloudSqlSocketPath(host);
  let cloudSqlInstanceConnectionName: string | undefined;

  if (isCloudSqlSocket) {
    const parsedSocketInstance = parseCloudSqlInstanceConnectionName(host);
    if (!parsedSocketInstance) {
      throw configError(
        'configuration_malformed',
        'Cloud SQL Unix socket path must follow /cloudsql/<project>:<region>:<instance>.'
      );
    }
    cloudSqlInstanceConnectionName = parsedSocketInstance;
  }

  if (cloudSqlConnectionNameEnv) {
    const parsedEnvInstance = parseCloudSqlInstanceConnectionName(cloudSqlConnectionNameEnv);
    if (!parsedEnvInstance) {
      throw configError(
        'configuration_malformed',
        'CLOUD_SQL_CONNECTION_NAME must follow <project>:<region>:<instance> format.'
      );
    }
    if (cloudSqlInstanceConnectionName && cloudSqlInstanceConnectionName !== parsedEnvInstance) {
      throw configError(
        'configuration_malformed',
        'CLOUD_SQL_CONNECTION_NAME conflicts with the configured /cloudsql/ Unix socket path.'
      );
    }
    cloudSqlInstanceConnectionName = parsedEnvInstance;
  }

  const supabaseHost = !isUnixSocket && isSupabaseHostname(host);
  const supabasePoolerHost = !isUnixSocket && isSupabasePoolerHostname(host);
  const supabaseDirectHost = !isUnixSocket && isSupabaseDirectHostname(host);

  return {
    host,
    port,
    database,
    user,
    password,
    sslMode: sslMode as ParsedPostgresConnectionInput['sslMode'],
    rawProvider,
    rawPoolMode,
    rawDeploymentType,
    parsedUrl,
    isUnixSocket,
    isCloudSqlSocket,
    cloudSqlInstanceConnectionName,
    isSupabaseHost: supabaseHost,
    isSupabasePoolerHost: supabasePoolerHost,
    isSupabaseDirectHost: supabaseDirectHost,
    env
  };
}

export function buildSharedPoolConfig(
  parsed: ParsedPostgresConnectionInput,
  options: {
    ssl: PostgreSqlConfig['ssl'];
    poolMax: number;
    connectionTimeoutMillis: number;
    idleTimeoutMillis: number;
    statementTimeoutMillis: number;
  }
): PostgreSqlConfig {
  return {
    host: parsed.host,
    port: parsed.port,
    database: parsed.database,
    user: parsed.user,
    password: parsed.password,
    ssl: options.ssl,
    max: options.poolMax,
    connectionTimeoutMillis: options.connectionTimeoutMillis,
    idleTimeoutMillis: options.idleTimeoutMillis,
    query_timeout: options.statementTimeoutMillis,
    statement_timeout: options.statementTimeoutMillis,
    keepAlive: true,
    application_name: parsed.env.K_SERVICE?.trim() || 'curriculum-server'
  };
}

function poolPercentile(values: readonly number[], pct: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export abstract class SharedPostgresAdapterBase implements DatabaseProviderAdapter {
  public abstract readonly provider: DatabaseProvider;
  public readonly profile: DatabaseProviderProfile;
  public readonly config: PostgreSqlConfig;

  private readonly pool: DatabasePool;
  private readonly waitSamplesMs: number[] = [];
  private connectionTimeouts = 0;
  private connectionFailures = 0;

  protected constructor(
    config: PostgreSqlConfig,
    profile: DatabaseProviderProfile,
    PoolType: PoolConstructor = Pool
  ) {
    this.config = config;
    this.profile = profile;
    const rawPool = new PoolType(config);
    type PoolConnectCallback = (
      err: Error | undefined,
      client: PoolClient | undefined,
      done: PoolClient['release']
    ) => void;

    type PoolConnect = {
      (): Promise<PoolClient>;
      (callback: PoolConnectCallback): void;
    };

    const originalConnect = rawPool.connect.bind(rawPool) as PoolConnect;

    // Preserve both pg-pool connect overloads while measuring acquisition.
    const instrumentedConnect = ((callback?: PoolConnectCallback) => {
      const start = Date.now();

      const recordFailure = (err: unknown): void => {
        const kind = classifyDatabaseError(err);
        if (kind === 'timeout') this.connectionTimeouts += 1;
        else this.connectionFailures += 1;
      };

      if (callback) {
        return originalConnect((err, client, done) => {
          this.recordAcquisitionWait(Date.now() - start);
          if (err) recordFailure(err);
          callback(err, client, done);
        });
      }

      return originalConnect().then(
        client => {
          this.recordAcquisitionWait(Date.now() - start);
          return client;
        },
        err => {
          this.recordAcquisitionWait(Date.now() - start);
          recordFailure(err);
          throw err;
        }
      );
    }) as typeof rawPool.connect;

    rawPool.connect = instrumentedConnect;

    rawPool.on('error', error => {
      const kind = classifyDatabaseError(error);
      if (kind === 'timeout') this.connectionTimeouts += 1;
      else this.connectionFailures += 1;
      console.error(`PostgreSQL pool error (${kind}).`);
    });
    this.pool = rawPool;
  }

  private recordAcquisitionWait(ms: number): void {
    this.waitSamplesMs.push(Math.max(0, ms));
    if (this.waitSamplesMs.length > 500) {
      this.waitSamplesMs.shift();
    }
  }

  getPool(): DatabasePool {
    return this.pool;
  }

  getPoolMetrics(): PostgresPoolLiveMetrics {
    const raw = this.pool as DatabasePool & {
      totalCount?: number;
      idleCount?: number;
      waitingCount?: number;
    };
    const totalCount = typeof raw.totalCount === 'number' ? raw.totalCount : 0;
    const idleCount = typeof raw.idleCount === 'number' ? raw.idleCount : 0;
    const waitingCount = typeof raw.waitingCount === 'number' ? raw.waitingCount : 0;
    const activeCount = Math.max(0, totalCount - idleCount);
    const maxWait = this.waitSamplesMs.length > 0 ? Math.max(...this.waitSamplesMs) : 0;

    return {
      configuredPoolMax: this.profile.poolMax,
      totalCount,
      idleCount,
      activeCount,
      waitingCount,
      acquisitionWaitMs: {
        p50: poolPercentile(this.waitSamplesMs, 50),
        p95: poolPercentile(this.waitSamplesMs, 95),
        max: Number(maxWait.toFixed(2))
      },
      connectionTimeouts: this.connectionTimeouts,
      connectionFailures: this.connectionFailures,
      sampleCount: this.waitSamplesMs.length
    };
  }

  classifyError(error: unknown): DatabaseFailureKind {
    return classifyDatabaseError(error);
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> {
    try {
      return await this.pool.query<R>(text, values);
    } catch (error) {
      if (error instanceof DatabaseFailure) throw error;
      const kind = this.classifyError(error);
      if (kind === 'timeout') this.connectionTimeouts += 1;
      else if (kind === 'unavailable' || kind === 'authentication') this.connectionFailures += 1;
      throw new DatabaseFailure(
        kind,
        kind === 'authentication'
          ? 'PostgreSQL authentication failed.'
          : kind === 'timeout'
            ? 'PostgreSQL connection or query timed out.'
            : kind === 'unavailable'
              ? 'PostgreSQL is unavailable.'
              : 'PostgreSQL query failed.'
      );
    }
  }

  async inTransaction<T>(operation: (client: DatabaseClient) => Promise<T>): Promise<T> {
    return inTransaction(this.pool, operation);
  }

  async withTenantContext<T>(
    principal: VerifiedTenantPrincipal,
    operation: (client: DatabaseClient) => Promise<T>
  ): Promise<T> {
    const { withTenantTransaction } = await import('../tenantContext');
    return withTenantTransaction(this.pool, principal, operation);
  }

  async withControlPlaneContext<T>(
    principal: VerifiedTenantPrincipal,
    operation: (client: DatabaseClient) => Promise<T>
  ): Promise<T> {
    const { withControlPlaneTransaction } = await import('../tenantContext');
    return withControlPlaneTransaction(this.pool, principal, operation);
  }

  async healthCheck(): Promise<DatabaseHealth> {
    try {
      await this.pool.query('SELECT 1');
      return {
        configured: true,
        connectionVerified: true,
        provider: this.provider,
        poolMode: this.profile.poolMode
      };
    } catch (error) {
      return {
        configured: true,
        connectionVerified: false,
        provider: this.provider,
        poolMode: this.profile.poolMode,
        error: this.classifyError(error)
      };
    }
  }

  async verifyReadiness(options?: { scmeHydrated?: boolean }): Promise<PlatformReadiness> {
    const { inspectPlatformReadiness } = await import('../readiness');
    return inspectPlatformReadiness(this.pool, true, undefined, {
      providerProfile: this.profile,
      scmeHydrated: options?.scmeHydrated
    });
  }

  async validateRuntimeIdentity(pool: DatabasePool = this.pool): Promise<RuntimeIdentityCheckResult> {
    const result = await pool.query<{
      role_name: string;
      superuser: boolean;
      bypass_rls: boolean;
    }>(
      `SELECT current_user AS role_name, rolsuper AS superuser, rolbypassrls AS bypass_rls
       FROM pg_roles WHERE rolname = current_user`
    );
    const row = result.rows[0];
    if (!row) {
      return {
        valid: false,
        roleName: null,
        isSuperuser: false,
        hasBypassRls: false,
        isPrivilegedDefaultRole: false,
        reasons: ['Unable to resolve active PostgreSQL runtime role from pg_roles.']
      };
    }
    const normalizedRole = row.role_name.trim().toLowerCase();
    const isPrivilegedDefaultRole = PRIVILEGED_DEFAULT_ROLES.has(normalizedRole);
    const reasons: string[] = [];
    if (row.superuser) {
      reasons.push(`Runtime role '${row.role_name}' must not hold SUPERUSER privilege.`);
    }
    if (row.bypass_rls) {
      reasons.push(`Runtime role '${row.role_name}' must not hold BYPASSRLS privilege.`);
    }
    if (isPrivilegedDefaultRole) {
      reasons.push(`Runtime role '${row.role_name}' is a privileged default/owner role and must not be used for application runtime.`);
    }
    return {
      valid: reasons.length === 0,
      roleName: row.role_name,
      isSuperuser: Boolean(row.superuser),
      hasBypassRls: Boolean(row.bypass_rls),
      isPrivilegedDefaultRole,
      reasons
    };
  }

  abstract validateMigrationEnvironment(env: NodeJS.ProcessEnv): MigrationValidationResult;

  async close(): Promise<void> {
    await this.pool.end();
  }
}
