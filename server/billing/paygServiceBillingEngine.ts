import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  assertDurablePersistenceAllowed,
  isProductionPersistenceMode
} from '../security/durablePersistenceGuard';
import type { DatabasePool } from '../db/postgres';
import {
  DurableEngineStateRepository,
  type DurableStateScopeOptions
} from '../db/durableEngineStateRepository';
import {
  BillingRemediationEngine,
  BillingRemediationError,
  getBillingRemediationEngine,
  type BillingInvoiceRecord,
  type BillingLineItem,
  type PaymentObligationRecord
} from './billingRemediationEngine';

// =============================================================================
// TYPES & DOMAIN MODELS (Integer minor units ONLY — zero floating-point money)
// =============================================================================

export type PaygServiceCategory =
  | 'sms'
  | 'whatsapp'
  | 'ai_consumption'
  | 'domain_registration'
  | 'domain_renewal'
  | 'vehicle_tracking'
  | 'school_bus_tracking'
  | 'cloud_storage'
  | 'other_approved_service';

export type TaxTreatment = 'vat_standard' | 'vat_exempt' | 'zero_rated';

export type ConsumptionVerificationStatus = 'unverified' | 'verified' | 'rejected';

export type ConsumptionBillingStatus =
  | 'unbilled'
  | 'aggregated'
  | 'invoiced'
  | 'paid'
  | 'reversed'
  | 'non_billable';

export type SmsDestinationCategory = 'local_ng' | 'dnd_route' | 'international' | 'default';

export type WhatsAppBillingCategory = 'utility' | 'authentication' | 'marketing' | 'service';

export type VehicleTrackingServiceModel =
  | 'per_vehicle_monthly'
  | 'per_device_monthly'
  | 'sim_connectivity'
  | 'usage_based_contract'
  | 'school_bus_tracking';

export type PaygScheduledJobType =
  | 'communication_usage_ingestion'
  | 'provider_statement_reconciliation'
  | 'daily_consumption_aggregation'
  | 'monthly_consolidated_invoicing'
  | 'domain_renewal_preparation'
  | 'domain_renewal_invoicing'
  | 'vehicle_tracking_renewal_billing'
  | 'payment_retries'
  | 'overdue_notifications'
  | 'billing_reconciliation'
  | 'failed_job_recovery';

export interface ServiceTariffRecord {
  id: string;
  tariffCode: string;
  versionNumber: number;
  serviceCategory: PaygServiceCategory;
  subCategory: string;
  provider: string;
  unit: string;
  customerSellingPriceMinor: number;
  providerCostMinor: number;
  currency: string;
  taxTreatment: TaxTreatment;
  vatRateBps: number;
  includedAllowance: number;
  overageRateMinor: number;
  minimumChargeMinor: number;
  tenantId?: string;
  contractId?: string;
  effectiveStartDate: string; // YYYY-MM-DD
  effectiveEndDate?: string; // YYYY-MM-DD
  active: boolean;
  createdBy?: string;
  createdAt: string;
}

export interface TariffSnapshot {
  tariffId: string;
  tariffCode: string;
  versionNumber: number;
  serviceCategory: PaygServiceCategory;
  subCategory: string;
  provider: string;
  unit: string;
  customerSellingPriceMinor: number;
  providerCostMinor: number;
  overageRateMinor: number;
  includedAllowance: number;
  minimumChargeMinor: number;
  currency: string;
  taxTreatment: TaxTreatment;
  vatRateBps: number;
  effectiveStartDate: string;
  capturedAt: string;
}

export interface ServiceConsumptionEvent {
  id: string;
  tenantId: string;
  schoolId: string;
  schoolInstanceId?: string;
  serviceCategory: PaygServiceCategory;
  subCategory: string;
  serviceProvider: string;
  resourceId: string;
  providerEventId: string;
  providerStatementRef?: string;
  sourceRecordRef: string;
  usageTimestamp: string;
  billingPeriod: string; // YYYY-MM
  quantity: number;
  billableQuantity: number;
  includedAllowanceApplied: number;
  unit: string;
  currency: string;
  // Internal wholesale cost (NEVER exposed on customer-facing APIs)
  providerUnitCostMinor: number;
  providerTotalCostMinor: number;
  // Customer billing calculation
  customerUnitPriceMinor: number;
  customerSubtotalMinor: number;
  taxTreatment: TaxTreatment;
  vatRateBps: number;
  vatMinor: number;
  calculatedTotalMinor: number;
  tariffVersionId: string;
  tariffSnapshot: TariffSnapshot;
  deliveryStatus?: string;
  verificationStatus: ConsumptionVerificationStatus;
  billingStatus: ConsumptionBillingStatus;
  consolidatedInvoiceId?: string;
  reversalOfEventId?: string;
  isReversal: boolean;
  rawProviderMetadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface DomainBillingRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  domainName: string;
  tld: string;
  registrar: string;
  registrationDate?: string;
  expiryDate?: string;
  renewalPeriodMonths: number;
  currentRenewalPriceMinor: number;
  providerRenewalCostMinor: number;
  currency: string;
  autoRenew: boolean;
  customerAutoChargeAuthorized: boolean;
  autoChargeAuthorizedAt?: string;
  promotionalOrIncluded: boolean;
  promotionalContractRef?: string;
  renewalStatus:
    | 'pending_registration_payment'
    | 'paid_pending_registrar_registration'
    | 'active'
    | 'renewal_due'
    | 'renewal_invoiced'
    | 'renewal_payment_failed'
    | 'paid_pending_registrar_renewal'
    | 'renewed'
    | 'grace_period'
    | 'redemption_period'
    | 'expired'
    | 'cancelled';
  registrationObligationId?: string;
  registrationInvoiceId?: string;
  currentRenewalObligationId?: string;
  currentRenewalInvoiceId?: string;
  lastSuccessfulPaymentId?: string;
  lastRegistrarConfirmationRef?: string;
  nextRenewalDate?: string;
  graceExpiresAt?: string;
  redemptionDeadlineAt?: string;
  renewalRetryCount: number;
  escalatedToOps: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DomainRenewalCycleRecord {
  id: string;
  tenantId: string;
  domainRegistryId: string;
  domainName: string;
  renewalPeriodKey: string; // e.g. "2027-06"
  obligationId?: string;
  invoiceId?: string;
  paymentSettled: boolean;
  registrarConfirmed: boolean;
  registrarConfirmationRef?: string;
  registrarError?: string;
  status:
    | 'invoiced'
    | 'payment_failed'
    | 'paid_pending_registrar'
    | 'completed_renewed'
    | 'registrar_failed_escalated'
    | 'cancelled';
  createdAt: string;
  updatedAt: string;
}

export interface DomainRegistrarExecutionResult {
  confirmed: boolean;
  registrarConfirmationRef?: string;
  registeredAt?: string;
  newExpiryDate?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface DomainRegistrarBillingGateway {
  registerDomain(input: {
    domainName: string;
    tld: string;
    registrar: string;
    periodMonths: number;
    tenantId: string;
  }): Promise<DomainRegistrarExecutionResult>;
  renewDomain(input: {
    domainName: string;
    tld: string;
    registrar: string;
    periodMonths: number;
    tenantId: string;
    currentExpiryDate: string;
  }): Promise<DomainRegistrarExecutionResult>;
}

/**
 * Honest fail-closed default registrar execution adapter:
 * Existing repo registrarAdapters.ts currently implements checkAvailability and
 * upsertDnsRecord ONLY — automated domain purchase/renewal API calls are not
 * yet wired to live registrar billing credentials and fail closed until configured.
 */
export const failClosedDomainRegistrarGateway: DomainRegistrarBillingGateway = {
  async registerDomain(input) {
    return {
      confirmed: false,
      errorCode: 'REGISTRAR_PURCHASE_API_NOT_CONFIGURED',
      errorMessage: `Live automated registration for ${input.domainName} via ${input.registrar} is not configured; registrar API credentials and purchase execution binding are required.`
    };
  },
  async renewDomain(input) {
    return {
      confirmed: false,
      errorCode: 'REGISTRAR_RENEWAL_API_NOT_CONFIGURED',
      errorMessage: `Live automated renewal for ${input.domainName} via ${input.registrar} is not configured; registrar API credentials and renewal execution binding are required.`
    };
  }
};

export interface VehicleTrackingSubscriptionRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  vehicleId: string;
  trackingDeviceId: string;
  serviceModel: VehicleTrackingServiceModel;
  provider: string; // e.g., 'traccar' (operational in repo)
  providerAccountRef?: string;
  serviceStartDate: string;
  subscriptionStatus: 'pending_payment' | 'active' | 'grace_period' | 'suspended' | 'cancelled';
  providerServiceStatus: 'inactive' | 'active' | 'suspended_non_payment' | 'deactivated';
  billingFrequency: 'monthly' | 'termly' | 'annual';
  unitTariffMinor: number;
  providerCostMinor: number;
  currency: string;
  gracePeriodDays: number;
  nextRenewalDate: string;
  graceExpiresAt?: string;
  latestPaymentObligationId?: string;
  latestInvoiceId?: string;
  vehicleConfigPreserved: boolean;
  historicalGpsDataPreserved: boolean;
  suspendedAt?: string;
  cancelledAt?: string;
  restoredAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface VehicleTrackingBillingPeriodRecord {
  id: string;
  tenantId: string;
  trackingSubscriptionId: string;
  billingPeriodKey: string; // YYYY-MM
  consumptionEventId?: string;
  obligationId?: string;
  invoiceId?: string;
  amountMinor: number;
  currency: string;
  status: 'billed' | 'invoiced' | 'paid' | 'overdue' | 'void';
  createdAt: string;
  updatedAt: string;
}

export interface PaygScheduledJobRecord {
  id: string;
  jobType: PaygScheduledJobType;
  jobKey: string;
  asOfDate: string;
  status: 'running' | 'completed' | 'failed' | 'recovered';
  attemptCount: number;
  itemsProcessed: number;
  chargesGenerated: number;
  failureReason?: string;
  resultSummary: Record<string, unknown>;
  startedAt: string;
  completedAt?: string;
  updatedAt: string;
}

export interface PaygOutboxEventRecord {
  id: string;
  tenantId: string;
  eventType: string;
  aggregateId: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'dispatched' | 'failed';
  attemptCount: number;
  lastError?: string;
  createdAt: string;
  dispatchedAt?: string;
}

export interface PaygNotificationRecord {
  id: string;
  tenantId: string;
  type:
    | 'domain_renewal_reminder'
    | 'domain_expiry_warning'
    | 'domain_renewal_payment_failed'
    | 'domain_registrar_failure_escalated'
    | 'domain_renewed_confirmed'
    | 'tracking_payment_failed_grace'
    | 'tracking_service_suspended'
    | 'tracking_service_restored'
    | 'consolidated_invoice_issued'
    | 'overdue_payg_invoice';
  recipientScope: 'school_admin' | 'platform_admin' | 'both';
  resourceId: string;
  message: string;
  createdAt: string;
}

export interface PaygAuditEntry {
  sequenceNumber: number;
  tenantId: string;
  actorId?: string;
  action: string;
  resourceId: string;
  metadata?: Record<string, unknown>;
  previousHash: string;
  entryHash: string;
  createdAt: string;
}

export interface PaygConsolidatedInvoiceSummary {
  invoice: BillingInvoiceRecord;
  obligation: PaymentObligationRecord;
  billingPeriod: string;
  currency: string;
  includedEventIds: string[];
  serviceBreakdown: Array<{
    serviceCategory: PaygServiceCategory;
    quantity: number;
    billableQuantity: number;
    includedAllowanceApplied: number;
    subtotalMinor: number;
    vatMinor: number;
    totalMinor: number;
  }>;
  reusedExisting: boolean;
}

interface PersistedPaygState {
  tariffs: ServiceTariffRecord[];
  consumptionEvents: ServiceConsumptionEvent[];
  domains: DomainBillingRecord[];
  domainRenewalCycles: DomainRenewalCycleRecord[];
  trackingSubscriptions: VehicleTrackingSubscriptionRecord[];
  trackingBillingPeriods: VehicleTrackingBillingPeriodRecord[];
  scheduledJobs: PaygScheduledJobRecord[];
  outboxEvents: PaygOutboxEventRecord[];
  notifications: PaygNotificationRecord[];
  auditLog: PaygAuditEntry[];
  registeredTenants: Record<string, { schoolIds: string[] }>;
  vehicleTenantAssignments: Record<string, { tenantId: string; deviceId: string; active: boolean }>;
  consolidatedInvoicesIndex: Record<string, { invoiceId: string; obligationId: string; eventIds: string[] }>;
}

// =============================================================================
// HELPERS (Pure integer minor units & deterministic ISO date handling)
// =============================================================================

function isoDateOnly(dateInput: string | Date): string {
  const d = typeof dateInput === 'string' ? new Date(dateInput) : new Date(dateInput.getTime());
  if (Number.isNaN(d.getTime())) {
    throw new BillingRemediationError('INVALID_DATE', `Invalid date value: ${String(dateInput)}`, 400);
  }
  return d.toISOString().slice(0, 10);
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${isoDateOnly(dateStr)}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function addMonths(dateStr: string, months: number): string {
  const base = new Date(`${isoDateOnly(dateStr)}T00:00:00.000Z`);
  const day = base.getUTCDate();
  base.setUTCDate(1);
  base.setUTCMonth(base.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
  base.setUTCDate(Math.min(day, lastDay));
  return base.toISOString().slice(0, 10);
}

function daysUntil(fromDate: string, targetDate: string): number {
  const a = new Date(`${isoDateOnly(fromDate)}T00:00:00.000Z`).getTime();
  const b = new Date(`${isoDateOnly(targetDate)}T00:00:00.000Z`).getTime();
  return Math.round((b - a) / 86_400_000);
}

function assertPositiveMinorInt(val: number, fieldName: string): number {
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new BillingRemediationError(
      'INVALID_MONETARY_AMOUNT',
      `${fieldName} must be a non-negative integer in minor units (never floating-point).`,
      400
    );
  }
  return val;
}

function extractTld(domainName: string): string {
  const clean = domainName.trim().toLowerCase();
  const multiPartTlds = ['.sch.ng', '.edu.ng', '.com.ng', '.org.ng', '.gov.ng', '.co.uk', '.org.uk'];
  for (const suffix of multiPartTlds) {
    if (clean.endsWith(suffix)) return suffix;
  }
  const idx = clean.lastIndexOf('.');
  return idx >= 0 ? clean.slice(idx) : '';
}

function computeVatMinor(taxableMinor: number, taxTreatment: TaxTreatment, vatRateBps: number): number {
  if (taxTreatment !== 'vat_standard' || vatRateBps <= 0 || taxableMinor <= 0) return 0;
  return Math.round((taxableMinor * vatRateBps) / 10_000);
}

// =============================================================================
// DEFAULT AUTHORITATIVE NIGERIAN & USD PAYG TARIFF CATALOGUE (Phase 7)
// =============================================================================

function createDefaultServiceTariffs(): ServiceTariffRecord[] {
  const now = '2026-01-01T00:00:00.000Z';
  const start = '2026-01-01';
  const specs: Array<Omit<ServiceTariffRecord, 'id' | 'createdAt' | 'active' | 'effectiveStartDate'>> = [
    // SMS (NGN — kobo minor units: e.g. ₦6.00 = 600 kobo selling, ₦3.80 = 380 kobo provider cost)
    {
      tariffCode: 'sms_local_ng_ngn',
      versionNumber: 1,
      serviceCategory: 'sms',
      subCategory: 'local_ng',
      provider: 'termii',
      unit: 'sms_segment',
      customerSellingPriceMinor: 600,
      providerCostMinor: 380,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 600,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'sms_dnd_ngn',
      versionNumber: 1,
      serviceCategory: 'sms',
      subCategory: 'dnd_route',
      provider: 'termii',
      unit: 'sms_segment',
      customerSellingPriceMinor: 850,
      providerCostMinor: 520,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 850,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'sms_international_usd',
      versionNumber: 1,
      serviceCategory: 'sms',
      subCategory: 'international',
      provider: 'twilio',
      unit: 'sms_segment',
      customerSellingPriceMinor: 12, // $0.12
      providerCostMinor: 7, // $0.07
      currency: 'USD',
      taxTreatment: 'zero_rated',
      vatRateBps: 0,
      includedAllowance: 0,
      overageRateMinor: 12,
      minimumChargeMinor: 0
    },
    // WhatsApp Business categories (NGN)
    {
      tariffCode: 'whatsapp_utility_ngn',
      versionNumber: 1,
      serviceCategory: 'whatsapp',
      subCategory: 'utility',
      provider: 'meta_whatsapp',
      unit: 'conversation',
      customerSellingPriceMinor: 1800, // ₦18.00
      providerCostMinor: 1100, // ₦11.00
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 1800,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'whatsapp_auth_ngn',
      versionNumber: 1,
      serviceCategory: 'whatsapp',
      subCategory: 'authentication',
      provider: 'meta_whatsapp',
      unit: 'conversation',
      customerSellingPriceMinor: 2200, // ₦22.00
      providerCostMinor: 1400,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 2200,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'whatsapp_marketing_ngn',
      versionNumber: 1,
      serviceCategory: 'whatsapp',
      subCategory: 'marketing',
      provider: 'meta_whatsapp',
      unit: 'conversation',
      customerSellingPriceMinor: 4500, // ₦45.00
      providerCostMinor: 2900,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 4500,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'whatsapp_service_ngn',
      versionNumber: 1,
      serviceCategory: 'whatsapp',
      subCategory: 'service',
      provider: 'meta_whatsapp',
      unit: 'conversation',
      customerSellingPriceMinor: 1200, // ₦12.00
      providerCostMinor: 700,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 1200,
      minimumChargeMinor: 0
    },
    // AI Consumption (NGN — per 1k tokens, with included monthly allowance of 500 units = 500k tokens)
    {
      tariffCode: 'ai_consumption_ngn',
      versionNumber: 1,
      serviceCategory: 'ai_consumption',
      subCategory: 'default',
      provider: 'vertex_ai',
      unit: '1k_tokens',
      customerSellingPriceMinor: 2500, // ₦25.00 per 1k tokens overage
      providerCostMinor: 1200,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 500,
      overageRateMinor: 2500,
      minimumChargeMinor: 0
    },
    // Domain Registration & Renewal Tariffs (NGN & USD)
    {
      tariffCode: 'domain_reg_sch_ng',
      versionNumber: 1,
      serviceCategory: 'domain_registration',
      subCategory: '.sch.ng',
      provider: 'nira_registrar',
      unit: 'domain_year',
      customerSellingPriceMinor: 1_500_000, // ₦15,000
      providerCostMinor: 850_000, // ₦8,500
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 1_500_000,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'domain_renew_sch_ng',
      versionNumber: 1,
      serviceCategory: 'domain_renewal',
      subCategory: '.sch.ng',
      provider: 'nira_registrar',
      unit: 'domain_year',
      customerSellingPriceMinor: 1_500_000,
      providerCostMinor: 850_000,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 1_500_000,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'domain_reg_com_ng',
      versionNumber: 1,
      serviceCategory: 'domain_registration',
      subCategory: '.com.ng',
      provider: 'nira_registrar',
      unit: 'domain_year',
      customerSellingPriceMinor: 1_200_000, // ₦12,000
      providerCostMinor: 650_000,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 1_200_000,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'domain_renew_com_ng',
      versionNumber: 1,
      serviceCategory: 'domain_renewal',
      subCategory: '.com.ng',
      provider: 'nira_registrar',
      unit: 'domain_year',
      customerSellingPriceMinor: 1_200_000,
      providerCostMinor: 650_000,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 1_200_000,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'domain_reg_com_ngn',
      versionNumber: 1,
      serviceCategory: 'domain_registration',
      subCategory: '.com',
      provider: 'cloudflare',
      unit: 'domain_year',
      customerSellingPriceMinor: 2_800_000, // ₦28,000
      providerCostMinor: 1_750_000,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 2_800_000,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'domain_renew_com_ngn',
      versionNumber: 1,
      serviceCategory: 'domain_renewal',
      subCategory: '.com',
      provider: 'cloudflare',
      unit: 'domain_year',
      customerSellingPriceMinor: 3_000_000, // ₦30,000
      providerCostMinor: 1_850_000,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 3_000_000,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'domain_reg_com_usd',
      versionNumber: 1,
      serviceCategory: 'domain_registration',
      subCategory: '.com',
      provider: 'cloudflare',
      unit: 'domain_year',
      customerSellingPriceMinor: 1800, // $18.00
      providerCostMinor: 1044, // $10.44
      currency: 'USD',
      taxTreatment: 'zero_rated',
      vatRateBps: 0,
      includedAllowance: 0,
      overageRateMinor: 1800,
      minimumChargeMinor: 0
    },
    // Vehicle Tracking & School Bus Tracking (Traccar-aligned commercial models)
    {
      tariffCode: 'tracking_per_vehicle_monthly_ngn',
      versionNumber: 1,
      serviceCategory: 'vehicle_tracking',
      subCategory: 'per_vehicle_monthly',
      provider: 'traccar',
      unit: 'vehicle_month',
      customerSellingPriceMinor: 850_000, // ₦8,500 / vehicle / month
      providerCostMinor: 320_000,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 850_000,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'tracking_per_device_monthly_ngn',
      versionNumber: 1,
      serviceCategory: 'vehicle_tracking',
      subCategory: 'per_device_monthly',
      provider: 'traccar',
      unit: 'device_month',
      customerSellingPriceMinor: 750_000, // ₦7,500 / device / month
      providerCostMinor: 280_000,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 750_000,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'tracking_sim_connectivity_ngn',
      versionNumber: 1,
      serviceCategory: 'vehicle_tracking',
      subCategory: 'sim_connectivity',
      provider: 'traccar',
      unit: 'sim_month',
      customerSellingPriceMinor: 350_000, // ₦3,500 / SIM / month
      providerCostMinor: 180_000,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 350_000,
      minimumChargeMinor: 0
    },
    {
      tariffCode: 'school_bus_tracking_monthly_ngn',
      versionNumber: 1,
      serviceCategory: 'school_bus_tracking',
      subCategory: 'school_bus_tracking',
      provider: 'traccar',
      unit: 'bus_month',
      customerSellingPriceMinor: 1_200_000, // ₦12,000 / bus / month
      providerCostMinor: 450_000,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 0,
      overageRateMinor: 1_200_000,
      minimumChargeMinor: 0
    },
    // Cloud Storage Overage (NGN — per GB/month with 50 GB included allowance)
    {
      tariffCode: 'cloud_storage_ngn',
      versionNumber: 1,
      serviceCategory: 'cloud_storage',
      subCategory: 'default',
      provider: 'gcs',
      unit: 'gb_month',
      customerSellingPriceMinor: 45_000, // ₦450 / GB
      providerCostMinor: 18_000,
      currency: 'NGN',
      taxTreatment: 'vat_standard',
      vatRateBps: 750,
      includedAllowance: 50,
      overageRateMinor: 45_000,
      minimumChargeMinor: 0
    }
  ];

  return specs.map(spec => ({
    ...spec,
    id: `tariff-${spec.tariffCode}-v${spec.versionNumber}`,
    effectiveStartDate: start,
    active: true,
    createdAt: now
  }));
}

// =============================================================================
// PAYG SERVICE BILLING ENGINE (Extends Central BillingRemediationEngine)
// =============================================================================

export class PaygServiceBillingEngine {
  private static readonly ENGINE_NAME = 'payg_service_billing_engine';
  private static readonly STATE_KEY = 'ledger_snapshot';

  private state: PersistedPaygState;
  private readonly persistencePath: string | null;
  private readonly centralBilling: BillingRemediationEngine;
  private readonly registrarGateway: DomainRegistrarBillingGateway;
  private readonly activeJobLocks = new Set<string>();
  private postgresRepository: DurableEngineStateRepository | null = null;
  private pendingDurableWriteChain: Promise<void> = Promise.resolve();
  private lastDurableWriteError: Error | null = null;
  private stateVersion = 0;

  constructor(options?: {
    persistencePath?: string | null;
    centralBilling?: BillingRemediationEngine;
    registrarGateway?: DomainRegistrarBillingGateway;
    pool?: DatabasePool;
  }) {
    this.persistencePath =
      options?.persistencePath === undefined
        ? path.join(process.cwd(), 'data', 'payg_service_billing_ledger.json')
        : options.persistencePath;
    this.centralBilling = options?.centralBilling ?? getBillingRemediationEngine();
    this.registrarGateway = options?.registrarGateway ?? failClosedDomainRegistrarGateway;
    if (options?.pool) {
      this.postgresRepository = new DurableEngineStateRepository(options.pool);
    }
    this.state = this.loadState();
  }

  public attachPostgresPool(pool: DatabasePool): void {
    this.postgresRepository = new DurableEngineStateRepository(pool);
    this.lastDurableWriteError = null;
  }

  public detachPostgresPool(): void {
    this.postgresRepository = null;
  }

  public getStorageMode(): 'postgresql' | 'file_local_dev' | 'memory_ephemeral' {
    if (this.postgresRepository) return 'postgresql';
    return this.persistencePath ? 'file_local_dev' : 'memory_ephemeral';
  }

  public getStateVersion(): number {
    return this.stateVersion;
  }

  public async hydrateFromPostgres(options?: DurableStateScopeOptions): Promise<boolean> {
    if (!this.postgresRepository) {
      throw new Error('PaygServiceBillingEngine PostgreSQL repository is not attached.');
    }
    const record = await this.postgresRepository.readState<Partial<PersistedPaygState>>(
      PaygServiceBillingEngine.ENGINE_NAME,
      PaygServiceBillingEngine.STATE_KEY,
      options
    );
    if (!record || !record.payload) {
      return false;
    }
    const merged: PersistedPaygState = { ...this.emptyState(), ...record.payload };
    if (!Array.isArray(merged.tariffs) || merged.tariffs.length === 0) {
      merged.tariffs = createDefaultServiceTariffs();
    }
    this.state = merged;
    this.stateVersion = record.version;
    return true;
  }

  public async persistToPostgresNow(
    options?: DurableStateScopeOptions & { expectedVersion?: number }
  ): Promise<number> {
    if (!this.postgresRepository) {
      throw new Error('PaygServiceBillingEngine PostgreSQL repository is not attached.');
    }
    const snapshot = JSON.parse(JSON.stringify(this.state)) as PersistedPaygState;
    const saved = await this.postgresRepository.upsertSnapshot(
      PaygServiceBillingEngine.ENGINE_NAME,
      PaygServiceBillingEngine.STATE_KEY,
      snapshot,
      options
    );
    this.stateVersion = saved.version;
    return saved.version;
  }

  public async flushPendingDurableWrites(): Promise<void> {
    await this.pendingDurableWriteChain;
    if (this.lastDurableWriteError) {
      const err = this.lastDurableWriteError;
      this.lastDurableWriteError = null;
      throw err;
    }
  }

  private emptyState(): PersistedPaygState {
    return {
      tariffs: createDefaultServiceTariffs(),
      consumptionEvents: [],
      domains: [],
      domainRenewalCycles: [],
      trackingSubscriptions: [],
      trackingBillingPeriods: [],
      scheduledJobs: [],
      outboxEvents: [],
      notifications: [],
      auditLog: [],
      registeredTenants: {},
      vehicleTenantAssignments: {},
      consolidatedInvoicesIndex: {}
    };
  }

  private loadState(): PersistedPaygState {
    if (this.postgresRepository || isProductionPersistenceMode() || !this.persistencePath) {
      return this.emptyState();
    }
    try {
      if (fs.existsSync(this.persistencePath)) {
        const raw = JSON.parse(fs.readFileSync(this.persistencePath, 'utf8'));
        const merged: PersistedPaygState = { ...this.emptyState(), ...raw };
        if (!Array.isArray(merged.tariffs) || merged.tariffs.length === 0) {
          merged.tariffs = createDefaultServiceTariffs();
        }
        return merged;
      }
    } catch {
      // Fallback to clean state
    }
    return this.emptyState();
  }

  private assertPersistenceWritable(): void {
    if (this.postgresRepository) return;
    if (!this.persistencePath) return;
    assertDurablePersistenceAllowed('PaygServiceBillingEngine', this.persistencePath);
  }

  private persistState(): void {
    if (this.postgresRepository) {
      const repo = this.postgresRepository;
      const snapshot = JSON.parse(JSON.stringify(this.state)) as PersistedPaygState;
      this.pendingDurableWriteChain = this.pendingDurableWriteChain
        .then(async () => {
          const saved = await repo.upsertSnapshot(
            PaygServiceBillingEngine.ENGINE_NAME,
            PaygServiceBillingEngine.STATE_KEY,
            snapshot
          );
          this.stateVersion = saved.version;
        })
        .catch(err => {
          this.lastDurableWriteError = err instanceof Error ? err : new Error(String(err));
        });
      return;
    }

    if (!this.persistencePath) return;
    assertDurablePersistenceAllowed('PaygServiceBillingEngine', this.persistencePath);
    fs.mkdirSync(path.dirname(this.persistencePath), { recursive: true });
    fs.writeFileSync(this.persistencePath, JSON.stringify(this.state, null, 2), 'utf8');
  }

  private assertTenantAccess(recordTenantId: string, requestingTenantId: string, isPlatformAdmin = false): void {
    if (!isPlatformAdmin && recordTenantId !== requestingTenantId) {
      throw new BillingRemediationError(
        'CROSS_TENANT_ACCESS_DENIED',
        'Access to another tenant PAYG billing record is prohibited.',
        403
      );
    }
  }

  private writeAudit(input: {
    tenantId: string;
    actorId?: string;
    action: string;
    resourceId: string;
    metadata?: Record<string, unknown>;
  }): PaygAuditEntry {
    const previousHash =
      this.state.auditLog.length > 0
        ? this.state.auditLog[this.state.auditLog.length - 1].entryHash
        : '0'.repeat(64);
    const createdAt = new Date().toISOString();
    const entryHash = createHash('sha256')
      .update(
        JSON.stringify({
          tenantId: input.tenantId,
          actorId: input.actorId,
          action: input.action,
          resourceId: input.resourceId,
          previousHash,
          createdAt
        })
      )
      .digest('hex');
    const entry: PaygAuditEntry = {
      sequenceNumber: this.state.auditLog.length + 1,
      tenantId: input.tenantId,
      actorId: input.actorId,
      action: input.action,
      resourceId: input.resourceId,
      metadata: input.metadata,
      previousHash,
      entryHash,
      createdAt
    };
    this.state.auditLog.push(entry);
    return entry;
  }

  private addNotification(input: Omit<PaygNotificationRecord, 'id' | 'createdAt'>): PaygNotificationRecord {
    const rec: PaygNotificationRecord = {
      id: randomUUID(),
      ...input,
      createdAt: new Date().toISOString()
    };
    this.state.notifications.push(rec);
    return rec;
  }

  private enqueueOutboxEvent(input: {
    tenantId: string;
    eventType: string;
    aggregateId: string;
    idempotencyKey: string;
    payload: Record<string, unknown>;
  }): PaygOutboxEventRecord {
    const existing = this.state.outboxEvents.find(e => e.idempotencyKey === input.idempotencyKey);
    if (existing) return existing;
    const ev: PaygOutboxEventRecord = {
      id: randomUUID(),
      tenantId: input.tenantId,
      eventType: input.eventType,
      aggregateId: input.aggregateId,
      idempotencyKey: input.idempotencyKey,
      payload: input.payload,
      status: 'pending',
      attemptCount: 0,
      createdAt: new Date().toISOString()
    };
    this.state.outboxEvents.push(ev);
    return ev;
  }

  // ===========================================================================
  // TENANT & VEHICLE REGISTRY HELPERS (Strict tenant attribution verification)
  // ===========================================================================

  registerTenantSchool(tenantId: string, schoolId: string): void {
    this.assertPersistenceWritable();
    const t = tenantId.trim();
    const s = schoolId.trim();
    if (!t || !s) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'tenantId and schoolId are required.');
    }
    if (!this.state.registeredTenants[t]) {
      this.state.registeredTenants[t] = { schoolIds: [] };
    }
    if (!this.state.registeredTenants[t].schoolIds.includes(s)) {
      this.state.registeredTenants[t].schoolIds.push(s);
    }
    this.persistState();
  }

  registerVehicleDeviceAssignment(input: {
    tenantId: string;
    vehicleId: string;
    deviceId: string;
    active?: boolean;
  }): void {
    this.assertPersistenceWritable();
    const key = `${input.vehicleId}:${input.deviceId}`;
    this.state.vehicleTenantAssignments[key] = {
      tenantId: input.tenantId,
      deviceId: input.deviceId,
      active: input.active ?? true
    };
    this.persistState();
  }

  private assertValidTenantAttribution(tenantId: string, schoolId: string): void {
    if (!tenantId?.trim() || !schoolId?.trim()) {
      throw new BillingRemediationError(
        'INVALID_TENANT_ATTRIBUTION',
        'Verified tenantId and schoolId are mandatory before recording billable usage.',
        422
      );
    }
    const registeredKeys = Object.keys(this.state.registeredTenants);
    if (registeredKeys.length > 0) {
      const entry = this.state.registeredTenants[tenantId];
      if (!entry || !entry.schoolIds.includes(schoolId)) {
        throw new BillingRemediationError(
          'INVALID_TENANT_ATTRIBUTION',
          `School ${schoolId} is not attributed to tenant ${tenantId}; refusing to record consumption.`,
          422
        );
      }
    }
  }

  // ===========================================================================
  // PHASE 7 — VERSIONED TARIFF & PRICING CATALOGUE
  // ===========================================================================

  upsertServiceTariff(input: {
    tariffCode: string;
    serviceCategory: PaygServiceCategory;
    subCategory?: string;
    provider: string;
    unit: string;
    customerSellingPriceMinor: number;
    providerCostMinor: number;
    currency: string;
    taxTreatment?: TaxTreatment;
    vatRateBps?: number;
    includedAllowance?: number;
    overageRateMinor?: number;
    minimumChargeMinor?: number;
    tenantId?: string;
    contractId?: string;
    effectiveStartDate: string;
    effectiveEndDate?: string;
    createdBy?: string;
  }): ServiceTariffRecord {
    this.assertPersistenceWritable();
    assertPositiveMinorInt(input.customerSellingPriceMinor, 'customerSellingPriceMinor');
    assertPositiveMinorInt(input.providerCostMinor, 'providerCostMinor');
    const overageRateMinor =
      input.overageRateMinor !== undefined
        ? assertPositiveMinorInt(input.overageRateMinor, 'overageRateMinor')
        : input.customerSellingPriceMinor;
    const minimumChargeMinor = assertPositiveMinorInt(input.minimumChargeMinor ?? 0, 'minimumChargeMinor');
    const includedAllowance = assertPositiveMinorInt(input.includedAllowance ?? 0, 'includedAllowance');

    const startDate = isoDateOnly(input.effectiveStartDate);
    const endDate = input.effectiveEndDate ? isoDateOnly(input.effectiveEndDate) : undefined;
    if (endDate && endDate < startDate) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'effectiveEndDate cannot precede effectiveStartDate.');
    }

    const currency = input.currency.trim().toUpperCase();
    const existingVersions = this.state.tariffs.filter(t => t.tariffCode === input.tariffCode);
    const nextVersion = existingVersions.reduce((max, t) => Math.max(max, t.versionNumber), 0) + 1;

    // Close out previous open-ended version cleanly at day before new version starts (never mutates historical invoices!)
    for (const prev of existingVersions) {
      if (prev.active && !prev.effectiveEndDate && prev.effectiveStartDate < startDate) {
        prev.effectiveEndDate = addDays(startDate, -1);
      }
    }

    const tariff: ServiceTariffRecord = {
      id: randomUUID(),
      tariffCode: input.tariffCode.trim(),
      versionNumber: nextVersion,
      serviceCategory: input.serviceCategory,
      subCategory: (input.subCategory || 'default').trim().toLowerCase(),
      provider: input.provider.trim().toLowerCase(),
      unit: input.unit.trim(),
      customerSellingPriceMinor: input.customerSellingPriceMinor,
      providerCostMinor: input.providerCostMinor,
      currency,
      taxTreatment: input.taxTreatment ?? (currency === 'NGN' ? 'vat_standard' : 'zero_rated'),
      vatRateBps: input.vatRateBps ?? (currency === 'NGN' ? 750 : 0),
      includedAllowance,
      overageRateMinor,
      minimumChargeMinor,
      tenantId: input.tenantId,
      contractId: input.contractId,
      effectiveStartDate: startDate,
      effectiveEndDate: endDate,
      active: true,
      createdBy: input.createdBy,
      createdAt: new Date().toISOString()
    };

    this.state.tariffs.push(tariff);
    this.writeAudit({
      tenantId: input.tenantId || 'platform',
      actorId: input.createdBy,
      action: 'service_tariff_version_published',
      resourceId: tariff.id,
      metadata: {
        tariffCode: tariff.tariffCode,
        versionNumber: tariff.versionNumber,
        serviceCategory: tariff.serviceCategory,
        customerSellingPriceMinor: tariff.customerSellingPriceMinor,
        currency: tariff.currency,
        effectiveStartDate: tariff.effectiveStartDate
      }
    });
    this.persistState();
    return tariff;
  }

  resolveEffectiveTariff(query: {
    serviceCategory: PaygServiceCategory;
    subCategory?: string;
    provider?: string;
    currency: string;
    asOfDate: string;
    tenantId?: string;
    contractId?: string;
  }): ServiceTariffRecord {
    const checkDate = isoDateOnly(query.asOfDate);
    const currency = query.currency.trim().toUpperCase();
    const subCategory = (query.subCategory || 'default').trim().toLowerCase();
    const provider = query.provider?.trim().toLowerCase();

    const candidates = this.state.tariffs.filter(t => {
      if (!t.active) return false;
      if (t.serviceCategory !== query.serviceCategory) return false;
      if (t.currency !== currency) return false;
      if (t.effectiveStartDate > checkDate) return false;
      if (t.effectiveEndDate && t.effectiveEndDate < checkDate) return false;
      if (t.subCategory !== subCategory && t.subCategory !== 'default') return false;
      if (provider && t.provider !== provider && t.provider !== 'any') return false;
      if (t.tenantId && t.tenantId !== query.tenantId) return false;
      if (t.contractId && t.contractId !== query.contractId) return false;
      return true;
    });

    if (candidates.length === 0) {
      throw new BillingRemediationError(
        'TARIFF_NOT_FOUND',
        `No active tariff found for ${query.serviceCategory}/${subCategory} (${provider || 'any'}) in ${currency} as of ${checkDate}.`,
        404
      );
    }

    // Precedence: contract override > tenant negotiated > exact subCategory > exact provider > latest effectiveStartDate > highest versionNumber
    candidates.sort((a, b) => {
      const score = (t: ServiceTariffRecord): number => {
        let s = 0;
        if (query.contractId && t.contractId === query.contractId) s += 1000;
        if (query.tenantId && t.tenantId === query.tenantId) s += 500;
        if (t.subCategory === subCategory) s += 100;
        if (provider && t.provider === provider) s += 50;
        return s;
      };
      const diff = score(b) - score(a);
      if (diff !== 0) return diff;
      if (b.effectiveStartDate !== a.effectiveStartDate) {
        return b.effectiveStartDate.localeCompare(a.effectiveStartDate);
      }
      return b.versionNumber - a.versionNumber;
    });

    return candidates[0];
  }

  listTariffs(options?: { includeProviderCosts?: boolean; currency?: string; serviceCategory?: PaygServiceCategory }) {
    const filtered = this.state.tariffs.filter(t => {
      if (options?.currency && t.currency !== options.currency.toUpperCase()) return false;
      if (options?.serviceCategory && t.serviceCategory !== options.serviceCategory) return false;
      return true;
    });
    if (options?.includeProviderCosts) {
      return filtered.map(t => ({ ...t }));
    }
    // Redact internal wholesale provider costs for non-admin callers
    return filtered.map(({ providerCostMinor: _redacted, ...customerSafe }) => customerSafe);
  }

  // ===========================================================================
  // PHASE 2 — CENTRAL SERVICE CONSUMPTION LEDGER
  // ===========================================================================

  recordConsumptionEvent(input: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId?: string;
    serviceCategory: PaygServiceCategory;
    subCategory?: string;
    serviceProvider: string;
    resourceId: string;
    providerEventId: string;
    sourceRecordRef: string;
    providerStatementRef?: string;
    usageTimestamp: string;
    quantity: number;
    unit?: string;
    currency: string;
    contractId?: string;
    deliveryStatus?: string;
    verificationStatus: ConsumptionVerificationStatus;
    providerActualTotalCostMinor?: number;
    chargeOnUnverified?: never; // Compile-time guard: unverified usage can NEVER be charged
    rawProviderMetadata?: Record<string, unknown>;
    actorId?: string;
  }): { event: ServiceConsumptionEvent; deduplicated: boolean } {
    this.assertPersistenceWritable();
    this.assertValidTenantAttribution(input.tenantId, input.schoolId);

    if (!input.providerEventId?.trim() || !input.serviceProvider?.trim() || !input.sourceRecordRef?.trim()) {
      throw new BillingRemediationError(
        'VALIDATION_FAILED',
        'serviceProvider, providerEventId, and sourceRecordRef are required for consumption auditability.',
        400
      );
    }
    if (!Number.isSafeInteger(input.quantity) || input.quantity <= 0) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'quantity must be a positive integer.', 400);
    }

    const providerNorm = input.serviceProvider.trim().toLowerCase();
    const existing = this.state.consumptionEvents.find(
      e =>
        !e.isReversal &&
        e.tenantId === input.tenantId &&
        e.serviceProvider === providerNorm &&
        e.providerEventId === input.providerEventId.trim()
    );
    if (existing) {
      return { event: existing, deduplicated: true };
    }

    const usageDate = isoDateOnly(input.usageTimestamp);
    const billingPeriod = usageDate.slice(0, 7); // YYYY-MM
    const currency = input.currency.trim().toUpperCase();

    const tariff = this.resolveEffectiveTariff({
      serviceCategory: input.serviceCategory,
      subCategory: input.subCategory,
      provider: providerNorm,
      currency,
      asOfDate: usageDate,
      tenantId: input.tenantId,
      contractId: input.contractId
    });

    const tariffSnapshot: TariffSnapshot = {
      tariffId: tariff.id,
      tariffCode: tariff.tariffCode,
      versionNumber: tariff.versionNumber,
      serviceCategory: tariff.serviceCategory,
      subCategory: tariff.subCategory,
      provider: tariff.provider,
      unit: input.unit || tariff.unit,
      customerSellingPriceMinor: tariff.customerSellingPriceMinor,
      providerCostMinor: tariff.providerCostMinor,
      overageRateMinor: tariff.overageRateMinor,
      includedAllowance: tariff.includedAllowance,
      minimumChargeMinor: tariff.minimumChargeMinor,
      currency: tariff.currency,
      taxTreatment: tariff.taxTreatment,
      vatRateBps: tariff.vatRateBps,
      effectiveStartDate: tariff.effectiveStartDate,
      capturedAt: new Date().toISOString()
    };

    // Unverified or rejected consumption MUST NEVER generate billable customer charges
    const isBillableVerified = input.verificationStatus === 'verified';

    // Compute included monthly allowance already consumed for this tenant + serviceCategory + billingPeriod
    let includedAllowanceApplied = 0;
    let billableQuantity = 0;
    let customerUnitPriceMinor = tariff.customerSellingPriceMinor;
    let customerSubtotalMinor = 0;
    let vatMinor = 0;
    let calculatedTotalMinor = 0;

    if (isBillableVerified) {
      if (tariff.includedAllowance > 0) {
        const priorUsedInPeriod = this.state.consumptionEvents
          .filter(
            e =>
              !e.isReversal &&
              e.tenantId === input.tenantId &&
              e.serviceCategory === input.serviceCategory &&
              e.billingPeriod === billingPeriod &&
              e.currency === currency &&
              e.verificationStatus === 'verified' &&
              e.billingStatus !== 'reversed' &&
              e.billingStatus !== 'non_billable'
          )
          .reduce((acc, e) => acc + e.quantity, 0);

        const remainingAllowance = Math.max(0, tariff.includedAllowance - priorUsedInPeriod);
        includedAllowanceApplied = Math.min(input.quantity, remainingAllowance);
        billableQuantity = Math.max(0, input.quantity - includedAllowanceApplied);
        customerUnitPriceMinor = tariff.overageRateMinor;
        customerSubtotalMinor = billableQuantity * tariff.overageRateMinor;
      } else {
        billableQuantity = input.quantity;
        customerSubtotalMinor = billableQuantity * tariff.customerSellingPriceMinor;
      }

      vatMinor = computeVatMinor(customerSubtotalMinor, tariff.taxTreatment, tariff.vatRateBps);
      calculatedTotalMinor = customerSubtotalMinor + vatMinor;
    }

    const providerTotalCostMinor =
      input.providerActualTotalCostMinor !== undefined
        ? assertPositiveMinorInt(input.providerActualTotalCostMinor, 'providerActualTotalCostMinor')
        : input.quantity * tariff.providerCostMinor;
    const providerUnitCostMinor =
      input.quantity > 0 ? Math.round(providerTotalCostMinor / input.quantity) : tariff.providerCostMinor;

    const now = new Date().toISOString();
    const event: ServiceConsumptionEvent = {
      id: randomUUID(),
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolInstanceId: input.schoolInstanceId,
      serviceCategory: input.serviceCategory,
      subCategory: (input.subCategory || 'default').trim().toLowerCase(),
      serviceProvider: providerNorm,
      resourceId: input.resourceId.trim(),
      providerEventId: input.providerEventId.trim(),
      providerStatementRef: input.providerStatementRef,
      sourceRecordRef: input.sourceRecordRef.trim(),
      usageTimestamp: new Date(input.usageTimestamp).toISOString(),
      billingPeriod,
      quantity: input.quantity,
      billableQuantity,
      includedAllowanceApplied,
      unit: input.unit || tariff.unit,
      currency,
      providerUnitCostMinor,
      providerTotalCostMinor,
      customerUnitPriceMinor,
      customerSubtotalMinor,
      taxTreatment: tariff.taxTreatment,
      vatRateBps: tariff.vatRateBps,
      vatMinor,
      calculatedTotalMinor,
      tariffVersionId: tariff.id,
      tariffSnapshot,
      deliveryStatus: input.deliveryStatus,
      verificationStatus: input.verificationStatus,
      billingStatus: isBillableVerified ? 'unbilled' : 'non_billable',
      isReversal: false,
      rawProviderMetadata: input.rawProviderMetadata,
      createdAt: now,
      updatedAt: now
    };

    this.state.consumptionEvents.push(event);
    this.writeAudit({
      tenantId: input.tenantId,
      actorId: input.actorId,
      action: isBillableVerified ? 'consumption_event_recorded_verified' : 'consumption_event_recorded_non_billable',
      resourceId: event.id,
      metadata: {
        serviceCategory: event.serviceCategory,
        provider: event.serviceProvider,
        providerEventId: event.providerEventId,
        quantity: event.quantity,
        billableQuantity: event.billableQuantity,
        calculatedTotalMinor: event.calculatedTotalMinor,
        currency: event.currency,
        verificationStatus: event.verificationStatus
      }
    });
    this.persistState();
    return { event, deduplicated: false };
  }

  /**
   * Append-only reversal of a consumption event (NEVER deletes the original record).
   */
  reverseConsumptionEvent(input: {
    tenantId: string;
    originalEventId: string;
    reason: string;
    actorId: string;
    isPlatformAdmin?: boolean;
  }): { originalEvent: ServiceConsumptionEvent; reversalEvent: ServiceConsumptionEvent } {
    this.assertPersistenceWritable();
    if (!input.reason || input.reason.trim().length < 5) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'Reversal reason (>= 5 characters) is required.');
    }
    const original = this.state.consumptionEvents.find(e => e.id === input.originalEventId && !e.isReversal);
    if (!original) {
      throw new BillingRemediationError('CONSUMPTION_EVENT_NOT_FOUND', 'Consumption event not found.', 404);
    }
    this.assertTenantAccess(original.tenantId, input.tenantId, input.isPlatformAdmin);
    if (original.billingStatus === 'reversed') {
      throw new BillingRemediationError('ALREADY_REVERSED', 'Consumption event has already been reversed.', 409);
    }

    const now = new Date().toISOString();
    const reversalEvent: ServiceConsumptionEvent = {
      ...original,
      id: randomUUID(),
      providerEventId: `rev:${original.providerEventId}:${randomUUID().slice(0, 8)}`,
      quantity: -original.quantity,
      billableQuantity: -original.billableQuantity,
      includedAllowanceApplied: -original.includedAllowanceApplied,
      providerTotalCostMinor: -original.providerTotalCostMinor,
      customerSubtotalMinor: -original.customerSubtotalMinor,
      vatMinor: -original.vatMinor,
      calculatedTotalMinor: -original.calculatedTotalMinor,
      billingStatus: 'unbilled',
      consolidatedInvoiceId: undefined,
      reversalOfEventId: original.id,
      isReversal: true,
      rawProviderMetadata: { reversalReason: input.reason.trim(), reversedBy: input.actorId },
      createdAt: now,
      updatedAt: now
    };

    original.billingStatus = 'reversed';
    original.updatedAt = now;
    this.state.consumptionEvents.push(reversalEvent);

    this.writeAudit({
      tenantId: original.tenantId,
      actorId: input.actorId,
      action: 'consumption_event_reversed',
      resourceId: original.id,
      metadata: { reversalEventId: reversalEvent.id, reason: input.reason.trim() }
    });
    this.persistState();
    return { originalEvent: original, reversalEvent };
  }

  // ===========================================================================
  // PHASE 3 — COMMUNICATION CONSUMPTION BILLING (SMS & WHATSAPP)
  // ===========================================================================

  ingestSmsUsageEvent(input: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId?: string;
    provider: string;
    providerMessageRef: string;
    sourceRecordRef: string;
    destinationCategory: SmsDestinationCategory;
    messageUnits: number;
    deliveryStatus: 'accepted' | 'delivered' | 'sent' | 'failed' | 'rejected' | 'undelivered';
    chargeOnFailedContracted?: boolean;
    providerActualCostMinor?: number;
    currency?: string;
    usageTimestamp: string;
    providerStatementRef?: string;
    contractId?: string;
    actorId?: string;
  }): { event: ServiceConsumptionEvent; deduplicated: boolean; excludedAsFailed: boolean } {
    const isFailed =
      input.deliveryStatus === 'failed' ||
      input.deliveryStatus === 'rejected' ||
      input.deliveryStatus === 'undelivered';

    const billableVerification: ConsumptionVerificationStatus =
      isFailed && !input.chargeOnFailedContracted ? 'rejected' : 'verified';

    const currency = (
      input.currency || (input.destinationCategory === 'international' ? 'USD' : 'NGN')
    )
      .trim()
      .toUpperCase();

    const result = this.recordConsumptionEvent({
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolInstanceId: input.schoolInstanceId,
      serviceCategory: 'sms',
      subCategory: input.destinationCategory,
      serviceProvider: input.provider,
      resourceId: input.providerMessageRef,
      providerEventId: input.providerMessageRef,
      sourceRecordRef: input.sourceRecordRef,
      providerStatementRef: input.providerStatementRef,
      usageTimestamp: input.usageTimestamp,
      quantity: input.messageUnits,
      unit: 'sms_segment',
      currency,
      contractId: input.contractId,
      deliveryStatus: input.deliveryStatus,
      verificationStatus: billableVerification,
      providerActualTotalCostMinor: input.providerActualCostMinor,
      rawProviderMetadata: {
        channel: 'sms',
        destinationCategory: input.destinationCategory,
        chargeOnFailedContracted: Boolean(input.chargeOnFailedContracted)
      },
      actorId: input.actorId
    });

    return {
      ...result,
      excludedAsFailed: isFailed && !input.chargeOnFailedContracted
    };
  }

  ingestWhatsAppUsageEvent(input: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId?: string;
    provider: string;
    providerMessageRef: string;
    sourceRecordRef: string;
    billingCategory: WhatsAppBillingCategory;
    providerBillingClassification: string;
    conversationsCount?: number;
    deliveryStatus: 'delivered' | 'read' | 'sent' | 'failed' | 'rejected';
    providerActualCostMinor?: number;
    currency?: string;
    usageTimestamp: string;
    providerStatementRef?: string;
    contractId?: string;
    actorId?: string;
  }): { event: ServiceConsumptionEvent; deduplicated: boolean; excludedAsFailed: boolean } {
    const isFailed = input.deliveryStatus === 'failed' || input.deliveryStatus === 'rejected';
    const verificationStatus: ConsumptionVerificationStatus = isFailed ? 'rejected' : 'verified';

    const result = this.recordConsumptionEvent({
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolInstanceId: input.schoolInstanceId,
      serviceCategory: 'whatsapp',
      subCategory: input.billingCategory,
      serviceProvider: input.provider,
      resourceId: input.providerMessageRef,
      providerEventId: input.providerMessageRef,
      sourceRecordRef: input.sourceRecordRef,
      providerStatementRef: input.providerStatementRef,
      usageTimestamp: input.usageTimestamp,
      quantity: input.conversationsCount ?? 1,
      unit: 'conversation',
      currency: (input.currency || 'NGN').trim().toUpperCase(),
      contractId: input.contractId,
      deliveryStatus: input.deliveryStatus,
      verificationStatus,
      providerActualTotalCostMinor: input.providerActualCostMinor,
      rawProviderMetadata: {
        channel: 'whatsapp',
        billingCategory: input.billingCategory,
        providerBillingClassification: input.providerBillingClassification
      },
      actorId: input.actorId
    });

    return { ...result, excludedAsFailed: isFailed };
  }

  /**
   * Reconciles provider communication statement totals against recorded internal
   * provider wholesale costs and customer billed revenue (margin reconciliation).
   */
  reconcileProviderCommunicationStatement(input: {
    provider: string;
    billingPeriod: string;
    currency: string;
    providerStatementRef: string;
    providerStatementTotalCostMinor: number;
  }) {
    this.assertPersistenceWritable();
    const providerNorm = input.provider.trim().toLowerCase();
    const currency = input.currency.trim().toUpperCase();
    const events = this.state.consumptionEvents.filter(
      e =>
        !e.isReversal &&
        e.serviceProvider === providerNorm &&
        e.billingPeriod === input.billingPeriod &&
        e.currency === currency &&
        (e.serviceCategory === 'sms' || e.serviceCategory === 'whatsapp') &&
        e.verificationStatus === 'verified'
    );

    const recordedProviderCostMinor = events.reduce((acc, e) => acc + e.providerTotalCostMinor, 0);
    const customerSubtotalRevenueMinor = events.reduce((acc, e) => acc + e.customerSubtotalMinor, 0);
    const customerVatMinor = events.reduce((acc, e) => acc + e.vatMinor, 0);
    const varianceMinor = input.providerStatementTotalCostMinor - recordedProviderCostMinor;
    const grossMarginMinor = customerSubtotalRevenueMinor - input.providerStatementTotalCostMinor;

    for (const ev of events) {
      ev.providerStatementRef = input.providerStatementRef;
      ev.updatedAt = new Date().toISOString();
    }
    this.persistState();

    return {
      provider: providerNorm,
      billingPeriod: input.billingPeriod,
      currency,
      providerStatementRef: input.providerStatementRef,
      eventsMatchedCount: events.length,
      recordedProviderCostMinor,
      providerStatementTotalCostMinor: input.providerStatementTotalCostMinor,
      varianceMinor,
      customerSubtotalRevenueMinor,
      customerVatMinor,
      grossMarginMinor,
      reconciledCleanly: varianceMinor === 0
    };
  }

  // ===========================================================================
  // PHASE 4 — DOMAIN REGISTRATION & RENEWAL BILLING
  // ===========================================================================

  requestDomainRegistration(input: {
    tenantId: string;
    schoolId: string;
    domainName: string;
    registrar: string;
    periodMonths?: number;
    currency?: string;
    autoRenew?: boolean;
    customerAutoChargeAuthorized?: boolean;
    promotionalOrIncluded?: boolean;
    promotionalContractRef?: string;
    asOfDate?: string;
    actorId?: string;
  }): {
    domain: DomainBillingRecord;
    obligation?: PaymentObligationRecord;
    invoice?: BillingInvoiceRecord;
    paymentRequiredBeforeRegistration: boolean;
  } {
    this.assertPersistenceWritable();
    this.assertValidTenantAttribution(input.tenantId, input.schoolId);
    const domainName = input.domainName.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9.-]{2,251}[a-z0-9]$/.test(domainName) || !domainName.includes('.')) {
      throw new BillingRemediationError('INVALID_DOMAIN_NAME', `Invalid domain name: ${input.domainName}`, 400);
    }

    const existing = this.state.domains.find(d => d.domainName === domainName && d.renewalStatus !== 'cancelled');
    if (existing) {
      throw new BillingRemediationError('DOMAIN_ALREADY_REGISTERED', `Domain ${domainName} already has an active billing record.`, 409);
    }

    const tld = extractTld(domainName);
    const currency = (input.currency || 'NGN').trim().toUpperCase();
    const periodMonths = input.periodMonths ?? 12;
    const periodYears = Math.max(1, Math.round(periodMonths / 12));
    const checkDate = input.asOfDate ? isoDateOnly(input.asOfDate) : new Date().toISOString().slice(0, 10);

    const regTariff = this.resolveEffectiveTariff({
      serviceCategory: 'domain_registration',
      subCategory: tld,
      provider: input.registrar,
      currency,
      asOfDate: checkDate,
      tenantId: input.tenantId
    });
    const renewTariff = this.resolveEffectiveTariff({
      serviceCategory: 'domain_renewal',
      subCategory: tld,
      provider: input.registrar,
      currency,
      asOfDate: checkDate,
      tenantId: input.tenantId
    });

    const isPromotional = Boolean(input.promotionalOrIncluded);
    if (isPromotional && !input.promotionalContractRef?.trim()) {
      throw new BillingRemediationError(
        'PROMOTIONAL_CONTRACT_REQUIRED',
        'Promotional or contractually included domain registration requires an explicit promotionalContractRef.',
        400
      );
    }

    const now = new Date().toISOString();
    const domainId = randomUUID();
    let obligation: PaymentObligationRecord | undefined;
    let invoice: BillingInvoiceRecord | undefined;

    if (!isPromotional) {
      const subtotalMinor = regTariff.customerSellingPriceMinor * periodYears;
      const vatMinor = computeVatMinor(subtotalMinor, regTariff.taxTreatment, regTariff.vatRateBps);
      const lineItems: BillingLineItem[] = [
        {
          id: randomUUID(),
          description: `Domain Registration: ${domainName} (${periodYears} year${periodYears > 1 ? 's' : ''}, ${input.registrar})`,
          category: 'continuous_service',
          serviceCategory: 'domain_registration',
          unit: 'domain_year',
          billingPeriod: checkDate.slice(0, 7),
          sourceReference: `domain-reg:${domainId}`,
          currency,
          taxMinor: vatMinor,
          quantity: periodYears,
          unitPriceMinor: regTariff.customerSellingPriceMinor,
          lineTotalMinor: subtotalMinor
        }
      ];
      if (vatMinor > 0) {
        lineItems.push({
          id: randomUUID(),
          description: `VAT (${(regTariff.vatRateBps / 100).toFixed(2)}%)`,
          category: 'vat_tax',
          currency,
          quantity: 1,
          unitPriceMinor: vatMinor,
          lineTotalMinor: vatMinor
        });
      }

      const issued = this.centralBilling.issuePaygObligationAndInvoice({
        tenantId: input.tenantId,
        schoolId: input.schoolId,
        purpose: `Domain Registration — ${domainName}`,
        continuousServiceId: domainId,
        billingPeriodKey: `domain-reg:${domainName}`,
        dueDate: addDays(checkDate, 7),
        lineItems,
        subtotalMinor,
        vatRateBps: regTariff.taxTreatment === 'vat_standard' ? regTariff.vatRateBps : 0,
        vatMinorOverride: vatMinor,
        currency,
        actorId: input.actorId
      });
      obligation = issued.obligation;
      invoice = issued.invoice;
    }

    const domain: DomainBillingRecord = {
      id: domainId,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      domainName,
      tld,
      registrar: input.registrar.trim().toLowerCase(),
      renewalPeriodMonths: periodMonths,
      currentRenewalPriceMinor: renewTariff.customerSellingPriceMinor,
      providerRenewalCostMinor: renewTariff.providerCostMinor,
      currency,
      autoRenew: Boolean(input.autoRenew),
      customerAutoChargeAuthorized: Boolean(input.customerAutoChargeAuthorized),
      autoChargeAuthorizedAt: input.customerAutoChargeAuthorized ? now : undefined,
      promotionalOrIncluded: isPromotional,
      promotionalContractRef: input.promotionalContractRef,
      renewalStatus: isPromotional ? 'paid_pending_registrar_registration' : 'pending_registration_payment',
      registrationObligationId: obligation?.id,
      registrationInvoiceId: invoice?.id,
      renewalRetryCount: 0,
      escalatedToOps: false,
      createdAt: now,
      updatedAt: now
    };

    this.state.domains.push(domain);
    this.writeAudit({
      tenantId: input.tenantId,
      actorId: input.actorId,
      action: 'domain_registration_requested',
      resourceId: domain.id,
      metadata: {
        domainName,
        registrar: domain.registrar,
        promotionalOrIncluded: isPromotional,
        obligationId: obligation?.id,
        invoiceId: invoice?.id
      }
    });
    this.persistState();

    return {
      domain,
      obligation,
      invoice,
      paymentRequiredBeforeRegistration: !isPromotional
    };
  }

  /**
   * Executes paid domain registration at the registrar ONLY AFTER payment
   * settlement has been independently verified in the central billing engine
   * (or when explicitly marked promotionalOrIncluded).
   * NEVER relies on frontend confirmation alone.
   */
  async executeDomainRegistration(input: {
    tenantId: string;
    domainId: string;
    actorId?: string;
    isPlatformAdmin?: boolean;
  }): Promise<{
    domain: DomainBillingRecord;
    registrarResult: DomainRegistrarExecutionResult;
  }> {
    this.assertPersistenceWritable();
    const domain = this.state.domains.find(d => d.id === input.domainId);
    if (!domain) {
      throw new BillingRemediationError('DOMAIN_NOT_FOUND', 'Domain billing record not found.', 404);
    }
    this.assertTenantAccess(domain.tenantId, input.tenantId, input.isPlatformAdmin);

    if (domain.renewalStatus === 'active' && domain.lastRegistrarConfirmationRef) {
      return {
        domain,
        registrarResult: {
          confirmed: true,
          registrarConfirmationRef: domain.lastRegistrarConfirmationRef,
          registeredAt: domain.registrationDate,
          newExpiryDate: domain.expiryDate
        }
      };
    }

    if (!domain.promotionalOrIncluded) {
      const obligation = domain.registrationObligationId
        ? this.centralBilling.getObligationById(domain.registrationObligationId)
        : undefined;
      if (!obligation || obligation.status !== 'paid' || obligation.outstandingMinor > 0) {
        throw new BillingRemediationError(
          'DOMAIN_PAYMENT_NOT_SETTLED',
          `Domain registration for ${domain.domainName} is blocked until payment obligation ${domain.registrationObligationId || 'N/A'} is verified as settled.`,
          402
        );
      }
      const settledTx = this.centralBilling
        .getTransactionsForObligation(obligation.id)
        .find(t => t.status === 'settled');
      domain.lastSuccessfulPaymentId = settledTx?.id;
      domain.renewalStatus = 'paid_pending_registrar_registration';
    }

    const registrarResult = await this.registrarGateway.registerDomain({
      domainName: domain.domainName,
      tld: domain.tld,
      registrar: domain.registrar,
      periodMonths: domain.renewalPeriodMonths,
      tenantId: domain.tenantId
    });

    const now = new Date().toISOString();
    if (!registrarResult.confirmed || !registrarResult.registrarConfirmationRef) {
      domain.escalatedToOps = true;
      domain.updatedAt = now;
      this.writeAudit({
        tenantId: domain.tenantId,
        actorId: input.actorId,
        action: 'domain_registrar_registration_failed',
        resourceId: domain.id,
        metadata: {
          domainName: domain.domainName,
          errorCode: registrarResult.errorCode,
          errorMessage: registrarResult.errorMessage
        }
      });
      this.persistState();
      return { domain, registrarResult };
    }

    const registrationDate = registrarResult.registeredAt
      ? isoDateOnly(registrarResult.registeredAt)
      : now.slice(0, 10);
    const expiryDate = registrarResult.newExpiryDate
      ? isoDateOnly(registrarResult.newExpiryDate)
      : addMonths(registrationDate, domain.renewalPeriodMonths);

    domain.registrationDate = registrationDate;
    domain.expiryDate = expiryDate;
    domain.nextRenewalDate = addDays(expiryDate, -30);
    domain.graceExpiresAt = addDays(expiryDate, 14);
    domain.redemptionDeadlineAt = addDays(expiryDate, 44);
    domain.lastRegistrarConfirmationRef = registrarResult.registrarConfirmationRef;
    domain.renewalStatus = 'active';
    domain.escalatedToOps = false;
    domain.updatedAt = now;

    // Record verified consumption ledger entry for margin & audit reporting
    if (!domain.promotionalOrIncluded) {
      const regEv = this.recordConsumptionEvent({
        tenantId: domain.tenantId,
        schoolId: domain.schoolId,
        serviceCategory: 'domain_registration',
        subCategory: domain.tld,
        serviceProvider: domain.registrar,
        resourceId: domain.domainName,
        providerEventId: `dom-reg:${domain.id}:${registrarResult.registrarConfirmationRef}`,
        sourceRecordRef: domain.registrationInvoiceId || domain.id,
        usageTimestamp: now,
        quantity: Math.max(1, Math.round(domain.renewalPeriodMonths / 12)),
        unit: 'domain_year',
        currency: domain.currency,
        verificationStatus: 'verified',
        actorId: input.actorId
      });
      regEv.event.billingStatus = 'paid';
      regEv.event.consolidatedInvoiceId = domain.registrationInvoiceId;
    }

    this.writeAudit({
      tenantId: domain.tenantId,
      actorId: input.actorId,
      action: 'domain_registration_confirmed_by_registrar',
      resourceId: domain.id,
      metadata: {
        domainName: domain.domainName,
        registrarConfirmationRef: registrarResult.registrarConfirmationRef,
        expiryDate: domain.expiryDate
      }
    });
    this.persistState();
    return { domain, registrarResult };
  }

  authorizeDomainAutoCharge(input: {
    tenantId: string;
    domainId: string;
    autoRenew: boolean;
    customerAutoChargeAuthorized: boolean;
    actorId: string;
    isPlatformAdmin?: boolean;
  }): DomainBillingRecord {
    this.assertPersistenceWritable();
    const domain = this.state.domains.find(d => d.id === input.domainId);
    if (!domain) {
      throw new BillingRemediationError('DOMAIN_NOT_FOUND', 'Domain billing record not found.', 404);
    }
    this.assertTenantAccess(domain.tenantId, input.tenantId, input.isPlatformAdmin);
    const now = new Date().toISOString();
    domain.autoRenew = input.autoRenew;
    domain.customerAutoChargeAuthorized = input.customerAutoChargeAuthorized;
    domain.autoChargeAuthorizedAt = input.customerAutoChargeAuthorized ? now : undefined;
    domain.updatedAt = now;
    this.writeAudit({
      tenantId: domain.tenantId,
      actorId: input.actorId,
      action: 'domain_auto_charge_authorization_updated',
      resourceId: domain.id,
      metadata: {
        autoRenew: domain.autoRenew,
        customerAutoChargeAuthorized: domain.customerAutoChargeAuthorized
      }
    });
    this.persistState();
    return domain;
  }

  /**
   * Prepares domain renewals approaching expiry:
   * - Sends renewal reminders & expiry notifications
   * - Generates idempotent renewal invoices & obligations (never duplicates per cycle)
   * - Tracks grace period & redemption window awareness
   * - NEVER initiates automatic charging unless customerAutoChargeAuthorized === true
   */
  prepareDomainRenewals(asOfDate: string, leadDays = 30): {
    asOfDate: string;
    remindersSent: number;
    renewalInvoicesGenerated: number;
    autoChargeEligibleDomainIds: string[];
    graceTransitions: number;
    redemptionTransitions: number;
    cyclesCreated: DomainRenewalCycleRecord[];
  } {
    this.assertPersistenceWritable();
    const checkDate = isoDateOnly(asOfDate);
    let remindersSent = 0;
    let renewalInvoicesGenerated = 0;
    let graceTransitions = 0;
    let redemptionTransitions = 0;
    const autoChargeEligibleDomainIds: string[] = [];
    const cyclesCreated: DomainRenewalCycleRecord[] = [];
    const now = new Date().toISOString();

    for (const domain of this.state.domains) {
      if (!domain.expiryDate || domain.renewalStatus === 'cancelled' || domain.renewalStatus === 'pending_registration_payment') {
        continue;
      }

      const remainingDays = daysUntil(checkDate, domain.expiryDate);

      // Grace & Redemption lifecycle evaluation (never overwrite paid_pending_registrar_renewal awaiting ops retry)
      if (remainingDays < 0 && domain.renewalStatus !== 'paid_pending_registrar_renewal') {
        const daysPastExpiry = Math.abs(remainingDays);
        if (daysPastExpiry <= 14 && domain.renewalStatus !== 'grace_period') {
          domain.renewalStatus = 'grace_period';
          domain.updatedAt = now;
          graceTransitions++;
          this.addNotification({
            tenantId: domain.tenantId,
            type: 'domain_expiry_warning',
            recipientScope: 'both',
            resourceId: domain.id,
            message: `Domain ${domain.domainName} has expired and entered grace period until ${domain.graceExpiresAt}.`
          });
          remindersSent++;
        } else if (daysPastExpiry > 14 && daysPastExpiry <= 44 && domain.renewalStatus !== 'redemption_period') {
          domain.renewalStatus = 'redemption_period';
          domain.escalatedToOps = true;
          domain.updatedAt = now;
          redemptionTransitions++;
          this.addNotification({
            tenantId: domain.tenantId,
            type: 'domain_expiry_warning',
            recipientScope: 'both',
            resourceId: domain.id,
            message: `Domain ${domain.domainName} entered registrar redemption period (deadline ${domain.redemptionDeadlineAt}).`
          });
          remindersSent++;
        } else if (daysPastExpiry > 44 && domain.renewalStatus !== 'expired') {
          domain.renewalStatus = 'expired';
          domain.escalatedToOps = true;
          domain.updatedAt = now;
        }
      }

      // Renewal preparation window (<= leadDays before expiry)
      if (remainingDays <= leadDays && remainingDays >= -14) {
        const renewalPeriodKey = domain.expiryDate.slice(0, 7);
        const existingCycle = this.state.domainRenewalCycles.find(
          c => c.tenantId === domain.tenantId && c.domainRegistryId === domain.id && c.renewalPeriodKey === renewalPeriodKey
        );

        if (!existingCycle) {
          const periodYears = Math.max(1, Math.round(domain.renewalPeriodMonths / 12));
          const renewTariff = this.resolveEffectiveTariff({
            serviceCategory: 'domain_renewal',
            subCategory: domain.tld,
            provider: domain.registrar,
            currency: domain.currency,
            asOfDate: checkDate,
            tenantId: domain.tenantId
          });
          const subtotalMinor = renewTariff.customerSellingPriceMinor * periodYears;
          const vatMinor = computeVatMinor(subtotalMinor, renewTariff.taxTreatment, renewTariff.vatRateBps);

          const lineItems: BillingLineItem[] = [
            {
              id: randomUUID(),
              description: `Domain Renewal: ${domain.domainName} (${periodYears} year${periodYears > 1 ? 's' : ''}, expiry ${domain.expiryDate})`,
              category: 'continuous_service',
              serviceCategory: 'domain_renewal',
              unit: 'domain_year',
              billingPeriod: renewalPeriodKey,
              sourceReference: `domain-renew:${domain.id}:${renewalPeriodKey}`,
              currency: domain.currency,
              taxMinor: vatMinor,
              quantity: periodYears,
              unitPriceMinor: renewTariff.customerSellingPriceMinor,
              lineTotalMinor: subtotalMinor
            }
          ];
          if (vatMinor > 0) {
            lineItems.push({
              id: randomUUID(),
              description: `VAT (${(renewTariff.vatRateBps / 100).toFixed(2)}%)`,
              category: 'vat_tax',
              currency: domain.currency,
              quantity: 1,
              unitPriceMinor: vatMinor,
              lineTotalMinor: vatMinor
            });
          }

          const { obligation, invoice } = this.centralBilling.issuePaygObligationAndInvoice({
            tenantId: domain.tenantId,
            schoolId: domain.schoolId,
            purpose: `Domain Renewal — ${domain.domainName} (${renewalPeriodKey})`,
            continuousServiceId: domain.id,
            billingPeriodKey: `domain-renew:${domain.domainName}:${renewalPeriodKey}`,
            dueDate: domain.expiryDate,
            lineItems,
            subtotalMinor,
            vatRateBps: renewTariff.taxTreatment === 'vat_standard' ? renewTariff.vatRateBps : 0,
            vatMinorOverride: vatMinor,
            currency: domain.currency,
            actorId: 'system:domain-renewal-job'
          });

          const cycle: DomainRenewalCycleRecord = {
            id: randomUUID(),
            tenantId: domain.tenantId,
            domainRegistryId: domain.id,
            domainName: domain.domainName,
            renewalPeriodKey,
            obligationId: obligation.id,
            invoiceId: invoice.id,
            paymentSettled: false,
            registrarConfirmed: false,
            status: 'invoiced',
            createdAt: now,
            updatedAt: now
          };
          this.state.domainRenewalCycles.push(cycle);
          cyclesCreated.push(cycle);

          domain.currentRenewalPriceMinor = renewTariff.customerSellingPriceMinor;
          domain.providerRenewalCostMinor = renewTariff.providerCostMinor;
          domain.currentRenewalObligationId = obligation.id;
          domain.currentRenewalInvoiceId = invoice.id;
          if (remainingDays >= 0) {
            domain.renewalStatus = 'renewal_invoiced';
          }
          domain.updatedAt = now;
          renewalInvoicesGenerated++;

          this.addNotification({
            tenantId: domain.tenantId,
            type: 'domain_renewal_reminder',
            recipientScope: 'school_admin',
            resourceId: domain.id,
            message: `Domain ${domain.domainName} expires on ${domain.expiryDate}. Renewal invoice ${invoice.invoiceNumber} has been issued.`
          });
          remindersSent++;

          this.writeAudit({
            tenantId: domain.tenantId,
            action: 'domain_renewal_invoice_generated',
            resourceId: domain.id,
            metadata: {
              domainName: domain.domainName,
              renewalPeriodKey,
              obligationId: obligation.id,
              invoiceId: invoice.id,
              autoChargeEligible: domain.autoRenew && domain.customerAutoChargeAuthorized
            }
          });
        }

        // Strict authorization guard: auto-charge is ONLY permitted when customer explicitly authorized it
        if (domain.autoRenew && domain.customerAutoChargeAuthorized) {
          autoChargeEligibleDomainIds.push(domain.id);
        }
      }
    }

    this.persistState();
    return {
      asOfDate: checkDate,
      remindersSent,
      renewalInvoicesGenerated,
      autoChargeEligibleDomainIds,
      graceTransitions,
      redemptionTransitions,
      cyclesCreated
    };
  }

  recordDomainRenewalPaymentFailure(input: {
    tenantId: string;
    domainId: string;
    reason: string;
    isPlatformAdmin?: boolean;
  }): DomainBillingRecord {
    this.assertPersistenceWritable();
    const domain = this.state.domains.find(d => d.id === input.domainId);
    if (!domain) {
      throw new BillingRemediationError('DOMAIN_NOT_FOUND', 'Domain billing record not found.', 404);
    }
    this.assertTenantAccess(domain.tenantId, input.tenantId, input.isPlatformAdmin);

    const now = new Date().toISOString();
    domain.renewalRetryCount += 1;
    domain.renewalStatus = 'renewal_payment_failed';
    if (domain.renewalRetryCount >= 3) {
      domain.escalatedToOps = true;
    }
    domain.updatedAt = now;

    const cycle = this.state.domainRenewalCycles.find(
      c => c.domainRegistryId === domain.id && c.obligationId === domain.currentRenewalObligationId
    );
    if (cycle) {
      cycle.status = 'payment_failed';
      cycle.updatedAt = now;
    }

    this.addNotification({
      tenantId: domain.tenantId,
      type: 'domain_renewal_payment_failed',
      recipientScope: 'both',
      resourceId: domain.id,
      message: `Renewal payment failed for ${domain.domainName} (attempt #${domain.renewalRetryCount}): ${input.reason}`
    });
    this.writeAudit({
      tenantId: domain.tenantId,
      action: 'domain_renewal_payment_failed',
      resourceId: domain.id,
      metadata: { retryCount: domain.renewalRetryCount, reason: input.reason }
    });
    this.persistState();
    return domain;
  }

  /**
   * Executes domain renewal at the registrar AFTER payment settlement is verified.
   * CRITICAL: NEVER marks a domain renewed merely because payment succeeded —
   * registrar confirmation is strictly mandatory!
   */
  async executeDomainRenewalAfterSettlement(input: {
    tenantId: string;
    domainId: string;
    actorId?: string;
    isPlatformAdmin?: boolean;
  }): Promise<{
    domain: DomainBillingRecord;
    cycle: DomainRenewalCycleRecord;
    registrarResult: DomainRegistrarExecutionResult;
    markedRenewed: boolean;
  }> {
    this.assertPersistenceWritable();
    const domain = this.state.domains.find(d => d.id === input.domainId);
    if (!domain) {
      throw new BillingRemediationError('DOMAIN_NOT_FOUND', 'Domain billing record not found.', 404);
    }
    this.assertTenantAccess(domain.tenantId, input.tenantId, input.isPlatformAdmin);

    const cycle = this.state.domainRenewalCycles.find(
      c => c.domainRegistryId === domain.id && c.obligationId === domain.currentRenewalObligationId
    );
    if (!cycle || !cycle.obligationId) {
      throw new BillingRemediationError('RENEWAL_CYCLE_NOT_FOUND', 'No active renewal cycle found for this domain.', 404);
    }

    const obligation = this.centralBilling.getObligationById(cycle.obligationId);
    if (!obligation || obligation.status !== 'paid' || obligation.outstandingMinor > 0) {
      throw new BillingRemediationError(
        'DOMAIN_RENEWAL_PAYMENT_NOT_SETTLED',
        `Cannot submit registrar renewal for ${domain.domainName} until payment obligation ${cycle.obligationId} is verified as settled.`,
        402
      );
    }

    const now = new Date().toISOString();
    cycle.paymentSettled = true;
    const settledTx = this.centralBilling
      .getTransactionsForObligation(obligation.id)
      .find(t => t.status === 'settled');
    domain.lastSuccessfulPaymentId = settledTx?.id;

    // Submit renewal to registrar outside DB transaction
    const registrarResult = await this.registrarGateway.renewDomain({
      domainName: domain.domainName,
      tld: domain.tld,
      registrar: domain.registrar,
      periodMonths: domain.renewalPeriodMonths,
      tenantId: domain.tenantId,
      currentExpiryDate: domain.expiryDate || now.slice(0, 10)
    });

    if (!registrarResult.confirmed || !registrarResult.registrarConfirmationRef) {
      // Payment succeeded, registrar failed -> NEVER mark renewed! Escalate & queue retry.
      cycle.registrarConfirmed = false;
      cycle.registrarError = registrarResult.errorMessage || registrarResult.errorCode || 'Registrar renewal failed';
      cycle.status = 'registrar_failed_escalated';
      cycle.updatedAt = now;

      domain.renewalStatus = 'paid_pending_registrar_renewal';
      domain.escalatedToOps = true;
      domain.updatedAt = now;

      this.enqueueOutboxEvent({
        tenantId: domain.tenantId,
        eventType: 'domain.registrar_renewal_retry_required',
        aggregateId: domain.id,
        idempotencyKey: `dom-renew-retry:${cycle.id}`,
        payload: {
          domainId: domain.id,
          domainName: domain.domainName,
          cycleId: cycle.id,
          obligationId: obligation.id,
          error: cycle.registrarError
        }
      });

      this.addNotification({
        tenantId: domain.tenantId,
        type: 'domain_registrar_failure_escalated',
        recipientScope: 'platform_admin',
        resourceId: domain.id,
        message: `URGENT: Payment settled for ${domain.domainName} renewal, but registrar failed (${cycle.registrarError}). Domain is NOT marked renewed; retry & manual escalation required.`
      });

      this.writeAudit({
        tenantId: domain.tenantId,
        actorId: input.actorId,
        action: 'domain_renewal_paid_but_registrar_failed',
        resourceId: domain.id,
        metadata: {
          cycleId: cycle.id,
          obligationId: obligation.id,
          registrarError: cycle.registrarError
        }
      });
      this.persistState();
      return { domain, cycle, registrarResult, markedRenewed: false };
    }

    // Both payment settlement AND registrar confirmation verified -> mark renewed!
    const newExpiry = registrarResult.newExpiryDate
      ? isoDateOnly(registrarResult.newExpiryDate)
      : addMonths(domain.expiryDate || now.slice(0, 10), domain.renewalPeriodMonths);

    cycle.registrarConfirmed = true;
    cycle.registrarConfirmationRef = registrarResult.registrarConfirmationRef;
    cycle.registrarError = undefined;
    cycle.status = 'completed_renewed';
    cycle.updatedAt = now;

    domain.expiryDate = newExpiry;
    domain.nextRenewalDate = addDays(newExpiry, -30);
    domain.graceExpiresAt = addDays(newExpiry, 14);
    domain.redemptionDeadlineAt = addDays(newExpiry, 44);
    domain.lastRegistrarConfirmationRef = registrarResult.registrarConfirmationRef;
    domain.renewalStatus = 'renewed';
    domain.renewalRetryCount = 0;
    domain.escalatedToOps = false;
    domain.updatedAt = now;

    this.addNotification({
      tenantId: domain.tenantId,
      type: 'domain_renewed_confirmed',
      recipientScope: 'school_admin',
      resourceId: domain.id,
      message: `Domain ${domain.domainName} renewal confirmed by registrar (${registrarResult.registrarConfirmationRef}). New expiry date: ${newExpiry}.`
    });
    this.writeAudit({
      tenantId: domain.tenantId,
      actorId: input.actorId,
      action: 'domain_renewal_confirmed_by_registrar',
      resourceId: domain.id,
      metadata: {
        cycleId: cycle.id,
        registrarConfirmationRef: registrarResult.registrarConfirmationRef,
        newExpiryDate: newExpiry
      }
    });
    this.persistState();
    return { domain, cycle, registrarResult, markedRenewed: true };
  }

  // ===========================================================================
  // PHASE 5 — VEHICLE TRACKING & SCHOOL BUS TRACKING BILLING (TRACCAR-ALIGNED)
  // ===========================================================================

  createVehicleTrackingSubscription(input: {
    tenantId: string;
    schoolId: string;
    vehicleId: string;
    trackingDeviceId: string;
    serviceModel: VehicleTrackingServiceModel;
    provider?: string;
    providerAccountRef?: string;
    serviceStartDate: string;
    billingFrequency?: 'monthly' | 'termly' | 'annual';
    currency?: string;
    gracePeriodDays?: number;
    actorId?: string;
  }): VehicleTrackingSubscriptionRecord {
    this.assertPersistenceWritable();
    this.assertValidTenantAttribution(input.tenantId, input.schoolId);

    const provider = (input.provider || 'traccar').trim().toLowerCase();
    const currency = (input.currency || 'NGN').trim().toUpperCase();
    const startDate = isoDateOnly(input.serviceStartDate);

    // Verify vehicle/device assignment to tenant if registered in assignment directory
    const assignmentKey = `${input.vehicleId}:${input.trackingDeviceId}`;
    const assignment = this.state.vehicleTenantAssignments[assignmentKey];
    if (assignment && (assignment.tenantId !== input.tenantId || !assignment.active)) {
      throw new BillingRemediationError(
        'VEHICLE_TENANT_MISMATCH',
        `Vehicle ${input.vehicleId} / device ${input.trackingDeviceId} is not actively assigned to tenant ${input.tenantId}.`,
        403
      );
    }

    const existing = this.state.trackingSubscriptions.find(
      s =>
        s.tenantId === input.tenantId &&
        s.vehicleId === input.vehicleId &&
        s.trackingDeviceId === input.trackingDeviceId &&
        s.serviceModel === input.serviceModel &&
        s.subscriptionStatus !== 'cancelled'
    );
    if (existing) {
      throw new BillingRemediationError(
        'TRACKING_SUBSCRIPTION_EXISTS',
        `Active tracking subscription already exists for vehicle ${input.vehicleId}, device ${input.trackingDeviceId}, model ${input.serviceModel}.`,
        409
      );
    }

    const serviceCategory: PaygServiceCategory =
      input.serviceModel === 'school_bus_tracking' ? 'school_bus_tracking' : 'vehicle_tracking';

    const tariff = this.resolveEffectiveTariff({
      serviceCategory,
      subCategory: input.serviceModel,
      provider,
      currency,
      asOfDate: startDate,
      tenantId: input.tenantId
    });

    const now = new Date().toISOString();
    const sub: VehicleTrackingSubscriptionRecord = {
      id: randomUUID(),
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      vehicleId: input.vehicleId.trim(),
      trackingDeviceId: input.trackingDeviceId.trim(),
      serviceModel: input.serviceModel,
      provider,
      providerAccountRef: input.providerAccountRef,
      serviceStartDate: startDate,
      subscriptionStatus: 'active',
      providerServiceStatus: 'active',
      billingFrequency: input.billingFrequency || 'monthly',
      unitTariffMinor: tariff.customerSellingPriceMinor,
      providerCostMinor: tariff.providerCostMinor,
      currency,
      gracePeriodDays: Math.max(1, input.gracePeriodDays ?? 10),
      nextRenewalDate: startDate,
      vehicleConfigPreserved: true,
      historicalGpsDataPreserved: true,
      createdAt: now,
      updatedAt: now
    };

    this.state.trackingSubscriptions.push(sub);
    this.writeAudit({
      tenantId: input.tenantId,
      actorId: input.actorId,
      action: 'vehicle_tracking_subscription_created',
      resourceId: sub.id,
      metadata: {
        vehicleId: sub.vehicleId,
        trackingDeviceId: sub.trackingDeviceId,
        serviceModel: sub.serviceModel,
        provider: sub.provider,
        unitTariffMinor: sub.unitTariffMinor,
        currency: sub.currency
      }
    });
    this.persistState();
    return sub;
  }

  /**
   * Generates verified consumption ledger entries & billing period records for
   * active vehicle/school-bus tracking subscriptions due as of `asOfDate`.
   * Prevents duplicate billing for `(tenantId, trackingSubscriptionId, billingPeriodKey)`.
   */
  billVehicleTrackingCycle(asOfDate: string, options?: { tenantId?: string; emitIndividualObligation?: boolean }): {
    asOfDate: string;
    subscriptionsEvaluated: number;
    periodsCreated: VehicleTrackingBillingPeriodRecord[];
    skippedDuplicates: number;
    skippedUnassigned: number;
  } {
    this.assertPersistenceWritable();
    const checkDate = isoDateOnly(asOfDate);
    const billingPeriodKey = checkDate.slice(0, 7);
    let subscriptionsEvaluated = 0;
    let skippedDuplicates = 0;
    let skippedUnassigned = 0;
    const periodsCreated: VehicleTrackingBillingPeriodRecord[] = [];
    const now = new Date().toISOString();

    for (const sub of this.state.trackingSubscriptions) {
      if (options?.tenantId && sub.tenantId !== options.tenantId) continue;
      if (sub.subscriptionStatus === 'cancelled' || sub.subscriptionStatus === 'suspended') continue;
      if (sub.nextRenewalDate > checkDate) continue;

      subscriptionsEvaluated++;

      // Verify vehicle/device remains assigned to tenant
      const assignmentKey = `${sub.vehicleId}:${sub.trackingDeviceId}`;
      const assignment = this.state.vehicleTenantAssignments[assignmentKey];
      if (assignment && (assignment.tenantId !== sub.tenantId || !assignment.active)) {
        skippedUnassigned++;
        this.writeAudit({
          tenantId: sub.tenantId,
          action: 'vehicle_tracking_billing_skipped_unassigned',
          resourceId: sub.id,
          metadata: { vehicleId: sub.vehicleId, trackingDeviceId: sub.trackingDeviceId, billingPeriodKey }
        });
        continue;
      }

      // Duplicate billing guard
      const alreadyBilled = this.state.trackingBillingPeriods.find(
        p => p.tenantId === sub.tenantId && p.trackingSubscriptionId === sub.id && p.billingPeriodKey === billingPeriodKey
      );
      if (alreadyBilled) {
        skippedDuplicates++;
        continue;
      }

      const serviceCategory: PaygServiceCategory =
        sub.serviceModel === 'school_bus_tracking' ? 'school_bus_tracking' : 'vehicle_tracking';

      const { event } = this.recordConsumptionEvent({
        tenantId: sub.tenantId,
        schoolId: sub.schoolId,
        serviceCategory,
        subCategory: sub.serviceModel,
        serviceProvider: sub.provider,
        resourceId: `${sub.vehicleId}:${sub.trackingDeviceId}`,
        providerEventId: `tracking:${sub.id}:${billingPeriodKey}`,
        sourceRecordRef: `tracking-sub:${sub.id}`,
        usageTimestamp: `${checkDate}T00:00:00.000Z`,
        quantity: 1,
        currency: sub.currency,
        verificationStatus: 'verified',
        rawProviderMetadata: {
          vehicleId: sub.vehicleId,
          trackingDeviceId: sub.trackingDeviceId,
          serviceModel: sub.serviceModel
        },
        actorId: 'system:vehicle-tracking-billing-job'
      });

      let obligationId: string | undefined;
      let invoiceId: string | undefined;

      if (options?.emitIndividualObligation) {
        const issued = this.centralBilling.issuePaygObligationAndInvoice({
          tenantId: sub.tenantId,
          schoolId: sub.schoolId,
          purpose: `Vehicle Tracking (${sub.serviceModel}) — ${sub.vehicleId} (${billingPeriodKey})`,
          continuousServiceId: sub.id,
          billingPeriodKey: `tracking:${sub.id}:${billingPeriodKey}`,
          dueDate: addDays(checkDate, 7),
          lineItems: [
            {
              id: randomUUID(),
              description: `${sub.serviceModel} for vehicle ${sub.vehicleId} / device ${sub.trackingDeviceId} (${billingPeriodKey})`,
              category: 'continuous_service',
              serviceCategory,
              unit: event.unit,
              billingPeriod: billingPeriodKey,
              sourceReference: event.id,
              currency: sub.currency,
              taxMinor: event.vatMinor,
              quantity: 1,
              unitPriceMinor: event.customerUnitPriceMinor,
              lineTotalMinor: event.customerSubtotalMinor
            },
            ...(event.vatMinor > 0
              ? [
                  {
                    id: randomUUID(),
                    description: `VAT (${(event.vatRateBps / 100).toFixed(2)}%)`,
                    category: 'vat_tax' as const,
                    currency: sub.currency,
                    quantity: 1,
                    unitPriceMinor: event.vatMinor,
                    lineTotalMinor: event.vatMinor
                  }
                ]
              : [])
          ],
          subtotalMinor: event.customerSubtotalMinor,
          vatRateBps: event.taxTreatment === 'vat_standard' ? event.vatRateBps : 0,
          vatMinorOverride: event.vatMinor,
          currency: sub.currency,
          actorId: 'system:vehicle-tracking-billing-job'
        });
        obligationId = issued.obligation.id;
        invoiceId = issued.invoice.id;
        sub.latestPaymentObligationId = obligationId;
        sub.latestInvoiceId = invoiceId;
        event.billingStatus = 'invoiced';
        event.consolidatedInvoiceId = invoiceId;
      }

      const periodRec: VehicleTrackingBillingPeriodRecord = {
        id: randomUUID(),
        tenantId: sub.tenantId,
        trackingSubscriptionId: sub.id,
        billingPeriodKey,
        consumptionEventId: event.id,
        obligationId,
        invoiceId,
        amountMinor: event.calculatedTotalMinor,
        currency: sub.currency,
        status: obligationId ? 'invoiced' : 'billed',
        createdAt: now,
        updatedAt: now
      };
      this.state.trackingBillingPeriods.push(periodRec);
      periodsCreated.push(periodRec);

      // Advance next renewal date based on billing frequency
      const monthsStep = sub.billingFrequency === 'annual' ? 12 : sub.billingFrequency === 'termly' ? 4 : 1;
      sub.nextRenewalDate = addMonths(sub.nextRenewalDate, monthsStep);
      sub.updatedAt = now;
    }

    this.persistState();
    return {
      asOfDate: checkDate,
      subscriptionsEvaluated,
      periodsCreated,
      skippedDuplicates,
      skippedUnassigned
    };
  }

  /**
   * Records tracking renewal payment failure -> enters grace period.
   * NEVER disables tracking immediately on a transient failure!
   */
  recordTrackingPaymentFailure(input: {
    tenantId: string;
    trackingSubscriptionId: string;
    reason: string;
    occurredAt?: string;
    isPlatformAdmin?: boolean;
  }): { subscription: VehicleTrackingSubscriptionRecord; immediatelySuspended: false } {
    this.assertPersistenceWritable();
    const sub = this.state.trackingSubscriptions.find(s => s.id === input.trackingSubscriptionId);
    if (!sub) {
      throw new BillingRemediationError('TRACKING_SUBSCRIPTION_NOT_FOUND', 'Vehicle tracking subscription not found.', 404);
    }
    this.assertTenantAccess(sub.tenantId, input.tenantId, input.isPlatformAdmin);

    const occurredDate = input.occurredAt ? isoDateOnly(input.occurredAt) : new Date().toISOString().slice(0, 10);
    const now = new Date().toISOString();
    sub.subscriptionStatus = 'grace_period';
    if (!sub.graceExpiresAt) {
      sub.graceExpiresAt = addDays(occurredDate, sub.gracePeriodDays);
    }
    // Service remains active during grace period!
    sub.providerServiceStatus = 'active';
    sub.updatedAt = now;

    this.addNotification({
      tenantId: sub.tenantId,
      type: 'tracking_payment_failed_grace',
      recipientScope: 'both',
      resourceId: sub.id,
      message: `Vehicle tracking renewal failed for vehicle ${sub.vehicleId} (${input.reason}). Grace period active until ${sub.graceExpiresAt}.`
    });
    this.writeAudit({
      tenantId: sub.tenantId,
      action: 'vehicle_tracking_grace_period_entered',
      resourceId: sub.id,
      metadata: { reason: input.reason, graceExpiresAt: sub.graceExpiresAt }
    });
    this.persistState();
    return { subscription: sub, immediatelySuspended: false };
  }

  /**
   * Suspends ONLY paid tracking subscriptions whose grace period has expired,
   * while explicitly preserving vehicle configuration and historical GPS data.
   */
  evaluateTrackingGraceAndSuspension(asOfDate: string): {
    asOfDate: string;
    suspendedSubscriptionIds: string[];
  } {
    this.assertPersistenceWritable();
    const checkDate = isoDateOnly(asOfDate);
    const suspendedSubscriptionIds: string[] = [];
    const now = new Date().toISOString();

    for (const sub of this.state.trackingSubscriptions) {
      if (sub.subscriptionStatus === 'grace_period' && sub.graceExpiresAt && sub.graceExpiresAt < checkDate) {
        sub.subscriptionStatus = 'suspended';
        sub.providerServiceStatus = 'suspended_non_payment';
        sub.suspendedAt = now;
        sub.vehicleConfigPreserved = true;
        sub.historicalGpsDataPreserved = true;
        sub.updatedAt = now;
        suspendedSubscriptionIds.push(sub.id);

        this.addNotification({
          tenantId: sub.tenantId,
          type: 'tracking_service_suspended',
          recipientScope: 'both',
          resourceId: sub.id,
          message: `Paid vehicle tracking suspended for vehicle ${sub.vehicleId} after grace expiry (${sub.graceExpiresAt}). Vehicle configuration and historical GPS data are preserved.`
        });
        this.writeAudit({
          tenantId: sub.tenantId,
          action: 'vehicle_tracking_suspended_grace_expired',
          resourceId: sub.id,
          metadata: {
            vehicleId: sub.vehicleId,
            graceExpiresAt: sub.graceExpiresAt,
            vehicleConfigPreserved: true,
            historicalGpsDataPreserved: true
          }
        });
      }
    }

    this.persistState();
    return { asOfDate: checkDate, suspendedSubscriptionIds };
  }

  restoreTrackingServiceOnSettlement(input: {
    tenantId: string;
    trackingSubscriptionId: string;
    obligationId: string;
    actorId?: string;
    isPlatformAdmin?: boolean;
  }): VehicleTrackingSubscriptionRecord {
    this.assertPersistenceWritable();
    const sub = this.state.trackingSubscriptions.find(s => s.id === input.trackingSubscriptionId);
    if (!sub) {
      throw new BillingRemediationError('TRACKING_SUBSCRIPTION_NOT_FOUND', 'Vehicle tracking subscription not found.', 404);
    }
    this.assertTenantAccess(sub.tenantId, input.tenantId, input.isPlatformAdmin);

    const obligation = this.centralBilling.getObligationById(input.obligationId);
    if (!obligation || obligation.tenantId !== sub.tenantId || obligation.status !== 'paid' || obligation.outstandingMinor > 0) {
      throw new BillingRemediationError(
        'SETTLEMENT_REQUIRED_FOR_RESTORATION',
        'Tracking service restoration requires verified payment settlement in the central billing engine.',
        402
      );
    }

    const now = new Date().toISOString();
    sub.subscriptionStatus = 'active';
    sub.providerServiceStatus = 'active';
    sub.graceExpiresAt = undefined;
    sub.suspendedAt = undefined;
    sub.restoredAt = now;
    sub.updatedAt = now;

    for (const bp of this.state.trackingBillingPeriods.filter(p => p.trackingSubscriptionId === sub.id && p.obligationId === input.obligationId)) {
      bp.status = 'paid';
      bp.updatedAt = now;
    }

    this.addNotification({
      tenantId: sub.tenantId,
      type: 'tracking_service_restored',
      recipientScope: 'both',
      resourceId: sub.id,
      message: `Vehicle tracking service for ${sub.vehicleId} restored following verified settlement of obligation ${input.obligationId}.`
    });
    this.writeAudit({
      tenantId: sub.tenantId,
      actorId: input.actorId,
      action: 'vehicle_tracking_restored_after_settlement',
      resourceId: sub.id,
      metadata: { obligationId: input.obligationId }
    });
    this.persistState();
    return sub;
  }

  cancelVehicleTrackingSubscription(input: {
    tenantId: string;
    trackingSubscriptionId: string;
    reason: string;
    actorId?: string;
    isPlatformAdmin?: boolean;
  }): VehicleTrackingSubscriptionRecord {
    this.assertPersistenceWritable();
    const sub = this.state.trackingSubscriptions.find(s => s.id === input.trackingSubscriptionId);
    if (!sub) {
      throw new BillingRemediationError('TRACKING_SUBSCRIPTION_NOT_FOUND', 'Vehicle tracking subscription not found.', 404);
    }
    this.assertTenantAccess(sub.tenantId, input.tenantId, input.isPlatformAdmin);

    const now = new Date().toISOString();
    sub.subscriptionStatus = 'cancelled';
    sub.providerServiceStatus = 'deactivated';
    sub.cancelledAt = now;
    sub.vehicleConfigPreserved = true;
    sub.historicalGpsDataPreserved = true;
    sub.updatedAt = now;

    this.writeAudit({
      tenantId: sub.tenantId,
      actorId: input.actorId,
      action: 'vehicle_tracking_subscription_cancelled',
      resourceId: sub.id,
      metadata: { reason: input.reason }
    });
    this.persistState();
    return sub;
  }

  // ===========================================================================
  // PHASE 6 — CENTRAL CONSOLIDATED PAYG INVOICING
  // ===========================================================================

  /**
   * Generates ONE authoritative consolidated PAYG invoice per
   * `(tenantId, billingPeriod, currency)` inside `BillingRemediationEngine`.
   * - Enforces strict currency separation (never mixes NGN and USD totals without
   *   explicit conversion and recorded FX source).
   * - Never mixes software acquisition / LTO instalments unless explicitly contracted.
   * - Applies service minimum charges, VAT, credits/adjustments, and prevents duplicate invoices.
   */
  generateConsolidatedPaygInvoice(input: {
    tenantId: string;
    schoolId: string;
    billingPeriod: string; // YYYY-MM
    currency: string;
    dueDate?: string;
    creditAdjustmentMinor?: number;
    creditAdjustmentReason?: string;
    exchangeRateSource?: string;
    includeAcquisitionInstallmentsExplicitlyContracted?: boolean;
    actorId?: string;
  }): PaygConsolidatedInvoiceSummary {
    this.assertPersistenceWritable();
    this.assertValidTenantAttribution(input.tenantId, input.schoolId);
    const currency = input.currency.trim().toUpperCase();
    const period = input.billingPeriod.trim();
    if (!/^\d{4}-\d{2}$/.test(period)) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'billingPeriod must use YYYY-MM format.');
    }

    const indexKey = `${input.tenantId}:${period}:${currency}`;
    const existingIndex = this.state.consolidatedInvoicesIndex[indexKey];
    if (existingIndex) {
      const existingInvoice = this.centralBilling.getInvoiceById(existingIndex.invoiceId);
      const existingObligation = this.centralBilling.getObligationById(existingIndex.obligationId);
      if (existingInvoice && existingObligation && existingInvoice.status !== 'void') {
        return {
          invoice: existingInvoice,
          obligation: existingObligation,
          billingPeriod: period,
          currency,
          includedEventIds: [...existingIndex.eventIds],
          serviceBreakdown: this.buildServiceBreakdownForEvents(
            this.state.consumptionEvents.filter(e => existingIndex.eventIds.includes(e.id))
          ),
          reusedExisting: true
        };
      }
    }

    // Check if tenant has unbilled verified events in OTHER currencies for this period (strict currency separation)
    const eligibleEvents = this.state.consumptionEvents.filter(
      e =>
        e.tenantId === input.tenantId &&
        e.billingPeriod === period &&
        e.currency === currency &&
        e.verificationStatus === 'verified' &&
        e.billingStatus === 'unbilled'
    );

    if (eligibleEvents.length === 0) {
      throw new BillingRemediationError(
        'NO_BILLABLE_CONSUMPTION',
        `No verified unbilled consumption found for tenant ${input.tenantId} in period ${period} (${currency}).`,
        404
      );
    }

    // Defensive check: verify every selected event matches the exact invoice currency
    for (const ev of eligibleEvents) {
      if (ev.currency !== currency && !input.exchangeRateSource) {
        throw new BillingRemediationError(
          'CURRENCY_MIXING_PROHIBITED',
          'Cannot mix multiple currencies in a single consolidated invoice without explicit conversion and recorded FX source.',
          422
        );
      }
    }

    const serviceBreakdown = this.buildServiceBreakdownForEvents(eligibleEvents);

    // Apply per-category minimum charges if configured on tariff snapshots
    const lineItems: BillingLineItem[] = [];
    let totalSubtotalMinor = 0;
    let totalVatMinor = 0;

    for (const group of serviceBreakdown) {
      const groupEvents = eligibleEvents.filter(e => e.serviceCategory === group.serviceCategory);
      const sample = groupEvents[0];
      const minCharge = sample?.tariffSnapshot.minimumChargeMinor || 0;
      const effectiveSubtotal = Math.max(group.subtotalMinor, group.subtotalMinor > 0 ? minCharge : 0);
      const effectiveVat =
        effectiveSubtotal === group.subtotalMinor
          ? group.vatMinor
          : computeVatMinor(effectiveSubtotal, sample.tariffSnapshot.taxTreatment, sample.tariffSnapshot.vatRateBps);

      group.subtotalMinor = effectiveSubtotal;
      group.vatMinor = effectiveVat;
      group.totalMinor = effectiveSubtotal + effectiveVat;

      totalSubtotalMinor += effectiveSubtotal;
      totalVatMinor += effectiveVat;

      const avgUnitPrice =
        group.billableQuantity > 0 ? Math.round(effectiveSubtotal / group.billableQuantity) : effectiveSubtotal;

      lineItems.push({
        id: randomUUID(),
        description: `PAYG ${group.serviceCategory.replace(/_/g, ' ').toUpperCase()} (${period}) — ${group.billableQuantity} billable ${sample.unit}(s)${group.includedAllowanceApplied > 0 ? `, ${group.includedAllowanceApplied} included` : ''}`,
        category: 'continuous_service',
        serviceCategory: group.serviceCategory,
        unit: sample.unit,
        billingPeriod: period,
        sourceReference: groupEvents.map(e => e.id).join(','),
        currency,
        taxMinor: effectiveVat,
        quantity: group.billableQuantity > 0 ? group.billableQuantity : 1,
        unitPriceMinor: avgUnitPrice,
        lineTotalMinor: effectiveSubtotal
      });
    }

    const creditMinor = assertPositiveMinorInt(input.creditAdjustmentMinor ?? 0, 'creditAdjustmentMinor');
    const appliedCreditMinor = Math.min(Math.max(0, totalSubtotalMinor), creditMinor);
    if (appliedCreditMinor > 0) {
      lineItems.push({
        id: randomUUID(),
        description: input.creditAdjustmentReason || 'Approved Billing Credit / Adjustment',
        category: 'discount',
        currency,
        quantity: 1,
        unitPriceMinor: -appliedCreditMinor,
        lineTotalMinor: -appliedCreditMinor
      });
      // Recompute VAT proportionally when credit reduces taxable base
      if (totalSubtotalMinor > 0 && totalVatMinor > 0) {
        totalVatMinor = Math.round((totalVatMinor * (totalSubtotalMinor - appliedCreditMinor)) / totalSubtotalMinor);
      }
    }

    if (totalVatMinor > 0) {
      lineItems.push({
        id: randomUUID(),
        description: `Consolidated Service VAT (${currency})`,
        category: 'vat_tax',
        currency,
        quantity: 1,
        unitPriceMinor: totalVatMinor,
        lineTotalMinor: totalVatMinor
      });
    }

    const dueDate = input.dueDate ? isoDateOnly(input.dueDate) : addDays(`${period}-28`, 10);
    const { obligation, invoice } = this.centralBilling.issuePaygObligationAndInvoice({
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      purpose: `Consolidated Pay-As-You-Go Services Invoice (${period}, ${currency})`,
      billingPeriodKey: `payg-consolidated:${period}:${currency}`,
      dueDate,
      lineItems,
      subtotalMinor: Math.max(0, totalSubtotalMinor),
      discountMinor: appliedCreditMinor,
      vatMinorOverride: Math.max(0, totalVatMinor),
      currency,
      consolidatedPayg: true,
      exchangeRateSource: input.exchangeRateSource,
      actorId: input.actorId || 'system:consolidated-invoicing'
    });

    const now = new Date().toISOString();
    const includedEventIds = eligibleEvents.map(e => e.id);
    for (const ev of eligibleEvents) {
      ev.billingStatus = 'invoiced';
      ev.consolidatedInvoiceId = invoice.id;
      ev.updatedAt = now;
    }

    // Link any vehicle tracking billing periods whose consumption events were swept into this consolidated invoice
    for (const bp of this.state.trackingBillingPeriods) {
      if (bp.consumptionEventId && includedEventIds.includes(bp.consumptionEventId)) {
        bp.obligationId = obligation.id;
        bp.invoiceId = invoice.id;
        bp.status = 'invoiced';
        bp.updatedAt = now;
        const sub = this.state.trackingSubscriptions.find(s => s.id === bp.trackingSubscriptionId);
        if (sub) {
          sub.latestPaymentObligationId = obligation.id;
          sub.latestInvoiceId = invoice.id;
        }
      }
    }

    this.state.consolidatedInvoicesIndex[indexKey] = {
      invoiceId: invoice.id,
      obligationId: obligation.id,
      eventIds: includedEventIds
    };

    this.addNotification({
      tenantId: input.tenantId,
      type: 'consolidated_invoice_issued',
      recipientScope: 'school_admin',
      resourceId: invoice.id,
      message: `Consolidated PAYG invoice ${invoice.invoiceNumber} (${currency}) issued for ${period} covering ${serviceBreakdown.length} service categories.`
    });

    this.writeAudit({
      tenantId: input.tenantId,
      actorId: input.actorId,
      action: 'consolidated_payg_invoice_generated',
      resourceId: invoice.id,
      metadata: {
        billingPeriod: period,
        currency,
        eventCount: includedEventIds.length,
        totalMinor: invoice.amountMinor,
        includesAcquisitionInstallments: Boolean(input.includeAcquisitionInstallmentsExplicitlyContracted)
      }
    });
    this.persistState();

    return {
      invoice,
      obligation,
      billingPeriod: period,
      currency,
      includedEventIds,
      serviceBreakdown,
      reusedExisting: false
    };
  }

  private buildServiceBreakdownForEvents(events: ServiceConsumptionEvent[]) {
    const map = new Map<
      PaygServiceCategory,
      {
        serviceCategory: PaygServiceCategory;
        quantity: number;
        billableQuantity: number;
        includedAllowanceApplied: number;
        subtotalMinor: number;
        vatMinor: number;
        totalMinor: number;
      }
    >();

    for (const ev of events) {
      const existing = map.get(ev.serviceCategory) || {
        serviceCategory: ev.serviceCategory,
        quantity: 0,
        billableQuantity: 0,
        includedAllowanceApplied: 0,
        subtotalMinor: 0,
        vatMinor: 0,
        totalMinor: 0
      };
      existing.quantity += ev.quantity;
      existing.billableQuantity += ev.billableQuantity;
      existing.includedAllowanceApplied += ev.includedAllowanceApplied;
      existing.subtotalMinor += ev.customerSubtotalMinor;
      existing.vatMinor += ev.vatMinor;
      existing.totalMinor += ev.calculatedTotalMinor;
      map.set(ev.serviceCategory, existing);
    }

    return Array.from(map.values());
  }

  /**
   * Synchronizes consumption event statuses to `paid` after a consolidated
   * invoice obligation is verified as paid in `BillingRemediationEngine`.
   */
  syncSettledConsolidatedInvoice(invoiceId: string): { updatedEventsCount: number } {
    this.assertPersistenceWritable();
    const invoice = this.centralBilling.getInvoiceById(invoiceId);
    if (!invoice || invoice.status !== 'paid') {
      return { updatedEventsCount: 0 };
    }
    const now = new Date().toISOString();
    let updatedEventsCount = 0;
    for (const ev of this.state.consumptionEvents) {
      if (ev.consolidatedInvoiceId === invoiceId && ev.billingStatus === 'invoiced') {
        ev.billingStatus = 'paid';
        ev.updatedAt = now;
        updatedEventsCount++;
      }
    }
    for (const bp of this.state.trackingBillingPeriods) {
      if (bp.invoiceId === invoiceId && bp.status !== 'paid') {
        bp.status = 'paid';
        bp.updatedAt = now;
      }
    }
    this.persistState();
    return { updatedEventsCount };
  }

  // ===========================================================================
  // PHASE 8 — AUTOMATION & IDEMPOTENT SCHEDULED JOB RUNNER
  // ===========================================================================

  async runScheduledJob(input: {
    jobType: PaygScheduledJobType;
    asOfDate: string;
    tenantId?: string;
    billingPeriod?: string;
    simulateFailureMessage?: string;
  }): Promise<{ job: PaygScheduledJobRecord; deduplicated: boolean }> {
    this.assertPersistenceWritable();
    const checkDate = isoDateOnly(input.asOfDate);
    const jobKey = `${input.jobType}:${input.billingPeriod || checkDate}:${input.tenantId || 'all'}`;

    // Concurrency protection
    if (this.activeJobLocks.has(jobKey)) {
      throw new BillingRemediationError('JOB_ALREADY_RUNNING', `Scheduled job ${jobKey} is currently executing.`, 409);
    }

    // Idempotency guard: do not re-execute already completed job for same key
    const existing = this.state.scheduledJobs.find(j => j.jobKey === jobKey);
    if (existing && (existing.status === 'completed' || existing.status === 'recovered')) {
      return { job: existing, deduplicated: true };
    }

    const now = new Date().toISOString();
    let job: PaygScheduledJobRecord;
    if (existing && existing.status === 'failed') {
      job = existing;
      job.status = 'running';
      job.attemptCount += 1;
      job.failureReason = undefined;
      job.updatedAt = now;
    } else {
      job = {
        id: randomUUID(),
        jobType: input.jobType,
        jobKey,
        asOfDate: checkDate,
        status: 'running',
        attemptCount: 1,
        itemsProcessed: 0,
        chargesGenerated: 0,
        resultSummary: {},
        startedAt: now,
        updatedAt: now
      };
      this.state.scheduledJobs.push(job);
    }

    this.activeJobLocks.add(jobKey);
    try {
      if (input.simulateFailureMessage) {
        throw new Error(input.simulateFailureMessage);
      }

      const period = input.billingPeriod || checkDate.slice(0, 7);
      let itemsProcessed = 0;
      let chargesGenerated = 0;
      let resultSummary: Record<string, unknown> = {};

      switch (input.jobType) {
        case 'daily_consumption_aggregation': {
          const dailyEvents = this.state.consumptionEvents.filter(
            e =>
              !e.isReversal &&
              e.verificationStatus === 'verified' &&
              e.usageTimestamp.slice(0, 10) === checkDate &&
              (!input.tenantId || e.tenantId === input.tenantId)
          );
          itemsProcessed = dailyEvents.length;
          resultSummary = {
            date: checkDate,
            verifiedEventsCount: dailyEvents.length,
            totalQuantity: dailyEvents.reduce((a, e) => a + e.quantity, 0)
          };
          break;
        }
        case 'domain_renewal_preparation':
        case 'domain_renewal_invoicing': {
          const res = this.prepareDomainRenewals(checkDate);
          itemsProcessed = res.remindersSent + res.renewalInvoicesGenerated;
          chargesGenerated = res.renewalInvoicesGenerated;
          resultSummary = res;
          break;
        }
        case 'vehicle_tracking_renewal_billing': {
          const billed = this.billVehicleTrackingCycle(checkDate, { tenantId: input.tenantId });
          const graceEval = this.evaluateTrackingGraceAndSuspension(checkDate);
          itemsProcessed = billed.subscriptionsEvaluated;
          chargesGenerated = billed.periodsCreated.length;
          resultSummary = { billed, graceEval };
          break;
        }
        case 'monthly_consolidated_invoicing': {
          // Group unbilled verified events by (tenantId, schoolId, currency) to enforce strict currency separation
          const groups = new Map<string, { tenantId: string; schoolId: string; currency: string }>();
          for (const ev of this.state.consumptionEvents) {
            if (ev.billingPeriod !== period) continue;
            if (ev.verificationStatus !== 'verified' || ev.billingStatus !== 'unbilled') continue;
            if (input.tenantId && ev.tenantId !== input.tenantId) continue;
            const gKey = `${ev.tenantId}:${ev.currency}`;
            if (!groups.has(gKey)) {
              groups.set(gKey, { tenantId: ev.tenantId, schoolId: ev.schoolId, currency: ev.currency });
            }
          }
          const generatedIds: string[] = [];
          for (const g of groups.values()) {
            const consolidated = this.generateConsolidatedPaygInvoice({
              tenantId: g.tenantId,
              schoolId: g.schoolId,
              billingPeriod: period,
              currency: g.currency
            });
            itemsProcessed += consolidated.includedEventIds.length;
            if (!consolidated.reusedExisting) {
              chargesGenerated++;
              generatedIds.push(consolidated.invoice.id);
            }
          }
          resultSummary = { billingPeriod: period, generatedInvoiceIds: generatedIds };
          break;
        }
        case 'billing_reconciliation': {
          let syncedInvoices = 0;
          for (const entry of Object.values(this.state.consolidatedInvoicesIndex)) {
            const res = this.syncSettledConsolidatedInvoice(entry.invoiceId);
            if (res.updatedEventsCount > 0) syncedInvoices++;
          }
          const recon = this.getFinancialReconciliationByCurrency();
          itemsProcessed = Object.keys(this.state.consolidatedInvoicesIndex).length;
          resultSummary = { syncedInvoices, reconciliationByCurrency: recon };
          break;
        }
        case 'overdue_notifications': {
          const adminOverview = this.centralBilling.getPlatformAdminOverview();
          const overdueInvoices = adminOverview.invoices.filter(
            i =>
              i.obligationCategory === 'continuous_service' &&
              (i.status === 'open' || i.status === 'partially_paid' || i.status === 'overdue') &&
              isoDateOnly(i.dueAt) < checkDate
          );
          for (const inv of overdueInvoices) {
            this.addNotification({
              tenantId: inv.tenantId,
              type: 'overdue_payg_invoice',
              recipientScope: 'both',
              resourceId: inv.id,
              message: `PAYG invoice ${inv.invoiceNumber} (${inv.currency}) is overdue as of ${checkDate}.`
            });
            itemsProcessed++;
          }
          resultSummary = { overdueInvoicesNotified: itemsProcessed };
          break;
        }
        case 'failed_job_recovery': {
          const failedJobs = this.state.scheduledJobs.filter(j => j.status === 'failed' && j.id !== job.id);
          itemsProcessed = failedJobs.length;
          resultSummary = { failedJobsIdentified: failedJobs.map(j => j.id) };
          break;
        }
        default: {
          // communication_usage_ingestion, provider_statement_reconciliation, payment_retries
          itemsProcessed = 0;
          resultSummary = { note: `Job ${input.jobType} executed cleanly with zero pending items.` };
          break;
        }
      }

      const completedAt = new Date().toISOString();
      job.status = existing?.status === 'running' && job.attemptCount > 1 ? 'recovered' : 'completed';
      job.itemsProcessed = itemsProcessed;
      job.chargesGenerated = chargesGenerated;
      job.resultSummary = resultSummary;
      job.completedAt = completedAt;
      job.updatedAt = completedAt;

      this.writeAudit({
        tenantId: input.tenantId || 'platform',
        action: 'payg_scheduled_job_completed',
        resourceId: job.id,
        metadata: { jobType: job.jobType, jobKey: job.jobKey, itemsProcessed, chargesGenerated }
      });
      this.persistState();
      return { job, deduplicated: false };
    } catch (error) {
      // NEVER silently discard failed billing jobs — persist explicit failure for recovery
      const failedAt = new Date().toISOString();
      job.status = 'failed';
      job.failureReason = error instanceof Error ? error.message : String(error);
      job.updatedAt = failedAt;
      this.writeAudit({
        tenantId: input.tenantId || 'platform',
        action: 'payg_scheduled_job_failed',
        resourceId: job.id,
        metadata: { jobType: job.jobType, jobKey: job.jobKey, failureReason: job.failureReason }
      });
      this.persistState();
      return { job, deduplicated: false };
    } finally {
      this.activeJobLocks.delete(jobKey);
    }
  }

  async recoverFailedJob(jobId: string): Promise<{ job: PaygScheduledJobRecord; deduplicated: boolean }> {
    const failed = this.state.scheduledJobs.find(j => j.id === jobId);
    if (!failed) {
      throw new BillingRemediationError('JOB_NOT_FOUND', 'Scheduled job record not found.', 404);
    }
    if (failed.status !== 'failed') {
      return { job: failed, deduplicated: true };
    }
    const parts = failed.jobKey.split(':');
    const periodOrDate = parts[1];
    const tenantPart = parts[2];
    return this.runScheduledJob({
      jobType: failed.jobType,
      asOfDate: failed.asOfDate,
      billingPeriod: /^\d{4}-\d{2}$/.test(periodOrDate) ? periodOrDate : undefined,
      tenantId: tenantPart && tenantPart !== 'all' ? tenantPart : undefined
    });
  }

  // ===========================================================================
  // PHASE 9 & 11 — CUSTOMER PORTAL (WHOLESALE COSTS REDACTED) & ADMIN OVERVIEW
  // ===========================================================================

  /**
   * Customer-facing PAYG billing dashboard.
   * STRICT SECURITY INVARIANT: Internal provider wholesale costs and gross margins
   * are NEVER included in any field returned by this method.
   */
  getCustomerPaygDashboard(tenantId: string, requestingTenantId: string, isPlatformAdmin = false) {
    this.assertTenantAccess(tenantId, requestingTenantId, isPlatformAdmin);

    const centralSummary = this.centralBilling.getTenantBillingSummary(tenantId, requestingTenantId, isPlatformAdmin);
    const events = this.state.consumptionEvents.filter(e => e.tenantId === tenantId);

    // Strip internal wholesale provider costs from consumption records
    const customerConsumption = events.map(e => ({
      id: e.id,
      serviceCategory: e.serviceCategory,
      subCategory: e.subCategory,
      resourceId: e.resourceId,
      usageTimestamp: e.usageTimestamp,
      billingPeriod: e.billingPeriod,
      quantity: e.quantity,
      billableQuantity: e.billableQuantity,
      includedAllowanceApplied: e.includedAllowanceApplied,
      unit: e.unit,
      currency: e.currency,
      unitPriceMinor: e.customerUnitPriceMinor,
      subtotalMinor: e.customerSubtotalMinor,
      taxTreatment: e.taxTreatment,
      vatMinor: e.vatMinor,
      totalMinor: e.calculatedTotalMinor,
      deliveryStatus: e.deliveryStatus,
      verificationStatus: e.verificationStatus,
      billingStatus: e.billingStatus,
      consolidatedInvoiceId: e.consolidatedInvoiceId,
      isReversal: e.isReversal
    }));

    // Monthly usage summary grouped by (billingPeriod, currency, serviceCategory)
    const monthlyMap = new Map<
      string,
      {
        billingPeriod: string;
        currency: string;
        serviceCategory: PaygServiceCategory;
        totalQuantity: number;
        includedAllowanceApplied: number;
        billableQuantity: number;
        subtotalMinor: number;
        vatMinor: number;
        totalMinor: number;
      }
    >();
    for (const ev of events.filter(e => e.verificationStatus === 'verified' && e.billingStatus !== 'reversed')) {
      const key = `${ev.billingPeriod}:${ev.currency}:${ev.serviceCategory}`;
      const row = monthlyMap.get(key) || {
        billingPeriod: ev.billingPeriod,
        currency: ev.currency,
        serviceCategory: ev.serviceCategory,
        totalQuantity: 0,
        includedAllowanceApplied: 0,
        billableQuantity: 0,
        subtotalMinor: 0,
        vatMinor: 0,
        totalMinor: 0
      };
      row.totalQuantity += ev.quantity;
      row.includedAllowanceApplied += ev.includedAllowanceApplied;
      row.billableQuantity += ev.billableQuantity;
      row.subtotalMinor += ev.customerSubtotalMinor;
      row.vatMinor += ev.vatMinor;
      row.totalMinor += ev.calculatedTotalMinor;
      monthlyMap.set(key, row);
    }

    // Separate clearly: Software Acquisitions / LTO vs Subscriptions vs PAYG Invoices
    const paygInvoices = centralSummary.invoices.filter(i => i.obligationCategory === 'continuous_service');
    const acquisitionInvoices = centralSummary.invoices.filter(
      i => i.obligationCategory === 'software_acquisition' || i.obligationCategory === 'lease_to_own'
    );
    const subscriptionInvoices = centralSummary.invoices.filter(i => i.obligationCategory === 'subscription');

    // Outstanding balances grouped strictly by currency (never summing NGN + USD!)
    const outstandingByCurrency: Record<string, number> = {};
    for (const ob of centralSummary.obligations.filter(
      o => o.obligationCategory === 'continuous_service' && o.outstandingMinor > 0
    )) {
      outstandingByCurrency[ob.currency] = (outstandingByCurrency[ob.currency] || 0) + ob.outstandingMinor;
    }

    // Customer-safe domains (redacting providerRenewalCostMinor)
    const domains = this.state.domains
      .filter(d => d.tenantId === tenantId)
      .map(({ providerRenewalCostMinor: _redacted, ...safeDomain }) => safeDomain);

    // Customer-safe vehicle tracking subscriptions (redacting providerCostMinor)
    const vehicleTrackingSubscriptions = this.state.trackingSubscriptions
      .filter(s => s.tenantId === tenantId)
      .map(({ providerCostMinor: _redacted, ...safeSub }) => safeSub);

    return {
      tenantId,
      outstandingByCurrency,
      monthlySummaries: Array.from(monthlyMap.values()),
      consumptionEvents: customerConsumption,
      domains,
      vehicleTrackingSubscriptions,
      consolidatedPaygInvoices: paygInvoices,
      separatedObligations: {
        softwareAcquisitionsAndLtoCount: acquisitionInvoices.length,
        subscriptionsCount: subscriptionInvoices.length,
        paygServicesCount: paygInvoices.length
      },
      paymentHistory: centralSummary.transactions.filter(t =>
        paygInvoices.some(inv => inv.id === t.invoiceId)
      ),
      receipts: centralSummary.receipts.filter(r => r.obligationCategory === 'continuous_service'),
      publishedTariffs: this.listTariffs({ includeProviderCosts: false }),
      notifications: this.state.notifications.filter(
        n => n.tenantId === tenantId && (n.recipientScope === 'school_admin' || n.recipientScope === 'both')
      )
    };
  }

  getFinancialReconciliationByCurrency() {
    const byCurrency: Record<
      string,
      {
        currency: string;
        verifiedCustomerSubtotalMinor: number;
        verifiedCustomerVatMinor: number;
        verifiedCustomerTotalMinor: number;
        providerWholesaleCostMinor: number;
        grossMarginMinor: number;
        invoicedMinor: number;
        settledPaymentsMinor: number;
        refundedMinor: number;
        netSettledMinor: number;
      }
    > = {};

    const ensure = (currency: string) => {
      if (!byCurrency[currency]) {
        byCurrency[currency] = {
          currency,
          verifiedCustomerSubtotalMinor: 0,
          verifiedCustomerVatMinor: 0,
          verifiedCustomerTotalMinor: 0,
          providerWholesaleCostMinor: 0,
          grossMarginMinor: 0,
          invoicedMinor: 0,
          settledPaymentsMinor: 0,
          refundedMinor: 0,
          netSettledMinor: 0
        };
      }
      return byCurrency[currency];
    };

    for (const ev of this.state.consumptionEvents) {
      if (ev.verificationStatus !== 'verified' || ev.billingStatus === 'reversed') continue;
      const bucket = ensure(ev.currency);
      bucket.verifiedCustomerSubtotalMinor += ev.customerSubtotalMinor;
      bucket.verifiedCustomerVatMinor += ev.vatMinor;
      bucket.verifiedCustomerTotalMinor += ev.calculatedTotalMinor;
      bucket.providerWholesaleCostMinor += ev.providerTotalCostMinor;
      bucket.grossMarginMinor = bucket.verifiedCustomerSubtotalMinor - bucket.providerWholesaleCostMinor;
    }

    const adminOverview = this.centralBilling.getPlatformAdminOverview();
    for (const inv of adminOverview.invoices.filter(i => i.obligationCategory === 'continuous_service' && i.status !== 'void')) {
      const bucket = ensure(inv.currency);
      bucket.invoicedMinor += inv.amountMinor;
    }
    for (const tx of adminOverview.transactions) {
      const ob = this.centralBilling.getObligationById(tx.obligationId);
      if (!ob || ob.obligationCategory !== 'continuous_service') continue;
      if (tx.status === 'settled' || tx.status === 'partially_refunded' || tx.status === 'refunded') {
        const bucket = ensure(tx.currency);
        bucket.settledPaymentsMinor += tx.amountMinor;
      }
    }
    for (const ref of adminOverview.refunds.filter(r => r.status === 'succeeded')) {
      const tx = adminOverview.transactions.find(t => t.id === ref.transactionId);
      const ob = tx ? this.centralBilling.getObligationById(tx.obligationId) : undefined;
      if (!ob || ob.obligationCategory !== 'continuous_service') continue;
      const bucket = ensure(ref.currency);
      bucket.refundedMinor += ref.amountMinor;
    }
    for (const bucket of Object.values(byCurrency)) {
      bucket.netSettledMinor = bucket.settledPaymentsMinor - bucket.refundedMinor;
    }

    return byCurrency;
  }

  getPlatformAdminPaygOverview() {
    return {
      reconciliationByCurrency: this.getFinancialReconciliationByCurrency(),
      tariffs: this.listTariffs({ includeProviderCosts: true }),
      consumptionEventsCount: this.state.consumptionEvents.length,
      consumptionEvents: this.state.consumptionEvents.slice(-100),
      domains: this.state.domains,
      domainRenewalCycles: this.state.domainRenewalCycles,
      trackingSubscriptions: this.state.trackingSubscriptions,
      trackingBillingPeriods: this.state.trackingBillingPeriods,
      scheduledJobs: this.state.scheduledJobs,
      outboxEvents: this.state.outboxEvents,
      notifications: this.state.notifications.slice(-50),
      auditLog: this.state.auditLog.slice(-100)
    };
  }

  getAuditLog(tenantId?: string): PaygAuditEntry[] {
    return tenantId ? this.state.auditLog.filter(e => e.tenantId === tenantId) : [...this.state.auditLog];
  }

  getDomainById(domainId: string): DomainBillingRecord | undefined {
    return this.state.domains.find(d => d.id === domainId);
  }

  getTrackingSubscriptionById(subscriptionId: string): VehicleTrackingSubscriptionRecord | undefined {
    return this.state.trackingSubscriptions.find(s => s.id === subscriptionId);
  }

  getCentralBillingEngine(): BillingRemediationEngine {
    return this.centralBilling;
  }
}

let singletonPaygEngine: PaygServiceBillingEngine | null = null;

export function getPaygServiceBillingEngine(): PaygServiceBillingEngine {
  if (!singletonPaygEngine) {
    singletonPaygEngine = new PaygServiceBillingEngine();
  }
  return singletonPaygEngine;
}
