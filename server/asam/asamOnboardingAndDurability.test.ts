import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import type { AsamActorContext } from '../../packages/shared-types/src/asamAttendance';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { AsamAttendanceService } from './asamAttendanceService';
import {
  AsamOnboardingService,
  normalizeAsamPhoneNumber,
} from './asamOnboardingService';
import {
  canonicalizeSignedEnvelope,
  DurableAsamAttendanceEngine,
  PostgresAsamDurableRepository,
  TransactionalTestAsamStore,
} from './asamDurableRepository';
import { createAsamRouter, createAsamRuntime } from './asamRoutes';
import {
  signCanonicalWithPrivateKey,
  signDeviceEventPayloadAsymmetric,
  verifyAsymmetricDeviceSignature,
} from './geofenceEngine';

function generateEcdsaP256Pair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

function makeAdmin(tenantId = 'tenant-alpha', schoolInstanceId = 'school-alpha'): AsamActorContext {
  return {
    tenantId,
    schoolInstanceId,
    actorId: 'admin-principal-1',
    actorName: 'Principal Adebayo',
    actorRole: 'principal',
    productOrigin: 'school_admin_suite',
  };
}

function makeTeacher(
  teacherId = 'teacher-1',
  tenantId = 'tenant-alpha',
  schoolInstanceId = 'school-alpha',
): AsamActorContext {
  return {
    tenantId,
    schoolInstanceId,
    actorId: teacherId,
    actorName: 'Mrs. Ngozi Okafor',
    actorRole: 'teacher',
    productOrigin: 'curriculum_flow_school_instance',
  };
}

function setupSchoolHarness(startNowMs = Date.parse('2026-10-12T07:45:00.000Z')) {
  let clockMs = startNowMs;
  const nowFn = () => clockMs;
  const advanceSeconds = (sec: number) => {
    clockMs += sec * 1000;
  };

  const sentOtps: Array<{ phoneE164: string; code: string }> = [];
  const service = new AsamAttendanceService();
  const onboarding = new AsamOnboardingService(service, {
    signingSecret: 'test-only-ephemeral-signing-secret-0123456789',
    nowFn: () => new Date(clockMs),
    otpDispatcher: {
      sendOtp: ({ phoneE164, code }) => {
        sentOtps.push({ phoneE164, code });
      },
    },
  });
  const store = new TransactionalTestAsamStore();
  const engine = new DurableAsamAttendanceEngine(store, service, nowFn, onboarding);

  const admin = makeAdmin();
  const teacher = makeTeacher('teacher-ngozi');
  const teacher2 = makeTeacher('teacher-musa');

  service.registerCampusGeofence(admin, {
    campusId: 'campus-main',
    name: 'Alpha Main Campus',
    code: 'ALP-01',
    address: '10 Independence Layout, Enugu',
    timezone: 'Africa/Lagos',
    polygon: [
      { lat: 6.4400, lng: 7.5100 },
      { lat: 6.4400, lng: 7.5150 },
      { lat: 6.4450, lng: 7.5150 },
      { lat: 6.4450, lng: 7.5100 },
    ],
  });

  service.registerStaffProfile(admin, {
    teacherId: 'teacher-ngozi',
    staffCode: 'ALP-T-001',
    fullName: 'Mrs. Ngozi Okafor',
    email: 'ngozi@alpha.edu.ng',
    department: 'Mathematics',
    staffCategory: 'teaching_staff',
    assignedCampusId: 'campus-main',
  });
  service.registerStaffProfile(admin, {
    teacherId: 'teacher-musa',
    staffCode: 'ALP-T-002',
    fullName: 'Mr. Musa Ibrahim',
    email: 'musa@alpha.edu.ng',
    department: 'Physics',
    staffCategory: 'teaching_staff',
    assignedCampusId: 'campus-main',
  });

  onboarding.registerEmploymentBinding(admin, {
    teacherId: 'teacher-ngozi',
    csuid: 'CSUID-NG-000101',
    fullName: 'Mrs. Ngozi Okafor',
    phoneNumber: '08031234567',
    schoolName: 'Alpha Model College',
    employmentAssociationId: 'emp-alpha-001',
    status: 'active',
    teacherConsentRecorded: true,
    schoolEmploymentVerified: true,
  });
  onboarding.registerEmploymentBinding(admin, {
    teacherId: 'teacher-musa',
    csuid: 'CSUID-NG-000102',
    fullName: 'Mr. Musa Ibrahim',
    phoneNumber: '+2348097654321',
    schoolName: 'Alpha Model College',
    employmentAssociationId: 'emp-alpha-002',
    status: 'active',
    teacherConsentRecorded: true,
    schoolEmploymentVerified: true,
  });

  return { service, onboarding, store, engine, admin, teacher, teacher2, sentOtps, advanceSeconds, nowFn };
}

// ============================================================================
// 1. IDENTITY, PHONE NORMALIZATION & OTP SECURITY TESTS
// ============================================================================

test('1.1 Phone normalization handles Nigerian and international E.164 formats and rejects invalid inputs', () => {
  assert.deepEqual(normalizeAsamPhoneNumber('0803 123 4567'), { valid: true, e164: '+2348031234567' });
  assert.deepEqual(normalizeAsamPhoneNumber('2348031234567'), { valid: true, e164: '+2348031234567' });
  assert.deepEqual(normalizeAsamPhoneNumber('+234-0803-123-4567'), { valid: true, e164: '+2348031234567' });
  assert.deepEqual(normalizeAsamPhoneNumber('+44 7911 123456'), { valid: true, e164: '+447911123456' });
  assert.equal(normalizeAsamPhoneNumber('12345').valid, false);
  assert.equal(normalizeAsamPhoneNumber('').valid, false);
});

test('1.2 OTP verification enforces expiry, attempt limits, resend cooldown, replay protection, and existing CSUID binding', async () => {
  const { onboarding, teacher, sentOtps, advanceSeconds } = setupSchoolHarness();

  // Unknown phone number must NOT create a duplicate identity
  await assert.rejects(
    () => onboarding.requestPhoneOtp(teacher, { phoneNumber: '08059999999' }),
    (err: { code?: string }) => err.code === 'PHONE_NOT_REGISTERED_TO_TEACHER',
  );

  // Valid OTP request
  const receipt1 = await onboarding.requestPhoneOtp(teacher, { phoneNumber: '08031234567' });
  assert.equal(receipt1.phoneE164, '+2348031234567');
  assert.equal(receipt1.devPreviewCode, undefined, 'Never leak devPreviewCode when real OTP dispatcher is attached');
  assert.equal(sentOtps.length, 1);

  // Resend cooldown enforced immediately
  await assert.rejects(
    () => onboarding.requestPhoneOtp(teacher, { phoneNumber: '+2348031234567' }),
    (err: { code?: string }) => err.code === 'OTP_RESEND_COOLDOWN',
  );

  // Wrong code increments attempt count; 5 wrong attempts lock out challenge
  for (let i = 0; i < 5; i += 1) {
    assert.throws(
      () => onboarding.verifyPhoneOtp(teacher, { challengeId: receipt1.challengeId, code: '000000' }),
      (err: { code?: string }) => err.code === 'OTP_INVALID_CODE',
    );
  }
  // 6th attempt even with real code must fail because challenge is consumed after max attempts
  assert.throws(
    () => onboarding.verifyPhoneOtp(teacher, { challengeId: receipt1.challengeId, code: sentOtps[0].code }),
    (err: { code?: string }) => err.code === 'OTP_ALREADY_CONSUMED',
  );

  // Advance past cooldown -> request OTP #2 -> expire it after 301s
  advanceSeconds(60);
  const receipt2 = await onboarding.requestPhoneOtp(teacher, { phoneNumber: '08031234567' });
  advanceSeconds(305);
  assert.throws(
    () => onboarding.verifyPhoneOtp(teacher, { challengeId: receipt2.challengeId, code: sentOtps[1].code }),
    (err: { code?: string }) => err.code === 'OTP_EXPIRED',
  );

  // Request OTP #3 -> verify successfully -> replay must fail
  const receipt3 = await onboarding.requestPhoneOtp(teacher, { phoneNumber: '08031234567' });
  const verified = onboarding.verifyPhoneOtp(teacher, { challengeId: receipt3.challengeId, code: sentOtps[2].code });
  assert.equal(verified.verified, true);
  assert.equal(verified.csuid, 'CSUID-NG-000101');
  assert.equal(verified.employmentAssociationId, 'emp-alpha-001');

  assert.throws(
    () => onboarding.verifyPhoneOtp(teacher, { challengeId: receipt3.challengeId, code: sentOtps[2].code }),
    (err: { code?: string }) => err.code === 'OTP_ALREADY_CONSUMED',
  );
});

test('1.3 Blocks conflicting phone numbers, inactive/unconsented employment, and enforces phone change re-verification', async () => {
  const { onboarding, admin, teacher } = setupSchoolHarness();

  // Conflicting phone across two different CSUIDs rejected
  assert.throws(
    () =>
      onboarding.updateTeacherPhoneNumber(admin, {
        teacherId: 'teacher-musa',
        newPhoneNumber: '08031234567',
        reason: 'Attempted duplicate phone assignment',
      }),
    (err: { code?: string }) => err.code === 'CONFLICTING_PHONE_NUMBER',
  );

  // Inactive / unconsented employment blocked
  onboarding.registerEmploymentBinding(admin, {
    teacherId: 'teacher-unconsented',
    csuid: 'CSUID-NG-000199',
    fullName: 'Pending Staff',
    phoneNumber: '08061112222',
    schoolName: 'Alpha Model College',
    employmentAssociationId: 'emp-alpha-199',
    status: 'active',
    teacherConsentRecorded: false,
    schoolEmploymentVerified: true,
  });
  await assert.rejects(
    () =>
      onboarding.requestPhoneOtp(makeTeacher('teacher-unconsented'), { phoneNumber: '08061112222' }),
    (err: { code?: string }) => err.code === 'EMPLOYMENT_CONSENT_REQUIRED',
  );

  // Phone change clears prior phone verification
  const r1 = await onboarding.requestPhoneOtp(teacher, { phoneNumber: '08031234567' });
  assert.ok(r1.challengeId);
  onboarding.updateTeacherPhoneNumber(admin, {
    teacherId: 'teacher-ngozi',
    newPhoneNumber: '08039998888',
    reason: 'Teacher changed SIM card',
  });
  const status = onboarding.getTeacherOnboardingStatus(teacher);
  assert.equal(status.phoneVerified, false);
});

// ============================================================================
// 2. CRYPTOGRAPHIC DEVICE RECOGNITION & QR WORKSTATION COMMISSIONING TESTS
// ============================================================================

test('2.1 Full OTP -> ECDSA P-256 mobile registration -> QR tablet commissioning -> anti-impersonation & lifecycle controls', async () => {
  const { service, onboarding, admin, teacher, teacher2, sentOtps, advanceSeconds } = setupSchoolHarness();

  // Verify teacher phone OTP
  const otp = await onboarding.requestPhoneOtp(teacher, { phoneNumber: '08031234567' });
  const verified = onboarding.verifyPhoneOtp(teacher, { challengeId: otp.challengeId, code: sentOtps[0].code });

  // Generate mobile ECDSA P-256 key pair (private key never leaves mobile)
  const mobileKeys = generateEcdsaP256Pair();
  const canonicalMobilePop = [
    'register',
    verified.onboardingToken,
    verified.registrationChallenge,
    verified.csuid,
    verified.tenantId,
    verified.schoolInstanceId,
  ].join('|');

  // Invalid proof-of-possession signature must fail
  assert.throws(
    () =>
      onboarding.registerMobileDeviceIdentity(teacher, {
        onboardingToken: verified.onboardingToken,
        platform: 'android',
        displayName: 'Ngozi Pixel 9',
        publicKeyPem: mobileKeys.publicKeyPem,
        proofOfPossessionSignature: 'aW52YWxpZC1zaWduYXR1cmU=',
      }),
    (err: { code?: string }) => err.code === 'INVALID_DEVICE_POP_SIGNATURE',
  );

  // Valid proof-of-possession registers mobile device automatically
  const mobilePopSig = signCanonicalWithPrivateKey(canonicalMobilePop, mobileKeys.privateKeyPem);
  const { device: mobileDevice } = onboarding.registerMobileDeviceIdentity(teacher, {
    onboardingToken: verified.onboardingToken,
    platform: 'android',
    displayName: 'Ngozi Pixel 9',
    publicKeyPem: mobileKeys.publicKeyPem,
    proofOfPossessionSignature: mobilePopSig,
    osVersion: 'Android 15',
    appVersion: '2.0.0',
    attestationStatus: 'hardware_keystore_attested',
  });
  assert.equal(mobileDevice.keyAlgorithm, 'ECDSA_P256');
  assert.equal(mobileDevice.csuid, 'CSUID-NG-000101');
  assert.ok(mobileDevice.credentialFingerprint);

  // Verify WebCrypto raw IEEE-P1363 64-byte ECDSA signatures are also verified cleanly
  const p1363Sig = crypto
    .sign('sha256', Buffer.from('webcrypto-check', 'utf8'), {
      key: crypto.createPrivateKey(mobileKeys.privateKeyPem),
      dsaEncoding: 'ieee-p1363',
    })
    .toString('base64');
  assert.equal(verifyAsymmetricDeviceSignature('webcrypto-check', p1363Sig, mobileKeys.publicKeyPem), true);

  // Admin creates single-use QR commissioning transaction for Ngozi's workstation tablet
  const qr = onboarding.createQrCommissioningTransaction(admin, {
    teacherId: 'teacher-ngozi',
    workstationDisplayName: 'School Galaxy Tab S9 (#12)',
    presenceAssuranceMode: 'independent_gps_verified',
    ttlSeconds: 300,
  });

  // Concurrent commissioning conflict blocked unless replacePending=true
  assert.throws(
    () =>
      onboarding.createQrCommissioningTransaction(admin, {
        teacherId: 'teacher-ngozi',
        workstationDisplayName: 'Another Tablet',
      }),
    (err: { code?: string }) => err.code === 'CONCURRENT_COMMISSIONING_CONFLICT',
  );

  // Wrong teacher CANNOT preview or approve Ngozi's QR
  assert.throws(
    () => onboarding.previewQrCommissioning(teacher2, { transactionId: qr.transaction.transactionId, qrToken: qr.qrToken }),
    (err: { code?: string }) => err.code === 'WRONG_TEACHER_FOR_COMMISSIONING',
  );
  assert.throws(
    () =>
      onboarding.approveQrCommissioning(teacher2, {
        transactionId: qr.transaction.transactionId,
        qrToken: qr.qrToken,
        mobileDeviceId: mobileDevice.deviceId,
        mobileApprovalSignature: 'ZmFrZQ==',
      }),
    (err: { code?: string }) => err.code === 'UNAUTHORIZED_COMMISSIONING_APPROVAL',
  );

  // Wrong school / tenant CANNOT access QR
  const wrongSchoolTeacher = makeTeacher('teacher-ngozi', 'tenant-other', 'school-other');
  assert.throws(
    () => onboarding.previewQrCommissioning(wrongSchoolTeacher, { transactionId: qr.transaction.transactionId, qrToken: qr.qrToken }),
    (err: { code?: string }) => err.code === 'QR_TRANSACTION_NOT_FOUND',
  );

  // Ngozi previews and cryptographically approves from her registered mobile phone
  const preview = onboarding.previewQrCommissioning(teacher, {
    transactionId: qr.transaction.transactionId,
    qrToken: qr.qrToken,
  });
  assert.equal(preview.transaction.schoolName, 'Alpha Model College');

  const approvalSig = signCanonicalWithPrivateKey(preview.canonicalApprovalMessage, mobileKeys.privateKeyPem);
  const approved = onboarding.approveQrCommissioning(teacher, {
    transactionId: qr.transaction.transactionId,
    qrToken: qr.qrToken,
    mobileDeviceId: mobileDevice.deviceId,
    mobileApprovalSignature: approvalSig,
  });
  assert.equal(approved.transaction.status, 'teacher_approved');
  assert.ok(approved.tabletRegistrationChallenge);

  // CRITICAL ANTI-IMPERSONATION CHECK:
  // If the mobile phone attempts to complete tablet commissioning using its OWN key pair, server MUST REJECT!
  const spoofedTabletCanonical = [
    'commission_tablet',
    qr.transaction.transactionId,
    approved.tabletRegistrationChallenge,
    qr.transaction.tenantId,
    qr.transaction.schoolInstanceId,
    qr.transaction.teacherId,
  ].join('|');
  const spoofedSig = signCanonicalWithPrivateKey(spoofedTabletCanonical, mobileKeys.privateKeyPem);
  assert.throws(
    () =>
      onboarding.completeTabletCommissioning(admin, {
        transactionId: qr.transaction.transactionId,
        qrToken: qr.qrToken,
        platform: 'managed_tablet_android',
        tabletPublicKeyPem: mobileKeys.publicKeyPem,
        tabletProofOfPossessionSignature: spoofedSig,
      }),
    (err: { code?: string }) => err.code === 'PHONE_CANNOT_IMPERSONATE_TABLET',
  );

  // Tablet independently generates its OWN ECDSA P-256 key pair -> completes commissioning & pairing!
  const tabletKeys = generateEcdsaP256Pair();
  const tabletPopSig = signCanonicalWithPrivateKey(spoofedTabletCanonical, tabletKeys.privateKeyPem);
  const completed = onboarding.completeTabletCommissioning(admin, {
    transactionId: qr.transaction.transactionId,
    qrToken: qr.qrToken,
    platform: 'managed_tablet_android',
    tabletPublicKeyPem: tabletKeys.publicKeyPem,
    tabletProofOfPossessionSignature: tabletPopSig,
    mdmManaged: true,
    attestationStatus: 'hardware_keystore_attested',
  });
  assert.equal(completed.transaction.status, 'completed');
  assert.equal(completed.tabletDevice.keyAlgorithm, 'ECDSA_P256');
  assert.notEqual(completed.tabletDevice.credentialFingerprint, mobileDevice.credentialFingerprint);
  assert.equal(completed.pairing.status, 'active');
  assert.equal(completed.pairing.commissioningTransactionId, qr.transaction.transactionId);

  // Replaying completed QR token MUST be rejected
  assert.throws(
    () =>
      onboarding.completeTabletCommissioning(admin, {
        transactionId: qr.transaction.transactionId,
        qrToken: qr.qrToken,
        platform: 'managed_tablet_android',
        tabletPublicKeyPem: generateEcdsaP256Pair().publicKeyPem,
        tabletProofOfPossessionSignature: tabletPopSig,
      }),
    (err: { code?: string }) => err.code === 'QR_TRANSACTION_REPLAYED',
  );

  // Expired and cancelled QR transactions are rejected
  const qrExpired = onboarding.createQrCommissioningTransaction(admin, {
    teacherId: 'teacher-musa',
    workstationDisplayName: 'Expired Tablet',
    ttlSeconds: 60,
  });
  advanceSeconds(120);
  assert.throws(
    () => onboarding.previewQrCommissioning(teacher2, { transactionId: qrExpired.transaction.transactionId, qrToken: qrExpired.qrToken }),
    (err: { code?: string }) => err.code === 'QR_TRANSACTION_EXPIRED',
  );

  const qrCancelled = onboarding.createQrCommissioningTransaction(admin, {
    teacherId: 'teacher-musa',
    workstationDisplayName: 'Cancelled Tablet',
  });
  onboarding.cancelQrCommissioning(admin, { transactionId: qrCancelled.transaction.transactionId, reason: 'Wrong teacher selected' });
  assert.throws(
    () => onboarding.previewQrCommissioning(teacher2, { transactionId: qrCancelled.transaction.transactionId, qrToken: qrCancelled.qrToken }),
    (err: { code?: string }) => err.code === 'QR_TRANSACTION_CANCELLED',
  );

  // Tablet reassignment requires explicit unbinding/revocation first, and works cleanly within same tenant
  assert.throws(
    () =>
      service.reassignWorkstationDevice(admin, {
        deviceId: completed.tabletDevice.deviceId,
        newTeacherId: 'teacher-musa',
        reason: 'Still active',
      }),
    (err: { code?: string }) => err.code === 'DEVICE_MUST_BE_UNBOUND_FIRST',
  );

  service.revokeDevice(admin, { deviceId: completed.tabletDevice.deviceId, reason: 'Reassigning to Physics Lab' });
  const reassigned = service.reassignWorkstationDevice(admin, {
    deviceId: completed.tabletDevice.deviceId,
    newTeacherId: 'teacher-musa',
    newCsuid: 'CSUID-NG-000102',
    reason: 'Reassigned to Mr. Musa Ibrahim',
    newPublicKeyPem: generateEcdsaP256Pair().publicKeyPem,
  });
  assert.equal(reassigned.previousTeacherId, 'teacher-ngozi');
  assert.equal(reassigned.device.teacherId, 'teacher-musa');
  assert.equal(reassigned.device.reassignedFromTeacherId, 'teacher-ngozi');
});

// ============================================================================
// 3. GEOLOCATION READINESS, PRESENCE ASSURANCE & EMPLOYMENT TERMINATION TESTS
// ============================================================================

test('3.1 Location readiness distinguishes permission vs campus presence, blocks revoked consent & terminated employment while preserving history', async () => {
  const { service, onboarding, engine, admin, teacher, sentOtps } = setupSchoolHarness();

  // Complete OTP + Mobile + Tablet pairing
  const otp = await onboarding.requestPhoneOtp(teacher, { phoneNumber: '08031234567' });
  const verified = onboarding.verifyPhoneOtp(teacher, { challengeId: otp.challengeId, code: sentOtps[0].code });
  const mobileKeys = generateEcdsaP256Pair();
  const popSig = signCanonicalWithPrivateKey(
    ['register', verified.onboardingToken, verified.registrationChallenge, verified.csuid, verified.tenantId, verified.schoolInstanceId].join('|'),
    mobileKeys.privateKeyPem,
  );
  const { device: mobileDevice } = onboarding.registerMobileDeviceIdentity(teacher, {
    onboardingToken: verified.onboardingToken,
    platform: 'android',
    displayName: 'Ngozi Phone',
    publicKeyPem: mobileKeys.publicKeyPem,
    proofOfPossessionSignature: popSig,
  });

  const qr = onboarding.createQrCommissioningTransaction(admin, {
    teacherId: 'teacher-ngozi',
    workstationDisplayName: 'Fixed School Classroom Tablet',
    presenceAssuranceMode: 'fixed_school_perimeter_corroborated',
  });
  const preview = onboarding.previewQrCommissioning(teacher, { transactionId: qr.transaction.transactionId, qrToken: qr.qrToken });
  const approved = onboarding.approveQrCommissioning(teacher, {
    transactionId: qr.transaction.transactionId,
    qrToken: qr.qrToken,
    mobileDeviceId: mobileDevice.deviceId,
    mobileApprovalSignature: signCanonicalWithPrivateKey(preview.canonicalApprovalMessage, mobileKeys.privateKeyPem),
  });
  const tabletKeys = generateEcdsaP256Pair();
  const tabletPop = signCanonicalWithPrivateKey(
    ['commission_tablet', qr.transaction.transactionId, approved.tabletRegistrationChallenge, qr.transaction.tenantId, qr.transaction.schoolInstanceId, qr.transaction.teacherId].join('|'),
    tabletKeys.privateKeyPem,
  );
  const { tabletDevice } = onboarding.completeTabletCommissioning(admin, {
    transactionId: qr.transaction.transactionId,
    qrToken: qr.qrToken,
    platform: 'managed_tablet_android',
    tabletPublicKeyPem: tabletKeys.publicKeyPem,
    tabletProofOfPossessionSignature: tabletPop,
    mdmManaged: true,
  });

  // Before consent: monitoring MUST remain disabled
  const preConsent = onboarding.evaluateLocationReadiness(teacher, {
    coordinates: { lat: 6.4425, lng: 7.5125 },
    accuracyMeters: 10,
  });
  assert.equal(preConsent.monitoringEnabled, false);
  assert.ok(preConsent.remediationSteps.length >= 2);

  // Grant consent + OS permission, but test OUTSIDE campus -> permissionsGranted=true, insideSchoolBoundary=false!
  onboarding.recordLocationConsent(teacher, {
    consentGranted: true,
    purposeDisclosed: true,
    foregroundPermissionStatus: 'granted',
    backgroundPermissionStatus: 'granted',
    locationServicesEnabled: true,
  });
  const outsideCheck = onboarding.evaluateLocationReadiness(teacher, {
    coordinates: { lat: 6.4900, lng: 7.5900 },
    accuracyMeters: 12,
  });
  assert.equal(outsideCheck.permissionsGranted, true);
  assert.equal(outsideCheck.insideSchoolBoundary, false, 'Granting location permission must NEVER imply school presence');

  // Low accuracy fix must block readiness with actionable remediation
  const lowAccCheck = onboarding.evaluateLocationReadiness(teacher, {
    coordinates: { lat: 6.4425, lng: 7.5125 },
    accuracyMeters: 180,
  });
  assert.equal(lowAccCheck.monitoringEnabled, false);

  // Good fix inside campus -> monitoring enabled & insideSchoolBoundary=true
  const insideCheck = onboarding.evaluateLocationReadiness(teacher, {
    coordinates: { lat: 6.4425, lng: 7.5125 },
    accuracyMeters: 10,
    clientMode: 'native_android_background',
  });
  assert.equal(insideCheck.monitoringEnabled, true);
  assert.equal(insideCheck.insideSchoolBoundary, true);

  // Submit ECDSA P-256 signed GEO_ENTRY via DurableAsamAttendanceEngine
  const occurredAt = '2026-10-12T07:45:00.000Z';
  const payloadBase = {
    eventId: 'evt-ngozi-entry-1',
    nonce: 'nonce-ecdsa-00001',
    deviceId: mobileDevice.deviceId,
    teacherId: 'teacher-ngozi',
    eventType: 'GEO_ENTRY' as const,
    eventOccurredAt: occurredAt,
    coordinates: { lat: 6.4425, lng: 7.5125 },
    accuracyMeters: 11,
    signatureAlgorithm: 'ECDSA_P256' as const,
  };
  const payloadSig = signDeviceEventPayloadAsymmetric(payloadBase, mobileKeys.privateKeyPem);
  const envelopeCanonical = canonicalizeSignedEnvelope({
    tenantId: admin.tenantId,
    schoolInstanceId: admin.schoolInstanceId,
    deviceId: mobileDevice.deviceId,
    timestampIso: occurredAt,
    nonce: payloadBase.nonce,
    eventIdempotencyKey: payloadBase.eventId,
  });
  const envelopeSig = signCanonicalWithPrivateKey(envelopeCanonical, mobileKeys.privateKeyPem);

  const ingested = await engine.ingestSignedDeviceEvent(teacher, {
    tenantId: admin.tenantId,
    schoolInstanceId: admin.schoolInstanceId,
    deviceId: mobileDevice.deviceId,
    teacherId: 'teacher-ngozi',
    timestampIso: occurredAt,
    nonce: payloadBase.nonce,
    signatureHex: envelopeSig,
    signatureAlgorithm: 'ECDSA_P256',
    payload: { ...payloadBase, signature: payloadSig },
  });
  assert.equal(ingested.canonicalState, 'arrived');
  assert.ok(ingested.outboxEventId);

  // Replayed nonce must fail
  await assert.rejects(
    () =>
      engine.ingestSignedDeviceEvent(teacher, {
        tenantId: admin.tenantId,
        schoolInstanceId: admin.schoolInstanceId,
        deviceId: mobileDevice.deviceId,
        teacherId: 'teacher-ngozi',
        timestampIso: occurredAt,
        nonce: payloadBase.nonce,
        signatureHex: envelopeSig,
        signatureAlgorithm: 'ECDSA_P256',
        payload: { ...payloadBase, signature: payloadSig },
      }),
    (err: { code?: string }) => err.code === 'DEVICE_NONCE_REPLAYED',
  );

  // Activate fixed-school tablet using fixed_school_perimeter_corroborated mode -> reconciles to verified!
  const activated = await engine.recordWorkstationActivation(teacher, {
    teacherId: 'teacher-ngozi',
    workstationDeviceId: tabletDevice.deviceId,
    activatedAt: '2026-10-12T07:50:00.000Z',
    presenceAssuranceMode: 'fixed_school_perimeter_corroborated',
    corroboratedCampusId: 'campus-main',
  });
  assert.equal(activated.canonicalState, 'verified');
  assert.equal(activated.dailyRecord.verificationState, 'ATTENDANCE_VERIFIED');
  assert.equal(activated.dailyRecord.workstationPresenceAssuranceMode, 'fixed_school_perimeter_corroborated');

  // Revoking geolocation consent blocks new events immediately
  onboarding.recordLocationConsent(teacher, {
    consentGranted: false,
    purposeDisclosed: true,
    foregroundPermissionStatus: 'denied',
    backgroundPermissionStatus: 'denied',
    locationServicesEnabled: false,
  });
  const blockedNonce = 'nonce-ecdsa-00002';
  const blockedEnv = canonicalizeSignedEnvelope({
    tenantId: admin.tenantId,
    schoolInstanceId: admin.schoolInstanceId,
    deviceId: mobileDevice.deviceId,
    timestampIso: occurredAt,
    nonce: blockedNonce,
    eventIdempotencyKey: 'evt-blocked-consent',
  });
  await assert.rejects(
    () =>
      engine.ingestSignedDeviceEvent(teacher, {
        tenantId: admin.tenantId,
        schoolInstanceId: admin.schoolInstanceId,
        deviceId: mobileDevice.deviceId,
        teacherId: 'teacher-ngozi',
        timestampIso: occurredAt,
        nonce: blockedNonce,
        signatureHex: signCanonicalWithPrivateKey(blockedEnv, mobileKeys.privateKeyPem),
        signatureAlgorithm: 'ECDSA_P256',
        payload: {
          ...payloadBase,
          eventId: 'evt-blocked-consent',
          nonce: blockedNonce,
          signature: signDeviceEventPayloadAsymmetric({ ...payloadBase, eventId: 'evt-blocked-consent', nonce: blockedNonce }, mobileKeys.privateKeyPem),
        },
      }),
    (err: { code?: string }) => err.code === 'LOCATION_PERMISSION_OR_CONSENT_REVOKED',
  );

  // Terminating employment revokes active devices & pairings, blocks new onboarding, AND preserves historical attendance!
  const termResult = onboarding.updateEmploymentStatus(admin, {
    teacherId: 'teacher-ngozi',
    status: 'terminated',
    reason: 'End of employment contract',
  });
  assert.equal(termResult.invalidation?.revokedDeviceIds.length, 2);
  assert.equal(termResult.invalidation?.revokedPairingIds.length, 1);

  const profileAfterTerm = service.getTeacherAttendanceProfile(admin, 'teacher-ngozi', '2026-10-12');
  assert.equal(profileAfterTerm.todayRecord?.verificationState, 'ATTENDANCE_VERIFIED', 'Historical attendance record must be preserved after termination');
});

// ============================================================================
// 4. HTTP ROUTER RESTART SURVIVAL, ROLLBACK & POSTGRESQL MIGRATION 102/104/108 RECONCILIATION
// ============================================================================

async function startTestServer(router: express.Router): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

test('4.1 Full HTTP Express flow survives complete server restart with zero data loss and rolls back on persistence failure', async () => {
  const sharedStore = new TransactionalTestAsamStore();
  const capturedOtps: string[] = [];

  // Runtime #1 (before restart)
  const rt1 = createAsamRuntime({
    store: sharedStore,
    seedDemoSchool: true,
    otpDispatcher: {
      sendOtp: ({ code }) => {
        capturedOtps.push(code);
      },
    },
  });
  const srv1 = await startTestServer(createAsamRouter(rt1));

  const adminHeaders = {
    'Content-Type': 'application/json',
    'x-tenant-id': 'tenant-greenfield',
    'x-school-instance-id': 'school-greenfield',
    'x-actor-id': 'admin-greenfield-principal',
    'x-actor-role': 'principal',
    'x-product-origin': 'school_admin_suite',
  };
  const graceHeaders = {
    'Content-Type': 'application/json',
    'x-tenant-id': 'tenant-greenfield',
    'x-school-instance-id': 'school-greenfield',
    'x-actor-id': 'teacher-grace-balogun',
    'x-actor-role': 'teacher',
    'x-product-origin': 'curriculum_flow_school_instance',
  };

  try {
    // Step 1: Grace requests & verifies OTP over HTTP
    const otpReq = await fetch(`${srv1.baseUrl}/api/v1/asam/onboarding/otp/request`, {
      method: 'POST',
      headers: graceHeaders,
      body: JSON.stringify({ phoneNumber: '08031000008' }),
    });
    assert.equal(otpReq.status, 201);
    const { challenge } = (await otpReq.json()) as { challenge: { challengeId: string } };
    assert.equal(capturedOtps.length, 1);

    const otpVer = await fetch(`${srv1.baseUrl}/api/v1/asam/onboarding/otp/verify`, {
      method: 'POST',
      headers: graceHeaders,
      body: JSON.stringify({ challengeId: challenge.challengeId, code: capturedOtps[0] }),
    });
    assert.equal(otpVer.status, 200);
    const { verification } = (await otpVer.json()) as {
      verification: {
        onboardingToken: string;
        registrationChallenge: string;
        csuid: string;
        tenantId: string;
        schoolInstanceId: string;
      };
    };

    // Step 2: Grace registers ECDSA P-256 mobile identity over HTTP
    const mobKeys = generateEcdsaP256Pair();
    const mobPop = signCanonicalWithPrivateKey(
      ['register', verification.onboardingToken, verification.registrationChallenge, verification.csuid, verification.tenantId, verification.schoolInstanceId].join('|'),
      mobKeys.privateKeyPem,
    );
    const mobReg = await fetch(`${srv1.baseUrl}/api/v1/asam/onboarding/mobile-device/register`, {
      method: 'POST',
      headers: graceHeaders,
      body: JSON.stringify({
        onboardingToken: verification.onboardingToken,
        platform: 'android',
        displayName: 'Grace Pixel 9 Pro',
        publicKeyPem: mobKeys.publicKeyPem,
        proofOfPossessionSignature: mobPop,
      }),
    });
    assert.equal(mobReg.status, 201);
    const { device: graceMobile } = (await mobReg.json()) as { device: { deviceId: string } };

    // Step 3: Grace records consent + checks readiness over HTTP
    const consentRes = await fetch(`${srv1.baseUrl}/api/v1/asam/onboarding/location-consent`, {
      method: 'POST',
      headers: graceHeaders,
      body: JSON.stringify({
        consentGranted: true,
        purposeDisclosed: true,
        foregroundPermissionStatus: 'granted',
        backgroundPermissionStatus: 'granted',
        locationServicesEnabled: true,
      }),
    });
    assert.equal(consentRes.status, 200);

    // Step 4: Admin issues QR -> Grace approves -> Tablet completes over HTTP
    const qrCreate = await fetch(`${srv1.baseUrl}/api/v1/asam/commissioning/qr`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        teacherId: 'teacher-grace-balogun',
        workstationDisplayName: 'English Dept Tab S9',
      }),
    });
    assert.equal(qrCreate.status, 201);
    const { transaction: qrTx, qrToken } = (await qrCreate.json()) as {
      transaction: { transactionId: string; csuid: string; tenantId: string; schoolInstanceId: string; teacherId: string };
      qrToken: string;
    };

    const approveSig = signCanonicalWithPrivateKey(
      ['approve', qrTx.transactionId, qrToken, qrTx.csuid, qrTx.tenantId, qrTx.schoolInstanceId, graceMobile.deviceId].join('|'),
      mobKeys.privateKeyPem,
    );
    const approveRes = await fetch(`${srv1.baseUrl}/api/v1/asam/commissioning/qr/${qrTx.transactionId}/approve`, {
      method: 'POST',
      headers: graceHeaders,
      body: JSON.stringify({
        qrToken,
        mobileDeviceId: graceMobile.deviceId,
        mobileApprovalSignature: approveSig,
      }),
    });
    assert.equal(approveRes.status, 200);
    const { tabletRegistrationChallenge } = (await approveRes.json()) as { tabletRegistrationChallenge: string };

    const tabKeys = generateEcdsaP256Pair();
    const tabPop = signCanonicalWithPrivateKey(
      ['commission_tablet', qrTx.transactionId, tabletRegistrationChallenge, qrTx.tenantId, qrTx.schoolInstanceId, qrTx.teacherId].join('|'),
      tabKeys.privateKeyPem,
    );
    const tabComplete = await fetch(`${srv1.baseUrl}/api/v1/asam/commissioning/qr/${qrTx.transactionId}/complete-tablet`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        qrToken,
        platform: 'managed_tablet_android',
        tabletPublicKeyPem: tabKeys.publicKeyPem,
        tabletProofOfPossessionSignature: tabPop,
      }),
    });
    assert.equal(tabComplete.status, 201);

    // Inject DB commit failure to verify rollback safety
    sharedStore.failNextCommitWith = new Error('Simulated PostgreSQL transient serialization failure');
    const failedCancel = await fetch(`${srv1.baseUrl}/api/v1/asam/policy`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ verificationMode: 'enhanced' }),
    });
    assert.equal(failedCancel.status, 500);
    const policyAfterRollback = await fetch(`${srv1.baseUrl}/api/v1/asam/policy`, { headers: adminHeaders });
    const { policy } = (await policyAfterRollback.json()) as { policy: { verificationMode: string } };
    assert.equal(policy.verificationMode, 'standard', 'In-memory state must roll back when durable commit fails');
  } finally {
    await srv1.close();
  }

  // Runtime #2 (brand-new process after restart, NO seedDemoSchool, hydrating strictly from sharedStore!)
  const rt2 = createAsamRuntime({ store: sharedStore, seedDemoSchool: false });
  const srv2 = await startTestServer(createAsamRouter(rt2));
  try {
    const statusRes = await fetch(`${srv2.baseUrl}/api/v1/asam/onboarding/status/teacher-grace-balogun`, {
      headers: adminHeaders,
    });
    assert.equal(statusRes.status, 200);
    const { status } = (await statusRes.json()) as {
      status: {
        phoneVerified: boolean;
        activeMobileDevice?: { displayName: string; keyAlgorithm?: string };
        activeWorkstationTablet?: { displayName: string; keyAlgorithm?: string };
        activePairing?: { status: string };
        locationConsent?: { consentGranted: boolean };
        attendanceMonitoringReady: boolean;
      };
    };
    assert.equal(status.phoneVerified, true);
    assert.equal(status.activeMobileDevice?.displayName, 'Grace Pixel 9 Pro');
    assert.equal(status.activeMobileDevice?.keyAlgorithm, 'ECDSA_P256');
    assert.equal(status.activeWorkstationTablet?.displayName, 'English Dept Tab S9');
    assert.equal(status.activePairing?.status, 'active');
    assert.equal(status.locationConsent?.consentGranted, true);
    assert.equal(status.attendanceMonitoringReady, true);

    // Verify historical daily attendance records also survived restart losslessly!
    const today = new Date().toISOString().slice(0, 10);
    const overviewRes = await fetch(`${srv2.baseUrl}/api/v1/asam/overview?attendanceDate=${today}`, {
      headers: adminHeaders,
    });
    assert.equal(overviewRes.status, 200);
    const { records } = (await overviewRes.json()) as { records: Array<{ teacherId: string; verificationState: string }> };
    const danRec = records.find((r) => r.teacherId === 'teacher-daniel-adeyemi');
    assert.equal(danRec?.verificationState, 'ATTENDANCE_VERIFIED');
  } finally {
    await srv2.close();
  }
});

test('4.2 PostgresAsamDurableRepository commits Migration 104 snapshot/nonce/outbox and reconciles Migration 102/108 relational tables in one transaction', async () => {
  const executedSql: string[] = [];
  const fakeClient = {
    async query(sql: string) {
      executedSql.push(sql.trim());
      if (sql.includes('INSERT INTO production.asam_device_nonces')) {
        return { rows: [{ nonce: 'nonce-sql-test-1' }], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
      }
      return { rows: [], rowCount: 1, command: 'OK', oid: 0, fields: [] };
    },
    release() {
      // no-op
    },
  } as unknown as DatabaseClient;
  const fakePool = {
    async query(sql: string) {
      executedSql.push(sql.trim());
      return { rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] };
    },
    async connect() {
      return fakeClient;
    },
    async end() {
      // no-op
    },
  } as unknown as DatabasePool;

  const repo = new PostgresAsamDurableRepository(fakePool);
  const service = new AsamAttendanceService();
  const onboarding = new AsamOnboardingService(service);
  const admin = makeAdmin();

  service.registerCampusGeofence(admin, {
    campusId: 'c1',
    name: 'Campus 1',
    code: 'C1',
    address: 'Lagos',
    timezone: 'Africa/Lagos',
    polygon: [
      { lat: 6.44, lng: 3.47 },
      { lat: 6.44, lng: 3.48 },
      { lat: 6.45, lng: 3.48 },
    ],
  });
  service.registerStaffProfile(admin, {
    teacherId: 't1',
    staffCode: 'S1',
    fullName: 'Teacher One',
    email: 't1@school.edu.ng',
    department: 'Math',
    staffCategory: 'teaching_staff',
    assignedCampusId: 'c1',
  });
  onboarding.registerEmploymentBinding(admin, {
    teacherId: 't1',
    csuid: 'CSUID-1',
    fullName: 'Teacher One',
    phoneNumber: '08030001111',
    schoolName: 'School One',
    employmentAssociationId: 'emp-1',
  });
  onboarding.recordLocationConsent(makeTeacher('t1'), {
    consentGranted: true,
    purposeDisclosed: true,
    foregroundPermissionStatus: 'granted',
    backgroundPermissionStatus: 'granted',
    locationServicesEnabled: true,
  });
  const mob = service.registerDevice(admin, {
    teacherId: 't1',
    csuid: 'CSUID-1',
    deviceType: 'personal_mobile_phone',
    platform: 'android',
    displayName: 'Phone 1',
    hardwareIdentifier: 'hw-mob-1',
  });
  const tab = service.registerDevice(admin, {
    teacherId: 't1',
    csuid: 'CSUID-1',
    deviceType: 'school_workstation_tablet',
    platform: 'managed_tablet_android',
    displayName: 'Tab 1',
    hardwareIdentifier: 'hw-tab-1',
  });
  service.pairTeacherDevices(admin, {
    teacherId: 't1',
    schoolWorkstationDeviceId: tab.device.deviceId,
    personalMobileDeviceId: mob.device.deviceId,
  });
  onboarding.createQrCommissioningTransaction(admin, {
    teacherId: 't1',
    workstationDisplayName: 'Tab 1',
  });

  const schoolState = service.exportSchoolState(admin.tenantId, admin.schoolInstanceId);
  const onboardingState = onboarding.exportOnboardingState(admin.tenantId, admin.schoolInstanceId);

  const commit = await repo.commitStateAndOutbox({
    snapshot: {
      tenantId: admin.tenantId,
      schoolInstanceId: admin.schoolInstanceId,
      version: 1,
      updatedAt: new Date().toISOString(),
      policy: schoolState.policy,
      campuses: schoolState.campuses,
      staff: schoolState.staff,
      devices: schoolState.devices,
      pairings: schoolState.pairings,
      locationEvents: schoolState.locationEvents,
      workstationSessions: schoolState.workstationSessions,
      exeats: schoolState.exeats,
      dailyRecords: schoolState.dailyRecords,
      exceptions: schoolState.exceptions,
      auditLogs: schoolState.auditLogs,
      employmentLinks: [],
      canonicalStates: {},
      schoolState,
      onboardingState,
    },
    nonceToConsume: {
      tenantId: admin.tenantId,
      deviceId: mob.device.deviceId,
      nonce: 'nonce-sql-test-1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
    outboxEvent: {
      eventId: 'evt-outbox-1',
      eventType: 'attendance.state_transitioned',
      schemaVersion: '1.0',
      tenantId: admin.tenantId,
      schoolInstanceId: admin.schoolInstanceId,
      staffId: 't1',
      idempotencyKey: 'idem-1',
      createdAt: new Date().toISOString(),
      payload: { ok: true },
    },
  });

  assert.equal(commit.committed, true);
  assert.equal(commit.relationalSynced, true);
  assert.ok(executedSql.some((s) => s === 'BEGIN'));
  assert.ok(executedSql.some((s) => s.includes('INSERT INTO production.asam_device_nonces')));
  assert.ok(executedSql.some((s) => s.includes('INSERT INTO production.asam_durable_state_snapshots')));
  assert.ok(executedSql.some((s) => s.includes('INSERT INTO production.asam_attendance_outbox_events')));
  assert.ok(executedSql.some((s) => s.includes('SAVEPOINT asam_relational_sync')));
  assert.ok(executedSql.some((s) => s.includes('INSERT INTO attendance.asam_devices')));
  assert.ok(executedSql.some((s) => s.includes('INSERT INTO attendance.asam_device_pairings')));
  assert.ok(executedSql.some((s) => s.includes('INSERT INTO attendance.asam_location_consents')));
  assert.ok(executedSql.some((s) => s.includes('INSERT INTO attendance.asam_qr_commissioning_transactions')));
  assert.ok(executedSql.some((s) => s === 'COMMIT'));
});
