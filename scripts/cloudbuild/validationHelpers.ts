import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

export const CANONICAL_PROJECT_ID = 'curious-subject-477114-e4';
export const CANONICAL_PROJECT_NUMBER = '797788066041';
export const CANONICAL_REGION = 'europe-west1';
export const CANONICAL_REPOSITORY = 'beresdowds-afk/CurriculumServer-';

/**
 * Service identities that MUST NEVER be used to run untrusted pull-request or
 * general software validation builds in Cloud Build.
 *
 * - Privileged deployers / infrastructure operators hold production mutate,
 *   Artifact Registry write, or Secret Manager migration credentials.
 * - Production runtime identities belong exclusively to Cloud Run services/jobs.
 * - Legacy vertex-express holds over-privileged historical roles.
 */
export const FORBIDDEN_VALIDATION_SA_PREFIXES: readonly string[] = [
  'curriculum-ci-deployer@',
  'vertex-express@',
  'cs-frontend-runtime@',
  'cf-frontend-runtime@',
  'backend-runtime@',
  'scme-runtime@',
  'provisioning-agent-runtime@',
  'billing-payments-runtime@',
  'payment-prov-job-runtime@',
  'payment-provider-runtime@',
  'project-factory@',
  'infrastructure-deployer@',
  'domain-manager@',
  'provisioning-orchestrator@',
  'cloud-billing-operator@',
  'ais-gemini-key-896645ef4fc7445@'
];

export const REQUIRED_POSTGRES_RUNTIME_SCHEMAS: readonly string[] = [
  'public',
  'production',
  'control_plane',
  'curriculum_flow',
  'central_curriculum',
  'central_textbooks',
  'school_finance',
  'attendance',
  'billing',
  'cloud_billing'
];

export type ValidationTriggerContext = 'pull_request' | 'main_branch' | 'manual';
export type ValidationScope =
  | 'full'
  | 'software'
  | 'postgres'
  | 'curriculum-server'
  | 'curriculum-flow'
  | 'unified-backend'
  | 'curriculum-scme'
  | 'piam';

export interface IdentityBoundaryCheckResult {
  allowed: boolean;
  principal: string;
  triggerContext: ValidationTriggerContext;
  reason: string;
}

export function assertValidationIdentityBoundary(
  principalRaw: string,
  triggerContext: ValidationTriggerContext
): IdentityBoundaryCheckResult {
  const principal = principalRaw.trim().toLowerCase();
  if (!principal) {
    return {
      allowed: false,
      principal: '',
      triggerContext,
      reason: 'Active Cloud Build execution identity is empty; fail-closed boundary requires an explicit least-privilege validation identity.'
    };
  }

  for (const forbiddenPrefix of FORBIDDEN_VALIDATION_SA_PREFIXES) {
    if (principal.startsWith(forbiddenPrefix)) {
      return {
        allowed: false,
        principal,
        triggerContext,
        reason: `Identity '${principal}' matches forbidden privileged/runtime prefix '${forbiddenPrefix}' and must never execute software validation (${triggerContext}).`
      };
    }
  }

  if (principal.endsWith('-compute@developer.gserviceaccount.com')) {
    return {
      allowed: false,
      principal,
      triggerContext,
      reason: `Default Compute Engine service account '${principal}' is prohibited for Cloud Build validation due to broad default project permissions.`
    };
  }

  if (principal.endsWith('@cloudbuild.gserviceaccount.com')) {
    return {
      allowed: false,
      principal,
      triggerContext,
      reason: `Legacy default Cloud Build service account '${principal}' is prohibited for Cloud Build validation (${triggerContext}); use the verified least-privilege validation identity (scme-build-validator) with zero deploy/secret permissions.`
    };
  }

  return {
    allowed: true,
    principal,
    triggerContext,
    reason: `Execution identity '${principal}' passed least-privilege validation boundary checks for '${triggerContext}'.`
  };
}

export function buildEphemeralRuntimeRoleSql(
  roleName = 'curriculum_runtime',
  password = 'runtime-test'
): string[] {
  if (!/^[a-z_][a-z0-9_]*$/.test(roleName)) {
    throw new Error(`Invalid PostgreSQL role identifier: '${roleName}'.`);
  }
  const escapedPassword = password.replace(/'/g, "''");
  const schemaList = REQUIRED_POSTGRES_RUNTIME_SCHEMAS.join(', ');

  return [
    `DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${roleName}') THEN
        CREATE ROLE ${roleName} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${escapedPassword}';
      ELSE
        ALTER ROLE ${roleName} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${escapedPassword}';
      END IF;
    END $$;`,
    `GRANT USAGE ON SCHEMA ${schemaList} TO ${roleName};`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schemaList} TO ${roleName};`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schemaList} TO ${roleName};`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schemaList} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${roleName};`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schemaList} GRANT USAGE, SELECT ON SEQUENCES TO ${roleName};`,
    `REVOKE ALL ON control_plane.authorization_context_keys FROM PUBLIC;`,
    `REVOKE ALL ON control_plane.authorization_context_keys FROM ${roleName};`
  ];
}

export async function applyEphemeralRuntimeRole(
  adminDatabaseUrl: string,
  roleName = 'curriculum_runtime',
  password = 'runtime-test'
): Promise<void> {
  if (!adminDatabaseUrl || !adminDatabaseUrl.startsWith('postgres')) {
    throw new Error('MIGRATION_DATABASE_URL / admin PostgreSQL connection URL is required.');
  }
  const client = new Client({ connectionString: adminDatabaseUrl });
  await client.connect();
  try {
    const statements = buildEphemeralRuntimeRoleSql(roleName, password);
    for (const sql of statements) {
      await client.query(sql);
    }
  } finally {
    await client.end();
  }
}

export interface ValidationSuiteRecord {
  name: string;
  status: 'PASS' | 'FAIL' | 'SKIPPED';
  notes?: string;
}

export interface CloudBuildValidationReport {
  event: 'CLOUD_BUILD_VALIDATION_REPORT';
  schemaVersion: '1.0.0';
  generatedAt: string;
  authority: 'GOOGLE_CLOUD_BUILD';
  productionDeploymentAuthority: false;
  projectId: string;
  projectNumber: string;
  region: string;
  repository: string;
  branch: string;
  pullRequestNumber: string | null;
  commitSha: string;
  cloudBuildId: string;
  triggerContext: ValidationTriggerContext;
  validationScope: ValidationScope;
  executionIdentity: string;
  status: 'PASS' | 'FAIL';
  suites: ValidationSuiteRecord[];
  artifactsVerified: string[];
}

export function buildValidationReport(params: {
  commitSha: string;
  cloudBuildId: string;
  branch?: string;
  pullRequestNumber?: string;
  triggerContext: ValidationTriggerContext;
  validationScope: ValidationScope;
  executionIdentity: string;
  suites: ValidationSuiteRecord[];
  artifactsVerified: string[];
}): CloudBuildValidationReport {
  const hasFailure = params.suites.some((s) => s.status === 'FAIL');
  return {
    event: 'CLOUD_BUILD_VALIDATION_REPORT',
    schemaVersion: '1.0.0',
    generatedAt: new Date().toISOString(),
    authority: 'GOOGLE_CLOUD_BUILD',
    productionDeploymentAuthority: false,
    projectId: CANONICAL_PROJECT_ID,
    projectNumber: CANONICAL_PROJECT_NUMBER,
    region: CANONICAL_REGION,
    repository: CANONICAL_REPOSITORY,
    branch: params.branch?.trim() || 'unspecified',
    pullRequestNumber: params.pullRequestNumber?.trim() || null,
    commitSha: params.commitSha.trim() || 'UNSPECIFIED',
    cloudBuildId: params.cloudBuildId.trim() || 'LOCAL_VERIFICATION',
    triggerContext: params.triggerContext,
    validationScope: params.validationScope,
    executionIdentity: params.executionIdentity.trim() || 'UNSPECIFIED',
    status: hasFailure ? 'FAIL' : 'PASS',
    suites: params.suites,
    artifactsVerified: params.artifactsVerified
  };
}

async function runCli(): Promise<void> {
  const command = process.argv[2];

  if (command === 'assert-identity') {
    const principal = process.env.CB_ACTIVE_IDENTITY || '';
    const ctx = (process.env.CB_TRIGGER_CONTEXT || 'pull_request') as ValidationTriggerContext;
    const result = assertValidationIdentityBoundary(principal, ctx);
    console.log(JSON.stringify(result));
    if (!result.allowed) {
      process.exit(1);
    }
    return;
  }

  if (command === 'setup-ephemeral-pg-role') {
    const adminUrl = process.env.MIGRATION_DATABASE_URL || '';
    const runtimePassword = process.env.EPHEMERAL_RUNTIME_PASSWORD || 'runtime-test';
    await applyEphemeralRuntimeRole(adminUrl, 'curriculum_runtime', runtimePassword);
    console.log(
      JSON.stringify({
        event: 'EPHEMERAL_PG_RUNTIME_ROLE_READY',
        role: 'curriculum_runtime',
        schemasGranted: REQUIRED_POSTGRES_RUNTIME_SCHEMAS.length,
        contextKeysRevoked: true
      })
    );
    return;
  }

  if (command === 'emit-report') {
    const outPath =
      process.env.VALIDATION_REPORT_PATH ||
      path.resolve(process.cwd(), 'artifacts/cloudbuild-validation/validation-report.json');
    const suitesJson = process.env.VALIDATION_SUITES_JSON || '[]';
    const artifactsRaw = process.env.VALIDATION_ARTIFACTS_CSV || '';
    const suites = JSON.parse(suitesJson) as ValidationSuiteRecord[];
    const artifactsVerified = artifactsRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const report = buildValidationReport({
      commitSha: process.env.COMMIT_SHA || process.env.RESOLVED_COMMIT_SHA || 'UNSPECIFIED',
      cloudBuildId: process.env.BUILD_ID || 'LOCAL_VERIFICATION',
      branch: process.env.BRANCH_NAME || 'main',
      pullRequestNumber: process.env.PR_NUMBER || undefined,
      triggerContext: (process.env.TRIGGER_CONTEXT || 'manual') as ValidationTriggerContext,
      validationScope: (process.env.VALIDATION_SCOPE || 'full') as ValidationScope,
      executionIdentity: process.env.CB_ACTIVE_IDENTITY || 'UNSPECIFIED',
      suites,
      artifactsVerified
    });

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify(report));
    if (report.status !== 'PASS') {
      process.exit(1);
    }
    return;
  }

  console.error(
    'Usage: tsx scripts/cloudbuild/validationHelpers.ts <assert-identity|setup-ephemeral-pg-role|emit-report>'
  );
  process.exit(2);
}

const currentFilePath = fileURLToPath(import.meta.url);
const isMainModule =
  typeof process !== 'undefined' &&
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(currentFilePath);

if (isMainModule) {
  void runCli().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ event: 'CLOUD_BUILD_VALIDATION_HELPER_ERROR', error: message }));
    process.exit(1);
  });
}
