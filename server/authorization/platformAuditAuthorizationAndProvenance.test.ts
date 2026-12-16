import test from 'node:test';
import assert from 'node:assert/strict';
import express, { type Request, type Response } from 'express';
import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import {
  createAuthorizationMiddleware,
  resolveRequestClientIp,
  type AuthorizationMiddlewareDependencies,
  type PlatformAdminProfileResolution
} from './middleware';
import { AuthorizationRepository } from './authorizationRepository';
import { createAuthorizedPrincipal } from './authorizedPrincipal';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import {
  isPlatformOnlyPermission,
  PERMISSIONS,
  PLATFORM_ADMIN_ROLE,
  PLATFORM_PERMISSIONS,
  SCME_PLATFORM_PERMISSIONS
} from './permissions';
import { ServerTenantTokenService } from '../tenantTokenService';
import { randomBytes } from 'node:crypto';
import { createScmeRouter } from '../scme/scmeRoutes';
import { ScmeService } from '../scme/scmeService';
import { InMemoryScmeSecretManagerAdapter } from '../scme/secretManagerAdapter';
import { CloudKmsKeyManager, InMemoryKmsCryptoClient } from '../scme/kmsKeyManagement';
import { loadScmeRuntimeConfig } from '../scme/scmeConfig';
import { ScmeEncryptionProvider } from '../scme/encryptionProvider';
import { CANONICAL_BACKEND_SA, CANONICAL_GCP_PROJECT_ID } from '../security/identityAndWifGovernance';
import {
  resolveAuditClientIp,
  TamperEvidentAuditService,
  UNKNOWN_CLIENT_IP
} from '../../src/services/tamperEvidentAuditService';

const TEST_SECRET = 'platform-authz-provenance-test-secret-0123456789abcdef0123456789';
const TENANT_A_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_USER_ID = '22222222-2222-4222-8222-222222222222';
const TENANT_SESSION_ID = '33333333-3333-4333-8333-333333333333';
const TEST_KMS_RESOURCE = `projects/${CANONICAL_GCP_PROJECT_ID}/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key`;

function makeTestScmeService(): ScmeService {
  process.env.STORAGE_VAULT_KEYS = JSON.stringify({ v1: randomBytes(32).toString('base64') });
  process.env.STORAGE_VAULT_ACTIVE_KEY_ID = 'v1';
  const kmsClient = new InMemoryKmsCryptoClient();
  kmsClient.registerKey(TEST_KMS_RESOURCE, 1);
  const kmsManager = new CloudKmsKeyManager({
    kmsKeyResource: TEST_KMS_RESOURCE,
    expectedProjectId: CANONICAL_GCP_PROJECT_ID,
    client: kmsClient
  });
  const config = loadScmeRuntimeConfig({
    SCME_GCP_PROJECT_ID: CANONICAL_GCP_PROJECT_ID,
    SCME_GCP_REGION: 'europe-west1',
    SCME_KMS_KEY_RESOURCE: TEST_KMS_RESOURCE,
    SCME_SECRET_MANAGER_ENABLED: 'true',
    SCME_ENVIRONMENT: 'PRODUCTION'
  });
  return new ScmeService({
    secretManager: new InMemoryScmeSecretManagerAdapter(CANONICAL_GCP_PROJECT_ID),
    encryptionProvider: new ScmeEncryptionProvider(kmsManager),
    config
  });
}

interface TestHarness {
  baseUrl: string;
  scmeService: ScmeService;
  close: () => Promise<void>;
  tokens: {
    superAdminBearer: string;
    readOnlyAdminBearer: string;
    rotatorAdminBearer: string;
    revokerAdminBearer: string;
    approverAdminBearer: string;
    suspendedAdminBearer: string;
    flowOnlyAdminBearer: string;
    tenantUserBearer: string;
  };
  cookies: {
    superAdminCookie: string;
    dashboardOnlyCookie: string;
    flowOnlyCookie: string;
  };
}

async function startHarness(): Promise<TestHarness> {
  process.env.CONTROL_PLANE_SECRET = TEST_SECRET;
  const scmeService = makeTestScmeService();

  const profiles: Record<string, PlatformAdminProfileResolution> = {
    'super.admin@curriculumserver.com': {
      adminId: 'adm_super_1',
      email: 'super.admin@curriculumserver.com',
      roles: [PLATFORM_ADMIN_ROLE],
      permissions: Object.values(SCME_PLATFORM_PERMISSIONS),
      status: 'active',
      canAccessCurriculumServer: true,
      mfaVerified: true
    },
    'readonly.sec@curriculumserver.com': {
      adminId: 'adm_ro_1',
      email: 'readonly.sec@curriculumserver.com',
      roles: ['platform_security_viewer'],
      permissions: [
        PLATFORM_PERMISSIONS.scmeDashboardRead,
        PLATFORM_PERMISSIONS.scmeCredentialsRead
      ],
      status: 'active',
      canAccessCurriculumServer: true,
      mfaVerified: true
    },
    'rotator.sec@curriculumserver.com': {
      adminId: 'adm_rot_1',
      email: 'rotator.sec@curriculumserver.com',
      roles: ['platform_scme_rotator'],
      permissions: [
        PLATFORM_PERMISSIONS.scmeCredentialsRead,
        PLATFORM_PERMISSIONS.scmeCredentialsRotate
      ],
      status: 'active',
      canAccessCurriculumServer: true,
      mfaVerified: true
    },
    'revoker.sec@curriculumserver.com': {
      adminId: 'adm_rev_1',
      email: 'revoker.sec@curriculumserver.com',
      roles: ['platform_scme_revoker'],
      permissions: [
        PLATFORM_PERMISSIONS.scmeCredentialsRead,
        PLATFORM_PERMISSIONS.scmeCredentialsRevoke
      ],
      status: 'active',
      canAccessCurriculumServer: true,
      mfaVerified: true
    },
    'approver.sec@curriculumserver.com': {
      adminId: 'adm_app_1',
      email: 'approver.sec@curriculumserver.com',
      roles: ['platform_security_approver'],
      permissions: [
        PLATFORM_PERMISSIONS.scmeApprovalsManage,
        PLATFORM_PERMISSIONS.scmeCredentialsApprove,
        PLATFORM_PERMISSIONS.scmeAuditRead
      ],
      status: 'active',
      canAccessCurriculumServer: true,
      mfaVerified: true
    },
    'suspended.sec@curriculumserver.com': {
      adminId: 'adm_susp_1',
      email: 'suspended.sec@curriculumserver.com',
      roles: ['platform_scme_rotator'],
      permissions: [PLATFORM_PERMISSIONS.scmeCredentialsRotate],
      status: 'suspended',
      canAccessCurriculumServer: true,
      mfaVerified: true
    },
    'flow.only@curriculumserver.com': {
      adminId: 'adm_flow_1',
      email: 'flow.only@curriculumserver.com',
      roles: ['curriculum_flow_admin'],
      permissions: [PLATFORM_PERMISSIONS.flowAdminAccess, PLATFORM_PERMISSIONS.scmeCredentialsRead],
      status: 'active',
      canAccessCurriculumServer: false,
      mfaVerified: true
    }
  };

  const deps: AuthorizationMiddlewareDependencies = {
    verifyToken: token => ServerTenantTokenService.verifyTenantToken(token),
    signingConfigured: () => true,
    authorization: () => ({
      async authorize(tenant, userId, sessionId) {
        if (tenant.tenantId === TENANT_A_ID && userId === TENANT_USER_ID && sessionId === TENANT_SESSION_ID) {
          return {
            ok: true as const,
            principal: createAuthorizedPrincipal({
              tenant,
              userId,
              sessionId,
              grants: [
                {
                  roleCode: 'tenant_admin',
                  permissions: [PERMISSIONS.studentsRead, PERMISSIONS.staffRead],
                  scopes: []
                }
              ]
            })
          };
        }
        return { ok: false as const, reason: 'MEMBERSHIP_INACTIVE' as const };
      }
    }),
    platformAdministratorAllowed: email => Boolean(profiles[email.toLowerCase()]),
    resolvePlatformAdminProfile: async email => profiles[email.toLowerCase()] ?? null,
    resolvePlatformSessionCookie: async cookieHeader => {
      if (!cookieHeader) return null;
      if (cookieHeader.includes('cs_admin_session=valid_super_admin')) {
        return {
          sessionId: 'sess_super_1',
          adminId: 'adm_super_1',
          email: 'super.admin@curriculumserver.com',
          roles: [PLATFORM_ADMIN_ROLE],
          permissions: Object.values(SCME_PLATFORM_PERMISSIONS),
          surface: 'curriculum_server',
          canAccessCurriculumServer: true,
          mfaVerified: true
        };
      }
      if (cookieHeader.includes('cs_admin_session=valid_dashboard_only')) {
        return {
          sessionId: 'sess_dash_1',
          adminId: 'adm_dash_1',
          email: 'dashboard.viewer@curriculumserver.com',
          roles: ['platform_scme_observer'],
          permissions: [PLATFORM_PERMISSIONS.scmeDashboardRead],
          surface: 'curriculum_server',
          canAccessCurriculumServer: true,
          mfaVerified: true
        };
      }
      if (cookieHeader.includes('cs_admin_session=valid_flow_only')) {
        return {
          sessionId: 'sess_flow_1',
          adminId: 'adm_flow_1',
          email: 'flow.only@curriculumserver.com',
          roles: ['curriculum_flow_admin'],
          permissions: [PLATFORM_PERMISSIONS.flowAdminAccess, PLATFORM_PERMISSIONS.scmeDashboardRead],
          surface: 'curriculum_flow',
          canAccessCurriculumServer: false,
          canAccessCurriculumFlow: true,
          mfaVerified: true
        };
      }
      return null;
    },
    internalServiceKey: () => 'test-internal-service-shared-key',
    internalServiceAudience: () => scmeService.config.serviceAudience ?? undefined,
    authorizedInternalCallers: () => [CANONICAL_BACKEND_SA],
    verifyInternalServiceIdentity: async (token, expectedAudience) => {
      if (token === 'valid-oidc-backend-sa' && expectedAudience === scmeService.config.serviceAudience) {
        return {
          email: CANONICAL_BACKEND_SA,
          emailVerified: true,
          subject: 'sub-backend-sa',
          issuer: 'https://accounts.google.com',
          audience: expectedAudience
        };
      }
      return undefined;
    }
  };

  const authorizationMiddleware = createAuthorizationMiddleware(deps);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.correlationId = (req.headers['x-correlation-id'] as string) || 'corr_test_default';
    next();
  });

  app.use(
    '/api/v1/scme',
    createScmeRouter({
      scmeService,
      authorizationMiddleware,
      verifyServiceToken: async (token, expectedAudience) => {
        if (token === 'valid-oidc-backend-sa' && expectedAudience === scmeService.config.serviceAudience) {
          return {
            email: CANONICAL_BACKEND_SA,
            emailVerified: true,
            subject: 'sub-backend-sa',
            issuer: 'https://accounts.google.com',
            audience: expectedAudience
          };
        }
        return undefined;
      }
    })
  );

  // Test route to verify tenant-only requirePermission blocks platform-only SCME permissions
  app.get(
    '/api/v1/test/misconfigured-tenant-scme-route',
    authorizationMiddleware.requirePermission(PERMISSIONS.scmeCredentialsRead),
    (_req: Request, res: Response) => {
      res.json({ success: true });
    }
  );

  // Test route to verify normal tenant permission still works unaffected
  app.get(
    '/api/v1/test/normal-tenant-route',
    authorizationMiddleware.requirePermission(PERMISSIONS.studentsRead),
    (req: Request, res: Response) => {
      res.json({
        success: true,
        principal: req.authorizedPrincipal
      });
    }
  );

  const issuePlatformBearer = (email: string) =>
    ServerTenantTokenService.issuePlatformAdminToken(email, 3600, undefined, {
      allowNonAllowlistedVerifiedCentralIam: true
    });
  const tenantUserBearer = ServerTenantTokenService.issueTenantToken(
    {
      id: TENANT_A_ID,
      appId: 'app-school-a',
      schoolName: 'School A Academy',
      subscriptionTier: 'Apex Enterprise',
      status: 'active'
    },
    'tenant_admin',
    3600,
    'principal@school-a.edu.ng',
    TENANT_USER_ID,
    TENANT_SESSION_ID
  );

  const server: Server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    scmeService,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
    tokens: {
      superAdminBearer: issuePlatformBearer('super.admin@curriculumserver.com'),
      readOnlyAdminBearer: issuePlatformBearer('readonly.sec@curriculumserver.com'),
      rotatorAdminBearer: issuePlatformBearer('rotator.sec@curriculumserver.com'),
      revokerAdminBearer: issuePlatformBearer('revoker.sec@curriculumserver.com'),
      approverAdminBearer: issuePlatformBearer('approver.sec@curriculumserver.com'),
      suspendedAdminBearer: issuePlatformBearer('suspended.sec@curriculumserver.com'),
      flowOnlyAdminBearer: issuePlatformBearer('flow.only@curriculumserver.com'),
      tenantUserBearer
    },
    cookies: {
      superAdminCookie: 'cs_admin_session=valid_super_admin',
      dashboardOnlyCookie: 'cs_admin_session=valid_dashboard_only',
      flowOnlyCookie: 'cs_admin_session=valid_flow_only'
    }
  };
}

// =============================================================================
// 1. AUTHORIZED PLATFORM ADMINISTRATORS (COOKIE & BEARER, SUPER ADMIN & GRANULAR)
// =============================================================================

test('Authorized platform administrator (super_admin via cookie and Bearer) can access SCME operations', async () => {
  const h = await startHarness();
  try {
    // 1a. Cookie-authenticated super_admin accesses SCME dashboard
    const dashRes = await fetch(`${h.baseUrl}/api/v1/scme/dashboard`, {
      headers: {
        cookie: h.cookies.superAdminCookie,
        'x-correlation-id': 'corr_super_dash_1'
      }
    });
    assert.equal(dashRes.status, 200);
    const dashBody = (await dashRes.json()) as { success: boolean; data: { totalCredentials: number } };
    assert.equal(dashBody.success, true);
    assert.equal(typeof dashBody.data.totalCredentials, 'number');

    // 1b. Bearer-authenticated super_admin registers a credential
    const regRes = await fetch(`${h.baseUrl}/api/v1/scme/credentials`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.superAdminBearer}`,
        'content-type': 'application/json',
        'x-correlation-id': 'corr_super_reg_1'
      },
      body: JSON.stringify({
        credentialName: 'platform_payment_webhook_key',
        credentialType: 'webhook_signing_secret',
        ownerClassification: 'PLATFORM',
        ownerIdentifier: 'curriculum-server',
        ownerTeam: 'platform-security',
        consumingServices: ['payment_provisioning'],
        environment: 'STAGING',
        storageBackend: 'google_secret_manager',
        purpose: 'Webhook verification',
        autoGenerate: true
      })
    });
    assert.equal(regRes.status, 201);
    const regBody = (await regRes.json()) as { success: boolean; data: { credential: { credentialName: string } } };
    assert.equal(regBody.success, true);
    assert.equal(regBody.data.credential.credentialName, 'platform_payment_webhook_key');

    // 1c. Granular least-privilege platform admin via cookie can view dashboard, blocked from registering
    const granDash = await fetch(`${h.baseUrl}/api/v1/scme/dashboard`, {
      headers: { cookie: h.cookies.dashboardOnlyCookie }
    });
    assert.equal(granDash.status, 200);

    const granReg = await fetch(`${h.baseUrl}/api/v1/scme/credentials`, {
      method: 'POST',
      headers: {
        cookie: h.cookies.dashboardOnlyCookie,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ credentialName: 'should_fail' })
    });
    assert.equal(granReg.status, 403);
    const granRegBody = (await granReg.json()) as { code?: string };
    assert.equal(granRegBody.code, 'PLATFORM_PERMISSION_DENIED');
  } finally {
    await h.close();
  }
});

// =============================================================================
// 2. UNAUTHORIZED PLATFORM USER (MISSING PERMISSION, SUSPENDED, WRONG SURFACE)
// =============================================================================

test('Unauthorized platform users (missing SCME permission, suspended, or Flow-only surface) are rejected', async () => {
  const h = await startHarness();
  try {
    // 2a. Read-only platform admin can list credentials but CANNOT view audit events or manage integrations
    const listRes = await fetch(`${h.baseUrl}/api/v1/scme/credentials`, {
      headers: { authorization: `Bearer ${h.tokens.readOnlyAdminBearer}` }
    });
    assert.equal(listRes.status, 200);

    const auditRes = await fetch(`${h.baseUrl}/api/v1/scme/audit-events`, {
      headers: {
        authorization: `Bearer ${h.tokens.readOnlyAdminBearer}`,
        'x-correlation-id': 'corr_unauth_audit_1'
      }
    });
    assert.equal(auditRes.status, 403);
    const auditBody = (await auditRes.json()) as { code?: string };
    assert.equal(auditBody.code, 'PLATFORM_PERMISSION_DENIED');

    const intRes = await fetch(`${h.baseUrl}/api/v1/scme/integrations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.readOnlyAdminBearer}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ serviceName: 'rogue_svc' })
    });
    assert.equal(intRes.status, 403);

    // 2b. Suspended platform admin is blocked even with a valid signed Bearer token
    const suspRes = await fetch(`${h.baseUrl}/api/v1/scme/credentials/cred-1/rotate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.suspendedAdminBearer}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ reason: 'Attempt by suspended admin' })
    });
    assert.equal(suspRes.status, 403);
    const suspBody = (await suspRes.json()) as { code?: string };
    assert.equal(suspBody.code, 'PLATFORM_ACCESS_FORBIDDEN');

    // 2c. Flow-only platform admin (canAccessCurriculumServer=false) is blocked on Curriculum Server SCME
    const flowCookieRes = await fetch(`${h.baseUrl}/api/v1/scme/dashboard`, {
      headers: { cookie: h.cookies.flowOnlyCookie }
    });
    assert.equal(flowCookieRes.status, 403);
    const flowCookieBody = (await flowCookieRes.json()) as { code?: string };
    assert.equal(flowCookieBody.code, 'PLATFORM_ACCESS_FORBIDDEN');

    const flowBearerRes = await fetch(`${h.baseUrl}/api/v1/scme/credentials`, {
      headers: { authorization: `Bearer ${h.tokens.flowOnlyAdminBearer}` }
    });
    assert.equal(flowBearerRes.status, 403);
    const flowBearerBody = (await flowBearerRes.json()) as { code?: string };
    assert.equal(flowBearerBody.code, 'PLATFORM_ACCESS_FORBIDDEN');
  } finally {
    await h.close();
  }
});

// =============================================================================
// 3. TENANT USER ATTEMPTING PLATFORM OPERATIONS & TENANT BOUNDARY PRESERVATION
// =============================================================================

test('Tenant user attempting SCME platform operations is strictly blocked while tenant routes remain functional', async () => {
  const h = await startHarness();
  try {
    // 3a. Tenant user calling platform SCME route even with spoofed super_admin headers is blocked
    const scmeRes = await fetch(`${h.baseUrl}/api/v1/scme/credentials`, {
      headers: {
        authorization: `Bearer ${h.tokens.tenantUserBearer}`,
        'x-user-role': 'super_admin',
        'x-role': 'SUPER_ADMIN',
        'x-actor-id': 'super.admin@curriculumserver.com',
        'x-permissions': 'scme.credentials.read,*',
        'x-correlation-id': 'corr_tenant_spoof_1'
      }
    });
    assert.equal(scmeRes.status, 403);
    const scmeBody = (await scmeRes.json()) as { code?: string };
    assert.equal(scmeBody.code, 'PLATFORM_ADMIN_REQUIRED');

    // 3b. Tenant-only requirePermission() refuses to authorize platform-only SCME permissions
    const misconfigRes = await fetch(`${h.baseUrl}/api/v1/test/misconfigured-tenant-scme-route`, {
      headers: {
        authorization: `Bearer ${h.tokens.tenantUserBearer}`,
        'x-correlation-id': 'corr_tenant_perm_misuse_1'
      }
    });
    assert.equal(misconfigRes.status, 403);
    const misconfigBody = (await misconfigRes.json()) as { code?: string };
    assert.equal(misconfigBody.code, 'PLATFORM_PERMISSION_REQUIRES_PLATFORM_AUTH');

    // 3c. Normal tenant route using requirePermission(PERMISSIONS.studentsRead) continues working
    const normalRes = await fetch(`${h.baseUrl}/api/v1/test/normal-tenant-route`, {
      headers: { authorization: `Bearer ${h.tokens.tenantUserBearer}` }
    });
    assert.equal(normalRes.status, 200);
    const normalBody = (await normalRes.json()) as { success: boolean; principal: { tenantId: string } };
    assert.equal(normalBody.success, true);
    assert.equal(normalBody.principal.tenantId, TENANT_A_ID);

    // 3d. AuthorizationRepository strips platform-only permissions from tenant role grants
    assert.equal(isPlatformOnlyPermission(PLATFORM_PERMISSIONS.scmeCredentialsRotate), true);
    assert.equal(isPlatformOnlyPermission(PERMISSIONS.studentsRead), false);

    const fakeClient = {
      async query(sql: string) {
        if (sql.includes('production.user_sessions')) {
          return { rowCount: 1, rows: [{ '?column?': 1 }] };
        }
        if (sql.includes('production.memberships')) {
          return { rowCount: 1, rows: [{ user_subject: 'subj-tenant-a-1' }] };
        }
        if (sql.includes('production.membership_role_assignments')) {
          return {
            rowCount: 1,
            rows: [
              {
                assignment_id: '44444444-4444-4444-8444-444444444444',
                role_code: 'tenant_admin',
                permissions: [
                  PERMISSIONS.studentsRead,
                  PLATFORM_PERMISSIONS.scmeCredentialsRead,
                  PLATFORM_PERMISSIONS.scmeCredentialsRotate,
                  PLATFORM_PERMISSIONS.controlPlaneAll
                ],
                scopes: []
              }
            ]
          };
        }
        return { rowCount: 0, rows: [] };
      },
      release() {}
    };
    const fakePool = {
      async connect() {
        return fakeClient;
      },
      query: fakeClient.query
    } as unknown as ConstructorParameters<typeof AuthorizationRepository>[0];

    const verifiedTenant = createVerifiedTenantPrincipal(
      ServerTenantTokenService.verifyTenantToken(h.tokens.tenantUserBearer)
    );
    const repo = new AuthorizationRepository(fakePool);
    const authResult = await repo.authorize(verifiedTenant, TENANT_USER_ID, TENANT_SESSION_ID);
    assert.equal(authResult.ok, true);
    if (authResult.ok) {
      assert.equal(authResult.principal.hasPermission(PERMISSIONS.studentsRead), true);
      assert.equal(authResult.principal.hasPermission(PLATFORM_PERMISSIONS.scmeCredentialsRead), false);
      assert.equal(authResult.principal.hasPermission(PLATFORM_PERMISSIONS.scmeCredentialsRotate), false);
      assert.equal(authResult.principal.hasPermission(PLATFORM_PERMISSIONS.controlPlaneAll), false);
    }
  } finally {
    await h.close();
  }
});

// =============================================================================
// 4. INTERNAL SERVICE AUTHENTICATION STRICTLY SEPARATED FROM HUMAN ADMIN AUTH
// =============================================================================

test('Internal service authentication works on workload access route and can never impersonate human administrators', async () => {
  const h = await startHarness();
  try {
    // Register & activate a staging credential for unified_backend
    const regRes = await fetch(`${h.baseUrl}/api/v1/scme/credentials`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.superAdminBearer}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        credentialName: 'backend_runtime_api_token',
        credentialType: 'internal_signing_key',
        ownerClassification: 'PLATFORM',
        ownerIdentifier: 'unified-backend',
        ownerTeam: 'platform-engineering',
        consumingServices: ['unified-backend'],
        environment: 'STAGING',
        storageBackend: 'google_secret_manager',
        originMode: 'internally_generated',
        purpose: 'Backend service test',
        autoValidateAndActivate: true
      })
    });
    assert.equal(regRes.status, 201);
    const regBody = (await regRes.json()) as { data: { credential: { id: string } } };
    const credId = regBody.data.credential.id;

    // 4a. Valid Google OIDC internal service identity is authorized on /access/authorize
    const svcAuthzRes = await fetch(`${h.baseUrl}/api/v1/scme/access/authorize`, {
      method: 'POST',
      headers: {
        'x-serverless-authorization': 'Bearer valid-oidc-backend-sa',
        'content-type': 'application/json',
        'x-correlation-id': 'corr_svc_authz_1'
      },
      body: JSON.stringify({
        credentialId: credId,
        consumingService: 'unified-backend',
        workloadIdentity: CANONICAL_BACKEND_SA,
        environment: 'STAGING',
        purpose: 'runtime_secret_access'
      })
    });
    assert.equal(svcAuthzRes.status, 200);
    const svcAuthzBody = (await svcAuthzRes.json()) as { success: boolean; data: { credentialId: string } };
    assert.equal(svcAuthzBody.success, true);
    assert.equal(svcAuthzBody.data.credentialId, credId);

    // 4b. Client-supplied workloadIdentity mismatch/spoofing is strictly rejected
    const spoofWorkloadRes = await fetch(`${h.baseUrl}/api/v1/scme/access/authorize`, {
      method: 'POST',
      headers: {
        'x-serverless-authorization': 'Bearer valid-oidc-backend-sa',
        'content-type': 'application/json',
        'x-correlation-id': 'corr_svc_spoof_1'
      },
      body: JSON.stringify({
        credentialId: credId,
        consumingService: 'unified-backend',
        workloadIdentity: 'attacker-sa@other-project.iam.gserviceaccount.com',
        environment: 'STAGING',
        purpose: 'runtime_secret_access'
      })
    });
    assert.equal(spoofWorkloadRes.status, 403);
    const spoofWorkloadBody = (await spoofWorkloadRes.json()) as { errorCode?: string };
    assert.equal(spoofWorkloadBody.errorCode, 'SCME_WORKLOAD_UNAUTHORIZED');

    // 4c. Internal service credentials (x-serverless-authorization or x-internal-service-key) are REJECTED on human admin routes
    const svcAsAdmin1 = await fetch(`${h.baseUrl}/api/v1/scme/credentials`, {
      headers: {
        'x-serverless-authorization': 'Bearer valid-oidc-backend-sa',
        'x-correlation-id': 'corr_svc_as_admin_1'
      }
    });
    assert.equal(svcAsAdmin1.status, 403);
    const svcAsAdmin1Body = (await svcAsAdmin1.json()) as { code?: string };
    assert.equal(svcAsAdmin1Body.code, 'INTERNAL_SERVICE_NOT_HUMAN_ADMIN');

    const svcAsAdmin2 = await fetch(`${h.baseUrl}/api/v1/scme/dashboard`, {
      headers: {
        'x-internal-service-key': 'test-internal-service-shared-key',
        'x-correlation-id': 'corr_svc_as_admin_2'
      }
    });
    assert.equal(svcAsAdmin2.status, 403);
    const svcAsAdmin2Body = (await svcAsAdmin2.json()) as { code?: string };
    assert.equal(svcAsAdmin2Body.code, 'INTERNAL_SERVICE_NOT_HUMAN_ADMIN');

    // 4d. Service-layer defense-in-depth: internal_service actor cannot call human admin ScmeService methods
    assert.throws(
      () =>
        h.scmeService.listCredentials({
          actorId: CANONICAL_BACKEND_SA,
          actorRole: 'internal_service',
          principalType: 'internal_service',
          permissions: ['*', PLATFORM_PERMISSIONS.scmeCredentialsRead]
        }),
      (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e?.code === 'SCME_PERMISSION_DENIED'; }
    );

    // 4e. Human administrator cookie/Bearer token cannot be accepted as a Google OIDC workload token on /access/authorize
    const humanAsSvcRes = await fetch(`${h.baseUrl}/api/v1/scme/access/authorize`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.superAdminBearer}`,
        cookie: h.cookies.superAdminCookie,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        credentialId: credId,
        consumingService: 'unified-backend',
        environment: 'STAGING',
        purpose: 'human_trying_service_route'
      })
    });
    assert.equal(humanAsSvcRes.status, 401);
    const humanAsSvcBody = (await humanAsSvcRes.json()) as { errorCode?: string };
    assert.equal(humanAsSvcBody.errorCode, 'SCME_SERVICE_AUTH_FAILED');
  } finally {
    await h.close();
  }
});

// =============================================================================
// 5. CREDENTIAL ROTATION AND REVOCATION GRANULAR AUTHORIZATION
// =============================================================================

test('Credential rotation and revocation enforce separate granular SCME permissions', async () => {
  const h = await startHarness();
  try {
    // Register, validate, and activate a STAGING credential
    const regRes = await fetch(`${h.baseUrl}/api/v1/scme/credentials`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.superAdminBearer}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        credentialName: 'staging_rot_rev_secret',
        credentialType: 'webhook_signing_secret',
        ownerClassification: 'PLATFORM',
        ownerIdentifier: 'curriculum-server',
        ownerTeam: 'security',
        consumingServices: ['unified_backend'],
        environment: 'STAGING',
        storageBackend: 'google_secret_manager',
        purpose: 'Rotation and revocation split-permission test',
        autoGenerate: true
      })
    });
    const credId = ((await regRes.json()) as { data: { credential: { id: string } } }).data.credential.id;
    await fetch(`${h.baseUrl}/api/v1/scme/credentials/${credId}/validate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.tokens.superAdminBearer}` }
    });
    await fetch(`${h.baseUrl}/api/v1/scme/credentials/${credId}/activate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.tokens.superAdminBearer}` }
    });

    // 5a. Rotator CANNOT revoke
    const rotTryRevoke = await fetch(`${h.baseUrl}/api/v1/scme/credentials/${credId}/revoke`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.rotatorAdminBearer}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ reason: 'Unauthorized revoke attempt by rotator' })
    });
    assert.equal(rotTryRevoke.status, 403);
    assert.equal(((await rotTryRevoke.json()) as Record<string, unknown>).code, 'PLATFORM_PERMISSION_DENIED');

    // 5b. Revoker CANNOT rotate
    const revTryRotate = await fetch(`${h.baseUrl}/api/v1/scme/credentials/${credId}/rotate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.revokerAdminBearer}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ reason: 'Unauthorized rotate attempt by revoker' })
    });
    assert.equal(revTryRotate.status, 403);
    assert.equal(((await revTryRotate.json()) as Record<string, unknown>).code, 'PLATFORM_PERMISSION_DENIED');

    // 5c. Rotator CAN rotate
    const rotSuccess = await fetch(`${h.baseUrl}/api/v1/scme/credentials/${credId}/rotate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.rotatorAdminBearer}`,
        'content-type': 'application/json',
        'x-correlation-id': 'corr_granular_rotate_1'
      },
      body: JSON.stringify({
        strategy: 'overlap_dual_active',
        reason: 'Scheduled key rotation by rotator operator'
      })
    });
    assert.equal(rotSuccess.status, 200);
    assert.equal(((await rotSuccess.json()) as { data: { credential: { activeVersionNumber: number } } }).data.credential.activeVersionNumber, 2);

    // 5d. Revoker CAN revoke
    const revSuccess = await fetch(`${h.baseUrl}/api/v1/scme/credentials/${credId}/revoke`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.revokerAdminBearer}`,
        'content-type': 'application/json',
        'x-correlation-id': 'corr_granular_revoke_1'
      },
      body: JSON.stringify({
        reason: 'Decommissioning staging credential by revoker operator'
      })
    });
    assert.equal(revSuccess.status, 200);
    assert.equal(((await revSuccess.json()) as { data: { credential: { status: string } } }).data.credential.status, 'revoked');
  } finally {
    await h.close();
  }
});

// =============================================================================
// 6. APPROVAL ENFORCEMENT (DUAL CONTROL, TARGET/REQUESTER BINDING, SINGLE-USE)
// =============================================================================

test('Sensitive PRODUCTION credential operations enforce dual-control approval, requester/target binding, and single-use', async () => {
  const h = await startHarness();
  try {
    // Register, validate, and activate a PRODUCTION credential
    const regRes = await fetch(`${h.baseUrl}/api/v1/scme/credentials`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.superAdminBearer}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        credentialName: 'prod_cmag_signing_key',
        credentialType: 'webhook_signing_secret',
        ownerClassification: 'PLATFORM',
        ownerIdentifier: 'cmag',
        ownerTeam: 'platform-security',
        consumingServices: ['cmag'],
        environment: 'PRODUCTION',
        storageBackend: 'google_secret_manager',
        purpose: 'Production CMAG signing',
        autoGenerate: true
      })
    });
    const credId = ((await regRes.json()) as { data: { credential: { id: string } } }).data.credential.id;
    await fetch(`${h.baseUrl}/api/v1/scme/credentials/${credId}/validate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.tokens.superAdminBearer}` }
    });
    await fetch(`${h.baseUrl}/api/v1/scme/credentials/${credId}/activate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.tokens.superAdminBearer}` }
    });

    // 6a. Production rotation without approval fails
    const noApprovalRes = await fetch(`${h.baseUrl}/api/v1/scme/credentials/${credId}/rotate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.rotatorAdminBearer}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ reason: 'Prod rotation missing approval' })
    });
    assert.equal(noApprovalRes.status, 403);
    assert.equal(((await noApprovalRes.json()) as Record<string, unknown>).errorCode, 'SCME_PIAM_APPROVAL_REQUIRED');

    // 6b. Self-approval via /api/v1/scme/approvals is strictly blocked
    const selfApproveRes = await fetch(`${h.baseUrl}/api/v1/scme/approvals`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.approverAdminBearer}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        requesterId: 'approver.sec@curriculumserver.com',
        operationType: 'secret_rotation_privileged',
        targetCredentialId: credId,
        reason: 'Trying to approve my own request'
      })
    });
    assert.equal(selfApproveRes.status, 403);
    assert.equal(((await selfApproveRes.json()) as Record<string, unknown>).errorCode, 'SCME_SEPARATION_OF_DUTIES_VIOLATION');

    // 6c. Unauthorized platform admin (rotator without scme.approvals.manage) cannot issue approvals
    const unauthApproveRes = await fetch(`${h.baseUrl}/api/v1/scme/approvals`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.rotatorAdminBearer}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        requesterId: 'super.admin@curriculumserver.com',
        operationType: 'secret_rotation_privileged',
        targetCredentialId: credId,
        reason: 'Unauthorized approval issuance'
      })
    });
    assert.equal(unauthApproveRes.status, 403);
    assert.equal(((await unauthApproveRes.json()) as Record<string, unknown>).code, 'PLATFORM_PERMISSION_DENIED');

    // 6d. Authorized approver issues dual-control approval bound to rotator + credId
    const approveRes = await fetch(`${h.baseUrl}/api/v1/scme/approvals`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.approverAdminBearer}`,
        'content-type': 'application/json',
        'x-correlation-id': 'corr_issue_approval_1'
      },
      body: JSON.stringify({
        requesterId: 'rotator.sec@curriculumserver.com',
        operationType: 'secret_rotation_privileged',
        targetCredentialId: credId,
        reason: 'Approved production quarterly rotation',
        ttlMinutes: 15
      })
    });
    assert.equal(approveRes.status, 201);
    const issuedApproval = (
      (await approveRes.json()) as { data: { approverId: string; requesterId: string; [key: string]: unknown } }
    ).data;
    assert.equal(issuedApproval.approverId, 'approver.sec@curriculumserver.com');
    assert.equal(issuedApproval.requesterId, 'rotator.sec@curriculumserver.com');

    // 6e. Another admin (super_admin) CANNOT hijack rotator's approval
    const wrongRequesterRes = await fetch(`${h.baseUrl}/api/v1/scme/credentials/${credId}/rotate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.superAdminBearer}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        reason: 'Attempting to use approval issued for someone else',
        piamApproval: issuedApproval
      })
    });
    assert.equal(wrongRequesterRes.status, 403);
    assert.equal(((await wrongRequesterRes.json()) as Record<string, unknown>).errorCode, 'SCME_PIAM_APPROVAL_INVALID');

    // 6f. Bound requester (rotator) succeeds with the valid approval
    const prodRotateRes = await fetch(`${h.baseUrl}/api/v1/scme/credentials/${credId}/rotate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.rotatorAdminBearer}`,
        'content-type': 'application/json',
        'x-correlation-id': 'corr_prod_rotate_approved_1'
      },
      body: JSON.stringify({
        reason: 'Approved production rotation',
        piamApproval: issuedApproval
      })
    });
    assert.equal(prodRotateRes.status, 200);

    // 6g. Replaying the exact same approvalId fails (single-use enforcement)
    const replayRes = await fetch(`${h.baseUrl}/api/v1/scme/credentials/${credId}/rotate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.tokens.rotatorAdminBearer}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        reason: 'Replay attempt with consumed approval',
        piamApproval: issuedApproval
      })
    });
    assert.equal(replayRes.status, 403);
    assert.equal(((await replayRes.json()) as Record<string, unknown>).errorCode, 'SCME_PIAM_APPROVAL_INVALID');
  } finally {
    await h.close();
  }
});

// =============================================================================
// 7. AUDIT ACTOR PROVENANCE & NEVER DEFAULTING UNKNOWN IP TO 127.0.0.1
// =============================================================================

test('Audit provenance records verified actor/role/resource/operation/outcome/correlationId and never fabricates 127.0.0.1', async () => {
  // 7a. Unknown IP resolution must return 'unknown', NEVER '127.0.0.1'
  assert.equal(resolveAuditClientIp(undefined), UNKNOWN_CLIENT_IP);
  assert.equal(resolveAuditClientIp(null), UNKNOWN_CLIENT_IP);
  assert.equal(resolveAuditClientIp(''), UNKNOWN_CLIENT_IP);
  assert.equal(resolveAuditClientIp('   '), UNKNOWN_CLIENT_IP);
  assert.notEqual(resolveAuditClientIp(undefined), '127.0.0.1');
  assert.equal(resolveAuditClientIp('198.51.100.42'), '198.51.100.42');

  const fakeReqMissingIp = {
    ip: undefined,
    headers: {},
    socket: {}
  } as unknown as Request;
  assert.equal(resolveRequestClientIp(fakeReqMissingIp), UNKNOWN_CLIENT_IP);
  assert.notEqual(resolveRequestClientIp(fakeReqMissingIp), '127.0.0.1');

  const fakeReqDirectIp = {
    ip: '203.0.113.77',
    headers: {},
    socket: { remoteAddress: '10.0.0.1' }
  } as unknown as Request;
  assert.equal(resolveRequestClientIp(fakeReqDirectIp), '203.0.113.77');

  const fakeReqSocketOnlyIp = {
    ip: undefined,
    headers: {},
    socket: { remoteAddress: '198.51.100.88' }
  } as unknown as Request;
  assert.equal(resolveRequestClientIp(fakeReqSocketOnlyIp), '198.51.100.88');

  // 7b. TamperEvidentAuditService.logPlatformAction never defaults missing IP to 127.0.0.1
  const unknownIpEvent = TamperEvidentAuditService.logPlatformAction({
    actor: 'super.admin@curriculumserver.com',
    actorId: 'adm_super_1',
    actorRole: PLATFORM_ADMIN_ROLE,
    action: 'scme_provenance_unit_check',
    target: 'cred:test-123',
    resourceType: 'scme_credential',
    resourceId: 'cred:test-123',
    result: 'SUCCESS',
    outcome: 'SUCCESS',
    correlationId: 'corr_ip_check_1',
    details: 'Verifying missing IP is recorded as unknown.'
  });
  assert.equal(unknownIpEvent.ipAddress, UNKNOWN_CLIENT_IP);
  assert.notEqual(unknownIpEvent.ipAddress, '127.0.0.1');
  assert.equal(unknownIpEvent.actor, 'super.admin@curriculumserver.com');
  assert.equal(unknownIpEvent.actorRole, PLATFORM_ADMIN_ROLE);
  assert.equal(unknownIpEvent.resourceType, 'scme_credential');
  assert.equal(unknownIpEvent.resourceId, 'cred:test-123');
  assert.equal(unknownIpEvent.outcome, 'SUCCESS');
  assert.equal(unknownIpEvent.correlationId, 'corr_ip_check_1');

  // 7c. End-to-end audit provenance on spoofed tenant request vs verified platform admin request
  const h = await startHarness();
  try {
    const spoofCorr = 'corr_audit_provenance_spoof_99';
    const spoofRes = await fetch(`${h.baseUrl}/api/v1/scme/audit-events`, {
      headers: {
        authorization: `Bearer ${h.tokens.tenantUserBearer}`,
        'x-actor-id': 'forged.superadmin@curriculumserver.com',
        'x-user-role': 'super_admin',
        'x-role': 'SUPER_ADMIN',
        'x-correlation-id': spoofCorr
      }
    });
    assert.equal(spoofRes.status, 403);

    const allEvents = TamperEvidentAuditService.getAuditRecords();
    const blockedEvent = allEvents.find(e => e.correlationId === spoofCorr);
    assert.ok(blockedEvent, 'Expected blocked tenant attempt to be recorded in tamper-evident audit log');
    // Actor identity and role come from verified tenant token, NOT spoofed headers
    assert.equal(blockedEvent.actor, 'principal@school-a.edu.ng');
    assert.notEqual(blockedEvent.actor, 'forged.superadmin@curriculumserver.com');
    assert.equal(blockedEvent.actorRole, 'tenant_admin');
    assert.notEqual(blockedEvent.actorRole, 'super_admin');
    assert.equal(blockedEvent.outcome, 'BLOCKED');
    assert.equal(blockedEvent.resourceType, 'scme_audit');
    const blockedMeta = blockedEvent.redactedMetadata as Record<string, unknown> | undefined;
    assert.equal(blockedMeta?.principalType, 'tenant_user');
    assert.ok(
      Array.isArray(blockedMeta?.spoofedActorHeadersIgnored),
      'Expected spoofed client headers to be flagged in audit redactedMetadata'
    );
    assert.ok(
      (blockedMeta?.spoofedActorHeadersIgnored as string[]).includes('x-user-role')
    );

    // Verified approver reading audit events sees accurate actor provenance
    const readAuditCorr = 'corr_verified_approver_audit_100';
    const auditRes = await fetch(`${h.baseUrl}/api/v1/scme/audit-events`, {
      headers: {
        authorization: `Bearer ${h.tokens.approverAdminBearer}`,
        'x-actor-id': 'spoofed.id@evil.example',
        'x-user-role': 'spoofed_role',
        'x-correlation-id': readAuditCorr
      }
    });
    assert.equal(auditRes.status, 200);
  } finally {
    await h.close();
  }
});
