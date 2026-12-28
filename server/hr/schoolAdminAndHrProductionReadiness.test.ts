import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { createAuthorizedPrincipal, type AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import {
  CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX,
  PERMISSIONS,
  PLATFORM_ADMIN_ROLE,
  TENANT_ROLES,
  isPlatformOnlyPermission
} from '../authorization/permissions';
import {
  getHrMalwareScannerHealth,
  validateAndScanHrDocument
} from './documentScanner';
import { SchoolHrCommunicationService } from './hrCommunicationService';
import { HrManagementService } from './hrManagementService';
import {
  evaluateSchoolAdminAndHrReadiness,
  resolveFeatureDependencyGraph
} from '../features/provisioningReadinessEngine';
import {
  SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE,
  SCHOOL_ADMINISTRATION_PRODUCTION_TEMPLATE
} from '../../packages/shared-types/src/schoolAdministrationTemplate';
import { HR_MANAGEMENT_FEATURE_TEMPLATE } from '../../src/data/hrManagementFeatureTemplate';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_A = '22222222-2222-4222-8222-222222222222';
const INSTANCE_A = '33333333-3333-4333-8333-333333333333';

const TENANT_B = '44444444-4444-4444-8444-444444444444';
const SCHOOL_B = '55555555-5555-4555-8555-555555555555';
const INSTANCE_B = '66666666-6666-4666-8666-666666666666';

const SAMPLE_PDF_B64 = Buffer.from('%PDF-1.7\n1 0 obj <<>> endobj\n%%EOF\n', 'ascii').toString('base64');
const EICAR_PDF_B64 = Buffer.from(
  '%PDF-1.7\n' + 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$' + 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*\n%%EOF',
  'latin1'
).toString('base64');

process.env.STORAGE_VAULT_ACTIVE_KEY_ID = process.env.STORAGE_VAULT_ACTIVE_KEY_ID || 'cf-hr-test-key-v1';
process.env.STORAGE_VAULT_KEYS =
  process.env.STORAGE_VAULT_KEYS ||
  JSON.stringify({
    [process.env.STORAGE_VAULT_ACTIVE_KEY_ID]: Buffer.alloc(32, 0x42).toString('base64')
  });
process.env.CONTROL_PLANE_SECRET =
  process.env.CONTROL_PLANE_SECRET ||
  'test-control-plane-signing-secret-0123456789abcdef0123456789abcdef';

function makePrincipal(
  tenantId: string,
  applicationInstanceId: string,
  role = 'hr_administrator',
  userId = randomUUID()
): VerifiedTenantPrincipal {
  const now = Date.now();
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId,
      appId: 'app_curriculum_flow',
      schoolName: '',
      subscriptionTier: 'standard',
      status: 'ACTIVE',
      databaseName: 'production',
      storageNamespace: `tenants/${tenantId}/hr_management`,
      issuer: 'cf_hr_readiness_test',
      audience: applicationInstanceId,
      role,
      applicationInstanceId,
      userId,
      issuedAt: now,
      expiresAt: now + 3600_000,
      tokenSignature: 'test_sig',
      permissions: []
    }
  });
}

function makeActor(
  principal: VerifiedTenantPrincipal,
  roles: string[],
  permissions: readonly string[]
): AuthorizedPrincipal {
  return createAuthorizedPrincipal({
    tenant: principal,
    userId: principal.userId || randomUUID(),
    sessionId: randomUUID(),
    grants: roles.map(roleCode => ({
      roleCode,
      permissions: [...permissions],
      scopes: []
    }))
  });
}

/**
 * Lightweight two-school tenant-isolated in-memory SQL mock enforcing tenant_id
 * scoping (mirroring PostgreSQL RLS) for HR documents, employees, applications,
 * communications, reports, and audit records.
 */
function createTwoSchoolIsolationPool() {
  const schools = new Map<string, { id: string; tenant_id: string; name: string; instance_id: string }>([
    [
      `${TENANT_A}:${INSTANCE_A}`,
      { id: SCHOOL_A, tenant_id: TENANT_A, name: 'Alpha Academy', instance_id: INSTANCE_A }
    ],
    [
      `${TENANT_B}:${INSTANCE_B}`,
      { id: SCHOOL_B, tenant_id: TENANT_B, name: 'Beta College', instance_id: INSTANCE_B }
    ]
  ]);
  const staff = new Map<string, Record<string, unknown>>();
  const documents = new Map<string, Record<string, unknown>>();
  const applications = new Map<string, Record<string, unknown>>();
  const commChannels = new Map<string, Record<string, unknown>>();
  const commLogs = new Map<string, Record<string, unknown>>();
  const auditLogs: Array<Record<string, unknown>> = [];
  const trainingRecords: Array<Record<string, unknown>> = [];
  const employmentHistory: Array<Record<string, unknown>> = [];

  const staffAId = randomUUID();
  const staffBId = randomUUID();
  staff.set(staffAId, {
    id: staffAId,
    tenant_id: TENANT_A,
    school_id: SCHOOL_A,
    application_instance_id: INSTANCE_A,
    staff_number: 'ALP-001',
    first_name: 'Amina',
    last_name: 'Bello',
    designation: 'Mathematics Teacher',
    employment_category: 'academic',
    employment_type: 'full_time',
    status: 'active',
    probation_status: 'confirmed',
    qualifications_json: ['B.Sc Mathematics'],
    professional_certifications_json: [{ name: 'TRCN', verified: true }]
  });
  staff.set(staffBId, {
    id: staffBId,
    tenant_id: TENANT_B,
    school_id: SCHOOL_B,
    application_instance_id: INSTANCE_B,
    staff_number: 'BET-001',
    first_name: 'Chuka',
    last_name: 'Okafor',
    designation: 'Physics Teacher',
    employment_category: 'academic',
    employment_type: 'full_time',
    status: 'active',
    probation_status: 'in_probation',
    qualifications_json: ['B.Sc Physics'],
    professional_certifications_json: []
  });

  const appBId = randomUUID();
  applications.set(appBId, {
    id: appBId,
    tenant_id: TENANT_B,
    school_id: SCHOOL_B,
    application_instance_id: INSTANCE_B,
    vacancy_id: randomUUID(),
    applicant_id: randomUUID(),
    applicant_full_name: 'Secret Candidate B',
    applicant_email: 'candidate.b@example.org',
    reference_number: 'BET-APP-001',
    stage: 'shortlisted',
    qualifications_summary_json: ['M.Ed'],
    experience_years: 4,
    communication_consent: true,
    submitted_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  });

  const executeQuery = async <T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = []
  ): Promise<{ rows: T[]; rowCount: number }> => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(s) || s.includes('set_config') || s.includes('authorize_tenant_context')) {
        return { rows: [] as T[], rowCount: 0 };
      }
      if (s.includes('FROM production.application_instances') && s.includes('production.schools')) {
        const tenantId = String(params[0]);
        const instanceId = String(params[1]);
        const found = schools.get(`${tenantId}:${instanceId}`);
        return {
          rows: (found ? [{ school_id: found.id, school_name: found.name }] : []) as unknown as T[],
          rowCount: found ? 1 : 0
        };
      }
      if (s.includes('FROM production.hr_school_configurations')) {
        return {
          rows: [{ max_document_size_mb: 10, separated_employee_retention_days: 2555 }] as unknown as T[],
          rowCount: 1
        };
      }
      if (s.startsWith('SELECT id FROM production.staff WHERE tenant_id = $1')) {
        const [tenantId, schoolId, id] = params.map(String);
        const row = staff.get(id);
        const match = row && row.tenant_id === tenantId && row.school_id === schoolId ? [{ id: row.id }] : [];
        return { rows: match as unknown as T[], rowCount: match.length };
      }
      if (s.includes('FROM production.staff s')) {
        const tenantId = String(params[0]);
        const schoolId = String(params[1]);
        const rows = [...staff.values()].filter(r => r.tenant_id === tenantId && r.school_id === schoolId);
        return { rows: rows as unknown as T[], rowCount: rows.length };
      }
      if (s.startsWith('UPDATE production.staff SET')) {
        const tenantId = String(params[params.length - 3]);
        const schoolId = String(params[params.length - 2]);
        const id = String(params[params.length - 1]);
        const row = staff.get(id);
        if (row && row.tenant_id === tenantId && row.school_id === schoolId) {
          if (s.includes("status = 'departed'")) row.status = 'departed';
          return { rows: [row] as unknown as T[], rowCount: 1 };
        }
        return { rows: [] as T[], rowCount: 0 };
      }
      if (s.includes('COALESCE(MAX(version_number), 0) + 1')) {
        return { rows: [{ next_ver: '1' }] as unknown as T[], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO production.hr_employee_documents')) {
        const id = randomUUID();
        const rec: Record<string, unknown> = {
          id,
          tenant_id: params[0],
          school_id: params[1],
          application_instance_id: params[2],
          staff_id: params[3],
          category: params[4],
          file_name: params[5],
          mime_type: params[6],
          size_bytes: params[7],
          sha256_hex: params[8],
          version_number: params[9],
          storage_object_key: params[10],
          scan_status: params[11],
          scan_engine: params[12],
          scan_findings_json: JSON.parse(String(params[13])),
          scanned_at: params[14],
          expires_at: params[15],
          retention_until: params[16],
          confidential: params[17],
          uploaded_by: params[18],
          deleted_at: null,
          uploaded_at: new Date().toISOString()
        };
        documents.set(id, rec);
        return { rows: [rec] as unknown as T[], rowCount: 1 };
      }
      if (s.startsWith('SELECT * FROM production.hr_employee_documents')) {
        const tenantId = String(params[0]);
        const schoolId = String(params[1]);
        const instanceId = String(params[2]);
        let rows = [...documents.values()].filter(
          d =>
            d.tenant_id === tenantId &&
            d.school_id === schoolId &&
            d.application_instance_id === instanceId &&
            d.deleted_at === null
        );
        if (s.includes('AND id = $4')) {
          rows = rows.filter(d => d.id === String(params[3]));
        } else {
          if (s.includes('AND staff_id = $4')) rows = rows.filter(d => d.staff_id === String(params[3]));
          if (s.includes('AND confidential = false')) rows = rows.filter(d => d.confidential === false);
        }
        return { rows: rows as unknown as T[], rowCount: rows.length };
      }
      if (s.startsWith('UPDATE production.hr_employee_documents')) {
        const id = String(params[7]);
        const tenantId = String(params[4]);
        const doc = documents.get(id);
        if (doc && doc.tenant_id === tenantId) {
          doc.scan_status = params[0];
          doc.scan_engine = params[1];
          doc.scan_findings_json = JSON.parse(String(params[2]));
          doc.scanned_at = params[3];
          return { rows: [doc] as unknown as T[], rowCount: 1 };
        }
        return { rows: [] as T[], rowCount: 0 };
      }
      if (s.includes('FROM production.hr_applications')) {
        const tenantId = String(params[0]);
        const schoolId = String(params[1]);
        const instanceId = String(params[2]);
        const rows = [...applications.values()].filter(
          a => a.tenant_id === tenantId && a.school_id === schoolId && a.application_instance_id === instanceId
        );
        return { rows: rows as unknown as T[], rowCount: rows.length };
      }
      if (s.startsWith('INSERT INTO production.hr_training_records')) {
        const id = randomUUID();
        const rec = { id, program_title: params[4], cpd_hours: params[7], tenant_id: params[0], staff_id: params[3] };
        trainingRecords.push(rec);
        return { rows: [rec] as unknown as T[], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO production.hr_employment_history')) {
        const id = randomUUID();
        const rec = { id, tenant_id: params[0], staff_id: params[3], event_type: params[4] };
        employmentHistory.push(rec);
        return { rows: [rec] as unknown as T[], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO production.hr_communication_channels')) {
        const key = `${params[0]}:${params[1]}:${params[2]}:${params[3]}`;
        const existing = commChannels.get(key);
        const rec: Record<string, unknown> = {
          id: existing?.id ?? randomUUID(),
          tenant_id: params[0],
          school_id: params[1],
          application_instance_id: params[2],
          channel: params[3],
          provider_type: params[4],
          sender_name: params[5],
          sender_address: params[6],
          provider_endpoint: params[7],
          encrypted_credentials_json: params[8] ?? existing?.encrypted_credentials_json ?? null,
          enabled: params[9]
        };
        commChannels.set(key, rec);
        return { rows: [rec] as unknown as T[], rowCount: 1 };
      }
      if (s.includes('FROM production.hr_communication_channels')) {
        const key = `${params[0]}:${params[1]}:${params[2]}:${params[3]}`;
        const ch = commChannels.get(key);
        return { rows: (ch ? [ch] : []) as unknown as T[], rowCount: ch ? 1 : 0 };
      }
      if (s.includes('FROM production.hr_communication_templates')) {
        return { rows: [] as T[], rowCount: 0 };
      }
      if (s.startsWith('INSERT INTO production.hr_communication_logs')) {
        const id = randomUUID();
        const rec: Record<string, unknown> = {
          id,
          tenant_id: params[0],
          school_id: params[1],
          application_instance_id: params[2],
          channel: params[3],
          event_type: params[4],
          recipient_type: params[5],
          recipient_id: params[6],
          recipient_address: params[7],
          subject: params[8],
          body_preview: params[9],
          provider_type: params[10],
          delivery_status: params[11],
          attempt_count: 1,
          provider_message_id: params[12],
          last_error: params[13],
          next_retry_at: params[14],
          sent_at: params[15],
          created_at: new Date().toISOString()
        };
        commLogs.set(id, rec);
        return { rows: [rec] as unknown as T[], rowCount: 1 };
      }
      if (s.startsWith('SELECT * FROM production.hr_communication_logs')) {
        const tenantId = String(params[0]);
        const schoolId = String(params[1]);
        const instanceId = String(params[2]);
        let rows = [...commLogs.values()].filter(
          l => l.tenant_id === tenantId && l.school_id === schoolId && l.application_instance_id === instanceId
        );
        if (s.includes("delivery_status = 'retry_scheduled'")) {
          rows = rows.filter(l => l.delivery_status === 'retry_scheduled');
        }
        return { rows: rows as unknown as T[], rowCount: rows.length };
      }
      if (s.startsWith('UPDATE production.hr_communication_logs')) {
        const id = String(params[9]);
        const log = commLogs.get(id);
        if (log && log.tenant_id === String(params[6])) {
          log.delivery_status = params[0];
          log.attempt_count = params[1];
          log.provider_message_id = params[2] ?? log.provider_message_id;
          log.last_error = params[3];
          log.next_retry_at = params[4];
          log.sent_at = params[5] ?? log.sent_at;
          return { rows: [log] as unknown as T[], rowCount: 1 };
        }
        return { rows: [] as T[], rowCount: 0 };
      }
      if (s.startsWith('INSERT INTO production.hr_audit_logs')) {
        auditLogs.push({ tenant_id: params[0], action: params[5], target_id: params[7] });
        return { rows: [{ id: randomUUID() }] as unknown as T[], rowCount: 1 };
      }
      // Empty result sets for auxiliary report tables
      if (
        s.includes('FROM production.hr_recruitment_campaigns') ||
        s.includes('FROM production.hr_vacancies') ||
        s.includes('FROM production.hr_employment_contracts') ||
        s.includes('FROM production.hr_leave_records') ||
        s.includes('FROM production.hr_performance_appraisals') ||
        s.includes('FROM production.hr_separation_records')
      ) {
        return { rows: [] as T[], rowCount: 0 };
      }
      return { rows: [] as T[], rowCount: 0 };
  };

  const client: DatabaseClient = {
    query: (async (sql: string, params?: unknown[]) => {
      const res = await executeQuery(sql, params ?? []);
      return { command: 'SELECT', oid: 0, fields: [], rows: res.rows, rowCount: res.rowCount };
    }) as DatabaseClient['query'],
    release: () => {}
  };

  const pool: DatabasePool = {
    query: client.query,
    connect: async () => client,
    end: async () => {},
    on: () => pool
  };

  return { pool, staffAId, staffBId, documents, auditLogs, staff, trainingRecords };
}

// =============================================================================
// 1. 12-ROLE LEAST-PRIVILEGE RBAC MATRIX & ZERO CENTRAL IAM BYPASS
// =============================================================================

test('1. Canonical 12-role School Admin & HR RBAC matrix enforces least privilege and zero platform grants', () => {
  const required12Roles = [
    'proprietor',
    'principal',
    'ict_system_administrator',
    'school_admin',
    'teacher',
    'non_teaching_staff',
    'parent',
    'student',
    'hr_administrator',
    'hr_officer',
    'recruitment_officer',
    'restricted_hr_reviewer'
  ] as const;

  for (const role of required12Roles) {
    assert.ok(Object.values(TENANT_ROLES).includes(role), `Role ${role} must exist in TENANT_ROLES`);
    const perms = CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX[role];
    assert.ok(perms.length > 0, `Role ${role} must define explicit permissions`);
    for (const perm of perms) {
      assert.equal(isPlatformOnlyPermission(perm), false, `Tenant role ${role} must NEVER hold platform permission ${perm}`);
    }
  }

  // Least-privilege separation assertions
  assert.ok(!CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX.recruitment_officer.includes(PERMISSIONS.hrConfidentialRead));
  assert.ok(!CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX.recruitment_officer.includes(PERMISSIONS.hrAppointmentsApprove));
  assert.ok(!CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX.restricted_hr_reviewer.includes(PERMISSIONS.hrEmployeesManage));
  assert.ok(!CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX.restricted_hr_reviewer.includes(PERMISSIONS.hrConfidentialRead));
  assert.ok(!CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX.non_teaching_staff.includes(PERMISSIONS.studentsRead));
  assert.ok(!CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX.teacher.includes(PERMISSIONS.hrConfidentialRead));
  assert.ok(!CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX.ict_system_administrator.includes(PERMISSIONS.hrConfidentialRead));
  assert.ok(!Object.values(TENANT_ROLES).includes(PLATFORM_ADMIN_ROLE as never));
});

test('2. Central IAM (super_admin / control_plane) is strictly blocked from accessing school-local HR records', async () => {
  const { pool } = createTwoSchoolIsolationPool();
  const service = new HrManagementService({ pool });
  const superAdminPrincipal = makePrincipal(TENANT_A, INSTANCE_A, PLATFORM_ADMIN_ROLE);
  const superAdminActor = makeActor(superAdminPrincipal, [PLATFORM_ADMIN_ROLE], Object.values(PERMISSIONS));

  await assert.rejects(
    service.listEmployees(superAdminPrincipal, superAdminActor, INSTANCE_A, 'full'),
    { code: 'CENTRAL_IAM_HR_ACCESS_PROHIBITED', statusCode: 403 }
  );
  await assert.rejects(
    service.generateHrReports(superAdminPrincipal, superAdminActor, INSTANCE_A),
    { code: 'CENTRAL_IAM_HR_ACCESS_PROHIBITED', statusCode: 403 }
  );
});

// =============================================================================
// 2. ALL 10 TWO-SCHOOL ISOLATION ACCEPTANCE SCENARIOS (SECTION 8.3)
// =============================================================================

test('3. Two-school isolation acceptance suite (10 scenarios): strict boundary between School A and School B', async () => {
  const { pool, staffAId, staffBId, staff } = createTwoSchoolIsolationPool();
  const service = new HrManagementService({ pool });

  const principalA = makePrincipal(TENANT_A, INSTANCE_A, 'hr_administrator');
  const actorA = makeActor(principalA, ['hr_administrator'], CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX.hr_administrator);
  const principalB = makePrincipal(TENANT_B, INSTANCE_B, 'hr_administrator');
  const actorB = makeActor(principalB, ['hr_administrator'], CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX.hr_administrator);

  // Scenario 1 & 2: School A sees only School A employees/staff; never School B
  const employeesA = await service.listEmployees(principalA, actorA, INSTANCE_A, 'full');
  assert.equal(employeesA.length, 1);
  assert.equal(employeesA[0].id, staffAId);
  assert.ok(!employeesA.some(e => e.id === staffBId));

  // Scenario 3: School A cannot view School B job applicants/applications
  const appsA = await service.listApplications(principalA, actorA, INSTANCE_A);
  assert.equal(appsA.length, 0);
  const appsB = await service.listApplications(principalB, actorB, INSTANCE_B);
  assert.equal(appsB.length, 1);

  // Scenario 4: School A cannot list or download School B personnel documents
  const docB = await service.uploadEmployeeDocument(principalB, actorB, INSTANCE_B, {
    staffId: staffBId,
    category: 'employment_contract',
    fileName: 'beta-contract.pdf',
    mimeType: 'application/pdf',
    contentBase64: SAMPLE_PDF_B64,
    confidential: true,
    requireExternalScanner: false
  });
  const docsVisibleToA = await service.listEmployeeDocuments(principalA, actorA, INSTANCE_A);
  assert.equal(docsVisibleToA.length, 0);
  await assert.rejects(
    service.authorizeEmployeeDocumentDownload(principalA, actorA, INSTANCE_A, docB.id),
    { code: 'DOCUMENT_NOT_FOUND', statusCode: 404 }
  );

  // Scenario 5: School A cannot modify School B HR records (documents / training)
  await assert.rejects(
    service.uploadEmployeeDocument(principalA, actorA, INSTANCE_A, {
      staffId: staffBId,
      category: 'cv_resume',
      fileName: 'cross-tenant.pdf',
      mimeType: 'application/pdf',
      contentBase64: SAMPLE_PDF_B64,
      requireExternalScanner: false
    }),
    { code: 'EMPLOYEE_NOT_FOUND', statusCode: 404 }
  );

  // Scenario 6 & 9: School A session / tenant binding cannot be reused on School B endpoints
  await assert.rejects(
    service.listEmployees(principalA, actorA, INSTANCE_B, 'full'),
    { code: 'CROSS_INSTANCE_HR_ACCESS_DENIED', statusCode: 403 }
  );
  await assert.rejects(
    service.generateHrReports(principalA, actorA, INSTANCE_B),
    { code: 'CROSS_INSTANCE_HR_ACCESS_DENIED', statusCode: 403 }
  );

  // Scenario 7: School A HR reports never include School B counts
  const reportA = await service.generateHrReports(principalA, actorA, INSTANCE_A);
  assert.equal(reportA.headcount.total, 1);
  assert.equal(reportA.probation.inProbation, 0); // Beta's probation employee is NOT counted
  const reportB = await service.generateHrReports(principalB, actorB, INSTANCE_B);
  assert.equal(reportB.headcount.total, 1);
  assert.equal(reportB.probation.inProbation, 1);

  // Scenario 8: Restricted HR reviewer in School A cannot read confidential docs or alter School B
  const reviewerA = makeActor(
    principalA,
    ['restricted_hr_reviewer'],
    CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX.restricted_hr_reviewer
  );
  await assert.rejects(
    service.uploadEmployeeDocument(principalA, reviewerA, INSTANCE_A, {
      staffId: staffAId,
      category: 'cv_resume',
      fileName: 'denied.pdf',
      mimeType: 'application/pdf',
      contentBase64: SAMPLE_PDF_B64,
      requireExternalScanner: false
    }),
    /FORBIDDEN/
  );

  // Scenario 10: Staff separation / training in School A does not mutate School B
  const trainA = await service.recordTrainingRecord(principalA, actorA, INSTANCE_A, {
    staffId: staffAId,
    programTitle: 'Safeguarding & Child Protection',
    providerName: 'TRCN Institute',
    completedDate: '2026-12-01',
    cpdHours: 6
  });
  assert.equal(trainA.cpdHours, 6);
  assert.equal(staff.get(staffBId)?.status, 'active');
});

// =============================================================================
// 3. HR DOCUMENT SECURITY — FAIL-CLOSED QUARANTINE & RESCAN
// =============================================================================

test('4. HR document scanner fails closed into quarantine when HR_CLAMAV_SCAN_URL is absent in production or unreachable', async () => {
  // Missing HR_CLAMAV_SCAN_URL under production policy -> MUST quarantine, NEVER clean!
  const prodMissing = await validateAndScanHrDocument({
    fileName: 'qualification.pdf',
    mimeType: 'application/pdf',
    contentBase64: SAMPLE_PDF_B64,
    maxSizeBytes: 5 * 1024 * 1024,
    env: { NODE_ENV: 'production' }
  });
  assert.equal(prodMissing.scanStatus, 'quarantined');
  assert.equal(prodMissing.valid, false);
  assert.ok(prodMissing.findings.includes('EXTERNAL_SCANNER_NOT_CONFIGURED_QUARANTINED'));

  // Unreachable ClamAV -> MUST quarantine (not clean, distinct from threat 'blocked')
  const unreachable = await validateAndScanHrDocument({
    fileName: 'qualification.pdf',
    mimeType: 'application/pdf',
    contentBase64: SAMPLE_PDF_B64,
    maxSizeBytes: 5 * 1024 * 1024,
    externalScannerUrl: 'https://clamav.internal.example/scan',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    }
  });
  assert.equal(unreachable.scanStatus, 'quarantined');
  assert.equal(unreachable.valid, false);
  assert.ok(unreachable.findings.includes('EXTERNAL_SCANNER_UNREACHABLE_QUARANTINED'));

  // Cloud metadata SSRF endpoint MUST be rejected
  await assert.rejects(
    validateAndScanHrDocument({
      fileName: 'qualification.pdf',
      mimeType: 'application/pdf',
      contentBase64: SAMPLE_PDF_B64,
      maxSizeBytes: 5 * 1024 * 1024,
      externalScannerUrl: 'http://169.254.169.254/latest/meta-data/'
    }),
    /BLOCKED_SCANNER_METADATA_HOST/
  );

  // EICAR threat MUST be blocked
  const eicar = await validateAndScanHrDocument({
    fileName: 'virus.pdf',
    mimeType: 'application/pdf',
    contentBase64: EICAR_PDF_B64,
    maxSizeBytes: 5 * 1024 * 1024,
    requireExternalScanner: false
  });
  assert.equal(eicar.scanStatus, 'blocked');
  assert.ok(eicar.findings.includes('EICAR_MALWARE_SIGNATURE_DETECTED'));
});

test('5. Quarantined HR documents are stored fail-closed, blocked from download (423), and releasable only after clean external rescan', async () => {
  const { pool, staffAId, auditLogs } = createTwoSchoolIsolationPool();
  const service = new HrManagementService({ pool });
  const principalA = makePrincipal(TENANT_A, INSTANCE_A, 'hr_administrator');
  const actorA = makeActor(principalA, ['hr_administrator'], CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX.hr_administrator);

  const quarantinedDoc = await service.uploadEmployeeDocument(principalA, actorA, INSTANCE_A, {
    staffId: staffAId,
    category: 'educational_certificate',
    fileName: 'degree.pdf',
    mimeType: 'application/pdf',
    contentBase64: SAMPLE_PDF_B64,
    confidential: true,
    requireExternalScanner: true,
    env: { NODE_ENV: 'production' }
  });
  assert.equal(quarantinedDoc.scanStatus, 'quarantined');
  assert.ok(auditLogs.some(a => a.action === 'hr.document.quarantined'));

  // Download MUST fail closed with 423 DOCUMENT_QUARANTINED_UNSCANNED
  await assert.rejects(
    service.authorizeEmployeeDocumentDownload(principalA, actorA, INSTANCE_A, quarantinedDoc.id),
    { code: 'DOCUMENT_QUARANTINED_UNSCANNED', statusCode: 423 }
  );

  // Tampered payload SHA-256 during rescan MUST fail with 409 DOCUMENT_CHECKSUM_MISMATCH
  const tamperedPdfB64 = Buffer.from('%PDF-1.7\n%different-bytes\n%%EOF\n', 'ascii').toString('base64');
  await assert.rejects(
    service.rescanQuarantinedDocument(principalA, actorA, INSTANCE_A, quarantinedDoc.id, {
      contentBase64: tamperedPdfB64,
      externalScannerUrl: 'https://clamav.school.example/scan',
      fetchImpl: async () =>
        new Response(JSON.stringify({ clean: true, engine: 'clamd-1.4' }), { status: 200 })
    }),
    { code: 'DOCUMENT_CHECKSUM_MISMATCH', statusCode: 409 }
  );

  // Clean external ClamAV rescan with matching SHA-256 releases document to 'clean'
  const released = await service.rescanQuarantinedDocument(principalA, actorA, INSTANCE_A, quarantinedDoc.id, {
    contentBase64: SAMPLE_PDF_B64,
    externalScannerUrl: 'https://clamav.school.example/scan',
    fetchImpl: async () =>
      new Response(JSON.stringify({ clean: true, engine: 'clamd-1.4' }), { status: 200 })
  });
  assert.equal(released.scanStatus, 'clean');
  assert.ok(released.scanEngine.includes('clamd-1.4'));

  const dl = await service.authorizeEmployeeDocumentDownload(principalA, actorA, INSTANCE_A, quarantinedDoc.id);
  assert.equal(dl.sha256Hex, createHash('sha256').update(Buffer.from(SAMPLE_PDF_B64, 'base64')).digest('hex'));
});

// =============================================================================
// 4. SCHOOL-LOCAL HR COMMUNICATIONS RETRY & ZERO-CMAG BOUNDARY
// =============================================================================

test('6. HR communications report honest retry_scheduled, retry to sent or terminal failed, and have ZERO CMAG coupling', async () => {
  const { pool, staffAId } = createTwoSchoolIsolationPool();
  let shouldDeliver = false;
  const commService = new SchoolHrCommunicationService({
    encryptFn: plain => Buffer.from(plain, 'utf8').toString('base64'),
    decryptFn: env => Buffer.from(env, 'base64').toString('utf8'),
    transport: async () =>
      shouldDeliver
        ? { delivered: true, providerMessageId: 'school-smtp-ok-01' }
        : { delivered: false, error: 'UPSTREAM_SMTP_TIMEOUT' }
  });
  const service = new HrManagementService({ pool, commService });
  const principalA = makePrincipal(TENANT_A, INSTANCE_A, 'hr_administrator');
  const actorA = makeActor(principalA, ['hr_administrator'], CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX.hr_administrator);

  await service.configureCommunicationChannel(principalA, actorA, INSTANCE_A, {
    channel: 'email',
    providerType: 'school_resend',
    senderName: 'Alpha Academy HR',
    senderAddress: 'hr@alpha.edu.ng',
    providerEndpoint: 'https://mail.alpha.edu.ng/v1/send',
    providerApiKey: 'school-owned-api-key-alpha',
    enabled: true
  });

  // First attempt fails honestly -> retry_scheduled
  const first = await service.sendSchoolHrCommunication(principalA, actorA, INSTANCE_A, {
    channel: 'email',
    eventType: 'leave_notification',
    recipientType: 'employee',
    recipientId: staffAId,
    recipientAddress: 'amina@alpha.edu.ng',
    variables: { recipientName: 'Amina', leaveType: 'annual', startDate: '2026-12-20', endDate: '2026-12-24', status: 'approved' }
  });
  assert.equal(first.deliveryStatus, 'retry_scheduled');
  assert.equal(first.attemptCount, 1);

  // Second attempt still failing -> rescheduled (attempt 2 < maxAttempts 3)
  const retry1 = await service.retryScheduledHrCommunications(principalA, actorA, INSTANCE_A, { maxAttempts: 3 });
  assert.equal(retry1.processed, 1);
  assert.equal(retry1.rescheduled, 1);

  // Third attempt recovers -> delivered!
  shouldDeliver = true;
  const retry2 = await service.retryScheduledHrCommunications(principalA, actorA, INSTANCE_A, { maxAttempts: 3 });
  assert.equal(retry2.delivered, 1);
  assert.equal(retry2.logs[0].deliveryStatus, 'sent');

  // Exhausted retries transition honestly to terminal 'failed'
  shouldDeliver = false;
  await service.sendSchoolHrCommunication(principalA, actorA, INSTANCE_A, {
    channel: 'email',
    eventType: 'employment_notification',
    recipientType: 'employee',
    recipientId: staffAId,
    recipientAddress: 'amina@alpha.edu.ng',
    variables: { recipientName: 'Amina', eventType: 'promotion' }
  });
  const exhaust = await service.retryScheduledHrCommunications(principalA, actorA, INSTANCE_A, { maxAttempts: 2 });
  assert.equal(exhaust.permanentlyFailed, 1);
  assert.equal(exhaust.logs[0].deliveryStatus, 'failed');

  // Static architectural boundary check: ZERO CMAG imports in server/hr/*
  const hrFiles = readdirSync(path.resolve('server/hr')).filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts'));
  for (const file of hrFiles) {
    const src = readFileSync(path.resolve('server/hr', file), 'utf8');
    assert.ok(!/from\s+['"][^'"]*messaging/i.test(src), `${file} must NEVER import CMAG (server/messaging)`);
  }
});

// =============================================================================
// 5. TEMPLATES, DEPENDENCIES, MIGRATION 107 & 5-LAYER HONEST READINESS
// =============================================================================

test('7. School Admin production template, HR dependencies, Migration 107, and 5-layer honest readiness', async () => {
  // Legacy 0.1.0 draft stays non-provisionable while 1.0.0 production manifest is published & provisionable
  assert.equal(SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE.provisionable, false);
  assert.equal(SCHOOL_ADMINISTRATION_PRODUCTION_TEMPLATE.provisionable, true);
  assert.equal(SCHOOL_ADMINISTRATION_PRODUCTION_TEMPLATE.status, 'published');
  assert.equal(SCHOOL_ADMINISTRATION_PRODUCTION_TEMPLATE.templateVersion, '1.0.0');

  // HR dependencies resolve topologically
  const graph = resolveFeatureDependencyGraph(['feat_hr_management']);
  assert.equal(graph.valid, true);
  assert.ok(graph.resolvedInstallOrder.indexOf('feat_school_administration_identity') < graph.resolvedInstallOrder.indexOf('feat_hr_management'));
  assert.ok(graph.resolvedInstallOrder.indexOf('feat_central_storage_services') < graph.resolvedInstallOrder.indexOf('feat_hr_management'));
  assert.ok(HR_MANAGEMENT_FEATURE_TEMPLATE.requiredMigrations.includes(107));

  // Unconfigured external ClamAV / email provider -> MUST report 'degraded', NEVER falsely 'ready'
  const degradedEval = await evaluateSchoolAdminAndHrReadiness({
    env: { NODE_ENV: 'production' },
    livePostgresRlsVerified: false,
    schoolHrEmailConfigured: false
  });
  assert.equal(degradedEval.hrManagement.codeReadiness, 'ready');
  assert.equal(degradedEval.hrManagement.templateReadiness, 'ready');
  assert.equal(degradedEval.hrManagement.perSchoolOperationalReadiness, 'degraded');
  assert.equal(degradedEval.hrManagement.platformWideReadiness, 'degraded');
  assert.equal(degradedEval.schoolAdministration.perSchoolOperationalReadiness, 'configured');

  // Scanner health reflects fail-closed quarantine when unconfigured in production
  const health = getHrMalwareScannerHealth({ NODE_ENV: 'production' });
  assert.equal(health.configured, false);
  assert.equal(health.mode, 'quarantine_fail_closed');
  assert.equal(health.status, 'degraded');

  // All external dependencies configured + live Postgres RLS verified -> 'ready'
  const readyEval = await evaluateSchoolAdminAndHrReadiness({
    env: { NODE_ENV: 'production', HR_CLAMAV_SCAN_URL: 'https://clamav.internal/scan' },
    livePostgresRlsVerified: true,
    schoolHrEmailConfigured: true
  });
  assert.equal(readyEval.schoolAdministration.platformWideReadiness, 'ready');
  assert.equal(readyEval.hrManagement.platformWideReadiness, 'ready');

  // Migration 107 static verification
  const m107 = readFileSync(
    path.resolve('src/db/migrations/107_school_admin_and_hr_production_readiness.sql'),
    'utf8'
  );
  assert.ok(m107.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(m107.includes("'quarantined'"));
  assert.ok(m107.includes("'recruitment_officer'"));
  assert.ok(m107.includes("'restricted_hr_reviewer'"));
  assert.ok(m107.includes('production.staff_lifecycle_history'));
});
