/**
 * CS-IIME Gemini Advisory Guardrails (Section 14) & PIAM-Controlled JIT Authorization (Section 15).
 *
 * Security & Authority Boundaries:
 *  1. Dedicated Gemini SA (`ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com`)
 *     is strictly advisory: planning, configuration review, dependency analysis, error
 *     interpretation, and remediation suggestions ONLY.
 *  2. Gemini / AI agents can NEVER:
 *     - Approve their own proposals (`AI_SELF_APPROVAL_FORBIDDEN`),
 *     - Bypass PIAM authorization (`GEMINI_PIAM_BYPASS_FORBIDDEN`),
 *     - Directly mutate GCP infrastructure (`GEMINI_EXECUTION_AUTHORITY_FORBIDDEN`),
 *     - Escalate IAM privileges (`GEMINI_IAM_ESCALATION_FORBIDDEN`),
 *     - Submit uncontrolled Cloud Build jobs (`GEMINI_UNCONTROLLED_BUILD_FORBIDDEN`),
 *     - Access SCME master keys or central secrets (`SCME_SECRET_BOUNDARY_VIOLATION`).
 *  3. PIAM-Controlled JIT Authorization implements the full 9-stage least-privilege temporary
 *     elevation lifecycle (identifying missing permissions, computing minimal permissions,
 *     PIAM approval, independent human approval, time-bounded IAM Condition grant spec,
 *     execution binding, revocation spec, revocation verification, and audit logging),
 *     while honestly marking `liveJitOperational: false` until live GCP IAM binding, expiry,
 *     and revocation are verified by an authorized operator.
 */

import { randomUUID } from 'node:crypto';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { FORBIDDEN_BROAD_IAM_ROLES } from './authorizationGovernance';
import {
  defaultGcpCapabilityRegistry,
  type GcpCapabilityOperation,
  type GcpInfrastructureCapabilityRegistry
} from './gcpCapabilityRegistry';
import { sha256Hex, type CsIimeLedgerStore } from './ledgerRepository';

export const DEDICATED_GEMINI_ADVISORY_SA =
  'ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com';

export const MAX_JIT_ELEVATION_SECONDS = 14_400; // 4 hours maximum per change window
export const DEFAULT_JIT_ELEVATION_SECONDS = 3_600; // 1 hour default

const AI_AGENT_IDENTITY_PATTERN =
  /^(?:ais-gemini|gemini|ai-agent|llm|copilot|assistant|vertex-express|bot:)/i;

const FORBIDDEN_SCME_OR_SECRET_PERMISSIONS = [
  'secretmanager.versions.access',
  'cloudkms.cryptoKeyVersions.useToDecrypt',
  'cloudkms.cryptoKeyVersions.useToEncrypt',
  'cloudkms.cryptoKeys.setIamPolicy',
  'roles/cloudkms.admin',
  'roles/secretmanager.secretAccessor'
];

export class JitAndAdvisoryGovernanceError extends Error {
  constructor(
    public readonly code:
      | 'AI_SELF_APPROVAL_FORBIDDEN'
      | 'GEMINI_EXECUTION_AUTHORITY_FORBIDDEN'
      | 'GEMINI_PIAM_BYPASS_FORBIDDEN'
      | 'GEMINI_IAM_ESCALATION_FORBIDDEN'
      | 'GEMINI_UNCONTROLLED_BUILD_FORBIDDEN'
      | 'SCME_SECRET_BOUNDARY_VIOLATION'
      | 'FORBIDDEN_BROAD_ROLE'
      | 'JIT_INVALID_DURATION'
      | 'JIT_HUMAN_APPROVAL_REQUIRED'
      | 'JIT_SEPARATION_OF_DUTIES_VIOLATION'
      | 'JIT_NO_MISSING_PERMISSIONS',
    message: string,
    public readonly httpStatus = 403
  ) {
    super(message);
    this.name = 'JitAndAdvisoryGovernanceError';
  }
}

export function isAiOrAdvisoryIdentity(identity: string | null | undefined): boolean {
  const normalized = (identity || '').trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized === DEDICATED_GEMINI_ADVISORY_SA ||
    normalized.includes('ais-gemini-key-') ||
    AI_AGENT_IDENTITY_PATTERN.test(normalized)
  );
}

/**
 * Hard security invariant (Sections 9 & 14):
 * An AI agent or Gemini advisory identity can NEVER approve its own or any privileged proposal,
 * and an approver must always be strictly distinct from the requester.
 */
export function assertNotAiSelfApproval(input: {
  readonly requesterIdentity: string;
  readonly approverIdentity?: string | null;
}): void {
  const requester = (input.requesterIdentity || '').trim().toLowerCase();
  const approver = (input.approverIdentity || '').trim().toLowerCase();
  if (!approver) return;

  if (isAiOrAdvisoryIdentity(approver)) {
    throw new JitAndAdvisoryGovernanceError(
      'AI_SELF_APPROVAL_FORBIDDEN',
      `AI or advisory identity '${input.approverIdentity}' is strictly prohibited from approving infrastructure operations.`,
      403
    );
  }
  if (requester && requester === approver) {
    throw new JitAndAdvisoryGovernanceError(
      'AI_SELF_APPROVAL_FORBIDDEN',
      `Requester '${input.requesterIdentity}' cannot self-approve their own privileged infrastructure operation.`,
      403
    );
  }
}

export type AdvisoryAttemptedAction =
  | 'plan_proposal'
  | 'configuration_review'
  | 'dependency_analysis'
  | 'error_interpretation'
  | 'remediation_suggestion'
  | 'approve_proposal'
  | 'bypass_piam'
  | 'direct_infrastructure_mutation'
  | 'iam_privilege_escalation'
  | 'uncontrolled_cloud_build_submission'
  | 'access_scme_master_keys_or_secrets';

/**
 * Hard boundary enforcement for Section 14 Gemini Advisory Guardrails.
 */
export function assertAdvisoryOnlyBoundary(input: {
  readonly actorIdentity: string;
  readonly attemptedAction: AdvisoryAttemptedAction;
}): void {
  const allowedAdvisoryActions = new Set<AdvisoryAttemptedAction>([
    'plan_proposal',
    'configuration_review',
    'dependency_analysis',
    'error_interpretation',
    'remediation_suggestion'
  ]);

  if (allowedAdvisoryActions.has(input.attemptedAction)) {
    return;
  }

  switch (input.attemptedAction) {
    case 'approve_proposal':
      throw new JitAndAdvisoryGovernanceError(
        'AI_SELF_APPROVAL_FORBIDDEN',
        `Actor '${input.actorIdentity}' cannot approve infrastructure proposals; independent human PIAM approval is mandatory.`,
        403
      );
    case 'bypass_piam':
      throw new JitAndAdvisoryGovernanceError(
        'GEMINI_PIAM_BYPASS_FORBIDDEN',
        `Actor '${input.actorIdentity}' cannot bypass PIAM authorization checks.`,
        403
      );
    case 'direct_infrastructure_mutation':
      throw new JitAndAdvisoryGovernanceError(
        'GEMINI_EXECUTION_AUTHORITY_FORBIDDEN',
        `Advisory identity '${input.actorIdentity}' holds zero GCP infrastructure mutation authority.`,
        403
      );
    case 'iam_privilege_escalation':
      throw new JitAndAdvisoryGovernanceError(
        'GEMINI_IAM_ESCALATION_FORBIDDEN',
        `Advisory identity '${input.actorIdentity}' cannot escalate IAM privileges or modify IAM bindings.`,
        403
      );
    case 'uncontrolled_cloud_build_submission':
      throw new JitAndAdvisoryGovernanceError(
        'GEMINI_UNCONTROLLED_BUILD_FORBIDDEN',
        `Advisory identity '${input.actorIdentity}' cannot submit uncontrolled Cloud Build jobs.`,
        403
      );
    case 'access_scme_master_keys_or_secrets':
      throw new JitAndAdvisoryGovernanceError(
        'SCME_SECRET_BOUNDARY_VIOLATION',
        `Advisory identity '${input.actorIdentity}' is strictly prohibited from accessing SCME master keys or central secrets.`,
        403
      );
  }
}

export interface InfrastructureAdvisoryAnalysis {
  readonly analysisId: string;
  readonly advisoryIdentity: typeof DEDICATED_GEMINI_ADVISORY_SA;
  readonly authorityLevel: 'ADVISORY_ONLY_NO_EXECUTION';
  readonly capabilityId: string;
  readonly domain: string;
  readonly operation: string;
  readonly targetProjectId: string;
  readonly targetResource: string;
  readonly humanApprovalRequired: boolean;
  readonly riskClassification: string;
  readonly requiredIamPermissions: readonly string[];
  readonly dependencyChecklist: readonly string[];
  readonly guardrailFindings: readonly string[];
  readonly recommendedNextSteps: readonly string[];
  readonly generatedAt: string;
}

/**
 * Deterministic advisory service representing the bounded advisory capabilities of the
 * dedicated Gemini identity (`ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com`).
 * Produces planning, review, dependency analysis, and error remediation guidance ONLY —
 * never executes GCP operations or bypasses PIAM.
 */
export class GeminiInfrastructureAdvisoryService {
  private readonly capabilities: GcpInfrastructureCapabilityRegistry;

  constructor(capabilities: GcpInfrastructureCapabilityRegistry = defaultGcpCapabilityRegistry) {
    this.capabilities = capabilities;
  }

  analyzeInfrastructureRequest(input: {
    readonly capabilityId: string;
    readonly operation: GcpCapabilityOperation | string;
    readonly targetProjectId: string;
    readonly targetResource: string;
    readonly region?: string;
    readonly scriptPath?: string | null;
    readonly standaloneSchoolScope?: boolean;
  }): InfrastructureAdvisoryAnalysis {
    assertAdvisoryOnlyBoundary({
      actorIdentity: DEDICATED_GEMINI_ADVISORY_SA,
      attemptedAction: 'plan_proposal'
    });

    const cap = this.capabilities.validateOperationAllowed({
      capabilityId: input.capabilityId,
      operation: input.operation,
      targetResource: input.targetResource,
      standaloneSchoolScope: input.standaloneSchoolScope
    });

    const humanApprovalRequired = this.capabilities.requiresHumanApproval(cap.capabilityId, input.operation);
    const dependencyChecklist = [
      `Verify GCP API '${cap.gcpService}' is enabled in project '${input.targetProjectId}'.`,
      `Verify target execution identity '${cap.requiredExecutionIdentity}' exists and holds required permissions.`,
      ...cap.requiredPreconditions.map((pre) => `Precondition required: ${pre}`)
    ];

    const guardrailFindings: string[] = [
      `Advisory identity '${DEDICATED_GEMINI_ADVISORY_SA}' cannot authorize, approve, or execute this operation.`,
      `All execution mutations must route exclusively through CS-IIME -> Cloud Shell Governance -> Google Cloud Build.`
    ];
    if (cap.prohibitsCentralSupabaseReplacement) {
      guardrailFindings.push(
        'Central Curriculum Server PostgreSQL must remain on Supabase; Cloud SQL scope is restricted to standalone school or approved organization projects.'
      );
    }
    if (cap.scmeBoundaryProtected) {
      guardrailFindings.push(
        'SCME remains the exclusive authority for secret payloads and cryptographic keys; only metadata inspection/container provisioning is permitted.'
      );
    }

    const recommendedNextSteps = [
      '1. Generate an immutable infrastructure execution plan and compute its SHA-256 plan hash.',
      '2. Submit the plan to PIAM for principal, resource, and permission authorization.',
      humanApprovalRequired
        ? '3. Obtain independent human PIAM approval (requester != approver, never AI self-approval).'
        : '3. Routine read-only inspection may proceed once PIAM authorization passes.',
      '4. Execute via Cloud Shell Governance Service and Google Cloud Build, then run independent post-execution reconciliation.'
    ];

    return {
      analysisId: `adv_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      advisoryIdentity: DEDICATED_GEMINI_ADVISORY_SA,
      authorityLevel: 'ADVISORY_ONLY_NO_EXECUTION',
      capabilityId: cap.capabilityId,
      domain: cap.domain,
      operation: input.operation,
      targetProjectId: input.targetProjectId,
      targetResource: input.targetResource,
      humanApprovalRequired,
      riskClassification: cap.riskClassification,
      requiredIamPermissions: cap.requiredIamPermissions,
      dependencyChecklist,
      guardrailFindings,
      recommendedNextSteps,
      generatedAt: new Date().toISOString()
    };
  }

  interpretGcpApiError(input: {
    readonly errorCode: string;
    readonly errorMessage: string;
    readonly capabilityId?: string;
    readonly targetProjectId?: string;
  }): {
    readonly advisoryIdentity: typeof DEDICATED_GEMINI_ADVISORY_SA;
    readonly authorityLevel: 'ADVISORY_ONLY_NO_EXECUTION';
    readonly rootCauseCategory: string;
    readonly recommendedRemediation: readonly string[];
    readonly requiresJitElevationProposal: boolean;
  } {
    assertAdvisoryOnlyBoundary({
      actorIdentity: DEDICATED_GEMINI_ADVISORY_SA,
      attemptedAction: 'error_interpretation'
    });

    const combined = `${input.errorCode} ${input.errorMessage}`.toLowerCase();
    if (combined.includes('permission_denied') || combined.includes('403') || combined.includes('auth_denied')) {
      return {
        advisoryIdentity: DEDICATED_GEMINI_ADVISORY_SA,
        authorityLevel: 'ADVISORY_ONLY_NO_EXECUTION',
        rootCauseCategory: 'MISSING_GCP_IAM_PERMISSION',
        requiresJitElevationProposal: true,
        recommendedRemediation: [
          'Inspect live IAM bindings on the dedicated execution service account using read-only gcloud get-iam-policy.',
          'Generate a PIAM-controlled JIT elevation plan scoped strictly to the missing permissions with an IAM Condition expiry.',
          'Obtain independent human approval before applying any temporary IAM binding.'
        ]
      };
    }
    if (combined.includes('billing') || combined.includes('disabled') || combined.includes('service_not_activated')) {
      return {
        advisoryIdentity: DEDICATED_GEMINI_ADVISORY_SA,
        authorityLevel: 'ADVISORY_ONLY_NO_EXECUTION',
        rootCauseCategory: 'GCP_PROJECT_OR_API_PREREQUISITE',
        requiresJitElevationProposal: false,
        recommendedRemediation: [
          `Verify project '${input.targetProjectId ?? 'curious-subject-477114-e4'}' billing linkage and enabled Google Cloud APIs.`,
          'Re-run read-only project/service-usage inventory inspection before retrying.'
        ]
      };
    }
    if (combined.includes('not_found') || combined.includes('404')) {
      return {
        advisoryIdentity: DEDICATED_GEMINI_ADVISORY_SA,
        authorityLevel: 'ADVISORY_ONLY_NO_EXECUTION',
        rootCauseCategory: 'TARGET_RESOURCE_MISSING',
        requiresJitElevationProposal: false,
        recommendedRemediation: [
          'Confirm target project, region, and resource identifier spelling.',
          'Run adopt-before-create inspection to determine whether the resource must be provisioned through an approved plan.'
        ]
      };
    }

    return {
      advisoryIdentity: DEDICATED_GEMINI_ADVISORY_SA,
      authorityLevel: 'ADVISORY_ONLY_NO_EXECUTION',
      rootCauseCategory: 'TRANSIENT_OR_EXECUTION_FAILURE',
      requiresJitElevationProposal: false,
      recommendedRemediation: [
        'Inspect Cloud Build logs and CS-IIME audit trail for the failing step.',
        'Run post-execution reconciliation to assess partial application or state drift before retrying or rolling back.'
      ]
    };
  }
}

// ============================================================================
// SECTION 15: PIAM-CONTROLLED JUST-IN-TIME (JIT) AUTHORIZATION MODEL
// ============================================================================

export type JitLifecycleStage =
  | 'MISSING_PERMISSIONS_IDENTIFIED'
  | 'MINIMUM_PERMISSIONS_DETERMINED'
  | 'PIAM_AUTHORIZATION_REQUESTED'
  | 'HUMAN_APPROVAL_VERIFIED'
  | 'TEMPORARY_GRANT_PREPARED'
  | 'EXECUTION_BOUND'
  | 'REVOCATION_INITIATED'
  | 'REVOCATION_VERIFIED'
  | 'AUDIT_PERSISTED';

export interface JitElevationRequest {
  readonly executionId: string;
  readonly targetProjectId: string;
  readonly targetResourceScope: string;
  readonly executionIdentity: string;
  readonly requestedBy: string;
  readonly capabilityId: string;
  readonly currentPermissions: readonly string[];
  readonly requiredPermissions: readonly string[];
  readonly candidateNarrowRole: string;
  readonly durationSeconds?: number;
  readonly piamAuthorizationRef?: string | null;
  readonly humanApprovalRef?: string | null;
  readonly approverIdentity?: string | null;
  readonly nowMs?: number;
}

export interface JitElevationPlanRecord {
  readonly jitGrantId: string;
  readonly executionId: string;
  readonly targetProjectId: string;
  readonly targetResourceScope: string;
  readonly executionIdentity: string;
  readonly requestedBy: string;
  readonly capabilityId: string;
  readonly missingPermissions: readonly string[];
  readonly minimumRequiredPermissions: readonly string[];
  readonly candidateNarrowRole: string;
  readonly durationSeconds: number;
  readonly expiresAt: string;
  readonly piamAuthorizationRef: string | null;
  readonly humanApprovalRef: string | null;
  readonly approverIdentity: string | null;
  readonly stagesCompleted: readonly JitLifecycleStage[];
  readonly pendingLiveStages: readonly JitLifecycleStage[];
  readonly grantCommandSpec: string;
  readonly verifyGrantCommandSpec: string;
  readonly revocationCommandSpec: string;
  readonly verifyRevocationCommandSpec: string;
  /** Strictly false until live GCP IAM binding, expiry, and revocation are verified. */
  readonly liveJitOperational: false;
  readonly readinessClassification: 'REQUIRES_IAM_AUTHORIZATION' | 'REQUIRES_HUMAN_APPROVAL';
  readonly createdAt: string;
}

export class PiamJitAuthorizationOrchestrator {
  private readonly ledger: CsIimeLedgerStore | null;

  constructor(ledger: CsIimeLedgerStore | null = null) {
    this.ledger = ledger;
  }

  async prepareJitElevationPlan(
    input: JitElevationRequest,
    principal?: VerifiedTenantPrincipal
  ): Promise<JitElevationPlanRecord> {
    const nowMs = input.nowMs ?? Date.now();
    const createdAt = new Date(nowMs).toISOString();

    // 1. Validate narrow role & block broad roles or SCME/secret payload escalation
    const role = (input.candidateNarrowRole || '').trim();
    if (!role || FORBIDDEN_BROAD_IAM_ROLES.some((f) => f.toLowerCase() === role.toLowerCase())) {
      throw new JitAndAdvisoryGovernanceError(
        'FORBIDDEN_BROAD_ROLE',
        `JIT elevation strictly prohibits broad role '${role || 'UNSET'}'. Use a narrow least-privilege role.`,
        403
      );
    }
    if (FORBIDDEN_SCME_OR_SECRET_PERMISSIONS.some((p) => p.toLowerCase() === role.toLowerCase())) {
      throw new JitAndAdvisoryGovernanceError(
        'SCME_SECRET_BOUNDARY_VIOLATION',
        `JIT elevation cannot grant SCME/secret-payload role '${role}'.`,
        403
      );
    }
    for (const perm of input.requiredPermissions) {
      if (FORBIDDEN_SCME_OR_SECRET_PERMISSIONS.some((p) => p.toLowerCase() === perm.toLowerCase())) {
        throw new JitAndAdvisoryGovernanceError(
          'SCME_SECRET_BOUNDARY_VIOLATION',
          `JIT elevation cannot request SCME/secret-payload permission '${perm}'.`,
          403
        );
      }
    }

    // 2. Enforce strict bounded duration
    const durationSeconds = input.durationSeconds ?? DEFAULT_JIT_ELEVATION_SECONDS;
    if (!Number.isInteger(durationSeconds) || durationSeconds < 60 || durationSeconds > MAX_JIT_ELEVATION_SECONDS) {
      throw new JitAndAdvisoryGovernanceError(
        'JIT_INVALID_DURATION',
        `JIT elevation duration must be an integer between 60 and ${MAX_JIT_ELEVATION_SECONDS} seconds (received ${durationSeconds}).`,
        400
      );
    }

    // 3. Identify missing permissions & minimum required permissions
    const currentSet = new Set(input.currentPermissions.map((p) => p.trim()));
    const missingPermissions = [...new Set(input.requiredPermissions.map((p) => p.trim()).filter((p) => p && !currentSet.has(p)))];
    if (missingPermissions.length === 0) {
      throw new JitAndAdvisoryGovernanceError(
        'JIT_NO_MISSING_PERMISSIONS',
        'Execution identity already holds all required permissions; JIT elevation is unnecessary.',
        400
      );
    }

    // 4. Enforce independent human approval & separation of duties if approver supplied
    if (input.approverIdentity) {
      assertNotAiSelfApproval({
        requesterIdentity: input.requestedBy,
        approverIdentity: input.approverIdentity
      });
    }

    const expiresAt = new Date(nowMs + durationSeconds * 1000).toISOString();
    const jitGrantId = `jit_${sha256Hex({
      executionId: input.executionId,
      executionIdentity: input.executionIdentity,
      role,
      missingPermissions,
      expiresAt
    }).slice(0, 20)}`;

    const saEmail = input.executionIdentity.includes('@')
      ? input.executionIdentity
      : `${input.executionIdentity}@${input.targetProjectId}.iam.gserviceaccount.com`;
    const conditionTitle = `csiime_jit_${jitGrantId}`;
    const conditionExpr = `request.time < timestamp("${expiresAt}")`;

    const grantCommandSpec =
      `gcloud projects add-iam-policy-binding ${input.targetProjectId} ` +
      `--member="serviceAccount:${saEmail}" ` +
      `--role="${role}" ` +
      `--condition="expression=${conditionExpr},title=${conditionTitle},description=PIAM-approved JIT grant for ${input.executionId}"`;

    const verifyGrantCommandSpec =
      `gcloud projects get-iam-policy ${input.targetProjectId} --flatten="bindings[]" ` +
      `--filter="bindings.members:serviceAccount:${saEmail} AND bindings.role:${role} AND bindings.condition.title:${conditionTitle}"`;

    const revocationCommandSpec =
      `gcloud projects remove-iam-policy-binding ${input.targetProjectId} ` +
      `--member="serviceAccount:${saEmail}" ` +
      `--role="${role}" ` +
      `--condition="expression=${conditionExpr},title=${conditionTitle},description=PIAM-approved JIT grant for ${input.executionId}"`;

    const verifyRevocationCommandSpec =
      `gcloud projects get-iam-policy ${input.targetProjectId} --flatten="bindings[]" ` +
      `--filter="bindings.condition.title:${conditionTitle}"`;

    const hasApproval = Boolean(input.piamAuthorizationRef?.trim() && input.humanApprovalRef?.trim() && input.approverIdentity?.trim());
    const stagesCompleted: JitLifecycleStage[] = [
      'MISSING_PERMISSIONS_IDENTIFIED',
      'MINIMUM_PERMISSIONS_DETERMINED',
      'PIAM_AUTHORIZATION_REQUESTED',
      ...(hasApproval ? (['HUMAN_APPROVAL_VERIFIED', 'TEMPORARY_GRANT_PREPARED'] as JitLifecycleStage[]) : []),
      'AUDIT_PERSISTED'
    ];
    const pendingLiveStages: JitLifecycleStage[] = [
      ...(hasApproval ? [] : (['HUMAN_APPROVAL_VERIFIED', 'TEMPORARY_GRANT_PREPARED'] as JitLifecycleStage[])),
      'EXECUTION_BOUND',
      'REVOCATION_INITIATED',
      'REVOCATION_VERIFIED'
    ];

    if (this.ledger) {
      await this.ledger.appendAuditEvent(
        {
          executionId: input.executionId,
          tenantId: principal?.tenantId ?? null,
          targetProjectId: input.targetProjectId,
          requestedBy: input.requestedBy,
          authorizedBy: input.approverIdentity ?? null,
          executionIdentity: saEmail,
          action: 'PIAM_JIT_ELEVATION_PLAN_PREPARED',
          resourceIdentifier: `${input.targetResourceScope}:${role}`,
          verificationOutcome: 'not_applicable',
          outcome: 'succeeded',
          details: {
            jitGrantId,
            capabilityId: input.capabilityId,
            missingPermissions,
            candidateNarrowRole: role,
            durationSeconds,
            expiresAt,
            hasApproval,
            liveJitOperational: false
          }
        },
        principal
      );
    }

    return {
      jitGrantId,
      executionId: input.executionId,
      targetProjectId: input.targetProjectId,
      targetResourceScope: input.targetResourceScope,
      executionIdentity: saEmail,
      requestedBy: input.requestedBy,
      capabilityId: input.capabilityId,
      missingPermissions,
      minimumRequiredPermissions: missingPermissions,
      candidateNarrowRole: role,
      durationSeconds,
      expiresAt,
      piamAuthorizationRef: input.piamAuthorizationRef ?? null,
      humanApprovalRef: input.humanApprovalRef ?? null,
      approverIdentity: input.approverIdentity ?? null,
      stagesCompleted,
      pendingLiveStages,
      grantCommandSpec,
      verifyGrantCommandSpec,
      revocationCommandSpec,
      verifyRevocationCommandSpec,
      liveJitOperational: false,
      readinessClassification: hasApproval ? 'REQUIRES_IAM_AUTHORIZATION' : 'REQUIRES_HUMAN_APPROVAL',
      createdAt
    };
  }
}
