import type { SecureCbtLockdownConfigSettings } from '../../packages/shared-types/src/reusableFeatures';

export const SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE = {
  templateId: 'secure-cbt-lockdown',
  templateVersion: '1.0.0',
  featureId: 'secure_cbt_lockdown',
  applicationId: 'app_curriculum_flow',
  status: 'published',
  provisionable: true,
  independentFromRemedial: true,
  defaultSettings: {
    enforceFullscreenKiosk: true,
    maxFocusViolationsBeforeFlag: 2,
    maxFocusViolationsBeforeTerminate: 5,
    heartbeatIntervalSeconds: 15,
    autosaveIntervalSeconds: 20,
    graceSubmitWindowSeconds: 60,
    requireDualReleaseApproval: true,
    managedKioskRequiredForHighStakes: true
  } satisfies SecureCbtLockdownConfigSettings,
  honestSecurityDisclosure:
    'Browser JavaScript telemetry detects tab switches, blur events, fullscreen exits, and clipboard attempts inside browser sessions, but OS-level process blocking requires a managed kiosk profile (Safe Exam Browser / ChromeOS Kiosk / MDM).',
  provisioningRequirements: [
    'hmac_signed_single_active_candidate_session',
    'server_authoritative_exam_timer_and_deadline_enforcement',
    'idempotent_autosave_submission_and_disconnect_recovery',
    'dual_role_exam_release_and_result_publication_governance',
    'tamper_evident_lockdown_incident_and_invigilator_audit_trail',
    'independent_from_adaptive_remedial_engine'
  ]
} as const;

export function validateSecureCbtLockdownSettings(
  input: unknown
): { valid: boolean; errors: string[]; settings?: SecureCbtLockdownConfigSettings } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, errors: ['Secure CBT Lockdown settings must be an object.'] };
  }
  const value = input as Record<string, unknown>;
  const errors: string[] = [];
  const allowed = [
    'enforceFullscreenKiosk',
    'maxFocusViolationsBeforeFlag',
    'maxFocusViolationsBeforeTerminate',
    'heartbeatIntervalSeconds',
    'autosaveIntervalSeconds',
    'graceSubmitWindowSeconds',
    'requireDualReleaseApproval',
    'managedKioskRequiredForHighStakes'
  ];
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    errors.push('Secure CBT Lockdown settings contain unsupported fields.');
  }
  for (const boolKey of ['enforceFullscreenKiosk', 'requireDualReleaseApproval', 'managedKioskRequiredForHighStakes']) {
    if (typeof value[boolKey] !== 'boolean') {
      errors.push(`${boolKey} must be a boolean.`);
    }
  }
  if (!Number.isInteger(value.maxFocusViolationsBeforeFlag) || (value.maxFocusViolationsBeforeFlag as number) < 1 || (value.maxFocusViolationsBeforeFlag as number) > 20) {
    errors.push('maxFocusViolationsBeforeFlag must be an integer between 1 and 20.');
  }
  if (!Number.isInteger(value.maxFocusViolationsBeforeTerminate) || (value.maxFocusViolationsBeforeTerminate as number) < 2 || (value.maxFocusViolationsBeforeTerminate as number) > 50) {
    errors.push('maxFocusViolationsBeforeTerminate must be an integer between 2 and 50.');
  }
  if (
    typeof value.maxFocusViolationsBeforeFlag === 'number' &&
    typeof value.maxFocusViolationsBeforeTerminate === 'number' &&
    value.maxFocusViolationsBeforeTerminate <= value.maxFocusViolationsBeforeFlag
  ) {
    errors.push('Termination violation threshold must be strictly greater than flag threshold.');
  }
  if (!Number.isInteger(value.heartbeatIntervalSeconds) || (value.heartbeatIntervalSeconds as number) < 5 || (value.heartbeatIntervalSeconds as number) > 120) {
    errors.push('heartbeatIntervalSeconds must be an integer between 5 and 120.');
  }
  if (!Number.isInteger(value.autosaveIntervalSeconds) || (value.autosaveIntervalSeconds as number) < 5 || (value.autosaveIntervalSeconds as number) > 120) {
    errors.push('autosaveIntervalSeconds must be an integer between 5 and 120.');
  }
  if (!Number.isInteger(value.graceSubmitWindowSeconds) || (value.graceSubmitWindowSeconds as number) < 0 || (value.graceSubmitWindowSeconds as number) > 600) {
    errors.push('graceSubmitWindowSeconds must be an integer between 0 and 600.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      enforceFullscreenKiosk: value.enforceFullscreenKiosk as boolean,
      maxFocusViolationsBeforeFlag: value.maxFocusViolationsBeforeFlag as number,
      maxFocusViolationsBeforeTerminate: value.maxFocusViolationsBeforeTerminate as number,
      heartbeatIntervalSeconds: value.heartbeatIntervalSeconds as number,
      autosaveIntervalSeconds: value.autosaveIntervalSeconds as number,
      graceSubmitWindowSeconds: value.graceSubmitWindowSeconds as number,
      requireDualReleaseApproval: value.requireDualReleaseApproval as boolean,
      managedKioskRequiredForHighStakes: value.managedKioskRequiredForHighStakes as boolean
    }
  };
}
