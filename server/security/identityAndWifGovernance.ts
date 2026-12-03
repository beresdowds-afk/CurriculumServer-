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
 *    Cloud Run runtime identities (`vertex-express`, `cf-frontend-runtime`,
 *    `backend-runtime`, `provisioning-agent-runtime`, `billing-payments-runtime`).
 *  - Preservation of established live runtime identities (never silently deletes or
 *    renames `vertex-express` or swaps established Cloud Run SAs).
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
  | 'reserved_migration_candidate_not_active';

export interface ServiceIdentityOwnershipRecord {
  readonly serviceAccountEmail: string;
  readonly category: 'runtime' | 'deployer' | 'job' | 'operator';
  readonly lifecycleStatus: IdentityLifecycleStatus;
  readonly ownedWorkload: string;
  readonly canonicalManifestPath: string | null;
  readonly canonicalWorkflowPath: string | null;
  readonly leastPrivilegeBoundary: string;
  readonly deletionPolicy: string;
}

/**
 * Authoritative Identity Ownership Matrix (P3.3).
 * Preserves every established live Cloud Run runtime identity and documents
 * `vertex-express` vs `cs-frontend-runtime` explicitly without destructive deletion.
 */
export const PRODUCTION_IDENTITY_OWNERSHIP_MATRIX: readonly ServiceIdentityOwnershipRecord[] = [
  {
    serviceAccountEmail: CANONICAL_DEPLOYER_SA,
    category: 'deployer',
    lifecycleStatus: 'established_ci_deployer',
    ownedWorkload: 'GitHub Actions keyless WIF deployment & CS-IIME governed Path B worker',
    canonicalManifestPath: null,
    canonicalWorkflowPath: '.github/workflows/deploy-*.yml & .github/workflows/csiime-governed-execution.yml',
    leastPrivilegeBoundary: 'Artifact Registry writer, Cloud Run deploy admin, scoped actAs on established runtime SAs; zero user keys; never attached as a Cloud Run runtime identity.',
    deletionPolicy: 'PROTECTED — required for keyless WIF deployments.'
  },
  {
    serviceAccountEmail: `vertex-express@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
    category: 'runtime',
    lifecycleStatus: 'established_production_runtime',
    ownedWorkload: 'Cloud Run service: curriculum-server (https://curriculumserver.com.ng)',
    canonicalManifestPath: 'deploy/cloud-run/curriculum-server-service.yaml',
    canonicalWorkflowPath: '.github/workflows/deploy-curriculum-server.yml',
    leastPrivilegeBoundary: 'Frontend HTTP serving & reverse proxy to unified-backend; no direct Cloud SQL admin or IAM mutation permissions.',
    deletionPolicy: 'DO NOT DELETE — active live runtime SA for curriculum-server. Any future transition to cs-frontend-runtime requires an independently verified dependency audit and staged migration plan.'
  },
  {
    serviceAccountEmail: `cs-frontend-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
    category: 'runtime',
    lifecycleStatus: 'reserved_migration_candidate_not_active',
    ownedWorkload: 'Reserved target runtime identity for future governed curriculum-server migration (not currently attached in deploy-curriculum-server.yml)',
    canonicalManifestPath: null,
    canonicalWorkflowPath: null,
    leastPrivilegeBoundary: 'Minimal frontend runtime role only; must NOT be swapped onto curriculum-server silently without live dependency verification of vertex-express.',
    deletionPolicy: 'Preserve as reserved candidate until live vertex-express dependency audit completes.'
  },
  {
    serviceAccountEmail: `cf-frontend-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
    category: 'runtime',
    lifecycleStatus: 'established_production_runtime',
    ownedWorkload: 'Cloud Run service: curriculum-flow (https://curriculumflow.com.ng & *.curriculumflow.com.ng)',
    canonicalManifestPath: 'deploy/cloud-run/curriculum-flow-service.yaml',
    canonicalWorkflowPath: '.github/workflows/deploy-curriculum-flow.yml',
    leastPrivilegeBoundary: 'School-facing frontend HTTP serving & reverse proxy to unified-backend; isolated from curriculum-server and DB admin roles.',
    deletionPolicy: 'PROTECTED — established live runtime identity.'
  },
  {
    serviceAccountEmail: `backend-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
    category: 'runtime',
    lifecycleStatus: 'established_production_runtime',
    ownedWorkload: 'Cloud Run service: unified-backend (API, PostgreSQL RLS runtime, Vertex AI Gateway)',
    canonicalManifestPath: 'deploy/cloud-run/unified-backend-service.yaml',
    canonicalWorkflowPath: '.github/workflows/deploy-unified-backend.yml',
    leastPrivilegeBoundary: 'Cloud SQL client, Secret Manager runtime secret accessor, Vertex AI user; zero IAM admin or project creation roles.',
    deletionPolicy: 'PROTECTED — established live runtime identity.'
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
      expectedSa: `vertex-express@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`
    },
    {
      file: 'deploy/cloud-run/curriculum-flow-service.yaml',
      serviceName: 'curriculum-flow',
      expectedSa: `cf-frontend-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`
    },
    {
      file: 'deploy/cloud-run/unified-backend-service.yaml',
      serviceName: 'unified-backend',
      expectedSa: `backend-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`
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
    const aligned = manifestSa === target.expectedSa && manifestSa !== CANONICAL_DEPLOYER_SA;

    if (manifestSa !== target.expectedSa) {
      violations.push(
        `${target.file}: serviceAccount '${manifestSa || '<missing>'}' does not match established '${target.expectedSa}'.`
      );
    }
    if (manifestSa === CANONICAL_DEPLOYER_SA) {
      violations.push(`${target.file}: CI deployer SA must never be used as a Cloud Run runtime identity.`);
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

  const workflowTargets = [
    {
      file: '.github/workflows/deploy-curriculum-server.yml',
      expectedRuntimeSa: `vertex-express@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
      expectedEnvPattern: /environment:\s*production/
    },
    {
      file: '.github/workflows/deploy-curriculum-flow.yml',
      expectedRuntimeSa: `cf-frontend-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
      expectedEnvPattern: /environment:\s*production/
    },
    {
      file: '.github/workflows/deploy-unified-backend.yml',
      expectedRuntimeSa: `backend-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
      expectedEnvPattern: /environment:\s*production/
    },
    {
      file: '.github/workflows/csiime-governed-execution.yml',
      expectedRuntimeSa: null,
      expectedEnvPattern: /name:\s*csiime-privileged-\$\{\{\s*inputs\.target_environment\s*\}\}/
    }
  ];

  const checkedWorkflows = workflowTargets.map(target => {
    const absPath = path.join(repoRoot, target.file);
    if (!fs.existsSync(absPath)) {
      violations.push(`Missing deployment workflow: ${target.file}`);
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
    const wifProviderAligned = content.includes(CANONICAL_WIF_PROVIDER_RESOURCE);
    const deployerSaAligned = content.includes(CANONICAL_DEPLOYER_SA);
    const runtimeSaAligned = target.expectedRuntimeSa ? content.includes(target.expectedRuntimeSa) : true;
    const usesProtectedEnvironment = target.expectedEnvPattern.test(content);
    const zeroStaticKeys = !/credentials_json|GCP_SA_KEY|GOOGLE_APPLICATION_CREDENTIALS_JSON/i.test(content);

    const usesMatches = [...content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)];
    const unpinned = usesMatches.filter(m => !/@[0-9a-f]{40}$/.test(m[1]));
    const allActionsShaPinned = usesMatches.length > 0 && unpinned.length === 0;

    if (!wifProviderAligned) violations.push(`${target.file}: missing canonical WIF provider '${CANONICAL_WIF_PROVIDER_RESOURCE}'.`);
    if (!deployerSaAligned) violations.push(`${target.file}: missing canonical deployer SA '${CANONICAL_DEPLOYER_SA}'.`);
    if (!runtimeSaAligned) violations.push(`${target.file}: missing expected runtime SA '${target.expectedRuntimeSa}'.`);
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
