/**
 * CS-IIME — Curriculum Server Infrastructure Execution, Script Intelligence
 * and Migration Coordination Engine — Canonical Shared Types & Contracts.
 *
 * Ownership boundaries (non-negotiable):
 *  - CFIPRE: Feature discovery, compatibility, dependencies, readiness.
 *  - FeatureProvisioningOrchestrator: Provisioning plans, feature lifecycle, run state.
 *  - CS-IIME: Actual infrastructure execution, script intelligence, migration
 *    coordination, resource verification, reconciliation, and durable execution evidence.
 *  - server/db/migrations.ts: Single authoritative PostgreSQL migration runner.
 *  - Central IAM / PIAM: Identity verification & privileged operation approval.
 */

export type CsIimeExecutionState =
  | 'DISCOVERED'
  | 'PLANNED'
  | 'VALIDATED'
  | 'AUTHORIZATION_PENDING'
  | 'APPROVED'
  | 'EXECUTION_PENDING'
  | 'EXECUTING'
  | 'PROVIDER_ACCEPTED'
  | 'VERIFYING'
  | 'COMPLETED'
  | 'BLOCKED'
  | 'FAILED'
  | 'RETRY_PENDING'
  | 'RECONCILIATION_REQUIRED'
  | 'ROLLBACK_PENDING'
  | 'ROLLED_BACK'
  | 'CANCELLED';

export type CsIimeProviderId =
  | 'gcp'
  | 'postgresql'
  | 'cloud_sql'
  | 'gcs'
  | 'cloud_run'
  | 'artifact_registry'
  | 'dns_registrar'
  | 'pubsub'
  | 'shell_script';

export type CsIimeResourceType =
  | 'gcp_project'
  | 'service_account'
  | 'iam_binding'
  | 'cloud_sql_instance'
  | 'postgresql_database'
  | 'postgresql_schema'
  | 'storage_bucket'
  | 'cloud_run_service'
  | 'cloud_run_job'
  | 'artifact_registry_repository'
  | 'dns_record'
  | 'pubsub_topic'
  | 'secret_metadata'
  | 'script_target';

export type CsIimeOperationType =
  | 'discover'
  | 'create'
  | 'update'
  | 'configure'
  | 'migrate'
  | 'deploy'
  | 'verify'
  | 'reconcile'
  | 'rollback'
  | 'decommission';

export type CsIimeReconciliationStatus =
  | 'MISSING'
  | 'COMPLIANT'
  | 'NON_COMPLIANT'
  | 'CONFLICTING'
  | 'ORPHANED'
  | 'OWNERSHIP_UNCERTAIN';

export type CsIimeVerificationLevel =
  | 'desired'
  | 'recorded'
  | 'provider_observed'
  | 'independently_verified';

export interface CsIimeDiscoveredResource {
  readonly provider: CsIimeProviderId;
  readonly resourceType: CsIimeResourceType;
  readonly resourceIdentifier: string;
  readonly projectId: string;
  readonly region: string;
  readonly tenantId: string | null;
  readonly schoolId: string | null;
  readonly ownershipVerified: boolean;
  readonly parentResourceId: string | null;
  readonly currentConfiguration: Record<string, unknown>;
  readonly desiredConfiguration?: Record<string, unknown>;
  readonly desiredConfigHash: string | null;
  readonly observedConfigHash: string;
  readonly lifecycleStatus: string;
  readonly verificationLevel: CsIimeVerificationLevel;
  readonly discoveredAt: string;
  readonly lastVerifiedAt: string | null;
  readonly evidenceSource: string;
  readonly evidenceRef: string;
}

export interface CsIimeReconciliationFinding {
  readonly resourceIdentifier: string;
  readonly resourceType: CsIimeResourceType;
  readonly provider: CsIimeProviderId;
  readonly status: CsIimeReconciliationStatus;
  readonly detail: string;
  readonly desiredConfigHash: string | null;
  readonly observedConfigHash: string | null;
  readonly ownershipVerified: boolean;
  readonly recommendedAction: string;
}

export interface CsIimeReconciliationReport {
  readonly reportId: string;
  readonly projectId: string;
  readonly tenantId: string | null;
  readonly reconciledAt: string;
  readonly findings: readonly CsIimeReconciliationFinding[];
  readonly summary: {
    readonly missing: number;
    readonly compliant: number;
    readonly nonCompliant: number;
    readonly conflicting: number;
    readonly orphaned: number;
    readonly ownershipUncertain: number;
  };
}

export interface CsIimeProjectAuthorizationRecord {
  readonly authorizationId: string;
  readonly projectId: string;
  readonly projectNumber: string;
  readonly organizationOrFolder: string | null;
  readonly ownershipScope: 'platform' | 'tenant_dedicated';
  readonly tenantId: string | null;
  readonly schoolId: string | null;
  readonly approvedOperations: readonly CsIimeOperationType[];
  readonly approvedResourceTypes: readonly CsIimeResourceType[];
  readonly billingConstraint: string;
  readonly piamApprovalId: string | null;
  readonly approvalEvidenceHash: string;
  readonly approvedBy: string;
  readonly status: 'active' | 'expired' | 'revoked';
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly revocationReason: string | null;
}

export interface CsIimePlanStepSpec {
  readonly stepKey: string;
  readonly sequence: number;
  readonly provider: CsIimeProviderId;
  readonly resourceType: CsIimeResourceType;
  readonly resourceIdentifier: string;
  readonly operation: CsIimeOperationType;
  readonly dependsOn: readonly string[];
  readonly adapterOrScriptRef: string;
  readonly requiredPermissions: readonly string[];
  readonly requiresHumanApproval: boolean;
  readonly requiresPiam: boolean;
  readonly destructive: boolean;
  readonly expectedConfiguration: Record<string, unknown>;
  readonly verificationProcedure: string;
  readonly recoveryStrategy: string;
  readonly rollbackSupported: boolean;
}

export interface CsIimeExecutionPlan {
  readonly planId: string;
  readonly planVersion: number;
  readonly planHash: string;
  readonly parentProvisioningRunId: string | null;
  readonly tenantId: string | null;
  readonly applicationInstanceId: string | null;
  readonly schoolId: string | null;
  readonly projectId: string;
  readonly environment: 'ci' | 'staging' | 'production' | 'local';
  readonly immutable: boolean;
  readonly requiresPiam: boolean;
  readonly requiresProjectCreationApproval: boolean;
  readonly status: 'PLANNED' | 'VALIDATED' | 'APPROVED' | 'CANCELLED' | 'SUPERSEDED';
  readonly steps: readonly CsIimePlanStepSpec[];
  readonly createdBy: string;
  readonly createdAt: string;
  readonly approvedAt: string | null;
}

export interface CsIimeVerificationEvidence {
  readonly verified: boolean;
  readonly verifier: string;
  readonly verifiedAt: string;
  readonly resourceIdentifier: string;
  readonly providerResourceId: string | null;
  readonly verificationLevel: CsIimeVerificationLevel;
  readonly checks: readonly {
    readonly check: string;
    readonly passed: boolean;
    readonly detail: string;
  }[];
  readonly observedConfigHash: string | null;
  readonly evidenceHash: string;
}

export interface CsIimeStepExecutionRecord {
  readonly stepId: string;
  readonly executionId: string;
  readonly stepKey: string;
  readonly sequence: number;
  readonly provider: CsIimeProviderId;
  readonly resourceType: CsIimeResourceType;
  readonly resourceIdentifier: string;
  readonly operation: CsIimeOperationType;
  readonly adapterOrScriptRef: string;
  readonly inputHash: string;
  readonly outputReference: string | null;
  readonly providerOperationId: string | null;
  readonly status: CsIimeExecutionState;
  readonly attemptNumber: number;
  readonly retryable: boolean;
  readonly rollbackSupported: boolean;
  readonly verificationResult: CsIimeVerificationEvidence | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface CsIimeExecutionRunRecord {
  readonly executionId: string;
  readonly parentProvisioningRunId: string | null;
  readonly planId: string;
  readonly planVersion: number;
  readonly planHash: string;
  readonly tenantId: string | null;
  readonly applicationInstanceId: string | null;
  readonly schoolId: string | null;
  readonly targetProjectId: string;
  readonly provider: CsIimeProviderId;
  readonly operationType: CsIimeOperationType;
  readonly lifecycleStatus: CsIimeExecutionState;
  readonly idempotencyKey: string;
  readonly authorizationReference: string | null;
  readonly approvalReference: string | null;
  readonly executionIdentity: string;
  readonly retryCount: number;
  readonly maxRetries: number;
  readonly failureCode: string | null;
  readonly failureDetails: string | null;
  readonly steps: readonly CsIimeStepExecutionRecord[];
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CsIimeExecutionLease {
  readonly leaseKey: string;
  readonly executionId: string;
  readonly holderIdentity: string;
  readonly acquiredAt: string;
  readonly expiresAt: string;
}

export interface CsIimeIamChangeRegisterEntry {
  readonly entryId: string;
  readonly principal: string;
  readonly purpose: string;
  readonly permissionOrRole: string;
  readonly resourceScope: string;
  readonly duration: 'temporary' | 'permanent';
  readonly expiryOrReviewDate: string;
  readonly approver: string;
  readonly executionReference: string;
  readonly verificationEvidence: string | null;
  readonly removalProcedure: string;
  readonly status: 'proposed' | 'approved' | 'applied' | 'verified' | 'revoked';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CsIimeAuditEvent {
  readonly eventId: string;
  readonly executionId: string | null;
  readonly planId: string | null;
  readonly tenantId: string | null;
  readonly targetProjectId: string | null;
  readonly requestedBy: string;
  readonly authorizedBy: string | null;
  readonly executionIdentity: string;
  readonly action: string;
  readonly adapterOrScriptVersion: string | null;
  readonly resourceIdentifier: string | null;
  readonly verificationOutcome: 'passed' | 'failed' | 'not_applicable';
  readonly outcome: 'succeeded' | 'failed' | 'blocked' | 'reconciliation_required';
  readonly details: Record<string, unknown>;
  readonly previousEventHash: string;
  readonly eventHash: string;
  readonly createdAt: string;
}

export interface CsIimeScriptStaticAnalysis {
  readonly scriptId: string;
  readonly repositoryPath: string;
  readonly sha256Checksum: string;
  readonly analyzedAt: string;
  readonly gcpCommands: readonly string[];
  readonly postgresCommands: readonly string[];
  readonly dockerCommands: readonly string[];
  readonly packageManagerOps: readonly string[];
  readonly fileSystemMutations: readonly string[];
  readonly envVarDependencies: readonly string[];
  readonly secretAccessPatterns: readonly string[];
  readonly iamChanges: readonly string[];
  readonly resourceCreations: readonly string[];
  readonly resourceModifications: readonly string[];
  readonly resourceDeletions: readonly string[];
  readonly networkAccess: readonly string[];
  readonly externalDependencies: readonly string[];
  readonly destructiveClassification: 'read_only' | 'non_destructive_mutation' | 'destructive_mutation';
  readonly hasUnsafeEvalOrInterpolation: boolean;
}

export interface CsIimeProviderAdapterContext {
  readonly executionId: string;
  readonly stepKey: string;
  readonly projectId: string;
  readonly region: string;
  readonly tenantId: string | null;
  readonly schoolId: string | null;
  readonly applicationInstanceId: string | null;
  readonly executionIdentity: string;
  readonly idempotencyKey: string;
  readonly authorizationId: string;
  readonly piamApprovalId: string | null;
  readonly dryRun: boolean;
}

export interface CsIimeProviderOperationResult {
  readonly status: 'PROVIDER_ACCEPTED' | 'COMPLETED' | 'FAILED' | 'RECONCILIATION_REQUIRED' | 'UNAVAILABLE';
  readonly providerOperationId: string | null;
  readonly providerResourceId: string | null;
  readonly outputReference: string | null;
  readonly retryable: boolean;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly metadata: Record<string, unknown>;
}

export interface CsIimeProviderRollbackResult {
  readonly supported: boolean;
  readonly rolledBack: boolean;
  readonly providerOperationId: string | null;
  readonly status: 'ROLLED_BACK' | 'ROLLBACK_UNSUPPORTED' | 'FAILED';
  readonly detail: string;
  readonly forwardRecoveryProcedure: string;
}

export interface CsIimeProviderAdapter {
  readonly providerId: CsIimeProviderId;
  readonly adapterVersion: string;
  readonly supportedResourceTypes: readonly CsIimeResourceType[];

  discover(input: {
    projectId: string;
    region: string;
    resourceType: CsIimeResourceType;
    resourceIdentifier?: string;
    tenantId?: string | null;
  }): Promise<CsIimeDiscoveredResource[]>;

  validate(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext): Promise<{
    valid: boolean;
    errors: string[];
  }>;

  plan(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext): Promise<{
    action: 'create' | 'update' | 'noop' | 'migrate' | 'verify' | 'decommission';
    summary: string;
    expectedConfigHash: string;
    rollbackSupported: boolean;
  }>;

  execute(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext): Promise<CsIimeProviderOperationResult>;

  verify(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext, providerResourceId?: string | null): Promise<CsIimeVerificationEvidence>;

  reconcile(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext, providerOperationId?: string | null): Promise<{
    outcome: 'succeeded' | 'failed' | 'partial' | 'unknown';
    observedResource: CsIimeDiscoveredResource | null;
    verification: CsIimeVerificationEvidence | null;
    detail: string;
  }>;

  rollback?(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext, providerResourceId?: string | null): Promise<CsIimeProviderRollbackResult>;

  getOperationStatus(input: {
    projectId: string;
    region: string;
    providerOperationId: string;
  }): Promise<{
    providerOperationId: string;
    state: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED' | 'UNKNOWN';
    error?: string;
  }>;
}
