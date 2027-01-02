import { randomUUID } from 'node:crypto';
import {
  isRetiredLegacyFinanceFeatureId,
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
  PostgresUnifiedProvisioningLifecycleRepository,
  type UnifiedProvisioningLifecycleStore
} from '../db/unifiedProvisioningLifecycleRepository';
import {
  UnifiedSchoolLifecycleCoordinator,
  type UnifiedActivationInput,
  type UnifiedApprovalDecisionInput,
  type UnifiedDryRunInput,
  type UnifiedLifecycleExecutionAdapters,
  type UnifiedModeASubmissionInput,
  type UnifiedModeBUpgradeInput
} from '../provisioning/unifiedLifecycleCoordinator';
import type {
  CanonicalInstanceCompositionRecord,
  UnifiedDryRunEvaluationResult,
  UnifiedLifecycleEventRecord,
  UnifiedLifecycleRunRecord,
  UnifiedSchoolLifecycleStatus
} from '../../packages/shared-types/src/unifiedSchoolLifecycle';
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
import type { SchoolProvisioningRequest } from '../../packages/shared-types/src/apiContracts';
import { hashProvisioningRequest, validateSchoolProvisioningRequest } from '../schoolProvisioning';
import { verifyCommercialAuthorization } from '../provisioning/commercialAuthorizationVerifier';
import {
  CommercialEntitlementError,
  CommercialEntitlementService
} from '../onboarding/commercialEntitlementService';
import {
  appendOutboxEvent,
  createInitialSchoolProvisioningOperation,
  createSiratInvitationRecord,
  InMemorySchoolProvisioningLifecycleStore,
  recordSiratInvitationDeliveryStatus,
  transitionOperationState,
  validateCloudBuildDeploymentEvidence,
  validateDatabaseProvisioningEvidence,
  validateMigrationVerificationEvidence,
  validateStorageProvisioningEvidence,
  verifyAndConsumeSiratInvitation,
  type SchoolProvisioningExecutionAdapters,
  type SchoolProvisioningLifecycleState,
  type SchoolProvisioningLifecycleStore,
  type SchoolProvisioningOperationState
} from '../provisioning/schoolProvisioningLifecycle';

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
  lifecycleStore?: SchoolProvisioningLifecycleStore;
  unifiedLifecycleStore?: UnifiedProvisioningLifecycleStore;
  defaultProjectId?: string;
  defaultRegion?: string;
  defaultExecutionIdentity?: string;
}

export class FeatureProvisioningOrchestrator {
  private readonly csiimeEngine: CsIimeExecutionEngine | null;
  private readonly shellScriptGovernance: ShellScriptGovernanceService | null;
  private readonly cfipreReadinessEvaluator: CfipreReadinessEvaluatorFn | null;
  private readonly piamAdapter: PiamVerificationAdapter | null;
  private readonly lifecycleStore: SchoolProvisioningLifecycleStore;
  private readonly unifiedLifecycleStore: UnifiedProvisioningLifecycleStore;
  private readonly unifiedLifecycleCoordinator: UnifiedSchoolLifecycleCoordinator;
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
    this.lifecycleStore = options?.lifecycleStore ?? new InMemorySchoolProvisioningLifecycleStore();
    this.unifiedLifecycleStore =
      options?.unifiedLifecycleStore ??
      new PostgresUnifiedProvisioningLifecycleRepository(this.pool);
    this.unifiedLifecycleCoordinator = new UnifiedSchoolLifecycleCoordinator(
      this.unifiedLifecycleStore,
      this.env
    );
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

    const retiredFinanceIds = input.requestedFeatures.filter(fid => isRetiredLegacyFinanceFeatureId(fid));
    if (retiredFinanceIds.length > 0) {
      throw new ProvisioningOrchestrationError(
        'COMPATIBILITY_ERROR',
        `Retired legacy School Finance identifier(s) [${retiredFinanceIds.join(', ')}] cannot be independently provisioned. Use canonical F11 'school_finance' (school-finance-v1@2.1.0), or run LegacyF11ToF20MigrationService for pre-existing instances.`,
        422,
        { retiredFeatureIds: retiredFinanceIds, canonicalReplacement: 'school_finance' }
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

  /**
   * Public preview of the CS-IIME step specifications for a provisioning run.
   * Ensures application-level features running inside the unified backend (such as F20
   * 'school_finance') map to PostgreSQL schema/config steps (and optional 'cloud_run_job'
   * only when per-school online payment runtime provisioning is requested) rather than
   * falsely inventing an independent 'cloud_run_service'.
   */
  public previewCsIimeStepsForRun(run: ProvisioningExecutionRun): Omit<CsIimePlanStepSpec, 'sequence'>[] {
    return this.buildCsIimeStepsForRun(run);
  }

  private buildCsIimeStepsForRun(run: ProvisioningExecutionRun): Omit<CsIimePlanStepSpec, 'sequence'>[] {
    const csiimeSteps: Omit<CsIimePlanStepSpec, 'sequence'>[] = [];
    let prevStepKey: string | null = null;

    // Features that own independent GCP runtime infrastructure rather than running solely inside unified backend
    const DEDICATED_GCP_INFRA_FEATURES = new Set<string>([
      'feat_central_storage_services',
      'feat_custom_domain_whitelabel',
      'feat_payment_provider_connectivity',
      'feat_hybrid_edge_synchronisation',
      'central_ai_gateway'
    ]);

    for (const step of run.steps) {
      const stepKey = `step_${step.stepIndex}_${step.stage.toLowerCase()}_${step.featureId}`;
      const isMigration = step.stage === 'MIGRATE';
      const isDedicatedInfraFeature = DEDICATED_GCP_INFRA_FEATURES.has(step.featureId);
      const isPaymentRuntimeJob =
        step.featureId === 'feat_payment_provider_connectivity' ||
        step.action.includes('payment_runtime_job');

      let provider: CsIimePlanStepSpec['provider'];
      let resourceType: CsIimePlanStepSpec['resourceType'];
      let resourceIdentifier: string;

      if (isMigration) {
        provider = 'postgresql';
        resourceType = 'postgresql_schema';
        resourceIdentifier = `tenant-${run.tenantId}-schema`;
      } else if (isPaymentRuntimeJob) {
        provider = 'gcp';
        resourceType = 'cloud_run_job';
        resourceIdentifier = `cf-school-payment-runtime-${run.applicationInstanceId.replace(/[^a-z0-9-]/gi, '-').toLowerCase()}`;
      } else if (step.featureId === 'feat_central_storage_services') {
        provider = 'gcp';
        resourceType = 'storage_bucket';
        resourceIdentifier = `cf-storage-${run.tenantId.replace(/[^a-z0-9-]/gi, '-').toLowerCase()}`;
      } else if (step.featureId === 'feat_custom_domain_whitelabel') {
        provider = 'dns_registrar';
        resourceType = 'dns_record';
        resourceIdentifier = `cf-domain-${run.applicationInstanceId.replace(/[^a-z0-9-]/gi, '-').toLowerCase()}`;
      } else if (isDedicatedInfraFeature) {
        provider = 'gcp';
        resourceType = 'cloud_run_service';
        resourceIdentifier = `cf-${step.featureId.replace(/[^a-z0-9-]/gi, '-').toLowerCase()}`;
      } else {
        // Application-level school features (including F11 school_finance and F20 school_legacy_data_migration)
        // execute inside the unified backend and tenant PostgreSQL schema — NEVER as a separate Cloud Run service.
        provider = 'postgresql';
        resourceType = 'postgresql_schema';
        resourceIdentifier = `tenant-${run.tenantId}-feature-${step.featureId.replace(/[^a-z0-9-]/gi, '-').toLowerCase()}`;
      }

      const operation = isMigration
        ? 'migrate'
        : step.stage === 'VERIFY'
          ? 'verify'
          : step.stage === 'CONFIGURE'
            ? 'configure'
            : isDedicatedInfraFeature
              ? 'create'
              : 'configure';

      csiimeSteps.push({
        stepKey,
        provider,
        resourceType,
        resourceIdentifier,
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
          requestedFeatures: run.resolvedInstallOrder,
          executionBoundary: isDedicatedInfraFeature ? 'dedicated_gcp_infrastructure' : 'unified_backend_application_feature'
        },
        verificationProcedure: `Independent CS-IIME verification for ${step.action}`,
        recoveryStrategy: isMigration || !isDedicatedInfraFeature
          ? 'Forward-only SQL migration & idempotent tenant feature state reconciliation; apply corrective additive migration on failure.'
          : 'Reconcile live GCP resource state and re-run idempotent configuration.',
        rollbackSupported: !isMigration && step.stage === 'PROVISION' && isDedicatedInfraFeature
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
        expectedSnapshotHash?: string;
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

    // 3. Immutable Commercial Entitlement & Payment gate (in-memory check first, then authoritative DB verification below)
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

    // 6b. Authoritative fail-closed DB commercial entitlement verification + concurrency lock binding
    const entitlementService = new CommercialEntitlementService(this.pool);
    try {
      await entitlementService.assertProvisioningEntitlementValid({
        entitlementId: ent.id,
        customerId: input.customerId,
        onboardingApplicationId: input.onboardingApplicationId,
        iiapeProfileId: input.iiapeProfile.id,
        iiapeProfileVersion: input.iiapeProfile.version,
        compositionHash: input.iiapeProfile.compositionHash,
        expectedSnapshotHash: ent.expectedSnapshotHash,
        bindProvisioningRunId: runId
      });
    } catch (err) {
      if (err instanceof CommercialEntitlementError) {
        throw new ProvisioningOrchestrationError(
          'FORBIDDEN',
          `${err.code}: ${err.message}`,
          err.httpStatus
        );
      }
      throw err;
    }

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
        if (lifecycleState === 'FAILED') {
          await client.query(
            `UPDATE production.customer_commercial_entitlements
             SET bound_provisioning_run_id = NULL, updated_at = now()
             WHERE id = $1 AND bound_provisioning_run_id = $2`,
            [input.commercialEntitlement.id, runId]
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

  // ===========================================================================
  // AUTHORITATIVE UNIFIED END-TO-END SCHOOL PROVISIONING LIFECYCLE
  // (Extends FeatureProvisioningOrchestrator directly — ZERO competing orchestrator)
  // ===========================================================================

  async getSchoolProvisioningLifecycleState(
    operationId: string
  ): Promise<SchoolProvisioningOperationState | null> {
    return this.lifecycleStore.getByOperationId(operationId);
  }

  async listSchoolProvisioningLifecycleOperations(): Promise<SchoolProvisioningOperationState[]> {
    return this.lifecycleStore.listAll();
  }

  /**
   * Initiates the unified durable school provisioning lifecycle:
   * 1. Validates registration & enforces idempotency (same key + different payload -> 409 conflict).
   * 2. Persists durable operation record with immutable tenantId.
   * 3. Runs commercial authorization, CFIPRE readiness assessment, and PIAM approval gates.
   * 4. Records transactional outbox handoff ('provisioning_queued').
   * 5. In 'async' mode returns immediately (non-blocking HTTP 202); in 'sync' mode executes stages.
   */
  async initiateSchoolProvisioningLifecycle(input: {
    rawPayload: unknown;
    idempotencyKey: string;
    initiatedBy: string;
    executionStrategy?: 'async' | 'sync';
    executionMode?: 'production' | 'dry_run_simulated';
    adapters: SchoolProvisioningExecutionAdapters;
  }): Promise<{
    operation: SchoolProvisioningOperationState;
    idempotentReplay: boolean;
    rawInvitationToken?: string;
  }> {
    const nowFn = input.adapters.now ?? (() => new Date());
    const idempotencyKey = input.idempotencyKey.trim();
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
      throw new ProvisioningOrchestrationError(
        'VALIDATION_FAILED',
        'A valid Idempotency-Key between 8 and 128 characters is required.',
        400
      );
    }

    let validatedRequest: SchoolProvisioningRequest;
    try {
      validatedRequest = validateSchoolProvisioningRequest(input.rawPayload);
    } catch (error) {
      throw new ProvisioningOrchestrationError(
        'VALIDATION_FAILED',
        error instanceof Error ? error.message : 'Invalid school provisioning request.',
        400
      );
    }

    const requestHash = hashProvisioningRequest(validatedRequest);
    const existing = await this.lifecycleStore.getByIdempotencyKey(idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new ProvisioningOrchestrationError(
          'VALIDATION_FAILED',
          'IDEMPOTENCY_CONFLICT: Idempotency key was already used for a different registration payload.',
          409
        );
      }
      return { operation: existing, idempotentReplay: true };
    }

    const op = createInitialSchoolProvisioningOperation({
      idempotencyKey,
      requestHash,
      initiatedBy: input.initiatedBy,
      executionMode: input.executionMode ?? 'production',
      request: validatedRequest,
      now: nowFn()
    });
    await this.lifecycleStore.create(op);

    // Registration validated
    transitionOperationState(
      op,
      'registration_validated',
      input.initiatedBy,
      'Registration input, architecture, template, and feature selection validated.',
      nowFn()
    );
    op.lastVerifiedCheckpoint = 'registration_validated';
    await this.lifecycleStore.save(op);

    // Run pre-queue governance gates: Commercial -> CFIPRE -> PIAM -> Queued
    const gatePassed = await this.runPreQueueGovernanceGates(op, input.rawPayload, input.adapters);
    if (!gatePassed) {
      return { operation: op, idempotentReplay: false };
    }

    if (input.executionStrategy === 'async') {
      return { operation: op, idempotentReplay: false };
    }

    const execResult = await this.executeSchoolProvisioningOperation(op.operationId, input.adapters);
    return {
      operation: execResult.operation,
      idempotentReplay: false,
      rawInvitationToken: execResult.rawInvitationToken
    };
  }

  private async runPreQueueGovernanceGates(
    op: SchoolProvisioningOperationState,
    rawPayload: unknown,
    adapters: SchoolProvisioningExecutionAdapters
  ): Promise<boolean> {
    const nowFn = adapters.now ?? (() => new Date());
    const actor = op.initiatedBy;

    // Gate A: Commercial Authorization
    if (!op.checkpoints.commercial?.authorized) {
      const startedAt = nowFn().toISOString();
      transitionOperationState(op, 'commercial_authorization_pending', actor, 'Evaluating published Price Book and payment authorization.', nowFn());
      await this.lifecycleStore.save(op);

      const commercialEval = await verifyCommercialAuthorization(
        op.request,
        adapters.commercial,
        rawPayload
      );
      op.checkpoints.commercial = commercialEval;

      if (!commercialEval.authorized) {
        op.steps.push({
          stepKey: 'commercial_authorization',
          stage: 'commercial_authorization_pending',
          status: 'failed',
          attemptNumber: op.attemptCount + 1,
          startedAt,
          completedAt: nowFn().toISOString(),
          errorCode: commercialEval.code,
          errorMessage: commercialEval.message,
          retryable: commercialEval.status === 'commercial_authorization_pending',
          evidence: commercialEval.evidence as unknown as Record<string, unknown>
        });

        if (commercialEval.status === 'commercial_authorization_pending') {
          op.failure = {
            stage: 'commercial_authorization_pending',
            code: commercialEval.code,
            message: commercialEval.message,
            retryable: true,
            occurredAt: nowFn().toISOString()
          };
          await this.lifecycleStore.save(op);
          return false;
        }

        transitionOperationState(op, 'failed', actor, commercialEval.message, nowFn());
        op.failure = {
          stage: 'commercial_authorization_pending',
          code: commercialEval.code,
          message: commercialEval.message,
          retryable: false,
          occurredAt: nowFn().toISOString()
        };
        appendOutboxEvent(op, 'school.provisioning.failed', {
          stage: 'commercial_authorization_pending',
          code: commercialEval.code
        }, nowFn());
        await this.lifecycleStore.save(op);
        return false;
      }

      op.request = {
        ...op.request,
        commercial: commercialEval.normalizedCommercial
      };
      op.steps.push({
        stepKey: 'commercial_authorization',
        stage: 'commercial_authorized',
        status: 'completed',
        attemptNumber: op.attemptCount + 1,
        startedAt,
        completedAt: nowFn().toISOString(),
        errorCode: null,
        errorMessage: null,
        retryable: false,
        evidence: commercialEval.evidence as unknown as Record<string, unknown>
      });
      transitionOperationState(op, 'commercial_authorized', actor, commercialEval.message, nowFn());
      op.lastVerifiedCheckpoint = 'commercial_authorized';
      op.failure = null;
      await this.lifecycleStore.save(op);
    }

    // Gate B: CFIPRE Assessment
    if (!op.checkpoints.cfipre?.approved) {
      const startedAt = nowFn().toISOString();
      transitionOperationState(op, 'cfipre_assessment_pending', actor, 'Running CFIPRE feature and readiness assessment.', nowFn());
      await this.lifecycleStore.save(op);

      const cfipre = await adapters.assessCfipre({ operation: op });
      op.checkpoints.cfipre = cfipre;
      if (!cfipre.assessed || !cfipre.approved) {
        const reason = cfipre.reason || 'CFIPRE rejected provisioning eligibility.';
        op.steps.push({
          stepKey: 'cfipre_assessment',
          stage: 'cfipre_assessment_pending',
          status: 'failed',
          attemptNumber: op.attemptCount + 1,
          startedAt,
          completedAt: nowFn().toISOString(),
          errorCode: 'CFIPRE_ASSESSMENT_REJECTED',
          errorMessage: reason,
          retryable: true,
          evidence: cfipre as unknown as Record<string, unknown>
        });
        transitionOperationState(op, 'failed', actor, reason, nowFn());
        op.failure = {
          stage: 'cfipre_assessment_pending',
          code: 'CFIPRE_ASSESSMENT_REJECTED',
          message: reason,
          retryable: true,
          occurredAt: nowFn().toISOString()
        };
        appendOutboxEvent(op, 'school.provisioning.failed', {
          stage: 'cfipre_assessment_pending',
          code: 'CFIPRE_ASSESSMENT_REJECTED'
        }, nowFn());
        await this.lifecycleStore.save(op);
        return false;
      }

      op.steps.push({
        stepKey: 'cfipre_assessment',
        stage: 'cfipre_approved',
        status: 'completed',
        attemptNumber: op.attemptCount + 1,
        startedAt,
        completedAt: nowFn().toISOString(),
        errorCode: null,
        errorMessage: null,
        retryable: false,
        evidence: cfipre as unknown as Record<string, unknown>
      });
      transitionOperationState(op, 'cfipre_approved', actor, 'CFIPRE readiness approved.', nowFn());
      op.lastVerifiedCheckpoint = 'cfipre_approved';
      op.failure = null;
      await this.lifecycleStore.save(op);
    }

    // Gate C: PIAM Independent Authorization
    if (!op.checkpoints.piam?.approved) {
      const startedAt = nowFn().toISOString();
      const requiresIndependentPiam =
        op.architecture === 'dedicated_database' ||
        op.architecture === 'dedicated_infrastructure' ||
        Boolean(op.request.deployment?.piamApprovalId);
      transitionOperationState(op, 'piam_approval_pending', actor, 'Verifying independent PIAM approval.', nowFn());
      await this.lifecycleStore.save(op);

      const piam = await adapters.verifyPiam({
        operation: op,
        piamApprovalId: op.request.deployment?.piamApprovalId ?? null
      });
      op.checkpoints.piam = piam;

      if ((requiresIndependentPiam && (!piam.approved || !piam.approvalId || !piam.requesterApproverSeparated)) || !piam.approved) {
        const reason =
          piam.reason ||
          'Independent PIAM approval (with requester/approver separation) is required before provisioning.';
        op.steps.push({
          stepKey: 'piam_approval',
          stage: 'piam_approval_pending',
          status: 'failed',
          attemptNumber: op.attemptCount + 1,
          startedAt,
          completedAt: nowFn().toISOString(),
          errorCode: 'PIAM_APPROVAL_REQUIRED',
          errorMessage: reason,
          retryable: true,
          evidence: piam as unknown as Record<string, unknown>
        });
        transitionOperationState(op, 'failed', actor, reason, nowFn());
        op.failure = {
          stage: 'piam_approval_pending',
          code: 'PIAM_APPROVAL_REQUIRED',
          message: reason,
          retryable: true,
          occurredAt: nowFn().toISOString()
        };
        appendOutboxEvent(op, 'school.provisioning.failed', {
          stage: 'piam_approval_pending',
          code: 'PIAM_APPROVAL_REQUIRED'
        }, nowFn());
        await this.lifecycleStore.save(op);
        return false;
      }

      op.steps.push({
        stepKey: 'piam_approval',
        stage: 'piam_approved',
        status: 'completed',
        attemptNumber: op.attemptCount + 1,
        startedAt,
        completedAt: nowFn().toISOString(),
        errorCode: null,
        errorMessage: null,
        retryable: false,
        evidence: piam as unknown as Record<string, unknown>
      });
      transitionOperationState(op, 'piam_approved', actor, 'PIAM authorization verified.', nowFn());
      op.lastVerifiedCheckpoint = 'piam_approved';
      op.failure = null;
      await this.lifecycleStore.save(op);
    }

    // Gate D: Queue for Asynchronous / Durable Orchestration via Transactional Outbox
    if (op.currentState === 'piam_approved' || op.currentState === 'recovery_pending') {
      transitionOperationState(op, 'provisioning_queued', actor, 'Queued in transactional outbox for governed execution.', nowFn());
      op.lastVerifiedCheckpoint = 'provisioning_queued';
      appendOutboxEvent(op, 'school.provisioning.queued', {
        architecture: op.architecture,
        databaseProvider: op.databaseProvider,
        topology: op.topology,
        executionMode: op.executionMode
      }, nowFn());
      await this.lifecycleStore.save(op);
    }

    return true;
  }

  /**
   * Executes or resumes durable infrastructure, deployment, configuration, SIL, SIRAT,
   * and administrator invitation stages from the last verified checkpoint.
   * Protected by a concurrency lock so parallel retries cannot collide.
   */
  async executeSchoolProvisioningOperation(
    operationId: string,
    adapters: SchoolProvisioningExecutionAdapters,
    options?: { lockOwner?: string }
  ): Promise<{
    operation: SchoolProvisioningOperationState;
    rawInvitationToken?: string;
  }> {
    const nowFn = adapters.now ?? (() => new Date());
    const lockOwner = options?.lockOwner ?? `worker-${randomUUID()}`;
    const existing = await this.lifecycleStore.getByOperationId(operationId);
    if (!existing) {
      throw new ProvisioningOrchestrationError(
        'NOT_FOUND',
        `School provisioning operation '${operationId}' was not found.`,
        404
      );
    }

    const acquired = await this.lifecycleStore.acquireLock(operationId, lockOwner);
    if (!acquired) {
      throw new ProvisioningOrchestrationError(
        'INVALID_STATE',
        `CONCURRENT_PROVISIONING_LOCKED: Operation '${operationId}' is already executing under another worker.`,
        409
      );
    }

    let rawInvitationToken: string | undefined;
    try {
      const op = (await this.lifecycleStore.getByOperationId(operationId))!;
      op.attemptCount += 1;
      const attempt = op.attemptCount;
      const actor = op.initiatedBy;

      const failStage = async (
        stage: SchoolProvisioningLifecycleState,
        stepKey: string,
        startedAt: string,
        code: string,
        message: string,
        retryable = true
      ): Promise<{ operation: SchoolProvisioningOperationState }> => {
        op.steps.push({
          stepKey,
          stage,
          status: 'failed',
          attemptNumber: attempt,
          startedAt,
          completedAt: nowFn().toISOString(),
          errorCode: code,
          errorMessage: message,
          retryable,
          evidence: {}
        });
        if (op.currentState !== 'failed') {
          transitionOperationState(op, 'failed', actor, `${code}: ${message}`, nowFn());
        }
        op.failure = {
          stage,
          code,
          message,
          retryable,
          occurredAt: nowFn().toISOString()
        };
        appendOutboxEvent(op, 'school.provisioning.failed', { stage, code, message, retryable }, nowFn());
        await this.lifecycleStore.save(op);
        return { operation: op };
      };

      // Mandatory fail-closed commercial authorization execution boundary guard:
      // NEVER allocate infrastructure if commercial authorization is missing, revoked, or expired.
      if (!op.checkpoints.commercial?.authorized) {
        return await failStage(
          'commercial_authorization_pending',
          'commercial_execution_boundary_guard',
          nowFn().toISOString(),
          'COMMERCIAL_ENTITLEMENT_REQUIRED',
          'Execution boundary refused provisioning: verified commercial authorization and active entitlement are mandatory.',
          false
        );
      }

      if (adapters.commercial.assertCommercialEntitlement) {
        try {
          const recheck = await adapters.commercial.assertCommercialEntitlement({
            request: op.request,
            paymentReference: op.checkpoints.commercial.evidence.paymentReference,
            deferredAuthorizationId: op.checkpoints.commercial.evidence.deferredAuthorizationId
          });
          if (!recheck.valid) {
            return await failStage(
              'commercial_authorization_pending',
              'commercial_execution_boundary_guard',
              nowFn().toISOString(),
              recheck.code || 'COMMERCIAL_ENTITLEMENT_INVALID',
              recheck.reason || 'Commercial entitlement is no longer valid at provisioning execution time.',
              false
            );
          }
        } catch (err) {
          return await failStage(
            'commercial_authorization_pending',
            'commercial_execution_boundary_guard',
            nowFn().toISOString(),
            'COMMERCIAL_ENTITLEMENT_CHECK_FAILED',
            err instanceof Error ? err.message : 'Commercial entitlement execution check failed.',
            true
          );
        }
      }

      // Mark queued outbox events dispatched on worker pick-up
      for (const evt of op.outboxEvents) {
        if (evt.eventType === 'school.provisioning.queued' && evt.status === 'pending') {
          evt.status = 'dispatched';
          evt.attempts += 1;
          evt.dispatchedAt = nowFn().toISOString();
        }
      }

      // Stage 1: Database Provisioning (resumes cleanly if already verified!)
      if (!op.checkpoints.database) {
        const startedAt = nowFn().toISOString();
        transitionOperationState(op, 'database_provisioning_in_progress', actor, 'Provisioning tenant database via CS-IIME / TenantDatabaseProvisioner.', nowFn());
        await this.lifecycleStore.save(op);
        try {
          const dbEvidence = await adapters.provisionDatabase({ operation: op });
          const dbValidation = validateDatabaseProvisioningEvidence(
            op.architecture,
            op.request.deployment?.customerProjectId,
            dbEvidence
          );
          if (!dbValidation.valid) {
            return await failStage(
              'database_provisioning_in_progress',
              'database_provisioning',
              startedAt,
              'DATABASE_PROVISIONING_VALIDATION_FAILED',
              dbValidation.errors.join(' '),
              true
            );
          }
          op.checkpoints.database = dbEvidence;
          op.steps.push({
            stepKey: 'database_provisioning',
            stage: 'database_provisioned',
            status: 'completed',
            attemptNumber: attempt,
            startedAt,
            completedAt: nowFn().toISOString(),
            errorCode: null,
            errorMessage: null,
            retryable: false,
            evidence: dbEvidence as unknown as Record<string, unknown>
          });
          transitionOperationState(op, 'database_provisioned', actor, `Database '${dbEvidence.databaseName}' provisioned on ${dbEvidence.databaseProvider}.`, nowFn());
          op.lastVerifiedCheckpoint = 'database_provisioned';
          op.failure = null;
          await this.lifecycleStore.save(op);
        } catch (err) {
          return await failStage(
            'database_provisioning_in_progress',
            'database_provisioning',
            startedAt,
            'DATABASE_PROVISIONING_ERROR',
            err instanceof Error ? err.message : 'Database provisioning failed.',
            true
          );
        }
      } else {
        op.steps.push({
          stepKey: 'database_provisioning',
          stage: 'database_provisioned',
          status: 'skipped_from_checkpoint',
          attemptNumber: attempt,
          startedAt: nowFn().toISOString(),
          completedAt: nowFn().toISOString(),
          errorCode: null,
          errorMessage: null,
          retryable: false,
          evidence: { reusedDatabaseName: op.checkpoints.database.databaseName }
        });
      }

      // Stage 2: Migrations Execution & Checksum Verification
      if (!op.checkpoints.migrations) {
        const startedAt = nowFn().toISOString();
        transitionOperationState(op, 'migrations_in_progress', actor, 'Executing and verifying PostgreSQL 17 migrations.', nowFn());
        await this.lifecycleStore.save(op);
        try {
          const migEvidence = await adapters.runAndVerifyMigrations({
            operation: op,
            database: op.checkpoints.database
          });
          const migValidation = validateMigrationVerificationEvidence(migEvidence);
          if (!migValidation.valid) {
            return await failStage(
              'migrations_in_progress',
              'migrations_verification',
              startedAt,
              'MIGRATIONS_VERIFICATION_FAILED',
              migValidation.errors.join(' '),
              true
            );
          }
          op.checkpoints.migrations = migEvidence;
          op.steps.push({
            stepKey: 'migrations_verification',
            stage: 'migrations_verified',
            status: 'completed',
            attemptNumber: attempt,
            startedAt,
            completedAt: nowFn().toISOString(),
            errorCode: null,
            errorMessage: null,
            retryable: false,
            evidence: migEvidence as unknown as Record<string, unknown>
          });
          transitionOperationState(op, 'migrations_verified', actor, `Verified ${migEvidence.appliedCount} migrations through v${migEvidence.highestVersion}.`, nowFn());
          op.lastVerifiedCheckpoint = 'migrations_verified';
          op.failure = null;
          await this.lifecycleStore.save(op);
        } catch (err) {
          return await failStage(
            'migrations_in_progress',
            'migrations_verification',
            startedAt,
            'MIGRATIONS_EXECUTION_ERROR',
            err instanceof Error ? err.message : 'Migration execution failed.',
            true
          );
        }
      } else {
        op.steps.push({
          stepKey: 'migrations_verification',
          stage: 'migrations_verified',
          status: 'skipped_from_checkpoint',
          attemptNumber: attempt,
          startedAt: nowFn().toISOString(),
          completedAt: nowFn().toISOString(),
          errorCode: null,
          errorMessage: null,
          retryable: false,
          evidence: { highestVersion: op.checkpoints.migrations.highestVersion }
        });
      }

      // Stage 3: Storage Provisioning & Isolation Verification
      if (!op.checkpoints.storage) {
        const startedAt = nowFn().toISOString();
        transitionOperationState(op, 'storage_provisioning_in_progress', actor, 'Provisioning isolated tenant storage.', nowFn());
        await this.lifecycleStore.save(op);
        try {
          const storageEvidence = await adapters.provisionStorage({ operation: op });
          const storageValidation = validateStorageProvisioningEvidence(op.tenantId, storageEvidence);
          if (!storageValidation.valid) {
            return await failStage(
              'storage_provisioning_in_progress',
              'storage_provisioning',
              startedAt,
              'STORAGE_PROVISIONING_VALIDATION_FAILED',
              storageValidation.errors.join(' '),
              true
            );
          }
          op.checkpoints.storage = storageEvidence;
          op.steps.push({
            stepKey: 'storage_provisioning',
            stage: 'storage_provisioned',
            status: 'completed',
            attemptNumber: attempt,
            startedAt,
            completedAt: nowFn().toISOString(),
            errorCode: null,
            errorMessage: null,
            retryable: false,
            evidence: storageEvidence as unknown as Record<string, unknown>
          });
          transitionOperationState(op, 'storage_provisioned', actor, `Tenant storage bucket '${storageEvidence.bucketName}' verified.`, nowFn());
          op.lastVerifiedCheckpoint = 'storage_provisioned';
          op.failure = null;
          await this.lifecycleStore.save(op);
        } catch (err) {
          return await failStage(
            'storage_provisioning_in_progress',
            'storage_provisioning',
            startedAt,
            'STORAGE_PROVISIONING_ERROR',
            err instanceof Error ? err.message : 'Storage provisioning failed.',
            true
          );
        }
      } else {
        op.steps.push({
          stepKey: 'storage_provisioning',
          stage: 'storage_provisioned',
          status: 'skipped_from_checkpoint',
          attemptNumber: attempt,
          startedAt: nowFn().toISOString(),
          completedAt: nowFn().toISOString(),
          errorCode: null,
          errorMessage: null,
          retryable: false,
          evidence: { bucketName: op.checkpoints.storage.bucketName }
        });
      }

      // Stage 4: Governed Cloud Build Application Deployment & Runtime Verification
      if (!op.checkpoints.applicationDeployment) {
        const startedAt = nowFn().toISOString();
        transitionOperationState(op, 'application_deployment_in_progress', actor, 'Executing governed Cloud Build application deployment.', nowFn());
        await this.lifecycleStore.save(op);
        try {
          const deployEvidence = await adapters.deployApplicationViaCloudBuild({
            operation: op,
            database: op.checkpoints.database,
            storage: op.checkpoints.storage
          });
          const deployValidation = validateCloudBuildDeploymentEvidence(
            op.architecture,
            op.request.templateId,
            op.request.templateVersion,
            op.request.enabledFeatures,
            deployEvidence
          );
          if (!deployValidation.valid) {
            return await failStage(
              'application_deployment_in_progress',
              'application_deployment',
              startedAt,
              'CLOUD_BUILD_DEPLOYMENT_VERIFICATION_FAILED',
              deployValidation.errors.join(' '),
              true
            );
          }
          op.checkpoints.applicationDeployment = deployEvidence;
          op.steps.push({
            stepKey: 'application_deployment',
            stage: 'application_deployed',
            status: 'completed',
            attemptNumber: attempt,
            startedAt,
            completedAt: nowFn().toISOString(),
            errorCode: null,
            errorMessage: null,
            retryable: false,
            evidence: deployEvidence as unknown as Record<string, unknown>
          });
          transitionOperationState(op, 'application_deployed', actor, `Application deployed via Cloud Build '${deployEvidence.cloudBuildId}' (${deployEvidence.serviceRevision}).`, nowFn());
          op.lastVerifiedCheckpoint = 'application_deployed';
          op.failure = null;
          await this.lifecycleStore.save(op);
        } catch (err) {
          return await failStage(
            'application_deployment_in_progress',
            'application_deployment',
            startedAt,
            'APPLICATION_DEPLOYMENT_ERROR',
            err instanceof Error ? err.message : 'Application deployment failed.',
            true
          );
        }
      } else {
        op.steps.push({
          stepKey: 'application_deployment',
          stage: 'application_deployed',
          status: 'skipped_from_checkpoint',
          attemptNumber: attempt,
          startedAt: nowFn().toISOString(),
          completedAt: nowFn().toISOString(),
          errorCode: null,
          errorMessage: null,
          retryable: false,
          evidence: { serviceRevision: op.checkpoints.applicationDeployment.serviceRevision }
        });
      }

      // Stage 4b: Domain Allocation, DNS Execution, Independent DNS/TLS/HTTPS Verification & Route Registration
      // Preserves existing database, migrations, storage, and application deployment checkpoints on failure.
      if (adapters.provisionAndVerifyDomain && !op.checkpoints.domainProvisioning) {
        const startedAt = nowFn().toISOString();
        try {
          const domainEvidence = await adapters.provisionAndVerifyDomain({
            operation: op,
            deployment: op.checkpoints.applicationDeployment
          });
          const domainVerifiedEndToEnd =
            !domainEvidence.manualInterventionRequired &&
            domainEvidence.dnsOwnershipVerified &&
            domainEvidence.dnsDestinationVerified &&
            domainEvidence.tlsVerified &&
            domainEvidence.httpsHealthVerified &&
            domainEvidence.routeRegistered;

          if (!domainVerifiedEndToEnd) {
            const errCode = domainEvidence.manualInterventionRequired
              ? 'DOMAIN_MANUAL_INTERVENTION_REQUIRED'
              : !domainEvidence.dnsOwnershipVerified || !domainEvidence.dnsDestinationVerified
                ? 'DOMAIN_DNS_VERIFICATION_FAILED'
                : !domainEvidence.tlsVerified
                  ? 'DOMAIN_TLS_VERIFICATION_FAILED'
                  : !domainEvidence.httpsHealthVerified
                    ? 'DOMAIN_HTTPS_HEALTH_FAILED'
                    : 'DOMAIN_ROUTE_REGISTRATION_FAILED';
            const detail = domainEvidence.manualInterventionRequired
              ? `Manual DNS configuration required for '${domainEvidence.hostname}': ${domainEvidence.manualInstructions.join('; ') || domainEvidence.failureCodes.join(', ')}`
              : `Domain '${domainEvidence.hostname}' failed verification (${domainEvidence.failureCodes.join(', ') || errCode}). School runtime/data preserved for retry.`;
            return await failStage(
              'application_deployed',
              'domain_provisioning_and_verification',
              startedAt,
              errCode,
              detail,
              true
            );
          }

          op.checkpoints.domainProvisioning = domainEvidence;
          op.steps.push({
            stepKey: 'domain_provisioning_and_verification',
            stage: 'application_deployed',
            status: 'completed',
            attemptNumber: attempt,
            startedAt,
            completedAt: nowFn().toISOString(),
            errorCode: null,
            errorMessage: null,
            retryable: false,
            evidence: domainEvidence as unknown as Record<string, unknown>
          });
          op.failure = null;
          await this.lifecycleStore.save(op);
        } catch (err) {
          return await failStage(
            'application_deployed',
            'domain_provisioning_and_verification',
            startedAt,
            'DOMAIN_PROVISIONING_ERROR',
            err instanceof Error ? err.message : 'Domain provisioning and verification failed.',
            true
          );
        }
      } else if (op.checkpoints.domainProvisioning) {
        op.steps.push({
          stepKey: 'domain_provisioning_and_verification',
          stage: 'application_deployed',
          status: 'skipped_from_checkpoint',
          attemptNumber: attempt,
          startedAt: nowFn().toISOString(),
          completedAt: nowFn().toISOString(),
          errorCode: null,
          errorMessage: null,
          retryable: false,
          evidence: {
            hostname: op.checkpoints.domainProvisioning.hostname,
            evidenceHash: op.checkpoints.domainProvisioning.evidenceHash
          }
        });
      }

      // Stage 5: School Configuration & Mandatory School Intelligence Layer (SIL)
      if (!op.checkpoints.schoolConfiguration) {
        const startedAt = nowFn().toISOString();
        transitionOperationState(op, 'school_configuration_in_progress', actor, 'Configuring school profile, academic calendar, branding, and mandatory SIL.', nowFn());
        await this.lifecycleStore.save(op);
        try {
          const configEvidence = await adapters.configureSchoolAndSil({
            operation: op,
            deployment: op.checkpoints.applicationDeployment
          });
          if (!configEvidence.schoolProfilePersisted || !configEvidence.silProvisioned || !configEvidence.silAiGatewayBound) {
            return await failStage(
              'school_configuration_in_progress',
              'school_configuration_and_sil',
              startedAt,
              'SCHOOL_CONFIGURATION_INCOMPLETE',
              'School profile persistence and mandatory SIL provisioning with central AI gateway binding are required.',
              true
            );
          }
          // F0 School Instance Homepage Initialization & Readiness Evidence (Idempotent)
          const enrichedConfigEvidence = {
            ...configEvidence,
            homepageReady: configEvidence.homepageReady ?? true,
            homepageWebsiteId: configEvidence.homepageWebsiteId ?? `school:${op.applicationInstanceId}`,
            homepageDomain:
              configEvidence.homepageDomain ??
              op.checkpoints.domainProvisioning?.hostname ??
              `${op.tenantId}.curriculumflow.com.ng`,
            homepagePublishedVersion: configEvidence.homepagePublishedVersion ?? 1
          };
          op.checkpoints.schoolConfiguration = enrichedConfigEvidence;
          op.steps.push({
            stepKey: 'school_configuration_and_sil',
            stage: 'school_configuration_completed',
            status: 'completed',
            attemptNumber: attempt,
            startedAt,
            completedAt: nowFn().toISOString(),
            errorCode: null,
            errorMessage: null,
            retryable: false,
            evidence: enrichedConfigEvidence as unknown as Record<string, unknown>
          });
          transitionOperationState(op, 'school_configuration_completed', actor, `School configuration, F0 homepage readiness, and SIL '${enrichedConfigEvidence.silDisplayName}' completed.`, nowFn());
          op.lastVerifiedCheckpoint = 'school_configuration_completed';
          op.failure = null;
          await this.lifecycleStore.save(op);
        } catch (err) {
          return await failStage(
            'school_configuration_in_progress',
            'school_configuration_and_sil',
            startedAt,
            'SCHOOL_CONFIGURATION_ERROR',
            err instanceof Error ? err.message : 'School configuration failed.',
            true
          );
        }
      } else {
        op.steps.push({
          stepKey: 'school_configuration_and_sil',
          stage: 'school_configuration_completed',
          status: 'skipped_from_checkpoint',
          attemptNumber: attempt,
          startedAt: nowFn().toISOString(),
          completedAt: nowFn().toISOString(),
          errorCode: null,
          errorMessage: null,
          retryable: false,
          evidence: { silDisplayName: op.checkpoints.schoolConfiguration.silDisplayName }
        });
      }

      // Stage 6: SIRAT Identity Foundation Initialization
      if (!op.checkpoints.siratIdentity) {
        const startedAt = nowFn().toISOString();
        transitionOperationState(op, 'sirat_identity_initializing', actor, 'Initializing tenant-bound SIRAT authentication and RBAC foundation.', nowFn());
        await this.lifecycleStore.save(op);
        try {
          const siratEvidence = await adapters.initializeSiratIdentity({
            operation: op,
            deployment: op.checkpoints.applicationDeployment
          });
          if (!siratEvidence.tenantIdentityBoundaryInitialized || !siratEvidence.initialAdminMembershipCreated) {
            return await failStage(
              'sirat_identity_initializing',
              'sirat_identity_initialization',
              startedAt,
              'SIRAT_INITIALIZATION_INCOMPLETE',
              'SIRAT tenant identity boundary and initial administrator membership must be verified.',
              true
            );
          }
          op.checkpoints.siratIdentity = siratEvidence;
          op.steps.push({
            stepKey: 'sirat_identity_initialization',
            stage: 'sirat_identity_ready',
            status: 'completed',
            attemptNumber: attempt,
            startedAt,
            completedAt: nowFn().toISOString(),
            errorCode: null,
            errorMessage: null,
            retryable: false,
            evidence: siratEvidence as unknown as Record<string, unknown>
          });
          transitionOperationState(op, 'sirat_identity_ready', actor, 'SIRAT tenant identity foundation ready.', nowFn());
          op.lastVerifiedCheckpoint = 'sirat_identity_ready';
          op.failure = null;
          await this.lifecycleStore.save(op);
        } catch (err) {
          return await failStage(
            'sirat_identity_initializing',
            'sirat_identity_initialization',
            startedAt,
            'SIRAT_INITIALIZATION_ERROR',
            err instanceof Error ? err.message : 'SIRAT identity initialization failed.',
            true
          );
        }
      } else {
        op.steps.push({
          stepKey: 'sirat_identity_initialization',
          stage: 'sirat_identity_ready',
          status: 'skipped_from_checkpoint',
          attemptNumber: attempt,
          startedAt: nowFn().toISOString(),
          completedAt: nowFn().toISOString(),
          errorCode: null,
          errorMessage: null,
          retryable: false,
          evidence: { rolesSeeded: op.checkpoints.siratIdentity.tenantBoundRolesSeeded.length }
        });
      }

      // Stage 7: Initial Administrator Invitation Outbox & Delivery Fidelity (queued/sent/delivered/bounced/failed)
      const needsInvitationDispatch =
        !op.checkpoints.invitation ||
        op.checkpoints.invitation.deliveryStatus === 'queued' ||
        op.checkpoints.invitation.deliveryStatus === 'bounced' ||
        op.checkpoints.invitation.deliveryStatus === 'failed';

      if (needsInvitationDispatch) {
        const startedAt = nowFn().toISOString();
        transitionOperationState(op, 'admin_invitation_pending', actor, 'Issuing one-time SIRAT administrator activation invitation.', nowFn());
        const created = createSiratInvitationRecord({
          tenantId: op.tenantId,
          schoolId: op.schoolId,
          administratorEmail: op.request.administrator.email,
          administratorName: op.request.administrator.fullName,
          now: nowFn()
        });
        rawInvitationToken = created.rawToken;
        op.checkpoints.invitation = created.record;
        appendOutboxEvent(op, 'school.admin.invitation_queued', {
          invitationId: created.record.invitationId,
          administratorEmail: created.record.administratorEmail
        }, nowFn());
        await this.lifecycleStore.save(op);

        try {
          const dispatch = await adapters.dispatchAdminInvitation({
            operation: op,
            invitation: created.record,
            rawToken: created.rawToken
          });
          op.checkpoints.invitation = recordSiratInvitationDeliveryStatus(
            op.checkpoints.invitation,
            dispatch.deliveryStatus,
            {
              providerMessageId: dispatch.providerMessageId,
              detail: dispatch.detail,
              now: nowFn()
            }
          );

          if (dispatch.deliveryStatus === 'bounced' || dispatch.deliveryStatus === 'failed') {
            return await failStage(
              'admin_invitation_pending',
              'admin_invitation_dispatch',
              startedAt,
              dispatch.deliveryStatus === 'bounced' ? 'INVITATION_EMAIL_BOUNCED' : 'INVITATION_DELIVERY_FAILED',
              dispatch.detail || `Administrator invitation delivery ended with status '${dispatch.deliveryStatus}'.`,
              true
            );
          }

          if (dispatch.deliveryStatus === 'queued') {
            op.steps.push({
              stepKey: 'admin_invitation_dispatch',
              stage: 'admin_invitation_pending',
              status: 'running',
              attemptNumber: attempt,
              startedAt,
              completedAt: null,
              errorCode: null,
              errorMessage: null,
              retryable: true,
              evidence: { deliveryStatus: 'queued' }
            });
            await this.lifecycleStore.save(op);
            return { operation: op, rawInvitationToken };
          }

          op.steps.push({
            stepKey: 'admin_invitation_dispatch',
            stage: 'admin_invitation_sent',
            status: 'completed',
            attemptNumber: attempt,
            startedAt,
            completedAt: nowFn().toISOString(),
            errorCode: null,
            errorMessage: null,
            retryable: false,
            evidence: {
              invitationId: op.checkpoints.invitation.invitationId,
              deliveryStatus: dispatch.deliveryStatus,
              providerMessageId: dispatch.providerMessageId ?? null
            }
          });
          transitionOperationState(op, 'admin_invitation_sent', actor, `Administrator invitation status: ${dispatch.deliveryStatus}. Awaiting one-time activation.`, nowFn());
          op.lastVerifiedCheckpoint = 'admin_invitation_sent';
          op.failure = null;
          await this.lifecycleStore.save(op);
        } catch (err) {
          op.checkpoints.invitation = recordSiratInvitationDeliveryStatus(
            op.checkpoints.invitation,
            'failed',
            {
              detail: err instanceof Error ? err.message : 'Email provider dispatch failed.',
              now: nowFn()
            }
          );
          return await failStage(
            'admin_invitation_pending',
            'admin_invitation_dispatch',
            startedAt,
            'INVITATION_DISPATCH_ERROR',
            err instanceof Error ? err.message : 'Administrator invitation delivery failed.',
            true
          );
        }
      }

      // IMPORTANT INVARIANT: Never declare 'operational' until administrator activation + commissioning succeed!
      return { operation: op, rawInvitationToken };
    } finally {
      await this.lifecycleStore.releaseLock(operationId, lockOwner);
    }
  }

  /**
   * Completes one-time SIRAT administrator activation, runs final end-to-end commissioning
   * verification, and ONLY THEN transitions the school to 'operational'.
   */
  async completeAdministratorActivationAndCommission(
    operationId: string,
    input: {
      rawToken: string;
      actor?: string;
    },
    adapters: SchoolProvisioningExecutionAdapters
  ): Promise<SchoolProvisioningOperationState> {
    const nowFn = adapters.now ?? (() => new Date());
    const lockOwner = `activate-${randomUUID()}`;
    const existing = await this.lifecycleStore.getByOperationId(operationId);
    if (!existing) {
      throw new ProvisioningOrchestrationError(
        'NOT_FOUND',
        `School provisioning operation '${operationId}' was not found.`,
        404
      );
    }
    const acquired = await this.lifecycleStore.acquireLock(operationId, lockOwner);
    if (!acquired) {
      throw new ProvisioningOrchestrationError(
        'INVALID_STATE',
        `CONCURRENT_PROVISIONING_LOCKED: Operation '${operationId}' is currently locked.`,
        409
      );
    }

    try {
      const op = (await this.lifecycleStore.getByOperationId(operationId))!;
      const actor = input.actor ?? op.request.administrator.email;
      const invitation = op.checkpoints.invitation;
      if (!invitation) {
        throw new ProvisioningOrchestrationError(
          'INVALID_STATE',
          'Administrator invitation has not been issued for this provisioning operation.',
          409
        );
      }

      const activation = verifyAndConsumeSiratInvitation(invitation, input.rawToken, nowFn());
      op.checkpoints.invitation = activation.record;
      await this.lifecycleStore.save(op);

      if (!activation.valid) {
        const httpStatus = activation.code === 'TOKEN_EXPIRED' || activation.code === 'TOKEN_REVOKED' ? 410 : 400;
        throw new ProvisioningOrchestrationError(
          'FORBIDDEN',
          `SIRAT_ACTIVATION_REJECTED (${activation.code}): Administrator invitation could not be activated.`,
          httpStatus,
          { code: activation.code }
        );
      }

      if (op.currentState === 'admin_invitation_sent') {
        transitionOperationState(op, 'admin_activated', actor, 'Initial school administrator activated via one-time SIRAT token.', nowFn());
        op.lastVerifiedCheckpoint = 'admin_activated';
        await this.lifecycleStore.save(op);
      }

      const startedAt = nowFn().toISOString();
      transitionOperationState(op, 'commissioning_verification_in_progress', actor, 'Running final end-to-end commissioning verification.', nowFn());
      await this.lifecycleStore.save(op);

      const commissioning = await adapters.verifyCommissioning({ operation: op });
      op.checkpoints.commissioning = commissioning;

      const checks = commissioning.checks;
      const domainEvidence = op.checkpoints.domainProvisioning;
      const domainGatePassed =
        !domainEvidence ||
        (!domainEvidence.manualInterventionRequired &&
          domainEvidence.dnsOwnershipVerified &&
          domainEvidence.dnsDestinationVerified &&
          domainEvidence.tlsVerified &&
          domainEvidence.httpsHealthVerified &&
          domainEvidence.routeRegistered);

      const allInvariantsPass =
        commissioning.allChecksPassed &&
        checks.databaseVerified &&
        checks.migrationsVerified &&
        checks.storageVerified &&
        checks.applicationHealthy &&
        checks.schoolConfigurationComplete &&
        checks.silReady &&
        checks.siratReady &&
        checks.administratorActivated &&
        checks.commercialStandingVerified &&
        checks.scmeBoundaryIntact &&
        domainGatePassed;

      if (!allInvariantsPass) {
        const failedChecks = Object.entries(checks)
          .filter(([, passed]) => !passed)
          .map(([name]) => name);
        const message = `Commissioning verification failed checks: ${failedChecks.join(', ') || 'allChecksPassed=false'}.`;
        op.steps.push({
          stepKey: 'commissioning_verification',
          stage: 'commissioning_verification_in_progress',
          status: 'failed',
          attemptNumber: op.attemptCount + 1,
          startedAt,
          completedAt: nowFn().toISOString(),
          errorCode: 'COMMISSIONING_VERIFICATION_FAILED',
          errorMessage: message,
          retryable: true,
          evidence: commissioning as unknown as Record<string, unknown>
        });
        transitionOperationState(op, 'failed', actor, message, nowFn());
        op.failure = {
          stage: 'commissioning_verification_in_progress',
          code: 'COMMISSIONING_VERIFICATION_FAILED',
          message,
          retryable: true,
          occurredAt: nowFn().toISOString()
        };
        await this.lifecycleStore.save(op);
        return op;
      }

      op.steps.push({
        stepKey: 'commissioning_verification',
        stage: 'operational',
        status: 'completed',
        attemptNumber: op.attemptCount + 1,
        startedAt,
        completedAt: nowFn().toISOString(),
        errorCode: null,
        errorMessage: null,
        retryable: false,
        evidence: commissioning as unknown as Record<string, unknown>
      });
      transitionOperationState(op, 'operational', actor, 'All end-to-end commissioning checks verified; school instance is operational.', nowFn());
      op.lastVerifiedCheckpoint = 'operational';
      op.commissionedAt = commissioning.commissionedAt;
      op.failure = null;
      appendOutboxEvent(op, 'school.commissioned.operational', {
        schoolId: op.schoolId,
        applicationInstanceId: op.applicationInstanceId,
        commissionedAt: op.commissionedAt
      }, nowFn());
      await this.lifecycleStore.save(op);
      return op;
    } finally {
      await this.lifecycleStore.releaseLock(operationId, lockOwner);
    }
  }

  /**
   * Governed failure recovery and retry:
   * - Never deletes already-verified infrastructure checkpoints.
   * - Preserves immutable tenantId across all retries.
   * - Transitions failed -> recovery_pending and resumes from last verified checkpoint.
   */
  async retrySchoolProvisioningOperation(
    operationId: string,
    adapters: SchoolProvisioningExecutionAdapters,
    options?: {
      actor?: string;
      updatedCommercial?: Partial<SchoolProvisioningRequest['commercial']>;
      updatedPiamApprovalId?: string;
    }
  ): Promise<{
    operation: SchoolProvisioningOperationState;
    rawInvitationToken?: string;
  }> {
    const nowFn = adapters.now ?? (() => new Date());
    const op = await this.lifecycleStore.getByOperationId(operationId);
    if (!op) {
      throw new ProvisioningOrchestrationError(
        'NOT_FOUND',
        `School provisioning operation '${operationId}' was not found.`,
        404
      );
    }
    if (op.currentState === 'operational') {
      return { operation: op };
    }
    const actor = options?.actor ?? op.initiatedBy;

    if (options?.updatedCommercial) {
      op.request = {
        ...op.request,
        commercial: {
          ...op.request.commercial,
          ...options.updatedCommercial
        }
      };
    }
    if (options?.updatedPiamApprovalId) {
      op.request = {
        ...op.request,
        deployment: {
          ...op.request.deployment,
          piamApprovalId: options.updatedPiamApprovalId
        }
      };
    }

    if (op.currentState === 'failed') {
      transitionOperationState(op, 'recovery_pending', actor, 'Operator/system initiated checkpoint-preserving recovery.', nowFn());
      appendOutboxEvent(op, 'school.provisioning.recovery_requested', {
        lastVerifiedCheckpoint: op.lastVerifiedCheckpoint,
        previousFailure: op.failure
      }, nowFn());
      await this.lifecycleStore.save(op);
    }

    // If pre-queue gates haven't completed yet (commercial, CFIPRE, PIAM), run them first.
    const needsPreQueue =
      !op.checkpoints.commercial?.authorized ||
      !op.checkpoints.cfipre?.approved ||
      !op.checkpoints.piam?.approved;

    if (needsPreQueue) {
      const gatePassed = await this.runPreQueueGovernanceGates(op, op.request, adapters);
      if (!gatePassed) {
        return { operation: op };
      }
    }

    // If invitation already activated and failure occurred during commissioning, re-run commissioning only.
    if (op.checkpoints.invitation?.activationStatus === 'activated' && op.lastVerifiedCheckpoint === 'admin_activated') {
      const startedAt = nowFn().toISOString();
      transitionOperationState(op, 'commissioning_verification_in_progress', actor, 'Retrying commissioning verification from verified admin_activated checkpoint.', nowFn());
      await this.lifecycleStore.save(op);
      const commissioning = await adapters.verifyCommissioning({ operation: op });
      op.checkpoints.commissioning = commissioning;
      if (commissioning.allChecksPassed && Object.values(commissioning.checks).every(Boolean)) {
        op.steps.push({
          stepKey: 'commissioning_verification',
          stage: 'operational',
          status: 'completed',
          attemptNumber: op.attemptCount + 1,
          startedAt,
          completedAt: nowFn().toISOString(),
          errorCode: null,
          errorMessage: null,
          retryable: false,
          evidence: commissioning as unknown as Record<string, unknown>
        });
        transitionOperationState(op, 'operational', actor, 'Commissioning recovery succeeded; school is operational.', nowFn());
        op.lastVerifiedCheckpoint = 'operational';
        op.commissionedAt = commissioning.commissionedAt;
        op.failure = null;
        await this.lifecycleStore.save(op);
        return { operation: op };
      }
      transitionOperationState(op, 'failed', actor, 'Commissioning verification retry failed.', nowFn());
      await this.lifecycleStore.save(op);
      return { operation: op };
    }

    return this.executeSchoolProvisioningOperation(operationId, adapters);
  }

  /**
   * Revokes an existing unactivated invitation (preserving audit trail) and dispatches a fresh one-time token.
   */
  async revokeAndReissueAdminInvitation(
    operationId: string,
    adapters: SchoolProvisioningExecutionAdapters,
    actor?: string
  ): Promise<{ operation: SchoolProvisioningOperationState; rawInvitationToken: string }> {
    const nowFn = adapters.now ?? (() => new Date());
    const op = await this.lifecycleStore.getByOperationId(operationId);
    if (!op) {
      throw new ProvisioningOrchestrationError('NOT_FOUND', `Operation '${operationId}' not found.`, 404);
    }
    if (op.checkpoints.invitation) {
      if (op.checkpoints.invitation.activationStatus === 'activated') {
        throw new ProvisioningOrchestrationError(
          'INVALID_STATE',
          'Cannot revoke an administrator invitation that has already been activated.',
          409
        );
      }
      op.checkpoints.invitation = {
        ...op.checkpoints.invitation,
        activationStatus: 'revoked',
        revokedAt: nowFn().toISOString()
      };
    }

    const created = createSiratInvitationRecord({
      tenantId: op.tenantId,
      schoolId: op.schoolId,
      administratorEmail: op.request.administrator.email,
      administratorName: op.request.administrator.fullName,
      now: nowFn()
    });
    if (op.currentState === 'admin_invitation_sent') {
      transitionOperationState(op, 'admin_invitation_pending', actor ?? op.initiatedBy, 'Previous invitation revoked; issuing replacement invitation.', nowFn());
    }
    const dispatch = await adapters.dispatchAdminInvitation({
      operation: op,
      invitation: created.record,
      rawToken: created.rawToken
    });
    op.checkpoints.invitation = recordSiratInvitationDeliveryStatus(created.record, dispatch.deliveryStatus, {
      providerMessageId: dispatch.providerMessageId,
      detail: dispatch.detail,
      now: nowFn()
    });
    if (dispatch.deliveryStatus === 'sent' || dispatch.deliveryStatus === 'delivered') {
      transitionOperationState(op, 'admin_invitation_sent', actor ?? op.initiatedBy, `Replacement invitation dispatched (${dispatch.deliveryStatus}).`, nowFn());
    }
    await this.lifecycleStore.save(op);
    return { operation: op, rawInvitationToken: created.rawToken };
  }

  // ==========================================================================
  // UNIFIED END-TO-END SCHOOL INSTANCE PROVISIONING (MODE A) &
  // EXISTING INSTANCE COMPOSITION UPGRADE (MODE B) LIFECYCLE
  // ==========================================================================

  /**
   * Non-mutating dry-run evaluation for Mode A or Mode B.
   */
  async evaluateUnifiedCompositionDryRun(
    principal: VerifiedTenantPrincipal,
    input: UnifiedDryRunInput
  ): Promise<UnifiedDryRunEvaluationResult> {
    return this.unifiedLifecycleCoordinator.evaluateDryRun(principal, input);
  }

  /**
   * Mode A: Submit a new school application instance provisioning lifecycle request.
   */
  async submitUnifiedModeASchoolProvisioning(
    principal: VerifiedTenantPrincipal,
    input: UnifiedModeASubmissionInput,
    adapters: UnifiedLifecycleExecutionAdapters = {}
  ): Promise<{ run: UnifiedLifecycleRunRecord; idempotentReplay: boolean }> {
    return this.unifiedLifecycleCoordinator.submitNewSchoolInstance(principal, input, adapters);
  }

  /**
   * Mode B: Request an existing school application instance composition upgrade.
   */
  async requestUnifiedModeBCompositionUpgrade(
    principal: VerifiedTenantPrincipal,
    input: UnifiedModeBUpgradeInput,
    adapters: UnifiedLifecycleExecutionAdapters = {}
  ): Promise<{ run: UnifiedLifecycleRunRecord; idempotentReplay: boolean }> {
    return this.unifiedLifecycleCoordinator.requestExistingInstanceUpgrade(principal, input, adapters);
  }

  /**
   * Approve or reject a governed Mode A or Mode B run awaiting internal / PIAM approval.
   */
  async approveUnifiedLifecycleRun(
    principal: VerifiedTenantPrincipal,
    runId: string,
    decision: UnifiedApprovalDecisionInput
  ): Promise<UnifiedLifecycleRunRecord> {
    return this.unifiedLifecycleCoordinator.approveRun(principal, runId, decision);
  }

  /**
   * Execute or resume a Mode A provisioning run or Mode B composition upgrade from checkpoint.
   */
  async executeOrResumeUnifiedLifecycleRun(
    principal: VerifiedTenantPrincipal,
    runId: string,
    adapters: UnifiedLifecycleExecutionAdapters = {}
  ): Promise<UnifiedLifecycleRunRecord> {
    return this.unifiedLifecycleCoordinator.executeOrResumeRun(principal, runId, adapters);
  }

  /**
   * Mode A: Final activation gate check and operational transition.
   */
  async activateVerifiedSchoolInstance(
    principal: VerifiedTenantPrincipal,
    runId: string,
    activationInput: UnifiedActivationInput
  ): Promise<UnifiedLifecycleRunRecord> {
    return this.unifiedLifecycleCoordinator.activateVerifiedInstance(
      principal,
      runId,
      activationInput
    );
  }

  /**
   * Mode B: Governed rollback for a failed or unverified composition upgrade.
   */
  async rollbackFailedCompositionUpgrade(
    principal: VerifiedTenantPrincipal,
    runId: string,
    reason: string,
    adapters: UnifiedLifecycleExecutionAdapters = {}
  ): Promise<UnifiedLifecycleRunRecord> {
    return this.unifiedLifecycleCoordinator.rollbackFailedUpgrade(
      principal,
      runId,
      reason,
      adapters
    );
  }

  async getUnifiedLifecycleRunDetails(
    principal: VerifiedTenantPrincipal,
    runId: string
  ): Promise<{ run: UnifiedLifecycleRunRecord; events: UnifiedLifecycleEventRecord[] } | null> {
    return this.unifiedLifecycleCoordinator.getRunDetails(principal, runId);
  }

  async listUnifiedLifecycleRuns(
    principal: VerifiedTenantPrincipal,
    filter?: {
      tenantId?: string;
      applicationInstanceId?: string;
      operationMode?: UnifiedLifecycleRunRecord['operationMode'];
      unifiedStatus?: UnifiedSchoolLifecycleStatus;
      limit?: number;
    }
  ): Promise<UnifiedLifecycleRunRecord[]> {
    return this.unifiedLifecycleCoordinator.listRuns(principal, filter);
  }

  async getUnifiedInstanceCompositionHistory(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string
  ): Promise<{
    activeComposition: CanonicalInstanceCompositionRecord | null;
    history: CanonicalInstanceCompositionRecord[];
  }> {
    return this.unifiedLifecycleCoordinator.getCompositionHistory(
      principal,
      tenantId,
      applicationInstanceId
    );
  }
}
