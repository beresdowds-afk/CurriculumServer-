/**
 * Durable School Provisioning Lifecycle State Machine, Governance Adapters & Commissioning Contracts
 *
 * Used directly by the sole authoritative FeatureProvisioningOrchestrator
 * (server/features/provisioningOrchestrator.ts). This module is NOT a competing orchestrator —
 * it defines the canonical 30-state machine, durable checkpoint/outbox store, SIRAT invitation
 * state fidelity, database/storage boundary verification, and Cloud Build deployment governance.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  ApplicationDeploymentArchitecture,
  SchoolProvisioningRequest
} from '../../packages/shared-types/src/apiContracts';
import {
  evaluateApplicationTemplateReadiness,
  resolveDatabaseProviderForArchitecture
} from '../../src/data/applicationInstanceConfiguration';
import { RESERVED_SCME_DATABASE_NAMES } from '../tenantDatabaseProvisioner';
import type {
  CommercialAuthorizationEvaluation,
  CommercialAuthorizationDependencies
} from './commercialAuthorizationVerifier';

// -----------------------------------------------------------------------------
// 1. Canonical Durable Lifecycle States (Section 4)
// -----------------------------------------------------------------------------

export const SCHOOL_PROVISIONING_LIFECYCLE_STATES = [
  'registration_received',
  'registration_validated',
  'commercial_authorization_pending',
  'commercial_authorized',
  'cfipre_assessment_pending',
  'cfipre_approved',
  'piam_approval_pending',
  'piam_approved',
  'provisioning_queued',
  'database_provisioning_in_progress',
  'database_provisioned',
  'migrations_in_progress',
  'migrations_verified',
  'storage_provisioning_in_progress',
  'storage_provisioned',
  'application_deployment_in_progress',
  'application_deployed',
  'school_configuration_in_progress',
  'school_configuration_completed',
  'sirat_identity_initializing',
  'sirat_identity_ready',
  'admin_invitation_pending',
  'admin_invitation_sent',
  'admin_activated',
  'commissioning_verification_in_progress',
  'operational',
  'failed',
  'recovery_pending',
  'suspended',
  'cancelled'
] as const;

export type SchoolProvisioningLifecycleState =
  (typeof SCHOOL_PROVISIONING_LIFECYCLE_STATES)[number];

export const ALLOWED_SCHOOL_LIFECYCLE_TRANSITIONS: Record<
  SchoolProvisioningLifecycleState,
  readonly SchoolProvisioningLifecycleState[]
> = {
  registration_received: ['registration_validated', 'failed', 'cancelled'],
  registration_validated: ['commercial_authorization_pending', 'commercial_authorized', 'failed', 'cancelled'],
  commercial_authorization_pending: ['commercial_authorized', 'failed', 'cancelled'],
  commercial_authorized: ['cfipre_assessment_pending', 'cfipre_approved', 'failed', 'cancelled'],
  cfipre_assessment_pending: ['cfipre_approved', 'failed', 'cancelled'],
  cfipre_approved: ['piam_approval_pending', 'piam_approved', 'failed', 'cancelled'],
  piam_approval_pending: ['piam_approved', 'failed', 'cancelled'],
  piam_approved: ['provisioning_queued', 'failed', 'cancelled'],
  provisioning_queued: ['database_provisioning_in_progress', 'failed', 'recovery_pending', 'cancelled'],
  database_provisioning_in_progress: ['database_provisioned', 'failed', 'recovery_pending'],
  database_provisioned: ['migrations_in_progress', 'failed', 'recovery_pending'],
  migrations_in_progress: ['migrations_verified', 'failed', 'recovery_pending'],
  migrations_verified: ['storage_provisioning_in_progress', 'failed', 'recovery_pending'],
  storage_provisioning_in_progress: ['storage_provisioned', 'failed', 'recovery_pending'],
  storage_provisioned: ['application_deployment_in_progress', 'failed', 'recovery_pending'],
  application_deployment_in_progress: ['application_deployed', 'failed', 'recovery_pending'],
  application_deployed: ['school_configuration_in_progress', 'failed', 'recovery_pending'],
  school_configuration_in_progress: ['school_configuration_completed', 'failed', 'recovery_pending'],
  school_configuration_completed: ['sirat_identity_initializing', 'failed', 'recovery_pending'],
  sirat_identity_initializing: ['sirat_identity_ready', 'failed', 'recovery_pending'],
  sirat_identity_ready: ['admin_invitation_pending', 'failed', 'recovery_pending'],
  admin_invitation_pending: ['admin_invitation_sent', 'failed', 'recovery_pending'],
  admin_invitation_sent: ['admin_activated', 'admin_invitation_pending', 'failed', 'recovery_pending'],
  admin_activated: ['commissioning_verification_in_progress', 'failed', 'recovery_pending'],
  commissioning_verification_in_progress: ['operational', 'failed', 'recovery_pending'],
  operational: ['suspended'],
  failed: ['recovery_pending', 'cancelled'],
  recovery_pending: [
    'commercial_authorization_pending',
    'cfipre_assessment_pending',
    'piam_approval_pending',
    'provisioning_queued',
    'database_provisioning_in_progress',
    'migrations_in_progress',
    'storage_provisioning_in_progress',
    'application_deployment_in_progress',
    'school_configuration_in_progress',
    'sirat_identity_initializing',
    'admin_invitation_pending',
    'commissioning_verification_in_progress',
    'failed',
    'cancelled'
  ],
  suspended: ['operational', 'cancelled'],
  cancelled: []
};

export function canTransitionSchoolLifecycle(
  from: SchoolProvisioningLifecycleState,
  to: SchoolProvisioningLifecycleState
): boolean {
  return ALLOWED_SCHOOL_LIFECYCLE_TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertValidSchoolLifecycleTransition(
  from: SchoolProvisioningLifecycleState,
  to: SchoolProvisioningLifecycleState
): void {
  if (!canTransitionSchoolLifecycle(from, to)) {
    throw new Error(
      `INVALID_PROVISIONING_LIFECYCLE_TRANSITION: Cannot transition school provisioning from '${from}' to '${to}'.`
    );
  }
}

// -----------------------------------------------------------------------------
// 2. SIRAT Invitation Delivery & One-Time Activation Fidelity (Section 9)
// -----------------------------------------------------------------------------

export type SiratInvitationDeliveryStatus =
  | 'queued'
  | 'sent'
  | 'delivered'
  | 'bounced'
  | 'failed';

export interface SiratInvitationDeliveryEvent {
  status: SiratInvitationDeliveryStatus;
  occurredAt: string;
  providerMessageId?: string | null;
  detail?: string;
}

export interface SiratInvitationRecord {
  invitationId: string;
  tenantId: string;
  schoolId: string;
  administratorEmail: string;
  administratorName: string;
  /** Only SHA-256 hex digest of the raw token is stored; raw token is never persisted. */
  tokenHashHex: string;
  deliveryStatus: SiratInvitationDeliveryStatus;
  activationStatus: 'pending' | 'activated' | 'expired' | 'revoked';
  providerMessageId: string | null;
  issuedAt: string;
  expiresAt: string;
  activatedAt: string | null;
  revokedAt: string | null;
  replayAttemptsRejected: number;
  deliveryHistory: SiratInvitationDeliveryEvent[];
}

export function hashSiratActivationToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function createSiratInvitationRecord(input: {
  tenantId: string;
  schoolId: string;
  administratorEmail: string;
  administratorName: string;
  ttlHours?: number;
  now?: Date;
}): { record: SiratInvitationRecord; rawToken: string } {
  const now = input.now ?? new Date();
  const ttlMs = (input.ttlHours ?? 48) * 60 * 60 * 1000;
  const rawToken = randomBytes(32).toString('base64url');
  const tokenHashHex = hashSiratActivationToken(rawToken);
  const issuedAt = now.toISOString();
  return {
    rawToken,
    record: {
      invitationId: randomUUID(),
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      administratorEmail: input.administratorEmail.trim().toLowerCase(),
      administratorName: input.administratorName.trim(),
      tokenHashHex,
      deliveryStatus: 'queued',
      activationStatus: 'pending',
      providerMessageId: null,
      issuedAt,
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
      activatedAt: null,
      revokedAt: null,
      replayAttemptsRejected: 0,
      deliveryHistory: [
        {
          status: 'queued',
          occurredAt: issuedAt,
          detail: 'Invitation queued in transactional outbox.'
        }
      ]
    }
  };
}

export function recordSiratInvitationDeliveryStatus(
  record: SiratInvitationRecord,
  status: SiratInvitationDeliveryStatus,
  options?: { providerMessageId?: string | null; detail?: string; now?: Date }
): SiratInvitationRecord {
  const occurredAt = (options?.now ?? new Date()).toISOString();
  const providerMessageId = options?.providerMessageId ?? record.providerMessageId;
  return {
    ...record,
    deliveryStatus: status,
    providerMessageId,
    deliveryHistory: [
      ...record.deliveryHistory,
      {
        status,
        occurredAt,
        providerMessageId,
        detail: options?.detail
      }
    ]
  };
}

export function verifyAndConsumeSiratInvitation(
  record: SiratInvitationRecord,
  rawToken: string,
  now = new Date()
): {
  valid: boolean;
  code: 'ACTIVATED' | 'TOKEN_INVALID' | 'TOKEN_EXPIRED' | 'TOKEN_REVOKED' | 'TOKEN_ALREADY_USED';
  record: SiratInvitationRecord;
} {
  if (record.activationStatus === 'revoked' || record.revokedAt) {
    return {
      valid: false,
      code: 'TOKEN_REVOKED',
      record: { ...record, activationStatus: 'revoked' }
    };
  }
  if (record.activationStatus === 'activated' || record.activatedAt) {
    return {
      valid: false,
      code: 'TOKEN_ALREADY_USED',
      record: {
        ...record,
        replayAttemptsRejected: record.replayAttemptsRejected + 1
      }
    };
  }
  const expiresAtMs = Date.parse(record.expiresAt);
  if (Number.isNaN(expiresAtMs) || now.getTime() > expiresAtMs) {
    return {
      valid: false,
      code: 'TOKEN_EXPIRED',
      record: { ...record, activationStatus: 'expired' }
    };
  }
  const candidateHash = Buffer.from(hashSiratActivationToken(rawToken), 'hex');
  const storedHash = Buffer.from(record.tokenHashHex, 'hex');
  if (candidateHash.length !== storedHash.length || !timingSafeEqual(candidateHash, storedHash)) {
    return { valid: false, code: 'TOKEN_INVALID', record };
  }
  return {
    valid: true,
    code: 'ACTIVATED',
    record: {
      ...record,
      activationStatus: 'activated',
      activatedAt: now.toISOString()
    }
  };
}

// -----------------------------------------------------------------------------
// 3. Database, Storage & Cloud Build Deployment Governance Contracts (Sections 3B, 6, 7)
// -----------------------------------------------------------------------------

export type ApplicationDeploymentTopology = 'shared_multi_tenant' | 'isolated_standalone';

export interface DatabaseProvisioningEvidence {
  architecture: ApplicationDeploymentArchitecture;
  databaseProvider: 'supabase_postgres' | 'cloud_sql_postgres';
  databaseName: string;
  schemaName: string;
  host: string;
  port: number;
  customerProjectId: string | null;
  runtimeRoleName: string;
  secretManagerReference: string;
  postgresqlMajorVersion: number;
  connectionVerified: boolean;
  rlsForced: boolean;
  runtimeNonOwner: boolean;
  runtimeNoSuperuser: boolean;
  runtimeNoBypassRls: boolean;
  crossTenantIsolationVerified: boolean;
  scmeBoundaryIsolated: boolean;
  providerResourceId: string;
  verifiedAt: string;
}

export interface MigrationVerificationEvidence {
  appliedCount: number;
  highestVersion: number;
  pendingCount: number;
  checksumVerified: boolean;
  schemaHash: string;
  verifiedAt: string;
}

export interface StorageProvisioningEvidence {
  strategy: 'platform_storage' | 'private_drive' | 'hybrid';
  bucketName: string;
  tenantPrefix: string;
  region: string;
  privateAccessEnforced: boolean;
  uniformBucketLevelAccess: boolean;
  encryptionEnabled: boolean;
  quotaEnforced: boolean;
  crossTenantAccessRejected: boolean;
  verifiedAt: string;
}

export interface CloudBuildDeploymentEvidence {
  cloudBuildId: string;
  templateId: string;
  templateVersion: string;
  topology: ApplicationDeploymentTopology;
  serviceName: string;
  serviceRevision: string;
  /** Immutable SHA-256 digest (e.g. region-docker.pkg.dev/.../curriculum-flow@sha256:...) */
  imageDigest: string;
  provenanceVerified: boolean;
  runtimeServiceAccount: string;
  scmeSecretBindingsVerified: boolean;
  scmeDatabaseAccessBlocked: boolean;
  endpointUrl: string;
  domainStatus: 'verified' | 'pending_manual_dns';
  tlsVerified: boolean;
  healthCheckPassed: boolean;
  databaseConnectivityVerified: boolean;
  siratAuthReady: boolean;
  enabledFeaturesVerified: string[];
  deployedAt: string;
}

export interface SchoolConfigurationEvidence {
  schoolProfilePersisted: boolean;
  silProvisioned: boolean;
  silDisplayName: string;
  silAiGatewayBound: boolean;
  brandingApplied: boolean;
  academicCalendarConfigured: boolean;
  enabledFeaturesConfigured: string[];
  homepageReady?: boolean;
  homepageWebsiteId?: string;
  homepageDomain?: string;
  homepagePublishedVersion?: number;
  completedAt: string;
}

export interface SiratIdentityEvidence {
  tenantIdentityBoundaryInitialized: boolean;
  tenantBoundRolesSeeded: string[];
  authenticationMethodsConfigured: string[];
  initialAdminMembershipCreated: boolean;
  tenantBoundLoginVerified: boolean;
  verifiedAt: string;
}

export interface CfipreAssessmentEvidence {
  assessed: boolean;
  approved: boolean;
  assessmentId: string;
  eligibleFeatures: string[];
  templateId: string;
  templateVersion: string;
  assessedAt: string;
  reason?: string;
}

export interface PiamApprovalEvidence {
  required: boolean;
  approved: boolean;
  approvalId: string | null;
  approverIdentity: string | null;
  requesterApproverSeparated: boolean;
  verifiedAt: string;
  reason?: string;
}

export interface CommissioningEvidence {
  allChecksPassed: boolean;
  checks: {
    databaseVerified: boolean;
    migrationsVerified: boolean;
    storageVerified: boolean;
    applicationHealthy: boolean;
    schoolConfigurationComplete: boolean;
    silReady: boolean;
    siratReady: boolean;
    administratorActivated: boolean;
    commercialStandingVerified: boolean;
    scmeBoundaryIntact: boolean;
  };
  commissionedAt: string;
}

const IMMUTABLE_IMAGE_DIGEST_RE = /@sha256:[a-f0-9]{64}$/;

export function resolveDeploymentTopologyForArchitecture(
  architecture: ApplicationDeploymentArchitecture
): ApplicationDeploymentTopology {
  return architecture === 'shared_database' ? 'shared_multi_tenant' : 'isolated_standalone';
}

export function validateDatabaseProvisioningEvidence(
  architecture: ApplicationDeploymentArchitecture,
  customerProjectId: string | undefined,
  evidence: DatabaseProvisioningEvidence
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const expectedProvider = resolveDatabaseProviderForArchitecture(architecture);
  if (evidence.architecture !== architecture) {
    errors.push(
      `Provisioned database architecture '${evidence.architecture}' does not match requested '${architecture}' (silent fallback forbidden).`
    );
  }
  if (evidence.databaseProvider !== expectedProvider) {
    errors.push(
      `Provisioned database provider '${evidence.databaseProvider}' violates architecture boundary '${architecture}' (expected '${expectedProvider}'; never fall back to shared Supabase).`
    );
  }
  if (RESERVED_SCME_DATABASE_NAMES.has(evidence.databaseName.trim().toLowerCase())) {
    errors.push(
      `Database name '${evidence.databaseName}' is reserved for isolated SCME secrets engine and cannot be used by any school instance.`
    );
  }
  if (architecture === 'dedicated_infrastructure') {
    if (!customerProjectId || evidence.customerProjectId !== customerProjectId) {
      errors.push('Dedicated customer GCP project database must match the requested customerProjectId.');
    }
  }
  if (!evidence.connectionVerified) errors.push('Database connectivity check failed.');
  if (evidence.postgresqlMajorVersion !== 17) errors.push(`PostgreSQL 17 required; found ${evidence.postgresqlMajorVersion}.`);
  if (!evidence.rlsForced) errors.push('Forced Row-Level Security (RLS) is not verified.');
  if (!evidence.runtimeNonOwner || !evidence.runtimeNoSuperuser || !evidence.runtimeNoBypassRls) {
    errors.push('Runtime database role must be non-owner, non-superuser, and NOBYPASSRLS.');
  }
  if (!evidence.crossTenantIsolationVerified) errors.push('Cross-tenant isolation verification did not pass.');
  if (!evidence.scmeBoundaryIsolated) errors.push('SCME database isolation boundary check failed.');
  return { valid: errors.length === 0, errors };
}

export function validateMigrationVerificationEvidence(
  evidence: MigrationVerificationEvidence
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (evidence.appliedCount <= 0 || evidence.highestVersion <= 0) {
    errors.push('Database migrations were not applied.');
  }
  if (evidence.pendingCount > 0) {
    errors.push(`${evidence.pendingCount} pending database migration(s) remain unapplied.`);
  }
  if (!evidence.checksumVerified) {
    errors.push('Database migration checksum integrity check failed.');
  }
  if (!evidence.schemaHash || evidence.schemaHash.trim().length < 16) {
    errors.push('Database migration verification must record a schema integrity hash.');
  }
  return { valid: errors.length === 0, errors };
}

export function validateStorageProvisioningEvidence(
  tenantId: string,
  evidence: StorageProvisioningEvidence
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!evidence.bucketName.trim()) errors.push('Storage bucket name is required.');
  if (!evidence.tenantPrefix.includes(tenantId)) {
    errors.push('Tenant storage prefix must be explicitly scoped to the immutable tenantId.');
  }
  if (!evidence.privateAccessEnforced || !evidence.uniformBucketLevelAccess) {
    errors.push('Tenant storage must enforce private access and uniform bucket-level access.');
  }
  if (!evidence.encryptionEnabled) errors.push('Storage encryption at rest is not verified.');
  if (!evidence.quotaEnforced) errors.push('Storage quota enforcement is not verified.');
  if (!evidence.crossTenantAccessRejected) {
    errors.push('Cross-tenant storage access rejection has not been verified.');
  }
  return { valid: errors.length === 0, errors };
}

export function validateCloudBuildDeploymentEvidence(
  architecture: ApplicationDeploymentArchitecture,
  templateId: string,
  templateVersion: string,
  requestedFeatures: string[],
  evidence: CloudBuildDeploymentEvidence
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const expectedTopology = resolveDeploymentTopologyForArchitecture(architecture);
  const templateCheck = evaluateApplicationTemplateReadiness({
    templateId,
    templateVersion,
    deploymentArchitecture: architecture
  });
  if (!templateCheck.ready) {
    errors.push(`Application template readiness failed: ${templateCheck.issues.join(' ')}`);
  }
  if (!evidence.cloudBuildId.trim()) errors.push('Cloud Build execution ID is required (Cloud Build is sole deployment authority).');
  if (!IMMUTABLE_IMAGE_DIGEST_RE.test(evidence.imageDigest)) {
    errors.push(
      `Container image '${evidence.imageDigest}' is not an immutable @sha256 digest. Mutable image tags such as :latest are forbidden.`
    );
  }
  if (!evidence.provenanceVerified) errors.push('Container image provenance attestation was not verified.');
  if (evidence.topology !== expectedTopology) {
    errors.push(
      `Deployment topology '${evidence.topology}' mismatches architecture '${architecture}' (expected '${expectedTopology}').`
    );
  }
  if (!evidence.serviceRevision.trim()) errors.push('Deployed service revision must be recorded.');
  if (!evidence.runtimeServiceAccount.trim()) errors.push('Runtime service account identity must be recorded.');
  if (!evidence.scmeSecretBindingsVerified) errors.push('Secret Manager / SCME runtime secret bindings are not verified.');
  if (!evidence.scmeDatabaseAccessBlocked) {
    errors.push('Standalone school runtime MUST be blocked from accessing SCME database directly.');
  }
  if (!evidence.healthCheckPassed) errors.push('Application runtime health check failed.');
  if (!evidence.databaseConnectivityVerified) errors.push('Deployed application database connectivity check failed.');
  if (!evidence.siratAuthReady) errors.push('Deployed application SIRAT authentication readiness check failed.');
  for (const feature of requestedFeatures) {
    if (!evidence.enabledFeaturesVerified.includes(feature)) {
      errors.push(`Requested feature '${feature}' was not verified on deployed application runtime.`);
    }
  }
  return { valid: errors.length === 0, errors };
}

// -----------------------------------------------------------------------------
// 4. Durable Operation Record, Checkpoints, Outbox & Concurrency Locks (Section 5)
// -----------------------------------------------------------------------------

export interface ProvisioningStepRecord {
  stepKey: string;
  stage: SchoolProvisioningLifecycleState;
  status: 'running' | 'completed' | 'failed' | 'skipped_from_checkpoint';
  attemptNumber: number;
  startedAt: string;
  completedAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  retryable: boolean;
  evidence: Record<string, unknown>;
}

export interface LifecycleTransitionRecord {
  from: SchoolProvisioningLifecycleState | null;
  to: SchoolProvisioningLifecycleState;
  occurredAt: string;
  actor: string;
  reason?: string;
}

export interface TransactionalOutboxEvent {
  eventId: string;
  operationId: string;
  tenantId: string;
  eventType:
    | 'school.provisioning.queued'
    | 'school.provisioning.step_completed'
    | 'school.provisioning.failed'
    | 'school.provisioning.recovery_requested'
    | 'school.admin.invitation_queued'
    | 'school.commissioned.operational';
  payload: Record<string, unknown>;
  status: 'pending' | 'dispatched' | 'dead_lettered';
  attempts: number;
  createdAt: string;
  dispatchedAt: string | null;
}

export interface DomainProvisioningEvidence {
  hostname: string;
  domainType: 'platform_subdomain' | 'custom_school_domain';
  registrarProvider: string;
  placementId: string;
  targetServiceName: string;
  targetServiceUrl: string;
  dnsExecutionState: string;
  dnsOwnershipVerified: boolean;
  dnsDestinationVerified: boolean;
  tlsVerified: boolean;
  httpsHealthVerified: boolean;
  routeRegistered: boolean;
  manualInterventionRequired: boolean;
  manualInstructions: string[];
  failureCodes: string[];
  evidenceHash: string;
  verifiedAt: string;
}

export interface SchoolProvisioningCheckpoints {
  commercial?: CommercialAuthorizationEvaluation;
  cfipre?: CfipreAssessmentEvidence;
  piam?: PiamApprovalEvidence;
  database?: DatabaseProvisioningEvidence;
  migrations?: MigrationVerificationEvidence;
  storage?: StorageProvisioningEvidence;
  applicationDeployment?: CloudBuildDeploymentEvidence;
  domainProvisioning?: DomainProvisioningEvidence;
  schoolConfiguration?: SchoolConfigurationEvidence;
  siratIdentity?: SiratIdentityEvidence;
  invitation?: SiratInvitationRecord;
  commissioning?: CommissioningEvidence;
}

export interface SchoolProvisioningOperationState {
  operationId: string;
  idempotencyKey: string;
  requestHash: string;
  /** Immutable once allocated during registration; preserved across all retries & recoveries. */
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  initiatedBy: string;
  executionMode: 'production' | 'dry_run_simulated';
  architecture: ApplicationDeploymentArchitecture;
  databaseProvider: 'supabase_postgres' | 'cloud_sql_postgres';
  topology: ApplicationDeploymentTopology;
  request: SchoolProvisioningRequest;
  currentState: SchoolProvisioningLifecycleState;
  previousState: SchoolProvisioningLifecycleState | null;
  lastVerifiedCheckpoint: SchoolProvisioningLifecycleState | null;
  attemptCount: number;
  lockOwner: string | null;
  lockAcquiredAt: string | null;
  checkpoints: SchoolProvisioningCheckpoints;
  steps: ProvisioningStepRecord[];
  transitions: LifecycleTransitionRecord[];
  outboxEvents: TransactionalOutboxEvent[];
  failure: {
    stage: SchoolProvisioningLifecycleState;
    code: string;
    message: string;
    retryable: boolean;
    occurredAt: string;
  } | null;
  createdAt: string;
  updatedAt: string;
  commissionedAt: string | null;
}

export interface SchoolProvisioningLifecycleStore {
  getByOperationId(operationId: string): Promise<SchoolProvisioningOperationState | null>;
  getByIdempotencyKey(idempotencyKey: string): Promise<SchoolProvisioningOperationState | null>;
  create(record: SchoolProvisioningOperationState): Promise<void>;
  save(record: SchoolProvisioningOperationState): Promise<void>;
  acquireLock(operationId: string, lockOwner: string, ttlMs?: number): Promise<boolean>;
  releaseLock(operationId: string, lockOwner: string): Promise<void>;
  listAll(): Promise<SchoolProvisioningOperationState[]>;
}

export class InMemorySchoolProvisioningLifecycleStore implements SchoolProvisioningLifecycleStore {
  private readonly byOperationId = new Map<string, SchoolProvisioningOperationState>();
  private readonly operationIdByIdempotencyKey = new Map<string, string>();

  async getByOperationId(operationId: string): Promise<SchoolProvisioningOperationState | null> {
    const existing = this.byOperationId.get(operationId);
    return existing ? structuredClone(existing) : null;
  }

  async getByIdempotencyKey(idempotencyKey: string): Promise<SchoolProvisioningOperationState | null> {
    const opId = this.operationIdByIdempotencyKey.get(idempotencyKey);
    if (!opId) return null;
    return this.getByOperationId(opId);
  }

  async create(record: SchoolProvisioningOperationState): Promise<void> {
    if (this.operationIdByIdempotencyKey.has(record.idempotencyKey)) {
      throw new Error('IDEMPOTENCY_CONFLICT');
    }
    this.byOperationId.set(record.operationId, structuredClone(record));
    this.operationIdByIdempotencyKey.set(record.idempotencyKey, record.operationId);
  }

  async save(record: SchoolProvisioningOperationState): Promise<void> {
    const previous = this.byOperationId.get(record.operationId);
    if (previous && previous.tenantId !== record.tenantId) {
      throw new Error(
        `IMMUTABLE_TENANT_ID_VIOLATION: Attempted to mutate tenantId from '${previous.tenantId}' to '${record.tenantId}'.`
      );
    }
    this.byOperationId.set(record.operationId, structuredClone(record));
  }

  async acquireLock(operationId: string, lockOwner: string, ttlMs = 30_000): Promise<boolean> {
    const record = this.byOperationId.get(operationId);
    if (!record) return false;
    const nowMs = Date.now();
    if (record.lockOwner && record.lockOwner !== lockOwner && record.lockAcquiredAt) {
      const acquiredMs = Date.parse(record.lockAcquiredAt);
      if (!Number.isNaN(acquiredMs) && nowMs - acquiredMs < ttlMs) {
        return false;
      }
    }
    record.lockOwner = lockOwner;
    record.lockAcquiredAt = new Date(nowMs).toISOString();
    return true;
  }

  async releaseLock(operationId: string, lockOwner: string): Promise<void> {
    const record = this.byOperationId.get(operationId);
    if (!record) return;
    if (record.lockOwner === lockOwner) {
      record.lockOwner = null;
      record.lockAcquiredAt = null;
    }
  }

  async listAll(): Promise<SchoolProvisioningOperationState[]> {
    return [...this.byOperationId.values()].map(item => structuredClone(item));
  }
}

// -----------------------------------------------------------------------------
// 5. Execution Adapters for Authoritative FeatureProvisioningOrchestrator
// -----------------------------------------------------------------------------

export interface SchoolProvisioningExecutionAdapters {
  commercial: CommercialAuthorizationDependencies;
  assessCfipre: (input: {
    operation: SchoolProvisioningOperationState;
  }) => Promise<CfipreAssessmentEvidence>;
  verifyPiam: (input: {
    operation: SchoolProvisioningOperationState;
    piamApprovalId: string | null;
  }) => Promise<PiamApprovalEvidence>;
  provisionDatabase: (input: {
    operation: SchoolProvisioningOperationState;
  }) => Promise<DatabaseProvisioningEvidence>;
  runAndVerifyMigrations: (input: {
    operation: SchoolProvisioningOperationState;
    database: DatabaseProvisioningEvidence;
  }) => Promise<MigrationVerificationEvidence>;
  provisionStorage: (input: {
    operation: SchoolProvisioningOperationState;
  }) => Promise<StorageProvisioningEvidence>;
  deployApplicationViaCloudBuild: (input: {
    operation: SchoolProvisioningOperationState;
    database: DatabaseProvisioningEvidence;
    storage: StorageProvisioningEvidence;
  }) => Promise<CloudBuildDeploymentEvidence>;
  provisionAndVerifyDomain?: (input: {
    operation: SchoolProvisioningOperationState;
    deployment: CloudBuildDeploymentEvidence;
  }) => Promise<DomainProvisioningEvidence>;
  configureSchoolAndSil: (input: {
    operation: SchoolProvisioningOperationState;
    deployment: CloudBuildDeploymentEvidence;
  }) => Promise<SchoolConfigurationEvidence>;
  initializeSiratIdentity: (input: {
    operation: SchoolProvisioningOperationState;
    deployment: CloudBuildDeploymentEvidence;
  }) => Promise<SiratIdentityEvidence>;
  dispatchAdminInvitation: (input: {
    operation: SchoolProvisioningOperationState;
    invitation: SiratInvitationRecord;
    rawToken: string;
  }) => Promise<{
    deliveryStatus: SiratInvitationDeliveryStatus;
    providerMessageId?: string | null;
    detail?: string;
  }>;
  verifyCommissioning: (input: {
    operation: SchoolProvisioningOperationState;
  }) => Promise<CommissioningEvidence>;
  now?: () => Date;
}

export function transitionOperationState(
  op: SchoolProvisioningOperationState,
  to: SchoolProvisioningLifecycleState,
  actor: string,
  reason?: string,
  now = new Date()
): void {
  if (op.currentState === to) return;
  assertValidSchoolLifecycleTransition(op.currentState, to);
  const occurredAt = now.toISOString();
  op.transitions.push({
    from: op.currentState,
    to,
    occurredAt,
    actor,
    reason
  });
  op.previousState = op.currentState;
  op.currentState = to;
  op.updatedAt = occurredAt;
}

export function appendOutboxEvent(
  op: SchoolProvisioningOperationState,
  eventType: TransactionalOutboxEvent['eventType'],
  payload: Record<string, unknown>,
  now = new Date()
): TransactionalOutboxEvent {
  const evt: TransactionalOutboxEvent = {
    eventId: randomUUID(),
    operationId: op.operationId,
    tenantId: op.tenantId,
    eventType,
    payload,
    status: 'pending',
    attempts: 0,
    createdAt: now.toISOString(),
    dispatchedAt: null
  };
  op.outboxEvents.push(evt);
  return evt;
}

export function createInitialSchoolProvisioningOperation(input: {
  operationId?: string;
  idempotencyKey: string;
  requestHash: string;
  tenantId?: string;
  schoolId?: string;
  applicationInstanceId?: string;
  initiatedBy: string;
  executionMode?: 'production' | 'dry_run_simulated';
  request: SchoolProvisioningRequest;
  now?: Date;
}): SchoolProvisioningOperationState {
  const now = input.now ?? new Date();
  const createdAt = now.toISOString();
  const databaseProvider = resolveDatabaseProviderForArchitecture(
    input.request.architecture,
    input.request.deployment?.databaseProvider
  );
  const topology = resolveDeploymentTopologyForArchitecture(input.request.architecture);

  return {
    operationId: input.operationId ?? randomUUID(),
    idempotencyKey: input.idempotencyKey,
    requestHash: input.requestHash,
    tenantId: input.tenantId ?? randomUUID(),
    schoolId: input.schoolId ?? randomUUID(),
    applicationInstanceId: input.applicationInstanceId ?? randomUUID(),
    initiatedBy: input.initiatedBy,
    executionMode: input.executionMode ?? 'production',
    architecture: input.request.architecture,
    databaseProvider,
    topology,
    request: input.request,
    currentState: 'registration_received',
    previousState: null,
    lastVerifiedCheckpoint: null,
    attemptCount: 0,
    lockOwner: null,
    lockAcquiredAt: null,
    checkpoints: {},
    steps: [],
    transitions: [
      {
        from: null,
        to: 'registration_received',
        occurredAt: createdAt,
        actor: input.initiatedBy,
        reason: 'School registration submitted.'
      }
    ],
    outboxEvents: [],
    failure: null,
    createdAt,
    updatedAt: createdAt,
    commissionedAt: null
  };
}
