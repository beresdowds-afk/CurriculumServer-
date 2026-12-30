import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CurriculumFlowPublicHome } from './CurriculumFlowPublicHome';
import { CurriculumServerPublicHome } from './CurriculumServerPublicHome';
import { Navbar } from './Navbar';
import { CurriculumServerDashboard } from './CurriculumServerDashboard';
import { ControlPlaneAuthGuard } from './ControlPlaneAuthGuard';
import { LandingFooter } from './LandingFooter';
import { CurriculumServerHeader } from '../../apps/curriculum-server/src/components/CurriculumServerHeader';
import { CurriculumFlowHeader } from '../../apps/curriculum-flow/src/components/CurriculumFlowHeader';
import {
  CANONICAL_LANDING_URLS,
  detectActiveApplication,
  setActiveApplication
} from '../services/domainRouter';
import { INITIAL_PROVISIONED_TENANTS, INITIAL_SAAS_METRICS } from '../mockCurriculumServerData';
import type { UserProfile } from '../types';

const REPO_ROOT = process.cwd();

const SUPER_ADMIN_USER: UserProfile = {
  id: 'usr-super-admin',
  name: 'Platform Admin',
  title: 'Super Administrator',
  role: 'super_admin',
  avatar: 'PA',
  email: 'admin@curriculumserver.com.ng'
};

const PRINCIPAL_USER: UserProfile = {
  id: 'usr-principal',
  name: 'School Principal',
  title: 'Principal',
  role: 'principal',
  avatar: 'SP',
  email: 'principal@greenfield.edu.ng'
};

function withMockWindow(hostname: string, fn: (assignedUrls: string[]) => void): void {
  const assignedUrls: string[] = [];
  const originalWindow = (globalThis as unknown as { window?: unknown }).window;
  const originalIdentity = globalThis.__CURRICULUM_APP_IDENTITY__;

  const mockWindow = {
    location: {
      hostname,
      href: `https://${hostname}/`,
      search: '',
      hash: '',
      assign: (url: string) => {
        assignedUrls.push(url);
      }
    },
    history: {
      pushState: () => {},
      replaceState: () => {}
    },
    dispatchEvent: () => true,
    scrollTo: () => {},
    sessionStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {}
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {}
    }
  };

  (globalThis as unknown as { window: unknown }).window = mockWindow;
  globalThis.__CURRICULUM_APP_IDENTITY__ = undefined;
  try {
    fn(assignedUrls);
  } finally {
    (globalThis as unknown as { window?: unknown }).window = originalWindow;
    globalThis.__CURRICULUM_APP_IDENTITY__ = originalIdentity;
  }
}

test('1. Canonical domain routing never conflates curriculumflow.com.ng and curriculumserver.com.ng', () => {
  assert.equal(
    detectActiveApplication({ hostname: 'curriculumflow.com.ng', search: '', buildIdentity: null }),
    'curriculum_flow'
  );
  assert.equal(
    detectActiveApplication({ hostname: 'www.curriculumflow.com.ng', search: '', buildIdentity: null }),
    'curriculum_flow'
  );
  assert.equal(
    detectActiveApplication({ hostname: 'curriculumserver.com.ng', search: '', buildIdentity: null }),
    'curriculum_server'
  );
  assert.equal(
    detectActiveApplication({ hostname: 'www.curriculumserver.com.ng', search: '', buildIdentity: null }),
    'curriculum_server'
  );

  // Runtime cross-app navigation resolves to exact canonical HTTPS root URLs
  withMockWindow('curriculumserver.com.ng', (assignedUrls) => {
    setActiveApplication('curriculum_flow');
    assert.deepEqual(assignedUrls, [CANONICAL_LANDING_URLS.FLOW]);
  });

  withMockWindow('curriculumflow.com.ng', (assignedUrls) => {
    setActiveApplication('curriculum_server');
    assert.deepEqual(assignedUrls, [CANONICAL_LANDING_URLS.SERVER]);
  });
});

test('2. Both apps default unauthenticated root "/" to their canonical public landing pages while preserving protected auth guards', () => {
  const flowAppSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-flow/src/App.tsx'), 'utf8');
  const serverAppSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-server/src/App.tsx'), 'utf8');

  // Curriculum Flow defaults unauthenticated root to public_homepage -> CurriculumFlowPublicHome
  assert.match(
    flowAppSrc,
    /useState<[\s\S]*?'public_homepage'[\s\S]*?'school_auth'[\s\S]*?'school_workspace'[\s\S]*?'flow_admin'[\s\S]*?'teachers_suite_auth'[\s\S]*?'teachers_suite_workspace'[\s\S]*?>\(\(\) =>\s*initialAuthenticatedSchool \? 'school_workspace' : 'public_homepage'\s*\)/
  );
  assert.match(flowAppSrc, /if \(viewMode === 'public_homepage'\)[\s\S]*?<CurriculumFlowPublicHome\b/);
  assert.doesNotMatch(flowAppSrc, /CurriculumServerPublicHome/);

  // Curriculum Flow preserves auth guards on protected workspace, admin, and independent Teachers Suite routes
  assert.match(flowAppSrc, /if \(!authenticatedSchool \|\| !currentUser\) \{[\s\S]*?<SchoolAdminAccessPage/);
  assert.match(flowAppSrc, /if \(!isAuthorizedFlowAdmin\) \{[\s\S]*?<CurriculumFlowAdminLoginGate/);
  assert.match(flowAppSrc, /if \(!teachersSuiteBootstrap\) \{[\s\S]*?<IndependentTeachersSuiteAuthPage/);

  // Curriculum Server defaults unauthenticated root to public_homepage -> CurriculumServerPublicHome
  assert.match(
    serverAppSrc,
    /useState<'public_homepage' \| 'customer_self_service' \| 'control_plane'>\('public_homepage'\)/
  );
  assert.match(serverAppSrc, /if \(viewMode === 'public_homepage'\)[\s\S]*?<CurriculumServerPublicHome\b/);
  assert.doesNotMatch(serverAppSrc, /CurriculumFlowPublicHome/);

  // Curriculum Server preserves PlatformAdminLoginGate auth guard for protected control plane routes
  assert.match(serverAppSrc, /if \(!adminSession\?\.authenticated\) \{[\s\S]*?<PlatformAdminLoginGate/);

  // Render both canonical homepages without authentication and assert distinct product identities
  const flowHtml = renderToStaticMarkup(
    <CurriculumFlowPublicHome
      onEnterSchoolWorkspace={() => {}}
      onOpenSchoolSignIn={() => {}}
      onSwitchToServer={() => {}}
    />
  );
  const serverHtml = renderToStaticMarkup(
    <CurriculumServerPublicHome
      onGetStarted={() => {}}
      onExploreFlow={() => {}}
      onOpenControlPlaneLogin={() => {}}
    />
  );

  assert.match(flowHtml, /One simple workspace for your entire school\./);
  assert.doesNotMatch(flowHtml, /Run your entire school—or an entire district—on one secure platform\./);

  assert.match(serverHtml, /Run your entire school—or an entire district—on one secure platform\./);
  assert.doesNotMatch(serverHtml, /One simple workspace for your entire school\./);
});

test('3. SaaS Hub button resolves to canonical Curriculum Flow public landing page and Showcase Landing resolves to canonical Curriculum Server public landing page while preserving sibling controls', () => {
  const navbarHtml = renderToStaticMarkup(
    <Navbar
      currentUser={SUPER_ADMIN_USER}
      allUsers={[SUPER_ADMIN_USER]}
      onSelectUser={() => {}}
      activeTab="tenant_control_center"
      onSelectTab={() => {}}
      onOpenAdvisorModal={() => {}}
      pendingApprovalsCount={0}
      pendingRemedialsCount={0}
      onToggleDrawer={() => {}}
      platformMode="saas_master_console"
    />
  );

  // Showcase Landing -> https://curriculumserver.com.ng/
  assert.match(
    navbarHtml,
    /<button[^>]*data-canonical-destination="https:\/\/curriculumserver\.com\.ng\/"[^>]*>(?:(?!<\/button>)[\s\S])*?Showcase Landing(?:(?!<\/button>)[\s\S])*?<\/button>/
  );

  // SaaS Hub -> https://curriculumflow.com.ng/ (NOT Curriculum Server)
  assert.match(
    navbarHtml,
    /<button[^>]*data-canonical-destination="https:\/\/curriculumflow\.com\.ng\/"[^>]*>(?:(?!<\/button>)[\s\S])*?SaaS Hub(?:(?!<\/button>)[\s\S])*?<\/button>/
  );

  // Preserve all sibling controls with their legitimate labels
  assert.match(navbarHtml, /Domain Portal/);
  assert.match(navbarHtml, /Proprietor Portal/);
  assert.match(navbarHtml, /School Instance View/);
  assert.match(navbarHtml, /Control Plane Cockpit/);

  // Source audit: Navbar SaaS Hub must invoke Curriculum Flow canonical navigation and never route to curriculum_server tab
  const navbarSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/components/Navbar.tsx'), 'utf8');
  assert.doesNotMatch(navbarSrc, /Curriculum Server \(SaaS Hub\)/);
  assert.match(
    navbarSrc,
    /data-canonical-destination=\{CANONICAL_LANDING_URLS\.FLOW\}[\s\S]*?setActiveApplication\('curriculum_flow'\)[\s\S]*?<span>SaaS Hub<\/span>/
  );
  assert.match(
    navbarSrc,
    /data-canonical-destination=\{CANONICAL_LANDING_URLS\.SERVER\}[\s\S]*?setActiveApplication\('curriculum_server'\)[\s\S]*?<span>Showcase Landing<\/span>/
  );
});

test('4. Showcase Landing and public homepage return controls across CurriculumServerDashboard, ControlPlaneAuthGuard, and app headers resolve to canonical destinations', () => {
  const dashboardHtml = renderToStaticMarkup(
    <CurriculumServerDashboard
      tenants={INITIAL_PROVISIONED_TENANTS}
      metrics={INITIAL_SAAS_METRICS}
      onNavigateToLanding={() => {}}
      onNavigateToDomainPortal={() => {}}
    />
  );

  assert.match(
    dashboardHtml,
    /<button[^>]*data-canonical-destination="https:\/\/curriculumserver\.com\.ng\/"[^>]*>(?:(?!<\/button>)[\s\S])*?Showcase Landing(?:(?!<\/button>)[\s\S])*?<\/button>/
  );
  assert.match(dashboardHtml, /Domain Portal \(\.sch\.ng\)/);

  // CurriculumServerApp must wire both CurriculumServerDashboard mounts to handleViewPublicHomepage & domain_management
  const serverAppSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-server/src/App.tsx'), 'utf8');
  const wiredLandingMatches = serverAppSrc.match(/onNavigateToLanding=\{handleViewPublicHomepage\}/g) || [];
  assert.equal(wiredLandingMatches.length, 2, 'Both CurriculumServerDashboard instances must wire Showcase Landing to handleViewPublicHomepage');
  const wiredDomainMatches = serverAppSrc.match(/onNavigateToDomainPortal=\{\(\) => handleSelectTab\('domain_management'\)\}/g) || [];
  assert.equal(wiredDomainMatches.length, 2, 'Both CurriculumServerDashboard instances must wire sibling Domain Portal button');

  // ControlPlaneAuthGuard Showcase Landing -> https://curriculumserver.com.ng/
  const authGuardHtml = renderToStaticMarkup(
    <ControlPlaneAuthGuard
      currentUser={PRINCIPAL_USER}
      onSwitchToSuperAdmin={() => {}}
      onNavigateSchoolOS={() => {}}
    />
  );
  assert.match(
    authGuardHtml,
    /<button[^>]*data-canonical-destination="https:\/\/curriculumserver\.com\.ng\/"[^>]*>(?:(?!<\/button>)[\s\S])*?Showcase Landing(?:(?!<\/button>)[\s\S])*?<\/button>/
  );

  // Headers carry explicit canonical destinations
  const serverHeaderHtml = renderToStaticMarkup(
    <CurriculumServerHeader
      activeTab="platform_overview"
      tenantCount={3}
      onOpenProvisionModal={() => {}}
      onSwitchToFlowApp={() => {}}
      onViewPublicHomepage={() => {}}
    />
  );
  assert.match(
    serverHeaderHtml,
    /<button[^>]*data-canonical-destination="https:\/\/curriculumserver\.com\.ng\/"[^>]*>(?:(?!<\/button>)[\s\S])*?Corporate Homepage(?:(?!<\/button>)[\s\S])*?<\/button>/
  );

  const flowHeaderHtml = renderToStaticMarkup(
    <CurriculumFlowHeader
      currentUser={PRINCIPAL_USER}
      schoolName="Greenfield Academy"
      onSwitchToServerApp={() => {}}
      onViewPublicHomepage={() => {}}
    />
  );
  assert.match(
    flowHeaderHtml,
    /<button[^>]*data-canonical-destination="https:\/\/curriculumflow\.com\.ng\/"[^>]*>(?:(?!<\/button>)[\s\S])*?Public Education Home(?:(?!<\/button>)[\s\S])*?<\/button>/
  );
  assert.match(
    flowHeaderHtml,
    /<button[^>]*data-canonical-destination="https:\/\/curriculumserver\.com\.ng\/"[^>]*>(?:(?!<\/button>)[\s\S])*?Control Plane(?:(?!<\/button>)[\s\S])*?<\/button>/
  );
});

test('5. Curriculum Flow Onboard Your School CTAs always navigate to https://curriculumserver.com.ng/ and never trap visitors inside Curriculum Flow', () => {
  const flowHtml = renderToStaticMarkup(
    <CurriculumFlowPublicHome
      onEnterSchoolWorkspace={() => {}}
      onOpenSchoolSignIn={() => {}}
      onSwitchToServer={() => {}}
    />
  );

  // Hero + Closing CTA + Footer "Onboard Your School" buttons all target https://curriculumserver.com.ng/
  const onboardMatches =
    flowHtml.match(
      /<button[^>]*data-canonical-destination="https:\/\/curriculumserver\.com\.ng\/"[^>]*>(?:(?!<\/button>)[\s\S])*?Onboard Your School(?:(?!<\/button>)[\s\S])*?<\/button>/g
    ) || [];
  assert.equal(
    onboardMatches.length,
    3,
    `Expected Hero, Closing CTA, and Footer "Onboard Your School" buttons to target https://curriculumserver.com.ng/, found ${onboardMatches.length}`
  );

  // Top header "Onboard School" button also targets https://curriculumserver.com.ng/
  assert.match(
    flowHtml,
    /<button[^>]*data-canonical-destination="https:\/\/curriculumserver\.com\.ng\/"[^>]*>(?:(?!<\/button>)[\s\S])*?Onboard School(?:(?!<\/button>)[\s\S])*?<\/button>/
  );

  // Standalone LandingFooter without callbacks degrades to canonical HTTPS anchor
  const standaloneFooterHtml = renderToStaticMarkup(<LandingFooter variant="curriculum_flow" />);
  assert.match(
    standaloneFooterHtml,
    /<a[^>]*href="https:\/\/curriculumserver\.com\.ng\/"[^>]*>Onboard Your School<\/a>/
  );

  // Source audit: CurriculumFlowPublicHome handleStartOnboarding always routes to Curriculum Server
  const flowHomeSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src/components/CurriculumFlowPublicHome.tsx'),
    'utf8'
  );
  assert.match(
    flowHomeSrc,
    /const handleStartOnboarding = \(\) => \{\s*if \(onSwitchToServer\) \{\s*onSwitchToServer\(\);\s*return;\s*\}\s*setActiveApplication\('curriculum_server'\);\s*\};/
  );

  // CurriculumFlowApp must not hijack Onboard Your School into a local SchoolRegistrationWizard modal
  const flowAppSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-flow/src/App.tsx'), 'utf8');
  assert.doesNotMatch(flowAppSrc, /isOnboardingModalOpen/);
  assert.doesNotMatch(flowAppSrc, /SchoolRegistrationWizard/);
  assert.match(
    flowAppSrc,
    /<CurriculumFlowPublicHome[\s\S]*?onOpenUniversalOnboarding=\{handleSwitchToServer\}[\s\S]*?onSwitchToServer=\{handleSwitchToServer\}/
  );
});
