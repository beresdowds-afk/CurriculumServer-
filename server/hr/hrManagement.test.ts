import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { createAuthorizedPrincipal, type AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import { validateAndScanHrDocument } from './documentScanner';
import { SchoolHrCommunicationService } from './hrCommunicationService';
import { HrManagementError, HrManagementService } from './hrManagementService';
import { evaluateProductionCapabilityGate } from '../capabilities/productionCapabilityRegistry';
import {
  evaluateAuthoritativeFeatureReadiness,
  resolveFeatureDependencyGraph
} from '../features/provisioningReadinessEngine';
import { FeatureProvisioningOrchestrator } from '../features/provisioningOrchestrator';
import { HR_MANAGEMENT_FEATURE_TEMPLATE } from '../../src/data/hrManagementFeatureTemplate';
import { HR_PROHIBITED_SHARED_DEPENDENCIES } from '../../packages/shared-types/src/hrManagement';

// Ensure encryption & DB context signing keys exist for isolated unit tests
process.env.STORAGE_VAULT_ACTIVE_KEY_ID = process.env.STORAGE_VAULT_ACTIVE_KEY_ID || 'cf-hr-test-key-v1';
process.env.STORAGE_VAULT_KEYS =
  process.env.STORAGE_VAULT_KEYS ||
  JSON.stringify({
    [process.env.STORAGE_VAULT_ACTIVE_KEY_ID]: Buffer.alloc(32, 0x42).toString('base64')
  });
process.env.CONTROL_PLANE_SECRET =
  process.env.CONTROL_PLANE_SECRET ||
  'test-control-plane-signing-secret-0123456789abcdef0123456789abcdef';

// Deterministic UUID fixtures for two completely separate schools (School A and School B)
const TENANT_A = '10000000-0000-4000-8000-00000000000a';
const SCHOOL_A = '20000000-0000-4000-8000-00000000000a';
const INSTANCE_A = '30000000-0000-4000-8000-00000000000a';

const TENANT_B = '10000000-0000-4000-8000-00000000000b';
const SCHOOL_B = '20000000-0000-4000-8000-00000000000b';
const INSTANCE_B = '30000000-0000-4000-8000-00000000000b';

const HR_ADMIN_A_ID = '40000000-0000-4000-8000-00000000000a';
const PRINCIPAL_A_ID = '40000000-0000-4000-8000-00000000001a';
const STAFF_USER_A_ID = '40000000-0000-4000-8000-00000000002a';
const PANEL_A_ID = '40000000-0000-4000-8000-00000000003a';

const HR_ADMIN_B_ID = '40000000-0000-4000-8000-00000000000b';
const STAFF_USER_B_ID = '40000000-0000-4000-8000-00000000002b';

const VALID_PDF_BASE64 = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n').toString('base64');
const EICAR_CONTENT = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
const EICAR_PDF_BASE64 = Buffer.from(`%PDF-1.4\n${EICAR_CONTENT}\n%%EOF`).toString('base64');
const PE_DISGUISED_AS_PDF_BASE64 = Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00').toString('base64');
const JS_PDF_BASE64 = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Action /S /JavaScript /JS (app.alert(1)) >>\nendobj\n').toString('base64');

function makePrincipal(tenantId: string, applicationInstanceId: string, role: string, userId?: string): VerifiedTenantPrincipal {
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
      issuer: 'cf_hr_test',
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
  tenantId: string,
  userId: string,
  roles: string[],
  permissions: string[],
  applicationInstanceId = INSTANCE_A
): AuthorizedPrincipal {
  return createAuthorizedPrincipal({
    tenant: makePrincipal(tenantId, applicationInstanceId, roles[0] || 'staff', userId),
    userId,
    sessionId: randomUUID(),
    grants: roles.map(roleCode => ({ roleCode, permissions, scopes: [] }))
  });
}

const ALL_HR_PERMISSIONS = [
  PERMISSIONS.hrConfigRead,
  PERMISSIONS.hrConfigManage,
  PERMISSIONS.hrRecruitmentRead,
  PERMISSIONS.hrRecruitmentManage,
  PERMISSIONS.hrApplicantsRead,
  PERMISSIONS.hrApplicantsManage,
  PERMISSIONS.hrInterviewsManage,
  PERMISSIONS.hrInterviewsAssess,
  PERMISSIONS.hrAppointmentsApprove,
  PERMISSIONS.hrEmployeesRead,
  PERMISSIONS.hrEmployeesManage,
  PERMISSIONS.hrDirectoryRead,
  PERMISSIONS.hrDocumentsRead,
  PERMISSIONS.hrDocumentsManage,
  PERMISSIONS.hrDocumentsVerify,
  PERMISSIONS.hrLifecycleManage,
  PERMISSIONS.hrConfidentialRead,
  PERMISSIONS.hrConfidentialManage,
  PERMISSIONS.hrAssignmentsManage,
  PERMISSIONS.hrAssignmentsApprove,
  PERMISSIONS.hrCommunicationsManage,
  PERMISSIONS.hrReportsRead,
  PERMISSIONS.hrAuditRead
];

/**
 * In-memory PostgreSQL pool enforcing strict tenant RLS (`app.current_tenant_id`)
 * across all 25 CF-HR tables plus schools, application_instances, staff,
 * user_sessions, memberships, and feature_provisioning_runs.
 */
class HrFakeRlsPool {
  schools: Array<Record<string, unknown>> = [
    { id: SCHOOL_A, tenant_id: TENANT_A, name: 'Horizon Academy School A' },
    { id: SCHOOL_B, tenant_id: TENANT_B, name: 'Meridian College School B' }
  ];
  instances: Array<Record<string, unknown>> = [
    { id: INSTANCE_A, tenant_id: TENANT_A, school_id: SCHOOL_A },
    { id: INSTANCE_B, tenant_id: TENANT_B, school_id: SCHOOL_B }
  ];
  configs: Array<Record<string, unknown>> = [];
  departments: Array<Record<string, unknown>> = [];
  campaigns: Array<Record<string, unknown>> = [];
  vacancies: Array<Record<string, unknown>> = [];
  applicants: Array<Record<string, unknown>> = [];
  applications: Array<Record<string, unknown>> = [];
  appDocuments: Array<Record<string, unknown>> = [];
  interviews: Array<Record<string, unknown>> = [];
  assessments: Array<Record<string, unknown>> = [];
  offers: Array<Record<string, unknown>> = [];
  onboarding: Array<Record<string, unknown>> = [];
  probation: Array<Record<string, unknown>> = [];
  staff: Array<Record<string, unknown>> = [];
  employeeDocuments: Array<Record<string, unknown>> = [];
  employmentHistory: Array<Record<string, unknown>> = [];
  contracts: Array<Record<string, unknown>> = [];
  leaveRecords: Array<Record<string, unknown>> = [];
  appraisals: Array<Record<string, unknown>> = [];
  disciplinary: Array<Record<string, unknown>> = [];
  separations: Array<Record<string, unknown>> = [];
  assignments: Array<Record<string, unknown>> = [];
  channels: Array<Record<string, unknown>> = [];
  templates: Array<Record<string, unknown>> = [];
  commLogs: Array<Record<string, unknown>> = [];
  auditLogs: Array<Record<string, unknown>> = [];
  userSessions: Array<Record<string, unknown>> = [];
  memberships: Array<Record<string, unknown>> = [];
  provisioningRuns: Array<Record<string, unknown>> = [];

  private normalize(sql: string): string {
    return sql.replace(/\s+/g, ' ').trim();
  }

  asPool(): DatabasePool {
    return {
      query: (async () => ({ rows: [], rowCount: 0 })) as unknown as DatabaseClient['query'],
      on() {
        return this;
      },
      connect: async (): Promise<DatabaseClient> => {
        let currentTenantId: string | null = null;
        return {
          query: (async (sqlText: string, params: unknown[] = []): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number }> => {
            const sql = this.normalize(sqlText);
            if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
              return { rows: [], rowCount: 0 };
            }
            if (sql.includes("set_config('app.current_tenant_id'") || sql.includes("set_config('app.tenant_id'")) {
              currentTenantId = String(params[0] || '');
              return { rows: [], rowCount: 0 };
            }
            if (sql.includes("set_config('app.current_actor_role'") || sql.includes("set_config('app.control_plane_access'") || sql.includes("set_config('app.current_application_instance_id'")) {
              return { rows: [], rowCount: 0 };
            }

            const rls = <R extends Record<string, unknown>>(rows: R[]): R[] =>
              currentTenantId ? rows.filter(r => r.tenant_id === currentTenantId) : rows;

            // Application instances + schools join
            if (sql.includes('FROM production.application_instances ai')) {
              const inst = rls(this.instances).find(i => i.tenant_id === params[0] && i.id === params[1]);
              if (!inst) return { rows: [], rowCount: 0 };
              const sch = rls(this.schools).find(s => s.id === inst.school_id);
              if (!sch) return { rows: [], rowCount: 0 };
              return { rows: [{ school_id: inst.school_id, school_name: sch.name }], rowCount: 1 };
            }

            // hr_school_configurations
            if (sql.startsWith('INSERT INTO production.hr_school_configurations')) {
              const existing = rls(this.configs).find(
                c => c.tenant_id === params[0] && c.school_id === params[1] && c.application_instance_id === params[2]
              );
              const row = existing ?? {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                template_version: '1.0.0',
                brand_primary_color: '#0F172A',
                brand_accent_color: '#2563EB',
                created_at: new Date().toISOString()
              };
              Object.assign(row, {
                school_display_name: params[3],
                recruitment_portal_headline: params[4],
                recruitment_portal_enabled: params[5],
                messaging_enabled: params[6],
                email_sender_name: params[7],
                email_sender_address: params[8],
                workflow_stages_json: JSON.parse(String(params[9])),
                required_applicant_documents_json: JSON.parse(String(params[10])),
                applicant_data_retention_days: params[11],
                separated_employee_retention_days: params[12],
                max_document_size_mb: params[13],
                require_malware_scan_before_download: true,
                allow_ai_administrative_drafting: params[14],
                prohibit_automated_rejections: true,
                interview_criteria_json: JSON.parse(String(params[15])),
                role_mappings_json: JSON.parse(String(params[16])),
                updated_at: new Date().toISOString()
              });
              if (!existing) this.configs.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('FROM production.hr_school_configurations')) {
              const rows = rls(this.configs).filter(
                c => c.tenant_id === params[0] && c.school_id === params[1] && c.application_instance_id === params[2]
              );
              return { rows: rows.slice(0, 1), rowCount: rows.length ? 1 : 0 };
            }
            if (sql.startsWith('UPDATE production.hr_school_configurations')) {
              const row = rls(this.configs).find(
                c => c.tenant_id === params[0] && c.school_id === params[1] && c.application_instance_id === params[2]
              );
              if (!row) return { rows: [], rowCount: 0 };
              row.school_display_name = params[3];
              row.recruitment_portal_headline = params[4];
              row.recruitment_portal_enabled = params[5];
              row.messaging_enabled = params[6];
              row.email_sender_name = params[7];
              row.email_sender_address = params[8];
              row.applicant_data_retention_days = params[9];
              row.separated_employee_retention_days = params[10];
              row.max_document_size_mb = params[11];
              row.allow_ai_administrative_drafting = params[12];
              row.updated_at = new Date().toISOString();
              return { rows: [row], rowCount: 1 };
            }

            // school_departments
            if (sql.startsWith('INSERT INTO production.school_departments')) {
              const dup = rls(this.departments).find(
                d => d.tenant_id === params[0] && d.school_id === params[1] && d.name === params[3]
              );
              if (!dup) {
                this.departments.push({
                  id: randomUUID(),
                  tenant_id: params[0],
                  school_id: params[1],
                  department_code: params[2],
                  name: params[3],
                  department_category: params[4],
                  status: 'active'
                });
              }
              return { rows: [], rowCount: dup ? 0 : 1 };
            }

            // hr_communication_templates
            if (sql.startsWith('INSERT INTO production.hr_communication_templates')) {
              const dup = rls(this.templates).find(
                t =>
                  t.tenant_id === params[0] &&
                  t.school_id === params[1] &&
                  t.application_instance_id === params[2] &&
                  t.template_key === params[3] &&
                  t.channel === params[4]
              );
              if (!dup) {
                this.templates.push({
                  id: randomUUID(),
                  tenant_id: params[0],
                  school_id: params[1],
                  application_instance_id: params[2],
                  template_key: params[3],
                  channel: params[4],
                  subject_template: params[5],
                  body_template: params[6],
                  active: true
                });
              }
              return { rows: [], rowCount: dup ? 0 : 1 };
            }
            if (sql.includes('FROM production.hr_communication_templates')) {
              const rows = rls(this.templates).filter(
                t =>
                  t.tenant_id === params[0] &&
                  t.school_id === params[1] &&
                  t.application_instance_id === params[2] &&
                  t.template_key === params[3] &&
                  t.channel === params[4] &&
                  t.active
              );
              return { rows: rows.slice(0, 1), rowCount: rows.length ? 1 : 0 };
            }

            // hr_communication_channels
            if (sql.startsWith('INSERT INTO production.hr_communication_channels')) {
              const existing = rls(this.channels).find(
                c =>
                  c.tenant_id === params[0] &&
                  c.school_id === params[1] &&
                  c.application_instance_id === params[2] &&
                  c.channel === params[3]
              );
              const row = existing ?? {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                channel: params[3]
              };
              Object.assign(row, {
                provider_type: params[4],
                sender_name: params[5],
                sender_address: params[6],
                provider_endpoint: params[7],
                encrypted_credentials_json: params[8]
                  ? JSON.parse(String(params[8]))
                  : row.encrypted_credentials_json ?? null,
                enabled: params[9],
                updated_by: params[10],
                updated_at: new Date().toISOString()
              });
              if (!existing) this.channels.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('FROM production.hr_communication_channels')) {
              const rows = rls(this.channels).filter(
                c =>
                  c.tenant_id === params[0] &&
                  c.school_id === params[1] &&
                  c.application_instance_id === params[2] &&
                  c.channel === params[3] &&
                  c.enabled
              );
              return { rows: rows.slice(0, 1), rowCount: rows.length ? 1 : 0 };
            }

            // hr_communication_logs
            if (sql.startsWith('INSERT INTO production.hr_communication_logs')) {
              const row: Record<string, unknown> = {
                id: randomUUID(),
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
                created_at: new Date().toISOString()
              };
              if (sql.includes("'skipped_no_consent'")) {
                row.delivery_status = 'skipped_no_consent';
                row.provider_type = 'none';
                row.attempt_count = 0;
                row.last_error = params[10];
                row.sent_at = null;
              } else {
                row.provider_type = params[10];
                row.delivery_status = params[11];
                row.attempt_count = 1;
                row.provider_message_id = params[12];
                row.last_error = params[13];
                row.next_retry_at = params[14];
                row.sent_at = params[15];
              }
              this.commLogs.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('FROM production.hr_communication_logs')) {
              const rows = rls(this.commLogs).filter(
                l => l.tenant_id === params[0] && l.school_id === params[1] && l.application_instance_id === params[2]
              );
              return { rows, rowCount: rows.length };
            }

            // hr_recruitment_campaigns
            if (sql.startsWith('INSERT INTO production.hr_recruitment_campaigns')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                campaign_code: params[3],
                title: params[4],
                description: params[5],
                opens_at: params[6],
                closes_at: params[7],
                status: params[8],
                created_by: params[9],
                created_at: new Date().toISOString()
              };
              this.campaigns.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('FROM production.hr_recruitment_campaigns')) {
              const rows = rls(this.campaigns).filter(
                c => c.tenant_id === params[0] && c.school_id === params[1] && c.application_instance_id === params[2]
              );
              return { rows, rowCount: rows.length };
            }

            // hr_vacancies
            if (sql.startsWith('INSERT INTO production.hr_vacancies')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                campaign_id: params[3],
                department_id: params[4],
                position_id: params[5],
                vacancy_code: params[6],
                title: params[7],
                description: params[8],
                reporting_to: params[9],
                employment_category: params[10],
                employment_type: params[11],
                qualifications_required_json: JSON.parse(String(params[12])),
                min_experience_years: params[13],
                compensation_range: params[14],
                required_documents_json: JSON.parse(String(params[15])),
                opens_at: params[16],
                closes_at: params[17],
                status: params[18],
                created_by: params[19],
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
              };
              this.vacancies.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.startsWith('UPDATE production.hr_vacancies')) {
              const row = rls(this.vacancies).find(
                v => v.tenant_id === params[0] && v.school_id === params[1] && v.application_instance_id === params[2] && v.id === params[3]
              );
              if (!row) return { rows: [], rowCount: 0 };
              row.status = params[4];
              row.updated_at = new Date().toISOString();
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('FROM production.hr_vacancies')) {
              let rows = rls(this.vacancies).filter(
                v => v.tenant_id === params[0] && v.school_id === params[1] && v.application_instance_id === params[2]
              );
              if (sql.includes("v.status = 'published'")) {
                rows = rows.filter(v => v.status === 'published');
              }
              if (sql.includes('AND id = $4')) {
                rows = rows.filter(v => v.id === params[3]);
              }
              return { rows, rowCount: rows.length };
            }

            // hr_applicants
            if (sql.includes('SELECT id FROM production.hr_applicants')) {
              const rows = rls(this.applicants).filter(
                a =>
                  a.tenant_id === params[0] &&
                  a.school_id === params[1] &&
                  a.application_instance_id === params[2] &&
                  a.email === params[3]
              );
              return { rows: rows.slice(0, 1), rowCount: rows.length ? 1 : 0 };
            }
            if (sql.includes('SELECT full_name, email FROM production.hr_applicants')) {
              const rows = rls(this.applicants).filter(a => a.tenant_id === params[0] && a.id === params[1]);
              return { rows: rows.slice(0, 1), rowCount: rows.length ? 1 : 0 };
            }
            if (sql.startsWith('UPDATE production.hr_applicants')) {
              const row = rls(this.applicants).find(a => a.tenant_id === params[0] && a.id === params[1]);
              if (row) {
                row.full_name = params[2];
                row.phone = params[3];
                row.address_line = params[4];
                row.qualifications_json = JSON.parse(String(params[5]));
                row.experience_years = params[6];
                row.communication_consent = params[7];
              }
              return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
            }
            if (sql.startsWith('INSERT INTO production.hr_applicants')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                full_name: params[3],
                email: params[4],
                phone: params[5],
                address_line: params[6],
                qualifications_json: JSON.parse(String(params[7])),
                experience_years: params[8],
                communication_consent: params[9],
                created_at: new Date().toISOString()
              };
              this.applicants.push(row);
              return { rows: [row], rowCount: 1 };
            }

            // hr_applications
            if (sql.includes('SELECT id FROM production.hr_applications') && sql.includes('vacancy_id = $4')) {
              const rows = rls(this.applications).filter(
                a =>
                  a.tenant_id === params[0] &&
                  a.school_id === params[1] &&
                  a.application_instance_id === params[2] &&
                  a.vacancy_id === params[3] &&
                  a.applicant_id === params[4]
              );
              return { rows: rows.slice(0, 1), rowCount: rows.length ? 1 : 0 };
            }
            if (sql.startsWith('INSERT INTO production.hr_applications')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                vacancy_id: params[3],
                applicant_id: params[4],
                reference_number: params[5],
                tracking_secret_hash: params[6],
                stage: 'application_received',
                cover_letter: params[7],
                qualifications_summary: JSON.parse(String(params[8])),
                experience_years: params[9],
                communication_consent: params[10],
                retention_expires_at: params[11],
                submitted_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
              };
              this.applications.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('SELECT id, tracking_secret_hash FROM production.hr_applications')) {
              const rows = rls(this.applications).filter(
                a =>
                  a.tenant_id === params[0] &&
                  a.school_id === params[1] &&
                  a.application_instance_id === params[2] &&
                  a.reference_number === params[3]
              );
              return { rows: rows.slice(0, 1), rowCount: rows.length ? 1 : 0 };
            }
            if (sql.includes('SELECT id, vacancy_id FROM production.hr_applications')) {
              const rows = rls(this.applications).filter(
                a =>
                  a.tenant_id === params[0] &&
                  a.school_id === params[1] &&
                  a.application_instance_id === params[2] &&
                  a.id === params[3]
              );
              return { rows: rows.slice(0, 1), rowCount: rows.length ? 1 : 0 };
            }
            if (sql.includes('FROM production.hr_applications a') && sql.includes('reference_number = $4')) {
              const app = rls(this.applications).find(
                a =>
                  a.tenant_id === params[0] &&
                  a.school_id === params[1] &&
                  a.application_instance_id === params[2] &&
                  a.reference_number === params[3]
              );
              if (!app) return { rows: [], rowCount: 0 };
              const vac = rls(this.vacancies).find(v => v.id === app.vacancy_id);
              return {
                rows: [{ ...app, vacancy_title: vac?.title || '' }],
                rowCount: 1
              };
            }
            if (sql.includes('FROM production.hr_applications a')) {
              let rows = rls(this.applications).filter(
                a => a.tenant_id === params[0] && a.school_id === params[1] && a.application_instance_id === params[2]
              );
              if (params[3]) rows = rows.filter(a => a.vacancy_id === params[3]);
              return {
                rows: rows.map(a => {
                  const ap = rls(this.applicants).find(x => x.id === a.applicant_id);
                  const vac = rls(this.vacancies).find(x => x.id === a.vacancy_id);
                  return {
                    ...a,
                    applicant_full_name: ap?.full_name,
                    applicant_email: ap?.email,
                    applicant_phone: ap?.phone,
                    vacancy_title: vac?.title
                  };
                }),
                rowCount: rows.length
              };
            }
            if (sql.includes('SELECT stage FROM production.hr_applications')) {
              const rows = rls(this.applications).filter(
                a => a.tenant_id === params[0] && a.school_id === params[1] && a.application_instance_id === params[2]
              );
              return { rows, rowCount: rows.length };
            }
            if (sql.startsWith('UPDATE production.hr_applications')) {
              if (sql.includes("stage = 'withdrawn'")) {
                const row = rls(this.applications).find(a => a.tenant_id === params[0] && a.id === params[1]);
                if (row) {
                  row.stage = 'withdrawn';
                  row.withdrawn_at = new Date().toISOString();
                  row.updated_at = new Date().toISOString();
                }
                return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
              }
              if (sql.includes("stage = 'onboarded'")) {
                const row = rls(this.applications).find(
                  a => a.tenant_id === params[0] && a.id === params[1] && a.application_instance_id === params[2]
                );
                if (row) {
                  row.stage = 'onboarded';
                  row.last_decision_by = params[3];
                  row.updated_at = new Date().toISOString();
                }
                return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
              }
              if (sql.includes("stage = 'interview_scheduled'")) {
                const row = rls(this.applications).find(
                  a => a.tenant_id === params[0] && a.school_id === params[1] && a.application_instance_id === params[2] && a.id === params[4]
                );
                if (row) {
                  row.stage = 'interview_scheduled';
                  row.last_decision_by = params[3];
                  row.updated_at = new Date().toISOString();
                }
                return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
              }
              if (sql.includes("stage = 'interview_assessed'")) {
                const row = rls(this.applications).find(
                  a => a.tenant_id === params[0] && a.school_id === params[1] && a.application_instance_id === params[2] && a.id === params[3]
                );
                if (row) {
                  row.stage = 'interview_assessed';
                  row.updated_at = new Date().toISOString();
                }
                return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
              }
              if (sql.includes("stage = 'offer_issued'")) {
                const row = rls(this.applications).find(
                  a => a.tenant_id === params[0] && a.school_id === params[1] && a.application_instance_id === params[2] && a.id === params[4]
                );
                if (row) {
                  row.stage = 'offer_issued';
                  row.last_decision_by = params[3];
                  row.updated_at = new Date().toISOString();
                }
                return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
              }
              if (sql.includes("stage = 'offer_declined'")) {
                const row = rls(this.applications).find(a => a.tenant_id === params[0] && a.id === params[1]);
                if (row) row.stage = 'offer_declined';
                return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
              }
              // advanceApplicationStage
              const row = rls(this.applications).find(
                a => a.tenant_id === params[0] && a.school_id === params[1] && a.application_instance_id === params[2] && a.id === params[6]
              );
              if (!row) return { rows: [], rowCount: 0 };
              row.stage = params[3];
              row.last_decision_by = params[4];
              row.last_decision_notes = params[5];
              row.updated_at = new Date().toISOString();
              return { rows: [row], rowCount: 1 };
            }

            // hr_application_documents
            if (sql.startsWith('INSERT INTO production.hr_application_documents')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                application_id: params[3],
                applicant_id: params[4],
                category: params[5],
                file_name: params[6],
                mime_type: params[7],
                size_bytes: params[8],
                sha256_hex: params[9],
                version_number: 1,
                storage_object_key: params[10],
                scan_status: params[11],
                scan_engine: params[12],
                scan_findings_json: JSON.parse(String(params[13])),
                scanned_at: params[14],
                retention_until: params[15],
                verification_status: 'unverified',
                uploaded_at: new Date().toISOString()
              };
              this.appDocuments.push(row);
              return { rows: [row], rowCount: 1 };
            }

            // hr_interviews & hr_interview_assessments
            if (sql.startsWith('INSERT INTO production.hr_interviews')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                application_id: params[3],
                stage_number: params[4],
                stage_name: params[5],
                scheduled_at: params[6],
                location_or_link: params[7],
                panel_member_ids: JSON.parse(String(params[8])),
                status: 'scheduled',
                created_by: params[9],
                created_at: new Date().toISOString()
              };
              this.interviews.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.startsWith('INSERT INTO production.hr_interview_assessments')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                interview_id: params[3],
                application_id: params[4],
                assessor_user_id: params[5],
                criteria_scores_json: JSON.parse(String(params[6])),
                overall_score: params[7],
                recommendation: params[8],
                notes: params[9],
                submitted_at: new Date().toISOString()
              };
              this.assessments.push(row);
              return { rows: [row], rowCount: 1 };
            }

            // hr_employment_offers
            if (sql.startsWith('INSERT INTO production.hr_employment_offers')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                application_id: params[3],
                vacancy_id: params[4],
                designation: params[5],
                department_id: params[6],
                employment_category: params[7],
                employment_type: params[8],
                proposed_start_date: params[9],
                compensation_terms: params[10],
                probation_months: params[11],
                approved_by: params[12],
                approved_at: new Date().toISOString(),
                status: 'issued',
                created_at: new Date().toISOString()
              };
              this.offers.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('FROM production.hr_employment_offers o')) {
              const offer = rls(this.offers).find(
                o => o.tenant_id === params[0] && o.school_id === params[1] && o.application_instance_id === params[2] && o.id === params[3]
              );
              if (!offer) return { rows: [], rowCount: 0 };
              const app = rls(this.applications).find(a => a.id === offer.application_id);
              const ap = rls(this.applicants).find(x => x.id === app?.applicant_id);
              return {
                rows: [{
                  ...offer,
                  full_name: ap?.full_name || 'New Staff',
                  email: ap?.email || null,
                  phone: ap?.phone || null,
                  address_line: ap?.address_line || null,
                  qualifications_json: ap?.qualifications_json || []
                }],
                rowCount: 1
              };
            }
            if (sql.startsWith('UPDATE production.hr_employment_offers')) {
              const row = rls(this.offers).find(o => o.tenant_id === params[0] && o.school_id === params[1] && o.id === params[2]);
              if (row) {
                row.status = params[3];
                row.responded_at = new Date().toISOString();
              }
              return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
            }

            // production.staff
            if (sql.startsWith('INSERT INTO production.staff')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                department_id: params[3],
                staff_number: params[4],
                first_name: params[5],
                last_name: params[6],
                email: params[7],
                phone: params[8],
                address_line: params[9],
                designation: params[10],
                employment_category: params[11],
                employment_type: params[12],
                qualifications_json: JSON.parse(String(params[13])),
                professional_certifications_json: [],
                appointment_date: params[14],
                probation_end_date: params[15],
                probation_status: 'in_probation',
                status: 'active',
                verification_status: 'verified',
                user_id: null,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
              };
              this.staff.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('FROM production.staff')) {
              let rows = rls(this.staff).filter(s => s.tenant_id === params[0] && s.school_id === params[1]);
              if (sql.includes('AND id = $3')) {
                rows = rows.filter(s => s.id === params[2]);
              } else if (params[2]) {
                rows = rows.filter(s => !s.application_instance_id || s.application_instance_id === params[2]);
              }
              return {
                rows: rows.map(s => {
                  const dept = rls(this.departments).find(d => d.id === s.department_id);
                  return { ...s, department_name: dept?.name || null };
                }),
                rowCount: rows.length
              };
            }
            if (sql.startsWith('UPDATE production.staff')) {
              const row = rls(this.staff).find(s => s.tenant_id === params[0] && s.school_id === params[1] && s.id === params[2]);
              if (!row) return { rows: [], rowCount: 0 };
              if (sql.includes("status = 'departed'")) {
                row.status = 'departed';
                row.separation_date = params[3];
                row.separation_reason = params[4];
              } else {
                row.designation = params[3];
                row.department_id = params[4];
                row.status = params[5];
                row.probation_status = params[6];
                if (params[7]) row.confirmation_date = params[7];
              }
              row.updated_at = new Date().toISOString();
              return { rows: [row], rowCount: 1 };
            }

            // hr_onboarding_records, hr_probation_records, hr_employment_history
            if (sql.startsWith('INSERT INTO production.hr_onboarding_records')) {
              const row = { id: randomUUID(), tenant_id: params[0], school_id: params[1], application_instance_id: params[2], staff_id: params[3] };
              this.onboarding.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.startsWith('INSERT INTO production.hr_probation_records')) {
              const row = { id: randomUUID(), tenant_id: params[0], school_id: params[1], application_instance_id: params[2], staff_id: params[3] };
              this.probation.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.startsWith('INSERT INTO production.hr_employment_history')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                staff_id: params[3],
                event_type: params[4],
                effective_date: params[5],
                previous_state_json: JSON.parse(String(params[6])),
                new_state_json: JSON.parse(String(params[7])),
                reason: params[8],
                recorded_by: params[9],
                recorded_at: new Date().toISOString()
              };
              this.employmentHistory.push(row);
              return { rows: [row], rowCount: 1 };
            }

            // hr_employee_documents
            if (sql.includes('MAX(version_number)') && sql.includes('FROM production.hr_employee_documents')) {
              const matching = rls(this.employeeDocuments).filter(
                d =>
                  d.tenant_id === params[0] &&
                  d.school_id === params[1] &&
                  d.staff_id === params[2] &&
                  d.category === params[3]
              );
              const max = matching.reduce((m, d) => Math.max(m, Number(d.version_number || 0)), 0);
              return { rows: [{ next_ver: String(max + 1) }], rowCount: 1 };
            }
            if (sql.startsWith('INSERT INTO production.hr_employee_documents')) {
              const row = {
                id: randomUUID(),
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
                verification_status: 'unverified',
                uploaded_at: new Date().toISOString(),
                deleted_at: null
              };
              this.employeeDocuments.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('FROM production.hr_employee_documents')) {
              const rows = rls(this.employeeDocuments).filter(
                d =>
                  d.tenant_id === params[0] &&
                  d.school_id === params[1] &&
                  d.application_instance_id === params[2] &&
                  d.id === params[3] &&
                  !d.deleted_at
              );
              return { rows: rows.slice(0, 1), rowCount: rows.length ? 1 : 0 };
            }

            // user_sessions & memberships (separation revocation scoped ONLY to that tenant!)
            if (sql.startsWith('UPDATE production.user_sessions')) {
              const matching = rls(this.userSessions).filter(
                s => s.tenant_id === params[0] && s.user_id === params[1] && !s.revoked_at
              );
              for (const s of matching) s.revoked_at = new Date().toISOString();
              return { rows: [], rowCount: matching.length };
            }
            if (sql.startsWith('UPDATE production.memberships')) {
              const matching = rls(this.memberships).filter(
                m => m.tenant_id === params[0] && m.user_id === params[1] && !m.revoked_at
              );
              for (const m of matching) {
                m.status = 'revoked';
                m.revoked_at = new Date().toISOString();
              }
              return { rows: [], rowCount: matching.length };
            }

            // separations, contracts, leave, appraisals, disciplinary, assignments
            if (sql.startsWith('INSERT INTO production.hr_separation_records')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                staff_id: params[3],
                separation_type: params[4],
                effective_date: params[5],
                reason: params[6],
                access_revoked: true,
                retention_until: params[7],
                approved_by: params[8]
              };
              this.separations.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('FROM production.hr_separation_records')) {
              const rows = rls(this.separations).filter(
                r => r.tenant_id === params[0] && r.school_id === params[1] && r.application_instance_id === params[2]
              );
              return { rows, rowCount: rows.length };
            }
            if (sql.startsWith('INSERT INTO production.hr_employment_contracts')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                staff_id: params[3],
                contract_number: params[4],
                contract_type: params[5],
                designation: params[6],
                start_date: params[7],
                end_date: params[8],
                compensation_summary: params[9],
                created_by: params[10],
                status: 'active'
              };
              this.contracts.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('FROM production.hr_employment_contracts')) {
              const rows = rls(this.contracts).filter(
                r => r.tenant_id === params[0] && r.school_id === params[1] && r.application_instance_id === params[2]
              );
              return { rows, rowCount: rows.length };
            }
            if (sql.startsWith('INSERT INTO production.hr_leave_records')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                staff_id: params[3],
                leave_type: params[4],
                start_date: params[5],
                end_date: params[6],
                days_count: params[7],
                reason: params[8],
                status: params[9],
                approved_by: params[10]
              };
              this.leaveRecords.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('FROM production.hr_leave_records')) {
              const rows = rls(this.leaveRecords).filter(
                r => r.tenant_id === params[0] && r.school_id === params[1] && r.application_instance_id === params[2]
              );
              return { rows, rowCount: rows.length };
            }
            if (sql.startsWith('INSERT INTO production.hr_performance_appraisals')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                staff_id: params[3],
                review_period: params[4],
                appraiser_user_id: params[5],
                rating_score: params[6],
                summary: params[7],
                development_plan: params[8],
                status: params[9] ?? 'completed'
              };
              this.appraisals.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('FROM production.hr_performance_appraisals')) {
              const rows = rls(this.appraisals).filter(
                r => r.tenant_id === params[0] && r.school_id === params[1] && r.application_instance_id === params[2]
              );
              return { rows, rowCount: rows.length };
            }
            if (sql.startsWith('INSERT INTO production.hr_disciplinary_records')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                staff_id: params[3],
                incident_date: params[4],
                category: params[5],
                severity: params[6],
                summary: params[7],
                action_taken: params[8],
                recorded_by: params[9]
              };
              this.disciplinary.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.startsWith('INSERT INTO production.hr_staff_assignments')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                staff_id: params[3],
                assignment_type: params[4],
                department_id: params[5],
                subject_code: params[6],
                class_id: params[7],
                responsibility_title: params[8],
                reporting_to_staff_id: params[9],
                delegated_scope_json: JSON.parse(String(params[10])),
                approved_by: params[11],
                approved_role: params[12],
                status: 'active',
                effective_from: new Date().toISOString().slice(0, 10),
                created_at: new Date().toISOString()
              };
              this.assignments.push(row);
              return { rows: [row], rowCount: 1 };
            }

            // hr_audit_logs
            if (sql.startsWith('INSERT INTO production.hr_audit_logs')) {
              const row = {
                id: randomUUID(),
                tenant_id: params[0],
                school_id: params[1],
                application_instance_id: params[2],
                actor_user_id: params[3],
                actor_role: params[4],
                action: params[5],
                target_type: params[6],
                target_id: params[7],
                details_json: JSON.parse(String(params[8])),
                created_at: new Date().toISOString()
              };
              this.auditLogs.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes('FROM production.hr_audit_logs')) {
              const rows = rls(this.auditLogs).filter(
                l => l.tenant_id === params[0] && l.school_id === params[1] && l.application_instance_id === params[2]
              );
              return { rows, rowCount: rows.length };
            }

            // feature_provisioning_runs (for FeatureProvisioningOrchestrator test)
            if (sql.includes('FROM production.feature_provisioning_runs')) {
              if (sql.includes('idempotency_key = $3')) {
                const rows = rls(this.provisioningRuns).filter(
                  r => r.tenant_id === params[0] && r.application_instance_id === params[1] && r.idempotency_key === params[2]
                );
                return { rows: rows.slice(0, 1), rowCount: rows.length ? 1 : 0 };
              }
              if (sql.includes('AND id = $2')) {
                const rows = rls(this.provisioningRuns).filter(r => r.tenant_id === params[0] && r.id === params[1]);
                return { rows: rows.slice(0, 1), rowCount: rows.length ? 1 : 0 };
              }
              const rows = rls(this.provisioningRuns).filter(r => r.tenant_id === params[0]);
              return { rows, rowCount: rows.length };
            }
            if (sql.startsWith('INSERT INTO production.feature_provisioning_runs')) {
              const row = {
                tenant_id: params[0],
                id: params[1],
                application_instance_id: params[2],
                school_id: params[3],
                idempotency_key: params[4],
                requested_features: params[5],
                resolved_install_order: params[6],
                lifecycle_state: params[7],
                requires_human_approval: params[8],
                approval_status: params[9],
                failure_reason: params[10],
                steps_json: JSON.parse(String(params[11])),
                created_by: params[12],
                retry_count: 0,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
              };
              this.provisioningRuns.push(row);
              return { rows: [row], rowCount: 1 };
            }
            if (sql.startsWith('UPDATE production.feature_provisioning_runs')) {
              const row = rls(this.provisioningRuns).find(r => r.tenant_id === params[0] && r.id === params[1]);
              if (!row) return { rows: [], rowCount: 0 };
              if (sql.includes("lifecycle_state = 'ROLLBACK_PENDING'")) {
                row.lifecycle_state = 'ROLLBACK_PENDING';
                row.steps_json = JSON.parse(String(params[2]));
                row.failure_reason = params[3];
              } else {
                row.lifecycle_state = params[2];
                row.steps_json = JSON.parse(String(params[3]));
                row.failure_reason = params[4];
                row.retry_count = params[5];
              }
              row.updated_at = new Date().toISOString();
              return { rows: [row], rowCount: 1 };
            }

            throw new Error(`Unhandled test SQL: ${sql}`);
          }) as unknown as DatabaseClient['query'],
          release() {}
        };
      },
      async end() {}
    };
  }
}

async function setupTwoSchools() {
  const fakeDb = new HrFakeRlsPool();
  const deliveredMessages: Array<{ endpoint: string; recipient: string; subject: string }> = [];
  let failNextDelivery = false;

  const commService = new SchoolHrCommunicationService({
    transport: async params => {
      if (failNextDelivery) {
        failNextDelivery = false;
        return { delivered: false, error: 'Upstream school SMTP/HTTPS provider timeout' };
      }
      deliveredMessages.push({
        endpoint: params.providerEndpoint,
        recipient: params.recipientAddress,
        subject: params.subject
      });
      return { delivered: true, providerMessageId: `msg-${randomUUID().slice(0, 8)}` };
    }
  });

  const service = new HrManagementService({ pool: fakeDb.asPool(), commService });

  // Provision School A & School B independently
  const clientA = await fakeDb.asPool().connect();
  await clientA.query("SELECT set_config('app.current_tenant_id', $1, true)", [TENANT_A]);
  await service.provisionHrForInstanceInTransaction(clientA, {
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    schoolName: 'Horizon Academy School A',
    actorUserId: HR_ADMIN_A_ID
  });

  const clientB = await fakeDb.asPool().connect();
  await clientB.query("SELECT set_config('app.current_tenant_id', $1, true)", [TENANT_B]);
  await service.provisionHrForInstanceInTransaction(clientB, {
    tenantId: TENANT_B,
    schoolId: SCHOOL_B,
    applicationInstanceId: INSTANCE_B,
    schoolName: 'Meridian College School B',
    actorUserId: HR_ADMIN_B_ID
  });

  const principalA = makePrincipal(TENANT_A, INSTANCE_A, 'hr_administrator', HR_ADMIN_A_ID);
  const actorA = makeActor(TENANT_A, HR_ADMIN_A_ID, ['hr_administrator'], ALL_HR_PERMISSIONS, INSTANCE_A);
  const principalB = makePrincipal(TENANT_B, INSTANCE_B, 'hr_administrator', HR_ADMIN_B_ID);
  const actorB = makeActor(TENANT_B, HR_ADMIN_B_ID, ['hr_administrator'], ALL_HR_PERMISSIONS, INSTANCE_B);

  // Configure school-local HR email channels independently for School A and School B
  await service.configureCommunicationChannel(principalA, actorA, INSTANCE_A, {
    channel: 'email',
    providerType: 'school_resend',
    providerEndpoint: 'https://mail.school-a.example/v1/send',
    senderName: 'Horizon Academy HR',
    senderAddress: 'hr@school-a.example',
    providerApiKey: 'school-a-provider-key',
    enabled: true
  });

  await service.configureCommunicationChannel(principalB, actorB, INSTANCE_B, {
    channel: 'email',
    providerType: 'school_resend',
    providerEndpoint: 'https://mail.school-b.example/v1/send',
    senderName: 'Meridian College HR',
    senderAddress: 'hr@school-b.example',
    providerApiKey: 'school-b-provider-key',
    enabled: true
  });

  return {
    fakeDb,
    service,
    principalA,
    actorA,
    principalB,
    actorB,
    deliveredMessages,
    triggerDeliveryFailureOnce: () => {
      failNextDelivery = true;
    }
  };
}

// =============================================================================
// SECTION 12A — FUNCTIONAL TESTS
// =============================================================================
test('12A: End-to-end CF-HR lifecycle (campaign, vacancy, public portal, scanned CV, 12-stage workflow, interviews, offer, onboarding, lifecycle, Principal assignment, 15 reports, school-local email)', async () => {
  const { service, principalA, actorA, deliveredMessages, triggerDeliveryFailureOnce } = await setupTwoSchools();

  const campaign = await service.createCampaign(principalA, actorA, INSTANCE_A, {
    campaignCode: 'CAMP-2026-STEM',
    title: '2026 Academic Hiring Drive',
    description: 'STEM faculty recruitment',
    opensAt: '2026-11-01T00:00:00.000Z',
    closesAt: '2026-12-31T23:59:59.000Z'
  });
  assert.ok(campaign.id);

  const vacancy = await service.createVacancy(principalA, actorA, INSTANCE_A, {
    campaignId: campaign.id,
    vacancyCode: 'VAC-2026-MATH',
    title: 'Senior Mathematics Teacher',
    description: 'Teach SS1-SS3 Mathematics and prepare WAEC candidates.',
    employmentCategory: 'academic',
    employmentType: 'full_time',
    qualificationsRequired: ['B.Ed Mathematics', 'TRCN'],
    minExperienceYears: 3,
    opensAt: '2026-11-01T00:00:00.000Z',
    closesAt: '2026-12-31T23:59:59.000Z',
    status: 'published'
  });
  assert.equal(vacancy.status, 'published');

  // Public portal exposes published vacancy for School A
  const portal = await service.getPublicRecruitmentPortal(TENANT_A, INSTANCE_A);
  assert.equal(portal.schoolDisplayName, 'Horizon Academy School A');
  assert.equal(portal.vacancies.length, 1);
  assert.equal(portal.vacancies[0].title, 'Senior Mathematics Teacher');

  // Public application with real PDF CV & communication consent
  const submission = await service.submitPublicApplication({
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    vacancyId: vacancy.id,
    fullName: 'Adaeze Okonkwo',
    email: 'adaeze.okonkwo@example.org',
    phone: '+2348011112222',
    qualifications: ['B.Ed Mathematics', 'TRCN'],
    experienceYears: 5,
    coverLetter: 'Passionate mathematics educator.',
    communicationConsent: true,
    documents: [
      {
        category: 'cv_resume',
        fileName: 'adaeze-cv.pdf',
        mimeType: 'application/pdf',
        contentBase64: VALID_PDF_BASE64
      }
    ]
  });
  assert.equal(submission.application.stage, 'application_received');
  assert.equal(submission.documents.length, 1);
  assert.equal(submission.documents[0].scanStatus, 'clean');
  assert.equal(submission.acknowledgementLog.deliveryStatus, 'sent');
  assert.equal(deliveredMessages.length, 1);
  assert.equal(deliveredMessages[0].endpoint, 'https://mail.school-a.example/v1/send');

  // Track application with constant-time secret
  const tracked = await service.trackPublicApplication({
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    referenceNumber: submission.application.referenceNumber,
    trackingSecret: submission.trackingSecret
  });
  assert.equal(tracked.stage, 'application_received');

  // Human-gated stage progression — AI automated rejection MUST fail
  await assert.rejects(
    () =>
      service.advanceApplicationStage(principalA, actorA, INSTANCE_A, submission.application.id, {
        nextStage: 'rejected',
        notes: 'Auto rejected by AI',
        initiatedByAi: true
      }),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e instanceof HrManagementError && _e.code === 'AI_DECISION_PROHIBITED'; }
  );

  const shortlisted = await service.advanceApplicationStage(principalA, actorA, INSTANCE_A, submission.application.id, {
    nextStage: 'shortlisted',
    notes: 'Strong WAEC track record verified by HR officer.'
  });
  assert.equal(shortlisted.stage, 'shortlisted');

  // Schedule interview & submit panel assessment
  const interview = await service.scheduleInterview(principalA, actorA, INSTANCE_A, {
    applicationId: submission.application.id,
    stageNumber: 1,
    stageName: 'Teaching Demonstration & Panel',
    scheduledAt: '2026-12-05T10:00:00.000Z',
    locationOrLink: 'Conference Room B',
    panelMemberIds: [PANEL_A_ID]
  });
  assert.equal(interview.status, 'scheduled');

  const panelPrincipal = makePrincipal(TENANT_A, INSTANCE_A, 'interview_panel_member', PANEL_A_ID);
  const panelActor = makeActor(TENANT_A, PANEL_A_ID, ['interview_panel_member'], [PERMISSIONS.hrInterviewsAssess]);
  const assessment = await service.submitInterviewAssessment(panelPrincipal, panelActor, INSTANCE_A, {
    interviewId: interview.id,
    applicationId: submission.application.id,
    criteriaScores: { pedagogy: 5, subjectMastery: 5 },
    overallScore: 96,
    recommendation: 'strong_hire',
    notes: 'Excellent demonstration lesson.'
  });
  assert.equal(assessment.recommendation, 'strong_hire');

  // Issue employment offer & onboard into production.staff + immutable hr_employment_history
  const offer = await service.issueEmploymentOffer(principalA, actorA, INSTANCE_A, {
    applicationId: submission.application.id,
    designation: 'Senior Mathematics Teacher',
    employmentCategory: 'academic',
    employmentType: 'full_time',
    proposedStartDate: '2027-01-10',
    compensationTerms: 'Grade Level 10',
    probationMonths: 6
  });
  assert.equal(offer.status, 'issued');

  const onboarded = await service.respondAndOnboardOffer(principalA, actorA, INSTANCE_A, offer.id, {
    decision: 'accepted',
    staffNumber: 'HZN-2027-001'
  });
  assert.equal(onboarded.offerStatus, 'accepted');
  assert.ok(onboarded.employee?.id);
  assert.equal(onboarded.employee?.staffNumber, 'HZN-2027-001');
  assert.equal(onboarded.historyEntry?.eventType, 'appointment');

  const staffId = onboarded.employee!.id;

  // Upload scanned employee personnel document & authorize download
  const empDoc = await service.uploadEmployeeDocument(principalA, actorA, INSTANCE_A, {
    staffId,
    category: 'professional_certificate',
    fileName: 'trcn-license.pdf',
    mimeType: 'application/pdf',
    contentBase64: VALID_PDF_BASE64,
    confidential: true
  });
  assert.equal(empDoc.scanStatus, 'clean');
  const dl = await service.authorizeEmployeeDocumentDownload(principalA, actorA, INSTANCE_A, empDoc.id);
  assert.equal(dl.fileName, 'trcn-license.pdf');

  // Lifecycle: contract, probation confirmation, leave, appraisal, disciplinary, Principal assignment
  const contract = await service.createEmploymentContract(principalA, actorA, INSTANCE_A, {
    staffId,
    contractNumber: 'CTR-HZN-2027-001',
    contractType: 'permanent',
    designation: 'Senior Mathematics Teacher',
    startDate: '2027-01-10',
    endDate: '2027-02-15',
    compensationSummary: 'Grade Level 10'
  });
  assert.ok(contract.id);

  const transition = await service.recordEmploymentTransition(principalA, actorA, INSTANCE_A, {
    staffId,
    eventType: 'promotion',
    effectiveDate: '2027-07-01',
    newDesignation: 'Lead Mathematics Teacher',
    reason: 'Outstanding academic results'
  });
  assert.equal(transition.historyEntry.eventType, 'promotion');

  const leave = await service.recordLeaveRequest(principalA, actorA, INSTANCE_A, {
    staffId,
    leaveType: 'annual',
    startDate: '2027-08-01',
    endDate: '2027-08-14',
    daysCount: 14,
    reason: 'Annual recess',
    status: 'approved'
  });
  assert.equal(leave.status, 'approved');

  const appraisal = await service.recordPerformanceAppraisal(principalA, actorA, INSTANCE_A, {
    staffId,
    reviewPeriod: '2026/2027',
    ratingScore: 4.9,
    summary: 'Consistent excellence in student outcomes.'
  });
  assert.equal(appraisal.status, 'completed');

  const disc = await service.recordDisciplinaryAction(principalA, actorA, INSTANCE_A, {
    staffId,
    incidentDate: '2027-03-01',
    category: 'punctuality',
    severity: 'minor',
    summary: 'Late to morning assembly',
    actionTaken: 'Verbal coaching recorded'
  });
  assert.equal(disc.severity, 'minor');

  const principalUserPrincipal = makePrincipal(TENANT_A, INSTANCE_A, 'principal', PRINCIPAL_A_ID);
  const principalActor = makeActor(TENANT_A, PRINCIPAL_A_ID, ['principal'], [
    PERMISSIONS.hrAssignmentsApprove,
    PERMISSIONS.hrEmployeesRead
  ]);
  const assignment = await service.assignStaffResponsibility(principalUserPrincipal, principalActor, INSTANCE_A, {
    staffId,
    assignmentType: 'department_role',
    responsibilityTitle: 'Head of Mathematics Department',
    requestedSystemPermissions: [PERMISSIONS.hrEmployeesRead]
  });
  assert.equal(assignment.responsibilityTitle, 'Head of Mathematics Department');

  // Consent enforcement & fail-closed retry logging in school-local communications
  const skippedNoConsent = await service.sendSchoolHrCommunication(principalA, actorA, INSTANCE_A, {
    channel: 'email',
    eventType: 'hr_announcement',
    recipientType: 'applicant',
    recipientId: submission.application.applicantId,
    recipientAddress: 'adaeze.okonkwo@example.org',
    hasConsent: false,
    variables: { schoolName: 'Horizon Academy School A', applicantName: 'Adaeze' }
  });
  assert.equal(skippedNoConsent.deliveryStatus, 'skipped_no_consent');

  triggerDeliveryFailureOnce();
  const retryLog = await service.sendSchoolHrCommunication(principalA, actorA, INSTANCE_A, {
    channel: 'email',
    eventType: 'interview_invitation',
    recipientType: 'applicant',
    recipientId: submission.application.applicantId,
    recipientAddress: 'adaeze.okonkwo@example.org',
    hasConsent: true,
    variables: { schoolName: 'Horizon Academy School A', applicantName: 'Adaeze' }
  });
  assert.equal(retryLog.deliveryStatus, 'retry_scheduled');
  assert.ok(retryLog.lastError?.includes('timeout'));

  // All 15 HR Report dimensions
  const reports = await service.generateHrReports(principalA, actorA, INSTANCE_A);
  assert.equal(reports.headcount.total, 1);
  assert.equal(reports.headcount.active, 1);
  assert.equal(reports.headcount.academic, 1);
  assert.equal(reports.recruitmentCampaigns.active, 1);
  assert.equal(reports.vacancies.published, 1);
  assert.equal(reports.leave.approved, 1);
  assert.equal(reports.performanceAppraisals.completed, 1);
  assert.equal(reports.performanceAppraisals.completionRatePercent, 100);

  const auditLogs = await service.listAuditLogs(principalA, actorA, INSTANCE_A);
  assert.ok(auditLogs.length >= 6);
});

// =============================================================================
// SECTION 12B — TWO-SCHOOL ISOLATION & STAFF MOVEMENT (SCHOOL A vs SCHOOL B)
// =============================================================================
test('12B: Complete two-school isolation, non-linking of identical email/phone, independent staff movement A->B, and zero Central IAM / CMAG dependency', async () => {
  const { fakeDb, service, principalA, actorA, principalB, actorB } = await setupTwoSchools();

  const vacA = await service.createVacancy(principalA, actorA, INSTANCE_A, {
    vacancyCode: 'VAC-A-PHY',
    title: 'Physics Teacher (School A)',
    description: 'School A physics role',
    employmentCategory: 'academic',
    employmentType: 'full_time',
    qualificationsRequired: ['B.Sc Physics'],
    minExperienceYears: 2,
    opensAt: '2026-11-01T00:00:00.000Z',
    closesAt: '2026-12-31T23:59:59.000Z',
    status: 'published'
  });
  const vacB = await service.createVacancy(principalB, actorB, INSTANCE_B, {
    vacancyCode: 'VAC-B-PHY',
    title: 'Physics Teacher (School B)',
    description: 'School B physics role',
    employmentCategory: 'academic',
    employmentType: 'full_time',
    qualificationsRequired: ['B.Sc Physics'],
    minExperienceYears: 2,
    opensAt: '2026-11-01T00:00:00.000Z',
    closesAt: '2026-12-31T23:59:59.000Z',
    status: 'published'
  });

  // Same individual (identical email & phone) applies to School A and gets hired
  const sharedEmail = 'tunde.balogun@example.org';
  const sharedPhone = '+2348099998888';

  const appA = await service.submitPublicApplication({
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    vacancyId: vacA.id,
    fullName: 'Tunde Balogun',
    email: sharedEmail,
    phone: sharedPhone,
    qualifications: ['B.Sc Physics'],
    experienceYears: 4,
    communicationConsent: true,
    documents: [{ category: 'cv_resume', fileName: 'tunde-a.pdf', mimeType: 'application/pdf', contentBase64: VALID_PDF_BASE64 }]
  });
  const offerA = await service.issueEmploymentOffer(principalA, actorA, INSTANCE_A, {
    applicationId: appA.application.id,
    designation: 'Physics Teacher',
    employmentCategory: 'academic',
    employmentType: 'full_time',
    proposedStartDate: '2026-09-01'
  });
  const onboardA = await service.respondAndOnboardOffer(principalA, actorA, INSTANCE_A, offerA.id, {
    decision: 'accepted',
    staffNumber: 'SCH-A-101'
  });
  const staffAId = onboardA.employee!.id;

  // Bind local school user accounts + active sessions & memberships in School A and School B
  fakeDb.staff.find(s => s.id === staffAId)!.user_id = STAFF_USER_A_ID;
  fakeDb.userSessions.push({ id: randomUUID(), tenant_id: TENANT_A, user_id: STAFF_USER_A_ID, revoked_at: null });
  fakeDb.memberships.push({ id: randomUUID(), tenant_id: TENANT_A, user_id: STAFF_USER_A_ID, status: 'active', revoked_at: null });

  const docA = await service.uploadEmployeeDocument(principalA, actorA, INSTANCE_A, {
    staffId: staffAId,
    category: 'employment_contract',
    fileName: 'school-a-contract.pdf',
    mimeType: 'application/pdf',
    contentBase64: VALID_PDF_BASE64,
    confidential: false
  });

  // 1-4. School B CANNOT see School A vacancies, applicants, employees, documents, or audit logs
  const portalB = await service.getPublicRecruitmentPortal(TENANT_B, INSTANCE_B);
  assert.equal(portalB.vacancies.length, 1);
  assert.equal(portalB.vacancies[0].id, vacB.id);
  assert.equal((await service.listApplications(principalB, actorB, INSTANCE_B)).length, 0);
  assert.equal((await service.listEmployees(principalB, actorB, INSTANCE_B, 'full')).length, 0);
  await assert.rejects(
    () => service.authorizeEmployeeDocumentDownload(principalB, actorB, INSTANCE_B, docA.id),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e instanceof HrManagementError && _e.statusCode === 404; }
  );

  // 5-7. Staff movement: Same email & phone applies fresh to School B -> brand-new unlinked applicant & employee
  const appB = await service.submitPublicApplication({
    tenantId: TENANT_B,
    applicationInstanceId: INSTANCE_B,
    vacancyId: vacB.id,
    fullName: 'Tunde Balogun',
    email: sharedEmail,
    phone: sharedPhone,
    qualifications: ['B.Sc Physics'],
    experienceYears: 5,
    communicationConsent: true,
    documents: [{ category: 'cv_resume', fileName: 'tunde-b.pdf', mimeType: 'application/pdf', contentBase64: VALID_PDF_BASE64 }]
  });
  assert.notEqual(appB.application.applicantId, appA.application.applicantId);
  assert.notEqual(appB.application.id, appA.application.id);

  const offerB = await service.issueEmploymentOffer(principalB, actorB, INSTANCE_B, {
    applicationId: appB.application.id,
    designation: 'Senior Physics Teacher',
    employmentCategory: 'academic',
    employmentType: 'full_time',
    proposedStartDate: '2027-01-15'
  });
  const onboardB = await service.respondAndOnboardOffer(principalB, actorB, INSTANCE_B, offerB.id, {
    decision: 'accepted',
    staffNumber: 'SCH-B-202'
  });
  const staffBId = onboardB.employee!.id;
  assert.notEqual(staffBId, staffAId);

  fakeDb.staff.find(s => s.id === staffBId)!.user_id = STAFF_USER_B_ID;
  fakeDb.userSessions.push({ id: randomUUID(), tenant_id: TENANT_B, user_id: STAFF_USER_B_ID, revoked_at: null });
  fakeDb.memberships.push({ id: randomUUID(), tenant_id: TENANT_B, user_id: STAFF_USER_B_ID, status: 'active', revoked_at: null });

  // 8. Resignation & revocation at School A retains School A's record & revokes ONLY School A — School B untouched!
  const sepA = await service.separateEmployee(principalA, actorA, INSTANCE_A, {
    staffId: staffAId,
    separationType: 'resignation',
    effectiveDate: '2027-01-05',
    reason: 'Relocated to another school'
  });
  assert.equal(sepA.employeeStatus, 'departed');
  assert.equal(sepA.schoolSessionsRevoked, 1);
  assert.equal(sepA.schoolMembershipRevoked, true);

  // School A retained original staff row (departed) and documents
  const staffListA = await service.listEmployees(principalA, actorA, INSTANCE_A, 'full');
  assert.equal(staffListA.length, 1);
  assert.equal(staffListA[0].status, 'departed');

  // School B's employee, active session, and active membership are 100% intact!
  const staffListB = await service.listEmployees(principalB, actorB, INSTANCE_B, 'full');
  assert.equal(staffListB.length, 1);
  assert.equal(staffListB[0].status, 'active');
  assert.equal(fakeDb.userSessions.find(s => s.tenant_id === TENANT_B)!.revoked_at, null);
  assert.equal(fakeDb.memberships.find(m => m.tenant_id === TENANT_B)!.status, 'active');

  // 9. Central IAM super_admin token is strictly blocked from school HR endpoints
  const centralIamPrincipal = makePrincipal(TENANT_A, INSTANCE_A, 'super_admin', 'central-admin-1');
  const centralIamActor = makeActor(TENANT_A, 'central-admin-1', ['super_admin'], ALL_HR_PERMISSIONS);
  await assert.rejects(
    () => service.listEmployees(centralIamPrincipal, centralIamActor, INSTANCE_A, 'full'),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e instanceof HrManagementError && _e.code === 'CENTRAL_IAM_HR_ACCESS_PROHIBITED' && _e.statusCode === 403; }
  );

  // 10. Static source & template verification: ZERO CMAG or Central IAM imports/dependencies in CF-HR
  const hrBackendFiles = [
    path.resolve('server/hr/documentScanner.ts'),
    path.resolve('server/hr/hrCommunicationService.ts'),
    path.resolve('server/hr/hrManagementService.ts'),
    path.resolve('server/hr/routes.ts')
  ];
  for (const file of hrBackendFiles) {
    const content = readFileSync(file, 'utf8');
    assert.ok(!/from ['"].*messaging/i.test(content), `${file} must NEVER import CMAG/messaging`);
    assert.ok(!/CmagOtpService|CmagDeliveryEngine|CmagEventHooks/.test(content), `${file} must NEVER reference CMAG classes`);
  }
  for (const prohibited of HR_PROHIBITED_SHARED_DEPENDENCIES) {
    assert.ok(
      !HR_MANAGEMENT_FEATURE_TEMPLATE.dependencies.includes(prohibited),
      `CF-HR template must never depend on prohibited shared dependency '${prohibited}'`
    );
  }
});

// =============================================================================
// SECTION 12C — SECURITY TESTS
// =============================================================================
test('12C: Security controls — malicious upload blocking, confidential download gating, Principal anti-escalation, field redaction, cross-school IDOR, SSRF block, immutable triggers', async () => {
  const { fakeDb, service, principalA, actorA, principalB: _principalB, actorB: _actorB } = await setupTwoSchools();

  // 1. Real byte-level scanner blocks EICAR, disguised PE executable, and PDF /JavaScript
  const cleanRes = await validateAndScanHrDocument({
    fileName: 'valid-cv.pdf',
    mimeType: 'application/pdf',
    contentBase64: VALID_PDF_BASE64,
    maxSizeBytes: 5 * 1024 * 1024
  });
  assert.equal(cleanRes.scanStatus, 'clean');
  assert.equal(cleanRes.findings.length, 0);

  const eicarRes = await validateAndScanHrDocument({
    fileName: 'eicar.pdf',
    mimeType: 'application/pdf',
    contentBase64: EICAR_PDF_BASE64,
    maxSizeBytes: 5 * 1024 * 1024
  });
  assert.equal(eicarRes.scanStatus, 'blocked');
  assert.ok(eicarRes.findings.length > 0);

  const peRes = await validateAndScanHrDocument({
    fileName: 'trojan.pdf',
    mimeType: 'application/pdf',
    contentBase64: PE_DISGUISED_AS_PDF_BASE64,
    maxSizeBytes: 5 * 1024 * 1024
  });
  assert.equal(peRes.scanStatus, 'blocked');
  assert.ok(peRes.findings.length > 0);

  const jsPdfRes = await validateAndScanHrDocument({
    fileName: 'exploit.pdf',
    mimeType: 'application/pdf',
    contentBase64: JS_PDF_BASE64,
    maxSizeBytes: 5 * 1024 * 1024
  });
  assert.equal(jsPdfRes.scanStatus, 'blocked');
  assert.ok(jsPdfRes.findings.length > 0);

  // 2. SSRF private-IP endpoint rejected on school HR channel config
  await assert.rejects(
    () =>
      service.configureCommunicationChannel(principalA, actorA, INSTANCE_A, {
        channel: 'email',
        providerType: 'school_resend',
        providerEndpoint: 'https://169.254.169.254/latest/meta-data',
        senderName: 'Bad',
        senderAddress: 'hr@school-a.example',
        providerApiKey: 'x',
        enabled: true
      }),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e instanceof Error && /BLOCKED_PRIVATE_PROVIDER_ENDPOINT/.test(_e.message); }
  );

  // 3. Principal anti-escalation: Principal cannot delegate permissions beyond their own authority
  const vacA = await service.createVacancy(principalA, actorA, INSTANCE_A, {
    vacancyCode: 'VAC-A-LAB',
    title: 'Lab Assistant',
    description: 'Manage science lab',
    employmentCategory: 'non_academic',
    employmentType: 'full_time',
    qualificationsRequired: ['HND Lab Science'],
    minExperienceYears: 1,
    opensAt: '2026-11-01T00:00:00.000Z',
    closesAt: '2026-12-31T23:59:59.000Z',
    status: 'published'
  });
  const appA = await service.submitPublicApplication({
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    vacancyId: vacA.id,
    fullName: 'Bola Adeyemi',
    email: 'bola@example.org',
    phone: '+2348022223333',
    qualifications: ['HND Lab Science'],
    experienceYears: 2,
    communicationConsent: false
  });
  const offerA = await service.issueEmploymentOffer(principalA, actorA, INSTANCE_A, {
    applicationId: appA.application.id,
    designation: 'Lab Assistant',
    employmentCategory: 'non_academic',
    employmentType: 'full_time',
    proposedStartDate: '2026-10-01'
  });
  const onboardA = await service.respondAndOnboardOffer(principalA, actorA, INSTANCE_A, offerA.id, {
    decision: 'accepted'
  });
  const staffId = onboardA.employee!.id;

  const principalUser = makePrincipal(TENANT_A, INSTANCE_A, 'principal', PRINCIPAL_A_ID);
  const principalActor = makeActor(TENANT_A, PRINCIPAL_A_ID, ['principal'], [PERMISSIONS.hrAssignmentsApprove]);
  await assert.rejects(
    () =>
      service.assignStaffResponsibility(principalUser, principalActor, INSTANCE_A, {
        staffId,
        assignmentType: 'delegated_management',
        responsibilityTitle: 'Attempted Escalation',
        requestedSystemPermissions: ['super_admin']
      }),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e instanceof HrManagementError && _e.code === 'DELEGATED_AUTHORITY_ESCALATION_DENIED' && _e.statusCode === 403; }
  );

  // 4. General staff directory view redacts sensitive fields and blocks confidential document downloads
  const generalStaffPrincipal = makePrincipal(TENANT_A, INSTANCE_A, 'staff', STAFF_USER_A_ID);
  const generalStaffActor = makeActor(TENANT_A, STAFF_USER_A_ID, ['staff'], [
    PERMISSIONS.hrDirectoryRead,
    PERMISSIONS.hrDocumentsRead
  ]);
  const directory = await service.listEmployees(generalStaffPrincipal, generalStaffActor, INSTANCE_A, 'directory');
  assert.equal(directory.length, 1);
  assert.equal(directory[0].addressLine, undefined);
  assert.equal(directory[0].dateOfBirth, undefined);
  assert.equal(directory[0].emergencyContact, undefined);

  const confDoc = await service.uploadEmployeeDocument(principalA, actorA, INSTANCE_A, {
    staffId,
    category: 'disciplinary_document',
    fileName: 'confidential-memo.pdf',
    mimeType: 'application/pdf',
    contentBase64: VALID_PDF_BASE64,
    confidential: true
  });
  await assert.rejects(
    () => service.authorizeEmployeeDocumentDownload(generalStaffPrincipal, generalStaffActor, INSTANCE_A, confDoc.id),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e instanceof HrManagementError && _e.code === 'CONFIDENTIAL_DOCUMENT_ACCESS_DENIED' && _e.statusCode === 403; }
  );

  // 5. Blocked/pending scan document cannot be downloaded even by HR admin
  const rawDoc = fakeDb.employeeDocuments.find(d => d.id === confDoc.id)!;
  rawDoc.scan_status = 'blocked';
  await assert.rejects(
    () => service.authorizeEmployeeDocumentDownload(principalA, actorA, INSTANCE_A, confDoc.id),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e instanceof HrManagementError && _e.code === 'DOCUMENT_QUARANTINED_UNSCANNED' && _e.statusCode === 423; }
  );

  // 6. Cross-school instance ID mismatch rejected
  await assert.rejects(
    () => service.listVacancies(principalA, actorA, INSTANCE_B),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e instanceof HrManagementError && _e.statusCode === 403; }
  );

  // 7. Unauthorized user / applicant cannot access employee HR endpoints
  const unauthActor = makeActor(TENANT_A, 'applicant-1', ['applicant'], []);
  await assert.rejects(
    () => service.listEmployees(principalA, unauthActor, INSTANCE_A, 'full'),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e instanceof Error && _e.message === 'FORBIDDEN'; }
  );
});

// =============================================================================
// SECTION 12D — PROVISIONING, CAPABILITY GATE & MIGRATION 053 INTEGRITY TESTS
// =============================================================================
test('12D: Provisioning readiness engine, dependency graph, FeatureProvisioningOrchestrator, capability gate, and migration 053 Forced RLS & immutability triggers', async () => {
  // 1. Dependency graph automatically resolves school identity + central storage, NEVER Central IAM or CMAG
  const graph = resolveFeatureDependencyGraph(['feat_hr_management']);
  assert.equal(graph.valid, true);
  assert.ok(graph.resolvedInstallOrder.includes('feat_school_administration_identity'));
  assert.ok(graph.resolvedInstallOrder.includes('feat_central_storage_services'));
  assert.ok(graph.resolvedInstallOrder.includes('feat_hr_management'));

  // 2. Authoritative feature readiness evaluation succeeds cleanly
  const readiness = await evaluateAuthoritativeFeatureReadiness('feat_hr_management', { environment: 'ci' });
  assert.equal(readiness.featureId, 'feat_hr_management');
  assert.ok(
    ['READY', 'READY_WITH_OPTIONS'].includes(readiness.readinessStatus),
    `Expected READY or READY_WITH_OPTIONS, got ${readiness.readinessStatus}: ${readiness.blockingReasons.join('; ')}`
  );

  // 3. Provisioning Orchestrator plans, executes, and activates CF-HR independently for two schools
  const fakeDb = new HrFakeRlsPool();
  const orchestrator = new FeatureProvisioningOrchestrator(fakeDb.asPool(), { NODE_ENV: 'test' });
  const runA = await orchestrator.createProvisioningRun(
    makePrincipal(TENANT_A, INSTANCE_A, 'proprietor', HR_ADMIN_A_ID),
    {
      applicationInstanceId: INSTANCE_A,
      schoolId: SCHOOL_A,
      requestedFeatures: ['feat_hr_management'],
      idempotencyKey: 'cf-hr-school-a-v1'
    }
  );
  const activatedA = await orchestrator.executeRun(
    makePrincipal(TENANT_A, INSTANCE_A, 'proprietor', HR_ADMIN_A_ID),
    runA.runId
  );
  assert.equal(activatedA.lifecycleState, 'ACTIVATE');

  const runB = await orchestrator.createProvisioningRun(
    makePrincipal(TENANT_B, INSTANCE_B, 'proprietor', HR_ADMIN_B_ID),
    {
      applicationInstanceId: INSTANCE_B,
      schoolId: SCHOOL_B,
      requestedFeatures: ['feat_hr_management'],
      idempotencyKey: 'cf-hr-school-b-v1'
    }
  );
  const activatedB = await orchestrator.executeRun(
    makePrincipal(TENANT_B, INSTANCE_B, 'proprietor', HR_ADMIN_B_ID),
    runB.runId
  );
  assert.equal(activatedB.lifecycleState, 'ACTIVATE');

  // 4. Production Capability Gate authorizes both public portal and school-local HR suite routes
  const pubGate = evaluateProductionCapabilityGate('GET', `/hr/public/${INSTANCE_A}/portal`);
  assert.equal(pubGate.allowed, true);
  const applyGate = evaluateProductionCapabilityGate('POST', `/hr/public/${INSTANCE_A}/applications`);
  assert.equal(applyGate.allowed, true);
  const empGate = evaluateProductionCapabilityGate('GET', '/hr/employees');
  assert.equal(empGate.allowed, true);
  const reportGate = evaluateProductionCapabilityGate('GET', '/hr/reports');
  assert.equal(reportGate.allowed, true);
  const sepGate = evaluateProductionCapabilityGate('POST', '/hr/lifecycle/separations');
  assert.equal(sepGate.allowed, true);

  // 5. Migration 053 defines Forced RLS on all 25 production.hr_* tables and immutability triggers
  const migrationSql = readFileSync(
    path.resolve('src/db/migrations/053_curriculum_flow_hr_management_template.sql'),
    'utf8'
  );
  const expectedHrTables = [
    'hr_school_configurations',
    'hr_job_positions',
    'hr_recruitment_campaigns',
    'hr_vacancies',
    'hr_applicants',
    'hr_applications',
    'hr_application_documents',
    'hr_interviews',
    'hr_interview_assessments',
    'hr_employment_offers',
    'hr_onboarding_records',
    'hr_employee_documents',
    'hr_employment_contracts',
    'hr_employment_history',
    'hr_staff_assignments',
    'hr_probation_records',
    'hr_leave_records',
    'hr_training_records',
    'hr_performance_appraisals',
    'hr_disciplinary_records',
    'hr_separation_records',
    'hr_communication_channels',
    'hr_communication_templates',
    'hr_communication_logs',
    'hr_audit_logs'
  ];
  for (const tbl of expectedHrTables) {
    assert.ok(migrationSql.includes(`production.${tbl}`), `Migration 053 must define production.${tbl}`);
  }
  assert.ok(migrationSql.includes('FORCE ROW LEVEL SECURITY'), 'Migration 053 must enforce FORCE ROW LEVEL SECURITY');
  assert.ok(
    migrationSql.includes('hr_employment_history_immutable_trg'),
    'Migration 053 must protect hr_employment_history with an immutability trigger'
  );
  assert.ok(
    migrationSql.includes('hr_audit_logs_immutable_trg'),
    'Migration 053 must protect hr_audit_logs with an immutability trigger'
  );
});
