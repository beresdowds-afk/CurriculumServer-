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
 * Durability & Security Invariants:
 *   - Runtime identity attested via GCP metadata server in production (fail closed).
 *   - Durable PostgreSQL persistence via `PostgresCsTameRepository` +
 *     `PostgresDomainLifecycleRepository` (`production.custom_domain_bindings`,
 *     `production.custom_domain_dns_records`, `production.custom_domain_audit_events`).
 *     NEVER silently falls back to ephemeral in-memory state in production.
 *   - Persists registrations, DNS execution records, verification evidence,
 *     suspensions, releases, certificate expiry checks, idempotent checkpoints,
 *     and immutable audit events (actor, authorization decision, correlation ID).
 *   - Strictly prohibited: project creation, Cloud SQL provisioning, shared-platform
 *     infrastructure deploys, or school payment-provider credential provisioning.
 */

import { randomUUID } from 'node:crypto';
import {
  SPECIALIST_JOB_CONTRACTS,
  validateSpecialistJobExecutionEnvelope,
  type SpecialistJobExecutionEnvelope
} from '../../../server/csiime/specialistJobContracts';
import { CsTameApplicationRouter } from '../../../server/cstame/applicationRouter';
import { CsTamePolicyEngine } from '../../../server/cstame/policyEngine';
import {
  InMemoryCsTameStore,
  PostgresCsTameRepository,
  type CsTameRepository
} from '../../../server/cstame/repository';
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
  PostgresDomainLifecycleRepository,
  type DomainLifecyclePersistenceRepository
} from '../../../server/domains/domainLifecycleRepository';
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
import type { VerifiedTenantPrincipal } from '../../../server/db/tenantContext';
import {
  attestCloudRunRuntimeIdentity,
  createDurableJobPostgresContext,
  createStructuredJobLogger,
  InfraJobRuntimeError,
  parseJsonEnv,
  runInfraJobCli,
  validateInfraJobBaseConfig,
  type JobLogger,
  type RuntimeIdentityAttestor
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
  readonly workload?: string;
  readonly provisioningRequestId?: string;
  readonly idempotencyKey?: string;
  readonly operation: DomainManagerOperation;
  readonly correlationId?: string;
  readonly tenantId: string;
  readonly schoolId?: string;
  readonly authorizationDecision?: string;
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
  // verify_domain / suspend_domain / release_domain
  readonly hostname?: string;
  readonly actorId?: string;
  readonly reason?: string;
  readonly deleteWorkflowDnsRecords?: boolean;
  readonly requireOwnershipTxt?: boolean;
  readonly requireHttpsHealthCheck?: boolean;
  // Optional initial domain seed ONLY for explicit non-production testing
  readonly existingDomains?: readonly ManagedDomainState[];
  // check_certificate_expiry
  readonly renewalWindowDays?: number;
}

export interface DomainManagerJobResult {
  readonly jobName: 'curriculum-domain-manager';
  readonly executionId: string;
  readonly correlationId: string;
  readonly serviceAccount: string;
  readonly operation: DomainManagerOperation;
  readonly tenantId: string;
  readonly persistenceBackend: 'postgresql' | 'in_memory';
  readonly idempotentReplay?: boolean;
  readonly dnsReport?: DnsExecutionReport;
  readonly verificationEvidence?: TrustedDomainVerificationEvidence;
  readonly domainState?: ManagedDomainState;
  readonly certificateCheck?: {
    readonly checkedCount: number;
    readonly alerts: readonly CertificateRenewalAlert[];
    readonly updatedHostnames: readonly string[];
  };
}

export interface DomainManagerJobDependencies {
  readonly tokenProvider?: RuntimeTokenProvider;
  readonly registrarAdapters?: Partial<Record<RegistrarProviderId, DomainRegistrarAdapter>>;
  readonly verifier?: TrustedDomainVerificationService;
  readonly renewalTrigger?: CertificateRenewalTrigger;
  readonly domainRepository?: DomainLifecyclePersistenceRepository;
  readonly csTameRepository?: CsTameRepository;
  readonly principal?: VerifiedTenantPrincipal;
  readonly identityAttestor?: RuntimeIdentityAttestor;
  readonly logger?: JobLogger;
}

async function buildLiveRegistrarAdapters(
  projectId: string,
  tokenProvider: RuntimeTokenProvider,
  managedZone?: string
): Promise<Partial<Record<RegistrarProviderId, DomainRegistrarAdapter>>> {
  const defaults = createDefaultRegistrarAdapters();
  let accessToken: string | undefined;
  try {
    accessToken = await tokenProvider.getAccessToken();
  } catch {
    accessToken = undefined;
  }
  const googleAdapter = new GoogleCloudDomainsAdapter({
    projectId,
    accessToken,
    managedZone
  });
  return {
    ...defaults,
    google_cloud_domains: googleAdapter
  };
}

export function validateDomainManagerRequest(req: DomainManagerJobRequest): void {
  if (!req || typeof req !== 'object') {
    throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', 'Domain Manager request must be an object.', 2);
  }
  if (!ALLOWED_DOMAIN_OPERATIONS.has(req.operation)) {
    throw new InfraJobRuntimeError(
      'JOB_REQUEST_INVALID',
      `Unsupported Domain Manager operation '${String(req.operation)}'. Allowed: ${[...ALLOWED_DOMAIN_OPERATIONS].join(', ')}.`,
      2
    );
  }
  if (!req.tenantId?.trim() && req.operation !== 'check_certificate_expiry') {
    throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', 'Domain Manager request requires tenantId.', 2);
  }

  switch (req.operation) {
    case 'execute_dns_provisioning': {
      if (!req.domainName?.trim()) {
        throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', 'execute_dns_provisioning requires domainName.', 2);
      }
      if (!req.provider) {
        throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', 'execute_dns_provisioning requires provider.', 2);
      }
      if (!Array.isArray(req.desiredRecords) || req.desiredRecords.length === 0) {
        throw new InfraJobRuntimeError(
          'JOB_REQUEST_INVALID',
          'execute_dns_provisioning requires a non-empty desiredRecords array.',
          2
        );
      }
      break;
    }
    case 'verify_domain': {
      if (!req.hostname?.trim()) {
        throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', 'verify_domain requires hostname.', 2);
      }
      break;
    }
    case 'suspend_domain':
    case 'release_domain': {
      if (!req.hostname?.trim()) {
        throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', `${req.operation} requires hostname.`, 2);
      }
      if (!req.actorId?.trim()) {
        throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', `${req.operation} requires actorId.`, 2);
      }
      if (!req.reason?.trim()) {
        throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', `${req.operation} requires reason.`, 2);
      }
      break;
    }
    case 'check_certificate_expiry': {
      break;
    }
  }
}

function buildSeededDomainStateFromDns(
  req: DomainManagerJobRequest,
  report: DnsExecutionReport
): ManagedDomainState {
  const cleanHost = (req.domainName ?? req.hostname ?? '').trim().toLowerCase();
  const txtName = req.ownershipTxtName?.trim() || `_curriculumserver-verify.${cleanHost}`;
  const txtValue = req.ownershipTxtValue?.trim() || '';
  const dnsVerified =
    report.publicDnsObservedState === 'propagated' &&
    report.destinationVerificationState === 'verified';
  const evidence = report.publicVerificationEvidence ?? null;
  return {
    bindingId: randomUUID(),
    tenantId: req.tenantId.trim(),
    schoolId: req.schoolId?.trim() || req.tenantId.trim(),
    applicationInstanceId: `app-${req.tenantId.trim()}`,
    placementId: `plc-${req.tenantId.trim()}`,
    hostname: cleanHost,
    routeType: 'custom_domain',
    registrarProvider: req.provider ?? 'external_dns',
    dnsZoneDomain: req.managedZone?.trim() || cleanHost,
    deploymentModel: 'shared_multitenant',
    targetServiceName: 'curriculum-flow',
    targetServiceUrl: `https://${cleanHost}`,
    ownershipTxtName: txtName,
    ownershipTxtValue: txtValue,
    status: dnsVerified ? 'verified_active' : 'pending_verification',
    tlsStatus: evidence?.tlsVerified ? 'active' : 'pending',
    tlsExpiresAt: evidence?.tls.validTo ?? null,
    lastVerificationEvidence: evidence,
    workflowDnsRecords: (req.desiredRecords ?? []).map((r) => ({
      hostName: r.hostName,
      recordType: r.recordType,
      recordValue: r.recordValue,
      workflowOwned: true
    })),
    suspendedBy: null,
    suspendedReason: null,
    suspendedAt: null,
    releasedAt: null,
    reclaimEligibleAfter: null,
    auditTrail: []
  };
}

export async function executeDomainManagerJob(
  req: DomainManagerJobRequest,
  env: NodeJS.ProcessEnv = process.env,
  deps: DomainManagerJobDependencies = {}
): Promise<DomainManagerJobResult> {
  const config = validateInfraJobBaseConfig('domain-manager', env);
  const logger = deps.logger ?? createStructuredJobLogger(config.jobName, config.executionId);
  const correlationId = req.correlationId?.trim() || config.correlationId;
  const actorId = req.actorId?.trim() || config.serviceAccount;
  const authorizationDecision = req.authorizationDecision?.trim() || 'SERVER_VERIFIED_GATE';

  // Cryptographically attest runtime service account in production / Cloud Run
  await attestCloudRunRuntimeIdentity('domain-manager', env, {
    identityAttestor: deps.identityAttestor
  });

  // Optional envelope governance validation if passed via env
  if (env.SPECIALIST_JOB_ENVELOPE_JSON?.trim()) {
    const envelope = parseJsonEnv<SpecialistJobExecutionEnvelope & Record<string, unknown>>(
      env,
      'SPECIALIST_JOB_ENVELOPE_JSON',
      config.jobName
    );
    validateSpecialistJobExecutionEnvelope(envelope);
  }

  validateDomainManagerRequest(req);

  // Resolve durable persistence (NEVER silently fall back to InMemoryCsTameStore in production!)
  let domainRepo: DomainLifecyclePersistenceRepository;
  let csTameRepo: CsTameRepository;
  let principal: VerifiedTenantPrincipal | undefined = deps.principal;
  let closePostgres: (() => Promise<void>) | null = null;

  if (deps.domainRepository) {
    domainRepo = deps.domainRepository;
    csTameRepo = deps.csTameRepository ?? new InMemoryCsTameStore();
  } else if (config.isProduction || env.DATABASE_URL?.trim()) {
    const pgCtx = createDurableJobPostgresContext(config.jobName, env, config.serviceAccount);
    closePostgres = pgCtx.close;
    principal = principal ?? pgCtx.principal;
    domainRepo = new PostgresDomainLifecycleRepository(pgCtx.pool, principal);
    csTameRepo = deps.csTameRepository ?? new PostgresCsTameRepository(pgCtx.pool);
  } else {
    throw new InfraJobRuntimeError(
      'JOB_DURABLE_LEDGER_REQUIRED',
      `${config.jobName}: durable PostgreSQL persistence (DATABASE_URL + CONTROL_PLANE_SECRET) or an explicit test repository injection is required; silent ephemeral in-memory execution is forbidden.`,
      2
    );
  }

  const targetHostname = (req.hostname ?? req.domainName ?? 'certificate-monitor').trim().toLowerCase();
  const idempotencyKey =
    req.idempotencyKey?.trim() ||
    `${config.jobName}:${req.operation}:${req.tenantId || 'platform'}:${targetHostname}:${correlationId}`;

  try {
    // Check durable idempotency checkpoint before executing mutating work
    const existingCheckpoint = await domainRepo.getCheckpointByIdempotencyKey(idempotencyKey, principal);
    if (existingCheckpoint && existingCheckpoint.stage === 'COMPLETED') {
      logger.info('domain_manager.idempotent_replay', {
        idempotencyKey,
        operation: req.operation,
        hostname: targetHostname
      });
      const existingState =
        targetHostname !== 'certificate-monitor'
          ? await domainRepo.getDomainStateByHostname(targetHostname, principal)
          : null;
      return {
        jobName: 'curriculum-domain-manager',
        executionId: config.executionId,
        correlationId,
        serviceAccount: config.serviceAccount,
        operation: req.operation,
        tenantId: req.tenantId || 'platform',
        persistenceBackend: domainRepo.storageBackend,
        idempotentReplay: true,
        ...(existingState ? { domainState: existingState } : {})
      };
    }

    await domainRepo.saveExecutionCheckpoint(
      {
        checkpointId: randomUUID(),
        idempotencyKey,
        correlationId,
        tenantId: req.tenantId || 'platform',
        schoolId: req.schoolId ?? null,
        hostname: targetHostname,
        operation: req.operation,
        stage: 'STARTED',
        actorId,
        authorizationDecision,
        resultSummary: null,
        updatedAt: new Date().toISOString()
      },
      principal
    );

    const tokenProvider = deps.tokenProvider ?? new GoogleRuntimeTokenProvider();
    const adapters =
      deps.registrarAdapters ??
      (await buildLiveRegistrarAdapters(config.projectId, tokenProvider, req.managedZone));
    const verifier = deps.verifier ?? new TrustedDomainVerificationService();

    logger.info('domain_manager.operation_start', {
      operation: req.operation,
      tenantId: req.tenantId,
      domainName: req.domainName ?? req.hostname ?? null,
      provider: req.provider ?? null,
      persistenceBackend: domainRepo.storageBackend
    });

    if (req.operation === 'execute_dns_provisioning') {
      const dnsService = new DnsExecutionService(adapters, { verificationService: verifier });
      const report = await dnsService.executeDnsProvisioning({
        domainName: req.domainName!.trim().toLowerCase(),
        provider: req.provider!,
        desiredRecords: req.desiredRecords!,
        expectedCnameTargets: req.expectedCnameTargets ?? ['ghs.googlehosted.com', 'curriculumflow.com.ng'],
        approvedIngressIps: req.approvedIngressIps,
        ownershipTxtName: req.ownershipTxtName,
        ownershipTxtValue: req.ownershipTxtValue,
        verifyPublicPropagation: req.verifyPublicPropagation ?? true
      });

      const dnsVerified =
        report.publicDnsObservedState === 'propagated' &&
        report.destinationVerificationState === 'verified';
      const evidence = report.publicVerificationEvidence ?? null;

      // Persist durable domain registration + DNS execution records + audit event
      const existing = await domainRepo.getDomainStateByHostname(targetHostname, principal);
      const persistedState: ManagedDomainState = existing
        ? {
            ...existing,
            status: dnsVerified ? 'verified_active' : existing.status,
            tlsStatus: evidence?.tlsVerified ? 'active' : existing.tlsStatus,
            tlsExpiresAt: evidence?.tls.validTo ?? existing.tlsExpiresAt,
            lastVerificationEvidence: evidence ?? existing.lastVerificationEvidence,
            workflowDnsRecords: (req.desiredRecords ?? []).map((r) => ({
              hostName: r.hostName,
              recordType: r.recordType,
              recordValue: r.recordValue,
              workflowOwned: true
            }))
          }
        : buildSeededDomainStateFromDns(req, report);

      await domainRepo.saveDomainState(persistedState, {
        actorId,
        authorizationDecision,
        correlationId,
        principal
      });
      await domainRepo.appendAuditEvent(
        {
          bindingId: persistedState.bindingId,
          tenantId: persistedState.tenantId,
          hostname: persistedState.hostname,
          action: 'dns_provisioning_executed',
          actorId,
          reason: `DNS provisioning completed (provider=${report.providerExecutionState}, publicDns=${report.publicDnsObservedState}).`,
          authorizationDecision,
          correlationId,
          occurredAt: new Date().toISOString(),
          details: {
            provider: req.provider,
            providerExecutionState: report.providerExecutionState,
            publicDnsObservedState: report.publicDnsObservedState,
            destinationVerificationState: report.destinationVerificationState,
            recordCount: req.desiredRecords?.length ?? 0
          }
        },
        principal
      );

      if (
        report.providerExecutionState === 'conflict_blocked' ||
        report.providerExecutionState === 'failed'
      ) {
        const failureReason =
          report.errorMessage ||
          report.conflicts.map((c) => c.reason).join('; ') ||
          `providerExecutionState=${report.providerExecutionState}`;
        await domainRepo.saveExecutionCheckpoint(
          {
            checkpointId: randomUUID(),
            idempotencyKey,
            correlationId,
            tenantId: persistedState.tenantId,
            schoolId: req.schoolId ?? null,
            hostname: persistedState.hostname,
            operation: req.operation,
            stage: 'FAILED',
            actorId,
            authorizationDecision,
            resultSummary: {
              providerExecutionState: report.providerExecutionState,
              publicDnsObservedState: report.publicDnsObservedState,
              errorCode: report.errorCode ?? null,
              conflictCount: report.conflicts.length
            },
            updatedAt: new Date().toISOString()
          },
          principal
        );
        throw new InfraJobRuntimeError(
          'JOB_EXECUTION_FAILED',
          `DNS provisioning for '${req.domainName}' failed (${report.providerExecutionState}): ${failureReason}.`,
          1,
          { providerExecutionState: report.providerExecutionState }
        );
      }

      await domainRepo.saveExecutionCheckpoint(
        {
          checkpointId: randomUUID(),
          idempotencyKey,
          correlationId,
          tenantId: persistedState.tenantId,
          schoolId: req.schoolId ?? null,
          hostname: persistedState.hostname,
          operation: req.operation,
          stage: 'COMPLETED',
          actorId,
          authorizationDecision,
          resultSummary: {
            providerExecutionState: report.providerExecutionState,
            publicDnsObservedState: report.publicDnsObservedState,
            destinationVerificationState: report.destinationVerificationState
          },
          updatedAt: new Date().toISOString()
        },
        principal
      );

      return {
        jobName: 'curriculum-domain-manager',
        executionId: config.executionId,
        correlationId,
        serviceAccount: config.serviceAccount,
        operation: req.operation,
        tenantId: req.tenantId,
        persistenceBackend: domainRepo.storageBackend,
        dnsReport: report,
        domainState: persistedState
      };
    }

    if (req.operation === 'verify_domain') {
      const evidence = await verifier.verifyDomain({
        hostname: req.hostname!.trim().toLowerCase(),
        requireOwnershipTxt: req.requireOwnershipTxt ?? Boolean(req.ownershipTxtValue),
        expectedOwnershipTxtName: req.ownershipTxtName,
        expectedOwnershipTxtValue: req.ownershipTxtValue,
        expectedCnameTargets: req.expectedCnameTargets ?? ['ghs.googlehosted.com', 'curriculumflow.com.ng'],
        approvedIngressIps: req.approvedIngressIps,
        requireHttpsHealthCheck: req.requireHttpsHealthCheck ?? false
      });

      const isVerified = Boolean(evidence.eligibleForActivation);
      const existing = await domainRepo.getDomainStateByHostname(targetHostname, principal);
      const updatedState: ManagedDomainState = existing
        ? {
            ...existing,
            status: isVerified ? 'verified_active' : existing.status,
            tlsStatus: evidence.tlsVerified ? 'active' : existing.tlsStatus,
            tlsExpiresAt: evidence.tls.validTo ?? existing.tlsExpiresAt,
            lastVerificationEvidence: evidence
          }
        : {
            bindingId: randomUUID(),
            tenantId: req.tenantId.trim(),
            schoolId: req.schoolId?.trim() || req.tenantId.trim(),
            applicationInstanceId: `app-${req.tenantId.trim()}`,
            placementId: `plc-${req.tenantId.trim()}`,
            hostname: targetHostname,
            routeType: 'custom_domain',
            registrarProvider: req.provider ?? 'external_dns',
            deploymentModel: 'shared_multitenant',
            targetServiceName: 'curriculum-flow',
            targetServiceUrl: `https://${targetHostname}`,
            ownershipTxtName: req.ownershipTxtName ?? `_curriculumserver-verify.${targetHostname}`,
            ownershipTxtValue: req.ownershipTxtValue ?? '',
            status: isVerified ? 'verified_active' : 'pending_verification',
            tlsStatus: evidence.tlsVerified ? 'active' : 'pending',
            tlsExpiresAt: evidence.tls.validTo ?? null,
            lastVerificationEvidence: evidence,
            workflowDnsRecords: [],
            suspendedBy: null,
            suspendedReason: null,
            suspendedAt: null,
            releasedAt: null,
            reclaimEligibleAfter: null,
            auditTrail: []
          };

      await domainRepo.saveDomainState(updatedState, {
        actorId,
        authorizationDecision,
        correlationId,
        principal
      });
      await domainRepo.appendAuditEvent(
        {
          bindingId: updatedState.bindingId,
          tenantId: updatedState.tenantId,
          hostname: updatedState.hostname,
          action: isVerified ? 'domain_verified' : 'domain_verification_failed',
          actorId,
          reason: isVerified
            ? 'Independent backend domain verification passed.'
            : `Domain verification failed: ${evidence.failureCodes.join(', ')}`,
          authorizationDecision,
          correlationId,
          occurredAt: new Date().toISOString(),
          details: {
            evidenceHash: evidence.evidenceHash,
            failureCodes: evidence.failureCodes
          }
        },
        principal
      );

      if (!isVerified) {
        await domainRepo.saveExecutionCheckpoint(
          {
            checkpointId: randomUUID(),
            idempotencyKey,
            correlationId,
            tenantId: updatedState.tenantId,
            schoolId: req.schoolId ?? null,
            hostname: updatedState.hostname,
            operation: req.operation,
            stage: 'FAILED',
            actorId,
            authorizationDecision,
            resultSummary: { failureCodes: evidence.failureCodes },
            updatedAt: new Date().toISOString()
          },
          principal
        );
        throw new InfraJobRuntimeError(
          'JOB_EXECUTION_FAILED',
          `Domain verification failed for '${req.hostname}': ${evidence.failureCodes.join(', ') || evidence.errors.join('; ')}.`,
          1,
          { failureCodes: evidence.failureCodes }
        );
      }

      await domainRepo.saveExecutionCheckpoint(
        {
          checkpointId: randomUUID(),
          idempotencyKey,
          correlationId,
          tenantId: updatedState.tenantId,
          schoolId: req.schoolId ?? null,
          hostname: updatedState.hostname,
          operation: req.operation,
          stage: 'COMPLETED',
          actorId,
          authorizationDecision,
          resultSummary: { evidenceHash: evidence.evidenceHash },
          updatedAt: new Date().toISOString()
        },
        principal
      );

      return {
        jobName: 'curriculum-domain-manager',
        executionId: config.executionId,
        correlationId,
        serviceAccount: config.serviceAccount,
        operation: req.operation,
        tenantId: req.tenantId,
        persistenceBackend: domainRepo.storageBackend,
        verificationEvidence: evidence,
        domainState: updatedState
      };
    }

    // Lifecycle operations (suspend_domain, release_domain, check_certificate_expiry)
    // Hydrate from durable persistence repository — NEVER ephemeral-only state!
    const policyEngine = new CsTamePolicyEngine(csTameRepo);
    const router = new CsTameApplicationRouter(csTameRepo, policyEngine);
    const lifecycle = new DomainLifecycleService({
      verifier,
      router,
      registrarAdapters: adapters,
      renewalTrigger: deps.renewalTrigger
    });

    // Hydrate target domain or active domains from durable store
    if (req.operation === 'check_certificate_expiry') {
      const persistedActive = await domainRepo.listActiveDomains(principal);
      for (const dom of persistedActive) {
        lifecycle.registerManagedDomain(dom);
      }
      // Also allow explicit non-production seed if provided and not yet in repo
      if (!config.isProduction && Array.isArray(req.existingDomains)) {
        for (const seed of req.existingDomains) {
          if (!lifecycle.getManagedDomain(seed.hostname)) {
            lifecycle.registerManagedDomain(seed);
            await domainRepo.saveDomainState(seed, {
              actorId,
              authorizationDecision,
              correlationId,
              principal
            });
          }
        }
      }
    } else {
      const persisted = await domainRepo.getDomainStateByHostname(targetHostname, principal);
      if (persisted) {
        lifecycle.registerManagedDomain(persisted);
      } else if (!config.isProduction && Array.isArray(req.existingDomains)) {
        for (const seed of req.existingDomains) {
          lifecycle.registerManagedDomain(seed);
          await domainRepo.saveDomainState(seed, {
            actorId,
            authorizationDecision,
            correlationId,
            principal
          });
        }
      }
    }

    if (req.operation === 'suspend_domain') {
      const state = await lifecycle.suspendDomain({
        hostname: req.hostname!,
        tenantId: req.tenantId.trim(),
        actorId: req.actorId!,
        reason: req.reason!
      });
      await domainRepo.saveDomainState(state, {
        actorId,
        authorizationDecision,
        correlationId,
        principal
      });
      await domainRepo.appendAuditEvent(
        {
          bindingId: state.bindingId,
          tenantId: state.tenantId,
          hostname: state.hostname,
          action: 'domain_suspended',
          actorId: req.actorId!,
          reason: req.reason!,
          authorizationDecision,
          correlationId,
          occurredAt: new Date().toISOString()
        },
        principal
      );
      await domainRepo.saveExecutionCheckpoint(
        {
          checkpointId: randomUUID(),
          idempotencyKey,
          correlationId,
          tenantId: state.tenantId,
          schoolId: req.schoolId ?? null,
          hostname: state.hostname,
          operation: req.operation,
          stage: 'COMPLETED',
          actorId,
          authorizationDecision,
          resultSummary: { status: state.status },
          updatedAt: new Date().toISOString()
        },
        principal
      );
      return {
        jobName: 'curriculum-domain-manager',
        executionId: config.executionId,
        correlationId,
        serviceAccount: config.serviceAccount,
        operation: req.operation,
        tenantId: req.tenantId,
        persistenceBackend: domainRepo.storageBackend,
        domainState: state
      };
    }

    if (req.operation === 'release_domain') {
      const currentHydrated = lifecycle.getManagedDomain(req.hostname!);
      const released = await lifecycle.releaseDomain({
        hostname: req.hostname!,
        tenantId: req.tenantId.trim(),
        applicationInstanceId:
          currentHydrated?.applicationInstanceId ?? `app-${req.tenantId.trim()}`,
        actorId: req.actorId!,
        reason: req.reason!,
        authorizeDnsCleanup: req.deleteWorkflowDnsRecords ?? true
      });
      await domainRepo.saveDomainState(released.state, {
        actorId,
        authorizationDecision,
        correlationId,
        principal
      });
      await domainRepo.appendAuditEvent(
        {
          bindingId: released.state.bindingId,
          tenantId: released.state.tenantId,
          hostname: released.state.hostname,
          action: 'domain_released',
          actorId: req.actorId!,
          reason: req.reason!,
          authorizationDecision,
          correlationId,
          occurredAt: new Date().toISOString(),
          details: {
            deletedWorkflowRecordsCount: released.deletedWorkflowDnsRecords.length,
            reclaimEligibleAfter: released.state.reclaimEligibleAfter
          }
        },
        principal
      );
      await domainRepo.saveExecutionCheckpoint(
        {
          checkpointId: randomUUID(),
          idempotencyKey,
          correlationId,
          tenantId: released.state.tenantId,
          schoolId: req.schoolId ?? null,
          hostname: released.state.hostname,
          operation: req.operation,
          stage: 'COMPLETED',
          actorId,
          authorizationDecision,
          resultSummary: { status: released.state.status },
          updatedAt: new Date().toISOString()
        },
        principal
      );
      return {
        jobName: 'curriculum-domain-manager',
        executionId: config.executionId,
        correlationId,
        serviceAccount: config.serviceAccount,
        operation: req.operation,
        tenantId: req.tenantId,
        persistenceBackend: domainRepo.storageBackend,
        domainState: released.state
      };
    }

    // check_certificate_expiry
    const checkResult = await lifecycle.checkAndRenewCertificates({
      renewalWindowDays: req.renewalWindowDays,
      expectedCnameTargets: req.expectedCnameTargets,
      approvedIngressIps: req.approvedIngressIps
    });

    for (const updated of checkResult.updatedDomains) {
      await domainRepo.saveDomainState(updated, {
        actorId,
        authorizationDecision,
        correlationId,
        principal
      });
      await domainRepo.appendAuditEvent(
        {
          bindingId: updated.bindingId,
          tenantId: updated.tenantId,
          hostname: updated.hostname,
          action: updated.tlsStatus === 'active' ? 'certificate_renewed_verified' : 'certificate_renewal_failed',
          actorId,
          reason: `Certificate expiry check updated tlsStatus='${updated.tlsStatus}'.`,
          authorizationDecision,
          correlationId,
          occurredAt: new Date().toISOString(),
          details: { tlsStatus: updated.tlsStatus, tlsExpiresAt: updated.tlsExpiresAt }
        },
        principal
      );
    }

    await domainRepo.saveExecutionCheckpoint(
      {
        checkpointId: randomUUID(),
        idempotencyKey,
        correlationId,
        tenantId: req.tenantId || 'platform',
        schoolId: req.schoolId ?? null,
        hostname: targetHostname,
        operation: req.operation,
        stage: 'COMPLETED',
        actorId,
        authorizationDecision,
        resultSummary: {
          checkedCount: checkResult.checkedCount,
          updatedHostnames: checkResult.updatedDomains.map((d) => d.hostname)
        },
        updatedAt: new Date().toISOString()
      },
      principal
    );

    return {
      jobName: 'curriculum-domain-manager',
      executionId: config.executionId,
      correlationId,
      serviceAccount: config.serviceAccount,
      operation: req.operation,
      tenantId: req.tenantId || 'platform',
      persistenceBackend: domainRepo.storageBackend,
      certificateCheck: {
        checkedCount: checkResult.checkedCount,
        alerts: checkResult.alerts,
        updatedHostnames: checkResult.updatedDomains.map((d) => d.hostname)
      }
    };
  } finally {
    if (closePostgres) {
      await closePostgres();
    }
  }
}

export async function runDomainManagerJobFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  deps: DomainManagerJobDependencies = {}
): Promise<DomainManagerJobResult> {
  const req = parseJsonEnv<DomainManagerJobRequest & Record<string, unknown>>(
    env,
    'DOMAIN_MANAGER_REQUEST_JSON',
    SPECIALIST_JOB_CONTRACTS['domain-manager'].jobName
  );
  return executeDomainManagerJob(req, env, deps);
}

/** Exported contract validator for tests & governance checks. */
export function runDomainManagerJobContract(envelope: SpecialistJobExecutionEnvelope) {
  return validateSpecialistJobExecutionEnvelope(envelope).contract;
}

function isCliEntrypoint(): boolean {
  const entry = process.argv[1] || '';
  return (
    entry.endsWith('curriculum-domain-manager.cjs') ||
    entry.endsWith('apps/jobs/domain-manager/index.ts') ||
    entry.endsWith('apps/jobs/domain-manager/index.js')
  );
}

if (isCliEntrypoint()) {
  void runInfraJobCli('curriculum-domain-manager', async (logger) => {
    return runDomainManagerJobFromEnv(process.env, { logger });
  });
}
