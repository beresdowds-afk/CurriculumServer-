import type {
  AsamActorContext,
  AsamAnalyticsReport,
  AsamAttendanceClassification,
  AsamAttendanceException,
  AsamAttestationStatus,
  AsamAuditLogEntry,
  AsamCampusGeofence,
  AsamCommissioningState,
  AsamCommissioningStep,
  AsamDailyAttendanceRecord,
  AsamDailyOverviewMetrics,
  AsamDevicePlatform,
  AsamDeviceType,
  AsamExeatDecision,
  AsamExeatRequest,
  AsamFraudAnomalySignal,
  AsamGeoPoint,
  AsamLocationConsentRecord,
  AsamLocationReadinessResult,
  AsamNotificationItem,
  AsamPhoneOtpChallengeReceipt,
  AsamPhoneOtpVerificationResult,
  AsamPolicyConfiguration,
  AsamQrCommissioningTransaction,
  AsamRecordCorrection,
  AsamRegisteredDevice,
  AsamStaffProfile,
  AsamTabletPresenceAssuranceMode,
  AsamTeacherOnboardingStatus,
  AsamTwinDevicePairing,
  AsamVerificationMode,
  AsamVerificationState,
  AsamWorkstationSession,
} from '../../packages/shared-types/src/asamAttendance';

export interface AsamClientHeaders {
  tenantId: string;
  schoolInstanceId: string;
  actorId: string;
  actorName: string;
  actorRole: AsamActorContext['actorRole'];
  productOrigin?: AsamActorContext['productOrigin'];
}

export interface BrowserDeviceKeyPair {
  privateKey: CryptoKey;
  publicKeyPem: string;
  generatedAt: string;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Generates an ECDSA P-256 key pair inside Web Crypto. The private key is non-extractable
 * and never leaves the device; only the SPKI PEM public key is sent to the server.
 */
export async function generateBrowserEcdsaP256KeyPair(): Promise<BrowserDeviceKeyPair> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('Web Crypto SubtleCrypto is required to generate cryptographic device keys.');
  }
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  );
  const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
  const b64 = arrayBufferToBase64(spki);
  const lines = b64.match(/.{1,64}/g) || [b64];
  const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----`;
  return {
    privateKey: keyPair.privateKey,
    publicKeyPem,
    generatedAt: new Date().toISOString(),
  };
}

export async function signCanonicalBrowserEcdsaP256(
  canonicalPayload: string,
  privateKey: CryptoKey,
): Promise<string> {
  const data = new TextEncoder().encode(canonicalPayload);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, data);
  return arrayBufferToBase64(sig);
}

async function asamRequest<T>(
  path: string,
  actor: AsamClientHeaders,
  options?: { method?: string; body?: unknown },
): Promise<T> {
  const res = await fetch(`/api/v1/asam${path}`, {
    method: options?.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      'x-tenant-id': actor.tenantId,
      'x-school-instance-id': actor.schoolInstanceId,
      'x-actor-id': actor.actorId,
      'x-actor-name': actor.actorName,
      'x-actor-role': actor.actorRole,
      'x-product-origin': actor.productOrigin || 'school_admin_suite',
    },
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `ASAM request failed (${res.status})`);
  }
  return data as T;
}

export const asamClient = {
  getPersistenceStatus: (actor: AsamClientHeaders) =>
    asamRequest<{
      persistenceMode: 'postgresql' | 'transactional_test_store';
      durablePostgresConnected: boolean;
      relationalReconciliationEnabled: boolean;
      tenantId: string;
      schoolInstanceId: string;
    }>('/persistence-status', actor),

  // Onboarding: OTP, Cryptographic Mobile Registration, Location Consent & Readiness
  requestPhoneOtp: (actor: AsamClientHeaders, payload: { phoneNumber: string; channel?: 'sms' | 'whatsapp' }) =>
    asamRequest<{ challenge: AsamPhoneOtpChallengeReceipt }>('/onboarding/otp/request', actor, {
      method: 'POST',
      body: payload,
    }),

  verifyPhoneOtp: (actor: AsamClientHeaders, payload: { challengeId: string; code: string }) =>
    asamRequest<{ verification: AsamPhoneOtpVerificationResult }>('/onboarding/otp/verify', actor, {
      method: 'POST',
      body: payload,
    }),

  registerMobileDeviceIdentity: (
    actor: AsamClientHeaders,
    payload: {
      onboardingToken: string;
      platform: AsamDevicePlatform;
      displayName: string;
      publicKeyPem: string;
      proofOfPossessionSignature: string;
      osVersion?: string;
      appVersion?: string;
      attestationStatus?: AsamAttestationStatus;
      replaceExisting?: boolean;
      replacementReason?: string;
    },
  ) =>
    asamRequest<{
      device: AsamRegisteredDevice;
      replacedPreviousDeviceId?: string;
      updatedPairing?: AsamTwinDevicePairing;
    }>('/onboarding/mobile-device/register', actor, { method: 'POST', body: payload }),

  recordLocationConsent: (
    actor: AsamClientHeaders,
    payload: {
      teacherId?: string;
      consentGranted: boolean;
      purposeDisclosed: boolean;
      privacyNoticeVersion?: string;
      foregroundPermissionStatus: AsamLocationConsentRecord['foregroundPermissionStatus'];
      backgroundPermissionStatus: AsamLocationConsentRecord['backgroundPermissionStatus'];
      notificationPermissionStatus?: AsamLocationConsentRecord['notificationPermissionStatus'];
      locationServicesEnabled: boolean;
    },
  ) =>
    asamRequest<{ consent: AsamLocationConsentRecord }>('/onboarding/location-consent', actor, {
      method: 'POST',
      body: payload,
    }),

  evaluateLocationReadiness: (
    actor: AsamClientHeaders,
    payload: {
      teacherId?: string;
      coordinates?: AsamGeoPoint;
      accuracyMeters?: number;
      clientMode?: 'pwa_foreground' | 'native_android_background';
    },
  ) =>
    asamRequest<{ readiness: AsamLocationReadinessResult }>('/onboarding/location-readiness', actor, {
      method: 'POST',
      body: payload,
    }),

  getOnboardingStatus: (actor: AsamClientHeaders, teacherId?: string) =>
    asamRequest<{ status: AsamTeacherOnboardingStatus }>(
      teacherId ? `/onboarding/status/${encodeURIComponent(teacherId)}` : '/onboarding/status',
      actor,
    ),

  listSchoolOnboardingStatuses: (actor: AsamClientHeaders) =>
    asamRequest<{ statuses: AsamTeacherOnboardingStatus[] }>('/onboarding/school-summary', actor),

  // QR Workstation Tablet Commissioning
  createQrCommissioning: (
    actor: AsamClientHeaders,
    payload: {
      teacherId: string;
      workstationDisplayName: string;
      campusId?: string;
      presenceAssuranceMode?: AsamTabletPresenceAssuranceMode;
      ttlSeconds?: number;
      replacePending?: boolean;
    },
  ) =>
    asamRequest<{
      transaction: AsamQrCommissioningTransaction;
      qrToken: string;
      qrPayload: string;
    }>('/commissioning/qr', actor, { method: 'POST', body: payload }),

  listQrCommissioning: (actor: AsamClientHeaders, teacherId?: string) =>
    asamRequest<{ transactions: AsamQrCommissioningTransaction[] }>(
      `/commissioning/qr${teacherId ? `?teacherId=${encodeURIComponent(teacherId)}` : ''}`,
      actor,
    ),

  getQrCommissioning: (actor: AsamClientHeaders, transactionId: string) =>
    asamRequest<{ transaction: AsamQrCommissioningTransaction; tabletRegistrationChallenge?: string }>(
      `/commissioning/qr/${encodeURIComponent(transactionId)}`,
      actor,
    ),

  previewQrCommissioning: (actor: AsamClientHeaders, transactionId: string, qrToken: string) =>
    asamRequest<{
      transaction: AsamQrCommissioningTransaction;
      approvalChallenge: string;
      canonicalApprovalMessage: string;
    }>(`/commissioning/qr/${encodeURIComponent(transactionId)}/preview`, actor, {
      method: 'POST',
      body: { qrToken },
    }),

  approveQrCommissioning: (
    actor: AsamClientHeaders,
    transactionId: string,
    payload: { qrToken: string; mobileDeviceId: string; mobileApprovalSignature: string },
  ) =>
    asamRequest<{ transaction: AsamQrCommissioningTransaction; tabletRegistrationChallenge: string }>(
      `/commissioning/qr/${encodeURIComponent(transactionId)}/approve`,
      actor,
      { method: 'POST', body: payload },
    ),

  rejectQrCommissioning: (actor: AsamClientHeaders, transactionId: string, qrToken: string, reason?: string) =>
    asamRequest<{ transaction: AsamQrCommissioningTransaction }>(
      `/commissioning/qr/${encodeURIComponent(transactionId)}/reject`,
      actor,
      { method: 'POST', body: { qrToken, reason } },
    ),

  cancelQrCommissioning: (actor: AsamClientHeaders, transactionId: string, reason?: string) =>
    asamRequest<{ transaction: AsamQrCommissioningTransaction }>(
      `/commissioning/qr/${encodeURIComponent(transactionId)}/cancel`,
      actor,
      { method: 'POST', body: { reason } },
    ),

  completeTabletCommissioning: (
    actor: AsamClientHeaders,
    transactionId: string,
    payload: {
      qrToken: string;
      platform: AsamDevicePlatform;
      tabletPublicKeyPem: string;
      tabletProofOfPossessionSignature: string;
      osVersion?: string;
      appVersion?: string;
      attestationStatus?: AsamAttestationStatus;
      mdmManaged?: boolean;
      replaceExistingTablet?: boolean;
    },
  ) =>
    asamRequest<{
      transaction: AsamQrCommissioningTransaction;
      tabletDevice: AsamRegisteredDevice;
      pairing: AsamTwinDevicePairing;
    }>(`/commissioning/qr/${encodeURIComponent(transactionId)}/complete-tablet`, actor, {
      method: 'POST',
      body: payload,
    }),

  reassignWorkstationDevice: (
    actor: AsamClientHeaders,
    deviceId: string,
    payload: { newTeacherId: string; reason: string; newPublicKeyPem?: string },
  ) =>
    asamRequest<{ device: AsamRegisteredDevice; previousTeacherId: string }>(
      `/devices/${encodeURIComponent(deviceId)}/reassign`,
      actor,
      { method: 'POST', body: payload },
    ),

  updateEmploymentStatus: (
    actor: AsamClientHeaders,
    teacherId: string,
    payload: { status: 'active' | 'suspended' | 'terminated' | 'revoked'; reason: string },
  ) =>
    asamRequest<{ binding: { teacherId: string; status: string } }>(
      `/employment/${encodeURIComponent(teacherId)}/status`,
      actor,
      { method: 'POST', body: payload },
    ),

  getOverview: (actor: AsamClientHeaders, attendanceDate: string) =>
    asamRequest<{
      metrics: AsamDailyOverviewMetrics;
      records: Array<AsamDailyAttendanceRecord & { teacherName: string; department: string; staffCode: string }>;
    }>(`/overview?attendanceDate=${encodeURIComponent(attendanceDate)}`, actor),

  getPolicy: (actor: AsamClientHeaders) =>
    asamRequest<{ policy: AsamPolicyConfiguration }>('/policy', actor),

  updatePolicy: (
    actor: AsamClientHeaders,
    updates: Partial<{
      verificationMode: AsamVerificationMode;
      maxAllowedGpsAccuracyMeters: number;
      boundaryUncertaintyToleranceMeters: number;
      workstationBreachConfirmationReadings: number;
      conditionalBiometricCategories: AsamStaffProfile['staffCategory'][];
      defaultSchedule: AsamPolicyConfiguration['defaultSchedule'];
    }>,
  ) => asamRequest<{ policy: AsamPolicyConfiguration }>('/policy', actor, { method: 'PUT', body: updates }),

  listCampuses: (actor: AsamClientHeaders) =>
    asamRequest<{ campuses: AsamCampusGeofence[] }>('/campuses', actor),

  createCampus: (
    actor: AsamClientHeaders,
    payload: { name: string; code: string; address: string; polygon: AsamGeoPoint[] },
  ) => asamRequest<{ campus: AsamCampusGeofence }>('/campuses', actor, { method: 'POST', body: payload }),

  listStaff: (actor: AsamClientHeaders) =>
    asamRequest<{ staff: AsamStaffProfile[] }>('/staff', actor),

  listDevices: (actor: AsamClientHeaders) =>
    asamRequest<{ devices: AsamRegisteredDevice[] }>('/devices', actor),

  listPairings: (actor: AsamClientHeaders) =>
    asamRequest<{ pairings: AsamTwinDevicePairing[] }>('/pairings', actor),

  replaceDevice: (
    actor: AsamClientHeaders,
    pairingId: string,
    payload: {
      deviceType: AsamDeviceType;
      reason: string;
      newDevice: { platform: AsamDevicePlatform; displayName: string; hardwareIdentifier: string; mdmManaged?: boolean };
    },
  ) =>
    asamRequest<{ pairing: AsamTwinDevicePairing; newDevice: AsamRegisteredDevice; previousDeviceId: string }>(
      `/pairings/${encodeURIComponent(pairingId)}/replace`,
      actor,
      { method: 'POST', body: payload },
    ),

  revokeDevice: (actor: AsamClientHeaders, deviceId: string, reason: string, markLostOrStolen = false) =>
    asamRequest<{ device: AsamRegisteredDevice }>(
      `/devices/${encodeURIComponent(deviceId)}/revoke`,
      actor,
      { method: 'POST', body: { reason, markLostOrStolen } },
    ),

  requestDeviceReplacement: (actor: AsamClientHeaders, deviceType: AsamDeviceType, reason: string) =>
    asamRequest<{ notification: AsamNotificationItem }>('/devices/replacement-request', actor, {
      method: 'POST',
      body: { deviceType, reason },
    }),

  listExeats: (actor: AsamClientHeaders) =>
    asamRequest<{ exeats: AsamExeatRequest[] }>('/exeats', actor),

  requestExeat: (
    actor: AsamClientHeaders,
    payload: {
      teacherId: string;
      reason: string;
      destination: string;
      requestedDepartureAt: string;
      expectedReturnAt: string;
      supportingDocumentRef?: string;
    },
  ) => asamRequest<{ exeat: AsamExeatRequest }>('/exeats', actor, { method: 'POST', body: payload }),

  decideExeat: (
    actor: AsamClientHeaders,
    exeatId: string,
    payload: { action: AsamExeatDecision['action']; note: string },
  ) =>
    asamRequest<{ exeat: AsamExeatRequest }>(`/exeats/${encodeURIComponent(exeatId)}/decision`, actor, {
      method: 'POST',
      body: payload,
    }),

  listExceptions: (actor: AsamClientHeaders) =>
    asamRequest<{ exceptions: AsamAttendanceException[] }>('/exceptions', actor),

  disputeException: (actor: AsamClientHeaders, exceptionId: string, reason: string, evidenceNote?: string) =>
    asamRequest<{ exception: AsamAttendanceException }>(
      `/exceptions/${encodeURIComponent(exceptionId)}/dispute`,
      actor,
      { method: 'POST', body: { reason, evidenceNote } },
    ),

  resolveException: (
    actor: AsamClientHeaders,
    exceptionId: string,
    outcome: 'resolved' | 'dismissed',
    note: string,
  ) =>
    asamRequest<{ exception: AsamAttendanceException }>(
      `/exceptions/${encodeURIComponent(exceptionId)}/resolve`,
      actor,
      { method: 'POST', body: { outcome, note } },
    ),

  listFraudSignals: (actor: AsamClientHeaders) =>
    asamRequest<{ signals: AsamFraudAnomalySignal[] }>('/fraud-signals', actor),

  reviewFraudSignal: (
    actor: AsamClientHeaders,
    signalId: string,
    reviewStatus: 'reviewed_benign' | 'escalated_for_hr_review',
    reviewNote: string,
  ) =>
    asamRequest<{ signal: AsamFraudAnomalySignal }>(
      `/fraud-signals/${encodeURIComponent(signalId)}/review`,
      actor,
      { method: 'POST', body: { reviewStatus, reviewNote } },
    ),

  correctRecord: (
    actor: AsamClientHeaders,
    payload: {
      teacherId: string;
      attendanceDate: string;
      correctedClassification: AsamAttendanceClassification;
      correctedVerificationState?: AsamVerificationState;
      reason: string;
    },
  ) =>
    asamRequest<{ correction: AsamRecordCorrection; dailyRecord: AsamDailyAttendanceRecord }>('/corrections', actor, {
      method: 'POST',
      body: payload,
    }),

  listCorrections: (actor: AsamClientHeaders) =>
    asamRequest<{ corrections: AsamRecordCorrection[] }>('/corrections', actor),

  listWorkstationSessions: (actor: AsamClientHeaders) =>
    asamRequest<{ sessions: AsamWorkstationSession[] }>('/workstation/sessions', actor),

  activateWorkstation: (
    actor: AsamClientHeaders,
    payload: {
      teacherId: string;
      workstationDeviceId: string;
      coordinates?: AsamGeoPoint;
      accuracyMeters?: number;
      presenceAssuranceMode?: AsamTabletPresenceAssuranceMode;
    },
  ) =>
    asamRequest<{ session?: AsamWorkstationSession; dailyRecord: AsamDailyAttendanceRecord; blockedReason?: string }>(
      '/workstation/activate',
      actor,
      { method: 'POST', body: payload },
    ),

  closeWorkstation: (actor: AsamClientHeaders, sessionId: string, closureNote?: string) =>
    asamRequest<{ session: AsamWorkstationSession; dailyRecord: AsamDailyAttendanceRecord }>(
      `/workstation/${encodeURIComponent(sessionId)}/close`,
      actor,
      { method: 'POST', body: { closureNote } },
    ),

  restoreWorkstation: (actor: AsamClientHeaders, sessionId: string, restorationNote: string) =>
    asamRequest<{ session: AsamWorkstationSession }>(
      `/workstation/${encodeURIComponent(sessionId)}/restore`,
      actor,
      { method: 'POST', body: { restorationNote } },
    ),

  getTeacherProfile: (actor: AsamClientHeaders, teacherId: string, attendanceDate?: string) =>
    asamRequest<{
      staff?: AsamStaffProfile;
      policy: AsamPolicyConfiguration;
      pairing?: AsamTwinDevicePairing;
      devices: AsamRegisteredDevice[];
      todayRecord?: AsamDailyAttendanceRecord;
      activeWorkstationSession?: AsamWorkstationSession;
      historicalRecords: AsamDailyAttendanceRecord[];
      exeats: AsamExeatRequest[];
      exceptions: AsamAttendanceException[];
      corrections: AsamRecordCorrection[];
      notifications: AsamNotificationItem[];
    }>(
      `/teachers/${encodeURIComponent(teacherId)}/profile${attendanceDate ? `?attendanceDate=${encodeURIComponent(attendanceDate)}` : ''}`,
      actor,
    ),

  getAnalytics: (
    actor: AsamClientHeaders,
    period: AsamAnalyticsReport['period'],
    fromDate: string,
    toDate: string,
  ) =>
    asamRequest<{ report: AsamAnalyticsReport }>(
      `/analytics?period=${encodeURIComponent(period)}&fromDate=${encodeURIComponent(fromDate)}&toDate=${encodeURIComponent(toDate)}`,
      actor,
    ),

  getCommissioning: (actor: AsamClientHeaders) =>
    asamRequest<{ commissioning: AsamCommissioningState }>('/commissioning', actor),

  updateCommissioningStep: (
    actor: AsamClientHeaders,
    stepKey: AsamCommissioningStep['stepKey'],
    completed: boolean,
    evidenceNote?: string,
  ) =>
    asamRequest<{ commissioning: AsamCommissioningState }>('/commissioning/step', actor, {
      method: 'POST',
      body: { stepKey, completed, evidenceNote },
    }),

  reconcileDay: (actor: AsamClientHeaders, attendanceDate: string) =>
    asamRequest<{ records: AsamDailyAttendanceRecord[] }>(
      `/reconcile/${encodeURIComponent(attendanceDate)}`,
      actor,
      { method: 'POST' },
    ),

  listAuditLogs: (actor: AsamClientHeaders) =>
    asamRequest<{ auditLogs: AsamAuditLogEntry[] }>('/audit-logs', actor),
};
