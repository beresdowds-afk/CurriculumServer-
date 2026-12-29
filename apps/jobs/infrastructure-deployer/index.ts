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
 * Critical Governance Invariants:
 *   1. NEVER applies the standalone school-instance human-approval exception to this
 *      shared-platform workload. Every mutating operation MUST present explicit human
 *      approval (`humanApprovalRecorded: true`), a distinct `approverIdentity` (SoD),
 *      and a valid `piamApprovalId`.
 *   2. Rejects standalone school-instance scopes (`standaloneSchoolProvisioning: true`,
 *      `cloudRunIsolation: 'standalone_school_instance'`,
 *      `databaseIsolation: 'dedicated_school_cloud_sql'`).
 *   3. Rejects direct Cloud Build bypass (`bypassCloudBuild: true`).
 *   4. Rejects payment-provider signing keys and unrelated domain/project-creation scopes.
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
  createDefaultGcpDomainAdapterRegistry,
  type GcpDomainAdapterRegistry
} from '../../../server/csiime/gcpDomainAdapters';
import {
  GcpInfrastructureExecutionService,
  type GcpInfrastructureOperationRecord,
  type GcpInfrastructureOperationRequest
} from '../../../server/csiime/gcpInfrastructureExecutionService';
import {
  PostgresCsIimeLedgerRepository,
  type CsIimeLedgerStore
} from '../../../server/csiime/ledgerRepository';
import {
  CsIimePiamGovernanceAdapter
} from '../../../server/csiime/piamGovernanceBridge';
import {
  createProductionPiamVerificationAdapter,
  type PiamVerificationAdapter
} from '../../../server/piamVerificationAdapter';
import type { VerifiedTenantPrincipal } from '../../../server/db/tenantContext';
import {
  createDurableJobPostgresContext,
  createStructuredJobLogger,
  InfraJobRuntimeError,
  parseJsonEnv,
  runInfraJobCli,
  validateInfraJobBaseConfig,
  type JobLogger
} from '../shared/jobRuntime';

const FORBIDDEN_CAPABILITY_PREFIXES = [
  'gcp.project.create',
  'gcp.dns.',
  'domain.',
  'payment.'
] as const;

export interface InfrastructureDeployerJobRequest {
  readonly operationRequest: GcpInfrastructureOperationRequest;
  readonly humanApprovalRecorded: boolean;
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
  readonly executionStatus: GcpInfrastructureOperationRecord['executionStatus'];
  readonly verificationStatus: GcpInfrastructureOperationRecord['verificationStatus'];
  readonly cloudBuildBuildId: string | null;
  readonly planIntegrityHash: string;
}

export interface InfrastructureDeployerJobDependencies {
  readonly ledger?: CsIimeLedgerStore;
  readonly verifiedPrincipal?: VerifiedTenantPrincipal;
  readonly piamVerifier?: PiamVerificationAdapter;
  readonly piamAdapter?: CsIimePiamGovernanceAdapter;
  readonly cloudBuildAdapter?: GoogleCloudBuildSubmissionAdapter;
  readonly domainAdapters?: GcpDomainAdapterRegistry;
  readonly executionService?: GcpInfrastructureExecutionService;
  readonly logger?: JobLogger;
}

/**
 * Contract validator retained for compatibility with CS-IIME orchestration governance tests.
 */
export function runInfrastructureDeployerJobContract(envelope: SpecialistJobExecutionEnvelope) {
  if (envelope.jobKind !== 'infrastructure-deployer') {
    throw new Error(`Infrastructure Deployer entrypoint rejected mismatched jobKind '${envelope.jobKind}'.`);
  }
  const validated = validateSpecialistJobExecutionEnvelope(envelope);
  return {
    status: envelope.liveMutationEnabled ? 'ready_for_approved_execution' : 'validated_dry_run',
    jobKind: 'infrastructure-deployer' as const,
    executionId: envelope.executionId,
    engineModule: validated.contract.engineModule,
    serviceAccount: validated.contract.serviceAccount
  };
}

function assertSharedPlatformHumanApprovalInvariants(
  payload: InfrastructureDeployerJobRequest
): void {
  const req = payload.operationRequest;
  if (!req || typeof req !== 'object') {
    throw new InfraJobRuntimeError(
      'JOB_CONFIG_INVALID',
      'INFRASTRUCTURE_DEPLOYER_REQUEST_JSON.operationRequest is required.'
    );
  }

  if (payload.standaloneApprovalException === true || payload.humanApprovalBypassRequested === true) {
    throw new InfraJobRuntimeError(
      'JOB_HUMAN_APPROVAL_REQUIRED',
      'Shared-platform curriculum-infrastructure-deployer strictly prohibits the standalone school-instance human-approval exception or any human-approval bypass.'
    );
  }

  if (
    req.standaloneSchoolProvisioning === true ||
    req.cloudRunIsolation === 'dedicated' ||
    req.databaseIsolation === 'dedicated_cloudsql' ||
    req.databaseIsolation === 'shared_cloudsql'
  ) {
    throw new InfraJobRuntimeError(
      'JOB_SCOPE_VIOLATION',
      'curriculum-infrastructure-deployer is restricted to shared-platform infrastructure deployments; standalone/dedicated school-instance provisioning scopes are rejected.'
    );
  }

  if (req.bypassCloudBuild === true) {
    throw new InfraJobRuntimeError(
      'JOB_SCOPE_VIOLATION',
      'Direct Cloud Build bypass (bypassCloudBuild=true) is prohibited on curriculum-infrastructure-deployer.'
    );
  }

  const capLower = (req.capabilityId || '').trim().toLowerCase();
  if (FORBIDDEN_CAPABILITY_PREFIXES.some((prefix) => capLower.startsWith(prefix))) {
    throw new InfraJobRuntimeError(
      'JOB_SCOPE_VIOLATION',
      `Capability '${req.capabilityId}' is outside the shared-platform scope of curriculum-infrastructure-deployer.`
    );
  }

  const isReadOnlyInspection =
    req.executeReadOnlyDirectly === true &&
    (req.operation === 'inspect' || req.operation === 'verify' || req.operation === 'audit');

  if (!isReadOnlyInspection) {
    const requester = (req.principal?.userId || '').trim();
    const approver = (req.approverIdentity || '').trim();
    const piamId = (req.piamApprovalId || '').trim();

    if (payload.humanApprovalRecorded !== true || !approver || !piamId) {
      throw new InfraJobRuntimeError(
        'JOB_HUMAN_APPROVAL_REQUIRED',
        'Shared-platform mutating infrastructure deployments require explicit humanApprovalRecorded=true, approverIdentity, and piamApprovalId.'
      );
    }
    if (!requester || requester.toLowerCase() === approver.toLowerCase()) {
      throw new InfraJobRuntimeError(
        'JOB_HUMAN_APPROVAL_REQUIRED',
        'Separation-of-duties violation: requester and human approver must be distinct authenticated identities.'
      );
    }
  }
}

export async function executeInfrastructureDeployerJob(
  env: NodeJS.ProcessEnv,
  deps: InfrastructureDeployerJobDependencies = {},
  signal?: AbortSignal
): Promise<InfrastructureDeployerJobResult> {
  const base = validateInfraJobBaseConfig('infrastructure-deployer', env, [
    'GOOGLE_CLOUD_DNS_MANAGED_ZONE',
    'CLOUDFLARE_API_TOKEN'
  ]);
  const logger = deps.logger ?? createStructuredJobLogger(base.jobName, base.executionId);
  const payload = parseJsonEnv<InfrastructureDeployerJobRequest>(
    env,
    'INFRASTRUCTURE_DEPLOYER_REQUEST_JSON'
  );

  assertSharedPlatformHumanApprovalInvariants(payload);

  if (signal?.aborted) {
    throw new InfraJobRuntimeError(
      'JOB_SIGNAL_ABORTED',
      'Infrastructure deployer job aborted before execution.',
      143
    );
  }

  let closeDb: (() => Promise<void>) | null = null;
  try {
    let ledger = deps.ledger;
    let verifiedPrincipal = deps.verifiedPrincipal;

    if (!ledger) {
      if (base.isProduction) {
        const dbCtx = createDurableJobPostgresContext(env, base.runtimeServiceAccount);
        closeDb = dbCtx.close;
        ledger = new PostgresCsIimeLedgerRepository(dbCtx.pool);
        verifiedPrincipal = verifiedPrincipal ?? dbCtx.principal;
      } else {
        throw new InfraJobRuntimeError(
          'JOB_DURABLE_LEDGER_REQUIRED',
          'DATABASE_URL and CONTROL_PLANE_SECRET (or an injected test ledger) are required for curriculum-infrastructure-deployer.'
        );
      }
    }

    let service = deps.executionService;
    if (!service) {
      let piamAdapter = deps.piamAdapter;
      if (!piamAdapter) {
        let piamVerifier = deps.piamVerifier;
        if (!piamVerifier) {
          const piamUrl = env.PIAM_VERIFICATION_URL?.trim();
          const piamAudience = env.PIAM_VERIFICATION_AUDIENCE?.trim();
          if (!piamUrl || !piamAudience) {
            throw new InfraJobRuntimeError(
              'JOB_PIAM_CONFIG_REQUIRED',
              'PIAM_VERIFICATION_URL and PIAM_VERIFICATION_AUDIENCE are required for independent PIAM verification.'
            );
          }
          piamVerifier = createProductionPiamVerificationAdapter({
            endpointUrl: piamUrl,
            audience: piamAudience
          });
        }
        piamAdapter = new CsIimePiamGovernanceAdapter({
          piamAdapter: piamVerifier
        });
      }

      const cloudBuildAdapter =
        deps.cloudBuildAdapter ?? new GoogleCloudBuildSubmissionAdapter({ ledger });
      const domainAdapters =
        deps.domainAdapters ??
        createDefaultGcpDomainAdapterRegistry({ cloudBuildSubmissionAdapter: cloudBuildAdapter });

      service = new GcpInfrastructureExecutionService({
        ledger,
        piamAdapter,
        cloudBuildAdapter,
        domainAdapters,
        allowedProjects: [base.projectId]
      });
    }

    const opReq: GcpInfrastructureOperationRequest = {
      ...payload.operationRequest,
      targetProjectId: payload.operationRequest.targetProjectId || base.projectId,
      targetRegion: payload.operationRequest.targetRegion || base.region,
      executionIdentity:
        payload.operationRequest.executionIdentity || base.runtimeIdentityShortName,
      bypassCloudBuild: false
    };

    logger.info('infrastructure_deployer_submitting', {
      capabilityId: opReq.capabilityId,
      operation: opReq.operation,
      targetProjectId: opReq.targetProjectId,
      targetResource: opReq.targetResource
    });

    const record = await service.submitOperation(opReq, verifiedPrincipal);

    const terminalFailureStates = new Set([
      'REJECTED',
      'EXPIRED',
      'BLOCKED',
      'FAILED',
      'VERIFICATION_FAILED',
      'ROLLBACK_REQUIRED'
    ]);

    if (terminalFailureStates.has(record.executionStatus)) {
      const lastReason =
        record.stateHistory[record.stateHistory.length - 1]?.reason ||
        record.failureAssessment?.failureClassification;
      throw new InfraJobRuntimeError(
        'JOB_EXECUTION_FAILED',
        lastReason ||
          `Infrastructure operation '${record.executionId}' terminated in state '${record.executionStatus}'.`,
        1,
        {
          operationId: record.executionId,
          executionStatus: record.executionStatus,
          verificationStatus: record.verificationStatus
        }
      );
    }

    return {
      jobName: 'curriculum-infrastructure-deployer',
      executionId: base.executionId,
      serviceAccount: base.runtimeServiceAccount,
      operationId: record.executionId,
      capabilityId: record.capabilityId,
      executionStatus: record.executionStatus,
      verificationStatus: record.verificationStatus,
      cloudBuildBuildId: record.cloudBuildBuildId,
      planIntegrityHash: record.planIntegrityHash
    };
  } finally {
    if (closeDb) {
      await closeDb();
    }
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('infrastructure-deployer/index.ts') ||
    process.argv[1].endsWith('curriculum-infrastructure-deployer.cjs'));

if (isDirectExecution) {
  runInfraJobCli('infrastructure-deployer', (env, signal, logger) =>
    executeInfrastructureDeployerJob(env, { logger }, signal)
  ).then((code) => {
    process.exitCode = code;
  });
}

export { SPECIALIST_JOB_CONTRACTS };
