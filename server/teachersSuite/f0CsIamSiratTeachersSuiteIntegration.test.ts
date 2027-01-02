import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

import {
  assertF0CannotBeRemovedOrBilled,
  verifySchoolInstanceF0Foundation
} from '../provisioning/f0FoundationVerifier';
import { composeSchoolApplicationProvisioning } from '../../src/data/provisioningCompositionEngine';
import {
  SiratAuthService
} from '../authorization/siratAuthService';
import type { DatabasePool } from '../db/postgres';
import { buildPlatformPrincipal } from '../messaging/cmagTestHelpers';
import { CsIamIdentityService } from '../scme/csIamIdentityService';
import { createCsIamRouter } from '../scme/csIamRoutes';
import {
  F0TeacherAccessError,
  F0TeacherIdentityService,
  TEACHERS_SUITE_IDENTITY_BOUNDARY,
  TeacherSuiteIndividualIdentityService,
  type TeacherSuitePaymentVerificationPort
} from './f0TeacherIdentityService';
import {
  InMemoryTeachersSuiteDurableStore,
  withTeacherOwnerTransaction
} from './teachersSuiteDurableRepository';
import {
  DEFAULT_F18_BRIDGE_AUDIENCE,
  HmacSchoolServiceIdentityVerifier,
  InMemoryAuthoritativeSchoolRegistry,
  SchoolIntegrationError,
  createSignedSchoolStudentAccessToken,
  type VerifiedProvisionedSchoolInstance
} from './schoolInstanceIntegrationService';
import {
  createTeachersSuiteRouter,
  createTeachersSuiteRuntime
} from './teachersSuiteRoutes';
import { auditCicdAuthority } from '../../scripts/governance/verify-cicd-authority';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const INST_A1 = '22222222-2222-4222-8222-222222222221';
const INST_A2 = '22222222-2222-4222-8222-222222222222';
const ADMIN_A1 = '33333333-3333-4333-8333-333333333331';

// =============================================================================
// 12.1 SCHOOL-INSTANCE F0 (MANDATORY, STANDARD, NON-BILLABLE, NON-REMOVABLE)
// =============================================================================

test('12.1 School-Instance F0 is auto-provisioned, non-billable, non-removable, independent of Teacher Suite, and blocks activation when incomplete', () => {
  // Composition always auto-includes school_instance_iam (F0) even for application_only
  const plan = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_only'
  });
  assert.equal(plan.valid, true);
  assert.ok(plan.mandatoryFoundations.includes('school_instance_iam'));

  // Attempting to disable, deprovision, or bill F0 fails closed
  const billingGuard = assertF0CannotBeRemovedOrBilled({
    billedFeatureIds: ['school_instance_iam', 'school_administration']
  });
  assert.equal(billingGuard.valid, false);
  assert.ok(billingGuard.violations.some(v => v.includes('F0_BILLING_PROHIBITED')));

  const removeGuard = assertF0CannotBeRemovedOrBilled({
    featuresToDisable: ['school_instance_iam'],
    featuresToDeprovision: ['school_instance_iam']
  });
  assert.equal(removeGuard.valid, false);
  assert.ok(removeGuard.violations.some(v => v.includes('F0_DISABLE_PROHIBITED')));
  assert.ok(removeGuard.violations.some(v => v.includes('F0_DEPROVISION_PROHIBITED')));

  const requiredMigrations = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 25, 34, 41, 42, 43, 51, 52, 53, 56, 57, 60, 61, 62, 63, 64, 75, 92, 93, 94, 95, 106];

  // Incomplete SIRAT / unverified readiness blocks school activation
  const blockedEvidence = verifySchoolInstanceF0Foundation({
    tenantId: TENANT_A,
    schoolId: 'school-f0-test',
    applicationInstanceId: INST_A1,
    resolvedCompositionFeatures: plan.resolvedInstallOrder,
    appliedMigrationVersions: requiredMigrations,
    siratReadiness: {
      tenantId: TENANT_A,
      schoolId: 'school-f0-test',
      applicationInstanceId: INST_A1,
      templateId: 'school_instance_authentication_template',
      templateVersion: '1.0.0',
      provisioningVerified: false,
      firstAdminActive: false,
      ready: false,
      evaluatedAt: new Date().toISOString(),
      f0FoundationId: 'school_instance_iam',
      firstAdminInstanceBound: false,
      ownershipMirrorPolicy: 'verified_mirror_required',
      providerReadiness: [],
      checks: [
        { code: 'sirat_configuration_present', passed: true, message: 'Present' },
        { code: 'first_administrator_active', passed: false, message: 'No instance-bound first admin' }
      ],
      blockingReasons: ['FIRST_ADMIN_NOT_ONBOARDED_FOR_INSTANCE']
    },
    rlsForcedVerified: true,
    scmeBoundaryVerified: true,
    commitSha: '1234567890abcdef1234567890abcdef12345678',
    executionRunId: 'run-f0-blocked'
  });
  assert.equal(blockedEvidence.blocksSchoolActivation, true);
  assert.equal(blockedEvidence.verified, false);
  assert.equal(blockedEvidence.ownedByTeachersSuite, false);
  assert.ok(blockedEvidence.blockingReasons.length >= 1);

  // Complete F0 + verified SIRAT allows activation and emits SHA-256 evidence digest
  const allAppliedMigrations = Array.from({ length: 120 }, (_, idx) => idx + 1);
  const verifiedEvidence = verifySchoolInstanceF0Foundation({
    tenantId: TENANT_A,
    schoolId: 'school-f0-test',
    applicationInstanceId: INST_A1,
    resolvedCompositionFeatures: plan.resolvedInstallOrder,
    appliedMigrationVersions: allAppliedMigrations,
    siratReadiness: {
      tenantId: TENANT_A,
      schoolId: 'school-f0-test',
      applicationInstanceId: INST_A1,
      templateId: 'school_instance_authentication_template',
      templateVersion: '1.0.0',
      provisioningVerified: true,
      firstAdminActive: true,
      ready: true,
      evaluatedAt: new Date().toISOString(),
      f0FoundationId: 'school_instance_iam',
      firstAdminInstanceBound: true,
      ownershipMirrorPolicy: 'verified_mirror_required',
      providerReadiness: [
        {
          method: 'email_password',
          supportedMethod: true,
          configStructurallyValid: true,
          credentialsAvailable: true,
          providerOperationalHealth: true,
          flowTestable: true,
          productionVerified: true,
          blockingIssues: []
        }
      ],
      checks: [
        { code: 'sirat_configuration_present', passed: true, message: 'Present' },
        { code: 'provider_readiness_verified', passed: true, message: 'Verified' },
        { code: 'first_administrator_active', passed: true, message: 'Verified' },
        { code: 'central_iam_ownership_valid', passed: true, message: 'Verified' }
      ],
      blockingReasons: []
    },
    rlsForcedVerified: true,
    scmeBoundaryVerified: true,
    commitSha: '1234567890abcdef1234567890abcdef12345678',
    executionRunId: 'run-f0-verified'
  });
  assert.equal(verifiedEvidence.blocksSchoolActivation, false);
  assert.equal(verifiedEvidence.verified, true);
  assert.equal(verifiedEvidence.foundationId, 'school_instance_iam');
  assert.equal(verifiedEvidence.mandatoryAndNonBillable, true);
  assert.equal(verifiedEvidence.removable, false);
  assert.equal(verifiedEvidence.ownedByTeachersSuite, false);
  assert.match(verifiedEvidence.evidenceSha256, /^[0-9a-f]{64}$/);
});

// =============================================================================
// 12.2 CS-IAM (UNIVERSAL CSUID, VERIFIED EMAIL PROOF ONLY, NO CLIENT ASSERTION)
// =============================================================================

test('12.2 CS-IAM rejects client-asserted emailVerified without proof and enforces one CSUID across contexts', async () => {
  const csIam = new CsIamIdentityService();
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/csiam',
    createCsIamRouter({
      csIamService: csIam,
      requireScmePermission: () => (_req, _res, next) => next(),
      extractVerifiedPlatformActorContext: () => ({
        actorId: 'platform-admin-01',
        actorRole: 'platform_super_admin',
        actorType: 'platform_super_admin',
        permissions: [],
        correlationId: 'corr-01'
      }),
      verifyServiceToken: async () => undefined,
      getServiceAudience: () => 'https://scme.curriculumserver.internal'
    })
  );

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Client-asserted emailVerified: true WITHOUT emailProofReference fails closed with 400
    const unprovedRes = await fetch(`${baseUrl}/api/v1/csiam/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'spoof.email@educators.ng',
        fullName: 'Spoofed Verification',
        emailVerified: true
      })
    });
    assert.equal(unprovedRes.status, 400);
    const unprovedBody = (await unprovedRes.json()) as { errorCode: string };
    assert.equal(unprovedBody.errorCode, 'CSIAM_EMAIL_PROOF_REQUIRED');

    // Verified identity with explicit proof creates ONE canonical CSUID
    const createdRes = await fetch(`${baseUrl}/api/v1/csiam/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'shared.educator@educators.ng',
        fullName: 'Dr. Aminat Bello',
        emailVerified: true,
        emailProofReference: 'OTP-VERIFIED-CHALLENGE-9901'
      })
    });
    assert.equal(createdRes.status, 201);
    const createdBody = (await createdRes.json()) as { data: { csuid: string } };
    assert.ok(createdBody.data.csuid.startsWith('csuid_'));

    // Looking up by verified email resolves the exact same CSUID
    const resolved = csIam.resolveByVerifiedEmail('shared.educator@educators.ng');
    assert.ok(resolved);
    assert.equal(resolved.csuid, createdBody.data.csuid);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

// =============================================================================
// 12.3 SIRAT (6-STAGE PROVIDER READINESS, INSTANCE-BOUND FIRST ADMIN, FAIL-CLOSED OWNERSHIP MIRROR)
// =============================================================================

function createSiratMockPool(opts: {
  configByInstance: Record<string, Record<string, unknown>>;
  activeAdmins: Array<{ tenant_id: string; user_id: string }>;
  mirrorsByInstance: Record<string, Record<string, unknown> | null>;
}): DatabasePool {
  const runQuery = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => {
    const sql = text.replace(/\s+/g, ' ').trim();
    const baseResult = { command: 'SELECT', oid: 0, fields: [] };
    if (sql.includes('FROM production.school_auth_configurations')) {
      const instId = String(params[1] || '');
      const cfg = opts.configByInstance[instId];
      return { ...baseResult, rows: (cfg ? [cfg] : []) as T[], rowCount: cfg ? 1 : 0 };
    }
    if (sql.includes('FROM production.memberships')) {
      const tenantId = String(params[0] || '');
      const boundUserId = params[1] ? String(params[1]) : null;
      const matched = opts.activeAdmins.filter(
        a => a.tenant_id === tenantId && (!boundUserId || a.user_id === boundUserId)
      );
      return { ...baseResult, rows: matched.map(m => ({ user_id: m.user_id })) as T[], rowCount: matched.length };
    }
    if (sql.includes('FROM production.school_local_ownership_mirrors')) {
      const instId = String(params[1] || '');
      const mirror = opts.mirrorsByInstance[instId];
      return { ...baseResult, rows: (mirror ? [mirror] : []) as T[], rowCount: mirror ? 1 : 0 };
    }
    return { ...baseResult, rows: [] as T[], rowCount: 0 };
  };

  const mockPool = {
    query: runQuery,
    async connect() {
      return {
        query: runQuery,
        release() {
          // no-op
        }
      };
    },
    async end() {
      // no-op
    },
    on() {
      return mockPool;
    }
  };
  return mockPool as unknown as DatabasePool;
}

test('12.3 SIRAT enforces 6-stage provider readiness, instance-bound first admin, and fail-closed missing ownership mirror', async () => {
  const prevGoogleClient = process.env.GOOGLE_OIDC_CLIENT_ID;
  delete process.env.GOOGLE_OIDC_CLIENT_ID;
  const prevSecret = process.env.CONTROL_PLANE_SECRET;
  process.env.CONTROL_PLANE_SECRET = 'sirat-test-control-plane-secret-32chars-minimum';

  try {
    const baseCfg = {
      tenant_id: TENANT_A,
      school_id: 'school-a',
      template_id: 'sirat_school_auth_v1',
      template_version: '1.0.0',
      school_slug: 'greenfield',
      custom_domain: null,
      enabled_methods: ['email_password'],
      allowed_redirect_uris: ['https://greenfield.curriculumflow.com.ng/auth/callback'],
      password_min_length: 12,
      password_require_uppercase: true,
      password_require_lowercase: true,
      password_require_number: true,
      password_require_symbol: true,
      google_sso_enabled: false,
      google_allowed_domains: [],
      google_require_explicit_link: true,
      cmag_otp_channels: ['email'],
      otp_code_ttl_seconds: 300,
      otp_max_attempts: 5,
      session_idle_timeout_seconds: 3600,
      session_absolute_timeout_seconds: 43200,
      refresh_token_ttl_seconds: 604800,
      max_failed_login_attempts: 5,
      lockout_duration_minutes: 15,
      require_mfa_for_admins: false,
      allow_student_self_registration: false,
      allow_parent_self_registration: false,
      provisioning_verified: true,
      activation_ready: true
    };

    const platformPrincipal = buildPlatformPrincipal(TENANT_A);

    const pool = createSiratMockPool({
      configByInstance: {
        // INST_A1 has an onboarded instance-bound first admin + Google SSO enabled WITHOUT credentials
        [INST_A1]: {
          ...baseCfg,
          application_instance_id: INST_A1,
          enabled_methods: ['email_password', 'google_sso'],
          google_sso_enabled: true,
          first_admin_user_id: ADMIN_A1,
          first_admin_onboarded_at: new Date().toISOString()
        },
        // INST_A2 is under the SAME TENANT_A but has NO onboarded first admin and NO ownership mirror
        [INST_A2]: {
          ...baseCfg,
          application_instance_id: INST_A2,
          enabled_methods: ['email_password'],
          first_admin_user_id: null,
          first_admin_onboarded_at: null
        }
      },
      activeAdmins: [{ tenant_id: TENANT_A, user_id: ADMIN_A1 }],
      mirrorsByInstance: {
        [INST_A1]: {
          tenant_id: TENANT_A,
          application_instance_id: INST_A1,
          verification_status: 'verified',
          authorisation_status: 'authorised',
          activation_state: 'active_verified'
        },
        [INST_A2]: null // Missing mirror must FAIL CLOSED
      }
    });

    const sirat = new SiratAuthService({ pool });

    // 1. INST_A1 fails readiness because google_sso is enabled without GOOGLE_OIDC_CLIENT_ID
    const reportA1 = await sirat.evaluateSiratActivationReadiness({
      platformPrincipal,
      tenantId: TENANT_A,
      applicationInstanceId: INST_A1
    });
    assert.equal(reportA1.ready, false);
    assert.equal(reportA1.firstAdminInstanceBound, true);
    const googleStage = (reportA1.providerReadiness ?? []).find(p => p.method === 'google_sso');
    assert.ok(googleStage);
    assert.equal(googleStage.credentialsAvailable, false);
    assert.equal(googleStage.productionVerified, false);
    assert.ok(reportA1.blockingReasons.includes('SIRAT_PROVIDER_NOT_READY'));

    // 2. INST_A2 MUST FAIL CLOSED:
    //    - ADMIN_A1 from INST_A1 does NOT satisfy INST_A2's first-admin requirement
    //    - Missing ownership mirror fails closed with CENTRAL_IAM_OWNERSHIP_MIRROR_MISSING
    const reportA2 = await sirat.evaluateSiratActivationReadiness({
      platformPrincipal,
      tenantId: TENANT_A,
      applicationInstanceId: INST_A2
    });
    assert.equal(reportA2.ready, false);
    assert.equal(reportA2.firstAdminInstanceBound, false);
    assert.ok(reportA2.blockingReasons.includes('FIRST_ADMIN_NOT_ACTIVE'));
    assert.ok(reportA2.blockingReasons.includes('CENTRAL_IAM_OWNERSHIP_MIRROR_MISSING'));
  } finally {
    if (prevGoogleClient !== undefined) process.env.GOOGLE_OIDC_CLIENT_ID = prevGoogleClient;
    if (prevSecret !== undefined) process.env.CONTROL_PLANE_SECRET = prevSecret;
    else delete process.env.CONTROL_PLANE_SECRET;
  }
});

// =============================================================================
// 12.4 INDEPENDENT TEACHER'S SUITE (NAMING, DURABILITY, EMAIL OTP, SERVER-SIDE PAYMENT)
// =============================================================================

test('12.4 Independent Teacher Suite enforces naming boundary, durable restart survival, fail-closed prod store, email OTP, and server-side payment verification', async () => {
  // Naming & boundary check: Teacher's Suite does NOT own School-Instance F0
  assert.equal(TeacherSuiteIndividualIdentityService, F0TeacherIdentityService);
  assert.equal(TEACHERS_SUITE_IDENTITY_BOUNDARY, 'independent_teachers_suite_individual_access');

  // Production fail-closed when PG17 durableStore is missing
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(
      () => new F0TeacherIdentityService({ signingSecret: 'prod-test-secret-32-characters-minimum' }),
      (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_DURABLE_STORE_REQUIRED'
    );
  } finally {
    process.env.NODE_ENV = prevEnv;
  }

  // Durable store shared across two service instances (simulating container restart)
  const sharedDurableStore = new InMemoryTeachersSuiteDurableStore();

  const paymentLedger = new Map<
    string,
    {
      status: 'succeeded' | 'failed' | 'refunded';
      amountPaidNgn: number;
      planCode: 'TEACHERS_SUITE_TERM' | 'TEACHERS_SUITE_ACADEMIC_SESSION';
      payerCsuid: string;
      payerEmail: string;
    }
  >();

  const paymentPort: TeacherSuitePaymentVerificationPort = {
    async verifyPaymentTransaction({ paymentReference, expectedPlanCode }) {
      const entry = paymentLedger.get(paymentReference);
      if (!entry) {
        return {
          verified: false,
          provider: 'paystack',
          paymentReference,
          providerTransactionId: 'ps_not_found',
          status: 'failed',
          amountPaidNgn: 0,
          currency: 'NGN',
          productCode: 'TEACHERS_SUITE_INDIVIDUAL',
          planCode: expectedPlanCode,
          payerCsuid: '',
          payerEmail: null,
          verifiedAt: new Date().toISOString()
        };
      }
      return {
        verified: entry.status === 'succeeded',
        provider: 'paystack',
        paymentReference,
        providerTransactionId: `ps_${paymentReference}`,
        status: entry.status,
        amountPaidNgn: entry.amountPaidNgn,
        currency: 'NGN',
        productCode: 'TEACHERS_SUITE_INDIVIDUAL',
        planCode: entry.planCode,
        payerCsuid: entry.payerCsuid,
        payerEmail: entry.payerEmail,
        verifiedAt: new Date().toISOString()
      };
    }
  };

  const svc1 = new TeacherSuiteIndividualIdentityService({
    signingSecret: 'durable-restart-signing-secret-32chars-minimum',
    durableStore: sharedDurableStore,
    paymentVerificationPort: paymentPort
  });
  assert.equal(svc1.ownsSchoolInstanceF0, false);
  assert.equal(svc1.identityBoundary, 'independent_teachers_suite_individual_access');

  // 1. Register independently without any school — email starts UNVERIFIED
  const teacherA = svc1.registerCsuid({
    email: 'ada.okonkwo@educators.ng',
    fullName: 'Ada Okonkwo',
    password: 'StrongPassword#2026!'
  });
  assert.equal(teacherA.emailVerified, false);

  const teacherB = svc1.registerCsuid({
    email: 'chidi.eze@educators.ng',
    fullName: 'Chidi Eze',
    password: 'StrongPassword#2026!'
  });

  // 2. Email OTP lifecycle: wrong code fails, valid code verifies, replay fails
  const otp = svc1.issueEmailVerificationOtp({ csuid: teacherA.csuid });
  assert.throws(
    () =>
      svc1.verifyEmailWithOtp({
        csuid: teacherA.csuid,
        challengeId: otp.challengeId,
        otpCode: '000000'
      }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_EMAIL_VERIFICATION_FAILED'
  );
  const verifiedA = svc1.verifyEmailWithOtp({
    csuid: teacherA.csuid,
    challengeId: otp.challengeId,
    otpCode: otp.otpCode
  });
  assert.equal(verifiedA.emailVerified, true);
  assert.equal(verifiedA.emailVerificationMethod, 'email_otp');
  assert.throws(
    () =>
      svc1.verifyEmailWithOtp({
        csuid: teacherA.csuid,
        challengeId: otp.challengeId,
        otpCode: otp.otpCode
      }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_EMAIL_VERIFICATION_FAILED'
  );

  // 3. Server-side payment verification: underpayment rejected, valid payment activates, idempotent replay succeeds, cross-account replay rejected
  svc1.registerTeacherSuiteWorkspace({ csuid: teacherA.csuid });
  svc1.registerTeacherSuiteWorkspace({ csuid: teacherB.csuid });

  paymentLedger.set('PAY-UNDERPAID', {
    status: 'succeeded',
    amountPaidNgn: 5000,
    planCode: 'TEACHERS_SUITE_TERM',
    payerCsuid: teacherA.csuid,
    payerEmail: teacherA.email
  });
  await assert.rejects(
    () =>
      svc1.verifyAndActivateSubscriptionFromProvider({
        ownerCsuid: teacherA.csuid,
        billingCycle: 'term_4_months',
        paymentReference: 'PAY-UNDERPAID'
      }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_PAYMENT_VERIFICATION_FAILED'
  );

  paymentLedger.set('PAY-VALID-001', {
    status: 'succeeded',
    amountPaidNgn: 13000,
    planCode: 'TEACHERS_SUITE_TERM',
    payerCsuid: teacherA.csuid,
    payerEmail: teacherA.email
  });
  const firstAct = await svc1.verifyAndActivateSubscriptionFromProvider({
    ownerCsuid: teacherA.csuid,
    billingCycle: 'term_4_months',
    paymentReference: 'PAY-VALID-001'
  });
  assert.equal(firstAct.idempotentReplay, false);
  assert.equal(firstAct.subscription.status, 'active');

  // Same owner idempotent replay succeeds cleanly without creating duplicate subscriptions
  const replayAct = await svc1.verifyAndActivateSubscriptionFromProvider({
    ownerCsuid: teacherA.csuid,
    billingCycle: 'term_4_months',
    paymentReference: 'PAY-VALID-001'
  });
  assert.equal(replayAct.idempotentReplay, true);
  assert.equal(replayAct.subscription.subscriptionId, firstAct.subscription.subscriptionId);

  // Cross-account replay by Teacher B fails closed with 409
  await assert.rejects(
    () =>
      svc1.verifyAndActivateSubscriptionFromProvider({
        ownerCsuid: teacherB.csuid,
        billingCycle: 'term_4_months',
        paymentReference: 'PAY-VALID-001'
      }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_PAYMENT_REFERENCE_REPLAYED'
  );

  // 4. Flush to durable store, create a brand-new service instance (restart), and hydrate!
  await svc1.flushToDurableStore();
  const svc2 = new TeacherSuiteIndividualIdentityService({
    signingSecret: 'durable-restart-signing-secret-32chars-minimum',
    durableStore: sharedDurableStore,
    paymentVerificationPort: paymentPort
  });
  await svc2.hydrateFromDurableStore();

  const restoredA = svc2.getIdentityByCsuid(teacherA.csuid);
  assert.ok(restoredA);
  assert.equal(restoredA.emailVerified, true);
  assert.equal(svc2.evaluateSubscriptionEntitlement(teacherA.csuid).entitlement.status, 'active');

  // 5. Refund / chargeback revokes entitlement while preserving personal workspace ownership
  const refundResult = await svc2.processPaymentReversalOrRefund({
    paymentReference: 'PAY-VALID-001',
    eventType: 'refunded',
    reason: 'Bank chargeback settled',
    actorId: 'psp_webhook_verifier'
  });
  assert.equal(refundResult.paymentVerification.status, 'refunded');
  assert.equal(refundResult.subscription?.status, 'suspended');
  const postRefundEntitlement = svc2.evaluateSubscriptionEntitlement(teacherA.csuid).entitlement;
  assert.equal(postRefundEntitlement.canGenerateAiContent, false);
  assert.equal(postRefundEntitlement.canCreateOrEditDocuments, false);
  assert.equal(postRefundEntitlement.canEnterWorkspace, false);
  assert.equal(svc2.getIdentityByCsuid(teacherA.csuid)?.csuid, teacherA.csuid);
  assert.ok(postRefundEntitlement.workspaceId);
});

// =============================================================================
// 12.5 TEACHER'S SUITE <-> PROVISIONED SCHOOL-INSTANCE INTEGRATION & F18 BRIDGE
// =============================================================================

test('12.5 School integration enforces authoritative discovery, SIRAT affiliation, multi-school isolation, F18 entitlement, authenticated student tokens, and outage resilience', async () => {
  const tokenSecret = 'school-f18-bridge-hmac-signing-secret-32chars-min';
  const schoolRegistry = new InMemoryAuthoritativeSchoolRegistry();

  const schoolA: VerifiedProvisionedSchoolInstance = {
    tenantId: 'tenant-greenfield',
    schoolId: 'school-greenfield',
    applicationInstanceId: 'inst-greenfield-01',
    schoolName: 'Greenfield International Academy',
    domain: 'greenfield.curriculumflow.com.ng',
    status: 'active',
    f0FoundationVerified: true,
    f18Provisioned: true,
    f18Status: 'active',
    oidcAudience: DEFAULT_F18_BRIDGE_AUDIENCE,
    expectedTokenIssuer: 'https://greenfield.curriculumflow.com.ng'
  };

  const schoolBNoF18: VerifiedProvisionedSchoolInstance = {
    tenantId: 'tenant-oakridge',
    schoolId: 'school-oakridge',
    applicationInstanceId: 'inst-oakridge-01',
    schoolName: 'Oakridge Model College',
    domain: 'oakridge.curriculumflow.com.ng',
    status: 'active',
    f0FoundationVerified: true,
    f18Provisioned: false,
    f18Status: 'not_provisioned',
    oidcAudience: DEFAULT_F18_BRIDGE_AUDIENCE,
    expectedTokenIssuer: 'https://oakridge.curriculumflow.com.ng'
  };

  schoolRegistry.registerSchool(schoolA, ['GREENFIELD-2026']);
  schoolRegistry.registerSchool(schoolBNoF18, ['OAKRIDGE-2026']);

  let simulateSchoolOutage = false;

  const runtime = createTeachersSuiteRuntime({
    signingSecret: 'integration-test-f0-signing-secret-32chars-minimum',
    schoolRegistry,
    siratBridge: {
      verifyEducatorSchoolAuthorization({ school, invitationCode, action }) {
        if (action === 'link_affiliation' && invitationCode !== 'INV-VERIFIED-OK') {
          return {
            authorized: false,
            invitationVerified: false,
            siratMembershipActive: false,
            roleInSchool: null,
            authorizationReference: null,
            reasonCode: 'SIRAT_INVITATION_INVALID',
            reasonMessage: 'School invitation code was not issued or approved by school admin.'
          };
        }
        return {
          authorized: true,
          invitationVerified: true,
          siratMembershipActive: true,
          roleInSchool: 'senior_teacher',
          authorizationReference: `SIRAT-AUTH-${school.applicationInstanceId}`,
          reasonCode: 'SIRAT_AUTHORIZED'
        };
      }
    },
    studentTokenVerifier: new HmacSchoolServiceIdentityVerifier({
      signingSecret: tokenSecret,
      expectedAudience: DEFAULT_F18_BRIDGE_AUDIENCE,
      enforceSingleUseJti: true
    }),
    f18DeliveryPort: {
      async deliverF18Publication() {
        if (simulateSchoolOutage) {
          throw new Error('ECONNREFUSED_SCHOOL_INSTANCE');
        }
        return { delivered: true, remoteReference: 'remote-f18-001' };
      }
    },
    paymentVerificationPort: {
      async verifyPaymentTransaction({ paymentReference, expectedPayerCsuid, expectedPlanCode }) {
        return {
          verified: paymentReference === 'PAY-INTEG-001',
          provider: 'paystack',
          paymentReference,
          providerTransactionId: 'ps_integ_001',
          status: paymentReference === 'PAY-INTEG-001' ? 'succeeded' : 'failed',
          amountPaidNgn: 13000,
          currency: 'NGN',
          productCode: 'TEACHERS_SUITE_INDIVIDUAL',
          planCode: expectedPlanCode,
          payerCsuid: expectedPayerCsuid,
          payerEmail: 'teacher.bridge@educators.ng',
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
    // Register & activate teacher subscription
    const regRes = await fetch(`${baseUrl}/api/v1/teachers-suite/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'teacher.bridge@educators.ng',
        fullName: 'Mr. Tunde Balogun',
        password: 'BridgeTeacherPass#2026!'
      })
    });
    assert.equal(regRes.status, 201);
    const { sessionToken, identity } = (await regRes.json()) as {
      sessionToken: string;
      identity: { csuid: string };
    };

    const actRes = await fetch(`${baseUrl}/api/v1/teachers-suite/subscriptions/activate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionToken}`
      },
      body: JSON.stringify({
        billingCycle: 'term_4_months',
        paymentReference: 'PAY-INTEG-001'
      })
    });
    assert.equal(actRes.status, 201);

    // 1. Browser-invented school identifier fails closed (404)
    const fakeLinkRes = await fetch(`${baseUrl}/api/v1/teachers-suite/affiliations/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify({
        applicationInstanceId: 'inst-browser-invented-fake',
        tenantId: 'tenant-invented',
        schoolName: 'Fake Invented Academy',
        invitationCode: 'INV-VERIFIED-OK',
        teacherConsented: true
      })
    });
    assert.equal(fakeLinkRes.status, 404);

    // 2. Missing teacher consent fails closed (400)
    const noConsentRes = await fetch(`${baseUrl}/api/v1/teachers-suite/affiliations/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify({
        schoolLookupCode: 'GREENFIELD-2026',
        invitationCode: 'INV-VERIFIED-OK',
        teacherConsented: false
      })
    });
    assert.equal(noConsentRes.status, 400);

    // 3. Link both School A (F18 active) and School B (F18 not provisioned) with verified consent & invitation
    const linkARes = await fetch(`${baseUrl}/api/v1/teachers-suite/affiliations/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify({
        schoolLookupCode: 'GREENFIELD-2026',
        invitationCode: 'INV-VERIFIED-OK',
        teacherConsented: true
      })
    });
    assert.equal(linkARes.status, 201);

    const linkBRes = await fetch(`${baseUrl}/api/v1/teachers-suite/affiliations/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify({
        schoolLookupCode: 'OAKRIDGE-2026',
        invitationCode: 'INV-VERIFIED-OK',
        teacherConsented: true
      })
    });
    assert.equal(linkBRes.status, 201);

    // 4. Create & approve an F16 lecture note in personal workspace
    const { lectureNote } = await runtime.contentService.generateF16LectureNote(sessionToken, {
      filter: { subject: 'Mathematics', classGrade: 'Primary 5', topic: 'Fractions' }
    });
    runtime.contentService.approveF16LectureNote(sessionToken, lectureNote.id);

    // 5. F18 Entitlement separation: active Teacher's Suite subscription CANNOT publish to School B without F18
    const deniedNoF18 = await fetch(`${baseUrl}/api/v1/teachers-suite/f18/publications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify({
        lectureNoteId: lectureNote.id,
        applicationInstanceId: schoolBNoF18.applicationInstanceId,
        academicSession: '2025/2026',
        term: 'Second Term',
        classGrade: 'Primary 5'
      })
    });
    assert.equal(deniedNoF18.status, 403);
    const deniedNoF18Body = (await deniedNoF18.json()) as { code: string };
    assert.equal(deniedNoF18Body.code, 'F18_SCHOOL_ENTITLEMENT_REQUIRED');

    // 6. Publish F18 to School A (succeeds with full provenance, personalWorkspaceExposed: false)
    const pubARes = await fetch(`${baseUrl}/api/v1/teachers-suite/f18/publications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify({
        lectureNoteId: lectureNote.id,
        applicationInstanceId: schoolA.applicationInstanceId,
        academicSession: '2025/2026',
        term: 'Second Term',
        classGrade: 'Primary 5'
      })
    });
    assert.equal(pubARes.status, 201);
    const pubABody = (await pubARes.json()) as {
      publication: { publicationId: string };
      provenance: {
        sourceOrigin: string;
        targetOrigin: string;
        ownerCsuid: string;
        personalWorkspaceExposed: boolean;
      };
      deliveryStatus: string;
    };
    assert.equal(pubABody.deliveryStatus, 'delivered');
    assert.equal(pubABody.provenance.sourceOrigin, 'independent_personal');
    assert.equal(pubABody.provenance.targetOrigin, 'school_instance');
    assert.equal(pubABody.provenance.ownerCsuid, identity.csuid);
    assert.equal(pubABody.provenance.personalWorkspaceExposed, false);

    // 7. Authenticated school-mediated student access (raw query params rejected; valid signed token allowed; replay & wrong class rejected)
    const nowSec = Math.floor(Date.now() / 1000);
    const validStudentToken = createSignedSchoolStudentAccessToken(
      {
        iss: schoolA.expectedTokenIssuer,
        aud: DEFAULT_F18_BRIDGE_AUDIENCE,
        jti: 'jti-valid-student-001',
        iat: nowSec - 5,
        exp: nowSec + 300,
        studentId: 'stu-001',
        tenantId: schoolA.tenantId,
        schoolId: schoolA.schoolId,
        applicationInstanceId: schoolA.applicationInstanceId,
        classGrade: 'Primary 5',
        academicSession: '2025/2026',
        enrollmentActive: true,
        schoolServiceIdentity: 'school-runtime-greenfield@curious-subject-477114-e4.iam.gserviceaccount.com'
      },
      tokenSecret
    );

    const stuOkRes = await fetch(`${baseUrl}/api/v1/f18/student/library`, {
      headers: { Authorization: `Bearer ${validStudentToken}` }
    });
    assert.equal(stuOkRes.status, 200);
    const stuOkBody = (await stuOkRes.json()) as { publications: Array<{ publicationId: string }> };
    assert.equal(stuOkBody.publications.length, 1);
    assert.equal(stuOkBody.publications[0].publicationId, pubABody.publication.publicationId);

    // Replay of same single-use JTI fails closed with 401
    const replayStuRes = await fetch(`${baseUrl}/api/v1/f18/student/library`, {
      headers: { Authorization: `Bearer ${validStudentToken}` }
    });
    assert.equal(replayStuRes.status, 401);

    // Wrong class student token is denied access to the specific publication
    const wrongClassToken = createSignedSchoolStudentAccessToken(
      {
        iss: schoolA.expectedTokenIssuer,
        aud: DEFAULT_F18_BRIDGE_AUDIENCE,
        jti: 'jti-wrong-class-002',
        iat: nowSec - 5,
        exp: nowSec + 300,
        studentId: 'stu-wrong-class',
        tenantId: schoolA.tenantId,
        schoolId: schoolA.schoolId,
        applicationInstanceId: schoolA.applicationInstanceId,
        classGrade: 'Primary 6',
        academicSession: '2025/2026',
        enrollmentActive: true,
        schoolServiceIdentity: 'school-runtime-greenfield@curious-subject-477114-e4.iam.gserviceaccount.com'
      },
      tokenSecret
    );
    const wrongClassRes = await fetch(
      `${baseUrl}/api/v1/f18/student/publications/${pubABody.publication.publicationId}`,
      { headers: { Authorization: `Bearer ${wrongClassToken}` } }
    );
    assert.equal(wrongClassRes.status, 403);

    // 8. Outage resilience: downstream school failure queues delivery without losing personal workspace
    simulateSchoolOutage = true;
    const outageReceipt = await runtime.schoolIntegration.publishF18ToProvisionedSchool(sessionToken, {
      lectureNoteId: lectureNote.id,
      applicationInstanceId: schoolA.applicationInstanceId,
      academicSession: '2025/2026',
      term: 'Second Term',
      classGrade: 'Primary 5'
    });
    assert.equal(outageReceipt.deliveryStatus, 'queued_school_unavailable');
    assert.equal(outageReceipt.personalWorkspacePreserved, true);
    assert.equal(runtime.schoolIntegration.listPendingOutageDeliveries(identity.csuid).length, 1);
    simulateSchoolOutage = false;

    // 9. Isolated revocation of School A withdraws School A's F18 publications while preserving personal workspace & School B
    const revokeRes = await fetch(`${baseUrl}/api/v1/teachers-suite/affiliations/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify({
        tenantId: schoolA.tenantId,
        schoolId: schoolA.schoolId,
        applicationInstanceId: schoolA.applicationInstanceId,
        reason: 'Educator departed School A'
      })
    });
    assert.equal(revokeRes.status, 200);
    const revokeBody = (await revokeRes.json()) as {
      revokedPublicationIds: string[];
      personalWorkspacePreserved: boolean;
    };
    assert.equal(revokeBody.personalWorkspacePreserved, true);
    assert.ok(revokeBody.revokedPublicationIds.length >= 1);

    // Personal workspace & School B affiliation remain intact
    const me = runtime.f0Identity.verifyExclusiveOwnerAccess({ sessionToken });
    assert.equal(me.csuid, identity.csuid);
    assert.equal(
      me.schoolAffiliations.find(a => a.applicationInstanceId === schoolA.applicationInstanceId)?.status,
      'revoked'
    );
    assert.equal(
      me.schoolAffiliations.find(a => a.applicationInstanceId === schoolBNoF18.applicationInstanceId)?.status,
      'active'
    );
    assert.equal(runtime.contentService.listF16LectureNotes(sessionToken).length, 1);

    // Student at School A no longer sees revoked publication
    const postRevokeStudentToken = createSignedSchoolStudentAccessToken(
      {
        iss: schoolA.expectedTokenIssuer,
        aud: DEFAULT_F18_BRIDGE_AUDIENCE,
        jti: 'jti-post-revoke-003',
        iat: nowSec - 5,
        exp: nowSec + 300,
        studentId: 'stu-001',
        tenantId: schoolA.tenantId,
        schoolId: schoolA.schoolId,
        applicationInstanceId: schoolA.applicationInstanceId,
        classGrade: 'Primary 5',
        academicSession: '2025/2026',
        enrollmentActive: true,
        schoolServiceIdentity: 'school-runtime-greenfield@curious-subject-477114-e4.iam.gserviceaccount.com'
      },
      tokenSecret
    );
    const postRevokeLib = await runtime.schoolIntegration.listAuthorizedStudentLibrary(postRevokeStudentToken);
    assert.equal(postRevokeLib.length, 0);

    // Suspended school blocks student access immediately
    schoolRegistry.updateSchool(schoolA.applicationInstanceId, { status: 'suspended' });
    const suspendedToken = createSignedSchoolStudentAccessToken(
      {
        iss: schoolA.expectedTokenIssuer,
        aud: DEFAULT_F18_BRIDGE_AUDIENCE,
        jti: 'jti-suspended-004',
        iat: nowSec - 5,
        exp: nowSec + 300,
        studentId: 'stu-001',
        tenantId: schoolA.tenantId,
        schoolId: schoolA.schoolId,
        applicationInstanceId: schoolA.applicationInstanceId,
        classGrade: 'Primary 5',
        academicSession: '2025/2026',
        enrollmentActive: true,
        schoolServiceIdentity: 'school-runtime-greenfield@curious-subject-477114-e4.iam.gserviceaccount.com'
      },
      tokenSecret
    );
    await assert.rejects(
      () => runtime.schoolIntegration.listAuthorizedStudentLibrary(suspendedToken),
      (err: unknown) => err instanceof SchoolIntegrationError && err.code === 'SCHOOL_INSTANCE_NOT_ACTIVE'
    );
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

// =============================================================================
// 12.6 DATABASE & SECURITY ISOLATION (PG17 FORCED RLS + TRANSACTION-SCOPED SET LOCAL)
// =============================================================================

test('12.6 Teacher Suite PG17 migration 002 enforces Forced RLS, REVOKE PUBLIC, SET LOCAL context, and zero central Supabase coupling', async () => {
  const mig002Path = path.join(
    process.cwd(),
    'src',
    'db',
    'teachers-suite-migrations',
    '002_teachers_suite_durable_identity_and_integration.sql'
  );
  const sql = fs.readFileSync(mig002Path, 'utf8');

  assert.match(sql, /ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /FORCE ROW LEVEL SECURITY/i);
  assert.match(sql, /REVOKE ALL ON TABLE teachers_suite\.%I FROM PUBLIC/i);
  assert.match(sql, /teachers_suite\.current_owner_csuid\(\)/i);
  assert.match(sql, /teachers_suite\.prevent_owner_csuid_change\(\)/i);
  assert.match(sql, /teachers_suite\.prevent_append_only_mutation\(\)/i);
  assert.doesNotMatch(sql, /\b(?:production|control_plane|billing|attendance)\./i);

  // Verify transaction-scoped SET LOCAL app.current_csuid helper never leaks across pooled connections
  const executedSql: Array<{ text: string; params: unknown[] }> = [];
  const fakePool = {
    async query() {
      return { rows: [], rowCount: 0 };
    },
    async connect() {
      return {
        async query(text: string, params: unknown[] = []) {
          executedSql.push({ text, params });
          return { rows: [], rowCount: 0 };
        },
        release() {
          // no-op
        }
      };
    },
    async end() {
      // no-op
    },
    on() {
      // no-op
    }
  };

  await withTeacherOwnerTransaction(fakePool as unknown as DatabasePool, 'csuid_owner_isolation_01', async client => {
    await client.query('SELECT 1');
  });

  assert.equal(executedSql[0]?.text, 'BEGIN');
  assert.match(executedSql[1]?.text || '', /set_config\('app\.current_csuid', \$1, true\)/);
  assert.deepEqual(executedSql[1]?.params, ['csuid_owner_isolation_01']);
  assert.equal(executedSql[executedSql.length - 1]?.text, 'COMMIT');
});

// =============================================================================
// 12.7 GOOGLE CLOUD BUILD CI/CD AUTHORITY & GOVERNANCE
// =============================================================================

test('12.7 Google Cloud Build is sole CI/CD authority, executes IndependentTeachersSuiteAuthOnFlow.test.tsx, enforces @sha256: digests, and preserves standalone human approval', () => {
  const cicdAudit = auditCicdAuthority(process.cwd());
  assert.equal(cicdAudit.passed, true);
  assert.equal(cicdAudit.soleCiCdAuthority, 'GOOGLE_CLOUD_BUILD');
  assert.equal(cicdAudit.githubWorkflowFilesFound.length, 0);

  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  assert.match(pkg.scripts['test:teachers-suite'] || '', /IndependentTeachersSuiteAuthOnFlow\.test\.tsx/);
  assert.match(pkg.scripts.test || '', /IndependentTeachersSuiteAuthOnFlow\.test\.tsx/);

  const deployTsYaml = fs.readFileSync(
    path.join(process.cwd(), 'deploy/cloud-build/deploy-teachers-suite.cloudbuild.yaml'),
    'utf8'
  );
  assert.match(deployTsYaml, /_REPOSITORY:\s*curriculum-registry/);
  assert.match(deployTsYaml, /curriculum-ci-deployer@curious-subject-477114-e4\.iam\.gserviceaccount\.com/);
  assert.match(deployTsYaml, /IndependentTeachersSuiteAuthOnFlow\.test\.tsx/);
  assert.match(deployTsYaml, /remediationAcceptance\.test\.ts/);
  assert.match(deployTsYaml, /@sha256:/);
  assert.doesNotMatch(deployTsYaml, /--image\s+\S+:latest\b/);

  const valYaml = fs.readFileSync(
    path.join(process.cwd(), 'deploy/cloud-build/validation.cloudbuild.yaml'),
    'utf8'
  );
  assert.match(valYaml, /IndependentTeachersSuiteAuthOnFlow\.test\.tsx/);
  assert.match(valYaml, /server\/teachersSuite\/\*\.test\.ts/);
  assert.match(valYaml, /server\/remediationAcceptance\.test\.ts/);

  const privTriggersYaml = fs.readFileSync(
    path.join(process.cwd(), 'deploy/cloud-build/privileged-execution-triggers.yaml'),
    'utf8'
  );
  assert.match(privTriggersYaml, /name:\s*curriculum-csiime-governed-execution[\s\S]*?approvalRequired:\s*true/);
});
