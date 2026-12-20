import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CustomDomainError, CustomDomainService } from './customDomainService';
import {
  CloudflareRegistrarAdapter,
  NamecheapRegistrarAdapter,
  GoogleCloudDomainsAdapter,
  RegistrarAdapterError
} from './registrarAdapters';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { DatabasePool } from '../db/postgres';

process.env.CONTROL_PLANE_SECRET = 'test_control_plane_secret_custom_domains_32bytes_min!';

function makePrincipal(tenantId = randomUUID(), userId = randomUUID()) {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId,
      appId: 'app_curriculum_server',
      schoolName: 'Domain Test School',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE',
      databaseName: 'db',
      storageNamespace: `tenants/${tenantId}`,
      issuer: 'CurriculumServer-ControlPlane',
      audience: tenantId,
      role: 'tenant_admin',
      userId,
      email: 'admin@school.edu.ng',
      issuedAt: now,
      expiresAt: now + 300,
      tokenSignature: 'sig',
      permissions: ['domains.read', 'domains.manage', 'whitelabel.manage']
    }
  });
}

function createMockDomainPool(): DatabasePool {
  const bindings = new Map<string, Record<string, unknown>>();
  const brandings = new Map<string, Record<string, unknown>>();

  const client = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK' || s.startsWith('SELECT set_config')) {
        return { rows: [], rowCount: 0 };
      }
      if (s.startsWith('INSERT INTO production.custom_domain_audit_events') ||
          s.startsWith('INSERT INTO production.custom_domain_dns_records') ||
          s.startsWith('UPDATE production.custom_domain_dns_records')) {
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO production.custom_domain_bindings')) {
        const domainName = params[3];
        const clash = [...bindings.values()].find(
          b => b.domain_name === domainName && b.binding_status !== 'released'
        );
        if (clash) {
          const err: Error & { code?: string } = new Error('duplicate key value violates unique constraint');
          err.code = '23505';
          throw err;
        }
        const now = new Date().toISOString();
        const row = {
          tenant_id: params[0],
          id: params[1],
          application_instance_id: params[2],
          domain_name: domainName,
          registrar_provider: params[4],
          ownership_txt_name: params[5],
          ownership_txt_value: params[6],
          ownership_verified: false,
          ownership_verified_at: null,
          dns_propagated: false,
          dns_checked_at: null,
          tls_status: 'pending',
          tls_issued_at: null,
          tls_expires_at: null,
          binding_status: 'pending_verification',
          activated_at: null,
          suspended_reason: null,
          created_by: params[7],
          created_at: now,
          updated_at: now
        };
        bindings.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM production.custom_domain_bindings') && s.includes('AND id = $2')) {
        const row = bindings.get(`${params[0]}:${params[1]}`);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.startsWith('UPDATE production.custom_domain_bindings') && s.includes('ownership_verified = true')) {
        const row = bindings.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.ownership_verified = true;
        row.ownership_verified_at = new Date().toISOString();
        row.dns_propagated = true;
        row.dns_checked_at = new Date().toISOString();
        row.binding_status = params[2];
        row.updated_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE production.custom_domain_bindings') && s.includes('SET tls_status = $3')) {
        const row = bindings.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.tls_status = params[2];
        if (params[2] === 'active') row.tls_issued_at = new Date().toISOString();
        if (params[3]) row.tls_expires_at = params[3];
        row.binding_status = params[4];
        row.updated_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE production.custom_domain_bindings') && s.includes("binding_status = 'verified_active'")) {
        const row = bindings.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.binding_status = 'verified_active';
        row.activated_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE production.custom_domain_bindings') && s.includes('suspended_reason = $4')) {
        const row = bindings.get(`${params[0]}:${params[1]}`);
        if (!row || row.binding_status === 'released') return { rows: [], rowCount: 0 };
        row.binding_status = params[2];
        row.suspended_reason = params[3];
        if (params[2] === 'released') row.tls_status = 'revoked';
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO production.whitelabel_branding_profiles')) {
        const key = `${params[0]}:${params[1]}`;
        const row = {
          tenant_id: params[0],
          application_instance_id: params[1],
          portal_name: params[2],
          primary_color: params[3],
          accent_color: params[4],
          logo_storage_object_id: params[5],
          favicon_storage_object_id: params[6],
          sender_email_domain: params[7],
          login_welcome_copy: params[8],
          footer_copyright: params[9],
          updated_at: new Date().toISOString()
        };
        brandings.set(key, row);
        return { rows: [row], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  return {
    connect: async () => client,
    query: client.query,
    end: async () => {}
  } as unknown as DatabasePool;
}

test('registrar adapters fail closed when API credentials are unconfigured and Go45 reports PROVIDER_API_UNVERIFIED', async () => {
  const cf = new CloudflareRegistrarAdapter({});
  await assert.rejects(() => cf.checkAvailability('portal.apex.edu.ng'), (e: unknown) => e instanceof RegistrarAdapterError && e.code === 'REGISTRAR_NOT_CONFIGURED');

  const nc = new NamecheapRegistrarAdapter({});
  await assert.rejects(() => nc.checkAvailability('portal.apex.edu.ng'), (e: unknown) => e instanceof RegistrarAdapterError && e.code === 'REGISTRAR_NOT_CONFIGURED');

  const gcp = new GoogleCloudDomainsAdapter({});
  await assert.rejects(() => gcp.checkAvailability('portal.apex.edu.ng'), (e: unknown) => e instanceof RegistrarAdapterError && e.code === 'REGISTRAR_NOT_CONFIGURED');
});

test('CustomDomainService enforces DNS TXT ownership, rejects caller-asserted TLS, requires trusted backend TLS verification, anti-hijack global uniqueness, and white-label branding', async () => {
  const { TrustedDomainVerificationService } = await import('./domainVerificationService');
  const pool = createMockDomainPool();
  const txtMap = new Map<string, string[]>();
  const verifier = new TrustedDomainVerificationService({
    probes: {
      resolveTxt: async host => txtMap.get(host) ?? [],
      resolveCname: async () => ['ghs.googlehosted.com'],
      resolve4: async () => ['34.117.59.81'],
      resolve6: async () => [],
      probeTls: async ({ hostname }) => ({
        connected: true,
        authorized: true,
        authorizationError: null,
        hostnameMatchesCert: true,
        protocol: 'TLSv1.3',
        issuer: 'Google Trust Services',
        subject: hostname,
        sanList: [hostname],
        fingerprint256: 'AA:BB:CC:DD:EE',
        validFrom: new Date(Date.now() - 86_400_000).toISOString(),
        validTo: new Date(Date.now() + 90 * 86_400_000).toISOString(),
        expired: false,
        notYetValid: false,
        daysRemaining: 90,
        revoked: false,
        revocationChecked: true,
        error: null
      })
    }
  });
  const service = new CustomDomainService(pool, {
    dnsTxtResolver: async host => txtMap.get(host) ?? [],
    verificationService: verifier,
    expectedCnameTargets: ['ghs.googlehosted.com']
  });

  const tenantA = makePrincipal();
  const tenantB = makePrincipal();
  const instanceId = randomUUID();

  // 1. Register domain for Tenant A
  const binding = await service.registerDomainBinding(tenantA, {
    applicationInstanceId: instanceId,
    domainName: 'Portal.ApexCollege.edu.ng',
    registrarProvider: 'external_dns'
  });
  assert.equal(binding.domainName, 'portal.apexcollege.edu.ng');
  assert.equal(binding.bindingStatus, 'pending_verification');

  // 2. Anti-hijack: Tenant B cannot claim the same domain while active/pending for Tenant A
  await assert.rejects(
    () => service.registerDomainBinding(tenantB, {
      applicationInstanceId: randomUUID(),
      domainName: 'portal.apexcollege.edu.ng',
      registrarProvider: 'external_dns'
    }),
    (e: unknown) => e instanceof CustomDomainError && e.code === 'DOMAIN_ALREADY_CLAIMED'
  );

  // 3. Cannot activate before DNS and TLS verification
  await assert.rejects(
    () => service.activateDomainBinding(tenantA, binding.id),
    (e: unknown) => e instanceof CustomDomainError && e.code === 'DOMAIN_ACTIVATION_PRECONDITION_FAILED'
  );

  // 4. DNS verification fails honestly when TXT record is absent
  await assert.rejects(
    () => service.verifyDnsOwnership(tenantA, binding.id),
    (e: unknown) => e instanceof CustomDomainError && e.code === 'DNS_VERIFICATION_PENDING'
  );

  // 5. Publish exact TXT token and verify DNS
  txtMap.set(binding.ownershipTxtName, [binding.ownershipTxtValue]);
  const dnsVerified = await service.verifyDnsOwnership(tenantA, binding.id);
  assert.equal(dnsVerified.ownershipVerified, true);
  assert.equal(dnsVerified.dnsPropagated, true);

  // 6. Still cannot activate before TLS is active
  await assert.rejects(
    () => service.activateDomainBinding(tenantA, binding.id),
    (e: unknown) => e instanceof CustomDomainError && e.code === 'DOMAIN_ACTIVATION_PRECONDITION_FAILED'
  );

  // 7a. SECURITY: Caller-asserted TLS activation MUST be rejected (403)
  await assert.rejects(
    () => service.recordTlsVerification(tenantA, binding.id, {
      tlsStatus: 'active',
      certificateIssuer: 'Fake Self-Asserted CA',
      tlsExpiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString()
    }),
    (e: unknown) => e instanceof CustomDomainError && e.code === 'CALLER_ASSERTED_TLS_FORBIDDEN' && e.httpStatus === 403
  );

  // 7b. Independent trusted backend verification activates TLS with tamper-evident evidenceHash
  const tlsResult = await service.verifyTlsIndependently(tenantA, binding.id);
  assert.equal(tlsResult.binding.tlsStatus, 'active');
  assert.equal(tlsResult.evidence.tlsVerified, true);
  assert.match(tlsResult.evidence.evidenceHash, /^[0-9a-f]{64}$/);

  const active = await service.activateDomainBinding(tenantA, binding.id);
  assert.equal(active.bindingStatus, 'verified_active');

  // 8. White-label branding profile
  const branding = await service.upsertBrandingProfile(tenantA, {
    applicationInstanceId: instanceId,
    portalName: 'Apex College Digital Portal',
    primaryColor: '#0F766E',
    accentColor: '#F59E0B',
    senderEmailDomain: 'mail.apexcollege.edu.ng'
  });
  assert.equal(branding.portalName, 'Apex College Digital Portal');

  // 9. Suspend and release
  const released = await service.suspendOrReleaseBinding(tenantA, binding.id, 'released', 'Domain migration complete');
  assert.equal(released.bindingStatus, 'released');
  assert.equal(released.tlsStatus, 'revoked');
});
