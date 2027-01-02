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
  resolveAuthoritativeDnsZone,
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
  verifyOrchestrationPayloadBinding
} from '../../../server/csiime/jobOrchestrationContracts';
import {
  DomainOwnershipConflictError,
  PostgresDomainLifecycleRepository,
  type AuthoritativeWorkloadPlacementRecord,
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
  readonly expectedServiceAccount?: string;
  readonly provisioningRequestId?: string;
  readonly idempotencyKey?: string;
  readonly operation: DomainManagerOperation;
  readonly correlationId?: string;
  readonly tenantId: string;
  readonly schoolId?: string;
  readonly applicationInstanceId?: string;
  readonly placementId?: string;
  readonly authorizationDecision?: string;
  readonly piamDecisionId?: string | null;
  readonly piamEvidenceReference?: string | null;
  readonly piamEvidenceHash?: string | null;
  readonly authorizationMode?: 'automated_piam' | 'human_approval_piam';
  readonly piamApprovalId?: string | null;
  readonly approverIdentity?: string | null;
  readonly principalAuthenticated?: boolean;
  readonly principalMfaVerified?: boolean;
  readonly actorRole?: string;
  readonly payloadBindingDigest?: string | null;
  readonly allowExplicitReclaim?: boolean;
  // execute_dns_provisioning
  readonly domainName?: string;
  readonly dnsZoneDomain?: string;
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

export function validateDomainManagerRequest(
  req: DomainManagerJobRequest,
  expectedServiceAccount?: string
): void {
  if (!req || typeof req !== 'object') {
    throw new InfraJobRuntimeError('JOB_REQUEST_INVALID', 'Domain Manager request must be an object.', 2);
  }
  if (req.workload && req.workload.trim() !== 'curriculum-domain-manager') {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      `Cross-job payload substitution blocked: payload workload '${req.workload}' does not match 'curriculum-domain-manager'.`,
      3
    );
  }
  if (
    expectedServiceAccount &&
    req.expectedServiceAccount &&
    req.expectedServiceAccount.trim().toLowerCase() !== expectedServiceAccount.trim().toLowerCase()
  ) {
    throw new InfraJobRuntimeError(
      'JOB_IDENTITY_MISMATCH',
      `Payload expectedServiceAccount '${req.expectedServiceAccount}' does not match runtime service account '${expectedServiceAccount}'.`,
      2
    );
  }
  if (req.principalAuthenticated === false) {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      'Unauthenticated principal is prohibited from executing curriculum-domain-manager mutations.',
      3
    );
  }
  if (req.principalMfaVerified === false) {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      'Verified MFA assurance is required for curriculum-domain-manager mutations.',
      3
    );
  }
  if (req.payloadBindingDigest && expectedServiceAccount) {
    const boundHost = (req.domainName ?? req.hostname ?? '').trim().toLowerCase();
    try {
      verifyOrchestrationPayloadBinding({
        expectedWorkload: 'curriculum-domain-manager',
        expectedServiceAccount,
        payload: req,
        targetBinding: `${req.tenantId}:${req.schoolId ?? ''}:${boundHost}`
      });
    } catch (err: unknown) {
      throw new InfraJobRuntimeError(
        'JOB_AUTHORIZATION_DENIED',
        err instanceof Error ? err.message : 'Orchestration payload binding verification failed.',
        3
      );
    }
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

  // Reject untrusted caller-supplied routing targets (targetServiceUrl/targetServiceName/targetProjectId/deploymentModel
  // MUST ALWAYS be derived from authoritative control-plane placement records, never caller input!)
  const rawReq = req as unknown as Record<string, unknown>;
  for (const forbiddenField of ['targetServiceUrl', 'targetServiceName', 'targetProjectId', 'deploymentModel']) {
    if (rawReq[forbiddenField] !== undefined && rawReq[forbiddenField] !== null) {
      throw new InfraJobRuntimeError(
        'JOB_AUTHORIZATION_DENIED',
        `UNTRUSTED_PLACEMENT_OVERRIDE_BLOCKED: Caller cannot supply '${forbiddenField}'; workload placement and route target must come from authoritative control-plane records.`,
        3
      );
    }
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
  report: DnsExecutionReport,
  placement: AuthoritativeWorkloadPlacementRecord | null
): ManagedDomainState {
  const cleanHost = (req.domainName ?? req.hostname ?? '').trim().toLowerCase();
  const txtName = req.ownershipTxtName?.trim() || `_curriculumserver-verify.${cleanHost}`;
  const txtValue = req.ownershipTxtValue?.trim() || '';
  const dnsVerified =
    report.publicDnsObservedState === 'propagated' &&
    report.destinationVerificationState === 'verified';
  const evidence = report.publicVerificationEvidence ?? null;
  const resolvedZone = report.dnsZoneDomain || resolveAuthoritativeDnsZone(cleanHost, req.dnsZoneDomain).zoneDomain;
  const isPlatformSubdomain = cleanHost.endsWith('.curriculumflow.com.ng');
  return {
    bindingId: randomUUID(),
    tenantId: req.tenantId.trim(),
    schoolId: placement?.schoolId ?? req.schoolId?.trim() ?? req.tenantId.trim(),
    applicationInstanceId: placement?.applicationInstanceId ?? req.applicationInstanceId?.trim() ?? `app-${req.tenantId.trim()}`,
    placementId: placement?.placementId ?? req.placementId?.trim() ?? `plc-${req.tenantId.trim()}`,
    hostname: cleanHost,
    routeType: isPlatformSubdomain ? 'tenant_subdomain' : 'custom_domain',
    registrarProvider: req.provider ?? 'external_dns',
    dnsZoneDomain: resolvedZone,
    deploymentModel: placement?.deploymentModel ?? 'shared_multitenant',
    targetServiceName: placement?.targetServiceName ?? 'curriculum-flow',
    targetServiceUrl: placement?.targetServiceUrl ?? `https://${cleanHost}`,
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

  validateDomainManagerRequest(req, config.serviceAccount);

  if (config.isProduction && !req.authorizationDecision?.trim() && !req.piamDecisionId?.trim()) {
    throw new InfraJobRuntimeError(
      'JOB_AUTHORIZATION_DENIED',
      'Production curriculum-domain-manager execution requires a verified authorizationDecision or piamDecisionId.',
      3
    );
  }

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

    // Pre-mutation authoritative tenant/school ownership check BEFORE ANY DNS or DB mutation!
    const assertPreMutationOwnership = async (hostnameToCheck: string): Promise<ManagedDomainState | null> => {
      const existing = await domainRepo.getDomainStateByHostname(hostnameToCheck, principal);
      if (!existing) return null;

      const requestedTenant = req.tenantId.trim();
      const requestedSchool = (req.schoolId ?? '').trim();
      const isActiveOrLocked =
        existing.status !== 'released' && existing.status !== 'failed';

      if (isActiveOrLocked) {
        if (existing.tenantId.trim() !== requestedTenant) {
          throw new InfraJobRuntimeError(
            'JOB_AUTHORIZATION_DENIED',
            `DOMAIN_OWNERSHIP_CONFLICT: Hostname '${hostnameToCheck}' belongs to tenant '${existing.tenantId}' and cannot be mutated or taken over by tenant '${requestedTenant}'.`,
            3
          );
        }
        if (
          requestedSchool &&
          existing.schoolId &&
          existing.schoolId.trim() !== requestedSchool
        ) {
          throw new InfraJobRuntimeError(
            'JOB_AUTHORIZATION_DENIED',
            `DOMAIN_SCHOOL_OWNERSHIP_CONFLICT: Hostname '${hostnameToCheck}' belongs to school '${existing.schoolId}' and cannot be mutated by school '${requestedSchool}'.`,
            3
          );
        }
      } else if (existing.status === 'released' && existing.tenantId.trim() !== requestedTenant) {
        const reclaimMs = existing.reclaimEligibleAfter
          ? Date.parse(existing.reclaimEligibleAfter)
          : NaN;
        if (Number.isFinite(reclaimMs) && reclaimMs > Date.now()) {
          throw new InfraJobRuntimeError(
            'JOB_AUTHORIZATION_DENIED',
            `DOMAIN_RECLAIM_COOLDOWN_ACTIVE: Released hostname '${hostnameToCheck}' is in reclaim cooldown until ${existing.reclaimEligibleAfter}.`,
            3
          );
        }
        if (req.allowExplicitReclaim !== true) {
          throw new InfraJobRuntimeError(
            'JOB_AUTHORIZATION_DENIED',
            `DOMAIN_RECLAIM_AUTHORIZATION_REQUIRED: Reclaiming released hostname '${hostnameToCheck}' from tenant '${existing.tenantId}' requires allowExplicitReclaim=true.`,
            3
          );
        }
      }
      return existing;
    };

    const resolvePlacementForTenant = async (
      existingDomain: ManagedDomainState | null
    ): Promise<AuthoritativeWorkloadPlacementRecord | null> => {
      if (!domainRepo.resolveAuthoritativePlacement) {
        return null;
      }
      const placement = await domainRepo.resolveAuthoritativePlacement(
        {
          tenantId: req.tenantId.trim(),
          schoolId: req.schoolId ?? existingDomain?.schoolId ?? null,
          applicationInstanceId: req.applicationInstanceId ?? existingDomain?.applicationInstanceId ?? null,
          placementId: req.placementId ?? null
        },
        principal
      );
      if (!placement && (config.isProduction || req.placementId)) {
        throw new InfraJobRuntimeError(
          'JOB_AUTHORIZATION_DENIED',
          `AUTHORITATIVE_PLACEMENT_NOT_FOUND: No active authoritative workload placement found in control_plane.cs_iime_workload_placements for tenant '${req.tenantId}'` +
            `${req.placementId ? ` (requested placementId='${req.placementId}')` : ''}. Refusing to default to hardcoded shared_multitenant placement.`,
          3
        );
      }
      return placement;
    };

    const persistDomainOutcomeAtomically = async (input: {
      state: ManagedDomainState;
      auditAction: string;
      auditActorId: string;
      auditReason: string;
      auditDetails?: Record<string, unknown>;
      checkpointStage: 'COMPLETED' | 'FAILED';
      checkpointSummary: Record<string, unknown>;
      authoritativePlacement?: AuthoritativeWorkloadPlacementRecord | null;
    }): Promise<void> => {
      const occurredAt = new Date().toISOString();
      const auditEvent = {
        bindingId: input.state.bindingId,
        tenantId: input.state.tenantId,
        hostname: input.state.hostname,
        action: input.auditAction,
        actorId: input.auditActorId,
        reason: input.auditReason,
        authorizationDecision,
        correlationId,
        occurredAt,
        idempotencyKey,
        details: input.auditDetails
      };
      const checkpoint = {
        checkpointId: randomUUID(),
        idempotencyKey,
        correlationId,
        tenantId: input.state.tenantId,
        schoolId: req.schoolId ?? null,
        hostname: input.state.hostname,
        operation: req.operation,
        stage: input.checkpointStage,
        actorId,
        authorizationDecision,
        resultSummary: input.checkpointSummary,
        updatedAt: occurredAt
      };
      const saveOpts = {
        actorId,
        authorizationDecision,
        correlationId,
        principal,
        allowExplicitReclaim: Boolean(req.allowExplicitReclaim),
        authoritativePlacement: input.authoritativePlacement ?? null
      };

      try {
        if (domainRepo.saveDomainStateWithAuditAndCheckpoint) {
          await domainRepo.saveDomainStateWithAuditAndCheckpoint({
            state: input.state,
            auditEvent,
            checkpoint,
            options: saveOpts
          });
        } else {
          await domainRepo.saveDomainState(input.state, saveOpts);
          await domainRepo.appendAuditEvent(auditEvent, principal);
          await domainRepo.saveExecutionCheckpoint(checkpoint, principal);
        }
      } catch (err: unknown) {
        if (err instanceof DomainOwnershipConflictError) {
          throw new InfraJobRuntimeError('JOB_AUTHORIZATION_DENIED', `${err.code}: ${err.message}`, 3);
        }
        throw err;
      }
    };

    if (req.operation === 'execute_dns_provisioning') {
      // Enforce authoritative tenant/school ownership BEFORE mutating external DNS!
      const existingBeforeDns = await assertPreMutationOwnership(targetHostname);
      const authoritativePlacement = await resolvePlacementForTenant(existingBeforeDns);

      const dnsService = new DnsExecutionService(adapters, { verificationService: verifier });
      const report = await dnsService.executeDnsProvisioning({
        domainName: req.domainName!.trim().toLowerCase(),
        dnsZoneDomain: req.dnsZoneDomain,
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

      // Persist durable domain registration + DNS execution records + audit event + route sync atomically
      const persistedState: ManagedDomainState =
        existingBeforeDns && existingBeforeDns.status !== 'released'
          ? {
              ...existingBeforeDns,
              dnsZoneDomain: report.dnsZoneDomain,
              applicationInstanceId: authoritativePlacement?.applicationInstanceId ?? existingBeforeDns.applicationInstanceId,
              placementId: authoritativePlacement?.placementId ?? existingBeforeDns.placementId,
              deploymentModel: authoritativePlacement?.deploymentModel ?? existingBeforeDns.deploymentModel,
              targetServiceName: authoritativePlacement?.targetServiceName ?? existingBeforeDns.targetServiceName,
              targetServiceUrl: authoritativePlacement?.targetServiceUrl ?? existingBeforeDns.targetServiceUrl,
              status: dnsVerified ? 'verified_active' : existingBeforeDns.status,
              tlsStatus: evidence?.tlsVerified ? 'active' : existingBeforeDns.tlsStatus,
              tlsExpiresAt: evidence?.tls.validTo ?? existingBeforeDns.tlsExpiresAt,
              lastVerificationEvidence: evidence ?? existingBeforeDns.lastVerificationEvidence,
              workflowDnsRecords: (req.desiredRecords ?? []).map((r) => ({
                hostName: r.hostName,
                recordType: r.recordType,
                recordValue: r.recordValue,
                workflowOwned: true
              }))
            }
          : buildSeededDomainStateFromDns(req, report, authoritativePlacement);

      const dnsFailed =
        report.providerExecutionState === 'conflict_blocked' ||
        report.providerExecutionState === 'failed';

      await persistDomainOutcomeAtomically({
        state: persistedState,
        auditAction: 'dns_provisioning_executed',
        auditActorId: actorId,
        auditReason: `DNS provisioning completed (provider=${report.providerExecutionState}, zone=${report.dnsZoneDomain}, publicDns=${report.publicDnsObservedState}).`,
        auditDetails: {
          provider: req.provider,
          dnsZoneDomain: report.dnsZoneDomain,
          deploymentModel: persistedState.deploymentModel,
          targetServiceName: persistedState.targetServiceName,
          providerExecutionState: report.providerExecutionState,
          publicDnsObservedState: report.publicDnsObservedState,
          destinationVerificationState: report.destinationVerificationState,
          recordCount: req.desiredRecords?.length ?? 0
        },
        checkpointStage: dnsFailed ? 'FAILED' : 'COMPLETED',
        checkpointSummary: {
          providerExecutionState: report.providerExecutionState,
          publicDnsObservedState: report.publicDnsObservedState,
          destinationVerificationState: report.destinationVerificationState,
          errorCode: report.errorCode ?? null,
          conflictCount: report.conflicts.length
        },
        authoritativePlacement
      });

      if (dnsFailed) {
        const failureReason =
          report.errorMessage ||
          report.conflicts.map((c) => c.reason).join('; ') ||
          `providerExecutionState=${report.providerExecutionState}`;
        throw new InfraJobRuntimeError(
          'JOB_EXECUTION_FAILED',
          `DNS provisioning for '${req.domainName}' failed (${report.providerExecutionState}): ${failureReason}.`,
          1,
          { providerExecutionState: report.providerExecutionState }
        );
      }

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
      // Enforce authoritative tenant/school ownership BEFORE verification write!
      const existingBeforeVerify = await assertPreMutationOwnership(targetHostname);
      const authoritativePlacement = await resolvePlacementForTenant(existingBeforeVerify);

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
      const resolvedZone = resolveAuthoritativeDnsZone(
        targetHostname,
        req.dnsZoneDomain ?? existingBeforeVerify?.dnsZoneDomain
      ).zoneDomain;
      const isPlatformSubdomain = targetHostname.endsWith('.curriculumflow.com.ng');
      const updatedState: ManagedDomainState =
        existingBeforeVerify && existingBeforeVerify.status !== 'released'
          ? {
              ...existingBeforeVerify,
              dnsZoneDomain: resolvedZone,
              applicationInstanceId: authoritativePlacement?.applicationInstanceId ?? existingBeforeVerify.applicationInstanceId,
              placementId: authoritativePlacement?.placementId ?? existingBeforeVerify.placementId,
              deploymentModel: authoritativePlacement?.deploymentModel ?? existingBeforeVerify.deploymentModel,
              targetServiceName: authoritativePlacement?.targetServiceName ?? existingBeforeVerify.targetServiceName,
              targetServiceUrl: authoritativePlacement?.targetServiceUrl ?? existingBeforeVerify.targetServiceUrl,
              status: isVerified ? 'verified_active' : existingBeforeVerify.status,
              tlsStatus: evidence.tlsVerified ? 'active' : existingBeforeVerify.tlsStatus,
              tlsExpiresAt: evidence.tls.validTo ?? existingBeforeVerify.tlsExpiresAt,
              lastVerificationEvidence: evidence
            }
          : {
              bindingId: randomUUID(),
              tenantId: req.tenantId.trim(),
              schoolId: authoritativePlacement?.schoolId ?? req.schoolId?.trim() ?? req.tenantId.trim(),
              applicationInstanceId:
                authoritativePlacement?.applicationInstanceId ??
                req.applicationInstanceId?.trim() ??
                `app-${req.tenantId.trim()}`,
              placementId:
                authoritativePlacement?.placementId ??
                req.placementId?.trim() ??
                `plc-${req.tenantId.trim()}`,
              hostname: targetHostname,
              dnsZoneDomain: resolvedZone,
              routeType: isPlatformSubdomain ? 'tenant_subdomain' : 'custom_domain',
              registrarProvider: req.provider ?? 'external_dns',
              deploymentModel: authoritativePlacement?.deploymentModel ?? 'shared_multitenant',
              targetServiceName: authoritativePlacement?.targetServiceName ?? 'curriculum-flow',
              targetServiceUrl: authoritativePlacement?.targetServiceUrl ?? `https://${targetHostname}`,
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

      await persistDomainOutcomeAtomically({
        state: updatedState,
        auditAction: isVerified ? 'domain_verified' : 'domain_verification_failed',
        auditActorId: actorId,
        auditReason: isVerified
          ? 'Independent backend domain verification passed.'
          : `Domain verification failed: ${evidence.failureCodes.join(', ')}`,
        auditDetails: {
          evidenceHash: evidence.evidenceHash,
          failureCodes: evidence.failureCodes,
          deploymentModel: updatedState.deploymentModel,
          targetServiceName: updatedState.targetServiceName,
          routeSynced: Boolean(isVerified && authoritativePlacement)
        },
        checkpointStage: isVerified ? 'COMPLETED' : 'FAILED',
        checkpointSummary: isVerified
          ? { evidenceHash: evidence.evidenceHash, targetServiceName: updatedState.targetServiceName }
          : { failureCodes: evidence.failureCodes },
        authoritativePlacement
      });

      if (!isVerified) {
        throw new InfraJobRuntimeError(
          'JOB_EXECUTION_FAILED',
          `Domain verification failed for '${req.hostname}': ${evidence.failureCodes.join(', ') || evidence.errors.join('; ')}.`,
          1,
          { failureCodes: evidence.failureCodes }
        );
      }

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
      await assertPreMutationOwnership(targetHostname);
      const state = await lifecycle.suspendDomain({
        hostname: req.hostname!,
        tenantId: req.tenantId.trim(),
        actorId: req.actorId!,
        reason: req.reason!
      });
      await persistDomainOutcomeAtomically({
        state,
        auditAction: 'domain_suspended',
        auditActorId: req.actorId!,
        auditReason: req.reason!,
        checkpointStage: 'COMPLETED',
        checkpointSummary: { status: state.status }
      });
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
      await assertPreMutationOwnership(targetHostname);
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
      await persistDomainOutcomeAtomically({
        state: released.state,
        auditAction: 'domain_released',
        auditActorId: req.actorId!,
        auditReason: req.reason!,
        auditDetails: {
          deletedWorkflowRecordsCount: released.deletedWorkflowDnsRecords.length,
          reclaimEligibleAfter: released.state.reclaimEligibleAfter
        },
        checkpointStage: 'COMPLETED',
        checkpointSummary: { status: released.state.status }
      });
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
