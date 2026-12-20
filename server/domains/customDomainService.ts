import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  DnsExecutionService,
  type DesiredDnsRecord,
  type DnsExecutionReport
} from './dnsExecutionService';
import {
  DomainVerificationPolicyError,
  getConfiguredApprovedIngressIps,
  getConfiguredExpectedCnameTargets,
  normalizeAndValidateHostname,
  TrustedDomainVerificationService,
  type TrustedDomainVerificationEvidence
} from './domainVerificationService';
import {
  createDefaultRegistrarAdapters,
  defaultDnsTxtResolver,
  getRegistrarCapabilityMatrix,
  RegistrarAdapterError,
  type DnsTxtResolver,
  type DomainAvailabilityResult,
  type DomainRegistrarAdapter,
  type RegistrarCapabilities,
  type RegistrarProviderId
} from './registrarAdapters';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SUPPORTED_REGISTRAR_PROVIDERS: readonly RegistrarProviderId[] = [
  'go54',
  'go45',
  'cloudflare',
  'namecheap',
  'google_cloud_domains',
  'external_dns'
];

export class CustomDomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CustomDomainError';
  }
}

export interface CustomDomainBindingRecord {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  domainName: string;
  registrarProvider: RegistrarProviderId;
  ownershipTxtName: string;
  ownershipTxtValue: string;
  ownershipVerified: boolean;
  ownershipVerifiedAt?: string | null;
  dnsPropagated: boolean;
  dnsCheckedAt?: string | null;
  tlsStatus: 'pending' | 'provisioning' | 'active' | 'failed' | 'expired' | 'revoked';
  tlsIssuedAt?: string | null;
  tlsExpiresAt?: string | null;
  bindingStatus:
    | 'pending_verification'
    | 'dns_verified'
    | 'tls_provisioning'
    | 'verified_active'
    | 'suspended'
    | 'released'
    | 'failed';
  activatedAt?: string | null;
  suspendedReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WhitelabelBrandingRecord {
  tenantId: string;
  applicationInstanceId: string;
  portalName: string;
  primaryColor: string;
  accentColor: string;
  logoStorageObjectId?: string | null;
  faviconStorageObjectId?: string | null;
  senderEmailDomain?: string | null;
  loginWelcomeCopy?: string | null;
  footerCopyright?: string | null;
  updatedAt: string;
}

export function normalizeAndValidateDomain(rawDomain: string): string {
  try {
    const normalized = normalizeAndValidateHostname(rawDomain, { allowCanonicalPlatformDomain: false });
    if (normalized.asciiHostname.endsWith('.example')) {
      throw new CustomDomainError(
        'INVALID_DOMAIN_NAME',
        'Reserved .example domains cannot be registered for production bindings.',
        400
      );
    }
    return normalized.asciiHostname;
  } catch (err) {
    if (err instanceof CustomDomainError) throw err;
    if (err instanceof DomainVerificationPolicyError) {
      throw new CustomDomainError(err.code, err.message, err.httpStatus, err.details);
    }
    throw new CustomDomainError(
      'INVALID_DOMAIN_NAME',
      'Domain must be a valid public fully-qualified domain name (e.g., portal.school.edu.ng).',
      400
    );
  }
}

function mapBinding(row: Record<string, unknown>): CustomDomainBindingRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    domainName: String(row.domain_name),
    registrarProvider: String(row.registrar_provider) as CustomDomainBindingRecord['registrarProvider'],
    ownershipTxtName: String(row.ownership_txt_name),
    ownershipTxtValue: String(row.ownership_txt_value),
    ownershipVerified: Boolean(row.ownership_verified),
    ownershipVerifiedAt: row.ownership_verified_at ? new Date(String(row.ownership_verified_at)).toISOString() : null,
    dnsPropagated: Boolean(row.dns_propagated),
    dnsCheckedAt: row.dns_checked_at ? new Date(String(row.dns_checked_at)).toISOString() : null,
    tlsStatus: String(row.tls_status) as CustomDomainBindingRecord['tlsStatus'],
    tlsIssuedAt: row.tls_issued_at ? new Date(String(row.tls_issued_at)).toISOString() : null,
    tlsExpiresAt: row.tls_expires_at ? new Date(String(row.tls_expires_at)).toISOString() : null,
    bindingStatus: String(row.binding_status) as CustomDomainBindingRecord['bindingStatus'],
    activatedAt: row.activated_at ? new Date(String(row.activated_at)).toISOString() : null,
    suspendedReason: row.suspended_reason != null ? String(row.suspended_reason) : null,
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

function mapBranding(row: Record<string, unknown>): WhitelabelBrandingRecord {
  return {
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    portalName: String(row.portal_name),
    primaryColor: String(row.primary_color),
    accentColor: String(row.accent_color),
    logoStorageObjectId: row.logo_storage_object_id != null ? String(row.logo_storage_object_id) : null,
    faviconStorageObjectId: row.favicon_storage_object_id != null ? String(row.favicon_storage_object_id) : null,
    senderEmailDomain: row.sender_email_domain != null ? String(row.sender_email_domain) : null,
    loginWelcomeCopy: row.login_welcome_copy != null ? String(row.login_welcome_copy) : null,
    footerCopyright: row.footer_copyright != null ? String(row.footer_copyright) : null,
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

async function emitDomainAudit(
  client: DatabaseClient,
  tenantId: string,
  bindingId: string,
  actorUserId: string | null,
  action: string,
  details: Record<string, unknown>
): Promise<void> {
  await client.query(
    `INSERT INTO production.custom_domain_audit_events
       (tenant_id, domain_binding_id, actor_user_id, action, details)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [tenantId, bindingId, actorUserId, action, JSON.stringify(details)]
  );
}

export class CustomDomainService {
  private readonly registrarAdapters: Partial<Record<RegistrarProviderId, DomainRegistrarAdapter>>;
  private readonly dnsTxtResolver: DnsTxtResolver;
  private readonly verificationService: TrustedDomainVerificationService;
  private readonly dnsExecutionService: DnsExecutionService;
  private readonly expectedCnameTargets: readonly string[];
  private readonly approvedIngressIps: readonly string[];

  constructor(
    private readonly pool: DatabasePool,
    options?: {
      registrarAdapters?: Partial<Record<RegistrarProviderId, DomainRegistrarAdapter>>;
      dnsTxtResolver?: DnsTxtResolver;
      verificationService?: TrustedDomainVerificationService;
      dnsExecutionService?: DnsExecutionService;
      expectedCnameTargets?: readonly string[];
      approvedIngressIps?: readonly string[];
    }
  ) {
    this.registrarAdapters = options?.registrarAdapters ?? createDefaultRegistrarAdapters();
    this.dnsTxtResolver = options?.dnsTxtResolver ?? defaultDnsTxtResolver;
    this.verificationService = options?.verificationService ?? new TrustedDomainVerificationService();
    this.dnsExecutionService =
      options?.dnsExecutionService ??
      new DnsExecutionService(this.registrarAdapters, { verificationService: this.verificationService });
    this.expectedCnameTargets = options?.expectedCnameTargets ?? getConfiguredExpectedCnameTargets();
    this.approvedIngressIps = options?.approvedIngressIps ?? getConfiguredApprovedIngressIps();
  }

  getRegistrarCapabilities(): Record<RegistrarProviderId, RegistrarCapabilities> {
    return getRegistrarCapabilityMatrix();
  }

  async checkDomainAvailability(
    domainName: string,
    registrarProvider: Exclude<RegistrarProviderId, 'external_dns'>
  ): Promise<DomainAvailabilityResult> {
    const normalized = normalizeAndValidateDomain(domainName);
    const adapter = this.registrarAdapters[registrarProvider];
    if (!adapter) {
      throw new CustomDomainError('REGISTRAR_NOT_CONFIGURED', `Registrar adapter "${registrarProvider}" is not configured.`, 503);
    }
    try {
      return await adapter.checkAvailability(normalized);
    } catch (err) {
      if (err instanceof RegistrarAdapterError) {
        throw new CustomDomainError(err.code, err.message, err.httpStatus, err.details);
      }
      throw err;
    }
  }

  async listBindings(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId?: string
  ): Promise<CustomDomainBindingRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = applicationInstanceId && UUID_RE.test(applicationInstanceId)
        ? await client.query(
            `SELECT * FROM production.custom_domain_bindings
             WHERE tenant_id = $1 AND application_instance_id = $2
             ORDER BY created_at DESC`,
            [principal.tenantId, applicationInstanceId]
          )
        : await client.query(
            `SELECT * FROM production.custom_domain_bindings
             WHERE tenant_id = $1 ORDER BY created_at DESC`,
            [principal.tenantId]
          );
      return res.rows.map(mapBinding);
    });
  }

  async registerDomainBinding(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      domainName: string;
      registrarProvider: RegistrarProviderId;
    }
  ): Promise<CustomDomainBindingRecord> {
    if (!UUID_RE.test(input.applicationInstanceId)) {
      throw new CustomDomainError('INVALID_INSTANCE_ID', 'Valid applicationInstanceId UUID is required.', 400);
    }
    if (!SUPPORTED_REGISTRAR_PROVIDERS.includes(input.registrarProvider)) {
      throw new CustomDomainError('INVALID_REGISTRAR', 'Unsupported registrar provider.', 400);
    }
    const domainName = normalizeAndValidateDomain(input.domainName);
    const ownershipTxtName = `_curriculumserver-verify.${domainName}`;
    const ownershipTxtValue = `curriculum-domain-verify=${randomBytes(24).toString('hex')}`;
    const ingressCnameTarget =
      process.env.CUSTOM_DOMAIN_INGRESS_TARGET?.trim() ||
      this.expectedCnameTargets[0] ||
      'ghs.googlehosted.com';

    return withTenantTransaction(this.pool, principal, async client => {
      const bindingId = randomUUID();
      try {
        const res = await client.query(
          `INSERT INTO production.custom_domain_bindings (
             tenant_id, id, application_instance_id, domain_name, registrar_provider,
             ownership_txt_name, ownership_txt_value, binding_status, tls_status, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending_verification', 'pending', $8)
           RETURNING *`,
          [
            principal.tenantId,
            bindingId,
            input.applicationInstanceId,
            domainName,
            input.registrarProvider,
            ownershipTxtName,
            ownershipTxtValue,
            principal.userId ?? null
          ]
        );

        await client.query(
          `INSERT INTO production.custom_domain_dns_records (
             tenant_id, domain_binding_id, record_type, host_name, record_value, ttl_seconds
           ) VALUES
             ($1, $2, 'TXT', $3, $4, 300),
             ($1, $2, 'CNAME', $5, $6, 300)`,
          [principal.tenantId, bindingId, ownershipTxtName, ownershipTxtValue, domainName, ingressCnameTarget]
        );

        await emitDomainAudit(client, principal.tenantId, bindingId, principal.userId ?? null, 'domain_registered', {
          domainName,
          registrarProvider: input.registrarProvider,
          ingressCnameTarget
        });
        return mapBinding(res.rows[0]);
      } catch (err: unknown) {
        const errObj = (err ?? {}) as { code?: string };
        if (errObj?.code === '23505') {
          throw new CustomDomainError(
            'DOMAIN_ALREADY_CLAIMED',
            `Domain "${domainName}" already has an active or pending binding.`,
            409
          );
        }
        throw err;
      }
    });
  }

  /**
   * Executes idempotent DNS provisioning against the binding's DNS provider adapter,
   * preserving unrelated zone records, blocking conflicting records, and reporting all
   * 5 distinct DNS states without conflating provider write with public propagation.
   */
  async executeDnsRecords(
    principal: VerifiedTenantPrincipal,
    bindingId: string,
    options?: { correlationId?: string; verifyPublicPropagation?: boolean }
  ): Promise<DnsExecutionReport> {
    if (!UUID_RE.test(bindingId)) {
      throw new CustomDomainError('INVALID_BINDING_ID', 'Valid bindingId UUID is required.', 400);
    }
    const binding = await withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `SELECT * FROM production.custom_domain_bindings WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, bindingId]
      );
      return res.rows[0] ? mapBinding(res.rows[0]) : null;
    });
    if (!binding) {
      throw new CustomDomainError('DOMAIN_BINDING_NOT_FOUND', 'Domain binding not found for this tenant.', 404);
    }
    if (binding.bindingStatus === 'released') {
      throw new CustomDomainError('DOMAIN_RELEASED', 'Cannot execute DNS provisioning on a released domain.', 409);
    }

    const ingressCnameTarget =
      process.env.CUSTOM_DOMAIN_INGRESS_TARGET?.trim() ||
      this.expectedCnameTargets[0] ||
      'ghs.googlehosted.com';

    const desiredRecords: DesiredDnsRecord[] = [
      {
        hostName: binding.ownershipTxtName,
        recordType: 'TXT',
        recordValue: binding.ownershipTxtValue,
        ttlSeconds: 300,
        purpose: 'ownership_txt'
      },
      {
        hostName: binding.domainName,
        recordType: 'CNAME',
        recordValue: ingressCnameTarget,
        ttlSeconds: 300,
        purpose: 'ingress_routing'
      }
    ];

    const report = await this.dnsExecutionService.executeDnsProvisioning({
      domainName: binding.domainName,
      provider: binding.registrarProvider,
      desiredRecords,
      expectedCnameTargets: this.expectedCnameTargets,
      approvedIngressIps: this.approvedIngressIps,
      ownershipTxtName: binding.ownershipTxtName,
      ownershipTxtValue: binding.ownershipTxtValue,
      correlationId: options?.correlationId,
      verifyPublicPropagation: options?.verifyPublicPropagation
    });

    await withTenantTransaction(this.pool, principal, async client => {
      await emitDomainAudit(client, principal.tenantId, bindingId, principal.userId ?? null, 'dns_execution_attempted', {
        executionId: report.executionId,
        provider: report.provider,
        desiredState: report.desiredState,
        providerExecutionState: report.providerExecutionState,
        publicDnsObservedState: report.publicDnsObservedState,
        ownershipVerificationState: report.ownershipVerificationState,
        destinationVerificationState: report.destinationVerificationState,
        conflictsCount: report.conflicts.length,
        executedOperations: report.executedOperations.map(op => ({
          recordType: op.recordType,
          hostName: op.hostName,
          action: op.action,
          operationId: op.operationId,
          confirmedInZoneReadback: op.confirmedInZoneReadback
        })),
        errorCode: report.errorCode
      });
    });

    return report;
  }

  async verifyDnsOwnership(
    principal: VerifiedTenantPrincipal,
    bindingId: string
  ): Promise<CustomDomainBindingRecord> {
    if (!UUID_RE.test(bindingId)) {
      throw new CustomDomainError('INVALID_BINDING_ID', 'Valid bindingId UUID is required.', 400);
    }

    const binding = await withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `SELECT * FROM production.custom_domain_bindings WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, bindingId]
      );
      return res.rows[0] ? mapBinding(res.rows[0]) : null;
    });

    if (!binding) {
      throw new CustomDomainError('DOMAIN_BINDING_NOT_FOUND', 'Domain binding not found for this tenant.', 404);
    }
    if (binding.bindingStatus === 'released') {
      throw new CustomDomainError('DOMAIN_RELEASED', 'Released domain bindings cannot be verified.', 409);
    }

    const txtValues = await this.dnsTxtResolver(binding.ownershipTxtName);
    const matched = txtValues.some(value => value.trim() === binding.ownershipTxtValue);

    return withTenantTransaction(this.pool, principal, async client => {
      if (!matched) {
        await client.query(
          `UPDATE production.custom_domain_bindings
           SET dns_checked_at = now(), updated_at = now()
           WHERE tenant_id = $1 AND id = $2`,
          [principal.tenantId, bindingId]
        );
        await emitDomainAudit(client, principal.tenantId, bindingId, principal.userId ?? null, 'dns_verification_failed', {
          ownershipTxtName: binding.ownershipTxtName,
          observedRecordsCount: txtValues.length
        });
        throw new CustomDomainError(
          'DNS_VERIFICATION_PENDING',
          `Expected TXT record at ${binding.ownershipTxtName} was not found in authoritative DNS.`,
          422,
          { expectedTxtName: binding.ownershipTxtName, observedRecordsCount: txtValues.length }
        );
      }

      const nextStatus = binding.tlsStatus === 'active' ? 'tls_provisioning' : 'dns_verified';
      const updated = await client.query(
        `UPDATE production.custom_domain_bindings
         SET ownership_verified = true,
             ownership_verified_at = COALESCE(ownership_verified_at, now()),
             dns_propagated = true,
             dns_checked_at = now(),
             binding_status = CASE WHEN binding_status = 'verified_active' THEN 'verified_active' ELSE $3 END,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [principal.tenantId, bindingId, nextStatus]
      );

      await client.query(
        `UPDATE production.custom_domain_dns_records
         SET verified = true, last_checked_at = now()
         WHERE tenant_id = $1 AND domain_binding_id = $2 AND record_type = 'TXT'`,
        [principal.tenantId, bindingId]
      );

      await emitDomainAudit(client, principal.tenantId, bindingId, principal.userId ?? null, 'dns_verified', {
        domainName: binding.domainName
      });
      return mapBinding(updated.rows[0]);
    });
  }

  /**
   * SECURITY REMEDIATION A:
   * Caller-asserted TLS activation (`tlsStatus = 'active'` supplied by API clients) is
   * unconditionally FORBIDDEN. Only the trusted backend `verifyTlsIndependently()` path
   * may transition a domain binding to `tls_status = 'active'`.
   */
  async recordTlsVerification(
    principal: VerifiedTenantPrincipal,
    bindingId: string,
    input: {
      tlsStatus?: string;
      certificateIssuer?: string;
      tlsExpiresAt?: string;
    }
  ): Promise<never> {
    if (UUID_RE.test(bindingId)) {
      await withTenantTransaction(this.pool, principal, async client => {
        await emitDomainAudit(
          client,
          principal.tenantId,
          bindingId,
          principal.userId ?? null,
          'caller_asserted_tls_rejected',
          {
            attemptedTlsStatus: input.tlsStatus ?? null,
            attemptedIssuer: input.certificateIssuer ?? null,
            reason: 'Caller-asserted TLS evidence is forbidden; independent backend verification is mandatory.'
          }
        );
      }).catch(() => {});
    }
    throw new CustomDomainError(
      'CALLER_ASSERTED_TLS_FORBIDDEN',
      'Caller-supplied TLS verification status cannot activate a domain. Invoke trusted backend verification (verifyTlsIndependently / POST /domains/:bindingId/verify-tls without client assertions).',
      403
    );
  }

  /**
   * Authoritative Trusted Backend Verification (DNS ownership + DNS destination +
   * SSRF guard + live TLS certificate inspection + optional HTTPS health probe).
   * Persists tamper-evident audit evidence and transitions `tls_status` ONLY when
   * independent backend checks pass.
   */
  async verifyTlsIndependently(
    principal: VerifiedTenantPrincipal,
    bindingId: string,
    options?: {
      correlationId?: string;
      requireHttpsHealthCheck?: boolean;
      expectedAppIdentity?: string;
      now?: Date;
    }
  ): Promise<{
    binding: CustomDomainBindingRecord;
    evidence: TrustedDomainVerificationEvidence;
  }> {
    if (!UUID_RE.test(bindingId)) {
      throw new CustomDomainError('INVALID_BINDING_ID', 'Valid bindingId UUID is required.', 400);
    }

    const binding = await withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `SELECT * FROM production.custom_domain_bindings WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, bindingId]
      );
      return res.rows[0] ? mapBinding(res.rows[0]) : null;
    });

    if (!binding) {
      throw new CustomDomainError('DOMAIN_BINDING_NOT_FOUND', 'Domain binding not found for this tenant.', 404);
    }
    if (binding.bindingStatus === 'released') {
      throw new CustomDomainError('DOMAIN_RELEASED', 'Released domain bindings cannot be verified.', 409);
    }
    if (!binding.ownershipVerified || !binding.dnsPropagated) {
      throw new CustomDomainError(
        'DNS_OWNERSHIP_REQUIRED_BEFORE_TLS',
        'DNS TXT ownership must be verified before TLS can be verified and marked active.',
        409
      );
    }

    const evidence = await this.verificationService.verifyDomain({
      hostname: binding.domainName,
      expectedOwnershipTxtName: binding.ownershipTxtName,
      expectedOwnershipTxtValue: binding.ownershipTxtValue,
      requireOwnershipTxt: true,
      expectedCnameTargets: this.expectedCnameTargets,
      approvedIngressIps: this.approvedIngressIps,
      requireHttpsHealthCheck: options?.requireHttpsHealthCheck ?? false,
      expectedAppIdentity: options?.expectedAppIdentity,
      correlationId: options?.correlationId,
      now: options?.now
    });

    return withTenantTransaction(this.pool, principal, async client => {
      const nextTlsStatus: CustomDomainBindingRecord['tlsStatus'] = evidence.eligibleForActivation
        ? 'active'
        : evidence.tls.revoked
          ? 'revoked'
          : evidence.tls.expired
            ? 'expired'
            : 'failed';

      const nextBindingStatus: CustomDomainBindingRecord['bindingStatus'] = evidence.eligibleForActivation
        ? binding.bindingStatus === 'verified_active'
          ? 'verified_active'
          : 'tls_provisioning'
        : 'failed';

      const updated = await client.query(
        `UPDATE production.custom_domain_bindings
         SET tls_status = $3,
             tls_issued_at = CASE WHEN $3 = 'active' THEN now() ELSE tls_issued_at END,
             tls_expires_at = COALESCE($4::timestamptz, tls_expires_at),
             binding_status = $5,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [principal.tenantId, bindingId, nextTlsStatus, evidence.tls.validTo, nextBindingStatus]
      );

      await emitDomainAudit(
        client,
        principal.tenantId,
        bindingId,
        principal.userId ?? null,
        evidence.eligibleForActivation ? 'trusted_backend_tls_verified' : 'trusted_backend_tls_verification_failed',
        {
          verificationId: evidence.verificationId,
          correlationId: evidence.correlationId,
          verifierId: evidence.verifierId,
          evidenceHash: evidence.evidenceHash,
          ownershipVerified: evidence.ownershipVerified,
          destinationVerified: evidence.destinationVerified,
          destinationMatchKind: evidence.destinationMatchKind,
          ssrfBlockedIps: evidence.ssrfBlockedIps,
          tlsVerified: evidence.tlsVerified,
          tlsIssuer: evidence.tls.issuer,
          tlsFingerprint256: evidence.tls.fingerprint256,
          tlsValidTo: evidence.tls.validTo,
          httpsHealthVerified: evidence.httpsHealthVerified,
          failureCodes: evidence.failureCodes
        }
      );

      const mapped = mapBinding(updated.rows[0]);
      if (!evidence.eligibleForActivation) {
        throw new CustomDomainError(
          evidence.ssrfBlockedIps.length > 0
            ? 'SSRF_FORBIDDEN_IP_DETECTED'
            : evidence.failureCodes[0] || 'TLS_VERIFICATION_FAILED',
          `Independent backend verification failed for '${binding.domainName}': ${evidence.errors.join(' ')}`,
          evidence.ssrfBlockedIps.length > 0 ? 403 : 422,
          { evidence }
        );
      }

      return { binding: mapped, evidence };
    });
  }

  async activateDomainBinding(
    principal: VerifiedTenantPrincipal,
    bindingId: string
  ): Promise<CustomDomainBindingRecord> {
    if (!UUID_RE.test(bindingId)) {
      throw new CustomDomainError('INVALID_BINDING_ID', 'Valid bindingId UUID is required.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `SELECT * FROM production.custom_domain_bindings WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, bindingId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new CustomDomainError('DOMAIN_BINDING_NOT_FOUND', 'Domain binding not found for this tenant.', 404);
      }
      const tlsExpiresMs = row.tls_expires_at ? Date.parse(String(row.tls_expires_at)) : NaN;
      const tlsNotExpired = !row.tls_expires_at || (Number.isFinite(tlsExpiresMs) && tlsExpiresMs > Date.now());
      if (!row.ownership_verified || !row.dns_propagated || row.tls_status !== 'active' || !tlsNotExpired) {
        throw new CustomDomainError(
          'DOMAIN_ACTIVATION_PRECONDITION_FAILED',
          'Domain cannot be activated until DNS ownership, propagation, and a valid non-expired HTTPS TLS certificate are independently verified.',
          409,
          {
            ownershipVerified: Boolean(row.ownership_verified),
            dnsPropagated: Boolean(row.dns_propagated),
            tlsStatus: row.tls_status,
            tlsNotExpired
          }
        );
      }

      const updated = await client.query(
        `UPDATE production.custom_domain_bindings
         SET binding_status = 'verified_active',
             activated_at = COALESCE(activated_at, now()),
             suspended_reason = NULL,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [principal.tenantId, bindingId]
      );
      await emitDomainAudit(client, principal.tenantId, bindingId, principal.userId ?? null, 'domain_activated', {
        domainName: row.domain_name
      });
      return mapBinding(updated.rows[0]);
    });
  }

  async suspendOrReleaseBinding(
    principal: VerifiedTenantPrincipal,
    bindingId: string,
    targetStatus: 'suspended' | 'released',
    reason: string
  ): Promise<CustomDomainBindingRecord> {
    if (!UUID_RE.test(bindingId)) {
      throw new CustomDomainError('INVALID_BINDING_ID', 'Valid bindingId UUID is required.', 400);
    }
    if (reason.trim().length < 3) {
      throw new CustomDomainError('REASON_REQUIRED', 'A reason (>= 3 characters) is required.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const updated = await client.query(
        `UPDATE production.custom_domain_bindings
         SET binding_status = $3,
             suspended_reason = $4,
             tls_status = CASE WHEN $3 = 'released' THEN 'revoked' ELSE tls_status END,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2 AND binding_status <> 'released'
         RETURNING *`,
        [principal.tenantId, bindingId, targetStatus, reason.trim()]
      );
      if (!updated.rows[0]) {
        throw new CustomDomainError('DOMAIN_BINDING_NOT_FOUND', 'Domain binding not found or already released.', 404);
      }
      await emitDomainAudit(client, principal.tenantId, bindingId, principal.userId ?? null, `domain_${targetStatus}`, {
        reason: reason.trim(),
        actorUserId: principal.userId ?? null
      });
      return mapBinding(updated.rows[0]);
    });
  }

  async getBrandingProfile(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<WhitelabelBrandingRecord | null> {
    if (!UUID_RE.test(applicationInstanceId)) {
      throw new CustomDomainError('INVALID_INSTANCE_ID', 'Valid applicationInstanceId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `SELECT * FROM production.whitelabel_branding_profiles
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, applicationInstanceId]
      );
      return res.rows[0] ? mapBranding(res.rows[0]) : null;
    });
  }

  async upsertBrandingProfile(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      portalName: string;
      primaryColor: string;
      accentColor: string;
      logoStorageObjectId?: string | null;
      faviconStorageObjectId?: string | null;
      senderEmailDomain?: string | null;
      loginWelcomeCopy?: string | null;
      footerCopyright?: string | null;
    }
  ): Promise<WhitelabelBrandingRecord> {
    if (!UUID_RE.test(input.applicationInstanceId)) {
      throw new CustomDomainError('INVALID_INSTANCE_ID', 'Valid applicationInstanceId UUID is required.', 400);
    }
    if (!input.portalName.trim() || input.portalName.trim().length > 120) {
      throw new CustomDomainError('INVALID_PORTAL_NAME', 'portalName must be between 1 and 120 characters.', 400);
    }
    if (!HEX_COLOR_RE.test(input.primaryColor) || !HEX_COLOR_RE.test(input.accentColor)) {
      throw new CustomDomainError('INVALID_BRAND_COLORS', 'primaryColor and accentColor must be 6-digit hex codes (#RRGGBB).', 400);
    }
    const senderDomain = input.senderEmailDomain?.trim()
      ? normalizeAndValidateDomain(input.senderEmailDomain)
      : null;

    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `INSERT INTO production.whitelabel_branding_profiles (
           tenant_id, application_instance_id, portal_name, primary_color, accent_color,
           logo_storage_object_id, favicon_storage_object_id, sender_email_domain,
           login_welcome_copy, footer_copyright, updated_by, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
         ON CONFLICT (tenant_id, application_instance_id) DO UPDATE SET
           portal_name = EXCLUDED.portal_name,
           primary_color = EXCLUDED.primary_color,
           accent_color = EXCLUDED.accent_color,
           logo_storage_object_id = EXCLUDED.logo_storage_object_id,
           favicon_storage_object_id = EXCLUDED.favicon_storage_object_id,
           sender_email_domain = EXCLUDED.sender_email_domain,
           login_welcome_copy = EXCLUDED.login_welcome_copy,
           footer_copyright = EXCLUDED.footer_copyright,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.portalName.trim(),
          input.primaryColor,
          input.accentColor,
          input.logoStorageObjectId && UUID_RE.test(input.logoStorageObjectId) ? input.logoStorageObjectId : null,
          input.faviconStorageObjectId && UUID_RE.test(input.faviconStorageObjectId) ? input.faviconStorageObjectId : null,
          senderDomain,
          input.loginWelcomeCopy?.trim().slice(0, 500) ?? null,
          input.footerCopyright?.trim().slice(0, 200) ?? null,
          principal.userId ?? null
        ]
      );
      return mapBranding(res.rows[0]);
    });
  }
}
