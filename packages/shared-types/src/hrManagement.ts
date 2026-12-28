// Curriculum Flow Human Resource Management Suite (CF-HR) — Shared Contracts
// Feature ID: feat_hr_management
// Strict Architectural Invariant:
//   Each provisioned school instance independently owns all HR records,
//   applicants, employees, documents, communications, authentication, RBAC,
//   and audit trails. ZERO Central IAM or CMAG dependencies.

export const FEAT_HR_MANAGEMENT_ID = 'feat_hr_management' as const;
export const HR_MANAGEMENT_TEMPLATE_ID = 'curriculum-flow-hr-management' as const;
export const HR_MANAGEMENT_TEMPLATE_VERSION = '1.0.0' as const;

export const HR_EMPLOYMENT_CATEGORIES = ['academic', 'non_academic'] as const;
export type HrEmploymentCategory = (typeof HR_EMPLOYMENT_CATEGORIES)[number];

export const HR_EMPLOYMENT_TYPES = [
  'full_time',
  'part_time',
  'contract',
  'temporary',
  'visiting'
] as const;
export type HrEmploymentType = (typeof HR_EMPLOYMENT_TYPES)[number];

export const HR_RECRUITMENT_STAGES = [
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
  'offer_declined',
  'appointed',
  'onboarded',
  'rejected',
  'withdrawn'
] as const;
export type HrRecruitmentStage = (typeof HR_RECRUITMENT_STAGES)[number];

export const HR_VACANCY_STATUSES = [
  'draft',
  'published',
  'suspended',
  'closed',
  'archived'
] as const;
export type HrVacancyStatus = (typeof HR_VACANCY_STATUSES)[number];

export const HR_DOCUMENT_CATEGORIES = [
  'cv_resume',
  'educational_certificate',
  'professional_certificate',
  'identification_document',
  'employment_contract',
  'appointment_letter',
  'reference_document',
  'training_certificate',
  'performance_record',
  'disciplinary_document',
  'separation_document',
  'supporting_document'
] as const;
export type HrDocumentCategory = (typeof HR_DOCUMENT_CATEGORIES)[number];

export const HR_DOCUMENT_SCAN_STATUSES = ['pending', 'clean', 'quarantined', 'blocked'] as const;
export type HrDocumentScanStatus = (typeof HR_DOCUMENT_SCAN_STATUSES)[number];

export const HR_DOCUMENT_VERIFICATION_STATUSES = [
  'unverified',
  'verified',
  'rejected',
  'expired'
] as const;
export type HrDocumentVerificationStatus = (typeof HR_DOCUMENT_VERIFICATION_STATUSES)[number];

export const HR_EMPLOYMENT_HISTORY_EVENT_TYPES = [
  'appointment',
  'confirmation',
  'probation_started',
  'probation_extended',
  'probation_completed',
  'contract_issued',
  'contract_renewed',
  'promotion',
  'department_transfer',
  'designation_change',
  'suspension',
  'reinstatement',
  'resignation',
  'retirement',
  'termination',
  'separation_completed'
] as const;
export type HrEmploymentHistoryEventType = (typeof HR_EMPLOYMENT_HISTORY_EVENT_TYPES)[number];

export const HR_LEAVE_TYPES = [
  'annual',
  'sick',
  'maternity',
  'paternity',
  'study',
  'compassionate',
  'unpaid',
  'sabbatical'
] as const;
export type HrLeaveType = (typeof HR_LEAVE_TYPES)[number];

export const HR_SEPARATION_TYPES = [
  'resignation',
  'retirement',
  'termination',
  'contract_expiry',
  'mutual_separation'
] as const;
export type HrSeparationType = (typeof HR_SEPARATION_TYPES)[number];

export const HR_LOCAL_ROLE_CODES = [
  'proprietor',
  'principal',
  'school_admin',
  'ict_system_administrator',
  'hr_administrator',
  'hr_officer',
  'recruitment_officer',
  'restricted_hr_reviewer',
  'department_head',
  'interview_panel_member',
  'teacher',
  'non_teaching_staff',
  'staff',
  'hr_auditor'
] as const;
export type HrLocalRoleCode = (typeof HR_LOCAL_ROLE_CODES)[number];

export const HR_COMMUNICATION_CHANNELS = ['email', 'sms', 'whatsapp'] as const;
export type HrCommunicationChannel = (typeof HR_COMMUNICATION_CHANNELS)[number];

export const HR_COMMUNICATION_EVENT_TYPES = [
  'application_acknowledgement',
  'application_status_update',
  'interview_invitation',
  'interview_reminder',
  'document_request',
  'recruitment_decision',
  'offer_letter',
  'offer_acceptance_confirmation',
  'onboarding_instructions',
  'contract_expiry_reminder',
  'leave_notification',
  'employment_notification',
  'probation_confirmation',
  'separation_notification',
  'hr_announcement'
] as const;
export type HrCommunicationEventType = (typeof HR_COMMUNICATION_EVENT_TYPES)[number];

export const HR_READINESS_CLASSIFICATIONS = [
  'not_implemented',
  'in_progress',
  'blocked',
  'provisioning_ready',
  'production_ready'
] as const;
export type HrReadinessClassification = (typeof HR_READINESS_CLASSIFICATIONS)[number];

export const CANONICAL_CAPABILITY_READINESS_STATES = [
  'not_started',
  'implemented',
  'configured',
  'ready',
  'degraded',
  'disabled'
] as const;
export type CanonicalCapabilityReadinessState =
  (typeof CANONICAL_CAPABILITY_READINESS_STATES)[number];

export interface LayeredReadinessAssessment {
  featureId: string;
  displayName: string;
  codeReadiness: CanonicalCapabilityReadinessState;
  templateReadiness: CanonicalCapabilityReadinessState;
  provisioningReadiness: CanonicalCapabilityReadinessState;
  perSchoolOperationalReadiness: CanonicalCapabilityReadinessState;
  platformWideReadiness: CanonicalCapabilityReadinessState;
  overallState: CanonicalCapabilityReadinessState;
  externalDependencies: Array<{
    id: string;
    requiredForProduction: boolean;
    configured: boolean;
    state: CanonicalCapabilityReadinessState;
    detail: string;
  }>;
  blockingReasons: string[];
  degradedReasons: string[];
  evaluatedAt: string;
}

export interface HrManagementConfigSettings {
  schoolDisplayName: string;
  recruitmentPortalHeadline: string;
  recruitmentPortalEnabled: boolean;
  messagingEnabled: boolean;
  emailSenderName: string;
  emailSenderAddress: string;
  defaultWorkflowStages: HrRecruitmentStage[];
  requiredApplicantDocuments: HrDocumentCategory[];
  applicantDataRetentionDays: number;
  separatedEmployeeRetentionDays: number;
  maxDocumentSizeMb: number;
  requireMalwareScanBeforeDownload: true;
  allowAiAdministrativeDrafting: boolean;
  prohibitAutomatedRejections: true;
  defaultDepartments: Array<{ code: string; name: string; category: HrEmploymentCategory }>;
  defaultInterviewCriteria: string[];
  roleMappings: Record<string, string[]>;
}

export interface HrSchoolConfigurationRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  templateVersion: string;
  schoolDisplayName: string;
  recruitmentPortalHeadline: string;
  recruitmentPortalEnabled: boolean;
  messagingEnabled: boolean;
  emailSenderName: string;
  emailSenderAddress: string;
  brandPrimaryColor: string;
  brandAccentColor: string;
  workflowStages: HrRecruitmentStage[];
  requiredApplicantDocuments: HrDocumentCategory[];
  applicantDataRetentionDays: number;
  separatedEmployeeRetentionDays: number;
  maxDocumentSizeMb: number;
  requireMalwareScanBeforeDownload: boolean;
  allowAiAdministrativeDrafting: boolean;
  prohibitAutomatedRejections: boolean;
  interviewCriteria: string[];
  createdAt: string;
  updatedAt: string;
}

export interface HrVacancyRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  campaignId?: string | null;
  departmentId?: string | null;
  departmentName?: string | null;
  positionId?: string | null;
  vacancyCode: string;
  title: string;
  description: string;
  reportingTo?: string | null;
  employmentCategory: HrEmploymentCategory;
  employmentType: HrEmploymentType;
  qualificationsRequired: string[];
  minExperienceYears: number;
  compensationRange?: string | null;
  requiredDocuments: HrDocumentCategory[];
  opensAt: string;
  closesAt: string;
  status: HrVacancyStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicVacancySummary {
  id: string;
  vacancyCode: string;
  title: string;
  description: string;
  departmentName?: string | null;
  reportingTo?: string | null;
  employmentCategory: HrEmploymentCategory;
  employmentType: HrEmploymentType;
  qualificationsRequired: string[];
  minExperienceYears: number;
  compensationRange?: string | null;
  requiredDocuments: HrDocumentCategory[];
  opensAt: string;
  closesAt: string;
}

export interface HrApplicationRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  vacancyId: string;
  vacancyTitle?: string;
  applicantId: string;
  applicantFullName?: string;
  applicantEmail?: string;
  applicantPhone?: string;
  referenceNumber: string;
  stage: HrRecruitmentStage;
  coverLetter?: string | null;
  qualificationsSummary: string[];
  experienceYears: number;
  communicationConsent: boolean;
  lastDecisionBy?: string | null;
  lastDecisionNotes?: string | null;
  submittedAt: string;
  withdrawnAt?: string | null;
  retentionExpiresAt?: string | null;
  updatedAt: string;
}

export interface HrDocumentRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  ownerType: 'applicant' | 'employee';
  ownerId: string;
  category: HrDocumentCategory;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256Hex: string;
  versionNumber: number;
  scanStatus: HrDocumentScanStatus;
  scanEngine: string;
  scanFindings: string[];
  scannedAt: string;
  verificationStatus: HrDocumentVerificationStatus;
  verifiedBy?: string | null;
  verifiedAt?: string | null;
  expiresAt?: string | null;
  retentionUntil?: string | null;
  storageObjectKey: string;
  confidential: boolean;
  deletedAt?: string | null;
  uploadedAt: string;
}

export interface HrInterviewRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  applicationId: string;
  stageNumber: number;
  stageName: string;
  scheduledAt: string;
  locationOrLink: string;
  panelMemberIds: string[];
  status: 'scheduled' | 'completed' | 'cancelled' | 'rescheduled';
  createdBy: string;
  createdAt: string;
}

export interface HrInterviewAssessmentRecord {
  id: string;
  interviewId: string;
  applicationId: string;
  assessorUserId: string;
  criteriaScores: Record<string, number>;
  overallScore: number;
  recommendation: 'strong_hire' | 'hire' | 'hold' | 'no_hire';
  notes: string;
  submittedAt: string;
}

export interface HrEmploymentOfferRecord {
  id: string;
  applicationId: string;
  vacancyId: string;
  designation: string;
  departmentId?: string | null;
  employmentCategory: HrEmploymentCategory;
  employmentType: HrEmploymentType;
  proposedStartDate: string;
  compensationTerms?: string | null;
  probationMonths: number;
  approvedBy: string;
  approvedAt: string;
  status: 'issued' | 'accepted' | 'declined' | 'withdrawn' | 'expired';
  respondedAt?: string | null;
  createdAt: string;
}

export interface HrEmployeeProfileRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  userId?: string | null;
  departmentId?: string | null;
  departmentName?: string | null;
  staffNumber: string;
  firstName: string;
  middleName?: string | null;
  lastName: string;
  email?: string | null;
  phone?: string | null;
  designation: string;
  employmentCategory: HrEmploymentCategory;
  employmentType: HrEmploymentType;
  status: 'active' | 'suspended' | 'departed';
  probationStatus?: string | null;
  appointmentDate?: string | null;
  confirmationDate?: string | null;
  reportingSupervisorStaffId?: string | null;
  verificationStatus?: string | null;
  // Sensitive fields — redacted unless caller holds hr.employees.read / hr.confidential.read
  dateOfBirth?: string | null;
  gender?: string | null;
  addressLine?: string | null;
  emergencyContact?: Record<string, unknown> | null;
  qualifications?: Array<Record<string, unknown>>;
  professionalCertifications?: Array<Record<string, unknown>>;
  professionalRegistrationNumber?: string | null;
  separationDate?: string | null;
  separationReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HrEmploymentHistoryRecord {
  id: string;
  staffId: string;
  eventType: HrEmploymentHistoryEventType;
  effectiveDate: string;
  previousState: Record<string, unknown>;
  newState: Record<string, unknown>;
  reason?: string | null;
  recordedBy: string;
  recordedAt: string;
}

export interface HrStaffAssignmentRecord {
  id: string;
  staffId: string;
  assignmentType: 'academic_subject' | 'class_allocation' | 'department_role' | 'administrative' | 'operational' | 'delegated_management';
  departmentId?: string | null;
  subjectCode?: string | null;
  classId?: string | null;
  responsibilityTitle: string;
  reportingToStaffId?: string | null;
  delegatedScope: Record<string, unknown>;
  approvedBy: string;
  approvedRole: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  status: 'active' | 'ended' | 'revoked';
  createdAt: string;
}

export interface HrReportsBundle {
  generatedAt: string;
  schoolId: string;
  applicationInstanceId: string;
  headcount: {
    total: number;
    active: number;
    suspended: number;
    departed: number;
    academic: number;
    nonAcademic: number;
  };
  departmentDistribution: Array<{ departmentName: string; count: number }>;
  employmentCategories: Array<{ category: string; employmentType: string; count: number }>;
  recruitmentCampaigns: { total: number; active: number; closed: number };
  vacancies: { total: number; published: number; suspended: number; closed: number };
  applicantPipeline: Array<{ stage: HrRecruitmentStage; count: number }>;
  turnover: { separatedCount: number; turnoverRatePercent: number };
  contractExpiry: { expiringWithin60Days: number; expiredCount: number };
  probation: { inProbation: number; confirmed: number; extended: number };
  leave: { pending: number; approved: number; rejected: number };
  qualifications: { employeesWithQualifications: number; totalVerifiedCertifications: number };
  performanceAppraisals: { total: number; completed: number; completionRatePercent: number };
  separations: Array<{ separationType: string; count: number }>;
}

export interface HrCommunicationLogRecord {
  id: string;
  channel: HrCommunicationChannel;
  eventType: HrCommunicationEventType;
  recipientAddress: string;
  recipientType: 'applicant' | 'employee';
  recipientId: string;
  subject: string;
  deliveryStatus: 'queued' | 'sent' | 'failed' | 'retry_scheduled' | 'skipped_no_consent';
  providerType: string;
  attemptCount: number;
  lastError?: string | null;
  createdAt: string;
  sentAt?: string | null;
}

export interface HrAuditLogRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  actorUserId?: string | null;
  actorRole?: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export const HR_PROHIBITED_SHARED_DEPENDENCIES = Object.freeze([
  'central_iam',
  'cmag',
  'cmag_auth_otp',
  'cmag_school_messaging',
  'whatsapp_sms_broadcast',
  'shared_staff_pool',
  'central_employee_registry'
] as const);

export const HR_MANDATORY_INFRASTRUCTURE_DEPENDENCIES = Object.freeze([
  { id: 'school_instance_database', requirement: 'mandatory' as const },
  { id: 'school_instance_authentication', requirement: 'mandatory' as const },
  { id: 'school_instance_rbac', requirement: 'mandatory' as const },
  { id: 'school_instance_document_storage', requirement: 'mandatory' as const },
  { id: 'school_instance_audit_infrastructure', requirement: 'mandatory' as const },
  { id: 'school_instance_email_service', requirement: 'mandatory' as const },
  { id: 'school_instance_messaging_service', requirement: 'conditional_when_messaging_enabled' as const },
  { id: 'hr_recruitment_portal_frontend', requirement: 'mandatory' as const },
  { id: 'hr_backend_api', requirement: 'mandatory' as const }
] as const);
