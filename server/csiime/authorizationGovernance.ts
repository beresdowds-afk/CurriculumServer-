/**
 * CS-IIME Authorization, Project Governance, PIAM Enforcement & Least-Privilege IAM Guard.
 *
 * Non-negotiable security invariants:
 *  - Project existence never implies authorization; every operation must bind to an active,
 *    non-expired, non-revoked `CsIimeProjectAuthorizationRecord` matching project, tenant,
 *    operation type, and resource type.
 *  - Privileged operations (GCP project creation, destructive mutations, IAM changes,
 *    billing/payment onboarding, production infrastructure mutations) fail closed unless
 *    independently verified by `PiamVerificationAdapter`.
 *  - Broad project-wide roles (`roles/owner`, `roles/editor`, `roles/iam.securityAdmin`,
 *    `roles/resourcemanager.organizationAdmin`) are permanently rejected.
 *  - Destructive operations require PIAM + ownership verification + dependency safety +
 *    recovery plan + a distinct confirmation token.
 */

import { randomUUID } from 'node:crypto';
import type {
  CsIimeExecutionContract,
  CsIimeExecutionPlan,
  CsIimeIamChangeRegisterEntry,
  CsIimeOperationType,
  CsIimePlanStepSpec,
  CsIimeProjectAuthorizationRecord,
  CsIimeResourceType
} from '../../packages/shared-types/src/csiime';
import { assertContractReadyForExecution } from './executionPolicyEngine';
import {
  assertPiamApprovalMatchesContract,
  evaluatePiamApprovalRequirement,
  hashProvisioningContract,
  InMemoryPiamApprovalConsumptionStore,
  UnavailablePiamVerificationAdapter,
  type PiamApprovalConsumptionStore,
  type PiamGovernanceAction,
  type PiamOperationRiskDecision,
  type PiamVerificationAdapter,
  type PiamVerificationResult
} from '../piamVerificationAdapter';
import type { TenantProvisioningContract } from '../tenantDatabaseProvisioner';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { sha256Hex, type CsIimeLedgerStore } from './ledgerRepository';

export const FORBIDDEN_BROAD_IAM_ROLES: readonly string[] = [
  'roles/owner',
  'roles/editor',
  'roles/iam.securityAdmin',
  'roles/resourcemanager.organizationAdmin',
  'roles/billing.admin'
];

export const APPROVED_CSIIME_EXECUTION_IDENTITIES: readonly string[] = [
  'curriculum-migration-worker',
  'curriculum-script-executor',
  'curriculum-ci-deployer',
  'curriculum-infra-provisioner',
  'platform-admin-operator',
  'domain-manager',
  'infrastructure-deployer',
  'project-factory'
];

export class CsIimeAuthorizationError extends Error {
  constructor(
    public readonly code:
      | 'PROJECT_NOT_AUTHORIZED'
      | 'PROJECT_AUTHORIZATION_EXPIRED'
      | 'PROJECT_AUTHORIZATION_REVOKED'
      | 'CROSS_TENANT_RESOURCE_FORBIDDEN'
      | 'OPERATION_NOT_AUTHORIZED'
      | 'RESOURCE_TYPE_NOT_AUTHORIZED'
      | 'UNAPPROVED_EXECUTION_IDENTITY'
      | 'PIAM_APPROVAL_REQUIRED'
      | 'PIAM_VERIFICATION_FAILED'
      | 'PIAM_APPROVAL_REPLAY_DETECTED'
      | 'PROJECT_CREATION_GATE_FAILED'
      | 'DESTRUCTIVE_OPERATION_BLOCKED'
      | 'FORBIDDEN_BROAD_IAM_ROLE'
      | 'OWNERSHIP_VERIFICATION_REQUIRED',
    message: string,
    public readonly httpStatus = 403
  ) {
    super(message);
    this.name = 'CsIimeAuthorizationError';
  }
}

export interface CsIimeProjectCreationGateInput {
  projectId: string;
  organizationOrFolder: string;
  billingConstraint: string;
  bootstrapScope: readonly string[];
  requestedBy: string;
  humanApprover: string;
  piamApprovalId: string;
  tenantId: string | null;
  schoolId?: string | null;
  applicationInstanceId?: string | null;
}

export interface CsIimeDestructiveGateInput {
  step: CsIimePlanStepSpec;
  targetProjectId: string;
  tenantId: string | null;
  ownershipVerified: boolean;
  hasActiveDependents: boolean;
  piamApprovalId?: string | null;
  destructiveConfirmationToken?: string | null;
}

export class CsIimeAuthorizationGovernance {
  private readonly piamAdapter: PiamVerificationAdapter;
  private readonly consumptionStore: PiamApprovalConsumptionStore;

  constructor(
    private readonly ledger: CsIimeLedgerStore,
    options?: {
      piamAdapter?: PiamVerificationAdapter;
      consumptionStore?: PiamApprovalConsumptionStore;
    }
  ) {
    // Fail-closed default when PIAM adapter is not configured
    this.piamAdapter = options?.piamAdapter ?? new UnavailablePiamVerificationAdapter();
    this.consumptionStore = options?.consumptionStore ?? new InMemoryPiamApprovalConsumptionStore();
  }

  isPiamConfigured(): boolean {
    return !(this.piamAdapter instanceof UnavailablePiamVerificationAdapter);
  }

  async checkPiamHealth(): Promise<{ configured: boolean; reachable: boolean; authenticated?: boolean; verifier: string; detail: string; checkedAt?: string }> {
    if (this.piamAdapter.checkHealth) {
      return this.piamAdapter.checkHealth();
    }
    const configured = this.isPiamConfigured();
    return {
      configured,
      reachable: configured,
      authenticated: configured,
      verifier: configured ? 'custom-piam-adapter' : 'unconfigured',
      detail: configured ? 'Custom PIAM verification adapter injected.' : 'PIAM verification adapter unconfigured.',
      checkedAt: new Date().toISOString()
    };
  }

  evaluateOperationPiamPolicy(input: {
    action: PiamGovernanceAction | string;
    destructive?: boolean;
    crossTenant?: boolean;
    escalatedToPrivileged?: boolean;
  }): PiamOperationRiskDecision {
    return evaluatePiamApprovalRequirement(input);
  }

  /**
   * Computes a deterministic SHA-256 scope hash binding the exact plan, project,
   * ordered operations, resource types, and target resource identifiers.
   */
  computePlanOperationScopeHash(plan: CsIimeExecutionPlan): string {
    return sha256Hex({
      planId: plan.planId,
      projectId: plan.projectId,
      tenantId: plan.tenantId ?? null,
      schoolId: plan.schoolId ?? null,
      applicationInstanceId: plan.applicationInstanceId ?? null,
      steps: (Array.isArray(plan.steps) ? plan.steps : []).map(step => ({
        stepIndex: step.stepIndex,
        operation: step.operation,
        resourceType: step.resourceType,
        resourceIdentifier: step.resourceIdentifier,
        targetProjectId: step.targetProjectId ?? plan.projectId,
        destructive: Boolean(step.destructive)
      }))
    });
  }

  private async enforceServerSideApprovalConsumption(params: {
    approvalId: string;
    contractHash: string;
    operation: 'tenant_database_storage_provisioning' | 'csiime_governed_execution';
    operationScopeHash: string;
    tenantId: string;
    applicationInstanceId: string;
    targetProjectId: string | null;
    region: string;
    requesterIdentity: string;
    result: PiamVerificationResult;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const consumedAt = new Date().toISOString();
    const outcome = await this.consumptionStore.recordConsumptionAtomically({
      approvalId: params.approvalId,
      contractHash: params.contractHash,
      operation: params.operation,
      operationScopeHash: params.operationScopeHash,
      tenantId: params.tenantId,
      applicationInstanceId: params.applicationInstanceId,
      targetProjectId: params.targetProjectId,
      region: params.region,
      requesterIdentity: params.requesterIdentity,
      approverIdentity: params.result.approverIdentity || 'unknown',
      verifier: params.result.verifier || 'piam',
      evidenceReference: params.result.evidenceReference || 'unreferenced',
      evidenceHash: params.result.evidenceHash || sha256Hex(params.approvalId),
      expiresAt: params.result.expiresAt ?? null,
      consumedAt,
      metadata: params.metadata
    });

    if (outcome.consumed === false) {
      await this.ledger.appendAuditEvent({
        requestedBy: params.requesterIdentity,
        authorizedBy: outcome.existing.approverIdentity,
        executionIdentity: 'platform-admin-operator',
        action: 'piam.approval.replay_blocked',
        resourceIdentifier: params.approvalId,
        verificationOutcome: 'failed',
        outcome: 'blocked',
        details: {
          approvalId: params.approvalId,
          originalConsumedAt: outcome.existing.consumedAt,
          originalContractHash: outcome.existing.contractHash,
          attemptedContractHash: params.contractHash,
          originalOperationScopeHash: outcome.existing.operationScopeHash ?? null,
          attemptedOperationScopeHash: params.operationScopeHash
        }
      });
      throw new CsIimeAuthorizationError(
        'PIAM_APPROVAL_REPLAY_DETECTED',
        `PIAM approval '${params.approvalId}' has already been consumed at ${outcome.existing.consumedAt} and cannot be replayed or reused.`,
        409
      );
    }

    await this.ledger.appendAuditEvent({
      requestedBy: params.requesterIdentity,
      authorizedBy: params.result.approverIdentity || 'piam-approver',
      executionIdentity: 'platform-admin-operator',
      action: 'piam.approval.consumed',
      resourceIdentifier: params.approvalId,
      verificationOutcome: 'passed',
      outcome: 'succeeded',
      details: {
        approvalId: params.approvalId,
        contractHash: params.contractHash,
        operationScopeHash: params.operationScopeHash,
        operation: params.operation,
        targetProjectId: params.targetProjectId,
        evidenceReference: params.result.evidenceReference,
        consumedAt
      }
    });
  }

  assertApprovedExecutionIdentity(identity: string): void {
    if (!identity?.trim() || !APPROVED_CSIIME_EXECUTION_IDENTITIES.includes(identity.trim())) {
      throw new CsIimeAuthorizationError(
        'UNAPPROVED_EXECUTION_IDENTITY',
        `Execution identity '${identity}' is not in the CS-IIME approved least-privilege identity allowlist.`,
        403
      );
    }
  }

  assertLeastPrivilegeRole(roleOrPermission: string): void {
    const normalized = roleOrPermission.trim();
    if (FORBIDDEN_BROAD_IAM_ROLES.some(r => r.toLowerCase() === normalized.toLowerCase())) {
      throw new CsIimeAuthorizationError(
        'FORBIDDEN_BROAD_IAM_ROLE',
        `Broad IAM role '${normalized}' violates least-privilege policy and is strictly forbidden.`,
        403
      );
    }
  }

  /**
   * Registers an authoritative project authorization record bound to a project,
   * optional tenant/school, approved operations, approved resource types, and expiry.
   */
  async registerProjectAuthorization(
    input: {
      projectId: string;
      projectNumber: string;
      organizationOrFolder?: string | null;
      ownershipScope: 'platform' | 'tenant_dedicated';
      tenantId?: string | null;
      schoolId?: string | null;
      approvedOperations: readonly CsIimeOperationType[];
      approvedResourceTypes: readonly CsIimeResourceType[];
      billingConstraint: string;
      piamApprovalId?: string | null;
      approvedBy: string;
      expiresAt: string;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeProjectAuthorizationRecord> {
    if (!input.projectId.trim() || !input.projectNumber.trim() || !input.approvedBy.trim()) {
      throw new CsIimeAuthorizationError(
        'PROJECT_NOT_AUTHORIZED',
        'projectId, projectNumber, and approvedBy are required to register a project authorization.',
        400
      );
    }
    if (input.ownershipScope === 'tenant_dedicated' && !input.tenantId?.trim()) {
      throw new CsIimeAuthorizationError(
        'CROSS_TENANT_RESOURCE_FORBIDDEN',
        'Tenant-dedicated project authorizations must bind explicitly to a tenantId.',
        400
      );
    }
    if (input.ownershipScope === 'platform' && input.tenantId) {
      throw new CsIimeAuthorizationError(
        'CROSS_TENANT_RESOURCE_FORBIDDEN',
        'Platform-scoped project authorizations must not bind to a single tenantId.',
        400
      );
    }

    const issuedAt = new Date().toISOString();
    if (Date.parse(input.expiresAt) <= Date.parse(issuedAt)) {
      throw new CsIimeAuthorizationError(
        'PROJECT_AUTHORIZATION_EXPIRED',
        'Project authorization expiresAt must be in the future.',
        400
      );
    }

    const authorizationId = randomUUID();
    const record: CsIimeProjectAuthorizationRecord = {
      authorizationId,
      projectId: input.projectId.trim(),
      projectNumber: input.projectNumber.trim(),
      organizationOrFolder: input.organizationOrFolder?.trim() || null,
      ownershipScope: input.ownershipScope,
      tenantId: input.tenantId?.trim() || null,
      schoolId: input.schoolId?.trim() || null,
      approvedOperations: [...new Set(input.approvedOperations)],
      approvedResourceTypes: [...new Set(input.approvedResourceTypes)],
      billingConstraint: input.billingConstraint.trim() || 'explicit-billing-budget-required',
      piamApprovalId: input.piamApprovalId?.trim() || null,
      approvalEvidenceHash: sha256Hex({
        authorizationId,
        projectId: input.projectId.trim(),
        projectNumber: input.projectNumber.trim(),
        ownershipScope: input.ownershipScope,
        tenantId: input.tenantId ?? null,
        approvedOperations: input.approvedOperations,
        approvedResourceTypes: input.approvedResourceTypes,
        approvedBy: input.approvedBy.trim(),
        issuedAt,
        expiresAt: input.expiresAt
      }),
      approvedBy: input.approvedBy.trim(),
      status: 'active',
      issuedAt,
      expiresAt: input.expiresAt,
      revokedAt: null,
      revocationReason: null
    };

    const saved = await this.ledger.saveProjectAuthorization(record, principal);
    await this.ledger.appendAuditEvent({
      tenantId: saved.tenantId,
      targetProjectId: saved.projectId,
      requestedBy: saved.approvedBy,
      authorizedBy: saved.approvedBy,
      executionIdentity: 'platform-admin-operator',
      action: 'project_authorization.registered',
      resourceIdentifier: saved.projectId,
      verificationOutcome: 'passed',
      outcome: 'succeeded',
      details: {
        authorizationId: saved.authorizationId,
        ownershipScope: saved.ownershipScope,
        approvedOperations: saved.approvedOperations,
        expiresAt: saved.expiresAt
      }
    }, principal);

    return saved;
  }

  /**
   * Validates that an authorization exists, is active, non-expired, non-revoked,
   * matches tenant ownership boundaries, and permits every operation and resource type.
   */
  async validateProjectAuthorization(
    input: {
      projectId: string;
      tenantId: string | null;
      operations: readonly CsIimeOperationType[];
      resourceTypes: readonly CsIimeResourceType[];
      authorizationId?: string | null;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeProjectAuthorizationRecord> {
    const candidates = input.authorizationId
      ? [await this.ledger.getProjectAuthorization(input.authorizationId, principal)].filter(
          (r): r is CsIimeProjectAuthorizationRecord => Boolean(r)
        )
      : await this.ledger.listProjectAuthorizations({ projectId: input.projectId }, principal);

    if (candidates.length === 0) {
      throw new CsIimeAuthorizationError(
        'PROJECT_NOT_AUTHORIZED',
        `GCP project '${input.projectId}' has no registered CS-IIME project authorization record.`,
        403
      );
    }

    // Match projectId strictly
    const matchingProject = candidates.filter(c => c.projectId === input.projectId);
    if (matchingProject.length === 0) {
      throw new CsIimeAuthorizationError(
        'PROJECT_NOT_AUTHORIZED',
        `Supplied authorization record does not match target project '${input.projectId}'.`,
        403
      );
    }

    // Check active status (distinguish revoked vs expired for clear audit trail)
    const nonRevoked = matchingProject.filter(c => c.status !== 'revoked');
    if (nonRevoked.length === 0) {
      throw new CsIimeAuthorizationError(
        'PROJECT_AUTHORIZATION_REVOKED',
        `Project authorization for '${input.projectId}' has been revoked.`,
        403
      );
    }

    const now = Date.now();
    const active = nonRevoked.filter(c => c.status === 'active' && Date.parse(c.expiresAt) > now);
    if (active.length === 0) {
      throw new CsIimeAuthorizationError(
        'PROJECT_AUTHORIZATION_EXPIRED',
        `Project authorization for '${input.projectId}' has expired.`,
        403
      );
    }

    // Enforce tenant isolation: a tenant-dedicated project is NEVER accessible by another tenant
    const tenantMatched = active.find(rec => {
      if (rec.ownershipScope === 'tenant_dedicated') {
        return input.tenantId !== null && rec.tenantId === input.tenantId;
      }
      // Platform-scoped project authorizes platform ops and shared-infrastructure tenant ops
      return true;
    });

    if (!tenantMatched) {
      throw new CsIimeAuthorizationError(
        'CROSS_TENANT_RESOURCE_FORBIDDEN',
        `Target project '${input.projectId}' is bound to a different tenant boundary and cannot be accessed by tenant '${input.tenantId ?? 'none'}'.`,
        403
      );
    }

    for (const op of input.operations) {
      if (!tenantMatched.approvedOperations.includes(op)) {
        throw new CsIimeAuthorizationError(
          'OPERATION_NOT_AUTHORIZED',
          `Operation '${op}' is not permitted by authorization '${tenantMatched.authorizationId}' on project '${input.projectId}'.`,
          403
        );
      }
    }

    for (const rt of input.resourceTypes) {
      if (!tenantMatched.approvedResourceTypes.includes(rt)) {
        throw new CsIimeAuthorizationError(
          'RESOURCE_TYPE_NOT_AUTHORIZED',
          `Resource type '${rt}' is not permitted by authorization '${tenantMatched.authorizationId}' on project '${input.projectId}'.`,
          403
        );
      }
    }

    return tenantMatched;
  }

  /**
   * Verifies privileged approval through the independent PiamVerificationAdapter (fail-closed),
   * binds deterministically to the plan's exact operations/resources/project, and atomically
   * consumes the approval server-side to prevent cross-replica replay.
   */
  async verifyPrivilegedPiamApproval(input: {
    approvalId?: string | null;
    plan: CsIimeExecutionPlan;
    requesterIdentity: string;
    operation?: 'tenant_database_storage_provisioning';
  }): Promise<PiamVerificationResult> {
    const approvalId = input.approvalId?.trim();
    if (!approvalId) {
      throw new CsIimeAuthorizationError(
        'PIAM_APPROVAL_REQUIRED',
        `Execution plan '${input.plan.planId}' requires an independent PIAM approval ID before execution.`,
        403
      );
    }

    // Fast-fail pre-check before hitting remote PIAM on an already-consumed approval ID
    const alreadyConsumed = await this.consumptionStore.getConsumption(approvalId);
    if (alreadyConsumed) {
      throw new CsIimeAuthorizationError(
        'PIAM_APPROVAL_REPLAY_DETECTED',
        `PIAM approval '${approvalId}' was already consumed at ${alreadyConsumed.consumedAt} and cannot be replayed.`,
        409
      );
    }

    const operationScopeHash = this.computePlanOperationScopeHash(input.plan);
    const deterministicIssuedAt = input.plan.createdAt || '2026-01-01T00:00:00.000Z';
    const issuedMs = Number.isFinite(Date.parse(deterministicIssuedAt))
      ? Date.parse(deterministicIssuedAt)
      : Date.now();
    const deterministicExpiresAt = new Date(issuedMs + 900_000).toISOString();

    const contract: TenantProvisioningContract = {
      version: 1,
      contractId: input.plan.planId,
      approvalId,
      tenantId: input.plan.tenantId ?? 'platform-control-plane',
      applicationInstanceId: input.plan.applicationInstanceId ?? input.plan.planId,
      issuer: 'curriculum-server-csiime',
      audience: 'curriculum-tenant-database-provisioner',
      issuedAt: deterministicIssuedAt,
      expiresAt: deterministicExpiresAt,
      databaseStrategy: input.plan.tenantId ? 'shared_schema_isolated' : 'dedicated_customer_gcp_project',
      storageStrategy: 'platform_storage',
      region: 'europe-west1',
      customerProjectId: input.plan.projectId
    };

    const request = {
      approvalId,
      contractHash: hashProvisioningContract(contract),
      contract,
      operation: input.operation ?? ('tenant_database_storage_provisioning' as const),
      requesterIdentity: input.requesterIdentity.trim(),
      schoolId: input.plan.schoolId,
      region: 'europe-west1',
      authorizationPolicyHash: operationScopeHash,
      operationScopeHash
    };

    const result = await this.piamAdapter.verifyAndConsume(request);
    try {
      assertPiamApprovalMatchesContract(request, result);
    } catch (err: unknown) {
      throw new CsIimeAuthorizationError(
        'PIAM_VERIFICATION_FAILED',
        err instanceof Error ? err.message : 'PIAM_APPROVAL_INVALID',
        403
      );
    }

    await this.enforceServerSideApprovalConsumption({
      approvalId,
      contractHash: request.contractHash,
      operation: request.operation,
      operationScopeHash,
      tenantId: contract.tenantId,
      applicationInstanceId: contract.applicationInstanceId,
      targetProjectId: contract.customerProjectId ?? null,
      region: request.region,
      requesterIdentity: request.requesterIdentity,
      result,
      metadata: {
        planId: input.plan.planId,
        stepCount: input.plan.steps.length
      }
    });

    return result;
  }

  /**
   * Verifies independent PIAM approval bound directly to an immutable CsIimeExecutionContract
   * and its canonical SHA-256 `contractHash` before Path B GitHub Actions dispatch, and atomically
   * consumes the approval server-side to prevent replay across replicas.
   */
  async verifyGovernedContractPiamApproval(input: {
    approvalId?: string | null;
    contract: CsIimeExecutionContract;
    requesterIdentity: string;
  }): Promise<PiamVerificationResult> {
    const approvalId = input.approvalId?.trim();
    if (!approvalId) {
      throw new CsIimeAuthorizationError(
        'PIAM_APPROVAL_REQUIRED',
        `Execution contract '${input.contract.contractId}' requires an independent PIAM approval ID before governed dispatch.`,
        403
      );
    }

    const alreadyConsumed = await this.consumptionStore.getConsumption(approvalId);
    if (alreadyConsumed) {
      throw new CsIimeAuthorizationError(
        'PIAM_APPROVAL_REPLAY_DETECTED',
        `PIAM approval '${approvalId}' was already consumed at ${alreadyConsumed.consumedAt} and cannot be replayed.`,
        409
      );
    }

    try {
      assertContractReadyForExecution(input.contract);
    } catch (err: unknown) {
      throw new CsIimeAuthorizationError(
        'PIAM_VERIFICATION_FAILED',
        err instanceof Error ? err.message : 'EXECUTION_CONTRACT_INVALID',
        403
      );
    }

    const operationScopeHash = sha256Hex({
      contractId: input.contract.contractId,
      contractHash: input.contract.contractHash,
      operationType: input.contract.operationType,
      targetProjectId: input.contract.targetProjectId,
      region: input.contract.region,
      tenantId: input.contract.tenantId ?? null,
      schoolId: input.contract.schoolId ?? null,
      applicationInstanceId: input.contract.applicationInstanceId ?? null,
      infrastructureArchitecture: input.contract.infrastructureArchitecture
    });

    const mappedContract: TenantProvisioningContract = {
      version: 1,
      contractId: input.contract.contractId,
      approvalId,
      tenantId: input.contract.tenantId ?? 'platform-control-plane',
      applicationInstanceId: input.contract.applicationInstanceId ?? input.contract.contractId,
      issuer: 'curriculum-server-csiime',
      audience: 'curriculum-tenant-database-provisioner',
      issuedAt: input.contract.issuedAt,
      expiresAt: input.contract.approvalExpiry,
      databaseStrategy:
        input.contract.infrastructureArchitecture === 'dedicated_gcp_project'
          ? 'dedicated_customer_gcp_project'
          : 'shared_schema_isolated',
      storageStrategy: 'platform_storage',
      region: input.contract.region,
      customerProjectId: input.contract.targetProjectId
    };

    const request = {
      approvalId,
      contractHash: input.contract.contractHash,
      contract: mappedContract,
      operation: 'csiime_governed_execution' as const,
      requesterIdentity: input.requesterIdentity.trim(),
      schoolId: input.contract.schoolId,
      region: input.contract.region,
      authorizationPolicyHash: sha256Hex(input.contract.approvalPolicy),
      operationScopeHash
    };

    const result = await this.piamAdapter.verifyAndConsume(request);
    try {
      assertPiamApprovalMatchesContract(request, result);
    } catch (err: unknown) {
      throw new CsIimeAuthorizationError(
        'PIAM_VERIFICATION_FAILED',
        err instanceof Error ? err.message : 'PIAM_APPROVAL_INVALID',
        403
      );
    }

    await this.enforceServerSideApprovalConsumption({
      approvalId,
      contractHash: request.contractHash,
      operation: request.operation,
      operationScopeHash,
      tenantId: mappedContract.tenantId,
      applicationInstanceId: mappedContract.applicationInstanceId,
      targetProjectId: mappedContract.customerProjectId ?? null,
      region: request.region,
      requesterIdentity: request.requesterIdentity,
      result,
      metadata: {
        contractId: input.contract.contractId,
        operationType: input.contract.operationType
      }
    });

    return result;
  }

  /**
   * Section 9.3 — Strict governance gate for new GCP project creation.
   */
  async verifyNewProjectCreationGate(
    input: CsIimeProjectCreationGateInput,
    plan: CsIimeExecutionPlan
  ): Promise<PiamVerificationResult> {
    if (!input.organizationOrFolder?.trim() ||
        !input.billingConstraint?.trim() ||
        !input.humanApprover?.trim() ||
        input.humanApprover.trim() === input.requestedBy.trim() ||
        !Array.isArray(input.bootstrapScope) ||
        input.bootstrapScope.length === 0) {
      throw new CsIimeAuthorizationError(
        'PROJECT_CREATION_GATE_FAILED',
        'New GCP project creation requires organizationOrFolder, billingConstraint, non-empty bootstrapScope, and separated human approver.',
        403
      );
    }
    return this.verifyPrivilegedPiamApproval({
      approvalId: input.piamApprovalId,
      plan,
      requesterIdentity: input.requestedBy
    });
  }

  /**
   * Sections 6.4 & 13.3 — Strict safety gate for destructive infrastructure operations.
   */
  assertDestructiveOperationAllowed(input: CsIimeDestructiveGateInput): void {
    if (!input.step.destructive && input.step.operation !== 'decommission') {
      return;
    }
    if (!input.ownershipVerified) {
      throw new CsIimeAuthorizationError(
        'OWNERSHIP_VERIFICATION_REQUIRED',
        `Destructive operation on '${input.step.resourceIdentifier}' blocked: resource ownership has not been verified.`,
        403
      );
    }
    if (input.hasActiveDependents) {
      throw new CsIimeAuthorizationError(
        'DESTRUCTIVE_OPERATION_BLOCKED',
        `Destructive operation on '${input.step.resourceIdentifier}' blocked: active dependent resources exist.`,
        409
      );
    }
    if (!input.step.recoveryStrategy?.trim()) {
      throw new CsIimeAuthorizationError(
        'DESTRUCTIVE_OPERATION_BLOCKED',
        `Destructive operation on '${input.step.resourceIdentifier}' requires a documented recovery strategy.`,
        400
      );
    }
    if (!input.piamApprovalId?.trim()) {
      throw new CsIimeAuthorizationError(
        'PIAM_APPROVAL_REQUIRED',
        `Destructive operation on '${input.step.resourceIdentifier}' requires PIAM approval.`,
        403
      );
    }
    if (!input.destructiveConfirmationToken?.trim() ||
        input.destructiveConfirmationToken.trim() === input.piamApprovalId.trim()) {
      throw new CsIimeAuthorizationError(
        'DESTRUCTIVE_OPERATION_BLOCKED',
        `Destructive operation on '${input.step.resourceIdentifier}' requires a separate destructiveConfirmationToken distinct from piamApprovalId.`,
        403
      );
    }
  }

  /**
   * Registers an IAM Change Register entry while rejecting overly broad roles.
   */
  async registerIamChange(
    input: Omit<CsIimeIamChangeRegisterEntry, 'entryId' | 'status' | 'createdAt' | 'updatedAt' | 'verificationEvidence'>,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeIamChangeRegisterEntry> {
    this.assertLeastPrivilegeRole(input.permissionOrRole);
    if (!input.principal.trim() || !input.resourceScope.trim() || !input.approver.trim() || !input.removalProcedure.trim()) {
      throw new CsIimeAuthorizationError(
        'OPERATION_NOT_AUTHORIZED',
        'IAM change entry requires principal, resourceScope, approver, and removalProcedure.',
        400
      );
    }
    const now = new Date().toISOString();
    const entry: CsIimeIamChangeRegisterEntry = {
      entryId: randomUUID(),
      ...input,
      verificationEvidence: null,
      status: 'proposed',
      createdAt: now,
      updatedAt: now
    };
    const saved = await this.ledger.saveIamChangeEntry(entry, principal);
    await this.ledger.appendAuditEvent({
      requestedBy: input.approver,
      authorizedBy: input.approver,
      executionIdentity: 'platform-admin-operator',
      action: 'iam_change_register.recorded',
      resourceIdentifier: input.resourceScope,
      verificationOutcome: 'not_applicable',
      outcome: 'succeeded',
      details: {
        entryId: saved.entryId,
        principal: saved.principal,
        permissionOrRole: saved.permissionOrRole,
        duration: saved.duration
      }
    }, principal);
    return saved;
  }
}
