/**
 * F0/SIRAT <-> SCME Security Boundary Management Integration Verification Suite
 *
 * Covers:
 *  - Full 16-row mandatory security & isolation validation matrix
 *  - Database topology boundary enforcement (school security DB != SCME DB)
 *  - Overlap-safe credential & cryptographic key rotation + previous-version retirement
 *  - Immediate revocation propagation -> cache eviction + SIRAT active session invalidation
 *  - PIAM dual-control enforcement & zero plaintext secret leakage in audit/logs/reports
 *  - School lifecycle: Provisioning idempotency, Mode A activation gates, suspension,
 *    reactivation, decommissioning, and downstream F1-F15 feature activation gates
 *  - HTTP `/api/v1/scme/access/authorize` workload assertion enforcement & browser proxy block
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { PLATFORM_PERMISSIONS } from '../authorization/permissions';
import {
  F0ScmeSecurityBoundaryManager,
  F0SecurityBoundaryError,
  validateSchoolSecurityDatabaseBoundary,
  type F0SessionRevocationEvent
} from '../authorization/f0ScmeSecurityBoundary';
import { SiratAuthService } from '../authorization/siratAuthService';
import { FeatureLifecycleError, FeatureLifecycleService } from '../features/featureLifecycleService';
import { UnifiedSchoolLifecycleCoordinator } from '../provisioning/unifiedLifecycleCoordinator';
import { InMemoryUnifiedProvisioningLifecycleStore } from '../db/unifiedProvisioningLifecycleRepository';
import {
  F0_SIRAT_CONSUMING_SERVICE,
  F0_SIRAT_PURPOSE_CRYPTO_ENCRYPTION,
  F0_SIRAT_PURPOSE_CRYPTO_SIGNING,
  F0_SIRAT_PURPOSE_SECURITY_DB,
  SCME_WORKLOAD_ASSERTION_HEADER,
  signTenantWorkloadAssertion
} from './f0WorkloadBinding';
import { loadScmeRuntimeConfig } from './scmeConfig';
import { ScmeError } from './scmeErrors';
import { ScmeEncryptionProvider } from './encryptionProvider';
import { InMemoryScmeSecretManagerAdapter } from './secretManagerAdapter';
import { ScmeService } from './scmeService';
import { createScmeRouter } from './scmeRoutes';
import { createScmeBackendProxyRouter } from './scmeBackendProxy';
import type { ScmeActorContext, ScmePiamApprovalContext } from './scmeTypes';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import { areAllMandatoryActivationGatesPassed } from '../../packages/shared-types/src/unifiedSchoolLifecycle';

const TEST_PROJECT = 'curious-subject-477114-e4';
const BACKEND_SA = `backend-runtime@${TEST_PROJECT}.iam.gserviceaccount.com`;
const CF_FRONTEND_SA = `cf-frontend-runtime@${TEST_PROJECT}.iam.gserviceaccount.com`;
const SIGNING_SECRET = 'f0-scme-test-control-plane-signing-secret-at-least-48-chars!!';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_A = '22222222-2222-4222-8222-222222222222';
const INSTANCE_A = '33333333-3333-4333-8333-333333333333';

const TENANT_B = '44444444-4444-4444-8444-444444444444';
const SCHOOL_B = '55555555-5555-4555-8555-555555555555';
const INSTANCE_B = '66666666-6666-4666-8666-666666666666';

const SUPER_ADMIN: ScmeActorContext = {
  actorId: 'admin_platform_root',
  actorRole: 'super_admin',
  permissions: Object.values(PLATFORM_PERMISSIONS),
  principalType: 'platform_admin',
  authMethod: 'central_iam_mfa',
  mfaVerified: true,
  ipAddress: '10.10.0.5',
  correlationId: 'corr_f0_scme_test'
};

const WORKLOAD_ACTOR: ScmeActorContext = {
  actorId: BACKEND_SA,
  actorRole: 'internal_service',
  permissions: [PLATFORM_PERMISSIONS.scmeCredentialsAccess],
  principalType: 'internal_service',
  authMethod: 'google_oidc_identity_token',
  workloadIdentity: BACKEND_SA,
  ipAddress: '10.20.0.10'
};

const FRONTEND_ACTOR: ScmeActorContext = {
  actorId: CF_FRONTEND_SA,
  actorRole: 'internal_service',
  permissions: [PLATFORM_PERMISSIONS.scmeCredentialsAccess],
  principalType: 'internal_service',
  authMethod: 'google_oidc_identity_token',
  workloadIdentity: CF_FRONTEND_SA
};

function makeApproval(
  operationType: ScmePiamApprovalContext['operationType'] = 'scme_policy_mutation',
  targetCredentialId?: string,
  approverId = 'sec_officer_dual_control'
): ScmePiamApprovalContext {
  return {
    approvalId: `piam_${randomUUID()}`,
    approverId,
    requesterId: SUPER_ADMIN.actorId,
    operationType,
    targetCredentialId,
    mfaVerified: true,
    approvedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    justification: 'Authorized F0/SCME security boundary governance test'
  };
}

function createHarness(opts?: {
  nowFn?: () => number;
  isScmeReachableFn?: () => boolean;
  defaultLeaseSeconds?: number;
}) {
  process.env.CONTROL_PLANE_SECRET = SIGNING_SECRET;
  const secretManager = new InMemoryScmeSecretManagerAdapter(TEST_PROJECT);
  const config = loadScmeRuntimeConfig({
    NODE_ENV: 'test',
    SCME_ENVIRONMENT: 'PRODUCTION',
    SCME_GCP_PROJECT_ID: TEST_PROJECT,
    SCME_GCP_REGION: 'europe-west1',
    SCME_SECRET_MANAGER_ENABLED: 'true',
    SCME_BACKEND_RUNTIME_SERVICE_ACCOUNT: BACKEND_SA,
    SCME_CF_FRONTEND_SERVICE_ACCOUNT: CF_FRONTEND_SA,
    SCME_DEFAULT_LEASE_SECONDS: '300',
    SCME_MAX_LEASE_SECONDS: '900'
  });
  const encryptionProvider = new ScmeEncryptionProvider();
  const scmeService = new ScmeService({
    config,
    secretManager,
    encryptionProvider,
    allowInMemoryRegistryForTest: true
  });
  const boundary = new F0ScmeSecurityBoundaryManager({
    scmeService,
    environment: 'PRODUCTION',
    assertionSigningSecret: SIGNING_SECRET,
    nowFn: opts?.nowFn,
    isScmeReachableFn: opts?.isScmeReachableFn,
    defaultLeaseSeconds: opts?.defaultLeaseSeconds ?? 300
  });
  return { scmeService, secretManager, boundary };
}

async function commissionTwoSchools(
  boundary: F0ScmeSecurityBoundaryManager,
  scmeService: ScmeService
) {
  // Commission School A
  const recA = await boundary.commissionSchoolSecurityBoundary(
    {
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      applicationInstanceId: INSTANCE_A,
      environment: 'PRODUCTION',
      schoolDatabase: {
        databaseName: 'school_alpha_prod_db',
        connectionHostOrInstance: 'curious-subject-477114-e4:europe-west1:school-alpha-pg17',
        isolationMode: 'dedicated_database'
      },
      initialDatabasePassword: 'SchoolA_SuperSecret_DB_Pass_2026!',
      maxLeaseSeconds: 300,
      policyPiamApprovals: {
        dbPolicy: makeApproval('scme_policy_mutation'),
        cryptoPolicy: makeApproval('scme_policy_mutation')
      }
    },
    SUPER_ADMIN
  );

  // Commission School B
  const recB = await boundary.commissionSchoolSecurityBoundary(
    {
      tenantId: TENANT_B,
      schoolId: SCHOOL_B,
      applicationInstanceId: INSTANCE_B,
      environment: 'PRODUCTION',
      schoolDatabase: {
        databaseName: 'school_beta_prod_db',
        connectionHostOrInstance: 'curious-subject-477114-e4:europe-west1:school-beta-pg17',
        isolationMode: 'dedicated_database'
      },
      initialDatabasePassword: 'SchoolB_SuperSecret_DB_Pass_2026!',
      maxLeaseSeconds: 300,
      policyPiamApprovals: {
        dbPolicy: makeApproval('scme_policy_mutation'),
        cryptoPolicy: makeApproval('scme_policy_mutation')
      }
    },
    SUPER_ADMIN
  );

  // Also register a PLATFORM master secret to test classification isolation
  const platformSecret = await scmeService.registerCredential(
    {
      credentialName: 'platform.master.internal_signing_key',
      credentialType: 'internal_signing_key',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'curriculum-server',
      ownerTeam: 'Platform Security',
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      originMode: 'externally_issued',
      secretValue: 'PLATFORM_MASTER_SIGNING_SECRET_NEVER_EXPOSE_999',
      purpose: 'Central platform token signing',
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );

  return { recA, recB, platformSecret };
}

// =========================================================================
// MATRIX 1–7: AUTHORIZED SCHOOL ACCESS, CROSS-TENANT DENIAL, PLATFORM SECRET
//             DENIAL, PURPOSE DENIAL, AND FORGED TENANT/ASSERTION DENIAL
// =========================================================================
test('Security Matrix [1-7]: School A authorized DB/crypto access succeeds; cross-tenant, platform master, unpermitted purpose & forged tenant/assertion attempts fail closed', async () => {
  const { scmeService, boundary } = createHarness();
  const { recA, recB, platformSecret } = await commissionTwoSchools(boundary, scmeService);

  // [1] School A requests School A DB credential -> ALLOWED
  const { assertion: assertADb } = boundary.mintSignedWorkloadAssertionForSchool(
    TENANT_A,
    INSTANCE_A,
    F0_SIRAT_PURPOSE_SECURITY_DB
  );
  const dbLeaseA = await scmeService.authorizeAccess(
    {
      credentialId: recA.dbCredentialId,
      consumingService: F0_SIRAT_CONSUMING_SERVICE,
      workloadIdentity: BACKEND_SA,
      environment: 'PRODUCTION',
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      applicationInstanceId: INSTANCE_A,
      workloadAssertion: assertADb,
      purpose: F0_SIRAT_PURPOSE_SECURITY_DB
    },
    WORKLOAD_ACTOR
  );
  assert.equal(dbLeaseA.authorized, true);
  assert.equal(dbLeaseA.verifiedTenantId, TENANT_A);
  assert.equal(dbLeaseA.verifiedBindingId, recA.bindingId);
  assert.equal(dbLeaseA.matchedPolicyId, recA.dbPolicyId);
  assert.equal(await dbLeaseA.resolveSecretValue!(), 'SchoolA_SuperSecret_DB_Pass_2026!');

  // [2] School A requests School A crypto key & encrypts/decrypts + signs/verifies -> ALLOWED
  const ctA = await boundary.encryptForSchool(TENANT_A, INSTANCE_A, 'pkce-verifier-school-a');
  assert.ok(ctA.startsWith('f0v1.'));
  assert.equal(await boundary.decryptForSchool(TENANT_A, INSTANCE_A, ctA), 'pkce-verifier-school-a');
  const sigA = await boundary.signSchoolTokenPayload(TENANT_A, INSTANCE_A, 'session-payload-a');
  assert.equal(await boundary.verifySchoolTokenSignature(TENANT_A, INSTANCE_A, 'session-payload-a', sigA), true);

  // [3] School A F0 workload requests School B DB credential -> DENIED
  const { assertion: assertAForB } = boundary.mintSignedWorkloadAssertionForSchool(
    TENANT_A,
    INSTANCE_A,
    F0_SIRAT_PURPOSE_SECURITY_DB
  );
  await assert.rejects(
    () =>
      scmeService.authorizeAccess(
        {
          credentialId: recB.dbCredentialId,
          consumingService: F0_SIRAT_CONSUMING_SERVICE,
          workloadIdentity: BACKEND_SA,
          environment: 'PRODUCTION',
          tenantId: TENANT_A,
          workloadAssertion: assertAForB,
          purpose: F0_SIRAT_PURPOSE_SECURITY_DB
        },
        WORKLOAD_ACTOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_CROSS_TENANT_DENIED'
  );

  // [4] School A requests School B crypto key -> DENIED AND School B cannot decrypt School A ciphertext
  const { assertion: assertACrypto } = boundary.mintSignedWorkloadAssertionForSchool(
    TENANT_A,
    INSTANCE_A,
    F0_SIRAT_PURPOSE_CRYPTO_ENCRYPTION
  );
  await assert.rejects(
    () =>
      scmeService.authorizeAccess(
        {
          credentialId: recB.cryptoCredentialId,
          consumingService: F0_SIRAT_CONSUMING_SERVICE,
          workloadIdentity: BACKEND_SA,
          environment: 'PRODUCTION',
          tenantId: TENANT_A,
          workloadAssertion: assertACrypto,
          purpose: F0_SIRAT_PURPOSE_CRYPTO_ENCRYPTION
        },
        WORKLOAD_ACTOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_CROSS_TENANT_DENIED'
  );
  await assert.rejects(
    () => boundary.decryptForSchool(TENANT_B, INSTANCE_B, ctA),
    (err: unknown) => err instanceof F0SecurityBoundaryError && err.code === 'F0_SCME_CROSS_TENANT_DENIED'
  );

  // [5] School A F0 workload requests PLATFORM master secret -> DENIED
  await assert.rejects(
    () =>
      scmeService.authorizeAccess(
        {
          credentialId: platformSecret.credential.id,
          consumingService: F0_SIRAT_CONSUMING_SERVICE,
          workloadIdentity: BACKEND_SA,
          environment: 'PRODUCTION',
          tenantId: TENANT_A,
          workloadAssertion: assertACrypto,
          purpose: F0_SIRAT_PURPOSE_CRYPTO_ENCRYPTION
        },
        WORKLOAD_ACTOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PERMISSION_DENIED'
  );

  // [6] School A F0 workload requests unpermitted purpose -> DENIED
  const { assertion: assertWrongPurpose } = boundary.mintSignedWorkloadAssertionForSchool(
    TENANT_A,
    INSTANCE_A,
    'bulk_export_all_passwords'
  );
  await assert.rejects(
    () =>
      scmeService.authorizeAccess(
        {
          credentialId: recA.dbCredentialId,
          consumingService: F0_SIRAT_CONSUMING_SERVICE,
          workloadIdentity: BACKEND_SA,
          environment: 'PRODUCTION',
          tenantId: TENANT_A,
          workloadAssertion: assertWrongPurpose,
          purpose: 'bulk_export_all_passwords'
        },
        WORKLOAD_ACTOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PERMISSION_DENIED'
  );

  // [7A] Forged tenantId parameter mismatch against School A signed assertion -> DENIED
  const { assertion: assertAForgedParam } = boundary.mintSignedWorkloadAssertionForSchool(
    TENANT_A,
    INSTANCE_A,
    F0_SIRAT_PURPOSE_SECURITY_DB
  );
  await assert.rejects(
    () =>
      scmeService.authorizeAccess(
        {
          credentialId: recB.dbCredentialId,
          consumingService: F0_SIRAT_CONSUMING_SERVICE,
          workloadIdentity: BACKEND_SA,
          environment: 'PRODUCTION',
          tenantId: TENANT_B,
          workloadAssertion: assertAForgedParam,
          purpose: F0_SIRAT_PURPOSE_SECURITY_DB
        },
        WORKLOAD_ACTOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_CROSS_TENANT_DENIED'
  );

  // [7B] Missing workload assertion on school security credential -> DENIED
  await assert.rejects(
    () =>
      scmeService.authorizeAccess(
        {
          credentialId: recA.dbCredentialId,
          consumingService: F0_SIRAT_CONSUMING_SERVICE,
          workloadIdentity: BACKEND_SA,
          environment: 'PRODUCTION',
          tenantId: TENANT_A,
          purpose: F0_SIRAT_PURPOSE_SECURITY_DB
        },
        WORKLOAD_ACTOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_TENANT_BINDING_REQUIRED'
  );

  // [7C] Tampered signature on workload assertion -> DENIED
  const tampered = `${assertAForgedParam.slice(0, -4)}AAAA`;
  await assert.rejects(
    () =>
      scmeService.authorizeAccess(
        {
          credentialId: recA.dbCredentialId,
          consumingService: F0_SIRAT_CONSUMING_SERVICE,
          workloadIdentity: BACKEND_SA,
          environment: 'PRODUCTION',
          tenantId: TENANT_A,
          workloadAssertion: tampered,
          purpose: F0_SIRAT_PURPOSE_SECURITY_DB
        },
        WORKLOAD_ACTOR
      ),
    (err: unknown) =>
      err instanceof ScmeError &&
      (err.code === 'SCME_WORKLOAD_UNAUTHORIZED' || err.code === 'SCME_TENANT_BINDING_REQUIRED')
  );

  // Confirm critical cross-tenant security alerts were emitted
  const alerts = scmeService.listSecurityAlerts(SUPER_ADMIN);
  assert.ok(alerts.some(a => a.alertType === 'cross_tenant_access_violation' && a.severity === 'critical'));
  assert.ok(alerts.some(a => a.alertType === 'workload_binding_violation' && a.severity === 'critical'));
});

// =========================================================================
// MATRIX 8, 12, 13: EXPLICIT POLICY REQUIRED (NO IMPLICIT ALLOW),
//                   UNREGISTERED WORKLOAD, AND FRONTEND / PROXY BLOCK
// =========================================================================
test('Security Matrix [8, 12, 13]: Missing explicit access policy fails closed, unregistered workload blocked, and frontend/browser cannot access SCME authorize endpoint', async () => {
  const { scmeService } = createHarness();

  // [8] Register TENANT credential + valid workload binding WITHOUT an access policy -> MUST FAIL CLOSED
  const cred = await scmeService.registerCredential(
    {
      credentialName: 'tenant.a.no_policy_db_secret',
      credentialType: 'database_password',
      ownerClassification: 'TENANT',
      ownerIdentifier: `school:${SCHOOL_A}`,
      ownerTeam: 'F0 Security',
      tenantId: TENANT_A,
      consumingServices: [F0_SIRAT_CONSUMING_SERVICE],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      originMode: 'internally_generated',
      purpose: F0_SIRAT_PURPOSE_SECURITY_DB,
      autoValidateAndActivate: true
    },
    SUPER_ADMIN
  );
  cred.oneTimeSecretHandle?.destroy();

  const binding = await scmeService.registerSchoolWorkloadBinding(
    {
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      applicationInstanceId: INSTANCE_A,
      environment: 'PRODUCTION',
      allowedCredentialIds: [cred.credential.id],
      allowedPurposes: [F0_SIRAT_PURPOSE_SECURITY_DB]
    },
    SUPER_ADMIN
  );

  const validAssertion = signTenantWorkloadAssertion({
    bindingId: binding.id,
    workloadIdentity: BACKEND_SA,
    consumingService: F0_SIRAT_CONSUMING_SERVICE,
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    environment: 'PRODUCTION',
    purpose: F0_SIRAT_PURPOSE_SECURITY_DB,
    signingSecret: SIGNING_SECRET
  }).assertionToken;

  await assert.rejects(
    () =>
      scmeService.authorizeAccess(
        {
          credentialId: cred.credential.id,
          consumingService: F0_SIRAT_CONSUMING_SERVICE,
          workloadIdentity: BACKEND_SA,
          environment: 'PRODUCTION',
          tenantId: TENANT_A,
          workloadAssertion: validAssertion,
          purpose: F0_SIRAT_PURPOSE_SECURITY_DB
        },
        WORKLOAD_ACTOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_ACCESS_POLICY_REQUIRED'
  );
  assert.ok(
    scmeService
      .listSecurityAlerts(SUPER_ADMIN)
      .some(a => a.alertType === 'missing_access_policy_attempt')
  );

  // [12] Unregistered workload identity -> DENIED
  await assert.rejects(
    () =>
      scmeService.authorizeAccess(
        {
          credentialId: cred.credential.id,
          consumingService: F0_SIRAT_CONSUMING_SERVICE,
          workloadIdentity: 'rogue-sa@other-project.iam.gserviceaccount.com',
          environment: 'PRODUCTION',
          tenantId: TENANT_A,
          workloadAssertion: validAssertion,
          purpose: F0_SIRAT_PURPOSE_SECURITY_DB
        },
        WORKLOAD_ACTOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_UNREGISTERED_WORKLOAD'
  );

  // [13A] Frontend identity directly calling authorizeAccess -> DENIED
  await assert.rejects(
    () =>
      scmeService.authorizeAccess(
        {
          credentialId: cred.credential.id,
          consumingService: 'curriculum-flow',
          workloadIdentity: CF_FRONTEND_SA,
          environment: 'PRODUCTION',
          tenantId: TENANT_A,
          purpose: F0_SIRAT_PURPOSE_SECURITY_DB
        },
        FRONTEND_ACTOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PERMISSION_DENIED'
  );

  // [13B] Browser/human proxy router MUST block `/api/v1/scme/access/authorize` with 403
  const proxyApp = express();
  proxyApp.use(express.json());
  proxyApp.use(
    '/api/v1/scme',
    createScmeBackendProxyRouter({
      serviceUrl: 'http://127.0.0.1:9999',
      signingSecret: SIGNING_SECRET,
      oidcTokenProvider: { getIdentityToken: async () => 'fake-oidc' }
    })
  );
  const proxyServer = proxyApp.listen(0);
  try {
    const port = (proxyServer.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/scme/access/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credentialId: cred.credential.id })
    });
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error?: string; errorCode?: string };
    assert.match(body.error || '', /restricted to internal service-to-service calls/i);
  } finally {
    proxyServer.close();
  }
});

// =========================================================================
// MATRIX 9, 10, 11: CREDENTIAL & BINDING SUSPENSION / REVOCATION ->
//                   IMMEDIATE CACHE EVICTION & SESSION REVOCATION
// =========================================================================
test('Security Matrix [9, 10, 11]: Credential or binding suspension/revocation denies SCME access, evicts F0 cache immediately, and triggers SIRAT session revocation', async () => {
  const { scmeService, boundary } = createHarness();
  const { recA, recB } = await commissionTwoSchools(boundary, scmeService);

  const capturedRevocations: F0SessionRevocationEvent[] = [];
  boundary.onSessionRevocationRequired(evt => {
    capturedRevocations.push(evt);
  });

  // [9] Suspend School A DB credential (with PRODUCTION PIAM approval) -> immediate cache eviction + session revocation + SCME denied
  await scmeService.suspendCredential(
    recA.dbCredentialId,
    'Suspected credential leak',
    SUPER_ADMIN,
    makeApproval('scme_secret_revocation_emergency', recA.dbCredentialId)
  );
  assert.ok(capturedRevocations.some(e => e.tenantId === TENANT_A && e.action === 'suspended'));

  await assert.rejects(
    () => boundary.resolveLocalSecurityContext(TENANT_A, INSTANCE_A),
    (err: unknown) => err instanceof F0SecurityBoundaryError && err.code === 'F0_SCME_BOUNDARY_SUSPENDED'
  );
  const { assertion: assertA } = boundary.mintSignedWorkloadAssertionForSchool(
    TENANT_A,
    INSTANCE_A,
    F0_SIRAT_PURPOSE_SECURITY_DB
  );
  await assert.rejects(
    () =>
      scmeService.authorizeAccess(
        {
          credentialId: recA.dbCredentialId,
          consumingService: F0_SIRAT_CONSUMING_SERVICE,
          workloadIdentity: BACKEND_SA,
          environment: 'PRODUCTION',
          tenantId: TENANT_A,
          workloadAssertion: assertA,
          purpose: F0_SIRAT_PURPOSE_SECURITY_DB
        },
        WORKLOAD_ACTOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_CREDENTIAL_SUSPENDED'
  );

  // School B remains completely unaffected!
  const ctxB = await boundary.resolveLocalSecurityContext(TENANT_B, INSTANCE_B);
  assert.equal(ctxB.tenantId, TENANT_B);
  assert.equal(ctxB.resolutionMode, 'local_cache');

  // [10] Revoke School A DB credential (with PIAM approval) -> SCME_CREDENTIAL_REVOKED
  await scmeService.revokeCredential(
    {
      credentialId: recA.dbCredentialId,
      reason: 'Confirmed compromise',
      emergency: true,
      piamApproval: makeApproval('scme_secret_revocation_emergency', recA.dbCredentialId)
    },
    SUPER_ADMIN
  );
  assert.ok(capturedRevocations.some(e => e.tenantId === TENANT_A && e.action === 'revoked'));
  await assert.rejects(
    () => boundary.resolveLocalSecurityContext(TENANT_A, INSTANCE_A),
    (err: unknown) => err instanceof F0SecurityBoundaryError && err.code === 'F0_SCME_BOUNDARY_REVOKED'
  );

  // [11] Suspend then revoke School B workload binding -> SCME_WORKLOAD_BINDING_SUSPENDED / REVOKED
  await scmeService.suspendSchoolWorkloadBinding(recB.bindingId, 'Tenant billing hold', SUPER_ADMIN);
  const { assertion: assertB } = boundary.mintSignedWorkloadAssertionForSchool(
    TENANT_B,
    INSTANCE_B,
    F0_SIRAT_PURPOSE_SECURITY_DB
  );
  await assert.rejects(
    () =>
      scmeService.authorizeAccess(
        {
          credentialId: recB.dbCredentialId,
          consumingService: F0_SIRAT_CONSUMING_SERVICE,
          workloadIdentity: BACKEND_SA,
          environment: 'PRODUCTION',
          tenantId: TENANT_B,
          workloadAssertion: assertB,
          purpose: F0_SIRAT_PURPOSE_SECURITY_DB
        },
        WORKLOAD_ACTOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_WORKLOAD_BINDING_SUSPENDED'
  );

  await scmeService.revokeSchoolWorkloadBinding(
    recB.bindingId,
    'Permanent school termination',
    SUPER_ADMIN,
    makeApproval('scme_secret_revocation_emergency', recB.bindingId)
  );
  await assert.rejects(
    () =>
      scmeService.authorizeAccess(
        {
          credentialId: recB.dbCredentialId,
          consumingService: F0_SIRAT_CONSUMING_SERVICE,
          workloadIdentity: BACKEND_SA,
          environment: 'PRODUCTION',
          tenantId: TENANT_B,
          workloadAssertion: assertB,
          purpose: F0_SIRAT_PURPOSE_SECURITY_DB
        },
        WORKLOAD_ACTOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_WORKLOAD_BINDING_REVOKED'
  );
});

// =========================================================================
// MATRIX 14, 15, 16: LOCAL AUTH WITHOUT PER-LOGIN SCME CALLS,
//                    BOUNDED OUTAGE RESILIENCE, AND FAIL-CLOSED EXPIRY/STARTUP
// =========================================================================
test('Security Matrix [14, 15, 16]: Ordinary school auth runs locally without calling SCME; survives temporary SCME outage within lease; fails closed on lease expiry and startup outage', async () => {
  let fakeNow = Date.now();
  let scmeReachable = true;
  const { scmeService, boundary } = createHarness({
    nowFn: () => fakeNow,
    isScmeReachableFn: () => scmeReachable,
    defaultLeaseSeconds: 180
  });

  // [16] Startup commissioning when SCME is unavailable -> FAILS CLOSED
  scmeReachable = false;
  await assert.rejects(
    () =>
      boundary.commissionSchoolSecurityBoundary(
        {
          tenantId: TENANT_A,
          schoolId: SCHOOL_A,
          applicationInstanceId: INSTANCE_A,
          schoolDatabase: {
            databaseName: 'school_alpha_prod_db',
            connectionHostOrInstance: 'school-alpha-pg17',
            isolationMode: 'dedicated_database'
          },
          policyPiamApprovals: {
            dbPolicy: makeApproval('scme_policy_mutation'),
            cryptoPolicy: makeApproval('scme_policy_mutation')
          }
        },
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof F0SecurityBoundaryError && err.code === 'F0_SCME_BOOTSTRAP_UNAVAILABLE'
  );

  // Restore SCME and commission School A cleanly
  scmeReachable = true;
  await boundary.commissionSchoolSecurityBoundary(
    {
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      applicationInstanceId: INSTANCE_A,
      schoolDatabase: {
        databaseName: 'school_alpha_prod_db',
        connectionHostOrInstance: 'school-alpha-pg17',
        isolationMode: 'dedicated_database'
      },
      maxLeaseSeconds: 180,
      policyPiamApprovals: {
        dbPolicy: makeApproval('scme_policy_mutation'),
        cryptoPolicy: makeApproval('scme_policy_mutation')
      }
    },
    SUPER_ADMIN
  );

  // [14] Ordinary local auth operations perform ZERO calls to SCME
  boundary.resetScmeCallCount();
  for (let i = 0; i < 10; i++) {
    const ctx = await boundary.resolveLocalSecurityContext(TENANT_A, INSTANCE_A);
    assert.equal(ctx.resolutionMode, 'local_cache');
    const enc = await boundary.encryptForSchool(TENANT_A, INSTANCE_A, `login-state-${i}`);
    assert.equal(await boundary.decryptForSchool(TENANT_A, INSTANCE_A, enc), `login-state-${i}`);
  }
  assert.equal(boundary.getScmeCallCount(), 0);

  // [15A] Temporary SCME outage while lease is valid -> local auth continues in bounded resilient mode
  scmeReachable = false;
  const resilientCtx = await boundary.resolveLocalSecurityContext(TENANT_A, INSTANCE_A);
  assert.equal(resilientCtx.resolutionMode, 'local_cache_resilient');
  assert.equal(boundary.getScmeCallCount(), 0);

  // [15B] Lease expires while SCME is STILL unreachable -> FAILS CLOSED (never silently extends!)
  fakeNow += 240_000;
  await assert.rejects(
    () => boundary.resolveLocalSecurityContext(TENANT_A, INSTANCE_A),
    (err: unknown) => err instanceof F0SecurityBoundaryError && err.code === 'F0_SCME_LEASE_EXPIRED'
  );

  // [15C] SCME recovers -> next resolution refreshes lease transparently via SCME
  scmeReachable = true;
  const refreshedCtx = await boundary.resolveLocalSecurityContext(TENANT_A, INSTANCE_A);
  assert.equal(refreshedCtx.resolutionMode, 'scme_refreshed');
  assert.equal(boundary.getScmeCallCount(), 2);

  // Verify SiratAuthService.assertLocalAuthSecurityContext delegates cleanly
  const mockPool = {} as unknown as DatabasePool;
  const sirat = new SiratAuthService({ pool: mockPool, f0ScmeBoundary: boundary });
  const localCheck = await sirat.assertLocalAuthSecurityContext(TENANT_A, INSTANCE_A);
  assert.equal(localCheck?.tenantId, TENANT_A);
  assert.equal(localCheck?.resolutionMode, 'local_cache');
});

// =========================================================================
// LIFECYCLE & GOVERNANCE TESTS (17–25)
// =========================================================================
test('Lifecycle [17]: Database topology boundary strictly rejects sharing SCME dedicated database (curriculum_scme / curriculum-scme-pg17)', () => {
  assert.throws(
    () =>
      validateSchoolSecurityDatabaseBoundary({
        databaseName: 'curriculum_scme',
        connectionHostOrInstance: 'curious-subject-477114-e4:europe-west1:school-pg17',
        isolationMode: 'dedicated_database'
      }),
    (err: unknown) =>
      err instanceof F0SecurityBoundaryError && err.code === 'F0_SCME_DATABASE_BOUNDARY_VIOLATION'
  );

  assert.throws(
    () =>
      validateSchoolSecurityDatabaseBoundary({
        databaseName: 'school_alpha_db',
        connectionHostOrInstance: 'curious-subject-477114-e4:europe-west1:curriculum-scme-pg17',
        isolationMode: 'dedicated_database'
      }),
    (err: unknown) =>
      err instanceof F0SecurityBoundaryError && err.code === 'F0_SCME_DATABASE_BOUNDARY_VIOLATION'
  );
});

test('Lifecycle [18]: Overlap-safe school cryptographic key rotation decrypts v1 during overlap, encrypts new data with v2, and retires v1 cleanly', async () => {
  const { scmeService, boundary } = createHarness();
  const { recA } = await commissionTwoSchools(boundary, scmeService);

  const ctV1 = await boundary.encryptForSchool(TENANT_A, INSTANCE_A, 'in-flight-oidc-pkce-v1');
  const sigV1 = await boundary.signSchoolTokenPayload(TENANT_A, INSTANCE_A, 'token-v1');
  assert.ok(ctV1.startsWith('f0v1.'));

  // Rotate crypto key v1 -> v2 with overlap preserved
  const rot1 = await boundary.rotateSchoolSecurityCredential(
    {
      tenantId: TENANT_A,
      applicationInstanceId: INSTANCE_A,
      target: 'crypto_key',
      reason: 'Scheduled 90-day key rotation',
      piamApproval: makeApproval('secret_rotation_privileged', recA.cryptoCredentialId),
      retirePreviousImmediately: false
    },
    SUPER_ADMIN
  );
  assert.equal(rot1.previousVersion, 1);
  assert.equal(rot1.activeVersion, 2);

  // v1 ciphertext & signature still work during overlap; new ciphertext uses v2
  assert.equal(await boundary.decryptForSchool(TENANT_A, INSTANCE_A, ctV1), 'in-flight-oidc-pkce-v1');
  assert.equal(await boundary.verifySchoolTokenSignature(TENANT_A, INSTANCE_A, 'token-v1', sigV1), true);
  const ctV2 = await boundary.encryptForSchool(TENANT_A, INSTANCE_A, 'fresh-state-v2');
  assert.ok(ctV2.startsWith('f0v2.'));
  assert.equal(await boundary.decryptForSchool(TENANT_A, INSTANCE_A, ctV2), 'fresh-state-v2');

  // Rotate again with immediate retirement -> old v1 is completely purged
  const rot2 = await boundary.rotateSchoolSecurityCredential(
    {
      tenantId: TENANT_A,
      applicationInstanceId: INSTANCE_A,
      target: 'crypto_key',
      reason: 'Post-overlap retirement rotation',
      piamApproval: makeApproval('secret_rotation_privileged', recA.cryptoCredentialId),
      retirePreviousImmediately: true
    },
    SUPER_ADMIN
  );
  assert.equal(rot2.activeVersion, 3);
  assert.equal(rot2.retiredPrevious, true);
  await assert.rejects(
    () => boundary.decryptForSchool(TENANT_A, INSTANCE_A, ctV1),
    (err: unknown) => err instanceof F0SecurityBoundaryError && err.code === 'F0_SCME_CROSS_TENANT_DENIED'
  );
});

test('Lifecycle [19]: SiratAuthService revokes active school sessions and refresh tokens and writes audit record on security boundary event', async () => {
  const executedSql: string[] = [];
  const mockClient = {
    query: async (sql: string) => {
      executedSql.push(sql);
      return { rows: [], rowCount: 3, command: 'UPDATE', oid: 0, fields: [] };
    },
    release: () => undefined
  } as unknown as DatabaseClient;

  const sirat = new SiratAuthService({ pool: {} as unknown as DatabasePool });
  const result = await sirat.revokeAllSchoolSessionsForSecurityBoundaryEvent(mockClient, {
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    actorSubject: 'scme_revocation_hook',
    reason: 'School credential revoked in SCME'
  });

  assert.equal(result.revokedSessions, 3);
  assert.equal(result.revokedRefreshTokens, 3);
  assert.ok(executedSql.some(s => s.includes('UPDATE production.user_sessions')));
  assert.ok(executedSql.some(s => s.includes('UPDATE production.school_refresh_tokens')));
  assert.ok(executedSql.some(s => s.includes('INSERT INTO production.audit_events')));
});

test('Lifecycle [20 & 21]: School suspension, authorized reactivation, and permanent decommissioning enforce PIAM approval and prevent reuse', async () => {
  const { scmeService, boundary } = createHarness();
  const { recA } = await commissionTwoSchools(boundary, scmeService);

  // Suspend (with PRODUCTION PIAM approvals)
  const suspended = await boundary.suspendSchoolSecurityBoundary(
    TENANT_A,
    INSTANCE_A,
    'Temporary administrative suspension',
    SUPER_ADMIN,
    {
      dbSuspension: makeApproval('scme_secret_revocation_emergency', recA.dbCredentialId),
      cryptoSuspension: makeApproval('scme_secret_revocation_emergency', recA.cryptoCredentialId)
    }
  );
  assert.equal(suspended.status, 'suspended');
  await assert.rejects(
    () => boundary.resolveLocalSecurityContext(TENANT_A, INSTANCE_A),
    (err: unknown) => err instanceof F0SecurityBoundaryError && err.code === 'F0_SCME_BOUNDARY_SUSPENDED'
  );

  // Reactivate
  const reactivated = await boundary.reactivateSchoolSecurityBoundary(
    TENANT_A,
    INSTANCE_A,
    'Suspension lifted after compliance check',
    SUPER_ADMIN,
    makeApproval('scme_policy_mutation', recA.bindingId)
  );
  assert.equal(reactivated.status, 'active');
  const ctxAfterReactivate = await boundary.resolveLocalSecurityContext(TENANT_A, INSTANCE_A);
  assert.equal(ctxAfterReactivate.tenantId, TENANT_A);

  // Decommission without PIAM approval in PRODUCTION -> MUST FAIL CLOSED
  await assert.rejects(
    () =>
      boundary.decommissionSchoolSecurityBoundary(
        TENANT_A,
        INSTANCE_A,
        'Unauthorized decommission attempt',
        SUPER_ADMIN
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PIAM_APPROVAL_REQUIRED'
  );

  // Decommission with valid PIAM approvals -> permanent revocation & cache purge
  const decomm = await boundary.decommissionSchoolSecurityBoundary(
    TENANT_A,
    INSTANCE_A,
    'School contract terminated',
    SUPER_ADMIN,
    {
      bindingRevocation: makeApproval('scme_secret_revocation_emergency', recA.bindingId),
      dbRevocation: makeApproval('scme_secret_revocation_emergency', recA.dbCredentialId),
      cryptoRevocation: makeApproval('scme_secret_revocation_emergency', recA.cryptoCredentialId)
    }
  );
  assert.equal(decomm.status, 'decommissioned');
  await assert.rejects(
    () => boundary.bootstrapSchoolInstance({ tenantId: TENANT_A, applicationInstanceId: INSTANCE_A }),
    (err: unknown) => err instanceof F0SecurityBoundaryError && err.code === 'F0_SCME_BOUNDARY_DECOMMISSIONED'
  );
  await assert.rejects(
    () => boundary.reactivateSchoolSecurityBoundary(TENANT_A, INSTANCE_A, 'Retry', SUPER_ADMIN),
    (err: unknown) => err instanceof F0SecurityBoundaryError
  );
});

test('Lifecycle [22]: Commissioning is idempotent on retry and Mode A UnifiedSchoolLifecycleCoordinator blocks activation if F0/SCME commissioning fails', async () => {
  const { scmeService, boundary } = createHarness();

  // First commissioning + idempotent retry produce same credential & binding IDs
  const first = await boundary.commissionSchoolSecurityBoundary(
    {
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      applicationInstanceId: INSTANCE_A,
      schoolDatabase: {
        databaseName: 'school_alpha_prod_db',
        connectionHostOrInstance: 'school-alpha-pg17',
        isolationMode: 'dedicated_database'
      },
      policyPiamApprovals: {
        dbPolicy: makeApproval('scme_policy_mutation'),
        cryptoPolicy: makeApproval('scme_policy_mutation')
      }
    },
    SUPER_ADMIN
  );
  const retry = await boundary.commissionSchoolSecurityBoundary(
    {
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      applicationInstanceId: INSTANCE_A,
      schoolDatabase: {
        databaseName: 'school_alpha_prod_db',
        connectionHostOrInstance: 'school-alpha-pg17',
        isolationMode: 'dedicated_database'
      }
    },
    SUPER_ADMIN
  );
  assert.equal(retry.bindingId, first.bindingId);
  assert.equal(retry.dbCredentialId, first.dbCredentialId);
  assert.equal(retry.cryptoCredentialId, first.cryptoCredentialId);

  // Mode A provisioning coordinator: failing F0/SCME commissioning MUST block activation
  const principal = createVerifiedTenantPrincipal({
    valid: true,
    context: {
      userId: 'admin_u1',
      tenantId: TENANT_B,
      role: 'super_admin',
      email: 'admin@curriculumserver.io',
      sessionId: 'sess_f0_test'
    } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
  });
  const coordinator = new UnifiedSchoolLifecycleCoordinator(
    new InMemoryUnifiedProvisioningLifecycleStore()
  );

  const baseAdapters = {
    createOrReviseIiapeProfile: async ({
      previousProfileId,
      previousProfileVersion
    }: {
      previousProfileId: string | null;
      previousProfileVersion: number | null;
    }) => ({
      profileId: previousProfileId ?? 'iiape_beta_001',
      profileVersion: (previousProfileVersion ?? 0) + 1
    }),
    executeCsIimePlan: async ({ run }: { run: { runId: string } }) => ({
      ok: true,
      csiimePlanId: `plan_${run.runId}`,
      csiimeExecutionId: `exec_${run.runId}`,
      evidenceSummary: 'CS-IIME plan verified.'
    }),
    registerSchoolAndTenant: async () => ({
      ok: true,
      evidenceSummary: 'Tenant and school registered.'
    }),
    provisionSiratAndCentralIam: async () => ({
      ok: true,
      evidenceSummary: 'SIRAT F0 and Central IAM verified.'
    }),
    provisionDatabaseStorageAndServices: async () => ({
      ok: true,
      evidenceSummary: 'Database and storage verified.'
    }),
    reconcileFeaturesAndMigrations: async () => ({
      ok: true,
      evidenceSummary: 'Features reconciled and migrations verified.'
    }),
    triggerAndVerifyCloudBuildDeployment: async () => ({
      ok: true,
      cloudBuildId: 'cb_test_1',
      cloudBuildRegion: 'europe-west1',
      evidenceSummary: 'Cloud Build deployment verified.'
    }),
    runPostExecutionVerification: async () => ({
      ok: true,
      evidenceSummary: 'Post-execution health verification passed.'
    })
  };

  const submitted = await coordinator.submitNewSchoolInstance(
    principal,
    {
      tenantId: TENANT_B,
      schoolId: SCHOOL_B,
      applicationInstanceId: INSTANCE_B,
      schoolName: 'Beta Academy',
      idempotencyKey: `idem_fail_${randomUUID()}`,
      provisioningModel: 'application_plus_suites',
      selectedSuites: ['administration'],
      deploymentArchitecture: 'shared_cloud_run',
      databaseStrategy: 'shared_schema_isolated',
      databaseProvider: 'supabase_postgres',
      storageStrategy: 'central_cloud_storage_tenant_prefix',
      commercialAuthorization: {
        authorized: true,
        entitlementReferences: ['ent_beta_001'],
        entitledSuites: ['administration'],
        paymentReference: 'pay_beta_001'
      }
    },
    baseAdapters
  );

  if (submitted.run.unifiedStatus === 'awaiting_internal_approval') {
    const approver = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        userId: 'admin_approver_u2',
        tenantId: TENANT_B,
        role: 'super_admin',
        email: 'approver@curriculumserver.io',
        sessionId: 'sess_f0_approver'
      } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
    });
    await coordinator.approveRun(approver, submitted.run.runId, {
      approved: true,
      reason: 'Approved for Beta Academy F0/SCME provisioning test.',
      piamApprovalReference: 'PIAM-BETA-F0-001'
    });
  }

  // Execute with failing F0/SCME adapter -> run stops cleanly in partially_completed with gate false
  const failedRun = await coordinator.executeOrResumeRun(principal, submitted.run.runId, {
    ...baseAdapters,
    commissionF0ScmeSecurityBoundary: async () => ({
      ok: false,
      retryable: true,
      errorCode: 'F0_SCME_BOOTSTRAP_UNAVAILABLE',
      errorMessage: 'SCME commissioning failed during Mode A bootstrap.'
    })
  });
  assert.equal(failedRun.unifiedStatus, 'partially_completed');
  assert.equal(failedRun.activationGates.f0ScmeSecurityBoundaryVerified?.passed, false);
  assert.equal(areAllMandatoryActivationGatesPassed(failedRun.activationGates), false);

  // Retry/resume with real F0/SCME commissioning -> succeeds and reaches operational
  const resumedRun = await coordinator.executeOrResumeRun(principal, submitted.run.runId, {
    ...baseAdapters,
    commissionF0ScmeSecurityBoundary: async ({ run }) => {
      const rec = await boundary.commissionSchoolSecurityBoundary(
        {
          tenantId: run.tenantId,
          schoolId: run.schoolId,
          applicationInstanceId: run.applicationInstanceId,
          schoolDatabase: {
            databaseName: 'school_beta_prod_db',
            connectionHostOrInstance: 'school-beta-pg17',
            isolationMode: 'dedicated_database'
          },
          policyPiamApprovals: {
            dbPolicy: makeApproval('scme_policy_mutation'),
            cryptoPolicy: makeApproval('scme_policy_mutation')
          }
        },
        SUPER_ADMIN
      );
      return {
        ok: true,
        evidenceSummary: `f0_scme_binding:${rec.bindingId}`
      };
    },
    triggerAndVerifyCloudBuildDeployment: async () => ({
      ok: true,
      cloudBuildId: 'cb_test_2',
      cloudBuildRegion: 'europe-west1',
      evidenceSummary: 'Cloud Build deployment verified.'
    })
  });
  assert.equal(resumedRun.unifiedStatus, 'activation_pending');
  assert.equal(resumedRun.activationGates.f0ScmeSecurityBoundaryVerified?.passed, true);

  const operational = await coordinator.activateVerifiedInstance(principal, resumedRun.runId, {
    adminOwnerVerified: true,
    adminEmail: 'principal@betaacademy.edu.ng',
    invitationDelivered: true,
    adminActivated: true
  });
  assert.equal(operational.unifiedStatus, 'operational');
  assert.equal(areAllMandatoryActivationGatesPassed(operational.activationGates), true);
  assert.ok(scmeService.listSchoolWorkloadBindings(SUPER_ADMIN, { tenantId: TENANT_B }).length === 1);
});

test('Lifecycle [23]: Downstream F1-F15 features are blocked until F0/SCME commissioning succeeds and blocked again on suspension', async () => {
  const { boundary } = createHarness();
  const mockClient = {
    query: async () => ({
      rows: [
        {
          tenant_id: TENANT_A,
          application_instance_id: INSTANCE_A,
          feature_id: 'secure_cbt_lockdown',
          school_id: SCHOOL_A,
          template_id: 'tmpl_cbt',
          template_version: '1.0.0',
          lifecycle_state: 'operational',
          entitled: true,
          enabled: true,
          config_json: {},
          config_version: 1,
          dependency_snapshot: [],
          readiness_evidence: [],
          degraded_reason: null,
          suspended_reason: null,
          installed_at: new Date(),
          configured_at: new Date(),
          activated_at: new Date(),
          updated_at: new Date()
        }
      ],
      rowCount: 1,
      command: 'SELECT',
      oid: 0,
      fields: []
    }),
    release: () => undefined
  } as unknown as DatabaseClient;

  const featureService = new FeatureLifecycleService({} as unknown as DatabasePool, boundary);

  // Uncommissioned school -> downstream feature runtime check MUST fail with DEPENDENCY_ERROR (422)
  await assert.rejects(
    () => featureService.assertInstanceFeatureActive(mockClient, TENANT_A, INSTANCE_A, 'secure_cbt_lockdown'),
    (err: unknown) => err instanceof FeatureLifecycleError && err.code === 'DEPENDENCY_ERROR' && err.httpStatus === 422
  );

  // Commission F0/SCME -> downstream feature check now succeeds
  const commRec = await boundary.commissionSchoolSecurityBoundary(
    {
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      applicationInstanceId: INSTANCE_A,
      schoolDatabase: {
        databaseName: 'school_alpha_prod_db',
        connectionHostOrInstance: 'school-alpha-pg17',
        isolationMode: 'dedicated_database'
      },
      policyPiamApprovals: {
        dbPolicy: makeApproval('scme_policy_mutation'),
        cryptoPolicy: makeApproval('scme_policy_mutation')
      }
    },
    SUPER_ADMIN
  );
  const activeFeature = await featureService.assertInstanceFeatureActive(
    mockClient,
    TENANT_A,
    INSTANCE_A,
    'secure_cbt_lockdown'
  );
  assert.equal(activeFeature.featureId, 'secure_cbt_lockdown');

  // Suspend school boundary -> downstream feature immediately blocked again
  await boundary.suspendSchoolSecurityBoundary(TENANT_A, INSTANCE_A, 'Compliance hold', SUPER_ADMIN, {
    dbSuspension: makeApproval('scme_secret_revocation_emergency', commRec.dbCredentialId),
    cryptoSuspension: makeApproval('scme_secret_revocation_emergency', commRec.cryptoCredentialId)
  });
  await assert.rejects(
    () => featureService.assertInstanceFeatureActive(mockClient, TENANT_A, INSTANCE_A, 'secure_cbt_lockdown'),
    (err: unknown) => err instanceof FeatureLifecycleError && err.code === 'DEPENDENCY_ERROR'
  );
});

test('Lifecycle [24 & 25]: Zero plaintext secret leakage across all audit/event/report surfaces AND HTTP /access/authorize enforces x-scme-workload-assertion header', async () => {
  const { scmeService, boundary } = createHarness();
  const sentinelDbPassword = 'SENTINEL_F0_DB_PASSWORD_NEVER_LOG_XYZ_98765!';
  const recA = await boundary.commissionSchoolSecurityBoundary(
    {
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      applicationInstanceId: INSTANCE_A,
      schoolDatabase: {
        databaseName: 'school_alpha_prod_db',
        connectionHostOrInstance: 'school-alpha-pg17',
        isolationMode: 'dedicated_database'
      },
      initialDatabasePassword: sentinelDbPassword,
      policyPiamApprovals: {
        dbPolicy: makeApproval('scme_policy_mutation'),
        cryptoPolicy: makeApproval('scme_policy_mutation')
      }
    },
    SUPER_ADMIN
  );

  // [24] Verify zero plaintext leakage across ALL observable SCME & commissioning surfaces
  const fullSerializedSurface = JSON.stringify({
    commissioning: recA,
    credentials: scmeService.listCredentials(SUPER_ADMIN),
    bindings: scmeService.listSchoolWorkloadBindings(SUPER_ADMIN),
    policies: scmeService.listAccessPolicies(SUPER_ADMIN),
    accessEvents: scmeService.listAccessEvents(SUPER_ADMIN),
    auditEvents: scmeService.listAuditEvents(SUPER_ADMIN),
    alerts: scmeService.listSecurityAlerts(SUPER_ADMIN),
    operations: scmeService.listOperations(SUPER_ADMIN)
  });
  assert.equal(fullSerializedSurface.includes(sentinelDbPassword), false);

  // [25] Verify HTTP POST /api/v1/scme/access/authorize enforces x-scme-workload-assertion
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/scme',
    createScmeRouter({
      scmeService,
      verifyServiceToken: async (_token, expectedAudience) => ({
        email: BACKEND_SA,
        subject: 'sub-backend-runtime',
        audience: expectedAudience
      })
    })
  );
  const server = app.listen(0);
  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1/scme/access/authorize`;

    // Without x-scme-workload-assertion header -> 403 SCME_TENANT_BINDING_REQUIRED
    const missingAssertionRes = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer verified-google-oidc-token'
      },
      body: JSON.stringify({
        credentialId: recA.dbCredentialId,
        consumingService: F0_SIRAT_CONSUMING_SERVICE,
        environment: 'PRODUCTION',
        tenantId: TENANT_A,
        purpose: F0_SIRAT_PURPOSE_SECURITY_DB
      })
    });
    assert.equal(missingAssertionRes.status, 403);
    const missingBody = (await missingAssertionRes.json()) as { errorCode?: string };
    assert.equal(missingBody.errorCode, 'SCME_TENANT_BINDING_REQUIRED');

    // With valid x-scme-workload-assertion header -> 200 metadata-only lease (ZERO plaintext in JSON!)
    const { assertion } = boundary.mintSignedWorkloadAssertionForSchool(
      TENANT_A,
      INSTANCE_A,
      F0_SIRAT_PURPOSE_SECURITY_DB
    );
    const okRes = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer verified-google-oidc-token',
        [SCME_WORKLOAD_ASSERTION_HEADER]: assertion
      },
      body: JSON.stringify({
        credentialId: recA.dbCredentialId,
        consumingService: F0_SIRAT_CONSUMING_SERVICE,
        environment: 'PRODUCTION',
        tenantId: TENANT_A,
        schoolId: SCHOOL_A,
        applicationInstanceId: INSTANCE_A,
        purpose: F0_SIRAT_PURPOSE_SECURITY_DB
      })
    });
    assert.equal(okRes.status, 200);
    const okText = await okRes.text();
    assert.equal(okText.includes(sentinelDbPassword), false);
    const okJson = JSON.parse(okText) as {
      success: boolean;
      data: { authorized: boolean; verifiedTenantId: string; verifiedBindingId: string };
    };
    assert.equal(okJson.success, true);
    assert.equal(okJson.data.authorized, true);
    assert.equal(okJson.data.verifiedTenantId, TENANT_A);
    assert.equal(okJson.data.verifiedBindingId, recA.bindingId);
  } finally {
    server.close();
  }
});
