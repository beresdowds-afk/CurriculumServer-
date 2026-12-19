import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { evaluateProductionCapabilityGate } from './capabilities/productionCapabilityRegistry';
import { createCfipreAilRouter } from './cfipre/ail/routes';
import { CfipreAiIntelligenceService } from './cfipre/ail/cfipreAilService';
import { createCfipreRouter } from './cfipre/routes';
import { CfipreProvisioningEngine } from './cfipre/provisioningEngine';
import { CommercialPlatformEngine } from './commercial/commercialPlatformEngine';
import {
  CustomerAuthAndOnboardingService,
  CustomerOnboardingError,
  type PublishedCatalogSnapshotForOnboarding
} from './onboarding/customerAuthAndOnboardingService';
import type { DatabasePool } from './db/postgres';
import { CustomerSelfServicePortalGate } from '../src/components/CustomerSelfServicePortalGate';

async function withServer(
  app: express.Express,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

function createMockDurableStatePool(): {
  pool: DatabasePool;
  store: Map<string, { payload_json: unknown; payload_sha256: string; version: number; updated_by: string; created_at: string; updated_at: string }>;
} {
  const store = new Map<string, { payload_json: unknown; payload_sha256: string; version: number; updated_by: string; created_at: string; updated_at: string }>();

  const runQuery = async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    if (
      normalized === 'BEGIN' ||
      normalized === 'COMMIT' ||
      normalized === 'ROLLBACK' ||
      normalized.startsWith('SELECT set_config')
    ) {
      return { rows: [], rowCount: 0 };
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.durable_engine_states')) {
      const [engineName, tenantScope, stateKey] = params as [string, string, string];
      const key = `${engineName}::${tenantScope}::${stateKey}`;
      const row = store.get(key);
      if (!row) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            engine_name: engineName,
            tenant_scope: tenantScope,
            state_key: stateKey,
            payload_json: row.payload_json,
            payload_sha256: row.payload_sha256,
            version: row.version,
            updated_by: row.updated_by,
            created_at: row.created_at,
            updated_at: row.updated_at
          }
        ],
        rowCount: 1
      };
    }
    if (normalized.includes('INSERT INTO control_plane.durable_engine_states')) {
      const [engineName, tenantScope, stateKey, payloadJson, payloadSha256, updatedBy] = params as [
        string,
        string,
        string,
        string,
        string,
        string
      ];
      const key = `${engineName}::${tenantScope}::${stateKey}`;
      const existing = store.get(key);
      const nextVersion = (existing?.version ?? 0) + 1;
      const now = new Date().toISOString();
      const parsed = typeof payloadJson === 'string' ? JSON.parse(payloadJson) : payloadJson;
      const record = {
        payload_json: parsed,
        payload_sha256: payloadSha256 || 'test-sha256',
        version: nextVersion,
        updated_by: updatedBy || 'test',
        created_at: existing?.created_at ?? now,
        updated_at: now
      };
      store.set(key, record);
      return {
        rows: [
          {
            engine_name: engineName,
            tenant_scope: tenantScope,
            state_key: stateKey,
            ...record
          }
        ],
        rowCount: 1
      };
    }
    return { rows: [], rowCount: 0 };
  };

  const client = {
    query: runQuery,
    release: () => {}
  };

  const pool = {
    query: runQuery,
    connect: async () => client
  } as unknown as DatabasePool;

  return { pool, store };
}

function createMockOnboardingPool() {
  const applications = new Map<string, Record<string, unknown>>();

  const query = async (sql: string, params: unknown[] = []) => {
    const norm = sql.replace(/\s+/g, ' ').trim();

    if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK' || norm.startsWith('SELECT set_config')) {
      return { rows: [], rowCount: 0 };
    }

    if (norm.startsWith('SELECT * FROM production.customer_onboarding_applications WHERE customer_id = $1')) {
      const [customerId] = params as [string];
      const rows = Array.from(applications.values()).filter(r => r.customer_id === customerId);
      return { rows, rowCount: rows.length };
    }

    if (norm.startsWith('SELECT * FROM production.customer_onboarding_applications WHERE id = $1 FOR UPDATE')) {
      const [appId] = params as [string];
      const row = applications.get(appId);
      return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.startsWith('SELECT * FROM production.customer_onboarding_applications WHERE id = $1 AND customer_id = $2')) {
      const [appId, customerId] = params as [string, string];
      const row = applications.get(appId);
      if (row && row.customer_id === customerId) {
        return { rows: [row], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes('INSERT INTO production.customer_onboarding_applications')) {
      const id = String(params[0]);
      const now = new Date().toISOString();
      const row: Record<string, unknown> = {
        id,
        customer_id: params[1],
        institution_name: params[2],
        institution_slug: params[3],
        school_type: params[4],
        country: params[5],
        state_province: params[6],
        city: params[7],
        official_email: params[8],
        official_phone: params[9],
        representative_name: params[10],
        representative_email: params[11],
        representative_role: params[12],
        application_family: params[13],
        selected_suites: params[14] || [],
        selected_features: params[15] || [],
        selected_child_capabilities: params[16] || [],
        canonical_composition_json: JSON.parse(String(params[17] || '{}')),
        composition_hash: params[18],
        architecture_preferences_json: JSON.parse(String(params[19] || '{}')),
        current_step: params[20],
        draft_payload_json: JSON.parse(String(params[21] || '{}')),
        activation_status: 'draft',
        verification_status: 'pending_review',
        verification_case_id: null,
        representative_kyc_grace_until: null,
        created_at: now,
        updated_at: now
      };
      applications.set(id, row);
      return { rows: [row], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE production.customer_onboarding_applications SET activation_status = $2')) {
      const [appId, activationStatus] = params as [string, string];
      const row = applications.get(appId);
      if (!row) return { rows: [], rowCount: 0 };
      row.activation_status = activationStatus;
      row.updated_at = new Date().toISOString();
      return { rows: [row], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE production.customer_onboarding_applications SET institution_name =')) {
      const [appId] = params as [string];
      const row = applications.get(appId);
      if (!row) {
        return { rows: [], rowCount: 0 };
      }
      row.institution_name = params[1];
      row.institution_slug = params[2];
      row.current_step = params[19];
      row.draft_payload_json = JSON.parse(String(params[20] || '{}'));
      row.updated_at = new Date().toISOString();
      return { rows: [row], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  };

  return {
    query,
    connect: async () => ({ query, release: () => {} })
  } as unknown as DatabasePool;
}

// ============================================================================
// BLOCKER 1: CFIPRE & CFIPRE-AIL Capability Registration + Fail-Closed DB
// ============================================================================

test('Blocker 1: Production capability gate allows all CFIPRE, CFIPRE-AIL, customer submit, and activation preview routes', () => {
  const routes: Array<[string, string]> = [
    ['GET', '/cfipre/ail/catalog'],
    ['POST', '/cfipre/ail/sessions'],
    ['GET', '/cfipre/ail/sessions/sess_1'],
    ['POST', '/cfipre/ail/sessions/sess_1/messages'],
    ['POST', '/cfipre/ail/sessions/sess_1/select-option'],
    ['POST', '/cfipre/ail/sessions/sess_1/approval'],
    ['POST', '/cfipre/ail/sessions/sess_1/submit'],
    ['GET', '/cfipre/applications'],
    ['POST', '/cfipre/readiness/evaluate'],
    ['POST', '/cfipre/provisioning/requests'],
    ['GET', '/cfipre/provisioning/requests/req_1'],
    ['GET', '/cfipre/provisioning/runs/run_1'],
    ['POST', '/customer/onboarding/applications/submit'],
    ['POST', '/customer/onboarding/applications/11111111-1111-4111-8111-111111111111/submit'],
    ['GET', '/schools/activation/preview']
  ];

  for (const [method, routePath] of routes) {
    const decision = evaluateProductionCapabilityGate(method, routePath);
    assert.equal(
      decision.allowed,
      true,
      `Expected production capability gate to allow ${method} ${routePath} (got: ${'reason' in decision ? decision.reason : 'unknown'})`
    );
  }
});

test('Blocker 1: CFIPRE-AIL router enforces auth (401) and fails closed with 503 DATABASE_UNAVAILABLE in production mode when DB pool is missing', async () => {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/cfipre/ail',
    createCfipreAilRouter({
      service: new CfipreAiIntelligenceService({
        cfipreEngine: new CfipreProvisioningEngine(),
        commercialEngine: new CommercialPlatformEngine()
      }),
      getPool: () => undefined,
      requireDurablePersistence: true,
      verifyTenantToken: (token: string) =>
        token === 'valid-customer-token'
          ? { userId: 'cust_1', email: 'owner@school.edu.ng', role: 'customer', tenantId: 'ten_1' }
          : null
    })
  );

  await withServer(app, async (baseUrl) => {
    const unauth = await fetch(`${baseUrl}/api/v1/cfipre/ail/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schoolName: 'Greenfield Academy' })
    });
    assert.equal(unauth.status, 401);

    const noDb = await fetch(`${baseUrl}/api/v1/cfipre/ail/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-customer-token'
      },
      body: JSON.stringify({ schoolName: 'Greenfield Academy', initialMessage: '500 students in Lagos' })
    });
    assert.equal(noDb.status, 503);
    const body = (await noDb.json()) as { code?: string };
    assert.equal(body.code, 'DATABASE_UNAVAILABLE');
  });
});

test('Blocker 1: CFIPRE-AIL persists session to PostgreSQL durable_engine_states and hydrates across router restarts', async () => {
  const { pool, store } = createMockDurableStatePool();
  const verifyTenantToken = (token: string) =>
    token === 'valid-customer-token'
      ? { userId: 'cust_1', email: 'owner@school.edu.ng', role: 'customer', tenantId: 'ten_1' }
      : null;

  // Instance 1 creates session
  const app1 = express();
  app1.use(express.json());
  app1.use(
    '/api/v1/cfipre/ail',
    createCfipreAilRouter({
      service: new CfipreAiIntelligenceService({
        cfipreEngine: new CfipreProvisioningEngine(),
        commercialEngine: new CommercialPlatformEngine()
      }),
      getPool: () => pool,
      requireDurablePersistence: true,
      verifyTenantToken
    })
  );

  let createdSessionId = '';
  await withServer(app1, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/v1/cfipre/ail/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-customer-token'
      },
      body: JSON.stringify({
        schoolName: 'Horizon College Lagos',
        initialMessage: 'Secondary school with 800 students and 50 teachers in Lagos'
      })
    });
    assert.equal(res.status, 201);
    const json = (await res.json()) as { session?: { sessionId?: string }; data?: { session?: { sessionId?: string } } };
    createdSessionId = json.session?.sessionId || json.data?.session?.sessionId || '';
    assert.ok(createdSessionId);
  });

  assert.ok(
    Array.from(store.keys()).some(k => k.startsWith('cfipre_ail_session::') && k.endsWith(`::${createdSessionId}`)),
    'Session must be persisted in durable_engine_states'
  );

  // Instance 2 (fresh in-memory engine) hydrates the session from PostgreSQL
  const app2 = express();
  app2.use(express.json());
  app2.use(
    '/api/v1/cfipre/ail',
    createCfipreAilRouter({
      service: new CfipreAiIntelligenceService({
        cfipreEngine: new CfipreProvisioningEngine(),
        commercialEngine: new CommercialPlatformEngine()
      }),
      getPool: () => pool,
      requireDurablePersistence: true,
      verifyTenantToken
    })
  );

  await withServer(app2, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/v1/cfipre/ail/sessions/${encodeURIComponent(createdSessionId)}`, {
      headers: { Authorization: 'Bearer valid-customer-token' }
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { session?: { sessionId?: string }; data?: { session?: { sessionId?: string } } };
    assert.equal(json.session?.sessionId || json.data?.session?.sessionId, createdSessionId);
  });
});

test('Blocker 1: CFIPRE provisioning router enforces authentication (401), admin RBAC (403), and fail-closed DB (503)', async () => {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/cfipre',
    createCfipreRouter({
      getPool: () => undefined,
      requireDurablePersistence: true,
      verifyTenantToken: (token: string) => {
        if (token === 'tenant-user-token') {
          return {
            userId: 'usr_1',
            tenantId: 'ten_a',
            email: 'admin@schoola.edu.ng',
            role: 'school_admin'
          };
        }
        return null;
      }
    })
  );

  await withServer(app, async (baseUrl) => {
    // Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/api/v1/cfipre/readiness/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(unauth.status, 401);

    // Authenticated tenant user attempting admin-only migration execute -> 403
    const forbidden = await fetch(`${baseUrl}/api/v1/cfipre/migrations/execute`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tenant-user-token'
      },
      body: JSON.stringify({ tenantId: 'ten_a' })
    });
    assert.equal(forbidden.status, 403);

    // Authenticated tenant user on readiness evaluate without DB -> 503 DATABASE_UNAVAILABLE
    const noDb = await fetch(`${baseUrl}/api/v1/cfipre/readiness/evaluate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tenant-user-token'
      },
      body: JSON.stringify({
        applicationId: 'app_curriculum_flow',
        selectedFeatureIds: ['school_instance_iam']
      })
    });
    assert.equal(noDb.status, 503);
    const body = (await noDb.json()) as { code?: string };
    assert.equal(body.code, 'DATABASE_UNAVAILABLE');
  });
});

// ============================================================================
// BLOCKERS 2 & 3: Customer Self-Service Submission, Idempotency & Price Book
// ============================================================================

test('Blockers 2 & 3: Customer provisioning request succeeds with unpublished catalog (no fabricated prices), enforces idempotency and human approval', async () => {
  const pool = createMockOnboardingPool();
  const service = new CustomerAuthAndOnboardingService(pool);

  const unpublishedCatalog: PublishedCatalogSnapshotForOnboarding = {
    available: false,
    versionCode: null,
    priceBookVersionId: null,
    currency: 'NGN',
    publicPlans: []
  };

  const payload = {
    idempotencyKey: 'idem_school_submit_001',
    institutionName: 'Crescent Academy Abuja',
    schoolType: 'Secondary School',
    country: 'Nigeria',
    stateProvince: 'FCT Abuja',
    city: 'Abuja',
    officialEmail: 'info@crescent.edu.ng',
    representativeName: 'Dr. Fatima Usman',
    representativeEmail: 'principal@crescent.edu.ng',
    representativeRole: 'principal',
    selectedSuites: ['administration', 'teaching'] as Array<'administration' | 'teaching'>
  };

  const first = await service.submitCustomerProvisioningRequest(
    'cust_100',
    'principal@crescent.edu.ng',
    payload,
    unpublishedCatalog
  );

  assert.equal(first.idempotentReplay, false);
  assert.equal(first.humanApprovalRequired, true);
  assert.equal(first.autonomousInfrastructureProvisioningAllowed, false);
  assert.equal(first.commercialCatalogStatus, 'quotation_requested_unpublished_catalog');
  assert.equal(first.application.activationStatus, 'registration_received');

  // Identical idempotency replay returns same reference
  const replay = await service.submitCustomerProvisioningRequest(
    'cust_100',
    'principal@crescent.edu.ng',
    { ...payload, applicationId: first.application.id },
    unpublishedCatalog
  );
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.requestReference, first.requestReference);

  // Conflicting payload with same idempotencyKey rejects with 409 IDEMPOTENCY_CONFLICT
  await assert.rejects(
    () =>
      service.submitCustomerProvisioningRequest(
        'cust_100',
        'principal@crescent.edu.ng',
        { ...payload, applicationId: first.application.id, institutionName: 'Altered Name Academy' },
        unpublishedCatalog
      ),
    (err: unknown) =>
      err instanceof CustomerOnboardingError &&
      err.httpStatus === 409 &&
      err.code === 'IDEMPOTENCY_CONFLICT'
  );
});

test('Blockers 2 & 3: Published commercial catalog rejects unknown plans (422) and stale price book versions (409)', async () => {
  const pool = createMockOnboardingPool();
  const service = new CustomerAuthAndOnboardingService(pool);

  const publishedCatalog: PublishedCatalogSnapshotForOnboarding = {
    available: true,
    versionCode: 'NG-2026.1',
    priceBookVersionId: 'pb_ng_2026_1',
    currency: 'NGN',
    publicPlans: [
      {
        serviceId: 'plan_school_standard',
        name: 'Standard School Plan',
        isCustomQuote: false
      }
    ]
  };

  const baseInput = {
    institutionName: 'Summit Grammar School',
    officialEmail: 'info@summit.edu.ng',
    representativeName: 'Mr. Chinedu Okafor',
    representativeEmail: 'principal@summit.edu.ng'
  };

  // Invalid plan -> 422
  await assert.rejects(
    () =>
      service.submitCustomerProvisioningRequest(
        'cust_200',
        'principal@summit.edu.ng',
        {
          ...baseInput,
          idempotencyKey: 'idem_bad_plan',
          commercialSelection: {
            planServiceId: 'non_existent_plan',
            priceBookVersionCode: 'NG-2026.1',
            commercialModel: 'annual'
          }
        },
        publishedCatalog
      ),
    (err: unknown) =>
      err instanceof CustomerOnboardingError &&
      err.httpStatus === 422 &&
      err.code === 'INVALID_COMMERCIAL_PLAN'
  );

  // Stale price book version -> 409
  await assert.rejects(
    () =>
      service.submitCustomerProvisioningRequest(
        'cust_200',
        'principal@summit.edu.ng',
        {
          ...baseInput,
          idempotencyKey: 'idem_stale_pb',
          commercialSelection: {
            planServiceId: 'plan_school_standard',
            priceBookVersionCode: 'NG-2025.0-OLD',
            commercialModel: 'annual'
          }
        },
        publishedCatalog
      ),
    (err: unknown) =>
      err instanceof CustomerOnboardingError &&
      err.httpStatus === 409 &&
      err.code === 'STALE_PRICE_BOOK_VERSION'
  );

  // Valid published plan -> accepted and bound
  const valid = await service.submitCustomerProvisioningRequest(
    'cust_200',
    'principal@summit.edu.ng',
    {
      ...baseInput,
      idempotencyKey: 'idem_valid_plan',
      commercialSelection: {
        planServiceId: 'plan_school_standard',
        priceBookVersionCode: 'NG-2026.1',
        commercialModel: 'annual'
      }
    },
    publishedCatalog
  );
  assert.equal(valid.commercialCatalogStatus, 'validated_against_published_catalog');
  assert.equal(valid.humanApprovalRequired, true);
});

// ============================================================================
// BLOCKERS 4, 5, 6, 7 & 8: Frontend Security & Routing Contract Verification
// ============================================================================

test('Blocker 4: CustomerSelfServicePortalGate renders Customer IAM sign-in UI isolated from PlatformAdminLoginGate', () => {
  const html = renderToStaticMarkup(
    React.createElement(CustomerSelfServicePortalGate, { onBackToHomepage: () => {} })
  );
  assert.match(html, /Customer Self-Service Portal/);
  assert.match(html, /Central Customer IAM/);
  assert.doesNotMatch(html, /Platform Administration Plane|Security Key|CONTROL_PLANE_SECRET/i);

  const serverAppSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/curriculum-server/src/App.tsx'),
    'utf8'
  );
  assert.match(serverAppSrc, /onOpenCustomerPortalLogin=\{handleOpenCustomerSelfService\}/);
  assert.match(serverAppSrc, /viewMode === 'customer_self_service'/);
  assert.match(serverAppSrc, /CustomerSelfServicePortalGate/);
});

test('Blocker 5: SchoolAdminAccessPage resolves activation token via previewSchoolActivation and mounts SchoolAuthPortal', () => {
  const mainSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/curriculum-flow/src/main.tsx'),
    'utf8'
  );
  assert.match(mainSrc, /applicationInstanceId=\{applicationInstanceIdParam\}/);
  assert.match(mainSrc, /onOpenWorkspace=/);
  assert.match(mainSrc, /initialAuthenticatedSchool=\{handoffAuthenticatedSchool\}/);

  const accessPageSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/SchoolAdminAccessPage.tsx'),
    'utf8'
  );
  assert.match(accessPageSrc, /previewSchoolActivation\(activationToken\)/);
  assert.match(accessPageSrc, /setResolvedApplicationInstanceId\(preview\.applicationInstanceId\)/);
  assert.match(accessPageSrc, /getPublicSchoolAuthConfig\(tenantId,\s*resolvedApplicationInstanceId\)/);
  assert.match(accessPageSrc, /initialScreen=\{/);
  assert.match(accessPageSrc, /'account_activation'/);
});

test('Blockers 6 & 7: Zero mock login bypasses, zero hardcoded tenant-apex-01, and zero MOCK_USERS production identity', () => {
  const flowHomeSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/CurriculumFlowPublicHome.tsx'),
    'utf8'
  );
  assert.doesNotMatch(flowHomeSrc, /tenant-apex-01/);
  assert.doesNotMatch(flowHomeSrc, /unifiedApiClient\.loginSchool\(/);
  assert.doesNotMatch(flowHomeSrc, /optional for campus preview/i);
  assert.match(flowHomeSrc, /unifiedApiClient\.loginSchoolAdministrator\(/);

  const instanceHomeSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/InstanceBrandedHomepage.tsx'),
    'utf8'
  );
  assert.doesNotMatch(instanceHomeSrc, /unifiedApiClient\.loginSchool\(/);
  assert.match(instanceHomeSrc, /unifiedApiClient\.loginSchoolAdministrator\(/);
  assert.match(instanceHomeSrc, /type="password"/);

  const flowAppSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/curriculum-flow/src/App.tsx'),
    'utf8'
  );
  assert.doesNotMatch(flowAppSrc, /MOCK_USERS/);
  assert.doesNotMatch(flowAppSrc, /tenant-apex-01/);
  assert.match(flowAppSrc, /buildAuthenticatedUserProfile/);
  assert.match(flowAppSrc, /if \(!authenticatedSchool \|\| !currentUser\)/);
  assert.match(flowAppSrc, /<SchoolAdminAccessPage/);

  const flowHeaderSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/curriculum-flow/src/components/CurriculumFlowHeader.tsx'),
    'utf8'
  );
  assert.doesNotMatch(flowHeaderSrc, /MOCK_USERS/);
  assert.match(flowHeaderSrc, /onSignOut/);
});

test('Blocker 8: ProvisionSchoolModal uses real backend provisioning without setTimeout simulation or hardcoded NGN prices', () => {
  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ProvisionSchoolModal.tsx'),
    'utf8'
  );
  assert.doesNotMatch(modalSrc, /setTimeout\(\(\) => \{\s*const appId/);
  assert.doesNotMatch(modalSrc, /₦120,000|₦1,152,000|₦350,000/);
  assert.match(modalSrc, /unifiedApiClient\.provisionSchool\(/);
  assert.match(modalSrc, /commercialBillingClient\s*\.getActiveCatalog\(/);

  const legacyWizardSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/UniversalCustomerOnboardingWizard.tsx'),
    'utf8'
  );
  assert.match(legacyWizardSrc, /@deprecated/);
});
