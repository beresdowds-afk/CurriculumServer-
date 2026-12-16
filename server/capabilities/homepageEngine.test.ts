import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import express from 'express';
import type { TenantSchoolApp } from '../../src/types';
import { createApiCapabilityGateMiddleware } from './productionCapabilityMiddleware';
import { evaluateProductionCapabilityGate } from './productionCapabilityRegistry';
import { createHomepageRouter } from '../homepageRoutes';
import { HomepageEngineManager } from '../homepageEngineManager';
import { ServerSchoolManager } from '../serverSchoolManager';
import { CustomerOnboardingManager } from '../customerOnboardingManager';
import { SchoolGovernanceManager } from '../schoolGovernanceManager';
import { ServerTenantTokenService } from '../tenantTokenService';
import { INITIAL_PROVISIONED_TENANTS } from '../../src/mockCurriculumServerData';

let isolatedTmpDir = '';
let previousSecret: string | undefined;
let previousAdmins: string | undefined;
let server: ReturnType<express.Express['listen']>;
let baseUrl = '';

const TEST_SECRET = 'homepage-engine-test-secret-at-least-32-chars';
const PLATFORM_ADMIN_EMAIL = 'platform-admin@curriculumserver.test';

const greenfieldTenant: TenantSchoolApp = INITIAL_PROVISIONED_TENANTS[0];
const otherTenant: TenantSchoolApp = INITIAL_PROVISIONED_TENANTS[1] || ({
  ...INITIAL_PROVISIONED_TENANTS[0],
  id: 'tenant_other_school',
  schoolSlug: 'other-school',
  schoolName: 'Other Academy'
} as TenantSchoolApp);

before(async () => {
  isolatedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-homepage-engine-test-'));
  previousSecret = process.env.CONTROL_PLANE_SECRET;
  previousAdmins = process.env.PLATFORM_ADMIN_CREDENTIALS_JSON;
  process.env.CONTROL_PLANE_SECRET = TEST_SECRET;
  process.env.PLATFORM_ADMIN_CREDENTIALS_JSON = JSON.stringify({
    [PLATFORM_ADMIN_EMAIL]: 'super-admin-password-at-least-32-characters'
  });

  const isolatedSchoolManager = new ServerSchoolManager({ baseDir: isolatedTmpDir });
  const isolatedGovernance = new SchoolGovernanceManager({ baseDir: path.join(isolatedTmpDir, 'governance') });
  const isolatedOnboarding = new CustomerOnboardingManager({
    persistenceFile: path.join(isolatedTmpDir, 'demo', 'universal_instances.json'),
    schoolGovernance: isolatedGovernance
  });
  const isolatedHomepageManager = new HomepageEngineManager({
    baseDir: isolatedTmpDir,
    schoolManager: isolatedSchoolManager,
    customerOnboarding: isolatedOnboarding,
    schoolGovernance: isolatedGovernance
  });

  const app = express();
  app.use(express.json());
  app.use('/api', createApiCapabilityGateMiddleware());
  app.use('/api/v1', createHomepageRouter({ manager: isolatedHomepageManager }));

  await new Promise<void>(resolve => {
    server = app.listen(0, () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  if (isolatedTmpDir) {
    fs.rmSync(isolatedTmpDir, { recursive: true, force: true });
    isolatedTmpDir = '';
  }
  if (previousSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
  else process.env.CONTROL_PLANE_SECRET = previousSecret;
  if (previousAdmins === undefined) delete process.env.PLATFORM_ADMIN_CREDENTIALS_JSON;
  else process.env.PLATFORM_ADMIN_CREDENTIALS_JSON = previousAdmins;
});

test('landing page discovery, approval queue, and administration routes pass capability gate cleanly without blocking', () => {
  const publicRoutes: Array<[string, string]> = [
    ['GET', '/homepage/templates'],
    ['GET', '/homepage/resolve'],
    ['GET', '/homepage/instances'],
    ['GET', `/homepage/instance/${greenfieldTenant.id}`],
    ['GET', '/landing-footer/curriculum_server'],
    ['GET', '/landing-footer/curriculum_flow']
  ];
  for (const [method, routePath] of publicRoutes) {
    const decision = evaluateProductionCapabilityGate(method, routePath);
    assert.equal(decision.allowed, true, `Expected ${method} ${routePath} to be allowed`);
    if (decision.allowed) {
      assert.equal(decision.capabilityId, 'landing_page_public_discovery');
    }
  }

  const adminRoutes: Array<[string, string]> = [
    ['GET', '/server/homepage-instances'],
    ['GET', `/server/homepage/${greenfieldTenant.id}`],
    ['PUT', `/server/homepage/${greenfieldTenant.id}/draft`],
    ['PATCH', `/server/homepage/${greenfieldTenant.id}/footer`],
    ['POST', `/server/homepage/${greenfieldTenant.id}/publish`],
    ['POST', `/server/homepage/${greenfieldTenant.id}/rollback`],
    ['GET', `/server/homepage/${greenfieldTenant.id}/pending-approvals`],
    ['POST', `/server/homepage/${greenfieldTenant.id}/approvals/appr_123/approve`],
    ['POST', `/server/homepage/${greenfieldTenant.id}/approvals/appr_123/reject`],
    ['PUT', `/server/homepage/${greenfieldTenant.id}/proprietor-principal-role`],
    ['PUT', '/server/landing-footer/curriculum_server'],
    ['PUT', '/server/landing-footer/curriculum_flow']
  ];
  for (const [method, routePath] of adminRoutes) {
    const decision = evaluateProductionCapabilityGate(method, routePath);
    assert.equal(decision.allowed, true, `Expected ${method} ${routePath} to be allowed`);
    if (decision.allowed) {
      assert.equal(decision.capabilityId, 'landing_page_and_footer_administration');
    }
  }

  const blocked = evaluateProductionCapabilityGate('DELETE', `/server/homepage/${greenfieldTenant.id}`);
  assert.equal(blocked.allowed, false);
});

test('Platform landing footers (Curriculum Server & Curriculum Flow) are strictly restricted to Super Admin only', async () => {
  const superAdminToken = ServerTenantTokenService.issuePlatformAdminToken(PLATFORM_ADMIN_EMAIL);
  const proprietorToken = ServerTenantTokenService.issueTenantToken(greenfieldTenant, 'proprietor', 3600, 'proprietor@greenfield.edu.ng', 'usr-prop');
  const principalToken = ServerTenantTokenService.issueTenantToken(greenfieldTenant, 'principal', 3600, 'principal@greenfield.edu.ng', 'usr-p');
  const ictToken = ServerTenantTokenService.issueTenantToken(greenfieldTenant, 'ict_system_administrator', 3600, 'ict@greenfield.edu.ng', 'usr-ict');
  const studentToken = ServerTenantTokenService.issueTenantToken(greenfieldTenant, 'student', 3600, 'student@greenfield.edu.ng', 'usr-s');

  const samplePayload = {
    copyrightText: '© 2027 Unauthorized Attempt',
    institutionalAddress: '10 Marina Road, Lagos',
    email: 'ops@school.edu.ng',
    phoneNumber: '+2348012345678'
  };

  // Unauthenticated mutation fails closed (401)
  const unauthRes = await fetch(`${baseUrl}/api/v1/server/landing-footer/curriculum_server`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(samplePayload)
  });
  assert.equal(unauthRes.status, 401);

  // Non-super-admin roles are rejected with 403 on BOTH curriculum_server and curriculum_flow
  for (const target of ['curriculum_server', 'curriculum_flow'] as const) {
    for (const token of [proprietorToken, principalToken, ictToken, studentToken]) {
      const res = await fetch(`${baseUrl}/api/v1/server/landing-footer/${target}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify(samplePayload)
      });
      assert.equal(res.status, 403, `Expected 403 for non-super-admin editing ${target}`);
    }
  }

  // Invalid email rejected even for Super Admin (400)
  const invalidEmailRes = await fetch(`${baseUrl}/api/v1/server/landing-footer/curriculum_flow`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${superAdminToken}`
    },
    body: JSON.stringify({
      copyrightText: '© 2026 Curriculum Flow',
      institutionalAddress: 'Lagos Campus',
      email: 'not-an-email',
      phoneNumber: '+2348011111111'
    })
  });
  assert.equal(invalidEmailRes.status, 400);

  // Super Admin updates Curriculum Server footer -> persisted and live on GET
  const serverUpdateRes = await fetch(`${baseUrl}/api/v1/server/landing-footer/curriculum_server`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${superAdminToken}`
    },
    body: JSON.stringify({
      copyrightText: '© 2027 CURRICULUM SERVER Sovereign Cloud. All rights reserved.',
      institutionalAddress: 'Plot 88 Diplomatic Way, Central Business District, Abuja',
      email: 'sovereign@curriculumserver.ng',
      phoneNumber: '+234 909 555 0101'
    })
  });
  assert.equal(serverUpdateRes.status, 200);

  const serverGetRes = await fetch(`${baseUrl}/api/v1/landing-footer/curriculum_server`);
  assert.equal(serverGetRes.status, 200);
  const serverGetJson = await serverGetRes.json();
  assert.equal(serverGetJson.data.copyrightText, '© 2027 CURRICULUM SERVER Sovereign Cloud. All rights reserved.');
  assert.equal(serverGetJson.data.institutionalAddress, 'Plot 88 Diplomatic Way, Central Business District, Abuja');
  assert.equal(serverGetJson.data.email, 'sovereign@curriculumserver.ng');
  assert.equal(serverGetJson.data.phoneNumber, '+234 909 555 0101');

  // Super Admin updates Curriculum Flow platform footer -> persisted and live on GET
  const flowUpdateRes = await fetch(`${baseUrl}/api/v1/server/landing-footer/curriculum_flow`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${superAdminToken}`
    },
    body: JSON.stringify({
      copyrightText: '© 2027 CURRICULUM FLOW School OS. All rights reserved.',
      institutionalAddress: '25 Adeola Odeku Street, Victoria Island, Lagos',
      email: 'desk@curriculumflow.ng',
      phoneNumber: '+234 803 777 4400'
    })
  });
  assert.equal(flowUpdateRes.status, 200);

  const flowGetRes = await fetch(`${baseUrl}/api/v1/landing-footer/curriculum_flow`);
  const flowGetJson = await flowGetRes.json();
  assert.equal(flowGetJson.data.email, 'desk@curriculumflow.ng');
  assert.equal(flowGetJson.data.phoneNumber, '+234 803 777 4400');
});

test('Provisioned school instances enforce Proprietor/ICT-only access, ICT approval queue, and Proprietor-doubles-as-Principal rule', async () => {
  const superAdminToken = ServerTenantTokenService.issuePlatformAdminToken(PLATFORM_ADMIN_EMAIL);
  const proprietorToken = ServerTenantTokenService.issueTenantToken(
    greenfieldTenant,
    'proprietor',
    3600,
    'proprietor@greenfield.edu.ng',
    'usr-gf-proprietor'
  );
  const ictToken = ServerTenantTokenService.issueTenantToken(
    greenfieldTenant,
    'ict_system_administrator',
    3600,
    'ict@greenfield.edu.ng',
    'usr-gf-ict'
  );
  const principalToken = ServerTenantTokenService.issueTenantToken(
    greenfieldTenant,
    'principal',
    3600,
    'principal@greenfield.edu.ng',
    'usr-gf-principal'
  );
  const tenantAdminToken = ServerTenantTokenService.issueTenantToken(
    greenfieldTenant,
    'tenant_admin',
    3600,
    'admin@greenfield.edu.ng',
    'usr-gf-admin'
  );
  const studentToken = ServerTenantTokenService.issueTenantToken(
    greenfieldTenant,
    'student',
    3600,
    'student@greenfield.edu.ng',
    'usr-gf-student'
  );

  // Generator fleet endpoint returns provisioned instances
  const fleetRes = await fetch(`${baseUrl}/api/v1/homepage/instances`);
  assert.equal(fleetRes.status, 200);
  const fleetJson = await fleetRes.json();
  assert.ok(Array.isArray(fleetJson.data));
  assert.ok(fleetJson.data.some((inst: { instanceId: string }) => inst.instanceId === greenfieldTenant.id));
  assert.ok(fleetJson.data.some((inst: { instanceId: string }) => inst.instanceId === otherTenant.id));

  // Admin homepage-instances scopes tenant proprietor to own tenant, super_admin sees all
  const scopedListRes = await fetch(`${baseUrl}/api/v1/server/homepage-instances`, {
    headers: { Authorization: `Bearer ${proprietorToken}` }
  });
  assert.equal(scopedListRes.status, 200);
  const scopedList = await scopedListRes.json();
  assert.equal(scopedList.data.length, 1);
  assert.equal(scopedList.data[0].instanceId, greenfieldTenant.id);

  const superAdminListRes = await fetch(`${baseUrl}/api/v1/server/homepage-instances`, {
    headers: { Authorization: `Bearer ${superAdminToken}` }
  });
  const superAdminList = await superAdminListRes.json();
  assert.ok(superAdminList.data.length >= 2);

  // Cross-tenant Proprietor edit fails closed (403)
  const crossTenantRes = await fetch(`${baseUrl}/api/v1/server/homepage/${otherTenant.id}/footer`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${proprietorToken}`
    },
    body: JSON.stringify({
      copyrightText: '© 2027 Tamper',
      institutionalAddress: 'Cross Tenant Street',
      email: 'tamper@other.edu.ng',
      phoneNumber: '+2348099999999'
    })
  });
  assert.equal(crossTenantRes.status, 403);

  // Ensure dual-role flag starts false so standalone principal is denied
  const resetDualRes = await fetch(`${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/proprietor-principal-role`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${proprietorToken}`
    },
    body: JSON.stringify({ isProprietorAlsoPrincipal: false })
  });
  assert.equal(resetDualRes.status, 200);

  // Standalone Principal, tenant_admin, student, and Super Admin are blocked from editing school-instance footer
  for (const blockedToken of [principalToken, tenantAdminToken, studentToken, superAdminToken]) {
    const res = await fetch(`${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/footer`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${blockedToken}`
      },
      body: JSON.stringify({
        copyrightText: '© 2027 Blocked Edit',
        institutionalAddress: 'Blocked Road',
        email: 'blocked@greenfield.edu.ng',
        phoneNumber: '+2348010000000'
      })
    });
    assert.equal(res.status, 403);
  }

  // Proprietor updates school-instance footer -> immediately published live (200)
  const proprietorPatchRes = await fetch(`${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/footer`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${proprietorToken}`
    },
    body: JSON.stringify({
      copyrightText: '© 2027 Greenfield Academy. Proprietor Live Copyright.',
      institutionalAddress: '12 Kingsway Road, Ikoyi, Lagos',
      email: 'live-desk@greenfield.edu.ng',
      phoneNumber: '+234 805 444 9090'
    })
  });
  assert.equal(proprietorPatchRes.status, 200);

  const afterPropPublic = await (await fetch(`${baseUrl}/api/v1/homepage/instance/${greenfieldTenant.id}`)).json();
  assert.equal(afterPropPublic.data.contact.copyrightText, '© 2027 Greenfield Academy. Proprietor Live Copyright.');
  assert.equal(afterPropPublic.data.contact.addressText, '12 Kingsway Road, Ikoyi, Lagos');
  assert.equal(afterPropPublic.data.contact.city, '');
  assert.equal(afterPropPublic.data.contact.state, '');
  assert.equal(afterPropPublic.data.contact.primaryEmail, 'live-desk@greenfield.edu.ng');
  assert.equal(afterPropPublic.data.contact.primaryPhone, '+234 805 444 9090');

  // ICT staff edits footer -> queued as 202 pending Proprietor approval; live public footer MUST remain unchanged
  const ictFooterRes = await fetch(`${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/footer`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ictToken}`
    },
    body: JSON.stringify({
      copyrightText: '© 2027 Greenfield Academy. ICT Proposed Copyright.',
      institutionalAddress: '99 ICT Innovation Crescent, Lekki, Lagos',
      email: 'ict-proposed@greenfield.edu.ng',
      phoneNumber: '+234 809 111 2233'
    })
  });
  assert.equal(ictFooterRes.status, 202);
  const ictFooterJson = await ictFooterRes.json();
  assert.equal(ictFooterJson.pendingApproval, true);
  assert.ok(ictFooterJson.approval?.approvalId);
  const footerApprovalId = ictFooterJson.approval.approvalId as string;

  // Verify live public footer is still the Proprietor's previous version
  const beforeApprovalPublic = await (await fetch(`${baseUrl}/api/v1/homepage/instance/${greenfieldTenant.id}`)).json();
  assert.equal(beforeApprovalPublic.data.contact.copyrightText, '© 2027 Greenfield Academy. Proprietor Live Copyright.');
  assert.equal(beforeApprovalPublic.data.contact.primaryEmail, 'live-desk@greenfield.edu.ng');

  // ICT staff and standalone Principal cannot approve pending ICT edits
  for (const unauthorizedApprover of [ictToken, principalToken]) {
    const denyApproveRes = await fetch(
      `${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/approvals/${footerApprovalId}/approve`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${unauthorizedApprover}`
        },
        body: JSON.stringify({ notes: 'Unauthorized self-approval attempt' })
      }
    );
    assert.equal(denyApproveRes.status, 403);
  }

  // ICT staff cannot rollback live versions
  const ictRollbackRes = await fetch(`${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/rollback`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ictToken}`
    },
    body: JSON.stringify({ targetVersionNumber: 1 })
  });
  assert.equal(ictRollbackRes.status, 403);

  // Proprietor approves ICT footer edit -> NOW published live (200)
  const approveFooterRes = await fetch(
    `${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/approvals/${footerApprovalId}/approve`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${proprietorToken}`
      },
      body: JSON.stringify({ notes: 'Approved by Proprietor' })
    }
  );
  assert.equal(approveFooterRes.status, 200);

  const afterApprovalPublic = await (await fetch(`${baseUrl}/api/v1/homepage/instance/${greenfieldTenant.id}`)).json();
  assert.equal(afterApprovalPublic.data.contact.copyrightText, '© 2027 Greenfield Academy. ICT Proposed Copyright.');
  assert.equal(afterApprovalPublic.data.contact.primaryEmail, 'ict-proposed@greenfield.edu.ng');

  // ICT general landing page edit (draft + publish) -> queued as 202; live headline unchanged until Proprietor decision
  const ictDraftRes = await fetch(`${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/draft`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ictToken}`
    },
    body: JSON.stringify({
      hero: {
        ...afterApprovalPublic.data.hero,
        headline: 'ICT Proposed Landing Page Headline'
      }
    })
  });
  assert.equal(ictDraftRes.status, 200);

  const ictPublishRes = await fetch(`${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/publish`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ictToken}`
    },
    body: JSON.stringify({ notes: 'Updated hero headline for open day' })
  });
  assert.equal(ictPublishRes.status, 202);
  const ictPublishJson = await ictPublishRes.json();
  assert.equal(ictPublishJson.pendingApproval, true);
  const landingApprovalId = ictPublishJson.approval.approvalId as string;

  // Live public headline must NOT yet show the ICT draft
  const beforeLandingDecision = await (await fetch(`${baseUrl}/api/v1/homepage/instance/${greenfieldTenant.id}`)).json();
  assert.notEqual(beforeLandingDecision.data.hero.headline, 'ICT Proposed Landing Page Headline');

  // Proprietor rejects the ICT landing page edit -> live public headline remains unchanged
  const rejectRes = await fetch(
    `${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/approvals/${landingApprovalId}/reject`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${proprietorToken}`
      },
      body: JSON.stringify({ reason: 'Please use the approved Board motto' })
    }
  );
  assert.equal(rejectRes.status, 200);
  const afterRejectPublic = await (await fetch(`${baseUrl}/api/v1/homepage/instance/${greenfieldTenant.id}`)).json();
  assert.notEqual(afterRejectPublic.data.hero.headline, 'ICT Proposed Landing Page Headline');

  // Proprietor enables "Proprietor doubles as Principal" -> Principal now holds Proprietor authority
  const enableDualRes = await fetch(`${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/proprietor-principal-role`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${proprietorToken}`
    },
    body: JSON.stringify({ isProprietorAlsoPrincipal: true })
  });
  assert.equal(enableDualRes.status, 200);

  // Dual-role Principal can now directly edit the school footer (200)
  const dualPrincipalEditRes = await fetch(`${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/footer`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${principalToken}`
    },
    body: JSON.stringify({
      copyrightText: '© 2027 Greenfield Academy. Proprietor-Principal Verified.',
      institutionalAddress: '12 Kingsway Road, Ikoyi, Lagos',
      email: 'principal-proprietor@greenfield.edu.ng',
      phoneNumber: '+234 805 444 9091'
    })
  });
  assert.equal(dualPrincipalEditRes.status, 200);

  // Dual-role Principal can also approve a newly queued ICT landing page edit
  const ictPublish2Res = await fetch(`${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/publish`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ictToken}`
    },
    body: JSON.stringify({ notes: 'Second ICT homepage update' })
  });
  assert.equal(ictPublish2Res.status, 202);
  const ictPublish2Json = await ictPublish2Res.json();

  const dualApproveRes = await fetch(
    `${baseUrl}/api/v1/server/homepage/${greenfieldTenant.id}/approvals/${ictPublish2Json.approval.approvalId}/approve`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${principalToken}`
      },
      body: JSON.stringify({ notes: 'Approved by Proprietor doubling as Principal' })
    }
  );
  assert.equal(dualApproveRes.status, 200);

  const afterDualApproval = await (await fetch(`${baseUrl}/api/v1/homepage/instance/${greenfieldTenant.id}`)).json();
  assert.equal(afterDualApproval.data.hero.headline, 'ICT Proposed Landing Page Headline');
});
