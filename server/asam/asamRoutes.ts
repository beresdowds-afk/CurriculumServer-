import express, { type Request, type Response, type Router } from 'express';
import type { AsamActorContext } from '../../packages/shared-types/src/asamAttendance';
import { AsamAttendanceService, AsamDomainError } from './asamAttendanceService';

export interface AsamRuntime {
  service: AsamAttendanceService;
}

const DEFAULT_TENANT_ID = 'tenant-greenfield';
const DEFAULT_SCHOOL_INSTANCE_ID = 'school-greenfield';

function parseActor(req: Request): AsamActorContext {
  const tenantId = String(req.header('x-tenant-id') || '').trim();
  const schoolInstanceId = String(req.header('x-school-instance-id') || '').trim();
  const actorId = String(req.header('x-actor-id') || '').trim();
  const actorName = String(req.header('x-actor-name') || actorId || 'Authenticated User').trim();
  const rawRole = String(req.header('x-actor-role') || '').trim();
  const rawOrigin = String(req.header('x-product-origin') || 'school_admin_suite').trim();

  if (!tenantId || !schoolInstanceId || !actorId || !rawRole) {
    throw new AsamDomainError(
      'Authenticated tenant, school instance, actor identity, and role headers are required.',
      401,
      'UNAUTHENTICATED_ASAM_REQUEST',
    );
  }

  const allowedRoles: AsamActorContext['actorRole'][] = [
    'school_admin',
    'principal',
    'hr_officer',
    'teacher',
    'device_gateway',
  ];
  if (!allowedRoles.includes(rawRole as AsamActorContext['actorRole'])) {
    throw new AsamDomainError(`Unsupported ASAM actor role: ${rawRole}`, 403, 'INVALID_ACTOR_ROLE');
  }

  const allowedOrigins: NonNullable<AsamActorContext['productOrigin']>[] = [
    'curriculum_flow_school_instance',
    'school_admin_suite',
    'teachers_suite_standalone',
  ];
  const productOrigin = allowedOrigins.includes(rawOrigin as NonNullable<AsamActorContext['productOrigin']>)
    ? (rawOrigin as NonNullable<AsamActorContext['productOrigin']>)
    : 'school_admin_suite';

  return {
    tenantId,
    schoolInstanceId,
    actorId,
    actorName,
    actorRole: rawRole as AsamActorContext['actorRole'],
    productOrigin,
  };
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof AsamDomainError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code });
    return;
  }
  const message = err instanceof Error ? err.message : 'Unexpected ASAM server error';
  res.status(500).json({ error: message, code: 'ASAM_INTERNAL_ERROR' });
}

export function seedDemoAsamSchool(service: AsamAttendanceService): void {
  const today = new Date().toISOString().slice(0, 10);
  const admin: AsamActorContext = {
    tenantId: DEFAULT_TENANT_ID,
    schoolInstanceId: DEFAULT_SCHOOL_INSTANCE_ID,
    actorId: 'admin-greenfield-principal',
    actorName: 'Dr. Folake Adeyinka',
    actorRole: 'principal',
    productOrigin: 'school_admin_suite',
  };

  // Multi-campus irregular polygons (Lagos — Lekki Main Campus + Victoria Island Annex)
  service.registerCampusGeofence(admin, {
    campusId: 'campus-lekki-main',
    name: 'Greenfield Main Campus (Lekki Phase 1)',
    code: 'GFA-MAIN',
    address: '14 Admiralty Way, Lekki Phase 1, Lagos',
    timezone: 'Africa/Lagos',
    polygon: [
      { lat: 6.4470, lng: 3.4710 },
      { lat: 6.4470, lng: 3.4750 },
      { lat: 6.4495, lng: 3.4755 },
      { lat: 6.4505, lng: 3.4725 },
      { lat: 6.4492, lng: 3.4705 },
    ],
    entrances: [
      { entranceId: 'ent-main-gate', label: 'Staff Main Gate', location: { lat: 6.4471, lng: 3.4728 }, biometricTerminalRequired: false },
      { entranceId: 'ent-science-wing', label: 'Science Block Terminal', location: { lat: 6.4494, lng: 3.4732 }, biometricTerminalRequired: true, linkedBiometricDeviceId: 'bio-term-sci-01' },
    ],
  });

  service.registerCampusGeofence(admin, {
    campusId: 'campus-vi-annex',
    name: 'Greenfield Senior Annex (Victoria Island)',
    code: 'GFA-ANNEX',
    address: '28 Adeola Odeku Street, Victoria Island, Lagos',
    timezone: 'Africa/Lagos',
    polygon: [
      { lat: 6.4280, lng: 3.4190 },
      { lat: 6.4280, lng: 3.4225 },
      { lat: 6.4305, lng: 3.4225 },
      { lat: 6.4305, lng: 3.4190 },
    ],
    entrances: [
      { entranceId: 'ent-annex-gate', label: 'Annex Staff Reception', location: { lat: 6.4282, lng: 3.4205 }, biometricTerminalRequired: false },
    ],
  });

  service.configurePolicy(admin, {
    verificationMode: 'standard',
    conditionalBiometricCategories: ['lab_instructor'],
    conditionalBiometricEntranceIds: ['ent-science-wing'],
    requireSignedDeviceEvents: false,
    maxAllowedGpsAccuracyMeters: 50,
    boundaryUncertaintyToleranceMeters: 25,
    workstationBreachConfirmationReadings: 2,
  });

  // Register 4 staff profiles
  const staffList = [
    {
      teacherId: 'teacher-daniel-adeyemi',
      staffCode: 'GFA-TCH-014',
      fullName: 'Mr. Daniel Adeyemi',
      email: 'd.adeyemi@greenfield.edu.ng',
      department: 'Mathematics',
      staffCategory: 'teaching_staff' as const,
      assignedCampusId: 'campus-lekki-main',
      timetableFirstPeriodTime: '08:20',
    },
    {
      teacherId: 'teacher-amina-yusuf',
      staffCode: 'GFA-TCH-019',
      fullName: 'Mrs. Amina Yusuf',
      email: 'a.yusuf@greenfield.edu.ng',
      department: 'Biology & Sciences',
      staffCategory: 'lab_instructor' as const,
      assignedCampusId: 'campus-lekki-main',
      timetableFirstPeriodTime: '08:00',
    },
    {
      teacherId: 'teacher-chidi-okafor',
      staffCode: 'GFA-TCH-023',
      fullName: 'Mr. Chidi Okafor',
      email: 'c.okafor@greenfield.edu.ng',
      department: 'Physics',
      staffCategory: 'teaching_staff' as const,
      assignedCampusId: 'campus-vi-annex',
      timetableFirstPeriodTime: '08:40',
    },
    {
      teacherId: 'teacher-grace-balogun',
      staffCode: 'GFA-TCH-008',
      fullName: 'Ms. Grace Balogun',
      email: 'g.balogun@greenfield.edu.ng',
      department: 'English Language',
      staffCategory: 'senior_leadership' as const,
      assignedCampusId: 'campus-lekki-main',
    },
  ];

  for (const s of staffList) {
    service.registerStaffProfile(admin, s);
  }

  // Register & pair devices for first 3 active teachers
  const danTab = service.registerDevice(admin, {
    deviceId: 'tab-dan-01',
    teacherId: 'teacher-daniel-adeyemi',
    deviceType: 'school_workstation_tablet',
    platform: 'managed_tablet_android',
    displayName: 'Galaxy Tab S9 FE (Math Lab #04)',
    hardwareIdentifier: 'MDM-GFA-TAB-004',
    mdmManaged: true,
    attestationLevel: 'hardware_backed',
  });
  const danMob = service.registerDevice(admin, {
    deviceId: 'mob-dan-01',
    teacherId: 'teacher-daniel-adeyemi',
    deviceType: 'personal_mobile_phone',
    platform: 'android',
    displayName: 'Samsung Galaxy A55 (Personal)',
    hardwareIdentifier: 'MOB-GFA-DAN-881',
  });
  service.pairTeacherDevices(admin, {
    teacherId: 'teacher-daniel-adeyemi',
    schoolWorkstationDeviceId: danTab.device.deviceId,
    personalMobileDeviceId: danMob.device.deviceId,
  });

  const amiTab = service.registerDevice(admin, {
    deviceId: 'tab-ami-01',
    teacherId: 'teacher-amina-yusuf',
    deviceType: 'school_workstation_tablet',
    platform: 'managed_tablet_ipados',
    displayName: 'iPad Air 11" (Biology Lab #02)',
    hardwareIdentifier: 'MDM-GFA-TAB-009',
    mdmManaged: true,
    attestationLevel: 'hardware_backed',
  });
  const amiMob = service.registerDevice(admin, {
    deviceId: 'mob-ami-01',
    teacherId: 'teacher-amina-yusuf',
    deviceType: 'personal_mobile_phone',
    platform: 'ios',
    displayName: 'iPhone 15 (Personal)',
    hardwareIdentifier: 'MOB-GFA-AMI-442',
  });
  service.pairTeacherDevices(admin, {
    teacherId: 'teacher-amina-yusuf',
    schoolWorkstationDeviceId: amiTab.device.deviceId,
    personalMobileDeviceId: amiMob.device.deviceId,
  });

  const chiTab = service.registerDevice(admin, {
    deviceId: 'tab-chi-01',
    teacherId: 'teacher-chidi-okafor',
    deviceType: 'school_workstation_tablet',
    platform: 'managed_tablet_android',
    displayName: 'Lenovo Tab P12 (Annex Physics #01)',
    hardwareIdentifier: 'MDM-GFA-TAB-015',
    mdmManaged: true,
    attestationLevel: 'os_managed',
  });
  const chiMob = service.registerDevice(admin, {
    deviceId: 'mob-chi-01',
    teacherId: 'teacher-chidi-okafor',
    deviceType: 'personal_mobile_phone',
    platform: 'android',
    displayName: 'Pixel 8a (Personal)',
    hardwareIdentifier: 'MOB-GFA-CHI-993',
  });
  service.pairTeacherDevices(admin, {
    teacherId: 'teacher-chidi-okafor',
    schoolWorkstationDeviceId: chiTab.device.deviceId,
    personalMobileDeviceId: chiMob.device.deviceId,
  });

  // Approved leave for Ms. Grace Balogun
  service.recordApprovedLeave(admin, {
    teacherId: 'teacher-grace-balogun',
    startDate: today,
    endDate: today,
    leaveType: 'official_training',
    reason: 'NERDC National Curriculum Moderation Workshop (Abuja)',
  });

  const danActor: AsamActorContext = {
    tenantId: DEFAULT_TENANT_ID,
    schoolInstanceId: DEFAULT_SCHOOL_INSTANCE_ID,
    actorId: 'teacher-daniel-adeyemi',
    actorName: 'Mr. Daniel Adeyemi',
    actorRole: 'teacher',
    productOrigin: 'curriculum_flow_school_instance',
  };

  // Mr. Daniel Adeyemi: Arrived on time & activated workstation -> ATTENDANCE_VERIFIED (ON_TIME)
  service.ingestPhoneLocationEvent(
    danActor,
    {
      eventId: `seed-dan-entry-${today}`,
      nonce: 'nonce-dan-1',
      deviceId: 'mob-dan-01',
      teacherId: 'teacher-daniel-adeyemi',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${today}T07:51:00.000Z`,
      coordinates: { lat: 6.4484, lng: 3.4730 },
      accuracyMeters: 12,
    },
    { serverNowIso: `${today}T07:51:04.000Z` },
  );
  service.activateWorkstationSession(danActor, {
    teacherId: 'teacher-daniel-adeyemi',
    workstationDeviceId: 'tab-dan-01',
    coordinates: { lat: 6.4485, lng: 3.4731 },
    accuracyMeters: 10,
    activatedAt: `${today}T07:56:00.000Z`,
  });

  // Mrs. Amina Yusuf: Arrived early + workstation + approved exeat -> AUTHORISED_OFF_SITE
  const amiActor: AsamActorContext = {
    tenantId: DEFAULT_TENANT_ID,
    schoolInstanceId: DEFAULT_SCHOOL_INSTANCE_ID,
    actorId: 'teacher-amina-yusuf',
    actorName: 'Mrs. Amina Yusuf',
    actorRole: 'teacher',
    productOrigin: 'curriculum_flow_school_instance',
  };
  service.ingestPhoneLocationEvent(
    amiActor,
    {
      eventId: `seed-ami-entry-${today}`,
      nonce: 'nonce-ami-1',
      deviceId: 'mob-ami-01',
      teacherId: 'teacher-amina-yusuf',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${today}T07:38:00.000Z`,
      coordinates: { lat: 6.4488, lng: 3.4734 },
      accuracyMeters: 14,
    },
    { serverNowIso: `${today}T07:38:03.000Z` },
  );
  service.activateWorkstationSession(amiActor, {
    teacherId: 'teacher-amina-yusuf',
    workstationDeviceId: 'tab-ami-01',
    coordinates: { lat: 6.4489, lng: 3.4734 },
    accuracyMeters: 9,
    activatedAt: `${today}T07:42:00.000Z`,
  });
  const exeat = service.requestExeat(amiActor, {
    teacherId: 'teacher-amina-yusuf',
    reason: 'WAEC Regional Biology Practical Moderation Briefing',
    destination: 'WAEC Zonal Office, Yaba',
    requestedDepartureAt: `${today}T10:30:00.000Z`,
    expectedReturnAt: `${today}T13:30:00.000Z`,
    supportingDocumentRef: 'WAEC-INV-2026-041',
  });
  service.decideExeat(admin, {
    exeatId: exeat.exeatId,
    action: 'approve',
    note: 'Approved for official WAEC moderation duties; cover arranged for SS2 Biology.',
  });
  service.ingestPhoneLocationEvent(
    amiActor,
    {
      eventId: `seed-ami-exit-${today}`,
      nonce: 'nonce-ami-2',
      deviceId: 'mob-ami-01',
      teacherId: 'teacher-amina-yusuf',
      eventType: 'GEO_EXIT',
      eventOccurredAt: `${today}T10:34:00.000Z`,
      coordinates: { lat: 6.4550, lng: 3.4820 },
      accuracyMeters: 16,
    },
    { serverNowIso: `${today}T10:34:05.000Z` },
  );

  // Mr. Chidi Okafor (Annex campus): Arrived late + workstation -> LATE_ARRIVAL
  const chiActor: AsamActorContext = {
    tenantId: DEFAULT_TENANT_ID,
    schoolInstanceId: DEFAULT_SCHOOL_INSTANCE_ID,
    actorId: 'teacher-chidi-okafor',
    actorName: 'Mr. Chidi Okafor',
    actorRole: 'teacher',
    productOrigin: 'curriculum_flow_school_instance',
  };
  service.ingestPhoneLocationEvent(
    chiActor,
    {
      eventId: `seed-chi-entry-${today}`,
      nonce: 'nonce-chi-1',
      deviceId: 'mob-chi-01',
      teacherId: 'teacher-chidi-okafor',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: `${today}T08:22:00.000Z`,
      coordinates: { lat: 6.4292, lng: 3.4208 },
      accuracyMeters: 15,
    },
    { serverNowIso: `${today}T08:22:02.000Z` },
  );
  service.activateWorkstationSession(chiActor, {
    teacherId: 'teacher-chidi-okafor',
    workstationDeviceId: 'tab-chi-01',
    coordinates: { lat: 6.4293, lng: 3.4209 },
    accuracyMeters: 11,
    activatedAt: `${today}T08:25:00.000Z`,
  });

  // Pending Exeat request from Daniel for admin review
  service.requestExeat(danActor, {
    teacherId: 'teacher-daniel-adeyemi',
    reason: 'Inter-school Mathematics Olympiad Committee Meeting',
    destination: 'Lagos State Education District III, Ikoyi',
    requestedDepartureAt: `${today}T13:00:00.000Z`,
    expectedReturnAt: `${today}T14:45:00.000Z`,
    supportingDocumentRef: 'ED3-MATH-2026-11',
  });

  // Mark pilot commissioning progress (4 of 6 complete; awaiting explicit human approval)
  service.updateCommissioningStep(admin, {
    stepKey: 'geofence_polygon_verified',
    completed: true,
    evidenceNote: 'Main Lekki & VI Annex polygons walked and verified with <=15m GPS drift.',
  });
  service.updateCommissioningStep(admin, {
    stepKey: 'policy_and_mode_configured',
    completed: true,
    evidenceNote: 'Standard TDAA mode configured with optional biometric readiness on Science Block.',
  });
  service.updateCommissioningStep(admin, {
    stepKey: 'pilot_devices_paired',
    completed: true,
    evidenceNote: '3 pilot teachers paired across Lekki Main and VI Annex campuses.',
  });
  service.updateCommissioningStep(admin, {
    stepKey: 'privacy_notice_published',
    completed: true,
    evidenceNote: 'NDPA 2023 staff attendance privacy notice circulated and acknowledged.',
  });
}

export function createAsamRuntime(options?: { seedDemoSchool?: boolean }): AsamRuntime {
  const service = new AsamAttendanceService();
  if (options?.seedDemoSchool) {
    seedDemoAsamSchool(service);
  }
  return { service };
}

export function createAsamRouter(runtime: AsamRuntime): Router {
  const router = express.Router();
  const { service } = runtime;

  // Policy & Schedule Configuration
  router.get('/asam/policy', (req, res) => {
    try {
      const actor = parseActor(req);
      res.json({ policy: service.getPolicy(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.put('/asam/policy', (req, res) => {
    try {
      const actor = parseActor(req);
      res.json({ policy: service.configurePolicy(actor, req.body || {}) });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Multi-Campus Polygon Geofences
  router.get('/asam/campuses', (req, res) => {
    try {
      const actor = parseActor(req);
      res.json({ campuses: service.listCampusGeofences(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/campuses', (req, res) => {
    try {
      const actor = parseActor(req);
      const campus = service.registerCampusGeofence(actor, req.body || {});
      res.status(201).json({ campus });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Staff Profiles & Approved Leave
  router.get('/asam/staff', (req, res) => {
    try {
      const actor = parseActor(req);
      res.json({ staff: service.listStaffProfiles(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/staff', (req, res) => {
    try {
      const actor = parseActor(req);
      const profile = service.registerStaffProfile(actor, req.body || {});
      res.status(201).json({ staff: profile });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/leaves', (req, res) => {
    try {
      const actor = parseActor(req);
      const leave = service.recordApprovedLeave(actor, req.body || {});
      res.status(201).json({ leave });
    } catch (err) {
      handleError(res, err);
    }
  });

  // TDAA Device Registry & Twin-Device Pairing
  router.get('/asam/devices', (req, res) => {
    try {
      const actor = parseActor(req);
      const teacherId = typeof req.query.teacherId === 'string' ? req.query.teacherId : undefined;
      res.json({ devices: service.listDevices(actor, teacherId) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/devices', (req, res) => {
    try {
      const actor = parseActor(req);
      const result = service.registerDevice(actor, req.body || {});
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/devices/:deviceId/revoke', (req, res) => {
    try {
      const actor = parseActor(req);
      const result = service.revokeDevice(actor, {
        deviceId: req.params.deviceId,
        reason: String(req.body?.reason || 'Administrative revocation'),
        markLostOrStolen: Boolean(req.body?.markLostOrStolen),
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/devices/replacement-request', (req, res) => {
    try {
      const actor = parseActor(req);
      const notification = service.requestDeviceReplacement(actor, {
        deviceType: req.body?.deviceType || 'personal_mobile_phone',
        reason: String(req.body?.reason || 'Device replacement needed'),
      });
      res.status(201).json({ notification });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/pairings', (req, res) => {
    try {
      const actor = parseActor(req);
      const teacherId = typeof req.query.teacherId === 'string' ? req.query.teacherId : undefined;
      res.json({ pairings: service.listPairings(actor, teacherId) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/pairings', (req, res) => {
    try {
      const actor = parseActor(req);
      const pairing = service.pairTeacherDevices(actor, req.body || {});
      res.status(201).json({ pairing });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/pairings/:pairingId/replace', (req, res) => {
    try {
      const actor = parseActor(req);
      const result = service.replaceDevice(actor, {
        pairingId: req.params.pairingId,
        deviceType: req.body?.deviceType,
        reason: String(req.body?.reason || 'Controlled device replacement'),
        newDevice: req.body?.newDevice,
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Event-Based Geofence Ingestion & Offline Batch Sync
  router.post('/asam/events/location', (req, res) => {
    try {
      const actor = parseActor(req);
      const result = service.ingestPhoneLocationEvent(actor, req.body || {});
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/events/offline-sync', (req, res) => {
    try {
      const actor = parseActor(req);
      const payloads = Array.isArray(req.body?.events) ? req.body.events : [];
      const results = service.syncOfflineEventBatch(actor, payloads);
      res.json({ results });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Workstation Session Lifecycle
  router.get('/asam/workstation/sessions', (req, res) => {
    try {
      const actor = parseActor(req);
      const teacherId = typeof req.query.teacherId === 'string' ? req.query.teacherId : undefined;
      res.json({ sessions: service.listWorkstationSessions(actor, teacherId) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/workstation/activate', (req, res) => {
    try {
      const actor = parseActor(req);
      const result = service.activateWorkstationSession(actor, req.body || {});
      res.status(result.blockedReason ? 409 : 201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/workstation/:sessionId/perimeter-check', (req, res) => {
    try {
      const actor = parseActor(req);
      const result = service.reportWorkstationPerimeterCheck(actor, {
        sessionId: req.params.sessionId,
        coordinates: req.body?.coordinates,
        accuracyMeters: req.body?.accuracyMeters,
        checkedAt: req.body?.checkedAt,
        confirmedBreach: Boolean(req.body?.confirmedBreach),
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/workstation/:sessionId/close', (req, res) => {
    try {
      const actor = parseActor(req);
      const result = service.closeWorkstationSession(actor, {
        sessionId: req.params.sessionId,
        closedAt: req.body?.closedAt,
        closureNote: req.body?.closureNote,
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/workstation/:sessionId/restore', (req, res) => {
    try {
      const actor = parseActor(req);
      const session = service.restoreLockedWorkstationSession(actor, {
        sessionId: req.params.sessionId,
        restorationNote: String(req.body?.restorationNote || 'Reviewed and cleared by school administrator'),
      });
      res.json({ session });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Exeat & Off-Site Movement Workflow
  router.get('/asam/exeats', (req, res) => {
    try {
      const actor = parseActor(req);
      const teacherId = typeof req.query.teacherId === 'string' ? req.query.teacherId : undefined;
      const attendanceDate = typeof req.query.attendanceDate === 'string' ? req.query.attendanceDate : undefined;
      res.json({ exeats: service.listExeats(actor, { teacherId, attendanceDate }) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/exeats', (req, res) => {
    try {
      const actor = parseActor(req);
      const exeat = service.requestExeat(actor, req.body || {});
      res.status(201).json({ exeat });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/exeats/:exeatId/decision', (req, res) => {
    try {
      const actor = parseActor(req);
      const exeat = service.decideExeat(actor, {
        exeatId: req.params.exeatId,
        action: req.body?.action,
        note: String(req.body?.note || ''),
        modifiedDepartureAt: req.body?.modifiedDepartureAt,
        modifiedReturnAt: req.body?.modifiedReturnAt,
      });
      res.json({ exeat });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Optional Biometric Corroboration
  router.post('/asam/biometric/corroborate', (req, res) => {
    try {
      const actor = parseActor(req);
      const result = service.recordBiometricCorroboration(actor, req.body || {});
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Reconciliation, Overview, Profiles, Analytics
  router.post('/asam/reconcile/:attendanceDate', (req, res) => {
    try {
      const actor = parseActor(req);
      const records = service.reconcileAttendanceDay(actor, req.params.attendanceDate);
      res.json({ records });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/overview', (req, res) => {
    try {
      const actor = parseActor(req);
      const attendanceDate =
        typeof req.query.attendanceDate === 'string' && req.query.attendanceDate
          ? req.query.attendanceDate
          : new Date().toISOString().slice(0, 10);
      res.json(service.getDailyOverview(actor, attendanceDate));
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/teachers/:teacherId/profile', (req, res) => {
    try {
      const actor = parseActor(req);
      const attendanceDate = typeof req.query.attendanceDate === 'string' ? req.query.attendanceDate : undefined;
      res.json(service.getTeacherAttendanceProfile(actor, req.params.teacherId, attendanceDate));
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/analytics', (req, res) => {
    try {
      const actor = parseActor(req);
      const today = new Date().toISOString().slice(0, 10);
      const period = (typeof req.query.period === 'string' ? req.query.period : 'weekly') as
        | 'daily'
        | 'weekly'
        | 'monthly'
        | 'termly'
        | 'session';
      const fromDate = typeof req.query.fromDate === 'string' ? req.query.fromDate : today;
      const toDate = typeof req.query.toDate === 'string' ? req.query.toDate : today;
      res.json({ report: service.getAnalyticsReport(actor, { period, fromDate, toDate }) });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Exceptions, Disputes, Fraud Signals & Immutable Corrections
  router.get('/asam/exceptions', (req, res) => {
    try {
      const actor = parseActor(req);
      res.json({ exceptions: service.listExceptions(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/exceptions/:exceptionId/dispute', (req, res) => {
    try {
      const actor = parseActor(req);
      const exception = service.disputeException(actor, {
        exceptionId: req.params.exceptionId,
        reason: String(req.body?.reason || ''),
        evidenceNote: req.body?.evidenceNote,
      });
      res.json({ exception });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/exceptions/:exceptionId/resolve', (req, res) => {
    try {
      const actor = parseActor(req);
      const exception = service.resolveException(actor, {
        exceptionId: req.params.exceptionId,
        outcome: req.body?.outcome === 'dismissed' ? 'dismissed' : 'resolved',
        note: String(req.body?.note || ''),
      });
      res.json({ exception });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/fraud-signals', (req, res) => {
    try {
      const actor = parseActor(req);
      res.json({ signals: service.listFraudSignals(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/fraud-signals/:signalId/review', (req, res) => {
    try {
      const actor = parseActor(req);
      const signal = service.reviewFraudSignal(actor, {
        signalId: req.params.signalId,
        reviewStatus: req.body?.reviewStatus === 'escalated_for_hr_review' ? 'escalated_for_hr_review' : 'reviewed_benign',
        reviewNote: String(req.body?.reviewNote || ''),
      });
      res.json({ signal });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/presence-discrepancy', (req, res) => {
    try {
      const actor = parseActor(req);
      const result = service.reportPhysicalPresenceDiscrepancy(actor, req.body || {});
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/corrections', (req, res) => {
    try {
      const actor = parseActor(req);
      const teacherId = typeof req.query.teacherId === 'string' ? req.query.teacherId : undefined;
      res.json({ corrections: service.listCorrections(actor, teacherId) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/corrections', (req, res) => {
    try {
      const actor = parseActor(req);
      const result = service.correctAttendanceRecord(actor, req.body || {});
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Notifications, Audit Logs & Commissioning Gate
  router.get('/asam/notifications', (req, res) => {
    try {
      const actor = parseActor(req);
      res.json({ notifications: service.listNotifications(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/audit-logs', (req, res) => {
    try {
      const actor = parseActor(req);
      res.json({ auditLogs: service.listAuditLogs(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/commissioning', (req, res) => {
    try {
      const actor = parseActor(req);
      res.json({ commissioning: service.getCommissioningState(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/commissioning/step', (req, res) => {
    try {
      const actor = parseActor(req);
      const commissioning = service.updateCommissioningStep(actor, req.body || {});
      res.json({ commissioning });
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}
