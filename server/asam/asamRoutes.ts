import express, { type Request, type Response, type Router } from 'express';
import type { AsamActorContext } from '../../packages/shared-types/src/asamAttendance';
import type { DatabasePool } from '../db/postgres';
import { AsamAttendanceService, AsamDomainError } from './asamAttendanceService';
import {
  DurableAsamAttendanceEngine,
  PostgresAsamDurableRepository,
  TransactionalTestAsamStore,
  type AsamDurablePersistenceStore,
} from './asamDurableRepository';
import { AsamOnboardingService, type AsamOtpDispatcher } from './asamOnboardingService';

export interface AsamRuntime {
  service: AsamAttendanceService;
  onboardingService: AsamOnboardingService;
  durableEngine: DurableAsamAttendanceEngine;
  persistenceMode: 'postgresql' | 'transactional_test_store';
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

export function seedDemoAsamSchool(
  service: AsamAttendanceService,
  onboardingService?: AsamOnboardingService,
): void {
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
      csuid: 'CSUID-NG-TCH-0014',
      phoneNumber: '+2348031000014',
      employmentAssociationId: 'emp-gfa-0014',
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
      csuid: 'CSUID-NG-TCH-0019',
      phoneNumber: '+2348031000019',
      employmentAssociationId: 'emp-gfa-0019',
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
      csuid: 'CSUID-NG-TCH-0023',
      phoneNumber: '+2348031000023',
      employmentAssociationId: 'emp-gfa-0023',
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
      csuid: 'CSUID-NG-TCH-0008',
      phoneNumber: '+2348031000008',
      employmentAssociationId: 'emp-gfa-0008',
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
    if (onboardingService) {
      onboardingService.registerEmploymentBinding(admin, {
        teacherId: s.teacherId,
        csuid: s.csuid,
        fullName: s.fullName,
        phoneNumber: s.phoneNumber,
        schoolName: 'Greenfield Academy (Lagos)',
        employmentAssociationId: s.employmentAssociationId,
        status: 'active',
        teacherConsentRecorded: true,
        schoolEmploymentVerified: true,
      });
    }
  }

  // Register & pair devices for first 3 active teachers
  const danTab = service.registerDevice(admin, {
    deviceId: 'tab-dan-01',
    teacherId: 'teacher-daniel-adeyemi',
    csuid: 'CSUID-NG-TCH-0014',
    employmentAssociationId: 'emp-gfa-0014',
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
    csuid: 'CSUID-NG-TCH-0014',
    employmentAssociationId: 'emp-gfa-0014',
    deviceType: 'personal_mobile_phone',
    platform: 'android',
    displayName: 'Samsung Galaxy A55 (Personal)',
    hardwareIdentifier: 'MOB-GFA-DAN-881',
  });
  service.pairTeacherDevices(admin, {
    teacherId: 'teacher-daniel-adeyemi',
    csuid: 'CSUID-NG-TCH-0014',
    employmentAssociationId: 'emp-gfa-0014',
    schoolWorkstationDeviceId: danTab.device.deviceId,
    personalMobileDeviceId: danMob.device.deviceId,
  });

  const amiTab = service.registerDevice(admin, {
    deviceId: 'tab-ami-01',
    teacherId: 'teacher-amina-yusuf',
    csuid: 'CSUID-NG-TCH-0019',
    employmentAssociationId: 'emp-gfa-0019',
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
    csuid: 'CSUID-NG-TCH-0019',
    employmentAssociationId: 'emp-gfa-0019',
    deviceType: 'personal_mobile_phone',
    platform: 'ios',
    displayName: 'iPhone 15 (Personal)',
    hardwareIdentifier: 'MOB-GFA-AMI-442',
  });
  service.pairTeacherDevices(admin, {
    teacherId: 'teacher-amina-yusuf',
    csuid: 'CSUID-NG-TCH-0019',
    employmentAssociationId: 'emp-gfa-0019',
    schoolWorkstationDeviceId: amiTab.device.deviceId,
    personalMobileDeviceId: amiMob.device.deviceId,
  });

  const chiTab = service.registerDevice(admin, {
    deviceId: 'tab-chi-01',
    teacherId: 'teacher-chidi-okafor',
    csuid: 'CSUID-NG-TCH-0023',
    employmentAssociationId: 'emp-gfa-0023',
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
    csuid: 'CSUID-NG-TCH-0023',
    employmentAssociationId: 'emp-gfa-0023',
    deviceType: 'personal_mobile_phone',
    platform: 'android',
    displayName: 'Pixel 8a (Personal)',
    hardwareIdentifier: 'MOB-GFA-CHI-993',
  });
  service.pairTeacherDevices(admin, {
    teacherId: 'teacher-chidi-okafor',
    csuid: 'CSUID-NG-TCH-0023',
    employmentAssociationId: 'emp-gfa-0023',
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

export function createAsamRuntime(options?: {
  seedDemoSchool?: boolean;
  pool?: DatabasePool;
  store?: AsamDurablePersistenceStore;
  otpDispatcher?: AsamOtpDispatcher;
  nowFn?: () => number;
}): AsamRuntime {
  const service = new AsamAttendanceService();
  const nowFn = options?.nowFn || (() => Date.now());
  const onboardingService = new AsamOnboardingService(service, {
    otpDispatcher: options?.otpDispatcher,
    nowFn: () => new Date(nowFn()),
  });

  const store: AsamDurablePersistenceStore = options?.store
    ? options.store
    : options?.pool
    ? new PostgresAsamDurableRepository(options.pool)
    : new TransactionalTestAsamStore();

  const durableEngine = new DurableAsamAttendanceEngine(store, service, nowFn, onboardingService);
  const persistenceMode = durableEngine.getPersistenceMode();

  if (options?.seedDemoSchool) {
    seedDemoAsamSchool(service, onboardingService);
    // In non-Postgres local/test mode, persist seeded state immediately so restart hydration sees it.
    if (persistenceMode !== 'postgresql') {
      const demoAdmin: AsamActorContext = {
        tenantId: DEFAULT_TENANT_ID,
        schoolInstanceId: DEFAULT_SCHOOL_INSTANCE_ID,
        actorId: 'admin-greenfield-principal',
        actorName: 'Dr. Folake Adeyinka',
        actorRole: 'principal',
        productOrigin: 'school_admin_suite',
      };
      void durableEngine.persistState(demoAdmin).catch(() => {
        // Ignore seed snapshot errors in test harnesses
      });
    }
  }

  return { service, onboardingService, durableEngine, persistenceMode };
}

export function createAsamRouter(runtime: AsamRuntime): Router {
  const router = express.Router();
  const { service, onboardingService, durableEngine, persistenceMode } = runtime;

  // Persistence Diagnostics (read-only metadata, zero secrets)
  router.get('/asam/persistence-status', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      res.json({
        persistenceMode,
        durablePostgresConnected: persistenceMode === 'postgresql',
        relationalReconciliationEnabled: true,
        tenantId: actor.tenantId,
        schoolInstanceId: actor.schoolInstanceId,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ==========================================================================
  // ONBOARDING: PHONE OTP, MOBILE CRYPTO REGISTRATION, LOCATION CONSENT & READINESS
  // ==========================================================================

  router.post('/asam/onboarding/employment-bindings', async (req, res) => {
    try {
      const actor = parseActor(req);
      const binding = await durableEngine.runDurableMutation(actor, () =>
        onboardingService.registerEmploymentBinding(actor, req.body || {}),
      );
      res.status(201).json({ binding });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/onboarding/phone-update', async (req, res) => {
    try {
      const actor = parseActor(req);
      const binding = await durableEngine.runDurableMutation(actor, () =>
        onboardingService.updateTeacherPhoneNumber(actor, req.body || {}),
      );
      res.json({ binding });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/employment/:teacherId/status', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () =>
        onboardingService.updateEmploymentStatus(actor, {
          teacherId: req.params.teacherId,
          status: req.body?.status,
          reason: String(req.body?.reason || 'Administrative employment status update'),
        }),
      );
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/onboarding/otp/request', async (req, res) => {
    try {
      const actor = parseActor(req);
      const receipt = await durableEngine.runDurableMutation(actor, () =>
        onboardingService.requestPhoneOtp(actor, req.body || {}),
      );
      res.status(201).json({ challenge: receipt });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/onboarding/otp/verify', async (req, res) => {
    try {
      const actor = parseActor(req);
      const verification = await durableEngine.runDurableMutation(actor, () =>
        onboardingService.verifyPhoneOtp(actor, req.body || {}),
      );
      res.json({ verification });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/onboarding/mobile-device/register', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () =>
        onboardingService.registerMobileDeviceIdentity(actor, req.body || {}),
      );
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/onboarding/location-consent', async (req, res) => {
    try {
      const actor = parseActor(req);
      const consent = await durableEngine.runDurableMutation(actor, () =>
        onboardingService.recordLocationConsent(actor, req.body || {}),
      );
      res.json({ consent });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/onboarding/location-readiness', async (req, res) => {
    try {
      const actor = parseActor(req);
      const readiness = await durableEngine.runDurableMutation(actor, () =>
        onboardingService.evaluateLocationReadiness(actor, req.body || {}),
      );
      res.json({ readiness });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/onboarding/status', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      const teacherId = typeof req.query.teacherId === 'string' ? req.query.teacherId : undefined;
      res.json({ status: onboardingService.getTeacherOnboardingStatus(actor, teacherId) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/onboarding/status/:teacherId', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      res.json({ status: onboardingService.getTeacherOnboardingStatus(actor, req.params.teacherId) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/onboarding/school-summary', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      res.json({ statuses: onboardingService.listSchoolOnboardingStatuses(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ==========================================================================
  // QR-BASED WORKSTATION TABLET COMMISSIONING & PAIRING
  // ==========================================================================

  router.post('/asam/commissioning/qr', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () =>
        onboardingService.createQrCommissioningTransaction(actor, req.body || {}),
      );
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/commissioning/qr', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      const teacherId = typeof req.query.teacherId === 'string' ? req.query.teacherId : undefined;
      res.json({ transactions: onboardingService.listQrCommissioningTransactions(actor, teacherId) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/commissioning/qr/:transactionId', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      res.json(onboardingService.getQrCommissioningTransaction(actor, req.params.transactionId));
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/commissioning/qr/:transactionId/preview', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      const preview = onboardingService.previewQrCommissioning(actor, {
        transactionId: req.params.transactionId,
        qrToken: String(req.body?.qrToken || ''),
      });
      res.json(preview);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/commissioning/qr/:transactionId/approve', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () =>
        onboardingService.approveQrCommissioning(actor, {
          transactionId: req.params.transactionId,
          qrToken: String(req.body?.qrToken || ''),
          mobileDeviceId: String(req.body?.mobileDeviceId || ''),
          mobileApprovalSignature: String(req.body?.mobileApprovalSignature || ''),
        }),
      );
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/commissioning/qr/:transactionId/reject', async (req, res) => {
    try {
      const actor = parseActor(req);
      const transaction = await durableEngine.runDurableMutation(actor, () =>
        onboardingService.rejectQrCommissioning(actor, {
          transactionId: req.params.transactionId,
          qrToken: String(req.body?.qrToken || ''),
          reason: req.body?.reason,
        }),
      );
      res.json({ transaction });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/commissioning/qr/:transactionId/cancel', async (req, res) => {
    try {
      const actor = parseActor(req);
      const transaction = await durableEngine.runDurableMutation(actor, () =>
        onboardingService.cancelQrCommissioning(actor, {
          transactionId: req.params.transactionId,
          reason: req.body?.reason,
        }),
      );
      res.json({ transaction });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/commissioning/qr/:transactionId/complete-tablet', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () =>
        onboardingService.completeTabletCommissioning(actor, {
          transactionId: req.params.transactionId,
          qrToken: String(req.body?.qrToken || ''),
          platform: req.body?.platform || 'managed_tablet_android',
          tabletPublicKeyPem: String(req.body?.tabletPublicKeyPem || ''),
          tabletProofOfPossessionSignature: String(req.body?.tabletProofOfPossessionSignature || ''),
          osVersion: req.body?.osVersion,
          appVersion: req.body?.appVersion,
          attestationStatus: req.body?.attestationStatus,
          mdmManaged: req.body?.mdmManaged,
          replaceExistingTablet: Boolean(req.body?.replaceExistingTablet),
        }),
      );
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  // ==========================================================================
  // POLICY, CAMPUSES, STAFF & LEAVES (DURABLY PERSISTED)
  // ==========================================================================

  router.get('/asam/policy', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      res.json({ policy: service.getPolicy(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.put('/asam/policy', async (req, res) => {
    try {
      const actor = parseActor(req);
      const policy = await durableEngine.runDurableMutation(actor, () => service.configurePolicy(actor, req.body || {}));
      res.json({ policy });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/campuses', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      res.json({ campuses: service.listCampusGeofences(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/campuses', async (req, res) => {
    try {
      const actor = parseActor(req);
      const campus = await durableEngine.runDurableMutation(actor, () =>
        service.registerCampusGeofence(actor, req.body || {}),
      );
      res.status(201).json({ campus });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/staff', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      res.json({ staff: service.listStaffProfiles(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/staff', async (req, res) => {
    try {
      const actor = parseActor(req);
      const profile = await durableEngine.runDurableMutation(actor, () =>
        service.registerStaffProfile(actor, req.body || {}),
      );
      res.status(201).json({ staff: profile });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/leaves', async (req, res) => {
    try {
      const actor = parseActor(req);
      const leave = await durableEngine.runDurableMutation(actor, () =>
        service.recordApprovedLeave(actor, req.body || {}),
      );
      res.status(201).json({ leave });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ==========================================================================
  // TDAA DEVICE REGISTRY, REASSIGNMENT & TWIN-DEVICE PAIRING
  // ==========================================================================

  router.get('/asam/devices', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      const teacherId = typeof req.query.teacherId === 'string' ? req.query.teacherId : undefined;
      res.json({ devices: service.listDevices(actor, teacherId) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/devices', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.registerDeviceWithSecret(actor, req.body || {});
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/devices/:deviceId/revoke', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () =>
        service.revokeDevice(actor, {
          deviceId: req.params.deviceId,
          reason: String(req.body?.reason || 'Administrative revocation'),
          markLostOrStolen: Boolean(req.body?.markLostOrStolen),
        }),
      );
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/devices/:deviceId/reassign', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () =>
        service.reassignWorkstationDevice(actor, {
          deviceId: req.params.deviceId,
          newTeacherId: String(req.body?.newTeacherId || ''),
          newCsuid: req.body?.newCsuid,
          newEmploymentAssociationId: req.body?.newEmploymentAssociationId,
          reason: String(req.body?.reason || 'Controlled within-tenant tablet reassignment'),
          newPublicKeyPem: req.body?.newPublicKeyPem,
          newHardwareIdentifier: req.body?.newHardwareIdentifier,
        }),
      );
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/devices/replacement-request', async (req, res) => {
    try {
      const actor = parseActor(req);
      const notification = await durableEngine.runDurableMutation(actor, () =>
        service.requestDeviceReplacement(actor, {
          deviceType: req.body?.deviceType || 'personal_mobile_phone',
          reason: String(req.body?.reason || 'Device replacement needed'),
        }),
      );
      res.status(201).json({ notification });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/pairings', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      const teacherId = typeof req.query.teacherId === 'string' ? req.query.teacherId : undefined;
      res.json({ pairings: service.listPairings(actor, teacherId) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/pairings', async (req, res) => {
    try {
      const actor = parseActor(req);
      const pairing = await durableEngine.pairDevicesAndPersist(actor, req.body || {});
      res.status(201).json({ pairing });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/pairings/:pairingId/replace', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () =>
        service.replaceDevice(actor, {
          pairingId: req.params.pairingId,
          deviceType: req.body?.deviceType,
          reason: String(req.body?.reason || 'Controlled device replacement'),
          newDevice: req.body?.newDevice,
        }),
      );
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  // ==========================================================================
  // EVENT-BASED GEOFENCE INGESTION, SIGNED ENVELOPE & OFFLINE BATCH SYNC
  // ==========================================================================

  router.post('/asam/events/signed', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.ingestSignedDeviceEvent(actor, req.body || {});
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/events/location', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () => {
        const body = req.body || {};
        if (body.teacherId) {
          onboardingService.assertLocationMonitoringAuthorized(
            actor.tenantId,
            actor.schoolInstanceId,
            String(body.teacherId),
          );
        }
        return service.ingestPhoneLocationEvent(actor, body);
      });
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/events/offline-sync', async (req, res) => {
    try {
      const actor = parseActor(req);
      const payloads = Array.isArray(req.body?.events) ? req.body.events : [];
      const results = await durableEngine.runDurableMutation(actor, () => {
        for (const p of payloads) {
          if (p?.teacherId) {
            onboardingService.assertLocationMonitoringAuthorized(
              actor.tenantId,
              actor.schoolInstanceId,
              String(p.teacherId),
            );
          }
        }
        return service.syncOfflineEventBatch(actor, payloads);
      });
      res.json({ results });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ==========================================================================
  // WORKSTATION SESSION LIFECYCLE
  // ==========================================================================

  router.get('/asam/workstation/sessions', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      const teacherId = typeof req.query.teacherId === 'string' ? req.query.teacherId : undefined;
      res.json({ sessions: service.listWorkstationSessions(actor, teacherId) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/workstation/activate', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.recordWorkstationActivation(actor, req.body || {});
      res.status(result.blockedReason ? 409 : 201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/workstation/:sessionId/perimeter-check', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () =>
        service.reportWorkstationPerimeterCheck(actor, {
          sessionId: req.params.sessionId,
          coordinates: req.body?.coordinates,
          accuracyMeters: req.body?.accuracyMeters,
          checkedAt: req.body?.checkedAt,
          confirmedBreach: Boolean(req.body?.confirmedBreach),
        }),
      );
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/workstation/:sessionId/close', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () =>
        service.closeWorkstationSession(actor, {
          sessionId: req.params.sessionId,
          closedAt: req.body?.closedAt,
          closureNote: req.body?.closureNote,
        }),
      );
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/workstation/:sessionId/restore', async (req, res) => {
    try {
      const actor = parseActor(req);
      const session = await durableEngine.runDurableMutation(actor, () =>
        service.restoreLockedWorkstationSession(actor, {
          sessionId: req.params.sessionId,
          restorationNote: String(req.body?.restorationNote || 'Reviewed and cleared by school administrator'),
        }),
      );
      res.json({ session });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ==========================================================================
  // EXEAT, BIOMETRICS, RECONCILIATION, OVERVIEW, PROFILES & ANALYTICS
  // ==========================================================================

  router.get('/asam/exeats', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      const teacherId = typeof req.query.teacherId === 'string' ? req.query.teacherId : undefined;
      const attendanceDate = typeof req.query.attendanceDate === 'string' ? req.query.attendanceDate : undefined;
      res.json({ exeats: service.listExeats(actor, { teacherId, attendanceDate }) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/exeats', async (req, res) => {
    try {
      const actor = parseActor(req);
      const exeat = await durableEngine.runDurableMutation(actor, () => service.requestExeat(actor, req.body || {}));
      res.status(201).json({ exeat });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/exeats/:exeatId/decision', async (req, res) => {
    try {
      const actor = parseActor(req);
      const exeat = await durableEngine.runDurableMutation(actor, () =>
        service.decideExeat(actor, {
          exeatId: req.params.exeatId,
          action: req.body?.action,
          note: String(req.body?.note || ''),
          modifiedDepartureAt: req.body?.modifiedDepartureAt,
          modifiedReturnAt: req.body?.modifiedReturnAt,
        }),
      );
      res.json({ exeat });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/biometric/corroborate', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () =>
        service.recordBiometricCorroboration(actor, req.body || {}),
      );
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/reconcile/:attendanceDate', async (req, res) => {
    try {
      const actor = parseActor(req);
      const records = await durableEngine.runDurableMutation(actor, () =>
        service.reconcileAttendanceDay(actor, req.params.attendanceDate),
      );
      res.json({ records });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/overview', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      const attendanceDate =
        typeof req.query.attendanceDate === 'string' && req.query.attendanceDate
          ? req.query.attendanceDate
          : new Date().toISOString().slice(0, 10);
      res.json(service.getDailyOverview(actor, attendanceDate));
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/teachers/:teacherId/profile', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      const attendanceDate = typeof req.query.attendanceDate === 'string' ? req.query.attendanceDate : undefined;
      res.json(service.getTeacherAttendanceProfile(actor, req.params.teacherId, attendanceDate));
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/analytics', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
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

  // ==========================================================================
  // EXCEPTIONS, DISPUTES, FRAUD SIGNALS, CORRECTIONS, AUDIT & COMMISSIONING
  // ==========================================================================

  router.get('/asam/exceptions', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      res.json({ exceptions: service.listExceptions(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/exceptions/:exceptionId/dispute', async (req, res) => {
    try {
      const actor = parseActor(req);
      const exception = await durableEngine.runDurableMutation(actor, () =>
        service.disputeException(actor, {
          exceptionId: req.params.exceptionId,
          reason: String(req.body?.reason || ''),
          evidenceNote: req.body?.evidenceNote,
        }),
      );
      res.json({ exception });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/exceptions/:exceptionId/resolve', async (req, res) => {
    try {
      const actor = parseActor(req);
      const exception = await durableEngine.runDurableMutation(actor, () =>
        service.resolveException(actor, {
          exceptionId: req.params.exceptionId,
          outcome: req.body?.outcome === 'dismissed' ? 'dismissed' : 'resolved',
          note: String(req.body?.note || ''),
        }),
      );
      res.json({ exception });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/fraud-signals', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      res.json({ signals: service.listFraudSignals(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/fraud-signals/:signalId/review', async (req, res) => {
    try {
      const actor = parseActor(req);
      const signal = await durableEngine.runDurableMutation(actor, () =>
        service.reviewFraudSignal(actor, {
          signalId: req.params.signalId,
          reviewStatus: req.body?.reviewStatus === 'escalated_for_hr_review' ? 'escalated_for_hr_review' : 'reviewed_benign',
          reviewNote: String(req.body?.reviewNote || ''),
        }),
      );
      res.json({ signal });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/presence-discrepancy', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () =>
        service.reportPhysicalPresenceDiscrepancy(actor, req.body || {}),
      );
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/corrections', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      const teacherId = typeof req.query.teacherId === 'string' ? req.query.teacherId : undefined;
      res.json({ corrections: service.listCorrections(actor, teacherId) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/corrections', async (req, res) => {
    try {
      const actor = parseActor(req);
      const result = await durableEngine.runDurableMutation(actor, () =>
        service.correctAttendanceRecord(actor, req.body || {}),
      );
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/notifications', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      res.json({ notifications: service.listNotifications(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/audit-logs', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      res.json({ auditLogs: service.listAuditLogs(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/asam/commissioning', async (req, res) => {
    try {
      const actor = parseActor(req);
      await durableEngine.ensureHydrated(actor);
      res.json({ commissioning: service.getCommissioningState(actor) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/asam/commissioning/step', async (req, res) => {
    try {
      const actor = parseActor(req);
      const commissioning = await durableEngine.runDurableMutation(actor, () =>
        service.updateCommissioningStep(actor, req.body || {}),
      );
      res.json({ commissioning });
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}
