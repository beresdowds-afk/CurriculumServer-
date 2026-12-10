import type {
  ExtendedProvisionableFeatureTemplate,
  FeatureTemplateValidationResult,
  SevenRemediatedFeatureId
} from '../../packages/shared-types/src/provisioningReadiness';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

const FORBIDDEN_SECRET_KEYS = new Set([
  'secret',
  'secretKey',
  'apiKey',
  'geminiApiKey',
  'password',
  'privateKey',
  'refreshToken',
  'accessToken',
  'credentials',
  'serviceAccountJson'
]);

const EMBEDDED_SECRET_VALUE_PATTERN =
  /(?:sk_live_|pk_live_|BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY|AIza[0-9A-Za-z_-]{10,})/;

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

// ============================================================================
// FEATURE 2 — STUDENT & GUARDIAN REGISTRATION
// ============================================================================
export interface StudentRegistrationSettings {
  admissionNumberPrefix: string;
  autoGenerateAdmissionNumber: boolean;
  maxStudentsPerClass: number;
  requireGuardianVerificationForPortal: boolean;
  enforceRevocableGuardianConsent: true;
  allowBulkCsvImport: boolean;
  enableMedicalProfileCapture: boolean;
}

export function validateStudentRegistrationSettings(
  input: unknown
): FeatureTemplateValidationResult<StudentRegistrationSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Student registration settings must be an object.'] };
  if (hasEmbeddedSecrets(input)) {
    return { valid: false, errors: ['Student registration settings must not embed credentials or secrets.'] };
  }
  const errors: string[] = [];
  const prefix = typeof input.admissionNumberPrefix === 'string' ? input.admissionNumberPrefix.trim().toUpperCase() : '';
  if (!/^[A-Z0-9]{2,10}$/.test(prefix)) {
    errors.push('admissionNumberPrefix must be 2–10 uppercase alphanumeric characters.');
  }
  const maxPerClass = Number(input.maxStudentsPerClass);
  if (!Number.isInteger(maxPerClass) || maxPerClass < 5 || maxPerClass > 200) {
    errors.push('maxStudentsPerClass must be an integer between 5 and 200.');
  }
  if (input.enforceRevocableGuardianConsent !== true) {
    errors.push('enforceRevocableGuardianConsent must be true.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      admissionNumberPrefix: prefix,
      autoGenerateAdmissionNumber: input.autoGenerateAdmissionNumber !== false,
      maxStudentsPerClass: maxPerClass,
      requireGuardianVerificationForPortal: input.requireGuardianVerificationForPortal !== false,
      enforceRevocableGuardianConsent: true,
      allowBulkCsvImport: input.allowBulkCsvImport !== false,
      enableMedicalProfileCapture: input.enableMedicalProfileCapture !== false
    }
  };
}

export const STUDENT_REGISTRATION_FEATURE_TEMPLATE: ExtendedProvisionableFeatureTemplate<StudentRegistrationSettings> = {
  templateId: 'student-guardian-registration',
  templateVersion: '1.0.0',
  featureId: 'feat_student_registration',
  featureNumber: 2,
  kind: 'feature',
  name: 'Student & Guardian Registration',
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  minPlatformVersion: '2.4.0',
  description:
    'School-isolated student profiles, unique school-scoped admission number generation, validated bulk import, admission/enrolment/lifecycle state transitions, revocable guardian linkage & consent governance, medical profiles, and digital IDs.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: ['whatsapp_sms_broadcast', 'feat_central_storage_services'],
  conflictsWith: [],
  dependencyEdges: [
    {
      targetId: 'feat_school_administration_identity',
      targetKind: 'feature',
      type: 'mandatory',
      versionConstraint: '>=1.0.0'
    },
    {
      targetId: 'whatsapp_sms_broadcast',
      targetKind: 'feature',
      type: 'optional',
      versionConstraint: '>=1.0.0',
      unavailableImpact: 'Guardian SMS/WhatsApp enrollment alerts remain inactive; core student & guardian registration operates normally.'
    }
  ],
  requiredDatabaseCapabilities: [
    'production.students',
    'production.student_admissions',
    'production.guardians',
    'production.student_guardians',
    'production.student_lifecycle_events',
    'production.school_admission_sequences',
    'production.student_import_batches'
  ],
  requiredMigrations: [9, 34, 51],
  requiredStorageCapabilities: ['optional_school_scoped_student_photos'],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: [
    'students.read',
    'students.create',
    'students.update',
    'students.admit',
    'students.transfer',
    'students.promote',
    'students.graduate',
    'admissions.read',
    'admissions.manage',
    'guardians.read',
    'guardians.manage',
    'guardians.verify',
    'student_lifecycle.manage'
  ],
  infrastructureRequirements: ['postgresql_rls'],
  externalIntegrations: [],
  defaultSettings: {
    admissionNumberPrefix: 'ADM',
    autoGenerateAdmissionNumber: true,
    maxStudentsPerClass: 50,
    requireGuardianVerificationForPortal: true,
    enforceRevocableGuardianConsent: true,
    allowBulkCsvImport: true,
    enableMedicalProfileCapture: true
  },
  validateConfiguration: validateStudentRegistrationSettings,
  provisioningInstructions: [
    'Verify School Administration & Identity is provisioned for the target school instance.',
    'Verify PostgreSQL migrations 009, 034, and 051 are applied with Forced RLS on student and guardian tables.',
    'Initialize school-scoped admission sequence prefix and RBAC role grants.',
    'Confirm student & guardian CRUD, lifecycle transitions, and consent revocation health probes.'
  ],
  rollbackInstructions: [
    'Disable student registration write routes for the instance while preserving historical student/guardian records.',
    'Audit rollback action without purging immutable student lifecycle events.'
  ],
  healthChecks: ['GET /api/v1/schools/me/students', 'GET /api/v1/schools/me/guardians'],
  acceptanceTests: [
    'server/db/schoolAdministration.integration.test.ts',
    'server/features/sevenFeaturesProvisioningAndIsolation.test.ts'
  ],
  productionReadinessRequirements: [
    'Forced RLS tenant isolation across students, guardians, admissions, and import batches',
    'School-unique admission number sequence generation and bulk import validation',
    'Revocable guardian consent immediately restricts ward academic/medical access'
  ],
  builderVisibility: {
    selectableInSchoolBuilder: true,
    category: 'core_academics'
  }
};

// ============================================================================
// FEATURE 5 — AI CURRICULUM ADVISOR
// ============================================================================
export interface AiCurriculumAdvisorExtendedSettings {
  curriculumStandard: 'NERDC' | 'WAEC' | 'NECO' | 'CAMBRIDGE' | 'CUSTOM';
  defaultModelTier: 'fast' | 'standard' | 'reasoning';
  monthlyTokenBudget: number;
  softCapPercent: number;
  requireTeacherReviewForLessonDrafts: true;
  enableStudentPolicyTutor: boolean;
  requireParentConsentForMinorTutoring: boolean;
  groundWithCentralCurriculum: boolean;
  groundWithCentralTextbooks: boolean;
}

export function validateAiCurriculumAdvisorExtendedSettings(
  input: unknown
): FeatureTemplateValidationResult<AiCurriculumAdvisorExtendedSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['AI Curriculum Advisor settings must be an object.'] };
  if (hasEmbeddedSecrets(input)) {
    return { valid: false, errors: ['AI Curriculum Advisor settings must not contain Gemini API keys or credentials.'] };
  }
  const errors: string[] = [];
  if (!['NERDC', 'WAEC', 'NECO', 'CAMBRIDGE', 'CUSTOM'].includes(String(input.curriculumStandard))) {
    errors.push('curriculumStandard must be NERDC, WAEC, NECO, CAMBRIDGE, or CUSTOM.');
  }
  if (!['fast', 'standard', 'reasoning'].includes(String(input.defaultModelTier))) {
    errors.push('defaultModelTier must be fast, standard, or reasoning.');
  }
  const budget = Number(input.monthlyTokenBudget);
  if (!Number.isInteger(budget) || budget < 10000 || budget > 100_000_000) {
    errors.push('monthlyTokenBudget must be an integer between 10000 and 100000000.');
  }
  const softCap = Number(input.softCapPercent);
  if (!Number.isInteger(softCap) || softCap < 50 || softCap > 99) {
    errors.push('softCapPercent must be an integer between 50 and 99.');
  }
  if (input.requireTeacherReviewForLessonDrafts !== true) {
    errors.push('requireTeacherReviewForLessonDrafts must be true.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      curriculumStandard: input.curriculumStandard as AiCurriculumAdvisorExtendedSettings['curriculumStandard'],
      defaultModelTier: input.defaultModelTier as AiCurriculumAdvisorExtendedSettings['defaultModelTier'],
      monthlyTokenBudget: budget,
      softCapPercent: softCap,
      requireTeacherReviewForLessonDrafts: true,
      enableStudentPolicyTutor: input.enableStudentPolicyTutor !== false,
      requireParentConsentForMinorTutoring: input.requireParentConsentForMinorTutoring !== false,
      groundWithCentralCurriculum: input.groundWithCentralCurriculum !== false,
      groundWithCentralTextbooks: Boolean(input.groundWithCentralTextbooks)
    }
  };
}

export const AI_CURRICULUM_ADVISOR_EXTENDED_TEMPLATE: ExtendedProvisionableFeatureTemplate<AiCurriculumAdvisorExtendedSettings> = {
  templateId: 'ai-curriculum-advisor',
  templateVersion: '1.0.0',
  featureId: 'ai_curriculum_advisor',
  featureNumber: 5,
  kind: 'feature',
  name: 'AI Curriculum Advisor',
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  minPlatformVersion: '2.4.0',
  description:
    'Tenant-isolated AI scheme-of-work, lesson drafting, curriculum alignment, and guardian-consented student policy tutor routed exclusively through the Central AI Gateway with strict token quotas and audit trails.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity', 'central_ai_gateway'],
  optionalDependencies: ['feat_lesson_planning_approval', 'feat_teacher_delivery_tracking'],
  conflictsWith: [],
  dependencyEdges: [
    {
      targetId: 'feat_school_administration_identity',
      targetKind: 'feature',
      type: 'mandatory',
      versionConstraint: '>=1.0.0'
    },
    {
      targetId: 'central_ai_gateway',
      targetKind: 'shared_service',
      type: 'mandatory',
      versionConstraint: '>=2.0.0',
      unavailableImpact: 'Provisioning is blocked unless Central AI Gateway entitlement is bound to the school instance.'
    },
    {
      targetId: 'central_curriculum',
      targetKind: 'shared_service',
      type: 'conditional',
      versionConstraint: '>=2.0.0',
      conditionDescription: 'Required when groundWithCentralCurriculum is enabled.',
      conditionalConfigKey: 'groundWithCentralCurriculum',
      conditionalConfigValue: true,
      unavailableImpact: 'Advisor operates without live central NERDC topic grounding.'
    },
    {
      targetId: 'central_textbooks',
      targetKind: 'shared_service',
      type: 'conditional',
      versionConstraint: '>=2.0.0',
      conditionDescription: 'Required when groundWithCentralTextbooks is enabled.',
      conditionalConfigKey: 'groundWithCentralTextbooks',
      conditionalConfigValue: true,
      unavailableImpact: 'Textbook chapter citations are omitted from advisor outputs.'
    }
  ],
  requiredDatabaseCapabilities: [
    'production.school_ai_configurations',
    'production.ai_gateway_requests',
    'production.tenant_ai_entitlements'
  ],
  requiredMigrations: [17, 19, 22, 41, 43, 51],
  requiredStorageCapabilities: [],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: [
    'ai.gateway.read',
    'ai.curriculum.generate',
    'ai.tutor.use',
    'ai.school_config.manage',
    'shared.ai_gateway.consume'
  ],
  infrastructureRequirements: ['postgresql_rls', 'central_ai_gateway_entitlement'],
  externalIntegrations: [
    {
      integrationId: 'central_ai_gateway_gemini',
      label: 'Central AI Gateway (Google Gemini Provider)',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: true,
      requiredEnvVars: ['GEMINI_API_KEY', 'VERTEX_AI_PROJECT'],
      failClosedBehavior: 'School AI configuration and entitlement checks work in PostgreSQL; live AI generation fails closed (503) without fake responses when Gemini credentials are not configured.'
    }
  ],
  defaultSettings: {
    curriculumStandard: 'NERDC',
    defaultModelTier: 'standard',
    monthlyTokenBudget: 1_000_000,
    softCapPercent: 85,
    requireTeacherReviewForLessonDrafts: true,
    enableStudentPolicyTutor: true,
    requireParentConsentForMinorTutoring: true,
    groundWithCentralCurriculum: true,
    groundWithCentralTextbooks: false
  },
  validateConfiguration: validateAiCurriculumAdvisorExtendedSettings,
  provisioningInstructions: [
    'Verify Central AI Gateway shared service entitlement exists for the school instance.',
    'Verify PostgreSQL migrations 017, 019, 022, 041, 043, and 051 are applied.',
    'Persist default production.school_ai_configurations row with monthly token budget and teacher review guardrail.',
    'Verify Central AI Gateway health probe and entitlement enforcement.'
  ],
  rollbackInstructions: [
    'Suspend ai_curriculum_advisor instance feature status and revoke school AI advisor capability entitlement.',
    'Preserve historical AI gateway request audit and usage telemetry rows.'
  ],
  healthChecks: ['GET /api/v1/ai-advisor/config', 'GET /api/v1/shared/ai-gateway/health'],
  acceptanceTests: [
    'server/ai/aiGateway.test.ts',
    'server/features/reusableFeatures.integration.test.ts',
    'server/features/sevenFeaturesProvisioningAndIsolation.test.ts'
  ],
  productionReadinessRequirements: [
    'No direct Gemini API keys in school instance or frontend',
    'Mandatory Central AI Gateway entitlement check and per-school monthly budget cap',
    'Fail-closed behavior with zero fabricated AI outputs when provider is unconfigured'
  ],
  builderVisibility: {
    selectableInSchoolBuilder: true,
    category: 'ai_services'
  }
};

// ============================================================================
// FEATURE 6 — LESSON PLANNING AND APPROVAL
// ============================================================================
export interface LessonPlanningApprovalSettings {
  requirePrincipalOrHodApproval: true;
  allowSelfApprovalOverrideByPrincipal: boolean;
  maxAttachmentsPerPlan: number;
  enableAiLessonDrafting: boolean;
  alignToCentralCurriculum: boolean;
  enableApprovalNotifications: boolean;
}

export function validateLessonPlanningApprovalSettings(
  input: unknown
): FeatureTemplateValidationResult<LessonPlanningApprovalSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Lesson planning settings must be an object.'] };
  if (hasEmbeddedSecrets(input)) {
    return { valid: false, errors: ['Lesson planning settings must not embed secrets.'] };
  }
  const errors: string[] = [];
  if (input.requirePrincipalOrHodApproval !== true) {
    errors.push('requirePrincipalOrHodApproval must be true.');
  }
  const maxAtt = Number(input.maxAttachmentsPerPlan);
  if (!Number.isInteger(maxAtt) || maxAtt < 0 || maxAtt > 10) {
    errors.push('maxAttachmentsPerPlan must be an integer between 0 and 10.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      requirePrincipalOrHodApproval: true,
      allowSelfApprovalOverrideByPrincipal: Boolean(input.allowSelfApprovalOverrideByPrincipal),
      maxAttachmentsPerPlan: maxAtt,
      enableAiLessonDrafting: Boolean(input.enableAiLessonDrafting),
      alignToCentralCurriculum: input.alignToCentralCurriculum !== false,
      enableApprovalNotifications: Boolean(input.enableApprovalNotifications)
    }
  };
}

export const LESSON_PLANNING_APPROVAL_TEMPLATE: ExtendedProvisionableFeatureTemplate<LessonPlanningApprovalSettings> = {
  templateId: 'lesson-planning-approval',
  templateVersion: '1.0.0',
  featureId: 'feat_lesson_planning_approval',
  featureNumber: 6,
  kind: 'feature',
  name: 'Lesson Planning and Approval',
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  minPlatformVersion: '2.4.0',
  description:
    'Independent teacher lesson plan authoring, immutable version history, submission workflow, principal/HOD approval & rejection with mandatory reasons, self-approval protection, resubmission, and school-scoped attachments.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: ['feat_teacher_delivery_tracking', 'whatsapp_sms_broadcast', 'feat_central_storage_services'],
  conflictsWith: [],
  dependencyEdges: [
    {
      targetId: 'feat_school_administration_identity',
      targetKind: 'feature',
      type: 'mandatory',
      versionConstraint: '>=1.0.0'
    },
    {
      targetId: 'central_ai_gateway',
      targetKind: 'shared_service',
      type: 'conditional',
      versionConstraint: '>=2.0.0',
      conditionDescription: 'Required only when enableAiLessonDrafting is true.',
      conditionalConfigKey: 'enableAiLessonDrafting',
      conditionalConfigValue: true,
      unavailableImpact: 'Teachers author lesson plans manually; AI draft generation is disabled.'
    },
    {
      targetId: 'central_curriculum',
      targetKind: 'shared_service',
      type: 'conditional',
      versionConstraint: '>=2.0.0',
      conditionDescription: 'Required only when alignToCentralCurriculum is true.',
      conditionalConfigKey: 'alignToCentralCurriculum',
      conditionalConfigValue: true
    },
    {
      targetId: 'feat_teacher_delivery_tracking',
      targetKind: 'feature',
      type: 'optional',
      versionConstraint: '>=1.0.0',
      unavailableImpact: 'Lesson plans remain independently reviewable and approvable without Teacher Delivery Tracking.'
    }
  ],
  requiredDatabaseCapabilities: [
    'production.lesson_note_records',
    'production.lesson_plan_versions',
    'production.lesson_plan_review_events'
  ],
  requiredMigrations: [25, 51],
  requiredStorageCapabilities: ['optional_school_scoped_lesson_attachments'],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: [
    'lesson_plans.read',
    'lesson_plans.manage',
    'lesson_plans.submit',
    'lesson_plans.review',
    'lesson_plans.approve'
  ],
  infrastructureRequirements: ['postgresql_rls'],
  externalIntegrations: [],
  defaultSettings: {
    requirePrincipalOrHodApproval: true,
    allowSelfApprovalOverrideByPrincipal: false,
    maxAttachmentsPerPlan: 5,
    enableAiLessonDrafting: false,
    alignToCentralCurriculum: true,
    enableApprovalNotifications: false
  },
  validateConfiguration: validateLessonPlanningApprovalSettings,
  provisioningInstructions: [
    'Verify PostgreSQL migrations 025 and 051 are applied with Forced RLS on lesson_plan_versions and lesson_plan_review_events.',
    'Grant teacher authoring/submission permissions and principal/HOD approval permissions.',
    'Verify lesson plan creation, version snapshot, and review endpoints respond cleanly.'
  ],
  rollbackInstructions: [
    'Disable lesson planning endpoints for the target school instance while retaining immutable version and approval audit records.'
  ],
  healthChecks: ['GET /api/v1/lesson-plans'],
  acceptanceTests: [
    'server/lessonPlanning/lessonPlanning.test.ts',
    'server/features/sevenFeaturesProvisioningAndIsolation.test.ts'
  ],
  productionReadinessRequirements: [
    'Completely independent from Teacher Delivery Tracking',
    'Immutable version history on every edit and resubmission',
    'Self-approval prevented by default and mandatory rejection reasons enforced'
  ],
  builderVisibility: {
    selectableInSchoolBuilder: true,
    category: 'teaching_operations'
  }
};

// ============================================================================
// FEATURE 7 — TEACHER DELIVERY TRACKING
// ============================================================================
export interface TeacherDeliveryTrackingSettings {
  requireExplicitTeacherCompletionConfirmation: true;
  requireAdminVerificationForOfficialCoverage: boolean;
  strictCurriculumTopicResolution: boolean;
  allowRemedialFlagging: boolean;
  trackWeeklyTimetableSchedule: boolean;
}

export function validateTeacherDeliveryTrackingSettings(
  input: unknown
): FeatureTemplateValidationResult<TeacherDeliveryTrackingSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Teacher delivery tracking settings must be an object.'] };
  if (hasEmbeddedSecrets(input)) {
    return { valid: false, errors: ['Teacher delivery tracking settings must not embed secrets.'] };
  }
  const errors: string[] = [];
  if (input.requireExplicitTeacherCompletionConfirmation !== true) {
    errors.push('requireExplicitTeacherCompletionConfirmation must be true.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      requireExplicitTeacherCompletionConfirmation: true,
      requireAdminVerificationForOfficialCoverage: Boolean(input.requireAdminVerificationForOfficialCoverage),
      strictCurriculumTopicResolution: input.strictCurriculumTopicResolution !== false,
      allowRemedialFlagging: input.allowRemedialFlagging !== false,
      trackWeeklyTimetableSchedule: input.trackWeeklyTimetableSchedule !== false
    }
  };
}

export const TEACHER_DELIVERY_TRACKING_TEMPLATE: ExtendedProvisionableFeatureTemplate<TeacherDeliveryTrackingSettings> = {
  templateId: 'teacher-delivery-tracking',
  templateVersion: '1.0.0',
  featureId: 'feat_teacher_delivery_tracking',
  featureNumber: 7,
  kind: 'feature',
  name: 'Teacher Delivery Tracking',
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  minPlatformVersion: '2.4.0',
  description:
    'Independent teacher subject-class assignments, topic delivery lifecycle tracking (assigned -> received -> opened -> acknowledged -> taught -> completed), explicit completion confirmation, admin verification, coverage progress, and immutable audit history.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: ['feat_lesson_planning_approval', 'feat_academic_analytics', 'adaptive_remedial_engine'],
  conflictsWith: [],
  dependencyEdges: [
    {
      targetId: 'feat_school_administration_identity',
      targetKind: 'feature',
      type: 'mandatory',
      versionConstraint: '>=1.0.0'
    },
    {
      targetId: 'central_curriculum',
      targetKind: 'shared_service',
      type: 'conditional',
      versionConstraint: '>=2.0.0',
      conditionDescription: 'Required when strictCurriculumTopicResolution is enabled.',
      conditionalConfigKey: 'strictCurriculumTopicResolution',
      conditionalConfigValue: true
    },
    {
      targetId: 'feat_lesson_planning_approval',
      targetKind: 'feature',
      type: 'optional',
      versionConstraint: '>=1.0.0',
      unavailableImpact: 'Teacher delivery tracking runs independently without linking approved lesson plans.'
    },
    {
      targetId: 'feat_academic_analytics',
      targetKind: 'feature',
      type: 'optional',
      versionConstraint: '>=1.0.0',
      unavailableImpact: 'Delivery progress remains accessible via /api/v1/teaching/progress without requiring Academic Analytics.'
    }
  ],
  requiredDatabaseCapabilities: [
    'production.teacher_subject_assignments',
    'production.teaching_delivery_records',
    'production.teaching_delivery_audit_logs',
    'production.assessment_scope_authorizations'
  ],
  requiredMigrations: [25],
  requiredStorageCapabilities: [],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: [
    'teaching.assignments.manage',
    'teaching.delivery.read',
    'teaching.delivery.manage',
    'teaching.evidence.read',
    'assessments.scope.authorize'
  ],
  infrastructureRequirements: ['postgresql_rls'],
  externalIntegrations: [],
  defaultSettings: {
    requireExplicitTeacherCompletionConfirmation: true,
    requireAdminVerificationForOfficialCoverage: false,
    strictCurriculumTopicResolution: true,
    allowRemedialFlagging: true,
    trackWeeklyTimetableSchedule: true
  },
  validateConfiguration: validateTeacherDeliveryTrackingSettings,
  provisioningInstructions: [
    'Verify School Administration & Identity (classes & staff) is provisioned.',
    'Verify PostgreSQL migration 025 is applied with Forced RLS on teaching delivery tables.',
    'Verify teaching assignments, delivery transitions, and progress summary endpoints.'
  ],
  rollbackInstructions: [
    'Disable teacher delivery write endpoints while preserving verified taught evidence and audit logs.'
  ],
  healthChecks: ['GET /api/v1/teaching/progress', 'GET /api/v1/teaching/deliveries'],
  acceptanceTests: [
    'server/teachingEvidence/teachingEvidence.test.ts',
    'server/features/sevenFeaturesProvisioningAndIsolation.test.ts'
  ],
  productionReadinessRequirements: [
    'Completely independent from Lesson Planning & Approval and Academic Analytics',
    'Lesson notes alone never count as taught without explicit teacher completion confirmation',
    'Immutable audit trail on every delivery stage transition and correction'
  ],
  builderVisibility: {
    selectableInSchoolBuilder: true,
    category: 'teaching_operations'
  }
};

// ============================================================================
// FEATURE 11 — QUESTION BANK
// ============================================================================
export interface QuestionBankSettings {
  enableAiQuestionGeneration: boolean;
  requireTeacherReviewForAiQuestions: true;
  enforceSchoolSpecificVariationSeed: true;
  allowBulkImport: boolean;
  enableCbtReadOnlyExportContract: boolean;
  supportedQuestionTypes: Array<'objective' | 'theory' | 'practical' | 'short_answer'>;
}

export function validateQuestionBankSettings(
  input: unknown
): FeatureTemplateValidationResult<QuestionBankSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Question Bank settings must be an object.'] };
  if (hasEmbeddedSecrets(input)) {
    return { valid: false, errors: ['Question Bank settings must not embed AI API keys or credentials.'] };
  }
  const errors: string[] = [];
  if (input.requireTeacherReviewForAiQuestions !== true) {
    errors.push('requireTeacherReviewForAiQuestions must be true.');
  }
  if (input.enforceSchoolSpecificVariationSeed !== true) {
    errors.push('enforceSchoolSpecificVariationSeed must be true.');
  }
  const validTypes = ['objective', 'theory', 'practical', 'short_answer'];
  const types = Array.isArray(input.supportedQuestionTypes) ? input.supportedQuestionTypes : [];
  if (types.length === 0 || types.some(t => typeof t !== 'string' || !validTypes.includes(t)) || new Set(types).size !== types.length) {
    errors.push('supportedQuestionTypes must be a unique non-empty list of supported question types.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      enableAiQuestionGeneration: Boolean(input.enableAiQuestionGeneration),
      requireTeacherReviewForAiQuestions: true,
      enforceSchoolSpecificVariationSeed: true,
      allowBulkImport: input.allowBulkImport !== false,
      enableCbtReadOnlyExportContract: Boolean(input.enableCbtReadOnlyExportContract),
      supportedQuestionTypes: types as QuestionBankSettings['supportedQuestionTypes']
    }
  };
}

export const QUESTION_BANK_FEATURE_TEMPLATE: ExtendedProvisionableFeatureTemplate<QuestionBankSettings> = {
  templateId: 'question-bank',
  templateVersion: '1.0.0',
  featureId: 'feat_question_bank',
  featureNumber: 11,
  kind: 'feature',
  name: 'Question Bank',
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  minPlatformVersion: '2.4.0',
  description:
    'School-instance owned curriculum-mapped Question Bank with categories, review/approval workflow, bulk import, assessment blueprints, optional CBT consumer integration, and conditional school-specific AI generation via Central AI Gateway.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: ['secure_cbt_lockdown', 'feat_teacher_delivery_tracking'],
  conflictsWith: [],
  dependencyEdges: [
    {
      targetId: 'feat_school_administration_identity',
      targetKind: 'feature',
      type: 'mandatory',
      versionConstraint: '>=1.0.0'
    },
    {
      targetId: 'central_ai_gateway',
      targetKind: 'shared_service',
      type: 'conditional',
      versionConstraint: '>=2.0.0',
      conditionDescription: 'Mandatory ONLY when enableAiQuestionGeneration is enabled.',
      conditionalConfigKey: 'enableAiQuestionGeneration',
      conditionalConfigValue: true,
      unavailableImpact: 'Manual authoring, bulk import, categorization, review, and blueprints work fully without AI generation.'
    },
    {
      targetId: 'central_curriculum',
      targetKind: 'shared_service',
      type: 'optional',
      versionConstraint: '>=2.0.0',
      unavailableImpact: 'Questions tag against local curriculum references when Central Curriculum is not bound.'
    },
    {
      targetId: 'secure_cbt_lockdown',
      targetKind: 'feature',
      type: 'optional',
      versionConstraint: '>=1.0.0',
      unavailableImpact: 'Question Bank runs independently for paper/classroom assessments without requiring CBT.'
    }
  ],
  requiredDatabaseCapabilities: [
    'production.instance_question_categories',
    'production.instance_question_items',
    'production.instance_assessment_blueprints',
    'production.instance_exam_configurations',
    'production.question_bank_generation_runs',
    'production.question_bank_import_batches'
  ],
  requiredMigrations: [15, 25, 35, 51],
  requiredStorageCapabilities: ['optional_school_scoped_question_diagrams'],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: [
    'question_bank.read',
    'question_bank.manage',
    'question_bank.review',
    'assessments.read',
    'assessments.manage'
  ],
  infrastructureRequirements: ['postgresql_rls'],
  externalIntegrations: [
    {
      integrationId: 'central_ai_gateway_question_generation',
      label: 'Central AI Gateway (Optional AI Question Generation)',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: false,
      requiredEnvVars: ['GEMINI_API_KEY', 'VERTEX_AI_PROJECT'],
      failClosedBehavior: 'Manual authoring, review, bulk import, and blueprints operate without AI credentials; AI generation endpoints fail closed (503) when Central AI Gateway provider credentials are absent.'
    }
  ],
  defaultSettings: {
    enableAiQuestionGeneration: false,
    requireTeacherReviewForAiQuestions: true,
    enforceSchoolSpecificVariationSeed: true,
    allowBulkImport: true,
    enableCbtReadOnlyExportContract: true,
    supportedQuestionTypes: ['objective', 'theory', 'practical']
  },
  validateConfiguration: validateQuestionBankSettings,
  provisioningInstructions: [
    'Verify PostgreSQL migrations 015, 025, 035, and 051 are applied with Forced RLS.',
    'Confirm Question Bank belongs strictly to the school instance boundary (never central shared pool).',
    'If enableAiQuestionGeneration=true, verify Central AI Gateway entitlement is bound to this school instance.'
  ],
  rollbackInstructions: [
    'Disable Question Bank write endpoints while preserving archived/approved items referenced by historical assessments.'
  ],
  healthChecks: ['GET /api/v1/question-bank', 'GET /api/v1/question-bank/categories'],
  acceptanceTests: [
    'server/questionBank/instanceQuestionBank.test.ts',
    'server/features/sevenFeaturesProvisioningAndIsolation.test.ts'
  ],
  productionReadinessRequirements: [
    'School-instance owned with strict Forced RLS tenant isolation',
    'CBT is optional; Question Bank provisions cleanly standalone',
    'AI generation passes school-specific variation seeds via Central AI Gateway without local Gemini keys'
  ],
  builderVisibility: {
    selectableInSchoolBuilder: true,
    category: 'assessments'
  }
};

// ============================================================================
// FEATURE 16 — ACADEMIC ANALYTICS
// ============================================================================
export interface AcademicAnalyticsSettings {
  allowCsvExport: boolean;
  allowJsonExport: boolean;
  enableSnapshotPersistence: boolean;
  enforceRoleScopedVisibility: true;
  discloseUnavailableDataSourcesExplicitly: true;
}

export function validateAcademicAnalyticsSettings(
  input: unknown
): FeatureTemplateValidationResult<AcademicAnalyticsSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Academic analytics settings must be an object.'] };
  if (hasEmbeddedSecrets(input)) {
    return { valid: false, errors: ['Academic analytics settings must not embed secrets.'] };
  }
  const errors: string[] = [];
  if (input.enforceRoleScopedVisibility !== true) {
    errors.push('enforceRoleScopedVisibility must be true.');
  }
  if (input.discloseUnavailableDataSourcesExplicitly !== true) {
    errors.push('discloseUnavailableDataSourcesExplicitly must be true.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      allowCsvExport: input.allowCsvExport !== false,
      allowJsonExport: input.allowJsonExport !== false,
      enableSnapshotPersistence: input.enableSnapshotPersistence !== false,
      enforceRoleScopedVisibility: true,
      discloseUnavailableDataSourcesExplicitly: true
    }
  };
}

export const ACADEMIC_ANALYTICS_FEATURE_TEMPLATE: ExtendedProvisionableFeatureTemplate<AcademicAnalyticsSettings> = {
  templateId: 'academic-analytics',
  templateVersion: '1.0.0',
  featureId: 'feat_academic_analytics',
  featureNumber: 16,
  kind: 'feature',
  name: 'Academic Analytics',
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  minPlatformVersion: '2.4.0',
  description:
    'Real PostgreSQL-backed, tenant-isolated, dependency-aware academic analytics covering enrollment, curriculum coverage, subject/class/teacher summaries, authorized exports, and explicit disclosure of unavailable optional data sources.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: ['feat_student_registration', 'feat_teacher_delivery_tracking', 'feat_question_bank', 'feat_results_processing'],
  conflictsWith: [],
  dependencyEdges: [
    {
      targetId: 'feat_school_administration_identity',
      targetKind: 'feature',
      type: 'mandatory',
      versionConstraint: '>=1.0.0'
    },
    {
      targetId: 'feat_student_registration',
      targetKind: 'feature',
      type: 'optional',
      versionConstraint: '>=1.0.0',
      unavailableImpact: 'Student enrollment breakdown returns zero rows until Student Registration is provisioned.'
    },
    {
      targetId: 'feat_teacher_delivery_tracking',
      targetKind: 'feature',
      type: 'optional',
      versionConstraint: '>=1.0.0',
      unavailableImpact: 'Curriculum coverage and teacher delivery metrics are explicitly disclosed as unavailable.'
    },
    {
      targetId: 'feat_question_bank',
      targetKind: 'feature',
      type: 'optional',
      versionConstraint: '>=1.0.0',
      unavailableImpact: 'Assessment and question bank summary metrics are explicitly disclosed as unavailable.'
    },
    {
      targetId: 'feat_results_processing',
      targetKind: 'feature',
      type: 'optional',
      versionConstraint: '>=1.0.0',
      unavailableImpact: 'Final academic results and term performance trends are explicitly disclosed as unavailable.'
    }
  ],
  requiredDatabaseCapabilities: [
    'production.academic_analytics_snapshots',
    'production.academic_analytics_exports'
  ],
  requiredMigrations: [9, 25, 51],
  requiredStorageCapabilities: [],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: ['analytics.read', 'analytics.export', 'analytics.refresh'],
  infrastructureRequirements: ['postgresql_rls'],
  externalIntegrations: [],
  defaultSettings: {
    allowCsvExport: true,
    allowJsonExport: true,
    enableSnapshotPersistence: true,
    enforceRoleScopedVisibility: true,
    discloseUnavailableDataSourcesExplicitly: true
  },
  validateConfiguration: validateAcademicAnalyticsSettings,
  provisioningInstructions: [
    'Verify PostgreSQL migration 051 is applied with Forced RLS on academic_analytics_snapshots and academic_analytics_exports.',
    'Inspect enabled upstream capabilities for the school instance to configure available vs unavailable analytics slices.',
    'Verify GET /api/v1/analytics/overview returns real database metrics with zero fabricated fixtures.'
  ],
  rollbackInstructions: [
    'Disable analytics endpoints for the school instance while preserving export audit logs.'
  ],
  healthChecks: ['GET /api/v1/analytics/overview'],
  acceptanceTests: [
    'server/analytics/academicAnalytics.test.ts',
    'server/features/sevenFeaturesProvisioningAndIsolation.test.ts'
  ],
  productionReadinessRequirements: [
    '100% real PostgreSQL aggregations with zero hardcoded mock datasets',
    'Explicit disclosure of unavailable slices when optional source modules are absent',
    'Strict role scoping (teachers see assigned classes only; students/parents blocked)'
  ],
  builderVisibility: {
    selectableInSchoolBuilder: true,
    category: 'analytics'
  }
};

// ============================================================================
// FEATURE 30 — CENTRAL AI GATEWAY (SHARED PLATFORM SERVICE)
// ============================================================================
export interface CentralAiGatewayServiceSettings {
  allowedCapabilities: Array<
    | 'LESSON_GENERATION'
    | 'CURRICULUM_CONTENT_GENERATION'
    | 'ASSESSMENT_SUPPORT'
    | 'SCHOOL_QUESTION_BANK_GENERATION'
    | 'SCHOOL_ASSESSMENT_GENERATION'
    | 'SCHOOL_EXAMINATION_GENERATION'
  >;
  allowedModels: Array<'gemini-4-hydrogen' | 'gemini-3.1-flash-lite'>;
  dailyRequestLimit: number;
  monthlyRequestLimit: number;
  rateLimitRpm: number;
  maxConcurrentRequests: number;
  circuitBreakerFailureThreshold: number;
}

export function validateCentralAiGatewayServiceSettings(
  input: unknown
): FeatureTemplateValidationResult<CentralAiGatewayServiceSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Central AI Gateway settings must be an object.'] };
  if (hasEmbeddedSecrets(input)) {
    return { valid: false, errors: ['Central AI Gateway configuration must never embed Gemini API keys or credentials.'] };
  }
  const errors: string[] = [];
  const validCaps = [
    'LESSON_GENERATION',
    'CURRICULUM_CONTENT_GENERATION',
    'ASSESSMENT_SUPPORT',
    'SCHOOL_QUESTION_BANK_GENERATION',
    'SCHOOL_ASSESSMENT_GENERATION',
    'SCHOOL_EXAMINATION_GENERATION'
  ];
  const caps = Array.isArray(input.allowedCapabilities) ? input.allowedCapabilities : [];
  if (caps.length === 0 || caps.some(c => typeof c !== 'string' || !validCaps.includes(c)) || new Set(caps).size !== caps.length) {
    errors.push('allowedCapabilities must be a unique non-empty list of supported AI Gateway capabilities.');
  }
  const validModels = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'];
  const models = Array.isArray(input.allowedModels) ? input.allowedModels : [];
  if (models.length === 0 || models.some(m => typeof m !== 'string' || !validModels.includes(m)) || new Set(models).size !== models.length) {
    errors.push('allowedModels must only include approved non-deprecated Gemini models (gemini-4-hydrogen, gemini-3.1-flash-lite).');
  }
  const daily = Number(input.dailyRequestLimit);
  const monthly = Number(input.monthlyRequestLimit);
  const rpm = Number(input.rateLimitRpm);
  const concurrency = Number(input.maxConcurrentRequests);
  const cbThreshold = Number(input.circuitBreakerFailureThreshold);
  if (!Number.isInteger(daily) || daily < 1 || daily > 100_000) errors.push('dailyRequestLimit must be between 1 and 100000.');
  if (!Number.isInteger(monthly) || monthly < daily || monthly > 3_000_000) errors.push('monthlyRequestLimit must be >= dailyRequestLimit and <= 3000000.');
  if (!Number.isInteger(rpm) || rpm < 1 || rpm > 1000) errors.push('rateLimitRpm must be between 1 and 1000.');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 50) errors.push('maxConcurrentRequests must be between 1 and 50.');
  if (!Number.isInteger(cbThreshold) || cbThreshold < 1 || cbThreshold > 20) errors.push('circuitBreakerFailureThreshold must be between 1 and 20.');

  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      allowedCapabilities: caps as CentralAiGatewayServiceSettings['allowedCapabilities'],
      allowedModels: models as CentralAiGatewayServiceSettings['allowedModels'],
      dailyRequestLimit: daily,
      monthlyRequestLimit: monthly,
      rateLimitRpm: rpm,
      maxConcurrentRequests: concurrency,
      circuitBreakerFailureThreshold: cbThreshold
    }
  };
}

export const CENTRAL_AI_GATEWAY_SERVICE_TEMPLATE: ExtendedProvisionableFeatureTemplate<CentralAiGatewayServiceSettings> = {
  templateId: 'central-ai-gateway',
  templateVersion: '2.0.0',
  featureId: 'central_ai_gateway',
  featureNumber: 30,
  kind: 'shared_service',
  name: 'Central AI Gateway',
  ownership: 'curriculum_server',
  applicationId: 'app_curriculum_server',
  minPlatformVersion: '2.4.0',
  description:
    'Central shared platform service managing server-side Google Gemini integration, school-instance entitlements, model routing, circuit-breaker failover protection, token/request metering, rate limits, and immutable audit logging.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: [],
  conflictsWith: [],
  dependencyEdges: [
    {
      targetId: 'feat_school_administration_identity',
      targetKind: 'feature',
      type: 'mandatory',
      versionConstraint: '>=1.0.0'
    }
  ],
  requiredDatabaseCapabilities: [
    'production.ai_gateway_requests',
    'production.ai_gateway_audit_events',
    'production.tenant_ai_entitlements',
    'production.application_service_entitlements'
  ],
  requiredMigrations: [14, 17, 19, 22, 43, 51],
  requiredStorageCapabilities: [],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: [
    'shared.ai_gateway.discover',
    'shared.ai_gateway.authorize',
    'shared.ai_gateway.health',
    'shared.ai_gateway.consume',
    'ai.gateway.read'
  ],
  infrastructureRequirements: ['postgresql_rls', 'gemini_server_credentials'],
  externalIntegrations: [
    {
      integrationId: 'google_gemini_provider',
      label: 'Google Gemini API / Vertex AI ADC',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: true,
      requiredEnvVars: ['GEMINI_API_KEY', 'VERTEX_AI_PROJECT'],
      failClosedBehavior: 'Shared service discovery, entitlement provisioning, and audit metadata operate in PostgreSQL; live Gemini inference fails closed (503 PROVIDER_UNAVAILABLE) with zero synthetic fallback when provider credentials are missing.'
    }
  ],
  defaultSettings: {
    allowedCapabilities: [
      'LESSON_GENERATION',
      'CURRICULUM_CONTENT_GENERATION',
      'ASSESSMENT_SUPPORT',
      'SCHOOL_QUESTION_BANK_GENERATION'
    ],
    allowedModels: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
    dailyRequestLimit: 500,
    monthlyRequestLimit: 10_000,
    rateLimitRpm: 60,
    maxConcurrentRequests: 5,
    circuitBreakerFailureThreshold: 5
  },
  validateConfiguration: validateCentralAiGatewayServiceSettings,
  provisioningInstructions: [
    'Verify PostgreSQL migrations 014, 017, 019, 022, 043, and 051 are applied.',
    'Issue tenant-scoped shared service entitlement for central_ai_gateway and production.tenant_ai_entitlements row.',
    'Verify /api/v1/shared/ai-gateway/discovery, /authorization, and /health endpoints.',
    'Verify live Gemini credential configuration before enabling production AI inference.'
  ],
  rollbackInstructions: [
    'Revoke tenant_ai_entitlements and application_service_entitlements for central_ai_gateway to immediately block further AI calls.',
    'Preserve immutable AI request usage metering and audit trails.'
  ],
  healthChecks: ['GET /api/v1/shared/ai-gateway/health', 'GET /api/ai/v1/health'],
  acceptanceTests: [
    'server/ai/aiGateway.test.ts',
    'server/sharedServices/centralAiGatewaySharedService.test.ts',
    'server/features/sevenFeaturesProvisioningAndIsolation.test.ts'
  ],
  productionReadinessRequirements: [
    'Registered in CENTRAL_SHARED_SERVICE_REGISTRY with discovery, health, and authorization routes',
    'Server-side Gemini credentials only — zero client or school-instance credential exposure',
    'Circuit breaker, per-school metering, strict tenant isolation, and revocable entitlements'
  ],
  builderVisibility: {
    selectableInSchoolBuilder: true,
    category: 'shared_platform'
  }
};

export const SEVEN_FEATURE_TEMPLATE_REGISTRY: Readonly<
  Record<SevenRemediatedFeatureId, ExtendedProvisionableFeatureTemplate<any>>
> = {
  feat_student_registration: STUDENT_REGISTRATION_FEATURE_TEMPLATE,
  ai_curriculum_advisor: AI_CURRICULUM_ADVISOR_EXTENDED_TEMPLATE,
  feat_lesson_planning_approval: LESSON_PLANNING_APPROVAL_TEMPLATE,
  feat_teacher_delivery_tracking: TEACHER_DELIVERY_TRACKING_TEMPLATE,
  feat_question_bank: QUESTION_BANK_FEATURE_TEMPLATE,
  feat_academic_analytics: ACADEMIC_ANALYTICS_FEATURE_TEMPLATE,
  central_ai_gateway: CENTRAL_AI_GATEWAY_SERVICE_TEMPLATE
};

export const ALL_SEVEN_FEATURE_TEMPLATES: readonly ExtendedProvisionableFeatureTemplate<any>[] = [
  STUDENT_REGISTRATION_FEATURE_TEMPLATE,
  AI_CURRICULUM_ADVISOR_EXTENDED_TEMPLATE,
  LESSON_PLANNING_APPROVAL_TEMPLATE,
  TEACHER_DELIVERY_TRACKING_TEMPLATE,
  QUESTION_BANK_FEATURE_TEMPLATE,
  ACADEMIC_ANALYTICS_FEATURE_TEMPLATE,
  CENTRAL_AI_GATEWAY_SERVICE_TEMPLATE
];

export function getSevenFeatureTemplate(
  featureId: string
): ExtendedProvisionableFeatureTemplate<any> | undefined {
  return (SEVEN_FEATURE_TEMPLATE_REGISTRY as Record<string, ExtendedProvisionableFeatureTemplate<any>>)[featureId];
}

export function validateSevenFeatureConfiguration(
  featureId: string,
  settings: unknown
): FeatureTemplateValidationResult<Record<string, unknown>> {
  const template = getSevenFeatureTemplate(featureId);
  if (!template) {
    return { valid: false, errors: [`No provisionable template found for '${featureId}'.`] };
  }
  return template.validateConfiguration(settings);
}
