import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  createDefaultRegistrarAdapters,
  defaultDnsTxtResolver,
  RegistrarAdapterError,
  type DnsTxtResolver,
  type DomainAvailabilityResult,
  type DomainRegistrarAdapter,
  type RegistrarProviderId
} from './registrarAdapters';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const FORBIDDEN_SUFFIXES = ['.local', '.internal', '.localhost', '.invalid', '.example'];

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
  const normalized = rawDomain.trim().toLowerCase().replace(/\.+$/, '');
  if (!DOMAIN_RE.test(normalized) || FORBIDDEN_SUFFIXES.some(suffix => normalized.endsWith(suffix))) {
    throw new CustomDomainError(
      'INVALID_DOMAIN_NAME',
      'Domain must be a valid public fully-qualified domain name (e.g., portal.school.edu.ng).',
      400
    );
  }
  return normalized;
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

  constructor(
    private readonly pool: DatabasePool,
    options?: {
      registrarAdapters?: Partial<Record<RegistrarProviderId, DomainRegistrarAdapter>>;
      dnsTxtResolver?: DnsTxtResolver;
    }
  ) {
    this.registrarAdapters = options?.registrarAdapters ?? createDefaultRegistrarAdapters();
    this.dnsTxtResolver = options?.dnsTxtResolver ?? defaultDnsTxtResolver;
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
        throw new CustomDomainError(err.code, err.message, err.httpStatus);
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
    if (!['cloudflare', 'namecheap', 'google_cloud_domains', 'external_dns'].includes(input.registrarProvider)) {
      throw new CustomDomainError('INVALID_REGISTRAR', 'Unsupported registrar provider.', 400);
    }
    const domainName = normalizeAndValidateDomain(input.domainName);
    const ownershipTxtName = `_curriculum-verify.${domainName}`;
    const ownershipTxtValue = `curriculum-domain-verify=${randomBytes(24).toString('hex')}`;
    const ingressCnameTarget = process.env.CUSTOM_DOMAIN_INGRESS_TARGET?.trim() || 'ingress.curriculumserver.ng';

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
          registrarProvider: input.registrarProvider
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

  async recordTlsVerification(
    principal: VerifiedTenantPrincipal,
    bindingId: string,
    input: {
      tlsStatus: 'provisioning' | 'active' | 'failed';
      certificateIssuer: string;
      tlsExpiresAt?: string;
    }
  ): Promise<CustomDomainBindingRecord> {
    if (!UUID_RE.test(bindingId)) {
      throw new CustomDomainError('INVALID_BINDING_ID', 'Valid bindingId UUID is required.', 400);
    }
    if (!['provisioning', 'active', 'failed'].includes(input.tlsStatus) || !input.certificateIssuer.trim()) {
      throw new CustomDomainError('INVALID_TLS_EVIDENCE', 'Valid tlsStatus and certificateIssuer are required.', 400);
    }

    let expiresIso: string | null = null;
    if (input.tlsStatus === 'active') {
      const parsedExp = input.tlsExpiresAt ? Date.parse(input.tlsExpiresAt) : NaN;
      if (!Number.isFinite(parsedExp) || parsedExp <= Date.now()) {
        throw new CustomDomainError('INVALID_TLS_EXPIRY', 'Active TLS certificate requires a future tlsExpiresAt timestamp.', 400);
      }
      expiresIso = new Date(parsedExp).toISOString();
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const currentRes = await client.query(
        `SELECT * FROM production.custom_domain_bindings WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, bindingId]
      );
      const current = currentRes.rows[0];
      if (!current) {
        throw new CustomDomainError('DOMAIN_BINDING_NOT_FOUND', 'Domain binding not found for this tenant.', 404);
      }
      if (input.tlsStatus === 'active' && (!current.ownership_verified || !current.dns_propagated)) {
        throw new CustomDomainError(
          'DNS_OWNERSHIP_REQUIRED_BEFORE_TLS',
          'DNS TXT ownership must be verified before TLS can be marked active.',
          409
        );
      }

      const nextBindingStatus = input.tlsStatus === 'failed'
        ? 'failed'
        : current.binding_status === 'verified_active'
          ? 'verified_active'
          : 'tls_provisioning';

      const updated = await client.query(
        `UPDATE production.custom_domain_bindings
         SET tls_status = $3,
             tls_issued_at = CASE WHEN $3 = 'active' THEN now() ELSE tls_issued_at END,
             tls_expires_at = COALESCE($4::timestamptz, tls_expires_at),
             binding_status = $5,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [principal.tenantId, bindingId, input.tlsStatus, expiresIso, nextBindingStatus]
      );

      await emitDomainAudit(client, principal.tenantId, bindingId, principal.userId ?? null, 'tls_status_recorded', {
        tlsStatus: input.tlsStatus,
        certificateIssuer: input.certificateIssuer.trim(),
        tlsExpiresAt: expiresIso
      });
      return mapBinding(updated.rows[0]);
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
      if (!row.ownership_verified || !row.dns_propagated || row.tls_status !== 'active') {
        throw new CustomDomainError(
          'DOMAIN_ACTIVATION_PRECONDITION_FAILED',
          'Domain cannot be activated until DNS ownership, propagation, and active HTTPS TLS certificate are all verified.',
          409,
          {
            ownershipVerified: Boolean(row.ownership_verified),
            dnsPropagated: Boolean(row.dns_propagated),
            tlsStatus: row.tls_status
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
        reason: reason.trim()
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
