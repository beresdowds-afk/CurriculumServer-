/**
 * CS-SCME — Fail-Closed 15-Point Commissioning Gate
 *
 * Enforces all 15 mandatory prerequisites from Section 8 of the Platform Governance
 * Consolidation & Production Readiness Remediation standard BEFORE any live
 * `curriculum-scme` deployment or commissioning is permitted.
 *
 * By design, this gate ALWAYS fails closed (`passed: false`, status `NOT_COMMISSIONED_BLOCKED`)
 * unless every single one of the 15 checks is explicitly verified AND human commissioning
 * approval is recorded (`SCME_COMMISSIONING_APPROVED=true` + non-empty `SCME_COMMISSIONING_APPROVAL_REF`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SCME_CANONICAL_DATABASE_NAME,
  SCME_CANONICAL_MIGRATION_SECRET_NAME,
  SCME_CANONICAL_RUNTIME_SECRET_NAME,
  SCME_DEFAULT_MAX_INSTANCES,
  SCME_MAX_ALLOWED_POOL_MAX
} from './scmeDatabaseRuntime';

export type ScmeCommissioningCheckId =
  | 'GATE_01_DEDICATED_CLOUD_SQL_DB_ON_EXISTING_SHARED_CORE'
  | 'GATE_02_RESTRICTED_NON_OWNER_SCME_DB_USER'
  | 'GATE_03_ZERO_SUPABASE_FALLBACK'
  | 'GATE_04_STANDALONE_SCHOOL_DB_SEPARATION_GUARD'
  | 'GATE_05_DEDICATED_SECRET_MANAGER_DB_SECRETS'
  | 'GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS'
  | 'GATE_07_CLOUD_KMS_MASTER_KEY_AND_IAM'
  | 'GATE_08_SCME_SCHEMA_MIGRATIONS_VERIFIED'
  | 'GATE_09_INTERNAL_INGRESS_AND_NO_UNAUTH_ACCESS'
  | 'GATE_10_OIDC_CALLER_ALLOWLIST_AND_INVOKER_IAM'
  | 'GATE_11_PIAM_AND_AUDIT_SEPARATION_OF_DUTIES'
  | 'GATE_12_SHARED_CORE_CONNECTION_POOL_BUDGET'
  | 'GATE_13_TENANT_CREDENTIAL_ISOLATION_VERIFIED'
  | 'GATE_14_SAFE_READYZ_AND_GRACEFUL_SHUTDOWN'
  | 'GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL';

export interface ScmeCommissioningCheckResult {
  id: ScmeCommissioningCheckId;
  description: string;
  passed: boolean;
  evidence: string;
}

export interface ScmeCommissioningGateInput {
  /** Repository root used to verify static manifest & code invariants. */
  repoRoot?: string;
  /** Runtime/CI environment carrying verified live prerequisite flags & human approval. */
  env?: NodeJS.ProcessEnv;
  /** Optional explicit live-environment evidence overrides (for programmatic verification & tests). */
  liveEvidence?: {
    dedicatedCloudSqlDbProvisionedOnExistingSharedCore?: boolean;
    dedicatedNonOwnerScmeRoleVerified?: boolean;
    dedicatedSecretManagerDbSecretsBound?: boolean;
    vaultAndControlPlaneSecretsBound?: boolean;
    kmsKeyAndRuntimeIamVerified?: boolean;
    scmeSchemaMigrationsApplied?: boolean;
    liveInternalIngressAndZeroPublicIamVerified?: boolean;
    oidcInvokerBindingVerified?: boolean;
    tenantCredentialIsolationTestsPassed?: boolean;
    humanCommissioningApproved?: boolean;
    humanApprovalRef?: string;
  };
}

export interface ScmeCommissioningGateReport {
  status: 'COMMISSIONING_APPROVED_AND_VERIFIED' | 'NOT_COMMISSIONED_BLOCKED';
  passed: boolean;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  checks: ScmeCommissioningCheckResult[];
  blockedReasons: string[];
  evaluatedAt: string;
}

function readOptionalFile(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function isEnvFlagTrue(env: NodeJS.ProcessEnv, key: string): boolean {
  return (env[key] || '').trim().toLowerCase() === 'true';
}

/**
 * Evaluates the full 15-point fail-closed SCME Commissioning Gate.
 */
export function evaluateScmeCommissioningGate(
  input: ScmeCommissioningGateInput = {}
): ScmeCommissioningGateReport {
  const repoRoot = input.repoRoot ?? process.cwd();
  const env = input.env ?? process.env;
  const live = input.liveEvidence ?? {};

  const scmeManifest = readOptionalFile(path.join(repoRoot, 'deploy/cloud-run/curriculum-scme-service.yaml'));
  const scmeDbRuntime = readOptionalFile(path.join(repoRoot, 'server/scme/scmeDatabaseRuntime.ts'));
  const scmeServer = readOptionalFile(path.join(repoRoot, 'apps/scme/server.ts'));
  const tenantProvisioner = readOptionalFile(path.join(repoRoot, 'server/tenantDatabaseProvisioner.ts'));

  const manifestHasCloudSql =
    /run\.googleapis\.com\/cloudsql-instances:\s*"?[a-z0-9-]+:[a-z0-9-]+:[a-z0-9-]+"?/.test(scmeManifest) &&
    /name:\s*DATABASE_PROVIDER[\s\S]{0,80}value:\s*"cloud_sql_postgres"/.test(scmeManifest) &&
    new RegExp(`name:\\s*SCME_DATABASE_NAME[\\s\\S]{0,80}value:\\s*"${SCME_CANONICAL_DATABASE_NAME}"`).test(scmeManifest);

  const manifestZeroSupabase =
    !scmeManifest.includes('supabase_postgres') &&
    !scmeManifest.includes('supavisor_transaction') &&
    !scmeManifest.includes('curriculum-postgres-runtime-url') &&
    scmeDbRuntime.includes("rawProvider !== 'cloud_sql_postgres'") &&
    scmeDbRuntime.includes('isSupabaseHostname');

  const manifestDedicatedDbSecret =
    scmeManifest.includes(`name: ${SCME_CANONICAL_RUNTIME_SECRET_NAME}`) &&
    !scmeManifest.includes('MIGRATION_DATABASE_URL');

  const manifestVaultAndControlPlaneSecrets =
    scmeManifest.includes('name: curriculum-scme-storage-vault-keys') &&
    scmeManifest.includes('name: curriculum-scme-storage-vault-active-key-id') &&
    scmeManifest.includes('name: CONTROL_PLANE_SECRET') &&
    scmeManifest.includes('name: curriculum-control-plane-secret');

  const manifestKmsWired =
    scmeManifest.includes('SCME_KMS_KEY_RESOURCE') &&
    scmeManifest.includes('curriculum-scme-master-key') &&
    scmeServer.includes('createProductionKmsEncryptionProvider');

  const manifestInternalIngress =
    /run\.googleapis\.com\/ingress:\s*internal/.test(scmeManifest) &&
    scmeManifest.includes('serviceAccountName: scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com');

  const manifestOidcAllowlist =
    scmeManifest.includes('SCME_SERVICE_AUDIENCE') &&
    scmeManifest.includes('SCME_ALLOWED_CALLER_SERVICE_ACCOUNTS') &&
    scmeManifest.includes('backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com') &&
    scmeServer.includes('createScmeOidcCallerMiddleware');

  const manifestPiamAndAuditSeparation =
    scmeManifest.includes('SCME_ENFORCE_IAM_VERIFICATION') &&
    !scmeManifest.includes('AUDIT_SIGNING_KMS_KEY_VERSION') &&
    !scmeManifest.includes('AUDIT_CHAIN_SECRET') &&
    scmeServer.includes('assertScmeNoAuditSigningPrivateKeyAccess');

  const poolMaxMatch = scmeManifest.match(/name:\s*PG_POOL_MAX\s*\n\s*value:\s*"(\d+)"/);
  const maxScaleMatch = scmeManifest.match(/autoscaling\.knative\.dev\/maxScale:\s*"(\d+)"/);
  const poolMax = poolMaxMatch ? Number(poolMaxMatch[1]) : Number.NaN;
  const maxScale = maxScaleMatch ? Number(maxScaleMatch[1]) : Number.NaN;
  const poolBudgetValid =
    Number.isInteger(poolMax) &&
    poolMax >= 1 &&
    poolMax <= SCME_MAX_ALLOWED_POOL_MAX &&
    Number.isInteger(maxScale) &&
    maxScale >= 1 &&
    maxScale <= SCME_DEFAULT_MAX_INSTANCES &&
    poolMax * maxScale <= 18;

  const schoolSeparationGuardPresent =
    tenantProvisioner.includes('RESERVED_SCME_DATABASE_NAMES') &&
    tenantProvisioner.includes(SCME_CANONICAL_DATABASE_NAME) &&
    scmeDbRuntime.includes('STANDALONE_SCHOOL_DATABASE_NAME_RE');

  const safeReadyzAndShutdownPresent =
    scmeManifest.includes('path: /readyz') &&
    scmeServer.includes("app.get('/readyz'") &&
    scmeServer.includes("process.once('SIGTERM'");

  const liveDbProvisioned =
    live.dedicatedCloudSqlDbProvisionedOnExistingSharedCore ??
    isEnvFlagTrue(env, 'SCME_LIVE_DEDICATED_CLOUD_SQL_DB_VERIFIED');
  const liveRoleVerified =
    live.dedicatedNonOwnerScmeRoleVerified ??
    isEnvFlagTrue(env, 'SCME_LIVE_RESTRICTED_DB_USER_VERIFIED');
  const liveDbSecretsBound =
    live.dedicatedSecretManagerDbSecretsBound ??
    isEnvFlagTrue(env, 'SCME_LIVE_DEDICATED_DB_SECRETS_VERIFIED');
  const liveVaultSecretsBound =
    live.vaultAndControlPlaneSecretsBound ??
    isEnvFlagTrue(env, 'SCME_LIVE_VAULT_SECRETS_VERIFIED');
  const liveKmsVerified =
    live.kmsKeyAndRuntimeIamVerified ??
    isEnvFlagTrue(env, 'SCME_LIVE_KMS_AND_IAM_VERIFIED');
  const liveMigrationsApplied =
    live.scmeSchemaMigrationsApplied ??
    isEnvFlagTrue(env, 'SCME_LIVE_MIGRATIONS_VERIFIED');
  const liveIngressVerified =
    live.liveInternalIngressAndZeroPublicIamVerified ??
    isEnvFlagTrue(env, 'SCME_LIVE_INTERNAL_INGRESS_VERIFIED');
  const liveOidcVerified =
    live.oidcInvokerBindingVerified ??
    isEnvFlagTrue(env, 'SCME_LIVE_OIDC_INVOKER_VERIFIED');
  const liveIsolationVerified =
    live.tenantCredentialIsolationTestsPassed ??
    isEnvFlagTrue(env, 'SCME_TENANT_ISOLATION_TESTS_VERIFIED');

  const approvalRef = (live.humanApprovalRef ?? env.SCME_COMMISSIONING_APPROVAL_REF ?? '').trim();
  const humanApproved =
    (live.humanCommissioningApproved ?? isEnvFlagTrue(env, 'SCME_COMMISSIONING_APPROVED')) &&
    Boolean(approvalRef) &&
    approvalRef.toUpperCase() !== 'UNSET' &&
    approvalRef.toUpperCase() !== 'PENDING';

  const checks: ScmeCommissioningCheckResult[] = [
    {
      id: 'GATE_01_DEDICATED_CLOUD_SQL_DB_ON_EXISTING_SHARED_CORE',
      description: `Dedicated Cloud SQL PostgreSQL 17 database (${SCME_CANONICAL_DATABASE_NAME}) provisioned on existing shared-core instance`,
      passed: manifestHasCloudSql && liveDbProvisioned,
      evidence: !manifestHasCloudSql
        ? 'Manifest missing cloud_sql_postgres / cloudsql-instances / curriculum_scme declaration.'
        : liveDbProvisioned
          ? 'Manifest configured and live dedicated Cloud SQL DB on existing shared-core instance verified.'
          : 'UNVERIFIED: Live dedicated Cloud SQL database provisioning on existing shared-core instance not verified.'
    },
    {
      id: 'GATE_02_RESTRICTED_NON_OWNER_SCME_DB_USER',
      description: 'Dedicated restricted non-owner SCME DB runtime user (NOBYPASSRLS, non-superuser) separated from scme_migrator',
      passed: scmeDbRuntime.includes('PROHIBITED_SCME_DB_USERS') && liveRoleVerified,
      evidence: liveRoleVerified
        ? 'Runtime role guard active and live restricted SCME DB user verified.'
        : 'UNVERIFIED: Live restricted non-owner SCME DB runtime role (e.g. scme_runtime_user) not verified.'
    },
    {
      id: 'GATE_03_ZERO_SUPABASE_FALLBACK',
      description: 'Zero Supabase fallback enforced in SCME runtime and Cloud Run manifest',
      passed: manifestZeroSupabase,
      evidence: manifestZeroSupabase
        ? 'SCME manifest and runtime unconditionally reject Supabase/Supavisor endpoints.'
        : 'BLOCKED: Supabase fallback or central Supabase secret reference detected in SCME.'
    },
    {
      id: 'GATE_04_STANDALONE_SCHOOL_DB_SEPARATION_GUARD',
      description: 'Standalone school-instance DB provisioning explicitly blocked from colliding with curriculum_scme or SCME DB roles',
      passed: schoolSeparationGuardPresent,
      evidence: schoolSeparationGuardPresent
        ? 'Bidirectional separation guard active in tenantDatabaseProvisioner.ts and scmeDatabaseRuntime.ts.'
        : 'BLOCKED: Standalone school-instance DB separation guard is incomplete.'
    },
    {
      id: 'GATE_05_DEDICATED_SECRET_MANAGER_DB_SECRETS',
      description: `Dedicated Secret Manager DB secrets (${SCME_CANONICAL_RUNTIME_SECRET_NAME} & ${SCME_CANONICAL_MIGRATION_SECRET_NAME}) reconciled and distinct from central Supabase`,
      passed: manifestDedicatedDbSecret && liveDbSecretsBound,
      evidence: !manifestDedicatedDbSecret
        ? `Manifest missing ${SCME_CANONICAL_RUNTIME_SECRET_NAME} or exposing MIGRATION_DATABASE_URL.`
        : liveDbSecretsBound
          ? `Live ${SCME_CANONICAL_RUNTIME_SECRET_NAME} and ${SCME_CANONICAL_MIGRATION_SECRET_NAME} verified.`
          : `UNVERIFIED: Live Secret Manager secret ${SCME_CANONICAL_RUNTIME_SECRET_NAME} not verified.`
    },
    {
      id: 'GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS',
      description: 'SCME vault and control-plane Secret Manager bindings verified (storage-vault-keys, active-key-id, CONTROL_PLANE_SECRET)',
      passed: manifestVaultAndControlPlaneSecrets && liveVaultSecretsBound,
      evidence: !manifestVaultAndControlPlaneSecrets
        ? 'Manifest missing required SCME vault or CONTROL_PLANE_SECRET bindings.'
        : liveVaultSecretsBound
          ? 'Live SCME vault and control-plane Secret Manager bindings verified.'
          : 'UNVERIFIED: Live SCME vault and control-plane Secret Manager bindings not verified.'
    },
    {
      id: 'GATE_07_CLOUD_KMS_MASTER_KEY_AND_IAM',
      description: 'Cloud KMS master key (curriculum-scme-master-key) and scme-runtime encrypter/decrypter IAM verified',
      passed: manifestKmsWired && liveKmsVerified,
      evidence: !manifestKmsWired
        ? 'SCME manifest or server missing fail-closed KMS wiring.'
        : liveKmsVerified
          ? 'Live Cloud KMS master key and scme-runtime IAM verified.'
          : 'UNVERIFIED: Live Cloud KMS key resource and scme-runtime IAM binding not verified.'
    },
    {
      id: 'GATE_08_SCME_SCHEMA_MIGRATIONS_VERIFIED',
      description: `SCME schema migrations applied to dedicated ${SCME_CANONICAL_DATABASE_NAME} DB via separate migration credential`,
      passed: liveMigrationsApplied,
      evidence: liveMigrationsApplied
        ? `SCME schema migrations verified on dedicated ${SCME_CANONICAL_DATABASE_NAME} database.`
        : `UNVERIFIED: Live SCME schema migrations on dedicated ${SCME_CANONICAL_DATABASE_NAME} database not verified.`
    },
    {
      id: 'GATE_09_INTERNAL_INGRESS_AND_NO_UNAUTH_ACCESS',
      description: 'Cloud Run curriculum-scme configured with internal-only ingress and zero allUsers/allAuthenticatedUsers IAM',
      passed: manifestInternalIngress && liveIngressVerified,
      evidence: !manifestInternalIngress
        ? 'Manifest missing internal ingress or canonical scme-runtime service account.'
        : liveIngressVerified
          ? 'Live Cloud Run internal ingress and zero public IAM bindings verified.'
          : 'UNVERIFIED: Live Cloud Run ingress and IAM policy not verified.'
    },
    {
      id: 'GATE_10_OIDC_CALLER_ALLOWLIST_AND_INVOKER_IAM',
      description: 'Backend-to-SCME OIDC caller allowlist (backend-runtime) and roles/run.invoker verified',
      passed: manifestOidcAllowlist && liveOidcVerified,
      evidence: !manifestOidcAllowlist
        ? 'Manifest or server missing OIDC audience/caller allowlist enforcement.'
        : liveOidcVerified
          ? 'Live backend-runtime OIDC caller allowlist and roles/run.invoker verified.'
          : 'UNVERIFIED: Live backend-runtime roles/run.invoker IAM binding not verified.'
    },
    {
      id: 'GATE_11_PIAM_AND_AUDIT_SEPARATION_OF_DUTIES',
      description: 'Independent PIAM enforcement and central audit-signing separation of duties verified',
      passed: manifestPiamAndAuditSeparation,
      evidence: manifestPiamAndAuditSeparation
        ? 'PIAM verification enabled and zero central audit-signing private key access enforced.'
        : 'BLOCKED: PIAM enforcement or audit-signing separation of duties violated.'
    },
    {
      id: 'GATE_12_SHARED_CORE_CONNECTION_POOL_BUDGET',
      description: `Shared-core Cloud SQL connection budget enforced (PG_POOL_MAX <= ${SCME_MAX_ALLOWED_POOL_MAX}, maxScale <= ${SCME_DEFAULT_MAX_INSTANCES}, <= 18 total)`,
      passed: poolBudgetValid,
      evidence: poolBudgetValid
        ? `Manifest pool budget verified: maxScale=${maxScale} x PG_POOL_MAX=${poolMax} = ${maxScale * poolMax} <= 18.`
        : `BLOCKED: Manifest pool budget invalid (maxScale=${String(maxScale)}, PG_POOL_MAX=${String(poolMax)}).`
    },
    {
      id: 'GATE_13_TENANT_CREDENTIAL_ISOLATION_VERIFIED',
      description: 'Tenant/school credential isolation and cross-tenant negative security tests verified',
      passed: liveIsolationVerified,
      evidence: liveIsolationVerified
        ? 'Tenant credential isolation and negative security test suite verified.'
        : 'UNVERIFIED: Tenant credential isolation verification flag not attested for commissioning.'
    },
    {
      id: 'GATE_14_SAFE_READYZ_AND_GRACEFUL_SHUTDOWN',
      description: 'Fail-closed /readyz startup probe and deterministic SIGTERM graceful shutdown verified',
      passed: safeReadyzAndShutdownPresent,
      evidence: safeReadyzAndShutdownPresent
        ? '/readyz startupProbe and SIGTERM graceful drain verified in manifest and server.'
        : 'BLOCKED: Safe /readyz probe or SIGTERM shutdown wiring missing.'
    },
    {
      id: 'GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL',
      description: 'Explicit human commissioning approval recorded (SCME_COMMISSIONING_APPROVED=true + approval reference)',
      passed: humanApproved,
      evidence: humanApproved
        ? `Explicit human commissioning approval recorded (ref=${approvalRef}).`
        : 'PENDING HUMAN APPROVAL: SCME_COMMISSIONING_APPROVED=true and non-empty SCME_COMMISSIONING_APPROVAL_REF are required.'
    }
  ];

  const blockedReasons = checks
    .filter(c => !c.passed)
    .map(c => `[${c.id}] ${c.evidence}`);

  const passedChecks = checks.filter(c => c.passed).length;
  const failedChecks = checks.length - passedChecks;
  const passed = failedChecks === 0;

  return {
    status: passed ? 'COMMISSIONING_APPROVED_AND_VERIFIED' : 'NOT_COMMISSIONED_BLOCKED',
    passed,
    totalChecks: checks.length,
    passedChecks,
    failedChecks,
    checks,
    blockedReasons,
    evaluatedAt: new Date().toISOString()
  };
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const report = evaluateScmeCommissioningGate();
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) {
    console.error(
      `FAIL-CLOSED SCME COMMISSIONING GATE BLOCKED (${report.failedChecks}/${report.totalChecks} checks failed or unverified).`
    );
    process.exit(1);
  }
}
