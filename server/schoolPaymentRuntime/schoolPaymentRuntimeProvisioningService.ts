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
  signSchoolPaymentWorkloadAssertion
} from '../scme/schoolPaymentCredentialService';

const DEFAULT_ALLOWED_RUNTIME_OPERATIONS: readonly SchoolPaymentRuntimeOperation[] = Object.freeze([
  'verify_transaction',
  'sync_payment_status',
  'retry_failed_payment',
  'verify_settlement',
  'reconcile_transactions',
  'provider_health_check'
]);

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
  readonly provisionedAt: string;
  readonly updatedAt: string;
}

export class SchoolPaymentRuntimeProvisioningService {
  private readonly provisioned = new Map<string, SchoolPaymentRuntimeProvisioningRecord>();

  constructor(
    private readonly scmeCredentialService: ScmeSchoolPaymentCredentialService,
    private readonly identityRegistry: InMemorySchoolIdentityBindingRegistry,
    private readonly workloadAssertionSigningSecret: string
  ) {}

  private slotKey(schoolInstanceId: string, environment: PaymentProviderEnvironment): string {
    return `${schoolInstanceId.trim().toLowerCase()}:${environment}`;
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
}
