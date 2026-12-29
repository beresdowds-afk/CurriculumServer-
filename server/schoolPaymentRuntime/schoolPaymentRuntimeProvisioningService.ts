/**
 * School Payment Provider Runtime Service (Component 4 of 5)
 *
 * Responsibilities:
 *  - Owns provisioning and updating per-school configurations for the Reusable
 *    School Payment Provider Runtime Job.
 *  - Resolves authoritative school/tenant identity and dedicated school-specific
 *    runtime service account identity (refusing shared/central SAs).
 *  - Establishes and updates strictly scoped SCME workload bindings so each
 *    deployed Runtime Job can retrieve ONLY its own school's credentials for
 *    authorized providers, environment, and operations.
 *  - Issues short-lived signed SCME workload assertions (<= 120s) for runtime
 *    job execution.
 *
 * Strict Non-Responsibilities:
 *  - NOT a competing credential store: never persists or caches raw payment secrets.
 *  - NOT a bypass around SCME: never accesses SCME database directly or grants
 *    unrestricted access across schools.
 *  - NOT platform billing (`billing.*`) and NOT the central provisioner job.
 */

import { randomUUID } from 'node:crypto';
import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';
import {
  SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
  type SchoolPaymentRuntimeOperation
} from '../../packages/shared-types/src/schoolPaymentRuntime';
import type {
  PaymentProviderEnvironment,
  SchoolFinancialOperationApprovalState,
  SchoolInstancePaymentCapabilityProvisioningContract,
  SchoolPaymentFeatureInstallationState,
  SchoolPaymentRuntimeBindingSpec
} from '../../packages/shared-types/src/schoolPaymentCredentials';
import {
  InMemorySchoolIdentityBindingRegistry,
  SchoolPaymentIdentityError,
  assertDedicatedSchoolRuntimeServiceAccount,
  type SchoolIdentityBindingRecord
} from './schoolPaymentIdentityResolver';
import {
  ScmeSchoolPaymentCredentialService,
  buildSchoolPaymentPolicyRef,
  signSchoolPaymentWorkloadAssertion
} from '../scme/schoolPaymentCredentialService';
import { isSupportedSchoolPaymentProvider } from '../scme/schoolPaymentCredentialCatalog';
import {
  InMemorySchoolPaymentRuntimeProvisioningStore,
  type DurableSchoolPaymentProvisioningRecord,
  type SchoolPaymentRuntimeProvisioningStore
} from './postgresSchoolPaymentRuntimeStore';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const DEFAULT_ALLOWED_RUNTIME_OPERATIONS: readonly SchoolPaymentRuntimeOperation[] = Object.freeze([
  'verify_transaction',
  'sync_payment_status',
  'retry_failed_payment',
  'verify_settlement',
  'reconcile_transactions',
  'provider_health_check'
]);

export type SchoolPaymentProvisioningContractErrorCode =
  | 'INVALID_PROVISIONING_CONTRACT'
  | 'CROSS_TENANT_PROVISIONING_DENIED'
  | 'BILLING_GATE_NOT_SATISFIED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'UNIMPLEMENTED_PROVIDER';

export class SchoolPaymentProvisioningContractError extends Error {
  constructor(
    public readonly code: SchoolPaymentProvisioningContractErrorCode,
    public readonly httpStatus: number,
    message: string
  ) {
    super(message);
    this.name = 'SchoolPaymentProvisioningContractError';
  }
}

export interface AuthenticatedProvisioningSchoolContext {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly actorIdentity: string;
}

export function buildExpectedScmeOwnershipRef(scope: {
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
}): string {
  return `scme:school-payment:${scope.tenantId.toLowerCase()}:${scope.schoolId.toLowerCase()}:${scope.schoolInstanceId.toLowerCase()}`;
}

/**
 * Strictly validates all 12 mandatory fields of the school-instance payment
 * capability provisioning contract and enforces tenant consistency across
 * authenticated context, request payload, SCME ownership reference, and
 * dedicated runtime workload identity.
 */
export function validateSchoolInstancePaymentProvisioningContract(
  contract: SchoolInstancePaymentCapabilityProvisioningContract,
  authenticatedContext?: AuthenticatedProvisioningSchoolContext
): void {
  if (!contract || typeof contract !== 'object') {
    throw new SchoolPaymentProvisioningContractError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Provisioning contract payload is required.'
    );
  }
  if (!UUID_RE.test(contract.tenantId || '') || !UUID_RE.test(contract.schoolId || '')) {
    throw new SchoolPaymentProvisioningContractError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract tenantId and schoolId must be valid UUIDs.'
    );
  }
  if (!contract.schoolInstanceId?.trim()) {
    throw new SchoolPaymentProvisioningContractError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract schoolInstanceId is required.'
    );
  }
  if (
    contract.deploymentEnvironment !== 'development' &&
    contract.deploymentEnvironment !== 'staging' &&
    contract.deploymentEnvironment !== 'production'
  ) {
    throw new SchoolPaymentProvisioningContractError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract deploymentEnvironment must be development, staging, or production.'
    );
  }
  if (contract.providerEnvironment !== 'sandbox' && contract.providerEnvironment !== 'live') {
    throw new SchoolPaymentProvisioningContractError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract providerEnvironment must be sandbox or live.'
    );
  }
  if (
    contract.requestedFeature !== 'school_finance' ||
    contract.requestedCapability !== 'school_payment_provider_management'
  ) {
    throw new SchoolPaymentProvisioningContractError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract must explicitly target school_finance / school_payment_provider_management.'
    );
  }
  if (
    !contract.featureVersion?.trim() ||
    !contract.projectId?.trim() ||
    !contract.runtimeJobRef?.trim() ||
    !contract.operationId?.trim() ||
    !contract.idempotencyKey?.trim() ||
    !contract.correlationId?.trim() ||
    !contract.provisionedBy?.trim()
  ) {
    throw new SchoolPaymentProvisioningContractError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract is missing one or more mandatory identifiers (featureVersion, projectId, runtimeJobRef, operationId, idempotencyKey, correlationId, provisionedBy).'
    );
  }
  if (!contract.billingGateSatisfied) {
    throw new SchoolPaymentProvisioningContractError(
      'BILLING_GATE_NOT_SATISFIED',
      402,
      'School subscription billing gate must be satisfied before installing school payment provider management.'
    );
  }

  // Tenant & school-instance consistency across authenticated context and request
  if (authenticatedContext) {
    if (
      authenticatedContext.tenantId.toLowerCase() !== contract.tenantId.toLowerCase() ||
      authenticatedContext.schoolId.toLowerCase() !== contract.schoolId.toLowerCase() ||
      authenticatedContext.schoolInstanceId.toLowerCase() !==
        contract.schoolInstanceId.toLowerCase()
    ) {
      throw new SchoolPaymentProvisioningContractError(
        'CROSS_TENANT_PROVISIONING_DENIED',
        403,
        'Provisioning contract tenantId, schoolId, or schoolInstanceId does not match authenticated school context.'
      );
    }
  }

  // Verify SCME ownership reference matches exact tenant/school/instance
  const expectedOwnershipRef = buildExpectedScmeOwnershipRef(contract);
  if (contract.scmeOwnershipRef?.trim().toLowerCase() !== expectedOwnershipRef) {
    throw new SchoolPaymentProvisioningContractError(
      'CROSS_TENANT_PROVISIONING_DENIED',
      403,
      `SCME ownership reference mismatch: expected '${expectedOwnershipRef}'.`
    );
  }

  // Enforce dedicated per-school runtime service account (reject shared/central SAs)
  assertDedicatedSchoolRuntimeServiceAccount(contract.runtimeWorkloadIdentity, contract.projectId);

  if (!Array.isArray(contract.allowedProviders) || contract.allowedProviders.length === 0) {
    throw new SchoolPaymentProvisioningContractError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract must specify at least one supported payment provider.'
    );
  }
  for (const provider of contract.allowedProviders) {
    if (!isSupportedSchoolPaymentProvider(provider)) {
      throw new SchoolPaymentProvisioningContractError(
        'UNIMPLEMENTED_PROVIDER',
        400,
        `Provider '${String(provider)}' does not have an implemented runtime adapter and cannot be provisioned.`
      );
    }
  }
  if (!Array.isArray(contract.allowedOperations) || contract.allowedOperations.length === 0) {
    throw new SchoolPaymentProvisioningContractError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract must specify at least one allowed runtime operation.'
    );
  }
}

export interface ProvisionSchoolPaymentRuntimeBindingInput {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly projectId: string;
  readonly runtimeServiceAccountEmail: string;
  readonly environment: PaymentProviderEnvironment;
  readonly allowedProviders: readonly SchoolPaymentProvider[];
  readonly allowedCredentialIds?: readonly string[];
  readonly allowedOperations?: readonly SchoolPaymentRuntimeOperation[];
  readonly maxLeaseSeconds?: number;
}

export interface SchoolPaymentRuntimeProvisioningRecord {
  readonly provisioningId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly projectId: string;
  readonly runtimeServiceAccountEmail: string;
  readonly environment: PaymentProviderEnvironment;
  readonly binding: SchoolPaymentRuntimeBindingSpec;
  readonly jobNameSuggestion: string;
  readonly featureInstallationState?: SchoolPaymentFeatureInstallationState;
  readonly scmeOwnershipRef?: string;
  readonly scmePolicyRef?: string;
  readonly financialApprovalState?: SchoolFinancialOperationApprovalState;
  readonly provisionedAt: string;
  readonly updatedAt: string;
}

export class SchoolPaymentRuntimeProvisioningService {
  private readonly provisioned = new Map<string, SchoolPaymentRuntimeProvisioningRecord>();
  private readonly durableStore: SchoolPaymentRuntimeProvisioningStore;

  constructor(
    private readonly scmeCredentialService: ScmeSchoolPaymentCredentialService,
    private readonly identityRegistry: InMemorySchoolIdentityBindingRegistry,
    private readonly workloadAssertionSigningSecret: string,
    durableStore?: SchoolPaymentRuntimeProvisioningStore
  ) {
    this.durableStore = durableStore ?? new InMemorySchoolPaymentRuntimeProvisioningStore();
  }

  private slotKey(schoolInstanceId: string, environment: PaymentProviderEnvironment): string {
    return `${schoolInstanceId.trim().toLowerCase()}:${environment}`;
  }

  /**
   * Provisions the school-instance `school_payment_provider_management` capability
   * under F11 (`school_finance`) using the full 12-field tenant-scoped contract.
   *
   * Feature installation is governed and automated once the billing gate is
   * satisfied, cleanly separated from financial settlement/payout approvals.
   */
  async provisionSchoolInstancePaymentCapability(
    contract: SchoolInstancePaymentCapabilityProvisioningContract,
    authenticatedContext?: AuthenticatedProvisioningSchoolContext
  ): Promise<{
    record: SchoolPaymentRuntimeProvisioningRecord;
    durableRecord: DurableSchoolPaymentProvisioningRecord;
    idempotentReplay: boolean;
  }> {
    validateSchoolInstancePaymentProvisioningContract(contract, authenticatedContext);

    const existingByIdem = await this.durableStore.findProvisioningByIdempotencyKey({
      tenantId: contract.tenantId,
      idempotencyKey: contract.idempotencyKey
    });
    if (existingByIdem) {
      const sameTarget =
        existingByIdem.schoolId.toLowerCase() === contract.schoolId.toLowerCase() &&
        existingByIdem.schoolInstanceId.toLowerCase() === contract.schoolInstanceId.toLowerCase() &&
        existingByIdem.providerEnvironment === contract.providerEnvironment &&
        existingByIdem.runtimeServiceAccountEmail.toLowerCase() ===
          contract.runtimeWorkloadIdentity.toLowerCase();
      if (!sameTarget) {
        throw new SchoolPaymentProvisioningContractError(
          'IDEMPOTENCY_CONFLICT',
          409,
          'Idempotency key was already used for a different school payment provisioning target.'
        );
      }
      const inMem =
        this.getProvisioningRecord(
          existingByIdem.schoolInstanceId,
          existingByIdem.providerEnvironment
        ) ??
        this.provisionOrUpdateSchoolRuntimeJob({
          tenantId: existingByIdem.tenantId,
          schoolId: existingByIdem.schoolId,
          schoolInstanceId: existingByIdem.schoolInstanceId,
          projectId: existingByIdem.projectId,
          runtimeServiceAccountEmail: existingByIdem.runtimeServiceAccountEmail,
          environment: existingByIdem.providerEnvironment,
          allowedProviders: existingByIdem.allowedProviders,
          allowedOperations: existingByIdem.allowedOperations
        });
      return {
        record: inMem,
        durableRecord: existingByIdem,
        idempotentReplay: true
      };
    }

    const policySync = await this.scmeCredentialService.setSchoolInstanceFeatureState({
      tenantId: contract.tenantId,
      schoolId: contract.schoolId,
      schoolInstanceId: contract.schoolInstanceId,
      state: 'active',
      allowedProviders: contract.allowedProviders,
      updatedBy: contract.provisionedBy,
      reason: `Automated F11 school_payment_provider_management provisioning (operationId=${contract.operationId})`,
      correlationId: contract.correlationId
    });

    const validatedAllowedOperations =
      contract.allowedOperations as readonly SchoolPaymentRuntimeOperation[];

    const record = this.provisionOrUpdateSchoolRuntimeJob({
      tenantId: contract.tenantId,
      schoolId: contract.schoolId,
      schoolInstanceId: contract.schoolInstanceId,
      projectId: contract.projectId,
      runtimeServiceAccountEmail: contract.runtimeWorkloadIdentity,
      environment: contract.providerEnvironment,
      allowedProviders: contract.allowedProviders,
      allowedOperations: validatedAllowedOperations
    });

    const financialApprovalState: SchoolFinancialOperationApprovalState = {
      settlementAccountApprovalRequired: true,
      settlementAccountApproved: false,
      payoutActivationApproved: false,
      bankChangeControlApproved: false
    };

    const durableRecord: DurableSchoolPaymentProvisioningRecord = {
      id: record.provisioningId,
      tenantId: record.tenantId,
      schoolId: record.schoolId,
      schoolInstanceId: record.schoolInstanceId,
      deploymentEnvironment: contract.deploymentEnvironment,
      providerEnvironment: contract.providerEnvironment,
      requestedFeature: 'school_finance',
      requestedCapability: 'school_payment_provider_management',
      featureVersion: contract.featureVersion,
      featureInstallationState: 'active',
      billingGateSatisfied: contract.billingGateSatisfied,
      scmeOwnershipRef: contract.scmeOwnershipRef.toLowerCase(),
      scmePolicyRef: policySync.policyRef,
      scmeBindingId: record.binding.bindingId,
      projectId: record.projectId,
      runtimeServiceAccountEmail: record.runtimeServiceAccountEmail,
      runtimeJobRef: contract.runtimeJobRef,
      allowedProviders: [...contract.allowedProviders],
      allowedOperations: [...validatedAllowedOperations],
      financialApprovalState,
      operationId: contract.operationId,
      idempotencyKey: contract.idempotencyKey,
      correlationId: contract.correlationId,
      provisionedBy: contract.provisionedBy,
      createdAt: record.provisionedAt,
      updatedAt: record.updatedAt
    };

    await this.durableStore.saveProvisioningRecord(durableRecord);

    const enrichedRecord: SchoolPaymentRuntimeProvisioningRecord = {
      ...record,
      featureInstallationState: 'active',
      scmeOwnershipRef: durableRecord.scmeOwnershipRef,
      scmePolicyRef: durableRecord.scmePolicyRef,
      financialApprovalState
    };
    this.provisioned.set(
      this.slotKey(enrichedRecord.schoolInstanceId, enrichedRecord.environment),
      enrichedRecord
    );

    return {
      record: structuredClone(enrichedRecord),
      durableRecord,
      idempotentReplay: false
    };
  }

  /**
   * Suspends the school-instance payment capability, updating durable state,
   * SCME access policy state, and immediately suspending all SCME runtime bindings.
   */
  async suspendSchoolInstancePaymentCapability(input: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    updatedBy: string;
    reason: string;
    correlationId?: string;
  }): Promise<{
    state: SchoolPaymentFeatureInstallationState;
    policyRef: string;
    revokedBindingIds: string[];
    auditEventId: string;
  }> {
    return this.transitionSchoolInstanceFeatureState({ ...input, targetState: 'suspended' });
  }

  /**
   * Deprovisions the school-instance payment capability, updating durable state,
   * SCME access policy state, and permanently revoking runtime bindings.
   */
  async deprovisionSchoolInstancePaymentCapability(input: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    updatedBy: string;
    reason: string;
    correlationId?: string;
  }): Promise<{
    state: SchoolPaymentFeatureInstallationState;
    policyRef: string;
    revokedBindingIds: string[];
    auditEventId: string;
  }> {
    return this.transitionSchoolInstanceFeatureState({ ...input, targetState: 'deprovisioned' });
  }

  private async transitionSchoolInstanceFeatureState(input: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    targetState: 'suspended' | 'deprovisioned';
    updatedBy: string;
    reason: string;
    correlationId?: string;
  }): Promise<{
    state: SchoolPaymentFeatureInstallationState;
    policyRef: string;
    revokedBindingIds: string[];
    auditEventId: string;
  }> {
    const nowIso = new Date().toISOString();
    await this.durableStore.updateProvisioningInstallationState({
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolInstanceId: input.schoolInstanceId,
      state: input.targetState,
      updatedAt: nowIso
    });

    const scmeSync = await this.scmeCredentialService.setSchoolInstanceFeatureState({
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolInstanceId: input.schoolInstanceId,
      state: input.targetState,
      updatedBy: input.updatedBy,
      reason: input.reason,
      correlationId: input.correlationId
    });

    for (const env of ['sandbox', 'live'] as const) {
      const key = this.slotKey(input.schoolInstanceId, env);
      const existing = this.provisioned.get(key);
      if (
        existing &&
        existing.tenantId.toLowerCase() === input.tenantId.toLowerCase() &&
        existing.schoolId.toLowerCase() === input.schoolId.toLowerCase()
      ) {
        const nextBindingStatus = input.targetState === 'suspended' ? 'suspended' : 'revoked';
        const updatedBinding: SchoolPaymentRuntimeBindingSpec = {
          ...existing.binding,
          status: nextBindingStatus,
          updatedAt: nowIso
        };
        this.scmeCredentialService.registerRuntimeBinding(updatedBinding);
        this.provisioned.set(key, {
          ...existing,
          binding: updatedBinding,
          featureInstallationState: input.targetState,
          updatedAt: nowIso
        });
      }
    }

    return {
      state: scmeSync.state,
      policyRef: scmeSync.policyRef,
      revokedBindingIds: scmeSync.revokedBindingIds,
      auditEventId: scmeSync.auditEventId
    };
  }

  /**
   * Provisions or updates a dedicated per-school runtime Job binding in SCME
   * and registers the authoritative school-to-service-account identity binding.
   */
  provisionOrUpdateSchoolRuntimeJob(
    input: ProvisionSchoolPaymentRuntimeBindingInput
  ): SchoolPaymentRuntimeProvisioningRecord {
    // Enforce dedicated per-school runtime SA (rejects backend-runtime, provisioner, deployer, etc.)
    assertDedicatedSchoolRuntimeServiceAccount(input.runtimeServiceAccountEmail, input.projectId);

    const identityRecord: SchoolIdentityBindingRecord = {
      tenantId: input.tenantId.toLowerCase(),
      schoolId: input.schoolId.toLowerCase(),
      schoolInstanceId: input.schoolInstanceId.toLowerCase(),
      projectId: input.projectId.toLowerCase(),
      serviceAccountEmail: input.runtimeServiceAccountEmail.toLowerCase(),
      active: true
    };
    this.identityRegistry.register(identityRecord);

    const key = this.slotKey(input.schoolInstanceId, input.environment);
    const existing = this.provisioned.get(key);
    const nowIso = new Date().toISOString();

    const binding: SchoolPaymentRuntimeBindingSpec = {
      bindingId: existing?.binding.bindingId ?? `spw-bind-${randomUUID()}`,
      tenantId: input.tenantId.toLowerCase(),
      schoolId: input.schoolId.toLowerCase(),
      schoolInstanceId: input.schoolInstanceId.toLowerCase(),
      runtimeServiceAccountEmail: input.runtimeServiceAccountEmail.toLowerCase(),
      logicalWorkload: SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
      environment: input.environment,
      allowedCredentialIds: [...(input.allowedCredentialIds ?? [])],
      allowedProviders: [...input.allowedProviders],
      allowedOperations: [...(input.allowedOperations ?? DEFAULT_ALLOWED_RUNTIME_OPERATIONS)],
      maxLeaseSeconds: Math.min(300, Math.max(30, input.maxLeaseSeconds ?? 120)),
      status: 'active',
      createdAt: existing?.binding.createdAt ?? nowIso,
      updatedAt: nowIso
    };

    this.scmeCredentialService.registerRuntimeBinding(binding);

    const sanitizedSlug = input.schoolInstanceId
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .slice(0, 32);
    const record: SchoolPaymentRuntimeProvisioningRecord = {
      provisioningId: existing?.provisioningId ?? randomUUID(),
      tenantId: binding.tenantId,
      schoolId: binding.schoolId,
      schoolInstanceId: binding.schoolInstanceId,
      projectId: input.projectId.toLowerCase(),
      runtimeServiceAccountEmail: binding.runtimeServiceAccountEmail,
      environment: binding.environment,
      binding,
      jobNameSuggestion: `school-pay-rt-${sanitizedSlug}-${binding.environment}`,
      featureInstallationState: 'active',
      scmeOwnershipRef: buildExpectedScmeOwnershipRef(binding),
      scmePolicyRef: buildSchoolPaymentPolicyRef(binding),
      provisionedAt: existing?.provisionedAt ?? nowIso,
      updatedAt: nowIso
    };
    this.provisioned.set(key, record);
    return structuredClone(record);
  }

  /**
   * Suspends or revokes the SCME runtime binding for a school instance so its
   * runtime Job can no longer retrieve any credentials from SCME.
   */
  revokeSchoolRuntimeBinding(
    schoolInstanceId: string,
    environment: PaymentProviderEnvironment
  ): SchoolPaymentRuntimeBindingSpec | null {
    const key = this.slotKey(schoolInstanceId, environment);
    const existing = this.provisioned.get(key);
    if (!existing) return null;
    const updatedBinding: SchoolPaymentRuntimeBindingSpec = {
      ...existing.binding,
      status: 'revoked',
      updatedAt: new Date().toISOString()
    };
    this.scmeCredentialService.registerRuntimeBinding(updatedBinding);
    this.provisioned.set(key, {
      ...existing,
      binding: updatedBinding,
      updatedAt: updatedBinding.updatedAt
    });
    return structuredClone(updatedBinding);
  }

  /**
   * Issues a short-lived signed SCME workload assertion strictly scoped to the
   * school's registered runtime Job identity, provider, environment, and operation.
   */
  issueRuntimeWorkloadAssertion(input: {
    schoolInstanceId: string;
    environment: PaymentProviderEnvironment;
    provider: SchoolPaymentProvider;
    operation: SchoolPaymentRuntimeOperation;
    ttlSeconds?: number;
  }): { assertionToken: string; bindingId: string; runtimeServiceAccountEmail: string } {
    const key = this.slotKey(input.schoolInstanceId, input.environment);
    const rec = this.provisioned.get(key);
    if (!rec || rec.binding.status !== 'active') {
      throw new SchoolPaymentIdentityError(
        'INVALID_RUNTIME_IDENTITY',
        'No active SCME runtime workload binding exists for this school instance and environment.'
      );
    }
    const signed = signSchoolPaymentWorkloadAssertion({
      bindingId: rec.binding.bindingId,
      workloadIdentity: rec.binding.runtimeServiceAccountEmail,
      tenantId: rec.binding.tenantId,
      schoolId: rec.binding.schoolId,
      schoolInstanceId: rec.binding.schoolInstanceId,
      provider: input.provider,
      environment: input.environment,
      operation: input.operation,
      signingSecret: this.workloadAssertionSigningSecret,
      ttlSeconds: input.ttlSeconds ?? 60
    });
    return {
      assertionToken: signed.token,
      bindingId: rec.binding.bindingId,
      runtimeServiceAccountEmail: rec.binding.runtimeServiceAccountEmail
    };
  }

  getProvisioningRecord(
    schoolInstanceId: string,
    environment: PaymentProviderEnvironment
  ): SchoolPaymentRuntimeProvisioningRecord | null {
    const found = this.provisioned.get(this.slotKey(schoolInstanceId, environment));
    return found ? structuredClone(found) : null;
  }

  async getDurableProvisioningRecords(scope: {
    tenantId: string;
    schoolId: string;
  }): Promise<DurableSchoolPaymentProvisioningRecord[]> {
    return this.durableStore.listProvisioningRecordsForSchool(scope);
  }
}
