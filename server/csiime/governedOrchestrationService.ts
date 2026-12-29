/**
 * CS-IIME Central Governed Infrastructure Orchestration Service (Phase 1).
 *
 * Enforces the complete authoritative execution chain without bypassing any layer:
 *   Infrastructure Request
 *     -> CS-IIME Orchestrator (14-state machine, 3 modes, idempotency)
 *     -> Cloud Shell Governance Service (script inventory, classification, SHA-256, commit, eligibility)
 *     -> PIAM Governance Adapter (principal, service identity, permissions, policy version, risk, plan hash, expiry, human approval)
 *     -> Execution Adapter Registry & Adapter (inspect/adopt/validate/plan/contract)
 *     -> Google Cloud Build Submission Adapter (16 preconditions, trigger check, submission)
 *     -> Google Cloud Build Monitoring (SUBMISSION_SUCCEEDED -> BUILD_QUEUED -> EXECUTING -> BUILD_SUCCEEDED | FAILED)
 *     -> Independent Execution Verification Service (VERIFICATION_PENDING -> VERIFIED | FAILED)
 *     -> Durable Execution Ledger & Tamper-Evident Audit Chain
 *
 * Strictly distinguishes:
 *   1. SUBMISSION_SUCCEEDED    — Build accepted by Google Cloud Build API.
 *   2. BUILD_SUCCEEDED         — Cloud Build completed with status SUCCESS.
 *   3. INFRASTRUCTURE_VERIFIED — Independent post-execution verification confirmed compliance.
 */

import { randomUUID } from 'node:crypto';
import type {
  CloudRunIsolation,
  CsIimeExecutionCheckpointRecord,
  DatabaseIsolation,
  ValidatedArchitectureScope
} from '../../packages/shared-types/src/csiime';
import type {
  ShellScriptEligibilityDecision,
  ShellScriptOperation
} from '../../packages/shared-types/src/shellScriptGovernance';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { CSIIME_DEFAULT_GITHUB_REPO } from './cloudBuildExecutionAdapter';
import { CsIimePolicyError, resolveAndValidateArchitecture } from './executionPolicyEngine';
import {
  CloudBuildSubmissionError,
  GoogleCloudBuildSubmissionAdapter,
  type CloudBuildMonitoringOutcome,
  type CloudBuildStageMilestone,
  type GovernedCloudBuildSubmissionOutcome
} from './cloudBuildSubmissionAdapter';
import {
  createDefaultGovernedAdapterRegistry,
  ExecutionVerificationService,
  verifyExecutionContractIntegrity,
  type GeneratedExecutionContract,
  type GovernedAdapterKind,
  type GovernedExecutionAdapterRegistry,
  type GovernedResourceTarget,
  type PostExecutionVerificationResult,
  type PreparedExecutionPlan
} from './infrastructureExecutionAdapters';
import {
  InMemoryCsIimeLedgerStore,
  sha256Hex,
  type CsIimeLedgerStore
} from './ledgerRepository';
import {
  AUTHORITATIVE_PIAM_POLICY_VERSION,
  CsIimePiamGovernanceAdapter,
  type PiamAuthorizationEvaluationResult,
  type PiamPrincipalContext
} from './piamGovernanceBridge';
import { ShellScriptGovernanceService } from './shellScriptGovernanceService';

// =============================================================================
// 14-State Authoritative Orchestration State Machine
// =============================================================================

export type GovernedOrchestrationState =
  | 'REQUESTED'
  | 'GOVERNANCE_PENDING'
  | 'AUTHORIZATION_PENDING'
  | 'APPROVAL_PENDING'
  | 'READY_FOR_EXECUTION'
  | 'SUBMITTED'
  | 'BUILD_QUEUED'
  | 'EXECUTING'
  | 'EXECUTION_SUCCEEDED'
  | 'VERIFICATION_PENDING'
  | 'VERIFIED'
  | 'FAILED'
  | 'REJECTED'
  | 'CANCELLED';

export const GOVERNED_ORCHESTRATION_STATES: readonly GovernedOrchestrationState[] = Object.freeze([
  'REQUESTED',
  'GOVERNANCE_PENDING',
  'AUTHORIZATION_PENDING',
  'APPROVAL_PENDING',
  'READY_FOR_EXECUTION',
  'SUBMITTED',
  'BUILD_QUEUED',
  'EXECUTING',
  'EXECUTION_SUCCEEDED',
  'VERIFICATION_PENDING',
  'VERIFIED',
  'FAILED',
  'REJECTED',
  'CANCELLED'
]);

export const ALLOWED_ORCHESTRATION_STATE_TRANSITIONS: Readonly<
  Record<GovernedOrchestrationState, readonly GovernedOrchestrationState[]>
> = Object.freeze({
  REQUESTED: ['GOVERNANCE_PENDING', 'REJECTED', 'CANCELLED'],
  GOVERNANCE_PENDING: ['AUTHORIZATION_PENDING', 'REJECTED', 'FAILED', 'CANCELLED'],
  AUTHORIZATION_PENDING: ['APPROVAL_PENDING', 'READY_FOR_EXECUTION', 'REJECTED', 'FAILED', 'CANCELLED'],
  APPROVAL_PENDING: ['READY_FOR_EXECUTION', 'REJECTED', 'CANCELLED'],
  READY_FOR_EXECUTION: ['SUBMITTED', 'REJECTED', 'FAILED', 'CANCELLED'],
  SUBMITTED: ['BUILD_QUEUED', 'EXECUTING', 'EXECUTION_SUCCEEDED', 'FAILED', 'CANCELLED'],
  BUILD_QUEUED: ['EXECUTING', 'EXECUTION_SUCCEEDED', 'FAILED', 'CANCELLED'],
  EXECUTING: ['EXECUTION_SUCCEEDED', 'FAILED', 'CANCELLED'],
  EXECUTION_SUCCEEDED: ['VERIFICATION_PENDING', 'FAILED'],
  VERIFICATION_PENDING: ['VERIFIED', 'FAILED'],
  VERIFIED: [],
  FAILED: [],
  REJECTED: [],
  CANCELLED: []
});

export type GovernedOperatingMode = 'SIMULATION' | 'VALIDATION' | 'LIVE_EXECUTION';

export const DEFAULT_CSIIME_OPERATING_MODE: GovernedOperatingMode = 'SIMULATION';

export class GovernedOrchestrationError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_STATE_TRANSITION'
      | 'DUPLICATE_SUBMISSION'
      | 'AUTO_PROMOTION_PROHIBITED'
      | 'EXECUTION_NOT_FOUND'
      | 'UNSUPPORTED_ADAPTER'
      | 'ADAPTER_VALIDATION_FAILED'
      | 'SIMULATION_MODE_NO_EXECUTION'
      | 'BUILD_NOT_SUCCEEDED_FOR_VERIFICATION'
      | 'VALIDATION_FAILED'
      | 'INVALID_ARCHITECTURE_COMBINATION'
      | 'ARCHITECTURE_ISOLATION_REQUIRED'
      | 'LEGACY_STANDALONE_FLAG_MISMATCH',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'GovernedOrchestrationError';
  }
}

export function assertValidOrchestrationTransition(
  from: GovernedOrchestrationState,
  to: GovernedOrchestrationState
): void {
  const allowed = ALLOWED_ORCHESTRATION_STATE_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw new GovernedOrchestrationError(
      'INVALID_STATE_TRANSITION',
      `Unauthorized CS-IIME state transition from '${from}' to '${to}'. Allowed transitions: [${allowed.join(', ') || 'NONE (terminal)'}].`,
      409
    );
  }
}

// =============================================================================
// Request & Ledger Record Contracts
// =============================================================================

export interface GovernedOrchestrationRequest {
  readonly idempotencyKey: string;
  readonly operatingMode?: GovernedOperatingMode;
  readonly adapterKind: GovernedAdapterKind | string;
  readonly operation: string;
  readonly target: GovernedResourceTarget;
  readonly principal: PiamPrincipalContext;
  readonly buildServiceAccount?: string;
  readonly buildConfigPathOverride?: string;
  readonly triggerNameOverride?: string;
  readonly repository?: string;
  readonly commitSha?: string;
  readonly expectedCommitSha?: string | null;
  readonly scriptPath?: string | null;
  readonly scriptOperation?: ShellScriptOperation;
  readonly scriptSha256Override?: string | null;
  readonly databaseProvider?: 'supabase_postgres' | 'gcp_cloudsql_dedicated' | 'not_applicable';
  readonly usesSeparateMigrationCredentials?: boolean;
  readonly adoptBeforeCreateVerified?: boolean;
  readonly policyVersion?: string;
  readonly requiredPermissions?: readonly string[];
  readonly piamAction?: string;
  readonly piamApprovalId?: string | null;
  readonly approvalBoundPlanHash?: string | null;
  readonly approvalExpiresAt?: string | null;
  readonly authorizationId?: string | null;
  readonly destructive?: boolean;
  readonly cloudRunIsolation?: CloudRunIsolation | null;
  readonly databaseIsolation?: DatabaseIsolation | null;
  /** Legacy compatibility hint only — NEVER authoritative. Mismatches are rejected. */
  readonly standaloneSchoolProvisioning?: boolean;
  readonly privilegedIamModification?: boolean;
  readonly requestedRoles?: readonly string[];
  readonly schoolId?: string | null;
  readonly applicationInstanceId?: string;
  readonly priorExecutionId?: string | null;
  readonly nowMs?: number;
}

export interface OrchestrationStateTransitionEntry {
  readonly from: GovernedOrchestrationState | null;
  readonly to: GovernedOrchestrationState;
  readonly timestamp: string;
  readonly reason: string;
}

export interface GovernedOrchestrationRecord {
  readonly executionId: string;
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly operatingMode: GovernedOperatingMode;
  readonly state: GovernedOrchestrationState;
  readonly milestone: CloudBuildStageMilestone;
  readonly simulated: boolean;
  readonly adapterKind: GovernedAdapterKind;
  readonly operation: string;
  readonly target: GovernedResourceTarget;
  readonly repository: string;
  readonly commitSha: string;
  readonly requestedBy: string;
  readonly buildServiceAccount: string;
  readonly scriptPath: string | null;
  readonly scriptSha256: string | null;
  readonly csiimeDecisionId: string;
  readonly shellGovernanceDecision: ShellScriptEligibilityDecision | null;
  readonly piamDecision: PiamAuthorizationEvaluationResult | null;
  readonly plan: PreparedExecutionPlan | null;
  readonly contract: GeneratedExecutionContract | null;
  readonly submission: GovernedCloudBuildSubmissionOutcome | null;
  readonly latestMonitoring: CloudBuildMonitoringOutcome | null;
  readonly verification: PostExecutionVerificationResult | null;
  readonly failureCode: string | null;
  readonly failureReason: string | null;
  readonly stateHistory: readonly OrchestrationStateTransitionEntry[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CsIimeGovernedOrchestrationServiceOptions {
  readonly ledger?: CsIimeLedgerStore;
  readonly shellGovernance?: ShellScriptGovernanceService;
  readonly piamAdapter?: CsIimePiamGovernanceAdapter;
  readonly adapterRegistry?: GovernedExecutionAdapterRegistry;
  readonly cloudBuildSubmissionAdapter?: GoogleCloudBuildSubmissionAdapter;
  readonly verificationService?: ExecutionVerificationService;
  readonly workspaceRoot?: string;
}

// =============================================================================
// Central Governed Orchestration Engine
// =============================================================================

export class CsIimeGovernedOrchestrationService {
  readonly ledger: CsIimeLedgerStore;
  readonly shellGovernance: ShellScriptGovernanceService;
  readonly piamAdapter: CsIimePiamGovernanceAdapter;
  readonly adapterRegistry: GovernedExecutionAdapterRegistry;
  readonly cloudBuildSubmissionAdapter: GoogleCloudBuildSubmissionAdapter;
  readonly verificationService: ExecutionVerificationService;

  private readonly records = new Map<string, GovernedOrchestrationRecord>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly activeSubmissionKeys = new Set<string>();

  constructor(options: CsIimeGovernedOrchestrationServiceOptions = {}) {
    this.ledger = options.ledger ?? new InMemoryCsIimeLedgerStore();
    this.cloudBuildSubmissionAdapter =
      options.cloudBuildSubmissionAdapter ??
      new GoogleCloudBuildSubmissionAdapter({ ledger: this.ledger });
    this.shellGovernance =
      options.shellGovernance ??
      new ShellScriptGovernanceService({
        workspaceRoot: options.workspaceRoot,
        ledger: this.ledger,
        dispatcher: this.cloudBuildSubmissionAdapter
      });
    this.piamAdapter = options.piamAdapter ?? new CsIimePiamGovernanceAdapter();
    this.adapterRegistry =
      options.adapterRegistry ??
      createDefaultGovernedAdapterRegistry({
        submissionAdapter: this.cloudBuildSubmissionAdapter
      });
    this.verificationService =
      options.verificationService ?? new ExecutionVerificationService(this.adapterRegistry);
  }

  private static readonly UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  private static toDeterministicUuid(seed: string): string {
    if (CsIimeGovernedOrchestrationService.UUID_RE.test(seed)) {
      return seed.toLowerCase();
    }
    const hex = sha256Hex({ kind: 'csiime_orchestration_uuid', seed });
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  }

  private static mapStateToCheckpointStatus(
    state: GovernedOrchestrationState
  ): CsIimeExecutionCheckpointRecord['status'] {
    if (state === 'VERIFIED') return 'COMPLETED';
    if (state === 'FAILED') return 'FAILED';
    if (state === 'REJECTED' || state === 'CANCELLED' || state === 'APPROVAL_PENDING') return 'BLOCKED';
    if (state === 'VERIFICATION_PENDING') return 'VERIFICATION_PENDING';
    return 'IN_PROGRESS';
  }

  private static extractOrchestrationFromCheckpoint(
    checkpoint: CsIimeExecutionCheckpointRecord | null | undefined
  ): GovernedOrchestrationRecord | null {
    if (!checkpoint || !checkpoint.stateSnapshot || typeof checkpoint.stateSnapshot !== 'object') {
      return null;
    }
    const snapshot = checkpoint.stateSnapshot as Record<string, unknown>;
    if (snapshot.kind !== 'csiime_governed_orchestration' || !snapshot.orchestrationRecord) {
      return null;
    }
    return snapshot.orchestrationRecord as GovernedOrchestrationRecord;
  }

  private async persistRecordToLedger(
    record: GovernedOrchestrationRecord,
    verifiedPrincipal?: VerifiedTenantPrincipal
  ): Promise<void> {
    const workflowExecutionId = CsIimeGovernedOrchestrationService.toDeterministicUuid(record.executionId);
    const checkpointId = CsIimeGovernedOrchestrationService.toDeterministicUuid(`cp:${record.executionId}`);
    const tenantId =
      record.target.tenantId && CsIimeGovernedOrchestrationService.UUID_RE.test(record.target.tenantId)
        ? record.target.tenantId
        : null;
    const stepNumber = Math.max(1, GOVERNED_ORCHESTRATION_STATES.indexOf(record.state) + 1);
    const checkpoint: CsIimeExecutionCheckpointRecord = {
      checkpointId,
      workflowExecutionId,
      workflowType: 'operation_sequence',
      projectId: record.target.projectId,
      tenantId,
      idempotencyKey: record.idempotencyKey,
      currentStepNumber: stepNumber,
      totalSteps: GOVERNED_ORCHESTRATION_STATES.length,
      currentStepKey: record.state,
      status: CsIimeGovernedOrchestrationService.mapStateToCheckpointStatus(record.state),
      completedSteps: record.stateHistory.map((h, idx) => ({
        stepNumber: idx + 1,
        stepKey: h.to,
        operationName: 'WORKFLOW_GATE',
        operationExecutionId: null,
        status:
          h.to === 'FAILED' || h.to === 'REJECTED' || h.to === 'CANCELLED'
            ? 'FAILED'
            : h.to === 'VERIFICATION_PENDING'
              ? 'VERIFICATION_PENDING'
              : 'COMPLETED',
        reversible: false,
        resourceIdentifier: record.target.resourceIdentifier,
        completedAt: h.timestamp,
        verifiedAt: h.to === 'VERIFIED' ? h.timestamp : null,
        evidenceHash: record.contract?.contractHash ?? null
      })),
      stateSnapshot: {
        kind: 'csiime_governed_orchestration',
        orchestrationRecord: record
      },
      failureCode: record.failureCode,
      failureMessage: record.failureReason,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt
    };
    await this.ledger.saveExecutionCheckpoint(checkpoint, verifiedPrincipal);
  }

  getRecord(executionId: string): GovernedOrchestrationRecord | null {
    return this.records.get(executionId) ?? null;
  }

  /**
   * Retrieves a governed orchestration record from in-memory cache or hydrates it
   * from the durable CsIimeLedgerStore execution checkpoint table.
   */
  async getRecordAsync(
    executionId: string,
    verifiedPrincipal?: VerifiedTenantPrincipal
  ): Promise<GovernedOrchestrationRecord | null> {
    const cached = this.records.get(executionId);
    if (cached) return cached;
    const workflowExecutionId = CsIimeGovernedOrchestrationService.toDeterministicUuid(executionId);
    const checkpoint = await this.ledger.getExecutionCheckpoint(workflowExecutionId, verifiedPrincipal);
    const hydrated = CsIimeGovernedOrchestrationService.extractOrchestrationFromCheckpoint(checkpoint);
    if (hydrated) {
      this.records.set(hydrated.executionId, hydrated);
      this.idempotencyIndex.set(hydrated.idempotencyKey, hydrated.executionId);
    }
    return hydrated;
  }

  listRecords(filter?: {
    operatingMode?: GovernedOperatingMode;
    state?: GovernedOrchestrationState;
  }): readonly GovernedOrchestrationRecord[] {
    let items = [...this.records.values()];
    if (filter?.operatingMode) {
      items = items.filter((r) => r.operatingMode === filter.operatingMode);
    }
    if (filter?.state) {
      items = items.filter((r) => r.state === filter.state);
    }
    return items;
  }

  async listRecordsAsync(
    filter?: {
      operatingMode?: GovernedOperatingMode;
      state?: GovernedOrchestrationState;
    },
    verifiedPrincipal?: VerifiedTenantPrincipal
  ): Promise<readonly GovernedOrchestrationRecord[]> {
    const checkpoints = await this.ledger.listExecutionCheckpoints({}, verifiedPrincipal);
    for (const cp of checkpoints) {
      const hydrated = CsIimeGovernedOrchestrationService.extractOrchestrationFromCheckpoint(cp);
      if (hydrated && !this.records.has(hydrated.executionId)) {
        this.records.set(hydrated.executionId, hydrated);
        this.idempotencyIndex.set(hydrated.idempotencyKey, hydrated.executionId);
      }
    }
    return this.listRecords(filter);
  }

  /**
   * Explicitly rejects automatic mode promotion (SIMULATION -> VALIDATION -> LIVE_EXECUTION).
   */
  assertNoAutoPromotion(priorExecutionId: string | null | undefined, requestedMode: GovernedOperatingMode): void {
    if (!priorExecutionId) return;
    const prior = this.records.get(priorExecutionId);
    if (!prior) return;
    if (prior.operatingMode !== requestedMode) {
      throw new GovernedOrchestrationError(
        'AUTO_PROMOTION_PROHIBITED',
        `Automatic mode promotion from '${prior.operatingMode}' (execution '${priorExecutionId}') to '${requestedMode}' is strictly prohibited. Submit a fresh governed request with explicit mode authorization.`,
        403
      );
    }
  }

  /**
   * Enforces state transitions strictly via `ALLOWED_ORCHESTRATION_STATE_TRANSITIONS`.
   */
  transitionState(
    executionId: string,
    nextState: GovernedOrchestrationState,
    reason: string,
    patch?: Partial<Omit<GovernedOrchestrationRecord, 'executionId' | 'state' | 'stateHistory'>>
  ): GovernedOrchestrationRecord {
    const existing = this.records.get(executionId);
    if (!existing) {
      throw new GovernedOrchestrationError(
        'EXECUTION_NOT_FOUND',
        `Governed execution '${executionId}' not found.`,
        404
      );
    }
    assertValidOrchestrationTransition(existing.state, nextState);
    const now = new Date().toISOString();
    const updated: GovernedOrchestrationRecord = {
      ...existing,
      ...(patch ?? {}),
      state: nextState,
      updatedAt: now,
      stateHistory: [
        ...existing.stateHistory,
        { from: existing.state, to: nextState, timestamp: now, reason }
      ]
    };
    this.records.set(executionId, updated);
    return updated;
  }

  /**
   * Initiates a governed infrastructure request through the full mandatory chain:
   *   1. Request validation, idempotency & duplicate-submission protection
   *   2. Adapter resolution & configuration validation + execution plan generation
   *   3. Cloud Shell Governance evaluation (when scriptPath supplied)
   *   4. PIAM authorization, risk classification, plan-hash binding & human approval verification
   *   5. Immutable execution contract generation
   *   6. Mode-enforced submission:
   *      - SIMULATION (default): stops at READY_FOR_EXECUTION (zero build submission, zero mutation)
   *      - VALIDATION: non-mutating Cloud Build validation submission only
   *      - LIVE_EXECUTION: full Cloud Build controlled execution submission (SUBMISSION_SUCCEEDED)
   */
  async initiateOrchestration(
    request: GovernedOrchestrationRequest,
    verifiedPrincipal?: VerifiedTenantPrincipal
  ): Promise<GovernedOrchestrationRecord> {
    const nowMs = request.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const operatingMode: GovernedOperatingMode = request.operatingMode ?? DEFAULT_CSIIME_OPERATING_MODE;
    const idempotencyKey = (request.idempotencyKey || '').trim();

    if (!idempotencyKey) {
      throw new GovernedOrchestrationError(
        'VALIDATION_FAILED',
        'idempotencyKey is mandatory for all CS-IIME governed orchestration requests.',
        400
      );
    }

    if (request.priorExecutionId) {
      await this.getRecordAsync(request.priorExecutionId, verifiedPrincipal);
    }
    this.assertNoAutoPromotion(request.priorExecutionId, operatingMode);

    // Validate two-dimensional Cloud Run / database isolation matrix when supplied
    const suppliedCr = request.cloudRunIsolation ?? request.target.cloudRunIsolation ?? null;
    const suppliedDb = request.databaseIsolation ?? request.target.databaseIsolation ?? null;
    let validatedArchitecture: ValidatedArchitectureScope | null = null;
    if (suppliedCr !== null || suppliedDb !== null) {
      try {
        validatedArchitecture = resolveAndValidateArchitecture({
          cloudRunIsolation: suppliedCr,
          databaseIsolation: suppliedDb,
          legacyStandaloneSchoolProvisioning: request.standaloneSchoolProvisioning,
          requireExplicit: true
        });
      } catch (err: unknown) {
        const policyErr = err instanceof CsIimePolicyError ? err : null;
        const mappedCode =
          policyErr?.code === 'INVALID_ARCHITECTURE_COMBINATION' ||
          policyErr?.code === 'ARCHITECTURE_ISOLATION_REQUIRED' ||
          policyErr?.code === 'LEGACY_STANDALONE_FLAG_MISMATCH'
            ? policyErr.code
            : 'INVALID_ARCHITECTURE_COMBINATION';
        throw new GovernedOrchestrationError(
          mappedCode,
          policyErr?.message ?? 'Invalid Cloud Run / database isolation architecture.',
          policyErr?.httpStatus ?? 400
        );
      }
    }
    const effectiveStandalone = validatedArchitecture
      ? validatedArchitecture.isStandalone
      : Boolean(request.standaloneSchoolProvisioning);

    // Compute deterministic fingerprint for duplicate-submission protection
    const requestFingerprint = sha256Hex({
      operatingMode,
      adapterKind: request.adapterKind,
      operation: request.operation,
      target: request.target,
      cloudRunIsolation: validatedArchitecture?.cloudRunIsolation ?? suppliedCr,
      databaseIsolation: validatedArchitecture?.databaseIsolation ?? suppliedDb,
      architectureClassification: validatedArchitecture?.architectureClassification ?? null,
      scriptPath: request.scriptPath ?? null,
      commitSha: request.commitSha ?? 'UNSPECIFIED_COMMIT'
    });

    let existing: GovernedOrchestrationRecord | null = null;
    const existingExecutionId = this.idempotencyIndex.get(idempotencyKey);
    if (existingExecutionId) {
      existing = this.records.get(existingExecutionId) ?? null;
    }
    if (!existing) {
      const durableCheckpoint = await this.ledger.getExecutionCheckpointByIdempotencyKey(
        idempotencyKey,
        verifiedPrincipal
      );
      const hydrated = CsIimeGovernedOrchestrationService.extractOrchestrationFromCheckpoint(durableCheckpoint);
      if (hydrated) {
        this.records.set(hydrated.executionId, hydrated);
        this.idempotencyIndex.set(hydrated.idempotencyKey, hydrated.executionId);
        existing = hydrated;
      }
    }
    if (existing) {
      if (
        existing.requestFingerprint !== requestFingerprint ||
        existing.state === 'SUBMITTED' ||
        existing.state === 'BUILD_QUEUED' ||
        existing.state === 'EXECUTING' ||
        existing.state === 'VERIFIED'
      ) {
        await this.ledger.appendAuditEvent(
          {
            executionId: existing.executionId,
            tenantId: request.target.tenantId ?? null,
            targetProjectId: request.target.projectId,
            requestedBy: request.principal?.userId || 'unknown',
            authorizedBy: null,
            executionIdentity: request.buildServiceAccount ?? existing.buildServiceAccount,
            action: 'DUPLICATE_SUBMISSION_BLOCKED',
            resourceIdentifier: request.target.resourceIdentifier,
            verificationOutcome: 'failed',
            outcome: 'blocked',
            details: {
              idempotencyKey,
              existingExecutionId: existing.executionId,
              existingState: existing.state
            }
          },
          verifiedPrincipal
        );
        throw new GovernedOrchestrationError(
          'DUPLICATE_SUBMISSION',
          `Duplicate submission rejected for idempotencyKey '${idempotencyKey}' (existing execution '${existing.executionId}' in state '${existing.state}').`,
          409
        );
      }
      return existing;
    }

    // Resolve registered adapter (fail closed on UNSUPPORTED_ADAPTER)
    let adapter;
    try {
      adapter = this.adapterRegistry.require(request.adapterKind);
    } catch (err: unknown) {
      throw new GovernedOrchestrationError(
        'UNSUPPORTED_ADAPTER',
        err instanceof Error ? err.message : `UNSUPPORTED_ADAPTER: '${request.adapterKind}'`,
        400
      );
    }

    const executionId = `csiime_exec_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const repository = (request.repository || CSIIME_DEFAULT_GITHUB_REPO).trim();
    const commitSha = (request.commitSha || 'UNSPECIFIED_COMMIT').trim();
    const initialDecisionId = `csiime_dec_${sha256Hex({ executionId, idempotencyKey, nowIso }).slice(0, 20)}`;

    // Prepare plan upfront so we know build SA, config path, and canonical planHash
    const effectiveTarget: GovernedResourceTarget = validatedArchitecture
      ? {
          ...request.target,
          cloudRunIsolation: validatedArchitecture.cloudRunIsolation,
          databaseIsolation: validatedArchitecture.databaseIsolation
        }
      : request.target;
    const configValidation = adapter.validateConfiguration(effectiveTarget);
    const plan = adapter.prepareExecutionPlan({
      target: effectiveTarget,
      operation: request.operation,
      scriptPath: request.scriptPath ?? null
    });

    const effectiveBuildServiceAccount =
      (request.buildServiceAccount || '').trim() || plan.requiredBuildServiceAccount;
    const effectiveBuildConfigPath =
      (request.buildConfigPathOverride || '').trim() || plan.buildConfigPath;
    const effectiveTriggerName =
      (request.triggerNameOverride || '').trim() || plan.triggerName;

    // Step 0: Create record in REQUESTED state
    let record: GovernedOrchestrationRecord = {
      executionId,
      idempotencyKey,
      requestFingerprint,
      operatingMode,
      state: 'REQUESTED',
      milestone: 'NOT_SUBMITTED',
      simulated: operatingMode === 'SIMULATION',
      adapterKind: adapter.adapterKind,
      operation: request.operation,
      target: request.target,
      repository,
      commitSha,
      requestedBy: request.principal?.userId || 'anonymous',
      buildServiceAccount: effectiveBuildServiceAccount,
      scriptPath: request.scriptPath ?? null,
      scriptSha256: request.scriptSha256Override ?? null,
      csiimeDecisionId: initialDecisionId,
      shellGovernanceDecision: null,
      piamDecision: null,
      plan,
      contract: null,
      submission: null,
      latestMonitoring: null,
      verification: null,
      failureCode: null,
      failureReason: null,
      stateHistory: [
        { from: null, to: 'REQUESTED', timestamp: nowIso, reason: `Orchestration requested in ${operatingMode} mode.` }
      ],
      createdAt: nowIso,
      updatedAt: nowIso
    };
    this.records.set(executionId, record);
    this.idempotencyIndex.set(idempotencyKey, executionId);

    // Reject invalid adapter configuration immediately
    if (!configValidation.valid) {
      record = this.transitionState(
        executionId,
        'REJECTED',
        `Adapter configuration validation failed: ${configValidation.errors.join(' ')}`,
        {
          failureCode: 'ADAPTER_VALIDATION_FAILED',
          failureReason: configValidation.errors.join('; ')
        }
      );
      await this.appendOrchestrationAudit(record, 'ADAPTER_VALIDATION_REJECTED', 'failed', 'blocked', verifiedPrincipal);
      return record;
    }

    // Step 1: REQUESTED -> GOVERNANCE_PENDING
    record = this.transitionState(executionId, 'GOVERNANCE_PENDING', 'Evaluating Cloud Shell Governance & script eligibility.');

    let effectiveDecisionId = initialDecisionId;
    let verifiedScriptSha256: string | null = request.scriptSha256Override ?? null;

    if (request.scriptPath) {
      const shellEval = await this.shellGovernance.evaluateExecutionEligibility(
        {
          scriptPath: request.scriptPath,
          operation: request.scriptOperation ?? (request.operation as ShellScriptOperation),
          targetEnvironment: request.target.environment,
          executionIdentity: effectiveBuildServiceAccount,
          requestedBy: request.principal?.userId || 'anonymous',
          requestingWorkflow: `csiime:${operatingMode.toLowerCase()}`,
          targetProjectId: request.target.projectId,
          targetRegion: request.target.region,
          targetResourceScope: request.target.resourceIdentifier,
          databaseProvider: request.databaseProvider === 'not_applicable' ? undefined : request.databaseProvider,
          usesSeparateMigrationCredentials: request.usesSeparateMigrationCredentials,
          adoptBeforeCreateVerified: request.adoptBeforeCreateVerified,
          approvalRef: request.piamApprovalId ?? null,
          commitSha,
          expectedCommitSha: request.expectedCommitSha ?? null,
          boundTargetResource: request.target.resourceIdentifier
        },
        verifiedPrincipal
      );

      effectiveDecisionId = shellEval.decision.decisionId;
      verifiedScriptSha256 = request.scriptSha256Override ?? shellEval.decision.liveSha256;

      // Detect caller-supplied tampered script hash override explicitly
      const hashTampered = Boolean(
        request.scriptSha256Override &&
        shellEval.decision.liveSha256 &&
        request.scriptSha256Override.trim().toLowerCase() !== shellEval.decision.liveSha256.trim().toLowerCase()
      );

      if (hashTampered) {
        record = this.transitionState(
          executionId,
          'REJECTED',
          `Script hash mismatch: supplied '${request.scriptSha256Override?.slice(0, 12)}' != live '${shellEval.decision.liveSha256?.slice(0, 12)}'.`,
          {
            csiimeDecisionId: effectiveDecisionId,
            shellGovernanceDecision: shellEval.decision,
            scriptSha256: request.scriptSha256Override ?? null,
            failureCode: 'INVALID_SCRIPT_HASH',
            failureReason: `Supplied script SHA-256 does not match live repository SHA-256 (${shellEval.decision.liveSha256}).`
          }
        );
        await this.appendOrchestrationAudit(record, 'GOVERNANCE_SCRIPT_HASH_REJECTED', 'failed', 'blocked', verifiedPrincipal);
        return record;
      }

      if (!shellEval.decision.eligible) {
        const outcomeCode = shellEval.decision.eligibilityOutcome ?? 'REJECTED';
        record = this.transitionState(
          executionId,
          'REJECTED',
          `Cloud Shell Governance denied execution (${outcomeCode}): ${shellEval.decision.reasons.join(' ')}`,
          {
            csiimeDecisionId: effectiveDecisionId,
            shellGovernanceDecision: shellEval.decision,
            scriptSha256: verifiedScriptSha256,
            failureCode: outcomeCode,
            failureReason: shellEval.decision.reasons.join('; ')
          }
        );
        await this.appendOrchestrationAudit(record, 'GOVERNANCE_REJECTED', 'failed', 'blocked', verifiedPrincipal);
        return record;
      }

      record = {
        ...record,
        csiimeDecisionId: effectiveDecisionId,
        shellGovernanceDecision: shellEval.decision,
        scriptSha256: verifiedScriptSha256
      };
      this.records.set(executionId, record);
    }

    // Step 2: GOVERNANCE_PENDING -> AUTHORIZATION_PENDING (PIAM evaluation)
    record = this.transitionState(
      executionId,
      'AUTHORIZATION_PENDING',
      'Evaluating PIAM identity, permissions, policy version, risk, and approval controls.'
    );

    const piamDecision = await this.piamAdapter.evaluateAuthorization(
      {
        executionId,
        principal: request.principal,
        serviceIdentity: effectiveBuildServiceAccount,
        action: request.piamAction ?? (plan.requiresHumanApproval ? 'infrastructure_apply' : 'read_only_inspection'),
        requiredPermissions: request.requiredPermissions ?? ['platform.infrastructure.execute'],
        targetProjectId: request.target.projectId,
        targetResource: plan.targetResource,
        targetEnvironment: request.target.environment,
        tenantId: request.target.tenantId ?? null,
        schoolId: request.schoolId ?? null,
        applicationInstanceId: request.applicationInstanceId,
        region: request.target.region,
        planHash: plan.planHash,
        policyVersion: request.policyVersion ?? AUTHORITATIVE_PIAM_POLICY_VERSION,
        destructive: Boolean(request.destructive || plan.destructive),
        cloudRunIsolation: validatedArchitecture?.cloudRunIsolation ?? plan.cloudRunIsolation ?? null,
        databaseIsolation: validatedArchitecture?.databaseIsolation ?? plan.databaseIsolation ?? null,
        standaloneSchoolProvisioning: effectiveStandalone,
        privilegedIamModification: Boolean(request.privilegedIamModification),
        requestedRoles: request.requestedRoles,
        piamApprovalId: request.piamApprovalId ?? null,
        approvalBoundPlanHash: request.approvalBoundPlanHash ?? null,
        approvalExpiresAt: request.approvalExpiresAt ?? null,
        authorizationId: request.authorizationId ?? null,
        nowMs
      },
      verifiedPrincipal
    );

    if (!piamDecision.authorized) {
      if (piamDecision.status === 'APPROVAL_REQUIRED') {
        record = this.transitionState(
          executionId,
          'APPROVAL_PENDING',
          `Awaiting mandatory independent PIAM human approval: ${piamDecision.reasons.join(' ')}`,
          {
            piamDecision,
            failureCode: 'MISSING_HUMAN_APPROVAL',
            failureReason: piamDecision.reasons.join('; ')
          }
        );
        await this.appendOrchestrationAudit(record, 'PIAM_HUMAN_APPROVAL_PENDING', 'not_applicable', 'blocked', verifiedPrincipal);
        return record;
      }

      const failCode =
        piamDecision.status === 'EXPIRED'
          ? 'EXPIRED_PIAM_AUTHORIZATION'
          : piamDecision.status === 'PLAN_MODIFIED'
            ? 'PLAN_MODIFICATION_INVALIDATES_APPROVAL'
            : piamDecision.status === 'PIAM_UNAVAILABLE'
              ? 'PIAM_UNAVAILABLE'
              : 'PIAM_AUTHORIZATION_DENIED';

      record = this.transitionState(
        executionId,
        'REJECTED',
        `PIAM authorization rejected (${piamDecision.status}): ${piamDecision.reasons.join(' ')}`,
        {
          piamDecision,
          failureCode: failCode,
          failureReason: piamDecision.reasons.join('; ')
        }
      );
      await this.appendOrchestrationAudit(record, 'PIAM_AUTHORIZATION_REJECTED', 'failed', 'blocked', verifiedPrincipal);
      return record;
    }

    // If human approval was verified, traverse APPROVAL_PENDING -> READY_FOR_EXECUTION to record full audit trail
    if (piamDecision.humanApprovalRequired) {
      record = this.transitionState(
        executionId,
        'APPROVAL_PENDING',
        `Validating independent PIAM approval '${piamDecision.approvalId}'.`,
        { piamDecision }
      );
    }

    // Step 3: Generate immutable Section 11 Execution Contract binding all required fields
    const contractPlan: PreparedExecutionPlan = {
      ...plan,
      ...(validatedArchitecture
        ? {
            cloudRunIsolation: validatedArchitecture.cloudRunIsolation,
            databaseIsolation: validatedArchitecture.databaseIsolation,
            databaseProvider: validatedArchitecture.databaseProvider,
            architectureClassification: validatedArchitecture.architectureClassification,
            requiresHumanApproval: plan.requiresHumanApproval || validatedArchitecture.requiresHumanApproval
          }
        : {}),
      buildConfigPath: effectiveBuildConfigPath,
      triggerName: effectiveTriggerName,
      requiredBuildServiceAccount: effectiveBuildServiceAccount
    };
    const contract = adapter.generateExecutionContract({
      executionId,
      plan: contractPlan,
      targetEnvironment: request.target.environment,
      commitSha,
      repository,
      operationType: request.operation,
      executionMode: operatingMode,
      policyVersion: request.policyVersion ?? AUTHORITATIVE_PIAM_POLICY_VERSION,
      scriptPath: request.scriptPath ?? null,
      scriptSha256: verifiedScriptSha256,
      csiimeDecisionId: effectiveDecisionId,
      piamAuthorizationId: piamDecision.decisionId,
      approvalRef: piamDecision.approvalId ?? request.piamApprovalId ?? null
    });

    const contractIntegrity = verifyExecutionContractIntegrity(contract);
    if (!contractIntegrity.valid) {
      record = this.transitionState(
        executionId,
        'REJECTED',
        `Execution contract failed Section 11 integrity validation: ${contractIntegrity.errors.join(' ')}`,
        {
          piamDecision,
          plan: contractPlan,
          contract,
          failureCode: 'INVALID_EXECUTION_CONTRACT',
          failureReason: contractIntegrity.errors.join('; ')
        }
      );
      await this.appendOrchestrationAudit(record, 'EXECUTION_CONTRACT_REJECTED', 'failed', 'blocked', verifiedPrincipal);
      return record;
    }

    // Transition -> READY_FOR_EXECUTION
    record = this.transitionState(
      executionId,
      'READY_FOR_EXECUTION',
      `Governance, PIAM (${piamDecision.decisionId}), and immutable execution contract (${contract.contractHash.slice(0, 12)}) verified.`,
      {
        piamDecision,
        plan: contractPlan,
        contract
      }
    );

    // Operating Mode 1: SIMULATION (default) — NEVER submit builds or mutate infrastructure
    if (operatingMode === 'SIMULATION') {
      await this.appendOrchestrationAudit(record, 'SIMULATION_READY_NO_SUBMISSION', 'not_applicable', 'succeeded', verifiedPrincipal);
      return record;
    }

    // Prevent concurrent duplicate Cloud Build submissions for the same contract hash
    const submissionDedupKey = `${contract.contractHash}:${operatingMode}`;
    if (this.activeSubmissionKeys.has(submissionDedupKey)) {
      record = this.transitionState(
        executionId,
        'REJECTED',
        'Duplicate submission blocked for identical execution contract.',
        {
          failureCode: 'DUPLICATE_SUBMISSION',
          failureReason: 'An identical execution contract has already been submitted.'
        }
      );
      await this.appendOrchestrationAudit(record, 'DUPLICATE_SUBMISSION_BLOCKED', 'failed', 'blocked', verifiedPrincipal);
      return record;
    }

    // Step 4: Submit to Google Cloud Build via Authoritative Submission Adapter (VALIDATION or LIVE_EXECUTION)
    try {
      this.activeSubmissionKeys.add(submissionDedupKey);
      const submission = await this.cloudBuildSubmissionAdapter.submitGovernedBuild(
        {
          executionId,
          operatingMode,
          targetProjectId: contract.targetProjectId,
          targetRegion: contract.targetRegion,
          triggerName: contract.triggerName,
          buildConfigPath: contract.buildConfigPath,
          buildServiceAccount: contract.buildServiceAccount,
          repository,
          commitSha,
          scriptPath: contract.scriptPath,
          scriptSha256: contract.scriptSha256,
          expectedScriptSha256: record.shellGovernanceDecision?.liveSha256 ?? contract.scriptSha256,
          csiimeDecisionId: contract.csiimeDecisionId,
          piamAuthorizationId: contract.piamAuthorizationId,
          piamAuthorizationExpiresAt: request.approvalExpiresAt ?? null,
          approvalRequired: piamDecision.humanApprovalRequired,
          approvalRef: contract.approvalRef,
          executionContractHash: contract.contractHash,
          targetEnvironment: contract.targetEnvironment,
          targetResourceScope: contract.targetResource,
          operation: request.operation,
          requestedBy: record.requestedBy,
          nowMs
        },
        verifiedPrincipal
      );

      record = this.transitionState(
        executionId,
        'SUBMITTED',
        `Cloud Build accepted submission (Build ID: ${submission.cloudBuildId}; milestone: SUBMISSION_SUCCEEDED).`,
        {
          submission,
          milestone: 'SUBMISSION_SUCCEEDED'
        }
      );
      await this.appendOrchestrationAudit(record, 'ORCHESTRATION_SUBMITTED', 'not_applicable', 'succeeded', verifiedPrincipal);
      return record;
    } catch (err: unknown) {
      this.activeSubmissionKeys.delete(submissionDedupKey);
      const code = err instanceof CloudBuildSubmissionError ? err.code : 'CLOUD_BUILD_SUBMISSION_FAILED';
      const reason = err instanceof Error ? err.message : 'Cloud Build submission failed.';
      const targetState: GovernedOrchestrationState =
        code === 'UNAPPROVED_BUILD_CONFIG' ||
        code === 'INVALID_BUILD_SERVICE_ACCOUNT' ||
        code === 'INVALID_TARGET_PROJECT' ||
        code === 'INVALID_SCRIPT_HASH' ||
        code === 'MISSING_PIAM_AUTHORIZATION' ||
        code === 'EXPIRED_PIAM_AUTHORIZATION' ||
        code === 'MISSING_HUMAN_APPROVAL' ||
        code === 'UNSUPPORTED_OPERATION'
          ? 'REJECTED'
          : 'FAILED';

      record = this.transitionState(executionId, targetState, `Cloud Build submission blocked/failed (${code}): ${reason}`, {
        failureCode: code,
        failureReason: reason
      });
      await this.appendOrchestrationAudit(record, `CLOUD_BUILD_${targetState}`, 'failed', targetState === 'REJECTED' ? 'blocked' : 'failed', verifiedPrincipal);
      return record;
    }
  }

  /**
   * Monitors an in-flight Cloud Build execution and advances the state machine cleanly:
   *   SUBMITTED -> BUILD_QUEUED -> EXECUTING -> EXECUTION_SUCCEEDED | FAILED | CANCELLED
   * Note: BUILD_SUCCEEDED NEVER automatically transitions to VERIFIED!
   */
  async monitorExecution(
    executionId: string,
    verifiedPrincipal?: VerifiedTenantPrincipal
  ): Promise<GovernedOrchestrationRecord> {
    const existing = await this.getRecordAsync(executionId, verifiedPrincipal);
    if (!existing) {
      throw new GovernedOrchestrationError('EXECUTION_NOT_FOUND', `Execution '${executionId}' not found.`, 404);
    }
    if (!existing.submission?.cloudBuildId) {
      throw new GovernedOrchestrationError(
        'SIMULATION_MODE_NO_EXECUTION',
        `Execution '${executionId}' has no submitted Cloud Build ID (mode=${existing.operatingMode}, state=${existing.state}).`,
        409
      );
    }

    const outcome = await this.cloudBuildSubmissionAdapter.monitorBuild(
      {
        executionId,
        projectId: existing.submission.targetProjectId,
        region: existing.submission.targetRegion,
        cloudBuildId: existing.submission.cloudBuildId,
        requestedBy: existing.requestedBy
      },
      verifiedPrincipal
    );

    const nextState: GovernedOrchestrationState =
      outcome.milestone === 'BUILD_SUCCEEDED'
        ? 'EXECUTION_SUCCEEDED'
        : outcome.milestone === 'BUILD_EXECUTING'
          ? 'EXECUTING'
          : outcome.milestone === 'BUILD_QUEUED'
            ? 'BUILD_QUEUED'
            : outcome.milestone === 'BUILD_CANCELLED'
              ? 'CANCELLED'
              : 'FAILED';

    if (existing.state === nextState) {
      const updated: GovernedOrchestrationRecord = {
        ...existing,
        latestMonitoring: outcome,
        milestone: outcome.milestone,
        updatedAt: new Date().toISOString()
      };
      this.records.set(executionId, updated);
      return updated;
    }

    const updated = this.transitionState(
      executionId,
      nextState,
      `Cloud Build '${outcome.cloudBuildId}' reported status '${outcome.nativeStatus}' (milestone=${outcome.milestone}; infrastructureVerified=false).`,
      {
        latestMonitoring: outcome,
        milestone: outcome.milestone,
        failureCode: nextState === 'FAILED' ? `CLOUD_BUILD_${outcome.nativeStatus}` : existing.failureCode,
        failureReason:
          nextState === 'FAILED'
            ? outcome.statusDetail ?? `Cloud Build terminated with status ${outcome.nativeStatus}.`
            : existing.failureReason
      }
    );

    await this.appendOrchestrationAudit(
      updated,
      `MONITOR_${nextState}`,
      'not_applicable',
      nextState === 'FAILED' ? 'failed' : 'succeeded',
      verifiedPrincipal
    );
    return updated;
  }

  /**
   * Independent Post-Execution Infrastructure Verification (Stage 3).
   * Transitions EXECUTION_SUCCEEDED -> VERIFICATION_PENDING -> VERIFIED | FAILED.
   * A successful Cloud Build alone NEVER transitions execution to VERIFIED.
   */
  async verifyExecution(
    executionId: string,
    verifiedPrincipal?: VerifiedTenantPrincipal
  ): Promise<GovernedOrchestrationRecord> {
    let existing = await this.getRecordAsync(executionId, verifiedPrincipal);
    if (!existing) {
      throw new GovernedOrchestrationError('EXECUTION_NOT_FOUND', `Execution '${executionId}' not found.`, 404);
    }
    if (!existing.contract) {
      throw new GovernedOrchestrationError(
        'BUILD_NOT_SUCCEEDED_FOR_VERIFICATION',
        `Execution '${executionId}' lacks an immutable execution contract.`,
        409
      );
    }
    const contract = existing.contract;
    if (existing.state !== 'EXECUTION_SUCCEEDED' && existing.state !== 'VERIFICATION_PENDING') {
      throw new GovernedOrchestrationError(
        'BUILD_NOT_SUCCEEDED_FOR_VERIFICATION',
        `Execution '${executionId}' must be in EXECUTION_SUCCEEDED or VERIFICATION_PENDING state to verify (current state: ${existing.state}).`,
        409
      );
    }

    if (existing.state === 'EXECUTION_SUCCEEDED') {
      existing = this.transitionState(
        executionId,
        'VERIFICATION_PENDING',
        'Starting independent post-execution infrastructure state verification.'
      );
    }

    const verification = await this.verificationService.verifyInfrastructureOutcome({
      adapterKind: existing.adapterKind,
      target: existing.target,
      contract,
      cloudBuildId: existing.submission?.cloudBuildId ?? null,
      buildSucceeded: existing.latestMonitoring?.buildSucceeded === true
    });

    if (verification.verified && verification.status === 'INFRASTRUCTURE_VERIFIED') {
      const verifiedRecord = this.transitionState(
        executionId,
        'VERIFIED',
        `Independent infrastructure verification succeeded: ${verification.detail}`,
        {
          verification,
          milestone: 'INFRASTRUCTURE_VERIFIED'
        }
      );
      await this.appendOrchestrationAudit(verifiedRecord, 'INFRASTRUCTURE_VERIFIED', 'passed', 'succeeded', verifiedPrincipal);
      return verifiedRecord;
    }

    if (verification.status === 'VERIFICATION_PENDING_OFFLINE') {
      const pendingRecord: GovernedOrchestrationRecord = {
        ...existing,
        verification,
        updatedAt: new Date().toISOString()
      };
      this.records.set(executionId, pendingRecord);
      await this.appendOrchestrationAudit(pendingRecord, 'INFRASTRUCTURE_VERIFICATION_PENDING_OFFLINE', 'not_applicable', 'succeeded', verifiedPrincipal);
      return pendingRecord;
    }

    const failedRecord = this.transitionState(
      executionId,
      'FAILED',
      `Independent infrastructure verification failed: ${verification.driftItems.join('; ') || verification.detail}`,
      {
        verification,
        failureCode: 'INFRASTRUCTURE_VERIFICATION_FAILED',
        failureReason: verification.driftItems.join('; ') || verification.detail
      }
    );
    await this.appendOrchestrationAudit(failedRecord, 'INFRASTRUCTURE_VERIFICATION_FAILED', 'failed', 'failed', verifiedPrincipal);
    return failedRecord;
  }

  /**
   * Cancels a non-terminal governed execution cleanly.
   */
  async cancelExecution(
    executionId: string,
    reason: string,
    verifiedPrincipal?: VerifiedTenantPrincipal
  ): Promise<GovernedOrchestrationRecord> {
    const hydrated = await this.getRecordAsync(executionId, verifiedPrincipal);
    if (!hydrated) {
      throw new GovernedOrchestrationError('EXECUTION_NOT_FOUND', `Execution '${executionId}' not found.`, 404);
    }
    const cancelled = this.transitionState(executionId, 'CANCELLED', reason || 'Cancelled by administrator.', {
      failureCode: 'CANCELLED_BY_OPERATOR',
      failureReason: reason || 'Cancelled by administrator.'
    });
    await this.appendOrchestrationAudit(cancelled, 'ORCHESTRATION_CANCELLED', 'not_applicable', 'blocked', verifiedPrincipal);
    return cancelled;
  }

  private async appendOrchestrationAudit(
    record: GovernedOrchestrationRecord,
    action: string,
    verificationOutcome: 'passed' | 'failed' | 'not_applicable',
    outcome: 'succeeded' | 'failed' | 'blocked' | 'reconciliation_required',
    verifiedPrincipal?: VerifiedTenantPrincipal
  ): Promise<void> {
    // Persist the durable orchestration record into the existing execution ledger checkpoint store
    // before appending the tamper-evident hash-chained audit event.
    await this.persistRecordToLedger(record, verifiedPrincipal);

    await this.ledger.appendAuditEvent(
      {
        executionId: record.executionId,
        planId: record.csiimeDecisionId,
        tenantId: record.target.tenantId ?? null,
        targetProjectId: record.target.projectId,
        requestedBy: record.requestedBy,
        authorizedBy: record.piamDecision?.approverIdentity ?? record.piamDecision?.decisionId ?? null,
        executionIdentity: record.buildServiceAccount,
        action,
        adapterOrScriptVersion: record.scriptSha256 ?? record.contract?.contractHash ?? record.plan?.planHash ?? null,
        resourceIdentifier: record.target.resourceIdentifier,
        verificationOutcome,
        outcome,
        details: {
          executionId: record.executionId,
          operatingMode: record.operatingMode,
          state: record.state,
          milestone: record.milestone,
          adapterKind: record.adapterKind,
          operationType: record.operation,
          policyVersion: record.contract?.policyVersion ?? AUTHORITATIVE_PIAM_POLICY_VERSION,
          repository: record.repository,
          commitSha: record.commitSha,
          scriptPath: record.scriptPath,
          scriptSha256: record.scriptSha256,
          csiimeDecisionId: record.csiimeDecisionId,
          piamDecisionId: record.piamDecision?.decisionId ?? null,
          piamApprovalId: record.piamDecision?.approvalId ?? null,
          cloudBuildId: record.submission?.cloudBuildId ?? null,
          cloudBuildLogUrl: record.latestMonitoring?.logUrl ?? record.submission?.logUrl ?? null,
          executionContractHash: record.contract?.contractHash ?? null,
          failureCode: record.failureCode,
          failureReason: record.failureReason
        }
      },
      verifiedPrincipal
    );
  }
}
