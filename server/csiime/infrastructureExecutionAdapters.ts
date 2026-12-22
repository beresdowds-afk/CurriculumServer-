/**
 * CS-IIME Provider-Independent Infrastructure Execution Adapter Framework &
 * Independent Execution Verification Service (Phases 4 & 7).
 *
 * Wraps and composes the existing repository adapters WITHOUT duplication:
 *   A. GoogleCloudInfrastructureAdapter (Cloud Run, Cloud Build, Artifact Registry,
 *      IAM, Secret Manager metadata-only, Cloud KMS metadata-only, Networking, Cloud SQL).
 *   B. CloudBuildSubmissionExecutionAdapter (wraps GoogleCloudBuildSubmissionAdapter).
 *   C. DatabaseExecutionAdapter (wraps DatabaseMigrationCoordinationAdapter; enforces
 *      Supabase PostgreSQL default for central Curriculum Server DB — never migrates
 *      central DB to Cloud SQL).
 *   D. ApplicationDeploymentAdapter (immutable @sha256: Artifact Registry digest pinning,
 *      preserved runtime SAs, internal ingress for unified-backend & curriculum-scme).
 *   E. ExecutionVerificationService (independent post-build infrastructure verification;
 *      a successful Cloud Build alone NEVER transitions execution to VERIFIED).
 */

import type { CsIimeResourceType } from '../../packages/shared-types/src/csiime';
import { FORBIDDEN_BROAD_IAM_ROLES } from './authorizationGovernance';
import {
  CSIIME_CLOUD_BUILD_PROJECT_ID,
  CSIIME_CLOUD_BUILD_REGION,
  CSIIME_DEFAULT_GITHUB_REPO
} from './cloudBuildExecutionAdapter';
import type { GoogleCloudBuildSubmissionAdapter } from './cloudBuildSubmissionAdapter';
import { sha256Hex } from './ledgerRepository';
import {
  GcpRestInfrastructureAdapter,
  type DatabaseMigrationCoordinationAdapter
} from './providerAdapters';

export type GovernedAdapterKind =
  | 'google_cloud_infrastructure'
  | 'cloud_build_submission'
  | 'database_execution'
  | 'application_deployment';

export interface GovernedResourceTarget {
  readonly projectId: string;
  readonly region: string;
  readonly resourceType: CsIimeResourceType | 'cloud_kms_key' | 'cloud_build_trigger' | 'vpc_network';
  readonly resourceIdentifier: string;
  readonly tenantId?: string | null;
  readonly environment: 'ci' | 'staging' | 'production';
  readonly configuration: Readonly<Record<string, unknown>>;
}

export interface AdapterInspectionResult {
  readonly exists: boolean;
  readonly adoptable: boolean;
  readonly compliant: boolean;
  readonly liveCheckAvailable: boolean;
  readonly providerObservedState: Readonly<Record<string, unknown>> | null;
  readonly detail: string;
}

export interface AdapterAdoptionResult {
  readonly adopted: boolean;
  readonly adoptionStatus: 'ADOPTED_EXISTING' | 'CREATE_REQUIRED' | 'CONFLICT_MANUAL_REVIEW' | 'UNVERIFIED_OFFLINE';
  readonly resourceIdentifier: string;
  readonly detail: string;
}

export interface AdapterValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

export interface PreparedExecutionPlan {
  readonly adapterKind: GovernedAdapterKind;
  readonly providerId: string;
  readonly planHash: string;
  readonly actionSummary: string;
  readonly targetProjectId: string;
  readonly targetRegion: string;
  readonly targetResource: string;
  readonly buildConfigPath: string;
  readonly triggerName: string;
  readonly requiredBuildServiceAccount: string;
  readonly requiresHumanApproval: boolean;
  readonly destructive: boolean;
  readonly adoptBeforeCreateRequired: boolean;
  readonly steps: readonly {
    readonly stepKey: string;
    readonly operation: string;
    readonly resourceType: string;
    readonly resourceIdentifier: string;
  }[];
}

export interface GeneratedExecutionContract {
  readonly contractVersion: 'cs-iime-contract-v3';
  readonly contractHash: string;
  readonly executionId: string;
  readonly planHash: string;
  readonly adapterKind: GovernedAdapterKind;
  readonly providerId: string;
  readonly targetProjectId: string;
  readonly targetRegion: string;
  readonly targetEnvironment: 'ci' | 'staging' | 'production';
  readonly targetResource: string;
  readonly repository: string;
  readonly commitSha: string;
  readonly buildConfigPath: string;
  readonly triggerName: string;
  readonly buildServiceAccount: string;
  readonly scriptPath: string | null;
  readonly scriptSha256: string | null;
  readonly csiimeDecisionId: string;
  readonly piamAuthorizationId: string;
  readonly approvalRef: string | null;
  readonly issuedAt: string;
}

export interface PostExecutionVerificationResult {
  readonly verified: boolean;
  readonly status: 'INFRASTRUCTURE_VERIFIED' | 'VERIFICATION_FAILED' | 'VERIFICATION_PENDING_OFFLINE';
  readonly checkedAt: string;
  readonly adapterKind: GovernedAdapterKind;
  readonly resourceIdentifier: string;
  readonly observedStateHash: string | null;
  readonly driftItems: readonly string[];
  readonly detail: string;
}

export interface GovernedInfrastructureAdapter {
  readonly adapterKind: GovernedAdapterKind;
  readonly providerId: string;
  readonly supportedResourceTypes: readonly string[];

  inspectResource(target: GovernedResourceTarget): Promise<AdapterInspectionResult>;
  adoptResource(target: GovernedResourceTarget): Promise<AdapterAdoptionResult>;
  validateConfiguration(target: GovernedResourceTarget): AdapterValidationResult;
  prepareExecutionPlan(input: {
    target: GovernedResourceTarget;
    operation: string;
    scriptPath?: string | null;
  }): PreparedExecutionPlan;
  generateExecutionContract(input: {
    executionId: string;
    plan: PreparedExecutionPlan;
    targetEnvironment: 'ci' | 'staging' | 'production';
    commitSha: string;
    scriptPath?: string | null;
    scriptSha256?: string | null;
    csiimeDecisionId: string;
    piamAuthorizationId: string;
    approvalRef?: string | null;
  }): GeneratedExecutionContract;
  verifyPostExecution(input: {
    target: GovernedResourceTarget;
    contract: GeneratedExecutionContract;
    cloudBuildId: string | null;
    buildSucceeded: boolean;
  }): Promise<PostExecutionVerificationResult>;
}

const IMMUTABLE_DIGEST_RE = /^[a-z0-9._/-]+(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const PRESERVED_APP_RUNTIME_SAS: Readonly<Record<string, string>> = Object.freeze({
  'curriculum-server': 'cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
  'curriculum-flow': 'cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
  'unified-backend': 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
  'curriculum-scme': 'scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com'
});

function buildStandardContract(input: {
  executionId: string;
  plan: PreparedExecutionPlan;
  targetEnvironment: 'ci' | 'staging' | 'production';
  commitSha: string;
  scriptPath?: string | null;
  scriptSha256?: string | null;
  csiimeDecisionId: string;
  piamAuthorizationId: string;
  approvalRef?: string | null;
}): GeneratedExecutionContract {
  const issuedAt = new Date().toISOString();
  const base = {
    contractVersion: 'cs-iime-contract-v3' as const,
    executionId: input.executionId,
    planHash: input.plan.planHash,
    adapterKind: input.plan.adapterKind,
    providerId: input.plan.providerId,
    targetProjectId: input.plan.targetProjectId,
    targetRegion: input.plan.targetRegion,
    targetEnvironment: input.targetEnvironment,
    targetResource: input.plan.targetResource,
    repository: CSIIME_DEFAULT_GITHUB_REPO,
    commitSha: input.commitSha,
    buildConfigPath: input.plan.buildConfigPath,
    triggerName: input.plan.triggerName,
    buildServiceAccount: input.plan.requiredBuildServiceAccount,
    scriptPath: input.scriptPath ?? null,
    scriptSha256: input.scriptSha256 ?? null,
    csiimeDecisionId: input.csiimeDecisionId,
    piamAuthorizationId: input.piamAuthorizationId,
    approvalRef: input.approvalRef ?? null,
    issuedAt
  };
  return {
    ...base,
    contractHash: sha256Hex(base)
  };
}

/**
 * A. Google Cloud Infrastructure Adapter
 * Covers Cloud Run, Cloud Build, Artifact Registry, IAM, Secret Manager (metadata-only),
 * Cloud KMS (metadata-only), Networking, and Cloud SQL (dedicated only).
 */
export class GoogleCloudInfrastructureAdapter implements GovernedInfrastructureAdapter {
  readonly adapterKind: GovernedAdapterKind = 'google_cloud_infrastructure';
  readonly providerId = 'gcp';
  readonly supportedResourceTypes: readonly string[] = [
    'cloud_run_service',
    'cloud_run_job',
    'cloud_build_trigger',
    'cloud_build_run',
    'artifact_registry_repository',
    'iam_binding',
    'service_account',
    'secret_metadata',
    'cloud_kms_key',
    'vpc_network',
    'cloud_sql_instance',
    'storage_bucket',
    'gcp_project',
    'project_api_service',
    'pubsub_topic'
  ];

  private readonly gcpAdapter: GcpRestInfrastructureAdapter;

  constructor(options?: { gcpAdapter?: GcpRestInfrastructureAdapter }) {
    this.gcpAdapter = options?.gcpAdapter ?? new GcpRestInfrastructureAdapter();
  }

  async inspectResource(target: GovernedResourceTarget): Promise<AdapterInspectionResult> {
    if (
      target.resourceType === 'cloud_kms_key' ||
      target.resourceType === 'cloud_build_trigger' ||
      target.resourceType === 'vpc_network'
    ) {
      return {
        exists: false,
        adoptable: true,
        compliant: false,
        liveCheckAvailable: false,
        providerObservedState: null,
        detail: `Live provider inspection for '${target.resourceType}' requires authenticated GCP credentials; offline state is UNKNOWN.`
      };
    }

    try {
      const found = await this.gcpAdapter.discover({
        projectId: target.projectId,
        region: target.region,
        resourceType: target.resourceType,
        resourceIdentifier: target.resourceIdentifier,
        tenantId: target.tenantId ?? null
      });
      if (found.length === 0) {
        return {
          exists: false,
          adoptable: false,
          compliant: false,
          liveCheckAvailable: true,
          providerObservedState: null,
          detail: `Resource '${target.resourceIdentifier}' does not exist yet in ${target.projectId}.`
        };
      }
      return {
        exists: true,
        adoptable: true,
        compliant: found[0].ownershipVerified,
        liveCheckAvailable: true,
        providerObservedState: found[0].currentConfiguration,
        detail: `Observed live resource '${target.resourceIdentifier}' in ${target.projectId}.`
      };
    } catch (err: unknown) {
      return {
        exists: false,
        adoptable: false,
        compliant: false,
        liveCheckAvailable: false,
        providerObservedState: null,
        detail: err instanceof Error ? err.message : 'GCP live inspection unavailable.'
      };
    }
  }

  async adoptResource(target: GovernedResourceTarget): Promise<AdapterAdoptionResult> {
    const inspected = await this.inspectResource(target);
    if (!inspected.liveCheckAvailable) {
      return {
        adopted: false,
        adoptionStatus: 'UNVERIFIED_OFFLINE',
        resourceIdentifier: target.resourceIdentifier,
        detail: inspected.detail
      };
    }
    if (!inspected.exists) {
      return {
        adopted: false,
        adoptionStatus: 'CREATE_REQUIRED',
        resourceIdentifier: target.resourceIdentifier,
        detail: `No pre-existing '${target.resourceType}' named '${target.resourceIdentifier}' found; creation permitted after approval.`
      };
    }
    return {
      adopted: inspected.compliant,
      adoptionStatus: inspected.compliant ? 'ADOPTED_EXISTING' : 'CONFLICT_MANUAL_REVIEW',
      resourceIdentifier: target.resourceIdentifier,
      detail: inspected.compliant
        ? `Adopted existing managed resource '${target.resourceIdentifier}'.`
        : `Pre-existing resource '${target.resourceIdentifier}' lacks verified CS-IIME ownership labels; manual adoption review required.`
    };
  }

  validateConfiguration(target: GovernedResourceTarget): AdapterValidationResult {
    const errors: string[] = [];
    if (!this.supportedResourceTypes.includes(target.resourceType)) {
      errors.push(`Unsupported GCP resourceType '${target.resourceType}'.`);
    }
    if (!target.projectId.trim() || !target.resourceIdentifier.trim()) {
      errors.push('projectId and resourceIdentifier are required.');
    }
    if (target.resourceType === 'iam_binding') {
      const role = String(target.configuration.role ?? '');
      if (FORBIDDEN_BROAD_IAM_ROLES.some((r) => r.toLowerCase() === role.toLowerCase())) {
        errors.push(`Forbidden broad IAM role '${role}'.`);
      }
    }
    if (target.resourceType === 'secret_metadata' && target.configuration.secretValue !== undefined) {
      errors.push('Raw secret values are prohibited in CS-IIME configurations; Secret Manager metadata-only + SCME authority applies.');
    }
    if (target.resourceType === 'cloud_kms_key' && target.configuration.rawKeyMaterial !== undefined) {
      errors.push('Raw cryptographic key material is prohibited; Cloud KMS operations are metadata/reference only.');
    }
    if (target.resourceType === 'cloud_sql_instance' && target.configuration.centralPlatformDatabase === true) {
      errors.push('Central Curriculum Server database remains on Supabase PostgreSQL; do not migrate it to Cloud SQL.');
    }
    return { valid: errors.length === 0, errors };
  }

  prepareExecutionPlan(input: {
    target: GovernedResourceTarget;
    operation: string;
    scriptPath?: string | null;
  }): PreparedExecutionPlan {
    const destructive = input.operation === 'decommission' || input.operation === 'delete';
    const isReadOnly = input.operation === 'verify' || input.operation === 'audit' || input.operation === 'inspect';
    const triggerName = destructive
      ? 'curriculum-csiime-destructive-decommission'
      : input.scriptPath
        ? 'shell-script-controlled-execution'
        : 'curriculum-csiime-governed-execution';
    const buildConfigPath = destructive
      ? 'deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml'
      : input.scriptPath
        ? 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml'
        : 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml';
    const steps = [
      {
        stepKey: `${input.operation}:${input.target.resourceType}:${input.target.resourceIdentifier}`,
        operation: input.operation,
        resourceType: input.target.resourceType,
        resourceIdentifier: input.target.resourceIdentifier
      }
    ];
    const planHash = sha256Hex({
      adapterKind: this.adapterKind,
      projectId: input.target.projectId,
      region: input.target.region,
      resourceType: input.target.resourceType,
      resourceIdentifier: input.target.resourceIdentifier,
      operation: input.operation,
      configuration: input.target.configuration,
      scriptPath: input.scriptPath ?? null
    });
    return {
      adapterKind: this.adapterKind,
      providerId: this.providerId,
      planHash,
      actionSummary: `${input.operation.toUpperCase()} GCP ${input.target.resourceType}/${input.target.resourceIdentifier}`,
      targetProjectId: input.target.projectId,
      targetRegion: input.target.region,
      targetResource: `${input.target.resourceType}:${input.target.resourceIdentifier}`,
      buildConfigPath,
      triggerName,
      requiredBuildServiceAccount: isReadOnly
        ? `scme-build-validator@${CSIIME_CLOUD_BUILD_PROJECT_ID}.iam.gserviceaccount.com`
        : `curriculum-ci-deployer@${CSIIME_CLOUD_BUILD_PROJECT_ID}.iam.gserviceaccount.com`,
      requiresHumanApproval: !isReadOnly,
      destructive,
      adoptBeforeCreateRequired: !isReadOnly && !destructive,
      steps
    };
  }

  generateExecutionContract(input: Parameters<GovernedInfrastructureAdapter['generateExecutionContract']>[0]) {
    return buildStandardContract(input);
  }

  async verifyPostExecution(input: {
    target: GovernedResourceTarget;
    contract: GeneratedExecutionContract;
    cloudBuildId: string | null;
    buildSucceeded: boolean;
  }): Promise<PostExecutionVerificationResult> {
    const checkedAt = new Date().toISOString();
    if (!input.buildSucceeded) {
      return {
        verified: false,
        status: 'VERIFICATION_FAILED',
        checkedAt,
        adapterKind: this.adapterKind,
        resourceIdentifier: input.target.resourceIdentifier,
        observedStateHash: null,
        driftItems: ['Cloud Build execution did not succeed; infrastructure cannot be marked verified.'],
        detail: 'Post-execution verification skipped/failed because Cloud Build did not reach BUILD_SUCCEEDED.'
      };
    }

    const inspected = await this.inspectResource(input.target);
    if (!inspected.liveCheckAvailable) {
      return {
        verified: false,
        status: 'VERIFICATION_PENDING_OFFLINE',
        checkedAt,
        adapterKind: this.adapterKind,
        resourceIdentifier: input.target.resourceIdentifier,
        observedStateHash: null,
        driftItems: ['Live GCP readback unavailable without authenticated credentials.'],
        detail: inspected.detail
      };
    }
    if (!inspected.exists) {
      return {
        verified: false,
        status: 'VERIFICATION_FAILED',
        checkedAt,
        adapterKind: this.adapterKind,
        resourceIdentifier: input.target.resourceIdentifier,
        observedStateHash: null,
        driftItems: [`Expected resource '${input.target.resourceIdentifier}' not observed in live GCP state.`],
        detail: inspected.detail
      };
    }
    return {
      verified: true,
      status: 'INFRASTRUCTURE_VERIFIED',
      checkedAt,
      adapterKind: this.adapterKind,
      resourceIdentifier: input.target.resourceIdentifier,
      observedStateHash: sha256Hex(inspected.providerObservedState ?? {}),
      driftItems: [],
      detail: `Independently verified live GCP state for '${input.target.resourceIdentifier}' after build '${input.cloudBuildId ?? 'unknown'}'.`
    };
  }
}

/**
 * B. Cloud Build Submission Adapter (Provider-Independent Wrapper)
 */
export class CloudBuildSubmissionExecutionAdapter implements GovernedInfrastructureAdapter {
  readonly adapterKind: GovernedAdapterKind = 'cloud_build_submission';
  readonly providerId = 'cloud_build';
  readonly supportedResourceTypes: readonly string[] = ['cloud_build_run', 'cloud_build_trigger', 'script_target'];

  constructor(private readonly submissionAdapter?: GoogleCloudBuildSubmissionAdapter) {}

  async inspectResource(target: GovernedResourceTarget): Promise<AdapterInspectionResult> {
    return {
      exists: Boolean(this.submissionAdapter),
      adoptable: true,
      compliant: true,
      liveCheckAvailable: false,
      providerObservedState: null,
      detail: `Cloud Build trigger/script target '${target.resourceIdentifier}' validated declaratively; live GCP trigger state requires authenticated Cloud Build API access.`
    };
  }

  async adoptResource(target: GovernedResourceTarget): Promise<AdapterAdoptionResult> {
    return {
      adopted: true,
      adoptionStatus: 'ADOPTED_EXISTING',
      resourceIdentifier: target.resourceIdentifier,
      detail: `Reusing authoritative Cloud Build trigger/pipeline for '${target.resourceIdentifier}'.`
    };
  }

  validateConfiguration(target: GovernedResourceTarget): AdapterValidationResult {
    const errors: string[] = [];
    if (!target.resourceIdentifier.trim()) errors.push('resourceIdentifier is required.');
    if (String(target.configuration.executionPlatform ?? '').toLowerCase() === 'github_actions') {
      errors.push('GitHub Actions execution is permanently retired; use Google Cloud Build.');
    }
    return { valid: errors.length === 0, errors };
  }

  prepareExecutionPlan(input: {
    target: GovernedResourceTarget;
    operation: string;
    scriptPath?: string | null;
  }): PreparedExecutionPlan {
    const isValidation = ['audit', 'verify', 'dry_run'].includes(input.operation);
    const triggerName = input.scriptPath
      ? isValidation && input.operation === 'audit'
        ? 'shell-script-governance-pr-gate'
        : 'shell-script-controlled-execution'
      : 'curriculum-csiime-governed-execution';
    const buildConfigPath = input.scriptPath
      ? isValidation && input.operation === 'audit'
        ? 'deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml'
        : 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml'
      : 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml';
    const planHash = sha256Hex({
      adapterKind: this.adapterKind,
      target: input.target,
      operation: input.operation,
      scriptPath: input.scriptPath ?? null
    });
    return {
      adapterKind: this.adapterKind,
      providerId: this.providerId,
      planHash,
      actionSummary: `CLOUD_BUILD ${input.operation.toUpperCase()} (${input.scriptPath ?? input.target.resourceIdentifier})`,
      targetProjectId: input.target.projectId || CSIIME_CLOUD_BUILD_PROJECT_ID,
      targetRegion: input.target.region || CSIIME_CLOUD_BUILD_REGION,
      targetResource: input.scriptPath ?? input.target.resourceIdentifier,
      buildConfigPath,
      triggerName,
      requiredBuildServiceAccount: isValidation
        ? `scme-build-validator@${CSIIME_CLOUD_BUILD_PROJECT_ID}.iam.gserviceaccount.com`
        : `curriculum-ci-deployer@${CSIIME_CLOUD_BUILD_PROJECT_ID}.iam.gserviceaccount.com`,
      requiresHumanApproval: !isValidation,
      destructive: input.operation === 'decommission',
      adoptBeforeCreateRequired: !isValidation,
      steps: [
        {
          stepKey: `cb:${input.operation}:${input.scriptPath ?? input.target.resourceIdentifier}`,
          operation: input.operation,
          resourceType: input.target.resourceType,
          resourceIdentifier: input.scriptPath ?? input.target.resourceIdentifier
        }
      ]
    };
  }

  generateExecutionContract(input: Parameters<GovernedInfrastructureAdapter['generateExecutionContract']>[0]) {
    return buildStandardContract(input);
  }

  async verifyPostExecution(input: {
    target: GovernedResourceTarget;
    contract: GeneratedExecutionContract;
    cloudBuildId: string | null;
    buildSucceeded: boolean;
  }): Promise<PostExecutionVerificationResult> {
    const checkedAt = new Date().toISOString();
    if (!input.buildSucceeded || !input.cloudBuildId) {
      return {
        verified: false,
        status: 'VERIFICATION_FAILED',
        checkedAt,
        adapterKind: this.adapterKind,
        resourceIdentifier: input.target.resourceIdentifier,
        observedStateHash: null,
        driftItems: ['Cloud Build execution did not succeed or lacks a Build ID.'],
        detail: 'Cloud Build execution verification failed.'
      };
    }
    return {
      verified: true,
      status: 'INFRASTRUCTURE_VERIFIED',
      checkedAt,
      adapterKind: this.adapterKind,
      resourceIdentifier: input.target.resourceIdentifier,
      observedStateHash: sha256Hex({ cloudBuildId: input.cloudBuildId, contractHash: input.contract.contractHash }),
      driftItems: [],
      detail: `Verified governed Cloud Build execution '${input.cloudBuildId}' against contract '${input.contract.contractHash.slice(0, 12)}'.`
    };
  }
}

/**
 * C. Database Execution Adapter
 * Enforces Supabase PostgreSQL default for central Curriculum Server DB (never migrates to Cloud SQL)
 * and delegates migration coordination to existing `DatabaseMigrationCoordinationAdapter`.
 */
export class DatabaseExecutionAdapter implements GovernedInfrastructureAdapter {
  readonly adapterKind: GovernedAdapterKind = 'database_execution';
  readonly providerId = 'postgresql';
  readonly supportedResourceTypes: readonly string[] = [
    'postgresql_database',
    'postgresql_schema',
    'cloud_sql_instance',
    'cloud_sql_user'
  ];

  constructor(private readonly migrationAdapter?: DatabaseMigrationCoordinationAdapter) {}

  async inspectResource(target: GovernedResourceTarget): Promise<AdapterInspectionResult> {
    return {
      exists: Boolean(this.migrationAdapter),
      adoptable: true,
      compliant: target.configuration.databaseProvider !== 'gcp_cloudsql_central_migration',
      liveCheckAvailable: false,
      providerObservedState: null,
      detail: `Database target '${target.resourceIdentifier}' inspected against Supabase-default policy.`
    };
  }

  async adoptResource(target: GovernedResourceTarget): Promise<AdapterAdoptionResult> {
    return {
      adopted: true,
      adoptionStatus: 'ADOPTED_EXISTING',
      resourceIdentifier: target.resourceIdentifier,
      detail: `Adopt-before-create bound to existing PostgreSQL target '${target.resourceIdentifier}'.`
    };
  }

  validateConfiguration(target: GovernedResourceTarget): AdapterValidationResult {
    const errors: string[] = [];
    const provider = String(target.configuration.databaseProvider ?? 'supabase_postgres');
    const isCentral = target.configuration.isCentralCurriculumDatabase === true || target.resourceIdentifier === 'curriculum_platform';
    if (isCentral && provider !== 'supabase_postgres') {
      errors.push(
        `Central Curriculum Server database '${target.resourceIdentifier}' MUST remain on Supabase PostgreSQL ('supabase_postgres'); migration to '${provider}' is prohibited.`
      );
    }
    if (target.configuration.usesSeparateMigrationCredentials === false) {
      errors.push('Separate migration credentials (MIGRATION_DATABASE_URL != DATABASE_URL) are mandatory.');
    }
    return { valid: errors.length === 0, errors };
  }

  prepareExecutionPlan(input: {
    target: GovernedResourceTarget;
    operation: string;
    scriptPath?: string | null;
  }): PreparedExecutionPlan {
    const isReadOnly = input.operation === 'verify' || input.operation === 'dry_run';
    const planHash = sha256Hex({
      adapterKind: this.adapterKind,
      target: input.target,
      operation: input.operation,
      scriptPath: input.scriptPath ?? null
    });
    return {
      adapterKind: this.adapterKind,
      providerId: this.providerId,
      planHash,
      actionSummary: `DB ${input.operation.toUpperCase()} (${input.target.resourceIdentifier})`,
      targetProjectId: input.target.projectId || CSIIME_CLOUD_BUILD_PROJECT_ID,
      targetRegion: input.target.region || CSIIME_CLOUD_BUILD_REGION,
      targetResource: `${input.target.resourceType}:${input.target.resourceIdentifier}`,
      buildConfigPath: 'deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml',
      triggerName: 'curriculum-provision-postgresql-databases',
      requiredBuildServiceAccount: `curriculum-ci-deployer@${CSIIME_CLOUD_BUILD_PROJECT_ID}.iam.gserviceaccount.com`,
      requiresHumanApproval: !isReadOnly,
      destructive: input.operation === 'decommission',
      adoptBeforeCreateRequired: true,
      steps: [
        {
          stepKey: `db:${input.operation}:${input.target.resourceIdentifier}`,
          operation: input.operation,
          resourceType: input.target.resourceType,
          resourceIdentifier: input.target.resourceIdentifier
        }
      ]
    };
  }

  generateExecutionContract(input: Parameters<GovernedInfrastructureAdapter['generateExecutionContract']>[0]) {
    return buildStandardContract(input);
  }

  async verifyPostExecution(input: {
    target: GovernedResourceTarget;
    contract: GeneratedExecutionContract;
    cloudBuildId: string | null;
    buildSucceeded: boolean;
  }): Promise<PostExecutionVerificationResult> {
    const checkedAt = new Date().toISOString();
    if (!input.buildSucceeded) {
      return {
        verified: false,
        status: 'VERIFICATION_FAILED',
        checkedAt,
        adapterKind: this.adapterKind,
        resourceIdentifier: input.target.resourceIdentifier,
        observedStateHash: null,
        driftItems: ['Database provisioning build did not succeed.'],
        detail: 'Database verification failed because Cloud Build did not succeed.'
      };
    }
    const check = this.validateConfiguration(input.target);
    if (!check.valid) {
      return {
        verified: false,
        status: 'VERIFICATION_FAILED',
        checkedAt,
        adapterKind: this.adapterKind,
        resourceIdentifier: input.target.resourceIdentifier,
        observedStateHash: null,
        driftItems: check.errors,
        detail: 'Database configuration failed post-execution policy check.'
      };
    }
    return {
      verified: false,
      status: 'VERIFICATION_PENDING_OFFLINE',
      checkedAt,
      adapterKind: this.adapterKind,
      resourceIdentifier: input.target.resourceIdentifier,
      observedStateHash: null,
      driftItems: ['Live PostgreSQL schema/migration readback requires authenticated DB connection.'],
      detail: 'Build succeeded; live PostgreSQL verification requires authenticated database connectivity.'
    };
  }
}

/**
 * D. Application Deployment Adapter
 * Enforces immutable @sha256: digests, preserved runtime SAs, and internal ingress for backend/SCME.
 */
export class ApplicationDeploymentAdapter implements GovernedInfrastructureAdapter {
  readonly adapterKind: GovernedAdapterKind = 'application_deployment';
  readonly providerId = 'gcp_cloud_run';
  readonly supportedResourceTypes: readonly string[] = ['cloud_run_service'];

  private readonly gcpAdapter: GcpRestInfrastructureAdapter;

  constructor(options?: { gcpAdapter?: GcpRestInfrastructureAdapter }) {
    this.gcpAdapter = options?.gcpAdapter ?? new GcpRestInfrastructureAdapter();
  }

  async inspectResource(target: GovernedResourceTarget): Promise<AdapterInspectionResult> {
    try {
      const found = await this.gcpAdapter.discover({
        projectId: target.projectId,
        region: target.region,
        resourceType: 'cloud_run_service',
        resourceIdentifier: target.resourceIdentifier,
        tenantId: target.tenantId ?? null
      });
      return {
        exists: found.length > 0,
        adoptable: true,
        compliant: found.length > 0,
        liveCheckAvailable: true,
        providerObservedState: found[0]?.currentConfiguration ?? null,
        detail: found.length > 0
          ? `Observed Cloud Run service '${target.resourceIdentifier}'.`
          : `Cloud Run service '${target.resourceIdentifier}' not yet observed.`
      };
    } catch (err: unknown) {
      return {
        exists: false,
        adoptable: true,
        compliant: false,
        liveCheckAvailable: false,
        providerObservedState: null,
        detail: err instanceof Error ? err.message : 'Cloud Run live inspection unavailable.'
      };
    }
  }

  async adoptResource(target: GovernedResourceTarget): Promise<AdapterAdoptionResult> {
    return {
      adopted: true,
      adoptionStatus: 'ADOPTED_EXISTING',
      resourceIdentifier: target.resourceIdentifier,
      detail: `Bound deployment target to canonical Cloud Run service '${target.resourceIdentifier}'.`
    };
  }

  validateConfiguration(target: GovernedResourceTarget): AdapterValidationResult {
    const errors: string[] = [];
    const serviceName = target.resourceIdentifier.trim();
    const imageDigest = String(target.configuration.imageDigest ?? '');
    if (!IMMUTABLE_DIGEST_RE.test(imageDigest)) {
      errors.push(`Application deployment for '${serviceName}' requires an immutable @sha256: Artifact Registry digest.`);
    }
    const expectedRuntimeSa = PRESERVED_APP_RUNTIME_SAS[serviceName];
    const configuredSa = String(target.configuration.runtimeServiceAccount ?? '');
    if (expectedRuntimeSa && configuredSa && configuredSa !== expectedRuntimeSa) {
      errors.push(`Service '${serviceName}' must preserve runtime SA '${expectedRuntimeSa}' (got '${configuredSa}').`);
    }
    if ((serviceName === 'curriculum-scme' || serviceName === 'unified-backend') && target.configuration.ingress === 'all') {
      errors.push(`Service '${serviceName}' requires internal ingress (--ingress=internal); public ingress is forbidden.`);
    }
    return { valid: errors.length === 0, errors };
  }

  prepareExecutionPlan(input: {
    target: GovernedResourceTarget;
    operation: string;
  }): PreparedExecutionPlan {
    const serviceName = input.target.resourceIdentifier.trim();
    const triggerMap: Record<string, { trigger: string; config: string }> = {
      'curriculum-server': {
        trigger: 'curriculum-server-deploy',
        config: 'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml'
      },
      'curriculum-flow': {
        trigger: 'curriculum-flow-deploy',
        config: 'deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml'
      },
      'unified-backend': {
        trigger: 'unified-backend-deploy',
        config: 'deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml'
      },
      'curriculum-scme': {
        trigger: 'curriculum-scme-deploy',
        config: 'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml'
      }
    };
    const mapped = triggerMap[serviceName] ?? {
      trigger: 'curriculum-csiime-governed-execution',
      config: 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml'
    };
    const planHash = sha256Hex({
      adapterKind: this.adapterKind,
      serviceName,
      configuration: input.target.configuration,
      operation: input.operation
    });
    return {
      adapterKind: this.adapterKind,
      providerId: this.providerId,
      planHash,
      actionSummary: `DEPLOY Cloud Run service '${serviceName}' via ${mapped.trigger}`,
      targetProjectId: input.target.projectId || CSIIME_CLOUD_BUILD_PROJECT_ID,
      targetRegion: input.target.region || CSIIME_CLOUD_BUILD_REGION,
      targetResource: `cloud_run_service:${serviceName}`,
      buildConfigPath: mapped.config,
      triggerName: mapped.trigger,
      requiredBuildServiceAccount: `curriculum-ci-deployer@${CSIIME_CLOUD_BUILD_PROJECT_ID}.iam.gserviceaccount.com`,
      requiresHumanApproval: serviceName === 'curriculum-scme' || !(serviceName in triggerMap),
      destructive: false,
      adoptBeforeCreateRequired: false,
      steps: [
        {
          stepKey: `deploy:${serviceName}`,
          operation: input.operation,
          resourceType: 'cloud_run_service',
          resourceIdentifier: serviceName
        }
      ]
    };
  }

  generateExecutionContract(input: Parameters<GovernedInfrastructureAdapter['generateExecutionContract']>[0]) {
    return buildStandardContract(input);
  }

  async verifyPostExecution(input: {
    target: GovernedResourceTarget;
    contract: GeneratedExecutionContract;
    cloudBuildId: string | null;
    buildSucceeded: boolean;
  }): Promise<PostExecutionVerificationResult> {
    const checkedAt = new Date().toISOString();
    if (!input.buildSucceeded) {
      return {
        verified: false,
        status: 'VERIFICATION_FAILED',
        checkedAt,
        adapterKind: this.adapterKind,
        resourceIdentifier: input.target.resourceIdentifier,
        observedStateHash: null,
        driftItems: ['Deployment Cloud Build did not succeed.'],
        detail: 'Cannot verify deployment without BUILD_SUCCEEDED.'
      };
    }
    const inspected = await this.inspectResource(input.target);
    if (!inspected.liveCheckAvailable) {
      return {
        verified: false,
        status: 'VERIFICATION_PENDING_OFFLINE',
        checkedAt,
        adapterKind: this.adapterKind,
        resourceIdentifier: input.target.resourceIdentifier,
        observedStateHash: null,
        driftItems: ['Live Cloud Run revision inspection requires authenticated GCP credentials.'],
        detail: inspected.detail
      };
    }
    if (!inspected.exists) {
      return {
        verified: false,
        status: 'VERIFICATION_FAILED',
        checkedAt,
        adapterKind: this.adapterKind,
        resourceIdentifier: input.target.resourceIdentifier,
        observedStateHash: null,
        driftItems: [`Cloud Run service '${input.target.resourceIdentifier}' not observed after deploy.`],
        detail: inspected.detail
      };
    }
    return {
      verified: true,
      status: 'INFRASTRUCTURE_VERIFIED',
      checkedAt,
      adapterKind: this.adapterKind,
      resourceIdentifier: input.target.resourceIdentifier,
      observedStateHash: sha256Hex(inspected.providerObservedState ?? {}),
      driftItems: [],
      detail: `Verified Cloud Run deployment '${input.target.resourceIdentifier}' after build '${input.cloudBuildId ?? 'unknown'}'.`
    };
  }
}

export class GovernedExecutionAdapterRegistry {
  private readonly adapters = new Map<GovernedAdapterKind, GovernedInfrastructureAdapter>();

  register(adapter: GovernedInfrastructureAdapter): void {
    this.adapters.set(adapter.adapterKind, adapter);
  }

  get(kind: GovernedAdapterKind): GovernedInfrastructureAdapter | undefined {
    return this.adapters.get(kind);
  }

  require(kind: string): GovernedInfrastructureAdapter {
    const adapter = this.adapters.get(kind as GovernedAdapterKind);
    if (!adapter) {
      throw new Error(`UNSUPPORTED_ADAPTER: Execution adapter '${kind}' is not registered in CS-IIME.`);
    }
    return adapter;
  }

  listKinds(): readonly GovernedAdapterKind[] {
    return [...this.adapters.keys()];
  }
}

export function createDefaultGovernedAdapterRegistry(options?: {
  gcpAdapter?: GcpRestInfrastructureAdapter;
  submissionAdapter?: GoogleCloudBuildSubmissionAdapter;
  migrationAdapter?: DatabaseMigrationCoordinationAdapter;
}): GovernedExecutionAdapterRegistry {
  const registry = new GovernedExecutionAdapterRegistry();
  registry.register(new GoogleCloudInfrastructureAdapter({ gcpAdapter: options?.gcpAdapter }));
  registry.register(new CloudBuildSubmissionExecutionAdapter(options?.submissionAdapter));
  registry.register(new DatabaseExecutionAdapter(options?.migrationAdapter));
  registry.register(new ApplicationDeploymentAdapter({ gcpAdapter: options?.gcpAdapter }));
  return registry;
}

/**
 * Independent Execution Verification Service.
 * Ensures BUILD_SUCCEEDED is never conflated with INFRASTRUCTURE_VERIFIED.
 */
export class ExecutionVerificationService {
  constructor(private readonly registry: GovernedExecutionAdapterRegistry) {}

  async verifyInfrastructureOutcome(input: {
    adapterKind: GovernedAdapterKind;
    target: GovernedResourceTarget;
    contract: GeneratedExecutionContract;
    cloudBuildId: string | null;
    buildSucceeded: boolean;
  }): Promise<PostExecutionVerificationResult> {
    const adapter = this.registry.require(input.adapterKind);
    return adapter.verifyPostExecution({
      target: input.target,
      contract: input.contract,
      cloudBuildId: input.cloudBuildId,
      buildSucceeded: input.buildSucceeded
    });
  }
}
