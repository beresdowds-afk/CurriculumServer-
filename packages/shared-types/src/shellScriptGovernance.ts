/**
 * Canonical shared types for Curriculum Server Shell Script Governance,
 * CS-IIME Execution Eligibility Enforcement, CFIPRE Readiness Binding,
 * Provisioning Orchestrator Integration, and Cloud Build Controlled Execution.
 *
 * Governance Invariant:
 *   Inventory & classification records are ASSESSMENT METADATA ONLY —
 *   never an unrestricted execution allow-list. CS-IIME enforces execution
 *   eligibility, CFIPRE enforces provisioning readiness, and Google Cloud Build
 *   is the exclusive automation and controlled execution plane.
 */

export type ShellScriptRiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type ShellScriptCanonicalClassification =
  | 'READ_ONLY'
  | 'VALIDATION'
  | 'CONFIGURATION'
  | 'PROVISIONING'
  | 'MODIFICATION'
  | 'DESTRUCTIVE'
  | 'MIGRATION';

export type ShellScriptEligibilityOutcome =
  | 'ELIGIBLE'
  | 'INELIGIBLE'
  | 'REQUIRES_APPROVAL'
  | 'REQUIRES_REVALIDATION'
  | 'REJECTED';

export type ShellScriptOperation =
  | 'audit'
  | 'verify'
  | 'dry_run'
  | 'apply'
  | 'migrate'
  | 'seed';

export type ShellScriptTargetEnvironment = 'ci' | 'staging' | 'production';

export type ShellScriptDatabaseProvider =
  | 'none'
  | 'supabase_postgres'
  | 'gcp_cloudsql_dedicated';

export type ShellScriptAutoExecPolicy =
  | 'CLOUD_BUILD_READ_ONLY_AUDIT'
  | 'CONTROLLED_DRY_RUN_OR_APPROVED_APPLY'
  | 'DRY_RUN_ONLY_AUTOMATIC_APPLY_REQUIRES_APPROVAL'
  | 'MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED'
  | 'PROHIBITED_BATCH_MANUAL_APPROVAL_ONLY'
  | 'BLOCKED_UNTIL_OVERLAP_RESOLVED'
  | 'BLOCKED_UNCLASSIFIED';

export type ShellScriptDriftStatus =
  | 'MATCHES_BASELINE'
  | 'MODIFIED_RE_REVIEW_REQUIRED'
  | 'NEW_NOT_IN_BASELINE'
  | 'MISSING_OR_RENAMED'
  | 'NO_BASELINE';

export type ShellScriptRemediationStatus =
  | 'COMPLIANT'
  | 'COMPLIANT_WITH_SAFEGUARDS'
  | 'REMEDIATION_RECOMMENDED'
  | 'REMEDIATION_REQUIRED'
  | 'BLOCKED_UNCLASSIFIED';

export interface ShellScriptControlRecord {
  readonly path: string;
  readonly sha256: string;
  readonly baselineSha256: string | null;
  readonly category: string;
  readonly risk: ShellScriptRiskLevel;
  readonly autoExecPolicy: ShellScriptAutoExecPolicy;
  readonly approvalRequired: string;
  readonly allowedEnv: string;
  readonly executionIdentity: string;
  readonly databaseProviderRule: string;
  readonly adoptBeforeCreate: string;
  readonly driftStatus: ShellScriptDriftStatus;
  readonly remediationStatus: ShellScriptRemediationStatus;
  readonly conflictStatus: string;
  readonly executionApprovalStatus: 'ASSESSMENT_ONLY_NOT_EXECUTION_ALLOWLIST';
  readonly controls: string;
  readonly notes: string;
}

export interface ShellScriptBaselineManifest {
  readonly schemaVersion: string;
  readonly governanceToolVersion: string;
  readonly generatedAtUtc: string;
  readonly isExecutionAllowList: false;
  readonly executionAuthority: 'CS-IIME';
  readonly readinessAuthority: 'CFIPRE';
  readonly executionControlPlane: 'GOOGLE_CLOUD_BUILD';
  readonly baselineManifest: string | null;
  readonly summary: {
    readonly totalScripts: number;
    readonly classifiedScripts: number;
    readonly unclassifiedBlocked: number;
    readonly readOnlyAuditEligible: number;
    readonly manualOrApprovalGated: number;
    readonly driftedOrChanged: number;
    readonly missingFromRepo: number;
    readonly remediationRequired: number;
    readonly unresolvedConflicts: number;
  };
  readonly scripts: readonly ShellScriptControlRecord[];
  readonly missingBaselineScripts: readonly {
    readonly path: string;
    readonly baselineSha256: string;
    readonly driftStatus: 'MISSING_OR_RENAMED';
  }[];
}

export interface ShellScriptReviewedApprovalRecord {
  readonly approvalRef: string;
  readonly scriptPath: string;
  readonly approvedSha256: string;
  readonly approvedCommitSha: string | null;
  readonly approvedOperations: readonly ShellScriptOperation[];
  readonly allowedEnvironments: readonly ShellScriptTargetEnvironment[];
  readonly allowedExecutionIdentity: string;
  readonly allowedDatabaseProvider: ShellScriptDatabaseProvider;
  readonly approvedTargetScope: string;
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly expiresAt: string;
  readonly piamApprovalId: string | null;
  readonly adoptBeforeCreateVerified: boolean;
  readonly status: 'ACTIVE' | 'REVOKED' | 'EXPIRED' | 'CONSUMED';
  readonly notes?: string;
}

export interface CfipreReadinessAttestation {
  readonly assessmentId: string;
  readonly featureId?: string;
  readonly tenantId?: string | null;
  readonly ready: boolean;
  readonly status: string;
  readonly blockingReasons: readonly string[];
  readonly evaluatedAt: string;
}

export interface ShellScriptEligibilityRequest {
  readonly scriptPath: string;
  readonly operation: ShellScriptOperation;
  readonly targetEnvironment: ShellScriptTargetEnvironment;
  readonly executionIdentity: string;
  readonly requestedBy: string;
  readonly requestingWorkflow?: string;
  readonly targetProjectId: string;
  readonly targetRegion?: string;
  readonly targetResourceScope: string;
  readonly databaseProvider?: ShellScriptDatabaseProvider;
  readonly usesSeparateMigrationCredentials?: boolean;
  readonly adoptBeforeCreateVerified?: boolean;
  readonly approvalRef?: string | null;
  readonly commitSha?: string | null;
  readonly expectedCommitSha?: string | null;
  readonly boundTargetResource?: string | null;
  readonly cfipreReadiness?: CfipreReadinessAttestation | null;
  readonly args?: readonly string[];
  readonly idempotencyKey?: string;
}

export interface ShellScriptEligibilityDecision {
  readonly decisionId: string;
  readonly eligible: boolean;
  readonly eligibilityOutcome: ShellScriptEligibilityOutcome;
  readonly canonicalClassification: ShellScriptCanonicalClassification;
  readonly boundResourceTypes: readonly string[];
  readonly commitVerified: boolean;
  readonly code: string;
  readonly reasons: readonly string[];
  readonly scriptPath: string;
  readonly liveSha256: string | null;
  readonly baselineSha256: string | null;
  readonly category: string;
  readonly risk: ShellScriptRiskLevel;
  readonly autoExecPolicy: ShellScriptAutoExecPolicy;
  readonly requiresHumanApproval: boolean;
  readonly approvalVerified: boolean;
  readonly approvalRef: string | null;
  readonly adoptBeforeCreateVerified: boolean;
  readonly databaseProviderCompliant: boolean;
  readonly cfipreReadinessVerified: boolean;
  readonly executionControlPlane: 'GOOGLE_CLOUD_BUILD';
  readonly evaluatedAt: string;
}

export interface CloudBuildScriptExecutionRequest {
  readonly requestId: string;
  readonly eligibilityDecisionId: string;
  readonly executionControlPlane: 'GOOGLE_CLOUD_BUILD';
  readonly triggerName: 'shell-script-controlled-execution';
  readonly configPath: 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml';
  readonly targetProjectId: string;
  readonly targetRegion: string;
  readonly scriptPath: string;
  readonly scriptSha256: string;
  readonly commitSha: string;
  readonly operation: ShellScriptOperation;
  readonly targetEnvironment: ShellScriptTargetEnvironment;
  readonly executionIdentity: string;
  readonly databaseProvider: ShellScriptDatabaseProvider;
  readonly approvalRef: string | null;
  readonly targetResourceScope: string;
  readonly substitutions: Readonly<Record<string, string>>;
  readonly submittedAt: string;
}

export interface CloudBuildSubmissionResult {
  readonly accepted: boolean;
  readonly cloudBuildId: string;
  readonly status: 'QUEUED' | 'DISPATCHED' | 'SIMULATED_DRY_RUN' | 'REJECTED';
  readonly logUrl: string | null;
  readonly request: CloudBuildScriptExecutionRequest;
}

export interface ShellScriptExecutionAuditEvidence {
  readonly evidenceId: string;
  readonly timestamp: string;
  readonly scriptPath: string;
  readonly scriptSha256: string | null;
  readonly commitSha: string | null;
  readonly classification: string;
  readonly risk: ShellScriptRiskLevel;
  readonly requestingWorkflowOrUser: string;
  readonly approvalReference: string | null;
  readonly executionIdentity: string;
  readonly cloudBuildId: string | null;
  readonly targetEnvironment: ShellScriptTargetEnvironment;
  readonly targetResourceScope: string;
  readonly outcome: 'ELIGIBLE' | 'DENIED' | 'SUBMITTED' | 'FAILED';
  readonly verificationStatus: 'VERIFIED' | 'PENDING_CLOUD_BUILD_EXECUTION' | 'REJECTED';
  readonly eligibilityDecisionId: string;
  readonly cfipreAssessmentId: string | null;
  readonly reasons: readonly string[];
}

export type GovernedProvisioningOperationKey =
  | 'sirat_auth_provisioning'
  | 'cf_hr_provisioning'
  | 'tenant_db_readiness'
  | 'textbook_db_provisioning'
  | 'textbook_db_migration'
  | 'textbook_db_verification'
  | 'central_storage_provisioning';
