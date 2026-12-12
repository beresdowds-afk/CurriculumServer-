/**
 * Priority 3 (P3.2 & P3.3) — Workload Identity Federation (WIF), Deployer IAM,
 * and Production Service-Account Identity Reconciliation Governance.
 *
 * Enforces:
 *  - Zero duplicate/redundant WIF pool/provider creation; verifies canonical
 *    `github-actions-pool` / `github-actions-provider` trust chain.
 *  - Exact repository attributeCondition (rejects empty, wildcard, prefix, or OR conditions).
 *  - Zero static service-account JSON keys; keyless OIDC WIF only.
 *  - Strict separation between CI deployer SA (`curriculum-ci-deployer`) and all
 *    Cloud Run runtime identities (`cs-frontend-runtime`, `cf-frontend-runtime`,
 *    `backend-runtime`, `provisioning-agent-runtime`, `billing-payments-runtime`).
 *  - Controlled migration of `curriculum-server` from legacy `vertex-express` to
 *    canonical `cs-frontend-runtime`, preserving historical `vertex-express` lifecycle
 *    tracking without unilateral deletion or role mutation.
 */

import fs from 'node:fs';
import path from 'node:path';

export const CANONICAL_GCP_PROJECT_ID = 'curious-subject-477114-e4';
export const CANONICAL_GCP_PROJECT_NUMBER = '797788066041';
export const CANONICAL_GCP_REGION = 'europe-west1';
export const CANONICAL_GITHUB_REPOSITORY = 'beresdowds-afk/CurriculumServer-';
export const CANONICAL_WIF_POOL_ID = 'github-actions-pool';
export const CANONICAL_WIF_PROVIDER_ID = 'github-actions-provider';
export const CANONICAL_WIF_PROVIDER_RESOURCE =
  `projects/${CANONICAL_GCP_PROJECT_NUMBER}/locations/global/workloadIdentityPools/${CANONICAL_WIF_POOL_ID}/providers/${CANONICAL_WIF_PROVIDER_ID}`;
export const CANONICAL_WIF_PRINCIPAL_SET =
  `principalSet://iam.googleapis.com/projects/${CANONICAL_GCP_PROJECT_NUMBER}/locations/global/workloadIdentityPools/${CANONICAL_WIF_POOL_ID}/attribute.repository/${CANONICAL_GITHUB_REPOSITORY}`;
export const CANONICAL_DEPLOYER_SA =
  `curriculum-ci-deployer@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`;
export const CANONICAL_CS_FRONTEND_SA =
  `cs-frontend-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`;
export const CANONICAL_CF_FRONTEND_SA =
  `cf-frontend-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`;
export const CANONICAL_BACKEND_SA =
  `backend-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`;
export const CANONICAL_SCME_RUNTIME_SA =
  `scme-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`;
export const CANONICAL_GEMINI_AI_SA =
  `ais-gemini-key-896645ef4fc7445@${CANONICAL_GCP_PROJECT_NUMBER}.iam.gserviceaccount.com`;
export const LEGACY_VERTEX_EXPRESS_SA =
  `vertex-express@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`;

export const APPROVED_FRONTEND_IAM_ROLES: readonly string[] = [
  'roles/logging.logWriter',
  'roles/monitoring.metricWriter'
];

export const LEGACY_VERTEX_EXPRESS_OVERPRIVILEGED_ROLES: readonly string[] = [
  'roles/aiplatform.admin',
  'roles/aiplatform.expressUser',
  'roles/aiplatform.user',
  'roles/artifactregistry.admin',
  'roles/chat.admin',
  'roles/cloudsql.admin',
  'roles/compute.instanceGroupManagerServiceAgent',
  'roles/developerconnect.readTokenAccessor'
];

export const FORBIDDEN_FRONTEND_ROLES: readonly string[] = [
  ...LEGACY_VERTEX_EXPRESS_OVERPRIVILEGED_ROLES,
  'roles/cloudsql.client',
  'roles/cloudsql.editor',
  'roles/secretmanager.secretAccessor',
  'roles/secretmanager.admin',
  'roles/artifactregistry.writer',
  'roles/run.admin',
  'roles/run.developer',
  'roles/iam.serviceAccountUser',
  'roles/iam.securityAdmin',
  'roles/owner',
  'roles/editor',
  'roles/resourcemanager.projectIamAdmin',
  'roles/billing.admin'
];

export const FORBIDDEN_DEPLOYER_BROAD_ROLES: readonly string[] = [
  'roles/owner',
  'roles/editor',
  'roles/iam.securityAdmin',
  'roles/resourcemanager.organizationAdmin',
  'roles/resourcemanager.projectIamAdmin',
  'roles/billing.admin'
];

export const REQUIRED_DEPLOYER_LEAST_PRIVILEGE_ROLES: readonly string[] = [
  'roles/run.admin',
  'roles/iam.serviceAccountUser',
  'roles/artifactregistry.writer'
];

export type IdentityLifecycleStatus =
  | 'established_production_runtime'
  | 'established_ci_deployer'
  | 'established_job_runtime'
  | 'dedicated_ai_execution_identity'
  | 'legacy_pending_production_detachment_and_decommissioning';

export interface ServiceIdentityOwnershipRecord {
  readonly serviceAccountEmail: string;
  readonly category: 'runtime' | 'deployer' | 'job' | 'operator' | 'ai_execution';
  readonly lifecycleStatus: IdentityLifecycleStatus;
  readonly ownedWorkload: string;
  readonly canonicalManifestPath: string | null;
  readonly canonicalWorkflowPath: string | null;
  readonly leastPrivilegeBoundary: string;
  readonly deletionPolicy: string;
}

/**
 * Authoritative Identity Ownership Matrix (P3.3 + Controlled CS Frontend Migration).
 * Recognises `cs-frontend-runtime` as the canonical Curriculum Server frontend runtime
 * and records `vertex-express` strictly as a legacy identity pending controlled
 * production detachment, dependency verification, and approved decommissioning.
 */
export const PRODUCTION_IDENTITY_OWNERSHIP_MATRIX: readonly ServiceIdentityOwnershipRecord[] = [
  {
    serviceAccountEmail: CANONICAL_DEPLOYER_SA,
    category: 'deployer',
    lifecycleStatus: 'established_ci_deployer',
    ownedWorkload: 'GitHub Actions keyless WIF deployment & CS-IIME governed Path B worker',
    canonicalManifestPath: null,
    canonicalWorkflowPath: '.github/workflows/deploy-*.yml & .github/workflows/csiime-governed-execution.yml',
    leastPrivilegeBoundary: 'Artifact Registry writer, Cloud Run deploy admin/developer, scoped actAs on canonical runtime SAs (cs-frontend-runtime, cf-frontend-runtime, backend-runtime); zero user keys; never attached as a Cloud Run runtime identity.',
    deletionPolicy: 'PROTECTED — required for keyless WIF deployments.'
  },
  {
    serviceAccountEmail: CANONICAL_CS_FRONTEND_SA,
    category: 'runtime',
    lifecycleStatus: 'established_production_runtime',
    ownedWorkload: 'Cloud Run service: curriculum-server (https://curriculumserver.com.ng)',
    canonicalManifestPath: 'deploy/cloud-run/curriculum-server-service.yaml',
    canonicalWorkflowPath: '.github/workflows/deploy-curriculum-server.yml',
    leastPrivilegeBoundary: 'Approved frontend roles only (roles/logging.logWriter, roles/monitoring.metricWriter); HTTP serving & reverse proxy to unified-backend; zero AI Platform, Cloud SQL, Secret Manager, Artifact Registry, Chat, Compute, or Developer Connect permissions.',
    deletionPolicy: 'PROTECTED — canonical Curriculum Server frontend runtime identity.'
  },
  {
    serviceAccountEmail: CANONICAL_CF_FRONTEND_SA,
    category: 'runtime',
    lifecycleStatus: 'established_production_runtime',
    ownedWorkload: 'Cloud Run service: curriculum-flow (https://curriculumflow.com.ng & *.curriculumflow.com.ng)',
    canonicalManifestPath: 'deploy/cloud-run/curriculum-flow-service.yaml',
    canonicalWorkflowPath: '.github/workflows/deploy-curriculum-flow.yml',
    leastPrivilegeBoundary: 'Approved frontend roles only (roles/logging.logWriter, roles/monitoring.metricWriter); school-facing frontend HTTP serving & reverse proxy to unified-backend; zero AI Platform, Cloud SQL, Secret Manager, or IAM admin roles.',
    deletionPolicy: 'PROTECTED — canonical Curriculum Flow frontend runtime identity.'
  },
  {
    serviceAccountEmail: CANONICAL_BACKEND_SA,
    category: 'runtime',
    lifecycleStatus: 'established_production_runtime',
    ownedWorkload: 'Cloud Run service: unified-backend (API, PostgreSQL RLS runtime, ADC source identity for Vertex AI impersonation)',
    canonicalManifestPath: 'deploy/cloud-run/unified-backend-service.yaml',
    canonicalWorkflowPath: '.github/workflows/deploy-unified-backend.yml',
    leastPrivilegeBoundary: 'Cloud SQL client, resource-scoped Secret Manager runtime secret accessor, bucket-scoped object user, and roles/iam.serviceAccountTokenCreator on dedicated Gemini SA (ais-gemini-key-896645ef4fc7445@...); no direct Vertex AI execution role, zero IAM admin or project creation roles.',
    deletionPolicy: 'PROTECTED — canonical Unified Backend runtime identity.'
  },
  {
    serviceAccountEmail: CANONICAL_SCME_RUNTIME_SA,
    category: 'runtime',
    lifecycleStatus: 'established_production_runtime',
    ownedWorkload: 'Cloud Run service: curriculum-scme (Central Secrets and Credentials Management Engine)',
    canonicalManifestPath: 'deploy/cloud-run/curriculum-scme-service.yaml',
    canonicalWorkflowPath: null,
    leastPrivilegeBoundary: 'Scoped Cloud SQL client for control_plane.scme_* registry, scoped Secret Manager lifecycle management for registered platform/tenant secrets, scoped Cloud KMS cryptoKeyEncrypterDecrypter on SCME key ring, logging/monitoring writers; zero IAM admin, zero frontend exposure, zero static keys.',
    deletionPolicy: 'PROTECTED — canonical CS-SCME runtime identity (provisioned separately via approved GCP governance).'
  },
  {
    serviceAccountEmail: CANONICAL_GEMINI_AI_SA,
    category: 'ai_execution',
    lifecycleStatus: 'dedicated_ai_execution_identity',
    ownedWorkload: 'Dedicated Gemini / Vertex AI impersonation target identity for unified-backend (never attached to Cloud Run or frontends)',
    canonicalManifestPath: null,
    canonicalWorkflowPath: null,
    leastPrivilegeBoundary: 'Target impersonated Vertex AI identity holding existing roles/aiplatform.user; impersonated exclusively by backend-runtime via existing roles/iam.serviceAccountTokenCreator; zero static keys; must NOT be renamed, repurposed, or attached to curriculum-server or curriculum-flow.',
    deletionPolicy: 'PROTECTED — dedicated AI impersonation target identity; do not rename, repurpose, or attach to frontends.'
  },
  {
    serviceAccountEmail: LEGACY_VERTEX_EXPRESS_SA,
    category: 'runtime',
    lifecycleStatus: 'legacy_pending_production_detachment_and_decommissioning',
    ownedWorkload: 'Historical legacy runtime identity previously attached to curriculum-server (superseded by cs-frontend-runtime in repository; pending controlled production rollout, dependency inventory, and approved retirement)',
    canonicalManifestPath: null,
    canonicalWorkflowPath: null,
    leastPrivilegeBoundary: 'Legacy over-privileged account (8 historical roles: aiplatform.admin/expressUser/user, artifactregistry.admin, chat.admin, cloudsql.admin, compute.instanceGroupManagerServiceAgent, developerconnect.readTokenAccessor). Must NOT be targeted as an active frontend runtime.',
    deletionPolicy: 'DO NOT DELETE OR DISABLE UNILATERALLY — retain untouched during controlled production migration and rollback soak; remove roles or decommission only after live GCP dependency inventory and explicit platform-owner approval.'
  },
  {
    serviceAccountEmail: `provisioning-agent-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
    category: 'runtime',
    lifecycleStatus: 'established_production_runtime',
    ownedWorkload: 'Cloud Run service: curriculum-provisioning-agent',
    canonicalManifestPath: null,
    canonicalWorkflowPath: null,
    leastPrivilegeBoundary: 'Scoped provisioning workflow runtime; cannot self-approve privileged Path B project creation.',
    deletionPolicy: 'PROTECTED — established live runtime identity.'
  },
  {
    serviceAccountEmail: `billing-payments-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
    category: 'runtime',
    lifecycleStatus: 'established_production_runtime',
    ownedWorkload: 'Cloud Run service: curriculum-billing-payments',
    canonicalManifestPath: null,
    canonicalWorkflowPath: null,
    leastPrivilegeBoundary: 'Billing & payment webhook processing only; isolated from frontend and deployer identities.',
    deletionPolicy: 'PROTECTED — established live runtime identity.'
  },
  {
    serviceAccountEmail: `payment-provider-provisioner-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
    category: 'job',
    lifecycleStatus: 'established_job_runtime',
    ownedWorkload: 'Cloud Run Job: curriculum-payment-provider-provisioner',
    canonicalManifestPath: 'deploy/cloud-run/curriculum-payment-provider-provisioner-job.yaml',
    canonicalWorkflowPath: null,
    leastPrivilegeBoundary: 'Scoped payment provider onboarding job identity.',
    deletionPolicy: 'PROTECTED — established job runtime identity.'
  }
];

export interface WifProviderPolicyInput {
  poolState: string;
  providerState: string;
  providerDisabled?: boolean;
  oidcIssuerUri: string;
  allowedAudiences?: readonly string[];
  attributeMapping: Record<string, string>;
  attributeCondition: string;
  deployerWorkloadIdentityUserMembers: readonly string[];
  expectedRepository?: string;
  expectedProjectNumber?: string;
  expectedPoolId?: string;
}

export interface PolicyValidationResult {
  valid: boolean;
  violations: string[];
  verifiedControls: string[];
}

export function validateWifProviderPolicy(input: WifProviderPolicyInput): PolicyValidationResult {
  const repo = input.expectedRepository ?? CANONICAL_GITHUB_REPOSITORY;
  const projectNumber = input.expectedProjectNumber ?? CANONICAL_GCP_PROJECT_NUMBER;
  const poolId = input.expectedPoolId ?? CANONICAL_WIF_POOL_ID;
  const violations: string[] = [];
  const verifiedControls: string[] = [];

  if (input.poolState !== 'ACTIVE') {
    violations.push(`WIF pool state is '${input.poolState || 'UNKNOWN'}' (expected 'ACTIVE').`);
  } else {
    verifiedControls.push(`wif_pool=${poolId}:ACTIVE`);
  }

  if (input.providerState !== 'ACTIVE' || input.providerDisabled === true) {
    violations.push(`WIF provider is not ACTIVE/enabled (state='${input.providerState}', disabled=${Boolean(input.providerDisabled)}).`);
  } else {
    verifiedControls.push('wif_provider=ACTIVE');
  }

  if (input.oidcIssuerUri !== 'https://token.actions.githubusercontent.com') {
    violations.push(`WIF OIDC issuer '${input.oidcIssuerUri}' does not match 'https://token.actions.githubusercontent.com'.`);
  } else {
    verifiedControls.push('oidc_issuer=github_actions');
  }

  const audiences = input.allowedAudiences ?? [];
  if (audiences.some(a => !a || a === '*' || a.includes('*'))) {
    violations.push(`WIF provider contains unsafe wildcard audience: ${JSON.stringify(audiences)}.`);
  }

  if (!input.attributeMapping['google.subject']) {
    violations.push('WIF provider missing google.subject attributeMapping.');
  }
  if (input.attributeMapping['attribute.repository'] !== 'assertion.repository') {
    violations.push(`WIF provider attribute.repository must map to 'assertion.repository' (found '${input.attributeMapping['attribute.repository'] || ''}').`);
  }

  const cond = String(input.attributeCondition || '').trim();
  const escapedRepo = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactRepoRe = new RegExp(`(?:assertion|attribute)\\.repository\\s*==\\s*["']${escapedRepo}["']`);
  if (!cond) {
    violations.push('WIF attributeCondition is empty; arbitrary GitHub repositories could authenticate.');
  } else if (!exactRepoRe.test(cond)) {
    violations.push(`WIF attributeCondition '${cond}' does not strictly require repository == '${repo}'.`);
  } else if (/\|\|/.test(cond)) {
    violations.push(`WIF attributeCondition '${cond}' uses permissive logical OR (||).`);
  } else if (/startsWith|contains|matches|\*/i.test(cond)) {
    violations.push(`WIF attributeCondition '${cond}' uses wildcard or prefix matching instead of exact equality.`);
  } else {
    verifiedControls.push(`attribute_condition=exact_repo(${repo})`);
  }

  const expectedPrincipal =
    `principalSet://iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/${poolId}/attribute.repository/${repo}`;
  const members = input.deployerWorkloadIdentityUserMembers;
  if (!members.includes(expectedPrincipal)) {
    violations.push(`Missing roles/iam.workloadIdentityUser binding for '${expectedPrincipal}'.`);
  }
  const broadOrForeign = members.filter(
    m =>
      m.endsWith('/*') ||
      (m.includes(`/workloadIdentityPools/${poolId}/`) &&
        m !== expectedPrincipal &&
        !m.startsWith(`${expectedPrincipal}/`))
  );
  if (broadOrForeign.length > 0) {
    violations.push(`Overly broad or foreign WIF principalSet members detected: ${broadOrForeign.join(', ')}.`);
  } else if (members.includes(expectedPrincipal)) {
    verifiedControls.push('principalSet_binding=exact');
  }

  return { valid: violations.length === 0, violations, verifiedControls };
}

export interface DeployerIamPolicyInput {
  serviceAccountEmail: string;
  disabled?: boolean;
  userManagedKeyCount: number;
  grantedProjectRoles: readonly string[];
  requiredRoles?: readonly string[];
  attachedAsRuntimeOnServices?: readonly string[];
}

export function validateDeployerIamPolicy(input: DeployerIamPolicyInput): PolicyValidationResult {
  const violations: string[] = [];
  const verifiedControls: string[] = [];
  const required = input.requiredRoles ?? REQUIRED_DEPLOYER_LEAST_PRIVILEGE_ROLES;

  if (input.serviceAccountEmail !== CANONICAL_DEPLOYER_SA) {
    violations.push(`Unexpected deployer service account '${input.serviceAccountEmail}' (expected '${CANONICAL_DEPLOYER_SA}').`);
  }
  if (input.disabled === true) {
    violations.push(`Deployer service account '${input.serviceAccountEmail}' is disabled.`);
  }
  if (input.userManagedKeyCount > 0) {
    violations.push(`Deployer SA has ${input.userManagedKeyCount} user-managed key(s); keyless WIF requires 0 static keys.`);
  } else {
    verifiedControls.push('user_managed_keys=0');
  }

  const broad = input.grantedProjectRoles.filter(r =>
    FORBIDDEN_DEPLOYER_BROAD_ROLES.some(f => f.toLowerCase() === r.toLowerCase())
  );
  if (broad.length > 0) {
    violations.push(`Forbidden broad IAM roles granted to deployer SA: ${broad.join(', ')}.`);
  } else {
    verifiedControls.push('broad_roles=none');
  }

  const missing = required.filter(req => !input.grantedProjectRoles.includes(req));
  if (missing.length > 0) {
    violations.push(`Missing required least-privilege deployer roles: ${missing.join(', ')}.`);
  } else {
    verifiedControls.push(`required_roles_present=${required.length}`);
  }

  if (input.attachedAsRuntimeOnServices && input.attachedAsRuntimeOnServices.length > 0) {
    violations.push(
      `Deployer SA '${input.serviceAccountEmail}' must never be attached as a Cloud Run runtime identity (found on: ${input.attachedAsRuntimeOnServices.join(', ')}).`
    );
  } else {
    verifiedControls.push('deployer_runtime_separation=enforced');
  }

  return { valid: violations.length === 0, violations, verifiedControls };
}

export interface FrontendIamPolicyInput {
  serviceAccountEmail: string;
  targetService: 'curriculum-server' | 'curriculum-flow';
  disabled?: boolean;
  userManagedKeyCount: number;
  grantedProjectRoles: readonly string[];
}

export function validateFrontendIamPolicy(input: FrontendIamPolicyInput): PolicyValidationResult {
  const violations: string[] = [];
  const verifiedControls: string[] = [];
  const expectedSa =
    input.targetService === 'curriculum-server' ? CANONICAL_CS_FRONTEND_SA : CANONICAL_CF_FRONTEND_SA;

  if (input.serviceAccountEmail === LEGACY_VERTEX_EXPRESS_SA) {
    violations.push(
      `Legacy identity '${LEGACY_VERTEX_EXPRESS_SA}' must not be used as the active runtime SA for '${input.targetService}'.`
    );
  }
  if (input.serviceAccountEmail === CANONICAL_DEPLOYER_SA) {
    violations.push(
      `CI deployer SA '${CANONICAL_DEPLOYER_SA}' must never be attached as a Cloud Run frontend runtime identity.`
    );
  }
  if (input.serviceAccountEmail === CANONICAL_GEMINI_AI_SA) {
    violations.push(
      `Dedicated AI identity '${CANONICAL_GEMINI_AI_SA}' must never be attached to frontend '${input.targetService}'.`
    );
  }
  if (input.serviceAccountEmail !== expectedSa) {
    violations.push(
      `Frontend '${input.targetService}' runtime SA '${input.serviceAccountEmail}' does not match canonical '${expectedSa}'.`
    );
  } else {
    verifiedControls.push(`canonical_frontend_sa=${expectedSa}`);
  }

  if (input.disabled === true) {
    violations.push(`Frontend service account '${input.serviceAccountEmail}' is disabled.`);
  }
  if (input.userManagedKeyCount > 0) {
    violations.push(`Frontend SA '${input.serviceAccountEmail}' has ${input.userManagedKeyCount} user-managed key(s); expected 0.`);
  } else {
    verifiedControls.push('user_managed_keys=0');
  }

  const missingApproved = APPROVED_FRONTEND_IAM_ROLES.filter(r => !input.grantedProjectRoles.includes(r));
  if (missingApproved.length > 0) {
    violations.push(
      `Frontend SA '${input.serviceAccountEmail}' missing approved telemetry role(s): ${missingApproved.join(', ')}.`
    );
  } else {
    verifiedControls.push(`approved_frontend_roles=${APPROVED_FRONTEND_IAM_ROLES.join(',')}`);
  }

  const forbidden = input.grantedProjectRoles.filter(r =>
    FORBIDDEN_FRONTEND_ROLES.some(f => f.toLowerCase() === r.toLowerCase())
  );
  if (forbidden.length > 0) {
    violations.push(
      `Frontend SA '${input.serviceAccountEmail}' holds forbidden privileged role(s): ${forbidden.join(', ')}.`
    );
  }

  const unapprovedExtra = input.grantedProjectRoles.filter(
    r => !APPROVED_FRONTEND_IAM_ROLES.includes(r) && !forbidden.includes(r)
  );
  if (unapprovedExtra.length > 0) {
    violations.push(
      `Frontend SA '${input.serviceAccountEmail}' holds unapproved extra role(s) beyond frontend least-privilege boundary: ${unapprovedExtra.join(', ')}.`
    );
  } else if (forbidden.length === 0) {
    verifiedControls.push('frontend_least_privilege=strict');
  }

  return { valid: violations.length === 0, violations, verifiedControls };
}

export interface RepositoryIdentityAuditReport {
  compliant: boolean;
  checkedManifests: Array<{
    file: string;
    serviceName: string;
    manifestServiceAccount: string | null;
    expectedServiceAccount: string;
    immutableImageDigest: boolean;
    aligned: boolean;
  }>;
  checkedWorkflows: Array<{
    file: string;
    wifProviderAligned: boolean;
    deployerSaAligned: boolean;
    runtimeSaAligned: boolean;
    usesProtectedEnvironment: boolean;
    zeroStaticKeys: boolean;
    allActionsShaPinned: boolean;
  }>;
  violations: string[];
}

export function auditRepositoryIdentityAndWorkflowCompliance(
  repoRoot: string = process.cwd()
): RepositoryIdentityAuditReport {
  const violations: string[] = [];

  const manifestTargets = [
    {
      file: 'deploy/cloud-run/curriculum-server-service.yaml',
      serviceName: 'curriculum-server',
      expectedSa: CANONICAL_CS_FRONTEND_SA
    },
    {
      file: 'deploy/cloud-run/curriculum-flow-service.yaml',
      serviceName: 'curriculum-flow',
      expectedSa: CANONICAL_CF_FRONTEND_SA
    },
    {
      file: 'deploy/cloud-run/unified-backend-service.yaml',
      serviceName: 'unified-backend',
      expectedSa: CANONICAL_BACKEND_SA
    },
    {
      file: 'deploy/cloud-run/curriculum-payment-provider-provisioner-job.yaml',
      serviceName: 'curriculum-payment-provider-provisioner',
      expectedSa: `payment-provider-provisioner-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`
    }
  ];

  const checkedManifests = manifestTargets.map(target => {
    const absPath = path.join(repoRoot, target.file);
    if (!fs.existsSync(absPath)) {
      violations.push(`Missing Cloud Run manifest: ${target.file}`);
      return {
        file: target.file,
        serviceName: target.serviceName,
        manifestServiceAccount: null,
        expectedServiceAccount: target.expectedSa,
        immutableImageDigest: false,
        aligned: false
      };
    }
    const content = fs.readFileSync(absPath, 'utf8');
    const saMatch = content.match(/^\s*serviceAccount(?:Name)?:\s*([^\s#]+)/m);
    const manifestSa = saMatch ? saMatch[1].trim() : null;
    const immutableImageDigest = /@sha256:/.test(content) && !/:IMAGE_TAG\b|:latest\b/.test(content);
    const aligned =
      manifestSa === target.expectedSa &&
      manifestSa !== CANONICAL_DEPLOYER_SA &&
      manifestSa !== LEGACY_VERTEX_EXPRESS_SA;

    if (manifestSa !== target.expectedSa) {
      violations.push(
        `${target.file}: serviceAccount '${manifestSa || '<missing>'}' does not match canonical '${target.expectedSa}'.`
      );
    }
    if (manifestSa === CANONICAL_DEPLOYER_SA) {
      violations.push(`${target.file}: CI deployer SA must never be used as a Cloud Run runtime identity.`);
    }
    if (manifestSa === LEGACY_VERTEX_EXPRESS_SA) {
      violations.push(`${target.file}: legacy vertex-express SA must not be configured as an active Cloud Run runtime identity.`);
    }
    if (!immutableImageDigest) {
      violations.push(`${target.file}: container image must reference an immutable @sha256: digest (no :IMAGE_TAG or :latest).`);
    }

    return {
      file: target.file,
      serviceName: target.serviceName,
      manifestServiceAccount: manifestSa,
      expectedServiceAccount: target.expectedSa,
      immutableImageDigest,
      aligned: aligned && immutableImageDigest
    };
  });

  const workflowTargets: Array<{
    file: string;
    expectedRuntimeSa: string | null;
    expectedEnvPattern: RegExp;
    mode: 'validation_only_frontend' | 'wif_deploy';
  }> = [
    {
      file: '.github/workflows/deploy-curriculum-server.yml',
      expectedRuntimeSa: CANONICAL_CS_FRONTEND_SA,
      expectedEnvPattern: /Cloud Build/,
      mode: 'validation_only_frontend'
    },
    {
      file: '.github/workflows/deploy-curriculum-flow.yml',
      expectedRuntimeSa: CANONICAL_CF_FRONTEND_SA,
      expectedEnvPattern: /Cloud Build/,
      mode: 'validation_only_frontend'
    },
    {
      file: '.github/workflows/deploy-unified-backend.yml',
      expectedRuntimeSa: CANONICAL_BACKEND_SA,
      expectedEnvPattern: /environment:\s*production/,
      mode: 'wif_deploy'
    },
    {
      file: '.github/workflows/csiime-governed-execution.yml',
      expectedRuntimeSa: null,
      expectedEnvPattern: /name:\s*csiime-privileged-\$\{\{\s*inputs\.target_environment\s*\}\}/,
      mode: 'wif_deploy'
    }
  ];

  // Audit cloudbuild.yaml as the authoritative frontend production deployment mechanism
  const cloudBuildAbs = path.join(repoRoot, 'cloudbuild.yaml');
  if (!fs.existsSync(cloudBuildAbs)) {
    violations.push('Missing authoritative frontend Cloud Build configuration: cloudbuild.yaml');
  } else {
    const cb = fs.readFileSync(cloudBuildAbs, 'utf8');
    if (!cb.includes(CANONICAL_CS_FRONTEND_SA)) {
      violations.push(`cloudbuild.yaml: missing canonical Curriculum Server runtime SA '${CANONICAL_CS_FRONTEND_SA}'.`);
    }
    if (!cb.includes(CANONICAL_CF_FRONTEND_SA)) {
      violations.push(`cloudbuild.yaml: missing canonical Curriculum Flow runtime SA '${CANONICAL_CF_FRONTEND_SA}'.`);
    }
    if (!/@sha256:/.test(cb) || /:latest\b/.test(cb)) {
      violations.push('cloudbuild.yaml: must enforce immutable @sha256: digest deployment and ban :latest.');
    }
    if (!/_DEPLOY_TARGET:\s*UNSET/.test(cb)) {
      violations.push('cloudbuild.yaml: must keep fail-closed _DEPLOY_TARGET: UNSET default.');
    }
  }

  const checkedWorkflows = workflowTargets.map(target => {
    const absPath = path.join(repoRoot, target.file);
    if (!fs.existsSync(absPath)) {
      violations.push(`Missing workflow: ${target.file}`);
      return {
        file: target.file,
        wifProviderAligned: false,
        deployerSaAligned: false,
        runtimeSaAligned: false,
        usesProtectedEnvironment: false,
        zeroStaticKeys: false,
        allActionsShaPinned: false
      };
    }
    const content = fs.readFileSync(absPath, 'utf8');
    const runtimeSaMatch = content.match(/^\s*RUNTIME_SERVICE_ACCOUNT:\s*([^\s#]+)/m);
    const declaredRuntimeSa = runtimeSaMatch ? runtimeSaMatch[1].trim() : null;
    const runtimeSaAligned = target.expectedRuntimeSa
      ? declaredRuntimeSa === target.expectedRuntimeSa &&
        declaredRuntimeSa !== LEGACY_VERTEX_EXPRESS_SA &&
        declaredRuntimeSa !== CANONICAL_DEPLOYER_SA
      : true;
    const zeroStaticKeys = !/credentials_json|GCP_SA_KEY|GOOGLE_APPLICATION_CREDENTIALS_JSON/i.test(content);
    const usesMatches = [...content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)];
    const unpinned = usesMatches.filter(m => !/@[0-9a-f]{40}$/.test(m[1]));
    const allActionsShaPinned = usesMatches.length > 0 && unpinned.length === 0;

    if (target.mode === 'validation_only_frontend') {
      const noGcpDeployBypass =
        !/\bgcloud\s+run\s+deploy\b/.test(content) &&
        !/\bdocker\s+push\b/.test(content) &&
        !/google-github-actions\/auth/.test(content) &&
        !/id-token:\s*write/.test(content);
      const usesProtectedEnvironment = noGcpDeployBypass && target.expectedEnvPattern.test(content);

      if (!noGcpDeployBypass) {
        violations.push(
          `${target.file}: frontend GitHub Actions workflow must remain validation-only and must not deploy or push images outside GCP Cloud Build.`
        );
      }
      if (!runtimeSaAligned) {
        violations.push(
          `${target.file}: RUNTIME_SERVICE_ACCOUNT '${declaredRuntimeSa || '<missing>'}' does not match canonical '${target.expectedRuntimeSa}'.`
        );
      }
      if (!zeroStaticKeys) violations.push(`${target.file}: references forbidden static service-account JSON key.`);
      if (!allActionsShaPinned) violations.push(`${target.file}: contains unpinned GitHub Action(s).`);

      return {
        file: target.file,
        wifProviderAligned: noGcpDeployBypass,
        deployerSaAligned: noGcpDeployBypass,
        runtimeSaAligned,
        usesProtectedEnvironment,
        zeroStaticKeys,
        allActionsShaPinned
      };
    }

    const wifProviderAligned = content.includes(CANONICAL_WIF_PROVIDER_RESOURCE);
    const deployerSaAligned = content.includes(CANONICAL_DEPLOYER_SA);
    const usesProtectedEnvironment = target.expectedEnvPattern.test(content);

    if (!wifProviderAligned) violations.push(`${target.file}: missing canonical WIF provider '${CANONICAL_WIF_PROVIDER_RESOURCE}'.`);
    if (!deployerSaAligned) violations.push(`${target.file}: missing canonical deployer SA '${CANONICAL_DEPLOYER_SA}'.`);
    if (!runtimeSaAligned) {
      violations.push(
        `${target.file}: RUNTIME_SERVICE_ACCOUNT '${declaredRuntimeSa || '<missing>'}' does not match canonical '${target.expectedRuntimeSa}'.`
      );
    }
    if (!usesProtectedEnvironment) violations.push(`${target.file}: missing protected GitHub environment gate.`);
    if (!zeroStaticKeys) violations.push(`${target.file}: references forbidden static service-account JSON key.`);
    if (!allActionsShaPinned) violations.push(`${target.file}: contains unpinned GitHub Action(s).`);

    return {
      file: target.file,
      wifProviderAligned,
      deployerSaAligned,
      runtimeSaAligned,
      usesProtectedEnvironment,
      zeroStaticKeys,
      allActionsShaPinned
    };
  });

  return {
    compliant: violations.length === 0,
    checkedManifests,
    checkedWorkflows,
    violations
  };
}
