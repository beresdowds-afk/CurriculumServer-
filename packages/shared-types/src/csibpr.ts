/**
 * Curriculum Server School Instance Billing & Payments Runtime (CSIBPR)
 * Canonical Shared Types, API Contracts & Provider Capability Declarations
 *
 * Architectural Rule:
 *   ONE SCHOOL INSTANCE = ONE DEDICATED CLOUD RUN SERVICE (`csibpr-<school-slug>`).
 *   One reusable, versioned application image deployed independently per school
 *   instance under its own dedicated runtime service account.
 *
 * Strict Ownership Boundaries:
 *   - F3 (`cf_hr`): Staff master records & employee identity
 *   - F20 (`school_finance`): Broader school finance & authoritative general ledger
 *   - F21 (`staff_payroll_management`): Payments, Billing & Staff Payroll workflows
 *   - Curriculum Payment Provider Provisioner / SCME: Provider onboarding & secrets
 *   - CSIBPR: Dedicated school-instance billing, payment collection, verification,
 *     disbursement (where supported), webhook ingestion & reconciliation execution
 *   - Curriculum Billing Payments (`billing.*`): Platform SaaS subscriptions (STRICTLY SEPARATE)
 */

export const CSIBPR_LOGICAL_WORKLOAD = 'school-instance-billing-payments-runtime' as const;
export const CSIBPR_API_PREFIX = '/api/v1/csibpr' as const;
export const CSIBPR_CONTRACT_VERSION = '1.0.0' as const;

export type CsibprProviderCode =
  | 'paystack'
  | 'flutterwave'
  | 'stripe'
  | 'opay'
  | 'interswitch'
  | 'bank_transfer';

export const CSIBPR_SUPPORTED_PROVIDER_CODES: readonly CsibprProviderCode[] = [
  'paystack',
  'flutterwave',
  'stripe',
  'opay',
  'interswitch',
  'bank_transfer'
] as const;

export interface CsibprProviderCapabilities {
  readonly providerCode: CsibprProviderCode;
  readonly displayName: string;
  readonly supportsCheckoutCollection: boolean;
  readonly supportsTransactionVerification: boolean;
  readonly supportsWebhookVerification: boolean;
  readonly supportsRefunds: boolean;
  readonly supportsSingleDisbursement: boolean;
  readonly supportsBulkDisbursement: boolean;
  readonly supportsSettlementReconciliation: boolean;
  readonly supportedCurrencies: readonly string[];
  readonly capabilityNote: string;
}

export interface CsibprSchoolInstanceIdentity {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly schoolSlug: string;
  readonly projectId: string;
  readonly region: string;
  readonly runtimeServiceAccountEmail: string;
  readonly databaseArchitecture: 'central_supabase_rls' | 'standalone_cloud_sql';
  readonly providerEnvironment: 'sandbox' | 'live';
}

export interface CsibprAuthorizedProviderRecord {
  readonly providerCode: CsibprProviderCode;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly isPrimary: boolean;
  readonly fallbackPriority: number; // 1 = first fallback, lower runs first
  readonly credentialStatus: 'active' | 'inactive' | 'unverified' | 'revoked';
  readonly secretVersionRef: string | null;
  readonly webhookEndpointPath: string;
  readonly capabilities: CsibprProviderCapabilities;
}

export type CsibprInvoiceStatus =
  | 'draft'
  | 'issued'
  | 'partially_paid'
  | 'paid'
  | 'overdue'
  | 'voided'
  | 'refunded';

export type CsibprBillingCategory =
  | 'tuition_fee'
  | 'school_service'
  | 'examination_fee'
  | 'boarding_fee'
  | 'transport_fee'
  | 'library_fee'
  | 'pta_levy'
  | 'other_school_billing';

export interface CsibprInvoiceLineItem {
  readonly id: string;
  readonly description: string;
  readonly category: CsibprBillingCategory;
  readonly quantity: number;
  readonly unitAmountMinor: number;
  readonly totalAmountMinor: number;
}

export interface CsibprSchoolInvoice {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly invoiceNumber: string;
  readonly payerType: 'student' | 'parent_guardian' | 'sponsor' | 'staff' | 'external';
  readonly payerReferenceId: string;
  readonly payerName: string;
  readonly payerEmail: string | null;
  readonly academicSession: string | null;
  readonly academicTerm: string | null;
  readonly currency: string;
  readonly subtotalMinor: number;
  readonly discountMinor: number;
  readonly totalAmountMinor: number;
  readonly amountPaidMinor: number;
  readonly balanceDueMinor: number;
  readonly status: CsibprInvoiceStatus;
  readonly dueDate: string;
  readonly lineItems: readonly CsibprInvoiceLineItem[];
  readonly f20JournalEntryId: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type CsibprPaymentTransactionStatus =
  | 'initialized'
  | 'pending'
  | 'pending_verification'
  | 'succeeded'
  | 'failed'
  | 'reversed'
  | 'refunded'
  | 'partially_refunded'
  | 'disputed';

export type CsibprTransactionDirection = 'collection' | 'disbursement' | 'refund';

export interface CsibprPaymentTransaction {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly invoiceId: string | null;
  readonly payrollBatchId: string | null;
  readonly payrollLineItemId: string | null;
  readonly direction: CsibprTransactionDirection;
  readonly providerCode: CsibprProviderCode;
  readonly idempotencyKey: string;
  readonly transactionReference: string;
  readonly providerTransactionId: string | null;
  readonly amountMinor: number;
  readonly providerFeeMinor: number;
  readonly refundedAmountMinor: number;
  readonly currency: string;
  readonly status: CsibprPaymentTransactionStatus;
  readonly checkoutUrl: string | null;
  readonly payerEmail: string | null;
  readonly narration: string;
  readonly providerVerified: boolean;
  readonly providerStatusRaw: string | null;
  readonly verifiedAt: string | null;
  readonly f20JournalEntryId: string | null;
  readonly failureCode: string | null;
  readonly failureReason: string | null;
  readonly initiatedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CsibprWebhookEventRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly providerCode: CsibprProviderCode;
  readonly providerEventId: string;
  readonly eventType: string;
  readonly transactionReference: string | null;
  readonly signatureVerified: boolean;
  readonly processingStatus: 'processed' | 'duplicate_ignored' | 'rejected_signature' | 'failed_verification';
  readonly verificationOutcome: string | null;
  readonly payloadHashSha256: string;
  readonly receivedAt: string;
  readonly processedAt: string | null;
}

export type CsibprReconciliationDiscrepancyType =
  | 'none'
  | 'status_mismatch'
  | 'amount_mismatch'
  | 'currency_mismatch'
  | 'missing_at_provider'
  | 'unverified_pending';

export interface CsibprReconciliationEntry {
  readonly id: string;
  readonly runId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly transactionId: string;
  readonly transactionReference: string;
  readonly providerCode: CsibprProviderCode;
  readonly internalStatus: CsibprPaymentTransactionStatus;
  readonly providerStatus: string;
  readonly internalAmountMinor: number;
  readonly providerAmountMinor: number | null;
  readonly discrepancyType: CsibprReconciliationDiscrepancyType;
  readonly resolutionAction: 'matched' | 'auto_updated_from_provider' | 'flagged_for_bursar_review' | 'failed_closed';
  readonly notes: string;
  readonly reconciledAt: string;
}

export interface CsibprReconciliationRunSummary {
  readonly runId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly providerCode: CsibprProviderCode | 'all';
  readonly checkedCount: number;
  readonly matchedCount: number;
  readonly autoUpdatedCount: number;
  readonly discrepancyCount: number;
  readonly entries: readonly CsibprReconciliationEntry[];
  readonly executedBy: string;
  readonly executedAt: string;
}

export type CsibprF20OutboxStatus =
  | 'pending'
  | 'posted'
  | 'f20_unavailable'
  | 'failed_retryable';

export interface CsibprF20AccountingOutboxEvent {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly eventType: 'invoice_issued' | 'payment_settled' | 'payment_refunded' | 'payment_reversed';
  readonly idempotencyKey: string;
  readonly sourceReferenceId: string;
  readonly payloadJson: Record<string, unknown>;
  readonly status: CsibprF20OutboxStatus;
  readonly f20JournalEntryId: string | null;
  readonly attemptCount: number;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CsibprAuditEvent {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly actorUserId: string;
  readonly actorRole: string;
  readonly action: string;
  readonly targetType: 'invoice' | 'transaction' | 'webhook' | 'reconciliation' | 'refund' | 'provider' | 'runtime';
  readonly targetId: string;
  readonly outcome: 'allowed' | 'denied' | 'failed';
  readonly correlationId: string;
  readonly details: Record<string, unknown>;
  readonly recordedAt: string;
}

export interface CsibprRuntimeReadinessReport {
  readonly service: typeof CSIBPR_LOGICAL_WORKLOAD;
  readonly contractVersion: typeof CSIBPR_CONTRACT_VERSION;
  readonly ready: boolean;
  readonly identityLocked: boolean;
  readonly schoolInstance: {
    readonly tenantId: string;
    readonly schoolId: string;
    readonly schoolInstanceId: string;
    readonly schoolSlug: string;
    readonly runtimeServiceAccountEmail: string;
    readonly databaseArchitecture: 'central_supabase_rls' | 'standalone_cloud_sql';
    readonly providerEnvironment: 'sandbox' | 'live';
  };
  readonly checks: {
    readonly boundaryClean: boolean;
    readonly identityVerified: boolean;
    readonly databaseReachable: boolean;
    readonly providerRegistryLoaded: boolean;
    readonly f20AccountingBridgeConfigured: boolean;
  };
  readonly authorizedProviders: readonly CsibprAuthorizedProviderRecord[];
  readonly blockingReasons: readonly string[];
  readonly checkedAt: string;
}

export interface CsibprBillingSummaryReport {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly currency: string;
  readonly totalInvoicedMinor: number;
  readonly totalCollectedMinor: number;
  readonly totalOutstandingMinor: number;
  readonly totalRefundedMinor: number;
  readonly totalDisbursedMinor: number;
  readonly invoiceCountByStatus: Record<CsibprInvoiceStatus, number>;
  readonly transactionCountByStatus: Record<CsibprPaymentTransactionStatus, number>;
  readonly pendingF20OutboxCount: number;
  readonly unresolvedDiscrepancyCount: number;
  readonly generatedAt: string;
}
