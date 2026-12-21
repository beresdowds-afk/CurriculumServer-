import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Principal2FAGate } from '../../src/components/Principal2FAGate';
import { AuthModal } from '../../src/components/AuthModal';
import { unifiedApiClient } from '../../src/services/unifiedApiClient';
import { getSuperAdminAuthHeader } from '../../src/services/controlPlaneToken';
import {
  CustomerAuthAndOnboardingService,
  CustomerOnboardingError
} from '../onboarding/customerAuthAndOnboardingService';
import type { DatabasePool } from '../db/postgres';
import type { UserAuthAccount, UserProfile } from '../../src/types';

const principalUser: UserProfile = {
  id: 'usr_principal_1',
  name: 'Dr. Adaeze Okonkwo',
  role: 'principal',
  title: 'School Principal',
  email: 'principal@crestview.edu.ng',
  avatar: 'AO'
};

const sampleAccount: UserAuthAccount = {
  id: 'acc_1',
  userId: 'usr_principal_1',
  staffOrStudentId: 'STF-001',
  fullName: 'Dr. Adaeze Okonkwo',
  email: 'principal@crestview.edu.ng',
  isEmailVerified: true,
  phone: '+2348031112233',
  isPhoneVerified: true,
  isGoogleLinked: false,
  avatar: 'AO',
  authProviders: ['email_password'],
  mfaEnabled: true,
  primaryRole: 'principal_admin',
  assignedAdminRoles: [],
  status: 'active',
  lastLoginAt: '2026-12-20T00:00:00.000Z',
  lastLoginIp: '10.0.0.1',
  lastLoginMethod: 'email_password',
  securityRiskLevel: 'low',
  passwordLastChanged: '2026-12-01T00:00:00.000Z'
};

test('Principal2FAGate eliminates all client-side bypasses, hardcoded codes, and sessionStorage tokens', () => {
  const html = renderToStaticMarkup(
    React.createElement(Principal2FAGate, {
      currentUser: principalUser,
      children: React.createElement('div', null, 'SENSITIVE_EXAM_VAULT')
    })
  );

  // Must remain locked on initial render until server-verified MFA succeeds
  assert.doesNotMatch(html, /SENSITIVE_EXAM_VAULT/);
  assert.match(html, /Send Server 2FA Verification Code/);
  assert.match(html, /FAIL-CLOSED MFA/);

  // Must never contain any legacy bypasses or hardcoded secrets
  assert.doesNotMatch(
    html,
    /749201|123456|CF-PRIN-MASTER-2026-99X|Auto-Fill|Simulate Hardware Touch|Quick 1-Click|Testing Mode|Use Demo Master Key/i
  );

  const gateSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/Principal2FAGate.tsx'),
    'utf8'
  );
  assert.doesNotMatch(gateSrc, /sessionStorage\.|localStorage\.|749201|CF-PRIN-MASTER-2026-99X/);
});

test('AuthModal removes unauthenticated Quick Switch bypass and wires real SIRAT password recovery', () => {
  const signInHtml = renderToStaticMarkup(
    React.createElement(AuthModal, {
      isOpen: true,
      onClose: () => {},
      currentAccount: sampleAccount,
      allAccounts: [sampleAccount],
      onLoginSuccess: () => {},
      onUpdateAccount: () => {},
      initialMode: 'signin'
    })
  );

  assert.doesNotMatch(signInHtml, /Quick Switch|Instant test login/i);
  assert.match(signInHtml, /Sign In to School Account/);
  assert.match(signInHtml, /School Tenant ID/);

  // Passing legacy 'switch_account' mode must safely normalize to server-authenticated 'signin'
  const normalizedHtml = renderToStaticMarkup(
    React.createElement(AuthModal, {
      isOpen: true,
      onClose: () => {},
      currentAccount: sampleAccount,
      allAccounts: [sampleAccount],
      onLoginSuccess: () => {},
      onUpdateAccount: () => {},
      initialMode: 'switch_account'
    })
  );
  assert.doesNotMatch(normalizedHtml, /Quick Switch|Instant test login/i);
  assert.match(normalizedHtml, /Sign In to School Account/);

  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/AuthModal.tsx'),
    'utf8'
  );
  assert.match(modalSrc, /unifiedApiClient\.requestPasswordRecovery/);
  assert.match(modalSrc, /unifiedApiClient\.completePasswordRecovery/);
  assert.doesNotMatch(modalSrc, /handleQuickSwitch|Instant test login/);
});

test('Client auth services hold Bearer tokens strictly in JS memory with zero localStorage/sessionStorage JWT persistence', () => {
  const filesToAudit = [
    'src/services/unifiedApiClient.ts',
    'src/services/controlPlaneToken.ts',
    'src/services/commercialBillingClient.ts',
    'src/services/homepageClient.ts',
    'src/services/scmeClient.ts',
    'src/services/pwaSyncService.ts',
    'src/components/QualityAssuranceTab.tsx',
    'src/components/SchoolRegistrationWizard.tsx'
  ];

  const bannedJwtStoragePatterns = [
    /sessionStorage\??\.(getItem|setItem|removeItem)\(['"`](cf_control_plane_jwt|cf_school_flow_jwt|curriculum_admin_token|curriculum_server_admin_token|curriculum_server_tenant_token)['"`]/,
    /localStorage\??\.(getItem|setItem|removeItem)\(['"`](curriculum_tenant_token|tenant_auth_token|cs_tenant_token|cs_jwt_token|curriculum_server_admin_token|curriculum_server_tenant_token)['"`]/
  ];

  for (const relPath of filesToAudit) {
    const content = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
    for (const pattern of bannedJwtStoragePatterns) {
      assert.doesNotMatch(
        content,
        pattern,
        `${relPath} must not persist or read auth JWTs from localStorage/sessionStorage`
      );
    }
  }

  // Verify in-memory token lifecycle in unifiedApiClient and controlPlaneToken
  unifiedApiClient.clearTokens();
  assert.equal(unifiedApiClient.getControlPlaneToken(), null);
  assert.deepEqual(getSuperAdminAuthHeader(), {});

  unifiedApiClient.setControlPlaneToken('header.payload.signature');
  assert.equal(unifiedApiClient.getControlPlaneToken(), 'header.payload.signature');
  assert.deepEqual(getSuperAdminAuthHeader(), {
    Authorization: 'Bearer header.payload.signature'
  });

  unifiedApiClient.clearTokens();
  assert.equal(unifiedApiClient.getControlPlaneToken(), null);
});

test('CustomerAuthAndOnboardingService blocks Google subject mismatch hijack on existing customer email accounts', async () => {
  const mockClient = {
    query: async (sql: string) => {
      if (sql.includes('WHERE google_sub = $1')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('WHERE lower(email) = lower($1)')) {
        return {
          rows: [
            {
              id: 'cust-1',
              email: 'owner@school.edu.ng',
              full_name: 'Legitimate Owner',
              phone: null,
              google_sub: 'google-sub-legitimate-owner',
              auth_provider: 'central_iam_google',
              email_verified: true,
              status: 'active',
              organization_role: 'authorized_representative',
              created_at: new Date().toISOString()
            }
          ],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {}
  };

  const mockPool = {
    connect: async () => mockClient,
    query: mockClient.query
  } as unknown as DatabasePool;

  const service = new CustomerAuthAndOnboardingService(mockPool, {
    googleVerifier: async () => ({
      sub: 'google-sub-attacker-hijack',
      email: 'owner@school.edu.ng',
      emailVerified: true,
      fullName: 'Attacker'
    })
  });

  await assert.rejects(
    () => service.authenticateCustomerGoogle({ idToken: 'valid-token-different-sub' }),
    (err: unknown) => {
      assert.ok(err instanceof CustomerOnboardingError);
      assert.equal(err.code, 'GOOGLE_SUBJECT_MISMATCH');
      assert.equal(err.httpStatus, 409);
      return true;
    }
  );
});

test('server.ts enforces auth rate limiting, failed-login audit logging, and HttpOnly OIDC cookies', () => {
  const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');

  assert.match(serverSrc, /app\.post\('\/api\/v1\/server\/auth\/verify',\s*authLoginRateLimiter/);
  assert.match(serverSrc, /app\.post\('\/api\/v1\/server\/auth\/login',\s*authLoginRateLimiter/);
  assert.match(serverSrc, /action:\s*'control_plane_login_failed'/);
  assert.match(serverSrc, /app\.get\('\/api\/v1\/schools\/auth\/oidc\/google\/start',\s*authLoginRateLimiter/);
  assert.match(serverSrc, /app\.get\('\/api\/v1\/schools\/invitations\/preview',\s*authLoginRateLimiter/);
  assert.match(serverSrc, /app\.use\('\/api\/v1\/customer\/auth',\s*authLoginRateLimiter\)/);

  // Confirm OIDC callback sets HttpOnly SIRAT auth cookies
  const oidcCallbackIdx = serverSrc.indexOf("app.post('/api/v1/schools/auth/oidc/google/callback'");
  assert.ok(oidcCallbackIdx > 0);
  const oidcCallbackSlice = serverSrc.slice(oidcCallbackIdx, oidcCallbackIdx + 2200);
  assert.match(oidcCallbackSlice, /setSiratAuthCookies\(/);
});
