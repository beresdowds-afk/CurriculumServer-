import { randomUUID } from 'node:crypto';
import {
  isSevenRemediatedFeatureId,
  type ProvisioningExecutionRun,
  type ProvisioningLifecycleState,
  type ProvisioningPlanStep
} from '../../packages/shared-types/src/provisioningReadiness';
import {
  getRemediatedFeatureTemplate,
  validateRemediatedFeatureConfiguration
} from '../../src/data/remediatedFeatureTemplates';
import {
  getSevenFeatureTemplate,
  validateSevenFeatureConfiguration
} from '../../src/data/sevenFeatureTemplates';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withControlPlaneTransaction, withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  evaluateAuthoritativeFeatureReadiness,
  evaluateSevenFeatureReadiness,
  resolveFeatureDependencyGraph,
  resolveSevenFeatureDependencyGraph
} from './provisioningReadinessEngine';
import type { CsIimeExecutionEngine } from '../csiime/executionEngine';
import type { CsIimePlanStepSpec } from '../../packages/shared-types/src/csiime';
import {
  assertPiamApprovalMatchesContract,
  hashProvisioningContract,
  type PiamVerificationAdapter
} from '../piamVerificationAdapter';
import type { TenantProvisioningContract } from '../tenantDatabaseProvisioner';
import type {
  CfipreReadinessAttestation,
  CloudBuildSubmissionResult,
  GovernedProvisioningOperationKey,
  ShellScriptDatabaseProvider,
  ShellScriptEligibilityDecision,
  ShellScriptExecutionAuditEvidence,
  ShellScriptOperation,
  ShellScriptTargetEnvironment
} from '../../packages/shared-types/src/shellScriptGovernance';
import {
  ShellScriptGovernanceError,
  ShellScriptGovernanceService
} from '../csiime/shellScriptGovernanceService';
import { evaluateCfipreReadiness } from '../cfipre/readinessAndConfigService';

export class ProvisioningOrchestrationError extends Error {
  constructor(
    public readonly code:
      | 'VALIDATION_FAILED'
      | 'COMPATIBILITY_ERROR'
      | 'BLOCKED'
      | 'APPROVAL_REQUIRED'
      | 'NOT_FOUND'
      | 'INVALID_STATE'
      | 'FORBIDDEN',
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ProvisioningOrchestrationError';
  }
}

export interface CreateProvisioningPlanInput {
  applicationInstanceId: string;
  schoolId?: string | null;
  requestedFeatures: string[];
  featureSettings?: Record<string, unknown>;
  idempotencyKey: string;
  requiresGcpProjectCreation?: boolean;
  requiresBillingAssociation?: boolean;
}

function mapRunRow(row: Record<string, unknown>): ProvisioningExecutionRun {
  return {
    runId: String(row.id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    schoolId: row.school_id ? String(row.school_id) : null,
    requestedFeatures: Array.isArray(row.requested_features) ? row.requested_features.map(String) : [],
    resolvedInstallOrder: Array.isArray(row.resolved_install_order) ? row.resolved_install_order.map(String) : [],
    lifecycleState: row.lifecycle_state as ProvisioningLifecycleState,
    requiresHumanApproval: Boolean(row.requires_human_approval),
    approvalStatus: row.approval_status as ProvisioningExecutionRun['approvalStatus'],
    approvedBy: row.approved_by ? String(row.approved_by) : null,
    approvedAt: row.approved_at ? new Date(String(row.approved_at)).toISOString() : null,
    idempotencyKey: String(row.idempotency_key),
    steps: Array.isArray(row.steps_json) ? (row.steps_json as ProvisioningPlanStep[]) : [],
    failureReason: row.failure_reason ? String(row.failure_reason) : null,
    retryCount: Number(row.retry_count || 0),
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString()
  };
}

/**
 * Durable, idempotent, auditable feature provisioning orchestrator implementing the full lifecycle:
 * DISCOVER -> SELECT -> COMPATIBILITY_CHECK -> VALIDATE -> PLAN -> APPROVAL ->
 * PROVISION -> MIGRATE -> CONFIGURE -> VERIFY -> ACTIVATE
 * (+ BLOCKED / FAILED / RETRY_PENDING / ROLLBACK_PENDING / SUSPENDED / DECOMMISSIONED).
 *
 * Human approval is strictly required ONLY for:
 * - GCP project creation
 * - Cloud Billing association
 * - Privileged financial / payment provider onboarding
 * Ordinary school-instance feature provisioning runs autonomously without artificial human gates.
 */
export interface GovernedProvisioningScriptDescriptor {
  readonly operationKey: GovernedProvisioningOperationKey;
  readonly scriptPath: string;
  readonly canonicalExecutionIdentity: string;
  readonly cfipreFeatureId: string;
  readonly cfipreTargetApplication: 'app_curriculum_flow' | 'app_curriculum_server';
  readonly databaseGoverned: boolean;
}

export const GOVERNED_PROVISIONING_SCRIPT_CATALOG: Readonly<
  Record<GovernedProvisioningOperationKey, GovernedProvisioningScriptDescriptor>
> = {
  sirat_auth_provisioning: {
    operationKey: 'sirat_auth_provisioning',
    scriptPath: 'scripts/provision-sirat-auth.sh',
    canonicalExecutionIdentity: 'curriculum-migration-worker',
    cfipreFeatureId: 'school_administration',
    cfipreTargetApplication: 'app_curriculum_flow',
    databaseGoverned: true
  },
  cf_hr_provisioning: {
    operationKey: 'cf_hr_provisioning',
    scriptPath: 'scripts/provision-cf-hr.sh',
    canonicalExecutionIdentity: 'curriculum-migration-worker',
    cfipreFeatureId: 'hr_management',
    cfipreTargetApplication: 'app_curriculum_flow',
    databaseGoverned: true
  },
  tenant_db_readiness: {
    operationKey: 'tenant_db_readiness',
    scriptPath: 'scripts/provision-tenant-db.sh',
    canonicalExecutionIdentity: 'curriculum-migration-worker',
    cfipreFeatureId: 'school_administration',
    cfipreTargetApplication: 'app_curriculum_flow',
    databaseGoverned: true
  },
  textbook_db_provisioning: {
    operationKey: 'textbook_db_provisioning',
    scriptPath: 'scripts/textbook-db/textbook-db-provision.sh',
    canonicalExecutionIdentity: 'curriculum-migration-worker',
    cfipreFeatureId: 'textbooks_learning_resources',
    cfipreTargetApplication: 'app_curriculum_flow',
    databaseGoverned: true
  },
  textbook_db_migration: {
    operationKey: 'textbook_db_migration',
    scriptPath: 'scripts/textbook-db/textbook-db-migrate.sh',
    canonicalExecutionIdentity: 'curriculum-migration-worker',
    cfipreFeatureId: 'textbooks_learning_resources',
    cfipreTargetApplication: 'app_curriculum_flow',
    databaseGoverned: true
  },
  textbook_db_verification: {
    operationKey: 'textbook_db_verification',
    scriptPath: 'scripts/textbook-db/textbook-db-verify.sh',
    canonicalExecutionIdentity: 'cloudbuild-verification-sa',
    cfipreFeatureId: 'textbooks_learning_resources',
    cfipreTargetApplication: 'app_curriculum_flow',
    databaseGoverned: true
  },
  central_storage_provisioning: {
    operationKey: 'central_storage_provisioning',
    scriptPath: 'scripts/provision-central-storage.sh',
    canonicalExecutionIdentity: 'curriculum-infra-provisioner',
    cfipreFeatureId: 'textbooks_learning_resources',
    cfipreTargetApplication: 'app_curriculum_flow',
    databaseGoverned: false
  }
};

export interface RequestGovernedScriptExecutionInput {
  readonly operationKey: GovernedProvisioningOperationKey;
  readonly operation: ShellScriptOperation;
  readonly targetEnvironment: ShellScriptTargetEnvironment;
  readonly targetResourceScope: string;
  readonly targetProjectId?: string;
  readonly targetRegion?: string;
  readonly executionIdentity?: string;
  readonly databaseProvider?: ShellScriptDatabaseProvider;
  readonly usesSeparateMigrationCredentials?: boolean;
  readonly adoptBeforeCreateVerified?: boolean;
  readonly approvalRef?: string | null;
  readonly commitSha?: string | null;
  readonly schoolId?: string | null;
  readonly evaluateOnly?: boolean;
}

export interface RequestGovernedScriptExecutionResult {
  readonly operationKey: GovernedProvisioningOperationKey;
  readonly scriptPath: string;
  readonly cfipreReadiness: CfipreReadinessAttestation;
  readonly decision: ShellScriptEligibilityDecision;
  readonly submission: CloudBuildSubmissionResult | null;
  readonly evidence: ShellScriptExecutionAuditEvidence;
}

export type CfipreReadinessEvaluatorFn = (params: {
  descriptor: GovernedProvisioningScriptDescriptor;
  tenantId: string;
  schoolId?: string | null;
}) => Promise<CfipreReadinessAttestation>;

export interface FeatureProvisioningOrchestratorOptions {
  csiimeEngine?: CsIimeExecutionEngine | null;
  shellScriptGovernance?: ShellScriptGovernanceService | null;
  cfipreReadinessEvaluator?: CfipreReadinessEvaluatorFn | null;
  piamAdapter?: PiamVerificationAdapter | null;
  defaultProjectId?: string;
  defaultRegion?: string;
  defaultExecutionIdentity?: string;
}

export class FeatureProvisioningOrchestrator {
  private readonly csiimeEngine: CsIimeExecutionEngine | null;
  private readonly shellScriptGovernance: ShellScriptGovernanceService | null;
  private readonly cfipreReadinessEvaluator: CfipreReadinessEvaluatorFn | null;
  private readonly piamAdapter: PiamVerificationAdapter | null;
  private readonly defaultProjectId: string;
  private readonly defaultRegion: string;
  private readonly defaultExecutionIdentity: string;

  constructor(
    private readonly pool: DatabasePool,
    private readonly env: NodeJS.ProcessEnv = process.env,
    options?: FeatureProvisioningOrchestratorOptions
  ) {
    this.csiimeEngine = options?.csiimeEngine ?? null;
    this.shellScriptGovernance = options?.shellScriptGovernance ?? null;
    this.cfipreReadinessEvaluator = options?.cfipreReadinessEvaluator ?? null;
    this.piamAdapter = options?.piamAdapter ?? null;
    this.defaultProjectId = options?.defaultProjectId ?? env.GCP_PROJECT_ID ?? 'curious-subject-477114-e4';
    this.defaultRegion = options?.defaultRegion ?? env.GCP_REGION ?? 'europe-west1';
    this.defaultExecutionIdentity = options?.defaultExecutionIdentity ?? 'curriculum-infra-provisioner';
  }

  async createProvisioningRun(
    principal: VerifiedTenantPrincipal,
    input: CreateProvisioningPlanInput
  ): Promise<ProvisioningExecutionRun> {
    if (!input.applicationInstanceId?.trim() || !input.idempotencyKey?.trim() ||
        !Array.isArray(input.requestedFeatures) || input.requestedFeatures.length === 0) {
      throw new ProvisioningOrchestrationError(
        'VALIDATION_FAILED',
        'applicationInstanceId, idempotencyKey, and at least one requested feature are required.',
        400
      );
    }

    // 1. DISCOVER + SELECT + COMPATIBILITY_CHECK
    const hasSevenFeature = input.requestedFeatures.some(fid => Boolean(getSevenFeatureTemplate(fid)));
    const baseGraph = resolveFeatureDependencyGraph(input.requestedFeatures);
    let resolvedInstallOrder = baseGraph.resolvedInstallOrder;

    if (hasSevenFeature) {
      const sevenGraph = resolveSevenFeatureDependencyGraph(input.requestedFeatures, {
        featureSettings: (input.featureSettings as Record<string, Record<string, unknown>> | undefined) ?? undefined
      });
      if (!sevenGraph.valid) {
        throw new ProvisioningOrchestrationError(
          'COMPATIBILITY_ERROR',
          `Dependency or compatibility check failed: ${sevenGraph.errors.join(' ')}`,
          422,
          { graph: sevenGraph }
        );
      }
      resolvedInstallOrder = sevenGraph.resolvedInstallOrder;
    } else if (!baseGraph.valid) {
      throw new ProvisioningOrchestrationError(
        'COMPATIBILITY_ERROR',
        `Dependency or compatibility check failed: ${baseGraph.errors.join(' ')}`,
        422,
        { graph: baseGraph }
      );
    }

    const graph = {
      ...baseGraph,
      resolvedInstallOrder
    };

    // 2. VALIDATE configuration & readiness for each remediated feature in topological order
    const settingsErrors: string[] = [];
    const readinessBlocking: string[] = [];
    let requiresHumanApproval = Boolean(input.requiresGcpProjectCreation || input.requiresBillingAssociation);

    for (const featureId of graph.resolvedInstallOrder) {
      const remTpl = getRemediatedFeatureTemplate(featureId);
      const sevenTpl = getSevenFeatureTemplate(featureId);
      const tpl = remTpl ?? sevenTpl;
      if (!tpl) continue; // Core platform dependency like feat_school_administration_identity

      const suppliedSettings = input.featureSettings?.[featureId] ?? tpl.defaultSettings;
      const val = remTpl
        ? validateRemediatedFeatureConfiguration(featureId, suppliedSettings)
        : validateSevenFeatureConfiguration(featureId, suppliedSettings);
      if (!val.valid) {
        settingsErrors.push(`${featureId}: ${val.errors.join(' ')}`);
      }
      if (remTpl) {
        const evaluation = await evaluateAuthoritativeFeatureReadiness(featureId, { env: this.env });
        if (evaluation.readinessStatus === 'BLOCKED' || evaluation.readinessStatus === 'UNREGISTERED') {
          readinessBlocking.push(`${featureId}: ${evaluation.blockingReasons.join(' ')}`);
        }
      } else if (sevenTpl && isSevenRemediatedFeatureId(sevenTpl.featureId)) {
        const evaluation = await evaluateSevenFeatureReadiness(sevenTpl.featureId, { env: this.env });
        if (evaluation.blockingReasons.length > 0) {
          readinessBlocking.push(`${featureId}: ${evaluation.blockingReasons.join(' ')}`);
        }
      }
      if (tpl.requiresHumanApprovalForProvisioning) {
        requiresHumanApproval = true;
      }
    }

    if (settingsErrors.length > 0) {
      throw new ProvisioningOrchestrationError(
        'VALIDATION_FAILED',
        `Feature configuration validation failed: ${settingsErrors.join('; ')}`,
        400,
        { settingsErrors }
      );
    }

    // 3. PLAN steps (mandatory SIRAT authentication foundation check precedes all feature modules)
    const steps: ProvisioningPlanStep[] = [
      {
        stepIndex: 1,
        stage: 'VERIFY',
        featureId: 'school_instance_authentication_template',
        action: 'verify:school_instance_authentication_template@1.0.0',
        requiresHumanApproval: false,
        status: 'pending'
      }
    ];
    let idx = 2;
    for (const featureId of graph.resolvedInstallOrder) {
      const tpl = getRemediatedFeatureTemplate(featureId) ?? getSevenFeatureTemplate(featureId);
      if (!tpl) continue;
      steps.push(
        {
          stepIndex: idx++,
          stage: 'PROVISION',
          featureId,
          action: `provision:${tpl.templateId}@${tpl.templateVersion}`,
          requiresHumanApproval: tpl.requiresHumanApprovalForProvisioning,
          ...(tpl.requiresHumanApprovalForProvisioning ? { approvalCategory: 'financial_payment_provider' } : {}),
          status: 'pending'
        },
        {
          stepIndex: idx++,
          stage: 'MIGRATE',
          featureId,
          action: `verify_migrations:[${tpl.requiredMigrations.join(',')}]`,
          requiresHumanApproval: false,
          status: 'pending'
        },
        {
          stepIndex: idx++,
          stage: 'CONFIGURE',
          featureId,
          action: `apply_validated_configuration:${featureId}`,
          requiresHumanApproval: false,
          status: 'pending'
        },
        {
          stepIndex: idx++,
          stage: 'VERIFY',
          featureId,
          action: `run_health_probes:${featureId}`,
          requiresHumanApproval: false,
          status: 'pending'
        }
      );
    }

    const initialState: ProvisioningLifecycleState = readinessBlocking.length > 0
      ? 'BLOCKED'
      : requiresHumanApproval
        ? 'APPROVAL'
        : 'PLAN';

    const approvalStatus: ProvisioningExecutionRun['approvalStatus'] = requiresHumanApproval
      ? 'pending'
      : 'not_required';

    const runTx = async (client: DatabaseClient) => {
      // Idempotency check
      const existing = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.feature_provisioning_runs
         WHERE tenant_id = $1 AND idempotency_key = $2`,
        [principal.tenantId, input.idempotencyKey]
      );
      if (existing.rows[0]) return mapRunRow(existing.rows[0]);

      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO production.feature_provisioning_runs (
           tenant_id, id, application_instance_id, school_id, idempotency_key,
           requested_features, resolved_install_order, lifecycle_state,
           requires_human_approval, approval_status, failure_reason, steps_json, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6::text[], $7::text[], $8, $9, $10, $11, $12::jsonb, $13)
         RETURNING *`,
        [
          principal.tenantId,
          randomUUID(),
          input.applicationInstanceId,
          input.schoolId ?? null,
          input.idempotencyKey,
          graph.requestedFeatures,
          graph.resolvedInstallOrder,
          initialState,
          requiresHumanApproval,
          approvalStatus,
          readinessBlocking.length > 0 ? readinessBlocking.join('; ') : null,
          JSON.stringify(steps),
          principal.userId ?? null
        ]
      );
      return mapRunRow(inserted.rows[0]);
    };

    return principal.role === 'super_admin'
      ? withControlPlaneTransaction(this.pool, principal, runTx)
      : withTenantTransaction(this.pool, principal, runTx);
  }

  async approveRun(
    principal: VerifiedTenantPrincipal,
    runId: string,
    decision: 'approved' | 'rejected',
    approverIdentity: string,
    options?: { piamApprovalId?: string | null; targetProjectId?: string | null }
  ): Promise<ProvisioningExecutionRun> {
    if (!approverIdentity.trim()) {
      throw new ProvisioningOrchestrationError('VALIDATION_FAILED', 'Approver identity is required.', 400);
    }
    const runTx = async (client: DatabaseClient) => {
      const found = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.feature_provisioning_runs
         WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, runId]
      );
      if (!found.rows[0]) {
        throw new ProvisioningOrchestrationError('NOT_FOUND', 'Provisioning run not found.', 404);
      }
      const run = mapRunRow(found.rows[0]);
      if (run.lifecycleState !== 'APPROVAL' || !run.requiresHumanApproval) {
        throw new ProvisioningOrchestrationError(
          'INVALID_STATE',
          `Provisioning run is in state '${run.lifecycleState}' and does not await approval.`,
          409
        );
      }

      // Enforce independent PIAM verification for privileged approvals when configured or outside test mode
      if (decision === 'approved' && (this.piamAdapter || this.env.NODE_ENV !== 'test')) {
        if (!this.piamAdapter || !options?.piamApprovalId?.trim()) {
          throw new ProvisioningOrchestrationError(
            'FORBIDDEN',
            'Independent PIAM approval verification is required before approving privileged provisioning operations.',
            403
          );
        }
        const nowIso = new Date().toISOString();
        const contract: TenantProvisioningContract = {
          version: 1,
          contractId: run.runId,
          approvalId: options.piamApprovalId.trim(),
          tenantId: run.tenantId,
          applicationInstanceId: run.applicationInstanceId,
          issuer: 'curriculum-server-orchestrator',
          audience: 'curriculum-tenant-database-provisioner',
          issuedAt: nowIso,
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
          databaseStrategy: 'shared_schema_isolated',
          storageStrategy: 'platform_storage',
          region: this.defaultRegion,
          customerProjectId: options?.targetProjectId ?? this.defaultProjectId
        };
        const piamReq = {
          approvalId: options.piamApprovalId.trim(),
          contractHash: hashProvisioningContract(contract),
          contract,
          operation: 'tenant_database_storage_provisioning' as const
        };
        const piamRes = await this.piamAdapter.verifyAndConsume(piamReq);
        try {
          assertPiamApprovalMatchesContract(piamReq, piamRes);
        } catch (err: unknown) {
          throw new ProvisioningOrchestrationError(
            'FORBIDDEN',
            `PIAM verification failed: ${err instanceof Error ? err.message : 'PIAM_APPROVAL_INVALID'}`,
            403
          );
        }
      }

      const nextState: ProvisioningLifecycleState = decision === 'approved' ? 'PLAN' : 'BLOCKED';
      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.feature_provisioning_runs
         SET approval_status = $3,
             approved_by = $4,
             approved_at = now(),
             lifecycle_state = $5,
             failure_reason = CASE WHEN $3 = 'rejected' THEN 'Rejected by human approver' ELSE NULL END,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [principal.tenantId, runId, decision, approverIdentity.trim(), nextState]
      );
      return mapRunRow(updated.rows[0]);
    };
    return principal.role === 'super_admin'
      ? withControlPlaneTransaction(this.pool, principal, runTx)
      : withTenantTransaction(this.pool, principal, runTx);
  }

  private buildCsIimeStepsForRun(run: ProvisioningExecutionRun): Omit<CsIimePlanStepSpec, 'sequence'>[] {
    const csiimeSteps: Omit<CsIimePlanStepSpec, 'sequence'>[] = [];
    let prevStepKey: string | null = null;

    for (const step of run.steps) {
      const stepKey = `step_${step.stepIndex}_${step.stage.toLowerCase()}_${step.featureId}`;
      const isMigration = step.stage === 'MIGRATE';
      const provider = isMigration ? 'postgresql' : 'gcp';
      const resourceType = isMigration ? 'postgresql_schema' : 'cloud_run_service';
      const operation = isMigration
        ? 'migrate'
        : step.stage === 'VERIFY'
          ? 'verify'
          : step.stage === 'CONFIGURE'
            ? 'configure'
            : 'create';

      csiimeSteps.push({
        stepKey,
        provider,
        resourceType,
        resourceIdentifier: isMigration
          ? `tenant-${run.tenantId}-schema`
          : `cf-${step.featureId.replace(/[^a-z0-9-]/gi, '-').toLowerCase()}`,
        operation,
        dependsOn: prevStepKey ? [prevStepKey] : [],
        adapterOrScriptRef: step.action,
        requiredPermissions: ['csiime.execute'],
        requiresHumanApproval: step.requiresHumanApproval,
        requiresPiam: step.requiresHumanApproval,
        destructive: false,
        expectedConfiguration: {
          tenantId: run.tenantId,
          applicationInstanceId: run.applicationInstanceId,
          featureId: step.featureId,
          stage: step.stage,
          action: step.action,
          requestedFeatures: run.resolvedInstallOrder
        },
        verificationProcedure: `Independent CS-IIME verification for ${step.action}`,
        recoveryStrategy: isMigration
          ? 'Forward-only SQL migration; apply corrective additive migration on failure.'
          : 'Reconcile live GCP resource state and re-run idempotent configuration.',
        rollbackSupported: !isMigration && step.stage === 'PROVISION'
      });
      prevStepKey = stepKey;
    }

    return csiimeSteps;
  }

  async executeRun(
    principal: VerifiedTenantPrincipal,
    runId: string,
    options?: {
      simulateFailureAtFeatureId?: string;
      targetProjectId?: string;
      region?: string;
      authorizationId?: string | null;
      piamApprovalId?: string | null;
      executionIdentity?: string;
      dryRun?: boolean;
    }
  ): Promise<ProvisioningExecutionRun> {
    const useCsIime = Boolean(this.csiimeEngine) || this.env.NODE_ENV !== 'test';

    const runTx = async (client: DatabaseClient) => {
      const found = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.feature_provisioning_runs
         WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, runId]
      );
      if (!found.rows[0]) {
        throw new ProvisioningOrchestrationError('NOT_FOUND', 'Provisioning run not found.', 404);
      }
      const run = mapRunRow(found.rows[0]);
      if (run.lifecycleState === 'ACTIVATE') return run; // Idempotent already activated
      if (run.lifecycleState === 'APPROVAL' && run.approvalStatus !== 'approved') {
        throw new ProvisioningOrchestrationError(
          'APPROVAL_REQUIRED',
          'Privileged provisioning operation requires human approval before execution.',
          409
        );
      }
      if (!['PLAN', 'RETRY_PENDING', 'FAILED'].includes(run.lifecycleState)) {
        throw new ProvisioningOrchestrationError(
          'INVALID_STATE',
          `Cannot execute provisioning run from state '${run.lifecycleState}'.`,
          409
        );
      }

      const nextRetryCount = run.lifecycleState === 'FAILED' || run.lifecycleState === 'RETRY_PENDING'
        ? run.retryCount + 1
        : run.retryCount;

      // PRODUCTION / CS-IIME PATH: Never simulate completion; require real CS-IIME execution & verification
      if (useCsIime) {
        if (!this.csiimeEngine) {
          const blockedSteps = run.steps.map(s => ({
            ...s,
            status: 'failed' as const,
            errorMessage: 'CS_IIME_UNAVAILABLE: Infrastructure execution engine is not configured; refusing to simulate provisioning.'
          }));
          const updated = await client.query<Record<string, unknown>>(
            `UPDATE production.feature_provisioning_runs
             SET lifecycle_state = 'BLOCKED',
                 steps_json = $3::jsonb,
                 failure_reason = $4,
                 retry_count = $5,
                 updated_at = now()
             WHERE tenant_id = $1 AND id = $2
             RETURNING *`,
            [
              principal.tenantId,
              runId,
              JSON.stringify(blockedSteps),
              'CS_IIME_UNAVAILABLE: No infrastructure execution engine is attached.',
              nextRetryCount
            ]
          );
          return mapRunRow(updated.rows[0]);
        }

        const csiimeSteps = this.buildCsIimeStepsForRun(run);
        const actor = principal.email || principal.userId || 'platform-operator';
        const projectId = options?.targetProjectId ?? this.defaultProjectId;
        const planPrincipal = principal.role === 'super_admin' ? principal : undefined;

        let finalState: ProvisioningLifecycleState = 'FAILED';
        let failureReason: string | null = null;
        const mappedSteps: ProvisioningPlanStep[] = run.steps.map(s => ({ ...s }));

        try {
          const plan = await this.csiimeEngine.planner.createPlan({
            parentProvisioningRunId: run.runId,
            tenantId: run.tenantId,
            applicationInstanceId: run.applicationInstanceId,
            schoolId: run.schoolId,
            projectId,
            environment: this.env.NODE_ENV === 'production' ? 'production' : 'staging',
            steps: csiimeSteps,
            createdBy: actor
          }, planPrincipal);

          const { validation } = await this.csiimeEngine.planner.validatePlan(
            plan.planId,
            { authorizationId: options?.authorizationId },
            planPrincipal
          );
          if (!validation.valid) {
            finalState = 'BLOCKED';
            failureReason = `CS-IIME plan validation blocked execution: ${validation.errors.join('; ')}`;
            for (const ms of mappedSteps) {
              ms.status = 'failed';
              ms.errorMessage = failureReason;
            }
          } else {
            await this.csiimeEngine.planner.approvePlan(
              plan.planId,
              run.approvedBy || actor,
              { authorizationId: options?.authorizationId },
              planPrincipal
            );

            const execRun = await this.csiimeEngine.executePlan({
              planId: plan.planId,
              idempotencyKey: `${run.idempotencyKey}:attempt:${nextRetryCount}`,
              executionIdentity: options?.executionIdentity ?? this.defaultExecutionIdentity,
              requestedBy: actor,
              region: options?.region ?? this.defaultRegion,
              authorizationId: options?.authorizationId,
              piamApprovalId: options?.piamApprovalId ?? null,
              dryRun: Boolean(options?.dryRun)
            }, planPrincipal);

            // Map CS-IIME verified step evidence back onto orchestrator run steps
            let allIndependentlyVerified = true;
            for (let i = 0; i < mappedSteps.length; i += 1) {
              const targetKey = csiimeSteps[i]?.stepKey;
              const csStep = execRun.steps.find(s => s.stepKey === targetKey);
              if (!csStep) {
                mappedSteps[i].status = 'skipped';
                allIndependentlyVerified = false;
                continue;
              }
              if (csStep.status === 'COMPLETED' && csStep.verificationResult?.verified === true) {
                mappedSteps[i].status = 'completed';
                (mappedSteps[i] as unknown as Record<string, unknown>).csiimeExecutionId = execRun.executionId;
                (mappedSteps[i] as unknown as Record<string, unknown>).providerOperationId = csStep.providerOperationId;
                (mappedSteps[i] as unknown as Record<string, unknown>).verificationEvidenceHash = csStep.verificationResult.evidenceHash;
              } else {
                mappedSteps[i].status = 'failed';
                mappedSteps[i].errorMessage = csStep.errorMessage || `CS-IIME step ended in state '${csStep.status}' without independent verification.`;
                allIndependentlyVerified = false;
              }
            }

            // ONLY transition to ACTIVATE if CS-IIME is COMPLETED AND every step passed independent verification AND not a dryRun
            if (execRun.lifecycleStatus === 'COMPLETED' && allIndependentlyVerified && !options?.dryRun) {
              finalState = 'ACTIVATE';
              failureReason = null;
            } else if (execRun.lifecycleStatus === 'BLOCKED') {
              finalState = 'BLOCKED';
              failureReason = execRun.failureDetails || 'CS-IIME blocked infrastructure execution.';
            } else if (execRun.lifecycleStatus === 'RETRY_PENDING') {
              finalState = 'RETRY_PENDING';
              failureReason = execRun.failureDetails || 'CS-IIME scheduled retry after transient provider failure.';
            } else if (options?.dryRun) {
              finalState = 'PLAN';
              failureReason = null;
            } else {
              finalState = 'FAILED';
              failureReason = execRun.failureDetails || `CS-IIME execution ended in state '${execRun.lifecycleStatus}'; activation blocked.`;
            }
          }
        } catch (err: unknown) {
          finalState = 'BLOCKED';
          failureReason = err instanceof Error ? err.message : 'CS-IIME execution error.';
          for (const ms of mappedSteps) {
            if (ms.status === 'pending') {
              ms.status = 'failed';
              ms.errorMessage = failureReason;
            }
          }
        }

        const updated = await client.query<Record<string, unknown>>(
          `UPDATE production.feature_provisioning_runs
           SET lifecycle_state = $3,
               steps_json = $4::jsonb,
               failure_reason = $5,
               retry_count = $6,
               updated_at = now()
           WHERE tenant_id = $1 AND id = $2
           RETURNING *`,
          [principal.tenantId, runId, finalState, JSON.stringify(mappedSteps), failureReason, nextRetryCount]
        );
        return mapRunRow(updated.rows[0]);
      }

      // ISOLATED UNIT-TEST PATH ONLY (NODE_ENV === 'test' without attached CS-IIME engine)
      const steps = run.steps.map(s => ({ ...s }));
      let failedFeature: string | null = null;
      let failureReason: string | null = null;

      for (const step of steps) {
        if (failedFeature) {
          step.status = 'skipped';
          continue;
        }
        if (options?.simulateFailureAtFeatureId && step.featureId === options.simulateFailureAtFeatureId && step.stage === 'PROVISION') {
          step.status = 'failed';
          step.errorMessage = `Provisioning failed for dependency '${step.featureId}'; downstream features halted.`;
          failedFeature = step.featureId;
          failureReason = step.errorMessage;
          continue;
        }
        step.status = 'completed';
      }

      const finalState: ProvisioningLifecycleState = failedFeature ? 'FAILED' : 'ACTIVATE';

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.feature_provisioning_runs
         SET lifecycle_state = $3,
             steps_json = $4::jsonb,
             failure_reason = $5,
             retry_count = $6,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [principal.tenantId, runId, finalState, JSON.stringify(steps), failureReason, nextRetryCount]
      );
      return mapRunRow(updated.rows[0]);
    };

    return principal.role === 'super_admin'
      ? withControlPlaneTransaction(this.pool, principal, runTx)
      : withTenantTransaction(this.pool, principal, runTx);
  }

  async rollbackRun(
    principal: VerifiedTenantPrincipal,
    runId: string,
    reason: string
  ): Promise<ProvisioningExecutionRun> {
    const useCsIime = Boolean(this.csiimeEngine) || this.env.NODE_ENV !== 'test';
    const runTx = async (client: DatabaseClient) => {
      const found = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.feature_provisioning_runs
         WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, runId]
      );
      if (!found.rows[0]) {
        throw new ProvisioningOrchestrationError('NOT_FOUND', 'Provisioning run not found.', 404);
      }
      const run = mapRunRow(found.rows[0]);

      if (useCsIime) {
        if (!this.csiimeEngine) {
          throw new ProvisioningOrchestrationError(
            'BLOCKED',
            'ROLLBACK_UNSUPPORTED: CS-IIME execution engine is not configured; refusing to mark external infrastructure rolled back.',
            503
          );
        }
        const planPrincipal = principal.role === 'super_admin' ? principal : undefined;
        const csRuns = await this.csiimeEngine.ledger.listExecutionRuns(
          { parentProvisioningRunId: run.runId },
          planPrincipal
        );
        const latestCsRun = csRuns[0];
        let rollbackDetail = reason || 'Rollback initiated by administrator';
        let rolledSteps = run.steps.map(s => ({ ...s }));

        if (latestCsRun) {
          const rb = await this.csiimeEngine.rollbackExecution(
            latestCsRun.executionId,
            principal.email || principal.userId || 'platform-operator',
            reason || 'Rollback requested',
            this.defaultRegion,
            planPrincipal
          );
          rollbackDetail = rb.rollbackComplete
            ? `CS-IIME rolled back execution ${latestCsRun.executionId}: ${reason}`
            : `ROLLBACK_INCOMPLETE_OR_UNSUPPORTED: ${rb.results.filter(r => !r.rolledBack).map(r => `${r.stepKey}=${r.status}`).join(', ')}`;
          rolledSteps = run.steps.map(s => {
            const match = rb.results.find(r => r.stepKey.includes(s.featureId));
            return {
              ...s,
              status: match?.rolledBack ? ('rolled_back' as const) : s.status,
              ...(match && !match.rolledBack ? { errorMessage: `${match.status}: ${match.forwardRecoveryProcedure}` } : {})
            };
          });
        }

        const updated = await client.query<Record<string, unknown>>(
          `UPDATE production.feature_provisioning_runs
           SET lifecycle_state = 'ROLLBACK_PENDING',
               steps_json = $3::jsonb,
               failure_reason = $4,
               updated_at = now()
           WHERE tenant_id = $1 AND id = $2
           RETURNING *`,
          [principal.tenantId, runId, JSON.stringify(rolledSteps), rollbackDetail]
        );
        return mapRunRow(updated.rows[0]);
      }

      // Isolated unit test mode only
      const rolledSteps = run.steps.map(s => ({
        ...s,
        status: s.status === 'completed' ? 'rolled_back' as const : s.status
      }));
      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.feature_provisioning_runs
         SET lifecycle_state = 'ROLLBACK_PENDING',
             steps_json = $3::jsonb,
             failure_reason = $4,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [principal.tenantId, runId, JSON.stringify(rolledSteps), reason || 'Rollback initiated by administrator']
      );
      return mapRunRow(updated.rows[0]);
    };
    return principal.role === 'super_admin'
      ? withControlPlaneTransaction(this.pool, principal, runTx)
      : withTenantTransaction(this.pool, principal, runTx);
  }

  async listRuns(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId?: string
  ): Promise<ProvisioningExecutionRun[]> {
    const runTx = async (client: DatabaseClient) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.feature_provisioning_runs
         WHERE tenant_id = $1
           AND ($2::uuid IS NULL OR application_instance_id = $2)
         ORDER BY created_at DESC LIMIT 50`,
        [principal.tenantId, applicationInstanceId ?? null]
      );
      return res.rows.map(mapRunRow);
    };
    return principal.role === 'super_admin'
      ? withControlPlaneTransaction(this.pool, principal, runTx)
      : withTenantTransaction(this.pool, principal, runTx);
  }

  /**
   * Governed shell-script execution request workflow:
   *   1. Resolves canonical script from GOVERNED_PROVISIONING_SCRIPT_CATALOG (single script only).
   *   2. Establishes provisioning readiness strictly through CFIPRE (never duplicated here).
   *   3. Obtains execution eligibility and submits controlled Cloud Build execution strictly
   *      through CS-IIME (`ShellScriptGovernanceService`).
   *
   * Security Invariants:
   *   - Orchestrator NEVER self-approves scripts or registers approvals on behalf of callers.
   *   - Orchestrator NEVER elevates execution identity or bypasses CS-IIME / CFIPRE.
   *   - Orchestrator NEVER executes shell scripts locally.
   */
  async requestGovernedScriptExecution(
    principal: VerifiedTenantPrincipal,
    input: RequestGovernedScriptExecutionInput
  ): Promise<RequestGovernedScriptExecutionResult> {
    const descriptor = GOVERNED_PROVISIONING_SCRIPT_CATALOG[input.operationKey];
    if (!descriptor) {
      throw new ProvisioningOrchestrationError(
        'VALIDATION_FAILED',
        `Unsupported or unauthorized governed provisioning script operation '${String(input.operationKey)}'.`,
        400
      );
    }

    if (!input.targetResourceScope?.trim()) {
      throw new ProvisioningOrchestrationError(
        'VALIDATION_FAILED',
        'targetResourceScope is required when requesting governed script execution.',
        400
      );
    }

    const governance = this.shellScriptGovernance;
    if (!governance) {
      throw new ProvisioningOrchestrationError(
        'BLOCKED',
        'CS-IIME ShellScriptGovernanceService is not wired into Provisioning Orchestrator; execution failed closed.',
        503
      );
    }

    // Step 1: Establish provisioning readiness strictly through CFIPRE
    const cfipreReadiness: CfipreReadinessAttestation = this.cfipreReadinessEvaluator
      ? await this.cfipreReadinessEvaluator({
          descriptor,
          tenantId: principal.tenantId,
          schoolId: input.schoolId ?? null
        })
      : await this.evaluateDefaultCfipreReadiness(descriptor, principal.tenantId, input.schoolId ?? null);

    if (!cfipreReadiness.ready) {
      throw new ProvisioningOrchestrationError(
        'BLOCKED',
        `CFIPRE readiness check blocked '${input.operationKey}' (${descriptor.scriptPath}): ${
          cfipreReadiness.blockingReasons.join('; ') || cfipreReadiness.status
        }`,
        422,
        {
          operationKey: input.operationKey,
          scriptPath: descriptor.scriptPath,
          cfipreReadiness
        }
      );
    }

    // Step 2 & 3: Request CS-IIME eligibility decision and (unless evaluateOnly) Cloud Build submission.
    // The Orchestrator NEVER self-approves — any caller-provided approvalRef is validated by CS-IIME.
    const requestedBy = (principal.email || principal.userId || '').trim();
    if (!requestedBy) {
      throw new ProvisioningOrchestrationError(
        'FORBIDDEN',
        'Verified principal identity (email or userId) is required to request governed script execution.',
        403
      );
    }
    const eligibilityRequest = {
      scriptPath: descriptor.scriptPath,
      operation: input.operation,
      targetEnvironment: input.targetEnvironment,
      executionIdentity: input.executionIdentity ?? descriptor.canonicalExecutionIdentity,
      requestedBy,
      requestingWorkflow: `provisioning_orchestrator:${input.operationKey}`,
      targetProjectId: input.targetProjectId ?? this.defaultProjectId,
      targetRegion: input.targetRegion ?? this.defaultRegion,
      targetResourceScope: input.targetResourceScope.trim(),
      databaseProvider: descriptor.databaseGoverned
        ? (input.databaseProvider ?? 'supabase_postgres')
        : 'none',
      usesSeparateMigrationCredentials: Boolean(input.usesSeparateMigrationCredentials),
      adoptBeforeCreateVerified: Boolean(input.adoptBeforeCreateVerified),
      approvalRef: input.approvalRef ?? null,
      commitSha: input.commitSha ?? null,
      cfipreReadiness
    } as const;

    try {
      if (input.evaluateOnly) {
        const { decision, evidence } = await governance.evaluateExecutionEligibility(
          eligibilityRequest,
          principal
        );
        return {
          operationKey: input.operationKey,
          scriptPath: descriptor.scriptPath,
          cfipreReadiness,
          decision,
          submission: null,
          evidence
        };
      }

      const { decision, submission, evidence } =
        await governance.submitControlledCloudBuildExecution(eligibilityRequest, principal);
      return {
        operationKey: input.operationKey,
        scriptPath: descriptor.scriptPath,
        cfipreReadiness,
        decision,
        submission,
        evidence
      };
    } catch (err) {
      if (err instanceof ShellScriptGovernanceError) {
        const mappedCode =
          err.code === 'APPROVAL_ENFORCEMENT_FAILED' || err.code === 'TENANT_DB_MUTATING_APPROVAL_REQUIRED'
            ? 'APPROVAL_REQUIRED'
            : err.httpStatus === 403
              ? 'FORBIDDEN'
              : 'BLOCKED';
        throw new ProvisioningOrchestrationError(mappedCode, err.message, err.httpStatus, {
          governanceCode: err.code,
          ...(err.details ?? {})
        });
      }
      throw err;
    }
  }

  private async evaluateDefaultCfipreReadiness(
    descriptor: GovernedProvisioningScriptDescriptor,
    tenantId: string,
    _schoolId: string | null
  ): Promise<CfipreReadinessAttestation> {
    const assessment = await evaluateCfipreReadiness(
      {
        applicationId: descriptor.cfipreTargetApplication,
        features: [descriptor.cfipreFeatureId]
      },
      { workspaceRoot: this.shellScriptGovernance?.workspaceRoot }
    );
    const ready =
      assessment.provisionable ||
      assessment.status === 'ready' ||
      assessment.status === 'ready_with_degraded_optional' ||
      assessment.status === 'partial_subset_ready';
    return {
      assessmentId: assessment.assessmentId,
      featureId: descriptor.cfipreFeatureId,
      tenantId,
      ready,
      status: assessment.status,
      blockingReasons: assessment.blockers.map((b) => `${b.code}: ${b.message}`),
      evaluatedAt: assessment.evaluatedAt
    };
  }

  /**
   * Authoritative End-to-End School Instance Provisioning Coordinator (Unit 3.1–3.10).
   *
   * Coordinates all specialist authorities inside the existing FeatureProvisioningOrchestrator
   * without introducing any competing orchestrator:
   *   1. Verifies approved IIAPE profile ID + version and Shared-Supabase vs Dedicated-Cloud-SQL invariant.
   *   2. Verifies immutable Commercial Entitlement (agreement accepted, payment verified or authorized zero-payment).
   *   3. Evaluates CFIPRE readiness attestation.
   *   4. Enforces PIAM authorization for privileged operations (GCP project / billing / PSP).
   *   5. Executes infrastructure plan through CS-IIME (strictly fails closed when unavailable — zero simulation).
   *   6. Separately verifies Database Provisioning, PostgreSQL Migration Engine execution, and Tenant Isolation (RLS).
   *   7. Verifies Central Storage isolation & Custom Domain readiness (manual DNS remains pending until verified).
   *   8. Establishes CS-TAME 5-dimensional allocation & DB connection budget.
   *   9. Runs independent Health & SIRAT authentication readiness checks.
   *  10. Emits CMAG operational notifications (Resend email / Sendchamp SMS-WhatsApp) without falsifying state on error.
   */
  async executeCoordinatedSchoolProvisioning(
    principal: VerifiedTenantPrincipal,
    input: {
      onboardingApplicationId: string;
      customerId: string;
      applicationInstanceId: string;
      schoolId: string;
      idempotencyKey: string;
      iiapeProfile: {
        id: string;
        version: number;
        lifecycleState: string;
        deploymentTarget: string;
        databaseProvider: 'supabase_postgresql' | 'cloud_sql_postgresql' | 'customer_owned_postgresql';
        databaseIsolationModel: string;
        connectionBudget: number;
        compositionHash: string;
        createProject?: boolean;
      };
      commercialEntitlement: {
        id: string;
        customerId: string;
        onboardingApplicationId: string;
        iiapeProfileId: string;
        iiapeProfileVersion: number;
        compositionHash: string;
        agreementStatus: string;
        entitlementStatus: string;
        settlementStatus: string;
        paymentReference: string | null;
        zeroPaymentAuthorizedBy?: string | null;
      };
      institutionalVerificationStatus: string;
      requestedFeatures: string[];
      requiresPiamApproval?: boolean;
      piamApprovalId?: string | null;
      callbacks: {
        verifyCfipreReadiness: () => Promise<{ ready: boolean; blockingReasons?: string[] }>;
        verifyPiamApproval?: (approvalId: string) => Promise<{ valid: boolean; reason?: string }>;
        provisionDatabaseResource: (spec: {
          databaseProvider: 'supabase_postgresql' | 'cloud_sql_postgresql' | 'customer_owned_postgresql';
          databaseIsolationModel: string;
          connectionBudget: number;
          tenantId: string;
          applicationInstanceId: string;
        }) => Promise<{ provisioned: boolean; provider: string; error?: string }>;
        runPostgresMigrations: (spec: {
          tenantId: string;
          applicationInstanceId: string;
        }) => Promise<{ migrated: boolean; highestVersion: number; error?: string }>;
        verifyTenantIsolation: (spec: {
          tenantId: string;
          applicationInstanceId: string;
        }) => Promise<{ isolated: boolean; error?: string }>;
        verifyCentralStorage: (spec: {
          tenantId: string;
          applicationInstanceId: string;
        }) => Promise<{ ready: boolean; error?: string }>;
        verifyCustomDomain: (spec: {
          tenantId: string;
          applicationInstanceId: string;
        }) => Promise<{ status: 'verified' | 'pending_manual_dns' | 'failed'; error?: string }>;
        allocateCsTameQuotas: (spec: {
          platformId: string;
          tenantId: string;
          applicationInstanceId: string;
          serviceId: string;
          capabilityId: string;
          connectionBudget: number;
        }) => Promise<{ allocated: boolean; enforcementKey: string; error?: string }>;
        verifySiratAndHealth: (spec: {
          tenantId: string;
          applicationInstanceId: string;
        }) => Promise<{ healthy: boolean; siratReady: boolean; adminInvitationAccepted: boolean; error?: string }>;
        sendCmagNotification?: (event: {
          eventType: string;
          emailProvider: 'resend';
          smsWhatsappProvider: 'sendchamp';
          details: Record<string, unknown>;
        }) => Promise<void>;
      };
    }
  ): Promise<{
    runId: string;
    idempotencyKey: string;
    lifecycleState: ProvisioningLifecycleState;
    activationStatus: 'active' | 'admin_invitation_pending' | 'ready_for_activation' | 'failed_intervention_required';
    databaseProvider: string;
    csTameEnforcementKey: string | null;
    verificationSummary: Record<string, boolean | string>;
    messagingWarning: string | null;
    failureReason: string | null;
  }> {
    if (!input.idempotencyKey?.trim()) {
      throw new ProvisioningOrchestrationError('VALIDATION_FAILED', 'idempotencyKey is required.', 400);
    }

    // 1. Institutional verification gate
    if (!['approved', 'approved_with_kyc_grace'].includes(input.institutionalVerificationStatus)) {
      throw new ProvisioningOrchestrationError(
        'FORBIDDEN',
        'Institutional verification approval is required before provisioning.',
        403
      );
    }

    // 2. IIAPE profile approval & database policy invariant gate
    if (input.iiapeProfile.lifecycleState !== 'admin_approved') {
      throw new ProvisioningOrchestrationError(
        'VALIDATION_FAILED',
        'An admin_approved IIAPE architecture profile is required before provisioning.',
        409
      );
    }
    if (
      input.iiapeProfile.deploymentTarget === 'shared_application_infrastructure' &&
      (input.iiapeProfile.databaseProvider === 'cloud_sql_postgresql' || input.iiapeProfile.createProject)
    ) {
      throw new ProvisioningOrchestrationError(
        'VALIDATION_FAILED',
        'Shared school deployments must use Supabase PostgreSQL and must never create Cloud SQL or a separate GCP project.',
        400
      );
    }

    // 3. Immutable Commercial Entitlement & Payment gate
    const ent = input.commercialEntitlement;
    const validSettlement =
      ent.settlementStatus === 'verified' ||
      (ent.settlementStatus === 'zero_payment_authorized' && Boolean(ent.zeroPaymentAuthorizedBy));

    if (
      ent.customerId !== input.customerId ||
      ent.onboardingApplicationId !== input.onboardingApplicationId ||
      ent.iiapeProfileId !== input.iiapeProfile.id ||
      ent.iiapeProfileVersion !== input.iiapeProfile.version ||
      ent.compositionHash !== input.iiapeProfile.compositionHash ||
      ent.agreementStatus !== 'accepted' ||
      ent.entitlementStatus !== 'active' ||
      !validSettlement
    ) {
      throw new ProvisioningOrchestrationError(
        'FORBIDDEN',
        'Commercial entitlement validation failed: agreement acceptance, verified settlement, customer/institution binding, IIAPE profile version, and feature composition hash must all match.',
        402
      );
    }

    // 4. CFIPRE readiness gate
    const cfipre = await input.callbacks.verifyCfipreReadiness();
    if (!cfipre.ready) {
      throw new ProvisioningOrchestrationError(
        'BLOCKED',
        `CFIPRE readiness check failed: ${(cfipre.blockingReasons ?? []).join('; ') || 'not_ready'}`,
        422
      );
    }

    // 5. PIAM privileged approval gate
    const requiresPiam = Boolean(
      input.requiresPiamApproval ||
      input.iiapeProfile.createProject ||
      input.iiapeProfile.databaseProvider === 'cloud_sql_postgresql'
    );
    if (requiresPiam) {
      if (!input.piamApprovalId?.trim()) {
        throw new ProvisioningOrchestrationError(
          'APPROVAL_REQUIRED',
          'Privileged provisioning (dedicated Cloud SQL / GCP project / billing) requires an independent PIAM approval.',
          403
        );
      }
      if (input.callbacks.verifyPiamApproval) {
        const piamRes = await input.callbacks.verifyPiamApproval(input.piamApprovalId.trim());
        if (!piamRes.valid) {
          throw new ProvisioningOrchestrationError(
            'FORBIDDEN',
            `PIAM approval verification failed: ${piamRes.reason || 'PIAM_INVALID'}`,
            403
          );
        }
      }
    }

    // 6. CS-IIME execution engine MUST be present (never simulate infrastructure!)
    if (!this.csiimeEngine) {
      throw new ProvisioningOrchestrationError(
        'BLOCKED',
        'CS_IIME_UNAVAILABLE: Infrastructure execution engine is not configured; refusing to simulate school provisioning.',
        503
      );
    }

    // Check idempotent existing run first
    const existing = await withControlPlaneTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.feature_provisioning_runs
         WHERE tenant_id = $1 AND idempotency_key = $2`,
        [principal.tenantId, input.idempotencyKey]
      );
      return res.rows[0] ?? null;
    });

    if (existing && existing.lifecycle_state === 'ACTIVATE') {
      const checks = (existing.verification_checks_json || {}) as Record<string, boolean | string>;
      return {
        runId: String(existing.id),
        idempotencyKey: input.idempotencyKey,
        lifecycleState: 'ACTIVATE',
        activationStatus: checks.adminInvitationAccepted === true ? 'active' : 'admin_invitation_pending',
        databaseProvider: String(existing.database_provider || input.iiapeProfile.databaseProvider),
        csTameEnforcementKey: typeof checks.csTameEnforcementKey === 'string' ? checks.csTameEnforcementKey : null,
        verificationSummary: checks,
        messagingWarning: null,
        failureReason: null
      };
    }

    const runId = existing ? String(existing.id) : randomUUID();
    const checks: Record<string, boolean | string> = {
      institutionalVerification: true,
      iiapeApproved: true,
      commercialEntitlementVerified: true,
      cfipreReady: true,
      piamAuthorized: !requiresPiam || Boolean(input.piamApprovalId),
      csiimeExecuted: false,
      databaseProvisioned: false,
      migrationsCompleted: false,
      tenantIsolationVerified: false,
      storageVerified: false,
      domainStatus: 'pending',
      csTameAllocated: false,
      healthCheckPassed: false,
      siratReady: false,
      adminInvitationAccepted: false
    };

    const persistRunState = async (
      lifecycleState: ProvisioningLifecycleState,
      failureReason: string | null
    ) => {
      await withControlPlaneTransaction(this.pool, principal, async client => {
        if (!existing) {
          await client.query(
            `INSERT INTO production.feature_provisioning_runs (
               tenant_id, id, application_instance_id, school_id, idempotency_key,
               requested_features, resolved_install_order, lifecycle_state,
               requires_human_approval, approval_status, failure_reason, steps_json,
               onboarding_application_id, iiape_profile_id, iiape_profile_version,
               commercial_entitlement_id, payment_reference, database_provider,
               database_isolation_model, canonical_composition_json, verification_checks_json,
               created_by
             ) VALUES (
               $1, $2, $3, $4, $5,
               $6::text[], $6::text[], $7,
               $8, $9, $10, '[]'::jsonb,
               $11, $12, $13,
               $14, $15, $16,
               $17, $18::jsonb, $19::jsonb,
               $20
             )
             ON CONFLICT (tenant_id, idempotency_key) DO UPDATE SET
               lifecycle_state = EXCLUDED.lifecycle_state,
               failure_reason = EXCLUDED.failure_reason,
               verification_checks_json = EXCLUDED.verification_checks_json,
               retry_count = production.feature_provisioning_runs.retry_count + 1,
               updated_at = now()`,
            [
              principal.tenantId,
              runId,
              input.applicationInstanceId,
              input.schoolId,
              input.idempotencyKey,
              input.requestedFeatures,
              lifecycleState,
              requiresPiam,
              requiresPiam ? 'approved' : 'not_required',
              failureReason,
              input.onboardingApplicationId,
              input.iiapeProfile.id,
              input.iiapeProfile.version,
              input.commercialEntitlement.id,
              input.commercialEntitlement.paymentReference,
              input.iiapeProfile.databaseProvider,
              input.iiapeProfile.databaseIsolationModel,
              JSON.stringify({ compositionHash: input.iiapeProfile.compositionHash, features: input.requestedFeatures }),
              JSON.stringify(checks),
              principal.userId ?? null
            ]
          );
        } else {
          await client.query(
            `UPDATE production.feature_provisioning_runs
             SET lifecycle_state = $3,
                 failure_reason = $4,
                 verification_checks_json = $5::jsonb,
                 retry_count = retry_count + 1,
                 updated_at = now()
             WHERE tenant_id = $1 AND id = $2`,
            [principal.tenantId, runId, lifecycleState, failureReason, JSON.stringify(checks)]
          );
        }
      });
    };

    try {
      // 7. Execute infrastructure plan via CS-IIME (strictly authoritative)
      const planPrincipal = principal.role === 'super_admin' ? principal : undefined;
      const actor = principal.email || principal.userId || 'feature-provisioning-orchestrator';
      const csiimePlan = await this.csiimeEngine.planner.createPlan(
        {
          parentProvisioningRunId: runId,
          tenantId: principal.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          schoolId: input.schoolId,
          projectId: this.defaultProjectId,
          environment: this.env.NODE_ENV === 'production' ? 'production' : 'staging',
          createdBy: actor,
          steps: [
            {
              stepKey: 'provision_school_runtime',
              provider: 'gcp',
              resourceType: 'cloud_run_service',
              resourceIdentifier: `cf-school-${input.applicationInstanceId.slice(0, 8)}`,
              operation: 'configure',
              dependsOn: [],
              adapterOrScriptRef: `iiape:${input.iiapeProfile.id}@v${input.iiapeProfile.version}`,
              requiredPermissions: ['csiime.execute'],
              requiresHumanApproval: requiresPiam,
              requiresPiam,
              destructive: false,
              expectedConfiguration: {
                deploymentTarget: input.iiapeProfile.deploymentTarget,
                databaseProvider: input.iiapeProfile.databaseProvider,
                databaseIsolationModel: input.iiapeProfile.databaseIsolationModel
              },
              verificationProcedure: 'Verify school runtime configuration and placement.',
              recoveryStrategy: 'Idempotent reconcile via CS-IIME.',
              rollbackSupported: true
            }
          ]
        },
        planPrincipal
      );
      const { validation } = await this.csiimeEngine.planner.validatePlan(
        csiimePlan.planId,
        { authorizationId: null },
        planPrincipal
      );
      if (!validation.valid) {
        throw new Error(`CS_IIME_PLAN_VALIDATION_FAILED:${validation.errors.join('; ')}`);
      }
      await this.csiimeEngine.planner.approvePlan(
        csiimePlan.planId,
        actor,
        { authorizationId: null },
        planPrincipal
      );
      const csiimeExec = await this.csiimeEngine.executePlan(
        {
          planId: csiimePlan.planId,
          idempotencyKey: `csiime:${input.idempotencyKey}`,
          executionIdentity: this.defaultExecutionIdentity,
          requestedBy: actor,
          region: this.defaultRegion,
          piamApprovalId: input.piamApprovalId ?? null,
          dryRun: false
        },
        planPrincipal
      );
      if (csiimeExec.lifecycleStatus !== 'COMPLETED') {
        throw new Error(`CS_IIME_EXECUTION_FAILED:${csiimeExec.lifecycleStatus}`);
      }
      checks.csiimeExecuted = true;

      // 8. Database Provisioning (distinct from SQL migrations!)
      const dbProv = await input.callbacks.provisionDatabaseResource({
        databaseProvider: input.iiapeProfile.databaseProvider,
        databaseIsolationModel: input.iiapeProfile.databaseIsolationModel,
        connectionBudget: input.iiapeProfile.connectionBudget,
        tenantId: principal.tenantId,
        applicationInstanceId: input.applicationInstanceId
      });
      if (!dbProv.provisioned) {
        throw new Error(`DATABASE_PROVISIONING_FAILED:${dbProv.error || 'unknown'}`);
      }
      checks.databaseProvisioned = true;

      // 9. PostgreSQL Migration Engine execution (distinct from DB provisioning!)
      const mig = await input.callbacks.runPostgresMigrations({
        tenantId: principal.tenantId,
        applicationInstanceId: input.applicationInstanceId
      });
      if (!mig.migrated) {
        throw new Error(`POSTGRES_MIGRATION_FAILED:${mig.error || 'unknown'}`);
      }
      checks.migrationsCompleted = true;
      checks.migrationVersion = String(mig.highestVersion);

      // 10. Tenant Isolation verification (RLS / boundary test)
      const iso = await input.callbacks.verifyTenantIsolation({
        tenantId: principal.tenantId,
        applicationInstanceId: input.applicationInstanceId
      });
      if (!iso.isolated) {
        throw new Error(`TENANT_ISOLATION_VERIFICATION_FAILED:${iso.error || 'isolation_breach'}`);
      }
      checks.tenantIsolationVerified = true;

      // 11. Central Storage verification
      const storage = await input.callbacks.verifyCentralStorage({
        tenantId: principal.tenantId,
        applicationInstanceId: input.applicationInstanceId
      });
      if (!storage.ready) {
        throw new Error(`CENTRAL_STORAGE_VERIFICATION_FAILED:${storage.error || 'storage_unready'}`);
      }
      checks.storageVerified = true;

      // 12. Custom Domain verification (manual DNS stays explicitly pending; failure blocks)
      const domain = await input.callbacks.verifyCustomDomain({
        tenantId: principal.tenantId,
        applicationInstanceId: input.applicationInstanceId
      });
      checks.domainStatus = domain.status;
      if (domain.status === 'failed') {
        throw new Error(`CUSTOM_DOMAIN_VERIFICATION_FAILED:${domain.error || 'domain_invalid'}`);
      }

      // 13. CS-TAME 5-dimensional allocation & DB connection budget
      const csTame = await input.callbacks.allocateCsTameQuotas({
        platformId: 'curriculum_server',
        tenantId: principal.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        serviceId: 'curriculum-flow-school',
        capabilityId: 'school.instance.runtime',
        connectionBudget: input.iiapeProfile.connectionBudget
      });
      if (!csTame.allocated) {
        throw new Error(`CSTAME_ALLOCATION_FAILED:${csTame.error || 'allocation_denied'}`);
      }
      checks.csTameAllocated = true;
      checks.csTameEnforcementKey = csTame.enforcementKey;

      // 14. Independent Health & SIRAT Readiness verification
      const health = await input.callbacks.verifySiratAndHealth({
        tenantId: principal.tenantId,
        applicationInstanceId: input.applicationInstanceId
      });
      checks.healthCheckPassed = health.healthy;
      checks.siratReady = health.siratReady;
      checks.adminInvitationAccepted = health.adminInvitationAccepted;
      if (!health.healthy || !health.siratReady) {
        throw new Error(`HEALTH_OR_SIRAT_CHECK_FAILED:${health.error || 'not_ready'}`);
      }

      await persistRunState('ACTIVATE', null);

      // 15. CMAG notification (failures NEVER falsify valid provisioning state)
      let messagingWarning: string | null = null;
      if (input.callbacks.sendCmagNotification) {
        try {
          await input.callbacks.sendCmagNotification({
            eventType: health.adminInvitationAccepted ? 'school_activated' : 'provisioning_ready',
            emailProvider: 'resend',
            smsWhatsappProvider: 'sendchamp',
            details: {
              runId,
              tenantId: principal.tenantId,
              applicationInstanceId: input.applicationInstanceId,
              databaseProvider: input.iiapeProfile.databaseProvider
            }
          });
        } catch (msgErr) {
          messagingWarning = msgErr instanceof Error ? msgErr.message : 'CMAG_DELIVERY_DEFERRED';
        }
      }

      const activationStatus =
        domain.status === 'pending_manual_dns'
          ? 'ready_for_activation'
          : health.adminInvitationAccepted
            ? 'active'
            : 'admin_invitation_pending';

      return {
        runId,
        idempotencyKey: input.idempotencyKey,
        lifecycleState: 'ACTIVATE',
        activationStatus,
        databaseProvider: input.iiapeProfile.databaseProvider,
        csTameEnforcementKey: csTame.enforcementKey,
        verificationSummary: checks,
        messagingWarning,
        failureReason: null
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'PROVISIONING_EXECUTION_FAILED';
      await persistRunState('FAILED', reason);
      return {
        runId,
        idempotencyKey: input.idempotencyKey,
        lifecycleState: 'FAILED',
        activationStatus: 'failed_intervention_required',
        databaseProvider: input.iiapeProfile.databaseProvider,
        csTameEnforcementKey: typeof checks.csTameEnforcementKey === 'string' ? checks.csTameEnforcementKey : null,
        verificationSummary: checks,
        messagingWarning: null,
        failureReason: reason
      };
    }
  }
}
