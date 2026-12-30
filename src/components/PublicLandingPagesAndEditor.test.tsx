import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CurriculumServerPublicHome } from './CurriculumServerPublicHome';
import { CurriculumFlowPublicHome } from './CurriculumFlowPublicHome';
import {
  CENTRAL_WEBSITE_CANONICAL_REGISTRY,
  createDefaultCentralWebsiteConfig,
  DEFAULT_CENTRAL_HERO_IMAGES
} from '../data/centralWebsiteDefaults';

const REPO_ROOT = process.cwd();

test('1. Canonical domain arrangement binds curriculumserver.com.ng and curriculumflow.com.ng to their respective public landing components', () => {
  assert.equal(CENTRAL_WEBSITE_CANONICAL_REGISTRY.curriculum_server.canonicalDomain, 'curriculumserver.com.ng');
  assert.equal(
    CENTRAL_WEBSITE_CANONICAL_REGISTRY.curriculum_server.canonicalComponent,
    'CurriculumServerPublicHome'
  );
  assert.equal(CENTRAL_WEBSITE_CANONICAL_REGISTRY.curriculum_flow.canonicalDomain, 'curriculumflow.com.ng');
  assert.equal(
    CENTRAL_WEBSITE_CANONICAL_REGISTRY.curriculum_flow.canonicalComponent,
    'CurriculumFlowPublicHome'
  );

  // Confirm hero artwork files exist in public/assets/landing for Vite & runtime serving
  assert.ok(
    fs.existsSync(path.join(REPO_ROOT, 'public', DEFAULT_CENTRAL_HERO_IMAGES.curriculum_server.slice(1))),
    'Expected curriculum-server-hero.jpg to exist in public/assets/landing'
  );
  assert.ok(
    fs.existsSync(path.join(REPO_ROOT, 'public', DEFAULT_CENTRAL_HERO_IMAGES.curriculum_flow.slice(1))),
    'Expected curriculum-flow-hero.jpg to exist in public/assets/landing'
  );
});

test('2. Both CurriculumServerPublicHome and CurriculumFlowPublicHome incorporate Teachers Suite across nav, cards, spotlight section, FAQ, and footer', () => {
  const serverHtml = renderToStaticMarkup(
    <CurriculumServerPublicHome
      onGetStarted={() => {}}
      onExploreFlow={() => {}}
      onOpenControlPlaneLogin={() => {}}
    />
  );

  assert.match(serverHtml, /href="#teachers-suite"/);
  assert.match(serverHtml, /<section[^>]*id="teachers-suite"/);
  assert.match(serverHtml, /Teachers Suite/);
  assert.match(serverHtml, /SCME/);
  assert.match(serverHtml, /src="\/assets\/landing\/curriculum-server-hero\.jpg"/);

  const flowHtml = renderToStaticMarkup(
    <CurriculumFlowPublicHome
      onEnterSchoolWorkspace={() => {}}
      onOpenSchoolSignIn={() => {}}
      onSwitchToServer={() => {}}
    />
  );

  assert.match(flowHtml, /href="#teachers-suite"/);
  assert.match(flowHtml, /<section[^>]*id="teachers-suite"/);
  assert.match(flowHtml, /Teachers Suite/);
  assert.match(flowHtml, /Everything Included/);
  assert.match(flowHtml, /src="\/assets\/landing\/curriculum-flow-hero\.jpg"/);
});

test('3. Both landing pages reflect live websiteConfigOverride edits from CentralWebsiteVisualEditor', () => {
  const customServer = createDefaultCentralWebsiteConfig('curriculum_server');
  customServer.hero.headline = 'Custom Server District Control Headline.';
  customServer.hero.heroImageUrl = '/assets/landing/custom-server-banner.jpg';
  customServer.sections[0].items[1].title = 'Teachers Suite Pro Edition';

  const serverOverrideHtml = renderToStaticMarkup(
    <CurriculumServerPublicHome
      onGetStarted={() => {}}
      onExploreFlow={() => {}}
      onOpenControlPlaneLogin={() => {}}
      websiteConfigOverride={customServer}
    />
  );
  assert.match(serverOverrideHtml, /Custom Server District Control Headline\./);
  assert.match(serverOverrideHtml, /\/assets\/landing\/custom-server-banner\.jpg/);
  assert.match(serverOverrideHtml, /Teachers Suite Pro Edition/);

  const customFlow = createDefaultCentralWebsiteConfig('curriculum_flow');
  customFlow.hero.headline = 'Custom School Campus Workspace Headline.';
  customFlow.hero.heroImageUrl = '/assets/landing/custom-flow-banner.jpg';
  customFlow.sections[0].items[0].title = 'Teachers Suite Studio';

  const flowOverrideHtml = renderToStaticMarkup(
    <CurriculumFlowPublicHome
      onEnterSchoolWorkspace={() => {}}
      onOpenSchoolSignIn={() => {}}
      onSwitchToServer={() => {}}
      websiteConfigOverride={customFlow}
    />
  );
  assert.match(flowOverrideHtml, /Custom School Campus Workspace Headline\./);
  assert.match(flowOverrideHtml, /\/assets\/landing\/custom-flow-banner\.jpg/);
  assert.match(flowOverrideHtml, /Teachers Suite Studio/);
});

test('4. CentralWebsiteVisualEditor exposes hero artwork, trust metrics, nav links, section card items, and FAQ editing controls', () => {
  const editorSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src/components/CentralWebsiteVisualEditor.tsx'),
    'utf8'
  );
  assert.match(editorSrc, /Header Navigation Links/);
  assert.match(editorSrc, /Hero Visual Image URL/);
  assert.match(editorSrc, /Hero Trust &amp; Metric Highlights/);
  assert.match(editorSrc, /Cards &amp; Items/);
  assert.match(editorSrc, /Add FAQ/);
  assert.match(editorSrc, /Apply to Hero/);
  assert.match(editorSrc, /curriculumflow\.com\.ng/);
});
