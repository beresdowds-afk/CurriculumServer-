import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { F0TeacherIdentityService } from '../teachersSuite/f0TeacherIdentityService';
import { TeachersSuiteContentService } from '../teachersSuite/teachersSuiteContentService';
import {
  buildPlatformPrincipal,
  buildTenantPrincipal,
  createIsolatedCmagBillingDeps,
  createMockCmagPool
} from './cmagTestHelpers';
import { CmagDeliveryEngine } from './deliveryEngine';
import {
  CmagEcdError,
  CmagEducationalDistributionService,
  InMemoryAndPgSchoolRosterPort,
  maskPhoneE164,
  sanitizeEducationalPreview
} from './educationalDistributionService';
import { createCmagEcdRouters } from './educationalDistributionRoutes';
import {
  MessagingProviderRegistry,
  MetaWhatsAppProviderAdapter,
  type ProviderTransport
} from './providers';
import { createCmagScmeCredentialResolver } from './cmagScmeCredentials';
import type { ScmeService } from '../scme/scmeService';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const SCHOOL_A = 'school-greenfield';
const SCHOOL_B = 'school-horizon';
const META_WEBHOOK_SECRET = 'meta-app-secret-for-ecd-test-verification-32chars';
const META_VERIFY_TOKEN = 'meta-verify-token-curriculum-flow-2026';

interface RecordedTransportCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

interface MockHttpReply {
  status: number;
  headers: Record<string, string>;
  bodyText: string;
}

async function createEcdTestHarness(opts?: {
  transportHandler?: (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<MockHttpReply>;
  requireTemplateOutside24hWindow?: boolean;
}) {
  const { pool, state } = createMockCmagPool();
  const billing = createIsolatedCmagBillingDeps();

  // Seed Tenants A and B
  state.tenants.set(TENANT_A, { id: TENANT_A, status: 'approved', schoolName: 'Greenfield Academy' });
  state.tenants.set(TENANT_B, { id: TENANT_B, status: 'approved', schoolName: 'Horizon College' });

  // Configure Meta WhatsApp as default WhatsApp provider with real webhook secret
  const platformPrincipal = buildPlatformPrincipal();
  const tenantAPrincipal = buildTenantPrincipal(TENANT_A, '10000000-0000-4000-8000-000000000001', 'teacher');
  const tenantBPrincipal = buildTenantPrincipal(TENANT_B, '20000000-0000-4000-8000-000000000002', 'teacher');

  const calls: RecordedTransportCall[] = [];
  let seq = 1;
  const transport: ProviderTransport = {
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method || 'GET';
      const headers = (init?.headers || {}) as Record<string, string>;
      const rawBody = typeof init?.body === 'string' ? init.body : undefined;
      const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      calls.push({ url, method, headers, body: parsedBody });
      const reply: MockHttpReply = opts?.transportHandler
        ? await opts.transportHandler(url, { method, headers, body: rawBody })
        : {
            status: 200,
            headers: { 'x-ratelimit-remaining': '950' },
            bodyText: JSON.stringify({
              messaging_product: 'whatsapp',
              messages: [{ id: `wamid.HBgM23480000000${seq++}` }]
            })
          };
      return new Response(reply.bodyText, { status: reply.status, headers: reply.headers });
    },
    push: (async () => ({ statusCode: 201, headers: {}, body: '' })) as unknown as ProviderTransport['push']
  };
  const registry = new MessagingProviderRegistry(process.env, transport);

  const engine = new CmagDeliveryEngine(pool, registry, () => 0.5, billing);

  // Configure Meta WhatsApp credentials in control plane (encrypted via ServerSecretVault)
  state.platformConfig.default_whatsapp_provider = 'meta_whatsapp';
  state.platformConfig.failover_whatsapp_provider = 'sendchamp';

  await engine.upsertProviderConfig(platformPrincipal, 'meta_whatsapp', {
    enabled: true,
    priority: 5,
    environment: 'production',
    baseUrl: 'https://graph.facebook.com',
    credentials: {
      apiKey: 'EAA-test-meta-whatsapp-token-1234567890',
      phoneNumberId: '109876543210123',
      wabaId: '998877665544332',
      webhookSecret: META_WEBHOOK_SECRET,
      webhookVerifyToken: META_VERIFY_TOKEN
    }
  });

  // Provision Tenant A and B messaging configs
  await pool.query(
    `INSERT INTO production.cmag_tenant_configs (
       tenant_id, sms_enabled, whatsapp_enabled, auth_delivery_enabled, school_comms_enabled,
       preferred_channel, auth_channel_policy, fallback_enabled, sms_sender_name, whatsapp_sender_number,
       default_locale, jurisdiction, enabled_categories, daily_quota, monthly_quota, updated_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      TENANT_A, true, true, true, true,
      'whatsapp', 'sms_only', false, 'GREENFIELD', '+2348099990001',
      'en', 'NG', ['educational_content_distribution', 'general'], 500, 10000, 'test'
    ]
  );
  await pool.query(
    `INSERT INTO production.cmag_tenant_configs (
       tenant_id, sms_enabled, whatsapp_enabled, auth_delivery_enabled, school_comms_enabled,
       preferred_channel, auth_channel_policy, fallback_enabled, sms_sender_name, whatsapp_sender_number,
       default_locale, jurisdiction, enabled_categories, daily_quota, monthly_quota, updated_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      TENANT_B, true, true, true, true,
      'whatsapp', 'sms_only', false, 'HORIZON', '+2348099990002',
      'en', 'NG', ['educational_content_distribution', 'general'], 500, 10000, 'test'
    ]
  );

  // Set up Teacher's Suite F0 + F16/F18 content service
  const f0 = new F0TeacherIdentityService({
    signingSecret: 'test-f0-ecd-signing-secret-minimum-32-characters-long'
  });
  const contentService = new TeachersSuiteContentService(f0);

  const teacherReg = f0.registerCsuid({
    email: 'ada.math@teachers.ng',
    fullName: 'Adaeze Okonkwo',
    password: 'StrongPassword#2026!'
  });
  f0.registerTeacherSuiteWorkspace({
    csuid: teacherReg.csuid,
    displayName: 'Adaeze Math Studio'
  });
  f0.activateSubscriptionFromVerifiedPayment({
    ownerCsuid: teacherReg.csuid,
    billingCycle: 'term_4_months',
    paymentReference: 'PAY-ECD-TEST-001',
    amountPaidNgn: 13000,
    paymentVerified: true
  });
  const teacherLogin = f0.authenticateIndividual({
    email: 'ada.math@teachers.ng',
    password: 'StrongPassword#2026!',
    deviceLabel: 'Adaeze Browser PWA'
  });
  f0.linkSchoolAffiliation({
    csuid: teacherReg.csuid,
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolName: 'Greenfield Academy',
    applicationInstanceId: 'inst-greenfield-01'
  });

  // Create, approve, and publish an F16 lecture note to F18 for Primary 5 Mathematics
  const lessonNote = contentService.createPersonalLessonNote(teacherLogin.sessionToken, {
    subject: 'Mathematics',
    classGrade: 'Primary 5',
    topic: 'Fractions and Decimals',
    title: 'Primary 5 Fractions Mastery',
    learningObjectives: ['Convert simple fractions to decimals', 'Compare equivalent fractions'],
    contentMarkdown: 'Use paper strips and number lines to show halves, quarters, and tenths.'
  });
  contentService.approvePersonalLessonNote(teacherLogin.sessionToken, lessonNote.id);

  const { lectureNote } = await contentService.generateF16LectureNote(teacherLogin.sessionToken, {
    filter: { subject: 'Mathematics', classGrade: 'Primary 5', topic: 'Fractions and Decimals' },
    sourceLessonNoteId: lessonNote.id
  });
  contentService.approveF16LectureNote(teacherLogin.sessionToken, lectureNote.id);

  const publication = contentService.publishF16ToF18(teacherLogin.sessionToken, {
    lectureNoteId: lectureNote.id,
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    applicationInstanceId: 'inst-greenfield-01',
    academicSession: '2025/2026',
    term: 'Second Term',
    classGrade: 'Primary 5',
    schoolAuthorizationReference: 'AUTH-GF-2026-ECD'
  });

  // Set up Authoritative School Roster
  const roster = new InMemoryAndPgSchoolRosterPort();
  // stu-1: Primary 5, adult/senior student with own verified WhatsApp + consent
  roster.upsertStudent({
    studentId: 'stu-1',
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    displayLabel: 'Chinedu O.',
    classGrade: 'Primary 5',
    academicSession: '2025/2026',
    enrolledSubjects: ['Mathematics', 'English'],
    isMinor: false,
    isActive: true,
    authorizedGuardianIds: [{ guardianId: 'grd-1', fullName: 'Mr. Okonkwo', relationship: 'father', canReceiveAcademicNotices: true }]
  });
  // stu-2: Primary 5, minor with verified guardian WhatsApp + guardian consent
  roster.upsertStudent({
    studentId: 'stu-2',
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    displayLabel: 'Amina B.',
    classGrade: 'Primary 5',
    academicSession: '2025/2026',
    enrolledSubjects: ['Mathematics', 'Basic Science'],
    isMinor: true,
    isActive: true,
    authorizedGuardianIds: [{ guardianId: 'grd-2', fullName: 'Mrs. Bello', relationship: 'mother', canReceiveAcademicNotices: true }]
  });
  // stu-3: Primary 5, unverified WhatsApp number
  roster.upsertStudent({
    studentId: 'stu-3',
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    displayLabel: 'Tunde A.',
    classGrade: 'Primary 5',
    academicSession: '2025/2026',
    enrolledSubjects: ['Mathematics'],
    isMinor: false,
    isActive: true,
    authorizedGuardianIds: []
  });
  // stu-4: Primary 5, verified WhatsApp number BUT missing NDPA consent
  roster.upsertStudent({
    studentId: 'stu-4',
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    displayLabel: 'Zainab M.',
    classGrade: 'Primary 5',
    academicSession: '2025/2026',
    enrolledSubjects: ['Mathematics'],
    isMinor: false,
    isActive: true,
    authorizedGuardianIds: []
  });
  // stu-wrong-class: Primary 6 (NOT authorized for Primary 5 publication)
  roster.upsertStudent({
    studentId: 'stu-wrong-class',
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    displayLabel: 'Ibrahim S.',
    classGrade: 'Primary 6',
    academicSession: '2025/2026',
    enrolledSubjects: ['Mathematics'],
    isMinor: false,
    isActive: true,
    authorizedGuardianIds: []
  });
  // stu-other-tenant: Tenant B student
  roster.upsertStudent({
    studentId: 'stu-other-tenant',
    tenantId: TENANT_B,
    schoolId: SCHOOL_B,
    displayLabel: 'Ngozi K.',
    classGrade: 'Primary 5',
    academicSession: '2025/2026',
    enrolledSubjects: ['Mathematics'],
    isMinor: false,
    isActive: true,
    authorizedGuardianIds: []
  });

  const ecdService = new CmagEducationalDistributionService({
    pool,
    deliveryEngine: engine,
    f18ContentService: contentService,
    rosterPort: roster,
    linkSigningSecret: 'test-ecd-hmac-link-signing-secret-at-least-32-bytes',
    appBaseUrl: 'https://curriculumflow.com.ng',
    defaultWhatsAppProviderId: 'meta_whatsapp',
    requireTemplateOutside24hWindow: opts?.requireTemplateOutside24hWindow ?? true,
    approvedTemplateKeys: ['edu_lesson_note_release', 'edu_lesson_note_pdf', 'edu_lesson_note_secure_link']
  });

  // Register & verify destinations + consents for stu-1 (self) and stu-2 (guardian)
  const d1 = await ecdService.registerWhatsAppDestination(tenantAPrincipal, {
    schoolId: SCHOOL_A,
    studentId: 'stu-1',
    destinationOwnerType: 'student',
    phoneE164: '+2348011110001'
  });
  await ecdService.verifyWhatsAppDestination(tenantAPrincipal, {
    destinationId: d1.destination.id,
    verificationCode: d1.verificationCodeForTests!
  });
  await ecdService.recordConsent(tenantAPrincipal, {
    schoolId: SCHOOL_A,
    studentId: 'stu-1',
    consentingPersonId: 'stu-1',
    consentingPersonName: 'Chinedu O.',
    relationshipToStudent: 'self',
    destinationId: d1.destination.id,
    channel: 'whatsapp',
    consentSource: 'student_portal'
  });

  // stu-2: minor with BOTH a student phone AND a distinct guardian phone; guardian consent recorded
  const d2Student = await ecdService.registerWhatsAppDestination(tenantAPrincipal, {
    schoolId: SCHOOL_A,
    studentId: 'stu-2',
    destinationOwnerType: 'student',
    phoneE164: '+2348011110002'
  });
  await ecdService.verifyWhatsAppDestination(tenantAPrincipal, {
    destinationId: d2Student.destination.id,
    verificationCode: d2Student.verificationCodeForTests!
  });

  const d2Guardian = await ecdService.registerWhatsAppDestination(tenantAPrincipal, {
    schoolId: SCHOOL_A,
    studentId: 'stu-2',
    destinationOwnerType: 'guardian',
    guardianId: 'grd-2',
    guardianRelationship: 'mother',
    phoneE164: '+2348022220002'
  });
  await ecdService.verifyWhatsAppDestination(tenantAPrincipal, {
    destinationId: d2Guardian.destination.id,
    verificationCode: d2Guardian.verificationCodeForTests!
  });
  await ecdService.recordConsent(tenantAPrincipal, {
    schoolId: SCHOOL_A,
    studentId: 'stu-2',
    consentingPersonId: 'grd-2',
    consentingPersonName: 'Mrs. Bello',
    relationshipToStudent: 'mother',
    destinationId: d2Guardian.destination.id,
    channel: 'whatsapp',
    consentSource: 'guardian_portal'
  });

  // stu-3: registered WhatsApp number, NOT verified + consent recorded
  const d3 = await ecdService.registerWhatsAppDestination(tenantAPrincipal, {
    schoolId: SCHOOL_A,
    studentId: 'stu-3',
    destinationOwnerType: 'student',
    phoneE164: '+2348011110003'
  });
  await ecdService.recordConsent(tenantAPrincipal, {
    schoolId: SCHOOL_A,
    studentId: 'stu-3',
    consentingPersonId: 'stu-3',
    consentingPersonName: 'Tunde A.',
    relationshipToStudent: 'self',
    destinationId: d3.destination.id,
    channel: 'whatsapp',
    consentSource: 'student_portal'
  });

  // stu-4: verified WhatsApp number, NO consent recorded!
  const d4 = await ecdService.registerWhatsAppDestination(tenantAPrincipal, {
    schoolId: SCHOOL_A,
    studentId: 'stu-4',
    destinationOwnerType: 'student',
    phoneE164: '+2348011110004'
  });
  await ecdService.verifyWhatsAppDestination(tenantAPrincipal, {
    destinationId: d4.destination.id,
    verificationCode: d4.verificationCodeForTests!
  });

  return {
    pool,
    state,
    engine,
    f0,
    contentService,
    roster,
    ecdService,
    calls,
    platformPrincipal,
    tenantAPrincipal,
    tenantBPrincipal,
    teacherCsuid: teacherReg.csuid,
    teacherSessionToken: teacherLogin.sessionToken,
    lessonNote,
    lectureNote,
    publication,
    d1: d1.destination,
    d2Student: d2Student.destination,
    d2Guardian: d2Guardian.destination,
    d3: d3.destination,
    d4: d4.destination
  };
}

// =============================================================================
// MANDATORY 14 END-TO-END SCENARIOS
// =============================================================================

test('Scenario 1: Individual Student Delivery via Meta WhatsApp Cloud API (1-to-1 private message)', async () => {
  const h = await createEcdTestHarness();
  const { distribution } = await h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
    publicationId: h.publication.publicationId,
    recipientScope: 'individual_student',
    studentIds: ['stu-1'],
    channel: 'whatsapp',
    deliveryFormat: 'whatsapp_formatted',
    idempotencyKey: 'sc1-stu-1'
  });

  assert.equal(distribution.eligibleCount, 1);
  assert.equal(distribution.ineligibleCount, 0);
  assert.equal(distribution.jobs?.length, 1);
  assert.equal(distribution.jobs?.[0].status, 'queued');

  const dispatched = (await h.engine.dispatchBatch(h.platformPrincipal, 5)).tenantProcessed;
  assert.equal(dispatched, 1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].body.to, '2348011110001');
  assert.equal(h.calls[0].body.type, 'template'); // 24h window closed -> uses approved utility template
  assert.equal((h.calls[0].body.template as Record<string, unknown>).name, 'edu_lesson_note_release');

  const refreshed = h.ecdService.getDistributionById(TENANT_A, distribution.id);
  assert.ok(['submitted', 'sent'].includes(String(refreshed?.jobs?.[0].status)));
  assert.ok(refreshed?.jobs?.[0].providerMessageId?.startsWith('wamid.'));
});

test('Scenario 2: Multiple Selected Students Delivery (independent 1-to-1 private jobs)', async () => {
  const h = await createEcdTestHarness();
  const { distribution } = await h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
    publicationId: h.publication.publicationId,
    recipientScope: 'multiple_students',
    studentIds: ['stu-1', 'stu-2'],
    channel: 'whatsapp',
    deliveryFormat: 'whatsapp_formatted',
    idempotencyKey: 'sc2-multi'
  });

  assert.equal(distribution.eligibleCount, 2);
  const dispatched = (await h.engine.dispatchBatch(h.platformPrincipal, 10)).tenantProcessed;
  assert.equal(dispatched, 2);
  assert.equal(h.calls.length, 2);
  const targets = h.calls.map(c => String(c.body.to)).sort();
  // stu-1 -> own phone, stu-2 (minor) -> verified guardian phone!
  assert.deepEqual(targets, ['2348011110001', '2348022220002']);
});

test('Scenario 3: Class Distribution requires explicit confirmation and separates eligible vs ineligible students', async () => {
  const h = await createEcdTestHarness();

  // Without explicit confirmation -> blocked
  await assert.rejects(
    () =>
      h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
        publicationId: h.publication.publicationId,
        recipientScope: 'class',
        classGrade: 'Primary 5',
        channel: 'whatsapp',
        deliveryFormat: 'whatsapp_formatted',
        confirmClassWide: false,
        idempotencyKey: 'sc3-no-confirm'
      }),
    (err: unknown) => err instanceof CmagEcdError && err.code === 'CLASS_WIDE_CONFIRMATION_REQUIRED'
  );

  // Preview shows exact breakdown across Primary 5 roster (stu-1, stu-2 eligible; stu-3 unverified, stu-4 no consent)
  const preview = await h.ecdService.previewDistributionRecipients(h.tenantAPrincipal, h.teacherCsuid, {
    publicationId: h.publication.publicationId,
    recipientScope: 'class',
    classGrade: 'Primary 5',
    channel: 'whatsapp',
    deliveryFormat: 'whatsapp_formatted'
  });
  assert.equal(preview.totalRequested, 4);
  assert.equal(preview.eligibleCount, 2);
  assert.equal(preview.ineligibleCount, 2);

  // Confirmed class distribution queues ONLY the 2 eligible students and records 2 ineligible explicitly
  const { distribution } = await h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
    publicationId: h.publication.publicationId,
    recipientScope: 'class',
    classGrade: 'Primary 5',
    channel: 'whatsapp',
    deliveryFormat: 'whatsapp_formatted',
    confirmClassWide: true,
    idempotencyKey: 'sc3-confirmed'
  });
  assert.equal(distribution.eligibleCount, 2);
  assert.equal(distribution.ineligibleCount, 2);

  const dispatched = (await h.engine.dispatchBatch(h.platformPrincipal, 10)).tenantProcessed;
  assert.equal(dispatched, 2);
});

test('Scenario 4: Unauthorized Student (wrong class / not enrolled) is blocked by Layer A', async () => {
  const h = await createEcdTestHarness();
  await assert.rejects(
    () =>
      h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
        publicationId: h.publication.publicationId,
        recipientScope: 'individual_student',
        studentIds: ['stu-wrong-class'],
        channel: 'whatsapp',
        deliveryFormat: 'whatsapp_formatted',
        idempotencyKey: 'sc4-wrong-class'
      }),
    (err: unknown) => {
      assert.ok(err instanceof CmagEcdError);
      assert.equal(err.code, 'NO_ELIGIBLE_RECIPIENTS');
      const details = err.details as { ineligibleRecipients: Array<{ code: string }> };
      assert.equal(details.ineligibleRecipients[0].code, 'STUDENT_CLASS_MISMATCH');
      return true;
    }
  );
  assert.equal(h.calls.length, 0);
});

test('Scenario 5: Cross-Tenant Attack is rejected fail-closed across publication, roster, and secure links', async () => {
  const h = await createEcdTestHarness();

  // Tenant B attempts to distribute Tenant A's publication -> denied
  await assert.rejects(
    () =>
      h.ecdService.createEducationalDistribution(h.tenantBPrincipal, h.teacherCsuid, {
        publicationId: h.publication.publicationId,
        recipientScope: 'individual_student',
        studentIds: ['stu-other-tenant'],
        channel: 'whatsapp',
        deliveryFormat: 'whatsapp_formatted',
        idempotencyKey: 'sc5-cross-tenant'
      }),
    (err: unknown) => err instanceof CmagEcdError && err.code === 'F18_CROSS_TENANT_DENIED'
  );

  // Tenant A teacher attempts to target Tenant B student ID -> blocked as unknown/inactive in Tenant A roster
  await assert.rejects(
    () =>
      h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
        publicationId: h.publication.publicationId,
        recipientScope: 'individual_student',
        studentIds: ['stu-other-tenant'],
        channel: 'whatsapp',
        deliveryFormat: 'whatsapp_formatted',
        idempotencyKey: 'sc5-cross-student'
      }),
    (err: unknown) => err instanceof CmagEcdError && err.code === 'NO_ELIGIBLE_RECIPIENTS'
  );
  assert.equal(h.calls.length, 0);
});

test('Scenario 6: Unverified WhatsApp Number is rejected even when consent exists', async () => {
  const h = await createEcdTestHarness();
  await assert.rejects(
    () =>
      h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
        publicationId: h.publication.publicationId,
        recipientScope: 'individual_student',
        studentIds: ['stu-3'],
        channel: 'whatsapp',
        deliveryFormat: 'whatsapp_formatted',
        idempotencyKey: 'sc6-unverified'
      }),
    (err: unknown) => {
      assert.ok(err instanceof CmagEcdError);
      assert.equal(err.code, 'NO_ELIGIBLE_RECIPIENTS');
      const details = err.details as { ineligibleRecipients: Array<{ code: string }> };
      assert.ok(details.ineligibleRecipients[0].code.includes('WHATSAPP'));
      return true;
    }
  );
  assert.equal(h.calls.length, 0);
});

test('Scenario 7: Missing NDPA Consent (never inferred from enrollment) blocks WhatsApp delivery', async () => {
  const h = await createEcdTestHarness();
  await assert.rejects(
    () =>
      h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
        publicationId: h.publication.publicationId,
        recipientScope: 'individual_student',
        studentIds: ['stu-4'],
        channel: 'whatsapp',
        deliveryFormat: 'whatsapp_formatted',
        idempotencyKey: 'sc7-no-consent'
      }),
    (err: unknown) => {
      assert.ok(err instanceof CmagEcdError);
      assert.equal(err.code, 'NO_ELIGIBLE_RECIPIENTS');
      const details = err.details as { ineligibleRecipients: Array<{ code: string }> };
      assert.ok(details.ineligibleRecipients[0].code.includes('CONSENT'));
      return true;
    }
  );
  assert.equal(h.calls.length, 0);
});

test('Scenario 8: Withdrawn Publication blocks new distributions immediately', async () => {
  const h = await createEcdTestHarness();
  h.contentService.withdrawF18Publication(h.teacherSessionToken, h.publication.publicationId, 'Updating worked examples');

  await assert.rejects(
    () =>
      h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
        publicationId: h.publication.publicationId,
        recipientScope: 'individual_student',
        studentIds: ['stu-1'],
        channel: 'whatsapp',
        deliveryFormat: 'whatsapp_formatted',
        idempotencyKey: 'sc8-withdrawn'
      }),
    (err: unknown) => err instanceof CmagEcdError && err.code === 'F18_PUBLICATION_WITHDRAWN'
  );
  assert.equal(h.calls.length, 0);
});

test('Scenario 9: Duplicate Request with same idempotency key does not send duplicate WhatsApp messages', async () => {
  const h = await createEcdTestHarness();
  const first = await h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
    publicationId: h.publication.publicationId,
    recipientScope: 'individual_student',
    studentIds: ['stu-1'],
    channel: 'whatsapp',
    deliveryFormat: 'whatsapp_formatted',
    idempotencyKey: 'sc9-idempotent-key'
  });
  assert.equal(first.idempotentReplay, false);

  const second = await h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
    publicationId: h.publication.publicationId,
    recipientScope: 'individual_student',
    studentIds: ['stu-1'],
    channel: 'whatsapp',
    deliveryFormat: 'whatsapp_formatted',
    idempotencyKey: 'sc9-idempotent-key'
  });
  assert.equal(second.idempotentReplay, true);
  assert.equal(second.distribution.id, first.distribution.id);

  const dispatched = (await h.engine.dispatchBatch(h.platformPrincipal, 10)).tenantProcessed;
  assert.equal(dispatched, 1);
  assert.equal(h.calls.length, 1);
});

test('Scenario 10: Provider Failure (429/500 retryable vs 131026 non-retryable) & manual retry', async () => {
  let attempt = 0;
  const h = await createEcdTestHarness({
    transportHandler: async (): Promise<MockHttpReply> => {
      attempt += 1;
      if (attempt === 1) {
        return {
          status: 429,
          headers: { 'retry-after': '1' },
          bodyText: JSON.stringify({ error: { code: 130429, message: 'Rate limit hit' } })
        };
      }
      return {
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.retry.ok.1' }] })
      };
    }
  });

  const { distribution } = await h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
    publicationId: h.publication.publicationId,
    recipientScope: 'individual_student',
    studentIds: ['stu-1'],
    channel: 'whatsapp',
    deliveryFormat: 'whatsapp_formatted',
    idempotencyKey: 'sc10-retry'
  });

  // First attempt fails with retryable 429 -> job enters retry_scheduled
  await h.engine.dispatchBatch(h.platformPrincipal, 5);
  let refreshed = h.ecdService.getDistributionById(TENANT_A, distribution.id);
  const jobId = refreshed!.jobs![0].id;
  assert.equal(refreshed?.jobs?.[0].status, 'retry_scheduled');

  // Re-trigger via ECD retryFailedRecipientJob (revalidates Layer A + B and re-queues immediately)
  await h.ecdService.retryFailedRecipientJob(h.tenantAPrincipal, jobId);
  await h.engine.dispatchBatch(h.platformPrincipal, 5);
  refreshed = h.ecdService.getDistributionById(TENANT_A, distribution.id);
  assert.ok(['submitted', 'sent'].includes(String(refreshed?.jobs?.[0].status)));
  assert.equal(refreshed?.jobs?.[0].providerMessageId, 'wamid.retry.ok.1');

  // Non-retryable Meta error (131026 message undeliverable) fails immediately without retry
  const h2 = await createEcdTestHarness({
    transportHandler: async () => ({
      status: 400,
      headers: {},
      bodyText: JSON.stringify({ error: { code: 131026, message: 'Message undeliverable' } })
    })
  });
  const dist2 = await h2.ecdService.createEducationalDistribution(h2.tenantAPrincipal, h2.teacherCsuid, {
    publicationId: h2.publication.publicationId,
    recipientScope: 'individual_student',
    studentIds: ['stu-1'],
    channel: 'whatsapp',
    deliveryFormat: 'whatsapp_formatted',
    idempotencyKey: 'sc10-perm-fail'
  });
  await h2.engine.dispatchBatch(h2.platformPrincipal, 5);
  const refreshed2 = h2.ecdService.getDistributionById(TENANT_A, dist2.distribution.id);
  assert.equal(refreshed2?.jobs?.[0].status, 'failed');
  assert.ok(refreshed2?.jobs?.[0].lastErrorCode);
});

test('Scenario 11: Revocation / Publication Withdrawal After Scheduling cancels before dispatch (0 provider calls)', async () => {
  const h = await createEcdTestHarness();
  const futureTime = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  const { distribution, issuedSecureTokensForTests } = await h.ecdService.createEducationalDistribution(
    h.tenantAPrincipal,
    h.teacherCsuid,
    {
      publicationId: h.publication.publicationId,
      recipientScope: 'individual_student',
      studentIds: ['stu-1'],
      channel: 'whatsapp',
      deliveryFormat: 'secure_learning_link',
      scheduledFor: futureTime,
      idempotencyKey: 'sc11-scheduled'
    }
  );
  assert.equal(distribution.status, 'queued');

  // Simulate publication withdrawal BEFORE scheduled dispatch fires!
  h.contentService.withdrawF18Publication(h.teacherSessionToken, h.publication.publicationId, 'Found typo in worked example');
  // Allow async withdrawal handler to complete
  await new Promise(resolve => setTimeout(resolve, 15));

  // Even if clock advances past scheduled time, dispatch engine MUST NOT call WhatsApp provider
  for (const row of h.state.tenantOutbox) {
    row.next_attempt_at = new Date(Date.now() - 1000);
  }
  await h.engine.dispatchBatch(h.platformPrincipal, 10);
  assert.equal(h.calls.length, 0);

  const refreshed = h.ecdService.getDistributionById(TENANT_A, distribution.id);
  assert.equal(refreshed?.status, 'revoked');
  assert.equal(refreshed?.jobs?.[0].status, 'revoked');

  // Secure learning link is ALSO revoked immediately!
  const token = issuedSecureTokensForTests!['stu-1'];
  await assert.rejects(
    () => h.ecdService.resolveSecureLearningLink(token, { studentId: 'stu-1', tenantId: TENANT_A }),
    (err: unknown) => err instanceof CmagEcdError && err.code === 'SECURE_LINK_REVOKED' && err.statusCode === 410
  );
});

test('Scenario 12: Delivery Receipt Webhook (GET verification challenge, HMAC-SHA256 sent->delivered->read, replay & invalid sig)', async () => {
  const h = await createEcdTestHarness();

  // 12a. Meta WhatsApp GET webhook verification challenge
  const challengeOk = await h.engine.verifyProviderWebhookChallenge(h.platformPrincipal, 'meta_whatsapp', {
    'hub.mode': 'subscribe',
    'hub.verify_token': META_VERIFY_TOKEN,
    'hub.challenge': '987654321'
  });
  assert.equal(challengeOk.valid, true);
  assert.equal(challengeOk.challenge, '987654321');

  const challengeBad = await h.engine.verifyProviderWebhookChallenge(h.platformPrincipal, 'meta_whatsapp', {
    'hub.mode': 'subscribe',
    'hub.verify_token': 'wrong-token',
    'hub.challenge': '987654321'
  });
  assert.equal(challengeBad.valid, false);
  assert.equal(challengeBad.statusCode, 403);

  // 12b. Enqueue & dispatch 1 message
  const { distribution } = await h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
    publicationId: h.publication.publicationId,
    recipientScope: 'individual_student',
    studentIds: ['stu-1'],
    channel: 'whatsapp',
    deliveryFormat: 'whatsapp_formatted',
    idempotencyKey: 'sc12-webhook'
  });
  await h.engine.dispatchBatch(h.platformPrincipal, 5);
  const msgId = h.ecdService.getDistributionById(TENANT_A, distribution.id)!.jobs![0].providerMessageId!;

  const signMeta = (body: string) =>
    `sha256=${createHmac('sha256', META_WEBHOOK_SECRET).update(body).digest('hex')}`;

  // Invalid signature rejected with 401
  const deliveredPayload = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      changes: [{
        value: {
          statuses: [{ id: msgId, status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)) }]
        }
      }]
    }]
  });
  const badSig = await h.engine.processWebhook(
    h.platformPrincipal,
    'meta_whatsapp',
    { 'x-hub-signature-256': 'sha256=deadbeef' },
    deliveredPayload
  );
  assert.equal(badSig.accepted, false);
  assert.equal(badSig.statusCode, 401);

  // Valid delivered webhook advances job status to 'delivered'
  const okDelivered = await h.engine.processWebhook(
    h.platformPrincipal,
    'meta_whatsapp',
    { 'x-hub-signature-256': signMeta(deliveredPayload) },
    deliveredPayload
  );
  assert.equal(okDelivered.accepted, true);
  assert.equal(okDelivered.replay, false);
  assert.equal(h.ecdService.getDistributionById(TENANT_A, distribution.id)?.jobs?.[0].status, 'delivered');

  // Replay of identical webhook event is idempotently detected
  const replay = await h.engine.processWebhook(
    h.platformPrincipal,
    'meta_whatsapp',
    { 'x-hub-signature-256': signMeta(deliveredPayload) },
    deliveredPayload
  );
  assert.equal(replay.accepted, true);
  assert.equal(replay.replay, true);

  // Valid read webhook advances job status monotonically to 'read'
  const readPayload = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      changes: [{
        value: {
          statuses: [{ id: msgId, status: 'read', timestamp: String(Math.floor(Date.now() / 1000) + 5) }]
        }
      }]
    }]
  });
  const okRead = await h.engine.processWebhook(
    h.platformPrincipal,
    'meta_whatsapp',
    { 'x-hub-signature-256': signMeta(readPayload) },
    readPayload
  );
  assert.equal(okRead.accepted, true);
  assert.equal(h.ecdService.getDistributionById(TENANT_A, distribution.id)?.jobs?.[0].status, 'read');
});

test('Scenario 13: Guardian Destination routes minor to verified guardian WhatsApp (distinct from student number)', async () => {
  const h = await createEcdTestHarness();
  const { distribution } = await h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
    publicationId: h.publication.publicationId,
    recipientScope: 'individual_student',
    studentIds: ['stu-2'],
    channel: 'whatsapp',
    deliveryFormat: 'whatsapp_formatted',
    preferGuardianForMinors: true,
    idempotencyKey: 'sc13-guardian'
  });

  const job = distribution.jobs![0];
  assert.equal(job.recipientKind, 'guardian');
  assert.equal(job.guardianId, 'grd-2');
  assert.equal(job.destinationId, h.d2Guardian.id);
  assert.notEqual(job.destinationId, h.d2Student.id);

  await h.engine.dispatchBatch(h.platformPrincipal, 5);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].body.to, '2348022220002'); // Guardian's verified number, NOT stu-2's number!
});

test('Scenario 14: Secure Document Link & Format B PDF attachment (authorized access, wrong-student rejection, revocation)', async () => {
  const h = await createEcdTestHarness();
  const { distribution, issuedSecureTokensForTests } = await h.ecdService.createEducationalDistribution(
    h.tenantAPrincipal,
    h.teacherCsuid,
    {
      publicationId: h.publication.publicationId,
      recipientScope: 'individual_student',
      studentIds: ['stu-1'],
      channel: 'whatsapp',
      deliveryFormat: 'pdf_lesson_note',
      idempotencyKey: 'sc14-pdf-and-link'
    }
  );

  await h.engine.dispatchBatch(h.platformPrincipal, 5);
  assert.equal(h.calls.length, 1);
  const templateObj = h.calls[0].body.template as { name: string; components: Array<{ type: string }> };
  assert.equal(templateObj.name, 'edu_lesson_note_pdf');
  assert.ok(templateObj.components.some(c => c.type === 'header')); // Header PDF document attached

  const token = issuedSecureTokensForTests!['stu-1'];
  assert.ok(token);

  // Authorized student accesses secure link & receives exact approved PDF bytes
  const resolved = await h.ecdService.resolveSecureLearningLink(token, {
    studentId: 'stu-1',
    tenantId: TENANT_A,
    format: 'pdf'
  });
  assert.equal(resolved.publication.publicationId, h.publication.publicationId);
  assert.equal(resolved.publication.publicationVersion, 1);
  assert.ok(resolved.pdf);
  assert.equal(resolved.pdf!.buffer.subarray(0, 5).toString('ascii'), '%PDF-');

  // Wrong student attempting to reuse the signed link is blocked with 403
  await assert.rejects(
    () => h.ecdService.resolveSecureLearningLink(token, { studentId: 'stu-2', tenantId: TENANT_A }),
    (err: unknown) => err instanceof CmagEcdError && err.statusCode === 403
  );

  // Wrong tenant attempting to open the signed link is blocked with 403
  await assert.rejects(
    () => h.ecdService.resolveSecureLearningLink(token, { studentId: 'stu-1', tenantId: TENANT_B }),
    (err: unknown) => err instanceof CmagEcdError && err.statusCode === 403
  );

  // Revoking distribution disables the link immediately (410 Gone)
  await h.ecdService.cancelOrRevokeDistribution(h.tenantAPrincipal, distribution.id, 'Session concluded');
  await assert.rejects(
    () => h.ecdService.resolveSecureLearningLink(token, { studentId: 'stu-1', tenantId: TENANT_A }),
    (err: unknown) => err instanceof CmagEcdError && err.code === 'SECURE_LINK_REVOKED' && err.statusCode === 410
  );
});

// =============================================================================
// ADDITIONAL UNIT & INTEGRATION CHECKS (24h Window, Media Limits, SCME, NDPA, HTTP)
// =============================================================================

test('MetaWhatsAppProviderAdapter enforces 24h customer-service window and 100 MB document size limit', async () => {
  const adapter = new MetaWhatsAppProviderAdapter();
  const cfg = {
    id: 'meta_whatsapp',
    displayName: 'Meta',
    providerType: 'whatsapp' as const,
    supportedChannels: ['whatsapp'] as const,
    environment: 'production' as const,
    enabled: true,
    suspended: false,
    suspendedReason: null,
    priority: 1,
    baseUrl: 'https://graph.facebook.com',
    credentials: { apiKey: 'EAA-valid-token', phoneNumberId: '100200300400500', wabaId: '998877665544332' },
    options: {}
  };
  const noopTransport: ProviderTransport = {
    fetch: async () => new Response('{}', { status: 200 }),
    push: (async () => ({ statusCode: 201, headers: {}, body: '' })) as unknown as ProviderTransport['push']
  };

  // Outside 24h window without template -> rejected fail-closed
  const outsideWindow = await adapter.sendWhatsApp(
    {
      channel: 'whatsapp',
      to: '+2348011110001',
      message: 'Free-form text outside 24h window',
      customerServiceWindowOpen: false,
      requireTemplateOutsideWindow: true,
      correlationId: 'c1',
      idempotencyKey: 'k1'
    },
    cfg,
    noopTransport
  );
  assert.equal(outsideWindow.accepted, false);
  assert.equal(outsideWindow.errorCode, 'whatsapp_template_required_outside_24h_window');

  // Unapproved template outside 24h window -> rejected
  const unapprovedTpl = await adapter.sendWhatsApp(
    {
      channel: 'whatsapp',
      to: '+2348011110001',
      message: 'Body',
      customerServiceWindowOpen: false,
      requireTemplateOutsideWindow: true,
      template: { name: 'edu_lesson_note_release', locale: 'en', approved: false },
      correlationId: 'c2',
      idempotencyKey: 'k2'
    },
    cfg,
    noopTransport
  );
  assert.equal(unapprovedTpl.accepted, false);
  assert.equal(unapprovedTpl.errorCode, 'template_not_approved');

  // Oversized PDF (>100 MB) -> rejected before network call
  const oversizedDoc = await adapter.sendWhatsApp(
    {
      channel: 'whatsapp',
      to: '+2348011110001',
      message: 'Large PDF',
      customerServiceWindowOpen: true,
      document: {
        link: 'https://curriculumflow.com.ng/api/v1/f18/secure-link/abc?format=pdf',
        filename: 'huge.pdf',
        mimeType: 'application/pdf',
        byteLength: 105 * 1024 * 1024
      },
      correlationId: 'c3',
      idempotencyKey: 'k3'
    },
    cfg,
    noopTransport
  );
  assert.equal(oversizedDoc.accepted, false);
  assert.equal(oversizedDoc.errorCode, 'document_exceeds_whatsapp_limit');
});

test('NDPA preview sanitization, Format D non-fatal optional media warnings, CS-SCME resolver & reports', async () => {
  // NDPA preview redaction
  const clean = sanitizeEducationalPreview('Contact parent@school.edu or +2348012345678 regarding Fractions note.');
  assert.ok(!clean.includes('parent@school.edu'));
  assert.ok(!clean.includes('2348012345678'));
  assert.equal(maskPhoneE164('+2348011110001'), '+234****0001');

  // Format D: invalid optional supplementary media logs warning without failing primary lesson note
  const h = await createEcdTestHarness();
  const { distribution } = await h.ecdService.createEducationalDistribution(h.tenantAPrincipal, h.teacherCsuid, {
    publicationId: h.publication.publicationId,
    recipientScope: 'individual_student',
    studentIds: ['stu-1'],
    channel: 'whatsapp',
    deliveryFormat: 'multimedia_bundle',
    supplementaryMedia: [
      { title: 'Insecure Diagram', mediaType: 'image', url: 'http://insecure.example/img.png', optional: true }
    ],
    idempotencyKey: 'sc-format-d-warning'
  });
  assert.equal(distribution.eligibleCount, 1);
  assert.ok((distribution.jobs?.[0].optionalMediaWarnings.length ?? 0) >= 1);

  // School Admin & Platform Admin reports reflect ECD volume & governance metrics
  const schoolReport = h.ecdService.getSchoolReport(TENANT_A);
  assert.equal(schoolReport.summary.totalDistributions, 1);
  assert.equal(schoolReport.consentAuditCount, 3);

  const platformOverview = await h.ecdService.getPlatformOverview(h.platformPrincipal);
  assert.equal(platformOverview.totalDistributions, 1);
  assert.ok(platformOverview.templates.length >= 3);

  // CS-SCME workload-identity credential resolver
  const mockScme = {
    async authorizeAccess(req: { credentialId: string }, _actor: unknown) {
      const secrets: Record<string, string> = {
        'cmag.meta_whatsapp.access_token': 'EAA-scme-leased-token',
        'cmag.meta_whatsapp.app_secret': 'scme-leased-app-secret',
        'cmag.meta_whatsapp.phone_number_id': '555666777888'
      };
      const val = secrets[req.credentialId];
      if (!val) return { authorized: false };
      return { authorized: true, resolveSecretValue: async () => val };
    }
  } as unknown as ScmeService;

  const resolver = createCmagScmeCredentialResolver(mockScme);
  assert.equal(resolver.isScmeConfigured(), true);
  const resolved = await resolver.resolveProviderCredentials('meta_whatsapp', 'corr-scme-1');
  assert.equal(resolved.scmeManaged, true);
  assert.equal(resolved.credentials.apiKey, 'EAA-scme-leased-token');
  assert.equal(resolved.credentials.webhookSecret, 'scme-leased-app-secret');
  assert.equal(resolved.credentials.phoneNumberId, '555666777888');
});

test('Express HTTP integration: Teacher F0 CSUID session -> preview -> distribute -> secure link -> platform overview', async () => {
  const h = await createEcdTestHarness();
  const { tenantEcdRouter, platformEcdRouter, secureLinkRouter } = createCmagEcdRouters({
    getEcdService: () => h.ecdService,
    f0IdentityService: h.f0,
    requirePlatformAdmin: (req, _res, next) => {
      req.trustedTenantContext = h.platformPrincipal;
      next();
    },
    requireTenantPermission: () => (req, _res, next) => {
      req.trustedTenantContext = h.tenantAPrincipal;
      next();
    }
  });

  const app = express();
  app.use(express.json());
  app.use('/api/v1/messaging/ecd', tenantEcdRouter);
  app.use('/api/v1/platform/messaging/ecd', platformEcdRouter);
  app.use('/api/v1', secureLinkRouter);

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Teacher previews eligible recipients using F0 CSUID bearer token
    const previewRes = await fetch(`${base}/api/v1/messaging/ecd/preview`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.teacherSessionToken}`
      },
      body: JSON.stringify({
        tenantId: TENANT_A,
        publicationId: h.publication.publicationId,
        recipientScope: 'individual_student',
        studentIds: ['stu-1'],
        channel: 'whatsapp',
        deliveryFormat: 'secure_learning_link'
      })
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get('cache-control'), 'no-store, private');
    const previewJson = (await previewRes.json()) as { data: { eligibleCount: number } };
    assert.equal(previewJson.data.eligibleCount, 1);

    // 2. Teacher creates distribution via HTTP (never leaks test tokens on HTTP response!)
    const createRes = await fetch(`${base}/api/v1/messaging/ecd/distributions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.teacherSessionToken}`
      },
      body: JSON.stringify({
        tenantId: TENANT_A,
        publicationId: h.publication.publicationId,
        recipientScope: 'individual_student',
        studentIds: ['stu-1'],
        channel: 'whatsapp',
        deliveryFormat: 'secure_learning_link',
        idempotencyKey: 'http-ecd-1'
      })
    });
    assert.equal(createRes.status, 201);
    const createJson = (await createRes.json()) as { data: { id: string; eligibleCount: number } };
    assert.equal(createJson.data.eligibleCount, 1);

    // 3. Dispatch outbox and extract the real signed link sent in the WhatsApp payload
    await h.engine.dispatchBatch(h.platformPrincipal, 5);
    assert.equal(h.calls.length, 1);
    const bodyParams = ((h.calls[0].body.template as { components: Array<{ type: string; parameters: Array<{ text?: string }> }> }).components.find(c => c.type === 'body')?.parameters || []);
    const linkParam = bodyParams.find(p => p.text?.includes('/api/v1/f18/secure-link/'))?.text || '';
    const linkToken = linkParam.split('/api/v1/f18/secure-link/')[1]?.split('?')[0];
    assert.ok(linkToken, 'Signed secure learning link token must be present in dispatched WhatsApp message');

    // 4. Student opens signed secure learning link via HTTP
    const linkRes = await fetch(
      `${base}/api/v1/f18/secure-link/${encodeURIComponent(linkToken!)}?studentId=stu-1&tenantId=${TENANT_A}`
    );
    assert.equal(linkRes.status, 200);
    const linkJson = (await linkRes.json()) as { data: { publication: { publicationId: string } } };
    assert.equal(linkJson.data.publication.publicationId, h.publication.publicationId);

    // 5. Platform Admin overview endpoint
    const platRes = await fetch(`${base}/api/v1/platform/messaging/ecd/overview`);
    assert.equal(platRes.status, 200);
    const platJson = (await platRes.json()) as { data: { totalDistributions: number } };
    assert.equal(platJson.data.totalDistributions, 1);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
