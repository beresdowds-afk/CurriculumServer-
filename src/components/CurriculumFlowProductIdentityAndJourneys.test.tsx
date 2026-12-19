import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CurriculumFlowPublicHome } from './CurriculumFlowPublicHome';
import { LandingFooter } from './LandingFooter';
import { SchoolAdminAccessPage } from './SchoolAdminAccessPage';
import { InstanceBrandedHomepage } from './InstanceBrandedHomepage';
import { createDefaultLandingFooter, createDefaultPresetConfiguration } from '../data/homepageTemplatesData';
import { INITIAL_PROVISIONED_TENANTS } from '../mockCurriculumServerData';
import {
  CANONICAL_LANDING_URLS,
  detectActiveApplication,
  getResolvedInstanceParam
} from '../services/domainRouter';

const REPO_ROOT = process.cwd();

test('Curriculum Flow public landing page enforces institutional ERP product identity and all required sections', () => {
  const html = renderToStaticMarkup(
    <CurriculumFlowPublicHome
      onEnterSchoolWorkspace={() => {}}
      onOpenSchoolSignIn={() => {}}
      onOpenUniversalOnboarding={() => {}}
      onSwitchToServer={() => {}}
    />
  );

  // Core institutional ERP product positioning
  assert.match(html, /Curriculum Flow/);
  assert.match(html, /Institutional School ERP/i);
  assert.match(html, /Powered by Curriculum Server/i);

  // All 15 cohesive landing sections and public anchors must exist
  const requiredSectionIds = [
    'overview',
    'demo',
    'academics',
    'administration',
    'finance',
    'campus-operations',
    'teaching',
    'engagement',
    'intelligence',
    'architecture',
    'deployment',
    'security',
    'faq',
    'portal-login'
  ];
  for (const id of requiredSectionIds) {
    assert.match(html, new RegExp(`id="${id}"`), `Expected section #${id} on CurriculumFlowPublicHome`);
  }

  // Must NOT expose Platform Admin SSO, unauthenticated workspace launch shortcuts, or hardcoded prices
  assert.doesNotMatch(html, /Flow Admin SSO/);
  assert.doesNotMatch(html, /Open Campus Workspace/);
  assert.doesNotMatch(html, /Open Bursary Workspace/);
  assert.doesNotMatch(html, /Open Messaging Gateway/);
  assert.doesNotMatch(html, /tenant-apex-01/);
  assert.doesNotMatch(html, /₦\s?\d/);
  assert.doesNotMatch(html, /NGN\s?\d/);
});

test('Curriculum Flow public landing page separates Visitor Journeys A, B, and C and isolates product demonstration', () => {
  const html = renderToStaticMarkup(
    <CurriculumFlowPublicHome
      onEnterSchoolWorkspace={() => {}}
      onOpenSchoolSignIn={() => {}}
      onOpenUniversalOnboarding={() => {}}
      onSwitchToServer={() => {}}
    />
  );

  // Journey A: Prospective school governed onboarding CTAs
  assert.match(html, /Onboard Your School/);
  assert.match(html, /Request Institutional Deployment/);
  assert.match(html, /Deploy Curriculum Flow/);
  assert.match(html, /Enquire About Institutional Adoption/);

  // Journey B: Existing school representative authentication entry (with tenant ID, email, and password required)
  assert.match(html, /Institutional Sign In/);
  assert.match(html, /Staff and Student Access/);
  assert.match(html, /type="email"[^>]*required|required[^>]*type="email"/);
  assert.match(html, /type="password"[^>]*required|required[^>]*type="password"/);

  // Journey C: Clearly labeled isolated demonstration with zero live tenant data
  assert.match(html, /Public Interactive Product Walkthrough/i);
  assert.match(html, /Isolated Demonstration/i);
  assert.match(html, /isolated from production school workspaces and live tenant data/i);

  // Honest capability disclosures matching productionCapabilityRegistry.ts
  assert.match(html, /Hardware &amp; Device Gated|Biometric.*gated|RFID.*gated/i);
  assert.match(html, /deferred|Planned \/ Deferred/i);
  assert.match(html, /provider credentials|provider activation/i);
});

test('Three application experiences stay strictly separated and domainRouter never falls back to tenant-apex-01', () => {
  // 1. Curriculum Server corporate platform
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_server',
      hostname: 'curriculumserver.com.ng'
    }),
    'curriculum_server'
  );

  // 2. Curriculum Flow corporate product website
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_flow',
      hostname: 'curriculumflow.com.ng'
    }),
    'curriculum_flow'
  );

  // 3. Individual provisioned school environments (subdomains and custom domains)
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_flow',
      hostname: 'stmarys.curriculumflow.com.ng'
    }),
    'instance_homepage'
  );
  assert.equal(
    detectActiveApplication({
      buildIdentity: 'curriculum_flow',
      hostname: 'portal.kingsacademy.edu.ng'
    }),
    'instance_homepage'
  );

  // Never silently resolves to hardcoded demo tenant when no instance parameter or tenant host is present
  assert.equal(getResolvedInstanceParam('', 'curriculumflow.com.ng'), '');
  assert.equal(getResolvedInstanceParam('', 'localhost'), '');
  assert.equal(
    getResolvedInstanceParam('', 'stmarys.curriculumflow.com.ng'),
    'stmarys.curriculumflow.com.ng'
  );
  assert.equal(
    getResolvedInstanceParam('?instance=inst-custom-42', 'curriculumflow.com.ng'),
    'inst-custom-42'
  );
});

test('LandingFooter enforces Section 11 structure on Curriculum Flow and never falls back to Control Plane Login for Customer Portal', () => {
  const flowFooterHtml = renderToStaticMarkup(
    <LandingFooter
      variant="curriculum_flow"
      footer={createDefaultLandingFooter('curriculum_flow')}
      onSwitchToServer={() => {}}
      onOpenUniversalOnboarding={() => {}}
      onOpenSchoolSignIn={() => {}}
    />
  );

  // Section 11 required columns and links
  assert.match(flowFooterHtml, /Product Navigation/);
  assert.match(flowFooterHtml, /Institutional Access/);
  assert.match(flowFooterHtml, /Corporate Navigation/);
  assert.match(flowFooterHtml, /Academic Management/);
  assert.match(flowFooterHtml, /Teaching and Learning/);
  assert.match(flowFooterHtml, /Examinations and CBT/);
  assert.match(flowFooterHtml, /Finance and Bursary/);
  assert.match(flowFooterHtml, /Campus Operations/);
  assert.match(flowFooterHtml, /Security and Attendance/);
  assert.match(flowFooterHtml, /Communications/);
  assert.match(flowFooterHtml, /Onboard Your School/);
  assert.match(flowFooterHtml, /Institutional Sign In/);
  assert.match(flowFooterHtml, /Product Demonstration/);
  assert.match(flowFooterHtml, /Platform Information/);
  assert.match(flowFooterHtml, /Powered by Curriculum Server/);
  assert.match(
    flowFooterHtml,
    new RegExp(`data-canonical-destination="${CANONICAL_LANDING_URLS.SERVER.replace(/\./g, '\\.')}"`)
  );

  // Curriculum Server footer must NOT fall back to onOpenControlPlaneLogin when onOpenCustomerPortalLogin is omitted
  const footerSource = fs.readFileSync(path.join(REPO_ROOT, 'src/components/LandingFooter.tsx'), 'utf8');
  assert.doesNotMatch(
    footerSource,
    /onOpenCustomerPortalLogin\s*\|\|\s*onOpenControlPlaneLogin/,
    'Customer Self-Service Portal must never fall back to Platform Admin Control Plane Login'
  );
});

test('CurriculumFlowApp enforces workspace auth boundary, preserves public landing anchors, and eliminates MOCK_USERS', () => {
  const appSource = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-flow/src/App.tsx'), 'utf8');

  // Zero MOCK_USERS or unauthenticated workspace shortcuts from public landing page
  assert.doesNotMatch(appSource, /MOCK_USERS/);
  const publicHomeTagMatch = appSource.match(/<CurriculumFlowPublicHome[\s\S]*?\/>/);
  assert.ok(publicHomeTagMatch, 'Expected <CurriculumFlowPublicHome ... /> JSX invocation in App.tsx');
  const publicHomeTag = publicHomeTagMatch[0];
  assert.doesNotMatch(publicHomeTag, /onOpenWorkspaceTab=/);
  assert.doesNotMatch(publicHomeTag, /onOpenFlowAdminConsole=/);

  // Public landing page wires onOpenSchoolSignIn & onAuthenticatedSchool cleanly
  assert.match(publicHomeTag, /onOpenSchoolSignIn=\{handleOpenSchoolSignIn\}/);
  assert.match(publicHomeTag, /onAuthenticatedSchool=\{handleCompleteSchoolSignIn\}/);

  // handleOpenWorkspaceTab enforces authentication at boundary
  assert.match(
    appSource,
    /const handleOpenWorkspaceTab = \(tab: string\) => \{[\s\S]*?if \(!authenticatedSchool \|\| !currentUser\) \{[\s\S]*?setViewMode\('school_auth'\);[\s\S]*?return;/
  );

  // All new public landing anchors are recognized by handleHash so clicking them stays on public_homepage
  for (const anchor of [
    'overview',
    'academics',
    'administration',
    'finance',
    'campus-operations',
    'teaching',
    'engagement',
    'intelligence',
    'architecture',
    'deployment',
    'security',
    'faq',
    'demo'
  ]) {
    assert.match(
      appSource,
      new RegExp(`'${anchor}'`),
      `Expected publicLandingAnchors in apps/curriculum-flow/src/App.tsx to include '${anchor}'`
    );
  }
});

test('SchoolAdminAccessPage and InstanceBrandedHomepage enforce clean instance-scoped auth and workspace handoff', () => {
  const accessPageSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src/components/SchoolAdminAccessPage.tsx'),
    'utf8'
  );
  // Uses resolvedApplicationInstanceId consistently across OIDC, MFA, and invitation acceptance
  assert.match(accessPageSource, /OIDC_INSTANCE_STORAGE_KEY/);
  assert.match(accessPageSource, /applicationInstanceId: resolvedApplicationInstanceId \|\| undefined/);
  assert.match(accessPageSource, /onBackToPublicHome\?: \(\) => void/);

  const accessHtml = renderToStaticMarkup(
    <SchoolAdminAccessPage
      initialTenantId="ten-verified-01"
      onBackToPublicHome={() => {}}
      onOpenWorkspace={() => {}}
    />
  );
  assert.match(accessHtml, /Return to Curriculum Flow/);
  assert.match(accessHtml, /School member &amp; administrator sign in/);

  // InstanceBrandedHomepage gates portal_access buttons behind handleProtectedWorkspaceAction and forwards verified sessions
  const instanceSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src/components/InstanceBrandedHomepage.tsx'),
    'utf8'
  );
  assert.doesNotMatch(
    instanceSource,
    /<button[^>]*onClick=\{onEnterWorkspace\}[^>]*>[\s\S]*?Open Service/
  );
  assert.match(instanceSource, /onAuthenticatedSchool\?: \(school: SchoolInstitutionalIdentity\) => void/);

  const tenant = INITIAL_PROVISIONED_TENANTS[0];
  const config = createDefaultPresetConfiguration(
    tenant.id,
    tenant.id,
    tenant.schoolSlug,
    tenant.schoolName,
    'secondary_school',
    'premium_academic',
    tenant.subdomain
  );
  const instanceHtml = renderToStaticMarkup(
    <InstanceBrandedHomepage config={config} onEnterWorkspace={() => {}} />
  );
  assert.match(instanceHtml, /type="password"[^>]*required|required[^>]*type="password"/);
});
