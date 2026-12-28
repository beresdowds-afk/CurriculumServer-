import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CsIamError,
  CsIamIdentityService,
  isValidCsuidFormat,
  redactSensitiveIdentityText
} from './csIamIdentityService';
import { ScmeOperationalAuditBackend } from './scmeAuditSink';
import { F0TeacherIdentityService, F0TeacherAccessError } from '../teachersSuite/f0TeacherIdentityService';
import { evaluateF0CommissioningEvidence } from '../authorization/f0ScmeSecurityBoundary';

function createTestCsIam(initialNowMs = Date.UTC(2026, 11, 28, 9, 0, 0)) {
  let nowMs = initialNowMs;
  const auditBackend = new ScmeOperationalAuditBackend();
  const service = new CsIamIdentityService({
    signingSecret: 'test-cs-iam-signing-secret-must-be-32-chars-minimum-ok',
    auditBackend,
    nowFn: () => nowMs
  });
  return {
    service,
    auditBackend,
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
    getNowMs: () => nowMs
  };
}

// ---------------------------------------------------------------------------
// 16.1 Universal Identity (CSUID Lifecycle, Immutability, Collision, Linking)
// ---------------------------------------------------------------------------

test('16.1 CSUID is opaque, immutable across profile/email updates, rejects collisions and machine accounts', () => {
  const { service } = createTestCsIam();

  const human = service.registerHumanIdentity({
    fullName: 'Adaeze Okonkwo',
    email: 'adaeze@example.edu.ng',
    emailVerified: true
  });
  assert.ok(isValidCsuidFormat(human.csuid));
  assert.equal(human.subjectKind, 'human');
  assert.equal(human.assuranceLevel, 'contact_verified');
  assert.ok(!human.csuid.includes('adaeze'), 'CSUID must be non-semantic');

  // Name & secondary verified email change preserve the exact same CSUID
  const updated = service.updatePersonalProfile(human.csuid, { fullName: 'Dr. Adaeze Okonkwo-Nwosu' });
  assert.equal(updated.csuid, human.csuid);
  const withSecondEmail = service.associateVerifiedEmail({
    csuid: human.csuid,
    email: 'adaeze.personal@example.com',
    verificationMethod: 'verified_oidc_google',
    proofReference: 'oidc_sub_12345',
    setAsPrimary: true
  });
  assert.equal(withSecondEmail.csuid, human.csuid);
  assert.equal(withSecondEmail.verifiedEmails.length, 2);
  assert.equal(service.resolveByVerifiedEmail('adaeze@example.edu.ng')?.csuid, human.csuid);
  assert.equal(service.resolveByVerifiedEmail('adaeze.personal@example.com')?.csuid, human.csuid);

  // Attempt to mutate CSUID is rejected
  assert.throws(
    () => service.updatePersonalProfile(human.csuid, { csuid: 'csuid_00000000000000000000000000000000' }),
    (err: unknown) => err instanceof CsIamError && err.code === 'CSIAM_CSUID_IMMUTABLE'
  );

  // Duplicate verified email does NOT auto-merge
  assert.throws(
    () =>
      service.registerHumanIdentity({
        fullName: 'Impostor User',
        email: 'adaeze@example.edu.ng',
        emailVerified: true
      }),
    (err: unknown) => err instanceof CsIamError && err.code === 'CSIAM_DUPLICATE_VERIFIED_EMAIL'
  );

  // Machine/service-account identities are strictly rejected from human CSUID registry
  assert.throws(
    () =>
      service.registerHumanIdentity({
        fullName: 'SCME Runner',
        email: 'curriculum-scme@curious-subject.iam.gserviceaccount.com',
        emailVerified: true
      }),
    (err: unknown) => err instanceof CsIamError && err.code === 'CSIAM_MACHINE_IDENTITY_REJECTED'
  );
  assert.throws(
    () => service.registerHumanIdentity({ fullName: 'Workload', subjectKind: 'service_account' }),
    (err: unknown) => err instanceof CsIamError && err.code === 'CSIAM_MACHINE_IDENTITY_REJECTED'
  );
});

test('16.1 Account linking requires valid single-use proof-of-control token and blocks replay', () => {
  const { service } = createTestCsIam();
  const user = service.registerHumanIdentity({
    fullName: 'Chidi Eze',
    email: 'chidi@school.edu.ng',
    emailVerified: true
  });

  // Missing proof token denied
  assert.throws(
    () =>
      service.linkDomainAccountWithProof({
        csuid: user.csuid,
        domainType: 'curriculum_flow_school',
        domainObjectId: 'f0_user_1',
        tenantId: 'tenant_a',
        linkToken: 'not-a-valid-token',
        actorSubjectId: user.csuid
      }),
    (err: unknown) => err instanceof CsIamError && err.code === 'CSIAM_LINK_VERIFICATION_REQUIRED'
  );

  // Valid single-use proof token succeeds
  const { linkToken } = service.issueVerifiedLinkProofToken({
    csuid: user.csuid,
    domainType: 'curriculum_flow_school',
    domainObjectId: 'f0_user_1',
    tenantId: 'tenant_a'
  });
  const link = service.linkDomainAccountWithProof({
    csuid: user.csuid,
    domainType: 'curriculum_flow_school',
    domainObjectId: 'f0_user_1',
    tenantId: 'tenant_a',
    roleCode: 'teacher',
    linkToken,
    actorSubjectId: user.csuid
  });
  assert.equal(link.csuid, user.csuid);
  assert.equal(link.status, 'active');

  // Reusing the same token is rejected
  assert.throws(
    () =>
      service.linkDomainAccountWithProof({
        csuid: user.csuid,
        domainType: 'curriculum_flow_school',
        domainObjectId: 'f0_user_1',
        tenantId: 'tenant_a',
        linkToken,
        actorSubjectId: user.csuid
      }),
    (err: unknown) => err instanceof CsIamError && err.code === 'CSIAM_LINK_TOKEN_REUSED'
  );
});

// ---------------------------------------------------------------------------
// 16.2 Multi-School Memberships Under One CSUID
// ---------------------------------------------------------------------------

test('16.2 Multi-school user stays tenant-isolated; revoking School A preserves School B and CSUID', () => {
  const { service } = createTestCsIam();
  const user = service.registerHumanIdentity({
    fullName: 'Ngozi Bello',
    email: 'ngozi@schools.ng',
    emailVerified: true
  });

  const tokA = service.issueVerifiedLinkProofToken({
    csuid: user.csuid,
    domainType: 'curriculum_flow_school',
    domainObjectId: 'f0_school_a',
    tenantId: 'tenant_a'
  });
  service.linkDomainAccountWithProof({
    csuid: user.csuid,
    domainType: 'curriculum_flow_school',
    domainObjectId: 'f0_school_a',
    tenantId: 'tenant_a',
    roleCode: 'teacher',
    linkToken: tokA.linkToken,
    actorSubjectId: user.csuid
  });

  const tokB = service.issueVerifiedLinkProofToken({
    csuid: user.csuid,
    domainType: 'curriculum_flow_school',
    domainObjectId: 'f0_school_b',
    tenantId: 'tenant_b'
  });
  service.linkDomainAccountWithProof({
    csuid: user.csuid,
    domainType: 'curriculum_flow_school',
    domainObjectId: 'f0_school_b',
    tenantId: 'tenant_b',
    roleCode: 'principal',
    linkToken: tokB.linkToken,
    actorSubjectId: user.csuid
  });

  // Teacher in School A cannot access School B resources
  const crossTenant = service.evaluateAuthorization({
    subjectId: user.csuid,
    principalKind: 'human_teacher',
    audience: 'curriculum_flow_school_api',
    action: 'students.read',
    resourceType: 'school_record',
    resourceId: 'rec_b_1',
    resourceTenantId: 'tenant_b',
    resourceSchoolId: 'school_b',
    resourceOwnerCsuid: null,
    callerTenantId: 'tenant_a',
    callerSchoolId: 'school_a',
    callerHasActiveMembership: true,
    callerMfaVerified: false,
    callerAssuranceLevel: 'contact_verified'
  });
  assert.equal(crossTenant.allowed, false);
  assert.equal(crossTenant.reasonCode, 'CROSS_TENANT_SCHOOL_ACCESS_DENIED');

  // Revoke School A only — School B and CSUID stay active
  service.revokeDomainLink({
    csuid: user.csuid,
    domainType: 'curriculum_flow_school',
    tenantId: 'tenant_a',
    reason: 'Left School A',
    actorSubjectId: user.csuid
  });
  const activeLinks = service.listDomainLinks(user.csuid, { activeOnly: true });
  assert.equal(activeLinks.length, 1);
  assert.equal(activeLinks[0].tenantId, 'tenant_b');
  assert.equal(service.getIdentity(user.csuid)?.status, 'active');

  // Context-bound token for School A rejected on School B
  const schoolAToken = service.issueContextBoundToken({
    csuid: user.csuid,
    audience: 'curriculum_flow_school_api',
    tenantId: 'tenant_a',
    scope: ['students.read'],
    policyVersion: 1
  });
  assert.throws(
    () =>
      service.verifyContextBoundToken({
        token: schoolAToken.token,
        expectedAudience: 'curriculum_flow_school_api',
        expectedTenantId: 'tenant_b'
      }),
    (err: unknown) => err instanceof CsIamError && err.code === 'CSIAM_TOKEN_TENANT_MISMATCH'
  );
});

// ---------------------------------------------------------------------------
// 16.3 Institutional Authority, Custody Transfer & Recovery
// ---------------------------------------------------------------------------

test('16.3 Institutional authority blocks ordinary roles, scopes delegation, preserves former custodian CSUID', () => {
  const { service, getNowMs } = createTestCsIam();
  const principal = service.registerHumanIdentity({ fullName: 'Principal One', email: 'p1@sch.ng', emailVerified: true });
  const custodian1 = service.registerHumanIdentity({ fullName: 'Proprietor One', email: 'own1@sch.ng', emailVerified: true });
  const delegate = service.registerHumanIdentity({ fullName: 'Board Rep', email: 'rep@sch.ng', emailVerified: true });
  const custodian2 = service.registerHumanIdentity({ fullName: 'Proprietor Two', email: 'own2@sch.ng', emailVerified: true });

  // Ordinary principal cannot claim ownership
  assert.throws(
    () =>
      service.claimInitialInstitutionalCustody({
        institutionId: 'inst_1',
        legalEntityName: 'Greenfield Academy Ltd',
        claimantCsuid: principal.csuid,
        claimantRole: 'principal',
        verificationProofRef: 'cac_12345',
        institutionVerified: true,
        mfaVerified: true
      }),
    (err: unknown) => err instanceof CsIamError && err.code === 'CSIAM_CUSTODY_UNAUTHORIZED'
  );

  // Verified legal custodian claims custody
  const claimed = service.claimInitialInstitutionalCustody({
    institutionId: 'inst_1',
    legalEntityName: 'Greenfield Academy Ltd',
    claimantCsuid: custodian1.csuid,
    claimantRole: 'proprietor',
    verificationProofRef: 'cac_cert_99881',
    institutionVerified: true,
    mfaVerified: true
  });
  assert.equal(claimed.currentCustodianCsuid, custodian1.csuid);

  // Custodian is NOT a platform administrator
  const platformAttempt = service.evaluateAuthorization({
    subjectId: custodian1.csuid,
    principalKind: 'human_institutional_custodian',
    audience: 'curriculum_server_portal',
    action: 'platform.admin.access',
    resourceType: 'platform_admin_console',
    resourceId: 'console',
    resourceTenantId: null,
    resourceSchoolId: null,
    resourceOwnerCsuid: null,
    callerTenantId: 'inst_1',
    callerSchoolId: null,
    callerHasActiveMembership: true,
    callerMfaVerified: true,
    callerAssuranceLevel: 'authority_verified',
    callerInstitutionalAuthorityVerified: true
  });
  assert.equal(platformAttempt.allowed, false);
  assert.equal(platformAttempt.reasonCode, 'PLATFORM_ADMIN_REQUIRED');

  // Delegated representative limited to granted scope
  const futureIso = new Date(getNowMs() + 3600 * 1000).toISOString();
  service.grantDelegatedAuthority({
    institutionId: 'inst_1',
    custodianCsuid: custodian1.csuid,
    representativeCsuid: delegate.csuid,
    scopes: ['ownership.records.read'],
    expiresAt: futureIso
  });
  const allowedDel = service.evaluateAuthorization({
    subjectId: delegate.csuid,
    principalKind: 'human_delegated_representative',
    audience: 'institutional_authority_api',
    action: 'ownership.records.read',
    resourceType: 'institutional_ownership',
    resourceId: 'inst_1',
    resourceTenantId: 'inst_1',
    resourceSchoolId: null,
    resourceOwnerCsuid: null,
    callerTenantId: 'inst_1',
    callerSchoolId: null,
    callerHasActiveMembership: true,
    callerMfaVerified: true,
    callerAssuranceLevel: 'contact_verified',
    callerDelegationScope: ['ownership.records.read'],
    callerDelegationExpiresAt: futureIso
  });
  assert.equal(allowedDel.allowed, true);
  const deniedDel = service.evaluateAuthorization({
    subjectId: delegate.csuid,
    principalKind: 'human_delegated_representative',
    audience: 'institutional_authority_api',
    action: 'ownership.custody.transfer',
    resourceType: 'institutional_ownership',
    resourceId: 'inst_1',
    resourceTenantId: 'inst_1',
    resourceSchoolId: null,
    resourceOwnerCsuid: null,
    callerTenantId: 'inst_1',
    callerSchoolId: null,
    callerHasActiveMembership: true,
    callerMfaVerified: true,
    callerAssuranceLevel: 'contact_verified',
    callerDelegationScope: ['ownership.records.read'],
    callerDelegationExpiresAt: futureIso
  });
  assert.equal(deniedDel.allowed, false);
  assert.equal(deniedDel.reasonCode, 'DELEGATION_SCOPE_EXCEEDED');

  // Unilateral principal recovery attempt blocked
  assert.throws(
    () =>
      service.recoverInstitutionalControl({
        institutionId: 'inst_1',
        requesterCsuid: principal.csuid,
        requesterSchoolRole: 'principal',
        newCustodianCsuid: principal.csuid,
        piamApprovalReference: 'PIAM-FAKE',
        independentReviewCompleted: true,
        institutionalLegalProofVerified: true
      }),
    (err: unknown) => err instanceof CsIamError && err.code === 'CSIAM_CUSTODY_UNAUTHORIZED'
  );

  // Authorized custody transfer succeeds and preserves former custodian CSUID
  const transferred = service.transferInstitutionalCustody({
    institutionId: 'inst_1',
    requestedByCsuid: custodian1.csuid,
    newCustodianCsuid: custodian2.csuid,
    approvalReference: 'PIAM-TRF-2026-001',
    approvedBy: 'piam_board_officer',
    verificationProofRef: 'board_res_2026_09',
    piamVerified: true,
    outgoingCustodianConsent: true
  });
  assert.equal(transferred.currentCustodianCsuid, custodian2.csuid);
  assert.equal(service.getIdentity(custodian1.csuid)?.status, 'active');
  assert.equal(transferred.transferHistory.length, 1);
});

// ---------------------------------------------------------------------------
// 16.4 Teacher's Suite Shared CSUID, Entitlement & School Departure Isolation
// ---------------------------------------------------------------------------

test('16.4 Teacher Suite shares central CSUID, isolates school departure, blocks cross-domain access & tampering', () => {
  const { service: csIam } = createTestCsIam();
  const f0 = new F0TeacherIdentityService({
    signingSecret: 'test-teachers-suite-secret-32-chars-minimum-ok-1234',
    csIamService: csIam
  });

  // Independent teacher registers via F0 -> minted in central CS-IAM registry
  const reg = f0.registerCsuid({
    email: 'tunde.math@teachers.ng',
    fullName: 'Tunde Adeyemi',
    password: 'StrongPassword!2026'
  });
  assert.ok(isValidCsuidFormat(reg.csuid));
  assert.equal(csIam.getIdentity(reg.csuid)?.csuid, reg.csuid);

  // Duplicate school teacher linking uses single-use proof token without creating new CSUID
  const existingSchoolTeacher = csIam.registerHumanIdentity({
    fullName: 'Amaka Obi',
    email: 'amaka@school.ng',
    emailVerified: true
  });
  const { linkToken } = csIam.issueVerifiedLinkProofToken({
    csuid: existingSchoolTeacher.csuid,
    domainType: 'teachers_suite',
    domainObjectId: `ts_account:${existingSchoolTeacher.csuid}`
  });
  const linked = f0.linkExistingCsuidIdentity({
    csuid: existingSchoolTeacher.csuid,
    email: 'amaka@school.ng',
    password: 'StrongPassword!2026',
    linkToken
  });
  assert.equal(linked.csuid, existingSchoolTeacher.csuid);

  // Activate independent Teacher's Suite workspace & paid subscription
  const ws = f0.registerTeacherSuiteWorkspace({ csuid: reg.csuid, primarySubjects: ['Mathematics'] });
  const startMs = Date.UTC(2026, 8, 1);
  const sub = f0.activateSubscriptionFromVerifiedPayment({
    ownerCsuid: reg.csuid,
    billingCycle: 'term_4_months',
    paymentReference: 'PAY_REF_TS_001',
    amountPaidNgn: 13000,
    paymentVerified: true,
    startsAtMs: startMs
  });
  const auth = f0.authenticateIndividual({
    email: 'tunde.math@teachers.ng',
    password: 'StrongPassword!2026',
    nowMs: startMs + 1000
  });

  // Link and then revoke school affiliation — personal workspace & subscription remain intact
  f0.linkSchoolAffiliation({
    csuid: reg.csuid,
    tenantId: 'tenant_school_x',
    schoolId: 'school_x',
    schoolName: 'School X',
    applicationInstanceId: 'inst_school_x'
  });
  f0.revokeSchoolAffiliation(reg.csuid, 'tenant_school_x', 'inst_school_x');
  const verified = f0.verifyExclusiveOwnerAccess({
    sessionToken: auth.sessionToken,
    targetWorkspaceId: ws.workspaceId,
    nowMs: startMs + 2000
  });
  assert.equal(verified.csuid, reg.csuid);
  assert.equal(verified.entitlement.canCreateOrEditDocuments, true);

  // Client-side CSUID tampering is rejected
  assert.throws(
    () =>
      f0.verifyExclusiveOwnerAccess({
        sessionToken: auth.sessionToken,
        claimedCsuid: existingSchoolTeacher.csuid,
        nowMs: startMs + 2000
      }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_IDENTIFIER_TAMPERING_DENIED'
  );

  // Teacher's Suite entitlement NEVER grants school DB access
  const tsToSchool = csIam.evaluateAuthorization({
    subjectId: reg.csuid,
    principalKind: 'human_teachers_suite_subscriber',
    audience: 'teachers_suite_api',
    action: 'students.read',
    resourceType: 'school_record',
    resourceId: 'student_01',
    resourceTenantId: 'tenant_school_x',
    resourceSchoolId: 'school_x',
    resourceOwnerCsuid: null,
    callerTenantId: null,
    callerSchoolId: null,
    callerHasActiveMembership: false,
    callerMfaVerified: false,
    callerAssuranceLevel: 'contact_verified',
    callerActiveEntitlementProduct: 'teachers_suite'
  });
  assert.equal(tsToSchool.allowed, false);
  assert.equal(tsToSchool.reasonCode, 'TEACHERS_SUITE_CANNOT_ACCESS_SCHOOL_DATA');

  // After suspension in CS-IAM, Teacher's Suite owner verification immediately blocks access
  csIam.suspendIdentity(reg.csuid, 'Security investigation', 'sec_ops', true);
  assert.throws(
    () =>
      f0.verifyExclusiveOwnerAccess({
        sessionToken: auth.sessionToken,
        targetWorkspaceId: ws.workspaceId,
        nowMs: startMs + 3000
      }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_ACCOUNT_SUSPENDED'
  );
  assert.ok(sub.subscriptionId);
});

// ---------------------------------------------------------------------------
// 16.5 F0/SIRAT 10-Point Commissioning Evidence
// ---------------------------------------------------------------------------

test('16.5 F0 commissioning evidence requires all 10 explicit proofs and rejects weak hash algorithms', () => {
  const full = evaluateF0CommissioningEvidence({
    tenantId: 'tenant_a',
    schoolId: 'school_a',
    applicationInstanceId: 'inst_a',
    authServiceAvailable: true,
    authServiceEvidenceRef: 'probe://auth/health/200',
    localIdentityAndMembershipReady: true,
    localIdentityEvidenceRef: 'tx://identity/schema-ok',
    tenantIsolationVerified: true,
    tenantIsolationEvidenceRef: 'rls://force-rls-verified',
    securePasswordHashVerified: true,
    passwordHashAlgorithm: 'scrypt',
    sessionManagementReady: true,
    sessionManagementEvidenceRef: 'sess://revocation-check-ok',
    authorizationMiddlewareActive: true,
    authzMiddlewareEvidenceRef: 'mw://authz-fail-closed',
    rbacEnforcementVerified: true,
    rbacEvidenceRef: 'rbac://role-matrix-ok',
    auditRecordingActive: true,
    auditEvidenceRef: 'audit://hash-chain-ok',
    secureRecoveryReady: true,
    recoveryEvidenceRef: 'rec://otp-hashed-ok',
    scmePolicyBindingVerified: true,
    scmeBindingEvidenceRef: 'scme://binding-active'
  });
  assert.equal(full.allChecksVerified, true);
  assert.equal(full.verifiedCount, 10);

  const weakHash = evaluateF0CommissioningEvidence({
    tenantId: 'tenant_a',
    schoolId: 'school_a',
    applicationInstanceId: 'inst_a',
    authServiceAvailable: true,
    authServiceEvidenceRef: 'probe://auth/health/200',
    localIdentityAndMembershipReady: true,
    localIdentityEvidenceRef: 'tx://identity/schema-ok',
    tenantIsolationVerified: true,
    tenantIsolationEvidenceRef: 'rls://force-rls-verified',
    securePasswordHashVerified: true,
    passwordHashAlgorithm: 'md5',
    sessionManagementReady: true,
    sessionManagementEvidenceRef: 'sess://revocation-check-ok',
    authorizationMiddlewareActive: true,
    authzMiddlewareEvidenceRef: 'mw://authz-fail-closed',
    rbacEnforcementVerified: true,
    rbacEvidenceRef: 'rbac://role-matrix-ok',
    auditRecordingActive: true,
    auditEvidenceRef: 'audit://hash-chain-ok',
    secureRecoveryReady: true,
    recoveryEvidenceRef: 'rec://otp-hashed-ok',
    scmePolicyBindingVerified: true,
    scmeBindingEvidenceRef: 'scme://binding-active'
  });
  assert.equal(weakHash.allChecksVerified, false);
  assert.equal(weakHash.verifiedCount, 9);
});

// ---------------------------------------------------------------------------
// 16.6 SCME Policy Assertions, Token Replay, Emergency Deny & Fail-Closed
// ---------------------------------------------------------------------------

test('16.6 Context-bound tokens enforce audience, expiry, nonce replay, and emergency-deny invalidation', () => {
  const { service, advanceMs } = createTestCsIam();
  const user = service.registerHumanIdentity({
    fullName: 'Sadiq Musa',
    email: 'sadiq@example.ng',
    emailVerified: true
  });

  const issued = service.issueContextBoundToken({
    csuid: user.csuid,
    audience: 'teachers_suite_api',
    workspaceId: 'ws_sadiq',
    scope: ['teachers_suite.workspace.access'],
    policyVersion: 2,
    ttlSeconds: 60,
    nonce: 'nonce_unique_01'
  });

  // Wrong audience rejected
  assert.throws(
    () =>
      service.verifyContextBoundToken({
        token: issued.token,
        expectedAudience: 'curriculum_flow_school_api'
      }),
    (err: unknown) => err instanceof CsIamError && err.code === 'CSIAM_TOKEN_AUDIENCE_MISMATCH'
  );

  // First use with nonce passes; replay fails
  const claims = service.verifyContextBoundToken({
    token: issued.token,
    expectedAudience: 'teachers_suite_api',
    enforceSingleUseNonce: true
  });
  assert.equal(claims.sub, user.csuid);
  assert.throws(
    () =>
      service.verifyContextBoundToken({
        token: issued.token,
        expectedAudience: 'teachers_suite_api',
        enforceSingleUseNonce: true
      }),
    (err: unknown) => err instanceof CsIamError && err.code === 'CSIAM_TOKEN_REPLAYED'
  );

  // Policy assertion invalidated immediately on suspension / emergency deny
  const assertion = service.issueSignedPolicyAssertion({ csuid: user.csuid, policyVersion: 2, ttlSeconds: 120 });
  assert.equal(service.verifySignedPolicyAssertion(assertion).valid, true);
  service.suspendIdentity(user.csuid, 'Emergency deny test', 'sec_ops', true);
  assert.equal(service.verifySignedPolicyAssertion(assertion).valid, false);

  // Missing policy fails closed
  const missingPolicyDecision = service.evaluateAuthorization({
    subjectId: user.csuid,
    principalKind: 'human_teacher',
    audience: 'curriculum_flow_school_api',
    action: 'students.read',
    resourceType: 'school_record',
    resourceId: 's_1',
    resourceTenantId: 't_1',
    resourceSchoolId: 'sch_1',
    resourceOwnerCsuid: null,
    callerTenantId: 't_1',
    callerSchoolId: 'sch_1',
    callerHasActiveMembership: true,
    callerMfaVerified: false,
    callerAssuranceLevel: 'contact_verified',
    policyId: 'pol_nonexistent'
  });
  assert.equal(missingPolicyDecision.allowed, false);
  assert.equal(missingPolicyDecision.failClosed, true);

  // Expired token rejected after TTL
  service.reactivateIdentity(user.csuid, 'Cleared', 'sec_ops');
  const shortTok = service.issueContextBoundToken({
    csuid: user.csuid,
    audience: 'teachers_suite_api',
    scope: ['teachers_suite.workspace.access'],
    policyVersion: 2,
    ttlSeconds: 30
  });
  advanceMs(31_000);
  assert.throws(
    () => service.verifyContextBoundToken({ token: shortTok.token, expectedAudience: 'teachers_suite_api' }),
    (err: unknown) => err instanceof CsIamError && err.code === 'CSIAM_TOKEN_EXPIRED'
  );
});

// ---------------------------------------------------------------------------
// 16.7 Security Regressions: Redaction, Privilege Separation & Staged Migration
// ---------------------------------------------------------------------------

test('16.7 Redacts secrets, blocks platform admin default private access, and plans zero-auto-merge migration', () => {
  const { service, auditBackend } = createTestCsIam();

  // Redaction verification
  const redacted = redactSensitiveIdentityText(
    'Failed auth password=SuperSecret123! Bearer eyJhbGciOiJIUzI1NiJ9.abc.def csiam_tok_v1.xyz.123'
  );
  assert.ok(!redacted.includes('SuperSecret123'));
  assert.ok(!redacted.includes('eyJhbGciOi'));
  assert.ok(!redacted.includes('csiam_tok_v1.xyz.123'));

  // ICT admin cannot access master secrets; platform admin cannot read private school content without override
  const ict = service.registerHumanIdentity({ fullName: 'ICT Admin', email: 'ict@sch.ng', emailVerified: true });
  const plat = service.registerHumanIdentity({ fullName: 'Platform Admin', email: 'ops@platform.ng', emailVerified: true });

  const ictSecret = service.evaluateAuthorization({
    subjectId: ict.csuid,
    principalKind: 'human_ict_admin',
    audience: 'curriculum_flow_school_api',
    action: 'secrets.read',
    resourceType: 'platform_master_secret',
    resourceId: 'master_db_key',
    resourceTenantId: 'tenant_c',
    resourceSchoolId: 'school_c',
    resourceOwnerCsuid: null,
    callerTenantId: 'tenant_c',
    callerSchoolId: 'school_c',
    callerHasActiveMembership: true,
    callerMfaVerified: true,
    callerAssuranceLevel: 'contact_verified'
  });
  assert.equal(ictSecret.allowed, false);

  const platNoOverride = service.evaluateAuthorization({
    subjectId: plat.csuid,
    principalKind: 'human_platform_admin',
    audience: 'teachers_suite_api',
    action: 'content.read',
    resourceType: 'teachers_suite_content',
    resourceId: 'note_1',
    resourceTenantId: null,
    resourceSchoolId: null,
    resourceOwnerCsuid: ict.csuid,
    callerTenantId: null,
    callerSchoolId: null,
    callerHasActiveMembership: true,
    callerMfaVerified: true,
    callerAssuranceLevel: 'authority_verified'
  });
  assert.equal(platNoOverride.allowed, false);
  assert.equal(platNoOverride.reasonCode, 'PLATFORM_ADMIN_NO_DEFAULT_PRIVATE_ACCESS');

  // Verify operational audit ledger integrity remained valid
  assert.equal(auditBackend.verifyLedgerIntegrity().isValid, true);

  // Staged migration dry-run: zero auto-merging, machine accounts excluded, collisions held
  const plan = service.planStagedIdentityMigration([
    {
      legacyAccountId: 'sa_1',
      sourceSystem: 'workload',
      accountKind: 'service_account',
      email: 'backend@curious-subject.iam.gserviceaccount.com',
      emailVerified: true,
      fullName: 'Unified Backend SA',
      tenantId: null,
      existingCsuid: null,
      proofOfContinuityRef: null
    },
    {
      legacyAccountId: 'f0_existing',
      sourceSystem: 'curriculum_flow_f0',
      accountKind: 'human',
      email: 'ict@sch.ng',
      emailVerified: true,
      fullName: 'ICT Admin',
      tenantId: 'tenant_c',
      existingCsuid: null,
      proofOfContinuityRef: null
    },
    {
      legacyAccountId: 'f0_clean_1',
      sourceSystem: 'curriculum_flow_f0',
      accountKind: 'human',
      email: 'mary.a@school.ng',
      emailVerified: true,
      fullName: 'Mary Ade',
      tenantId: 'tenant_a',
      existingCsuid: null,
      proofOfContinuityRef: null
    },
    {
      legacyAccountId: 'f0_same_name',
      sourceSystem: 'teachers_suite',
      accountKind: 'human',
      email: 'mary.b@personal.ng',
      emailVerified: true,
      fullName: 'Mary Ade',
      tenantId: null,
      existingCsuid: null,
      proofOfContinuityRef: null
    },
    {
      legacyAccountId: 'f0_unverified',
      sourceSystem: 'curriculum_flow_f0',
      accountKind: 'human',
      email: 'unverified@school.ng',
      emailVerified: false,
      fullName: 'Unverified Teacher',
      tenantId: 'tenant_a',
      existingCsuid: null,
      proofOfContinuityRef: null
    }
  ]);

  assert.equal(plan.mode, 'dry_run_inventory');
  assert.equal(plan.summary.autoMergedCount, 0);
  assert.equal(plan.summary.excludedMachineIdentities, 1);
  assert.equal(plan.summary.manualReviewCollisions, 1);
  assert.equal(plan.summary.createNewCsuid, 1);
  assert.equal(plan.summary.manualReviewNameSimilarity, 1);
  assert.equal(plan.summary.quarantinedUnverified, 1);
});
