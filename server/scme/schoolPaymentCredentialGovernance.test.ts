/**
 * Automated Verification Suite: School Payment-Provider Credential Installation,
 * Cloud KMS Envelope Encryption, SCME Governance, Authenticated School-Admin API,
 * School Payment Provider Runtime Service, and Reusable Runtime Job Integration.
 *
 * Covers all 18 mandatory security, isolation, lifecycle, failure-mode,
 * truthfulness, and architectural boundary requirements.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import { CloudKmsKeyManager, InMemoryKmsCryptoClient, type KmsCryptoClient } from './kmsKeyManagement';
import { ScmeEncryptionProvider } from './encryptionProvider';
import {
  InMemoryScmeSchoolPaymentCredentialRepository,
  ScmeSchoolPaymentCredentialService,
  SchoolPaymentCredentialError
} from './schoolPaymentCredentialService';
import {
  InMemorySchoolIdentityBindingRegistry,
  SchoolPaymentRuntimeProvisioningService,
  InProcessScmeRuntimeCredentialClient,
  HmacSchoolRuntimeAuthVerifier,
  InMemorySchoolPaymentRuntimeStore,
  runSchoolPaymentRuntimeJob,
  createSchoolPaymentCredentialsRouter,
  createSchoolPaymentRuntimeAdapters
} from '../schoolPaymentRuntime';
import {
  SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
  type SchoolPaymentRuntimeRequest
} from '../../packages/shared-types/src/schoolPaymentRuntime';

const KMS_KEY_RESOURCE =
  'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key';
const WORKLOAD_ASSERTION_SECRET = 'scme-workload-assertion-test-secret-at-least-32-bytes!!';
const RUNTIME_AUTH_SECRET = 'school-payment-runtime-exec-auth-secret-32-bytes-minimum!!';
const PROJECT_ID = 'curious-subject-477114-e4';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_A = '22222222-2222-4222-8222-222222222222';
const INSTANCE_A = `school-${SCHOOL_A}`;
const SA_A = `school-pay-rt-alpha@${PROJECT_ID}.iam.gserviceaccount.com`;

const TENANT_B = '33333333-3333-4333-8333-333333333333';
const SCHOOL_B = '44444444-4444-4444-8444-444444444444';
const INSTANCE_B = `school-${SCHOOL_B}`;
const SA_B = `school-pay-rt-beta@${PROJECT_ID}.iam.gserviceaccount.com`;

const PAYSTACK_LIVE_SECRET = 'sk_live_alpha_super_secret_9876543210abcdef';
const PAYSTACK_LIVE_SECRET_V2 = 'sk_live_alpha_rotated_v2_fedcba0123456789';
const PAYSTACK_SANDBOX_SECRET = 'sk_test_alpha_sandbox_secret_1234567890abcd';
const PAYSTACK_WEBHOOK_SECRET = 'whsec_alpha_paystack_webhook_signing_secret_001';
const FLW_LIVE_SECRET = 'FLWSECK-alpha_live_secret_99887766554433221100-X';

function createKmsProvider(kmsClient?: KmsCryptoClient) {
  let client = kmsClient;
  if (!client) {
    const inMem = new InMemoryKmsCryptoClient();
    inMem.registerKey(KMS_KEY_RESOURCE, 1);
    client = inMem;
  }
  const kmsManager = new CloudKmsKeyManager({
    kmsKeyResource: KMS_KEY_RESOURCE,
    expectedProjectId: PROJECT_ID,
    expectedLocation: 'europe-west1',
    client
  });
  return {
    kmsClient: client,
    kmsManager,
    encryptionProvider: new ScmeEncryptionProvider(kmsManager)
  };
}

function makePrincipal(opts: {
  userId: string;
  tenantId: string;
  schoolId: string;
  roleCode: string;
  permissions: string[];
}): AuthorizedPrincipal {
  return {
    userId: opts.userId,
    tenantId: opts.tenantId,
    roles: [opts.roleCode],
    grants: [
      {
        roleCode: opts.roleCode,
        permissions: opts.permissions,
        scopes: [{ resourceType: 'school', resourceId: opts.schoolId }]
      }
    ]
  } as unknown as AuthorizedPrincipal;
}

async function startTestApp(deps: {
  service: ScmeSchoolPaymentCredentialService;
  ownedSchools: Map<string, string>; // schoolId -> tenantId
}) {
  const app = express();
  app.use(express.json());

  // Test auth injector reading serialized principal header
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const raw = req.headers['x-test-principal'];
    if (typeof raw === 'string' && raw.trim()) {
      req.authorizedPrincipal = JSON.parse(raw) as AuthorizedPrincipal;
    }
    req.correlationId = `corr-${randomUUID()}`;
    next();
  });

  const authorizationMiddleware = {
    requirePermission: (permission: string) => (req: Request, res: Response, next: NextFunction) => {
      const p = req.authorizedPrincipal;
      if (!p || !p.grants.some(g => g.permissions.includes(permission))) {
        res.status(403).json({ success: false, code: 'FORBIDDEN', error: 'Permission denied.' });
        return;
      }
      next();
    }
  };

  app.use(
    '/api/v1',
    createSchoolPaymentCredentialsRouter({
      getPool: () => undefined,
      authorizationMiddleware,
      getCredentialService: () => deps.service,
      resolveOwnedSchool: async (principal, schoolId) => {
        const ownerTenant = deps.ownedSchools.get(schoolId);
        if (!ownerTenant || ownerTenant !== principal.tenantId) return null;
        return { schoolId, schoolInstanceId: `school-${schoolId}` };
      }
    })
  );

  const server = await new Promise<Server>((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  };
}

// =========================================================================
// TESTS 1–6: Authenticated Admin Install, RBAC, Cross-School Denial,
// Cloud KMS Encryption, Zero Plaintext in APIs/Logs/Errors/Audit
// =========================================================================
test('1-6: Authorized admin installs encrypted credentials; unauthorized & cross-school blocked; zero plaintext in DB, API, logs, errors, or audit', async () => {
  const repo = new InMemoryScmeSchoolPaymentCredentialRepository();
  const { encryptionProvider, kmsClient } = createKmsProvider();
  const logs: Record<string, unknown>[] = [];

  const service = new ScmeSchoolPaymentCredentialService({
    repository: repo,
    encryptionProvider,
    requireKmsEnvelope: true,
    workloadAssertionSigningSecret: WORKLOAD_ASSERTION_SECRET,
    onLog: entry => logs.push(entry),
    connectionVerifier: async ({ credentials }) => {
      // Intentionally throw an error containing the raw secret to prove SCME redacts it!
      if (credentials.secretKey === PAYSTACK_LIVE_SECRET) {
        return {
          verified: false,
          supported: true,
          providerStatus: 'provider_error',
          message: `Provider rejected Authorization: Bearer ${PAYSTACK_LIVE_SECRET}`
        };
      }
      return {
        verified: true,
        supported: true,
        providerStatus: 'healthy',
        accountReference: 'ACCT_ALPHA_001',
        message: 'Verified'
      };
    }
  });

  const ownedSchools = new Map<string, string>([
    [SCHOOL_A, TENANT_A],
    [SCHOOL_B, TENANT_B]
  ]);
  const testApp = await startTestApp({ service, ownedSchools });

  const adminA = makePrincipal({
    userId: 'admin-a@alpha.edu',
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    roleCode: 'school_admin',
    permissions: [
      PERMISSIONS.schoolFinanceSettlementRead,
      PERMISSIONS.schoolFinanceSettlementManage
    ]
  });
  const teacherA = makePrincipal({
    userId: 'teacher-a@alpha.edu',
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    roleCode: 'teacher',
    permissions: [PERMISSIONS.schoolFinanceSettlementManage] // Even with permission, teacher role is blocked!
  });
  const adminB = makePrincipal({
    userId: 'admin-b@beta.edu',
    tenantId: TENANT_B,
    schoolId: SCHOOL_B,
    roleCode: 'school_admin',
    permissions: [
      PERMISSIONS.schoolFinanceSettlementRead,
      PERMISSIONS.schoolFinanceSettlementManage
    ]
  });

  try {
    // 2. Unauthorized user (unauthenticated + teacher role) blocked
    const unauthRes = await fetch(
      `${testApp.baseUrl}/api/v1/school-payment-credentials/schools/${SCHOOL_A}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'paystack',
          environment: 'live',
          credentials: { secretKey: PAYSTACK_LIVE_SECRET }
        })
      }
    );
    assert.equal(unauthRes.status, 403);

    const teacherRes = await fetch(
      `${testApp.baseUrl}/api/v1/school-payment-credentials/schools/${SCHOOL_A}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-test-principal': JSON.stringify(teacherA)
        },
        body: JSON.stringify({
          provider: 'paystack',
          environment: 'live',
          credentials: { secretKey: PAYSTACK_LIVE_SECRET }
        })
      }
    );
    assert.equal(teacherRes.status, 403);

    // 1. Authorized school admin installs Paystack live credentials for own school
    const installRes = await fetch(
      `${testApp.baseUrl}/api/v1/school-payment-credentials/schools/${SCHOOL_A}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'install-alpha-paystack-live-01',
          'x-test-principal': JSON.stringify(adminA)
        },
        body: JSON.stringify({
          provider: 'paystack',
          environment: 'live',
          credentials: {
            publicKey: 'pk_live_alpha_public_key_123456',
            secretKey: PAYSTACK_LIVE_SECRET,
            subaccountCode: 'ACCT_ALPHA_001'
          },
          webhookSecret: PAYSTACK_WEBHOOK_SECRET
        })
      }
    );
    assert.equal(installRes.status, 201);
    const installText = await installRes.text();
    // 5. Plaintext credentials NEVER returned in API response
    assert.equal(installText.includes(PAYSTACK_LIVE_SECRET), false);
    assert.equal(installText.includes(PAYSTACK_WEBHOOK_SECRET), false);
    const installJson = JSON.parse(installText);
    const credentialId = installJson.data.config.credentialId as string;
    assert.equal(installJson.data.config.lifecycleState, 'installed');
    assert.equal(installJson.data.config.storageBackend, 'cloud_kms_envelope');
    assert.equal(installJson.data.config.webhookSecretConfigured, true);

    // 4. Verify Cloud KMS envelope encryption at persistence boundary & plaintext rejection
    const storedVersions = repo.inspectStoredVersions(credentialId);
    assert.equal(storedVersions.length, 1);
    assert.ok(storedVersions[0].envelopeCiphertext.startsWith('kms-v1.'));
    assert.equal(storedVersions[0].envelopeCiphertext.includes(PAYSTACK_LIVE_SECRET), false);
    const storedWh = repo.inspectStoredWebhookSecrets(credentialId);
    assert.equal(storedWh.length, 1);
    assert.ok(storedWh[0].envelopeCiphertext.startsWith('kms-v1.'));
    assert.equal(storedWh[0].envelopeCiphertext.includes(PAYSTACK_WEBHOOK_SECRET), false);

    // Plaintext persistence directly into repository MUST fail closed
    await assert.rejects(
      () =>
        repo.saveVersion({
          ...storedVersions[0],
          id: randomUUID(),
          versionNumber: 99,
          envelopeCiphertext: JSON.stringify({ secretKey: PAYSTACK_LIVE_SECRET })
        }),
      (err: unknown) =>
        err instanceof SchoolPaymentCredentialError &&
        err.code === 'PLAINTEXT_STORAGE_FORBIDDEN'
    );

    // KMS key rotation re-encryption updates encryptionKeyVersionRef safely
    (kmsClient as InMemoryKmsCryptoClient).rotateKeyVersion(KMS_KEY_RESOURCE);
    const reEnc = await service.reEncryptVersionForKeyRotation(
      {
        userId: adminA.userId,
        tenantId: TENANT_A,
        schoolId: SCHOOL_A,
        schoolInstanceId: INSTANCE_A,
        roleCode: 'school_admin'
      },
      credentialId,
      1
    );
    assert.equal(reEnc.rotated, true);
    assert.match(reEnc.encryptionKeyVersionRef, /cryptoKeyVersions\/2$/);

    // 3. Cross-school access denied (via router AND directly in SCME service) and audited
    const crossHttpRes = await fetch(
      `${testApp.baseUrl}/api/v1/school-payment-credentials/schools/${SCHOOL_A}/${credentialId}`,
      {
        headers: { 'x-test-principal': JSON.stringify(adminB) }
      }
    );
    assert.equal(crossHttpRes.status, 403);

    await assert.rejects(
      () =>
        service.getConfiguration(
          {
            userId: adminB.userId,
            tenantId: TENANT_B,
            schoolId: SCHOOL_B,
            schoolInstanceId: INSTANCE_B,
            roleCode: 'school_admin'
          },
          credentialId
        ),
      (err: unknown) =>
        err instanceof SchoolPaymentCredentialError &&
        err.code === 'CROSS_SCHOOL_ACCESS_DENIED'
    );
    assert.ok(
      repo
        .inspectAllAuditEvents()
        .some(e => e.outcome === 'DENIED' && e.denialReason === 'CROSS_SCHOOL_ACCESS_DENIED')
    );

    // 6. Trigger verification failure containing raw secret -> must be sanitized in API, logs & audit
    const verifyRes = await fetch(
      `${testApp.baseUrl}/api/v1/school-payment-credentials/schools/${SCHOOL_A}/${credentialId}/verify`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-test-principal': JSON.stringify(adminA)
        },
        body: JSON.stringify({})
      }
    );
    assert.equal(verifyRes.status, 200);
    const verifyText = await verifyRes.text();
    assert.equal(verifyText.includes(PAYSTACK_LIVE_SECRET), false);
    assert.equal(JSON.stringify(logs).includes(PAYSTACK_LIVE_SECRET), false);
    assert.equal(JSON.stringify(repo.inspectAllAuditEvents()).includes(PAYSTACK_LIVE_SECRET), false);
    assert.equal(JSON.stringify(repo.inspectAllAuditEvents()).includes(PAYSTACK_WEBHOOK_SECRET), false);
  } finally {
    await testApp.close();
  }
});

// =========================================================================
// TESTS 7–11 & 18: Sandbox/Live Isolation, Multi-Provider Independence,
// Truthful Verification (incl. Bank Transfer), Rotation/Rollback Safety,
// Local-Only Suspend/Revoke/Disconnect, and Independent Webhook Verification
// =========================================================================
test('7-11 & 18: Sandbox/live isolation, multi-provider coexistence, truthful verification, rotation & safe rollback, local-only revoke, webhook auth', async () => {
  const repo = new InMemoryScmeSchoolPaymentCredentialRepository();
  const { encryptionProvider } = createKmsProvider();
  const actorA = {
    userId: 'proprietor@alpha.edu',
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    roleCode: 'proprietor'
  };

  let failPaystackV2 = false;
  const service = new ScmeSchoolPaymentCredentialService({
    repository: repo,
    encryptionProvider,
    requireKmsEnvelope: true,
    workloadAssertionSigningSecret: WORKLOAD_ASSERTION_SECRET,
    connectionVerifier: async ({ provider, environment, credentials }) => {
      if (provider === 'bank_transfer') {
        return {
          verified: false,
          supported: false,
          providerStatus: 'verification_not_supported',
          message: 'Automated provider API verification is not supported for direct bank transfers.'
        };
      }
      if (provider === 'paystack' && credentials.secretKey === PAYSTACK_LIVE_SECRET_V2 && failPaystackV2) {
        return {
          verified: false,
          supported: true,
          providerStatus: 'unauthorized_401',
          message: 'Paystack rejected replacement secret key.'
        };
      }
      return {
        verified: true,
        supported: true,
        providerStatus: 'ok_200',
        message: `${provider} (${environment}) verified.`
      };
    }
  });

  // 7. Reject live key in sandbox and test key in live
  await assert.rejects(
    () =>
      service.installCredentials(actorA, {
        provider: 'paystack',
        environment: 'sandbox',
        credentials: { secretKey: PAYSTACK_LIVE_SECRET }
      }),
    /cannot be installed in sandbox/i
  );
  await assert.rejects(
    () =>
      service.installCredentials(actorA, {
        provider: 'paystack',
        environment: 'live',
        credentials: { secretKey: PAYSTACK_SANDBOX_SECRET }
      }),
    /cannot be installed in live/i
  );

  // 7 & 8. Independently install Paystack sandbox, Paystack live, Flutterwave live, and Bank Transfer live
  const psSandbox = await service.installCredentials(actorA, {
    provider: 'paystack',
    environment: 'sandbox',
    credentials: { secretKey: PAYSTACK_SANDBOX_SECRET }
  });
  const psLive = await service.installCredentials(actorA, {
    provider: 'paystack',
    environment: 'live',
    credentials: { secretKey: PAYSTACK_LIVE_SECRET },
    webhookSecret: PAYSTACK_WEBHOOK_SECRET
  });
  const flwLive = await service.installCredentials(actorA, {
    provider: 'flutterwave',
    environment: 'live',
    credentials: { secretKey: FLW_LIVE_SECRET },
    webhookSecret: 'flw_verif_hash_secret_alpha_2026'
  });
  const bankLive = await service.installCredentials(actorA, {
    provider: 'bank_transfer',
    environment: 'live',
    credentials: {
      bankCode: '058',
      nubanAccountNumber: '0123456789',
      accountName: 'Alpha School Tuition Account'
    }
  });

  const allConfigs = await service.listConfigurations(actorA);
  assert.equal(allConfigs.length, 4);

  // 9. Honest verification: bank_transfer reports unsupported and CANNOT be activated
  const bankReport = await service.verifyConnection(actorA, bankLive.config.credentialId);
  assert.equal(bankReport.supported, false);
  assert.equal(bankReport.verified, false);
  assert.equal(bankReport.outcome, 'unsupported');
  await assert.rejects(
    () => service.activateConfiguration(actorA, bankLive.config.credentialId),
    /must pass provider verification/i
  );

  // Verify & activate Paystack live v1 + Paystack sandbox v1 + Flutterwave live v1
  const psLiveVerify = await service.verifyConnection(actorA, psLive.config.credentialId);
  assert.equal(psLiveVerify.verified, true);
  const psLiveActivated = await service.activateConfiguration(actorA, psLive.config.credentialId);
  assert.equal(psLiveActivated.config.lifecycleState, 'active');
  assert.equal(psLiveActivated.config.activeVersionNumber, 1);

  assert.equal((await service.verifyConnection(actorA, psSandbox.config.credentialId)).verified, true);
  await service.activateConfiguration(actorA, psSandbox.config.credentialId);
  assert.equal((await service.verifyConnection(actorA, flwLive.config.credentialId)).verified, true);
  await service.activateConfiguration(actorA, flwLive.config.credentialId);

  // 18. Independent webhook verification inside SCME boundary
  const payload = JSON.stringify({ event: 'charge.success', data: { reference: 'TX-ALPHA-01' } });
  const validSig = createHmac('sha512', PAYSTACK_WEBHOOK_SECRET).update(payload, 'utf8').digest('hex');
  const whOk = await service.verifyWebhookSignature({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    provider: 'paystack',
    environment: 'live',
    rawBody: payload,
    signatureHeader: validSig
  });
  assert.equal(whOk.valid, true);
  const whBad = await service.verifyWebhookSignature({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    provider: 'paystack',
    environment: 'live',
    rawBody: payload,
    signatureHeader: 'forged-signature'
  });
  assert.equal(whBad.valid, false);
  // Sandbox has no webhook secret -> isolated from live!
  const whSandbox = await service.verifyWebhookSignature({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    provider: 'paystack',
    environment: 'sandbox',
    rawBody: payload,
    signatureHeader: validSig
  });
  assert.equal(whSandbox.valid, false);

  // 10. Rotation creates v2, preserves version history, supports rollback to verified v1
  const rotated = await service.rotateCredentials(actorA, psLive.config.credentialId, {
    credentials: { secretKey: PAYSTACK_LIVE_SECRET_V2 },
    reason: 'Quarterly rotation'
  });
  assert.equal(rotated.config.latestVersionNumber, 2);
  assert.equal(rotated.config.activeVersionNumber, 1); // v1 stays active until v2 is verified & activated
  assert.equal(rotated.config.lifecycleState, 'rotation_pending');
  assert.equal(rotated.config.versions?.length, 2);

  // Failed v2 verification does not allow activation
  failPaystackV2 = true;
  const v2Fail = await service.verifyConnection(actorA, psLive.config.credentialId, { versionNumber: 2 });
  assert.equal(v2Fail.verified, false);
  await assert.rejects(
    () => service.activateConfiguration(actorA, psLive.config.credentialId, { versionNumber: 2 }),
    /must pass provider verification/i
  );

  // Succeed v2 verification and activate v2, then safely roll back to verified v1
  failPaystackV2 = false;
  assert.equal(
    (await service.verifyConnection(actorA, psLive.config.credentialId, { versionNumber: 2 })).verified,
    true
  );
  const v2Active = await service.activateConfiguration(actorA, psLive.config.credentialId, {
    versionNumber: 2
  });
  assert.equal(v2Active.config.activeVersionNumber, 2);

  const rolledBack = await service.rollbackVersion(actorA, psLive.config.credentialId, {
    targetVersionNumber: 1,
    reason: 'Temporary provider webhook issue on v2'
  });
  assert.equal(rolledBack.config.activeVersionNumber, 1);

  // 11. Suspend, Revoke (compromised), and Disconnect truthfully report local-only actions
  const suspended = await service.suspendConfiguration(actorA, psLive.config.credentialId, {
    reason: 'Finance audit pause'
  });
  assert.equal(suspended.config.lifecycleState, 'suspended');
  assert.equal(suspended.localOnly, true);
  assert.equal(suspended.providerSideActionSupported, false);

  const revoked = await service.revokeConfiguration(actorA, psLive.config.credentialId, {
    reason: 'Suspected key leak',
    markCompromised: true
  });
  assert.equal(revoked.config.lifecycleState, 'revoked');
  assert.equal(revoked.localOnly, true);
  assert.equal(revoked.providerSideActionSupported, false);

  // Compromised/revoked version can NEVER be reactivated via rollback or activate!
  await assert.rejects(
    () =>
      service.rollbackVersion(actorA, psLive.config.credentialId, {
        targetVersionNumber: 1,
        reason: 'Attempt forbidden rollback'
      }),
    (err: unknown) =>
      err instanceof SchoolPaymentCredentialError &&
      err.code === 'COMPROMISED_OR_REVOKED_VERSION'
  );

  const disconnected = await service.disconnectProvider(actorA, flwLive.config.credentialId, {
    reason: 'School switched primary provider'
  });
  assert.equal(disconnected.config.lifecycleState, 'disconnected');
  assert.equal(disconnected.localOnly, true);
  assert.equal(disconnected.providerSideActionSupported, false);
});

// =========================================================================
// TESTS 12–16: Reusable Runtime Job + Runtime Service + SCME Authorization,
// Revoked Credential Blocking, Fail-Closed SCME/KMS/DB Errors & Audit Trail
// =========================================================================
test('12-16: Reusable runtime Job fetches credentials ONLY via SCME; fails closed on revoked credentials, SCME denial, KMS failure, or DB failure', async () => {
  const repo = new InMemoryScmeSchoolPaymentCredentialRepository();
  const { encryptionProvider, kmsClient } = createKmsProvider();
  const scmeService = new ScmeSchoolPaymentCredentialService({
    repository: repo,
    encryptionProvider,
    requireKmsEnvelope: true,
    workloadAssertionSigningSecret: WORKLOAD_ASSERTION_SECRET,
    connectionVerifier: async () => ({
      verified: true,
      supported: true,
      providerStatus: 'healthy',
      message: 'Verified'
    })
  });

  const actorA = {
    userId: 'admin-a@alpha.edu',
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    roleCode: 'school_admin'
  };

  // Install, verify, activate Paystack live credentials for School A
  const installed = await scmeService.installCredentials(actorA, {
    provider: 'paystack',
    environment: 'live',
    credentials: { secretKey: PAYSTACK_LIVE_SECRET }
  });
  await scmeService.verifyConnection(actorA, installed.config.credentialId);
  await scmeService.activateConfiguration(actorA, installed.config.credentialId);

  // Component 4: School Payment Provider Runtime Service provisions dedicated School A binding
  const identityRegistry = new InMemorySchoolIdentityBindingRegistry();
  const runtimeProvisioning = new SchoolPaymentRuntimeProvisioningService(
    scmeService,
    identityRegistry,
    WORKLOAD_ASSERTION_SECRET
  );

  runtimeProvisioning.provisionOrUpdateSchoolRuntimeJob({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    projectId: PROJECT_ID,
    runtimeServiceAccountEmail: SA_A,
    environment: 'live',
    allowedProviders: ['paystack'],
    allowedCredentialIds: [installed.config.credentialId]
  });

  // Also register School B with its own dedicated SA (must NOT access School A's credentials!)
  runtimeProvisioning.provisionOrUpdateSchoolRuntimeJob({
    tenantId: TENANT_B,
    schoolId: SCHOOL_B,
    schoolInstanceId: INSTANCE_B,
    projectId: PROJECT_ID,
    runtimeServiceAccountEmail: SA_B,
    environment: 'live',
    allowedProviders: ['paystack']
  });

  const authVerifier = new HmacSchoolRuntimeAuthVerifier(RUNTIME_AUTH_SECRET);
  const runtimeStore = new InMemorySchoolPaymentRuntimeStore();
  const scmeClient = new InProcessScmeRuntimeCredentialClient(scmeService);

  let observedBearerHeader = '';
  const adapters = createSchoolPaymentRuntimeAdapters(async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    observedBearerHeader = String(headers.Authorization || '');
    return new Response(
      JSON.stringify({
        status: true,
        data: {
          id: 9001,
          reference: 'PAY-ALPHA-001',
          amount: 500000,
          currency: 'NGN',
          status: 'success'
        }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  });

  const buildRequest = (overrides: Partial<SchoolPaymentRuntimeRequest> = {}): SchoolPaymentRuntimeRequest => {
    const now = Date.now();
    return {
      schemaVersion: 1,
      operationId: `op-${randomUUID()}`,
      idempotencyKey: `idem-${randomUUID()}`,
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      schoolInstanceId: INSTANCE_A,
      provider: 'paystack',
      environment: 'live',
      operation: 'verify_transaction',
      credentialSecretVersion: `scme://${installed.config.credentialId}`,
      credentialId: installed.config.credentialId,
      paymentReference: 'PAY-ALPHA-001',
      executionContext: {
        correlationId: `corr-${randomUUID()}`,
        triggeredBy: 'school-payment-runtime-scheduler',
        executionAttempt: 1,
        logicalWorkload: SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
        runtimeServiceAccountEmail: SA_A,
        projectId: PROJECT_ID,
        authorizationId: `auth-${randomUUID()}`,
        authorizedAt: new Date(now - 1000).toISOString(),
        expiresAt: new Date(now + 60_000).toISOString()
      },
      ...overrides
    };
  };

  // 13. Authorized Reusable Runtime Job executes via SCME (no SecretManager needed!)
  const assertion = runtimeProvisioning.issueRuntimeWorkloadAssertion({
    schoolInstanceId: INSTANCE_A,
    environment: 'live',
    provider: 'paystack',
    operation: 'verify_transaction'
  });
  const okReq = buildRequest({ scmeWorkloadAssertion: assertion.assertionToken });
  const okToken = authVerifier.sign(okReq);
  const okResult = await runSchoolPaymentRuntimeJob(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      SCHOOL_TENANT_ID: TENANT_A,
      SCHOOL_ID: SCHOOL_A,
      SCHOOL_INSTANCE_ID: INSTANCE_A,
      SCHOOL_RUNTIME_SA_EMAIL: SA_A,
      SCHOOL_PAYMENT_RUNTIME_REQUEST_JSON: JSON.stringify(okReq),
      SCHOOL_PAYMENT_RUNTIME_AUTH_TOKEN: okToken
    },
    {
      adapters,
      scmeCredentialClient: scmeClient,
      identityRegistry,
      authVerifier,
      store: runtimeStore,
      log: () => {}
    }
  );
  assert.equal(okResult.status, 'completed');
  assert.equal(okResult.verification?.status, 'settled');
  assert.equal(observedBearerHeader, `Bearer ${PAYSTACK_LIVE_SECRET}`);

  // 14. Fail closed when SCME workload assertion is missing or belongs to another school (School B)
  const missingAssertionReq = buildRequest({ scmeWorkloadAssertion: undefined });
  await assert.rejects(
    () =>
      runSchoolPaymentRuntimeJob(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          SCHOOL_TENANT_ID: TENANT_A,
          SCHOOL_ID: SCHOOL_A,
          SCHOOL_INSTANCE_ID: INSTANCE_A,
          SCHOOL_RUNTIME_SA_EMAIL: SA_A,
          SCHOOL_PAYMENT_RUNTIME_REQUEST_JSON: JSON.stringify(missingAssertionReq),
          SCHOOL_PAYMENT_RUNTIME_AUTH_TOKEN: authVerifier.sign(missingAssertionReq)
        },
        {
          adapters,
          scmeCredentialClient: scmeClient,
          identityRegistry,
          authVerifier,
          store: runtimeStore,
          log: () => {}
        }
      ),
    /SCME runtime workload assertion is required/i
  );

  // Cross-school attempt: School B SA tries to retrieve School A's credentialId via SCME
  const assertionB = runtimeProvisioning.issueRuntimeWorkloadAssertion({
    schoolInstanceId: INSTANCE_B,
    environment: 'live',
    provider: 'paystack',
    operation: 'verify_transaction'
  });
  await assert.rejects(
    () =>
      scmeService.authorizeAndRetrieveForRuntimeJob({
        tenantId: TENANT_B,
        schoolId: SCHOOL_B,
        schoolInstanceId: INSTANCE_B,
        provider: 'paystack',
        environment: 'live',
        credentialId: installed.config.credentialId, // belongs to School A!
        operation: 'verify_transaction',
        workloadIdentity: SA_B,
        workloadAssertion: assertionB.assertionToken,
        correlationId: 'corr-cross-school-runtime'
      }),
    (err: unknown) =>
      err instanceof SchoolPaymentCredentialError &&
      err.code === 'CROSS_SCHOOL_ACCESS_DENIED'
  );

  // 15. KMS failure fails closed (cannot decrypt or execute)
  const failingKmsClient: KmsCryptoClient = {
    async encrypt() {
      throw new Error('Simulated Cloud KMS outage');
    },
    async decrypt() {
      throw new Error('Simulated Cloud KMS outage');
    }
  };
  const failingKmsService = new ScmeSchoolPaymentCredentialService({
    repository: repo,
    encryptionProvider: createKmsProvider(failingKmsClient).encryptionProvider,
    requireKmsEnvelope: true,
    workloadAssertionSigningSecret: WORKLOAD_ASSERTION_SECRET
  });
  await assert.rejects(
    () =>
      failingKmsService.installCredentials(actorA, {
        provider: 'opay',
        environment: 'live',
        credentials: {
          merchantId: '2566001',
          publicKey: 'OPAYPUB_123456',
          privateKey: 'OPAYPRV_secret_1234567890'
        }
      }),
    (err: unknown) =>
      err instanceof SchoolPaymentCredentialError && err.code === 'ENCRYPTION_UNAVAILABLE'
  );

  // 15. Database failure fails closed
  repo.failAllOperationsWith = new Error('Simulated SCME Cloud SQL connection drop');
  await assert.rejects(
    () =>
      scmeService.authorizeAndRetrieveForRuntimeJob({
        tenantId: TENANT_A,
        schoolId: SCHOOL_A,
        schoolInstanceId: INSTANCE_A,
        provider: 'paystack',
        environment: 'live',
        credentialId: installed.config.credentialId,
        operation: 'verify_transaction',
        workloadIdentity: SA_A,
        workloadAssertion: assertion.assertionToken,
        correlationId: 'corr-db-outage'
      }),
    (err: unknown) =>
      err instanceof SchoolPaymentCredentialError && err.code === 'STORAGE_UNAVAILABLE'
  );
  repo.failAllOperationsWith = null;

  // 12. Revoked credentials cannot be used for subsequent runtime transactions
  await scmeService.revokeConfiguration(actorA, installed.config.credentialId, {
    reason: 'Post-incident revocation'
  });
  const freshAfterRevokeAssertion = runtimeProvisioning.issueRuntimeWorkloadAssertion({
    schoolInstanceId: INSTANCE_A,
    environment: 'live',
    provider: 'paystack',
    operation: 'verify_transaction'
  });
  const afterRevokeReq = buildRequest({
    scmeWorkloadAssertion: freshAfterRevokeAssertion.assertionToken
  });
  await assert.rejects(
    () =>
      runSchoolPaymentRuntimeJob(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          SCHOOL_TENANT_ID: TENANT_A,
          SCHOOL_ID: SCHOOL_A,
          SCHOOL_INSTANCE_ID: INSTANCE_A,
          SCHOOL_RUNTIME_SA_EMAIL: SA_A,
          SCHOOL_PAYMENT_RUNTIME_REQUEST_JSON: JSON.stringify(afterRevokeReq),
          SCHOOL_PAYMENT_RUNTIME_AUTH_TOKEN: authVerifier.sign(afterRevokeReq)
        },
        {
          adapters,
          scmeCredentialClient: scmeClient,
          identityRegistry,
          authVerifier,
          store: runtimeStore,
          log: () => {}
        }
      ),
    /revoked/i
  );

  // 16. Verify immutable audit trail captured install, verify, activate, runtime allow, cross-school denial, revoke, and post-revoke denial
  const allAudit = repo.inspectAllAuditEvents();
  assert.ok(allAudit.some(e => e.action === 'INSTALL' && e.outcome === 'ALLOWED'));
  assert.ok(allAudit.some(e => e.action === 'VERIFY_CONNECTION' && e.outcome === 'ALLOWED'));
  assert.ok(allAudit.some(e => e.action === 'ACTIVATE' && e.outcome === 'ALLOWED'));
  assert.ok(allAudit.some(e => e.action === 'RUNTIME_CREDENTIAL_ACCESS' && e.outcome === 'ALLOWED'));
  assert.ok(
    allAudit.some(
      e =>
        e.action === 'RUNTIME_CREDENTIAL_ACCESS' &&
        e.outcome === 'DENIED' &&
        e.denialReason?.includes('Cross-school')
    )
  );
  assert.ok(allAudit.some(e => e.action === 'REVOKE' && e.outcome === 'ALLOWED'));
  assert.ok(
    allAudit.some(
      e =>
        e.action === 'RUNTIME_CREDENTIAL_ACCESS' &&
        e.outcome === 'DENIED' &&
        e.denialReason?.includes('revoked')
    )
  );
  // Ensure zero plaintext secret ever entered the audit log
  assert.equal(JSON.stringify(allAudit).includes(PAYSTACK_LIVE_SECRET), false);
});

// =========================================================================
// TEST 17: Architectural & Persistence Boundary Separation Verification
// =========================================================================
test('17: Dedicated SCME migration 006 isolates school payment credentials from billing.* and school_finance.* and enforces Forced RLS & immutability', () => {
  const migrationPath = path.join(
    process.cwd(),
    'src',
    'db',
    'scme-migrations',
    '006_school_payment_provider_credentials.sql'
  );
  const sql = fs.readFileSync(migrationPath, 'utf8');

  assert.match(sql, /CREATE TABLE IF NOT EXISTS control_plane\.scme_school_payment_credentials/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS control_plane\.scme_school_payment_credential_versions/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS control_plane\.scme_school_payment_webhook_secrets/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS control_plane\.scme_school_payment_credential_audit/);
  assert.match(sql, /envelope_ciphertext LIKE 'kms-v1\.%'/);
  assert.match(sql, /FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /scme_school_payment_credential_audit_immutable/);
  assert.match(sql, /prevent_scme_school_payment_scope_change/);
  assert.match(sql, /GRANT SELECT, INSERT\s+ON TABLE control_plane\.scme_school_payment_credential_audit\s+TO scme_runtime_user/);

  // Must NEVER create or alter platform billing or school finance tables
  assert.doesNotMatch(sql, /\b(?:CREATE|ALTER|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+.*?\b(?:billing|school_finance|production)\./i);
  // Must NEVER depend on Supabase auth or roles
  assert.doesNotMatch(sql, /\bauth\.(?:users|uid|jwt)\b/i);
  assert.doesNotMatch(sql, /\bTO\s+(?:anon|authenticated)\b/i);
});
