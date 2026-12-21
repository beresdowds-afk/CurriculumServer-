/**
 * Authoritative Price Book Integration & Pricing Management Consolidation Tests
 *
 * Covers all 5 required verification categories:
 *   A. Admin Interface & Cross-View Synchronization (no localStorage authority, single backend record, auth enforcement)
 *   B. Price Book Lifecycle (Draft -> Pending Approval -> Approved -> Published -> Superseded, maker-checker, rejection, rollback, strict public/admin separation)
 *   C. Public Homepage Rendering (CurriculumServerPublicHome dynamic published plans, billing cycles, unavailable states, zero hardcoded public prices, CurriculumFlowPublicHome untouched)
 *   D. Commercial Transactions & Registration (canonical ID resolution, price tampering rejection, PRICE_BOOK_VERSION_CHANGED 409, immutable signed contracts)
 *   E. Persistence (restart reload, PostgreSQL DurableEngineStateRepository + ACID CommercialPriceBookPostgresStore, optimistic concurrency conflict, rollback)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express, { type RequestHandler } from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommercialPlatformEngine } from './commercialPlatformEngine';
import { createCommercialRouter } from './commercialRoutes';
import { syncPriceBookVersionAtomic } from './commercialPriceBookPostgresStore';
import { BillingRemediationEngine } from '../billing/billingRemediationEngine';
import { PaygServiceBillingEngine } from '../billing/paygServiceBillingEngine';
import { DurableStateConflictError } from '../db/durableEngineStateRepository';
import { CurriculumServerPublicHome } from '../../src/components/CurriculumServerPublicHome';
import { CurriculumFlowPublicHome } from '../../src/components/CurriculumFlowPublicHome';
import type { PublicPlanSelectionPayload } from '../../packages/shared-types/src/commercialBillingArchitecture';

function createIsolatedEngine(persistencePath: string | null = null): CommercialPlatformEngine {
  return new CommercialPlatformEngine({ persistencePath });
}

async function withCommercialHttpServer<T>(
  engine: CommercialPlatformEngine,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const app = express();
  app.use(express.json());

  const requireSuperAdmin: RequestHandler = (req, res, next) => {
    const email = String(req.headers['x-test-admin-email'] || '').trim();
    const role = String(req.headers['x-test-admin-role'] || '').trim().toLowerCase();
    if (!email || !role) {
      res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
      return;
    }
    if (!['super_admin', 'platform_owner', 'platform_admin', 'finance_controller'].includes(role)) {
      res.status(403).json({ success: false, code: 'FORBIDDEN', error: 'Platform administrator role required.' });
      return;
    }
    req.tenantContext = {
      userId: `usr_${email}`,
      email,
      role,
      tenantId: 'platform'
    } as unknown as typeof req.tenantContext;
    next();
  };

  const requireSchoolAuth: RequestHandler = (req, res, next) => {
    const email = String(req.headers['x-test-school-email'] || '').trim();
    const tenantId = String(req.headers['x-test-tenant-id'] || '').trim();
    if (!email || !tenantId) {
      res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'School authentication required.' });
      return;
    }
    req.tenantContext = {
      userId: `usr_${email}`,
      email,
      role: 'school_admin',
      tenantId
    } as unknown as typeof req.tenantContext;
    next();
  };

  const billing = new BillingRemediationEngine({ persistencePath: null });
  const payg = new PaygServiceBillingEngine({ persistencePath: null });
  app.use('/api/v1', createCommercialRouter({ requireSuperAdmin, requireSchoolAuth }, engine, billing, payg));

  const server = await new Promise<import('node:http').Server>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
    return await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

function publishDraftLifecycle(
  engine: CommercialPlatformEngine,
  versionId: string,
  makerEmail = 'ops.maker@curriculumserver.ng',
  approverEmail = 'finance.controller@curriculumserver.ng'
) {
  engine.submitPriceBookVersion(versionId, {
    id: `usr_${makerEmail}`,
    email: makerEmail,
    reason: 'Submit draft for Finance review'
  });
  engine.approvePriceBookVersion(versionId, {
    id: `usr_${approverEmail}`,
    email: approverEmail,
    role: 'finance_controller',
    reason: 'Finance verified NGN tariffs and VAT policy'
  });
  return engine.publishPriceBookVersion(versionId, {
    id: `usr_${approverEmail}`,
    email: approverEmail,
    role: 'finance_controller',
    reason: 'Publish approved price book live'
  });
}

// ============================================================================
// CATEGORY A: Admin Interface & Cross-View Synchronization
// ============================================================================
test('Category A: Admin API enforces auth, syncs single backend record, and eliminates localStorage pricing authority', async () => {
  const engine = createIsolatedEngine(null);

  await withCommercialHttpServer(engine, async baseUrl => {
    // 1. Unauthorized admin access is rejected with 401 and 403
    const unauthRes = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book`);
    assert.equal(unauthRes.status, 401);

    const nonAdminRes = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book`, {
      headers: {
        'x-test-admin-email': 'teacher@school.edu.ng',
        'x-test-admin-role': 'teacher'
      }
    });
    assert.equal(nonAdminRes.status, 403);

    // 2. Super Admin fetches canonical bundle (contains subscription plans + suites + add-ons + domains)
    const adminHeaders = {
      'Content-Type': 'application/json',
      'x-test-admin-email': 'ops.maker@curriculumserver.ng',
      'x-test-admin-role': 'super_admin'
    };
    const initialRes = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book`, {
      headers: adminHeaders
    });
    assert.equal(initialRes.status, 200);
    interface AdminPriceBookResponse {
      success: boolean;
      data: {
        publishedPriceBook: { items: Array<{ serviceId: string; monthlyPriceNgn?: number; amountNgn?: number; [key: string]: unknown }> } | null;
        workingDraftPriceBook: { items: Array<{ serviceId: string; monthlyPriceNgn?: number; amountNgn?: number; [key: string]: unknown }> } | null;
      };
    }
    const initialBody = (await initialRes.json()) as AdminPriceBookResponse;
    assert.equal(initialBody.success, true);
    assert.equal(initialBody.data.publishedPriceBook, null);
    assert.ok(initialBody.data.workingDraftPriceBook);

    const starterPlan = initialBody.data.workingDraftPriceBook.items.find(
      i => i.serviceId === 'PLAN_STARTER_ACADEMY'
    );
    assert.ok(starterPlan, 'Canonical subscription_plan item PLAN_STARTER_ACADEMY must exist in Authoritative Price Book');

    // 3. Edit Starter Academy via admin API (simulating Pricing Offers Management Portal edit)
    const editRes = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book/items`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        item: {
          ...starterPlan,
          monthlyPriceNgn: 195000,
          amountNgn: 1950000
        },
        reason: 'Updated Starter Academy tariff from Offers Portal'
      })
    });
    assert.equal(editRes.status, 200);

    // 4. Both admin views read the exact same backend record immediately
    const reloadedRes = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book`, {
      headers: adminHeaders
    });
    const reloadedBody = (await reloadedRes.json()) as AdminPriceBookResponse;
    const syncedStarter = reloadedBody.data.workingDraftPriceBook?.items.find(
      i => i.serviceId === 'PLAN_STARTER_ACADEMY'
    );
    assert.equal(syncedStarter?.monthlyPriceNgn, 195000);
    assert.equal(syncedStarter?.amountNgn, 1950000);

    // 5. Public endpoint STILL does not expose unapproved draft prices
    const pubRes = await fetch(`${baseUrl}/api/v1/commercial/catalog/active`);
    assert.equal(pubRes.status, 200);
    const pubBody = (await pubRes.json()) as { data: { catalog: { available: boolean; publicPlans: unknown[] } } };
    assert.equal(pubBody.data.catalog.available, false);
    assert.deepEqual(pubBody.data.catalog.publicPlans, []);
  });

  // 6. Static architectural assertion: zero localStorage authoritative pricing keys in apps/curriculum-server/src/App.tsx & PricingOffersManagementPortal.tsx
  const appSource = fs.readFileSync(path.resolve('apps/curriculum-server/src/App.tsx'), 'utf8');
  assert.doesNotMatch(appSource, /cs_admin_subscription_plans_v2/);
  assert.doesNotMatch(appSource, /cs_admin_optional_features_v2/);
  assert.doesNotMatch(appSource, /cs_admin_flow_bundles_v2/);
  assert.doesNotMatch(appSource, /cs_admin_tld_plans_v2/);
  assert.doesNotMatch(appSource, /cs_admin_promo_offers_v2/);

  const portalSource = fs.readFileSync(path.resolve('src/components/PricingOffersManagementPortal.tsx'), 'utf8');
  assert.doesNotMatch(portalSource, /INITIAL_SUBSCRIPTION_PLANS/);
  assert.doesNotMatch(portalSource, /TLD_PRICING_CATALOG/);
  assert.match(portalSource, /commercialBillingClient\.getAdminPriceBook/);
  assert.match(portalSource, /subscribePriceBookUpdates/);
});

// ============================================================================
// CATEGORY B: Price Book Lifecycle, Maker-Checker, Rollback & Public Redaction
// ============================================================================
test('Category B: Governed lifecycle enforces maker-checker, rejection safety, atomic supersession, rollback, and strict public redaction', async () => {
  const engine = createIsolatedEngine(null);

  await withCommercialHttpServer(engine, async baseUrl => {
    const makerHeaders = {
      'Content-Type': 'application/json',
      'x-test-admin-email': 'ops.maker@curriculumserver.ng',
      'x-test-admin-role': 'super_admin'
    };
    const financeHeaders = {
      'Content-Type': 'application/json',
      'x-test-admin-email': 'finance.controller@curriculumserver.ng',
      'x-test-admin-role': 'finance_controller'
    };

    const initialDraft = engine.getWorkingDraftPriceBook()!;
    assert.equal(initialDraft.status, 'draft');

    // 1. Publishing a draft directly without approval MUST be blocked (409)
    const directPub = await fetch(
      `${baseUrl}/api/v1/admin/commercial/price-book/versions/${initialDraft.id}/publish`,
      { method: 'POST', headers: financeHeaders, body: JSON.stringify({ reason: 'Attempt bypass' }) }
    );
    assert.equal(directPub.status, 409);
    assert.equal(((await directPub.json()) as Record<string, unknown>).code, 'INVALID_LIFECYCLE_TRANSITION');

    // 2. Submit draft -> pending_approval (locks editing!)
    const submitRes = await fetch(
      `${baseUrl}/api/v1/admin/commercial/price-book/versions/${initialDraft.id}/submit`,
      { method: 'POST', headers: makerHeaders, body: JSON.stringify({ reason: 'Ready for Finance approval' }) }
    );
    assert.equal(submitRes.status, 200);
    assert.equal(((await submitRes.json()) as { data: { status: string } }).data.status, 'pending_approval');

    const lockedEdit = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book/items`, {
      method: 'PUT',
      headers: makerHeaders,
      body: JSON.stringify({
        item: initialDraft.items[0],
        reason: 'Edit while locked'
      })
    });
    assert.equal(lockedEdit.status, 409);
    assert.equal(((await lockedEdit.json()) as Record<string, unknown>).code, 'PRICE_BOOK_VERSION_LOCKED');

    // 3. Maker CANNOT approve their own submission (409 DUAL_APPROVAL_REQUIRED)
    const selfApprove = await fetch(
      `${baseUrl}/api/v1/admin/commercial/price-book/versions/${initialDraft.id}/approve`,
      { method: 'POST', headers: makerHeaders, body: JSON.stringify({ reason: 'Self-approval attempt' }) }
    );
    assert.equal(selfApprove.status, 409);
    assert.equal(((await selfApprove.json()) as Record<string, unknown>).code, 'DUAL_APPROVAL_REQUIRED');

    // 4. Reject requires a non-empty reason; rejecting returns to rejected without affecting public catalog
    const rejectMissingReason = await fetch(
      `${baseUrl}/api/v1/admin/commercial/price-book/versions/${initialDraft.id}/reject`,
      { method: 'POST', headers: financeHeaders, body: JSON.stringify({ reason: '' }) }
    );
    assert.equal(rejectMissingReason.status, 400);

    const rejectOk = await fetch(
      `${baseUrl}/api/v1/admin/commercial/price-book/versions/${initialDraft.id}/reject`,
      {
        method: 'POST',
        headers: financeHeaders,
        body: JSON.stringify({ reason: 'Adjust Pro College annual discount before publishing' })
      }
    );
    assert.equal(rejectOk.status, 200);
    assert.equal(((await rejectOk.json()) as { data: { status: string } }).data.status, 'rejected');

    // 5. Re-submit -> Finance approves -> Publish v1 live
    const resubmit = await fetch(
      `${baseUrl}/api/v1/admin/commercial/price-book/versions/${initialDraft.id}/submit`,
      { method: 'POST', headers: makerHeaders, body: JSON.stringify({ reason: 'Resubmitted after revision' }) }
    );
    assert.equal(resubmit.status, 200);

    const approveOk = await fetch(
      `${baseUrl}/api/v1/admin/commercial/price-book/versions/${initialDraft.id}/approve`,
      { method: 'POST', headers: financeHeaders, body: JSON.stringify({ reason: 'Finance sign-off complete' }) }
    );
    assert.equal(approveOk.status, 200);
    assert.equal(((await approveOk.json()) as { data: { status: string } }).data.status, 'approved');

    const publishV1 = await fetch(
      `${baseUrl}/api/v1/admin/commercial/price-book/versions/${initialDraft.id}/publish`,
      { method: 'POST', headers: financeHeaders, body: JSON.stringify({ reason: 'Go-live v1' }) }
    );
    assert.equal(publishV1.status, 200);

    // 6. Verify public catalog strictly exposes ONLY sanitized published fields
    interface PublicCatalogResponse {
      data: {
        catalog: {
          available: boolean;
          priceBookVersionId?: string;
          publicPlans: Array<{ serviceId: string; pricing: { monthlyNgn: number | null } }>;
        };
        paymentExecutionStatus: { livePaymentsEnabled: boolean };
      };
    }
    const pubV1Res = await fetch(`${baseUrl}/api/v1/commercial/catalog/active`);
    assert.equal(pubV1Res.status, 200);
    const pubV1Body = (await pubV1Res.json()) as PublicCatalogResponse;
    const rawJson = JSON.stringify(pubV1Body);
    assert.equal(pubV1Body.data.catalog.available, true);
    assert.equal(pubV1Body.data.catalog.publicPlans.length, 3);
    assert.equal(pubV1Body.data.paymentExecutionStatus.livePaymentsEnabled, false);
    assert.ok(!rawJson.includes('estimatedProviderCostNgn'), 'Public catalog must never expose wholesale provider costs');
    assert.ok(!rawJson.includes('auditLogs'), 'Public catalog must never expose admin audit logs');
    assert.ok(!rawJson.includes('rejectionReason'), 'Public catalog must never expose internal rejection notes');
    assert.ok(!rawJson.includes('finance.controller@curriculumserver.ng'), 'Public catalog must never expose internal approver emails');

    // 7. Editing an item while v1 is published forks a NEW draft v2 without mutating live v1!
    const v1Starter = engine.getPublishedPriceBook()!.items.find(i => i.serviceId === 'PLAN_STARTER_ACADEMY')!;
    const forkEditRes = await fetch(`${baseUrl}/api/v1/admin/commercial/price-book/items`, {
      method: 'PUT',
      headers: makerHeaders,
      body: JSON.stringify({
        item: { ...v1Starter, monthlyPriceNgn: 215000, amountNgn: 2150000 },
        reason: 'Q4 tariff revision in draft v2'
      })
    });
    assert.equal(forkEditRes.status, 200);

    // Live public catalog MUST still show v1 (180,000), NOT draft v2 (215,000)!
    const pubStillV1 = (await (await fetch(`${baseUrl}/api/v1/commercial/catalog/active`)).json()) as PublicCatalogResponse;
    const liveStarterBeforeV2 = pubStillV1.data.catalog.publicPlans.find(
      p => p.serviceId === 'PLAN_STARTER_ACADEMY'
    );
    assert.equal(liveStarterBeforeV2?.pricing.monthlyNgn, 180000);

    // 8. Approve & publish v2 -> v1 is atomically superseded and v2 goes live immediately
    const draftV2 = engine.getWorkingDraftPriceBook()!;
    assert.notEqual(draftV2.id, initialDraft.id);
    publishDraftLifecycle(engine, draftV2.id);

    const v1After = engine.getPriceBookById(initialDraft.id)!;
    assert.equal(v1After.status, 'superseded');
    assert.equal(v1After.supersededByVersionId, draftV2.id);

    const pubV2 = (await (await fetch(`${baseUrl}/api/v1/commercial/catalog/active`)).json()) as PublicCatalogResponse;
    const liveStarterAfterV2 = pubV2.data.catalog.publicPlans.find(
      p => p.serviceId === 'PLAN_STARTER_ACADEMY'
    );
    assert.equal(liveStarterAfterV2?.pricing.monthlyNgn, 215000);
    assert.equal(pubV2.data.catalog.priceBookVersionId, draftV2.id);

    // 9. Historical version & audit logs remain intact
    assert.ok(engine.getPriceBookVersionSummaries().length >= 2);
    assert.ok(engine.getAuditLogs().some(a => a.action === 'version_superseded'));
    assert.ok(engine.getAuditLogs().some(a => a.action === 'version_published'));
  });
});

// ============================================================================
// CATEGORY C: Public Homepage Rendering & Zero Hardcoded Public Pricing
// ============================================================================
test('Category C: CurriculumServerPublicHome renders live published prices, handles unpublished/unavailable states safely, and contains zero hardcoded public prices', () => {
  // 1. Static source audit: zero hardcoded public prices or discount labels in CurriculumServerPublicHome.tsx
  const homeSource = fs.readFileSync(path.resolve('src/components/CurriculumServerPublicHome.tsx'), 'utf8');
  for (const forbidden of ['₦150,000', '₦180,000', '₦220,000', '₦266,000', '₦320,000', '₦380,000', '₦73,600', 'Yearly (20% Off)']) {
    assert.ok(!homeSource.includes(forbidden), `CurriculumServerPublicHome.tsx must not hardcode "${forbidden}"`);
  }

  // 2. Unpublished catalog -> renders safe quotation state with ZERO fabricated prices and ZERO disabled buttons
  const engine = createIsolatedEngine(null);
  const unpublishedCatalog = engine.getPublicCommercialCatalog();
  assert.equal(unpublishedCatalog.available, false);

  const unpublishedHtml = renderToStaticMarkup(
    React.createElement(CurriculumServerPublicHome, {
      onGetStarted: () => {},
      onExploreFlow: () => {},
      onOpenControlPlaneLogin: () => {},
      initialCatalog: unpublishedCatalog
    })
  );
  assert.match(unpublishedHtml, /data-pricing-state="custom_quote"/);
  assert.match(unpublishedHtml, /Request a Custom Quote/);
  assert.doesNotMatch(unpublishedHtml, /Published Commercial Pricing Unavailable/);
  assert.doesNotMatch(unpublishedHtml, /Retry Loading Pricing/);
  assert.doesNotMatch(unpublishedHtml, /₦\d/);
  assert.doesNotMatch(unpublishedHtml, /<button\b[^>]*\sdisabled(?:=""|\s|>)/i);

  // 3. Published catalog -> renders dynamic prices directly from Price Book (and updates immediately on republish)
  const draftV1 = engine.getWorkingDraftPriceBook()!;
  publishDraftLifecycle(engine, draftV1.id);
  const publishedCatalogV1 = engine.getPublicCommercialCatalog();

  const publishedHtmlV1 = renderToStaticMarkup(
    React.createElement(CurriculumServerPublicHome, {
      onGetStarted: () => {},
      onExploreFlow: () => {},
      onOpenControlPlaneLogin: () => {},
      initialCatalog: publishedCatalogV1
    })
  );
  assert.match(publishedHtmlV1, /data-pricing-state="published"/);
  assert.match(publishedHtmlV1, /Starter Academy/);
  assert.match(publishedHtmlV1, /Pro College/);
  assert.match(publishedHtmlV1, /Sovereign Enterprise/);
  assert.match(publishedHtmlV1, /₦150,000/); // Derived dynamically from 1,800,000 / 12 in published price book
  assert.match(publishedHtmlV1, /Custom/);
  assert.doesNotMatch(publishedHtmlV1, /<button\b[^>]*\sdisabled(?:=""|\s|>)/i);

  // 4. Publish updated tariff (2,400,000/yr = 200,000/mo) -> homepage reflects immediately with ZERO code changes!
  const starterItem = engine.getPublishedPriceBook()!.items.find(i => i.serviceId === 'PLAN_STARTER_ACADEMY')!;
  engine.upsertPriceBookItem(
    { ...starterItem, amountNgn: 230000, monthlyPriceNgn: 230000, annualPriceNgn: 2400000 },
    { id: 'usr_maker', email: 'maker@curriculumserver.ng', reason: 'Updated annual tariff to 2.4M' }
  );
  const draftV2 = engine.getWorkingDraftPriceBook()!;
  publishDraftLifecycle(engine, draftV2.id, 'maker@curriculumserver.ng', 'finance@curriculumserver.ng');
  const publishedCatalogV2 = engine.getPublicCommercialCatalog();

  const publishedHtmlV2 = renderToStaticMarkup(
    React.createElement(CurriculumServerPublicHome, {
      onGetStarted: () => {},
      onExploreFlow: () => {},
      onOpenControlPlaneLogin: () => {},
      initialCatalog: publishedCatalogV2
    })
  );
  assert.match(publishedHtmlV2, /₦200,000/);
  assert.match(publishedHtmlV2, /₦2,400,000/);

  // 5. Missing billing cycle price -> explicit unavailable state, never fabricated calculation
  const cycleMissingCatalog = {
    ...publishedCatalogV2,
    publicPlans: publishedCatalogV2.publicPlans.map(p =>
      p.serviceId === 'PLAN_STARTER_ACADEMY'
        ? { ...p, pricing: { ...p.pricing, yearlyNgn: null, yearlyMonthlyEquivalentNgn: null } }
        : p
    )
  };
  const missingCycleHtml = renderToStaticMarkup(
    React.createElement(CurriculumServerPublicHome, {
      onGetStarted: () => {},
      onExploreFlow: () => {},
      onOpenControlPlaneLogin: () => {},
      initialCatalog: cycleMissingCatalog
    })
  );
  assert.match(missingCycleHtml, /Unavailable on this cycle/);

  // 6. CurriculumFlowPublicHome compatibility: no invented public pricing section
  const flowHtml = renderToStaticMarkup(
    React.createElement(CurriculumFlowPublicHome, {
      onEnterSchoolWorkspace: () => {},
      onSelectRoleLogin: () => {},
      onSwitchToServer: () => {}
    })
  );
  assert.doesNotMatch(flowHtml, /id="pricing"/);
  assert.doesNotMatch(flowHtml, /₦\d/);

  // Type check PublicPlanSelectionPayload handoff contract
  const selectionSample: PublicPlanSelectionPayload = {
    planId: 'plan_pro',
    serviceId: 'PLAN_PRO_COLLEGE',
    planName: 'Pro College',
    tierKey: 'pro',
    billingCycle: 'yearly',
    priceBookVersionId: publishedCatalogV2.priceBookVersionId!,
    versionCode: publishedCatalogV2.versionCode!,
    currency: 'NGN',
    quotedAmountNgn: 3192000,
    isCustomQuote: false,
    includedSuites: ['administration', 'teaching', 'assessment', 'accounts_billing']
  };
  assert.equal(selectionSample.serviceId, 'PLAN_PRO_COLLEGE');
});

// ============================================================================
// CATEGORY D: Commercial Transactions, Tampering Rejection & Version Changes
// ============================================================================
test('Category D: Checkout/registration resolves authoritative published prices, rejects tampering & stale price-book versions, and preserves signed contracts', async () => {
  const engine = createIsolatedEngine(null);
  const draftV1 = engine.getWorkingDraftPriceBook()!;
  const { published: v1 } = publishDraftLifecycle(engine, draftV1.id);

  await withCommercialHttpServer(engine, async baseUrl => {
    // 1. Authoritative selection validation succeeds for published v1
    const okRes = await fetch(`${baseUrl}/api/v1/commercial/checkout/validate-selection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serviceId: 'PLAN_PRO_COLLEGE',
        billingCycle: 'yearly',
        expectedPriceBookVersionId: v1.id
      })
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as {
      data: { authoritativeAmountNgn: number; vatRatePercent: number; grossAmountNgn: number };
    };
    assert.equal(okBody.data.authoritativeAmountNgn, 3192000);
    assert.equal(okBody.data.vatRatePercent, 7.5);
    assert.equal(okBody.data.grossAmountNgn, Math.round(3192000 * 1.075));

    // 2. Tampered browser price MUST be rejected with HTTP 409 CLIENT_PRICE_TAMPERING_DETECTED
    const tamperRes = await fetch(`${baseUrl}/api/v1/commercial/checkout/validate-selection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serviceId: 'PLAN_PRO_COLLEGE',
        billingCycle: 'yearly',
        expectedPriceBookVersionId: v1.id,
        clientSuppliedAmountNgn: 50000
      })
    });
    assert.equal(tamperRes.status, 409);
    assert.equal(((await tamperRes.json()) as Record<string, unknown>).code, 'CLIENT_PRICE_TAMPERING_DETECTED');

    // 3. Create a signed subscription contract under v1
    const schoolHeaders = {
      'Content-Type': 'application/json',
      'x-test-school-email': 'proprietor@apexcollege.edu.ng',
      'x-test-tenant-id': 'tenant_apex_01'
    };
    const subRes = await fetch(`${baseUrl}/api/v1/commercial/subscriptions`, {
      method: 'POST',
      headers: schoolHeaders,
      body: JSON.stringify({
        tenantId: 'tenant_apex_01',
        schoolName: 'Apex College Lagos',
        selectedSuites: ['administration', 'teaching'],
        studentCount: 400,
        paymentSchedule: 'annual',
        serviceId: 'PLAN_PRO_COLLEGE',
        expectedPriceBookVersionId: v1.id
      })
    });
    assert.equal(subRes.status, 201);
    const subBody = (await subRes.json()) as { data: { subscription: { contractTotalNgn: number } } };
    const originalContractTotal = subBody.data.subscription.contractTotalNgn;

    // 4. Publish new price book v2 -> stale v1 checkout MUST return HTTP 409 PRICE_BOOK_VERSION_CHANGED
    const proItem = engine.getPublishedPriceBook()!.items.find(i => i.serviceId === 'PLAN_PRO_COLLEGE')!;
    engine.upsertPriceBookItem(
      { ...proItem, amountNgn: 3600000, monthlyPriceNgn: 350000 },
      { id: 'usr_maker', email: 'maker@curriculumserver.ng', reason: 'Annual inflation adjustment' }
    );
    const draftV2 = engine.getWorkingDraftPriceBook()!;
    const { published: v2 } = publishDraftLifecycle(engine, draftV2.id, 'maker@curriculumserver.ng', 'finance@curriculumserver.ng');

    const staleRes = await fetch(`${baseUrl}/api/v1/commercial/checkout/validate-selection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serviceId: 'PLAN_PRO_COLLEGE',
        billingCycle: 'yearly',
        expectedPriceBookVersionId: v1.id
      })
    });
    assert.equal(staleRes.status, 409);
    const staleBody = (await staleRes.json()) as {
      code: string;
      requiresReconfirmation: boolean;
      currentPriceBookVersionId: string;
    };
    assert.equal(staleBody.code, 'PRICE_BOOK_VERSION_CHANGED');
    assert.equal(staleBody.requiresReconfirmation, true);
    assert.equal(staleBody.currentPriceBookVersionId, v2.id);

    // 5. Existing signed contract under v1 remains immutable after v2 is published!
    const profileRes = await fetch(`${baseUrl}/api/v1/commercial/tenants/tenant_apex_01/profile`, {
      headers: schoolHeaders
    });
    assert.equal(profileRes.status, 200);
    const profileBody = (await profileRes.json()) as { data: { subscriptions: Array<{ contractTotalNgn: number }> } };
    assert.equal(profileBody.data.subscriptions[0].contractTotalNgn, originalContractTotal);
  });
});

// ============================================================================
// CATEGORY E: Durable Persistence, Restart Reload, PostgreSQL ACID & Rollback
// ============================================================================
test('Category E: Published price books survive restart, persist durably to PostgreSQL with optimistic locking, and roll back cleanly on failure', async () => {
  // 1. Restart persistence across engine instances (using isolated temp file, NEVER touching data/)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-pricebook-test-'));
  const snapshotFile = path.join(tmpDir, 'commercial_registry.json');
  try {
    const engine1 = new CommercialPlatformEngine({ persistencePath: snapshotFile });
    const draft1 = engine1.getWorkingDraftPriceBook()!;
    const starter = draft1.items.find(i => i.serviceId === 'PLAN_STARTER_ACADEMY')!;
    engine1.upsertPriceBookItem(
      { ...starter, amountNgn: 188000, monthlyPriceNgn: 188000, annualPriceNgn: 1880000 },
      { id: 'usr_maker', email: 'maker@curriculumserver.ng', reason: 'Pre-restart tariff update' }
    );
    const { published } = publishDraftLifecycle(engine1, draft1.id, 'maker@curriculumserver.ng', 'finance@curriculumserver.ng');

    // Restart: instantiate brand-new engine from persisted snapshot
    const engine2 = new CommercialPlatformEngine({ persistencePath: snapshotFile });
    const reloadedCatalog = engine2.getPublicCommercialCatalog();
    assert.equal(reloadedCatalog.available, true);
    assert.equal(reloadedCatalog.priceBookVersionId, published.id);
    const reloadedStarter = reloadedCatalog.publicPlans.find(p => p.serviceId === 'PLAN_STARTER_ACADEMY')!;
    assert.equal(reloadedStarter.pricing.monthlyNgn, 188000);
    assert.equal(reloadedStarter.pricing.yearlyNgn, 1880000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. PostgreSQL DurableEngineStateRepository + multi-instance hydration + optimistic locking + rollback
  const pgRows = new Map<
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
  >();
  let failNextCommit = false;
  const runMockQuery = async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    if (normalized === 'BEGIN' || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }
    if (normalized.startsWith("SELECT set_config(") || normalized.startsWith('SELECT pg_advisory_xact_lock')) {
      return { rows: [], rowCount: 0 };
    }
    if (normalized.includes('control_plane.durable_engine_states')) {
      if (normalized.startsWith('SELECT')) {
        const pk = `${params[0]}::${params[1]}::${params[2]}`;
        const row = pgRows.get(pk);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (normalized.startsWith('INSERT INTO control_plane.durable_engine_states')) {
        const [engineName, tenantScope, stateKey, payloadJson, payloadSha256, updatedBy] = params as [
          string,
          string,
          string,
          string,
          string,
          string
        ];
        const pk = `${engineName}::${tenantScope}::${stateKey}`;
        const existing = pgRows.get(pk);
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
        pgRows.set(pk, next);
        return { rows: [next], rowCount: 1 };
      }
      if (normalized.startsWith('UPDATE control_plane.durable_engine_states')) {
        const [engineName, tenantScope, stateKey, payloadJson, payloadSha256, updatedBy, expectedVersion] =
          params as [string, string, string, string, string, string, number];
        const pk = `${engineName}::${tenantScope}::${stateKey}`;
        const existing = pgRows.get(pk);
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
        pgRows.set(pk, updated);
        return { rows: [updated], rowCount: 1 };
      }
    }
    return { rows: [], rowCount: 0 };
  };
  const mockPool = {
    query: runMockQuery,
    async connect() {
      return {
        async query(sql: string, params?: unknown[]) {
          if (failNextCommit && sql.includes('INSERT INTO billing.price_book_versions')) {
            failNextCommit = false;
            throw new Error('SIMULATED_PG_TX_ERROR');
          }
          return runMockQuery(sql, params);
        },
        release() {}
      };
    }
  } as unknown as NonNullable<NonNullable<ConstructorParameters<typeof CommercialPlatformEngine>[0]>['pool']>;

  const pgEngineA = new CommercialPlatformEngine({ persistencePath: null, pool: mockPool });
  const pgEngineB = new CommercialPlatformEngine({ persistencePath: null, pool: mockPool });

  const draft = pgEngineA.getWorkingDraftPriceBook()!;
  pgEngineA.submitPriceBookVersion(draft.id, {
    id: 'usr_maker',
    email: 'maker@curriculumserver.ng',
    reason: 'Submit for PG durable publish'
  });
  pgEngineA.approvePriceBookVersion(draft.id, {
    id: 'usr_fin',
    email: 'finance@curriculumserver.ng',
    role: 'finance_controller',
    reason: 'Approved for PG durable publish'
  });
  await pgEngineA.persistToPostgresNow();

  // Durable publish succeeds and increments version
  const pubResult = await pgEngineA.publishPriceBookVersionDurable(
    draft.id,
    {
      id: 'usr_fin',
      email: 'finance@curriculumserver.ng',
      role: 'finance_controller',
      reason: 'Durable publish v1'
    },
    { expectedVersion: pgEngineA.getStateVersion() }
  );
  assert.equal(pubResult.published.status, 'published');

  // Second instance hydrates directly from PostgreSQL and sees identical published catalog
  const hydrated = await pgEngineB.hydrateFromPostgres();
  assert.equal(hydrated, true);
  assert.equal(pgEngineB.getPublicCommercialCatalog().priceBookVersionId, pubResult.published.id);

  // Prepare v2 and test rollback when PostgreSQL write fails (or optimistic version conflict occurs)
  const v2Draft = pgEngineA.createDraftPriceBookVersion({
    id: 'usr_maker',
    email: 'maker@curriculumserver.ng',
    reason: 'Draft v2 rollback test'
  });
  pgEngineA.submitPriceBookVersion(v2Draft.id, {
    id: 'usr_maker',
    email: 'maker@curriculumserver.ng',
    reason: 'Submit v2'
  });
  pgEngineA.approvePriceBookVersion(v2Draft.id, {
    id: 'usr_fin',
    email: 'finance@curriculumserver.ng',
    role: 'finance_controller',
    reason: 'Approve v2'
  });

  // Stale expectedVersion triggers DurableStateConflictError and rolls back in-memory state cleanly!
  await assert.rejects(
    () =>
      pgEngineA.publishPriceBookVersionDurable(
        v2Draft.id,
        {
          id: 'usr_fin',
          email: 'finance@curriculumserver.ng',
          role: 'finance_controller',
          reason: 'Stale publish attempt'
        },
        { expectedVersion: 99999 }
      ),
    (err: unknown) => err instanceof DurableStateConflictError && err.code === 'VERSION_CONFLICT'
  );
  assert.equal(
    pgEngineA.getPublishedPriceBook()?.id,
    pubResult.published.id,
    'Failed publication must roll back completely and keep prior published price book active'
  );
  assert.equal(
    pgEngineA.getPriceBookById(v2Draft.id)?.status,
    'approved',
    'Rolled-back target version must return to approved status'
  );

  // 3. Verify relational billing.* ACID sync helper executes inside BEGIN/COMMIT and rolls back on error
  const executedSql: string[] = [];
  const txPool = {
    async connect() {
      return {
        async query(sql: string) {
          executedSql.push(sql.trim().split('\n')[0]);
          if (failNextCommit && sql.includes('billing.price_book_versions')) {
            failNextCommit = false;
            throw new Error('TX_FAIL');
          }
          if (sql.includes('INSERT INTO billing.price_book_versions')) {
            return { rows: [{ id: 'uuid-pb-v1' }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release() {}
      };
    }
  } as unknown as Parameters<typeof syncPriceBookVersionAtomic>[0];

  await syncPriceBookVersionAtomic(txPool, pubResult.published, pgEngineA.getAuditLogs());
  assert.equal(executedSql[0], 'BEGIN');
  assert.equal(executedSql[executedSql.length - 1], 'COMMIT');

  executedSql.length = 0;
  failNextCommit = true;
  await assert.rejects(() => syncPriceBookVersionAtomic(txPool, pubResult.published, []));
  assert.equal(executedSql[0], 'BEGIN');
  assert.equal(executedSql[executedSql.length - 1], 'ROLLBACK');
});
