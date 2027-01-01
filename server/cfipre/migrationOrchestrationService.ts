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
  type InspectMigrationsOptions,
  type MigrationFile,
  type MigrationStatus,
  type MigrationStatusValue
} from '../db/migrations';
import type { DatabasePool } from '../db/postgres';
import {
  getCampusLogisticsSubCapability,
  getCfipre15Feature,
  resolveCfipreFeatureIdentifier
} from './canonical15FeatureManifest';
import {
  resolveCanonicalMigrationClosure
} from './canonicalMigrationRegistry';
import type {
  CampusLogisticsCapabilityId,
  CanonicalFeatureOrFoundationId
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';

export const VALID_MIGRATION_STATUSES: readonly MigrationStatusValue[] = [
  'pending',
  'applied',
  'failed',
  'checksum_mismatch'
] as const;

export function isValidMigrationStatus(value: unknown): value is MigrationStatusValue {
  return (
    value === 'pending' ||
    value === 'applied' ||
    value === 'failed' ||
    value === 'checksum_mismatch'
  );
}

export function isValidMigrationStatusTransition(
  previous: MigrationStatusValue,
  next: MigrationStatusValue
): boolean {
  if (next === 'checksum_mismatch') {
    return false;
  }
  switch (previous) {
    case 'applied':
      return next === 'applied';
    case 'pending':
      return next === 'pending' || next === 'applied' || next === 'failed';
    case 'failed':
      return next === 'failed' || next === 'applied';
    case 'checksum_mismatch':
      return false;
    default:
      return false;
  }
}

export class MigrationOrchestrationError extends Error {
  constructor(
    public readonly code:
      | 'MIGRATION_TARGET_UNCONFIGURED'
      | 'MIGRATION_TARGET_MISMATCH'
      | 'MIGRATION_CHECKSUM_MISMATCH'
      | 'MIGRATION_STATUS_INVALID'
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

function validateInspectedMigrationStatuses(
  migrations: readonly MigrationFile[],
  statuses: readonly MigrationStatus[],
  requireAllPresent: boolean
): MigrationStatus[] {
  const byVersion = new Map<number, MigrationStatus>();
  for (const statusRow of statuses) {
    if (!statusRow || typeof statusRow.version !== 'number' || !isValidMigrationStatus(statusRow.status)) {
      throw new MigrationOrchestrationError(
        'MIGRATION_STATUS_INVALID',
        `Unsupported migration status '${String(statusRow?.status)}' reported for migration ${String(statusRow?.version ?? 'unknown')}.`,
        409
      );
    }
    byVersion.set(statusRow.version, statusRow);
  }

  if (requireAllPresent) {
    for (const migration of migrations) {
      if (!byVersion.has(migration.version)) {
        throw new MigrationOrchestrationError(
          'MIGRATION_STATUS_INVALID',
          `Missing migration verification status for migration ${migration.version} (${migration.name}).`,
          409
        );
      }
    }
  }

  return [...statuses];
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
 * Explicit MIGRATION_DATABASE_URL is ALWAYS required; falling back to runtime DATABASE_URL is prohibited.
 */
export function resolveMigrationDatabaseTarget(
  env: NodeJS.ProcessEnv = process.env,
  approvedContractTargetIdentifier?: string | null
): CfipreMigrationTargetResolution & { connectionString?: string } {
  const migrationUrl = env.MIGRATION_DATABASE_URL?.trim();
  const runtimeUrl = env.DATABASE_URL?.trim();

  if (!migrationUrl) {
    return {
      resolved: false,
      sourceEnvVar: 'none',
      targetIdentifier: null,
      contractTargetMatched: false,
      error: runtimeUrl
        ? 'MIGRATION_DATABASE_URL must be explicitly set for migrations; falling back to runtime DATABASE_URL is prohibited.'
        : 'MIGRATION_DATABASE_URL is not configured.'
    };
  }

  if (runtimeUrl && migrationUrl === runtimeUrl) {
    return {
      resolved: false,
      sourceEnvVar: 'MIGRATION_DATABASE_URL',
      targetIdentifier: sanitizeDatabaseTargetIdentifier(migrationUrl),
      contractTargetMatched: false,
      error: 'MIGRATION_DATABASE_URL must use distinct privileged migration credentials and must not match runtime DATABASE_URL.'
    };
  }

  const sourceEnvVar = 'MIGRATION_DATABASE_URL' as const;
  const connectionString = migrationUrl;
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
 * Builds the Feature -> Migration dependency map from the single authoritative
 * Canonical Migration Dependency Registry (001–090) with transitive dependencies
 * and zero duplication.
 */
export function computeRequiredMigrationsForFeatures(
  featureInputs: readonly string[],
  options?: { standaloneSchoolDatabaseOnly?: boolean }
): Map<number, Set<string>> {
  const canonicalFeatures: CanonicalFeatureOrFoundationId[] = [];
  const childCapabilities: CampusLogisticsCapabilityId[] = [];

  for (const raw of featureInputs) {
    const res = resolveCfipreFeatureIdentifier(raw);
    if (!res.recognized || !res.canonicalFeatureId) continue;
    const def = getCfipre15Feature(res.canonicalFeatureId);
    if (!def) continue;
    if (!canonicalFeatures.includes(def.featureId)) {
      canonicalFeatures.push(def.featureId);
    }
    if (res.childCapabilityId) {
      const sub = getCampusLogisticsSubCapability(res.childCapabilityId);
      if (sub && !childCapabilities.includes(sub.capabilityId)) {
        childCapabilities.push(sub.capabilityId);
      }
    }
  }

  const closure = resolveCanonicalMigrationClosure({
    features: canonicalFeatures,
    childCapabilities,
    standaloneSchoolDatabaseOnly: options?.standaloneSchoolDatabaseOnly ?? false
  });

  const map = new Map<number, Set<string>>();
  for (const version of closure.orderedMigrations) {
    const owners = closure.ownersByVersion[version] ?? ['platform_foundation_baseline'];
    map.set(version, new Set(owners));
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
    WHERE t.schemaname IN ('production', 'school_finance', 'billing', 'attendance')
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

export interface MigrationOrchestrationDependencies {
  readonly inspectMigrationsFn?: (
    pool: DatabasePool,
    migrations: MigrationFile[],
    options?: InspectMigrationsOptions
  ) => Promise<MigrationStatus[]>;
  readonly applyMigrationsFn?: (
    pool: DatabasePool,
    migrations: MigrationFile[],
    options?: { dryRun?: boolean }
  ) => Promise<MigrationStatus[]>;
}

export class CfipreMigrationOrchestrationService {
  private readonly executions = new Map<string, CfipreMigrationExecutionRecord>();
  private readonly plans = new Map<string, CfipreMigrationPlan>();
  private readonly inspectMigrationsFn: (
    pool: DatabasePool,
    migrations: MigrationFile[],
    options?: InspectMigrationsOptions
  ) => Promise<MigrationStatus[]>;
  private readonly applyMigrationsFn: (
    pool: DatabasePool,
    migrations: MigrationFile[],
    options?: { dryRun?: boolean }
  ) => Promise<MigrationStatus[]>;

  constructor(
    private readonly migrationsDirectory = path.join(process.cwd(), 'src/db/migrations'),
    dependencies?: MigrationOrchestrationDependencies
  ) {
    this.inspectMigrationsFn = dependencies?.inspectMigrationsFn ?? inspectMigrations;
    this.applyMigrationsFn = dependencies?.applyMigrationsFn ?? applyMigrations;
  }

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

    const rawStatuses: MigrationStatus[] = pool
      ? await this.inspectMigrationsFn(pool, migrations, { reportChecksumMismatch: true })
      : migrations.map(m => ({
          version: m.version,
          name: m.name,
          status: 'pending' as const,
          checksum: m.checksum
        }));

    const statuses = validateInspectedMigrationStatuses(migrations, rawStatuses, Boolean(pool));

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
      checksumMismatches: statuses.filter(s => s.status === 'checksum_mismatch')
    };
  }

  async createMigrationPlan(input: {
    requestedFeatures: readonly string[];
    pool?: DatabasePool;
    env?: NodeJS.ProcessEnv;
    approvedContractTargetIdentifier?: string | null;
    migrations?: readonly MigrationFile[];
    customDir?: string;
    /** When true, guarantees zero in-memory mutation or persistence (strict dry-run mode). */
    dryRunReadOnly?: boolean;
    standaloneSchoolDatabaseOnly?: boolean;
  }): Promise<CfipreMigrationPlan> {
    const target = resolveMigrationDatabaseTarget(
      input.env ?? process.env,
      input.approvedContractTargetIdentifier
    );
    const errors: string[] = [];
    if (!target.resolved && target.error && !input.dryRunReadOnly) {
      errors.push(target.error);
    }

    const migrations = input.migrations
      ? [...input.migrations]
      : await discoverMigrations(input.customDir ?? this.migrationsDirectory);

    const featureMap = computeRequiredMigrationsForFeatures(input.requestedFeatures, {
      standaloneSchoolDatabaseOnly: input.standaloneSchoolDatabaseOnly
    });
    const rawStatuses = input.pool
      ? await this.inspectMigrationsFn(input.pool, migrations, { reportChecksumMismatch: true })
      : migrations.map(m => ({
          version: m.version,
          name: m.name,
          status: 'pending' as const,
          checksum: m.checksum
        }));

    const statuses = validateInspectedMigrationStatuses(migrations, rawStatuses, Boolean(input.pool));
    const statusByVersion = new Map(statuses.map(s => [s.version, s]));
    const orderedMigrations: CfipreMigrationPlanItem[] = [...migrations]
      .sort((a, b) => a.version - b.version)
      .map(m => {
        const st = statusByVersion.get(m.version);
        if (!st) {
          throw new MigrationOrchestrationError(
            'MIGRATION_STATUS_INVALID',
            `Missing migration verification status for migration ${m.version} (${m.name}).`,
            409
          );
        }
        return {
          version: m.version,
          name: m.name,
          checksum: m.checksum,
          requiredByFeatures: [...(featureMap.get(m.version) ?? ['platform_repository_suite'])],
          currentStatus: st.status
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
      pendingMigrations: orderedMigrations.filter(
        m => m.currentStatus === 'pending' || m.currentStatus === 'failed'
      ),
      checksumMismatches,
      valid: errors.length === 0,
      errors
    };

    if (!input.dryRunReadOnly) {
      this.plans.set(plan.planId, plan);
    }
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
      const firstMismatch = plan.checksumMismatches[0];
      const mismatchMessage = `Checksum mismatch on migration ${firstMismatch.version}.`;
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
        failedVersion: firstMismatch.version,
        rlsVerified: false,
        forcedRlsVerified: false,
        error: mismatchMessage,
        startedAt,
        completedAt: new Date().toISOString()
      };
      this.executions.set(executionId, blocked);
      throw new MigrationOrchestrationError('MIGRATION_CHECKSUM_MISMATCH', mismatchMessage, 409);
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
    const previousStatusByVersion = new Map(
      plan.orderedMigrations.map(m => [m.version, m.currentStatus])
    );
    const previouslyApplied = new Set(
      plan.orderedMigrations.filter(m => m.currentStatus === 'applied').map(m => m.version)
    );

    try {
      const rawPostStatuses = await this.applyMigrationsFn(input.pool, migrations);
      const postStatuses = validateInspectedMigrationStatuses(migrations, rawPostStatuses, true);

      for (const post of postStatuses) {
        const previous = previousStatusByVersion.get(post.version);
        if (post.status === 'checksum_mismatch') {
          throw new MigrationOrchestrationError(
            'MIGRATION_CHECKSUM_MISMATCH',
            `Post-execution verification detected checksum mismatch for migration ${post.version} (${post.name}).`,
            409
          );
        }
        if (previous && !isValidMigrationStatusTransition(previous, post.status)) {
          throw new MigrationOrchestrationError(
            'MIGRATION_STATUS_INVALID',
            `Invalid migration status transition for migration ${post.version}: '${previous}' -> '${post.status}'.`,
            409
          );
        }
        if (post.status !== 'applied') {
          throw new MigrationOrchestrationError(
            'MIGRATION_EXECUTION_FAILED',
            `Post-execution verification failed: migration ${post.version} (${post.name}) ended with status '${post.status}'.`,
            500
          );
        }
      }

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
      const postInspect = await this.inspectMigrationsFn(input.pool, migrations, {
        reportChecksumMismatch: true
      }).catch(() => []);
      const validPostInspect = postInspect.filter(s => isValidMigrationStatus(s.status));
      const failedRow = validPostInspect.find(
        s => s.status === 'failed' || s.status === 'checksum_mismatch'
      );
      const record: CfipreMigrationExecutionRecord = {
        executionId,
        planId: plan.planId,
        contractId: input.contractId ?? null,
        targetIdentifier: target.targetIdentifier,
        dryRun: false,
        executionIdentity: input.executionIdentity,
        idempotencyKey: input.idempotencyKey,
        status: 'failed',
        appliedVersions: validPostInspect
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
    const rawCurrent = await this.inspectMigrationsFn(pool, discovered, {
      reportChecksumMismatch: true
    });
    const current = validateInspectedMigrationStatuses(discovered, rawCurrent, true);
    const mismatch = current.find(s => s.status === 'checksum_mismatch');
    if (mismatch) {
      throw new MigrationOrchestrationError(
        'MIGRATION_CHECKSUM_MISMATCH',
        `Cannot reconcile migration ${mismatch.version}: checksum mismatch detected.`,
        409
      );
    }

    const pendingOrFailed = current.filter(s => s.status !== 'applied');
    if (pendingOrFailed.length > 0) {
      await this.applyMigrationsFn(pool, discovered);
    }

    const rawAfter = await this.inspectMigrationsFn(pool, discovered, {
      reportChecksumMismatch: true
    });
    const after = validateInspectedMigrationStatuses(discovered, rawAfter, true);
    const currentByVersion = new Map(current.map(s => [s.version, s.status]));
    for (const post of after) {
      const prev = currentByVersion.get(post.version);
      if (post.status === 'checksum_mismatch') {
        throw new MigrationOrchestrationError(
          'MIGRATION_CHECKSUM_MISMATCH',
          `Reconciliation verification detected checksum mismatch on migration ${post.version}.`,
          409
        );
      }
      if (prev && !isValidMigrationStatusTransition(prev, post.status)) {
        throw new MigrationOrchestrationError(
          'MIGRATION_STATUS_INVALID',
          `Invalid migration status transition during reconciliation for migration ${post.version}: '${prev}' -> '${post.status}'.`,
          409
        );
      }
    }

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
