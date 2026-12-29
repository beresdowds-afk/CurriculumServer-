import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CANONICAL_PROJECT_ID = 'curious-subject-477114-e4';
export const CANONICAL_PROJECT_NUMBER = '797788066041';
export const CANONICAL_REGION = 'europe-west1';
export const CANONICAL_REPOSITORY = 'beresdowds-afk/CurriculumServer-';
export const CANONICAL_ARTIFACT_REPOSITORY = 'curriculum-registry';
export const CANONICAL_ARTIFACT_REGISTRY_PREFIX =
  `${CANONICAL_REGION}-docker.pkg.dev/${CANONICAL_PROJECT_ID}/${CANONICAL_ARTIFACT_REPOSITORY}`;

export const CANONICAL_DEPLOYER_SA =
  `curriculum-ci-deployer@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`;
export const CANONICAL_VALIDATION_SA =
  `scme-build-validator@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`;
export const LEGACY_FORBIDDEN_SA =
  `vertex-express@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`;

export type ManagedApplicationService =
  | 'curriculum-server'
  | 'curriculum-flow'
  | 'unified-backend'
  | 'curriculum-scme';

export type DeploymentTriggerContext = 'main_branch' | 'manual' | 'pull_request';

export interface ApplicationDeployContract {
  readonly serviceName: ManagedApplicationService;
  readonly canonicalTriggerName: string;
  readonly applicationIdentity: string;
  readonly dockerfilePath: string;
  readonly manifestPath: string;
  readonly cloudBuildConfigPath: string;
  readonly legacyGithubWorkflowPath: string;
  readonly runtimeServiceAccount: string;
  readonly expectedIngress: 'all' | 'internal';
  readonly allowUnauthenticated: boolean;
  readonly canonicalDomains: readonly string[];
  readonly artifactImageUri: string;
  readonly siblingServices: readonly ManagedApplicationService[];
  readonly requiredHealthPaths: readonly string[];
}

export const APPLICATION_DEPLOY_CONTRACTS: Readonly<
  Record<ManagedApplicationService, ApplicationDeployContract>
> = {
  'curriculum-server': {
    serviceName: 'curriculum-server',
    canonicalTriggerName: 'curriculum-server-deploy',
    applicationIdentity: 'curriculum_server',
    dockerfilePath: 'apps/curriculum-server/Dockerfile',
    manifestPath: 'deploy/cloud-run/curriculum-server-service.yaml',
    cloudBuildConfigPath: 'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml',
    legacyGithubWorkflowPath: '.github/workflows/deploy-curriculum-server.yml',
    runtimeServiceAccount: `cs-frontend-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    expectedIngress: 'all',
    allowUnauthenticated: true,
    canonicalDomains: ['curriculumserver.com.ng', 'www.curriculumserver.com.ng'],
    artifactImageUri: `${CANONICAL_ARTIFACT_REGISTRY_PREFIX}/curriculum-server`,
    siblingServices: ['curriculum-flow', 'unified-backend', 'curriculum-scme'],
    requiredHealthPaths: ['/healthz', '/']
  },
  'curriculum-flow': {
    serviceName: 'curriculum-flow',
    canonicalTriggerName: 'curriculum-flow-deploy',
    applicationIdentity: 'curriculum_flow',
    dockerfilePath: 'apps/curriculum-flow/Dockerfile',
    manifestPath: 'deploy/cloud-run/curriculum-flow-service.yaml',
    cloudBuildConfigPath: 'deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml',
    legacyGithubWorkflowPath: '.github/workflows/deploy-curriculum-flow.yml',
    runtimeServiceAccount: `cf-frontend-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    expectedIngress: 'all',
    allowUnauthenticated: true,
    canonicalDomains: ['curriculumflow.com.ng', 'www.curriculumflow.com.ng'],
    artifactImageUri: `${CANONICAL_ARTIFACT_REGISTRY_PREFIX}/curriculum-flow`,
    siblingServices: ['curriculum-server', 'unified-backend', 'curriculum-scme'],
    requiredHealthPaths: ['/healthz', '/']
  },
  'unified-backend': {
    serviceName: 'unified-backend',
    canonicalTriggerName: 'unified-backend-deploy',
    applicationIdentity: 'unified_backend',
    dockerfilePath: 'apps/unified-backend/Dockerfile',
    manifestPath: 'deploy/cloud-run/unified-backend-service.yaml',
    cloudBuildConfigPath: 'deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml',
    legacyGithubWorkflowPath: '.github/workflows/deploy-unified-backend.yml',
    runtimeServiceAccount: `backend-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    expectedIngress: 'internal',
    allowUnauthenticated: false,
    canonicalDomains: [],
    artifactImageUri: `${CANONICAL_ARTIFACT_REGISTRY_PREFIX}/unified-backend`,
    siblingServices: ['curriculum-server', 'curriculum-flow', 'curriculum-scme'],
    requiredHealthPaths: ['/healthz', '/api/health', '/']
  },
  'curriculum-scme': {
    serviceName: 'curriculum-scme',
    canonicalTriggerName: 'curriculum-scme-deploy',
    applicationIdentity: 'curriculum_scme',
    dockerfilePath: 'apps/scme/Dockerfile',
    manifestPath: 'deploy/cloud-run/curriculum-scme-service.yaml',
    cloudBuildConfigPath: 'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml',
    legacyGithubWorkflowPath: '.github/workflows/deploy-curriculum-scme.yml',
    runtimeServiceAccount: `scme-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    expectedIngress: 'internal',
    allowUnauthenticated: false,
    canonicalDomains: [],
    artifactImageUri: `${CANONICAL_ARTIFACT_REGISTRY_PREFIX}/curriculum-scme`,
    siblingServices: ['curriculum-server', 'curriculum-flow', 'unified-backend'],
    requiredHealthPaths: ['/readyz', '/api/v1/scme/health']
  }
};

export const PROVISIONING_AGENT_REGISTRATION_STATUS = Object.freeze({
  serviceName: 'curriculum-provisioning-agent',
  canonicalTriggerName: 'curriculum-provisioning-agent-deploy',
  deployerServiceAccount: CANONICAL_DEPLOYER_SA,
  runtimeServiceAccount: `provisioning-agent-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  artifactImageUri: null as string | null,
  status: 'BLOCKED_PREREQUISITES_NOT_SATISFIED',
  reason: 'Repository contains only in-process library server/cipaAgentService.ts; no standalone entrypoint, Dockerfile, or Cloud Run manifest exists.'
});

export const ALL_MANAGED_APPLICATION_SERVICES: readonly ManagedApplicationService[] = [
  'curriculum-server',
  'curriculum-flow',
  'unified-backend',
  'curriculum-scme'
];

export const RUNTIME_SERVICE_ACCOUNTS: readonly string[] = [
  ...ALL_MANAGED_APPLICATION_SERVICES.map(
    (svc) => APPLICATION_DEPLOY_CONTRACTS[svc].runtimeServiceAccount
  ),
  PROVISIONING_AGENT_REGISTRATION_STATUS.runtimeServiceAccount
];

export interface GovernanceCheckResult {
  allowed: boolean;
  violations: string[];
  verifiedControls: string[];
}

export function isManagedApplicationService(value: string): value is ManagedApplicationService {
  return Object.prototype.hasOwnProperty.call(APPLICATION_DEPLOY_CONTRACTS, value);
}

/**
 * Enforces strict separation between the build/deployment execution identity
 * (`curriculum-ci-deployer`) and each application's designated Cloud Run runtime
 * identity (`cs-frontend-runtime`, `cf-frontend-runtime`, `backend-runtime`,
 * `scme-runtime`), while prohibiting legacy `vertex-express`, PR validation SA,
 * and default Compute / Cloud Build accounts.
 */
export interface SourceProvenanceInput {
  triggerContext: DeploymentTriggerContext;
  branchName: string;
  nativeCommitSha?: string;
  commitShaOverride?: string;
  gitHeadCommitSha?: string;
  workspaceClean?: boolean;
  commitOnMainBranch?: boolean;
  executeDeploy?: boolean;
  manualDeployApproved?: boolean;
  approvalRef?: string;
}

/**
 * Verifies source provenance and prevents manual `gcloud builds submit` runs
 * from impersonating push-to-main triggers or deploying unverified/dirty code.
 */
export function verifySourceProvenance(input: SourceProvenanceInput): GovernanceCheckResult {
  const violations: string[] = [];
  const verifiedControls: string[] = [];

  const nativeSha = (input.nativeCommitSha || '').trim();
  const overrideSha = (input.commitShaOverride || '').trim();
  const gitHeadSha = (input.gitHeadCommitSha || '').trim();
  const branchName = (input.branchName || '').trim();
  const executeDeploy = input.executeDeploy !== false;
  const approvalRef = (input.approvalRef || '').trim();
  const shaPattern = /^[0-9a-f]{40}$/i;

  if (input.triggerContext === 'pull_request') {
    violations.push('PROVENANCE_PR_FORBIDDEN: Pull-request contexts cannot run privileged deployments.');
  } else if (input.triggerContext === 'main_branch') {
    if (!nativeSha || !shaPattern.test(nativeSha)) {
      violations.push(
        `MAIN_TRIGGER_MISSING_NATIVE_SHA: Trigger context 'main_branch' requires a native 40-hex COMMIT_SHA from Cloud Build (got '${nativeSha || '<empty>'}'). Manual runs must use _TRIGGER_CONTEXT=manual.`
      );
    } else {
      verifiedControls.push(`native_commit_sha=${nativeSha}`);
    }
    if (overrideSha && overrideSha.toLowerCase() !== nativeSha.toLowerCase()) {
      violations.push(
        `COMMIT_SHA_OVERRIDE_MISMATCH: _COMMIT_SHA_OVERRIDE ('${overrideSha}') disagrees with native COMMIT_SHA ('${nativeSha}').`
      );
    }
    if (branchName !== 'main') {
      violations.push(
        `MAIN_TRIGGER_INVALID_BRANCH: Trigger context 'main_branch' requires exact branch 'main' (got '${branchName || '<empty>'}').`
      );
    } else {
      verifiedControls.push('main_trigger_branch=main');
    }
  } else if (input.triggerContext === 'manual') {
    const resolvedSha = nativeSha || overrideSha;
    if (!resolvedSha || !shaPattern.test(resolvedSha)) {
      violations.push(
        `MANUAL_INVALID_COMMIT_SHA: Manual runs require a full 40-hex commit SHA (got '${resolvedSha || '<empty>'}').`
      );
    } else {
      verifiedControls.push(`manual_resolved_sha=${resolvedSha}`);
    }
    if (nativeSha && overrideSha && nativeSha.toLowerCase() !== overrideSha.toLowerCase()) {
      violations.push(
        `COMMIT_SHA_OVERRIDE_MISMATCH: _COMMIT_SHA_OVERRIDE ('${overrideSha}') disagrees with native COMMIT_SHA ('${nativeSha}').`
      );
    }
    if (executeDeploy) {
      if (branchName !== 'main') {
        violations.push(
          `MANUAL_LIVE_DEPLOY_REQUIRES_MAIN: Manual live deployment requires explicit branch 'main' (got '${branchName || '<empty>'}').`
        );
      }
      if (!input.manualDeployApproved) {
        violations.push(
          'MANUAL_LIVE_DEPLOY_UNAPPROVED: Manual live deployment requires _MANUAL_DEPLOY_APPROVED=true.'
        );
      } else {
        verifiedControls.push('manual_deploy_approved=true');
      }
      if (
        !approvalRef ||
        approvalRef.toUpperCase() === 'UNSET' ||
        approvalRef.toUpperCase() === 'CLOUD_BUILD_NATIVE_APPROVAL'
      ) {
        violations.push(
          `MANUAL_APPROVAL_REF_REQUIRED: Manual live deployment requires an explicit change/approval reference (got '${approvalRef || '<empty>'}').`
        );
      } else {
        verifiedControls.push(`manual_approval_ref=${approvalRef}`);
      }
    }
  }

  const resolvedCommit = (nativeSha || overrideSha).toLowerCase();
  if (gitHeadSha) {
    if (!shaPattern.test(gitHeadSha)) {
      violations.push(`INVALID_GIT_HEAD_SHA: git rev-parse HEAD returned invalid SHA '${gitHeadSha}'.`);
    } else if (resolvedCommit && gitHeadSha.toLowerCase() !== resolvedCommit) {
      violations.push(
        `GIT_HEAD_MISMATCH: Checked-out git HEAD ('${gitHeadSha}') does not match declared commit SHA ('${resolvedCommit}').`
      );
    } else {
      verifiedControls.push(`git_head_verified=${gitHeadSha}`);
    }
  }

  if (input.workspaceClean === false) {
    violations.push('DIRTY_WORKSPACE_FORBIDDEN: Uncommitted changes detected in source workspace.');
  } else if (input.workspaceClean === true) {
    verifiedControls.push('workspace_clean=true');
  }

  if (executeDeploy && input.commitOnMainBranch === false) {
    violations.push('COMMIT_NOT_ON_MAIN: Declared commit SHA is not an ancestor of origin/main.');
  } else if (input.commitOnMainBranch === true) {
    verifiedControls.push('commit_on_origin_main=true');
  }

  return {
    allowed: violations.length === 0,
    violations,
    verifiedControls
  };
}

export function assertDeploymentExecutionBoundary(params: {
  serviceName: ManagedApplicationService;
  executionIdentity: string;
  targetRuntimeServiceAccount: string;
  triggerContext: DeploymentTriggerContext;
  branchName: string;
  commitSha: string;
  allowNonMainDryRun?: boolean;
  executeDeploy?: boolean;
  nativeCommitSha?: string;
  commitShaOverride?: string;
  gitHeadCommitSha?: string;
  workspaceClean?: boolean;
  commitOnMainBranch?: boolean;
  manualDeployApproved?: boolean;
  approvalRef?: string;
}): GovernanceCheckResult {
  const contract = APPLICATION_DEPLOY_CONTRACTS[params.serviceName];
  const violations: string[] = [];
  const verifiedControls: string[] = [];

  const execSa = params.executionIdentity.trim().toLowerCase();
  const runtimeSa = params.targetRuntimeServiceAccount.trim().toLowerCase();
  const commitSha = params.commitSha.trim();
  const branchName = params.branchName.trim();
  const executeDeploy = params.executeDeploy !== false;

  // 1. Pull requests must NEVER access privileged deployment pipelines
  if (params.triggerContext === 'pull_request') {
    violations.push(
      'SECURITY_BOUNDARY: Pull-request builds are prohibited from executing privileged Cloud Build deployment pipelines.'
    );
  } else if (params.triggerContext !== 'main_branch' && params.triggerContext !== 'manual') {
    violations.push(`Invalid trigger context '${String(params.triggerContext)}'.`);
  } else {
    verifiedControls.push(`trigger_context=${params.triggerContext}`);
  }

  // 2. Branch provenance gate (production deploys must originate from approved `main`)
  if (executeDeploy && branchName !== 'main') {
    violations.push(
      `UNTRUSTED_SOURCE_BRANCH: Live Cloud Run deployment for '${params.serviceName}' requires approved branch 'main' (got '${branchName || '<empty>'}').`
    );
  } else if (!executeDeploy && branchName !== 'main' && !params.allowNonMainDryRun) {
    violations.push(
      `UNTRUSTED_SOURCE_BRANCH: Non-main branch '${branchName || '<empty>'}' requires explicit dry-run mode (allowNonMainDryRun=true, executeDeploy=false).`
    );
  } else {
    verifiedControls.push(`source_branch=${branchName}`);
  }

  // 3. Full 40-character immutable Git commit SHA required (no mutable tags)
  if (!/^[0-9a-f]{40}$/i.test(commitSha) || commitSha.toLowerCase() === 'latest') {
    violations.push(
      `INVALID_COMMIT_SHA: Expected full 40-character hexadecimal Git commit SHA (got '${commitSha || '<empty>'}').`
    );
  } else {
    verifiedControls.push(`commit_sha=${commitSha}`);
  }

  // 3b. Optional strict source provenance checks (when supplied by Cloud Build Step 1/2 or tests)
  if (
    params.nativeCommitSha !== undefined ||
    params.commitShaOverride !== undefined ||
    params.gitHeadCommitSha !== undefined ||
    params.workspaceClean !== undefined ||
    params.commitOnMainBranch !== undefined ||
    params.manualDeployApproved !== undefined ||
    params.approvalRef !== undefined
  ) {
    const provenance = verifySourceProvenance({
      triggerContext: params.triggerContext,
      branchName,
      nativeCommitSha: params.nativeCommitSha ?? (params.triggerContext === 'main_branch' ? commitSha : ''),
      commitShaOverride: params.commitShaOverride,
      gitHeadCommitSha: params.gitHeadCommitSha,
      workspaceClean: params.workspaceClean,
      commitOnMainBranch: params.commitOnMainBranch,
      executeDeploy,
      manualDeployApproved: params.manualDeployApproved,
      approvalRef: params.approvalRef
    });
    violations.push(...provenance.violations);
    verifiedControls.push(...provenance.verifiedControls);
  }

  // 4. Execution identity must be the reused canonical deployer SA (never runtime, PR SA, legacy, or default SAs)
  if (!execSa) {
    violations.push('MISSING_EXECUTION_IDENTITY: Active Cloud Build service account is empty.');
  } else if (execSa !== CANONICAL_DEPLOYER_SA) {
    violations.push(
      `INVALID_EXECUTION_IDENTITY: Deployment must execute as reused canonical deployer '${CANONICAL_DEPLOYER_SA}' (got '${execSa}').`
    );
  } else {
    verifiedControls.push(`deployer_identity=${execSa}`);
  }

  if (RUNTIME_SERVICE_ACCOUNTS.includes(execSa)) {
    violations.push(
      `IDENTITY_CONFUSION: Runtime service account '${execSa}' must never be used as a Cloud Build deployer identity.`
    );
  }

  // 5. Runtime identity must match the exact canonical runtime SA for the target service
  if (runtimeSa !== contract.runtimeServiceAccount) {
    violations.push(
      `RUNTIME_IDENTITY_DRIFT: '${params.serviceName}' requires runtime SA '${contract.runtimeServiceAccount}' (got '${runtimeSa || '<empty>'}').`
    );
  } else {
    verifiedControls.push(`runtime_identity=${runtimeSa}`);
  }

  if (runtimeSa === CANONICAL_DEPLOYER_SA) {
    violations.push(
      `DEPLOYER_AS_RUNTIME_FORBIDDEN: Deployer SA '${CANONICAL_DEPLOYER_SA}' must never become a Cloud Run runtime identity.`
    );
  }
  if (runtimeSa === LEGACY_FORBIDDEN_SA) {
    violations.push(
      `LEGACY_RUNTIME_FORBIDDEN: Legacy '${LEGACY_FORBIDDEN_SA}' must not be assigned as active runtime SA.`
    );
  }

  return {
    allowed: violations.length === 0,
    violations,
    verifiedControls
  };
}

/**
 * Verifies that an Artifact Registry image reference points to the exact canonical
 * repository/service and uses an immutable `@sha256:<64-hex>` digest (never `:latest`
 * or mutable tags).
 */
export function assertImmutableImageDigest(
  serviceName: ManagedApplicationService,
  imageRefRaw: string
): GovernanceCheckResult {
  const contract = APPLICATION_DEPLOY_CONTRACTS[serviceName];
  const imageRef = imageRefRaw.trim();
  const violations: string[] = [];
  const verifiedControls: string[] = [];

  if (!imageRef) {
    violations.push(`Missing Artifact Registry image reference for '${serviceName}'.`);
    return { allowed: false, violations, verifiedControls };
  }

  if (/:latest\b/i.test(imageRef)) {
    violations.push(`Mutable ':latest' tag is strictly prohibited: '${imageRef}'.`);
  }

  const expectedPrefix = `${contract.artifactImageUri}@sha256:`;
  if (!imageRef.startsWith(expectedPrefix)) {
    violations.push(
      `Image reference '${imageRef}' does not match canonical immutable prefix '${expectedPrefix}'.`
    );
  } else {
    const digestHex = imageRef.slice(expectedPrefix.length);
    if (!/^[0-9a-f]{64}$/.test(digestHex)) {
      violations.push(
        `Image digest '${digestHex}' is not a valid 64-character lowercase SHA-256 hex digest.`
      );
    } else {
      verifiedControls.push(`immutable_digest=${imageRef}`);
    }
  }

  return { allowed: violations.length === 0, violations, verifiedControls };
}

export interface RuntimeConfigSnapshot {
  readonly envVarNames: readonly string[];
  readonly secretReferences: readonly string[];
  readonly serviceAccount: string;
  readonly ingress: string;
}

/**
 * Confirms that a Cloud Run deployment preserved the target service's existing runtime
 * service account, environment variable keys, Secret Manager references, and ingress
 * boundary without unintentional removals or drift.
 */
export function verifyPreservedRuntimeConfig(params: {
  serviceName: ManagedApplicationService;
  before: RuntimeConfigSnapshot;
  after: RuntimeConfigSnapshot;
}): GovernanceCheckResult {
  const contract = APPLICATION_DEPLOY_CONTRACTS[params.serviceName];
  const violations: string[] = [];
  const verifiedControls: string[] = [];

  if (params.after.serviceAccount.trim() !== contract.runtimeServiceAccount) {
    violations.push(
      `Post-deploy runtime SA '${params.after.serviceAccount}' does not match canonical '${contract.runtimeServiceAccount}'.`
    );
  } else if (
    params.before.serviceAccount.trim() &&
    params.before.serviceAccount.trim() !== params.after.serviceAccount.trim()
  ) {
    violations.push(
      `Runtime SA changed unexpectedly from '${params.before.serviceAccount}' to '${params.after.serviceAccount}'.`
    );
  } else {
    verifiedControls.push(`preserved_runtime_sa=${params.after.serviceAccount.trim()}`);
  }

  if (params.after.serviceAccount.trim() === CANONICAL_DEPLOYER_SA) {
    violations.push('Deployer service account became Cloud Run runtime service account.');
  }

  const afterEnvSet = new Set(params.after.envVarNames.map((k) => k.trim()).filter(Boolean));
  const missingEnv = params.before.envVarNames
    .map((k) => k.trim())
    .filter((k) => k && !afterEnvSet.has(k));
  if (missingEnv.length > 0) {
    violations.push(
      `Existing environment variable(s) lost during deployment of '${params.serviceName}': ${missingEnv.join(', ')}.`
    );
  } else {
    verifiedControls.push(`preserved_env_vars=${params.before.envVarNames.length}`);
  }

  const afterSecretSet = new Set(params.after.secretReferences.map((s) => s.trim()).filter(Boolean));
  const missingSecrets = params.before.secretReferences
    .map((s) => s.trim())
    .filter((s) => s && !afterSecretSet.has(s));
  if (missingSecrets.length > 0) {
    violations.push(
      `Existing Secret Manager binding(s) lost during deployment of '${params.serviceName}': ${missingSecrets.join(', ')}.`
    );
  } else {
    verifiedControls.push(`preserved_secrets=${params.before.secretReferences.length}`);
  }

  if (contract.expectedIngress === 'internal' && params.after.ingress.trim() !== 'internal') {
    violations.push(
      `SECURITY_VIOLATION: '${params.serviceName}' ingress '${params.after.ingress}' MUST remain 'internal'.`
    );
  } else if (
    params.before.ingress.trim() &&
    params.after.ingress.trim() &&
    params.before.ingress.trim() !== params.after.ingress.trim()
  ) {
    violations.push(
      `Ingress annotation drifted on '${params.serviceName}' from '${params.before.ingress}' to '${params.after.ingress}'.`
    );
  } else {
    verifiedControls.push(`preserved_ingress=${params.after.ingress.trim() || contract.expectedIngress}`);
  }

  return { allowed: violations.length === 0, violations, verifiedControls };
}

/**
 * Verifies that none of the unrelated sibling Cloud Run services changed revision
 * during a single-service deployment.
 */
export function verifyCrossServiceIsolation(params: {
  targetService: ManagedApplicationService;
  beforeRevisions: Record<string, string>;
  afterRevisions: Record<string, string>;
}): GovernanceCheckResult {
  const contract = APPLICATION_DEPLOY_CONTRACTS[params.targetService];
  const violations: string[] = [];
  const verifiedControls: string[] = [];

  for (const sibling of contract.siblingServices) {
    const before = (params.beforeRevisions[sibling] ?? 'UNAVAILABLE').trim();
    const after = (params.afterRevisions[sibling] ?? 'UNAVAILABLE').trim();
    if (before !== after) {
      violations.push(
        `CROSS_SERVICE_ISOLATION_VIOLATION: Unrelated service '${sibling}' changed revision from '${before}' to '${after}' during '${params.targetService}' deployment.`
      );
    } else {
      verifiedControls.push(`${sibling}:unchanged(${before})`);
    }
  }

  return { allowed: violations.length === 0, violations, verifiedControls };
}

export interface CloudRunIamPolicy {
  bindings?: Array<{
    role?: string;
    members?: string[];
  }>;
}

/**
 * Verifies that `curriculum-scme` retains strict internal-only ingress and zero
 * public unauthenticated invoker bindings (`allUsers` / `allAuthenticatedUsers`).
 */
export function verifyScmeAccessRestrictions(params: {
  ingress: string;
  iamPolicy: CloudRunIamPolicy;
}): GovernanceCheckResult {
  const violations: string[] = [];
  const verifiedControls: string[] = [];

  if (params.ingress.trim() !== 'internal') {
    violations.push(
      `SCME_INGRESS_VIOLATION: curriculum-scme ingress is '${params.ingress || '<unset>'}', expected 'internal'.`
    );
  } else {
    verifiedControls.push('scme_ingress=internal');
  }

  const forbiddenPublicMembers = new Set(['allusers', 'allauthenticatedusers']);
  for (const binding of params.iamPolicy.bindings ?? []) {
    for (const member of binding.members ?? []) {
      if (forbiddenPublicMembers.has(member.trim().toLowerCase())) {
        violations.push(
          `SCME_UNAUTHENTICATED_VIOLATION: curriculum-scme IAM policy grants '${binding.role ?? 'unknown'}' to forbidden public member '${member}'.`
        );
      }
    }
  }
  if (violations.length === 0) {
    verifiedControls.push('scme_unauthenticated_access=blocked');
  }

  return { allowed: violations.length === 0, violations, verifiedControls };
}

export interface CloudBuildDeploymentAuditRecord {
  event: 'CLOUD_BUILD_DEPLOYMENT_AUDIT_RECORD';
  schemaVersion: '1.0.0';
  generatedAt: string;
  authority: 'GOOGLE_CLOUD_BUILD';
  assignment: 'assignment-2-application-deployment-migration';
  projectId: string;
  projectNumber: string;
  region: string;
  repository: string;
  branch: string;
  commitSha: string;
  cloudBuildId: string;
  triggerContext: DeploymentTriggerContext;
  mode: 'LIVE_DEPLOY' | 'DRY_RUN_NO_DEPLOY';
  serviceName: ManagedApplicationService;
  applicationIdentity: string;
  dockerfilePath: string;
  deployerServiceAccount: string;
  runtimeServiceAccount: string;
  immutableImageDigest: string;
  previousRevision: string;
  deployedRevision: string;
  serviceUrl: string;
  ingress: string;
  preservedEnvVarCount: number;
  preservedSecretCount: number;
  healthVerificationStatus: 'PASS' | 'FAIL' | 'SKIPPED_DRY_RUN';
  crossServiceIsolationStatus: 'PASS' | 'FAIL' | 'SKIPPED_DRY_RUN';
  siblingRevisionsUnchanged: Record<string, string>;
  approvalReference: string;
  status: 'PASS' | 'FAIL';
}

export function buildDeploymentAuditRecord(params: {
  serviceName: ManagedApplicationService;
  branch: string;
  commitSha: string;
  cloudBuildId: string;
  triggerContext: DeploymentTriggerContext;
  mode: 'LIVE_DEPLOY' | 'DRY_RUN_NO_DEPLOY';
  deployerServiceAccount: string;
  runtimeServiceAccount: string;
  immutableImageDigest: string;
  previousRevision: string;
  deployedRevision: string;
  serviceUrl: string;
  ingress: string;
  preservedEnvVarCount: number;
  preservedSecretCount: number;
  healthVerificationStatus: 'PASS' | 'FAIL' | 'SKIPPED_DRY_RUN';
  crossServiceIsolationStatus: 'PASS' | 'FAIL' | 'SKIPPED_DRY_RUN';
  siblingRevisionsUnchanged: Record<string, string>;
  approvalReference?: string;
}): CloudBuildDeploymentAuditRecord {
  const contract = APPLICATION_DEPLOY_CONTRACTS[params.serviceName];
  const failed =
    params.healthVerificationStatus === 'FAIL' ||
    params.crossServiceIsolationStatus === 'FAIL' ||
    params.deployerServiceAccount.trim().toLowerCase() !== CANONICAL_DEPLOYER_SA ||
    params.runtimeServiceAccount.trim().toLowerCase() !== contract.runtimeServiceAccount;

  return {
    event: 'CLOUD_BUILD_DEPLOYMENT_AUDIT_RECORD',
    schemaVersion: '1.0.0',
    generatedAt: new Date().toISOString(),
    authority: 'GOOGLE_CLOUD_BUILD',
    assignment: 'assignment-2-application-deployment-migration',
    projectId: CANONICAL_PROJECT_ID,
    projectNumber: CANONICAL_PROJECT_NUMBER,
    region: CANONICAL_REGION,
    repository: CANONICAL_REPOSITORY,
    branch: params.branch.trim() || 'unspecified',
    commitSha: params.commitSha.trim(),
    cloudBuildId: params.cloudBuildId.trim() || 'LOCAL_VERIFICATION',
    triggerContext: params.triggerContext,
    mode: params.mode,
    serviceName: params.serviceName,
    applicationIdentity: contract.applicationIdentity,
    dockerfilePath: contract.dockerfilePath,
    deployerServiceAccount: params.deployerServiceAccount.trim(),
    runtimeServiceAccount: params.runtimeServiceAccount.trim(),
    immutableImageDigest: params.immutableImageDigest.trim(),
    previousRevision: params.previousRevision.trim() || 'UNAVAILABLE',
    deployedRevision: params.deployedRevision.trim() || 'DRY_RUN_NOT_DEPLOYED',
    serviceUrl: params.serviceUrl.trim() || 'UNAVAILABLE',
    ingress: params.ingress.trim() || contract.expectedIngress,
    preservedEnvVarCount: params.preservedEnvVarCount,
    preservedSecretCount: params.preservedSecretCount,
    healthVerificationStatus: params.healthVerificationStatus,
    crossServiceIsolationStatus: params.crossServiceIsolationStatus,
    siblingRevisionsUnchanged: params.siblingRevisionsUnchanged,
    approvalReference: params.approvalReference?.trim() || 'CLOUD_BUILD_NATIVE_APPROVAL',
    status: failed ? 'FAIL' : 'PASS'
  };
}

function parseCsvList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseJsonObject<T>(raw: string | undefined, fallback: T): T {
  if (!raw || !raw.trim()) {
    return fallback;
  }
  return JSON.parse(raw) as T;
}

async function runCli(): Promise<void> {
  const command = process.argv[2];

  if (command === 'verify-source-provenance') {
    const result = verifySourceProvenance({
      triggerContext: (process.env.CB_TRIGGER_CONTEXT || 'manual') as DeploymentTriggerContext,
      branchName: process.env.CB_BRANCH_NAME || '',
      nativeCommitSha: process.env.CB_COMMIT_SHA || '',
      commitShaOverride: process.env.CB_COMMIT_SHA_OVERRIDE || '',
      gitHeadCommitSha: process.env.CB_GIT_HEAD_SHA || '',
      workspaceClean:
        process.env.CB_WORKSPACE_CLEAN === undefined || process.env.CB_WORKSPACE_CLEAN === ''
          ? undefined
          : process.env.CB_WORKSPACE_CLEAN === 'true',
      commitOnMainBranch:
        process.env.CB_COMMIT_ON_MAIN === undefined || process.env.CB_COMMIT_ON_MAIN === ''
          ? undefined
          : process.env.CB_COMMIT_ON_MAIN === 'true',
      executeDeploy: process.env.CB_EXECUTE_DEPLOY !== 'false',
      manualDeployApproved: process.env.CB_MANUAL_DEPLOY_APPROVED === 'true',
      approvalRef: process.env.CB_APPROVAL_REF || ''
    });
    console.log(JSON.stringify(result));
    if (!result.allowed) {
      process.exit(1);
    }
    return;
  }

  if (command === 'assert-deploy-boundary') {
    const serviceRaw = (process.env.CB_TARGET_SERVICE || '').trim();
    if (!isManagedApplicationService(serviceRaw)) {
      console.error(JSON.stringify({ allowed: false, violations: [`Unknown target service '${serviceRaw}'`] }));
      process.exit(1);
    }
    const result = assertDeploymentExecutionBoundary({
      serviceName: serviceRaw,
      executionIdentity: process.env.CB_ACTIVE_IDENTITY || '',
      targetRuntimeServiceAccount: process.env.CB_RUNTIME_SA || '',
      triggerContext: (process.env.CB_TRIGGER_CONTEXT || 'manual') as DeploymentTriggerContext,
      branchName: process.env.CB_BRANCH_NAME || '',
      commitSha: process.env.CB_COMMIT_SHA || '',
      allowNonMainDryRun: process.env.CB_ALLOW_NON_MAIN_DRY_RUN === 'true',
      executeDeploy: process.env.CB_EXECUTE_DEPLOY !== 'false',
      nativeCommitSha: process.env.CB_NATIVE_COMMIT_SHA,
      commitShaOverride: process.env.CB_COMMIT_SHA_OVERRIDE,
      gitHeadCommitSha: process.env.CB_GIT_HEAD_SHA,
      workspaceClean:
        process.env.CB_WORKSPACE_CLEAN === undefined || process.env.CB_WORKSPACE_CLEAN === ''
          ? undefined
          : process.env.CB_WORKSPACE_CLEAN === 'true',
      commitOnMainBranch:
        process.env.CB_COMMIT_ON_MAIN === undefined || process.env.CB_COMMIT_ON_MAIN === ''
          ? undefined
          : process.env.CB_COMMIT_ON_MAIN === 'true',
      manualDeployApproved:
        process.env.CB_MANUAL_DEPLOY_APPROVED === undefined
          ? undefined
          : process.env.CB_MANUAL_DEPLOY_APPROVED === 'true',
      approvalRef: process.env.CB_APPROVAL_REF
    });
    console.log(JSON.stringify(result));
    if (!result.allowed) {
      process.exit(1);
    }
    return;
  }

  if (command === 'assert-immutable-digest') {
    const serviceRaw = (process.env.CB_TARGET_SERVICE || '').trim();
    if (!isManagedApplicationService(serviceRaw)) {
      console.error(JSON.stringify({ allowed: false, violations: [`Unknown target service '${serviceRaw}'`] }));
      process.exit(1);
    }
    const result = assertImmutableImageDigest(serviceRaw, process.env.CB_IMAGE_DIGEST || '');
    console.log(JSON.stringify(result));
    if (!result.allowed) {
      process.exit(1);
    }
    return;
  }

  if (command === 'verify-config-preservation') {
    const serviceRaw = (process.env.CB_TARGET_SERVICE || '').trim();
    if (!isManagedApplicationService(serviceRaw)) {
      console.error(JSON.stringify({ allowed: false, violations: [`Unknown target service '${serviceRaw}'`] }));
      process.exit(1);
    }
    const result = verifyPreservedRuntimeConfig({
      serviceName: serviceRaw,
      before: {
        envVarNames: parseCsvList(process.env.CB_BEFORE_ENV_VARS),
        secretReferences: parseCsvList(process.env.CB_BEFORE_SECRETS),
        serviceAccount: process.env.CB_BEFORE_RUNTIME_SA || '',
        ingress: process.env.CB_BEFORE_INGRESS || ''
      },
      after: {
        envVarNames: parseCsvList(process.env.CB_AFTER_ENV_VARS),
        secretReferences: parseCsvList(process.env.CB_AFTER_SECRETS),
        serviceAccount: process.env.CB_AFTER_RUNTIME_SA || '',
        ingress: process.env.CB_AFTER_INGRESS || ''
      }
    });
    console.log(JSON.stringify(result));
    if (!result.allowed) {
      process.exit(1);
    }
    return;
  }

  if (command === 'verify-isolation') {
    const serviceRaw = (process.env.CB_TARGET_SERVICE || '').trim();
    if (!isManagedApplicationService(serviceRaw)) {
      console.error(JSON.stringify({ allowed: false, violations: [`Unknown target service '${serviceRaw}'`] }));
      process.exit(1);
    }
    const result = verifyCrossServiceIsolation({
      targetService: serviceRaw,
      beforeRevisions: parseJsonObject<Record<string, string>>(process.env.CB_BEFORE_SIBLINGS_JSON, {}),
      afterRevisions: parseJsonObject<Record<string, string>>(process.env.CB_AFTER_SIBLINGS_JSON, {})
    });
    console.log(JSON.stringify(result));
    if (!result.allowed) {
      process.exit(1);
    }
    return;
  }

  if (command === 'verify-scme-access') {
    const policy = parseJsonObject<CloudRunIamPolicy>(process.env.CB_SCME_IAM_POLICY_JSON, {});
    const result = verifyScmeAccessRestrictions({
      ingress: process.env.CB_SCME_INGRESS || '',
      iamPolicy: policy
    });
    console.log(JSON.stringify(result));
    if (!result.allowed) {
      process.exit(1);
    }
    return;
  }

  if (command === 'emit-audit-report') {
    const serviceRaw = (process.env.CB_TARGET_SERVICE || '').trim();
    if (!isManagedApplicationService(serviceRaw)) {
      console.error(JSON.stringify({ event: 'CLOUD_BUILD_DEPLOYMENT_HELPER_ERROR', error: `Unknown target service '${serviceRaw}'` }));
      process.exit(1);
    }
    const outPath =
      process.env.CB_AUDIT_REPORT_PATH ||
      path.resolve(process.cwd(), `artifacts/cloudbuild-deploy/${serviceRaw}-audit.json`);
    const record = buildDeploymentAuditRecord({
      serviceName: serviceRaw,
      branch: process.env.CB_BRANCH_NAME || 'main',
      commitSha: process.env.CB_COMMIT_SHA || '',
      cloudBuildId: process.env.CB_BUILD_ID || 'LOCAL_VERIFICATION',
      triggerContext: (process.env.CB_TRIGGER_CONTEXT || 'main_branch') as DeploymentTriggerContext,
      mode: process.env.CB_DEPLOY_MODE === 'DRY_RUN_NO_DEPLOY' ? 'DRY_RUN_NO_DEPLOY' : 'LIVE_DEPLOY',
      deployerServiceAccount: process.env.CB_ACTIVE_IDENTITY || '',
      runtimeServiceAccount: process.env.CB_RUNTIME_SA || '',
      immutableImageDigest: process.env.CB_IMAGE_DIGEST || '',
      previousRevision: process.env.CB_PREVIOUS_REVISION || 'UNAVAILABLE',
      deployedRevision: process.env.CB_DEPLOYED_REVISION || 'DRY_RUN_NOT_DEPLOYED',
      serviceUrl: process.env.CB_SERVICE_URL || 'UNAVAILABLE',
      ingress: process.env.CB_INGRESS || APPLICATION_DEPLOY_CONTRACTS[serviceRaw].expectedIngress,
      preservedEnvVarCount: Number(process.env.CB_PRESERVED_ENV_COUNT || '0'),
      preservedSecretCount: Number(process.env.CB_PRESERVED_SECRET_COUNT || '0'),
      healthVerificationStatus: (process.env.CB_HEALTH_STATUS || 'PASS') as
        | 'PASS'
        | 'FAIL'
        | 'SKIPPED_DRY_RUN',
      crossServiceIsolationStatus: (process.env.CB_ISOLATION_STATUS || 'PASS') as
        | 'PASS'
        | 'FAIL'
        | 'SKIPPED_DRY_RUN',
      siblingRevisionsUnchanged: parseJsonObject<Record<string, string>>(
        process.env.CB_AFTER_SIBLINGS_JSON,
        {}
      ),
      approvalReference: process.env.CB_APPROVAL_REF || undefined
    });

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify(record));
    if (record.status !== 'PASS') {
      process.exit(1);
    }
    return;
  }

  console.error(
    'Usage: tsx scripts/cloudbuild/deploymentHelpers.ts <verify-source-provenance|assert-deploy-boundary|assert-immutable-digest|verify-config-preservation|verify-isolation|verify-scme-access|emit-audit-report>'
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
    console.error(JSON.stringify({ event: 'CLOUD_BUILD_DEPLOYMENT_HELPER_ERROR', error: message }));
    process.exit(1);
  });
}
