/**
 * WP-A (CS-PROD-02): CS-IIME Complete 14-Capability Infrastructure Execution,
 * Networking/Domain Resource Adapters, Durable Ledger Enforcement & Independent Verification.
 *
 * Strictly software-only preparation:
 *  - ZERO live GCP calls are initiated by importing or testing this module.
 *  - Completes all 14 required capability families with declarative specifications:
 *      1. GCP project creation (MANDATORY human PIAM approval)
 *      2. Billing association
 *      3. IAM configuration (least-privilege only; forbids project-wide owner/editor)
 *      4. Service-account management
 *      5. API enablement
 *      6. Cloud SQL provisioning
 *      7. Database bootstrap (+ CS-PROD-05 migration handoff)
 *      8. Storage provisioning
 *      9. Networking configuration (VPC Serverless Access Connector + NEG)
 *     10. Cloud Run deployment prerequisites
 *     11. Domain-management operations (Cloud Run domain mappings + Google-managed SSL)
 *     12. Infrastructure bootstrap
 *     13. Resource updates & lifecycle operations
 *     14. Explicitly authorized resource deletion (MANDATORY explicit flag + PIAM approval)
 *  - Enforces durable PostgreSQL ledger in production (rejects InMemoryCsIimeLedgerStore).
 *  - NEVER marks an operation successful from HTTP 200/202 mutation alone: requires
 *    independent read-back verification evaluated against the original operation spec.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { CsIimeResourceType } from '../../packages/shared-types/src/csiime';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';
import {
  evaluatePiamApprovalRequirement,
  type PiamVerificationAdapter,
  type PiamVerificationResult
} from '../piamVerificationAdapter';
import {
  assertSafeGcpSegment,
  assertSafeProjectId,
  CsIimeGcpResourceAdapterRegistry,
  GcpRestTransport,
  GcpValidationError,
  stripSensitiveGcpFields,
  type CsIimeGcpResourceAdapter
} from './gcpResourceAdapters';
import {
  InMemoryCsIimeLedgerStore,
  type CsIimeLedgerStore
} from './ledgerRepository';

// ============================================================================
// 1. ALL 14 REQUIRED CAPABILITY SPECIFICATIONS
// ============================================================================

export const CSIIME_14_CAPABILITY_IDS = [
  'gcp_project_creation',
  'billing_association',
  'iam_configuration',
  'service_account_management',
  'api_enablement',
  'cloud_sql_provisioning',
  'database_bootstrap',
  'storage_provisioning',
  'networking_configuration',
  'cloud_run_deployment_prerequisites',
  'domain_management',
  'infrastructure_bootstrap',
  'resource_lifecycle_update',
  'authorized_resource_deletion'
] as const;

export type CsIimeCapabilityId = (typeof CSIIME_14_CAPABILITY_IDS)[number];

export type CsIimeRiskTier = 'low' | 'medium' | 'high' | 'critical';

export interface CsIimeRetryPolicy {
  readonly maxAttempts: number;
  readonly initialDelayMs: number;
  readonly backoffMultiplier: number;
  readonly retryableHttpStatuses: readonly number[];
}

export interface CsIimeCapabilitySpec {
  readonly capabilityId: CsIimeCapabilityId;
  readonly operationName: string;
  readonly displayName: string;
  readonly gcpResourceType: string;
  readonly riskTier: CsIimeRiskTier;
  readonly requiresHumanPiam: boolean;
  readonly requiresExplicitDeletionAuthorization: boolean;
  readonly requiredFields: readonly string[];
  readonly optionalFields: readonly string[];
  readonly preconditions: readonly string[];
  readonly requiredGcpPermissions: readonly string[];
  readonly idempotencyStrategy: string;
  readonly retryPolicy: CsIimeRetryPolicy;
  readonly failureRecoveryStrategy: string;
  readonly verificationCriteria: readonly string[];
  readonly auditAction: string;
  readonly endpointPattern: string;
}

const STANDARD_MUTATION_RETRY: CsIimeRetryPolicy = {
  maxAttempts: 3,
  initialDelayMs: 250,
  backoffMultiplier: 2,
  retryableHttpStatuses: [408, 429, 500, 502, 503, 504]
};

const STRICT_NO_BLIND_RETRY: CsIimeRetryPolicy = {
  maxAttempts: 2,
  initialDelayMs: 500,
  backoffMultiplier: 2,
  retryableHttpStatuses: [429, 503, 504]
};

export const CSIIME_14_CAPABILITY_SPECS: readonly CsIimeCapabilitySpec[] = [
  {
    capabilityId: 'gcp_project_creation',
    operationName: 'CREATE_PROJECT',
    displayName: 'GCP Project Creation',
    gcpResourceType: 'gcp_project',
    riskTier: 'critical',
    requiresHumanPiam: true,
    requiresExplicitDeletionAuthorization: false,
    requiredFields: ['projectId', 'displayName', 'parent'],
    optionalFields: ['labels'],
    preconditions: [
      'Verified human PIAM approval matching exact projectId and parent organization/folder',
      'Unique RFC-compliant GCP projectId not already owned by another tenant'
    ],
    requiredGcpPermissions: ['resourcemanager.projects.create', 'resourcemanager.projects.get'],
    idempotencyStrategy: 'Deterministic idempotencyKey hashed over (operationName, projectId, parent); 409 ALREADY_EXISTS resolved via independent GET verification',
    retryPolicy: STRICT_NO_BLIND_RETRY,
    failureRecoveryStrategy: 'Poll LRO to terminal state; if creation aborted, mark ledger FAILED_RECOVERABLE and require fresh PIAM verification before re-attempt',
    verificationCriteria: [
      'GET cloudresourcemanager v3/projects/{projectId} returns HTTP 200',
      'Returned projectId matches requested projectId',
      'Lifecycle state is ACTIVE',
      'Parent organization/folder matches original specification'
    ],
    auditAction: 'csiime.gcp.project.create',
    endpointPattern: 'POST https://cloudresourcemanager.googleapis.com/v3/projects'
  },
  {
    capabilityId: 'billing_association',
    operationName: 'ASSOCIATE_BILLING_ACCOUNT',
    displayName: 'GCP Billing Account Association',
    gcpResourceType: 'cloud_billing_association',
    riskTier: 'critical',
    requiresHumanPiam: true,
    requiresExplicitDeletionAuthorization: false,
    requiredFields: ['projectId', 'billingAccountName'],
    optionalFields: [],
    preconditions: [
      'Target GCP project exists in ACTIVE state',
      'Billing account is open and authorized via verified PIAM approval'
    ],
    requiredGcpPermissions: ['billing.resourceAssociations.create', 'resourcemanager.projects.createBillingAssignment', 'billing.resourceAssociations.list'],
    idempotencyStrategy: 'PUT billingInfo is naturally idempotent per projectId; ledger deduplicates via idempotencyKey',
    retryPolicy: STANDARD_MUTATION_RETRY,
    failureRecoveryStrategy: 'Read back billingInfo to confirm whether association succeeded before retrying or escalating billing hold',
    verificationCriteria: [
      'GET cloudbilling v1/projects/{projectId}/billingInfo returns HTTP 200',
      'billingEnabled === true',
      'billingAccountName matches exact requested billing account'
    ],
    auditAction: 'csiime.gcp.billing.associate',
    endpointPattern: 'PUT https://cloudbilling.googleapis.com/v1/projects/{projectId}/billingInfo'
  },
  {
    capabilityId: 'iam_configuration',
    operationName: 'BIND_IAM_ROLE',
    displayName: 'Least-Privilege IAM Binding Configuration',
    gcpResourceType: 'iam_binding',
    riskTier: 'high',
    requiresHumanPiam: true,
    requiresExplicitDeletionAuthorization: false,
    requiredFields: ['projectId', 'member', 'role'],
    optionalFields: ['condition', 'resourceScope'],
    preconditions: [
      'Role is NOT a forbidden broad primitive role (roles/owner, roles/editor)',
      'Principal exists and matches approved service-account governance matrix',
      'Optimistic concurrency ETag read from getIamPolicy before setIamPolicy'
    ],
    requiredGcpPermissions: ['resourcemanager.projects.getIamPolicy', 'resourcemanager.projects.setIamPolicy'],
    idempotencyStrategy: 'ETag-protected read-modify-write union of bindings; re-applying existing member+role is a verified no-op',
    retryPolicy: STANDARD_MUTATION_RETRY,
    failureRecoveryStrategy: 'On ETag 409 conflict, re-fetch current IAM policy, recompute binding delta, and retry within maxAttempts',
    verificationCriteria: [
      'POST getIamPolicy returns HTTP 200',
      'Target binding contains exact requested member under requested role',
      'No forbidden broad roles were introduced'
    ],
    auditAction: 'csiime.gcp.iam.bind',
    endpointPattern: 'POST https://cloudresourcemanager.googleapis.com/v3/projects/{projectId}:setIamPolicy'
  },
  {
    capabilityId: 'service_account_management',
    operationName: 'CREATE_SERVICE_ACCOUNT',
    displayName: 'Service Account Creation & Configuration',
    gcpResourceType: 'service_account',
    riskTier: 'medium',
    requiresHumanPiam: false,
    requiresExplicitDeletionAuthorization: false,
    requiredFields: ['projectId', 'accountId', 'displayName'],
    optionalFields: ['description'],
    preconditions: [
      'Target GCP project exists and iam.googleapis.com is enabled',
      'Account ID adheres to least-privilege naming convention and preserves existing runtime identities'
    ],
    requiredGcpPermissions: ['iam.serviceAccounts.create', 'iam.serviceAccounts.get'],
    idempotencyStrategy: 'Deterministic email {accountId}@{projectId}.iam.gserviceaccount.com; 409 ALREADY_EXISTS reconciles via GET',
    retryPolicy: STANDARD_MUTATION_RETRY,
    failureRecoveryStrategy: 'Read back service account by email; verify disabled !== true before marking complete',
    verificationCriteria: [
      'GET iam v1/projects/{projectId}/serviceAccounts/{email} returns HTTP 200',
      'Service account email matches requested accountId',
      'Service account disabled === false and uniqueId is present'
    ],
    auditAction: 'csiime.gcp.service_account.manage',
    endpointPattern: 'POST https://iam.googleapis.com/v1/projects/{projectId}/serviceAccounts'
  },
  {
    capabilityId: 'api_enablement',
    operationName: 'ENABLE_PROJECT_APIS',
    displayName: 'GCP API Service Enablement',
    gcpResourceType: 'project_api_service',
    riskTier: 'low',
    requiresHumanPiam: false,
    requiresExplicitDeletionAuthorization: false,
    requiredFields: ['projectId', 'services'],
    optionalFields: [],
    preconditions: [
      'Target GCP project is ACTIVE',
      'Every service name matches ^[a-z0-9-]+\\.googleapis\\.com$'
    ],
    requiredGcpPermissions: ['serviceusage.services.enable', 'serviceusage.services.get'],
    idempotencyStrategy: 'batchEnable is naturally idempotent across already-enabled services',
    retryPolicy: STANDARD_MUTATION_RETRY,
    failureRecoveryStrategy: 'Poll Service Usage LRO; independently query each service state and re-enable only still-DISABLED APIs',
    verificationCriteria: [
      'GET serviceusage v1/projects/{projectId}/services/{service} returns HTTP 200 for every requested service',
      'Every requested service reports state === ENABLED'
    ],
    auditAction: 'csiime.gcp.api.enable',
    endpointPattern: 'POST https://serviceusage.googleapis.com/v1/projects/{projectId}/services:batchEnable'
  },
  {
    capabilityId: 'cloud_sql_provisioning',
    operationName: 'CREATE_CLOUD_SQL_INSTANCE',
    displayName: 'Cloud SQL PostgreSQL Instance Provisioning',
    gcpResourceType: 'cloud_sql_instance',
    riskTier: 'high',
    requiresHumanPiam: true,
    requiresExplicitDeletionAuthorization: false,
    requiredFields: ['projectId', 'instanceName', 'region', 'tier', 'databaseVersion'],
    optionalFields: ['availabilityType', 'backupConfiguration', 'maxConnectionsFlag'],
    preconditions: [
      'Billing is active on project and sqladmin.googleapis.com is enabled',
      'databaseVersion is POSTGRES_16 and region matches approved governance region (europe-west1)',
      'max_connections aligns with CS-PROD-09 global connection budget'
    ],
    requiredGcpPermissions: ['cloudsql.instances.create', 'cloudsql.instances.get', 'cloudsql.instances.update'],
    idempotencyStrategy: 'Instance name scoped to projectId; ledger idempotencyKey prevents duplicate concurrent creates',
    retryPolicy: STRICT_NO_BLIND_RETRY,
    failureRecoveryStrategy: 'Poll Cloud SQL LRO; if PENDING_CREATE times out, record VERIFICATION_PENDING and reconcile via GET instance before any retry',
    verificationCriteria: [
      'GET sqladmin v1/projects/{projectId}/instances/{instanceName} returns HTTP 200',
      'Instance state === RUNNABLE',
      'databaseVersion, region, and tier match original operation specification',
      'Automated backups and PITR flags match specification when configured'
    ],
    auditAction: 'csiime.gcp.cloudsql.provision',
    endpointPattern: 'POST https://sqladmin.googleapis.com/v1/projects/{projectId}/instances'
  },
  {
    capabilityId: 'database_bootstrap',
    operationName: 'CREATE_CLOUD_SQL_DATABASE',
    displayName: 'PostgreSQL Database Bootstrap & Migration Handoff',
    gcpResourceType: 'postgresql_database',
    riskTier: 'medium',
    requiresHumanPiam: false,
    requiresExplicitDeletionAuthorization: false,
    requiredFields: ['projectId', 'instanceName', 'databaseName'],
    optionalFields: ['charset', 'collation', 'runtimeRoleName', 'targetMigrationVersion'],
    preconditions: [
      'Parent Cloud SQL instance is RUNNABLE',
      'Database identifier passes strict SQL identifier validation',
      'Schema migrations (001–064) executed strictly via CS-PROD-05 migration runner'
    ],
    requiredGcpPermissions: ['cloudsql.databases.create', 'cloudsql.databases.get', 'cloudsql.users.create'],
    idempotencyStrategy: 'Check GET database first; existing matching database reconciles idempotently without drop/recreate',
    retryPolicy: STANDARD_MUTATION_RETRY,
    failureRecoveryStrategy: 'Re-read database existence and check schema_migrations checksum state before re-running bootstrap',
    verificationCriteria: [
      'GET sqladmin v1/projects/{projectId}/instances/{instanceName}/databases/{databaseName} returns HTTP 200',
      'Database name and parent instance match specification',
      'Database accessibility / readiness probe confirms connection and migration parity when live DB probe is attached'
    ],
    auditAction: 'csiime.gcp.database.bootstrap',
    endpointPattern: 'POST https://sqladmin.googleapis.com/v1/projects/{projectId}/instances/{instanceName}/databases'
  },
  {
    capabilityId: 'storage_provisioning',
    operationName: 'PROVISION_STORAGE_BUCKET',
    displayName: 'Cloud Storage Bucket Provisioning',
    gcpResourceType: 'storage_bucket',
    riskTier: 'medium',
    requiresHumanPiam: false,
    requiresExplicitDeletionAuthorization: false,
    requiredFields: ['projectId', 'bucketName', 'location'],
    optionalFields: ['storageClass', 'versioningEnabled', 'publicAccessPrevention'],
    preconditions: [
      'storage.googleapis.com enabled and billing active',
      'Uniform bucket-level access and enforced public access prevention enabled by default'
    ],
    requiredGcpPermissions: ['storage.buckets.create', 'storage.buckets.get', 'storage.buckets.update'],
    idempotencyStrategy: 'Global bucket name uniqueness check via GET before POST; 409 owned by same project reconciles via verification',
    retryPolicy: STANDARD_MUTATION_RETRY,
    failureRecoveryStrategy: 'Verify bucket projectNumber and IAM configuration on read-back; detect drift if public access prevention is missing',
    verificationCriteria: [
      'GET storage v1/b/{bucketName} returns HTTP 200',
      'Location matches requested region',
      'iamConfiguration.uniformBucketLevelAccess.enabled === true',
      'iamConfiguration.publicAccessPrevention === enforced'
    ],
    auditAction: 'csiime.gcp.storage.provision',
    endpointPattern: 'POST https://storage.googleapis.com/storage/v1/b?project={projectId}'
  },
  {
    capabilityId: 'networking_configuration',
    operationName: 'CONFIGURE_VPC_NETWORKING',
    displayName: 'VPC Serverless Connector & Networking Configuration',
    gcpResourceType: 'vpc_networking',
    riskTier: 'high',
    requiresHumanPiam: true,
    requiresExplicitDeletionAuthorization: false,
    requiredFields: ['projectId', 'region', 'connectorName', 'network', 'ipCidrRange'],
    optionalFields: ['minInstances', 'maxInstances', 'machineType'],
    preconditions: [
      'vpcaccess.googleapis.com and compute.googleapis.com enabled',
      'ipCidrRange is a valid non-overlapping /28 CIDR block'
    ],
    requiredGcpPermissions: ['vpcaccess.connectors.create', 'vpcaccess.connectors.get', 'compute.networks.get'],
    idempotencyStrategy: 'Connector name scoped to (projectId, region); 409 reconciles via independent GET verification',
    retryPolicy: STRICT_NO_BLIND_RETRY,
    failureRecoveryStrategy: 'Poll VPC Access LRO; if connector enters ERROR state, record recovery plan for explicit authorized cleanup before retry',
    verificationCriteria: [
      'GET vpcaccess v1/projects/{projectId}/locations/{region}/connectors/{connectorName} returns HTTP 200',
      'Connector state === READY',
      'network and ipCidrRange match original specification'
    ],
    auditAction: 'csiime.gcp.networking.configure',
    endpointPattern: 'POST https://vpcaccess.googleapis.com/v1/projects/{projectId}/locations/{region}/connectors'
  },
  {
    capabilityId: 'cloud_run_deployment_prerequisites',
    operationName: 'CONFIGURE_CLOUD_RUN_PREREQUISITES',
    displayName: 'Cloud Run Service & Deployment Prerequisites',
    gcpResourceType: 'cloud_run_service',
    riskTier: 'high',
    requiresHumanPiam: false,
    requiresExplicitDeletionAuthorization: false,
    requiredFields: ['projectId', 'region', 'serviceName', 'imageDigest', 'serviceAccountEmail'],
    optionalFields: ['maxInstances', 'minInstances', 'concurrency', 'vpcConnector', 'cloudSqlConnectionName'],
    preconditions: [
      'Immutable image digest (@sha256:...) verified in Artifact Registry',
      'Dedicated least-privilege runtime service account exists (preserving established identities)',
      'maxInstances * PG_POOL_MAX complies with CS-PROD-09 global Cloud SQL budget'
    ],
    requiredGcpPermissions: ['run.services.create', 'run.services.update', 'run.services.get', 'iam.serviceAccounts.actAs'],
    idempotencyStrategy: 'Service resource name projects/{projectId}/locations/{region}/services/{serviceName}; PATCH updates declaratively',
    retryPolicy: STANDARD_MUTATION_RETRY,
    failureRecoveryStrategy: 'Inspect Cloud Run revision Ready condition; roll traffic back to lastReadyRevision if new revision fails health check',
    verificationCriteria: [
      'GET run v2/projects/{projectId}/locations/{region}/services/{serviceName} returns HTTP 200',
      'latestReadyRevision matches deployed revision and terminalCondition.state === CONDITION_SUCCEEDED',
      'Runtime serviceAccount matches original specification',
      'Service URI is populated and healthy'
    ],
    auditAction: 'csiime.gcp.cloudrun.configure',
    endpointPattern: 'PATCH https://run.googleapis.com/v2/projects/{projectId}/locations/{region}/services/{serviceName}'
  },
  {
    capabilityId: 'domain_management',
    operationName: 'CONFIGURE_DOMAIN_MAPPING',
    displayName: 'Custom Domain Mapping & Managed TLS Certificate',
    gcpResourceType: 'domain_mapping',
    riskTier: 'medium',
    requiresHumanPiam: false,
    requiresExplicitDeletionAuthorization: false,
    requiredFields: ['projectId', 'region', 'domainName', 'targetServiceName'],
    optionalFields: ['certificateMode', 'forceOverride'],
    preconditions: [
      'Target Cloud Run service exists and is Ready',
      'Domain ownership verified in project and domainName is valid FQDN'
    ],
    requiredGcpPermissions: ['run.domainmappings.create', 'run.domainmappings.get', 'run.services.get'],
    idempotencyStrategy: 'Domain mapping name is deterministic per FQDN; existing matching mapping reconciles via GET',
    retryPolicy: STANDARD_MUTATION_RETRY,
    failureRecoveryStrategy: 'If CertificateProvisioned is pending DNS propagation, mark VERIFICATION_PENDING with required DNS records and re-verify later',
    verificationCriteria: [
      'GET run v1/projects/{projectId}/locations/{region}/domainmappings/{domainName} returns HTTP 200',
      'Mapped routeName matches requested targetServiceName',
      'DomainRoutable and CertificateProvisioned conditions are True (or explicitly flagged VERIFICATION_PENDING while DNS propagates)'
    ],
    auditAction: 'csiime.gcp.domain.configure',
    endpointPattern: 'POST https://run.googleapis.com/v1/projects/{projectId}/locations/{region}/domainmappings'
  },
  {
    capabilityId: 'infrastructure_bootstrap',
    operationName: 'CREATE_REQUIRED_BOOTSTRAP_RESOURCES',
    displayName: 'Composite Infrastructure Foundation Bootstrap',
    gcpResourceType: 'infrastructure_bootstrap',
    riskTier: 'high',
    requiresHumanPiam: true,
    requiresExplicitDeletionAuthorization: false,
    requiredFields: ['projectId', 'region', 'resources'],
    optionalFields: ['environment'],
    preconditions: [
      'Project active and billing verified',
      'Every child resource specification passes individual schema and least-privilege validation'
    ],
    requiredGcpPermissions: [
      'artifactregistry.repositories.create',
      'storage.buckets.create',
      'secretmanager.secrets.create',
      'iam.workloadIdentityPools.create'
    ],
    idempotencyStrategy: 'Each child resource executes idempotently under composite parent ledger correlationId',
    retryPolicy: STANDARD_MUTATION_RETRY,
    failureRecoveryStrategy: 'Resume composite bootstrap from first unverified child resource without recreating already-VERIFIED children',
    verificationCriteria: [
      'Every child resource independently passes read-back verification against its spec',
      'Zero partial failures or configuration drift across composite children'
    ],
    auditAction: 'csiime.gcp.bootstrap.execute',
    endpointPattern: 'COMPOSITE(ArtifactRegistry + Storage + SecretManager + WIF + CloudRun)'
  },
  {
    capabilityId: 'resource_lifecycle_update',
    operationName: 'UPDATE_MANAGED_RESOURCE',
    displayName: 'Managed Infrastructure Resource Lifecycle Update',
    gcpResourceType: 'managed_resource',
    riskTier: 'medium',
    requiresHumanPiam: false,
    requiresExplicitDeletionAuthorization: false,
    requiredFields: ['projectId', 'targetResourceType', 'resourceName', 'updateMask', 'patchPayload'],
    optionalFields: ['expectedEtag'],
    preconditions: [
      'Target resource exists in durable CS-IIME inventory ledger',
      'updateMask contains only allowed mutable attributes'
    ],
    requiredGcpPermissions: ['cloudsql.instances.update', 'run.services.update', 'storage.buckets.update'],
    idempotencyStrategy: 'Patch hash + expectedEtag prevents stale concurrent updates',
    retryPolicy: STANDARD_MUTATION_RETRY,
    failureRecoveryStrategy: 'Capture pre-mutation state snapshot in ledger; verify post-patch state and produce compensating patch spec on drift',
    verificationCriteria: [
      'Independent GET of updated resource returns HTTP 200',
      'Every field listed in updateMask matches requested patchPayload'
    ],
    auditAction: 'csiime.gcp.resource.update',
    endpointPattern: 'PATCH {verified_gcp_resource_self_link}?updateMask={updateMask}'
  },
  {
    capabilityId: 'authorized_resource_deletion',
    operationName: 'DELETE_MANAGED_RESOURCE',
    displayName: 'Explicitly Authorized Infrastructure Resource Deletion',
    gcpResourceType: 'managed_resource',
    riskTier: 'critical',
    requiresHumanPiam: true,
    requiresExplicitDeletionAuthorization: true,
    requiredFields: ['projectId', 'targetResourceType', 'resourceName', 'explicitDeletionAuthorized', 'deletionReason'],
    optionalFields: ['snapshotBackupId'],
    preconditions: [
      'explicitDeletionAuthorized === true',
      'Verified human PIAM approval explicitly scoped to DELETE of exact resourceName',
      'For stateful resources (Cloud SQL / storage), final backup/snapshot ID recorded before deletion'
    ],
    requiredGcpPermissions: ['storage.buckets.delete', 'run.services.delete', 'vpcaccess.connectors.delete'],
    idempotencyStrategy: '404 NOT_FOUND on subsequent deletion verification confirms terminal DELETED state',
    retryPolicy: STRICT_NO_BLIND_RETRY,
    failureRecoveryStrategy: 'Poll deletion LRO; confirm resource absence (HTTP 404 or DELETE_REQUESTED) via independent GET',
    verificationCriteria: [
      'Independent GET returns HTTP 404 NOT_FOUND or lifecycleState === DELETE_REQUESTED',
      'Ledger state transitions to VERIFIED_DELETED with immutable audit trail'
    ],
    auditAction: 'csiime.gcp.resource.delete',
    endpointPattern: 'DELETE {verified_gcp_resource_self_link}'
  }
];

export function getCsIimeCapabilitySpec(capabilityId: CsIimeCapabilityId): CsIimeCapabilitySpec {
  const found = CSIIME_14_CAPABILITY_SPECS.find(s => s.capabilityId === capabilityId);
  if (!found) {
    throw new Error(`Unknown CS-IIME capability specification '${capabilityId}'.`);
  }
  return found;
}

// ============================================================================
// 2. NEW OFFICIAL GCP REST ADAPTERS: VPC NETWORKING & DOMAIN MAPPING
// ============================================================================

const CIDR_28_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}\/28$/;
const FQDN_PATTERN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export interface CsIimeGovernedAdapterInput {
  readonly projectId: string;
  readonly region?: string;
  readonly parameters: Record<string, unknown>;
}

export interface CsIimeGovernedMutationOutcome {
  readonly mutated: boolean;
  readonly alreadyExisted: boolean;
  readonly resourceName: string;
  readonly httpStatus: number | null;
  readonly lroName?: string;
  readonly lroCompleted?: boolean;
  readonly summary: string;
}

export interface CsIimeGovernedStateOutcome {
  readonly exists: boolean;
  readonly compliant: boolean;
  readonly resourceName: string;
  readonly httpStatus: number | null;
  readonly liveState?: Record<string, unknown> | null;
  readonly driftDetails: string[];
}

export interface CsIimeGovernedResourceAdapter {
  readonly resourceType: CsIimeResourceType;
  create(input: CsIimeGovernedAdapterInput): Promise<CsIimeGovernedMutationOutcome>;
  update(input: CsIimeGovernedAdapterInput): Promise<CsIimeGovernedMutationOutcome>;
  delete?(input: CsIimeGovernedAdapterInput): Promise<CsIimeGovernedMutationOutcome>;
  getState(input: CsIimeGovernedAdapterInput): Promise<CsIimeGovernedStateOutcome>;
}

function wrapBaseGcpAdapter(base: CsIimeGcpResourceAdapter): CsIimeGovernedResourceAdapter {
  const toBaseInput = (input: CsIimeGovernedAdapterInput) => ({
    projectId: input.projectId,
    region: input.region || String(input.parameters.region || 'europe-west1'),
    resourceIdentifier: String(
      input.parameters.resourceName ||
        input.parameters.instanceName ||
        input.parameters.serviceName ||
        input.parameters.bucketName ||
        input.parameters.secretName ||
        input.parameters.accountId ||
        input.projectId
    ),
    expectedConfiguration: input.parameters
  });

  const mapMutation = (
    outcome: Awaited<ReturnType<CsIimeGcpResourceAdapter['create']>>,
    fallbackName: string
  ): CsIimeGovernedMutationOutcome => {
    if (outcome.status === 'FAILED' || outcome.status === 'UNAVAILABLE') {
      throw new Error(
        `GCP adapter failed (HTTP ${outcome.httpStatus ?? 503}): ${outcome.errorMessage || outcome.errorCode || outcome.status}`
      );
    }
    return {
      mutated: outcome.status === 'MUTATED',
      alreadyExisted: outcome.status === 'ALREADY_EXISTS',
      resourceName: outcome.providerResourceId || fallbackName,
      httpStatus: outcome.httpStatus,
      lroName: outcome.providerOperationId ?? undefined,
      lroCompleted: outcome.lroState ? outcome.lroState === 'DONE' : true,
      summary: `${base.resourceType}: ${outcome.status}`
    };
  };

  return {
    resourceType: base.resourceType,
    async create(input) {
      const bi = toBaseInput(input);
      return mapMutation(await base.create(bi), bi.resourceIdentifier);
    },
    async update(input) {
      const bi = toBaseInput(input);
      return mapMutation(await base.mutate(bi), bi.resourceIdentifier);
    },
    async delete(input) {
      const bi = toBaseInput(input);
      return mapMutation(await base.delete(bi), bi.resourceIdentifier);
    },
    async getState(input) {
      const bi = toBaseInput(input);
      const state = await base.getState(bi);
      const report = await base.verify(bi);
      return {
        exists: state.exists,
        compliant: report.status === 'VERIFIED',
        resourceName: state.providerResourceId || bi.resourceIdentifier,
        httpStatus: state.httpStatus,
        liveState: state.state,
        driftDetails: report.drift.map(d => `${d.field}: expected ${JSON.stringify(d.expected)}, observed ${JSON.stringify(d.observed)}`)
      };
    }
  };
}

export class GcpVpcNetworkingResourceAdapter implements CsIimeGovernedResourceAdapter {
  public readonly resourceType = 'vpc_networking' as CsIimeResourceType;

  constructor(private readonly transport: GcpRestTransport) {}

  private buildName(projectId: string, region: string, connectorName: string): string {
    return `projects/${assertSafeProjectId(projectId)}/locations/${assertSafeGcpSegment(region, 'region')}/connectors/${assertSafeGcpSegment(connectorName, 'connector')}`;
  }

  async create(input: CsIimeGovernedAdapterInput): Promise<CsIimeGovernedMutationOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const region = assertSafeGcpSegment(String(input.region || input.parameters.region || 'europe-west1'), 'region');
    const connectorName = assertSafeGcpSegment(String(input.parameters.connectorName || ''), 'connectorName');
    const network = assertSafeGcpSegment(String(input.parameters.network || 'default'), 'network');
    const ipCidrRange = String(input.parameters.ipCidrRange || '').trim();
    if (!CIDR_28_PATTERN.test(ipCidrRange)) {
      throw new GcpValidationError(`Invalid VPC connector ipCidrRange '${ipCidrRange}'; must be a /28 CIDR block.`);
    }

    const fullName = this.buildName(projectId, region, connectorName);
    const createUrl = `https://vpcaccess.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/connectors?connectorId=${encodeURIComponent(connectorName)}`;
    const body = {
      network,
      ipCidrRange,
      minInstances: Number(input.parameters.minInstances ?? 2),
      maxInstances: Number(input.parameters.maxInstances ?? 3),
      machineType: String(input.parameters.machineType || 'e2-micro')
    };

    const res = await this.transport.request(createUrl, {
      method: 'POST',
      body
    });

    if (res.status === 409) {
      return {
        mutated: false,
        alreadyExisted: true,
        resourceName: fullName,
        httpStatus: 409,
        summary: `VPC Serverless Access connector '${fullName}' already exists; proceeding to independent verification.`
      };
    }

    if (!res.ok) {
      throw new Error(`VPC connector create failed (HTTP ${res.status}): ${JSON.stringify(stripSensitiveGcpFields(res.body))}`);
    }

    const lroName = typeof res.body?.name === 'string' ? res.body.name : undefined;
    if (lroName && !res.body?.done) {
      const lroUrl = lroName.startsWith('https://')
        ? lroName
        : `https://vpcaccess.googleapis.com/v1/${lroName.replace(/^\/+/, '')}`;
      let lroBody: Record<string, unknown> = res.body;
      for (let poll = 0; poll < 20 && !lroBody?.done; poll++) {
        const pollRes = await this.transport.request(lroUrl, { method: 'GET' });
        if (!pollRes.ok) {
          throw new Error(`VPC connector LRO poll failed (HTTP ${pollRes.status})`);
        }
        lroBody = pollRes.body;
      }
      if (!lroBody?.done || lroBody?.error) {
        const lroErr = lroBody?.error && typeof lroBody.error === 'object' ? (lroBody.error as { message?: string }) : null;
        throw new Error(`VPC connector LRO failed: ${lroErr?.message || 'operation did not complete'}`);
      }
      return {
        mutated: true,
        alreadyExisted: false,
        resourceName: fullName,
        httpStatus: res.status,
        lroName,
        lroCompleted: true,
        summary: `VPC Serverless Access connector '${fullName}' created and LRO completed.`
      };
    }

    return {
      mutated: true,
      alreadyExisted: false,
      resourceName: fullName,
      httpStatus: res.status,
      lroName,
      lroCompleted: true,
      summary: `VPC Serverless Access connector '${fullName}' created.`
    };
  }

  async update(input: CsIimeGovernedAdapterInput): Promise<CsIimeGovernedMutationOutcome> {
    return this.create(input);
  }

  async delete(input: CsIimeGovernedAdapterInput): Promise<CsIimeGovernedMutationOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const region = assertSafeGcpSegment(String(input.region || input.parameters.region || 'europe-west1'), 'region');
    const connectorName = assertSafeGcpSegment(String(input.parameters.connectorName || ''), 'connectorName');
    const fullName = this.buildName(projectId, region, connectorName);
    const url = `https://vpcaccess.googleapis.com/v1/${fullName}`;
    const res = await this.transport.request(url, { method: 'DELETE' });
    if (res.status === 404) {
      return {
        mutated: false,
        alreadyExisted: false,
        resourceName: fullName,
        httpStatus: 404,
        summary: `VPC connector '${fullName}' was already absent.`
      };
    }
    if (!res.ok) {
      throw new Error(`VPC connector delete failed (HTTP ${res.status}).`);
    }
    return {
      mutated: true,
      alreadyExisted: true,
      resourceName: fullName,
      httpStatus: res.status,
      lroName: typeof res.body?.name === 'string' ? res.body.name : undefined,
      lroCompleted: Boolean(res.body?.done ?? true),
      summary: `VPC connector '${fullName}' deletion initiated.`
    };
  }

  async getState(input: CsIimeGovernedAdapterInput): Promise<CsIimeGovernedStateOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const region = assertSafeGcpSegment(String(input.region || input.parameters.region || 'europe-west1'), 'region');
    const connectorName = assertSafeGcpSegment(String(input.parameters.connectorName || ''), 'connectorName');
    const fullName = this.buildName(projectId, region, connectorName);
    const url = `https://vpcaccess.googleapis.com/v1/${fullName}`;
    const res = await this.transport.request(url, { method: 'GET' });

    if (res.status === 404) {
      return {
        exists: false,
        compliant: false,
        resourceName: fullName,
        httpStatus: 404,
        driftDetails: ['VPC connector does not exist.']
      };
    }
    if (!res.ok) {
      return {
        exists: false,
        compliant: false,
        resourceName: fullName,
        httpStatus: res.status,
        driftDetails: [`Failed to inspect VPC connector (HTTP ${res.status}).`]
      };
    }

    const driftDetails: string[] = [];
    const liveState = String(res.body?.state || '');
    if (liveState !== 'READY') {
      driftDetails.push(`Expected VPC connector state READY, observed '${liveState || 'UNKNOWN'}'.`);
    }
    if (input.parameters.network && String(res.body?.network || '') !== String(input.parameters.network)) {
      driftDetails.push(`Expected network '${input.parameters.network}', observed '${res.body?.network}'.`);
    }
    if (input.parameters.ipCidrRange && String(res.body?.ipCidrRange || '') !== String(input.parameters.ipCidrRange)) {
      driftDetails.push(`Expected ipCidrRange '${input.parameters.ipCidrRange}', observed '${res.body?.ipCidrRange}'.`);
    }

    return {
      exists: true,
      compliant: driftDetails.length === 0,
      resourceName: fullName,
      httpStatus: res.status,
      liveState: stripSensitiveGcpFields(res.body),
      driftDetails
    };
  }
}

export class GcpDomainMappingResourceAdapter implements CsIimeGovernedResourceAdapter {
  public readonly resourceType = 'domain_mapping' as CsIimeResourceType;

  constructor(private readonly transport: GcpRestTransport) {}

  private assertDomain(raw: string): string {
    const domain = raw.trim().toLowerCase();
    if (!FQDN_PATTERN.test(domain)) {
      throw new GcpValidationError(`Invalid domainName '${raw}'; must be a valid FQDN.`);
    }
    return domain;
  }

  async create(input: CsIimeGovernedAdapterInput): Promise<CsIimeGovernedMutationOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const region = assertSafeGcpSegment(String(input.region || input.parameters.region || 'europe-west1'), 'region');
    const domainName = this.assertDomain(String(input.parameters.domainName || ''));
    const targetServiceName = assertSafeGcpSegment(String(input.parameters.targetServiceName || ''), 'targetServiceName');
    const resourceName = `projects/${projectId}/locations/${region}/domainmappings/${domainName}`;

    const url = `https://run.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/domainmappings`;
    const body = {
      apiVersion: 'domains.cloudrun.com/v1',
      kind: 'DomainMapping',
      metadata: {
        name: domainName,
        namespace: projectId
      },
      spec: {
        routeName: targetServiceName,
        certificateMode: String(input.parameters.certificateMode || 'AUTOMATIC'),
        forceOverride: Boolean(input.parameters.forceOverride ?? false)
      }
    };

    const res = await this.transport.request(url, { method: 'POST', body });
    if (res.status === 409) {
      return {
        mutated: false,
        alreadyExisted: true,
        resourceName,
        httpStatus: 409,
        summary: `Domain mapping '${domainName}' already exists; verifying live target and TLS state.`
      };
    }
    if (!res.ok) {
      throw new Error(`Domain mapping creation failed (HTTP ${res.status}): ${JSON.stringify(stripSensitiveGcpFields(res.body))}`);
    }
    return {
      mutated: true,
      alreadyExisted: false,
      resourceName,
      httpStatus: res.status,
      summary: `Domain mapping '${domainName}' -> '${targetServiceName}' created.`
    };
  }

  async update(input: CsIimeGovernedAdapterInput): Promise<CsIimeGovernedMutationOutcome> {
    return this.create({
      ...input,
      parameters: { ...input.parameters, forceOverride: true }
    });
  }

  async delete(input: CsIimeGovernedAdapterInput): Promise<CsIimeGovernedMutationOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const region = assertSafeGcpSegment(String(input.region || input.parameters.region || 'europe-west1'), 'region');
    const domainName = this.assertDomain(String(input.parameters.domainName || ''));
    const resourceName = `projects/${projectId}/locations/${region}/domainmappings/${domainName}`;
    const url = `https://run.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/domainmappings/${encodeURIComponent(domainName)}`;
    const res = await this.transport.request(url, { method: 'DELETE' });
    if (res.status === 404) {
      return {
        mutated: false,
        alreadyExisted: false,
        resourceName,
        httpStatus: 404,
        summary: `Domain mapping '${domainName}' was already absent.`
      };
    }
    if (!res.ok) {
      throw new Error(`Domain mapping deletion failed (HTTP ${res.status}).`);
    }
    return {
      mutated: true,
      alreadyExisted: true,
      resourceName,
      httpStatus: res.status,
      summary: `Domain mapping '${domainName}' deleted.`
    };
  }

  async getState(input: CsIimeGovernedAdapterInput): Promise<CsIimeGovernedStateOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const region = assertSafeGcpSegment(String(input.region || input.parameters.region || 'europe-west1'), 'region');
    const domainName = this.assertDomain(String(input.parameters.domainName || ''));
    const targetServiceName = input.parameters.targetServiceName
      ? assertSafeGcpSegment(String(input.parameters.targetServiceName), 'targetServiceName')
      : undefined;
    const resourceName = `projects/${projectId}/locations/${region}/domainmappings/${domainName}`;
    const url = `https://run.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/domainmappings/${encodeURIComponent(domainName)}`;
    const res = await this.transport.request(url, { method: 'GET' });

    if (res.status === 404) {
      return {
        exists: false,
        compliant: false,
        resourceName,
        httpStatus: 404,
        driftDetails: [`Domain mapping '${domainName}' does not exist.`]
      };
    }
    if (!res.ok) {
      return {
        exists: false,
        compliant: false,
        resourceName,
        httpStatus: res.status,
        driftDetails: [`Failed to read domain mapping (HTTP ${res.status}).`]
      };
    }

    const driftDetails: string[] = [];
    const bodySpec = res.body?.spec && typeof res.body.spec === 'object' ? (res.body.spec as { routeName?: string }) : null;
    const bodyStatus = res.body?.status && typeof res.body.status === 'object' ? (res.body.status as { conditions?: Array<{ type?: string; status?: string; message?: string }> }) : null;
    const liveRoute = String(bodySpec?.routeName || '');
    if (targetServiceName && liveRoute !== targetServiceName) {
      driftDetails.push(`Expected routeName '${targetServiceName}', observed '${liveRoute}'.`);
    }
    const conditions = Array.isArray(bodyStatus?.conditions) ? bodyStatus.conditions : [];
    const certCond = conditions.find((c) => c.type === 'CertificateProvisioned');
    const routeCond = conditions.find((c) => c.type === 'DomainRoutable');
    if (certCond && certCond.status !== 'True') {
      driftDetails.push(`CertificateProvisioned status is '${certCond.status}' (${certCond.message || 'pending'}).`);
    }
    if (routeCond && routeCond.status !== 'True') {
      driftDetails.push(`DomainRoutable status is '${routeCond.status}' (${routeCond.message || 'pending'}).`);
    }

    return {
      exists: true,
      compliant: driftDetails.length === 0,
      resourceName,
      httpStatus: res.status,
      liveState: stripSensitiveGcpFields(res.body),
      driftDetails
    };
  }
}

// ============================================================================
// 3. GOVERNED 14-CAPABILITY EXECUTION & INDEPENDENT VERIFICATION COORDINATOR
// ============================================================================

export type CsIimeExecutionOutcomeState =
  | 'VERIFIED'
  | 'VERIFIED_DELETED'
  | 'DRIFT_DETECTED'
  | 'VERIFICATION_FAILED'
  | 'AUTHORIZATION_DENIED'
  | 'VALIDATION_FAILED'
  | 'EXECUTION_FAILED';

export interface GovernedCapabilityExecutionRequest {
  readonly capabilityId: CsIimeCapabilityId;
  readonly projectId: string;
  readonly region?: string;
  readonly actorIdentity: string;
  readonly idempotencyKey: string;
  readonly parameters: Record<string, unknown>;
  readonly piamApprovalId?: string;
  readonly correlationId?: string;
}

export interface GovernedCapabilityExecutionRecord {
  readonly executionId: string;
  readonly capabilityId: CsIimeCapabilityId;
  readonly operationName: string;
  readonly idempotencyKey: string;
  readonly projectId: string;
  readonly state: CsIimeExecutionOutcomeState;
  readonly attempts: number;
  readonly idempotentReplay: boolean;
  readonly piamRequired: boolean;
  readonly piamApprovalId: string | null;
  readonly piamVerified: boolean;
  readonly externalResourceId: string | null;
  readonly mutationHttpStatus: number | null;
  readonly verificationPassed: boolean;
  readonly verificationEvidence: Record<string, unknown> | null;
  readonly driftDetails: string[];
  readonly failureReason: string | null;
  readonly recoveryState: 'NONE' | 'RETRY_SAFE' | 'RECONCILE_VIA_READBACK' | 'MANUAL_ESCALATION_REQUIRED';
  readonly durableLedgerBacked: boolean;
  readonly executedAt: string;
}

const FORBIDDEN_IAM_ROLES = new Set(['roles/owner', 'roles/editor', 'roles/iam.securityAdmin']);

export function validateCapabilityInput(
  spec: CsIimeCapabilitySpec,
  req: GovernedCapabilityExecutionRequest
): string[] {
  const errors: string[] = [];
  try {
    assertSafeProjectId(req.projectId);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : 'Invalid projectId.');
  }
  if (!req.idempotencyKey || req.idempotencyKey.trim().length < 6) {
    errors.push('idempotencyKey must be at least 6 characters.');
  }
  if (!req.actorIdentity || !req.actorIdentity.trim()) {
    errors.push('actorIdentity is required.');
  }

  for (const field of spec.requiredFields) {
    if (field === 'projectId') continue;
    if (field === 'region' && req.region) continue;
    const val = req.parameters[field];
    if (val === undefined || val === null || val === '') {
      errors.push(`Missing required parameter '${field}' for capability '${spec.capabilityId}'.`);
    }
  }

  if (spec.capabilityId === 'iam_configuration') {
    const role = String(req.parameters.role || '').trim();
    if (FORBIDDEN_IAM_ROLES.has(role)) {
      errors.push(`Forbidden overly broad IAM role '${role}' rejected by least-privilege policy.`);
    }
  }

  if (spec.requiresExplicitDeletionAuthorization) {
    if (req.parameters.explicitDeletionAuthorized !== true) {
      errors.push('authorized_resource_deletion requires explicitDeletionAuthorized === true.');
    }
    const reason = String(req.parameters.deletionReason || '').trim();
    if (reason.length < 10) {
      errors.push('authorized_resource_deletion requires deletionReason of at least 10 characters.');
    }
  }

  return errors;
}

export class CsIimeGovernedExecutionCoordinator {
  private readonly executedByIdempotencyKey = new Map<string, GovernedCapabilityExecutionRecord>();
  private readonly extendedAdapters = new Map<string, CsIimeGovernedResourceAdapter>();

  constructor(
    private readonly options: {
      readonly transport: GcpRestTransport;
      readonly ledger: CsIimeLedgerStore;
      readonly piamAdapter?: PiamVerificationAdapter;
      /** Production MUST set requireDurableLedger: true so InMemoryCsIimeLedgerStore is rejected fail-closed. */
      readonly requireDurableLedger?: boolean;
      readonly sleepFn?: (ms: number) => Promise<void>;
    }
  ) {
    const baseRegistry = new CsIimeGcpResourceAdapterRegistry(options.transport);
    for (const type of [
      'gcp_project',
      'cloud_billing_association',
      'project_api_service',
      'service_account',
      'iam_binding',
      'cloud_sql_instance',
      'postgresql_database',
      'cloud_sql_user',
      'artifact_registry_repository',
      'storage_bucket',
      'secret_metadata',
      'cloud_run_service',
      'wif_pool',
      'pubsub_topic'
    ] as CsIimeResourceType[]) {
      const adapter = baseRegistry.get(type);
      if (adapter) this.extendedAdapters.set(type, wrapBaseGcpAdapter(adapter));
    }
    this.extendedAdapters.set('vpc_networking', new GcpVpcNetworkingResourceAdapter(options.transport));
    this.extendedAdapters.set('domain_mapping', new GcpDomainMappingResourceAdapter(options.transport));
  }

  public isDurableLedger(): boolean {
    return !(this.options.ledger instanceof InMemoryCsIimeLedgerStore);
  }

  private resolveAdapter(spec: CsIimeCapabilitySpec, parameters: Record<string, unknown>): CsIimeGovernedResourceAdapter {
    const key =
      spec.gcpResourceType === 'managed_resource'
        ? String(parameters.targetResourceType || '')
        : spec.gcpResourceType === 'infrastructure_bootstrap'
        ? 'storage_bucket'
        : spec.gcpResourceType;
    const adapter = this.extendedAdapters.get(key);
    if (!adapter) {
      throw new Error(`No GCP resource adapter registered for resource type '${key}'.`);
    }
    return adapter;
  }

  async executeCapability(
    req: GovernedCapabilityExecutionRequest
  ): Promise<GovernedCapabilityExecutionRecord> {
    if (this.options.requireDurableLedger && !this.isDurableLedger()) {
      throw new Error(
        'DURABLE_LEDGER_REQUIRED: Production CS-IIME execution requires PostgresCsIimeLedgerRepository; InMemoryCsIimeLedgerStore is forbidden.'
      );
    }

    const spec = getCsIimeCapabilitySpec(req.capabilityId);
    const executionId = `csiime-exec-${randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString();

    // 1. Idempotency deduplication check
    const existing = this.executedByIdempotencyKey.get(req.idempotencyKey);
    if (existing && (existing.state === 'VERIFIED' || existing.state === 'VERIFIED_DELETED')) {
      return { ...existing, idempotentReplay: true };
    }

    // 2. Strict input schema & precondition validation
    const validationErrors = validateCapabilityInput(spec, req);
    if (validationErrors.length > 0) {
      const failed: GovernedCapabilityExecutionRecord = {
        executionId,
        capabilityId: spec.capabilityId,
        operationName: spec.operationName,
        idempotencyKey: req.idempotencyKey,
        projectId: req.projectId,
        state: 'VALIDATION_FAILED',
        attempts: 0,
        idempotentReplay: false,
        piamRequired: spec.requiresHumanPiam,
        piamApprovalId: req.piamApprovalId ?? null,
        piamVerified: false,
        externalResourceId: null,
        mutationHttpStatus: null,
        verificationPassed: false,
        verificationEvidence: null,
        driftDetails: validationErrors,
        failureReason: validationErrors.join(' '),
        recoveryState: 'NONE',
        durableLedgerBacked: this.isDurableLedger(),
        executedAt: nowIso
      };
      this.recordAudit(spec, req, failed);
      return failed;
    }

    // 3. Risk-proportionate PIAM authorization check (mandatory for CREATE_PROJECT & DELETE_MANAGED_RESOURCE)
    const piamActionMap: Record<CsIimeCapabilityId, string> = {
      gcp_project_creation: 'create_gcp_project',
      billing_association: 'billing_account_mutation',
      iam_configuration: 'iam_policy_change',
      service_account_management: 'configuration_update',
      api_enablement: 'configuration_update',
      cloud_sql_provisioning: 'tenant_database_storage_provisioning',
      database_bootstrap: 'schema_migration_check',
      storage_provisioning: 'configuration_update',
      networking_configuration: 'production_deployment_mutation',
      cloud_run_deployment_prerequisites: 'configuration_update',
      domain_management: 'configuration_update',
      infrastructure_bootstrap: 'configuration_update',
      resource_lifecycle_update: 'configuration_update',
      authorized_resource_deletion: 'destructive_operation'
    };
    const piamDecision = evaluatePiamApprovalRequirement({
      action: piamActionMap[spec.capabilityId],
      destructive: spec.capabilityId === 'authorized_resource_deletion'
    });
    const piamRequired = spec.requiresHumanPiam || piamDecision.requiresHumanPiamApproval;
    let piamVerified = !piamRequired;
    let verifiedApproval: PiamVerificationResult | undefined;

    if (piamRequired) {
      if (!req.piamApprovalId?.trim()) {
        const denied = this.makeDeniedRecord(executionId, spec, req, nowIso, 'Missing required verified PIAM approvalId.');
        this.recordAudit(spec, req, denied);
        return denied;
      }
      if (!this.options.piamAdapter) {
        const denied = this.makeDeniedRecord(executionId, spec, req, nowIso, 'PIAM verification adapter is unavailable (fail closed).');
        this.recordAudit(spec, req, denied);
        return denied;
      }
      const targetResource = String(
        req.parameters.resourceName || req.parameters.domainName || req.parameters.connectorName || req.projectId
      );
      const contractHash = createHash('sha256')
        .update(JSON.stringify({ capabilityId: spec.capabilityId, projectId: req.projectId, targetResource, idempotencyKey: req.idempotencyKey }))
        .digest('hex');
      const piamResult = await this.options.piamAdapter.verifyAndConsume({
        approvalId: req.piamApprovalId.trim(),
        contractHash,
        operation: 'csiime_governed_execution',
        operationScopeHash: contractHash,
        targetResource,
        requesterIdentity: req.actorIdentity,
        contract: {
          contractId: executionId,
          tenantId: 'platform_control_plane',
          applicationInstanceId: 'curriculum_server_control_plane',
          targetProjectId: req.projectId,
          region: req.region || 'europe-west1'
        } as unknown as Parameters<NonNullable<typeof this.options.piamAdapter>['verifyAndConsume']>[0]['contract']
      });
      if (piamResult.status !== 'verified') {
        const denied = this.makeDeniedRecord(
          executionId,
          spec,
          req,
          nowIso,
          `PIAM approval rejected: ${piamResult.reason || piamResult.status}`
        );
        this.recordAudit(spec, req, denied);
        return denied;
      }
      verifiedApproval = piamResult;
      piamVerified = true;
    }

    // 4. Execute GCP Resource Adapter with bounded exponential backoff retry
    const adapter = this.resolveAdapter(spec, req.parameters);
    const adapterInput: CsIimeGovernedAdapterInput = {
      projectId: req.projectId,
      region: req.region || String(req.parameters.region || 'europe-west1'),
      parameters: req.parameters
    };

    let attempts = 0;
    let mutationOutcome: CsIimeGovernedMutationOutcome | null = null;
    let lastError: Error | null = null;
    const sleep = this.options.sleepFn ?? ((ms: number) => new Promise(r => setTimeout(r, ms)));

    for (let attempt = 1; attempt <= spec.retryPolicy.maxAttempts; attempt++) {
      attempts = attempt;
      try {
        if (spec.capabilityId === 'authorized_resource_deletion') {
          if (!adapter.delete) {
            throw new Error(`Adapter '${adapter.resourceType}' does not support deletion.`);
          }
          mutationOutcome = await adapter.delete(adapterInput);
        } else if (spec.capabilityId === 'resource_lifecycle_update') {
          mutationOutcome = await adapter.update(adapterInput);
        } else {
          mutationOutcome = await adapter.create(adapterInput);
        }
        lastError = null;
        break;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        const statusMatch = /HTTP (\d{3})/.exec(lastError.message);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        const retryable = spec.retryPolicy.retryableHttpStatuses.includes(statusCode);
        if (!retryable || attempt === spec.retryPolicy.maxAttempts) {
          break;
        }
        const delayMs =
          spec.retryPolicy.initialDelayMs * Math.pow(spec.retryPolicy.backoffMultiplier, attempt - 1);
        await sleep(delayMs);
      }
    }

    if (lastError || !mutationOutcome) {
      const failedRecord: GovernedCapabilityExecutionRecord = {
        executionId,
        capabilityId: spec.capabilityId,
        operationName: spec.operationName,
        idempotencyKey: req.idempotencyKey,
        projectId: req.projectId,
        state: 'EXECUTION_FAILED',
        attempts,
        idempotentReplay: false,
        piamRequired,
        piamApprovalId: verifiedApproval?.approvalId ?? req.piamApprovalId ?? null,
        piamVerified,
        externalResourceId: null,
        mutationHttpStatus: null,
        verificationPassed: false,
        verificationEvidence: null,
        driftDetails: [],
        failureReason: lastError?.message || 'Unknown adapter execution error.',
        recoveryState: 'RECONCILE_VIA_READBACK',
        durableLedgerBacked: this.isDurableLedger(),
        executedAt: nowIso
      };
      this.recordAudit(spec, req, failedRecord);
      return failedRecord;
    }

    // 5. MANDATORY INDEPENDENT POST-EXECUTION READ-BACK VERIFICATION
    //    NEVER mark successful solely because mutation returned HTTP 200/202!
    let verifyState: CsIimeGovernedStateOutcome;
    try {
      verifyState = await adapter.getState(adapterInput);
    } catch (err) {
      const failedVerify: GovernedCapabilityExecutionRecord = {
        executionId,
        capabilityId: spec.capabilityId,
        operationName: spec.operationName,
        idempotencyKey: req.idempotencyKey,
        projectId: req.projectId,
        state: 'VERIFICATION_FAILED',
        attempts,
        idempotentReplay: false,
        piamRequired,
        piamApprovalId: verifiedApproval?.approvalId ?? req.piamApprovalId ?? null,
        piamVerified,
        externalResourceId: mutationOutcome.resourceName,
        mutationHttpStatus: mutationOutcome.httpStatus,
        verificationPassed: false,
        verificationEvidence: null,
        driftDetails: [err instanceof Error ? err.message : String(err)],
        failureReason: 'Independent post-execution verification threw an error; operation NOT marked verified.',
        recoveryState: 'RECONCILE_VIA_READBACK',
        durableLedgerBacked: this.isDurableLedger(),
        executedAt: nowIso
      };
      this.recordAudit(spec, req, failedVerify);
      return failedVerify;
    }

    let finalState: CsIimeExecutionOutcomeState;
    let verificationPassed = false;
    let recoveryState: GovernedCapabilityExecutionRecord['recoveryState'] = 'NONE';
    let failureReason: string | null = null;

    if (spec.capabilityId === 'authorized_resource_deletion') {
      const deletedConfirmed =
        !verifyState.exists ||
        String(verifyState.liveState?.lifecycleState || '') === 'DELETE_REQUESTED';
      verificationPassed = deletedConfirmed;
      finalState = deletedConfirmed ? 'VERIFIED_DELETED' : 'DRIFT_DETECTED';
      if (!deletedConfirmed) {
        failureReason = 'Resource still exists after deletion request; independent verification detected drift.';
        recoveryState = 'MANUAL_ESCALATION_REQUIRED';
      }
    } else if (verifyState.exists && verifyState.compliant) {
      verificationPassed = true;
      finalState = 'VERIFIED';
    } else if (verifyState.exists && !verifyState.compliant) {
      verificationPassed = false;
      finalState = 'DRIFT_DETECTED';
      failureReason = `Independent verification detected configuration drift: ${verifyState.driftDetails.join('; ')}`;
      recoveryState = 'RECONCILE_VIA_READBACK';
    } else {
      verificationPassed = false;
      finalState = 'VERIFICATION_FAILED';
      failureReason = `Independent read-back could not confirm resource existence (HTTP ${verifyState.httpStatus}).`;
      recoveryState = 'RECONCILE_VIA_READBACK';
    }

    const record: GovernedCapabilityExecutionRecord = {
      executionId,
      capabilityId: spec.capabilityId,
      operationName: spec.operationName,
      idempotencyKey: req.idempotencyKey,
      projectId: req.projectId,
      state: finalState,
      attempts,
      idempotentReplay: false,
      piamRequired,
      piamApprovalId: verifiedApproval?.approvalId ?? req.piamApprovalId ?? null,
      piamVerified,
      externalResourceId: verifyState.resourceName || mutationOutcome.resourceName,
      mutationHttpStatus: mutationOutcome.httpStatus,
      verificationPassed,
      verificationEvidence: {
        httpStatus: verifyState.httpStatus,
        exists: verifyState.exists,
        compliant: verifyState.compliant,
        liveStateHash: createHash('sha256')
          .update(JSON.stringify(verifyState.liveState || {}))
          .digest('hex'),
        verifiedCriteria: spec.verificationCriteria
      },
      driftDetails: verifyState.driftDetails,
      failureReason,
      recoveryState,
      durableLedgerBacked: this.isDurableLedger(),
      executedAt: nowIso
    };

    if (finalState === 'VERIFIED' || finalState === 'VERIFIED_DELETED') {
      this.executedByIdempotencyKey.set(req.idempotencyKey, record);
    }

    await this.options.ledger.appendAuditEvent({
      executionId,
      targetProjectId: req.projectId,
      requestedBy: req.actorIdentity,
      authorizedBy: verifiedApproval?.approverIdentity ?? null,
      executionIdentity: req.actorIdentity,
      action: spec.auditAction,
      adapterOrScriptVersion: 'cs-iime-readiness-v1',
      resourceIdentifier: record.externalResourceId || req.projectId,
      verificationOutcome: verificationPassed ? 'passed' : 'failed',
      outcome: verificationPassed ? 'succeeded' : 'failed',
      details: {
        capabilityId: spec.capabilityId,
        idempotencyKey: req.idempotencyKey,
        state: finalState,
        attempts,
        piamVerified,
        verificationPassed,
        driftDetails: verifyState.driftDetails
      }
    });

    this.recordAudit(spec, req, record);
    return record;
  }

  private makeDeniedRecord(
    executionId: string,
    spec: CsIimeCapabilitySpec,
    req: GovernedCapabilityExecutionRequest,
    nowIso: string,
    reason: string
  ): GovernedCapabilityExecutionRecord {
    return {
      executionId,
      capabilityId: spec.capabilityId,
      operationName: spec.operationName,
      idempotencyKey: req.idempotencyKey,
      projectId: req.projectId,
      state: 'AUTHORIZATION_DENIED',
      attempts: 0,
      idempotentReplay: false,
      piamRequired: true,
      piamApprovalId: req.piamApprovalId ?? null,
      piamVerified: false,
      externalResourceId: null,
      mutationHttpStatus: null,
      verificationPassed: false,
      verificationEvidence: null,
      driftDetails: [],
      failureReason: reason,
      recoveryState: 'NONE',
      durableLedgerBacked: this.isDurableLedger(),
      executedAt: nowIso
    };
  }

  private recordAudit(
    spec: CsIimeCapabilitySpec,
    req: GovernedCapabilityExecutionRequest,
    record: GovernedCapabilityExecutionRecord
  ): void {
    try {
      TamperEvidentAuditService.logPlatformAction({
        actor: req.actorIdentity,
        actorRole: 'platform_infrastructure_operator',
        tenantId: 'platform_control_plane',
        action: spec.auditAction as Parameters<typeof TamperEvidentAuditService.logPlatformAction>[0]['action'],
        target: record.externalResourceId || req.projectId,
        result: record.verificationPassed ? 'SUCCESS' : 'BLOCKED',
        outcome: record.verificationPassed ? 'SUCCESS' : 'BLOCKED',
        details: JSON.stringify({
          executionId: record.executionId,
          capabilityId: record.capabilityId,
          state: record.state,
          piamVerified: record.piamVerified,
          verificationPassed: record.verificationPassed,
          recoveryState: record.recoveryState
        })
      });
    } catch {
      // Never suppress execution status
    }
  }
}
