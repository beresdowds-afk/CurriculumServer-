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

function mapRunRow(row: Record<string, any>): ProvisioningExecutionRun {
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
    approvedAt: row.approved_at ? new Date(row.approved_at).toISOString() : null,
    idempotencyKey: String(row.idempotency_key),
    steps: Array.isArray(row.steps_json) ? (row.steps_json as ProvisioningPlanStep[]) : [],
    failureReason: row.failure_reason ? String(row.failure_reason) : null,
    retryCount: Number(row.retry_count || 0),
    createdAt: new Date(row.created_at || Date.now()).toISOString(),
    updatedAt: new Date(row.updated_at || Date.now()).toISOString()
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
export interface FeatureProvisioningOrchestratorOptions {
  csiimeEngine?: CsIimeExecutionEngine | null;
  piamAdapter?: PiamVerificationAdapter | null;
  defaultProjectId?: string;
  defaultRegion?: string;
  defaultExecutionIdentity?: string;
}

export class FeatureProvisioningOrchestrator {
  private readonly csiimeEngine: CsIimeExecutionEngine | null;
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
      const existing = await client.query<Record<string, any>>(
        `SELECT * FROM production.feature_provisioning_runs
         WHERE tenant_id = $1 AND idempotency_key = $2`,
        [principal.tenantId, input.idempotencyKey]
      );
      if (existing.rows[0]) return mapRunRow(existing.rows[0]);

      const inserted = await client.query<Record<string, any>>(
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
      const found = await client.query<Record<string, any>>(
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
      const updated = await client.query<Record<string, any>>(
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
      const found = await client.query<Record<string, any>>(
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
          const updated = await client.query<Record<string, any>>(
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

        const updated = await client.query<Record<string, any>>(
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

      const updated = await client.query<Record<string, any>>(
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
      const found = await client.query<Record<string, any>>(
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

        const updated = await client.query<Record<string, any>>(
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
      const updated = await client.query<Record<string, any>>(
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
      const res = await client.query<Record<string, any>>(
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
}
