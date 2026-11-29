import type { ParentWardSecurityHubConfigSettings } from '../../packages/shared-types/src/reusableFeatures';

export const PARENT_WARD_SECURITY_HUB_FEATURE_TEMPLATE = {
  templateId: 'parent-ward-security-hub',
  templateVersion: '1.0.0',
  featureId: 'parent_ward_security_hub',
  applicationId: 'app_curriculum_flow',
  status: 'published',
  provisionable: true,
  defaultSettings: {
    requireVerifiedGuardianBinding: true,
    requirePickupPin: true,
    defaultPassTtlMinutes: 30,
    maxPassUses: 1,
    enableEmergencyReleaseOverride: true,
    dispatchSecurityAlertsViaCmag: true,
    defaultGuardianPermissions: {
      viewAcademics: true,
      viewAttendance: true,
      viewBehavior: true,
      viewMedicalSummary: true,
      viewFinanceAndReceipts: true,
      receiveCommunications: true,
      manageConsent: true,
      authorizePickup: true
    }
  } satisfies ParentWardSecurityHubConfigSettings,
  provisioningRequirements: [
    'authenticated_iam_user_to_verified_guardian_identity_binding',
    'per_ward_9_permission_enforcement_against_idor',
    'server_signed_cryptographic_short_lived_pickup_qr_and_scrypt_pin',
    'atomic_single_use_gate_verification_and_emergency_override_audit',
    'cmag_security_alert_integration_when_messaging_enabled'
  ]
} as const;

export function validateParentWardSecurityHubSettings(
  input: unknown
): { valid: boolean; errors: string[]; settings?: ParentWardSecurityHubConfigSettings } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, errors: ['Parent-Ward Security Hub settings must be an object.'] };
  }
  const value = input as Record<string, unknown>;
  const errors: string[] = [];
  const allowed = [
    'requireVerifiedGuardianBinding',
    'requirePickupPin',
    'defaultPassTtlMinutes',
    'maxPassUses',
    'enableEmergencyReleaseOverride',
    'dispatchSecurityAlertsViaCmag',
    'defaultGuardianPermissions'
  ];
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    errors.push('Parent-Ward Security Hub settings contain unsupported fields.');
  }
  if (value.requireVerifiedGuardianBinding !== true) {
    errors.push('Verified guardian identity binding cannot be disabled.');
  }
  for (const boolKey of ['requirePickupPin', 'enableEmergencyReleaseOverride', 'dispatchSecurityAlertsViaCmag']) {
    if (typeof value[boolKey] !== 'boolean') {
      errors.push(`${boolKey} must be a boolean.`);
    }
  }
  if (!Number.isInteger(value.defaultPassTtlMinutes) || (value.defaultPassTtlMinutes as number) < 5 || (value.defaultPassTtlMinutes as number) > 240) {
    errors.push('defaultPassTtlMinutes must be an integer between 5 and 240.');
  }
  if (!Number.isInteger(value.maxPassUses) || (value.maxPassUses as number) < 1 || (value.maxPassUses as number) > 5) {
    errors.push('maxPassUses must be an integer between 1 and 5.');
  }
  const perms = value.defaultGuardianPermissions as Record<string, unknown> | undefined;
  const permKeys = [
    'viewAcademics',
    'viewAttendance',
    'viewBehavior',
    'viewMedicalSummary',
    'viewFinanceAndReceipts',
    'receiveCommunications',
    'manageConsent',
    'authorizePickup'
  ];
  if (!perms || typeof perms !== 'object' || Array.isArray(perms) ||
      permKeys.some(k => typeof perms[k] !== 'boolean') ||
      Object.keys(perms).some(k => !permKeys.includes(k))) {
    errors.push('defaultGuardianPermissions must specify boolean flags for all 8 guardian permission categories.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      requireVerifiedGuardianBinding: true,
      requirePickupPin: value.requirePickupPin as boolean,
      defaultPassTtlMinutes: value.defaultPassTtlMinutes as number,
      maxPassUses: value.maxPassUses as number,
      enableEmergencyReleaseOverride: value.enableEmergencyReleaseOverride as boolean,
      dispatchSecurityAlertsViaCmag: value.dispatchSecurityAlertsViaCmag as boolean,
      defaultGuardianPermissions: {
        viewAcademics: perms!.viewAcademics as boolean,
        viewAttendance: perms!.viewAttendance as boolean,
        viewBehavior: perms!.viewBehavior as boolean,
        viewMedicalSummary: perms!.viewMedicalSummary as boolean,
        viewFinanceAndReceipts: perms!.viewFinanceAndReceipts as boolean,
        receiveCommunications: perms!.receiveCommunications as boolean,
        manageConsent: perms!.manageConsent as boolean,
        authorizePickup: perms!.authorizePickup as boolean
      }
    }
  };
}
