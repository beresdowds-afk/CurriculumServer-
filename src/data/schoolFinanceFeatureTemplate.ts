/**
 * @deprecated RETIRED LEGACY F11 TEMPLATE — DO NOT SELECT OR PROVISION INDEPENDENTLY.
 *
 * Legacy F11 (`feat_bursary_billing` / `school-finance@0.1.0`) has been formally
 * retired and consolidated into canonical F20 — School Finance (`school_finance`,
 * template `school-finance-v1@2.1.0`) in `src/data/remediatedFeatureTemplates.ts`.
 *
 * This module is retained strictly for historical audit/reference and controlled
 * legacy migration compatibility; `provisionable` is permanently `false` and
 * `status` is `'deprecated'`.
 */

const ALLOWED_PROVIDERS = ['paystack', 'flutterwave', 'opay', 'interswitch'] as const;
const ALLOWED_CAPABILITIES = ['fee_collection', 'invoicing', 'accounting', 'payroll', 'reporting'] as const;
const ALLOWED_KEYS = new Set(['requestedProviders', 'requestedCapabilities', 'proprietorApprovalRequired']);

export interface RetiredLegacySchoolFinanceIntentSettings {
  requestedProviders: string[];
  requestedCapabilities: string[];
  proprietorApprovalRequired: true;
}

export function validateSchoolFinanceTemplateSettings(input: unknown): {
  valid: boolean;
  errors: string[];
  settings?: RetiredLegacySchoolFinanceIntentSettings;
} {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, errors: ['School finance settings must be an object.'] };
  }
  const obj = input as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) {
      errors.push(`Unsupported or prohibited setting key '${key}' (bank details and raw PSP credentials are prohibited in template settings).`);
    }
  }
  if (obj.proprietorApprovalRequired !== true) {
    errors.push('proprietorApprovalRequired must be true.');
  }
  const providers = obj.requestedProviders;
  if (!Array.isArray(providers) || providers.length === 0) {
    errors.push('requestedProviders must be a non-empty array.');
  } else {
    const seen = new Set<string>();
    for (const p of providers) {
      if (typeof p !== 'string' || !(ALLOWED_PROVIDERS as readonly string[]).includes(p)) {
        errors.push('Unsupported payment provider requested.');
      } else if (seen.has(p)) {
        errors.push(`Duplicate payment provider '${p}'.`);
      } else {
        seen.add(p);
      }
    }
  }
  const capabilities = obj.requestedCapabilities;
  if (!Array.isArray(capabilities) || capabilities.length === 0) {
    errors.push('requestedCapabilities must be a non-empty array.');
  } else {
    const seen = new Set<string>();
    for (const c of capabilities) {
      if (typeof c !== 'string' || !(ALLOWED_CAPABILITIES as readonly string[]).includes(c)) {
        errors.push('Unsupported finance capability requested.');
      } else if (seen.has(c)) {
        errors.push(`Duplicate finance capability '${c}'.`);
      } else {
        seen.add(c);
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors: [...new Set(errors)] };
  }
  return {
    valid: true,
    errors: [],
    settings: {
      requestedProviders: providers as string[],
      requestedCapabilities: capabilities as string[],
      proprietorApprovalRequired: true
    }
  };
}

export const SCHOOL_FINANCE_FEATURE_TEMPLATE = {
  templateId: 'school-finance',
  templateVersion: '0.1.0',
  applicationId: 'app_curriculum_flow',
  featureId: 'feat_bursary_billing',
  status: 'deprecated' as const,
  provisionable: false as const,
  retired: true as const,
  retiredReplacedBy: {
    code: 'F20' as const,
    featureId: 'school_finance' as const,
    templateId: 'school-finance-v1' as const,
    templateVersion: '2.1.0' as const
  },
  settlementAccountApproval: {
    proposalRole: 'principal',
    approvalRole: 'proprietor',
    proprietorApprovalRequired: true,
    providerVerificationRequired: true
  },
  title: 'RETIRED Legacy F11 School Finance Draft Template (Replaced by F20 school-finance-v1@2.1.0)',
  summary:
    'Retired legacy F11 draft template. All active School Finance provisioning MUST use canonical F20 (school_finance, template school-finance-v1@2.1.0).',
  dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'] as const,
  billingBoundary:
    'School finance records belong strictly to the school tenant and remain permanently separate from Curriculum Server platform billing (billing.*).'
} as const;
