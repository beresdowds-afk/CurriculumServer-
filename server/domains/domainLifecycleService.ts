/**
 * Domain Lifecycle, Suspension, Secure Release, Certificate Expiry Monitoring
 * & School Provisioning Domain Adapter
 *
 * Covers Remediations F & G:
 *  1. Automated Domain Suspension:
 *       - Marks CS-TAME route immediately inactive (`domainSuspended: true`, `instanceActive: false`)
 *       - Preserves domain ownership & historical verification evidence
 *       - Records actor, reason, timestamp, and correlationId
 *       - Never deletes unrelated DNS records
 *  2. Secure Domain Release:
 *       - Verifies tenant & instance ownership
 *       - Blocks release if domain is active on another instance
 *       - Deletes ONLY workflow-owned DNS records when authorized DNS adapter is available
 *       - Never removes unrelated zone records (MX, SPF, DMARC, external TXT/A/CNAME)
 *       - Marks CS-TAME route inactive and enforces reclaim cooldown + fresh ownership verification
 *       - Preserves full audit trail
 *  3. Certificate Expiry Monitoring & Verified Renewal:
 *       - Detects certificates expiring within threshold or already expired
 *       - Triggers renewal provider hook when configured
 *       - Requires independent `TrustedDomainVerificationService` verification before keeping active
 *       - Emits structured operational alerts on failure without fabricating success
 *  4. School Provisioning Domain Adapter (`createSchoolDomainProvisioningAdapter`):
 *       - Integrates directly into `FeatureProvisioningOrchestrator`'s durable lifecycle
 *       - Allocates platform subdomain (`{slug}.curriculumflow.com.ng`) or custom domain
 *       - Executes DNS records via `DnsExecutionService`
 *       - Independently verifies DNS ownership + destination + TLS + HTTPS health
 *       - Registers authoritative CS-TAME route on success
 *       - Never destroys existing school runtime/DB/storage on DNS/TLS failure
 */

import { randomBytes, randomUUID } from 'node:crypto';
import type { CsTameDeploymentModel, CsTameRouteRegistryEntry } from '../../packages/shared-types/src/cstame';
import type { CsTameApplicationRouter } from '../cstame/applicationRouter';
import type {
  CloudBuildDeploymentEvidence,
  DomainProvisioningEvidence,
  SchoolProvisioningOperationState
} from '../provisioning/schoolProvisioningLifecycle';
import {
  DnsExecutionService,
  resolveAuthoritativeDnsZone,
  type DesiredDnsRecord
} from './dnsExecutionService';
import {
  normalizeAndValidateHostname,
  TrustedDomainVerificationService,
  validatePlatformSchoolSubdomain,
  type TrustedDomainVerificationEvidence
} from './domainVerificationService';
import type {
  DnsRecordType,
  DomainRegistrarAdapter,
  RegistrarProviderId
} from './registrarAdapters';

export interface WorkflowOwnedDnsRecord {
  readonly hostName: string;
  readonly recordType: DnsRecordType;
  readonly recordValue: string;
  readonly providerRecordId?: string;
  readonly workflowOwned: boolean;
}

export interface ManagedDomainState {
  readonly bindingId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly placementId: string;
  readonly hostname: string;
  readonly dnsZoneDomain?: string;
  readonly routeType: 'tenant_subdomain' | 'custom_domain';
  readonly registrarProvider: RegistrarProviderId;
  readonly deploymentModel: CsTameDeploymentModel;
  readonly targetServiceName: string;
  readonly targetServiceUrl: string;
  readonly ownershipTxtName: string;
  readonly ownershipTxtValue: string;
  readonly status: 'pending_verification' | 'verified_active' | 'suspended' | 'released' | 'failed';
  readonly tlsStatus: 'pending' | 'active' | 'expiring_soon' | 'expired' | 'failed' | 'revoked';
  readonly tlsExpiresAt: string | null;
  readonly lastVerificationEvidence: TrustedDomainVerificationEvidence | null;
  readonly workflowDnsRecords: readonly WorkflowOwnedDnsRecord[];
  readonly suspendedBy: string | null;
  readonly suspendedReason: string | null;
  readonly suspendedAt: string | null;
  readonly releasedAt: string | null;
  readonly reclaimEligibleAfter: string | null;
  readonly auditTrail: DomainLifecycleAuditEntry[];
}

export interface DomainLifecycleAuditEntry {
  readonly eventId: string;
  readonly action:
    | 'domain_suspended'
    | 'domain_released'
    | 'domain_reclaim_blocked'
    | 'domain_reclaimed_fresh_verification'
    | 'certificate_renewal_checked'
    | 'certificate_renewal_triggered'
    | 'certificate_renewed_verified'
    | 'certificate_renewal_failed';
  readonly actorId: string;
  readonly reason: string;
  readonly occurredAt: string;
  readonly details: Record<string, unknown>;
}

export interface CertificateRenewalAlert {
  readonly alertCode: 'CERT_EXPIRING_SOON' | 'CERT_EXPIRED' | 'CERT_RENEWAL_FAILED' | 'CERT_RENEWED_VERIFIED';
  readonly severity: 'info' | 'warning' | 'critical';
  readonly hostname: string;
  readonly tenantId: string;
  readonly daysRemaining: number | null;
  readonly message: string;
  readonly occurredAt: string;
}

export interface CertificateRenewalTrigger {
  triggerRenewal(input: {
    hostname: string;
    tenantId: string;
    placementId: string;
  }): Promise<{ initiated: boolean; providerOperationId?: string; error?: string }>;
}

export class DomainLifecycleError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'DomainLifecycleError';
  }
}

export class DomainLifecycleService {
  private readonly domainsByHostname = new Map<string, ManagedDomainState>();
  private readonly historicalAuditByHostname = new Map<string, DomainLifecycleAuditEntry[]>();

  constructor(
    private readonly dependencies: {
      router: CsTameApplicationRouter;
      verifier: TrustedDomainVerificationService;
      registrarAdapters?: Partial<Record<RegistrarProviderId, DomainRegistrarAdapter>>;
      renewalTrigger?: CertificateRenewalTrigger;
      reclaimCooldownMs?: number;
      now?: () => Date;
    }
  ) {}

  private now(): Date {
    return this.dependencies.now ? this.dependencies.now() : new Date();
  }

  registerManagedDomain(state: ManagedDomainState): void {
    const clean = state.hostname.trim().toLowerCase();
    this.domainsByHostname.set(clean, { ...state, hostname: clean });
  }

  getManagedDomain(hostname: string): ManagedDomainState | null {
    return this.domainsByHostname.get(hostname.trim().toLowerCase()) ?? null;
  }

  getHistoricalAudit(hostname: string): readonly DomainLifecycleAuditEntry[] {
    return this.historicalAuditByHostname.get(hostname.trim().toLowerCase()) ?? [];
  }

  private pushAudit(state: ManagedDomainState, entry: DomainLifecycleAuditEntry): DomainLifecycleAuditEntry[] {
    const next = [...state.auditTrail, entry];
    const hist = this.historicalAuditByHostname.get(state.hostname) ?? [];
    this.historicalAuditByHostname.set(state.hostname, [...hist, entry]);
    return next;
  }

  private syncRoute(state: ManagedDomainState): void {
    const isActive = state.status === 'verified_active' && state.tlsStatus === 'active';
    const routeEntry: CsTameRouteRegistryEntry = {
      hostname: state.hostname,
      routeType: state.routeType,
      tenantId: state.tenantId,
      schoolId: state.schoolId,
      applicationInstanceId: state.applicationInstanceId,
      placementId: state.placementId,
      deploymentModel: state.deploymentModel,
      targetApplication: 'school_instance',
      targetServiceName: state.targetServiceName,
      targetServiceUrl: state.targetServiceUrl,
      domainVerified: state.status === 'verified_active' || state.status === 'suspended',
      tlsVerified: state.tlsStatus === 'active' || state.tlsStatus === 'expiring_soon',
      instanceActive: isActive,
      tenantSuspended: false,
      domainSuspended: state.status === 'suspended',
      bindingStatus: state.status
    };
    this.dependencies.router.registerRoute(routeEntry);
  }

  /**
   * Automated Domain Suspension:
   * - Immediately deactivates routing via CS-TAME (`domainSuspended: true`, `instanceActive: false`)
   * - Preserves ownership record and all historical verification evidence
   * - Records actor and reason
   * - Does NOT delete any DNS records
   */
  async suspendDomain(input: {
    hostname: string;
    tenantId: string;
    actorId: string;
    reason: string;
  }): Promise<ManagedDomainState> {
    const clean = input.hostname.trim().toLowerCase();
    const current = this.domainsByHostname.get(clean);
    if (!current) {
      throw new DomainLifecycleError('DOMAIN_NOT_FOUND', `Domain '${clean}' is not registered.`, 404);
    }
    if (current.tenantId !== input.tenantId) {
      throw new DomainLifecycleError('TENANT_OWNERSHIP_MISMATCH', `Tenant '${input.tenantId}' does not own '${clean}'.`, 403);
    }
    if (current.status === 'released') {
      throw new DomainLifecycleError('DOMAIN_ALREADY_RELEASED', `Domain '${clean}' is already released.`, 409);
    }
    if (input.reason.trim().length < 3) {
      throw new DomainLifecycleError('REASON_REQUIRED', 'Suspension reason (>= 3 characters) is required.', 400);
    }

    const nowIso = this.now().toISOString();
    const auditEntry: DomainLifecycleAuditEntry = {
      eventId: randomUUID(),
      action: 'domain_suspended',
      actorId: input.actorId,
      reason: input.reason.trim(),
      occurredAt: nowIso,
      details: {
        previousStatus: current.status,
        preservedEvidenceHash: current.lastVerificationEvidence?.evidenceHash ?? null,
        dnsRecordsDeleted: 0
      }
    };

    const updated: ManagedDomainState = {
      ...current,
      status: 'suspended',
      suspendedBy: input.actorId,
      suspendedReason: input.reason.trim(),
      suspendedAt: nowIso,
      auditTrail: this.pushAudit(current, auditEntry)
    };
    this.domainsByHostname.set(clean, updated);
    this.syncRoute(updated);
    return updated;
  }

  /**
   * Secure Domain Release:
   * - Verifies tenant & instance ownership
   * - Blocks release if bound to a different application instance
   * - Deletes ONLY workflow-owned DNS records when authorized DNS provider adapter exists
   * - Leaves all unrelated records untouched
   * - Deactivates route immediately and enforces cooldown + fresh verification for any future claim
   */
  async releaseDomain(input: {
    hostname: string;
    tenantId: string;
    applicationInstanceId: string;
    actorId: string;
    reason: string;
    authorizeDnsCleanup?: boolean;
  }): Promise<{
    state: ManagedDomainState;
    deletedWorkflowDnsRecords: readonly WorkflowOwnedDnsRecord[];
    skippedNonWorkflowRecordsCount: number;
  }> {
    const clean = input.hostname.trim().toLowerCase();
    const current = this.domainsByHostname.get(clean);
    if (!current) {
      throw new DomainLifecycleError('DOMAIN_NOT_FOUND', `Domain '${clean}' is not registered.`, 404);
    }
    if (current.tenantId !== input.tenantId) {
      throw new DomainLifecycleError('TENANT_OWNERSHIP_MISMATCH', `Tenant '${input.tenantId}' does not own '${clean}'.`, 403);
    }
    if (current.applicationInstanceId !== input.applicationInstanceId) {
      throw new DomainLifecycleError(
        'DOMAIN_BOUND_TO_DIFFERENT_INSTANCE',
        `Domain '${clean}' is bound to instance '${current.applicationInstanceId}', not '${input.applicationInstanceId}'.`,
        409
      );
    }
    if (current.status === 'released') {
      throw new DomainLifecycleError('DOMAIN_ALREADY_RELEASED', `Domain '${clean}' is already released.`, 409);
    }
    if (input.reason.trim().length < 3) {
      throw new DomainLifecycleError('REASON_REQUIRED', 'Release reason (>= 3 characters) is required.', 400);
    }

    const deletedWorkflowDnsRecords: WorkflowOwnedDnsRecord[] = [];
    let skippedNonWorkflowRecordsCount = 0;

    if (input.authorizeDnsCleanup !== false && current.registrarProvider !== 'external_dns') {
      const adapter = this.dependencies.registrarAdapters?.[current.registrarProvider];
      if (adapter?.deleteDnsRecord && adapter.capabilities.dnsZoneWrite) {
        for (const rec of current.workflowDnsRecords) {
          if (!rec.workflowOwned) {
            skippedNonWorkflowRecordsCount += 1;
            continue;
          }
          const resolvedZone = resolveAuthoritativeDnsZone(clean, current.dnsZoneDomain).zoneDomain;
          const res = await adapter.deleteDnsRecord({
            domainName: resolvedZone,
            hostName: rec.hostName,
            recordType: rec.recordType,
            recordValue: rec.recordValue,
            providerRecordId: rec.providerRecordId
          });
          if (res.deleted) {
            deletedWorkflowDnsRecords.push(rec);
          }
        }
      }
    } else {
      skippedNonWorkflowRecordsCount = current.workflowDnsRecords.filter(r => !r.workflowOwned).length;
    }

    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    const cooldownMs = this.dependencies.reclaimCooldownMs ?? 24 * 60 * 60 * 1000;
    const reclaimEligibleAfter = new Date(nowDate.getTime() + cooldownMs).toISOString();

    const auditEntry: DomainLifecycleAuditEntry = {
      eventId: randomUUID(),
      action: 'domain_released',
      actorId: input.actorId,
      reason: input.reason.trim(),
      occurredAt: nowIso,
      details: {
        deletedWorkflowRecordsCount: deletedWorkflowDnsRecords.length,
        skippedNonWorkflowRecordsCount,
        reclaimEligibleAfter
      }
    };

    const updated: ManagedDomainState = {
      ...current,
      status: 'released',
      tlsStatus: 'revoked',
      releasedAt: nowIso,
      reclaimEligibleAfter,
      auditTrail: this.pushAudit(current, auditEntry)
    };
    this.domainsByHostname.set(clean, updated);
    this.syncRoute(updated);

    return {
      state: updated,
      deletedWorkflowDnsRecords,
      skippedNonWorkflowRecordsCount
    };
  }

  /**
   * Re-claiming a previously released domain by another tenant:
   * - Blocks unsafe immediate reassignment during cooldown window
   * - Requires brand new ownership TXT token (never reuses previous tenant's token or verification!)
   */
  claimReleasedDomainForNewTenant(input: {
    hostname: string;
    newTenantId: string;
    newSchoolId: string;
    newApplicationInstanceId: string;
    newPlacementId: string;
    targetServiceName: string;
    targetServiceUrl: string;
    deploymentModel: CsTameDeploymentModel;
    actorId: string;
  }): ManagedDomainState {
    const clean = input.hostname.trim().toLowerCase();
    const previous = this.domainsByHostname.get(clean);
    const nowDate = this.now();

    if (previous) {
      if (previous.status !== 'released') {
        throw new DomainLifecycleError(
          'DOMAIN_ALREADY_CLAIMED',
          `Domain '${clean}' is currently '${previous.status}' and cannot be claimed by another tenant.`,
          409
        );
      }
      if (previous.reclaimEligibleAfter && nowDate.getTime() < Date.parse(previous.reclaimEligibleAfter)) {
        const auditEntry: DomainLifecycleAuditEntry = {
          eventId: randomUUID(),
          action: 'domain_reclaim_blocked',
          actorId: input.actorId,
          reason: 'Reclaim cooldown active after release; fresh ownership verification required after cooldown.',
          occurredAt: nowDate.toISOString(),
          details: {
            attemptedTenantId: input.newTenantId,
            previousTenantId: previous.tenantId,
            reclaimEligibleAfter: previous.reclaimEligibleAfter
          }
        };
        this.pushAudit(previous, auditEntry);
        throw new DomainLifecycleError(
          'DOMAIN_RECLAIM_COOLDOWN_ACTIVE',
          `Domain '${clean}' was recently released and cannot be reassigned until ${previous.reclaimEligibleAfter}.`,
          409
        );
      }
    }

    const freshTxtValue = `curriculum-domain-verify=${randomBytes(24).toString('hex')}`;
    const freshState: ManagedDomainState = {
      bindingId: randomUUID(),
      tenantId: input.newTenantId,
      schoolId: input.newSchoolId,
      applicationInstanceId: input.newApplicationInstanceId,
      placementId: input.newPlacementId,
      hostname: clean,
      routeType: 'custom_domain',
      registrarProvider: 'external_dns',
      deploymentModel: input.deploymentModel,
      targetServiceName: input.targetServiceName,
      targetServiceUrl: input.targetServiceUrl,
      ownershipTxtName: `_curriculumserver-verify.${clean}`,
      ownershipTxtValue: freshTxtValue,
      status: 'pending_verification',
      tlsStatus: 'pending',
      tlsExpiresAt: null,
      lastVerificationEvidence: null,
      workflowDnsRecords: [],
      suspendedBy: null,
      suspendedReason: null,
      suspendedAt: null,
      releasedAt: null,
      reclaimEligibleAfter: null,
      auditTrail: [
        {
          eventId: randomUUID(),
          action: 'domain_reclaimed_fresh_verification',
          actorId: input.actorId,
          reason: 'Domain claimed after cooldown; fresh ownership verification and TLS verification required before activation.',
          occurredAt: nowDate.toISOString(),
          details: { previousTenantId: previous?.tenantId ?? null }
        }
      ]
    };

    this.domainsByHostname.set(clean, freshState);
    this.syncRoute(freshState);
    return freshState;
  }

  /**
   * Certificate Expiry Monitoring & Verified Renewal Orchestration:
   * - Detects expiring (<= renewalWindowDays) or expired certificates
   * - Triggers renewal hook when configured
   * - Re-verifies via independent backend TrustedDomainVerificationService before keeping active
   * - Emits failure alerts on failed renewal without ever assuming success
   */
  async checkAndRenewCertificates(options?: {
    renewalWindowDays?: number;
    expectedCnameTargets?: readonly string[];
    approvedIngressIps?: readonly string[];
  }): Promise<{
    checkedCount: number;
    alerts: readonly CertificateRenewalAlert[];
    updatedDomains: readonly ManagedDomainState[];
  }> {
    const renewalWindowDays = options?.renewalWindowDays ?? 30;
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const alerts: CertificateRenewalAlert[] = [];
    const updatedDomains: ManagedDomainState[] = [];
    let checkedCount = 0;

    for (const [hostname, current] of this.domainsByHostname.entries()) {
      if (current.status !== 'verified_active') continue;
      checkedCount += 1;

      const expiresMs = current.tlsExpiresAt ? Date.parse(current.tlsExpiresAt) : NaN;
      const daysRemaining = Number.isFinite(expiresMs)
        ? Math.floor((expiresMs - nowMs) / 86_400_000)
        : null;

      const isExpired = daysRemaining !== null && daysRemaining <= 0;
      const isExpiringSoon = daysRemaining !== null && daysRemaining > 0 && daysRemaining <= renewalWindowDays;

      if (!isExpired && !isExpiringSoon) continue;

      alerts.push({
        alertCode: isExpired ? 'CERT_EXPIRED' : 'CERT_EXPIRING_SOON',
        severity: isExpired ? 'critical' : 'warning',
        hostname,
        tenantId: current.tenantId,
        daysRemaining,
        message: isExpired
          ? `TLS certificate for '${hostname}' has expired (${daysRemaining} days remaining).`
          : `TLS certificate for '${hostname}' expires in ${daysRemaining} day(s) (threshold: ${renewalWindowDays} days).`,
        occurredAt: nowDate.toISOString()
      });

      // Attempt renewal if a renewal trigger is configured
      let renewalInitiated = false;
      let renewalError: string | null = null;
      if (this.dependencies.renewalTrigger) {
        const triggerRes = await this.dependencies.renewalTrigger.triggerRenewal({
          hostname,
          tenantId: current.tenantId,
          placementId: current.placementId
        });
        renewalInitiated = triggerRes.initiated;
        renewalError = triggerRes.error ?? null;
      }

      // Independently verify certificate state after renewal attempt (NEVER assume success!)
      const evidence = await this.dependencies.verifier.verifyDomain({
        hostname,
        requireOwnershipTxt: false,
        expectedCnameTargets: options?.expectedCnameTargets ?? ['ghs.googlehosted.com', 'curriculumflow.com.ng'],
        approvedIngressIps: options?.approvedIngressIps,
        requireHttpsHealthCheck: false,
        now: nowDate
      });

      const renewedDaysRemaining = evidence.tls.daysRemaining;
      const renewedValid =
        evidence.tlsVerified &&
        !evidence.tls.expired &&
        !evidence.tls.revoked &&
        (renewedDaysRemaining === null || renewedDaysRemaining > renewalWindowDays);

      if (renewedValid) {
        const auditEntry: DomainLifecycleAuditEntry = {
          eventId: randomUUID(),
          action: 'certificate_renewed_verified',
          actorId: 'system:cert-renewal-monitor',
          reason: 'Renewed certificate independently verified via trusted backend TLS probe.',
          occurredAt: nowDate.toISOString(),
          details: {
            evidenceHash: evidence.evidenceHash,
            validTo: evidence.tls.validTo,
            issuer: evidence.tls.issuer,
            fingerprint256: evidence.tls.fingerprint256
          }
        };
        const updated: ManagedDomainState = {
          ...current,
          tlsStatus: 'active',
          tlsExpiresAt: evidence.tls.validTo,
          lastVerificationEvidence: evidence,
          auditTrail: this.pushAudit(current, auditEntry)
        };
        this.domainsByHostname.set(hostname, updated);
        this.syncRoute(updated);
        updatedDomains.push(updated);

        alerts.push({
          alertCode: 'CERT_RENEWED_VERIFIED',
          severity: 'info',
          hostname,
          tenantId: current.tenantId,
          daysRemaining: renewedDaysRemaining,
          message: `TLS certificate for '${hostname}' renewed and independently verified (valid until ${evidence.tls.validTo}).`,
          occurredAt: nowDate.toISOString()
        });
      } else {
        const failureReason =
          renewalError ||
          (!renewalInitiated ? 'Renewal provider failed or was not initiated.' : 'Post-renewal TLS verification failed.') +
            (evidence.errors.length > 0 ? ` ${evidence.errors.join(' ')}` : '');

        const auditEntry: DomainLifecycleAuditEntry = {
          eventId: randomUUID(),
          action: 'certificate_renewal_failed',
          actorId: 'system:cert-renewal-monitor',
          reason: failureReason,
          occurredAt: nowDate.toISOString(),
          details: {
            renewalInitiated,
            failureCodes: evidence.failureCodes,
            evidenceHash: evidence.evidenceHash
          }
        };
        const nextTlsStatus = isExpired || evidence.tls.expired ? 'expired' : 'expiring_soon';
        const updated: ManagedDomainState = {
          ...current,
          tlsStatus: nextTlsStatus,
          lastVerificationEvidence: evidence,
          auditTrail: this.pushAudit(current, auditEntry)
        };
        this.domainsByHostname.set(hostname, updated);
        this.syncRoute(updated);
        updatedDomains.push(updated);

        alerts.push({
          alertCode: 'CERT_RENEWAL_FAILED',
          severity: 'critical',
          hostname,
          tenantId: current.tenantId,
          daysRemaining: evidence.tls.daysRemaining ?? daysRemaining,
          message: `Certificate renewal verification failed for '${hostname}': ${failureReason}`,
          occurredAt: nowDate.toISOString()
        });
      }
    }

    return { checkedCount, alerts, updatedDomains };
  }
}

// -----------------------------------------------------------------------------
// School Provisioning Lifecycle Domain Adapter Factory (Remediation F)
// -----------------------------------------------------------------------------

export interface SchoolDomainProvisioningConfig {
  readonly domainType: 'platform_subdomain' | 'custom_school_domain';
  readonly requestedHostnameOrSlug: string;
  readonly dnsZoneDomain?: string;
  readonly registrarProvider: RegistrarProviderId;
  readonly placementId: string;
  readonly deploymentModel: CsTameDeploymentModel;
  readonly expectedCnameTargets: readonly string[];
  readonly approvedIngressIps?: readonly string[];
  readonly expectedAppIdentity?: string;
  readonly ownershipTxtValue?: string;
}

export function createSchoolDomainProvisioningAdapter(deps: {
  resolveConfig: (op: SchoolProvisioningOperationState, deployment: CloudBuildDeploymentEvidence) => SchoolDomainProvisioningConfig;
  dnsExecutionService: DnsExecutionService;
  verificationService: TrustedDomainVerificationService;
  router: CsTameApplicationRouter;
  lifecycleService?: DomainLifecycleService;
}): (input: {
  operation: SchoolProvisioningOperationState;
  deployment: CloudBuildDeploymentEvidence;
}) => Promise<DomainProvisioningEvidence> {
  return async ({ operation, deployment }) => {
    const cfg = deps.resolveConfig(operation, deployment);

    let hostname: string;
    if (cfg.domainType === 'platform_subdomain') {
      const validated = validatePlatformSchoolSubdomain(cfg.requestedHostnameOrSlug);
      hostname = validated.hostname;
    } else {
      hostname = normalizeAndValidateHostname(cfg.requestedHostnameOrSlug, {
        allowCanonicalPlatformDomain: false
      }).asciiHostname;
    }

    const ownershipTxtName = `_curriculumserver-verify.${hostname}`;
    const ownershipTxtValue =
      cfg.ownershipTxtValue ?? `curriculum-domain-verify=${operation.tenantId.slice(0, 12)}`;
    const ingressCname = cfg.expectedCnameTargets[0] || 'ghs.googlehosted.com';

    const desiredRecords: DesiredDnsRecord[] =
      cfg.domainType === 'custom_school_domain'
        ? [
            {
              hostName: ownershipTxtName,
              recordType: 'TXT',
              recordValue: ownershipTxtValue,
              ttlSeconds: 300,
              purpose: 'ownership_txt'
            },
            {
              hostName: hostname,
              recordType: 'CNAME',
              recordValue: ingressCname,
              ttlSeconds: 300,
              purpose: 'ingress_routing'
            }
          ]
        : [
            {
              hostName: hostname,
              recordType: 'CNAME',
              recordValue: ingressCname,
              ttlSeconds: 300,
              purpose: 'ingress_routing'
            }
          ];

    // 1. Execute DNS records via authoritative DNS execution service (explicitly resolving apex zone vs school subdomain)
    const resolvedZone = resolveAuthoritativeDnsZone(hostname, cfg.dnsZoneDomain).zoneDomain;
    const dnsReport = await deps.dnsExecutionService.executeDnsProvisioning({
      domainName: hostname,
      dnsZoneDomain: resolvedZone,
      provider: cfg.registrarProvider,
      desiredRecords,
      expectedCnameTargets: cfg.expectedCnameTargets,
      approvedIngressIps: cfg.approvedIngressIps,
      ownershipTxtName: cfg.domainType === 'custom_school_domain' ? ownershipTxtName : undefined,
      ownershipTxtValue: cfg.domainType === 'custom_school_domain' ? ownershipTxtValue : undefined,
      verifyPublicPropagation: false
    });

    const manualInterventionRequired =
      dnsReport.providerExecutionState === 'manual_dns_required' ||
      dnsReport.providerExecutionState === 'conflict_blocked' ||
      dnsReport.providerExecutionState === 'provider_unavailable';

    // 2. Run independent backend DNS + TLS + HTTPS health verification
    const verification = await deps.verificationService.verifyDomain({
      hostname,
      expectedOwnershipTxtName: cfg.domainType === 'custom_school_domain' ? ownershipTxtName : undefined,
      expectedOwnershipTxtValue: cfg.domainType === 'custom_school_domain' ? ownershipTxtValue : undefined,
      requireOwnershipTxt: cfg.domainType === 'custom_school_domain',
      expectedCnameTargets: cfg.expectedCnameTargets,
      approvedIngressIps: cfg.approvedIngressIps,
      requireHttpsHealthCheck: true,
      healthCheckPath: '/healthz',
      expectedAppIdentity: cfg.expectedAppIdentity
    });

    // If manual DNS was required (e.g. external_dns) and public DNS/TLS/health ALREADY verified, clear manual intervention
    const effectiveManualIntervention = manualInterventionRequired && !verification.eligibleForActivation;

    // 3. Register authoritative CS-TAME route ONLY when DNS + TLS + HTTPS health all independently verified
    let routeRegistered = false;
    const targetServiceUrl = deployment.endpointUrl;
    const targetServiceName =
      deployment.serviceName ||
      (cfg.deploymentModel === 'shared_multitenant'
        ? 'curriculum-flow'
        : `school-${operation.schoolId.slice(0, 8)}`);

    if (verification.eligibleForActivation) {
      const routeType = cfg.domainType === 'custom_school_domain' ? 'custom_domain' : 'tenant_subdomain';
      deps.router.registerRoute({
        hostname,
        routeType,
        tenantId: operation.tenantId,
        schoolId: operation.schoolId,
        applicationInstanceId: operation.applicationInstanceId,
        placementId: cfg.placementId,
        deploymentModel: cfg.deploymentModel,
        targetApplication: 'school_instance',
        targetServiceName,
        targetServiceUrl,
        domainVerified: true,
        tlsVerified: true,
        instanceActive: true,
        tenantSuspended: false,
        domainSuspended: false,
        bindingStatus: 'verified_active',
        applicationHealth: 'healthy'
      });
      routeRegistered = true;

      if (deps.lifecycleService) {
        deps.lifecycleService.registerManagedDomain({
          bindingId: randomUUID(),
          tenantId: operation.tenantId,
          schoolId: operation.schoolId,
          applicationInstanceId: operation.applicationInstanceId,
          placementId: cfg.placementId,
          hostname,
          dnsZoneDomain: dnsReport.dnsZoneDomain,
          routeType,
          registrarProvider: cfg.registrarProvider,
          deploymentModel: cfg.deploymentModel,
          targetServiceName,
          targetServiceUrl,
          ownershipTxtName,
          ownershipTxtValue,
          status: 'verified_active',
          tlsStatus: 'active',
          tlsExpiresAt: verification.tls.validTo,
          lastVerificationEvidence: verification,
          workflowDnsRecords: dnsReport.executedOperations.map(op => ({
            hostName: op.hostName,
            recordType: op.recordType,
            recordValue: op.recordValue,
            providerRecordId: op.providerRecordId,
            workflowOwned: true
          })),
          suspendedBy: null,
          suspendedReason: null,
          suspendedAt: null,
          releasedAt: null,
          reclaimEligibleAfter: null,
          auditTrail: []
        });
      }
    }

    return {
      hostname,
      domainType: cfg.domainType,
      registrarProvider: cfg.registrarProvider,
      placementId: cfg.placementId,
      targetServiceName,
      targetServiceUrl,
      dnsExecutionState: dnsReport.providerExecutionState,
      dnsOwnershipVerified: verification.ownershipVerified,
      dnsDestinationVerified: verification.destinationVerified,
      tlsVerified: verification.tlsVerified,
      httpsHealthVerified: verification.httpsHealthVerified,
      routeRegistered,
      manualInterventionRequired: effectiveManualIntervention,
      manualInstructions: effectiveManualIntervention ? [...dnsReport.manualInstructions] : [],
      failureCodes: [...verification.failureCodes, ...(dnsReport.errorCode ? [dnsReport.errorCode] : [])],
      evidenceHash: verification.evidenceHash,
      verifiedAt: verification.verifiedAt
    };
  };
}
