/**
 * Phase 5 — Independent Specialist Cloud Run Job Contracts, Orchestration Reconciliation & IAM Matrix.
 *
 * Reconciles the four-unit platform integration architecture with Stage 4 Cloud Workflows:
 *  - Cloud Workflows (`school-provisioning-orchestrator`) serves strictly as the thin state-machine
 *    coordinator calling the THREE independent specialist Cloud Run Jobs in dependency order without
 *    duplicating their execution logic or bypassing commercial/CFIPRE/PIAM/human-approval gates.
 *  - Specialist execution engines remain strictly separated:
 *      1. Project Factory          (`server/csiime/projectProvisioningWorkflow.ts`)
 *      2. Infrastructure Deployer  (`server/csiime/gcpInfrastructureExecutionService.ts`)
 *      3. Domain Manager           (`server/domains/dnsExecutionService.ts`, `domainVerificationService.ts`, `domainLifecycleService.ts`, `domainLifecycleRepository.ts`)
 *  - `curriculum-billing-payments` (runtime service), `curriculum-payment-provider-provisioner`
 *    (central onboarding job), `school-instance-payment-provisioning` (per-school payment job manager),
 *    and `school-payment-provider-runtime` remain completely distinct from all three infrastructure jobs.
 */

export type SpecialistJobKind =
  | 'project-factory'
  | 'infrastructure-deployer'
  | 'domain-manager';

export const AUTHORITATIVE_PROVISIONING_PROJECT_ID = 'curious-subject-477114-e4';
export const AUTHORITATIVE_PROVISIONING_REGION = 'europe-west1';
export const CANONICAL_WORKFLOW_ORCHESTRATOR_SERVICE_ACCOUNT =
  'provisioning-orchestrator@curious-subject-477114-e4.iam.gserviceaccount.com';

const FORBIDDEN_DEFAULT_SA_PATTERNS: readonly RegExp[] = [
  /compute@developer\.gserviceaccount\.com$/i,
  /@appspot\.gserviceaccount\.com$/i,
  /@cloudbuild\.gserviceaccount\.com$/i,
  /^curriculum-ci-deployer@/i,
  /^vertex-express@/i
];

export interface ProvisioningIamMatrixRow {
  readonly roleTitle: string;
  readonly serviceAccountEmail: string;
  readonly responsibility: string;
  readonly allowedPermissions: readonly string[];
  readonly forbiddenPermissions: readonly string[];
}

export const PROVISIONING_LEAST_PRIVILEGE_IAM_MATRIX: readonly ProvisioningIamMatrixRow[] = Object.freeze([
  {
    roleTitle: 'Provisioning Agent',
    serviceAccountEmail: 'cipa-provisioning-agent@curious-subject-477114-e4.iam.gserviceaccount.com',
    responsibility: 'Validates provisioning intents, commercial/CFIPRE/PIAM gates, and initiates Cloud Workflows.',
    allowedPermissions: ['workflows.executions.create', 'workflows.executions.get', 'logging.logEntries.create'],
    forbiddenPermissions: ['roles/owner', 'roles/editor', 'resourcemanager.projects.create', 'run.jobs.update']
  },
  {
    roleTitle: 'Workflow Execution Identity',
    serviceAccountEmail: CANONICAL_WORKFLOW_ORCHESTRATOR_SERVICE_ACCOUNT,
    responsibility: 'Coordinates sequential execution and terminal completion polling of the 3 specialist Cloud Run Jobs without holding raw GCP infra write privileges.',
    allowedPermissions: ['run.jobs.run', 'run.executions.get', 'logging.logEntries.create'],
    forbiddenPermissions: ['roles/owner', 'roles/editor', 'cloudsql.instances.create', 'dns.changes.create']
  },
  {
    roleTitle: 'Project Factory',
    serviceAccountEmail: 'project-factory@curious-subject-477114-e4.iam.gserviceaccount.com',
    responsibility: 'Creates/verifies standalone school GCP projects, billing linkage, required APIs, and least-privilege project SAs under mandatory human approval + PIAM.',
    allowedPermissions: [
      'resourcemanager.projects.create',
      'resourcemanager.projects.get',
      'billing.resourceAssociations.create',
      'serviceusage.services.enable',
      'iam.serviceAccounts.create',
      'secretmanager.versions.access (resource-scoped: curriculum-postgres-runtime-url, curriculum-control-plane-secret, curriculum-csiime-piam-verify-endpoint, curriculum-csiime-piam-api-token)'
    ],
    forbiddenPermissions: [
      'roles/owner',
      'roles/editor',
      'dns.changes.create',
      'roles/secretmanager.admin',
      'project-wide roles/secretmanager.secretAccessor',
      'curriculum-postgres-migration-url',
      'SCME secrets',
      'payment secrets'
    ]
  },
  {
    roleTitle: 'Infrastructure Deployer',
    serviceAccountEmail: 'infrastructure-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    responsibility: 'Executes governed shared-platform infrastructure operations via Cloud Build + automated PIAM (including eligible privileged, IAM/WIF, and destructive operations with declared recoveryStrategy & SoD safeguards); strictly excluded from standalone school provisioning.',
    allowedPermissions: [
      'run.services.create',
      'run.services.update',
      'cloudsql.databases.create',
      'storage.buckets.create',
      'secretmanager.versions.access (resource-scoped: curriculum-postgres-runtime-url, curriculum-control-plane-secret, curriculum-csiime-piam-verify-endpoint, curriculum-csiime-piam-api-token)'
    ],
    forbiddenPermissions: [
      'roles/owner',
      'roles/editor',
      'resourcemanager.projects.create',
      'dns.changes.create',
      'roles/secretmanager.admin',
      'project-wide roles/secretmanager.secretAccessor',
      'curriculum-postgres-migration-url',
      'SCME secrets',
      'payment secrets'
    ]
  },
  {
    roleTitle: 'Domain Manager',
    serviceAccountEmail: 'domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com',
    responsibility: 'Manages Cloud DNS zones/records, TLS certificate mapping, custom school domain verification, and durable PostgreSQL domain lifecycle persistence.',
    allowedPermissions: [
      'dns.changes.create',
      'dns.resourceRecordSets.update',
      'certificatemanager.certs.create',
      'secretmanager.versions.access (resource-scoped: curriculum-postgres-runtime-url, curriculum-control-plane-secret)'
    ],
    forbiddenPermissions: [
      'roles/owner',
      'roles/editor',
      'cloudsql.instances.create',
      'resourcemanager.projects.create',
      'roles/secretmanager.admin',
      'project-wide roles/secretmanager.secretAccessor',
      'curriculum-postgres-migration-url',
      'SCME secrets',
      'payment secrets'
    ]
  },
  {
    roleTitle: 'Payment-Provider Provisioner',
    serviceAccountEmail: 'school-payment-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com',
    responsibility: 'Provisions per-school payment provider runtime Jobs strictly separated from billing runtime, central payment provisioner, and infrastructure jobs.',
    allowedPermissions: ['secretmanager.versions.access (scoped payment secrets)', 'logging.logEntries.create'],
    forbiddenPermissions: ['roles/owner', 'roles/editor', 'resourcemanager.projects.create', 'cloudsql.instances.create']
  },
  {
    roleTitle: 'Cloud Build Deployer',
    serviceAccountEmail: 'cloudbuild-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    responsibility: 'Builds immutable Artifact Registry images and deploys approved revisions via Cloud Build.',
    allowedPermissions: ['artifactregistry.repositories.uploadArtifacts', 'run.services.update', 'run.jobs.update'],
    forbiddenPermissions: ['roles/owner', 'roles/editor', 'billing.accounts.update']
  }
]);

export const SPECIALIST_JOB_CONTRACTS: Record<
  SpecialistJobKind,
  {
    readonly jobName: string;
    readonly entrypoint: string;
    readonly bundlePath: string;
    readonly dockerfile: string;
    readonly cloudBuildConfig: string;
    readonly manifest: string;
    readonly engineModule: string;
    readonly serviceAccount: string;
    readonly deployerServiceAccount: string;
    readonly imageRepository: string;
  }
> = Object.freeze({
  'project-factory': {
    jobName: 'curriculum-project-factory',
    entrypoint: 'apps/jobs/project-factory/index.ts',
    bundlePath: 'dist/jobs/curriculum-project-factory.cjs',
    dockerfile: 'apps/jobs/project-factory/Dockerfile',
    cloudBuildConfig: 'deploy/cloud-build/build-curriculum-project-factory.cloudbuild.yaml',
    manifest: 'deploy/cloud-run/job-project-factory.yaml',
    engineModule: 'server/csiime/projectProvisioningWorkflow.ts',
    serviceAccount: 'project-factory@curious-subject-477114-e4.iam.gserviceaccount.com',
    deployerServiceAccount: 'project-factory-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    imageRepository: 'europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-project-factory'
  },
  'infrastructure-deployer': {
    jobName: 'curriculum-infrastructure-deployer',
    entrypoint: 'apps/jobs/infrastructure-deployer/index.ts',
    bundlePath: 'dist/jobs/curriculum-infrastructure-deployer.cjs',
    dockerfile: 'apps/jobs/infrastructure-deployer/Dockerfile',
    cloudBuildConfig: 'deploy/cloud-build/build-curriculum-infrastructure-deployer.cloudbuild.yaml',
    manifest: 'deploy/cloud-run/job-infrastructure-deployer.yaml',
    engineModule: 'server/csiime/gcpInfrastructureExecutionService.ts',
    serviceAccount: 'infrastructure-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    deployerServiceAccount: 'infra-deployer-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    imageRepository: 'europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-infrastructure-deployer'
  },
  'domain-manager': {
    jobName: 'curriculum-domain-manager',
    entrypoint: 'apps/jobs/domain-manager/index.ts',
    bundlePath: 'dist/jobs/curriculum-domain-manager.cjs',
    dockerfile: 'apps/jobs/domain-manager/Dockerfile',
    cloudBuildConfig: 'deploy/cloud-build/build-curriculum-domain-manager.cloudbuild.yaml',
    manifest: 'deploy/cloud-run/job-domain-manager.yaml',
    engineModule: 'server/domains/dnsExecutionService.ts',
    serviceAccount: 'domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com',
    deployerServiceAccount: 'domain-manager-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    imageRepository: 'europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-domain-manager'
  }
});

export interface SpecialistJobExecutionEnvelope {
  readonly jobKind: SpecialistJobKind;
  readonly executionId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly executionServiceAccount: string;
  readonly requesterSubject: string;
  readonly humanApproverSubject: string;
  /**
   * Authoritative execution scope. Omitting defaults fail-closed to requiring
   * independent human approval (standalone / tenant_dedicated semantics).
   */
  readonly executionScope?: 'shared_platform' | 'tenant_dedicated';
  readonly destructive?: boolean;
  readonly recoveryStrategy?: string | null;
  readonly serverVerifiedGates: {
    readonly provisioningRequestApproved: boolean;
    readonly commercialPaymentEligible: boolean;
    readonly cfiprePassed: boolean;
    readonly piamVerified: boolean;
    readonly piamApprovalId: string;
    readonly humanApprovalRecorded: boolean;
    readonly automatedPiamAuthorized?: boolean;
  };
  readonly liveMutationEnabled: boolean;
}

export class SpecialistJobContractError extends Error {
  constructor(
    public readonly code:
      | 'JOB_IDENTITY_MISMATCH'
      | 'JOB_DEFAULT_SA_FORBIDDEN'
      | 'JOB_GATE_NOT_VERIFIED'
      | 'JOB_SOD_VIOLATION'
      | 'JOB_LIVE_MUTATION_BLOCKED',
    message: string
  ) {
    super(message);
    this.name = 'SpecialistJobContractError';
  }
}

/**
 * Validates that a specialist job invocation satisfies identity isolation, separation of duties,
 * and every server-verified commercial/CFIPRE/PIAM gate.
 *
 * Scope-aware policy:
 *  - Standalone / tenant_dedicated (and default omitted scope) + destructive operations:
 *    MUST present `humanApprovalRecorded: true`, distinct `requesterSubject !== humanApproverSubject`,
 *    and a valid `piamApprovalId`.
 *  - Eligible non-destructive `shared_platform` operations on `infrastructure-deployer`:
 *    MAY execute with independent `automatedPiamAuthorized: true` + `piamVerified: true` without
 *    a routine human approval record.
 */
export function validateSpecialistJobExecutionEnvelope(
  envelope: SpecialistJobExecutionEnvelope
): { valid: true; contract: (typeof SPECIALIST_JOB_CONTRACTS)[SpecialistJobKind] } {
  const contract = SPECIALIST_JOB_CONTRACTS[envelope.jobKind];

  if (FORBIDDEN_DEFAULT_SA_PATTERNS.some((re) => re.test(envelope.executionServiceAccount.trim()))) {
    throw new SpecialistJobContractError(
      'JOB_DEFAULT_SA_FORBIDDEN',
      `Prohibited default or generic service account '${envelope.executionServiceAccount}' cannot execute specialist Cloud Run Job '${contract.jobName}'.`
    );
  }

  if (envelope.executionServiceAccount.trim() !== contract.serviceAccount) {
    throw new SpecialistJobContractError(
      'JOB_IDENTITY_MISMATCH',
      `Specialist job '${envelope.jobKind}' must execute as '${contract.serviceAccount}', received '${envelope.executionServiceAccount}'.`
    );
  }

  const g = envelope.serverVerifiedGates;
  const destructiveHasRecovery = !envelope.destructive || Boolean((envelope.recoveryStrategy ?? '').trim());
  const isSharedPlatformAutomatedEligible = Boolean(
    envelope.jobKind === 'infrastructure-deployer' &&
    envelope.executionScope === 'shared_platform' &&
    g.automatedPiamAuthorized === true
  );

  if (isSharedPlatformAutomatedEligible) {
    if (!envelope.requesterSubject.trim()) {
      throw new SpecialistJobContractError(
        'JOB_SOD_VIOLATION',
        'Authenticated requesterSubject is required for shared-platform governed execution.'
      );
    }
    if (!destructiveHasRecovery) {
      throw new SpecialistJobContractError(
        'JOB_GATE_NOT_VERIFIED',
        'RECOVERY_STRATEGY_REQUIRED: Destructive shared-platform operations require an explicit recoveryStrategy.'
      );
    }
    if (!g.provisioningRequestApproved || !g.cfiprePassed || !g.piamVerified) {
      throw new SpecialistJobContractError(
        'JOB_GATE_NOT_VERIFIED',
        'Shared-platform automated execution requires server-verified request approval, CFIPRE, and independent PIAM authorization.'
      );
    }
    return { valid: true, contract };
  }

  if (
    !envelope.requesterSubject.trim() ||
    !envelope.humanApproverSubject.trim() ||
    envelope.requesterSubject.trim() === envelope.humanApproverSubject.trim()
  ) {
    throw new SpecialistJobContractError(
      'JOB_SOD_VIOLATION',
      'Separation of duties violation: requester and human approver must be distinct authenticated identities.'
    );
  }

  if (
    !g.provisioningRequestApproved ||
    !g.commercialPaymentEligible ||
    !g.cfiprePassed ||
    !g.piamVerified ||
    !g.piamApprovalId.trim() ||
    !g.humanApprovalRecorded
  ) {
    throw new SpecialistJobContractError(
      'JOB_GATE_NOT_VERIFIED',
      'All server-verified gates (approved request, commercial eligibility, CFIPRE, PIAM, and human approval) must pass before specialist job execution.'
    );
  }

  return { valid: true, contract };
}
