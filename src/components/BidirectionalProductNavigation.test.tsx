import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CurriculumServerPublicHome } from './CurriculumServerPublicHome';
import { CurriculumFlowPublicHome } from './CurriculumFlowPublicHome';
import { LandingFooter } from './LandingFooter';
import { createDefaultLandingFooter } from '../data/homepageTemplatesData';
import { CANONICAL_LANDING_URLS } from '../services/domainRouter';
import { createCurriculumServerApp } from '../../apps/curriculum-server/server';
import { createCurriculumFlowApp } from '../../apps/curriculum-flow/server';

const REPO_ROOT = process.cwd();

async function requestLocal(app: http.RequestListener, reqPath: string): Promise<{ status: number; contentType: string; cacheControl: string; body: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral local test port');
  }
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}${reqPath}`);
    const body = await res.text();
    return {
      status: res.status,
      contentType: res.headers.get('content-type') || '',
      cacheControl: res.headers.get('cache-control') || '',
      body
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Test A: Every Curriculum Server -> Curriculum Flow public landing control resolves to https://curriculumflow.com.ng/', () => {
  const serverHtml = renderToStaticMarkup(
    <CurriculumServerPublicHome
      onGetStarted={() => {}}
      onExploreFlow={() => {}}
      onOpenControlPlaneLogin={() => {}}
      onOpenCustomerPortalLogin={() => {}}
      onNavigateToConsole={() => {}}
      onNavigateToControlPlaneTab={() => {}}
    />
  );

  // All Server -> Flow landing page controls must carry the canonical Flow landing URL
  const expectedControls = [
    'Curriculum Flow',
    'Explore Curriculum Flow',
    'Curriculum Flow ERP'
  ];

  for (const label of expectedControls) {
    const pattern = new RegExp(
      `<button[^>]*data-canonical-destination="https:\\/\\/curriculumflow\\.com\\.ng\\/"[^>]*>(?:(?!<\\/button>)[\\s\\S])*?${label}(?:(?!<\\/button>)[\\s\\S])*?<\\/button>`
    );
    assert.match(
      serverHtml,
      pattern,
      `Expected CurriculumServerPublicHome control "${label}" to target ${CANONICAL_LANDING_URLS.FLOW}`
    );
  }

  // Count all Server -> Flow controls on the page:
  // Header Curriculum Flow (1) + Product card arrow button (1) + Product card Explore CTA (1) + Footer (1) = 4
  const flowDestinationMatches = serverHtml.match(/data-canonical-destination="https:\/\/curriculumflow\.com\.ng\/"/g) || [];
  assert.equal(
    flowDestinationMatches.length,
    4,
    `Expected all 4 Server -> Flow navigation controls to target ${CANONICAL_LANDING_URLS.FLOW}, found ${flowDestinationMatches.length}`
  );

  // Even when LandingFooter is rendered without onExploreFlow callback, fallback must be canonical HTTPS link (not #ecosystem)
  const fallbackFooterHtml = renderToStaticMarkup(
    <LandingFooter
      variant="curriculum_server"
      footer={createDefaultLandingFooter('curriculum_server')}
    />
  );
  assert.match(
    fallbackFooterHtml,
    /<a[^>]*href="https:\/\/curriculumflow\.com\.ng\/"[^>]*>Curriculum Flow ERP<\/a>/
  );

  // Public homepage Explore Flow handler in apps/curriculum-server/src/App.tsx must NOT hijack to /#/flow_admin
  const serverAppSource = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-server/src/App.tsx'), 'utf8');
  assert.match(
    serverAppSource,
    /const handleExploreFlowPublicHome = \(\) => \{\s*setActiveApplication\('curriculum_flow'\);\s*\};/
  );
  assert.match(
    serverAppSource,
    /<CurriculumServerPublicHome[\s\S]*?onExploreFlow=\{handleExploreFlowPublicHome\}/
  );
  // Authenticated Control Plane header preserves Central IAM cross-surface handoff
  assert.match(
    serverAppSource,
    /<CurriculumServerHeader[\s\S]*?onSwitchToFlowApp=\{handleSwitchToFlow\}/
  );
});

test('Test B: Every Curriculum Flow -> Curriculum Server public landing control resolves to https://curriculumserver.com.ng/', () => {
  const flowHtml = renderToStaticMarkup(
    <CurriculumFlowPublicHome
      onEnterSchoolWorkspace={() => {}}
      onOpenSchoolSignIn={() => {}}
      onSwitchToServer={() => {}}
      onOpenUniversalOnboarding={() => {}}
    />
  );

  const expectedControls = [
    'Curriculum Server',
    'Onboard School',
    'Onboard Your School',
    'Powered by Curriculum Server'
  ];

  for (const label of expectedControls) {
    const pattern = new RegExp(
      `<button[^>]*data-canonical-destination="https:\\/\\/curriculumserver\\.com\\.ng\\/"[^>]*>(?:(?!<\\/button>)[\\s\\S])*?${label}(?:(?!<\\/button>)[\\s\\S])*?<\\/button>`
    );
    assert.match(
      flowHtml,
      pattern,
      `Expected CurriculumFlowPublicHome control "${label}" to target ${CANONICAL_LANDING_URLS.SERVER}`
    );
  }

  // Count all Flow -> Server controls on the page:
  // Header Curriculum Server (1) + Header Onboard School (1) + Hero Onboard Your School (1) +
  // Closing CTA Onboard Your School (1) + Footer Curriculum Server (1) + Footer Onboard Your School (1) +
  // Footer Powered By (1) = 7
  const serverDestinationMatches = flowHtml.match(/data-canonical-destination="https:\/\/curriculumserver\.com\.ng\/"/g) || [];
  assert.equal(
    serverDestinationMatches.length,
    7,
    `Expected all 7 Flow -> Server navigation & onboarding controls to target ${CANONICAL_LANDING_URLS.SERVER}, found ${serverDestinationMatches.length}`
  );

  // Even when LandingFooter is rendered without callbacks, all Server & Onboarding fallbacks must be canonical HTTPS links
  const fallbackFooterHtml = renderToStaticMarkup(
    <LandingFooter
      variant="curriculum_flow"
      footer={createDefaultLandingFooter('curriculum_flow')}
    />
  );
  assert.match(
    fallbackFooterHtml,
    /<a[^>]*href="https:\/\/curriculumserver\.com\.ng\/"[^>]*>Curriculum Server<\/a>/
  );
  assert.match(
    fallbackFooterHtml,
    /<a[^>]*href="https:\/\/curriculumserver\.com\.ng\/"[^>]*>Onboard Your School<\/a>/
  );
  assert.match(
    fallbackFooterHtml,
    /<a[^>]*href="https:\/\/curriculumserver\.com\.ng\/"[^>]*>Powered by Curriculum Server<\/a>/
  );

  // Public homepage onSwitchToServer and onOpenUniversalOnboarding handlers in apps/curriculum-flow/src/App.tsx
  // must both route cleanly via setActiveApplication('curriculum_server')
  const flowAppSource = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-flow/src/App.tsx'), 'utf8');
  assert.match(
    flowAppSource,
    /const handleSwitchToServer = \(\) => \{\s*setActiveApplication\('curriculum_server'\);\s*\};/
  );
  assert.match(
    flowAppSource,
    /<CurriculumFlowPublicHome[\s\S]*?onOpenUniversalOnboarding=\{handleSwitchToServer\}[\s\S]*?onSwitchToServer=\{handleSwitchToServer\}/
  );
});

test('Test C: Standalone runtimes serve conservative legacy /sw.js retirement script with application/javascript MIME type instead of HTML SPA fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curriculum-sw-retire-'));
  const serverDir = path.join(tmpDir, 'server-app');
  const flowDir = path.join(tmpDir, 'flow-app');
  fs.mkdirSync(serverDir, { recursive: true });
  fs.mkdirSync(flowDir, { recursive: true });
  fs.writeFileSync(path.join(serverDir, 'index.html'), '<!doctype html><html><body>server</body></html>');
  fs.writeFileSync(path.join(flowDir, 'index.html'), '<!doctype html><html><body>flow</body></html>');

  try {
    const serverApp = createCurriculumServerApp({ staticDir: serverDir });
    const flowApp = createCurriculumFlowApp({ staticDir: flowDir });

    for (const [label, app] of [
      ['curriculum-server', serverApp],
      ['curriculum-flow', flowApp]
    ] as const) {
      const swRes = await requestLocal(app, '/sw.js');
      assert.equal(swRes.status, 200, `${label} /sw.js must return 200`);
      assert.match(swRes.contentType, /application\/javascript/, `${label} /sw.js must not return text/html SPA fallback`);
      assert.match(swRes.cacheControl, /no-store/, `${label} /sw.js must not be cached`);
      assert.match(swRes.body, /curriculumflow-cache-v1/);
      assert.match(swRes.body, /curriculum-platform-cache-v2/);
      assert.match(swRes.body, /self\.registration\.unregister\(\)/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
