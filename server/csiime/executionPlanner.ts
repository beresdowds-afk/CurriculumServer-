/**
 * CS-IIME Deterministic Execution Planner (DAG Resolution, Validation & Immutable Hashing).
 *
 * Guarantees:
 *  - Topological dependency ordering (rejects cycles and missing dependency references).
 *  - Duplicate resource/operation target detection and cross-tenant boundary validation.
 *  - Least-privilege IAM check at plan time (rejects broad roles before execution).
 *  - Deterministic SHA-256 `planHash` over canonical plan structure.
 *  - Immutable lock upon approval (modifications require creating a new version and re-approving).
 */

import { randomUUID } from 'node:crypto';
import type {
  CsIimeExecutionPlan,
  CsIimePlanStepSpec,
  CsIimeReconciliationFinding
} from '../../packages/shared-types/src/csiime';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  CsIimeAuthorizationError,
  CsIimeAuthorizationGovernance
} from './authorizationGovernance';
import { sha256Hex, type CsIimeLedgerStore } from './ledgerRepository';

export const INTERNAL_ONLY_PROTECTED_SERVICES: ReadonlySet<string> = new Set([
  'unified-backend',
  'curriculum-scme'
]);

export type CsIimeAdoptBeforeCreateAction =
  | 'ADOPT_EXISTING'
  | 'RECONCILE_EXISTING'
  | 'CREATE_NEW'
  | 'REPLACE_EXISTING'
  | 'DELETE_EXISTING'
  | 'NO_ACTION'
  | 'BLOCKED';

export interface CsIimeAdoptBeforeCreateDecision {
  readonly resourceIdentifier: string;
  readonly resourceType: CsIimeReconciliationFinding['resourceType'];
  readonly provider: CsIimeReconciliationFinding['provider'];
  readonly reconciliationStatus: CsIimeReconciliationFinding['status'];
  readonly action: CsIimeAdoptBeforeCreateAction;
  readonly requiresPiam: boolean;
  readonly requiresHumanApproval: boolean;
  readonly rationale: string;
}

/**
 * Deterministic adopt-before-create planning classifier (Stage 4.2 / Part E3).
 *
 * Never proposes `CREATE_NEW` when an existing resource was observed (even if unadopted
 * or drifted), and always returns `BLOCKED` on `INSPECTION_DENIED`, `UNKNOWN`, or
 * `CONFLICTING` findings. Replacement and deletion require explicit caller opt-in AND
 * always require PIAM + independent human approval.
 */
export function evaluateAdoptBeforeCreatePlan(
  findings: readonly CsIimeReconciliationFinding[],
  options?: {
    allowExplicitReplacementIds?: readonly string[];
    allowExplicitDeletionIds?: readonly string[];
  }
): readonly CsIimeAdoptBeforeCreateDecision[] {
  const replaceSet = new Set(options?.allowExplicitReplacementIds ?? []);
  const deleteSet = new Set(options?.allowExplicitDeletionIds ?? []);

  return findings.map((finding): CsIimeAdoptBeforeCreateDecision => {
    switch (finding.status) {
      case 'COMPLIANT':
        return {
          resourceIdentifier: finding.resourceIdentifier,
          resourceType: finding.resourceType,
          provider: finding.provider,
          reconciliationStatus: finding.status,
          action: 'NO_ACTION',
          requiresPiam: false,
          requiresHumanApproval: false,
          rationale: 'Observed resource matches desired configuration.'
        };
      case 'OWNERSHIP_UNCERTAIN':
        return {
          resourceIdentifier: finding.resourceIdentifier,
          resourceType: finding.resourceType,
          provider: finding.provider,
          reconciliationStatus: finding.status,
          action: 'ADOPT_EXISTING',
          requiresPiam: true,
          requiresHumanApproval: true,
          rationale: 'Compatible existing resource lacks CS-IIME ownership metadata; adopt existing resource rather than recreating.'
        };
      case 'NON_COMPLIANT':
        if (replaceSet.has(finding.resourceIdentifier)) {
          return {
            resourceIdentifier: finding.resourceIdentifier,
            resourceType: finding.resourceType,
            provider: finding.provider,
            reconciliationStatus: finding.status,
            action: 'REPLACE_EXISTING',
            requiresPiam: true,
            requiresHumanApproval: true,
            rationale: 'Explicit replacement requested for drifted resource; requires PIAM authorization and independent human approval.'
          };
        }
        return {
          resourceIdentifier: finding.resourceIdentifier,
          resourceType: finding.resourceType,
          provider: finding.provider,
          reconciliationStatus: finding.status,
          action: 'RECONCILE_EXISTING',
          requiresPiam: true,
          requiresHumanApproval: true,
          rationale: 'Existing resource drifted from desired state; reconcile in-place rather than blindly recreating.'
        };
      case 'MISSING':
        if (finding.provenance && finding.provenance.confidence === 'UNVERIFIED') {
          return {
            resourceIdentifier: finding.resourceIdentifier,
            resourceType: finding.resourceType,
            provider: finding.provider,
            reconciliationStatus: finding.status,
            action: 'BLOCKED',
            requiresPiam: true,
            requiresHumanApproval: true,
            rationale: 'Absence confidence is UNVERIFIED; creation is blocked until read-only discovery succeeds.'
          };
        }
        return {
          resourceIdentifier: finding.resourceIdentifier,
          resourceType: finding.resourceType,
          provider: finding.provider,
          reconciliationStatus: finding.status,
          action: 'CREATE_NEW',
          requiresPiam: true,
          requiresHumanApproval: true,
          rationale: 'Resource verified absent by discovery; eligible for governed creation plan.'
        };
      case 'ORPHANED':
        if (deleteSet.has(finding.resourceIdentifier)) {
          return {
            resourceIdentifier: finding.resourceIdentifier,
            resourceType: finding.resourceType,
            provider: finding.provider,
            reconciliationStatus: finding.status,
            action: 'DELETE_EXISTING',
            requiresPiam: true,
            requiresHumanApproval: true,
            rationale: 'Explicit decommissioning requested for orphaned resource; requires destructive PIAM authorization and independent human approval.'
          };
        }
        return {
          resourceIdentifier: finding.resourceIdentifier,
          resourceType: finding.resourceType,
          provider: finding.provider,
          reconciliationStatus: finding.status,
          action: 'BLOCKED',
          requiresPiam: true,
          requiresHumanApproval: true,
          rationale: 'Orphaned resource detected; automatic deletion prohibited without explicit decommissioning approval.'
        };
      case 'INSPECTION_DENIED':
      case 'UNKNOWN':
      case 'CONFLICTING':
      default:
        return {
          resourceIdentifier: finding.resourceIdentifier,
          resourceType: finding.resourceType,
          provider: finding.provider,
          reconciliationStatus: finding.status,
          action: 'BLOCKED',
          requiresPiam: true,
          requiresHumanApproval: true,
          rationale: `Fail-closed block: resource status '${finding.status}' prohibits creation, modification, or replacement.`
        };
    }
  });
}

export class CsIimePlanningError extends Error {
  constructor(
    public readonly code:
      | 'EMPTY_PLAN'
      | 'DUPLICATE_STEP_KEY'
      | 'DUPLICATE_RESOURCE_TARGET'
      | 'UNKNOWN_DEPENDENCY'
      | 'CIRCULAR_DEPENDENCY'
      | 'CROSS_TENANT_STEP_TARGET'
      | 'INVALID_PLAN_STATE'
      | 'PLAN_NOT_FOUND'
      | 'FORBIDDEN_BROAD_IAM_ROLE'
      | 'FORBIDDEN_INTERNAL_INGRESS_WEAKENING',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'CsIimePlanningError';
  }
}

export interface CreateExecutionPlanInput {
  parentProvisioningRunId?: string | null;
  tenantId?: string | null;
  applicationInstanceId?: string | null;
  schoolId?: string | null;
  projectId: string;
  environment: CsIimeExecutionPlan['environment'];
  steps: readonly Omit<CsIimePlanStepSpec, 'sequence'>[];
  createdBy: string;
  planVersion?: number;
}

export interface PlanValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly requiresPiam: boolean;
  readonly requiresProjectCreationApproval: boolean;
  readonly destructiveStepKeys: readonly string[];
}

function topologicalSortSteps(
  steps: readonly Omit<CsIimePlanStepSpec, 'sequence'>[]
): CsIimePlanStepSpec[] {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new CsIimePlanningError('EMPTY_PLAN', 'An execution plan must contain at least one step.', 400);
  }

  const byKey = new Map<string, Omit<CsIimePlanStepSpec, 'sequence'>>();
  const resourceOpKeys = new Set<string>();

  for (const step of steps) {
    if (!step.stepKey?.trim()) {
      throw new CsIimePlanningError('DUPLICATE_STEP_KEY', 'Every plan step must have a non-empty stepKey.', 400);
    }
    if (byKey.has(step.stepKey)) {
      throw new CsIimePlanningError('DUPLICATE_STEP_KEY', `Duplicate stepKey '${step.stepKey}' in execution plan.`, 400);
    }
    const targetKey = `${step.provider}:${step.resourceType}:${step.resourceIdentifier}:${step.operation}`;
    if (resourceOpKeys.has(targetKey)) {
      throw new CsIimePlanningError(
        'DUPLICATE_RESOURCE_TARGET',
        `Conflicting duplicate step target '${targetKey}' in execution plan.`,
        400
      );
    }
    resourceOpKeys.add(targetKey);
    byKey.set(step.stepKey, step);
  }

  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (!byKey.has(dep)) {
        throw new CsIimePlanningError(
          'UNKNOWN_DEPENDENCY',
          `Step '${step.stepKey}' depends on unknown stepKey '${dep}'.`,
          400
        );
      }
    }
  }

  // Kahn's algorithm with deterministic lexical tie-breaking
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const step of steps) {
    inDegree.set(step.stepKey, step.dependsOn.length);
    for (const dep of step.dependsOn) {
      const list = dependents.get(dep) ?? [];
      list.push(step.stepKey);
      dependents.set(dep, list);
    }
  }

  const ready: string[] = [...inDegree.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([k]) => k)
    .sort();

  const ordered: CsIimePlanStepSpec[] = [];
  let seq = 1;

  while (ready.length > 0) {
    const currentKey = ready.shift()!;
    const spec = byKey.get(currentKey)!;
    ordered.push({
      ...spec,
      sequence: seq++
    });

    for (const nextKey of (dependents.get(currentKey) ?? []).sort()) {
      const nextDeg = (inDegree.get(nextKey) ?? 1) - 1;
      inDegree.set(nextKey, nextDeg);
      if (nextDeg === 0) {
        ready.push(nextKey);
        ready.sort();
      }
    }
  }

  if (ordered.length !== steps.length) {
    throw new CsIimePlanningError(
      'CIRCULAR_DEPENDENCY',
      'Circular dependency detected in CS-IIME execution plan DAG.',
      400
    );
  }

  return ordered;
}

export function computeCanonicalPlanHash(payload: {
  planVersion: number;
  parentProvisioningRunId: string | null;
  tenantId: string | null;
  applicationInstanceId: string | null;
  schoolId: string | null;
  projectId: string;
  environment: string;
  steps: readonly CsIimePlanStepSpec[];
}): string {
  return sha256Hex(payload);
}

export class CsIimeExecutionPlanner {
  constructor(
    private readonly ledger: CsIimeLedgerStore,
    private readonly governance: CsIimeAuthorizationGovernance
  ) {}

  async createPlan(
    input: CreateExecutionPlanInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionPlan> {
    const orderedSteps = topologicalSortSteps(input.steps);

    // Reject cross-tenant explicit overrides or broad IAM roles inside step configurations
    for (const step of orderedSteps) {
      const stepTenant = typeof step.expectedConfiguration.tenantId === 'string'
        ? step.expectedConfiguration.tenantId.trim()
        : null;
      if (input.tenantId && stepTenant && stepTenant !== input.tenantId) {
        throw new CsIimePlanningError(
          'CROSS_TENANT_STEP_TARGET',
          `Step '${step.stepKey}' targets tenant '${stepTenant}' which does not match plan tenant '${input.tenantId}'.`,
          403
        );
      }

      if (step.resourceType === 'cloud_run_service' && INTERNAL_ONLY_PROTECTED_SERVICES.has(step.resourceIdentifier.trim().toLowerCase())) {
        const rawIngress = String(
          step.expectedConfiguration.ingress ??
            step.expectedConfiguration['run.googleapis.com/ingress'] ??
            ''
        )
          .trim()
          .toLowerCase();
        if (rawIngress === 'all' || rawIngress === 'ingress_traffic_all' || rawIngress === 'public') {
          throw new CsIimePlanningError(
            'FORBIDDEN_INTERNAL_INGRESS_WEAKENING',
            `Protected internal-only Cloud Run service '${step.resourceIdentifier}' must retain internal ingress; weakening to '${rawIngress}' is prohibited.`,
            403
          );
        }
      }

      if (step.resourceType === 'iam_binding') {
        const role = typeof step.expectedConfiguration.role === 'string'
          ? step.expectedConfiguration.role
          : '';
        if (role) {
          try {
            this.governance.assertLeastPrivilegeRole(role);
          } catch (err) {
            if (err instanceof CsIimeAuthorizationError) {
              throw new CsIimePlanningError('FORBIDDEN_BROAD_IAM_ROLE', err.message, 403);
            }
            throw err;
          }
        }
      }
    }

    const requiresProjectCreationApproval = orderedSteps.some(
      s => s.resourceType === 'gcp_project' && s.operation === 'create'
    );
    const requiresPiam = requiresProjectCreationApproval || orderedSteps.some(
      s => s.requiresPiam || s.destructive || s.operation === 'decommission' || s.resourceType === 'iam_binding'
    );

    const planVersion = input.planVersion ?? 1;
    const planHash = computeCanonicalPlanHash({
      planVersion,
      parentProvisioningRunId: input.parentProvisioningRunId ?? null,
      tenantId: input.tenantId ?? null,
      applicationInstanceId: input.applicationInstanceId ?? null,
      schoolId: input.schoolId ?? null,
      projectId: input.projectId.trim(),
      environment: input.environment,
      steps: orderedSteps
    });

    const plan: CsIimeExecutionPlan = {
      planId: randomUUID(),
      planVersion,
      planHash,
      parentProvisioningRunId: input.parentProvisioningRunId ?? null,
      tenantId: input.tenantId ?? null,
      applicationInstanceId: input.applicationInstanceId ?? null,
      schoolId: input.schoolId ?? null,
      projectId: input.projectId.trim(),
      environment: input.environment,
      immutable: false,
      requiresPiam,
      requiresProjectCreationApproval,
      status: 'PLANNED',
      steps: orderedSteps,
      createdBy: input.createdBy.trim(),
      createdAt: new Date().toISOString(),
      approvedAt: null
    };

    const saved = await this.ledger.saveExecutionPlan(plan, principal);
    await this.ledger.appendAuditEvent({
      planId: saved.planId,
      tenantId: saved.tenantId,
      targetProjectId: saved.projectId,
      requestedBy: saved.createdBy,
      executionIdentity: 'platform-admin-operator',
      action: 'execution_plan.created',
      resourceIdentifier: saved.planId,
      verificationOutcome: 'not_applicable',
      outcome: 'succeeded',
      details: {
        planVersion: saved.planVersion,
        planHash: saved.planHash,
        stepCount: saved.steps.length,
        requiresPiam: saved.requiresPiam,
        requiresProjectCreationApproval: saved.requiresProjectCreationApproval
      }
    }, principal);

    return saved;
  }

  async validatePlan(
    planId: string,
    options?: { authorizationId?: string | null },
    principal?: VerifiedTenantPrincipal
  ): Promise<{ plan: CsIimeExecutionPlan; validation: PlanValidationResult }> {
    const plan = await this.ledger.getExecutionPlan(planId, principal);
    if (!plan) {
      throw new CsIimePlanningError('PLAN_NOT_FOUND', `Execution plan '${planId}' not found.`, 404);
    }

    const errors: string[] = [];
    const ops = [...new Set(plan.steps.map(s => s.operation))];
    const resourceTypes = [...new Set(plan.steps.map(s => s.resourceType))];

    // Validate project authorization (unless this plan itself is creating a brand-new GCP project)
    if (!plan.requiresProjectCreationApproval) {
      try {
        await this.governance.validateProjectAuthorization({
          projectId: plan.projectId,
          tenantId: plan.tenantId,
          operations: ops,
          resourceTypes,
          authorizationId: options?.authorizationId
        }, principal);
      } catch (err: unknown) {
        errors.push(err instanceof Error ? err.message : 'Project authorization validation failed.');
      }
    }

    // Verify canonical plan hash integrity
    const recomputedHash = computeCanonicalPlanHash({
      planVersion: plan.planVersion,
      parentProvisioningRunId: plan.parentProvisioningRunId,
      tenantId: plan.tenantId,
      applicationInstanceId: plan.applicationInstanceId,
      schoolId: plan.schoolId,
      projectId: plan.projectId,
      environment: plan.environment,
      steps: plan.steps
    });
    if (recomputedHash !== plan.planHash) {
      errors.push('Execution plan integrity hash mismatch detected.');
    }

    for (const step of plan.steps) {
      if (!step.verificationProcedure?.trim()) {
        errors.push(`Step '${step.stepKey}' is missing a mandatory verificationProcedure.`);
      }
      if (!step.recoveryStrategy?.trim()) {
        errors.push(`Step '${step.stepKey}' is missing a documented recoveryStrategy.`);
      }
    }

    const valid = errors.length === 0;
    let updatedPlan = plan;
    if (valid && plan.status === 'PLANNED') {
      updatedPlan = await this.ledger.updateExecutionPlan({ ...plan, status: 'VALIDATED' }, principal);
    }

    const validation: PlanValidationResult = {
      valid,
      errors,
      requiresPiam: plan.requiresPiam,
      requiresProjectCreationApproval: plan.requiresProjectCreationApproval,
      destructiveStepKeys: plan.steps.filter(s => s.destructive || s.operation === 'decommission').map(s => s.stepKey)
    };

    await this.ledger.appendAuditEvent({
      planId: plan.planId,
      tenantId: plan.tenantId,
      targetProjectId: plan.projectId,
      requestedBy: plan.createdBy,
      executionIdentity: 'platform-admin-operator',
      action: 'execution_plan.validated',
      resourceIdentifier: plan.planId,
      verificationOutcome: valid ? 'passed' : 'failed',
      outcome: valid ? 'succeeded' : 'blocked',
      details: { errors }
    }, principal);

    return { plan: updatedPlan, validation };
  }

  /**
   * Approves and locks an execution plan as immutable.
   * Any subsequent modification requires creating a new plan version and re-approving.
   */
  async approvePlan(
    planId: string,
    approverIdentity: string,
    options?: { authorizationId?: string | null },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionPlan> {
    const plan = await this.ledger.getExecutionPlan(planId, principal);
    if (!plan) {
      throw new CsIimePlanningError('PLAN_NOT_FOUND', `Execution plan '${planId}' not found.`, 404);
    }
    if (plan.status === 'CANCELLED' || plan.status === 'SUPERSEDED') {
      throw new CsIimePlanningError(
        'INVALID_PLAN_STATE',
        `Cannot approve plan '${planId}' in state '${plan.status}'.`,
        409
      );
    }
    if (plan.status === 'PLANNED') {
      const { validation } = await this.validatePlan(planId, options, principal);
      if (!validation.valid) {
        throw new CsIimePlanningError(
          'INVALID_PLAN_STATE',
          `Execution plan validation failed: ${validation.errors.join('; ')}`,
          422
        );
      }
    }

    const approved: CsIimeExecutionPlan = {
      ...plan,
      status: 'APPROVED',
      immutable: true,
      approvedAt: new Date().toISOString()
    };
    const saved = await this.ledger.updateExecutionPlan(approved, principal);
    await this.ledger.appendAuditEvent({
      planId: saved.planId,
      tenantId: saved.tenantId,
      targetProjectId: saved.projectId,
      requestedBy: saved.createdBy,
      authorizedBy: approverIdentity.trim(),
      executionIdentity: 'platform-admin-operator',
      action: 'execution_plan.approved',
      resourceIdentifier: saved.planId,
      verificationOutcome: 'passed',
      outcome: 'succeeded',
      details: { planHash: saved.planHash, immutable: true }
    }, principal);
    return saved;
  }

  async createNewVersion(
    previousPlanId: string,
    revisedSteps: readonly Omit<CsIimePlanStepSpec, 'sequence'>[],
    createdBy: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionPlan> {
    const previous = await this.ledger.getExecutionPlan(previousPlanId, principal);
    if (!previous) {
      throw new CsIimePlanningError('PLAN_NOT_FOUND', `Execution plan '${previousPlanId}' not found.`, 404);
    }
    await this.ledger.updateExecutionPlan({ ...previous, status: 'SUPERSEDED' }, principal);
    return this.createPlan({
      parentProvisioningRunId: previous.parentProvisioningRunId,
      tenantId: previous.tenantId,
      applicationInstanceId: previous.applicationInstanceId,
      schoolId: previous.schoolId,
      projectId: previous.projectId,
      environment: previous.environment,
      steps: revisedSteps,
      createdBy,
      planVersion: previous.planVersion + 1
    }, principal);
  }

  async cancelPlan(
    planId: string,
    cancelledBy: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionPlan> {
    const plan = await this.ledger.getExecutionPlan(planId, principal);
    if (!plan) {
      throw new CsIimePlanningError('PLAN_NOT_FOUND', `Execution plan '${planId}' not found.`, 404);
    }
    const updated = await this.ledger.updateExecutionPlan({ ...plan, status: 'CANCELLED' }, principal);
    await this.ledger.appendAuditEvent({
      planId: updated.planId,
      tenantId: updated.tenantId,
      targetProjectId: updated.projectId,
      requestedBy: cancelledBy,
      executionIdentity: 'platform-admin-operator',
      action: 'execution_plan.cancelled',
      resourceIdentifier: updated.planId,
      verificationOutcome: 'not_applicable',
      outcome: 'succeeded'
    }, principal);
    return updated;
  }
}
