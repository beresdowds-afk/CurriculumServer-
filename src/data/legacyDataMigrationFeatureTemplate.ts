/**
 * F20 — School Legacy Data Migration & Historical Records Onboarding Engine (SLDM-HROE)
 * Versioned Provisionable Feature Template & Strict Configuration Validator
 */

import type {
  FeatureTemplateValidationResult,
  ProvisionableFeatureTemplate
} from '../../packages/shared-types/src/provisioningReadiness';
import {
  F20_LEGACY_MIGRATION_DISPLAY_NAME,
  F20_LEGACY_MIGRATION_FEATURE_ID,
  F20_LEGACY_MIGRATION_TEMPLATE_ID,
  F20_LEGACY_MIGRATION_TEMPLATE_VERSION,
  LEGACY_MIGRATION_DOMAINS,
  type LegacyMigrationDomain,
  type SchoolLegacyMigrationSettings
} from '../../packages/shared-types/src/legacyDataMigration';

const FORBIDDEN_SECRET_KEYS = new Set([
  'secret',
  'secretKey',
  'apiKey',
  'password',
  'privateKey',
  'serviceAccountKey',
  'credentials',
  'accessToken',
  'refreshToken'
]);

function containsSecretLikeField(value: unknown): boolean {
  if (typeof value === 'string') {
    return /(?:AIza[0-9A-Za-z_-]{10,}|sk_live_|BEGIN\s+(?:RSA\s+|EC\s+|PRIVATE\s+)KEY)/.test(value);
  }
  if (Array.isArray(value)) return value.some(containsSecretLikeField);
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEYS.has(k)) return true;
      if (containsSecretLikeField(v)) return true;
    }
  }
  return false;
}

export function validateSchoolLegacyMigrationSettings(
  input: unknown
): FeatureTemplateValidationResult<SchoolLegacyMigrationSettings> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, errors: ['F20 SLDM-HROE configuration must be a JSON object.'] };
  }
  if (containsSecretLikeField(input)) {
    return {
      valid: false,
      errors: ['F20 SLDM-HROE configuration must never embed API keys, service-account JSON, or raw credentials.']
    };
  }
  const obj = input as Record<string, unknown>;
  const errors: string[] = [];

  if (!Array.isArray(obj.enabledDomains) || obj.enabledDomains.length === 0) {
    errors.push('enabledDomains must contain at least one valid legacy migration domain.');
  } else {
    const validSet = new Set<string>(LEGACY_MIGRATION_DOMAINS);
    for (const d of obj.enabledDomains) {
      if (typeof d !== 'string' || !validSet.has(d)) {
        errors.push(`Unsupported legacy migration domain '${String(d)}'.`);
      }
    }
  }

  const maxUploadSizeMb = Number(obj.maxUploadSizeMb);
  if (!Number.isFinite(maxUploadSizeMb) || maxUploadSizeMb < 1 || maxUploadSizeMb > 100) {
    errors.push('maxUploadSizeMb must be between 1 and 100 MB.');
  }

  if (obj.requirePrincipalApprovalBeforeImport !== true) {
    errors.push('requirePrincipalApprovalBeforeImport must remain true (Principal approval is mandatory).');
  }

  if (obj.preserveHistoricalLifecycleStatus !== true) {
    errors.push('preserveHistoricalLifecycleStatus must remain true (historical records must not auto-activate).');
  }

  const retentionDays = Number(obj.sourceEvidenceRetentionDays);
  if (!Number.isFinite(retentionDays) || retentionDays < 30 || retentionDays > 3650) {
    errors.push('sourceEvidenceRetentionDays must be between 30 and 3650 days.');
  }

  const maxBatchSize = Number(obj.maxBatchSize);
  if (!Number.isFinite(maxBatchSize) || maxBatchSize < 10 || maxBatchSize > 2000) {
    errors.push('maxBatchSize must be between 10 and 2000 records per bounded execution batch.');
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    errors: [],
    normalized: {
      enabledDomains: obj.enabledDomains as LegacyMigrationDomain[],
      maxUploadSizeMb,
      requirePrincipalApprovalBeforeImport: true,
      allowVertexAiExtraction: obj.allowVertexAiExtraction !== false,
      requireExternalMalwareScannerInProduction: obj.requireExternalMalwareScannerInProduction !== false,
      sourceEvidenceRetentionDays: retentionDays,
      maxBatchSize,
      preserveHistoricalLifecycleStatus: true
    }
  };
}

export const DEFAULT_SCHOOL_LEGACY_MIGRATION_SETTINGS: SchoolLegacyMigrationSettings = Object.freeze({
  enabledDomains: [...LEGACY_MIGRATION_DOMAINS],
  maxUploadSizeMb: 25,
  requirePrincipalApprovalBeforeImport: true,
  allowVertexAiExtraction: true,
  requireExternalMalwareScannerInProduction: true,
  sourceEvidenceRetentionDays: 365,
  maxBatchSize: 250,
  preserveHistoricalLifecycleStatus: true
});

export const SCHOOL_LEGACY_DATA_MIGRATION_TEMPLATE: ProvisionableFeatureTemplate<SchoolLegacyMigrationSettings> = {
  templateId: F20_LEGACY_MIGRATION_TEMPLATE_ID,
  templateVersion: F20_LEGACY_MIGRATION_TEMPLATE_VERSION,
  featureId: F20_LEGACY_MIGRATION_FEATURE_ID,
  featureNumber: 20,
  name: `F20 — ${F20_LEGACY_MIGRATION_DISPLAY_NAME}`,
  ownership: 'curriculum_flow',
  applicationId: 'app_curriculum_flow',
  description:
    'Independently provisionable school-local legacy data migration and historical records onboarding engine (SLDM-HROE): multiformat evidence upload (JPG/JPEG/PNG/PDF/XLSX/XLS/CSV/JSON/DOCX/TXT/SQL), malware/magic-byte verification, Vertex AI multimodal extraction via Central AI Gateway, intelligent field mapping, deterministic validation, Principal approval separation of duties, and idempotent historical import orchestration into F2, F3, F4, F10, and F11.',
  status: 'published',
  provisionable: true,
  requiresHumanApprovalForProvisioning: false,
  humanApprovalReason:
    'Feature provisioning is automated for commercially entitled school instances; separate Principal or Proprietor approval is strictly enforced before every authoritative legacy data import batch executes.',
  dependencies: ['school_instance_iam', 'school_administration'],
  optionalDependencies: [
    'student_guardian_management',
    'cf_hr',
    'attendance_punctuality',
    'academic_records_reporting',
    'school_finance'
  ],
  conflictsWith: [],
  requiredDatabaseCapabilities: [
    'production.legacy_migration_projects',
    'production.legacy_migration_sources',
    'production.legacy_migration_documents',
    'production.legacy_migration_extraction_jobs',
    'production.legacy_migration_staging_records',
    'production.legacy_migration_field_mappings',
    'production.legacy_migration_validation_results',
    'production.legacy_migration_batches',
    'production.legacy_migration_approvals',
    'production.legacy_migration_record_links',
    'production.legacy_migration_audit_logs'
  ],
  requiredMigrations: [5, 7, 8, 9, 34, 92, 121],
  requiredStorageCapabilities: ['school_isolated_immutable_migration_evidence_storage'],
  authRequirements: {
    authentication: 'tenant_user_session',
    tenantIsolation: 'forced_rls_tenant_scoped',
    crossTenantAccessAllowed: false
  },
  requiredPermissions: [
    'legacy_migration.read',
    'legacy_migration.project.create',
    'legacy_migration.upload',
    'legacy_migration.extract',
    'legacy_migration.mapping.manage',
    'legacy_migration.validation.manage',
    'legacy_migration.preview',
    'legacy_migration.submit',
    'legacy_migration.approve',
    'legacy_migration.execute',
    'legacy_migration.audit.read',
    'legacy_migration.sources.manage'
  ],
  infrastructureRequirements: ['postgresql_rls', 'central_storage_school_isolated', 'central_ai_gateway_vertex_ai'],
  externalIntegrations: [
    {
      integrationId: 'central_ai_gateway_vertex_ai',
      label: 'Central AI Gateway (Vertex AI Multimodal Extraction for JPG/JPEG/PNG/PDF)',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: false,
      requiredEnvVars: ['AI_IMPERSONATED_SERVICE_ACCOUNT', 'GCP_PROJECT_ID'],
      failClosedBehavior:
        'Structured CSV/JSON/XLSX/DOCX/TXT/SQL imports remain fully operational; unstructured OCR/PDF extraction via Vertex AI fails closed cleanly when Vertex AI service-account impersonation is unavailable.'
    },
    {
      integrationId: 'external_malware_scanner',
      label: 'External ClamAV/ICAP Malware Scanner',
      requiredForCoreProvisioning: false,
      requiredForLiveActivation: true,
      requiredEnvVars: ['HR_CLAMAV_SCAN_URL'],
      failClosedBehavior:
        'Under production/strict policy, uploaded files quarantine fail-closed until an external malware scanner is reachable.'
    }
  ],
  defaultSettings: DEFAULT_SCHOOL_LEGACY_MIGRATION_SETTINGS,
  validateConfiguration: validateSchoolLegacyMigrationSettings,
  provisioningInstructions: [
    'Verify Migration 121 is applied with Forced RLS, immutable evidence triggers, append-only audit/approval/link triggers, and F20 RBAC role mappings.',
    'Bind school-isolated object storage namespace tenants/{tenantId}/schools/{schoolId}/legacy-migration/* with private bucket enforcement.',
    'Confirm Central AI Gateway LEGACY_DATA_EXTRACTION capability policy is active for authenticated school instances.',
    'Verify F20 never activates automatically on school creation unless explicitly selected/entitled or applied via authorized school-instance upgrade.'
  ],
  rollbackInstructions: [
    'Safely disable F20 feature entitlement to prevent new uploads/imports while preserving immutable source evidence, audit logs, and already-migrated historical records inside F2/F3/F4/F10/F11.'
  ],
  healthChecks: [
    'GET /api/v1/legacy-migration/projects',
    'f20_rls_tenant_isolation_invariant',
    'f20_principal_approval_sod_invariant',
    'f11_finance_canonical_separation_invariant'
  ],
  requiredTests: [
    'server/legacyMigration/f20LegacyMigrationComprehensive.test.ts',
    'server/features/canonicalFeatureArchitecture.test.ts'
  ],
  securityControls: [
    'Forced PostgreSQL RLS scoped to verified tenant principal on all 11 legacy_migration_* tables',
    'Immutable uploaded source files with SHA-256 checksums, magic-byte validation, and fail-closed malware quarantine',
    'Strict maker-checker separation: ICT Administrator prepares/submits; Principal/Proprietor approves; ICT cannot approve or bypass confidential HR/Finance permissions',
    'AI extraction is strictly advisory into staging tables; zero direct writes from Vertex AI into production operational tables'
  ]
};
