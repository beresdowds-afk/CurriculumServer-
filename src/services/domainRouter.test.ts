import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectActiveApplication,
  isTenantSubdomainHostname,
  PRODUCTION_DOMAINS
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

test('Unified development mode preserves canonical domain precedence and local switching', () => {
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
      search: '?app=server'
    }),
    'curriculum_server'
  );
  assert.equal(
    detectActiveApplication({
      buildIdentity: null,
      hostname: 'localhost',
      search: '?app=flow'
    }),
    'curriculum_flow'
  );
  assert.equal(
    detectActiveApplication({
      buildIdentity: null,
      hostname: 'localhost',
      search: '?instance=greenfield'
    }),
    'instance_homepage'
  );
  assert.equal(
    detectActiveApplication({
      buildIdentity: null,
      hostname: 'localhost',
      savedApp: 'curriculum_server'
    }),
    'curriculum_server'
  );
});
