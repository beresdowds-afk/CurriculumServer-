import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { ServerSecretVault } from '../storageAndDatabaseManager';
import { PERMISSIONS } from '../authorization/permissions';
import {
  CANONICAL_BACKEND_SA,
  CANONICAL_GCP_PROJECT_ID,
  CANONICAL_GEMINI_AI_SA
} from '../security/identityAndWifGovernance';
import { paymentProviderSecretName } from '../paymentProviderProvisioning';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';
import {
  CloudKmsKeyManager,
  createScmeRouter,
  InMemoryKmsCryptoClient,
  InMemoryScmeSecretManagerAdapter,
  loadScmeRuntimeConfig,
  ScmeEncryptionProvider,
  ScmeError,
  ScmeService,
  type ScmeActorContext,
  type ScmePiamApprovalContext
} from './index';

const TEST_PROJECT = CANONICAL_GCP_PROJECT_ID;
const TEST_KMS_RESOURCE = `projects/${TEST_PROJECT}/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key`;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

const SUPER_ADMIN: ScmeActorContext = {
  actorId: 'security.operator@curriculumserver.com.ng',
  actorRole: 'SUPER_ADMIN',
  permissions: ['*'],
  correlationId: 'corr-scme-test-001'
};

function makePiamApproval(overrides: Partial<ScmePiamApprovalContext> = {}): ScmePiamApprovalContext {
  return {
    approvalId: `piam_appr_${randomBytes(6).toString('hex')}`,
    approverId: 'ciso.approver@curriculumserver.com.ng',
    approverRole: 'SECURITY_OFFICER',
    requesterId: SUPER_ADMIN.actorId,
    mfaVerified: true,
    approvedAt: new Date(Date.now() - 30_000).toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    justification: 'Authorized change window',
    ...overrides
  };
}

function configureVaultKeys(keys: Record<string, string>, activeKeyId: string): void {
  process.env.STORAGE_VAULT_KEYS = JSON.stringify(keys);
  process.env.STORAGE_VAULT_ACTIVE_KEY_ID = activeKeyId;
}

function createTestHarness() {
  const keyV1 = randomBytes(32).toString('base64');
  const keyV2 = randomBytes(32).toString('base64');
  configureVaultKeys({ v1: keyV1, v2: keyV2 }, 'v1');
  const kmsClient = new InMemoryKmsCryptoClient();
  kmsClient.registerKey(TEST_KMS_RESOURCE, 1);
  const kmsManager = new CloudKmsKeyManager({
    kmsKeyResource: TEST_KMS_RESOURCE,
    expectedProjectId: TEST_PROJECT,
    client: kmsClient
  });
  const encryptionProvider = new ScmeEncryptionProvider(kmsManager);
  const secretManager = new InMemoryScmeSecretManagerAdapter(TEST_PROJECT);
  const config = loadScmeRuntimeConfig({
    SCME_GCP_PROJECT_ID: TEST_PROJECT,
    SCME_GCP_REGION: 'europe-west1',
    SCME_KMS_KEY_RESOURCE: TEST_KMS_RESOURCE,
    SCME_GEMINI_AI_SERVICE_ACCOUNT: CANONICAL_GEMINI_AI_SA,
    SCME_SECRET_MANAGER_ENABLED: 'true',
    SCME_ENVIRONMENT: 'PRODUCTION'
  });
  const service = new ScmeService({
    config,
    encryptionProvider,
    secretManager
  });
  return { service, kmsClient, kmsManager, encryptionProvider, secretManager, keyV1, keyV2 };
}

// ---------------------------------------------------------------------------
// 1. AES-256-GCM encryption/decryption compatibility (ServerSecretVault + reEncrypt)
// ---------------------------------------------------------------------------
test('01. AES-256-GCM encryption/decryption compatibility & controlled vault key migration', () => {
  const { keyV1, keyV2 } = createTestHarness();
  configureVaultKeys({ v1: keyV1 }, 'v1');
  const legacyCiphertext = ServerSecretVault.encrypt('cmag_termii_live_payload_987654');

  // Upgraded vault with v2 active can decrypt v1 and migrate cleanly via reEncrypt
  configureVaultKeys({ v1: keyV1, v2: keyV2 }, 'v2');
  const provider = new ScmeEncryptionProvider();
  assert.equal(provider.decryptFromVault(legacyCiphertext), 'cmag_termii_live_payload_987654');

  const migrated = provider.reEncryptVaultEnvelope(legacyCiphertext);
  assert.equal(migrated.rotated, true);
  assert.equal(migrated.previousKeyId, 'v1');
  assert.equal(migrated.activeKeyId, 'v2');
  assert.equal(provider.decryptFromVault(migrated.envelope), 'cmag_termii_live_payload_987654');
});

// ---------------------------------------------------------------------------
// 2. KMS key access & envelope encryption configuration
// ---------------------------------------------------------------------------
test('02. Cloud KMS key validation, envelope encryption/decryption & KMS key-version rotation tracking', async () => {
  const { kmsClient, kmsManager } = createTestHarness();
  assert.equal(kmsManager.isConfigured(), true);
  const meta = kmsManager.getKeyMetadata();
  assert.equal(meta.projectId, TEST_PROJECT);
  assert.equal(meta.location, 'europe-west1');

  const wrapped = await kmsManager.envelopeEncrypt('top_secret_registrar_token_abc', 'cred-1:v1:PRODUCTION');
  assert.ok(wrapped.envelope.startsWith('kms-v1.'));
  assert.ok(wrapped.kmsKeyVersionName.endsWith('/cryptoKeyVersions/1'));

  const dec1 = await kmsManager.envelopeDecrypt(wrapped.envelope, 'cred-1:v1:PRODUCTION');
  assert.equal(dec1.plaintext, 'top_secret_registrar_token_abc');
  assert.equal(dec1.needsRewrap, false);

  // Rotate KMS key version and verify rewrap flag triggers
  kmsClient.rotateKeyVersion(TEST_KMS_RESOURCE);
  kmsManager.markKeyVersionRetired(wrapped.kmsKeyVersionName);
  const dec2 = await kmsManager.envelopeDecrypt(wrapped.envelope, 'cred-1:v1:PRODUCTION');
  assert.equal(dec2.plaintext, 'top_secret_registrar_token_abc');
  assert.equal(dec2.needsRewrap, true);
});

// ---------------------------------------------------------------------------
// 3. Invalid key configuration rejection (Vault & KMS fail closed)
// ---------------------------------------------------------------------------
test('03. Invalid vault key and invalid KMS resource configurations fail closed', async () => {
  delete process.env.STORAGE_VAULT_KEYS;
  delete process.env.STORAGE_VAULT_ACTIVE_KEY_ID;
  const provider = new ScmeEncryptionProvider();
  assert.equal(provider.validateVaultConfiguration().configured, false);
  assert.throws(() => provider.encryptForVault('cannot_encrypt'), (err: unknown) => {
    return err instanceof ScmeError && err.code === 'SCME_VAULT_CONFIGURATION_INVALID';
  });

  // Malformed KMS resource
  assert.throws(
    () =>
      new CloudKmsKeyManager({
        kmsKeyResource: 'not-a-valid-kms-key',
        expectedProjectId: TEST_PROJECT
      }),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_KMS_KEY_INVALID'
  );

  // Cross-project KMS resource rejected
  assert.throws(
    () =>
      new CloudKmsKeyManager({
        kmsKeyResource: 'projects/foreign-gcp-project-999/locations/europe-west1/keyRings/r/cryptoKeys/k',
        expectedProjectId: TEST_PROJECT
      }),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_KMS_KEY_INVALID'
  );
});

// ---------------------------------------------------------------------------
// 4. Secret registration (external intake + CSPRNG internal generation + one-time burn)
// ---------------------------------------------------------------------------
test('04. Secret registration supports external intake and CSPRNG internal generation with one-time plaintext burn', async () => {
  const { service } = createTestHarness();

  // Internal CSPRNG generation
  const gen = await service.registerCredential(
    {
      credentialName: 'platform.webhooks.signing_secret',
      credentialType: 'webhook_signing_secret',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'unified-backend',
      ownerTeam: 'Platform Security',
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      storageBackend: 'cloud_kms_envelope',
      originMode: 'internally_generated',
      purpose: 'HMAC webhook signing',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );
  assert.equal(gen.credential.status, 'active');
  assert.ok(gen.oneTimeSecretHandle);
  const revealedOnce = gen.oneTimeSecretHandle!.consumeOnce();
  assert.ok(revealedOnce.startsWith('whsec_'));
  assert.throws(() => gen.oneTimeSecretHandle!.consumeOnce(), /already been consumed/i);

  // External intake
  const ext = await service.registerCredential(
    {
      credentialName: 'domain.cloudflare.primary_token',
      credentialType: 'domain_registrar_credential',
      ownerClassification: 'INTEGRATION',
      ownerIdentifier: 'cloudflare',
      ownerTeam: 'Domain Operations',
      consumingServices: ['domain-manager'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      originMode: 'externally_issued',
      secretValue: 'cf_live_external_registrar_token_2026',
      purpose: 'DNS record management',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );
  assert.equal(ext.credential.status, 'active');
  assert.equal(ext.oneTimeSecretHandle, undefined);
});

// ---------------------------------------------------------------------------
// 5. Duplicate credential rejection
// ---------------------------------------------------------------------------
test('05. Duplicate credential registration within same scope is rejected', async () => {
  const { service } = createTestHarness();
  const payload = {
    credentialName: 'platform.internal.signing_key',
    credentialType: 'internal_signing_key' as const,
    ownerClassification: 'PLATFORM' as const,
    ownerIdentifier: 'unified-backend',
    ownerTeam: 'Platform Security',
    consumingServices: ['unified-backend'],
    environment: 'PRODUCTION' as const,
    originMode: 'internally_generated' as const,
    purpose: 'Internal JWT signing'
  };
  await service.registerCredential(payload, SUPER_ADMIN);
  await assert.rejects(
    () => service.registerCredential({ ...payload, idempotencyKey: 'different-key' }, SUPER_ADMIN),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_DUPLICATE_CREDENTIAL'
  );
});

// ---------------------------------------------------------------------------
// 6. Credential ownership validation
// ---------------------------------------------------------------------------
test('06. Credential ownership enforces TENANT tenantId requirement and blocks frontend direct secret consumption', async () => {
  const { service } = createTestHarness();
  await assert.rejects(
    () =>
      service.registerCredential(
        {
          credentialName: 'tenant.missing_id.secret',
          credentialType: 'api_key',
          ownerClassification: 'TENANT',
          ownerIdentifier: 'tenant:missing',
          ownerTeam: 'School Ops',
          consumingServices: ['unified-backend'],
          environment: 'PRODUCTION',
          originMode: 'internally_generated',
          purpose: 'Tenant API access'
        },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_OWNERSHIP_VIOLATION'
  );

  // Frontend service cannot consume secrets directly
  await assert.rejects(
    () =>
      service.registerCredential(
        {
          credentialName: 'frontend.forbidden.secret',
          credentialType: 'api_key',
          ownerClassification: 'APPLICATION',
          ownerIdentifier: 'curriculum-server',
          ownerTeam: 'Frontend',
          consumingServices: ['curriculum-server'],
          environment: 'PRODUCTION',
          originMode: 'internally_generated',
          purpose: 'Forbidden direct secret'
        },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_OWNERSHIP_VIOLATION'
  );
});

// ---------------------------------------------------------------------------
// 7. Cross-tenant access denial + alert emission
// ---------------------------------------------------------------------------
test('07. Cross-tenant access attempt is denied and emits critical security alert', async () => {
  const { service } = createTestHarness();
  const reg = await service.registerCredential(
    {
      credentialName: 'tenant.a.webhook_key',
      credentialType: 'webhook_signing_secret',
      ownerClassification: 'TENANT',
      ownerIdentifier: `tenant:${TENANT_A}`,
      ownerTeam: 'School Ops',
      tenantId: TENANT_A,
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      originMode: 'internally_generated',
      purpose: 'Tenant webhook verification',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );

  await assert.rejects(
    () =>
      service.authorizeAccess(
        {
          credentialId: reg.credential.id,
          consumingService: 'unified-backend',
          workloadIdentity: CANONICAL_BACKEND_SA,
          environment: 'PRODUCTION',
          tenantId: TENANT_B,
          purpose: 'Tenant webhook verification'
        },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_CROSS_TENANT_DENIED'
  );

  const alerts = service.listSecurityAlerts(SUPER_ADMIN);
  assert.ok(alerts.some(a => a.alertType === 'cross_tenant_access_violation' && a.severity === 'critical'));
});

// ---------------------------------------------------------------------------
// 8. Unregistered workload denial & arbitrary Secret Manager path block
// ---------------------------------------------------------------------------
test('08. Unregistered workload and arbitrary Secret Manager path lookup are denied', async () => {
  const { service } = createTestHarness();
  const reg = await service.registerCredential(
    {
      credentialName: 'platform.domain.key',
      credentialType: 'api_key',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'domain-manager',
      ownerTeam: 'Platform',
      consumingServices: ['domain-manager'],
      environment: 'PRODUCTION',
      originMode: 'internally_generated',
      purpose: 'Domain sync',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );

  await assert.rejects(
    () =>
      service.authorizeAccess(
        {
          credentialId: reg.credential.id,
          consumingService: 'domain-manager',
          workloadIdentity: `rogue-workload@${TEST_PROJECT}.iam.gserviceaccount.com`,
          environment: 'PRODUCTION',
          purpose: 'Domain sync'
        },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_UNREGISTERED_WORKLOAD'
  );

  await assert.rejects(
    () =>
      service.authorizeAccess(
        {
          credentialId: `projects/${TEST_PROJECT}/secrets/curriculum-postgres-runtime-url/versions/latest`,
          consumingService: 'unified-backend',
          workloadIdentity: CANONICAL_BACKEND_SA,
          environment: 'PRODUCTION',
          purpose: 'Bypass attempt'
        },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_ARBITRARY_SECRET_FETCH_DENIED'
  );
});

// ---------------------------------------------------------------------------
// 9. Wrong-environment access denial
// ---------------------------------------------------------------------------
test('09. Wrong-environment access request (STAGING requesting PRODUCTION secret) is denied', async () => {
  const { service } = createTestHarness();
  const reg = await service.registerCredential(
    {
      credentialName: 'prod.only.signing_key',
      credentialType: 'internal_signing_key',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'unified-backend',
      ownerTeam: 'Platform',
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      originMode: 'internally_generated',
      purpose: 'Prod signing',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );

  await assert.rejects(
    () =>
      service.authorizeAccess(
        {
          credentialId: reg.credential.id,
          consumingService: 'unified-backend',
          workloadIdentity: CANONICAL_BACKEND_SA,
          environment: 'STAGING',
          purpose: 'Prod signing'
        },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_ENVIRONMENT_MISMATCH'
  );
});

// ---------------------------------------------------------------------------
// 10. Suspended credential denial
// ---------------------------------------------------------------------------
test('10. Suspended credential blocks runtime access immediately', async () => {
  const { service } = createTestHarness();
  const reg = await service.registerCredential(
    {
      credentialName: 'platform.suspendable.key',
      credentialType: 'api_key',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'unified-backend',
      ownerTeam: 'Platform',
      consumingServices: ['unified-backend'],
      environment: 'STAGING',
      originMode: 'internally_generated',
      purpose: 'Staging API',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );

  await service.suspendCredential(reg.credential.id, 'Security investigation hold', SUPER_ADMIN);
  await assert.rejects(
    () =>
      service.authorizeAccess(
        {
          credentialId: reg.credential.id,
          consumingService: 'unified-backend',
          workloadIdentity: CANONICAL_BACKEND_SA,
          environment: 'STAGING',
          purpose: 'Staging API'
        },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_CREDENTIAL_SUSPENDED'
  );
});

// ---------------------------------------------------------------------------
// 11. Revoked credential denial & permanent non-reactivation invariant
// ---------------------------------------------------------------------------
test('11. Revoked credential blocks access and cannot be reactivated by ordinary retry', async () => {
  const { service } = createTestHarness();
  const reg = await service.registerCredential(
    {
      credentialName: 'platform.revokable.key',
      credentialType: 'api_key',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'unified-backend',
      ownerTeam: 'Platform',
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      originMode: 'internally_generated',
      purpose: 'Prod integration',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );

  await service.revokeCredential(
    {
      credentialId: reg.credential.id,
      reason: 'Decommissioned endpoint',
      piamApproval: makePiamApproval()
    },
    SUPER_ADMIN
  );

  await assert.rejects(
    () =>
      service.authorizeAccess(
        {
          credentialId: reg.credential.id,
          consumingService: 'unified-backend',
          workloadIdentity: CANONICAL_BACKEND_SA,
          environment: 'PRODUCTION',
          purpose: 'Prod integration'
        },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_CREDENTIAL_REVOKED'
  );

  // Ordinary activation retry MUST fail
  await assert.rejects(
    () => service.activateCredential(reg.credential.id, SUPER_ADMIN),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_CREDENTIAL_REVOKED'
  );
});

// ---------------------------------------------------------------------------
// 12. Successful authorized access with single-use lease resolution
// ---------------------------------------------------------------------------
test('12. Authorized workload receives short-lived lease and resolves encrypted secret once', async () => {
  const { service } = createTestHarness();
  const reg = await service.registerCredential(
    {
      credentialName: 'tenant.a.cmag_gateway',
      credentialType: 'smtp_gateway_credential',
      ownerClassification: 'TENANT',
      ownerIdentifier: `tenant:${TENANT_A}`,
      ownerTeam: 'Messaging Ops',
      tenantId: TENANT_A,
      consumingServices: ['cmag'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      originMode: 'externally_issued',
      secretValue: 'sendchamp_live_secret_value_001',
      purpose: 'SMS dispatch',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );

  await service.createAccessPolicy(
    {
      policyName: 'tenant-a-cmag-sms',
      consumingService: 'cmag',
      workloadIdentity: CANONICAL_BACKEND_SA,
      credentialId: reg.credential.id,
      credentialType: 'smtp_gateway_credential',
      ownerClassification: 'TENANT',
      tenantId: TENANT_A,
      environment: 'PRODUCTION',
      allowedPurposes: ['SMS dispatch'],
      requirePiam: false,
      maxLeaseSeconds: 300,
      active: true
    },
    SUPER_ADMIN,
    makePiamApproval({ operationType: 'scme_policy_mutation', targetCredentialId: reg.credential.id })
  );

  const authz = await service.authorizeAccess(
    {
      credentialId: reg.credential.id,
      consumingService: 'cmag',
      workloadIdentity: CANONICAL_BACKEND_SA,
      environment: 'PRODUCTION',
      tenantId: TENANT_A,
      purpose: 'SMS dispatch'
    },
    SUPER_ADMIN
  );
  assert.equal(authz.authorized, true);
  assert.ok(authz.leaseId.startsWith('lease_'));
  assert.ok(authz.resolveSecretValue);

  const secretValue = await authz.resolveSecretValue!();
  assert.equal(secretValue, 'sendchamp_live_secret_value_001');
  // Second resolve on same single-use lease must fail
  await assert.rejects(() => authz.resolveSecretValue!(), /already been resolved/i);
});

// ---------------------------------------------------------------------------
// 13. Secret version creation, enumeration, disable & destroy
// ---------------------------------------------------------------------------
test('13. Secret Manager adapter supports version creation, enumeration, state inspection, disable and destroy', async () => {
  const { secretManager } = createTestHarness();
  const meta = await secretManager.registerSecret('curriculum-scme-prod-webhook-key', { env: 'production' });
  const v1 = await secretManager.addSecretVersion(meta.name, 'secret-payload-v1');
  const v2 = await secretManager.addSecretVersion(meta.name, 'secret-payload-v2');

  const versions = await secretManager.listSecretVersions(meta.name);
  assert.equal(versions.length, 2);
  assert.equal(versions[0].state, 'ENABLED');
  assert.equal(await secretManager.readSecretVersion(v2), 'secret-payload-v2');

  const disabled = await secretManager.disableSecretVersion(v1);
  assert.equal(disabled.state, 'DISABLED');
  await assert.rejects(() => secretManager.readSecretVersion(v1));

  const destroyed = await secretManager.destroySecretVersion(v1);
  assert.equal(destroyed.state, 'DESTROYED');
});

// ---------------------------------------------------------------------------
// 14. Controlled 8-step overlap-safe credential rotation
// ---------------------------------------------------------------------------
test('14. Controlled 8-step credential rotation validates replacement before activation and supports overlap retirement', async () => {
  const { service } = createTestHarness();
  const reg = await service.registerCredential(
    {
      credentialName: 'domain.cloudflare.prod_api',
      credentialType: 'domain_registrar_credential',
      ownerClassification: 'INTEGRATION',
      ownerIdentifier: 'cloudflare',
      ownerTeam: 'Infrastructure',
      consumingServices: ['domain-manager'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      originMode: 'externally_issued',
      secretValue: 'cf_token_initial_v1_valid',
      purpose: 'DNS orchestration',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );

  const rotated = await service.rotateCredential(
    {
      credentialId: reg.credential.id,
      trigger: 'manual',
      strategy: 'overlapping',
      overlapWindowSeconds: 1800,
      replacementSecretValue: 'cf_token_rotated_v2_valid',
      piamApproval: makePiamApproval(),
      reason: 'Quarterly scheduled rotation',
      externalValidator: async ({ candidateSecretValue }) => ({
        valid: candidateSecretValue.includes('rotated_v2'),
        summary: 'Cloudflare /user/tokens/verify passed'
      }),
      consumerCompatibilityVerifier: async () => ({
        compatible: true,
        summary: 'domain-manager verified candidate compatibility'
      })
    },
    SUPER_ADMIN
  );

  assert.equal(rotated.credential.activeVersionNumber, 2);
  assert.equal(rotated.activeVersion.status, 'active');
  assert.equal(rotated.previousVersion?.status, 'previous');
  assert.equal(rotated.retiredPreviousVersion, false);

  // Step 8: Retire previous overlap version
  const retired = await service.retirePreviousVersion(reg.credential.id, SUPER_ADMIN);
  assert.equal(retired.retiredVersion.status, 'disabled');
});

// ---------------------------------------------------------------------------
// 15. Rotation rollback (failed provider validation preserves working credential + manual rollback)
// ---------------------------------------------------------------------------
test('15. Failed rotation validation automatically rolls back and preserves working active credential', async () => {
  const { service } = createTestHarness();
  const reg = await service.registerCredential(
    {
      credentialName: 'domain.namecheap.prod_api',
      credentialType: 'domain_registrar_credential',
      ownerClassification: 'INTEGRATION',
      ownerIdentifier: 'namecheap',
      ownerTeam: 'Infrastructure',
      consumingServices: ['domain-manager'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      originMode: 'externally_issued',
      secretValue: 'namecheap_working_v1_secret',
      purpose: 'Domain registration',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );

  await assert.rejects(
    () =>
      service.rotateCredential(
        {
          credentialId: reg.credential.id,
          trigger: 'manual',
          replacementSecretValue: 'namecheap_broken_v2_secret',
          piamApproval: makePiamApproval(),
          reason: 'Rotation with bad candidate',
          externalValidator: async () => ({
            valid: false,
            summary: 'Registrar rejected candidate API key (HTTP 401)'
          })
        },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_ROTATION_FAILED_ROLLED_BACK'
  );

  // Active version MUST still be v1 and still resolve the working secret
  const detail = service.getCredentialDetail(reg.credential.id, SUPER_ADMIN);
  assert.equal(detail.credential.activeVersionNumber, 1);
  assert.equal(detail.credential.status, 'active');

  await service.createAccessPolicy(
    {
      policyName: 'domain-namecheap-prod-policy',
      consumingService: 'domain-manager',
      workloadIdentity: CANONICAL_BACKEND_SA,
      credentialId: reg.credential.id,
      credentialType: 'domain_registrar_credential',
      ownerClassification: 'INTEGRATION',
      tenantId: null,
      environment: 'PRODUCTION',
      allowedPurposes: ['Domain registration'],
      requirePiam: false,
      maxLeaseSeconds: 300,
      active: true
    },
    SUPER_ADMIN,
    makePiamApproval({ operationType: 'scme_policy_mutation', targetCredentialId: reg.credential.id })
  );

  const authz = await service.authorizeAccess(
    {
      credentialId: reg.credential.id,
      consumingService: 'domain-manager',
      workloadIdentity: CANONICAL_BACKEND_SA,
      environment: 'PRODUCTION',
      purpose: 'Domain registration'
    },
    SUPER_ADMIN
  );
  assert.equal(await authz.resolveSecretValue!(), 'namecheap_working_v1_secret');

  // Also verify explicit post-activation rollback
  await service.rotateCredential(
    {
      credentialId: reg.credential.id,
      trigger: 'manual',
      strategy: 'overlapping',
      replacementSecretValue: 'namecheap_v3_candidate_valid',
      piamApproval: makePiamApproval(),
      reason: 'Good candidate'
    },
    SUPER_ADMIN
  );
  const rb = await service.rollbackCredential(
    reg.credential.id,
    'Downstream latency anomaly detected',
    SUPER_ADMIN,
    makePiamApproval()
  );
  assert.equal(rb.credential.activeVersionNumber, 1);
});

// ---------------------------------------------------------------------------
// 16. Emergency revocation with consumer notification and version destruction
// ---------------------------------------------------------------------------
test('16. Emergency revocation disables/destroys versions, emits critical alert, and notifies consuming services', async () => {
  const { service } = createTestHarness();
  const reg = await service.registerCredential(
    {
      credentialName: 'platform.compromised.webhook_key',
      credentialType: 'webhook_signing_secret',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'unified-backend',
      ownerTeam: 'Platform Security',
      consumingServices: ['unified-backend', 'cs-iime'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      originMode: 'internally_generated',
      purpose: 'Internal webhook auth',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );

  const revoked = await service.revokeCredential(
    {
      credentialId: reg.credential.id,
      reason: 'Suspected compromise during incident INC-2026-091',
      emergency: true,
      destroyVersions: true,
      piamApproval: makePiamApproval()
    },
    SUPER_ADMIN
  );

  assert.equal(revoked.credential.status, 'revoked');
  const notifications = service.getRevocationNotifications();
  assert.ok(notifications.some(n => n.credentialId === reg.credential.id && n.action === 'revoked'));
  const alerts = service.listSecurityAlerts(SUPER_ADMIN);
  assert.ok(alerts.some(a => a.alertType === 'compromise_emergency_revocation' && a.severity === 'critical'));
});

// ---------------------------------------------------------------------------
// 17. PIAM approval enforcement (missing, self-approval, replay rejected; valid independent succeeds)
// ---------------------------------------------------------------------------
test('17. PIAM enforcement blocks missing approval, self-approval (SoD), and replayed approval tokens', async () => {
  const { service } = createTestHarness();
  const reg = await service.registerCredential(
    {
      credentialName: 'prod.piam.enforced.key',
      credentialType: 'internal_signing_key',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'unified-backend',
      ownerTeam: 'Security',
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      originMode: 'internally_generated',
      purpose: 'Prod signing',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );

  // Missing approval
  await assert.rejects(
    () =>
      service.rotateCredential(
        { credentialId: reg.credential.id, trigger: 'manual', reason: 'Missing PIAM' },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PIAM_APPROVAL_REQUIRED'
  );

  // Self-approval (Separation of Duties violation)
  await assert.rejects(
    () =>
      service.rotateCredential(
        {
          credentialId: reg.credential.id,
          trigger: 'manual',
          reason: 'Self approval attempt',
          piamApproval: makePiamApproval({ approverId: SUPER_ADMIN.actorId })
        },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_SEPARATION_OF_DUTIES_VIOLATION'
  );

  // Valid independent MFA approval succeeds once, then replay is rejected
  const singleUseApproval = makePiamApproval();
  const ok = await service.rotateCredential(
    {
      credentialId: reg.credential.id,
      trigger: 'manual',
      reason: 'Approved rotation',
      piamApproval: singleUseApproval
    },
    SUPER_ADMIN
  );
  assert.equal(ok.credential.activeVersionNumber, 2);

  await assert.rejects(
    () =>
      service.rotateCredential(
        {
          credentialId: reg.credential.id,
          trigger: 'manual',
          reason: 'Replayed approval token',
          piamApproval: singleUseApproval
        },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PIAM_APPROVAL_INVALID'
  );
});

// ---------------------------------------------------------------------------
// 18. Central IAM permission enforcement
// ---------------------------------------------------------------------------
test('18. Central IAM enforces granular scme.* permissions per operation', async () => {
  const { service } = createTestHarness();
  const readOnlyActor: ScmeActorContext = {
    actorId: 'auditor@curriculumserver.com.ng',
    actorRole: 'COMPLIANCE_AUDITOR',
    permissions: [PERMISSIONS.scmeCredentialsRead, PERMISSIONS.scmeAuditRead]
  };

  // Can list credentials and read audit events
  assert.ok(Array.isArray(service.listCredentials(readOnlyActor)));
  assert.ok(Array.isArray(service.listAuditEvents(readOnlyActor)));

  // Cannot register, rotate, or manage policies
  await assert.rejects(
    () =>
      service.registerCredential(
        {
          credentialName: 'unauthorized.reg',
          credentialType: 'api_key',
          ownerClassification: 'PLATFORM',
          ownerIdentifier: 'unified-backend',
          ownerTeam: 'Audit',
          consumingServices: ['unified-backend'],
          environment: 'DEVELOPMENT',
          originMode: 'internally_generated',
          purpose: 'Not allowed'
        },
        readOnlyActor
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PERMISSION_DENIED'
  );

  await assert.rejects(
    () =>
      service.createRotationPolicy(
        {
          policyName: 'Unauthorized policy',
          credentialType: 'api_key',
          environment: 'DEVELOPMENT',
          rotationIntervalDays: 30,
          overlapWindowSeconds: 600,
          strategy: 'overlapping',
          requirePiamApproval: false,
          requireProviderValidation: false,
          autoRetireOldVersion: true
        },
        readOnlyActor
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PERMISSION_DENIED'
  );
});

// ---------------------------------------------------------------------------
// 19. Audit immutability & TamperEvidentAuditService hash-chain verification
// ---------------------------------------------------------------------------
test('19. Tamper-evident audit ledger preserves hash-chain integrity across CS-SCME operations', async () => {
  TamperEvidentAuditService.clearLedger();
  const { service } = createTestHarness();
  await service.registerCredential(
    {
      credentialName: 'audit.verified.secret',
      credentialType: 'api_key',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'unified-backend',
      ownerTeam: 'Security',
      consumingServices: ['unified-backend'],
      environment: 'DEVELOPMENT',
      originMode: 'internally_generated',
      purpose: 'Audit chain test',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );

  const integrity = TamperEvidentAuditService.verifyLedgerIntegrity();
  assert.equal(integrity.isValid, true);
  assert.ok(integrity.totalRecords >= 3);
  const events = service.listAuditEvents(SUPER_ADMIN);
  assert.ok(events.every(e => Boolean(e.entryHash && e.signature)));
});

// ---------------------------------------------------------------------------
// 20. Plaintext secret leakage prevention
// ---------------------------------------------------------------------------
test('20. Plaintext secret values never leak into GET inventory, detail, audit events, alerts, or errors', async () => {
  const { service } = createTestHarness();
  const sentinelSecret = 'SUPER_SENSITIVE_LIVE_SECRET_999888777666';

  const reg = await service.registerCredential(
    {
      credentialName: 'leak.check.secret',
      credentialType: 'domain_registrar_credential',
      ownerClassification: 'INTEGRATION',
      ownerIdentifier: 'cloudflare',
      ownerTeam: 'Security',
      consumingServices: ['domain-manager'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      originMode: 'externally_issued',
      secretValue: sentinelSecret,
      purpose: 'Leakage check',
      autoValidateAndActivate: true,
      metadata: {
        provider: 'cloudflare',
        api_key: sentinelSecret // Should be redacted automatically
      }
    },
    SUPER_ADMIN
  );

  const serializedSurface = JSON.stringify({
    inventory: service.listCredentials(SUPER_ADMIN),
    detail: service.getCredentialDetail(reg.credential.id, SUPER_ADMIN),
    audit: service.listAuditEvents(SUPER_ADMIN),
    alerts: service.listSecurityAlerts(SUPER_ADMIN),
    operations: service.listOperations(SUPER_ADMIN)
  });

  assert.equal(serializedSurface.includes(sentinelSecret), false);
});

// ---------------------------------------------------------------------------
// 21. CMAG integration regression (ServerSecretVault compatibility)
// ---------------------------------------------------------------------------
test('21. CMAG existing ServerSecretVault-encrypted credentials map non-destructively into CS-SCME', async () => {
  const { service } = createTestHarness();
  const existingCmagCiphertext = ServerSecretVault.encrypt(JSON.stringify({ apiKey: 'termii_live_key_xyz', sender: 'CURRICULUM' }));

  const mapped = await service.mapExistingCmagCredentialReference(
    {
      providerKey: 'termii',
      tenantId: TENANT_A,
      environment: 'PRODUCTION',
      encryptedVaultEnvelope: existingCmagCiphertext
    },
    SUPER_ADMIN
  );

  assert.equal(mapped.credential.status, 'active');
  assert.equal(mapped.credential.originMode, 'legacy_mapped');
  await service.createAccessPolicy(
    {
      policyName: 'tenant-a-cmag-termii-policy',
      consumingService: 'cmag',
      workloadIdentity: CANONICAL_BACKEND_SA,
      credentialId: mapped.credential.id,
      credentialType: 'smtp_gateway_credential',
      ownerClassification: 'TENANT',
      tenantId: TENANT_A,
      environment: 'PRODUCTION',
      allowedPurposes: ['SMS dispatch'],
      requirePiam: false,
      maxLeaseSeconds: 300,
      active: true
    },
    SUPER_ADMIN,
    makePiamApproval({ operationType: 'scme_policy_mutation', targetCredentialId: mapped.credential.id })
  );

  const authz = await service.authorizeAccess(
    {
      credentialId: mapped.credential.id,
      consumingService: 'cmag',
      workloadIdentity: CANONICAL_BACKEND_SA,
      environment: 'PRODUCTION',
      tenantId: TENANT_A,
      purpose: 'SMS dispatch'
    },
    SUPER_ADMIN
  );
  const decrypted = JSON.parse(await authz.resolveSecretValue!()) as { apiKey: string };
  assert.equal(decrypted.apiKey, 'termii_live_key_xyz');
});

// ---------------------------------------------------------------------------
// 22. Payment provider provisioning integration regression
// ---------------------------------------------------------------------------
test('22. Payment provider credential registration preserves tenant-scoped curriculum-payment Secret Manager naming', async () => {
  const { service } = createTestHarness();
  const expectedSecretName = paymentProviderSecretName(TEST_PROJECT, TENANT_A, 'paystack');
  const reg = await service.registerPaymentProviderCredential(
    {
      tenantId: TENANT_A,
      provider: 'paystack',
      environment: 'PRODUCTION',
      credentialBundleJson: JSON.stringify({ secretKey: 'sk_live_tenant_a_123456', publicKey: 'pk_live_tenant_a' })
    },
    SUPER_ADMIN
  );

  assert.equal(reg.credential.secretResourceRef, expectedSecretName);
  assert.equal(reg.credential.ownerClassification, 'TENANT');
  assert.equal(reg.credential.tenantId, TENANT_A);
  assert.ok(reg.version.backendVersionRef.startsWith(`${expectedSecretName}/versions/`));
});

// ---------------------------------------------------------------------------
// 23. AI Gateway keyless impersonation integration regression
// ---------------------------------------------------------------------------
test('23. AI Gateway is registered as keyless impersonation only and rejects static API keys', async () => {
  const { service } = createTestHarness();
  const creds = service.listCredentials(SUPER_ADMIN, { consumingService: 'ai-gateway' });
  const aiRef = creds.find(c => c.credentialName === 'platform.ai.vertex_gemini_impersonation');
  assert.ok(aiRef);
  assert.equal(aiRef!.storageBackend, 'keyless_workload_identity');
  assert.ok(aiRef!.secretResourceRef.includes(CANONICAL_GEMINI_AI_SA));

  await assert.rejects(
    () =>
      service.registerCredential(
        {
          credentialName: 'ai.static.gemini_key',
          credentialType: 'api_key',
          ownerClassification: 'PLATFORM',
          ownerIdentifier: 'ai-gateway',
          ownerTeam: 'AI',
          consumingServices: ['ai-gateway'],
          environment: 'PRODUCTION',
          originMode: 'externally_issued',
          secretValue: 'AIzaSyFakeStaticKeyShouldFail',
          purpose: 'Prohibited static AI key'
        },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_OWNERSHIP_VIOLATION'
  );
});

// ---------------------------------------------------------------------------
// 24. Database provisioning regression (CSPRNG strong password generation)
// ---------------------------------------------------------------------------
test('24. Database provisioning generates high-entropy CSPRNG password and stores it encrypted', async () => {
  const { service } = createTestHarness();
  const provisioned = await service.provisionDatabaseCredential(
    {
      tenantId: TENANT_A,
      databaseName: 'school_alpha_db',
      environment: 'PRODUCTION',
      storageBackend: 'cloud_kms_envelope'
    },
    SUPER_ADMIN
  );

  assert.equal(provisioned.credential.credentialType, 'database_password');
  assert.equal(provisioned.credential.status, 'active');
  assert.ok(provisioned.oneTimeSecretHandle);
  const generatedPassword = provisioned.oneTimeSecretHandle!.consumeOnce();
  assert.ok(generatedPassword.length >= 36);
  assert.match(generatedPassword, /[A-Z]/);
  assert.match(generatedPassword, /[a-z]/);
  assert.match(generatedPassword, /[0-9]/);
  assert.match(generatedPassword, /[!@#$%^&*()-_=+]/);
});

// ---------------------------------------------------------------------------
// 25. Service-to-service OIDC authentication on /api/v1/scme/access/authorize
// ---------------------------------------------------------------------------
test('25. Service-to-service OIDC authentication authorizes verified Google identity tokens and rejects invalid tokens', async () => {
  const { service } = createTestHarness();
  const reg = await service.registerCredential(
    {
      credentialName: 'service.oidc.test_secret',
      credentialType: 'internal_signing_key',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'unified-backend',
      ownerTeam: 'Platform',
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      originMode: 'internally_generated',
      purpose: 'Service auth test',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );

  await service.createAccessPolicy(
    {
      policyName: 'service-oidc-test-policy',
      consumingService: 'unified-backend',
      workloadIdentity: CANONICAL_BACKEND_SA,
      credentialId: reg.credential.id,
      credentialType: 'internal_signing_key',
      ownerClassification: 'PLATFORM',
      tenantId: null,
      environment: 'PRODUCTION',
      allowedPurposes: ['Service auth test'],
      requirePiam: false,
      maxLeaseSeconds: 300,
      active: true
    },
    SUPER_ADMIN,
    makePiamApproval({ operationType: 'scme_policy_mutation', targetCredentialId: reg.credential.id })
  );

  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/scme',
    createScmeRouter({
      scmeService: service,
      verifyServiceToken: async (token, expectedAudience) => {
        if (token === 'valid-google-oidc-token' && expectedAudience === service.config.serviceAudience) {
          return {
            email: CANONICAL_BACKEND_SA,
            audience: expectedAudience,
            subject: '100000000000000000001'
          };
        }
        return undefined;
      }
    })
  );

  const server = app.listen(0);
  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1/scme`;

    // Missing token -> 401
    const noTokenRes = await fetch(`${baseUrl}/access/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        credentialId: reg.credential.id,
        consumingService: 'unified-backend',
        environment: 'PRODUCTION',
        purpose: 'Service auth test'
      })
    });
    assert.equal(noTokenRes.status, 401);

    // Invalid token -> 401
    const badTokenRes = await fetch(`${baseUrl}/access/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer forged-oidc-token'
      },
      body: JSON.stringify({
        credentialId: reg.credential.id,
        consumingService: 'unified-backend',
        environment: 'PRODUCTION',
        purpose: 'Service auth test'
      })
    });
    assert.equal(badTokenRes.status, 401);

    // Valid OIDC token -> 200 with metadata lease (and zero plaintext in HTTP JSON)
    const validRes = await fetch(`${baseUrl}/access/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Serverless-Authorization': 'Bearer valid-google-oidc-token'
      },
      body: JSON.stringify({
        credentialId: reg.credential.id,
        consumingService: 'unified-backend',
        environment: 'PRODUCTION',
        purpose: 'Service auth test'
      })
    });
    assert.equal(validRes.status, 200);
    const body = (await validRes.json()) as { success: boolean; data: { authorized: boolean; leaseId: string } };
    assert.equal(body.success, true);
    assert.equal(body.data.authorized, true);
    assert.ok(body.data.leaseId.startsWith('lease_'));
  } finally {
    server.close();
  }
});
