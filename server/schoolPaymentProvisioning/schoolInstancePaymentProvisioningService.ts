/**
 * Domain Service for `school-instance-payment-provisioning`.
 *
 * Owns the end-to-end lifecycle of per-school `school-payment-provider-runtime`
 * Cloud Run Jobs:
 *  - Provision (`provisionJob`): validates contract, enforces 1:1 dedicated SA-to-school
 *    exclusivity, orchestrates Cloud Run Job creation/reconciliation, synchronizes
 *    SCME lifecycle state/binding via the `ScmeLifecycleCoordinator` port, persists
 *    durable state to `school_finance.payment_runtime_provisioning`, and appends
 *    an immutable audit record.
 *  - Update (`updateJob`): updates image digest, allowed providers/operations, or
 *    bounded compute limits on an existing active/suspended school runtime job.
 *  - Suspend (`suspendJob`): immediately suspends the Cloud Run Job and notifies SCME
 *    to revoke/suspend runtime credential access.
 *  - Resume (`resumeJob`): re-activates a suspended school runtime job and restores
 *    SCME active feature state.
 *  - Deprovision (`deprovisionJob`): deletes the Cloud Run Job, transitions durable
 *    state to `deprovisioned`, and propagates permanent deprovisioning to SCME.
 *
 * Strict Non-Responsibilities:
 *  - NEVER processes school payments or calls PSP APIs.
 *  - NEVER touches `billing.*` (Curriculum Billing Payments).
 *  - NEVER replaces or overlaps the central `curriculum-payment-provider-provisioner`.
 *  - NEVER stores, logs, or accesses raw PSP API credentials (SCME owns credentials).
 */

import { randomUUID } from 'node:crypto';
import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';
import type {
  PaymentProviderEnvironment,
  SchoolFinancialOperationApprovalState,
  SchoolPaymentFeatureInstallationState
} from '../../packages/shared-types/src/schoolPaymentCredentials';
import type {
  LifecycleSchoolPaymentRuntimeJobRequest,
  ProvisionSchoolPaymentRuntimeJobContract,
  SchoolPaymentProvisioningAction,
  SchoolPaymentProvisioningAuditEvent,
  SchoolPaymentProvisioningOperationResult,
  SchoolPaymentRuntimeJobRecord,
  UpdateSchoolPaymentRuntimeJobRequest
} from '../../packages/shared-types/src/schoolPaymentProvisioning';
import type { SchoolPaymentRuntimeOperation } from '../../packages/shared-types/src/schoolPaymentRuntime';
import {
  SchoolPaymentProvisioningServiceError,
  buildCanonicalCloudRunJobName,
  buildCanonicalCloudRunJobResourceRef,
  validateLifecycleJobRequest,
  validateProvisionJobContract,
  validateResourceBounds,
  validateRuntimeImageDigest,
  validateUpdateJobRequest,
  validateAllowedOperations,
  validateAllowedProviders
} from './contractValidator';
import type { CloudRunPaymentJobOrchestrator } from './cloudRunJobOrchestrator';
import type { SchoolPaymentJobRegistry } from './schoolPaymentJobRegistry';

export interface ScmeLifecycleSyncInput {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly providerEnvironment: PaymentProviderEnvironment;
  readonly featureInstallationState: SchoolPaymentFeatureInstallationState;
  readonly runtimeServiceAccountEmail: string;
  readonly allowedProviders: readonly SchoolPaymentProvider[];
  readonly allowedOperations: readonly SchoolPaymentRuntimeOperation[];
  readonly actorIdentity: string;
  readonly reason: string;
  readonly correlationId: string;
}

export interface ScmeLifecycleCoordinator {
  syncSchoolPaymentLifecycle(input: ScmeLifecycleSyncInput): Promise<{
    bindingId: string;
    policyRef: string;
  }>;
}

export interface ProvisioningCallerContext {
  readonly callerServiceAccount: string;
  readonly correlationId: string;
}

export class SchoolInstancePaymentProvisioningService {
  constructor(
    private readonly registry: SchoolPaymentJobRegistry,
    private readonly orchestrator: CloudRunPaymentJobOrchestrator,
    private readonly scmeCoordinator?: ScmeLifecycleCoordinator
  ) {}

  async provisionJob(
    contract: ProvisionSchoolPaymentRuntimeJobContract,
    caller: ProvisioningCallerContext
  ): Promise<SchoolPaymentProvisioningOperationResult> {
    const validated = validateProvisionJobContract(contract);
    const nowIso = new Date().toISOString();

    // 1. Idempotency replay / conflict detection
    const byIdem = await this.registry.getByIdempotencyKey({
      tenantId: contract.tenantId,
      idempotencyKey: contract.idempotencyKey
    });
    if (byIdem) {
      if (
        byIdem.schoolId.toLowerCase() !== contract.schoolId.toLowerCase() ||
        byIdem.schoolInstanceId.toLowerCase() !== contract.schoolInstanceId.toLowerCase() ||
        byIdem.providerEnvironment !== contract.providerEnvironment
      ) {
        throw new SchoolPaymentProvisioningServiceError(
          'IDEMPOTENCY_CONFLICT',
          409,
          `Idempotency key '${contract.idempotencyKey}' was already used for a different school instance or environment.`
        );
      }
      const auditEvent = await this.recordAudit({
        recordId: byIdem.recordId,
        tenantId: contract.tenantId,
        schoolId: contract.schoolId,
        schoolInstanceId: contract.schoolInstanceId,
        providerEnvironment: contract.providerEnvironment,
        action: 'provision_job',
        outcome: 'IDEMPOTENT_REPLAY',
        operationId: contract.operationId,
        idempotencyKey: contract.idempotencyKey,
        correlationId: contract.correlationId || caller.correlationId,
        actorIdentity: contract.requestedBy,
        callerServiceAccount: caller.callerServiceAccount,
        cloudRunJobResourceRef: byIdem.jobSpec.cloudRunJobResourceRef,
        runtimeServiceAccountEmail: byIdem.jobSpec.runtimeServiceAccountEmail,
        message: 'Idempotent replay returned existing school payment runtime job record.'
      });
      return {
        record: byIdem,
        idempotentReplay: true,
        auditEventId: auditEvent.auditId,
        orchestratorMode: this.orchestrator.mode,
        scmeSynchronized: Boolean(this.scmeCoordinator)
      };
    }

    // 2. Enforce strict 1:1 dedicated runtime service account exclusivity across schools
    const existingSaOwner = await this.registry.findByRuntimeServiceAccount(
      contract.runtimeServiceAccountEmail
    );
    if (
      existingSaOwner &&
      (existingSaOwner.tenantId.toLowerCase() !== contract.tenantId.toLowerCase() ||
        existingSaOwner.schoolId.toLowerCase() !== contract.schoolId.toLowerCase() ||
        existingSaOwner.schoolInstanceId.toLowerCase() !== contract.schoolInstanceId.toLowerCase())
    ) {
      throw new SchoolPaymentProvisioningServiceError(
        'FORBIDDEN_RUNTIME_IDENTITY',
        409,
        `Runtime service account '${contract.runtimeServiceAccountEmail}' is already bound to a different school instance.`
      );
    }

    // 3. Check existing job for this scope (cannot re-provision a deprovisioned slot without fresh scope unless updating)
    const existing = await this.registry.getByScope({
      tenantId: contract.tenantId,
      schoolInstanceId: contract.schoolInstanceId,
      providerEnvironment: contract.providerEnvironment
    });

    const cloudRunJobName = buildCanonicalCloudRunJobName(
      contract.schoolSlug,
      contract.providerEnvironment
    );
    const cloudRunJobResourceRef = buildCanonicalCloudRunJobResourceRef({
      projectId: contract.projectId,
      region: contract.region,
      cloudRunJobName
    });

    const jobSpec = {
      cloudRunJobName,
      cloudRunJobResourceRef,
      projectId: contract.projectId,
      region: contract.region,
      runtimeServiceAccountEmail: contract.runtimeServiceAccountEmail.trim().toLowerCase(),
      runtimeImageDigest: validated.runtimeImageDigest,
      timeoutSeconds: validated.bounds.timeoutSeconds,
      maxRetries: validated.bounds.maxRetries,
      cpuLimit: validated.bounds.cpuLimit,
      memoryLimit: validated.bounds.memoryLimit,
      batchSize: validated.bounds.batchSize
    };

    // 4. Orchestrate Cloud Run Job creation/reconciliation
    const orchResult = await this.orchestrator.createOrUpdateJob({
      tenantId: contract.tenantId,
      schoolId: contract.schoolId,
      schoolInstanceId: contract.schoolInstanceId,
      schoolSlug: contract.schoolSlug,
      providerEnvironment: contract.providerEnvironment,
      scmeOwnershipRef: contract.scmeOwnershipRef.toLowerCase(),
      scmePolicyRef: contract.scmePolicyRef,
      jobSpec
    });

    // 5. Coordinate SCME policy & binding (never passing raw secrets)
    let scmeBindingId = existing?.scmeBindingId || `scme-bind-${randomUUID()}`;
    let scmePolicyRef = contract.scmePolicyRef;
    let scmeSynchronized = false;
    if (this.scmeCoordinator) {
      const synced = await this.scmeCoordinator.syncSchoolPaymentLifecycle({
        tenantId: contract.tenantId,
        schoolId: contract.schoolId,
        schoolInstanceId: contract.schoolInstanceId,
        providerEnvironment: contract.providerEnvironment,
        featureInstallationState: 'active',
        runtimeServiceAccountEmail: jobSpec.runtimeServiceAccountEmail,
        allowedProviders: validated.allowedProviders,
        allowedOperations: validated.allowedOperations,
        actorIdentity: contract.requestedBy,
        reason: `Provisioned school payment runtime job ${cloudRunJobName} (operationId=${contract.operationId})`,
        correlationId: contract.correlationId || caller.correlationId
      });
      scmeBindingId = synced.bindingId;
      scmePolicyRef = synced.policyRef;
      scmeSynchronized = true;
    }

    const financialApprovalState: SchoolFinancialOperationApprovalState =
      contract.financialApprovalState ??
      existing?.financialApprovalState ?? {
        settlementAccountApprovalRequired: true,
        settlementAccountApproved: false,
        payoutActivationApproved: false,
        bankChangeControlApproved: false
      };

    const record: SchoolPaymentRuntimeJobRecord = {
      recordId: existing?.recordId || randomUUID(),
      tenantId: contract.tenantId,
      schoolId: contract.schoolId,
      schoolInstanceId: contract.schoolInstanceId,
      schoolSlug: contract.schoolSlug,
      deploymentEnvironment: contract.deploymentEnvironment,
      providerEnvironment: contract.providerEnvironment,
      requestedFeature: 'school_finance',
      requestedCapability: 'school_payment_provider_management',
      featureVersion: contract.featureVersion,
      featureInstallationState: 'active',
      jobLifecycleStatus: 'active',
      billingGateSatisfied: contract.billingGateSatisfied,
      scmeOwnershipRef: contract.scmeOwnershipRef.toLowerCase(),
      scmePolicyRef,
      scmeBindingId,
      jobSpec,
      allowedProviders: validated.allowedProviders,
      allowedOperations: validated.allowedOperations,
      financialApprovalState,
      lastOperationId: contract.operationId,
      lastIdempotencyKey: contract.idempotencyKey,
      lastCorrelationId: contract.correlationId || caller.correlationId,
      provisionedBy: contract.requestedBy,
      lastReason: existing ? 'Reconciled existing school payment runtime job.' : 'Initial job provisioning.',
      orchestratorGeneration: orchResult.generation,
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
      suspendedAt: null,
      deprovisionedAt: null
    };

    await this.registry.saveRecord(record);

    const auditEvent = await this.recordAudit({
      recordId: record.recordId,
      tenantId: record.tenantId,
      schoolId: record.schoolId,
      schoolInstanceId: record.schoolInstanceId,
      providerEnvironment: record.providerEnvironment,
      action: 'provision_job',
      outcome: 'SUCCEEDED',
      operationId: contract.operationId,
      idempotencyKey: contract.idempotencyKey,
      correlationId: record.lastCorrelationId,
      actorIdentity: contract.requestedBy,
      callerServiceAccount: caller.callerServiceAccount,
      cloudRunJobResourceRef: record.jobSpec.cloudRunJobResourceRef,
      runtimeServiceAccountEmail: record.jobSpec.runtimeServiceAccountEmail,
      message: `Provisioned per-school Cloud Run Job '${cloudRunJobName}' (gen=${orchResult.generation}).`
    });

    return {
      record,
      idempotentReplay: false,
      auditEventId: auditEvent.auditId,
      orchestratorMode: orchResult.orchestratorMode,
      scmeSynchronized
    };
  }

  async updateJob(
    request: UpdateSchoolPaymentRuntimeJobRequest,
    caller: ProvisioningCallerContext
  ): Promise<SchoolPaymentProvisioningOperationResult> {
    validateUpdateJobRequest(request);

    const existing = await this.requireOwnedRecord({
      tenantId: request.tenantId,
      schoolId: request.schoolId,
      schoolInstanceId: request.schoolInstanceId,
      providerEnvironment: request.providerEnvironment
    });

    if (existing.lastIdempotencyKey === request.idempotencyKey) {
      const auditEvent = await this.recordAudit({
        recordId: existing.recordId,
        tenantId: existing.tenantId,
        schoolId: existing.schoolId,
        schoolInstanceId: existing.schoolInstanceId,
        providerEnvironment: existing.providerEnvironment,
        action: 'update_job',
        outcome: 'IDEMPOTENT_REPLAY',
        operationId: request.operationId,
        idempotencyKey: request.idempotencyKey,
        correlationId: request.correlationId || caller.correlationId,
        actorIdentity: request.requestedBy,
        callerServiceAccount: caller.callerServiceAccount,
        cloudRunJobResourceRef: existing.jobSpec.cloudRunJobResourceRef,
        runtimeServiceAccountEmail: existing.jobSpec.runtimeServiceAccountEmail,
        message: 'Idempotent replay for update_job.'
      });
      return {
        record: existing,
        idempotentReplay: true,
        auditEventId: auditEvent.auditId,
        orchestratorMode: this.orchestrator.mode,
        scmeSynchronized: Boolean(this.scmeCoordinator)
      };
    }

    if (existing.jobLifecycleStatus === 'deprovisioned') {
      throw new SchoolPaymentProvisioningServiceError(
        'INVALID_STATE_TRANSITION',
        409,
        'Cannot update a deprovisioned school payment runtime job; re-provision it explicitly instead.'
      );
    }

    const allowedProviders = request.allowedProviders
      ? validateAllowedProviders(request.allowedProviders)
      : existing.allowedProviders;
    const allowedOperations = request.allowedOperations
      ? validateAllowedOperations(request.allowedOperations)
      : existing.allowedOperations;
    const runtimeImageDigest = request.runtimeImageDigest
      ? validateRuntimeImageDigest(request.runtimeImageDigest)
      : existing.jobSpec.runtimeImageDigest;
    const bounds = validateResourceBounds({
      timeoutSeconds: request.timeoutSeconds ?? existing.jobSpec.timeoutSeconds,
      maxRetries: request.maxRetries ?? existing.jobSpec.maxRetries,
      cpuLimit: request.cpuLimit ?? existing.jobSpec.cpuLimit,
      memoryLimit: request.memoryLimit ?? existing.jobSpec.memoryLimit,
      batchSize: request.batchSize ?? existing.jobSpec.batchSize
    });

    const updatedSpec = {
      ...existing.jobSpec,
      runtimeImageDigest,
      ...bounds
    };

    const orchResult =
      existing.jobLifecycleStatus === 'suspended'
        ? await this.orchestrator.suspendJob(
            {
              tenantId: existing.tenantId,
              schoolId: existing.schoolId,
              schoolInstanceId: existing.schoolInstanceId,
              schoolSlug: existing.schoolSlug,
              providerEnvironment: existing.providerEnvironment,
              scmeOwnershipRef: existing.scmeOwnershipRef,
              scmePolicyRef: existing.scmePolicyRef,
              jobSpec: updatedSpec
            },
            request.reason
          )
        : await this.orchestrator.createOrUpdateJob({
            tenantId: existing.tenantId,
            schoolId: existing.schoolId,
            schoolInstanceId: existing.schoolInstanceId,
            schoolSlug: existing.schoolSlug,
            providerEnvironment: existing.providerEnvironment,
            scmeOwnershipRef: existing.scmeOwnershipRef,
            scmePolicyRef: existing.scmePolicyRef,
            jobSpec: updatedSpec
          });

    let scmeSynchronized = false;
    if (this.scmeCoordinator) {
      await this.scmeCoordinator.syncSchoolPaymentLifecycle({
        tenantId: existing.tenantId,
        schoolId: existing.schoolId,
        schoolInstanceId: existing.schoolInstanceId,
        providerEnvironment: existing.providerEnvironment,
        featureInstallationState: existing.featureInstallationState,
        runtimeServiceAccountEmail: updatedSpec.runtimeServiceAccountEmail,
        allowedProviders,
        allowedOperations,
        actorIdentity: request.requestedBy,
        reason: request.reason,
        correlationId: request.correlationId || caller.correlationId
      });
      scmeSynchronized = true;
    }

    const nowIso = new Date().toISOString();
    const updated: SchoolPaymentRuntimeJobRecord = {
      ...existing,
      featureVersion: request.featureVersion?.trim() || existing.featureVersion,
      jobSpec: updatedSpec,
      allowedProviders,
      allowedOperations,
      lastOperationId: request.operationId,
      lastIdempotencyKey: request.idempotencyKey,
      lastCorrelationId: request.correlationId || caller.correlationId,
      lastReason: request.reason,
      orchestratorGeneration: orchResult.generation,
      updatedAt: nowIso
    };

    await this.registry.saveRecord(updated);
    const auditEvent = await this.recordAudit({
      recordId: updated.recordId,
      tenantId: updated.tenantId,
      schoolId: updated.schoolId,
      schoolInstanceId: updated.schoolInstanceId,
      providerEnvironment: updated.providerEnvironment,
      action: 'update_job',
      outcome: 'SUCCEEDED',
      operationId: request.operationId,
      idempotencyKey: request.idempotencyKey,
      correlationId: updated.lastCorrelationId,
      actorIdentity: request.requestedBy,
      callerServiceAccount: caller.callerServiceAccount,
      cloudRunJobResourceRef: updated.jobSpec.cloudRunJobResourceRef,
      runtimeServiceAccountEmail: updated.jobSpec.runtimeServiceAccountEmail,
      message: `Updated school payment runtime job '${updated.jobSpec.cloudRunJobName}' (gen=${orchResult.generation}): ${request.reason}`
    });

    return {
      record: updated,
      idempotentReplay: false,
      auditEventId: auditEvent.auditId,
      orchestratorMode: orchResult.orchestratorMode,
      scmeSynchronized
    };
  }

  async transitionLifecycle(
    request: LifecycleSchoolPaymentRuntimeJobRequest,
    caller: ProvisioningCallerContext
  ): Promise<SchoolPaymentProvisioningOperationResult> {
    validateLifecycleJobRequest(request);

    const existing = await this.requireOwnedRecord({
      tenantId: request.tenantId,
      schoolId: request.schoolId,
      schoolInstanceId: request.schoolInstanceId,
      providerEnvironment: request.providerEnvironment
    });

    if (existing.lastIdempotencyKey === request.idempotencyKey) {
      const auditEvent = await this.recordAudit({
        recordId: existing.recordId,
        tenantId: existing.tenantId,
        schoolId: existing.schoolId,
        schoolInstanceId: existing.schoolInstanceId,
        providerEnvironment: existing.providerEnvironment,
        action: request.action,
        outcome: 'IDEMPOTENT_REPLAY',
        operationId: request.operationId,
        idempotencyKey: request.idempotencyKey,
        correlationId: request.correlationId || caller.correlationId,
        actorIdentity: request.requestedBy,
        callerServiceAccount: caller.callerServiceAccount,
        cloudRunJobResourceRef: existing.jobSpec.cloudRunJobResourceRef,
        runtimeServiceAccountEmail: existing.jobSpec.runtimeServiceAccountEmail,
        message: `Idempotent replay for ${request.action}.`
      });
      return {
        record: existing,
        idempotentReplay: true,
        auditEventId: auditEvent.auditId,
        orchestratorMode: this.orchestrator.mode,
        scmeSynchronized: Boolean(this.scmeCoordinator)
      };
    }

    if (request.action === 'suspend_job' && existing.jobLifecycleStatus === 'deprovisioned') {
      throw new SchoolPaymentProvisioningServiceError(
        'INVALID_STATE_TRANSITION',
        409,
        'Cannot suspend a deprovisioned school payment runtime job.'
      );
    }
    if (request.action === 'resume_job' && existing.jobLifecycleStatus !== 'suspended') {
      throw new SchoolPaymentProvisioningServiceError(
        'INVALID_STATE_TRANSITION',
        409,
        `Cannot resume job in '${existing.jobLifecycleStatus}' state; only suspended jobs can be resumed.`
      );
    }

    const envelope = {
      tenantId: existing.tenantId,
      schoolId: existing.schoolId,
      schoolInstanceId: existing.schoolInstanceId,
      schoolSlug: existing.schoolSlug,
      providerEnvironment: existing.providerEnvironment,
      scmeOwnershipRef: existing.scmeOwnershipRef,
      scmePolicyRef: existing.scmePolicyRef,
      jobSpec: existing.jobSpec
    };

    const orchResult =
      request.action === 'suspend_job'
        ? await this.orchestrator.suspendJob(envelope, request.reason)
        : request.action === 'resume_job'
          ? await this.orchestrator.resumeJob(envelope, request.reason)
          : await this.orchestrator.deleteJob(envelope, request.reason);

    const nextFeatureState: SchoolPaymentFeatureInstallationState =
      request.action === 'suspend_job'
        ? 'suspended'
        : request.action === 'resume_job'
          ? 'active'
          : 'deprovisioned';

    const nextJobStatus =
      request.action === 'suspend_job'
        ? 'suspended'
        : request.action === 'resume_job'
          ? 'active'
          : 'deprovisioned';

    let scmeSynchronized = false;
    if (this.scmeCoordinator) {
      await this.scmeCoordinator.syncSchoolPaymentLifecycle({
        tenantId: existing.tenantId,
        schoolId: existing.schoolId,
        schoolInstanceId: existing.schoolInstanceId,
        providerEnvironment: existing.providerEnvironment,
        featureInstallationState: nextFeatureState,
        runtimeServiceAccountEmail: existing.jobSpec.runtimeServiceAccountEmail,
        allowedProviders: existing.allowedProviders,
        allowedOperations: existing.allowedOperations,
        actorIdentity: request.requestedBy,
        reason: request.reason,
        correlationId: request.correlationId || caller.correlationId
      });
      scmeSynchronized = true;
    }

    const nowIso = new Date().toISOString();
    const updated: SchoolPaymentRuntimeJobRecord = {
      ...existing,
      featureInstallationState: nextFeatureState,
      jobLifecycleStatus: nextJobStatus,
      lastOperationId: request.operationId,
      lastIdempotencyKey: request.idempotencyKey,
      lastCorrelationId: request.correlationId || caller.correlationId,
      lastReason: request.reason,
      orchestratorGeneration: orchResult.generation,
      updatedAt: nowIso,
      suspendedAt: request.action === 'suspend_job' ? nowIso : request.action === 'resume_job' ? null : existing.suspendedAt,
      deprovisionedAt: request.action === 'deprovision_job' ? nowIso : existing.deprovisionedAt
    };

    await this.registry.saveRecord(updated);
    const auditEvent = await this.recordAudit({
      recordId: updated.recordId,
      tenantId: updated.tenantId,
      schoolId: updated.schoolId,
      schoolInstanceId: updated.schoolInstanceId,
      providerEnvironment: updated.providerEnvironment,
      action: request.action,
      outcome: 'SUCCEEDED',
      operationId: request.operationId,
      idempotencyKey: request.idempotencyKey,
      correlationId: updated.lastCorrelationId,
      actorIdentity: request.requestedBy,
      callerServiceAccount: caller.callerServiceAccount,
      cloudRunJobResourceRef: updated.jobSpec.cloudRunJobResourceRef,
      runtimeServiceAccountEmail: updated.jobSpec.runtimeServiceAccountEmail,
      message: `Executed ${request.action} on '${updated.jobSpec.cloudRunJobName}': ${request.reason}`
    });

    return {
      record: updated,
      idempotentReplay: false,
      auditEventId: auditEvent.auditId,
      orchestratorMode: orchResult.orchestratorMode,
      scmeSynchronized
    };
  }

  async getJob(params: {
    tenantId: string;
    schoolId?: string;
    schoolInstanceId: string;
    providerEnvironment: PaymentProviderEnvironment;
  }): Promise<SchoolPaymentRuntimeJobRecord | null> {
    const rec = await this.registry.getByScope({
      tenantId: params.tenantId,
      schoolInstanceId: params.schoolInstanceId,
      providerEnvironment: params.providerEnvironment
    });
    if (!rec) return null;
    if (params.schoolId && rec.schoolId.toLowerCase() !== params.schoolId.toLowerCase()) {
      throw new SchoolPaymentProvisioningServiceError(
        'CROSS_TENANT_ACCESS_DENIED',
        403,
        'Requested schoolInstanceId does not belong to the specified schoolId.'
      );
    }
    return rec;
  }

  async listJobs(params: {
    tenantId: string;
    schoolId?: string;
    schoolInstanceId?: string;
  }): Promise<SchoolPaymentRuntimeJobRecord[]> {
    return this.registry.listForTenant(params);
  }

  async listAuditEvents(params: {
    tenantId: string;
    schoolInstanceId: string;
    limit?: number;
  }): Promise<SchoolPaymentProvisioningAuditEvent[]> {
    return this.registry.listAuditEvents(params);
  }

  private async requireOwnedRecord(params: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    providerEnvironment: PaymentProviderEnvironment;
  }): Promise<SchoolPaymentRuntimeJobRecord> {
    const existing = await this.registry.getByScope({
      tenantId: params.tenantId,
      schoolInstanceId: params.schoolInstanceId,
      providerEnvironment: params.providerEnvironment
    });
    if (!existing) {
      throw new SchoolPaymentProvisioningServiceError(
        'JOB_NOT_FOUND',
        404,
        `No school payment runtime job found for instance '${params.schoolInstanceId}' (${params.providerEnvironment}).`
      );
    }
    if (existing.schoolId.toLowerCase() !== params.schoolId.toLowerCase()) {
      throw new SchoolPaymentProvisioningServiceError(
        'CROSS_TENANT_ACCESS_DENIED',
        403,
        'Cross-school mutation denied: schoolId does not match the registered owner.'
      );
    }
    return existing;
  }

  private async recordAudit(input: {
    recordId: string | null;
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    providerEnvironment: PaymentProviderEnvironment;
    action: SchoolPaymentProvisioningAction;
    outcome: SchoolPaymentProvisioningAuditEvent['outcome'];
    operationId: string;
    idempotencyKey: string;
    correlationId: string;
    actorIdentity: string;
    callerServiceAccount: string | null;
    cloudRunJobResourceRef: string | null;
    runtimeServiceAccountEmail: string | null;
    message: string;
  }): Promise<SchoolPaymentProvisioningAuditEvent> {
    const event: SchoolPaymentProvisioningAuditEvent = {
      auditId: `spp-audit-${randomUUID()}`,
      ...input,
      recordedAt: new Date().toISOString()
    };
    await this.registry.appendAuditEvent(event);
    return event;
  }
}
