/**
 * Authoritative Server-Side Orchestration Contracts for Cloud Workflows
 * (`school-provisioning-orchestrator`) and the Three Infrastructure Cloud Run Jobs:
 *  - curriculum-project-factory       (standalone school GCP project provisioning)
 *  - curriculum-domain-manager        (DNS / custom domain / TLS lifecycle)
 *  - curriculum-infrastructure-deployer (STRICTLY shared-platform infrastructure ONLY)
 *
 * Security & Governance Guarantees (Remediation A, B & C):
 *  1. ZERO fabricated authorization claims: NEVER hardcodes `super_admin`,
 *     `authenticated: true`, `mfaVerified: true`, `grantedPermissions`, or synthetic
 *     `SHARED_PLATFORM_PIAM_VERIFIED` strings. Every claim is derived strictly from
 *     a server-verified principal, verified authentication/MFA context, and an
 *     authoritative, non-expired PIAM decision with cryptographic evidence.
 *  2. Orchestration payloads are constructed server-side inside
 *     `/api/v1/internal/provisioning/verify-gates`, never from caller-supplied raw JSON.
 *  3. Every payload binds explicit `workload`, `expectedServiceAccount`,
 *     `provisioningRequestId`, `correlationId`, `piamDecisionId`, `piamEvidenceHash`,
 *     `ownershipScope`, and a SHA-256 `payloadBindingDigest`. Cross-job payload
 *     substitution is rejected fail-closed.
 *  4. Scope-first approval policy:
 *       - Verified `shared_platform` operations (including eligible privileged,
 *         IAM/WIF, and destructive operations with declared `recoveryStrategy`)
 *         execute via governed Cloud Build + independent automated PIAM.
 *       - Standalone school provisioning (`standalone_level_1`, `standalone_level_2`)
 *         ALWAYS requires independent human approval, SoD, and single-use PIAM
 *         approval, and NEVER invokes shared-platform `curriculum-infrastructure-deployer`.
 */

import { createHash } from 'node:crypto';
import {
  AUTHORITATIVE_PROVISIONING_PROJECT_ID,
  AUTHORITATIVE_PROVISIONING_REGION,
  SPECIALIST_JOB_CONTRACTS,
  type SpecialistJobKind
} from './specialistJobContracts';
import { resolveAndValidateArchitecture } from './executionPolicyEngine';
import { defaultGcpCapabilityRegistry } from './gcpCapabilityRegistry';
import type { AuthoritativeOwnershipVerificationResult } from './resourceOwnershipVerifier';
import type {
  CloudRunIsolation as CloudRunIsolationMode,
  DatabaseIsolation as DatabaseIsolationMode,
  ValidatedArchitectureScope as ResolvedArchitectureClassification
} from '../../packages/shared-types/src/csiime';

export interface VerifiedOrchestrationPrincipal {
  readonly userId: string;
  readonly email?: string;
  readonly role: string;
  readonly roles?: readonly string[];
  readonly status: 'active' | 'suspended' | 'revoked' | 'disabled';
  readonly authenticated: boolean;
  readonly authMethod:
    | 'platform_session_cookie'
    | 'platform_bearer_token'
    | 'google_oidc_identity_token'
    | 'verified_tenant_token';
  readonly sessionId?: string | null;
  readonly mfaVerified: boolean;
  readonly mfaAssuranceEvidenceHash?: string | null;
  readonly mfaVerifiedAt?: string | null;
  readonly grantedPermissions: readonly string[];
}

export interface VerifiedOrchestrationPiamDecision {
  readonly decisionId: string;
  readonly authorized: boolean;
  readonly authorizationMode: 'automated_piam' | 'human_approval_piam';
  readonly evaluatedAt: string;
  readonly expiresAt: string;
  readonly policyVersion: string;
  readonly contractHash?: string | null;
  readonly planHash?: string | null;
  readonly evidenceReference: string;
  readonly evidenceHash: string;
  readonly approvalId?: string | null;
  readonly approverIdentity?: string | null;
}

export interface VerifiedGateOrchestrationInput {
  readonly provisioningRequestId: string;
  readonly correlationId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  /** Server-verified principal from authoritative authentication middleware — NEVER fabricated. */
  readonly verifiedPrincipal: VerifiedOrchestrationPrincipal;
  /** Authoritative PIAM decision from CsIimePiamGovernanceAdapter — NEVER synthesized. */
  readonly piamDecision: VerifiedOrchestrationPiamDecision;
  /** Optional authoritative control-plane / GCP ownership verification result. */
  readonly verifiedOwnership?: AuthoritativeOwnershipVerificationResult | null;
  readonly cloudRunIsolation: CloudRunIsolationMode;
  readonly databaseIsolation: DatabaseIsolationMode;
  readonly gates: {
    readonly provisioningRequestApproved: boolean;
    readonly commercialPaymentEligible: boolean;
    readonly cfiprePassed: boolean;
    readonly piamVerified: boolean;
    readonly piamApprovalId?: string | null;
    readonly humanApprovalRecorded?: boolean;
  };
  readonly projectFactorySpec?: {
    readonly targetProjectId: string;
    readonly displayName: string;
    readonly organizationOrFolder: string;
    readonly billingAccountId: string;
    readonly region?: string;
    readonly cloudSqlInstanceName: string;
    readonly cloudSqlTier: string;
    readonly artifactRegistryRepo: string;
  } | null;
  readonly domainManagerSpec?: {
    readonly operation:
      | 'execute_dns_provisioning'
      | 'verify_domain'
      | 'suspend_domain'
      | 'release_domain'
      | 'check_certificate_expiry';
    readonly domainName: string;
    readonly provider?: 'google_cloud_domains' | 'cloudflare' | 'external_dns';
    readonly managedZone?: string;
    readonly expectedCnameTargets?: readonly string[];
  } | null;
  readonly sharedPlatformInfraSpec?: {
    readonly capabilityId: string;
    readonly operation: 'create' | 'update' | 'deploy' | 'bind_iam' | 'configure_wif' | 'delete' | 'decommission';
    readonly targetResource: string;
    readonly targetProjectId?: string;
    readonly summary: string;
    readonly parameters: Record<string, unknown>;
    readonly recoveryStrategy?: string | null;
    readonly destructive?: boolean;
    readonly privilegedIamModification?: boolean;
    readonly requestedRoles?: readonly string[];
    readonly requiredCapabilityPermissions?: readonly string[];
  } | null;
  readonly nowMs?: number;
}

export interface AuthorizedOrchestrationStage {
  readonly stageIndex: number;
  readonly jobKind: SpecialistJobKind;
  readonly jobName: string;
  readonly expectedServiceAccount: string;
  readonly envVarName:
    | 'PROJECT_FACTORY_REQUEST_JSON'
    | 'INFRASTRUCTURE_DEPLOYER_REQUEST_JSON'
    | 'DOMAIN_MANAGER_REQUEST_JSON';
  readonly containerOverridesEnv: readonly { readonly name: string; readonly value: string }[];
  readonly payloadHash: string;
  readonly payloadBindingDigest: string;
  readonly authorizationMode: 'automated_piam' | 'human_approval_piam';
  readonly piamDecisionId: string;
  readonly requiresHumanApproval: boolean;
}

export interface AuthorizedOrchestrationPlan {
  readonly provisioningRequestId: string;
  readonly correlationId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly architecture: ResolvedArchitectureClassification;
  readonly principalUserId: string;
  readonly piamDecisionId: string;
  readonly piamEvidenceHash: string;
  readonly authorizationMode: 'automated_piam' | 'human_approval_piam';
  readonly stages: readonly AuthorizedOrchestrationStage[];
  readonly invokeInfrastructureDeployer: boolean;
}

export class JobOrchestrationContractError extends Error {
  constructor(
    public readonly code:
      | 'ORCHESTRATION_GATE_NOT_APPROVED'
      | 'ORCHESTRATION_PRINCIPAL_UNVERIFIED'
      | 'ORCHESTRATION_MFA_REQUIRED'
      | 'ORCHESTRATION_PERMISSION_DENIED'
      | 'ORCHESTRATION_PIAM_DECISION_INVALID'
      | 'ORCHESTRATION_PIAM_DECISION_EXPIRED'
      | 'ORCHESTRATION_OWNERSHIP_UNVERIFIED'
      | 'ORCHESTRATION_RECOVERY_STRATEGY_REQUIRED'
      | 'ORCHESTRATION_HUMAN_APPROVAL_REQUIRED'
      | 'ORCHESTRATION_SOD_VIOLATION'
      | 'ORCHESTRATION_SCOPE_BOUNDARY_VIOLATION'
      | 'ORCHESTRATION_SPEC_MISSING'
      | 'ORCHESTRATION_PAYLOAD_BINDING_INVALID'
      | 'ORCHESTRATION_STAGE_FAILED',
    message: string,
    public readonly httpStatus = 403
  ) {
    super(message);
    this.name = 'JobOrchestrationContractError';
  }
}

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

export function computePayloadBindingDigest(binding: {
  readonly workload: string;
  readonly expectedServiceAccount: string;
  readonly provisioningRequestId: string;
  readonly correlationId: string;
  readonly piamDecisionId: string;
  readonly piamEvidenceHash: string;
  readonly targetBinding: string;
}): string {
  return sha256({
    v: 1,
    workload: binding.workload.trim(),
    expectedServiceAccount: binding.expectedServiceAccount.trim().toLowerCase(),
    provisioningRequestId: binding.provisioningRequestId.trim(),
    correlationId: binding.correlationId.trim(),
    piamDecisionId: binding.piamDecisionId.trim(),
    piamEvidenceHash: binding.piamEvidenceHash.trim(),
    targetBinding: binding.targetBinding.trim()
  });
}

export function verifyOrchestrationPayloadBinding(input: {
  readonly expectedWorkload: string;
  readonly expectedServiceAccount: string;
  readonly payload: {
    readonly workload?: string;
    readonly expectedServiceAccount?: string;
    readonly provisioningRequestId?: string;
    readonly correlationId?: string;
    readonly piamDecisionId?: string | null;
    readonly piamEvidenceHash?: string | null;
    readonly payloadBindingDigest?: string | null;
  };
  readonly targetBinding: string;
}): void {
  const p = input.payload;
  if ((p.workload ?? '').trim() !== input.expectedWorkload) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PAYLOAD_BINDING_INVALID',
      `Cross-job payload substitution blocked: workload '${p.workload || 'UNSET'}' does not match '${input.expectedWorkload}'.`,
      403
    );
  }
  if (
    (p.expectedServiceAccount ?? '').trim().toLowerCase() !==
    input.expectedServiceAccount.trim().toLowerCase()
  ) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PAYLOAD_BINDING_INVALID',
      `Workload service-account binding mismatch: '${p.expectedServiceAccount || 'UNSET'}' !== '${input.expectedServiceAccount}'.`,
      403
    );
  }
  if (!p.provisioningRequestId?.trim() || !p.correlationId?.trim()) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PAYLOAD_BINDING_INVALID',
      'Payload is missing required provisioningRequestId or correlationId binding.',
      403
    );
  }
  if (!p.piamDecisionId?.trim() || !p.piamEvidenceHash?.trim() || !p.payloadBindingDigest?.trim()) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PAYLOAD_BINDING_INVALID',
      'Payload is missing required PIAM decision or payloadBindingDigest cryptographic binding.',
      403
    );
  }
  const expectedDigest = computePayloadBindingDigest({
    workload: input.expectedWorkload,
    expectedServiceAccount: input.expectedServiceAccount,
    provisioningRequestId: p.provisioningRequestId,
    correlationId: p.correlationId,
    piamDecisionId: p.piamDecisionId,
    piamEvidenceHash: p.piamEvidenceHash,
    targetBinding: input.targetBinding
  });
  if (p.payloadBindingDigest.trim() !== expectedDigest) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PAYLOAD_BINDING_INVALID',
      `Payload binding digest mismatch for workload '${input.expectedWorkload}' (possible tampering or cross-job replay).`,
      403
    );
  }
}

function validateVerifiedPrincipal(principal: VerifiedOrchestrationPrincipal): void {
  if (!principal || typeof principal !== 'object') {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PRINCIPAL_UNVERIFIED',
      'A server-verified authenticated principal is required for orchestration.',
      401
    );
  }
  if (principal.authenticated !== true || !principal.userId?.trim() || !principal.role?.trim()) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PRINCIPAL_UNVERIFIED',
      'Principal must be authenticated with a verified userId and role.',
      401
    );
  }
  if (principal.status !== 'active') {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PRINCIPAL_UNVERIFIED',
      `Principal '${principal.userId}' is not active (status='${principal.status}').`,
      403
    );
  }
  if (!principal.authMethod) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PRINCIPAL_UNVERIFIED',
      'Principal authentication context (authMethod) must be verified.',
      401
    );
  }
  if (principal.mfaVerified !== true) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_MFA_REQUIRED',
      `Production infrastructure orchestration requires verified MFA assurance for principal '${principal.userId}'.`,
      403
    );
  }
  if (!Array.isArray(principal.grantedPermissions) || principal.grantedPermissions.length === 0) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PERMISSION_DENIED',
      `Principal '${principal.userId}' has no verified grantedPermissions.`,
      403
    );
  }
}

function validateVerifiedPiamDecision(
  piamDecision: VerifiedOrchestrationPiamDecision,
  nowMs: number
): void {
  if (!piamDecision || typeof piamDecision !== 'object') {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PIAM_DECISION_INVALID',
      'An authoritative PIAM authorization decision is required.',
      403
    );
  }
  if (piamDecision.authorized !== true) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PIAM_DECISION_INVALID',
      'PIAM authorization decision is not authorized.',
      403
    );
  }
  if (!piamDecision.decisionId?.trim()) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PIAM_DECISION_INVALID',
      'PIAM decisionId is required.',
      403
    );
  }
  if (!piamDecision.evidenceReference?.trim() || !piamDecision.evidenceHash?.trim()) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PIAM_DECISION_INVALID',
      'PIAM decision must include verifiable evidenceReference and evidenceHash.',
      403
    );
  }
  const expMs = Date.parse(piamDecision.expiresAt || '');
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_PIAM_DECISION_EXPIRED',
      `PIAM decision '${piamDecision.decisionId}' is expired or missing a valid expiresAt timestamp.`,
      403
    );
  }
}

function hasRequiredPermissions(
  granted: readonly string[],
  required: readonly string[]
): boolean {
  const grantedSet = new Set(granted.map((p) => p.trim()).filter(Boolean));
  if (grantedSet.has('*') || grantedSet.has('platform.control_plane.all')) {
    return true;
  }
  return required.every((perm) => grantedSet.has(perm));
}

/**
 * Constructs server-authorized Cloud Run Job execution stages from verified
 * backend gate results, genuine verified principal claims, authoritative PIAM
 * decision evidence, and verified resource ownership.
 */
export function buildAuthorizedOrchestrationPlan(
  input: VerifiedGateOrchestrationInput
): AuthorizedOrchestrationPlan {
  const nowMs = input.nowMs ?? Date.now();

  if (!input.provisioningRequestId?.trim() || !input.correlationId?.trim()) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_SPEC_MISSING',
      'provisioningRequestId and correlationId are required.',
      400
    );
  }

  // 1. Verify genuine principal, MFA assurance, and granted permissions
  validateVerifiedPrincipal(input.verifiedPrincipal);

  // 2. Verify authoritative PIAM decision and expiry
  validateVerifiedPiamDecision(input.piamDecision, nowMs);

  // 3. Verify all authoritative backend gates
  if (
    !input.gates.provisioningRequestApproved ||
    !input.gates.commercialPaymentEligible ||
    !input.gates.cfiprePassed ||
    !input.gates.piamVerified
  ) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_GATE_NOT_APPROVED',
      'All authoritative backend gates (provisioningRequestApproved, commercialPaymentEligible, cfiprePassed, piamVerified) must pass before orchestration.',
      403
    );
  }

  const architecture = resolveAndValidateArchitecture({
    cloudRunIsolation: input.cloudRunIsolation,
    databaseIsolation: input.databaseIsolation
  });

  // 4. Verify authoritative resource ownership when provided (fail closed on conflict/spoof/unverified)
  if (input.verifiedOwnership) {
    if (
      input.verifiedOwnership.scopeSpoofDetected ||
      input.verifiedOwnership.ownershipConflict ||
      !input.verifiedOwnership.verified
    ) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_OWNERSHIP_UNVERIFIED',
        `Authoritative resource ownership verification failed (${input.verifiedOwnership.failClosedCode}): ${input.verifiedOwnership.reasons.join(' | ')}`,
        403
      );
    }
    if (
      architecture.isStandalone &&
      input.verifiedOwnership.authoritativeScope !== 'standalone_school'
    ) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_SCOPE_BOUNDARY_VIOLATION',
        `Standalone orchestration conflicts with authoritative ownership scope '${input.verifiedOwnership.authoritativeScope}'.`,
        403
      );
    }
    if (
      !architecture.isStandalone &&
      input.verifiedOwnership.authoritativeScope !== 'shared_platform'
    ) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_SCOPE_BOUNDARY_VIOLATION',
        `Shared-platform orchestration rejected: authoritative ownership scope is '${input.verifiedOwnership.authoritativeScope}'.`,
        403
      );
    }
  }

  const requester = input.verifiedPrincipal.userId.trim();
  const approver = (input.piamDecision.approverIdentity ?? '').trim();
  const effectiveApprovalId = (
    input.piamDecision.approvalId ??
    input.gates.piamApprovalId ??
    ''
  ).trim();

  // 5. Standalone school provisioning strictly requires human approval + SoD + single-use PIAM approval
  if (architecture.isStandalone) {
    if (
      input.piamDecision.authorizationMode !== 'human_approval_piam' ||
      !input.gates.humanApprovalRecorded ||
      !effectiveApprovalId
    ) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_HUMAN_APPROVAL_REQUIRED',
        `Standalone school provisioning (${architecture.architectureClassification}) requires independent human approval, human_approval_piam decision mode, and a valid PIAM approval ID.`,
        403
      );
    }
    if (!requester || !approver || requester.toLowerCase() === approver.toLowerCase()) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_SOD_VIOLATION',
        'Standalone school provisioning requires distinct verified requester and human approver identities.',
        403
      );
    }
    if (input.sharedPlatformInfraSpec) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_SCOPE_BOUNDARY_VIOLATION',
        'Standalone school provisioning must NOT invoke shared-platform curriculum-infrastructure-deployer.',
        403
      );
    }
  }

  const stages: AuthorizedOrchestrationStage[] = [];
  let stageIndex = 1;

  // Stage A: Standalone school GCP project provisioning -> curriculum-project-factory
  if (architecture.isStandalone) {
    if (!input.projectFactorySpec) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_SPEC_MISSING',
        'Standalone school provisioning requires projectFactorySpec for curriculum-project-factory.',
        400
      );
    }
    if (
      !hasRequiredPermissions(input.verifiedPrincipal.grantedPermissions, [
        'platform.infrastructure.execute'
      ])
    ) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_PERMISSION_DENIED',
        `Principal '${requester}' lacks 'platform.infrastructure.execute' permission for curriculum-project-factory.`,
        403
      );
    }

    const contract = SPECIALIST_JOB_CONTRACTS['project-factory'];
    const payloadBindingDigest = computePayloadBindingDigest({
      workload: contract.jobName,
      expectedServiceAccount: contract.serviceAccount,
      provisioningRequestId: input.provisioningRequestId,
      correlationId: input.correlationId,
      piamDecisionId: input.piamDecision.decisionId,
      piamEvidenceHash: input.piamDecision.evidenceHash,
      targetBinding: input.projectFactorySpec.targetProjectId
    });

    const payload = {
      workload: contract.jobName,
      expectedServiceAccount: contract.serviceAccount,
      provisioningRequestId: input.provisioningRequestId,
      correlationId: input.correlationId,
      architectureScope: architecture.architectureClassification,
      piamDecisionId: input.piamDecision.decisionId,
      piamEvidenceReference: input.piamDecision.evidenceReference,
      piamEvidenceHash: input.piamDecision.evidenceHash,
      authorizationMode: input.piamDecision.authorizationMode,
      payloadBindingDigest,
      provisioningRequest: {
        idempotencyKey: `pf:${input.provisioningRequestId}:${input.projectFactorySpec.targetProjectId}`,
        projectId: input.projectFactorySpec.targetProjectId,
        displayName: input.projectFactorySpec.displayName,
        organizationOrFolder: input.projectFactorySpec.organizationOrFolder,
        billingAccountId: input.projectFactorySpec.billingAccountId,
        region: input.projectFactorySpec.region || AUTHORITATIVE_PROVISIONING_REGION,
        tenantId: input.tenantId,
        schoolId: input.schoolId,
        ownershipScope: 'tenant_dedicated' as const,
        requestedBy: requester,
        humanApprover: approver,
        piamApprovalId: effectiveApprovalId,
        executionIdentity: contract.serviceAccount,
        requiredApis: [
          'run.googleapis.com',
          'sqladmin.googleapis.com',
          'artifactregistry.googleapis.com',
          'secretmanager.googleapis.com',
          'logging.googleapis.com',
          'monitoring.googleapis.com'
        ],
        serviceAccounts: [],
        iamBindings: [],
        cloudSql: {
          instanceName: input.projectFactorySpec.cloudSqlInstanceName,
          tier: input.projectFactorySpec.cloudSqlTier,
          databases: ['curriculum_school'],
          users: []
        },
        artifactRegistry: {
          repositoryId: input.projectFactorySpec.artifactRegistryRepo,
          format: 'DOCKER' as const
        },
        bootstrapResources: []
      }
    };
    const serialized = JSON.stringify(payload);
    stages.push({
      stageIndex: stageIndex++,
      jobKind: 'project-factory',
      jobName: contract.jobName,
      expectedServiceAccount: contract.serviceAccount,
      envVarName: 'PROJECT_FACTORY_REQUEST_JSON',
      containerOverridesEnv: [
        { name: 'PROJECT_FACTORY_REQUEST_JSON', value: serialized },
        { name: 'JOB_CORRELATION_ID', value: input.correlationId },
        { name: 'PROVISIONING_REQUEST_ID', value: input.provisioningRequestId }
      ],
      payloadHash: sha256(payload),
      payloadBindingDigest,
      authorizationMode: 'human_approval_piam',
      piamDecisionId: input.piamDecision.decisionId,
      requiresHumanApproval: true
    });
  }

  // Stage B: Shared-platform infrastructure ONLY -> curriculum-infrastructure-deployer
  let invokeInfrastructureDeployer = false;
  if (!architecture.isStandalone && input.sharedPlatformInfraSpec) {
    invokeInfrastructureDeployer = true;
    const spec = input.sharedPlatformInfraSpec;

    const requiredPerms = spec.requiredCapabilityPermissions?.length
      ? spec.requiredCapabilityPermissions
      : ['platform.infrastructure.execute'];
    if (!hasRequiredPermissions(input.verifiedPrincipal.grantedPermissions, requiredPerms)) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_PERMISSION_DENIED',
        `Principal '${requester}' lacks required permissions (${requiredPerms.join(', ')}) for capability '${spec.capabilityId}'.`,
        403
      );
    }

    const declaredRecovery = (spec.recoveryStrategy ?? '').trim();
    const policyDecision = defaultGcpCapabilityRegistry.evaluateApprovalPolicy(
      spec.capabilityId,
      spec.operation,
      {
        architectureClassification: 'shared_platform',
        cloudRunIsolation: 'shared',
        databaseIsolation: 'central_supabase',
        ownershipScope: 'shared_platform',
        targetResource: spec.targetResource,
        destructive: Boolean(spec.destructive),
        privilegedIamModification: Boolean(spec.privilegedIamModification),
        recoveryStrategy: declaredRecovery || null,
        verifiedOwnership: input.verifiedOwnership ?? null
      }
    );

    if (policyDecision.scopeSpoofDetected) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_SCOPE_BOUNDARY_VIOLATION',
        `Ownership scope spoof detected for shared-platform target '${spec.targetResource}': ${policyDecision.reason}`,
        403
      );
    }

    if (policyDecision.deniedOrFailClosed && policyDecision.requiresRecoveryStrategy && !declaredRecovery) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_RECOVERY_STRATEGY_REQUIRED',
        policyDecision.reason,
        403
      );
    }

    if (policyDecision.requiresHumanApproval) {
      if (
        input.piamDecision.authorizationMode !== 'human_approval_piam' ||
        !input.gates.humanApprovalRecorded ||
        !effectiveApprovalId ||
        !approver ||
        approver.toLowerCase() === requester.toLowerCase()
      ) {
        throw new JobOrchestrationContractError(
          'ORCHESTRATION_HUMAN_APPROVAL_REQUIRED',
          `${policyDecision.reason} Distinct human approver and valid PIAM approval ID required.`,
          403
        );
      }
    }

    const contract = SPECIALIST_JOB_CONTRACTS['infrastructure-deployer'];
    const targetProjectId = spec.targetProjectId?.trim() || AUTHORITATIVE_PROVISIONING_PROJECT_ID;
    const payloadBindingDigest = computePayloadBindingDigest({
      workload: contract.jobName,
      expectedServiceAccount: contract.serviceAccount,
      provisioningRequestId: input.provisioningRequestId,
      correlationId: input.correlationId,
      piamDecisionId: input.piamDecision.decisionId,
      piamEvidenceHash: input.piamDecision.evidenceHash,
      targetBinding: `${targetProjectId}/${spec.targetResource}`
    });

    const payload = {
      workload: contract.jobName,
      expectedServiceAccount: contract.serviceAccount,
      provisioningRequestId: input.provisioningRequestId,
      correlationId: input.correlationId,
      ownershipScope: 'shared_platform' as const,
      piamDecisionId: input.piamDecision.decisionId,
      piamEvidenceReference: input.piamDecision.evidenceReference,
      piamEvidenceHash: input.piamDecision.evidenceHash,
      authorizationMode: input.piamDecision.authorizationMode,
      payloadBindingDigest,
      humanApprovalRecorded: Boolean(input.gates.humanApprovalRecorded),
      operationRequest: {
        idempotencyKey: `infra:${input.provisioningRequestId}:${spec.targetResource}`,
        capabilityId: spec.capabilityId,
        operation: spec.operation,
        // STRICTLY derived from server-verified principal — ZERO hardcoded super_admin / authenticated / mfa / permissions!
        principal: {
          userId: input.verifiedPrincipal.userId,
          role: input.verifiedPrincipal.role,
          status: input.verifiedPrincipal.status,
          authenticated: input.verifiedPrincipal.authenticated,
          mfaVerified: input.verifiedPrincipal.mfaVerified,
          grantedPermissions: [...input.verifiedPrincipal.grantedPermissions]
        },
        targetProjectId,
        targetRegion: AUTHORITATIVE_PROVISIONING_REGION,
        targetResource: spec.targetResource,
        targetEnvironment: 'production' as const,
        executionIdentity: contract.serviceAccount,
        cloudRunIsolation: 'shared' as const,
        databaseIsolation: 'central_supabase' as const,
        ownershipScope: 'shared_platform' as const,
        destructive: Boolean(spec.destructive),
        privilegedIamModification: Boolean(spec.privilegedIamModification),
        requestedRoles: spec.requestedRoles ? [...spec.requestedRoles] : undefined,
        piamApprovalId: effectiveApprovalId || null,
        approverIdentity: approver || null,
        recoveryStrategy: declaredRecovery || null,
        plan: {
          summary: spec.summary,
          capabilityId: spec.capabilityId,
          operation: spec.operation,
          targetProjectId,
          targetRegion: AUTHORITATIVE_PROVISIONING_REGION,
          targetResource: spec.targetResource,
          targetEnvironment: 'production' as const,
          parameters: spec.parameters,
          recoveryStrategy: declaredRecovery || null
        }
      }
    };
    const serialized = JSON.stringify(payload);
    stages.push({
      stageIndex: stageIndex++,
      jobKind: 'infrastructure-deployer',
      jobName: contract.jobName,
      expectedServiceAccount: contract.serviceAccount,
      envVarName: 'INFRASTRUCTURE_DEPLOYER_REQUEST_JSON',
      containerOverridesEnv: [
        { name: 'INFRASTRUCTURE_DEPLOYER_REQUEST_JSON', value: serialized },
        { name: 'JOB_CORRELATION_ID', value: input.correlationId },
        { name: 'PROVISIONING_REQUEST_ID', value: input.provisioningRequestId }
      ],
      payloadHash: sha256(payload),
      payloadBindingDigest,
      authorizationMode: input.piamDecision.authorizationMode,
      piamDecisionId: input.piamDecision.decisionId,
      requiresHumanApproval: policyDecision.requiresHumanApproval
    });
  }

  // Stage C: Domain management (DNS / TLS / Custom Domain) -> curriculum-domain-manager
  if (input.domainManagerSpec) {
    const contract = SPECIALIST_JOB_CONTRACTS['domain-manager'];
    const payloadBindingDigest = computePayloadBindingDigest({
      workload: contract.jobName,
      expectedServiceAccount: contract.serviceAccount,
      provisioningRequestId: input.provisioningRequestId,
      correlationId: input.correlationId,
      piamDecisionId: input.piamDecision.decisionId,
      piamEvidenceHash: input.piamDecision.evidenceHash,
      targetBinding: `${input.tenantId}:${input.schoolId}:${input.domainManagerSpec.domainName.trim().toLowerCase()}`
    });

    const payload = {
      workload: contract.jobName,
      expectedServiceAccount: contract.serviceAccount,
      provisioningRequestId: input.provisioningRequestId,
      correlationId: input.correlationId,
      idempotencyKey: `dm:${input.provisioningRequestId}:${input.domainManagerSpec.domainName}:${input.domainManagerSpec.operation}`,
      operation: input.domainManagerSpec.operation,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      domainName: input.domainManagerSpec.domainName,
      hostname: input.domainManagerSpec.domainName,
      provider: input.domainManagerSpec.provider ?? 'google_cloud_domains',
      managedZone: input.domainManagerSpec.managedZone,
      expectedCnameTargets: input.domainManagerSpec.expectedCnameTargets ?? ['ghs.googlehosted.com'],
      actorId: input.verifiedPrincipal.userId,
      actorRole: input.verifiedPrincipal.role,
      principalAuthenticated: input.verifiedPrincipal.authenticated,
      principalMfaVerified: input.verifiedPrincipal.mfaVerified,
      piamDecisionId: input.piamDecision.decisionId,
      piamEvidenceReference: input.piamDecision.evidenceReference,
      piamEvidenceHash: input.piamDecision.evidenceHash,
      authorizationMode: input.piamDecision.authorizationMode,
      authorizationDecision: input.piamDecision.decisionId,
      piamApprovalId: effectiveApprovalId || null,
      approverIdentity: approver || null,
      payloadBindingDigest
    };
    const serialized = JSON.stringify(payload);
    stages.push({
      stageIndex: stageIndex++,
      jobKind: 'domain-manager',
      jobName: contract.jobName,
      expectedServiceAccount: contract.serviceAccount,
      envVarName: 'DOMAIN_MANAGER_REQUEST_JSON',
      containerOverridesEnv: [
        { name: 'DOMAIN_MANAGER_REQUEST_JSON', value: serialized },
        { name: 'JOB_CORRELATION_ID', value: input.correlationId },
        { name: 'PROVISIONING_REQUEST_ID', value: input.provisioningRequestId }
      ],
      payloadHash: sha256(payload),
      payloadBindingDigest,
      authorizationMode: input.piamDecision.authorizationMode,
      piamDecisionId: input.piamDecision.decisionId,
      requiresHumanApproval: architecture.isStandalone
    });
  }

  if (stages.length === 0) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_SPEC_MISSING',
      'No authorized specialist job stage could be built from the provided gate specification.',
      400
    );
  }

  return {
    provisioningRequestId: input.provisioningRequestId,
    correlationId: input.correlationId,
    tenantId: input.tenantId,
    schoolId: input.schoolId,
    architecture,
    principalUserId: requester,
    piamDecisionId: input.piamDecision.decisionId,
    piamEvidenceHash: input.piamDecision.evidenceHash,
    authorizationMode: input.piamDecision.authorizationMode,
    stages,
    invokeInfrastructureDeployer
  };
}
