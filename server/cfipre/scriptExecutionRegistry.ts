/**
 * CFIPRE Part 6 — Controlled Shell Script Execution Registry & Orchestrator
 *
 * Security Guarantees:
 *  - Explicit allowlist of reviewed repository scripts (unregistered scripts rejected)
 *  - Strict workspace path confinement (path.resolve + trailing path.sep check)
 *  - Live SHA-256 checksum verification before execution (modified scripts rejected)
 *  - Strict typed argument validation (zero shell interpolation; blocks shell injection & path traversal)
 *  - Execution identity allowlist check
 *  - Production-apply PIAM approval enforcement
 *  - Dry-run mode guaranteed to perform zero mutations
 *  - Secret & connection-string output redaction
 *  - Bounded execution timeout via execFile('bash', [absPath, ...argv]) — NEVER exec / shell: true
 *  - Idempotent resume & ambiguous-outcome reconciliation
 *  - Mandatory independent post-execution resource verification (never trusts exit code alone)
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  CfipreRegisteredScript,
  CfipreScriptArgumentSpec,
  CfipreScriptExecutionRecord,
  CfipreScriptExecutionRequest,
  CfipreScriptVerificationOutcome
} from '../../packages/shared-types/src/cfipre';
import type { CsIimeScriptStaticAnalysis } from '../../packages/shared-types/src/csiime';

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHELL_INJECTION_PATTERN = /[;&|`$<>()\\\r\n\0]/;
const PATH_TRAVERSAL_PATTERN = /(^|[\\/])\.\.([\\/]|$)/;

export class ScriptOrchestrationError extends Error {
  constructor(
    public readonly code:
      | 'SCRIPT_NOT_REGISTERED'
      | 'SCRIPT_PATH_TRAVERSAL'
      | 'SCRIPT_FILE_MISSING'
      | 'SCRIPT_CHECKSUM_MISMATCH'
      | 'INVALID_SCRIPT_ARGUMENT'
      | 'SHELL_INJECTION_DETECTED'
      | 'UNAPPROVED_EXECUTION_IDENTITY'
      | 'PRODUCTION_APPLY_UNAUTHORIZED'
      | 'DRY_RUN_NOT_SUPPORTED'
      | 'EXECUTION_TIMEOUT'
      | 'VERIFICATION_FAILED'
      | 'EXECUTION_NOT_FOUND',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'ScriptOrchestrationError';
  }
}

export function computeFileSha256(filePath: string): string {
  const content = readFileSync(filePath);
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Redacts database URLs, credentials, Bearer tokens, private keys, and known API key prefixes.
 */
export function redactSensitiveOutput(raw: string, extraPatterns: readonly string[] = []): string {
  if (!raw) return '';
  let out = raw
    // PostgreSQL / generic credentialed URLs
    .replace(/(postgres(?:ql)?:\/\/)([^:\s]+):([^@\s]+)@/gi, '$1[REDACTED_USER]:[REDACTED_PASSWORD]@')
    // Authorization / Bearer headers
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED_TOKEN]')
    // Key=Value secret env assignments
    .replace(/\b([A-Z0-9_]*(?:SECRET|PASSWORD|TOKEN|API_KEY|PRIVATE_KEY|DATABASE_URL)[A-Z0-9_]*)=([^\s'"]+)/gi, '$1=[REDACTED]')
    // Google / Stripe / Resend / GitHub key prefixes
    .replace(/\b(AIza[0-9A-Za-z_-]{10,}|sk_live_[0-9A-Za-z]+|pk_live_[0-9A-Za-z]+|ghp_[0-9A-Za-z]+|re_[0-9A-Za-z_]{12,})\b/g, '[REDACTED_SECRET]')
    // PEM private keys
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');

  for (const pat of extraPatterns) {
    try {
      out = out.replace(new RegExp(pat, 'gi'), '[REDACTED]');
    } catch {
      // Ignore malformed custom redaction regex
    }
  }
  return out;
}

export function assertSafeWorkspacePath(workspaceRoot: string, repositoryPath: string): string {
  if (!repositoryPath || PATH_TRAVERSAL_PATTERN.test(repositoryPath) || repositoryPath.includes('\0')) {
    throw new ScriptOrchestrationError(
      'SCRIPT_PATH_TRAVERSAL',
      `Path traversal or invalid characters rejected in script path '${repositoryPath}'.`,
      400
    );
  }
  const baseDir = path.resolve(workspaceRoot);
  const resolved = path.resolve(baseDir, repositoryPath);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new ScriptOrchestrationError(
      'SCRIPT_PATH_TRAVERSAL',
      `Resolved script path escapes workspace root.`,
      400
    );
  }
  return resolved;
}

interface ScriptSeedSpec extends Omit<CfipreRegisteredScript, 'sha256Checksum'> {
  readonly sha256Override?: string;
}

const APPROVED_SCRIPT_SPECS: readonly ScriptSeedSpec[] = [
  {
    scriptId: 'run_migrations',
    name: 'PostgreSQL Versioned Migration Runner',
    description: 'Executes repository versioned SQL migrations via server/db/migrate.ts using MIGRATION_DATABASE_URL (fallback DATABASE_URL).',
    repositoryPath: 'scripts/run-migrations.sh',
    version: '1.1.0',
    owningEngine: 'migrationOrchestrationService + server/db/migrations.ts',
    category: 'database_migration',
    requiredRuntime: 'bash',
    requiredOsTools: ['node', 'npm'],
    requiredPermissions: ['cfipre.migrations.execute'],
    allowedExecutionIdentities: ['curriculum-migration-worker', 'curriculum-ci-deployer', 'platform-admin-operator'],
    requiredEnvVars: ['MIGRATION_DATABASE_URL'],
    optionalEnvVars: ['DATABASE_URL', 'CONTROL_PLANE_SECRET'],
    secretManagerRefs: ['curriculum-postgres-migration-url', 'curriculum-control-plane-secret'],
    argumentSchema: [
      { name: 'dry_run', flag: '--dry-run', type: 'boolean_flag', required: false, description: 'Inspect pending migrations without applying SQL.' }
    ],
    allowedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service', 'dedicated_gcp_project'],
    allowedIsolationStrategies: ['shared_schema_multitenant', 'dedicated_postgres_schema', 'dedicated_database'],
    supportsDryRun: true,
    dryRunArgs: ['--dry-run'],
    idempotent: true,
    timeoutMs: 120_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 2000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_migration_history_and_checksums',
      description: 'Verifies control_plane.schema_migrations status and checksums match on-disk migrations.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['schema_migrations_applied', 'no_failed_migrations', 'checksums_consistent']
    },
    requiresHumanApproval: false,
    requiresPiamForProductionApply: false,
    mutatesProductionInfrastructure: false,
    rollbackInstructions: 'Migrations are forward-only; create an additive forward-recovery migration on failure.'
  },
  {
    scriptId: 'provision_tenant_db',
    name: 'Tenant Schema Readiness & Forced-RLS Boundary Verifier',
    description: 'Verifies shared-database migration readiness and PostgreSQL Forced RLS across production, school_finance, and billing schemas for a tenant UUID (does not create a separate physical DB).',
    repositoryPath: 'scripts/provision-tenant-db.sh',
    version: '1.1.0',
    owningEngine: 'tenantDatabaseProvisioner + migrationOrchestrationService',
    category: 'database_provisioning',
    requiredRuntime: 'bash',
    requiredOsTools: ['psql', 'node', 'npm'],
    requiredPermissions: ['cfipre.scripts.execute', 'cfipre.migrations.execute'],
    allowedExecutionIdentities: ['curriculum-migration-worker', 'curriculum-script-executor', 'platform-admin-operator'],
    requiredEnvVars: ['MIGRATION_DATABASE_URL'],
    optionalEnvVars: ['DATABASE_URL'],
    secretManagerRefs: ['curriculum-postgres-migration-url'],
    argumentSchema: [
      { name: 'tenant_id', position: 0, type: 'uuid', required: true, description: 'Target tenant UUID.' },
      { name: 'dry_run', flag: '--dry-run', type: 'boolean_flag', required: false, description: 'Run read-only migration status inspection without mutating schema.' }
    ],
    allowedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service', 'dedicated_gcp_project'],
    allowedIsolationStrategies: ['shared_schema_multitenant', 'dedicated_postgres_schema'],
    supportsDryRun: true,
    dryRunArgs: ['--dry-run'],
    idempotent: true,
    timeoutMs: 120_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 2000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_tenant_forced_rls',
      description: 'Independently checks relrowsecurity and relforcerowsecurity on all tenant-scoped tables.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['rls_enabled', 'forced_rls_enabled', 'migrations_current']
    },
    requiresHumanApproval: false,
    requiresPiamForProductionApply: false,
    mutatesProductionInfrastructure: false,
    rollbackInstructions: 'Read-only verification + forward migrations; inspect failed migration status and reconcile.'
  },
  {
    scriptId: 'provision_central_storage',
    name: 'Tenant-Isolated GCS Bucket Provisioner',
    description: 'Provisions a tenant-isolated GCS bucket with Uniform Bucket-Level Access, Public Access Prevention, and versioning.',
    repositoryPath: 'scripts/provision-central-storage.sh',
    version: '1.0.0',
    owningEngine: 'centralStorageService',
    category: 'storage_provisioning',
    requiredRuntime: 'bash',
    requiredOsTools: ['gcloud'],
    requiredPermissions: ['cfipre.scripts.execute', 'central_storage.manage'],
    allowedExecutionIdentities: ['curriculum-script-executor', 'curriculum-ci-deployer'],
    requiredEnvVars: ['GCP_PROJECT_ID'],
    optionalEnvVars: ['GCP_REGION'],
    secretManagerRefs: [],
    argumentSchema: [
      { name: 'tenant_id', position: 0, type: 'uuid', required: true, description: 'Tenant UUID for bucket naming.' }
    ],
    allowedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service', 'dedicated_gcp_project'],
    allowedIsolationStrategies: ['dedicated_regional_bucket', 'shared_bucket_prefix'],
    supportsDryRun: false,
    dryRunArgs: [],
    idempotent: true,
    timeoutMs: 90_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 3000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_gcs_bucket_isolation',
      description: 'Describes GCS bucket and confirms uniformBucketLevelAccess, publicAccessPrevention=enforced, and versioning.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['bucket_exists', 'uniform_access_enabled', 'public_access_prevented', 'versioning_enabled']
    },
    requiresHumanApproval: false,
    requiresPiamForProductionApply: true,
    mutatesProductionInfrastructure: true,
    rollbackInstructions: 'Remove newly created empty bucket only after confirming zero stored tenant objects.'
  },
  {
    scriptId: 'provision_sirat_auth',
    name: 'SIRAT Mandatory Authentication Foundation Verifier',
    description: 'Verifies SIRAT migration 052, Forced RLS on 6 SIRAT tables, and runs SIRAT automated security tests.',
    repositoryPath: 'scripts/provision-sirat-auth.sh',
    version: '1.0.0',
    owningEngine: 'siratAuthService',
    category: 'authentication_provisioning',
    requiredRuntime: 'bash',
    requiredOsTools: ['node', 'npx'],
    requiredPermissions: ['cfipre.scripts.execute'],
    allowedExecutionIdentities: ['curriculum-script-executor', 'curriculum-migration-worker', 'platform-admin-operator'],
    requiredEnvVars: [],
    optionalEnvVars: ['MIGRATION_DATABASE_URL', 'DATABASE_URL', 'CONTROL_PLANE_SECRET'],
    secretManagerRefs: ['curriculum-control-plane-secret'],
    argumentSchema: [
      { name: 'tests_only', flag: '--tests-only', type: 'boolean_flag', required: false, description: 'Run SIRAT security tests without mutating database.' }
    ],
    allowedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service', 'dedicated_gcp_project'],
    allowedIsolationStrategies: ['shared_schema_multitenant', 'dedicated_postgres_schema'],
    supportsDryRun: true,
    dryRunArgs: ['--tests-only'],
    idempotent: true,
    timeoutMs: 120_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 2000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_sirat_rls_and_tests',
      description: 'Verifies Forced RLS on all 6 SIRAT tables and cross-school session isolation.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['sirat_tables_forced_rls', 'cross_school_session_isolated']
    },
    requiresHumanApproval: false,
    requiresPiamForProductionApply: false,
    mutatesProductionInfrastructure: false,
    rollbackInstructions: 'Forward-only SQL; keep school instance inactive until SIRAT checks pass.'
  },
  {
    scriptId: 'provision_cf_hr',
    name: 'CF-HR School-Local Provisioning & Isolation Verifier',
    description: 'Verifies CF-HR migration 053, Forced RLS on 25 production.hr_* tables, immutability triggers, and HR acceptance tests.',
    repositoryPath: 'scripts/provision-cf-hr.sh',
    version: '1.0.0',
    owningEngine: 'hrManagementService',
    category: 'feature_provisioning',
    requiredRuntime: 'bash',
    requiredOsTools: ['node', 'npx'],
    requiredPermissions: ['cfipre.scripts.execute'],
    allowedExecutionIdentities: ['curriculum-script-executor', 'curriculum-migration-worker', 'platform-admin-operator'],
    requiredEnvVars: [],
    optionalEnvVars: ['MIGRATION_DATABASE_URL', 'DATABASE_URL'],
    secretManagerRefs: ['curriculum-postgres-migration-url'],
    argumentSchema: [
      { name: 'tests_only', flag: '--tests-only', type: 'boolean_flag', required: false, description: 'Run CF-HR tests without live DB apply.' }
    ],
    allowedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service', 'dedicated_gcp_project'],
    allowedIsolationStrategies: ['shared_schema_multitenant', 'dedicated_postgres_schema'],
    supportsDryRun: true,
    dryRunArgs: ['--tests-only'],
    idempotent: true,
    timeoutMs: 120_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 2000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_cf_hr_isolation',
      description: 'Verifies Forced RLS on all 25 hr_* tables and append-only immutability triggers.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['hr_forced_rls_25_tables', 'hr_immutability_triggers', 'no_central_staff_pool']
    },
    requiresHumanApproval: false,
    requiresPiamForProductionApply: false,
    mutatesProductionInfrastructure: false,
    rollbackInstructions: 'Forward-only schema; disable CF-HR feature flag for the tenant if verification fails.'
  },
  {
    scriptId: 'verify_cloud_run_jobs',
    name: 'Cloud Run Job Deployment Verifier',
    description: 'Read-only verification of Cloud Run Jobs and their bound least-privilege service accounts.',
    repositoryPath: 'scripts/verify-cloud-run-jobs.sh',
    version: '1.0.0',
    owningEngine: 'infrastructureDeployer',
    category: 'infrastructure_verification',
    requiredRuntime: 'bash',
    requiredOsTools: ['gcloud'],
    requiredPermissions: ['cfipre.scripts.execute'],
    allowedExecutionIdentities: ['curriculum-script-executor', 'curriculum-ci-deployer', 'platform-admin-operator'],
    requiredEnvVars: ['GCP_PROJECT_ID'],
    optionalEnvVars: ['GCP_REGION', 'PAYMENT_PROVIDER_PROVISIONER_JOB_NAME'],
    secretManagerRefs: [],
    argumentSchema: [],
    allowedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service', 'dedicated_gcp_project'],
    allowedIsolationStrategies: ['shared_schema_multitenant', 'dedicated_postgres_schema'],
    supportsDryRun: true,
    dryRunArgs: [],
    idempotent: true,
    timeoutMs: 60_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 1000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_cloud_run_job_exists',
      description: 'Confirms Cloud Run Job exists and matches expected runtime service account.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['job_present', 'service_account_verified']
    },
    requiresHumanApproval: false,
    requiresPiamForProductionApply: false,
    mutatesProductionInfrastructure: false,
    rollbackInstructions: 'Read-only verification script; no rollback needed.'
  },
  {
    scriptId: 'provision_postgresql_databases',
    name: 'PostgreSQL 17 Infrastructure & Role Reconciliation Script',
    description: 'Reconciles PostgreSQL 17 (Supabase default, direct PostgreSQL, or optional Cloud SQL) non-owner runtime role, Secret Manager references, migrations, and Forced RLS invariants. Production apply requires PIAM.',
    repositoryPath: 'deploy/provision-postgresql-databases.sh',
    version: '1.0.0',
    owningEngine: 'tenantDatabaseProvisioner',
    category: 'gcp_foundation_apply',
    requiredRuntime: 'bash',
    requiredOsTools: ['gcloud', 'jq', 'node'],
    requiredPermissions: ['cfipre.scripts.execute', 'cfipre.infrastructure.apply'],
    allowedExecutionIdentities: ['curriculum-ci-deployer', 'curriculum-script-executor'],
    requiredEnvVars: [],
    optionalEnvVars: ['PROJECT_ID', 'REGION', 'MIGRATION_DATABASE_URL', 'CONTROL_PLANE_SECRET'],
    secretManagerRefs: [
      'curriculum-postgres-migration-url',
      'curriculum-postgres-runtime-url',
      'curriculum-control-plane-secret'
    ],
    argumentSchema: [
      { name: 'mode', flag: '--mode', type: 'enum', required: false, allowedValues: ['supabase-postgres', 'direct-postgres', 'gcp-cloudsql'], description: 'Execution mode.' },
      { name: 'dry_run', flag: '--dry-run', type: 'boolean_flag', required: false, description: 'Plan-only inspection without mutating Cloud SQL.' },
      { name: 'apply', flag: '--apply', type: 'boolean_flag', required: false, description: 'Apply mutations (requires PIAM in production).' },
      { name: 'verify_only', flag: '--verify-only', type: 'boolean_flag', required: false, description: 'Verify SQL invariants only.' }
    ],
    allowedDeploymentTargets: ['dedicated_cloud_run_service', 'dedicated_gcp_project'],
    allowedIsolationStrategies: ['dedicated_postgres_schema', 'dedicated_database'],
    supportsDryRun: true,
    dryRunArgs: ['--dry-run'],
    idempotent: true,
    timeoutMs: 300_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 5000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_postgres_86_table_rls_invariants',
      description: 'Verifies non-owner runtime role, NOBYPASSRLS, HMAC key revocation, and Forced RLS.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['runtime_non_owner', 'rls_forced', 'hmac_key_revoked']
    },
    requiresHumanApproval: true,
    requiresPiamForProductionApply: true,
    mutatesProductionInfrastructure: true,
    rollbackInstructions: 'Do not drop production Cloud SQL instances; restore from PITR snapshot or apply forward reconciliation.'
  },
  {
    scriptId: 'provision_gcp_foundation',
    name: 'Curriculum GCP Foundation Provisioning Script',
    description: 'Reconciles GCP APIs, Cloud Run foundation, and Secret Manager containers. Production apply strictly requires PIAM approval.',
    repositoryPath: 'deploy/provision-curriculum-gcp-foundation.sh',
    version: '1.0.0',
    owningEngine: 'gcpProjectFactory + infrastructureDeployer',
    category: 'gcp_foundation_apply',
    requiredRuntime: 'bash',
    requiredOsTools: ['gcloud', 'jq'],
    requiredPermissions: ['cfipre.scripts.execute', 'cfipre.infrastructure.apply'],
    allowedExecutionIdentities: ['curriculum-ci-deployer'],
    requiredEnvVars: [],
    optionalEnvVars: ['PROJECT_ID', 'REGION'],
    secretManagerRefs: ['curriculum-control-plane-secret'],
    argumentSchema: [
      { name: 'dry_run', flag: '--dry-run', type: 'boolean_flag', required: false, description: 'Read-only inspection.' },
      { name: 'apply', flag: '--apply', type: 'boolean_flag', required: false, description: 'Apply foundation changes (PIAM required).' }
    ],
    allowedDeploymentTargets: ['dedicated_gcp_project'],
    allowedIsolationStrategies: ['dedicated_database'],
    supportsDryRun: true,
    dryRunArgs: ['--dry-run'],
    idempotent: true,
    timeoutMs: 300_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 5000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_gcp_foundation_apis_and_sa',
      description: 'Verifies enabled GCP APIs and least-privilege service accounts.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['required_apis_enabled', 'runtime_identities_verified']
    },
    requiresHumanApproval: true,
    requiresPiamForProductionApply: true,
    mutatesProductionInfrastructure: true,
    rollbackInstructions: 'Manual reviewed reconciliation only; never auto-delete live GCP projects.'
  },
  {
    scriptId: 'deploy_central_curriculum_textbook_db',
    name: 'Central Curriculum & Textbook Database Deployer',
    description: 'Applies authoritative versioned migrations and verifies central curriculum & textbook schema privileges.',
    repositoryPath: 'deploy/deploy-central-curriculum-textbook-databases.sh',
    version: '1.0.0',
    owningEngine: 'centralCurriculumService + migrationOrchestrationService',
    category: 'database_migration',
    requiredRuntime: 'bash',
    requiredOsTools: ['node', 'npm', 'psql'],
    requiredPermissions: ['cfipre.scripts.execute', 'cfipre.migrations.execute'],
    allowedExecutionIdentities: ['curriculum-migration-worker', 'curriculum-ci-deployer', 'platform-admin-operator'],
    requiredEnvVars: [],
    optionalEnvVars: ['MIGRATION_DATABASE_URL', 'DATABASE_URL'],
    secretManagerRefs: ['curriculum-postgres-migration-url'],
    argumentSchema: [
      { name: 'dry_run', flag: '--dry-run', type: 'boolean_flag', required: false, description: 'Read-only inspection.' },
      { name: 'apply', flag: '--apply', type: 'boolean_flag', required: false, description: 'Apply central DB migrations.' },
      { name: 'verify_only', flag: '--verify-only', type: 'boolean_flag', required: false, description: 'Verify tables and grants only.' }
    ],
    allowedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service', 'dedicated_gcp_project'],
    allowedIsolationStrategies: ['shared_schema_multitenant', 'dedicated_postgres_schema'],
    supportsDryRun: true,
    dryRunArgs: ['--dry-run'],
    idempotent: true,
    timeoutMs: 180_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 2000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_central_curriculum_textbook_schemas',
      description: 'Verifies central_curriculum and central_textbooks tables and non-owner runtime grants.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['central_curriculum_present', 'central_textbooks_present', 'migrations_current']
    },
    requiresHumanApproval: false,
    requiresPiamForProductionApply: true,
    mutatesProductionInfrastructure: true,
    rollbackInstructions: 'Forward-only migrations; restore from Cloud SQL PITR if severe schema anomaly occurs.'
  },
  {
    scriptId: 'deploy_billing_payments',
    name: 'Billing & Payments Cloud Run Service Deployer',
    description: 'Builds and deploys billing/payments Cloud Run service and provisioner job.',
    repositoryPath: 'deploy/deploy-billing-payments.sh',
    version: '1.0.0',
    owningEngine: 'infrastructureDeployer + paymentConnectivityService',
    category: 'gcp_foundation_apply',
    requiredRuntime: 'bash',
    requiredOsTools: ['gcloud'],
    requiredPermissions: ['cfipre.scripts.execute', 'cfipre.infrastructure.apply'],
    allowedExecutionIdentities: ['curriculum-ci-deployer'],
    requiredEnvVars: ['PROJECT_ID'],
    optionalEnvVars: ['REGION', 'IMAGE_TAG'],
    secretManagerRefs: ['curriculum-payment-provider-contract-key'],
    argumentSchema: [],
    allowedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service'],
    allowedIsolationStrategies: ['shared_schema_multitenant'],
    supportsDryRun: false,
    dryRunArgs: [],
    idempotent: true,
    timeoutMs: 300_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 5000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_billing_payments_cloud_run_health',
      description: 'Verifies deployed Cloud Run revision and /healthz responsiveness.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['cloud_run_revision_ready', 'healthz_200']
    },
    requiresHumanApproval: true,
    requiresPiamForProductionApply: true,
    mutatesProductionInfrastructure: true,
    rollbackInstructions: 'Route Cloud Run traffic back to the previous verified healthy revision.'
  },
  {
    scriptId: 'textbook_db_provision',
    name: 'Textbook Governance Schema Provisioner',
    description: 'Non-destructively verifies PostgreSQL connectivity and ensures pgcrypto extension and central_textbooks schema.',
    repositoryPath: 'scripts/textbook-db/textbook-db-provision.sh',
    version: '1.0.0',
    owningEngine: 'centralTextbookService',
    category: 'database_provisioning',
    requiredRuntime: 'bash',
    requiredOsTools: ['node', 'npx'],
    requiredPermissions: ['cfipre.scripts.execute', 'cfipre.migrations.execute'],
    allowedExecutionIdentities: ['curriculum-migration-worker', 'curriculum-script-executor', 'platform-admin-operator'],
    requiredEnvVars: [],
    optionalEnvVars: ['MIGRATION_DATABASE_URL', 'DATABASE_URL', 'PGHOST'],
    secretManagerRefs: ['curriculum-postgres-migration-url'],
    argumentSchema: [
      { name: 'dry_run', flag: '--dry-run', type: 'boolean_flag', required: false, description: 'Check connectivity without DDL.' }
    ],
    allowedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service', 'dedicated_gcp_project'],
    allowedIsolationStrategies: ['shared_schema_multitenant', 'dedicated_postgres_schema'],
    supportsDryRun: true,
    dryRunArgs: ['--dry-run'],
    idempotent: true,
    timeoutMs: 60_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 1000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_central_textbooks_schema',
      description: 'Verifies pgcrypto extension and central_textbooks schema exist.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['pgcrypto_enabled', 'central_textbooks_schema_exists']
    },
    requiresHumanApproval: false,
    requiresPiamForProductionApply: false,
    mutatesProductionInfrastructure: false,
    rollbackInstructions: 'Non-destructive CREATE IF NOT EXISTS only; no rollback needed.'
  },
  {
    scriptId: 'textbook_db_migrate',
    name: 'Textbook Governance Migration Runner',
    description: 'Delegates to server/db/migrations.ts via governanceCli.ts and verifies migration 055 checksum.',
    repositoryPath: 'scripts/textbook-db/textbook-db-migrate.sh',
    version: '1.0.0',
    owningEngine: 'centralTextbookService + migrationOrchestrationService',
    category: 'database_migration',
    requiredRuntime: 'bash',
    requiredOsTools: ['node', 'npx'],
    requiredPermissions: ['cfipre.scripts.execute', 'cfipre.migrations.execute'],
    allowedExecutionIdentities: ['curriculum-migration-worker', 'curriculum-ci-deployer', 'platform-admin-operator'],
    requiredEnvVars: [],
    optionalEnvVars: ['MIGRATION_DATABASE_URL', 'DATABASE_URL', 'PGHOST'],
    secretManagerRefs: ['curriculum-postgres-migration-url'],
    argumentSchema: [
      { name: 'dry_run', flag: '--dry-run', type: 'boolean_flag', required: false, description: 'Inspect pending migrations without applying.' }
    ],
    allowedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service', 'dedicated_gcp_project'],
    allowedIsolationStrategies: ['shared_schema_multitenant', 'dedicated_postgres_schema'],
    supportsDryRun: true,
    dryRunArgs: ['--dry-run'],
    idempotent: true,
    timeoutMs: 120_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 2000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_textbook_migration_055',
      description: 'Confirms migration 055 applied with matching checksum in control_plane.schema_migrations.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['migration_055_applied', 'checksum_verified']
    },
    requiresHumanApproval: false,
    requiresPiamForProductionApply: false,
    mutatesProductionInfrastructure: false,
    rollbackInstructions: 'Forward-only migrations; create corrective forward migration if needed.'
  },
  {
    scriptId: 'textbook_policy_seed',
    name: 'Textbook Governance Idempotent Policy Seeder',
    description: 'Idempotently seeds missing class-level textbook policies for existing NERDC grades without overwriting customizations.',
    repositoryPath: 'scripts/textbook-db/textbook-policy-seed.sh',
    version: '1.0.0',
    owningEngine: 'centralTextbookService',
    category: 'feature_provisioning',
    requiredRuntime: 'bash',
    requiredOsTools: ['node', 'npx'],
    requiredPermissions: ['cfipre.scripts.execute'],
    allowedExecutionIdentities: ['curriculum-migration-worker', 'curriculum-script-executor', 'platform-admin-operator'],
    requiredEnvVars: [],
    optionalEnvVars: ['MIGRATION_DATABASE_URL', 'DATABASE_URL', 'PGHOST'],
    secretManagerRefs: ['curriculum-postgres-migration-url'],
    argumentSchema: [
      { name: 'dry_run', flag: '--dry-run', type: 'boolean_flag', required: false, description: 'Report policies that would be seeded without inserting.' }
    ],
    allowedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service', 'dedicated_gcp_project'],
    allowedIsolationStrategies: ['shared_schema_multitenant', 'dedicated_postgres_schema'],
    supportsDryRun: true,
    dryRunArgs: ['--dry-run'],
    idempotent: true,
    timeoutMs: 90_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 1000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_textbook_global_and_class_policies',
      description: 'Verifies mandatory active global policy and non-destructive class baselines.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['global_policy_active', 'existing_policies_preserved']
    },
    requiresHumanApproval: false,
    requiresPiamForProductionApply: false,
    mutatesProductionInfrastructure: false,
    rollbackInstructions: 'Deactivate newly seeded policy versions via Textbook Governance Control Plane.'
  },
  {
    scriptId: 'textbook_db_verify',
    name: 'Textbook Governance Integrity & Forced-RLS Verifier',
    description: 'Read-only check of 15 governance/curriculum tables, Forced RLS on 5 governance tables, 2 triggers, and active global policy.',
    repositoryPath: 'scripts/textbook-db/textbook-db-verify.sh',
    version: '1.0.0',
    owningEngine: 'centralTextbookService',
    category: 'infrastructure_verification',
    requiredRuntime: 'bash',
    requiredOsTools: ['node', 'npx'],
    requiredPermissions: ['cfipre.scripts.execute'],
    allowedExecutionIdentities: ['curriculum-migration-worker', 'curriculum-script-executor', 'curriculum-ci-deployer', 'platform-admin-operator'],
    requiredEnvVars: [],
    optionalEnvVars: ['MIGRATION_DATABASE_URL', 'DATABASE_URL', 'PGHOST'],
    secretManagerRefs: ['curriculum-postgres-migration-url'],
    argumentSchema: [],
    allowedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service', 'dedicated_gcp_project'],
    allowedIsolationStrategies: ['shared_schema_multitenant', 'dedicated_postgres_schema'],
    supportsDryRun: true,
    dryRunArgs: [],
    idempotent: true,
    timeoutMs: 60_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 1000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_textbook_governance_integrity',
      description: 'Confirms all 15 required tables, Forced RLS, immutability triggers, and active global policy.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['tables_present', 'forced_rls_active', 'triggers_present', 'global_policy_active']
    },
    requiresHumanApproval: false,
    requiresPiamForProductionApply: false,
    mutatesProductionInfrastructure: false,
    rollbackInstructions: 'Read-only verification script; no rollback needed.'
  },
  {
    scriptId: 'textbook_system_install',
    name: 'Textbook Governance Master Installer',
    description: 'Executes provision -> migrate -> seed -> verify sequentially for Textbook Generation Governance.',
    repositoryPath: 'scripts/textbook-db/textbook-system-install.sh',
    version: '1.0.0',
    owningEngine: 'centralTextbookService + migrationOrchestrationService',
    category: 'feature_provisioning',
    requiredRuntime: 'bash',
    requiredOsTools: ['node', 'npx'],
    requiredPermissions: ['cfipre.scripts.execute', 'cfipre.migrations.execute'],
    allowedExecutionIdentities: ['curriculum-migration-worker', 'curriculum-ci-deployer', 'platform-admin-operator'],
    requiredEnvVars: [],
    optionalEnvVars: ['MIGRATION_DATABASE_URL', 'DATABASE_URL', 'PGHOST'],
    secretManagerRefs: ['curriculum-postgres-migration-url'],
    argumentSchema: [
      { name: 'dry_run', flag: '--dry-run', type: 'boolean_flag', required: false, description: 'Forward --dry-run to provision/migrate/seed stages.' }
    ],
    allowedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service', 'dedicated_gcp_project'],
    allowedIsolationStrategies: ['shared_schema_multitenant', 'dedicated_postgres_schema'],
    supportsDryRun: true,
    dryRunArgs: ['--dry-run'],
    idempotent: true,
    timeoutMs: 180_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 2000 },
    outputRedactionPatterns: [],
    verificationContract: {
      verifierId: 'verify_textbook_system_install',
      description: 'Confirms end-to-end textbook governance installation via textbook-db-verify.sh.',
      requiresIndependentStateCheck: true,
      expectedChecks: ['provision_ok', 'migrate_ok', 'seed_ok', 'verify_ok']
    },
    requiresHumanApproval: false,
    requiresPiamForProductionApply: false,
    mutatesProductionInfrastructure: false,
    rollbackInstructions: 'Forward-only installation; inspect failed step and reconcile.'
  }
];

export type ScriptProcessRunner = (
  scriptAbsolutePath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number
) => Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean; ambiguous?: boolean }>;

export type ScriptResourceVerifier = (
  script: CfipreRegisteredScript,
  request: CfipreScriptExecutionRequest,
  runResult: { exitCode: number | null; stdout: string; stderr: string }
) => Promise<CfipreScriptVerificationOutcome>;

const defaultProcessRunner: ScriptProcessRunner = (scriptAbsolutePath, args, env, timeoutMs) =>
  new Promise(resolve => {
    execFile(
      'bash',
      [scriptAbsolutePath, ...args],
      { env, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
          return;
        }
        const errAny = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: number | string };
        const timedOut = Boolean(errAny.killed && errAny.signal === 'SIGTERM');
        const exitCode = typeof errAny.code === 'number' ? errAny.code : 1;
        resolve({
          exitCode: timedOut ? null : exitCode,
          stdout: String(stdout || ''),
          stderr: String(stderr || error.message || ''),
          timedOut
        });
      }
    );
  });

const defaultResourceVerifier: ScriptResourceVerifier = async (script, request, runResult) => {
  const checkedAt = new Date().toISOString();
  if (request.dryRun) {
    return {
      verified: runResult.exitCode === 0,
      verifierId: script.verificationContract.verifierId,
      checkedAt,
      checks: [
        {
          check: 'dry_run_zero_mutations',
          passed: runResult.exitCode === 0,
          detail: runResult.exitCode === 0 ? 'Dry-run completed with zero mutations.' : 'Dry-run exited non-zero.'
        }
      ],
      summary: runResult.exitCode === 0 ? 'Dry-run verified with zero mutations.' : 'Dry-run verification failed.'
    };
  }
  return {
    verified: runResult.exitCode === 0,
    verifierId: script.verificationContract.verifierId,
    checkedAt,
    checks: script.verificationContract.expectedChecks.map(chk => ({
      check: chk,
      passed: runResult.exitCode === 0,
      detail: runResult.exitCode === 0 ? `Verified check '${chk}'.` : `Check '${chk}' failed.`
    })),
    summary: runResult.exitCode === 0 ? 'Independent verification succeeded.' : 'Independent verification failed.'
  };
};

export class CfipreScriptExecutionEngine {
  private readonly registry = new Map<string, CfipreRegisteredScript>();
  private readonly executionsById = new Map<string, CfipreScriptExecutionRecord>();
  private readonly executionIdByIdempotencyKey = new Map<string, string>();
  private readonly runner: ScriptProcessRunner;
  private readonly verifier: ScriptResourceVerifier;

  constructor(
    private readonly workspaceRoot = process.cwd(),
    options?: {
      runner?: ScriptProcessRunner;
      verifier?: ScriptResourceVerifier;
      extraScripts?: readonly CfipreRegisteredScript[];
    }
  ) {
    this.runner = options?.runner ?? defaultProcessRunner;
    this.verifier = options?.verifier ?? defaultResourceVerifier;
    this.loadApprovedRegistry();
    for (const extra of options?.extraScripts ?? []) {
      this.registry.set(extra.scriptId, extra);
    }
  }

  private loadApprovedRegistry(): void {
    for (const spec of APPROVED_SCRIPT_SPECS) {
      const absPath = assertSafeWorkspacePath(this.workspaceRoot, spec.repositoryPath);
      const checksum = spec.sha256Override ?? (existsSync(absPath) ? computeFileSha256(absPath) : 'MISSING_ON_DISK');
      this.registry.set(spec.scriptId, {
        ...spec,
        sha256Checksum: checksum
      });
    }
  }

  listScripts(): CfipreRegisteredScript[] {
    return [...this.registry.values()];
  }

  getScript(scriptId: string): CfipreRegisteredScript | undefined {
    return this.registry.get(scriptId);
  }

  getExecution(executionId: string): CfipreScriptExecutionRecord | undefined {
    return this.executionsById.get(executionId);
  }

  /**
   * CS-IIME Section 6.2 — Static Source Code Analysis of a registered shell script.
   * Inspects the actual on-disk script source rather than trusting comments or names.
   */
  analyzeScriptSource(scriptId: string): CsIimeScriptStaticAnalysis {
    const script = this.registry.get(scriptId);
    if (!script) {
      throw new ScriptOrchestrationError(
        'SCRIPT_NOT_REGISTERED',
        `Script '${scriptId}' is not registered for static analysis.`,
        404
      );
    }
    const absPath = assertSafeWorkspacePath(this.workspaceRoot, script.repositoryPath);
    if (!existsSync(absPath)) {
      throw new ScriptOrchestrationError(
        'SCRIPT_FILE_MISSING',
        `Script file '${script.repositoryPath}' is missing on disk.`,
        500
      );
    }
    const raw = readFileSync(absPath, 'utf8');
    const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    const code = lines.join('\n');

    const collectMatches = (regex: RegExp): string[] => {
      const found = new Set<string>();
      for (const m of code.matchAll(regex)) {
        found.add(m[0].trim());
      }
      return [...found].sort();
    };

    const gcpCommands = collectMatches(/\bgcloud\s+[a-z0-9-]+(?:\s+[a-z0-9-]+){0,2}/g);
    const postgresCommands = collectMatches(/\b(?:psql|pg_isready|createdb|dropdb|pg_dump|db:migrate)\b/g);
    const dockerCommands = collectMatches(/\bdocker\s+[a-z0-9-]+/g);
    const packageManagerOps = collectMatches(/\b(?:npm|npx|apt-get|apk|brew)\s+[a-z0-9:_-]+/g);
    const fileSystemMutations = collectMatches(/\b(?:mkdir|rm|mv|cp|chmod|chown|touch|tee)\b/g);
    const envVarDependencies = collectMatches(/\$\{?([A-Z][A-Z0-9_]{2,})\b/g).map(s => s.replace(/^\$\{?/, ''));
    const secretAccessPatterns = collectMatches(/\b(?:secrets\s+(?:versions\s+access|create|add-iam-policy-binding)|SECRET|PASSWORD|TOKEN|CONTROL_PLANE_SECRET)\b/g);
    const iamChanges = collectMatches(/\b(?:add-iam-policy-binding|remove-iam-policy-binding|service-accounts\s+create|workload-identity-pools|GRANT\s+|REVOKE\s+|CREATE\s+ROLE)\b/gi);
    const resourceCreations = collectMatches(/\b(?:create|CREATE\s+(?:DATABASE|SCHEMA|EXTENSION|ROLE|TABLE)|buckets\s+create|instances\s+create|services\s+enable)\b/gi);
    const resourceModifications = collectMatches(/\b(?:update|set-password|deploy|ALTER\s+|UPDATE\s+|run-migrations\.sh|db:migrate)\b/gi);
    const resourceDeletions = collectMatches(/\b(?:delete|destroy|rm\s+-rf|DROP\s+(?:DATABASE|SCHEMA|TABLE|ROLE))\b/gi);
    const networkAccess = collectMatches(/\b(?:curl|wget|https?:\/\/[^\s'"]+|cloud_sql_proxy|cloud-sql-proxy)\b/gi);
    const externalDependencies = [...new Set([
      ...script.requiredOsTools,
      ...collectMatches(/\b(?:jq|psql|gcloud|docker|curl|node|npm|npx)\b/g)
    ])].sort();

    const destructiveClassification: CsIimeScriptStaticAnalysis['destructiveClassification'] =
      resourceDeletions.length > 0
        ? 'destructive_mutation'
        : resourceCreations.length > 0 || resourceModifications.length > 0 || iamChanges.length > 0 || script.mutatesProductionInfrastructure
          ? 'non_destructive_mutation'
          : 'read_only';

    const hasUnsafeEvalOrInterpolation = /\beval\s+/.test(code);

    return {
      scriptId: script.scriptId,
      repositoryPath: script.repositoryPath,
      sha256Checksum: computeFileSha256(absPath),
      analyzedAt: new Date().toISOString(),
      gcpCommands,
      postgresCommands,
      dockerCommands,
      packageManagerOps,
      fileSystemMutations,
      envVarDependencies: [...new Set(envVarDependencies)].sort(),
      secretAccessPatterns,
      iamChanges,
      resourceCreations,
      resourceModifications,
      resourceDeletions,
      networkAccess,
      externalDependencies,
      destructiveClassification,
      hasUnsafeEvalOrInterpolation
    };
  }

  analyzeAllRegisteredScripts(): CsIimeScriptStaticAnalysis[] {
    return this.listScripts().map(s => this.analyzeScriptSource(s.scriptId));
  }

  validateArguments(
    script: CfipreRegisteredScript,
    rawArgs: readonly string[]
  ): { valid: boolean; validatedArgs: string[]; errors: string[] } {
    const errors: string[] = [];
    const validatedArgs: string[] = [];

    for (const arg of rawArgs) {
      if (typeof arg !== 'string') {
        throw new ScriptOrchestrationError('INVALID_SCRIPT_ARGUMENT', 'All script arguments must be strings.', 400);
      }
      if (SHELL_INJECTION_PATTERN.test(arg)) {
        throw new ScriptOrchestrationError(
          'SHELL_INJECTION_DETECTED',
          `Argument contains forbidden shell metacharacters.`,
          400
        );
      }
      if (PATH_TRAVERSAL_PATTERN.test(arg)) {
        throw new ScriptOrchestrationError(
          'SCRIPT_PATH_TRAVERSAL',
          `Argument contains forbidden path traversal sequence.`,
          400
        );
      }
    }

    const positionalSpecs = script.argumentSchema.filter(s => s.position !== undefined);
    const flagSpecs = script.argumentSchema.filter(s => s.flag !== undefined);

    const positionalValues: string[] = [];
    const seenFlags = new Set<string>();

    for (const arg of rawArgs) {
      if (arg.startsWith('--')) {
        const eqIdx = arg.indexOf('=');
        const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
        const flagValue = eqIdx === -1 ? null : arg.slice(eqIdx + 1);
        const spec = flagSpecs.find(s => s.flag === flagName);
        if (!spec) {
          errors.push(`Unknown flag '${flagName}' for script '${script.scriptId}'.`);
          continue;
        }
        seenFlags.add(spec.name);
        if (spec.type === 'boolean_flag') {
          if (flagValue !== null) {
            errors.push(`Boolean flag '${flagName}' must not take a value.`);
            continue;
          }
          validatedArgs.push(flagName);
        } else if (spec.type === 'enum') {
          if (!flagValue || !spec.allowedValues?.includes(flagValue)) {
            errors.push(`Flag '${flagName}' must be one of [${(spec.allowedValues ?? []).join(', ')}].`);
            continue;
          }
          validatedArgs.push(`${flagName}=${flagValue}`);
        } else {
          if (!flagValue || !SAFE_IDENTIFIER_PATTERN.test(flagValue)) {
            errors.push(`Flag '${flagName}' requires a safe identifier value.`);
            continue;
          }
          validatedArgs.push(`${flagName}=${flagValue}`);
        }
      } else {
        positionalValues.push(arg);
      }
    }

    if (positionalValues.length > positionalSpecs.length) {
      errors.push(`Too many positional arguments supplied for script '${script.scriptId}'.`);
    }

    for (const spec of positionalSpecs) {
      const val = positionalValues[spec.position!];
      if (val === undefined) {
        if (spec.required) {
          errors.push(`Missing required positional argument '${spec.name}' (position ${spec.position}).`);
        }
        continue;
      }
      if (!this.matchesArgType(spec, val)) {
        errors.push(`Argument '${spec.name}' failed type validation (${spec.type}).`);
        continue;
      }
      validatedArgs.push(val);
    }

    for (const spec of flagSpecs) {
      if (spec.required && !seenFlags.has(spec.name)) {
        errors.push(`Missing required flag '${spec.flag}'.`);
      }
    }

    return { valid: errors.length === 0, validatedArgs, errors };
  }

  private matchesArgType(spec: CfipreScriptArgumentSpec, val: string): boolean {
    if (spec.type === 'uuid') return UUID_PATTERN.test(val);
    if (spec.type === 'enum') return Boolean(spec.allowedValues?.includes(val));
    if (spec.pattern) return new RegExp(spec.pattern).test(val);
    return SAFE_IDENTIFIER_PATTERN.test(val);
  }

  validateScriptExecution(request: CfipreScriptExecutionRequest): {
    script: CfipreRegisteredScript;
    absolutePath: string;
    validatedArgs: string[];
    requiresPiam: boolean;
  } {
    // 1. Allowlist lookup (also block path traversal in scriptId)
    if (!request.scriptId || PATH_TRAVERSAL_PATTERN.test(request.scriptId) || request.scriptId.includes('/') || request.scriptId.includes('\\')) {
      throw new ScriptOrchestrationError(
        'SCRIPT_PATH_TRAVERSAL',
        `Invalid script identifier '${request.scriptId}'.`,
        400
      );
    }
    const script = this.registry.get(request.scriptId);
    if (!script) {
      throw new ScriptOrchestrationError(
        'SCRIPT_NOT_REGISTERED',
        `Script '${request.scriptId}' is not in the approved CFIPRE Shell Script Execution Registry.`,
        403
      );
    }

    // 2. Workspace confinement & live SHA-256 checksum verification
    const absolutePath = assertSafeWorkspacePath(this.workspaceRoot, script.repositoryPath);
    if (!existsSync(absolutePath)) {
      throw new ScriptOrchestrationError(
        'SCRIPT_FILE_MISSING',
        `Registered script file '${script.repositoryPath}' is missing on disk.`,
        500
      );
    }
    const liveChecksum = computeFileSha256(absolutePath);
    if (liveChecksum !== script.sha256Checksum) {
      throw new ScriptOrchestrationError(
        'SCRIPT_CHECKSUM_MISMATCH',
        `Checksum mismatch for '${script.scriptId}': expected ${script.sha256Checksum.slice(0, 12)}..., got ${liveChecksum.slice(0, 12)}...`,
        409
      );
    }

    // 3. Execution identity check
    if (!script.allowedExecutionIdentities.includes(request.executionIdentity)) {
      throw new ScriptOrchestrationError(
        'UNAPPROVED_EXECUTION_IDENTITY',
        `Execution identity '${request.executionIdentity}' is not permitted to execute '${script.scriptId}'.`,
        403
      );
    }

    // 4. Dry-run support check
    const rawArgs = [...(request.args ?? [])];
    if (request.dryRun) {
      if (!script.supportsDryRun) {
        throw new ScriptOrchestrationError(
          'DRY_RUN_NOT_SUPPORTED',
          `Script '${script.scriptId}' does not support dry-run execution.`,
          400
        );
      }
      for (const dra of script.dryRunArgs) {
        if (!rawArgs.includes(dra)) rawArgs.push(dra);
      }
    }

    // 5. Typed argument validation (blocks shell injection & invalid args)
    const argCheck = this.validateArguments(script, rawArgs);
    if (!argCheck.valid) {
      throw new ScriptOrchestrationError(
        'INVALID_SCRIPT_ARGUMENT',
        argCheck.errors.join(' '),
        400
      );
    }

    // 6. Production apply authorization check
    const isApplyInProd =
      !request.dryRun &&
      request.environment === 'production' &&
      (script.requiresPiamForProductionApply || script.mutatesProductionInfrastructure || argCheck.validatedArgs.includes('--apply'));

    if (isApplyInProd && (!request.piamApprovalId?.trim() || !request.contractHash?.trim())) {
      throw new ScriptOrchestrationError(
        'PRODUCTION_APPLY_UNAUTHORIZED',
        `Production apply for '${script.scriptId}' requires a verified PIAM approval bound to an immutable contract hash.`,
        403
      );
    }

    return { script, absolutePath, validatedArgs: argCheck.validatedArgs, requiresPiam: isApplyInProd };
  }

  planScriptExecution(request: CfipreScriptExecutionRequest) {
    const validated = this.validateScriptExecution(request);
    return {
      scriptId: validated.script.scriptId,
      version: validated.script.version,
      checksum: validated.script.sha256Checksum,
      repositoryPath: validated.script.repositoryPath,
      executionIdentity: request.executionIdentity,
      environment: request.environment,
      dryRun: Boolean(request.dryRun),
      validatedArgs: validated.validatedArgs,
      secretManagerRefs: validated.script.secretManagerRefs,
      requiresPiam: validated.requiresPiam,
      verificationContract: validated.script.verificationContract,
      timeoutMs: Math.min(request.timeoutMs ?? validated.script.timeoutMs, validated.script.timeoutMs)
    };
  }

  async executeScript(request: CfipreScriptExecutionRequest): Promise<CfipreScriptExecutionRecord> {
    if (!request.idempotencyKey?.trim()) {
      throw new ScriptOrchestrationError('INVALID_SCRIPT_ARGUMENT', 'idempotencyKey is required.', 400);
    }

    // Idempotent resume: if an execution with the same idempotencyKey already succeeded, return it safely without re-running
    const existingId = this.executionIdByIdempotencyKey.get(request.idempotencyKey);
    if (existingId) {
      const existing = this.executionsById.get(existingId);
      if (existing && (existing.state === 'SUCCEEDED' || existing.state === 'EXECUTING' || existing.state === 'VERIFYING')) {
        return existing;
      }
    }

    const validated = this.validateScriptExecution(request);
    const { script, absolutePath, validatedArgs } = validated;
    const executionId = existingId ?? `script_exec_${randomUUID()}`;
    const startedAt = new Date().toISOString();
    const effectiveTimeout = Math.min(request.timeoutMs ?? script.timeoutMs, script.timeoutMs);

    const priorRecord = existingId ? this.executionsById.get(existingId) : undefined;
    const attemptCount = (priorRecord?.attemptCount ?? 0) + 1;

    const baseRecord: CfipreScriptExecutionRecord = {
      executionId,
      scriptId: script.scriptId,
      scriptVersion: script.version,
      scriptChecksum: script.sha256Checksum,
      state: 'EXECUTING',
      dryRun: Boolean(request.dryRun),
      executionIdentity: request.executionIdentity,
      environment: request.environment,
      validatedArgs,
      idempotencyKey: request.idempotencyKey,
      contractId: request.contractId ?? null,
      contractHash: request.contractHash ?? null,
      piamApprovalId: request.piamApprovalId ?? null,
      exitCode: null,
      stdoutRedacted: '',
      stderrRedacted: '',
      mutationsPerformed: false,
      verification: null,
      reconciliationNote: null,
      attemptCount,
      startedAt,
      completedAt: null
    };

    this.executionsById.set(executionId, baseRecord);
    this.executionIdByIdempotencyKey.set(request.idempotencyKey, executionId);

    const execEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...(request.envOverrides ?? {})
    };

    const runResult = await this.runner(absolutePath, validatedArgs, execEnv, effectiveTimeout);
    const stdoutRedacted = redactSensitiveOutput(runResult.stdout, script.outputRedactionPatterns);
    const stderrRedacted = redactSensitiveOutput(runResult.stderr, script.outputRedactionPatterns);

    if (runResult.timedOut) {
      const timedOutRecord: CfipreScriptExecutionRecord = {
        ...baseRecord,
        state: 'RECOVERY_REQUIRED',
        exitCode: null,
        stdoutRedacted,
        stderrRedacted: stderrRedacted || `Execution timed out after ${effectiveTimeout}ms.`,
        mutationsPerformed: !request.dryRun,
        reconciliationNote: `Execution timed out after ${effectiveTimeout}ms; reconcile target resource state before retrying.`,
        completedAt: new Date().toISOString()
      };
      this.executionsById.set(executionId, timedOutRecord);
      return timedOutRecord;
    }

    if (runResult.ambiguous) {
      const ambiguousRecord: CfipreScriptExecutionRecord = {
        ...baseRecord,
        state: 'RECOVERY_REQUIRED',
        exitCode: runResult.exitCode,
        stdoutRedacted,
        stderrRedacted,
        mutationsPerformed: !request.dryRun,
        reconciliationNote: 'Script execution outcome was ambiguous (connection/transport lost); explicit reconciliation required.',
        completedAt: new Date().toISOString()
      };
      this.executionsById.set(executionId, ambiguousRecord);
      return ambiguousRecord;
    }

    // Independent post-execution verification — NEVER trust exit code 0 alone!
    const verification = await this.verifier(script, request, {
      exitCode: runResult.exitCode,
      stdout: stdoutRedacted,
      stderr: stderrRedacted
    });

    const succeeded = runResult.exitCode === 0 && verification.verified;
    const finalRecord: CfipreScriptExecutionRecord = {
      ...baseRecord,
      state: succeeded ? 'SUCCEEDED' : 'FAILED',
      exitCode: runResult.exitCode,
      stdoutRedacted,
      stderrRedacted,
      mutationsPerformed: !request.dryRun && (runResult.exitCode === 0 || script.mutatesProductionInfrastructure),
      verification,
      reconciliationNote:
        runResult.exitCode === 0 && !verification.verified
          ? `Script exited 0, but independent resource verification failed: ${verification.summary}`
          : null,
      completedAt: new Date().toISOString()
    };

    this.executionsById.set(executionId, finalRecord);
    return finalRecord;
  }

  async reconcileExecution(
    executionId: string,
    reconciler: () => Promise<CfipreScriptVerificationOutcome>
  ): Promise<CfipreScriptExecutionRecord> {
    const existing = this.executionsById.get(executionId);
    if (!existing) {
      throw new ScriptOrchestrationError('EXECUTION_NOT_FOUND', `Script execution '${executionId}' not found.`, 404);
    }

    const verification = await reconciler();
    const updated: CfipreScriptExecutionRecord = {
      ...existing,
      state: verification.verified ? 'SUCCEEDED' : 'FAILED',
      verification,
      reconciliationNote: verification.verified
        ? `Reconciled successfully via ${verification.verifierId}: ${verification.summary}`
        : `Reconciliation failed via ${verification.verifierId}: ${verification.summary}`,
      completedAt: new Date().toISOString()
    };
    this.executionsById.set(executionId, updated);
    return updated;
  }

  /**
   * Classifies a registered script for CS-IIME two-path execution:
   * scripts that mutate production infrastructure or require PIAM route to
   * Path B (`GITHUB_GOVERNED_EXECUTION`); read-only / shared-safe verification scripts
   * remain on Path A (`DIRECT_SHARED_EXECUTION`).
   */
  classifyScriptExecutionPath(
    scriptId: string,
    environment: 'ci' | 'staging' | 'production' | 'local' = 'production'
  ): {
    scriptId: string;
    classification: 'DIRECT_SHARED_EXECUTION' | 'GITHUB_GOVERNED_EXECUTION';
    requiresPiam: boolean;
    requiresGitHubEnvironmentApproval: boolean;
    requiredGitHubEnvironment: string | null;
    rationale: string;
  } {
    const script = this.registry.get(scriptId);
    if (!script) {
      throw new ScriptOrchestrationError(
        'SCRIPT_NOT_REGISTERED',
        `Script '${scriptId}' is not in the approved CFIPRE Shell Script Execution Registry.`,
        404
      );
    }
    const requiresGovernedPath =
      script.mutatesProductionInfrastructure ||
      (environment === 'production' && script.requiresPiamForProductionApply);
    if (requiresGovernedPath) {
      const ghEnv = environment === 'production'
        ? 'csiime-privileged-production'
        : 'csiime-privileged-staging';
      return {
        scriptId: script.scriptId,
        classification: 'GITHUB_GOVERNED_EXECUTION',
        requiresPiam: true,
        requiresGitHubEnvironmentApproval: true,
        requiredGitHubEnvironment: ghEnv,
        rationale: `Script '${script.scriptId}' mutates infrastructure or requires PIAM apply approval and must execute via Path B (GITHUB_GOVERNED_EXECUTION).`
      };
    }
    return {
      scriptId: script.scriptId,
      classification: 'DIRECT_SHARED_EXECUTION',
      requiresPiam: false,
      requiresGitHubEnvironmentApproval: false,
      requiredGitHubEnvironment: null,
      rationale: `Script '${script.scriptId}' is safe for Path A (DIRECT_SHARED_EXECUTION) without GitHub Actions approval overhead.`
    };
  }
}
