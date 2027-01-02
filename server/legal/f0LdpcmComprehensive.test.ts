/**
 * Comprehensive Verification Suite for Curriculum Server F0 Upgrade — F0-LDPCM
 * (Unified Legal Documentation, Data Privacy, User Agreements and Consent Management)
 *
 * Verifies all Section 18 mandatory acceptance criteria across:
 *  - Domain A: Curriculum Server Platform (21 documents)
 *  - Domain B: Provisioned School Instances (23 documents)
 *  - Domain C: Independent Teachers Suite (18 documents)
 *  - End-to-end Express HTTP routes (`/api/v1/legal/*` & `/api/v1/teachers-suite/auth/register`)
 *  - PostgreSQL RLS repositories (parameterized queries & transaction context)
 *  - Migration 120 + Teachers Suite Migration 003 SQL invariants
 *  - PDF 1.4 binary generation & XSS-safe archival HTML
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';

import type { SchoolProvisioningRequest } from '../../packages/shared-types/src/apiContracts';
import type { SchoolLegalCustomizationInput } from '../../packages/shared-types/src/legalPrivacyConsent';
import { defaultJurisdictionRegistry } from './jurisdictionRegistry';
import { defaultLegalTemplateRegistry } from './legalTemplateRegistry';
import {
  analyzeTemplateChangeImpact,
  generateLegalDocumentFromTemplate,
  renderLegalDocumentPdf,
  renderLegalDocumentSafeHtml
} from './documentGenerator';
import {
  InMemoryPlatformLegalRepository,
  InMemorySchoolInstanceLegalRepository,
  InMemoryTeachersSuiteLegalRepository,
  LegalRepositoryError,
  PostgresPlatformLegalRepository,
  PostgresSchoolInstanceLegalRepository,
  PostgresTeachersSuiteLegalRepository
} from './legalRepository';
import {
  createUnifiedLegalPrivacyRuntime,
  LegalDomainError,
  type GuardianAuthorityVerifierPort
} from './legalDomainAdapters';
import { provisionSchoolLegalPackageHook } from './schoolProvisioningLegalHook';
import { createUnifiedLegalRouter } from './legalRoutes';
import {
  createTeachersSuiteRouter,
  createTeachersSuiteRuntime
} from '../teachersSuite/teachersSuiteRoutes';
import type { DatabasePool, DatabaseClient } from '../db/postgres';

// ---------------------------------------------------------------------------
// Test Helpers
// ---------------------------------------------------------------------------

async function startTestServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  return new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((res, rej) => server.close(err => (err ? rej(err) : res())))
      });
    });
  });
}

function createFakePgPool() {
  const executedQueries: Array<{ text: string; params: unknown[] | undefined }> = [];
  const client: DatabaseClient = {
    async query(text: string, params?: unknown[]) {
      executedQueries.push({ text, params });
      return { rows: [], rowCount: 0 } as never;
    },
    release() {
      // no-op
    }
  };
  const pool: DatabasePool = {
    async connect() {
      return client;
    },
    async query(text: string, params?: unknown[]) {
      executedQueries.push({ text, params });
      return { rows: [], rowCount: 0 } as never;
    },
    async end() {
      // no-op
    }
  } as unknown as DatabasePool;
  return { pool, executedQueries };
}

function buildCompleteSchoolCustomization(overrides?: Partial<SchoolLegalCustomizationInput>): SchoolLegalCustomizationInput {
  const schoolId = overrides?.schoolId ?? 'sch_alpha_001';
  const tenantId = overrides?.tenantId ?? 'ten_alpha_001';
  return {
    tenantId,
    schoolId,
    applicationInstanceId: overrides?.applicationInstanceId ?? `inst_${schoolId}`,
    registeredSchoolName: overrides?.registeredSchoolName ?? 'Alpha International Academy Ltd',
    tradingOrOperatingName: overrides?.tradingOrOperatingName ?? 'Alpha Academy',
    legalEntityName: overrides?.legalEntityName ?? 'Alpha International Academy Limited',
    cacRegistrationNumber: overrides?.cacRegistrationNumber ?? 'RC-1029384',
    educationalAuthorisationDetails: overrides?.educationalAuthorisationDetails ?? 'FCT Education Secretariat Reg #FCT-8841',
    schoolAddress: overrides?.schoolAddress ?? '14 Unity Crescent, Maitama, Abuja, Nigeria',
    country: overrides?.country ?? 'Nigeria',
    stateProvince: overrides?.stateProvince ?? 'FCT Abuja',
    jurisdictionCode: overrides?.jurisdictionCode ?? 'NG',
    schoolClassification: overrides?.schoolClassification ?? 'Private Secondary & Primary School',
    governanceStructure: overrides?.governanceStructure ?? 'Board of Governors & Proprietor',
    authorisedRepresentativeName: overrides?.authorisedRepresentativeName ?? 'Dr. Grace Adeyemi',
    authorisedRepresentativeRole: overrides?.authorisedRepresentativeRole ?? 'Principal',
    officialContactEmail: overrides?.officialContactEmail ?? 'info@alphaacademy.edu.ng',
    officialTelephone: overrides?.officialTelephone ?? '+2348091112222',
    dpoOrPrivacyContactEmail: overrides?.dpoOrPrivacyContactEmail ?? 'dpo@alphaacademy.edu.ng',
    configuredEducationalServices: ['academic_suite', 'administrative_suite', 'communication_suite'],
    enabledFeatures: ['messaging_sms_whatsapp', 'biometrics_attendance', 'ai_assisted_learning'],
    language: 'en',
    includeOptionalConsentForms: true,
    ...overrides
  };
}

function createHeaderBasedAuthMiddleware() {
  const activeMembership: express.RequestHandler = (req, res, next) => {
    const tenantId = req.header('x-test-tenant-id');
    const schoolId = req.header('x-test-school-id');
    const userId = req.header('x-test-user-id');
    const role = req.header('x-test-role');
    if (!tenantId || !userId || !role) {
      res.status(401).json({ success: false, code: 'UNAUTHORIZED', error: 'Missing verified school session.' });
      return;
    }
    (req as unknown as Record<string, unknown>).authorizedPrincipal = {
      tenantId,
      schoolId: schoolId || tenantId,
      userId,
      csuid: userId,
      role
    };
    next();
  };

  const platformAdministrator: express.RequestHandler = (req, res, next) => {
    const adminId = req.header('x-test-platform-admin');
    if (!adminId) {
      res.status(403).json({ success: false, code: 'PLATFORM_ADMIN_REQUIRED', error: 'Platform admin required.' });
      return;
    }
    (req as unknown as Record<string, unknown>).platformPrincipal = {
      actorId: adminId,
      actorRole: 'super_admin'
    };
    next();
  };

  return { activeMembership, platformAdministrator };
}

// ===========================================================================
// 1. Domain Catalog Counts & Platform vs School Controller Separation
// ===========================================================================

test('Domain A (21), Domain B (23), and Domain C (18) template catalogs are complete and strictly separated', async () => {
  const platformTemplates = defaultLegalTemplateRegistry.listTemplates({ domain: 'platform' });
  const schoolTemplates = defaultLegalTemplateRegistry.listTemplates({ domain: 'school_instance' });
  const tsTemplates = defaultLegalTemplateRegistry.listTemplates({ domain: 'teachers_suite' });

  assert.equal(platformTemplates.length, 21, 'Domain A must define 21 platform documents (15 general + 6 commercial)');
  assert.equal(schoolTemplates.length, 23, 'Domain B must define 23 school documents (16 core + 7 conditional/optional)');
  assert.equal(tsTemplates.length, 18, 'Domain C must define 18 Teachers Suite documents (14 core + TRCN + 3 optional)');

  // Verify no documentType leaks across domains
  const platformTypes = new Set(platformTemplates.map(t => t.documentType));
  const schoolTypes = new Set(schoolTemplates.map(t => t.documentType));
  const tsTypes = new Set(tsTemplates.map(t => t.documentType));

  for (const t of platformTypes) {
    assert.equal(schoolTypes.has(t), false, `Platform type ${t} must not exist in school domain`);
    assert.equal(tsTypes.has(t), false, `Platform type ${t} must not exist in teachers_suite domain`);
  }
  for (const t of schoolTypes) {
    assert.equal(tsTypes.has(t), false, `School type ${t} must not exist in teachers_suite domain`);
  }

  // Verify controller/processor distinction in bootstrapped platform docs
  const runtime = createUnifiedLegalPrivacyRuntime();
  await runtime.platformAdapter.bootstrapBaselinePlatformPackage({
    jurisdictionCode: 'NG',
    publishImmediately: true,
    approvedByActorId: 'legal_officer_1'
  });
  const publishedPlatform = await runtime.platformAdapter.listPublishedDocuments();
  assert.equal(publishedPlatform.length, 21);

  const platformPrivacy = publishedPlatform.find(d => d.documentType === 'platform_privacy_policy');
  assert.ok(platformPrivacy, 'Platform Privacy Policy must exist');
  assert.match(platformPrivacy.controllerRoleDescription, /Data Controller/i);
  assert.match(platformPrivacy.controllerRoleDescription, /independent Data Controller/i);
  const platformDpa = publishedPlatform.find(d => d.documentType === 'platform_data_processing_agreement');
  assert.ok(platformDpa, 'Platform DPA must exist');
  assert.match(platformDpa.controllerRoleDescription, /Data Processor/i);
});

// ===========================================================================
// 2. Provisioned School Automatic Customization & Non-Fabrication Invariants
// ===========================================================================

test('School provisioning hook customizes school documents without fabricating missing fields or blocking provisioning', async () => {
  const runtime = createUnifiedLegalPrivacyRuntime();

  // Case A: Complete verified school registration input via provisioning hook
  const completeRequest = {
    school: {
      name: 'Alpha International Academy Ltd',
      displayName: 'Alpha Academy',
      schoolType: 'Private Secondary',
      physicalAddress: '14 Unity Crescent, Maitama',
      city: 'Abuja',
      stateProvince: 'FCT',
      country: 'Nigeria',
      officialContactEmail: 'info@alphaacademy.edu.ng',
      telephone: '+2348091112222',
      principalName: 'Dr. Grace Adeyemi'
    },
    administrator: {
      fullName: 'Dr. Grace Adeyemi',
      email: 'principal@alphaacademy.edu.ng'
    },
    selectedSuites: ['academic_suite', 'administrative_suite'],
    enabledFeatures: ['messaging_sms_whatsapp'],
    configuration: { language: 'en' },
    legalProfile: {
      legalEntityName: 'Alpha International Academy Limited',
      cacRegistrationNumber: 'RC-1029384',
      dpoOrPrivacyContactEmail: 'dpo@alphaacademy.edu.ng',
      jurisdictionCode: 'NG'
    }
  } as unknown as SchoolProvisioningRequest & { legalProfile: Record<string, string> };

  const hookResult = await provisionSchoolLegalPackageHook(runtime.schoolAdapter, {
    request: completeRequest,
    confirmation: {
      tenantId: 'ten_alpha_001',
      schoolId: 'sch_alpha_001',
      instanceId: 'inst_alpha_001'
    },
    actor: { actorId: 'provisioning_pipeline', actorRole: 'system_provisioning', isSchoolLegalAdmin: true }
  });

  assert.equal(hookResult.documents.length, 23);
  assert.equal(hookResult.readiness.infrastructureProvisioningBlocked, false);
  assert.equal(hookResult.readiness.legalComplianceCertified, false, 'Automated generation must NEVER certify legal compliance');
  assert.equal(hookResult.readiness.missingRequiredInstitutionalFields.length, 0);
  assert.equal(hookResult.readiness.readinessStatus, 'generated_pending_institutional_review');

  // All freshly generated school documents MUST start as pending_legal_review (never auto-published as legally approved)
  const adminDocs = await runtime.schoolAdapter.listAllSchoolDocumentsForAdmin(
    { tenantId: 'ten_alpha_001', schoolId: 'sch_alpha_001' },
    { actorId: 'principal_1', actorRole: 'principal', isSchoolLegalAdmin: true }
  );
  assert.equal(adminDocs.length, 23);
  for (const doc of adminDocs) {
    assert.equal(doc.status, 'pending_legal_review');
    assert.equal(doc.approvalMetadata.legalComplianceCertified, false);
    assert.match(doc.ownerEntityName, /Alpha International Academy/);
  }

  // Case B: Incomplete school input (missing officialContactEmail, schoolAddress, legalEntityName)
  const incompleteRequest = {
    school: {
      name: 'Horizon Community School',
      displayName: 'Horizon School',
      schoolType: 'Primary School',
      physicalAddress: '',
      city: '',
      stateProvince: '',
      country: 'Nigeria',
      officialContactEmail: '',
      telephone: ''
    },
    administrator: {
      fullName: 'Mrs. Bello',
      email: 'admin@horizon.edu.ng'
    }
  } as unknown as SchoolProvisioningRequest;

  const incompleteHook = await provisionSchoolLegalPackageHook(runtime.schoolAdapter, {
    request: incompleteRequest,
    confirmation: {
      tenantId: 'ten_incomplete_002',
      schoolId: 'sch_incomplete_002',
      instanceId: 'inst_incomplete_002'
    },
    actor: { actorId: 'provisioning_pipeline', actorRole: 'system_provisioning', isSchoolLegalAdmin: true }
  });

  assert.equal(incompleteHook.readiness.infrastructureProvisioningBlocked, false, 'Missing legal details must NOT block provisioning');
  assert.equal(incompleteHook.readiness.legalComplianceCertified, false);
  assert.equal(incompleteHook.readiness.readinessStatus, 'incomplete_institutional_profile');
  assert.ok(incompleteHook.readiness.missingRequiredInstitutionalFields.length > 0, 'Missing institutional fields must be explicitly flagged');
  assert.ok(incompleteHook.readiness.missingRequiredInstitutionalFields.includes('officialContactEmail'));

  const termsDoc = incompleteHook.documents.find(d => d.documentType === 'school_terms_of_use')!;
  const fullText = termsDoc.sections.map(s => s.paragraphs.join(' ')).join('\n');
  assert.match(fullText, /\[PENDING INSTITUTIONAL COMPLETION:/, 'Missing fields must render explicit pending marker, never fabricated contact info');
  assert.doesNotMatch(fullText, /fake@|placeholder@example\.com|123 Main St/i);

  // Attempting to publish an unapproved or incomplete school document MUST be rejected
  await assert.rejects(
    () =>
      runtime.schoolAdapter.publishSchoolDocument(
        { tenantId: 'ten_incomplete_002', schoolId: 'sch_incomplete_002' },
        termsDoc.documentId,
        { actorId: 'principal_2', actorRole: 'principal', isSchoolLegalAdmin: true }
      ),
    (err: unknown) =>
      err instanceof LegalDomainError &&
      (err.code === 'UNAPPROVED_DOCUMENT_PUBLICATION_BLOCKED' ||
        err.code === 'MISSING_REQUIRED_INSTITUTIONAL_FIELDS')
  );
});

// ===========================================================================
// 3. Unapproved Draft Publication Gate, Approval, Role Filtering & Cross-School Isolation
// ===========================================================================

test('Unapproved drafts are blocked from end users; role filtering & cross-school isolation are strictly enforced over HTTP', async () => {
  const runtime = createUnifiedLegalPrivacyRuntime();
  const schoolA = buildCompleteSchoolCustomization({
    schoolId: 'sch_alpha',
    tenantId: 'ten_alpha',
    registeredSchoolName: 'Alpha Grammar School',
    legalEntityName: 'Alpha Grammar School Ltd'
  });
  const schoolB = buildCompleteSchoolCustomization({
    schoolId: 'sch_beta',
    tenantId: 'ten_beta',
    registeredSchoolName: 'Beta High School',
    legalEntityName: 'Beta High School Ltd'
  });

  await runtime.schoolAdapter.generateSchoolProvisioningPackage(schoolA, {
    actorId: 'sys',
    actorRole: 'system',
    isSchoolLegalAdmin: true
  });
  await runtime.schoolAdapter.generateSchoolProvisioningPackage(schoolB, {
    actorId: 'sys',
    actorRole: 'system',
    isSchoolLegalAdmin: true
  });

  const app = express();
  app.use(express.json());
  const authMw = createHeaderBasedAuthMiddleware();
  app.use(
    '/api/v1/legal',
    createUnifiedLegalRouter({
      legalRuntime: runtime,
      authorizationMiddleware: authMw,
      resolveVerifiedPublicSchool: async ({ schoolId }) => {
        if (schoolId === 'sch_alpha') {
          return {
            tenantId: 'ten_alpha',
            schoolId: 'sch_alpha',
            schoolName: 'Alpha Grammar School',
            applicationInstanceId: 'inst_sch_alpha'
          };
        }
        return null;
      }
    })
  );

  const server = await startTestServer(app);
  try {
    // 1. Before approval/publication, public auth-page endpoint returns 0 documents (never exposes unapproved drafts!)
    const pubBefore = await fetch(`${server.baseUrl}/api/v1/legal/schools/public-documents?schoolId=sch_alpha`);
    assert.equal(pubBefore.status, 200);
    const pubBeforeBody = (await pubBefore.json()) as { documents: unknown[] };
    assert.equal(pubBeforeBody.documents.length, 0, 'Unapproved school drafts must never be returned publicly');

    // Unknown/unverified schoolId returns 404
    const pubUnknown = await fetch(`${server.baseUrl}/api/v1/legal/schools/public-documents?schoolId=sch_forged`);
    assert.equal(pubUnknown.status, 404);

    // 2. Ordinary student cannot request draft documents (403)
    const studentDraftAttempt = await fetch(
      `${server.baseUrl}/api/v1/legal/schools/sch_alpha/documents?includeDrafts=true`,
      {
        headers: {
          'x-test-tenant-id': 'ten_alpha',
          'x-test-school-id': 'sch_alpha',
          'x-test-user-id': 'csuid_student_a1',
          'x-test-role': 'student'
        }
      }
    );
    assert.equal(studentDraftAttempt.status, 403);

    // 3. Ordinary student cannot approve/publish school documents (403)
    const studentPublishAttempt = await fetch(
      `${server.baseUrl}/api/v1/legal/schools/sch_alpha/package/approve-publish-ready`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-tenant-id': 'ten_alpha',
          'x-test-school-id': 'sch_alpha',
          'x-test-user-id': 'csuid_student_a1',
          'x-test-role': 'student'
        },
        body: JSON.stringify({ reviewNotes: 'Student trying to publish' })
      }
    );
    assert.equal(studentPublishAttempt.status, 403);

    // 4. Principal approves & publishes ready documents for School A
    const principalPublish = await fetch(
      `${server.baseUrl}/api/v1/legal/schools/sch_alpha/package/approve-publish-ready`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-tenant-id': 'ten_alpha',
          'x-test-school-id': 'sch_alpha',
          'x-test-user-id': 'csuid_principal_a',
          'x-test-role': 'principal'
        },
        body: JSON.stringify({ reviewNotes: 'Reviewed and approved by School Board' })
      }
    );
    assert.equal(principalPublish.status, 200);
    const pubResult = (await principalPublish.json()) as { published: unknown[]; blocked: unknown[] };
    assert.equal(pubResult.published.length, 23);
    assert.equal(pubResult.blocked.length, 0);

    // 5. Public auth-page endpoint now returns ONLY auth-page published documents for verified School A
    const pubAfter = await fetch(`${server.baseUrl}/api/v1/legal/schools/public-documents?schoolId=sch_alpha`);
    assert.equal(pubAfter.status, 200);
    const pubAfterBody = (await pubAfter.json()) as {
      documents: Array<{ showOnAuthPages: boolean; status: string; ownerEntityName: string }>;
    };
    assert.ok(pubAfterBody.documents.length >= 4);
    assert.ok(
      pubAfterBody.documents.every(
        d => d.showOnAuthPages && d.status === 'published' && d.ownerEntityName.includes('Alpha Grammar School')
      )
    );

    // 6. Role-based portal filtering: Student sees Student AUP & Student Data Notice, NOT Staff Confidentiality or School DPA
    const studentDocsRes = await fetch(`${server.baseUrl}/api/v1/legal/schools/sch_alpha/documents`, {
      headers: {
        'x-test-tenant-id': 'ten_alpha',
        'x-test-school-id': 'sch_alpha',
        'x-test-user-id': 'csuid_student_a1',
        'x-test-role': 'student'
      }
    });
    assert.equal(studentDocsRes.status, 200);
    const studentDocsBody = (await studentDocsRes.json()) as { documents: Array<{ documentType: string }> };
    const studentTypes = new Set(studentDocsBody.documents.map(d => d.documentType));
    assert.equal(studentTypes.has('school_student_acceptable_use_policy'), true);
    assert.equal(studentTypes.has('school_student_data_processing_notice'), true);
    assert.equal(studentTypes.has('school_staff_confidentiality_agreement'), false, 'Student must NOT see Staff Confidentiality Agreement');
    assert.equal(studentTypes.has('school_specific_dpa'), false, 'Student must NOT see School Institutional DPA');

    // Principal sees institutional documents including School DPA & Staff Confidentiality
    const principalDocsRes = await fetch(`${server.baseUrl}/api/v1/legal/schools/sch_alpha/documents`, {
      headers: {
        'x-test-tenant-id': 'ten_alpha',
        'x-test-school-id': 'sch_alpha',
        'x-test-user-id': 'csuid_principal_a',
        'x-test-role': 'principal'
      }
    });
    assert.equal(principalDocsRes.status, 200);
    const principalDocsBody = (await principalDocsRes.json()) as {
      documents: Array<{ documentId: string; documentType: string }>;
    };
    const principalTypes = new Set(principalDocsBody.documents.map(d => d.documentType));
    assert.equal(principalTypes.has('school_specific_dpa'), true);
    assert.equal(principalTypes.has('school_staff_confidentiality_agreement'), true);

    // 7. Cross-school isolation: School B principal CANNOT access School A documents (403 CROSS_TENANT_ACCESS_DENIED)
    const crossSchoolRes = await fetch(`${server.baseUrl}/api/v1/legal/schools/sch_alpha/documents`, {
      headers: {
        'x-test-tenant-id': 'ten_beta',
        'x-test-school-id': 'sch_beta',
        'x-test-user-id': 'csuid_principal_b',
        'x-test-role': 'principal'
      }
    });
    assert.equal(crossSchoolRes.status, 403);
    const crossSchoolBody = (await crossSchoolRes.json()) as { code: string };
    assert.equal(crossSchoolBody.code, 'CROSS_TENANT_ACCESS_DENIED');

    // 8. PDF Download endpoint returns real %PDF-1.4 binary
    const firstDocId = principalDocsBody.documents[0].documentId;
    const pdfRes = await fetch(`${server.baseUrl}/api/v1/legal/schools/sch_alpha/documents/${firstDocId}/pdf`, {
      headers: {
        'x-test-tenant-id': 'ten_alpha',
        'x-test-school-id': 'sch_alpha',
        'x-test-user-id': 'csuid_principal_a',
        'x-test-role': 'principal'
      }
    });
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
    assert.equal(pdfBytes.subarray(0, 8).toString('ascii'), '%PDF-1.4');
  } finally {
    await server.close();
  }
});

// ===========================================================================
// 4. Independent Teachers Suite Registration, Isolation & Optional Consent Lifecycle
// ===========================================================================

test('Teachers Suite enforces mandatory acceptance on registration, keeps optional consents unbundled, supports append-only withdrawal, and isolates educators & schools', async () => {
  const runtime = createUnifiedLegalPrivacyRuntime();
  await runtime.teachersSuiteAdapter.bootstrapBaselineTeachersSuitePackage({
    jurisdictionCode: 'NG',
    publishImmediately: true,
    approvedByActorId: 'legal_admin'
  });

  const tsDocs = await runtime.teachersSuiteAdapter.listPublishedDocuments();
  assert.equal(tsDocs.length, 18, 'Teachers Suite must publish all 18 independent personal-user documents');
  assert.ok(tsDocs.some(d => d.documentType === 'ts_trcn_professional_verification_disclosure'));

  const tsRuntime = createTeachersSuiteRuntime();
  const app = express();
  app.use(express.json());
  const authMw = createHeaderBasedAuthMiddleware();
  app.use(
    '/api/v1',
    createTeachersSuiteRouter(tsRuntime, {
      legalRuntime: runtime
    })
  );
  app.use(
    '/api/v1/legal',
    createUnifiedLegalRouter({
      legalRuntime: runtime,
      authorizationMiddleware: authMw,
      f0TeacherIdentity: tsRuntime.f0Identity
    })
  );

  const server = await startTestServer(app);
  try {
    // 1. Registration with enforceLegalAcceptance: true & missing mandatory docs MUST fail with 400
    const badReg = await fetch(`${server.baseUrl}/api/v1/teachers-suite/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'missing.terms@educator.ng',
        fullName: 'Missing Terms Teacher',
        password: 'StrongPassword#2027',
        enforceLegalAcceptance: true,
        legalAcceptances: { acceptedDocumentIds: [], optionalConsentDocumentIds: [] }
      })
    });
    assert.equal(badReg.status, 400);
    const badRegBody = (await badReg.json()) as { code: string };
    assert.equal(badRegBody.code, 'MANDATORY_ACCEPTANCE_REQUIRED');

    // 2. Register Educator A with mandatory docs ONLY (zero optional consents checked)
    const mandatoryIds = tsDocs.filter(d => d.requiredOnRegistration).map(d => d.documentId);
    assert.ok(mandatoryIds.length >= 3, 'Must have mandatory registration documents');
    const marketingDoc = tsDocs.find(d => d.documentType === 'ts_optional_marketing_consent')!;
    const aiOptDoc = tsDocs.find(d => d.documentType === 'ts_optional_ai_processing_consent')!;

    const regA = await fetch(`${server.baseUrl}/api/v1/teachers-suite/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'educator.a@personal.ng',
        fullName: 'Amina Bello',
        password: 'StrongPassword#2027',
        enforceLegalAcceptance: true,
        legalAcceptances: {
          acceptedDocumentIds: mandatoryIds,
          optionalConsentDocumentIds: []
        }
      })
    });
    assert.equal(regA.status, 201);
    const regABody = (await regA.json()) as {
      identity: { csuid: string };
      sessionToken: string;
    };

    // Register Educator B
    const regB = await fetch(`${server.baseUrl}/api/v1/teachers-suite/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'educator.b@personal.ng',
        fullName: 'Tunde Adeola',
        password: 'StrongPassword#2027',
        enforceLegalAcceptance: true,
        legalAcceptances: {
          acceptedDocumentIds: mandatoryIds,
          optionalConsentDocumentIds: []
        }
      })
    });
    assert.equal(regB.status, 201);
    const regBBody = (await regB.json()) as {
      identity: { csuid: string };
      sessionToken: string;
    };

    // 3. Verify optional consents default to FALSE (never auto-granted)
    const overviewA1 = await fetch(`${server.baseUrl}/api/v1/legal/teachers-suite/overview/me`, {
      headers: { Authorization: `Bearer ${regABody.sessionToken}` }
    });
    assert.equal(overviewA1.status, 200);
    const ov1 = (await overviewA1.json()) as {
      history: Array<{ documentId: string; eventType: string }>;
      preferences: Array<{ documentId: string; currentlyGranted: boolean }>;
      pendingReacceptances: unknown[];
    };
    assert.equal(ov1.history.length, mandatoryIds.length, 'All mandatory contractual acceptances recorded at registration');
    assert.equal(ov1.preferences.length, 3, '3 optional Teachers Suite consents exist');
    assert.ok(ov1.preferences.every(p => p.currentlyGranted === false), 'All optional consents MUST default to false');

    // 4. Attempting to bundle an optional consent as contractual_acceptance MUST be rejected (400)
    const bundleAttempt = await fetch(`${server.baseUrl}/api/v1/legal/teachers-suite/consents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regABody.sessionToken}`
      },
      body: JSON.stringify({
        documentId: marketingDoc.documentId,
        eventType: 'contractual_acceptance',
        collectionMethod: 'consent_center_toggle'
      })
    });
    assert.equal(bundleAttempt.status, 400);
    const bundleBody = (await bundleAttempt.json()) as { code: string };
    assert.equal(bundleBody.code, 'OPTIONAL_CONSENT_BUNDLING_FORBIDDEN');

    // 5. Grant optional consent explicitly, then withdraw it — verify append-only history preserved
    const grantRes = await fetch(`${server.baseUrl}/api/v1/legal/teachers-suite/consents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regABody.sessionToken}`
      },
      body: JSON.stringify({
        documentId: aiOptDoc.documentId,
        eventType: 'explicit_optional_consent',
        collectionMethod: 'consent_center_toggle'
      })
    });
    assert.equal(grantRes.status, 201);
    const grantBody = (await grantRes.json()) as { event: { eventId: string; granted: boolean } };
    assert.equal(grantBody.event.granted, true);

    const withdrawRes = await fetch(`${server.baseUrl}/api/v1/legal/teachers-suite/consents/withdraw`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regABody.sessionToken}`
      },
      body: JSON.stringify({
        documentId: aiOptDoc.documentId,
        withdrawalReason: 'Educator opted out of optional AI model improvement'
      })
    });
    assert.equal(withdrawRes.status, 201);
    const withdrawBody = (await withdrawRes.json()) as {
      event: { eventType: string; granted: boolean; withdrawnEventId: string; occurredAt: string };
    };
    assert.equal(withdrawBody.event.eventType, 'consent_withdrawal');
    assert.equal(withdrawBody.event.granted, false);
    assert.equal(withdrawBody.event.withdrawnEventId, grantBody.event.eventId);
    assert.ok(withdrawBody.event.occurredAt);

    // Check append-only history preserves BOTH the grant event and the withdrawal event, while effective preference is false
    const overviewA2 = await fetch(`${server.baseUrl}/api/v1/legal/teachers-suite/overview/me`, {
      headers: { Authorization: `Bearer ${regABody.sessionToken}` }
    });
    const ov2 = (await overviewA2.json()) as {
      history: Array<{ eventId: string; eventType: string; granted: boolean }>;
      preferences: Array<{ documentId: string; currentlyGranted: boolean }>;
    };
    assert.equal(ov2.history.length, mandatoryIds.length + 2, 'Append-only ledger retains mandatory + grant + withdrawal');
    assert.ok(ov2.history.some(e => e.eventId === grantBody.event.eventId && e.granted === true));
    assert.ok(ov2.history.some(e => e.eventType === 'consent_withdrawal' && e.granted === false));
    const aiPref = ov2.preferences.find(p => p.documentId === aiOptDoc.documentId)!;
    assert.equal(aiPref.currentlyGranted, false);

    // 6. Strict Teacher-to-Teacher isolation: Educator A CANNOT access Educator B's records by passing ?csuid=B
    const crossTeacherAttempt = await fetch(
      `${server.baseUrl}/api/v1/legal/teachers-suite/overview/me?csuid=${encodeURIComponent(regBBody.identity.csuid)}`,
      {
        headers: { Authorization: `Bearer ${regABody.sessionToken}` }
      }
    );
    assert.equal(crossTeacherAttempt.status, 403, 'Educator A must be blocked from accessing Educator B personal legal records');

    // 7. Strict School-to-Teachers-Suite isolation: School headers alone grant ZERO access to Teachers Suite personal records
    const schoolToTsAttempt = await fetch(`${server.baseUrl}/api/v1/legal/teachers-suite/overview/me`, {
      headers: {
        'x-test-tenant-id': 'ten_alpha',
        'x-test-school-id': 'sch_alpha',
        'x-test-user-id': regABody.identity.csuid,
        'x-test-role': 'principal'
      }
    });
    assert.ok(
      schoolToTsAttempt.status === 401 || schoolToTsAttempt.status === 403,
      'School admin membership must NEVER access an educator personal Teachers Suite legal record'
    );

    // Accepting Teachers Suite terms NEVER populates School Instance acceptance records
    const schoolIso = buildCompleteSchoolCustomization({ schoolId: 'sch_iso', tenantId: 'ten_iso' });
    await runtime.schoolAdapter.generateSchoolProvisioningPackage(schoolIso, {
      actorId: 'sys',
      actorRole: 'system',
      isSchoolLegalAdmin: true
    });
    await runtime.schoolAdapter.approveAndPublishReadySchoolDocuments(
      { tenantId: 'ten_iso', schoolId: 'sch_iso' },
      { actorId: 'principal_iso', actorRole: 'principal', isSchoolLegalAdmin: true },
      'Approved'
    );
    const schoolOverview = await runtime.schoolAdapter.getUserSchoolConsentOverview(
      { tenantId: 'ten_iso', schoolId: 'sch_iso' },
      { csuid: regABody.identity.csuid, role: 'teacher' }
    );
    assert.equal(
      schoolOverview.history.length,
      0,
      'Accepting Teachers Suite terms must NEVER populate School Instance acceptance records'
    );
  } finally {
    await server.close();
  }
});

// ===========================================================================
// 5. Guardian Authority Verification & Jurisdiction Age Rules (NG vs GB vs EU)
// ===========================================================================

test('Guardian consent enforces verified parent-ward linkage & jurisdiction age rules; blocks underage self-consent & unverified third parties', async () => {
  // Jurisdiction age rules
  assert.equal(
    defaultJurisdictionRegistry.evaluateAgeAndGuardianConsent({
      jurisdictionCode: 'NG',
      subjectAgeYears: 17,
      purposeCode: 'photography_and_media'
    }).requiresGuardianAuthorisation,
    true
  );
  assert.equal(
    defaultJurisdictionRegistry.evaluateAgeAndGuardianConsent({
      jurisdictionCode: 'NG',
      subjectAgeYears: 18,
      purposeCode: 'photography_and_media'
    }).requiresGuardianAuthorisation,
    false
  );
  assert.equal(
    defaultJurisdictionRegistry.evaluateAgeAndGuardianConsent({
      jurisdictionCode: 'GB',
      subjectAgeYears: 12,
      purposeCode: 'photography_and_media'
    }).requiresGuardianAuthorisation,
    true
  );
  assert.equal(
    defaultJurisdictionRegistry.evaluateAgeAndGuardianConsent({
      jurisdictionCode: 'GB',
      subjectAgeYears: 13,
      purposeCode: 'photography_and_media'
    }).requiresGuardianAuthorisation,
    false
  );
  assert.equal(
    defaultJurisdictionRegistry.evaluateAgeAndGuardianConsent({
      jurisdictionCode: 'EU',
      subjectAgeYears: 15,
      purposeCode: 'photography_and_media'
    }).requiresGuardianAuthorisation,
    true
  );
  assert.equal(
    defaultJurisdictionRegistry.evaluateAgeAndGuardianConsent({
      jurisdictionCode: 'EU',
      subjectAgeYears: 16,
      purposeCode: 'photography_and_media'
    }).requiresGuardianAuthorisation,
    false
  );

  // Verified guardian-ward verifier
  const verifier: GuardianAuthorityVerifierPort = {
    async verifyGuardianConsentAuthority({ tenantId, schoolId, guardianCsuid, subjectStudentId }) {
      if (
        tenantId === 'ten_guard' &&
        schoolId === 'sch_guard' &&
        guardianCsuid === 'csuid_parent_verified' &&
        subjectStudentId === 'stu_minor_12'
      ) {
        return {
          guardianCsuid,
          subjectStudentId,
          subjectAgeYears: 12,
          relationshipType: 'parent',
          verificationBindingId: 'bind_verified_001',
          verificationMethod: 'school_admin_verified',
          canManageConsent: true
        };
      }
      if (
        tenantId === 'ten_guard' &&
        schoolId === 'sch_guard' &&
        guardianCsuid === 'csuid_parent_no_perm' &&
        subjectStudentId === 'stu_minor_12'
      ) {
        return {
          guardianCsuid,
          subjectStudentId,
          subjectAgeYears: 12,
          relationshipType: 'legal_guardian',
          verificationBindingId: 'bind_pickup_only_002',
          verificationMethod: 'school_admin_verified',
          canManageConsent: false
        };
      }
      return null;
    }
  };

  const runtime = createUnifiedLegalPrivacyRuntime({ guardianVerifier: verifier });
  const schoolCfg = buildCompleteSchoolCustomization({
    schoolId: 'sch_guard',
    tenantId: 'ten_guard',
    jurisdictionCode: 'NG'
  });
  await runtime.schoolAdapter.generateSchoolProvisioningPackage(schoolCfg, {
    actorId: 'sys',
    actorRole: 'system',
    isSchoolLegalAdmin: true
  });
  await runtime.schoolAdapter.approveAndPublishReadySchoolDocuments(
    { tenantId: 'ten_guard', schoolId: 'sch_guard' },
    { actorId: 'principal_guard', actorRole: 'principal', isSchoolLegalAdmin: true },
    'Approved'
  );

  const docs = await runtime.schoolAdapter.listPublishedDocumentsForRole(
    { tenantId: 'ten_guard', schoolId: 'sch_guard' },
    { role: 'parent' }
  );
  const photoConsentDoc = docs.find(d => d.documentType === 'school_photography_media_consent')!;
  assert.ok(photoConsentDoc);

  // 1. Underage student (age 12 in NG) attempting self-consent MUST be rejected with GUARDIAN_AUTHORITY_REQUIRED
  await assert.rejects(
    () =>
      runtime.schoolAdapter.recordSchoolConsentOrAcceptance(
        { tenantId: 'ten_guard', schoolId: 'sch_guard' },
        { csuid: 'stu_minor_12', role: 'student' },
        {
          documentId: photoConsentDoc.documentId,
          eventType: 'explicit_optional_consent',
          collectionMethod: 'portal_legal_center',
          subjectAgeYears: 12,
          subjectStudentId: 'stu_minor_12'
        }
      ),
    (err: unknown) => err instanceof LegalDomainError && err.code === 'GUARDIAN_AUTHORITY_REQUIRED' && err.httpStatus === 403
  );

  // 2. Unrelated / unverified third party pretending to be parent MUST be rejected with GUARDIAN_AUTHORITY_NOT_VERIFIED
  await assert.rejects(
    () =>
      runtime.schoolAdapter.recordSchoolConsentOrAcceptance(
        { tenantId: 'ten_guard', schoolId: 'sch_guard' },
        { csuid: 'csuid_stranger_999', role: 'parent' },
        {
          documentId: photoConsentDoc.documentId,
          eventType: 'guardian_authorisation',
          collectionMethod: 'guardian_portal',
          subjectAgeYears: 12,
          subjectStudentId: 'stu_minor_12'
        }
      ),
    (err: unknown) => err instanceof LegalDomainError && err.code === 'GUARDIAN_AUTHORITY_NOT_VERIFIED' && err.httpStatus === 403
  );

  // 3. Pickup proxy without canManageConsent permission MUST also be rejected
  await assert.rejects(
    () =>
      runtime.schoolAdapter.recordSchoolConsentOrAcceptance(
        { tenantId: 'ten_guard', schoolId: 'sch_guard' },
        { csuid: 'csuid_parent_no_perm', role: 'parent' },
        {
          documentId: photoConsentDoc.documentId,
          eventType: 'guardian_authorisation',
          collectionMethod: 'guardian_portal',
          subjectAgeYears: 12,
          subjectStudentId: 'stu_minor_12'
        }
      ),
    (err: unknown) => err instanceof LegalDomainError && err.code === 'GUARDIAN_AUTHORITY_NOT_VERIFIED' && err.httpStatus === 403
  );

  // 4. Verified parent with canManageConsent=true succeeds for BOTH grant AND withdrawal
  const granted = await runtime.schoolAdapter.recordSchoolConsentOrAcceptance(
    { tenantId: 'ten_guard', schoolId: 'sch_guard' },
    { csuid: 'csuid_parent_verified', role: 'parent' },
    {
      documentId: photoConsentDoc.documentId,
      eventType: 'guardian_authorisation',
      collectionMethod: 'guardian_portal',
      subjectAgeYears: 12,
      subjectStudentId: 'stu_minor_12'
    }
  );
  assert.equal(granted.granted, true);
  assert.equal(granted.guardianAuthority?.verificationBindingId, 'bind_verified_001');
  assert.equal(granted.guardianAuthority?.subjectStudentId, 'stu_minor_12');

  const withdrawn = await runtime.schoolAdapter.recordSchoolConsentOrAcceptance(
    { tenantId: 'ten_guard', schoolId: 'sch_guard' },
    { csuid: 'csuid_parent_verified', role: 'parent' },
    {
      documentId: photoConsentDoc.documentId,
      eventType: 'consent_withdrawal',
      collectionMethod: 'portal_legal_center',
      subjectAgeYears: 12,
      subjectStudentId: 'stu_minor_12',
      withdrawalReason: 'Parent withdrew school photography consent'
    }
  );
  assert.equal(withdrawn.eventType, 'consent_withdrawal');
  assert.equal(withdrawn.granted, false);
  assert.equal(withdrawn.withdrawnEventId, granted.eventId);
});

// ===========================================================================
// 6. Controlled Versioning, Immutability & Pending Re-Acceptance Triggering
// ===========================================================================

test('Published documents are immutable; controlled version rollout supersedes cleanly and triggers accurate re-acceptance requirements', async () => {
  const platformRepo = new InMemoryPlatformLegalRepository();
  const runtime = createUnifiedLegalPrivacyRuntime({ platformRepository: platformRepo });
  const legalAdmin = { actorId: 'cpo_legal_01', actorRole: 'super_admin', isPlatformLegalAdmin: true };

  await runtime.platformAdapter.bootstrapBaselinePlatformPackage({
    jurisdictionCode: 'NG',
    publishImmediately: true,
    approvedByActorId: legalAdmin.actorId
  });

  const published = await runtime.platformAdapter.listPublishedDocuments();
  const termsV1 = published.find(d => d.documentType === 'platform_terms_of_use')!;
  assert.ok(termsV1);
  const origHash = termsV1.contentHash;

  // User accepts v1.0.0
  const acceptanceV1 = await runtime.platformAdapter.recordAcceptance(
    { csuid: 'csuid_user_100', role: 'institutional_representative' },
    {
      documentId: termsV1.documentId,
      eventType: 'contractual_acceptance',
      collectionMethod: 'portal_legal_center'
    }
  );
  assert.equal(acceptanceV1.documentVersion, '1.0.0');
  assert.equal(acceptanceV1.documentHash, origHash);

  // Attempting to tamper with published document contentHash in-place MUST throw PUBLISHED_DOCUMENT_IMMUTABLE
  await assert.rejects(
    () =>
      platformRepo.updateDocumentLifecycle({
        ...termsV1,
        contentHash: '0'.repeat(64)
      }),
    (err: unknown) => err instanceof LegalRepositoryError && err.code === 'PUBLISHED_DOCUMENT_IMMUTABLE'
  );

  // Controlled material revision rollout creates a DRAFT (does NOT auto-publish)
  const rollout = await runtime.platformAdapter.createControlledRevisionRollout(
    legalAdmin,
    {
      documentType: 'platform_terms_of_use',
      changeImpactLevel: 'renewed_contractual_acceptance',
      changeSummary: 'Updated institutional dispute resolution and controller-processor liability clause.',
      jurisdictionCode: 'NG'
    }
  );
  assert.equal(rollout.proposedDocument.status, 'pending_legal_review');
  assert.equal(rollout.impactAnalysis.changeImpactLevel, 'renewed_contractual_acceptance');
  assert.equal(rollout.impactAnalysis.requiresLegalApprovalBeforePublication, true);

  // Publishing unapproved draft MUST fail with UNAPPROVED_DOCUMENT_PUBLICATION_BLOCKED
  await assert.rejects(
    () => runtime.platformAdapter.publishDocument(rollout.proposedDocument.documentId, legalAdmin),
    (err: unknown) => err instanceof LegalDomainError && err.code === 'UNAPPROVED_DOCUMENT_PUBLICATION_BLOCKED'
  );

  // Explicitly review & approve, then publish v1.1.0
  await runtime.platformAdapter.reviewAndApproveDocument(
    rollout.proposedDocument.documentId,
    legalAdmin,
    { approve: true, reviewNotes: 'Approved by Legal Counsel for v1.1.0 rollout' }
  );
  const termsV2 = await runtime.platformAdapter.publishDocument(rollout.proposedDocument.documentId, legalAdmin);
  assert.equal(termsV2.status, 'published');
  assert.equal(termsV2.versionNumber, '1.1.0');

  // Verify v1.0.0 was superseded while preserving its original contentHash immutably
  const oldV1Record = await platformRepo.getDocumentById(termsV1.documentId);
  assert.equal(oldV1Record?.status, 'superseded');
  assert.equal(oldV1Record?.contentHash, origHash);

  // Verify user who accepted v1.0.0 now has pending re-acceptance for v1.1.0
  const pending = await runtime.platformAdapter.getMyPendingReacceptances('csuid_user_100', 'institutional_representative');
  const termsPending = pending.find(p => p.documentType === 'platform_terms_of_use');
  assert.ok(termsPending, 'User must be prompted to re-accept material v1.1.0 Terms');
  assert.equal(termsPending.previousAcceptedVersion, '1.0.0');
  assert.equal(termsPending.newVersionNumber, '1.1.0');
  assert.equal(termsPending.changeImpactLevel, 'renewed_contractual_acceptance');

  // Impact analysis helper verifies change classifications
  const termsTpl = defaultLegalTemplateRegistry.getLatestTemplateByType('platform', 'platform_terms_of_use')!;
  const typoAnalysis = analyzeTemplateChangeImpact({
    template: termsTpl,
    fromTemplateVersion: '1.0.0',
    toTemplateVersion: '1.0.1',
    changeImpactLevel: 'no_user_action',
    changeSummary: 'Typo fix',
    existingDocuments: [termsV2]
  });
  assert.equal(typoAnalysis.requiresRenewedUserAction, false);
  assert.equal(typoAnalysis.requiresUserNotification, false);

  const aiConsentTpl = defaultLegalTemplateRegistry.getLatestTemplateByType(
    'teachers_suite',
    'ts_optional_ai_processing_consent'
  )!;
  const consentScopeAnalysis = analyzeTemplateChangeImpact({
    template: aiConsentTpl,
    fromTemplateVersion: '1.0.0',
    toTemplateVersion: '2.0.0',
    changeImpactLevel: 'new_explicit_consent',
    changeSummary: 'Expanded optional training scope',
    existingDocuments: []
  });
  assert.equal(consentScopeAnalysis.requiresRenewedUserAction, true);
  assert.equal(consentScopeAnalysis.requiresLegalApprovalBeforePublication, true);
});

// ===========================================================================
// 7. PDF Generation, XSS-Safe Archival HTML & PostgreSQL Parameterized Repositories
// ===========================================================================

test('PDF generator emits valid %PDF-1.4 binary, safe HTML escapes scripts, and PostgreSQL repositories use strict parameterized RLS transactions', async () => {
  const tpl = defaultLegalTemplateRegistry.getLatestTemplateByType('school_instance', 'school_terms_of_use')!;
  assert.ok(tpl);
  const doc = generateLegalDocumentFromTemplate(tpl, {
    jurisdiction: defaultJurisdictionRegistry.resolveProfile({ jurisdictionCode: 'NG' }),
    ownerEntityName: 'St. Jude <script>alert(1)</script> Academy',
    tenantId: 'ten_pdf',
    schoolId: 'sch_pdf',
    applicationInstanceId: 'app_pdf',
    versionNumber: '1.0.0',
    versionSequence: 1,
    dataRightsContactEmail: 'dpo@stjude.edu.ng',
    dataRightsContactAddress: '10 Marina Road, Lagos',
    variables: {
      registeredSchoolName: 'St. Jude <script>alert(1)</script> Academy',
      tradingOrOperatingName: 'St. Jude Academy',
      legalEntityName: 'St. Jude Academy Limited',
      cacRegistrationNumber: 'RC-778899',
      schoolAddress: '10 Marina Road, Lagos',
      country: 'Nigeria',
      stateProvince: 'Lagos',
      officialContactEmail: 'legal@stjude.edu.ng',
      officialTelephone: '+2348000000001',
      dpoOrPrivacyContactEmail: 'dpo@stjude.edu.ng',
      authorisedRepresentativeName: 'Dr. Musa',
      authorisedRepresentativeRole: 'Principal'
    }
  });

  // Safe HTML MUST escape raw <script> tags
  const html = renderLegalDocumentSafeHtml(doc);
  assert.doesNotMatch(html, /<script>/i, 'Rendered archival HTML must escape <script> tags');
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  // PDF binary MUST be a valid PDF 1.4 document with %%EOF
  const pdf = renderLegalDocumentPdf(doc);
  assert.equal(pdf.subarray(0, 8).toString('ascii'), '%PDF-1.4');
  assert.match(pdf.toString('latin1'), /%%EOF\s*$/);

  // Verify PostgreSQL repositories execute parameterized queries inside signed RLS transactions
  const prevControlPlaneSecret = process.env.CONTROL_PLANE_SECRET;
  process.env.CONTROL_PLANE_SECRET = 'test_control_plane_secret_f0_ldpcm_0123456789abcdef';
  try {
    const { pool: pgPool1, executedQueries: q1 } = createFakePgPool();
    const pgPlatformRepo = new PostgresPlatformLegalRepository(pgPool1);
    await pgPlatformRepo.listDocuments();
    assert.ok(q1.some(q => q.text.includes('control_plane.f0_platform_legal_documents')));
    assert.ok(q1.some(q => q.text.includes("set_config('app.tenant_id', $1, true)")));
    assert.ok(q1.some(q => q.text.includes("set_config('app.authorization_context', $2, true)")));

    const { pool: pgPool2, executedQueries: q2 } = createFakePgPool();
    const pgSchoolRepo = new PostgresSchoolInstanceLegalRepository(pgPool2);
    await pgSchoolRepo.listDocuments({ tenantId: 'ten_1', schoolId: 'sch_1' });
    assert.ok(q2.some(q => q.text.includes('production.school_legal_documents')));
    assert.ok(q2.some(q => q.text.includes("set_config('app.tenant_id', $1, true)")));
    assert.ok(q2.some(q => q.text.includes("set_config('app.authorization_context', $2, true)")));

    const { pool: pgPool3, executedQueries: q3 } = createFakePgPool();
    const pgTsRepo = new PostgresTeachersSuiteLegalRepository(pgPool3);
    await pgTsRepo.listAcceptanceEventsByOwner('CSUID-TEST-123');
    assert.ok(q3.some(q => q.text.includes("set_config('app.current_csuid', $1, true)")));
    assert.ok(q3.some(q => q.text.includes('teachers_suite.legal_acceptances_and_consents')));
  } finally {
    if (prevControlPlaneSecret === undefined) {
      delete process.env.CONTROL_PLANE_SECRET;
    } else {
      process.env.CONTROL_PLANE_SECRET = prevControlPlaneSecret;
    }
  }
});

// ===========================================================================
// 8. Database Migration 120 & Teachers Suite Migration 003 Structural Invariants
// ===========================================================================

test('Migration 120 and Teachers Suite Migration 003 enforce Forced RLS, REVOKE PUBLIC, immutability triggers, and zero cross-schema contamination', () => {
  const m120Path = path.resolve(process.cwd(), 'src/db/migrations/120_f0_ldpcm_unified_legal_privacy_and_consent.sql');
  const m120DownPath = path.resolve(process.cwd(), 'src/db/migrations/rollback/120_f0_ldpcm_unified_legal_privacy_and_consent.down.sql');
  const ts003Path = path.resolve(process.cwd(), 'src/db/teachers-suite-migrations/003_teachers_suite_legal_privacy_and_consent.sql');

  const m120 = fs.readFileSync(m120Path, 'utf8');
  const m120Down = fs.readFileSync(m120DownPath, 'utf8');
  const ts003 = fs.readFileSync(ts003Path, 'utf8');

  // Migration 120 checks
  assert.match(m120, /ENABLE ROW LEVEL SECURITY/i);
  assert.match(m120, /FORCE ROW LEVEL SECURITY/i);
  assert.match(m120, /REVOKE ALL ON TABLE control_plane\.%I FROM PUBLIC/i);
  assert.match(m120, /REVOKE ALL ON TABLE production\.%I FROM PUBLIC/i);
  assert.match(m120, /f0_legal_prevent_append_only_mutation/i);
  assert.match(m120, /f0_legal_prevent_published_document_mutation/i);
  assert.match(m120Down, /DROP TABLE IF EXISTS production\.school_legal_documents/i);

  // Teachers Suite Migration 003 isolation checks
  assert.match(ts003, /ENABLE ROW LEVEL SECURITY/i);
  assert.match(ts003, /FORCE ROW LEVEL SECURITY/i);
  assert.match(ts003, /REVOKE ALL ON TABLE teachers_suite\.%I FROM PUBLIC/i);
  assert.match(ts003, /REVOKE ALL ON TABLE teachers_suite\.legal_documents FROM PUBLIC/i);
  assert.match(ts003, /teachers_suite\.current_owner_csuid\(\)/i);
  assert.doesNotMatch(ts003, /\bproduction\./i, 'Teachers Suite migration must have ZERO references to production.* schema');
  assert.doesNotMatch(ts003, /\bcontrol_plane\./i, 'Teachers Suite migration must have ZERO references to control_plane.* schema');
});
