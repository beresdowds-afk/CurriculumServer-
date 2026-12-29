/**
 * Curriculum Server — Cloud Build Privileged Execution, Governance & Retirement Helpers
 *
 * Assignment 3: Transfers governed infrastructure provisioning (CS-IIME), independent
 * PIAM coordination, and PostgreSQL database provisioning from GitHub Actions to
 * Google Cloud Build while enforcing strict three-tier execution security, mandatory
 * human approval for standalone school infrastructure, and GitHub Actions retirement
 * readiness.
 *
 * Security & Governance Invariants:
 *  1. Three-tier security separation:
 *       - Tier A (`ordinary_software`): PR/main validation (`scme-build-validator`)
 *         and routine post-validation app deploys (`curriculum-ci-deployer`).
 *       - Tier B (`privileged_infrastructure`): CS-IIME governed contracts & DB
 *         provisioning (`curriculum-ci-deployer`, manual approval-gated, main only,
 *         zero PR access).
 *       - Tier C (`destructive_infrastructure`): Dedicated destructive decommission
 *         pipeline (`curriculum-csiime-destructive-decommission`) requiring separate
 *         destructive confirmation token, short-lived PIAM approval, and independent
 *         human approval.
 *  2. Zero new GCP service accounts created: reuses existing `curriculum-ci-deployer`
 *     and `scme-build-validator`; protects all 4 application runtime SAs, legacy
 *     `vertex-express`, dedicated Gemini SA, and default GCP compute/Cloud Build SAs.
 *  3. PIAM independence: Cloud Build can NEVER manufacture PIAM approval or approve
 *     its own execution. Requester, approver, and Cloud Build execution SA must be
 *     strictly distinct.
 *  4. Mandatory human approval for ALL standalone school infrastructure operations.
 *  5. Zero credential leakage: database URLs, worker secrets, and tokens are never
 *     emitted to logs or audit JSON artifacts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CANONICAL_PROJECT_ID = 'curious-subject-477114-e4';
export const CANONICAL_PROJECT_NUMBER = '797788066041';
export const CANONICAL_REGION = 'europe-west1';
export const CANONICAL_REPOSITORY = 'beresdowds-afk/CurriculumServer-';
export const CANONICAL_BRANCH = 'main';

export const CANONICAL_DEPLOYER_SA = `curriculum-ci-deployer@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`;
export const CANONICAL_VALIDATION_SA = `scme-build-validator@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`;

export const PROTECTED_APPLICATION_RUNTIME_SAS = Object.freeze([
  `cs-frontend-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  `cf-frontend-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  `backend-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  `scme-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`
] as const);

export const FORBIDDEN_PRIVILEGED_EXECUTION_SAS = Object.freeze([
  ...PROTECTED_APPLICATION_RUNTIME_SAS,
  CANONICAL_VALIDATION_SA,
  `provisioning-agent-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  `billing-payments-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  `payment-prov-job-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  `payment-provider-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  `vertex-express@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  `ais-gemini-key-896645ef4fc7445@${CANONICAL_PROJECT_NUMBER}.iam.gserviceaccount.com`,
  `${CANONICAL_PROJECT_NUMBER}@cloudbuild.gserviceaccount.com`,
  `${CANONICAL_PROJECT_NUMBER}-compute@developer.gserviceaccount.com`
] as const);

/**
 * Existing infrastructure identities inventoried in the repository.
 * Reused ONLY where live IAM inspection confirms the identity exists with scoped
 * permissions; NEVER created implicitly or assigned broad project roles.
 */
export const EXISTING_INFRASTRUCTURE_IDENTITY_INVENTORY = Object.freeze({
  'curriculum-ci-deployer': {
    email: CANONICAL_DEPLOYER_SA,
    tier: 'privileged_infrastructure' as const,
    status: 'REUSED_ACTIVE_EXECUTION_IDENTITY' as const,
    scope: 'Application Cloud Run deploys, Artifact Registry publish, Cloud Build CS-IIME governed worker, and PostgreSQL provisioning (when authorized)'
  },
  'scme-build-validator': {
    email: CANONICAL_VALIDATION_SA,
    tier: 'ordinary_software' as const,
    status: 'REUSED_READ_ONLY_VALIDATION_IDENTITY' as const,
    scope: 'PR/main software validation, shell-script drift audit, and read-only PIAM governance coordination (visible project roles: logging.logWriter, storage.objectViewer; zero deploy or infra write authority)'
  },
  'provisioning-agent-runtime': {
    email: `provisioning-agent-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    tier: 'runtime_protected' as const,
    status: 'PRESERVED_WORKLOAD_RUNTIME_ONLY' as const,
    scope: 'Dedicated runtime identity for curriculum-provisioning-agent; never reused by Cloud Build'
  },
  'provisioning-controller': {
    email: 'UNVERIFIED_NAME_ONLY_REQUIRES_LIVE_GCP_AUDIT',
    tier: 'reserved_unverified' as const,
    status: 'RESERVED_PENDING_LIVE_AUDIT' as const,
    scope: 'Referenced in historical architecture notes; do not activate or grant permissions without live audit'
  },
  'provisioning-orchestrator': {
    email: `provisioning-orchestrator@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    tier: 'reserved_orchestration' as const,
    status: 'RESERVED_WORKFLOWS_IDENTITY_VERIFY_LIVE' as const,
    scope: 'Cloud Workflows orchestration identity (curriculum-provisioning-orchestrator); preserved separate from Cloud Build'
  },
  'project-factory': {
    email: `project-factory@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    tier: 'reserved_project_factory' as const,
    status: 'RESERVED_PROJECT_FACTORY_VERIFY_LIVE' as const,
    scope: 'Dedicated customer GCP project factory job identity (curriculum-project-factory); requires explicit human + PIAM approval before org/billing grants'
  },
  'domain-manager': {
    email: `domain-manager@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    tier: 'reserved_domain_manager' as const,
    status: 'RESERVED_DOMAIN_MANAGER_VERIFY_LIVE' as const,
    scope: 'Dedicated DNS/domain management job identity (curriculum-domain-manager); isolated from application builds and DB provisioning'
  },
  'infrastructure-deployer': {
    email: `infrastructure-deployer@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    tier: 'reserved_bootstrap' as const,
    status: 'RESERVED_TEMP_BOOTSTRAP_ONLY' as const,
    scope: 'Time-bounded PIAM-approved Cloud SQL / VPC bootstrap windows (max 4h IAM condition) per iamSpecificationRegistry.ts'
  },
  'payment-prov-job-runtime': {
    email: `payment-prov-job-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    tier: 'runtime_protected' as const,
    status: 'CREATED_PENDING_IMAGE_AND_JOB_DEPLOY' as const,
    scope: 'Canonical runtime identity for curriculum-payment-provider-provisioner Cloud Run Job (replaces invalid over-length account ID)'
  },
  'domain-manager-deployer': {
    email: `domain-manager-deployer@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    tier: 'privileged_infrastructure' as const,
    status: 'CREATED_ACTAS_ESTABLISHED_PENDING_IMAGE' as const,
    scope: 'Dedicated Cloud Run Job deployer identity for curriculum-job-domain-manager'
  },
  'infra-deployer-deployer': {
    email: `infra-deployer-deployer@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    tier: 'privileged_infrastructure' as const,
    status: 'CREATED_ACTAS_ESTABLISHED_PENDING_IMAGE' as const,
    scope: 'Dedicated Cloud Run Job deployer identity for curriculum-job-infrastructure-deployer'
  },
  'project-factory-deployer': {
    email: `project-factory-deployer@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    tier: 'privileged_infrastructure' as const,
    status: 'CREATED_ACTAS_ESTABLISHED_PENDING_IMAGE' as const,
    scope: 'Dedicated Cloud Run Job deployer identity for curriculum-job-project-factory'
  },
  'payment-prov-deployer': {
    email: `payment-prov-deployer@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    tier: 'privileged_infrastructure' as const,
    status: 'CREATED_PENDING_RUNTIME_ACTAS_AND_IMAGE' as const,
    scope: 'Dedicated Cloud Run Job deployer identity for curriculum-payment-provider-provisioner'
  }
} as const);

export type CloudBuildExecutionTier =
  | 'ordinary_software'
  | 'privileged_infrastructure'
  | 'destructive_infrastructure';

export type PostgresProvisioningMode =
  | 'supabase-postgres'
  | 'direct-postgres'
  | 'gcp-cloudsql';

export const ALLOWED_POSTGRES_PROVISIONING_MODES: readonly PostgresProvisioningMode[] = Object.freeze([
  'supabase-postgres',
  'direct-postgres',
  'gcp-cloudsql'
]);

/**
 * Exhaustive list of standalone school infrastructure & privileged operations that
 * NON-NEGOTIABLY require explicit human approval + independent PIAM verification
 * bound to an immutable execution contract.
 */
export const MANDATORY_HUMAN_APPROVAL_OPERATIONS = Object.freeze([
  'new_gcp_project_creation',
  'cloud_billing_association',
  'dedicated_school_infrastructure_bootstrap',
  'dedicated_school_cloud_run_service',
  'dedicated_school_cloud_sql_instance',
  'dedicated_school_database_provisioning',
  'dedicated_school_storage_provisioning',
  'central_curriculum_server_expansion',
  'privileged_iam_or_wif_modification',
  'privileged_infrastructure_script_apply',
  'privileged_payment_provider_onboarding',
  'cross_project_tenant_migration',
  'destructive_resource_decommission',
  'provision_database',
  'provision_storage',
  'create_customer_project'
] as const);

export const SHARED_AUTOMATED_OPERATIONS = Object.freeze([
  'shared_flow_material_capacity_expansion',
  'shared_database_migration',
  'shared_storage_prefix_or_bucket',
  'shared_tenant_configuration',
  'shared_platform_deploy',
  'shared_scme_infrastructure_update',
  'routine_application_deploy'
] as const);

const SHARED_AUTOMATED_SET = new Set<string>(SHARED_AUTOMATED_OPERATIONS);
const MANDATORY_APPROVAL_SET = new Set<string>(MANDATORY_HUMAN_APPROVAL_OPERATIONS);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface PrivilegedBoundaryInput {
  readonly executionTier: CloudBuildExecutionTier;
  readonly operationType: string;
  readonly executionIdentity: string;
  readonly triggerContext: string;
  readonly branchName: string;
  readonly commitSha: string;
  readonly prNumber?: string;
  readonly executeLive: boolean;
  readonly contractId?: string;
  readonly contractHash?: string;
  readonly piamApprovalId?: string;
  readonly piamVerified?: boolean;
  readonly humanApprovalRequired?: boolean;
  readonly humanApproverIdentity?: string;
  readonly requesterIdentity?: string;
  readonly destructiveConfirmationToken?: string;
}

export interface BoundaryCheckResult {
  readonly allowed: boolean;
  readonly tier: CloudBuildExecutionTier;
  readonly requiresHumanApproval: boolean;
  readonly violations: string[];
}

/**
 * Explicit operation classification WITHOUT broad keyword matching.
 *  - Explicit shared-platform automated operations -> false (no routine human approval).
 *  - Explicit mandatory-approval standalone/privileged/destructive operations -> true.
 *  - Empty or unknown operations -> true (fail closed).
 */
export function requiresMandatoryHumanApproval(operationType: string): boolean {
  const normalized = (operationType || '').trim();
  if (!normalized) return true; // Fail closed for unknown/empty operations
  if (MANDATORY_APPROVAL_SET.has(normalized)) return true;
  if (SHARED_AUTOMATED_SET.has(normalized)) return false;
  return true; // Unknown operations fail closed
}

/**
 * Enforces strict three-tier security boundaries, mandatory human approval,
 * independent PIAM verification, and anti-self-approval invariants for Cloud Build
 * privileged & destructive infrastructure pipelines.
 */
export function assertPrivilegedExecutionBoundary(input: PrivilegedBoundaryInput): BoundaryCheckResult {
  const violations: string[] = [];
  const tier = input.executionTier;
  const op = (input.operationType || '').trim();
  const activeSa = (input.executionIdentity || '').trim().toLowerCase();
  const branch = (input.branchName || '').trim();
  const commitSha = (input.commitSha || '').trim();
  const triggerContext = (input.triggerContext || '').trim().toLowerCase();
  const prNumber = (input.prNumber || '').trim();
  const needsHumanApproval = requiresMandatoryHumanApproval(op);

  // 1. Block pull requests & untrusted triggers unconditionally
  if (prNumber !== '' || triggerContext === 'pull_request' || triggerContext === 'pr') {
    violations.push('PR_PRIVILEGED_EXECUTION_FORBIDDEN: Pull-request code may never invoke privileged or destructive Cloud Build pipelines.');
  }
  const allowedTriggerContexts = needsHumanApproval
    ? ['manual_approved']
    : ['manual_approved', 'cloud_build_automated'];
  if (!allowedTriggerContexts.includes(triggerContext)) {
    violations.push(
      `UNAPPROVED_TRIGGER_CONTEXT: Operation '${op || '<unset>'}' requires trigger context in [${allowedTriggerContexts.join(', ')}] (got '${triggerContext || '<unset>'}').`
    );
  }
  if (branch !== CANONICAL_BRANCH) {
    violations.push(`UNTRUSTED_BRANCH: Privileged execution may only run from '${CANONICAL_BRANCH}' (got '${branch || '<unset>'}').`);
  }
  if (!COMMIT_SHA_RE.test(commitSha)) {
    violations.push(`INVALID_COMMIT_SHA: Full 40-character hexadecimal commit SHA required (got '${commitSha || '<unset>'}').`);
  }

  // 2. Service identity separation
  if (!activeSa) {
    violations.push('MISSING_EXECUTION_IDENTITY: Active Cloud Build service account is required.');
  } else if (FORBIDDEN_PRIVILEGED_EXECUTION_SAS.map((s) => s.toLowerCase()).includes(activeSa)) {
    violations.push(`FORBIDDEN_PRIVILEGED_IDENTITY: '${input.executionIdentity}' is prohibited from privileged infrastructure execution.`);
  } else if (activeSa !== CANONICAL_DEPLOYER_SA.toLowerCase()) {
    violations.push(`UNEXPECTED_PRIVILEGED_IDENTITY: Expected reused '${CANONICAL_DEPLOYER_SA}', got '${input.executionIdentity}'.`);
  }

  // 3. Tier B vs Tier C separation (destructive operations isolated to Tier C)
  const isDestructive = op === 'destructive_resource_decommission' || /destructive|decommission/i.test(op);
  if (tier === 'ordinary_software') {
    violations.push('ORDINARY_TIER_PROHIBITED: Ordinary software tier cannot execute privileged infrastructure operations.');
  }
  if (isDestructive && tier !== 'destructive_infrastructure') {
    violations.push(
      `DESTRUCTIVE_TIER_REQUIRED: Operation '${op}' is destructive and MUST execute exclusively through the Tier C destructive pipeline (got tier='${tier}').`
    );
  }
  if (tier === 'destructive_infrastructure' && !isDestructive) {
    violations.push(`TIER_MISMATCH: Tier C destructive pipeline only accepts destructive decommission operations (got '${op || '<unset>'}').`);
  }

  // 4. Mandatory human approval & anti-self-approval checks
  if (needsHumanApproval && input.humanApprovalRequired !== true) {
    violations.push(`MANDATORY_HUMAN_APPROVAL_MISSING: Operation '${op}' requires native Cloud Build human approval (approvalRequired=true).`);
  }

  const approver = (input.humanApproverIdentity || '').trim().toLowerCase();
  const requester = (input.requesterIdentity || '').trim().toLowerCase();
  if (approver) {
    if (approver === activeSa || approver.includes('cloudbuild') || approver.endsWith('.gserviceaccount.com')) {
      violations.push(`SELF_APPROVAL_BY_CLOUD_BUILD_FORBIDDEN: Cloud Build or service account '${input.humanApproverIdentity}' cannot act as human approver.`);
    }
    if (requester && approver === requester) {
      violations.push('SELF_APPROVAL_FORBIDDEN: Human approver must be distinct from requester identity.');
    }
  }

  // 5. Live execution cryptographic contract + independent PIAM checks
  if (input.executeLive) {
    if (!input.contractId?.trim() || input.contractId.trim() === 'UNSET') {
      violations.push('MISSING_CONTRACT_ID: Live privileged execution requires an immutable CS-IIME contractId.');
    }
    if (!input.contractHash || !SHA256_HEX_RE.test(input.contractHash.trim().toLowerCase())) {
      violations.push('INVALID_CONTRACT_HASH: Live privileged execution requires a verified 64-hex SHA-256 contractHash.');
    }
    if (!input.piamApprovalId?.trim() || input.piamApprovalId.trim() === 'UNSET') {
      violations.push('MISSING_PIAM_APPROVAL_ID: Independent PIAM approval reference is mandatory for live privileged execution.');
    }
    if (input.piamVerified !== true) {
      violations.push('PIAM_NOT_INDEPENDENTLY_VERIFIED: Cloud Build cannot proceed without independent PIAM verification (piamVerified=true).');
    }
    if (isDestructive) {
      const token = (input.destructiveConfirmationToken || '').trim();
      if (!token || token === 'UNSET' || token.length < 16) {
        violations.push('DESTRUCTIVE_CONFIRMATION_TOKEN_REQUIRED: Tier C destructive decommission requires a separate destructive confirmation token.');
      }
    }
  }

  return {
    allowed: violations.length === 0,
    tier,
    requiresHumanApproval: needsHumanApproval,
    violations
  };
}

export interface DatabaseProvisioningBoundaryInput {
  readonly mode: string;
  readonly dryRun: boolean;
  readonly confirmGcpInfrastructure: boolean;
  readonly piamApprovalRef: string;
  readonly executionIdentity: string;
  readonly triggerContext: string;
  readonly branchName: string;
  readonly commitSha: string;
  readonly prNumber?: string;
  readonly hasMigrationDatabaseUrl: boolean;
  readonly hasControlPlaneSecret: boolean;
}

export function assertDatabaseProvisioningBoundary(input: DatabaseProvisioningBoundaryInput): {
  readonly allowed: boolean;
  readonly resolvedMode: PostgresProvisioningMode | null;
  readonly violations: string[];
} {
  const violations: string[] = [];
  const mode = (input.mode || '').trim() as PostgresProvisioningMode;
  const activeSa = (input.executionIdentity || '').trim().toLowerCase();
  const prNumber = (input.prNumber || '').trim();
  const triggerContext = (input.triggerContext || '').trim().toLowerCase();

  if (!ALLOWED_POSTGRES_PROVISIONING_MODES.includes(mode)) {
    violations.push(`INVALID_PROVISION_MODE: Unsupported mode '${input.mode}'. Allowed: supabase-postgres, direct-postgres, gcp-cloudsql.`);
  }
  if (!COMMIT_SHA_RE.test((input.commitSha || '').trim())) {
    violations.push('INVALID_COMMIT_SHA: Full 40-character hexadecimal commit SHA required.');
  }
  if (FORBIDDEN_PRIVILEGED_EXECUTION_SAS.map((s) => s.toLowerCase()).includes(activeSa)) {
    violations.push(`FORBIDDEN_DB_PROVISIONING_SA: '${input.executionIdentity}' cannot execute PostgreSQL database provisioning.`);
  }
  if (activeSa !== CANONICAL_DEPLOYER_SA.toLowerCase()) {
    violations.push(`UNEXPECTED_DB_PROVISIONING_SA: Expected reused '${CANONICAL_DEPLOYER_SA}', got '${input.executionIdentity || '<unset>'}'.`);
  }

  // Unconditionally block pull requests even in dry-run (protects Secret Manager mounts in Tier B)
  if (prNumber !== '' || triggerContext === 'pull_request' || triggerContext === 'pr') {
    violations.push('PR_DB_PROVISIONING_FORBIDDEN: Pull requests may NEVER invoke PostgreSQL provisioning pipelines (even in dry-run).');
  }

  if (!input.dryRun) {
    if ((input.branchName || '').trim() !== CANONICAL_BRANCH) {
      violations.push(`UNTRUSTED_DB_APPLY_BRANCH: Live PostgreSQL apply requires '${CANONICAL_BRANCH}' branch.`);
    }
    const piamRef = (input.piamApprovalRef || '').trim();
    if (!piamRef || piamRef === 'UNSET' || piamRef.length < 8) {
      violations.push('PIAM_APPROVAL_REQUIRED: Live PostgreSQL provisioning (_DRY_RUN=false) requires a verified _PIAM_APPROVAL_REF.');
    }
    if (!input.hasControlPlaneSecret) {
      violations.push('CONTROL_PLANE_SECRET_MISSING: Live PostgreSQL provisioning requires Secret Manager CONTROL_PLANE_SECRET.');
    }
    if (mode === 'gcp-cloudsql' && !input.confirmGcpInfrastructure) {
      violations.push('GCP_CLOUDSQL_CONFIRMATION_REQUIRED: Live gcp-cloudsql apply requires explicit _CONFIRM_GCP_INFRASTRUCTURE=true.');
    }
  }

  if (mode === 'supabase-postgres' || mode === 'direct-postgres') {
    if (!input.dryRun && !input.hasMigrationDatabaseUrl) {
      violations.push(`MIGRATION_DATABASE_URL_MISSING: Live '${mode}' apply requires Secret Manager MIGRATION_DATABASE_URL.`);
    }
  }

  return {
    allowed: violations.length === 0,
    resolvedMode: ALLOWED_POSTGRES_PROVISIONING_MODES.includes(mode) ? mode : null,
    violations
  };
}

export interface GitHubWorkflowRetirementEntry {
  readonly workflowFile: string;
  readonly originalResponsibilities: string;
  readonly cloudBuildReplacementConfig: string;
  readonly cloudBuildTriggers: readonly string[];
  readonly reusedServiceIdentity: string;
  readonly executionTier: CloudBuildExecutionTier;
  readonly githubSecretsToRetire: readonly string[];
  readonly githubVariablesToRetire: readonly string[];
  readonly githubEnvironmentsToRetire: readonly string[];
  readonly wifBindingRetired: boolean;
  readonly retirementPhase: 'RETIRED_AND_DELETED';
}

export const GITHUB_ACTIONS_RETIREMENT_MATRIX: readonly GitHubWorkflowRetirementEntry[] = Object.freeze([
  {
    workflowFile: '.github/workflows/ci.yml',
    originalResponsibilities: 'PR/main TypeScript check, ESLint, static migrations, ephemeral PostgreSQL tests, full unit/integration tests, production bundle validation',
    cloudBuildReplacementConfig: 'deploy/cloud-build/validation.cloudbuild.yaml',
    cloudBuildTriggers: ['curriculum-pr-validation', 'curriculum-main-validation'],
    reusedServiceIdentity: CANONICAL_VALIDATION_SA,
    executionTier: 'ordinary_software',
    githubSecretsToRetire: [],
    githubVariablesToRetire: [],
    githubEnvironmentsToRetire: [],
    wifBindingRetired: false,
    retirementPhase: 'RETIRED_AND_DELETED'
  },
  {
    workflowFile: '.github/workflows/deploy-curriculum-server.yml',
    originalResponsibilities: 'Curriculum Server validation, Docker build, Artifact Registry publish, Cloud Run curriculum-server deployment',
    cloudBuildReplacementConfig: 'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml',
    cloudBuildTriggers: ['curriculum-server-deploy'],
    reusedServiceIdentity: CANONICAL_DEPLOYER_SA,
    executionTier: 'ordinary_software',
    githubSecretsToRetire: [],
    githubVariablesToRetire: ['ENABLE_GCP_DEPLOYMENTS'],
    githubEnvironmentsToRetire: ['production'],
    wifBindingRetired: true,
    retirementPhase: 'RETIRED_AND_DELETED'
  },
  {
    workflowFile: '.github/workflows/deploy-curriculum-flow.yml',
    originalResponsibilities: 'Curriculum Flow validation, Docker build, Artifact Registry publish, Cloud Run curriculum-flow deployment',
    cloudBuildReplacementConfig: 'deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml',
    cloudBuildTriggers: ['curriculum-flow-deploy'],
    reusedServiceIdentity: CANONICAL_DEPLOYER_SA,
    executionTier: 'ordinary_software',
    githubSecretsToRetire: [],
    githubVariablesToRetire: ['ENABLE_GCP_DEPLOYMENTS'],
    githubEnvironmentsToRetire: ['production'],
    wifBindingRetired: true,
    retirementPhase: 'RETIRED_AND_DELETED'
  },
  {
    workflowFile: '.github/workflows/deploy-unified-backend.yml',
    originalResponsibilities: 'Unified Backend validation, Docker build, Artifact Registry publish, Cloud Run unified-backend deployment',
    cloudBuildReplacementConfig: 'deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml',
    cloudBuildTriggers: ['unified-backend-deploy'],
    reusedServiceIdentity: CANONICAL_DEPLOYER_SA,
    executionTier: 'ordinary_software',
    githubSecretsToRetire: [],
    githubVariablesToRetire: ['ENABLE_GCP_DEPLOYMENTS'],
    githubEnvironmentsToRetire: ['production'],
    wifBindingRetired: true,
    retirementPhase: 'RETIRED_AND_DELETED'
  },
  {
    workflowFile: '.github/workflows/deploy-curriculum-scme.yml',
    originalResponsibilities: 'SCME PostgreSQL integration validation, Docker build, Artifact Registry publish, internal Cloud Run curriculum-scme deployment',
    cloudBuildReplacementConfig: 'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml',
    cloudBuildTriggers: ['curriculum-scme-deploy'],
    reusedServiceIdentity: CANONICAL_DEPLOYER_SA,
    executionTier: 'ordinary_software',
    githubSecretsToRetire: [],
    githubVariablesToRetire: ['ENABLE_GCP_DEPLOYMENTS'],
    githubEnvironmentsToRetire: ['production'],
    wifBindingRetired: true,
    retirementPhase: 'RETIRED_AND_DELETED'
  },
  {
    workflowFile: '.github/workflows/csiime-governed-execution.yml',
    originalResponsibilities: 'Path B CS-IIME governed infrastructure execution worker (contract SHA-256 verification, atomic claim, typed GCP adapters, live readback, HMAC-SHA256 evidence reconciliation)',
    cloudBuildReplacementConfig: 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml & deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml',
    cloudBuildTriggers: ['curriculum-csiime-governed-execution', 'curriculum-csiime-destructive-decommission'],
    reusedServiceIdentity: CANONICAL_DEPLOYER_SA,
    executionTier: 'privileged_infrastructure',
    githubSecretsToRetire: ['CSIIME_WORKER_AUTH_SECRET'],
    githubVariablesToRetire: ['CSIIME_API_BASE_URL'],
    githubEnvironmentsToRetire: ['csiime-privileged-staging', 'csiime-privileged-production'],
    wifBindingRetired: true,
    retirementPhase: 'RETIRED_AND_DELETED'
  },
  {
    workflowFile: '.github/workflows/piam-human-in-the-loop.yml',
    originalResponsibilities: 'PIAM governance request registration, preflight PostgreSQL acceptance validation, independent PIAM status verification, human review coordination, sanitized governance report',
    cloudBuildReplacementConfig: 'deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml',
    cloudBuildTriggers: ['curriculum-piam-governance-coordination'],
    reusedServiceIdentity: CANONICAL_VALIDATION_SA,
    executionTier: 'privileged_infrastructure',
    githubSecretsToRetire: [],
    githubVariablesToRetire: [],
    githubEnvironmentsToRetire: ['piam-review', 'provisioning-staging', 'provisioning-production'],
    wifBindingRetired: false,
    retirementPhase: 'RETIRED_AND_DELETED'
  },
  {
    workflowFile: '.github/workflows/provision-postgresql-databases.yml',
    originalResponsibilities: 'Ephemeral PostgreSQL validation (migrations, runtime role, RLS acceptance) and governed live PostgreSQL provisioning (supabase-postgres, direct-postgres, gcp-cloudsql)',
    cloudBuildReplacementConfig: 'deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml',
    cloudBuildTriggers: ['curriculum-provision-postgresql-databases'],
    reusedServiceIdentity: CANONICAL_DEPLOYER_SA,
    executionTier: 'privileged_infrastructure',
    githubSecretsToRetire: ['MIGRATION_DATABASE_URL', 'CONTROL_PLANE_SECRET', 'RUNTIME_DB_PASSWORD', 'RUNTIME_DATABASE_URL'],
    githubVariablesToRetire: ['ENABLE_GCP_DEPLOYMENTS'],
    githubEnvironmentsToRetire: ['provisioning-production'],
    wifBindingRetired: true,
    retirementPhase: 'RETIRED_AND_DELETED'
  }
]);

export interface PrivilegedAuditRecord {
  readonly event: 'CLOUD_BUILD_PRIVILEGED_EXECUTION_AUDIT_RECORD';
  readonly authority: 'GOOGLE_CLOUD_BUILD';
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly projectId: string;
  readonly region: string;
  readonly repository: string;
  readonly branch: string;
  readonly commitSha: string;
  readonly cloudBuildId: string;
  readonly triggerName: string;
  readonly executionTier: CloudBuildExecutionTier;
  readonly pipelineDomain: 'csiime_governed_execution' | 'csiime_destructive_decommission' | 'piam_governance' | 'postgresql_provisioning';
  readonly executionIdentity: string;
  readonly operationType: string;
  readonly targetEnvironment: string;
  readonly mode: 'DRY_RUN_NO_MUTATION' | 'LIVE_APPROVED_EXECUTION' | 'VERIFICATION_ONLY';
  readonly contractId: string | null;
  readonly contractHash: string | null;
  readonly piamApprovalRef: string | null;
  readonly piamStatus: string;
  readonly humanApprovalRequired: boolean;
  readonly status: 'PASS' | 'FAIL' | 'BLOCKED';
  readonly summary: string;
}

export function buildPrivilegedAuditRecord(
  input: Omit<PrivilegedAuditRecord, 'event' | 'authority' | 'schemaVersion' | 'generatedAt' | 'projectId' | 'region' | 'repository'>
): PrivilegedAuditRecord {
  return {
    event: 'CLOUD_BUILD_PRIVILEGED_EXECUTION_AUDIT_RECORD',
    authority: 'GOOGLE_CLOUD_BUILD',
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    projectId: CANONICAL_PROJECT_ID,
    region: CANONICAL_REGION,
    repository: CANONICAL_REPOSITORY,
    ...input
  };
}

function runCli(): void {
  const command = process.argv[2];

  if (command === 'assert-privileged-boundary') {
    const result = assertPrivilegedExecutionBoundary({
      executionTier: (process.env.CB_EXECUTION_TIER || 'privileged_infrastructure') as CloudBuildExecutionTier,
      operationType: process.env.CB_OPERATION_TYPE || '',
      executionIdentity: process.env.CB_ACTIVE_IDENTITY || '',
      triggerContext: process.env.CB_TRIGGER_CONTEXT || '',
      branchName: process.env.CB_BRANCH_NAME || '',
      commitSha: process.env.CB_COMMIT_SHA || '',
      prNumber: process.env.CB_PR_NUMBER || '',
      executeLive: process.env.CB_EXECUTE_LIVE === 'true',
      contractId: process.env.CB_CONTRACT_ID || '',
      contractHash: process.env.CB_CONTRACT_HASH || '',
      piamApprovalId: process.env.CB_PIAM_APPROVAL_ID || '',
      piamVerified: process.env.CB_PIAM_VERIFIED === 'true',
      humanApprovalRequired: process.env.CB_HUMAN_APPROVAL_REQUIRED === 'true',
      humanApproverIdentity: process.env.CB_HUMAN_APPROVER || '',
      requesterIdentity: process.env.CB_REQUESTER_IDENTITY || '',
      destructiveConfirmationToken: process.env.CB_DESTRUCTIVE_TOKEN || ''
    });

    if (!result.allowed) {
      console.error('Privileged Cloud Build boundary check FAILED:');
      for (const v of result.violations) {
        console.error(`  - ${v}`);
      }
      process.exit(1);
    }
    console.log(
      `Privileged boundary verified: tier=${result.tier} op=${process.env.CB_OPERATION_TYPE || 'contract_pending'} sa=${process.env.CB_ACTIVE_IDENTITY} humanApprovalRequired=${result.requiresHumanApproval}`
    );
    return;
  }

  if (command === 'assert-db-boundary') {
    const result = assertDatabaseProvisioningBoundary({
      mode: process.env.CB_PROVISION_MODE || '',
      dryRun: process.env.CB_DRY_RUN !== 'false',
      confirmGcpInfrastructure: process.env.CB_CONFIRM_GCP_INFRA === 'true',
      piamApprovalRef: process.env.CB_PIAM_APPROVAL_REF || '',
      executionIdentity: process.env.CB_ACTIVE_IDENTITY || '',
      triggerContext: process.env.CB_TRIGGER_CONTEXT || '',
      branchName: process.env.CB_BRANCH_NAME || '',
      commitSha: process.env.CB_COMMIT_SHA || '',
      prNumber: process.env.CB_PR_NUMBER || '',
      hasMigrationDatabaseUrl: Boolean((process.env.MIGRATION_DATABASE_URL || '').trim()),
      hasControlPlaneSecret: Boolean((process.env.CONTROL_PLANE_SECRET || '').trim())
    });

    if (!result.allowed) {
      console.error('Database provisioning boundary check FAILED:');
      for (const v of result.violations) {
        console.error(`  - ${v}`);
      }
      process.exit(1);
    }
    console.log(
      `Database provisioning boundary verified: mode=${result.resolvedMode} dryRun=${process.env.CB_DRY_RUN !== 'false'} sa=${process.env.CB_ACTIVE_IDENTITY}`
    );
    return;
  }

  if (command === 'emit-privileged-audit') {
    const outPath = process.env.CB_AUDIT_REPORT_PATH || 'artifacts/cloudbuild-privileged-audit.json';
    const dispatchId = (process.env.CB_DISPATCH_ID || '').trim();
    if (dispatchId && dispatchId !== 'UNSET' && !UUID_RE.test(dispatchId)) {
      console.error(`Invalid CB_DISPATCH_ID '${dispatchId}'.`);
      process.exit(1);
    }
    const record = buildPrivilegedAuditRecord({
      branch: process.env.CB_BRANCH_NAME || CANONICAL_BRANCH,
      commitSha: process.env.CB_COMMIT_SHA || 'UNSPECIFIED',
      cloudBuildId: process.env.CB_BUILD_ID || 'LOCAL_VERIFICATION',
      triggerName: process.env.CB_TRIGGER_NAME || 'manual',
      executionTier: (process.env.CB_EXECUTION_TIER || 'privileged_infrastructure') as CloudBuildExecutionTier,
      pipelineDomain: (process.env.CB_PIPELINE_DOMAIN || 'csiime_governed_execution') as PrivilegedAuditRecord['pipelineDomain'],
      executionIdentity: process.env.CB_ACTIVE_IDENTITY || 'UNSPECIFIED',
      operationType: process.env.CB_OPERATION_TYPE || 'unspecified',
      targetEnvironment: process.env.CB_TARGET_ENVIRONMENT || 'staging',
      mode: (process.env.CB_MODE || 'DRY_RUN_NO_MUTATION') as PrivilegedAuditRecord['mode'],
      contractId: process.env.CB_CONTRACT_ID && process.env.CB_CONTRACT_ID !== 'UNSET' ? process.env.CB_CONTRACT_ID : null,
      contractHash: process.env.CB_CONTRACT_HASH && process.env.CB_CONTRACT_HASH !== 'UNSET' ? process.env.CB_CONTRACT_HASH : null,
      piamApprovalRef: process.env.CB_PIAM_APPROVAL_REF && process.env.CB_PIAM_APPROVAL_REF !== 'UNSET' ? process.env.CB_PIAM_APPROVAL_REF : null,
      piamStatus: process.env.CB_PIAM_STATUS || 'PIAM_UNVERIFIED',
      humanApprovalRequired: process.env.CB_HUMAN_APPROVAL_REQUIRED !== 'false',
      status: (process.env.CB_AUDIT_STATUS || 'PASS') as PrivilegedAuditRecord['status'],
      summary: process.env.CB_AUDIT_SUMMARY || 'Cloud Build privileged execution audit recorded.'
    });

    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    console.log(JSON.stringify(record));
    return;
  }

  console.error(`Unsupported command: '${command || ''}'. Expected assert-privileged-boundary | assert-db-boundary | emit-privileged-audit.`);
  process.exit(2);
}

const isEntrypoint = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  runCli();
}
