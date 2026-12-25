/**
 * Curriculum Server — Stage 7 Production Secrets, Supabase Credentials,
 * GCP Secret Manager, Cloud KMS & Security Configuration Governance Auditor.
 *
 * Strictly read-only, deterministic repository & configuration verifier:
 *  - Performs ZERO live GCP/Supabase mutations
 *  - Never prints or logs secret values
 *  - Verifies Cloud Run manifests, `.env.example`, migration scripts, backup
 *    encryption isolation, KMS key-ring consistency, frontend secret isolation,
 *    third-party credential exclusion, and register completeness
 *  - Computes an honest Section 17 Stage 7 Final Readiness Verdict that NEVER
 *    declares READY FOR PRODUCTION ACTIVATION without verified live secrets,
 *    IAM, KMS, and live PostgreSQL/Supavisor acceptance evidence.
 */

import fs from 'node:fs';
import path from 'node:path';

export type Stage7ReadinessVerdict =
  | 'READY FOR PRODUCTION SECRETS CONFIGURATION'
  | 'SECRETS CONFIGURED — DATABASE ACCEPTANCE OUTSTANDING'
  | 'CONDITIONALLY READY FOR PRODUCTION ACTIVATION'
  | 'READY FOR PRODUCTION ACTIVATION'
  | 'NOT READY';

export type Stage7ResourceStatus =
  | 'already_existed_and_verified'
  | 'newly_created_and_verified'
  | 'exists_but_not_yet_verified'
  | 'not_created_approval_required'
  | 'not_required_by_current_implementation'
  | 'deferred_to_future_integration_stage';

export interface Stage7LiveVerificationState {
  readonly liveSecretsPopulatedAndVerified: boolean;
  readonly liveKmsVerified: boolean;
  readonly liveIamVerified: boolean;
  readonly liveGoogleSsoVerified: boolean;
  readonly livePostgresSupavisorAcceptancePassed: boolean;
  readonly externalOperationalApprovalsComplete: boolean;
}

export interface Stage7ManifestSecretFinding {
  readonly manifestFile: string;
  readonly serviceAccount: string | null;
  readonly mountedSecrets: readonly string[];
  readonly violations: readonly string[];
}

export interface Stage7AuditReport {
  readonly compliantForConfiguration: boolean;
  readonly verdict: Stage7ReadinessVerdict;
  readonly checkedManifests: readonly Stage7ManifestSecretFinding[];
  readonly violations: readonly string[];
  readonly warnings: readonly string[];
  readonly canonicalKmsResources: {
    readonly scmeMasterKey: string;
    readonly auditSigningKey: string;
  };
}

export const CANONICAL_STAGE7_PROJECT_ID = 'curious-subject-477114-e4';
export const CANONICAL_STAGE7_REGION = 'europe-west1';
export const CANONICAL_SCME_KMS_KEY_RESOURCE =
  'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key';
export const CANONICAL_AUDIT_SIGNING_KMS_KEY_RESOURCE =
  'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-audit-signing/cryptoKeys/central-audit-ledger-signer';

const CORE_BACKEND_MANIFEST = 'deploy/cloud-run/unified-backend-service.yaml';
const CORE_SCME_MANIFEST = 'deploy/cloud-run/curriculum-scme-service.yaml';
const FRONTEND_MANIFESTS = [
  'deploy/cloud-run/curriculum-server-service.yaml',
  'deploy/cloud-run/curriculum-flow-service.yaml'
] as const;

const REQUIRED_UNIFIED_BACKEND_SECRETS = [
  'curriculum-postgres-runtime-url',
  'curriculum-control-plane-secret',
  'curriculum-platform-admin-credentials',
  'curriculum-google-oidc-client-id',
  'curriculum-google-oidc-client-secret'
] as const;

const REQUIRED_SCME_SECRETS = [
  'curriculum-scme-postgres-runtime-url',
  'curriculum-control-plane-secret',
  'curriculum-scme-storage-vault-keys',
  'curriculum-scme-storage-vault-active-key-id'
] as const;

const FORBIDDEN_IN_ANY_RUNTIME_MANIFEST = [
  'MIGRATION_DATABASE_URL',
  'curriculum-postgres-migration-url',
  'curriculum-scme-postgres-migration-url',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_ANON_KEY',
  'SUPABASE_ACCESS_TOKEN',
  'INTERNAL_SERVICE_KEY',
  'TENANT_PROVISIONER_CONTRACT_SIGNING_KEY',
  'curriculum-tenant-provisioner-contract-key',
  'AUDIT_CHAIN_SECRET',
  'curriculum-audit-chain-secret'
] as const;

const FORBIDDEN_THIRD_PARTY_SECRETS_IN_CORE_RUNTIME = [
  'PAYSTACK_SECRET_KEY',
  'OPAY_SECRET_KEY',
  'SENDCHAMP_API_KEY',
  'TERMII_API_KEY',
  'META_WHATSAPP_ACCESS_TOKEN',
  'INVITATION_EMAIL_API_KEY',
  'TRANSPORT_TELEMETRY_HMAC_SECRET',
  'curriculum-transport-telemetry-hmac',
  'GEMINI_API_KEY'
] as const;

const FORBIDDEN_IN_SCME_MANIFEST = [
  'curriculum-postgres-runtime-url',
  'supabase_postgres',
  'supavisor_transaction',
  'AUDIT_SIGNING_KMS_KEY_RESOURCE',
  'AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION',
  'AUDIT_SIGNING_KMS_KEY_VERSION',
  'central-audit-ledger-signer',
  'PLATFORM_ADMIN_CREDENTIALS_JSON',
  'curriculum-platform-admin-credentials',
  'GOOGLE_OIDC_CLIENT_SECRET',
  'curriculum-google-oidc-client-secret',
  'BACKUP_ENCRYPTION_KEY',
  'curriculum-backup-encryption-key'
] as const;

const LITERAL_SECRET_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: 'Supabase personal access token', pattern: /\bsbp_[A-Za-z0-9_-]{16,}\b/ },
  { name: 'Supabase secret key', pattern: /\bsb_secret_[A-Za-z0-9_-]{16,}\b/ },
  { name: 'Google API key literal', pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: 'Private key PEM block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'Embedded PostgreSQL credential URL', pattern: /postgres(?:ql)?:\/\/[^:\s'"<>]+:[^@\s'"<>]{6,}@[^/\s'"<>]+/i }
];

function readTextIfExists(repoRoot: string, relativePath: string): string | null {
  const fullPath = path.join(repoRoot, relativePath);
  if (!fs.existsSync(fullPath)) return null;
  return fs.readFileSync(fullPath, 'utf8');
}

function extractMountedSecretNames(yamlText: string): string[] {
  const secrets = new Set<string>();
  const lines = yamlText.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('secretKeyRef:')) {
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j += 1) {
        const m = /^\s*(?:name|secret):\s*['"]?([A-Za-z0-9_-]+)['"]?/.exec(lines[j]);
        if (m) {
          secrets.add(m[1]);
          break;
        }
      }
    }
  }
  return [...secrets].sort();
}

function extractServiceAccount(yamlText: string): string | null {
  const match = /^\s*(?:serviceAccountName|serviceAccount):\s*['"]?([^\s'"]+)['"]?/m.exec(yamlText);
  return match ? match[1] : null;
}

function stripYamlComments(yamlText: string): string {
  return yamlText
    .split('\n')
    .filter(line => !line.trim().startsWith('#'))
    .join('\n');
}

export function determineStage7ReadinessVerdict(
  repoCompliant: boolean,
  liveState: Stage7LiveVerificationState
): Stage7ReadinessVerdict {
  if (!repoCompliant) {
    return 'NOT READY';
  }

  const allCoreLiveSecretsReady =
    liveState.liveSecretsPopulatedAndVerified &&
    liveState.liveKmsVerified &&
    liveState.liveIamVerified &&
    liveState.liveGoogleSsoVerified;

  if (!allCoreLiveSecretsReady) {
    return 'READY FOR PRODUCTION SECRETS CONFIGURATION';
  }

  if (!liveState.livePostgresSupavisorAcceptancePassed) {
    return 'SECRETS CONFIGURED — DATABASE ACCEPTANCE OUTSTANDING';
  }

  if (!liveState.externalOperationalApprovalsComplete) {
    return 'CONDITIONALLY READY FOR PRODUCTION ACTIVATION';
  }

  return 'READY FOR PRODUCTION ACTIVATION';
}

export function auditStage7ProductionSecretsRepository(
  repoRoot: string = process.cwd(),
  liveState: Stage7LiveVerificationState = {
    liveSecretsPopulatedAndVerified: false,
    liveKmsVerified: false,
    liveIamVerified: false,
    liveGoogleSsoVerified: false,
    livePostgresSupavisorAcceptancePassed: false,
    externalOperationalApprovalsComplete: false
  }
): Stage7AuditReport {
  const violations: string[] = [];
  const warnings: string[] = [];
  const checkedManifests: Stage7ManifestSecretFinding[] = [];

  // 1. Inspect core Cloud Run runtime manifests (unified-backend & curriculum-scme)
  for (const manifestRel of [CORE_BACKEND_MANIFEST, CORE_SCME_MANIFEST, ...FRONTEND_MANIFESTS]) {
    const raw = readTextIfExists(repoRoot, manifestRel);
    const localViolations: string[] = [];
    if (!raw) {
      localViolations.push(`Required Cloud Run manifest '${manifestRel}' is missing.`);
      checkedManifests.push({
        manifestFile: manifestRel,
        serviceAccount: null,
        mountedSecrets: [],
        violations: localViolations
      });
      violations.push(...localViolations);
      continue;
    }

    const activeYaml = stripYamlComments(raw);
    const serviceAccount = extractServiceAccount(activeYaml);
    const mountedSecrets = extractMountedSecretNames(activeYaml);

    if (!serviceAccount) {
      localViolations.push(`${manifestRel} is missing serviceAccountName.`);
    }

    // Forbidden secrets in ANY runtime manifest
    for (const forbidden of FORBIDDEN_IN_ANY_RUNTIME_MANIFEST) {
      if (activeYaml.includes(forbidden)) {
        localViolations.push(`${manifestRel} illegally references forbidden runtime credential '${forbidden}'.`);
      }
    }

    // No third-party integration credentials in core Stage 7 runtime manifests
    for (const thirdParty of FORBIDDEN_THIRD_PARTY_SECRETS_IN_CORE_RUNTIME) {
      if (activeYaml.includes(thirdParty)) {
        localViolations.push(`${manifestRel} contains excluded third-party credential '${thirdParty}' during Stage 7.`);
      }
    }

    // Central Supabase runtime & frontends must NEVER attach Cloud SQL; SCME MUST attach its dedicated Cloud SQL instance
    if (manifestRel !== CORE_SCME_MANIFEST && /cloudsql-instances/i.test(activeYaml)) {
      localViolations.push(`${manifestRel} contains a Cloud SQL attachment, violating approved central Supabase PostgreSQL architecture.`);
    }
    if (manifestRel === CORE_SCME_MANIFEST && !/run\.googleapis\.com\/cloudsql-instances/i.test(activeYaml)) {
      localViolations.push(`${manifestRel} must attach the dedicated SCME Cloud SQL instance (curriculum-scme-postgres) for curriculum_scme.`);
    }

    // No hardcoded literal secrets
    for (const check of LITERAL_SECRET_PATTERNS) {
      if (check.pattern.test(raw)) {
        localViolations.push(`${manifestRel} contains potential literal secret (${check.name}).`);
      }
    }

    // Specific manifest checks
    if (manifestRel === CORE_BACKEND_MANIFEST) {
      if (serviceAccount !== `backend-runtime@${CANONICAL_STAGE7_PROJECT_ID}.iam.gserviceaccount.com`) {
        localViolations.push(`${manifestRel} must use backend-runtime@${CANONICAL_STAGE7_PROJECT_ID}.iam.gserviceaccount.com.`);
      }
      for (const reqSecret of REQUIRED_UNIFIED_BACKEND_SECRETS) {
        if (!mountedSecrets.includes(reqSecret)) {
          localViolations.push(`${manifestRel} is missing required Stage 7 secret mount '${reqSecret}'.`);
        }
      }
      if (!activeYaml.includes('value: "supabase_postgres"')) {
        localViolations.push(`${manifestRel} must set DATABASE_PROVIDER="supabase_postgres".`);
      }
      if (!activeYaml.includes('value: "supavisor_transaction"')) {
        localViolations.push(`${manifestRel} must set DATABASE_POOL_MODE="supavisor_transaction".`);
      }
      if (!activeYaml.includes('value: "verify-full"')) {
        localViolations.push(`${manifestRel} must set PGSSLMODE="verify-full".`);
      }
      if (!activeYaml.includes(CANONICAL_AUDIT_SIGNING_KMS_KEY_RESOURCE)) {
        localViolations.push(`${manifestRel} must reference canonical audit-signing KMS resource '${CANONICAL_AUDIT_SIGNING_KMS_KEY_RESOURCE}'.`);
      }
      if (activeYaml.includes('curriculum-audit-ring')) {
        localViolations.push(`${manifestRel} contains drifted key ring 'curriculum-audit-ring' instead of 'curriculum-audit-signing'.`);
      }
      if (activeYaml.includes('BACKUP_ENCRYPTION_KEY') || mountedSecrets.includes('curriculum-backup-encryption-key')) {
        localViolations.push(`${manifestRel} must not mount BACKUP_ENCRYPTION_KEY onto unified-backend (reserved for dedicated backup/restore worker).`);
      }
    }

    if (manifestRel === CORE_SCME_MANIFEST) {
      if (serviceAccount !== `scme-runtime@${CANONICAL_STAGE7_PROJECT_ID}.iam.gserviceaccount.com`) {
        localViolations.push(`${manifestRel} must use scme-runtime@${CANONICAL_STAGE7_PROJECT_ID}.iam.gserviceaccount.com.`);
      }
      if (!/run\.googleapis\.com\/ingress:\s*internal/.test(activeYaml)) {
        localViolations.push(`${manifestRel} must enforce run.googleapis.com/ingress: internal.`);
      }
      for (const reqSecret of REQUIRED_SCME_SECRETS) {
        if (!mountedSecrets.includes(reqSecret)) {
          localViolations.push(`${manifestRel} is missing required SCME secret mount '${reqSecret}'.`);
        }
      }
      if (!activeYaml.includes(CANONICAL_SCME_KMS_KEY_RESOURCE)) {
        localViolations.push(`${manifestRel} must reference canonical SCME KMS resource '${CANONICAL_SCME_KMS_KEY_RESOURCE}'.`);
      }
      for (const forbiddenScme of FORBIDDEN_IN_SCME_MANIFEST) {
        if (activeYaml.includes(forbiddenScme)) {
          localViolations.push(`${manifestRel} violates separation of duties by referencing '${forbiddenScme}'.`);
        }
      }
    }

    if ((FRONTEND_MANIFESTS as readonly string[]).includes(manifestRel)) {
      if (mountedSecrets.length > 0) {
        localViolations.push(
          `Frontend manifest ${manifestRel} must NOT mount privileged Secret Manager secrets (found: ${mountedSecrets.join(', ')}).`
        );
      }
      if (/DATABASE_URL|GOOGLE_OIDC_CLIENT_SECRET|CONTROL_PLANE_SECRET|PLATFORM_ADMIN_CREDENTIALS_JSON|STORAGE_VAULT_KEYS/.test(activeYaml)) {
        localViolations.push(`Frontend manifest ${manifestRel} references privileged backend/database credential env vars.`);
      }
    }

    checkedManifests.push({
      manifestFile: manifestRel,
      serviceAccount,
      mountedSecrets,
      violations: localViolations
    });
    violations.push(...localViolations);
  }

  // 2. Verify authoritative Stage 7 register and reconciled legacy register
  const stage7Register = readTextIfExists(
    repoRoot,
    'docs/infrastructure/PRODUCTION_SECRETS_AND_CREDENTIALS_REGISTER.md'
  );
  if (!stage7Register) {
    violations.push('Authoritative Stage 7 register docs/infrastructure/PRODUCTION_SECRETS_AND_CREDENTIALS_REGISTER.md is missing.');
  } else {
    for (const requiredSection of [
      '## Section A',
      '## Section B',
      '## Section C',
      '## Section D',
      '## Section E',
      '## Section F',
      '## Section G',
      '## Section H'
    ]) {
      if (!stage7Register.includes(requiredSection)) {
        violations.push(`PRODUCTION_SECRETS_AND_CREDENTIALS_REGISTER.md is missing required '${requiredSection}'.`);
      }
    }
    for (const requiredToken of [
      'curriculum-postgres-runtime-url',
      'curriculum-postgres-migration-url',
      'curriculum-control-plane-secret',
      'curriculum-platform-admin-credentials',
      'curriculum-google-oidc-client-id',
      'curriculum-google-oidc-client-secret',
      'curriculum-scme-storage-vault-keys',
      'curriculum-scme-storage-vault-active-key-id',
      'curriculum-backup-encryption-key',
      CANONICAL_SCME_KMS_KEY_RESOURCE,
      CANONICAL_AUDIT_SIGNING_KMS_KEY_RESOURCE,
      'POSTGRES_ACCEPTANCE=1'
    ]) {
      if (!stage7Register.includes(requiredToken)) {
        violations.push(`PRODUCTION_SECRETS_AND_CREDENTIALS_REGISTER.md is missing mandatory entry '${requiredToken}'.`);
      }
    }
    for (const check of LITERAL_SECRET_PATTERNS) {
      if (check.pattern.test(stage7Register)) {
        violations.push(`PRODUCTION_SECRETS_AND_CREDENTIALS_REGISTER.md leaked potential literal secret (${check.name}).`);
      }
    }
  }

  const legacyRegister = readTextIfExists(repoRoot, 'docs/infrastructure/CREDENTIALS_AND_CONFIG_REGISTER.md');
  if (!legacyRegister) {
    violations.push('docs/infrastructure/CREDENTIALS_AND_CONFIG_REGISTER.md is missing.');
  } else {
    if (!legacyRegister.includes('PRODUCTION_SECRETS_AND_CREDENTIALS_REGISTER.md')) {
      violations.push('Legacy CREDENTIALS_AND_CONFIG_REGISTER.md must reference PRODUCTION_SECRETS_AND_CREDENTIALS_REGISTER.md.');
    }
    if (/Awaiting Cloud SQL provisioning/i.test(legacyRegister)) {
      violations.push('Legacy CREDENTIALS_AND_CONFIG_REGISTER.md still claims Cloud SQL provisioning is awaited for the central DB.');
    }
  }

  // 3. Verify KMS key-ring consistency in IAM_PERMISSION_MATRIX.md
  const iamMatrix = readTextIfExists(repoRoot, 'docs/infrastructure/IAM_PERMISSION_MATRIX.md');
  if (!iamMatrix) {
    violations.push('docs/infrastructure/IAM_PERMISSION_MATRIX.md is missing.');
  } else {
    if (iamMatrix.includes('curriculum-audit-ring')) {
      violations.push('IAM_PERMISSION_MATRIX.md contains drifted key ring curriculum-audit-ring (must be curriculum-audit-signing).');
    }
    if (!iamMatrix.includes(CANONICAL_AUDIT_SIGNING_KMS_KEY_RESOURCE)) {
      violations.push('IAM_PERMISSION_MATRIX.md must reference canonical audit-signing KMS key resource.');
    }
  }

  // 4. Verify migration script enforces strict MIGRATION_DATABASE_URL separation (no fallback)
  const migrateScript = readTextIfExists(repoRoot, 'scripts/run-migrations.sh');
  if (!migrateScript) {
    violations.push('scripts/run-migrations.sh is missing.');
  } else {
    if (!migrateScript.includes('MIGRATION_DATABASE_URL') || !migrateScript.includes('6543')) {
      violations.push('scripts/run-migrations.sh must enforce MIGRATION_DATABASE_URL separation and reject port 6543.');
    }
  }

  // 5. Verify BackupPackagingEngine has no implicit production fallback to CONTROL_PLANE_SECRET
  const packagingCode = readTextIfExists(repoRoot, 'server/serverPackagingEngine.ts');
  if (!packagingCode) {
    violations.push('server/serverPackagingEngine.ts is missing.');
  } else {
    if (!packagingCode.includes('Implicit fallback to CONTROL_PLANE_SECRET is prohibited')) {
      violations.push('server/serverPackagingEngine.ts must prohibit implicit production fallback from BACKUP_ENCRYPTION_KEY to CONTROL_PLANE_SECRET.');
    }
  }

  if (!liveState.livePostgresSupavisorAcceptancePassed) {
    warnings.push(
      'Live PostgreSQL/Supavisor acceptance gate (POSTGRES_ACCEPTANCE=1 TEST_DATABASE_URL=... npm run test:postgres:acceptance) remains outstanding.'
    );
  }
  if (!liveState.liveSecretsPopulatedAndVerified || !liveState.liveKmsVerified || !liveState.liveIamVerified) {
    warnings.push(
      'Live GCP Secret Manager, Cloud KMS, Supabase credentials, and IAM bindings have not yet been populated/verified (human approval required).'
    );
  }

  const compliantForConfiguration = violations.length === 0;
  const verdict = determineStage7ReadinessVerdict(compliantForConfiguration, liveState);

  return {
    compliantForConfiguration,
    verdict,
    checkedManifests,
    violations,
    warnings,
    canonicalKmsResources: {
      scmeMasterKey: CANONICAL_SCME_KMS_KEY_RESOURCE,
      auditSigningKey: CANONICAL_AUDIT_SIGNING_KMS_KEY_RESOURCE
    }
  };
}
