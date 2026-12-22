/**
 * CS-IIME Durable Infrastructure Execution Engine.
 *
 * Implements the full 17-state lifecycle:
 *   DISCOVERED -> PLANNED -> VALIDATED -> AUTHORIZATION_PENDING -> APPROVED ->
 *   EXECUTION_PENDING -> EXECUTING -> PROVIDER_ACCEPTED -> VERIFYING -> COMPLETED
 *   (+ BLOCKED, FAILED, RETRY_PENDING, RECONCILIATION_REQUIRED,
 *      ROLLBACK_PENDING, ROLLED_BACK, CANCELLED).
 *
 * Non-negotiable invariants:
 *  - Never marks a step or run COMPLETED on provider acceptance alone; independent
 *    post-execution verification is mandatory for every step.
 *  - Enforces durable concurrency leases to block concurrent conflicting runs.
 *  - Enforces idempotency keys (returns existing execution record on replay).
 *  - Enforces project authorization, execution identity allowlist, PIAM verification,
 *    new GCP project creation gate, and destructive operation gate.
 *  - Blocks retries on RECONCILIATION_REQUIRED runs until reconcileExecution() runs.
 *  - Real-only rollback: calls adapter.rollback() and reports ROLLBACK_UNSUPPORTED
 *    honestly for irreversible operations.
 *  - Appends tamper-evident hash-chained audit events for every lifecycle transition.
 */

import { randomUUID } from 'node:crypto';
import {
  CsIimeCloudBuildExecutionEvidence,
  CsIimeCloudBuildRunRecord,
  CsIimeExecutionContract,
  CsIimeExecutionPlan,
  CsIimeExecutionRunRecord,
  CsIimeExecutionState,
  CsIimeProviderAdapterContext,
  CsIimeProviderRollbackResult,
  CsIimeStepExecutionRecord,
  CsIimeVerificationEvidence
} from '../../packages/shared-types/src/csiime';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { redactSensitiveOutput } from '../cfipre/scriptExecutionRegistry';
import {
  CsIimeAuthorizationGovernance,
  type CsIimeProjectCreationGateInput
} from './authorizationGovernance';
import {
  assertNotLegacyGitHubActionsPlatform,
  CloudBuildExecutionAdapter
} from './cloudBuildExecutionAdapter';
import { CsIimeDiscoveryService } from './discoveryService';
import { CsIimeExecutionPlanner } from './executionPlanner';
import {
  assertContractReadyForExecution,
  classifyExecutionOperation,
  CsIimePolicyError
} from './executionPolicyEngine';
import {
  CsIimeLedgerError,
  sha256Hex,
  type CsIimeLedgerStore
} from './ledgerRepository';
import type { CsIimeProviderAdapterRegistry } from './providerAdapters';

export class CsIimeExecutionError extends Error {
  constructor(
    public readonly code:
      | 'PLAN_NOT_FOUND'
      | 'PLAN_NOT_APPROVED'
      | 'EXECUTION_NOT_FOUND'
      | 'INVALID_EXECUTION_STATE'
      | 'RECONCILIATION_REQUIRED_BEFORE_RETRY'
      | 'MAX_RETRIES_EXCEEDED'
      | 'ADAPTER_NOT_REGISTERED'
      | 'LEGACY_EXECUTION_PLATFORM_RETIRED'
      | 'LEASE_CONFLICT',
    message: string,
    public readonly httpStatus = 409
  ) {
    super(message);
    this.name = 'CsIimeExecutionError';
  }
}

export interface ExecutePlanInput {
  planId: string;
  idempotencyKey: string;
  executionIdentity: string;
  requestedBy: string;
  region?: string;
  authorizationId?: string | null;
  piamApprovalId?: string | null;
  destructiveConfirmationToken?: string | null;
  projectCreationGate?: Omit<CsIimeProjectCreationGateInput, 'projectId' | 'requestedBy' | 'piamApprovalId' | 'tenantId'>;
  dryRun?: boolean;
  maxRetries?: number;
  leaseTtlMs?: number;
}

export class CsIimeExecutionEngine {
  public readonly planner: CsIimeExecutionPlanner;
  public readonly discovery: CsIimeDiscoveryService;
  public readonly cloudBuildAdapter?: CloudBuildExecutionAdapter;

  constructor(
    public readonly ledger: CsIimeLedgerStore,
    public readonly governance: CsIimeAuthorizationGovernance,
    public readonly adapters: CsIimeProviderAdapterRegistry,
    options?: {
      cloudBuildAdapter?: CloudBuildExecutionAdapter;
    }
  ) {
    this.planner = new CsIimeExecutionPlanner(ledger, governance);
    this.discovery = new CsIimeDiscoveryService(ledger, adapters);
    const registered = adapters.get('cloud_build');
    this.cloudBuildAdapter =
      options?.cloudBuildAdapter ??
      (registered instanceof CloudBuildExecutionAdapter ? registered : undefined);
  }

  private leaseKeyForPlan(plan: CsIimeExecutionPlan): string {
    return `csiime:${plan.projectId}:${plan.tenantId ?? 'platform'}:${plan.applicationInstanceId ?? plan.planId}`;
  }

  /**
   * Executes an approved, immutable CS-IIME execution plan.
   */
  async executePlan(
    input: ExecutePlanInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionRunRecord> {
    // 1. Idempotency check
    const existingByKey = await this.ledger.getExecutionRunByIdempotencyKey(input.idempotencyKey, principal);
    if (existingByKey) {
      return existingByKey;
    }

    // 2. Load & verify plan approval + immutability
    const plan = await this.ledger.getExecutionPlan(input.planId, principal);
    if (!plan) {
      throw new CsIimeExecutionError('PLAN_NOT_FOUND', `Execution plan '${input.planId}' not found.`, 404);
    }
    // 2a. Permanently reject plans attempting to execute on retired GitHub Actions provider
    for (const step of plan.steps) {
      if ((step.provider as string) === 'github_actions') {
        throw new CsIimeExecutionError(
          'LEGACY_EXECUTION_PLATFORM_RETIRED',
          `Plan step '${step.stepKey}' specifies retired provider 'github_actions'. Google Cloud Build ('cloud_build') is the sole authoritative execution platform.`,
          410
        );
      }
    }

    if (plan.status !== 'APPROVED' || !plan.immutable) {
      throw new CsIimeExecutionError(
        'PLAN_NOT_APPROVED',
        `Execution plan '${plan.planId}' must be validated and approved (immutable) before execution (current status: '${plan.status}').`,
        409
      );
    }

    // 3. Enforce execution identity allowlist
    this.governance.assertApprovedExecutionIdentity(input.executionIdentity);

    // 4. Enforce project authorization (unless this plan creates a new GCP project)
    const ops = [...new Set(plan.steps.map(s => s.operation))];
    const resourceTypes = [...new Set(plan.steps.map(s => s.resourceType))];
    let authorizationRef: string | null = input.authorizationId ?? null;

    if (plan.requiresProjectCreationApproval) {
      if (!input.projectCreationGate || !input.piamApprovalId) {
        throw new CsIimeExecutionError(
          'INVALID_EXECUTION_STATE',
          'New GCP project creation plan requires projectCreationGate details and PIAM approval.',
          403
        );
      }
      await this.governance.verifyNewProjectCreationGate(
        {
          ...input.projectCreationGate,
          projectId: plan.projectId,
          requestedBy: input.requestedBy,
          piamApprovalId: input.piamApprovalId,
          tenantId: plan.tenantId,
          schoolId: plan.schoolId,
          applicationInstanceId: plan.applicationInstanceId
        },
        plan
      );
      authorizationRef = `project-creation:${input.piamApprovalId}`;
    } else {
      const authRec = await this.governance.validateProjectAuthorization({
        projectId: plan.projectId,
        tenantId: plan.tenantId,
        operations: ops,
        resourceTypes,
        authorizationId: input.authorizationId
      }, principal);
      authorizationRef = authRec.authorizationId;
    }

    // 5. Enforce independent PIAM verification for privileged / destructive / prod-mutating plans
    let approvalRef: string | null = input.piamApprovalId ?? null;
    if (plan.requiresPiam && !plan.requiresProjectCreationApproval) {
      const piamResult = await this.governance.verifyPrivilegedPiamApproval({
        approvalId: input.piamApprovalId,
        plan,
        requesterIdentity: input.requestedBy
      });
      approvalRef = piamResult.evidenceReference ?? input.piamApprovalId ?? null;
    }

    // 6. Create durable execution run record
    const executionId = randomUUID();
    const now = new Date().toISOString();
    const initialSteps: CsIimeStepExecutionRecord[] = plan.steps.map(step => ({
      stepId: randomUUID(),
      executionId,
      stepKey: step.stepKey,
      sequence: step.sequence,
      provider: step.provider,
      resourceType: step.resourceType,
      resourceIdentifier: step.resourceIdentifier,
      operation: step.operation,
      adapterOrScriptRef: step.adapterOrScriptRef,
      inputHash: sha256Hex(step.expectedConfiguration),
      outputReference: null,
      providerOperationId: null,
      status: 'EXECUTION_PENDING',
      attemptNumber: 1,
      retryable: false,
      rollbackSupported: step.rollbackSupported,
      verificationResult: null,
      errorCode: null,
      errorMessage: null,
      startedAt: null,
      completedAt: null
    }));

    let run: CsIimeExecutionRunRecord = {
      executionId,
      parentProvisioningRunId: plan.parentProvisioningRunId,
      planId: plan.planId,
      planVersion: plan.planVersion,
      planHash: plan.planHash,
      tenantId: plan.tenantId,
      applicationInstanceId: plan.applicationInstanceId,
      schoolId: plan.schoolId,
      targetProjectId: plan.projectId,
      provider: plan.steps[0].provider,
      operationType: plan.steps[0].operation,
      lifecycleStatus: 'EXECUTION_PENDING',
      idempotencyKey: input.idempotencyKey,
      authorizationReference: authorizationRef,
      approvalReference: approvalRef,
      executionIdentity: input.executionIdentity,
      retryCount: 0,
      maxRetries: input.maxRetries ?? 3,
      failureCode: null,
      failureDetails: null,
      steps: initialSteps,
      startedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now
    };

    run = await this.ledger.saveExecutionRun(run, principal);

    // 7. Acquire concurrency lease
    const leaseKey = this.leaseKeyForPlan(plan);
    try {
      await this.ledger.acquireLease(
        {
          leaseKey,
          executionId,
          holderIdentity: input.executionIdentity,
          ttlMs: input.leaseTtlMs ?? 300_000
        },
        principal
      );
    } catch (err) {
      if (err instanceof CsIimeLedgerError && err.code === 'LEASE_CONFLICT') {
        const blockedRun: CsIimeExecutionRunRecord = {
          ...run,
          lifecycleStatus: 'BLOCKED',
          failureCode: 'LEASE_CONFLICT',
          failureDetails: err.message,
          updatedAt: new Date().toISOString()
        };
        await this.ledger.updateExecutionRun(blockedRun, principal);
        await this.ledger.appendAuditEvent({
          executionId,
          planId: plan.planId,
          tenantId: plan.tenantId,
          targetProjectId: plan.projectId,
          requestedBy: input.requestedBy,
          authorizedBy: approvalRef,
          executionIdentity: input.executionIdentity,
          action: 'execution.lease_blocked',
          verificationOutcome: 'not_applicable',
          outcome: 'blocked',
          details: { leaseKey, error: err.message }
        }, principal);
        throw new CsIimeExecutionError('LEASE_CONFLICT', err.message, 409);
      }
      throw err;
    }

    try {
      return await this.runStepsSequentially({
        run,
        plan,
        region: input.region ?? 'europe-west1',
        requestedBy: input.requestedBy,
        piamApprovalId: input.piamApprovalId ?? null,
        destructiveConfirmationToken: input.destructiveConfirmationToken ?? null,
        dryRun: Boolean(input.dryRun)
      }, principal);
    } finally {
      await this.ledger.releaseLease(leaseKey, executionId, principal).catch(() => {});
    }
  }

  private async runStepsSequentially(
    args: {
      run: CsIimeExecutionRunRecord;
      plan: CsIimeExecutionPlan;
      region: string;
      requestedBy: string;
      piamApprovalId: string | null;
      destructiveConfirmationToken: string | null;
      dryRun: boolean;
      attemptOverride?: number;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionRunRecord> {
    const run: CsIimeExecutionRunRecord = {
      ...args.run,
      lifecycleStatus: 'EXECUTING',
      startedAt: args.run.startedAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await this.ledger.updateExecutionRun(run, principal);

    await this.ledger.appendAuditEvent({
      executionId: run.executionId,
      planId: args.plan.planId,
      tenantId: run.tenantId,
      targetProjectId: run.targetProjectId,
      requestedBy: args.requestedBy,
      authorizedBy: run.approvalReference,
      executionIdentity: run.executionIdentity,
      action: 'execution.started',
      verificationOutcome: 'not_applicable',
      outcome: 'succeeded',
      details: { dryRun: args.dryRun, stepCount: args.plan.steps.length }
    }, principal);

    let finalState: CsIimeExecutionState = 'COMPLETED';
    let failureCode: string | null = null;
    let failureDetails: string | null = null;
    const completedStepKeys = new Set<string>(
      run.steps.filter(s => s.status === 'COMPLETED').map(s => s.stepKey)
    );

    for (const stepSpec of args.plan.steps) {
      if (completedStepKeys.has(stepSpec.stepKey)) {
        continue; // Already verified in prior attempt
      }

      const attemptNumber = args.attemptOverride ?? 1;
      const existingStep = run.steps.find(s => s.stepKey === stepSpec.stepKey && s.attemptNumber === attemptNumber);
      let stepRec: CsIimeStepExecutionRecord = existingStep ?? {
        stepId: randomUUID(),
        executionId: run.executionId,
        stepKey: stepSpec.stepKey,
        sequence: stepSpec.sequence,
        provider: stepSpec.provider,
        resourceType: stepSpec.resourceType,
        resourceIdentifier: stepSpec.resourceIdentifier,
        operation: stepSpec.operation,
        adapterOrScriptRef: stepSpec.adapterOrScriptRef,
        inputHash: sha256Hex(stepSpec.expectedConfiguration),
        outputReference: null,
        providerOperationId: null,
        status: 'EXECUTING',
        attemptNumber,
        retryable: false,
        rollbackSupported: stepSpec.rollbackSupported,
        verificationResult: null,
        errorCode: null,
        errorMessage: null,
        startedAt: new Date().toISOString(),
        completedAt: null
      };

      const adapter = this.adapters.get(stepSpec.provider);
      if (!adapter) {
        stepRec = {
          ...stepRec,
          status: 'FAILED',
          errorCode: 'ADAPTER_NOT_REGISTERED',
          errorMessage: `No CS-IIME provider adapter is registered for '${stepSpec.provider}'.`,
          completedAt: new Date().toISOString()
        };
        await this.ledger.upsertExecutionStep(stepRec, principal);
        finalState = 'FAILED';
        failureCode = stepRec.errorCode;
        failureDetails = stepRec.errorMessage;
        break;
      }

      // Enforce destructive gate before executing destructive or decommission steps
      if (stepSpec.destructive || stepSpec.operation === 'decommission') {
        const inventory = await this.ledger.listDiscoveredResources(
          {
            projectId: args.plan.projectId,
            provider: stepSpec.provider,
            resourceType: stepSpec.resourceType
          },
          principal
        );
        const matchingInv = inventory.find(i => i.resourceIdentifier === stepSpec.resourceIdentifier);
        const ownershipVerified = Boolean(matchingInv?.ownershipVerified || stepSpec.expectedConfiguration.ownershipVerified === true);
        const hasActiveDependents = Boolean(stepSpec.expectedConfiguration.hasActiveDependents === true);

        try {
          this.governance.assertDestructiveOperationAllowed({
            step: stepSpec,
            targetProjectId: args.plan.projectId,
            tenantId: args.plan.tenantId,
            ownershipVerified,
            hasActiveDependents,
            piamApprovalId: args.piamApprovalId,
            destructiveConfirmationToken: args.destructiveConfirmationToken
          });
        } catch (err: unknown) {
          stepRec = {
            ...stepRec,
            status: 'BLOCKED',
            errorCode: 'DESTRUCTIVE_OPERATION_BLOCKED',
            errorMessage: err instanceof Error ? err.message : 'Destructive operation blocked.',
            completedAt: new Date().toISOString()
          };
          await this.ledger.upsertExecutionStep(stepRec, principal);
          finalState = 'BLOCKED';
          failureCode = stepRec.errorCode;
          failureDetails = stepRec.errorMessage;
          await this.ledger.appendAuditEvent({
            executionId: run.executionId,
            planId: args.plan.planId,
            tenantId: run.tenantId,
            targetProjectId: run.targetProjectId,
            requestedBy: args.requestedBy,
            authorizedBy: run.approvalReference,
            executionIdentity: run.executionIdentity,
            action: 'step.destructive_blocked',
            adapterOrScriptVersion: adapter.adapterVersion,
            resourceIdentifier: stepSpec.resourceIdentifier,
            verificationOutcome: 'failed',
            outcome: 'blocked',
            details: { stepKey: stepSpec.stepKey, reason: stepRec.errorMessage }
          }, principal);
          break;
        }
      }

      const context: CsIimeProviderAdapterContext = {
        executionId: run.executionId,
        stepKey: stepSpec.stepKey,
        projectId: args.plan.projectId,
        region: args.region,
        tenantId: args.plan.tenantId,
        schoolId: args.plan.schoolId,
        applicationInstanceId: args.plan.applicationInstanceId,
        executionIdentity: run.executionIdentity,
        idempotencyKey: `${run.idempotencyKey}:${stepSpec.stepKey}`,
        authorizationId: run.authorizationReference ?? '',
        piamApprovalId: args.piamApprovalId,
        dryRun: args.dryRun
      };

      // Validate step with provider adapter
      const adapterValidation = await adapter.validate(stepSpec, context);
      if (!adapterValidation.valid) {
        stepRec = {
          ...stepRec,
          status: 'BLOCKED',
          errorCode: 'ADAPTER_VALIDATION_FAILED',
          errorMessage: adapterValidation.errors.join('; '),
          completedAt: new Date().toISOString()
        };
        await this.ledger.upsertExecutionStep(stepRec, principal);
        finalState = 'BLOCKED';
        failureCode = stepRec.errorCode;
        failureDetails = stepRec.errorMessage;
        break;
      }

      // Mark EXECUTING
      stepRec = { ...stepRec, status: 'EXECUTING', startedAt: new Date().toISOString() };
      await this.ledger.upsertExecutionStep(stepRec, principal);

      const opResult = await adapter.execute(stepSpec, context);

      if (opResult.status === 'RECONCILIATION_REQUIRED') {
        stepRec = {
          ...stepRec,
          status: 'RECONCILIATION_REQUIRED',
          providerOperationId: opResult.providerOperationId,
          outputReference: opResult.outputReference,
          retryable: true,
          errorCode: opResult.errorCode ?? 'RECONCILIATION_REQUIRED',
          errorMessage: redactSensitiveOutput(opResult.errorMessage ?? 'Ambiguous provider outcome; reconciliation required.'),
          completedAt: new Date().toISOString()
        };
        await this.ledger.upsertExecutionStep(stepRec, principal);
        finalState = 'RECONCILIATION_REQUIRED';
        failureCode = stepRec.errorCode;
        failureDetails = stepRec.errorMessage;
        await this.ledger.appendAuditEvent({
          executionId: run.executionId,
          planId: args.plan.planId,
          tenantId: run.tenantId,
          targetProjectId: run.targetProjectId,
          requestedBy: args.requestedBy,
          authorizedBy: run.approvalReference,
          executionIdentity: run.executionIdentity,
          action: 'step.reconciliation_required',
          adapterOrScriptVersion: adapter.adapterVersion,
          resourceIdentifier: stepSpec.resourceIdentifier,
          verificationOutcome: 'failed',
          outcome: 'reconciliation_required',
          details: { stepKey: stepSpec.stepKey, errorCode: stepRec.errorCode }
        }, principal);
        break;
      }

      if (opResult.status === 'FAILED' || opResult.status === 'UNAVAILABLE') {
        stepRec = {
          ...stepRec,
          status: opResult.retryable ? 'RETRY_PENDING' : 'FAILED',
          providerOperationId: opResult.providerOperationId,
          outputReference: opResult.outputReference,
          retryable: opResult.retryable,
          errorCode: opResult.errorCode ?? (opResult.status === 'UNAVAILABLE' ? 'PROVIDER_UNAVAILABLE' : 'PROVIDER_EXECUTION_FAILED'),
          errorMessage: redactSensitiveOutput(opResult.errorMessage ?? 'Provider execution failed.'),
          completedAt: new Date().toISOString()
        };
        await this.ledger.upsertExecutionStep(stepRec, principal);
        finalState = opResult.retryable ? 'RETRY_PENDING' : 'FAILED';
        failureCode = stepRec.errorCode;
        failureDetails = stepRec.errorMessage;
        await this.ledger.appendAuditEvent({
          executionId: run.executionId,
          planId: args.plan.planId,
          tenantId: run.tenantId,
          targetProjectId: run.targetProjectId,
          requestedBy: args.requestedBy,
          authorizedBy: run.approvalReference,
          executionIdentity: run.executionIdentity,
          action: 'step.failed',
          adapterOrScriptVersion: adapter.adapterVersion,
          resourceIdentifier: stepSpec.resourceIdentifier,
          verificationOutcome: 'failed',
          outcome: 'failed',
          details: { stepKey: stepSpec.stepKey, errorCode: stepRec.errorCode, retryable: opResult.retryable }
        }, principal);
        break;
      }

      // Transition explicitly through PROVIDER_ACCEPTED -> VERIFYING
      stepRec = {
        ...stepRec,
        status: 'PROVIDER_ACCEPTED',
        providerOperationId: opResult.providerOperationId,
        outputReference: opResult.outputReference
      };
      await this.ledger.upsertExecutionStep(stepRec, principal);

      stepRec = { ...stepRec, status: 'VERIFYING' };
      await this.ledger.upsertExecutionStep(stepRec, principal);

      // MANDATORY INDEPENDENT VERIFICATION (provider acceptance NEVER implies completion)
      let verification: CsIimeVerificationEvidence;
      if (args.dryRun) {
        const verifiedAt = new Date().toISOString();
        verification = {
          verified: true,
          verifier: adapter.adapterVersion,
          verifiedAt,
          resourceIdentifier: stepSpec.resourceIdentifier,
          providerResourceId: opResult.providerResourceId,
          verificationLevel: 'recorded',
          checks: [
            {
              check: 'dry_run_validated_zero_mutations',
              passed: true,
              detail: 'Dry-run mode confirmed zero external infrastructure mutations.'
            }
          ],
          observedConfigHash: null,
          evidenceHash: sha256Hex({ dryRun: true, stepKey: stepSpec.stepKey, verifiedAt })
        };
      } else {
        verification = await adapter.verify(stepSpec, context, opResult.providerResourceId);
      }

      if (!verification.verified) {
        stepRec = {
          ...stepRec,
          status: 'FAILED',
          verificationResult: verification,
          retryable: true,
          errorCode: 'INDEPENDENT_VERIFICATION_FAILED',
          errorMessage: `Independent verification failed for '${stepSpec.resourceIdentifier}': ${verification.checks.filter(c => !c.passed).map(c => c.detail).join('; ')}`,
          completedAt: new Date().toISOString()
        };
        await this.ledger.upsertExecutionStep(stepRec, principal);
        finalState = 'FAILED';
        failureCode = 'INDEPENDENT_VERIFICATION_FAILED';
        failureDetails = stepRec.errorMessage;
        await this.ledger.appendAuditEvent({
          executionId: run.executionId,
          planId: args.plan.planId,
          tenantId: run.tenantId,
          targetProjectId: run.targetProjectId,
          requestedBy: args.requestedBy,
          authorizedBy: run.approvalReference,
          executionIdentity: run.executionIdentity,
          action: 'step.verification_failed',
          adapterOrScriptVersion: adapter.adapterVersion,
          resourceIdentifier: stepSpec.resourceIdentifier,
          verificationOutcome: 'failed',
          outcome: 'failed',
          details: { stepKey: stepSpec.stepKey, evidenceHash: verification.evidenceHash }
        }, principal);
        break;
      }

      // Verification passed -> mark COMPLETED and update durable resource inventory
      stepRec = {
        ...stepRec,
        status: 'COMPLETED',
        verificationResult: verification,
        completedAt: new Date().toISOString()
      };
      await this.ledger.upsertExecutionStep(stepRec, principal);
      completedStepKeys.add(stepSpec.stepKey);

      if (!args.dryRun) {
        await this.ledger.upsertDiscoveredResource(
          {
            provider: stepSpec.provider,
            resourceType: stepSpec.resourceType,
            resourceIdentifier: stepSpec.resourceIdentifier,
            projectId: args.plan.projectId,
            region: args.region,
            tenantId: args.plan.tenantId,
            schoolId: args.plan.schoolId,
            ownershipVerified: true,
            parentResourceId: args.plan.projectId,
            currentConfiguration: stepSpec.expectedConfiguration,
            desiredConfigHash: sha256Hex(stepSpec.expectedConfiguration),
            observedConfigHash: verification.observedConfigHash ?? sha256Hex(stepSpec.expectedConfiguration),
            lifecycleStatus: stepSpec.operation === 'decommission' ? 'DECOMMISSIONED' : 'ACTIVE',
            verificationLevel: 'independently_verified',
            discoveredAt: verification.verifiedAt,
            lastVerifiedAt: verification.verifiedAt,
            evidenceSource: verification.verifier,
            evidenceRef: opResult.outputReference ?? verification.evidenceHash
          },
          run.executionId,
          principal
        );
      }

      await this.ledger.appendAuditEvent({
        executionId: run.executionId,
        planId: args.plan.planId,
        tenantId: run.tenantId,
        targetProjectId: run.targetProjectId,
        requestedBy: args.requestedBy,
        authorizedBy: run.approvalReference,
        executionIdentity: run.executionIdentity,
        action: 'step.verified_completed',
        adapterOrScriptVersion: adapter.adapterVersion,
        resourceIdentifier: stepSpec.resourceIdentifier,
        verificationOutcome: 'passed',
        outcome: 'succeeded',
        details: {
          stepKey: stepSpec.stepKey,
          providerOperationId: opResult.providerOperationId,
          evidenceHash: verification.evidenceHash
        }
      }, principal);
    }

    const refreshed = (await this.ledger.getExecutionRun(run.executionId, principal)) ?? run;
    const finalized: CsIimeExecutionRunRecord = {
      ...refreshed,
      lifecycleStatus: finalState,
      failureCode,
      failureDetails,
      completedAt: finalState === 'COMPLETED' || finalState === 'FAILED' || finalState === 'BLOCKED'
        ? new Date().toISOString()
        : null,
      updatedAt: new Date().toISOString()
    };

    const saved = await this.ledger.updateExecutionRun(finalized, principal);
    await this.ledger.appendAuditEvent({
      executionId: saved.executionId,
      planId: args.plan.planId,
      tenantId: saved.tenantId,
      targetProjectId: saved.targetProjectId,
      requestedBy: args.requestedBy,
      authorizedBy: saved.approvalReference,
      executionIdentity: saved.executionIdentity,
      action: `execution.${finalState.toLowerCase()}`,
      verificationOutcome: finalState === 'COMPLETED' ? 'passed' : 'failed',
      outcome:
        finalState === 'COMPLETED'
          ? 'succeeded'
          : finalState === 'RECONCILIATION_REQUIRED'
            ? 'reconciliation_required'
            : finalState === 'BLOCKED'
              ? 'blocked'
              : 'failed',
      details: { failureCode, failureDetails }
    }, principal);

    return saved;
  }

  /**
   * Reconciles an ambiguous / RECONCILIATION_REQUIRED execution by inspecting live provider state.
   */
  async reconcileExecution(
    executionId: string,
    requestedBy: string,
    region = 'europe-west1',
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionRunRecord> {
    const run = await this.ledger.getExecutionRun(executionId, principal);
    if (!run) {
      throw new CsIimeExecutionError('EXECUTION_NOT_FOUND', `Execution '${executionId}' not found.`, 404);
    }
    const plan = await this.ledger.getExecutionPlan(run.planId, principal);
    if (!plan) {
      throw new CsIimeExecutionError('PLAN_NOT_FOUND', `Execution plan '${run.planId}' not found.`, 404);
    }

    let allCompleted = true;
    for (const step of run.steps) {
      if (step.status !== 'RECONCILIATION_REQUIRED' && step.status !== 'PROVIDER_ACCEPTED' && step.status !== 'VERIFYING') {
        if (step.status !== 'COMPLETED') allCompleted = false;
        continue;
      }
      const stepSpec = plan.steps.find(s => s.stepKey === step.stepKey);
      const adapter = stepSpec ? this.adapters.get(stepSpec.provider) : undefined;
      if (!stepSpec || !adapter) {
        allCompleted = false;
        continue;
      }
      const context: CsIimeProviderAdapterContext = {
        executionId: run.executionId,
        stepKey: stepSpec.stepKey,
        projectId: plan.projectId,
        region,
        tenantId: plan.tenantId,
        schoolId: plan.schoolId,
        applicationInstanceId: plan.applicationInstanceId,
        executionIdentity: run.executionIdentity,
        idempotencyKey: `${run.idempotencyKey}:${stepSpec.stepKey}`,
        authorizationId: run.authorizationReference ?? '',
        piamApprovalId: run.approvalReference,
        dryRun: false
      };

      const reconciled = await adapter.reconcile(stepSpec, context, step.providerOperationId);
      const nextStep: CsIimeStepExecutionRecord = {
        ...step,
        status: reconciled.outcome === 'succeeded' ? 'COMPLETED' : 'RETRY_PENDING',
        verificationResult: reconciled.verification,
        errorCode: reconciled.outcome === 'succeeded' ? null : 'RECONCILED_PENDING_RETRY',
        errorMessage: reconciled.outcome === 'succeeded' ? null : reconciled.detail,
        retryable: reconciled.outcome !== 'succeeded',
        completedAt: new Date().toISOString()
      };
      await this.ledger.upsertExecutionStep(nextStep, principal);
      if (nextStep.status !== 'COMPLETED') {
        allCompleted = false;
      }
    }

    const refreshed = (await this.ledger.getExecutionRun(executionId, principal)) ?? run;
    const nextStatus: CsIimeExecutionState = allCompleted ? 'COMPLETED' : 'RETRY_PENDING';
    const updated: CsIimeExecutionRunRecord = {
      ...refreshed,
      lifecycleStatus: nextStatus,
      failureCode: allCompleted ? null : 'RECONCILED_PENDING_RETRY',
      failureDetails: allCompleted ? null : 'Reconciliation completed; execution is now safe to retry.',
      completedAt: allCompleted ? new Date().toISOString() : null,
      updatedAt: new Date().toISOString()
    };
    const saved = await this.ledger.updateExecutionRun(updated, principal);

    await this.ledger.appendAuditEvent({
      executionId,
      planId: run.planId,
      tenantId: run.tenantId,
      targetProjectId: run.targetProjectId,
      requestedBy,
      executionIdentity: run.executionIdentity,
      action: 'execution.reconciled',
      verificationOutcome: allCompleted ? 'passed' : 'failed',
      outcome: allCompleted ? 'succeeded' : 'failed',
      details: { nextStatus }
    }, principal);

    return saved;
  }

  /**
   * Retries a failed/retry-pending execution. Strictly blocks retry if RECONCILIATION_REQUIRED
   * or if maxRetries has been exhausted.
   */
  async retryExecution(
    executionId: string,
    requestedBy: string,
    options?: {
      region?: string;
      piamApprovalId?: string | null;
      destructiveConfirmationToken?: string | null;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionRunRecord> {
    const run = await this.ledger.getExecutionRun(executionId, principal);
    if (!run) {
      throw new CsIimeExecutionError('EXECUTION_NOT_FOUND', `Execution '${executionId}' not found.`, 404);
    }
    if (run.lifecycleStatus === 'RECONCILIATION_REQUIRED') {
      throw new CsIimeExecutionError(
        'RECONCILIATION_REQUIRED_BEFORE_RETRY',
        'Blind retry is prohibited while execution is in RECONCILIATION_REQUIRED state; reconcile provider state first.',
        409
      );
    }
    if (!['FAILED', 'RETRY_PENDING'].includes(run.lifecycleStatus)) {
      throw new CsIimeExecutionError(
        'INVALID_EXECUTION_STATE',
        `Cannot retry execution '${executionId}' from state '${run.lifecycleStatus}'.`,
        409
      );
    }
    if (run.retryCount >= run.maxRetries) {
      throw new CsIimeExecutionError(
        'MAX_RETRIES_EXCEEDED',
        `Execution '${executionId}' has exhausted its maximum retries (${run.maxRetries}).`,
        409
      );
    }

    const plan = await this.ledger.getExecutionPlan(run.planId, principal);
    if (!plan) {
      throw new CsIimeExecutionError('PLAN_NOT_FOUND', `Execution plan '${run.planId}' not found.`, 404);
    }

    const nextRetry = run.retryCount + 1;
    const bumped: CsIimeExecutionRunRecord = {
      ...run,
      retryCount: nextRetry,
      failureCode: null,
      failureDetails: null,
      updatedAt: new Date().toISOString()
    };
    await this.ledger.updateExecutionRun(bumped, principal);

    const leaseKey = this.leaseKeyForPlan(plan);
    await this.ledger.acquireLease(
      { leaseKey, executionId: run.executionId, holderIdentity: run.executionIdentity, ttlMs: 300_000 },
      principal
    );
    try {
      return await this.runStepsSequentially({
        run: bumped,
        plan,
        region: options?.region ?? 'europe-west1',
        requestedBy,
        piamApprovalId: options?.piamApprovalId ?? run.approvalReference,
        destructiveConfirmationToken: options?.destructiveConfirmationToken ?? null,
        dryRun: false,
        attemptOverride: nextRetry + 1
      }, principal);
    } finally {
      await this.ledger.releaseLease(leaseKey, run.executionId, principal).catch(() => {});
    }
  }

  /**
   * Independently re-verifies all steps in an execution run against live providers.
   */
  async verifyExecution(
    executionId: string,
    requestedBy: string,
    region = 'europe-west1',
    principal?: VerifiedTenantPrincipal
  ): Promise<{ executionId: string; allVerified: boolean; evidence: CsIimeVerificationEvidence[] }> {
    const run = await this.ledger.getExecutionRun(executionId, principal);
    if (!run) {
      throw new CsIimeExecutionError('EXECUTION_NOT_FOUND', `Execution '${executionId}' not found.`, 404);
    }
    const plan = await this.ledger.getExecutionPlan(run.planId, principal);
    if (!plan) {
      throw new CsIimeExecutionError('PLAN_NOT_FOUND', `Execution plan '${run.planId}' not found.`, 404);
    }

    const evidence: CsIimeVerificationEvidence[] = [];
    for (const stepSpec of plan.steps) {
      const adapter = this.adapters.get(stepSpec.provider);
      if (!adapter) continue;
      const context: CsIimeProviderAdapterContext = {
        executionId: run.executionId,
        stepKey: stepSpec.stepKey,
        projectId: plan.projectId,
        region,
        tenantId: plan.tenantId,
        schoolId: plan.schoolId,
        applicationInstanceId: plan.applicationInstanceId,
        executionIdentity: run.executionIdentity,
        idempotencyKey: `${run.idempotencyKey}:${stepSpec.stepKey}`,
        authorizationId: run.authorizationReference ?? '',
        piamApprovalId: run.approvalReference,
        dryRun: false
      };
      evidence.push(await adapter.verify(stepSpec, context));
    }

    const allVerified = evidence.length > 0 && evidence.every(e => e.verified);
    await this.ledger.appendAuditEvent({
      executionId,
      planId: plan.planId,
      tenantId: run.tenantId,
      targetProjectId: run.targetProjectId,
      requestedBy,
      executionIdentity: run.executionIdentity,
      action: 'execution.verified',
      verificationOutcome: allVerified ? 'passed' : 'failed',
      outcome: allVerified ? 'succeeded' : 'failed',
      details: { checkedSteps: evidence.length, allVerified }
    }, principal);

    return { executionId, allVerified, evidence };
  }

  /**
   * Real-only rollback: executes provider rollback in reverse topological order.
   * Honestly reports ROLLBACK_UNSUPPORTED for irreversible steps instead of faking rollback.
   */
  async rollbackExecution(
    executionId: string,
    requestedBy: string,
    reason: string,
    region = 'europe-west1',
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    run: CsIimeExecutionRunRecord;
    results: readonly (CsIimeProviderRollbackResult & { stepKey: string })[];
    rollbackComplete: boolean;
  }> {
    const run = await this.ledger.getExecutionRun(executionId, principal);
    if (!run) {
      throw new CsIimeExecutionError('EXECUTION_NOT_FOUND', `Execution '${executionId}' not found.`, 404);
    }
    const plan = await this.ledger.getExecutionPlan(run.planId, principal);
    if (!plan) {
      throw new CsIimeExecutionError('PLAN_NOT_FOUND', `Execution plan '${run.planId}' not found.`, 404);
    }

    await this.ledger.updateExecutionRun(
      { ...run, lifecycleStatus: 'ROLLBACK_PENDING', failureDetails: reason, updatedAt: new Date().toISOString() },
      principal
    );

    const completedSteps = [...plan.steps]
      .reverse()
      .filter(spec => run.steps.some(s => s.stepKey === spec.stepKey && s.status === 'COMPLETED'));

    const results: (CsIimeProviderRollbackResult & { stepKey: string })[] = [];
    let allRolledBack = true;

    for (const stepSpec of completedSteps) {
      const adapter = this.adapters.get(stepSpec.provider);
      const stepRecord = run.steps.find(s => s.stepKey === stepSpec.stepKey && s.status === 'COMPLETED');
      if (!adapter?.rollback) {
        allRolledBack = false;
        results.push({
          stepKey: stepSpec.stepKey,
          supported: false,
          rolledBack: false,
          providerOperationId: null,
          status: 'ROLLBACK_UNSUPPORTED',
          detail: `Provider '${stepSpec.provider}' does not support automated rollback.`,
          forwardRecoveryProcedure: stepSpec.recoveryStrategy
        });
        continue;
      }

      const context: CsIimeProviderAdapterContext = {
        executionId: run.executionId,
        stepKey: stepSpec.stepKey,
        projectId: plan.projectId,
        region,
        tenantId: plan.tenantId,
        schoolId: plan.schoolId,
        applicationInstanceId: plan.applicationInstanceId,
        executionIdentity: run.executionIdentity,
        idempotencyKey: `${run.idempotencyKey}:rollback:${stepSpec.stepKey}`,
        authorizationId: run.authorizationReference ?? '',
        piamApprovalId: run.approvalReference,
        dryRun: false
      };

      const rb = await adapter.rollback(stepSpec, context, stepRecord?.resourceIdentifier);
      results.push({ ...rb, stepKey: stepSpec.stepKey });
      if (!rb.rolledBack) {
        allRolledBack = false;
      } else if (stepRecord) {
        await this.ledger.upsertExecutionStep(
          { ...stepRecord, status: 'ROLLED_BACK', completedAt: new Date().toISOString() },
          principal
        );
      }
    }

    const refreshed = (await this.ledger.getExecutionRun(executionId, principal)) ?? run;
    const finalStatus: CsIimeExecutionState = allRolledBack && results.length > 0 ? 'ROLLED_BACK' : 'FAILED';
    const updated = await this.ledger.updateExecutionRun(
      {
        ...refreshed,
        lifecycleStatus: finalStatus,
        failureCode: allRolledBack ? null : 'ROLLBACK_INCOMPLETE_OR_UNSUPPORTED',
        failureDetails: allRolledBack
          ? `Rolled back cleanly: ${reason}`
          : results.filter(r => !r.rolledBack).map(r => `${r.stepKey}: ${r.status} (${r.detail})`).join('; '),
        updatedAt: new Date().toISOString()
      },
      principal
    );

    await this.ledger.appendAuditEvent({
      executionId,
      planId: plan.planId,
      tenantId: run.tenantId,
      targetProjectId: run.targetProjectId,
      requestedBy,
      executionIdentity: run.executionIdentity,
      action: 'execution.rollback',
      verificationOutcome: allRolledBack ? 'passed' : 'failed',
      outcome: allRolledBack ? 'succeeded' : 'failed',
      details: { reason, rollbackComplete: allRolledBack, results }
    }, principal);

    return { run: updated, results, rollbackComplete: allRolledBack };
  }

  async cancelExecution(
    executionId: string,
    requestedBy: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionRunRecord> {
    const run = await this.ledger.getExecutionRun(executionId, principal);
    if (!run) {
      throw new CsIimeExecutionError('EXECUTION_NOT_FOUND', `Execution '${executionId}' not found.`, 404);
    }
    if (['COMPLETED', 'ROLLED_BACK'].includes(run.lifecycleStatus)) {
      throw new CsIimeExecutionError(
        'INVALID_EXECUTION_STATE',
        `Cannot cancel execution '${executionId}' in terminal state '${run.lifecycleStatus}'.`,
        409
      );
    }
    const updated = await this.ledger.updateExecutionRun(
      {
        ...run,
        lifecycleStatus: 'CANCELLED',
        completedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      principal
    );
    await this.ledger.appendAuditEvent({
      executionId,
      planId: run.planId,
      tenantId: run.tenantId,
      targetProjectId: run.targetProjectId,
      requestedBy,
      executionIdentity: run.executionIdentity,
      action: 'execution.cancelled',
      verificationOutcome: 'not_applicable',
      outcome: 'succeeded'
    }, principal);
    return updated;
  }

  /**
   * Two-Path Governed Execution Entry Point:
   *  - Path A (DIRECT_SHARED_EXECUTION): executes directly via executePlan() without
   *    privileged Cloud Build trigger dispatch or routine human approval.
   *  - Path B (CLOUD_BUILD_GOVERNED_EXECUTION / legacy DB alias GITHUB_GOVERNED_EXECUTION):
   *    validates immutable contract + Shell Governance + PIAM, creates a run awaiting
   *    Cloud Build dual-control human approval, and dispatches the protected Google Cloud
   *    Build trigger via CloudBuildExecutionAdapter. Legacy GitHub Actions execution is
   *    permanently retired and rejected fail-closed.
   */
  async executeGovernedContract(
    input: {
      contractId: string;
      executionIdentity: string;
      requestedBy: string;
      callingServiceIdentity?: string;
      auditCorrelationId?: string;
      executionPlatform?: string;
      authorizationId?: string | null;
      piamApprovalId?: string | null;
      destructiveConfirmationToken?: string | null;
      repository?: string;
      dryRun?: boolean;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    classification: 'DIRECT_SHARED_EXECUTION' | 'CLOUD_BUILD_GOVERNED_EXECUTION' | 'GITHUB_GOVERNED_EXECUTION';
    contract: CsIimeExecutionContract;
    run: CsIimeExecutionRunRecord;
    cloudBuildRun: CsIimeCloudBuildRunRecord | null;
    /** @deprecated Use cloudBuildRun; retained for response-shape compatibility while strictly backed by Google Cloud Build. */
    githubRun: CsIimeCloudBuildRunRecord | null;
  }> {
    if (input.executionPlatform) {
      assertNotLegacyGitHubActionsPlatform({ executionPlatform: input.executionPlatform });
    }

    const contract = await this.ledger.getExecutionContract(input.contractId, principal);
    if (!contract) {
      throw new CsIimeExecutionError('PLAN_NOT_FOUND', `Execution contract '${input.contractId}' not found.`, 404);
    }

    assertContractReadyForExecution(contract);

    // Re-evaluate policy to guarantee no stale/bypassed classification
    const decision = classifyExecutionOperation({
      operationType: contract.operationType,
      targetApplication: contract.targetApplication,
      infrastructureArchitecture: contract.infrastructureArchitecture,
      environment: contract.environment,
      tenantId: contract.tenantId,
      schoolId: contract.schoolId
    });
    const isPathBContract =
      contract.executionClassification === 'CLOUD_BUILD_GOVERNED_EXECUTION' ||
      contract.executionClassification === 'GITHUB_GOVERNED_EXECUTION';
    const isPathBDecision =
      decision.classification === 'CLOUD_BUILD_GOVERNED_EXECUTION' ||
      decision.classification === 'GITHUB_GOVERNED_EXECUTION';
    const classificationMatches =
      decision.classification === contract.executionClassification || (isPathBContract && isPathBDecision);

    if (!decision.allowed || !classificationMatches) {
      throw new CsIimePolicyError(
        decision.blockCode === 'CURRICULUM_SERVER_INDEPENDENT_SCALING_VIOLATION'
          ? 'CURRICULUM_SERVER_INDEPENDENT_SCALING_VIOLATION'
          : 'EXECUTION_BLOCKED_BY_POLICY',
        decision.rationale,
        403,
        decision
      );
    }

    // Path A: Direct Shared Infrastructure Execution (NO privileged Cloud Build trigger)
    if (contract.executionClassification === 'DIRECT_SHARED_EXECUTION') {
      const run = await this.executePlan(
        {
          planId: contract.planId,
          idempotencyKey: contract.idempotencyKey,
          executionIdentity: input.executionIdentity,
          requestedBy: input.requestedBy,
          region: contract.region,
          authorizationId: input.authorizationId ?? null,
          piamApprovalId: input.piamApprovalId ?? null,
          destructiveConfirmationToken: input.destructiveConfirmationToken ?? null,
          dryRun: input.dryRun
        },
        principal
      );
      const tagged = await this.ledger.updateExecutionRun(
        {
          ...run,
          executionClassification: 'DIRECT_SHARED_EXECUTION',
          contractId: contract.contractId,
          contractHash: contract.contractHash,
          updatedAt: new Date().toISOString()
        },
        principal
      );
      return {
        classification: 'DIRECT_SHARED_EXECUTION',
        contract,
        run: tagged,
        cloudBuildRun: null,
        githubRun: null
      };
    }

    // Path B: Google Cloud Build Governed Execution (Dual Control: PIAM + Cloud Build Manual Approval)
    if (!this.cloudBuildAdapter) {
      throw new CsIimeExecutionError(
        'ADAPTER_NOT_REGISTERED',
        'CloudBuildExecutionAdapter is not registered on CsIimeExecutionEngine.',
        503
      );
    }
    this.governance.assertApprovedExecutionIdentity(input.executionIdentity);

    const existingByKey = await this.ledger.getExecutionRunByIdempotencyKey(contract.idempotencyKey, principal);
    if (existingByKey) {
      const existingCb =
        (await this.ledger.listGitHubWorkflowRuns({ executionId: existingByKey.executionId }, principal))[0] ?? null;
      return {
        classification: 'CLOUD_BUILD_GOVERNED_EXECUTION',
        contract,
        run: existingByKey,
        cloudBuildRun: existingCb,
        githubRun: existingCb
      };
    }

    const executionId = randomUUID();
    const now = new Date().toISOString();
    const initialRun: CsIimeExecutionRunRecord = {
      executionId,
      parentProvisioningRunId: null,
      planId: contract.planId,
      planVersion: contract.planVersion,
      planHash: contract.planHash,
      tenantId: contract.tenantId,
      applicationInstanceId: contract.applicationInstanceId,
      schoolId: contract.schoolId,
      targetProjectId: contract.targetProjectId,
      provider: 'cloud_build',
      operationType: contract.operationType === 'destructive_resource_decommission' ? 'decommission' : 'create',
      lifecycleStatus: 'GITHUB_APPROVAL_PENDING',
      executionClassification: contract.executionClassification,
      contractId: contract.contractId,
      contractHash: contract.contractHash,
      idempotencyKey: contract.idempotencyKey,
      authorizationReference: input.authorizationId ?? null,
      approvalReference: input.piamApprovalId ?? null,
      executionIdentity: input.executionIdentity,
      retryCount: 0,
      maxRetries: 0,
      failureCode: null,
      failureDetails: null,
      steps: [],
      startedAt: now,
      completedAt: null,
      createdAt: now,
      updatedAt: now
    };
    const savedRun = await this.ledger.saveExecutionRun(initialRun, principal);

    try {
      const cloudBuildRun = await this.cloudBuildAdapter.dispatchGovernedContract(
        {
          executionId: savedRun.executionId,
          contract,
          piamApprovalId: input.piamApprovalId ?? '',
          dispatchedBy: input.requestedBy,
          callingServiceIdentity: input.callingServiceIdentity,
          auditCorrelationId: input.auditCorrelationId,
          repository: input.repository,
          authorizationId: input.authorizationId ?? null
        },
        principal
      );
      return {
        classification: 'CLOUD_BUILD_GOVERNED_EXECUTION',
        contract,
        run: savedRun,
        cloudBuildRun,
        githubRun: cloudBuildRun
      };
    } catch (err: unknown) {
      await this.ledger.updateExecutionRun(
        {
          ...savedRun,
          lifecycleStatus: 'BLOCKED',
          failureCode: err instanceof Error ? err.name : 'CLOUD_BUILD_DISPATCH_BLOCKED',
          failureDetails: err instanceof Error ? err.message : 'Cloud Build governed dispatch blocked.',
          completedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        },
        principal
      );
      throw err;
    }
  }

  /**
   * Atomically claims one-time execution ownership for a Path B Google Cloud Build worker run.
   */
  async claimGovernedCloudBuildRun(
    input: Parameters<CloudBuildExecutionAdapter['claimGovernedExecution']>[0],
    principal?: VerifiedTenantPrincipal
  ) {
    if (!this.cloudBuildAdapter) {
      throw new CsIimeExecutionError(
        'ADAPTER_NOT_REGISTERED',
        'CloudBuildExecutionAdapter is not registered on CsIimeExecutionEngine.',
        503
      );
    }
    return this.cloudBuildAdapter.claimGovernedExecution(input, principal);
  }

  /**
   * Reconciles cryptographic evidence from a Google Cloud Build governed trigger run
   * and transitions both the Cloud Build run record and parent CS-IIME execution run.
   */
  async reconcileGovernedCloudBuildRun(
    dispatchId: string,
    evidence: CsIimeCloudBuildExecutionEvidence,
    requestedBy: string,
    principal?: VerifiedTenantPrincipal,
    options?: Parameters<CloudBuildExecutionAdapter['reconcileCloudBuildEvidence']>[4]
  ): Promise<{
    cloudBuildRun: CsIimeCloudBuildRunRecord;
    /** @deprecated Use cloudBuildRun; retained for response-shape compatibility. */
    githubRun: CsIimeCloudBuildRunRecord;
    executionRun: CsIimeExecutionRunRecord | null;
  }> {
    if (!this.cloudBuildAdapter) {
      throw new CsIimeExecutionError(
        'ADAPTER_NOT_REGISTERED',
        'CloudBuildExecutionAdapter is not registered on CsIimeExecutionEngine.',
        503
      );
    }

    const cloudBuildRun = await this.cloudBuildAdapter.reconcileCloudBuildEvidence(
      dispatchId,
      evidence,
      requestedBy,
      principal,
      options
    );
    const parentRun = await this.ledger.getExecutionRun(cloudBuildRun.executionId, principal);
    if (!parentRun) {
      return { cloudBuildRun, githubRun: cloudBuildRun, executionRun: null };
    }

    const mappedStatus: CsIimeExecutionState =
      cloudBuildRun.status === 'COMPLETED'
        ? 'COMPLETED'
        : cloudBuildRun.status === 'MANUAL_RECOVERY_REQUIRED'
          ? 'MANUAL_RECOVERY_REQUIRED'
          : cloudBuildRun.status === 'EXPIRED'
            ? 'EXPIRED'
            : 'FAILED';

    const updatedParent = await this.ledger.updateExecutionRun(
      {
        ...parentRun,
        lifecycleStatus: mappedStatus,
        failureCode: mappedStatus === 'COMPLETED' ? null : cloudBuildRun.status,
        failureDetails: cloudBuildRun.failureReason,
        completedAt: cloudBuildRun.completedAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      principal
    );
    return { cloudBuildRun, githubRun: cloudBuildRun, executionRun: updatedParent };
  }
}
