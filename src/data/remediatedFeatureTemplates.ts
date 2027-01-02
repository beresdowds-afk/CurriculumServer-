import type {
  FeatureTemplateValidationResult,
  ProvisionableFeatureTemplate,
  RemediatedFeatureId
} from '../../packages/shared-types/src/provisioningReadiness';
import { HR_MANAGEMENT_FEATURE_TEMPLATE } from './hrManagementFeatureTemplate';
import { SCHOOL_LEGACY_DATA_MIGRATION_TEMPLATE } from './legacyDataMigrationFeatureTemplate';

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
  'accountNumber',
  'nuban'
]);

const EMBEDDED_SECRET_VALUE_PATTERN = /(?:sk_live_|pk_live_|BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY|AIza[0-9A-Za-z_-]{10,})/;

function hasEmbeddedSecretKeys(input: unknown): boolean {
  if (typeof input === 'string') {
    return EMBEDDED_SECRET_VALUE_PATTERN.test(input);
  }
  if (Array.isArray(input)) {
    return input.some(item => hasEmbeddedSecretKeys(item));
  }
  if (isPlainObject(input)) {
    for (const [key, val] of Object.entries(input)) {
      if (FORBIDDEN_SECRET_KEYS.has(key)) return true;
      if (hasEmbeddedSecretKeys(val)) return true;
    }
  }
  return false;
}

// ============================================================================
// 1. FEATURE 35 — CENTRAL STORAGE SERVICES (Curriculum Server)
// ============================================================================
export interface CentralStorageServicesSettings {
  strategy: 'google_cloud_storage' | 'google_drive' | 'hybrid';
  defaultQuotaGb: number;
  maxSingleFileMb: number;
  enforceChecksumVerification: true;
  enforceMalwareScanHook: boolean;
  retentionDays: number;
  enableVersioning: boolean;
  allowedConsumerModules: Array<'digital_library' | 'school_finance' | 'school_administration' | 'academic_records' | 'examinations' | 'hr_management'>;
}

export function validateCentralStorageServicesSettings(
  input: unknown
): FeatureTemplateValidationResult<CentralStorageServicesSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Central storage settings must be an object.'] };
  if (hasEmbeddedSecretKeys(input)) {
    return { valid: false, errors: ['Storage configuration must not embed raw credentials or secrets.'] };
  }
  const errors: string[] = [];
  const strategy = input.strategy;
  if (strategy !== 'google_cloud_storage' && strategy !== 'google_drive' && strategy !== 'hybrid') {
    errors.push('Strategy must be google_cloud_storage, google_drive, or hybrid.');
  }
  const defaultQuotaGb = Number(input.defaultQuotaGb);
  if (!Number.isFinite(defaultQuotaGb) || defaultQuotaGb < 1 || defaultQuotaGb > 10000) {
    errors.push('defaultQuotaGb must be between 1 and 10000.');
  }
  const maxSingleFileMb = Number(input.maxSingleFileMb);
  if (!Number.isFinite(maxSingleFileMb) || maxSingleFileMb < 1 || maxSingleFileMb > 500) {
    errors.push('maxSingleFileMb must be between 1 and 500.');
  }
  if (input.enforceChecksumVerification !== true) {
    errors.push('enforceChecksumVerification must be true.');
  }
  const retentionDays = Number(input.retentionDays);
  if (!Number.isInteger(retentionDays) || retentionDays < 30 || retentionDays > 3650) {
    errors.push('retentionDays must be an integer between 30 and 3650.');
  }
  const allowedModules = ['digital_library', 'school_finance', 'school_administration', 'academic_records', 'examinations', 'hr_management'];
  const consumers = Array.isArray(input.allowedConsumerModules) ? input.allowedConsumerModules : [];
  if (consumers.length === 0 || consumers.some(m => typeof m !== 'string' || !allowedModules.includes(m)) ||
      new Set(consumers).size !== consumers.length) {
    errors.push('allowedConsumerModules must contain unique supported consumer module identifiers.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      strategy: strategy as CentralStorageServicesSettings['strategy'],
      defaultQuotaGb,
      maxSingleFileMb,
      enforceChecksumVerification: true,
      enforceMalwareScanHook: input.enforceMalwareScanHook !== false,
      retentionDays,
      enableVersioning: input.enableVersioning !== false,
      allowedConsumerModules: consumers as CentralStorageServicesSettings['allowedConsumerModules']
    }
  };
}

export const CENTRAL_STORAGE_SERVICES_TEMPLATE: ProvisionableFeatureTemplate<CentralStorageServicesSettings> = {
  templateId: 'central-storage-services',
  templateVersion: '1.0.0',
  featureId: 'feat_central_storage_services',
  featureNumber: 35,
  name: 'Central Storage Services',
  ownership: 'curriculum_server',
  applicationId: 'app_curriculum_server',
  description: 'Central tenant-isolated object & document storage allocation, quota enforcement, encryption, signed access, checksum/malware verification, credential rotation, and lifecycle governance.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: [],
  conflictsWith: [],
  requiredDatabaseCapabilities: [
    'production.central_storage_entitlements',
    'production.central_storage_allocations',
    'production.central_storage_objects',
    'production.central_storage_audit_events'
  ],
  requiredMigrations: [21, 47],
  requiredStorageCapabilities: ['gcs_uniform_bucket_isolation', 'google_drive_tenant_folder', 'aes_256_gcm_credential_vault'],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: [
    'central_storage.read',
    'central_storage.manage',
    'central_storage.objects.write',
    'central_storage.decommission.approve'
  ],
  infrastructureRequirements: ['postgresql_rls', 'storage_vault_keys', 'gcs_or_drive_adapter'],
  externalIntegrations: [
    {
      integrationId: 'google_cloud_storage',
      label: 'Google Cloud Storage Uniform Access Bucket',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: true,
      requiredEnvVars: ['CENTRAL_STORAGE_GCS_BUCKET', 'STORAGE_VAULT_KEYS', 'STORAGE_VAULT_ACTIVE_KEY_ID'],
      failClosedBehavior: 'Allocation and entitlement metadata persist in PostgreSQL; live GCS object I/O fails closed (503) when credentials or vault keys are absent.'
    },
    {
      integrationId: 'google_drive_oauth',
      label: 'Google Drive Tenant Folder Integration',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: false,
      requiredEnvVars: ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'],
      failClosedBehavior: 'Optional unless strategy includes google_drive; fails closed if OAuth credentials are missing.'
    }
  ],
  defaultSettings: {
    strategy: 'google_cloud_storage',
    defaultQuotaGb: 50,
    maxSingleFileMb: 100,
    enforceChecksumVerification: true,
    enforceMalwareScanHook: true,
    retentionDays: 1825,
    enableVersioning: true,
    allowedConsumerModules: ['digital_library', 'school_finance', 'school_administration', 'academic_records', 'examinations']
  },
  validateConfiguration: validateCentralStorageServicesSettings,
  provisioningInstructions: [
    'Verify PostgreSQL migration 047 is applied with Forced RLS.',
    'Create tenant storage entitlement and isolated allocation record.',
    'Bind GCS bucket prefix or verified Google Drive folder via scripts/provision-central-storage.sh.',
    'Verify quota policy, checksum enforcement, and credential encryption vault health.'
  ],
  rollbackInstructions: [
    'Mark allocation as suspended to block new writes while preserving objects.',
    'Require explicit decommission approval before scheduling permanent bucket/object purge.'
  ],
  healthChecks: ['GET /api/v1/central-storage/entitlement', 'vault_encryption_roundtrip', 'quota_invariant_check'],
  acceptanceTests: ['server/storage/centralStorage.test.ts'],
  productionReadinessRequirements: [
    'Forced RLS tenant isolation on all storage tables',
    'Quota and MIME/size/checksum enforcement',
    'No fabricated bucket provisioning when cloud credentials are absent',
    'Approval-gated decommission preserving audit trails'
  ]
};

// ============================================================================
// 2. FEATURE 33 — CUSTOM DOMAIN AND WHITE-LABEL (Curriculum Server)
// ============================================================================
export interface CustomDomainWhiteLabelSettings {
  domainName: string;
  registrarProvider: 'cloudflare' | 'namecheap' | 'google_cloud_domains' | 'external_dns';
  enforceHttpsTls: true;
  requireDnsOwnershipVerification: true;
  brandPortalName: string;
  primaryBrandColor: string;
  accentBrandColor: string;
  senderEmailDomain?: string;
}

const FQDN_PATTERN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

export function validateCustomDomainWhiteLabelSettings(
  input: unknown
): FeatureTemplateValidationResult<CustomDomainWhiteLabelSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Custom domain settings must be an object.'] };
  if (hasEmbeddedSecretKeys(input)) {
    return { valid: false, errors: ['Custom domain settings must not embed registrar API secrets.'] };
  }
  const errors: string[] = [];
  const domainName = typeof input.domainName === 'string' ? input.domainName.trim().toLowerCase() : '';
  if (!FQDN_PATTERN.test(domainName)) {
    errors.push('domainName must be a valid fully qualified domain name.');
  }
  const registrarProvider = input.registrarProvider;
  if (!['cloudflare', 'namecheap', 'google_cloud_domains', 'external_dns'].includes(String(registrarProvider))) {
    errors.push('registrarProvider must be cloudflare, namecheap, google_cloud_domains, or external_dns.');
  }
  if (input.enforceHttpsTls !== true) errors.push('enforceHttpsTls must be true.');
  if (input.requireDnsOwnershipVerification !== true) errors.push('requireDnsOwnershipVerification must be true.');
  const brandPortalName = typeof input.brandPortalName === 'string' ? input.brandPortalName.trim() : '';
  if (brandPortalName.length < 2 || brandPortalName.length > 120) {
    errors.push('brandPortalName must be between 2 and 120 characters.');
  }
  const primaryBrandColor = typeof input.primaryBrandColor === 'string' ? input.primaryBrandColor.trim() : '';
  const accentBrandColor = typeof input.accentBrandColor === 'string' ? input.accentBrandColor.trim() : '';
  if (!HEX_COLOR_PATTERN.test(primaryBrandColor) || !HEX_COLOR_PATTERN.test(accentBrandColor)) {
    errors.push('primaryBrandColor and accentBrandColor must be valid 6-digit hex colors.');
  }
  const senderEmailDomain = typeof input.senderEmailDomain === 'string' && input.senderEmailDomain.trim()
    ? input.senderEmailDomain.trim().toLowerCase()
    : undefined;
  if (senderEmailDomain && !FQDN_PATTERN.test(senderEmailDomain)) {
    errors.push('senderEmailDomain must be a valid domain name when provided.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      domainName,
      registrarProvider: registrarProvider as CustomDomainWhiteLabelSettings['registrarProvider'],
      enforceHttpsTls: true,
      requireDnsOwnershipVerification: true,
      brandPortalName,
      primaryBrandColor,
      accentBrandColor,
      ...(senderEmailDomain ? { senderEmailDomain } : {})
    }
  };
}

export const CUSTOM_DOMAIN_WHITELABEL_TEMPLATE: ProvisionableFeatureTemplate<CustomDomainWhiteLabelSettings> = {
  templateId: 'custom-domain-whitelabel',
  templateVersion: '1.0.0',
  featureId: 'feat_custom_domain_whitelabel',
  featureNumber: 33,
  name: 'Custom Domain and White-label',
  ownership: 'curriculum_server',
  applicationId: 'app_curriculum_server',
  description: 'Versioned registrar adapter architecture, DNS TXT ownership verification, propagation checks, managed HTTPS TLS certificate lifecycle, verified domain-to-instance routing, and school white-label branding.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: ['feat_central_storage_services'],
  conflictsWith: [],
  requiredDatabaseCapabilities: [
    'production.custom_domain_bindings',
    'production.custom_domain_dns_records',
    'production.whitelabel_branding_profiles',
    'production.custom_domain_audit_events'
  ],
  requiredMigrations: [48],
  requiredStorageCapabilities: ['optional_brand_asset_storage'],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: ['domains.read', 'domains.manage', 'whitelabel.manage'],
  infrastructureRequirements: ['postgresql_rls', 'dns_verification_resolver', 'managed_tls_certificate_provider'],
  externalIntegrations: [
    {
      integrationId: 'registrar_dns_provider',
      label: 'Domain Registrar & Managed DNS API (Cloudflare / Namecheap / Cloud Domains)',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: true,
      requiredEnvVars: ['CLOUDFLARE_API_TOKEN', 'CLOUD_DOMAINS_PROJECT_ID'],
      failClosedBehavior: 'Domain registration requests, TXT challenge generation, and branding profiles persist cleanly; live registrar purchases and live DNS/TLS activation fail closed unless provider API credentials and DNS verification succeed.'
    }
  ],
  defaultSettings: {
    domainName: 'portal.school.edu.ng',
    registrarProvider: 'external_dns',
    enforceHttpsTls: true,
    requireDnsOwnershipVerification: true,
    brandPortalName: 'School Academic Portal',
    primaryBrandColor: '#0F4C81',
    accentBrandColor: '#D97706'
  },
  validateConfiguration: validateCustomDomainWhiteLabelSettings,
  provisioningInstructions: [
    'Verify PostgreSQL migration 048 is applied with Forced RLS.',
    'Generate cryptographic TXT ownership verification challenge for the requested domain.',
    'Verify DNS ownership and A/CNAME propagation before requesting managed HTTPS TLS.',
    'Bind custom domain to the target school instance ONLY after both DNS and TLS reach verified_active.'
  ],
  rollbackInstructions: [
    'Unbind custom domain from tenant routing immediately while preserving audit history.',
    'Revert instance routing to default platform subdomain and release or suspend domain binding.'
  ],
  healthChecks: ['GET /api/v1/domains', 'dns_txt_verification_gate', 'tls_active_binding_gate'],
  acceptanceTests: ['server/domains/customDomain.test.ts'],
  productionReadinessRequirements: [
    'Domain cannot activate before DNS ownership and TLS verification complete',
    'Cross-tenant domain hijack prevented via global unique active domain constraint',
    'Registrar adapters fail closed without live credentials'
  ]
};

// ============================================================================
// 3. FEATURE 36 — PAYMENT PROVIDER CONNECTIVITY (Curriculum Server)
// ============================================================================
export interface PaymentProviderConnectivitySettings {
  supportedProviders: Array<'paystack' | 'flutterwave' | 'opay' | 'interswitch' | 'bank_transfer'>;
  requirePiamApprovalForOnboarding: true;
  requireProprietorApprovalForSettlement: true;
  requireSecretManagerStorage: true;
  webhookSignatureEnforcement: true;
  credentialRotationDays: number;
}

export function validatePaymentProviderConnectivitySettings(
  input: unknown
): FeatureTemplateValidationResult<PaymentProviderConnectivitySettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Payment provider connectivity settings must be an object.'] };
  if (hasEmbeddedSecretKeys(input)) {
    return { valid: false, errors: ['Payment provider connectivity settings must never embed live keys or credentials.'] };
  }
  const errors: string[] = [];
  const validProviders = ['paystack', 'flutterwave', 'opay', 'interswitch', 'bank_transfer'];
  const providers = Array.isArray(input.supportedProviders) ? input.supportedProviders : [];
  if (providers.length === 0 || providers.some(p => typeof p !== 'string' || !validProviders.includes(p)) ||
      new Set(providers).size !== providers.length) {
    errors.push('supportedProviders must be a unique non-empty list of supported providers.');
  }
  if (input.requirePiamApprovalForOnboarding !== true) errors.push('requirePiamApprovalForOnboarding must be true.');
  if (input.requireProprietorApprovalForSettlement !== true) errors.push('requireProprietorApprovalForSettlement must be true.');
  if (input.requireSecretManagerStorage !== true) errors.push('requireSecretManagerStorage must be true.');
  if (input.webhookSignatureEnforcement !== true) errors.push('webhookSignatureEnforcement must be true.');
  const credentialRotationDays = Number(input.credentialRotationDays);
  if (!Number.isInteger(credentialRotationDays) || credentialRotationDays < 7 || credentialRotationDays > 365) {
    errors.push('credentialRotationDays must be an integer between 7 and 365.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      supportedProviders: providers as PaymentProviderConnectivitySettings['supportedProviders'],
      requirePiamApprovalForOnboarding: true,
      requireProprietorApprovalForSettlement: true,
      requireSecretManagerStorage: true,
      webhookSignatureEnforcement: true,
      credentialRotationDays
    }
  };
}

export const PAYMENT_PROVIDER_CONNECTIVITY_TEMPLATE: ProvisionableFeatureTemplate<PaymentProviderConnectivitySettings> = {
  templateId: 'payment-provider-connectivity',
  templateVersion: '1.0.0',
  featureId: 'feat_payment_provider_connectivity',
  featureNumber: 36,
  name: 'Payment Provider Connectivity (Central Control Plane)',
  ownership: 'curriculum_server',
  applicationId: 'app_curriculum_server',
  description: 'Centralized PIAM-governed control-plane payment provider onboarding and central provisioner dispatch ONLY. Not the school-instance PSP credential management capability (which is owned by F11 school_finance in Curriculum Flow and governed by SCME).',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: true,
  humanApprovalReason: 'Central control-plane provider onboarding contracts via payment-provider-provisioner require PIAM approval.',
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: [],
  conflictsWith: [],
  requiredDatabaseCapabilities: [
    'billing.payment_provider_accounts',
    'billing.payment_provider_provisioning_ops',
    'school_finance.settlement_account_requests'
  ],
  requiredMigrations: [20, 30, 37, 49],
  requiredStorageCapabilities: ['gcp_secret_manager_tenant_scoped_secrets'],
  authRequirements: {
    authentication: 'platform_administrator',
    tenantIsolation: 'control_plane_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: ['payment_connectivity.read', 'payment_connectivity.provision', 'payment_connectivity.manage'],
  infrastructureRequirements: [
    'postgresql_rls',
    'gcp_secret_manager',
    'cloud_run_job_payment_provider_provisioner',
    'billing_payments_internal_sync_endpoint'
  ],
  externalIntegrations: [
    {
      integrationId: 'gcp_secret_manager',
      label: 'Google Cloud Secret Manager',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: true,
      requiredEnvVars: ['GCP_PROJECT_ID', 'PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY'],
      failClosedBehavior: 'Signed contract verification and tenant scoping fail closed when Secret Manager or contract signing key is absent.'
    },
    {
      integrationId: 'psp_live_adapters',
      label: 'Paystack / Flutterwave / OPay / Interswitch / Approved Bank Transfer APIs',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: true,
      requiredEnvVars: ['PAYSTACK_SECRET_KEY', 'FLUTTERWAVE_SECRET_KEY', 'OPAY_SECRET_KEY', 'INTERSWITCH_CLIENT_ID'],
      failClosedBehavior: 'Zero synthetic merchant references or mock settlements; live provider onboarding fails closed without verified provider credentials.'
    }
  ],
  defaultSettings: {
    supportedProviders: ['paystack', 'flutterwave', 'opay', 'interswitch', 'bank_transfer'],
    requirePiamApprovalForOnboarding: true,
    requireProprietorApprovalForSettlement: true,
    requireSecretManagerStorage: true,
    webhookSignatureEnforcement: true,
    credentialRotationDays: 90
  },
  validateConfiguration: validatePaymentProviderConnectivitySettings,
  provisioningInstructions: [
    'Verify PostgreSQL migration 049 and billing-payments service /internal/v1/payment-provider-accounts endpoint.',
    'Obtain verified PIAM approval and sign SchoolPaymentProviderProvisioningContract with HMAC-SHA256.',
    'Execute Cloud Run Job payment-provider-provisioner with tenant-scoped Secret Manager reference.',
    'Confirm provider onboarding evidence and synchronize provider account status back to billing-payments.'
  ],
  rollbackInstructions: [
    'Execute suspend or revoke operation through signed contract to disable provider credentials.',
    'Rotate or disable tenant Secret Manager secret version and mark billing provider account suspended.'
  ],
  healthChecks: ['GET /api/v1/payment-connectivity/providers', 'secret_manager_tenant_scope_guard', 'cipa_signed_dispatch_guard'],
  acceptanceTests: ['server/schoolPaymentProvisioning/schoolInstancePaymentProvisioning.test.ts', 'server/paymentConnectivity/paymentConnectivity.test.ts'],
  productionReadinessRequirements: [
    'PIAM human approval enforced on every onboarding/rotation/revocation',
    'Cross-tenant Secret Manager references strictly rejected',
    'Zero synthetic provider merchant references or mock settlements',
    'Idempotent internal sync endpoint persists verified provider account state'
  ]
};

// ============================================================================
// 4. FEATURE 11 — SCHOOL FINANCE, BURSARY AND ACCOUNTING (Curriculum Flow)
// ============================================================================
export interface SchoolFinanceFullSettings {
  currency: 'NGN' | 'USD' | 'GBP' | 'GHS' | 'KES';
  fiscalYearStartMonth: number;
  requestedProviders: Array<'opay' | 'paystack' | 'flutterwave' | 'interswitch' | 'bank_transfer'>;
  enabledModules: Array<'fee_policies' | 'invoicing' | 'accounting_ledger' | 'expenses' | 'payroll' | 'disbursements' | 'financial_statements'>;
  proprietorApprovalRequired: true;
  enforceDoubleEntryBalance: true;
  separateFromPlatformBilling: true;
  requireDualApprovalForDisbursementsOverMinor: number;
}

export function validateSchoolFinanceFullSettings(
  input: unknown
): FeatureTemplateValidationResult<SchoolFinanceFullSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['School finance settings must be an object.'] };
  if (hasEmbeddedSecretKeys(input)) {
    return { valid: false, errors: ['School finance settings must not embed bank account numbers or provider secrets.'] };
  }
  const errors: string[] = [];
  const currency = input.currency;
  if (!['NGN', 'USD', 'GBP', 'GHS', 'KES'].includes(String(currency))) {
    errors.push('currency must be NGN, USD, GBP, GHS, or KES.');
  }
  const fiscalYearStartMonth = Number(input.fiscalYearStartMonth);
  if (!Number.isInteger(fiscalYearStartMonth) || fiscalYearStartMonth < 1 || fiscalYearStartMonth > 12) {
    errors.push('fiscalYearStartMonth must be an integer between 1 and 12.');
  }
  const validProviders = ['opay', 'paystack', 'flutterwave', 'interswitch', 'bank_transfer'];
  const providers = Array.isArray(input.requestedProviders) ? input.requestedProviders : [];
  if (providers.length === 0 || providers.some(p => typeof p !== 'string' || !validProviders.includes(p)) ||
      new Set(providers).size !== providers.length) {
    errors.push('requestedProviders must be a unique non-empty list of supported providers.');
  }
  const validModules = ['fee_policies', 'invoicing', 'accounting_ledger', 'expenses', 'payroll', 'disbursements', 'financial_statements'];
  const modules = Array.isArray(input.enabledModules) ? input.enabledModules : [];
  if (modules.length === 0 || modules.some(m => typeof m !== 'string' || !validModules.includes(m)) ||
      new Set(modules).size !== modules.length) {
    errors.push('enabledModules must be a unique non-empty list of supported school finance modules.');
  }
  if (input.proprietorApprovalRequired !== true) errors.push('proprietorApprovalRequired must be true.');
  if (input.enforceDoubleEntryBalance !== true) errors.push('enforceDoubleEntryBalance must be true.');
  if (input.separateFromPlatformBilling !== true) errors.push('separateFromPlatformBilling must be true.');
  const threshold = Number(input.requireDualApprovalForDisbursementsOverMinor);
  if (!Number.isSafeInteger(threshold) || threshold < 0) {
    errors.push('requireDualApprovalForDisbursementsOverMinor must be a non-negative integer in minor units.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      currency: currency as SchoolFinanceFullSettings['currency'],
      fiscalYearStartMonth,
      requestedProviders: providers as SchoolFinanceFullSettings['requestedProviders'],
      enabledModules: modules as SchoolFinanceFullSettings['enabledModules'],
      proprietorApprovalRequired: true,
      enforceDoubleEntryBalance: true,
      separateFromPlatformBilling: true,
      requireDualApprovalForDisbursementsOverMinor: threshold
    }
  };
}

export const SCHOOL_FINANCE_REMEDIATED_TEMPLATE: ProvisionableFeatureTemplate<SchoolFinanceFullSettings> = {
  templateId: 'school-finance-v1',
  templateVersion: '2.1.0',
  featureId: 'school_finance',
  featureNumber: 11,
  name: 'F11 — School Finance, Bursary and Accounting',
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  description: 'Authoritative canonical F11 School Finance, Bursary and Accounting feature (retires obsolete F20 finance label and legacy feat_bursary_billing alias): immutable fee policies, student invoicing, optional multi-beneficiary PSP split collection, SCME-governed school PSP credential management, proprietor-governed settlement accounts, Chart of Accounts, consolidated double-entry general ledger, expenses, payroll, disbursements, financial statements, and School Admin / Management / Student / Guardian suite integration.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  humanApprovalReason: 'Feature installation proceeds via governed automation once commercial entitlement and governance readiness are satisfied; separate proprietor approval is required for financial settlement account activation, payout destination changes, and disbursement authorization.',
  dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
  optionalDependencies: ['feat_central_storage_services', 'cf_hr', 'feat_payment_provider_connectivity'],
  conflictsWith: [],
  requiredDatabaseCapabilities: [
    'school_finance.fee_policies',
    'school_finance.fee_schedules',
    'school_finance.installment_plans',
    'school_finance.fee_adjustments',
    'school_finance.student_invoices',
    'school_finance.invoice_line_items',
    'school_finance.allocation_rules',
    'school_finance.allocation_rule_approvals',
    'school_finance.psp_transactions',
    'school_finance.psp_split_distributions',
    'school_finance.webhook_events',
    'school_finance.webhook_dead_letters',
    'school_finance.ledger_journals',
    'school_finance.ledger_entries',
    'school_finance.settlement_reconciliations',
    'school_finance.refunds_and_reversals',
    'school_finance.official_receipts',
    'school_finance.settlement_account_requests',
    'school_finance.chart_of_accounts',
    'school_finance.journal_entries',
    'school_finance.journal_lines',
    'school_finance.expenses',
    'school_finance.payroll_runs',
    'school_finance.disbursements',
    'school_finance.payment_runtime_provisioning',
    'school_finance.payment_runtime_idempotency',
    'school_finance.payment_runtime_locks',
    'school_finance.payment_runtime_transactions',
    'school_finance.payment_runtime_checkpoints',
    'school_finance.payment_runtime_audit_events'
  ],
  requiredMigrations: [20, 29, 30, 36, 37, 45, 49, 64, 109, 113, 121],
  requiredStorageCapabilities: ['optional_financial_receipt_archival', 'scme_governed_secret_manager_school_credentials'],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: [
    'school_finance.policies.read',
    'school_finance.policies.create',
    'school_finance.policies.approve',
    'school_finance.policies.supersede',
    'school_finance.settlement.read',
    'school_finance.settlement.manage',
    'school_finance.settlement.approve',
    'school_finance.accounting.read',
    'school_finance.accounting.post',
    'school_finance.expenses.manage',
    'school_finance.expenses.approve',
    'school_finance.payroll.manage',
    'school_finance.payroll.approve',
    'school_finance.statements.read',
    'school_finance.management.overview.read',
    'school_finance.student.self.read',
    'school_finance.guardian.ward.read',
    'school_finance.guardian.ward.pay',
    'bursary.fees.read',
    'bursary.fees.manage',
    'bursary.invoices.manage',
    'bursary.splits.manage',
    'bursary.splits.approve',
    'bursary.payments.initiate',
    'bursary.ledger.read',
    'bursary.reconcile.manage',
    'bursary.refunds.manage'
  ],
  infrastructureRequirements: ['postgresql_rls', 'scme_credential_governance', 'school_payment_provider_runtime_job'],
  externalIntegrations: [
    {
      integrationId: 'school_psp_gateway',
      label: 'School Payment Provider Connectivity (SCME + SchoolInstancePaymentProvisioningService: Paystack / Flutterwave / OPay / Interswitch)',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: true,
      requiredEnvVars: ['PAYSTACK_SECRET_KEY', 'FLUTTERWAVE_SECRET_KEY', 'OPAY_SECRET_KEY', 'INTERSWITCH_CLIENT_ID'],
      failClosedBehavior: 'Internal accounting, Chart of Accounts, fee policies, manual invoicing, expenses, payroll preparation, and financial statements operate on PostgreSQL; live online payment checkout and provider verification fail closed until SCME credentials and per-school payment runtime provisioning are verified.'
    }
  ],
  defaultSettings: {
    currency: 'NGN',
    fiscalYearStartMonth: 9,
    requestedProviders: ['paystack', 'flutterwave', 'opay'],
    enabledModules: ['fee_policies', 'invoicing', 'accounting_ledger', 'expenses', 'payroll', 'disbursements', 'financial_statements'],
    proprietorApprovalRequired: true,
    enforceDoubleEntryBalance: true,
    separateFromPlatformBilling: true,
    requireDualApprovalForDisbursementsOverMinor: 50000000
  },
  validateConfiguration: validateSchoolFinanceFullSettings,
  provisioningInstructions: [
    'Verify all canonical F20 migrations 020, 029, 030, 036, 037, 045, 049, 064, 109, and 113 are applied with Forced RLS and zero duplicate/unposted subledger drift.',
    'Seed default school Chart of Accounts (Assets, PSP Clearing, Tuition Receivable, Deferred Tuition, Split Beneficiary Clearing, Equity, Revenue, Expenses, Payroll).',
    'Verify bursary subledger-to-general-ledger consolidation into school_finance.journal_entries and school_finance.journal_lines.',
    'If online payments are enabled, provision per-school payment runtime via SchoolInstancePaymentProvisioningService, synchronize SCME credential policy, and verify runtime health (never applying the template-only manifest directly or exposing raw PSP secrets).',
    'Verify strict domain separation from Curriculum Server platform billing (billing.*) and central curriculum-payment-provider-provisioner.',
    'Bind optional Central Storage entitlement for expense vouchers, official receipts, and payroll summaries.'
  ],
  rollbackInstructions: [
    'Disable new financial postings while preserving all immutable subledger and general ledger entries, receipts, and audit events.'
  ],
  healthChecks: [
    'GET /api/v1/school-finance-accounting/accounts',
    'GET /api/v1/school-finance/management/dashboard',
    'double_entry_trial_balance_invariant',
    'subledger_to_gl_reconciliation_invariant'
  ],
  acceptanceTests: [
    'server/schoolFinance/schoolFinanceAccounting.test.ts',
    'server/schoolFinance/f20ConsolidationAndSuites.test.ts',
    'server/bursary/bursaryMultiSplit.test.ts',
    'server/bursary/bursaryPaymentIntegrity.test.ts',
    'server/db/schoolFinancePolicies.test.ts',
    'server/db/schoolSettlementAccounts.test.ts',
    'server/schoolPaymentProvisioning/schoolInstancePaymentProvisioning.test.ts',
    'server/schoolPaymentRuntime/schoolPaymentRemediation.test.ts'
  ],
  productionReadinessRequirements: [
    'Balanced double-entry ledger invariant (SUM(debit) == SUM(credit)) enforced at service and database level',
    'Authoritative general ledger consolidation of all student invoices, fee payments, split allocations, refunds, expenses, payroll, and disbursements',
    'Immutable posted journals (corrections via reversal entries only) and maker-checker segregation of duties on expenses, payroll, disbursements, and settlement accounts',
    'Strict tenant, role, self-student, and verified parent-ward isolation across all 4 application suites',
    'Complete domain separation from Curriculum Server platform billing (billing.*)'
  ]
};

// ============================================================================
// 5. FEATURE 21 — GATE SECURITY AND GUARDIAN PICKUP (Curriculum Flow)
// ============================================================================
export interface GateSecuritySettings {
  gateCount: number;
  requirePickupPin: boolean;
  allowReusablePasses: boolean;
  defaultPassValidityMinutes: number;
  integrateWithParentWardHub: boolean;
  incidentEscalationRoles: string[];
}

export function validateGateSecuritySettings(input: unknown): FeatureTemplateValidationResult<GateSecuritySettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Gate security settings must be an object.'] };
  const errors: string[] = [];
  const gateCount = Number(input.gateCount);
  if (!Number.isInteger(gateCount) || gateCount < 1 || gateCount > 50) errors.push('gateCount must be between 1 and 50.');
  const defaultPassValidityMinutes = Number(input.defaultPassValidityMinutes);
  if (!Number.isInteger(defaultPassValidityMinutes) || defaultPassValidityMinutes < 5 || defaultPassValidityMinutes > 1440) {
    errors.push('defaultPassValidityMinutes must be between 5 and 1440.');
  }
  const roles = Array.isArray(input.incidentEscalationRoles) ? input.incidentEscalationRoles : [];
  if (roles.length === 0 || roles.some(r => typeof r !== 'string' || !r.trim())) {
    errors.push('incidentEscalationRoles must contain at least one valid role.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      gateCount,
      requirePickupPin: input.requirePickupPin !== false,
      allowReusablePasses: Boolean(input.allowReusablePasses),
      defaultPassValidityMinutes,
      integrateWithParentWardHub: input.integrateWithParentWardHub !== false,
      incidentEscalationRoles: roles as string[]
    }
  };
}

export const GATE_SECURITY_TEMPLATE: ProvisionableFeatureTemplate<GateSecuritySettings> = {
  templateId: 'gate-security-guardian-pickup',
  templateVersion: '1.0.0',
  featureId: 'feat_logistics_gate_security',
  featureNumber: 21,
  name: 'Gate Security and Guardian Pickup',
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  description: 'Independent gate checkpoints, verified guardian pickup authorization, scrypt-PIN single-use/time-bound pass verification, gate scan idempotency, security incident escalation, and Parent-Ward Hub integration.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: ['parent_ward_security_hub', 'feat_logistics_boarding_house'],
  conflictsWith: [],
  requiredDatabaseCapabilities: [
    'production.logistics_gate_locations',
    'production.logistics_guardians',
    'production.logistics_pickup_authorizations',
    'production.logistics_pickup_passes',
    'production.logistics_gate_events',
    'production.logistics_gate_incidents'
  ],
  requiredMigrations: [11, 12, 38, 46, 50],
  requiredStorageCapabilities: [],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: ['logistics.gate.read', 'logistics.gate.manage', 'logistics.guardians.manage', 'logistics.audit.read'],
  infrastructureRequirements: ['postgresql_rls'],
  externalIntegrations: [
    {
      integrationId: 'cmag_gate_alerts',
      label: 'CMAG Guardian Pickup Alerts',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: false,
      requiredEnvVars: ['CMAG_SMS_API_KEY'],
      failClosedBehavior: 'Gate verification and incident logging remain fully operational; external SMS/WhatsApp alerts fail closed when CMAG provider credentials are absent.'
    }
  ],
  defaultSettings: {
    gateCount: 2,
    requirePickupPin: true,
    allowReusablePasses: false,
    defaultPassValidityMinutes: 60,
    integrateWithParentWardHub: true,
    incidentEscalationRoles: ['principal', 'dean_student_affairs', 'security_officer']
  },
  validateConfiguration: validateGateSecuritySettings,
  provisioningInstructions: [
    'Verify migrations 011, 012, 038, 046, and 050 are applied with Forced RLS.',
    'Enable independent gate_security and guardian_pickup capability flags for the school instance.',
    'Register initial gate locations and officer assignments.'
  ],
  rollbackInstructions: ['Disable gate_security capability flag while retaining all historical gate scan and incident logs.'],
  healthChecks: ['GET /api/v1/logistics/gate/locations', 'GET /api/v1/logistics/independent/gate/readiness'],
  acceptanceTests: ['server/logistics/logisticsRoutes.test.ts', 'server/logistics/independentLogistics.test.ts'],
  productionReadinessRequirements: [
    'Independently provisionable without boarding, library, or transport',
    'Single-use pass replay protection and revoked/expired pass rejection',
    'Immutable gate scan and incident audit trail'
  ]
};

// ============================================================================
// 6. FEATURE 22 — DIGITAL LIBRARY (Curriculum Flow)
// ============================================================================
export interface DigitalLibrarySettings {
  storageStrategy: 'platform_storage' | 'private_drive' | 'hybrid';
  maxResourceSizeMb: number;
  storageQuotaGb: number;
  requireMalwareScanClean: true;
  enableVersioning: boolean;
  defaultVisibility: 'staff_only' | 'students' | 'staff_and_students';
}

export function validateDigitalLibrarySettings(input: unknown): FeatureTemplateValidationResult<DigitalLibrarySettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Digital library settings must be an object.'] };
  if (hasEmbeddedSecretKeys(input)) {
    return { valid: false, errors: ['Digital library settings must not embed storage credentials.'] };
  }
  const errors: string[] = [];
  if (!['platform_storage', 'private_drive', 'hybrid'].includes(String(input.storageStrategy))) {
    errors.push('storageStrategy must be platform_storage, private_drive, or hybrid.');
  }
  const maxResourceSizeMb = Number(input.maxResourceSizeMb);
  if (!Number.isFinite(maxResourceSizeMb) || maxResourceSizeMb < 1 || maxResourceSizeMb > 250) {
    errors.push('maxResourceSizeMb must be between 1 and 250.');
  }
  const storageQuotaGb = Number(input.storageQuotaGb);
  if (!Number.isFinite(storageQuotaGb) || storageQuotaGb < 1 || storageQuotaGb > 5000) {
    errors.push('storageQuotaGb must be between 1 and 5000.');
  }
  if (input.requireMalwareScanClean !== true) errors.push('requireMalwareScanClean must be true.');
  if (!['staff_only', 'students', 'staff_and_students'].includes(String(input.defaultVisibility))) {
    errors.push('defaultVisibility must be staff_only, students, or staff_and_students.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      storageStrategy: input.storageStrategy as DigitalLibrarySettings['storageStrategy'],
      maxResourceSizeMb,
      storageQuotaGb,
      requireMalwareScanClean: true,
      enableVersioning: input.enableVersioning !== false,
      defaultVisibility: input.defaultVisibility as DigitalLibrarySettings['defaultVisibility']
    }
  };
}

export const DIGITAL_LIBRARY_TEMPLATE: ProvisionableFeatureTemplate<DigitalLibrarySettings> = {
  templateId: 'digital-library',
  templateVersion: '1.0.0',
  featureId: 'feat_logistics_elibrary',
  featureNumber: 22,
  name: 'Digital Library',
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  description: 'Independent school digital library with Central Storage Services integration, MIME/size allowlists, SHA-256 checksum & malware-scan enforcement, resource versioning, role/class visibility scoping, quota enforcement, and usage analytics.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity', 'feat_central_storage_services'],
  optionalDependencies: [],
  conflictsWith: [],
  requiredDatabaseCapabilities: [
    'production.logistics_library_resources',
    'production.logistics_library_resource_versions',
    'production.logistics_library_storage_configurations',
    'production.logistics_library_usage_events'
  ],
  requiredMigrations: [11, 28, 38, 47, 50],
  requiredStorageCapabilities: ['central_storage_entitlement_digital_library'],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: ['logistics.library.read', 'logistics.library.manage', 'logistics.library.storage.manage'],
  infrastructureRequirements: ['postgresql_rls', 'central_storage_services'],
  externalIntegrations: [
    {
      integrationId: 'central_storage_provider',
      label: 'Central Storage Services (GCS / Google Drive)',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: true,
      requiredEnvVars: ['STORAGE_VAULT_KEYS', 'STORAGE_VAULT_ACTIVE_KEY_ID'],
      failClosedBehavior: 'Library catalog and visibility rules persist in PostgreSQL; binary upload/download fails closed when Central Storage provider credentials are unconfigured.'
    }
  ],
  defaultSettings: {
    storageStrategy: 'platform_storage',
    maxResourceSizeMb: 50,
    storageQuotaGb: 25,
    requireMalwareScanClean: true,
    enableVersioning: true,
    defaultVisibility: 'staff_and_students'
  },
  validateConfiguration: validateDigitalLibrarySettings,
  provisioningInstructions: [
    'Verify Central Storage Services entitlement is active for the school instance.',
    'Enable digital_library capability flag and bind storage quota.',
    'Verify MIME allowlist, checksum verification, and malware-scan status enforcement.'
  ],
  rollbackInstructions: ['Withdraw public visibility and disable digital_library capability while retaining archived metadata and files.'],
  healthChecks: ['GET /api/v1/logistics/library/resources', 'GET /api/v1/logistics/independent/library/quota'],
  acceptanceTests: [
    'server/logistics/logisticsLibraryStorageService.test.ts',
    'server/logistics/independentLogistics.test.ts'
  ],
  productionReadinessRequirements: [
    'Strict MIME allowlist and SHA-256 checksum verification on download',
    'Malware scan status gate (pending/blocked downloads rejected)',
    'Quota enforcement integrated with Central Storage Services',
    'Cross-school isolation via Forced RLS'
  ]
};

// ============================================================================
// 7. FEATURE 23 — BOARDING HOUSE MANAGEMENT (Curriculum Flow)
// ============================================================================
export interface BoardingHouseSettings {
  hostelCapacity: number;
  curfewTime24h: string;
  requireDailyRollCall: boolean;
  exeatApprovalHierarchy: string[];
  enableDiningManagement: boolean;
  enforceDietaryRestrictions: boolean;
  preventBedDoubleAllocation: true;
}

export function validateBoardingHouseSettings(input: unknown): FeatureTemplateValidationResult<BoardingHouseSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Boarding house settings must be an object.'] };
  const errors: string[] = [];
  const hostelCapacity = Number(input.hostelCapacity);
  if (!Number.isInteger(hostelCapacity) || hostelCapacity < 1 || hostelCapacity > 10000) {
    errors.push('hostelCapacity must be an integer between 1 and 10000.');
  }
  const curfewTime24h = typeof input.curfewTime24h === 'string' ? input.curfewTime24h.trim() : '';
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(curfewTime24h)) {
    errors.push('curfewTime24h must be in HH:MM 24-hour format.');
  }
  const hierarchy = Array.isArray(input.exeatApprovalHierarchy) ? input.exeatApprovalHierarchy : [];
  if (hierarchy.length === 0 || hierarchy.some(h => typeof h !== 'string' || !h.trim())) {
    errors.push('exeatApprovalHierarchy must contain at least one approver role.');
  }
  if (input.preventBedDoubleAllocation !== true) errors.push('preventBedDoubleAllocation must be true.');
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      hostelCapacity,
      curfewTime24h,
      requireDailyRollCall: input.requireDailyRollCall !== false,
      exeatApprovalHierarchy: hierarchy as string[],
      enableDiningManagement: input.enableDiningManagement !== false,
      enforceDietaryRestrictions: input.enforceDietaryRestrictions !== false,
      preventBedDoubleAllocation: true
    }
  };
}

export const BOARDING_HOUSE_TEMPLATE: ProvisionableFeatureTemplate<BoardingHouseSettings> = {
  templateId: 'boarding-house-management',
  templateVersion: '1.0.0',
  featureId: 'feat_logistics_boarding_house',
  featureNumber: 23,
  name: 'Boarding House Management',
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  description: 'Independent hostel buildings/rooms/beds with double-allocation prevention, transfers, roll-call & curfew monitoring, multi-stage exeat approvals with gate handoff, and dining schedules/entitlements/dietary restrictions.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: ['feat_logistics_gate_security'],
  conflictsWith: [],
  requiredDatabaseCapabilities: [
    'production.logistics_hostel_buildings',
    'production.logistics_hostel_rooms',
    'production.logistics_hostel_beds',
    'production.logistics_hostel_allocations',
    'production.logistics_hostel_curfew_roll_calls',
    'production.logistics_exeat_requests',
    'production.logistics_dining_entitlements',
    'production.logistics_dietary_restrictions'
  ],
  requiredMigrations: [11, 12, 13, 26, 27, 38, 50],
  requiredStorageCapabilities: [],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: [
    'logistics.hostel.read',
    'logistics.hostel.manage',
    'logistics.exeat.read',
    'logistics.exeat.approve',
    'logistics.dining.read',
    'logistics.dining.manage',
    'logistics.dietary.manage'
  ],
  infrastructureRequirements: ['postgresql_rls'],
  externalIntegrations: [
    {
      integrationId: 'cmag_exeat_notifications',
      label: 'CMAG Exeat & Overdue Return Alerts',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: false,
      requiredEnvVars: ['CMAG_SMS_API_KEY'],
      failClosedBehavior: 'Boarding, roll-call, exeat, and dining workflows run fully on PostgreSQL; external SMS alerts degrade honestly if unconfigured.'
    }
  ],
  defaultSettings: {
    hostelCapacity: 200,
    curfewTime24h: '21:30',
    requireDailyRollCall: true,
    exeatApprovalHierarchy: ['housemaster', 'principal'],
    enableDiningManagement: true,
    enforceDietaryRestrictions: true,
    preventBedDoubleAllocation: true
  },
  validateConfiguration: validateBoardingHouseSettings,
  provisioningInstructions: [
    'Verify migrations 011, 012, 013, 026, 027, 038, and 050 are applied with Forced RLS.',
    'Enable hostel_management, exeat_management, and dining_management capability flags.',
    'Verify unique active bed allocation constraint and curfew roll-call tracking.'
  ],
  rollbackInstructions: ['Disable boarding capability flags while preserving occupancy, exeat, and dining audit records.'],
  healthChecks: ['GET /api/v1/logistics/hostel/register', 'GET /api/v1/logistics/independent/boarding/roll-calls'],
  acceptanceTests: ['server/logistics/logisticsRoutes.test.ts', 'server/logistics/independentLogistics.test.ts'],
  productionReadinessRequirements: [
    'Database-enforced prevention of occupied-bed double allocation',
    'Roll-call and night curfew compliance recording',
    'Exeat-to-Gate Security handoff when Gate Security is enabled',
    'Dietary restriction enforcement at dining attendance'
  ]
};

// ============================================================================
// 8. FEATURE 24 — SCHOOL TRANSPORT (Curriculum Flow)
// ============================================================================
export interface SchoolTransportSettings {
  transportOwnership: 'school_owned' | 'third_party_contractor' | 'hybrid';
  vehicleCount: number;
  routeCount: number;
  enableGpsGeofencing: boolean;
  gpsMaxRouteDeviationMeters: number;
  notifyGuardiansOnVerifiedTelemetryOnly: true;
}

export function validateSchoolTransportSettings(input: unknown): FeatureTemplateValidationResult<SchoolTransportSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['School transport settings must be an object.'] };
  const errors: string[] = [];
  if (!['school_owned', 'third_party_contractor', 'hybrid'].includes(String(input.transportOwnership))) {
    errors.push('transportOwnership must be school_owned, third_party_contractor, or hybrid.');
  }
  const vehicleCount = Number(input.vehicleCount);
  const routeCount = Number(input.routeCount);
  if (!Number.isInteger(vehicleCount) || vehicleCount < 1 || vehicleCount > 500) {
    errors.push('vehicleCount must be between 1 and 500.');
  }
  if (!Number.isInteger(routeCount) || routeCount < 1 || routeCount > 500) {
    errors.push('routeCount must be between 1 and 500.');
  }
  const deviation = Number(input.gpsMaxRouteDeviationMeters);
  if (!Number.isInteger(deviation) || deviation < 100 || deviation > 5000) {
    errors.push('gpsMaxRouteDeviationMeters must be between 100 and 5000.');
  }
  if (input.notifyGuardiansOnVerifiedTelemetryOnly !== true) {
    errors.push('notifyGuardiansOnVerifiedTelemetryOnly must be true.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      transportOwnership: input.transportOwnership as SchoolTransportSettings['transportOwnership'],
      vehicleCount,
      routeCount,
      enableGpsGeofencing: Boolean(input.enableGpsGeofencing),
      gpsMaxRouteDeviationMeters: deviation,
      notifyGuardiansOnVerifiedTelemetryOnly: true
    }
  };
}

export const SCHOOL_TRANSPORT_TEMPLATE: ProvisionableFeatureTemplate<SchoolTransportSettings> = {
  templateId: 'school-transport',
  templateVersion: '1.0.0',
  featureId: 'feat_logistics_transportation',
  featureNumber: 24,
  name: 'School Transport',
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  description: 'Independent school fleet, driver qualification, route stops, passenger boarding/alighting manifests, maintenance logs, and optional authenticated Traccar GPS telemetry with geofencing, replay protection, and route deviation alerts.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: ['feat_logistics_gate_security'],
  conflictsWith: [],
  requiredDatabaseCapabilities: [
    'production.logistics_vehicles',
    'production.logistics_drivers',
    'production.logistics_routes',
    'production.logistics_route_stops',
    'production.logistics_trips',
    'production.logistics_gps_device_bindings',
    'production.logistics_gps_telemetry',
    'production.logistics_gps_events'
  ],
  requiredMigrations: [11, 13, 26, 27, 38, 50],
  requiredStorageCapabilities: [],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: [
    'logistics.transport.read',
    'logistics.transport.manage',
    'logistics.transport.passengers.manage',
    'logistics.gps.read',
    'logistics.gps.manage'
  ],
  infrastructureRequirements: ['postgresql_rls', 'optional_central_traccar_service'],
  externalIntegrations: [
    {
      integrationId: 'central_traccar_gps',
      label: 'Central Traccar GPS Telemetry Server (Optional)',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: false,
      requiredEnvVars: ['TRACCAR_BASE_URL', 'TRACCAR_API_TOKEN'],
      failClosedBehavior: 'Transport fleet, routes, drivers, and passenger manifests work without GPS; GPS geofencing stays optional and fails closed if Traccar credentials are unconfigured.'
    }
  ],
  defaultSettings: {
    transportOwnership: 'school_owned',
    vehicleCount: 4,
    routeCount: 4,
    enableGpsGeofencing: false,
    gpsMaxRouteDeviationMeters: 500,
    notifyGuardiansOnVerifiedTelemetryOnly: true
  },
  validateConfiguration: validateSchoolTransportSettings,
  provisioningInstructions: [
    'Verify migrations 011, 013, 026, 027, 038, and 050 are applied with Forced RLS.',
    'Enable school_transport capability flag; only enable gps_geofencing if requested and Traccar provider passes readiness.',
    'Register routes, stops with geofence coordinates, drivers, and compliant vehicles.'
  ],
  rollbackInstructions: ['Revoke active GPS bindings and disable school_transport capability while retaining trip and telemetry audit history.'],
  healthChecks: ['GET /api/v1/logistics/transport/routes', 'GET /api/v1/logistics/independent/transport/readiness'],
  acceptanceTests: [
    'server/logistics/traccarGpsAdapter.test.ts',
    'server/logistics/independentLogistics.test.ts'
  ],
  productionReadinessRequirements: [
    'Schools without transport are never forced to provision GPS',
    'Replay-protected authenticated telemetry ingestion',
    'Guardian transport alerts triggered strictly from verified telemetry events'
  ]
};

// ============================================================================
// 9. FEATURE 34 — HYBRID EDGE SYNCHRONISATION (Curriculum Server)
// ============================================================================
export interface HybridEdgeSyncSettings {
  maxEdgeNodesPerInstance: number;
  conflictResolutionPolicy: 'server_wins' | 'edge_wins' | 'manual_review';
  maxOfflineQueueBatchSize: number;
  syncLagWarningMinutes: number;
  credentialRotationDays: number;
  requireSignedEdgeRequests: true;
  enableTombstoneReplication: true;
}

export function validateHybridEdgeSyncSettings(input: unknown): FeatureTemplateValidationResult<HybridEdgeSyncSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Hybrid edge sync settings must be an object.'] };
  if (hasEmbeddedSecretKeys(input)) {
    return { valid: false, errors: ['Hybrid edge sync settings must not embed node signing secrets.'] };
  }
  const errors: string[] = [];
  const maxNodes = Number(input.maxEdgeNodesPerInstance);
  if (!Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > 50) {
    errors.push('maxEdgeNodesPerInstance must be between 1 and 50.');
  }
  if (!['server_wins', 'edge_wins', 'manual_review'].includes(String(input.conflictResolutionPolicy))) {
    errors.push('conflictResolutionPolicy must be server_wins, edge_wins, or manual_review.');
  }
  const maxBatch = Number(input.maxOfflineQueueBatchSize);
  if (!Number.isInteger(maxBatch) || maxBatch < 10 || maxBatch > 2000) {
    errors.push('maxOfflineQueueBatchSize must be between 10 and 2000.');
  }
  const lagMinutes = Number(input.syncLagWarningMinutes);
  if (!Number.isInteger(lagMinutes) || lagMinutes < 1 || lagMinutes > 1440) {
    errors.push('syncLagWarningMinutes must be between 1 and 1440.');
  }
  const rotationDays = Number(input.credentialRotationDays);
  if (!Number.isInteger(rotationDays) || rotationDays < 7 || rotationDays > 365) {
    errors.push('credentialRotationDays must be between 7 and 365.');
  }
  if (input.requireSignedEdgeRequests !== true) errors.push('requireSignedEdgeRequests must be true.');
  if (input.enableTombstoneReplication !== true) errors.push('enableTombstoneReplication must be true.');
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      maxEdgeNodesPerInstance: maxNodes,
      conflictResolutionPolicy: input.conflictResolutionPolicy as HybridEdgeSyncSettings['conflictResolutionPolicy'],
      maxOfflineQueueBatchSize: maxBatch,
      syncLagWarningMinutes: lagMinutes,
      credentialRotationDays: rotationDays,
      requireSignedEdgeRequests: true,
      enableTombstoneReplication: true
    }
  };
}

export const HYBRID_EDGE_SYNC_TEMPLATE: ProvisionableFeatureTemplate<HybridEdgeSyncSettings> = {
  templateId: 'hybrid-edge-synchronisation',
  templateVersion: '1.0.0',
  featureId: 'feat_hybrid_edge_synchronisation',
  featureNumber: 34,
  name: 'Hybrid Edge Synchronisation',
  ownership: 'curriculum_server',
  applicationId: 'app_curriculum_server',
  description: 'Cryptographically bound school edge-node provisioning, HMAC-authenticated offline mutation queues, idempotent replay handling, versioned conflict detection & resolution, tombstones, incremental sync checkpoints, and credential rotation/revocation.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: ['feat_central_storage_services'],
  conflictsWith: [],
  requiredDatabaseCapabilities: [
    'production.edge_sync_nodes',
    'production.edge_sync_mutations',
    'production.edge_sync_conflicts',
    'production.edge_sync_checkpoints',
    'production.edge_sync_audit_events'
  ],
  requiredMigrations: [48],
  requiredStorageCapabilities: [],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: ['edge_sync.read', 'edge_sync.nodes.manage', 'edge_sync.sync.execute', 'edge_sync.conflicts.resolve'],
  infrastructureRequirements: ['postgresql_rls', 'edge_sync_hmac_signing'],
  externalIntegrations: [
    {
      integrationId: 'on_premise_edge_node_runtime',
      label: 'On-Premise School Edge Node Runtime (Optional Local LAN Appliance)',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: false,
      requiredEnvVars: ['CONTROL_PLANE_SECRET'],
      failClosedBehavior: 'Control-plane sync API, HMAC node credential management, queue replay, and conflict resolution run on PostgreSQL; unsigned or cross-tenant edge sync requests are strictly rejected.'
    }
  ],
  defaultSettings: {
    maxEdgeNodesPerInstance: 5,
    conflictResolutionPolicy: 'manual_review',
    maxOfflineQueueBatchSize: 500,
    syncLagWarningMinutes: 15,
    credentialRotationDays: 90,
    requireSignedEdgeRequests: true,
    enableTombstoneReplication: true
  },
  validateConfiguration: validateHybridEdgeSyncSettings,
  provisioningInstructions: [
    'Verify migration 048 is applied with Forced RLS.',
    'Register school edge node and issue unique HMAC-SHA256 node secret (returned once, stored hashed/encrypted).',
    'Initialize baseline sync checkpoint and verify signed push/pull roundtrip.'
  ],
  rollbackInstructions: ['Revoke edge node credentials immediately and freeze inbound sync mutations while preserving conflict/audit logs.'],
  healthChecks: ['GET /api/v1/edge-sync/nodes', 'hmac_edge_node_auth_check', 'idempotent_mutation_replay_check'],
  acceptanceTests: ['server/edgeSync/hybridEdgeSync.test.ts'],
  productionReadinessRequirements: [
    'Cryptographic node binding to a single tenant & application instance',
    'Idempotent mutation replay without duplicate state writes',
    'Deterministic version-conflict detection and audited resolution',
    'Immediate rejection of revoked or cross-tenant node credentials'
  ]
};

// ============================================================================
// 10. FEATURE 25 — QUALITY ASSURANCE (Curriculum Flow)
// ============================================================================
export interface QualityAssuranceSettings {
  enableScheduledChecks: boolean;
  blockReleaseOnCriticalFailure: true;
  retentionDaysForRuns: number;
  strictReadOnlyProductionMode: true;
  enabledSuites: Array<
    | 'database_integrity'
    | 'rls_tenant_isolation'
    | 'capability_gate'
    | 'auth_rbac'
    | 'feature_readiness'
    | 'storage_security'
    | 'domain_tls'
    | 'edge_sync'
    | 'financial_invariants'
  >;
}

export function validateQualityAssuranceSettings(input: unknown): FeatureTemplateValidationResult<QualityAssuranceSettings> {
  if (!isPlainObject(input)) return { valid: false, errors: ['Quality assurance settings must be an object.'] };
  const errors: string[] = [];
  if (input.blockReleaseOnCriticalFailure !== true) errors.push('blockReleaseOnCriticalFailure must be true.');
  if (input.strictReadOnlyProductionMode !== true) errors.push('strictReadOnlyProductionMode must be true.');
  const retentionDays = Number(input.retentionDaysForRuns);
  if (!Number.isInteger(retentionDays) || retentionDays < 30 || retentionDays > 1825) {
    errors.push('retentionDaysForRuns must be between 30 and 1825.');
  }
  const validSuites = [
    'database_integrity', 'rls_tenant_isolation', 'capability_gate', 'auth_rbac',
    'feature_readiness', 'storage_security', 'domain_tls', 'edge_sync', 'financial_invariants'
  ];
  const suites = Array.isArray(input.enabledSuites) ? input.enabledSuites : [];
  if (suites.length === 0 || suites.some(s => typeof s !== 'string' || !validSuites.includes(s)) ||
      new Set(suites).size !== suites.length) {
    errors.push('enabledSuites must be a unique non-empty list of valid QA suites.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    settings: {
      enableScheduledChecks: input.enableScheduledChecks !== false,
      blockReleaseOnCriticalFailure: true,
      retentionDaysForRuns: retentionDays,
      strictReadOnlyProductionMode: true,
      enabledSuites: suites as QualityAssuranceSettings['enabledSuites']
    }
  };
}

export const QUALITY_ASSURANCE_TEMPLATE: ProvisionableFeatureTemplate<QualityAssuranceSettings> = {
  templateId: 'quality-assurance-engine',
  templateVersion: '1.0.0',
  featureId: 'feat_quality_assurance',
  featureNumber: 25,
  name: 'Quality Assurance',
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  description: 'Independent QA Verification & Execution Engine that discovers installed school features, executes real read-only verification checks across security, DB, RLS, capability gate, finance, storage, domain, and edge sync dimensions, classifies severities and release blockers, and persists immutable evidence history.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  dependencies: ['feat_school_administration_identity'],
  optionalDependencies: ['feat_central_storage_services'],
  conflictsWith: [],
  requiredDatabaseCapabilities: ['production.qa_execution_runs', 'production.qa_check_results'],
  requiredMigrations: [50],
  requiredStorageCapabilities: [],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: ['qa.runs.read', 'qa.runs.execute'],
  infrastructureRequirements: ['postgresql_rls'],
  externalIntegrations: [],
  defaultSettings: {
    enableScheduledChecks: true,
    blockReleaseOnCriticalFailure: true,
    retentionDaysForRuns: 365,
    strictReadOnlyProductionMode: true,
    enabledSuites: [
      'database_integrity', 'rls_tenant_isolation', 'capability_gate', 'auth_rbac',
      'feature_readiness', 'storage_security', 'domain_tls', 'edge_sync', 'financial_invariants'
    ]
  },
  validateConfiguration: validateQualityAssuranceSettings,
  provisioningInstructions: [
    'Verify migration 050 is applied with Forced RLS.',
    'Grant qa.runs.read and qa.runs.execute permissions to authorized QA/admin roles.',
    'Execute initial baseline QA run to persist verified instance readiness evidence.'
  ],
  rollbackInstructions: ['Disable scheduled QA runs while preserving immutable execution history and evidence records.'],
  healthChecks: ['GET /api/v1/qa/runs', 'POST /api/v1/qa/runs'],
  acceptanceTests: ['server/qa/qaExecutionEngine.test.ts'],
  productionReadinessRequirements: [
    'Zero hardcoded or simulated pass statuses in QA engine or UI',
    'Never mutates production data to make a check pass',
    'Immutable PostgreSQL persistence of every QA run, check outcome, severity, and blocker'
  ]
};

export const REMEDIATED_FEATURE_TEMPLATE_REGISTRY: Readonly<Record<RemediatedFeatureId, ProvisionableFeatureTemplate<unknown>>> = {
  feat_central_storage_services: CENTRAL_STORAGE_SERVICES_TEMPLATE,
  feat_custom_domain_whitelabel: CUSTOM_DOMAIN_WHITELABEL_TEMPLATE,
  feat_payment_provider_connectivity: PAYMENT_PROVIDER_CONNECTIVITY_TEMPLATE,
  school_finance: SCHOOL_FINANCE_REMEDIATED_TEMPLATE,
  school_legacy_data_migration: SCHOOL_LEGACY_DATA_MIGRATION_TEMPLATE,
  feat_logistics_gate_security: GATE_SECURITY_TEMPLATE,
  feat_logistics_elibrary: DIGITAL_LIBRARY_TEMPLATE,
  feat_logistics_boarding_house: BOARDING_HOUSE_TEMPLATE,
  feat_logistics_transportation: SCHOOL_TRANSPORT_TEMPLATE,
  feat_hybrid_edge_synchronisation: HYBRID_EDGE_SYNC_TEMPLATE,
  feat_quality_assurance: QUALITY_ASSURANCE_TEMPLATE,
  feat_hr_management: HR_MANAGEMENT_FEATURE_TEMPLATE
};

export const ALL_REMEDIATED_FEATURE_TEMPLATES: readonly ProvisionableFeatureTemplate<unknown>[] =
  Object.values(REMEDIATED_FEATURE_TEMPLATE_REGISTRY);

export function getRemediatedFeatureTemplate(featureId: string): ProvisionableFeatureTemplate<unknown> | undefined {
  return (REMEDIATED_FEATURE_TEMPLATE_REGISTRY as Record<string, ProvisionableFeatureTemplate<unknown>>)[featureId];
}

/**
 * Controlled legacy compatibility resolver used ONLY for migrating historical
 * school finance aliases (`feat_bursary_billing`, `bursary_psp_multi_split`,
 * `bursary_finance`, `F20_FINANCE_LEGACY`) into canonical F11 (`school_finance`).
 * Note: 'F11' is canonical School Finance; 'F20' resolves exclusively to
 * canonical F20 (`school_legacy_data_migration`).
 */
export function resolveRemediatedFeatureTemplateForMigration(featureId: string): {
  template: ProvisionableFeatureTemplate<unknown> | undefined;
  canonicalFeatureId: string;
  migratedFromRetiredAlias: boolean;
} {
  if (
    featureId === 'feat_bursary_billing' ||
    featureId === 'bursary_psp_multi_split' ||
    featureId === 'bursary_finance' ||
    featureId === 'F20_FINANCE_LEGACY'
  ) {
    return {
      template: SCHOOL_FINANCE_REMEDIATED_TEMPLATE,
      canonicalFeatureId: 'school_finance',
      migratedFromRetiredAlias: true
    };
  }
  if (featureId === 'F11') {
    return {
      template: SCHOOL_FINANCE_REMEDIATED_TEMPLATE,
      canonicalFeatureId: 'school_finance',
      migratedFromRetiredAlias: false
    };
  }
  if (featureId === 'F20') {
    return {
      template: SCHOOL_LEGACY_DATA_MIGRATION_TEMPLATE,
      canonicalFeatureId: 'school_legacy_data_migration',
      migratedFromRetiredAlias: false
    };
  }
  return {
    template: getRemediatedFeatureTemplate(featureId),
    canonicalFeatureId: featureId,
    migratedFromRetiredAlias: false
  };
}

export function validateRemediatedFeatureConfiguration(
  featureId: string,
  settings: unknown
): FeatureTemplateValidationResult<unknown> {
  if (featureId === 'feat_bursary_billing' || featureId === 'bursary_finance' || featureId === 'F20_FINANCE_LEGACY') {
    return {
      valid: false,
      errors: [
        `Legacy School Finance alias '${featureId}' is retired and cannot be configured independently. Use canonical F11 ('school_finance', template 'school-finance-v1@2.1.0').`
      ]
    };
  }
  const resolvedFeatureId =
    featureId === 'F11'
      ? 'school_finance'
      : featureId === 'F20'
        ? 'school_legacy_data_migration'
        : featureId;
  const template = getRemediatedFeatureTemplate(resolvedFeatureId);
  if (!template) {
    return { valid: false, errors: [`No remediated feature template registered for '${featureId}'.`] };
  }
  if (hasEmbeddedSecretKeys(settings)) {
    return { valid: false, errors: [`Feature '${featureId}' configuration must never embed raw secrets, API keys, or private keys.`] };
  }
  return template.validateConfiguration(settings);
}
