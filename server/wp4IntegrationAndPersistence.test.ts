import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express, { type Request, type Response } from 'express';
import http from 'node:http';
import {
  assertDurablePersistenceAllowed,
  DurablePersistenceUnavailableError,
  isProductionPersistenceMode
} from './security/durablePersistenceGuard';
import { CommercialPlatformEngine } from './commercial/commercialPlatformEngine';
import { createCommercialRouter } from './commercial/commercialRoutes';
import { BillingRemediationEngine } from './billing/billingRemediationEngine';
import { PaygServiceBillingEngine } from './billing/paygServiceBillingEngine';
import { ProductionHardeningEngine } from './productionHardeningEngine';
import { InstanceLifecycleManager } from './instanceLifecycleManager';
import { ServerAcademicPersistenceEngine } from './serverAcademicPersistence';
import { ServerAuditLedger } from './serverAuditLedger';
import {
  createFrontendBackendProxyHandler,
  validateUnifiedBackendUrl
} from './security/frontendBackendProxy';
import {
  buildCorsPolicyConfig,
  createStrictCorsMiddleware,
  evaluateCorsOrigin
} from './security/corsPolicy';
import { proxyBillingPaymentsRequest } from './billingPaymentsProxy';
import { PremblyScmeCredentialManager, redactPremblySecrets } from './verification/premblyScmeCredentials';
import { PremblyVerificationAdapter } from './verification/premblyVerificationAdapter';

function withNodeEnv<T>(nodeEnv: string | undefined, fn: () => T): T {
  const prev = process.env.NODE_ENV;
  if (nodeEnv === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = nodeEnv;
  }
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = prev;
    }
  }
}

async function withNodeEnvAsync<T>(nodeEnv: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.NODE_ENV;
  if (nodeEnv === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = nodeEnv;
  }
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = prev;
    }
  }
}

async function withExpressServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address !== 'object') {
    server.close();
    throw new Error('Failed to bind ephemeral HTTP server');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

// =============================================================================
// PART 1: PHASE 5 — FAIL-CLOSED PRODUCTION PERSISTENCE GUARDS
// =============================================================================

test('WP4 Phase 5: durablePersistenceGuard fails closed in NODE_ENV=production and allows non-production', () => {
  assert.equal(isProductionPersistenceMode({ NODE_ENV: 'production' }), true);
  assert.equal(isProductionPersistenceMode({ NODE_ENV: 'test' }), false);
  assert.equal(isProductionPersistenceMode({ NODE_ENV: 'development' }), false);

  assert.doesNotThrow(() =>
    assertDurablePersistenceAllowed('TestEngine', '/tmp/test.json', {
      env: { NODE_ENV: 'test' }
    })
  );

  assert.throws(
    () =>
      assertDurablePersistenceAllowed('TestEngine', '/app/data/test.json', {
        env: { NODE_ENV: 'production' }
      }),
    (err: unknown) => {
      assert.ok(err instanceof DurablePersistenceUnavailableError);
      assert.equal(err.code, 'DURABLE_PERSISTENCE_UNAVAILABLE');
      assert.equal(err.httpStatus, 503);
      assert.equal(err.component, 'TestEngine');
      assert.equal(err.storagePath, '/app/data/test.json');
      return true;
    }
  );
});

test('WP4 Phase 5: CommercialPlatformEngine and /api/commercial/* fail closed with HTTP 503 in production when local JSON persistence is attempted', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp4-commercial-'));
  const filePath = path.join(tmpDir, 'commercial_billing_registry.json');
  try {
    const engine = new CommercialPlatformEngine({ persistencePath: filePath });

    await withNodeEnvAsync('production', async () => {
      assert.throws(
        () =>
          engine.recordUsageEvent({
            tenantId: 'tenant-wp4',
            serviceId: 'comm_sms_nigeria',
            meterId: 'sms_message',
            unit: 'message',
            quantity: 5,
            providerId: 'termii',
            providerCostMinor: 2500,
            sourceSystem: 'cmag_messaging',
            sourceReference: 'ref-wp4-01',
            idempotencyKey: 'wp4-usage-direct-01',
            processingStatus: 'completed_billable'
          }),
        (err: unknown) =>
          err instanceof DurablePersistenceUnavailableError &&
          err.code === 'DURABLE_PERSISTENCE_UNAVAILABLE' &&
          err.httpStatus === 503
      );

      // Verify HTTP route surfaces 503 DURABLE_PERSISTENCE_UNAVAILABLE cleanly
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.user = {
          userId: 'admin-1',
          email: 'admin@curriculumserver.ng',
          role: 'super_admin',
          tenantId: 'tenant-wp4'
        };
        next();
      });
      app.use(
        '/api',
        createCommercialRouter(
          {
            requireSuperAdmin: (_req, _res, next) => next(),
            requireSchoolAuth: (_req, _res, next) => next()
          },
          engine
        )
      );

      await withExpressServer(app, async baseUrl => {
        const res = await fetch(`${baseUrl}/api/commercial/usage/events`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tenantId: 'tenant-wp4',
            serviceId: 'comm_sms_nigeria',
            meterId: 'sms_message',
            unit: 'message',
            quantity: 3,
            providerId: 'termii',
            providerCostMinor: 1500,
            sourceSystem: 'cmag_messaging',
            sourceReference: 'ref-http-01',
            idempotencyKey: 'wp4-usage-http-01',
            processingStatus: 'completed_billable'
          })
        });
        assert.equal(res.status, 503);
        const body = (await res.json()) as { success: boolean; code: string };
        assert.equal(body.success, false);
        assert.equal(body.code, 'DURABLE_PERSISTENCE_UNAVAILABLE');
      });
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WP4 Phase 5: BillingRemediationEngine and PaygServiceBillingEngine fail closed on local JSON writes in production', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp4-billing-'));
  const billingPath = path.join(tmpDir, 'billing_remediation.json');
  const paygPath = path.join(tmpDir, 'payg_billing.json');
  try {
    const billingEngine = new BillingRemediationEngine({ persistencePath: billingPath });
    const paygEngine = new PaygServiceBillingEngine({ persistencePath: paygPath });

    withNodeEnv('production', () => {
      assert.throws(
        () =>
          billingEngine.createOneTimeSoftwareAcquisition({
            tenantId: 'tenant-wp4',
            schoolId: 'school-wp4',
            schoolName: 'WP4 Test Academy',
            packageName: 'CurriculumFlow Core',
            suitesPurchased: ['academic_core'],
            currency: 'NGN',
            basePriceMinor: 100000,
            createdBy: 'admin-1'
          }),
        DurablePersistenceUnavailableError
      );

      assert.throws(
        () => paygEngine.registerTenantSchool('tenant-wp4', 'school-wp4'),
        DurablePersistenceUnavailableError
      );
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WP4 Phase 5: ProductionHardeningEngine, InstanceLifecycleManager, and ServerAcademicPersistenceEngine fail closed in production', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp4-phase5-guards-'));
  try {
    const hardening = new ProductionHardeningEngine({ baseDir: tmpDir });
    const lifecycle = new InstanceLifecycleManager({ baseDir: tmpDir });
    const academic = new ServerAcademicPersistenceEngine({ baseDir: path.join(tmpDir, 'academic') });
    const existingInstance = lifecycle.getGovernedInstances()[0];
    assert.ok(existingInstance, 'Expected at least one seeded dev instance in non-production test mode');

    withNodeEnv('production', () => {
      assert.throws(
        () =>
          hardening.executeWithIdempotency(`wp4_prod_idemp_${Date.now()}`, () => ({
            ok: true
          })),
        DurablePersistenceUnavailableError
      );

      assert.throws(
        () =>
          lifecycle.submitCustomerRequest({
            instanceId: existingInstance.instanceId,
            requestType: 'storage_connection_change',
            title: 'WP4 durability test',
            description: 'Must fail closed in production',
            submittedBy: 'wp4-test@curriculumserver.ng'
          }),
        DurablePersistenceUnavailableError
      );

      assert.throws(() => academic.savePersistence(), DurablePersistenceUnavailableError);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WP4 Phase 5: ServerAuditLedger fails closed in production when PostgreSQL pool is not attached', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp4-audit-'));
  try {
    await withNodeEnvAsync('production', async () => {
      // Constructor must NOT write local files or crash startup in production
      const ledger = new ServerAuditLedger({ baseDir: tmpDir });
      assert.equal(ledger.getStorageMode(), 'file_local_dev');
      assert.equal(fs.existsSync(path.join(tmpDir, 'ledger.jsonl')), false);

      assert.throws(
        () =>
          ledger.logPlatformAction({
            actor: 'wp4@test.local',
            actorRole: 'super_admin',
            action: 'wp4_prod_write_test',
            target: 'audit',
            result: 'SUCCESS',
            details: 'Must fail closed without PostgreSQL'
          }),
        DurablePersistenceUnavailableError
      );

      await assert.rejects(
        () =>
          ledger.logPlatformActionAsync({
            actor: 'wp4@test.local',
            actorRole: 'super_admin',
            action: 'wp4_prod_async_write_test',
            target: 'audit',
            result: 'SUCCESS',
            details: 'Must fail closed without PostgreSQL'
          }),
        DurablePersistenceUnavailableError
      );
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =============================================================================
// PART 2: PHASE 4 — APPLICATION INTEGRATION CONTRACTS
// =============================================================================

test('WP4 Phase 4: Frontend-to-Backend proxy enforces SSRF protection, HTTPS in production, header propagation, and 503 fail-closed', async () => {
  withNodeEnv('production', () => {
    assert.equal(validateUnifiedBackendUrl(''), null);
    assert.throws(
      () => validateUnifiedBackendUrl('http://169.254.169.254/latest/meta-data'),
      /BACKEND_UPSTREAM_URL_FORBIDDEN/
    );
    assert.throws(
      () => validateUnifiedBackendUrl('http://metadata.google.internal'),
      /BACKEND_UPSTREAM_URL_FORBIDDEN/
    );
    assert.throws(
      () => validateUnifiedBackendUrl('http://unified-backend.internal:8080'),
      /must use HTTPS in production/
    );
    assert.throws(
      () => validateUnifiedBackendUrl('https://user:pass@unified-backend.run.app'),
      /must not embed credentials/
    );
    const valid = validateUnifiedBackendUrl('https://unified-backend-797788066041.europe-west1.run.app');
    assert.equal(valid?.origin, 'https://unified-backend-797788066041.europe-west1.run.app');
  });

  // Unconfigured upstream fails closed with 503 BACKEND_UNAVAILABLE
  const unconfigured = createFrontendBackendProxyHandler({
    upstreamUrl: '',
    sourceService: 'curriculum-server',
    sourceAppIdentity: 'curriculum_server'
  });
  assert.equal(unconfigured.configured, false);

  const unconfiguredApp = express();
  unconfiguredApp.use('/api', unconfigured.handler);
  await withExpressServer(unconfiguredApp, async baseUrl => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 503);
    const json = (await res.json()) as { success: boolean; code: string };
    assert.equal(json.success, false);
    assert.equal(json.code, 'BACKEND_UPSTREAM_UNCONFIGURED');
  });

  // Configured upstream forwards Authorization, X-Correlation-ID, Idempotency-Key
  let capturedHeaders: Record<string, string> = {};
  let capturedUrl = '';
  const stubFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedHeaders = {};
    const h = new Headers(init?.headers);
    h.forEach((value, key) => {
      capturedHeaders[key.toLowerCase()] = value;
    });
    return new globalThis.Response(JSON.stringify({ success: true, upstream: 'ok' }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-correlation-id': capturedHeaders['x-correlation-id'] || 'corr-echo'
      }
    });
  };

  const configured = createFrontendBackendProxyHandler({
    upstreamUrl: 'https://unified-backend-797788066041.europe-west1.run.app',
    sourceService: 'curriculum-flow',
    sourceAppIdentity: 'curriculum_flow',
    fetchImpl: stubFetch
  });

  const configuredApp = express();
  configuredApp.use(express.json());
  configuredApp.use('/api', configured.handler);
  await withExpressServer(configuredApp, async baseUrl => {
    const res = await fetch(`${baseUrl}/api/v1/school/profile`, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer test-token-123',
        'X-Correlation-ID': 'corr-wp4-001',
        'Idempotency-Key': 'idemp-wp4-001'
      }
    });
    assert.equal(res.status, 200);
    assert.equal(
      capturedUrl,
      'https://unified-backend-797788066041.europe-west1.run.app/api/v1/school/profile'
    );
    assert.equal(capturedHeaders['authorization'], 'Bearer test-token-123');
    assert.equal(capturedHeaders['x-correlation-id'], 'corr-wp4-001');
    assert.equal(capturedHeaders['idempotency-key'], 'idemp-wp4-001');
    assert.equal(res.headers.get('x-correlation-id'), 'corr-wp4-001');
  });
});

test('WP4 Phase 4: Strict CORS policy allows canonical frontends & tenant subdomains and rejects unauthorized origins in production', async () => {
  const prodConfig = buildCorsPolicyConfig({ NODE_ENV: 'production' });
  assert.equal(evaluateCorsOrigin('https://curriculumserver.com.ng', prodConfig).allowed, true);
  assert.equal(evaluateCorsOrigin('https://curriculumflow.com.ng', prodConfig).allowed, true);
  assert.equal(evaluateCorsOrigin('https://greenwood.curriculumflow.com.ng', prodConfig).allowed, true);
  assert.equal(evaluateCorsOrigin('http://localhost:5173', prodConfig).allowed, false);
  assert.equal(evaluateCorsOrigin('https://evil.example.com', prodConfig).allowed, false);
  assert.equal(evaluateCorsOrigin('null', prodConfig).allowed, false);
  assert.equal(evaluateCorsOrigin('*', prodConfig).allowed, false);

  const app = express();
  app.use(createStrictCorsMiddleware(prodConfig));
  app.get('/api/ping', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  await withExpressServer(app, async baseUrl => {
    const allowedRes = await fetch(`${baseUrl}/api/ping`, {
      headers: { Origin: 'https://curriculumserver.com.ng' }
    });
    assert.equal(allowedRes.status, 200);
    assert.equal(allowedRes.headers.get('access-control-allow-origin'), 'https://curriculumserver.com.ng');
    assert.match(allowedRes.headers.get('vary') || '', /Origin/i);

    const blockedRes = await fetch(`${baseUrl}/api/ping`, {
      headers: { Origin: 'https://attacker.invalid' }
    });
    assert.equal(blockedRes.status, 403);
    assert.equal(blockedRes.headers.get('access-control-allow-origin'), null);
  });
});

test('WP4 Phase 4: Billing payments proxy fails closed with 503 when BILLING_PAYMENTS_SERVICE_URL is missing or non-HTTPS', async () => {
  const prevUrl = process.env.BILLING_PAYMENTS_SERVICE_URL;
  try {
    const app = express();
    app.use(express.json());
    app.post('/api/v1/server/payments/initialize', (req: Request, res: Response) => {
      void proxyBillingPaymentsRequest(req, res, '/api/v1/server/payments/initialize');
    });

    await withExpressServer(app, async baseUrl => {
      delete process.env.BILLING_PAYMENTS_SERVICE_URL;
      const missingRes = await fetch(`${baseUrl}/api/v1/server/payments/initialize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amountMinor: 10000 })
      });
      assert.equal(missingRes.status, 503);
      const missingBody = (await missingRes.json()) as { code: string };
      assert.equal(missingBody.code, 'BILLING_PAYMENTS_UNAVAILABLE');

      process.env.BILLING_PAYMENTS_SERVICE_URL = 'http://insecure-billing.internal';
      const insecureRes = await fetch(`${baseUrl}/api/v1/server/payments/initialize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amountMinor: 10000 })
      });
      assert.equal(insecureRes.status, 503);
      const insecureBody = (await insecureRes.json()) as { code: string };
      assert.equal(insecureBody.code, 'BILLING_PAYMENTS_UNAVAILABLE');
    });
  } finally {
    if (prevUrl === undefined) {
      delete process.env.BILLING_PAYMENTS_SERVICE_URL;
    } else {
      process.env.BILLING_PAYMENTS_SERVICE_URL = prevUrl;
    }
  }
});

test('WP4 Phase 4: Prembly adapter remains fail-closed by default (PREMBLY_LIVE_VERIFIED=false) and redacts secrets', async () => {
  const prevLive = process.env.PREMBLY_LIVE_VERIFIED;
  try {
    delete process.env.PREMBLY_LIVE_VERIFIED;
    const credsManager = new PremblyScmeCredentialManager({
      scmeService: null,
      environment: 'PRODUCTION'
    });
    const adapter = new PremblyVerificationAdapter({
      credentialsManager: credsManager
    });
    const health = await adapter.getHealthStatus();
    assert.equal(health.provider, 'prembly');
    assert.equal(health.configured, false);
    assert.equal(health.liveVerified, false);
    assert.equal(health.credentialSource, 'unconfigured');

    const redacted = redactPremblySecrets(
      'x-api-key: live_sk_secret123456789 failed with customSecretValue',
      ['customSecretValue']
    );
    assert.doesNotMatch(redacted, /live_sk_secret123456789/);
    assert.doesNotMatch(redacted, /customSecretValue/);
  } finally {
    if (prevLive === undefined) {
      delete process.env.PREMBLY_LIVE_VERIFIED;
    } else {
      process.env.PREMBLY_LIVE_VERIFIED = prevLive;
    }
  }
});
