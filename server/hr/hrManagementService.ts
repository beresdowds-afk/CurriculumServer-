import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import {
  createVerifiedTenantPrincipal,
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import { assertAuthorized, type AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import {
  DEFAULT_HR_MANAGEMENT_SETTINGS,
  validateHrManagementSettings
} from '../../src/data/hrManagementFeatureTemplate';
import {
  HR_DOCUMENT_CATEGORIES,
  HR_EMPLOYMENT_CATEGORIES,
  HR_EMPLOYMENT_TYPES,
  HR_LEAVE_TYPES,
  HR_RECRUITMENT_STAGES,
  HR_SEPARATION_TYPES,
  HR_VACANCY_STATUSES,
  type HrApplicationRecord,
  type HrAuditLogRecord,
  type HrCommunicationChannel,
  type HrCommunicationEventType,
  type HrCommunicationLogRecord,
  type HrDocumentCategory,
  type HrDocumentRecord,
  type HrEmployeeProfileRecord,
  type HrEmploymentCategory,
  type HrEmploymentHistoryEventType,
  type HrEmploymentHistoryRecord,
  type HrEmploymentOfferRecord,
  type HrEmploymentType,
  type HrInterviewAssessmentRecord,
  type HrInterviewRecord,
  type HrLeaveType,
  type HrManagementConfigSettings,
  type HrRecruitmentStage,
  type HrReportsBundle,
  type HrSchoolConfigurationRecord,
  type HrSeparationType,
  type HrStaffAssignmentRecord,
  type HrVacancyRecord,
  type HrVacancyStatus,
  type PublicVacancySummary
} from '../../packages/shared-types/src/hrManagement';
import { validateAndScanHrDocument } from './documentScanner';
import {
  SchoolHrCommunicationService,
  type HrChannelProviderType,
  mapCommLog
} from './hrCommunicationService';

// ============================================================================
// ARCHITECTURAL BOUNDARY ENFORCEMENT:
// This module implements Curriculum Flow Human Resource Management (CF-HR).
// - ZERO imports or calls to Central IAM (control_plane / platform admin bypass)
// - ZERO imports or calls to CMAG (server/messaging/*)
// - ZERO shared staff pools or cross-school applicant/employee lookups
// ============================================================================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const AUDIT_REDACT_KEYS = new Set([
  'password',
  'passwordhash',
  'secret',
  'apikey',
  'providerapikey',
  'trackingsecret',
  'trackingsecrethash',
  'token',
  'accesstoken',
  'refreshtoken',
  'contentbase64',
  'encryptedcredentials',
  'encrypted_credentials_json'
]);

export class HrManagementError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'HrManagementError';
  }
}

export function sanitizeHrAuditDetails(details: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (AUDIT_REDACT_KEYS.has(k.toLowerCase())) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      clean[k] = sanitizeHrAuditDetails(v as Record<string, unknown>);
    } else if (Array.isArray(v)) {
      clean[k] = v.map(item =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? sanitizeHrAuditDetails(item as Record<string, unknown>)
          : item
      );
    } else {
      clean[k] = v;
    }
  }
  return clean;
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function requireUuid(value: string, label: string): string {
  const trimmed = String(value || '').trim();
  if (!UUID_RE.test(trimmed)) {
    throw new HrManagementError('INVALID_UUID', `${label} must be a valid UUID.`, 400);
  }
  return trimmed;
}

function assertSchoolBoundPrincipal(
  principal: VerifiedTenantPrincipal,
  requestedApplicationInstanceId: string
): string {
  const instanceId = requireUuid(requestedApplicationInstanceId, 'applicationInstanceId');
  // Reject Central IAM / platform control-plane tokens attempting to bypass school-local HR auth
  if (
    principal.role === 'super_admin' ||
    (principal as unknown as { contextKind?: string }).contextKind === 'control_plane'
  ) {
    throw new HrManagementError(
      'CENTRAL_IAM_HR_ACCESS_PROHIBITED',
      'CF-HR requires a school-local authenticated session; Central IAM cannot access school HR records.',
      403
    );
  }
  if (principal.applicationInstanceId && principal.applicationInstanceId !== instanceId) {
    throw new HrManagementError(
      'CROSS_INSTANCE_HR_ACCESS_DENIED',
      'Active school session is bound to a different application instance.',
      403
    );
  }
  return instanceId;
}

function mapConfigRow(row: Record<string, unknown>): HrSchoolConfigurationRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    applicationInstanceId: String(row.application_instance_id),
    templateVersion: String(row.template_version || '1.0.0'),
    schoolDisplayName: String(row.school_display_name),
    recruitmentPortalHeadline: String(row.recruitment_portal_headline),
    recruitmentPortalEnabled: Boolean(row.recruitment_portal_enabled),
    messagingEnabled: Boolean(row.messaging_enabled),
    emailSenderName: String(row.email_sender_name),
    emailSenderAddress: String(row.email_sender_address),
    brandPrimaryColor: String(row.brand_primary_color || '#0f172a'),
    brandAccentColor: String(row.brand_accent_color || '#1d4ed8'),
    workflowStages: Array.isArray(row.workflow_stages_json) ? row.workflow_stages_json : [],
    requiredApplicantDocuments: Array.isArray(row.required_applicant_documents_json)
      ? row.required_applicant_documents_json
      : [],
    applicantDataRetentionDays: Number(row.applicant_data_retention_days ?? 365),
    separatedEmployeeRetentionDays: Number(row.separated_employee_retention_days ?? 2555),
    maxDocumentSizeMb: Number(row.max_document_size_mb ?? 10),
    requireMalwareScanBeforeDownload: row.require_malware_scan_before_download !== false,
    allowAiAdministrativeDrafting: row.allow_ai_administrative_drafting !== false,
    prohibitAutomatedRejections: row.prohibit_automated_rejections !== false,
    interviewCriteria: Array.isArray(row.interview_criteria_json) ? row.interview_criteria_json : [],
    createdAt: toIso(row.created_at || Date.now()),
    updatedAt: toIso(row.updated_at || Date.now())
  };
}

function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(typeof value === 'number' ? value : String(value)).toISOString();
}

function mapVacancyRow(row: Record<string, unknown>): HrVacancyRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    applicationInstanceId: String(row.application_instance_id),
    campaignId: row.campaign_id ? String(row.campaign_id) : null,
    departmentId: row.department_id ? String(row.department_id) : null,
    departmentName: row.department_name ? String(row.department_name) : null,
    positionId: row.position_id ? String(row.position_id) : null,
    vacancyCode: String(row.vacancy_code),
    title: String(row.title),
    description: String(row.description),
    reportingTo: row.reporting_to ? String(row.reporting_to) : null,
    employmentCategory: row.employment_category as HrEmploymentCategory,
    employmentType: row.employment_type as HrEmploymentType,
    qualificationsRequired: Array.isArray(row.qualifications_required_json)
      ? row.qualifications_required_json
      : [],
    minExperienceYears: Number(row.min_experience_years ?? 0),
    compensationRange: row.compensation_range ? String(row.compensation_range) : null,
    requiredDocuments: Array.isArray(row.required_documents_json) ? row.required_documents_json : [],
    opensAt: toIso(row.opens_at),
    closesAt: toIso(row.closes_at),
    status: row.status as HrVacancyRecord['status'],
    createdBy: String(row.created_by),
    createdAt: toIso(row.created_at || Date.now()),
    updatedAt: toIso(row.updated_at || Date.now())
  };
}

function mapApplicationRow(row: Record<string, unknown>): HrApplicationRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    applicationInstanceId: String(row.application_instance_id),
    vacancyId: String(row.vacancy_id),
    vacancyTitle: row.vacancy_title ? String(row.vacancy_title) : undefined,
    applicantId: String(row.applicant_id),
    applicantFullName: row.applicant_full_name ? String(row.applicant_full_name) : undefined,
    applicantEmail: row.applicant_email ? String(row.applicant_email) : undefined,
    applicantPhone: row.applicant_phone ? String(row.applicant_phone) : undefined,
    referenceNumber: String(row.reference_number),
    stage: row.stage as HrRecruitmentStage,
    coverLetter: row.cover_letter ? String(row.cover_letter) : null,
    qualificationsSummary: Array.isArray(row.qualifications_summary_json)
      ? row.qualifications_summary_json
      : [],
    experienceYears: Number(row.experience_years ?? 0),
    communicationConsent: Boolean(row.communication_consent),
    lastDecisionBy: row.last_decision_by ? String(row.last_decision_by) : null,
    lastDecisionNotes: row.last_decision_notes ? String(row.last_decision_notes) : null,
    submittedAt: toIso(row.submitted_at || Date.now()),
    withdrawnAt: row.withdrawn_at ? toIso(row.withdrawn_at) : null,
    retentionExpiresAt: row.retention_expires_at ? toIso(row.retention_expires_at) : null,
    updatedAt: toIso(row.updated_at || Date.now())
  };
}

function mapEmployeeRow(
  row: Record<string, unknown>,
  includeSensitiveFields: boolean
): HrEmployeeProfileRecord {
  const base: HrEmployeeProfileRecord = {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    applicationInstanceId: String(row.application_instance_id || ''),
    userId: row.user_id ? String(row.user_id) : null,
    departmentId: row.department_id ? String(row.department_id) : null,
    departmentName: row.department_name ? String(row.department_name) : null,
    staffNumber: String(row.staff_number),
    firstName: String(row.first_name),
    middleName: row.middle_name ? String(row.middle_name) : null,
    lastName: String(row.last_name),
    email: row.email ? String(row.email) : null,
    designation: String(row.designation),
    employmentCategory: (row.employment_category as HrEmploymentCategory) || 'academic',
    employmentType: (row.employment_type as HrEmploymentType) || 'full_time',
    status: (row.status || 'active') as HrEmployeeProfileRecord['status'],
    probationStatus: String(row.probation_status || 'none'),
    appointmentDate: row.appointment_date ? toIso(row.appointment_date).slice(0, 10) : null,
    confirmationDate: row.confirmation_date ? toIso(row.confirmation_date).slice(0, 10) : null,
    reportingSupervisorStaffId: row.reporting_supervisor_staff_id ? String(row.reporting_supervisor_staff_id) : null,
    verificationStatus: String(row.verification_status || 'pending'),
    createdAt: toIso(row.created_at || Date.now()),
    updatedAt: toIso(row.updated_at || Date.now())
  };

  if (includeSensitiveFields) {
    base.phone = row.phone ? String(row.phone) : null;
    base.dateOfBirth = row.date_of_birth ? toIso(row.date_of_birth).slice(0, 10) : null;
    base.gender = row.gender ? String(row.gender) : null;
    base.addressLine = row.address_line ? String(row.address_line) : null;
    base.emergencyContact = (row.emergency_contact_json || null) as Record<string, unknown> | null;
    base.qualifications = Array.isArray(row.qualifications_json) ? row.qualifications_json : [];
    base.professionalCertifications = Array.isArray(row.professional_certifications_json)
      ? row.professional_certifications_json
      : [];
    base.professionalRegistrationNumber = row.professional_registration_number
      ? String(row.professional_registration_number)
      : null;
    base.separationDate = row.separation_date ? toIso(row.separation_date).slice(0, 10) : null;
    base.separationReason = row.separation_reason ? String(row.separation_reason) : null;
  }

  return base;
}

function mapDocRow(row: Record<string, unknown>, ownerType: 'applicant' | 'employee'): HrDocumentRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    applicationInstanceId: String(row.application_instance_id),
    ownerType,
    ownerId: String(ownerType === 'applicant' ? row.application_id : row.staff_id),
    category: row.category as HrDocumentRecord['category'],
    fileName: String(row.file_name),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    sha256Hex: String(row.sha256_hex),
    versionNumber: Number(row.version_number ?? 1),
    scanStatus: row.scan_status as HrDocumentRecord['scanStatus'],
    scanEngine: String(row.scan_engine || 'cf-hr-byte-scanner-v1'),
    scanFindings: Array.isArray(row.scan_findings_json) ? row.scan_findings_json : [],
    scannedAt: toIso(row.scanned_at || Date.now()),
    verificationStatus: (row.verification_status || 'unverified') as HrDocumentRecord['verificationStatus'],
    verifiedBy: row.verified_by ? String(row.verified_by) : null,
    verifiedAt: row.verified_at ? toIso(row.verified_at) : null,
    expiresAt: row.expires_at ? toIso(row.expires_at) : null,
    retentionUntil: row.retention_until ? toIso(row.retention_until) : null,
    storageObjectKey: String(row.storage_object_key),
    confidential: row.confidential !== false,
    deletedAt: row.deleted_at ? toIso(row.deleted_at) : null,
    uploadedAt: toIso(row.uploaded_at || Date.now())
  };
}

export class HrManagementService {
  private readonly pool: DatabasePool;
  private readonly commService: SchoolHrCommunicationService;

  constructor(options: { pool: DatabasePool; commService?: SchoolHrCommunicationService }) {
    this.pool = options.pool;
    this.commService = options.commService ?? new SchoolHrCommunicationService();
  }

  private async resolveSchoolIdInTx(
    client: DatabaseClient,
    tenantId: string,
    applicationInstanceId: string
  ): Promise<{ schoolId: string; schoolName: string }> {
    const res = await client.query<{ school_id: string; school_name: string }>(
      `SELECT ai.school_id, s.name AS school_name
       FROM production.application_instances ai
       JOIN production.schools s ON s.tenant_id = ai.tenant_id AND s.id = ai.school_id
       WHERE ai.tenant_id = $1 AND ai.id = $2
       LIMIT 1`,
      [tenantId, applicationInstanceId]
    );
    if (!res.rows[0]) {
      throw new HrManagementError(
        'HR_INSTANCE_NOT_FOUND',
        'School application instance was not found within this tenant boundary.',
        404
      );
    }
    return {
      schoolId: String(res.rows[0].school_id),
      schoolName: String(res.rows[0].school_name)
    };
  }

  private async writeAuditInTx(
    client: DatabaseClient,
    input: {
      tenantId: string;
      schoolId: string;
      applicationInstanceId: string;
      actorUserId?: string | null;
      actorRole?: string | null;
      action: string;
      targetType: string;
      targetId?: string | null;
      details?: Record<string, unknown>;
    }
  ): Promise<void> {
    await client.query(
      `INSERT INTO production.hr_audit_logs (
         tenant_id, school_id, application_instance_id,
         actor_user_id, actor_role, action, target_type, target_id, details_json
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
      [
        input.tenantId,
        input.schoolId,
        input.applicationInstanceId,
        input.actorUserId ?? null,
        input.actorRole ?? null,
        input.action,
        input.targetType,
        input.targetId ?? null,
        JSON.stringify(sanitizeHrAuditDetails(input.details ?? {}))
      ]
    );
  }

  private async appendEmploymentHistoryInTx(
    client: DatabaseClient,
    input: {
      tenantId: string;
      schoolId: string;
      applicationInstanceId: string;
      staffId: string;
      eventType: HrEmploymentHistoryEventType;
      effectiveDate: string;
      previousState: Record<string, unknown>;
      newState: Record<string, unknown>;
      reason?: string | null;
      recordedBy: string;
    }
  ): Promise<HrEmploymentHistoryRecord> {
    const res = await client.query<Record<string, unknown>>(
      `INSERT INTO production.hr_employment_history (
         tenant_id, school_id, application_instance_id, staff_id,
         event_type, effective_date, previous_state_json, new_state_json,
         reason, recorded_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)
       RETURNING *`,
      [
        input.tenantId,
        input.schoolId,
        input.applicationInstanceId,
        input.staffId,
        input.eventType,
        input.effectiveDate,
        JSON.stringify(sanitizeHrAuditDetails(input.previousState)),
        JSON.stringify(sanitizeHrAuditDetails(input.newState)),
        input.reason ?? null,
        input.recordedBy
      ]
    );
    const row = res.rows[0];
    return {
      id: String(row.id),
      staffId: String(row.staff_id),
      eventType: row.event_type as HrEmploymentHistoryEventType,
      effectiveDate: toIso(row.effective_date).slice(0, 10),
      previousState: (row.previous_state_json || {}) as Record<string, unknown>,
      newState: (row.new_state_json || {}) as Record<string, unknown>,
      reason: row.reason ? String(row.reason) : null,
      recordedBy: String(row.recorded_by),
      recordedAt: toIso(row.recorded_at || Date.now())
    };
  }

  // ===========================================================================
  // 1. PROVISIONING FOUNDATION (Independent per school instance)
  // ===========================================================================
  async provisionHrForInstanceInTransaction(
    client: DatabaseClient,
    input: {
      tenantId: string;
      schoolId: string;
      applicationInstanceId: string;
      schoolName: string;
      actorUserId?: string;
      settings?: Partial<HrManagementConfigSettings>;
    }
  ): Promise<{
    configuration: HrSchoolConfigurationRecord;
    departmentsSeeded: number;
    verificationPassed: boolean;
  }> {
    const merged: HrManagementConfigSettings = {
      ...DEFAULT_HR_MANAGEMENT_SETTINGS,
      schoolDisplayName: input.schoolName || DEFAULT_HR_MANAGEMENT_SETTINGS.schoolDisplayName,
      ...(input.settings || {})
    };
    const validated = validateHrManagementSettings(merged);
    if (!validated.valid || !validated.settings) {
      throw new HrManagementError(
        'HR_PROVISIONING_CONFIG_INVALID',
        `Invalid CF-HR provisioning configuration: ${validated.errors.join(' ')}`,
        400
      );
    }
    const cfg = validated.settings;

    const cfgRes = await client.query<Record<string, unknown>>(
      `INSERT INTO production.hr_school_configurations (
         tenant_id, school_id, application_instance_id,
         school_display_name, recruitment_portal_headline, recruitment_portal_enabled,
         messaging_enabled, email_sender_name, email_sender_address,
         workflow_stages_json, required_applicant_documents_json,
         applicant_data_retention_days, separated_employee_retention_days,
         max_document_size_mb, require_malware_scan_before_download,
         allow_ai_administrative_drafting, prohibit_automated_rejections,
         interview_criteria_json, role_mappings_json
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9,
         $10::jsonb, $11::jsonb, $12, $13, $14, true, $15, true, $16::jsonb, $17::jsonb
       )
       ON CONFLICT (tenant_id, school_id, application_instance_id)
       DO UPDATE SET
         school_display_name = EXCLUDED.school_display_name,
         updated_at = now()
       RETURNING *`,
      [
        input.tenantId,
        input.schoolId,
        input.applicationInstanceId,
        cfg.schoolDisplayName,
        cfg.recruitmentPortalHeadline,
        cfg.recruitmentPortalEnabled,
        cfg.messagingEnabled,
        cfg.emailSenderName,
        cfg.emailSenderAddress,
        JSON.stringify(cfg.defaultWorkflowStages),
        JSON.stringify(cfg.requiredApplicantDocuments),
        cfg.applicantDataRetentionDays,
        cfg.separatedEmployeeRetentionDays,
        cfg.maxDocumentSizeMb,
        cfg.allowAiAdministrativeDrafting,
        JSON.stringify(cfg.defaultInterviewCriteria),
        JSON.stringify(cfg.roleMappings)
      ]
    );

    let departmentsSeeded = 0;
    for (const dept of cfg.defaultDepartments) {
      await client.query(
        `INSERT INTO production.school_departments (
           tenant_id, school_id, application_instance_id, name, code, department_category, status
         ) VALUES ($1, $2, $3, $4, $5, $6, 'active')
         ON CONFLICT (tenant_id, school_id, code) DO NOTHING`,
        [input.tenantId, input.schoolId, input.applicationInstanceId, dept.name, dept.code, dept.category]
      );
      departmentsSeeded++;
    }

    await this.commService.seedDefaultTemplatesInTransaction(client, {
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId
    });

    await this.writeAuditInTx(client, {
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      actorUserId: input.actorUserId ?? null,
      actorRole: 'provisioning_engine',
      action: 'hr.instance.provisioned',
      targetType: 'hr_school_configuration',
      targetId: String(cfgRes.rows[0].id),
      details: {
        templateId: 'curriculum-flow-hr-management',
        templateVersion: '1.0.0',
        departmentsSeeded
      }
    });

    return {
      configuration: mapConfigRow(cfgRes.rows[0]),
      departmentsSeeded,
      verificationPassed: true
    };
  }

  // ===========================================================================
  // 2. SCHOOL HR CONFIGURATION & DEPARTMENTS
  // ===========================================================================
  async getSchoolHrConfig(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string
  ): Promise<HrSchoolConfigurationRecord> {
    assertAuthorized(actor, PERMISSIONS.hrConfigRead);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.hr_school_configurations
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
         LIMIT 1`,
        [principal.tenantId, schoolId, instanceId]
      );
      if (!res.rows[0]) {
        throw new HrManagementError('HR_NOT_PROVISIONED', 'CF-HR is not yet provisioned for this school instance.', 404);
      }
      return mapConfigRow(res.rows[0]);
    });
  }

  async updateSchoolHrConfig(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    patch: Partial<{
      schoolDisplayName: string;
      recruitmentPortalHeadline: string;
      recruitmentPortalEnabled: boolean;
      messagingEnabled: boolean;
      emailSenderName: string;
      emailSenderAddress: string;
      brandPrimaryColor: string;
      brandAccentColor: string;
      applicantDataRetentionDays: number;
      separatedEmployeeRetentionDays: number;
      maxDocumentSizeMb: number;
      allowAiAdministrativeDrafting: boolean;
      interviewCriteria: string[];
    }>
  ): Promise<HrSchoolConfigurationRecord> {
    assertAuthorized(actor, PERMISSIONS.hrConfigManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const currentRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.hr_school_configurations
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
         FOR UPDATE`,
        [principal.tenantId, schoolId, instanceId]
      );
      if (!currentRes.rows[0]) {
        throw new HrManagementError('HR_NOT_PROVISIONED', 'CF-HR is not yet provisioned for this school instance.', 404);
      }
      const cur = mapConfigRow(currentRes.rows[0]);
      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.hr_school_configurations
         SET school_display_name = $4,
             recruitment_portal_headline = $5,
             recruitment_portal_enabled = $6,
             messaging_enabled = $7,
             email_sender_name = $8,
             email_sender_address = $9,
             brand_primary_color = $10,
             brand_accent_color = $11,
             applicant_data_retention_days = $12,
             separated_employee_retention_days = $13,
             max_document_size_mb = $14,
             allow_ai_administrative_drafting = $15,
             interview_criteria_json = $16::jsonb,
             updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          patch.schoolDisplayName?.trim() || cur.schoolDisplayName,
          patch.recruitmentPortalHeadline?.trim() || cur.recruitmentPortalHeadline,
          patch.recruitmentPortalEnabled ?? cur.recruitmentPortalEnabled,
          patch.messagingEnabled ?? cur.messagingEnabled,
          patch.emailSenderName?.trim() || cur.emailSenderName,
          patch.emailSenderAddress?.trim() || cur.emailSenderAddress,
          patch.brandPrimaryColor?.trim() || cur.brandPrimaryColor,
          patch.brandAccentColor?.trim() || cur.brandAccentColor,
          patch.applicantDataRetentionDays ?? cur.applicantDataRetentionDays,
          patch.separatedEmployeeRetentionDays ?? cur.separatedEmployeeRetentionDays,
          patch.maxDocumentSizeMb ?? cur.maxDocumentSizeMb,
          patch.allowAiAdministrativeDrafting ?? cur.allowAiAdministrativeDrafting,
          JSON.stringify(patch.interviewCriteria ?? cur.interviewCriteria)
        ]
      );
      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.config.updated',
        targetType: 'hr_school_configuration',
        targetId: String(updated.rows[0].id),
        details: { updatedFields: Object.keys(patch) }
      });
      return mapConfigRow(updated.rows[0]);
    });
  }

  // ===========================================================================
  // 3. RECRUITMENT CAMPAIGNS & VACANCIES (School-Owned)
  // ===========================================================================
  async createCampaign(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      campaignCode: string;
      title: string;
      description?: string;
      opensAt: string;
      closesAt: string;
      status?: 'draft' | 'active' | 'suspended' | 'closed';
    }
  ): Promise<{ id: string; campaignCode: string; title: string; status: string }> {
    assertAuthorized(actor, PERMISSIONS.hrRecruitmentManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    if (new Date(input.closesAt).getTime() <= new Date(input.opensAt).getTime()) {
      throw new HrManagementError('INVALID_CAMPAIGN_DATES', 'Campaign close date must be after open date.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO production.hr_recruitment_campaigns (
           tenant_id, school_id, application_instance_id, campaign_code,
           title, description, opens_at, closes_at, status, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id, campaign_code, title, status`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          input.campaignCode.trim().toUpperCase(),
          input.title.trim(),
          input.description?.trim() || null,
          input.opensAt,
          input.closesAt,
          input.status ?? 'active',
          actor.userId
        ]
      );
      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.campaign.created',
        targetType: 'hr_recruitment_campaign',
        targetId: String(res.rows[0].id),
        details: { campaignCode: res.rows[0].campaign_code }
      });
      return {
        id: String(res.rows[0].id),
        campaignCode: String(res.rows[0].campaign_code),
        title: String(res.rows[0].title),
        status: String(res.rows[0].status)
      };
    });
  }

  async createVacancy(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      campaignId?: string | null;
      departmentId?: string | null;
      positionId?: string | null;
      vacancyCode: string;
      title: string;
      description: string;
      reportingTo?: string;
      employmentCategory: HrEmploymentCategory;
      employmentType: HrEmploymentType;
      qualificationsRequired: string[];
      minExperienceYears: number;
      compensationRange?: string;
      requiredDocuments?: HrDocumentCategory[];
      opensAt: string;
      closesAt: string;
      status?: HrVacancyStatus;
    }
  ): Promise<HrVacancyRecord> {
    assertAuthorized(actor, PERMISSIONS.hrRecruitmentManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    if (!(HR_EMPLOYMENT_CATEGORIES as readonly string[]).includes(input.employmentCategory)) {
      throw new HrManagementError('INVALID_EMPLOYMENT_CATEGORY', 'Invalid employment category.', 400);
    }
    if (!(HR_EMPLOYMENT_TYPES as readonly string[]).includes(input.employmentType)) {
      throw new HrManagementError('INVALID_EMPLOYMENT_TYPE', 'Invalid employment type.', 400);
    }
    if (new Date(input.closesAt).getTime() <= new Date(input.opensAt).getTime()) {
      throw new HrManagementError('INVALID_VACANCY_DATES', 'Vacancy closing date must be after opening date.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO production.hr_vacancies (
           tenant_id, school_id, application_instance_id, campaign_id, department_id, position_id,
           vacancy_code, title, description, reporting_to, employment_category, employment_type,
           qualifications_required_json, min_experience_years, compensation_range,
           required_documents_json, opens_at, closes_at, status, created_by
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11, $12,
           $13::jsonb, $14, $15,
           $16::jsonb, $17, $18, $19, $20
         )
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          input.campaignId ?? null,
          input.departmentId ?? null,
          input.positionId ?? null,
          input.vacancyCode.trim().toUpperCase(),
          input.title.trim(),
          input.description.trim(),
          input.reportingTo?.trim() || null,
          input.employmentCategory,
          input.employmentType,
          JSON.stringify(input.qualificationsRequired || []),
          Math.max(0, Number(input.minExperienceYears || 0)),
          input.compensationRange?.trim() || null,
          JSON.stringify(input.requiredDocuments || ['cv_resume', 'educational_certificate']),
          input.opensAt,
          input.closesAt,
          input.status ?? 'draft',
          actor.userId
        ]
      );
      const mapped = mapVacancyRow(res.rows[0]);
      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.vacancy.created',
        targetType: 'hr_vacancy',
        targetId: mapped.id,
        details: { vacancyCode: mapped.vacancyCode, status: mapped.status }
      });
      return mapped;
    });
  }

  async updateVacancyStatus(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    vacancyId: string,
    status: HrVacancyStatus
  ): Promise<HrVacancyRecord> {
    assertAuthorized(actor, PERMISSIONS.hrRecruitmentManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeVacancyId = requireUuid(vacancyId, 'vacancyId');
    if (!(HR_VACANCY_STATUSES as readonly string[]).includes(status)) {
      throw new HrManagementError('INVALID_VACANCY_STATUS', 'Unsupported vacancy status.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `UPDATE production.hr_vacancies
         SET status = $4, updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND id = $5
         RETURNING *`,
        [principal.tenantId, schoolId, instanceId, status, safeVacancyId]
      );
      if (!res.rows[0]) {
        throw new HrManagementError('VACANCY_NOT_FOUND', 'Vacancy not found in this school instance.', 404);
      }
      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: `hr.vacancy.status_${status}`,
        targetType: 'hr_vacancy',
        targetId: safeVacancyId,
        details: { status }
      });
      return mapVacancyRow(res.rows[0]);
    });
  }

  async listVacancies(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string
  ): Promise<HrVacancyRecord[]> {
    assertAuthorized(actor, PERMISSIONS.hrRecruitmentRead);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT v.*, d.name AS department_name
         FROM production.hr_vacancies v
         LEFT JOIN production.school_departments d
           ON d.tenant_id = v.tenant_id AND d.school_id = v.school_id AND d.id = v.department_id
         WHERE v.tenant_id = $1 AND v.school_id = $2 AND v.application_instance_id = $3
         ORDER BY v.created_at DESC`,
        [principal.tenantId, schoolId, instanceId]
      );
      return res.rows.map(mapVacancyRow);
    });
  }

  // ===========================================================================
  // 4. PUBLIC SCHOOL RECRUITMENT PORTAL (Isolated from School Users)
  // ===========================================================================
  private buildPublicPortalPrincipal(tenantId: string, applicationInstanceId: string): VerifiedTenantPrincipal {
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
        issuer: 'cf_hr_public_portal',
        audience: applicationInstanceId,
        role: 'public_recruitment_portal',
        issuedAt: now,
        expiresAt: now + 120_000,
        tokenSignature: 'public_portal_scoped',
        permissions: [],
        applicationInstanceId
      }
    });
  }

  async getPublicRecruitmentPortal(
    tenantId: string,
    applicationInstanceId: string
  ): Promise<{
    schoolDisplayName: string;
    headline: string;
    brandPrimaryColor: string;
    brandAccentColor: string;
    portalEnabled: boolean;
    vacancies: PublicVacancySummary[];
  }> {
    const safeTenantId = requireUuid(tenantId, 'tenantId');
    const safeInstanceId = requireUuid(applicationInstanceId, 'applicationInstanceId');
    const portalPrincipal = this.buildPublicPortalPrincipal(safeTenantId, safeInstanceId);
    return withTenantTransaction(this.pool, portalPrincipal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, safeTenantId, safeInstanceId);
      const cfgRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.hr_school_configurations
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
         LIMIT 1`,
        [safeTenantId, schoolId, safeInstanceId]
      );
      if (!cfgRes.rows[0]) {
        throw new HrManagementError('RECRUITMENT_PORTAL_NOT_CONFIGURED', 'Recruitment portal is not provisioned for this school.', 404);
      }
      const cfg = mapConfigRow(cfgRes.rows[0]);
      if (!cfg.recruitmentPortalEnabled) {
        return {
          schoolDisplayName: cfg.schoolDisplayName,
          headline: cfg.recruitmentPortalHeadline,
          brandPrimaryColor: cfg.brandPrimaryColor,
          brandAccentColor: cfg.brandAccentColor,
          portalEnabled: false,
          vacancies: []
        };
      }
      const vacRes = await client.query<Record<string, unknown>>(
        `SELECT v.*, d.name AS department_name
         FROM production.hr_vacancies v
         LEFT JOIN production.school_departments d
           ON d.tenant_id = v.tenant_id AND d.school_id = v.school_id AND d.id = v.department_id
         WHERE v.tenant_id = $1 AND v.school_id = $2 AND v.application_instance_id = $3
           AND v.status = 'published' AND v.closes_at > now()
         ORDER BY v.closes_at ASC`,
        [safeTenantId, schoolId, safeInstanceId]
      );
      return {
        schoolDisplayName: cfg.schoolDisplayName,
        headline: cfg.recruitmentPortalHeadline,
        brandPrimaryColor: cfg.brandPrimaryColor,
        brandAccentColor: cfg.brandAccentColor,
        portalEnabled: true,
        vacancies: vacRes.rows.map(r => {
          const v = mapVacancyRow(r);
          return {
            id: v.id,
            vacancyCode: v.vacancyCode,
            title: v.title,
            description: v.description,
            departmentName: v.departmentName,
            reportingTo: v.reportingTo,
            employmentCategory: v.employmentCategory,
            employmentType: v.employmentType,
            qualificationsRequired: v.qualificationsRequired,
            minExperienceYears: v.minExperienceYears,
            compensationRange: v.compensationRange,
            requiredDocuments: v.requiredDocuments,
            opensAt: v.opensAt,
            closesAt: v.closesAt
          };
        })
      };
    });
  }

  async submitPublicApplication(input: {
    tenantId: string;
    applicationInstanceId: string;
    vacancyId: string;
    fullName: string;
    email: string;
    phone: string;
    addressLine?: string;
    qualifications: string[];
    experienceYears: number;
    coverLetter?: string;
    communicationConsent: boolean;
    documents?: Array<{
      category: HrDocumentCategory;
      fileName: string;
      mimeType: string;
      contentBase64: string;
    }>;
  }): Promise<{
    application: HrApplicationRecord;
    trackingSecret: string;
    documents: HrDocumentRecord[];
    acknowledgementLog: HrCommunicationLogRecord;
  }> {
    const safeTenantId = requireUuid(input.tenantId, 'tenantId');
    const safeInstanceId = requireUuid(input.applicationInstanceId, 'applicationInstanceId');
    const safeVacancyId = requireUuid(input.vacancyId, 'vacancyId');
    const email = String(input.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new HrManagementError('INVALID_APPLICANT_EMAIL', 'A valid applicant email is required.', 400);
    }
    const phone = String(input.phone || '').trim();
    if (phone.length < 5) {
      throw new HrManagementError('INVALID_APPLICANT_PHONE', 'A valid applicant phone number is required.', 400);
    }

    const portalPrincipal = this.buildPublicPortalPrincipal(safeTenantId, safeInstanceId);

    return withTenantTransaction(this.pool, portalPrincipal, async client => {
      const { schoolId, schoolName } = await this.resolveSchoolIdInTx(client, safeTenantId, safeInstanceId);
      const cfgRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.hr_school_configurations
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
         LIMIT 1`,
        [safeTenantId, schoolId, safeInstanceId]
      );
      if (!cfgRes.rows[0]) {
        throw new HrManagementError('HR_NOT_PROVISIONED', 'School recruitment portal is not provisioned.', 404);
      }
      const cfg = mapConfigRow(cfgRes.rows[0]);
      if (!cfg.recruitmentPortalEnabled) {
        throw new HrManagementError('RECRUITMENT_PORTAL_DISABLED', 'Recruitment portal is currently closed.', 403);
      }

      const vacRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.hr_vacancies
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
           AND id = $4 AND status = 'published' AND closes_at > now()
         LIMIT 1`,
        [safeTenantId, schoolId, safeInstanceId, safeVacancyId]
      );
      if (!vacRes.rows[0]) {
        throw new HrManagementError('VACANCY_UNAVAILABLE', 'This vacancy is not open for applications.', 404);
      }
      const vacancy = mapVacancyRow(vacRes.rows[0]);

      // Scan every uploaded applicant document BEFORE persisting anything
      const maxSizeBytes = cfg.maxDocumentSizeMb * 1024 * 1024;
      const scannedDocs: Array<{
        category: NonNullable<typeof input.documents>[number]['category'];
        scan: Awaited<ReturnType<typeof validateAndScanHrDocument>>;
      }> = [];
      for (const doc of input.documents || []) {
        let scan;
        try {
          scan = await validateAndScanHrDocument({
            fileName: doc.fileName,
            mimeType: doc.mimeType,
            contentBase64: doc.contentBase64,
            maxSizeBytes
          });
        } catch (err) {
          throw new HrManagementError(
            'INVALID_DOCUMENT_UPLOAD',
            err instanceof Error ? err.message : 'Document validation failed.',
            400
          );
        }
        if (!scan.valid || scan.scanStatus !== 'clean') {
          throw new HrManagementError(
            'DOCUMENT_MALWARE_OR_VALIDATION_BLOCKED',
            `Uploaded document '${doc.fileName}' failed security scanning: ${scan.findings.join(', ')}`,
            422,
            { findings: scan.findings, scanEngine: scan.scanEngine }
          );
        }
        scannedDocs.push({ category: doc.category, scan });
      }

      // School-local applicant record ONLY — never queries or links to any other school!
      const retentionExpiresAt = new Date(Date.now() + cfg.applicantDataRetentionDays * 86400 * 1000);
      const existingApplicant = await client.query<{ id: string }>(
        `SELECT id FROM production.hr_applicants
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
           AND lower(email) = lower($4) AND deleted_at IS NULL
         LIMIT 1`,
        [safeTenantId, schoolId, safeInstanceId, email]
      );
      let applicantId: string;
      if (existingApplicant.rows[0]) {
        applicantId = String(existingApplicant.rows[0].id);
        await client.query(
          `UPDATE production.hr_applicants
           SET full_name = $5, phone = $6, address_line = $7,
               qualifications_json = $8::jsonb, experience_years = $9,
               communication_consent = $10, updated_at = now()
           WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND id = $4`,
          [
            safeTenantId,
            schoolId,
            safeInstanceId,
            applicantId,
            input.fullName.trim(),
            phone,
            input.addressLine?.trim() || null,
            JSON.stringify(input.qualifications || []),
            Math.max(0, Number(input.experienceYears || 0)),
            Boolean(input.communicationConsent)
          ]
        );
      } else {
        const insertedApp = await client.query<{ id: string }>(
          `INSERT INTO production.hr_applicants (
             tenant_id, school_id, application_instance_id, full_name, email, phone,
             address_line, qualifications_json, experience_years,
             communication_consent, retention_expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)
           RETURNING id`,
          [
            safeTenantId,
            schoolId,
            safeInstanceId,
            input.fullName.trim(),
            email,
            phone,
            input.addressLine?.trim() || null,
            JSON.stringify(input.qualifications || []),
            Math.max(0, Number(input.experienceYears || 0)),
            Boolean(input.communicationConsent),
            retentionExpiresAt
          ]
        );
        applicantId = String(insertedApp.rows[0].id);
      }

      // Duplicate application detection STRICTLY within this school instance + vacancy
      const duplicateCheck = await client.query<{ id: string }>(
        `SELECT id FROM production.hr_applications
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
           AND vacancy_id = $4 AND applicant_id = $5 AND stage <> 'withdrawn'
         LIMIT 1`,
        [safeTenantId, schoolId, safeInstanceId, safeVacancyId, applicantId]
      );
      if (duplicateCheck.rows[0]) {
        throw new HrManagementError(
          'DUPLICATE_APPLICATION_IN_SCHOOL',
          'An active application for this vacancy already exists within this school.',
          409
        );
      }

      const referenceNumber = `HR-${vacancy.vacancyCode}-${randomBytes(3).toString('hex').toUpperCase()}`;
      const trackingSecret = `trk_${randomBytes(18).toString('base64url')}`;
      const trackingSecretHash = sha256Buffer(trackingSecret);

      const appRes = await client.query<Record<string, unknown>>(
        `INSERT INTO production.hr_applications (
           tenant_id, school_id, application_instance_id, vacancy_id, applicant_id,
           reference_number, tracking_secret_hash, stage, cover_letter,
           qualifications_summary_json, experience_years, communication_consent,
           retention_expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'application_received', $8, $9::jsonb, $10, $11, $12)
         RETURNING *`,
        [
          safeTenantId,
          schoolId,
          safeInstanceId,
          safeVacancyId,
          applicantId,
          referenceNumber,
          trackingSecretHash,
          input.coverLetter?.trim() || null,
          JSON.stringify(input.qualifications || []),
          Math.max(0, Number(input.experienceYears || 0)),
          Boolean(input.communicationConsent),
          retentionExpiresAt
        ]
      );
      const application = mapApplicationRow({
        ...appRes.rows[0],
        vacancy_title: vacancy.title,
        applicant_full_name: input.fullName.trim(),
        applicant_email: email,
        applicant_phone: phone
      });

      const persistedDocs: HrDocumentRecord[] = [];
      for (const item of scannedDocs) {
        const storageKey = `schools/${safeTenantId}/${safeInstanceId}/hr/applicants/${application.id}/${randomUUID()}_${item.scan.sanitizedFileName}`;
        const docRes = await client.query<Record<string, unknown>>(
          `INSERT INTO production.hr_application_documents (
             tenant_id, school_id, application_instance_id, application_id, applicant_id,
             category, file_name, mime_type, size_bytes, sha256_hex, version_number,
             storage_object_key, scan_status, scan_engine, scan_findings_json, scanned_at,
             retention_until
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11, $12, $13, $14::jsonb, $15, $16)
           RETURNING *`,
          [
            safeTenantId,
            schoolId,
            safeInstanceId,
            application.id,
            applicantId,
            item.category,
            item.scan.sanitizedFileName,
            item.scan.mimeType,
            item.scan.sizeBytes,
            item.scan.sha256Hex,
            storageKey,
            item.scan.scanStatus,
            item.scan.scanEngine,
            JSON.stringify(item.scan.findings),
            item.scan.scannedAt,
            retentionExpiresAt
          ]
        );
        persistedDocs.push(mapDocRow(docRes.rows[0], 'applicant'));
      }

      const acknowledgementLog = await this.commService.dispatchSchoolHrMessageInTransaction(client, {
        tenantId: safeTenantId,
        schoolId,
        applicationInstanceId: safeInstanceId,
        channel: 'email',
        eventType: 'application_acknowledgement',
        recipientType: 'applicant',
        recipientId: applicantId,
        recipientAddress: email,
        hasConsent: Boolean(input.communicationConsent),
        variables: {
          recipientName: input.fullName.trim(),
          schoolName: cfg.schoolDisplayName || schoolName,
          vacancyTitle: vacancy.title,
          referenceNumber
        }
      });

      await this.writeAuditInTx(client, {
        tenantId: safeTenantId,
        schoolId,
        applicationInstanceId: safeInstanceId,
        actorUserId: null,
        actorRole: 'public_applicant',
        action: 'hr.application.submitted',
        targetType: 'hr_application',
        targetId: application.id,
        details: {
          vacancyId: vacancy.id,
          referenceNumber,
          documentCount: persistedDocs.length,
          communicationConsent: Boolean(input.communicationConsent)
        }
      });

      return { application, trackingSecret, documents: persistedDocs, acknowledgementLog };
    });
  }

  async trackPublicApplication(input: {
    tenantId: string;
    applicationInstanceId: string;
    referenceNumber: string;
    trackingSecret: string;
  }): Promise<{
    referenceNumber: string;
    vacancyTitle: string;
    stage: HrRecruitmentStage;
    submittedAt: string;
    updatedAt: string;
    withdrawnAt: string | null;
  }> {
    const safeTenantId = requireUuid(input.tenantId, 'tenantId');
    const safeInstanceId = requireUuid(input.applicationInstanceId, 'applicationInstanceId');
    const portalPrincipal = this.buildPublicPortalPrincipal(safeTenantId, safeInstanceId);
    return withTenantTransaction(this.pool, portalPrincipal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, safeTenantId, safeInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT a.*, v.title AS vacancy_title
         FROM production.hr_applications a
         JOIN production.hr_vacancies v ON v.tenant_id = a.tenant_id AND v.id = a.vacancy_id
         WHERE a.tenant_id = $1 AND a.school_id = $2 AND a.application_instance_id = $3
           AND a.reference_number = $4
         LIMIT 1`,
        [safeTenantId, schoolId, safeInstanceId, input.referenceNumber.trim()]
      );
      const row = res.rows[0];
      if (!row) {
        throw new HrManagementError('APPLICATION_TRACKING_INVALID', 'Invalid application reference or tracking secret.', 404);
      }
      const expectedHash = Buffer.isBuffer(row.tracking_secret_hash)
        ? row.tracking_secret_hash
        : Buffer.from(String(row.tracking_secret_hash));
      const providedHash = sha256Buffer(String(input.trackingSecret || ''));
      if (expectedHash.length !== providedHash.length || !timingSafeEqual(expectedHash, providedHash)) {
        throw new HrManagementError('APPLICATION_TRACKING_INVALID', 'Invalid application reference or tracking secret.', 403);
      }
      return {
        referenceNumber: String(row.reference_number),
        vacancyTitle: String(row.vacancy_title),
        stage: row.stage as HrRecruitmentStage,
        submittedAt: toIso(row.submitted_at),
        updatedAt: toIso(row.updated_at),
        withdrawnAt: row.withdrawn_at ? toIso(row.withdrawn_at) : null
      };
    });
  }

  async withdrawPublicApplication(input: {
    tenantId: string;
    applicationInstanceId: string;
    referenceNumber: string;
    trackingSecret: string;
  }): Promise<{ withdrawn: true; referenceNumber: string }> {
    const safeTenantId = requireUuid(input.tenantId, 'tenantId');
    const safeInstanceId = requireUuid(input.applicationInstanceId, 'applicationInstanceId');
    const portalPrincipal = this.buildPublicPortalPrincipal(safeTenantId, safeInstanceId);
    return withTenantTransaction(this.pool, portalPrincipal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, safeTenantId, safeInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, tracking_secret_hash FROM production.hr_applications
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
           AND reference_number = $4
         FOR UPDATE`,
        [safeTenantId, schoolId, safeInstanceId, input.referenceNumber.trim()]
      );
      const row = res.rows[0];
      if (!row) {
        throw new HrManagementError('APPLICATION_TRACKING_INVALID', 'Invalid application reference or tracking secret.', 404);
      }
      const expectedHash = Buffer.isBuffer(row.tracking_secret_hash)
        ? row.tracking_secret_hash
        : Buffer.from(String(row.tracking_secret_hash));
      const providedHash = sha256Buffer(String(input.trackingSecret || ''));
      if (expectedHash.length !== providedHash.length || !timingSafeEqual(expectedHash, providedHash)) {
        throw new HrManagementError('APPLICATION_TRACKING_INVALID', 'Invalid application reference or tracking secret.', 403);
      }
      await client.query(
        `UPDATE production.hr_applications
         SET stage = 'withdrawn', withdrawn_at = now(), updated_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [safeTenantId, row.id]
      );
      await this.writeAuditInTx(client, {
        tenantId: safeTenantId,
        schoolId,
        applicationInstanceId: safeInstanceId,
        actorUserId: null,
        actorRole: 'public_applicant',
        action: 'hr.application.withdrawn',
        targetType: 'hr_application',
        targetId: String(row.id),
        details: { referenceNumber: input.referenceNumber.trim() }
      });
      return { withdrawn: true, referenceNumber: input.referenceNumber.trim() };
    });
  }

  // ===========================================================================
  // 5. RECRUITMENT LIFECYCLE, INTERVIEWS, OFFERS & ONBOARDING (Human-Gated)
  // ===========================================================================
  async listApplications(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    vacancyId?: string
  ): Promise<HrApplicationRecord[]> {
    assertAuthorized(actor, PERMISSIONS.hrApplicantsRead);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const params: unknown[] = [principal.tenantId, schoolId, instanceId];
      let filterSql = '';
      if (vacancyId) {
        params.push(requireUuid(vacancyId, 'vacancyId'));
        filterSql = `AND a.vacancy_id = $4`;
      }
      const res = await client.query<Record<string, unknown>>(
        `SELECT a.*, v.title AS vacancy_title,
                ap.full_name AS applicant_full_name, ap.email AS applicant_email, ap.phone AS applicant_phone
         FROM production.hr_applications a
         JOIN production.hr_vacancies v ON v.tenant_id = a.tenant_id AND v.id = a.vacancy_id
         JOIN production.hr_applicants ap ON ap.tenant_id = a.tenant_id AND ap.id = a.applicant_id
         WHERE a.tenant_id = $1 AND a.school_id = $2 AND a.application_instance_id = $3 ${filterSql}
         ORDER BY a.submitted_at DESC`,
        params
      );
      return res.rows.map(mapApplicationRow);
    });
  }

  async advanceApplicationStage(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    applicationId: string,
    input: {
      nextStage: HrRecruitmentStage;
      notes?: string;
      initiatedByAi?: boolean;
      notifyApplicant?: boolean;
    }
  ): Promise<HrApplicationRecord> {
    if (input.initiatedByAi) {
      throw new HrManagementError(
        'AI_DECISION_PROHIBITED',
        'AI may assist with administrative drafting only and is strictly prohibited from rejecting applicants or making employment decisions.',
        403
      );
    }
    if (input.nextStage === 'approved' || input.nextStage === 'appointed') {
      assertAuthorized(actor, PERMISSIONS.hrAppointmentsApprove);
    } else {
      assertAuthorized(actor, PERMISSIONS.hrApplicantsManage);
    }
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeAppId = requireUuid(applicationId, 'applicationId');
    if (!(HR_RECRUITMENT_STAGES as readonly string[]).includes(input.nextStage)) {
      throw new HrManagementError('INVALID_RECRUITMENT_STAGE', 'Invalid recruitment lifecycle stage.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId, schoolName } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `UPDATE production.hr_applications
         SET stage = $4, last_decision_by = $5, last_decision_notes = $6, updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND id = $7
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          input.nextStage,
          actor.userId,
          input.notes?.trim() || null,
          safeAppId
        ]
      );
      if (!res.rows[0]) {
        throw new HrManagementError('APPLICATION_NOT_FOUND', 'Application not found in this school instance.', 404);
      }
      const row = res.rows[0];
      if (input.notifyApplicant) {
        const apRes = await client.query<{ full_name: string; email: string }>(
          `SELECT full_name, email FROM production.hr_applicants WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [principal.tenantId, row.applicant_id]
        );
        if (apRes.rows[0]) {
          await this.commService.dispatchSchoolHrMessageInTransaction(client, {
            tenantId: principal.tenantId,
            schoolId,
            applicationInstanceId: instanceId,
            channel: 'email',
            eventType: input.nextStage === 'rejected' ? 'recruitment_decision' : 'application_status_update',
            recipientType: 'applicant',
            recipientId: String(row.applicant_id),
            recipientAddress: apRes.rows[0].email,
            hasConsent: Boolean(row.communication_consent),
            variables: {
              recipientName: apRes.rows[0].full_name,
              schoolName,
              vacancyTitle: 'School Position',
              referenceNumber: String(row.reference_number),
              stage: input.nextStage
            },
            actorUserId: actor.userId
          });
        }
      }

      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.application.stage_changed',
        targetType: 'hr_application',
        targetId: safeAppId,
        details: { nextStage: input.nextStage }
      });
      return mapApplicationRow(row);
    });
  }

  async scheduleInterview(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      applicationId: string;
      stageNumber: number;
      stageName: string;
      scheduledAt: string;
      locationOrLink: string;
      panelMemberIds: string[];
    }
  ): Promise<HrInterviewRecord> {
    assertAuthorized(actor, PERMISSIONS.hrInterviewsManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeAppId = requireUuid(input.applicationId, 'applicationId');
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO production.hr_interviews (
           tenant_id, school_id, application_instance_id, application_id,
           stage_number, stage_name, scheduled_at, location_or_link,
           panel_member_ids_json, status, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'scheduled', $10)
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          safeAppId,
          Math.max(1, Number(input.stageNumber || 1)),
          input.stageName.trim(),
          input.scheduledAt,
          input.locationOrLink.trim(),
          JSON.stringify(input.panelMemberIds || []),
          actor.userId
        ]
      );
      await client.query(
        `UPDATE production.hr_applications
         SET stage = 'interview_scheduled', last_decision_by = $4, updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND id = $5`,
        [principal.tenantId, schoolId, instanceId, actor.userId, safeAppId]
      );
      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.interview.scheduled',
        targetType: 'hr_interview',
        targetId: String(res.rows[0].id),
        details: { applicationId: safeAppId, stageName: input.stageName }
      });
      const row = res.rows[0];
      return {
        id: String(row.id),
        tenantId: String(row.tenant_id),
        schoolId: String(row.school_id),
        applicationInstanceId: String(row.application_instance_id),
        applicationId: String(row.application_id),
        stageNumber: Number(row.stage_number),
        stageName: String(row.stage_name),
        scheduledAt: toIso(row.scheduled_at),
        locationOrLink: String(row.location_or_link),
        panelMemberIds: Array.isArray(row.panel_member_ids_json) ? row.panel_member_ids_json.map(String) : [],
        status: row.status as HrInterviewRecord['status'],
        createdBy: String(row.created_by),
        createdAt: toIso(row.created_at || Date.now())
      };
    });
  }

  async submitInterviewAssessment(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      interviewId: string;
      applicationId: string;
      criteriaScores: Record<string, number>;
      overallScore: number;
      recommendation: 'strong_hire' | 'hire' | 'hold' | 'no_hire';
      notes: string;
    }
  ): Promise<HrInterviewAssessmentRecord> {
    assertAuthorized(actor, PERMISSIONS.hrInterviewsAssess);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeInterviewId = requireUuid(input.interviewId, 'interviewId');
    const safeAppId = requireUuid(input.applicationId, 'applicationId');
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO production.hr_interview_assessments (
           tenant_id, school_id, application_instance_id, interview_id, application_id,
           assessor_user_id, criteria_scores_json, overall_score, recommendation, notes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          safeInterviewId,
          safeAppId,
          actor.userId,
          JSON.stringify(input.criteriaScores || {}),
          Number(input.overallScore),
          input.recommendation,
          input.notes.trim()
        ]
      );
      await client.query(
        `UPDATE production.hr_applications
         SET stage = 'interview_assessed', last_decision_by = $4, updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND id = $5`,
        [principal.tenantId, schoolId, instanceId, actor.userId, safeAppId]
      );
      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.interview.assessed',
        targetType: 'hr_interview_assessment',
        targetId: String(res.rows[0].id),
        details: { interviewId: safeInterviewId, recommendation: input.recommendation }
      });
      const row = res.rows[0];
      return {
        id: String(row.id),
        interviewId: String(row.interview_id),
        applicationId: String(row.application_id),
        assessorUserId: String(row.assessor_user_id),
        criteriaScores: (row.criteria_scores_json || {}) as Record<string, number>,
        overallScore: Number(row.overall_score),
        recommendation: row.recommendation as HrInterviewAssessmentRecord['recommendation'],
        notes: String(row.notes),
        submittedAt: toIso(row.submitted_at || Date.now())
      };
    });
  }

  async issueEmploymentOffer(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      applicationId: string;
      designation: string;
      departmentId?: string | null;
      employmentCategory: HrEmploymentCategory;
      employmentType: HrEmploymentType;
      proposedStartDate: string;
      compensationTerms?: string;
      probationMonths?: number;
    }
  ): Promise<HrEmploymentOfferRecord> {
    assertAuthorized(actor, PERMISSIONS.hrAppointmentsApprove);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeAppId = requireUuid(input.applicationId, 'applicationId');
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const appRes = await client.query<{ id: string; vacancy_id: string }>(
        `SELECT id, vacancy_id FROM production.hr_applications
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND id = $4
         LIMIT 1`,
        [principal.tenantId, schoolId, instanceId, safeAppId]
      );
      if (!appRes.rows[0]) {
        throw new HrManagementError('APPLICATION_NOT_FOUND', 'Application not found in this school instance.', 404);
      }
      const offerRes = await client.query<Record<string, unknown>>(
        `INSERT INTO production.hr_employment_offers (
           tenant_id, school_id, application_instance_id, application_id, vacancy_id,
           designation, department_id, employment_category, employment_type,
           proposed_start_date, compensation_terms, probation_months, approved_by, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'issued')
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          safeAppId,
          appRes.rows[0].vacancy_id,
          input.designation.trim(),
          input.departmentId ?? null,
          input.employmentCategory,
          input.employmentType,
          input.proposedStartDate,
          input.compensationTerms?.trim() || null,
          input.probationMonths ?? 6,
          actor.userId
        ]
      );
      await client.query(
        `UPDATE production.hr_applications
         SET stage = 'offer_issued', last_decision_by = $4, updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND id = $5`,
        [principal.tenantId, schoolId, instanceId, actor.userId, safeAppId]
      );
      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.offer.issued',
        targetType: 'hr_employment_offer',
        targetId: String(offerRes.rows[0].id),
        details: { applicationId: safeAppId, designation: input.designation }
      });
      const row = offerRes.rows[0];
      return {
        id: String(row.id),
        applicationId: String(row.application_id),
        vacancyId: String(row.vacancy_id),
        designation: String(row.designation),
        departmentId: row.department_id ? String(row.department_id) : null,
        employmentCategory: row.employment_category as HrEmploymentCategory,
        employmentType: row.employment_type as HrEmploymentType,
        proposedStartDate: toIso(row.proposed_start_date).slice(0, 10),
        compensationTerms: row.compensation_terms ? String(row.compensation_terms) : null,
        probationMonths: Number(row.probation_months ?? 6),
        approvedBy: String(row.approved_by),
        approvedAt: toIso(row.approved_at || Date.now()),
        status: row.status as HrEmploymentOfferRecord['status'],
        respondedAt: row.responded_at ? toIso(row.responded_at) : null,
        createdAt: toIso(row.created_at || Date.now())
      };
    });
  }

  async respondAndOnboardOffer(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    offerId: string,
    input: {
      decision: 'accepted' | 'declined';
      staffNumber?: string;
    }
  ): Promise<{
    offerStatus: 'accepted' | 'declined';
    employee?: HrEmployeeProfileRecord;
    historyEntry?: HrEmploymentHistoryRecord;
  }> {
    assertAuthorized(actor, PERMISSIONS.hrEmployeesManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeOfferId = requireUuid(offerId, 'offerId');

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const offerRes = await client.query<Record<string, unknown>>(
        `SELECT o.*, ap.full_name, ap.email, ap.phone, ap.address_line, ap.qualifications_json
         FROM production.hr_employment_offers o
         JOIN production.hr_applications a ON a.tenant_id = o.tenant_id AND a.id = o.application_id
         JOIN production.hr_applicants ap ON ap.tenant_id = a.tenant_id AND ap.id = a.applicant_id
         WHERE o.tenant_id = $1 AND o.school_id = $2 AND o.application_instance_id = $3 AND o.id = $4
         FOR UPDATE`,
        [principal.tenantId, schoolId, instanceId, safeOfferId]
      );
      const offer = offerRes.rows[0];
      if (!offer) {
        throw new HrManagementError('OFFER_NOT_FOUND', 'Employment offer not found in this school instance.', 404);
      }

      await client.query(
        `UPDATE production.hr_employment_offers
         SET status = $4, responded_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3`,
        [principal.tenantId, schoolId, safeOfferId, input.decision]
      );

      if (input.decision === 'declined') {
        await client.query(
          `UPDATE production.hr_applications
           SET stage = 'offer_declined', updated_at = now()
           WHERE tenant_id = $1 AND id = $2`,
          [principal.tenantId, offer.application_id]
        );
        return { offerStatus: 'declined' };
      }

      // Onboarding creates a brand-new school-local production.staff record — NEVER transfers from another school!
      const parts = String(offer.full_name || 'New Staff').trim().split(/\s+/);
      const firstName = parts[0] || 'Staff';
      const lastName = parts.slice(1).join(' ') || firstName;
      const staffNumber =
        input.staffNumber?.trim() || `EMP-${randomBytes(3).toString('hex').toUpperCase()}`;
      const startDate = toIso(offer.proposed_start_date).slice(0, 10);
      const probationEndDate = new Date(
        new Date(startDate).getTime() + Number(offer.probation_months ?? 6) * 30 * 86400 * 1000
      )
        .toISOString()
        .slice(0, 10);

      const staffRes = await client.query<Record<string, unknown>>(
        `INSERT INTO production.staff (
           tenant_id, school_id, application_instance_id, department_id, staff_number,
           first_name, last_name, email, phone, address_line, designation,
           employment_category, employment_type, qualifications_json,
           verification_status, appointment_date, probation_status, probation_end_date, status
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, $10, $11,
           $12, $13, $14::jsonb,
           'verified', $15, 'in_probation', $16, 'active'
         )
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          offer.department_id ?? null,
          staffNumber,
          firstName,
          lastName,
          offer.email,
          offer.phone,
          offer.address_line ?? null,
          offer.designation,
          offer.employment_category,
          offer.employment_type,
          JSON.stringify(offer.qualifications_json || []),
          startDate,
          probationEndDate
        ]
      );
      const staffRow = staffRes.rows[0];

      await client.query(
        `INSERT INTO production.hr_onboarding_records (
           tenant_id, school_id, application_instance_id, offer_id, application_id,
           staff_id, checklist_json, status, initiated_by
         ) VALUES ($1, $2, $3, $4, $5, $6, '{"local_account_required":true,"documents_verified":true}'::jsonb, 'in_progress', $7)`,
        [principal.tenantId, schoolId, instanceId, safeOfferId, offer.application_id, staffRow.id, actor.userId]
      );

      await client.query(
        `INSERT INTO production.hr_probation_records (
           tenant_id, school_id, application_instance_id, staff_id, start_date, expected_end_date, review_outcome
         ) VALUES ($1, $2, $3, $4, $5, $6, 'in_progress')`,
        [principal.tenantId, schoolId, instanceId, staffRow.id, startDate, probationEndDate]
      );

      const historyEntry = await this.appendEmploymentHistoryInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        staffId: String(staffRow.id),
        eventType: 'appointment',
        effectiveDate: startDate,
        previousState: {},
        newState: {
          staffNumber,
          designation: offer.designation,
          employmentCategory: offer.employment_category,
          employmentType: offer.employment_type,
          status: 'active'
        },
        reason: 'Appointed and onboarded from school-local recruitment offer',
        recordedBy: actor.userId
      });

      await client.query(
        `UPDATE production.hr_applications
         SET stage = 'onboarded', last_decision_by = $4, updated_at = now()
         WHERE tenant_id = $1 AND id = $2 AND application_instance_id = $3`,
        [principal.tenantId, offer.application_id, instanceId, actor.userId]
      );

      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.employee.onboarded',
        targetType: 'staff',
        targetId: String(staffRow.id),
        details: { offerId: safeOfferId, staffNumber, designation: offer.designation }
      });

      return {
        offerStatus: 'accepted',
        employee: mapEmployeeRow(staffRow, true),
        historyEntry
      };
    });
  }

  // ===========================================================================
  // 6. EMPLOYEE PROFILES, DIRECTORY (Permission-Redacted) & PERSONNEL DOCUMENTS
  // ===========================================================================
  async listEmployees(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    mode: 'full' | 'directory' = 'directory'
  ): Promise<HrEmployeeProfileRecord[]> {
    const canReadFull = actor.hasPermission(PERMISSIONS.hrEmployeesRead);
    if (mode === 'full') {
      assertAuthorized(actor, PERMISSIONS.hrEmployeesRead);
    } else if (!canReadFull) {
      assertAuthorized(actor, PERMISSIONS.hrDirectoryRead);
    }
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const includeSensitive = mode === 'full' && canReadFull;

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT s.*, d.name AS department_name
         FROM production.staff s
         LEFT JOIN production.school_departments d
           ON d.tenant_id = s.tenant_id AND d.school_id = s.school_id AND d.id = s.department_id
         WHERE s.tenant_id = $1 AND s.school_id = $2
           AND (s.application_instance_id = $3 OR s.application_instance_id IS NULL)
         ORDER BY lower(s.last_name), lower(s.first_name)`,
        [principal.tenantId, schoolId, instanceId]
      );
      return res.rows.map(row => mapEmployeeRow(row, includeSensitive));
    });
  }

  async uploadEmployeeDocument(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      staffId: string;
      category: HrDocumentCategory;
      fileName: string;
      mimeType: string;
      contentBase64: string;
      expiresAt?: string | null;
      confidential?: boolean;
      requireExternalScanner?: boolean;
      env?: NodeJS.ProcessEnv;
      fetchImpl?: typeof fetch;
    }
  ): Promise<HrDocumentRecord> {
    assertAuthorized(actor, PERMISSIONS.hrDocumentsManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeStaffId = requireUuid(input.staffId, 'staffId');
    if (!(HR_DOCUMENT_CATEGORIES as readonly string[]).includes(input.category)) {
      throw new HrManagementError('INVALID_DOCUMENT_CATEGORY', 'Unsupported HR document category.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const staffRes = await client.query<{ id: string }>(
        `SELECT id FROM production.staff
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3 LIMIT 1`,
        [principal.tenantId, schoolId, safeStaffId]
      );
      if (!staffRes.rows[0]) {
        throw new HrManagementError('EMPLOYEE_NOT_FOUND', 'Employee not found in this school instance.', 404);
      }

      const cfgRes = await client.query<{ max_document_size_mb: number; separated_employee_retention_days: number }>(
        `SELECT max_document_size_mb, separated_employee_retention_days
         FROM production.hr_school_configurations
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 LIMIT 1`,
        [principal.tenantId, schoolId, instanceId]
      );
      const maxSizeBytes = Number(cfgRes.rows[0]?.max_document_size_mb ?? 10) * 1024 * 1024;
      const retentionDays = Number(cfgRes.rows[0]?.separated_employee_retention_days ?? 2555);

      let scan;
      try {
        scan = await validateAndScanHrDocument({
          fileName: input.fileName,
          mimeType: input.mimeType,
          contentBase64: input.contentBase64,
          maxSizeBytes,
          requireExternalScanner: input.requireExternalScanner,
          env: input.env,
          fetchImpl: input.fetchImpl
        });
      } catch (err) {
        throw new HrManagementError(
          'INVALID_DOCUMENT_UPLOAD',
          err instanceof Error ? err.message : 'Invalid file upload.',
          400
        );
      }
      if (scan.scanStatus === 'blocked') {
        throw new HrManagementError(
          'DOCUMENT_MALWARE_OR_VALIDATION_BLOCKED',
          `Document '${input.fileName}' blocked by security scanner: ${scan.findings.join(', ')}`,
          422,
          { findings: scan.findings, scanEngine: scan.scanEngine }
        );
      }

      const verRes = await client.query<{ next_ver: string }>(
        `SELECT COALESCE(MAX(version_number), 0) + 1 AS next_ver
         FROM production.hr_employee_documents
         WHERE tenant_id = $1 AND school_id = $2 AND staff_id = $3 AND category = $4`,
        [principal.tenantId, schoolId, safeStaffId, input.category]
      );
      const versionNumber = Number(verRes.rows[0]?.next_ver ?? 1);
      const storageKey = `schools/${principal.tenantId}/${instanceId}/hr/employees/${safeStaffId}/${input.category}/v${versionNumber}_${randomUUID()}_${scan.sanitizedFileName}`;
      const retentionUntil = new Date(Date.now() + retentionDays * 86400 * 1000);

      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO production.hr_employee_documents (
           tenant_id, school_id, application_instance_id, staff_id, category,
           file_name, mime_type, size_bytes, sha256_hex, version_number,
           storage_object_key, scan_status, scan_engine, scan_findings_json, scanned_at,
           expires_at, retention_until, confidential, uploaded_by
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, $10,
           $11, $12, $13, $14::jsonb, $15,
           $16, $17, $18, $19
         )
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          safeStaffId,
          input.category,
          scan.sanitizedFileName,
          scan.mimeType,
          scan.sizeBytes,
          scan.sha256Hex,
          versionNumber,
          storageKey,
          scan.scanStatus,
          scan.scanEngine,
          JSON.stringify(scan.findings),
          scan.scannedAt,
          input.expiresAt ?? null,
          retentionUntil,
          input.confidential !== false,
          actor.userId
        ]
      );

      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: scan.scanStatus === 'quarantined' ? 'hr.document.quarantined' : 'hr.document.uploaded',
        targetType: 'hr_employee_document',
        targetId: String(inserted.rows[0].id),
        details: {
          staffId: safeStaffId,
          category: input.category,
          versionNumber,
          scanStatus: scan.scanStatus,
          scanEngine: scan.scanEngine
        }
      });

      return mapDocRow(inserted.rows[0], 'employee');
    });
  }

  async listEmployeeDocuments(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    staffId?: string
  ): Promise<HrDocumentRecord[]> {
    assertAuthorized(actor, PERMISSIONS.hrDocumentsRead);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const canReadConfidential = actor.hasPermission(PERMISSIONS.hrConfidentialRead);
    const safeStaffId = staffId ? requireUuid(staffId, 'staffId') : null;

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const params: unknown[] = [principal.tenantId, schoolId, instanceId];
      let where = `WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND deleted_at IS NULL`;
      if (safeStaffId) {
        params.push(safeStaffId);
        where += ` AND staff_id = $${params.length}`;
      }
      if (!canReadConfidential) {
        where += ` AND confidential = false`;
      }
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.hr_employee_documents
         ${where}
         ORDER BY uploaded_at DESC
         LIMIT 200`,
        params
      );
      return res.rows.map(row => mapDocRow(row, 'employee'));
    });
  }

  async rescanQuarantinedDocument(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    documentId: string,
    input: {
      contentBase64: string;
      externalScannerUrl?: string;
      requireExternalScanner?: boolean;
      env?: NodeJS.ProcessEnv;
      fetchImpl?: typeof fetch;
    }
  ): Promise<HrDocumentRecord> {
    assertAuthorized(actor, PERMISSIONS.hrDocumentsManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeDocId = requireUuid(documentId, 'documentId');

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const existing = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.hr_employee_documents
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
           AND id = $4 AND deleted_at IS NULL
         LIMIT 1`,
        [principal.tenantId, schoolId, instanceId, safeDocId]
      );
      const doc = existing.rows[0];
      if (!doc) {
        throw new HrManagementError('DOCUMENT_NOT_FOUND', 'Personnel document not found in this school instance.', 404);
      }

      const scan = await validateAndScanHrDocument({
        fileName: String(doc.file_name),
        mimeType: String(doc.mime_type),
        contentBase64: input.contentBase64,
        maxSizeBytes: Math.max(Number(doc.size_bytes ?? 10 * 1024 * 1024), 10 * 1024 * 1024),
        externalScannerUrl: input.externalScannerUrl,
        requireExternalScanner: input.requireExternalScanner ?? true,
        env: input.env,
        fetchImpl: input.fetchImpl
      });

      if (scan.sha256Hex !== String(doc.sha256_hex)) {
        throw new HrManagementError(
          'DOCUMENT_CHECKSUM_MISMATCH',
          'Rescan payload SHA-256 does not match the stored personnel document digest.',
          409
        );
      }

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.hr_employee_documents
         SET scan_status = $1,
             scan_engine = $2,
             scan_findings_json = $3::jsonb,
             scanned_at = $4
         WHERE tenant_id = $5 AND school_id = $6 AND application_instance_id = $7 AND id = $8
         RETURNING *`,
        [
          scan.scanStatus,
          scan.scanEngine,
          JSON.stringify(scan.findings),
          scan.scannedAt,
          principal.tenantId,
          schoolId,
          instanceId,
          safeDocId
        ]
      );

      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.document.rescanned',
        targetType: 'hr_employee_document',
        targetId: safeDocId,
        details: { scanStatus: scan.scanStatus, scanEngine: scan.scanEngine }
      });

      return mapDocRow(updated.rows[0], 'employee');
    });
  }

  async authorizeEmployeeDocumentDownload(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    documentId: string
  ): Promise<{
    documentId: string;
    fileName: string;
    mimeType: string;
    sha256Hex: string;
    storageObjectKey: string;
    scanEngine: string;
    scannedAt: string;
  }> {
    assertAuthorized(actor, PERMISSIONS.hrDocumentsRead);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeDocId = requireUuid(documentId, 'documentId');

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.hr_employee_documents
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
           AND id = $4 AND deleted_at IS NULL
         LIMIT 1`,
        [principal.tenantId, schoolId, instanceId, safeDocId]
      );
      const doc = res.rows[0];
      if (!doc) {
        throw new HrManagementError('DOCUMENT_NOT_FOUND', 'Personnel document not found in this school instance.', 404);
      }
      if (doc.confidential && !actor.hasPermission(PERMISSIONS.hrConfidentialRead)) {
        throw new HrManagementError(
          'CONFIDENTIAL_DOCUMENT_ACCESS_DENIED',
          'Caller lacks hr.confidential.read permission for confidential personnel documents.',
          403
        );
      }
      if (doc.scan_status !== 'clean' || !doc.scan_engine) {
        throw new HrManagementError(
          'DOCUMENT_QUARANTINED_UNSCANNED',
          'Document cannot be downloaded until verified clean by malware scanner.',
          423
        );
      }

      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.document.downloaded',
        targetType: 'hr_employee_document',
        targetId: safeDocId,
        details: { staffId: doc.staff_id, category: doc.category }
      });

      return {
        documentId: String(doc.id),
        fileName: String(doc.file_name),
        mimeType: String(doc.mime_type),
        sha256Hex: String(doc.sha256_hex),
        storageObjectKey: String(doc.storage_object_key),
        scanEngine: String(doc.scan_engine),
        scannedAt: toIso(doc.scanned_at)
      };
    });
  }

  // ===========================================================================
  // 7. EMPLOYMENT LIFECYCLE (Immutable History + School-Scoped Separation)
  // ===========================================================================
  async recordEmploymentTransition(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      staffId: string;
      eventType: 'promotion' | 'department_transfer' | 'designation_change' | 'confirmation' | 'suspension' | 'reinstatement';
      effectiveDate: string;
      newDesignation?: string;
      newDepartmentId?: string | null;
      reason: string;
    }
  ): Promise<{ employee: HrEmployeeProfileRecord; historyEntry: HrEmploymentHistoryRecord }> {
    assertAuthorized(actor, PERMISSIONS.hrLifecycleManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeStaffId = requireUuid(input.staffId, 'staffId');

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const curRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.staff
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3 FOR UPDATE`,
        [principal.tenantId, schoolId, safeStaffId]
      );
      const cur = curRes.rows[0];
      if (!cur) {
        throw new HrManagementError('EMPLOYEE_NOT_FOUND', 'Employee not found in this school instance.', 404);
      }

      const nextDesignation = input.newDesignation?.trim() || String(cur.designation);
      const nextDeptId = input.newDepartmentId !== undefined ? input.newDepartmentId : cur.department_id;
      const nextStatus =
        input.eventType === 'suspension'
          ? 'suspended'
          : input.eventType === 'reinstatement'
            ? 'active'
            : String(cur.status);
      const nextProbationStatus =
        input.eventType === 'confirmation' ? 'confirmed' : String(cur.probation_status || 'none');
      const nextConfirmationDate =
        input.eventType === 'confirmation' ? input.effectiveDate : cur.confirmation_date;

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.staff
         SET designation = $4, department_id = $5, status = $6,
             probation_status = $7, confirmation_date = $8, updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          safeStaffId,
          nextDesignation,
          nextDeptId,
          nextStatus,
          nextProbationStatus,
          nextConfirmationDate
        ]
      );

      // Historical employment record is APPENDED — previous history rows are NEVER overwritten!
      const historyEntry = await this.appendEmploymentHistoryInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        staffId: safeStaffId,
        eventType: input.eventType,
        effectiveDate: input.effectiveDate,
        previousState: {
          designation: cur.designation,
          departmentId: cur.department_id,
          status: cur.status,
          probationStatus: cur.probation_status
        },
        newState: {
          designation: nextDesignation,
          departmentId: nextDeptId,
          status: nextStatus,
          probationStatus: nextProbationStatus
        },
        reason: input.reason.trim(),
        recordedBy: actor.userId
      });

      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: `hr.lifecycle.${input.eventType}`,
        targetType: 'staff',
        targetId: safeStaffId,
        details: { effectiveDate: input.effectiveDate, newDesignation: nextDesignation }
      });

      return {
        employee: mapEmployeeRow(updated.rows[0], true),
        historyEntry
      };
    });
  }

  async separateEmployee(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      staffId: string;
      separationType: HrSeparationType;
      effectiveDate: string;
      reason: string;
    }
  ): Promise<{
    separationId: string;
    employeeStatus: 'departed';
    schoolSessionsRevoked: number;
    schoolMembershipRevoked: boolean;
    historyEntry: HrEmploymentHistoryRecord;
  }> {
    assertAuthorized(actor, PERMISSIONS.hrLifecycleManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeStaffId = requireUuid(input.staffId, 'staffId');
    if (!(HR_SEPARATION_TYPES as readonly string[]).includes(input.separationType)) {
      throw new HrManagementError('INVALID_SEPARATION_TYPE', 'Unsupported separation type.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const staffRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.staff
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3 FOR UPDATE`,
        [principal.tenantId, schoolId, safeStaffId]
      );
      const staff = staffRes.rows[0];
      if (!staff) {
        throw new HrManagementError('EMPLOYEE_NOT_FOUND', 'Employee not found in this school instance.', 404);
      }

      const cfgRes = await client.query<{ separated_employee_retention_days: number }>(
        `SELECT separated_employee_retention_days FROM production.hr_school_configurations
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 LIMIT 1`,
        [principal.tenantId, schoolId, instanceId]
      );
      const retentionDays = Number(cfgRes.rows[0]?.separated_employee_retention_days ?? 2555);
      const retentionUntil = new Date(Date.now() + retentionDays * 86400 * 1000);

      // Retain School A's original employee record & documents; update status to departed
      await client.query(
        `UPDATE production.staff
         SET status = 'departed', separation_date = $4, separation_reason = $5, updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3`,
        [principal.tenantId, schoolId, safeStaffId, input.effectiveDate, input.reason.trim()]
      );

      // Revoke ONLY this school's sessions and membership — NEVER affects any other school!
      let schoolSessionsRevoked = 0;
      let schoolMembershipRevoked = false;
      if (staff.user_id) {
        const revSess = await client.query(
          `UPDATE production.user_sessions
           SET revoked_at = COALESCE(revoked_at, now())
           WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
          [principal.tenantId, staff.user_id]
        );
        schoolSessionsRevoked = revSess.rowCount ?? 0;

        const revMem = await client.query(
          `UPDATE production.memberships
           SET status = 'revoked', revoked_at = COALESCE(revoked_at, now())
           WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
          [principal.tenantId, staff.user_id]
        );
        schoolMembershipRevoked = (revMem.rowCount ?? 0) > 0;
      }

      const sepRes = await client.query<{ id: string }>(
        `INSERT INTO production.hr_separation_records (
           tenant_id, school_id, application_instance_id, staff_id,
           separation_type, effective_date, reason, access_revoked,
           retention_until, approved_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9)
         RETURNING id`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          safeStaffId,
          input.separationType,
          input.effectiveDate,
          input.reason.trim(),
          retentionUntil,
          actor.userId
        ]
      );

      const historyEvent: HrEmploymentHistoryEventType =
        input.separationType === 'resignation'
          ? 'resignation'
          : input.separationType === 'retirement'
            ? 'retirement'
            : input.separationType === 'termination'
              ? 'termination'
              : 'separation_completed';

      const historyEntry = await this.appendEmploymentHistoryInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        staffId: safeStaffId,
        eventType: historyEvent,
        effectiveDate: input.effectiveDate,
        previousState: { status: staff.status, designation: staff.designation },
        newState: { status: 'departed', separationType: input.separationType, accessRevoked: true },
        reason: input.reason.trim(),
        recordedBy: actor.userId
      });

      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.employee.separated',
        targetType: 'hr_separation_record',
        targetId: String(sepRes.rows[0].id),
        details: {
          staffId: safeStaffId,
          separationType: input.separationType,
          schoolSessionsRevoked,
          schoolMembershipRevoked
        }
      });

      return {
        separationId: String(sepRes.rows[0].id),
        employeeStatus: 'departed',
        schoolSessionsRevoked,
        schoolMembershipRevoked,
        historyEntry
      };
    });
  }

  async createEmploymentContract(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      staffId: string;
      contractNumber: string;
      contractType: 'permanent' | 'fixed_term' | 'part_time' | 'visiting' | 'renewal';
      designation: string;
      startDate: string;
      endDate?: string | null;
      compensationSummary?: string;
    }
  ): Promise<{ id: string; contractNumber: string; status: string }> {
    assertAuthorized(actor, PERMISSIONS.hrLifecycleManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeStaffId = requireUuid(input.staffId, 'staffId');
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO production.hr_employment_contracts (
           tenant_id, school_id, application_instance_id, staff_id,
           contract_number, contract_type, designation, start_date, end_date,
           compensation_summary, status, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11)
         RETURNING id, contract_number, status`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          safeStaffId,
          input.contractNumber.trim(),
          input.contractType,
          input.designation.trim(),
          input.startDate,
          input.endDate ?? null,
          input.compensationSummary?.trim() || null,
          actor.userId
        ]
      );
      await this.appendEmploymentHistoryInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        staffId: safeStaffId,
        eventType: input.contractType === 'renewal' ? 'contract_renewed' : 'contract_issued',
        effectiveDate: input.startDate,
        previousState: {},
        newState: { contractNumber: input.contractNumber, contractType: input.contractType, endDate: input.endDate ?? null },
        reason: 'Employment contract recorded',
        recordedBy: actor.userId
      });
      return {
        id: String(res.rows[0].id),
        contractNumber: String(res.rows[0].contract_number),
        status: String(res.rows[0].status)
      };
    });
  }

  async recordLeaveRequest(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      staffId: string;
      leaveType: HrLeaveType;
      startDate: string;
      endDate: string;
      daysCount: number;
      reason?: string;
      status?: 'pending' | 'approved' | 'rejected';
    }
  ): Promise<{ id: string; status: string }> {
    assertAuthorized(actor, PERMISSIONS.hrLifecycleManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeStaffId = requireUuid(input.staffId, 'staffId');
    if (!(HR_LEAVE_TYPES as readonly string[]).includes(input.leaveType)) {
      throw new HrManagementError('INVALID_LEAVE_TYPE', 'Unsupported leave type.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<{ id: string; status: string }>(
        `INSERT INTO production.hr_leave_records (
           tenant_id, school_id, application_instance_id, staff_id,
           leave_type, start_date, end_date, days_count, reason, status, approved_by, decided_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN $10 IN ('approved','rejected') THEN now() ELSE NULL END)
         RETURNING id, status`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          safeStaffId,
          input.leaveType,
          input.startDate,
          input.endDate,
          Math.max(1, Number(input.daysCount)),
          input.reason?.trim() || null,
          input.status ?? 'pending',
          input.status === 'approved' || input.status === 'rejected' ? actor.userId : null
        ]
      );
      return { id: String(res.rows[0].id), status: String(res.rows[0].status) };
    });
  }

  async recordTrainingRecord(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      staffId: string;
      programTitle: string;
      providerName: string;
      completedDate: string;
      cpdHours?: number;
      certificateDocumentId?: string | null;
    }
  ): Promise<{ id: string; programTitle: string; cpdHours: number }> {
    assertAuthorized(actor, PERMISSIONS.hrLifecycleManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeStaffId = requireUuid(input.staffId, 'staffId');
    const programTitle = String(input.programTitle || '').trim();
    const providerName = String(input.providerName || '').trim();
    if (programTitle.length < 2 || providerName.length < 2) {
      throw new HrManagementError('INVALID_TRAINING_INPUT', 'Program title and provider name are required.', 400);
    }
    const safeCertId = input.certificateDocumentId
      ? requireUuid(input.certificateDocumentId, 'certificateDocumentId')
      : null;

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<{ id: string; program_title: string; cpd_hours: number }>(
        `INSERT INTO production.hr_training_records (
           tenant_id, school_id, application_instance_id, staff_id,
           program_title, provider_name, completed_date, cpd_hours,
           certificate_document_id, recorded_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id, program_title, cpd_hours`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          safeStaffId,
          programTitle,
          providerName,
          input.completedDate,
          Math.max(0, Number(input.cpdHours ?? 0)),
          safeCertId,
          actor.userId
        ]
      );
      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.training.recorded',
        targetType: 'hr_training_record',
        targetId: String(res.rows[0].id),
        details: { staffId: safeStaffId, programTitle, cpdHours: Number(res.rows[0].cpd_hours ?? 0) }
      });
      return {
        id: String(res.rows[0].id),
        programTitle: String(res.rows[0].program_title),
        cpdHours: Number(res.rows[0].cpd_hours ?? 0)
      };
    });
  }

  async recordPerformanceAppraisal(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      staffId: string;
      reviewPeriod: string;
      ratingScore: number;
      summary: string;
      developmentPlan?: string;
      status?: 'draft' | 'submitted' | 'completed';
    }
  ): Promise<{ id: string; status: string }> {
    assertAuthorized(actor, PERMISSIONS.hrConfidentialManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeStaffId = requireUuid(input.staffId, 'staffId');
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<{ id: string; status: string }>(
        `INSERT INTO production.hr_performance_appraisals (
           tenant_id, school_id, application_instance_id, staff_id,
           review_period, appraiser_user_id, rating_score, summary, development_plan,
           status, completed_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $10 = 'completed' THEN now() ELSE NULL END)
         RETURNING id, status`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          safeStaffId,
          input.reviewPeriod.trim(),
          actor.userId,
          Number(input.ratingScore),
          input.summary.trim(),
          input.developmentPlan?.trim() || null,
          input.status ?? 'completed'
        ]
      );
      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.appraisal.recorded',
        targetType: 'hr_performance_appraisal',
        targetId: String(res.rows[0].id),
        details: { staffId: safeStaffId, reviewPeriod: input.reviewPeriod }
      });
      return { id: String(res.rows[0].id), status: String(res.rows[0].status) };
    });
  }

  async recordDisciplinaryAction(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      staffId: string;
      incidentDate: string;
      category: string;
      severity: 'minor' | 'moderate' | 'major' | 'gross_misconduct';
      summary: string;
      actionTaken: string;
    }
  ): Promise<{ id: string; severity: string }> {
    assertAuthorized(actor, PERMISSIONS.hrConfidentialManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeStaffId = requireUuid(input.staffId, 'staffId');
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<{ id: string; severity: string }>(
        `INSERT INTO production.hr_disciplinary_records (
           tenant_id, school_id, application_instance_id, staff_id,
           incident_date, category, severity, summary, action_taken, status, recorded_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'open', $10)
         RETURNING id, severity`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          safeStaffId,
          input.incidentDate,
          input.category.trim(),
          input.severity,
          input.summary.trim(),
          input.actionTaken.trim(),
          actor.userId
        ]
      );
      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.disciplinary.recorded',
        targetType: 'hr_disciplinary_record',
        targetId: String(res.rows[0].id),
        details: { staffId: safeStaffId, severity: input.severity }
      });
      return { id: String(res.rows[0].id), severity: String(res.rows[0].severity) };
    });
  }

  // ===========================================================================
  // 8. STAFF ASSIGNMENTS & PRINCIPAL DELEGATED AUTHORITY (Anti-Escalation)
  // ===========================================================================
  async assignStaffResponsibility(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      staffId: string;
      assignmentType: HrStaffAssignmentRecord['assignmentType'];
      departmentId?: string | null;
      subjectCode?: string | null;
      classId?: string | null;
      responsibilityTitle: string;
      reportingToStaffId?: string | null;
      delegatedScope?: Record<string, unknown>;
      requestedSystemPermissions?: string[];
    }
  ): Promise<HrStaffAssignmentRecord> {
    assertAuthorized(actor, PERMISSIONS.hrAssignmentsApprove);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeStaffId = requireUuid(input.staffId, 'staffId');

    // Anti-escalation invariant: Principal / approver can NEVER grant permissions beyond their own authority!
    if (input.requestedSystemPermissions && input.requestedSystemPermissions.length > 0) {
      for (const perm of input.requestedSystemPermissions) {
        if (perm === 'super_admin' || !actor.hasPermission(perm)) {
          throw new HrManagementError(
            'DELEGATED_AUTHORITY_ESCALATION_DENIED',
            `Approver cannot delegate system permission '${perm}' beyond their own school-local authority.`,
            403
          );
        }
      }
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO production.hr_staff_assignments (
           tenant_id, school_id, application_instance_id, staff_id,
           assignment_type, department_id, subject_code, class_id,
           responsibility_title, reporting_to_staff_id, delegated_scope_json,
           approved_by, approved_role, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, 'active')
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          safeStaffId,
          input.assignmentType,
          input.departmentId ?? null,
          input.subjectCode?.trim() || null,
          input.classId ?? null,
          input.responsibilityTitle.trim(),
          input.reportingToStaffId ?? null,
          JSON.stringify(input.delegatedScope ?? {}),
          actor.userId,
          actor.roles[0] ?? 'principal'
        ]
      );
      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.assignment.approved',
        targetType: 'hr_staff_assignment',
        targetId: String(res.rows[0].id),
        details: {
          staffId: safeStaffId,
          assignmentType: input.assignmentType,
          responsibilityTitle: input.responsibilityTitle
        }
      });
      const row = res.rows[0];
      return {
        id: String(row.id),
        staffId: String(row.staff_id),
        assignmentType: row.assignment_type as HrStaffAssignmentRecord['assignmentType'],
        departmentId: row.department_id ? String(row.department_id) : null,
        subjectCode: row.subject_code ? String(row.subject_code) : null,
        classId: row.class_id ? String(row.class_id) : null,
        responsibilityTitle: String(row.responsibility_title),
        reportingToStaffId: row.reporting_to_staff_id ? String(row.reporting_to_staff_id) : null,
        delegatedScope: (row.delegated_scope_json || {}) as Record<string, unknown>,
        approvedBy: String(row.approved_by),
        approvedRole: String(row.approved_role),
        effectiveFrom: toIso(row.effective_from || Date.now()).slice(0, 10),
        effectiveTo: row.effective_to ? toIso(row.effective_to).slice(0, 10) : null,
        status: row.status as HrStaffAssignmentRecord['status'],
        createdAt: toIso(row.created_at || Date.now())
      };
    });
  }

  // ===========================================================================
  // 9. SCHOOL-OWNED HR COMMUNICATIONS (ZERO CMAG)
  // ===========================================================================
  async configureCommunicationChannel(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      channel: HrCommunicationChannel;
      providerType: HrChannelProviderType;
      senderName: string;
      senderAddress: string;
      providerEndpoint?: string;
      providerApiKey?: string;
      enabled: boolean;
    }
  ) {
    assertAuthorized(actor, PERMISSIONS.hrCommunicationsManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const configured = await this.commService.configureChannelInTransaction(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        channel: input.channel,
        providerType: input.providerType,
        senderName: input.senderName,
        senderAddress: input.senderAddress,
        providerEndpoint: input.providerEndpoint,
        providerApiKey: input.providerApiKey,
        enabled: input.enabled,
        actorUserId: actor.userId
      });
      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.communication.channel_configured',
        targetType: 'hr_communication_channel',
        targetId: configured.id,
        details: { channel: configured.channel, providerType: configured.providerType, enabled: configured.enabled }
      });
      return configured;
    });
  }

  async sendSchoolHrCommunication(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      channel: HrCommunicationChannel;
      eventType: HrCommunicationEventType;
      recipientType: 'applicant' | 'employee';
      recipientId: string;
      recipientAddress: string;
      hasConsent?: boolean;
      variables?: Record<string, string>;
      subjectOverride?: string;
      bodyOverride?: string;
    }
  ): Promise<HrCommunicationLogRecord> {
    assertAuthorized(actor, PERMISSIONS.hrCommunicationsManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId, schoolName } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      return this.commService.dispatchSchoolHrMessageInTransaction(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        channel: input.channel,
        eventType: input.eventType,
        recipientType: input.recipientType,
        recipientId: requireUuid(input.recipientId, 'recipientId'),
        recipientAddress: input.recipientAddress.trim(),
        hasConsent: input.hasConsent !== false,
        variables: { schoolName, ...(input.variables || {}) },
        subjectOverride: input.subjectOverride,
        bodyOverride: input.bodyOverride,
        actorUserId: actor.userId
      });
    });
  }

  async listCommunicationLogs(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string
  ): Promise<HrCommunicationLogRecord[]> {
    assertAuthorized(actor, PERMISSIONS.hrCommunicationsManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.hr_communication_logs
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
         ORDER BY created_at DESC LIMIT 100`,
        [principal.tenantId, schoolId, instanceId]
      );
      return res.rows.map(mapCommLog);
    });
  }

  async retryScheduledHrCommunications(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input?: { maxBatch?: number; maxAttempts?: number }
  ): Promise<{
    processed: number;
    delivered: number;
    rescheduled: number;
    permanentlyFailed: number;
    logs: HrCommunicationLogRecord[];
  }> {
    assertAuthorized(actor, PERMISSIONS.hrCommunicationsManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const summary = await this.commService.retryScheduledMessagesInTransaction(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        maxBatch: input?.maxBatch,
        maxAttempts: input?.maxAttempts
      });
      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.communication.retries_processed',
        targetType: 'hr_communication_logs',
        targetId: null,
        details: {
          processed: summary.processed,
          delivered: summary.delivered,
          rescheduled: summary.rescheduled,
          permanentlyFailed: summary.permanentlyFailed
        }
      });
      return summary;
    });
  }

  // ===========================================================================
  // 10. SCHOOL-LOCAL HR REPORTS (15 Report Dimensions) & IMMUTABLE AUDIT LOG
  // ===========================================================================
  async generateHrReports(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string
  ): Promise<HrReportsBundle> {
    assertAuthorized(actor, PERMISSIONS.hrReportsRead);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);

      const staffRes = await client.query<Record<string, unknown>>(
        `SELECT s.status, s.employment_category, s.employment_type, s.probation_status,
                s.qualifications_json, s.professional_certifications_json, d.name AS department_name
         FROM production.staff s
         LEFT JOIN production.school_departments d
           ON d.tenant_id = s.tenant_id AND d.school_id = s.school_id AND d.id = s.department_id
         WHERE s.tenant_id = $1 AND s.school_id = $2
           AND (s.application_instance_id = $3 OR s.application_instance_id IS NULL)`,
        [principal.tenantId, schoolId, instanceId]
      );
      const staffRows = staffRes.rows;

      const deptCounts = new Map<string, number>();
      const catCounts = new Map<string, number>();
      let active = 0, suspended = 0, departed = 0, academic = 0, nonAcademic = 0;
      let inProbation = 0, confirmed = 0, extended = 0;
      let employeesWithQualifications = 0, totalVerifiedCertifications = 0;

      for (const s of staffRows) {
        if (s.status === 'active') active++;
        else if (s.status === 'suspended') suspended++;
        else if (s.status === 'departed') departed++;

        if (s.employment_category === 'non_academic') nonAcademic++;
        else academic++;

        const dName = String(s.department_name || 'Unassigned');
        deptCounts.set(dName, (deptCounts.get(dName) ?? 0) + 1);

        const cKey = `${s.employment_category || 'academic'}::${s.employment_type || 'full_time'}`;
        catCounts.set(cKey, (catCounts.get(cKey) ?? 0) + 1);

        if (s.probation_status === 'in_probation') inProbation++;
        else if (s.probation_status === 'confirmed') confirmed++;
        else if (s.probation_status === 'extended') extended++;

        if (Array.isArray(s.qualifications_json) && s.qualifications_json.length > 0) {
          employeesWithQualifications++;
        }
        if (Array.isArray(s.professional_certifications_json)) {
          totalVerifiedCertifications += s.professional_certifications_json.filter(
            (c: unknown) => typeof c === 'object' && c !== null && (c as Record<string, unknown>).verified === true
          ).length;
        }
      }

      const campRes = await client.query<{ status: string }>(
        `SELECT status FROM production.hr_recruitment_campaigns
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3`,
        [principal.tenantId, schoolId, instanceId]
      );
      const vacRes = await client.query<{ status: string }>(
        `SELECT status FROM production.hr_vacancies
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3`,
        [principal.tenantId, schoolId, instanceId]
      );
      const appRes = await client.query<{ stage: HrRecruitmentStage }>(
        `SELECT stage FROM production.hr_applications
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3`,
        [principal.tenantId, schoolId, instanceId]
      );
      const contractRes = await client.query<{ end_date: string | null; status: string }>(
        `SELECT end_date, status FROM production.hr_employment_contracts
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3`,
        [principal.tenantId, schoolId, instanceId]
      );
      const leaveRes = await client.query<{ status: string }>(
        `SELECT status FROM production.hr_leave_records
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3`,
        [principal.tenantId, schoolId, instanceId]
      );
      const appraisalRes = await client.query<{ status: string }>(
        `SELECT status FROM production.hr_performance_appraisals
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3`,
        [principal.tenantId, schoolId, instanceId]
      );
      const sepRes = await client.query<{ separation_type: string }>(
        `SELECT separation_type FROM production.hr_separation_records
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3`,
        [principal.tenantId, schoolId, instanceId]
      );

      const pipelineMap = new Map<HrRecruitmentStage, number>();
      for (const a of appRes.rows) {
        pipelineMap.set(a.stage, (pipelineMap.get(a.stage) ?? 0) + 1);
      }

      const nowMs = Date.now();
      const sixtyDaysMs = 60 * 86400 * 1000;
      let expiringWithin60Days = 0;
      let expiredCount = 0;
      for (const c of contractRes.rows) {
        if (!c.end_date) continue;
        const endMs = new Date(c.end_date).getTime();
        if (endMs < nowMs || c.status === 'expired') expiredCount++;
        else if (endMs - nowMs <= sixtyDaysMs) expiringWithin60Days++;
      }

      const sepMap = new Map<string, number>();
      for (const s of sepRes.rows) {
        sepMap.set(s.separation_type, (sepMap.get(s.separation_type) ?? 0) + 1);
      }

      const totalAppraisals = appraisalRes.rows.length;
      const completedAppraisals = appraisalRes.rows.filter(
        a => a.status === 'completed' || a.status === 'acknowledged'
      ).length;

      const totalStaff = staffRows.length;
      const turnoverRatePercent =
        totalStaff > 0 ? Math.round((departed / totalStaff) * 10000) / 100 : 0;

      return {
        generatedAt: new Date().toISOString(),
        schoolId,
        applicationInstanceId: instanceId,
        headcount: { total: totalStaff, active, suspended, departed, academic, nonAcademic },
        departmentDistribution: [...deptCounts.entries()].map(([departmentName, count]) => ({
          departmentName,
          count
        })),
        employmentCategories: [...catCounts.entries()].map(([key, count]) => {
          const [category, employmentType] = key.split('::');
          return { category, employmentType, count };
        }),
        recruitmentCampaigns: {
          total: campRes.rows.length,
          active: campRes.rows.filter(c => c.status === 'active').length,
          closed: campRes.rows.filter(c => c.status === 'closed').length
        },
        vacancies: {
          total: vacRes.rows.length,
          published: vacRes.rows.filter(v => v.status === 'published').length,
          suspended: vacRes.rows.filter(v => v.status === 'suspended').length,
          closed: vacRes.rows.filter(v => v.status === 'closed').length
        },
        applicantPipeline: [...pipelineMap.entries()].map(([stage, count]) => ({ stage, count })),
        turnover: { separatedCount: departed, turnoverRatePercent },
        contractExpiry: { expiringWithin60Days, expiredCount },
        probation: { inProbation, confirmed, extended },
        leave: {
          pending: leaveRes.rows.filter(l => l.status === 'pending').length,
          approved: leaveRes.rows.filter(l => l.status === 'approved').length,
          rejected: leaveRes.rows.filter(l => l.status === 'rejected').length
        },
        qualifications: { employeesWithQualifications, totalVerifiedCertifications },
        performanceAppraisals: {
          total: totalAppraisals,
          completed: completedAppraisals,
          completionRatePercent:
            totalAppraisals > 0 ? Math.round((completedAppraisals / totalAppraisals) * 10000) / 100 : 0
        },
        separations: [...sepMap.entries()].map(([separationType, count]) => ({ separationType, count }))
      };
    });
  }

  async listAuditLogs(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string
  ): Promise<HrAuditLogRecord[]> {
    assertAuthorized(actor, PERMISSIONS.hrAuditRead);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.hr_audit_logs
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
         ORDER BY created_at DESC LIMIT 200`,
        [principal.tenantId, schoolId, instanceId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        applicationInstanceId: String(r.application_instance_id),
        actorUserId: r.actor_user_id ? String(r.actor_user_id) : null,
        actorRole: r.actor_role ? String(r.actor_role) : null,
        action: String(r.action),
        targetType: String(r.target_type),
        targetId: r.target_id ? String(r.target_id) : null,
        details: (r.details_json || {}) as Record<string, unknown>,
        createdAt: toIso(r.created_at || Date.now())
      }));
    });
  }

  /**
   * Teacher & Staff Lifecycle — Route A (Resignation) & Route B (Retirement) Application (Unit 4.3).
   * Initiates a durable separation application requiring due clearance processing and
   * mandatory Principal final approval before employment status or access is finalized.
   */
  async submitSeparationApplication(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      staffId: string;
      separationRoute: 'resignation' | 'retirement';
      proposedEffectiveDate: string;
      reason: string;
      noticePeriodDays?: number;
      handoverSummary?: string | null;
    }
  ): Promise<Record<string, unknown>> {
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeStaffId = requireUuid(input.staffId, 'staffId');
    if (input.separationRoute !== 'resignation' && input.separationRoute !== 'retirement') {
      throw new HrManagementError(
        'INVALID_SEPARATION_ROUTE',
        'Teacher lifecycle separation route must be either resignation or retirement.',
        400
      );
    }
    if (!input.proposedEffectiveDate?.trim() || !input.reason?.trim() || input.reason.trim().length < 5) {
      throw new HrManagementError(
        'VALIDATION_FAILED',
        'proposedEffectiveDate and a clear separation reason are required.',
        400
      );
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const staffRes = await client.query<Record<string, unknown>>(
        `SELECT id, user_id, status, designation FROM production.staff
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3`,
        [principal.tenantId, schoolId, safeStaffId]
      );
      const staff = staffRes.rows[0];
      if (!staff) {
        throw new HrManagementError('EMPLOYEE_NOT_FOUND', 'Teacher or staff record not found in this school.', 404);
      }

      const isSelf = Boolean(staff.user_id && String(staff.user_id) === actor.userId);
      const canSubmitForStaff = isSelf || actor.hasPermission(PERMISSIONS.hrLifecycleManage);
      if (!canSubmitForStaff) {
        throw new HrManagementError(
          'FORBIDDEN',
          'Only the teacher/staff member or authorized school HR may initiate this separation application.',
          403
        );
      }

      const appId = randomUUID();
      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO production.hr_separation_applications (
           id, tenant_id, school_id, application_instance_id, staff_id,
           submitted_by_user_id, separation_route, proposed_effective_date,
           reason, notice_period_days, handover_summary, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'submitted')
         RETURNING *`,
        [
          appId,
          principal.tenantId,
          schoolId,
          instanceId,
          safeStaffId,
          actor.userId,
          input.separationRoute,
          input.proposedEffectiveDate.trim(),
          input.reason.trim(),
          Math.max(0, Number(input.noticePeriodDays ?? 30)),
          input.handoverSummary?.trim() || null
        ]
      );

      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: `hr.${input.separationRoute}.application_submitted`,
        targetType: 'hr_separation_application',
        targetId: appId,
        details: {
          staffId: safeStaffId,
          separationRoute: input.separationRoute,
          proposedEffectiveDate: input.proposedEffectiveDate.trim()
        }
      });

      return this.mapSeparationApplicationRow(inserted.rows[0]);
    });
  }

  /**
   * Due processing step (notice period, handover, asset clearance, academic records handover,
   * benefits/final pay review) executed by school HR prior to Principal final approval.
   */
  async processSeparationClearance(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    applicationId: string,
    input: {
      clearanceChecklist: {
        noticeVerified: boolean;
        handoverCompleted: boolean;
        assetClearanceCompleted: boolean;
        benefitsOrFinalPayReviewed: boolean;
        academicRecordsHandedOver: boolean;
      };
      handoverSummary?: string;
      benefitsSettlementNotes?: string;
      processingNotes?: string;
    }
  ): Promise<Record<string, unknown>> {
    assertAuthorized(actor, PERMISSIONS.hrLifecycleManage);
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeAppId = requireUuid(applicationId, 'applicationId');

    const checklist = input.clearanceChecklist;
    const allComplete = Boolean(
      checklist?.noticeVerified &&
      checklist?.handoverCompleted &&
      checklist?.assetClearanceCompleted &&
      checklist?.benefitsOrFinalPayReviewed &&
      checklist?.academicRecordsHandedOver
    );

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.hr_separation_applications
         SET clearance_checklist_json = $4::jsonb,
             handover_summary = COALESCE($5, handover_summary),
             benefits_settlement_notes = COALESCE($6, benefits_settlement_notes),
             hr_processed_by_user_id = $7,
             hr_processed_at = now(),
             hr_processing_notes = $8,
             status = $9,
             updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND id = $10
           AND status IN ('submitted', 'in_clearance')
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          JSON.stringify(checklist),
          input.handoverSummary?.trim() || null,
          input.benefitsSettlementNotes?.trim() || null,
          actor.userId,
          (input.processingNotes || '').trim(),
          allComplete ? 'clearance_completed' : 'in_clearance',
          safeAppId
        ]
      );
      if (!updated.rows[0]) {
        throw new HrManagementError(
          'SEPARATION_APPLICATION_NOT_FOUND',
          'Separation application not found or already finalized.',
          404
        );
      }

      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] ?? null,
        action: 'hr.separation.clearance_processed',
        targetType: 'hr_separation_application',
        targetId: safeAppId,
        details: { allComplete, status: updated.rows[0].status }
      });

      return this.mapSeparationApplicationRow(updated.rows[0]);
    });
  }

  /**
   * Mandatory Principal final decision for both Resignation (Route A) and Retirement (Route B).
   * Rejects non-principal actors (including HR officers and self-approval) with 403,
   * and requires completed due clearance processing before approval.
   */
  async decideSeparationApplicationByPrincipal(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    applicationId: string,
    input: { decision: 'approved' | 'rejected'; decisionNotes?: string }
  ): Promise<{
    application: Record<string, unknown>;
    separationId: string | null;
    employeeStatus: string;
    schoolSessionsRevoked: number;
    schoolMembershipRevoked: boolean;
  }> {
    if (!actor.roles.includes('principal')) {
      throw new HrManagementError(
        'PRINCIPAL_APPROVAL_REQUIRED',
        'The school Principal is the required final approval authority for teacher resignation and retirement.',
        403
      );
    }
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const safeAppId = requireUuid(applicationId, 'applicationId');

    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.hr_separation_applications
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND id = $4
         FOR UPDATE`,
        [principal.tenantId, schoolId, instanceId, safeAppId]
      );
      const app = appRes.rows[0];
      if (!app) {
        throw new HrManagementError('SEPARATION_APPLICATION_NOT_FOUND', 'Separation application not found.', 404);
      }
      if (['principal_approved', 'principal_rejected', 'withdrawn'].includes(String(app.status))) {
        throw new HrManagementError(
          'SEPARATION_ALREADY_FINALIZED',
          `Separation application is already finalized in state '${app.status}'.`,
          409
        );
      }

      const staffRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.staff
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3 FOR UPDATE`,
        [principal.tenantId, schoolId, app.staff_id]
      );
      const staff = staffRes.rows[0];
      if (!staff) {
        throw new HrManagementError('EMPLOYEE_NOT_FOUND', 'Employee not found.', 404);
      }
      if (staff.user_id && String(staff.user_id) === actor.userId) {
        throw new HrManagementError('SELF_APPROVAL_FORBIDDEN', 'A Principal cannot self-approve their own separation application.', 403);
      }

      if (input.decision === 'rejected') {
        const rejected = await client.query<Record<string, unknown>>(
          `UPDATE production.hr_separation_applications
           SET status = 'principal_rejected',
               principal_decided_by_user_id = $4,
               principal_decided_at = now(),
               principal_decision_notes = $5,
               updated_at = now()
           WHERE tenant_id = $1 AND school_id = $2 AND id = $3
           RETURNING *`,
          [principal.tenantId, schoolId, safeAppId, actor.userId, (input.decisionNotes || '').trim()]
        );
        await this.writeAuditInTx(client, {
          tenantId: principal.tenantId,
          schoolId,
          applicationInstanceId: instanceId,
          actorUserId: actor.userId,
          actorRole: 'principal',
          action: `hr.${app.separation_route}.principal_rejected`,
          targetType: 'hr_separation_application',
          targetId: safeAppId,
          details: { staffId: app.staff_id }
        });
        return {
          application: this.mapSeparationApplicationRow(rejected.rows[0]),
          separationId: null,
          employeeStatus: String(staff.status || 'active'),
          schoolSessionsRevoked: 0,
          schoolMembershipRevoked: false
        };
      }

      if (String(app.status) !== 'clearance_completed') {
        throw new HrManagementError(
          'CLEARANCE_PROCESSING_REQUIRED',
          'Due clearance, notice, handover, and administrative processing must be completed before Principal approval.',
          409
        );
      }

      const separationRoute = String(app.separation_route) as 'resignation' | 'retirement';
      const targetStaffStatus = separationRoute === 'retirement' ? 'retired' : 'departed';
      const effectiveDateStr = toIso(app.proposed_effective_date).slice(0, 10);
      const todayStr = new Date().toISOString().slice(0, 10);
      const revokeImmediately = effectiveDateStr <= todayStr;

      await client.query(
        `UPDATE production.staff
         SET status = $4, separation_date = $5, separation_reason = $6, updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3`,
        [principal.tenantId, schoolId, app.staff_id, targetStaffStatus, effectiveDateStr, String(app.reason)]
      );

      let schoolSessionsRevoked = 0;
      let schoolMembershipRevoked = false;
      if (revokeImmediately && staff.user_id) {
        const revSess = await client.query(
          `UPDATE production.user_sessions
           SET revoked_at = COALESCE(revoked_at, now())
           WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
          [principal.tenantId, staff.user_id]
        );
        schoolSessionsRevoked = revSess.rowCount ?? 0;

        await client.query(
          `UPDATE production.session_refresh_tokens
           SET revoked_at = COALESCE(revoked_at, now())
           WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
          [principal.tenantId, staff.user_id]
        );

        const revMem = await client.query(
          `UPDATE production.memberships
           SET status = 'revoked', revoked_at = COALESCE(revoked_at, now())
           WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
          [principal.tenantId, staff.user_id]
        );
        schoolMembershipRevoked = (revMem.rowCount ?? 0) > 0;
      }

      const retentionUntil = new Date(Date.now() + 2555 * 86400 * 1000);
      const sepRes = await client.query<{ id: string }>(
        `INSERT INTO production.hr_separation_records (
           tenant_id, school_id, application_instance_id, staff_id,
           separation_type, effective_date, reason, access_revoked,
           retention_until, approved_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id`,
        [
          principal.tenantId,
          schoolId,
          instanceId,
          app.staff_id,
          separationRoute,
          effectiveDateStr,
          String(app.reason),
          revokeImmediately,
          retentionUntil,
          actor.userId
        ]
      );
      const separationId = String(sepRes.rows[0].id);

      await this.appendEmploymentHistoryInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        staffId: String(app.staff_id),
        eventType: separationRoute,
        effectiveDate: effectiveDateStr,
        previousState: { status: staff.status, designation: staff.designation },
        newState: {
          status: targetStaffStatus,
          separationType: separationRoute,
          principalApprovedBy: actor.userId,
          accessRevokedImmediately: revokeImmediately
        },
        reason: String(app.reason),
        recordedBy: actor.userId
      });

      const approvedApp = await client.query<Record<string, unknown>>(
        `UPDATE production.hr_separation_applications
         SET status = 'principal_approved',
             principal_decided_by_user_id = $4,
             principal_decided_at = now(),
             principal_decision_notes = $5,
             separation_record_id = $6,
             access_revocation_scheduled_for = $7,
             access_revoked_at = CASE WHEN $8 THEN now() ELSE NULL END,
             updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          safeAppId,
          actor.userId,
          (input.decisionNotes || 'Approved by Principal').trim(),
          separationId,
          effectiveDateStr,
          revokeImmediately
        ]
      );

      await this.writeAuditInTx(client, {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId: instanceId,
        actorUserId: actor.userId,
        actorRole: 'principal',
        action: `hr.${separationRoute}.principal_approved`,
        targetType: 'hr_separation_application',
        targetId: safeAppId,
        details: {
          staffId: app.staff_id,
          separationId,
          employeeStatus: targetStaffStatus,
          effectiveDate: effectiveDateStr,
          revokeImmediately,
          schoolSessionsRevoked,
          schoolMembershipRevoked
        }
      });

      return {
        application: this.mapSeparationApplicationRow(approvedApp.rows[0]),
        separationId,
        employeeStatus: targetStaffStatus,
        schoolSessionsRevoked,
        schoolMembershipRevoked
      };
    });
  }

  async listSeparationApplications(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string
  ): Promise<Record<string, unknown>[]> {
    const instanceId = assertSchoolBoundPrincipal(principal, applicationInstanceId);
    const isLeadershipOrHr =
      actor.roles.includes('principal') ||
      actor.hasPermission(PERMISSIONS.hrLifecycleManage);
    return withTenantTransaction(this.pool, principal, async client => {
      const { schoolId } = await this.resolveSchoolIdInTx(client, principal.tenantId, instanceId);
      const res = isLeadershipOrHr
        ? await client.query<Record<string, unknown>>(
            `SELECT * FROM production.hr_separation_applications
             WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
             ORDER BY created_at DESC LIMIT 100`,
            [principal.tenantId, schoolId, instanceId]
          )
        : await client.query<Record<string, unknown>>(
            `SELECT * FROM production.hr_separation_applications
             WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
               AND submitted_by_user_id = $4
             ORDER BY created_at DESC LIMIT 100`,
            [principal.tenantId, schoolId, instanceId, actor.userId]
          );
      return res.rows.map(r => this.mapSeparationApplicationRow(r));
    });
  }

  private mapSeparationApplicationRow(row: Record<string, unknown>): Record<string, unknown> {
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      schoolId: String(row.school_id),
      applicationInstanceId: String(row.application_instance_id),
      staffId: String(row.staff_id),
      submittedByUserId: String(row.submitted_by_user_id),
      separationRoute: String(row.separation_route),
      proposedEffectiveDate: toIso(row.proposed_effective_date).slice(0, 10),
      reason: String(row.reason),
      noticePeriodDays: Number(row.notice_period_days || 30),
      clearanceChecklist: row.clearance_checklist_json || {},
      handoverSummary: row.handover_summary ? String(row.handover_summary) : null,
      benefitsSettlementNotes: row.benefits_settlement_notes ? String(row.benefits_settlement_notes) : null,
      status: String(row.status),
      hrProcessedByUserId: row.hr_processed_by_user_id ? String(row.hr_processed_by_user_id) : null,
      hrProcessedAt: row.hr_processed_at ? toIso(row.hr_processed_at) : null,
      hrProcessingNotes: row.hr_processing_notes ? String(row.hr_processing_notes) : null,
      principalDecidedByUserId: row.principal_decided_by_user_id ? String(row.principal_decided_by_user_id) : null,
      principalDecidedAt: row.principal_decided_at ? toIso(row.principal_decided_at) : null,
      principalDecisionNotes: row.principal_decision_notes ? String(row.principal_decision_notes) : null,
      separationRecordId: row.separation_record_id ? String(row.separation_record_id) : null,
      accessRevocationScheduledFor: row.access_revocation_scheduled_for
        ? toIso(row.access_revocation_scheduled_for).slice(0, 10)
        : null,
      accessRevokedAt: row.access_revoked_at ? toIso(row.access_revoked_at) : null,
      createdAt: toIso(row.created_at || Date.now()),
      updatedAt: toIso(row.updated_at || Date.now())
    };
  }
}
