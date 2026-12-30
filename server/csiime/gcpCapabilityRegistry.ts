/**
 * CS-IIME Central GCP Infrastructure Capability Registry (Section 7).
 *
 * Authoritative registry of all permitted GCP infrastructure capabilities across
 * the 12 governed GCP domains for project `curious-subject-477114-e4`
 * (project number `797788066041`, primary region `europe-west1`).
 *
 * Governance & Security Invariants:
 *  - Read-only inspection capabilities are registered first across all 12 domains.
 *  - Mutating capabilities require explicit PIAM authorization and (for privileged,
 *    destructive, IAM/SA/WIF, new-infrastructure, or standalone-school operations)
 *    mandatory independent human approval.
 *  - Unknown capability IDs or unsupported operations are rejected fail-closed.
 *  - Central Curriculum Server PostgreSQL remains on Supabase; Cloud SQL capabilities
 *    strictly target standalone school instances or explicitly approved org projects.
 *  - Secret Manager and Cloud KMS capabilities are strictly metadata/lifecycle-only
 *    and NEVER grant raw secret payload reads or SCME master key material access.
 */

import type { AuthoritativeOwnershipVerificationResult } from './resourceOwnershipVerifier';

export const GCP_INFRASTRUCTURE_DOMAINS = [
  'iam_and_service_accounts',
  'cloud_build',
  'cloud_run',
  'artifact_registry',
  'compute_engine',
  'cloud_sql',
  'vpc_and_networking',
  'secret_manager',
  'cloud_kms',
  'cloud_storage',
  'cloud_logging',
  'cloud_monitoring'
] as const;

export type GcpInfrastructureDomain = (typeof GCP_INFRASTRUCTURE_DOMAINS)[number];

export type GcpCapabilityOperation =
  | 'inspect'
  | 'list'
  | 'verify'
  | 'monitor'
  | 'create'
  | 'update'
  | 'deploy'
  | 'submit'
  | 'bind_iam'
  | 'configure_wif'
  | 'delete'
  | 'decommission';

export type GcpApprovalClassification =
  | 'ROUTINE_READ_ONLY'
  | 'PIAM_AUTHORIZED_CONTROLLED'
  | 'MANDATORY_HUMAN_APPROVAL';

export type GcpRiskClassification = 'low' | 'medium' | 'high' | 'critical';

export type GcpRollbackCapability =
  | 'NOT_APPLICABLE_READ_ONLY'
  | 'AUTOMATED_REVISION_ROLLBACK'
  | 'COMPENSATING_ACTION_WITH_PIAM_APPROVAL'
  | 'IRREVERSIBLE_REQUIRES_BACKUP_RESTORE';

export interface GcpInfrastructureCapability {
  readonly capabilityId: string;
  readonly domain: GcpInfrastructureDomain;
  readonly gcpService: string;
  readonly resourceType: string;
  readonly supportedOperations: readonly GcpCapabilityOperation[];
  readonly readOnly: boolean;
  readonly requiredIamPermissions: readonly string[];
  readonly executionAdapterId: string;
  readonly targetResourceScope: string;
  readonly approvalClassification: GcpApprovalClassification;
  readonly riskClassification: GcpRiskClassification;
  readonly rollbackCapability: GcpRollbackCapability;
  readonly verificationProcedure: string;
  readonly requiredPreconditions: readonly string[];
  readonly requiredExecutionIdentity: string;
  readonly executionCategory?:
    | 'read_only'
    | 'shared_platform_automated'
    | 'standalone_school'
    | 'privileged_security'
    | 'destructive';
  readonly supportsSharedPlatformAutomation?: boolean;
  readonly prohibitsCentralSupabaseReplacement?: boolean;
  readonly scmeBoundaryProtected?: boolean;
  readonly description: string;
}

export class GcpCapabilityRegistryError extends Error {
  constructor(
    public readonly code:
      | 'UNKNOWN_CAPABILITY'
      | 'UNSUPPORTED_CAPABILITY_OPERATION'
      | 'CAPABILITY_SCOPE_VIOLATION'
      | 'CENTRAL_SUPABASE_PROTECTION_VIOLATION'
      | 'SCME_BOUNDARY_VIOLATION'
      | 'DUPLICATE_CAPABILITY_ID',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'GcpCapabilityRegistryError';
  }
}

export const CURRICULUM_INFRA_PROVISIONER_IDENTITY =
  'curriculum-infra-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com';
export const CURRICULUM_CI_DEPLOYER_IDENTITY =
  'curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com';
export const SCME_BUILD_VALIDATOR_IDENTITY =
  'scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com';

const DEFAULT_GCP_INFRASTRUCTURE_CAPABILITIES: readonly GcpInfrastructureCapability[] = [
  // =========================================================================
  // READ-ONLY INSPECTION CAPABILITIES (ALL 12 DOMAINS REGISTERED FIRST)
  // =========================================================================
  {
    capabilityId: 'gcp.iam.inspect',
    domain: 'iam_and_service_accounts',
    gcpService: 'iam.googleapis.com',
    resourceType: 'iam_policy_and_service_account',
    supportedOperations: ['inspect', 'list', 'verify'],
    readOnly: true,
    requiredIamPermissions: [
      'resourcemanager.projects.getIamPolicy',
      'iam.serviceAccounts.get',
      'iam.serviceAccounts.list'
    ],
    executionAdapterId: 'gcp-adapter-iam-inspection',
    targetResourceScope: 'projects/{projectId}/serviceAccounts/*',
    approvalClassification: 'ROUTINE_READ_ONLY',
    riskClassification: 'low',
    rollbackCapability: 'NOT_APPLICABLE_READ_ONLY',
    verificationProcedure: 'Read IAM bindings and service account metadata via Cloud Resource Manager v3 & IAM v1 REST APIs.',
    requiredPreconditions: ['valid_target_project', 'active_authenticated_principal'],
    requiredExecutionIdentity: SCME_BUILD_VALIDATOR_IDENTITY,
    description: 'Read-only inspection of project IAM bindings, service accounts, and least-privilege compliance.'
  },
  {
    capabilityId: 'gcp.cloudbuild.inspect',
    domain: 'cloud_build',
    gcpService: 'cloudbuild.googleapis.com',
    resourceType: 'cloud_build_run',
    supportedOperations: ['inspect', 'list', 'monitor', 'verify'],
    readOnly: true,
    requiredIamPermissions: ['cloudbuild.builds.get', 'cloudbuild.builds.list', 'cloudbuild.triggers.get'],
    executionAdapterId: 'gcp-adapter-cloud-build-monitoring',
    targetResourceScope: 'projects/{projectId}/locations/{region}/builds/*',
    approvalClassification: 'ROUTINE_READ_ONLY',
    riskClassification: 'low',
    rollbackCapability: 'NOT_APPLICABLE_READ_ONLY',
    verificationProcedure: 'Fetch Cloud Build run status, trigger protection, and Cloud Logging build URL via Cloud Build v1 API.',
    requiredPreconditions: ['valid_target_project', 'valid_target_region'],
    requiredExecutionIdentity: SCME_BUILD_VALIDATOR_IDENTITY,
    description: 'Read-only inspection and status monitoring of Google Cloud Build triggers and builds.'
  },
  {
    capabilityId: 'gcp.cloudrun.inspect',
    domain: 'cloud_run',
    gcpService: 'run.googleapis.com',
    resourceType: 'cloud_run_service',
    supportedOperations: ['inspect', 'list', 'verify'],
    readOnly: true,
    requiredIamPermissions: ['run.services.get', 'run.services.list', 'run.revisions.get'],
    executionAdapterId: 'gcp-adapter-cloud-run',
    targetResourceScope: 'projects/{projectId}/locations/{region}/services/*',
    approvalClassification: 'ROUTINE_READ_ONLY',
    riskClassification: 'low',
    rollbackCapability: 'NOT_APPLICABLE_READ_ONLY',
    verificationProcedure: 'Inspect Cloud Run v2 service URI, latest ready revision, ingress posture, and runtime service account.',
    requiredPreconditions: ['valid_target_project', 'valid_target_region'],
    requiredExecutionIdentity: SCME_BUILD_VALIDATOR_IDENTITY,
    description: 'Read-only inspection and revision verification of Cloud Run services and jobs.'
  },
  {
    capabilityId: 'gcp.artifact_registry.inspect',
    domain: 'artifact_registry',
    gcpService: 'artifactregistry.googleapis.com',
    resourceType: 'artifact_registry_repository',
    supportedOperations: ['inspect', 'list', 'verify'],
    readOnly: true,
    requiredIamPermissions: ['artifactregistry.repositories.get', 'artifactregistry.repositories.list'],
    executionAdapterId: 'gcp-adapter-artifact-registry',
    targetResourceScope: 'projects/{projectId}/locations/{region}/repositories/*',
    approvalClassification: 'ROUTINE_READ_ONLY',
    riskClassification: 'low',
    rollbackCapability: 'NOT_APPLICABLE_READ_ONLY',
    verificationProcedure: 'Verify Artifact Registry repository format, encryption metadata, and immutable digest policy.',
    requiredPreconditions: ['valid_target_project', 'valid_target_region'],
    requiredExecutionIdentity: SCME_BUILD_VALIDATOR_IDENTITY,
    description: 'Read-only inspection of Artifact Registry repositories and container image digests.'
  },
  {
    capabilityId: 'gcp.compute.inventory.inspect',
    domain: 'compute_engine',
    gcpService: 'cloudresourcemanager.googleapis.com',
    resourceType: 'project_and_service_inventory',
    supportedOperations: ['inspect', 'list', 'verify'],
    readOnly: true,
    requiredIamPermissions: [
      'resourcemanager.projects.get',
      'serviceusage.services.get',
      'serviceusage.services.list',
      'compute.regions.get'
    ],
    executionAdapterId: 'gcp-adapter-project-inventory',
    targetResourceScope: 'projects/{projectId}',
    approvalClassification: 'ROUTINE_READ_ONLY',
    riskClassification: 'low',
    rollbackCapability: 'NOT_APPLICABLE_READ_ONLY',
    verificationProcedure: 'Inspect GCP project lifecycle state, enabled APIs, and regional inventory via CRM v3 and Service Usage v1.',
    requiredPreconditions: ['valid_target_project'],
    requiredExecutionIdentity: SCME_BUILD_VALIDATOR_IDENTITY,
    description: 'Read-only inspection of GCP project metadata, enabled APIs, and Compute Engine regional inventory.'
  },
  {
    capabilityId: 'gcp.cloudsql.inspect',
    domain: 'cloud_sql',
    gcpService: 'sqladmin.googleapis.com',
    resourceType: 'cloud_sql_instance',
    supportedOperations: ['inspect', 'list', 'verify'],
    readOnly: true,
    requiredIamPermissions: ['cloudsql.instances.get', 'cloudsql.instances.list', 'cloudsql.databases.list'],
    executionAdapterId: 'gcp-adapter-cloud-sql',
    targetResourceScope: 'projects/{projectId}/instances/*',
    approvalClassification: 'ROUTINE_READ_ONLY',
    riskClassification: 'low',
    rollbackCapability: 'NOT_APPLICABLE_READ_ONLY',
    verificationProcedure: 'Inspect Cloud SQL instance state, PostgreSQL version, backup/PITR config, and SSL requirement (zero credential export).',
    requiredPreconditions: ['valid_target_project', 'standalone_school_or_approved_org_scope'],
    requiredExecutionIdentity: SCME_BUILD_VALIDATOR_IDENTITY,
    prohibitsCentralSupabaseReplacement: true,
    description: 'Read-only inspection of standalone school or approved organization Cloud SQL PostgreSQL instances.'
  },
  {
    capabilityId: 'gcp.networking.inspect',
    domain: 'vpc_and_networking',
    gcpService: 'compute.googleapis.com',
    resourceType: 'vpc_network_and_connector',
    supportedOperations: ['inspect', 'list', 'verify'],
    readOnly: true,
    requiredIamPermissions: [
      'compute.networks.get',
      'compute.subnetworks.get',
      'vpcaccess.connectors.get'
    ],
    executionAdapterId: 'gcp-adapter-networking',
    targetResourceScope: 'projects/{projectId}/global/networks/*',
    approvalClassification: 'ROUTINE_READ_ONLY',
    riskClassification: 'low',
    rollbackCapability: 'NOT_APPLICABLE_READ_ONLY',
    verificationProcedure: 'Inspect VPC network, regional subnet, and Serverless VPC Access connector status via Compute v1 & VPC Access v1.',
    requiredPreconditions: ['valid_target_project', 'valid_target_region'],
    requiredExecutionIdentity: SCME_BUILD_VALIDATOR_IDENTITY,
    description: 'Read-only inspection of VPC networks, subnets, firewall posture, and Serverless VPC Access connectors.'
  },
  {
    capabilityId: 'gcp.secret_manager.metadata.inspect',
    domain: 'secret_manager',
    gcpService: 'secretmanager.googleapis.com',
    resourceType: 'secret_metadata',
    supportedOperations: ['inspect', 'list', 'verify'],
    readOnly: true,
    requiredIamPermissions: ['secretmanager.secrets.get', 'secretmanager.secrets.list'],
    executionAdapterId: 'gcp-adapter-secret-manager-metadata',
    targetResourceScope: 'projects/{projectId}/secrets/*',
    approvalClassification: 'ROUTINE_READ_ONLY',
    riskClassification: 'medium',
    rollbackCapability: 'NOT_APPLICABLE_READ_ONLY',
    verificationProcedure: 'Inspect secret replication and label metadata ONLY via Secret Manager v1 (NEVER invokes :access).',
    requiredPreconditions: ['valid_target_project', 'scme_boundary_enforced'],
    requiredExecutionIdentity: SCME_BUILD_VALIDATOR_IDENTITY,
    scmeBoundaryProtected: true,
    description: 'Metadata-only inspection of Secret Manager resources without accessing secret payloads (SCME boundary preserved).'
  },
  {
    capabilityId: 'gcp.kms.metadata.inspect',
    domain: 'cloud_kms',
    gcpService: 'cloudkms.googleapis.com',
    resourceType: 'kms_keyring_and_cryptokey_metadata',
    supportedOperations: ['inspect', 'list', 'verify'],
    readOnly: true,
    requiredIamPermissions: ['cloudkms.keyRings.get', 'cloudkms.cryptoKeys.get', 'cloudkms.cryptoKeys.list'],
    executionAdapterId: 'gcp-adapter-kms-infrastructure',
    targetResourceScope: 'projects/{projectId}/locations/{region}/keyRings/*',
    approvalClassification: 'ROUTINE_READ_ONLY',
    riskClassification: 'medium',
    rollbackCapability: 'NOT_APPLICABLE_READ_ONLY',
    verificationProcedure: 'Inspect KMS keyRing/cryptoKey lifecycle metadata, rotation period, and protection level (NEVER decrypts or exports key material).',
    requiredPreconditions: ['valid_target_project', 'valid_target_region', 'scme_boundary_enforced'],
    requiredExecutionIdentity: SCME_BUILD_VALIDATOR_IDENTITY,
    scmeBoundaryProtected: true,
    description: 'Metadata-only inspection of Cloud KMS key rings and crypto keys without key material or encrypt/decrypt access.'
  },
  {
    capabilityId: 'gcp.storage.inspect',
    domain: 'cloud_storage',
    gcpService: 'storage.googleapis.com',
    resourceType: 'storage_bucket',
    supportedOperations: ['inspect', 'list', 'verify'],
    readOnly: true,
    requiredIamPermissions: ['storage.buckets.get', 'storage.buckets.list'],
    executionAdapterId: 'gcp-adapter-cloud-storage',
    targetResourceScope: 'projects/_/buckets/{bucketName}',
    approvalClassification: 'ROUTINE_READ_ONLY',
    riskClassification: 'low',
    rollbackCapability: 'NOT_APPLICABLE_READ_ONLY',
    verificationProcedure: 'Inspect Cloud Storage bucket location, uniform bucket-level access, public access prevention, and lifecycle rules.',
    requiredPreconditions: ['valid_target_project'],
    requiredExecutionIdentity: SCME_BUILD_VALIDATOR_IDENTITY,
    description: 'Read-only inspection of Cloud Storage buckets and security configuration.'
  },
  {
    capabilityId: 'gcp.logging.inspect',
    domain: 'cloud_logging',
    gcpService: 'logging.googleapis.com',
    resourceType: 'logging_sink_and_metric',
    supportedOperations: ['inspect', 'list', 'verify'],
    readOnly: true,
    requiredIamPermissions: ['logging.sinks.get', 'logging.sinks.list', 'logging.logMetrics.list'],
    executionAdapterId: 'gcp-adapter-logging-monitoring',
    targetResourceScope: 'projects/{projectId}/sinks/*',
    approvalClassification: 'ROUTINE_READ_ONLY',
    riskClassification: 'low',
    rollbackCapability: 'NOT_APPLICABLE_READ_ONLY',
    verificationProcedure: 'Inspect Cloud Logging sinks and log-based security metrics via Cloud Logging v2 API.',
    requiredPreconditions: ['valid_target_project'],
    requiredExecutionIdentity: SCME_BUILD_VALIDATOR_IDENTITY,
    description: 'Read-only inspection of Cloud Logging sinks and audit log routing.'
  },
  {
    capabilityId: 'gcp.monitoring.inspect',
    domain: 'cloud_monitoring',
    gcpService: 'monitoring.googleapis.com',
    resourceType: 'monitoring_alert_policy',
    supportedOperations: ['inspect', 'list', 'verify'],
    readOnly: true,
    requiredIamPermissions: ['monitoring.alertPolicies.get', 'monitoring.alertPolicies.list'],
    executionAdapterId: 'gcp-adapter-logging-monitoring',
    targetResourceScope: 'projects/{projectId}/alertPolicies/*',
    approvalClassification: 'ROUTINE_READ_ONLY',
    riskClassification: 'low',
    rollbackCapability: 'NOT_APPLICABLE_READ_ONLY',
    verificationProcedure: 'Inspect Cloud Monitoring alert policies and uptime checks via Cloud Monitoring v3 API.',
    requiredPreconditions: ['valid_target_project'],
    requiredExecutionIdentity: SCME_BUILD_VALIDATOR_IDENTITY,
    description: 'Read-only inspection of Cloud Monitoring alert policies and infrastructure health checks.'
  },

  // =========================================================================
  // AUTHORIZED & HUMAN-APPROVAL-GATED MUTATING CAPABILITIES
  // =========================================================================
  {
    capabilityId: 'gcp.cloudbuild.governed.submit',
    domain: 'cloud_build',
    gcpService: 'cloudbuild.googleapis.com',
    resourceType: 'cloud_build_run',
    supportedOperations: ['submit', 'monitor', 'verify'],
    readOnly: false,
    requiredIamPermissions: ['cloudbuild.builds.create', 'cloudbuild.triggers.run', 'cloudbuild.builds.get'],
    executionAdapterId: 'gcp-adapter-cloud-build-submission',
    targetResourceScope: 'projects/{projectId}/locations/{region}/triggers/*',
    approvalClassification: 'PIAM_AUTHORIZED_CONTROLLED',
    riskClassification: 'medium',
    rollbackCapability: 'COMPENSATING_ACTION_WITH_PIAM_APPROVAL',
    verificationProcedure: 'Verify Cloud Build acceptance, monitor build terminal state, then invoke target domain post-execution reconciliation.',
    requiredPreconditions: ['piam_authorization_valid', 'approved_cloud_build_config', 'plan_hash_bound'],
    requiredExecutionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    executionCategory: 'shared_platform_automated',
    supportsSharedPlatformAutomation: true,
    description: 'Controlled submission of CS-IIME-authorized infrastructure execution jobs to Google Cloud Build.'
  },
  {
    capabilityId: 'gcp.iam.service_account.manage',
    domain: 'iam_and_service_accounts',
    gcpService: 'iam.googleapis.com',
    resourceType: 'service_account',
    supportedOperations: ['create', 'update', 'bind_iam', 'configure_wif', 'delete'],
    readOnly: false,
    requiredIamPermissions: [
      'iam.serviceAccounts.create',
      'iam.serviceAccounts.getIamPolicy',
      'iam.serviceAccounts.setIamPolicy',
      'resourcemanager.projects.setIamPolicy'
    ],
    executionAdapterId: 'gcp-adapter-iam-inspection',
    targetResourceScope: 'projects/{projectId}/serviceAccounts/*',
    approvalClassification: 'MANDATORY_HUMAN_APPROVAL',
    riskClassification: 'critical',
    rollbackCapability: 'COMPENSATING_ACTION_WITH_PIAM_APPROVAL',
    verificationProcedure: 'Read back IAM policy etag/bindings and verify least-privilege constraints with zero owner/editor roles.',
    requiredPreconditions: [
      'piam_authorization_valid',
      'least_privilege_policy_verified',
      'cloud_build_controlled_execution',
      'recovery_strategy_declared'
    ],
    requiredExecutionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    supportsSharedPlatformAutomation: true,
    description: 'Governed service account creation, least-privilege IAM binding, or WIF configuration via Cloud Build (verified shared-platform scope eligible for governed automated PIAM with least-privilege & SoD safeguards; standalone school or unverified scope requires mandatory independent human approval).'
  },
  {
    capabilityId: 'gcp.cloudrun.service.deploy',
    domain: 'cloud_run',
    gcpService: 'run.googleapis.com',
    resourceType: 'cloud_run_service',
    supportedOperations: ['create', 'deploy', 'update', 'delete'],
    readOnly: false,
    requiredIamPermissions: ['run.services.create', 'run.services.update', 'run.services.get', 'iam.serviceAccounts.actAs'],
    executionAdapterId: 'gcp-adapter-cloud-run',
    targetResourceScope: 'projects/{projectId}/locations/{region}/services/*',
    approvalClassification: 'MANDATORY_HUMAN_APPROVAL',
    riskClassification: 'high',
    rollbackCapability: 'AUTOMATED_REVISION_ROLLBACK',
    verificationProcedure: 'Verify Cloud Run v2 ready revision, immutable digest, runtime SA binding, and traffic routing.',
    requiredPreconditions: [
      'piam_authorization_valid',
      'immutable_image_digest',
      'cloud_build_controlled_execution'
    ],
    requiredExecutionIdentity: CURRICULUM_CI_DEPLOYER_IDENTITY,
    executionCategory: 'shared_platform_automated',
    supportsSharedPlatformAutomation: true,
    description: 'Governed Cloud Run service deployment or revision update via Cloud Build (shared platform eligible for automated execution after gates; standalone dedicated services require mandatory human approval).'
  },
  {
    capabilityId: 'gcp.artifact_registry.repository.manage',
    domain: 'artifact_registry',
    gcpService: 'artifactregistry.googleapis.com',
    resourceType: 'artifact_registry_repository',
    supportedOperations: ['create', 'update'],
    readOnly: false,
    requiredIamPermissions: ['artifactregistry.repositories.create', 'artifactregistry.repositories.get'],
    executionAdapterId: 'gcp-adapter-artifact-registry',
    targetResourceScope: 'projects/{projectId}/locations/{region}/repositories/*',
    approvalClassification: 'MANDATORY_HUMAN_APPROVAL',
    riskClassification: 'medium',
    rollbackCapability: 'COMPENSATING_ACTION_WITH_PIAM_APPROVAL',
    verificationProcedure: 'Read Artifact Registry repository metadata and confirm DOCKER format and regional confinement.',
    requiredPreconditions: ['piam_authorization_valid', 'cloud_build_controlled_execution'],
    requiredExecutionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    supportsSharedPlatformAutomation: true,
    description: 'Governed creation or update of regional Artifact Registry repositories.'
  },
  {
    capabilityId: 'gcp.cloudsql.standalone_school.provision',
    domain: 'cloud_sql',
    gcpService: 'sqladmin.googleapis.com',
    resourceType: 'cloud_sql_instance',
    supportedOperations: ['create', 'update', 'decommission'],
    readOnly: false,
    requiredIamPermissions: [
      'cloudsql.instances.create',
      'cloudsql.instances.update',
      'cloudsql.instances.get',
      'cloudsql.databases.create'
    ],
    executionAdapterId: 'gcp-adapter-cloud-sql',
    targetResourceScope: 'projects/{projectId}/instances/school-*',
    approvalClassification: 'MANDATORY_HUMAN_APPROVAL',
    riskClassification: 'critical',
    rollbackCapability: 'IRREVERSIBLE_REQUIRES_BACKUP_RESTORE',
    verificationProcedure: 'Inspect Cloud SQL instance RUNNABLE state, PostgreSQL version, private IP/SSL, and PITR backup posture.',
    requiredPreconditions: [
      'piam_authorization_valid',
      'independent_human_approval',
      'standalone_school_or_approved_org_scope',
      'adopt_before_create_verified',
      'recovery_strategy_declared',
      'cloud_build_controlled_execution'
    ],
    requiredExecutionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    executionCategory: 'standalone_school',
    prohibitsCentralSupabaseReplacement: true,
    description: 'Governed Cloud SQL PostgreSQL provisioning strictly for standalone school instances or approved org projects (NEVER central Curriculum Server Supabase).'
  },
  {
    capabilityId: 'gcp.networking.vpc_connector.manage',
    domain: 'vpc_and_networking',
    gcpService: 'vpcaccess.googleapis.com',
    resourceType: 'vpc_connector',
    supportedOperations: ['create', 'update', 'delete'],
    readOnly: false,
    requiredIamPermissions: [
      'vpcaccess.connectors.create',
      'vpcaccess.connectors.get',
      'compute.networks.get',
      'compute.subnetworks.get'
    ],
    executionAdapterId: 'gcp-adapter-networking',
    targetResourceScope: 'projects/{projectId}/locations/{region}/connectors/*',
    approvalClassification: 'MANDATORY_HUMAN_APPROVAL',
    riskClassification: 'high',
    rollbackCapability: 'COMPENSATING_ACTION_WITH_PIAM_APPROVAL',
    verificationProcedure: 'Inspect VPC Access connector READY state, CIDR range, and network attachment via VPC Access v1.',
    requiredPreconditions: ['piam_authorization_valid', 'cloud_build_controlled_execution'],
    requiredExecutionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    supportsSharedPlatformAutomation: true,
    description: 'Governed Serverless VPC Access connector and subnet networking management via Cloud Build.'
  },
  {
    capabilityId: 'gcp.storage.bucket.manage',
    domain: 'cloud_storage',
    gcpService: 'storage.googleapis.com',
    resourceType: 'storage_bucket',
    supportedOperations: ['create', 'update', 'delete'],
    readOnly: false,
    requiredIamPermissions: ['storage.buckets.create', 'storage.buckets.update', 'storage.buckets.get'],
    executionAdapterId: 'gcp-adapter-cloud-storage',
    targetResourceScope: 'projects/_/buckets/*',
    approvalClassification: 'MANDATORY_HUMAN_APPROVAL',
    riskClassification: 'high',
    rollbackCapability: 'COMPENSATING_ACTION_WITH_PIAM_APPROVAL',
    verificationProcedure: 'Verify bucket location, uniform bucket-level access enabled, and enforced public access prevention.',
    requiredPreconditions: [
      'piam_authorization_valid',
      'adopt_before_create_verified',
      'cloud_build_controlled_execution'
    ],
    requiredExecutionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    supportsSharedPlatformAutomation: true,
    description: 'Governed Cloud Storage bucket creation and security configuration via Cloud Build.'
  },
  {
    capabilityId: 'gcp.secret_manager.metadata.provision',
    domain: 'secret_manager',
    gcpService: 'secretmanager.googleapis.com',
    resourceType: 'secret_metadata',
    supportedOperations: ['create', 'update'],
    readOnly: false,
    requiredIamPermissions: ['secretmanager.secrets.create', 'secretmanager.secrets.get'],
    executionAdapterId: 'gcp-adapter-secret-manager-metadata',
    targetResourceScope: 'projects/{projectId}/secrets/*',
    approvalClassification: 'MANDATORY_HUMAN_APPROVAL',
    riskClassification: 'high',
    rollbackCapability: 'COMPENSATING_ACTION_WITH_PIAM_APPROVAL',
    verificationProcedure: 'Verify secret resource container exists with approved replication labels; secret payload writes remain exclusively with SCME.',
    requiredPreconditions: [
      'piam_authorization_valid',
      'scme_boundary_enforced',
      'cloud_build_controlled_execution'
    ],
    requiredExecutionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    supportsSharedPlatformAutomation: true,
    scmeBoundaryProtected: true,
    description: 'Governed creation of empty Secret Manager container metadata only; secret values and cryptographic handling remain exclusively with SCME.'
  }
];

export class GcpInfrastructureCapabilityRegistry {
  private readonly capabilities = new Map<string, GcpInfrastructureCapability>();

  constructor(initial: readonly GcpInfrastructureCapability[] = DEFAULT_GCP_INFRASTRUCTURE_CAPABILITIES) {
    for (const cap of initial) {
      this.register(cap);
    }
  }

  register(capability: GcpInfrastructureCapability): void {
    const id = capability.capabilityId.trim();
    if (!id) {
      throw new GcpCapabilityRegistryError('UNKNOWN_CAPABILITY', 'capabilityId must be non-empty.', 400);
    }
    if (this.capabilities.has(id)) {
      throw new GcpCapabilityRegistryError(
        'DUPLICATE_CAPABILITY_ID',
        `Capability '${id}' is already registered.`,
        409
      );
    }
    this.capabilities.set(id, capability);
  }

  get(capabilityId: string): GcpInfrastructureCapability | undefined {
    return this.capabilities.get((capabilityId || '').trim());
  }

  require(capabilityId: string): GcpInfrastructureCapability {
    const cap = this.get(capabilityId);
    if (!cap) {
      throw new GcpCapabilityRegistryError(
        'UNKNOWN_CAPABILITY',
        `Unknown or unregistered GCP infrastructure capability '${capabilityId || 'UNSET'}'. Fail-closed rejection enforced.`,
        400
      );
    }
    return cap;
  }

  list(): GcpInfrastructureCapability[] {
    return [...this.capabilities.values()];
  }

  listByDomain(domain: GcpInfrastructureDomain): GcpInfrastructureCapability[] {
    return this.list().filter((c) => c.domain === domain);
  }

  getCoveredDomains(): GcpInfrastructureDomain[] {
    return [...new Set(this.list().map((c) => c.domain))];
  }

  validateOperationAllowed(input: {
    readonly capabilityId: string;
    readonly operation: GcpCapabilityOperation | string;
    readonly targetResource: string;
    readonly standaloneSchoolScope?: boolean;
    readonly centralPlatformDatabaseTarget?: boolean;
    readonly requestedSecretPayloadAccess?: boolean;
  }): GcpInfrastructureCapability {
    const cap = this.require(input.capabilityId);
    const op = (input.operation || '').trim().toLowerCase() as GcpCapabilityOperation;

    if (!cap.supportedOperations.includes(op)) {
      throw new GcpCapabilityRegistryError(
        'UNSUPPORTED_CAPABILITY_OPERATION',
        `Operation '${input.operation}' is not supported by capability '${cap.capabilityId}'. Allowed: ${cap.supportedOperations.join(', ')}.`,
        403
      );
    }

    if (cap.prohibitsCentralSupabaseReplacement && !cap.readOnly) {
      const targetLower = (input.targetResource || '').toLowerCase();
      if (
        input.centralPlatformDatabaseTarget === true ||
        /central-curriculum|curriculum-server-central|supabase-replacement/i.test(targetLower) ||
        input.standaloneSchoolScope === false
      ) {
        throw new GcpCapabilityRegistryError(
          'CENTRAL_SUPABASE_PROTECTION_VIOLATION',
          `Capability '${cap.capabilityId}' cannot replace or migrate the central Curriculum Server Supabase PostgreSQL database. Cloud SQL provisioning is strictly limited to standalone school instances or explicitly approved organization projects.`,
          403
        );
      }
    }

    if (cap.scmeBoundaryProtected && input.requestedSecretPayloadAccess) {
      throw new GcpCapabilityRegistryError(
        'SCME_BOUNDARY_VIOLATION',
        `Capability '${cap.capabilityId}' is strictly metadata-only. Raw secret values and KMS cryptographic key material remain exclusively governed by SCME.`,
        403
      );
    }

    return cap;
  }

  resolveRequiredIamPermissions(capabilityId: string): readonly string[] {
    return this.require(capabilityId).requiredIamPermissions;
  }

  evaluateApprovalPolicy(
    capabilityId: string,
    operation: GcpCapabilityOperation | string,
    scope?: {
      readonly architectureClassification?: 'shared_platform' | 'standalone_level_1' | 'standalone_level_2';
      readonly cloudRunIsolation?: 'shared' | 'dedicated';
      readonly databaseIsolation?: 'central_supabase' | 'shared_cloudsql' | 'dedicated_cloudsql';
      readonly ownershipScope?: 'shared_platform' | 'tenant_dedicated';
      readonly targetResource?: string;
      readonly destructive?: boolean;
      readonly privilegedIamModification?: boolean;
      readonly recoveryStrategy?: string | null;
      readonly verifiedOwnership?: AuthoritativeOwnershipVerificationResult | null;
      readonly requireHumanApprovalOverride?: boolean;
    }
  ): {
    readonly authoritativeScope: 'read_only' | 'shared_platform' | 'standalone_school' | 'unspecified_fail_closed';
    readonly requiresHumanApproval: boolean;
    readonly authorizationMode: 'read_only' | 'automated_piam' | 'human_approval_piam';
    readonly scopeSpoofDetected: boolean;
    readonly deniedOrFailClosed: boolean;
    readonly requiresRecoveryStrategy: boolean;
    readonly requiredSafeguards: readonly string[];
    readonly reason: string;
  } {
    const cap = this.require(capabilityId);
    const op = (operation || '').trim().toLowerCase() as GcpCapabilityOperation;

    // 1. Read-only inspection requires no human approval
    if (cap.readOnly && ['inspect', 'list', 'verify', 'monitor'].includes(op)) {
      return {
        authoritativeScope: 'read_only',
        requiresHumanApproval: false,
        authorizationMode: 'read_only',
        scopeSpoofDetected: false,
        deniedOrFailClosed: false,
        requiresRecoveryStrategy: false,
        requiredSafeguards: ['authenticated_principal'],
        reason: 'Read-only inspection capability.'
      };
    }

    const isDestructive = Boolean(
      scope?.destructive === true || op === 'delete' || op === 'decommission'
    );
    const isPrivilegedIamOrWif = Boolean(
      scope?.privilegedIamModification === true ||
      op === 'bind_iam' ||
      op === 'configure_wif' ||
      cap.domain === 'iam_and_service_accounts'
    );

    // 2. Establish authoritative ownership scope FIRST.
    //    Verified control-plane / GCP metadata ALWAYS supersedes string heuristics.
    const verified = scope?.verifiedOwnership ?? null;
    let resolvedScope: 'shared_platform' | 'standalone_school' | 'unspecified_fail_closed' =
      'unspecified_fail_closed';
    let scopeSpoofDetected = false;
    let ownershipFailClosedReason: string | null = null;

    if (verified) {
      scopeSpoofDetected = verified.scopeSpoofDetected;
      if (verified.scopeSpoofDetected) {
        resolvedScope = 'standalone_school';
        ownershipFailClosedReason =
          verified.reasons.join(' | ') ||
          'Caller-declared shared_platform rejected by authoritative ownership verification.';
      } else if (
        !verified.verified ||
        verified.ownershipConflict ||
        verified.authoritativeScope === 'unspecified_fail_closed'
      ) {
        resolvedScope = 'unspecified_fail_closed';
        ownershipFailClosedReason =
          verified.reasons.join(' | ') ||
          'Authoritative ownership verification failed closed (unresolved or conflicting ownership).';
      } else if (
        verified.authoritativeScope === 'standalone_school' ||
        cap.executionCategory === 'standalone_school'
      ) {
        resolvedScope = 'standalone_school';
      } else {
        resolvedScope = 'shared_platform';
      }
    } else {
      // Fallback when caller has not yet attached a ledger/GCP verification result:
      // never blindly trust caller-declared shared_platform against standalone hints.
      const targetLower = (scope?.targetResource || '').trim().toLowerCase();
      const secondaryResourceLooksStandalone =
        /(?:^|[/:_-])(school|standalone|tenant)[-_][a-z0-9]/i.test(targetLower) ||
        targetLower.startsWith('school-') ||
        targetLower.startsWith('tenant-');

      const isolationIndicatesStandalone = Boolean(
        scope?.architectureClassification === 'standalone_level_1' ||
        scope?.architectureClassification === 'standalone_level_2' ||
        scope?.cloudRunIsolation === 'dedicated' ||
        scope?.databaseIsolation === 'dedicated_cloudsql' ||
        scope?.databaseIsolation === 'shared_cloudsql' ||
        scope?.ownershipScope === 'tenant_dedicated' ||
        cap.executionCategory === 'standalone_school'
      );

      const callerClaimedSharedPlatform = Boolean(
        scope?.architectureClassification === 'shared_platform' ||
        scope?.ownershipScope === 'shared_platform'
      );

      scopeSpoofDetected =
        callerClaimedSharedPlatform &&
        (isolationIndicatesStandalone || secondaryResourceLooksStandalone);

      if (isolationIndicatesStandalone || secondaryResourceLooksStandalone) {
        resolvedScope = 'standalone_school';
      } else if (
        scope?.architectureClassification === 'shared_platform' &&
        scope?.cloudRunIsolation === 'shared' &&
        scope?.databaseIsolation === 'central_supabase'
      ) {
        resolvedScope = 'shared_platform';
      } else {
        resolvedScope = 'unspecified_fail_closed';
      }
    }

    // 3. Standalone school-instance infrastructure is the explicit mandatory human-approval exception
    if (resolvedScope === 'standalone_school') {
      return {
        authoritativeScope: 'standalone_school',
        requiresHumanApproval: true,
        authorizationMode: 'human_approval_piam',
        scopeSpoofDetected,
        deniedOrFailClosed: scopeSpoofDetected,
        requiresRecoveryStrategy: isDestructive || isPrivilegedIamOrWif,
        requiredSafeguards: [
          'mandatory_independent_human_approval',
          'separation_of_duties',
          'single_use_piam_approval',
          'governed_cloud_build_pipeline',
          ...(isDestructive || isPrivilegedIamOrWif ? ['declared_recovery_strategy'] : []),
          'audit_evidence'
        ],
        reason: scopeSpoofDetected
          ? (ownershipFailClosedReason ??
            'Caller-declared shared_platform rejected: authoritative ownership or isolation metadata indicates standalone school infrastructure.')
          : 'Standalone school-instance infrastructure requires mandatory independent human approval and single-use PIAM verification.'
      };
    }

    // 4. Unknown, unresolved, or conflicting ownership ALWAYS fails closed
    if (resolvedScope === 'unspecified_fail_closed') {
      return {
        authoritativeScope: 'unspecified_fail_closed',
        requiresHumanApproval: true,
        authorizationMode: 'human_approval_piam',
        scopeSpoofDetected,
        deniedOrFailClosed: true,
        requiresRecoveryStrategy: isDestructive || isPrivilegedIamOrWif,
        requiredSafeguards: [
          'authoritative_ownership_resolution_required',
          'mandatory_independent_human_approval',
          'audit_evidence'
        ],
        reason:
          ownershipFailClosedReason ??
          'Ownership scope was not authoritatively verified as shared_platform; failing closed.'
      };
    }

    // 5. Authoritatively verified SHARED-PLATFORM operations (scope-first, capability-aware)
    //    Eligible shared-platform operations — including governed privileged, IAM/WIF, and
    //    destructive operations with mandatory recovery/compensation strategy — execute via
    //    governed Cloud Build + independent automated PIAM without blanket human approval.
    const capabilitySupportsSharedAutomation =
      cap.supportsSharedPlatformAutomation === true ||
      cap.approvalClassification === 'PIAM_AUTHORIZED_CONTROLLED';

    const safeguards: string[] = [
      'authoritative_shared_platform_ownership_verified',
      'independent_automated_piam',
      'governed_cloud_build_pipeline',
      'immutable_source_provenance',
      'audit_evidence'
    ];
    if (isPrivilegedIamOrWif) {
      safeguards.push('least_privilege_iam_policy', 'separation_of_duties');
    }
    if (isDestructive) {
      safeguards.push('declared_recovery_strategy');
    }

    // Destructive shared-platform operations MUST declare a compensating/recovery strategy; fail closed if missing.
    if (isDestructive && !(scope?.recoveryStrategy ?? '').trim()) {
      return {
        authoritativeScope: 'shared_platform',
        requiresHumanApproval: true,
        authorizationMode: 'human_approval_piam',
        scopeSpoofDetected: false,
        deniedOrFailClosed: true,
        requiresRecoveryStrategy: true,
        requiredSafeguards: safeguards,
        reason:
          'RECOVERY_STRATEGY_REQUIRED: Destructive shared-platform operation cannot execute without a declared recovery/compensation strategy and independent PIAM authorization.'
      };
    }

    if (scope?.requireHumanApprovalOverride === true) {
      return {
        authoritativeScope: 'shared_platform',
        requiresHumanApproval: true,
        authorizationMode: 'human_approval_piam',
        scopeSpoofDetected: false,
        deniedOrFailClosed: false,
        requiresRecoveryStrategy: isDestructive || isPrivilegedIamOrWif,
        requiredSafeguards: [...safeguards, 'explicit_human_approval_policy_override'],
        reason:
          'Explicit risk-policy override requested independent human approval for this shared-platform operation.'
      };
    }

    if (capabilitySupportsSharedAutomation) {
      return {
        authoritativeScope: 'shared_platform',
        requiresHumanApproval: false,
        authorizationMode: 'automated_piam',
        scopeSpoofDetected: false,
        deniedOrFailClosed: false,
        requiresRecoveryStrategy: isDestructive || isPrivilegedIamOrWif,
        requiredSafeguards: safeguards,
        reason: isDestructive
          ? 'Authoritatively verified shared-platform destructive operation with declared recovery strategy eligible for governed Cloud Build + independent automated PIAM.'
          : isPrivilegedIamOrWif
            ? 'Authoritatively verified shared-platform privileged IAM/WIF operation eligible for governed Cloud Build + independent automated PIAM with least-privilege and SoD safeguards.'
            : 'Authoritatively verified shared-platform capability eligible for governed Cloud Build + independent automated PIAM execution.'
      };
    }

    // Capability is not marked eligible for shared-platform automation -> fail closed
    return {
      authoritativeScope: 'shared_platform',
      requiresHumanApproval: true,
      authorizationMode: 'human_approval_piam',
      scopeSpoofDetected: false,
      deniedOrFailClosed: true,
      requiresRecoveryStrategy: isDestructive || isPrivilegedIamOrWif,
      requiredSafeguards: [...safeguards, 'mandatory_independent_human_approval'],
      reason: `Capability '${cap.capabilityId}' is not eligible for automated shared-platform execution; failing closed to mandatory independent human approval.`
    };
  }

  requiresHumanApproval(
    capabilityId: string,
    operation: GcpCapabilityOperation | string,
    scope?: {
      readonly architectureClassification?: 'shared_platform' | 'standalone_level_1' | 'standalone_level_2';
      readonly cloudRunIsolation?: 'shared' | 'dedicated';
      readonly databaseIsolation?: 'central_supabase' | 'shared_cloudsql' | 'dedicated_cloudsql';
      readonly ownershipScope?: 'shared_platform' | 'tenant_dedicated';
      readonly targetResource?: string;
      readonly destructive?: boolean;
      readonly privilegedIamModification?: boolean;
      readonly recoveryStrategy?: string | null;
      readonly verifiedOwnership?: AuthoritativeOwnershipVerificationResult | null;
      readonly requireHumanApprovalOverride?: boolean;
    }
  ): boolean {
    return this.evaluateApprovalPolicy(capabilityId, operation, scope).requiresHumanApproval;
  }
}

export const defaultGcpCapabilityRegistry = new GcpInfrastructureCapabilityRegistry();
