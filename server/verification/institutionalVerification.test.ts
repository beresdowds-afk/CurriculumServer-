import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import http from 'node:http';
import { ScmeService } from '../scme/scmeService';
import {
  InstitutionalCompliancePolicyService,
  addCalendarMonths
} from './compliancePolicyService';
import { PremblyScmeCredentialManager, redactPremblySecrets } from './premblyScmeCredentials';
import {
  PremblyVerificationAdapter,
  type PremblyFetchLike
} from './premblyVerificationAdapter';
import { InMemoryInstitutionalVerificationRepository } from './institutionalVerificationRepository';
import {
  EducationalAuthorizationVerificationService,
  InstitutionLegalVerificationService,
  InstitutionVerificationOrchestrator,
  InstitutionalVerificationError,
  RepresentativeIdentityVerificationService,
  VerificationAuditService,
  VerificationWebhookHandler,
  type VerificationActorContext
} from './institutionalVerificationServices';
import { createInstitutionalVerificationRouter } from './institutionalVerificationRoutes';
import { evaluateActivationGates } from '../cfipre/provisioningEngine';
import { signCentralOwnershipAssertion } from '../authorization/centralOwnershipAssertionService';
import { evaluateProductionCapabilityGate } from '../capabilities/productionCapabilityRegistry';
import type { CfipreProvisioningContractV1 } from '../../packages/shared-types/src/cfipre';

const ADMIN_ACTOR: VerificationActorContext = {
  actorIdentity: 'compliance-admin@curriculumserver.com.ng',
  actorRole: 'compliance_admin'
};

const TEST_API_KEY = 'test_sk_prembly_synthetic_unit_key_0123456789abcdef';
const TEST_WEBHOOK_SECRET = 'whsec_prembly_synthetic_unit_signing_secret_9876543210';

async function createScmeWithPrembly(options: {
  includeApiKey?: boolean;
  includeWebhookSecret?: boolean;
} = {}): Promise<{ scme: ScmeService; manager: PremblyScmeCredentialManager }> {
  // Ephemeral 256-bit vault key exclusively for unit-test CS-SCME envelope encryption
  const ephemeralKey = randomBytes(32).toString('base64');
  process.env.STORAGE_VAULT_KEYS = JSON.stringify({ test_v1: ephemeralKey });
  process.env.STORAGE_VAULT_ACTIVE_KEY_ID = 'test_v1';

  const scme = new ScmeService({
    getPool: () => undefined,
    requireDurableHydration: false,
    allowInMemoryRegistryForTest: true
  });
  await scme.initialize();
  const manager = new PremblyScmeCredentialManager({
    scmeService: scme,
    environment: 'DEVELOPMENT',
    baseUrl: 'https://api.prembly.com'
  });
  if (options.includeApiKey !== false || options.includeWebhookSecret !== false) {
    await manager.registerPremblyCredentialsInScme(
      {
        environment: 'DEVELOPMENT',
        apiKeyValue: options.includeApiKey !== false ? TEST_API_KEY : undefined,
        webhookSecretValue: options.includeWebhookSecret !== false ? TEST_WEBHOOK_SECRET : undefined,
        ownerIdentifier: 'compliance-security@curriculumserver.com.ng',
        ownerTeam: 'platform-compliance'
      },
      {
        actorId: 'scme-admin@curriculumserver.com.ng',
        actorRole: 'SUPER_ADMIN',
        principalType: 'platform_admin',
        permissions: ['*']
      }
    );
  }
  return { scme, manager };
}

function buildTestHarness(fetchImpl: PremblyFetchLike, manager: PremblyScmeCredentialManager) {
  const repository = new InMemoryInstitutionalVerificationRepository();
  const provider = new PremblyVerificationAdapter({ credentialsManager: manager, fetchImpl });
  const policyService = new InstitutionalCompliancePolicyService();
  const audit = new VerificationAuditService(repository);
  const legalService = new InstitutionLegalVerificationService(repository, provider, audit);
  const educationService = new EducationalAuthorizationVerificationService(repository, audit);
  const representativeService = new RepresentativeIdentityVerificationService(
    repository,
    provider,
    policyService,
    audit
  );
  const webhookHandler = new VerificationWebhookHandler(
    repository,
    provider,
    policyService,
    audit,
    { replayWindowSeconds: 300 }
  );
  const orchestrator = new InstitutionVerificationOrchestrator(
    repository,
    legalService,
    educationService,
    representativeService,
    webhookHandler,
    policyService,
    audit,
    provider
  );
  return {
    repository,
    provider,
    policyService,
    audit,
    legalService,
    educationService,
    representativeService,
    webhookHandler,
    orchestrator
  };
}

function makeMockPremblyFetch(
  handler: (url: string, body: Record<string, unknown>, headers: Record<string, string>) => {
    status?: number;
    json: Record<string, unknown>;
  }
): PremblyFetchLike {
  return async (url, init) => {
    const parsedBody = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const res = handler(url, parsedBody, init.headers);
    const serialized = JSON.stringify(res.json);
    return {
      ok: (res.status ?? 200) >= 200 && (res.status ?? 200) < 300,
      status: res.status ?? 200,
      async json() {
        return res.json;
      },
      async text() {
        return serialized;
      }
    };
  };
}

// =============================================================================
// CATEGORY A: INSTITUTIONAL LEGAL VERIFICATION TESTS
// =============================================================================

test('A1-A5: Prembly CAC verification handles valid CAC, invalid format, entity not found, name mismatch, and RC mismatch', async () => {
  const { manager } = await createScmeWithPrembly();
  let lastApiKeyHeader = '';

  const fetchMock = makeMockPremblyFetch((url, body, headers) => {
    lastApiKeyHeader = headers['X-API-Key'] || '';
    if (url.endsWith('/api/v1/verification/api/cac_advance/')) {
      if (body.rc_number === '1234567') {
        return {
          json: {
            status: true,
            response_code: '00',
            verification: { status: 'VERIFIED', reference: 'prembly-cac-ref-001' },
            data: {
              company_name: 'GREENFIELD EDUCATIONAL SERVICES LIMITED',
              rc_number: 'RC1234567',
              status: 'ACTIVE',
              address: '12 Victoria Island, Lagos'
            }
          }
        };
      }
      if (body.rc_number === '9999999') {
        return {
          json: {
            status: false,
            response_code: '01',
            detail: 'Record not found in CAC registry'
          }
        };
      }
      if (body.rc_number === '5555555') {
        return {
          json: {
            status: true,
            response_code: '00',
            verification: { status: 'VERIFIED', reference: 'prembly-cac-ref-mismatch-name' },
            data: {
              company_name: 'COMPLETELY UNRELATED LOGISTICS LTD',
              rc_number: 'RC5555555',
              status: 'ACTIVE'
            }
          }
        };
      }
      if (body.rc_number === '6666666') {
        return {
          json: {
            status: true,
            response_code: '00',
            verification: { status: 'VERIFIED', reference: 'prembly-cac-ref-mismatch-rc' },
            data: {
              company_name: 'HORIZON ACADEMY LIMITED',
              rc_number: 'RC7777777',
              status: 'ACTIVE'
            }
          }
        };
      }
    }
    return { status: 404, json: { status: false, response_code: '01' } };
  });

  const { legalService } = buildTestHarness(fetchMock, manager);

  // 1. Valid CAC registration
  const school1 = randomUUID();
  const tenant1 = randomUUID();
  const reg1 = await legalService.registerLegalEntityAndLink(
    {
      schoolId: school1,
      tenantId: tenant1,
      schoolRegisteredName: 'Greenfield International School',
      jurisdictionCode: 'NG',
      entityClassification: 'incorporated_company',
      legalName: 'Greenfield Educational Services Ltd',
      registrationNumber: 'RC1234567',
      evidenceDocumentRef: 'vault://cac/rc1234567.pdf'
    },
    ADMIN_ACTOR
  );
  // Uploaded doc MUST start pending_verification, NEVER verified
  assert.equal(reg1.legalEntity.verificationStatus, 'pending_verification');

  const ver1 = await legalService.verifyLegalEntityWithProvider(
    { schoolId: school1, tenantId: tenant1, legalEntityId: reg1.legalEntity.legalEntityId },
    ADMIN_ACTOR
  );
  assert.equal(lastApiKeyHeader, TEST_API_KEY);
  assert.equal(ver1.providerResult.verified, true);
  assert.equal(ver1.legalEntity.verificationStatus, 'verified');
  assert.equal(ver1.legalEntity.providerReference, 'prembly-cac-ref-001');

  // 2. Invalid CAC registration format
  const schoolInvalid = randomUUID();
  const regInvalid = await legalService.registerLegalEntityAndLink(
    {
      schoolId: schoolInvalid,
      tenantId: randomUUID(),
      schoolRegisteredName: 'Short RC School',
      jurisdictionCode: 'NG',
      entityClassification: 'incorporated_company',
      legalName: 'Short RC Ltd',
      registrationNumber: 'RC12'
    },
    ADMIN_ACTOR
  );
  const verInvalid = await legalService.verifyLegalEntityWithProvider(
    { schoolId: schoolInvalid, tenantId: regInvalid.link.tenantId, legalEntityId: regInvalid.legalEntity.legalEntityId },
    ADMIN_ACTOR
  );
  assert.equal(verInvalid.providerResult.verified, false);
  assert.equal(verInvalid.legalEntity.verificationStatus, 'failed');

  // 3. Entity not found
  const schoolNotFound = randomUUID();
  const regNotFound = await legalService.registerLegalEntityAndLink(
    {
      schoolId: schoolNotFound,
      tenantId: randomUUID(),
      schoolRegisteredName: 'Ghost Academy',
      jurisdictionCode: 'NG',
      entityClassification: 'incorporated_company',
      legalName: 'Ghost Academy Ltd',
      registrationNumber: 'RC9999999'
    },
    ADMIN_ACTOR
  );
  const verNotFound = await legalService.verifyLegalEntityWithProvider(
    { schoolId: schoolNotFound, tenantId: regNotFound.link.tenantId, legalEntityId: regNotFound.legalEntity.legalEntityId },
    ADMIN_ACTOR
  );
  assert.equal(verNotFound.providerResult.outcome, 'not_found');
  assert.equal(verNotFound.legalEntity.verificationStatus, 'failed');

  // 4. Entity name mismatch
  const schoolNameMismatch = randomUUID();
  const regNameMismatch = await legalService.registerLegalEntityAndLink(
    {
      schoolId: schoolNameMismatch,
      tenantId: randomUUID(),
      schoolRegisteredName: 'Summit College',
      jurisdictionCode: 'NG',
      entityClassification: 'incorporated_company',
      legalName: 'Summit Educational Group Ltd',
      registrationNumber: 'RC5555555'
    },
    ADMIN_ACTOR
  );
  const verNameMismatch = await legalService.verifyLegalEntityWithProvider(
    { schoolId: schoolNameMismatch, tenantId: regNameMismatch.link.tenantId, legalEntityId: regNameMismatch.legalEntity.legalEntityId },
    ADMIN_ACTOR
  );
  assert.equal(verNameMismatch.providerResult.outcome, 'mismatch');
  assert.ok(verNameMismatch.providerResult.mismatchReasons.includes('CAC_LEGAL_NAME_MISMATCH'));
  assert.equal(verNameMismatch.legalEntity.verificationStatus, 'failed');

  // 5. RC number mismatch
  const schoolRcMismatch = randomUUID();
  const regRcMismatch = await legalService.registerLegalEntityAndLink(
    {
      schoolId: schoolRcMismatch,
      tenantId: randomUUID(),
      schoolRegisteredName: 'Horizon Academy',
      jurisdictionCode: 'NG',
      entityClassification: 'incorporated_company',
      legalName: 'Horizon Academy Limited',
      registrationNumber: 'RC6666666'
    },
    ADMIN_ACTOR
  );
  const verRcMismatch = await legalService.verifyLegalEntityWithProvider(
    { schoolId: schoolRcMismatch, tenantId: regRcMismatch.link.tenantId, legalEntityId: regRcMismatch.legalEntity.legalEntityId },
    ADMIN_ACTOR
  );
  assert.equal(verRcMismatch.providerResult.outcome, 'mismatch');
  assert.ok(verRcMismatch.providerResult.mismatchReasons.includes('CAC_REGISTRATION_NUMBER_MISMATCH'));
  assert.equal(verRcMismatch.legalEntity.verificationStatus, 'failed');
});

test('A6-A10: Multi-school group under one company, government school without CAC, incorporated trustees, expired legal evidence, and duplicate registration handling', async () => {
  const { manager } = await createScmeWithPrembly();
  const fetchMock = makeMockPremblyFetch((_url, body) => ({
    json: {
      status: true,
      response_code: '00',
      verification: { status: 'VERIFIED', reference: `prembly-cac-${body.rc_number}` },
      data: {
        company_name:
          body.company_type === 'IT'
            ? 'INCORPORATED TRUSTEES OF ST PETER MISSION SCHOOLS'
            : 'CROWNBRIDGE SCHOOLS GROUP LIMITED',
        rc_number: `${body.company_type}${body.rc_number}`,
        status: 'ACTIVE'
      }
    }
  }));

  const { legalService, repository } = buildTestHarness(fetchMock, manager);

  // 6. Multiple schools under one registered company (no duplicate legal entity created!)
  const campusA = randomUUID();
  const campusB = randomUUID();
  const regA = await legalService.registerLegalEntityAndLink(
    {
      schoolId: campusA,
      tenantId: randomUUID(),
      schoolRegisteredName: 'Crownbridge Primary Ikeja',
      campusOrBranchLabel: 'Ikeja Campus',
      jurisdictionCode: 'NG',
      entityClassification: 'incorporated_company',
      legalName: 'Crownbridge Schools Group Limited',
      registrationNumber: 'RC2001001'
    },
    ADMIN_ACTOR
  );
  const regB = await legalService.registerLegalEntityAndLink(
    {
      schoolId: campusB,
      tenantId: randomUUID(),
      schoolRegisteredName: 'Crownbridge College Lekki',
      campusOrBranchLabel: 'Lekki Campus',
      jurisdictionCode: 'NG',
      entityClassification: 'incorporated_company',
      legalName: 'Crownbridge Schools Group Ltd',
      registrationNumber: 'RC2001001'
    },
    ADMIN_ACTOR
  );
  assert.equal(regB.reusedExistingEntity, true);
  assert.equal(regB.legalEntity.legalEntityId, regA.legalEntity.legalEntityId);
  assert.equal(regB.link.relationshipType, 'multi_school_group_member');
  const linkedSchools = await repository.listSchoolsForLegalEntity(regA.legalEntity.legalEntityId);
  assert.equal(linkedSchools.length, 2);

  // Duplicate institutional registration for the SAME school is blocked (409)
  await assert.rejects(
    () =>
      legalService.registerLegalEntityAndLink(
        {
          schoolId: campusA,
          tenantId: regA.link.tenantId,
          schoolRegisteredName: 'Crownbridge Primary Ikeja',
          jurisdictionCode: 'NG',
          entityClassification: 'incorporated_company',
          legalName: 'Crownbridge Schools Group Limited',
          registrationNumber: 'RC2001001'
        },
        ADMIN_ACTOR
      ),
    (err: unknown) =>
      err instanceof InstitutionalVerificationError &&
      err.code === 'DUPLICATE_SCHOOL_INSTITUTIONAL_REGISTRATION' &&
      err.httpStatus === 409
  );

  // Duplicate registration number claimed by a DIFFERENT legal entity name is blocked (409)
  await assert.rejects(
    () =>
      legalService.registerLegalEntityAndLink(
        {
          schoolId: randomUUID(),
          tenantId: randomUUID(),
          schoolRegisteredName: 'Fraudulent Clone School',
          jurisdictionCode: 'NG',
          entityClassification: 'incorporated_company',
          legalName: 'Unrelated Impostor Holdings Ltd',
          registrationNumber: 'RC2001001'
        },
        ADMIN_ACTOR
      ),
    (err: unknown) =>
      err instanceof InstitutionalVerificationError &&
      err.code === 'DUPLICATE_LEGAL_ENTITY_REGISTRATION_NUMBER' &&
      err.httpStatus === 409
  );

  // 7. Government school without CAC -> routed to manual compliance verification and verified cleanly
  const govSchoolId = randomUUID();
  const govTenantId = randomUUID();
  const govReg = await legalService.registerLegalEntityAndLink(
    {
      schoolId: govSchoolId,
      tenantId: govTenantId,
      schoolRegisteredName: 'King\'s Government Model Secondary School',
      jurisdictionCode: 'NG',
      entityClassification: 'government_institution',
      legalName: 'Lagos State Ministry of Education Public School District IV',
      evidenceDocumentRef: 'vault://gov/gazette-establishment-1982.pdf'
    },
    ADMIN_ACTOR
  );
  assert.equal(govReg.legalEntity.cacRequired, false);
  const govProvCheck = await legalService.verifyLegalEntityWithProvider(
    { schoolId: govSchoolId, tenantId: govTenantId, legalEntityId: govReg.legalEntity.legalEntityId },
    ADMIN_ACTOR
  );
  assert.equal(govProvCheck.providerResult.outcome, 'manual_verification_required');
  assert.equal(govProvCheck.legalEntity.verificationStatus, 'manual_review');

  const govManualApproved = await legalService.reviewLegalEntityManually(
    {
      schoolId: govSchoolId,
      tenantId: govTenantId,
      legalEntityId: govReg.legalEntity.legalEntityId,
      decision: 'verified',
      reviewNotes: 'Verified against official state government establishment gazette.',
      verifySchoolLink: true
    },
    ADMIN_ACTOR
  );
  assert.equal(govManualApproved.legalEntity.verificationStatus, 'verified');
  assert.equal(govManualApproved.link?.relationshipVerified, true);

  // 8. Incorporated trustees school (IT prefix)
  const missionSchoolId = randomUUID();
  const missionReg = await legalService.registerLegalEntityAndLink(
    {
      schoolId: missionSchoolId,
      tenantId: randomUUID(),
      schoolRegisteredName: 'St. Peter Mission Grammar School',
      jurisdictionCode: 'NG',
      entityClassification: 'incorporated_trustees',
      legalName: 'Incorporated Trustees of St Peter Mission Schools',
      registrationNumber: 'IT440219',
      cacCompanyType: 'IT'
    },
    ADMIN_ACTOR
  );
  assert.equal(missionReg.legalEntity.cacCompanyType, 'IT');
  const missionVer = await legalService.verifyLegalEntityWithProvider(
    { schoolId: missionSchoolId, tenantId: missionReg.link.tenantId, legalEntityId: missionReg.legalEntity.legalEntityId },
    ADMIN_ACTOR
  );
  assert.equal(missionVer.legalEntity.verificationStatus, 'verified');

  // 9. Expired legal evidence is rejected
  const expiredSchoolId = randomUUID();
  const expiredReg = await legalService.registerLegalEntityAndLink(
    {
      schoolId: expiredSchoolId,
      tenantId: randomUUID(),
      schoolRegisteredName: 'Expired Docs Academy',
      jurisdictionCode: 'NG',
      entityClassification: 'incorporated_company',
      legalName: 'Expired Docs Academy Ltd',
      registrationNumber: 'RC330011',
      evidenceDocumentRef: 'vault://cac/expired.pdf',
      evidenceExpiresAt: '2020-01-01T00:00:00.000Z'
    },
    ADMIN_ACTOR
  );
  await assert.rejects(
    () =>
      legalService.verifyLegalEntityWithProvider(
        {
          schoolId: expiredSchoolId,
          tenantId: expiredReg.link.tenantId,
          legalEntityId: expiredReg.legalEntity.legalEntityId,
          now: new Date('2026-06-01T00:00:00.000Z')
        },
        ADMIN_ACTOR
      ),
    (err: unknown) =>
      err instanceof InstitutionalVerificationError && err.code === 'LEGAL_ENTITY_EVIDENCE_EXPIRED'
  );
});

// =============================================================================
// CATEGORY B: EDUCATIONAL AUTHORIZATION TESTS
// =============================================================================

test('B1-B7: Educational authorization enforces Ministry separation from CAC, no auto-verify on upload, name matching, expiry, manual review, and multi-jurisdiction', async () => {
  const { manager } = await createScmeWithPrembly();
  const { educationService } = buildTestHarness(
    makeMockPremblyFetch(() => ({ json: { status: true, response_code: '00' } })),
    manager
  );

  const schoolId = randomUUID();
  const tenantId = randomUUID();

  // CAC certificate MUST NOT satisfy educational authorization
  await assert.rejects(
    () =>
      educationService.submitEducationalAuthorization(
        {
          schoolId,
          tenantId,
          schoolRegisteredName: 'Emerald Valley High School',
          jurisdictionCode: 'NG',
          subdivisionCode: 'Lagos',
          issuingAuthority: 'Corporate Affairs Commission (CAC)',
          certificateType: 'CAC Certificate of Incorporation',
          certificateNumber: 'RC1234567',
          schoolNameOnCertificate: 'Emerald Valley High School',
          evidenceDocumentRef: 'vault://cac/rc1234567.pdf'
        },
        ADMIN_ACTOR
      ),
    (err: unknown) =>
      err instanceof InstitutionalVerificationError &&
      err.code === 'CAC_CANNOT_SATISFY_EDUCATIONAL_AUTHORIZATION'
  );

  // Valid submission starts pending_review (NEVER auto-verified on upload!)
  const submitted = await educationService.submitEducationalAuthorization(
    {
      schoolId,
      tenantId,
      schoolRegisteredName: 'Emerald Valley High School',
      jurisdictionCode: 'NG',
      subdivisionCode: 'Lagos',
      issuingAuthority: 'Lagos State Ministry of Education (OEQA)',
      certificateType: 'School Operating Approval Certificate',
      certificateNumber: 'LASG/MOE/2025/88412',
      schoolNameOnCertificate: 'Emerald Valley High School',
      issueDate: '2025-01-10',
      expiryDate: '2028-01-10',
      evidenceDocumentRef: 'vault://moe/lasg-88412.pdf'
    },
    ADMIN_ACTOR
  );
  assert.equal(submitted.documentUploadStatus, 'uploaded_pending_verification');
  assert.equal(submitted.verificationStatus, 'pending_review');
  assert.equal(await educationService.hasActiveVerifiedEducationalAuthorization(schoolId), false);

  // Compliance review approves valid Ministry certificate
  const approved = await educationService.reviewEducationalAuthorization(
    {
      authorizationId: submitted.authorizationId,
      expectedSchoolName: 'Emerald Valley High School',
      decision: 'verified',
      reviewNotes: 'Confirmed directly against Lagos State OEQA registry.',
      now: new Date('2026-03-01T00:00:00.000Z')
    },
    ADMIN_ACTOR
  );
  assert.equal(approved.verificationStatus, 'verified');
  assert.equal(
    await educationService.hasActiveVerifiedEducationalAuthorization(
      schoolId,
      new Date('2026-03-01T00:00:00.000Z')
    ),
    true
  );

  // School name mismatch blocks approval unless explicitly overridden
  const mismatchSub = await educationService.submitEducationalAuthorization(
    {
      schoolId: randomUUID(),
      tenantId: randomUUID(),
      schoolRegisteredName: 'Brightstar College Abuja',
      jurisdictionCode: 'NG',
      subdivisionCode: 'FCT',
      issuingAuthority: 'FCT Department of Quality Assurance',
      certificateType: 'Federal Territory Approval License',
      certificateNumber: 'FCT/DQA/2025/102',
      schoolNameOnCertificate: 'Totally Different Academy Kano',
      evidenceDocumentRef: 'vault://moe/fct-102.pdf'
    },
    ADMIN_ACTOR
  );
  assert.equal(mismatchSub.verificationStatus, 'manual_review');
  await assert.rejects(
    () =>
      educationService.reviewEducationalAuthorization(
        {
          authorizationId: mismatchSub.authorizationId,
          expectedSchoolName: 'Brightstar College Abuja',
          decision: 'verified',
          reviewNotes: 'Trying to approve mismatched school name'
        },
        ADMIN_ACTOR
      ),
    (err: unknown) =>
      err instanceof InstitutionalVerificationError &&
      err.code === 'EDUCATIONAL_AUTHORIZATION_SCHOOL_NAME_MISMATCH'
  );

  // Expired educational authorization is rejected
  const expiredSub = await educationService.submitEducationalAuthorization(
    {
      schoolId: randomUUID(),
      tenantId: randomUUID(),
      schoolRegisteredName: 'Old License Grammar School',
      jurisdictionCode: 'NG',
      subdivisionCode: 'Ogun',
      issuingAuthority: 'Ogun State Ministry of Education',
      certificateType: 'Provisional Operating Approval',
      certificateNumber: 'OG/MOE/2021/44',
      schoolNameOnCertificate: 'Old License Grammar School',
      expiryDate: '2024-12-31',
      evidenceDocumentRef: 'vault://moe/og-44.pdf'
    },
    ADMIN_ACTOR
  );
  await assert.rejects(
    () =>
      educationService.reviewEducationalAuthorization(
        {
          authorizationId: expiredSub.authorizationId,
          expectedSchoolName: 'Old License Grammar School',
          decision: 'verified',
          reviewNotes: 'Attempt on expired certificate',
          now: new Date('2026-03-01T00:00:00.000Z')
        },
        ADMIN_ACTOR
      ),
    (err: unknown) =>
      err instanceof InstitutionalVerificationError &&
      err.code === 'EDUCATIONAL_AUTHORIZATION_EXPIRED'
  );

  // Unverifiable document (missing evidence reference) cannot be verified
  const noDocSub = await educationService.submitEducationalAuthorization(
    {
      schoolId: randomUUID(),
      tenantId: randomUUID(),
      schoolRegisteredName: 'Paperless School',
      jurisdictionCode: 'GB',
      issuingAuthority: 'Department for Education (DfE)',
      certificateType: 'Independent School Registration',
      certificateNumber: 'DFE-99102',
      schoolNameOnCertificate: 'Paperless School'
    },
    ADMIN_ACTOR
  );
  await assert.rejects(
    () =>
      educationService.reviewEducationalAuthorization(
        {
          authorizationId: noDocSub.authorizationId,
          expectedSchoolName: 'Paperless School',
          decision: 'verified',
          reviewNotes: 'No document uploaded'
        },
        ADMIN_ACTOR
      ),
    (err: unknown) =>
      err instanceof InstitutionalVerificationError &&
      err.code === 'EDUCATIONAL_AUTHORIZATION_EVIDENCE_REQUIRED'
  );
});

// =============================================================================
// CATEGORY C & D: GOVERNANCE, NO PROPRIETOR REQUIREMENT, DEFERRED 6-MONTH KYC & CFIPRE
// =============================================================================

test('C1-C9 & D1-D11: School without individual proprietor (Principal / Board Chairman / Gov Officer) approves & provisions while KYC is pending; 6-calendar-month deadlines, reminders, extensions, overdue restrictions without school shutdown', async () => {
  const { manager } = await createScmeWithPrembly();
  const fetchMock = makeMockPremblyFetch((url, body) => {
    if (url.endsWith('/api/v1/verification/api/cac_advance/')) {
      return {
        json: {
          status: true,
          response_code: '00',
          verification: { status: 'VERIFIED', reference: 'cac-ref-board-001' },
          data: {
            company_name: 'WESTBRIDGE COLLEGE GOVERNORS LIMITED',
            rc_number: 'RC8800221',
            status: 'ACTIVE'
          }
        }
      };
    }
    if (url.endsWith('/api/v1/verification/nin/')) {
      return {
        json: {
          status: true,
          response_code: '00',
          verification: { status: 'VERIFIED', reference: `nin-ref-${body.number}` },
          nin_data: {
            firstname: 'Amina',
            surname: 'Okafor'
          }
        }
      };
    }
    return { status: 404, json: { status: false } };
  });

  const {
    legalService,
    educationService,
    representativeService,
    orchestrator,
    policyService
  } = buildTestHarness(fetchMock, manager);

  // Exact calendar-month arithmetic verification (including month-end edge cases!)
  assert.equal(
    addCalendarMonths('2026-01-15T10:00:00.000Z', 6).toISOString(),
    '2026-07-15T10:00:00.000Z'
  );
  assert.equal(
    addCalendarMonths('2026-08-31T10:00:00.000Z', 6).toISOString(),
    '2027-02-28T10:00:00.000Z'
  );
  assert.equal(
    addCalendarMonths('2027-08-31T10:00:00.000Z', 6).toISOString(),
    '2028-02-29T10:00:00.000Z' // Leap year!
  );

  // Register a Board-governed school through its Principal + Board Chairman (NO individual proprietor!)
  const schoolId = randomUUID();
  const tenantId = randomUUID();
  const ownershipRecordId = randomUUID();

  const { legalEntity } = await legalService.registerLegalEntityAndLink(
    {
      schoolId,
      tenantId,
      schoolRegisteredName: 'Westbridge College',
      jurisdictionCode: 'NG',
      entityClassification: 'incorporated_company',
      legalName: 'Westbridge College Governors Limited',
      registrationNumber: 'RC8800221',
      evidenceDocumentRef: 'vault://cac/rc8800221.pdf'
    },
    ADMIN_ACTOR
  );
  await legalService.verifyLegalEntityWithProvider(
    { schoolId, tenantId, legalEntityId: legalEntity.legalEntityId },
    ADMIN_ACTOR
  );
  await legalService.verifySchoolEntityLink({ schoolId }, ADMIN_ACTOR);

  const edu = await educationService.submitEducationalAuthorization(
    {
      schoolId,
      tenantId,
      schoolRegisteredName: 'Westbridge College',
      jurisdictionCode: 'NG',
      subdivisionCode: 'Lagos',
      issuingAuthority: 'Lagos State Ministry of Education',
      certificateType: 'Full Operating Approval',
      certificateNumber: 'LASG/MOE/2026/7712',
      schoolNameOnCertificate: 'Westbridge College',
      evidenceDocumentRef: 'vault://moe/7712.pdf'
    },
    ADMIN_ACTOR
  );
  await educationService.reviewEducationalAuthorization(
    {
      authorizationId: edu.authorizationId,
      expectedSchoolName: 'Westbridge College',
      decision: 'verified',
      reviewNotes: 'Ministry approval confirmed.'
    },
    ADMIN_ACTOR
  );

  // Register Principal and Board Chairman — both deferring personal KYC!
  const principalRep = await representativeService.registerRepresentative(
    {
      ownershipRecordId,
      schoolId,
      tenantId,
      legalEntityId: legalEntity.legalEntityId,
      fullName: 'Dr. Amina Okafor',
      email: 'principal@westbridge.edu.ng',
      representativeRole: 'principal',
      isPrimaryLegalRepresentative: true,
      authorityEvidenceType: 'appointment_letter',
      authorityEvidenceRef: 'vault://auth/principal-appointment.pdf',
      initialKycChoice: 'verify_later'
    },
    ADMIN_ACTOR
  );
  const boardChairRep = await representativeService.registerRepresentative(
    {
      ownershipRecordId,
      schoolId,
      tenantId,
      legalEntityId: legalEntity.legalEntityId,
      fullName: 'Chief Ibrahim Bello',
      email: 'chairman@westbridge.edu.ng',
      representativeRole: 'board_chairman',
      isPrimaryLegalRepresentative: false,
      authorityEvidenceType: 'board_resolution',
      authorityEvidenceRef: 'vault://auth/board-resolution.pdf',
      initialKycChoice: 'verify_later'
    },
    ADMIN_ACTOR
  );

  // Before verifying representative authority, onboarding MUST block
  const preAuthEligibility = await orchestrator.evaluateSchoolRegistrationEligibility(schoolId);
  assert.equal(preAuthEligibility.eligibleForInstitutionalApproval, false);

  await representativeService.reviewRepresentativeAuthority(
    {
      representativeId: principalRep.representativeId,
      decision: 'verified',
      notes: 'Board-signed Principal appointment letter verified.'
    },
    ADMIN_ACTOR
  );
  await representativeService.reviewRepresentativeAuthority(
    {
      representativeId: boardChairRep.representativeId,
      decision: 'verified',
      notes: 'Board Chairman resolution verified.'
    },
    ADMIN_ACTOR
  );

  await orchestrator.establishGovernance(
    {
      schoolId,
      tenantId,
      legalEntityId: legalEntity.legalEntityId,
      governanceClassification: 'board_of_governors',
      governingBodyName: 'Westbridge Board of Governors',
      primaryRepresentativeId: principalRep.representativeId
    },
    ADMIN_ACTOR
  );

  // Approve institutional onboarding on 2026-01-31 while BOTH reps have deferred KYC ('not_started')!
  const approvalDate = new Date('2026-01-31T12:00:00.000Z');
  const approval = await orchestrator.approveInstitutionalOnboarding(
    { schoolId, approvedAt: approvalDate },
    ADMIN_ACTOR
  );
  assert.equal(approval.eligibility.eligibleForInstitutionalApproval, true);
  assert.equal(approval.eligibility.eligibleForCfipreProvisioning, true);
  assert.equal(approval.eligibility.individualProprietorRequired, false);
  assert.equal(approval.eligibility.individualKycBlockingOnboarding, false);

  // Both representatives get 6-calendar-month deadline from 2026-01-31 -> 2026-07-31
  const approvedPrincipal = approval.representatives.find(
    r => r.representativeId === principalRep.representativeId
  )!;
  const approvedChair = approval.representatives.find(
    r => r.representativeId === boardChairRep.representativeId
  )!;
  assert.equal(approvedPrincipal.identityVerificationStatus, 'pending');
  assert.equal(approvedPrincipal.identityVerificationDueAt, '2026-07-31T12:00:00.000Z');
  assert.equal(approvedChair.identityVerificationDueAt, '2026-07-31T12:00:00.000Z');

  // CFIPRE Activation Gate passes WITHOUT individual proprietor activation & while KYC is pending!
  const prevSecret = process.env.CONTROL_PLANE_SECRET;
  process.env.CONTROL_PLANE_SECRET =
    'test_cfipre_assertion_signing_secret_minimum_32_characters_long_01';
  const appInstanceId = randomUUID();
  let cfipreGate;
  try {
    const { signed: signedAssertion } = signCentralOwnershipAssertion({
      schoolInstanceId: schoolId,
      tenantId,
      applicationInstanceId: appInstanceId,
      ownershipRecordId,
      ownershipRecordVersion: 1,
      verifiedOwnerSubject: principalRep.email,
      ownershipEntityId: legalEntity.legalEntityId,
      ownershipEntityName: legalEntity.legalName,
      ownershipType: 'corporate',
      ownershipRelationship: 'board_of_governors',
      verificationStatus: 'verified',
      authorisationStatus: 'authorised',
      verificationTransactionId: 'OWN-INST-001',
      intendedOperation: 'complete_school_activation',
      ttlSeconds: 300
    });
    const minimalContract = {
      schoolId,
      tenantId,
      applicationInstanceId: appInstanceId,
      domainRequirements: { customDomainRequested: false, hostname: null, tlsRequired: false }
    } as unknown as CfipreProvisioningContractV1;

    cfipreGate = evaluateActivationGates(minimalContract, {
      f0Provisioned: true,
      siratAuthVerified: true,
      schoolIsolationVerified: true,
      localMembershipsVerified: true,
      ownershipAssertionToken: signedAssertion.assertionToken,
      proprietorActivationCompleted: false, // NO individual proprietor!
      institutionalVerificationCompleted: true,
      legalEntityVerified: true,
      educationalAuthorizationVerified: true,
      representativeAuthorityVerified: true,
      representativeKycStatus: 'pending', // Deferred KYC MUST NOT block CFIPRE!
      principalAuthorityVerified: true,
      ictAuthorityVerified: true,
      databaseVerified: true,
      storageVerified: true,
      migrationsVerified: true,
      featureAcceptanceVerified: true
    });
  } finally {
    if (prevSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = prevSecret;
  }
  assert.equal(cfipreGate.passed, true, `CFIPRE blockers: ${cfipreGate.blockers.join('; ')}`);

  // High-risk administrative operation (ownership transfer) is DENIED while KYC is pending
  const deniedDecision = await representativeService.enforceSensitiveOperationPolicy({
    representativeId: principalRep.representativeId,
    operation: 'legal_ownership_transfer',
    now: new Date('2026-03-01T00:00:00.000Z')
  });
  assert.equal(deniedDecision.allowed, false);
  assert.equal(deniedDecision.reasonCode, 'DENIED_INDIVIDUAL_KYC_REQUIRED');

  // Reminder scheduling at 30d, 14d, 7d, on-deadline
  const sweep30 = await representativeService.processComplianceDeadlinesAndReminders({
    schoolId,
    now: new Date('2026-07-02T12:00:00.000Z') // 29 days remaining -> triggers 30_days_before
  });
  assert.ok(sweep30.dispatchedReminders.some(r => r.reminderKind === '30_days_before'));
  assert.equal(sweep30.schoolsShutDown, 0);

  const sweep14 = await representativeService.processComplianceDeadlinesAndReminders({
    schoolId,
    now: new Date('2026-07-18T12:00:00.000Z') // 13 days remaining -> triggers 14_days_before
  });
  assert.ok(sweep14.dispatchedReminders.some(r => r.reminderKind === '14_days_before'));

  const sweep7 = await representativeService.processComplianceDeadlinesAndReminders({
    schoolId,
    now: new Date('2026-07-25T12:00:00.000Z') // 6 days remaining -> triggers 7_days_before
  });
  assert.ok(sweep7.dispatchedReminders.some(r => r.reminderKind === '7_days_before'));

  // Principal completes Prembly NIN KYC BEFORE deadline -> sensitive operation now allowed!
  const kycCompleted = await representativeService.verifyRepresentativeIdentity(
    {
      representativeId: principalRep.representativeId,
      schoolId,
      jurisdictionCode: 'NG',
      idType: 'nin',
      idNumber: '12345678901'
    },
    { actorIdentity: principalRep.email, actorRole: 'school_representative', schoolId, tenantId }
  );
  assert.equal(kycCompleted.representative.identityVerificationStatus, 'verified');
  const allowedAfterKyc = await representativeService.enforceSensitiveOperationPolicy({
    representativeId: principalRep.representativeId,
    operation: 'legal_ownership_transfer'
  });
  assert.equal(allowedAfterKyc.allowed, true);

  // Board Chairman misses deadline (independent deadline per representative!) -> marked overdue WITHOUT shutting down school
  const overdueSweep = await representativeService.processComplianceDeadlinesAndReminders({
    schoolId,
    now: new Date('2026-08-05T12:00:00.000Z')
  });
  assert.equal(overdueSweep.schoolsShutDown, 0);
  assert.equal(overdueSweep.newlyOverdueRepresentatives.length, 1);
  assert.equal(
    overdueSweep.newlyOverdueRepresentatives[0].representativeId,
    boardChairRep.representativeId
  );
  assert.equal(overdueSweep.newlyOverdueRepresentatives[0].identityVerificationStatus, 'overdue');
  assert.ok(overdueSweep.dispatchedReminders.some(r => r.reminderKind === 'overdue_periodic'));

  const chairOverdueDenied = await representativeService.enforceSensitiveOperationPolicy({
    representativeId: boardChairRep.representativeId,
    operation: 'change_primary_legal_representative',
    now: new Date('2026-08-05T12:00:00.000Z')
  });
  assert.equal(chairOverdueDenied.allowed, false);
  assert.equal(chairOverdueDenied.reasonCode, 'DENIED_INDIVIDUAL_KYC_OVERDUE');

  // Compliance admin grants audited 3-month extension for Board Chairman
  const extendedChair = await representativeService.grantComplianceExtension(
    {
      representativeId: boardChairRep.representativeId,
      extensionMonths: 3,
      reason: 'Board Chairman travelling abroad; passport renewal submitted.',
      now: new Date('2026-08-05T12:00:00.000Z')
    },
    ADMIN_ACTOR
  );
  assert.equal(extendedChair.identityVerificationStatus, 'pending');
  assert.equal(extendedChair.complianceRestrictionStatus, 'extended_grace_active');
  assert.equal(extendedChair.extensionUntil, '2026-11-05T12:00:00.000Z');

  // Policy invariants can NEVER be weakened
  assert.equal(policyService.getActivePolicy().restrictOrdinarySchoolOperations, false);
  assert.equal(policyService.getActivePolicy().autoShutdownSchoolOnOverdueKyc, false);
});

// =============================================================================
// CATEGORY E: SECURITY, WEBHOOKS, ANTI-SPOOFING, CROSS-TENANT & ZERO SECRET LEAKAGE
// =============================================================================

test('E1-E10: Webhook signature/replay/idempotency/monotonic checks, fail-closed unconfigured SCME, cross-school denial, client-spoofing rejection, and zero secret exposure', async () => {
  // 1. Fail-closed when Prembly credentials are NOT configured in SCME
  const unconf = await createScmeWithPrembly({ includeApiKey: false, includeWebhookSecret: false });
  const unconfHarness = buildTestHarness(
    makeMockPremblyFetch(() => ({ json: { status: true, response_code: '00' } })),
    unconf.manager
  );
  const health = await unconfHarness.provider.getHealthStatus();
  assert.equal(health.configured, false);
  assert.equal(health.liveVerified, false);
  const unconfCac = await unconfHarness.provider.verifyCorporateEntity({
    jurisdictionCode: 'NG',
    registrationNumber: 'RC1234567',
    expectedLegalName: 'Test School Ltd'
  });
  assert.equal(unconfCac.outcome, 'provider_not_configured');
  assert.equal(unconfCac.verified, false);

  // 2. Webhook signature verification, duplicate idempotency, replay rejection, and stale event protection
  const { manager } = await createScmeWithPrembly();
  const harness = buildTestHarness(
    makeMockPremblyFetch(() => ({
      json: {
        status: true,
        response_code: '00',
        verification: { status: 'VERIFIED', reference: 'tx-ref-webhook-01' },
        nin_data: { firstname: 'Chinedu', surname: 'Eze' }
      }
    })),
    manager
  );

  const schoolA = randomUUID();
  const schoolB = randomUUID();
  const tenantA = randomUUID();
  const repA = await harness.representativeService.registerRepresentative(
    {
      ownershipRecordId: randomUUID(),
      schoolId: schoolA,
      tenantId: tenantA,
      fullName: 'Chinedu Eze',
      email: 'chinedu@schoola.edu.ng',
      representativeRole: 'director',
      authorityEvidenceType: 'cac_director_or_trustee_record',
      authorityEvidenceRef: 'vault://auth/director.pdf'
    },
    ADMIN_ACTOR
  );

  // Cross-school representative access MUST be denied (403)
  await assert.rejects(
    () =>
      harness.representativeService.verifyRepresentativeIdentity(
        {
          representativeId: repA.representativeId,
          schoolId: schoolB, // Wrong school!
          idType: 'nin',
          idNumber: '12345678901'
        },
        { actorIdentity: 'attacker@schoolb.edu.ng', actorRole: 'school_representative', schoolId: schoolB }
      ),
    (err: unknown) =>
      err instanceof InstitutionalVerificationError &&
      err.code === 'CROSS_SCHOOL_REPRESENTATIVE_ACCESS_DENIED' &&
      err.httpStatus === 403
  );

  // Seed a verified transaction at T = 2026-06-01T12:00:00Z
  const tVerified = '2026-06-01T12:00:00.000Z';
  await harness.repository.saveTransaction({
    transactionId: randomUUID(),
    schoolId: schoolA,
    tenantId: tenantA,
    legalEntityId: null,
    representativeId: repA.representativeId,
    category: 'individual_kyc',
    provider: 'prembly',
    method: 'prembly_nin',
    providerReference: 'tx-ref-webhook-01',
    status: 'verified',
    evidenceRef: 'sha256-digest-only',
    reviewerActor: 'system',
    providerEventTimestamp: tVerified,
    normalizedSummary: {},
    createdAt: tVerified,
    updatedAt: tVerified
  });
  await harness.repository.saveRepresentative({
    ...repA,
    identityVerificationStatus: 'verified',
    identityVerifiedAt: tVerified
  });

  const sign = (body: string) =>
    createHmac('sha256', TEST_WEBHOOK_SECRET).update(body, 'utf8').digest('hex');

  // Invalid webhook signature MUST be rejected (401)
  const validNow = new Date('2026-06-01T12:01:00.000Z');
  const payload1 = JSON.stringify({
    event_id: 'evt-001',
    event_type: 'verification.updated',
    reference: 'tx-ref-webhook-01',
    status: 'verified',
    response_code: '00',
    timestamp: '2026-06-01T12:00:30.000Z'
  });
  const badSigRes = await harness.webhookHandler.handlePremblyWebhook({
    rawBody: payload1,
    signatureHeader: 'deadbeef00000000000000000000000000000000000000000000000000000000',
    now: validNow
  });
  assert.equal(badSigRes.httpStatus, 401);
  assert.equal(badSigRes.status, 'rejected_signature');

  // Replay attack (timestamp older than replay window) MUST be rejected (400)
  const replayPayload = JSON.stringify({
    event_id: 'evt-replay-old',
    event_type: 'verification.updated',
    reference: 'tx-ref-webhook-01',
    status: 'failed',
    timestamp: '2026-06-01T10:00:00.000Z' // 2 hours old > 300s window
  });
  const replayRes = await harness.webhookHandler.handlePremblyWebhook({
    rawBody: replayPayload,
    signatureHeader: sign(replayPayload),
    now: validNow
  });
  assert.equal(replayRes.httpStatus, 400);
  assert.equal(replayRes.status, 'rejected_replay');

  // Stale callback (within replay window, but older than stored transaction timestamp) MUST NOT downgrade verified state!
  const stalePayload = JSON.stringify({
    event_id: 'evt-stale-downgrade',
    event_type: 'verification.failed',
    reference: 'tx-ref-webhook-01',
    status: 'failed',
    timestamp: '2026-06-01T11:59:00.000Z' // 60s before tVerified!
  });
  const staleRes = await harness.webhookHandler.handlePremblyWebhook({
    rawBody: stalePayload,
    signatureHeader: sign(stalePayload),
    now: validNow
  });
  assert.equal(staleRes.status, 'stale_ignored');
  const repAfterStale = await harness.repository.getRepresentativeById(repA.representativeId);
  assert.equal(repAfterStale?.identityVerificationStatus, 'verified');

  // Valid signed webhook processes once; duplicate event_id is idempotently ignored
  const okRes1 = await harness.webhookHandler.handlePremblyWebhook({
    rawBody: payload1,
    signatureHeader: sign(payload1),
    now: validNow
  });
  assert.equal(okRes1.httpStatus, 200);
  assert.equal(okRes1.status, 'processed');

  const dupRes = await harness.webhookHandler.handlePremblyWebhook({
    rawBody: payload1,
    signatureHeader: sign(payload1),
    now: validNow
  });
  assert.equal(dupRes.httpStatus, 200);
  assert.equal(dupRes.status, 'duplicate_ignored');

  // 3. HTTP Route Security: Browser-supplied verificationStatus cannot approve school; non-admin rejected
  const app = express();
  app.use(express.json());
  const mockAuthMiddleware = {
    platformAdministrator: (req: { headers: Record<string, unknown>; trustedTenantContext?: Record<string, unknown> }, res: { status: (code: number) => { json: (body: unknown) => unknown } }, next: () => void) => {
      if (req.headers['x-test-admin'] !== 'true') {
        res.status(403).json({ success: false, code: 'FORBIDDEN' });
        return;
      }
      req.trustedTenantContext = { userId: 'super-admin@curriculumserver.com.ng', role: 'platform_super_admin' };
      next();
    },
    activeMembership: (req: { authorizedPrincipal?: Record<string, unknown> }, _res: unknown, next: () => void) => {
      req.authorizedPrincipal = { userId: 'rep@schoola.edu.ng', schoolId: schoolA, tenantId: tenantA };
      next();
    }
  } as unknown as Parameters<typeof createInstitutionalVerificationRouter>[0]['authorizationMiddleware'];

  app.use(
    '/api/v1',
    createInstitutionalVerificationRouter({
      getPool: () => null,
      authorizationMiddleware: mockAuthMiddleware,
      orchestrator: harness.orchestrator
    })
  );

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Unauthorized user rejected on platform compliance route
    const unauthRes = await fetch(`${baseUrl}/api/v1/platform/central-iam/verification/overview`);
    assert.equal(unauthRes.status, 403);

    // Client-spoofed verificationStatus rejected (403)
    const spoofRes = await fetch(
      `${baseUrl}/api/v1/platform/central-iam/verification/schools/${randomUUID()}/legal-entity`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-admin': 'true' },
        body: JSON.stringify({
          tenantId: randomUUID(),
          schoolRegisteredName: 'Spoof Academy',
          entityClassification: 'incorporated_company',
          legalName: 'Spoof Academy Ltd',
          verificationStatus: 'verified' // FORBIDDEN client spoofing!
        })
      }
    );
    assert.equal(spoofRes.status, 403);
    const spoofJson = (await spoofRes.json()) as { code: string };
    assert.equal(spoofJson.code, 'CLIENT_VERIFICATION_STATUS_FORBIDDEN');

    // Provider health response NEVER exposes raw API key or webhook secret
    const healthRes = await fetch(`${baseUrl}/api/v1/platform/central-iam/verification/provider-health`, {
      headers: { 'x-test-admin': 'true' }
    });
    const healthText = await healthRes.text();
    assert.equal(healthRes.status, 200);
    assert.doesNotMatch(healthText, new RegExp(TEST_API_KEY));
    assert.doesNotMatch(healthText, new RegExp(TEST_WEBHOOK_SECRET));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  // 4. Secret redaction & zero frontend Prembly secrets check
  const redacted = redactPremblySecrets(`x-api-key=${TEST_API_KEY} secret=${TEST_WEBHOOK_SECRET}`, [
    TEST_API_KEY,
    TEST_WEBHOOK_SECRET
  ]);
  assert.ok(!redacted.includes(TEST_API_KEY));
  assert.ok(!redacted.includes(TEST_WEBHOOK_SECRET));

  const wizardSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'SchoolRegistrationWizard.tsx'),
    'utf8'
  );
  const consoleSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'CentralSchoolOwnershipConsole.tsx'),
    'utf8'
  );
  assert.doesNotMatch(wizardSrc, /PREMBLY_API_KEY|X-API-Key|test_sk_|live_sk_/);
  assert.doesNotMatch(consoleSrc, /PREMBLY_API_KEY|X-API-Key|test_sk_|live_sk_/);

  // 5. Production capability gate recognizes all new routes cleanly
  const sampleUuid = '9f41d0eb-4bc4-4f82-a72f-951b8a8bbfb8';
  assert.equal(
    evaluateProductionCapabilityGate('GET', '/platform/central-iam/verification/overview').allowed,
    true
  );
  assert.equal(
    evaluateProductionCapabilityGate('POST', `/platform/central-iam/verification/schools/${sampleUuid}/approve-onboarding`).allowed,
    true
  );
  assert.equal(
    evaluateProductionCapabilityGate('GET', '/schools/me/verification/status').allowed,
    true
  );
  assert.equal(
    evaluateProductionCapabilityGate('POST', '/webhooks/prembly/verification').allowed,
    true
  );
});
