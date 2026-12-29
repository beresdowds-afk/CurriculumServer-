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
  PostgresCsIimeLedgerRepository,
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
  createProductionPiamVerificationAdapter,
  type PiamVerificationAdapter
} from '../../../server/piamVerificationAdapter';
import {
  GoogleRuntimeTokenProvider,
  type RuntimeTokenProvider
} from '../../../server/security/googleRuntimeAuth';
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

const PROJECT_FACTORY_FORBIDDEN_RESOURCE_KINDS = new Set([
  'dns_record',
  'custom_domain',
  'payment_provider',
  'school_payment_runtime'
]);

export interface ProjectFactoryJobRequest {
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
  readonly verifiedPrincipal?: VerifiedTenantPrincipal;
  readonly piamVerifier?: PiamVerificationAdapter;
  readonly gcpTransport?: GcpRestTransport;
  readonly tokenProvider?: RuntimeTokenProvider;
  readonly workflow?: CsIimeGovernedProjectProvisioningWorkflow;
  readonly logger?: JobLogger;
}

/**
 * Contract validator retained for compatibility with CS-IIME orchestration governance tests.
 */
export function runProjectFactoryJobContract(envelope: SpecialistJobExecutionEnvelope) {
  if (envelope.jobKind !== 'project-factory') {
    throw new Error(`Project Factory entrypoint rejected mismatched jobKind '${envelope.jobKind}'.`);
  }
  const validated = validateSpecialistJobExecutionEnvelope(envelope);
  return {
    status: envelope.liveMutationEnabled ? 'ready_for_approved_execution' : 'validated_dry_run',
    jobKind: 'project-factory' as const,
    executionId: envelope.executionId,
    engineModule: validated.contract.engineModule,
    serviceAccount: validated.contract.serviceAccount
  };
}

function assertProjectFactoryRequestScope(payload: ProjectFactoryJobRequest): void {
  const req = payload.provisioningRequest;
  if (!req || typeof req !== 'object') {
    throw new InfraJobRuntimeError(
      'JOB_CONFIG_INVALID',
      'PROJECT_FACTORY_REQUEST_JSON.provisioningRequest is required.'
    );
  }
  if (!req.projectId?.trim() || !req.idempotencyKey?.trim()) {
    throw new InfraJobRuntimeError(
      'JOB_CONFIG_INVALID',
      'PROJECT_FACTORY_REQUEST_JSON.provisioningRequest requires projectId and idempotencyKey.'
    );
  }
  if (!req.requestedBy?.trim() || !req.humanApprover?.trim() || !req.piamApprovalId?.trim()) {
    throw new InfraJobRuntimeError(
      'JOB_HUMAN_APPROVAL_REQUIRED',
      'curriculum-project-factory requires requestedBy, distinct humanApprover, and piamApprovalId.'
    );
  }
  if (req.requestedBy.trim().toLowerCase() === req.humanApprover.trim().toLowerCase()) {
    throw new InfraJobRuntimeError(
      'JOB_HUMAN_APPROVAL_REQUIRED',
      'Separation-of-duties violation: requestedBy and humanApprover must be distinct identities.'
    );
  }

  for (const res of req.bootstrapResources ?? []) {
    const resourceType = String((res as { kind?: unknown }).kind ?? '').toLowerCase();
    if (PROJECT_FACTORY_FORBIDDEN_RESOURCE_KINDS.has(resourceType)) {
      throw new InfraJobRuntimeError(
        'JOB_SCOPE_VIOLATION',
        `Resource kind '${resourceType}' is outside curriculum-project-factory scope.`
      );
    }
  }
}

export async function executeProjectFactoryJob(
  env: NodeJS.ProcessEnv,
  deps: ProjectFactoryJobDependencies = {},
  signal?: AbortSignal
): Promise<ProjectFactoryJobResult> {
  const base = validateInfraJobBaseConfig('project-factory', env, [
    'GOOGLE_CLOUD_DNS_MANAGED_ZONE',
    'CLOUDFLARE_API_TOKEN'
  ]);
  const logger = deps.logger ?? createStructuredJobLogger(base.jobName, base.executionId);
  const payload = parseJsonEnv<ProjectFactoryJobRequest>(env, 'PROJECT_FACTORY_REQUEST_JSON');

  assertProjectFactoryRequestScope(payload);

  if (signal?.aborted) {
    throw new InfraJobRuntimeError(
      'JOB_SIGNAL_ABORTED',
      'Project factory job aborted before execution.',
      143
    );
  }

  let closeDb: (() => Promise<void>) | null = null;
  try {
    let workflow = deps.workflow;
    let verifiedPrincipal = deps.verifiedPrincipal;

    if (!workflow) {
      let ledger = deps.ledger;
      if (!ledger) {
        if (base.isProduction) {
          const dbCtx = createDurableJobPostgresContext(env, base.runtimeServiceAccount);
          closeDb = dbCtx.close;
          ledger = new PostgresCsIimeLedgerRepository(dbCtx.pool);
          verifiedPrincipal = verifiedPrincipal ?? dbCtx.principal;
        } else {
          throw new InfraJobRuntimeError(
            'JOB_DURABLE_LEDGER_REQUIRED',
            'DATABASE_URL and CONTROL_PLANE_SECRET (or an injected test ledger) are required for curriculum-project-factory.'
          );
        }
      }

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

      const authGovernance = new CsIimeAuthorizationGovernance(ledger, {
        piamAdapter: piamVerifier
      });

      const transport =
        deps.gcpTransport ??
        new GcpRestTransport({
          tokenProvider: async () => {
            const tokenProvider = deps.tokenProvider ?? new GoogleRuntimeTokenProvider();
            return tokenProvider.getAccessToken();
          }
        });

      const gcpAdapters = new CsIimeGcpResourceAdapterRegistry(transport);
      const dispatcher = new CsIimeOperationDispatcher(ledger, authGovernance, gcpAdapters);

      workflow = new CsIimeGovernedProjectProvisioningWorkflow(dispatcher);
    }

    const request: GovernedProjectProvisioningRequest = {
      ...payload.provisioningRequest,
      executionIdentity:
        payload.provisioningRequest.executionIdentity || base.runtimeIdentityShortName
    };

    logger.info('project_factory_workflow_starting', {
      targetProjectId: request.projectId,
      region: request.region,
      ownershipScope: request.ownershipScope,
      resumeCheckpointId: payload.resumeCheckpointId ?? null
    });

    const result = payload.resumeCheckpointId
      ? await workflow.resumeProvisioning(payload.resumeCheckpointId, request, verifiedPrincipal)
      : await workflow.execute(request, verifiedPrincipal);

    if (result.status !== 'COMPLETED') {
      throw new InfraJobRuntimeError(
        'JOB_PARTIAL_FAILURE',
        `Project provisioning workflow for '${result.projectId}' ended in status '${result.status}' (${result.completedStepCount}/${result.totalSteps} steps completed).`,
        1,
        {
          workflowExecutionId: result.workflowExecutionId,
          checkpointId: result.checkpoint.checkpointId,
          status: result.status,
          completedStepCount: result.completedStepCount,
          totalSteps: result.totalSteps,
          compensationPlan: result.compensationPlan
        }
      );
    }

    return {
      jobName: 'curriculum-project-factory',
      executionId: base.executionId,
      serviceAccount: base.runtimeServiceAccount,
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
    if (closeDb) {
      await closeDb();
    }
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('project-factory/index.ts') ||
    process.argv[1].endsWith('curriculum-project-factory.cjs'));

if (isDirectExecution) {
  runInfraJobCli('project-factory', (env, signal, logger) =>
    executeProjectFactoryJob(env, { logger }, signal)
  ).then((code) => {
    process.exitCode = code;
  });
}

export { SPECIALIST_JOB_CONTRACTS };
