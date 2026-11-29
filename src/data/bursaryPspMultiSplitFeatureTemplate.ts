import type { BursaryPspMultiSplitConfigSettings } from '../../packages/shared-types/src/reusableFeatures';

export const BURSARY_PSP_MULTI_SPLIT_FEATURE_TEMPLATE = {
  templateId: 'bursary-psp-multi-split',
  templateVersion: '1.0.0',
  featureId: 'bursary_psp_multi_split',
  applicationId: 'app_curriculum_flow',
  status: 'published',
  provisionable: true,
  supportedProviders: ['paystack', 'flutterwave', 'opay'] as const,
  providerSplitCapabilities: {
    paystack: { externalMultiSplitSupported: true, mode: 'paystack_split_subaccounts' },
    flutterwave: { externalMultiSplitSupported: true, mode: 'flutterwave_subaccounts_array' },
    opay: {
      externalMultiSplitSupported: false,
      mode: 'internal_ledger_split_with_recipient_disbursement',
      disclosure: 'OPay gateway checkout captures standard settlement; multi-beneficiary payout requires downstream recipient transfer or Paystack/Flutterwave split.'
    }
  },
  defaultSettings: {
    currency: 'NGN',
    enabledProviders: ['paystack', 'flutterwave'],
    proprietorApprovalRequired: true,
    requireBalancedDoubleEntry: true,
    requireExternalPspSplitForMultiBeneficiary: true,
    allowInstallmentPlans: true,
    allowPartialPayments: true
  } satisfies BursaryPspMultiSplitConfigSettings,
  provisioningRequirements: [
    'approved_fee_schedules_waivers_and_student_invoices',
    'verified_settlement_accounts_with_proprietor_maker_checker',
    'mathematical_100_percent_multi_beneficiary_split_invariants',
    'hmac_verified_idempotent_psp_webhooks_and_dead_letter_queue',
    'immutable_balanced_double_entry_general_ledger',
    'settlement_reconciliation_refunds_and_verifiable_receipts'
  ]
} as const;

const ALLOWED_CURRENCIES = new Set(['NGN', 'GHS', 'KES', 'USD']);
const ALLOWED_PROVIDERS = new Set(['paystack', 'flutterwave', 'opay']);

export function validateBursaryPspMultiSplitSettings(
  input: unknown
): { valid: boolean; errors: string[]; settings?: BursaryPspMultiSplitConfigSettings } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, errors: ['Bursary PSP Multi-Split settings must be an object.'] };
  }
  const value = input as Record<string, unknown>;
  const errors: string[] = [];
  const allowed = [
    'currency',
    'enabledProviders',
    'proprietorApprovalRequired',
    'requireBalancedDoubleEntry',
    'requireExternalPspSplitForMultiBeneficiary',
    'allowInstallmentPlans',
    'allowPartialPayments'
  ];
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    errors.push('Bursary PSP settings contain unsupported fields; bank credentials and provider secrets are not permitted in feature config.');
  }
  if (typeof value.currency !== 'string' || !ALLOWED_CURRENCIES.has(value.currency)) {
    errors.push('Currency must be one of NGN, GHS, KES, or USD.');
  }
  if (
    !Array.isArray(value.enabledProviders) ||
    value.enabledProviders.length === 0 ||
    value.enabledProviders.some(p => typeof p !== 'string' || !ALLOWED_PROVIDERS.has(p)) ||
    new Set(value.enabledProviders).size !== value.enabledProviders.length
  ) {
    errors.push('enabledProviders must be a non-empty unique array of paystack, flutterwave, or opay.');
  }
  if (value.proprietorApprovalRequired !== true) {
    errors.push('Proprietor approval is mandatory for bursary settlement accounts and split rules.');
  }
  if (value.requireBalancedDoubleEntry !== true) {
    errors.push('Balanced double-entry ledger invariant cannot be disabled.');
  }
  for (const boolKey of ['requireExternalPspSplitForMultiBeneficiary', 'allowInstallmentPlans', 'allowPartialPayments']) {
    if (typeof value[boolKey] !== 'boolean') {
      errors.push(`${boolKey} must be a boolean.`);
    }
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      currency: value.currency as BursaryPspMultiSplitConfigSettings['currency'],
      enabledProviders: [...(value.enabledProviders as BursaryPspMultiSplitConfigSettings['enabledProviders'])],
      proprietorApprovalRequired: true,
      requireBalancedDoubleEntry: true,
      requireExternalPspSplitForMultiBeneficiary: value.requireExternalPspSplitForMultiBeneficiary as boolean,
      allowInstallmentPlans: value.allowInstallmentPlans as boolean,
      allowPartialPayments: value.allowPartialPayments as boolean
    }
  };
}
