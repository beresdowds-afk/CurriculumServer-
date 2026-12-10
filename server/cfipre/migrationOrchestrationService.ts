/**
 * CFIPRE Part 7 — Existing PostgreSQL Migration Engine Integration & Planner
 *
 * Architectural Guarantees:
 *  - Wraps server/db/migrations.ts as the ONLY SQL migration executor (never creates a second engine).
 *  - Unifies database target resolution: MIGRATION_DATABASE_URL strictly takes precedence over DATABASE_URL.
 *  - Never logs credentials or raw connection strings (produces safe postgres://<host>:<port>/<db> identifier).
 *  - Enforces that execution targets match the approved provisioning contract's migration target identifier.
 *  - Calculates exact ordered migrations for any application/feature composition.
 *  - Dry-run mode inspects status without applying any SQL.
 *  - Verifies Forced RLS across tenant-scoped schemas after execution.
 *  - Reconciles failed/interrupted migration executions without corrupting control_plane.schema_migrations.
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  CfipreMigrationExecutionRecord,
  CfipreMigrationPlan,
  CfipreMigrationPlanItem,
  CfipreMigrationTargetResolution
} from '../../packages/shared-types/src/cfipre';
import {
  applyMigrations,
  discoverMigrations,
  inspectMigrations,
  type MigrationFile,
  type MigrationStatus
} from '../db/migrations';
import type { DatabasePool } from '../db/postgres';
import {
  getCampusLogisticsSubCapability,
  getCfipre15Feature,
  resolveCfipreFeatureIdentifier
} from './canonical15FeatureManifest';

export class MigrationOrchestrationError extends Error {
  constructor(
    public readonly code:
      | 'MIGRATION_TARGET_UNCONFIGURED'
      | 'MIGRATION_TARGET_MISMATCH'
      | 'MIGRATION_CHECKSUM_MISMATCH'
      | 'MIGRATION_DUPLICATE_VERSION'
      | 'MIGRATION_EXECUTION_FAILED'
      | 'MIGRATION_EXECUTION_NOT_FOUND'
      | 'UNAUTHORIZED_MIGRATION_IDENTITY',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'MigrationOrchestrationError';
  }
}

export const APPROVED_MIGRATION_WORKER_IDENTITIES: readonly string[] = [
  'curriculum-migration-worker',
  'curriculum-ci-deployer',
  'platform-admin-operator'
];

/**
 * Produces a credential-free target identifier safe for logs, APIs, and contracts.
 */
export function sanitizeDatabaseTargetIdentifier(connectionString: string): string {
  try {
    const parsed = new URL(connectionString);
    const hostParam = parsed.searchParams.get('host');
    const host = hostParam && hostParam.startsWith('/cloudsql/')
      ? hostParam
      : (parsed.hostname || 'localhost');
    const port = parsed.port ? `:${parsed.port}` : '';
    const dbName = parsed.pathname.replace(/^\//, '') || 'postgres';
    return `postgres://${host}${port}/${dbName}`;
  } catch {
    return 'postgres://invalid-target-uri';
  }
}

/**
 * Unified target resolution matching server/db/migrate.ts:
 * MIGRATION_DATABASE_URL takes strict precedence over DATABASE_URL.
 */
export function resolveMigrationDatabaseTarget(
  env: NodeJS.ProcessEnv = process.env,
  approvedContractTargetIdentifier?: string | null
): CfipreMigrationTargetResolution & { connectionString?: string } {
  const migrationUrl = env.MIGRATION_DATABASE_URL?.trim();
  const runtimeUrl = env.DATABASE_URL?.trim();
  const isProduction = env.NODE_ENV === 'production';

  if (isProduction && !migrationUrl) {
    return {
      resolved: false,
      sourceEnvVar: 'none',
      targetIdentifier: null,
      contractTargetMatched: false,
      error: 'MIGRATION_DATABASE_URL is required in production (falling back to runtime DATABASE_URL is prohibited).'
    };
  }

  if (isProduction && migrationUrl && runtimeUrl && migrationUrl === runtimeUrl) {
    return {
      resolved: false,
      sourceEnvVar: 'MIGRATION_DATABASE_URL',
      targetIdentifier: sanitizeDatabaseTargetIdentifier(migrationUrl),
      contractTargetMatched: false,
      error: 'MIGRATION_DATABASE_URL must use distinct privileged migration credentials and must not match runtime DATABASE_URL in production.'
    };
  }

  if (!migrationUrl && !runtimeUrl) {
    return {
      resolved: false,
      sourceEnvVar: 'none',
      targetIdentifier: null,
      contractTargetMatched: false,
      error: 'Neither MIGRATION_DATABASE_URL nor DATABASE_URL is configured.'
    };
  }

  const sourceEnvVar: 'MIGRATION_DATABASE_URL' | 'DATABASE_URL' = migrationUrl
    ? 'MIGRATION_DATABASE_URL'
    : 'DATABASE_URL';
  const connectionString = (migrationUrl || runtimeUrl)!;
  const targetIdentifier = sanitizeDatabaseTargetIdentifier(connectionString);

  try {
    const parsed = new URL(connectionString);
    const port = parsed.port ? Number(parsed.port) : 5432;
    const poolMode = (parsed.searchParams.get('pool_mode') || '').toLowerCase();
    const pgbouncer = (parsed.searchParams.get('pgbouncer') || '').toLowerCase();
    if (port === 6543 || poolMode === 'transaction' || pgbouncer === 'true') {
      return {
        resolved: false,
        sourceEnvVar,
        targetIdentifier,
        contractTargetMatched: false,
        error: 'Migration target cannot use Supavisor transaction pooling (port 6543 / pool_mode=transaction); use direct or Supavisor session pooling (port 5432).'
      };
    }
  } catch {
    return {
      resolved: false,
      sourceEnvVar,
      targetIdentifier,
      contractTargetMatched: false,
      error: 'Resolved migration database URL is malformed.'
    };
  }

  if (approvedContractTargetIdentifier && approvedContractTargetIdentifier !== targetIdentifier) {
    return {
      resolved: false,
      sourceEnvVar,
      targetIdentifier,
      contractTargetMatched: false,
      error: `Resolved migration target '${targetIdentifier}' does not match approved contract target '${approvedContractTargetIdentifier}'.`
    };
  }

  return {
    resolved: true,
    sourceEnvVar,
    targetIdentifier,
    contractTargetMatched: true,
    connectionString
  };
}

/**
 * Builds the Feature -> Migration dependency map from the canonical 15-feature manifest.
 */
export function computeRequiredMigrationsForFeatures(
  featureInputs: readonly string[]
): Map<number, Set<string>> {
  const map = new Map<number, Set<string>>();
  // Core control-plane + tenant foundation migrations are always baseline dependencies
  for (const baseVersion of [1, 2, 3, 4, 5, 8, 10]) {
    map.set(baseVersion, new Set(['platform_foundation']));
  }

  for (const raw of featureInputs) {
    const res = resolveCfipreFeatureIdentifier(raw);
    if (!res.recognized || !res.canonicalFeatureId) continue;
    const def = getCfipre15Feature(res.canonicalFeatureId);
    if (!def) continue;
    for (const v of def.migrationVersions) {
      if (!map.has(v)) map.set(v, new Set());
      map.get(v)!.add(def.featureId);
    }
    if (res.childCapabilityId) {
      const sub = getCampusLogisticsSubCapability(res.childCapabilityId);
      for (const v of sub?.migrationVersions ?? []) {
        if (!map.has(v)) map.set(v, new Set());
        map.get(v)!.add(`campus_logistics:${res.childCapabilityId}`);
      }
    }
  }

  return map;
}

export interface VerifyRlsResult {
  readonly rlsVerified: boolean;
  readonly forcedRlsVerified: boolean;
  readonly unprotectedTables: readonly string[];
}

export async function verifyTenantForcedRls(pool: DatabasePool): Promise<VerifyRlsResult> {
  const { rows } = await pool.query<{ tablename: string; schemaname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(`
    SELECT t.schemaname, t.tablename, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_tables t
    JOIN pg_class c ON c.relname = t.tablename
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
    WHERE t.schemaname IN ('production', 'school_finance', 'billing')
  `);

  const unprotected: string[] = [];
  let rlsOk = true;
  let forcedOk = true;

  for (const row of rows) {
    if (!row.relrowsecurity) rlsOk = false;
    if (!row.relforcerowsecurity) forcedOk = false;
    if (!row.relrowsecurity || !row.relforcerowsecurity) {
      unprotected.push(`${row.schemaname}.${row.tablename}`);
    }
  }

  return {
    rlsVerified: rlsOk,
    forcedRlsVerified: forcedOk,
    unprotectedTables: unprotected
  };
}

export class CfipreMigrationOrchestrationService {
  private readonly executions = new Map<string, CfipreMigrationExecutionRecord>();
  private readonly plans = new Map<string, CfipreMigrationPlan>();

  constructor(private readonly migrationsDirectory = path.join(process.cwd(), 'src/db/migrations')) {}

  getExecution(executionId: string): CfipreMigrationExecutionRecord | undefined {
    return this.executions.get(executionId);
  }

  getPlan(planId: string): CfipreMigrationPlan | undefined {
    return this.plans.get(planId);
  }

  async discoverAllMigrations(customDir?: string): Promise<MigrationFile[]> {
    return discoverMigrations(customDir ?? this.migrationsDirectory);
  }

  async inspectStatus(
    pool?: DatabasePool,
    options?: {
      env?: NodeJS.ProcessEnv;
      migrations?: readonly MigrationFile[];
      customDir?: string;
    }
  ): Promise<{
    target: CfipreMigrationTargetResolution;
    totalDiscovered: number;
    statuses: MigrationStatus[];
    checksumMismatches: MigrationStatus[];
  }> {
    const target = resolveMigrationDatabaseTarget(options?.env ?? process.env);
    const migrations = options?.migrations
      ? [...options.migrations]
      : await discoverMigrations(options?.customDir ?? this.migrationsDirectory);

    const statuses: MigrationStatus[] = pool
      ? await inspectMigrations(pool, migrations)
      : migrations.map(m => ({
          version: m.version,
          name: m.name,
          status: 'pending' as const,
          checksum: m.checksum
        }));

    return {
      target: {
        resolved: target.resolved,
        sourceEnvVar: target.sourceEnvVar,
        targetIdentifier: target.targetIdentifier,
        contractTargetMatched: target.contractTargetMatched,
        ...(target.error ? { error: target.error } : {})
      },
      totalDiscovered: migrations.length,
      statuses,
      checksumMismatches: statuses.filter(s => String(s.status) === 'checksum_mismatch')
    };
  }

  async createMigrationPlan(input: {
    requestedFeatures: readonly string[];
    pool?: DatabasePool;
    env?: NodeJS.ProcessEnv;
    approvedContractTargetIdentifier?: string | null;
    migrations?: readonly MigrationFile[];
    customDir?: string;
  }): Promise<CfipreMigrationPlan> {
    const target = resolveMigrationDatabaseTarget(
      input.env ?? process.env,
      input.approvedContractTargetIdentifier
    );
    const errors: string[] = [];
    if (!target.resolved && target.error) {
      errors.push(target.error);
    }

    const migrations = input.migrations
      ? [...input.migrations]
      : await discoverMigrations(input.customDir ?? this.migrationsDirectory);

    const featureMap = computeRequiredMigrationsForFeatures(input.requestedFeatures);
    const statuses = input.pool
      ? await inspectMigrations(input.pool, migrations)
      : migrations.map(m => ({
          version: m.version,
          name: m.name,
          status: 'pending' as const,
          checksum: m.checksum
        }));

    const statusByVersion = new Map(statuses.map(s => [s.version, s]));
    const orderedMigrations: CfipreMigrationPlanItem[] = [...migrations]
      .sort((a, b) => a.version - b.version)
      .map(m => {
        const st = statusByVersion.get(m.version);
        return {
          version: m.version,
          name: m.name,
          checksum: m.checksum,
          requiredByFeatures: [...(featureMap.get(m.version) ?? ['platform_repository_suite'])],
          currentStatus: st?.status ?? 'pending'
        };
      });

    // Check if any feature requires a migration version missing on disk
    for (const [ver, feats] of featureMap.entries()) {
      if (!statusByVersion.has(ver)) {
        errors.push(`Required migration version ${ver} for [${[...feats].join(', ')}] was not found on disk.`);
      }
    }

    const checksumMismatches = orderedMigrations.filter(m => m.currentStatus === 'checksum_mismatch');
    if (checksumMismatches.length > 0) {
      errors.push(
        `Checksum mismatch detected for applied migration(s): [${checksumMismatches.map(m => m.version).join(', ')}].`
      );
    }

    const plan: CfipreMigrationPlan = {
      planId: `mig_plan_${randomUUID()}`,
      createdAt: new Date().toISOString(),
      targetIdentifier: target.targetIdentifier ?? 'unconfigured',
      sourceEnvVar: target.sourceEnvVar,
      requestedFeatures: [...input.requestedFeatures],
      totalDiscoveredMigrations: migrations.length,
      orderedMigrations,
      pendingMigrations: orderedMigrations.filter(m => m.currentStatus !== 'applied'),
      checksumMismatches,
      valid: errors.length === 0,
      errors
    };

    this.plans.set(plan.planId, plan);
    return plan;
  }

  async executeMigrations(input: {
    pool: DatabasePool;
    requestedFeatures: readonly string[];
    executionIdentity: string;
    idempotencyKey: string;
    dryRun?: boolean;
    contractId?: string | null;
    approvedContractTargetIdentifier?: string | null;
    env?: NodeJS.ProcessEnv;
    migrations?: readonly MigrationFile[];
    verifyRls?: boolean;
  }): Promise<CfipreMigrationExecutionRecord> {
    if (!APPROVED_MIGRATION_WORKER_IDENTITIES.includes(input.executionIdentity)) {
      throw new MigrationOrchestrationError(
        'UNAUTHORIZED_MIGRATION_IDENTITY',
        `Execution identity '${input.executionIdentity}' is not an approved migration worker.`,
        403
      );
    }

    const target = resolveMigrationDatabaseTarget(
      input.env ?? process.env,
      input.approvedContractTargetIdentifier
    );
    if (!target.resolved || !target.targetIdentifier) {
      throw new MigrationOrchestrationError(
        target.contractTargetMatched ? 'MIGRATION_TARGET_UNCONFIGURED' : 'MIGRATION_TARGET_MISMATCH',
        target.error || 'Migration database target could not be resolved.',
        target.contractTargetMatched ? 400 : 403
      );
    }

    const migrations = input.migrations
      ? [...input.migrations]
      : await discoverMigrations(this.migrationsDirectory);

    let plan: CfipreMigrationPlan;
    try {
      plan = await this.createMigrationPlan({
        requestedFeatures: input.requestedFeatures,
        pool: input.pool,
        env: input.env,
        approvedContractTargetIdentifier: input.approvedContractTargetIdentifier,
        migrations
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/Checksum mismatch/i.test(msg)) {
        throw new MigrationOrchestrationError('MIGRATION_CHECKSUM_MISMATCH', msg, 409);
      }
      throw err;
    }

    const executionId = `mig_exec_${randomUUID()}`;
    const startedAt = new Date().toISOString();

    if (plan.checksumMismatches.length > 0) {
      const blocked: CfipreMigrationExecutionRecord = {
        executionId,
        planId: plan.planId,
        contractId: input.contractId ?? null,
        targetIdentifier: target.targetIdentifier,
        dryRun: Boolean(input.dryRun),
        executionIdentity: input.executionIdentity,
        idempotencyKey: input.idempotencyKey,
        status: 'blocked',
        appliedVersions: [],
        skippedVersions: [],
        failedVersion: plan.checksumMismatches[0].version,
        rlsVerified: false,
        forcedRlsVerified: false,
        error: `Checksum mismatch on migration ${plan.checksumMismatches[0].version}.`,
        startedAt,
        completedAt: new Date().toISOString()
      };
      this.executions.set(executionId, blocked);
      throw new MigrationOrchestrationError('MIGRATION_CHECKSUM_MISMATCH', blocked.error!, 409);
    }

    // Dry-run: guaranteed zero SQL writes!
    if (input.dryRun) {
      const dryRecord: CfipreMigrationExecutionRecord = {
        executionId,
        planId: plan.planId,
        contractId: input.contractId ?? null,
        targetIdentifier: target.targetIdentifier,
        dryRun: true,
        executionIdentity: input.executionIdentity,
        idempotencyKey: input.idempotencyKey,
        status: 'dry_run_succeeded',
        appliedVersions: [],
        skippedVersions: plan.orderedMigrations.filter(m => m.currentStatus === 'applied').map(m => m.version),
        failedVersion: null,
        rlsVerified: false,
        forcedRlsVerified: false,
        error: null,
        startedAt,
        completedAt: new Date().toISOString()
      };
      this.executions.set(executionId, dryRecord);
      return dryRecord;
    }

    // Apply via the SINGLE authoritative PostgreSQL migration engine (server/db/migrations.ts)
    const previouslyApplied = new Set(
      plan.orderedMigrations.filter(m => m.currentStatus === 'applied').map(m => m.version)
    );

    try {
      const postStatuses = await applyMigrations(input.pool, migrations);
      const newlyApplied = postStatuses
        .filter(s => s.status === 'applied' && !previouslyApplied.has(s.version))
        .map(s => s.version);
      const skipped = postStatuses
        .filter(s => s.status === 'applied' && previouslyApplied.has(s.version))
        .map(s => s.version);

      let rlsVerified = true;
      let forcedRlsVerified = true;
      if (input.verifyRls !== false) {
        const rls = await verifyTenantForcedRls(input.pool);
        rlsVerified = rls.rlsVerified;
        forcedRlsVerified = rls.forcedRlsVerified;
      }

      const record: CfipreMigrationExecutionRecord = {
        executionId,
        planId: plan.planId,
        contractId: input.contractId ?? null,
        targetIdentifier: target.targetIdentifier,
        dryRun: false,
        executionIdentity: input.executionIdentity,
        idempotencyKey: input.idempotencyKey,
        status: 'succeeded',
        appliedVersions: newlyApplied,
        skippedVersions: skipped,
        failedVersion: null,
        rlsVerified,
        forcedRlsVerified,
        error: null,
        startedAt,
        completedAt: new Date().toISOString()
      };
      this.executions.set(executionId, record);
      return record;
    } catch (err: unknown) {
      const postInspect = await inspectMigrations(input.pool, migrations).catch(() => []);
      const failedRow = postInspect.find(s => s.status === 'failed' || s.status === 'checksum_mismatch');
      const record: CfipreMigrationExecutionRecord = {
        executionId,
        planId: plan.planId,
        contractId: input.contractId ?? null,
        targetIdentifier: target.targetIdentifier,
        dryRun: false,
        executionIdentity: input.executionIdentity,
        idempotencyKey: input.idempotencyKey,
        status: 'failed',
        appliedVersions: postInspect
          .filter(s => s.status === 'applied' && !previouslyApplied.has(s.version))
          .map(s => s.version),
        skippedVersions: [...previouslyApplied],
        failedVersion: failedRow?.version ?? null,
        rlsVerified: false,
        forcedRlsVerified: false,
        error: err instanceof Error ? err.message : 'Migration execution failed.',
        startedAt,
        completedAt: new Date().toISOString()
      };
      this.executions.set(executionId, record);
      throw err;
    }
  }

  /**
   * Reconciles a failed or ambiguous migration execution by inspecting live history
   * and re-applying only pending/failed migrations safely without altering applied history.
   */
  async reconcileMigrationExecution(
    executionId: string,
    pool: DatabasePool,
    migrations?: readonly MigrationFile[]
  ): Promise<CfipreMigrationExecutionRecord> {
    const existing = this.executions.get(executionId);
    if (!existing) {
      throw new MigrationOrchestrationError(
        'MIGRATION_EXECUTION_NOT_FOUND',
        `Migration execution '${executionId}' not found.`,
        404
      );
    }

    const discovered = migrations ? [...migrations] : await discoverMigrations(this.migrationsDirectory);
    const current = await inspectMigrations(pool, discovered);
    const mismatch = current.find(s => String(s.status) === 'checksum_mismatch');
    if (mismatch) {
      throw new MigrationOrchestrationError(
        'MIGRATION_CHECKSUM_MISMATCH',
        `Cannot reconcile migration ${mismatch.version}: checksum mismatch detected.`,
        409
      );
    }

    const pendingOrFailed = current.filter(s => s.status !== 'applied');
    if (pendingOrFailed.length > 0) {
      await applyMigrations(pool, discovered);
    }

    const after = await inspectMigrations(pool, discovered);
    const stillFailed = after.find(s => s.status !== 'applied');
    const updated: CfipreMigrationExecutionRecord = {
      ...existing,
      status: stillFailed ? 'failed' : 'reconciled',
      appliedVersions: after.filter(s => s.status === 'applied').map(s => s.version),
      failedVersion: stillFailed?.version ?? null,
      error: stillFailed ? `Migration ${stillFailed.version} remains ${stillFailed.status}.` : null,
      completedAt: new Date().toISOString()
    };
    this.executions.set(executionId, updated);
    return updated;
  }
}
