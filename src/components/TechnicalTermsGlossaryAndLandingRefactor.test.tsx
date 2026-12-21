import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CurriculumServerPublicHome } from './CurriculumServerPublicHome';
import { CurriculumFlowPublicHome } from './CurriculumFlowPublicHome';
import {
  GLOSSARY_CATEGORIES,
  TECHNICAL_GLOSSARY_ENTRIES,
  TechnicalTermsGlossaryPage
} from './TechnicalTermsGlossaryPage';
import { CurriculumServerSidebar } from '../../apps/curriculum-server/src/components/CurriculumServerSidebar';
import { CurriculumServerHeader } from '../../apps/curriculum-server/src/components/CurriculumServerHeader';

const BANNED_PUBLIC_JARGON: RegExp[] = [
  /\bF0\b/i,
  /\bF15\b/i,
  /F0\s*[–-]\s*F15/i,
  /\bSIRAT\b/,
  /\bIIAPE\b/,
  /\bCFIPRE\b/,
  /\bCMAG\b/,
  /\bCS-IIME\b/,
  /\bCS-TAME\b/,
  /PostgreSQL\s+RLS/i,
  /SHA-256\s+HMAC/i,
  /Docker\s+Image/i,
  /x-tenant-id/i,
  /x-user-role/i,
  /fail-closed/i,
  /readiness-gated/i,
  /Published Commercial Pricing Unavailable/i,
  /Retry Loading Pricing/i,
  /Glossary\s*\/\s*Technical Reference/i,
  /Technical Terms Glossary/i
];

test('Both public landing pages contain zero technical jargon, zero pricing error banners, and zero glossary links', () => {
  const serverHtml = renderToStaticMarkup(
    <CurriculumServerPublicHome
      onGetStarted={() => {}}
      onExploreFlow={() => {}}
      onOpenControlPlaneLogin={() => {}}
      onNavigateToConsole={() => {}}
    />
  );

  const flowHtml = renderToStaticMarkup(
    <CurriculumFlowPublicHome
      onEnterSchoolWorkspace={() => {}}
      onOpenSchoolSignIn={() => {}}
      onOpenUniversalOnboarding={() => {}}
      onSwitchToServer={() => {}}
    />
  );

  for (const pattern of BANNED_PUBLIC_JARGON) {
    assert.doesNotMatch(
      serverHtml,
      pattern,
      `CurriculumServerPublicHome must not contain public jargon matching ${pattern}`
    );
    assert.doesNotMatch(
      flowHtml,
      pattern,
      `CurriculumFlowPublicHome must not contain public jargon matching ${pattern}`
    );
  }

  // Server exact hero, header, clean custom-quote state, and estimator checks
  assert.match(serverHtml, /NERDC 2026 ALIGNED/);
  assert.match(serverHtml, /Admin Login/);
  assert.match(serverHtml, /Run your entire school—or an entire district—on one secure platform\./);
  assert.match(serverHtml, /Explore Platform Modules/);
  assert.match(serverHtml, /Free institutional trial/);
  assert.match(serverHtml, /Flexible Ownership/);
  assert.match(serverHtml, /Right-sized for your school/);
  assert.match(serverHtml, /Request a Custom Quote/);
  assert.match(serverHtml, /Standard Institutional/);

  // Flow exact hero, header, workspace copy & live login card checks
  assert.match(flowHtml, /NERDC 2026 READY/);
  assert.match(flowHtml, /One simple workspace for your entire school\./);
  assert.match(flowHtml, /Onboard Your School/);
  assert.match(flowHtml, /Try Interactive Demo/);
  assert.match(flowHtml, /School Portal Sign In/);
  assert.match(flowHtml, /Open School Access Portal/);
  assert.match(flowHtml, /Every daily school task, connected/);
  assert.match(flowHtml, /See how it works day to day/);
  assert.match(flowHtml, /Everyone sees only what they should/);
  assert.match(flowHtml, /Curriculum Flow\. An EastForte platform\. All rights reserved\./);

  // HTML entry points match the exact provided template titles, smooth scroll, and theme colors
  const serverIndexHtml = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/curriculum-server/index.html'),
    'utf8'
  );
  assert.match(serverIndexHtml, /scroll-smooth/);
  assert.match(
    serverIndexHtml,
    /<title>Curriculum Server — Run Your Entire School on One Secure Platform<\/title>/
  );
  assert.match(serverIndexHtml, /bg-\[#07070c\]/);

  const flowIndexHtml = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/curriculum-flow/index.html'),
    'utf8'
  );
  assert.match(flowIndexHtml, /scroll-smooth/);
  assert.match(
    flowIndexHtml,
    /<title>Curriculum Flow — One Simple Workspace for Your Entire School<\/title>/
  );
  assert.match(flowIndexHtml, /bg-\[#020617\]/);
});

test('TechnicalTermsGlossaryPage renders all 16 seeded terms, search bar, category filters, and 3-column table', () => {
  assert.equal(TECHNICAL_GLOSSARY_ENTRIES.length, 16);

  const html = renderToStaticMarkup(<TechnicalTermsGlossaryPage />);

  assert.match(html, /Technical Terms Glossary/);
  assert.match(html, /type="search"/);
  assert.match(html, /Technical Term \/ Acronym/);
  assert.match(html, /Plain-English Meaning/);
  assert.match(html, /Where It Applies/);

  for (const category of GLOSSARY_CATEGORIES) {
    assert.ok(
      html.includes(category.replace(/&/g, '&amp;')),
      `Expected category filter "${category}" in TechnicalTermsGlossaryPage`
    );
  }

  const requiredTerms = [
    'F0 – F15',
    'SIRAT',
    'IIAPE',
    'CFIPRE',
    'CMAG',
    'CS-IIME / CS-TAME',
    'RLS (Forced PostgreSQL Row-Level Security)',
    'SHA-256 HMAC / Hash-Chained Audit Ledger',
    'Zero Trust / Ignored Client Headers (x-user-role, x-tenant-id)',
    'Fail-Closed PSP Settlement',
    'Readiness-Gated / Provider-Configured',
    'Persistent PWA Sync',
    'Maker-Checker Approvals',
    'Lease-to-Own (LTO)',
    'NERDC 2026 Standards',
    'NDPR / FERPA'
  ];

  for (const term of requiredTerms) {
    assert.ok(
      html.includes(term.replace(/&/g, '&amp;')),
      `Expected seeded glossary term "${term}" to render`
    );
  }
});

test('Super Admin sidebar, header, dashboard, and authenticated control plane wire Glossary / Technical Reference', () => {
  const sidebarHtml = renderToStaticMarkup(
    <CurriculumServerSidebar
      activeTab="technical_glossary"
      onSelectTab={() => {}}
      tenantCount={5}
    />
  );
  assert.match(sidebarHtml, /Glossary \/ Technical Reference/);

  const headerHtml = renderToStaticMarkup(
    <CurriculumServerHeader
      activeTab="technical_glossary"
      tenantCount={5}
      onOpenProvisionModal={() => {}}
      onSwitchToFlowApp={() => {}}
    />
  );
  assert.match(headerHtml, /Reference \/ Technical Terms Glossary/);

  const serverAppSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/curriculum-server/src/App.tsx'),
    'utf8'
  );
  assert.match(serverAppSrc, /TechnicalTermsGlossaryPage/);
  assert.match(serverAppSrc, /activeTab === 'technical_glossary'/);
  assert.match(serverAppSrc, /hash === 'admin\/glossary'/);
  assert.match(serverAppSrc, /onOpenGlossary=\{\(\) => handleSelectTab\('technical_glossary'\)\}/);

  const dashboardSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/CurriculumServerDashboard.tsx'),
    'utf8'
  );
  assert.match(dashboardSrc, /Glossary \/ Technical Reference/);
});
