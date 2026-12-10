import type { AdaptiveRemedialConfigSettings } from '../../packages/shared-types/src/reusableFeatures';

export const ADAPTIVE_REMEDIAL_FEATURE_TEMPLATE = {
  templateId: 'adaptive-remedial-engine',
  templateVersion: '1.0.0',
  featureId: 'adaptive_remedial_engine',
  applicationId: 'app_curriculum_flow',
  status: 'published',
  provisionable: true,
  independentFromCbt: true,
  defaultSettings: {
    masteryThresholdPercent: 70,
    maxAttemptsBeforeEscalation: 3,
    requireTeacherInterventionApproval: true,
    enableAiInterventionDrafts: true,
    reassessmentCooldownHours: 12,
    allowMasteryOverrideWithAudit: true
  } satisfies AdaptiveRemedialConfigSettings,
  provisioningRequirements: [
    'tenant_isolated_remedial_evidence_and_gap_storage',
    'teacher_approved_remedial_intervention_workflow',
    'mastery_gated_progression_and_audited_override',
    'optional_central_ai_gateway_remedial_drafting',
    'independent_from_secure_cbt_lockdown'
  ]
} as const;

export function validateAdaptiveRemedialSettings(
  input: unknown
): { valid: boolean; errors: string[]; settings?: AdaptiveRemedialConfigSettings } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, errors: ['Adaptive remedial settings must be an object.'] };
  }
  const value = input as Record<string, unknown>;
  const errors: string[] = [];
  const allowed = [
    'masteryThresholdPercent',
    'maxAttemptsBeforeEscalation',
    'requireTeacherInterventionApproval',
    'enableAiInterventionDrafts',
    'reassessmentCooldownHours',
    'allowMasteryOverrideWithAudit'
  ];
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    errors.push('Adaptive remedial settings contain unsupported fields.');
  }
  if (typeof value.masteryThresholdPercent !== 'number' || value.masteryThresholdPercent < 40 || value.masteryThresholdPercent > 100) {
    errors.push('Mastery threshold must be between 40 and 100 percent.');
  }
  if (!Number.isInteger(value.maxAttemptsBeforeEscalation) || (value.maxAttemptsBeforeEscalation as number) < 1 || (value.maxAttemptsBeforeEscalation as number) > 10) {
    errors.push('Max attempts before escalation must be an integer between 1 and 10.');
  }
  if (value.requireTeacherInterventionApproval !== true) {
    errors.push('Teacher approval is mandatory before publishing AI-drafted remedial interventions.');
  }
  if (typeof value.enableAiInterventionDrafts !== 'boolean') {
    errors.push('enableAiInterventionDrafts must be a boolean.');
  }
  if (!Number.isInteger(value.reassessmentCooldownHours) || (value.reassessmentCooldownHours as number) < 0 || (value.reassessmentCooldownHours as number) > 168) {
    errors.push('Reassessment cooldown hours must be an integer between 0 and 168.');
  }
  if (typeof value.allowMasteryOverrideWithAudit !== 'boolean') {
    errors.push('allowMasteryOverrideWithAudit must be a boolean.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      masteryThresholdPercent: value.masteryThresholdPercent as number,
      maxAttemptsBeforeEscalation: value.maxAttemptsBeforeEscalation as number,
      requireTeacherInterventionApproval: true,
      enableAiInterventionDrafts: value.enableAiInterventionDrafts as boolean,
      reassessmentCooldownHours: value.reassessmentCooldownHours as number,
      allowMasteryOverrideWithAudit: value.allowMasteryOverrideWithAudit as boolean
    }
  };
}
