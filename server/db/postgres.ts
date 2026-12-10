import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import { Pool } from 'pg';
import type { PoolConfig, PoolClient, QueryResult, QueryResultRow } from 'pg';

export type DatabaseProvider =
  | 'supabase_postgres'
  | 'standard_postgres'
  | 'cloud_sql_postgres';

export type DatabasePoolMode =
  | 'direct'
  | 'supavisor_session'
  | 'supavisor_transaction';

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
  connect(): Promise<DatabaseClient>;
  end(): Promise<void>;
  on(event: 'error', listener: (error: Error) => void): this;
}

export interface DatabaseClient {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>>;
  release(): void;
}

export type PoolConstructor = new (config: PostgreSqlConfig) => DatabasePool;

export interface DatabaseHealth {
  configured: boolean;
  connectionVerified: boolean;
  error?: DatabaseFailureKind;
}

const SSL_MODES = new Set(['disable', 'require', 'verify-ca', 'verify-full']);
const DATABASE_PROVIDERS = new Set<DatabaseProvider>([
  'supabase_postgres',
  'standard_postgres',
  'cloud_sql_postgres'
]);
const DATABASE_POOL_MODES = new Set<DatabasePoolMode>([
  'direct',
  'supavisor_session',
  'supavisor_transaction'
]);

export function isSupabaseHostname(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized.endsWith('.supabase.co') ||
    normalized.endsWith('.supabase.com') ||
    normalized.endsWith('.pooler.supabase.com')
  );
}

function isSupabasePoolerHostname(host: string): boolean {
  return host.trim().toLowerCase().endsWith('.pooler.supabase.com');
}

function configError(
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

function parseBoundedIntEnv(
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

function resolveOptionalCaCert(env: NodeJS.ProcessEnv): string | undefined {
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

interface ResolvedPostgresConnection {
  config: PostgreSqlConfig;
  profile: DatabaseProviderProfile;
  rawUrl?: URL;
}

function resolvePostgresConnection(
  env: NodeJS.ProcessEnv = process.env
): ResolvedPostgresConnection {
  const databaseUrl = env.DATABASE_URL?.trim();
  const explicitNames = ['PGHOST', 'PGDATABASE', 'PGUSER', 'PGPASSWORD'];
  const explicitValues = explicitNames.map(name => env[name]?.trim());
  const hasExplicit = explicitValues.some(Boolean);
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

  let host: string;
  let port: number;
  let database: string;
  let user: string;
  let password: string;
  let parsedUrl: URL | undefined;

  if (databaseUrl) {
    let url: URL;
    try {
      url = new URL(databaseUrl);
    } catch {
      throw configError('configuration_malformed');
    }
    if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
        !url.hostname || !url.username || !url.password ||
        !url.pathname || url.pathname === '/') {
      throw configError('configuration_malformed');
    }
    const urlSslMode = url.searchParams.get('sslmode')?.toLowerCase();
    if (urlSslMode && (!SSL_MODES.has(urlSslMode) || (sslMode && urlSslMode !== sslMode))) {
      throw configError('configuration_malformed');
    }
    sslMode = sslMode || urlSslMode || 'verify-full';
    host = url.hostname;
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
    if (!hasExplicit) {
      throw configError('configuration_missing');
    }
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

  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      !host || !database || !user || !password ||
      /[\u0000-\u001f]/.test(host + database + user)) {
    throw configError('configuration_malformed');
  }

  const isUnixSocket = host.startsWith('/');
  const isCloudSqlSocket = host.startsWith('/cloudsql/');
  const supabaseHost = !isUnixSocket && isSupabaseHostname(host);
  const provider: DatabaseProvider = rawProvider
    ? rawProvider
    : isCloudSqlSocket
      ? 'cloud_sql_postgres'
      : supabaseHost || env.NODE_ENV === 'production'
        ? 'supabase_postgres'
        : 'standard_postgres';

  if (provider === 'supabase_postgres' && isCloudSqlSocket) {
    throw configError(
      'configuration_malformed',
      'Supabase PostgreSQL provider cannot use a Cloud SQL Unix socket path.'
    );
  }

  if (sslMode === 'disable' && env.NODE_ENV === 'production' && !isUnixSocket) {
    throw configError('configuration_malformed');
  }

  const urlPoolModeParam = parsedUrl?.searchParams.get('pool_mode')?.toLowerCase();
  const urlPgBouncerParam = parsedUrl?.searchParams.get('pgbouncer')?.toLowerCase();
  const inferredPoolMode: DatabasePoolMode =
    rawPoolMode ||
    (urlPoolModeParam === 'transaction' || urlPgBouncerParam === 'true' || port === 6543
      ? 'supavisor_transaction'
      : isSupabasePoolerHostname(host)
        ? 'supavisor_session'
        : 'direct');

  if (inferredPoolMode === 'direct' && port === 6543 && supabaseHost) {
    throw configError(
      'configuration_malformed',
      'Port 6543 on Supabase is Supavisor transaction pooling and cannot be declared as direct.'
    );
  }

  const caCert = sslMode === 'disable' || isUnixSocket ? undefined : resolveOptionalCaCert(env);
  const ssl = sslMode === 'disable' || isUnixSocket
    ? false
    : caCert
      ? { rejectUnauthorized: true, ca: caCert }
      : { rejectUnauthorized: true };

  const parsedPoolMax = parseBoundedIntEnv(env.PG_POOL_MAX, 10, 1, 100);
  const connectionTimeoutMillis = parseBoundedIntEnv(env.PG_CONNECTION_TIMEOUT_MS, 5_000, 1_000, 60_000);
  const idleTimeoutMillis = parseBoundedIntEnv(env.PG_IDLE_TIMEOUT_MS, 30_000, 1_000, 300_000);
  const statementTimeoutMillis = parseBoundedIntEnv(env.PG_STATEMENT_TIMEOUT_MS, 15_000, 1_000, 300_000);

  const config: PostgreSqlConfig = {
    host,
    port,
    database,
    user,
    password,
    ssl,
    max: parsedPoolMax,
    connectionTimeoutMillis,
    idleTimeoutMillis,
    query_timeout: statementTimeoutMillis,
    statement_timeout: statementTimeoutMillis,
    keepAlive: true,
    application_name: env.K_SERVICE?.trim() || 'curriculum-server'
  };

  const profile: DatabaseProviderProfile = {
    provider,
    poolMode: inferredPoolMode,
    sslMode: sslMode as DatabaseProviderProfile['sslMode'],
    hostKind: isUnixSocket ? 'unix_socket' : 'tcp',
    isSupabaseHost: supabaseHost,
    supportsAdvisoryLocks: inferredPoolMode !== 'supavisor_transaction',
    supportsPreparedStatements: inferredPoolMode !== 'supavisor_transaction',
    port,
    poolMax: parsedPoolMax,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    statementTimeoutMillis,
    usesCustomCaCert: Boolean(caCert)
  };

  return { config, profile, rawUrl: parsedUrl };
}

export function readPostgresConfig(
  env: NodeJS.ProcessEnv = process.env
): PostgreSqlConfig {
  return resolvePostgresConnection(env).config;
}

export function resolveDatabaseProviderProfile(
  env: NodeJS.ProcessEnv = process.env
): DatabaseProviderProfile {
  return resolvePostgresConnection(env).profile;
}

/**
 * Builds an isolated migration environment enforcing strict runtime-vs-migration
 * credential separation and rejecting Supavisor transaction pooling (:6543)
 * because the migration runner requires session-level pg_advisory_lock.
 */
export function buildMigrationEnvironment(
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const migrationUrl = env.MIGRATION_DATABASE_URL?.trim();
  const runtimeUrl = env.DATABASE_URL?.trim();
  const isProduction = env.NODE_ENV === 'production';

  if (isProduction && !migrationUrl) {
    throw configError(
      'configuration_missing',
      'MIGRATION_DATABASE_URL is required for migrations in production; falling back to runtime DATABASE_URL is prohibited.'
    );
  }

  if (isProduction && migrationUrl && runtimeUrl && migrationUrl === runtimeUrl) {
    throw configError(
      'configuration_malformed',
      'MIGRATION_DATABASE_URL must use separate privileged migration credentials and must not match runtime DATABASE_URL in production.'
    );
  }

  const migrationEnv: NodeJS.ProcessEnv = { ...env };
  if (migrationUrl) {
    migrationEnv.DATABASE_URL = migrationUrl;
    for (const name of ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD']) {
      delete migrationEnv[name];
    }
    if (!env.MIGRATION_PGSSLMODE) {
      delete migrationEnv.PGSSLMODE;
    } else {
      migrationEnv.PGSSLMODE = env.MIGRATION_PGSSLMODE;
    }
  }
  if (env.MIGRATION_POOL_MODE) {
    migrationEnv.DATABASE_POOL_MODE = env.MIGRATION_POOL_MODE;
  } else {
    // Migrations never inherit a runtime supavisor_transaction setting unless explicitly set for migrations.
    if (migrationEnv.DATABASE_POOL_MODE?.trim().toLowerCase() === 'supavisor_transaction') {
      delete migrationEnv.DATABASE_POOL_MODE;
    }
  }
  if (!migrationEnv.PG_STATEMENT_TIMEOUT_MS) {
    migrationEnv.PG_STATEMENT_TIMEOUT_MS = '120000';
  }
  if (!migrationEnv.PG_POOL_MAX) {
    migrationEnv.PG_POOL_MAX = '2';
  }
  return migrationEnv;
}

export function readMigrationPostgresConfig(
  env: NodeJS.ProcessEnv = process.env
): { config: PostgreSqlConfig; profile: DatabaseProviderProfile } {
  const migrationEnv = buildMigrationEnvironment(env);
  const resolved = resolvePostgresConnection(migrationEnv);
  if (!resolved.profile.supportsAdvisoryLocks || resolved.profile.poolMode === 'supavisor_transaction') {
    throw configError(
      'configuration_malformed',
      'Migrations require a direct or Supavisor session-pooled PostgreSQL connection (port 5432); Supavisor transaction pooling (port 6543) does not support session advisory locks.'
    );
  }
  return { config: resolved.config, profile: resolved.profile };
}

export function classifyDatabaseError(error: unknown): DatabaseFailureKind {
  const candidate = error as { code?: string; message?: string };
  if (candidate?.code === '28P01' || candidate?.code === '28000') {
    return 'authentication';
  }
  if (candidate?.code === 'ETIMEDOUT' || candidate?.code === 'CONNECTION_TIMEOUT' ||
      /timeout/i.test(candidate?.message || '')) {
    return 'timeout';
  }
  if (candidate?.code?.startsWith('08') || ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND'].includes(candidate?.code || '')) {
    return 'unavailable';
  }
  return 'query';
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

function poolPercentile(values: readonly number[], pct: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export class PostgresRuntime {
  private readonly pool?: DatabasePool;
  private readonly configurationFailure?: DatabaseFailure;
  private readonly providerProfile?: DatabaseProviderProfile;
  private readonly configuredMax: number;
  private readonly waitSamplesMs: number[] = [];
  private connectionTimeouts = 0;
  private connectionFailures = 0;

  constructor(
    env: NodeJS.ProcessEnv = process.env,
    PoolType: PoolConstructor = Pool
  ) {
    let maxPool = 10;
    try {
      const resolved = resolvePostgresConnection(env);
      const cfg = resolved.config;
      this.providerProfile = resolved.profile;
      maxPool = typeof cfg.max === 'number' ? cfg.max : 10;
      const rawPool = new PoolType(cfg);
      const originalConnect = rawPool.connect.bind(rawPool);
      const self = this;

      // Instrument pool.connect() transparently to measure real acquisition wait times, timeouts & failures
      rawPool.connect = (async () => {
        const start = Date.now();
        try {
          const client = await originalConnect();
          self.recordAcquisitionWait(Date.now() - start);
          return client;
        } catch (err) {
          self.recordAcquisitionWait(Date.now() - start);
          const kind = classifyDatabaseError(err);
          if (kind === 'timeout') self.connectionTimeouts += 1;
          else self.connectionFailures += 1;
          throw err;
        }
      }) as typeof rawPool.connect;

      rawPool.on('error', error => {
        const kind = classifyDatabaseError(error);
        if (kind === 'timeout') this.connectionTimeouts += 1;
        else this.connectionFailures += 1;
        console.error(`PostgreSQL pool error (${kind}).`);
      });
      this.pool = rawPool;
    } catch (error) {
      if (!(error instanceof DatabaseFailure)) throw error;
      this.configurationFailure = error;
    }
    this.configuredMax = maxPool;
  }

  getProviderProfile(): DatabaseProviderProfile | undefined {
    return this.providerProfile;
  }

  private recordAcquisitionWait(ms: number): void {
    this.waitSamplesMs.push(Math.max(0, ms));
    if (this.waitSamplesMs.length > 500) {
      this.waitSamplesMs.shift();
    }
  }

  getPoolMetrics(): PostgresPoolLiveMetrics {
    const raw = this.pool as (DatabasePool & {
      totalCount?: number;
      idleCount?: number;
      waitingCount?: number;
    }) | undefined;
    const totalCount = typeof raw?.totalCount === 'number' ? raw.totalCount : 0;
    const idleCount = typeof raw?.idleCount === 'number' ? raw.idleCount : 0;
    const waitingCount = typeof raw?.waitingCount === 'number' ? raw.waitingCount : 0;
    const activeCount = Math.max(0, totalCount - idleCount);
    const maxWait = this.waitSamplesMs.length > 0 ? Math.max(...this.waitSamplesMs) : 0;

    return {
      configuredPoolMax: this.configuredMax,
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

  get configured(): boolean {
    return Boolean(this.pool);
  }

  get configurationFailureKind(): DatabaseFailureKind | undefined {
    return this.configurationFailure?.kind;
  }

  getPool(): DatabasePool {
    if (!this.pool) {
      throw this.configurationFailure || configError('configuration_missing');
    }
    return this.pool;
  }

  async healthCheck(): Promise<DatabaseHealth> {
    if (!this.pool) {
      return {
        configured: false,
        connectionVerified: false,
        error: this.configurationFailure?.kind || 'configuration_missing'
      };
    }
    try {
      await this.pool.query('SELECT 1');
      return { configured: true, connectionVerified: true };
    } catch (error) {
      return {
        configured: true,
        connectionVerified: false,
        error: classifyDatabaseError(error)
      };
    }
  }

  async close(): Promise<void> {
    if (this.pool) await this.pool.end();
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> {
    try {
      return await this.getPool().query<R>(text, values);
    } catch (error) {
      if (error instanceof DatabaseFailure) throw error;
      const kind = classifyDatabaseError(error);
      if (kind === 'timeout') this.connectionTimeouts += 1;
      else if (kind === 'unavailable' || kind === 'authentication') this.connectionFailures += 1;
      throw new DatabaseFailure(kind, kind === 'authentication'
        ? 'PostgreSQL authentication failed.'
        : kind === 'timeout'
          ? 'PostgreSQL connection or query timed out.'
          : kind === 'unavailable'
            ? 'PostgreSQL is unavailable.'
            : 'PostgreSQL query failed.');
    }
  }
}

export const postgresRuntime = new PostgresRuntime();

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
