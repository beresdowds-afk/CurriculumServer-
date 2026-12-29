import type {
  SchoolPaymentCatalogProvider,
  SchoolPaymentProvider
} from '../../packages/shared-types/src/apiContracts';
import type {
  MaskedCredentialFieldPreview,
  PaymentProviderEnvironment,
  SchoolPaymentProviderCapabilityDeclaration
} from '../../packages/shared-types/src/schoolPaymentCredentials';

export const SUPPORTED_SCHOOL_PAYMENT_PROVIDERS: readonly SchoolPaymentProvider[] = Object.freeze([
  'paystack',
  'flutterwave',
  'opay',
  'interswitch',
  'bank_transfer'
]);

export const UNIMPLEMENTED_SCHOOL_PAYMENT_CATALOG_PROVIDERS: readonly Exclude<
  SchoolPaymentCatalogProvider,
  SchoolPaymentProvider
>[] = Object.freeze(['monnify', 'remita', 'stripe', 'paypal']);

export const ALL_SCHOOL_PAYMENT_CATALOG_PROVIDERS: readonly SchoolPaymentCatalogProvider[] = Object.freeze([
  ...SUPPORTED_SCHOOL_PAYMENT_PROVIDERS,
  ...UNIMPLEMENTED_SCHOOL_PAYMENT_CATALOG_PROVIDERS
]);

const LOCAL_ONLY_CONTROL_NOTICE =
  'Suspending, revoking, or disconnecting stops credential use locally in SCME (and disables Secret Manager versions when brokered via Google Secret Manager) and blocks Curriculum Server runtime workloads immediately. Provider-side key revocation is not performed automatically; revoke or rotate keys in your payment provider dashboard as well.';

export const SCHOOL_PAYMENT_PROVIDER_CATALOG: Readonly<
  Record<SchoolPaymentProvider, SchoolPaymentProviderCapabilityDeclaration>
> = Object.freeze({
  paystack: {
    provider: 'paystack',
    displayName: 'Paystack',
    adapterImplemented: true,
    supportedEnvironments: ['sandbox', 'live'],
    supportsSandboxValidation: true,
    supportsLivePaymentInitiation: true,
    supportsAutomatedConnectionVerification: true,
    supportsTransactionVerification: true,
    supportsSettlementVerification: true,
    supportsReconciliation: true,
    supportsRefunds: false,
    supportsWebhookSignatureVerification: true,
    supportsProviderSideSuspension: false,
    supportsProviderSideRevocation: false,
    localControlNotice: LOCAL_ONLY_CONTROL_NOTICE,
    readinessNotice:
      'Runtime adapter implemented for HTTPS health check, payment initiation, transaction/settlement verification, reconciliation, and HMAC-SHA512 webhook verification. Automated refunds are not implemented in the runtime adapter.',
    verificationMethodDescription:
      'Verifies API credentials against Paystack over HTTPS using the school secret key (test key for sandbox, live key for production).',
    fields: [
      {
        key: 'publicKey',
        label: 'Public key',
        isSecret: false,
        required: false,
        placeholder: 'pk_test_... or pk_live_...',
        helpText: 'Paystack public key for checkout initialization (optional if only backend verification is used).',
        formatHint: 'Starts with pk_test_ (sandbox) or pk_live_ (live)'
      },
      {
        key: 'secretKey',
        label: 'Secret key',
        isSecret: true,
        required: true,
        placeholder: 'sk_test_... or sk_live_...',
        helpText: 'Paystack secret API key. Governed by SCME and stored via Google Secret Manager or Cloud KMS envelope encryption.',
        formatHint: 'Starts with sk_test_ (sandbox) or sk_live_ (live)'
      },
      {
        key: 'subaccountCode',
        label: 'Subaccount code (optional)',
        isSecret: false,
        required: false,
        placeholder: 'ACCT_xxxxxxxxx',
        helpText: 'Optional Paystack subaccount identifier for school settlement routing.'
      }
    ],
    webhookSecretField: {
      key: 'webhookSecret',
      label: 'Webhook signing secret (optional)',
      isSecret: true,
      required: false,
      placeholder: 'Separate webhook signing secret',
      helpText: 'Stored independently under SCME governance for HMAC-SHA512 x-paystack-signature verification.'
    }
  },
  flutterwave: {
    provider: 'flutterwave',
    displayName: 'Flutterwave',
    adapterImplemented: true,
    supportedEnvironments: ['sandbox', 'live'],
    supportsSandboxValidation: true,
    supportsLivePaymentInitiation: true,
    supportsAutomatedConnectionVerification: true,
    supportsTransactionVerification: true,
    supportsSettlementVerification: true,
    supportsReconciliation: true,
    supportsRefunds: false,
    supportsWebhookSignatureVerification: true,
    supportsProviderSideSuspension: false,
    supportsProviderSideRevocation: false,
    localControlNotice: LOCAL_ONLY_CONTROL_NOTICE,
    readinessNotice:
      'Runtime adapter implemented for HTTPS health check, payment initiation, transaction/settlement verification, reconciliation, and verif-hash webhook verification. Automated refunds are not implemented in the runtime adapter.',
    verificationMethodDescription:
      'Verifies API credentials against Flutterwave over HTTPS using the school secret key (test key for sandbox, live key for production).',
    fields: [
      {
        key: 'publicKey',
        label: 'Public key',
        isSecret: false,
        required: false,
        placeholder: 'FLWPUBK_TEST-... or FLWPUBK-...',
        helpText: 'Flutterwave public key for checkout.',
        formatHint: 'Starts with FLWPUBK_TEST- (sandbox) or FLWPUBK- (live)'
      },
      {
        key: 'secretKey',
        label: 'Secret key',
        isSecret: true,
        required: true,
        placeholder: 'FLWSECK_TEST-... or FLWSECK-...',
        helpText: 'Flutterwave secret API key. Governed by SCME and stored via Google Secret Manager or Cloud KMS envelope encryption.',
        formatHint: 'Starts with FLWSECK_TEST- (sandbox) or FLWSECK- (live)'
      },
      {
        key: 'encryptionKey',
        label: 'Encryption key (optional)',
        isSecret: true,
        required: false,
        placeholder: 'FLWSECK_TEST... / encryption key',
        helpText: 'Optional Flutterwave payload encryption key.'
      },
      {
        key: 'subaccountId',
        label: 'Subaccount ID (optional)',
        isSecret: false,
        required: false,
        placeholder: 'RS_xxxxxxxxx',
        helpText: 'Optional Flutterwave subaccount identifier.'
      }
    ],
    webhookSecretField: {
      key: 'webhookSecret',
      label: 'Webhook secret hash (verif-hash, optional)',
      isSecret: true,
      required: false,
      placeholder: 'Configured Flutterwave secret hash',
      helpText: 'Stored independently under SCME governance to verify the verif-hash webhook header.'
    }
  },
  opay: {
    provider: 'opay',
    displayName: 'OPay',
    adapterImplemented: true,
    supportedEnvironments: ['sandbox', 'live'],
    supportsSandboxValidation: true,
    supportsLivePaymentInitiation: true,
    supportsAutomatedConnectionVerification: true,
    supportsTransactionVerification: true,
    supportsSettlementVerification: false,
    supportsReconciliation: true,
    supportsRefunds: false,
    supportsWebhookSignatureVerification: true,
    supportsProviderSideSuspension: false,
    supportsProviderSideRevocation: false,
    localControlNotice: LOCAL_ONLY_CONTROL_NOTICE,
    readinessNotice:
      'Runtime adapter implemented for HTTPS health check, transaction verification, reconciliation, and HMAC-SHA512 webhook verification. Automated settlement lookup and refunds are not implemented.',
    verificationMethodDescription:
      'Verifies OPay merchant credentials over HTTPS using merchantId, publicKey, and HMAC-SHA512 privateKey signing.',
    fields: [
      {
        key: 'merchantId',
        label: 'Merchant ID',
        isSecret: false,
        required: true,
        placeholder: '2566...',
        helpText: 'OPay Merchant ID issued for your school merchant account.'
      },
      {
        key: 'publicKey',
        label: 'Public key',
        isSecret: false,
        required: true,
        placeholder: 'OPAYPUB...',
        helpText: 'OPay API public key.'
      },
      {
        key: 'privateKey',
        label: 'Private key',
        isSecret: true,
        required: true,
        placeholder: 'OPAYPRV...',
        helpText: 'OPay API private key for HMAC-SHA512 request signing. Governed by SCME.'
      }
    ],
    webhookSecretField: {
      key: 'webhookSecret',
      label: 'Webhook signing secret (optional)',
      isSecret: true,
      required: false,
      placeholder: 'OPay webhook secret',
      helpText: 'Stored independently under SCME governance for OPay webhook signature verification.'
    }
  },
  interswitch: {
    provider: 'interswitch',
    displayName: 'Interswitch',
    adapterImplemented: true,
    supportedEnvironments: ['sandbox', 'live'],
    supportsSandboxValidation: true,
    supportsLivePaymentInitiation: true,
    supportsAutomatedConnectionVerification: true,
    supportsTransactionVerification: true,
    supportsSettlementVerification: false,
    supportsReconciliation: true,
    supportsRefunds: false,
    supportsWebhookSignatureVerification: true,
    supportsProviderSideSuspension: false,
    supportsProviderSideRevocation: false,
    localControlNotice: LOCAL_ONLY_CONTROL_NOTICE,
    readinessNotice:
      'Runtime adapter implemented for OAuth2 passport health check, transaction query, reconciliation, and HMAC-SHA512 webhook verification. Automated settlement lookup and refunds are not implemented.',
    verificationMethodDescription:
      'Verifies Interswitch OAuth2 client credentials over HTTPS (sandbox or live passport endpoint) with merchant code and pay item ID.',
    fields: [
      {
        key: 'merchantCode',
        label: 'Merchant code',
        isSecret: false,
        required: true,
        placeholder: 'MX12345',
        helpText: 'Interswitch merchant code assigned to your school.'
      },
      {
        key: 'payItemId',
        label: 'Pay item ID',
        isSecret: false,
        required: true,
        placeholder: 'Default_Payable_MX12345',
        helpText: 'Interswitch WebPAY payable item identifier.'
      },
      {
        key: 'clientId',
        label: 'Client ID',
        isSecret: false,
        required: true,
        placeholder: 'IKIA...',
        helpText: 'Interswitch OAuth2 client identifier.'
      },
      {
        key: 'clientSecret',
        label: 'Client secret',
        isSecret: true,
        required: true,
        placeholder: 'Interswitch OAuth2 client secret',
        helpText: 'Interswitch OAuth2 client secret. Governed by SCME.'
      }
    ],
    webhookSecretField: {
      key: 'webhookSecret',
      label: 'Webhook signing secret (optional)',
      isSecret: true,
      required: false,
      placeholder: 'Interswitch webhook signing secret',
      helpText: 'Stored independently under SCME governance for HMAC-SHA512 webhook authentication.'
    }
  },
  bank_transfer: {
    provider: 'bank_transfer',
    displayName: 'Bank Transfer (Settlement Account Reference)',
    adapterImplemented: false,
    supportedEnvironments: ['sandbox', 'live'],
    supportsSandboxValidation: false,
    supportsLivePaymentInitiation: false,
    supportsAutomatedConnectionVerification: false,
    supportsTransactionVerification: false,
    supportsSettlementVerification: false,
    supportsReconciliation: false,
    supportsRefunds: false,
    supportsWebhookSignatureVerification: false,
    supportsProviderSideSuspension: false,
    supportsProviderSideRevocation: false,
    localControlNotice:
      'Bank transfer does not have a single universal automated bank verification API in this runtime. Automated provider verification is honestly marked unsupported; use manual/reconciled settlement workflows.',
    readinessNotice:
      'Reference-only settlement record. No automated provider verification, webhook, refund, or live payment initiation adapter exists for direct bank transfers.',
    verificationMethodDescription:
      'Automated provider API verification is not supported for direct bank transfers. Stored bank settlement details require out-of-band confirmation.',
    fields: [
      {
        key: 'bankCode',
        label: 'Bank code',
        isSecret: false,
        required: true,
        placeholder: '058',
        helpText: 'CBN / NIP 3-to-6 digit bank code.'
      },
      {
        key: 'nubanAccountNumber',
        label: 'NUBAN account number',
        isSecret: true,
        required: true,
        placeholder: '0123456789',
        helpText: '10-digit Nigerian Uniform Bank Account Number (masked in responses).'
      },
      {
        key: 'accountName',
        label: 'Account name',
        isSecret: false,
        required: true,
        placeholder: 'School Official Collection Account',
        helpText: 'Account holder name registered with the school bank.'
      },
      {
        key: 'settlementVerificationReference',
        label: 'Settlement reference (optional)',
        isSecret: false,
        required: false,
        placeholder: 'BANK-REF-001',
        helpText: 'Optional internal bank confirmation or mandate reference.'
      }
    ]
  }
});

function createUnimplementedProviderDeclaration(
  provider: Exclude<SchoolPaymentCatalogProvider, SchoolPaymentProvider>,
  displayName: string
): SchoolPaymentProviderCapabilityDeclaration {
  return {
    provider,
    displayName,
    adapterImplemented: false,
    supportedEnvironments: ['sandbox', 'live'],
    supportsSandboxValidation: false,
    supportsLivePaymentInitiation: false,
    supportsAutomatedConnectionVerification: false,
    supportsTransactionVerification: false,
    supportsSettlementVerification: false,
    supportsReconciliation: false,
    supportsRefunds: false,
    supportsWebhookSignatureVerification: false,
    supportsProviderSideSuspension: false,
    supportsProviderSideRevocation: false,
    localControlNotice:
      `${displayName} runtime adapter is not yet implemented in Curriculum Server. Credential installation and runtime activation are disabled until a verified provider adapter is shipped.`,
    readinessNotice:
      `Adapter not implemented. ${displayName} cannot be validated, activated, or used for live payments, webhooks, refunds, or reconciliation in this release.`,
    verificationMethodDescription:
      `No ${displayName} provider verification adapter is implemented in this release.`,
    fields: []
  };
}

export const FULL_SCHOOL_PAYMENT_PROVIDER_CATALOG: Readonly<
  Record<SchoolPaymentCatalogProvider, SchoolPaymentProviderCapabilityDeclaration>
> = Object.freeze({
  ...SCHOOL_PAYMENT_PROVIDER_CATALOG,
  monnify: createUnimplementedProviderDeclaration('monnify', 'Monnify'),
  remita: createUnimplementedProviderDeclaration('remita', 'Remita'),
  stripe: createUnimplementedProviderDeclaration('stripe', 'Stripe'),
  paypal: createUnimplementedProviderDeclaration('paypal', 'PayPal')
});

export function listSchoolPaymentProviderCapabilities(): readonly SchoolPaymentProviderCapabilityDeclaration[] {
  return SUPPORTED_SCHOOL_PAYMENT_PROVIDERS.map(provider => SCHOOL_PAYMENT_PROVIDER_CATALOG[provider]);
}

export function listAllSchoolPaymentCatalogCapabilities(): readonly SchoolPaymentProviderCapabilityDeclaration[] {
  return ALL_SCHOOL_PAYMENT_CATALOG_PROVIDERS.map(
    provider => FULL_SCHOOL_PAYMENT_PROVIDER_CATALOG[provider]
  );
}

export function getSchoolPaymentProviderCapability(
  provider: SchoolPaymentCatalogProvider
): SchoolPaymentProviderCapabilityDeclaration {
  const entry = FULL_SCHOOL_PAYMENT_PROVIDER_CATALOG[provider];
  if (!entry) {
    throw new Error(`Unsupported school payment provider '${String(provider)}'.`);
  }
  return entry;
}

export function isSupportedSchoolPaymentProvider(value: unknown): value is SchoolPaymentProvider {
  return (
    typeof value === 'string' &&
    (SUPPORTED_SCHOOL_PAYMENT_PROVIDERS as readonly string[]).includes(value)
  );
}

export interface ValidatedProviderCredentialPayload {
  readonly normalizedCredentials: Record<string, string>;
  readonly normalizedWebhookSecret: string | null;
  readonly derivedAccountReference: string | null;
  readonly maskedFields: readonly MaskedCredentialFieldPreview[];
}

export function maskSecretValue(value: string, isSecret: boolean): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (!isSecret) {
    // Non-secret identifiers like merchantCode or pk_live_ prefix can still be partially masked if long
    if (trimmed.length <= 16) return trimmed;
    return `${trimmed.slice(0, 8)}****${trimmed.slice(-4)}`;
  }
  if (trimmed.length < 8) {
    return '****';
  }
  // Preserve recognizable non-sensitive prefix only for standard Paystack/Flutterwave formats
  const prefixMatch = /^(sk_test_|sk_live_|FLWSECK_TEST-|FLWSECK-)/.exec(trimmed);
  if (prefixMatch && trimmed.length >= prefixMatch[1].length + 6) {
    return `${prefixMatch[1]}****${trimmed.slice(-4)}`;
  }
  return `****${trimmed.slice(-4)}`;
}

export function validateAndNormalizeProviderCredentials(input: {
  provider: SchoolPaymentProvider;
  environment: PaymentProviderEnvironment;
  credentials: Record<string, unknown>;
  webhookSecret?: unknown;
  providerAccountReference?: unknown;
}): ValidatedProviderCredentialPayload {
  if (input.environment !== 'sandbox' && input.environment !== 'live') {
    throw new Error("Environment must be 'sandbox' or 'live'.");
  }

  const spec = getSchoolPaymentProviderCapability(input.provider);
  if (!input.credentials || typeof input.credentials !== 'object' || Array.isArray(input.credentials)) {
    throw new Error('Credentials payload must be a JSON object.');
  }

  const allowedKeys = new Set(spec.fields.map(f => f.key));
  for (const suppliedKey of Object.keys(input.credentials)) {
    if (!allowedKeys.has(suppliedKey)) {
      throw new Error(`Unexpected credential field '${suppliedKey}' for provider '${input.provider}'.`);
    }
  }

  const normalized: Record<string, string> = {};
  for (const field of spec.fields) {
    const raw = input.credentials[field.key];
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (field.required && !value) {
      throw new Error(`Missing required field '${field.key}' (${field.label}) for ${spec.displayName}.`);
    }
    if (value.length > 1024) {
      throw new Error(`Field '${field.key}' exceeds maximum allowed length.`);
    }
    if (value) {
      normalized[field.key] = value;
    }
  }

  // Strict environment isolation checks (prevent live keys in sandbox and test keys in live!)
  if (input.provider === 'paystack') {
    const sk = normalized.secretKey || '';
    const pk = normalized.publicKey || '';
    if (input.environment === 'sandbox') {
      if (sk.startsWith('sk_live_')) {
        throw new Error('Paystack live secret key (sk_live_) cannot be installed in sandbox environment.');
      }
      if (!sk.startsWith('sk_test_') || sk.length < 16) {
        throw new Error('Paystack sandbox secretKey must start with sk_test_ and be at least 16 characters.');
      }
      if (pk && !pk.startsWith('pk_test_')) {
        throw new Error('Paystack sandbox publicKey must start with pk_test_.');
      }
    } else {
      if (sk.startsWith('sk_test_')) {
        throw new Error('Paystack test secret key (sk_test_) cannot be installed in live environment.');
      }
      if (!sk.startsWith('sk_live_') || sk.length < 16) {
        throw new Error('Paystack live secretKey must start with sk_live_ and be at least 16 characters.');
      }
      if (pk && !pk.startsWith('pk_live_')) {
        throw new Error('Paystack live publicKey must start with pk_live_.');
      }
    }
  } else if (input.provider === 'flutterwave') {
    const sk = normalized.secretKey || '';
    const pk = normalized.publicKey || '';
    if (input.environment === 'sandbox') {
      if (sk.startsWith('FLWSECK-') && !sk.startsWith('FLWSECK_TEST-')) {
        throw new Error('Flutterwave live secret key cannot be installed in sandbox environment.');
      }
      if (!sk.startsWith('FLWSECK_TEST-') || sk.length < 20) {
        throw new Error('Flutterwave sandbox secretKey must start with FLWSECK_TEST-.');
      }
      if (pk && !pk.startsWith('FLWPUBK_TEST-')) {
        throw new Error('Flutterwave sandbox publicKey must start with FLWPUBK_TEST-.');
      }
    } else {
      if (sk.startsWith('FLWSECK_TEST-')) {
        throw new Error('Flutterwave test secret key cannot be installed in live environment.');
      }
      if (!sk.startsWith('FLWSECK-') || sk.length < 20) {
        throw new Error('Flutterwave live secretKey must start with FLWSECK-.');
      }
      if (pk && pk.startsWith('FLWPUBK_TEST-')) {
        throw new Error('Flutterwave test publicKey cannot be installed in live environment.');
      }
    }
  } else if (input.provider === 'opay') {
    if ((normalized.privateKey || '').length < 12) {
      throw new Error('OPay privateKey must be at least 12 characters.');
    }
  } else if (input.provider === 'interswitch') {
    if ((normalized.clientSecret || '').length < 12) {
      throw new Error('Interswitch clientSecret must be at least 12 characters.');
    }
  } else if (input.provider === 'bank_transfer') {
    if (!/^\d{3,6}$/.test(normalized.bankCode || '')) {
      throw new Error('Bank transfer bankCode must be 3 to 6 digits.');
    }
    if (!/^\d{10}$/.test(normalized.nubanAccountNumber || '')) {
      throw new Error('Bank transfer nubanAccountNumber must be a 10-digit NUBAN account number.');
    }
  }

  let normalizedWebhookSecret: string | null = null;
  if (typeof input.webhookSecret === 'string' && input.webhookSecret.trim()) {
    const wh = input.webhookSecret.trim();
    if (wh.length < 12 || wh.length > 512) {
      throw new Error('Webhook signing secret must be between 12 and 512 characters.');
    }
    normalizedWebhookSecret = wh;
  }

  const explicitRef =
    typeof input.providerAccountReference === 'string' && input.providerAccountReference.trim()
      ? input.providerAccountReference.trim().slice(0, 120)
      : null;

  const derivedAccountReference =
    explicitRef ??
    normalized.subaccountCode ??
    normalized.subaccountId ??
    normalized.merchantId ??
    normalized.merchantCode ??
    (input.provider === 'bank_transfer' && normalized.bankCode && normalized.nubanAccountNumber
      ? `${normalized.bankCode}-****${normalized.nubanAccountNumber.slice(-4)}`
      : null);

  const maskedFields: MaskedCredentialFieldPreview[] = spec.fields.map(field => {
    const val = normalized[field.key];
    return {
      key: field.key,
      label: field.label,
      isSecret: field.isSecret,
      configured: Boolean(val),
      maskedValue: val ? maskSecretValue(val, field.isSecret) : 'Not configured'
    };
  });

  if (spec.webhookSecretField) {
    maskedFields.push({
      key: spec.webhookSecretField.key,
      label: spec.webhookSecretField.label,
      isSecret: true,
      configured: Boolean(normalizedWebhookSecret),
      maskedValue: normalizedWebhookSecret
        ? maskSecretValue(normalizedWebhookSecret, true)
        : 'Not configured'
    });
  }

  return {
    normalizedCredentials: normalized,
    normalizedWebhookSecret,
    derivedAccountReference,
    maskedFields
  };
}

export function sanitizePaymentSecretText(
  message: string,
  knownSecrets: readonly string[] = []
): string {
  let out = String(message || '');
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]');
  out = out.replace(/(Basic\s+)[A-Za-z0-9+/=]+/gi, '$1[REDACTED]');
  out = out.replace(/\b(sk_live_|sk_test_|FLWSECK_TEST-|FLWSECK-|OPAYPRV)[A-Za-z0-9_-]{6,}\b/g, '$1[REDACTED]');
  return out;
}
