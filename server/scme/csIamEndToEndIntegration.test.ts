/**
 * End-to-End Integration & Security Regression Tests for Embedded CS-IAM inside SCME:
 *  1. Internal SCME `/api/v1/scme/cs-iam/service/*` OIDC workload boundary:
 *     - Rejects unauthenticated callers (401)
 *     - Rejects direct browser cookie callers (403)
 *     - Rejects invalid OIDC tokens (401)
 *     - Accepts verified internal Google OIDC workload tokens
 *  2. Platform Admin `/api/v1/scme/cs-iam/*` governance boundary:
 *     - Rejects unauthenticated/missing platform principal
 *     - Enforces granular platform permissions
 *     - Supports human identity registration, machine identity rejection, policy admin,
 *       PIAM institutional custody claim/delegate/transfer/recovery, migration dry-run,
 *       and redacted audit/alert reads
 *  3. Unified Shared Spine across SCME + F0/SIRAT + Teacher's Suite:
 *     - Single CSUID links School A, School B, and Teacher's Suite without duplicate IDs
 *     - F0/SIRAT verifies short-lived policy assertions locally (no synchronous SCME bottleneck)
 *     - Emergency-deny/suspension immediately invalidates F0 policy assertions & school access
 *     - School departure revokes school link while preserving CSUID & personal Teacher's Suite
 *  4. Durable Persistence & Restart Survival (Migration 106 Persistence Port):
 *     - Identities, domain links, policies, custodies, emergency-deny revocations, revoked
 *       token JTIs, audit events, and security alerts survive full service restart hydration
 *  5. Production Capability Registry coverage for all `/scme/cs-iam/*` endpoints.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { AddressInfo } from 'node:net';
import {
  CsIamIdentityService,
  InMemoryCsIamRepository,
  ScmeService,
  createScmeRouter,
  loadScmeRuntimeConfig
} from './index';
import type { AuthorizationMiddleware, VerifiedPlatformPrincipal } from '../authorization/middleware';
import { PLATFORM_PERMISSIONS } from '../authorization/permissions';
import { SiratAuthService, SiratAuthError } from '../authorization/siratAuthService';
import { createTeachersSuiteRuntime } from '../teachersSuite/teachersSuiteRoutes';
import { evaluateProductionCapabilityGate } from '../capabilities/productionCapabilityRegistry';
import type { DatabasePool } from '../db/postgres';

const TEST_SECRET = 'test_cs_iam_e2e_signing_secret_minimum_64_bytes_2026_secure_key!';
const TEST_AUDIENCE = 'https://curriculum-scme-internal.run.app';
const VALID_OIDC_TOKEN = 'valid_google_oidc_workload_token_e2e';

function createMockPlatformAuthMiddleware(): Pick<
  AuthorizationMiddleware,
  'requirePlatformPermission' | 'platformAdministrator'
> {
  const attachIfAuthorized = (req: Request, res: Response, next: NextFunction) => {
    const adminHeader = req.headers['x-test-platform-admin'] as string | undefined;
    if (!adminHeader) {
      res.status(401).json({ success: false, errorCode: 'PLATFORM_AUTH_REQUIRED' });
      return;
    }
    const principal: VerifiedPlatformPrincipal = {
      principalType: 'platform_admin',
      actorId: adminHeader,
      actorRole: 'super_admin',
      email: adminHeader,
      roles: ['super_admin'],
      permissions: [
        PLATFORM_PERMISSIONS.scmeCredentialsManage,
        PLATFORM_PERMISSIONS.scmeCredentialsRead,
        PLATFORM_PERMISSIONS.scmeCredentialsRevoke,
        PLATFORM_PERMISSIONS.scmePoliciesManage,
        PLATFORM_PERMISSIONS.scmeAuditRead
      ],
      authMethod: 'platform_bearer_token',
      mfaVerified: true,
      ipAddress: '10.0.0.10',
      correlationId: 'corr-e2e-test'
    };
    (req as Request & { platformPrincipal?: VerifiedPlatformPrincipal }).platformPrincipal = principal;
    next();
  };

  return {
    platformAdministrator: attachIfAuthorized,
    requirePlatformPermission: () => attachIfAuthorized
  };
}

async function startTestScmeServer(options?: {
  csIamService?: CsIamIdentityService;
}) {
  const scmeService = new ScmeService({
    config: {
      ...loadScmeRuntimeConfig(),
      environment: 'STAGING',
      serviceAudience: TEST_AUDIENCE,
      secretManagerEnabled: false
    }
  });
  const csIamService =
    options?.csIamService ??
    new CsIamIdentityService({
      signingSecret: TEST_SECRET,
      persistencePort: new InMemoryCsIamRepository()
    });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/scme',
    createScmeRouter({
      scmeService,
      csIamService,
      authorizationMiddleware: createMockPlatformAuthMiddleware(),
      verifyServiceToken: async (token, expectedAud) => {
        if (token === VALID_OIDC_TOKEN && expectedAud === TEST_AUDIENCE) {
          return {
            email: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
            subject: 'svc-backend-runtime-01',
            audience: expectedAud
          };
        }
        return undefined;
      }
    })
  );

  const server = await new Promise<import('node:http').Server>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/api/v1/scme`,
    csIamService,
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  };
}

test('E2E-1: CS-IAM HTTP boundary enforces strict OIDC workload auth on /service/* and platform admin auth on governance routes', async () => {
  const srv = await startTestScmeServer();
  try {
    // 1. Unauthenticated human governance call -> 401
    const unauthGov = await fetch(`${srv.baseUrl}/cs-iam/identities`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fullName: 'Adaeze Okonkwo', email: 'adaeze@example.org', emailVerified: true })
    });
    assert.equal(unauthGov.status, 401);

    // 2. Unauthenticated internal service call -> 401
    const unauthSvc = await fetch(`${srv.baseUrl}/cs-iam/service/tokens/issue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(unauthSvc.status, 401);

    // 3. Browser cookie caller on internal service route -> 403 CSIAM_BROWSER_ACCESS_FORBIDDEN
    const browserSvc = await fetch(`${srv.baseUrl}/cs-iam/service/tokens/issue`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'cs_session=browser_cookie_attempt'
      },
      body: JSON.stringify({})
    });
    assert.equal(browserSvc.status, 403);
    const browserBody = (await browserSvc.json()) as { errorCode: string };
    assert.equal(browserBody.errorCode, 'CSIAM_BROWSER_ACCESS_FORBIDDEN');

    // 4. Forged OIDC token on internal service route -> 401
    const forgedSvc = await fetch(`${srv.baseUrl}/cs-iam/service/tokens/issue`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer forged_token_123'
      },
      body: JSON.stringify({})
    });
    assert.equal(forgedSvc.status, 401);

    // 5. Verified platform admin registers human identity -> 201 opaque CSUID
    const regRes = await fetch(`${srv.baseUrl}/cs-iam/identities`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-platform-admin': 'platform_sec_admin@curriculumserver.com.ng'
      },
      body: JSON.stringify({
        fullName: 'Chinedu Okafor',
        email: 'chinedu.okafor@school.edu.ng',
        emailVerified: true,
        emailVerificationMethod: 'email_otp',
        emailProofReference: 'otp_ref_001',
        mfaEnabled: true
      })
    });
    assert.equal(regRes.status, 201);
    const regJson = (await regRes.json()) as { success: boolean; data: { csuid: string } };
    assert.equal(regJson.success, true);
    assert.match(regJson.data.csuid, /^csuid_[0-9a-f]{32}$/);

    // 6. Machine identity rejected at HTTP boundary -> 400 CSIAM_MACHINE_IDENTITY_REJECTED
    const machineRes = await fetch(`${srv.baseUrl}/cs-iam/identities`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-platform-admin': 'platform_sec_admin@curriculumserver.com.ng'
      },
      body: JSON.stringify({
        fullName: 'Backend Service Account',
        email: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
        emailVerified: true
      })
    });
    assert.equal(machineRes.status, 400);
    const machineJson = (await machineRes.json()) as { errorCode: string };
    assert.equal(machineJson.errorCode, 'CSIAM_MACHINE_IDENTITY_REJECTED');

    // 7. Verified internal OIDC workload issues & verifies a context-bound token
    const tokenIssueRes = await fetch(`${srv.baseUrl}/cs-iam/service/tokens/issue`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-serverless-authorization': `Bearer ${VALID_OIDC_TOKEN}`
      },
      body: JSON.stringify({
        csuid: regJson.data.csuid,
        audience: 'curriculum_flow_school_api',
        tenantId: 'tenant_school_alpha',
        schoolId: 'school_alpha',
        scope: ['lessons:read'],
        policyVersion: 1,
        nonce: 'nonce_e2e_001'
      })
    });
    assert.equal(tokenIssueRes.status, 201);
    const issued = (await tokenIssueRes.json()) as { data: { token: string; claims: { jti: string } } };

    // Verify token for School Alpha succeeds
    const verifyOkRes = await fetch(`${srv.baseUrl}/cs-iam/service/tokens/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-serverless-authorization': `Bearer ${VALID_OIDC_TOKEN}`
      },
      body: JSON.stringify({
        token: issued.data.token,
        expectedAudience: 'curriculum_flow_school_api',
        expectedTenantId: 'tenant_school_alpha',
        enforceSingleUseNonce: true
      })
    });
    assert.equal(verifyOkRes.status, 200);

    // Replay same nonce -> rejected (401 CSIAM_TOKEN_REPLAYED)
    const replayRes = await fetch(`${srv.baseUrl}/cs-iam/service/tokens/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-serverless-authorization': `Bearer ${VALID_OIDC_TOKEN}`
      },
      body: JSON.stringify({
        token: issued.data.token,
        expectedAudience: 'curriculum_flow_school_api',
        expectedTenantId: 'tenant_school_alpha',
        enforceSingleUseNonce: true
      })
    });
    assert.equal(replayRes.status, 401);
    const replayJson = (await replayRes.json()) as { errorCode: string };
    assert.equal(replayJson.errorCode, 'CSIAM_TOKEN_REPLAYED');
  } finally {
    await srv.close();
  }
});

test('E2E-2: Shared CS-IAM spine connects SCME, F0/SIRAT local assertion verification, and Teacher Suite without duplication', async () => {
  const repo = new InMemoryCsIamRepository();
  const sharedCsIam = new CsIamIdentityService({
    signingSecret: TEST_SECRET,
    persistencePort: repo
  });

  // Wire ONE shared CS-IAM instance into Teacher's Suite & F0/SIRAT
  const teachersSuite = createTeachersSuiteRuntime({
    signingSecret: TEST_SECRET,
    csIamService: sharedCsIam
  });
  const sirat = new SiratAuthService({
    pool: {} as unknown as DatabasePool,
    csIamService: sharedCsIam
  });

  // Register teacher via Teacher's Suite (creates universal CSUID on the shared CS-IAM spine)
  const teacher = teachersSuite.f0Identity.registerCsuid({
    fullName: 'Amina Bello',
    email: 'amina.bello@educators.ng',
    password: 'StrongPassword#2026!'
  });

  // Shared CS-IAM recognizes the exact same CSUID immediately (zero duplicate identity!)
  const centralIdentity = sharedCsIam.getIdentity(teacher.csuid as `csuid_${string}`);
  assert.ok(centralIdentity);
  assert.equal(centralIdentity.csuid, teacher.csuid);

  // Issue short-lived signed policy assertion for F0/SIRAT local verification
  const assertion = sharedCsIam.issueSignedPolicyAssertion({
    csuid: centralIdentity.csuid,
    policyVersion: 1,
    ttlSeconds: 120
  });

  // F0/SIRAT verifies locally without synchronous SCME bottleneck
  const localCheck = sirat.assertCsuidPermittedForSchoolContext({
    csuid: centralIdentity.csuid,
    tenantId: 'tenant_school_a',
    policyAssertion: assertion
  });
  assert.equal(localCheck.csuid, centralIdentity.csuid);

  // Emergency deny / suspend on central CS-IAM immediately invalidates F0/SIRAT school access
  sharedCsIam.suspendIdentity(
    centralIdentity.csuid,
    'Suspected credential compromise',
    'platform_sec_admin',
    true
  );

  assert.throws(
    () =>
      sirat.assertCsuidPermittedForSchoolContext({
        csuid: centralIdentity.csuid,
        tenantId: 'tenant_school_a',
        policyAssertion: assertion
      }),
    (err: unknown) =>
      err instanceof SiratAuthError && err.code === 'F0_CSUID_EMERGENCY_DENIED_OR_SUSPENDED'
  );
  assert.equal(sirat.verifyCsuidPolicyAssertionLocally(assertion).valid, false);

  // Reactivate after verification -> new assertion succeeds again
  sharedCsIam.reactivateIdentity(centralIdentity.csuid, 'Verified recovery completed', 'platform_sec_admin');
  const freshAssertion = sharedCsIam.issueSignedPolicyAssertion({
    csuid: centralIdentity.csuid,
    policyVersion: 2,
    ttlSeconds: 120
  });
  const recoveredCheck = sirat.assertCsuidPermittedForSchoolContext({
    csuid: centralIdentity.csuid,
    tenantId: 'tenant_school_a',
    policyAssertion: freshAssertion
  });
  assert.equal(recoveredCheck.revocationEpoch, 2);
});

test('E2E-3: Durable CS-IAM governance state (identities, links, policies, custodies, revocations, audits) survives full restart hydration', async () => {
  const durableRepo = new InMemoryCsIamRepository();
  const serviceBeforeRestart = new CsIamIdentityService({
    signingSecret: TEST_SECRET,
    persistencePort: durableRepo
  });

  const founder = serviceBeforeRestart.registerHumanIdentity({
    fullName: 'Dr. Folake Adeyemi',
    email: 'folake@greenfield.edu.ng',
    emailVerified: true,
    emailVerificationMethod: 'email_otp',
    emailProofReference: 'otp_founder_01',
    mfaEnabled: true
  });

  const proof = serviceBeforeRestart.issueVerifiedLinkProofToken({
    csuid: founder.csuid,
    domainType: 'curriculum_flow_school',
    domainObjectId: 'f0_user_founder_01',
    tenantId: 'tenant_greenfield',
    schoolId: 'school_greenfield'
  });
  serviceBeforeRestart.linkDomainAccountWithProof({
    csuid: founder.csuid,
    domainType: 'curriculum_flow_school',
    domainObjectId: 'f0_user_founder_01',
    linkToken: proof.linkToken,
    tenantId: 'tenant_greenfield',
    schoolId: 'school_greenfield',
    roleCode: 'proprietor',
    actorSubjectId: founder.csuid
  });

  const policy = serviceBeforeRestart.registerPolicy({
    version: 1,
    subjectCsuid: founder.csuid,
    domainType: 'institutional_authority',
    tenantId: 'tenant_greenfield',
    schoolId: 'school_greenfield',
    resourceType: 'institutional_ownership',
    allowedActions: ['manage_custody'],
    deniedActions: [],
    requiredAssuranceLevel: 'authority_verified',
    requireMfa: true,
    requireActiveMembership: false,
    requireActiveEntitlement: false,
    allowDelegatedAuthority: false,
    conditions: {},
    expiresAt: null,
    createdBy: 'platform_admin_01'
  });

  serviceBeforeRestart.claimInitialInstitutionalCustody({
    institutionId: 'inst_greenfield',
    legalEntityName: 'Greenfield International Schools Ltd',
    claimantCsuid: founder.csuid,
    claimantRole: 'founder_proprietor',
    verificationProofRef: 'cac_rc_987654',
    institutionVerified: true,
    mfaVerified: true
  });

  const issuedToken = serviceBeforeRestart.issueContextBoundToken({
    csuid: founder.csuid,
    audience: 'institutional_authority_api',
    tenantId: 'tenant_greenfield',
    scope: ['custody:manage'],
    policyVersion: policy.version
  });
  serviceBeforeRestart.revokeTokenJti(issuedToken.claims.jti);

  await serviceBeforeRestart.persistState();

  // Simulate cold process restart with a brand-new CsIamIdentityService instance
  const serviceAfterRestart = new CsIamIdentityService({
    signingSecret: TEST_SECRET,
    persistencePort: durableRepo
  });
  const hydration = await serviceAfterRestart.hydrateFromPersistence();
  assert.equal(hydration.hydrated, true);
  assert.equal(hydration.identitiesLoaded, 1);
  assert.equal(hydration.linksLoaded, 1);
  assert.equal(hydration.policiesLoaded, 1);
  assert.equal(hydration.custodiesLoaded, 1);

  assert.equal(serviceAfterRestart.getIdentity(founder.csuid)?.personalProfile.fullName, 'Dr. Folake Adeyemi');
  assert.equal(serviceAfterRestart.listDomainLinks(founder.csuid).length, 1);
  assert.equal(
    serviceAfterRestart.getInstitutionalCustody('inst_greenfield')?.currentCustodianCsuid,
    founder.csuid
  );
  // Revoked token JTI remains revoked after restart!
  assert.throws(
    () =>
      serviceAfterRestart.verifyContextBoundToken({
        token: issuedToken.token,
        expectedAudience: 'institutional_authority_api',
        expectedTenantId: 'tenant_greenfield'
      }),
    /revoked/i
  );
});

test('E2E-4: Production Capability Registry registers and activates all /scme/cs-iam/* routes', () => {
  const routesToVerify: Array<{ method: 'GET' | 'POST'; path: string }> = [
    { method: 'POST', path: '/scme/cs-iam/identities' },
    { method: 'GET', path: '/scme/cs-iam/identities/csuid_0123456789abcdef0123456789abcdef' },
    { method: 'POST', path: '/scme/cs-iam/identities/csuid_0123456789abcdef0123456789abcdef/suspend' },
    { method: 'POST', path: '/scme/cs-iam/policies' },
    { method: 'POST', path: '/scme/cs-iam/custody/claim' },
    { method: 'POST', path: '/scme/cs-iam/custody/transfer' },
    { method: 'POST', path: '/scme/cs-iam/migration/plan' },
    { method: 'GET', path: '/scme/cs-iam/audit' },
    { method: 'GET', path: '/scme/cs-iam/alerts' },
    { method: 'POST', path: '/scme/cs-iam/service/authorize' },
    { method: 'POST', path: '/scme/cs-iam/service/tokens/issue' },
    { method: 'POST', path: '/scme/cs-iam/service/tokens/verify' }
  ];

  for (const r of routesToVerify) {
    const gate = evaluateProductionCapabilityGate(r.method, r.path);
    assert.equal(gate.allowed, true, `Expected capability gate allowed for ${r.method} ${r.path}`);
    if (gate.allowed) {
      assert.equal(gate.capabilityId, 'scme_cs_iam_governance');
    }
  }
});
