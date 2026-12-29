/**
 * Automated Staff Attendance Management (ASAM) & Twin-Device Attendance Assurance (TDAA)
 * Canonical Shared Contracts — School Administration Suite Extension
 *
 * Strictly bound to provisioned School Administration Suite instances and
 * authenticated school-owned teacher accounts. Never exposed inside the
 * independently subscribed standalone Teacher's Suite PWA.
 */

export type AsamVerificationMode = 'standard' | 'enhanced' | 'conditional';

export type AsamVerificationState =
  | 'GEOLOCATION_ARRIVED'
  | 'WORKSTATION_ACTIVATED'
  | 'ATTENDANCE_VERIFIED'
  | 'PENDING_RECONCILIATION'
  | 'BIOMETRICALLY_CORROBORATED'
  | 'ATTENDANCE_EXCEPTION';

export type AsamAttendanceClassification =
  | 'PRESENT'
  | 'EARLY_ARRIVAL'
  | 'ON_TIME'
  | 'LATE_ARRIVAL'
  | 'ABSENT'
  | 'AUTHORISED_OFF_SITE'
  | 'UNAUTHORISED_DEPARTURE'
  | 'EARLY_DEPARTURE'
  | 'WORKSTATION_BREACH'
  | 'LOCATION_UNAVAILABLE'
  | 'PENDING_VERIFICATION'
  | 'ADMINISTRATIVE_REVIEW'
  | 'INCOMPLETE_WORKSTATION_CLOSURE'
  | 'APPROVED_LEAVE';

export type AsamDeviceType = 'school_workstation_tablet' | 'personal_mobile_phone';

export type AsamDevicePlatform =
  | 'android'
  | 'ios'
  | 'web_pwa'
  | 'managed_tablet_android'
  | 'managed_tablet_ipados'
  | 'managed_tablet_os';

export type AsamDeviceStatus = 'active' | 'suspended' | 'revoked' | 'replaced' | 'lost_or_stolen';

export type AsamPairingStatus = 'active' | 'pending_replacement' | 'suspended' | 'revoked';

export type AsamLocationEventType =
  | 'GEO_ENTRY'
  | 'GEO_EXIT'
  | 'GEO_REENTRY'
  | 'LOCATION_UNAVAILABLE'
  | 'LOCATION_PERMISSION_REVOKED'
  | 'LOCATION_INTEGRITY_WARNING'
  | 'GEOFENCE_EVENT_RECONCILIATION'
  | 'WORKSTATION_GEOFENCE_BREACH';

export type AsamWorkstationSessionStatus =
  | 'active'
  | 'closed'
  | 'locked_geofence_breach'
  | 'terminated_admin'
  | 'pending_review';

export type AsamExeatStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'clarification_requested'
  | 'modified_approved'
  | 'revoked'
  | 'completed';

export type AsamExceptionSeverity = 'info' | 'low' | 'medium' | 'high' | 'critical';

export type AsamExceptionStatus = 'open' | 'disputed_by_teacher' | 'under_review' | 'resolved' | 'dismissed';

export type AsamFraudAnomalyCategory =
  | 'CONFLICTING_IDENTITY_ACROSS_DEVICES'
  | 'SUSPECTED_LOCATION_SPOOFING'
  | 'REPEATED_LOCATION_PERMISSION_INTERRUPTION'
  | 'UNUSUAL_MOVEMENT_PATTERN'
  | 'WORKSTATION_GEOFENCE_BREACH'
  | 'UNAUTHORISED_DEPARTURE'
  | 'REPEATED_MISSING_WORKSTATION_ACTIVATION'
  | 'SUSPICIOUS_DEVICE_REPLACEMENT'
  | 'UNUSUAL_ATTENDANCE_TIMESTAMP'
  | 'DUPLICATE_OR_REPLAYED_EVENT'
  | 'OTHER_TEACHER_WORKSTATION_ATTEMPT'
  | 'WORKSTATION_ACTIVE_WHILE_PHONE_OUTSIDE'
  | 'PHONE_PRESENT_WITHOUT_PHYSICAL_CORROBORATION';

export interface AsamGeoPoint {
  lat: number;
  lng: number;
}

export interface AsamEntrancePoint {
  entranceId: string;
  label: string;
  location: AsamGeoPoint;
  biometricTerminalRequired?: boolean;
  linkedBiometricDeviceId?: string;
}

export interface AsamScheduleRule {
  resumptionTime: string; // HH:MM (24-hour local school time)
  closingTime: string;    // HH:MM (24-hour local school time)
  earlyArrivalWindowMinutes: number;
  gracePeriodMinutes: number;
  workstationActivationWindowMinutes: number;
}

export interface AsamCampusGeofence {
  campusId: string;
  tenantId: string;
  schoolInstanceId: string;
  name: string;
  code: string;
  address: string;
  timezone: string;
  polygon: AsamGeoPoint[]; // Ordered closed or open polygon (>= 3 vertices)
  entrances: AsamEntrancePoint[];
  scheduleOverride?: AsamScheduleRule;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AsamStaffProfile {
  teacherId: string;
  tenantId: string;
  schoolInstanceId: string;
  staffCode: string;
  fullName: string;
  email: string;
  department: string;
  staffCategory: 'teaching_staff' | 'senior_leadership' | 'lab_instructor' | 'part_time_faculty' | 'visiting_educator';
  assignedCampusId: string;
  scheduleOverride?: AsamScheduleRule;
  timetableFirstPeriodTime?: string; // Distinct from general school resumption if configured
  biometricRequiredOverride?: boolean;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AsamApprovedLeave {
  leaveId: string;
  tenantId: string;
  schoolInstanceId: string;
  teacherId: string;
  startDate: string; // YYYY-MM-DD
  endDate: string;   // YYYY-MM-DD
  leaveType: 'annual' | 'medical' | 'official_training' | 'maternity_paternity' | 'compassionate' | 'other';
  reason: string;
  approvedBy: string;
  approvedAt: string;
}

export interface AsamPolicyConfiguration {
  tenantId: string;
  schoolInstanceId: string;
  verificationMode: AsamVerificationMode;
  conditionalBiometricCategories: AsamStaffProfile['staffCategory'][];
  conditionalBiometricEntranceIds: string[];
  conditionalBiometricOnRiskFlag: boolean;
  defaultSchedule: AsamScheduleRule;
  categorySchedules: Partial<Record<AsamStaffProfile['staffCategory'], AsamScheduleRule>>;
  maxAllowedGpsAccuracyMeters: number;
  boundaryUncertaintyToleranceMeters: number;
  workstationBreachConfirmationReadings: number;
  offlineSyncMaxAgeHours: number;
  requireSignedDeviceEvents: boolean;
  ndpaRetentionDays: number;
  privacyNoticeVersion: string;
  privacyNoticeSummary: string;
  allowAutomaticDisciplinaryDeduction: false; // Strictly false by architecture
  updatedBy: string;
  updatedAt: string;
}

export type AsamDeviceKeyAlgorithm = 'ECDSA_P256' | 'HMAC_SHA256';

export type AsamAttestationStatus =
  | 'hardware_keystore_attested'
  | 'hardware_keystore_verified'
  | 'play_integrity_verified'
  | 'os_managed_mdm'
  | 'key_pair_verified'
  | 'app_generated_unattested'
  | 'attestation_unavailable'
  | 'unverified';

export type AsamTabletPresenceAssuranceMode =
  | 'independent_gps_verified'
  | 'fixed_school_perimeter_corroborated'
  | 'admin_reviewed';

export interface AsamRegisteredDevice {
  deviceId: string;
  tenantId: string;
  schoolInstanceId: string;
  teacherId: string;
  csuid?: string;
  employmentAssociationId?: string;
  deviceType: AsamDeviceType;
  platform: AsamDevicePlatform;
  displayName: string;
  /** Cryptographically registered application/device identifier (never IMEI/MAC/SIM serial). */
  hardwareIdentifier: string;
  keyAlgorithm?: AsamDeviceKeyAlgorithm;
  publicKeyPem?: string;
  credentialFingerprint?: string;
  osVersion?: string;
  appVersion?: string;
  mdmManaged: boolean;
  attestationLevel: 'hardware_backed' | 'os_managed' | 'app_signed';
  attestationStatus?: AsamAttestationStatus;
  presenceAssuranceMode?: AsamTabletPresenceAssuranceMode;
  status: AsamDeviceStatus;
  signingSecretHash: string; // Never expose plaintext secret after issuance
  registeredBy: string;
  registeredAt: string;
  lastVerifiedAt?: string;
  revokedAt?: string;
  revokedBy?: string;
  revocationReason?: string;
  replacedByDeviceId?: string;
  reassignedFromTeacherId?: string;
  reassignedAt?: string;
}

export interface AsamDeviceReplacementEntry {
  replacementId: string;
  deviceType: AsamDeviceType;
  previousDeviceId: string;
  newDeviceId: string;
  reason: string;
  performedBy: string;
  performedAt: string;
}

export interface AsamTwinDevicePairing {
  pairingId: string;
  tenantId: string;
  schoolInstanceId: string;
  teacherId: string;
  csuid?: string;
  employmentAssociationId?: string;
  schoolWorkstationDeviceId: string;
  personalMobileDeviceId: string;
  commissioningTransactionId?: string;
  teacherAuthorisedAt?: string;
  expiresAt?: string;
  status: AsamPairingStatus;
  createdBy: string;
  createdAt: string;
  lastSuccessfulVerificationAt?: string;
  revokedAt?: string;
  revokedBy?: string;
  revocationReason?: string;
  replacementHistory: AsamDeviceReplacementEntry[];
}

export interface AsamDeviceEventPayload {
  eventId: string;
  nonce: string;
  deviceId: string;
  teacherId: string;
  eventType: AsamLocationEventType;
  eventOccurredAt: string;
  coordinates?: AsamGeoPoint;
  accuracyMeters?: number;
  isMockLocationFlagged?: boolean;
  isOfflineQueued?: boolean;
  deviceAttestationToken?: string;
  reasonDetail?: string;
  signatureAlgorithm?: AsamDeviceKeyAlgorithm;
  signature?: string; // ECDSA-P256-SHA256 (base64/hex) or HMAC-SHA256 (hex) over canonical payload
}

// ============================================================================
// Simplified Teacher Mobile Onboarding, Geolocation Consent & QR Commissioning
// ============================================================================

export interface AsamPhoneOtpChallengeReceipt {
  challengeId: string;
  phoneMasked: string;
  phoneE164?: string;
  deliveryChannel: 'sms' | 'whatsapp' | 'in_app_preview';
  expiresAt: string;
  resendAvailableAt: string;
  maxAttempts: number;
  /** Only populated in non-production local/test environments when SMS provider is absent. */
  devPreviewCode?: string;
}

export interface AsamPhoneOtpVerificationResult {
  verified: true;
  onboardingToken: string;
  registrationChallenge: string;
  expiresAt: string;
  teacherId: string;
  csuid: string;
  teacherFullName: string;
  tenantId: string;
  schoolInstanceId: string;
  schoolName: string;
  employmentAssociationId: string;
  employmentStatus: 'active';
  existingActiveMobileDeviceId?: string;
  existingActivePairingId?: string;
}

export interface AsamLocationConsentRecord {
  consentId: string;
  tenantId: string;
  schoolInstanceId: string;
  teacherId: string;
  csuid: string;
  privacyNoticeVersion: string;
  purposeDisclosed: boolean;
  consentGranted: boolean;
  consentedAt?: string;
  revokedAt?: string;
  foregroundPermissionStatus: 'granted' | 'denied' | 'prompt' | 'unavailable';
  backgroundPermissionStatus: 'granted' | 'denied' | 'prompt' | 'not_supported_pwa' | 'unavailable';
  notificationPermissionStatus: 'granted' | 'denied' | 'not_requested';
  locationServicesEnabled: boolean;
  lastReadinessCheckAt?: string;
  lastReadinessOutcome?: 'ready_inside_campus' | 'ready_outside_campus' | 'blocked_prerequisites';
  updatedAt: string;
}

export interface AsamLocationReadinessResult {
  ready: boolean;
  monitoringEnabled: boolean;
  consentGranted: boolean;
  permissionsGranted: boolean;
  locationServicesEnabled: boolean;
  freshFixAvailable: boolean;
  insideSchoolBoundary: boolean;
  accuracyMeters?: number;
  geofenceEvaluation: AsamGeofenceEvaluation;
  remediationSteps: string[];
  checkedAt: string;
  summary: string;
}

export type AsamQrCommissioningStatus =
  | 'pending_scan'
  | 'teacher_approved'
  | 'completed'
  | 'teacher_rejected'
  | 'cancelled'
  | 'expired';

export interface AsamQrCommissioningTransaction {
  transactionId: string;
  tenantId: string;
  schoolInstanceId: string;
  schoolName: string;
  teacherId: string;
  csuid: string;
  teacherFullName: string;
  employmentAssociationId: string;
  workstationDisplayName: string;
  status: AsamQrCommissioningStatus;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  approvedAt?: string;
  approvedByMobileDeviceId?: string;
  completedAt?: string;
  registeredTabletDeviceId?: string;
  pairingId?: string;
  cancelledAt?: string;
  cancelledBy?: string;
  rejectionReason?: string;
}

export interface AsamTeacherOnboardingStatus {
  teacherId: string;
  csuid?: string;
  fullName?: string;
  phoneMasked?: string;
  phoneVerified: boolean;
  phoneVerifiedAt?: string;
  employmentAssociationId?: string;
  employmentStatus: 'active' | 'pending' | 'suspended' | 'terminated' | 'revoked' | 'missing';
  activeMobileDevice?: AsamRegisteredDevice;
  activeWorkstationTablet?: AsamRegisteredDevice;
  activePairing?: AsamTwinDevicePairing;
  locationConsent?: AsamLocationConsentRecord;
  pendingQrTransaction?: AsamQrCommissioningTransaction;
  attendanceMonitoringReady: boolean;
  missingPrerequisites: string[];
}

export interface AsamGeofenceEvaluation {
  outcome: 'inside_polygon' | 'inside_uncertainty_buffer' | 'outside_polygon' | 'uncertain_low_accuracy' | 'no_coordinates';
  matchedCampusId?: string;
  matchedCampusName?: string;
  distanceToBoundaryMeters?: number;
  accuracyMeters?: number;
  requiresConfirmation: boolean;
}

export interface AsamLocationEvent {
  recordId: string;
  eventId: string;
  nonce: string;
  tenantId: string;
  schoolInstanceId: string;
  teacherId: string;
  deviceId: string;
  deviceType: AsamDeviceType;
  eventType: AsamLocationEventType;
  eventOccurredAt: string;
  serverReceivedAt: string;
  isOfflineQueued: boolean;
  offlineDelaySeconds: number;
  signatureVerified: boolean;
  geofenceEvaluation: AsamGeofenceEvaluation;
  integrityFlags: string[];
  reconciledAttendanceDate: string; // YYYY-MM-DD
  reconciliationStatus: 'processed' | 'pending_reconciliation' | 'duplicate_ignored' | 'flagged_exception';
}

export interface AsamWorkstationSession {
  sessionId: string;
  tenantId: string;
  schoolInstanceId: string;
  teacherId: string;
  workstationDeviceId: string;
  pairingId: string;
  campusId: string;
  attendanceDate: string; // YYYY-MM-DD
  status: AsamWorkstationSessionStatus;
  activatedAt: string;
  closedAt?: string;
  lastPerimeterVerifiedAt: string;
  consecutiveOutsideReadings: number;
  breachLockedAt?: string;
  breachReason?: string;
  restoredBy?: string;
  restoredAt?: string;
  restorationNote?: string;
  closureNote?: string;
  presenceAssuranceMode?: AsamTabletPresenceAssuranceMode;
}

export interface AsamExeatRequest {
  exeatId: string;
  tenantId: string;
  schoolInstanceId: string;
  teacherId: string;
  attendanceDate: string; // YYYY-MM-DD
  reason: string;
  destination: string;
  requestedDepartureAt: string;
  expectedReturnAt: string;
  supportingDocumentRef?: string;
  status: AsamExeatStatus;
  approvedDepartureAt?: string;
  approvedReturnAt?: string;
  actualDepartureEventId?: string;
  actualDepartureAt?: string;
  actualReturnEventId?: string;
  actualReturnAt?: string;
  lateReturnMinutes?: number;
  decisions: AsamExeatDecision[];
  createdAt: string;
  updatedAt: string;
}

export interface AsamExeatDecision {
  decisionId: string;
  action: 'approve' | 'reject' | 'request_clarification' | 'modify_conditions' | 'revoke';
  decidedBy: string;
  decidedByName: string;
  decidedAt: string;
  note: string;
  modifiedDepartureAt?: string;
  modifiedReturnAt?: string;
}

export interface AsamBiometricCorroborationEvent {
  corroborationId: string;
  tenantId: string;
  schoolInstanceId: string;
  teacherId: string;
  attendanceDate: string;
  biometricDeviceId: string; // Links to existing attendance.devices
  entranceId?: string;
  templateDigestHash: string; // Protected digest only — NEVER raw fingerprint images
  verifiedAt: string;
  serverReceivedAt: string;
  verificationMethod: 'fingerprint_terminal_match';
  confidenceScore: number;
}

export interface AsamAttendanceException {
  exceptionId: string;
  tenantId: string;
  schoolInstanceId: string;
  teacherId: string;
  attendanceDate: string;
  recordId?: string;
  code:
    | 'UNAUTHORISED_DEPARTURE'
    | 'WORKSTATION_GEOFENCE_BREACH'
    | 'MISSING_WORKSTATION_ACTIVATION'
    | 'INCOMPLETE_WORKSTATION_CLOSURE'
    | 'LATE_EXEAT_RETURN'
    | 'LOCATION_PERMISSION_REVOKED'
    | 'LOCATION_UNAVAILABLE'
    | 'LOCATION_INTEGRITY_WARNING'
    | 'OFFLINE_SYNC_RECONCILIATION_REQUIRED'
    | 'BIOMETRIC_CORROBORATION_MISSING'
    | 'WORKSTATION_ACTIVE_WHILE_PHONE_OUTSIDE'
    | 'PHYSICAL_PRESENCE_DISCREPANCY'
    | 'UNAUTHORIZED_DEVICE_USE_ATTEMPT';
  severity: AsamExceptionSeverity;
  status: AsamExceptionStatus;
  summary: string; // Non-accusatory neutral factual wording
  details: string;
  createdAt: string;
  dispute?: {
    disputedAt: string;
    disputedByTeacherId: string;
    reason: string;
    evidenceNote?: string;
  };
  resolution?: {
    resolvedAt: string;
    resolvedBy: string;
    resolvedByName: string;
    outcome: 'resolved' | 'dismissed';
    note: string;
  };
}

export interface AsamRecordCorrection {
  correctionId: string;
  tenantId: string;
  schoolInstanceId: string;
  recordId: string;
  teacherId: string;
  attendanceDate: string;
  originalClassification: AsamAttendanceClassification;
  originalVerificationState: AsamVerificationState;
  correctedClassification: AsamAttendanceClassification;
  correctedVerificationState: AsamVerificationState;
  reason: string;
  correctedBy: string;
  correctedByName: string;
  approvedBy?: string;
  correctedAt: string;
}

export interface AsamFraudAnomalySignal {
  signalId: string;
  tenantId: string;
  schoolInstanceId: string;
  teacherId: string;
  attendanceDate: string;
  category: AsamFraudAnomalyCategory;
  severity: AsamExceptionSeverity;
  neutralDescription: string; // Strictly non-accusatory for human review
  evidenceRefs: string[];
  detectedAt: string;
  reviewStatus: 'pending_investigation' | 'reviewed_benign' | 'escalated_for_hr_review';
  reviewedBy?: string;
  reviewedAt?: string;
  reviewNote?: string;
}

export interface AsamDailyAttendanceRecord {
  recordId: string;
  tenantId: string;
  schoolInstanceId: string;
  teacherId: string;
  attendanceDate: string; // YYYY-MM-DD
  campusId?: string;
  verificationModeApplied: AsamVerificationMode;
  biometricRequiredForRecord: boolean;
  verificationState: AsamVerificationState;
  classification: AsamAttendanceClassification;
  lifecycleStatus: 'OPEN' | 'CLOSED' | 'PENDING_REVIEW';
  phoneArrivalAt?: string;
  workstationActivatedAt?: string;
  workstationClosedAt?: string;
  phoneFinalDepartureAt?: string;
  activeWorkstationSessionId?: string;
  workstationPresenceAssuranceMode?: AsamTabletPresenceAssuranceMode;
  biometricCorroborationId?: string;
  biometricVerifiedAt?: string;
  exeatIds: string[];
  exceptionIds: string[];
  correctionIds: string[];
  movementTimeline: Array<{
    timestamp: string;
    source: 'personal_mobile_phone' | 'school_workstation_tablet' | 'biometric_terminal' | 'exeat_workflow' | 'admin_correction';
    eventType: string;
    summary: string;
    referenceId: string;
  }>;
  createdAt: string;
  updatedAt: string;
}

export interface AsamNotificationItem {
  notificationId: string;
  tenantId: string;
  schoolInstanceId: string;
  recipientType: 'teacher' | 'school_admin';
  recipientId: string;
  category:
    | 'attendance_verified'
    | 'exeat_update'
    | 'exception_flagged'
    | 'workstation_breach'
    | 'device_pairing_change'
    | 'location_permission_warning'
    | 'dispute_submitted'
    | 'correction_applied';
  title: string;
  message: string;
  createdAt: string;
  read: boolean;
  referenceId?: string;
}

export interface AsamAuditLogEntry {
  auditId: string;
  tenantId: string;
  schoolInstanceId: string;
  actorId: string;
  actorRole: string;
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface AsamDailyOverviewMetrics {
  attendanceDate: string;
  totalActiveStaff: number;
  verifiedPresentCount: number;
  earlyArrivalCount: number;
  onTimeCount: number;
  lateArrivalCount: number;
  authorisedOffSiteCount: number;
  unauthorisedDepartureCount: number;
  workstationBreachCount: number;
  incompleteClosureCount: number;
  pendingVerificationCount: number;
  locationUnavailableCount: number;
  approvedLeaveCount: number;
  absentCount: number;
  openExceptionsCount: number;
  pendingExeatsCount: number;
  pendingFraudReviewCount: number;
}

export interface AsamAnalyticsReport {
  tenantId: string;
  schoolInstanceId: string;
  period: 'daily' | 'weekly' | 'monthly' | 'termly' | 'session';
  fromDate: string;
  toDate: string;
  totalRecords: number;
  punctualityRatePercent: number;
  lateArrivalRatePercent: number;
  authorisedOffSiteCount: number;
  unauthorisedDepartureCount: number;
  workstationBreachCount: number;
  incompleteClosureCount: number;
  biometricCorroboratedCount: number;
  departmentBreakdown: Array<{
    department: string;
    totalStaffRecords: number;
    onTimeOrEarlyCount: number;
    lateCount: number;
    exceptionCount: number;
  }>;
  campusBreakdown: Array<{
    campusId: string;
    campusName: string;
    totalRecords: number;
    verifiedCount: number;
    breachCount: number;
  }>;
}

export interface AsamCommissioningStep {
  stepKey:
    | 'geofence_polygon_verified'
    | 'policy_and_mode_configured'
    | 'pilot_devices_paired'
    | 'privacy_notice_published'
    | 'admin_and_teacher_training_completed'
    | 'human_production_activation_approved';
  label: string;
  completed: boolean;
  completedBy?: string;
  completedAt?: string;
  evidenceNote?: string;
}

export interface AsamCommissioningState {
  tenantId: string;
  schoolInstanceId: string;
  pilotModeActive: boolean;
  productionActivated: boolean;
  productionApprovedBy?: string;
  productionApprovedAt?: string;
  steps: AsamCommissioningStep[];
}

export interface AsamActorContext {
  tenantId: string;
  schoolInstanceId: string;
  actorId: string;
  actorName: string;
  actorRole: 'school_admin' | 'principal' | 'hr_officer' | 'teacher' | 'device_gateway';
  productOrigin?: 'curriculum_flow_school_instance' | 'school_admin_suite' | 'teachers_suite_standalone';
}
