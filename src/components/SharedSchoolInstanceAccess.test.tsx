import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildSchoolInstanceUrl,
  CANONICAL_LANDING_URLS,
  detectActiveApplication,
  getResolvedInstanceParam,
  getValidatedInstanceReturnOrigin,
  lockProductionApplicationIdentity,
  parseValidatedOriginApp,
  setActiveApplication
} from '../services/domainRouter';
import { InstanceBrandedHomepage } from './InstanceBrandedHomepage';
import { LandingPageGeneratorPanel } from './LandingPageGeneratorPanel';
import { SchoolLandingGovernanceTab } from './SchoolLandingGovernanceTab';
import { CurriculumFlowHeader } from '../../apps/curriculum-flow/src/components/CurriculumFlowHeader';
import { createCurriculumFlowApp } from '../../apps/curriculum-flow/server';
import { createCurriculumServerApp } from '../../apps/curriculum-server/server';
import { INITIAL_PROVISIONED_TENANTS } from '../mockCurriculumServerData';
import { MOCK_USERS } from '../data/curriculumFlowData';
import { HomepageEngineManager } from '../../server/homepageEngineManager';
import { ServerSchoolManager } from '../../server/serverSchoolManager';
import { CustomerOnboardingManager } from '../../server/customerOnboardingManager';
import { SchoolGovernanceManager } from '../../server/schoolGovernanceManager';

const REPO_ROOT = process.cwd();

function collectFilesRecursive(dir: string, matcher: (filename: string) => boolean, results: string[] = []): string[] {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, matcher, results);
    } else if (matcher(entry.name)) {
      results.push(path.relative(REPO_ROOT, full));
    }
  }
  return results;
}

async function requestLocal(
  app: http.RequestListener,
  reqPath: string
): Promise<{ status: number; headers: Headers; body: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral local test port');
  }
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}${reqPath}`, { redirect: 'manual' });
    const body = await res.text();
    return { status: res.status, headers: res.headers, body };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Test A: Shared Implementation Integrity — single authoritative InstanceHomepageContainer and InstanceBrandedHomepage without duplicates', () => {
  const containerFiles = collectFilesRecursive(REPO_ROOT, (name) => /^InstanceHomepageContainer\.(t|j)sx?$/.test(name));
  const rendererFiles = collectFilesRecursive(REPO_ROOT, (name) => /^InstanceBrandedHomepage\.(t|j)sx?$/.test(name));

  assert.deepEqual(
    containerFiles,
    ['src/components/InstanceHomepageContainer.tsx'],
    `Expected exactly one authoritative InstanceHomepageContainer, found: ${containerFiles.join(', ')}`
  );
  assert.deepEqual(
    rendererFiles,
    ['src/components/InstanceBrandedHomepage.tsx'],
    `Expected exactly one authoritative InstanceBrandedHomepage, found: ${rendererFiles.join(', ')}`
  );

  // Flow standalone entry mounts the shared InstanceHomepageContainer directly
  const flowMainSource = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-flow/src/main.tsx'), 'utf8');
  assert.match(
    flowMainSource,
    /import\s+\{\s*InstanceHomepageContainer\s*\}\s+from\s+['"]\.\.\/\.\.\/\.\.\/src\/components\/InstanceHomepageContainer['"]/
  );
  assert.match(
    flowMainSource,
    /<InstanceHomepageContainer[\s\S]*?initialInstanceId=\{activeInstanceId\}[\s\S]*?originApp=\{instanceOriginApp\}/
  );

  // Legacy combined root entrypoints remain absent
  for (const forbidden of ['index.html', 'src/main.tsx', 'src/App.tsx', 'public/sw.js']) {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, forbidden)),
      false,
      `Legacy combined artifact ${forbidden} must remain removed`
    );
  }
});

test('Test B: Curriculum Server Access — preview handoff preserves exact instanceId, sets validated origin, and resolves to instance_homepage on curriculumflow.com.ng', () => {
  // 1. LandingPageGeneratorPanel exposes Preview controls for every provisioned school
  const generatorHtml = renderToStaticMarkup(
    <LandingPageGeneratorPanel
      tenants={INITIAL_PROVISIONED_TENANTS}
      actorRole="super_admin"
      onPreviewInstance={() => {}}
      onEnterWorkspace={() => {}}
    />
  );
  assert.match(generatorHtml, /Preview/);

  // 2. apps/curriculum-server/src/App.tsx passes originApp: 'curriculum_server' when previewing a school instance
  const serverAppSource = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-server/src/App.tsx'), 'utf8');
  assert.match(
    serverAppSource,
    /onPreviewInstance=\{\(instanceId\)\s*=>\s*setActiveApplication\('instance_homepage',\s*instanceId,\s*\{\s*originApp:\s*'curriculum_server'\s*\}\)\s*\}/
  );

  // 3. Canonical handoff URL encodes instanceId + validated from=curriculum_server
  const specialId = 'tenant/greenfield 01';
  const handoffUrl = buildSchoolInstanceUrl(specialId, 'curriculum_server');
  const parsedHandoff = new URL(handoffUrl);
  assert.equal(parsedHandoff.origin, 'https://curriculumflow.com.ng');
  assert.equal(parsedHandoff.searchParams.get('app'), 'instance');
  assert.equal(parsedHandoff.searchParams.get('instance'), specialId);
  assert.equal(parsedHandoff.searchParams.get('from'), 'curriculum_server');

  // 4. setActiveApplication from Curriculum Server navigates to canonical Flow instance handoff URL
  const globalWithWindow = globalThis as unknown as { window?: unknown };
  const previousWindow = globalWithWindow.window;
  const previousIdentity = globalThis.__CURRICULUM_APP_IDENTITY__;
  try {
    lockProductionApplicationIdentity('curriculum_server');
    const assigned: string[] = [];
    globalWithWindow.window = {
      location: {
        hostname: 'curriculumserver.com.ng',
        href: 'https://curriculumserver.com.ng/',
        search: '',
        assign: (url: string) => assigned.push(url)
      },
      history: { pushState: () => {} },
      dispatchEvent: () => {},
      scrollTo: () => {}
    };

    setActiveApplication('instance_homepage', 'tenant-greenfield-01', { originApp: 'curriculum_server' });
    assert.deepEqual(assigned, [
      'https://curriculumflow.com.ng/?app=instance&instance=tenant-greenfield-01&from=curriculum_server'
    ]);

    // 5. Receiving Curriculum Flow standalone build on curriculumflow.com.ng resolves that URL to instance_homepage (Bug S1 regression)
    for (const flowHost of ['curriculumflow.com.ng', 'www.curriculumflow.com.ng', 'curriculum-flow-abc-ew.a.run.app']) {
      assert.equal(
        detectActiveApplication({
          buildIdentity: 'curriculum_flow',
          hostname: flowHost,
          search: '?app=instance&instance=tenant-greenfield-01&from=curriculum_server'
        }),
        'instance_homepage',
        `Expected ${flowHost} with explicit instance query to resolve to instance_homepage`
      );
    }

    assert.equal(
      getResolvedInstanceParam('?app=instance&instance=tenant-greenfield-01&from=curriculum_server', 'curriculumflow.com.ng'),
      'tenant-greenfield-01'
    );
    assert.equal(
      getResolvedInstanceParam(parsedHandoff.search, 'curriculumflow.com.ng'),
      specialId
    );
    assert.equal(
      getValidatedInstanceReturnOrigin('?app=instance&instance=tenant-greenfield-01&from=curriculum_server'),
      'curriculum_server'
    );
  } finally {
    globalWithWindow.window = previousWindow;
    globalThis.__CURRICULUM_APP_IDENTITY__ = previousIdentity;
  }
});

test('Test C: Curriculum Flow Access — SchoolLandingGovernanceTab and CurriculumFlowHeader expose school-instance preview while preserving RBAC and in-app transition', () => {
  const proprietorUser = MOCK_USERS.find((u) => u.role === 'proprietor') || {
    ...MOCK_USERS[0],
    role: 'proprietor' as const
  };
  const standalonePrincipalUser = {
    ...(MOCK_USERS.find((u) => u.role === 'principal') || MOCK_USERS[0]),
    role: 'principal' as const,
    assignedAdminRoles: ['principal']
  };

  // 1. SchoolLandingGovernanceTab renders Preview School Homepage with exact data-preview-instance-id for both Proprietor and Principal,
  //    while keeping Edit Footer / Open Landing Page Editor strictly RBAC-gated.
  const proprietorTabHtml = renderToStaticMarkup(
    <SchoolLandingGovernanceTab
      instanceId="tenant-greenfield-01"
      schoolName="Greenfield International Academy"
      currentUser={proprietorUser}
      onPreviewInstance={() => {}}
    />
  );
  assert.match(proprietorTabHtml, /data-preview-instance-id="tenant-greenfield-01"/);
  assert.match(proprietorTabHtml, /Preview School Homepage/);
  assert.match(proprietorTabHtml, /Edit Footer/);
  assert.match(proprietorTabHtml, /Open Landing Page Editor/);

  const principalTabHtml = renderToStaticMarkup(
    <SchoolLandingGovernanceTab
      instanceId="tenant-greenfield-01"
      schoolName="Greenfield International Academy"
      currentUser={standalonePrincipalUser}
      onPreviewInstance={() => {}}
    />
  );
  assert.match(principalTabHtml, /data-preview-instance-id="tenant-greenfield-01"/);
  assert.match(principalTabHtml, /Preview School Homepage/);
  assert.doesNotMatch(principalTabHtml, /<span>Edit Footer<\/span>/);
  assert.doesNotMatch(principalTabHtml, /<span>Open Landing Page Editor<\/span>/);
  assert.match(principalTabHtml, /restricted to the School Proprietor and ICT staff/);

  // 2. CurriculumFlowHeader exposes School Homepage preview trigger
  const headerHtml = renderToStaticMarkup(
    <CurriculumFlowHeader
      currentUser={proprietorUser}
      onChangeUserRole={() => {}}
      onSwitchToServerApp={() => {}}
      onPreviewSchoolInstance={() => {}}
      schoolName="Greenfield International Academy"
    />
  );
  assert.match(headerHtml, /School Homepage/);

  // 3. apps/curriculum-flow/src/App.tsx wires handlePreviewSchoolInstance with originApp: 'curriculum_flow'
  const flowAppSource = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-flow/src/App.tsx'), 'utf8');
  assert.match(
    flowAppSource,
    /setActiveApplication\('instance_homepage',\s*resolvedId,\s*\{\s*originApp:\s*'curriculum_flow'\s*\}\)/
  );
  assert.match(flowAppSource, /onPreviewInstance=\{handlePreviewSchoolInstance\}/);
  assert.match(flowAppSource, /onPreviewSchoolInstance=\{\(\)\s*=>\s*handlePreviewSchoolInstance\(\)\}/);

  // 4. setActiveApplication('instance_homepage', id, { originApp: 'curriculum_flow' }) on curriculumflow.com.ng transitions in-app
  const globalWithWindow = globalThis as unknown as { window?: unknown };
  const previousWindow = globalWithWindow.window;
  const previousIdentity = globalThis.__CURRICULUM_APP_IDENTITY__;
  try {
    lockProductionApplicationIdentity('curriculum_flow');
    const pushedUrls: string[] = [];
    const dispatched: Array<{ type: string; detail: unknown }> = [];
    const sessionStore = new Map<string, string>();
    const localStore = new Map<string, string>();

    globalWithWindow.window = {
      location: {
        hostname: 'curriculumflow.com.ng',
        href: 'https://curriculumflow.com.ng/',
        search: '',
        assign: () => {
          throw new Error('Expected in-app Flow -> Instance transition without full page redirect');
        }
      },
      sessionStorage: {
        getItem: (k: string) => sessionStore.get(k) ?? null,
        setItem: (k: string, v: string) => sessionStore.set(k, v),
        removeItem: (k: string) => sessionStore.delete(k)
      },
      localStorage: {
        getItem: (k: string) => localStore.get(k) ?? null,
        setItem: (k: string, v: string) => localStore.set(k, v),
        removeItem: (k: string) => localStore.delete(k)
      },
      history: {
        pushState: (_s: unknown, _t: string, url: string) => pushedUrls.push(url)
      },
      dispatchEvent: (ev: CustomEvent) => dispatched.push({ type: ev.type, detail: ev.detail }),
      scrollTo: () => {}
    };

    setActiveApplication('instance_homepage', 'tenant-greenfield-01', { originApp: 'curriculum_flow' });

    assert.equal(pushedUrls.length, 1);
    const nextUrl = new URL(pushedUrls[0]);
    assert.equal(nextUrl.origin, 'https://curriculumflow.com.ng');
    assert.equal(nextUrl.searchParams.get('app'), 'instance');
    assert.equal(nextUrl.searchParams.get('instance'), 'tenant-greenfield-01');
    assert.equal(nextUrl.searchParams.get('from'), 'curriculum_flow');
    assert.equal(sessionStore.get('cs_instance_return_origin'), 'curriculum_flow');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].type, 'cs_application_switch');
    assert.deepEqual(dispatched[0].detail, {
      app: 'instance_homepage',
      instanceId: 'tenant-greenfield-01',
      originApp: 'curriculum_flow'
    });
  } finally {
    globalWithWindow.window = previousWindow;
    globalThis.__CURRICULUM_APP_IDENTITY__ = previousIdentity;
  }
});

test('Test D: Return Navigation & Strict Origin Allowlist Validation — no open redirects, accurate Server/Flow return labels, backward-compatible direct links', () => {
  // 1. Strict allowlist rejects arbitrary URLs and unapproved strings
  assert.equal(parseValidatedOriginApp('curriculum_server'), 'curriculum_server');
  assert.equal(parseValidatedOriginApp('  CURRICULUM_FLOW '), 'curriculum_flow');
  for (const invalid of [
    '',
    null,
    undefined,
    'https://evil.example/',
    'http://curriculumserver.com.ng/',
    'javascript:alert(1)',
    '//attacker.example',
    '../server',
    'legacy_combined'
  ]) {
    assert.equal(parseValidatedOriginApp(invalid), null, `Expected origin "${String(invalid)}" to be rejected`);
  }

  // 2. Direct link without `?from=` defaults safely without errors
  assert.equal(getValidatedInstanceReturnOrigin('?app=instance&instance=tenant-apex-01'), null);
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_flow',
      hostname: 'curriculumflow.com.ng',
      search: '?app=instance&instance=tenant-apex-01'
    }),
    'instance_homepage'
  );

  // 3. InstanceHomepageContainer binds context-aware return navigation in both top bar and error state
  const containerSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src/components/InstanceHomepageContainer.tsx'),
    'utf8'
  );
  assert.match(containerSource, /Return to Curriculum Server/);
  assert.match(containerSource, /Return to Curriculum Flow/);
  assert.match(containerSource, /data-return-origin=\{resolvedOriginApp\}/);
  assert.match(containerSource, /CANONICAL_LANDING_URLS\.SERVER/);
  assert.match(containerSource, /CANONICAL_LANDING_URLS\.FLOW/);

  // 4. Returning to Curriculum Server from instance view navigates strictly to https://curriculumserver.com.ng/
  //    Returning to Curriculum Flow clears instance query params cleanly
  const globalWithWindow = globalThis as unknown as {
    window?: {
      location: { hostname: string; href: string; search: string; assign: (url: string) => void };
      sessionStorage: { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void; removeItem: (k: string) => void };
      history: { pushState: (_s: unknown, _t: string, url: string) => void };
      dispatchEvent: () => void;
      scrollTo: () => void;
    };
  };
  const previousWindow = globalWithWindow.window;
  const previousIdentity = globalThis.__CURRICULUM_APP_IDENTITY__;
  try {
    lockProductionApplicationIdentity('curriculum_flow');
    const assigned: string[] = [];
    const pushed: string[] = [];
    const sessionStore = new Map<string, string>([['cs_instance_return_origin', 'curriculum_server']]);

    const mockWindow = {
      location: {
        hostname: 'curriculumflow.com.ng',
        href: 'https://curriculumflow.com.ng/?app=instance&instance=tenant-apex-01&from=curriculum_server',
        search: '?app=instance&instance=tenant-apex-01&from=curriculum_server',
        assign: (url: string) => assigned.push(url)
      },
      sessionStorage: {
        getItem: (k: string) => sessionStore.get(k) ?? null,
        setItem: (k: string, v: string) => sessionStore.set(k, v),
        removeItem: (k: string) => sessionStore.delete(k)
      },
      history: { pushState: (_s: unknown, _t: string, url: string) => pushed.push(url) },
      dispatchEvent: () => {},
      scrollTo: () => {}
    };
    globalWithWindow.window = mockWindow;

    setActiveApplication('curriculum_server');
    assert.deepEqual(assigned, [CANONICAL_LANDING_URLS.SERVER]);
    assert.equal(sessionStore.has('cs_instance_return_origin'), false);

    // Returning to Curriculum Flow on canonical Flow host navigates to https://curriculumflow.com.ng/
    assigned.length = 0;
    setActiveApplication('curriculum_flow');
    assert.deepEqual(assigned, [CANONICAL_LANDING_URLS.FLOW]);

    // Returning to Curriculum Flow on preview/run.app host clears app/instance/domain/from cleanly
    mockWindow.location.hostname = 'curriculum-flow-abc-ew.a.run.app';
    mockWindow.location.href =
      'https://curriculum-flow-abc-ew.a.run.app/?app=instance&instance=tenant-apex-01&from=curriculum_flow';
    setActiveApplication('curriculum_flow');
    assert.equal(pushed.length, 1);
    const cleaned = new URL(pushed[0]);
    assert.equal(cleaned.searchParams.has('app'), false);
    assert.equal(cleaned.searchParams.has('instance'), false);
    assert.equal(cleaned.searchParams.has('domain'), false);
    assert.equal(cleaned.searchParams.has('from'), false);
  } finally {
    globalWithWindow.window = previousWindow;
    globalThis.__CURRICULUM_APP_IDENTITY__ = previousIdentity;
  }
});

test('Test E: Instance Isolation — distinct school instances resolve independently, invalid IDs fail closed without silent fallback, and switcher is Super-Admin gated', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-shared-instance-homepage-'));
  try {
    const isolatedSchoolManager = new ServerSchoolManager({ baseDir: tmpDir });
    const isolatedGovernance = new SchoolGovernanceManager({ baseDir: path.join(tmpDir, 'governance') });
    const isolatedOnboarding = new CustomerOnboardingManager({
      persistenceFile: path.join(tmpDir, 'demo', 'universal_instances.json'),
      schoolGovernance: isolatedGovernance
    });
    const isolatedHomepageManager = new HomepageEngineManager({
      baseDir: tmpDir,
      schoolManager: isolatedSchoolManager,
      customerOnboarding: isolatedOnboarding,
      schoolGovernance: isolatedGovernance
    });

    // 1. Two distinct real school instances resolve to distinct configurations & branding
    const configA = isolatedHomepageManager.getPublicHomepage('tenant-apex-01');
    const configB = isolatedHomepageManager.getPublicHomepage('tenant-greenfield-01');
    assert.ok(configA, 'Expected tenant-apex-01 published configuration to exist');
    assert.ok(configB, 'Expected tenant-greenfield-01 published configuration to exist');
    assert.notEqual(configA.instanceId, configB.instanceId);
    assert.notEqual(configA.branding.institutionName, configB.branding.institutionName);

    // Render each through the single authoritative InstanceBrandedHomepage
    const htmlA = renderToStaticMarkup(<InstanceBrandedHomepage config={configA} onEnterWorkspace={() => {}} />);
    const htmlB = renderToStaticMarkup(<InstanceBrandedHomepage config={configB} onEnterWorkspace={() => {}} />);
    assert.ok(htmlA.includes(configA.branding.institutionName), 'Expected Instance A HTML to display Instance A school name');
    assert.ok(!htmlA.includes(configB.branding.institutionName), 'Instance A HTML must not leak Instance B school name');
    assert.ok(htmlB.includes(configB.branding.institutionName), 'Expected Instance B HTML to display Instance B school name');
    assert.ok(!htmlB.includes(configA.branding.institutionName), 'Instance B HTML must not leak Instance A school name');

    // 2. Unknown / unauthorized instance ID fails closed (returns null — NEVER silently loads another school)
    const unknownConfig = isolatedHomepageManager.getPublicHomepage('tenant-nonexistent-999');
    assert.equal(unknownConfig, null, 'Invalid instance ID must fail closed returning null');

    // 3. InstanceHomepageContainer enforces isolation: clears stale config, uses request-sequence guard,
    //    removes hardcoded "Load Apex College Default" button, and gates multi-school dropdown strictly to Super Admin.
    const containerSource = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/InstanceHomepageContainer.tsx'),
      'utf8'
    );
    assert.doesNotMatch(containerSource, /Load Apex College Default/);
    assert.match(containerSource, /setConfig\(null\)/);
    assert.match(containerSource, /loadRequestSeqRef\.current/);
    assert.match(containerSource, /if \(!canOpenGenerator\) return;/);
    assert.match(containerSource, /\{canOpenGenerator \?/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Test F: Standalone Curriculum Flow runtime preserves school-instance handoff query params with no-store HTML headers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curriculum-shared-instance-'));
  const serverDir = path.join(tmpDir, 'server-app');
  const flowDir = path.join(tmpDir, 'flow-app');
  fs.mkdirSync(serverDir, { recursive: true });
  fs.mkdirSync(flowDir, { recursive: true });
  fs.writeFileSync(
    path.join(serverDir, 'index.html'),
    '<!doctype html><html data-app-identity="curriculum_server"><body>server</body></html>'
  );
  fs.writeFileSync(
    path.join(flowDir, 'index.html'),
    '<!doctype html><html data-app-identity="curriculum_flow"><body>flow</body></html>'
  );

  try {
    const flowApp = createCurriculumFlowApp({ staticDir: flowDir });
    const serverApp = createCurriculumServerApp({ staticDir: serverDir });

    const instanceReq = await requestLocal(
      flowApp,
      '/?app=instance&instance=tenant-greenfield-01&from=curriculum_server'
    );
    assert.equal(instanceReq.status, 200, 'Flow runtime must serve 200 without redirect stripping instance query params');
    assert.equal(instanceReq.headers.get('x-curriculum-app'), 'curriculum_flow');
    assert.match(instanceReq.headers.get('cache-control') || '', /no-store/);
    assert.match(instanceReq.body, /data-app-identity="curriculum_flow"/);

    const serverReq = await requestLocal(serverApp, '/');
    assert.equal(serverReq.status, 200);
    assert.equal(serverReq.headers.get('x-curriculum-app'), 'curriculum_server');
    assert.match(serverReq.body, /data-app-identity="curriculum_server"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
