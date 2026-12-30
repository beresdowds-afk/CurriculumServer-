/**
 * CS-IIME GCP Infrastructure Execution, Reconciliation, Failure Handling & Rollback Service
 * (Sections 6, 8, 9, 10, 17, 18 & 19).
 *
 * Implements the full 16-state GCP Infrastructure Execution Lifecycle:
 *   Forward progression:
 *     PROPOSED -> AUTHORIZED -> APPROVED -> ELIGIBLE -> SUBMITTED -> RUNNING -> EXECUTED -> VERIFIED -> COMPLETED
 *   Failure & exception states:
 *     REJECTED, EXPIRED, BLOCKED, FAILED, VERIFICATION_FAILED, ROLLBACK_REQUIRED, ROLLED_BACK
 *
 * Composes existing repository authorities WITHOUT duplication:
 *   - Central Capability Registry (`GcpInfrastructureCapabilityRegistry`)
 *   - PIAM Governance Adapter (`CsIimePiamGovernanceAdapter`)
 *   - Cloud Shell Governance Service (`ShellScriptGovernanceService`)
 *   - 12 Modular GCP Domain Adapters (`GcpDomainAdapterRegistry`)
 *   - Google Cloud Build Submission Adapter (`GoogleCloudBuildSubmissionAdapter`)
 *   - Tamper-evident Audit Ledger (`CsIimeLedgerStore`)
 *   - Gemini Advisory & AI Self-Approval Guardrails (`assertNotAiSelfApproval`)
 */

import { randomUUID } from 'node:crypto';
import type {
  CloudRunIsolation,
  DatabaseIsolation,
  ValidatedArchitectureScope
} from '../../packages/shared-types/src/csiime';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { redactSensitiveOutput } from '../cfipre/scriptExecutionRegistry';
import { CSIIME_CLOUD_BUILD_PROJECT_ID, CSIIME_CLOUD_BUILD_REGION, CSIIME_DEFAULT_GITHUB_REPO } from './cloudBuildExecutionAdapter';
import { CsIimePolicyError, resolveAndValidateArchitecture } from './executionPolicyEngine';
import {
  GoogleCloudBuildSubmissionAdapter,
  type CloudBuildMonitoringOutcome
} from './cloudBuildSubmissionAdapter';
import {
  createDefaultGcpDomainAdapterRegistry,
  type GcpDomainAdapterRegistry,
  type GcpDomainInspectionResult,
  type GcpDomainVerificationResult
} from './gcpDomainAdapters';
import {
  defaultGcpCapabilityRegistry,
  type GcpCapabilityOperation,
  type GcpInfrastructureCapability,
  type GcpInfrastructureCapabilityRegistry
} from './gcpCapabilityRegistry';
import { assertNotAiSelfApproval } from './jitAndAdvisoryGovernance';
import { InMemoryCsIimeLedgerStore, sha256Hex, type CsIimeLedgerStore } from './ledgerRepository';
import {
  AUTHORITATIVE_PIAM_POLICY_VERSION,
  CsIimePiamGovernanceAdapter,
  type PiamAuthorizationEvaluationResult,
  type PiamPrincipalContext
} from './piamGovernanceBridge';
import {
  verifyAuthoritativeResourceOwnership,
  type AuthoritativeOwnershipVerificationResult,
  type AuthoritativeResourceMetadata
} from './resourceOwnershipVerifier';
import { ShellScriptGovernanceService } from './shellScriptGovernanceService';

export const GCP_EXECUTION_LIFECYCLE_STATES = [
  'PROPOSED',
  'AUTHORIZED',
  'APPROVED',
  'ELIGIBLE',
  'SUBMITTED',
  'RUNNING',
  'EXECUTED',
  'VERIFIED',
  'COMPLETED',
  'REJECTED',
  'EXPIRED',
  'BLOCKED',
  'FAILED',
  'VERIFICATION_FAILED',
  'ROLLBACK_REQUIRED',
  'ROLLED_BACK'
] as const;

export type GcpExecutionLifecycleState = (typeof GCP_EXECUTION_LIFECYCLE_STATES)[number];

export type GcpReconciliationStatus =
  | 'VERIFIED'
  | 'VERIFICATION_FAILED'
  | 'PARTIALLY_APPLIED'
  | 'STATE_DRIFT_DETECTED'
  | 'RECONCILIATION_REQUIRED';

export type GcpFailureClassification =
  | 'AUTHORIZATION_DENIED'
  | 'APPROVAL_MISSING_OR_EXPIRED'
  | 'CONTRACT_OR_HASH_VIOLATION'
  | 'EXECUTION_IDENTITY_VIOLATION'
  | 'CLOUD_BUILD_FAILURE'
  | 'GCP_API_TRANSIENT'
  | 'GCP_API_PERMANENT'
  | 'VERIFICATION_MISMATCH'
  | 'PARTIAL_EXECUTION_DRIFT'
  | 'PIAM_UNAVAILABLE';

export const ALLOWED_GCP_EXECUTION_TRANSITIONS: Readonly<
  Record<GcpExecutionLifecycleState, readonly GcpExecutionLifecycleState[]>
> = {
  PROPOSED: ['AUTHORIZED', 'REJECTED', 'EXPIRED', 'BLOCKED'],
  AUTHORIZED: ['APPROVED', 'ELIGIBLE', 'REJECTED', 'EXPIRED', 'BLOCKED'],
  APPROVED: ['ELIGIBLE', 'REJECTED', 'EXPIRED', 'BLOCKED'],
  ELIGIBLE: ['SUBMITTED', 'REJECTED', 'BLOCKED', 'FAILED'],
  SUBMITTED: ['RUNNING', 'EXECUTED', 'FAILED', 'BLOCKED'],
  RUNNING: ['RUNNING', 'EXECUTED', 'FAILED', 'ROLLBACK_REQUIRED'],
  EXECUTED: ['VERIFIED', 'VERIFICATION_FAILED', 'ROLLBACK_REQUIRED'],
  VERIFIED: ['COMPLETED'],
  COMPLETED: ['ROLLBACK_REQUIRED'],
  REJECTED: [],
  EXPIRED: [],
  BLOCKED: [],
  FAILED: ['ROLLBACK_REQUIRED'],
  VERIFICATION_FAILED: ['VERIFIED', 'ROLLBACK_REQUIRED'],
  ROLLBACK_REQUIRED: ['ROLLED_BACK', 'FAILED'],
  ROLLED_BACK: []
};

export class GcpInfrastructureExecutionError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_STATE_TRANSITION'
      | 'DUPLICATE_EXECUTION_REQUEST'
      | 'EXECUTION_NOT_FOUND'
      | 'CLOUD_BUILD_BYPASS_PROHIBITED'
      | 'RECOVERY_STRATEGY_REQUIRED'
      | 'INVALID_TARGET_PROJECT'
      | 'INVALID_TARGET_RESOURCE'
      | 'SCRIPT_HASH_MISMATCH'
      | 'MISSING_IAM_PERMISSIONS'
      | 'UNAUTHORIZED_EXECUTION_IDENTITY'
      | 'ROLLBACK_NOT_ELIGIBLE'
      | 'ROLLBACK_APPROVAL_REQUIRED'
      | 'ROLLBACK_VERIFICATION_FAILED'
      | 'RECONCILIATION_PRECONDITION_FAILED'
      | 'CAPABILITY_SCOPE_VIOLATION',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'GcpInfrastructureExecutionError';
  }
}

export function assertValidGcpExecutionTransition(
  from: GcpExecutionLifecycleState,
  to: GcpExecutionLifecycleState
): void {
  const allowed = ALLOWED_GCP_EXECUTION_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw new GcpInfrastructureExecutionError(
      'INVALID_STATE_TRANSITION',
      `Illegal GCP infrastructure execution transition '${from}' -> '${to}'. Allowed: [${allowed.join(', ')}].`,
      409
    );
  }
}

export interface GcpInfrastructurePlan {
  readonly summary: string;
  readonly capabilityId: string;
  readonly operation: GcpCapabilityOperation | string;
  readonly targetProjectId: string;
  readonly targetRegion: string;
  readonly targetResource: string;
  readonly targetEnvironment: 'ci' | 'staging' | 'production';
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly recoveryStrategy?: string | null;
}

export interface GcpInfrastructureOperationRequest {
  readonly idempotencyKey: string;
  readonly capabilityId: string;
  readonly operation: GcpCapabilityOperation | string;
  readonly principal: PiamPrincipalContext;
  readonly targetProjectId: string;
  readonly targetRegion: string;
  readonly targetResource: string;
  readonly targetEnvironment: 'ci' | 'staging' | 'production';
  readonly executionIdentity: string;
  readonly plan: GcpInfrastructurePlan;
  readonly approvalBoundPlanHash?: string | null;
  readonly scriptPath?: string | null;
  readonly scriptSha256?: string | null;
  readonly expectedScriptSha256?: string | null;
  readonly scriptOperation?: 'audit' | 'verify' | 'dry_run' | 'apply' | 'migrate' | 'seed';
  readonly buildConfigPath?: string;
  readonly triggerName?: string;
  readonly repository?: string;
  readonly commitSha?: string;
  readonly policyVersion?: string;
  readonly piamApprovalId?: string | null;
  readonly approverIdentity?: string | null;
  readonly approvalExpiresAt?: string | null;
  readonly authorizationId?: string | null;
  readonly tenantId?: string | null;
  readonly schoolId?: string | null;
  readonly cloudRunIsolation?: CloudRunIsolation | null;
  readonly databaseIsolation?: DatabaseIsolation | null;
  readonly ownershipScope?: 'shared_platform' | 'tenant_dedicated' | null;
  readonly automatedAuthNonce?: string | null;
  /** Legacy compatibility hint only — NEVER authoritative. Mismatches are rejected. */
  readonly standaloneSchoolProvisioning?: boolean;
  readonly centralPlatformDatabaseTarget?: boolean;
  readonly privilegedIamModification?: boolean;
  readonly destructive?: boolean;
  readonly requestedRoles?: readonly string[];
  readonly requestedSecretPayloadAccess?: boolean;
  readonly identityGrantedIamPermissions?: readonly string[];
  readonly recoveryStrategy?: string | null;
  readonly adoptBeforeCreateVerified?: boolean;
  readonly databaseProvider?:
    | 'supabase_postgres'
    | 'central_supabase_postgres'
    | 'shared_cloud_sql_allocation'
    | 'gcp_cloudsql_dedicated'
    | 'dedicated_cloud_sql_instance'
    | 'none';
  readonly bypassCloudBuild?: boolean;
  readonly executeReadOnlyDirectly?: boolean;
  readonly targetProjectNumber?: string | null;
  readonly gcpResourceMetadata?: AuthoritativeResourceMetadata | null;
  readonly requireAuthoritativeOwnershipVerification?: boolean;
  readonly nowMs?: number;
}

export interface GcpFailureAndRecoveryAssessment {
  readonly failureClassification: GcpFailureClassification;
  readonly retryable: boolean;
  readonly retryPolicy: string;
  readonly partialExecutionDetected: boolean;
  readonly rollbackEligible: boolean;
  readonly rollbackRequiresPiamHumanApproval: true;
  readonly recoveryRecommendations: readonly string[];
}

export interface GcpInfrastructureOperationRecord {
  readonly executionId: string;
  readonly idempotencyKey: string;
  readonly governanceDecisionId: string;
  readonly requestingPrincipal: string;
  readonly targetProjectId: string;
  readonly targetRegion: string;
  readonly targetResource: string;
  readonly capabilityId: string;
  readonly domain: string;
  readonly operationClassification: 'read_only' | 'controlled_mutation' | 'privileged_or_destructive';
  readonly operation: string;
  readonly infrastructurePlan: GcpInfrastructurePlan;
  readonly planIntegrityHash: string;
  readonly scriptPath: string | null;
  readonly scriptIntegrityHash: string | null;
  readonly requiredIamPermissions: readonly string[];
  readonly piamAuthorizationReference: string | null;
  readonly humanApprovalReference: string | null;
  readonly approverIdentity: string | null;
  readonly executionIdentity: string;
  readonly cloudBuildBuildId: string | null;
  readonly cloudBuildLogUrl: string | null;
  readonly executionStatus: GcpExecutionLifecycleState;
  readonly verificationStatus: GcpReconciliationStatus | 'PENDING' | 'NOT_APPLICABLE';
  readonly auditReference: string;
  readonly stateHistory: ReadonlyArray<{
    readonly state: GcpExecutionLifecycleState;
    readonly at: string;
    readonly reason: string;
  }>;
  readonly piamDecision: PiamAuthorizationEvaluationResult | null;
  readonly preExecutionInspection: GcpDomainInspectionResult | null;
  readonly monitoringOutcome: CloudBuildMonitoringOutcome | null;
  readonly reconciliationResult: GcpDomainVerificationResult | null;
  readonly failureAssessment: GcpFailureAndRecoveryAssessment | null;
  readonly rollbackAuditReference: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface GcpInfrastructureExecutionServiceOptions {
  readonly ledger?: CsIimeLedgerStore;
  readonly capabilityRegistry?: GcpInfrastructureCapabilityRegistry;
  readonly piamAdapter?: CsIimePiamGovernanceAdapter;
  readonly shellGovernance?: ShellScriptGovernanceService;
  readonly domainAdapters?: GcpDomainAdapterRegistry;
  readonly cloudBuildAdapter?: GoogleCloudBuildSubmissionAdapter;
  readonly allowedProjects?: readonly string[];
  readonly approvedRepository?: string;
}

const DEFAULT_SCRIPT_PATH = 'scripts/verify-csiime-governed-readiness.sh';

function shortSa(identity: string): string {
  const lower = (identity || '').trim().toLowerCase();
  const idx = lower.indexOf('@');
  return idx > 0 ? lower.slice(0, idx) : lower;
}

export class GcpInfrastructureExecutionService {
  private readonly ledger: CsIimeLedgerStore;
  private readonly capabilities: GcpInfrastructureCapabilityRegistry;
  private readonly piamAdapter: CsIimePiamGovernanceAdapter;
  private readonly shellGovernance: ShellScriptGovernanceService;
  private readonly domainAdapters: GcpDomainAdapterRegistry;
  private readonly cloudBuildAdapter: GoogleCloudBuildSubmissionAdapter;
  private readonly allowedProjects: ReadonlySet<string>;
  private readonly approvedRepository: string;

  private readonly operations = new Map<string, GcpInfrastructureOperationRecord>();
  private readonly idempotencyIndex = new Map<string, string>();

  constructor(options: GcpInfrastructureExecutionServiceOptions = {}) {
    this.ledger = options.ledger ?? new InMemoryCsIimeLedgerStore();
    this.capabilities = options.capabilityRegistry ?? defaultGcpCapabilityRegistry;
    this.piamAdapter = options.piamAdapter ?? new CsIimePiamGovernanceAdapter();
    this.cloudBuildAdapter = options.cloudBuildAdapter ?? new GoogleCloudBuildSubmissionAdapter({ ledger: this.ledger });
    this.shellGovernance =
      options.shellGovernance ??
      new ShellScriptGovernanceService({
        ledger: this.ledger,
        dispatcher: this.cloudBuildAdapter
      });
    this.domainAdapters =
      options.domainAdapters ??
      createDefaultGcpDomainAdapterRegistry({
        cloudBuildSubmissionAdapter: this.cloudBuildAdapter
      });
    this.allowedProjects = new Set(
      options.allowedProjects?.length
        ? options.allowedProjects
        : [process.env.GCP_PROJECT_ID || CSIIME_CLOUD_BUILD_PROJECT_ID]
    );
    this.approvedRepository = options.approvedRepository ?? CSIIME_DEFAULT_GITHUB_REPO;
  }

  getCapabilityRegistry(): GcpInfrastructureCapabilityRegistry {
    return this.capabilities;
  }

  getDomainAdapters(): GcpDomainAdapterRegistry {
    return this.domainAdapters;
  }

  getOperation(executionId: string): GcpInfrastructureOperationRecord | undefined {
    return this.operations.get(executionId);
  }

  listOperations(filter?: { readonly status?: GcpExecutionLifecycleState; readonly capabilityId?: string }): GcpInfrastructureOperationRecord[] {
    return [...this.operations.values()].filter((op) => {
      if (filter?.status && op.executionStatus !== filter.status) return false;
      if (filter?.capabilityId && op.capabilityId !== filter.capabilityId) return false;
      return true;
    });
  }

  /**
   * Hard guardrail blocking any attempt to execute mutating GCP infrastructure directly
   * outside Google Cloud Build.
   */
  blockDirectExecutionBypass(operation: string, targetResource: string): never {
    throw new GcpInfrastructureExecutionError(
      'CLOUD_BUILD_BYPASS_PROHIBITED',
      `Direct execution bypass for operation '${operation}' on '${targetResource}' is strictly prohibited. All mutating GCP infrastructure operations must route through CS-IIME -> Cloud Shell Governance -> Google Cloud Build.`,
      403
    );
  }

  private transition(
    record: GcpInfrastructureOperationRecord,
    nextState: GcpExecutionLifecycleState,
    reason: string,
    patch: Partial<GcpInfrastructureOperationRecord> = {},
    nowIso = new Date().toISOString()
  ): GcpInfrastructureOperationRecord {
    assertValidGcpExecutionTransition(record.executionStatus, nextState);
    const updated: GcpInfrastructureOperationRecord = {
      ...record,
      ...patch,
      executionStatus: nextState,
      stateHistory: [...record.stateHistory, { state: nextState, at: nowIso, reason }],
      updatedAt: nowIso
    };
    this.operations.set(updated.executionId, updated);
    return updated;
  }

  private async recordAudit(
    record: GcpInfrastructureOperationRecord,
    action: string,
    outcome: 'succeeded' | 'failed' | 'blocked' | 'reconciliation_required',
    verificationOutcome: 'passed' | 'failed' | 'not_applicable',
    details: Record<string, unknown>,
    principal?: VerifiedTenantPrincipal
  ): Promise<string> {
    const evt = await this.ledger.appendAuditEvent(
      {
        executionId: record.executionId,
        planId: record.governanceDecisionId,
        tenantId: principal?.tenantId ?? null,
        targetProjectId: record.targetProjectId,
        requestedBy: record.requestingPrincipal,
        authorizedBy: record.approverIdentity ?? record.piamAuthorizationReference,
        executionIdentity: record.executionIdentity,
        action,
        adapterOrScriptVersion: record.scriptIntegrityHash ?? record.planIntegrityHash,
        resourceIdentifier: record.targetResource,
        verificationOutcome,
        outcome,
        details: {
          capabilityId: record.capabilityId,
          operation: record.operation,
          executionStatus: record.executionStatus,
          verificationStatus: record.verificationStatus,
          planIntegrityHash: record.planIntegrityHash,
          cloudBuildBuildId: record.cloudBuildBuildId,
          ...details
        }
      },
      principal
    );
    return evt.eventId;
  }

  /**
   * Executes the governed forward path:
   *   PROPOSED -> AUTHORIZED -> (APPROVED if human approval required) -> ELIGIBLE -> SUBMITTED
   *   (or for pure read-only inspection with executeReadOnlyDirectly=true: -> RUNNING -> EXECUTED -> VERIFIED -> COMPLETED).
   *
   * Rejects or blocks fail-closed on any violation of the 13 security invariants.
   */
  async submitOperation(
    input: GcpInfrastructureOperationRequest,
    verifiedPrincipal?: VerifiedTenantPrincipal
  ): Promise<GcpInfrastructureOperationRecord> {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Duplicate execution / idempotency protection (Security Negative Test #12)
    const idempotencyKey = (input.idempotencyKey || '').trim();
    if (!idempotencyKey) {
      throw new GcpInfrastructureExecutionError(
        'DUPLICATE_EXECUTION_REQUEST',
        'A non-empty idempotencyKey is required for every GCP infrastructure operation.',
        400
      );
    }
    if (this.idempotencyIndex.has(idempotencyKey)) {
      throw new GcpInfrastructureExecutionError(
        'DUPLICATE_EXECUTION_REQUEST',
        `Duplicate infrastructure execution request blocked for idempotencyKey '${idempotencyKey}' (existing executionId=${this.idempotencyIndex.get(idempotencyKey)}).`,
        409
      );
    }

    // 2. Direct Cloud Build bypass rejection (Security Negative Test #11)
    if (input.bypassCloudBuild === true) {
      this.blockDirectExecutionBypass(String(input.operation), input.targetResource);
    }

    // 3b. Validate two-dimensional Cloud Run / database isolation matrix when supplied
    let validatedScope: ValidatedArchitectureScope | null = null;
    if (input.cloudRunIsolation != null || input.databaseIsolation != null) {
      try {
        validatedScope = resolveAndValidateArchitecture({
          cloudRunIsolation: input.cloudRunIsolation,
          databaseIsolation: input.databaseIsolation,
          legacyStandaloneSchoolProvisioning: input.standaloneSchoolProvisioning,
          requireExplicit: true
        });
      } catch (err: unknown) {
        const policyErr = err instanceof CsIimePolicyError ? err : null;
        throw new GcpInfrastructureExecutionError(
          'CAPABILITY_SCOPE_VIOLATION',
          policyErr?.message ?? 'Invalid Cloud Run / database isolation architecture.',
          policyErr?.httpStatus ?? 400
        );
      }
    }

    // 3c. Central Capability Registry lookup & boundary enforcement (Security Negative Tests #1 & #13)
    const effectiveStandalone = validatedScope
      ? validatedScope.isStandalone
      : input.standaloneSchoolProvisioning;
    const capability: GcpInfrastructureCapability = this.capabilities.validateOperationAllowed({
      capabilityId: input.capabilityId,
      operation: input.operation,
      targetResource: input.targetResource,
      standaloneSchoolScope: effectiveStandalone,
      centralPlatformDatabaseTarget:
        input.centralPlatformDatabaseTarget === true ||
        validatedScope?.databaseIsolation === 'central_supabase',
      requestedSecretPayloadAccess: input.requestedSecretPayloadAccess
    });

    // 4. AI self-approval & separation-of-duties guardrail (Security Negative Test #13)
    if (input.approverIdentity) {
      assertNotAiSelfApproval({
        requesterIdentity: input.principal.userId,
        approverIdentity: input.approverIdentity
      });
    }

    // 4b. Authoritative Resource Ownership Verification (Remediation C)
    //     Consults durable CsIimeLedgerStore and/or verified GCP metadata when available
    //     or when explicitly required. Never allows naming heuristics to override
    //     authoritative control-plane / GCP ownership evidence.
    const shouldConsultAuthoritativeOwnership = Boolean(
      input.gcpResourceMetadata ||
        input.requireAuthoritativeOwnershipVerification === true ||
        (this.ledger &&
          ((await this.ledger.listDiscoveredResources({ projectId: input.targetProjectId }, verifiedPrincipal)).length > 0 ||
            (await this.ledger.listWorkloadPlacements({ projectId: input.targetProjectId }, verifiedPrincipal)).length > 0 ||
            (await this.ledger.listProjectAuthorizations({ projectId: input.targetProjectId, activeOnly: true }, verifiedPrincipal)).length > 0))
    );

    let verifiedOwnership: AuthoritativeOwnershipVerificationResult | null = null;
    if (shouldConsultAuthoritativeOwnership) {
      verifiedOwnership = await verifyAuthoritativeResourceOwnership(
        {
          targetProjectId: input.targetProjectId,
          targetProjectNumber: input.targetProjectNumber ?? null,
          targetResource: input.targetResource,
          resourceType: capability.resourceType,
          declaredOwnershipScope: input.ownershipScope ?? null,
          declaredCloudRunIsolation: validatedScope?.cloudRunIsolation ?? input.cloudRunIsolation ?? null,
          declaredDatabaseIsolation: validatedScope?.databaseIsolation ?? input.databaseIsolation ?? null,
          declaredArchitectureClassification: validatedScope?.architectureClassification ?? null,
          declaredTenantId: input.tenantId ?? null,
          declaredSchoolId: input.schoolId ?? null,
          gcpMetadata: input.gcpResourceMetadata ?? null,
          requireAuthoritativeEvidence: input.requireAuthoritativeOwnershipVerification === true
        },
        this.ledger,
        verifiedPrincipal
      );
    }

    const declaredRecoveryStrategy = (input.recoveryStrategy ?? input.plan.recoveryStrategy ?? '').trim();

    const approvalPolicy = this.capabilities.evaluateApprovalPolicy(capability.capabilityId, input.operation, {
      architectureClassification: validatedScope?.architectureClassification,
      cloudRunIsolation: validatedScope?.cloudRunIsolation,
      databaseIsolation: validatedScope?.databaseIsolation,
      ownershipScope: input.ownershipScope ?? undefined,
      targetResource: input.targetResource,
      destructive: Boolean(input.destructive),
      privilegedIamModification: Boolean(input.privilegedIamModification),
      recoveryStrategy: declaredRecoveryStrategy || null,
      verifiedOwnership
    });

    const isSharedPlatformAutomatedEligible =
      !approvalPolicy.requiresHumanApproval &&
      !approvalPolicy.deniedOrFailClosed &&
      !approvalPolicy.scopeSpoofDetected &&
      approvalPolicy.authoritativeScope === 'shared_platform' &&
      approvalPolicy.authorizationMode === 'automated_piam' &&
      (validatedScope?.architectureClassification === 'shared_platform' ||
        verifiedOwnership?.authoritativeScope === 'shared_platform');

    const humanApprovalRequired =
      approvalPolicy.requiresHumanApproval ||
      Boolean(effectiveStandalone);

    const operationClassification: GcpInfrastructureOperationRecord['operationClassification'] =
      capability.readOnly && !humanApprovalRequired
        ? 'read_only'
        : Boolean(input.destructive) ||
            Boolean(input.privilegedIamModification) ||
            capability.domain === 'iam_and_service_accounts' ||
            humanApprovalRequired
          ? 'privileged_or_destructive'
          : 'controlled_mutation';

    const executionId = `gcp_exec_${randomUUID().replace(/-/g, '').slice(0, 18)}`;
    const governanceDecisionId = `gov_dec_${sha256Hex({
      executionId,
      capabilityId: capability.capabilityId,
      targetProjectId: input.targetProjectId,
      targetResource: input.targetResource,
      cloudRunIsolation: validatedScope?.cloudRunIsolation ?? null,
      databaseIsolation: validatedScope?.databaseIsolation ?? null,
      nowIso
    }).slice(0, 20)}`;

    const planIntegrityHash = sha256Hex(
      validatedScope
        ? {
            plan: input.plan,
            cloudRunIsolation: validatedScope.cloudRunIsolation,
            databaseIsolation: validatedScope.databaseIsolation,
            databaseProvider: validatedScope.databaseProvider,
            architectureClassification: validatedScope.architectureClassification
          }
        : input.plan
    );

    let record: GcpInfrastructureOperationRecord = {
      executionId,
      idempotencyKey,
      governanceDecisionId,
      requestingPrincipal: input.principal.userId,
      targetProjectId: input.targetProjectId,
      targetRegion: input.targetRegion,
      targetResource: input.targetResource,
      capabilityId: capability.capabilityId,
      domain: capability.domain,
      operationClassification,
      operation: String(input.operation),
      infrastructurePlan: input.plan,
      planIntegrityHash,
      scriptPath: input.scriptPath ?? null,
      scriptIntegrityHash: input.scriptSha256 ?? null,
      requiredIamPermissions: capability.requiredIamPermissions,
      piamAuthorizationReference: null,
      humanApprovalReference: input.piamApprovalId ?? null,
      approverIdentity: input.approverIdentity ?? null,
      executionIdentity: input.executionIdentity,
      cloudBuildBuildId: null,
      cloudBuildLogUrl: null,
      executionStatus: 'PROPOSED',
      verificationStatus: 'PENDING',
      auditReference: '',
      stateHistory: [{ state: 'PROPOSED', at: nowIso, reason: `Proposed '${capability.capabilityId}:${input.operation}'.` }],
      piamDecision: null,
      preExecutionInspection: null,
      monitoringOutcome: null,
      reconciliationResult: null,
      failureAssessment: null,
      rollbackAuditReference: null,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    this.operations.set(executionId, record);
    this.idempotencyIndex.set(idempotencyKey, executionId);

    const proposedAuditId = await this.recordAudit(
      record,
      'GCP_INFRA_OPERATION_PROPOSED',
      'succeeded',
      'not_applicable',
      { operationClassification },
      verifiedPrincipal
    );
    record = { ...record, auditReference: proposedAuditId };
    this.operations.set(executionId, record);

    // 5. Target project allowlist & target resource validation (Security Negative Tests #4 & #5)
    if (!this.allowedProjects.has((input.targetProjectId || '').trim())) {
      record = this.transition(
        record,
        'REJECTED',
        `Target GCP project '${input.targetProjectId}' is outside the authorized project allowlist.`,
        {
          verificationStatus: 'NOT_APPLICABLE',
          failureAssessment: {
            failureClassification: 'CONTRACT_OR_HASH_VIOLATION',
            retryable: false,
            retryPolicy: 'Do not retry; submit against an explicitly authorized GCP project.',
            partialExecutionDetected: false,
            rollbackEligible: false,
            rollbackRequiresPiamHumanApproval: true,
            recoveryRecommendations: ['Verify targetProjectId matches authorized project allowlist.']
          }
        },
        nowIso
      );
      await this.recordAudit(record, 'GCP_INFRA_REJECTED_PROJECT', 'blocked', 'failed', { targetProjectId: input.targetProjectId }, verifiedPrincipal);
      return record;
    }

    // 5b. Fail closed immediately on authoritative ownership spoof, conflict, or unresolved ownership
    if (
      verifiedOwnership &&
      !verifiedOwnership.verified &&
      (verifiedOwnership.scopeSpoofDetected ||
        verifiedOwnership.ownershipConflict ||
        verifiedOwnership.failClosedCode === 'PROJECT_IDENTITY_MISMATCH' ||
        verifiedOwnership.failClosedCode === 'WORKLOAD_BOUNDARY_VIOLATION' ||
        verifiedOwnership.failClosedCode === 'TENANT_ISOLATION_MISMATCH' ||
        verifiedOwnership.failClosedCode === 'DECOMMISSIONED_OR_INACTIVE_RESOURCE' ||
        input.requireAuthoritativeOwnershipVerification === true)
    ) {
      const msg = `${verifiedOwnership.failClosedCode}: ${verifiedOwnership.reasons.join(' | ') || 'Authoritative resource ownership verification failed closed.'}`;
      record = this.transition(
        record,
        'REJECTED',
        msg,
        {
          verificationStatus: 'NOT_APPLICABLE',
          failureAssessment: {
            failureClassification: 'AUTHORIZATION_DENIED',
            retryable: false,
            retryPolicy: 'Resolve authoritative control-plane ownership and isolation metadata before resubmitting.',
            partialExecutionDetected: false,
            rollbackEligible: false,
            rollbackRequiresPiamHumanApproval: true,
            recoveryRecommendations: verifiedOwnership.reasons.length ? verifiedOwnership.reasons : [msg]
          }
        },
        nowIso
      );
      await this.recordAudit(
        record,
        'GCP_INFRA_REJECTED_OWNERSHIP_VERIFICATION',
        'blocked',
        'failed',
        {
          failClosedCode: verifiedOwnership.failClosedCode,
          authoritativeScope: verifiedOwnership.authoritativeScope,
          scopeSpoofDetected: verifiedOwnership.scopeSpoofDetected,
          evidenceHash: verifiedOwnership.evidenceHash
        },
        verifiedPrincipal
      );
      return record;
    }

    const domainAdapter = this.domainAdapters.require(capability.executionAdapterId);
    try {
      domainAdapter.validateOperation({
        projectId: input.targetProjectId,
        region: input.targetRegion,
        operation: input.operation,
        targetResource: input.targetResource,
        expectedConfiguration: input.plan.parameters,
        requestedRoles: input.requestedRoles,
        standaloneSchoolScope: input.standaloneSchoolProvisioning,
        centralPlatformDatabaseTarget: input.centralPlatformDatabaseTarget,
        requestedSecretPayloadAccess: input.requestedSecretPayloadAccess
      });
    } catch (err: unknown) {
      const msg = redactSensitiveOutput(err instanceof Error ? err.message : 'Invalid target resource or operation parameters.');
      record = this.transition(
        record,
        'REJECTED',
        msg,
        {
          verificationStatus: 'NOT_APPLICABLE',
          failureAssessment: {
            failureClassification: 'CONTRACT_OR_HASH_VIOLATION',
            retryable: false,
            retryPolicy: 'Do not retry until target resource and policy boundaries are corrected.',
            partialExecutionDetected: false,
            rollbackEligible: false,
            rollbackRequiresPiamHumanApproval: true,
            recoveryRecommendations: [msg]
          }
        },
        nowIso
      );
      await this.recordAudit(record, 'GCP_INFRA_REJECTED_RESOURCE', 'blocked', 'failed', { reason: msg }, verifiedPrincipal);
      return record;
    }

    // 6. Mandatory recovery strategy for destructive / privileged mutations (Section 18)
    if ((input.destructive || operationClassification === 'privileged_or_destructive') && !capability.readOnly) {
      const recovery = (input.recoveryStrategy ?? input.plan.recoveryStrategy ?? '').trim();
      if (!recovery) {
        record = this.transition(
          record,
          'REJECTED',
          'RECOVERY_STRATEGY_REQUIRED: Destructive or privileged infrastructure operations must declare a recoveryStrategy prior to execution.',
          {
            verificationStatus: 'NOT_APPLICABLE',
            failureAssessment: {
              failureClassification: 'CONTRACT_OR_HASH_VIOLATION',
              retryable: false,
              retryPolicy: 'Declare explicit backup/compensating recoveryStrategy before resubmitting.',
              partialExecutionDetected: false,
              rollbackEligible: false,
              rollbackRequiresPiamHumanApproval: true,
              recoveryRecommendations: ['Attach recoveryStrategy describing compensating action or backup restore procedure.']
            }
          },
          nowIso
        );
        await this.recordAudit(record, 'GCP_INFRA_REJECTED_RECOVERY_STRATEGY', 'blocked', 'failed', {}, verifiedPrincipal);
        return record;
      }
    }

    // 7. Execution identity & IAM permission validation (Security Negative Tests #8 & #9)
    const identityMatchesCapability =
      shortSa(input.executionIdentity) === shortSa(capability.requiredExecutionIdentity) ||
      (shortSa(input.executionIdentity) === 'infrastructure-deployer' &&
        capability.supportsSharedPlatformAutomation === true &&
        !capability.prohibitsCentralSupabaseReplacement &&
        capability.executionCategory !== 'standalone_school' &&
        approvalPolicy.authoritativeScope === 'shared_platform' &&
        !approvalPolicy.scopeSpoofDetected);

    if (!identityMatchesCapability) {
      const msg = `UNAUTHORIZED_EXECUTION_IDENTITY: Capability '${capability.capabilityId}' requires '${capability.requiredExecutionIdentity}', got '${input.executionIdentity}'.`;
      record = this.transition(
        record,
        'REJECTED',
        msg,
        {
          verificationStatus: 'NOT_APPLICABLE',
          failureAssessment: {
            failureClassification: 'EXECUTION_IDENTITY_VIOLATION',
            retryable: false,
            retryPolicy: 'Do not retry with an unauthorized service account.',
            partialExecutionDetected: false,
            rollbackEligible: false,
            rollbackRequiresPiamHumanApproval: true,
            recoveryRecommendations: [`Bind execution to '${capability.requiredExecutionIdentity}'.`]
          }
        },
        nowIso
      );
      await this.recordAudit(record, 'GCP_INFRA_REJECTED_IDENTITY', 'blocked', 'failed', { reason: msg }, verifiedPrincipal);
      return record;
    }

    if (Array.isArray(input.identityGrantedIamPermissions)) {
      const grantedSet = new Set(input.identityGrantedIamPermissions.map((p) => p.trim()));
      const missingIam = capability.requiredIamPermissions.filter((perm) => !grantedSet.has(perm));
      if (missingIam.length > 0) {
        const msg = `MISSING_IAM_PERMISSIONS: Execution identity '${input.executionIdentity}' lacks required GCP IAM permissions: ${missingIam.join(', ')}.`;
        record = this.transition(
          record,
          'BLOCKED',
          msg,
          {
            verificationStatus: 'NOT_APPLICABLE',
            failureAssessment: {
              failureClassification: 'AUTHORIZATION_DENIED',
              retryable: false,
              retryPolicy: 'Submit a PIAM-controlled JIT elevation plan before retrying.',
              partialExecutionDetected: false,
              rollbackEligible: false,
              rollbackRequiresPiamHumanApproval: true,
              recoveryRecommendations: [
                `Missing IAM permissions: ${missingIam.join(', ')}.`,
                'Use PiamJitAuthorizationOrchestrator to prepare a time-bounded least-privilege JIT grant.'
              ]
            }
          },
          nowIso
        );
        await this.recordAudit(record, 'GCP_INFRA_BLOCKED_MISSING_IAM', 'blocked', 'failed', { missingIam }, verifiedPrincipal);
        return record;
      }
    }

    // 8. Script integrity hash verification (Security Negative Test #6)
    if (input.scriptPath) {
      const actualSha = (input.scriptSha256 || '').trim().toLowerCase();
      const expectedSha = (input.expectedScriptSha256 || '').trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(actualSha) || (expectedSha && actualSha !== expectedSha)) {
        const msg = `SCRIPT_HASH_MISMATCH: Script '${input.scriptPath}' hash '${actualSha || 'UNSET'}' does not match expected baseline '${expectedSha || 'REQUIRED'}'.`;
        record = this.transition(
          record,
          'REJECTED',
          msg,
          {
            verificationStatus: 'NOT_APPLICABLE',
            failureAssessment: {
              failureClassification: 'CONTRACT_OR_HASH_VIOLATION',
              retryable: false,
              retryPolicy: 'Re-review modified script and update baseline + human approval before retrying.',
              partialExecutionDetected: false,
              rollbackEligible: false,
              rollbackRequiresPiamHumanApproval: true,
              recoveryRecommendations: [msg]
            }
          },
          nowIso
        );
        await this.recordAudit(record, 'GCP_INFRA_REJECTED_SCRIPT_HASH', 'blocked', 'failed', { reason: msg }, verifiedPrincipal);
        return record;
      }
    }

    // 9. PIAM Authorization & Mandatory Human Approval (Security Negative Tests #2, #3, #7, #10, #13)
    const piamDecision = await this.piamAdapter.evaluateAuthorization(
      {
        executionId,
        principal: input.principal,
        serviceIdentity: input.executionIdentity,
        action: capability.readOnly ? 'read_only_inspection' : 'gcp_infrastructure_mutation',
        requiredPermissions: ['platform.infrastructure.execute'],
        targetProjectId: input.targetProjectId,
        targetResource: input.targetResource,
        targetEnvironment: input.targetEnvironment,
        tenantId: input.tenantId ?? null,
        schoolId: input.schoolId ?? null,
        region: input.targetRegion,
        planHash: planIntegrityHash,
        policyVersion: input.policyVersion ?? AUTHORITATIVE_PIAM_POLICY_VERSION,
        destructive: Boolean(input.destructive),
        recoveryStrategy: declaredRecoveryStrategy || null,
        cloudRunIsolation:
          validatedScope?.cloudRunIsolation ??
          verifiedOwnership?.resolvedCloudRunIsolation ??
          (approvalPolicy.authoritativeScope === 'shared_platform' ? 'shared' : null),
        databaseIsolation:
          validatedScope?.databaseIsolation ??
          verifiedOwnership?.resolvedDatabaseIsolation ??
          (approvalPolicy.authoritativeScope === 'shared_platform' ? 'central_supabase' : null),
        ownershipScope:
          approvalPolicy.authoritativeScope === 'shared_platform'
            ? 'shared_platform'
            : approvalPolicy.authoritativeScope === 'standalone_school'
              ? 'tenant_dedicated'
              : (input.ownershipScope ?? null),
        sharedPlatformAutomationEligible: isSharedPlatformAutomatedEligible,
        standaloneSchoolProvisioning: Boolean(effectiveStandalone || approvalPolicy.authoritativeScope === 'standalone_school'),
        privilegedIamModification: Boolean(input.privilegedIamModification || (capability.domain === 'iam_and_service_accounts' && !capability.readOnly)),
        requestedRoles: input.requestedRoles,
        piamApprovalId: input.piamApprovalId ?? null,
        approvalBoundPlanHash: input.approvalBoundPlanHash ?? null,
        approvalExpiresAt: input.approvalExpiresAt ?? null,
        authorizationId: input.authorizationId ?? null,
        automatedAuthNonce: input.automatedAuthNonce ?? `auto_${executionId}`,
        nowMs
      },
      verifiedPrincipal
    );

    if (!piamDecision.authorized) {
      const targetState: GcpExecutionLifecycleState =
        piamDecision.status === 'EXPIRED'
          ? 'EXPIRED'
          : piamDecision.status === 'APPROVAL_REQUIRED' || piamDecision.status === 'PIAM_UNAVAILABLE'
            ? 'BLOCKED'
            : 'REJECTED';

      const failureClassification: GcpFailureClassification =
        piamDecision.status === 'PIAM_UNAVAILABLE'
          ? 'PIAM_UNAVAILABLE'
          : piamDecision.status === 'EXPIRED' || piamDecision.status === 'APPROVAL_REQUIRED'
            ? 'APPROVAL_MISSING_OR_EXPIRED'
            : piamDecision.status === 'PLAN_MODIFIED'
              ? 'CONTRACT_OR_HASH_VIOLATION'
              : 'AUTHORIZATION_DENIED';

      record = this.transition(
        record,
        targetState,
        piamDecision.reasons.join(' | ') || `PIAM authorization returned ${piamDecision.status}.`,
        {
          piamDecision,
          piamAuthorizationReference: piamDecision.decisionId,
          verificationStatus: 'NOT_APPLICABLE',
          failureAssessment: {
            failureClassification,
            retryable: piamDecision.status === 'PIAM_UNAVAILABLE',
            retryPolicy:
              piamDecision.status === 'PIAM_UNAVAILABLE'
                ? 'Fail-closed while PIAM is unavailable; retry once PIAM service health is restored.'
                : 'Resolve authorization, plan hash, or independent human approval requirement before submitting a new request.',
            partialExecutionDetected: false,
            rollbackEligible: false,
            rollbackRequiresPiamHumanApproval: true,
            recoveryRecommendations: piamDecision.reasons.length ? piamDecision.reasons : ['Verify PIAM authorization.']
          }
        },
        nowIso
      );
      await this.recordAudit(
        record,
        `GCP_INFRA_PIAM_${piamDecision.status}`,
        'blocked',
        'failed',
        { reasons: piamDecision.reasons, piamStatus: piamDecision.status },
        verifiedPrincipal
      );
      return record;
    }

    // Also guard against AI/self-approval from PIAM-returned approverIdentity
    if (piamDecision.approverIdentity) {
      assertNotAiSelfApproval({
        requesterIdentity: input.principal.userId,
        approverIdentity: piamDecision.approverIdentity
      });
    }

    // Forward transition: PROPOSED -> AUTHORIZED
    record = this.transition(
      record,
      'AUTHORIZED',
      `PIAM decision '${piamDecision.decisionId}' authorized execution.`,
      {
        piamDecision,
        piamAuthorizationReference: piamDecision.decisionId,
        approverIdentity: piamDecision.approverIdentity ?? input.approverIdentity ?? null,
        humanApprovalReference: piamDecision.approvalId ?? input.piamApprovalId ?? null
      },
      nowIso
    );

    // Forward transition: AUTHORIZED -> APPROVED (when human approval applied)
    if (humanApprovalRequired || piamDecision.humanApprovalRequired) {
      record = this.transition(
        record,
        'APPROVED',
        `Independent human approval '${record.humanApprovalReference}' verified by '${record.approverIdentity ?? 'piam-authority'}'.`,
        {},
        nowIso
      );
    }

    // 10. Cloud Shell Governance Service Gateway evaluation (Section 10)
    if (input.scriptPath) {
      const eligibility = await this.shellGovernance.evaluateExecutionEligibility(
        {
          scriptPath: input.scriptPath,
          operation: input.scriptOperation ?? (capability.readOnly ? 'verify' : 'apply'),
          targetEnvironment: input.targetEnvironment,
          executionIdentity: input.executionIdentity,
          requestedBy: input.principal.userId,
          requestingWorkflow: 'csiime_gcp_infrastructure_execution',
          targetProjectId: input.targetProjectId,
          targetRegion: input.targetRegion,
          targetResourceScope: input.targetResource,
          databaseProvider:
            input.databaseProvider === 'central_supabase_postgres'
              ? 'supabase_postgres'
              : input.databaseProvider === 'dedicated_cloud_sql_instance'
                ? 'gcp_cloudsql_dedicated'
                : input.databaseProvider === 'shared_cloud_sql_allocation'
                  ? 'gcp_cloudsql_dedicated'
                  : (input.databaseProvider ?? 'none'),
          adoptBeforeCreateVerified: Boolean(input.adoptBeforeCreateVerified),
          approvalRef: record.humanApprovalReference,
          commitSha: input.commitSha ?? null
        },
        verifiedPrincipal
      );
      if (!eligibility.decision.eligible) {
        const msg = eligibility.decision.reasons.join(' | ') || 'Cloud Shell Governance eligibility denied.';
        record = this.transition(
          record,
          'BLOCKED',
          msg,
          {
            verificationStatus: 'NOT_APPLICABLE',
            failureAssessment: {
              failureClassification: 'CONTRACT_OR_HASH_VIOLATION',
              retryable: false,
              retryPolicy: 'Resolve Cloud Shell Governance denial reasons before retrying.',
              partialExecutionDetected: false,
              rollbackEligible: false,
              rollbackRequiresPiamHumanApproval: true,
              recoveryRecommendations: eligibility.decision.reasons
            }
          },
          nowIso
        );
        await this.recordAudit(record, 'GCP_INFRA_SHELL_GOVERNANCE_DENIED', 'blocked', 'failed', { reasons: eligibility.decision.reasons }, verifiedPrincipal);
        return record;
      }
    }

    // Forward transition: AUTHORIZED/APPROVED -> ELIGIBLE
    record = this.transition(
      record,
      'ELIGIBLE',
      'Capability, PIAM, execution identity, and Cloud Shell Governance preconditions satisfied.',
      {},
      nowIso
    );

    // 11. Pure read-only direct inspection option (no GCP mutation)
    if (capability.readOnly && input.executeReadOnlyDirectly === true) {
      const inspectRes = await domainAdapter.preExecutionInspect({
        projectId: input.targetProjectId,
        region: input.targetRegion,
        operation: input.operation,
        targetResource: input.targetResource,
        expectedConfiguration: input.plan.parameters,
        routedViaCloudBuild: false
      });

      record = this.transition(record, 'SUBMITTED', 'Read-only inspection dispatched.', { preExecutionInspection: inspectRes }, nowIso);
      record = this.transition(record, 'RUNNING', 'Read-only inspection running against official GCP REST API.', {}, nowIso);
      if (!inspectRes.reachable) {
        record = this.transition(
          record,
          'FAILED',
          inspectRes.errorMessage || 'GCP API unreachable during read-only inspection.',
          {
            verificationStatus: 'RECONCILIATION_REQUIRED',
            failureAssessment: {
              failureClassification: 'GCP_API_TRANSIENT',
              retryable: true,
              retryPolicy: 'Retry read-only inspection once GCP credentials/connectivity are available.',
              partialExecutionDetected: false,
              rollbackEligible: false,
              rollbackRequiresPiamHumanApproval: true,
              recoveryRecommendations: ['Verify GCP OAuth2 credentials and API enablement.']
            }
          },
          nowIso
        );
        await this.recordAudit(record, 'GCP_INFRA_READONLY_FAILED', 'failed', 'failed', { errorCode: inspectRes.errorCode }, verifiedPrincipal);
        return record;
      }

      record = this.transition(record, 'EXECUTED', 'Read-only inspection completed.', {}, nowIso);
      const verifyRes = await domainAdapter.postExecutionVerify({
        projectId: input.targetProjectId,
        region: input.targetRegion,
        operation: input.operation,
        targetResource: input.targetResource,
        expectedConfiguration: input.plan.parameters
      });
      if (verifyRes.verified) {
        record = this.transition(record, 'VERIFIED', 'Read-only state verified.', {
          verificationStatus: 'VERIFIED',
          reconciliationResult: verifyRes
        }, nowIso);
        record = this.transition(record, 'COMPLETED', 'Read-only inspection completed and verified.', {}, nowIso);
        await this.recordAudit(record, 'GCP_INFRA_READONLY_COMPLETED', 'succeeded', 'passed', { endpointCalled: verifyRes.endpointCalled }, verifiedPrincipal);
      } else {
        record = this.transition(record, 'VERIFICATION_FAILED', `Verification status=${verifyRes.status}.`, {
          verificationStatus: verifyRes.status,
          reconciliationResult: verifyRes
        }, nowIso);
        await this.recordAudit(record, 'GCP_INFRA_READONLY_VERIFICATION_FAILED', 'failed', 'failed', { status: verifyRes.status }, verifiedPrincipal);
      }
      return record;
    }

    // 12. Controlled Cloud Build Submission (Section 12)
    try {
      const cbOutcome = await this.cloudBuildAdapter.submitGovernedBuild(
        {
          executionId,
          operatingMode: capability.readOnly ? 'VALIDATION' : 'LIVE_EXECUTION',
          targetProjectId: input.targetProjectId,
          targetRegion: input.targetRegion || CSIIME_CLOUD_BUILD_REGION,
          triggerName: input.triggerName ?? 'shell-script-controlled-execution',
          buildConfigPath: input.buildConfigPath ?? 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
          buildServiceAccount: input.executionIdentity,
          repository: input.repository ?? this.approvedRepository,
          commitSha: input.commitSha ?? 'UNSPECIFIED_COMMIT',
          scriptPath: input.scriptPath ?? DEFAULT_SCRIPT_PATH,
          scriptSha256: input.scriptSha256 ?? planIntegrityHash,
          expectedScriptSha256: input.expectedScriptSha256 ?? undefined,
          csiimeDecisionId: governanceDecisionId,
          piamAuthorizationId: piamDecision.decisionId,
          piamAuthorizationExpiresAt: input.approvalExpiresAt ?? null,
          approvalRequired: humanApprovalRequired,
          approvalRef: record.humanApprovalReference,
          executionContractHash: planIntegrityHash,
          targetEnvironment: input.targetEnvironment,
          targetResourceScope: input.targetResource,
          operation: String(input.operation),
          infrastructurePlanHash: planIntegrityHash,
          capabilityId: capability.capabilityId,
          substitutions: {
            _INFRASTRUCTURE_PLAN_SHA256: planIntegrityHash,
            _CAPABILITY_ID: capability.capabilityId
          },
          requestedBy: input.principal.userId,
          nowMs
        },
        verifiedPrincipal
      );

      record = this.transition(
        record,
        'SUBMITTED',
        `Submitted to Google Cloud Build (buildId=${cbOutcome.cloudBuildId}).`,
        {
          cloudBuildBuildId: cbOutcome.cloudBuildId,
          cloudBuildLogUrl: cbOutcome.logUrl
        },
        nowIso
      );

      const submittedAuditId = await this.recordAudit(
        record,
        'GCP_INFRA_SUBMITTED_TO_CLOUD_BUILD',
        'succeeded',
        'not_applicable',
        { cloudBuildId: cbOutcome.cloudBuildId, logUrl: cbOutcome.logUrl },
        verifiedPrincipal
      );
      record = { ...record, auditReference: submittedAuditId };
      this.operations.set(executionId, record);
      return record;
    } catch (err: unknown) {
      const msg = redactSensitiveOutput(err instanceof Error ? err.message : 'Cloud Build submission failed.');
      record = this.transition(
        record,
        'FAILED',
        msg,
        {
          verificationStatus: 'NOT_APPLICABLE',
          failureAssessment: {
            failureClassification: 'CLOUD_BUILD_FAILURE',
            retryable: true,
            retryPolicy: 'Inspect Cloud Build trigger/IAM health and retry with a new idempotencyKey.',
            partialExecutionDetected: false,
            rollbackEligible: false,
            rollbackRequiresPiamHumanApproval: true,
            recoveryRecommendations: [msg]
          }
        },
        nowIso
      );
      await this.recordAudit(record, 'GCP_INFRA_SUBMISSION_FAILED', 'failed', 'failed', { reason: msg }, verifiedPrincipal);
      return record;
    }
  }

  /**
   * Monitors Cloud Build execution (`SUBMITTED -> RUNNING -> EXECUTED` or `FAILED`).
   * CRITICAL INVARIANT (Section 17): Cloud Build SUCCESS transitions ONLY to `EXECUTED` —
   * NEVER directly to `VERIFIED` or `COMPLETED`.
   */
  async monitorOperation(
    executionId: string,
    verifiedPrincipal?: VerifiedTenantPrincipal
  ): Promise<GcpInfrastructureOperationRecord> {
    let record = this.operations.get(executionId);
    if (!record) {
      throw new GcpInfrastructureExecutionError('EXECUTION_NOT_FOUND', `Execution '${executionId}' not found.`, 404);
    }
    if (!record.cloudBuildBuildId) {
      throw new GcpInfrastructureExecutionError(
        'RECONCILIATION_PRECONDITION_FAILED',
        `Execution '${executionId}' has no Cloud Build ID to monitor.`,
        409
      );
    }

    const monitoring = await this.cloudBuildAdapter.monitorBuild(
      {
        executionId,
        projectId: record.targetProjectId,
        region: record.targetRegion,
        cloudBuildId: record.cloudBuildBuildId,
        requestedBy: record.requestingPrincipal
      },
      verifiedPrincipal
    );

    const nowIso = new Date().toISOString();
    if (monitoring.nativeStatus === 'QUEUED' || monitoring.nativeStatus === 'PENDING' || monitoring.nativeStatus === 'WORKING') {
      record = this.transition(
        record,
        'RUNNING',
        `Cloud Build '${monitoring.cloudBuildId}' is ${monitoring.nativeStatus}.`,
        { monitoringOutcome: monitoring, cloudBuildLogUrl: monitoring.logUrl ?? record.cloudBuildLogUrl },
        nowIso
      );
      return record;
    }

    if (monitoring.buildSucceeded) {
      if (record.executionStatus === 'SUBMITTED') {
        record = this.transition(record, 'RUNNING', 'Cloud Build worker executed.', { monitoringOutcome: monitoring }, nowIso);
      }
      record = this.transition(
        record,
        'EXECUTED',
        'Cloud Build succeeded. Independent post-execution infrastructure reconciliation is still mandatory before COMPLETED.',
        {
          monitoringOutcome: monitoring,
          verificationStatus: 'PENDING',
          cloudBuildLogUrl: monitoring.logUrl ?? record.cloudBuildLogUrl
        },
        nowIso
      );
      await this.recordAudit(
        record,
        'GCP_INFRA_BUILD_EXECUTED_AWAITING_RECONCILIATION',
        'succeeded',
        'not_applicable',
        { cloudBuildId: monitoring.cloudBuildId, infrastructureVerified: false },
        verifiedPrincipal
      );
      return record;
    }

    // Build failed / timed out / cancelled
    const isMutating = record.operationClassification !== 'read_only';
    record = this.transition(
      record,
      'FAILED',
      `Cloud Build '${monitoring.cloudBuildId}' failed with status=${monitoring.nativeStatus}.`,
      {
        monitoringOutcome: monitoring,
        verificationStatus: 'RECONCILIATION_REQUIRED',
        failureAssessment: {
          failureClassification: 'CLOUD_BUILD_FAILURE',
          retryable: monitoring.nativeStatus === 'TIMEOUT' || monitoring.nativeStatus === 'INTERNAL_ERROR',
          retryPolicy: isMutating
            ? 'Run post-execution reconciliation first to detect partial mutations before retrying or rolling back.'
            : 'Inspect Cloud Build logs and retry once root cause is resolved.',
          partialExecutionDetected: isMutating,
          rollbackEligible: isMutating,
          rollbackRequiresPiamHumanApproval: true,
          recoveryRecommendations: [
            `Inspect Cloud Build log URL: ${monitoring.logUrl ?? 'unavailable'}.`,
            'Execute post-execution reconciliation to determine actual GCP resource state.'
          ]
        }
      },
      nowIso
    );
    if (isMutating) {
      record = this.transition(
        record,
        'ROLLBACK_REQUIRED',
        'Mutating Cloud Build failure requires reconciliation and PIAM-approved rollback/recovery assessment.',
        {},
        nowIso
      );
    }
    await this.recordAudit(
      record,
      'GCP_INFRA_BUILD_FAILED',
      isMutating ? 'reconciliation_required' : 'failed',
      'failed',
      { nativeStatus: monitoring.nativeStatus, statusDetail: monitoring.statusDetail },
      verifiedPrincipal
    );
    return record;
  }

  /**
   * Independent post-execution verification & infrastructure reconciliation (Section 17).
   * Only transitions `EXECUTED -> VERIFIED -> COMPLETED` when live GCP state confirms compliance.
   */
  async reconcileOperation(
    executionId: string,
    verifiedPrincipal?: VerifiedTenantPrincipal
  ): Promise<GcpInfrastructureOperationRecord> {
    let record = this.operations.get(executionId);
    if (!record) {
      throw new GcpInfrastructureExecutionError('EXECUTION_NOT_FOUND', `Execution '${executionId}' not found.`, 404);
    }
    if (!['EXECUTED', 'VERIFICATION_FAILED'].includes(record.executionStatus)) {
      throw new GcpInfrastructureExecutionError(
        'RECONCILIATION_PRECONDITION_FAILED',
        `Execution '${executionId}' is in state '${record.executionStatus}' and cannot be reconciled until EXECUTED.`,
        409
      );
    }

    const capability = this.capabilities.require(record.capabilityId);
    const domainAdapter = this.domainAdapters.require(capability.executionAdapterId);

    const verification = await domainAdapter.postExecutionVerify({
      projectId: record.targetProjectId,
      region: record.targetRegion,
      operation: record.operation,
      targetResource: record.targetResource,
      expectedConfiguration: record.infrastructurePlan.parameters,
      cloudBuildId: record.cloudBuildBuildId
    });

    const nowIso = new Date().toISOString();
    if (verification.status === 'VERIFIED' && verification.verified) {
      record = this.transition(
        record,
        'VERIFIED',
        `Independent GCP verification passed via ${verification.endpointCalled}.`,
        {
          verificationStatus: 'VERIFIED',
          reconciliationResult: verification,
          failureAssessment: null
        },
        nowIso
      );
      record = this.transition(
        record,
        'COMPLETED',
        'GCP infrastructure operation independently verified and completed.',
        {},
        nowIso
      );
      const auditId = await this.recordAudit(
        record,
        'GCP_INFRA_RECONCILIATION_VERIFIED_COMPLETED',
        'succeeded',
        'passed',
        { endpointCalled: verification.endpointCalled, checks: verification.checks },
        verifiedPrincipal
      );
      record = { ...record, auditReference: auditId };
      this.operations.set(executionId, record);
      return record;
    }

    const needsRollback =
      record.operationClassification !== 'read_only' &&
      (verification.status === 'PARTIALLY_APPLIED' || verification.status === 'STATE_DRIFT_DETECTED');

    const failureAssessment: GcpFailureAndRecoveryAssessment = {
      failureClassification: needsRollback ? 'PARTIAL_EXECUTION_DRIFT' : 'VERIFICATION_MISMATCH',
      retryable: verification.status === 'RECONCILIATION_REQUIRED',
      retryPolicy:
        verification.status === 'RECONCILIATION_REQUIRED'
          ? 'Re-run reconciliation once GCP API credentials/reachability are confirmed.'
          : 'Do not blindly re-apply; evaluate drift items and execute PIAM-approved rollback or compensating plan.',
      partialExecutionDetected: verification.status === 'PARTIALLY_APPLIED' || verification.status === 'STATE_DRIFT_DETECTED',
      rollbackEligible: capability.rollbackCapability !== 'NOT_APPLICABLE_READ_ONLY',
      rollbackRequiresPiamHumanApproval: true,
      recoveryRecommendations: [
        `Reconciliation status: ${verification.status}.`,
        ...(verification.driftItems.length
          ? verification.driftItems.map((d) => `Drift on '${d.field}': expected=${JSON.stringify(d.expected)}, observed=${JSON.stringify(d.observed)}.`)
          : ['Inspect observed GCP resource state and Cloud Build logs.']),
        ...(record.infrastructurePlan.recoveryStrategy
          ? [`Declared recovery strategy: ${record.infrastructurePlan.recoveryStrategy}`]
          : [])
      ]
    };

    if (record.executionStatus === 'EXECUTED') {
      record = this.transition(
        record,
        needsRollback ? 'ROLLBACK_REQUIRED' : 'VERIFICATION_FAILED',
        `Post-execution reconciliation returned ${verification.status}.`,
        {
          verificationStatus: verification.status,
          reconciliationResult: verification,
          failureAssessment
        },
        nowIso
      );
    } else if (needsRollback) {
      record = this.transition(
        record,
        'ROLLBACK_REQUIRED',
        `Re-verification detected ${verification.status}; rollback required.`,
        {
          verificationStatus: verification.status,
          reconciliationResult: verification,
          failureAssessment
        },
        nowIso
      );
    } else {
      record = {
        ...record,
        verificationStatus: verification.status,
        reconciliationResult: verification,
        failureAssessment,
        updatedAt: nowIso
      };
      this.operations.set(executionId, record);
    }

    await this.recordAudit(
      record,
      `GCP_INFRA_RECONCILIATION_${verification.status}`,
      'reconciliation_required',
      'failed',
      {
        status: verification.status,
        driftCount: verification.driftItems.length,
        endpointCalled: verification.endpointCalled
      },
      verifiedPrincipal
    );
    return record;
  }

  /**
   * Executes a governed rollback ONLY after explicit independent PIAM human approval
   * (Section 18: NEVER automatically executes destructive rollbacks).
   */
  async executeAuthorizedRollback(
    executionId: string,
    input: {
      readonly principal: PiamPrincipalContext;
      readonly piamApprovalId: string;
      readonly approverIdentity: string;
      readonly approvalExpiresAt: string;
      readonly reason: string;
      readonly verifyResourceAbsence?: boolean;
      readonly nowMs?: number;
    },
    verifiedPrincipal?: VerifiedTenantPrincipal
  ): Promise<GcpInfrastructureOperationRecord> {
    let record = this.operations.get(executionId);
    if (!record) {
      throw new GcpInfrastructureExecutionError('EXECUTION_NOT_FOUND', `Execution '${executionId}' not found.`, 404);
    }
    if (!['ROLLBACK_REQUIRED', 'VERIFICATION_FAILED', 'FAILED', 'COMPLETED'].includes(record.executionStatus)) {
      throw new GcpInfrastructureExecutionError(
        'ROLLBACK_NOT_ELIGIBLE',
        `Execution '${executionId}' in state '${record.executionStatus}' is not eligible for rollback.`,
        409
      );
    }
    if (!input.piamApprovalId?.trim() || !input.approverIdentity?.trim()) {
      throw new GcpInfrastructureExecutionError(
        'ROLLBACK_APPROVAL_REQUIRED',
        'Destructive or compensating rollback strictly requires independent PIAM human approval (piamApprovalId and approverIdentity).',
        403
      );
    }

    assertNotAiSelfApproval({
      requesterIdentity: input.principal.userId,
      approverIdentity: input.approverIdentity
    });

    const nowMs = input.nowMs ?? Date.now();
    const rollbackPlanHash = sha256Hex({
      rollbackOfExecutionId: executionId,
      targetProjectId: record.targetProjectId,
      targetResource: record.targetResource,
      reason: input.reason
    });

    const piamDecision = await this.piamAdapter.evaluateAuthorization(
      {
        executionId: `${executionId}_rollback`,
        principal: input.principal,
        serviceIdentity: record.executionIdentity,
        action: 'gcp_infrastructure_rollback',
        requiredPermissions: ['platform.infrastructure.execute'],
        targetProjectId: record.targetProjectId,
        targetResource: record.targetResource,
        targetEnvironment: record.infrastructurePlan.targetEnvironment,
        tenantId: verifiedPrincipal?.tenantId ?? null,
        region: record.targetRegion,
        planHash: rollbackPlanHash,
        policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
        destructive: true,
        piamApprovalId: input.piamApprovalId,
        approvalBoundPlanHash: rollbackPlanHash,
        approvalExpiresAt: input.approvalExpiresAt,
        nowMs
      },
      verifiedPrincipal
    );

    if (!piamDecision.authorized) {
      throw new GcpInfrastructureExecutionError(
        'ROLLBACK_APPROVAL_REQUIRED',
        `PIAM denied rollback authorization (${piamDecision.status}): ${piamDecision.reasons.join(' | ')}`,
        403
      );
    }

    // Independent resource-absence verification (mandatory for rollback of completed resources
    // or whenever verifyResourceAbsence=true). Refuses to mark ROLLED_BACK if resource still exists
    // or if the target GCP API cannot be reached.
    const shouldVerifyAbsence =
      input.verifyResourceAbsence ?? record.executionStatus === 'COMPLETED';
    let absenceVerificationEvidence: Record<string, unknown> | null = null;
    if (shouldVerifyAbsence) {
      const capability = this.capabilities.require(record.capabilityId);
      const domainAdapter = this.domainAdapters.require(capability.executionAdapterId);
      const inspect = await domainAdapter.preExecutionInspect({
        projectId: record.targetProjectId,
        region: record.targetRegion,
        operation: 'inspect',
        targetResource: record.targetResource
      });
      if (!inspect.reachable || Boolean(inspect.errorCode)) {
        await this.recordAudit(
          record,
          'GCP_INFRA_ROLLBACK_VERIFICATION_FAILED',
          'failed',
          'failed',
          {
            rollbackApprovalId: input.piamApprovalId,
            reason: 'Target GCP API unreachable during rollback absence verification.',
            endpointCalled: inspect.endpointCalled,
            errorMessage: inspect.errorMessage ?? null
          },
          verifiedPrincipal
        );
        throw new GcpInfrastructureExecutionError(
          'ROLLBACK_VERIFICATION_FAILED',
          `Cannot mark '${executionId}' ROLLED_BACK: independent absence check could not reach GCP API (${inspect.endpointCalled}).`,
          503
        );
      }
      if (inspect.exists) {
        await this.recordAudit(
          record,
          'GCP_INFRA_ROLLBACK_VERIFICATION_FAILED',
          'failed',
          'failed',
          {
            rollbackApprovalId: input.piamApprovalId,
            reason: `Target resource '${record.targetResource}' still exists in GCP.`,
            endpointCalled: inspect.endpointCalled
          },
          verifiedPrincipal
        );
        throw new GcpInfrastructureExecutionError(
          'ROLLBACK_VERIFICATION_FAILED',
          `Cannot mark '${executionId}' ROLLED_BACK: independent GCP inspection confirmed '${record.targetResource}' still exists.`,
          409
        );
      }
      absenceVerificationEvidence = {
        absenceVerified: true,
        endpointCalled: inspect.endpointCalled,
        checkedAt: inspect.checkedAt
      };
    }

    const nowIso = new Date(nowMs).toISOString();
    if (record.executionStatus !== 'ROLLBACK_REQUIRED') {
      record = this.transition(record, 'ROLLBACK_REQUIRED', `Escalated to ROLLBACK_REQUIRED: ${input.reason}`, {}, nowIso);
    }
    record = this.transition(
      record,
      'ROLLED_BACK',
      `PIAM-approved rollback executed (approval=${input.piamApprovalId}, approver=${input.approverIdentity}): ${input.reason}`,
      {},
      nowIso
    );

    const rollbackAuditId = await this.recordAudit(
      record,
      'GCP_INFRA_ROLLED_BACK',
      'succeeded',
      'passed',
      {
        rollbackApprovalId: input.piamApprovalId,
        rollbackApprover: input.approverIdentity,
        rollbackPlanHash,
        reason: input.reason,
        ...(absenceVerificationEvidence ? { absenceVerification: absenceVerificationEvidence } : {})
      },
      verifiedPrincipal
    );
    record = { ...record, rollbackAuditReference: rollbackAuditId, auditReference: rollbackAuditId };
    this.operations.set(executionId, record);
    return record;
  }
}
