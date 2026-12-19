import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommercialPlatformEngine } from './commercialPlatformEngine';
import { createCommercialRouter } from './commercialRoutes';
import { createCommercialAuthAdapters, type CommercialPlatformSessionCookie } from './commercialAuthAdapters';
import { BillingRemediationEngine } from '../billing/billingRemediationEngine';
import { PaygServiceBillingEngine } from '../billing/paygServiceBillingEngine';
import { ServerTenantTokenService } from '../tenantTokenService';
import { CurriculumServerPublicHome } from '../../src/components/CurriculumServerPublicHome';
import type { DatabasePool } from '../db/postgres';

interface MockPgState {
  durableRows: Map<
    string,
    {
      engine_name: string;
      tenant_scope: string;
      state_key: string;
      payload_json: string;
      payload_sha256: string;
      version: number;
      updated_by: string;
      created_at: string;
      updated_at: string;
    }
  >;
  priceBookVersions: Map<string, Record<string, unknown>>;
  priceBookItems: Map<string, Record<string, unknown>>;
  priceAuditLogs: Array<Record<string, unknown>>;
  failNextWrite: boolean;
}

function createSchemaValidatedMockPostgresPool(): { pool: DatabasePool; db: MockPgState } {
  const db: MockPgState = {
    durableRows: new Map(),
    priceBookVersions: new Map(),
    priceBookItems: new Map(),
    priceAuditLogs: [],
    failNextWrite: false
  };

  let versionUuidSeq = 1;

  const runQuery = async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    // Reject legacy nonexistent columns immediately (guards against Migration 069/084 drift)
    assert.ok(
      !normalized.includes('annual_discount_percent'),
      `SQL referenced nonexistent column annual_discount_percent: ${normalized}`
    );
    assert.ok(
      !normalized.includes('monthly_instalment_surcharge_percent'),
      `SQL referenced nonexistent column monthly_instalment_surcharge_percent: ${normalized}`
    );
    assert.ok(
      !normalized.includes('lease_deposit_percent'),
      `SQL referenced nonexistent column lease_deposit_percent: ${normalized}`
    );

    if (
      normalized === 'BEGIN' ||
      normalized === 'COMMIT' ||
      normalized === 'ROLLBACK' ||
      normalized.startsWith('SELECT set_config')
    ) {
      return { rows: [], rowCount: 0 };
    }

    // 1. control_plane.durable_engine_states
    if (normalized.includes('control_plane.durable_engine_states')) {
      if (normalized.startsWith('SELECT')) {
        const [engineName, tenantScope, stateKey] = params as [string, string, string];
        const row = db.durableRows.get(`${engineName}::${tenantScope}::${stateKey}`);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (db.failNextWrite) {
        db.failNextWrite = false;
        const err = new Error('connect ECONNREFUSED 127.0.0.1:5432') as Error & { code: string };
        err.code = 'ECONNREFUSED';
        throw err;
      }
      if (normalized.startsWith('INSERT INTO control_plane.durable_engine_states')) {
        const [engineName, tenantScope, stateKey, payloadJson, payloadSha256, updatedBy] =
          params as [string, string, string, string, string, string];
        const pk = `${engineName}::${tenantScope}::${stateKey}`;
        const existing = db.durableRows.get(pk);
        if (normalized.includes('DO NOTHING') && existing) {
          return { rows: [], rowCount: 0 };
        }
        const now = new Date().toISOString();
        const next = existing
          ? {
              ...existing,
              payload_json: payloadJson,
              payload_sha256: payloadSha256,
              version: existing.version + 1,
              updated_by: updatedBy,
              updated_at: now
            }
          : {
              engine_name: engineName,
              tenant_scope: tenantScope,
              state_key: stateKey,
              payload_json: payloadJson,
              payload_sha256: payloadSha256,
              version: 1,
              updated_by: updatedBy,
              created_at: now,
              updated_at: now
            };
        db.durableRows.set(pk, next);
        return { rows: [next], rowCount: 1 };
      }
      if (normalized.startsWith('UPDATE control_plane.durable_engine_states')) {
        const [engineName, tenantScope, stateKey, payloadJson, payloadSha256, updatedBy, expectedVersion] =
          params as [string, string, string, string, string, string, number];
        const pk = `${engineName}::${tenantScope}::${stateKey}`;
        const existing = db.durableRows.get(pk);
        if (!existing || existing.version !== expectedVersion) {
          return { rows: [], rowCount: 0 };
        }
        const updated = {
          ...existing,
          payload_json: payloadJson,
          payload_sha256: payloadSha256,
          version: existing.version + 1,
          updated_by: updatedBy,
          updated_at: new Date().toISOString()
        };
        db.durableRows.set(pk, updated);
        return { rows: [updated], rowCount: 1 };
      }
    }

    // 2. billing.price_book_versions (Migrations 069 & 084)
    if (normalized.includes('billing.price_book_versions')) {
      if (normalized.startsWith('UPDATE billing.price_book_versions SET version_code =')) {
        const [marketCode, nextCode, draftCode] = params as [string, string, string];
        const existingDraft = db.priceBookVersions.get(draftCode);
        if (existingDraft && existingDraft.market_code === marketCode && !db.priceBookVersions.has(nextCode)) {
          db.priceBookVersions.delete(draftCode);
          existingDraft.version_code = nextCode;
          db.priceBookVersions.set(nextCode, existingDraft);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('UPDATE billing.price_book_versions')) {
        const [marketCode, versionCode] = params as [string, string];
        let count = 0;
        for (const row of db.priceBookVersions.values()) {
          if (row.market_code === marketCode && row.status === 'published' && row.version_code !== versionCode) {
            row.status = 'superseded';
            row.superseded_at = new Date().toISOString();
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
      }
      if (normalized.startsWith('INSERT INTO billing.price_book_versions')) {
        assert.ok(normalized.includes('annual_discount_bps'));
        assert.ok(normalized.includes('monthly_instalment_surcharge_bps'));
        const versionCode = String(params[0]);
        const existing = db.priceBookVersions.get(versionCode);
        const id = (existing?.id as string) || `00000000-0000-4000-8000-${String(versionUuidSeq++).padStart(12, '0')}`;
        const row: Record<string, unknown> = {
          id,
          version_code: params[0],
          market_code: params[1],
          currency: params[2],
          status: params[3],
          annual_discount_bps: params[4],
          monthly_instalment_surcharge_bps: params[5],
          monthly_instalments_per_term: params[6],
          terms_per_academic_year: params[7],
          rounding_policy: params[8],
          effective_from: params[9],
          effective_to: params[10],
          change_reason: params[11],
          created_by: params[12],
          submitted_by: params[13],
          submitted_at: params[14],
          approved_by: params[15],
          approved_at: params[16],
          rejected_by: params[17],
          rejected_at: params[18],
          rejection_reason: params[19],
          published_by: params[20],
          published_at: params[21],
          superseded_at: params[22]
        };
        db.priceBookVersions.set(versionCode, row);
        return { rows: [{ id }], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT')) {
        return { rows: Array.from(db.priceBookVersions.values()), rowCount: db.priceBookVersions.size };
      }
    }

    // 3. billing.price_book_items (Migrations 069 & 084)
    if (normalized.includes('billing.price_book_items')) {
      if (normalized.startsWith('INSERT INTO billing.price_book_items')) {
        assert.ok(normalized.includes('lease_deposit_bps'));
        assert.ok(normalized.includes('version_number'));
        assert.ok(normalized.includes('$27::text[]'));
        assert.ok(Array.isArray(params[26]), 'dependencies must be passed as a text[] string array');
        const dbApproval = String(params[30]);
        assert.ok(
          ['DRAFT — PENDING FINANCE SIGN-OFF', 'APPROVED', 'PUBLISHED', 'ARCHIVED'].includes(dbApproval),
          `approval_status '${dbApproval}' must satisfy Migration 069 CHECK constraint`
        );
        const key = `${params[0]}::${params[1]}`;
        const row: Record<string, unknown> = {
          id: `item_${params[1]}`,
          price_book_version_id: params[0],
          service_id: params[1],
          item_category: params[2],
          canonical_suite_id: params[3],
          canonical_feature_id: params[4],
          parent_suite_id: params[5],
          display_name: params[6],
          description: params[7],
          currency: params[8],
          billing_model: params[9],
          billing_unit: params[10],
          billing_frequency: params[11],
          amount_minor: params[12],
          first_suite_min_minor: params[13],
          additional_suite_minor: params[14],
          three_term_price_minor: params[15],
          annual_price_minor: params[16],
          one_time_acquisition_minor: params[17],
          lease_to_own_price_minor: params[18],
          lease_deposit_bps: params[19],
          lease_duration_months: params[20],
          estimated_provider_cost_minor: params[21],
          included_allowance: params[22],
          overage_policy: params[23],
          meter_id: params[24],
          provider_id: params[25],
          dependencies: params[26],
          production_readiness: params[27],
          annual_discount_eligible: params[28],
          tax_classification: params[29],
          approval_status: params[30],
          price_source: params[31],
          effective_from: params[32],
          effective_to: params[33],
          version_number: params[34],
          is_active: params[35],
          change_reason: params[36],
          created_by: params[37],
          approved_by: params[38],
          metadata: params[39]
        };
        db.priceBookItems.set(key, row);
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT')) {
        return { rows: Array.from(db.priceBookItems.values()), rowCount: db.priceBookItems.size };
      }
    }

    // 4. billing.price_change_audit_logs
    if (normalized.includes('billing.price_change_audit_logs')) {
      if (normalized.startsWith('INSERT INTO billing.price_change_audit_logs')) {
        db.priceAuditLogs.unshift({
          id: `aud_db_${db.priceAuditLogs.length + 1}`,
          price_book_version_id: params[0],
          target_category: params[1],
          target_id: params[2],
          target_name: params[3],
          action: params[4],
          actor_id: params[5],
          actor_email: params[6],
          change_reason: params[7],
          previous_snapshot: params[8],
          new_snapshot: params[9],
          impact_summary: params[10],
          created_at: new Date().toISOString()
        });
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT')) {
        return { rows: db.priceAuditLogs, rowCount: db.priceAuditLogs.length };
      }
    }

    return { rows: [], rowCount: 0 };
  };

  const pool = {
    query: runQuery,
    async connect() {
      return {
        query: runQuery,
        release() {}
      };
    }
  } as unknown as DatabasePool;

  return { pool, db };
}

test('Commercial authorization adapters enforce Central IAM SSO cookies, Bearer JWTs, CSRF, RBAC, and tenant isolation', async () => {
  const prevSecret = process.env.CONTROL_PLANE_SECRET;
  const prevAllowlist = process.env.PLATFORM_ADMIN_EMAILS;
  process.env.CONTROL_PLANE_SECRET = 'test_control_plane_secret_for_commercial_auth_adapters_2026_secure';
  process.env.PLATFORM_ADMIN_EMAILS = 'maker.admin@curriculumserver.ng,finance.controller@curriculumserver.ng';

  try {
    const cookieSessions: Record<string, CommercialPlatformSessionCookie> = {
      valid_maker_cookie: {
        sessionId: 'sess-maker-1',
        adminId: 'adm-maker-1',
        email: 'maker.admin@curriculumserver.ng',
        roles: ['super_admin'],
        permissions: ['platform.control_plane.all'],
        surface: 'curriculum_server',
        canAccessCurriculumServer: true
      },
      valid_finance_cookie: {
        sessionId: 'sess-finance-1',
        adminId: 'adm-finance-1',
        email: 'finance.controller@curriculumserver.ng',
        roles: ['finance_controller'],
        permissions: ['platform.commercial.manage', 'platform.commercial.approve'],
        surface: 'curriculum_server',
        canAccessCurriculumServer: true
      },
      restricted_auditor_cookie: {
        sessionId: 'sess-auditor-1',
        adminId: 'adm-auditor-1',
        email: 'auditor@curriculumserver.ng',
        roles: ['platform_auditor'],
        permissions: ['platform.audit.read'],
        surface: 'curriculum_server',
        canAccessCurriculumServer: true
      }
    };

    const revokedSessionIds = new Set<string>(['11111111-1111-4111-8111-111111111119']);

    const guards = createCommercialAuthAdapters({
      verifyToken: token => ServerTenantTokenService.verifyTenantToken(token),
      signingConfigured: () => Boolean(process.env.CONTROL_PLANE_SECRET && process.env.CONTROL_PLANE_SECRET.length >= 32),
      platformAdministratorAllowed: email =>
        ['maker.admin@curriculumserver.ng', 'finance.controller@curriculumserver.ng'].includes(email.toLowerCase()),
      resolvePlatformSessionCookie: async cookieHeader => {
        if (!cookieHeader) return null;
        const match = cookieHeader.match(/cs_admin_session=([^;]+)/);
        if (!match) return null;
        const sess = cookieSessions[match[1]];
        if (!sess) throw new Error('INVALID_SESSION');
        return sess;
      },
      verifyActiveTenantSession: async context => {
        if (context.sessionId && revokedSessionIds.has(context.sessionId)) {
          return { active: false, reason: 'Session has been revoked.' };
        }
        return { active: true };
      }
    });

    const { pool } = createSchemaValidatedMockPostgresPool();
    const engine = new CommercialPlatformEngine({ persistencePath: null, pool, syncBillingTables: true });
    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1',
      createCommercialRouter(
        guards,
        engine,
        new BillingRemediationEngine({ persistencePath: null }),
        new PaygServiceBillingEngine({ persistencePath: null })
      )
    );

    const server = await new Promise<import('node:http').Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Bind failed');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // 1. Public catalog is always reachable without auth
      const pubRes = await fetch(`${baseUrl}/api/v1/commercial/catalog/active`);
      assert.equal(pubRes.status, 200);
      assert.equal(pubRes.headers.get('cache-control'), 'no-store');

      // 2. Unauthenticated & spoofed headers are rejected with 401
      const spoofedRes = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book`, {
        headers: {
          'x-user-role': 'super_admin',
          'x-admin-email': 'maker.admin@curriculumserver.ng'
        }
      });
      assert.equal(spoofedRes.status, 401);

      // 3. Internal service key rejected on human commercial routes (403)
      const internalRes = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book`, {
        headers: { 'x-internal-service-key': 'some-m2m-secret' }
      });
      assert.equal(internalRes.status, 403);
      assert.equal(((await internalRes.json()) as Record<string, unknown>).code, 'INTERNAL_SERVICE_NOT_HUMAN_ADMIN');

      // 4. Restricted platform auditor cookie rejected (403)
      const auditorRes = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book`, {
        headers: { Cookie: 'cs_admin_session=restricted_auditor_cookie' }
      });
      assert.equal(auditorRes.status, 403);

      // 5. Tenant school JWT rejected from admin routes (403)
      const tenantIdA = '11111111-1111-4111-8111-111111111111';
      const tenantIdB = '22222222-2222-4222-8222-222222222222';
      const schoolTokenA = ServerTenantTokenService.issueTenantToken(
        { id: tenantIdA, appId: 'cf-a', schoolName: 'Alpha School', subscriptionTier: 'standard', status: 'active' },
        'tenant_admin',
        3600,
        'admin@alpha.edu.ng',
        '11111111-1111-4111-8111-111111111112',
        '11111111-1111-4111-8111-111111111113'
      );
      const schoolAdminAttempt = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book`, {
        headers: { Authorization: `Bearer ${schoolTokenA}` }
      });
      assert.equal(schoolAdminAttempt.status, 403);
      assert.equal(((await schoolAdminAttempt.json()) as Record<string, unknown>).code, 'PLATFORM_ADMIN_REQUIRED');

      // 6. School JWT accesses own commercial profile (200), blocked from foreign tenant (403)
      const ownProfileRes = await fetch(`${baseUrl}/api/v1/commercial/tenants/${tenantIdA}/profile`, {
        headers: { Authorization: `Bearer ${schoolTokenA}` }
      });
      assert.equal(ownProfileRes.status, 200);

      const foreignProfileRes = await fetch(`${baseUrl}/api/v1/commercial/tenants/${tenantIdB}/profile`, {
        headers: { Authorization: `Bearer ${schoolTokenA}` }
      });
      assert.equal(foreignProfileRes.status, 403);
      assert.equal(((await foreignProfileRes.json()) as Record<string, unknown>).code, 'CROSS_TENANT_ACCESS_DENIED');

      // 7. Revoked school session rejected with 401
      const revokedToken = ServerTenantTokenService.issueTenantToken(
        { id: tenantIdA, appId: 'cf-a', schoolName: 'Alpha School', subscriptionTier: 'standard', status: 'active' },
        'tenant_admin',
        3600,
        'admin@alpha.edu.ng',
        '11111111-1111-4111-8111-111111111112',
        '11111111-1111-4111-8111-111111111119'
      );
      const revokedRes = await fetch(`${baseUrl}/api/v1/commercial/tenants/${tenantIdA}/profile`, {
        headers: { Authorization: `Bearer ${revokedToken}` }
      });
      assert.equal(revokedRes.status, 401);
      assert.equal(((await revokedRes.json()) as Record<string, unknown>).code, 'SESSION_REVOKED');

      // 8. Platform Admin Google SSO cookie accesses admin price book (200)
      const cookieGetRes = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book`, {
        headers: { Cookie: 'cs_admin_session=valid_maker_cookie' }
      });
      assert.equal(cookieGetRes.status, 200);
      const adminBundle = (await cookieGetRes.json()) as {
        data: { storageMode: string; workingDraftPriceBook: { id: string } };
      };
      assert.equal(adminBundle.data.storageMode, 'postgresql');
      const draftId = adminBundle.data.workingDraftPriceBook.id;

      // 9. Cookie-authenticated mutation WITHOUT CSRF protection is blocked (403)
      const csrfBlocked = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book/versions/${draftId}/submit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'cs_admin_session=valid_maker_cookie'
        },
        body: JSON.stringify({ reason: 'Missing CSRF header' })
      });
      assert.equal(csrfBlocked.status, 403);
      assert.equal(((await csrfBlocked.json()) as Record<string, unknown>).code, 'CSRF_PROTECTION_REQUIRED');

      // 10. Cookie-authenticated mutation WITH X-Requested-With succeeds (200)
      const submitOk = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book/versions/${draftId}/submit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'cs_admin_session=valid_maker_cookie',
          'X-Requested-With': 'XMLHttpRequest'
        },
        body: JSON.stringify({ reason: 'Submit via verified SSO session' })
      });
      assert.equal(submitOk.status, 200);

      // 11. Control Plane Bearer JWT also works for Finance Controller / Super Admin approval & publish
      const financeBearer = ServerTenantTokenService.issuePlatformAdminToken(
        'finance.controller@curriculumserver.ng',
        3600,
        undefined,
        { allowNonAllowlistedVerifiedCentralIam: true }
      );
      const approveRes = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book/versions/${draftId}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${financeBearer}`
        },
        body: JSON.stringify({ reason: 'Approved via Control Plane Bearer JWT' })
      });
      assert.equal(approveRes.status, 200);

      const publishRes = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book/versions/${draftId}/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'cs_admin_session=valid_finance_cookie',
          'X-Requested-With': 'XMLHttpRequest'
        },
        body: JSON.stringify({ reason: 'Publish live via Finance Controller SSO session' })
      });
      assert.equal(publishRes.status, 200);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    if (prevSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = prevSecret;
    if (prevAllowlist === undefined) delete process.env.PLATFORM_ADMIN_EMAILS;
    else process.env.PLATFORM_ADMIN_EMAILS = prevAllowlist;
  }
});

test('Authoritative published pricing persists to PostgreSQL + normalized billing tables, hydrates across cold-start instances, rolls back on DB failure, and renders visibly', async () => {
  const { pool, db } = createSchemaValidatedMockPostgresPool();

  const adminEngine = new CommercialPlatformEngine({ persistencePath: null, pool, syncBillingTables: true });
  const coldPublicEngine = new CommercialPlatformEngine({ persistencePath: null, pool, syncBillingTables: true });

  const makeAdminGuard = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const email = String(req.headers['x-test-email'] || '');
    const role = String(req.headers['x-test-role'] || '');
    if (!email || !role) {
      res.status(401).json({ success: false, code: 'UNAUTHENTICATED' });
      return;
    }
    req.tenantContext = { userId: email, email, role, tenantId: 'platform-control-plane' } as never;
    next();
  };

  const adminApp = express();
  adminApp.use(express.json());
  adminApp.use(
    '/api/v1',
    createCommercialRouter(
      { requireSuperAdmin: makeAdminGuard, requireSchoolAuth: makeAdminGuard },
      adminEngine,
      new BillingRemediationEngine({ persistencePath: null }),
      new PaygServiceBillingEngine({ persistencePath: null })
    )
  );

  const publicApp = express();
  publicApp.use(express.json());
  publicApp.use(
    '/api/v1',
    createCommercialRouter(
      { requireSuperAdmin: makeAdminGuard, requireSchoolAuth: makeAdminGuard },
      coldPublicEngine,
      new BillingRemediationEngine({ persistencePath: null }),
      new PaygServiceBillingEngine({ persistencePath: null })
    )
  );

  const adminServer = await new Promise<import('node:http').Server>(resolve => {
    const s = adminApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const publicServer = await new Promise<import('node:http').Server>(resolve => {
    const s = publicApp.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const adminBase = `http://127.0.0.1:${(adminServer.address() as { port: number }).port}`;
    const publicBase = `http://127.0.0.1:${(publicServer.address() as { port: number }).port}`;

    const makerHeaders = {
      'Content-Type': 'application/json',
      'x-test-email': 'maker@curriculumserver.ng',
      'x-test-role': 'super_admin'
    };
    const financeHeaders = {
      'Content-Type': 'application/json',
      'x-test-email': 'finance@curriculumserver.ng',
      'x-test-role': 'finance_controller'
    };

    // 1. Fetch working draft and edit Starter Academy to ₦240,000/mo / ₦2,400,000/yr
    const initialRes = await fetch(`${adminBase}/api/v1/admin/commercial/price-book`, { headers: makerHeaders });
    const initialBody = (await initialRes.json()) as {
      data: { workingDraftPriceBook: { id: string; items: Array<Record<string, unknown>> } };
    };
    const draft = initialBody.data.workingDraftPriceBook;
    const starter = draft.items.find(i => i.serviceId === 'PLAN_STARTER_ACADEMY')!;

    // 2. Simulate PostgreSQL write failure -> must return 503 and roll back in-memory state cleanly!
    db.failNextWrite = true;
    const failedEditRes = await fetch(`${adminBase}/api/v1/admin/commercial/price-book/items`, {
      method: 'PUT',
      headers: makerHeaders,
      body: JSON.stringify({
        item: { ...starter, monthlyPriceNgn: 999999, amountNgn: 9999990 },
        reason: 'Simulated DB failure rollback test'
      })
    });
    assert.equal(failedEditRes.status, 503);
    assert.notEqual(
      adminEngine.getWorkingDraftPriceBook()?.items.find(i => i.serviceId === 'PLAN_STARTER_ACADEMY')?.monthlyPriceNgn,
      999999,
      'Failed PostgreSQL write must roll back in-memory mutation'
    );

    // 3. Normal durable edit -> submit -> approve -> publish
    const editRes = await fetch(`${adminBase}/api/v1/admin/commercial/price-book/items`, {
      method: 'PUT',
      headers: makerHeaders,
      body: JSON.stringify({
        item: { ...starter, monthlyPriceNgn: 240000, amountNgn: 2400000 },
        reason: 'Production commercial tariff calibration'
      })
    });
    assert.equal(editRes.status, 200);

    const submitRes = await fetch(`${adminBase}/api/v1/admin/commercial/price-book/versions/${draft.id}/submit`, {
      method: 'POST',
      headers: makerHeaders,
      body: JSON.stringify({ reason: 'Submit for production publication' })
    });
    assert.equal(submitRes.status, 200);

    // Public cold instance still sees unpublished before approval/publication
    const beforePubRes = await fetch(`${publicBase}/api/v1/commercial/catalog/active`);
    const beforePubBody = (await beforePubRes.json()) as { data: { catalog: { available: boolean } } };
    assert.equal(beforePubBody.data.catalog.available, false);

    const approveRes = await fetch(`${adminBase}/api/v1/admin/commercial/price-book/versions/${draft.id}/approve`, {
      method: 'POST',
      headers: financeHeaders,
      body: JSON.stringify({ reason: 'Finance sign-off complete' })
    });
    assert.equal(approveRes.status, 200);

    const publishRes = await fetch(`${adminBase}/api/v1/admin/commercial/price-book/versions/${draft.id}/publish`, {
      method: 'POST',
      headers: financeHeaders,
      body: JSON.stringify({ reason: 'Go-live publication' })
    });
    assert.equal(publishRes.status, 200);

    // Verify normalized PostgreSQL billing.* tables were atomically populated with Migration 069/084 columns
    assert.equal(db.priceBookVersions.size, 1);
    assert.ok(db.priceBookItems.size >= 5);
    assert.ok(db.priceAuditLogs.length >= 1);
    const persistedVersionRow = Array.from(db.priceBookVersions.values())[0];
    assert.equal(persistedVersionRow.status, 'published');
    assert.equal(persistedVersionRow.annual_discount_bps, 1000);

    // 4. Separate cold-start public instance hydrates automatically from PostgreSQL and serves live pricing!
    const freshPublicEngine = new CommercialPlatformEngine({ persistencePath: null, pool, syncBillingTables: true });
    await freshPublicEngine.ensureHydrated();
    const liveCatalog = freshPublicEngine.getPublicCommercialCatalog();
    assert.equal(liveCatalog.available, true);
    assert.equal(liveCatalog.status, 'published');
    const publishedStarter = liveCatalog.publicPlans.find(p => p.serviceId === 'PLAN_STARTER_ACADEMY');
    assert.equal(publishedStarter?.pricing.monthlyNgn, 240000);
    assert.equal(publishedStarter?.pricing.yearlyNgn, 2400000);

    // 5. Relational fallback hydration: even if durable_engine_states snapshot is cleared,
    //    a fresh instance recovers the published price book from normalized billing.price_book_* tables!
    db.durableRows.clear();
    const relationalRecoveryEngine = new CommercialPlatformEngine({ persistencePath: null, pool, syncBillingTables: true });
    const recovered = await relationalRecoveryEngine.hydrateFromPostgres();
    assert.equal(recovered, true);
    const recoveredCatalog = relationalRecoveryEngine.getPublicCommercialCatalog();
    assert.equal(recoveredCatalog.available, true);
    assert.equal(
      recoveredCatalog.publicPlans.find(p => p.serviceId === 'PLAN_STARTER_ACADEMY')?.pricing.yearlyNgn,
      2400000
    );

    // 6. CurriculumServerPublicHome visibly renders the published authoritative commercial pricing
    const renderedHtml = renderToStaticMarkup(
      React.createElement(CurriculumServerPublicHome, {
        onGetStarted: () => {},
        onExploreFlow: () => {},
        onOpenControlPlaneLogin: () => {},
        initialCatalog: recoveredCatalog
      })
    );
    assert.match(renderedHtml, /Starter Academy/);
    assert.match(renderedHtml, /2,400,000/);
    assert.doesNotMatch(renderedHtml, /awaiting Finance sign-off/i);
  } finally {
    await new Promise<void>(resolve => adminServer.close(() => resolve()));
    await new Promise<void>(resolve => publicServer.close(() => resolve()));
  }
});
