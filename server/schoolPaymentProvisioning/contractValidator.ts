/**
 * Strict Contract & Security Boundary Validator for
 * `school-instance-payment-provisioning`.
 *
 * Enforces:
 *  - Mandatory UUIDs, school slug, region, and immutable `@sha256:` image digest.
 *  - Dedicated per-school runtime SA (explicitly rejects `school-payment-prov-runtime`,
 *    `payment-prov-job-runtime`, `billing-payments-runtime`, `scme-runtime`,
 *    `backend-runtime`, `curriculum-ci-deployer`, frontends, and `vertex-express`).
 *  - Rejects any caller-supplied PSP API secrets, webhook keys, or Secret Manager
 *    override fields (SCME is the sole credential authority).
 *  - Rejects any cross-workload contamination with `billing.*` or central provisioner.
 */

import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';
import type {
  LifecycleSchoolPaymentRuntimeJobRequest,
  ProvisionSchoolPaymentRuntimeJobContract,
  UpdateSchoolPaymentRuntimeJobRequest
} from '../../packages/shared-types/src/schoolPaymentProvisioning';
import type { SchoolPaymentRuntimeOperation } from '../../packages/shared-types/src/schoolPaymentRuntime';
import {
  SchoolPaymentIdentityError,
  assertDedicatedSchoolRuntimeServiceAccount
} from '../schoolPaymentRuntime/schoolPaymentIdentityResolver';
import { isSupportedSchoolPaymentProvider } from '../scme/schoolPaymentCredentialCatalog';
import { buildExpectedScmeOwnershipRef } from '../schoolPaymentRuntime/schoolPaymentRuntimeProvisioningService';
import { buildSchoolPaymentPolicyRef } from '../scme/schoolPaymentCredentialService';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SCHOOL_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,36}[a-z0-9]$/;
const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const GCP_REGION_RE = /^[a-z]+-[a-z]+[0-9]+$/;
const IMMUTABLE_RUNTIME_IMAGE_DIGEST_RE =
  /^[a-z0-9-]+-docker\.pkg\.dev\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/[a-z0-9-_]+\/school-payment-provider-runtime@sha256:[0-9a-f]{64}$/;
const CPU_LIMIT_RE = /^(?:1|2|500m|1000m|2000m)$/;
const MEMORY_LIMIT_RE = /^(?:256Mi|512Mi|1024Mi|1Gi|2Gi)$/;

const ALLOWED_RUNTIME_OPERATIONS: ReadonlySet<SchoolPaymentRuntimeOperation> = new Set([
  'verify_transaction',
  'sync_payment_status',
  'retry_failed_payment',
  'verify_settlement',
  'reconcile_transactions',
  'provider_health_check'
]);

/**
 * Fields that MUST NEVER appear anywhere in a provisioning request payload.
 * Raw payment credentials and Secret Manager resource names belong exclusively to SCME.
 */
export const FORBIDDEN_PROVISIONING_SECRET_FIELDS: readonly string[] = Object.freeze([
  'secretKey',
  'publicKey',
  'apiKey',
  'apiSecret',
  'clientSecret',
  'webhookSecret',
  'encryptionKey',
  'privateKey',
  'credentials',
  'credentialMaterial',
  'secretResourceName',
  'secretName',
  'secretVersionRef',
  'secretManagerResourceRef',
  'secretManagerVersionRef',
  'PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY'
]);

export type SchoolPaymentProvisioningServiceErrorCode =
  | 'INVALID_PROVISIONING_CONTRACT'
  | 'SECRET_PAYLOAD_FORBIDDEN'
  | 'FORBIDDEN_RUNTIME_IDENTITY'
  | 'BILLING_GATE_NOT_SATISFIED'
  | 'UNIMPLEMENTED_PROVIDER'
  | 'JOB_NOT_FOUND'
  | 'INVALID_STATE_TRANSITION'
  | 'IDEMPOTENCY_CONFLICT'
  | 'CROSS_TENANT_ACCESS_DENIED'
  | 'ORCHESTRATOR_UNAVAILABLE'
  | 'ORCHESTRATOR_FAILED'
  | 'REGISTRY_UNAVAILABLE'
  | 'PROVISIONER_BOUNDARY_VIOLATION';

export class SchoolPaymentProvisioningServiceError extends Error {
  constructor(
    public readonly code: SchoolPaymentProvisioningServiceErrorCode,
    public readonly httpStatus: number,
    message: string
  ) {
    super(message);
    this.name = 'SchoolPaymentProvisioningServiceError';
  }
}

/**
 * Recursively scans untrusted request bodies to ensure no caller can smuggle
 * raw PSP credentials, webhook keys, or Secret Manager resource references
 * into the provisioning service.
 */
export function assertNoForbiddenSecretFields(payload: unknown, pathPrefix = ''): void {
  if (!payload || typeof payload !== 'object') return;
  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i += 1) {
      assertNoForbiddenSecretFields(payload[i], `${pathPrefix}[${i}]`);
    }
    return;
  }
  const forbiddenLower = new Set(FORBIDDEN_PROVISIONING_SECRET_FIELDS.map(k => k.toLowerCase()));
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (forbiddenLower.has(key.toLowerCase())) {
      throw new SchoolPaymentProvisioningServiceError(
        'SECRET_PAYLOAD_FORBIDDEN',
        400,
        `Forbidden credential or Secret Manager field '${pathPrefix ? `${pathPrefix}.${key}` : key}' is rejected. SCME is the sole authority for school payment credentials.`
      );
    }
    if (value && typeof value === 'object') {
      assertNoForbiddenSecretFields(value, pathPrefix ? `${pathPrefix}.${key}` : key);
    }
  }
}

export function buildCanonicalCloudRunJobName(
  schoolSlug: string,
  providerEnvironment: 'sandbox' | 'live'
): string {
  const cleanSlug = schoolSlug.trim().toLowerCase();
  const suffix = providerEnvironment === 'sandbox' ? '-sbx' : '';
  return `school-pay-rt-${cleanSlug}${suffix}`.slice(0, 63).replace(/-+$/, '');
}

export function buildCanonicalCloudRunJobResourceRef(params: {
  projectId: string;
  region: string;
  cloudRunJobName: string;
}): string {
  return `projects/${params.projectId}/locations/${params.region}/jobs/${params.cloudRunJobName}`;
}

export function validateAllowedProviders(
  providers: readonly SchoolPaymentProvider[] | undefined
): SchoolPaymentProvider[] {
  if (!Array.isArray(providers) || providers.length === 0) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'At least one implemented allowedProvider is required.'
    );
  }
  const unique = Array.from(new Set(providers));
  for (const provider of unique) {
    if (!isSupportedSchoolPaymentProvider(provider)) {
      throw new SchoolPaymentProvisioningServiceError(
        'UNIMPLEMENTED_PROVIDER',
        422,
        `Provider '${String(provider)}' does not have a verified runtime adapter in this repository.`
      );
    }
  }
  return unique;
}

export function validateAllowedOperations(
  operations: readonly SchoolPaymentRuntimeOperation[] | undefined
): SchoolPaymentRuntimeOperation[] {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'At least one allowedOperation is required.'
    );
  }
  const unique = Array.from(new Set(operations));
  for (const op of unique) {
    if (!ALLOWED_RUNTIME_OPERATIONS.has(op)) {
      throw new SchoolPaymentProvisioningServiceError(
        'INVALID_PROVISIONING_CONTRACT',
        400,
        `Unsupported school payment runtime operation '${String(op)}'.`
      );
    }
  }
  return unique;
}

export function validateResourceBounds(input: {
  timeoutSeconds?: number;
  maxRetries?: number;
  cpuLimit?: string;
  memoryLimit?: string;
  batchSize?: number;
}): {
  timeoutSeconds: number;
  maxRetries: number;
  cpuLimit: string;
  memoryLimit: string;
  batchSize: number;
} {
  const timeoutSeconds = input.timeoutSeconds ?? 300;
  const maxRetries = input.maxRetries ?? 2;
  const cpuLimit = input.cpuLimit ?? '1';
  const memoryLimit = input.memoryLimit ?? '512Mi';
  const batchSize = input.batchSize ?? 25;

  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 30 || timeoutSeconds > 900) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'timeoutSeconds must be an integer between 30 and 900.'
    );
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'maxRetries must be an integer between 0 and 5.'
    );
  }
  if (!CPU_LIMIT_RE.test(cpuLimit)) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      `Invalid cpuLimit '${cpuLimit}'. Allowed values: 500m, 1000m, 2000m, 1, 2.`
    );
  }
  if (!MEMORY_LIMIT_RE.test(memoryLimit)) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      `Invalid memoryLimit '${memoryLimit}'. Allowed values: 256Mi, 512Mi, 1024Mi, 1Gi, 2Gi.`
    );
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'batchSize must be an integer between 1 and 100.'
    );
  }

  return { timeoutSeconds, maxRetries, cpuLimit, memoryLimit, batchSize };
}

export function validateRuntimeImageDigest(imageDigest: string): string {
  const clean = String(imageDigest || '').trim();
  if (!IMMUTABLE_RUNTIME_IMAGE_DIGEST_RE.test(clean)) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'runtimeImageDigest must be an immutable Artifact Registry @sha256: digest for school-payment-provider-runtime (mutable tags like :latest are forbidden).'
    );
  }
  return clean;
}

export function validateProvisionJobContract(
  contract: ProvisionSchoolPaymentRuntimeJobContract
): {
  allowedProviders: SchoolPaymentProvider[];
  allowedOperations: SchoolPaymentRuntimeOperation[];
  runtimeImageDigest: string;
  bounds: ReturnType<typeof validateResourceBounds>;
} {
  assertNoForbiddenSecretFields(contract);

  if (!contract || typeof contract !== 'object') {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Provisioning contract payload is required.'
    );
  }
  if (contract.schemaVersion !== 1 || contract.action !== 'provision_job') {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract must declare schemaVersion=1 and action=provision_job.'
    );
  }
  if (!UUID_RE.test(contract.tenantId || '') || !UUID_RE.test(contract.schoolId || '')) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract tenantId and schoolId must be valid UUIDs.'
    );
  }
  if (!contract.schoolInstanceId?.trim() || contract.schoolInstanceId.trim().length > 128) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract schoolInstanceId is required (1..128 chars).'
    );
  }
  if (!SCHOOL_SLUG_RE.test(contract.schoolSlug || '')) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract schoolSlug must be lowercase alphanumeric/hyphenated (3..38 chars).'
    );
  }
  if (!PROJECT_ID_RE.test(contract.projectId || '')) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract projectId must be a valid GCP project ID.'
    );
  }
  if (!GCP_REGION_RE.test(contract.region || '')) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract region must be a valid GCP region (e.g. europe-west1).'
    );
  }
  if (
    contract.deploymentEnvironment !== 'development' &&
    contract.deploymentEnvironment !== 'staging' &&
    contract.deploymentEnvironment !== 'production'
  ) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract deploymentEnvironment must be development, staging, or production.'
    );
  }
  if (contract.providerEnvironment !== 'sandbox' && contract.providerEnvironment !== 'live') {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract providerEnvironment must be sandbox or live.'
    );
  }
  if (
    contract.requestedFeature !== 'school_finance' ||
    contract.requestedCapability !== 'school_payment_provider_management'
  ) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Contract must explicitly target school_finance / school_payment_provider_management.'
    );
  }
  if (!contract.billingGateSatisfied) {
    throw new SchoolPaymentProvisioningServiceError(
      'BILLING_GATE_NOT_SATISFIED',
      402,
      'Provisioning cannot proceed until the school billing/subscription gate is satisfied.'
    );
  }
  if (
    !contract.operationId?.trim() ||
    !contract.idempotencyKey?.trim() ||
    !contract.correlationId?.trim() ||
    !contract.featureVersion?.trim() ||
    !contract.requestedBy?.trim()
  ) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'operationId, idempotencyKey, correlationId, featureVersion, and requestedBy are mandatory.'
    );
  }

  const expectedOwnershipRef = buildExpectedScmeOwnershipRef({
    tenantId: contract.tenantId,
    schoolId: contract.schoolId,
    schoolInstanceId: contract.schoolInstanceId
  });
  if ((contract.scmeOwnershipRef || '').trim().toLowerCase() !== expectedOwnershipRef) {
    throw new SchoolPaymentProvisioningServiceError(
      'CROSS_TENANT_ACCESS_DENIED',
      403,
      `Contract scmeOwnershipRef does not match canonical school scope (${expectedOwnershipRef}).`
    );
  }

  const expectedPolicyRef = buildSchoolPaymentPolicyRef({
    tenantId: contract.tenantId,
    schoolId: contract.schoolId,
    schoolInstanceId: contract.schoolInstanceId
  });
  if ((contract.scmePolicyRef || '').trim().toLowerCase() !== expectedPolicyRef.toLowerCase()) {
    throw new SchoolPaymentProvisioningServiceError(
      'CROSS_TENANT_ACCESS_DENIED',
      403,
      `Contract scmePolicyRef does not match canonical SCME policy ref (${expectedPolicyRef}).`
    );
  }

  try {
    assertDedicatedSchoolRuntimeServiceAccount(contract.runtimeServiceAccountEmail, contract.projectId);
  } catch (err) {
    if (err instanceof SchoolPaymentIdentityError) {
      throw new SchoolPaymentProvisioningServiceError(
        'FORBIDDEN_RUNTIME_IDENTITY',
        403,
        err.message
      );
    }
    throw err;
  }

  const runtimeImageDigest = validateRuntimeImageDigest(contract.runtimeImageDigest);
  const allowedProviders = validateAllowedProviders(contract.allowedProviders);
  const allowedOperations = validateAllowedOperations(contract.allowedOperations);
  const bounds = validateResourceBounds({
    timeoutSeconds: contract.timeoutSeconds,
    maxRetries: contract.maxRetries,
    cpuLimit: contract.cpuLimit,
    memoryLimit: contract.memoryLimit,
    batchSize: contract.batchSize
  });

  return { allowedProviders, allowedOperations, runtimeImageDigest, bounds };
}

export function validateUpdateJobRequest(request: UpdateSchoolPaymentRuntimeJobRequest): void {
  assertNoForbiddenSecretFields(request);
  if (!request || request.schemaVersion !== 1 || request.action !== 'update_job') {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Update request must declare schemaVersion=1 and action=update_job.'
    );
  }
  if (!UUID_RE.test(request.tenantId || '') || !UUID_RE.test(request.schoolId || '')) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Update tenantId and schoolId must be valid UUIDs.'
    );
  }
  if (
    !request.schoolInstanceId?.trim() ||
    !request.operationId?.trim() ||
    !request.idempotencyKey?.trim() ||
    !request.correlationId?.trim() ||
    !request.reason?.trim() ||
    !request.requestedBy?.trim()
  ) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'schoolInstanceId, operationId, idempotencyKey, correlationId, reason, and requestedBy are mandatory.'
    );
  }
  if (request.providerEnvironment !== 'sandbox' && request.providerEnvironment !== 'live') {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'providerEnvironment must be sandbox or live.'
    );
  }
  if (request.runtimeImageDigest !== undefined) {
    validateRuntimeImageDigest(request.runtimeImageDigest);
  }
  if (request.allowedProviders !== undefined) {
    validateAllowedProviders(request.allowedProviders);
  }
  if (request.allowedOperations !== undefined) {
    validateAllowedOperations(request.allowedOperations);
  }
  validateResourceBounds({
    timeoutSeconds: request.timeoutSeconds,
    maxRetries: request.maxRetries,
    cpuLimit: request.cpuLimit,
    memoryLimit: request.memoryLimit,
    batchSize: request.batchSize
  });
}

export function validateLifecycleJobRequest(request: LifecycleSchoolPaymentRuntimeJobRequest): void {
  assertNoForbiddenSecretFields(request);
  if (
    !request ||
    request.schemaVersion !== 1 ||
    (request.action !== 'suspend_job' &&
      request.action !== 'resume_job' &&
      request.action !== 'deprovision_job')
  ) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Lifecycle request must declare schemaVersion=1 and action in (suspend_job, resume_job, deprovision_job).'
    );
  }
  if (!UUID_RE.test(request.tenantId || '') || !UUID_RE.test(request.schoolId || '')) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'Lifecycle tenantId and schoolId must be valid UUIDs.'
    );
  }
  if (
    !request.schoolInstanceId?.trim() ||
    !request.operationId?.trim() ||
    !request.idempotencyKey?.trim() ||
    !request.correlationId?.trim() ||
    !request.reason?.trim() ||
    !request.requestedBy?.trim()
  ) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'schoolInstanceId, operationId, idempotencyKey, correlationId, reason, and requestedBy are mandatory.'
    );
  }
  if (request.providerEnvironment !== 'sandbox' && request.providerEnvironment !== 'live') {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      'providerEnvironment must be sandbox or live.'
    );
  }
}
