import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSchoolInstanceUrl,
  CANONICAL_LANDING_URLS,
  detectActiveApplication,
  getCanonicalApplicationUrl,
  getResolvedInstanceParam,
  getValidatedInstanceReturnOrigin,
  isTenantSubdomainHostname,
  lockProductionApplicationIdentity,
  parseValidatedOriginApp,
  PRODUCTION_DOMAINS,
  setActiveApplication
} from './domainRouter';

test('Standalone Curriculum Server build identity is immutable and never falls back to Curriculum Flow', () => {
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_server',
      hostname: 'curriculumserver.com.ng'
    }),
    'curriculum_server'
  );
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_server',
      hostname: 'www.curriculumserver.com.ng'
    }),
    'curriculum_server'
  );
  // Even on Cloud Run service URL with conflicting query, hash, or saved localStorage preference
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_server',
      hostname: 'curriculum-server-abc123-ew.a.run.app',
      search: '?app=flow&instance=greenfield',
      hash: '#/command_center',
      savedApp: 'curriculum_flow'
    }),
    'curriculum_server'
  );
});

test('Standalone Curriculum Flow build identity never falls back to Curriculum Server while preserving tenant subdomains', () => {
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_flow',
      hostname: 'curriculumflow.com.ng'
    }),
    'curriculum_flow'
  );
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_flow',
      hostname: 'www.curriculumflow.com.ng'
    }),
    'curriculum_flow'
  );
  // Even with server query params, server hash routes, or saved server preference on .run.app
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_flow',
      hostname: 'curriculum-flow-xyz789-ew.a.run.app',
      search: '?app=server',
      hash: '#/control-plane',
      savedApp: 'curriculum_server'
    }),
    'curriculum_flow'
  );
  // Provisioned school tenant subdomains remain functional
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_flow',
      hostname: 'greenfield.curriculumflow.com.ng'
    }),
    'instance_homepage'
  );
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_flow',
      hostname: 'portal.stjudesacademy.edu.ng'
    }),
    'instance_homepage'
  );
  // Explicit instance preview query remains functional
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_flow',
      hostname: 'curriculum-flow-xyz789-ew.a.run.app',
      search: '?instance=tenant-apex-01'
    }),
    'instance_homepage'
  );
});

test('Tenant subdomain helper distinguishes school subdomains from canonical Flow hosts', () => {
  assert.equal(isTenantSubdomainHostname('greenfield.curriculumflow.com.ng'), true);
  assert.equal(isTenantSubdomainHostname('royal-heritage.curriculumflow.com.ng'), true);
  assert.equal(isTenantSubdomainHostname('curriculumflow.com.ng'), false);
  assert.equal(isTenantSubdomainHostname('www.curriculumflow.com.ng'), false);
  assert.equal(isTenantSubdomainHostname('app.curriculumflow.com.ng'), false);
  assert.equal(isTenantSubdomainHostname('curriculumserver.com.ng'), false);
});

test('Canonical domain precedence and tenant previews work while legacy combined-shell switching is retired', () => {
  for (const host of PRODUCTION_DOMAINS.SERVER) {
    assert.equal(
      detectActiveApplication({
        buildIdentity: null,
        hostname: host,
        search: '?app=flow',
        savedApp: 'curriculum_flow'
      }),
      'curriculum_server'
    );
  }
  for (const host of PRODUCTION_DOMAINS.FLOW) {
    assert.equal(
      detectActiveApplication({
        buildIdentity: null,
        hostname: host,
        search: '?app=server',
        savedApp: 'curriculum_server'
      }),
      'curriculum_flow'
    );
  }

  assert.equal(
    detectActiveApplication({
      buildIdentity: null,
      hostname: 'localhost',
      search: '?instance=greenfield'
    }),
    'instance_homepage'
  );
  // Legacy combined-shell query, hash, and savedApp switching no longer switch localhost to Curriculum Server
  assert.equal(
    detectActiveApplication({
      buildIdentity: null,
      hostname: 'localhost',
      search: '?app=server',
      hash: '#/control-plane',
      savedApp: 'curriculum_server'
    }),
    'curriculum_flow'
  );
});

test('Bidirectional cross-application setActiveApplication always navigates to canonical HTTPS landing URLs', () => {
  assert.equal(getCanonicalApplicationUrl('curriculum_server'), 'https://curriculumserver.com.ng/');
  assert.equal(getCanonicalApplicationUrl('curriculum_flow'), 'https://curriculumflow.com.ng/');

  const globalWindowHost = globalThis as unknown as { window?: unknown };
  const previousWindow = globalWindowHost.window;
  const previousIdentity = globalThis.__CURRICULUM_APP_IDENTITY__;

  const runWithMockWindow = (hostname: string, href: string, fn: () => void) => {
    const assigned: string[] = [];
    globalWindowHost.window = {
      location: {
        hostname,
        href,
        assign: (url: string) => assigned.push(url)
      },
      history: { pushState: () => {} },
      dispatchEvent: () => {},
      scrollTo: () => {}
    };
    fn();
    return assigned;
  };

  try {
    // Direction 1: Curriculum Server -> Curriculum Flow (canonical domain, www, Cloud Run URL, localhost)
    lockProductionApplicationIdentity('curriculum_server');
    for (const [host, href] of [
      ['curriculumserver.com.ng', 'https://curriculumserver.com.ng/'],
      ['www.curriculumserver.com.ng', 'https://www.curriculumserver.com.ng/'],
      ['curriculum-server-abc123-ew.a.run.app', 'https://curriculum-server-abc123-ew.a.run.app/'],
      ['localhost', 'http://localhost:3000/']
    ]) {
      const assigned = runWithMockWindow(host, href, () => {
        setActiveApplication('curriculum_flow');
      });
      assert.deepEqual(
        assigned,
        [CANONICAL_LANDING_URLS.FLOW],
        `Expected Curriculum Server on ${host} to navigate to ${CANONICAL_LANDING_URLS.FLOW}`
      );
    }

    // Direction 2: Curriculum Flow -> Curriculum Server (canonical domain, www, tenant subdomain, Cloud Run URL, localhost)
    lockProductionApplicationIdentity('curriculum_flow');
    for (const [host, href] of [
      ['curriculumflow.com.ng', 'https://curriculumflow.com.ng/'],
      ['www.curriculumflow.com.ng', 'https://www.curriculumflow.com.ng/'],
      ['greenfield.curriculumflow.com.ng', 'https://greenfield.curriculumflow.com.ng/'],
      ['curriculum-flow-xyz789-ew.a.run.app', 'https://curriculum-flow-xyz789-ew.a.run.app/'],
      ['localhost', 'http://localhost:3002/']
    ]) {
      const assigned = runWithMockWindow(host, href, () => {
        setActiveApplication('curriculum_server');
      });
      assert.deepEqual(
        assigned,
        [CANONICAL_LANDING_URLS.SERVER],
        `Expected Curriculum Flow on ${host} to navigate to ${CANONICAL_LANDING_URLS.SERVER}`
      );
    }
  } finally {
    globalWindowHost.window = previousWindow;
    globalThis.__CURRICULUM_APP_IDENTITY__ = previousIdentity;
  }
});

test('Canonical Curriculum Flow hosts resolve explicit shared school-instance queries and validate return origins strictly', () => {
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_flow',
      hostname: 'curriculumflow.com.ng',
      search: '?app=instance&instance=tenant-greenfield-01&from=curriculum_server'
    }),
    'instance_homepage'
  );
  assert.equal(
    detectActiveApplication({
      buildIdentity: null,
      hostname: 'curriculumflow.com.ng',
      search: '?app=instance&instance=tenant-apex-01&from=curriculum_flow'
    }),
    'instance_homepage'
  );
  assert.equal(
    buildSchoolInstanceUrl('tenant-greenfield-01', 'curriculum_server'),
    'https://curriculumflow.com.ng/?app=instance&instance=tenant-greenfield-01&from=curriculum_server'
  );
  assert.equal(
    getResolvedInstanceParam('?app=instance&instance=tenant-greenfield-01&from=curriculum_server', 'curriculumflow.com.ng'),
    'tenant-greenfield-01'
  );
  assert.equal(parseValidatedOriginApp('curriculum_server'), 'curriculum_server');
  assert.equal(parseValidatedOriginApp('curriculum_flow'), 'curriculum_flow');
  assert.equal(parseValidatedOriginApp('https://evil.example'), null);
  assert.equal(
    getValidatedInstanceReturnOrigin('?app=instance&instance=tenant-greenfield-01&from=curriculum_server'),
    'curriculum_server'
  );
  assert.equal(
    getValidatedInstanceReturnOrigin('?app=instance&instance=tenant-greenfield-01&from=https://evil.example'),
    null
  );
});

