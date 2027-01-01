import type {
  FeatureTemplateValidationResult,
  ProvisionableFeatureTemplate
} from '../../packages/shared-types/src/provisioningReadiness';
import {
  FEAT_HR_MANAGEMENT_ID,
  HR_DOCUMENT_CATEGORIES,
  HR_MANAGEMENT_TEMPLATE_ID,
  HR_MANAGEMENT_TEMPLATE_VERSION,
  HR_RECRUITMENT_STAGES,
  type HrManagementConfigSettings
} from '../../packages/shared-types/src/hrManagement';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

const FORBIDDEN_SECRET_KEYS = new Set([
  'secret',
  'secretKey',
  'apiKey',
  'password',
  'privateKey',
  'refreshToken',
  'accessToken',
  'credentials',
  'smtpPassword',
  'webhookSecret'
]);

const EMBEDDED_SECRET_VALUE_PATTERN =
  /(?:sk_live_|re_[A-Za-z0-9_]{12,}|BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY|AIza[0-9A-Za-z_-]{10,})/;

function hasEmbeddedSecrets(input: unknown): boolean {
  if (typeof input === 'string') return EMBEDDED_SECRET_VALUE_PATTERN.test(input);
  if (Array.isArray(input)) return input.some(item => hasEmbeddedSecrets(item));
  if (isPlainObject(input)) {
    for (const [key, val] of Object.entries(input)) {
      if (FORBIDDEN_SECRET_KEYS.has(key)) return true;
      if (hasEmbeddedSecrets(val)) return true;
    }
  }
  return false;
}

export const DEFAULT_HR_MANAGEMENT_SETTINGS: HrManagementConfigSettings = {
  schoolDisplayName: 'School Human Resource Office',
  recruitmentPortalHeadline: 'Build Your Career With Our School',
  recruitmentPortalEnabled: true,
  messagingEnabled: false,
  emailSenderName: 'School HR & Recruitment',
  emailSenderAddress: 'hr@school.local',
  defaultWorkflowStages: [
    'application_received',
    'initial_review',
    'document_verification',
    'shortlisted',
    'interview_scheduled',
    'interview_assessed',
    'final_selection',
    'approved',
    'offer_issued',
    'offer_accepted',
    'appointed',
    'onboarded'
  ],
  requiredApplicantDocuments: ['cv_resume', 'educational_certificate', 'identification_document'],
  applicantDataRetentionDays: 365,
  separatedEmployeeRetentionDays: 2555,
  maxDocumentSizeMb: 10,
  requireMalwareScanBeforeDownload: true,
  allowAiAdministrativeDrafting: true,
  prohibitAutomatedRejections: true,
  defaultDepartments: [
    { code: 'ACAD', name: 'Academic Affairs', category: 'academic' },
    { code: 'ADMIN', name: 'School Administration', category: 'non_academic' },
    { code: 'FIN', name: 'Bursary & Accounts', category: 'non_academic' },
    { code: 'OPS', name: 'Campus Operations', category: 'non_academic' }
  ],
  defaultInterviewCriteria: [
    'Subject / Role Mastery',
    'Pedagogical or Operational Competence',
    'Safeguarding & Ethics Alignment',
    'Communication & Collaboration'
  ],
  roleMappings: {
    proprietor: ['hr.config.read', 'hr.config.manage', 'hr.appointments.approve', 'hr.reports.read', 'hr.audit.read'],
    principal: ['hr.recruitment.manage', 'hr.appointments.approve', 'hr.assignments.manage', 'hr.assignments.approve', 'hr.employees.read', 'hr.reports.read'],
    school_admin: ['hr.directory.read'],
    ict_system_administrator: ['hr.directory.read'],
    hr_administrator: ['hr.config.read', 'hr.config.manage', 'hr.recruitment.manage', 'hr.applicants.manage', 'hr.employees.manage', 'hr.documents.manage', 'hr.lifecycle.manage', 'hr.communications.manage', 'hr.reports.read', 'hr.audit.read'],
    hr_officer: ['hr.recruitment.read', 'hr.recruitment.manage', 'hr.applicants.read', 'hr.applicants.manage', 'hr.interviews.manage', 'hr.employees.read', 'hr.documents.read', 'hr.documents.manage'],
    recruitment_officer: ['hr.recruitment.read', 'hr.recruitment.manage', 'hr.applicants.read', 'hr.applicants.manage', 'hr.interviews.manage', 'hr.documents.read', 'hr.communications.manage', 'hr.directory.read'],
    restricted_hr_reviewer: ['hr.applicants.read', 'hr.interviews.assess', 'hr.directory.read'],
    department_head: ['hr.recruitment.read', 'hr.interviews.assess', 'hr.assignments.manage', 'hr.directory.read'],
    interview_panel_member: ['hr.interviews.assess'],
    teacher: ['hr.directory.read'],
    non_teaching_staff: ['hr.directory.read'],
    staff: ['hr.directory.read'],
    hr_auditor: ['hr.reports.read', 'hr.audit.read', 'hr.directory.read']
  }
};

export function validateHrManagementSettings(
  input: unknown
): FeatureTemplateValidationResult<HrManagementConfigSettings> {
  if (!isPlainObject(input)) {
    return { valid: false, errors: ['CF-HR settings must be a plain object.'] };
  }
  if (hasEmbeddedSecrets(input)) {
    return {
      valid: false,
      errors: ['CF-HR template settings must never embed raw provider credentials, passwords, or API keys.']
    };
  }

  const errors: string[] = [];
  const schoolDisplayName = String(input.schoolDisplayName ?? '').trim();
  if (schoolDisplayName.length < 2 || schoolDisplayName.length > 140) {
    errors.push('schoolDisplayName must be between 2 and 140 characters.');
  }
  const recruitmentPortalHeadline = String(input.recruitmentPortalHeadline ?? '').trim();
  if (recruitmentPortalHeadline.length < 3 || recruitmentPortalHeadline.length > 180) {
    errors.push('recruitmentPortalHeadline must be between 3 and 180 characters.');
  }
  const emailSenderName = String(input.emailSenderName ?? '').trim();
  if (emailSenderName.length < 2 || emailSenderName.length > 120) {
    errors.push('emailSenderName must be between 2 and 120 characters.');
  }
  const emailSenderAddress = String(input.emailSenderAddress ?? '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailSenderAddress)) {
    errors.push('emailSenderAddress must be a valid email address.');
  }

  const applicantDataRetentionDays = Number(input.applicantDataRetentionDays);
  if (!Number.isInteger(applicantDataRetentionDays) || applicantDataRetentionDays < 30 || applicantDataRetentionDays > 3650) {
    errors.push('applicantDataRetentionDays must be an integer between 30 and 3650.');
  }
  const separatedEmployeeRetentionDays = Number(input.separatedEmployeeRetentionDays);
  if (!Number.isInteger(separatedEmployeeRetentionDays) || separatedEmployeeRetentionDays < 365 || separatedEmployeeRetentionDays > 7300) {
    errors.push('separatedEmployeeRetentionDays must be an integer between 365 and 7300.');
  }
  const maxDocumentSizeMb = Number(input.maxDocumentSizeMb);
  if (!Number.isFinite(maxDocumentSizeMb) || maxDocumentSizeMb < 1 || maxDocumentSizeMb > 50) {
    errors.push('maxDocumentSizeMb must be between 1 and 50 MB.');
  }
  if (input.requireMalwareScanBeforeDownload !== true) {
    errors.push('requireMalwareScanBeforeDownload must be true.');
  }
  if (input.prohibitAutomatedRejections !== true) {
    errors.push('prohibitAutomatedRejections must be true (human decision-maker required).');
  }

  const stages = Array.isArray(input.defaultWorkflowStages) ? input.defaultWorkflowStages : [];
  if (
    stages.length < 5 ||
    stages.some(s => typeof s !== 'string' || !(HR_RECRUITMENT_STAGES as readonly string[]).includes(s))
  ) {
    errors.push('defaultWorkflowStages must contain at least 5 valid HR recruitment stages.');
  }

  const requiredDocs = Array.isArray(input.requiredApplicantDocuments) ? input.requiredApplicantDocuments : [];
  if (
    requiredDocs.length === 0 ||
    requiredDocs.some(d => typeof d !== 'string' || !(HR_DOCUMENT_CATEGORIES as readonly string[]).includes(d))
  ) {
    errors.push('requiredApplicantDocuments must include at least one valid HR document category.');
  }

  const defaultDepartments = Array.isArray(input.defaultDepartments) ? input.defaultDepartments : [];
  if (
    defaultDepartments.length === 0 ||
    defaultDepartments.some(
      d =>
        !isPlainObject(d) ||
        typeof d.code !== 'string' ||
        d.code.trim().length < 2 ||
        typeof d.name !== 'string' ||
        d.name.trim().length < 2 ||
        (d.category !== 'academic' && d.category !== 'non_academic')
    )
  ) {
    errors.push('defaultDepartments must contain valid academic/non_academic department definitions.');
  }

  const defaultInterviewCriteria = Array.isArray(input.defaultInterviewCriteria)
    ? input.defaultInterviewCriteria.filter(c => typeof c === 'string' && c.trim().length >= 2)
    : [];
  if (defaultInterviewCriteria.length === 0) {
    errors.push('defaultInterviewCriteria must include at least one evaluation criterion.');
  }

  if (errors.length > 0) return { valid: false, errors };

  return {
    valid: true,
    errors: [],
    settings: {
      schoolDisplayName,
      recruitmentPortalHeadline,
      recruitmentPortalEnabled: input.recruitmentPortalEnabled !== false,
      messagingEnabled: Boolean(input.messagingEnabled),
      emailSenderName,
      emailSenderAddress,
      defaultWorkflowStages: stages as HrManagementConfigSettings['defaultWorkflowStages'],
      requiredApplicantDocuments: requiredDocs as HrManagementConfigSettings['requiredApplicantDocuments'],
      applicantDataRetentionDays,
      separatedEmployeeRetentionDays,
      maxDocumentSizeMb,
      requireMalwareScanBeforeDownload: true,
      allowAiAdministrativeDrafting: input.allowAiAdministrativeDrafting !== false,
      prohibitAutomatedRejections: true,
      defaultDepartments: defaultDepartments.map(d => ({
        code: String((d as Record<string, unknown>).code).trim().toUpperCase(),
        name: String((d as Record<string, unknown>).name).trim(),
        category: (d as Record<string, unknown>).category as 'academic' | 'non_academic'
      })),
      defaultInterviewCriteria: defaultInterviewCriteria.map(c => String(c).trim()),
      roleMappings: isPlainObject(input.roleMappings)
        ? (input.roleMappings as Record<string, string[]>)
        : DEFAULT_HR_MANAGEMENT_SETTINGS.roleMappings
    }
  };
}

/**
 * Curriculum Flow Human Resource Management Suite (CF-HR) — Provisionable Feature Template.
 *
 * Architectural boundary:
 * - Independently owned per school instance (zero shared staff pool, zero central applicant/employee registry).
 * - Consumes ONLY school-instance database, school-instance auth/RBAC, school-instance document storage,
 *   school-instance audit, and school-provisioned email/messaging configuration.
 * - ZERO Central IAM dependencies and ZERO CMAG dependencies.
 */
export const HR_MANAGEMENT_FEATURE_TEMPLATE: ProvisionableFeatureTemplate<HrManagementConfigSettings> = {
  templateId: HR_MANAGEMENT_TEMPLATE_ID,
  templateVersion: HR_MANAGEMENT_TEMPLATE_VERSION,
  featureId: FEAT_HR_MANAGEMENT_ID,
  featureNumber: 37,
  name: 'Curriculum Flow Human Resource Management Suite (CF-HR)',
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  description:
    'School-instance-owned Human Resource Management Suite covering public recruitment portal, vacancy & applicant management, 12-stage human-gated hiring workflow, extended employee profiles, scanned personnel documents, immutable employment lifecycle history, Principal staff assignments, school-provisioned HR email/messaging, HR reporting, and immutable school-local audit logs.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  // Mandatory school-instance dependencies ONLY — explicitly ZERO Central IAM or CMAG dependencies!
  dependencies: ['feat_school_administration_identity', 'feat_central_storage_services'],
  optionalDependencies: ['feat_custom_domain_whitelabel'],
  conflictsWith: [],
  requiredDatabaseCapabilities: [
    'production.staff',
    'production.school_departments',
    'production.hr_school_configurations',
    'production.hr_job_positions',
    'production.hr_recruitment_campaigns',
    'production.hr_vacancies',
    'production.hr_applicants',
    'production.hr_applications',
    'production.hr_application_documents',
    'production.hr_interviews',
    'production.hr_interview_assessments',
    'production.hr_employment_offers',
    'production.hr_onboarding_records',
    'production.hr_employee_documents',
    'production.hr_employment_contracts',
    'production.hr_employment_history',
    'production.hr_staff_assignments',
    'production.hr_probation_records',
    'production.hr_leave_records',
    'production.hr_training_records',
    'production.hr_performance_appraisals',
    'production.hr_disciplinary_records',
    'production.hr_separation_records',
    'production.hr_communication_channels',
    'production.hr_communication_templates',
    'production.hr_communication_logs',
    'production.hr_audit_logs',
    'attendance.asam_policy_configs',
    'attendance.asam_campus_geofences',
    'attendance.asam_staff_profiles',
    'attendance.asam_devices',
    'attendance.asam_device_pairings',
    'attendance.asam_device_events',
    'attendance.asam_workstation_sessions',
    'attendance.asam_daily_records',
    'attendance.asam_exeat_records',
    'attendance.asam_leave_records',
    'attendance.asam_exceptions',
    'attendance.asam_disputes',
    'attendance.asam_corrections',
    'attendance.asam_fraud_signals',
    'attendance.asam_biometric_corroborations',
    'attendance.asam_commissioning_status',
    'attendance.asam_audit_logs',
    'attendance.asam_teacher_onboarding_otp_refs',
    'attendance.asam_location_consents',
    'attendance.asam_qr_commissioning_transactions',
    'attendance.asam_device_reassignments',
    'production.asam_durable_state_snapshots',
    'production.asam_device_nonces',
    'production.asam_attendance_outbox_events'
  ],
  requiredMigrations: [8, 9, 10, 31, 34, 39, 41, 47, 52, 53, 102, 107, 108, 114],
  requiredStorageCapabilities: ['school_instance_document_storage_hr_management_namespace'],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: [
    'hr.config.read',
    'hr.config.manage',
    'hr.recruitment.read',
    'hr.recruitment.manage',
    'hr.applicants.read',
    'hr.applicants.manage',
    'hr.interviews.manage',
    'hr.interviews.assess',
    'hr.appointments.approve',
    'hr.employees.read',
    'hr.employees.manage',
    'hr.documents.read',
    'hr.documents.manage',
    'hr.documents.verify',
    'hr.documents.delete',
    'hr.lifecycle.manage',
    'hr.assignments.manage',
    'hr.assignments.approve',
    'hr.confidential.read',
    'hr.confidential.manage',
    'hr.reports.read',
    'hr.communications.manage',
    'hr.audit.read',
    'hr.directory.read'
  ],
  infrastructureRequirements: [
    'school_instance_database',
    'school_instance_authentication',
    'school_instance_rbac',
    'school_instance_document_storage',
    'school_instance_audit_infrastructure',
    'school_instance_email_service',
    'hr_recruitment_portal_frontend',
    'hr_backend_api',
    'asam_tdaa_backend_api',
    'asam_tdaa_durable_outbox'
  ],
  externalIntegrations: [
    {
      integrationId: 'school_hr_email_provider',
      label: 'School-Provisioned Email Provider (Resend / SMTP)',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: true,
      requiredEnvVars: ['HR_SCHOOL_EMAIL_PROVIDER_URL'],
      failClosedBehavior:
        'Unconfigured school email channels record failed/retry_scheduled delivery logs without calling CMAG or faking external delivery.'
    },
    {
      integrationId: 'school_hr_malware_scanner',
      label: 'External ClamAV / ICAP Malware Scanner (Production Policy)',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: true,
      requiredEnvVars: ['HR_CLAMAV_SCAN_URL'],
      failClosedBehavior:
        'Built-in byte-level magic-byte, EICAR, executable, and active-content inspection runs unconditionally. Under production or strict external-scanner policy, missing or unreachable HR_CLAMAV_SCAN_URL fails closed into scan_status=quarantined and blocks download until verified clean.'
    },
    {
      integrationId: 'asam_optional_biometric_rfid_hardware',
      label: 'Optional Staff Biometric/RFID Hardware & Fingerprint Corroboration',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: false,
      requiredEnvVars: [],
      failClosedBehavior:
        'Strictly optional and disabled by default; core ASAM/TDAA twin-device attendance operates without biometric or RFID hardware. When Enhanced/Conditional biometric mode is explicitly configured by a school, raw biometric images are rejected and only signed terminal verification digests are accepted.'
    }
  ],
  defaultSettings: DEFAULT_HR_MANAGEMENT_SETTINGS,
  validateConfiguration: validateHrManagementSettings,
  provisioningInstructions: [
    'Apply migrations 053, 102, 107, 108, and 114 (plus 104 on shared/control-plane DBs) with Forced RLS and immutable triggers on hr_employment_history, hr_audit_logs, and attendance.asam_* ledgers.',
    'Initialize school-local hr_school_configurations, default departments, and default HR communication templates inside the school instance transaction.',
    'Verify ASAM/TDAA production runtime registration (/api/v1/asam/*) with durable PostgreSQL persistence and zero demo school seeding.',
    'Connect school-instance document storage namespace (hr_management) and verify real byte-level malware scanning.',
    'Verify school-local SIRAT authentication and HR role grants (zero Central IAM or CMAG dependencies).',
    'Complete per-school ASAM commissioning (campus geofences, policy, teacher onboarding/pairing) before explicit production activation.',
    'Execute automated functional, security, and two-school isolation acceptance tests.'
  ],
  rollbackInstructions: [
    'Disable public recruitment portal and freeze new vacancy publishing while preserving immutable hr_employment_history, employee records, hr_audit_logs, and ASAM attendance records per school retention policy.'
  ],
  healthChecks: [
    'GET /api/v1/hr/config',
    'GET /api/v1/hr/reports',
    'GET /api/v1/hr/public/:applicationInstanceId/portal',
    'GET /api/v1/asam/persistence-status',
    'GET /api/v1/asam/readiness'
  ],
  acceptanceTests: [
    'server/hr/hrManagement.test.ts',
    'src/components/HrManagementUi.test.tsx',
    'server/asam/asamAttendance.test.ts',
    'server/asam/asamOnboardingAndDurability.test.ts',
    'server/asam/asamProvisioningRemediation.test.ts'
  ],
  productionReadinessRequirements: [
    'Zero shared staff pools, central employee registries, central applicant databases, or central personnel document repositories',
    'Zero Central IAM or CMAG dependencies in CF-HR authentication, authorization, or HR communications',
    'Forced PostgreSQL RLS across all HR and school-local ASAM/TDAA tables and immutable triggers on employment history and audit logs',
    'Real byte-level file validation and malware scanning before any applicant or personnel document becomes downloadable',
    'ASAM/TDAA production runtime uses durable PostgreSQL persistence (never test-store fallback or demo seeding) and distinguishes provisioned vs commissioned vs operational',
    'Two-school isolation, staff-movement non-transfer, and Principal anti-escalation tests passing'
  ]
};
