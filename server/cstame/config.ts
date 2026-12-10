/**
 * CS-TAME Canonical Configuration Schema & Startup Validator (Priority 2 — P4).
 *
 * Establishes one authoritative naming convention across:
 *  - Distributed coordination backend & fail-closed production guards
 *  - Cloud Run scaling & Cloud SQL connection capacity budgets
 *  - BigQuery billing export (explicitly separating Billing Project, Billing Account,
 *    BigQuery Dataset Project, Dataset, Table, Location, Schedule, and Attribution Weights)
 *
 * Security & Migration Guarantees:
 *  - Never conflates a Google Cloud Billing Account ID (`XXXXXX-XXXXXX-XXXXXX`) with a GCP Project ID.
 *  - Supports temporary backwards compatibility for legacy `GCP_BILLING_BQ_*` env vars ONLY with
 *    conflict detection (fails loudly if canonical and legacy disagree) and explicit deprecation warnings.
 *  - In `NODE_ENV=production`, invalid or missing mandatory coordination/capacity config fails fast
 *    instead of silently activating process-local fallback behavior.
 */

export class CsTameConfigurationError extends Error {
  public readonly code = 'CSTAME_INVALID_CONFIGURATION' as const;

  constructor(
    message: string,
    public readonly errors: readonly string[] = []
  ) {
    super(message);
    this.name = 'CsTameConfigurationError';
  }
}

export interface CsTameBillingConfig {
  /** The billed GCP project whose costs are governed (e.g. curious-subject-477114-e4). */
  readonly billingProjectId: string | null;
  /** Google Cloud Billing Account ID (format: XXXXXX-XXXXXX-XXXXXX), NEVER a project ID. */
  readonly billingAccountId: string | null;
  /** The GCP project hosting the BigQuery billing export dataset. */
  readonly exportProjectId: string | null;
  /** The BigQuery dataset name containing the billing export table. */
  readonly exportDataset: string | null;
  /** The BigQuery billing export table name (standard or detailed usage cost export). */
  readonly exportTable: string | null;
  /** BigQuery dataset location (e.g. EU, US, europe-west1). */
  readonly exportLocation: string;
  // Cron schedule for incremental billing ingestion (e.g. "0 */6 * * *").
  readonly ingestionSchedule: string;
  /** Cost attribution weights summing to 1.0 for transparent shared-infrastructure allocation. */
  readonly attributionWeights: {
    readonly requests: number;
    readonly dbWorkload: number;
    readonly aiTokens: number;
    readonly storage: number;
  };
  readonly configured: boolean;
}

export interface CsTameCapacityConfig {
  readonly cloudSqlMaxConnections: number;
  readonly cloudSqlReservedHeadroom: number;
  readonly unifiedBackendMaxInstances: number;
  readonly pgPoolMaxPerReplica: number;
  readonly workerReservedConnections: number;
  readonly migrationReservedConnections: number;
  readonly adminReservedConnections: number;
  readonly flowMaxInstances: number;
  readonly flowContainerConcurrency: number;
  readonly serverMaxInstances: number;
  readonly serverContainerConcurrency: number;
  readonly aiMaxConcurrency: number;
  readonly maxGlobalQueueDepth: number;
}

export interface CsTameValidatedConfig {
  readonly nodeEnv: string;
  readonly isProduction: boolean;
  readonly coordinatorBackendRequested: 'redis' | 'postgresql' | 'auto';
  readonly requireDistributedCoordinator: boolean;
  readonly redisConfigured: boolean;
  readonly postgresConfigured: boolean;
  readonly billing: CsTameBillingConfig;
  readonly capacity: CsTameCapacityConfig;
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly deprecationWarnings: readonly string[];
  readonly validatedAt: string;
}

const GCP_PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const GCP_BILLING_ACCOUNT_RE = /^[A-F0-9]{6}-[A-F0-9]{6}-[A-F0-9]{6}$/;
const BQ_IDENTIFIER_RE = /^[A-Za-z0-9_]{1,128}$/;
const BQ_LOCATION_RE = /^[A-Za-z0-9_-]{2,32}$/;
const CRON_RE = /^([0-9*/,-]+\s+){4}[0-9*/,-]+$/;

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  errors: string[],
  bounds: { min: number; max: number }
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < bounds.min || parsed > bounds.max) {
    errors.push(
      `Invalid ${name}='${raw}': must be an integer between ${bounds.min} and ${bounds.max}.`
    );
    return fallback;
  }
  return parsed;
}

function resolveCanonicalOrLegacy(
  env: NodeJS.ProcessEnv,
  canonicalName: string,
  legacyName: string,
  errors: string[],
  warnings: string[]
): string | null {
  const canonicalVal = env[canonicalName]?.trim() || '';
  const legacyVal = env[legacyName]?.trim() || '';

  if (canonicalVal && legacyVal && canonicalVal !== legacyVal) {
    errors.push(
      `Conflicting billing configuration: canonical ${canonicalName} and legacy ${legacyName} are both set with different values.`
    );
    return canonicalVal;
  }
  if (!canonicalVal && legacyVal) {
    warnings.push(
      `Deprecated variable ${legacyName} is in use; migrate to canonical ${canonicalName} before legacy compatibility removal.`
    );
    return legacyVal;
  }
  if (canonicalVal && legacyVal) {
    warnings.push(
      `Legacy variable ${legacyName} is redundantly set alongside canonical ${canonicalName}; remove ${legacyName} after migration.`
    );
  }
  return canonicalVal || null;
}

/**
 * Loads and validates all CS-TAME configuration variables.
 * Never logs or returns secret values (Redis URL password, DB passwords, tokens).
 */
export function loadAndValidateCsTameConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { postgresConfigured?: boolean; throwOnError?: boolean } = {}
): CsTameValidatedConfig {
  const errors: string[] = [];
  const deprecationWarnings: string[] = [];

  const nodeEnv = (env.NODE_ENV || 'development').trim().toLowerCase();
  const isProduction = nodeEnv === 'production';

  const rawBackend = (env.CSTAME_COORDINATOR_BACKEND || '').trim().toLowerCase();
  let coordinatorBackendRequested: 'redis' | 'postgresql' | 'auto' = 'auto';
  if (rawBackend === 'redis' || rawBackend === 'postgresql') {
    coordinatorBackendRequested = rawBackend;
  } else if (rawBackend === '' || rawBackend === 'auto') {
    coordinatorBackendRequested = 'auto';
  } else {
    errors.push(
      `Invalid CSTAME_COORDINATOR_BACKEND='${rawBackend}': expected 'postgresql', 'redis', or 'auto'.`
    );
  }

  const redisUrl = (env.CSTAME_REDIS_URL || '').trim();
  const redisConfigured = Boolean(redisUrl);
  if (redisUrl) {
    try {
      const parsed = new URL(redisUrl);
      if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
        errors.push('CSTAME_REDIS_URL must use redis:// or rediss:// protocol.');
      }
      if (isProduction && parsed.protocol !== 'rediss:' && env.CSTAME_ALLOW_PLAINTEXT_REDIS !== 'true') {
        deprecationWarnings.push(
          'CSTAME_REDIS_URL uses plaintext redis:// in production; prefer rediss:// (TLS) for Memorystore.'
        );
      }
    } catch {
      errors.push('CSTAME_REDIS_URL is malformed.');
    }
  }

  const postgresConfigured =
    options.postgresConfigured ??
    Boolean(
      env.DATABASE_URL?.trim() ||
        (env.PGHOST?.trim() && env.PGDATABASE?.trim() && env.PGUSER?.trim() && env.PGPASSWORD)
    );

  const requireDistributedCoordinator =
    isProduction || env.CSTAME_REQUIRE_DISTRIBUTED_COORDINATOR === 'true';

  if (requireDistributedCoordinator) {
    if (coordinatorBackendRequested === 'redis' && !redisConfigured) {
      errors.push(
        'CSTAME_COORDINATOR_BACKEND=redis requires CSTAME_REDIS_URL to be configured.'
      );
    } else if (coordinatorBackendRequested === 'postgresql' && !postgresConfigured) {
      errors.push(
        'CSTAME_COORDINATOR_BACKEND=postgresql requires PostgreSQL (DATABASE_URL or PG* variables) to be configured.'
      );
    } else if (!redisConfigured && !postgresConfigured) {
      errors.push(
        'Production CS-TAME requires a durable distributed coordinator (PostgreSQL or Memorystore Redis). Process-local in-memory fallback is forbidden in production.'
      );
    }
  }

  // PostgreSQL / Supabase (and legacy Cloud SQL) connection budget & Cloud Run capacity configuration
  const cloudSqlMaxConnections = parsePositiveInt(
    env.CSTAME_DB_MAX_CONNECTIONS ||
      env.CSTAME_CLOUD_SQL_MAX_CONNECTIONS ||
      env.CSTAME_DB_POOL_MAX_CONNECTIONS,
    100,
    env.CSTAME_DB_MAX_CONNECTIONS ? 'CSTAME_DB_MAX_CONNECTIONS' : 'CSTAME_CLOUD_SQL_MAX_CONNECTIONS',
    errors,
    { min: 10, max: 10_000 }
  );
  if (!env.CSTAME_DB_MAX_CONNECTIONS && !env.CSTAME_CLOUD_SQL_MAX_CONNECTIONS && env.CSTAME_DB_POOL_MAX_CONNECTIONS) {
    deprecationWarnings.push(
      'CSTAME_DB_POOL_MAX_CONNECTIONS is deprecated; use CSTAME_DB_MAX_CONNECTIONS (or legacy CSTAME_CLOUD_SQL_MAX_CONNECTIONS) to distinguish database instance/pooler capacity from per-replica PG_POOL_MAX.'
    );
  }

  const cloudSqlReservedHeadroom = parsePositiveInt(
    env.CSTAME_DB_RESERVED_HEADROOM || env.CSTAME_CLOUD_SQL_RESERVED_HEADROOM,
    Math.max(10, Math.floor(cloudSqlMaxConnections * 0.2)),
    env.CSTAME_DB_RESERVED_HEADROOM ? 'CSTAME_DB_RESERVED_HEADROOM' : 'CSTAME_CLOUD_SQL_RESERVED_HEADROOM',
    errors,
    { min: 2, max: Math.max(2, cloudSqlMaxConnections - 5) }
  );
  const unifiedBackendMaxInstances = parsePositiveInt(
    env.CSTAME_UNIFIED_BACKEND_MAX_INSTANCES,
    20,
    'CSTAME_UNIFIED_BACKEND_MAX_INSTANCES',
    errors,
    { min: 1, max: 500 }
  );
  const pgPoolMaxPerReplica = parsePositiveInt(
    env.PG_POOL_MAX,
    isProduction ? 4 : 10,
    'PG_POOL_MAX',
    errors,
    { min: 1, max: 100 }
  );
  const workerReservedConnections = parsePositiveInt(
    env.CSTAME_WORKER_DB_CONNECTIONS,
    0,
    'CSTAME_WORKER_DB_CONNECTIONS',
    errors,
    { min: 0, max: 500 }
  );
  const migrationReservedConnections = parsePositiveInt(
    env.CSTAME_MIGRATION_DB_CONNECTIONS,
    2,
    'CSTAME_MIGRATION_DB_CONNECTIONS',
    errors,
    { min: 0, max: 50 }
  );
  const adminReservedConnections = parsePositiveInt(
    env.CSTAME_ADMIN_DB_CONNECTIONS,
    2,
    'CSTAME_ADMIN_DB_CONNECTIONS',
    errors,
    { min: 0, max: 50 }
  );

  const flowMaxInstances = parsePositiveInt(
    env.CSTAME_FLOW_MAX_INSTANCES,
    50,
    'CSTAME_FLOW_MAX_INSTANCES',
    errors,
    { min: 1, max: 1000 }
  );
  const flowContainerConcurrency = parsePositiveInt(
    env.CSTAME_FLOW_CONTAINER_CONCURRENCY,
    100,
    'CSTAME_FLOW_CONTAINER_CONCURRENCY',
    errors,
    { min: 1, max: 1000 }
  );
  const serverMaxInstances = parsePositiveInt(
    env.CSTAME_SERVER_MAX_INSTANCES,
    20,
    'CSTAME_SERVER_MAX_INSTANCES',
    errors,
    { min: 1, max: 1000 }
  );
  const serverContainerConcurrency = parsePositiveInt(
    env.CSTAME_SERVER_CONTAINER_CONCURRENCY,
    80,
    'CSTAME_SERVER_CONTAINER_CONCURRENCY',
    errors,
    { min: 1, max: 1000 }
  );
  const aiMaxConcurrency = parsePositiveInt(
    env.CSTAME_AI_MAX_CONCURRENCY,
    60,
    'CSTAME_AI_MAX_CONCURRENCY',
    errors,
    { min: 1, max: 5000 }
  );
  const maxGlobalQueueDepth = parsePositiveInt(
    env.CSTAME_MAX_GLOBAL_QUEUE_DEPTH,
    2000,
    'CSTAME_MAX_GLOBAL_QUEUE_DEPTH',
    errors,
    { min: 10, max: 100_000 }
  );

  // Enforce Cloud SQL capacity safety invariant in production (or when explicitly requested)
  const availableConnections = cloudSqlMaxConnections - cloudSqlReservedHeadroom;
  const totalPotentialConnections =
    unifiedBackendMaxInstances * pgPoolMaxPerReplica +
    workerReservedConnections +
    migrationReservedConnections +
    adminReservedConnections;

  if (totalPotentialConnections > availableConnections) {
    const msg = `Cloud SQL connection budget oversubscribed: potential connections (${totalPotentialConnections} = ${unifiedBackendMaxInstances} replicas * ${pgPoolMaxPerReplica} pool + ${workerReservedConnections} workers + ${migrationReservedConnections} migration + ${adminReservedConnections} admin) exceed available capacity (${availableConnections} = ${cloudSqlMaxConnections} max - ${cloudSqlReservedHeadroom} reserved headroom).`;
    if (isProduction || env.CSTAME_STRICT_CAPACITY_VALIDATION === 'true') {
      errors.push(msg);
    } else {
      deprecationWarnings.push(msg);
    }
  }

  // Canonical BigQuery Billing Export configuration (explicit separation of project vs billing account vs dataset)
  const billingProjectId =
    env.GCP_BILLING_PROJECT_ID?.trim() || env.GCP_PROJECT_ID?.trim() || null;
  const billingAccountId = env.GCP_BILLING_ACCOUNT_ID?.trim() || null;
  const exportProjectId = resolveCanonicalOrLegacy(
    env,
    'GCP_BILLING_EXPORT_PROJECT_ID',
    'GCP_BILLING_BQ_PROJECT_ID',
    errors,
    deprecationWarnings
  );
  const exportDataset = resolveCanonicalOrLegacy(
    env,
    'GCP_BILLING_EXPORT_DATASET',
    'GCP_BILLING_BQ_DATASET',
    errors,
    deprecationWarnings
  );
  const exportTable = resolveCanonicalOrLegacy(
    env,
    'GCP_BILLING_EXPORT_TABLE',
    'GCP_BILLING_BQ_TABLE',
    errors,
    deprecationWarnings
  );
  const exportLocation = (env.GCP_BILLING_EXPORT_LOCATION || 'EU').trim();
  const ingestionSchedule = (env.GCP_BILLING_INGESTION_SCHEDULE || '0 */6 * * *').trim();

  if (billingProjectId && !GCP_PROJECT_ID_RE.test(billingProjectId)) {
    errors.push(
      `Invalid GCP_BILLING_PROJECT_ID='${billingProjectId}': must be a valid GCP project ID (not a billing account ID).`
    );
  }
  if (billingAccountId) {
    if (GCP_PROJECT_ID_RE.test(billingAccountId) && !GCP_BILLING_ACCOUNT_RE.test(billingAccountId)) {
      errors.push(
        `GCP_BILLING_ACCOUNT_ID appears to contain a GCP project ID instead of a Billing Account ID (expected XXXXXX-XXXXXX-XXXXXX).`
      );
    } else if (!GCP_BILLING_ACCOUNT_RE.test(billingAccountId)) {
      errors.push(
        `Invalid GCP_BILLING_ACCOUNT_ID format (expected XXXXXX-XXXXXX-XXXXXX).`
      );
    }
  }
  if (billingAccountId && billingProjectId && billingAccountId === billingProjectId) {
    errors.push('GCP_BILLING_ACCOUNT_ID must never be conflated with GCP_BILLING_PROJECT_ID.');
  }

  const anyExportVarSet = Boolean(exportProjectId || exportDataset || exportTable);
  const allExportVarsSet = Boolean(exportProjectId && exportDataset && exportTable);
  if (anyExportVarSet && !allExportVarsSet) {
    errors.push(
      'Partial BigQuery billing export configuration: GCP_BILLING_EXPORT_PROJECT_ID, GCP_BILLING_EXPORT_DATASET, and GCP_BILLING_EXPORT_TABLE must all be set together.'
    );
  }
  if (exportProjectId && !GCP_PROJECT_ID_RE.test(exportProjectId)) {
    errors.push(
      `Invalid GCP_BILLING_EXPORT_PROJECT_ID='${exportProjectId}': must be a valid GCP project ID.`
    );
  }
  if (exportDataset && !BQ_IDENTIFIER_RE.test(exportDataset)) {
    errors.push(
      `Invalid GCP_BILLING_EXPORT_DATASET='${exportDataset}': only letters, numbers, and underscores permitted.`
    );
  }
  if (exportTable && !BQ_IDENTIFIER_RE.test(exportTable)) {
    errors.push(
      `Invalid GCP_BILLING_EXPORT_TABLE='${exportTable}': only letters, numbers, and underscores permitted.`
    );
  }
  if (!BQ_LOCATION_RE.test(exportLocation)) {
    errors.push(`Invalid GCP_BILLING_EXPORT_LOCATION='${exportLocation}'.`);
  }
  if (!CRON_RE.test(ingestionSchedule)) {
    errors.push(
      `Invalid GCP_BILLING_INGESTION_SCHEDULE='${ingestionSchedule}': expected 5-field cron expression.`
    );
  }

  let attributionWeights = {
    requests: 0.25,
    dbWorkload: 0.35,
    aiTokens: 0.25,
    storage: 0.15
  };
  if (env.CSTAME_COST_ATTRIBUTION_WEIGHTS?.trim()) {
    try {
      const parsed = JSON.parse(env.CSTAME_COST_ATTRIBUTION_WEIGHTS) as Record<string, unknown>;
      const requests = Number(parsed.requests ?? 0);
      const dbWorkload = Number(parsed.dbWorkload ?? 0);
      const aiTokens = Number(parsed.aiTokens ?? 0);
      const storage = Number(parsed.storage ?? 0);
      const sum = requests + dbWorkload + aiTokens + storage;
      if (
        [requests, dbWorkload, aiTokens, storage].some(v => !Number.isFinite(v) || v < 0) ||
        Math.abs(sum - 1) > 0.001
      ) {
        errors.push(
          'CSTAME_COST_ATTRIBUTION_WEIGHTS must contain non-negative numbers (requests, dbWorkload, aiTokens, storage) summing to 1.0.'
        );
      } else {
        attributionWeights = { requests, dbWorkload, aiTokens, storage };
      }
    } catch {
      errors.push('CSTAME_COST_ATTRIBUTION_WEIGHTS must be valid JSON.');
    }
  }

  const result: CsTameValidatedConfig = {
    nodeEnv,
    isProduction,
    coordinatorBackendRequested,
    requireDistributedCoordinator,
    redisConfigured,
    postgresConfigured,
    billing: {
      billingProjectId,
      billingAccountId,
      exportProjectId,
      exportDataset,
      exportTable,
      exportLocation,
      ingestionSchedule,
      attributionWeights,
      configured: allExportVarsSet && errors.filter(e => e.includes('BILLING')).length === 0
    },
    capacity: {
      cloudSqlMaxConnections,
      cloudSqlReservedHeadroom,
      unifiedBackendMaxInstances,
      pgPoolMaxPerReplica,
      workerReservedConnections,
      migrationReservedConnections,
      adminReservedConnections,
      flowMaxInstances,
      flowContainerConcurrency,
      serverMaxInstances,
      serverContainerConcurrency,
      aiMaxConcurrency,
      maxGlobalQueueDepth
    },
    valid: errors.length === 0,
    errors,
    deprecationWarnings,
    validatedAt: new Date().toISOString()
  };

  if (options.throwOnError && !result.valid) {
    throw new CsTameConfigurationError(
      `CS-TAME startup configuration validation failed (${errors.length} error(s)): ${errors.join(' | ')}`,
      errors
    );
  }

  return result;
}
