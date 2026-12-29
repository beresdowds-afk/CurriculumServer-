import type { SchoolPaymentProvider } from './apiContracts';
import type { PaymentProviderEnvironment } from './schoolPaymentCredentials';

/**
 * Logical workload identifier for the reusable per-school payment provider
 * runtime job.
 *
 * IMPORTANT: Each deployed school instance MUST run under its own dedicated
 * Google Cloud service account implementing this logical role. A single shared
 * runtime service account MUST NOT be reused across unrelated school instances.
 */
export const SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD =
  'school-payment-provider-runtime' as const;

export type SchoolPaymentRuntimeOperation =
  | 'verify_transaction'
  | 'sync_payment_status'
  | 'retry_failed_payment'
  | 'verify_settlement'
  | 'reconcile_transactions'
  | 'provider_health_check';

export type SchoolPaymentRuntimeErrorClassification =
  | 'retryable'
  | 'non_retryable'
  | 'ambiguous_provider_timeout';

export type SchoolPaymentRuntimeErrorCode =
  | 'INVALID_RUNTIME_REQUEST'
  | 'PROVISIONER_SIGNING_KEY_FORBIDDEN'
  | 'INVALID_RUNTIME_IDENTITY'
  | 'FORBIDDEN_SHARED_RUNTIME_IDENTITY'
  | 'CROSS_SCHOOL_IDENTITY_BINDING'
  | 'EXECUTION_AUTHORIZATION_INVALID'
  | 'EXECUTION_AUTHORIZATION_EXPIRED'
  | 'CROSS_TENANT_SECRET_REFERENCE'
  | 'INVALID_SECRET_REFERENCE'
  | 'INTAKE_SECRET_FORBIDDEN'
  | 'MISSING_PROVIDER_CREDENTIALS'
  | 'INVALID_PROVIDER_CREDENTIALS'
  | 'CROSS_SCHOOL_TRANSACTION_DENIED'
  | 'TRANSACTION_NOT_FOUND'
  | 'IDEMPOTENCY_KEY_CONFLICT'
  | 'CONCURRENT_EXECUTION_CONFLICT'
  | 'UNSUPPORTED_PROVIDER_OPERATION'
  | 'PROVIDER_ENDPOINT_NOT_ALLOWED'
  | 'PROVIDER_REQUEST_TIMEOUT'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_RATE_LIMITED'
  | 'PROVIDER_REJECTED'
  | 'RETRY_ABORTED_ALREADY_SETTLED'
  | 'RETRY_ABORTED_STILL_PENDING'
  | 'BATCH_SIZE_OUT_OF_RANGE'
  | 'RUNTIME_STORE_NOT_CONFIGURED'
  | 'SCME_CREDENTIAL_ACCESS_DENIED';

export interface SchoolPaymentRuntimeRetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
}

export interface SchoolPaymentRuntimeIdentityDescriptor {
  logicalWorkload: typeof SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD;
  serviceAccountEmail: string;
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  projectId: string;
}

export interface SchoolPaymentRuntimeExecutionContext {
  correlationId: string;
  triggeredBy: string;
  executionAttempt: number;
  logicalWorkload: typeof SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD;
  runtimeServiceAccountEmail: string;
  projectId: string;
  authorizationId: string;
  authorizedAt: string;
  expiresAt: string;
}

export interface SchoolPaymentRuntimeRequest {
  schemaVersion: 1;
  operationId: string;
  idempotencyKey: string;
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  provider: SchoolPaymentProvider;
  environment?: PaymentProviderEnvironment;
  operation: SchoolPaymentRuntimeOperation;
  credentialSecretVersion: string;
  credentialId?: string;
  scmeWorkloadAssertion?: string;
  paymentReference?: string;
  providerTransactionId?: string;
  expectedAmountMinor?: number;
  currency?: string;
  settlementId?: string;
  reconciliationCursor?: string;
  batchSize?: number;
  timeoutMs?: number;
  retryPolicy?: Partial<SchoolPaymentRuntimeRetryPolicy>;
  executionContext: SchoolPaymentRuntimeExecutionContext;
}

export type SchoolPaymentTransactionStatus =
  | 'pending'
  | 'settled'
  | 'failed'
  | 'reversed'
  | 'disputed';

export interface SchoolPaymentRuntimeTransactionSnapshot {
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  transactionId: string;
  paymentReference: string;
  provider: SchoolPaymentProvider;
  providerTransactionId?: string;
  expectedAmountMinor: number;
  currency: string;
  status: SchoolPaymentTransactionStatus;
  settlementId?: string;
  providerStatus?: string;
  reconciledAt?: string;
  updatedAt: string;
  attemptCount: number;
}

export interface SchoolPaymentProviderVerificationResult {
  reference: string;
  providerTransactionId: string;
  amountMinor: number;
  currency: string;
  status: 'settled' | 'failed' | 'pending';
  providerStatus: string;
  settlementId?: string;
  verifiedAt: string;
}

export interface SchoolPaymentProviderSettlementResult {
  settlementId: string;
  reference?: string;
  amountMinor?: number;
  currency?: string;
  status: 'settled' | 'pending' | 'failed';
  providerStatus: string;
  verifiedAt: string;
}

export interface SchoolPaymentProviderHealthResult {
  provider: SchoolPaymentProvider;
  healthy: boolean;
  checkedAt: string;
  providerStatus: string;
}

export interface SchoolPaymentRuntimeReconciliationItem {
  transactionId: string;
  paymentReference: string;
  previousStatus: SchoolPaymentTransactionStatus;
  verifiedStatus: 'settled' | 'failed' | 'pending' | 'error';
  matched: boolean;
  amountMatched?: boolean;
  currencyMatched?: boolean;
  providerStatus?: string;
  errorCode?: string;
}

export interface SchoolPaymentRuntimeReconciliationSummary {
  batchSize: number;
  processedCount: number;
  matchedCount: number;
  updatedCount: number;
  mismatchedCount: number;
  errorCount: number;
  nextCursor: string | null;
  completed: boolean;
  items: SchoolPaymentRuntimeReconciliationItem[];
}

export interface SchoolPaymentRuntimeAuditEvent {
  auditId: string;
  operationId: string;
  idempotencyKey: string;
  correlationId: string;
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  logicalWorkload: typeof SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD;
  runtimeServiceAccountEmail: string;
  provider: SchoolPaymentProvider;
  operation: SchoolPaymentRuntimeOperation;
  status: 'completed' | 'idempotent_replay' | 'failed' | 'partial';
  errorCode?: SchoolPaymentRuntimeErrorCode;
  errorClassification?: SchoolPaymentRuntimeErrorClassification;
  attempts: number;
  durationMs: number;
  secretVersionRef?: string;
  paymentReference?: string;
  message: string;
  recordedAt: string;
}

export interface SchoolPaymentRuntimeResult {
  schemaVersion: 1;
  status: 'completed' | 'idempotent_replay' | 'partial';
  operationId: string;
  idempotencyKey: string;
  correlationId: string;
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  logicalWorkload: typeof SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD;
  runtimeServiceAccountEmail: string;
  provider: SchoolPaymentProvider;
  operation: SchoolPaymentRuntimeOperation;
  attempts: number;
  verifiedBeforeRetry: boolean;
  secretVersionRef: string;
  verification?: SchoolPaymentProviderVerificationResult;
  settlement?: SchoolPaymentProviderSettlementResult;
  health?: SchoolPaymentProviderHealthResult;
  reconciliation?: SchoolPaymentRuntimeReconciliationSummary;
  completedAt: string;
}
