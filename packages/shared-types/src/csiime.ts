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
  | 'CLOUD_BUILD_APPROVAL_PENDING'
  /** Legacy Migration 059 DB CHECK constraint alias for awaiting Cloud Build human approval. */
  | 'GITHUB_APPROVAL_PENDING'
  | 'APPROVED'
  | 'READY_TO_EXECUTE'
  | 'EXECUTION_PENDING'
  | 'EXECUTING'
  | 'PROVIDER_ACCEPTED'
  | 'VERIFYING'
  | 'COMPLETED'
  | 'BLOCKED'
  | 'FAILED'
  | 'EXPIRED'
  | 'RETRY_PENDING'
  | 'RECONCILIATION_REQUIRED'
  | 'MANUAL_RECOVERY_REQUIRED'
  | 'ROLLBACK_PENDING'
  | 'ROLLED_BACK'
  | 'CANCELLED';

/**
 * Authoritative two-dimensional school infrastructure isolation model.
 * Valid matrix:
 *   - shared    + central_supabase   -> shared_platform (no routine human approval after gates)
 *   - dedicated + shared_cloudsql    -> standalone_level_1 (mandatory human approval)
 *   - dedicated + dedicated_cloudsql -> standalone_level_2 (mandatory human approval)
 *   - shared    + dedicated_cloudsql -> REJECTED (invalid architecture)
 */
export type CloudRunIsolation = 'shared' | 'dedicated';

export type DatabaseIsolation = 'central_supabase' | 'shared_cloudsql' | 'dedicated_cloudsql';

export type SchoolArchitectureClassification =
  | 'shared_platform'
  | 'standalone_level_1'
  | 'standalone_level_2';

export interface ValidatedArchitectureScope {
  readonly cloudRunIsolation: CloudRunIsolation;
  readonly databaseIsolation: DatabaseIsolation;
  readonly databaseProvider: 'central_supabase_postgres' | 'shared_cloud_sql_allocation' | 'dedicated_cloud_sql_instance';
  readonly architectureClassification: SchoolArchitectureClassification;
  readonly isStandalone: boolean;
  readonly requiresHumanApproval: boolean;
}

export type CsIimeExecutionClassification =
  | 'DIRECT_SHARED_EXECUTION'
  | 'CLOUD_BUILD_GOVERNED_EXECUTION'
  /** Legacy Migration 059 DB CHECK constraint alias for Path B privileged Cloud Build execution (never executes on GitHub Actions). */
  | 'GITHUB_GOVERNED_EXECUTION'
  | 'BLOCKED_EXECUTION'
  | 'MANUAL_RECOVERY_REQUIRED';

export type CsIimeTargetApplication =
  | 'curriculum_flow'
  | 'curriculum_server'
  | 'shared_platform';

export type CsIimeInfrastructureArchitecture =
  | 'shared_multitenant'
  | 'dedicated_cloud_run_shared_project'
  | 'hybrid'
  | 'dedicated_gcp_project';

export type CsIimeProjectOwnershipScope =
  | 'platform_shared'
  | 'tenant_dedicated';

export type CsIimeGovernedOperationType =
  | 'tenant_record_creation'
  | 'tenant_schema_provisioning'
  | 'shared_database_migration'
  | 'shared_storage_prefix_or_bucket'
  | 'shared_tenant_configuration'
  | 'tenant_feature_enablement'
  | 'tenant_subdomain_routing'
  | 'tenant_custom_domain_verification'
  | 'shared_flow_capacity_read'
  | 'shared_flow_routine_autoscale_policy'
  | 'new_gcp_project_creation'
  | 'cloud_billing_association'
  | 'dedicated_school_cloud_run_service'
  | 'dedicated_school_cloud_sql_instance'
  | 'dedicated_school_infrastructure_bootstrap'
  | 'shared_flow_material_capacity_expansion'
  | 'central_curriculum_server_expansion'
  | 'privileged_iam_or_wif_modification'
  | 'privileged_infrastructure_script_apply'
  | 'privileged_payment_provider_onboarding'
  | 'cross_project_tenant_migration'
  | 'destructive_resource_decommission';

export interface CsIimeApprovalPolicy {
  readonly requiresPiam: boolean;
  readonly requiresGitHubEnvironmentApproval: boolean;
  readonly requiredGitHubEnvironment: string | null;
  readonly requiresCloudBuildHumanApproval?: boolean;
  readonly requiredCloudBuildTrigger?: string | null;
  readonly minimumReviewers: number;
  readonly preventSelfReview: boolean;
  readonly requiresSeparateDestructiveToken: boolean;
}

export interface CsIimePolicyDecision {
  readonly operationType: CsIimeGovernedOperationType;
  readonly targetApplication: CsIimeTargetApplication;
  readonly infrastructureArchitecture: CsIimeInfrastructureArchitecture;
  readonly cloudRunIsolation?: CloudRunIsolation;
  readonly databaseIsolation?: DatabaseIsolation;
  readonly architectureClassification?: SchoolArchitectureClassification;
  readonly classification: CsIimeExecutionClassification;
  readonly allowed: boolean;
  readonly requiresGitHubWorkflow: boolean;
  readonly requiresCloudBuildTrigger?: boolean;
  readonly requiresHumanApproval?: boolean;
  readonly executionTier?: 'shared_automated' | 'standalone_human_approved' | 'privileged_human_approved' | 'destructive_tier_c' | 'blocked';
  readonly approvalPolicy: CsIimeApprovalPolicy;
  readonly curriculumServerProtected: boolean;
  readonly rationale: string;
  readonly blockCode?: string;
}

export interface CsIimeExecutionContract {
  readonly contractId: string;
  readonly contractVersion: number;
  readonly contractHash: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly planHash: string;
  readonly operationType: CsIimeGovernedOperationType;
  readonly executionClassification:
    | 'DIRECT_SHARED_EXECUTION'
    | 'CLOUD_BUILD_GOVERNED_EXECUTION'
    | 'GITHUB_GOVERNED_EXECUTION';
  readonly targetApplication: CsIimeTargetApplication;
  readonly infrastructureArchitecture: CsIimeInfrastructureArchitecture;
  readonly cloudRunIsolation?: CloudRunIsolation;
  readonly databaseIsolation?: DatabaseIsolation;
  readonly databaseProvider?: string;
  readonly architectureClassification?: SchoolArchitectureClassification;
  readonly targetProjectId: string;
  readonly targetProjectOwnership: CsIimeProjectOwnershipScope;
  readonly region: string;
  readonly environment: 'ci' | 'staging' | 'production' | 'local';
  readonly tenantId: string | null;
  readonly schoolId: string | null;
  readonly applicationInstanceId: string | null;
  readonly migrationPlanHash: string | null;
  readonly scriptManifestHash: string | null;
  readonly scriptChecksums: Readonly<Record<string, string>>;
  readonly containerImageDigests: Readonly<Record<string, string>>;
  readonly estimatedMonthlyCostImpactNgn: number;
  readonly approvalPolicy: CsIimeApprovalPolicy;
  readonly approvalExpiry: string;
  readonly executionDeadline: string;
  readonly rollbackOrRecoveryStrategy: string;
  readonly idempotencyKey: string;
  readonly issuedBy: string;
  readonly issuedAt: string;
  readonly immutable: boolean;
}

/**
 * Authoritative WP3 Cloud Build Execution Request/Metadata Envelope.
 * Every privileged execution dispatched through CS-IIME carries these fields.
 */
export interface CsIimeCloudBuildExecutionContractEnvelope {
  readonly executionId: string;
  readonly requestingPrincipal: string;
  readonly callingServiceIdentity: string;
  readonly targetExecutionPlatform: 'GOOGLE_CLOUD_BUILD';
  readonly operationCategory: CsIimeGovernedOperationType;
  readonly resourceScope: {
    readonly projectId: string;
    readonly region: string;
    readonly targetApplication: CsIimeTargetApplication;
    readonly infrastructureArchitecture: CsIimeInfrastructureArchitecture;
    readonly cloudRunIsolation?: CloudRunIsolation;
    readonly databaseIsolation?: DatabaseIsolation;
    readonly architectureClassification?: SchoolArchitectureClassification;
  };
  readonly tenantBinding: {
    readonly tenantId: string | null;
    readonly schoolId: string | null;
    readonly applicationInstanceId: string | null;
  };
  readonly requestedPermissions: readonly string[];
  readonly approvalRequirements: {
    readonly requiresPiam: boolean;
    readonly requiresCloudBuildHumanApproval: boolean;
    readonly cloudBuildTriggerName: string;
    readonly minimumReviewers: number;
    readonly preventSelfReview: boolean;
    readonly requiresSeparateDestructiveToken: boolean;
  };
  readonly authorizationDecision: {
    readonly decision: 'APPROVED' | 'DENIED' | 'PENDING_HUMAN_APPROVAL';
    readonly authorizationMode?: 'automated_piam' | 'human_approval_piam' | 'denied';
    readonly piamApprovalId: string;
    readonly piamVerified: boolean;
    readonly automatedAuthorizationVerified?: boolean;
    readonly shellGovernanceVerified: boolean;
    readonly projectAuthorizationId: string | null;
  };
  readonly executionStatus: CsIimeGitHubWorkflowRunRecord['status'];
  readonly auditCorrelationId: string;
}

/**
 * Governed Path B Execution Run Record (persisted in Migration 059 durable ledger table).
 * All active executions target Google Cloud Build (`GOOGLE_CLOUD_BUILD`); legacy column
 * field names remain schema-compatible with Migration 059 without modifying SQL migrations 001-090.
 */
export interface CsIimeGitHubWorkflowRunRecord {
  readonly dispatchId: string;
  readonly executionId: string;
  readonly contractId: string;
  readonly contractHash: string;
  readonly workflowFile: string;
  readonly repository: string;
  readonly ref: string;
  readonly targetEnvironment: 'staging' | 'production';
  readonly githubEnvironment: string;
  readonly githubRunId: string | null;
  readonly githubRunUrl: string | null;
  readonly piamApprovalId: string;
  readonly piamVerified: boolean;
  readonly githubEnvironmentApproved: boolean;
  readonly approvedByEnvironmentReviewer: string | null;
  readonly status:
    | 'DISPATCH_PENDING'
    | 'CLOUD_BUILD_APPROVAL_PENDING'
    /** Legacy Migration 059 DB CHECK constraint alias. */
    | 'GITHUB_APPROVAL_PENDING'
    | 'READY_TO_EXECUTE'
    | 'EXECUTING'
    | 'VERIFYING'
    | 'COMPLETED'
    | 'FAILED'
    | 'EXPIRED'
    | 'REJECTED'
    | 'MANUAL_RECOVERY_REQUIRED';
  readonly cloudBuildStatus?:
    | 'DISPATCH_PENDING'
    | 'CLOUD_BUILD_APPROVAL_PENDING'
    | 'READY_TO_EXECUTE'
    | 'EXECUTING'
    | 'VERIFYING'
    | 'COMPLETED'
    | 'FAILED'
    | 'EXPIRED'
    | 'REJECTED'
    | 'MANUAL_RECOVERY_REQUIRED';
  readonly evidenceHash: string | null;
  readonly evidenceVerified: boolean;
  readonly evidenceSummary: Record<string, unknown> | null;
  readonly failureReason: string | null;
  readonly dispatchedBy: string;
  readonly dispatchedAt: string;
  readonly claimedByRunId?: string | null;
  readonly claimedAt?: string | null;
  readonly claimTokenHash?: string | null;
  readonly completedAt: string | null;
  readonly updatedAt: string;
  readonly executionPlatform?: 'GOOGLE_CLOUD_BUILD';
  readonly cloudBuildProjectId?: string | null;
  readonly cloudBuildRegion?: string | null;
  readonly cloudBuildTriggerName?: string | null;
  readonly cloudBuildConfigFile?: string | null;
  readonly cloudBuildOperationName?: string | null;
  readonly cloudBuildBuildId?: string | null;
  readonly cloudBuildLogUrl?: string | null;
  readonly auditCorrelationId?: string | null;
  readonly callingServiceIdentity?: string | null;
  readonly submissionAmbiguous?: boolean;
  readonly executionContractEnvelope?: CsIimeCloudBuildExecutionContractEnvelope | null;
}

export type CsIimeCloudBuildRunRecord = CsIimeGitHubWorkflowRunRecord;

export interface CsIimeGitHubVerifiedResourceEvidence {
  readonly resourceType: CsIimeResourceType;
  readonly resourceIdentifier: string;
  readonly providerResourceId: string;
  readonly verified: boolean;
  readonly observedConfigHash: string;
  readonly projectId?: string;
  readonly region?: string;
  readonly operation?: string;
  readonly providerOperationId?: string;
  readonly verificationMethod?: string;
  readonly observedAt?: string;
  readonly beforeState?: Record<string, unknown> | null;
  readonly afterState?: Record<string, unknown>;
}

export type CsIimeCloudBuildVerifiedResourceEvidence = CsIimeGitHubVerifiedResourceEvidence;

export interface CsIimeGitHubExecutionEvidence {
  readonly dispatchId: string;
  readonly contractId: string;
  readonly contractHash: string;
  readonly githubRunId: string;
  readonly githubRunUrl: string;
  readonly cloudBuildBuildId?: string;
  readonly cloudBuildLogUrl?: string;
  readonly cloudBuildServiceAccount?: string;
  readonly executionPlatform?: 'GOOGLE_CLOUD_BUILD';
  readonly auditCorrelationId?: string;
  readonly githubJobId?: string;
  readonly wifPrincipal?: string;
  readonly commitSha: string;
  readonly githubEnvironment: string;
  readonly environmentApproved: boolean;
  readonly piamApprovalId: string;
  readonly piamVerified: boolean;
  readonly executedOperations: readonly string[];
  readonly verifiedResources: readonly CsIimeGitHubVerifiedResourceEvidence[];
  readonly scriptChecksumsVerified: Readonly<Record<string, string>>;
  readonly containerDigestsDeployed: Readonly<Record<string, string>>;
  readonly outcome: 'succeeded' | 'failed' | 'manual_recovery_required';
  readonly completedAt: string;
  readonly evidenceHash: string;
  readonly evidenceSignature?: string;
}

export type CsIimeCloudBuildExecutionEvidence = CsIimeGitHubExecutionEvidence;

export interface CsIimeCapacitySnapshot {
  readonly snapshotId: string;
  readonly projectId: string;
  readonly region: string;
  readonly serviceTarget: 'curriculum-flow' | 'curriculum-server' | 'cloud-sql-shared' | 'gcs-shared' | 'custom-domains';
  readonly applicationFamily: CsIimeTargetApplication;
  readonly source: 'provider_observed' | 'telemetry_ingested' | 'caller_reported' | 'simulated_fixture';
  readonly configuredCapacity: number;
  readonly consumedCapacity: number;
  readonly reservedCapacity: number;
  readonly availableCapacity: number;
  readonly predictedPeakCapacity: number;
  readonly unit: 'instances' | 'vcpu' | 'connections' | 'gib' | 'domains' | 'tenants';
  readonly utilizationPercent: number;
  readonly saturationRisk: 'healthy' | 'elevated' | 'expansion_recommended' | 'critical';
  readonly activeTenantCount: number;
  readonly metadata: Record<string, unknown>;
  readonly observedAt: string;
}

export interface CsIimeWorkloadPlacementRecord {
  readonly placementId: string;
  readonly tenantId: string;
  readonly schoolId: string | null;
  readonly applicationInstanceId: string;
  readonly targetApplication: 'curriculum_flow';
  readonly curriculumServerIsolated: true;
  readonly placementMode:
    | 'shared_curriculum_flow'
    | 'shared_flow_scaled_pool'
    | 'dedicated_flow_cloud_run'
    | 'hybrid_workload'
    | 'dedicated_gcp_project';
  readonly projectId: string;
  readonly region: string;
  readonly cloudRunServiceName: string;
  readonly cloudRunServiceUrl: string | null;
  readonly pinnedImageDigest: string;
  readonly activeRevision: string | null;
  readonly previousStableRevision: string | null;
  readonly trafficAllocation: Readonly<Record<string, number>>;
  readonly databaseStrategy: 'shared_schema_multitenant' | 'dedicated_postgres_schema' | 'dedicated_database' | 'dedicated_gcp_project';
  readonly storageStrategy: 'shared_bucket_partition' | 'dedicated_regional_bucket' | 'hybrid';
  readonly expectedStudents: number;
  readonly expectedConcurrentUsers: number;
  readonly executionClassification: 'DIRECT_SHARED_EXECUTION' | 'GITHUB_GOVERNED_EXECUTION';
  readonly status: 'planned' | 'active' | 'migrating' | 'degraded' | 'decommissioned';
  readonly rationale: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CsIimeRouteVerificationEvidence {
  readonly verifier: string;
  readonly verifiedAt: string;
  readonly hostname: string;
  readonly expectedTarget: string;
  readonly dnsVerified: boolean;
  readonly dnsRecordsObserved: readonly string[];
  readonly dnsFailureReason?: string | null;
  readonly tlsVerified: boolean;
  readonly tlsSubjectAltNames?: readonly string[];
  readonly tlsIssuer?: string | null;
  readonly tlsFingerprint256?: string | null;
  readonly tlsValidTo?: string | null;
  readonly tlsFailureReason?: string | null;
  readonly targetHealthy?: boolean;
  readonly evidenceHash: string;
}

export interface CsIimeTenantWorkloadRoute {
  readonly routeId: string;
  readonly tenantId: string;
  readonly schoolId: string | null;
  readonly applicationInstanceId: string;
  readonly hostname: string;
  readonly routeType: 'platform_subdomain' | 'custom_school_domain';
  readonly placementId: string;
  readonly targetServiceName: string;
  readonly targetServiceUrl: string;
  readonly targetProjectId: string;
  readonly tlsStatus: 'pending' | 'verified' | 'failed';
  readonly verificationStatus: 'unverified' | 'verified' | 'failed';
  readonly active: boolean;
  readonly verifiedAt: string | null;
  readonly certificateExpiresAt?: string | null;
  readonly verificationEvidence?: CsIimeRouteVerificationEvidence | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CsIimeCostAttributionRecord {
  readonly recordId: string;
  readonly sourceRecordId?: string | null;
  readonly billingAccountId?: string | null;
  readonly billingPeriod: string;
  readonly projectId: string;
  readonly tenantId: string | null;
  readonly schoolId: string | null;
  readonly applicationInstanceId: string | null;
  readonly architectureTier: CsIimeInfrastructureArchitecture | 'central_control_plane';
  readonly evidenceSource:
    | 'gcp_billing_export'
    | 'resource_rate_projection'
    | 'manual_adjustment'
    | 'unallocated_shared'
    | 'unconfigured';
  readonly serviceDescription?: string | null;
  readonly skuDescription?: string | null;
  readonly currency?: string;
  readonly computeCostNgn: number;
  readonly databaseCostNgn: number;
  readonly storageCostNgn: number;
  readonly networkCostNgn: number;
  readonly creditsNgn?: number;
  readonly totalCostNgn: number;
  readonly unallocatedShared?: boolean;
  readonly monthlyBudgetCapNgn: number | null;
  readonly budgetUtilizationPercent: number | null;
  readonly alertLevel: 'healthy' | 'warning_80' | 'critical_95' | 'exceeded_100' | 'unconfigured';
  readonly anomalyDetected: boolean;
  readonly anomalyReason: string | null;
  readonly recordedAt: string;
}

export interface CsIimeCostSummary {
  readonly billingPeriod: string;
  readonly evidenceSource:
    | 'gcp_billing_export'
    | 'resource_rate_projection'
    | 'manual_adjustment'
    | 'unallocated_shared'
    | 'unconfigured';
  readonly totalPlatformCostNgn: number;
  readonly sharedWorkloadCostNgn: number;
  readonly dedicatedWorkloadCostNgn: number;
  readonly centralControlPlaneCostNgn: number;
  readonly unallocatedSharedCostNgn?: number;
  readonly trackedTenants: number;
  readonly warningBudgetCount: number;
  readonly criticalBudgetCount: number;
  readonly anomaliesDetected: number;
  readonly records: readonly CsIimeCostAttributionRecord[];
}

export type CsIimeProviderId =
  | 'gcp'
  | 'postgresql'
  | 'cloud_sql'
  | 'gcs'
  | 'cloud_run'
  | 'artifact_registry'
  | 'dns_registrar'
  | 'pubsub'
  | 'shell_script'
  | 'cloud_build';

export type CsIimeResourceType =
  | 'gcp_project'
  | 'cloud_billing_association'
  | 'project_api_service'
  | 'service_account'
  | 'iam_binding'
  | 'cloud_sql_instance'
  | 'cloud_sql_user'
  | 'postgresql_database'
  | 'postgresql_schema'
  | 'storage_bucket'
  | 'cloud_run_service'
  | 'cloud_run_job'
  | 'artifact_registry_repository'
  | 'wif_pool'
  | 'wif_provider'
  | 'dns_record'
  | 'pubsub_topic'
  | 'secret_metadata'
  | 'script_target'
  | 'cloud_build_run'
  | 'github_workflow_run';

export type CsIimeConcreteOperationName =
  | 'CREATE_PROJECT'
  | 'GET_PROJECT'
  | 'UPDATE_PROJECT'
  | 'ASSOCIATE_BILLING_ACCOUNT'
  | 'VERIFY_BILLING_ASSOCIATION'
  | 'ENABLE_PROJECT_APIS'
  | 'CREATE_SERVICE_ACCOUNT'
  | 'UPDATE_IAM_POLICY'
  | 'BIND_IAM_ROLE'
  | 'VERIFY_IAM_BINDING'
  | 'CREATE_CLOUD_SQL_INSTANCE'
  | 'CONFIGURE_CLOUD_SQL_INSTANCE'
  | 'CREATE_CLOUD_SQL_DATABASE'
  | 'CREATE_CLOUD_SQL_USER'
  | 'VERIFY_CLOUD_SQL_INSTANCE'
  | 'VERIFY_DATABASE_READINESS'
  | 'CREATE_ARTIFACT_REGISTRY'
  | 'CREATE_REQUIRED_BOOTSTRAP_RESOURCES'
  | 'VERIFY_INFRASTRUCTURE_BOOTSTRAP';

export type CsIimeIndependentVerificationStatus =
  | 'VERIFIED'
  | 'VERIFICATION_PENDING'
  | 'DRIFT_DETECTED'
  | 'FAILED';

export type CsIimeErrorCategory =
  | 'auth_denied'
  | 'not_found'
  | 'already_exists'
  | 'precondition_failed'
  | 'rate_limited'
  | 'transient_server_error'
  | 'timeout'
  | 'validation_error'
  | 'provider_unavailable'
  | 'unknown_error';

export type CsIimeOperationExecutionStatus =
  | 'PENDING'
  | 'EXECUTING'
  | 'PROVIDER_ACCEPTED'
  | 'VERIFICATION_PENDING'
  | 'VERIFIED'
  | 'DRIFT_DETECTED'
  | 'FAILED'
  | 'BLOCKED'
  | 'COMPENSATED'
  | 'MANUAL_RECOVERY_REQUIRED';

export interface CsIimeOperationDriftItem {
  readonly field: string;
  readonly expected: unknown;
  readonly observed: unknown;
  readonly severity: 'low' | 'medium' | 'high' | 'critical';
}

export interface CsIimeOperationVerificationReport {
  readonly status: CsIimeIndependentVerificationStatus;
  readonly verified: boolean;
  readonly verifier: string;
  readonly verifiedAt: string;
  readonly resourceType: CsIimeResourceType;
  readonly resourceIdentifier: string;
  readonly providerResourceId: string | null;
  readonly endpointCalled: string | null;
  readonly checks: readonly {
    readonly check: string;
    readonly passed: boolean;
    readonly detail: string;
  }[];
  readonly drift: readonly CsIimeOperationDriftItem[];
  readonly observedState: Record<string, unknown> | null;
  readonly observedConfigHash: string | null;
  readonly evidenceHash: string;
}

export interface CsIimeOperationExecutionRecord {
  readonly operationExecutionId: string;
  readonly parentWorkflowExecutionId: string | null;
  readonly operationName: CsIimeConcreteOperationName;
  readonly resourceType: CsIimeResourceType;
  readonly resourceIdentifier: string;
  readonly projectId: string;
  readonly region: string;
  readonly tenantId: string | null;
  readonly schoolId: string | null;
  readonly idempotencyKey: string;
  readonly authorizationReference: string | null;
  readonly piamApprovalId: string | null;
  readonly executionIdentity: string;
  readonly requestedBy: string;
  readonly status: CsIimeOperationExecutionStatus;
  readonly providerOperationId: string | null;
  readonly providerResourceId: string | null;
  readonly endpointCalled: string | null;
  readonly httpMethod: string | null;
  readonly reversible: boolean;
  readonly retryCount: number;
  readonly errorCategory: CsIimeErrorCategory | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly inputHash: string;
  readonly sanitizedInput: Record<string, unknown>;
  readonly verificationReport: CsIimeOperationVerificationReport | null;
  readonly telemetry: readonly CsIimeExecutionTelemetryEvent[];
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly updatedAt: string;
}

export interface CsIimeExecutionCheckpointRecord {
  readonly checkpointId: string;
  readonly workflowExecutionId: string;
  readonly workflowType: 'governed_project_provisioning' | 'operation_sequence';
  readonly projectId: string;
  readonly tenantId: string | null;
  readonly idempotencyKey: string;
  readonly currentStepNumber: number;
  readonly totalSteps: number;
  readonly currentStepKey: string;
  readonly status:
    | 'IN_PROGRESS'
    | 'COMPLETED'
    | 'FAILED'
    | 'BLOCKED'
    | 'VERIFICATION_PENDING'
    | 'COMPENSATION_REQUIRED'
    | 'MANUAL_RECOVERY_REQUIRED';
  readonly completedSteps: readonly {
    readonly stepNumber: number;
    readonly stepKey: string;
    readonly operationName: CsIimeConcreteOperationName | 'WORKFLOW_GATE';
    readonly status: 'COMPLETED' | 'SKIPPED' | 'FAILED' | 'VERIFICATION_PENDING';
    readonly reversible: boolean;
    readonly resourceIdentifier: string;
    readonly operationExecutionId: string | null;
    readonly verifiedAt: string | null;
    readonly evidenceHash: string | null;
  }[];
  readonly stateSnapshot: Record<string, unknown>;
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
  readonly updatedAt: string;
  readonly createdAt: string;
}

export interface CsIimeExecutionTelemetryEvent {
  readonly eventId: string;
  readonly timestamp: string;
  readonly operationName: string;
  readonly resourceType: string;
  readonly resourceIdentifier: string;
  readonly projectId: string;
  readonly executionId: string;
  readonly phase: 'authorize' | 'discover' | 'mutate' | 'poll_lro' | 'verify' | 'ledger' | 'compensate';
  readonly outcome: 'started' | 'succeeded' | 'failed' | 'blocked' | 'pending' | 'retrying';
  readonly durationMs: number;
  readonly httpStatus?: number | null;
  readonly providerOperationId?: string | null;
  readonly errorCategory?: CsIimeErrorCategory | null;
  readonly detail: string;
}

export interface CsIimeExecutionReadinessReport {
  readonly generatedAt: string;
  readonly projectId: string;
  readonly region: string;
  readonly productionReady: boolean;
  readonly readinessClassification: 'NOT_PRODUCTION_READY' | 'CONDITIONALLY_READY' | 'PRODUCTION_READY';
  readonly durableLedger: {
    readonly backend: 'postgresql' | 'in_memory';
    readonly productionFailClosedEnforced: boolean;
    readonly postgresqlConfigured: boolean;
    readonly migrationsAppliedVerified: boolean;
  };
  readonly coverage: {
    readonly totalRegisteredOperations: number;
    readonly operationsWithResourceAdapter: number;
    readonly operationsWithRealMutationLogic: number;
    readonly operationsWithIndependentVerification: number;
    readonly operationsWithDurableLedgerSupport: number;
    readonly operationsWithRecoveryCheckpoints: number;
    readonly operationsVerifiedAgainstLiveGcp: number;
  };
  readonly adapterMatrix: readonly {
    readonly operationName: CsIimeConcreteOperationName;
    readonly resourceType: CsIimeResourceType;
    readonly adapterRegistered: boolean;
    readonly mutationImplemented: boolean;
    readonly lroPollingSupported: boolean;
    readonly independentVerificationImplemented: boolean;
    readonly reversible: boolean;
    readonly liveGcpIntegrationStatus: 'VERIFIED' | 'UNVERIFIED';
    readonly endpointTemplate: string;
  }[];
  readonly identitySeparation: {
    readonly separateIdentitiesEnforced: boolean;
    readonly serviceAccountKeysProhibited: boolean;
    readonly wifRequiredForCiCd: boolean;
    readonly forbiddenBroadRolesBlocked: readonly string[];
    readonly approvedExecutionIdentities: readonly string[];
  };
  readonly blockingGaps: readonly string[];
}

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
  | 'OWNERSHIP_UNCERTAIN'
  | 'INSPECTION_DENIED'
  | 'UNKNOWN';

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

export interface CsIimeDiscoveryProvenance {
  readonly source: string;
  readonly inspectedAt: string;
  readonly confidence: 'HIGH' | 'MEDIUM' | 'LOW' | 'UNVERIFIED';
  readonly errorCode?: string;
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
  readonly provenance?: CsIimeDiscoveryProvenance;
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
    readonly inspectionDenied?: number;
    readonly unknown?: number;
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
  readonly executionClassification?: CsIimeExecutionClassification;
  readonly contractId?: string | null;
  readonly contractHash?: string | null;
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
  readonly contractId?: string | null;
  readonly contractHash?: string | null;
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
