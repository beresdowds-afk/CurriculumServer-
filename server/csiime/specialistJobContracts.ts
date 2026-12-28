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
 *      3. Domain Manager           (`server/csiime/gcpDomainAdapters.ts`)
 *  - `curriculum-billing-payments` (runtime service) and `curriculum-payment-provider-provisioner`
 *    (payment job) remain completely distinct from all three infrastructure specialist jobs.
 */

export type SpecialistJobKind =
  | 'project-factory'
  | 'infrastructure-deployer'
  | 'domain-manager';

export const AUTHORITATIVE_PROVISIONING_PROJECT_ID = 'curious-subject-477114-e4';
export const AUTHORITATIVE_PROVISIONING_REGION = 'europe-west1';

const FORBIDDEN_DEFAULT_SA_PATTERNS: readonly RegExp[] = [
  /compute@developer\.gserviceaccount\.com$/i,
  /@appspot\.gserviceaccount\.com$/i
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
    serviceAccountEmail: 'school-provisioning-workflow@curious-subject-477114-e4.iam.gserviceaccount.com',
    responsibility: 'Coordinates sequential execution of the 3 specialist Cloud Run Jobs without holding raw GCP infra write privileges.',
    allowedPermissions: ['run.jobs.run', 'run.executions.get', 'logging.logEntries.create'],
    forbiddenPermissions: ['roles/owner', 'roles/editor', 'cloudsql.instances.create', 'dns.changes.create']
  },
  {
    roleTitle: 'Project Factory',
    serviceAccountEmail: 'job-project-factory@curious-subject-477114-e4.iam.gserviceaccount.com',
    responsibility: 'Creates/verifies GCP projects, billing linkage, required APIs, and least-privilege project SAs.',
    allowedPermissions: [
      'resourcemanager.projects.create',
      'resourcemanager.projects.get',
      'billing.resourceAssociations.create',
      'serviceusage.services.enable',
      'iam.serviceAccounts.create'
    ],
    forbiddenPermissions: ['roles/owner', 'roles/editor', 'dns.changes.create', 'secretmanager.versions.access']
  },
  {
    roleTitle: 'Infrastructure Deployer',
    serviceAccountEmail: 'job-infrastructure-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    responsibility: 'Provisions approved school Cloud Run services, databases, and storage resources.',
    allowedPermissions: [
      'run.services.create',
      'run.services.update',
      'cloudsql.databases.create',
      'storage.buckets.create'
    ],
    forbiddenPermissions: ['roles/owner', 'roles/editor', 'resourcemanager.projects.create', 'dns.changes.create']
  },
  {
    roleTitle: 'Domain Manager',
    serviceAccountEmail: 'job-domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com',
    responsibility: 'Manages Cloud DNS zones/records, TLS certificate mapping, and custom school domain verification.',
    allowedPermissions: ['dns.changes.create', 'dns.resourceRecordSets.update', 'certificatemanager.certs.create'],
    forbiddenPermissions: ['roles/owner', 'roles/editor', 'cloudsql.instances.create', 'resourcemanager.projects.create']
  },
  {
    roleTitle: 'Payment-Provider Provisioner',
    serviceAccountEmail: 'payment-provider-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com',
    responsibility: 'Provisions payment gateway subaccounts/webhooks strictly separated from billing runtime and school infra jobs.',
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
    readonly dockerfile: string;
    readonly manifest: string;
    readonly engineModule: string;
    readonly serviceAccount: string;
    readonly imageRepository: string;
  }
> = Object.freeze({
  'project-factory': {
    jobName: 'curriculum-job-project-factory',
    entrypoint: 'apps/jobs/project-factory/index.ts',
    dockerfile: 'apps/jobs/project-factory/Dockerfile',
    manifest: 'deploy/cloud-run/job-project-factory.yaml',
    engineModule: 'server/csiime/projectProvisioningWorkflow.ts',
    serviceAccount: 'job-project-factory@curious-subject-477114-e4.iam.gserviceaccount.com',
    imageRepository: 'europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/job-project-factory'
  },
  'infrastructure-deployer': {
    jobName: 'curriculum-job-infrastructure-deployer',
    entrypoint: 'apps/jobs/infrastructure-deployer/index.ts',
    dockerfile: 'apps/jobs/infrastructure-deployer/Dockerfile',
    manifest: 'deploy/cloud-run/job-infrastructure-deployer.yaml',
    engineModule: 'server/csiime/gcpInfrastructureExecutionService.ts',
    serviceAccount: 'job-infrastructure-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    imageRepository: 'europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/job-infrastructure-deployer'
  },
  'domain-manager': {
    jobName: 'curriculum-job-domain-manager',
    entrypoint: 'apps/jobs/domain-manager/index.ts',
    dockerfile: 'apps/jobs/domain-manager/Dockerfile',
    manifest: 'deploy/cloud-run/job-domain-manager.yaml',
    engineModule: 'server/csiime/gcpDomainAdapters.ts',
    serviceAccount: 'job-domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com',
    imageRepository: 'europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/job-domain-manager'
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
  readonly serverVerifiedGates: {
    readonly provisioningRequestApproved: boolean;
    readonly commercialPaymentEligible: boolean;
    readonly cfiprePassed: boolean;
    readonly piamVerified: boolean;
    readonly piamApprovalId: string;
    readonly humanApprovalRecorded: boolean;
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
 * and every server-verified commercial/CFIPRE/PIAM/human-approval gate (never trusting raw payloads).
 */
export function validateSpecialistJobExecutionEnvelope(
  envelope: SpecialistJobExecutionEnvelope
): { valid: true; contract: (typeof SPECIALIST_JOB_CONTRACTS)[SpecialistJobKind] } {
  const contract = SPECIALIST_JOB_CONTRACTS[envelope.jobKind];

  if (FORBIDDEN_DEFAULT_SA_PATTERNS.some(re => re.test(envelope.executionServiceAccount))) {
    throw new SpecialistJobContractError(
      'JOB_DEFAULT_SA_FORBIDDEN',
      `Default Compute Engine / App Engine service account '${envelope.executionServiceAccount}' is strictly prohibited.`
    );
  }

  if (envelope.executionServiceAccount.trim() !== contract.serviceAccount) {
    throw new SpecialistJobContractError(
      'JOB_IDENTITY_MISMATCH',
      `Specialist job '${envelope.jobKind}' must execute as '${contract.serviceAccount}', received '${envelope.executionServiceAccount}'.`
    );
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

  const g = envelope.serverVerifiedGates;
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
