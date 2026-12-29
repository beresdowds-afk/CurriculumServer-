/**
 * Standalone Production Cloud Run Job Entrypoint — curriculum-domain-manager
 *
 * Canonical runtime identity:
 *   domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com
 *
 * Responsibilities (STRICTLY domain-management only):
 *   1. execute_dns_provisioning   -> DnsExecutionService (`server/domains/dnsExecutionService.ts`)
 *   2. verify_domain              -> TrustedDomainVerificationService (`server/domains/domainVerificationService.ts`)
 *   3. suspend_domain             -> DomainLifecycleService (`server/domains/domainLifecycleService.ts`)
 *   4. release_domain             -> DomainLifecycleService (`server/domains/domainLifecycleService.ts`)
 *   5. check_certificate_expiry   -> DomainLifecycleService (`server/domains/domainLifecycleService.ts`)
 *
 * Strictly prohibited:
 *   - Project creation, Cloud SQL provisioning, shared-platform infra deploys,
 *     or school payment-provider credential provisioning.
 */

import {
  SPECIALIST_JOB_CONTRACTS,
  validateSpecialistJobExecutionEnvelope,
  type SpecialistJobExecutionEnvelope
} from '../../../server/csiime/specialistJobContracts';
import { CsTameApplicationRouter } from '../../../server/cstame/applicationRouter';
import { CsTamePolicyEngine } from '../../../server/cstame/policyEngine';
import { InMemoryCsTameStore } from '../../../server/cstame/repository';
import {
  DnsExecutionService,
  type DesiredDnsRecord,
  type DnsExecutionReport
} from '../../../server/domains/dnsExecutionService';
import {
  DomainLifecycleService,
  type CertificateRenewalAlert,
  type CertificateRenewalTrigger,
  type ManagedDomainState
} from '../../../server/domains/domainLifecycleService';
import {
  TrustedDomainVerificationService,
  type TrustedDomainVerificationEvidence
} from '../../../server/domains/domainVerificationService';
import {
  createDefaultRegistrarAdapters,
  GoogleCloudDomainsAdapter,
  type DomainRegistrarAdapter,
  type RegistrarProviderId
} from '../../../server/domains/registrarAdapters';
import {
  GoogleRuntimeTokenProvider,
  type RuntimeTokenProvider
} from '../../../server/security/googleRuntimeAuth';
import {
  createStructuredJobLogger,
  InfraJobRuntimeError,
  parseJsonEnv,
  runInfraJobCli,
  validateInfraJobBaseConfig,
  type JobLogger
} from '../shared/jobRuntime';

const ALLOWED_DOMAIN_OPERATIONS = new Set([
  'execute_dns_provisioning',
  'verify_domain',
  'suspend_domain',
  'release_domain',
  'check_certificate_expiry'
] as const);

export type DomainManagerOperation =
  | 'execute_dns_provisioning'
  | 'verify_domain'
  | 'suspend_domain'
  | 'release_domain'
  | 'check_certificate_expiry';

export interface DomainManagerJobRequest {
  readonly operation: DomainManagerOperation;
  readonly correlationId?: string;
  readonly tenantId: string;
  readonly schoolId?: string;
  // execute_dns_provisioning
  readonly domainName?: string;
  readonly provider?: RegistrarProviderId;
  readonly managedZone?: string;
  readonly desiredRecords?: readonly DesiredDnsRecord[];
  readonly expectedCnameTargets?: readonly string[];
  readonly approvedIngressIps?: readonly string[];
  readonly ownershipTxtName?: string;
  readonly ownershipTxtValue?: string;
  readonly verifyPublicPropagation?: boolean;
  readonly allowManualDnsInstructions?: boolean;
  // verify_domain
  readonly hostname?: string;
  readonly expectedTxtName?: string;
  readonly expectedTxtValue?: string;
  readonly requireTls?: boolean;
  readonly requireHealthProbe?: boolean;
  // suspend_domain / release_domain / check_certificate_expiry
  readonly managedDomainState?: ManagedDomainState;
  readonly actorId?: string;
  readonly reason?: string;
  readonly applicationInstanceId?: string;
  readonly authorizeDnsCleanup?: boolean;
  readonly renewalThresholdDays?: number;
}

export interface DomainManagerJobResult {
  readonly jobName: 'curriculum-domain-manager';
  readonly executionId: string;
  readonly operation: DomainManagerOperation;
  readonly status: 'completed' | 'manual_dns_required';
  readonly serviceAccount: string;
  readonly dnsReport?: DnsExecutionReport;
  readonly verificationEvidence?: TrustedDomainVerificationEvidence;
  readonly managedDomainState?: ManagedDomainState;
  readonly deletedWorkflowDnsRecordsCount?: number;
  readonly skippedNonWorkflowRecordsCount?: number;
  readonly certificateRenewalAlerts?: readonly CertificateRenewalAlert[];
}

export interface DomainManagerJobDependencies {
  readonly registrarAdapters?: Partial<Record<RegistrarProviderId, DomainRegistrarAdapter>>;
  readonly verifier?: TrustedDomainVerificationService;
  readonly router?: CsTameApplicationRouter;
  readonly renewalTrigger?: CertificateRenewalTrigger;
  readonly tokenProvider?: RuntimeTokenProvider;
  readonly logger?: JobLogger;
}

/**
 * Contract validator retained for compatibility with CS-IIME orchestration governance tests.
 */
export function runDomainManagerJobContract(envelope: SpecialistJobExecutionEnvelope) {
  if (envelope.jobKind !== 'domain-manager') {
    throw new Error(`Domain Manager entrypoint rejected mismatched jobKind '${envelope.jobKind}'.`);
  }
  const validated = validateSpecialistJobExecutionEnvelope(envelope);
  return {
    status: envelope.liveMutationEnabled ? 'ready_for_approved_execution' : 'validated_dry_run',
    jobKind: 'domain-manager' as const,
    executionId: envelope.executionId,
    engineModule: validated.contract.engineModule,
    serviceAccount: validated.contract.serviceAccount
  };
}

async function resolveRegistrarAdapters(
  env: NodeJS.ProcessEnv,
  request: DomainManagerJobRequest,
  deps: DomainManagerJobDependencies
): Promise<Partial<Record<RegistrarProviderId, DomainRegistrarAdapter>>> {
  if (deps.registrarAdapters) {
    return deps.registrarAdapters;
  }

  const adapters: Partial<Record<RegistrarProviderId, DomainRegistrarAdapter>> = {
    ...createDefaultRegistrarAdapters()
  };

  if (request.provider === 'google_cloud_domains') {
    const managedZone = (request.managedZone || env.GOOGLE_CLOUD_DNS_MANAGED_ZONE || '').trim();
    const projectId = (env.GOOGLE_CLOUD_DNS_PROJECT_ID || env.GCP_PROJECT_ID || '').trim();
    if (!managedZone || !projectId) {
      throw new InfraJobRuntimeError(
        'JOB_CONFIG_MISSING',
        'GOOGLE_CLOUD_DNS_MANAGED_ZONE (or request.managedZone) and GCP_PROJECT_ID are required for google_cloud_domains.'
      );
    }

    const tokenProvider = deps.tokenProvider ?? new GoogleRuntimeTokenProvider();
    const accessToken = await tokenProvider.getAccessToken();

    adapters.google_cloud_domains = new GoogleCloudDomainsAdapter({
      projectId,
      managedZone,
      accessToken
    });
  }

  return adapters;
}

export async function executeDomainManagerJob(
  env: NodeJS.ProcessEnv,
  deps: DomainManagerJobDependencies = {},
  signal?: AbortSignal
): Promise<DomainManagerJobResult> {
  const base = validateInfraJobBaseConfig('domain-manager', env, [
    'CLOUD_SQL_ADMIN_PASSWORD',
    'GCP_BILLING_ACCOUNT_ID'
  ]);
  const logger = deps.logger ?? createStructuredJobLogger(base.jobName, base.executionId);
  const request = parseJsonEnv<DomainManagerJobRequest>(env, 'DOMAIN_MANAGER_REQUEST_JSON');

  if (!request.operation || !ALLOWED_DOMAIN_OPERATIONS.has(request.operation)) {
    throw new InfraJobRuntimeError(
      'JOB_SCOPE_VIOLATION',
      `curriculum-domain-manager only supports domain-management operations [${[...ALLOWED_DOMAIN_OPERATIONS].join(', ')}]; received '${String(request.operation)}'.`
    );
  }
  if (!request.tenantId?.trim()) {
    throw new InfraJobRuntimeError(
      'JOB_CONFIG_INVALID',
      'DOMAIN_MANAGER_REQUEST_JSON.tenantId is required.'
    );
  }
  if (signal?.aborted) {
    throw new InfraJobRuntimeError('JOB_SIGNAL_ABORTED', 'Domain manager job aborted before execution.', 143);
  }

  const verifier = deps.verifier ?? new TrustedDomainVerificationService();
  const adapters = await resolveRegistrarAdapters(env, request, deps);

  logger.info('domain_manager_operation_dispatched', {
    operation: request.operation,
    tenantId: request.tenantId,
    provider: request.provider ?? 'none'
  });

  if (request.operation === 'execute_dns_provisioning') {
    if (!request.domainName?.trim() || !request.provider || !Array.isArray(request.desiredRecords)) {
      throw new InfraJobRuntimeError(
        'JOB_CONFIG_INVALID',
        'execute_dns_provisioning requires domainName, provider, and desiredRecords.'
      );
    }

    const dnsService = new DnsExecutionService(adapters, { verificationService: verifier });
    const report = await dnsService.executeDnsProvisioning({
      domainName: request.domainName,
      provider: request.provider,
      desiredRecords: request.desiredRecords,
      expectedCnameTargets: request.expectedCnameTargets ?? [],
      approvedIngressIps: request.approvedIngressIps,
      ownershipTxtName: request.ownershipTxtName,
      ownershipTxtValue: request.ownershipTxtValue,
      correlationId: request.correlationId ?? base.executionId,
      verifyPublicPropagation: request.verifyPublicPropagation
    });

    if (
      report.desiredState !== 'valid' ||
      report.providerExecutionState === 'failed' ||
      report.providerExecutionState === 'conflict_blocked' ||
      report.providerExecutionState === 'provider_unavailable'
    ) {
      throw new InfraJobRuntimeError(
        'JOB_EXECUTION_FAILED',
        report.errorMessage || `DNS execution failed with state '${report.providerExecutionState}'.`,
        1,
        {
          errorCode: report.errorCode,
          desiredState: report.desiredState,
          providerExecutionState: report.providerExecutionState,
          conflictsCount: report.conflicts.length
        }
      );
    }

    if (report.providerExecutionState === 'manual_dns_required') {
      if (request.allowManualDnsInstructions === false) {
        throw new InfraJobRuntimeError(
          'JOB_EXECUTION_FAILED',
          `Manual DNS configuration required for '${report.domainName}' and allowManualDnsInstructions=false.`,
          1,
          { providerExecutionState: report.providerExecutionState }
        );
      }
      return {
        jobName: 'curriculum-domain-manager',
        executionId: base.executionId,
        operation: request.operation,
        status: 'manual_dns_required',
        serviceAccount: base.runtimeServiceAccount,
        dnsReport: report
      };
    }

    return {
      jobName: 'curriculum-domain-manager',
      executionId: base.executionId,
      operation: request.operation,
      status: 'completed',
      serviceAccount: base.runtimeServiceAccount,
      dnsReport: report
    };
  }

  if (request.operation === 'verify_domain') {
    const hostname = (request.hostname || request.domainName || '').trim();
    if (!hostname) {
      throw new InfraJobRuntimeError('JOB_CONFIG_INVALID', 'verify_domain requires hostname.');
    }

    const evidence = await verifier.verifyDomain({
      hostname,
      expectedOwnershipTxtName:
        request.expectedTxtName || request.ownershipTxtName || `_curriculumserver-verify.${hostname}`,
      expectedOwnershipTxtValue: request.expectedTxtValue || request.ownershipTxtValue || '',
      requireOwnershipTxt: Boolean(request.expectedTxtValue || request.ownershipTxtValue),
      expectedCnameTargets: request.expectedCnameTargets ?? [],
      approvedIngressIps: request.approvedIngressIps ?? [],
      requireHttpsHealthCheck: request.requireHealthProbe ?? true,
      correlationId: request.correlationId ?? base.executionId
    });

    if (!evidence.eligibleForActivation) {
      throw new InfraJobRuntimeError(
        'JOB_EXECUTION_FAILED',
        `Domain verification failed for '${hostname}' (${evidence.failureCodes.join(', ') || 'VERIFICATION_FAILED'}).`,
        1,
        {
          hostname,
          failureCodes: evidence.failureCodes,
          ownershipVerified: evidence.ownershipVerified,
          destinationVerified: evidence.destinationVerified,
          tlsVerified: evidence.tlsVerified
        }
      );
    }

    return {
      jobName: 'curriculum-domain-manager',
      executionId: base.executionId,
      operation: request.operation,
      status: 'completed',
      serviceAccount: base.runtimeServiceAccount,
      verificationEvidence: evidence
    };
  }

  // Lifecycle operations: suspend_domain, release_domain, check_certificate_expiry
  if (!request.managedDomainState) {
    throw new InfraJobRuntimeError(
      'JOB_CONFIG_INVALID',
      `${request.operation} requires managedDomainState.`
    );
  }

  const router =
    deps.router ??
    (() => {
      const repo = new InMemoryCsTameStore();
      return new CsTameApplicationRouter(repo, new CsTamePolicyEngine(repo));
    })();
  const lifecycle = new DomainLifecycleService({
    router,
    verifier,
    registrarAdapters: adapters,
    renewalTrigger: deps.renewalTrigger
  });
  lifecycle.registerManagedDomain(request.managedDomainState);

  if (request.operation === 'suspend_domain') {
    const updated = await lifecycle.suspendDomain({
      hostname: request.managedDomainState.hostname,
      tenantId: request.tenantId,
      actorId: request.actorId || base.runtimeServiceAccount,
      reason: request.reason || 'Administrative domain suspension'
    });
    return {
      jobName: 'curriculum-domain-manager',
      executionId: base.executionId,
      operation: request.operation,
      status: 'completed',
      serviceAccount: base.runtimeServiceAccount,
      managedDomainState: updated
    };
  }

  if (request.operation === 'release_domain') {
    const released = await lifecycle.releaseDomain({
      hostname: request.managedDomainState.hostname,
      tenantId: request.tenantId,
      applicationInstanceId:
        request.applicationInstanceId || request.managedDomainState.applicationInstanceId,
      actorId: request.actorId || base.runtimeServiceAccount,
      reason: request.reason || 'Authorized domain release',
      authorizeDnsCleanup: request.authorizeDnsCleanup
    });
    return {
      jobName: 'curriculum-domain-manager',
      executionId: base.executionId,
      operation: request.operation,
      status: 'completed',
      serviceAccount: base.runtimeServiceAccount,
      managedDomainState: released.state,
      deletedWorkflowDnsRecordsCount: released.deletedWorkflowDnsRecords.length,
      skippedNonWorkflowRecordsCount: released.skippedNonWorkflowRecordsCount
    };
  }

  // check_certificate_expiry
  const certResult = await lifecycle.checkAndRenewCertificates({
    renewalWindowDays: request.renewalThresholdDays,
    expectedCnameTargets: request.expectedCnameTargets ?? [],
    approvedIngressIps: request.approvedIngressIps ?? []
  });

  const updatedDomain =
    certResult.updatedDomains.find((d) => d.hostname === request.managedDomainState!.hostname) ??
    lifecycle.getManagedDomain(request.managedDomainState.hostname) ??
    request.managedDomainState;

  if (updatedDomain.tlsStatus === 'failed' || updatedDomain.tlsStatus === 'expired') {
    throw new InfraJobRuntimeError(
      'JOB_EXECUTION_FAILED',
      `Certificate monitoring/renewal failed for '${updatedDomain.hostname}' (tlsStatus=${updatedDomain.tlsStatus}).`,
      1,
      {
        hostname: updatedDomain.hostname,
        tlsStatus: updatedDomain.tlsStatus,
        alertsCount: certResult.alerts.length
      }
    );
  }

  return {
    jobName: 'curriculum-domain-manager',
    executionId: base.executionId,
    operation: request.operation,
    status: 'completed',
    serviceAccount: base.runtimeServiceAccount,
    managedDomainState: updatedDomain,
    certificateRenewalAlerts: certResult.alerts
  };
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('domain-manager/index.ts') ||
    process.argv[1].endsWith('curriculum-domain-manager.cjs'));

if (isDirectExecution) {
  runInfraJobCli('domain-manager', (env, signal, logger) =>
    executeDomainManagerJob(env, { logger }, signal)
  ).then((code) => {
    process.exitCode = code;
  });
}

export { SPECIALIST_JOB_CONTRACTS };
