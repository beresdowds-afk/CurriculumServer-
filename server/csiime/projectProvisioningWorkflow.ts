/**
 * CS-IIME Governed 20-Step End-to-End GCP Project Provisioning & Recovery Workflow.
 *
 * Implements Phase F of CS-IIME Priority 1 Infrastructure Execution with strict
 * dependency ordering, PIAM human-approval governance, mandatory independent verification,
 * durable checkpointing, restart recovery (`resumeProvisioning`), and honest reversibility
 * / compensation metadata.
 *
 * 20-Step Sequence:
 *  1. Validate provisioning request & least-privilege constraints
 *  2. Resolve project creation authorization (PIAM + separated human approver + identity)
 *  3. Discover whether target GCP project already exists
 *  4. Create GCP project (if missing)
 *  5. Independently verify project existence, project number & ACTIVE state
 *  6. Verify Cloud Billing account eligibility (open=true)
 *  7. Associate billing account to project
 *  8. Independently verify billing association
 *  9. Enable required GCP APIs (Service Usage v1 batchEnable)
 * 10. Independently verify enabled APIs
 * 11. Create required least-privilege service accounts (no user-managed SA keys)
 * 12. Configure least-privilege IAM bindings (never roles/owner or roles/editor)
 * 13. Independently verify effective IAM bindings
 * 14. Create Cloud SQL PostgreSQL instance (+ optional configuration)
 * 15. Configure Cloud SQL databases and IAM/app users
 * 16. Independently verify Cloud SQL instance (RUNNABLE) and database readiness
 * 17. Create Artifact Registry repository & required bootstrap resources
 * 18. Independently verify complete bootstrap manifest
 * 19. Generate consolidated project infrastructure readiness summary
 * 20. Commit final outcome & project authorization record to durable PostgreSQL ledger
 */

import { randomUUID } from 'node:crypto';
import type {
  CsIimeConcreteOperationName,
  CsIimeExecutionCheckpointRecord,
  CsIimeOperationExecutionRecord,
  CsIimeOperationType,
  CsIimeResourceType
} from '../../packages/shared-types/src/csiime';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  CsIimeAuthorizationError,
  FORBIDDEN_BROAD_IAM_ROLES
} from './authorizationGovernance';
import {
  assertSafeApiServiceName,
  assertSafeParentResource,
  assertSafeProjectId,
  GcpBillingResourceAdapter,
  normalizeBillingAccountName,
  stripSensitiveGcpFields
} from './gcpResourceAdapters';
import { sanitizeAuditDetails, sha256Hex } from './ledgerRepository';
import {
  CsIimeOperationDispatcher,
  CsIimeOperationError,
  type CsIimeBootstrapResourceSpec
} from './operationAdapters';

export interface GovernedProjectProvisioningRequest {
  readonly idempotencyKey: string;
  readonly projectId: string;
  readonly displayName: string;
  readonly organizationOrFolder: string;
  readonly billingAccountId: string;
  readonly region: string;
  readonly tenantId?: string | null;
  readonly schoolId?: string | null;
  readonly ownershipScope: 'platform' | 'tenant_dedicated';
  readonly requestedBy: string;
  readonly humanApprover: string;
  readonly piamApprovalId: string;
  readonly executionIdentity: string;
  readonly requiredApis: readonly string[];
  readonly serviceAccounts: readonly {
    readonly accountId: string;
    readonly displayName: string;
    readonly description?: string;
  }[];
  readonly iamBindings: readonly {
    readonly role: string;
    readonly member: string;
    readonly condition?: {
      readonly title: string;
      readonly description?: string;
      readonly expression: string;
    };
  }[];
  readonly cloudSql: {
    readonly instanceName: string;
    readonly databaseVersion?: string;
    readonly tier: string;
    readonly availabilityType?: 'ZONAL' | 'REGIONAL';
    readonly databases: readonly string[];
    readonly users: readonly {
      readonly userName: string;
      readonly type?: 'CLOUD_IAM_SERVICE_ACCOUNT' | 'BUILT_IN';
      readonly password?: string;
    }[];
  };
  readonly artifactRegistry: {
    readonly repositoryId: string;
    readonly format?: 'DOCKER';
    readonly description?: string;
  };
  readonly bootstrapResources: readonly CsIimeBootstrapResourceSpec[];
  readonly labels?: Record<string, string>;
}

export interface GovernedProjectProvisioningResult {
  readonly workflowExecutionId: string;
  readonly projectId: string;
  readonly region: string;
  readonly status: CsIimeExecutionCheckpointRecord['status'];
  readonly completedStepCount: number;
  readonly totalSteps: number;
  readonly checkpoint: CsIimeExecutionCheckpointRecord;
  readonly operations: readonly CsIimeOperationExecutionRecord[];
  readonly compensationPlan: {
    readonly reversibleStepsCompleted: readonly string[];
    readonly irreversibleStepsCompleted: readonly string[];
    readonly manualRecoveryGuidance: string;
  };
  readonly infrastructureReadinessSummary: Record<string, unknown> | null;
}

const TOTAL_WORKFLOW_STEPS = 20;

export class CsIimeGovernedProjectProvisioningWorkflow {
  constructor(private readonly dispatcher: CsIimeOperationDispatcher) {}

  private assertDurableLedgerIfProduction(): void {
    const enforce =
      process.env.NODE_ENV === 'production' || process.env.CSIIME_REQUIRE_DURABLE_LEDGER === 'true';
    if (enforce && this.dispatcher.ledger.storageBackend !== 'postgresql') {
      throw new CsIimeOperationError(
        'DURABLE_LEDGER_REQUIRED',
        'Governed project provisioning requires a durable PostgreSQL execution ledger in production.',
        503
      );
    }
  }

  /**
   * Executes the full 20-step governed project provisioning workflow from start or
   * resumes transparently from a persisted checkpoint after restart/interruption.
   */
  async execute(
    request: GovernedProjectProvisioningRequest,
    principal?: VerifiedTenantPrincipal,
    resumeOptions?: { existingCheckpoint?: CsIimeExecutionCheckpointRecord }
  ): Promise<GovernedProjectProvisioningResult> {
    this.assertDurableLedgerIfProduction();

    if (!request.idempotencyKey?.trim()) {
      throw new CsIimeOperationError('INVALID_OPERATION_INPUT', 'idempotencyKey is required for project provisioning.', 400);
    }

    // Check idempotency / existing checkpoint
    let checkpoint =
      resumeOptions?.existingCheckpoint ??
      (await this.dispatcher.ledger.getExecutionCheckpointByIdempotencyKey(request.idempotencyKey.trim(), principal));

    if (checkpoint && checkpoint.status === 'COMPLETED') {
      const existingOps = await this.dispatcher.ledger.listOperationExecutions(
        { parentWorkflowExecutionId: checkpoint.workflowExecutionId },
        principal
      );
      return this.buildResult(checkpoint, existingOps);
    }

    const now = new Date().toISOString();
    const workflowExecutionId = checkpoint?.workflowExecutionId ?? randomUUID();
    const region = (request.region || 'europe-west1').trim();

    if (!checkpoint) {
      checkpoint = await this.dispatcher.ledger.saveExecutionCheckpoint(
        {
          checkpointId: randomUUID(),
          workflowExecutionId,
          workflowType: 'governed_project_provisioning',
          projectId: request.projectId,
          tenantId: request.tenantId ?? null,
          idempotencyKey: request.idempotencyKey.trim(),
          currentStepNumber: 1,
          totalSteps: TOTAL_WORKFLOW_STEPS,
          currentStepKey: 'step_01_validate_request',
          status: 'IN_PROGRESS',
          completedSteps: [],
          stateSnapshot: {
            sanitizedRequest: stripSensitiveGcpFields(request),
            projectExistedBeforeRun: false
          },
          failureCode: null,
          failureMessage: null,
          createdAt: now,
          updatedAt: now
        },
        principal
      );
    }

    // Acquire workflow-level concurrency lock per projectId
    const leaseKey = `csiime:workflow:project:${request.projectId}`;
    try {
      await this.dispatcher.ledger.acquireLease(
        {
          leaseKey,
          executionId: workflowExecutionId,
          holderIdentity: request.executionIdentity,
          ttlMs: 300_000
        },
        principal
      );
    } catch (err) {
      throw new CsIimeOperationError(
        'CONCURRENT_EXECUTION_CONFLICT',
        err instanceof Error ? err.message : `Concurrent provisioning workflow already active for '${request.projectId}'.`,
        409
      );
    }

    const operations: CsIimeOperationExecutionRecord[] = await this.dispatcher.ledger.listOperationExecutions(
      { parentWorkflowExecutionId: workflowExecutionId },
      principal
    );
    const completedSet = new Set(
      checkpoint.completedSteps.filter(s => s.status === 'COMPLETED' || s.status === 'SKIPPED').map(s => s.stepNumber)
    );
    const stateSnapshot: Record<string, unknown> = { ...checkpoint.stateSnapshot };

    const recordStep = async (step: {
      stepNumber: number;
      stepKey: string;
      operationName: CsIimeConcreteOperationName | 'WORKFLOW_GATE';
      status: 'COMPLETED' | 'SKIPPED' | 'FAILED' | 'VERIFICATION_PENDING';
      reversible: boolean;
      resourceIdentifier: string;
      operationExecutionId?: string | null;
      verifiedAt?: string | null;
      evidenceHash?: string | null;
      failureCode?: string | null;
      failureMessage?: string | null;
    }) => {
      const nextCompleted = [
        ...checkpoint!.completedSteps.filter(s => s.stepNumber !== step.stepNumber),
        {
          stepNumber: step.stepNumber,
          stepKey: step.stepKey,
          operationName: step.operationName,
          status: step.status,
          reversible: step.reversible,
          resourceIdentifier: step.resourceIdentifier,
          operationExecutionId: step.operationExecutionId ?? null,
          verifiedAt: step.verifiedAt ?? null,
          evidenceHash: step.evidenceHash ?? null
        }
      ].sort((a, b) => a.stepNumber - b.stepNumber);

      const nextWorkflowStatus: CsIimeExecutionCheckpointRecord['status'] =
        step.status === 'FAILED'
          ? 'FAILED'
          : step.status === 'VERIFICATION_PENDING'
            ? 'VERIFICATION_PENDING'
            : step.stepNumber === TOTAL_WORKFLOW_STEPS && step.status === 'COMPLETED'
              ? 'COMPLETED'
              : 'IN_PROGRESS';

      checkpoint = await this.dispatcher.ledger.saveExecutionCheckpoint(
        {
          ...checkpoint!,
          currentStepNumber: step.stepNumber,
          currentStepKey: step.stepKey,
          status: nextWorkflowStatus,
          completedSteps: nextCompleted,
          stateSnapshot: { ...stateSnapshot },
          failureCode: step.failureCode ?? null,
          failureMessage: step.failureMessage ?? null,
          updatedAt: new Date().toISOString()
        },
        principal
      );
      if (step.status === 'COMPLETED' || step.status === 'SKIPPED') {
        completedSet.add(step.stepNumber);
      }
    };

    const failWorkflow = async (
      stepNumber: number,
      stepKey: string,
      operationName: CsIimeConcreteOperationName | 'WORKFLOW_GATE',
      resourceIdentifier: string,
      code: string,
      message: string,
      status: 'FAILED' | 'VERIFICATION_PENDING' = 'FAILED',
      operationExecutionId: string | null = null
    ) => {
      await recordStep({
        stepNumber,
        stepKey,
        operationName,
        status,
        reversible: false,
        resourceIdentifier,
        operationExecutionId,
        failureCode: code,
        failureMessage: message
      });
      return this.buildResult(checkpoint!, operations);
    };

    try {
      // STEP 1: Validate provisioning request & security boundaries
      if (!completedSet.has(1)) {
        assertSafeProjectId(request.projectId);
        assertSafeParentResource(request.organizationOrFolder);
        normalizeBillingAccountName(request.billingAccountId);
        if (!request.requiredApis || request.requiredApis.length === 0) {
          throw new CsIimeOperationError('INVALID_OPERATION_INPUT', 'requiredApis must specify at least one GCP API.', 400);
        }
        for (const api of request.requiredApis) {
          assertSafeApiServiceName(api);
        }
        for (const binding of request.iamBindings) {
          if (FORBIDDEN_BROAD_IAM_ROLES.some(r => r.toLowerCase() === binding.role.toLowerCase())) {
            throw new CsIimeAuthorizationError(
              'FORBIDDEN_BROAD_IAM_ROLE',
              `Broad IAM role '${binding.role}' is forbidden during project provisioning.`,
              403
            );
          }
        }
        if (request.ownershipScope === 'tenant_dedicated' && !request.tenantId?.trim()) {
          throw new CsIimeAuthorizationError(
            'CROSS_TENANT_RESOURCE_FORBIDDEN',
            'Tenant-dedicated project provisioning must bind explicitly to a tenantId.',
            403
          );
        }
        await recordStep({
          stepNumber: 1,
          stepKey: 'step_01_validate_request',
          operationName: 'WORKFLOW_GATE',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: request.projectId,
          verifiedAt: new Date().toISOString(),
          evidenceHash: sha256Hex({ step: 1, projectId: request.projectId, parent: request.organizationOrFolder })
        });
      }

      // STEP 2: Resolve project creation authorization (PIAM + separated human approver + identity)
      if (!completedSet.has(2)) {
        this.dispatcher.governance.assertApprovedExecutionIdentity(request.executionIdentity);
        const syntheticPlan = {
          planId: workflowExecutionId,
          planVersion: 1,
          planHash: sha256Hex({
            workflowExecutionId,
            projectId: request.projectId,
            parent: request.organizationOrFolder,
            billingAccountId: request.billingAccountId
          }),
          parentProvisioningRunId: null,
          tenantId: request.tenantId ?? null,
          applicationInstanceId: null,
          schoolId: request.schoolId ?? null,
          projectId: request.projectId,
          environment: (process.env.NODE_ENV === 'production' ? 'production' : 'staging') as 'production' | 'staging',
          immutable: true,
          requiresPiam: true,
          requiresProjectCreationApproval: true,
          status: 'APPROVED' as const,
          steps: [],
          createdBy: request.requestedBy,
          createdAt: now,
          approvedAt: now
        };
        const piamResult = await this.dispatcher.governance.verifyNewProjectCreationGate(
          {
            projectId: request.projectId,
            organizationOrFolder: request.organizationOrFolder,
            billingConstraint: normalizeBillingAccountName(request.billingAccountId),
            bootstrapScope: ['project', 'billing', 'apis', 'iam', 'cloud_sql', 'artifact_registry', 'bootstrap'],
            requestedBy: request.requestedBy,
            humanApprover: request.humanApprover,
            piamApprovalId: request.piamApprovalId,
            tenantId: request.tenantId ?? null,
            schoolId: request.schoolId ?? null
          },
          syntheticPlan
        );
        stateSnapshot.piamEvidenceReference = piamResult.evidenceReference ?? request.piamApprovalId;
        await recordStep({
          stepNumber: 2,
          stepKey: 'step_02_resolve_project_creation_authorization',
          operationName: 'WORKFLOW_GATE',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: request.projectId,
          verifiedAt: new Date().toISOString(),
          evidenceHash: sha256Hex({ step: 2, piam: stateSnapshot.piamEvidenceReference })
        });
      }

      // STEP 3: Discover whether target project already exists
      if (!completedSet.has(3)) {
        const projectAdapter = this.dispatcher.resourceAdapters.get('gcp_project')!;
        const existingState = await projectAdapter.discover({
          projectId: request.projectId,
          region,
          resourceIdentifier: request.projectId,
          expectedConfiguration: {}
        });
        if (existingState.unavailable) {
          return failWorkflow(3, 'step_03_discover_existing_project', 'GET_PROJECT', request.projectId, 'PROVIDER_UNAVAILABLE', existingState.errorMessage || 'GCP unavailable.');
        }
        stateSnapshot.projectExistedBeforeRun = existingState.exists;
        await recordStep({
          stepNumber: 3,
          stepKey: 'step_03_discover_existing_project',
          operationName: 'GET_PROJECT',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: request.projectId,
          verifiedAt: new Date().toISOString(),
          evidenceHash: sha256Hex({ step: 3, exists: existingState.exists, lifecycle: existingState.lifecycleState })
        });
      }

      // STEP 4: Create GCP project (skip if already exists)
      if (!completedSet.has(4)) {
        if (stateSnapshot.projectExistedBeforeRun === true) {
          await recordStep({
            stepNumber: 4,
            stepKey: 'step_04_create_project',
            operationName: 'CREATE_PROJECT',
            status: 'SKIPPED',
            reversible: false,
            resourceIdentifier: request.projectId,
            verifiedAt: new Date().toISOString()
          });
        } else {
          const op = await this.dispatcher.executeOperation(
            {
              operationName: 'CREATE_PROJECT',
              projectId: request.projectId,
              region,
              resourceIdentifier: request.projectId,
              expectedConfiguration: {
                displayName: request.displayName,
                parent: request.organizationOrFolder,
                labels: {
                  'managed-by': 'curriculum-server-csiime',
                  ...(request.tenantId ? { 'curriculum-tenant-id': request.tenantId.toLowerCase().replace(/[^a-z0-9_-]/g, '-') } : {}),
                  ...(request.labels ?? {})
                }
              },
              idempotencyKey: `${request.idempotencyKey}:step04:create_project`,
              executionIdentity: request.executionIdentity,
              requestedBy: request.requestedBy,
              tenantId: request.tenantId ?? null,
              schoolId: request.schoolId ?? null,
              piamApprovalId: request.piamApprovalId,
              parentWorkflowExecutionId: workflowExecutionId,
              skipAuthorizationForInternalWorkflow: true
            },
            principal
          );
          operations.push(op);
          if (op.status !== 'VERIFIED') {
            return failWorkflow(
              4,
              'step_04_create_project',
              'CREATE_PROJECT',
              request.projectId,
              op.errorCode ?? 'CREATE_PROJECT_FAILED',
              op.errorMessage ?? 'Project creation failed.',
              op.status === 'VERIFICATION_PENDING' ? 'VERIFICATION_PENDING' : 'FAILED',
              op.operationExecutionId
            );
          }
          stateSnapshot.projectNumber = String(op.verificationReport?.observedState?.name || '').replace(/^projects\//, '');
          await recordStep({
            stepNumber: 4,
            stepKey: 'step_04_create_project',
            operationName: 'CREATE_PROJECT',
            status: 'COMPLETED',
            reversible: false,
            resourceIdentifier: request.projectId,
            operationExecutionId: op.operationExecutionId,
            verifiedAt: op.verificationReport?.verifiedAt ?? new Date().toISOString(),
            evidenceHash: op.verificationReport?.evidenceHash ?? null
          });
        }
      }

      // STEP 5: Independently verify project existence, project number & ACTIVE state
      if (!completedSet.has(5)) {
        const op = await this.dispatcher.executeOperation(
          {
            operationName: 'GET_PROJECT',
            projectId: request.projectId,
            region,
            resourceIdentifier: request.projectId,
            expectedConfiguration: {
              displayName: request.displayName,
              parent: request.organizationOrFolder
            },
            idempotencyKey: `${request.idempotencyKey}:step05:verify_project`,
            executionIdentity: request.executionIdentity,
            requestedBy: request.requestedBy,
            tenantId: request.tenantId ?? null,
            parentWorkflowExecutionId: workflowExecutionId,
            skipAuthorizationForInternalWorkflow: true
          },
          principal
        );
        operations.push(op);
        if (op.status !== 'VERIFIED') {
          return failWorkflow(
            5,
            'step_05_verify_project',
            'GET_PROJECT',
            request.projectId,
            op.errorCode ?? 'PROJECT_VERIFICATION_FAILED',
            op.errorMessage ?? 'Independent project verification failed.',
            op.status === 'VERIFICATION_PENDING' ? 'VERIFICATION_PENDING' : 'FAILED',
            op.operationExecutionId
          );
        }
        stateSnapshot.projectNumber = String(op.verificationReport?.observedState?.name || '').replace(/^projects\//, '');
        await recordStep({
          stepNumber: 5,
          stepKey: 'step_05_verify_project',
          operationName: 'GET_PROJECT',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: request.projectId,
          operationExecutionId: op.operationExecutionId,
          verifiedAt: op.verificationReport?.verifiedAt ?? null,
          evidenceHash: op.verificationReport?.evidenceHash ?? null
        });
      }

      // STEP 6: Verify billing account eligibility
      const normalizedBilling = normalizeBillingAccountName(request.billingAccountId);
      if (!completedSet.has(6)) {
        const billingAdapter = this.dispatcher.resourceAdapters.get('cloud_billing_association') as GcpBillingResourceAdapter;
        const eligibility = await billingAdapter.checkBillingAccountEligibility(normalizedBilling);
        if (!eligibility.eligible) {
          return failWorkflow(
            6,
            'step_06_check_billing_eligibility',
            'VERIFY_BILLING_ASSOCIATION',
            normalizedBilling,
            'BILLING_ACCOUNT_NOT_ELIGIBLE',
            eligibility.detail
          );
        }
        await recordStep({
          stepNumber: 6,
          stepKey: 'step_06_check_billing_eligibility',
          operationName: 'VERIFY_BILLING_ASSOCIATION',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: normalizedBilling,
          verifiedAt: new Date().toISOString(),
          evidenceHash: sha256Hex({ step: 6, billingAccountName: normalizedBilling, open: eligibility.open })
        });
      }

      // STEP 7: Associate billing account
      if (!completedSet.has(7)) {
        const op = await this.dispatcher.executeOperation(
          {
            operationName: 'ASSOCIATE_BILLING_ACCOUNT',
            projectId: request.projectId,
            region,
            resourceIdentifier: normalizedBilling,
            expectedConfiguration: {
              billingAccountName: normalizedBilling,
              verifyEligibility: false // Already verified in Step 6
            },
            idempotencyKey: `${request.idempotencyKey}:step07:associate_billing`,
            executionIdentity: request.executionIdentity,
            requestedBy: request.requestedBy,
            tenantId: request.tenantId ?? null,
            piamApprovalId: request.piamApprovalId,
            parentWorkflowExecutionId: workflowExecutionId,
            skipAuthorizationForInternalWorkflow: true
          },
          principal
        );
        operations.push(op);
        if (op.status !== 'VERIFIED') {
          return failWorkflow(
            7,
            'step_07_associate_billing',
            'ASSOCIATE_BILLING_ACCOUNT',
            normalizedBilling,
            op.errorCode ?? 'BILLING_ASSOCIATION_FAILED',
            op.errorMessage ?? 'Billing account association failed.',
            op.status === 'VERIFICATION_PENDING' ? 'VERIFICATION_PENDING' : 'FAILED',
            op.operationExecutionId
          );
        }
        await recordStep({
          stepNumber: 7,
          stepKey: 'step_07_associate_billing',
          operationName: 'ASSOCIATE_BILLING_ACCOUNT',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: normalizedBilling,
          operationExecutionId: op.operationExecutionId,
          verifiedAt: op.verificationReport?.verifiedAt ?? null,
          evidenceHash: op.verificationReport?.evidenceHash ?? null
        });
      }

      // STEP 8: Independently verify billing association
      if (!completedSet.has(8)) {
        const op = await this.dispatcher.executeOperation(
          {
            operationName: 'VERIFY_BILLING_ASSOCIATION',
            projectId: request.projectId,
            region,
            resourceIdentifier: normalizedBilling,
            expectedConfiguration: { billingAccountName: normalizedBilling },
            idempotencyKey: `${request.idempotencyKey}:step08:verify_billing`,
            executionIdentity: request.executionIdentity,
            requestedBy: request.requestedBy,
            tenantId: request.tenantId ?? null,
            parentWorkflowExecutionId: workflowExecutionId,
            skipAuthorizationForInternalWorkflow: true
          },
          principal
        );
        operations.push(op);
        if (op.status !== 'VERIFIED') {
          return failWorkflow(
            8,
            'step_08_verify_billing',
            'VERIFY_BILLING_ASSOCIATION',
            normalizedBilling,
            op.errorCode ?? 'BILLING_VERIFICATION_FAILED',
            op.errorMessage ?? 'Billing association verification failed.',
            'FAILED',
            op.operationExecutionId
          );
        }
        await recordStep({
          stepNumber: 8,
          stepKey: 'step_08_verify_billing',
          operationName: 'VERIFY_BILLING_ASSOCIATION',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: normalizedBilling,
          operationExecutionId: op.operationExecutionId,
          verifiedAt: op.verificationReport?.verifiedAt ?? null,
          evidenceHash: op.verificationReport?.evidenceHash ?? null
        });
      }

      // STEP 9: Enable required GCP APIs
      const normalizedApis = [...new Set(request.requiredApis.map(a => assertSafeApiServiceName(a)))];
      if (!completedSet.has(9)) {
        const op = await this.dispatcher.executeOperation(
          {
            operationName: 'ENABLE_PROJECT_APIS',
            projectId: request.projectId,
            region,
            resourceIdentifier: normalizedApis.join(','),
            expectedConfiguration: { serviceIds: normalizedApis },
            idempotencyKey: `${request.idempotencyKey}:step09:enable_apis`,
            executionIdentity: request.executionIdentity,
            requestedBy: request.requestedBy,
            tenantId: request.tenantId ?? null,
            piamApprovalId: request.piamApprovalId,
            parentWorkflowExecutionId: workflowExecutionId,
            skipAuthorizationForInternalWorkflow: true
          },
          principal
        );
        operations.push(op);
        if (op.status !== 'VERIFIED') {
          return failWorkflow(
            9,
            'step_09_enable_apis',
            'ENABLE_PROJECT_APIS',
            normalizedApis.join(','),
            op.errorCode ?? 'ENABLE_APIS_FAILED',
            op.errorMessage ?? 'Enabling project APIs failed.',
            op.status === 'VERIFICATION_PENDING' ? 'VERIFICATION_PENDING' : 'FAILED',
            op.operationExecutionId
          );
        }
        await recordStep({
          stepNumber: 9,
          stepKey: 'step_09_enable_apis',
          operationName: 'ENABLE_PROJECT_APIS',
          status: 'COMPLETED',
          reversible: false,
          resourceIdentifier: normalizedApis.join(','),
          operationExecutionId: op.operationExecutionId,
          verifiedAt: op.verificationReport?.verifiedAt ?? null,
          evidenceHash: op.verificationReport?.evidenceHash ?? null
        });
      }

      // STEP 10: Independently verify enabled APIs
      if (!completedSet.has(10)) {
        const apiAdapter = this.dispatcher.resourceAdapters.get('project_api_service')!;
        const apiVerify = await apiAdapter.verify({
          projectId: request.projectId,
          region,
          resourceIdentifier: normalizedApis.join(','),
          expectedConfiguration: { serviceIds: normalizedApis }
        });
        if (!apiVerify.verified) {
          return failWorkflow(
            10,
            'step_10_verify_apis',
            'ENABLE_PROJECT_APIS',
            normalizedApis.join(','),
            `API_VERIFICATION_${apiVerify.status}`,
            apiVerify.checks.filter(c => !c.passed).map(c => c.detail).join('; ')
          );
        }
        await recordStep({
          stepNumber: 10,
          stepKey: 'step_10_verify_apis',
          operationName: 'ENABLE_PROJECT_APIS',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: normalizedApis.join(','),
          verifiedAt: apiVerify.verifiedAt,
          evidenceHash: apiVerify.evidenceHash
        });
      }

      // STEP 11: Create required service accounts
      if (!completedSet.has(11)) {
        const saOpIds: string[] = [];
        for (const sa of request.serviceAccounts) {
          const op = await this.dispatcher.executeOperation(
            {
              operationName: 'CREATE_SERVICE_ACCOUNT',
              projectId: request.projectId,
              region,
              resourceIdentifier: sa.accountId,
              expectedConfiguration: {
                displayName: sa.displayName,
                description: sa.description ?? `Least-privilege identity for ${request.projectId}`
              },
              idempotencyKey: `${request.idempotencyKey}:step11:sa:${sa.accountId}`,
              executionIdentity: request.executionIdentity,
              requestedBy: request.requestedBy,
              tenantId: request.tenantId ?? null,
              piamApprovalId: request.piamApprovalId,
              parentWorkflowExecutionId: workflowExecutionId,
              skipAuthorizationForInternalWorkflow: true
            },
            principal
          );
          operations.push(op);
          saOpIds.push(op.operationExecutionId);
          if (op.status !== 'VERIFIED') {
            return failWorkflow(
              11,
              'step_11_create_service_accounts',
              'CREATE_SERVICE_ACCOUNT',
              sa.accountId,
              op.errorCode ?? 'CREATE_SA_FAILED',
              op.errorMessage ?? `Failed creating service account '${sa.accountId}'.`,
              'FAILED',
              op.operationExecutionId
            );
          }
        }
        await recordStep({
          stepNumber: 11,
          stepKey: 'step_11_create_service_accounts',
          operationName: 'CREATE_SERVICE_ACCOUNT',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: request.serviceAccounts.map(s => s.accountId).join(','),
          operationExecutionId: saOpIds[saOpIds.length - 1] ?? null,
          verifiedAt: new Date().toISOString(),
          evidenceHash: sha256Hex({ step: 11, saOpIds })
        });
      }

      // STEP 12: Configure least-privilege IAM bindings
      if (!completedSet.has(12)) {
        const op = await this.dispatcher.executeOperation(
          {
            operationName: 'UPDATE_IAM_POLICY',
            projectId: request.projectId,
            region,
            resourceIdentifier: `project-iam:${request.projectId}`,
            expectedConfiguration: { bindings: request.iamBindings },
            idempotencyKey: `${request.idempotencyKey}:step12:iam_bindings`,
            executionIdentity: request.executionIdentity,
            requestedBy: request.requestedBy,
            tenantId: request.tenantId ?? null,
            piamApprovalId: request.piamApprovalId,
            parentWorkflowExecutionId: workflowExecutionId,
            skipAuthorizationForInternalWorkflow: true
          },
          principal
        );
        operations.push(op);
        if (op.status !== 'VERIFIED') {
          return failWorkflow(
            12,
            'step_12_configure_iam_bindings',
            'UPDATE_IAM_POLICY',
            `project-iam:${request.projectId}`,
            op.errorCode ?? 'IAM_POLICY_UPDATE_FAILED',
            op.errorMessage ?? 'IAM policy update failed.',
            'FAILED',
            op.operationExecutionId
          );
        }
        await recordStep({
          stepNumber: 12,
          stepKey: 'step_12_configure_iam_bindings',
          operationName: 'UPDATE_IAM_POLICY',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: `project-iam:${request.projectId}`,
          operationExecutionId: op.operationExecutionId,
          verifiedAt: op.verificationReport?.verifiedAt ?? null,
          evidenceHash: op.verificationReport?.evidenceHash ?? null
        });
      }

      // STEP 13: Independently verify IAM bindings
      if (!completedSet.has(13)) {
        const op = await this.dispatcher.executeOperation(
          {
            operationName: 'VERIFY_IAM_BINDING',
            projectId: request.projectId,
            region,
            resourceIdentifier: `project-iam:${request.projectId}`,
            expectedConfiguration: { bindings: request.iamBindings },
            idempotencyKey: `${request.idempotencyKey}:step13:verify_iam`,
            executionIdentity: request.executionIdentity,
            requestedBy: request.requestedBy,
            tenantId: request.tenantId ?? null,
            parentWorkflowExecutionId: workflowExecutionId,
            skipAuthorizationForInternalWorkflow: true
          },
          principal
        );
        operations.push(op);
        if (op.status !== 'VERIFIED') {
          return failWorkflow(
            13,
            'step_13_verify_iam_bindings',
            'VERIFY_IAM_BINDING',
            `project-iam:${request.projectId}`,
            op.errorCode ?? 'IAM_VERIFICATION_FAILED',
            op.errorMessage ?? 'Independent IAM verification failed.',
            'FAILED',
            op.operationExecutionId
          );
        }
        await recordStep({
          stepNumber: 13,
          stepKey: 'step_13_verify_iam_bindings',
          operationName: 'VERIFY_IAM_BINDING',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: `project-iam:${request.projectId}`,
          operationExecutionId: op.operationExecutionId,
          verifiedAt: op.verificationReport?.verifiedAt ?? null,
          evidenceHash: op.verificationReport?.evidenceHash ?? null
        });
      }

      // STEP 14: Create Cloud SQL instance
      if (!completedSet.has(14)) {
        const op = await this.dispatcher.executeOperation(
          {
            operationName: 'CREATE_CLOUD_SQL_INSTANCE',
            projectId: request.projectId,
            region,
            resourceIdentifier: request.cloudSql.instanceName,
            expectedConfiguration: {
              databaseVersion: request.cloudSql.databaseVersion ?? 'POSTGRES_16',
              region,
              tier: request.cloudSql.tier,
              availabilityType: request.cloudSql.availabilityType ?? 'ZONAL'
            },
            idempotencyKey: `${request.idempotencyKey}:step14:sql_instance:${request.cloudSql.instanceName}`,
            executionIdentity: request.executionIdentity,
            requestedBy: request.requestedBy,
            tenantId: request.tenantId ?? null,
            piamApprovalId: request.piamApprovalId,
            parentWorkflowExecutionId: workflowExecutionId,
            skipAuthorizationForInternalWorkflow: true
          },
          principal
        );
        operations.push(op);
        if (op.status !== 'VERIFIED') {
          return failWorkflow(
            14,
            'step_14_create_cloud_sql_instance',
            'CREATE_CLOUD_SQL_INSTANCE',
            request.cloudSql.instanceName,
            op.errorCode ?? 'CLOUD_SQL_CREATE_FAILED',
            op.errorMessage ?? 'Cloud SQL instance creation failed.',
            op.status === 'VERIFICATION_PENDING' ? 'VERIFICATION_PENDING' : 'FAILED',
            op.operationExecutionId
          );
        }
        await recordStep({
          stepNumber: 14,
          stepKey: 'step_14_create_cloud_sql_instance',
          operationName: 'CREATE_CLOUD_SQL_INSTANCE',
          status: 'COMPLETED',
          reversible: false,
          resourceIdentifier: request.cloudSql.instanceName,
          operationExecutionId: op.operationExecutionId,
          verifiedAt: op.verificationReport?.verifiedAt ?? null,
          evidenceHash: op.verificationReport?.evidenceHash ?? null
        });
      }

      // STEP 15: Configure Cloud SQL databases and users
      if (!completedSet.has(15)) {
        const subOps: string[] = [];
        for (const dbName of request.cloudSql.databases) {
          const dbOp = await this.dispatcher.executeOperation(
            {
              operationName: 'CREATE_CLOUD_SQL_DATABASE',
              projectId: request.projectId,
              region,
              resourceIdentifier: dbName,
              expectedConfiguration: {
                instanceName: request.cloudSql.instanceName,
                databaseName: dbName
              },
              idempotencyKey: `${request.idempotencyKey}:step15:db:${dbName}`,
              executionIdentity: request.executionIdentity,
              requestedBy: request.requestedBy,
              tenantId: request.tenantId ?? null,
              piamApprovalId: request.piamApprovalId,
              parentWorkflowExecutionId: workflowExecutionId,
              skipAuthorizationForInternalWorkflow: true
            },
            principal
          );
          operations.push(dbOp);
          subOps.push(dbOp.operationExecutionId);
          if (dbOp.status !== 'VERIFIED') {
            return failWorkflow(
              15,
              'step_15_configure_sql_databases_and_users',
              'CREATE_CLOUD_SQL_DATABASE',
              `${request.cloudSql.instanceName}/${dbName}`,
              dbOp.errorCode ?? 'CLOUD_SQL_DB_CREATE_FAILED',
              dbOp.errorMessage ?? `Failed creating database '${dbName}'.`,
              'FAILED',
              dbOp.operationExecutionId
            );
          }
        }
        for (const user of request.cloudSql.users) {
          const userOp = await this.dispatcher.executeOperation(
            {
              operationName: 'CREATE_CLOUD_SQL_USER',
              projectId: request.projectId,
              region,
              resourceIdentifier: user.userName,
              expectedConfiguration: {
                instanceName: request.cloudSql.instanceName,
                userName: user.userName,
                type: user.type ?? 'CLOUD_IAM_SERVICE_ACCOUNT',
                ...(user.password ? { password: user.password } : {})
              },
              idempotencyKey: `${request.idempotencyKey}:step15:user:${user.userName}`,
              executionIdentity: request.executionIdentity,
              requestedBy: request.requestedBy,
              tenantId: request.tenantId ?? null,
              piamApprovalId: request.piamApprovalId,
              parentWorkflowExecutionId: workflowExecutionId,
              skipAuthorizationForInternalWorkflow: true
            },
            principal
          );
          operations.push(userOp);
          subOps.push(userOp.operationExecutionId);
          if (userOp.status !== 'VERIFIED') {
            return failWorkflow(
              15,
              'step_15_configure_sql_databases_and_users',
              'CREATE_CLOUD_SQL_USER',
              `${request.cloudSql.instanceName}/${user.userName}`,
              userOp.errorCode ?? 'CLOUD_SQL_USER_CREATE_FAILED',
              userOp.errorMessage ?? `Failed creating Cloud SQL user '${user.userName}'.`,
              'FAILED',
              userOp.operationExecutionId
            );
          }
        }
        await recordStep({
          stepNumber: 15,
          stepKey: 'step_15_configure_sql_databases_and_users',
          operationName: 'CREATE_CLOUD_SQL_DATABASE',
          status: 'COMPLETED',
          reversible: false,
          resourceIdentifier: `${request.cloudSql.instanceName}:dbs=${request.cloudSql.databases.join(',')}`,
          operationExecutionId: subOps[subOps.length - 1] ?? null,
          verifiedAt: new Date().toISOString(),
          evidenceHash: sha256Hex({ step: 15, subOps })
        });
      }

      // STEP 16: Independently verify Cloud SQL instance and database readiness
      if (!completedSet.has(16)) {
        const instVerify = await this.dispatcher.executeOperation(
          {
            operationName: 'VERIFY_CLOUD_SQL_INSTANCE',
            projectId: request.projectId,
            region,
            resourceIdentifier: request.cloudSql.instanceName,
            expectedConfiguration: {
              databaseVersion: request.cloudSql.databaseVersion ?? 'POSTGRES_16',
              region,
              tier: request.cloudSql.tier
            },
            idempotencyKey: `${request.idempotencyKey}:step16:verify_sql_instance`,
            executionIdentity: request.executionIdentity,
            requestedBy: request.requestedBy,
            tenantId: request.tenantId ?? null,
            parentWorkflowExecutionId: workflowExecutionId,
            skipAuthorizationForInternalWorkflow: true
          },
          principal
        );
        operations.push(instVerify);
        if (instVerify.status !== 'VERIFIED') {
          return failWorkflow(
            16,
            'step_16_verify_cloud_sql_readiness',
            'VERIFY_CLOUD_SQL_INSTANCE',
            request.cloudSql.instanceName,
            instVerify.errorCode ?? 'CLOUD_SQL_VERIFICATION_FAILED',
            instVerify.errorMessage ?? 'Cloud SQL instance verification failed.',
            instVerify.status === 'VERIFICATION_PENDING' ? 'VERIFICATION_PENDING' : 'FAILED',
            instVerify.operationExecutionId
          );
        }

        const primaryDb = request.cloudSql.databases[0];
        let readinessOp: CsIimeOperationExecutionRecord = instVerify;
        if (primaryDb) {
          readinessOp = await this.dispatcher.executeOperation(
            {
              operationName: 'VERIFY_DATABASE_READINESS',
              projectId: request.projectId,
              region,
              resourceIdentifier: primaryDb,
              expectedConfiguration: {
                instanceName: request.cloudSql.instanceName,
                databaseName: primaryDb
              },
              idempotencyKey: `${request.idempotencyKey}:step16:verify_db_readiness:${primaryDb}`,
              executionIdentity: request.executionIdentity,
              requestedBy: request.requestedBy,
              tenantId: request.tenantId ?? null,
              parentWorkflowExecutionId: workflowExecutionId,
              skipAuthorizationForInternalWorkflow: true
            },
            principal
          );
          operations.push(readinessOp);
          if (readinessOp.status !== 'VERIFIED') {
            return failWorkflow(
              16,
              'step_16_verify_cloud_sql_readiness',
              'VERIFY_DATABASE_READINESS',
              `${request.cloudSql.instanceName}/${primaryDb}`,
              readinessOp.errorCode ?? 'DB_READINESS_FAILED',
              readinessOp.errorMessage ?? 'Database readiness verification failed.',
              'FAILED',
              readinessOp.operationExecutionId
            );
          }
        }
        await recordStep({
          stepNumber: 16,
          stepKey: 'step_16_verify_cloud_sql_readiness',
          operationName: 'VERIFY_DATABASE_READINESS',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: request.cloudSql.instanceName,
          operationExecutionId: readinessOp.operationExecutionId,
          verifiedAt: readinessOp.verificationReport?.verifiedAt ?? null,
          evidenceHash: readinessOp.verificationReport?.evidenceHash ?? null
        });
      }

      // STEP 17: Create Artifact Registry & required bootstrap resources
      if (!completedSet.has(17)) {
        const arOp = await this.dispatcher.executeOperation(
          {
            operationName: 'CREATE_ARTIFACT_REGISTRY',
            projectId: request.projectId,
            region,
            resourceIdentifier: request.artifactRegistry.repositoryId,
            expectedConfiguration: {
              format: request.artifactRegistry.format ?? 'DOCKER',
              description: request.artifactRegistry.description ?? `Container repository for ${request.projectId}`
            },
            idempotencyKey: `${request.idempotencyKey}:step17:artifact_registry:${request.artifactRegistry.repositoryId}`,
            executionIdentity: request.executionIdentity,
            requestedBy: request.requestedBy,
            tenantId: request.tenantId ?? null,
            piamApprovalId: request.piamApprovalId,
            parentWorkflowExecutionId: workflowExecutionId,
            skipAuthorizationForInternalWorkflow: true
          },
          principal
        );
        operations.push(arOp);
        if (arOp.status !== 'VERIFIED') {
          return failWorkflow(
            17,
            'step_17_create_bootstrap_resources',
            'CREATE_ARTIFACT_REGISTRY',
            request.artifactRegistry.repositoryId,
            arOp.errorCode ?? 'ARTIFACT_REGISTRY_CREATE_FAILED',
            arOp.errorMessage ?? 'Artifact Registry creation failed.',
            'FAILED',
            arOp.operationExecutionId
          );
        }

        let lastBootstrapOp = arOp;
        if (request.bootstrapResources.length > 0) {
          const bootOp = await this.dispatcher.executeOperation(
            {
              operationName: 'CREATE_REQUIRED_BOOTSTRAP_RESOURCES',
              projectId: request.projectId,
              region,
              resourceIdentifier: `bootstrap:${request.projectId}`,
              expectedConfiguration: { resources: request.bootstrapResources },
              idempotencyKey: `${request.idempotencyKey}:step17:bootstrap_resources`,
              executionIdentity: request.executionIdentity,
              requestedBy: request.requestedBy,
              tenantId: request.tenantId ?? null,
              piamApprovalId: request.piamApprovalId,
              parentWorkflowExecutionId: workflowExecutionId,
              skipAuthorizationForInternalWorkflow: true
            },
            principal
          );
          operations.push(bootOp);
          lastBootstrapOp = bootOp;
          if (bootOp.status !== 'VERIFIED') {
            return failWorkflow(
              17,
              'step_17_create_bootstrap_resources',
              'CREATE_REQUIRED_BOOTSTRAP_RESOURCES',
              `bootstrap:${request.projectId}`,
              bootOp.errorCode ?? 'BOOTSTRAP_CREATE_FAILED',
              bootOp.errorMessage ?? 'Required bootstrap resource creation failed.',
              'FAILED',
              bootOp.operationExecutionId
            );
          }
        }
        await recordStep({
          stepNumber: 17,
          stepKey: 'step_17_create_bootstrap_resources',
          operationName: 'CREATE_REQUIRED_BOOTSTRAP_RESOURCES',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: `bootstrap:${request.projectId}`,
          operationExecutionId: lastBootstrapOp.operationExecutionId,
          verifiedAt: lastBootstrapOp.verificationReport?.verifiedAt ?? null,
          evidenceHash: lastBootstrapOp.verificationReport?.evidenceHash ?? null
        });
      }

      // STEP 18: Independently verify complete bootstrap manifest
      if (!completedSet.has(18)) {
        const fullManifest: CsIimeBootstrapResourceSpec[] = [
          {
            resourceType: 'artifact_registry_repository',
            resourceIdentifier: request.artifactRegistry.repositoryId,
            expectedConfiguration: { format: request.artifactRegistry.format ?? 'DOCKER' }
          },
          ...request.bootstrapResources
        ];
        const verifyBootOp = await this.dispatcher.executeOperation(
          {
            operationName: 'VERIFY_INFRASTRUCTURE_BOOTSTRAP',
            projectId: request.projectId,
            region,
            resourceIdentifier: `bootstrap-verify:${request.projectId}`,
            expectedConfiguration: { resources: fullManifest },
            idempotencyKey: `${request.idempotencyKey}:step18:verify_bootstrap`,
            executionIdentity: request.executionIdentity,
            requestedBy: request.requestedBy,
            tenantId: request.tenantId ?? null,
            parentWorkflowExecutionId: workflowExecutionId,
            skipAuthorizationForInternalWorkflow: true
          },
          principal
        );
        operations.push(verifyBootOp);
        if (verifyBootOp.status !== 'VERIFIED') {
          return failWorkflow(
            18,
            'step_18_verify_bootstrap_manifest',
            'VERIFY_INFRASTRUCTURE_BOOTSTRAP',
            `bootstrap-verify:${request.projectId}`,
            verifyBootOp.errorCode ?? 'BOOTSTRAP_VERIFY_FAILED',
            verifyBootOp.errorMessage ?? 'Bootstrap manifest verification failed.',
            'FAILED',
            verifyBootOp.operationExecutionId
          );
        }
        await recordStep({
          stepNumber: 18,
          stepKey: 'step_18_verify_bootstrap_manifest',
          operationName: 'VERIFY_INFRASTRUCTURE_BOOTSTRAP',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: `bootstrap-verify:${request.projectId}`,
          operationExecutionId: verifyBootOp.operationExecutionId,
          verifiedAt: verifyBootOp.verificationReport?.verifiedAt ?? null,
          evidenceHash: verifyBootOp.verificationReport?.evidenceHash ?? null
        });
      }

      // STEP 19: Produce consolidated infrastructure readiness report for the provisioned project
      if (!completedSet.has(19)) {
        const summary = {
          workflowExecutionId,
          projectId: request.projectId,
          projectNumber: stateSnapshot.projectNumber ?? null,
          region,
          billingAccount: normalizedBilling,
          enabledApisCount: normalizedApis.length,
          serviceAccountsCount: request.serviceAccounts.length,
          iamBindingsCount: request.iamBindings.length,
          cloudSqlInstance: request.cloudSql.instanceName,
          databasesCount: request.cloudSql.databases.length,
          usersCount: request.cloudSql.users.length,
          artifactRegistry: request.artifactRegistry.repositoryId,
          bootstrapResourcesCount: request.bootstrapResources.length,
          allOperationsVerified: operations.every(o => o.status === 'VERIFIED'),
          generatedAt: new Date().toISOString()
        };
        stateSnapshot.infrastructureReadinessSummary = summary;
        await recordStep({
          stepNumber: 19,
          stepKey: 'step_19_consolidated_readiness_report',
          operationName: 'WORKFLOW_GATE',
          status: 'COMPLETED',
          reversible: true,
          resourceIdentifier: request.projectId,
          verifiedAt: summary.generatedAt,
          evidenceHash: sha256Hex(summary)
        });
      }

      // STEP 20: Commit final outcome & register authoritative project authorization in durable ledger
      if (!completedSet.has(20)) {
        const approvedOps: CsIimeOperationType[] = ['discover', 'create', 'update', 'configure', 'migrate', 'deploy', 'verify', 'reconcile'];
        const approvedResourceTypes: CsIimeResourceType[] = [
          'gcp_project',
          'cloud_billing_association',
          'project_api_service',
          'service_account',
          'iam_binding',
          'cloud_sql_instance',
          'cloud_sql_user',
          'postgresql_database',
          'postgresql_schema',
          'storage_bucket',
          'artifact_registry_repository',
          'cloud_run_service',
          'cloud_run_job',
          'wif_pool',
          'secret_metadata',
          'pubsub_topic'
        ];
        const authRecord = await this.dispatcher.governance.registerProjectAuthorization(
          {
            projectId: request.projectId,
            projectNumber: String(stateSnapshot.projectNumber || '000000000000'),
            organizationOrFolder: request.organizationOrFolder,
            ownershipScope: request.ownershipScope,
            tenantId: request.ownershipScope === 'tenant_dedicated' ? (request.tenantId ?? null) : null,
            schoolId: request.schoolId ?? null,
            approvedOperations: approvedOps,
            approvedResourceTypes,
            billingConstraint: normalizedBilling,
            piamApprovalId: request.piamApprovalId,
            approvedBy: request.humanApprover,
            expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString()
          },
          principal
        );
        stateSnapshot.registeredAuthorizationId = authRecord.authorizationId;

        await this.dispatcher.ledger.appendAuditEvent(
          {
            tenantId: request.tenantId ?? null,
            targetProjectId: request.projectId,
            requestedBy: request.requestedBy,
            authorizedBy: request.humanApprover,
            executionIdentity: request.executionIdentity,
            action: 'project_provisioning_workflow.completed',
            resourceIdentifier: request.projectId,
            verificationOutcome: 'passed',
            outcome: 'succeeded',
            details: sanitizeAuditDetails({
              workflowExecutionId,
              registeredAuthorizationId: authRecord.authorizationId,
              totalSteps: TOTAL_WORKFLOW_STEPS
            })
          },
          principal
        );

        await recordStep({
          stepNumber: 20,
          stepKey: 'step_20_commit_durable_ledger_outcome',
          operationName: 'WORKFLOW_GATE',
          status: 'COMPLETED',
          reversible: false,
          resourceIdentifier: request.projectId,
          verifiedAt: new Date().toISOString(),
          evidenceHash: sha256Hex({ step: 20, authId: authRecord.authorizationId })
        });
      }

      return this.buildResult(checkpoint!, operations);
    } finally {
      await this.dispatcher.ledger.releaseLease(leaseKey, workflowExecutionId, principal).catch(() => {});
    }
  }

  /**
   * Resumes an interrupted or partially failed provisioning workflow from its durable checkpoint.
   */
  async resumeProvisioning(
    workflowExecutionId: string,
    request: GovernedProjectProvisioningRequest,
    principal?: VerifiedTenantPrincipal
  ): Promise<GovernedProjectProvisioningResult> {
    this.assertDurableLedgerIfProduction();
    const existing = await this.dispatcher.ledger.getExecutionCheckpoint(workflowExecutionId, principal);
    if (!existing) {
      throw new CsIimeOperationError(
        'OPERATION_EXECUTION_NOT_FOUND',
        `Workflow execution checkpoint '${workflowExecutionId}' not found.`,
        404
      );
    }
    return this.execute(request, principal, { existingCheckpoint: existing });
  }

  private buildResult(
    checkpoint: CsIimeExecutionCheckpointRecord,
    operations: readonly CsIimeOperationExecutionRecord[]
  ): GovernedProjectProvisioningResult {
    const completed = checkpoint.completedSteps.filter(s => s.status === 'COMPLETED' || s.status === 'SKIPPED');
    const reversibleStepsCompleted = completed.filter(s => s.reversible).map(s => s.stepKey);
    const irreversibleStepsCompleted = completed.filter(s => !s.reversible).map(s => s.stepKey);
    return {
      workflowExecutionId: checkpoint.workflowExecutionId,
      projectId: checkpoint.projectId,
      region: operations[0]?.region ?? 'europe-west1',
      status: checkpoint.status,
      completedStepCount: completed.length,
      totalSteps: checkpoint.totalSteps,
      checkpoint,
      operations,
      compensationPlan: {
        reversibleStepsCompleted,
        irreversibleStepsCompleted,
        manualRecoveryGuidance:
          irreversibleStepsCompleted.length > 0
            ? `Irreversible resources (${irreversibleStepsCompleted.join(', ')}) are never auto-deleted; resolve the failed step and invoke resumeProvisioning('${checkpoint.workflowExecutionId}') or execute a PIAM-approved decommission.`
            : 'All completed steps are reversible or read-only.'
      },
      infrastructureReadinessSummary:
        (checkpoint.stateSnapshot.infrastructureReadinessSummary as Record<string, unknown> | undefined) ?? null
    };
  }
}
