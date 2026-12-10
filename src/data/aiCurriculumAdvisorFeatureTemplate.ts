import type { AiCurriculumAdvisorConfigSettings } from '../../packages/shared-types/src/reusableFeatures';

export const AI_CURRICULUM_ADVISOR_FEATURE_TEMPLATE = {
  templateId: 'ai-curriculum-advisor',
  templateVersion: '1.0.0',
  featureId: 'ai_curriculum_advisor',
  applicationId: 'app_curriculum_flow',
  status: 'published',
  provisionable: true,
  defaultSettings: {
    curriculumStandard: 'NERDC',
    defaultModelTier: 'standard',
    monthlyTokenBudget: 1000000,
    softCapPercent: 85,
    requireTeacherReviewForLessonDrafts: true,
    enableStudentPolicyTutor: true,
    requireParentConsentForMinorTutoring: true
  } satisfies AiCurriculumAdvisorConfigSettings,
  provisioningRequirements: [
    'central_ai_gateway_server_side_execution_no_client_keys',
    'tenant_token_quota_and_soft_cap_governance',
    'school_ai_policy_and_student_tutor_consent_enforcement',
    'teacher_review_gate_on_curriculum_outputs',
    'platform_ai_admin_provider_health_and_cost_metering'
  ]
} as const;

const ALLOWED_STANDARDS = new Set(['NERDC', 'WAEC', 'NECO', 'CAMBRIDGE', 'CUSTOM']);
const ALLOWED_TIERS = new Set(['fast', 'standard', 'reasoning']);

export function validateAiCurriculumAdvisorSettings(
  input: unknown
): { valid: boolean; errors: string[]; settings?: AiCurriculumAdvisorConfigSettings } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, errors: ['AI Curriculum Advisor settings must be an object.'] };
  }
  const value = input as Record<string, unknown>;
  const errors: string[] = [];
  const allowed = [
    'curriculumStandard',
    'defaultModelTier',
    'monthlyTokenBudget',
    'softCapPercent',
    'requireTeacherReviewForLessonDrafts',
    'enableStudentPolicyTutor',
    'requireParentConsentForMinorTutoring'
  ];
  if (Object.keys(value).some(key => !allowed.includes(key) || /apiKey|secret|token_secret/i.test(key))) {
    errors.push('AI Curriculum Advisor settings contain unsupported fields or forbidden credential keys.');
  }
  if (typeof value.curriculumStandard !== 'string' || !ALLOWED_STANDARDS.has(value.curriculumStandard)) {
    errors.push('Curriculum standard must be one of NERDC, WAEC, NECO, CAMBRIDGE, or CUSTOM.');
  }
  if (typeof value.defaultModelTier !== 'string' || !ALLOWED_TIERS.has(value.defaultModelTier)) {
    errors.push('Default model tier must be fast, standard, or reasoning.');
  }
  if (!Number.isInteger(value.monthlyTokenBudget) || (value.monthlyTokenBudget as number) < 10000 || (value.monthlyTokenBudget as number) > 100000000) {
    errors.push('Monthly token budget must be an integer between 10,000 and 100,000,000.');
  }
  if (typeof value.softCapPercent !== 'number' || value.softCapPercent < 50 || value.softCapPercent > 99) {
    errors.push('Soft cap percent must be between 50 and 99.');
  }
  for (const flag of ['requireTeacherReviewForLessonDrafts', 'enableStudentPolicyTutor', 'requireParentConsentForMinorTutoring']) {
    if (typeof value[flag] !== 'boolean') {
      errors.push(`${flag} must be a boolean.`);
    }
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      curriculumStandard: value.curriculumStandard as AiCurriculumAdvisorConfigSettings['curriculumStandard'],
      defaultModelTier: value.defaultModelTier as AiCurriculumAdvisorConfigSettings['defaultModelTier'],
      monthlyTokenBudget: value.monthlyTokenBudget as number,
      softCapPercent: value.softCapPercent as number,
      requireTeacherReviewForLessonDrafts: value.requireTeacherReviewForLessonDrafts as boolean,
      enableStudentPolicyTutor: value.enableStudentPolicyTutor as boolean,
      requireParentConsentForMinorTutoring: value.requireParentConsentForMinorTutoring as boolean
    }
  };
}
