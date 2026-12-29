/**
 * Shared Provisioning Contract & Lifecycle Types for the Dedicated
 * `school-instance-payment-provisioning` Cloud Run Service.
 *
 * Architectural Separation (5 Distinct Workloads):
 *  1. School Instance Payment Provisioning (`school-instance-payment-provisioning`):
 *     Creates, configures, updates, suspends, resumes, and deprovisions per-school
 *     Cloud Run Jobs for school payment runtime operations.
 *  2. School Payment Provider Runtime Job (`school-payment-provider-runtime`):
 *     Executes payment-provider operations exclusively for its authorised school.
 *  3. Curriculum Payment Provider Provisioner (`curriculum-payment-provider-provisioner`):
 *     Existing central control-plane provisioning workload. Remains completely separate.
 *  4. Curriculum Billing Payments (`curriculum-billing-payments`):
 *     Platform billing for school subscriptions, invoices, and charges (`billing.*`).
 *  5. SCME (`curriculum-scme`):
 *     Authoritative governance plane for school payment credentials, access policies,
 *     Secret Manager brokering, and tenant isolation.
 */

import type { SchoolPaymentProvider } from './apiContracts';
import type {
  PaymentProviderEnvironment,
  SchoolFinancialOperationApprovalState,
  SchoolPaymentFeatureInstallationState
} from './schoolPaymentCredentials';
import type { SchoolPaymentRuntimeOperation } from './schoolPaymentRuntime';

export const SCHOOL_INSTANCE_PAYMENT_PROVISIONING_SERVICE_NAME =
  'school-instance-payment-provisioning' as const;

export const SCHOOL_INSTANCE_PAYMENT_PROVISIONING_API_PREFIX =
  '/api/v1/school-payment-provisioning' as const;

export type SchoolPaymentDeploymentEnvironment =
  | 'development'
  | 'staging'
  | 'production';

export type SchoolPaymentRuntimeJobLifecycleStatus =
  | 'provisioning'
  | 'active'
  | 'updating'
  | 'suspended'
  | 'deprovisioning'
  | 'deprovisioned'
  | 'failed';

export type SchoolPaymentProvisioningAction =
  | 'provision_job'
  | 'update_job'
  | 'suspend_job'
  | 'resume_job'
  | 'deprovision_job';

export type SchoolPaymentProvisioningAuditOutcome =
  | 'SUCCEEDED'
  | 'IDEMPOTENT_REPLAY'
  | 'REJECTED'
  | 'FAILED';

/**
 * Authoritative contract submitted to `school-instance-payment-provisioning` to
 * create or reconcile a school-specific `school-payment-provider-runtime` Cloud Run Job.
 *
 * Security invariants:
 *  - MUST NEVER carry raw PSP credentials, webhook secrets, or Secret Manager resource overrides.
 *  - MUST designate a dedicated per-school runtime service account (never shared/central).
 *  - MUST pin an immutable `@sha256:` Artifact Registry container image digest.
 */
export interface ProvisionSchoolPaymentRuntimeJobContract {
  readonly schemaVersion: 1;
  readonly action: 'provision_job';
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly schoolSlug: string;
  readonly projectId: string;
  readonly region: string;
  readonly deploymentEnvironment: SchoolPaymentDeploymentEnvironment;
  readonly providerEnvironment: PaymentProviderEnvironment;
  readonly requestedFeature: 'school_finance';
  readonly requestedCapability: 'school_payment_provider_management';
  readonly featureVersion: string;
  readonly billingGateSatisfied: boolean;
  readonly scmeOwnershipRef: string;
  readonly scmePolicyRef: string;
  readonly runtimeServiceAccountEmail: string;
  readonly runtimeImageDigest: string;
  readonly allowedProviders: readonly SchoolPaymentProvider[];
  readonly allowedOperations: readonly SchoolPaymentRuntimeOperation[];
  readonly timeoutSeconds?: number;
  readonly maxRetries?: number;
  readonly cpuLimit?: string;
  readonly memoryLimit?: string;
  readonly batchSize?: number;
  readonly requestedBy: string;
  readonly financialApprovalState?: SchoolFinancialOperationApprovalState;
}

export interface UpdateSchoolPaymentRuntimeJobRequest {
  readonly schemaVersion: 1;
  readonly action: 'update_job';
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly providerEnvironment: PaymentProviderEnvironment;
  readonly featureVersion?: string;
  readonly runtimeImageDigest?: string;
  readonly allowedProviders?: readonly SchoolPaymentProvider[];
  readonly allowedOperations?: readonly SchoolPaymentRuntimeOperation[];
  readonly timeoutSeconds?: number;
  readonly maxRetries?: number;
  readonly cpuLimit?: string;
  readonly memoryLimit?: string;
  readonly batchSize?: number;
  readonly reason: string;
  readonly requestedBy: string;
}

export interface LifecycleSchoolPaymentRuntimeJobRequest {
  readonly schemaVersion: 1;
  readonly action: 'suspend_job' | 'resume_job' | 'deprovision_job';
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly providerEnvironment: PaymentProviderEnvironment;
  readonly reason: string;
  readonly requestedBy: string;
}

export interface SchoolPaymentRuntimeJobSpecSnapshot {
  readonly cloudRunJobName: string;
  readonly cloudRunJobResourceRef: string;
  readonly projectId: string;
  readonly region: string;
  readonly runtimeServiceAccountEmail: string;
  readonly runtimeImageDigest: string;
  readonly timeoutSeconds: number;
  readonly maxRetries: number;
  readonly cpuLimit: string;
  readonly memoryLimit: string;
  readonly batchSize: number;
}

/**
 * Durable registry record owned by `school-instance-payment-provisioning` tracking
 * a single school instance's payment-provider runtime Cloud Run Job lifecycle.
 */
export interface SchoolPaymentRuntimeJobRecord {
  readonly recordId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly schoolSlug: string;
  readonly deploymentEnvironment: SchoolPaymentDeploymentEnvironment;
  readonly providerEnvironment: PaymentProviderEnvironment;
  readonly requestedFeature: 'school_finance';
  readonly requestedCapability: 'school_payment_provider_management';
  readonly featureVersion: string;
  readonly featureInstallationState: SchoolPaymentFeatureInstallationState;
  readonly jobLifecycleStatus: SchoolPaymentRuntimeJobLifecycleStatus;
  readonly billingGateSatisfied: boolean;
  readonly scmeOwnershipRef: string;
  readonly scmePolicyRef: string;
  readonly scmeBindingId: string;
  readonly jobSpec: SchoolPaymentRuntimeJobSpecSnapshot;
  readonly allowedProviders: readonly SchoolPaymentProvider[];
  readonly allowedOperations: readonly SchoolPaymentRuntimeOperation[];
  readonly financialApprovalState: SchoolFinancialOperationApprovalState;
  readonly lastOperationId: string;
  readonly lastIdempotencyKey: string;
  readonly lastCorrelationId: string;
  readonly provisionedBy: string;
  readonly lastReason: string | null;
  readonly orchestratorGeneration: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly suspendedAt: string | null;
  readonly deprovisionedAt: string | null;
}

export interface SchoolPaymentProvisioningAuditEvent {
  readonly auditId: string;
  readonly recordId: string | null;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly providerEnvironment: PaymentProviderEnvironment;
  readonly action: SchoolPaymentProvisioningAction;
  readonly outcome: SchoolPaymentProvisioningAuditOutcome;
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  readonly actorIdentity: string;
  readonly callerServiceAccount: string | null;
  readonly cloudRunJobResourceRef: string | null;
  readonly runtimeServiceAccountEmail: string | null;
  readonly message: string;
  readonly recordedAt: string;
}

export interface SchoolPaymentProvisioningOperationResult {
  readonly record: SchoolPaymentRuntimeJobRecord;
  readonly idempotentReplay: boolean;
  readonly auditEventId: string;
  readonly orchestratorMode: 'cloud_run_v2' | 'in_memory_dry_run';
  readonly scmeSynchronized: boolean;
}

export interface SchoolPaymentProvisioningWorkloadBoundary {
  readonly serviceName: typeof SCHOOL_INSTANCE_PAYMENT_PROVISIONING_SERVICE_NAME;
  readonly responsibility: string;
  readonly explicitNonResponsibilities: readonly string[];
  readonly separateWorkloads: Readonly<{
    schoolInstancePaymentProvisioning: string;
    schoolPaymentProviderRuntimeJob: string;
    curriculumPaymentProviderProvisioner: string;
    curriculumBillingPayments: string;
    scme: string;
  }>;
}

export const SCHOOL_PAYMENT_PROVISIONING_WORKLOAD_BOUNDARY: SchoolPaymentProvisioningWorkloadBoundary =
  Object.freeze({
    serviceName: SCHOOL_INSTANCE_PAYMENT_PROVISIONING_SERVICE_NAME,
    responsibility:
      'Creates, configures, updates, suspends, resumes, and deprovisions school-specific payment-provider runtime Cloud Run Jobs and maintains their durable lifecycle registry.',
    explicitNonResponsibilities: Object.freeze([
      'Not a payment processor and never executes school payment transactions, refunds, or provider webhooks.',
      'Does not replace or absorb the existing central Curriculum Payment Provider Provisioner Job.',
      'Does not handle Curriculum Server platform billing, subscriptions, or invoices (billing.*).',
      'Does not store, cache, or broker raw PSP API credentials or Google Secret Manager payloads (sole authority of SCME).',
      'Does not accept direct public browser or frontend traffic.'
    ]),
    separateWorkloads: Object.freeze({
      schoolInstancePaymentProvisioning:
        'school-instance-payment-provisioning (Cloud Run Service — school payment runtime Job lifecycle)',
      schoolPaymentProviderRuntimeJob:
        'school-pay-rt-<school-slug> (Per-school Cloud Run Job — authorised school PSP runtime execution)',
      curriculumPaymentProviderProvisioner:
        'curriculum-payment-provider-provisioner (Existing central control-plane provisioning Job)',
      curriculumBillingPayments:
        'curriculum-billing-payments (Platform billing for subscriptions, invoices, and platform charges)',
      scme: 'curriculum-scme (School Credential Management Engine — credentials, access policies, and tenant isolation)'
    })
  });
