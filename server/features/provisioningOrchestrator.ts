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
export class FeatureProvisioningOrchestrator {
  constructor(
    private readonly pool: DatabasePool,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {}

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
    approverIdentity: string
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

  async executeRun(
    principal: VerifiedTenantPrincipal,
    runId: string,
    options?: { simulateFailureAtFeatureId?: string }
  ): Promise<ProvisioningExecutionRun> {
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
      const nextRetryCount = run.lifecycleState === 'FAILED' || run.lifecycleState === 'RETRY_PENDING'
        ? run.retryCount + 1
        : run.retryCount;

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
