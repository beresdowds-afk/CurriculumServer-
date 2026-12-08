/**
 * Authoritative Shared Commercial Model, Software Acquisition, Hybrid Billing,
 * Tax Policy, Usage Metering & Administrable Price Book Contracts.
 */

export type CanonicalSuiteId =
  | 'administration'
  | 'teaching'
  | 'assessment'
  | 'accounts_billing'
  | 'logistics_support';

export type SoftwareAcquisitionModel =
  | 'one_time_purchase'
  | 'lease_to_own'
  | 'subscription';

export type SubscriptionPaymentSchedule =
  | 'annual_upfront'
  | 'three_academic_terms'
  | 'monthly_instalments_4_per_term';

export type PriceBookItemCategory =
  | 'software_acquisition'
  | 'lease_to_own'
  | 'application_suite'
  | 'optional_feature'
  | 'metered_consumption'
  | 'communication_service'
  | 'domain_service'
  | 'vehicle_tracking'
  | 'infrastructure_hosting'
  | 'professional_service'
  | 'student_capacity_tier';

export type PriceApprovalStatus =
  | 'DRAFT — PENDING FINANCE SIGN-OFF'
  | 'APPROVED'
  | 'PUBLISHED'
  | 'ARCHIVED';

export type BillingModelKind =
  | 'subscription'
  | 'one_time'
  | 'lease_to_own'
  | 'metered'
  | 'fixed_recurring'
  | 'hybrid'
  | 'prepaid_wallet'
  | 'annual_renewal';

export type BillingFrequencyKind =
  | 'one_time'
  | 'annual'
  | 'three_terms'
  | 'monthly_instalment_4_per_term'
  | 'monthly'
  | 'per_unit'
  | 'per_vehicle_month'
  | 'per_device_month'
  | 'annual_renewal'
  | 'custom_contract';

export type TaxTreatmentKind =
  | 'taxable_standard'
  | 'exempt'
  | 'zero_rated';

export type ProductionReadinessStatus =
  | 'production_ready'
  | 'beta_gated'
  | 'requires_hardware_setup'
  | 'coming_soon_blocked';

export type PriceBookVersionStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'published'
  | 'archived';

export interface PriceBookItem {
  id: string;
  serviceId: string;
  itemCategory: PriceBookItemCategory;
  canonicalSuiteId?: CanonicalSuiteId;
  canonicalFeatureId?: string;
  parentSuiteId?: CanonicalSuiteId;
  displayName: string;
  description: string;
  currency: string;
  billingModel: BillingModelKind;
  billingUnit: string;
  billingFrequency: BillingFrequencyKind;
  /** Primary price in NGN major units (or minor via * 100 on wire/DB). */
  amountNgn: number;
  firstSuiteMinNgn?: number;
  additionalSuiteNgn?: number;
  threeTermPriceNgn?: number;
  annualPriceNgn?: number;
  oneTimeAcquisitionNgn?: number;
  leaseToOwnPriceNgn?: number;
  leaseDepositPercent?: number;
  leaseDurationMonths?: number;
  estimatedProviderCostNgn: number;
  includedAllowance: number;
  overagePolicy: 'metered_postpaid' | 'prepaid_wallet_debit' | 'soft_grace_upgrade' | 'hard_cap' | 'not_applicable';
  meterId?: string;
  providerId?: string;
  dependencies: string[];
  productionReadiness: ProductionReadinessStatus;
  annualDiscountEligible: boolean;
  taxClassification: TaxTreatmentKind;
  approvalStatus: PriceApprovalStatus;
  priceSource: string;
  effectiveFrom: string;
  effectiveTo?: string;
  version: number;
  isActive: boolean;
  changeReason: string;
  createdBy: string;
  approvedBy?: string;
  metadata?: Record<string, unknown>;
}

export interface MultiSuiteDiscountRule {
  id: string;
  minSuiteCount: number;
  maxSuiteCount: number;
  discountMode: 'automatic' | 'offer_gated';
  discountType: 'percentage' | 'fixed_ngn';
  discountValue: number;
  offerCode?: string;
  isActive: boolean;
  effectiveFrom: string;
  effectiveTo?: string;
}

export interface AcademicTermSchedule {
  id: string;
  termNumber: 1 | 2 | 3;
  termCode: 'first_term' | 'second_term' | 'third_term';
  termName: string;
  startDate: string;
  endDate: string;
  invoiceIssueDate: string;
  paymentDueDate: string;
  gracePeriodDays: number;
  monthlyInstalmentCount: number;
}

export interface AcademicBillingCalendar {
  id: string;
  marketCode: string;
  academicYearLabel: string;
  startDate: string;
  endDate: string;
  renewalDate: string;
  defaultGracePeriodDays: number;
  invoiceLeadDays: number;
  isActive: boolean;
  terms: AcademicTermSchedule[];
}

export interface TaxPolicyRule {
  id: string;
  jurisdictionCode: string;
  taxType: 'VAT' | 'WHT';
  ruleCode: string;
  transactionClassification: string;
  treatment: 'taxable_standard' | 'exempt' | 'zero_rated' | 'wht_applicable' | 'wht_exempt';
  ratePercent: number;
  priceDisplayMode: 'tax_exclusive' | 'tax_inclusive';
  effectiveFrom: string;
  effectiveTo?: string;
  legalInstrumentRef: string;
  approvalStatus: PriceApprovalStatus;
  createdBy: string;
  approvedBy?: string;
}

export interface StudentCapacityTier {
  id: string;
  tierCode: string;
  tierName: string;
  minStudents: number;
  maxStudents: number | null;
  isCustomEnterprise: boolean;
  tierMultiplier: number;
  threeTermSurchargeNgn: number;
  sortOrder: number;
  approvalStatus: PriceApprovalStatus;
  isActive: boolean;
}

export interface StudentOveragePolicyConfig {
  softGraceBufferPercent: number;
  minNoticeDays: number;
  blockMidTermEnrolment: false;
  autoGenerateNextTermUpgradeInvoice: boolean;
  requireExceptionApprovalForWaiver: boolean;
}

export interface CommercialPromoOffer {
  id: string;
  code: string;
  title: string;
  description: string;
  discountType: 'percentage' | 'fixed_ngn';
  discountValue: number;
  applicableCategories: PriceBookItemCategory[];
  allowOnContinuousServices: boolean;
  minOrderNgn: number;
  maxDiscountNgn?: number;
  usageLimit?: number;
  usedCount: number;
  effectiveFrom: string;
  effectiveTo?: string;
  isActive: boolean;
}

export interface PriceChangeAuditEntry {
  id: string;
  priceBookVersionId: string;
  targetCategory: string;
  targetId: string;
  targetName: string;
  action:
    | 'price_created'
    | 'price_updated'
    | 'price_archived'
    | 'version_created'
    | 'approval_submitted'
    | 'version_approved'
    | 'version_published'
    | 'tax_rule_updated'
    | 'tax_rule_approved'
    | 'discount_updated'
    | 'calendar_updated'
    | 'overage_policy_updated';
  actorId: string;
  actorEmail: string;
  changeReason: string;
  previousSnapshot?: Record<string, unknown>;
  newSnapshot: Record<string, unknown>;
  impactSummary?: Record<string, unknown>;
  createdAt: string;
}

export interface AuthoritativePriceBook {
  id: string;
  versionCode: string;
  marketCode: string;
  currency: string;
  status: PriceBookVersionStatus;
  annualDiscountPercent: number;
  monthlyInstalmentSurchargePercent: number;
  monthlyInstalmentsPerTerm: number;
  termsPerAcademicYear: number;
  roundingPolicy: 'final_instalment_adjustment' | 'round_up_nearest_100' | 'exact_minor';
  effectiveFrom: string;
  effectiveTo?: string;
  changeReason: string;
  createdBy: string;
  approvedBy?: string;
  publishedAt?: string;
  items: PriceBookItem[];
  multiSuiteDiscounts: MultiSuiteDiscountRule[];
  academicCalendar: AcademicBillingCalendar;
  taxRules: TaxPolicyRule[];
  studentCapacityTiers: StudentCapacityTier[];
  studentOveragePolicy: StudentOveragePolicyConfig;
  promoOffers: CommercialPromoOffer[];
}

export interface CommercialQuoteRequest {
  acquisitionModel: SoftwareAcquisitionModel;
  subscriptionSchedule?: SubscriptionPaymentSchedule;
  selectedSuites: CanonicalSuiteId[];
  selectedOptionalFeatureIds?: string[];
  studentCapacityTierCode?: string;
  selectedInfrastructureServiceIds?: string[];
  selectedContinuousServices?: Array<{ serviceId: string; quantity?: number }>;
  selectedProfessionalServiceIds?: Array<{ serviceId: string; quantity?: number }>;
  leaseDepositPercent?: number;
  leaseDurationMonths?: number;
  promoCode?: string;
  asOfDate?: string;
  customerWhtEligible?: boolean;
  whtTransactionClassification?: string;
}

export interface CommercialQuoteLineItem {
  lineCategory: string;
  serviceId?: string;
  description: string;
  quantity: number;
  unit: string;
  unitPriceNgn: number;
  lineTotalNgn: number;
  taxClassification: TaxTreatmentKind | 'tax_line';
  vatRatePercent: number;
  vatAmountNgn: number;
  includedViaSuiteId?: CanonicalSuiteId;
  approvalStatus?: PriceApprovalStatus;
}

export interface CommercialInstalmentPreview {
  sequence: number;
  totalInstalments: number;
  termNumber?: 1 | 2 | 3;
  label: string;
  dueDate: string;
  graceExpiresAt: string;
  principalNgn: number;
  surchargeNgn: number;
  discountNgn: number;
  amountDueNgn: number;
}

export interface CommercialQuoteResult {
  priceBookVersionId: string;
  priceBookVersionCode: string;
  currency: string;
  asOfDate: string;
  acquisitionModel: SoftwareAcquisitionModel;
  subscriptionSchedule?: SubscriptionPaymentSchedule;
  selectedSuites: CanonicalSuiteId[];
  deduplicatedOptionalFeatures: Array<{ featureId: string; includedInSuiteId: CanonicalSuiteId }>;
  rejectedOptionalFeatures: Array<{ featureId: string; reason: string }>;
  lineItems: CommercialQuoteLineItem[];
  recurringSubscriptionBaseThreeTermNgn: number;
  multiSuiteDiscountNgn: number;
  annualDiscountNgn: number;
  instalmentSurchargeNgn: number;
  softwareAcquisitionTotalNgn: number;
  continuousServicesSubtotalNgn: number;
  infrastructureSubtotalNgn: number;
  professionalServicesSubtotalNgn: number;
  promoDiscountNgn: number;
  taxableSubtotalNgn: number;
  vatRatePercent: number;
  vatAmountNgn: number;
  grossInvoiceTotalNgn: number;
  whtEstimate?: {
    ratePercent: number;
    whtDeductionNgn: number;
    expectedCashReceivedNgn: number;
    whtCreditReceivableNgn: number;
  };
  instalmentSchedule: CommercialInstalmentPreview[];
  continuousServicesNotice: string;
  containsDraftPrices: boolean;
}

export interface CommercialUsageEventInput {
  tenantId: string;
  suiteOrFeatureId?: string;
  serviceId: string;
  meterId: string;
  providerId: string;
  quantity: number;
  unit: string;
  providerCostMinor: number;
  currency?: string;
  idempotencyKey: string;
  sourceSystem:
    | 'ai_gateway'
    | 'cmag_messaging'
    | 'cbt_engine'
    | 'vehicle_tracking'
    | 'domain_registry'
    | 'infrastructure_meter'
    | 'external_api'
    | 'manual_adjustment';
  sourceReference: string;
  processingStatus: 'completed_billable' | 'failed_non_billable' | 'rejected_non_billable' | 'refunded';
  occurredAt?: string;
}

export interface CommercialUsageEventRecord extends CommercialUsageEventInput {
  id: string;
  serviceCategory: string;
  customerRateMinor: number;
  allowanceConsumed: number;
  billableQuantity: number;
  billableAmountMinor: number;
  settlementMode: 'postpaid_statement' | 'prepaid_wallet' | 'included_allowance' | 'non_billable';
  reconciliationStatus: 'unreconciled' | 'wallet_debited' | 'invoiced' | 'reconciled' | 'refunded' | 'excluded_failed';
  walletTransactionId?: string;
  usageStatementId?: string;
  recordedAt: string;
}

export interface FinancialReportingSummary {
  generatedAt: string;
  currency: string;
  basisNotice: string;
  actuals: {
    oneTimeSoftwareSalesNgn: number;
    leaseToOwnReceivablesNgn: number;
    leaseToOwnCollectedNgn: number;
    subscriptionRevenueNgn: number;
    annualSubscriptionDiscountsNgn: number;
    threeTermCollectionsNgn: number;
    monthlyInstalmentCollectionsNgn: number;
    optionalFeatureSubscriptionsNgn: number;
    meteredConsumptionRevenueNgn: number;
    communicationRevenueNgn: number;
    domainRegistrationAndRenewalRevenueNgn: number;
    vehicleTrackingRevenueNgn: number;
    infrastructureAndHostingRevenueNgn: number;
    professionalServicesRevenueNgn: number;
    providerExpenditureActualNgn: number;
    providerExpenditureEstimatedNgn: number;
    vatPayableNgn: number;
    whtCreditsReceivableNgn: number;
    whtCreditsVerifiedNgn: number;
    refundsAndCreditsNgn: number;
    outstandingReceivablesNgn: number;
    grossMarginActualNgn: number;
  };
  grossMarginBySchool: Array<{
    tenantId: string;
    schoolName: string;
    invoicedRevenueNgn: number;
    providerCostNgn: number;
    costBasis: 'provider_actual' | 'rate_card' | 'estimate';
    grossMarginNgn: number;
    grossMarginPercent: number;
  }>;
  grossMarginByService: Array<{
    serviceId: string;
    serviceCategory: string;
    revenueNgn: number;
    providerCostNgn: number;
    grossMarginNgn: number;
    grossMarginPercent: number;
  }>;
  draftPriceBookItemCount: number;
}
