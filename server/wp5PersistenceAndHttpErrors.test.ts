import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express, { type Request, type Response } from 'express';
import { DurablePersistenceUnavailableError } from './security/durablePersistenceGuard';
import {
  expressGlobalErrorHandler,
  handleRouteError,
  SAFE_DURABLE_PERSISTENCE_CLIENT_MESSAGE,
  SAFE_INTERNAL_ERROR_CLIENT_MESSAGE,
  sanitizeClientErrorMessage
} from './security/httpErrorMapper';
import { ProductionHardeningEngine } from './productionHardeningEngine';
import { InstanceLifecycleManager } from './instanceLifecycleManager';
import { ServerAcademicPersistenceEngine } from './serverAcademicPersistence';
import { ServerAuditLedger } from './serverAuditLedger';
import { CommercialPlatformEngine } from './commercial/commercialPlatformEngine';
import { createCommercialRouter } from './commercial/commercialRoutes';
import { BillingRemediationEngine } from './billing/billingRemediationEngine';
import { PaygServiceBillingEngine } from './billing/paygServiceBillingEngine';
import { CostGovernanceManager } from './costGovernanceManager';
import { InterSchoolTransferManager } from './interSchoolTransferManager';
import { ServerSchoolManager } from './serverSchoolManager';
import { SchoolGovernanceManager } from './schoolGovernanceManager';
import { CustomerOnboardingManager } from './customerOnboardingManager';
import { ServerNerdcUpdateManager } from './serverNerdcUpdateManager';
import { HomepageEngineManager } from './homepageEngineManager';
import { createHomepageRouter } from './homepageRoutes';
import {
  recordIdempotentCmagUsage,
  type CmagCommercialPersistenceFailureContext
} from './messaging/cmagCommercialUsageBridge';
import { CmagDeliveryEngine } from './messaging/deliveryEngine';
import { MessagingProviderRegistry } from './messaging/providers';
import {
  buildPlatformPrincipal,
  buildTenantPrincipal,
  createMockCmagPool
} from './messaging/cmagTestHelpers';
import type { DatabaseClient } from './db/postgres';
import type { TenantSecurityContext } from '../src/services/tenantSecurityContext';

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

function withTempDir<T>(prefix: string, fn: (tmpDir: string) => T): T {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function withTempDirAsync<T>(prefix: string, fn: (tmpDir: string) => Promise<T>): Promise<T> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
    throw new Error('Failed to bind ephemeral test HTTP server');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

function isDurable503Error(err: unknown): boolean {
  return (
    err instanceof DurablePersistenceUnavailableError &&
    err.code === 'DURABLE_PERSISTENCE_UNAVAILABLE' &&
    err.httpStatus === 503
  );
}

function buildSecurityContext(overrides: Partial<TenantSecurityContext> = {}): TenantSecurityContext {
  return {
    tenantId: 'inst-wp5-01',
    role: 'super_admin',
    appId: 'curriculum-server',
    schoolName: 'WP5 Test Academy',
    subscriptionTier: 'enterprise',
    status: 'ACTIVE',
    databaseName: 'db_wp5',
    storageNamespace: 'ns_wp5',
    issuer: 'CurriculumServer-ControlPlane',
    audience: 'inst-wp5-01',
    userId: 'user-wp5-admin',
    email: 'admin@wp5.test',
    issuedAt: Math.floor(Date.now() / 1000),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    tokenSignature: 'sig-wp5',
    permissions: ['super_admin'],
    ...overrides
  };
}

// =============================================================================
// WORKSTREAM B: ZERO MUTATION-BEFORE-GUARD ACROSS ALL 7 WP4 GUARDED ENGINES
// =============================================================================

test('WP5 Workstream B: ProductionHardeningEngine fails closed BEFORE invoking executor or mutating idempotency state', () => {
  withTempDir('wp5-hardening-', tmpDir => {
    const engine = new ProductionHardeningEngine({ baseDir: tmpDir });
    let executorCalls = 0;

    withNodeEnv('production', () => {
      assert.throws(
        () =>
          engine.executeWithIdempotency('wp5-idem-01', () => {
            executorCalls += 1;
            return { ok: true };
          }),
        isDurable503Error
      );
    });

    assert.equal(executorCalls, 0, 'executor() must NOT run when production durable persistence is unavailable');
    assert.equal(fs.existsSync(path.join(tmpDir, 'idempotency_keys.json')), false);
  });
});

test('WP5 Workstream B: InstanceLifecycleManager fails closed BEFORE mutating records or customer requests', () => {
  withTempDir('wp5-lifecycle-', tmpDir => {
    const manager = new InstanceLifecycleManager({ baseDir: tmpDir });
    const beforeInstances = JSON.stringify(manager.getGovernedInstances());
    const beforeRequests = JSON.stringify(manager.getCustomerRequests());

    withNodeEnv('production', () => {
      assert.throws(
        () => manager.transitionState('inst_greenwood_002', 'suspended', 'maintenance', 'admin@wp5.test'),
        isDurable503Error
      );
      assert.throws(
        () =>
          manager.submitCustomerRequest({
            instanceId: 'inst_greenwood_002',
            requestType: 'feature_upgrade',
            title: 'Upgrade to v2',
            description: 'Need v2 feature set',
            submittedBy: 'principal@school.test'
          }),
        isDurable503Error
      );
    });

    assert.equal(JSON.stringify(manager.getGovernedInstances()), beforeInstances);
    assert.equal(JSON.stringify(manager.getCustomerRequests()), beforeRequests);
  });
});

test('WP5 Workstream B: ServerAcademicPersistenceEngine fails closed BEFORE mutating textbooks, jobs, usage, or reviews', () => {
  withTempDir('wp5-academic-', tmpDir => {
    const engine = new ServerAcademicPersistenceEngine({ baseDir: tmpDir });
    const beforeTextbooks = engine.getTextbooks().length;
    const beforeUsage = engine.getTenantUsageTotal('inst-wp5', 'TEXTBOOK_GENERATION');
    const beforeReviews = engine.getReviewsForTarget('tb-wp5-1').length;

    withNodeEnv('production', () => {
      assert.throws(
        () => engine.createJob({ id: 'job-wp5-1', type: 'textbook', status: 'queued' }),
        isDurable503Error
      );
      assert.throws(
        () => engine.recordUsage('inst-wp5', 'teacher-1', 'TEXTBOOK_GENERATION', 1),
        isDurable503Error
      );
      assert.throws(
        () =>
          engine.addReviewRecord({
            targetType: 'textbook',
            targetId: 'tb-wp5-1',
            reviewerId: 'rev-1',
            reviewerName: 'Reviewer',
            reviewerRole: 'academic_reviewer',
            status: 'approved',
            notes: 'Should fail closed'
          }),
        isDurable503Error
      );
    });

    assert.equal(engine.getJob('job-wp5-1'), undefined);
    assert.equal(engine.getTextbooks().length, beforeTextbooks);
    assert.equal(engine.getTenantUsageTotal('inst-wp5', 'TEXTBOOK_GENERATION'), beforeUsage);
    assert.equal(engine.getReviewsForTarget('tb-wp5-1').length, beforeReviews);
  });
});

test('WP5 Workstream B: ServerAuditLedger fails closed on initializeLedger and logPlatformAction in production without PostgreSQL', () => {
  withTempDir('wp5-audit-', tmpDir => {
    const nestedBaseDir = path.join(tmpDir, 'nested-audit');
    const ledger = withNodeEnv('production', () => new ServerAuditLedger({ baseDir: nestedBaseDir }));

    assert.equal(fs.existsSync(nestedBaseDir), false, 'Production constructor must not create local audit dir');

    withNodeEnv('production', () => {
      assert.throws(() => ledger.initializeLedger(), isDurable503Error);
      assert.throws(
        () =>
          ledger.logPlatformAction({
            actor: 'admin-wp5',
            actorRole: 'super_admin',
            tenantId: 'platform',
            action: 'admin_action',
            target: 'system:sys-1',
            result: 'SUCCESS',
            outcome: 'SUCCESS',
            resourceType: 'system',
            resourceId: 'sys-1',
            details: 'WP5 guard check'
          }),
        isDurable503Error
      );
      assert.throws(() => ledger.getAuditRecords(), isDurable503Error);
    });

    assert.equal(fs.existsSync(path.join(nestedBaseDir, 'ledger.jsonl')), false);
  });
});

test('WP5 Workstream B: CommercialPlatformEngine, BillingRemediationEngine, and PaygServiceBillingEngine leave state completely unchanged on production 503 rejection', () => {
  withTempDir('wp5-billing-triple-', tmpDir => {
    const commercial = new CommercialPlatformEngine({
      persistencePath: path.join(tmpDir, 'commercial.json')
    });
    const billing = new BillingRemediationEngine({
      persistencePath: path.join(tmpDir, 'billing.json')
    });
    const payg = new PaygServiceBillingEngine({
      persistencePath: path.join(tmpDir, 'payg.json'),
      centralBilling: billing
    });

    const beforeCommercial = JSON.stringify(
      commercial.getTenantCommercialProfile('tenant-wp5', 'tenant-wp5', true)
    );
    const beforeBilling = JSON.stringify(
      billing.getTenantBillingSummary('tenant-wp5', 'tenant-wp5', true)
    );
    const beforePaygTariffs = payg.listTariffs({ includeProviderCosts: true }).length;

    withNodeEnv('production', () => {
      assert.throws(
        () =>
          commercial.recordUsageEvent({
            tenantId: 'tenant-wp5',
            serviceId: 'COMM_SMS_STANDARD',
            meterId: 'meter_cmag_sms',
            unit: 'sms_message',
            quantity: 1,
            providerId: 'termii',
            providerCostMinor: 400,
            sourceSystem: 'cmag_messaging',
            sourceReference: 'ref-wp5-zero-mut',
            idempotencyKey: 'idem-wp5-zero-mut',
            processingStatus: 'completed_billable'
          }),
        isDurable503Error
      );

      assert.throws(
        () => commercial.getOrCreateWallet('tenant-wp5-new', 'messaging'),
        isDurable503Error
      );

      assert.throws(
        () =>
          billing.createOneTimeSoftwareAcquisition({
            tenantId: 'tenant-wp5',
            schoolId: 'school-wp5',
            schoolName: 'WP5 Zero Mut School',
            packageName: 'STANDARD_SUITE',
            suitesPurchased: ['core_academic'],
            basePriceMinor: 50000000,
            currency: 'NGN',
            createdBy: 'admin@wp5.test'
          }),
        isDurable503Error
      );

      assert.throws(
        () =>
          payg.ingestSmsUsageEvent({
            tenantId: 'tenant-wp5',
            schoolId: 'school-wp5',
            provider: 'termii',
            providerMessageRef: 'msg-wp5-1',
            sourceRecordRef: 'src-wp5-1',
            destinationCategory: 'local_ng',
            messageUnits: 1,
            deliveryStatus: 'accepted',
            providerActualCostMinor: 400,
            currency: 'NGN',
            usageTimestamp: new Date().toISOString()
          }),
        isDurable503Error
      );
    });

    assert.equal(
      JSON.stringify(commercial.getTenantCommercialProfile('tenant-wp5', 'tenant-wp5', true)),
      beforeCommercial
    );
    assert.equal(
      JSON.stringify(billing.getTenantBillingSummary('tenant-wp5', 'tenant-wp5', true)),
      beforeBilling
    );
    assert.equal(payg.listTariffs({ includeProviderCosts: true }).length, beforePaygTariffs);
  });
});

// =============================================================================
// WORKSTREAM B: ALL 7 LEGACY JSON MANAGERS HARDENED FOR PRODUCTION
// =============================================================================

test('WP5 Workstream B: All 7 legacy JSON managers skip local disk seeding in production and fail closed before in-memory mutation', () => {
  withTempDir('wp5-legacy-managers-', tmpDir => {
    withNodeEnv('production', () => {
      // 1. CostGovernanceManager
      const costDir = path.join(tmpDir, 'cost');
      const costMgr = new CostGovernanceManager({ baseDir: costDir });
      assert.equal(fs.existsSync(costDir), false);
      const beforeCost = JSON.stringify(costMgr.getPlatformSummary());
      assert.throws(() => costMgr.updateBudgetQuota('inst-wp5', 50000, 3), isDurable503Error);
      assert.equal(JSON.stringify(costMgr.getPlatformSummary()), beforeCost);

      // 2. InterSchoolTransferManager
      const transferDir = path.join(tmpDir, 'transfer');
      const transferMgr = new InterSchoolTransferManager({ baseDir: transferDir });
      assert.equal(fs.existsSync(transferDir), false);
      assert.equal(transferMgr.getTransfers().length, 0);
      assert.throws(
        () =>
          transferMgr.submitTransfer({
            studentName: 'Ada Lovelace',
            currentClass: 'JSS 1',
            targetSchoolName: 'School B',
            previousSchoolName: 'School A',
            previousSchoolState: 'Lagos',
            reasonForTransfer: 'Relocation',
            parentPhone: '+2348000000000',
            parentEmail: 'parent@wp5.test'
          }),
        isDurable503Error
      );
      assert.equal(transferMgr.getTransfers().length, 0);

      // 3. ServerSchoolManager
      const schoolDir = path.join(tmpDir, 'school');
      const schoolMgr = new ServerSchoolManager({ baseDir: schoolDir });
      assert.equal(fs.existsSync(schoolDir), false);
      assert.deepEqual(schoolMgr.getStudentsByTenant('inst-nonexistent'), []);
      assert.equal(fs.existsSync(schoolDir), false);
      const beforeTenants = schoolMgr.getTenants().length;
      assert.throws(
        () =>
          schoolMgr.provisionTenant({
            schoolName: 'WP5 Prod Guard School',
            subdomain: 'wp5school',
            state: 'Lagos',
            lga: 'Ikeja',
            businessModel: 'monthly',
            studentCapacity: 500,
            principalName: 'Dr. WP5',
            principalEmail: 'principal@wp5.school.ng',
            principalPhone: '+2348011112222',
            enabledModules: ['ai_curriculum_advisor']
          }),
        isDurable503Error
      );
      assert.equal(schoolMgr.getTenants().length, beforeTenants);

      // 4. SchoolGovernanceManager
      const govDir = path.join(tmpDir, 'gov');
      const govMgr = new SchoolGovernanceManager({ baseDir: govDir });
      assert.equal(fs.existsSync(govDir), false);
      assert.throws(() => govMgr.getOrCreateHierarchy('inst-gov-wp5'), isDurable503Error);
      assert.equal(govMgr.getProprietorEmail('inst-gov-wp5'), undefined);

      // 5. CustomerOnboardingManager
      const onbDir = path.join(tmpDir, 'onboarding');
      const onbMgr = new CustomerOnboardingManager({
        persistenceFile: path.join(onbDir, 'universal_instances.json'),
        schoolGovernance: govMgr
      });
      assert.equal(fs.existsSync(onbDir), false);
      const beforeInstances = onbMgr.getInstances().length;
      assert.throws(
        () =>
          onbMgr.createInstanceRequest({
            instanceType: 'full_school_management',
            organization: {
              organizationName: 'WP5 Academy',
              registrationNumber: 'RC-WP5-001',
              organizationType: 'educational_institution',
              contactPersonName: 'Owner WP5',
              contactEmail: 'owner@wp5academy.edu.ng',
              contactPhone: '+2348011113333',
              address: '10 WP5 Way, Ikeja',
              state: 'Lagos',
              lga: 'Ikeja',
              country: 'Nigeria'
            },
            selectedModules: ['core_academic'],
            deploymentTarget: 'shared_application_infrastructure',
            subdomain: 'wp5academy',
            billingModel: 'monthly',
            monthlyPriceNGN: 50000,
            paymentProvider: 'paystack',
            paymentReference: 'PAY-WP5-001',
            amountPaidNGN: 50000
          }),
        isDurable503Error
      );
      assert.equal(onbMgr.getInstances().length, beforeInstances);

      // 6. ServerNerdcUpdateManager
      const nerdcDir = path.join(tmpDir, 'nerdc');
      const nerdcMgr = new ServerNerdcUpdateManager({ baseDir: nerdcDir });
      assert.equal(fs.existsSync(nerdcDir), false);
      const beforeSources = nerdcMgr.getSources().length;
      assert.throws(
        () =>
          nerdcMgr.updateSourceStatus('src-wp5', 'DEPRECATED', 'Should fail closed in prod'),
        isDurable503Error
      );
      assert.equal(nerdcMgr.getSources().length, beforeSources);

      // 7. HomepageEngineManager
      const hpDir = path.join(tmpDir, 'homepage');
      const hpMgr = new HomepageEngineManager({ baseDir: hpDir });
      assert.equal(fs.existsSync(hpDir), false);
      const beforeFooter = JSON.stringify(hpMgr.getPlatformFooter('curriculum_server'));
      // RBAC 403 error must still fire BEFORE persistence guard for non-super-admin
      assert.throws(
        () =>
          hpMgr.updatePlatformFooter(
            'curriculum_server',
            { email: 'unauth@wp5.test' },
            'principal@wp5.test',
            { tenantId: 'inst-wp5', role: 'principal' }
          ),
        /ACCESS_DENIED/
      );
      // Authorized super_admin hits 503 durable persistence guard BEFORE state mutation
      assert.throws(
        () =>
          hpMgr.updatePlatformFooter(
            'curriculum_server',
            { email: 'blocked@wp5.test' },
            'admin@wp5.test',
            { tenantId: 'platform', role: 'super_admin' }
          ),
        isDurable503Error
      );
      assert.equal(JSON.stringify(hpMgr.getPlatformFooter('curriculum_server')), beforeFooter);
      assert.equal(fs.existsSync(hpDir), false);
    });
  });
});

// =============================================================================
// WORKSTREAM C: CONSISTENT HTTP 503 MAPPING & ZERO INTERNAL PATH/STACK LEAKS
// =============================================================================

test('WP5 Workstream C: Commercial and Homepage routers return safe HTTP 503 without leaking filesystem paths or stack traces while preserving 401/403/404', async () => {
  await withTempDirAsync('wp5-http-routes-', async tmpDir => {
    const commercialFile = path.join(tmpDir, 'secret-internal-commercial.json');
    const commercialEngine = new CommercialPlatformEngine({ persistencePath: commercialFile });
    const billingEngine = new BillingRemediationEngine({
      persistencePath: path.join(tmpDir, 'secret-internal-billing.json')
    });
    const paygEngine = new PaygServiceBillingEngine({
      persistencePath: path.join(tmpDir, 'secret-internal-payg.json'),
      centralBilling: billingEngine
    });
    const homepageMgr = new HomepageEngineManager({ baseDir: path.join(tmpDir, 'secret-homepage-dir') });

    const app = express();
    app.use(express.json());

    app.use(
      '/api',
      createCommercialRouter(
        {
          requireSuperAdmin: (req, _res, next) => {
            req.tenantContext = buildSecurityContext({ role: 'super_admin' });
            next();
          },
          requireSchoolAuth: (req, _res, next) => {
            req.tenantContext = buildSecurityContext({ role: 'school_admin' });
            next();
          }
        },
        commercialEngine,
        billingEngine,
        paygEngine
      )
    );

    app.use(
      '/api/v1',
      createHomepageRouter({
        manager: homepageMgr,
        signingConfigured: () => true,
        verifyToken: token => {
          if (token === 'super-token') {
            return { valid: true, context: buildSecurityContext({ role: 'super_admin' }) };
          }
          if (token === 'school-token') {
            return { valid: true, context: buildSecurityContext({ role: 'school_admin' }) };
          }
          return { valid: false, error: 'Invalid token' };
        }
      })
    );

    // Route exercising handleRouteError & expressGlobalErrorHandler directly
    app.post('/api/test/internal-crash', (req: Request, res: Response) => {
      handleRouteError(
        res,
        new Error(`Unexpected crash at /app/secret/config.json\n    at Object.run (/app/server.ts:42:5)`),
        {
          req,
          fallbackStatus: 500
        }
      );
    });

    app.post('/api/test/uncaught-durable', () => {
      throw new DurablePersistenceUnavailableError('UncaughtEngine', '/tmp/should-never-leak.json');
    });

    app.use(expressGlobalErrorHandler);

    await withExpressServer(app, async baseUrl => {
      await withNodeEnvAsync('production', async () => {
        // 1. Commercial route returns HTTP 503 with safe copy and zero path leaks
        const commercialRes = await fetch(`${baseUrl}/api/commercial/usage/events`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tenantId: 'inst-wp5-01',
            serviceId: 'COMM_SMS_STANDARD',
            meterId: 'meter_cmag_sms',
            unit: 'sms_message',
            quantity: 1,
            providerId: 'termii',
            providerCostMinor: 400,
            sourceSystem: 'cmag_messaging',
            sourceReference: 'ref-http-503',
            idempotencyKey: 'idem-http-503',
            processingStatus: 'completed_billable'
          })
        });
        assert.equal(commercialRes.status, 503);
        const commercialBodyText = await commercialRes.text();
        const commercialBody = JSON.parse(commercialBodyText);
        assert.equal(commercialBody.code, 'DURABLE_PERSISTENCE_UNAVAILABLE');
        assert.equal(commercialBody.error, SAFE_DURABLE_PERSISTENCE_CLIENT_MESSAGE);
        assert.equal(commercialBodyText.includes(tmpDir), false);
        assert.equal(commercialBodyText.includes('secret-internal-commercial.json'), false);

        // 2. Homepage route preserves 401 when unauthenticated
        const hpUnauth = await fetch(`${baseUrl}/api/v1/server/landing-footer/curriculum_server`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'noauth@wp5.test' })
        });
        assert.equal(hpUnauth.status, 401);

        // 3. Homepage route preserves 403 when role is unauthorized
        const hpForbidden = await fetch(`${baseUrl}/api/v1/server/landing-footer/curriculum_server`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer school-token'
          },
          body: JSON.stringify({ email: 'forbidden@wp5.test' })
        });
        assert.equal(hpForbidden.status, 403);
        const hpForbiddenBody = await hpForbidden.json();
        assert.equal(hpForbiddenBody.code, 'ACCESS_DENIED');

        // 4. Homepage route returns HTTP 503 with safe copy for authorized production write
        const hpProdWrite = await fetch(`${baseUrl}/api/v1/server/landing-footer/curriculum_server`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer super-token'
          },
          body: JSON.stringify({ email: 'prod@wp5.test' })
        });
        assert.equal(hpProdWrite.status, 503);
        const hpProdText = await hpProdWrite.text();
        const hpProdBody = JSON.parse(hpProdText);
        assert.equal(hpProdBody.code, 'DURABLE_PERSISTENCE_UNAVAILABLE');
        assert.equal(hpProdBody.error, SAFE_DURABLE_PERSISTENCE_CLIENT_MESSAGE);
        assert.equal(hpProdText.includes(tmpDir), false);
        assert.equal(hpProdText.includes('secret-homepage-dir'), false);

        // 5. Internal 500 error never leaks stack traces or container paths
        const crashRes = await fetch(`${baseUrl}/api/test/internal-crash`, { method: 'POST' });
        assert.equal(crashRes.status, 500);
        const crashText = await crashRes.text();
        const crashBody = JSON.parse(crashText);
        assert.equal(crashBody.code, 'INTERNAL_SERVER_ERROR');
        assert.equal(crashBody.error, SAFE_INTERNAL_ERROR_CLIENT_MESSAGE);
        assert.equal(crashText.includes('/app/secret/config.json'), false);
        assert.equal(crashText.includes('server.ts:42'), false);

        // 6. Uncaught DurablePersistenceUnavailableError caught by expressGlobalErrorHandler -> 503
        const uncaughtRes = await fetch(`${baseUrl}/api/test/uncaught-durable`, { method: 'POST' });
        assert.equal(uncaughtRes.status, 503);
        const uncaughtText = await uncaughtRes.text();
        const uncaughtBody = JSON.parse(uncaughtText);
        assert.equal(uncaughtBody.code, 'DURABLE_PERSISTENCE_UNAVAILABLE');
        assert.equal(uncaughtText.includes('should-never-leak.json'), false);

        // 7. Malformed JSON returns 400 INVALID_JSON_PAYLOAD
        const badJsonRes = await fetch(`${baseUrl}/api/test/internal-crash`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"broken": '
        });
        assert.equal(badJsonRes.status, 400);
        const badJsonBody = await badJsonRes.json();
        assert.equal(badJsonBody.code, 'INVALID_JSON_PAYLOAD');
      });
    });
  });
});

// =============================================================================
// WORKSTREAM D: MESSAGING NONBLOCKING BEHAVIOUR & OBSERVABILITY
// =============================================================================

test('WP5 Workstream D: recordIdempotentCmagUsage never blocks SMS/WhatsApp delivery on production persistence failure and emits structured reconciliation observability', async () => {
  await withTempDirAsync('wp5-cmag-bridge-', async tmpDir => {
    const commercial = new CommercialPlatformEngine({
      persistencePath: path.join(tmpDir, 'bridge-commercial.json')
    });
    const billing = new BillingRemediationEngine({
      persistencePath: path.join(tmpDir, 'bridge-billing.json')
    });
    const payg = new PaygServiceBillingEngine({
      persistencePath: path.join(tmpDir, 'bridge-payg.json'),
      centralBilling: billing
    });

    const mockClient: DatabaseClient = {
      query: (async () => ({
        rows: [{ id: 'evt-1' }],
        rowCount: 1,
        command: 'INSERT',
        oid: 0,
        fields: []
      })) as unknown as DatabaseClient['query'],
      release: () => {}
    };

    const capturedFailures: CmagCommercialPersistenceFailureContext[] = [];

    await withNodeEnvAsync('production', async () => {
      // Test SMS channel with throwing callback to prove even callback errors never block delivery
      const smsRes = await recordIdempotentCmagUsage(
        mockClient,
        {
          tenantId: '11111111-1111-4111-8111-111111111111',
          applicationId: 'app_curriculum_flow',
          outboxId: 'outbox-sms-1',
          providerId: 'termii_sms',
          providerMessageId: 'trm-msg-1',
          channel: 'sms',
          classification: 'transactional',
          phase: 'dispatched',
          sentDelta: 1,
          deliveredDelta: 0,
          failedDelta: 0,
          providerCostMinor: 400,
          currency: 'NGN',
          idempotencyKey: 'cmag-wp5-sms-1'
        },
        commercial,
        payg,
        {
          onCommercialPersistenceError: ctx => {
            capturedFailures.push(ctx);
            throw new Error('Observability sink temporarily unavailable');
          }
        }
      );

      assert.equal(smsRes.insertedEvent, true);
      assert.equal(smsRes.dailyAggregated, true);
      assert.equal(smsRes.legacySynced, true);
      assert.equal(smsRes.commercialPersistenceFailed, true);
      assert.equal(smsRes.commercialPersistenceErrorCode, 'DURABLE_PERSISTENCE_UNAVAILABLE');
      assert.equal(smsRes.paygPersistenceFailed, true);
      assert.equal(smsRes.paygPersistenceErrorCode, 'DURABLE_PERSISTENCE_UNAVAILABLE');
      assert.equal(smsRes.reconciliationRequired, true);
      assert.equal(String(smsRes.commercialPersistenceErrorMessage).includes(tmpDir), false);
      assert.equal(String(smsRes.paygPersistenceErrorMessage).includes(tmpDir), false);

      // Test WhatsApp channel as well
      const waRes = await recordIdempotentCmagUsage(
        mockClient,
        {
          tenantId: '11111111-1111-4111-8111-111111111111',
          applicationId: 'app_curriculum_flow',
          outboxId: 'outbox-wa-1',
          providerId: 'meta_whatsapp',
          providerMessageId: 'wamid-1',
          channel: 'whatsapp',
          classification: 'authentication',
          phase: 'dispatched',
          sentDelta: 1,
          deliveredDelta: 0,
          failedDelta: 0,
          providerCostMinor: 600,
          currency: 'NGN',
          idempotencyKey: 'cmag-wp5-wa-1'
        },
        commercial,
        payg,
        {
          onCommercialPersistenceError: ctx => {
            capturedFailures.push(ctx);
          }
        }
      );

      assert.equal(waRes.insertedEvent, true);
      assert.equal(waRes.commercialPersistenceFailed, true);
      assert.equal(waRes.paygPersistenceFailed, true);
      assert.equal(waRes.reconciliationRequired, true);
    });

    assert.equal(capturedFailures.length, 4);
    assert.deepEqual(
      capturedFailures.map(f => `${f.channel}:${f.target}:${f.errorCode}:${f.reconciliationRequired}`),
      [
        'sms:commercial_engine:DURABLE_PERSISTENCE_UNAVAILABLE:true',
        'sms:payg_engine:DURABLE_PERSISTENCE_UNAVAILABLE:true',
        'whatsapp:commercial_engine:DURABLE_PERSISTENCE_UNAVAILABLE:true',
        'whatsapp:payg_engine:DURABLE_PERSISTENCE_UNAVAILABLE:true'
      ]
    );
    for (const failure of capturedFailures) {
      assert.equal(failure.isDurablePersistenceUnavailable, true);
      assert.equal(failure.errorMessage.includes(tmpDir), false);
    }

    // In non-production mode, normal commercial & PAYG recording still succeeds cleanly
    const okRes = await withNodeEnvAsync('test', () =>
      recordIdempotentCmagUsage(
        mockClient,
        {
          tenantId: '11111111-1111-4111-8111-111111111111',
          applicationId: 'app_curriculum_flow',
          outboxId: 'outbox-sms-ok',
          providerId: 'termii',
          providerMessageId: 'trm-msg-ok',
          channel: 'sms',
          classification: 'transactional',
          phase: 'dispatched',
          sentDelta: 1,
          deliveredDelta: 0,
          failedDelta: 0,
          providerCostMinor: 400,
          currency: 'NGN',
          idempotencyKey: 'cmag-wp5-sms-ok'
        },
        commercial,
        payg
      )
    );
    assert.equal(okRes.insertedEvent, true);
    assert.ok(okRes.commercialEventId);
    assert.equal(okRes.commercialPersistenceFailed, undefined);
    assert.equal(okRes.paygPersistenceFailed, undefined);
    assert.equal(okRes.reconciliationRequired, undefined);
  });
});

test('WP5 Workstream D: CmagDeliveryEngine completes tenant SMS delivery in NODE_ENV=production when billing persistence is unavailable and notifies hook', async () => {
  await withTempDirAsync('wp5-cmag-delivery-', async tmpDir => {
    const TENANT_ID = '22222222-2222-4222-8222-222222222222';
    const commercial = new CommercialPlatformEngine({
      persistencePath: path.join(tmpDir, 'delivery-commercial.json')
    });
    const billing = new BillingRemediationEngine({
      persistencePath: path.join(tmpDir, 'delivery-billing.json')
    });
    const payg = new PaygServiceBillingEngine({
      persistencePath: path.join(tmpDir, 'delivery-payg.json'),
      centralBilling: billing
    });
    const observed: CmagCommercialPersistenceFailureContext[] = [];

    const { pool, state } = createMockCmagPool();
    const registry = new MessagingProviderRegistry(
      {},
      {
        fetch: async () =>
          new Response(JSON.stringify({ status: 'success', data: { message_id: 'sc_wp5_prod_1' } }), {
            status: 200
          }),
        push: async () => ({ statusCode: 201, body: '', headers: {} })
      }
    );

    const engine = new CmagDeliveryEngine(pool, registry, () => 0.5, {
      commercialEngine: commercial,
      paygEngine: payg,
      onCommercialPersistenceError: ctx => observed.push(ctx)
    });

    const platform = buildPlatformPrincipal();
    const tenantPrincipal = buildTenantPrincipal(TENANT_ID);

    await engine.upsertProviderConfig(platform, 'sendchamp', {
      enabled: true,
      environment: 'production',
      credentials: {
        apiKey: 'sc_wp5_secret_key',
        webhookSecret: 'sc_wp5_secret_wh',
        smsSenderName: 'EduNotice',
        smsRoute: 'dnd',
        whatsappSender: '+2348090001122'
      }
    });
    state.tenantConfigs.set(TENANT_ID, {
      tenant_id: TENANT_ID,
      suspended: false,
      daily_quota: 50,
      monthly_quota: 500,
      monthly_budget_minor: null
    });

    await withNodeEnvAsync('production', async () => {
      const queued = await engine.enqueueTenantMessage(tenantPrincipal, {
        scope: 'school',
        tenantId: TENANT_ID,
        applicationId: 'app_curriculum_flow',
        environment: 'production',
        classification: 'authentication',
        category: 'authentication',
        purpose: 'login_otp',
        request: { channel: 'sms', to: '+2348012345678', message: 'OTP 778899' }
      });

      const dispatched = await engine.dispatchOneTenant(platform);
      assert.equal(dispatched?.id, queued.outboxId);
      assert.equal(dispatched?.status, 'provider_accepted');
    });

    assert.equal(observed.length, 2);
    assert.deepEqual(
      observed.map(item => item.target).sort(),
      ['commercial_engine', 'payg_engine']
    );
    assert.equal(fs.existsSync(path.join(tmpDir, 'delivery-commercial.json')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'delivery-payg.json')), false);
  });
});

test('WP5 Part A Remediation: sanitizeClientErrorMessage and handleRouteError redact DB URIs, Bearer tokens, and secret assignments while preserving 404/503 status codes', async () => {
  assert.equal(
    sanitizeClientErrorMessage(
      'Connection failed: postgresql://runtime_user:supersecret@db.example.supabase.co:5432/postgres',
      'Safe fallback'
    ),
    'Safe fallback'
  );
  assert.equal(
    sanitizeClientErrorMessage('Upstream rejected Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'Safe fallback'),
    'Safe fallback'
  );
  assert.equal(
    sanitizeClientErrorMessage('Invalid config password=topsecretvalue123', 'Safe fallback'),
    'Safe fallback'
  );
  assert.equal(
    sanitizeClientErrorMessage('Rejected key sk_live_example_1234567890', 'Safe fallback'),
    'Safe fallback'
  );
  assert.equal(
    sanitizeClientErrorMessage('Document doc-404 was not found.', 'Safe fallback'),
    'Document doc-404 was not found.'
  );

  const app = express();
  app.get('/test/evidence-404', (req: Request, res: Response) => {
    handleRouteError(res, new Error('Evidence record not found'), {
      req,
      fallbackStatus: 404,
      fallbackCode: 'DOCUMENT_NOT_FOUND',
      fallbackMessage: 'Evidence document not found.'
    });
  });
  app.get('/test/evidence-secret-leak', (req: Request, res: Response) => {
    handleRouteError(res, new Error('Failed reading postgres://admin:pw@host:5432/app'), {
      req,
      fallbackStatus: 404,
      fallbackCode: 'DOCUMENT_NOT_FOUND',
      fallbackMessage: 'Evidence document not found.'
    });
  });
  app.get('/test/audit-503', (req: Request, res: Response) => {
    handleRouteError(
      res,
      new DurablePersistenceUnavailableError('ServerAuditLedger', '/app/data/audit_ledger/ledger.jsonl'),
      {
        req,
        fallbackStatus: 503,
        fallbackCode: 'AUDIT_LOG_UNAVAILABLE',
        fallbackMessage: 'Durable audit log retrieval failed.',
        exposeClientErrorMessage: false,
        includeTimestamp: true
      }
    );
  });
  app.use(expressGlobalErrorHandler);

  await withExpressServer(app, async baseUrl => {
    const res404 = await fetch(`${baseUrl}/test/evidence-404`);
    assert.equal(res404.status, 404);
    const body404 = (await res404.json()) as Record<string, unknown>;
    assert.equal(body404.code, 'DOCUMENT_NOT_FOUND');
    assert.equal(body404.error, 'Evidence record not found');

    const resLeak = await fetch(`${baseUrl}/test/evidence-secret-leak`);
    assert.equal(resLeak.status, 404);
    const bodyLeak = (await resLeak.json()) as Record<string, unknown>;
    assert.equal(bodyLeak.error, 'Evidence document not found.');
    assert.equal(JSON.stringify(bodyLeak).includes('postgres://'), false);

    const res503 = await fetch(`${baseUrl}/test/audit-503`);
    assert.equal(res503.status, 503);
    const body503 = (await res503.json()) as Record<string, unknown>;
    assert.equal(body503.code, 'DURABLE_PERSISTENCE_UNAVAILABLE');
    assert.equal(body503.error, SAFE_DURABLE_PERSISTENCE_CLIENT_MESSAGE);
    assert.equal(JSON.stringify(body503).includes('/app/data'), false);
  });
});

