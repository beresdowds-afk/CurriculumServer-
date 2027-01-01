/**
 * Canonical Shared Types for F21 — Staff Salaries, Allowances & Payments Management
 * Feature Code: F21 | Canonical Feature ID: staff_payroll_management
 */

export const F21_FEATURE_CODE = 'F21' as const;
export const F21_CANONICAL_FEATURE_ID = 'staff_payroll_management' as const;
export const F21_TEMPLATE_ID = 'staff-payroll-v1' as const;
export const F21_TEMPLATE_VERSION = '1.0.0' as const;

export type PayrollGovernanceMode =
  | 'bursar_proprietor'
  | 'bursar_principal'
  | 'principal_only';

export type PayrollFinalizingAuthorityRole = 'proprietor' | 'principal';

export type PayrollFeatureLifecycleStatus =
  | 'active'
  | 'deactivated'
  | 'deprovisioned_retained';

export type PayrollPayFrequency =
  | 'monthly'
  | 'biweekly'
  | 'weekly'
  | 'termly'
  | 'custom';

export type PayrollStaffCategory =
  | 'teaching'
  | 'non_teaching'
  | 'leadership'
  | 'contract'
  | 'support';

export type PayrollEmploymentStatus =
  | 'active'
  | 'newly_appointed'
  | 'suspended'
  | 'inactive'
  | 'terminated';

export type PayrollCompensationType = 'salaried' | 'contractual' | 'stipend';

export type PayrollAllowanceCategoryKind =
  | 'housing'
  | 'transport'
  | 'responsibility'
  | 'teaching'
  | 'special_duty'
  | 'overtime'
  | 'bonus'
  | 'performance'
  | 'custom';

export type PayrollDeductionKind =
  | 'statutory_tax'
  | 'statutory_pension_employee'
  | 'statutory_pension_employer'
  | 'statutory_other'
  | 'voluntary'
  | 'loan_repayment'
  | 'salary_advance'
  | 'approved_adjustment';

export type PayrollBatchStatus =
  | 'DRAFT'
  | 'CALCULATED'
  | 'REVIEWED'
  | 'SUBMITTED'
  | 'AWAITING_FINAL_AUTHORIZATION'
  | 'APPROVED'
  | 'REJECTED'
  | 'FINALIZED'
  | 'PAYMENT_AUTHORIZED'
  | 'PAYMENT_INITIATED'
  | 'PROCESSING'
  | 'PAID'
  | 'PARTIALLY_PAID'
  | 'FAILED'
  | 'RECONCILIATION_REQUIRED';

export type PayrollPspProviderCode = 'paystack' | 'flutterwave' | 'opay' | 'interswitch';

export type PayrollDisbursementMode = 'bulk' | 'individual';

export type PayrollPaymentInstructionStatus =
  | 'prepared'
  | 'authorized'
  | 'submitted'
  | 'processing'
  | 'paid'
  | 'failed'
  | 'reversed'
  | 'pending_verification'
  | 'reconciliation_required';

export type PayrollReconciliationStatus =
  | 'matched_paid'
  | 'confirmed_failed'
  | 'still_processing'
  | 'amount_mismatch'
  | 'discrepancy_manual_review';

export type PayrollF20AccountingEventType =
  | 'payroll_accrual'
  | 'salary_disbursement'
  | 'payroll_reversal';

export type PayrollF20AccountingEventStatus =
  | 'pending'
  | 'posted'
  | 'failed_retryable'
  | 'f20_unavailable';

export interface PayeTaxBand {
  readonly annualUpperBoundMinor: number | null; // null = remainder above previous band
  readonly rateBps: number; // e.g., 700 = 7%, 2400 = 24%
}

export interface PayeRuleConfig {
  readonly jurisdiction: string;
  readonly consolidatedReliefFixedMinor: number; // e.g. NGN 200,000/yr = 20_000_000 kobo
  readonly consolidatedReliefGrossPercentBps: number; // e.g. 2000 = 20%
  readonly minimumTaxRateBps: number; // e.g. 100 = 1% of gross
  readonly bands: readonly PayeTaxBand[];
}

export interface PayrollGovernanceConfigRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly featureStatus: PayrollFeatureLifecycleStatus;
  readonly governanceMode: PayrollGovernanceMode;
  readonly finalizingAuthorityRole: PayrollFinalizingAuthorityRole;
  readonly bursarRequired: boolean;
  readonly defaultPspProvider: PayrollPspProviderCode | null;
  readonly currencyCode: string;
  readonly defaultPayFrequency: PayrollPayFrequency;
  readonly taxJurisdiction: string;
  readonly payeEnabled: boolean;
  readonly payeRules: PayeRuleConfig;
  readonly pensionEnabled: boolean;
  readonly pensionEmployeeRateBps: number;
  readonly pensionEmployerRateBps: number;
  readonly f20AutoPostEnabled: boolean;
  readonly retentionPolicyYears: number;
  readonly updatedBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PayrollSalaryGradeRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly code: string;
  readonly name: string;
  readonly staffCategory: PayrollStaffCategory;
  readonly minBasicMinor: number;
  readonly maxBasicMinor: number;
  readonly defaultBasicMinor: number;
  readonly currencyCode: string;
  readonly active: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PayrollEmployeeProfileRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly hrEmployeeId: string;
  readonly userId: string | null;
  readonly csuid: string | null;
  readonly staffNumber: string;
  readonly displayName: string;
  readonly staffCategory: PayrollStaffCategory;
  readonly employmentStatus: PayrollEmploymentStatus;
  readonly payrollEligible: boolean;
  readonly salaryGradeId: string | null;
  readonly compensationType: PayrollCompensationType;
  readonly basicSalaryMinor: number;
  readonly payFrequency: PayrollPayFrequency;
  readonly effectiveFrom: string;
  readonly payeExempt: boolean;
  readonly pensionEnrolled: boolean;
  readonly pensionPin: string | null;
  readonly taxIdNumber: string | null;
  readonly bankCode: string | null;
  readonly bankName: string | null;
  readonly accountName: string | null;
  readonly accountNumberMasked: string | null;
  readonly pspRecipientRefs: Record<string, string>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PayrollSalaryHistoryRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly employeeProfileId: string;
  readonly previousBasicMinor: number;
  readonly newBasicMinor: number;
  readonly changeType:
    | 'initial'
    | 'increment'
    | 'adjustment'
    | 'grade_change'
    | 'retroactive_adjustment'
    | 'contract_renewal';
  readonly effectiveDate: string;
  readonly retroactiveAdjustmentMinor: number;
  readonly reason: string;
  readonly changedBy: string;
  readonly changedAt: string;
}

export interface PayrollAllowanceRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly employeeProfileId: string;
  readonly categoryCode: string;
  readonly categoryKind: PayrollAllowanceCategoryKind;
  readonly label: string;
  readonly recurrence: 'recurring' | 'one_time';
  readonly calculationMode: 'fixed' | 'percentage_of_basic';
  readonly amountMinor: number;
  readonly percentageBps: number;
  readonly taxable: boolean;
  readonly pensionable: boolean;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly appliesToPeriod: string | null;
  readonly active: boolean;
  readonly authorizedBy: string | null;
  readonly createdAt: string;
}

export interface PayrollDeductionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly employeeProfileId: string;
  readonly categoryCode: string;
  readonly label: string;
  readonly deductionKind: PayrollDeductionKind;
  readonly borneBy: 'employee' | 'employer';
  readonly recurrence: 'recurring' | 'one_time';
  readonly calculationMode: 'fixed' | 'percentage_of_basic' | 'percentage_of_gross';
  readonly amountMinor: number;
  readonly percentageBps: number;
  readonly remainingBalanceMinor: number | null;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly appliesToPeriod: string | null;
  readonly active: boolean;
  readonly approvedBy: string | null;
  readonly createdAt: string;
}

export interface PayrollBreakdownItem {
  readonly code: string;
  readonly label: string;
  readonly kind: string;
  readonly amountMinor: number;
  readonly borneBy?: 'employee' | 'employer';
  readonly taxable?: boolean;
}

export interface PayrollValidationWarning {
  readonly code: string;
  readonly severity: 'warning' | 'blocking';
  readonly employeeProfileId?: string;
  readonly message: string;
}

export interface PayrollLineItemRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly payrollBatchId: string;
  readonly employeeProfileId: string;
  readonly hrEmployeeId: string;
  readonly csuid: string | null;
  readonly staffNumber: string;
  readonly employeeName: string;
  readonly staffCategory: PayrollStaffCategory;
  readonly employmentStatusSnapshot: PayrollEmploymentStatus;
  readonly basicSalaryMinor: number;
  readonly allowancesTotalMinor: number;
  readonly additionalEarningsMinor: number;
  readonly grossPayMinor: number;
  readonly payeTaxMinor: number;
  readonly pensionEmployeeMinor: number;
  readonly pensionEmployerMinor: number;
  readonly otherEmployeeDeductionsMinor: number;
  readonly totalEmployeeDeductionsMinor: number;
  readonly totalEmployerContributionsMinor: number;
  readonly netPayMinor: number;
  readonly allowancesBreakdown: readonly PayrollBreakdownItem[];
  readonly deductionsBreakdown: readonly PayrollBreakdownItem[];
  readonly validationWarnings: readonly PayrollValidationWarning[];
  readonly bankCodeSnapshot: string | null;
  readonly bankNameSnapshot: string | null;
  readonly accountNameSnapshot: string | null;
  readonly accountNumberMaskedSnapshot: string | null;
}

export interface PayrollBatchRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly periodCode: string;
  readonly batchNumber: string;
  readonly title: string;
  readonly currencyCode: string;
  readonly governanceModeSnapshot: PayrollGovernanceMode;
  readonly finalizingAuthorityRoleSnapshot: PayrollFinalizingAuthorityRole;
  readonly status: PayrollBatchStatus;
  readonly isSupplementary: boolean;
  readonly adjustsBatchId: string | null;
  readonly selectedPspProvider: PayrollPspProviderCode | null;
  readonly employeeCount: number;
  readonly totalBasicMinor: number;
  readonly totalAllowancesMinor: number;
  readonly totalGrossMinor: number;
  readonly totalEmployeeDeductionsMinor: number;
  readonly totalEmployerContributionsMinor: number;
  readonly totalNetMinor: number;
  readonly validationWarnings: readonly PayrollValidationWarning[];
  readonly preparedBy: string;
  readonly preparedByRole: string;
  readonly reviewedBy: string | null;
  readonly reviewedAt: string | null;
  readonly submittedBy: string | null;
  readonly submittedAt: string | null;
  readonly approvedBy: string | null;
  readonly approvedAt: string | null;
  readonly finalizedBy: string | null;
  readonly finalizedByRole: string | null;
  readonly finalizedAt: string | null;
  readonly sameActorFinalized: boolean;
  readonly paymentAuthorizedBy: string | null;
  readonly paymentAuthorizedByRole: string | null;
  readonly paymentAuthorizedAt: string | null;
  readonly paymentInitiatedBy: string | null;
  readonly paymentInitiatedAt: string | null;
  readonly rejectionReason: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lineItems?: readonly PayrollLineItemRecord[];
}

export interface PayrollApprovalRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly payrollBatchId: string;
  readonly action:
    | 'calculated'
    | 'reviewed'
    | 'submitted'
    | 'approved'
    | 'rejected'
    | 'finalized'
    | 'payment_authorized'
    | 'payment_initiated';
  readonly actorUserId: string;
  readonly actorRole: string;
  readonly governanceMode: PayrollGovernanceMode;
  readonly sameActorFinalized: boolean;
  readonly reason: string | null;
  readonly createdAt: string;
}

export interface EligibleSchoolPspProvider {
  readonly providerCode: PayrollPspProviderCode;
  readonly displayName: string;
  readonly credentialStatus: 'active' | 'inactive' | 'unverified' | 'revoked';
  readonly runtimeProvisioned: boolean;
  readonly disbursementSupported: boolean;
  readonly supportsBulkTransfer: boolean;
  readonly supportsSingleTransfer: boolean;
  readonly supportsTransferVerification: boolean;
  readonly environment: 'sandbox' | 'production' | 'unknown';
  readonly eligibleForPayrollDisbursement: boolean;
  readonly ineligibilityReason: string | null;
}

export interface PayrollPaymentInstructionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly payrollBatchId: string;
  readonly payrollLineItemId: string;
  readonly employeeProfileId: string;
  readonly employeeName?: string;
  readonly idempotencyKey: string;
  readonly pspProvider: PayrollPspProviderCode;
  readonly disbursementMode: PayrollDisbursementMode;
  readonly amountMinor: number;
  readonly currencyCode: string;
  readonly status: PayrollPaymentInstructionStatus;
  readonly providerReference: string | null;
  readonly providerTransferCode: string | null;
  readonly providerStatusRaw: string | null;
  readonly providerVerified: boolean;
  readonly verificationCheckedAt: string | null;
  readonly attemptCount: number;
  readonly parentInstructionId: string | null;
  readonly authorizedBy: string | null;
  readonly initiatedBy: string | null;
  readonly initiatedAt: string | null;
  readonly settledAt: string | null;
  readonly failureCode: string | null;
  readonly failureReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PayrollPaymentReconciliationRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly payrollBatchId: string;
  readonly paymentInstructionId: string;
  readonly pspProvider: PayrollPspProviderCode;
  readonly expectedAmountMinor: number;
  readonly verifiedProviderAmountMinor: number | null;
  readonly providerReference: string | null;
  readonly providerStatus: string;
  readonly reconciliationStatus: PayrollReconciliationStatus;
  readonly notes: string | null;
  readonly reconciledBy: string;
  readonly reconciledAt: string;
}

export interface PayrollPayslipRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolName?: string;
  readonly payrollBatchId: string;
  readonly payrollLineItemId: string;
  readonly employeeProfileId: string;
  readonly hrEmployeeId: string;
  readonly csuid: string | null;
  readonly userId: string | null;
  readonly periodCode: string;
  readonly payslipNumber: string;
  readonly currencyCode: string;
  readonly basicSalaryMinor: number;
  readonly allowancesTotalMinor: number;
  readonly additionalEarningsMinor: number;
  readonly grossPayMinor: number;
  readonly totalEmployeeDeductionsMinor: number;
  readonly totalEmployerContributionsMinor: number;
  readonly netPayMinor: number;
  readonly allowancesBreakdown: readonly PayrollBreakdownItem[];
  readonly deductionsBreakdown: readonly PayrollBreakdownItem[];
  readonly paymentStatus:
    | 'pending'
    | 'authorized'
    | 'processing'
    | 'paid'
    | 'failed'
    | 'pending_verification'
    | 'reconciliation_required';
  readonly verifiedPaymentReference: string | null;
  readonly paidAt: string | null;
  readonly issuedAt: string;
}

export interface PayrollF20AccountingEventRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly payrollBatchId: string;
  readonly eventType: PayrollF20AccountingEventType;
  readonly idempotencyKey: string;
  readonly amountMinor: number;
  readonly currencyCode: string;
  readonly status: PayrollF20AccountingEventStatus;
  readonly f20JournalEntryId: string | null;
  readonly retryCount: number;
  readonly lastError: string | null;
  readonly postedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PayrollAuditEventRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly actorUserId: string | null;
  readonly actorRole: string | null;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly details: Record<string, unknown>;
  readonly createdAt: string;
}

export interface PayrollReadinessStatus {
  readonly featureCode: typeof F21_FEATURE_CODE;
  readonly canonicalFeatureId: typeof F21_CANONICAL_FEATURE_ID;
  readonly featureStatus: PayrollFeatureLifecycleStatus;
  readonly governanceMode: PayrollGovernanceMode;
  readonly finalizingAuthorityRole: PayrollFinalizingAuthorityRole;
  readonly hrIntegration: {
    readonly available: boolean;
    readonly status: 'connected' | 'unavailable_manual_fallback_limited';
    readonly message: string;
  };
  readonly f20FinanceIntegration: {
    readonly available: boolean;
    readonly status: 'connected' | 'unavailable_outbox_preserved';
    readonly pendingEventsCount: number;
    readonly message: string;
  };
  readonly pspDisbursement: {
    readonly eligibleProviders: readonly EligibleSchoolPspProvider[];
    readonly defaultPspProvider: PayrollPspProviderCode | null;
    readonly canExecuteDisbursements: boolean;
    readonly message: string;
  };
}
