import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHomepageRouter } from '../homepageRoutes';
import { InMemoryTransactionalWebsiteStore } from './durableWebsiteRepository';
import { UnifiedWebsiteService } from './unifiedWebsiteService';
import { HomepageEngineManager } from '../homepageEngineManager';
import type { TenantSecurityContext } from '../../src/services/tenantSecurityContext';
import { detectActiveApplication } from '../../src/services/domainRouter';

type TestTokenInput = {
  tenantId: string;
  userId: string;
  role: string;
  email: string;
  sessionId: string;
  permissions?: string[];
};

type TestTokenContext = TenantSecurityContext & { permissions?: string[] };

function createTestHarness(options?: {
  store?: InMemoryTransactionalWebsiteStore | null;
  env?: NodeJS.ProcessEnv;
}) {
  const store = options && 'store' in options ? options.store : new InMemoryTransactionalWebsiteStore();
  const unifiedWebsiteService = new UnifiedWebsiteService({
    repository: store,
    env: options?.env ?? { NODE_ENV: 'production' }
  });

  const tokenRegistry = new Map<string, TestTokenContext>();
  const registerToken = (token: string, input: TestTokenInput) => {
    const fullContext = {
      appId: 'curriculum_server',
      schoolName: input.tenantId,
      subscriptionTier: 'enterprise',
      status: 'active',
      ...input
    } as unknown as TestTokenContext;
    tokenRegistry.set(token, fullContext);
    return token;
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1',
    createHomepageRouter({
      manager: new HomepageEngineManager(),
      unifiedWebsiteService,
      signingConfigured: () => true,
      verifyToken: (token: string) => {
        const found = tokenRegistry.get(token);
        return found ? { valid: true, context: found } : { valid: false, error: 'Invalid token' };
      }
    })
  );

  const server = http.createServer(app);
  return { server, store, unifiedWebsiteService, registerToken };
}

async function listen(server: http.Server): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  };
}

async function reqJson(
  baseUrl: string,
  method: string,
  path: string,
  options?: { token?: string; body?: unknown }
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (options?.token) headers.Authorization = `Bearer ${options.token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

// =============================================================================
// CATEGORY A: School-Instance F0 Initialization, Governance, Rollback & Restart
// =============================================================================

test('Category A: School-instance F0 auto-init, idempotency, Proprietor/ICT governance, rollback, restart persistence & cross-tenant isolation', async () => {
  const sharedStore = new InMemoryTransactionalWebsiteStore();
  const h1 = createTestHarness({ store: sharedStore, env: { NODE_ENV: 'production' } });
  const srv1 = await listen(h1.server);

  const superAdminToken = h1.registerToken('tok_super_admin', {
    tenantId: 'platform_eastforte',
    userId: 'sa-1',
    role: 'super_admin',
    email: 'superadmin@eastforte.com',
    sessionId: 'sess-sa-1'
  });
  const propAToken = h1.registerToken('tok_prop_a', {
    tenantId: 'tenant-school-a',
    userId: 'prop-a',
    role: 'proprietor',
    email: 'proprietor@schoola.sch.ng',
    sessionId: 'sess-pa'
  });
  const ictAToken = h1.registerToken('tok_ict_a', {
    tenantId: 'tenant-school-a',
    userId: 'ict-a',
    role: 'ict_system_admin',
    email: 'ict@schoola.sch.ng',
    sessionId: 'sess-ia'
  });
  const propBToken = h1.registerToken('tok_prop_b', {
    tenantId: 'tenant-school-b',
    userId: 'prop-b',
    role: 'proprietor',
    email: 'proprietor@schoolb.sch.ng',
    sessionId: 'sess-pb'
  });

  try {
    // 1. Provision School A via F0 initialization endpoint
    const init1 = await reqJson(srv1.baseUrl, 'POST', '/api/v1/server/homepage/inst-school-a/initialize-f0', {
      token: superAdminToken,
      body: {
        tenantId: 'tenant-school-a',
        schoolName: 'Horizon Model College, Enugu',
        schoolSlug: 'horizon-enugu',
        domain: 'horizon.sch.ng',
        contactEmail: 'info@horizon.sch.ng',
        contactPhone: '+234 803 111 2222'
      }
    });
    assert.equal(init1.status, 201);
    assert.equal(init1.body.data.createdNew, true);
    assert.equal(init1.body.data.homepageReady, true);
    assert.equal(init1.body.data.domain, 'horizon.sch.ng');

    // 2. Public school homepage resolves without authentication
    const pub1 = await reqJson(srv1.baseUrl, 'GET', '/api/v1/homepage/instance/horizon.sch.ng');
    assert.equal(pub1.status, 200);
    assert.equal(pub1.body.data.branding.institutionName, 'Horizon Model College, Enugu');
    assert.equal(pub1.body.data.versionNumber, 1);

    // 3. Proprietor saves draft -> NOT leaked publicly
    const draftSave = await h1.unifiedWebsiteService.saveSchoolDraft(
      'inst-school-a',
      {
        hero: {
          ...pub1.body.data.hero,
          headline: 'Welcome to Horizon Model College — 2026 Admissions Open'
        },
        expectedDraftRevision: 1
      },
      { role: 'proprietor', tenantId: 'tenant-school-a', email: 'proprietor@schoola.sch.ng' }
    );
    assert.equal(draftSave.draftRevision, 2);

    const pubDuringDraft = await reqJson(srv1.baseUrl, 'GET', '/api/v1/homepage/instance/inst-school-a');
    assert.notEqual(
      pubDuringDraft.body.data.hero.headline,
      'Welcome to Horizon Model College — 2026 Admissions Open',
      'Unpublished school draft must NEVER leak to public endpoint'
    );

    // 4. Proprietor publishes directly -> v2 live
    const pubResult = await h1.unifiedWebsiteService.publishSchoolHomepage(
      'inst-school-a',
      { role: 'proprietor', tenantId: 'tenant-school-a', email: 'proprietor@schoola.sch.ng' },
      { changelog: 'Opened 2026 admissions banner', expectedPublishedVersion: 1 }
    );
    assert.equal(pubResult.status, 'published');
    assert.equal(pubResult.publishedConfig.versionNumber, 2);

    // 5. Re-running F0 provisioning initialization is strictly idempotent and NEVER overwrites customizations!
    const initRetry = await reqJson(srv1.baseUrl, 'POST', '/api/v1/server/homepage/inst-school-a/initialize-f0', {
      token: superAdminToken,
      body: {
        tenantId: 'tenant-school-a',
        schoolName: 'Horizon Model College, Enugu'
      }
    });
    assert.equal(initRetry.status, 200);
    assert.equal(initRetry.body.data.createdNew, false);
    assert.equal(initRetry.body.data.publishedVersion, 2);

    const afterRetryPub = await reqJson(srv1.baseUrl, 'GET', '/api/v1/homepage/instance/inst-school-a');
    assert.equal(
      afterRetryPub.body.data.hero.headline,
      'Welcome to Horizon Model College — 2026 Admissions Open'
    );

    // 6. ICT submits change -> queued for Proprietor approval (cannot publish directly!)
    await h1.unifiedWebsiteService.saveSchoolDraft(
      'inst-school-a',
      {
        hero: {
          ...pubResult.publishedConfig.hero,
          headline: 'ICT Proposed STEM Lab Showcase'
        }
      },
      { role: 'ict_system_admin', tenantId: 'tenant-school-a', email: 'ict@schoola.sch.ng' }
    );
    const ictSubmit = await h1.unifiedWebsiteService.publishSchoolHomepage(
      'inst-school-a',
      { role: 'ict_system_admin', tenantId: 'tenant-school-a', email: 'ict@schoola.sch.ng' },
      { changelog: 'Proposed STEM showcase headline' }
    );
    assert.equal(ictSubmit.status, 'pending_proprietor_approval');
    assert.ok(ictSubmit.approval?.approvalId);

    // ICT cannot approve own request
    await assert.rejects(
      () =>
        h1.unifiedWebsiteService.approveSchoolChange(
          'inst-school-a',
          ictSubmit.approval!.approvalId,
          { role: 'ict_system_admin', tenantId: 'tenant-school-a', email: 'ict@schoola.sch.ng' }
        ),
      /ACCESS_DENIED/
    );

    // 7. Proprietor approves ICT submission -> v3 live
    const approved = await h1.unifiedWebsiteService.approveSchoolChange(
      'inst-school-a',
      ictSubmit.approval!.approvalId,
      { role: 'proprietor', tenantId: 'tenant-school-a', email: 'proprietor@schoola.sch.ng' },
      'Verified STEM showcase copy'
    );
    assert.equal(approved.publishedConfig.versionNumber, 3);
    assert.equal(approved.publishedConfig.hero.headline, 'ICT Proposed STEM Lab Showcase');

    // 8. Proprietor rolls back to v2 -> creates NEW v4 without deleting history
    const rolledBack = await h1.unifiedWebsiteService.rollbackSchoolHomepage(
      'inst-school-a',
      2,
      { role: 'proprietor', tenantId: 'tenant-school-a', email: 'proprietor@schoola.sch.ng' }
    );
    assert.equal(rolledBack.versionNumber, 4);
    assert.equal(rolledBack.hero.headline, 'Welcome to Horizon Model College — 2026 Admissions Open');

    // 9. Cross-school isolation: Proprietor B denied on School A
    await assert.rejects(
      () =>
        h1.unifiedWebsiteService.getAdminSchoolHomepage('inst-school-a', {
          role: 'proprietor',
          tenantId: 'tenant-school-b',
          email: 'proprietor@schoolb.sch.ng'
        }),
      /ACCESS_DENIED/
    );

    const mediaCrossTenant = await reqJson(srv1.baseUrl, 'POST', '/api/v1/server/homepage/inst-school-a/media', {
      token: propBToken,
      body: {
        assetKind: 'logo',
        fileName: 'evil.png',
        mimeType: 'image/png',
        byteSize: 1024,
        storageObjectKey: 'websites/school_instance/tenant-school-b/evil.png',
        publicUrl: 'https://storage.googleapis.com/bucket/evil.png'
      }
    });
    assert.equal(mediaCrossTenant.status, 403);

    // Unused tokens sanity check (confirm valid media upload works for School A Proprietor)
    const mediaValid = await reqJson(srv1.baseUrl, 'POST', '/api/v1/server/homepage/inst-school-a/media', {
      token: propAToken,
      body: {
        assetKind: 'logo',
        fileName: 'crest.webp',
        mimeType: 'image/webp',
        byteSize: 20480,
        storageObjectKey: 'websites/school_instance/tenant-school-a/crest.webp',
        publicUrl: 'https://storage.googleapis.com/eastforte-media/crest.webp'
      }
    });
    assert.equal(mediaValid.status, 201);
    assert.ok(ictAToken);
  } finally {
    await srv1.close();
  }

  // 10. Restart simulation: Fresh UnifiedWebsiteService against same durable store preserves v4 & all 4 snapshots!
  const restartedService = new UnifiedWebsiteService({
    repository: sharedStore,
    env: { NODE_ENV: 'production' }
  });
  const afterRestart = await restartedService.getAdminSchoolHomepage('inst-school-a', {
    role: 'proprietor',
    tenantId: 'tenant-school-a',
    email: 'proprietor@schoola.sch.ng'
  });
  assert.equal(afterRestart.published.versionNumber, 4);
  assert.equal(afterRestart.versions.length, 4, 'All 4 immutable versions including rollback v4 must be preserved');
  assert.equal(afterRestart.mediaAssets.length, 1);
});

// =============================================================================
// CATEGORY B & C: Independent Central Website Management (Curriculum Server & Flow)
// =============================================================================

test('Categories B & C: Independent Curriculum Server and Curriculum Flow central CMS, draft isolation, publish, rollback & domain routing', async () => {
  const sharedStore = new InMemoryTransactionalWebsiteStore();
  const h = createTestHarness({ store: sharedStore, env: { NODE_ENV: 'production' } });
  const srv = await listen(h.server);

  const superAdminToken = h.registerToken('tok_cp_sa', {
    tenantId: 'platform_eastforte',
    userId: 'cp-sa-1',
    role: 'super_admin',
    email: 'admin@eastforte.com',
    sessionId: 'sess-cp-1'
  });

  try {
    // 1. Control Plane lists ONLY the 2 central websites with canonical domains & components
    const listRes = await reqJson(srv.baseUrl, 'GET', '/api/v1/server/websites', { token: superAdminToken });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.data.length, 2);
    const csSummary = listRes.body.data.find((w: any) => w.siteKey === 'curriculum_server');
    const cfSummary = listRes.body.data.find((w: any) => w.siteKey === 'curriculum_flow');
    assert.equal(csSummary.canonicalDomain, 'curriculumserver.com.ng');
    assert.equal(csSummary.canonicalComponent, 'CurriculumServerPublicHome');
    assert.equal(cfSummary.canonicalDomain, 'curriculumflow.com.ng');
    assert.equal(cfSummary.canonicalComponent, 'CurriculumFlowPublicHome');

    // 2. Domain router resolves canonical domains cleanly
    assert.equal(detectActiveApplication({ hostname: 'curriculumserver.com.ng', buildIdentity: null }), 'curriculum_server');
    assert.equal(detectActiveApplication({ hostname: 'curriculumflow.com', buildIdentity: null }), 'curriculum_flow');
    assert.equal(detectActiveApplication({ hostname: 'curriculumflow.com.ng', buildIdentity: null }), 'curriculum_flow');
    assert.equal(detectActiveApplication({ hostname: 'horizon.curriculumflow.com', buildIdentity: null }), 'instance_homepage');

    // 3. Edit Curriculum Server draft -> public site must NOT show draft
    const csDraft = await reqJson(srv.baseUrl, 'PUT', '/api/v1/server/websites/curriculum_server/draft', {
      token: superAdminToken,
      body: {
        expectedDraftRevision: 1,
        hero: {
          badgeText: 'NERDC 2026 ENTERPRISE EDITION',
          headline: 'Unified School Cloud Infrastructure for Every District.',
          subheadline: 'Authoritative multi-school governance built by EastForte.',
          primaryCtaLabel: 'Start Deployment →',
          secondaryCtaLabel: 'Inspect Modules',
          trustHighlights: [
            { label: '99.99%', sublabel: 'Cloud reliability' },
            { label: '100% Isolated', sublabel: 'Tenant RLS' },
            { label: 'Flexible Plans', sublabel: 'Monthly or Annual' }
          ]
        }
      }
    });
    assert.equal(csDraft.status, 200);
    assert.equal(csDraft.body.data.draftRevision, 2);

    const csPubBefore = await reqJson(srv.baseUrl, 'GET', '/api/v1/websites/public/curriculum_server');
    assert.equal(csPubBefore.status, 200);
    assert.equal(csPubBefore.body.data.version, 1);
    assert.notEqual(csPubBefore.body.data.hero.headline, 'Unified School Cloud Infrastructure for Every District.');

    // 4. Publish Curriculum Server -> v2 live
    const csPublish = await reqJson(srv.baseUrl, 'POST', '/api/v1/server/websites/curriculum_server/publish', {
      token: superAdminToken,
      body: { publishNote: 'Q4 messaging refresh', expectedPublishedVersion: 1, expectedDraftRevision: 2 }
    });
    assert.equal(csPublish.status, 200);
    assert.equal(csPublish.body.data.version, 2);

    const csResolved = await reqJson(srv.baseUrl, 'GET', '/api/v1/websites/resolve?domain=curriculumserver.com.ng');
    assert.equal(csResolved.status, 200);
    assert.equal(csResolved.body.data.scope, 'curriculum_server');
    assert.equal(csResolved.body.data.publishedConfig.hero.headline, 'Unified School Cloud Infrastructure for Every District.');

    // 5. Independently edit & publish Curriculum Flow -> v2 live WITHOUT altering Curriculum Server!
    const cfDraft = await reqJson(srv.baseUrl, 'PUT', '/api/v1/server/websites/curriculum_flow/draft', {
      token: superAdminToken,
      body: {
        expectedDraftRevision: 1,
        hero: {
          badgeText: 'CURRICULUM FLOW 2026',
          headline: 'Every Classroom, Bursary & Parent Connected.',
          subheadline: 'Built for Nigerian schools with offline resilience.',
          primaryCtaLabel: 'Launch School Portal →',
          secondaryCtaLabel: 'View Live Demo',
          trustHighlights: [
            { label: '5 Suites', sublabel: 'End-to-end ERP' },
            { label: 'Offline Sync', sublabel: 'Always ready' },
            { label: 'Private Vault', sublabel: 'Locked per school' }
          ]
        }
      }
    });
    assert.equal(cfDraft.status, 200);

    const cfPublish = await reqJson(srv.baseUrl, 'POST', '/api/v1/server/websites/curriculum_flow/publish', {
      token: superAdminToken,
      body: { publishNote: 'Updated Flow hero messaging' }
    });
    assert.equal(cfPublish.status, 200);
    assert.equal(cfPublish.body.data.version, 2);

    // Verify Curriculum Flow resolves on BOTH curriculumflow.com AND curriculumflow.com.ng
    const cfResolveCom = await reqJson(srv.baseUrl, 'GET', '/api/v1/websites/resolve?domain=curriculumflow.com');
    const cfResolveNg = await reqJson(srv.baseUrl, 'GET', '/api/v1/websites/resolve?domain=curriculumflow.com.ng');
    assert.equal(cfResolveCom.body.data.publishedConfig.hero.headline, 'Every Classroom, Bursary & Parent Connected.');
    assert.equal(cfResolveNg.body.data.publishedConfig.hero.headline, 'Every Classroom, Bursary & Parent Connected.');

    // Verify Curriculum Server is 100% UNCHANGED!
    const csStillIntact = await reqJson(srv.baseUrl, 'GET', '/api/v1/websites/public/curriculum_server');
    assert.equal(csStillIntact.body.data.version, 2);
    assert.equal(csStillIntact.body.data.hero.headline, 'Unified School Cloud Infrastructure for Every District.');

    // 6. Rollback Curriculum Server to v1 -> creates NEW v3 & audit history records rollback
    const csRollback = await reqJson(srv.baseUrl, 'POST', '/api/v1/server/websites/curriculum_server/rollback', {
      token: superAdminToken,
      body: { targetVersionNumber: 1, note: 'Revert to original launch headline' }
    });
    assert.equal(csRollback.status, 200);
    assert.equal(csRollback.body.data.version, 3);
    assert.equal(
      csRollback.body.data.hero.headline,
      'Run your entire school—or an entire district—on one secure platform.'
    );

    // Audit trail contains draft, publish, rollback entries
    const auditRes = await reqJson(srv.baseUrl, 'GET', '/api/v1/server/websites/curriculum_server/audit', {
      token: superAdminToken
    });
    assert.equal(auditRes.status, 200);
    const ops = auditRes.body.data.map((a: any) => a.operation);
    assert.ok(ops.includes('central_draft_saved'));
    assert.ok(ops.includes('central_published'));
    assert.ok(ops.includes('central_rolled_back'));
  } finally {
    await srv.close();
  }
});

// =============================================================================
// CATEGORY D: Comprehensive Authorization, RBAC, XSS & Media Security Tests
// =============================================================================

test('Category D: Strict RBAC, school-vs-central isolation, editor/publisher separation, XSS blocking & media validation', async () => {
  const sharedStore = new InMemoryTransactionalWebsiteStore();
  const h = createTestHarness({ store: sharedStore, env: { NODE_ENV: 'production' } });
  const srv = await listen(h.server);

  const teacherToken = h.registerToken('tok_teacher', {
    tenantId: 'tenant-1',
    userId: 't-1',
    role: 'teacher',
    email: 'teacher@school.sch.ng',
    sessionId: 's-t'
  });
  const studentToken = h.registerToken('tok_student', {
    tenantId: 'tenant-1',
    userId: 'st-1',
    role: 'student',
    email: 'student@school.sch.ng',
    sessionId: 's-st'
  });
  const proprietorToken = h.registerToken('tok_school_prop', {
    tenantId: 'tenant-1',
    userId: 'p-1',
    role: 'proprietor',
    email: 'proprietor@school.sch.ng',
    sessionId: 's-p'
  });
  const unauthorizedCpToken = h.registerToken('tok_cp_billing', {
    tenantId: 'platform_eastforte',
    userId: 'cp-bill',
    role: 'billing_clerk',
    email: 'billing@eastforte.com',
    sessionId: 's-b'
  });
  const editorOnlyToken = h.registerToken('tok_cp_editor', {
    tenantId: 'platform_eastforte',
    userId: 'cp-ed',
    role: 'website_editor',
    email: 'editor@eastforte.com',
    sessionId: 's-ed',
    permissions: [
      'website_management.view',
      'website_management.curriculum_server.edit',
      'website_management.draft.save',
      'website_management.preview'
    ]
  });
  const publisherToken = h.registerToken('tok_cp_pub', {
    tenantId: 'platform_eastforte',
    userId: 'cp-pub',
    role: 'website_publisher',
    email: 'publisher@eastforte.com',
    sessionId: 's-pub'
  });

  try {
    // 1. Unauthenticated -> 401
    assert.equal((await reqJson(srv.baseUrl, 'GET', '/api/v1/server/websites')).status, 401);
    assert.equal((await reqJson(srv.baseUrl, 'PUT', '/api/v1/server/websites/curriculum_server/draft', { body: {} })).status, 401);

    // 2. Teacher, Student, and School Proprietor -> 403 on ALL central website routes
    for (const tok of [teacherToken, studentToken, proprietorToken, unauthorizedCpToken]) {
      assert.equal((await reqJson(srv.baseUrl, 'GET', '/api/v1/server/websites', { token: tok })).status, 403);
      assert.equal((await reqJson(srv.baseUrl, 'PUT', '/api/v1/server/websites/curriculum_server/draft', { token: tok, body: {} })).status, 403);
      assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/v1/server/websites/curriculum_flow/publish', { token: tok, body: {} })).status, 403);
    }

    // 3. Control Plane website_editor (scoped ONLY to curriculum_server) can draft curriculum_server,
    //    is DENIED on curriculum_flow, and DENIED on direct publish!
    const okDraft = await reqJson(srv.baseUrl, 'PUT', '/api/v1/server/websites/curriculum_server/draft', {
      token: editorOnlyToken,
      body: { tagline: 'Editorial Draft Tagline' }
    });
    assert.equal(okDraft.status, 200);

    const deniedFlowDraft = await reqJson(srv.baseUrl, 'PUT', '/api/v1/server/websites/curriculum_flow/draft', {
      token: editorOnlyToken,
      body: { tagline: 'Should be denied' }
    });
    assert.equal(deniedFlowDraft.status, 403);

    const deniedPublish = await reqJson(srv.baseUrl, 'POST', '/api/v1/server/websites/curriculum_server/publish', {
      token: editorOnlyToken,
      body: {}
    });
    assert.equal(deniedPublish.status, 403);

    // Editor submits for approval (202) -> Publisher approves and publishes (200)!
    const submitRes = await reqJson(srv.baseUrl, 'POST', '/api/v1/server/websites/curriculum_server/approvals/submit', {
      token: editorOnlyToken,
      body: { summary: 'Ready for publisher sign-off' }
    });
    assert.equal(submitRes.status, 202);
    const approvalId = submitRes.body.data.approvalId;

    const approveRes = await reqJson(
      srv.baseUrl,
      'POST',
      `/api/v1/server/websites/curriculum_server/approvals/${approvalId}/approve`,
      { token: publisherToken, body: { reviewNote: 'Approved by authorized publisher' } }
    );
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.body.data.version, 2);

    // 4. XSS script injection & unsafe javascript: URL blocked with 400
    const xssAttempt = await reqJson(srv.baseUrl, 'PUT', '/api/v1/server/websites/curriculum_server/draft', {
      token: editorOnlyToken,
      body: { tagline: '<script>alert("xss")</script>' }
    });
    assert.equal(xssAttempt.status, 400);
    assert.equal(xssAttempt.body.code, 'UNSAFE_CONTENT_BLOCKED');

    const jsUrlAttempt = await reqJson(srv.baseUrl, 'PUT', '/api/v1/server/websites/curriculum_server/draft', {
      token: editorOnlyToken,
      body: {
        legalLinks: [{ label: 'Bad Link', href: 'javascript:alert(1)' }]
      }
    });
    assert.equal(jsUrlAttempt.status, 400);
    assert.equal(jsUrlAttempt.body.code, 'UNSAFE_URL_BLOCKED');

    // 5. Unsafe media type blocked with 400
    const badMedia = await reqJson(srv.baseUrl, 'POST', '/api/v1/server/websites/curriculum_server/media', {
      token: h.registerToken('tok_sa_media', {
        tenantId: 'platform_eastforte',
        userId: 'sa-m',
        role: 'super_admin',
        email: 'sa@eastforte.com',
        sessionId: 's-m'
      }),
      body: {
        assetKind: 'hero_image',
        fileName: 'shell.html',
        mimeType: 'text/html',
        byteSize: 512,
        storageObjectKey: 'websites/curriculum_server/platform_eastforte/shell.html',
        publicUrl: 'https://storage.googleapis.com/eastforte/shell.html'
      }
    });
    assert.equal(badMedia.status, 400);
    assert.equal(badMedia.body.code, 'UNSUPPORTED_MEDIA_TYPE');
  } finally {
    await srv.close();
  }
});

// =============================================================================
// CATEGORY E: Production Persistence, Multi-Replica, Optimistic Concurrency,
//             Atomic Transactions & Fail-Closed 503 Guard
// =============================================================================

test('Category E: Multi-replica consistency, optimistic concurrency 409, atomic rollback, and fail-closed 503 without durable store in production', async () => {
  // 1. Fail-closed 503 when NODE_ENV=production and NO durable repository is configured!
  const unconfiguredHarness = createTestHarness({ store: null, env: { NODE_ENV: 'production' } });
  const unconfiguredSrv = await listen(unconfiguredHarness.server);
  const saTok = unconfiguredHarness.registerToken('tok_sa_unconf', {
    tenantId: 'platform_eastforte',
    userId: 'sa',
    role: 'super_admin',
    email: 'sa@eastforte.com',
    sessionId: 's-unconf'
  });

  try {
    const res503 = await reqJson(unconfiguredSrv.baseUrl, 'PUT', '/api/v1/server/websites/curriculum_server/draft', {
      token: saTok,
      body: { tagline: 'Should fail closed 503' }
    });
    assert.equal(res503.status, 503);
    assert.equal(res503.body.code, 'DURABLE_PERSISTENCE_UNAVAILABLE');
  } finally {
    await unconfiguredSrv.close();
  }

  // 2. Multi-replica consistency, 409 conflict protection, and atomic transaction rollback
  const sharedStore = new InMemoryTransactionalWebsiteStore();
  const replicaA = new UnifiedWebsiteService({ repository: sharedStore, env: { NODE_ENV: 'production' } });
  const replicaB = new UnifiedWebsiteService({ repository: sharedStore, env: { NODE_ENV: 'production' } });
  const adminActor = { email: 'admin@eastforte.com', role: 'super_admin', isControlPlaneAdmin: true };

  // Replica A saves draft r2
  const savedA = await replicaA.saveCentralWebsiteDraft(
    'curriculum_flow',
    { tagline: 'Replica A Update', expectedDraftRevision: 1 },
    adminActor
  );
  assert.equal(savedA.draftRevision, 2);

  // Replica B attempts stale save expecting revision 1 -> 409 WEBSITE_CONCURRENCY_CONFLICT!
  await assert.rejects(
    () =>
      replicaB.saveCentralWebsiteDraft(
        'curriculum_flow',
        { tagline: 'Stale Replica B Overwrite', expectedDraftRevision: 1 },
        adminActor
      ),
    (err: any) => err?.httpStatus === 409 && err?.code === 'WEBSITE_CONCURRENCY_CONFLICT'
  );

  // Simulated mid-publish failure rolls back atomically -> live version stays v1, zero partial writes
  sharedStore.simulateFailureOnNextPublish = true;
  await assert.rejects(
    () => replicaA.publishCentralWebsite('curriculum_flow', adminActor, { publishNote: 'Should abort' }),
    /SIMULATED_TRANSACTION_FAILURE/
  );
  const pubAfterAbort = await replicaB.getPublicCentralWebsite('curriculum_flow');
  assert.equal(pubAfterAbort.version, 1, 'Failed publish transaction must not leave partial state');

  // Successful publish on Replica A is immediately visible on Replica B!
  const publishedA = await replicaA.publishCentralWebsite('curriculum_flow', adminActor, {
    publishNote: 'Multi-replica verified publish'
  });
  assert.equal(publishedA.version, 2);

  const pubOnReplicaB = await replicaB.getPublicCentralWebsite('curriculum_flow');
  assert.equal(pubOnReplicaB.version, 2);
  assert.equal(pubOnReplicaB.tagline, 'Replica A Update');
});
