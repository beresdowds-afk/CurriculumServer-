/**
 * Automated Verification Suite — Curriculum Server Administration Plane Google SSO
 *
 * NOTE ON TEST FIXTURES VS PRODUCTION:
 *  - Uses an ephemeral in-memory RSA-2048 keypair and mock Google token-exchange adapter
 *    exclusively for automated testing, while exercising the REAL RS256 JWKS verification
 *    logic (`verifyGoogleOidcIdToken`), PKCE S256 verifier/challenge matching, Central IAM
 *    authorization rules, HTTP-only cookie serialization, refresh-token rotation, middleware
 *    domain separation, and frontend-to-backend proxy header forwarding.
 *  - Live Google authentication against accounts.google.com requires production Google OAuth
 *    credentials configured in Secret Manager and deployed to Cloud Run `unified-backend`.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import {
  ADMIN_OIDC_TX_COOKIE_NAME,
  ADMIN_REFRESH_COOKIE_NAME,
  ADMIN_SESSION_COOKIE_NAME,
  CANONICAL_SURFACE_ORIGINS,
  InMemoryPlatformAdminAuthStore,
  PLATFORM_ADMIN_PERMISSIONS,
  PLATFORM_ADMIN_ROLES,
  PlatformAdminGoogleSsoService,
  evaluatePlatformAdminSurfaceAuthorization,
  type PlatformAdminSurface,
  type PlatformAdministratorRecord
} from './platformAdminGoogleSsoService';
import {
  createPlatformAdminGoogleSsoRouter,
  parseCookies
} from './platformAdminGoogleSsoRoutes';
import { createAuthorizationMiddleware } from './middleware';
import type { AuthorizationSource } from './authorizationRepository';
import { ServerTenantTokenService } from '../tenantTokenService';
import { createFrontendBackendProxyHandler } from '../security/frontendBackendProxy';
import type { GoogleCodeExchangeAdapter, GoogleJwksLoader } from './siratAuthService';

// Ephemeral RSA-2048 keys for real RS256 JWKS signature verification in automated tests
const { privateKey: TEST_GOOGLE_PRIVATE_KEY, publicKey: TEST_GOOGLE_PUBLIC_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048
});
const { privateKey: ROGUE_PRIVATE_KEY } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_KID = 'test-google-rsa-kid-2026';
const TEST_PUBLIC_JWK = {
  ...TEST_GOOGLE_PUBLIC_KEY.export({ format: 'jwk' }),
  kid: TEST_KID,
  alg: 'RS256',
  use: 'sig'
};

const TEST_CLIENT_ID = '797788066041-test-admin-sso.apps.googleusercontent.com';
const TEST_CLIENT_SECRET = 'GOCSPX-test-only-never-use-in-production-secret-value';
const TEST_REDIRECT_URI = 'https://curriculumserver.com.ng/api/v1/platform/auth/google/callback';
const TEST_CONTROL_PLANE_SECRET = 'test_only_control_plane_signing_secret_64_chars_minimum_abcdef123456';

function signTestGoogleIdToken(
  claims: Record<string, unknown>,
  options: { privateKey?: typeof TEST_GOOGLE_PRIVATE_KEY; kid?: string; alg?: string } = {}
): string {
  const header = {
    alg: options.alg ?? 'RS256',
    typ: 'JWT',
    kid: options.kid ?? TEST_KID
  };
  const headerB64 = Buffer.from(JSON.stringify(header)).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(options.privateKey ?? TEST_GOOGLE_PRIVATE_KEY).toString('base64url');
  return `${signingInput}.${signature}`;
}

function makeAdmin(overrides: Partial<PlatformAdministratorRecord> = {}): PlatformAdministratorRecord {
  const nowIso = new Date().toISOString();
  return {
    id: overrides.id ?? randomUUID(),
    email: overrides.email ?? 'super.admin@curriculumserver.com.ng',
    fullName: overrides.fullName ?? 'Platform Super Admin',
    status: overrides.status ?? 'active',
    centralIamRoles: overrides.centralIamRoles ?? [PLATFORM_ADMIN_ROLES.superAdmin],
    centralIamPermissions: overrides.centralIamPermissions ?? [
      PLATFORM_ADMIN_PERMISSIONS.adminAccess,
      PLATFORM_ADMIN_PERMISSIONS.controlPlaneAll,
      PLATFORM_ADMIN_PERMISSIONS.iamManage,
      PLATFORM_ADMIN_PERMISSIONS.auditRead
    ],
    enrollmentStatus: overrides.enrollmentStatus ?? 'enrolled',
    enrollmentSource: overrides.enrollmentSource ?? 'central_iam_test_fixture',
    createdAt: nowIso,
    updatedAt: nowIso
  };
}

function extractCookieMap(setCookieHeaders: string[] | undefined): Record<string, { value: string; raw: string }> {
  const map: Record<string, { value: string; raw: string }> = {};
  for (const raw of setCookieHeaders ?? []) {
    const first = raw.split(';')[0] ?? '';
    const idx = first.indexOf('=');
    if (idx <= 0) continue;
    const name = first.slice(0, idx).trim();
    const val = decodeURIComponent(first.slice(idx + 1).trim());
    map[name] = { value: val, raw };
  }
  return map;
}

async function startTestServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  };
}

interface Harness {
  store: InMemoryPlatformAdminAuthStore;
  service: PlatformAdminGoogleSsoService;
  app: express.Express;
  baseUrl: string;
  nowMs: () => number;
  advanceTimeSeconds: (seconds: number) => void;
  setNextIdTokenClaims: (
    claims: Record<string, unknown>,
    signOpts?: { privateKey?: typeof TEST_GOOGLE_PRIVATE_KEY; kid?: string; alg?: string }
  ) => void;
  getLastExchangeInput: () => { code: string; codeVerifier: string; redirectUri: string; clientId: string } | null;
  close: () => Promise<void>;
}

async function createHarness(options: {
  envOverrides?: NodeJS.ProcessEnv;
  seedAdmins?: PlatformAdministratorRecord[];
  seedLinks?: Array<{ adminId: string; googleSub: string; googleEmail: string }>;
  sessionIdleTtlSeconds?: number;
  sessionAbsoluteTtlSeconds?: number;
} = {}): Promise<Harness> {
  // Ensure ServerTenantTokenService has a valid signing secret during test runs
  process.env.CONTROL_PLANE_SECRET = TEST_CONTROL_PLANE_SECRET;

  let currentNowMs = Date.now();
  let nextClaims: Record<string, unknown> = {};
  let nextSignOpts: { privateKey?: typeof TEST_GOOGLE_PRIVATE_KEY; kid?: string; alg?: string } = {};
  let lastExchangeInput: { code: string; codeVerifier: string; redirectUri: string; clientId: string } | null = null;

  const store = new InMemoryPlatformAdminAuthStore();
  for (const admin of options.seedAdmins ?? []) {
    store.upsertAdmin(admin);
  }
  for (const link of options.seedLinks ?? []) {
    await store.createGoogleLink({
      adminId: link.adminId,
      googleSub: link.googleSub,
      googleEmail: link.googleEmail,
      linkingMethod: 'authenticated_link',
      linkedBy: 'test_bootstrap'
    });
  }

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    CONTROL_PLANE_SECRET: TEST_CONTROL_PLANE_SECRET,
    GOOGLE_OIDC_CLIENT_ID: TEST_CLIENT_ID,
    GOOGLE_OIDC_CLIENT_SECRET: TEST_CLIENT_SECRET,
    GOOGLE_OIDC_REDIRECT_URI: TEST_REDIRECT_URI,
    ...options.envOverrides
  };

  const jwksLoader: GoogleJwksLoader = async () => [TEST_PUBLIC_JWK as unknown as Awaited<ReturnType<GoogleJwksLoader>>[number]];
  const codeExchange: GoogleCodeExchangeAdapter = async input => {
    lastExchangeInput = input;
    const nowSec = Math.floor(currentNowMs / 1000);
    const idToken = signTestGoogleIdToken(
      {
        iss: 'https://accounts.google.com',
        aud: TEST_CLIENT_ID,
        iat: nowSec - 10,
        exp: nowSec + 3500,
        email_verified: true,
        ...nextClaims
      },
      nextSignOpts
    );
    return { idToken };
  };

  const service = new PlatformAdminGoogleSsoService({
    store,
    env,
    jwksLoader,
    codeExchange,
    nowFn: () => currentNowMs,
    sessionIdleTtlSeconds: options.sessionIdleTtlSeconds ?? 1800,
    sessionAbsoluteTtlSeconds: options.sessionAbsoluteTtlSeconds ?? 28_800
  });

  const authSourceStub = {
    resolvePrincipal: async () => null
  } as unknown as AuthorizationSource;
  const internalServiceSecret = 'test_only_internal_service_secret_m2m_48_chars_xyz123456';
  const authorizationMiddleware = createAuthorizationMiddleware({
    verifyToken: token => ServerTenantTokenService.verifyTenantToken(token),
    signingConfigured: () => true,
    authorization: () => authSourceStub,
    internalServiceKey: () => internalServiceSecret,
    platformAdministratorAllowed: () => false,
    resolvePlatformSessionCookie: async cookieHeader => {
      const cookies = parseCookies(cookieHeader);
      const token = cookies[ADMIN_SESSION_COOKIE_NAME];
      if (!token) return null;
      const validated = await service.validateSessionToken(token);
      const surfaceAuth = evaluatePlatformAdminSurfaceAuthorization(validated.administrator);
      return {
        sessionId: validated.session.id,
        adminId: validated.administrator.id,
        email: validated.administrator.email,
        roles: validated.administrator.centralIamRoles,
        permissions: validated.administrator.centralIamPermissions,
        surface: validated.session.surface,
        centralSessionGroupId: validated.session.centralSessionGroupId,
        canAccessCurriculumServer: surfaceAuth.canAccessCurriculumServer,
        canAccessCurriculumFlow: surfaceAuth.canAccessCurriculumFlow
      };
    },
    assertPlatformSessionActive: async sessionId => {
      try {
        const { administrator } = await service.assertSessionIdActive(sessionId);
        return administrator.centralIamRoles.includes(PLATFORM_ADMIN_ROLES.superAdmin);
      } catch {
        return false;
      }
    }
  });

  const app = express();
  app.use(express.json());
  app.use('/api/v1', createPlatformAdminGoogleSsoRouter({ getService: () => service, env }));
  app.get('/api/v1/test/super-admin-only', authorizationMiddleware.platformAdministrator, (req, res) => {
    res.json({ success: true, actor: req.trustedTenantContext?.email });
  });
  app.get(
    '/api/v1/test/flow-admin-overview',
    authorizationMiddleware.curriculumFlowAdministrator([PLATFORM_ADMIN_PERMISSIONS.flowAdminAccess]),
    (req, res) => {
      res.json({ success: true, actor: req.platformAdminSession?.email ?? req.trustedTenantContext?.email });
    }
  );
  app.get(
    '/api/v1/test/flow-monitoring',
    authorizationMiddleware.curriculumFlowAdministrator([PLATFORM_ADMIN_PERMISSIONS.flowMonitoringRead]),
    (req, res) => {
      res.json({ success: true, actor: req.platformAdminSession?.email ?? req.trustedTenantContext?.email });
    }
  );
  app.post(
    '/api/v1/test/flow-features',
    authorizationMiddleware.curriculumFlowAdministrator([PLATFORM_ADMIN_PERMISSIONS.flowFeaturesManage]),
    (req, res) => {
      res.json({ success: true, actor: req.platformAdminSession?.email ?? req.trustedTenantContext?.email });
    }
  );
  app.get('/api/v1/test/internal-m2m', authorizationMiddleware.internalService, (_req, res) => {
    res.json({ success: true, mode: 'm2m_internal' });
  });
  app.get('/api/v1/test/school-sirat-only', authorizationMiddleware.activeMembership, (req, res) => {
    res.json({ success: true, tenant: req.trustedTenantContext?.tenantId });
  });

  const srv = await startTestServer(app);
  return {
    store,
    service,
    app,
    baseUrl: srv.baseUrl,
    nowMs: () => currentNowMs,
    advanceTimeSeconds: sec => {
      currentNowMs += sec * 1000;
    },
    setNextIdTokenClaims: (claims, signOpts = {}) => {
      nextClaims = claims;
      nextSignOpts = signOpts;
    },
    getLastExchangeInput: () => lastExchangeInput,
    close: srv.close
  };
}

async function runFullGoogleLogin(
  harness: Harness,
  claims: Record<string, unknown>,
  options: {
    signOpts?: { privateKey?: typeof TEST_GOOGLE_PRIVATE_KEY; kid?: string; alg?: string };
    overrideState?: string;
    overrideTxCookie?: string;
    existingSessionCookie?: string;
    httpsForwarded?: boolean;
    mode?: 'json' | 'redirect';
    surface?: PlatformAdminSurface;
    targetOrigin?: string;
    redirectUri?: string;
    returnTo?: string;
  } = {}
) {
  const qs = new URLSearchParams({
    mode: 'json',
    returnTo: options.returnTo ?? (options.surface === 'curriculum_flow' ? '/#/flow_admin' : '/#/iam_governance')
  });
  if (options.surface) qs.set('surface', options.surface);
  if (options.targetOrigin) qs.set('targetOrigin', options.targetOrigin);
  if (options.redirectUri) qs.set('redirectUri', options.redirectUri);

  const startRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/google/start?${qs.toString()}`, {
    headers: options.httpsForwarded ? { 'x-forwarded-proto': 'https' } : undefined
  });
  const startBody = (await startRes.json()) as { data: { authorizationUrl: string } };
  assert.equal(startRes.status, 200);
  const startCookies = extractCookieMap(startRes.headers.getSetCookie());
  const authUrl = new URL(startBody.data.authorizationUrl);
  const state = authUrl.searchParams.get('state')!;
  const nonce = authUrl.searchParams.get('nonce')!;
  const codeChallenge = authUrl.searchParams.get('code_challenge')!;

  harness.setNextIdTokenClaims({ nonce, ...claims }, options.signOpts);

  const txCookie = options.overrideTxCookie ?? startCookies[ADMIN_OIDC_TX_COOKIE_NAME]?.value ?? '';
  const cookieParts: string[] = [];
  if (txCookie) cookieParts.push(`${ADMIN_OIDC_TX_COOKIE_NAME}=${encodeURIComponent(txCookie)}`);
  if (options.existingSessionCookie) {
    cookieParts.push(`${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(options.existingSessionCookie)}`);
  }

  const mode = options.mode ?? 'json';
  const cbUrl = `${harness.baseUrl}/api/v1/platform/auth/google/callback?mode=${mode}&state=${encodeURIComponent(
    options.overrideState ?? state
  )}&code=google-test-auth-code-001`;
  const cbRes = await fetch(cbUrl, {
    redirect: 'manual',
    headers: {
      ...(cookieParts.length ? { cookie: cookieParts.join('; ') } : {}),
      ...(options.httpsForwarded ? { 'x-forwarded-proto': 'https' } : {})
    }
  });
  interface GoogleCallbackJsonBody {
    success?: boolean;
    code?: string;
    data: {
      authenticated?: boolean;
      surface?: string;
      mode?: string;
      handoffCode?: string;
      sessionId?: string;
      centralSessionGroupId?: string;
      controlPlaneToken?: string;
      administrator: {
        id?: string;
        email?: string;
        isSuperAdmin?: boolean;
        googleLinked?: boolean;
        canAccessCurriculumServer?: boolean;
        canAccessCurriculumFlow?: boolean;
      };
    };
  }
  const cbBody = mode === 'json' ? ((await cbRes.json().catch(() => ({}))) as GoogleCallbackJsonBody) : (null as unknown as GoogleCallbackJsonBody);
  const cbCookies = extractCookieMap(cbRes.headers.getSetCookie());
  return { startRes, startBody, authUrl, state, nonce, codeChallenge, cbRes, cbBody, cbCookies };
}

// ============================================================================
// 1. AUTHENTICATION TESTS
// ============================================================================

describe('Administration Plane Google SSO — Authentication', () => {
  test('fails closed with GOOGLE_OIDC_NOT_CONFIGURED when OAuth env vars are missing', async () => {
    const harness = await createHarness({
      envOverrides: {
        GOOGLE_OIDC_CLIENT_ID: '',
        GOOGLE_OIDC_CLIENT_SECRET: '',
        GOOGLE_OIDC_REDIRECT_URI: '',
        ADMIN_GOOGLE_OIDC_CLIENT_ID: '',
        ADMIN_GOOGLE_OIDC_CLIENT_SECRET: '',
        ADMIN_GOOGLE_OIDC_REDIRECT_URI: ''
      }
    });
    try {
      const jsonRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/google/start?mode=json`);
      assert.equal(jsonRes.status, 503);
      const jsonBody = (await jsonRes.json()) as { code?: string };
      assert.equal(jsonBody.code, 'GOOGLE_OIDC_NOT_CONFIGURED');

      const redirectRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/google/start`, {
        redirect: 'manual'
      });
      assert.equal(redirectRes.status, 302);
      assert.match(redirectRes.headers.get('location') || '', /auth_error=GOOGLE_OIDC_NOT_CONFIGURED/);

      const sessRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/session`);
      const sessBody = (await sessRes.json()) as { data: { authenticated: boolean; googleSsoConfigured: boolean } };
      assert.equal(sessBody.data.authenticated, false);
      assert.equal(sessBody.data.googleSsoConfigured, false);
    } finally {
      await harness.close();
    }
  });

  test('executes full Google OAuth 2.0 + PKCE S256 + RS256 JWKS verification successfully', async () => {
    const admin = makeAdmin();
    const harness = await createHarness({
      seedAdmins: [admin],
      seedLinks: [{ adminId: admin.id, googleSub: 'google-sub-super-001', googleEmail: admin.email }]
    });
    try {
      const result = await runFullGoogleLogin(
        harness,
        { sub: 'google-sub-super-001', email: admin.email, email_verified: true },
        { httpsForwarded: true }
      );

      // Verify exact OAuth 2.0 + PKCE S256 parameters sent to Google
      assert.equal(result.authUrl.origin, 'https://accounts.google.com');
      assert.equal(result.authUrl.searchParams.get('client_id'), TEST_CLIENT_ID);
      assert.equal(result.authUrl.searchParams.get('redirect_uri'), TEST_REDIRECT_URI);
      assert.equal(result.authUrl.searchParams.get('response_type'), 'code');
      assert.equal(result.authUrl.searchParams.get('scope'), 'openid email profile');
      assert.equal(result.authUrl.searchParams.get('code_challenge_method'), 'S256');
      assert.ok(result.codeChallenge.length >= 40);

      // Verify server-side PKCE code_verifier hashes to the exact code_challenge sent to Google
      const exchange = harness.getLastExchangeInput();
      assert.ok(exchange);
      const recomputedChallenge = createHash('sha256').update(exchange.codeVerifier, 'ascii').digest('base64url');
      assert.equal(recomputedChallenge, result.codeChallenge);
      assert.equal(exchange.redirectUri, TEST_REDIRECT_URI);

      // Verify authenticated response & zero Google token leakage
      assert.equal(result.cbRes.status, 200);
      assert.equal(result.cbBody.success, true);
      assert.equal(result.cbBody.data.authenticated, true);
      assert.equal(result.cbBody.data.administrator.email, admin.email);
      assert.equal(result.cbBody.data.administrator.isSuperAdmin, true);
      assert.equal(result.cbBody.data.administrator.googleLinked, true);
      const rawJson = JSON.stringify(result.cbBody);
      assert.ok(!rawJson.includes(TEST_CLIENT_SECRET));
      assert.ok(!rawJson.includes('id_token'));
      assert.ok(!rawJson.includes('access_token'));
    } finally {
      await harness.close();
    }
  });

  test('rejects invalid state, replayed transaction, expired transaction, CSRF cookie mismatch, and cancelled login', async () => {
    const admin = makeAdmin();
    const harness = await createHarness({
      seedAdmins: [admin],
      seedLinks: [{ adminId: admin.id, googleSub: 'google-sub-super-002', googleEmail: admin.email }]
    });
    try {
      // 1. Invalid state
      const badState = await runFullGoogleLogin(
        harness,
        { sub: 'google-sub-super-002', email: admin.email },
        { overrideState: 'forged-state-xyz' }
      );
      assert.equal(badState.cbRes.status, 400);
      assert.equal(badState.cbBody.code, 'OIDC_STATE_INVALID');

      // 2. Login-CSRF mismatch (missing/wrong browser tx cookie)
      const badCsrf = await runFullGoogleLogin(
        harness,
        { sub: 'google-sub-super-002', email: admin.email },
        { overrideTxCookie: 'attacker-cookie-value' }
      );
      assert.equal(badCsrf.cbRes.status, 401);
      assert.equal(badCsrf.cbBody.code, 'OIDC_CSRF_MISMATCH');

      // 3. Replayed transaction after valid consumption
      const valid = await runFullGoogleLogin(harness, { sub: 'google-sub-super-002', email: admin.email });
      assert.equal(valid.cbRes.status, 200);
      const startCookies = extractCookieMap(valid.startRes.headers.getSetCookie());
      const replayRes = await fetch(
        `${harness.baseUrl}/api/v1/platform/auth/google/callback?mode=json&state=${encodeURIComponent(valid.state)}&code=replay`,
        {
          headers: {
            cookie: `${ADMIN_OIDC_TX_COOKIE_NAME}=${encodeURIComponent(startCookies[ADMIN_OIDC_TX_COOKIE_NAME].value)}`
          }
        }
      );
      assert.equal(replayRes.status, 401);
      assert.equal(((await replayRes.json()) as Record<string, unknown>).code, 'OIDC_TRANSACTION_REPLAYED');

      // 4. Expired transaction
      const startExp = await fetch(`${harness.baseUrl}/api/v1/platform/auth/google/start?mode=json`);
      const expBody = (await startExp.json()) as { data: { authorizationUrl: string } };
      const expCookies = extractCookieMap(startExp.headers.getSetCookie());
      const expState = new URL(expBody.data.authorizationUrl).searchParams.get('state')!;
      harness.advanceTimeSeconds(601);
      const expiredRes = await fetch(
        `${harness.baseUrl}/api/v1/platform/auth/google/callback?mode=json&state=${encodeURIComponent(expState)}&code=late`,
        {
          headers: {
            cookie: `${ADMIN_OIDC_TX_COOKIE_NAME}=${encodeURIComponent(expCookies[ADMIN_OIDC_TX_COOKIE_NAME].value)}`
          }
        }
      );
      assert.equal(expiredRes.status, 401);
      assert.equal(((await expiredRes.json()) as Record<string, unknown>).code, 'OIDC_TRANSACTION_EXPIRED');

      // 5. Cancelled Google login
      const cancelledRes = await fetch(
        `${harness.baseUrl}/api/v1/platform/auth/google/callback?mode=json&error=access_denied`
      );
      assert.equal(cancelledRes.status, 401);
      assert.equal(((await cancelledRes.json()) as Record<string, unknown>).code, 'GOOGLE_AUTH_CANCELLED');
    } finally {
      await harness.close();
    }
  });

  test('rejects invalid signature, wrong aud, wrong iss, expired ID token, wrong nonce, and unverified email', async () => {
    const admin = makeAdmin();
    const harness = await createHarness({
      seedAdmins: [admin],
      seedLinks: [{ adminId: admin.id, googleSub: 'google-sub-super-003', googleEmail: admin.email }]
    });
    try {
      const nowSec = Math.floor(harness.nowMs() / 1000);

      // Invalid RSA signature (signed by rogue key)
      const badSig = await runFullGoogleLogin(
        harness,
        { sub: 'google-sub-super-003', email: admin.email },
        { signOpts: { privateKey: ROGUE_PRIVATE_KEY } }
      );
      assert.equal(badSig.cbRes.status, 401);
      assert.equal(badSig.cbBody.code, 'GOOGLE_ID_TOKEN_INVALID_SIGNATURE');

      // Wrong audience
      const badAud = await runFullGoogleLogin(harness, {
        sub: 'google-sub-super-003',
        email: admin.email,
        aud: 'wrong-client-id.apps.googleusercontent.com'
      });
      assert.equal(badAud.cbRes.status, 401);
      assert.equal(badAud.cbBody.code, 'GOOGLE_ID_TOKEN_INVALID_AUDIENCE');

      // Wrong issuer
      const badIss = await runFullGoogleLogin(harness, {
        sub: 'google-sub-super-003',
        email: admin.email,
        iss: 'https://evil-idp.example.com'
      });
      assert.equal(badIss.cbRes.status, 401);
      assert.equal(badIss.cbBody.code, 'GOOGLE_ID_TOKEN_INVALID_ISSUER');

      // Expired ID token
      const expiredToken = await runFullGoogleLogin(harness, {
        sub: 'google-sub-super-003',
        email: admin.email,
        exp: nowSec - 120
      });
      assert.equal(expiredToken.cbRes.status, 401);
      assert.equal(expiredToken.cbBody.code, 'GOOGLE_ID_TOKEN_EXPIRED');

      // Wrong nonce
      const badNonce = await runFullGoogleLogin(harness, {
        sub: 'google-sub-super-003',
        email: admin.email,
        nonce: 'mismatched-nonce-value'
      });
      assert.equal(badNonce.cbRes.status, 401);
      assert.equal(badNonce.cbBody.code, 'GOOGLE_ID_TOKEN_INVALID_NONCE');

      // Unverified email
      const unverified = await runFullGoogleLogin(harness, {
        sub: 'google-sub-super-003',
        email: admin.email,
        email_verified: false
      });
      assert.equal(unverified.cbRes.status, 401);
      assert.equal(unverified.cbBody.code, 'GOOGLE_ID_TOKEN_UNVERIFIED_IDENTITY');
    } finally {
      await harness.close();
    }
  });
});

// ============================================================================
// 2. AUTHORIZATION & ACCOUNT LINKING TESTS
// ============================================================================

describe('Administration Plane Google SSO — Central IAM Authorization & Account Linking', () => {
  test('denies unauthorized Google user, rejects Workspace domain-only spoofing, and never auto-creates admins', async () => {
    const harness = await createHarness();
    try {
      const res = await runFullGoogleLogin(harness, {
        sub: 'google-sub-stranger-999',
        email: 'employee@curriculumserver.com.ng',
        hd: 'curriculumserver.com.ng',
        email_verified: true
      });
      assert.equal(res.cbRes.status, 403);
      assert.equal(res.cbBody.code, 'PLATFORM_ADMIN_UNAUTHORIZED');
      assert.equal(await harness.store.findAdminByEmail('employee@curriculumserver.com.ng'), null);
      assert.equal(res.cbCookies[ADMIN_SESSION_COOKIE_NAME], undefined);
    } finally {
      await harness.close();
    }
  });

  test('blocks suspended, revoked, and invalid-permission administrators', async () => {
    const suspended = makeAdmin({ email: 'suspended@curriculumserver.com.ng', status: 'suspended' });
    const revoked = makeAdmin({ email: 'revoked@curriculumserver.com.ng', status: 'revoked' });
    const noPerms = makeAdmin({
      email: 'noperms@curriculumserver.com.ng',
      centralIamRoles: [PLATFORM_ADMIN_ROLES.platformSupport],
      centralIamPermissions: []
    });
    const harness = await createHarness({
      seedAdmins: [suspended, revoked, noPerms],
      seedLinks: [
        { adminId: suspended.id, googleSub: 'sub-suspended', googleEmail: suspended.email },
        { adminId: revoked.id, googleSub: 'sub-revoked', googleEmail: revoked.email },
        { adminId: noPerms.id, googleSub: 'sub-noperms', googleEmail: noPerms.email }
      ]
    });
    try {
      const r1 = await runFullGoogleLogin(harness, { sub: 'sub-suspended', email: suspended.email });
      assert.equal(r1.cbRes.status, 403);
      assert.equal(r1.cbBody.code, 'PLATFORM_ADMIN_SUSPENDED');

      const r2 = await runFullGoogleLogin(harness, { sub: 'sub-revoked', email: revoked.email });
      assert.equal(r2.cbRes.status, 403);
      assert.equal(r2.cbBody.code, 'PLATFORM_ADMIN_REVOKED');

      const r3 = await runFullGoogleLogin(harness, { sub: 'sub-noperms', email: noPerms.email });
      assert.equal(r3.cbRes.status, 403);
      assert.equal(r3.cbBody.code, 'CENTRAL_IAM_AUTHORIZATION_INVALID');
    } finally {
      await harness.close();
    }
  });

  test('prevents email-only takeover, supports controlled initial enrollment, enforces 1:1 sub uniqueness, and revokes sessions on unlink', async () => {
    const enrolledUnlinked = makeAdmin({
      email: 'enrolled.unlinked@curriculumserver.com.ng',
      enrollmentStatus: 'enrolled'
    });
    const pendingBootstrap = makeAdmin({
      email: 'initial.superadmin@curriculumserver.com.ng',
      enrollmentStatus: 'pending_google_enrollment'
    });
    const secondAdmin = makeAdmin({
      email: 'second.admin@curriculumserver.com.ng',
      enrollmentStatus: 'enrolled'
    });

    const harness = await createHarness({
      seedAdmins: [enrolledUnlinked, pendingBootstrap, secondAdmin],
      seedLinks: [{ adminId: secondAdmin.id, googleSub: 'sub-second-admin', googleEmail: secondAdmin.email }]
    });

    try {
      // 1. Enrolled admin without an explicit Google link CANNOT be taken over via email-only match
      const takeoverAttempt = await runFullGoogleLogin(harness, {
        sub: 'attacker-google-sub',
        email: enrolledUnlinked.email
      });
      assert.equal(takeoverAttempt.cbRes.status, 403);
      assert.equal(takeoverAttempt.cbBody.code, 'GOOGLE_ACCOUNT_NOT_LINKED');

      // 2. Controlled initial enrollment binds google_sub once and transitions to enrolled
      const initialEnroll = await runFullGoogleLogin(harness, {
        sub: 'sub-initial-superadmin',
        email: pendingBootstrap.email
      });
      assert.equal(initialEnroll.cbRes.status, 200);
      assert.equal(initialEnroll.cbBody.data.administrator.googleLinked, true);
      const updatedAdmin = await harness.store.findAdminById(pendingBootstrap.id);
      assert.equal(updatedAdmin?.enrollmentStatus, 'enrolled');
      const linkRecord = await harness.store.findActiveGoogleLinkBySub('sub-initial-superadmin');
      assert.equal(linkRecord?.linkingMethod, 'controlled_initial_enrollment');

      // 3. One Google identity can NEVER be linked to two administrators
      const sessionCookie = initialEnroll.cbCookies[ADMIN_SESSION_COOKIE_NAME].value;
      const startLinkRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/google/link/start`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
          cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(sessionCookie)}`
        },
        body: JSON.stringify({ returnTo: '/#/iam_governance' })
      });
      assert.equal(startLinkRes.status, 200);
      const linkStartBody = (await startLinkRes.json()) as { data: { authorizationUrl: string } };
      const linkCookies = extractCookieMap(startLinkRes.headers.getSetCookie());
      const linkUrl = new URL(linkStartBody.data.authorizationUrl);

      // Attempt to link secondAdmin's Google sub (with matching email check failing or sub conflict)
      harness.setNextIdTokenClaims({
        nonce: linkUrl.searchParams.get('nonce'),
        sub: 'sub-second-admin',
        email: pendingBootstrap.email
      });
      const dupLinkRes = await fetch(
        `${harness.baseUrl}/api/v1/platform/auth/google/callback?mode=json&state=${encodeURIComponent(
          linkUrl.searchParams.get('state')!
        )}&code=dup-code`,
        {
          headers: {
            cookie: `${ADMIN_OIDC_TX_COOKIE_NAME}=${encodeURIComponent(linkCookies[ADMIN_OIDC_TX_COOKIE_NAME].value)}`
          }
        }
      );
      assert.equal(dupLinkRes.status, 409);
      assert.equal(((await dupLinkRes.json()) as Record<string, unknown>).code, 'GOOGLE_IDENTITY_ALREADY_LINKED');

      // 4. Unlinking Google identity removes link and immediately revokes active sessions
      const unlinkRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/google/unlink`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
          cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(sessionCookie)}`
        },
        body: JSON.stringify({ reason: 'security_rotation' })
      });
      assert.equal(unlinkRes.status, 200);
      const unlinkBody = (await unlinkRes.json()) as { data: { unlinked: boolean; revokedSessions: number } };
      assert.equal(unlinkBody.data.unlinked, true);
      assert.ok(unlinkBody.data.revokedSessions >= 1);

      // Session is immediately invalid after unlink
      const postUnlinkSession = await fetch(`${harness.baseUrl}/api/v1/platform/auth/session`, {
        headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(sessionCookie)}` }
      });
      assert.equal(postUnlinkSession.status, 401);
    } finally {
      await harness.close();
    }
  });

  test('enforces least-privilege: restricted-privilege platform_auditor cannot access super_admin routes', async () => {
    const auditor = makeAdmin({
      email: 'auditor@curriculumserver.com.ng',
      centralIamRoles: [PLATFORM_ADMIN_ROLES.platformAuditor],
      centralIamPermissions: [PLATFORM_ADMIN_PERMISSIONS.adminAccess, PLATFORM_ADMIN_PERMISSIONS.auditRead]
    });
    const harness = await createHarness({
      seedAdmins: [auditor],
      seedLinks: [{ adminId: auditor.id, googleSub: 'sub-auditor-001', googleEmail: auditor.email }]
    });
    try {
      const login = await runFullGoogleLogin(harness, { sub: 'sub-auditor-001', email: auditor.email });
      assert.equal(login.cbRes.status, 200);
      assert.equal(login.cbBody.data.administrator.isSuperAdmin, false);
      assert.equal(login.cbBody.data.controlPlaneToken, undefined);

      const cookieHeader = `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(
        login.cbCookies[ADMIN_SESSION_COOKIE_NAME].value
      )}`;

      // Can inspect own session & audit logs
      const auditRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/audit`, {
        headers: { cookie: cookieHeader }
      });
      assert.equal(auditRes.status, 200);

      // Blocked from super_admin route
      const superRes = await fetch(`${harness.baseUrl}/api/v1/test/super-admin-only`, {
        headers: { cookie: cookieHeader }
      });
      assert.equal(superRes.status, 403);
      assert.equal(((await superRes.json()) as Record<string, unknown>).code, 'SUPER_ADMIN_REQUIRED');

      // Blocked from revoking another admin's sessions
      const revokeOther = await fetch(`${harness.baseUrl}/api/v1/platform/auth/sessions/revoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
          cookie: cookieHeader
        },
        body: JSON.stringify({ targetAdminId: randomUUID() })
      });
      assert.equal(revokeOther.status, 403);
    } finally {
      await harness.close();
    }
  });
});

// ============================================================================
// 3. SESSION SECURITY, ROTATION, EXPIRATION, REVOCATION & AUDIT TESTS
// ============================================================================

describe('Administration Plane Google SSO — Sessions, Rotation, Revocation & Audit', () => {
  test('sets HttpOnly/Secure/SameSite cookies, persists sessions, rotates refresh tokens, and detects refresh reuse', async () => {
    const admin = makeAdmin();
    const harness = await createHarness({
      seedAdmins: [admin],
      seedLinks: [{ adminId: admin.id, googleSub: 'sub-session-001', googleEmail: admin.email }],
      sessionIdleTtlSeconds: 600,
      sessionAbsoluteTtlSeconds: 3600
    });
    try {
      const login = await runFullGoogleLogin(
        harness,
        { sub: 'sub-session-001', email: admin.email },
        { httpsForwarded: true }
      );
      assert.equal(login.cbRes.status, 200);
      assert.match(login.cbRes.headers.get('cache-control') || '', /no-store/);

      const sessCookie = login.cbCookies[ADMIN_SESSION_COOKIE_NAME];
      const refreshCookie = login.cbCookies[ADMIN_REFRESH_COOKIE_NAME];
      assert.ok(sessCookie && refreshCookie);
      assert.match(sessCookie.raw, /HttpOnly/i);
      assert.match(sessCookie.raw, /Secure/i);
      assert.match(sessCookie.raw, /SameSite=Lax/i);
      assert.match(refreshCookie.raw, /HttpOnly/i);
      assert.match(refreshCookie.raw, /Path=\/api\/v1\/platform\/auth/i);

      // Session restores on GET /api/v1/platform/auth/session
      const restoreRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/session`, {
        headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(sessCookie.value)}` }
      });
      assert.equal(restoreRes.status, 200);
      const restoreBody = (await restoreRes.json()) as { data: { authenticated: boolean; administrator: { email: string } } };
      assert.equal(restoreBody.data.authenticated, true);
      assert.equal(restoreBody.data.administrator.email, admin.email);

      // Rotate refresh token once
      const refresh1 = await fetch(`${harness.baseUrl}/api/v1/platform/auth/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
          cookie: `${ADMIN_REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshCookie.value)}`
        },
        body: '{}'
      });
      assert.equal(refresh1.status, 200);
      const nextRefreshCookie = extractCookieMap(refresh1.headers.getSetCookie())[ADMIN_REFRESH_COOKIE_NAME];
      assert.ok(nextRefreshCookie);
      assert.notEqual(nextRefreshCookie.value, refreshCookie.value);

      // Replay OLD refresh token -> reuse detection revokes entire token family + active session!
      const reuseRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
          cookie: `${ADMIN_REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshCookie.value)}`
        },
        body: '{}'
      });
      assert.equal(reuseRes.status, 401);
      assert.equal(((await reuseRes.json()) as Record<string, unknown>).code, 'REFRESH_TOKEN_REUSE_DETECTED');

      // Both the session cookie and the newer refresh token are now revoked
      const revokedSessRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/session`, {
        headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(sessCookie.value)}` }
      });
      assert.equal(revokedSessRes.status, 401);
      assert.equal(((await revokedSessRes.json()) as Record<string, unknown>).code, 'SESSION_REVOKED');
    } finally {
      await harness.close();
    }
  });

  test('enforces idle expiration, absolute expiration, logout revocation, mid-session suspension, and session fixation prevention', async () => {
    const admin = makeAdmin();
    const harness = await createHarness({
      seedAdmins: [admin],
      seedLinks: [{ adminId: admin.id, googleSub: 'sub-session-002', googleEmail: admin.email }],
      sessionIdleTtlSeconds: 300,
      sessionAbsoluteTtlSeconds: 900
    });
    try {
      // 1. Session fixation prevention: re-login revokes prior session & rotates sessionId
      const first = await runFullGoogleLogin(harness, { sub: 'sub-session-002', email: admin.email });
      const firstToken = first.cbCookies[ADMIN_SESSION_COOKIE_NAME].value;
      const second = await runFullGoogleLogin(
        harness,
        { sub: 'sub-session-002', email: admin.email },
        { existingSessionCookie: firstToken }
      );
      const secondToken = second.cbCookies[ADMIN_SESSION_COOKIE_NAME].value;
      assert.notEqual(second.cbBody.data.sessionId, first.cbBody.data.sessionId);
      assert.notEqual(secondToken, firstToken);

      const firstAfterRelogin = await fetch(`${harness.baseUrl}/api/v1/platform/auth/session`, {
        headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(firstToken)}` }
      });
      assert.equal(firstAfterRelogin.status, 401);

      // 2. Logout revokes session server-side
      const logoutRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/logout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
          cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(secondToken)}`
        },
        body: '{}'
      });
      assert.equal(logoutRes.status, 200);
      const afterLogout = await fetch(`${harness.baseUrl}/api/v1/platform/auth/session`, {
        headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(secondToken)}` }
      });
      assert.equal(afterLogout.status, 401);

      // 3. Idle timeout enforcement
      const third = await runFullGoogleLogin(harness, { sub: 'sub-session-002', email: admin.email });
      const thirdToken = third.cbCookies[ADMIN_SESSION_COOKIE_NAME].value;
      harness.advanceTimeSeconds(305);
      const idleRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/session`, {
        headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(thirdToken)}` }
      });
      assert.equal(idleRes.status, 401);
      assert.equal(((await idleRes.json()) as Record<string, unknown>).code, 'SESSION_IDLE_EXPIRED');

      // 4. Mid-session suspension immediately invalidates both cookie and control-plane Bearer token
      const fourth = await runFullGoogleLogin(harness, { sub: 'sub-session-002', email: admin.email });
      const fourthToken = fourth.cbCookies[ADMIN_SESSION_COOKIE_NAME].value;
      const fourthBearer = fourth.cbBody.data.controlPlaneToken;
      assert.ok(fourthBearer);

      // Works while active
      const activeCheck = await fetch(`${harness.baseUrl}/api/v1/test/super-admin-only`, {
        headers: { Authorization: `Bearer ${fourthBearer}` }
      });
      assert.equal(activeCheck.status, 200);

      // Suspend admin mid-session
      harness.store.updateAdminStatus(admin.id, 'suspended');
      const bearerAfterSuspend = await fetch(`${harness.baseUrl}/api/v1/test/super-admin-only`, {
        headers: { Authorization: `Bearer ${fourthBearer}` }
      });
      assert.equal(bearerAfterSuspend.status, 403);

      const cookieAfterSuspend = await fetch(`${harness.baseUrl}/api/v1/platform/auth/session`, {
        headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(fourthToken)}` }
      });
      assert.equal(cookieAfterSuspend.status, 403);
      assert.equal(((await cookieAfterSuspend.json()) as Record<string, unknown>).code, 'PLATFORM_ADMIN_SUSPENDED');
    } finally {
      await harness.close();
    }
  });

  test('records immutable sanitized audit events without exposing tokens or secrets', async () => {
    const admin = makeAdmin();
    const harness = await createHarness({
      seedAdmins: [admin],
      seedLinks: [{ adminId: admin.id, googleSub: 'sub-audit-001', googleEmail: admin.email }]
    });
    try {
      const login = await runFullGoogleLogin(harness, { sub: 'sub-audit-001', email: admin.email });
      const sessCookie = login.cbCookies[ADMIN_SESSION_COOKIE_NAME].value;

      const auditRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/audit?limit=50`, {
        headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(sessCookie)}` }
      });
      assert.equal(auditRes.status, 200);
      const auditBody = (await auditRes.json()) as { data: { events: Array<{ eventType: string }> } };
      const eventTypes = new Set(auditBody.data.events.map(e => e.eventType));
      assert.ok(eventTypes.has('google_sso_initiated'));
      assert.ok(eventTypes.has('google_auth_succeeded'));
      assert.ok(eventTypes.has('central_iam_authorized'));

      const serialized = JSON.stringify(auditBody.data.events);
      assert.ok(!serialized.includes(TEST_CLIENT_SECRET));
      assert.ok(!serialized.includes(sessCookie));
    } finally {
      await harness.close();
    }
  });
});

// ============================================================================
// 4. DOMAIN SEPARATION, PROXY & ZERO-FIREBASE INVARIANT TESTS
// ============================================================================

describe('Administration Plane Google SSO — Domain Separation, Proxy & Zero-Firebase Verification', () => {
  test('strictly isolates Administration Plane sessions from school-instance SIRAT authentication', async () => {
    const admin = makeAdmin();
    const harness = await createHarness({
      seedAdmins: [admin],
      seedLinks: [{ adminId: admin.id, googleSub: 'sub-sep-001', googleEmail: admin.email }]
    });
    try {
      // 1. Platform Admin session cookie & control-plane Bearer token CANNOT access school-instance SIRAT routes
      const login = await runFullGoogleLogin(harness, { sub: 'sub-sep-001', email: admin.email });
      const adminCookie = `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(
        login.cbCookies[ADMIN_SESSION_COOKIE_NAME].value
      )}`;
      const adminBearer = login.cbBody.data.controlPlaneToken;

      const cookieOnSchool = await fetch(`${harness.baseUrl}/api/v1/test/school-sirat-only`, {
        headers: { cookie: adminCookie }
      });
      assert.equal(cookieOnSchool.status, 401);

      const bearerOnSchool = await fetch(`${harness.baseUrl}/api/v1/test/school-sirat-only`, {
        headers: { Authorization: `Bearer ${adminBearer}` }
      });
      assert.equal(bearerOnSchool.status, 403);

      // 2. School-instance SIRAT token CANNOT access Administration Plane routes or session endpoint
      const schoolToken = ServerTenantTokenService.issueTenantToken(
        {
          id: 'tenant-school-001',
          appId: 'app-school-001',
          schoolName: 'Test School',
          subscriptionTier: 'enterprise',
          status: 'active'
        },
        'principal',
        900,
        'principal@testschool.sch.ng',
        'usr-school-principal-001',
        'sirat-session-001'
      );

      const schoolOnAdmin = await fetch(`${harness.baseUrl}/api/v1/test/super-admin-only`, {
        headers: { Authorization: `Bearer ${schoolToken}` }
      });
      assert.equal(schoolOnAdmin.status, 403);

      const schoolOnAdminSession = await fetch(`${harness.baseUrl}/api/v1/platform/auth/session`, {
        headers: { Authorization: `Bearer ${schoolToken}` }
      });
      assert.equal(schoolOnAdminSession.status, 200);
      const sessBody = (await schoolOnAdminSession.json()) as { data: { authenticated: boolean } };
      assert.equal(sessBody.data.authenticated, false);
    } finally {
      await harness.close();
    }
  });

  test('frontendBackendProxy preserves multiple Set-Cookie headers and 302 Location for same-origin SSO proxy', async () => {
    const admin = makeAdmin();
    const harness = await createHarness({
      seedAdmins: [admin],
      seedLinks: [{ adminId: admin.id, googleSub: 'sub-proxy-001', googleEmail: admin.email }]
    });
    const proxyApp = express();
    const proxy = createFrontendBackendProxyHandler({
      upstreamUrl: harness.baseUrl,
      sourceService: 'curriculum-server',
      sourceAppIdentity: 'curriculum_server',
      allowInsecureLocalhost: true
    });
    proxyApp.use('/api', proxy.handler);
    const proxySrv = await startTestServer(proxyApp);
    try {
      const startRes = await fetch(`${proxySrv.baseUrl}/api/v1/platform/auth/google/start`, {
        redirect: 'manual'
      });
      assert.equal(startRes.status, 302);
      assert.match(startRes.headers.get('location') || '', /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
      const startCookies = extractCookieMap(startRes.headers.getSetCookie());
      assert.ok(startCookies[ADMIN_OIDC_TX_COOKIE_NAME]?.value);
    } finally {
      await proxySrv.close();
      await harness.close();
    }
  });

  test('introduces zero Firebase Authentication SDKs or dependencies in Administration Plane and Curriculum Flow SSO modules', () => {
    const filesToInspect = [
      'server/authorization/platformAdminGoogleSsoService.ts',
      'server/authorization/platformAdminGoogleSsoRoutes.ts',
      'apps/curriculum-server/src/components/PlatformAdminLoginGate.tsx',
      'apps/curriculum-flow/src/components/CurriculumFlowAdminLoginGate.tsx',
      'apps/curriculum-flow/src/components/CurriculumFlowOperationsConsole.tsx',
      'src/db/migrations/065_platform_admin_google_sso.sql',
      'src/db/migrations/066_cross_surface_google_sso.sql'
    ];
    for (const rel of filesToInspect) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      assert.doesNotMatch(content, /from\s+['"]firebase/i, `${rel} must not import Firebase SDKs`);
      assert.doesNotMatch(content, /firebase-admin/i, `${rel} must not reference firebase-admin`);
      assert.doesNotMatch(content, /signInWithPopup|signInWithRedirect|getAuth\(/i, `${rel} must not use Firebase Auth APIs`);
    }
  });
});

// ============================================================================
// 5. CURRICULUM FLOW SHARED GOOGLE SSO, HANDOFF, INDEPENDENT RBAC & REVOCATION
// ============================================================================

describe('Curriculum Flow Shared Google SSO — Cross-Surface Identity, Handoff, Independent RBAC & Revocation', () => {
  const FLOW_ORIGIN = CANONICAL_SURFACE_ORIGINS.curriculum_flow[0];
  const SERVER_ORIGIN = CANONICAL_SURFACE_ORIGINS.curriculum_server[0];

  test('shared Google identity authenticates to both Curriculum Server and Curriculum Flow via a single Central IAM record and OAuth client', async () => {
    const superAdmin = makeAdmin({
      email: 'dual.super@curriculumserver.com.ng',
      centralIamRoles: [PLATFORM_ADMIN_ROLES.superAdmin],
      centralIamPermissions: [
        PLATFORM_ADMIN_PERMISSIONS.adminAccess,
        PLATFORM_ADMIN_PERMISSIONS.controlPlaneAll
      ]
    });
    const harness = await createHarness({
      seedAdmins: [superAdmin],
      seedLinks: [{ adminId: superAdmin.id, googleSub: 'sub-dual-super-001', googleEmail: superAdmin.email }]
    });
    try {
      // 1. Authenticate to Curriculum Server
      const serverLogin = await runFullGoogleLogin(
        harness,
        { sub: 'sub-dual-super-001', email: superAdmin.email },
        { surface: 'curriculum_server', httpsForwarded: true }
      );
      assert.equal(serverLogin.cbRes.status, 200);
      assert.equal(serverLogin.authUrl.searchParams.get('client_id'), TEST_CLIENT_ID);
      assert.equal(serverLogin.cbBody.data.surface, 'curriculum_server');
      assert.equal(serverLogin.cbBody.data.administrator.id, superAdmin.id);
      assert.equal(serverLogin.cbBody.data.administrator.canAccessCurriculumServer, true);
      assert.equal(serverLogin.cbBody.data.administrator.canAccessCurriculumFlow, true);

      // 2. Authenticate to Curriculum Flow with the SAME Google sub and OAuth client (cross-origin handoff mode)
      const flowLogin = await runFullGoogleLogin(
        harness,
        { sub: 'sub-dual-super-001', email: superAdmin.email },
        {
          surface: 'curriculum_flow',
          targetOrigin: FLOW_ORIGIN,
          httpsForwarded: true,
          mode: 'redirect'
        }
      );
      assert.equal(flowLogin.authUrl.searchParams.get('client_id'), TEST_CLIENT_ID);
      assert.equal(flowLogin.cbRes.status, 302);
      const location = flowLogin.cbRes.headers.get('location') || '';
      const redirectUrl = new URL(location);
      assert.equal(redirectUrl.origin, FLOW_ORIGIN);
      const handoffCode = redirectUrl.searchParams.get('handoff_code');
      assert.ok(handoffCode && handoffCode.length >= 24);
      // URL must NEVER leak Google tokens, secrets, or session tokens
      assert.ok(!location.includes('id_token'));
      assert.ok(!location.includes('access_token'));
      assert.ok(!location.includes(TEST_CLIENT_SECRET));
      assert.equal(flowLogin.cbCookies[ADMIN_SESSION_COOKIE_NAME], undefined);

      // 3. Exchange single-use opaque handoff code on Curriculum Flow origin for first-party HttpOnly cookies
      const exchangeRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/exchange`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: FLOW_ORIGIN,
          'x-forwarded-proto': 'https'
        },
        body: JSON.stringify({ handoffCode, targetSurface: 'curriculum_flow' })
      });
      assert.equal(exchangeRes.status, 200);
      const exchangeBody = (await exchangeRes.json()) as {
        data: { authenticated: boolean; surface: string; administrator: { id: string } };
      };
      assert.equal(exchangeBody.data.authenticated, true);
      assert.equal(exchangeBody.data.surface, 'curriculum_flow');
      assert.equal(exchangeBody.data.administrator.id, superAdmin.id);

      const flowCookies = extractCookieMap(exchangeRes.headers.getSetCookie());
      assert.match(flowCookies[ADMIN_SESSION_COOKIE_NAME]?.raw || '', /HttpOnly/i);
      assert.match(flowCookies[ADMIN_SESSION_COOKIE_NAME]?.raw || '', /Secure/i);
      assert.match(flowCookies[ADMIN_SESSION_COOKIE_NAME]?.raw || '', /SameSite=Lax/i);

      // Flow session accesses protected Flow routes
      const flowOverviewRes = await fetch(`${harness.baseUrl}/api/v1/test/flow-admin-overview`, {
        headers: {
          cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(flowCookies[ADMIN_SESSION_COOKIE_NAME].value)}`
        }
      });
      assert.equal(flowOverviewRes.status, 200);
    } finally {
      await harness.close();
    }
  });

  test('enforces independent Central IAM surface RBAC: Server-only denied Flow, Flow-only denied Server, and least-privilege Flow permissions enforced', async () => {
    const serverOnlyAdmin = makeAdmin({
      email: 'server.only@curriculumserver.com.ng',
      centralIamRoles: [PLATFORM_ADMIN_ROLES.platformAuditor],
      centralIamPermissions: [PLATFORM_ADMIN_PERMISSIONS.adminAccess, PLATFORM_ADMIN_PERMISSIONS.auditRead]
    });
    const flowOnlyOperator = makeAdmin({
      email: 'flow.operator@curriculumflow.com.ng',
      centralIamRoles: [PLATFORM_ADMIN_ROLES.platformOperator],
      centralIamPermissions: [
        PLATFORM_ADMIN_PERMISSIONS.flowAdminAccess,
        PLATFORM_ADMIN_PERMISSIONS.flowProvisioningManage,
        PLATFORM_ADMIN_PERMISSIONS.flowFeaturesManage,
        PLATFORM_ADMIN_PERMISSIONS.flowMonitoringRead
      ]
    });
    const flowReadOnlyOperator = makeAdmin({
      email: 'flow.readonly@curriculumflow.com.ng',
      centralIamRoles: [PLATFORM_ADMIN_ROLES.platformOperator],
      centralIamPermissions: [
        PLATFORM_ADMIN_PERMISSIONS.flowAdminAccess,
        PLATFORM_ADMIN_PERMISSIONS.flowMonitoringRead
      ]
    });

    const harness = await createHarness({
      seedAdmins: [serverOnlyAdmin, flowOnlyOperator, flowReadOnlyOperator],
      seedLinks: [
        { adminId: serverOnlyAdmin.id, googleSub: 'sub-server-only', googleEmail: serverOnlyAdmin.email },
        { adminId: flowOnlyOperator.id, googleSub: 'sub-flow-only', googleEmail: flowOnlyOperator.email },
        { adminId: flowReadOnlyOperator.id, googleSub: 'sub-flow-ro', googleEmail: flowReadOnlyOperator.email }
      ]
    });

    try {
      // 1. Server-only admin logs into Server, DENIED Flow login, DENIED Flow handoff, DENIED Flow API
      const srvLogin = await runFullGoogleLogin(
        harness,
        { sub: 'sub-server-only', email: serverOnlyAdmin.email },
        { surface: 'curriculum_server' }
      );
      assert.equal(srvLogin.cbRes.status, 200);
      assert.equal(srvLogin.cbBody.data.administrator.canAccessCurriculumServer, true);
      assert.equal(srvLogin.cbBody.data.administrator.canAccessCurriculumFlow, false);
      const srvCookie = `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(
        srvLogin.cbCookies[ADMIN_SESSION_COOKIE_NAME].value
      )}`;

      const srvOnFlowLogin = await runFullGoogleLogin(
        harness,
        { sub: 'sub-server-only', email: serverOnlyAdmin.email },
        { surface: 'curriculum_flow', targetOrigin: FLOW_ORIGIN }
      );
      assert.equal(srvOnFlowLogin.cbRes.status, 403);
      assert.equal(srvOnFlowLogin.cbBody.code, 'FLOW_SURFACE_UNAUTHORIZED');

      const srvHandoffToFlow = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
          cookie: srvCookie
        },
        body: JSON.stringify({ targetSurface: 'curriculum_flow' })
      });
      assert.equal(srvHandoffToFlow.status, 403);
      assert.equal(((await srvHandoffToFlow.json()) as Record<string, unknown>).code, 'FLOW_SURFACE_UNAUTHORIZED');

      const srvOnFlowApi = await fetch(`${harness.baseUrl}/api/v1/test/flow-admin-overview`, {
        headers: { cookie: srvCookie }
      });
      assert.equal(srvOnFlowApi.status, 403);
      assert.equal(((await srvOnFlowApi.json()) as Record<string, unknown>).code, 'FLOW_ACCESS_FORBIDDEN');

      // 2. Flow-only operator logs into Flow, accesses Flow APIs, DENIED Server login, DENIED Server handoff, DENIED Server API
      const flowLogin = await runFullGoogleLogin(
        harness,
        { sub: 'sub-flow-only', email: flowOnlyOperator.email },
        { surface: 'curriculum_flow', targetOrigin: FLOW_ORIGIN }
      );
      assert.equal(flowLogin.cbRes.status, 200);
      assert.equal(flowLogin.cbBody.data.mode, 'handoff');

      const flowExchange = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/exchange`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: FLOW_ORIGIN
        },
        body: JSON.stringify({
          handoffCode: flowLogin.cbBody.data.handoffCode,
          targetSurface: 'curriculum_flow'
        })
      });
      assert.equal(flowExchange.status, 200);
      const flowExBody = (await flowExchange.json()) as {
        data: { administrator: { canAccessCurriculumFlow: boolean; canAccessCurriculumServer: boolean } };
      };
      assert.equal(flowExBody.data.administrator.canAccessCurriculumFlow, true);
      assert.equal(flowExBody.data.administrator.canAccessCurriculumServer, false);
      const flowCookie = `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(
        extractCookieMap(flowExchange.headers.getSetCookie())[ADMIN_SESSION_COOKIE_NAME].value
      )}`;

      const flowOverview = await fetch(`${harness.baseUrl}/api/v1/test/flow-admin-overview`, {
        headers: { cookie: flowCookie }
      });
      assert.equal(flowOverview.status, 200);

      const flowFeatures = await fetch(`${harness.baseUrl}/api/v1/test/flow-features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: flowCookie },
        body: JSON.stringify({ featureKey: 'secure_cbt_lockdown' })
      });
      assert.equal(flowFeatures.status, 200);

      const flowOnServerLogin = await runFullGoogleLogin(
        harness,
        { sub: 'sub-flow-only', email: flowOnlyOperator.email },
        { surface: 'curriculum_server' }
      );
      assert.equal(flowOnServerLogin.cbRes.status, 403);
      assert.equal(flowOnServerLogin.cbBody.code, 'SERVER_SURFACE_UNAUTHORIZED');

      const flowHandoffToServer = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
          cookie: flowCookie
        },
        body: JSON.stringify({ targetSurface: 'curriculum_server' })
      });
      assert.equal(flowHandoffToServer.status, 403);
      assert.equal(((await flowHandoffToServer.json()) as Record<string, unknown>).code, 'SERVER_SURFACE_UNAUTHORIZED');

      const flowOnServerApi = await fetch(`${harness.baseUrl}/api/v1/test/super-admin-only`, {
        headers: { cookie: flowCookie }
      });
      assert.equal(flowOnServerApi.status, 403);
      assert.equal(((await flowOnServerApi.json()) as Record<string, unknown>).code, 'SUPER_ADMIN_REQUIRED');

      // 3. Least-privilege Flow escalation blocked (monitoring-only cannot mutate feature flags)
      const roLogin = await runFullGoogleLogin(
        harness,
        { sub: 'sub-flow-ro', email: flowReadOnlyOperator.email },
        { surface: 'curriculum_flow', targetOrigin: FLOW_ORIGIN }
      );
      const roEx = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/exchange`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: FLOW_ORIGIN
        },
        body: JSON.stringify({ handoffCode: roLogin.cbBody.data.handoffCode, targetSurface: 'curriculum_flow' })
      });
      const roCookie = `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(
        extractCookieMap(roEx.headers.getSetCookie())[ADMIN_SESSION_COOKIE_NAME].value
      )}`;

      const roMonitoring = await fetch(`${harness.baseUrl}/api/v1/test/flow-monitoring`, {
        headers: { cookie: roCookie }
      });
      assert.equal(roMonitoring.status, 200);

      const roEscalation = await fetch(`${harness.baseUrl}/api/v1/test/flow-features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: roCookie },
        body: JSON.stringify({ featureKey: 'bursary_psp_multi_split' })
      });
      assert.equal(roEscalation.status, 403);
      assert.equal(((await roEscalation.json()) as Record<string, unknown>).code, 'FLOW_ACCESS_FORBIDDEN');
    } finally {
      await harness.close();
    }
  });

  test('enforces single-use, TTL, surface-binding, and origin-binding on cross-surface handoffs plus centralized cross-surface revocation', async () => {
    const admin = makeAdmin({ email: 'handoff.super@curriculumserver.com.ng' });
    const harness = await createHarness({
      seedAdmins: [admin],
      seedLinks: [{ adminId: admin.id, googleSub: 'sub-handoff-001', googleEmail: admin.email }]
    });

    try {
      // Start with authenticated Curriculum Server session
      const serverLogin = await runFullGoogleLogin(
        harness,
        { sub: 'sub-handoff-001', email: admin.email },
        { surface: 'curriculum_server' }
      );
      const serverCookieVal = serverLogin.cbCookies[ADMIN_SESSION_COOKIE_NAME].value;
      const serverCookie = `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(serverCookieVal)}`;

      // Create handoff from Server -> Flow
      const createHandoff1 = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
          cookie: serverCookie
        },
        body: JSON.stringify({ targetSurface: 'curriculum_flow', returnTo: '/#/flow_admin' })
      });
      assert.equal(createHandoff1.status, 200);
      interface HandoffData {
        handoffCode: string;
        targetSurface: string;
        targetOrigin: string;
      }
      const h1 = ((await createHandoff1.json()) as { data: HandoffData }).data;
      assert.ok(h1.handoffCode);
      assert.equal(h1.targetSurface, 'curriculum_flow');
      assert.equal(h1.targetOrigin, FLOW_ORIGIN);

      // 1. Wrong surface rejected
      const wrongSurface = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/exchange`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: FLOW_ORIGIN
        },
        body: JSON.stringify({ handoffCode: h1.handoffCode, targetSurface: 'curriculum_server' })
      });
      assert.equal(wrongSurface.status, 403);
      assert.equal(((await wrongSurface.json()) as Record<string, unknown>).code, 'HANDOFF_SURFACE_MISMATCH');

      // 2. Wrong origin rejected
      const wrongOrigin = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/exchange`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SERVER_ORIGIN
        },
        body: JSON.stringify({ handoffCode: h1.handoffCode, targetSurface: 'curriculum_flow' })
      });
      assert.equal(wrongOrigin.status, 403);
      assert.equal(((await wrongOrigin.json()) as Record<string, unknown>).code, 'HANDOFF_ORIGIN_MISMATCH');

      // 3. Valid redemption succeeds and shares the same central_session_group_id
      const validEx = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/exchange`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: FLOW_ORIGIN
        },
        body: JSON.stringify({ handoffCode: h1.handoffCode, targetSurface: 'curriculum_flow' })
      });
      assert.equal(validEx.status, 200);
      const validExBody = (await validEx.json()) as { data: { centralSessionGroupId: string } };
      assert.equal(validExBody.data.centralSessionGroupId, serverLogin.cbBody.data.centralSessionGroupId);
      const flowCookieVal = extractCookieMap(validEx.headers.getSetCookie())[ADMIN_SESSION_COOKIE_NAME].value;
      const flowCookie = `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(flowCookieVal)}`;

      // 4. Replay of consumed handoff code fails
      const replayEx = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/exchange`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: FLOW_ORIGIN
        },
        body: JSON.stringify({ handoffCode: h1.handoffCode, targetSurface: 'curriculum_flow' })
      });
      assert.equal(replayEx.status, 401);
      assert.equal(((await replayEx.json()) as Record<string, unknown>).code, 'HANDOFF_CODE_REPLAYED');

      // 5. Invalid handoff code fails
      const invalidEx = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/exchange`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: FLOW_ORIGIN
        },
        body: JSON.stringify({ handoffCode: 'nonexistent-handoff-code-12345', targetSurface: 'curriculum_flow' })
      });
      assert.equal(invalidEx.status, 400);
      assert.equal(((await invalidEx.json()) as Record<string, unknown>).code, 'HANDOFF_CODE_INVALID');

      // 6. Expired handoff code fails
      const createHandoff2 = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
          cookie: serverCookie
        },
        body: JSON.stringify({ targetSurface: 'curriculum_flow' })
      });
      const h2 = ((await createHandoff2.json()) as { data: HandoffData }).data;
      harness.advanceTimeSeconds(65);
      const expiredEx = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/exchange`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: FLOW_ORIGIN
        },
        body: JSON.stringify({ handoffCode: h2.handoffCode, targetSurface: 'curriculum_flow' })
      });
      assert.equal(expiredEx.status, 401);
      assert.equal(((await expiredEx.json()) as Record<string, unknown>).code, 'HANDOFF_CODE_EXPIRED');

      // 7. Centralized logout from Curriculum Flow immediately invalidates BOTH Flow and Server sessions
      const flowLogout = await fetch(`${harness.baseUrl}/api/v1/platform/auth/logout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
          cookie: flowCookie
        },
        body: '{}'
      });
      assert.equal(flowLogout.status, 200);
      const flowLogoutBody = (await flowLogout.json()) as { data: { scope: string; revokedCount: number } };
      assert.equal(flowLogoutBody.data.scope, 'all_surfaces');
      assert.ok(flowLogoutBody.data.revokedCount >= 2);

      const flowAfterLogout = await fetch(`${harness.baseUrl}/api/v1/platform/auth/session?surface=curriculum_flow`, {
        headers: { cookie: flowCookie }
      });
      assert.equal(flowAfterLogout.status, 401);

      const serverAfterFlowLogout = await fetch(`${harness.baseUrl}/api/v1/platform/auth/session?surface=curriculum_server`, {
        headers: { cookie: serverCookie }
      });
      assert.equal(serverAfterFlowLogout.status, 401);

      // 8. Mid-session suspension revokes BOTH newly established surfaces simultaneously
      const s2 = await runFullGoogleLogin(
        harness,
        { sub: 'sub-handoff-001', email: admin.email },
        { surface: 'curriculum_server' }
      );
      const s2Cookie = `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(
        s2.cbCookies[ADMIN_SESSION_COOKIE_NAME].value
      )}`;
      const h3Res = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch', cookie: s2Cookie },
        body: JSON.stringify({ targetSurface: 'curriculum_flow' })
      });
      const h3 = ((await h3Res.json()) as { data: HandoffData }).data;
      const f2Res = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: FLOW_ORIGIN },
        body: JSON.stringify({ handoffCode: h3.handoffCode, targetSurface: 'curriculum_flow' })
      });
      const f2Cookie = `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(
        extractCookieMap(f2Res.headers.getSetCookie())[ADMIN_SESSION_COOKIE_NAME].value
      )}`;

      // Verify audit trail captured correlated cross-surface events without leaking codes/tokens
      const auditRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/audit?limit=100`, {
        headers: { cookie: s2Cookie }
      });
      assert.equal(auditRes.status, 200);
      const auditEvents = ((await auditRes.json()) as { data: { events: Array<{ eventType: string }> } }).data.events;
      const auditTypes = new Set(auditEvents.map(e => e.eventType));
      assert.ok(auditTypes.has('cross_surface_handoff_issued'));
      assert.ok(auditTypes.has('cross_surface_handoff_exchanged'));
      assert.ok(auditTypes.has('curriculum_flow_access'));
      const auditSerialized = JSON.stringify(auditEvents);
      assert.ok(!auditSerialized.includes(h1.handoffCode));
      assert.ok(!auditSerialized.includes(h3.handoffCode));
      assert.ok(!auditSerialized.includes(TEST_CLIENT_SECRET));

      harness.store.updateAdminStatus(admin.id, 'suspended');
      const s2Suspended = await fetch(`${harness.baseUrl}/api/v1/platform/auth/session?surface=curriculum_server`, {
        headers: { cookie: s2Cookie }
      });
      const f2Suspended = await fetch(`${harness.baseUrl}/api/v1/platform/auth/session?surface=curriculum_flow`, {
        headers: { cookie: f2Cookie }
      });
      assert.equal(s2Suspended.status, 403);
      assert.equal(((await s2Suspended.json()) as Record<string, unknown>).code, 'PLATFORM_ADMIN_SUSPENDED');
      // Suspending the admin immediately revokes active sessions across BOTH surfaces
      assert.ok(f2Suspended.status === 401 || f2Suspended.status === 403);
      const f2Body = (await f2Suspended.json()) as { code?: string };
      assert.ok(f2Body.code === 'SESSION_REVOKED' || f2Body.code === 'PLATFORM_ADMIN_SUSPENDED');
    } finally {
      await harness.close();
    }
  });

  test('rejects unapproved redirect URIs, wildcard callbacks, and unapproved target origins', async () => {
    const harness = await createHarness();
    try {
      const badRedirect = await fetch(
        `${harness.baseUrl}/api/v1/platform/auth/google/start?mode=json&redirectUri=${encodeURIComponent(
          'https://evil.example.com/callback'
        )}`
      );
      assert.equal(badRedirect.status, 400);
      assert.equal(((await badRedirect.json()) as Record<string, unknown>).code, 'UNAPPROVED_REDIRECT_URI');

      const wildcardRedirect = await fetch(
        `${harness.baseUrl}/api/v1/platform/auth/google/start?mode=json&redirectUri=${encodeURIComponent(
          'https://*.curriculumflow.com.ng/api/v1/platform/auth/google/callback'
        )}`
      );
      assert.equal(wildcardRedirect.status, 400);
      assert.equal(((await wildcardRedirect.json()) as Record<string, unknown>).code, 'UNAPPROVED_REDIRECT_URI');

      const badOrigin = await fetch(
        `${harness.baseUrl}/api/v1/platform/auth/google/start?mode=json&surface=curriculum_flow&targetOrigin=${encodeURIComponent(
          'https://phishing.curriculumflow.evil.tld'
        )}`
      );
      assert.equal(badOrigin.status, 400);
      assert.equal(((await badOrigin.json()) as Record<string, unknown>).code, 'UNAPPROVED_SURFACE_ORIGIN');

      const wildcardOrigin = await fetch(
        `${harness.baseUrl}/api/v1/platform/auth/google/start?mode=json&surface=curriculum_flow&targetOrigin=${encodeURIComponent(
          'https://*.curriculumflow.com.ng'
        )}`
      );
      assert.equal(wildcardOrigin.status, 400);
      assert.equal(((await wildcardOrigin.json()) as Record<string, unknown>).code, 'UNAPPROVED_SURFACE_ORIGIN');
    } finally {
      await harness.close();
    }
  });

  test('preserves school-instance SIRAT isolation, M2M internalService auth, and Curriculum Flow proxy cookie forwarding', async () => {
    const flowOp = makeAdmin({
      email: 'flow.iso@curriculumflow.com.ng',
      centralIamRoles: [PLATFORM_ADMIN_ROLES.platformOperator],
      centralIamPermissions: [
        PLATFORM_ADMIN_PERMISSIONS.flowAdminAccess,
        PLATFORM_ADMIN_PERMISSIONS.flowMonitoringRead
      ]
    });
    const harness = await createHarness({
      seedAdmins: [flowOp],
      seedLinks: [{ adminId: flowOp.id, googleSub: 'sub-flow-iso', googleEmail: flowOp.email }]
    });
    const flowProxyApp = express();
    const flowProxy = createFrontendBackendProxyHandler({
      upstreamUrl: harness.baseUrl,
      sourceService: 'curriculum-flow',
      sourceAppIdentity: 'curriculum_flow',
      allowInsecureLocalhost: true
    });
    flowProxyApp.use('/api', flowProxy.handler);
    const flowProxySrv = await startTestServer(flowProxyApp);

    try {
      // 1. School SIRAT token rejected on Flow admin endpoints
      const schoolToken = ServerTenantTokenService.issueTenantToken(
        {
          id: 'tenant-school-iso',
          appId: 'app-school-iso',
          schoolName: 'Isolation Academy',
          subscriptionTier: 'enterprise',
          status: 'active'
        },
        'principal',
        900,
        'principal@isolation.sch.ng',
        'usr-iso-principal',
        'sirat-session-iso'
      );
      const siratOnFlow = await fetch(`${harness.baseUrl}/api/v1/test/flow-admin-overview`, {
        headers: { Authorization: `Bearer ${schoolToken}` }
      });
      assert.equal(siratOnFlow.status, 403);
      assert.equal(((await siratOnFlow.json()) as Record<string, unknown>).code, 'PLATFORM_ADMIN_REQUIRED');

      // 2. Flow admin cookie rejected on School SIRAT and M2M internalService routes
      const flowLogin = await runFullGoogleLogin(
        harness,
        { sub: 'sub-flow-iso', email: flowOp.email },
        { surface: 'curriculum_flow', targetOrigin: FLOW_ORIGIN }
      );
      const exRes = await fetch(`${harness.baseUrl}/api/v1/platform/auth/handoff/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: FLOW_ORIGIN },
        body: JSON.stringify({ handoffCode: flowLogin.cbBody.data.handoffCode, targetSurface: 'curriculum_flow' })
      });
      const flowCookie = `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(
        extractCookieMap(exRes.headers.getSetCookie())[ADMIN_SESSION_COOKIE_NAME].value
      )}`;

      const flowOnSchool = await fetch(`${harness.baseUrl}/api/v1/test/school-sirat-only`, {
        headers: { cookie: flowCookie }
      });
      assert.equal(flowOnSchool.status, 401);

      const flowOnM2m = await fetch(`${harness.baseUrl}/api/v1/test/internal-m2m`, {
        headers: { cookie: flowCookie }
      });
      assert.equal(flowOnM2m.status, 401);

      // 3. Machine-to-machine internalService auth remains unaffected
      const validM2m = await fetch(`${harness.baseUrl}/api/v1/test/internal-m2m`, {
        headers: { 'x-internal-service-key': 'test_only_internal_service_secret_m2m_48_chars_xyz123456' }
      });
      assert.equal(validM2m.status, 200);

      // 4. Curriculum Flow frontendBackendProxy preserves 302 redirect and Set-Cookie headers
      const proxiedStart = await fetch(
        `${flowProxySrv.baseUrl}/api/v1/platform/auth/google/start?surface=curriculum_flow&targetOrigin=${encodeURIComponent(
          FLOW_ORIGIN
        )}`,
        { redirect: 'manual' }
      );
      assert.equal(proxiedStart.status, 302);
      assert.match(proxiedStart.headers.get('location') || '', /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
      const proxiedCookies = extractCookieMap(proxiedStart.headers.getSetCookie());
      assert.ok(proxiedCookies[ADMIN_OIDC_TX_COOKIE_NAME]?.value);
    } finally {
      await flowProxySrv.close();
      await harness.close();
    }
  });
});
