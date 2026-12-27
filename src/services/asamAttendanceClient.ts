import type {
  AsamActorContext,
  AsamAnalyticsReport,
  AsamAttendanceClassification,
  AsamAttendanceException,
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
  AsamNotificationItem,
  AsamPolicyConfiguration,
  AsamRecordCorrection,
  AsamRegisteredDevice,
  AsamStaffProfile,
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
    payload: { teacherId: string; workstationDeviceId: string; coordinates: AsamGeoPoint; accuracyMeters?: number },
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
