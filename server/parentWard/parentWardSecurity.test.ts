import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureLifecycleService } from '../features/featureLifecycleService';
import { ParentWardSecurityError, ParentWardSecurityHubService } from './parentWardService';
import {
  buildTestPlatformPrincipal,
  buildTestTenantPrincipal,
  createMockReusableFeaturesPool
} from '../features/reusableFeaturesTestHelpers';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const INSTANCE_ID = 'aaaa1111-1111-4111-8111-111111111111';
const SCHOOL_ID = '33333333-3333-4333-8333-333333333333';
const GUARDIAN_ID = '44444444-4444-4444-8444-444444444401';
const GUARDIAN_USER_ID = '55555555-5555-4555-8555-555555555501';
const OTHER_GUARDIAN_USER_ID = '55555555-5555-4555-8555-555555555599';
const STUDENT_WARD_1 = '66666666-6666-4666-8666-666666666601';
const STUDENT_OTHER_WARD = '66666666-6666-4666-8666-666666666699';
const GATE_ID = '77777777-7777-4777-8777-777777777701';

test('Parent-Ward Security Hub: verified IAM binding, anti-IDOR isolation, 9-permission field redaction, scrypt-PIN QR pass, atomic gate redemption, lockout & emergency audit', async () => {
  const { pool, state } = createMockReusableFeaturesPool();
  await new FeatureLifecycleService(pool).provisionFeatureBundleForInstance(buildTestPlatformPrincipal(), {
    tenantId: TENANT_ID,
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    selectedFeatures: ['parent_ward_security_hub']
  });

  state.students.push(
    { id: STUDENT_WARD_1, tenant_id: TENANT_ID, first_name: 'Ada', last_name: 'Okafor', admission_number: 'ADM-001' },
    { id: STUDENT_OTHER_WARD, tenant_id: TENANT_ID, first_name: 'Bola', last_name: 'Adeyemi', admission_number: 'ADM-002' }
  );
  state.medicalProfiles.push({
    tenant_id: TENANT_ID,
    student_id: STUDENT_WARD_1,
    blood_group: 'O+',
    allergies: 'Peanuts',
    chronic_conditions: 'None',
    emergency_notes: 'EpiPen in clinic'
  });

  const service = new ParentWardSecurityHubService(pool);
  const admin = buildTestTenantPrincipal(TENANT_ID, '88888888-8888-4888-8888-888888888801', 'principal');
  const gateOfficer = buildTestTenantPrincipal(TENANT_ID, '88888888-8888-4888-8888-888888888802', 'gate_officer');
  const guardianUser = buildTestTenantPrincipal(TENANT_ID, GUARDIAN_USER_ID, 'parent');
  const rogueUser = buildTestTenantPrincipal(TENANT_ID, OTHER_GUARDIAN_USER_ID, 'parent');

  // 1. Bind verified guardian IAM user and assign selective 9-permission matrix (medical & finance redacted)
  await service.bindGuardianIdentity(admin, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    guardianId: GUARDIAN_ID,
    userId: GUARDIAN_USER_ID,
    verificationMethod: 'school_admin_verified'
  });

  await service.upsertWardPermissions(admin, {
    applicationInstanceId: INSTANCE_ID,
    guardianId: GUARDIAN_ID,
    studentId: STUDENT_WARD_1,
    matrix: {
      canViewAcademics: true,
      canViewAttendance: true,
      canViewBehavior: true,
      canViewMedicalSummary: false,
      canViewFinance: false,
      canReceiveCommunications: true,
      canManageConsent: false,
      canAuthorizePickup: true,
      canTriggerEmergencyContact: true
    }
  });

  // 2. Scoped summary succeeds for verified ward and redacts medical + finance
  const summary = await service.getMyWardsScopedSummary(guardianUser, {
    applicationInstanceId: INSTANCE_ID,
    wardStudentId: STUDENT_WARD_1
  });
  assert.equal(summary.wards.length, 1);
  assert.equal((summary.wards[0].medicalSummary as { redacted?: boolean }).redacted, true);
  assert.equal((summary.wards[0].financeSummary as { redacted?: boolean }).redacted, true);

  // 3. Anti-IDOR: Guardian cannot read unlinked ward, and rogue user cannot access Ward 1
  await assert.rejects(
    () => service.getMyWardsScopedSummary(guardianUser, { applicationInstanceId: INSTANCE_ID, wardStudentId: STUDENT_OTHER_WARD }),
    (err: unknown) => err instanceof ParentWardSecurityError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );
  await assert.rejects(
    () => service.getMyWardsScopedSummary(rogueUser, { applicationInstanceId: INSTANCE_ID, wardStudentId: STUDENT_WARD_1 }),
    (err: unknown) => err instanceof ParentWardSecurityError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );

  // 4. Register delegated pickup person
  const delegate = await service.registerAuthorizedPickupDelegate(guardianUser, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    guardianId: GUARDIAN_ID,
    studentId: STUDENT_WARD_1,
    delegateFullName: 'Uncle Chinedu Okafor',
    delegateRelationship: 'Uncle',
    delegatePhone: '+2348011112222',
    idDocumentType: 'NIN',
    idDocumentLast4: '9876'
  });
  assert.equal(delegate.status, 'active');

  // 5. Issue pickup pass with scrypt PIN -> test wrong PIN attempts leading to lockout (423)
  const passLockTest = await service.issuePickupPass(guardianUser, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    guardianId: GUARDIAN_ID,
    studentId: STUDENT_WARD_1,
    pin: '4829',
    ttlMinutes: 30,
    maxUses: 1,
    idempotencyKey: 'pass-lock-1'
  });
  for (let i = 0; i < 5; i++) {
    await assert.rejects(
      () => service.redeemPickupPassAtGate(gateOfficer, {
        applicationInstanceId: INSTANCE_ID,
        schoolId: SCHOOL_ID,
        gateLocationId: GATE_ID,
        qrToken: passLockTest.qrToken,
        pin: '0000'
      }),
      (err: unknown) => err instanceof ParentWardSecurityError && err.code === 'FORBIDDEN'
    );
  }
  await assert.rejects(
    () => service.redeemPickupPassAtGate(gateOfficer, {
      applicationInstanceId: INSTANCE_ID,
      schoolId: SCHOOL_ID,
      gateLocationId: GATE_ID,
      qrToken: passLockTest.qrToken,
      pin: '4829'
    }),
    (err: unknown) => err instanceof ParentWardSecurityError && err.code === 'LOCKED' && err.httpStatus === 423
  );

  // 6. Issue valid single-use pass -> redeem once -> block replay (409)
  const passValid = await service.issuePickupPass(guardianUser, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    guardianId: GUARDIAN_ID,
    studentId: STUDENT_WARD_1,
    pin: '7391',
    ttlMinutes: 30,
    maxUses: 1,
    idempotencyKey: 'pass-valid-1'
  });
  const redeemed = await service.redeemPickupPassAtGate(gateOfficer, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    gateLocationId: GATE_ID,
    qrToken: passValid.qrToken,
    pin: '7391'
  });
  assert.equal(redeemed.authorized, true);
  assert.equal(redeemed.useCount, 1);

  await assert.rejects(
    () => service.redeemPickupPassAtGate(gateOfficer, {
      applicationInstanceId: INSTANCE_ID,
      schoolId: SCHOOL_ID,
      gateLocationId: GATE_ID,
      qrToken: passValid.qrToken,
      pin: '7391'
    }),
    (err: unknown) => err instanceof ParentWardSecurityError && err.code === 'CONFLICT' && err.httpStatus === 409
  );

  // 7. Immediate revocation blocks redemption
  const passRevoke = await service.issuePickupPass(guardianUser, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    guardianId: GUARDIAN_ID,
    studentId: STUDENT_WARD_1,
    pin: '2468',
    idempotencyKey: 'pass-revoke-1'
  });
  await service.revokePickupPass(guardianUser, { applicationInstanceId: INSTANCE_ID, passId: passRevoke.passId });
  await assert.rejects(
    () => service.redeemPickupPassAtGate(gateOfficer, {
      applicationInstanceId: INSTANCE_ID,
      schoolId: SCHOOL_ID,
      gateLocationId: GATE_ID,
      qrToken: passRevoke.qrToken,
      pin: '2468'
    }),
    (err: unknown) => err instanceof ParentWardSecurityError && err.code === 'FORBIDDEN'
  );

  // 8. Dual-verified emergency release blocks self-authorization and succeeds with separate admin
  await assert.rejects(
    () => service.executeEmergencyRelease(gateOfficer, {
      applicationInstanceId: INSTANCE_ID,
      schoolId: SCHOOL_ID,
      studentId: STUDENT_WARD_1,
      requestedByName: 'Auntie Ngozi',
      requestedByPhone: '+2348099990000',
      relationshipClaim: 'Aunt',
      authorizingAdminUserId: gateOfficer.userId!,
      justification: 'Family medical emergency verified by principal'
    }),
    (err: unknown) => err instanceof ParentWardSecurityError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );

  const emergency = await service.executeEmergencyRelease(gateOfficer, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    studentId: STUDENT_WARD_1,
    requestedByName: 'Auntie Ngozi',
    requestedByPhone: '+2348099990000',
    relationshipClaim: 'Aunt',
    authorizingAdminUserId: admin.userId!,
    justification: 'Family medical emergency verified by principal'
  });
  assert.equal(emergency.auditImmutable, true);
  assert.equal(state.emergencyReleases.length, 1);
});
