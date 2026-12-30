/**
 * Standalone Production Cloud Run Job Entrypoint — curriculum-infrastructure-deployer
 *
 * Canonical runtime identity:
 *   infrastructure-deployer@curious-subject-477114-e4.iam.gserviceaccount.com
 *
 * Responsibilities (STRICTLY shared-platform infrastructure deployment only):
 *   - Executes approved shared-platform infrastructure deployment operations via
 *     `GcpInfrastructureExecutionService` (`server/csiime/gcpInfrastructureExecutionService.ts`),
 *     backed by durable `PostgresCsIimeLedgerRepository`, `CsIimePiamGovernanceAdapter`,
 *     and `GoogleCloudBuildSubmissionAdapter`.
 *
 * Authoritative Authorization Governance:
 *   1. Scope-First Evaluation: Establishes authoritative ownership scope BEFORE
 *      evaluating approval policy. Rejects ANY standalone school-instance scope
 *      (`standaloneSchoolProvisioning: true`, `cloudRunIsolation: 'dedicated'`,
 *      `databaseIsolation: 'dedicated_cloudsql' | 'shared_cloudsql'`,
 *      `ownershipScope: 'tenant_dedicated'`, or `school-*`/`tenant-*` resources
 *      spoofing `shared_platform`).
 *   2. Shared-Platform Infrastructure (Non-Destructive): Eligible shared-platform
 *      operations (`cloudRunIsolation: 'shared'` + `databaseIsolation: 'central_supabase'`)
 *      MAY execute automatically through governed Cloud Build pipelines and
 *      independently verified automated PIAM authorization — WITHOUT requiring
 *      a routine blanket human approval record.
 *   3. Destructive & Privileged IAM Operations: ALWAYS require explicit human
 *      approval (`humanApprovalRecorded: true`), distinct `approverIdentity` (SoD),
 *      valid `piamApprovalId`, and declared `recoveryStrategy`.
 *   4. Rejects direct Cloud Build bypass (`bypassCloudBuild: true`), legacy bypass
 *      flags (`standaloneApprovalException`, `humanApprovalBypassRequested`),
 *      payment-provider signing keys, and domain/project-creation capabilities.
 */

import {
  SPECIALIST_JOB_CONTRACTS,
  validateSpecialistJobExecutionEnvelope,
  type SpecialistJobExecutionEnvelope
} from '../../../server/csiime/specialistJobContracts';
import {
  GoogleCloudBuildSubmissionAdapter
} from '../../../server/csiime/cloudBuildSubmissionAdapter';
import {
  defaultGcpCapabilityRegistry
} from '../../../server/csiime/gcpCapabilityRegistry';
import {
  createDefaultGcpDomainAdapterRegistry,
  type GcpDomainAdapterRegistry
} from '../../../server/csiime/gcpDomainAdapters';
import {
  GcpInfrastructureExecutionService,
  type GcpInfrastructureOperationRecord,
  type GcpInfrastructureOperationRequest
} from '../../../server/csiime/gcpInfrastructureExecutionService';
import {
  type CsIimeLedgerStore
} from '../../../server/csiime/ledgerRepository';
import {
  CsIimePiamGovernanceAdapter
} from '../../../server/csiime/piamGovernanceBridge';
import {
  verifyAuthoritativeResourceOwnership,
  type AuthoritativeOwnershipVerificationResult,
  type AuthoritativeResourceMetadata
} from '../../../server/csiime/resourceOwnershipVerifier';
import {
  verifyOrchestrationPayloadBinding
} from '../../../server/csiime/jobOrchestrationContracts';
import type { PiamVerificationAdapter } from '../../../server/piamVerificationAdapter';
import type { VerifiedTenantPrincipal } from '../../../server/db/tenantContext';
import {
  attestCloudRunRuntimeIdentity,
  createDurableJobPostgresContext,
  createStructuredJobLogger,
  InfraJobRuntimeError,
  parseJsonEnv,
  resolveJobPiamAdapter,
  runInfraJobCli,
  validateInfraJobBaseConfig,
  type JobLogger,
  type RuntimeIdentityAttestor
} from '../shared/jobRuntime';

const FORBIDDEN_CAPABILITY_PREFIXES = [
  'gcp.project.create',
  'gcp.dns.',
  'domain.',
  'payment.'
] as const;

const STANDALONE_CLOUD_RUN_ISOLATIONS = new Set(['dedicated', 'standalone_school_instance']);
const STANDALONE_DB_ISOLATIONS = new Set([
  'dedicated_cloudsql',
  'shared_cloudsql',
  'dedicated_school_cloud_sql'
]);

export interface InfrastructureDeployerJobRequest {
  readonly workload?: string;
  readonly expectedServiceAccount?: string;
  readonly provisioningRequestId?: string;
  readonly correlationId?: string;
  readonly ownershipScope?: 'shared_platform' | 'tenant_dedicated';
  readonly gcpResourceMetadata?: AuthoritativeResourceMetadata | null;
  readonly requireAuthoritativeOwnershipVerification?: boolean;
  readonly piamDecisionId?: string | null;
  readonly piamEvidenceHash?: string | null;
  readonly payloadBindingDigest?: string | null;
  readonly operationRequest: GcpInfrastructureOperationRequest;
  readonly humanApprovalRecorded?: boolean;
  /** Must NEVER be set true on this shared-platform workload. */
  readonly standaloneApprovalException?: boolean;
  /** Must NEVER be set true on this shared-platform workload. */
  readonly humanApprovalBypassRequested?: boolean;
}

export interface InfrastructureDeployerJobResult {
  readonly jobName: 'curriculum-infrastructure-deployer';
  readonly executionId: string;
  readonly serviceAccount: string;
  readonly operationId: string;
  readonly capabilityId: string;
  readonly authoritativeScope: 'read_only' | 'shared_platform' | 'standalone_school' | 'unspecified_fail_closed';
  readonly authorizationMode: 'read_only' | 'automated_piam' | 'human_approval_piam';
  readonly executionStatus: GcpInfrastructureOperationRecord['executionStatus'];
  readonly verificationStatus: GcpInfrastructureOperationRecord['verificationStatus'];
  readonly cloudBuildBuildId: string | null;
  readonly planIntegrityHash: string;
}

export interface InfrastructureDeployerJobDependencies {
  readonly ledger?: CsIimeLedgerStore;
  readonly piamVerificationAdapter?: PiamVerificationAdapter;
  readonly domainAdapters?: GcpDomainAdapterRegistry;
  readonly cloudBuildAdapter?: GoogleCloudBuildSubmissionAdapter;
  readonly executionService?: GcpInfrastructureExecutionService;
  readonly principal?: VerifiedTenantPrincipal;
  readonly identityAttestor?: RuntimeIdentityAttestor;
  readonly logger?: JobLogger;
}

function isStandaloneResourceIdentifier(targetResource: string): boolean {
  const lower = (targetResource || '').trim().toLowerCase();
  return (
    /(?:^|[/:_-])(school|standalone|tenant)[-_][a-z0-9]/i.test(lower) ||
    lower.startsWith('school-') ||
    lower.startsWith('tenant-')
  );
}

export function validateInfrastructureDeployerRequest(
  req: InfrastructureDeployerJobRequest,
  expectedServiceAccount: string,
  verifiedOwnership?: AuthoritativeOwnershipVerificationResult | null
): {
  readonly authoritativeScope: 'read_only' | 'shared_platform' | 'standalone_school' | 'unspecified_fail_closed';
  readonly requiresHumanApproval: boolean;
  readonly authorizationMode: 'read_only' | 'automated_piam' | 'human_approval_piam';
} {
  if (!req || typeof req !== 'object' || !req.operationRequest || typeof req.operationRequest !== 'object') {
    throw new InfraJobRuntimeError(
      'JOB_REQUEST_INVALID',
      'Infrastructure Deployer request must include a valid operationRequest object.',
      2
    );
  }

  // Prevent cross-job payload substitution
  if (req.workload && req.workload.trim() !== 'curriculum-infrastructure-deployer') {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      `Cross-job payload substitution blocked: payload workload '${req.workload}' does not match 'curriculum-infrastructure-deployer'.`,
      3
    );
  }
  if (
    req.expectedServiceAccount &&
    req.expectedServiceAccount.trim().toLowerCase() !== expectedServiceAccount.trim().toLowerCase()
  ) {
    throw new InfraJobRuntimeError(
      'JOB_IDENTITY_MISMATCH',
      `Payload expectedServiceAccount '${req.expectedServiceAccount}' does not match runtime service account '${expectedServiceAccount}'.`,
      2
    );
  }
  if (req.payloadBindingDigest) {
    try {
      verifyOrchestrationPayloadBinding({
        expectedWorkload: 'curriculum-infrastructure-deployer',
        expectedServiceAccount,
        payload: req,
        targetBinding: `${req.operationRequest.targetProjectId}/${req.operationRequest.targetResource}`
      });
    } catch (err: unknown) {
      throw new InfraJobRuntimeError(
        'JOB_AUTHORIZATION_DENIED',
        err instanceof Error ? err.message : 'Orchestration payload binding verification failed.',
        3
      );
    }
  }

  // Explicitly block legacy/untrusted bypass flags
  if (req.standaloneApprovalException === true || req.humanApprovalBypassRequested === true) {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      'Explicit bypass flags (standaloneApprovalException / humanApprovalBypassRequested) are prohibited on curriculum-infrastructure-deployer.',
      3
    );
  }

  const op = req.operationRequest;
  const capabilityId = (op.capabilityId || '').trim();
  if (!capabilityId) {
    throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', 'operationRequest.capabilityId is required.', 2);
  }
  if (FORBIDDEN_CAPABILITY_PREFIXES.some((prefix) => capabilityId.toLowerCase().startsWith(prefix))) {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      `Capability '${capabilityId}' is outside the shared-platform scope of curriculum-infrastructure-deployer.`,
      3
    );
  }

  if (op.bypassCloudBuild === true) {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      'bypassCloudBuild=true is forbidden; all infrastructure mutations must execute through governed Cloud Build.',
      3
    );
  }

  // 1. Authoritative Ownership Scope check FIRST — reject ANY standalone school scope on shared-platform job.
  //    When authoritative control-plane / GCP ownership verification is present, it ALWAYS supersedes
  //    string/name heuristics (so verified shared-platform resources with "school" in their name are NOT
  //    misclassified, while verified standalone resources with shared-looking names ARE rejected).
  const cloudRunIso = String(op.cloudRunIsolation ?? '').trim().toLowerCase();
  const dbIso = String(op.databaseIsolation ?? '').trim().toLowerCase();
  const declaredScope = (req.ownershipScope ?? op.ownershipScope ?? '').trim().toLowerCase();

  if (verifiedOwnership) {
    if (
      verifiedOwnership.scopeSpoofDetected ||
      verifiedOwnership.authoritativeScope === 'standalone_school'
    ) {
      throw new InfraJobRuntimeError(
        'JOB_AUTHORIZATION_DENIED',
        `Authoritative ownership verification rejected standalone/spoofed scope for '${op.targetResource}': ${verifiedOwnership.reasons.join(' | ') || 'Standalone school infrastructure must execute via curriculum-project-factory with mandatory human approval.'}`,
        3
      );
    }
    if (!verifiedOwnership.verified || verifiedOwnership.authoritativeScope !== 'shared_platform') {
      throw new InfraJobRuntimeError(
        'JOB_AUTHORIZATION_DENIED',
        `Authoritative ownership verification failed closed (${verifiedOwnership.failClosedCode}): ${verifiedOwnership.reasons.join(' | ') || 'Ownership could not be verified as shared_platform.'}`,
        3
      );
    }
  } else {
    const resourceLooksStandalone = isStandaloneResourceIdentifier(op.targetResource);
    if (
      op.standaloneSchoolProvisioning === true ||
      declaredScope === 'tenant_dedicated' ||
      STANDALONE_CLOUD_RUN_ISOLATIONS.has(cloudRunIso) ||
      STANDALONE_DB_ISOLATIONS.has(dbIso) ||
      resourceLooksStandalone
    ) {
      throw new InfraJobRuntimeError(
        'JOB_AUTHORIZATION_DENIED',
        `Standalone school-instance provisioning scope (resource='${op.targetResource}', cloudRunIsolation='${cloudRunIso || 'unset'}', databaseIsolation='${dbIso || 'unset'}') is prohibited on shared-platform curriculum-infrastructure-deployer; route standalone school provisioning through curriculum-project-factory with mandatory human approval.`,
        3
      );
    }
  }

  if (!op.idempotencyKey?.trim()) {
    throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', 'operationRequest.idempotencyKey is required.', 2);
  }
  if (!op.executionIdentity?.trim()) {
    throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', 'operationRequest.executionIdentity is required.', 2);
  }

  // Enforce execution identity belongs to this workload or its authorized Cloud Build deployer SA
  const execIdLower = op.executionIdentity.trim().toLowerCase();
  const expectedLower = expectedServiceAccount.trim().toLowerCase();
  if (
    execIdLower !== expectedLower &&
    !execIdLower.startsWith('infra-deployer-deployer@') &&
    !execIdLower.startsWith('curriculum-infra-provisioner@') &&
    !execIdLower.startsWith('curriculum-ci-deployer@')
  ) {
    throw new InfraJobRuntimeError(
      'JOB_IDENTITY_MISMATCH',
      `operationRequest.executionIdentity '${op.executionIdentity}' is not permitted for curriculum-infrastructure-deployer (expected '${expectedServiceAccount}' or authorized Cloud Build deployer SA).`,
      2
    );
  }

  // 2. Scope-first approval policy evaluation via authoritative Capability Registry
  const isValidatedSharedPlatform =
    verifiedOwnership?.verified === true
      ? verifiedOwnership.authoritativeScope === 'shared_platform'
      : cloudRunIso === 'shared' &&
        dbIso === 'central_supabase' &&
        (declaredScope === '' || declaredScope === 'shared_platform');

  const declaredRecoveryStrategy = (op.recoveryStrategy ?? op.plan?.recoveryStrategy ?? '').trim();

  const policyDecision = defaultGcpCapabilityRegistry.evaluateApprovalPolicy(
    capabilityId,
    op.operation,
    {
      architectureClassification: isValidatedSharedPlatform ? 'shared_platform' : undefined,
      cloudRunIsolation: isValidatedSharedPlatform ? 'shared' : undefined,
      databaseIsolation: isValidatedSharedPlatform ? 'central_supabase' : undefined,
      ownershipScope: isValidatedSharedPlatform ? 'shared_platform' : undefined,
      targetResource: op.targetResource,
      destructive: Boolean(op.destructive),
      privilegedIamModification: Boolean(op.privilegedIamModification),
      recoveryStrategy: declaredRecoveryStrategy || null,
      verifiedOwnership: verifiedOwnership ?? null
    }
  );

  if (policyDecision.scopeSpoofDetected) {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      `Ownership scope spoofing detected: ${policyDecision.reason}`,
      3
    );
  }

  if (policyDecision.deniedOrFailClosed && policyDecision.requiresRecoveryStrategy && !declaredRecoveryStrategy) {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      policyDecision.reason,
      3
    );
  }

  // 3. Enforce human approval ONLY when policy requires it (standalone, unverified scope, or explicit override)
  if (policyDecision.requiresHumanApproval) {
    if (req.humanApprovalRecorded !== true) {
      throw new InfraJobRuntimeError(
        'JOB_AUTHORIZATION_DENIED',
        `${policyDecision.reason} Explicit humanApprovalRecorded=true is required.`,
        3
      );
    }
    const requester = (op.principal?.userId || '').trim();
    const approver = (op.approverIdentity || '').trim();
    if (!requester || !approver || requester.toLowerCase() === approver.toLowerCase()) {
      throw new InfraJobRuntimeError(
        'JOB_AUTHORIZATION_DENIED',
        'Separation of duties violation: requester and human approver must be distinct authenticated identities.',
        3
      );
    }
    if (!op.piamApprovalId?.trim()) {
      throw new InfraJobRuntimeError(
        'JOB_AUTHORIZATION_DENIED',
        'Valid piamApprovalId is required for operations requiring independent human approval.',
        3
      );
    }
  }

  return {
    authoritativeScope: policyDecision.authoritativeScope,
    requiresHumanApproval: policyDecision.requiresHumanApproval,
    authorizationMode: policyDecision.authorizationMode
  };
}

export async function executeInfrastructureDeployerJob(
  req: InfrastructureDeployerJobRequest,
  env: NodeJS.ProcessEnv = process.env,
  deps: InfrastructureDeployerJobDependencies = {}
): Promise<InfrastructureDeployerJobResult> {
  const config = validateInfraJobBaseConfig('infrastructure-deployer', env);
  const logger = deps.logger ?? createStructuredJobLogger(config.jobName, config.executionId);

  // Cryptographically attest Cloud Run runtime identity in production
  await attestCloudRunRuntimeIdentity('infrastructure-deployer', env, {
    identityAttestor: deps.identityAttestor
  });

  if (env.SPECIALIST_JOB_ENVELOPE_JSON?.trim()) {
    const envelope = parseJsonEnv<SpecialistJobExecutionEnvelope & Record<string, unknown>>(
      env,
      'SPECIALIST_JOB_ENVELOPE_JSON',
      config.jobName
    );
    validateSpecialistJobExecutionEnvelope(envelope);
  }

  let closePostgres: (() => Promise<void>) | null = null;
  let ledger: CsIimeLedgerStore;
  let principal: VerifiedTenantPrincipal | undefined = deps.principal;

  if (deps.ledger) {
    ledger = deps.ledger;
  } else {
    const pgCtx = createDurableJobPostgresContext(config.jobName, env, config.serviceAccount);
    closePostgres = pgCtx.close;
    ledger = pgCtx.ledger;
    principal = principal ?? pgCtx.principal;
  }

  try {
    // Resolve authoritative ownership against control-plane ledger and/or verified GCP metadata
    const gcpMetadata = req.gcpResourceMetadata ?? req.operationRequest?.gcpResourceMetadata ?? null;
    const requireAuthOwnership = Boolean(
      req.requireAuthoritativeOwnershipVerification ||
        req.operationRequest?.requireAuthoritativeOwnershipVerification
    );

    const hasLedgerRecordsForProject =
      Boolean(req.operationRequest?.targetProjectId) &&
      ((await ledger.listDiscoveredResources({ projectId: req.operationRequest.targetProjectId }, principal)).length > 0 ||
        (await ledger.listWorkloadPlacements({ projectId: req.operationRequest.targetProjectId }, principal)).length > 0 ||
        (await ledger.listProjectAuthorizations({ projectId: req.operationRequest.targetProjectId, activeOnly: true }, principal)).length > 0);

    const verifiedOwnership =
      gcpMetadata || requireAuthOwnership || hasLedgerRecordsForProject
        ? await verifyAuthoritativeResourceOwnership(
            {
              targetProjectId: req.operationRequest.targetProjectId,
              targetProjectNumber: req.operationRequest.targetProjectNumber ?? null,
              targetResource: req.operationRequest.targetResource,
              declaredOwnershipScope: req.ownershipScope ?? req.operationRequest.ownershipScope ?? null,
              declaredCloudRunIsolation: req.operationRequest.cloudRunIsolation ?? null,
              declaredDatabaseIsolation: req.operationRequest.databaseIsolation ?? null,
              declaredTenantId: req.operationRequest.tenantId ?? null,
              declaredSchoolId: req.operationRequest.schoolId ?? null,
              expectedWorkloadOwnership: 'shared_platform',
              gcpMetadata,
              requireAuthoritativeEvidence: requireAuthOwnership
            },
            ledger,
            principal
          )
        : null;

    const policyDecision = validateInfrastructureDeployerRequest(
      req,
      config.serviceAccount,
      verifiedOwnership
    );

    let executionService = deps.executionService;
    if (!executionService) {
      const piamVerificationAdapter = resolveJobPiamAdapter(
        config.jobName,
        env,
        deps.piamVerificationAdapter
      );
      const piamGovernance = new CsIimePiamGovernanceAdapter({
        piamAdapter: piamVerificationAdapter
      });
      const cloudBuildAdapter =
        deps.cloudBuildAdapter ??
        new GoogleCloudBuildSubmissionAdapter({
          ledger
        });
      const domainAdapters =
        deps.domainAdapters ??
        createDefaultGcpDomainAdapterRegistry({
          cloudBuildSubmissionAdapter: cloudBuildAdapter
        });

      executionService = new GcpInfrastructureExecutionService({
        ledger,
        piamAdapter: piamGovernance,
        domainAdapters,
        cloudBuildAdapter
      });
    }

    logger.info('infrastructure_deployer.submit_start', {
      capabilityId: req.operationRequest.capabilityId,
      operation: req.operationRequest.operation,
      targetProjectId: req.operationRequest.targetProjectId,
      targetResource: req.operationRequest.targetResource,
      authoritativeScope: policyDecision.authoritativeScope,
      authorizationMode: policyDecision.authorizationMode,
      ownershipVerified: verifiedOwnership?.verified ?? false
    });

    const record = await executionService.submitOperation(
      {
        ...req.operationRequest,
        gcpResourceMetadata: gcpMetadata,
        requireAuthoritativeOwnershipVerification: requireAuthOwnership,
        ownershipScope:
          policyDecision.authoritativeScope === 'shared_platform'
            ? 'shared_platform'
            : req.operationRequest.ownershipScope
      },
      principal
    );

    if (
      record.executionStatus === 'REJECTED' ||
      record.executionStatus === 'BLOCKED' ||
      record.executionStatus === 'EXPIRED' ||
      record.executionStatus === 'FAILED'
    ) {
      throw new InfraJobRuntimeError(
        'JOB_AUTHORIZATION_DENIED',
        `Infrastructure deployment '${record.executionId}' terminated in state '${record.executionStatus}': ${record.failureAssessment?.recoveryRecommendations?.join('; ') || record.piamDecision?.reasons?.join('; ') || 'blocked by governance'}.`,
        3,
        {
          operationId: record.executionId,
          executionStatus: record.executionStatus
        }
      );
    }

    return {
      jobName: 'curriculum-infrastructure-deployer',
      executionId: config.executionId,
      serviceAccount: config.serviceAccount,
      operationId: record.executionId,
      capabilityId: record.capabilityId,
      authoritativeScope: policyDecision.authoritativeScope,
      authorizationMode: policyDecision.authorizationMode,
      executionStatus: record.executionStatus,
      verificationStatus: record.verificationStatus,
      cloudBuildBuildId: record.cloudBuildBuildId,
      planIntegrityHash: record.planIntegrityHash
    };
  } finally {
    if (closePostgres) {
      await closePostgres();
    }
  }
}

export async function runInfrastructureDeployerJobFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  deps: InfrastructureDeployerJobDependencies = {}
): Promise<InfrastructureDeployerJobResult> {
  const req = parseJsonEnv<InfrastructureDeployerJobRequest & Record<string, unknown>>(
    env,
    'INFRASTRUCTURE_DEPLOYER_REQUEST_JSON',
    SPECIALIST_JOB_CONTRACTS['infrastructure-deployer'].jobName
  );
  return executeInfrastructureDeployerJob(req, env, deps);
}

/** Exported contract validator for tests & governance checks. */
export function runInfrastructureDeployerJobContract(envelope: SpecialistJobExecutionEnvelope) {
  return validateSpecialistJobExecutionEnvelope(envelope).contract;
}

function isCliEntrypoint(): boolean {
  const entry = process.argv[1] || '';
  return (
    entry.endsWith('curriculum-infrastructure-deployer.cjs') ||
    entry.endsWith('apps/jobs/infrastructure-deployer/index.ts') ||
    entry.endsWith('apps/jobs/infrastructure-deployer/index.js')
  );
}

if (isCliEntrypoint()) {
  void runInfraJobCli('curriculum-infrastructure-deployer', async (logger) => {
    return runInfrastructureDeployerJobFromEnv(process.env, { logger });
  });
}
