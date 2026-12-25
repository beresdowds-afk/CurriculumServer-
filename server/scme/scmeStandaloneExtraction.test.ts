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
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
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
  buildScmePiamApprovalSigningEnvelope,
  computeScmeEvidenceBundleHash,
  evaluateScmeCommissioningGate,
  type ScmePiamApprovalRecord
} from './scmeCommissioningGate';
import {
  CANONICAL_GCP_PROJECT_ID,
  CANONICAL_GCP_PROJECT_NUMBER,
  StaticTrustedEvidenceIssuerRegistry,
  buildEvidenceSigningEnvelope,
  computeEvidencePayloadHash,
  type AuthenticatedReadinessEvidence
} from '../verification/readinessEvidenceContract';
import { assertNotReservedScmeDatabaseResource } from '../tenantDatabaseProvisioner';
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
    DATABASE_PROVIDER: 'cloud_sql_postgres',
    DATABASE_POOL_MODE: 'direct',
    SCME_DATABASE_NAME: 'curriculum_scme',
    CLOUD_SQL_CONNECTION_NAME: `${TEST_PROJECT}:${TEST_REGION}:curriculum-scme-postgres`,
    PGSSLMODE: 'verify-full',
    PG_POOL_MAX: '3',
    DATABASE_URL: `postgresql://scme_runtime_user:StrongRuntimePass!@10.88.0.10:5432/curriculum_scme?sslmode=verify-full`,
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
// 1. DEDICATED CLOUD SQL POSTGRESQL 17 POLICY TESTS (ZERO SUPABASE FALLBACK)
// =========================================================================
test('Dedicated Cloud SQL Database: validates curriculum_scme on Cloud SQL PG17, verify-full TLS / Unix socket, PG_POOL_MAX<=3, and unconditionally rejects Supabase fallback, shared/school DB collisions, & migration credentials', () => {
  const validTcp = validateScmeDatabaseEnvironment(makeValidProdScmeEnv(), { strictProduction: true });
  assert.equal(validTcp.provider, 'cloud_sql_postgres');
  assert.equal(validTcp.poolMode, 'direct');
  assert.equal(validTcp.databaseName, 'curriculum_scme');
  assert.equal(validTcp.runtimeUser, 'scme_runtime_user');
  assert.equal(validTcp.transportMode, 'private_encrypted_tcp');
  assert.equal(validTcp.sslMode, 'verify-full');
  assert.equal(validTcp.poolMax, 3);
  assert.equal(validTcp.connectionBudget.requiredConnections, 18);
  assert.equal(validTcp.connectionBudget.valid, true);

  // Cloud SQL Unix socket path is also valid when matching CLOUD_SQL_CONNECTION_NAME
  const validSocket = validateScmeDatabaseEnvironment(
    makeValidProdScmeEnv({
      DATABASE_URL: `postgresql://scme_runtime_user:StrongRuntimePass!@localhost/curriculum_scme?host=/cloudsql/${TEST_PROJECT}:${TEST_REGION}:curriculum-scme-postgres`
    }),
    { strictProduction: true }
  );
  assert.equal(validSocket.transportMode, 'cloud_sql_unix_socket');
  assert.equal(validSocket.cloudSqlConnectionName, `${TEST_PROJECT}:${TEST_REGION}:curriculum-scme-postgres`);

  // Unconditionally reject Supabase provider, Supavisor pooling, and Supabase hosts (ZERO Supabase fallback)
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({ DATABASE_PROVIDER: 'supabase_postgres' }),
        { strictProduction: true }
      ),
    /cloud_sql_postgres/i
  );
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({ DATABASE_POOL_MODE: 'supavisor_transaction' }),
        { strictProduction: true }
      ),
    /DATABASE_POOL_MODE=direct/i
  );
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({
          DATABASE_URL:
            'postgresql://scme_runtime_user:StrongRuntimePass!@aws-0-eu-west-1.pooler.supabase.com:6543/curriculum_scme?sslmode=verify-full'
        }),
        { strictProduction: true }
      ),
    /Supabase or Supavisor/i
  );

  // Reject shared platform DB names and standalone school DB names
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({
          DATABASE_URL: 'postgresql://scme_runtime_user:StrongRuntimePass!@10.88.0.10:5432/postgres?sslmode=verify-full'
        }),
        { strictProduction: true }
      ),
    /shared\/default database/i
  );
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({
          DATABASE_URL: 'postgresql://scme_runtime_user:StrongRuntimePass!@10.88.0.10:5432/tenant_school_01?sslmode=verify-full'
        }),
        { strictProduction: true }
      ),
    /standalone school-instance/i
  );

  // Reject migration credentials, central Supabase runtime user, or privileged DB users
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({
          MIGRATION_DATABASE_URL: 'postgresql://scme_migrator:secret@10.88.0.10:5432/curriculum_scme'
        }),
        { strictProduction: true }
      ),
    /MIGRATION_DATABASE_URL/i
  );
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({
          DATABASE_URL: 'postgresql://postgres:secret@10.88.0.10:5432/curriculum_scme?sslmode=verify-full'
        }),
        { strictProduction: true }
      ),
    /scme_runtime_user/i
  );
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({
          DATABASE_URL: 'postgresql://curriculum_runtime:secret@10.88.0.10:5432/curriculum_scme?sslmode=verify-full'
        }),
        { strictProduction: true }
      ),
    /scme_runtime_user/i
  );

  // Reject missing Cloud SQL instance connection name, weak TLS over TCP, and excessive pool size
  assert.throws(
    () =>
      validateScmeDatabaseEnvironment(
        makeValidProdScmeEnv({ CLOUD_SQL_CONNECTION_NAME: '' }),
        { strictProduction: true }
      ),
    /CLOUD_SQL_CONNECTION_NAME/i
  );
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
// 8. STATIC PACKAGING, MANIFEST, CLOUD BUILD, 15-POINT GATE & SEPARATION TESTS
// =========================================================================
test('Option A Deployment Artifacts: Dockerfile, Cloud Run manifest, Cloud Build pipeline (GitHub Actions retired), and IAM registry satisfy all standalone security invariants', () => {
  const root = process.cwd();
  const dockerfile = fs.readFileSync(path.join(root, 'apps/scme/Dockerfile'), 'utf8');
  const manifest = fs.readFileSync(path.join(root, 'deploy/cloud-run/curriculum-scme-service.yaml'), 'utf8');
  const cloudBuildPipeline = fs.readFileSync(path.join(root, 'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml'), 'utf8');
  const iamMatrix = fs.readFileSync(path.join(root, 'docs/infrastructure/IAM_PERMISSION_MATRIX.md'), 'utf8');
  const iamRegistry = fs.readFileSync(path.join(root, 'server/csiime/iamSpecificationRegistry.ts'), 'utf8');

  // Legacy GitHub Actions workflow MUST be deleted (Cloud Build is sole CI/CD authority)
  assert.equal(fs.existsSync(path.join(root, '.github/workflows/deploy-curriculum-scme.yml')), false);

  // Dockerfile builds ONLY dist/scme/server.cjs, non-root node user, zero frontend assets
  assert.match(dockerfile, /npm run build:scme/);
  assert.match(dockerfile, /dist\/scme\/server\.cjs/);
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /EXPOSE 8080/);
  assert.doesNotMatch(dockerfile, /vite build/);

  // Manifest enforces internal ingress, scme-runtime, dedicated Cloud SQL PG17 curriculum_scme, PG_POOL_MAX=3, KMS key, CONTROL_PLANE_SECRET, /readyz, ZERO Supabase fallback
  assert.match(manifest, /run\.googleapis\.com\/ingress:\s*internal/);
  assert.match(manifest, /run\.googleapis\.com\/cloudsql-instances:/);
  assert.match(manifest, /serviceAccountName:\s*scme-runtime@curious-subject-477114-e4\.iam\.gserviceaccount\.com/);
  assert.match(manifest, /curriculum-registry\/curriculum-scme@sha256:/);
  assert.match(manifest, /value:\s*"cloud_sql_postgres"/);
  assert.match(manifest, /value:\s*"direct"/);
  assert.match(manifest, /name:\s*SCME_DATABASE_NAME[\s\S]*?value:\s*"curriculum_scme"/);
  assert.match(manifest, /value:\s*"verify-full"/);
  assert.match(manifest, /name:\s*PG_POOL_MAX[\s\S]*?value:\s*"3"/);
  assert.match(manifest, /name:\s*curriculum-scme-postgres-runtime-url/);
  assert.match(manifest, /curriculum-scme-master-key/);
  assert.match(manifest, /name:\s*CONTROL_PLANE_SECRET/);
  assert.match(manifest, /path:\s*\/readyz/);
  assert.doesNotMatch(manifest, /supabase_postgres/);
  assert.doesNotMatch(manifest, /supavisor_transaction/);
  assert.doesNotMatch(manifest, /curriculum-postgres-runtime-url/);
  assert.doesNotMatch(manifest, /MIGRATION_DATABASE_URL/);
  assert.doesNotMatch(manifest, /AUDIT_SIGNING_KMS_KEY_VERSION/);
  assert.doesNotMatch(manifest, /AUDIT_CHAIN_SECRET/);

  // Cloud Build pipeline enforces internal ingress, --no-allow-unauthenticated, PG 17 test job, sole CI/CD gate, 15-point commissioning gate, and canonical registry
  assert.match(cloudBuildPipeline, /--ingress=internal/);
  assert.match(cloudBuildPipeline, /--no-allow-unauthenticated/);
  assert.match(cloudBuildPipeline, /curriculum-registry/);
  assert.match(cloudBuildPipeline, /postgres:17-alpine/);
  assert.match(cloudBuildPipeline, /verify:cicd-authority/);
  assert.match(cloudBuildPipeline, /scmeCommissioningGate\.ts/);
  assert.match(cloudBuildPipeline, /DATABASE_URL:curriculum-scme-postgres-runtime-url/);
  assert.equal(cloudBuildPipeline.includes('\t'), false);

  // Artifact Registry discrepancy reconciled everywhere (zero remaining curriculum-images)
  assert.equal(iamMatrix.includes('curriculum-images'), false);
  assert.equal(iamRegistry.includes('curriculum-images'), false);
  assert.equal(iamMatrix.includes('curriculum-registry'), true);
  assert.equal(iamRegistry.includes('curriculum-registry'), true);
});

test('15-Point Fail-Closed SCME Commissioning Gate: rejects untrusted booleans and passes only with cryptographically authenticated evidence + verified PIAM approval', () => {
  // Default unapproved environment MUST fail closed
  const blocked = evaluateScmeCommissioningGate({ env: {} });
  assert.equal(blocked.totalChecks, 15);
  assert.equal(blocked.passed, false);
  assert.equal(blocked.status, 'NOT_COMMISSIONED_BLOCKED');
  assert.equal(blocked.controlToGroupMapping.length, 15);
  assert.equal(blocked.groupedCriteriaSummary.length, 9);
  assert.ok(blocked.blockedReasons.some((r) => r.includes('GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL')));
  assert.ok(blocked.blockedReasons.some((r) => r.includes('GATE_01_DEDICATED_CLOUD_SQL_DB_ON_EXISTING_SHARED_CORE')));

  // Static repository checks (Gates 3, 4, 11, 12, 14) MUST already pass structurally against the hardened repo
  for (const staticGateId of [
    'GATE_03_ZERO_SUPABASE_FALLBACK',
    'GATE_04_STANDALONE_SCHOOL_DB_SEPARATION_GUARD',
    'GATE_11_PIAM_AND_AUDIT_SEPARATION_OF_DUTIES',
    'GATE_12_SHARED_CORE_CONNECTION_POOL_BUDGET',
    'GATE_14_SAFE_READYZ_AND_GRACEFUL_SHUTDOWN'
  ]) {
    const check = blocked.checks.find((c) => c.id === staticGateId);
    assert.equal(check?.passed, true, `${staticGateId} must pass structurally against the hardened repository`);
    assert.equal(check?.evidenceClassification, 'STRUCTURALLY_VALIDATED');
  }

  // Legacy caller booleans & bare approval string MUST fail closed (never trusted!)
  const forgedBooleans = evaluateScmeCommissioningGate({
    env: { SCME_COMMISSIONING_APPROVED: 'true' },
    liveEvidence: {
      dedicatedCloudSqlDbProvisionedOnExistingSharedCore: true,
      dedicatedNonOwnerScmeRoleVerified: true,
      dedicatedSecretManagerDbSecretsBound: true,
      vaultAndControlPlaneSecretsBound: true,
      kmsKeyAndRuntimeIamVerified: true,
      scmeSchemaMigrationsApplied: true,
      liveInternalIngressAndZeroPublicIamVerified: true,
      oidcInvokerBindingVerified: true,
      tenantCredentialIsolationTestsPassed: true,
      humanCommissioningApproved: true,
      humanApprovalRef: 'CAB-SCME-2026-001'
    }
  });
  assert.equal(forgedBooleans.passed, false);
  assert.equal(forgedBooleans.status, 'NOT_COMMISSIONED_BLOCKED');
  assert.ok(forgedBooleans.securityViolations.length >= 2);

  // Ephemeral Ed25519 keys generated strictly inside test to verify genuine cryptographic flow
  const verifierKeys = crypto.generateKeyPairSync('ed25519');
  const piamKeys = crypto.generateKeyPairSync('ed25519');
  const now = new Date('2026-12-23T12:00:00.000Z');
  const executionId = 'exec-scme-commissioning-001';

  const registry = new StaticTrustedEvidenceIssuerRegistry([
    {
      keyId: 'scme-verifier-key-1',
      issuer: 'SCME_VERIFIER',
      authenticatedIssuerId: 'scme-verifier@curious-subject-477114-e4.iam.gserviceaccount.com',
      algorithm: 'ed25519',
      verificationKey: verifierKeys.publicKey,
      active: true
    },
    {
      keyId: 'piam-signing-key-1',
      issuer: 'PIAM',
      authenticatedIssuerId: 'piam-authority@curious-subject-477114-e4.iam.gserviceaccount.com',
      algorithm: 'ed25519',
      verificationKey: piamKeys.publicKey,
      active: true
    }
  ]);

  const liveSpecs: Array<[string, string, string]> = [
    ['GATE_01_DEDICATED_CLOUD_SQL_DB_ON_EXISTING_SHARED_CORE', 'cloud_sql_database', 'projects/curious-subject-477114-e4/instances/curriculum-core/databases/curriculum_scme'],
    ['GATE_02_DEDICATED_NON_OWNER_SCME_ROLE', 'cloud_sql_role', 'scme_runtime_user'],
    ['GATE_05_DEDICATED_SECRET_MANAGER_DB_SECRETS', 'secret_manager_access', 'projects/curious-subject-477114-e4/secrets/curriculum-scme-postgres-runtime-url'],
    ['GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS', 'secret_manager_access', 'projects/curious-subject-477114-e4/secrets/curriculum-control-plane-secret'],
    ['GATE_07_CLOUD_KMS_KEY_AND_RUNTIME_IAM', 'cloud_kms_key', 'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme/cryptoKeys/scme-master'],
    ['GATE_08_SCME_SCHEMA_MIGRATIONS_APPLIED', 'scme_schema_migration', 'curriculum_scme'],
    ['GATE_09_INTERNAL_INGRESS_AND_ZERO_PUBLIC_IAM', 'cloud_run_service', 'projects/curious-subject-477114-e4/locations/europe-west1/services/curriculum-scme'],
    ['GATE_10_OIDC_INVOKER_BINDING_BACKEND_ONLY', 'cloud_run_iam_policy', 'projects/curious-subject-477114-e4/locations/europe-west1/services/curriculum-scme'],
    ['GATE_13_TENANT_CREDENTIAL_ISOLATION_TESTS_PASSED', 'scme_tenant_isolation_test', 'curriculum-scme']
  ];

  const store = new Map<string, AuthenticatedReadinessEvidence>();
  const evidenceByGate: Record<string, { evidenceId: string }> = {};
  const verifiedIds: string[] = [];

  for (const [gateId, resourceType, resourceIdentity] of liveSpecs) {
    const evidenceId = `ev-${gateId.toLowerCase()}`;
    const payload = { gateId, resourceIdentity, verifiedLive: true };
    const base: Omit<AuthenticatedReadinessEvidence, 'signature'> = {
      schemaVersion: '1.0',
      evidenceId,
      issuer: 'SCME_VERIFIER',
      authenticatedIssuerId: 'scme-verifier@curious-subject-477114-e4.iam.gserviceaccount.com',
      authorizedVerifierId: 'cloud-build-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
      gcpProjectId: CANONICAL_GCP_PROJECT_ID,
      gcpProjectNumber: CANONICAL_GCP_PROJECT_NUMBER,
      region: 'europe-west1',
      resourceIdentity,
      resourceType,
      gateId,
      collectedAt: '2026-12-23T11:55:00.000Z',
      validFrom: '2026-12-23T11:50:00.000Z',
      expiresAt: '2026-12-24T12:00:00.000Z',
      authorizationContext: {
        authorizationRef: 'PIAM-AUTH-2026-SCME-01',
        authority: 'PIAM',
        executionMode: 'COMMISSIONING_VERIFICATION',
        scope: 'curriculum-scme:commissioning'
      },
      executionId,
      evidenceSource: {
        sourceType: 'TRUSTED_EVIDENCE_STORE',
        sourceUri: `gs://curious-subject-477114-e4-evidence/${evidenceId}.json`,
        retrievedAt: '2026-12-23T11:56:00.000Z'
      },
      payload,
      payloadSha256: computeEvidencePayloadHash(payload),
      verificationStatus: 'VERIFIED',
      revocationStatus: 'ACTIVE',
      ledgerCorrelationRef: `ledger-${evidenceId}`
    };
    const sig = crypto.sign(null, Buffer.from(buildEvidenceSigningEnvelope(base), 'utf8'), verifierKeys.privateKey).toString('base64');
    store.set(evidenceId, { ...base, signature: { algorithm: 'ed25519', keyId: 'scme-verifier-key-1', value: sig } });
    evidenceByGate[gateId] = { evidenceId };
    verifiedIds.push(evidenceId);
  }

  const bundleHash = computeScmeEvidenceBundleHash(verifiedIds);
  const approvalBase: Omit<ScmePiamApprovalRecord, 'signature'> = {
    schemaVersion: '1.0',
    approvalId: 'PIAM-SCME-APP-2026-001',
    issuer: 'PIAM',
    authenticatedIssuerId: 'piam-authority@curious-subject-477114-e4.iam.gserviceaccount.com',
    operation: 'scme.commissioning.approve',
    targetService: 'curriculum-scme',
    gcpProjectId: CANONICAL_GCP_PROJECT_ID,
    gcpProjectNumber: CANONICAL_GCP_PROJECT_NUMBER,
    requesterIdentity: 'platform-engineer@curriculum.example',
    approverIdentity: 'security-architect@curriculum.example',
    approverAuthorityRole: 'PRINCIPAL_SECURITY_ARCHITECT',
    status: 'ACTIVE',
    approvedAt: '2026-12-23T11:58:00.000Z',
    validFrom: '2026-12-23T11:58:00.000Z',
    expiresAt: '2026-12-24T12:00:00.000Z',
    executionId,
    evidenceBundleSha256: bundleHash
  };
  const piamSig = crypto
    .sign(null, Buffer.from(buildScmePiamApprovalSigningEnvelope(approvalBase), 'utf8'), piamKeys.privateKey)
    .toString('base64');
  const signedApproval: ScmePiamApprovalRecord = {
    ...approvalBase,
    signature: { algorithm: 'ed25519', keyId: 'piam-signing-key-1', value: piamSig }
  };

  // Passing all 9 live authenticated evidences WITHOUT PIAM approval MUST still fail closed (1 check failing: GATE_15)
  const noApproval = evaluateScmeCommissioningGate({
    env: {},
    authenticatedEvidenceByGate: evidenceByGate,
    issuerRegistry: registry,
    trustedSource: {
      retrieveByEvidenceId: (id) => {
        const rec = store.get(id);
        return rec ? { status: 'FOUND', record: rec } : { status: 'NOT_FOUND' };
      }
    },
    ledgerCorrelator: {
      verifyCorrelation: (rec) => ({
        status: 'CORRELATED',
        ledgerRecordId: rec.ledgerCorrelationRef,
        executionId: rec.executionId,
        gateId: rec.gateId
      })
    },
    expectedExecutionId: executionId,
    now
  });
  assert.equal(noApproval.passed, false);
  assert.equal(noApproval.failedChecks, 1);

  // Passing all 15 checks WITH cryptographically authenticated evidence AND verified PIAM approval succeeds
  const approved = evaluateScmeCommissioningGate({
    env: {},
    authenticatedEvidenceByGate: evidenceByGate,
    piamApprovalId: signedApproval.approvalId,
    piamApprovalSource: {
      retrieveApprovalById: (id) =>
        id === signedApproval.approvalId
          ? { status: 'FOUND', record: signedApproval }
          : { status: 'NOT_FOUND' }
    },
    issuerRegistry: registry,
    trustedSource: {
      retrieveByEvidenceId: (id) => {
        const rec = store.get(id);
        return rec ? { status: 'FOUND', record: rec } : { status: 'NOT_FOUND' };
      }
    },
    ledgerCorrelator: {
      verifyCorrelation: (rec) => ({
        status: 'CORRELATED',
        ledgerRecordId: rec.ledgerCorrelationRef,
        executionId: rec.executionId,
        gateId: rec.gateId
      })
    },
    expectedExecutionId: executionId,
    now
  });
  assert.equal(approved.passed, true);
  assert.equal(approved.status, 'COMMISSIONING_APPROVED_AND_VERIFIED');
  assert.equal(approved.currentMaturityStage, 'COMMISSIONING_APPROVED');
  assert.equal(approved.deploymentSeparatelyAuthorized, false);
  assert.equal(approved.passedChecks, 15);
  assert.equal(approved.failedChecks, 0);
  assert.equal(approved.groupedCriteriaSummary.every((g) => g.passed), true);
});

test('Standalone school-instance DB separation guard blocks collision with curriculum_scme, SCME roles, and SCME secrets', () => {
  assert.throws(
    () =>
      assertNotReservedScmeDatabaseResource({
        databaseName: 'curriculum_scme',
        runtimeRoleName: 'tenant_school_01_runtime',
        secretManagerReference: 'projects/curious-subject-477114-e4/secrets/tenant-school-01-db'
      }),
    /RESERVED_SCME_RESOURCE_COLLISION|reserved SCME database/i
  );

  assert.throws(
    () =>
      assertNotReservedScmeDatabaseResource({
        databaseName: 'tenant_school_01',
        runtimeRoleName: 'scme_runtime_user',
        secretManagerReference: 'projects/curious-subject-477114-e4/secrets/tenant-school-01-db'
      }),
    /reserved SCME database role/i
  );

  assert.throws(
    () =>
      assertNotReservedScmeDatabaseResource({
        databaseName: 'tenant_school_01',
        runtimeRoleName: 'tenant_school_01_runtime',
        secretManagerReference: 'projects/curious-subject-477114-e4/secrets/curriculum-scme-postgres-runtime-url'
      }),
    /reserved SCME Secret Manager secrets/i
  );

  // Valid standalone school DB passes
  assert.doesNotThrow(() =>
    assertNotReservedScmeDatabaseResource({
      databaseName: 'tenant_greenfield_academy',
      runtimeRoleName: 'tenant_greenfield_runtime',
      secretManagerReference: 'projects/curious-subject-477114-e4/secrets/tenant-greenfield-db-url'
    })
  );
});

test('SCME commissioning gate CLI fails closed with exit code 1 under default and forged override environment flags', () => {
  const gateScript = path.resolve(process.cwd(), 'server/scme/scmeCommissioningGate.ts');
  const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');

  for (const extraEnv of [
    { SCME_COMMISSIONING_APPROVED: 'false', _EXECUTE_DEPLOY: 'false' },
    { SCME_COMMISSIONING_APPROVED: 'true', _EXECUTE_DEPLOY: 'true', SCME_COMMISSIONING_APPROVAL_REF: 'CAB-FORGED-001' }
  ]) {
    let failedWithNonZero = false;
    let stderrOutput = '';
    try {
      execFileSync(tsxBin, [gateScript], {
        cwd: process.cwd(),
        env: { ...process.env, ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8'
      });
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      failedWithNonZero = e.status === 1;
      stderrOutput = String(e.stderr ?? '');
    }
    assert.equal(failedWithNonZero, true, `CLI gate must exit 1 for env ${JSON.stringify(extraEnv)}`);
    assert.match(stderrOutput, /NOT_COMMISSIONED_BLOCKED/);
  }
});
