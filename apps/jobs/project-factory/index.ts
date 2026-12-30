/**
 * Standalone Production Cloud Run Job Entrypoint — curriculum-project-factory
 *
 * Canonical runtime identity:
 *   project-factory@curious-subject-477114-e4.iam.gserviceaccount.com
 *
 * Responsibilities (STRICTLY governed GCP project provisioning & checkpoint resume):
 *   - Executes the 20-step `CsIimeGovernedProjectProvisioningWorkflow`
 *     (`server/csiime/projectProvisioningWorkflow.ts`) via `CsIimeOperationDispatcher`,
 *     `CsIimeAuthorizationGovernance`, `PostgresCsIimeLedgerRepository`, and
 *     keyless Google Cloud REST adapters (`CsIimeGcpResourceAdapterRegistry`).
 *   - Standalone school-instance provisioning (`tenant_dedicated`) strictly retains
 *     mandatory independent human approval, separation of duties
 *     (`requestedBy !== humanApprover`), and independent PIAM verification.
 *   - Supports checkpoint-based idempotent resume (`resumeCheckpointId`) and reports
 *     explicit `compensationPlan` on partial failure without fabricating completion.
 *
 * Strictly prohibited:
 *   - Domain management / DNS mutations, school payment-provider credential provisioning
 *     (`PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY` explicitly refused), or broad IAM roles.
 */

import {
  SPECIALIST_JOB_CONTRACTS,
  validateSpecialistJobExecutionEnvelope,
  type SpecialistJobExecutionEnvelope
} from '../../../server/csiime/specialistJobContracts';
import {
  CsIimeAuthorizationGovernance
} from '../../../server/csiime/authorizationGovernance';
import {
  CsIimeGcpResourceAdapterRegistry,
  GcpRestTransport
} from '../../../server/csiime/gcpResourceAdapters';
import {
  type CsIimeLedgerStore
} from '../../../server/csiime/ledgerRepository';
import {
  CsIimeOperationDispatcher
} from '../../../server/csiime/operationAdapters';
import {
  CsIimeGovernedProjectProvisioningWorkflow,
  type GovernedProjectProvisioningRequest,
  type GovernedProjectProvisioningResult
} from '../../../server/csiime/projectProvisioningWorkflow';
import {
  verifyOrchestrationPayloadBinding
} from '../../../server/csiime/jobOrchestrationContracts';
import type { PiamVerificationAdapter } from '../../../server/piamVerificationAdapter';
import {
  GoogleRuntimeTokenProvider,
  type RuntimeTokenProvider
} from '../../../server/security/googleRuntimeAuth';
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

const PROJECT_FACTORY_FORBIDDEN_RESOURCE_KINDS = new Set([
  'dns_record',
  'custom_domain',
  'payment_provider',
  'school_payment_runtime'
]);

const FORBIDDEN_BROAD_ROLES = new Set([
  'roles/owner',
  'roles/editor',
  'roles/iam.securityAdmin',
  'roles/resourcemanager.organizationAdmin',
  'roles/billing.admin'
]);

export interface ProjectFactoryJobRequest {
  readonly workload?: string;
  readonly expectedServiceAccount?: string;
  readonly provisioningRequestId?: string;
  readonly correlationId?: string;
  readonly piamDecisionId?: string | null;
  readonly piamEvidenceHash?: string | null;
  readonly payloadBindingDigest?: string | null;
  readonly provisioningRequest: GovernedProjectProvisioningRequest;
  readonly resumeCheckpointId?: string;
}

export interface ProjectFactoryJobResult {
  readonly jobName: 'curriculum-project-factory';
  readonly executionId: string;
  readonly serviceAccount: string;
  readonly workflowExecutionId: string;
  readonly projectId: string;
  readonly region: string;
  readonly status: GovernedProjectProvisioningResult['status'];
  readonly completedStepCount: number;
  readonly totalSteps: number;
  readonly checkpointId: string;
  readonly infrastructureReadinessSummary: Record<string, unknown> | null;
}

export interface ProjectFactoryJobDependencies {
  readonly ledger?: CsIimeLedgerStore;
  readonly piamVerificationAdapter?: PiamVerificationAdapter;
  readonly tokenProvider?: RuntimeTokenProvider;
  readonly workflow?: CsIimeGovernedProjectProvisioningWorkflow;
  readonly principal?: VerifiedTenantPrincipal;
  readonly identityAttestor?: RuntimeIdentityAttestor;
  readonly logger?: JobLogger;
}

export function validateProjectFactoryRequest(
  req: ProjectFactoryJobRequest,
  expectedServiceAccount: string
): void {
  if (!req || typeof req !== 'object' || !req.provisioningRequest || typeof req.provisioningRequest !== 'object') {
    throw new InfraJobRuntimeError(
      'JOB_REQUEST_INVALID',
      'Project Factory request must include a valid provisioningRequest object.',
      2
    );
  }
  if (req.workload && req.workload.trim() !== 'curriculum-project-factory') {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      `Cross-job payload substitution blocked: payload workload '${req.workload}' does not match 'curriculum-project-factory'.`,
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
        expectedWorkload: 'curriculum-project-factory',
        expectedServiceAccount,
        payload: req,
        targetBinding: req.provisioningRequest.projectId
      });
    } catch (err: unknown) {
      throw new InfraJobRuntimeError(
        'JOB_AUTHORIZATION_DENIED',
        err instanceof Error ? err.message : 'Orchestration payload binding verification failed.',
        3
      );
    }
  }
  const p = req.provisioningRequest;
  if (!p.idempotencyKey?.trim()) {
    throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', 'provisioningRequest.idempotencyKey is required.', 2);
  }
  if (!p.projectId?.trim()) {
    throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', 'provisioningRequest.projectId is required.', 2);
  }
  if (!p.organizationOrFolder?.trim() || !p.billingAccountId?.trim()) {
    throw new InfraJobRuntimeError(
      'JOB_REQUEST_INVALID',
      'provisioningRequest.organizationOrFolder and billingAccountId are required.',
      2
    );
  }

  // Standalone school-instance provisioning (`tenant_dedicated`) and new GCP project
  // creation ALWAYS retain mandatory independent human approval + SoD + PIAM approval ID.
  if (p.ownershipScope === 'tenant_dedicated' && (!p.tenantId?.trim() || !p.schoolId?.trim())) {
    throw new InfraJobRuntimeError(
      'JOB_REQUEST_INVALID',
      'Standalone school project provisioning (ownershipScope=tenant_dedicated) requires both tenantId and schoolId.',
      2
    );
  }

  if (!p.requestedBy?.trim() || !p.humanApprover?.trim()) {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      'provisioningRequest.requestedBy and distinct humanApprover are required.',
      3
    );
  }
  if (p.requestedBy.trim().toLowerCase() === p.humanApprover.trim().toLowerCase()) {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      'Separation of duties violation: requestedBy and humanApprover must be distinct identities.',
      3
    );
  }
  if (!p.piamApprovalId?.trim()) {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      'provisioningRequest.piamApprovalId is required for governed project provisioning.',
      3
    );
  }
  if (
    p.executionIdentity?.trim() &&
    p.executionIdentity.trim().toLowerCase() !== expectedServiceAccount.trim().toLowerCase()
  ) {
    throw new InfraJobRuntimeError(
      'JOB_IDENTITY_MISMATCH',
      `provisioningRequest.executionIdentity '${p.executionIdentity}' does not match canonical Project Factory SA '${expectedServiceAccount}'.`,
      2
    );
  }

  // Reject broad forbidden IAM roles in bootstrap bindings
  for (const binding of p.iamBindings ?? []) {
    if (FORBIDDEN_BROAD_ROLES.has((binding.role || '').trim())) {
      throw new InfraJobRuntimeError(
        'JOB_AUTHORIZATION_DENIED',
        `Forbidden broad IAM role '${binding.role}' cannot be provisioned by curriculum-project-factory.`,
        3
      );
    }
  }

  // Reject cross-domain bootstrap resources (DNS / payments)
  for (const res of p.bootstrapResources ?? []) {
    if (PROJECT_FACTORY_FORBIDDEN_RESOURCE_KINDS.has(String((res as { kind?: string }).kind || ''))) {
      throw new InfraJobRuntimeError(
        'JOB_AUTHORIZATION_DENIED',
        `Resource kind '${String((res as { kind?: string }).kind)}' is prohibited inside curriculum-project-factory.`,
        3
      );
    }
  }
}

export async function executeProjectFactoryJob(
  req: ProjectFactoryJobRequest,
  env: NodeJS.ProcessEnv = process.env,
  deps: ProjectFactoryJobDependencies = {}
): Promise<ProjectFactoryJobResult> {
  const config = validateInfraJobBaseConfig('project-factory', env);
  const logger = deps.logger ?? createStructuredJobLogger(config.jobName, config.executionId);

  // Cryptographically attest Cloud Run runtime identity in production
  await attestCloudRunRuntimeIdentity('project-factory', env, {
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

  validateProjectFactoryRequest(req, config.serviceAccount);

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
    let workflow = deps.workflow;
    if (!workflow) {
      const piamVerificationAdapter = resolveJobPiamAdapter(
        config.jobName,
        env,
        deps.piamVerificationAdapter
      );
      const tokenProvider = deps.tokenProvider ?? new GoogleRuntimeTokenProvider();
      const transport = new GcpRestTransport({
        tokenProvider: () => tokenProvider.getAccessToken()
      });
      const adapters = new CsIimeGcpResourceAdapterRegistry(transport);
      const governance = new CsIimeAuthorizationGovernance(ledger, {
        piamAdapter: piamVerificationAdapter
      });
      const dispatcher = new CsIimeOperationDispatcher(ledger, governance, adapters);
      workflow = new CsIimeGovernedProjectProvisioningWorkflow(dispatcher);
    }

    const existingCheckpoint = req.resumeCheckpointId?.trim()
      ? await ledger.getExecutionCheckpoint(req.resumeCheckpointId.trim(), principal)
      : null;

    if (req.resumeCheckpointId?.trim() && !existingCheckpoint) {
      throw new InfraJobRuntimeError(
        'JOB_REQUEST_INVALID',
        `Requested resumeCheckpointId '${req.resumeCheckpointId}' was not found in the durable execution ledger.`,
        2
      );
    }

    logger.info('project_factory.workflow_start', {
      projectId: req.provisioningRequest.projectId,
      region: req.provisioningRequest.region,
      ownershipScope: req.provisioningRequest.ownershipScope,
      resumingCheckpointId: existingCheckpoint?.checkpointId ?? null
    });

    const result = await workflow.execute(
      {
        ...req.provisioningRequest,
        executionIdentity: config.serviceAccount
      },
      principal,
      existingCheckpoint ? { existingCheckpoint } : undefined
    );

    if (result.status !== 'COMPLETED') {
      throw new InfraJobRuntimeError(
        'JOB_EXECUTION_FAILED',
        `Project provisioning workflow '${result.workflowExecutionId}' ended in state '${result.status}' (${result.completedStepCount}/${result.totalSteps} steps).`,
        1,
        {
          workflowExecutionId: result.workflowExecutionId,
          checkpointId: result.checkpoint.checkpointId,
          status: result.status,
          compensationPlan: result.compensationPlan
        }
      );
    }

    return {
      jobName: 'curriculum-project-factory',
      executionId: config.executionId,
      serviceAccount: config.serviceAccount,
      workflowExecutionId: result.workflowExecutionId,
      projectId: result.projectId,
      region: result.region,
      status: result.status,
      completedStepCount: result.completedStepCount,
      totalSteps: result.totalSteps,
      checkpointId: result.checkpoint.checkpointId,
      infrastructureReadinessSummary: result.infrastructureReadinessSummary
    };
  } finally {
    if (closePostgres) {
      await closePostgres();
    }
  }
}

export async function runProjectFactoryJobFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  deps: ProjectFactoryJobDependencies = {}
): Promise<ProjectFactoryJobResult> {
  const req = parseJsonEnv<ProjectFactoryJobRequest & Record<string, unknown>>(
    env,
    'PROJECT_FACTORY_REQUEST_JSON',
    SPECIALIST_JOB_CONTRACTS['project-factory'].jobName
  );
  return executeProjectFactoryJob(req, env, deps);
}

/** Exported contract validator for tests & governance checks. */
export function runProjectFactoryJobContract(envelope: SpecialistJobExecutionEnvelope) {
  return validateSpecialistJobExecutionEnvelope(envelope).contract;
}

function isCliEntrypoint(): boolean {
  const entry = process.argv[1] || '';
  return (
    entry.endsWith('curriculum-project-factory.cjs') ||
    entry.endsWith('apps/jobs/project-factory/index.ts') ||
    entry.endsWith('apps/jobs/project-factory/index.js')
  );
}

if (isCliEntrypoint()) {
  void runInfraJobCli('curriculum-project-factory', async (logger) => {
    return runProjectFactoryJobFromEnv(process.env, { logger });
  });
}
