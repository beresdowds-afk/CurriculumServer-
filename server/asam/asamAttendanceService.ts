import crypto from 'node:crypto';
import type {
  AsamActorContext,
  AsamAnalyticsReport,
  AsamApprovedLeave,
  AsamAttendanceClassification,
  AsamAttendanceException,
  AsamAttestationStatus,
  AsamAuditLogEntry,
  AsamBiometricCorroborationEvent,
  AsamCampusGeofence,
  AsamCommissioningState,
  AsamCommissioningStep,
  AsamDailyAttendanceRecord,
  AsamDailyOverviewMetrics,
  AsamDeviceEventPayload,
  AsamDeviceKeyAlgorithm,
  AsamDevicePlatform,
  AsamDeviceType,
  AsamExeatDecision,
  AsamExeatRequest,
  AsamFraudAnomalyCategory,
  AsamFraudAnomalySignal,
  AsamGeoPoint,
  AsamLocationEvent,
  AsamNotificationItem,
  AsamPolicyConfiguration,
  AsamRecordCorrection,
  AsamRegisteredDevice,
  AsamScheduleRule,
  AsamStaffProfile,
  AsamTabletPresenceAssuranceMode,
  AsamTwinDevicePairing,
  AsamVerificationMode,
  AsamVerificationState,
  AsamWorkstationSession,
} from '../../packages/shared-types/src/asamAttendance';
import {
  detectLocationIntegrityWarnings,
  evaluateMultiCampusGeofence,
  hashSecret,
  validateEcdsaP256PublicKeyPem,
  validatePolygon,
  verifyDeviceEventSignature,
} from './geofenceEngine';

export interface AsamSerializedSchoolState {
  tenantId: string;
  schoolInstanceId: string;
  policy: AsamPolicyConfiguration;
  campuses: AsamCampusGeofence[];
  staff: AsamStaffProfile[];
  approvedLeaves: AsamApprovedLeave[];
  devices: AsamRegisteredDevice[];
  deviceSecrets: Record<string, string>;
  pairings: AsamTwinDevicePairing[];
  locationEvents: AsamLocationEvent[];
  lastDeviceFix: Record<string, { point: AsamGeoPoint; timestampIso: string }>;
  workstationSessions: AsamWorkstationSession[];
  exeats: AsamExeatRequest[];
  biometricCorroborations: AsamBiometricCorroborationEvent[];
  dailyRecords: AsamDailyAttendanceRecord[];
  exceptions: AsamAttendanceException[];
  corrections: AsamRecordCorrection[];
  fraudSignals: AsamFraudAnomalySignal[];
  notifications: AsamNotificationItem[];
  auditLogs: AsamAuditLogEntry[];
  commissioning: AsamCommissioningState;
}

export class AsamDomainError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode = 400, code = 'ASAM_DOMAIN_ERROR') {
    super(message);
    this.name = 'AsamDomainError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

interface SchoolBucket {
  tenantId: string;
  schoolInstanceId: string;
  policy: AsamPolicyConfiguration;
  campuses: Map<string, AsamCampusGeofence>;
  staff: Map<string, AsamStaffProfile>;
  approvedLeaves: Map<string, AsamApprovedLeave>;
  devices: Map<string, AsamRegisteredDevice>;
  deviceSecrets: Map<string, string>; // Server-vaulted secret for HMAC verification (never serialized)
  pairings: Map<string, AsamTwinDevicePairing>;
  locationEvents: AsamLocationEvent[]; // Append-only immutable event ledger
  eventIdempotencyKeys: Map<string, AsamLocationEvent>;
  lastDeviceFix: Map<string, { point: AsamGeoPoint; timestampIso: string }>;
  workstationSessions: Map<string, AsamWorkstationSession>;
  exeats: Map<string, AsamExeatRequest>;
  biometricCorroborations: Map<string, AsamBiometricCorroborationEvent>;
  dailyRecords: Map<string, AsamDailyAttendanceRecord>; // key: `${teacherId}::${attendanceDate}`
  exceptions: Map<string, AsamAttendanceException>;
  corrections: AsamRecordCorrection[]; // Append-only immutable correction ledger
  fraudSignals: Map<string, AsamFraudAnomalySignal>;
  notifications: AsamNotificationItem[];
  auditLogs: AsamAuditLogEntry[]; // Append-only immutable audit ledger
  commissioning: AsamCommissioningState;
}

const ADMIN_ROLES = new Set(['school_admin', 'principal', 'hr_officer']);

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function datePartUtc(isoTimestamp: string): string {
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) {
    throw new AsamDomainError(`Invalid ISO timestamp: ${isoTimestamp}`, 400, 'INVALID_TIMESTAMP');
  }
  return new Date(parsed).toISOString().slice(0, 10);
}

function parseHhMmToMinutes(hhmm: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!match) {
    throw new AsamDomainError(`Invalid HH:MM schedule value: ${hhmm}`, 400, 'INVALID_SCHEDULE_TIME');
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

function timestampMinutesOfDay(isoTimestamp: string): number {
  const d = new Date(isoTimestamp);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

function defaultPolicy(tenantId: string, schoolInstanceId: string, actorId = 'system'): AsamPolicyConfiguration {
  return {
    tenantId,
    schoolInstanceId,
    verificationMode: 'standard',
    conditionalBiometricCategories: [],
    conditionalBiometricEntranceIds: [],
    conditionalBiometricOnRiskFlag: true,
    defaultSchedule: {
      resumptionTime: '08:00',
      closingTime: '15:30',
      earlyArrivalWindowMinutes: 15,
      gracePeriodMinutes: 10,
      workstationActivationWindowMinutes: 30,
    },
    categorySchedules: {
      senior_leadership: {
        resumptionTime: '07:45',
        closingTime: '16:00',
        earlyArrivalWindowMinutes: 15,
        gracePeriodMinutes: 15,
        workstationActivationWindowMinutes: 45,
      },
      part_time_faculty: {
        resumptionTime: '09:00',
        closingTime: '14:00',
        earlyArrivalWindowMinutes: 15,
        gracePeriodMinutes: 15,
        workstationActivationWindowMinutes: 30,
      },
    },
    maxAllowedGpsAccuracyMeters: 50,
    boundaryUncertaintyToleranceMeters: 25,
    workstationBreachConfirmationReadings: 2,
    offlineSyncMaxAgeHours: 48,
    requireSignedDeviceEvents: false,
    ndpaRetentionDays: 1095,
    privacyNoticeVersion: 'v1.0-ndpa-2023',
    privacyNoticeSummary:
      'Event-based campus boundary verification only (entry, exit, and workstation activation). Continuous personal GPS tracking trails and raw fingerprint images are never collected or stored.',
    allowAutomaticDisciplinaryDeduction: false,
    updatedBy: actorId,
    updatedAt: new Date().toISOString(),
  };
}

function defaultCommissioningState(tenantId: string, schoolInstanceId: string): AsamCommissioningState {
  return {
    tenantId,
    schoolInstanceId,
    pilotModeActive: true,
    productionActivated: false,
    steps: [
      {
        stepKey: 'geofence_polygon_verified',
        label: 'Campus polygon geofences mapped and field-verified',
        completed: false,
      },
      {
        stepKey: 'policy_and_mode_configured',
        label: 'School schedules and biometric verification mode configured',
        completed: false,
      },
      {
        stepKey: 'pilot_devices_paired',
        label: 'Pilot staff workstation tablets and mobile phones paired',
        completed: false,
      },
      {
        stepKey: 'privacy_notice_published',
        label: 'NDPA 2023 staff privacy notice and dispute workflow published',
        completed: false,
      },
      {
        stepKey: 'admin_and_teacher_training_completed',
        label: 'School administrator and teacher commissioning walkthrough completed',
        completed: false,
      },
      {
        stepKey: 'human_production_activation_approved',
        label: 'Explicit human executive approval recorded for production activation',
        completed: false,
      },
    ],
  };
}

export class AsamAttendanceService {
  private readonly schools = new Map<string, SchoolBucket>();

  private bucketKey(tenantId: string, schoolInstanceId: string): string {
    return `${tenantId}::${schoolInstanceId}`;
  }

  private assertAuthorizedOrigin(actor: AsamActorContext): void {
    if (!actor.tenantId || !actor.schoolInstanceId || !actor.actorId) {
      throw new AsamDomainError('Tenant, school instance, and authenticated actor context are required.', 401, 'MISSING_ACTOR_CONTEXT');
    }
    if (actor.productOrigin === 'teachers_suite_standalone') {
      throw new AsamDomainError(
        'ASAM staff attendance is strictly a School Administration Suite capability and is unavailable in the standalone Teacher’s Suite.',
        403,
        'PRODUCT_BOUNDARY_VIOLATION',
      );
    }
  }

  private assertAdmin(actor: AsamActorContext): void {
    this.assertAuthorizedOrigin(actor);
    if (!ADMIN_ROLES.has(actor.actorRole)) {
      throw new AsamDomainError('School administrator authorization is required for this ASAM operation.', 403, 'ADMIN_ROLE_REQUIRED');
    }
  }

  private assertTeacherOrAdminForStaff(actor: AsamActorContext, teacherId: string): void {
    this.assertAuthorizedOrigin(actor);
    if (ADMIN_ROLES.has(actor.actorRole) || actor.actorRole === 'device_gateway') return;
    if (actor.actorRole === 'teacher' && actor.actorId === teacherId) return;
    throw new AsamDomainError('You are not authorized to access another staff member’s attendance records or devices.', 403, 'STAFF_SCOPE_VIOLATION');
  }

  private getOrCreateBucket(tenantId: string, schoolInstanceId: string, actorId = 'system'): SchoolBucket {
    const key = this.bucketKey(tenantId, schoolInstanceId);
    let bucket = this.schools.get(key);
    if (!bucket) {
      bucket = {
        tenantId,
        schoolInstanceId,
        policy: defaultPolicy(tenantId, schoolInstanceId, actorId),
        campuses: new Map(),
        staff: new Map(),
        approvedLeaves: new Map(),
        devices: new Map(),
        deviceSecrets: new Map(),
        pairings: new Map(),
        locationEvents: [],
        eventIdempotencyKeys: new Map(),
        lastDeviceFix: new Map(),
        workstationSessions: new Map(),
        exeats: new Map(),
        biometricCorroborations: new Map(),
        dailyRecords: new Map(),
        exceptions: new Map(),
        corrections: [],
        fraudSignals: new Map(),
        notifications: [],
        auditLogs: [],
        commissioning: defaultCommissioningState(tenantId, schoolInstanceId),
      };
      this.schools.set(key, bucket);
    }
    return bucket;
  }

  private appendAudit(
    bucket: SchoolBucket,
    actor: AsamActorContext,
    action: string,
    entityType: string,
    entityId: string,
    summary: string,
    metadata: Record<string, unknown> = {},
    timestampIso?: string,
  ): AsamAuditLogEntry {
    const entry: AsamAuditLogEntry = {
      auditId: makeId('aud'),
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      action,
      entityType,
      entityId,
      summary,
      metadata,
      createdAt: timestampIso || new Date().toISOString(),
    };
    bucket.auditLogs.push(entry);
    return entry;
  }

  private pushNotification(
    bucket: SchoolBucket,
    params: Omit<AsamNotificationItem, 'notificationId' | 'tenantId' | 'schoolInstanceId' | 'read' | 'createdAt'> & {
      createdAt?: string;
    },
  ): AsamNotificationItem {
    const item: AsamNotificationItem = {
      notificationId: makeId('ntf'),
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      recipientType: params.recipientType,
      recipientId: params.recipientId,
      category: params.category,
      title: params.title,
      message: params.message,
      referenceId: params.referenceId,
      read: false,
      createdAt: params.createdAt || new Date().toISOString(),
    };
    bucket.notifications.push(item);
    return item;
  }

  private createException(
    bucket: SchoolBucket,
    params: {
      teacherId: string;
      attendanceDate: string;
      recordId?: string;
      code: AsamAttendanceException['code'];
      severity: AsamAttendanceException['severity'];
      summary: string;
      details: string;
      createdAt?: string;
    },
  ): AsamAttendanceException {
    const ex: AsamAttendanceException = {
      exceptionId: makeId('exc'),
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      teacherId: params.teacherId,
      attendanceDate: params.attendanceDate,
      recordId: params.recordId,
      code: params.code,
      severity: params.severity,
      status: 'open',
      summary: params.summary,
      details: params.details,
      createdAt: params.createdAt || new Date().toISOString(),
    };
    bucket.exceptions.set(ex.exceptionId, ex);
    const recKey = `${params.teacherId}::${params.attendanceDate}`;
    const rec = bucket.dailyRecords.get(recKey);
    if (rec && !rec.exceptionIds.includes(ex.exceptionId)) {
      rec.exceptionIds.push(ex.exceptionId);
      rec.updatedAt = ex.createdAt;
    }
    return ex;
  }

  private createFraudSignal(
    bucket: SchoolBucket,
    params: {
      teacherId: string;
      attendanceDate: string;
      category: AsamFraudAnomalyCategory;
      severity: AsamFraudAnomalySignal['severity'];
      neutralDescription: string;
      evidenceRefs: string[];
      detectedAt?: string;
    },
  ): AsamFraudAnomalySignal {
    const signal: AsamFraudAnomalySignal = {
      signalId: makeId('sig'),
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      teacherId: params.teacherId,
      attendanceDate: params.attendanceDate,
      category: params.category,
      severity: params.severity,
      neutralDescription: params.neutralDescription,
      evidenceRefs: params.evidenceRefs,
      detectedAt: params.detectedAt || new Date().toISOString(),
      reviewStatus: 'pending_investigation',
    };
    bucket.fraudSignals.set(signal.signalId, signal);
    return signal;
  }

  private resolveEffectiveSchedule(bucket: SchoolBucket, teacherId: string, campusId?: string): AsamScheduleRule {
    const profile = bucket.staff.get(teacherId);
    if (profile?.scheduleOverride) return profile.scheduleOverride;
    if (profile && bucket.policy.categorySchedules[profile.staffCategory]) {
      return bucket.policy.categorySchedules[profile.staffCategory]!;
    }
    const targetCampusId = campusId || profile?.assignedCampusId;
    if (targetCampusId) {
      const campus = bucket.campuses.get(targetCampusId);
      if (campus?.scheduleOverride) return campus.scheduleOverride;
    }
    return bucket.policy.defaultSchedule;
  }

  private isBiometricRequiredForTeacher(
    bucket: SchoolBucket,
    teacherId: string,
    campusId?: string,
    entranceId?: string,
  ): boolean {
    const mode = bucket.policy.verificationMode;
    if (mode === 'standard') return false;
    if (mode === 'enhanced') return true;

    // Conditional mode
    const profile = bucket.staff.get(teacherId);
    if (profile?.biometricRequiredOverride === true) return true;
    if (profile?.biometricRequiredOverride === false) return false;
    if (profile && bucket.policy.conditionalBiometricCategories.includes(profile.staffCategory)) {
      return true;
    }
    if (entranceId && bucket.policy.conditionalBiometricEntranceIds.includes(entranceId)) {
      return true;
    }
    if (campusId) {
      const campus = bucket.campuses.get(campusId);
      if (campus?.entrances.some((e) => e.entranceId === entranceId && e.biometricTerminalRequired)) {
        return true;
      }
    }
    if (bucket.policy.conditionalBiometricOnRiskFlag) {
      const hasOpenRisk = Array.from(bucket.fraudSignals.values()).some(
        (s) => s.teacherId === teacherId && s.reviewStatus === 'pending_investigation',
      );
      if (hasOpenRisk) return true;
    }
    return false;
  }

  private classifyArrivalTiming(
    arrivalIso: string,
    schedule: AsamScheduleRule,
  ): 'EARLY_ARRIVAL' | 'ON_TIME' | 'LATE_ARRIVAL' {
    const arrivalMins = timestampMinutesOfDay(arrivalIso);
    const resumptionMins = parseHhMmToMinutes(schedule.resumptionTime);
    if (arrivalMins <= resumptionMins - schedule.earlyArrivalWindowMinutes) {
      return 'EARLY_ARRIVAL';
    }
    if (arrivalMins <= resumptionMins + schedule.gracePeriodMinutes) {
      return 'ON_TIME';
    }
    return 'LATE_ARRIVAL';
  }

  private getOrCreateDailyRecord(
    bucket: SchoolBucket,
    teacherId: string,
    attendanceDate: string,
    campusId?: string,
    nowIso?: string,
  ): AsamDailyAttendanceRecord {
    const key = `${teacherId}::${attendanceDate}`;
    let record = bucket.dailyRecords.get(key);
    const timestamp = nowIso || new Date().toISOString();
    if (!record) {
      const bioRequired = this.isBiometricRequiredForTeacher(bucket, teacherId, campusId);
      record = {
        recordId: makeId('att'),
        tenantId: bucket.tenantId,
        schoolInstanceId: bucket.schoolInstanceId,
        teacherId,
        attendanceDate,
        campusId: campusId || bucket.staff.get(teacherId)?.assignedCampusId,
        verificationModeApplied: bucket.policy.verificationMode,
        biometricRequiredForRecord: bioRequired,
        verificationState: 'PENDING_RECONCILIATION',
        classification: 'PENDING_VERIFICATION',
        lifecycleStatus: 'OPEN',
        exeatIds: [],
        exceptionIds: [],
        correctionIds: [],
        movementTimeline: [],
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      bucket.dailyRecords.set(key, record);
    }
    return record;
  }

  private findActivePairingForTeacher(bucket: SchoolBucket, teacherId: string): AsamTwinDevicePairing | undefined {
    return Array.from(bucket.pairings.values()).find((p) => p.teacherId === teacherId && p.status === 'active');
  }

  private isTeacherOnApprovedLeave(bucket: SchoolBucket, teacherId: string, attendanceDate: string): AsamApprovedLeave | undefined {
    return Array.from(bucket.approvedLeaves.values()).find(
      (l) => l.teacherId === teacherId && attendanceDate >= l.startDate && attendanceDate <= l.endDate,
    );
  }

  // ==========================================================================
  // 1. POLICY & SCHEDULE CONFIGURATION
  // ==========================================================================

  getPolicy(actor: AsamActorContext): AsamPolicyConfiguration {
    this.assertAuthorizedOrigin(actor);
    return { ...this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId).policy };
  }

  configurePolicy(
    actor: AsamActorContext,
    updates: Partial<Omit<AsamPolicyConfiguration, 'tenantId' | 'schoolInstanceId' | 'allowAutomaticDisciplinaryDeduction' | 'updatedBy' | 'updatedAt'>>,
  ): AsamPolicyConfiguration {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    if (updates.defaultSchedule) {
      parseHhMmToMinutes(updates.defaultSchedule.resumptionTime);
      parseHhMmToMinutes(updates.defaultSchedule.closingTime);
    }
    if (updates.maxAllowedGpsAccuracyMeters !== undefined && (updates.maxAllowedGpsAccuracyMeters < 5 || updates.maxAllowedGpsAccuracyMeters > 250)) {
      throw new AsamDomainError('GPS accuracy threshold must be between 5 and 250 meters.', 400, 'INVALID_GPS_THRESHOLD');
    }
    bucket.policy = {
      ...bucket.policy,
      ...updates,
      defaultSchedule: updates.defaultSchedule ? { ...updates.defaultSchedule } : bucket.policy.defaultSchedule,
      categorySchedules: updates.categorySchedules
        ? { ...bucket.policy.categorySchedules, ...updates.categorySchedules }
        : bucket.policy.categorySchedules,
      allowAutomaticDisciplinaryDeduction: false,
      updatedBy: actor.actorId,
      updatedAt: new Date().toISOString(),
    };

    this.appendAudit(
      bucket,
      actor,
      'POLICY_CONFIGURED',
      'policy',
      bucket.schoolInstanceId,
      `Updated ASAM verification mode to ${bucket.policy.verificationMode} and school schedule rules.`,
      { verificationMode: bucket.policy.verificationMode, maxAllowedGpsAccuracyMeters: bucket.policy.maxAllowedGpsAccuracyMeters },
    );

    return { ...bucket.policy };
  }

  // ==========================================================================
  // 2. MULTI-CAMPUS POLYGON GEOFENCE MANAGEMENT
  // ==========================================================================

  registerCampusGeofence(
    actor: AsamActorContext,
    input: {
      campusId?: string;
      name: string;
      code: string;
      address: string;
      timezone?: string;
      polygon: AsamGeoPoint[];
      entrances?: AsamCampusGeofence['entrances'];
      scheduleOverride?: AsamScheduleRule;
      active?: boolean;
    },
  ): AsamCampusGeofence {
    this.assertAdmin(actor);
    const validation = validatePolygon(input.polygon);
    if (!validation.valid) {
      throw new AsamDomainError(validation.reason || 'Invalid polygon.', 400, 'INVALID_GEOFENCE_POLYGON');
    }
    if (input.scheduleOverride) {
      parseHhMmToMinutes(input.scheduleOverride.resumptionTime);
      parseHhMmToMinutes(input.scheduleOverride.closingTime);
    }
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const now = new Date().toISOString();
    const campusId = input.campusId || makeId('cmp');
    const existing = bucket.campuses.get(campusId);
    const campus: AsamCampusGeofence = {
      campusId,
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      name: input.name.trim(),
      code: input.code.trim().toUpperCase(),
      address: input.address.trim(),
      timezone: input.timezone || 'Africa/Lagos',
      polygon: input.polygon.map((p) => ({ lat: p.lat, lng: p.lng })),
      entrances: input.entrances || [],
      scheduleOverride: input.scheduleOverride,
      active: input.active ?? true,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    bucket.campuses.set(campusId, campus);
    this.appendAudit(
      bucket,
      actor,
      existing ? 'CAMPUS_GEOFENCE_UPDATED' : 'CAMPUS_GEOFENCE_CREATED',
      'campus_geofence',
      campusId,
      `${existing ? 'Updated' : 'Registered'} campus polygon geofence "${campus.name}" (${campus.polygon.length} vertices).`,
      { code: campus.code, vertexCount: campus.polygon.length },
    );
    return campus;
  }

  listCampusGeofences(actor: AsamActorContext): AsamCampusGeofence[] {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    return Array.from(bucket.campuses.values());
  }

  // ==========================================================================
  // 3. STAFF PROFILES & APPROVED LEAVE
  // ==========================================================================

  registerStaffProfile(
    actor: AsamActorContext,
    input: {
      teacherId: string;
      staffCode: string;
      fullName: string;
      email: string;
      department: string;
      staffCategory: AsamStaffProfile['staffCategory'];
      assignedCampusId: string;
      scheduleOverride?: AsamScheduleRule;
      timetableFirstPeriodTime?: string;
      biometricRequiredOverride?: boolean;
    },
  ): AsamStaffProfile {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    if (!bucket.campuses.has(input.assignedCampusId)) {
      throw new AsamDomainError(`Assigned campus ${input.assignedCampusId} does not exist in this school instance.`, 400, 'CAMPUS_NOT_FOUND');
    }
    const now = new Date().toISOString();
    const existing = bucket.staff.get(input.teacherId);
    const profile: AsamStaffProfile = {
      teacherId: input.teacherId,
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      staffCode: input.staffCode.trim(),
      fullName: input.fullName.trim(),
      email: input.email.trim().toLowerCase(),
      department: input.department.trim(),
      staffCategory: input.staffCategory,
      assignedCampusId: input.assignedCampusId,
      scheduleOverride: input.scheduleOverride,
      timetableFirstPeriodTime: input.timetableFirstPeriodTime,
      biometricRequiredOverride: input.biometricRequiredOverride,
      active: true,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    bucket.staff.set(profile.teacherId, profile);
    this.appendAudit(bucket, actor, 'STAFF_PROFILE_UPSERTED', 'staff_profile', profile.teacherId, `Registered staff profile for ${profile.fullName}.`);
    return profile;
  }

  listStaffProfiles(actor: AsamActorContext): AsamStaffProfile[] {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    if (ADMIN_ROLES.has(actor.actorRole)) {
      return Array.from(bucket.staff.values());
    }
    const self = bucket.staff.get(actor.actorId);
    return self ? [self] : [];
  }

  recordApprovedLeave(
    actor: AsamActorContext,
    input: {
      teacherId: string;
      startDate: string;
      endDate: string;
      leaveType: AsamApprovedLeave['leaveType'];
      reason: string;
    },
  ): AsamApprovedLeave {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    if (!bucket.staff.has(input.teacherId)) {
      throw new AsamDomainError('Teacher profile not found in this school instance.', 404, 'STAFF_NOT_FOUND');
    }
    if (input.endDate < input.startDate) {
      throw new AsamDomainError('Leave end date cannot precede start date.', 400, 'INVALID_LEAVE_DATES');
    }
    const leave: AsamApprovedLeave = {
      leaveId: makeId('lv'),
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      teacherId: input.teacherId,
      startDate: input.startDate,
      endDate: input.endDate,
      leaveType: input.leaveType,
      reason: input.reason.trim(),
      approvedBy: actor.actorId,
      approvedAt: new Date().toISOString(),
    };
    bucket.approvedLeaves.set(leave.leaveId, leave);
    this.appendAudit(bucket, actor, 'APPROVED_LEAVE_RECORDED', 'approved_leave', leave.leaveId, `Recorded approved ${leave.leaveType} leave for ${input.teacherId} (${leave.startDate} to ${leave.endDate}).`);
    return leave;
  }

  // ==========================================================================
  // 4. TDAA DEVICE REGISTRY & TWIN-DEVICE PAIRING SERVICE
  // ==========================================================================

  registerDevice(
    actor: AsamActorContext,
    input: {
      deviceId?: string;
      teacherId: string;
      deviceType: AsamDeviceType;
      platform: AsamDevicePlatform;
      displayName: string;
      hardwareIdentifier: string;
      mdmManaged?: boolean;
      attestationLevel?: AsamRegisteredDevice['attestationLevel'];
      allowPendingReplacement?: boolean;
      allowAuthenticatedSelfRegister?: boolean;
      csuid?: string;
      employmentAssociationId?: string;
      keyAlgorithm?: AsamDeviceKeyAlgorithm;
      publicKeyPem?: string;
      credentialFingerprint?: string;
      osVersion?: string;
      appVersion?: string;
      attestationStatus?: AsamAttestationStatus;
      presenceAssuranceMode?: AsamTabletPresenceAssuranceMode;
    },
  ): { device: AsamRegisteredDevice; signingSecretOnce: string } {
    if (input.allowAuthenticatedSelfRegister) {
      this.assertTeacherOrAdminForStaff(actor, input.teacherId);
    } else {
      this.assertAdmin(actor);
    }
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    if (!bucket.staff.has(input.teacherId)) {
      throw new AsamDomainError('Teacher profile must be registered before binding devices.', 404, 'STAFF_NOT_FOUND');
    }

    const keyAlgorithm: AsamDeviceKeyAlgorithm = input.keyAlgorithm || (input.publicKeyPem ? 'ECDSA_P256' : 'HMAC_SHA256');
    let normalizedPublicKeyPem: string | undefined;
    let credentialFingerprint = input.credentialFingerprint?.trim();

    if (keyAlgorithm === 'ECDSA_P256') {
      const validation = validateEcdsaP256PublicKeyPem(input.publicKeyPem || '');
      if (!validation.valid || !validation.normalizedPem || !validation.fingerprint) {
        throw new AsamDomainError(
          validation.reason || 'Valid ECDSA P-256 SPKI public key is required for cryptographic device identity.',
          400,
          'INVALID_DEVICE_PUBLIC_KEY',
        );
      }
      normalizedPublicKeyPem = validation.normalizedPem;
      credentialFingerprint = validation.fingerprint;
    }

    // Enforce one active device per type per teacher unless creating a replacement
    if (!input.allowPendingReplacement) {
      const existingActiveSameType = Array.from(bucket.devices.values()).find(
        (d) => d.teacherId === input.teacherId && d.deviceType === input.deviceType && d.status === 'active',
      );
      if (existingActiveSameType) {
        throw new AsamDomainError(
          `Teacher ${input.teacherId} already has an active ${input.deviceType} (${existingActiveSameType.deviceId}). Use the controlled device replacement workflow.`,
          409,
          'DUPLICATE_ACTIVE_DEVICE_TYPE',
        );
      }
    }

    // Prevent hardware identifier or cryptographic key fingerprint reuse across active devices in same school
    const existingHardware = Array.from(bucket.devices.values()).find(
      (d) => d.hardwareIdentifier === input.hardwareIdentifier && d.status === 'active',
    );
    if (existingHardware) {
      throw new AsamDomainError(
        `Device identifier ${input.hardwareIdentifier} is already actively bound to ${existingHardware.teacherId}.`,
        409,
        'HARDWARE_ALREADY_BOUND',
      );
    }

    if (credentialFingerprint) {
      const existingKeyOwner = Array.from(bucket.devices.values()).find(
        (d) => d.credentialFingerprint === credentialFingerprint && d.status === 'active',
      );
      if (existingKeyOwner) {
        throw new AsamDomainError(
          `Cryptographic device key fingerprint is already actively registered to device ${existingKeyOwner.deviceId}. Each device must hold a unique key pair.`,
          409,
          'DEVICE_KEY_ALREADY_REGISTERED',
        );
      }
    }

    const deviceId = input.deviceId || makeId(input.deviceType === 'school_workstation_tablet' ? 'tab' : 'mob');
    const signingSecretOnce = crypto.randomBytes(24).toString('hex');
    const now = new Date().toISOString();
    const device: AsamRegisteredDevice = {
      deviceId,
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      teacherId: input.teacherId,
      csuid: input.csuid,
      employmentAssociationId: input.employmentAssociationId,
      deviceType: input.deviceType,
      platform: input.platform,
      displayName: input.displayName.trim(),
      hardwareIdentifier: input.hardwareIdentifier.trim(),
      mdmManaged: input.mdmManaged ?? input.deviceType === 'school_workstation_tablet',
      attestationLevel: input.attestationLevel || (input.deviceType === 'school_workstation_tablet' ? 'os_managed' : 'app_signed'),
      keyAlgorithm,
      publicKeyPem: normalizedPublicKeyPem,
      credentialFingerprint: credentialFingerprint || hashSecret(signingSecretOnce),
      osVersion: input.osVersion?.trim(),
      appVersion: input.appVersion?.trim(),
      attestationStatus: input.attestationStatus || (keyAlgorithm === 'ECDSA_P256' ? 'key_pair_verified' : 'unverified'),
      presenceAssuranceMode:
        input.presenceAssuranceMode ||
        (input.deviceType === 'school_workstation_tablet' ? 'independent_gps_verified' : undefined),
      status: 'active',
      signingSecretHash: hashSecret(signingSecretOnce),
      registeredBy: actor.actorId,
      registeredAt: now,
    };

    bucket.devices.set(deviceId, device);
    bucket.deviceSecrets.set(deviceId, signingSecretOnce);
    this.appendAudit(
      bucket,
      actor,
      'DEVICE_REGISTERED',
      'device',
      deviceId,
      `Registered ${device.deviceType} "${device.displayName}" (${keyAlgorithm}) for teacher ${device.teacherId}.`,
      {
        platform: device.platform,
        mdmManaged: device.mdmManaged,
        keyAlgorithm,
        csuid: device.csuid,
        attestationStatus: device.attestationStatus,
      },
    );

    return { device: { ...device }, signingSecretOnce };
  }

  pairTeacherDevices(
    actor: AsamActorContext,
    input: {
      teacherId: string;
      schoolWorkstationDeviceId: string;
      personalMobileDeviceId: string;
      csuid?: string;
      employmentAssociationId?: string;
      commissioningTransactionId?: string;
      teacherAuthorisedAt?: string;
      expiresAt?: string;
      allowCommissioningSystem?: boolean;
    },
  ): AsamTwinDevicePairing {
    if (input.allowCommissioningSystem) {
      this.assertAuthorizedOrigin(actor);
    } else {
      this.assertAdmin(actor);
    }
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const tablet = bucket.devices.get(input.schoolWorkstationDeviceId);
    const phone = bucket.devices.get(input.personalMobileDeviceId);

    if (!tablet || tablet.status !== 'active' || tablet.deviceType !== 'school_workstation_tablet') {
      throw new AsamDomainError('A valid, active school workstation tablet is required for twin-device pairing.', 400, 'INVALID_WORKSTATION_DEVICE');
    }
    if (!phone || phone.status !== 'active' || phone.deviceType !== 'personal_mobile_phone') {
      throw new AsamDomainError('A valid, active personal mobile phone is required for twin-device pairing.', 400, 'INVALID_PERSONAL_PHONE');
    }
    if (tablet.deviceId === phone.deviceId || (tablet.credentialFingerprint && tablet.credentialFingerprint === phone.credentialFingerprint)) {
      throw new AsamDomainError(
        'Workstation tablet and personal mobile phone must hold distinct cryptographic device identities.',
        409,
        'DUPLICATE_DEVICE_KEY_FOR_PAIRING',
      );
    }
    if (tablet.teacherId !== input.teacherId || phone.teacherId !== input.teacherId) {
      // Flag conflicting identity anomaly for investigation
      this.createFraudSignal(bucket, {
        teacherId: input.teacherId,
        attendanceDate: new Date().toISOString().slice(0, 10),
        category: 'CONFLICTING_IDENTITY_ACROSS_DEVICES',
        severity: 'high',
        neutralDescription: `Attempted twin-device pairing referenced devices assigned to mismatched teacher accounts (${tablet.teacherId} vs ${phone.teacherId}).`,
        evidenceRefs: [tablet.deviceId, phone.deviceId],
      });
      throw new AsamDomainError('Both paired devices must belong to the same authenticated teacher identity.', 409, 'PAIRING_IDENTITY_MISMATCH');
    }

    const existingActive = this.findActivePairingForTeacher(bucket, input.teacherId);
    if (existingActive) {
      throw new AsamDomainError(
        `Teacher ${input.teacherId} already has an active twin-device pairing (${existingActive.pairingId}). Use replacement or revocation.`,
        409,
        'PAIRING_ALREADY_ACTIVE',
      );
    }

    const pairing: AsamTwinDevicePairing = {
      pairingId: makeId('pair'),
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      teacherId: input.teacherId,
      csuid: input.csuid || tablet.csuid || phone.csuid,
      employmentAssociationId: input.employmentAssociationId || tablet.employmentAssociationId || phone.employmentAssociationId,
      schoolWorkstationDeviceId: tablet.deviceId,
      personalMobileDeviceId: phone.deviceId,
      commissioningTransactionId: input.commissioningTransactionId,
      teacherAuthorisedAt: input.teacherAuthorisedAt,
      expiresAt: input.expiresAt,
      status: 'active',
      createdBy: actor.actorId,
      createdAt: new Date().toISOString(),
      replacementHistory: [],
    };
    bucket.pairings.set(pairing.pairingId, pairing);

    this.pushNotification(bucket, {
      recipientType: 'teacher',
      recipientId: input.teacherId,
      category: 'device_pairing_change',
      title: 'Twin-Device Attendance Pairing Active',
      message: `Your school workstation tablet (${tablet.displayName}) and personal phone (${phone.displayName}) are now paired for automated attendance.`,
      referenceId: pairing.pairingId,
    });
    this.appendAudit(
      bucket,
      actor,
      'TWIN_DEVICE_PAIRED',
      'pairing',
      pairing.pairingId,
      `Paired tablet ${tablet.deviceId} and mobile ${phone.deviceId} for ${input.teacherId}.`,
      {
        commissioningTransactionId: pairing.commissioningTransactionId,
        csuid: pairing.csuid,
        expiresAt: pairing.expiresAt,
      },
    );
    return { ...pairing, replacementHistory: [...pairing.replacementHistory] };
  }

  /**
   * Controlled reassignment of an unbound/revoked school workstation tablet to another active teacher
   * within the SAME tenant and school instance. Never permits cross-tenant reassignment or silent
   * takeover of an actively bound device.
   */
  reassignWorkstationDevice(
    actor: AsamActorContext,
    input: {
      deviceId: string;
      newTeacherId: string;
      newCsuid?: string;
      newEmploymentAssociationId?: string;
      reason: string;
      newPublicKeyPem?: string;
      newHardwareIdentifier?: string;
    },
  ): { device: AsamRegisteredDevice; previousTeacherId: string; signingSecretOnce: string } {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const existing = bucket.devices.get(input.deviceId);
    if (!existing) {
      throw new AsamDomainError('Device not found in this school instance.', 404, 'DEVICE_NOT_FOUND');
    }
    if (existing.tenantId !== actor.tenantId || existing.schoolInstanceId !== actor.schoolInstanceId) {
      throw new AsamDomainError('Cross-tenant or cross-school device reassignment is prohibited.', 403, 'CROSS_TENANT_REASSIGNMENT_BLOCKED');
    }
    if (existing.deviceType !== 'school_workstation_tablet') {
      throw new AsamDomainError('Only school-owned workstation tablets can be reassigned to another teacher.', 400, 'ONLY_WORKSTATION_REASSIGNABLE');
    }
    if (existing.status === 'active') {
      throw new AsamDomainError(
        'Device must be explicitly revoked/unbound from its previous teacher before reassignment.',
        409,
        'DEVICE_MUST_BE_UNBOUND_FIRST',
      );
    }
    if (!bucket.staff.has(input.newTeacherId)) {
      throw new AsamDomainError('Target teacher profile does not exist in this school instance.', 404, 'STAFF_NOT_FOUND');
    }
    const existingNewTeacherTablet = Array.from(bucket.devices.values()).find(
      (d) => d.teacherId === input.newTeacherId && d.deviceType === 'school_workstation_tablet' && d.status === 'active',
    );
    if (existingNewTeacherTablet) {
      throw new AsamDomainError(
        `Target teacher ${input.newTeacherId} already has an active workstation tablet (${existingNewTeacherTablet.deviceId}).`,
        409,
        'DUPLICATE_ACTIVE_DEVICE_TYPE',
      );
    }

    const previousTeacherId = existing.teacherId;
    const now = new Date().toISOString();
    const { device: reassignedDevice, signingSecretOnce } = this.registerDevice(actor, {
      teacherId: input.newTeacherId,
      csuid: input.newCsuid,
      employmentAssociationId: input.newEmploymentAssociationId,
      deviceType: 'school_workstation_tablet',
      platform: existing.platform,
      displayName: existing.displayName,
      hardwareIdentifier: input.newHardwareIdentifier || `${existing.hardwareIdentifier}-reassigned-${Date.now().toString(36)}`,
      mdmManaged: existing.mdmManaged,
      attestationLevel: existing.attestationLevel,
      keyAlgorithm: input.newPublicKeyPem ? 'ECDSA_P256' : 'HMAC_SHA256',
      publicKeyPem: input.newPublicKeyPem,
      presenceAssuranceMode: existing.presenceAssuranceMode,
    });

    const stored = bucket.devices.get(reassignedDevice.deviceId)!;
    stored.reassignedFromTeacherId = previousTeacherId;
    stored.reassignedAt = now;
    existing.replacedByDeviceId = stored.deviceId;

    this.appendAudit(
      bucket,
      actor,
      'WORKSTATION_DEVICE_REASSIGNED',
      'device',
      stored.deviceId,
      `Reassigned school workstation tablet from ${previousTeacherId} to ${input.newTeacherId} (${input.reason}).`,
      {
        previousDeviceId: existing.deviceId,
        previousTeacherId,
        newTeacherId: input.newTeacherId,
        reason: input.reason,
      },
      now,
    );

    return { device: { ...stored }, previousTeacherId, signingSecretOnce };
  }

  /**
   * Immediately revokes active devices, pairings, and workstation sessions when a teacher's
   * employment association is suspended or terminated, while preserving all historical records.
   */
  invalidateTeacherDevicesOnEmploymentChange(
    actor: AsamActorContext,
    input: { teacherId: string; status: 'suspended' | 'terminated' | 'revoked'; reason: string },
  ): { revokedDeviceIds: string[]; revokedPairingIds: string[]; terminatedSessionIds: string[] } {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const now = new Date().toISOString();
    const revokedDeviceIds: string[] = [];
    const revokedPairingIds: string[] = [];
    const terminatedSessionIds: string[] = [];

    const staff = bucket.staff.get(input.teacherId);
    if (staff) {
      staff.active = false;
    }

    for (const device of bucket.devices.values()) {
      if (device.teacherId === input.teacherId && device.status === 'active') {
        device.status = 'revoked';
        device.revokedAt = now;
        device.revokedBy = actor.actorId;
        device.revocationReason = `Employment ${input.status}: ${input.reason}`;
        bucket.deviceSecrets.delete(device.deviceId);
        revokedDeviceIds.push(device.deviceId);
      }
    }

    for (const pairing of bucket.pairings.values()) {
      if (pairing.teacherId === input.teacherId && pairing.status === 'active') {
        pairing.status = 'revoked';
        pairing.revokedAt = now;
        pairing.revokedBy = actor.actorId;
        pairing.revocationReason = `Employment ${input.status}: ${input.reason}`;
        revokedPairingIds.push(pairing.pairingId);
      }
    }

    for (const session of bucket.workstationSessions.values()) {
      if (session.teacherId === input.teacherId && session.status === 'active') {
        session.status = 'terminated_admin';
        session.closedAt = now;
        session.closureNote = `Terminated automatically on employment ${input.status}: ${input.reason}`;
        terminatedSessionIds.push(session.sessionId);
      }
    }

    this.appendAudit(
      bucket,
      actor,
      'EMPLOYMENT_CHANGE_DEVICES_INVALIDATED',
      'staff_profile',
      input.teacherId,
      `Invalidated ${revokedDeviceIds.length} active device(s) and ${revokedPairingIds.length} pairing(s) due to employment ${input.status}. Historical attendance records preserved.`,
      { status: input.status, reason: input.reason, revokedDeviceIds, revokedPairingIds, terminatedSessionIds },
      now,
    );

    return { revokedDeviceIds, revokedPairingIds, terminatedSessionIds };
  }

  replaceDevice(
    actor: AsamActorContext,
    input: {
      pairingId: string;
      deviceType: AsamDeviceType;
      reason: string;
      newDevice: {
        deviceId?: string;
        platform: AsamDevicePlatform;
        displayName: string;
        hardwareIdentifier: string;
        mdmManaged?: boolean;
      };
    },
  ): { pairing: AsamTwinDevicePairing; newDevice: AsamRegisteredDevice; signingSecretOnce: string; previousDeviceId: string } {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const pairing = bucket.pairings.get(input.pairingId);
    if (!pairing) {
      throw new AsamDomainError('Twin-device pairing not found.', 404, 'PAIRING_NOT_FOUND');
    }
    const previousDeviceId =
      input.deviceType === 'school_workstation_tablet' ? pairing.schoolWorkstationDeviceId : pairing.personalMobileDeviceId;
    const previousDevice = bucket.devices.get(previousDeviceId);
    if (!previousDevice) {
      throw new AsamDomainError('Previous bound device not found.', 404, 'DEVICE_NOT_FOUND');
    }

    const now = new Date().toISOString();
    const { device: newDevice, signingSecretOnce } = this.registerDevice(actor, {
      deviceId: input.newDevice.deviceId,
      teacherId: pairing.teacherId,
      deviceType: input.deviceType,
      platform: input.newDevice.platform,
      displayName: input.newDevice.displayName,
      hardwareIdentifier: input.newDevice.hardwareIdentifier,
      mdmManaged: input.newDevice.mdmManaged,
      allowPendingReplacement: true,
    });

    previousDevice.status = 'replaced';
    previousDevice.revokedAt = now;
    previousDevice.revokedBy = actor.actorId;
    previousDevice.revocationReason = `Replaced: ${input.reason}`;
    previousDevice.replacedByDeviceId = newDevice.deviceId;
    bucket.deviceSecrets.delete(previousDevice.deviceId);

    if (input.deviceType === 'school_workstation_tablet') {
      pairing.schoolWorkstationDeviceId = newDevice.deviceId;
      // Close any lingering active workstation session on the replaced tablet
      for (const session of bucket.workstationSessions.values()) {
        if (session.workstationDeviceId === previousDeviceId && session.status === 'active') {
          session.status = 'terminated_admin';
          session.closedAt = now;
          session.closureNote = `Terminated during controlled tablet replacement (${input.reason}).`;
        }
      }
    } else {
      pairing.personalMobileDeviceId = newDevice.deviceId;
    }

    pairing.status = 'active';
    pairing.replacementHistory.push({
      replacementId: makeId('rep'),
      deviceType: input.deviceType,
      previousDeviceId,
      newDeviceId: newDevice.deviceId,
      reason: input.reason.trim(),
      performedBy: actor.actorId,
      performedAt: now,
    });

    // Check for unusually frequent device replacements (>= 3 in last 14 days)
    const fourteenDaysAgoMs = Date.now() - 14 * 24 * 60 * 60 * 1000;
    const recentReplacements = pairing.replacementHistory.filter((r) => Date.parse(r.performedAt) >= fourteenDaysAgoMs);
    if (recentReplacements.length >= 3) {
      this.createFraudSignal(bucket, {
        teacherId: pairing.teacherId,
        attendanceDate: now.slice(0, 10),
        category: 'SUSPICIOUS_DEVICE_REPLACEMENT',
        severity: 'medium',
        neutralDescription: `${recentReplacements.length} device replacements were recorded within 14 days for teacher ${pairing.teacherId}; administrative verification recommended.`,
        evidenceRefs: recentReplacements.map((r) => r.replacementId),
        detectedAt: now,
      });
    }

    this.pushNotification(bucket, {
      recipientType: 'teacher',
      recipientId: pairing.teacherId,
      category: 'device_pairing_change',
      title: 'Paired Device Replaced',
      message: `Your ${input.deviceType === 'school_workstation_tablet' ? 'school workstation tablet' : 'personal mobile device'} was updated to ${newDevice.displayName}. The previous device has been deactivated.`,
      referenceId: pairing.pairingId,
      createdAt: now,
    });

    this.appendAudit(
      bucket,
      actor,
      'DEVICE_REPLACED',
      'pairing',
      pairing.pairingId,
      `Replaced ${input.deviceType} ${previousDeviceId} with ${newDevice.deviceId} (${input.reason}).`,
      { previousDeviceId, newDeviceId: newDevice.deviceId, reason: input.reason },
      now,
    );

    return { pairing: { ...pairing, replacementHistory: [...pairing.replacementHistory] }, newDevice, signingSecretOnce, previousDeviceId };
  }

  revokeDevice(
    actor: AsamActorContext,
    input: { deviceId: string; reason: string; markLostOrStolen?: boolean },
  ): { device: AsamRegisteredDevice; impactedPairingId?: string; terminatedSessionIds: string[] } {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const device = bucket.devices.get(input.deviceId);
    if (!device) {
      throw new AsamDomainError('Device not found in this school instance.', 404, 'DEVICE_NOT_FOUND');
    }
    const now = new Date().toISOString();
    device.status = input.markLostOrStolen ? 'lost_or_stolen' : 'revoked';
    device.revokedAt = now;
    device.revokedBy = actor.actorId;
    device.revocationReason = input.reason.trim();
    bucket.deviceSecrets.delete(device.deviceId);

    let impactedPairingId: string | undefined;
    for (const pairing of bucket.pairings.values()) {
      if (
        (pairing.schoolWorkstationDeviceId === device.deviceId || pairing.personalMobileDeviceId === device.deviceId) &&
        pairing.status === 'active'
      ) {
        pairing.status = 'revoked';
        pairing.revokedAt = now;
        pairing.revokedBy = actor.actorId;
        pairing.revocationReason = input.reason.trim();
        impactedPairingId = pairing.pairingId;
      }
    }

    const terminatedSessionIds: string[] = [];
    for (const session of bucket.workstationSessions.values()) {
      if (session.workstationDeviceId === device.deviceId && session.status === 'active') {
        session.status = 'terminated_admin';
        session.closedAt = now;
        session.closureNote = `Device immediately revoked: ${input.reason}`;
        terminatedSessionIds.push(session.sessionId);
      }
    }

    this.pushNotification(bucket, {
      recipientType: 'teacher',
      recipientId: device.teacherId,
      category: 'device_pairing_change',
      title: 'Device Revoked by School Administration',
      message: `Device ${device.displayName} has been revoked (${input.reason}). Please contact school administration to pair a replacement.`,
      referenceId: device.deviceId,
      createdAt: now,
    });

    this.appendAudit(
      bucket,
      actor,
      'DEVICE_REVOKED',
      'device',
      device.deviceId,
      `Immediately revoked ${device.deviceType} ${device.deviceId} (${input.reason}).`,
      { impactedPairingId, terminatedSessionIds, markLostOrStolen: Boolean(input.markLostOrStolen) },
      now,
    );

    return { device: { ...device }, impactedPairingId, terminatedSessionIds };
  }

  requestDeviceReplacement(
    actor: AsamActorContext,
    input: { deviceType: AsamDeviceType; reason: string },
  ): AsamNotificationItem {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const staff = bucket.staff.get(actor.actorId);
    const notification = this.pushNotification(bucket, {
      recipientType: 'school_admin',
      recipientId: 'school_admin',
      category: 'device_pairing_change',
      title: 'Teacher Device Replacement Requested',
      message: `${staff?.fullName || actor.actorName} requested replacement for ${
        input.deviceType === 'school_workstation_tablet' ? 'school workstation tablet' : 'personal mobile phone'
      }: ${input.reason}`,
      referenceId: actor.actorId,
    });
    this.appendAudit(bucket, actor, 'DEVICE_REPLACEMENT_REQUESTED', 'staff_profile', actor.actorId, `Requested ${input.deviceType} replacement: ${input.reason}`);
    return notification;
  }

  listDevices(actor: AsamActorContext, teacherId?: string): AsamRegisteredDevice[] {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const all = Array.from(bucket.devices.values());
    if (ADMIN_ROLES.has(actor.actorRole)) {
      return teacherId ? all.filter((d) => d.teacherId === teacherId) : all;
    }
    return all.filter((d) => d.teacherId === actor.actorId);
  }

  listPairings(actor: AsamActorContext, teacherId?: string): AsamTwinDevicePairing[] {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const all = Array.from(bucket.pairings.values());
    if (ADMIN_ROLES.has(actor.actorRole)) {
      return teacherId ? all.filter((p) => p.teacherId === teacherId) : all;
    }
    return all.filter((p) => p.teacherId === actor.actorId);
  }

  // ==========================================================================
  // 5. SIGNED EVENT-BASED GEOFENCE INGESTION & OFFLINE SYNC
  // ==========================================================================

  ingestPhoneLocationEvent(
    actor: AsamActorContext,
    payload: AsamDeviceEventPayload,
    options?: { serverNowIso?: string },
  ): {
    duplicate: boolean;
    event: AsamLocationEvent;
    dailyRecord: AsamDailyAttendanceRecord;
    exceptionCreated?: AsamAttendanceException;
  } {
    this.assertTeacherOrAdminForStaff(actor, payload.teacherId);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const serverReceivedAt = options?.serverNowIso || new Date().toISOString();

    const device = bucket.devices.get(payload.deviceId);
    if (!device) {
      throw new AsamDomainError('Unregistered device cannot submit attendance geofence events.', 403, 'UNREGISTERED_DEVICE');
    }
    if (device.deviceType !== 'personal_mobile_phone') {
      throw new AsamDomainError('Phone geofence endpoint only accepts events from registered personal mobile phones.', 400, 'WRONG_DEVICE_TYPE');
    }
    if (device.status !== 'active') {
      throw new AsamDomainError(`Device ${device.deviceId} is ${device.status} and cannot submit attendance events.`, 403, 'DEVICE_NOT_ACTIVE');
    }
    if (device.teacherId !== payload.teacherId) {
      this.createFraudSignal(bucket, {
        teacherId: payload.teacherId,
        attendanceDate: datePartUtc(payload.eventOccurredAt),
        category: 'CONFLICTING_IDENTITY_ACROSS_DEVICES',
        severity: 'high',
        neutralDescription: `Geofence event payload teacher (${payload.teacherId}) did not match registered device owner (${device.teacherId}).`,
        evidenceRefs: [payload.eventId, payload.deviceId],
        detectedAt: serverReceivedAt,
      });
      throw new AsamDomainError('Device identity does not match teacher identity.', 403, 'DEVICE_TEACHER_MISMATCH');
    }

    const activePairing = this.findActivePairingForTeacher(bucket, payload.teacherId);
    if (!activePairing || activePairing.personalMobileDeviceId !== device.deviceId) {
      throw new AsamDomainError('Personal mobile phone does not have an active twin-device pairing.', 403, 'PAIRING_NOT_ACTIVE');
    }
    if (activePairing.expiresAt && Date.parse(activePairing.expiresAt) < Date.parse(serverReceivedAt)) {
      throw new AsamDomainError('Twin-device pairing has expired and requires reauthorisation.', 403, 'PAIRING_EXPIRED');
    }

    // Cryptographic signature validation (supports ECDSA P-256 asymmetric public keys and HMAC-SHA256)
    const deviceSecret = bucket.deviceSecrets.get(device.deviceId) || '';
    const signatureProvided = Boolean(payload.signature);
    const signatureVerified = signatureProvided
      ? verifyDeviceEventSignature(payload, deviceSecret, {
          keyAlgorithm: device.keyAlgorithm,
          publicKeyPem: device.publicKeyPem,
        })
      : false;
    if ((bucket.policy.requireSignedDeviceEvents || signatureProvided || device.keyAlgorithm === 'ECDSA_P256') && !signatureVerified) {
      throw new AsamDomainError('Device event cryptographic signature verification failed.', 401, 'INVALID_DEVICE_SIGNATURE');
    }

    const attendanceDate = datePartUtc(payload.eventOccurredAt);
    const idempotencyKey = `${payload.deviceId}::${payload.eventId}`;
    const existingEvent = bucket.eventIdempotencyKeys.get(idempotencyKey);
    if (existingEvent) {
      // Idempotent duplicate replay: do NOT double-mutate attendance, record anomaly if replayed with altered nonce
      if (existingEvent.nonce !== payload.nonce) {
        this.createFraudSignal(bucket, {
          teacherId: payload.teacherId,
          attendanceDate,
          category: 'DUPLICATE_OR_REPLAYED_EVENT',
          severity: 'medium',
          neutralDescription: `Duplicate event ID ${payload.eventId} was replayed with a different nonce; original event preserved without double-counting.`,
          evidenceRefs: [payload.eventId],
          detectedAt: serverReceivedAt,
        });
      }
      const existingRecord = this.getOrCreateDailyRecord(bucket, payload.teacherId, attendanceDate, undefined, serverReceivedAt);
      return { duplicate: true, event: existingEvent, dailyRecord: existingRecord };
    }

    // Offline age check
    const occurredMs = Date.parse(payload.eventOccurredAt);
    const receivedMs = Date.parse(serverReceivedAt);
    const offlineDelaySeconds = Math.max(0, Math.round((receivedMs - occurredMs) / 1000));
    const isOfflineQueued = Boolean(payload.isOfflineQueued) || offlineDelaySeconds > 300;
    if (isOfflineQueued && offlineDelaySeconds > bucket.policy.offlineSyncMaxAgeHours * 3600) {
      throw new AsamDomainError(
        `Offline queued event exceeded maximum sync retention window (${bucket.policy.offlineSyncMaxAgeHours} hours).`,
        422,
        'OFFLINE_EVENT_TOO_OLD',
      );
    }

    // Evaluate multi-campus polygon geofence
    const campuses = Array.from(bucket.campuses.values());
    const evaluation = evaluateMultiCampusGeofence({
      coordinates: payload.coordinates,
      accuracyMeters: payload.accuracyMeters,
      campuses,
      maxAllowedGpsAccuracyMeters: bucket.policy.maxAllowedGpsAccuracyMeters,
      boundaryUncertaintyToleranceMeters: bucket.policy.boundaryUncertaintyToleranceMeters,
    });

    // Integrity & spoofing checks
    const prevFix = bucket.lastDeviceFix.get(device.deviceId);
    const integrityFlags = detectLocationIntegrityWarnings({
      previousPoint: prevFix?.point,
      previousTimestampIso: prevFix?.timestampIso,
      currentPoint: payload.coordinates,
      currentTimestampIso: payload.eventOccurredAt,
      isMockLocationFlagged: payload.isMockLocationFlagged,
    });
    if (payload.coordinates && evaluation.outcome !== 'uncertain_low_accuracy') {
      bucket.lastDeviceFix.set(device.deviceId, { point: payload.coordinates, timestampIso: payload.eventOccurredAt });
    }

    const record = this.getOrCreateDailyRecord(bucket, payload.teacherId, attendanceDate, evaluation.matchedCampusId, serverReceivedAt);
    const schedule = this.resolveEffectiveSchedule(bucket, payload.teacherId, evaluation.matchedCampusId || record.campusId);

    const locationEvent: AsamLocationEvent = {
      recordId: makeId('evt'),
      eventId: payload.eventId,
      nonce: payload.nonce,
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      teacherId: payload.teacherId,
      deviceId: device.deviceId,
      deviceType: 'personal_mobile_phone',
      eventType: payload.eventType,
      eventOccurredAt: payload.eventOccurredAt,
      serverReceivedAt,
      isOfflineQueued,
      offlineDelaySeconds,
      signatureVerified,
      geofenceEvaluation: evaluation,
      integrityFlags,
      reconciledAttendanceDate: attendanceDate,
      reconciliationStatus: isOfflineQueued ? 'pending_reconciliation' : 'processed',
    };

    bucket.locationEvents.push(locationEvent);
    bucket.eventIdempotencyKeys.set(idempotencyKey, locationEvent);
    device.lastVerifiedAt = serverReceivedAt;

    let exceptionCreated: AsamAttendanceException | undefined;

    // Handle spoofing / integrity warnings first
    if (integrityFlags.length > 0 || payload.eventType === 'LOCATION_INTEGRITY_WARNING') {
      locationEvent.reconciliationStatus = 'flagged_exception';
      record.verificationState = 'ATTENDANCE_EXCEPTION';
      record.classification = 'ADMINISTRATIVE_REVIEW';
      record.lifecycleStatus = 'PENDING_REVIEW';
      exceptionCreated = this.createException(bucket, {
        teacherId: payload.teacherId,
        attendanceDate,
        recordId: record.recordId,
        code: 'LOCATION_INTEGRITY_WARNING',
        severity: 'high',
        summary: 'Location integrity anomaly flagged for administrative review',
        details: `Location event ${payload.eventId} reported integrity indicator(s): ${integrityFlags.join(', ') || payload.reasonDetail || 'provider_warning'}. Requires human review.`,
        createdAt: serverReceivedAt,
      });
      this.createFraudSignal(bucket, {
        teacherId: payload.teacherId,
        attendanceDate,
        category: 'SUSPECTED_LOCATION_SPOOFING',
        severity: 'high',
        neutralDescription: `Location signal integrity warning detected (${integrityFlags.join(', ') || 'location_integrity_warning'}); flagged for neutral administrative review.`,
        evidenceRefs: [locationEvent.recordId],
        detectedAt: serverReceivedAt,
      });
      this.pushNotification(bucket, {
        recipientType: 'school_admin',
        recipientId: 'school_admin',
        category: 'exception_flagged',
        title: 'Location Integrity Review Required',
        message: `A location integrity indicator was recorded for teacher ${payload.teacherId} on ${attendanceDate}. Review is required before verification.`,
        referenceId: exceptionCreated.exceptionId,
        createdAt: serverReceivedAt,
      });
      record.movementTimeline.push({
        timestamp: payload.eventOccurredAt,
        source: 'personal_mobile_phone',
        eventType: payload.eventType,
        summary: `Integrity warning flagged (${integrityFlags.join(', ') || 'warning'}) — awaiting administrative review`,
        referenceId: locationEvent.recordId,
      });
      record.updatedAt = serverReceivedAt;
      this.appendAudit(bucket, actor, 'LOCATION_INTEGRITY_FLAGGED', 'location_event', locationEvent.recordId, exceptionCreated.summary, { integrityFlags }, serverReceivedAt);
      return { duplicate: false, event: locationEvent, dailyRecord: record, exceptionCreated };
    }

    // Handle permission revoked or location unavailable (NEVER infers ABSENT!)
    if (payload.eventType === 'LOCATION_PERMISSION_REVOKED' || payload.eventType === 'LOCATION_UNAVAILABLE') {
      locationEvent.reconciliationStatus = 'flagged_exception';
      record.verificationState = 'ATTENDANCE_EXCEPTION';
      record.classification = 'LOCATION_UNAVAILABLE';
      record.lifecycleStatus = 'PENDING_REVIEW';
      const code = payload.eventType === 'LOCATION_PERMISSION_REVOKED' ? 'LOCATION_PERMISSION_REVOKED' : 'LOCATION_UNAVAILABLE';
      exceptionCreated = this.createException(bucket, {
        teacherId: payload.teacherId,
        attendanceDate,
        recordId: record.recordId,
        code,
        severity: 'medium',
        summary:
          code === 'LOCATION_PERMISSION_REVOKED'
            ? 'Mobile location permission disabled during attendance window'
            : 'Mobile location signal unavailable during attendance window',
        details: payload.reasonDetail || 'Absence is NOT inferred from unavailable location services; teacher and administrator notified for verification.',
        createdAt: serverReceivedAt,
      });

      if (code === 'LOCATION_PERMISSION_REVOKED') {
        const recentRevocations = bucket.locationEvents.filter(
          (e) => e.teacherId === payload.teacherId && e.eventType === 'LOCATION_PERMISSION_REVOKED',
        );
        if (recentRevocations.length >= 2) {
          this.createFraudSignal(bucket, {
            teacherId: payload.teacherId,
            attendanceDate,
            category: 'REPEATED_LOCATION_PERMISSION_INTERRUPTION',
            severity: 'medium',
            neutralDescription: `Location permissions were interrupted ${recentRevocations.length} times; administrative follow-up recommended.`,
            evidenceRefs: recentRevocations.map((e) => e.recordId),
            detectedAt: serverReceivedAt,
          });
        }
      }

      this.pushNotification(bucket, {
        recipientType: 'teacher',
        recipientId: payload.teacherId,
        category: 'location_permission_warning',
        title: 'Location Services Required for Attendance Verification',
        message: 'Your phone reported unavailable or revoked location permission. Re-enable location permission or contact administration; absence is not automatically recorded.',
        referenceId: exceptionCreated.exceptionId,
        createdAt: serverReceivedAt,
      });
      this.pushNotification(bucket, {
        recipientType: 'school_admin',
        recipientId: 'school_admin',
        category: 'exception_flagged',
        title: `Staff Location Unavailable (${payload.teacherId})`,
        message: exceptionCreated.summary,
        referenceId: exceptionCreated.exceptionId,
        createdAt: serverReceivedAt,
      });

      record.movementTimeline.push({
        timestamp: payload.eventOccurredAt,
        source: 'personal_mobile_phone',
        eventType: payload.eventType,
        summary: exceptionCreated.summary,
        referenceId: locationEvent.recordId,
      });
      record.updatedAt = serverReceivedAt;
      return { duplicate: false, event: locationEvent, dailyRecord: record, exceptionCreated };
    }

    // Handle offline queued arrival / exit / reentry (NEVER auto-verify blindly!)
    if (isOfflineQueued) {
      record.verificationState = 'PENDING_RECONCILIATION';
      record.classification = 'PENDING_VERIFICATION';
      record.lifecycleStatus = 'PENDING_REVIEW';
      if (payload.eventType === 'GEO_ENTRY' && !record.phoneArrivalAt) {
        record.phoneArrivalAt = payload.eventOccurredAt;
        if (evaluation.matchedCampusId) record.campusId = evaluation.matchedCampusId;
      }
      exceptionCreated = this.createException(bucket, {
        teacherId: payload.teacherId,
        attendanceDate,
        recordId: record.recordId,
        code: 'OFFLINE_SYNC_RECONCILIATION_REQUIRED',
        severity: 'low',
        summary: 'Offline-queued attendance event awaiting reconciliation',
        details: `Event ${payload.eventType} occurred at ${payload.eventOccurredAt} and synced at ${serverReceivedAt} (delay ${offlineDelaySeconds}s). Queued for reconciliation rather than automatic verification.`,
        createdAt: serverReceivedAt,
      });
      record.movementTimeline.push({
        timestamp: payload.eventOccurredAt,
        source: 'personal_mobile_phone',
        eventType: `${payload.eventType} (Offline Synced)`,
        summary: `Queued offline (${offlineDelaySeconds}s delay) — pending reconciliation`,
        referenceId: locationEvent.recordId,
      });
      record.updatedAt = serverReceivedAt;
      return { duplicate: false, event: locationEvent, dailyRecord: record, exceptionCreated };
    }

    // Handle LIVE GEO_ENTRY
    if (payload.eventType === 'GEO_ENTRY' || payload.eventType === 'GEOFENCE_EVENT_RECONCILIATION') {
      if (evaluation.outcome === 'uncertain_low_accuracy') {
        locationEvent.reconciliationStatus = 'pending_reconciliation';
        record.verificationState = 'PENDING_RECONCILIATION';
        record.movementTimeline.push({
          timestamp: payload.eventOccurredAt,
          source: 'personal_mobile_phone',
          eventType: payload.eventType,
          summary: `Low GPS accuracy (${payload.accuracyMeters}m > ${bucket.policy.maxAllowedGpsAccuracyMeters}m threshold) — waiting for confirmed fix without false penalty`,
          referenceId: locationEvent.recordId,
        });
        record.updatedAt = serverReceivedAt;
        return { duplicate: false, event: locationEvent, dailyRecord: record };
      }

      if (evaluation.outcome === 'inside_polygon' || evaluation.outcome === 'inside_uncertainty_buffer') {
        if (!record.phoneArrivalAt) {
          record.phoneArrivalAt = payload.eventOccurredAt;
        }
        if (evaluation.matchedCampusId) {
          record.campusId = evaluation.matchedCampusId;
        }
        record.biometricRequiredForRecord = this.isBiometricRequiredForTeacher(bucket, payload.teacherId, record.campusId);

        if (record.workstationActivatedAt) {
          this.reconcileVerifiedAttendance(bucket, record, schedule, serverReceivedAt);
        } else {
          record.verificationState = 'GEOLOCATION_ARRIVED';
          record.classification = 'PENDING_VERIFICATION';
        }

        record.movementTimeline.push({
          timestamp: payload.eventOccurredAt,
          source: 'personal_mobile_phone',
          eventType: 'GEO_ENTRY',
          summary: `Entered ${evaluation.matchedCampusName || 'school campus'} geofence (${evaluation.outcome === 'inside_uncertainty_buffer' ? 'within boundary tolerance' : 'inside polygon'})`,
          referenceId: locationEvent.recordId,
        });
        record.updatedAt = serverReceivedAt;
      }
      return { duplicate: false, event: locationEvent, dailyRecord: record };
    }

    // Handle LIVE GEO_EXIT
    if (payload.eventType === 'GEO_EXIT') {
      // Never falsely flag exit on single low-accuracy reading
      if (evaluation.outcome === 'uncertain_low_accuracy') {
        locationEvent.reconciliationStatus = 'pending_reconciliation';
        record.movementTimeline.push({
          timestamp: payload.eventOccurredAt,
          source: 'personal_mobile_phone',
          eventType: 'GEO_EXIT (Uncertain GPS)',
          summary: `Inaccurate GPS fix (${payload.accuracyMeters}m) ignored to prevent false departure alert`,
          referenceId: locationEvent.recordId,
        });
        record.updatedAt = serverReceivedAt;
        return { duplicate: false, event: locationEvent, dailyRecord: record };
      }

      const exitMins = timestampMinutesOfDay(payload.eventOccurredAt);
      const closingMins = parseHhMmToMinutes(schedule.closingTime);

      // 1. Check if workstation was formally closed -> normal end-of-day departure (or early departure if before closing time)
      if (record.workstationClosedAt) {
        record.phoneFinalDepartureAt = payload.eventOccurredAt;
        if (exitMins < closingMins) {
          const coveringExeat = this.findApprovedExeatCovering(bucket, payload.teacherId, attendanceDate, payload.eventOccurredAt);
          if (!coveringExeat) {
            record.classification = 'EARLY_DEPARTURE';
          }
        }
        record.lifecycleStatus = record.exceptionIds.some((id) => bucket.exceptions.get(id)?.status === 'open')
          ? 'PENDING_REVIEW'
          : 'CLOSED';
        record.movementTimeline.push({
          timestamp: payload.eventOccurredAt,
          source: 'personal_mobile_phone',
          eventType: 'GEO_EXIT',
          summary:
            exitMins < closingMins
              ? 'Departed campus after formal workstation closure prior to scheduled closing time (Early Departure)'
              : 'Normal end-of-day campus departure after formal workstation closure',
          referenceId: locationEvent.recordId,
        });
        record.updatedAt = serverReceivedAt;
        return { duplicate: false, event: locationEvent, dailyRecord: record };
      }

      // 2. Check if covered by an approved Exeat
      const approvedExeat = this.findApprovedExeatCovering(bucket, payload.teacherId, attendanceDate, payload.eventOccurredAt);
      if (approvedExeat) {
        approvedExeat.actualDepartureEventId = locationEvent.recordId;
        approvedExeat.actualDepartureAt = payload.eventOccurredAt;
        approvedExeat.updatedAt = serverReceivedAt;
        if (!record.exeatIds.includes(approvedExeat.exeatId)) {
          record.exeatIds.push(approvedExeat.exeatId);
        }
        record.classification = 'AUTHORISED_OFF_SITE';
        // IMPORTANT: Approved exeat NEVER terminates attendance session!
        record.movementTimeline.push({
          timestamp: payload.eventOccurredAt,
          source: 'personal_mobile_phone',
          eventType: 'GEO_EXIT (Authorised Exeat)',
          summary: `Authorised off-site departure reconciled with Exeat ${approvedExeat.exeatId} (${approvedExeat.destination})`,
          referenceId: approvedExeat.exeatId,
        });
        record.updatedAt = serverReceivedAt;
        return { duplicate: false, event: locationEvent, dailyRecord: record };
      }

      // 3. End-of-day departure WITHOUT formal workstation sign-out -> INCOMPLETE_WORKSTATION_CLOSURE (never invent sign-out!)
      if (exitMins >= closingMins) {
        record.phoneFinalDepartureAt = payload.eventOccurredAt;
        record.classification = 'INCOMPLETE_WORKSTATION_CLOSURE';
        record.verificationState = 'ATTENDANCE_EXCEPTION';
        record.lifecycleStatus = 'PENDING_REVIEW';
        exceptionCreated = this.createException(bucket, {
          teacherId: payload.teacherId,
          attendanceDate,
          recordId: record.recordId,
          code: 'INCOMPLETE_WORKSTATION_CLOSURE',
          severity: 'medium',
          summary: 'End-of-day departure detected without formal workstation closure',
          details: 'Teacher phone exited school premises after closing time while the workstation session remained unclosed. No sign-out timestamp was fabricated.',
          createdAt: serverReceivedAt,
        });
        this.pushNotification(bucket, {
          recipientType: 'teacher',
          recipientId: payload.teacherId,
          category: 'exception_flagged',
          title: 'Incomplete Workstation Closure Recorded',
          message: 'Your campus departure was detected without a formal workstation sign-out. Please confirm with administration.',
          referenceId: exceptionCreated.exceptionId,
          createdAt: serverReceivedAt,
        });
        record.movementTimeline.push({
          timestamp: payload.eventOccurredAt,
          source: 'personal_mobile_phone',
          eventType: 'GEO_EXIT',
          summary: 'End-of-day departure without workstation closure — recorded as INCOMPLETE_WORKSTATION_CLOSURE',
          referenceId: locationEvent.recordId,
        });
        record.updatedAt = serverReceivedAt;
        return { duplicate: false, event: locationEvent, dailyRecord: record, exceptionCreated };
      }

      // 4. Unauthorised departure during working hours WITHOUT exeat:
      //    MUST flag UNAUTHORISED_DEPARTURE WITHOUT automatically terminating the workstation session!
      record.classification = 'UNAUTHORISED_DEPARTURE';
      record.verificationState = 'ATTENDANCE_EXCEPTION';
      record.lifecycleStatus = 'PENDING_REVIEW';
      exceptionCreated = this.createException(bucket, {
        teacherId: payload.teacherId,
        attendanceDate,
        recordId: record.recordId,
        code: 'UNAUTHORISED_DEPARTURE',
        severity: 'high',
        summary: 'Campus exit during working hours without an approved exeat',
        details: 'Personal mobile device exited school premises during working hours with no approved exeat. Active workstation session was NOT automatically terminated and has been logged for review.',
        createdAt: serverReceivedAt,
      });
      this.createFraudSignal(bucket, {
        teacherId: payload.teacherId,
        attendanceDate,
        category: 'UNAUTHORISED_DEPARTURE',
        severity: 'high',
        neutralDescription: `Personal phone exited campus at ${payload.eventOccurredAt} during working hours without an approved exeat.`,
        evidenceRefs: [locationEvent.recordId],
        detectedAt: serverReceivedAt,
      });

      // If workstation session is currently active, also log discrepancy signal (keeping session active!)
      const activeSession = record.activeWorkstationSessionId
        ? bucket.workstationSessions.get(record.activeWorkstationSessionId)
        : undefined;
      if (activeSession && activeSession.status === 'active') {
        this.createFraudSignal(bucket, {
          teacherId: payload.teacherId,
          attendanceDate,
          category: 'WORKSTATION_ACTIVE_WHILE_PHONE_OUTSIDE',
          severity: 'high',
          neutralDescription: `Workstation session ${activeSession.sessionId} remained active on campus while the paired personal mobile phone exited premises without exeat.`,
          evidenceRefs: [activeSession.sessionId, locationEvent.recordId],
          detectedAt: serverReceivedAt,
        });
      }

      this.pushNotification(bucket, {
        recipientType: 'school_admin',
        recipientId: 'school_admin',
        category: 'exception_flagged',
        title: 'Unauthorised Mid-Day Departure Flagged',
        message: `Teacher ${payload.teacherId} exited campus during working hours without an approved exeat (workstation session preserved per policy).`,
        referenceId: exceptionCreated.exceptionId,
        createdAt: serverReceivedAt,
      });
      this.pushNotification(bucket, {
        recipientType: 'teacher',
        recipientId: payload.teacherId,
        category: 'exception_flagged',
        title: 'Off-Site Departure Without Exeat Recorded',
        message: 'A campus exit was detected without an approved exeat. You may submit an explanation or dispute in your attendance panel.',
        referenceId: exceptionCreated.exceptionId,
        createdAt: serverReceivedAt,
      });

      record.movementTimeline.push({
        timestamp: payload.eventOccurredAt,
        source: 'personal_mobile_phone',
        eventType: 'GEO_EXIT (Unauthorised)',
        summary: 'Exited campus during working hours without approved exeat (workstation session not auto-terminated)',
        referenceId: locationEvent.recordId,
      });
      record.updatedAt = serverReceivedAt;
      return { duplicate: false, event: locationEvent, dailyRecord: record, exceptionCreated };
    }

    // Handle LIVE GEO_REENTRY (reconcile against active exeat)
    if (payload.eventType === 'GEO_REENTRY') {
      const openExeat = Array.from(bucket.exeats.values()).find(
        (ex) =>
          ex.teacherId === payload.teacherId &&
          ex.attendanceDate === attendanceDate &&
          (ex.status === 'approved' || ex.status === 'modified_approved') &&
          Boolean(ex.actualDepartureAt) &&
          !ex.actualReturnAt,
      );

      if (openExeat) {
        openExeat.actualReturnEventId = locationEvent.recordId;
        openExeat.actualReturnAt = payload.eventOccurredAt;
        openExeat.status = 'completed';
        openExeat.updatedAt = serverReceivedAt;

        const expectedReturnIso = openExeat.approvedReturnAt || openExeat.expectedReturnAt;
        const lateMinutes = Math.round((Date.parse(payload.eventOccurredAt) - Date.parse(expectedReturnIso)) / 60_000);
        if (lateMinutes > 5) {
          openExeat.lateReturnMinutes = lateMinutes;
          exceptionCreated = this.createException(bucket, {
            teacherId: payload.teacherId,
            attendanceDate,
            recordId: record.recordId,
            code: 'LATE_EXEAT_RETURN',
            severity: 'medium',
            summary: `Returned from authorised exeat ${lateMinutes} minutes past approved return time`,
            details: `Exeat ${openExeat.exeatId} expected return at ${expectedReturnIso}; GEO_REENTRY recorded at ${payload.eventOccurredAt}.`,
            createdAt: serverReceivedAt,
          });
          record.verificationState = 'ATTENDANCE_EXCEPTION';
          record.lifecycleStatus = 'PENDING_REVIEW';
          this.pushNotification(bucket, {
            recipientType: 'school_admin',
            recipientId: 'school_admin',
            category: 'exeat_update',
            title: 'Late Exeat Return Flagged',
            message: `Teacher ${payload.teacherId} returned ${lateMinutes} minutes after approved exeat window.`,
            referenceId: exceptionCreated.exceptionId,
            createdAt: serverReceivedAt,
          });
        } else {
          openExeat.lateReturnMinutes = 0;
          // Restore verified attendance classification seamlessly
          if (record.phoneArrivalAt && record.workstationActivatedAt) {
            this.reconcileVerifiedAttendance(bucket, record, schedule, serverReceivedAt);
          } else {
            record.classification = 'PRESENT';
          }
        }

        record.movementTimeline.push({
          timestamp: payload.eventOccurredAt,
          source: 'personal_mobile_phone',
          eventType: 'GEO_REENTRY',
          summary:
            lateMinutes > 5
              ? `Re-entered campus ${lateMinutes} minutes past exeat return deadline (flagged for review)`
              : `Returned on time from authorised exeat ${openExeat.exeatId}`,
          referenceId: locationEvent.recordId,
        });
      } else {
        record.movementTimeline.push({
          timestamp: payload.eventOccurredAt,
          source: 'personal_mobile_phone',
          eventType: 'GEO_REENTRY',
          summary: `Re-entered ${evaluation.matchedCampusName || 'campus'} geofence`,
          referenceId: locationEvent.recordId,
        });
      }
      record.updatedAt = serverReceivedAt;
      return { duplicate: false, event: locationEvent, dailyRecord: record, exceptionCreated };
    }

    return { duplicate: false, event: locationEvent, dailyRecord: record, exceptionCreated };
  }

  syncOfflineEventBatch(
    actor: AsamActorContext,
    payloads: AsamDeviceEventPayload[],
    options?: { serverNowIso?: string },
  ): Array<{ eventId: string; status: 'processed' | 'pending_reconciliation' | 'duplicate' | 'rejected'; reason?: string }> {
    const sorted = [...payloads].sort((a, b) => Date.parse(a.eventOccurredAt) - Date.parse(b.eventOccurredAt));
    return sorted.map((item) => {
      try {
        const res = this.ingestPhoneLocationEvent(actor, { ...item, isOfflineQueued: true }, options);
        return {
          eventId: item.eventId,
          status: res.duplicate ? 'duplicate' : 'pending_reconciliation',
        };
      } catch (err) {
        return {
          eventId: item.eventId,
          status: 'rejected',
          reason: err instanceof Error ? err.message : 'Rejected',
        };
      }
    });
  }

  private findApprovedExeatCovering(
    bucket: SchoolBucket,
    teacherId: string,
    attendanceDate: string,
    exitIso: string,
  ): AsamExeatRequest | undefined {
    const exitMs = Date.parse(exitIso);
    return Array.from(bucket.exeats.values()).find((ex) => {
      if (ex.teacherId !== teacherId || ex.attendanceDate !== attendanceDate) return false;
      if (ex.status !== 'approved' && ex.status !== 'modified_approved') return false;
      const startMs = Date.parse(ex.approvedDepartureAt || ex.requestedDepartureAt) - 15 * 60_000;
      const endMs = Date.parse(ex.approvedReturnAt || ex.expectedReturnAt) + 15 * 60_000;
      return exitMs >= startMs && exitMs <= endMs;
    });
  }

  private reconcileVerifiedAttendance(
    bucket: SchoolBucket,
    record: AsamDailyAttendanceRecord,
    schedule: AsamScheduleRule,
    nowIso: string,
  ): void {
    const bioRequired = this.isBiometricRequiredForTeacher(bucket, record.teacherId, record.campusId);
    record.biometricRequiredForRecord = bioRequired;
    record.verificationModeApplied = bucket.policy.verificationMode;

    if (bioRequired && !record.biometricCorroborationId) {
      // Enhanced / triggered Conditional mode: missing biometric MUST NOT silently become verified!
      record.verificationState = 'PENDING_RECONCILIATION';
      record.classification = 'PENDING_VERIFICATION';
      const alreadyHasMissingBio = record.exceptionIds.some(
        (id) => bucket.exceptions.get(id)?.code === 'BIOMETRIC_CORROBORATION_MISSING' && bucket.exceptions.get(id)?.status === 'open',
      );
      if (!alreadyHasMissingBio) {
        this.createException(bucket, {
          teacherId: record.teacherId,
          attendanceDate: record.attendanceDate,
          recordId: record.recordId,
          code: 'BIOMETRIC_CORROBORATION_MISSING',
          severity: 'medium',
          summary: 'Fingerprint biometric corroboration required before attendance verification',
          details: `School verification mode "${bucket.policy.verificationMode}" requires a registered biometric terminal corroboration event for this staff member.`,
          createdAt: nowIso,
        });
      }
      return;
    }

    if (record.phoneArrivalAt && record.workstationActivatedAt) {
      const arrivalClass = this.classifyArrivalTiming(record.phoneArrivalAt, schedule);
      record.classification = arrivalClass;
      record.verificationState = record.biometricCorroborationId ? 'BIOMETRICALLY_CORROBORATED' : 'ATTENDANCE_VERIFIED';

      // Auto-resolve any missing biometric exception now that biometric is corroborated
      if (record.biometricCorroborationId) {
        for (const excId of record.exceptionIds) {
          const exc = bucket.exceptions.get(excId);
          if (exc && exc.code === 'BIOMETRIC_CORROBORATION_MISSING' && exc.status === 'open') {
            exc.status = 'resolved';
            exc.resolution = {
              resolvedAt: nowIso,
              resolvedBy: 'system_reconciliation',
              resolvedByName: 'Automated Biometric Corroboration',
              outcome: 'resolved',
              note: `Corroborated via biometric event ${record.biometricCorroborationId}.`,
            };
          }
        }
      }

      const pairing = this.findActivePairingForTeacher(bucket, record.teacherId);
      if (pairing) {
        pairing.lastSuccessfulVerificationAt = nowIso;
      }

      this.pushNotification(bucket, {
        recipientType: 'teacher',
        recipientId: record.teacherId,
        category: 'attendance_verified',
        title: `Attendance Verified (${arrivalClass.replace(/_/g, ' ')})`,
        message: `Your attendance for ${record.attendanceDate} has been automatically verified via twin-device assurance${
          record.biometricCorroborationId ? ' and biometric corroboration' : ''
        }.`,
        referenceId: record.recordId,
        createdAt: nowIso,
      });
    }
  }

  // ==========================================================================
  // 6. WORKSTATION TABLET SESSION ACTIVATION, BREACH LOCKING & CLOSURE
  // ==========================================================================

  activateWorkstationSession(
    actor: AsamActorContext,
    input: {
      teacherId: string;
      workstationDeviceId: string;
      coordinates?: AsamGeoPoint;
      accuracyMeters?: number;
      activatedAt?: string;
      presenceAssuranceMode?: AsamTabletPresenceAssuranceMode;
      corroboratedCampusId?: string;
    },
  ): {
    session?: AsamWorkstationSession;
    dailyRecord: AsamDailyAttendanceRecord;
    blockedReason?: string;
    uncertainLocation?: boolean;
  } {
    this.assertTeacherOrAdminForStaff(actor, input.teacherId);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const now = input.activatedAt || new Date().toISOString();
    const attendanceDate = datePartUtc(now);

    const tablet = bucket.devices.get(input.workstationDeviceId);
    if (!tablet || tablet.deviceType !== 'school_workstation_tablet') {
      throw new AsamDomainError('School workstation tablet is not registered to this school instance.', 403, 'WORKSTATION_NOT_REGISTERED');
    }
    if (tablet.status !== 'active') {
      throw new AsamDomainError(`Workstation tablet ${tablet.deviceId} is ${tablet.status} and cannot start a session.`, 403, 'WORKSTATION_NOT_ACTIVE');
    }

    // Attempt to use another teacher's workstation -> BLOCK & log fraud signal!
    if (tablet.teacherId !== input.teacherId) {
      const exc = this.createException(bucket, {
        teacherId: input.teacherId,
        attendanceDate,
        code: 'UNAUTHORIZED_DEVICE_USE_ATTEMPT',
        severity: 'critical',
        summary: 'Blocked attempt to activate another teacher’s assigned workstation tablet',
        details: `Teacher ${input.teacherId} attempted to activate workstation ${tablet.deviceId}, which is assigned to ${tablet.teacherId}.`,
        createdAt: now,
      });
      this.createFraudSignal(bucket, {
        teacherId: input.teacherId,
        attendanceDate,
        category: 'OTHER_TEACHER_WORKSTATION_ATTEMPT',
        severity: 'critical',
        neutralDescription: `Blocked workstation login on tablet ${tablet.deviceId} assigned to a different teacher (${tablet.teacherId}).`,
        evidenceRefs: [tablet.deviceId, exc.exceptionId],
        detectedAt: now,
      });
      this.pushNotification(bucket, {
        recipientType: 'school_admin',
        recipientId: 'school_admin',
        category: 'workstation_breach',
        title: 'Blocked Cross-Teacher Workstation Attempt',
        message: `Teacher ${input.teacherId} attempted to sign in on workstation tablet assigned to ${tablet.teacherId}.`,
        referenceId: exc.exceptionId,
        createdAt: now,
      });
      this.appendAudit(bucket, actor, 'WORKSTATION_CROSS_TEACHER_BLOCKED', 'device', tablet.deviceId, exc.summary, { ownerTeacherId: tablet.teacherId }, now);
      throw new AsamDomainError('This school workstation tablet is assigned to a different teacher. Access has been blocked and logged.', 403, 'OTHER_TEACHER_WORKSTATION');
    }

    const pairing = this.findActivePairingForTeacher(bucket, input.teacherId);
    if (!pairing || pairing.schoolWorkstationDeviceId !== tablet.deviceId) {
      throw new AsamDomainError('Workstation tablet does not have an active twin-device pairing for this teacher.', 403, 'PAIRING_NOT_ACTIVE');
    }
    if (pairing.expiresAt && Date.parse(pairing.expiresAt) < Date.parse(now)) {
      throw new AsamDomainError('Twin-device pairing has expired and requires reauthorisation.', 403, 'PAIRING_EXPIRED');
    }

    // Check if an un-restored locked breach session exists for this tablet today
    const lockedSession = Array.from(bucket.workstationSessions.values()).find(
      (s) => s.workstationDeviceId === tablet.deviceId && s.status === 'locked_geofence_breach',
    );
    if (lockedSession) {
      throw new AsamDomainError(
        `Workstation tablet ${tablet.deviceId} is currently locked due to a geofence breach (${lockedSession.sessionId}) and requires administrator review to restore.`,
        423,
        'WORKSTATION_LOCKED_PENDING_ADMIN_RESTORE',
      );
    }

    const requestedMode: AsamTabletPresenceAssuranceMode =
      input.presenceAssuranceMode || tablet.presenceAssuranceMode || 'independent_gps_verified';

    let matchedCampusId: string | undefined = input.corroboratedCampusId || bucket.staff.get(input.teacherId)?.assignedCampusId;
    let matchedCampusName: string | undefined = matchedCampusId ? bucket.campuses.get(matchedCampusId)?.name : undefined;

    if (requestedMode === 'independent_gps_verified' || input.coordinates) {
      // Validate tablet is inside school campus polygon via independent GPS fix
      const evaluation = evaluateMultiCampusGeofence({
        coordinates: input.coordinates,
        accuracyMeters: input.accuracyMeters,
        campuses: Array.from(bucket.campuses.values()),
        maxAllowedGpsAccuracyMeters: bucket.policy.maxAllowedGpsAccuracyMeters,
        boundaryUncertaintyToleranceMeters: bucket.policy.boundaryUncertaintyToleranceMeters,
      });

      const record = this.getOrCreateDailyRecord(bucket, input.teacherId, attendanceDate, evaluation.matchedCampusId, now);

      if (evaluation.outcome === 'uncertain_low_accuracy') {
        // Do NOT falsely breach or lock on low-accuracy single GPS reading!
        record.movementTimeline.push({
          timestamp: now,
          source: 'school_workstation_tablet',
          eventType: 'PERIMETER_CHECK_UNCERTAIN',
          summary: `Workstation location accuracy (${input.accuracyMeters}m) exceeded threshold; awaiting clear fix without triggering breach`,
          referenceId: tablet.deviceId,
        });
        return {
          dailyRecord: record,
          uncertainLocation: true,
          blockedReason: 'Location accuracy is currently too low to confirm campus perimeter. Please retry once GPS stabilizes.',
        };
      }

      if (evaluation.outcome === 'outside_polygon' || evaluation.outcome === 'no_coordinates') {
        record.classification = 'WORKSTATION_BREACH';
        record.verificationState = 'ATTENDANCE_EXCEPTION';
        record.lifecycleStatus = 'PENDING_REVIEW';
        const exc = this.createException(bucket, {
          teacherId: input.teacherId,
          attendanceDate,
          recordId: record.recordId,
          code: 'WORKSTATION_GEOFENCE_BREACH',
          severity: 'critical',
          summary: 'Workstation activation attempted outside approved school campus geofence',
          details: `Tablet ${tablet.deviceId} reported position ${evaluation.distanceToBoundaryMeters ?? 'unknown'}m outside school perimeter. Activation blocked.`,
          createdAt: now,
        });
        this.createFraudSignal(bucket, {
          teacherId: input.teacherId,
          attendanceDate,
          category: 'WORKSTATION_GEOFENCE_BREACH',
          severity: 'critical',
          neutralDescription: `Workstation tablet ${tablet.deviceId} attempted activation outside approved school perimeter.`,
          evidenceRefs: [tablet.deviceId, exc.exceptionId],
          detectedAt: now,
        });
        this.pushNotification(bucket, {
          recipientType: 'school_admin',
          recipientId: 'school_admin',
          category: 'workstation_breach',
          title: 'Workstation Geofence Breach on Activation',
          message: `Blocked workstation activation for ${input.teacherId} outside approved campus boundary.`,
          referenceId: exc.exceptionId,
          createdAt: now,
        });
        record.movementTimeline.push({
          timestamp: now,
          source: 'school_workstation_tablet',
          eventType: 'WORKSTATION_GEOFENCE_BREACH',
          summary: 'Activation blocked outside approved school geofence perimeter',
          referenceId: exc.exceptionId,
        });
        record.updatedAt = now;
        return {
          dailyRecord: record,
          blockedReason: 'Workstation tablet is outside the approved school campus geofence. Activation blocked and administrator notified.',
        };
      }
      matchedCampusId = evaluation.matchedCampusId || matchedCampusId;
      matchedCampusName = evaluation.matchedCampusName || matchedCampusName;
    } else if (requestedMode === 'fixed_school_perimeter_corroborated') {
      // Fixed-school tablet without standalone GPS requires explicit school MDM/fixed-device binding
      // and verified campus polygon configuration (NEVER treats phone QR approval alone as physical presence).
      if (!tablet.mdmManaged) {
        throw new AsamDomainError(
          'Fixed-school perimeter corroboration requires a school-managed workstation tablet or an independent GPS fix.',
          403,
          'FIXED_PERIMETER_REQUIRES_MANAGED_TABLET',
        );
      }
      if (!matchedCampusId || !bucket.campuses.has(matchedCampusId)) {
        const firstActiveCampus = Array.from(bucket.campuses.values()).find((c) => c.active);
        matchedCampusId = firstActiveCampus?.campusId;
        matchedCampusName = firstActiveCampus?.name;
      }
    }

    const record = this.getOrCreateDailyRecord(bucket, input.teacherId, attendanceDate, matchedCampusId, now);

    // Create active workstation session
    const session: AsamWorkstationSession = {
      sessionId: makeId('wks'),
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      teacherId: input.teacherId,
      workstationDeviceId: tablet.deviceId,
      pairingId: pairing.pairingId,
      campusId: matchedCampusId || bucket.staff.get(input.teacherId)?.assignedCampusId || 'campus',
      attendanceDate,
      status: 'active',
      activatedAt: now,
      lastPerimeterVerifiedAt: now,
      consecutiveOutsideReadings: 0,
      presenceAssuranceMode: requestedMode,
    };
    bucket.workstationSessions.set(session.sessionId, session);
    tablet.lastVerifiedAt = now;

    record.campusId = session.campusId;
    record.activeWorkstationSessionId = session.sessionId;
    record.workstationPresenceAssuranceMode = requestedMode;
    if (!record.workstationActivatedAt) {
      record.workstationActivatedAt = now;
    }

    const schedule = this.resolveEffectiveSchedule(bucket, input.teacherId, session.campusId);

    // Automatically reconcile with phone arrival (NO separate manual attendance button!)
    if (record.phoneArrivalAt && record.verificationState !== 'ATTENDANCE_EXCEPTION') {
      this.reconcileVerifiedAttendance(bucket, record, schedule, now);
    } else if (!record.phoneArrivalAt) {
      record.verificationState = 'WORKSTATION_ACTIVATED';
      record.classification = 'PENDING_VERIFICATION';
    }

    record.movementTimeline.push({
      timestamp: now,
      source: 'school_workstation_tablet',
      eventType: 'WORKSTATION_ACTIVATED',
      summary: `Authenticated workstation session started on ${tablet.displayName} (${matchedCampusName || 'campus'}) [${requestedMode}]`,
      referenceId: session.sessionId,
    });
    record.updatedAt = now;

    this.appendAudit(
      bucket,
      actor,
      'WORKSTATION_SESSION_ACTIVATED',
      'workstation_session',
      session.sessionId,
      `Activated workstation session for ${input.teacherId} on tablet ${tablet.deviceId}; verification state is ${record.verificationState}.`,
      { campusId: session.campusId, verificationState: record.verificationState, classification: record.classification },
      now,
    );

    return { session: { ...session }, dailyRecord: record };
  }

  reportWorkstationPerimeterCheck(
    actor: AsamActorContext,
    input: {
      sessionId: string;
      coordinates: AsamGeoPoint;
      accuracyMeters?: number;
      checkedAt?: string;
      confirmedBreach?: boolean;
    },
  ): {
    session: AsamWorkstationSession;
    breachTriggered: boolean;
    uncertainIgnored: boolean;
    exceptionCreated?: AsamAttendanceException;
  } {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const session = bucket.workstationSessions.get(input.sessionId);
    if (!session) {
      throw new AsamDomainError('Workstation session not found.', 404, 'SESSION_NOT_FOUND');
    }
    this.assertTeacherOrAdminForStaff(actor, session.teacherId);

    const now = input.checkedAt || new Date().toISOString();
    const evaluation = evaluateMultiCampusGeofence({
      coordinates: input.coordinates,
      accuracyMeters: input.accuracyMeters,
      campuses: Array.from(bucket.campuses.values()),
      maxAllowedGpsAccuracyMeters: bucket.policy.maxAllowedGpsAccuracyMeters,
      boundaryUncertaintyToleranceMeters: bucket.policy.boundaryUncertaintyToleranceMeters,
    });

    // Single inaccurate GPS reading MUST NEVER falsely lock a tablet!
    if (evaluation.outcome === 'uncertain_low_accuracy') {
      return { session: { ...session }, breachTriggered: false, uncertainIgnored: true };
    }

    if (evaluation.outcome === 'inside_polygon' || evaluation.outcome === 'inside_uncertainty_buffer') {
      session.consecutiveOutsideReadings = 0;
      session.lastPerimeterVerifiedAt = now;
      return { session: { ...session }, breachTriggered: false, uncertainIgnored: false };
    }

    // Outside polygon
    session.consecutiveOutsideReadings += 1;
    const threshold = input.confirmedBreach ? 1 : bucket.policy.workstationBreachConfirmationReadings;
    if (session.consecutiveOutsideReadings < threshold) {
      return { session: { ...session }, breachTriggered: false, uncertainIgnored: false };
    }

    // Confirmed WORKSTATION_GEOFENCE_BREACH -> lock & terminate session, require admin review to restore!
    session.status = 'locked_geofence_breach';
    session.breachLockedAt = now;
    session.closedAt = now;
    session.breachReason = `Confirmed outside school geofence (${evaluation.distanceToBoundaryMeters ?? 'unknown'}m from boundary after ${session.consecutiveOutsideReadings} reading(s)).`;

    const record = this.getOrCreateDailyRecord(bucket, session.teacherId, session.attendanceDate, session.campusId, now);
    record.classification = 'WORKSTATION_BREACH';
    record.verificationState = 'ATTENDANCE_EXCEPTION';
    record.lifecycleStatus = 'PENDING_REVIEW';

    const exc = this.createException(bucket, {
      teacherId: session.teacherId,
      attendanceDate: session.attendanceDate,
      recordId: record.recordId,
      code: 'WORKSTATION_GEOFENCE_BREACH',
      severity: 'critical',
      summary: 'School workstation tablet taken outside approved school perimeter',
      details: `${session.breachReason} Session ${session.sessionId} was automatically locked and terminated. Administrator review is required to restore workstation access.`,
      createdAt: now,
    });

    this.createFraudSignal(bucket, {
      teacherId: session.teacherId,
      attendanceDate: session.attendanceDate,
      category: 'WORKSTATION_GEOFENCE_BREACH',
      severity: 'critical',
      neutralDescription: `Workstation tablet ${session.workstationDeviceId} triggered confirmed geofence breach; session locked pending administrative review.`,
      evidenceRefs: [session.sessionId, exc.exceptionId],
      detectedAt: now,
    });

    this.pushNotification(bucket, {
      recipientType: 'school_admin',
      recipientId: 'school_admin',
      category: 'workstation_breach',
      title: 'CRITICAL: Workstation Geofence Breach & Lockout',
      message: `Workstation tablet ${session.workstationDeviceId} (${session.teacherId}) left school premises. Session locked; admin restoration required.`,
      referenceId: session.sessionId,
      createdAt: now,
    });
    this.pushNotification(bucket, {
      recipientType: 'teacher',
      recipientId: session.teacherId,
      category: 'workstation_breach',
      title: 'Workstation Session Locked (Geofence Breach)',
      message: 'Your school workstation tablet was detected outside the school perimeter and locked. Contact school administration for review and restoration.',
      referenceId: session.sessionId,
      createdAt: now,
    });

    record.movementTimeline.push({
      timestamp: now,
      source: 'school_workstation_tablet',
      eventType: 'WORKSTATION_GEOFENCE_BREACH',
      summary: 'Workstation confirmed outside school perimeter — session locked & terminated',
      referenceId: exc.exceptionId,
    });
    record.updatedAt = now;

    this.appendAudit(
      bucket,
      actor,
      'WORKSTATION_GEOFENCE_BREACH_LOCKED',
      'workstation_session',
      session.sessionId,
      session.breachReason,
      { deviceId: session.workstationDeviceId, distanceMeters: evaluation.distanceToBoundaryMeters },
      now,
    );

    return { session: { ...session }, breachTriggered: true, uncertainIgnored: false, exceptionCreated: exc };
  }

  closeWorkstationSession(
    actor: AsamActorContext,
    input: { sessionId: string; closedAt?: string; closureNote?: string },
  ): { session: AsamWorkstationSession; dailyRecord: AsamDailyAttendanceRecord } {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const session = bucket.workstationSessions.get(input.sessionId);
    if (!session) {
      throw new AsamDomainError('Workstation session not found.', 404, 'SESSION_NOT_FOUND');
    }
    this.assertTeacherOrAdminForStaff(actor, session.teacherId);
    if (session.status !== 'active') {
      throw new AsamDomainError(`Cannot close workstation session in status "${session.status}".`, 409, 'SESSION_NOT_ACTIVE');
    }

    const now = input.closedAt || new Date().toISOString();
    session.status = 'closed';
    session.closedAt = now;
    session.closureNote = input.closureNote?.trim();

    const record = this.getOrCreateDailyRecord(bucket, session.teacherId, session.attendanceDate, session.campusId, now);
    record.workstationClosedAt = now;

    const hasOpenExceptions = record.exceptionIds.some((id) => {
      const e = bucket.exceptions.get(id);
      return e && (e.status === 'open' || e.status === 'disputed_by_teacher' || e.status === 'under_review');
    });
    record.lifecycleStatus = hasOpenExceptions ? 'PENDING_REVIEW' : 'CLOSED';

    record.movementTimeline.push({
      timestamp: now,
      source: 'school_workstation_tablet',
      eventType: 'WORKSTATION_CLOSED',
      summary: `Formal end-of-day workstation closure completed (${record.lifecycleStatus})`,
      referenceId: session.sessionId,
    });
    record.updatedAt = now;

    this.appendAudit(
      bucket,
      actor,
      'WORKSTATION_SESSION_CLOSED',
      'workstation_session',
      session.sessionId,
      `Formally closed workstation session for ${session.teacherId}; attendance status ${record.lifecycleStatus}.`,
      { closedAt: now, lifecycleStatus: record.lifecycleStatus },
      now,
    );

    return { session: { ...session }, dailyRecord: record };
  }

  restoreLockedWorkstationSession(
    actor: AsamActorContext,
    input: { sessionId: string; restorationNote: string },
  ): AsamWorkstationSession {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const session = bucket.workstationSessions.get(input.sessionId);
    if (!session || session.status !== 'locked_geofence_breach') {
      throw new AsamDomainError('No locked breach workstation session found with that ID.', 404, 'LOCKED_SESSION_NOT_FOUND');
    }
    const now = new Date().toISOString();
    session.status = 'closed';
    session.restoredBy = actor.actorId;
    session.restoredAt = now;
    session.restorationNote = input.restorationNote.trim();

    this.pushNotification(bucket, {
      recipientType: 'teacher',
      recipientId: session.teacherId,
      category: 'workstation_breach',
      title: 'Workstation Access Restored by Administrator',
      message: `Administrator review completed for workstation tablet ${session.workstationDeviceId}. You may start a new on-campus workstation session.`,
      referenceId: session.sessionId,
      createdAt: now,
    });
    this.appendAudit(bucket, actor, 'WORKSTATION_BREACH_RESTORED', 'workstation_session', session.sessionId, `Restored locked workstation ${session.workstationDeviceId}: ${input.restorationNote}`, {}, now);
    return { ...session };
  }

  // ==========================================================================
  // 7. EXEAT & OFF-SITE MOVEMENT AUTHORISATION
  // ==========================================================================

  requestExeat(
    actor: AsamActorContext,
    input: {
      teacherId: string;
      reason: string;
      destination: string;
      requestedDepartureAt: string;
      expectedReturnAt: string;
      supportingDocumentRef?: string;
    },
  ): AsamExeatRequest {
    this.assertTeacherOrAdminForStaff(actor, input.teacherId);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    if (Date.parse(input.expectedReturnAt) <= Date.parse(input.requestedDepartureAt)) {
      throw new AsamDomainError('Expected return time must be after requested departure time.', 400, 'INVALID_EXEAT_WINDOW');
    }
    const now = new Date().toISOString();
    const attendanceDate = datePartUtc(input.requestedDepartureAt);
    const exeat: AsamExeatRequest = {
      exeatId: makeId('ext'),
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      teacherId: input.teacherId,
      attendanceDate,
      reason: input.reason.trim(),
      destination: input.destination.trim(),
      requestedDepartureAt: input.requestedDepartureAt,
      expectedReturnAt: input.expectedReturnAt,
      supportingDocumentRef: input.supportingDocumentRef?.trim(),
      status: 'pending',
      decisions: [],
      createdAt: now,
      updatedAt: now,
    };
    bucket.exeats.set(exeat.exeatId, exeat);

    this.pushNotification(bucket, {
      recipientType: 'school_admin',
      recipientId: 'school_admin',
      category: 'exeat_update',
      title: 'New Staff Exeat Request',
      message: `Teacher ${input.teacherId} requested off-site exeat to ${exeat.destination} (${exeat.reason}).`,
      referenceId: exeat.exeatId,
      createdAt: now,
    });
    this.appendAudit(bucket, actor, 'EXEAT_REQUESTED', 'exeat', exeat.exeatId, `Requested exeat to ${exeat.destination}.`, { attendanceDate }, now);
    return { ...exeat, decisions: [...exeat.decisions] };
  }

  decideExeat(
    actor: AsamActorContext,
    input: {
      exeatId: string;
      action: AsamExeatDecision['action'];
      note: string;
      modifiedDepartureAt?: string;
      modifiedReturnAt?: string;
    },
  ): AsamExeatRequest {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const exeat = bucket.exeats.get(input.exeatId);
    if (!exeat) {
      throw new AsamDomainError('Exeat request not found.', 404, 'EXEAT_NOT_FOUND');
    }
    const now = new Date().toISOString();
    const decision: AsamExeatDecision = {
      decisionId: makeId('dec'),
      action: input.action,
      decidedBy: actor.actorId,
      decidedByName: actor.actorName,
      decidedAt: now,
      note: input.note.trim(),
      modifiedDepartureAt: input.modifiedDepartureAt,
      modifiedReturnAt: input.modifiedReturnAt,
    };
    exeat.decisions.push(decision);
    exeat.updatedAt = now;

    switch (input.action) {
      case 'approve':
        exeat.status = 'approved';
        exeat.approvedDepartureAt = exeat.requestedDepartureAt;
        exeat.approvedReturnAt = exeat.expectedReturnAt;
        break;
      case 'modify_conditions':
        exeat.status = 'modified_approved';
        exeat.approvedDepartureAt = input.modifiedDepartureAt || exeat.requestedDepartureAt;
        exeat.approvedReturnAt = input.modifiedReturnAt || exeat.expectedReturnAt;
        break;
      case 'reject':
        exeat.status = 'rejected';
        break;
      case 'request_clarification':
        exeat.status = 'clarification_requested';
        break;
      case 'revoke':
        exeat.status = 'revoked';
        break;
    }

    this.pushNotification(bucket, {
      recipientType: 'teacher',
      recipientId: exeat.teacherId,
      category: 'exeat_update',
      title: `Exeat Request ${exeat.status.replace(/_/g, ' ').toUpperCase()}`,
      message: `${actor.actorName}: ${input.note}`,
      referenceId: exeat.exeatId,
      createdAt: now,
    });
    this.appendAudit(bucket, actor, `EXEAT_${input.action.toUpperCase()}`, 'exeat', exeat.exeatId, `Exeat ${exeat.exeatId} updated to ${exeat.status}.`, { note: input.note }, now);
    return { ...exeat, decisions: [...exeat.decisions] };
  }

  listExeats(actor: AsamActorContext, filter?: { teacherId?: string; attendanceDate?: string; status?: AsamExeatRequest['status'] }): AsamExeatRequest[] {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    return Array.from(bucket.exeats.values()).filter((ex) => {
      if (!ADMIN_ROLES.has(actor.actorRole) && ex.teacherId !== actor.actorId) return false;
      if (filter?.teacherId && ex.teacherId !== filter.teacherId) return false;
      if (filter?.attendanceDate && ex.attendanceDate !== filter.attendanceDate) return false;
      if (filter?.status && ex.status !== filter.status) return false;
      return true;
    });
  }

  // ==========================================================================
  // 8. OPTIONAL BIOMETRIC CORROBORATION (PROTECTED DIGEST ONLY — NEVER RAW IMAGES)
  // ==========================================================================

  recordBiometricCorroboration(
    actor: AsamActorContext,
    input: {
      teacherId: string;
      biometricDeviceId: string;
      entranceId?: string;
      templateDigestHash: string;
      verifiedAt?: string;
      confidenceScore?: number;
      rawImageBase64?: unknown; // Explicitly rejected if caller attempts to send raw fingerprint image!
    },
  ): { corroboration: AsamBiometricCorroborationEvent; dailyRecord: AsamDailyAttendanceRecord } {
    this.assertAuthorizedOrigin(actor);
    if (input.rawImageBase64 !== undefined) {
      throw new AsamDomainError(
        'Raw fingerprint images are strictly prohibited. Submit only a protected template digest hash from a registered biometric terminal.',
        400,
        'RAW_BIOMETRIC_IMAGE_PROHIBITED',
      );
    }
    if (!/^[a-fA-F0-9]{32,128}$/.test(input.templateDigestHash)) {
      throw new AsamDomainError('Valid protected hexadecimal template digest hash is required.', 400, 'INVALID_TEMPLATE_DIGEST');
    }

    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const verifiedAt = input.verifiedAt || new Date().toISOString();
    const serverReceivedAt = new Date().toISOString();
    const attendanceDate = datePartUtc(verifiedAt);

    const corroboration: AsamBiometricCorroborationEvent = {
      corroborationId: makeId('bio'),
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      teacherId: input.teacherId,
      attendanceDate,
      biometricDeviceId: input.biometricDeviceId,
      entranceId: input.entranceId,
      templateDigestHash: input.templateDigestHash.toLowerCase(),
      verifiedAt,
      serverReceivedAt,
      verificationMethod: 'fingerprint_terminal_match',
      confidenceScore: input.confidenceScore ?? 99.2,
    };
    bucket.biometricCorroborations.set(corroboration.corroborationId, corroboration);

    const record = this.getOrCreateDailyRecord(bucket, input.teacherId, attendanceDate, undefined, serverReceivedAt);
    record.biometricCorroborationId = corroboration.corroborationId;
    record.biometricVerifiedAt = verifiedAt;
    record.movementTimeline.push({
      timestamp: verifiedAt,
      source: 'biometric_terminal',
      eventType: 'BIOMETRIC_CORROBORATED',
      summary: `Fingerprint terminal ${input.biometricDeviceId} corroborated teacher identity (digest verified)`,
      referenceId: corroboration.corroborationId,
    });

    const schedule = this.resolveEffectiveSchedule(bucket, input.teacherId, record.campusId);
    if (record.phoneArrivalAt && record.workstationActivatedAt) {
      this.reconcileVerifiedAttendance(bucket, record, schedule, serverReceivedAt);
    } else {
      record.verificationState = 'BIOMETRICALLY_CORROBORATED';
    }
    record.updatedAt = serverReceivedAt;

    this.appendAudit(
      bucket,
      actor,
      'BIOMETRIC_CORROBORATION_RECORDED',
      'biometric_corroboration',
      corroboration.corroborationId,
      `Recorded protected fingerprint corroboration for ${input.teacherId} via terminal ${input.biometricDeviceId}.`,
      { entranceId: input.entranceId },
      serverReceivedAt,
    );

    return { corroboration, dailyRecord: record };
  }

  // ==========================================================================
  // 9. PHYSICAL PRESENCE DISCREPANCY & END-OF-DAY RECONCILIATION
  // ==========================================================================

  reportPhysicalPresenceDiscrepancy(
    actor: AsamActorContext,
    input: { teacherId: string; attendanceDate: string; observationNote: string },
  ): { dailyRecord: AsamDailyAttendanceRecord; exception: AsamAttendanceException; signal: AsamFraudAnomalySignal } {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const now = new Date().toISOString();
    const record = this.getOrCreateDailyRecord(bucket, input.teacherId, input.attendanceDate, undefined, now);
    record.verificationState = 'ATTENDANCE_EXCEPTION';
    record.classification = 'ADMINISTRATIVE_REVIEW';
    record.lifecycleStatus = 'PENDING_REVIEW';

    const exception = this.createException(bucket, {
      teacherId: input.teacherId,
      attendanceDate: input.attendanceDate,
      recordId: record.recordId,
      code: 'PHYSICAL_PRESENCE_DISCREPANCY',
      severity: 'high',
      summary: 'Device presence recorded without confirmed physical presence on campus',
      details: `${input.observationNote.trim()} Device presence alone cannot confirm personal presence; record moved to Administrative Review.`,
      createdAt: now,
    });
    const signal = this.createFraudSignal(bucket, {
      teacherId: input.teacherId,
      attendanceDate: input.attendanceDate,
      category: 'PHONE_PRESENT_WITHOUT_PHYSICAL_CORROBORATION',
      severity: 'high',
      neutralDescription: `Supervisor reported teacher was not physically present despite paired device signal (${input.observationNote.trim()}).`,
      evidenceRefs: [record.recordId, exception.exceptionId],
      detectedAt: now,
    });
    record.movementTimeline.push({
      timestamp: now,
      source: 'admin_correction',
      eventType: 'PHYSICAL_PRESENCE_DISCREPANCY',
      summary: 'Flagged for administrative review — device presence alone cannot confirm physical presence',
      referenceId: exception.exceptionId,
    });
    record.updatedAt = now;

    this.appendAudit(bucket, actor, 'PHYSICAL_PRESENCE_DISCREPANCY_REPORTED', 'daily_record', record.recordId, exception.summary, {}, now);
    return { dailyRecord: record, exception, signal };
  }

  reconcileAttendanceDay(
    actor: AsamActorContext,
    attendanceDate: string,
    options?: { serverNowIso?: string },
  ): AsamDailyAttendanceRecord[] {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const now = options?.serverNowIso || new Date().toISOString();
    const results: AsamDailyAttendanceRecord[] = [];

    for (const staff of bucket.staff.values()) {
      if (!staff.active) continue;
      const record = this.getOrCreateDailyRecord(bucket, staff.teacherId, attendanceDate, staff.assignedCampusId, now);

      // 1. Approved leave always overrides absence
      const leave = this.isTeacherOnApprovedLeave(bucket, staff.teacherId, attendanceDate);
      if (leave) {
        record.classification = 'APPROVED_LEAVE';
        record.verificationState = 'ATTENDANCE_VERIFIED';
        record.lifecycleStatus = 'CLOSED';
        record.updatedAt = now;
        results.push(record);
        continue;
      }

      // 2. Phone arrived, workstation never activated -> MISSING_WORKSTATION_ACTIVATION (never verified!)
      if (record.phoneArrivalAt && !record.workstationActivatedAt) {
        record.classification = 'PENDING_VERIFICATION';
        record.verificationState = 'PENDING_RECONCILIATION';
        record.lifecycleStatus = 'PENDING_REVIEW';
        const hasExc = record.exceptionIds.some((id) => bucket.exceptions.get(id)?.code === 'MISSING_WORKSTATION_ACTIVATION');
        if (!hasExc) {
          this.createException(bucket, {
            teacherId: staff.teacherId,
            attendanceDate,
            recordId: record.recordId,
            code: 'MISSING_WORKSTATION_ACTIVATION',
            severity: 'medium',
            summary: 'Personal phone arrived on campus without workstation activation',
            details: 'Phone geofence arrival was detected, but the assigned school workstation tablet was never activated. Attendance remains unverified pending administrative review.',
            createdAt: now,
          });
          // Track repeated missing workstation activation
          const repeated = Array.from(bucket.exceptions.values()).filter(
            (e) => e.teacherId === staff.teacherId && e.code === 'MISSING_WORKSTATION_ACTIVATION',
          );
          if (repeated.length >= 2) {
            this.createFraudSignal(bucket, {
              teacherId: staff.teacherId,
              attendanceDate,
              category: 'REPEATED_MISSING_WORKSTATION_ACTIVATION',
              severity: 'medium',
              neutralDescription: `Phone arrival without workstation activation occurred ${repeated.length} times; administrative check recommended.`,
              evidenceRefs: repeated.map((e) => e.exceptionId),
              detectedAt: now,
            });
          }
        }
        record.updatedAt = now;
        results.push(record);
        continue;
      }

      // 3. Workstation activated but never formally closed -> INCOMPLETE_WORKSTATION_CLOSURE (never invent sign-out!)
      if (record.workstationActivatedAt && !record.workstationClosedAt) {
        const activeSession = record.activeWorkstationSessionId
          ? bucket.workstationSessions.get(record.activeWorkstationSessionId)
          : undefined;
        if (activeSession && activeSession.status === 'active') {
          activeSession.status = 'pending_review';
          record.classification = 'INCOMPLETE_WORKSTATION_CLOSURE';
          record.verificationState = 'ATTENDANCE_EXCEPTION';
          record.lifecycleStatus = 'PENDING_REVIEW';
          const hasExc = record.exceptionIds.some((id) => bucket.exceptions.get(id)?.code === 'INCOMPLETE_WORKSTATION_CLOSURE');
          if (!hasExc) {
            this.createException(bucket, {
              teacherId: staff.teacherId,
              attendanceDate,
              recordId: record.recordId,
              code: 'INCOMPLETE_WORKSTATION_CLOSURE',
              severity: 'medium',
              summary: 'Workstation session was not formally closed before end of day',
              details: 'End-of-day reconciliation detected an unclosed workstation session. No artificial closing timestamp was generated.',
              createdAt: now,
            });
          }
          record.updatedAt = now;
        }
        results.push(record);
        continue;
      }

      // 4. Location unavailable / permission revoked -> NEVER classify as ABSENT!
      if (record.classification === 'LOCATION_UNAVAILABLE') {
        results.push(record);
        continue;
      }

      // 5. Genuine no-show (no phone arrival, no workstation activation, no biometric, no location outage, no leave) -> ABSENT
      if (!record.phoneArrivalAt && !record.workstationActivatedAt && !record.biometricCorroborationId) {
        record.classification = 'ABSENT';
        record.verificationState = 'ATTENDANCE_VERIFIED';
        record.lifecycleStatus = 'CLOSED';
        record.updatedAt = now;
      }

      results.push(record);
    }

    this.appendAudit(bucket, actor, 'DAY_RECONCILED', 'attendance_day', attendanceDate, `Reconciled staff attendance for ${attendanceDate} (${results.length} staff records).`, {}, now);
    return results;
  }

  // ==========================================================================
  // 10. TEACHER DISPUTES, EXCEPTION RESOLUTION & IMMUTABLE ADMIN CORRECTIONS
  // ==========================================================================

  disputeException(
    actor: AsamActorContext,
    input: { exceptionId: string; reason: string; evidenceNote?: string },
  ): AsamAttendanceException {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const exc = bucket.exceptions.get(input.exceptionId);
    if (!exc) {
      throw new AsamDomainError('Attendance exception not found.', 404, 'EXCEPTION_NOT_FOUND');
    }
    this.assertTeacherOrAdminForStaff(actor, exc.teacherId);
    const now = new Date().toISOString();
    exc.status = 'disputed_by_teacher';
    exc.dispute = {
      disputedAt: now,
      disputedByTeacherId: exc.teacherId,
      reason: input.reason.trim(),
      evidenceNote: input.evidenceNote?.trim(),
    };
    this.pushNotification(bucket, {
      recipientType: 'school_admin',
      recipientId: 'school_admin',
      category: 'dispute_submitted',
      title: 'Teacher Disputed Attendance Exception',
      message: `Teacher ${exc.teacherId} submitted a dispute for ${exc.code}: ${input.reason}`,
      referenceId: exc.exceptionId,
      createdAt: now,
    });
    this.appendAudit(bucket, actor, 'EXCEPTION_DISPUTED', 'exception', exc.exceptionId, `Teacher disputed exception ${exc.code}: ${input.reason}`, {}, now);
    return { ...exc };
  }

  resolveException(
    actor: AsamActorContext,
    input: { exceptionId: string; outcome: 'resolved' | 'dismissed'; note: string },
  ): AsamAttendanceException {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const exc = bucket.exceptions.get(input.exceptionId);
    if (!exc) {
      throw new AsamDomainError('Attendance exception not found.', 404, 'EXCEPTION_NOT_FOUND');
    }
    const now = new Date().toISOString();
    exc.status = input.outcome;
    exc.resolution = {
      resolvedAt: now,
      resolvedBy: actor.actorId,
      resolvedByName: actor.actorName,
      outcome: input.outcome,
      note: input.note.trim(),
    };
    this.appendAudit(bucket, actor, 'EXCEPTION_RESOLVED', 'exception', exc.exceptionId, `Marked exception ${exc.code} as ${input.outcome}: ${input.note}`, {}, now);
    return { ...exc };
  }

  reviewFraudSignal(
    actor: AsamActorContext,
    input: { signalId: string; reviewStatus: 'reviewed_benign' | 'escalated_for_hr_review'; reviewNote: string },
  ): AsamFraudAnomalySignal {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const sig = bucket.fraudSignals.get(input.signalId);
    if (!sig) {
      throw new AsamDomainError('Anomaly review signal not found.', 404, 'SIGNAL_NOT_FOUND');
    }
    const now = new Date().toISOString();
    sig.reviewStatus = input.reviewStatus;
    sig.reviewedBy = actor.actorId;
    sig.reviewedAt = now;
    sig.reviewNote = input.reviewNote.trim();
    this.appendAudit(bucket, actor, 'FRAUD_SIGNAL_REVIEWED', 'fraud_signal', sig.signalId, `Reviewed anomaly ${sig.category} -> ${input.reviewStatus}.`, { reviewNote: input.reviewNote }, now);
    return { ...sig };
  }

  /**
   * Immutable Administrative Attendance Correction:
   * Preserves original record evidence, captures reason, admin identity, timestamp,
   * and appends to immutable correction ledger + audit trail. Never deletes evidence!
   */
  correctAttendanceRecord(
    actor: AsamActorContext,
    input: {
      teacherId: string;
      attendanceDate: string;
      correctedClassification: AsamAttendanceClassification;
      correctedVerificationState?: AsamVerificationState;
      reason: string;
      approvedBy?: string;
    },
  ): { correction: AsamRecordCorrection; dailyRecord: AsamDailyAttendanceRecord } {
    this.assertAdmin(actor);
    if (!input.reason || input.reason.trim().length < 5) {
      throw new AsamDomainError('A detailed administrative correction reason (minimum 5 characters) is mandatory.', 400, 'CORRECTION_REASON_REQUIRED');
    }
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const now = new Date().toISOString();
    const record = this.getOrCreateDailyRecord(bucket, input.teacherId, input.attendanceDate, undefined, now);

    const correction: AsamRecordCorrection = {
      correctionId: makeId('cor'),
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      recordId: record.recordId,
      teacherId: record.teacherId,
      attendanceDate: record.attendanceDate,
      originalClassification: record.classification,
      originalVerificationState: record.verificationState,
      correctedClassification: input.correctedClassification,
      correctedVerificationState: input.correctedVerificationState || 'ATTENDANCE_VERIFIED',
      reason: input.reason.trim(),
      correctedBy: actor.actorId,
      correctedByName: actor.actorName,
      approvedBy: input.approvedBy,
      correctedAt: now,
    };

    bucket.corrections.push(correction);
    record.classification = correction.correctedClassification;
    record.verificationState = correction.correctedVerificationState;
    record.correctionIds.push(correction.correctionId);
    record.lifecycleStatus = 'CLOSED';
    record.movementTimeline.push({
      timestamp: now,
      source: 'admin_correction',
      eventType: 'ADMIN_CORRECTION',
      summary: `Admin corrected ${correction.originalClassification} -> ${correction.correctedClassification} (${correction.reason})`,
      referenceId: correction.correctionId,
    });
    record.updatedAt = now;

    this.pushNotification(bucket, {
      recipientType: 'teacher',
      recipientId: record.teacherId,
      category: 'correction_applied',
      title: 'Attendance Record Updated via Audited Correction',
      message: `Your attendance on ${record.attendanceDate} was updated from ${correction.originalClassification} to ${correction.correctedClassification} by ${actor.actorName}. Reason: ${correction.reason}`,
      referenceId: correction.correctionId,
      createdAt: now,
    });
    this.appendAudit(
      bucket,
      actor,
      'ATTENDANCE_RECORD_CORRECTED',
      'record_correction',
      correction.correctionId,
      `Corrected ${record.teacherId} (${record.attendanceDate}) from ${correction.originalClassification} to ${correction.correctedClassification}: ${correction.reason}`,
      { recordId: record.recordId, approvedBy: input.approvedBy },
      now,
    );

    return { correction, dailyRecord: record };
  }

  // ==========================================================================
  // 11. DASHBOARDS, PROFILES, ANALYTICS, AUDIT & COMMISSIONING
  // ==========================================================================

  getDailyOverview(actor: AsamActorContext, attendanceDate: string): {
    metrics: AsamDailyOverviewMetrics;
    records: Array<AsamDailyAttendanceRecord & { teacherName: string; department: string; staffCode: string }>;
  } {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const activeStaff = Array.from(bucket.staff.values()).filter((s) => s.active);

    const records = activeStaff.map((staff) => {
      const existing = bucket.dailyRecords.get(`${staff.teacherId}::${attendanceDate}`);
      const base =
        existing ||
        ({
          recordId: `virtual_${staff.teacherId}_${attendanceDate}`,
          tenantId: bucket.tenantId,
          schoolInstanceId: bucket.schoolInstanceId,
          teacherId: staff.teacherId,
          attendanceDate,
          campusId: staff.assignedCampusId,
          verificationModeApplied: bucket.policy.verificationMode,
          biometricRequiredForRecord: this.isBiometricRequiredForTeacher(bucket, staff.teacherId, staff.assignedCampusId),
          verificationState: 'PENDING_RECONCILIATION' as AsamVerificationState,
          classification: this.isTeacherOnApprovedLeave(bucket, staff.teacherId, attendanceDate)
            ? ('APPROVED_LEAVE' as AsamAttendanceClassification)
            : ('PENDING_VERIFICATION' as AsamAttendanceClassification),
          lifecycleStatus: 'OPEN' as const,
          exeatIds: [],
          exceptionIds: [],
          correctionIds: [],
          movementTimeline: [],
          createdAt: `${attendanceDate}T00:00:00.000Z`,
          updatedAt: `${attendanceDate}T00:00:00.000Z`,
        });
      return {
        ...base,
        teacherName: staff.fullName,
        department: staff.department,
        staffCode: staff.staffCode,
      };
    });

    const countBy = (cls: AsamAttendanceClassification) => records.filter((r) => r.classification === cls).length;
    const earlyArrivalCount = countBy('EARLY_ARRIVAL');
    const onTimeCount = countBy('ON_TIME');
    const lateArrivalCount = countBy('LATE_ARRIVAL');
    const verifiedPresentCount = countBy('PRESENT') + earlyArrivalCount + onTimeCount + lateArrivalCount;

    const openExceptionsCount = Array.from(bucket.exceptions.values()).filter(
      (e) => e.attendanceDate === attendanceDate && (e.status === 'open' || e.status === 'disputed_by_teacher' || e.status === 'under_review'),
    ).length;
    const pendingExeatsCount = Array.from(bucket.exeats.values()).filter((ex) => ex.status === 'pending').length;
    const pendingFraudReviewCount = Array.from(bucket.fraudSignals.values()).filter((s) => s.reviewStatus === 'pending_investigation').length;

    return {
      metrics: {
        attendanceDate,
        totalActiveStaff: activeStaff.length,
        verifiedPresentCount,
        earlyArrivalCount,
        onTimeCount,
        lateArrivalCount,
        authorisedOffSiteCount: countBy('AUTHORISED_OFF_SITE'),
        unauthorisedDepartureCount: countBy('UNAUTHORISED_DEPARTURE'),
        workstationBreachCount: countBy('WORKSTATION_BREACH'),
        incompleteClosureCount: countBy('INCOMPLETE_WORKSTATION_CLOSURE'),
        pendingVerificationCount: countBy('PENDING_VERIFICATION'),
        locationUnavailableCount: countBy('LOCATION_UNAVAILABLE'),
        approvedLeaveCount: countBy('APPROVED_LEAVE'),
        absentCount: countBy('ABSENT'),
        openExceptionsCount,
        pendingExeatsCount,
        pendingFraudReviewCount,
      },
      records,
    };
  }

  getTeacherAttendanceProfile(actor: AsamActorContext, teacherId: string, attendanceDate?: string): {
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
  } {
    this.assertTeacherOrAdminForStaff(actor, teacherId);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const targetDate = attendanceDate || new Date().toISOString().slice(0, 10);
    const staff = bucket.staff.get(teacherId);
    const pairing = this.findActivePairingForTeacher(bucket, teacherId);
    const devices = Array.from(bucket.devices.values()).filter((d) => d.teacherId === teacherId);
    const historicalRecords = Array.from(bucket.dailyRecords.values())
      .filter((r) => r.teacherId === teacherId)
      .sort((a, b) => b.attendanceDate.localeCompare(a.attendanceDate));
    const todayRecord = bucket.dailyRecords.get(`${teacherId}::${targetDate}`);
    const activeWorkstationSession = Array.from(bucket.workstationSessions.values()).find(
      (s) => s.teacherId === teacherId && (s.status === 'active' || s.status === 'locked_geofence_breach'),
    );
    const exeats = Array.from(bucket.exeats.values())
      .filter((e) => e.teacherId === teacherId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const exceptions = Array.from(bucket.exceptions.values())
      .filter((e) => e.teacherId === teacherId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const corrections = bucket.corrections
      .filter((c) => c.teacherId === teacherId)
      .sort((a, b) => b.correctedAt.localeCompare(a.correctedAt));
    const notifications = bucket.notifications
      .filter((n) => n.recipientType === 'teacher' && n.recipientId === teacherId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return {
      staff,
      policy: { ...bucket.policy },
      pairing,
      devices,
      todayRecord,
      activeWorkstationSession,
      historicalRecords,
      exeats,
      exceptions,
      corrections,
      notifications,
    };
  }

  getAnalyticsReport(
    actor: AsamActorContext,
    input: { period: AsamAnalyticsReport['period']; fromDate: string; toDate: string },
  ): AsamAnalyticsReport {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const matching = Array.from(bucket.dailyRecords.values()).filter(
      (r) => r.attendanceDate >= input.fromDate && r.attendanceDate <= input.toDate,
    );
    const total = matching.length;
    const onTimeOrEarly = matching.filter((r) => r.classification === 'ON_TIME' || r.classification === 'EARLY_ARRIVAL').length;
    const late = matching.filter((r) => r.classification === 'LATE_ARRIVAL').length;

    const deptMap = new Map<string, { total: number; onTime: number; late: number; exceptions: number }>();
    const campusMap = new Map<string, { total: number; verified: number; breaches: number }>();

    for (const r of matching) {
      const dept = bucket.staff.get(r.teacherId)?.department || 'General';
      const dStats = deptMap.get(dept) || { total: 0, onTime: 0, late: 0, exceptions: 0 };
      dStats.total += 1;
      if (r.classification === 'ON_TIME' || r.classification === 'EARLY_ARRIVAL') dStats.onTime += 1;
      if (r.classification === 'LATE_ARRIVAL') dStats.late += 1;
      dStats.exceptions += r.exceptionIds.length;
      deptMap.set(dept, dStats);

      const cId = r.campusId || 'unassigned';
      const cStats = campusMap.get(cId) || { total: 0, verified: 0, breaches: 0 };
      cStats.total += 1;
      if (r.verificationState === 'ATTENDANCE_VERIFIED' || r.verificationState === 'BIOMETRICALLY_CORROBORATED') cStats.verified += 1;
      if (r.classification === 'WORKSTATION_BREACH') cStats.breaches += 1;
      campusMap.set(cId, cStats);
    }

    return {
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      period: input.period,
      fromDate: input.fromDate,
      toDate: input.toDate,
      totalRecords: total,
      punctualityRatePercent: total > 0 ? Math.round((onTimeOrEarly / total) * 1000) / 10 : 0,
      lateArrivalRatePercent: total > 0 ? Math.round((late / total) * 1000) / 10 : 0,
      authorisedOffSiteCount: matching.filter((r) => r.classification === 'AUTHORISED_OFF_SITE').length,
      unauthorisedDepartureCount: matching.filter((r) => r.classification === 'UNAUTHORISED_DEPARTURE').length,
      workstationBreachCount: matching.filter((r) => r.classification === 'WORKSTATION_BREACH').length,
      incompleteClosureCount: matching.filter((r) => r.classification === 'INCOMPLETE_WORKSTATION_CLOSURE').length,
      biometricCorroboratedCount: matching.filter((r) => Boolean(r.biometricCorroborationId)).length,
      departmentBreakdown: Array.from(deptMap.entries()).map(([department, s]) => ({
        department,
        totalStaffRecords: s.total,
        onTimeOrEarlyCount: s.onTime,
        lateCount: s.late,
        exceptionCount: s.exceptions,
      })),
      campusBreakdown: Array.from(campusMap.entries()).map(([campusId, s]) => ({
        campusId,
        campusName: bucket.campuses.get(campusId)?.name || campusId,
        totalRecords: s.total,
        verifiedCount: s.verified,
        breachCount: s.breaches,
      })),
    };
  }

  listExceptions(actor: AsamActorContext, status?: AsamAttendanceException['status']): AsamAttendanceException[] {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    return Array.from(bucket.exceptions.values())
      .filter((e) => {
        if (!ADMIN_ROLES.has(actor.actorRole) && e.teacherId !== actor.actorId) return false;
        if (status && e.status !== status) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  listFraudSignals(actor: AsamActorContext): AsamFraudAnomalySignal[] {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    return Array.from(bucket.fraudSignals.values()).sort((a, b) => b.detectedAt.localeCompare(a.detectedAt));
  }

  listCorrections(actor: AsamActorContext, teacherId?: string): AsamRecordCorrection[] {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    if (ADMIN_ROLES.has(actor.actorRole)) {
      return teacherId ? bucket.corrections.filter((c) => c.teacherId === teacherId) : [...bucket.corrections];
    }
    return bucket.corrections.filter((c) => c.teacherId === actor.actorId);
  }

  listWorkstationSessions(actor: AsamActorContext, teacherId?: string): AsamWorkstationSession[] {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const all = Array.from(bucket.workstationSessions.values());
    if (ADMIN_ROLES.has(actor.actorRole)) {
      return teacherId ? all.filter((s) => s.teacherId === teacherId) : all;
    }
    return all.filter((s) => s.teacherId === actor.actorId);
  }

  listNotifications(actor: AsamActorContext): AsamNotificationItem[] {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    if (ADMIN_ROLES.has(actor.actorRole)) {
      return bucket.notifications.filter((n) => n.recipientType === 'school_admin').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
    return bucket.notifications
      .filter((n) => n.recipientType === 'teacher' && n.recipientId === actor.actorId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  listAuditLogs(actor: AsamActorContext): AsamAuditLogEntry[] {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    return [...bucket.auditLogs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getCommissioningState(actor: AsamActorContext): AsamCommissioningState {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    return {
      ...bucket.commissioning,
      steps: bucket.commissioning.steps.map((s) => ({ ...s })),
    };
  }

  updateCommissioningStep(
    actor: AsamActorContext,
    input: { stepKey: AsamCommissioningStep['stepKey']; completed: boolean; evidenceNote?: string },
  ): AsamCommissioningState {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    const step = bucket.commissioning.steps.find((s) => s.stepKey === input.stepKey);
    if (!step) {
      throw new AsamDomainError(`Unknown commissioning step: ${input.stepKey}`, 400, 'INVALID_COMMISSIONING_STEP');
    }

    const now = new Date().toISOString();
    if (input.stepKey === 'human_production_activation_approved' && input.completed) {
      const prerequisitesPending = bucket.commissioning.steps.filter(
        (s) => s.stepKey !== 'human_production_activation_approved' && !s.completed,
      );
      if (prerequisitesPending.length > 0) {
        throw new AsamDomainError(
          `Cannot approve production activation until all prerequisite steps are completed (${prerequisitesPending.map((p) => p.stepKey).join(', ')}).`,
          409,
          'COMMISSIONING_PREREQUISITES_INCOMPLETE',
        );
      }
      bucket.commissioning.productionActivated = true;
      bucket.commissioning.pilotModeActive = false;
      bucket.commissioning.productionApprovedBy = actor.actorId;
      bucket.commissioning.productionApprovedAt = now;
    }

    step.completed = input.completed;
    step.completedBy = input.completed ? actor.actorId : undefined;
    step.completedAt = input.completed ? now : undefined;
    step.evidenceNote = input.evidenceNote?.trim();

    this.appendAudit(
      bucket,
      actor,
      'COMMISSIONING_STEP_UPDATED',
      'commissioning',
      input.stepKey,
      `Commissioning step "${input.stepKey}" set to ${input.completed ? 'completed' : 'pending'}.`,
      { evidenceNote: input.evidenceNote },
      now,
    );

    return this.getCommissioningState(actor);
  }

  // ==========================================================================
  // 10. INTERNAL STATE EXPORT / IMPORT FOR DURABLE POSTGRESQL PERSISTENCE
  // ==========================================================================

  hasSchoolState(tenantId: string, schoolInstanceId: string): boolean {
    return this.schools.has(this.bucketKey(tenantId, schoolInstanceId));
  }

  getDeviceInternal(tenantId: string, schoolInstanceId: string, deviceId: string): AsamRegisteredDevice | undefined {
    const bucket = this.schools.get(this.bucketKey(tenantId, schoolInstanceId));
    const device = bucket?.devices.get(deviceId);
    return device ? { ...device } : undefined;
  }

  getDeviceSecretInternal(tenantId: string, schoolInstanceId: string, deviceId: string): string | undefined {
    const bucket = this.schools.get(this.bucketKey(tenantId, schoolInstanceId));
    return bucket?.deviceSecrets.get(deviceId);
  }

  listCampusesInternal(tenantId: string, schoolInstanceId: string): AsamCampusGeofence[] {
    const bucket = this.schools.get(this.bucketKey(tenantId, schoolInstanceId));
    return bucket ? Array.from(bucket.campuses.values()) : [];
  }

  getPolicyInternal(tenantId: string, schoolInstanceId: string): AsamPolicyConfiguration {
    const bucket = this.getOrCreateBucket(tenantId, schoolInstanceId, 'system');
    return { ...bucket.policy };
  }

  appendAuditInternal(
    actor: AsamActorContext,
    action: string,
    entityType: string,
    entityId: string,
    summary: string,
    metadata: Record<string, unknown> = {},
    timestampIso?: string,
  ): AsamAuditLogEntry {
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId, actor.actorId);
    return this.appendAudit(bucket, actor, action, entityType, entityId, summary, metadata, timestampIso);
  }

  exportSchoolState(tenantId: string, schoolInstanceId: string): AsamSerializedSchoolState {
    const bucket = this.getOrCreateBucket(tenantId, schoolInstanceId, 'system');
    return {
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      policy: structuredClone(bucket.policy),
      campuses: Array.from(bucket.campuses.values()).map((v) => structuredClone(v)),
      staff: Array.from(bucket.staff.values()).map((v) => structuredClone(v)),
      approvedLeaves: Array.from(bucket.approvedLeaves.values()).map((v) => structuredClone(v)),
      devices: Array.from(bucket.devices.values()).map((v) => structuredClone(v)),
      deviceSecrets: Object.fromEntries(bucket.deviceSecrets.entries()),
      pairings: Array.from(bucket.pairings.values()).map((v) => structuredClone(v)),
      locationEvents: bucket.locationEvents.map((v) => structuredClone(v)),
      lastDeviceFix: Object.fromEntries(bucket.lastDeviceFix.entries()),
      workstationSessions: Array.from(bucket.workstationSessions.values()).map((v) => structuredClone(v)),
      exeats: Array.from(bucket.exeats.values()).map((v) => structuredClone(v)),
      biometricCorroborations: Array.from(bucket.biometricCorroborations.values()).map((v) => structuredClone(v)),
      dailyRecords: Array.from(bucket.dailyRecords.values()).map((v) => structuredClone(v)),
      exceptions: Array.from(bucket.exceptions.values()).map((v) => structuredClone(v)),
      corrections: bucket.corrections.map((v) => structuredClone(v)),
      fraudSignals: Array.from(bucket.fraudSignals.values()).map((v) => structuredClone(v)),
      notifications: bucket.notifications.map((v) => structuredClone(v)),
      auditLogs: bucket.auditLogs.map((v) => structuredClone(v)),
      commissioning: structuredClone(bucket.commissioning),
    };
  }

  importSchoolState(state: AsamSerializedSchoolState): void {
    const bucket: SchoolBucket = {
      tenantId: state.tenantId,
      schoolInstanceId: state.schoolInstanceId,
      policy: structuredClone(state.policy),
      campuses: new Map((state.campuses || []).map((c) => [c.campusId, structuredClone(c)])),
      staff: new Map((state.staff || []).map((s) => [s.teacherId, structuredClone(s)])),
      approvedLeaves: new Map((state.approvedLeaves || []).map((l) => [l.leaveId, structuredClone(l)])),
      devices: new Map((state.devices || []).map((d) => [d.deviceId, structuredClone(d)])),
      deviceSecrets: new Map(Object.entries(state.deviceSecrets || {})),
      pairings: new Map((state.pairings || []).map((p) => [p.pairingId, structuredClone(p)])),
      locationEvents: (state.locationEvents || []).map((e) => structuredClone(e)),
      eventIdempotencyKeys: new Map(
        (state.locationEvents || []).map((e) => [`${e.deviceId}::${e.eventId}`, structuredClone(e)]),
      ),
      lastDeviceFix: new Map(Object.entries(state.lastDeviceFix || {})),
      workstationSessions: new Map((state.workstationSessions || []).map((w) => [w.sessionId, structuredClone(w)])),
      exeats: new Map((state.exeats || []).map((ex) => [ex.exeatId, structuredClone(ex)])),
      biometricCorroborations: new Map((state.biometricCorroborations || []).map((b) => [b.corroborationId, structuredClone(b)])),
      dailyRecords: new Map(
        (state.dailyRecords || []).map((r) => [`${r.teacherId}::${r.attendanceDate}`, structuredClone(r)]),
      ),
      exceptions: new Map((state.exceptions || []).map((ex) => [ex.exceptionId, structuredClone(ex)])),
      corrections: (state.corrections || []).map((c) => structuredClone(c)),
      fraudSignals: new Map((state.fraudSignals || []).map((f) => [f.signalId, structuredClone(f)])),
      notifications: (state.notifications || []).map((n) => structuredClone(n)),
      auditLogs: (state.auditLogs || []).map((a) => structuredClone(a)),
      commissioning: state.commissioning
        ? structuredClone(state.commissioning)
        : defaultCommissioningState(state.tenantId, state.schoolInstanceId),
    };
    this.schools.set(this.bucketKey(state.tenantId, state.schoolInstanceId), bucket);
  }
}
