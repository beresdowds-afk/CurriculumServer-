import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CurriculumFlowPublicHome } from './CurriculumFlowPublicHome';
import { CurriculumServerPublicHome } from './CurriculumServerPublicHome';
import { IndependentTeachersSuiteAuthPage } from './IndependentTeachersSuiteAuthPage';
import {
  createTeachersSuiteRouter,
  createTeachersSuiteRuntime
} from '../../server/teachersSuite/teachersSuiteRoutes';
import {
  CANONICAL_TEACHERS_SUITE_AUTH_URL,
  lockProductionApplicationIdentity,
  setActiveApplication
} from '../services/domainRouter';

const REPO_ROOT = process.cwd();

test('1. Curriculum Server and Curriculum Flow landing pages both expose header and mobile cross-application navigation links', () => {
  const serverHtml = renderToStaticMarkup(
    <CurriculumServerPublicHome
      onGetStarted={() => {}}
      onExploreFlow={() => {}}
      onOpenControlPlaneLogin={() => {}}
    />
  );
  const flowHtml = renderToStaticMarkup(
    <CurriculumFlowPublicHome
      onEnterSchoolWorkspace={() => {}}
      onOpenSchoolSignIn={() => {}}
      onOpenTeachersSuiteAuth={() => {}}
      onSwitchToServer={() => {}}
    />
  );

  // Header Server -> Flow button
  assert.match(
    serverHtml,
    /<header[\s\S]*?data-canonical-destination="https:\/\/curriculumflow\.com\.ng\/"[\s\S]*?Curriculum Flow[\s\S]*?<\/header>/
  );

  // Header Flow -> Server button
  assert.match(
    flowHtml,
    /<header[\s\S]*?data-canonical-destination="https:\/\/curriculumserver\.com\.ng\/"[\s\S]*?Curriculum Server[\s\S]*?<\/header>/
  );

  // Source check: mobile menu on both landing pages also includes canonical cross-app navigation
  const serverSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/components/CurriculumServerPublicHome.tsx'), 'utf8');
  const flowSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/components/CurriculumFlowPublicHome.tsx'), 'utf8');
  assert.match(serverSrc, /mobileMenuOpen &&[\s\S]*?data-canonical-destination=\{CANONICAL_LANDING_URLS\.FLOW\}/);
  assert.match(flowSrc, /mobileMenuOpen &&[\s\S]*?data-canonical-destination=\{CANONICAL_LANDING_URLS\.SERVER\}/);

  // Curriculum Server product cards: Explore Curriculum Flow + circled arrow -> Flow landing;
  // Explore Teachers Suite + circled arrow -> Teachers Suite Auth on Curriculum Flow
  const teachersSuiteAuthMatches =
    serverHtml.match(/data-canonical-destination="https:\/\/curriculumflow\.com\.ng\/#\/teachers-suite-auth"/g) || [];
  assert.equal(
    teachersSuiteAuthMatches.length,
    2,
    `Expected both Teachers Suite card circled arrow and Explore Teachers Suite button to target ${CANONICAL_TEACHERS_SUITE_AUTH_URL}, found ${teachersSuiteAuthMatches.length}`
  );
  assert.match(
    serverHtml,
    /<button[^>]*data-canonical-destination="https:\/\/curriculumflow\.com\.ng\/#\/teachers-suite-auth"[^>]*aria-label="Explore Teachers Suite"[^>]*>/
  );
  assert.match(
    serverHtml,
    /<button[^>]*data-canonical-destination="https:\/\/curriculumflow\.com\.ng\/#\/teachers-suite-auth"[^>]*>(?:(?!<\/button>)[\s\S])*?Explore Teachers Suite(?:(?!<\/button>)[\s\S])*?<\/button>/
  );
  const serverAppSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-server/src/App.tsx'), 'utf8');
  assert.match(
    serverAppSrc,
    /const handleExploreTeachersSuiteAuth = \(\) => \{\s*setActiveApplication\('curriculum_flow', undefined, \{ hash: '#\/teachers-suite-auth' \}\);\s*\};/
  );
  assert.match(serverAppSrc, /onExploreTeachersSuite=\{handleExploreTeachersSuiteAuth\}/);

  // Dev preview same-origin dual-app navigation switches between /, /flow/, and /flow/#/teachers-suite-auth
  const g = globalThis as unknown as { window?: unknown; document?: unknown };
  const prevWindow = g.window;
  const prevDoc = g.document;
  const prevIdentity = globalThis.__CURRICULUM_APP_IDENTITY__;
  try {
    const assigned: string[] = [];
    g.window = {
      location: {
        hostname: 'ais-dev-preview.run.app',
        href: 'https://ais-dev-preview.run.app/',
        assign: (url: string) => assigned.push(url)
      },
      history: { pushState: () => {} },
      dispatchEvent: () => {},
      scrollTo: () => {}
    };
    g.document = {
      documentElement: { setAttribute: () => {} },
      body: { setAttribute: () => {} },
      querySelector: (sel: string) =>
        sel === 'meta[name="curriculum-preview-routes"]'
          ? {
              getAttribute: (attr: string) => (attr === 'data-server' ? '/' : attr === 'data-flow' ? '/flow/' : null)
            }
          : null
    };

    lockProductionApplicationIdentity('curriculum_server');
    setActiveApplication('curriculum_flow');
    setActiveApplication('curriculum_flow', undefined, { hash: '#/teachers-suite-auth' });

    lockProductionApplicationIdentity('curriculum_flow');
    setActiveApplication('curriculum_server');

    assert.deepEqual(assigned, ['/flow/', '/flow/#/teachers-suite-auth', '/']);
  } finally {
    g.window = prevWindow;
    g.document = prevDoc;
    globalThis.__CURRICULUM_APP_IDENTITY__ = prevIdentity;
  }

  // Curriculum Flow landing page exposes Independent Teachers Suite auth entry points without leaking banned jargon
  assert.match(flowHtml, /Independent Teachers Suite Sign In/);
  assert.match(flowHtml, /Sign In to Teachers Suite/);
  assert.match(flowHtml, /Create Educator Account/);
});

test('2. IndependentTeachersSuiteAuthPage enforces personal educator account separation and renders Login, Register, and Recovery modes', () => {
  const loginHtml = renderToStaticMarkup(
    <IndependentTeachersSuiteAuthPage
      initialMode="login"
      onBackToPublicHome={() => {}}
      onSwitchToSchoolSignIn={() => {}}
      onSwitchToServer={() => {}}
      onAuthenticatedWorkspace={() => {}}
    />
  );
  const registerHtml = renderToStaticMarkup(
    <IndependentTeachersSuiteAuthPage
      initialMode="register"
      onBackToPublicHome={() => {}}
      onSwitchToSchoolSignIn={() => {}}
      onSwitchToServer={() => {}}
      onAuthenticatedWorkspace={() => {}}
    />
  );
  const recoveryHtml = renderToStaticMarkup(
    <IndependentTeachersSuiteAuthPage
      initialMode="recovery"
      onBackToPublicHome={() => {}}
      onSwitchToSchoolSignIn={() => {}}
      onSwitchToServer={() => {}}
      onAuthenticatedWorkspace={() => {}}
    />
  );

  // Independent auth explicitly requires NO School Code / tenantId field
  assert.match(loginHtml, /No School Code Required/i);
  assert.doesNotMatch(loginHtml, /placeholder="School Code/i);
  assert.match(loginHtml, /School Portal Sign In/);
  assert.match(loginHtml, /data-canonical-destination="https:\/\/curriculumserver\.com\.ng\/"/);
  assert.match(loginHtml, /Strict Owner Exclusivity/);
  assert.match(loginHtml, /TRCN Credential Separation/);

  // Register mode & Recovery mode copy
  assert.match(registerHtml, /Independent Teachers Suite/);
  assert.match(recoveryHtml, /Independent Teachers Suite/);

  // Client never persists Teachers Suite session tokens into localStorage or sessionStorage
  const clientSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/services/teachersSuiteClient.ts'), 'utf8');
  assert.doesNotMatch(clientSrc, /sessionStorage\.setItem\(/);
  assert.doesNotMatch(clientSrc, /localStorage\.setItem\(/);
  assert.match(clientSrc, /credentials:\s*'include'/);
  assert.match(clientSrc, /'X-Requested-With':\s*'XMLHttpRequest'/);
});

test('3. Teachers Suite Auth API enforces HttpOnly SameSite=None Partitioned cookies, CSRF protection, server-side payment verification, TRCN rejection, and recovery session revocation', async () => {
  let registeredCsuid = '';
  const runtime = createTeachersSuiteRuntime({
    signingSecret: 'flow-independent-teachers-suite-auth-test-secret-32chars',
    paymentVerificationPort: {
      async verifyPaymentTransaction({ paymentReference, expectedPayerCsuid, expectedPlanCode }) {
        if (paymentReference !== 'PAY-FLOW-INDEP-001') {
          return {
            verified: false,
            provider: 'paystack',
            paymentReference,
            providerTransactionId: 'ps_tx_failed',
            status: 'failed',
            amountPaidNgn: 0,
            currency: 'NGN',
            productCode: 'TEACHERS_SUITE_INDIVIDUAL',
            planCode: expectedPlanCode,
            payerCsuid: expectedPayerCsuid || registeredCsuid,
            payerEmail: 'independent.educator@teachers.ng',
            verifiedAt: new Date().toISOString()
          };
        }
        return {
          verified: true,
          provider: 'paystack',
          paymentReference,
          providerTransactionId: 'ps_tx_flow_indep_001',
          status: 'succeeded',
          amountPaidNgn: 13000,
          currency: 'NGN',
          productCode: 'TEACHERS_SUITE_INDIVIDUAL',
          planCode: 'TEACHERS_SUITE_TERM',
          payerCsuid: expectedPayerCsuid || registeredCsuid,
          payerEmail: 'independent.educator@teachers.ng',
          verifiedAt: new Date().toISOString()
        };
      }
    }
  });
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createTeachersSuiteRouter(runtime));

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Register over proxied HTTPS emits HttpOnly; SameSite=None; Secure; Partitioned cookie
    const regRes = await fetch(`${baseUrl}/api/v1/teachers-suite/auth/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https'
      },
      body: JSON.stringify({
        email: 'independent.educator@teachers.ng',
        fullName: 'Mrs. Folake Adeola',
        password: 'EducatorStrongPass#2026!'
      })
    });
    assert.equal(regRes.status, 201);
    const regJson = (await regRes.json()) as { identity: { csuid: string; emailVerified?: boolean } };
    registeredCsuid = regJson.identity.csuid;
    assert.equal(regJson.identity.emailVerified, false);
    const setCookie = regRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /cs_f0_ts_session=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=None/i);
    assert.match(setCookie, /Secure/i);
    assert.match(setCookie, /Partitioned/i);

    const cookiePair = setCookie.split(';')[0];

    // 2. Cookie-authenticated mutation WITHOUT X-Requested-With or same-origin Origin fails closed with 403 CSRF
    const csrfBlockedRes = await fetch(`${baseUrl}/api/v1/teachers-suite/subscriptions/activate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: 'https://evil.example.com'
      },
      body: JSON.stringify({
        billingCycle: 'term_4_months',
        paymentReference: 'PAY-CSRF-TEST'
      })
    });
    assert.equal(csrfBlockedRes.status, 403);
    const csrfJson = (await csrfBlockedRes.json()) as { code: string };
    assert.equal(csrfJson.code, 'F0_CSRF_CHECK_FAILED');

    // 2b. Client-asserted paymentVerified: true for an unverified reference fails closed (402)
    const spoofedPayRes = await fetch(`${baseUrl}/api/v1/teachers-suite/subscriptions/activate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        'X-Requested-With': 'XMLHttpRequest'
      },
      body: JSON.stringify({
        billingCycle: 'term_4_months',
        paymentReference: 'PAY-FORGED-CLIENT-CLAIM',
        amountPaidNgn: 13000,
        paymentVerified: true
      })
    });
    assert.equal(spoofedPayRes.status, 402);

    // 3. Cookie-authenticated mutation WITH X-Requested-With and server-verified payment reference succeeds
    const activateRes = await fetch(`${baseUrl}/api/v1/teachers-suite/subscriptions/activate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        'X-Requested-With': 'XMLHttpRequest'
      },
      body: JSON.stringify({
        billingCycle: 'term_4_months',
        paymentReference: 'PAY-FLOW-INDEP-001'
      })
    });
    assert.equal(activateRes.status, 201);

    // 4. Cookie-only GET /workspace/me verifies owner access without needing Bearer token in storage
    const meRes = await fetch(`${baseUrl}/api/v1/teachers-suite/workspace/me`, {
      headers: { Cookie: cookiePair }
    });
    assert.equal(meRes.status, 200);
    const meJson = (await meRes.json()) as { data: { email: string; entitlement: { status: string } } };
    assert.equal(meJson.data.email, 'independent.educator@teachers.ng');
    assert.equal(meJson.data.entitlement.status, 'active');

    // 5. TRCN-only login attempt fails closed with 401 F0_TRCN_CANNOT_AUTHENTICATE
    const trcnRes = await fetch(`${baseUrl}/api/v1/teachers-suite/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trcnOnlyAttempt: 'TRCN/LAG/2024/99881' })
    });
    assert.equal(trcnRes.status, 401);
    const trcnJson = (await trcnRes.json()) as { code: string };
    assert.equal(trcnJson.code, 'F0_TRCN_CANNOT_AUTHENTICATE');

    // 6. Account recovery revokes previous cookie session immediately
    const initRecRes = await fetch(`${baseUrl}/api/v1/teachers-suite/auth/recovery/initiate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'independent.educator@teachers.ng' })
    });
    assert.equal(initRecRes.status, 200);
    const initRecJson = (await initRecRes.json()) as { recoveryToken: string };
    assert.ok(initRecJson.recoveryToken.startsWith('f0rec_'));

    const completeRecRes = await fetch(`${baseUrl}/api/v1/teachers-suite/auth/recovery/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recoveryToken: initRecJson.recoveryToken,
        newPassword: 'BrandNewEducatorPass#2026!'
      })
    });
    assert.equal(completeRecRes.status, 200);
    assert.match(completeRecRes.headers.get('set-cookie') || '', /Max-Age=0/);

    // Old cookie session is now rejected
    const revokedMeRes = await fetch(`${baseUrl}/api/v1/teachers-suite/workspace/me`, {
      headers: { Cookie: cookiePair }
    });
    assert.equal(revokedMeRes.status, 401);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
