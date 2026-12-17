/**
 * CS-SCME — Option A Standalone Microservice Extraction Verification Suite
 *
 * Covers all 8 required verification domains:
 *  1. Application startup, boot validation, & Unified Backend proxy mutual exclusivity
 *  2. Independent Supabase PostgreSQL runtime, pooling, TLS, & migration-credential rejection
 *  3. Explicit Cloud KMS master-key wiring, project/region validation, & production fail-closed checks
 *  4. Service-to-service Google OIDC caller verification & metadata token client
 *  5. End-to-end Unified Backend -> standalone curriculum-scme proxy & signed principal context binding
 *  6. Secret Manager operation allowlist, prohibited migration/audit secrets, & absence of setIamPolicy
 *  7. Audit & governance separation of duties (no central audit-signing key) & durable/retryable audit sink
 *  8. Graceful shutdown lifecycle & static deployment artifact / IAM / registry reconciliation checks
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type NextFunction, type Request, type Response } from 'express';
import { PLATFORM_PERMISSIONS, SCME_PLATFORM_PERMISSIONS } from '../authorization/permissions';
import type { AuthorizationMiddleware, VerifiedPlatformPrincipal } from '../authorization/middleware';
import type { GoogleServiceIdentity } from '../authorization/googleServiceIdentity';
import { createStandaloneScmeRuntime } from '../../apps/scme/server';
import { createProductionKmsEncryptionProvider } from './encryptionProvider';
import { CloudKmsKeyManager, InMemoryKmsCryptoClient } from './kmsKeyManagement';
import {
  GoogleScmeSecretManagerAdapter,
  InMemoryScmeSecretManagerAdapter,
  SCME_ALLOWED_SECRET_MANAGER_OPERATIONS
} from './secretManagerAdapter';
import { validateScmeDatabaseEnvironment } from './scmeDatabaseRuntime';
import {
  GoogleOidcIdentityTokenClient,
  SCME_PRINCIPAL_CONTEXT_HEADER,
  signForwardedPrincipalContext,
  verifyForwardedPrincipalContext
} from './scmeServiceAuth';
import {
  assertScmeNoAuditSigningPrivateKeyAccess,
  ScmeOperationalAuditBackend
} from './scmeAuditSink';
import {
  createScmeBackendProxyRouter,
  resolveUnifiedBackendScmeMode
} from './scmeBackendProxy';
import { ScmeService } from './scmeService';
import { DurablePgTestServer, RemoteDurablePgPool } from './testHelpers/durablePgTestServer';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';

const TEST_PROJECT = 'curious-subject-477114-e4';
const TEST_REGION = 'europe-west1';
const TEST_KMS_RESOURCE = `projects/${TEST_PROJECT}/locations/${TEST_REGION}/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key`;
const TEST_AUDIENCE = 'https://curriculum-scme-797788066041.europe-west1.run.app';
const TEST_BACKEND_SA = `backend-runtime@${TEST_PROJECT}.iam.gserviceaccount.com`;
const TEST_SCME_SA = `scme-runtime@${TEST_PROJECT}.iam.gserviceaccount.com`;
const TEST_FRONTEND_SA = `cs-frontend-runtime@${TEST_PROJECT}.iam.gserviceaccount.com`;
const TEST_SIGNING_SECRET = 'test-only-scme-option-a-control-plane-secret-64-chars-minimum!!';

function makeValidProdScmeEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    SCME_ENVIRONMENT: 'PRODUCTION',
    SCME_GCP_PROJECT_ID: TEST_PROJECT,
    SCME_GCP_PROJECT_NUMBER: '797788066041',
    SCME_GCP_REGION: TEST_REGION,
    SCME_RUNTIME_SERVICE_ACCOUNT: TEST_SCME_SA,
    SCME_SERVICE_AUDIENCE: TEST_AUDIENCE,
    SCME_BACKEND_SERVICE_ACCOUNT: TEST_BACKEND_SA,
    SCME_ALLOWED_CALLER_SERVICE_ACCOUNTS: TEST_BACKEND_SA,
    SCME_SECRET_MANAGER_ENABLED: 'true',
    SCME_ENFORCE_IAM_VERIFICATION: 'false',
    SCME_KMS_KEY_RESOURCE: TEST_KMS_RESOURCE,
    CONTROL_PLANE_SECRET: TEST_SIGNING_SECRET,
    DATABASE_PROVIDER: 'supabase_postgres',
    DATABASE_POOL_MODE: 'supavisor_transaction',
    PGSSLMODE: 'verify-full',
    PG_POOL_MAX: '3',
    DATABASE_URL:
      'postgresql://curriculum_runtime.projref:StrongRuntimePass!@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full',
    ...overrides
  };
}

function makePlatformAdmin(
  permissions: readonly string[] = Object.values(SCME_PLATFORM_PERMISSIONS),
  actorId = 'admin-option-a@curriculum.ng'
): VerifiedPlatformPrincipal {
  return {
    principalType: 'platform_admin',
    actorId,
    email: actorId,
    actorRole: 'SUPER_ADMIN',
    roles: ['SUPER_ADMIN'],
    permissions,
    authMethod: 'platform_session_cookie',
    sessionId: 'sess-option-a-001',
    mfaVerified: true,
    ipAddress: '10.10.0.12',
    correlationId: 'corr-option-a-001'
  };
}

function makeMockAuthMiddleware(
  principalResolver: (req: Request) => VerifiedPlatformPrincipal | null
): Pick<AuthorizationMiddleware, 'requirePlatformPermission' | 'platformAdministrator'> {
  return {
    platformAdministrator: (req: Request, res: Response, next: NextFunction) => {
      const p = principalResolver(req);
      if (!p) {
        res.status(401).json({ success: false, errorCode: 'UNAUTHORIZED' });
        return;
      }
      (req as Request & { platformPrincipal?: VerifiedPlatformPrincipal }).platformPrincipal = p;
      next();
    },
    requirePlatformPermission: (required) => (req: Request, res: Response, next: NextFunction) => {
      const p = principalResolver(req);
      if (!p) {
        res.status(401).json({ success: false, errorCode: 'UNAUTHORIZED' });
        return;
      }
      const list = Array.isArray(required) ? required : [required];
      if (!list.some(perm => p.permissions.includes(perm))) {
        res.status(403).json({ success: false, errorCode: 'FORBIDDEN' });
        return;
      }
      (req as Request & { platformPrincipal?: VerifiedPlatformPrincipal }).platformPrincipal = p;
      next();
    }
  };
}

async function startTempServer(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  const server = await new Promise<http.Server>((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function stopTempServer(server: http.Server): Promise<void> {
  await new Promise<void>(resolve => server.close(() => resolve()));
}

// =========================================================================
// 1. DATABASE & SUPABASE POLICY TESTS
// =========================================================================
test('Option A Database: validates Supabase Supavisor transaction pooling, verify-full TLS, PG_POOL_MAX<=3, and rejects Cloud SQL & migration credentials', () => {
  const valid = validateScmeDatabaseEnvironment(makeValidProdScmeEnv(), { strictProduction: true });
  assert.equal(valid.provider, 'supabase_postgres');
  assert.equal(valid.poolMode, 'supavisor_transaction');
  assert.equal(valid.sslMode, 'verify-full');
  assert.equal(valid.poolMax, 3);
  assert.equal(valid.connectionBudget.requiredConnections, 18);
  assert.equal(valid.connectionBudget.valid, true);

  // Reject Cloud SQL provider or connector env vars
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({ DATABASE_PROVIDER: 'cloud_sql_postgres' }),
        { strictProduction: true }
      ),
    /supabase_postgres/i
  );
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({ CLOUD_SQL_INSTANCE_CONNECTION_NAME: 'proj:europe-west1:inst' }),
        { strictProduction: true }
      ),
    /CLOUD_SQL_INSTANCE_CONNECTION_NAME/i
  );

  // Reject migration credentials or direct port 5432 session endpoint
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({
          MIGRATION_DATABASE_URL: 'postgresql://curriculum_migrator:secret@db.projref.supabase.co:5432/postgres'
        }),
        { strictProduction: true }
      ),
    /MIGRATION_DATABASE_URL/i
  );
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({
          DATABASE_URL:
            'postgresql://postgres:secret@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
        }),
        { strictProduction: true }
      ),
    /curriculum_runtime/i
  );
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({
          DATABASE_URL:
            'postgresql://curriculum_runtime:secret@db.projref.supabase.co:5432/postgres?sslmode=verify-full'
        }),
        { strictProduction: true }
      ),
    /port 6543/i
  );

  // Reject weak TLS and excessive pool size
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(makeValidProdScmeEnv({ PGSSLMODE: 'require' }), {
        strictProduction: true
      }),
    /verify-full/i
  );
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(makeValidProdScmeEnv({ PG_POOL_MAX: '5' }), {
        strictProduction: true
      }),
    /PG_POOL_MAX/i
  );
});

// =========================================================================
// 2. CLOUD KMS EXPLICIT WIRING & ENCRYPTION TESTS
// =========================================================================
test('Option A KMS: wires CloudKmsKeyManager explicitly, validates project & region, encrypts/decrypts without leaking plaintext, and fails closed in production', async () => {
  const kmsClient = new InMemoryKmsCryptoClient();
  kmsClient.registerKey(TEST_KMS_RESOURCE, 1);

  const { kmsManager, encryptionProvider } = createProductionKmsEncryptionProvider({
    config: {
      kmsKeyResource: TEST_KMS_RESOURCE,
      gcpProjectId: TEST_PROJECT,
      gcpRegion: TEST_REGION,
      environment: 'PRODUCTION'
    },
    requireKms: true,
    kmsClient
  });

  assert.ok(kmsManager);
  assert.equal(encryptionProvider.getKmsManager(), kmsManager);

  const secretPlaintext = 'sk_live_very_sensitive_scme_payload_998877';
  const encrypted = await encryptionProvider.encryptWithKmsEnvelope(secretPlaintext, 'cred-001:v1');
  assert.ok(encrypted.envelope.startsWith('kms-v1.'));
  assert.equal(encrypted.envelope.includes(secretPlaintext), false);

  const decrypted = await encryptionProvider.decryptWithKmsEnvelope(encrypted.envelope, 'cred-001:v1');
  assert.equal(decrypted.plaintext, secretPlaintext);

  // Wrong project fails closed
  assert.throws(
    () =>
      new CloudKmsKeyManager({
        kmsKeyResource:
          'projects/other-project-999999/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key',
        expectedProjectId: TEST_PROJECT,
        expectedLocation: TEST_REGION,
        client: kmsClient
      }),
    /does not match canonical project/i
  );

  // Wrong region fails closed
  assert.throws(
    () =>
      new CloudKmsKeyManager({
        kmsKeyResource: `projects/${TEST_PROJECT}/locations/us-central1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key`,
        expectedProjectId: TEST_PROJECT,
        expectedLocation: TEST_REGION,
        client: kmsClient
      }),
    /does not match canonical region/i
  );

  // Missing KMS resource in required production mode fails closed
  assert.throws(
    () =>
      createProductionKmsEncryptionProvider({
        config: {
          kmsKeyResource: null,
          gcpProjectId: TEST_PROJECT,
          gcpRegion: TEST_REGION,
          environment: 'PRODUCTION'
        },
        requireKms: true
      }),
    /SCME_KMS_KEY_RESOURCE is required/i
  );

  // KMS unavailability fails closed
  const unavailableClient = {
    encrypt: async () => {
      throw new Error('KMS unreachable');
    },
    decrypt: async () => {
      throw new Error('KMS unreachable');
    }
  };
  const { encryptionProvider: failingProvider } = createProductionKmsEncryptionProvider({
    config: {
      kmsKeyResource: TEST_KMS_RESOURCE,
      gcpProjectId: TEST_PROJECT,
      gcpRegion: TEST_REGION,
      environment: 'PRODUCTION'
    },
    requireKms: true,
    kmsClient: unavailableClient
  });
  await assert.rejects(() => failingProvider.encryptWithKmsEnvelope('secret', 'aad'), /KMS unreachable/);
});

// =========================================================================
// 3. SECRET MANAGER LEAST-PRIVILEGE & PROHIBITED SECRET TESTS
// =========================================================================
test('Option A Secret Manager: enforces allowed operations, omits setIamPolicy, and blocks migration/audit/cross-project secrets', async () => {
  const sm = new InMemoryScmeSecretManagerAdapter(TEST_PROJECT);
  const googleAdapter = new GoogleScmeSecretManagerAdapter(TEST_PROJECT, {
    getAccessToken: async () => 'fake-token',
    getIdentityToken: async () => 'fake-id-token'
  });

  // setIamPolicy must not exist anywhere on either adapter
  assert.equal('setIamPolicy' in sm, false);
  assert.equal('setIamPolicy' in googleAdapter, false);
  assert.equal((SCME_ALLOWED_SECRET_MANAGER_OPERATIONS as readonly string[]).includes('setIamPolicy'), false);

  // Allowed SCME secret lifecycle works
  const meta = await sm.registerSecret('scme-prod-prembly-api');
  const v1 = await sm.addSecretVersion(meta.name, 'live-api-key-value');
  assert.equal(await sm.readSecretVersion(v1), 'live-api-key-value');

  // Prohibited migration and audit secrets rejected
  await assert.rejects(
    () => sm.readSecretVersion(`projects/${TEST_PROJECT}/secrets/curriculum-postgres-migration-url/versions/1`),
    /strictly prohibited/i
  );
  await assert.rejects(
    () => sm.addSecretVersion(`projects/${TEST_PROJECT}/secrets/curriculum-audit-chain-secret`, 'val'),
    /strictly prohibited/i
  );
  await assert.rejects(
    () => sm.readSecretVersion('projects/another-gcp-project/secrets/scme-prod-key/versions/1'),
    /Cross-project/i
  );
});

// =========================================================================
// 4. AUDIT SEPARATION OF DUTIES & RETRYABLE SINK TESTS
// =========================================================================
test('Option A Audit Separation: refuses central audit-signing private key env vars and retains failed remote audit events for retry', async () => {
  assert.throws(
    () =>
      assertScmeNoAuditSigningPrivateKeyAccess({
        AUDIT_SIGNING_KMS_KEY_VERSION:
          'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-audit-signing/cryptoKeys/central-audit-ledger-signer/cryptoKeyVersions/1'
      }),
    /must not possess central audit-signing key/i
  );

  // Standalone ScmeService reports auditSigningKms separated honestly and fails closed if audit key is injected
  const kmsClient = new InMemoryKmsCryptoClient();
  kmsClient.registerKey(TEST_KMS_RESOURCE, 1);
  const { encryptionProvider } = createProductionKmsEncryptionProvider({
    config: {
      kmsKeyResource: TEST_KMS_RESOURCE,
      gcpProjectId: TEST_PROJECT,
      gcpRegion: TEST_REGION,
      environment: 'PRODUCTION'
    },
    requireKms: true,
    kmsClient
  });
  const sm = new InMemoryScmeSecretManagerAdapter(TEST_PROJECT);
  const pgServer = new DurablePgTestServer();
  const pgPort = await pgServer.start();
  const pgPool = new RemoteDurablePgPool(pgPort);

  try {
    const standaloneService = new ScmeService({
      config: {
        serviceName: 'curriculum-scme',
        gcpProjectId: TEST_PROJECT,
        gcpProjectNumber: '797788066041',
        gcpRegion: TEST_REGION,
        runtimeServiceAccount: TEST_SCME_SA,
        environment: 'PRODUCTION',
        serviceAudience: TEST_AUDIENCE,
        secretNamePrefix: 'scme',
        kmsKeyResource: TEST_KMS_RESOURCE,
        kmsEnabled: true,
        auditSigningKeyVersion: null,
        secretManagerEnabled: true,
        defaultLeaseSeconds: 300,
        maxLeaseSeconds: 900,
        defaultOverlapWindowSeconds: 1800,
        expiryWarningDays: 14,
        hydrationTimeoutMs: 5000,
        enforceIamVerification: false,
        allowExplicitProductionVaultExceptions: true,
        iamVerificationProbeSecretId: null,
        durableOutbox: {
          workerEnabled: false,
          pollIntervalMs: 5000,
          batchSize: 10,
          leaseDurationMs: 10000,
          maxAttempts: 3,
          baseBackoffMs: 10,
          maxBackoffMs: 50,
          deliveredRetentionDays: 90,
          backlogWarningThreshold: 100,
          backlogCriticalThreshold: 500,
          oldestPendingAgeWarningMs: 60000
        },
        integrationServiceAccounts: {
          backendRuntime: TEST_BACKEND_SA,
          geminiAi: null,
          paymentProvisioner: null,
          provisioningAgent: null,
          cfFrontend: null,
          csFrontend: null
        }
      },
      encryptionProvider,
      secretManager: sm,
      getPool: () => pgPool,
      requireDurableHydration: true,
      standaloneServiceMode: true
    });
    await standaloneService.initialize();
    const readiness = standaloneService.evaluateReadiness();
    assert.equal(readiness.components.auditSigningKms.status, 'ready');
    assert.equal(readiness.components.auditSigningKms.kmsConfigured, false);
    assert.match(readiness.components.auditSigningKms.detail, /separated and owned exclusively by unified-backend/i);
    await standaloneService.shutdownFlush(1000);
  } finally {
    await pgPool.end();
    await pgServer.stop();
  }

  // ScmeOperationalAuditBackend retains failed remote sink events and delivers them on retry
  let failRemote = true;
  const deliveredEvents: unknown[] = [];
  const durableEvents: unknown[] = [];
  const auditBackend = new ScmeOperationalAuditBackend({
    enqueueDurableAudit: async ev => {
      durableEvents.push(ev);
    },
    remoteAuditSinkUrl: 'https://unified-backend.internal/api/v1/internal/scme-audit',
    oidcTokenProvider: {
      getIdentityToken: async () => 'header.payload.signature'
    },
    fetchImpl: async (_input, init) => {
      if (failRemote) {
        return new Response('unavailable', { status: 503 });
      }
      deliveredEvents.push(JSON.parse(String(init?.body || '{}')));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
  });

  await auditBackend.logPlatformActionAsync({
    actor: 'admin@curriculum.ng',
    actorRole: 'SUPER_ADMIN',
    action: 'SCME_CREDENTIAL_REGISTERED',
    target: 'cred-1',
    result: 'SUCCESS',
    details: 'Registered test credential'
  });

  assert.equal(durableEvents.length, 1);
  assert.equal(auditBackend.getSinkHealth().remoteForwardFailures, 1);
  assert.equal(auditBackend.getSinkHealth().pendingRetryQueueDepth, 1);

  failRemote = false;
  const retryResult = await auditBackend.retryPendingRemoteForwards();
  assert.equal(retryResult.delivered, 1);
  assert.equal(retryResult.remaining, 0);
  assert.equal(deliveredEvents.length, 1);
  assert.equal(auditBackend.verifyLedgerIntegrity().isValid, true);
});

// =========================================================================
// 5. UNIFIED BACKEND MODE MUTUAL EXCLUSIVITY & OIDC METADATA CLIENT TESTS
// =========================================================================
test('Option A Mode & OIDC Client: enforces mutual exclusivity between proxy and embedded mode and requests exact audience tokens', async () => {
  // Mutual exclusivity guard prevents split-brain dual SCME instances
  assert.throws(
    () =>
      resolveUnifiedBackendScmeMode({
        NODE_ENV: 'production',
        SCME_SERVICE_URL: TEST_AUDIENCE,
        SCME_EMBEDDED_FALLBACK_ENABLED: 'true'
      }),
    /mutually exclusive/i
  );

  // Remote proxy selected when SCME_SERVICE_URL configured
  const remoteMode = resolveUnifiedBackendScmeMode({
    NODE_ENV: 'production',
    SCME_SERVICE_URL: TEST_AUDIENCE
  });
  assert.equal(remoteMode.mode, 'remote_proxy');
  assert.equal(remoteMode.serviceAudience, TEST_AUDIENCE);

  // Production without SCME_SERVICE_URL and without explicit rollback fails closed
  const unconfigured = resolveUnifiedBackendScmeMode({ NODE_ENV: 'production' });
  assert.equal(unconfigured.mode, 'unconfigured_fail_closed');

  // GoogleOidcIdentityTokenClient requests exact audience with Metadata-Flavor: Google and caches token
  const requestedUrls: string[] = [];
  const fakePayload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
  const fakeJwt = `eyJhbGciOiJSUzI1NiJ9.${fakePayload}.fakesig`;

  const client = new GoogleOidcIdentityTokenClient(async (input, init) => {
    const url = String(input);
    requestedUrls.push(url);
    assert.equal((init?.headers as Record<string, string>)['Metadata-Flavor'], 'Google');
    return new Response(fakeJwt, { status: 200 });
  });

  const t1 = await client.getIdentityToken(TEST_AUDIENCE);
  const t2 = await client.getIdentityToken(TEST_AUDIENCE);
  assert.equal(t1, fakeJwt);
  assert.equal(t2, fakeJwt);
  assert.equal(requestedUrls.length, 1);
  assert.ok(requestedUrls[0].includes(`audience=${encodeURIComponent(TEST_AUDIENCE)}&format=full`));
});

// =========================================================================
// 6. SIGNED PRINCIPAL CONTEXT CRYPTOGRAPHIC BINDING TESTS
// =========================================================================
test('Option A Principal Binding: rejects tampered, expired, wrong-method, wrong-path, and wrong-caller-SA forwarded contexts', () => {
  const principal = makePlatformAdmin();
  const signed = signForwardedPrincipalContext({
    principal,
    method: 'GET',
    path: '/api/v1/scme/dashboard',
    callerServiceAccount: TEST_BACKEND_SA,
    correlationId: 'corr-bind-1',
    signingSecret: TEST_SIGNING_SECRET
  });

  const verified = verifyForwardedPrincipalContext({
    headerValue: signed,
    expectedMethod: 'GET',
    expectedPath: '/api/v1/scme/dashboard',
    verifiedCallerEmail: TEST_BACKEND_SA,
    signingSecret: TEST_SIGNING_SECRET
  });
  assert.equal(verified.actorId, principal.actorId);
  assert.equal(verified.principalType, 'platform_admin');

  // Tampered signature rejected
  const tampered = `${signed.slice(0, -4)}AAAA`;
  assert.throws(
    () =>
      verifyForwardedPrincipalContext({
        headerValue: tampered,
        expectedMethod: 'GET',
        expectedPath: '/api/v1/scme/dashboard',
        verifiedCallerEmail: TEST_BACKEND_SA,
        signingSecret: TEST_SIGNING_SECRET
      }),
    /Invalid signature/i
  );

  // Wrong method rejected
  assert.throws(
    () =>
      verifyForwardedPrincipalContext({
        headerValue: signed,
        expectedMethod: 'POST',
        expectedPath: '/api/v1/scme/dashboard',
        verifiedCallerEmail: TEST_BACKEND_SA,
        signingSecret: TEST_SIGNING_SECRET
      }),
    /HTTP method mismatch/i
  );

  // Wrong path rejected
  assert.throws(
    () =>
      verifyForwardedPrincipalContext({
        headerValue: signed,
        expectedMethod: 'GET',
        expectedPath: '/api/v1/scme/credentials',
        verifiedCallerEmail: TEST_BACKEND_SA,
        signingSecret: TEST_SIGNING_SECRET
      }),
    /path mismatch/i
  );

  // Wrong caller service account rejected
  assert.throws(
    () =>
      verifyForwardedPrincipalContext({
        headerValue: signed,
        expectedMethod: 'GET',
        expectedPath: '/api/v1/scme/dashboard',
        verifiedCallerEmail: TEST_FRONTEND_SA,
        signingSecret: TEST_SIGNING_SECRET
      }),
    /does not match verified OIDC identity/i
  );

  // Expired context rejected
  const expired = signForwardedPrincipalContext({
    principal,
    method: 'GET',
    path: '/api/v1/scme/dashboard',
    callerServiceAccount: TEST_BACKEND_SA,
    correlationId: 'corr-bind-exp',
    signingSecret: TEST_SIGNING_SECRET,
    ttlSeconds: 10,
    nowMs: Date.now() - 120_000
  });
  assert.throws(
    () =>
      verifyForwardedPrincipalContext({
        headerValue: expired,
        expectedMethod: 'GET',
        expectedPath: '/api/v1/scme/dashboard',
        verifiedCallerEmail: TEST_BACKEND_SA,
        signingSecret: TEST_SIGNING_SECRET
      }),
    /expired/i
  );
});

// =========================================================================
// 7. FULL END-TO-END STANDALONE SCME + UNIFIED BACKEND PROXY + LIFECYCLE TESTS
// =========================================================================
test('Option A End-to-End: standalone /readyz gating, OIDC caller enforcement, Unified Backend proxy flow, anti-spoofing, and graceful shutdown', async () => {
  const prevAuditBackend = TamperEvidentAuditService.getServerBackend?.() ?? null;
  const kmsClient = new InMemoryKmsCryptoClient();
  kmsClient.registerKey(TEST_KMS_RESOURCE, 1);
  const secretManager = new InMemoryScmeSecretManagerAdapter(TEST_PROJECT);
  const pgServer = new DurablePgTestServer();
  const pgPort = await pgServer.start();
  const pgPool = new RemoteDurablePgPool(pgPort);

  const validTokens = new Map<string, GoogleServiceIdentity>([
    [
      'valid-backend-oidc-token',
      {
        email: TEST_BACKEND_SA,
        subject: 'sub-backend-runtime',
        audience: TEST_AUDIENCE
      }
    ],
    [
      'frontend-sa-oidc-token',
      {
        email: TEST_FRONTEND_SA,
        subject: 'sub-frontend-runtime',
        audience: TEST_AUDIENCE
      }
    ]
  ]);

  const verifyServiceToken = async (
    token: string,
    expectedAudience: string
  ): Promise<GoogleServiceIdentity | undefined> => {
    const identity = validTokens.get(token);
    if (!identity || identity.audience !== expectedAudience) return undefined;
    return identity;
  };

  // Boot standalone SCME with deferred initialization first to verify pre-hydration fail-closed behavior
  const scmeRuntime = await createStandaloneScmeRuntime({
    env: makeValidProdScmeEnv(),
    strictProduction: true,
    kmsClient,
    secretManager,
    getPool: () => pgPool,
    verifyServiceToken,
    deferInitialization: true
  });

  const scmeServer = await startTempServer(scmeRuntime.app);

  // Mount Unified Backend SCME proxy pointing to standalone SCME
  let activeAdminPrincipal: VerifiedPlatformPrincipal | null = makePlatformAdmin();
  const backendApp = express();
  backendApp.use(express.json());
  backendApp.use(
    '/api/v1/scme',
    createScmeBackendProxyRouter({
      serviceUrl: scmeServer.baseUrl,
      serviceAudience: TEST_AUDIENCE,
      callerServiceAccount: TEST_BACKEND_SA,
      signingSecret: TEST_SIGNING_SECRET,
      authorizationMiddleware: makeMockAuthMiddleware(() => activeAdminPrincipal),
      oidcTokenProvider: {
        getIdentityToken: async aud => {
          assert.equal(aud, TEST_AUDIENCE);
          return 'valid-backend-oidc-token';
        }
      },
      env: { NODE_ENV: 'test' }
    })
  );
  const backendServer = await startTempServer(backendApp);

  try {
    // 1. Before initialization: /api/v1/scme/health is 200 alive, /readyz is 503 not_ready (zero sensitive leakage)
    const preHealth = await fetch(`${scmeServer.baseUrl}/api/v1/scme/health`);
    assert.equal(preHealth.status, 200);
    const preReady = await fetch(`${scmeServer.baseUrl}/readyz`);
    assert.equal(preReady.status, 503);
    const preReadyText = await preReady.text();
    assert.equal(preReadyText.includes(TEST_PROJECT), false);
    assert.equal(preReadyText.includes('postgresql://'), false);
    assert.equal(preReadyText.includes(TEST_SIGNING_SECRET), false);

    // Operational calls before initialization fail closed with 503 SCME_NOT_INITIALIZED
    const preOp = await fetch(`${scmeServer.baseUrl}/api/v1/scme/dashboard`, {
      headers: { 'X-Serverless-Authorization': 'Bearer valid-backend-oidc-token' }
    });
    assert.equal(preOp.status, 503);

    // 2. Complete hydration/initialization -> /readyz becomes 200 ready
    await scmeRuntime.initialize();
    const postReady = await fetch(`${scmeServer.baseUrl}/readyz`);
    assert.equal(postReady.status, 200);
    const postReadyJson = (await postReady.json()) as { ready: boolean; status: string };
    assert.equal(postReadyJson.ready, true);
    assert.equal(postReadyJson.status, 'ready');

    // 3. Direct SCME security boundary tests
    // 3a. Missing OIDC token rejected (401)
    const noOidc = await fetch(`${scmeServer.baseUrl}/api/v1/scme/dashboard`);
    assert.equal(noOidc.status, 401);

    // 3b. Invalid/forged OIDC token rejected (401)
    const badOidc = await fetch(`${scmeServer.baseUrl}/api/v1/scme/dashboard`, {
      headers: { 'X-Serverless-Authorization': 'Bearer forged-token' }
    });
    assert.equal(badOidc.status, 401);

    // 3c. Unauthorized caller service account (frontend SA) rejected (403 SCME_CALLER_UNAUTHORIZED)
    const frontendCaller = await fetch(`${scmeServer.baseUrl}/api/v1/scme/dashboard`, {
      headers: { 'X-Serverless-Authorization': 'Bearer frontend-sa-oidc-token' }
    });
    assert.equal(frontendCaller.status, 403);
    const frontendBody = (await frontendCaller.json()) as { errorCode: string };
    assert.equal(frontendBody.errorCode, 'SCME_CALLER_UNAUTHORIZED');

    // 3d. Valid backend-runtime OIDC token ALONE (even with spoofed x-user-role header) CANNOT execute human admin routes!
    const oidcAlone = await fetch(`${scmeServer.baseUrl}/api/v1/scme/dashboard`, {
      headers: {
        'X-Serverless-Authorization': 'Bearer valid-backend-oidc-token',
        'x-user-role': 'SUPER_ADMIN',
        'x-actor-id': 'spoofed-admin@evil.test'
      }
    });
    assert.ok(oidcAlone.status === 401 || oidcAlone.status === 403, `Expected 401 or 403, got ${oidcAlone.status}`);
    const oidcAloneBody = (await oidcAlone.json()) as { success?: boolean };
    assert.notEqual(oidcAloneBody.success, true);

    // 3e. Workload identity spoofing on /access/authorize rejected (403)
    const spoofedWorkload = await fetch(`${scmeServer.baseUrl}/api/v1/scme/access/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Serverless-Authorization': 'Bearer valid-backend-oidc-token'
      },
      body: JSON.stringify({
        credentialId: 'cred-123',
        consumingService: 'unified-backend',
        workloadIdentity: 'other-service@curious-subject-477114-e4.iam.gserviceaccount.com',
        purpose: 'spoof test'
      })
    });
    assert.equal(spoofedWorkload.status, 403);

    // 4. End-to-end Unified Backend proxy -> standalone curriculum-scme
    // 4a. Authorized platform admin succeeds via proxy
    const proxiedDashboard = await fetch(`${backendServer.baseUrl}/api/v1/scme/dashboard`);
    assert.equal(proxiedDashboard.status, 200);
    const dashboardJson = (await proxiedDashboard.json()) as { success: boolean; data: { totalCredentials: number } };
    assert.equal(dashboardJson.success, true);
    assert.equal(typeof dashboardJson.data.totalCredentials, 'number');

    const proxiedReadiness = await fetch(`${backendServer.baseUrl}/api/v1/scme/readiness`);
    assert.equal(proxiedReadiness.status, 200);
    const readinessJson = (await proxiedReadiness.json()) as {
      success: boolean;
      data: { service: string; components: { cloudKms: { status: string } } };
    };
    assert.equal(readinessJson.success, true);
    assert.equal(readinessJson.data.service, 'curriculum-scme');
    assert.equal(readinessJson.data.components.cloudKms.status, 'ready');

    // 4b. Unauthenticated human user blocked at proxy (401)
    activeAdminPrincipal = null;
    const unauthProxy = await fetch(`${backendServer.baseUrl}/api/v1/scme/dashboard`);
    assert.equal(unauthProxy.status, 401);

    // 4c. Under-privileged platform admin blocked at proxy (403)
    activeAdminPrincipal = makePlatformAdmin([PLATFORM_PERMISSIONS.scmeDashboardRead]);
    const forbiddenProxy = await fetch(`${backendServer.baseUrl}/api/v1/scme/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(forbiddenProxy.status, 403);

    // 4d. Browser/frontend calls to /access/authorize blocked at Unified Backend gateway (403)
    activeAdminPrincipal = makePlatformAdmin();
    const blockedWorkloadGateway = await fetch(`${backendServer.baseUrl}/api/v1/scme/access/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credentialId: 'cred-1' })
    });
    assert.equal(blockedWorkloadGateway.status, 403);
    const blockedWorkloadJson = (await blockedWorkloadGateway.json()) as { errorCode: string };
    assert.equal(blockedWorkloadJson.errorCode, 'SCME_INTERNAL_WORKLOAD_ONLY');

    // 5. Graceful shutdown drains outbox, flips /readyz -> 503, and rejects new operational requests
    const drain = await scmeRuntime.shutdown(5000);
    assert.equal(drain.drained, true);
    assert.equal(scmeRuntime.isShuttingDown(), true);

    const shuttingDownReady = await fetch(`${scmeServer.baseUrl}/readyz`);
    assert.equal(shuttingDownReady.status, 503);

    const shuttingDownOp = await fetch(`${scmeServer.baseUrl}/api/v1/scme/dashboard`, {
      headers: {
        'X-Serverless-Authorization': 'Bearer valid-backend-oidc-token',
        [SCME_PRINCIPAL_CONTEXT_HEADER]: signForwardedPrincipalContext({
          principal: makePlatformAdmin(),
          method: 'GET',
          path: '/api/v1/scme/dashboard',
          callerServiceAccount: TEST_BACKEND_SA,
          correlationId: 'corr-shutting-down',
          signingSecret: TEST_SIGNING_SECRET
        })
      }
    });
    assert.equal(shuttingDownOp.status, 503);

    // 6. Upstream unavailable on proxy returns safe 503 without leaking internal SCME URL
    await stopTempServer(scmeServer.server);
    const upstreamDown = await fetch(`${backendServer.baseUrl}/api/v1/scme/dashboard`);
    assert.equal(upstreamDown.status, 503);
    const upstreamDownText = await upstreamDown.text();
    assert.equal(upstreamDownText.includes('127.0.0.1'), false);
    assert.equal(upstreamDownText.includes('SCME_UPSTREAM_UNAVAILABLE'), true);
  } finally {
    await stopTempServer(backendServer.server);
    try {
      await stopTempServer(scmeServer.server);
    } catch {
      // Already closed above
    }
    await pgPool.end();
    await pgServer.stop();
    TamperEvidentAuditService.setServerBackend(prevAuditBackend);
  }
});

// =========================================================================
// 8. STATIC PACKAGING, MANIFEST, WORKFLOW, & REGISTRY RECONCILIATION TESTS
// =========================================================================
test('Option A Deployment Artifacts: Dockerfile, Cloud Run manifest, CI/CD workflow, and IAM registry satisfy all standalone security invariants', () => {
  const root = process.cwd();
  const dockerfile = fs.readFileSync(path.join(root, 'apps/scme/Dockerfile'), 'utf8');
  const manifest = fs.readFileSync(path.join(root, 'deploy/cloud-run/curriculum-scme-service.yaml'), 'utf8');
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/deploy-curriculum-scme.yml'), 'utf8');
  const iamMatrix = fs.readFileSync(path.join(root, 'docs/infrastructure/IAM_PERMISSION_MATRIX.md'), 'utf8');
  const iamRegistry = fs.readFileSync(path.join(root, 'server/csiime/iamSpecificationRegistry.ts'), 'utf8');

  // Dockerfile builds ONLY dist/scme/server.cjs, non-root node user, zero frontend assets
  assert.match(dockerfile, /npm run build:scme/);
  assert.match(dockerfile, /dist\/scme\/server\.cjs/);
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /EXPOSE 8080/);
  assert.doesNotMatch(dockerfile, /vite build/);

  // Manifest enforces internal ingress, scme-runtime, Supabase PG, PG_POOL_MAX=3, KMS key, CONTROL_PLANE_SECRET, /readyz
  assert.match(manifest, /run\.googleapis\.com\/ingress:\s*internal/);
  assert.match(manifest, /serviceAccountName:\s*scme-runtime@curious-subject-477114-e4\.iam\.gserviceaccount\.com/);
  assert.match(manifest, /curriculum-registry\/curriculum-scme@sha256:/);
  assert.match(manifest, /value:\s*"supabase_postgres"/);
  assert.match(manifest, /value:\s*"supavisor_transaction"/);
  assert.match(manifest, /value:\s*"verify-full"/);
  assert.match(manifest, /name:\s*PG_POOL_MAX[\s\S]*?value:\s*"3"/);
  assert.match(manifest, /curriculum-scme-master-key/);
  assert.match(manifest, /name:\s*CONTROL_PLANE_SECRET/);
  assert.match(manifest, /path:\s*\/readyz/);
  assert.doesNotMatch(manifest, /cloudsql-instances/);
  assert.doesNotMatch(manifest, /MIGRATION_DATABASE_URL/);
  assert.doesNotMatch(manifest, /AUDIT_SIGNING_KMS_KEY_VERSION/);
  assert.doesNotMatch(manifest, /AUDIT_CHAIN_SECRET/);

  // Workflow enforces internal ingress, keyless WIF, PG 17 test job, and canonical registry
  assert.match(workflow, /--ingress=internal/);
  assert.match(workflow, /--no-allow-unauthenticated/);
  assert.match(workflow, /curriculum-registry\/curriculum-scme/);
  assert.match(workflow, /postgres:17-alpine/);
  assert.equal(workflow.includes('\t'), false);

  // Artifact Registry discrepancy reconciled everywhere (zero remaining curriculum-images)
  assert.equal(iamMatrix.includes('curriculum-images'), false);
  assert.equal(iamRegistry.includes('curriculum-images'), false);
  assert.equal(iamMatrix.includes('curriculum-registry'), true);
  assert.equal(iamRegistry.includes('curriculum-registry'), true);
});
