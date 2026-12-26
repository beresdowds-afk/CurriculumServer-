/**
 * CS-SCME — Central Secrets and Credentials Management Engine
 * Core domain types, classifications, lifecycle states, policies, and readiness contracts.
 *
 * Security invariant: Registry, API response, alert, and audit types MUST NEVER carry
 * plaintext secret material.
 */

export type ScmeOwnerClassification =
  | 'PLATFORM'
  | 'APPLICATION'
  | 'TENANT'
  | 'INFRASTRUCTURE'
  | 'INTEGRATION';

export type ScmeEnvironment = 'DEVELOPMENT' | 'STAGING' | 'PRODUCTION';

export type ScmeCredentialType =
  | 'api_key'
  | 'secret_token'
  | 'database_password'
  | 'encryption_key'
  | 'webhook_signing_secret'
  | 'oauth_client_secret'
  | 'smtp_gateway_credential'
  | 'payment_gateway_credential'
  | 'domain_registrar_credential'
  | 'internal_signing_key';

export type ScmeStorageBackend =
  | 'google_secret_manager'
  | 'server_secret_vault'
  | 'cloud_kms_envelope'
  | 'keyless_workload_identity';

export type ScmeCredentialStatus =
  | 'registered'
  | 'validated'
  | 'active'
  | 'rotating'
  | 'suspended'
  | 'revoked'
  | 'retired';

export type ScmeVersionStatus =
  | 'staging'
  | 'validated'
  | 'active'
  | 'previous'
  | 'disabled'
  | 'destroyed'
  | 'rolled_back';

export type ScmeLifecycleStage =
  | 'DISCOVER'
  | 'REGISTER'
  | 'CLASSIFY'
  | 'ASSIGN_OWNERSHIP'
  | 'STORE_SECURELY'
  | 'VALIDATE'
  | 'ACTIVATE'
  | 'MONITOR'
  | 'ROTATE'
  | 'ROLLBACK'
  | 'SUSPEND'
  | 'RESUME'
  | 'REVOKE'
  | 'RETIRE';

export type ScmeRotationStrategy = 'overlapping' | 'non_overlapping';
export type ScmeRotationTrigger = 'scheduled' | 'manual' | 'emergency';

export type ScmeSecurityAlertSeverity = 'low' | 'medium' | 'high' | 'critical';
export type ScmeSecurityAlertType =
  | 'unauthorized_access_attempt'
  | 'cross_tenant_access_violation'
  | 'unregistered_workload_attempt'
  | 'wrong_environment_attempt'
  | 'credential_expiring_soon'
  | 'credential_expired'
  | 'validation_failure'
  | 'rotation_failure'
  | 'compromise_emergency_revocation'
  | 'missing_access_policy_attempt'
  | 'workload_binding_violation';

export interface ScmeCredentialOwnerRecord {
  id: string;
  ownerClassification: ScmeOwnerClassification;
  ownerIdentifier: string;
  displayName: string;
  ownerTeam: string;
  contactEmail?: string;
  tenantId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScmeRotationPolicyRecord {
  id: string;
  policyName: string;
  credentialType: ScmeCredentialType;
  environment: ScmeEnvironment;
  rotationIntervalDays: number;
  overlapWindowSeconds: number;
  strategy: ScmeRotationStrategy;
  requirePiamApproval: boolean;
  requireProviderValidation: boolean;
  autoRetireOldVersion: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ScmeIntegrationRecord {
  id: string;
  serviceName: string;
  displayName: string;
  workloadIdentity: string;
  allowedEnvironments: ScmeEnvironment[];
  allowedClassifications: ScmeOwnerClassification[];
  credentialTypes: ScmeCredentialType[];
  keylessOnly: boolean;
  status: 'active' | 'suspended' | 'deprecated';
  adapterMode: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export type ScmeWorkloadBindingStatus = 'active' | 'suspended' | 'revoked';

/**
 * Verifiable binding between an authenticated runtime workload identity
 * (shared or dedicated) and a specific school instance.
 * Never carries plaintext secrets.
 */
export interface ScmeSchoolWorkloadBindingRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  consumingService: string;
  workloadIdentity: string;
  environment: ScmeEnvironment;
  status: ScmeWorkloadBindingStatus;
  securityDbCredentialId?: string | null;
  cryptoKeyCredentialId?: string | null;
  allowedCredentialIds: string[];
  allowedPurposes: string[];
  maxLeaseSeconds: number;
  approvedSecurityDbResourceRef?: string | null;
  approvedCryptoKeyRef?: string | null;
  bindingFingerprint: string;
  piamApprovalId?: string | null;
  createdBy: string;
  registeredBy?: string;
  createdAt: string;
  updatedAt: string;
  lastVerifiedAt: string | null;
  suspendedAt: string | null;
  suspensionReason: string | null;
  revokedAt: string | null;
  revocationReason: string | null;
}

/**
 * Metadata-only credential registry record.
 * NEVER contains plaintext secret values.
 */
export interface ScmeCredentialRecord {
  id: string;
  credentialName: string;
  displayName: string;
  credentialType: ScmeCredentialType;
  ownerClassification: ScmeOwnerClassification;
  ownerIdentifier: string;
  ownerTeam: string;
  tenantId: string | null;
  applicationId: string | null;
  consumingServices: string[];
  environment: ScmeEnvironment;
  storageBackend: ScmeStorageBackend;
  secretResourceRef: string;
  kmsKeyResource: string | null;
  activeVersionId: string | null;
  activeVersionNumber: number;
  previousVersionId: string | null;
  status: ScmeCredentialStatus;
  lifecycleStage: ScmeLifecycleStage;
  rotationPolicyId: string | null;
  originMode: 'externally_issued' | 'internally_generated' | 'keyless_impersonation' | 'legacy_mapped';
  purpose: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastValidatedAt: string | null;
  lastRotatedAt: string | null;
  lastAccessedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  revocationReason: string | null;
  metadata: Record<string, string | number | boolean | null>;
}

export interface ScmeCredentialVersionRecord {
  id: string;
  credentialId: string;
  versionNumber: number;
  backendVersionRef: string;
  storageBackend: ScmeStorageBackend;
  keyVersionOrKmsRef: string | null;
  checksumSha256: string;
  status: ScmeVersionStatus;
  createdBy: string;
  createdAt: string;
  validatedAt: string | null;
  activatedAt: string | null;
  retiredAt: string | null;
  overlapExpiresAt: string | null;
  validationSummary?: string | null;
}

export interface ScmeAccessPolicyRecord {
  id: string;
  policyName: string;
  consumingService: string;
  workloadIdentity: string;
  credentialId: string | null;
  credentialType: ScmeCredentialType | null;
  ownerClassification: ScmeOwnerClassification;
  tenantId: string | null;
  environment: ScmeEnvironment;
  allowedPurposes: string[];
  requirePiam: boolean;
  maxLeaseSeconds: number;
  active: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ScmeLifecycleOperationRecord {
  id: string;
  credentialId: string;
  operationType: ScmeLifecycleStage;
  idempotencyKey: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'rolled_back';
  actor: string;
  actorRole: string;
  piamApprovalId: string | null;
  correlationId: string;
  startedAt: string;
  completedAt: string | null;
  previousVersionId: string | null;
  targetVersionId: string | null;
  errorCode: string | null;
  summary: string;
}

export interface ScmeSecurityAlertRecord {
  id: string;
  alertType: ScmeSecurityAlertType;
  severity: ScmeSecurityAlertSeverity;
  credentialId: string | null;
  credentialName: string | null;
  tenantId: string | null;
  environment: ScmeEnvironment | null;
  actorOrWorkload: string;
  message: string;
  correlationId: string;
  acknowledged: boolean;
  createdAt: string;
}

export interface ScmeCredentialDependencyRecord {
  id: string;
  credentialId: string;
  consumingService: string;
  workloadIdentity: string | null;
  dependencyType: 'runtime_service' | 'scheduled_job' | 'webhook_receiver' | 'integration_adapter' | 'database_connector';
  criticality: 'low' | 'medium' | 'high' | 'critical';
  environment: ScmeEnvironment;
  tenantId: string | null;
  accessCount: number;
  lastAccessedAt: string | null;
  notes?: string | null;
  registeredBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ScmeAccessEventRecord {
  id: string;
  credentialId: string | null;
  credentialName: string | null;
  actorIdentity: string;
  workloadIdentity: string | null;
  consumingService: string | null;
  operation: string;
  outcome: 'ALLOWED' | 'DENIED' | 'FAILED' | 'ALERT';
  denialReason: string | null;
  environment: ScmeEnvironment;
  tenantId: string | null;
  correlationId: string;
  piamApprovalId: string | null;
  redactedMetadata: Record<string, string | number | boolean | null>;
  createdAt: string;
}

export interface ScmeExpiryMonitoringItem {
  credentialId: string;
  credentialName: string;
  displayName: string;
  environment: ScmeEnvironment;
  ownerClassification: ScmeOwnerClassification;
  tenantId: string | null;
  status: ScmeCredentialStatus;
  expiresAt: string | null;
  lastRotatedAt: string | null;
  rotationIntervalDays: number | null;
  nextRotationDueAt: string | null;
  healthState: 'healthy' | 'expiring_soon' | 'expired' | 'rotation_due' | 'suspended' | 'revoked' | 'unvalidated';
  daysUntilExpiry: number | null;
  daysUntilRotationDue: number | null;
  dependencyCount: number;
}

export interface ScmeExpiryMonitoringSummary {
  evaluatedAt: string;
  expiryWarningDays: number;
  expiredCount: number;
  expiringSoonCount: number;
  rotationDueCount: number;
  healthyCount: number;
  suspendedCount: number;
  revokedCount: number;
  items: ScmeExpiryMonitoringItem[];
}

export interface ScmeActorContext {
  actorId: string;
  actorRole: string;
  permissions: readonly string[];
  principalType?: 'platform_admin' | 'internal_service';
  authMethod?: string;
  sessionId?: string;
  mfaVerified?: boolean;
  workloadIdentity?: string;
  ipAddress?: string;
  correlationId?: string;
}

export interface ScmePiamApprovalContext {
  approvalId: string;
  approverId: string;
  approverRole?: string;
  requesterId: string;
  operationType?: 'secret_rotation_privileged' | 'scme_secret_revocation_emergency' | 'scme_policy_mutation';
  targetCredentialId?: string;
  mfaVerified: boolean;
  approvedAt: string;
  expiresAt: string;
  justification?: string;
  emergencyOverride?: boolean;
  status?: 'verified' | 'consumed' | 'expired';
  consumedAt?: string | null;
}

export type ScmeInitializationState =
  | 'uninitialized'
  | 'initializing'
  | 'ready'
  | 'failed'
  | 'dev_ephemeral';

export interface ScmeInitializationReport {
  state: ScmeInitializationState;
  mode: 'durable_postgres' | 'dev_ephemeral';
  requireDurableHydration: boolean;
  dbConnectivityVerified: boolean;
  migrationsVerified: boolean;
  highestScmeMigrationVersion: number | null;
  missingTables: string[];
  missingMigrations: number[];
  hydratedRecordCounts: {
    credentials: number;
    versions: number;
    accessPolicies: number;
    rotationPolicies: number;
    integrations: number;
    approvals: number;
    dependencies: number;
    securityAlerts: number;
    accessEvents: number;
  };
  initializedAt: string | null;
  lastAttemptAt: string | null;
  durationMs: number | null;
  failureReason: string | null;
  outboxSchemaVerified?: boolean;
  startupOutboxRecovery?: {
    expiredLeasesReclaimed: number;
    pendingBacklogDiscovered: number;
    deliveredDuringStartup: number;
    remainingPending: number;
    workerStarted: boolean;
  };
}

export type ScmeOutboxEventType =
  | 'access_event'
  | 'security_alert'
  | 'dependency_access'
  | 'audit_record'
  | 'approval_issued'
  | 'approval_consumed'
  | 'access_policy_upsert'
  | 'rotation_policy_upsert'
  | 'integration_upsert'
  | 'credential_lifecycle_telemetry';

export type ScmeOutboxEventCategory =
  | 'mandatory_security'
  | 'security_audit'
  | 'lifecycle_governance'
  | 'operational_telemetry';

export type ScmeOutboxDeliveryStatus =
  | 'pending'
  | 'processing'
  | 'retry_scheduled'
  | 'delivered'
  | 'failed_permanent'
  | 'quarantined';

export type ScmeOutboxFailureClassification =
  | 'db_connection_transient'
  | 'transaction_failure'
  | 'schema_mismatch'
  | 'permission_denied'
  | 'invalid_payload'
  | 'destination_failure'
  | 'idempotency_conflict'
  | 'lease_expired'
  | 'permanent_validation';

export type ScmeEventDurabilityState =
  | 'created_in_memory'
  | 'persisted_to_outbox'
  | 'delivered'
  | 'rejected_db_unavailable';

export interface ScmeOutboxEnqueueInput {
  eventId: string;
  eventType: ScmeOutboxEventType;
  eventCategory: ScmeOutboxEventCategory;
  schemaVersion?: number;
  tenantId?: string | null;
  applicationId?: string | null;
  credentialExternalId?: string | null;
  correlationId: string;
  causationId?: string | null;
  dedupKey: string;
  sanitizedPayload: Record<string, unknown>;
  maxAttempts?: number;
  createdAt?: string;
}

export interface ScmeOutboxRecord {
  eventId: string;
  eventType: ScmeOutboxEventType;
  eventCategory: ScmeOutboxEventCategory;
  schemaVersion: number;
  tenantId: string | null;
  applicationId: string | null;
  credentialExternalId: string | null;
  correlationId: string;
  causationId: string | null;
  dedupKey: string;
  sanitizedPayload: Record<string, unknown>;
  deliveryStatus: ScmeOutboxDeliveryStatus;
  attemptCount: number;
  maxAttempts: number;
  lastAttemptAt: string | null;
  nextRetryAt: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  lastFailureClassification: ScmeOutboxFailureClassification | null;
  lastFailureSummary: string | null;
  deliveredAt: string | null;
  quarantinedAt: string | null;
  retentionExpiresAt: string | null;
  archivedAt: string | null;
  archiveReference: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScmeOutboxAcceptanceResult {
  eventId: string;
  dedupKey: string;
  durabilityState: ScmeEventDurabilityState;
  accepted: boolean;
  deduplicated: boolean;
  committedAt: string | null;
  failureClassification?: ScmeOutboxFailureClassification;
  safeError?: string;
}

export interface ScmeOutboxMetrics {
  durableBackendEnabled: boolean;
  databaseReachable: boolean;
  outboxSchemaReady: boolean;
  pendingCount: number;
  processingCount: number;
  retryScheduledCount: number;
  deliveredCount: number;
  failedPermanentCount: number;
  quarantinedCount: number;
  oldestPendingAgeMs: number | null;
  expiredLeaseReclaimedTotal: number;
  outboxPersistenceErrors: number;
  backlogGrowthRatePerMin: number;
  backlogThresholdStatus: 'normal' | 'warning' | 'critical';
  workerId: string | null;
  workerRunning: boolean;
  workerHealthy: boolean;
  workerHeartbeatAt: string | null;
  lastSuccessfulDeliveryAt: string | null;
}

export type ScmePersistenceFailureKind =
  | 'unavailable'
  | 'timeout'
  | 'authentication'
  | 'constraint'
  | 'query'
  | 'unknown';

export type ScmePersistenceOperationType =
  | 'access_event'
  | 'security_alert'
  | 'dependency_access'
  | 'metadata_sync';

export interface ScmePersistenceFailureEntry {
  id: string;
  operationType: ScmePersistenceOperationType;
  entityId: string;
  attempts: number;
  maxAttempts: number;
  failureKind: ScmePersistenceFailureKind;
  failureClassification?: ScmeOutboxFailureClassification;
  firstFailedAt: string;
  lastFailedAt: string;
  nextRetryAt: string | null;
  status: 'retrying' | 'unresolved' | 'quarantined' | 'failed_permanent';
  safeSummary: string;
}

export interface ScmePersistenceHealthReport {
  status: 'healthy' | 'degraded';
  durabilityMode?: 'durable_postgres_outbox' | 'dev_ephemeral_memory';
  totalAttempted: number;
  totalSucceeded: number;
  totalRetried: number;
  totalFailed: number;
  pendingRetryCount: number;
  unresolvedCount: number;
  lastFailureAt: string | null;
  lastFailureKind: ScmePersistenceFailureKind | null;
  lastRecoveredAt: string | null;
  unresolvedItems: ScmePersistenceFailureEntry[];
  outboxMetrics?: ScmeOutboxMetrics;
}

export type ScmeStoragePolicyExceptionCode =
  | 'LEGACY_VAULT_MIGRATION_BRIDGE'
  | 'APPROVED_LOCAL_VAULT_EXCEPTION';

export interface ScmeStoragePolicyException {
  exceptionCode: ScmeStoragePolicyExceptionCode;
  justification: string;
  approvedBy: string;
  ticketRef?: string;
  expiresAt?: string;
}

export interface ScmeDashboardSummary {
  totalCredentials: number;
  byStatus: Record<ScmeCredentialStatus, number>;
  byEnvironment: Record<ScmeEnvironment, number>;
  activeIntegrations: number;
  accessPoliciesCount: number;
  rotationPoliciesCount: number;
  pendingApprovalsCount: number;
  expiringSoonCount: number;
  expiredCount: number;
  rotationDueCount: number;
  totalDependenciesCount: number;
  openSecurityAlerts: number;
  overallReadiness: 'ready' | 'degraded' | 'not_ready';
  initializationState?: ScmeInitializationState;
  persistenceStatus?: 'healthy' | 'degraded';
  unresolvedPersistenceFailures?: number;
  evaluatedAt: string;
}

export interface ScmeAccessAuthorizationRequest {
  credentialId: string;
  consumingService: string;
  workloadIdentity: string;
  environment: ScmeEnvironment;
  tenantId?: string | null;
  schoolId?: string | null;
  applicationInstanceId?: string | null;
  /** Cryptographically signed short-lived tenant-bound workload assertion (`scme_wba_v1.*`). */
  workloadAssertion?: string;
  purpose: string;
  piamApproval?: ScmePiamApprovalContext;
  correlationId?: string;
}

export interface ScmeAccessAuthorizationResult {
  authorized: true;
  credentialId: string;
  credentialName: string;
  versionId: string;
  versionNumber: number;
  storageBackend: ScmeStorageBackend;
  backendVersionRef: string;
  leaseId: string;
  leaseExpiresAt: string;
  matchedPolicyId?: string | null;
  verifiedTenantId?: string | null;
  verifiedApplicationInstanceId?: string | null;
  verifiedBindingId?: string | null;
  /**
   * Authorized single-use resolver for server-side consuming workloads.
   * Never serialized into JSON API responses or persisted to disk/database.
   */
  resolveSecretValue?: () => Promise<string>;
}

export interface ScmeExternalValidatorResult {
  valid: boolean;
  providerReference?: string;
  summary: string;
  errorCode?: string;
}

export type ScmeExternalCredentialValidator = (input: {
  credential: ScmeCredentialRecord;
  candidateSecretValue: string;
  versionNumber: number;
}) => Promise<ScmeExternalValidatorResult>;

export type ScmeConsumerCompatibilityVerifier = (input: {
  credential: ScmeCredentialRecord;
  candidateVersionId: string;
  consumingServices: string[];
}) => Promise<{ compatible: boolean; summary: string }>;

export interface ScmeReadinessComponent {
  status: 'ready' | 'degraded' | 'not_configured';
  detail: string;
  adapterImplemented?: boolean;
  adapterConfigured?: boolean;
  serviceReachable?: boolean | null;
  iamAccessVerified?: boolean | null;
  kmsConfigured?: boolean;
  kmsVerified?: boolean | null;
  iamViolations?: string[];
}

export interface ScmeReadinessReport {
  service: 'curriculum-scme';
  environment?: ScmeEnvironment;
  runtimeServiceAccount: string | null;
  gcpProjectId: string | null;
  gcpRegion: string | null;
  overallStatus: 'ready' | 'degraded' | 'not_ready';
  evaluatedAt: string;
  productionPolicyEnforced?: boolean;
  initialization?: ScmeInitializationReport;
  persistenceHealth?: ScmePersistenceHealthReport;
  components: {
    localVault: ScmeReadinessComponent;
    cloudKms: ScmeReadinessComponent;
    auditSigningKms: ScmeReadinessComponent;
    secretManager: ScmeReadinessComponent;
    piamAdapter: ScmeReadinessComponent;
    auditLedger: ScmeReadinessComponent;
    postgresqlRegistry: ScmeReadinessComponent;
  };
  integrationsRegistered: number;
  activeCredentials: number;
}
