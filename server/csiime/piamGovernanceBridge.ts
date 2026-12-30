/**
 * CS-IIME PIAM Governance Integration Adapter (Phase 3).
 *
 * Bridges CS-IIME governed infrastructure orchestration into the EXISTING
 * `server/piamVerificationAdapter.ts`, `server/csiime/authorizationGovernance.ts`,
 * and `server/authorization/permissions.ts` without creating an alternative
 * authorization engine.
 *
 * Enforces all Section 7 PIAM authorization controls:
 *  - Principal identity & active-status verification.
 *  - Service identity verification (rejects forbidden runtime/legacy/default SAs).
 *  - Permission evaluation & policy-version verification.
 *  - Resource-level, environment-level, and risk-based authorization.
 *  - Mandatory human approval for standalone school provisioning, destructive ops,
 *    privileged IAM modifications, and high-risk production mutations.
 *  - Exact execution-plan hash & target-resource approval binding (any material
 *    execution-plan modification invalidates prior approvals).
 *  - Approval expiry & single-use consumption via `PiamVerificationAdapter`.
 */

import { randomBytes } from 'node:crypto';
import type { CloudRunIsolation, DatabaseIsolation } from '../../packages/shared-types/src/csiime';
import {
  assertAutomatedPiamAuthorizationValid,
  assertPiamApprovalMatchesContract,
  evaluatePiamApprovalRequirement,
  type PiamAutomatedAuthorizationRequest,
  type PiamAutomatedAuthorizationResult,
  type PiamGovernanceAction,
  type PiamOperationRiskDecision,
  type PiamVerificationAdapter,
  type PiamVerificationResult,
  UnavailablePiamVerificationAdapter
} from '../piamVerificationAdapter';
import type { TenantProvisioningContract } from '../tenantDatabaseProvisioner';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  APPROVED_CSIIME_EXECUTION_IDENTITIES,
  CsIimeAuthorizationGovernance,
  FORBIDDEN_BROAD_IAM_ROLES
} from './authorizationGovernance';
import { sha256Hex } from './ledgerRepository';

export const AUTHORITATIVE_PIAM_POLICY_VERSION = 'piam-policy-v2.0';

const FORBIDDEN_BUILD_OR_RUNTIME_SAS = new Set<string>([
  'vertex-express',
  'cs-frontend-runtime',
  'cf-frontend-runtime',
  'backend-runtime',
  'scme-runtime',
  'ais-gemini-key-896645ef4fc7445'
]);

export interface PiamPrincipalContext {
  readonly userId: string;
  readonly role: string;
  readonly status: 'active' | 'suspended' | 'revoked' | 'disabled';
  readonly authenticated: boolean;
  readonly mfaVerified?: boolean;
  readonly grantedPermissions?: readonly string[];
  readonly tenantId?: string | null;
}

export interface PiamAuthorizationEvaluationInput {
  readonly executionId: string;
  readonly principal: PiamPrincipalContext;
  readonly serviceIdentity: string;
  readonly action: PiamGovernanceAction | string;
  readonly requiredPermissions: readonly string[];
  readonly targetProjectId: string;
  readonly targetResource: string;
  readonly targetEnvironment: 'ci' | 'staging' | 'production';
  readonly tenantId: string | null;
  readonly schoolId?: string | null;
  readonly applicationInstanceId?: string;
  readonly region: string;
  readonly planHash: string;
  readonly policyVersion: string;
  readonly destructive?: boolean;
  readonly recoveryStrategy?: string | null;
  readonly cloudRunIsolation?: CloudRunIsolation | null;
  readonly databaseIsolation?: DatabaseIsolation | null;
  readonly ownershipScope?: 'shared_platform' | 'tenant_dedicated' | null;
  readonly sharedPlatformAutomationEligible?: boolean;
  readonly standaloneSchoolProvisioning?: boolean;
  readonly privilegedIamModification?: boolean;
  readonly requestedRoles?: readonly string[];
  readonly piamApprovalId?: string | null;
  readonly approvalBoundPlanHash?: string | null;
  readonly approvalExpiresAt?: string | null;
  readonly authorizationId?: string | null;
  readonly automatedAuthNonce?: string | null;
  readonly nowMs?: number;
}

export interface PiamAuthorizationEvaluationResult {
  readonly authorized: boolean;
  readonly decisionId: string;
  readonly status:
    | 'AUTHORIZED'
    | 'APPROVAL_REQUIRED'
    | 'DENIED'
    | 'PIAM_UNAVAILABLE'
    | 'EXPIRED'
    | 'PLAN_MODIFIED';
  readonly authorizationMode: 'automated_piam' | 'human_approval_piam' | 'denied';
  readonly automatedAuthorizationVerified: boolean;
  readonly policyVersionVerified: boolean;
  readonly principalVerified: boolean;
  readonly serviceIdentityVerified: boolean;
  readonly permissionsVerified: boolean;
  readonly resourceAuthorized: boolean;
  readonly environmentAuthorized: boolean;
  readonly riskDecision: PiamOperationRiskDecision;
  readonly humanApprovalRequired: boolean;
  readonly approvalVerified: boolean;
  readonly approvalId: string | null;
  readonly approverIdentity: string | null;
  readonly piamEvidenceReference: string | null;
  readonly piamEvidenceHash: string | null;
  readonly reasons: readonly string[];
  readonly evaluatedAt: string;
}

export class PiamGovernanceBridgeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 403
  ) {
    super(message);
    this.name = 'PiamGovernanceBridgeError';
  }
}

function shortIdentity(identity: string): string {
  const lower = (identity || '').trim().toLowerCase();
  const idx = lower.indexOf('@');
  return idx > 0 ? lower.slice(0, idx) : lower;
}

/**
 * Adapter integrating CS-IIME orchestration with the repository's authoritative
 * `PiamVerificationAdapter` and `CsIimeAuthorizationGovernance`.
 */
export class CsIimePiamGovernanceAdapter {
  private readonly piamAdapter: PiamVerificationAdapter;
  private readonly governance: CsIimeAuthorizationGovernance | null;
  private readonly expectedPolicyVersion: string;
  private readonly usedAutomatedNonces = new Set<string>();

  constructor(options?: {
    piamAdapter?: PiamVerificationAdapter;
    governance?: CsIimeAuthorizationGovernance | null;
    expectedPolicyVersion?: string;
  }) {
    this.piamAdapter = options?.piamAdapter ?? new UnavailablePiamVerificationAdapter();
    this.governance = options?.governance ?? null;
    this.expectedPolicyVersion = options?.expectedPolicyVersion ?? AUTHORITATIVE_PIAM_POLICY_VERSION;
  }

  isExternalPiamConfigured(): boolean {
    return !(this.piamAdapter instanceof UnavailablePiamVerificationAdapter);
  }

  async checkHealth() {
    if (this.piamAdapter.checkHealth) {
      return this.piamAdapter.checkHealth();
    }
    const configured = this.isExternalPiamConfigured();
    return {
      configured,
      reachable: configured,
      authenticated: configured,
      verifier: configured ? 'injected-piam-adapter' : 'unconfigured',
      detail: configured ? 'PIAM adapter injected.' : 'PIAM adapter unconfigured (fail-closed).',
      checkedAt: new Date().toISOString()
    };
  }

  async evaluateAuthorization(
    input: PiamAuthorizationEvaluationInput,
    verifiedPrincipal?: VerifiedTenantPrincipal
  ): Promise<PiamAuthorizationEvaluationResult> {
    const nowMs = input.nowMs ?? Date.now();
    const evaluatedAt = new Date(nowMs).toISOString();
    const decisionId = `piam_auth_${sha256Hex({
      executionId: input.executionId,
      planHash: input.planHash,
      targetResource: input.targetResource,
      evaluatedAt
    }).slice(0, 24)}`;

    const reasons: string[] = [];

    // 1. Policy-version verification
    const policyVersionVerified = input.policyVersion.trim() === this.expectedPolicyVersion;
    if (!policyVersionVerified) {
      reasons.push(
        `PIAM policy version '${input.policyVersion}' does not match active authoritative policy '${this.expectedPolicyVersion}'.`
      );
    }

    // 2. Principal identity & status verification
    const principalVerified = Boolean(
      input.principal &&
      input.principal.authenticated === true &&
      input.principal.userId?.trim() &&
      input.principal.status === 'active'
    );
    if (!principalVerified) {
      reasons.push(
        `Principal '${input.principal?.userId || 'anonymous'}' is unauthenticated or not active (status=${input.principal?.status ?? 'unknown'}).`
      );
    }

    // 3. Service identity verification (reject forbidden runtime/legacy/default SAs)
    const rawSa = (input.serviceIdentity || '').trim().toLowerCase();
    const shortSa = shortIdentity(rawSa);
    const isForbiddenSa =
      !rawSa ||
      FORBIDDEN_BUILD_OR_RUNTIME_SAS.has(shortSa) ||
      rawSa.endsWith('@cloudbuild.gserviceaccount.com') ||
      rawSa.endsWith('-compute@developer.gserviceaccount.com');
    const isApprovedSa =
      !isForbiddenSa &&
      (APPROVED_CSIIME_EXECUTION_IDENTITIES.includes(shortSa) ||
        shortSa === 'scme-build-validator' ||
        shortSa === 'curriculum-ci-deployer');
    const serviceIdentityVerified = isApprovedSa;
    if (!serviceIdentityVerified) {
      reasons.push(
        `Service identity '${input.serviceIdentity || 'UNSET'}' is not an authorized Cloud Build / CS-IIME execution identity.`
      );
    }

    // 4. Broad IAM role prohibition
    if (Array.isArray(input.requestedRoles)) {
      for (const role of input.requestedRoles) {
        if (FORBIDDEN_BROAD_IAM_ROLES.some((f) => f.toLowerCase() === role.toLowerCase())) {
          reasons.push(`Requested IAM role '${role}' violates least-privilege policy.`);
        }
      }
    }

    // 5. Permission evaluation
    const granted = new Set((input.principal?.grantedPermissions ?? []).map((p) => p.trim()));
    const isSuperAdmin = input.principal?.role === 'super_admin' || input.principal?.role === 'platform_admin';
    const missingPermissions = input.requiredPermissions.filter(
      (reqPerm) => !isSuperAdmin && !granted.has(reqPerm) && !granted.has('*')
    );
    const permissionsVerified = missingPermissions.length === 0;
    if (!permissionsVerified) {
      reasons.push(`Principal lacks required permissions: ${missingPermissions.join(', ')}.`);
    }

    // 6. Resource-level & environment-level authorization
    const resourceAuthorized = Boolean(
      input.targetProjectId?.trim() &&
      input.targetResource?.trim() &&
      !input.targetResource.includes('..')
    );
    if (!resourceAuthorized) {
      reasons.push('Target project and resource identifier are required and must be valid.');
    }

    const environmentAuthorized =
      input.targetEnvironment === 'ci' ||
      input.targetEnvironment === 'staging' ||
      (input.targetEnvironment === 'production' && (input.principal?.mfaVerified !== false));
    if (!environmentAuthorized) {
      reasons.push(`Target environment '${input.targetEnvironment}' requires MFA-verified authorization.`);
    }

    // Optional project authorization record verification when governance + authorizationId supplied
    if (this.governance && input.authorizationId) {
      try {
        await this.governance.validateProjectAuthorization(
          {
            projectId: input.targetProjectId,
            tenantId: input.tenantId,
            operations: [input.destructive ? 'decommission' : 'configure'],
            resourceTypes: ['cloud_build_run'],
            authorizationId: input.authorizationId
          },
          verifiedPrincipal
        );
      } catch (err: unknown) {
        reasons.push(err instanceof Error ? err.message : 'Project authorization validation failed.');
      }
    }

    // 7. Scope-first risk-based authorization via existing PIAM_OPERATION_RISK_POLICY.
    //    Verified shared-platform operations (including governed privileged/IAM/WIF and
    //    destructive operations with an explicit recoveryStrategy) may execute under
    //    independent automated PIAM + governed Cloud Build safeguards; standalone school
    //    provisioning and unknown/ambiguous scopes ALWAYS require independent human approval.
    const destructiveHasRecovery = !input.destructive || Boolean((input.recoveryStrategy ?? '').trim());
    if (input.destructive && !destructiveHasRecovery && input.ownershipScope === 'shared_platform') {
      reasons.push(
        'RECOVERY_STRATEGY_REQUIRED: Destructive shared-platform operations must declare a recoveryStrategy before automated PIAM authorization.'
      );
    }

    const isAuthoritativeSharedPlatformAutomated = Boolean(
      input.sharedPlatformAutomationEligible === true &&
      input.ownershipScope === 'shared_platform' &&
      input.cloudRunIsolation === 'shared' &&
      input.databaseIsolation === 'central_supabase' &&
      !input.standaloneSchoolProvisioning &&
      destructiveHasRecovery
    );

    const riskDecision = evaluatePiamApprovalRequirement({
      action: isAuthoritativeSharedPlatformAutomated ? 'read_only_inspection' : input.action,
      destructive: isAuthoritativeSharedPlatformAutomated ? false : Boolean(input.destructive),
      escalatedToPrivileged: Boolean(
        input.standaloneSchoolProvisioning ||
        (!isAuthoritativeSharedPlatformAutomated &&
          (input.privilegedIamModification ||
            (input.targetEnvironment === 'production' &&
              input.action !== 'read_only_inspection' &&
              input.action !== 'health_check' &&
              input.action !== 'compatibility_evaluation' &&
              input.action !== 'schema_migration_check')))
      )
    });

    const humanApprovalRequired = Boolean(
      !isAuthoritativeSharedPlatformAutomated &&
      (riskDecision.requiresHumanPiamApproval ||
        input.standaloneSchoolProvisioning ||
        input.destructive ||
        input.privilegedIamModification)
    );

    // 8. Check immediate non-approval failures first
    if (reasons.length > 0) {
      return {
        authorized: false,
        decisionId,
        status: 'DENIED',
        authorizationMode: 'denied',
        automatedAuthorizationVerified: false,
        policyVersionVerified,
        principalVerified,
        serviceIdentityVerified,
        permissionsVerified,
        resourceAuthorized,
        environmentAuthorized,
        riskDecision,
        humanApprovalRequired,
        approvalVerified: false,
        approvalId: input.piamApprovalId ?? null,
        approverIdentity: null,
        piamEvidenceReference: null,
        piamEvidenceHash: null,
        reasons,
        evaluatedAt
      };
    }

    // 9. Automated PIAM authorization path (DISTINCT from human approval!)
    //    NEVER treat absence of humanApprovalRequired as verified authorization or approval.
    //    Always require an authenticated, verifiable PIAM assertion with evidence & replay protection.
    if (!humanApprovalRequired) {
      if (!this.piamAdapter.verifyAutomatedAuthorization) {
        return {
          authorized: false,
          decisionId,
          status: 'PIAM_UNAVAILABLE',
          authorizationMode: 'denied',
          automatedAuthorizationVerified: false,
          policyVersionVerified,
          principalVerified,
          serviceIdentityVerified,
          permissionsVerified,
          resourceAuthorized,
          environmentAuthorized,
          riskDecision,
          humanApprovalRequired: false,
          approvalVerified: false,
          approvalId: null,
          approverIdentity: null,
          piamEvidenceReference: null,
          piamEvidenceHash: null,
          reasons: ['PIAM_AUTOMATED_AUTH_UNAVAILABLE: Configured PIAM adapter does not support authenticated automated authorization verification.'],
          evaluatedAt
        };
      }

      const nonce = (input.automatedAuthNonce ?? '').trim() || randomBytes(16).toString('hex');
      if (this.usedAutomatedNonces.has(nonce)) {
        return {
          authorized: false,
          decisionId,
          status: 'DENIED',
          authorizationMode: 'denied',
          automatedAuthorizationVerified: false,
          policyVersionVerified,
          principalVerified,
          serviceIdentityVerified,
          permissionsVerified,
          resourceAuthorized,
          environmentAuthorized,
          riskDecision,
          humanApprovalRequired: false,
          approvalVerified: false,
          approvalId: null,
          approverIdentity: null,
          piamEvidenceReference: null,
          piamEvidenceHash: null,
          reasons: ['PIAM_AUTOMATED_AUTH_REPLAYED: Authorization nonce has already been consumed.'],
          evaluatedAt
        };
      }

      const autoReq: PiamAutomatedAuthorizationRequest = {
        executionId: input.executionId,
        contractHash: input.planHash,
        operation: String(input.action),
        principal: input.principal.userId,
        serviceIdentity: input.serviceIdentity,
        requiredPermissions: input.requiredPermissions,
        targetProjectId: input.targetProjectId,
        targetResource: input.targetResource,
        tenantId: input.tenantId,
        schoolId: input.schoolId ?? null,
        environment: input.targetEnvironment,
        cloudRunIsolation: input.cloudRunIsolation ?? null,
        databaseIsolation: input.databaseIsolation ?? null,
        policyVersion: input.policyVersion,
        expiresAt: new Date(nowMs + 300_000).toISOString(),
        nonce
      };

      let autoRes: PiamAutomatedAuthorizationResult;
      try {
        autoRes = await this.piamAdapter.verifyAutomatedAuthorization(autoReq);
      } catch (err: unknown) {
        return {
          authorized: false,
          decisionId,
          status: 'PIAM_UNAVAILABLE',
          authorizationMode: 'denied',
          automatedAuthorizationVerified: false,
          policyVersionVerified,
          principalVerified,
          serviceIdentityVerified,
          permissionsVerified,
          resourceAuthorized,
          environmentAuthorized,
          riskDecision,
          humanApprovalRequired: false,
          approvalVerified: false,
          approvalId: null,
          approverIdentity: null,
          piamEvidenceReference: null,
          piamEvidenceHash: null,
          reasons: [err instanceof Error ? err.message : 'PIAM_UNAVAILABLE'],
          evaluatedAt
        };
      }

      try {
        assertAutomatedPiamAuthorizationValid(autoReq, autoRes, nowMs);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'PIAM_AUTOMATED_AUTH_DENIED';
        const status =
          msg === 'PIAM_UNAVAILABLE'
            ? 'PIAM_UNAVAILABLE'
            : msg === 'PIAM_AUTOMATED_AUTH_EXPIRED'
              ? 'EXPIRED'
              : 'DENIED';
        return {
          authorized: false,
          decisionId,
          status,
          authorizationMode: 'denied',
          automatedAuthorizationVerified: false,
          policyVersionVerified,
          principalVerified,
          serviceIdentityVerified,
          permissionsVerified,
          resourceAuthorized,
          environmentAuthorized,
          riskDecision,
          humanApprovalRequired: false,
          approvalVerified: false,
          approvalId: null,
          approverIdentity: null,
          piamEvidenceReference: autoRes.evidenceReference ?? null,
          piamEvidenceHash: autoRes.evidenceHash ?? null,
          reasons: [msg],
          evaluatedAt
        };
      }

      // Record nonce to prevent replay within this adapter lifetime
      this.usedAutomatedNonces.add(nonce);

      return {
        authorized: true,
        decisionId,
        status: 'AUTHORIZED',
        authorizationMode: 'automated_piam',
        automatedAuthorizationVerified: true,
        policyVersionVerified,
        principalVerified,
        serviceIdentityVerified,
        permissionsVerified,
        resourceAuthorized,
        environmentAuthorized,
        riskDecision,
        humanApprovalRequired: false,
        // NEVER mark human approvalVerified=true on an automated path!
        approvalVerified: false,
        approvalId: null,
        approverIdentity: null,
        piamEvidenceReference: autoRes.evidenceReference ?? null,
        piamEvidenceHash: autoRes.evidenceHash ?? null,
        reasons: [],
        evaluatedAt
      };
    }

    // Human approval IS mandatory
    const approvalId = (input.piamApprovalId ?? '').trim();
    if (!approvalId) {
      return {
        authorized: false,
        decisionId,
        status: 'APPROVAL_REQUIRED',
        authorizationMode: 'denied',
        automatedAuthorizationVerified: false,
        policyVersionVerified,
        principalVerified,
        serviceIdentityVerified,
        permissionsVerified,
        resourceAuthorized,
        environmentAuthorized,
        riskDecision,
        humanApprovalRequired: true,
        approvalVerified: false,
        approvalId: null,
        approverIdentity: null,
        piamEvidenceReference: null,
        piamEvidenceHash: null,
        reasons: [`Mandatory independent PIAM human approval is required: ${riskDecision.reason}`],
        evaluatedAt
      };
    }

    // Plan modification invalidates previous approval
    if (input.approvalBoundPlanHash && input.approvalBoundPlanHash !== input.planHash) {
      return {
        authorized: false,
        decisionId,
        status: 'PLAN_MODIFIED',
        authorizationMode: 'denied',
        automatedAuthorizationVerified: false,
        policyVersionVerified,
        principalVerified,
        serviceIdentityVerified,
        permissionsVerified,
        resourceAuthorized,
        environmentAuthorized,
        riskDecision,
        humanApprovalRequired: true,
        approvalVerified: false,
        approvalId,
        approverIdentity: null,
        piamEvidenceReference: null,
        piamEvidenceHash: null,
        reasons: [
          `PLAN_MODIFICATION_INVALIDATES_APPROVAL: Execution plan hash '${input.planHash.slice(0, 12)}' does not match approval-bound plan hash '${input.approvalBoundPlanHash.slice(0, 12)}'.`
        ],
        evaluatedAt
      };
    }

    // Expiry check before remote verification
    if (input.approvalExpiresAt) {
      const expMs = Date.parse(input.approvalExpiresAt);
      if (!Number.isFinite(expMs) || expMs <= nowMs) {
        return {
          authorized: false,
          decisionId,
          status: 'EXPIRED',
          authorizationMode: 'denied',
          automatedAuthorizationVerified: false,
          policyVersionVerified,
          principalVerified,
          serviceIdentityVerified,
          permissionsVerified,
          resourceAuthorized,
          environmentAuthorized,
          riskDecision,
          humanApprovalRequired: true,
          approvalVerified: false,
          approvalId,
          approverIdentity: null,
          piamEvidenceReference: null,
          piamEvidenceHash: null,
          reasons: [`PIAM approval '${approvalId}' expired at ${input.approvalExpiresAt}.`],
          evaluatedAt
        };
      }
    }

    // 10. Delegate to real PiamVerificationAdapter (fails closed when unconfigured)
    const syntheticContract = {
      contractId: input.executionId,
      approvalId,
      version: '2.0',
      issuer: 'curriculum-server-csiime',
      audience: 'piam-verification-authority',
      tenantId: input.tenantId ?? 'platform-control-plane',
      applicationInstanceId: input.applicationInstanceId ?? input.executionId,
      databaseStrategy: 'shared_supabase',
      storageStrategy: 'shared_gcs',
      region: input.region,
      customerProjectId: input.targetProjectId,
      issuedAt: evaluatedAt,
      expiresAt: input.approvalExpiresAt ?? new Date(nowMs + 900_000).toISOString()
    } as unknown as TenantProvisioningContract;

    const verifyReq = {
      approvalId,
      contractHash: input.planHash,
      contract: syntheticContract,
      operation: 'csiime_governed_execution' as const,
      requesterIdentity: input.principal.userId,
      schoolId: input.schoolId ?? null,
      region: input.region,
      targetResource: input.targetResource,
      riskClass: riskDecision.riskClass,
      requireExplicitExpiry: true
    };

    let verifyRes: PiamVerificationResult;
    try {
      verifyRes = await this.piamAdapter.verifyAndConsume(verifyReq);
    } catch (err: unknown) {
      return {
        authorized: false,
        decisionId,
        status: 'PIAM_UNAVAILABLE',
        authorizationMode: 'denied',
        automatedAuthorizationVerified: false,
        policyVersionVerified,
        principalVerified,
        serviceIdentityVerified,
        permissionsVerified,
        resourceAuthorized,
        environmentAuthorized,
        riskDecision,
        humanApprovalRequired: true,
        approvalVerified: false,
        approvalId,
        approverIdentity: null,
        piamEvidenceReference: null,
        piamEvidenceHash: null,
        reasons: [err instanceof Error ? err.message : 'PIAM_UNAVAILABLE'],
        evaluatedAt
      };
    }

    if (verifyRes.status === 'unavailable') {
      return {
        authorized: false,
        decisionId,
        status: 'PIAM_UNAVAILABLE',
        authorizationMode: 'denied',
        automatedAuthorizationVerified: false,
        policyVersionVerified,
        principalVerified,
        serviceIdentityVerified,
        permissionsVerified,
        resourceAuthorized,
        environmentAuthorized,
        riskDecision,
        humanApprovalRequired: true,
        approvalVerified: false,
        approvalId,
        approverIdentity: null,
        piamEvidenceReference: null,
        piamEvidenceHash: null,
        reasons: [verifyRes.reason || 'PIAM_UNAVAILABLE'],
        evaluatedAt
      };
    }

    try {
      assertPiamApprovalMatchesContract(verifyReq, verifyRes, nowMs);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'PIAM_APPROVAL_INVALID';
      const status =
        msg === 'PIAM_APPROVAL_EXPIRED'
          ? 'EXPIRED'
          : msg === 'PIAM_UNAVAILABLE'
            ? 'PIAM_UNAVAILABLE'
            : 'DENIED';
      return {
        authorized: false,
        decisionId,
        status,
        authorizationMode: 'denied',
        automatedAuthorizationVerified: false,
        policyVersionVerified,
        principalVerified,
        serviceIdentityVerified,
        permissionsVerified,
        resourceAuthorized,
        environmentAuthorized,
        riskDecision,
        humanApprovalRequired: true,
        approvalVerified: false,
        approvalId,
        approverIdentity: verifyRes.approverIdentity ?? null,
        piamEvidenceReference: verifyRes.evidenceReference ?? null,
        piamEvidenceHash: verifyRes.evidenceHash ?? null,
        reasons: [msg],
        evaluatedAt
      };
    }

    return {
      authorized: true,
      decisionId,
      status: 'AUTHORIZED',
      authorizationMode: 'human_approval_piam',
      automatedAuthorizationVerified: false,
      policyVersionVerified,
      principalVerified,
      serviceIdentityVerified,
      permissionsVerified,
      resourceAuthorized,
      environmentAuthorized,
      riskDecision,
      humanApprovalRequired: true,
      approvalVerified: true,
      approvalId,
      approverIdentity: verifyRes.approverIdentity ?? null,
      piamEvidenceReference: verifyRes.evidenceReference ?? null,
      piamEvidenceHash: verifyRes.evidenceHash ?? null,
      reasons: [],
      evaluatedAt
    };
  }
}
