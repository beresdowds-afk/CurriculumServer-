import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { AsamActorContext, AsamGeoPoint } from '../../packages/shared-types/src/asamAttendance';
import { AsamAttendanceService } from './asamAttendanceService';
import { createAsamRouter, createAsamRuntime } from './asamRoutes';
import { signDeviceEventPayload } from './geofenceEngine';

const MAIN_CAMPUS_POLYGON: AsamGeoPoint[] = [
  { lat: 6.447, lng: 3.471 },
  { lat: 6.447, lng: 3.475 },
  { lat: 6.450, lng: 3.475 },
  { lat: 6.450, lng: 3.471 },
];

const ANNEX_CAMPUS_POLYGON: AsamGeoPoint[] = [
  { lat: 6.428, lng: 3.419 },
  { lat: 6.428, lng: 3.422 },
  { lat: 6.431, lng: 3.422 },
  { lat: 6.431, lng: 3.419 },
];

const INSIDE_MAIN: AsamGeoPoint = { lat: 6.4485, lng: 3.473 };
const INSIDE_ANNEX: AsamGeoPoint = { lat: 6.4295, lng: 3.4205 };
const OUTSIDE_FAR: AsamGeoPoint = { lat: 6.47, lng: 3.51 };
const NEAR_EDGE_BUFFER: AsamGeoPoint = { lat: 6.45012, lng: 3.473 }; // ~13m north of 6.450 boundary

function buildTestHarness() {
  const service = new AsamAttendanceService();
  const admin: AsamActorContext = {
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    actorId: 'admin-alpha',
    actorName: 'Principal Alpha',
    actorRole: 'principal',
    productOrigin: 'school_admin_suite',
  };
  const teacherA: AsamActorContext = {
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    actorId: 'teacher-a',
    actorName: 'Teacher A',
    actorRole: 'teacher',
    productOrigin: 'curriculum_flow_school_instance',
  };
  const teacherB: AsamActorContext = {
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    actorId: 'teacher-b',
    actorName: 'Teacher B',
    actorRole: 'teacher',
    productOrigin: 'curriculum_flow_school_instance',
  };

  service.registerCampusGeofence(admin, {
    campusId: 'cmp-main',
    name: 'Alpha Main Campus',
    code: 'ALP-M',
    address: '10 Main Road',
    polygon: MAIN_CAMPUS_POLYGON,
  });
  service.registerCampusGeofence(admin, {
    campusId: 'cmp-annex',
    name: 'Alpha Annex Campus',
    code: 'ALP-A',
    address: '22 Annex Road',
    polygon: ANNEX_CAMPUS_POLYGON,
  });

  service.registerStaffProfile(admin, {
    teacherId: 'teacher-a',
    staffCode: 'TCH-01',
    fullName: 'Teacher A',
    email: 'a@alpha.edu',
    department: 'Mathematics',
    staffCategory: 'teaching_staff',
    assignedCampusId: 'cmp-main',
  });
  service.registerStaffProfile(admin, {
    teacherId: 'teacher-b',
    staffCode: 'TCH-02',
    fullName: 'Teacher B',
    email: 'b@alpha.edu',
    department: 'Sciences',
    staffCategory: 'lab_instructor',
    assignedCampusId: 'cmp-annex',
  });

  const tabA = service.registerDevice(admin, {
    deviceId: 'tab-a',
    teacherId: 'teacher-a',
    deviceType: 'school_workstation_tablet',
    platform: 'managed_tablet_android',
    displayName: 'Tablet A',
    hardwareIdentifier: 'HW-TAB-A',
  });
  const mobA = service.registerDevice(admin, {
    deviceId: 'mob-a',
    teacherId: 'teacher-a',
    deviceType: 'personal_mobile_phone',
    platform: 'android',
    displayName: 'Phone A',
    hardwareIdentifier: 'HW-MOB-A',
  });
  const pairingA = service.pairTeacherDevices(admin, {
    teacherId: 'teacher-a',
    schoolWorkstationDeviceId: 'tab-a',
    personalMobileDeviceId: 'mob-a',
  });

  const tabB = service.registerDevice(admin, {
    deviceId: 'tab-b',
    teacherId: 'teacher-b',
    deviceType: 'school_workstation_tablet',
    platform: 'managed_tablet_ipados',
    displayName: 'Tablet B',
    hardwareIdentifier: 'HW-TAB-B',
  });
  const mobB = service.registerDevice(admin, {
    deviceId: 'mob-b',
    teacherId: 'teacher-b',
    deviceType: 'personal_mobile_phone',
    platform: 'ios',
    displayName: 'Phone B',
    hardwareIdentifier: 'HW-MOB-B',
  });
  const pairingB = service.pairTeacherDevices(admin, {
    teacherId: 'teacher-b',
    schoolWorkstationDeviceId: 'tab-b',
    personalMobileDeviceId: 'mob-b',
  });

  return { service, admin, teacherA, teacherB, tabA, mobA, pairingA, tabB, mobB, pairingB };
}

// ============================================================================
// PART 15 — ALL 24 MANDATORY ACCEPTANCE TEST SCENARIOS
// ============================================================================

test('Scenario 1: Standard TDAA on-time arrival automatically verifies on workstation activation without manual check-in', () => {
  const { service, teacherA } = buildTestHarness();
  const date = '2026-10-12';

  const entry = service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s1-entry',
      nonce: 'n1',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T07:55:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 12,
    },
    { serverNowIso: `${date}T07:55:02.000Z` },
  );
  assert.equal(entry.dailyRecord.verificationState, 'GEOLOCATION_ARRIVED');
  assert.equal(entry.dailyRecord.classification, 'PENDING_VERIFICATION');

  const act = service.activateWorkstationSession(teacherA, {
    teacherId: 'teacher-a',
    workstationDeviceId: 'tab-a',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
    activatedAt: `${date}T07:58:00.000Z`,
  });
  assert.ok(act.session);
  assert.equal(act.dailyRecord.verificationState, 'ATTENDANCE_VERIFIED');
  assert.equal(act.dailyRecord.classification, 'ON_TIME');
});

test('Scenario 2: Standard TDAA early arrival classifies EARLY_ARRIVAL', () => {
  const { service, teacherA } = buildTestHarness();
  const date = '2026-10-13';
  service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s2-entry',
      nonce: 'n2',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T07:35:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 10,
    },
    { serverNowIso: `${date}T07:35:01.000Z` },
  );
  const act = service.activateWorkstationSession(teacherA, {
    teacherId: 'teacher-a',
    workstationDeviceId: 'tab-a',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 8,
    activatedAt: `${date}T07:40:00.000Z`,
  });
  assert.equal(act.dailyRecord.classification, 'EARLY_ARRIVAL');
  assert.equal(act.dailyRecord.verificationState, 'ATTENDANCE_VERIFIED');
});

test('Scenario 3: Standard TDAA late arrival classifies LATE_ARRIVAL', () => {
  const { service, teacherA } = buildTestHarness();
  const date = '2026-10-14';
  service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s3-entry',
      nonce: 'n3',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T08:25:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 15,
    },
    { serverNowIso: `${date}T08:25:02.000Z` },
  );
  const act = service.activateWorkstationSession(teacherA, {
    teacherId: 'teacher-a',
    workstationDeviceId: 'tab-a',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
    activatedAt: `${date}T08:28:00.000Z`,
  });
  assert.equal(act.dailyRecord.classification, 'LATE_ARRIVAL');
});

test('Scenario 4: Phone arrival without workstation activation never verifies and flags MISSING_WORKSTATION_ACTIVATION', () => {
  const { service, admin, teacherA } = buildTestHarness();
  const date = '2026-10-15';
  service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s4-entry',
      nonce: 'n4',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T07:50:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 12,
    },
    { serverNowIso: `${date}T07:50:01.000Z` },
  );

  const reconciled = service.reconcileAttendanceDay(admin, date, { serverNowIso: `${date}T16:30:00.000Z` });
  const recA = reconciled.find((r) => r.teacherId === 'teacher-a')!;
  assert.equal(recA.classification, 'PENDING_VERIFICATION');
  assert.equal(recA.verificationState, 'PENDING_RECONCILIATION');
  const exceptions = service.listExceptions(admin);
  assert.ok(exceptions.some((e) => e.teacherId === 'teacher-a' && e.code === 'MISSING_WORKSTATION_ACTIVATION'));
});

test('Scenario 5: Workstation activated without phone arrival remains WORKSTATION_ACTIVATED / PENDING_VERIFICATION', () => {
  const { service, teacherA } = buildTestHarness();
  const date = '2026-10-16';
  const act = service.activateWorkstationSession(teacherA, {
    teacherId: 'teacher-a',
    workstationDeviceId: 'tab-a',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
    activatedAt: `${date}T07:55:00.000Z`,
  });
  assert.equal(act.dailyRecord.verificationState, 'WORKSTATION_ACTIVATED');
  assert.equal(act.dailyRecord.classification, 'PENDING_VERIFICATION');
});

test('Scenario 6: Formal end-of-day workstation closure followed by phone GEO_EXIT closes day normally', () => {
  const { service, teacherA } = buildTestHarness();
  const date = '2026-10-17';
  service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s6-entry',
      nonce: 'n6a',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T07:52:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 11,
    },
    { serverNowIso: `${date}T07:52:01.000Z` },
  );
  const act = service.activateWorkstationSession(teacherA, {
    teacherId: 'teacher-a',
    workstationDeviceId: 'tab-a',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
    activatedAt: `${date}T07:55:00.000Z`,
  });
  const closed = service.closeWorkstationSession(teacherA, {
    sessionId: act.session!.sessionId,
    closedAt: `${date}T15:35:00.000Z`,
  });
  assert.equal(closed.dailyRecord.lifecycleStatus, 'CLOSED');
  assert.equal(closed.dailyRecord.workstationClosedAt, `${date}T15:35:00.000Z`);

  const exit = service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s6-exit',
      nonce: 'n6b',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_EXIT',
      eventOccurredAt: `${date}T15:40:00.000Z`,
      coordinates: OUTSIDE_FAR,
      accuracyMeters: 14,
    },
    { serverNowIso: `${date}T15:40:02.000Z` },
  );
  assert.equal(exit.dailyRecord.classification, 'ON_TIME');
  assert.equal(exit.dailyRecord.lifecycleStatus, 'CLOSED');
  assert.equal(exit.dailyRecord.phoneFinalDepartureAt, `${date}T15:40:00.000Z`);
});

test('Scenario 7: Leaving at end of day without formal workstation closure records INCOMPLETE_WORKSTATION_CLOSURE without inventing sign-out timestamp', () => {
  const { service, teacherA } = buildTestHarness();
  const date = '2026-10-18';
  service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s7-entry',
      nonce: 'n7a',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T07:55:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 10,
    },
    { serverNowIso: `${date}T07:55:01.000Z` },
  );
  service.activateWorkstationSession(teacherA, {
    teacherId: 'teacher-a',
    workstationDeviceId: 'tab-a',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
    activatedAt: `${date}T07:58:00.000Z`,
  });

  const exit = service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s7-exit',
      nonce: 'n7b',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_EXIT',
      eventOccurredAt: `${date}T15:50:00.000Z`,
      coordinates: OUTSIDE_FAR,
      accuracyMeters: 15,
    },
    { serverNowIso: `${date}T15:50:02.000Z` },
  );
  assert.equal(exit.dailyRecord.classification, 'INCOMPLETE_WORKSTATION_CLOSURE');
  assert.equal(exit.dailyRecord.workstationClosedAt, undefined); // MUST NEVER fabricate a sign-out timestamp
  assert.equal(exit.exceptionCreated?.code, 'INCOMPLETE_WORKSTATION_CLOSURE');
});

test('Scenario 8: Early departure after workstation closure prior to scheduled closing without exeat classifies EARLY_DEPARTURE', () => {
  const { service, teacherA } = buildTestHarness();
  const date = '2026-10-19';
  service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s8-entry',
      nonce: 'n8a',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T07:50:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 10,
    },
    { serverNowIso: `${date}T07:50:01.000Z` },
  );
  const act = service.activateWorkstationSession(teacherA, {
    teacherId: 'teacher-a',
    workstationDeviceId: 'tab-a',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
    activatedAt: `${date}T07:55:00.000Z`,
  });
  service.closeWorkstationSession(teacherA, { sessionId: act.session!.sessionId, closedAt: `${date}T14:00:00.000Z` });
  const exit = service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s8-exit',
      nonce: 'n8b',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_EXIT',
      eventOccurredAt: `${date}T14:05:00.000Z`,
      coordinates: OUTSIDE_FAR,
      accuracyMeters: 12,
    },
    { serverNowIso: `${date}T14:05:01.000Z` },
  );
  assert.equal(exit.dailyRecord.classification, 'EARLY_DEPARTURE');
});

test('Scenario 9: Approved Exeat reconciles GEO_EXIT as AUTHORISED_OFF_SITE without terminating workstation and completes on timely GEO_REENTRY', () => {
  const { service, admin, teacherA } = buildTestHarness();
  const date = '2026-10-20';
  service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s9-entry',
      nonce: 'n9a',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T07:52:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 10,
    },
    { serverNowIso: `${date}T07:52:01.000Z` },
  );
  const act = service.activateWorkstationSession(teacherA, {
    teacherId: 'teacher-a',
    workstationDeviceId: 'tab-a',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
    activatedAt: `${date}T07:55:00.000Z`,
  });

  const exeat = service.requestExeat(teacherA, {
    teacherId: 'teacher-a',
    destination: 'Ministry of Education',
    reason: 'Official exam paper collection',
    requestedDepartureAt: `${date}T11:00:00.000Z`,
    expectedReturnAt: `${date}T13:00:00.000Z`,
  });
  service.decideExeat(admin, { exeatId: exeat.exeatId, action: 'approve', note: 'Approved' });

  const exit = service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s9-exit',
      nonce: 'n9b',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_EXIT',
      eventOccurredAt: `${date}T11:05:00.000Z`,
      coordinates: OUTSIDE_FAR,
      accuracyMeters: 12,
    },
    { serverNowIso: `${date}T11:05:01.000Z` },
  );
  assert.equal(exit.dailyRecord.classification, 'AUTHORISED_OFF_SITE');
  // Exeat must NOT terminate workstation session
  const sessions = service.listWorkstationSessions(admin, 'teacher-a');
  assert.equal(sessions.find((s) => s.sessionId === act.session!.sessionId)?.status, 'active');

  const reentry = service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s9-reentry',
      nonce: 'n9c',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_REENTRY',
      eventOccurredAt: `${date}T12:55:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 12,
    },
    { serverNowIso: `${date}T12:55:02.000Z` },
  );
  assert.equal(reentry.dailyRecord.classification, 'ON_TIME');
  assert.equal(service.listExeats(admin, { teacherId: 'teacher-a' })[0].status, 'completed');
});

test('Scenario 10: Late return from approved Exeat flags LATE_EXEAT_RETURN exception', () => {
  const { service, admin, teacherA } = buildTestHarness();
  const date = '2026-10-21';
  service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s10-entry',
      nonce: 'n10a',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T07:50:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 10,
    },
    { serverNowIso: `${date}T07:50:01.000Z` },
  );
  const exeat = service.requestExeat(teacherA, {
    teacherId: 'teacher-a',
    destination: 'Hospital Clinic',
    reason: 'Follow-up consultation',
    requestedDepartureAt: `${date}T10:00:00.000Z`,
    expectedReturnAt: `${date}T11:30:00.000Z`,
  });
  service.decideExeat(admin, { exeatId: exeat.exeatId, action: 'approve', note: 'Approved' });
  service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s10-exit',
      nonce: 'n10b',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_EXIT',
      eventOccurredAt: `${date}T10:02:00.000Z`,
      coordinates: OUTSIDE_FAR,
      accuracyMeters: 12,
    },
    { serverNowIso: `${date}T10:02:01.000Z` },
  );
  const ret = service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s10-reentry',
      nonce: 'n10c',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_REENTRY',
      eventOccurredAt: `${date}T12:15:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 12,
    },
    { serverNowIso: `${date}T12:15:01.000Z` },
  );
  assert.equal(ret.exceptionCreated?.code, 'LATE_EXEAT_RETURN');
  assert.equal(service.listExeats(admin, { teacherId: 'teacher-a' })[0].lateReturnMinutes, 45);
});

test('Scenario 11: Unauthorised mid-day departure flags UNAUTHORISED_DEPARTURE WITHOUT auto-terminating active workstation session', () => {
  const { service, admin, teacherA } = buildTestHarness();
  const date = '2026-10-22';
  service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s11-entry',
      nonce: 'n11a',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T07:50:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 10,
    },
    { serverNowIso: `${date}T07:50:01.000Z` },
  );
  const act = service.activateWorkstationSession(teacherA, {
    teacherId: 'teacher-a',
    workstationDeviceId: 'tab-a',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
    activatedAt: `${date}T07:55:00.000Z`,
  });

  const exit = service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s11-exit',
      nonce: 'n11b',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_EXIT',
      eventOccurredAt: `${date}T11:30:00.000Z`,
      coordinates: OUTSIDE_FAR,
      accuracyMeters: 15,
    },
    { serverNowIso: `${date}T11:30:01.000Z` },
  );
  assert.equal(exit.dailyRecord.classification, 'UNAUTHORISED_DEPARTURE');
  assert.equal(exit.exceptionCreated?.code, 'UNAUTHORISED_DEPARTURE');
  // Active workstation session MUST NOT be automatically terminated!
  const session = service.listWorkstationSessions(admin, 'teacher-a').find((s) => s.sessionId === act.session!.sessionId);
  assert.equal(session?.status, 'active');
  // Discrepancy signal logged for admin review
  assert.ok(service.listFraudSignals(admin).some((s) => s.category === 'WORKSTATION_ACTIVE_WHILE_PHONE_OUTSIDE'));
});

test('Scenario 12: Confirmed workstation geofence breach locks session and blocks reactivation until admin review restores access', () => {
  const { service, admin, teacherA } = buildTestHarness();
  const date = '2026-10-23';
  const act = service.activateWorkstationSession(teacherA, {
    teacherId: 'teacher-a',
    workstationDeviceId: 'tab-a',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
    activatedAt: `${date}T08:00:00.000Z`,
  });
  const sid = act.session!.sessionId;

  // First outside reading (threshold = 2) -> does not prematurely lock
  const check1 = service.reportWorkstationPerimeterCheck(teacherA, {
    sessionId: sid,
    coordinates: OUTSIDE_FAR,
    accuracyMeters: 12,
    checkedAt: `${date}T10:00:00.000Z`,
  });
  assert.equal(check1.breachTriggered, false);

  // Second consecutive confirmed outside reading -> triggers WORKSTATION_GEOFENCE_BREACH & locks
  const check2 = service.reportWorkstationPerimeterCheck(teacherA, {
    sessionId: sid,
    coordinates: OUTSIDE_FAR,
    accuracyMeters: 12,
    checkedAt: `${date}T10:01:00.000Z`,
  });
  assert.equal(check2.breachTriggered, true);
  assert.equal(check2.session.status, 'locked_geofence_breach');
  assert.equal(check2.exceptionCreated?.code, 'WORKSTATION_GEOFENCE_BREACH');

  // Teacher cannot restart workstation until admin restores
  assert.throws(
    () =>
      service.activateWorkstationSession(teacherA, {
        teacherId: 'teacher-a',
        workstationDeviceId: 'tab-a',
        coordinates: INSIDE_MAIN,
        accuracyMeters: 10,
        activatedAt: `${date}T10:30:00.000Z`,
      }),
    /locked due to a geofence breach/,
  );

  // Admin restores after review
  const restored = service.restoreLockedWorkstationSession(admin, {
    sessionId: sid,
    restorationNote: 'Tablet returned to ICT lab and verified by Principal.',
  });
  assert.equal(restored.restoredBy, 'admin-alpha');

  // Now teacher can start a new on-campus workstation session
  const reactivated = service.activateWorkstationSession(teacherA, {
    teacherId: 'teacher-a',
    workstationDeviceId: 'tab-a',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
    activatedAt: `${date}T11:00:00.000Z`,
  });
  assert.equal(reactivated.session?.status, 'active');
});

test('Scenario 13: Single inaccurate GPS reading (> accuracy cap) NEVER falsely triggers workstation breach or departure', () => {
  const { service, teacherA } = buildTestHarness();
  const date = '2026-10-24';
  const act = service.activateWorkstationSession(teacherA, {
    teacherId: 'teacher-a',
    workstationDeviceId: 'tab-a',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
    activatedAt: `${date}T08:00:00.000Z`,
  });

  const noisyWorkstationCheck = service.reportWorkstationPerimeterCheck(teacherA, {
    sessionId: act.session!.sessionId,
    coordinates: OUTSIDE_FAR,
    accuracyMeters: 180, // exceeds 50m threshold
    checkedAt: `${date}T09:15:00.000Z`,
    confirmedBreach: true,
  });
  assert.equal(noisyWorkstationCheck.uncertainIgnored, true);
  assert.equal(noisyWorkstationCheck.breachTriggered, false);
  assert.equal(noisyWorkstationCheck.session.status, 'active');

  const noisyExit = service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s13-noisy-exit',
      nonce: 'n13',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_EXIT',
      eventOccurredAt: `${date}T09:20:00.000Z`,
      coordinates: OUTSIDE_FAR,
      accuracyMeters: 210,
    },
    { serverNowIso: `${date}T09:20:02.000Z` },
  );
  assert.notEqual(noisyExit.dailyRecord.classification, 'UNAUTHORISED_DEPARTURE');
  assert.equal(noisyExit.exceptionCreated, undefined);
});

test('Scenario 14: Boundary uncertainty buffer prevents false outside classification near school fence', () => {
  const { service, teacherA } = buildTestHarness();
  const date = '2026-10-25';
  const res = service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s14-edge',
      nonce: 'n14',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T07:50:00.000Z`,
      coordinates: NEAR_EDGE_BUFFER,
      accuracyMeters: 15,
    },
    { serverNowIso: `${date}T07:50:01.000Z` },
  );
  assert.equal(res.event.geofenceEvaluation.outcome, 'inside_uncertainty_buffer');
  assert.equal(res.dailyRecord.verificationState, 'GEOLOCATION_ARRIVED');
});

test('Scenario 15: Multi-campus irregular polygon geofences independently verify Campus B (Annex)', () => {
  const { service, teacherB } = buildTestHarness();
  const date = '2026-10-26';
  const entry = service.ingestPhoneLocationEvent(
    teacherB,
    {
      eventId: 'ev-s15-annex',
      nonce: 'n15',
      deviceId: 'mob-b',
      teacherId: 'teacher-b',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T07:55:00.000Z`,
      coordinates: INSIDE_ANNEX,
      accuracyMeters: 12,
    },
    { serverNowIso: `${date}T07:55:02.000Z` },
  );
  assert.equal(entry.event.geofenceEvaluation.matchedCampusId, 'cmp-annex');
  assert.equal(entry.dailyRecord.campusId, 'cmp-annex');
});

test('Scenario 16: Location permission revoked / unavailable classifies LOCATION_UNAVAILABLE and NEVER infers ABSENT', () => {
  const { service, admin, teacherA } = buildTestHarness();
  const date = '2026-10-27';
  const res = service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s16-perm',
      nonce: 'n16',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'LOCATION_PERMISSION_REVOKED',
      eventOccurredAt: `${date}T08:05:00.000Z`,
      reasonDetail: 'User revoked background location permission in OS settings',
    },
    { serverNowIso: `${date}T08:05:01.000Z` },
  );
  assert.equal(res.dailyRecord.classification, 'LOCATION_UNAVAILABLE');

  const reconciled = service.reconcileAttendanceDay(admin, date, { serverNowIso: `${date}T17:00:00.000Z` });
  const recA = reconciled.find((r) => r.teacherId === 'teacher-a')!;
  assert.equal(recA.classification, 'LOCATION_UNAVAILABLE'); // Must NOT become ABSENT!
  // Teacher B with genuinely no events or leave IS reconciled as ABSENT
  const recB = reconciled.find((r) => r.teacherId === 'teacher-b')!;
  assert.equal(recB.classification, 'ABSENT');
});

test('Scenario 17: Approved leave classifies APPROVED_LEAVE during day reconciliation', () => {
  const { service, admin } = buildTestHarness();
  const date = '2026-10-28';
  service.recordApprovedLeave(admin, {
    teacherId: 'teacher-a',
    startDate: '2026-10-28',
    endDate: '2026-10-29',
    leaveType: 'medical',
    reason: 'Approved medical leave',
  });
  const reconciled = service.reconcileAttendanceDay(admin, date);
  assert.equal(reconciled.find((r) => r.teacherId === 'teacher-a')?.classification, 'APPROVED_LEAVE');
});

test('Scenario 18: Offline queued events separate eventOccurredAt vs serverReceivedAt and enter reconciliation instead of blind auto-verification', () => {
  const { service, teacherA } = buildTestHarness();
  const date = '2026-10-29';
  const batch = service.syncOfflineEventBatch(
    teacherA,
    [
      {
        eventId: 'ev-s18-offline',
        nonce: 'n18',
        deviceId: 'mob-a',
        teacherId: 'teacher-a',
        eventType: 'GEO_ENTRY',
        eventOccurredAt: `${date}T07:50:00.000Z`,
        coordinates: INSIDE_MAIN,
        accuracyMeters: 14,
        isOfflineQueued: true,
      },
    ],
    { serverNowIso: `${date}T09:15:00.000Z` },
  );
  assert.equal(batch[0].status, 'pending_reconciliation');
  const profile = service.getTeacherAttendanceProfile(teacherA, 'teacher-a', date);
  assert.equal(profile.todayRecord?.verificationState, 'PENDING_RECONCILIATION');
  assert.equal(profile.todayRecord?.classification, 'PENDING_VERIFICATION');
  assert.ok(profile.exceptions.some((e) => e.code === 'OFFLINE_SYNC_RECONCILIATION_REQUIRED'));
});

test('Scenario 19: Cryptographic HMAC event signing & duplicate event replay idempotency', () => {
  const { service, admin, teacherA, mobA } = buildTestHarness();
  service.configurePolicy(admin, { requireSignedDeviceEvents: true });
  const date = '2026-10-30';

  const unsignedPayload = {
    eventId: 'ev-s19-signed',
    nonce: 'nonce-orig',
    deviceId: 'mob-a',
    teacherId: 'teacher-a',
    eventType: 'GEO_ENTRY' as const,
    eventOccurredAt: `${date}T07:55:00.000Z`,
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
  };

  // Unsigned payload rejected when requireSignedDeviceEvents=true
  assert.throws(
    () => service.ingestPhoneLocationEvent(teacherA, unsignedPayload, { serverNowIso: `${date}T07:55:01.000Z` }),
    /signature verification failed/,
  );

  const signature = signDeviceEventPayload(unsignedPayload, mobA.signingSecretOnce);
  const first = service.ingestPhoneLocationEvent(
    teacherA,
    { ...unsignedPayload, signature },
    { serverNowIso: `${date}T07:55:01.000Z` },
  );
  assert.equal(first.duplicate, false);
  assert.equal(first.event.signatureVerified, true);

  // Replay with altered nonce -> idempotent duplicate + DUPLICATE_OR_REPLAYED_EVENT signal
  const alteredReplayPayload = { ...unsignedPayload, nonce: 'nonce-replayed' };
  const replaySig = signDeviceEventPayload(alteredReplayPayload, mobA.signingSecretOnce);
  const replay = service.ingestPhoneLocationEvent(
    teacherA,
    { ...alteredReplayPayload, signature: replaySig },
    { serverNowIso: `${date}T07:55:05.000Z` },
  );
  assert.equal(replay.duplicate, true);
  assert.ok(service.listFraudSignals(admin).some((s) => s.category === 'DUPLICATE_OR_REPLAYED_EVENT'));
});

test('Scenario 20: Controlled device replacement deactivates old device and immediate revocation blocks stolen/lost device', () => {
  const { service, admin, teacherA, pairingA } = buildTestHarness();
  const date = '2026-11-01';

  const rep = service.replaceDevice(admin, {
    pairingId: pairingA.pairingId,
    deviceType: 'personal_mobile_phone',
    reason: 'Phone upgraded by teacher',
    newDevice: {
      deviceId: 'mob-a-v2',
      platform: 'android',
      displayName: 'Phone A v2',
      hardwareIdentifier: 'HW-MOB-A-V2',
    },
  });
  assert.equal(rep.previousDeviceId, 'mob-a');
  assert.equal(rep.pairing.personalMobileDeviceId, 'mob-a-v2');
  assert.equal(rep.pairing.replacementHistory.length, 1);

  // Old replaced phone is strictly rejected
  assert.throws(
    () =>
      service.ingestPhoneLocationEvent(
        teacherA,
        {
          eventId: 'ev-s20-old',
          nonce: 'n20a',
          deviceId: 'mob-a',
          teacherId: 'teacher-a',
          eventType: 'GEO_ENTRY',
          eventOccurredAt: `${date}T07:55:00.000Z`,
          coordinates: INSIDE_MAIN,
          accuracyMeters: 10,
        },
        { serverNowIso: `${date}T07:55:01.000Z` },
      ),
    /replaced and cannot submit/,
  );

  // Immediate revocation of new phone blocks subsequent events
  service.revokeDevice(admin, { deviceId: 'mob-a-v2', reason: 'Reported lost', markLostOrStolen: true });
  assert.throws(
    () =>
      service.ingestPhoneLocationEvent(
        teacherA,
        {
          eventId: 'ev-s20-revoked',
          nonce: 'n20b',
          deviceId: 'mob-a-v2',
          teacherId: 'teacher-a',
          eventType: 'GEO_ENTRY',
          eventOccurredAt: `${date}T08:00:00.000Z`,
          coordinates: INSIDE_MAIN,
          accuracyMeters: 10,
        },
        { serverNowIso: `${date}T08:00:01.000Z` },
      ),
    /lost_or_stolen and cannot submit/,
  );
});

test('Scenario 21: Attempt by Teacher B to activate Teacher A’s workstation tablet is blocked and logged', () => {
  const { service, admin, teacherB } = buildTestHarness();
  assert.throws(
    () =>
      service.activateWorkstationSession(teacherB, {
        teacherId: 'teacher-b',
        workstationDeviceId: 'tab-a',
        coordinates: INSIDE_MAIN,
        accuracyMeters: 10,
        activatedAt: '2026-11-02T08:00:00.000Z',
      }),
    /assigned to a different teacher/,
  );
  assert.ok(service.listFraudSignals(admin).some((s) => s.category === 'OTHER_TEACHER_WORKSTATION_ATTEMPT'));
});

test('Scenario 22: Optional biometric modes (Enhanced requires terminal digest; rejects raw images; Conditional targets configured categories)', () => {
  const { service, admin, teacherA, teacherB } = buildTestHarness();
  const date = '2026-11-03';

  // Switch to ENHANCED mode
  service.configurePolicy(admin, { verificationMode: 'enhanced' });
  service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s22-entry',
      nonce: 'n22a',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T07:54:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 10,
    },
    { serverNowIso: `${date}T07:54:01.000Z` },
  );
  const actBeforeBio = service.activateWorkstationSession(teacherA, {
    teacherId: 'teacher-a',
    workstationDeviceId: 'tab-a',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
    activatedAt: `${date}T07:56:00.000Z`,
  });
  // Missing biometric MUST NOT silently become ATTENDANCE_VERIFIED!
  assert.equal(actBeforeBio.dailyRecord.verificationState, 'PENDING_RECONCILIATION');
  assert.equal(actBeforeBio.dailyRecord.classification, 'PENDING_VERIFICATION');

  // Raw fingerprint image MUST be rejected!
  assert.throws(
    () =>
      service.recordBiometricCorroboration(admin, {
        teacherId: 'teacher-a',
        biometricDeviceId: 'bio-term-01',
        templateDigestHash: 'a'.repeat(64),
        rawImageBase64: 'data:image/png;base64,RAWFINGERPRINT',
      }),
    /Raw fingerprint images are strictly prohibited/,
  );

  // Protected template digest corroborates and upgrades state to BIOMETRICALLY_CORROBORATED + ON_TIME
  const bio = service.recordBiometricCorroboration(admin, {
    teacherId: 'teacher-a',
    biometricDeviceId: 'bio-term-01',
    templateDigestHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    verifiedAt: `${date}T07:57:00.000Z`,
  });
  assert.equal(bio.dailyRecord.verificationState, 'BIOMETRICALLY_CORROBORATED');
  assert.equal(bio.dailyRecord.classification, 'ON_TIME');

  // Conditional mode: lab_instructor (teacher-b) requires biometric, teaching_staff (teacher-a) does not
  service.configurePolicy(admin, {
    verificationMode: 'conditional',
    conditionalBiometricCategories: ['lab_instructor'],
    conditionalBiometricOnRiskFlag: false,
  });
  const date2 = '2026-11-04';
  service.ingestPhoneLocationEvent(
    teacherB,
    {
      eventId: 'ev-s22-b-entry',
      nonce: 'n22b',
      deviceId: 'mob-b',
      teacherId: 'teacher-b',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date2}T07:50:00.000Z`,
      coordinates: INSIDE_ANNEX,
      accuracyMeters: 10,
    },
    { serverNowIso: `${date2}T07:50:01.000Z` },
  );
  const actB = service.activateWorkstationSession(teacherB, {
    teacherId: 'teacher-b',
    workstationDeviceId: 'tab-b',
    coordinates: INSIDE_ANNEX,
    accuracyMeters: 10,
    activatedAt: `${date2}T07:52:00.000Z`,
  });
  assert.equal(actB.dailyRecord.biometricRequiredForRecord, true);
  assert.equal(actB.dailyRecord.verificationState, 'PENDING_RECONCILIATION');
});

test('Scenario 23: Location spoofing / impossible velocity & physical-presence discrepancy route to neutral Administrative Review', () => {
  const { service, admin, teacherA } = buildTestHarness();
  const date = '2026-11-05';

  // Spoofing via mock location flag
  const spoof = service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s23-spoof',
      nonce: 'n23a',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${date}T07:50:00.000Z`,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 8,
      isMockLocationFlagged: true,
    },
    { serverNowIso: `${date}T07:50:01.000Z` },
  );
  assert.equal(spoof.dailyRecord.classification, 'ADMINISTRATIVE_REVIEW');
  assert.equal(spoof.exceptionCreated?.code, 'LOCATION_INTEGRITY_WARNING');
  assert.ok(service.listFraudSignals(admin).some((s) => s.category === 'SUSPECTED_LOCATION_SPOOFING'));

  // Device left on campus without teacher physically present
  const disc = service.reportPhysicalPresenceDiscrepancy(admin, {
    teacherId: 'teacher-a',
    attendanceDate: '2026-11-06',
    observationNote: 'Supervisor confirmed teacher was absent from homeroom while mobile remained in staff room.',
  });
  assert.equal(disc.dailyRecord.classification, 'ADMINISTRATIVE_REVIEW');
  assert.equal(disc.signal.category, 'PHONE_PRESENT_WITHOUT_PHYSICAL_CORROBORATION');
  // Confirm policy prohibits automatic salary deduction
  assert.equal(service.getPolicy(admin).allowAutomaticDisciplinaryDeduction, false);
});

test('Scenario 24: Teacher dispute, immutable administrative correction, cross-school isolation, Teacher’s Suite boundary, commissioning gate & HTTP API', async () => {
  const { service, admin, teacherA } = buildTestHarness();
  const date = '2026-11-07';

  // Create an exception for teacher-a and submit teacher dispute
  const perm = service.ingestPhoneLocationEvent(
    teacherA,
    {
      eventId: 'ev-s24-unavail',
      nonce: 'n24a',
      deviceId: 'mob-a',
      teacherId: 'teacher-a',
      eventType: 'LOCATION_UNAVAILABLE',
      eventOccurredAt: `${date}T08:05:00.000Z`,
    },
    { serverNowIso: `${date}T08:05:01.000Z` },
  );
  const disputed = service.disputeException(teacherA, {
    exceptionId: perm.exceptionCreated!.exceptionId,
    reason: 'Phone battery died at school gate; signed into ICT lab manually with HOD.',
  });
  assert.equal(disputed.status, 'disputed_by_teacher');

  // Admin applies immutable correction preserving original evidence
  const corr = service.correctAttendanceRecord(admin, {
    teacherId: 'teacher-a',
    attendanceDate: date,
    correctedClassification: 'ON_TIME',
    reason: 'Verified physical arrival with Head of Mathematics department.',
  });
  assert.equal(corr.correction.originalClassification, 'LOCATION_UNAVAILABLE');
  assert.equal(corr.correction.correctedClassification, 'ON_TIME');
  assert.equal(corr.dailyRecord.classification, 'ON_TIME');
  assert.equal(service.listCorrections(admin, 'teacher-a').length, 1);

  // Strict cross-school tenant isolation: School Beta admin cannot see School Alpha records
  const betaAdmin: AsamActorContext = {
    tenantId: 'tenant-beta',
    schoolInstanceId: 'school-beta',
    actorId: 'admin-beta',
    actorName: 'Principal Beta',
    actorRole: 'principal',
    productOrigin: 'school_admin_suite',
  };
  assert.equal(service.listStaffProfiles(betaAdmin).length, 0);
  assert.equal(service.listDevices(betaAdmin).length, 0);

  // Strict Product Boundary: Standalone Teacher's Suite MUST be rejected (403)
  const standaloneTeacher: AsamActorContext = {
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    actorId: 'teacher-a',
    actorName: 'Teacher A',
    actorRole: 'teacher',
    productOrigin: 'teachers_suite_standalone',
  };
  assert.throws(() => service.getPolicy(standaloneTeacher), /standalone Teacher’s Suite/);

  // Commissioning production activation gate blocks premature approval until all prerequisites complete
  assert.throws(
    () =>
      service.updateCommissioningStep(admin, {
        stepKey: 'human_production_activation_approved',
        completed: true,
      }),
    /prerequisite steps are completed/,
  );

  // Verify Migration 102 + rollback SQL files exist and enforce RLS + immutability
  const migSql = fs.readFileSync(path.join(process.cwd(), 'src/db/migrations/102_asam_tdaa_staff_attendance.sql'), 'utf8');
  const downSql = fs.readFileSync(path.join(process.cwd(), 'src/db/migrations/rollback/102_asam_tdaa_staff_attendance.down.sql'), 'utf8');
  assert.match(migSql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(migSql, /FORCE ROW LEVEL SECURITY/);
  assert.match(migSql, /asam_reject_immutable_mutation/);
  assert.match(downSql, /DROP TABLE IF EXISTS attendance\.asam_daily_records/);

  // Live Express HTTP router verification
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createAsamRouter(createAsamRuntime({ seedDemoSchool: true })));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    // 1. Unauthenticated request fails closed (401)
    const unauthRes = await fetch(`http://127.0.0.1:${port}/api/v1/asam/overview`);
    assert.equal(unauthRes.status, 401);

    // 2. Standalone Teacher's Suite origin blocked (403)
    const suiteRes = await fetch(`http://127.0.0.1:${port}/api/v1/asam/policy`, {
      headers: {
        'x-tenant-id': 'tenant-greenfield',
        'x-school-instance-id': 'school-greenfield',
        'x-actor-id': 'teacher-daniel-adeyemi',
        'x-actor-role': 'teacher',
        'x-product-origin': 'teachers_suite_standalone',
      },
    });
    assert.equal(suiteRes.status, 403);

    // 3. Seeded Greenfield Principal overview returns verified staff & analytics
    const okRes = await fetch(`http://127.0.0.1:${port}/api/v1/asam/overview`, {
      headers: {
        'x-tenant-id': 'tenant-greenfield',
        'x-school-instance-id': 'school-greenfield',
        'x-actor-id': 'admin-greenfield-principal',
        'x-actor-role': 'principal',
        'x-product-origin': 'school_admin_suite',
      },
    });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as { metrics: { totalActiveStaff: number; verifiedPresentCount: number } };
    assert.equal(body.metrics.totalActiveStaff, 4);
    assert.ok(body.metrics.verifiedPresentCount >= 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
