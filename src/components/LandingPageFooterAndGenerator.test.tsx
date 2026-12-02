import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LandingFooter } from './LandingFooter';
import { EditFooterModal } from './EditFooterModal';
import { CurriculumServerPublicHome } from './CurriculumServerPublicHome';
import { CurriculumFlowPublicHome } from './CurriculumFlowPublicHome';
import { CurriculumServerLandingPage } from './CurriculumServerLandingPage';
import { SchoolPublicPortal } from './SchoolPublicPortal';
import { InstanceBrandedHomepage } from './InstanceBrandedHomepage';
import { LandingPageGeneratorPanel } from './LandingPageGeneratorPanel';
import { createDefaultLandingFooter, createDefaultPresetConfiguration } from '../data/homepageTemplatesData';
import { INITIAL_PROVISIONED_TENANTS, INITIAL_SAAS_METRICS } from '../mockCurriculumServerData';

test('LandingFooter hides Edit Footer by default and renders it only when explicitly authorized', () => {
  const defaultHtml = renderToStaticMarkup(
    <LandingFooter
      variant="curriculum_server"
      footer={{
        copyrightText: '© 2027 Sovereign Cloud Ltd.',
        institutionalAddress: '77 Admiralty Way, Lekki Phase 1, Lagos',
        email: 'cloud@curriculumserver.ng',
        phoneNumber: '+234 802 100 2000'
      }}
      onEditFooter={() => {}}
    />
  );

  assert.match(defaultHtml, /© 2027 Sovereign Cloud Ltd\./);
  assert.match(defaultHtml, /77 Admiralty Way, Lekki Phase 1, Lagos/);
  assert.match(defaultHtml, /cloud@curriculumserver\.ng/);
  assert.match(defaultHtml, /\+234 802 100 2000/);
  assert.doesNotMatch(defaultHtml, /Edit Footer/);

  const authorizedFlowHtml = renderToStaticMarkup(
    <LandingFooter
      variant="curriculum_flow"
      footer={{
        copyrightText: '© 2027 Curriculum Flow OS.',
        institutionalAddress: '9 Maitama Boulevard, Abuja',
        email: 'hello@curriculumflow.ng',
        phoneNumber: '+234 809 300 4000'
      }}
      onEditFooter={() => {}}
      canEditFooter={true}
    />
  );

  assert.match(authorizedFlowHtml, /© 2027 Curriculum Flow OS\./);
  assert.match(authorizedFlowHtml, /9 Maitama Boulevard, Abuja/);
  assert.match(authorizedFlowHtml, /hello@curriculumflow\.ng/);
  assert.match(authorizedFlowHtml, /\+234 809 300 4000/);
  assert.match(authorizedFlowHtml, /Edit Footer/);
});

test('Public landing pages render live edited footer fields and NEVER expose Edit Footer button', () => {
  const serverFooter = {
    ...createDefaultLandingFooter('curriculum_server'),
    copyrightText: '© 2027 Custom Server Footer Copyright',
    institutionalAddress: 'Plot 55 Independence Layout, Enugu',
    email: 'custom-server@curriculumserver.ng',
    phoneNumber: '+234 700 888 1212'
  };
  const serverHomeHtml = renderToStaticMarkup(
    <CurriculumServerPublicHome
      onGetStarted={() => {}}
      onExploreFlow={() => {}}
      onOpenControlPlaneLogin={() => {}}
      initialFooter={serverFooter}
    />
  );
  assert.match(serverHomeHtml, /© 2027 Custom Server Footer Copyright/);
  assert.match(serverHomeHtml, /Plot 55 Independence Layout, Enugu/);
  assert.match(serverHomeHtml, /custom-server@curriculumserver\.ng/);
  assert.match(serverHomeHtml, /\+234 700 888 1212/);
  assert.doesNotMatch(serverHomeHtml, /Edit Footer/);

  const serverLegacyHtml = renderToStaticMarkup(
    <CurriculumServerLandingPage
      tenants={INITIAL_PROVISIONED_TENANTS}
      metrics={INITIAL_SAAS_METRICS}
      onLaunchTenant={() => {}}
      onOpenConnectModal={() => {}}
      onNavigateToMasterConsole={() => {}}
      initialFooter={serverFooter}
    />
  );
  assert.match(serverLegacyHtml, /© 2027 Custom Server Footer Copyright/);
  assert.match(serverLegacyHtml, /Plot 55 Independence Layout, Enugu/);
  assert.doesNotMatch(serverLegacyHtml, /Edit Footer/);

  const flowFooter = {
    ...createDefaultLandingFooter('curriculum_flow'),
    copyrightText: '© 2027 Custom Flow Footer Copyright',
    institutionalAddress: '14 Ahmadu Bello Way, Kaduna',
    email: 'custom-flow@curriculumflow.ng',
    phoneNumber: '+234 818 222 3344'
  };
  const flowHomeHtml = renderToStaticMarkup(
    <CurriculumFlowPublicHome
      onEnterSchoolWorkspace={() => {}}
      onSelectRoleLogin={() => {}}
      onSwitchToServer={() => {}}
      initialFooter={flowFooter}
    />
  );
  assert.match(flowHomeHtml, /© 2027 Custom Flow Footer Copyright/);
  assert.match(flowHomeHtml, /14 Ahmadu Bello Way, Kaduna/);
  assert.match(flowHomeHtml, /custom-flow@curriculumflow\.ng/);
  assert.match(flowHomeHtml, /\+234 818 222 3344/);
  assert.doesNotMatch(flowHomeHtml, /Edit Footer/);
});

test('SchoolPublicPortal and InstanceBrandedHomepage gate Edit Footer strictly to Proprietor, ICT, and Proprietor-doubling-as-Principal', () => {
  const tenant = INITIAL_PROVISIONED_TENANTS[0];
  const portalFooter = {
    copyrightText: '© 2027 Greenfield Portal Live Copyright',
    institutionalAddress: 'Plot 99 Victoria Island Annex, Lagos',
    email: 'portal-live@greenfield.edu.ng',
    phoneNumber: '+234 806 555 6677'
  };

  // Public visitor, standalone Principal, and Super Admin do NOT see Edit Footer on SchoolPublicPortal
  for (const role of [undefined, 'principal', 'teacher', 'student', 'super_admin'] as const) {
    const html = renderToStaticMarkup(
      <SchoolPublicPortal
        tenant={tenant}
        onOpenAuthModal={() => {}}
        onNavigateToTab={() => {}}
        initialFooter={portalFooter}
        actorRole={role}
      />
    );
    assert.match(html, /© 2027 Greenfield Portal Live Copyright/);
    assert.doesNotMatch(html, /Edit Footer/, `Expected Edit Footer hidden for role=${String(role)}`);
  }

  // Proprietor, ICT staff, and Principal doubling as Proprietor DO see Edit Footer on SchoolPublicPortal
  const portalProprietorHtml = renderToStaticMarkup(
    <SchoolPublicPortal
      tenant={tenant}
      onOpenAuthModal={() => {}}
      onNavigateToTab={() => {}}
      initialFooter={portalFooter}
      actorRole="proprietor"
    />
  );
  assert.match(portalProprietorHtml, /Edit Footer/);

  const portalIctHtml = renderToStaticMarkup(
    <SchoolPublicPortal
      tenant={tenant}
      onOpenAuthModal={() => {}}
      onNavigateToTab={() => {}}
      initialFooter={portalFooter}
      actorRole="ict_system_admin"
    />
  );
  assert.match(portalIctHtml, /Edit Footer/);

  const portalDualPrincipalHtml = renderToStaticMarkup(
    <SchoolPublicPortal
      tenant={tenant}
      onOpenAuthModal={() => {}}
      onNavigateToTab={() => {}}
      initialFooter={portalFooter}
      actorRole="principal"
      isProprietorDoublingAsPrincipal={true}
    />
  );
  assert.match(portalDualPrincipalHtml, /Edit Footer/);

  // InstanceBrandedHomepage formatting + RBAC gating
  const config = createDefaultPresetConfiguration(
    tenant.id,
    tenant.id,
    tenant.schoolSlug,
    tenant.schoolName,
    'secondary_school',
    'premium_academic',
    tenant.subdomain
  );
  config.contact = {
    ...config.contact,
    addressText: '18 Bourdillon Road, Ikoyi, Lagos',
    city: '',
    state: '',
    primaryEmail: 'admin-live@greenfield.sch.ng',
    primaryPhone: '+234 803 999 1122',
    copyrightText: '© 2027 Greenfield Academy Branded Homepage.'
  };

  const standalonePrincipalHtml = renderToStaticMarkup(
    <InstanceBrandedHomepage
      config={config}
      onEnterWorkspace={() => {}}
      actorRole="principal"
    />
  );
  assert.match(standalonePrincipalHtml, /© 2027 Greenfield Academy Branded Homepage\./);
  assert.match(standalonePrincipalHtml, /18 Bourdillon Road, Ikoyi, Lagos/);
  assert.doesNotMatch(standalonePrincipalHtml, /18 Bourdillon Road, Ikoyi, Lagos,\s*,/);
  assert.doesNotMatch(standalonePrincipalHtml, /Edit Footer/);

  const proprietorHtml = renderToStaticMarkup(
    <InstanceBrandedHomepage
      config={config}
      onEnterWorkspace={() => {}}
      actorRole="proprietor"
    />
  );
  assert.match(proprietorHtml, /admin-live@greenfield\.sch\.ng/);
  assert.match(proprietorHtml, /\+234 803 999 1122/);
  assert.match(proprietorHtml, /Edit Footer/);

  const ictHtml = renderToStaticMarkup(
    <InstanceBrandedHomepage
      config={config}
      onEnterWorkspace={() => {}}
      actorRole="ict_technician"
    />
  );
  assert.match(ictHtml, /Edit Footer/);

  const dualPrincipalHtml = renderToStaticMarkup(
    <InstanceBrandedHomepage
      config={config}
      onEnterWorkspace={() => {}}
      actorRole="principal"
      assignedAdminRoles={['principal', 'proprietor']}
    />
  );
  assert.match(dualPrincipalHtml, /Edit Footer/);
});

test('LandingPageGeneratorPanel restricts platform footers to Super Admin and school-instance edits to Proprietor & ICT', () => {
  const tenants = INITIAL_PROVISIONED_TENANTS;

  // Super Admin sees platform footer Edit Footer controls, NOT school-instance Edit Footer buttons
  const superAdminHtml = renderToStaticMarkup(
    <LandingPageGeneratorPanel
      tenants={tenants}
      actorRole="super_admin"
      onPreviewInstance={() => {}}
      onEnterWorkspace={() => {}}
    />
  );
  const normalizedSuper = superAdminHtml.replace(/&#x27;/g, "'");
  assert.match(normalizedSuper, /Platform Landing Page Footers/);
  assert.match(normalizedSuper, /Curriculum Server Landing Page/);
  assert.match(normalizedSuper, /Curriculum Flow Landing Page/);
  assert.match(normalizedSuper, /Edit Footer/);
  assert.match(normalizedSuper, /School Proprietor &amp; ICT Only/);
  for (const tenant of tenants) {
    assert.ok(normalizedSuper.includes(tenant.schoolName), `Expected generator to list ${tenant.schoolName}`);
  }

  // Standalone Principal sees neither platform footers nor school-instance Edit Footer
  const principalHtml = renderToStaticMarkup(
    <LandingPageGeneratorPanel
      tenants={tenants}
      actorRole="principal"
      onPreviewInstance={() => {}}
      onEnterWorkspace={() => {}}
    />
  );
  assert.doesNotMatch(principalHtml, /Platform Landing Page Footers/);
  assert.doesNotMatch(principalHtml, /Edit Footer/);

  // Proprietor sees school-instance Landing Page Editor & Edit Footer, NOT platform footers
  const proprietorHtml = renderToStaticMarkup(
    <LandingPageGeneratorPanel
      tenants={tenants}
      actorRole="proprietor"
      onPreviewInstance={() => {}}
      onEnterWorkspace={() => {}}
    />
  );
  assert.doesNotMatch(proprietorHtml, /Platform Landing Page Footers/);
  assert.match(proprietorHtml, /Landing Page Editor/);
  assert.match(proprietorHtml, /Edit Footer/);
});

test('EditFooterModal exposes standard save mode and ICT Proprietor-approval submission mode', () => {
  const standardModalHtml = renderToStaticMarkup(
    <EditFooterModal
      isOpen={true}
      initialValues={{
        copyrightText: '© 2027 Demo Copyright',
        institutionalAddress: '100 Academic Way',
        email: 'demo@school.ng',
        phoneNumber: '+234 800 111 2222'
      }}
      onSave={() => {}}
      onCancel={() => {}}
    />
  );

  assert.match(standardModalHtml, /Copyright Text/);
  assert.match(standardModalHtml, /Institutional Address/);
  assert.match(standardModalHtml, /Email/);
  assert.match(standardModalHtml, /Phone Number/);
  assert.match(standardModalHtml, /Live Footer Preview/);
  assert.match(standardModalHtml, /Save Footer/);

  const ictModalHtml = renderToStaticMarkup(
    <EditFooterModal
      isOpen={true}
      initialValues={{
        copyrightText: '© 2027 Demo Copyright',
        institutionalAddress: '100 Academic Way',
        email: 'demo@school.ng',
        phoneNumber: '+234 800 111 2222'
      }}
      requiresApproval={true}
      onSave={() => {}}
      onCancel={() => {}}
    />
  );

  assert.match(ictModalHtml, /Proprietor Approval Required/);
  assert.match(ictModalHtml, /Submit for Proprietor Approval/);
});

test('Curriculum Server and Curriculum Flow landing pages have zero broken anchor links, zero disabled buttons, and interactive footer navigation', () => {
  const assertAnchorsAndButtons = (html: string, pageName: string, requireAnchors = true) => {
    const anchorMatches = Array.from(html.matchAll(/href="#([a-zA-Z0-9_-]+)"/g));
    if (requireAnchors) {
      assert.ok(anchorMatches.length > 0, `Expected ${pageName} to render internal section anchor links`);
    }

    const missingAnchors: string[] = [];
    for (const match of anchorMatches) {
      const targetId = match[1];
      const idPattern = new RegExp(`id="${targetId}"`);
      if (!idPattern.test(html)) {
        missingAnchors.push(`#${targetId}`);
      }
    }
    assert.deepEqual(
      missingAnchors,
      [],
      `Expected all anchor links on ${pageName} to resolve to real section IDs, missing: ${missingAnchors.join(', ')}`
    );

    // Ensure no buttons are rendered with an HTML disabled attribute on initial landing page load
    assert.doesNotMatch(
      html,
      /<button\b[^>]*\sdisabled(?:=""|\s|>)/i,
      `Expected all buttons on ${pageName} to be enabled`
    );
  };

  const assertButtonLabel = (html: string, escapedLabelRegex: string, pageName: string) => {
    const pattern = new RegExp(`<button[^>]*>(?:(?!<\\/button>)[\\s\\S])*?${escapedLabelRegex}(?:(?!<\\/button>)[\\s\\S])*?<\\/button>`);
    assert.match(html, pattern, `Expected interactive <button> containing "${escapedLabelRegex}" on ${pageName}`);
  };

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
  assertAnchorsAndButtons(serverHtml, 'CurriculumServerPublicHome');
  assertButtonLabel(serverHtml, 'Open Registry', 'CurriculumServerPublicHome');
  assertButtonLabel(serverHtml, 'Storage &amp; Database Portal', 'CurriculumServerPublicHome');
  assertButtonLabel(serverHtml, 'IAM &amp; Audit Governance', 'CurriculumServerPublicHome');
  assertButtonLabel(serverHtml, 'Curriculum Flow ERP', 'CurriculumServerPublicHome');
  assertButtonLabel(serverHtml, 'Research &amp; Policy Analytics', 'CurriculumServerPublicHome');
  assertButtonLabel(serverHtml, 'CBT Sovereign Engine', 'CurriculumServerPublicHome');
  assert.match(serverHtml, /<a[^>]*href="#architecture"[^>]*>SHA-256 Tamper Ledger<\/a>/);
  assert.match(serverHtml, /<a[^>]*href="#architecture"[^>]*>Statutory NERDC Alignment<\/a>/);
  assert.match(serverHtml, /<a[^>]*href="#faq"[^>]*>NDPR \/ FERPA Compliance<\/a>/);
  assert.match(serverHtml, /<a[^>]*href="#architecture"[^>]*>/);
  assert.match(serverHtml, /<section[^>]*id="architecture"/);

  const flowHtml = renderToStaticMarkup(
    <CurriculumFlowPublicHome
      onEnterSchoolWorkspace={() => {}}
      onSelectRoleLogin={() => {}}
      onSwitchToServer={() => {}}
      onOpenUniversalOnboarding={() => {}}
      onOpenWorkspaceTab={() => {}}
    />
  );
  assertAnchorsAndButtons(flowHtml, 'CurriculumFlowPublicHome');
  assert.match(flowHtml, /<a[^>]*href="#teaching"[^>]*>/);
  assert.match(flowHtml, /id="teaching"/);
  assert.match(flowHtml, /<a[^>]*href="#finance"[^>]*>/);
  assert.match(flowHtml, /id="finance"/);
  assertButtonLabel(flowHtml, 'Explore NERDC Curriculum', 'CurriculumFlowPublicHome');
  assertButtonLabel(flowHtml, 'Open Bursary Workspace', 'CurriculumFlowPublicHome');
  assertButtonLabel(flowHtml, 'Open Messaging Gateway', 'CurriculumFlowPublicHome');
  assertButtonLabel(flowHtml, 'Curriculum Server SaaS', 'CurriculumFlowPublicHome');
  assertButtonLabel(flowHtml, 'Paystack\\/OPay Bursary', 'CurriculumFlowPublicHome');
  assertButtonLabel(flowHtml, 'Parent Portal Sync', 'CurriculumFlowPublicHome');
  assertButtonLabel(flowHtml, 'Sovereign Instance Deployment', 'CurriculumFlowPublicHome');
  assert.match(flowHtml, /<a[^>]*href="#security"[^>]*>Privacy &amp; NDPR Compliance<\/a>/);

  const legacyServerHtml = renderToStaticMarkup(
    <CurriculumServerLandingPage
      tenants={INITIAL_PROVISIONED_TENANTS}
      metrics={INITIAL_SAAS_METRICS}
      onLaunchTenant={() => {}}
      onOpenConnectModal={() => {}}
      onNavigateToMasterConsole={() => {}}
    />
  );
  assertAnchorsAndButtons(legacyServerHtml, 'CurriculumServerLandingPage', false);
  assert.match(legacyServerHtml, /href="mailto:/);
  assert.match(legacyServerHtml, /href="tel:/);
});

