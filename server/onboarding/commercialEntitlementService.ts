import { createHash, randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { DatabasePool } from '../db/postgres';
import { inTransaction } from '../db/postgres';
import { applyControlPlaneContextIfConfigured } from '../db/tenantContext';
import type { CommercialEntitlementRecord } from '../../packages/shared-types/src/fourUnitIntegration';
import type {
  CanonicalSuiteId,
  PublicCommercialBillingCycle
} from '../../packages/shared-types/src/commercialBillingArchitecture';
import type { CommercialPlatformEngine } from '../commercial/commercialPlatformEngine';
import {
  BillingRemediationError,
  type BillingInvoiceRecord,
  type BillingRemediationEngine,
  type PaymentObligationRecord,
  type PaymentTransactionRecord,
  type ReceiptRecord,
  type RecurringSubscriptionRecord,
  type RefundRecord
} from '../billing/billingRemediationEngine';
import { ProviderIntegrationError, type BillingPaymentProvider } from '../billingPaymentsProviders';
import type { CustomerOnboardingCmagNotifier } from './customerAuthAndOnboardingService';

export class CommercialEntitlementError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CommercialEntitlementError';
  }
}

export interface ServerPaymentVerifier {
  verifySettlement(input: {
    paymentReference: string;
    provider: 'paystack' | 'flutterwave' | 'bank_transfer';
    expectedAmountMinor: number;
    expectedCurrency: string;
    customerId?: string;
    onboardingApplicationId?: string;
    invoiceReference?: string | null;
    entitlementId?: string;
  }): Promise<{
    verified: boolean;
    status: 'verified' | 'pending' | 'expired' | 'failed';
    settledAmountMinor?: number;
    currency?: string;
    providerTransactionId?: string;
    settlementId?: string;
    receiptNumber?: string;
    expiresAt?: string | null;
    failureReason?: string;
  }>;
}

export interface CommercialDiscountAuthorization {
  authorizedBy: string;
  reason: string;
  discountCode?: string;
}

const UNTRUSTED_PAYMENT_FLAG_KEYS = new Set([
  'paid',
  'isPaid',
  'paymentConfirmed',
  'paymentVerified',
  'settled',
  'settlementVerified',
  'bypassPayment',
  'bypassCommercialCheck',
  'clientConfirmedPayment'
]);

const VALID_CURRENCIES = new Set(['NGN', 'USD', 'GBP', 'EUR', 'KES', 'GHS', 'CAD', 'AUD']);

function detectUntrustedPaymentFlags(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const rec = payload as Record<string, unknown>;
  return Object.keys(rec).filter(k => UNTRUSTED_PAYMENT_FLAG_KEYS.has(k));
}

export function computeCommercialSnapshotHash(input: {
  customerId: string;
  onboardingApplicationId: string;
  iiapeProfileId: string;
  iiapeProfileVersion: number;
  compositionHash: string;
  priceBookVersionId: string | null;
  priceBookVersionCode: string;
  planId: string | null;
  billingPeriod: string;
  currency: string;
  setupAmountMinor: number;
  recurringAmountMinor: number;
  taxAmountMinor: number;
  discountAmountMinor: number;
  totalDueMinor: number;
  quotationExpiresAt: string;
}): string {
  const canonical = JSON.stringify({
    customerId: input.customerId,
    onboardingApplicationId: input.onboardingApplicationId,
    iiapeProfileId: input.iiapeProfileId,
    iiapeProfileVersion: input.iiapeProfileVersion,
    compositionHash: input.compositionHash,
    priceBookVersionId: input.priceBookVersionId,
    priceBookVersionCode: input.priceBookVersionCode,
    planId: input.planId,
    billingPeriod: input.billingPeriod,
    currency: input.currency.toUpperCase(),
    setupAmountMinor: input.setupAmountMinor,
    recurringAmountMinor: input.recurringAmountMinor,
    taxAmountMinor: input.taxAmountMinor,
    discountAmountMinor: input.discountAmountMinor,
    totalDueMinor: input.totalDueMinor,
    quotationExpiresAt: input.quotationExpiresAt
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function mapEntitlementRow(row: Record<string, unknown>): CommercialEntitlementRecord {
  return {
    id: String(row.id),
    onboardingApplicationId: String(row.onboarding_application_id),
    customerId: String(row.customer_id),
    iiapeProfileId: String(row.iiape_profile_id),
    iiapeProfileVersion: Number(row.iiape_profile_version),
    compositionHash: String(row.composition_hash),
    priceBookVersionCode: String(row.price_book_version_code),
    currency: String(row.currency || 'NGN'),
    billingPeriod: row.billing_period as CommercialEntitlementRecord['billingPeriod'],
    setupAmountMinor: Number(row.setup_amount_minor || 0),
    recurringAmountMinor: Number(row.recurring_amount_minor || 0),
    taxAmountMinor: Number(row.tax_amount_minor || 0),
    discountAmountMinor: Number(row.discount_amount_minor || 0),
    totalDueMinor: Number(row.total_due_minor || 0),
    proposal: (row.proposal_json && typeof row.proposal_json === 'object'
      ? row.proposal_json
      : {}) as Record<string, unknown>,
    agreementStatus: row.agreement_status as CommercialEntitlementRecord['agreementStatus'],
    agreementAcceptedBy: row.agreement_accepted_by ? String(row.agreement_accepted_by) : null,
    agreementAcceptedAt: row.agreement_accepted_at ? new Date(String(row.agreement_accepted_at)).toISOString() : null,
    paymentMode: row.payment_mode as CommercialEntitlementRecord['paymentMode'],
    invoiceReference: row.invoice_reference ? String(row.invoice_reference) : null,
    paymentReference: row.payment_reference ? String(row.payment_reference) : null,
    paymentProvider: row.payment_provider ? String(row.payment_provider) : null,
    settlementStatus: row.settlement_status as CommercialEntitlementRecord['settlementStatus'],
    settlementVerifiedAt: row.settlement_verified_at ? new Date(String(row.settlement_verified_at)).toISOString() : null,
    settlementExpiresAt: row.settlement_expires_at ? new Date(String(row.settlement_expires_at)).toISOString() : null,
    zeroPaymentAuthorizedBy: row.zero_payment_authorized_by ? String(row.zero_payment_authorized_by) : null,
    zeroPaymentReason: row.zero_payment_reason ? String(row.zero_payment_reason) : null,
    entitlementStatus: row.entitlement_status as CommercialEntitlementRecord['entitlementStatus'],
    boundProvisioningRunId: row.bound_provisioning_run_id ? String(row.bound_provisioning_run_id) : null,
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString()
  };
}

function billingPeriodToPublicCycle(
  billingPeriod: 'monthly' | 'annual' | 'lease_to_own' | 'zero_payment'
): PublicCommercialBillingCycle {
  if (billingPeriod === 'monthly') return 'monthly';
  if (billingPeriod === 'lease_to_own') return 'lease_to_own';
  return 'yearly';
}

function billingPeriodToSubscriptionInterval(
  billingPeriod: 'monthly' | 'annual' | 'lease_to_own' | 'zero_payment'
): 'monthly' | 'annual' | 'three_academic_terms' {
  if (billingPeriod === 'monthly') return 'monthly';
  return 'annual';
}

function normalizeBillingTenantId(customerId: string, applicationRow: Record<string, unknown>): string {
  const appTenantId = typeof applicationRow.tenant_id === 'string' && applicationRow.tenant_id.trim()
    ? applicationRow.tenant_id.trim()
    : '';
  return appTenantId || `cust-tenant-${customerId}`;
}

/**
 * Immutable Commercial Agreement, Authoritative Price Book Quotation,
 * Server-Verified Payment & Entitlement Enforcement Service (Unit 2).
 *
 * Integrates directly with:
 * - CommercialPlatformEngine (sole Authoritative Price Book authority)
 * - BillingRemediationEngine (sole authoritative invoice, obligation, payment,
 *   webhook, settlement, receipt, refund & subscription engine)
 *
 * Binds customer, institution/onboarding application, exact approved IIAPE profile ID + version,
 * canonical feature composition hash, immutable commercial snapshot hash, agreement acceptance,
 * server-verified payment (or Platform-Admin-authorized zero-payment arrangement), active
 * entitlement, subscription lifecycle, and provisioning run.
 */
export class CommercialEntitlementService {
  private readonly notifier: CustomerOnboardingCmagNotifier | null;
  private readonly priceBookAuthority: CommercialPlatformEngine | null;
  private readonly billingEngine: BillingRemediationEngine | null;
  private readonly nowFn: () => number;

  constructor(
    private readonly pool: DatabasePool,
    options?: {
      notifier?: CustomerOnboardingCmagNotifier | null;
      priceBookAuthority?: CommercialPlatformEngine | null;
      billingEngine?: BillingRemediationEngine | null;
      nowFn?: () => number;
    }
  ) {
    this.notifier = options?.notifier ?? null;
    this.priceBookAuthority = options?.priceBookAuthority ?? null;
    this.billingEngine = options?.billingEngine ?? null;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  /**
   * Issues a transparent commercial proposal bound to an approved IIAPE profile version
   * using published Authoritative Price Book rates (never trusting unverified client amounts).
   */
  async createCommercialProposal(input: {
    onboardingApplicationId: string;
    customerId: string;
    iiapeProfileId: string;
    iiapeProfileVersion: number;
    priceBookVersionCode?: string;
    expectedPriceBookVersionId?: string;
    priceBookPublished?: boolean;
    planId?: string;
    serviceId?: string;
    selectedSuites?: CanonicalSuiteId[];
    studentCapacityTierCode?: string;
    currency?: string;
    billingPeriod: 'monthly' | 'annual' | 'lease_to_own' | 'zero_payment';
    setupAmountMinor?: number;
    recurringAmountMinor?: number;
    taxAmountMinor?: number;
    discountAmountMinor?: number;
    totalDueMinor?: number;
    promoCode?: string;
    discountAuthorization?: CommercialDiscountAuthorization | null;
    quotationValidDays?: number;
    termsSummary: string;
  }): Promise<CommercialEntitlementRecord> {
    const requestedCurrency = (input.currency || 'NGN').trim().toUpperCase();
    if (!VALID_CURRENCIES.has(requestedCurrency)) {
      throw new CommercialEntitlementError(
        'CURRENCY_MISMATCH',
        `Unsupported commercial currency '${requestedCurrency}'.`,
        422
      );
    }

    const validDays = Math.min(90, Math.max(1, Math.round(input.quotationValidDays ?? 14)));
    const nowMs = this.nowFn();
    const quotationExpiresAt = new Date(nowMs + validDays * 86_400_000).toISOString();

    let resolvedPriceBookVersionId: string | null = null;
    let resolvedPriceBookVersionCode = (input.priceBookVersionCode || '').trim();
    let resolvedPlanId: string | null = input.serviceId?.trim() || input.planId?.trim() || null;
    let resolvedCurrency = requestedCurrency;
    let resolvedSetupMinor = 0;
    let resolvedRecurringMinor = 0;
    let resolvedDiscountMinor = 0;
    let resolvedTaxMinor = 0;
    let resolvedTotalDueMinor = 0;
    let taxTreatmentSummary = 'VAT 7.5% standard commercial supply';
    let authoritativePricingSource: 'published_price_book_plan' | 'published_price_book_quote' | 'zero_payment_policy' | 'prevalidated_server_snapshot' =
      'prevalidated_server_snapshot';
    let discountAuthorizationMeta: Record<string, unknown> | null = null;

    if (this.priceBookAuthority) {
      const published = this.priceBookAuthority.getPublishedPriceBook();
      const catalog = this.priceBookAuthority.getPublicCommercialCatalog(new Date(nowMs).toISOString());

      if (!published || published.status !== 'published' || !catalog.available || !catalog.priceBookVersionId) {
        throw new CommercialEntitlementError(
          'UNAPPROVED_PRICE_BOOK',
          'No published Authoritative Price Book is currently active. Unpublished, draft, or withdrawn prices cannot be issued as a commercial proposal.',
          409
        );
      }

      if (input.priceBookPublished === false) {
        throw new CommercialEntitlementError(
          'UNAPPROVED_PRICE_BOOK',
          'Indicative or unpublished Price Book versions cannot be used for commercial proposals.',
          409
        );
      }

      // Reject superseded, expired, or mismatched Price Book versions
      if (
        input.expectedPriceBookVersionId &&
        input.expectedPriceBookVersionId.trim() !== '' &&
        input.expectedPriceBookVersionId.trim() !== published.id
      ) {
        throw new CommercialEntitlementError(
          'PRICE_BOOK_VERSION_CHANGED',
          `Price Book version '${input.expectedPriceBookVersionId}' is superseded. Active published version is '${published.versionCode}' (${published.id}).`,
          409,
          {
            requestedPriceBookVersionId: input.expectedPriceBookVersionId,
            activePriceBookVersionId: published.id,
            activeVersionCode: published.versionCode
          }
        );
      }

      if (
        resolvedPriceBookVersionCode &&
        resolvedPriceBookVersionCode !== published.versionCode
      ) {
        throw new CommercialEntitlementError(
          'PRICE_BOOK_VERSION_CHANGED',
          `Price Book version code '${resolvedPriceBookVersionCode}' is not the active published version '${published.versionCode}'.`,
          409,
          {
            requestedVersionCode: resolvedPriceBookVersionCode,
            activeVersionCode: published.versionCode
          }
        );
      }

      resolvedPriceBookVersionId = published.id;
      resolvedPriceBookVersionCode = published.versionCode;
      resolvedCurrency = (catalog.currency || 'NGN').toUpperCase();

      if (requestedCurrency !== resolvedCurrency) {
        throw new CommercialEntitlementError(
          'CURRENCY_MISMATCH',
          `Requested currency '${requestedCurrency}' does not match the published Authoritative Price Book currency '${resolvedCurrency}'.`,
          422
        );
      }

      // Enforce discount authorization
      const clientRequestedDiscount = Math.max(0, Math.round(input.discountAmountMinor ?? 0));
      let authorizedDiscountMinor = 0;
      if (input.promoCode?.trim()) {
        const today = new Date(nowMs).toISOString().slice(0, 10);
        const promo = (published.promoOffers ?? []).find(
          p =>
            p.code.toUpperCase() === input.promoCode!.trim().toUpperCase() &&
            p.isActive &&
            p.effectiveFrom.slice(0, 10) <= today &&
            (!p.effectiveTo || p.effectiveTo.slice(0, 10) >= today)
        );
        if (!promo) {
          throw new CommercialEntitlementError(
            'DISCOUNT_NOT_AUTHORIZED',
            `Promo code '${input.promoCode}' is invalid, inactive, or expired in the published Price Book.`,
            403
          );
        }
        discountAuthorizationMeta = {
          mode: 'published_promo',
          promoCode: promo.code,
          discountType: promo.discountType,
          discountValue: promo.discountValue
        };
      } else if (input.discountAuthorization) {
        if (!input.discountAuthorization.authorizedBy?.trim() || !input.discountAuthorization.reason?.trim()) {
          throw new CommercialEntitlementError(
            'DISCOUNT_NOT_AUTHORIZED',
            'Manual commercial discounts require documented approver identity and reason.',
            403
          );
        }
        authorizedDiscountMinor = clientRequestedDiscount;
        discountAuthorizationMeta = {
          mode: 'platform_admin_authorized',
          authorizedBy: input.discountAuthorization.authorizedBy.trim(),
          reason: input.discountAuthorization.reason.trim(),
          discountCode: input.discountAuthorization.discountCode ?? null
        };
      } else if (clientRequestedDiscount > 0) {
        throw new CommercialEntitlementError(
          'DISCOUNT_NOT_AUTHORIZED',
          'Client-supplied commercial discounts cannot be applied without an active published promo code or platform administrator authorization.',
          403
        );
      }

      if (input.billingPeriod === 'zero_payment') {
        authoritativePricingSource = 'zero_payment_policy';
        resolvedSetupMinor = 0;
        resolvedRecurringMinor = 0;
        resolvedDiscountMinor = 0;
        resolvedTaxMinor = 0;
        resolvedTotalDueMinor = 0;
        taxTreatmentSummary = 'Zero-payment commercial arrangement (requires Platform Administrator authorization)';
      } else if (resolvedPlanId && catalog.publicPlans.some(p => p.serviceId === resolvedPlanId || p.planId === resolvedPlanId)) {
        const cycle = billingPeriodToPublicCycle(input.billingPeriod);
        let planResolution;
        try {
          planResolution = this.priceBookAuthority.resolveAuthoritativePublicPlanSelection({
            planId: input.planId,
            serviceId: input.serviceId || resolvedPlanId,
            billingCycle: cycle,
            expectedPriceBookVersionId: published.id,
            asOfDate: new Date(nowMs).toISOString()
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Authoritative plan pricing resolution failed.';
          const code = msg.startsWith('PRICE_BOOK_VERSION_CHANGED')
            ? 'PRICE_BOOK_VERSION_CHANGED'
            : msg.startsWith('NO_PUBLISHED_PRICE_BOOK')
              ? 'UNAPPROVED_PRICE_BOOK'
              : 'AUTHORITATIVE_PRICING_FAILED';
          throw new CommercialEntitlementError(code, msg, code === 'AUTHORITATIVE_PRICING_FAILED' ? 422 : 409);
        }

        if (planResolution.isCustomQuote || planResolution.authoritativeAmountNgn === null) {
          throw new CommercialEntitlementError(
            'CUSTOM_QUOTE_REQUIRED',
            `Plan '${planResolution.plan.name}' requires an enterprise commercial quote rather than self-service plan pricing.`,
            422
          );
        }

        authoritativePricingSource = 'published_price_book_plan';
        resolvedPlanId = planResolution.plan.serviceId;
        resolvedSetupMinor = 0;
        resolvedRecurringMinor = Math.round(planResolution.authoritativeAmountNgn * 100);

        if (discountAuthorizationMeta?.mode === 'published_promo') {
          const promoType = String(discountAuthorizationMeta.discountType);
          const promoVal = Number(discountAuthorizationMeta.discountValue || 0);
          authorizedDiscountMinor =
            promoType === 'percentage'
              ? Math.round((resolvedRecurringMinor * promoVal) / 100)
              : Math.round(promoVal * 100);
        }

        resolvedDiscountMinor = Math.min(resolvedRecurringMinor, Math.max(0, authorizedDiscountMinor));
        const taxableMinor = Math.max(0, resolvedSetupMinor + resolvedRecurringMinor - resolvedDiscountMinor);
        resolvedTaxMinor = Math.round((taxableMinor * planResolution.vatRatePercent) / 100);
        resolvedTotalDueMinor = taxableMinor + resolvedTaxMinor;
        taxTreatmentSummary = `VAT ${planResolution.vatRatePercent}% (${published.versionCode})`;
      } else {
        // Resolve via authoritative suite/quote calculation against the published Price Book
        const suites: CanonicalSuiteId[] =
          Array.isArray(input.selectedSuites) && input.selectedSuites.length > 0
            ? input.selectedSuites
            : ['administration'];
        const quote = this.priceBookAuthority.calculateQuote({
          selectedSuites: suites,
          studentCapacityTierCode: input.studentCapacityTierCode || 'tier_200',
          acquisitionModel:
            input.billingPeriod === 'lease_to_own' ? 'lease_to_own' : 'subscription',
          subscriptionSchedule:
            input.billingPeriod === 'monthly'
              ? 'monthly_instalments_4_per_term'
              : 'annual_upfront',
          promoCode: input.promoCode?.trim() || undefined,
          asOfDate: new Date(nowMs).toISOString()
        });

        if (quote.containsDraftPrices) {
          throw new CommercialEntitlementError(
            'UNAPPROVED_PRICE_BOOK',
            'Calculated commercial quote includes draft or unapproved Price Book items and cannot be issued.',
            409
          );
        }

        authoritativePricingSource = 'published_price_book_quote';
        const setupNgn =
          (quote.professionalServicesSubtotalNgn || 0) +
          (quote.softwareAcquisitionTotalNgn || 0);
        const recurringNetNgn = Math.max(
          0,
          (quote.taxableSubtotalNgn || 0) + (quote.promoDiscountNgn || 0) - setupNgn
        );
        resolvedSetupMinor = Math.round(setupNgn * 100);
        resolvedRecurringMinor = Math.round(recurringNetNgn * 100);
        const promoDiscountMinor = Math.round((quote.promoDiscountNgn || 0) * 100);
        resolvedDiscountMinor = Math.min(
          resolvedSetupMinor + resolvedRecurringMinor,
          promoDiscountMinor + authorizedDiscountMinor
        );
        const baseTaxableMinor = Math.max(0, resolvedSetupMinor + resolvedRecurringMinor - resolvedDiscountMinor);
        const effectiveVatRate = quote.vatRatePercent ?? catalog.standardVatRatePercent ?? 7.5;
        resolvedTaxMinor =
          authorizedDiscountMinor > 0
            ? Math.round((baseTaxableMinor * effectiveVatRate) / 100)
            : Math.round((quote.vatAmountNgn || 0) * 100);
        resolvedTotalDueMinor = baseTaxableMinor + resolvedTaxMinor;
        taxTreatmentSummary = `VAT ${effectiveVatRate}% (${published.versionCode})`;
      }

      // Reject client-supplied financial field tampering against server-authoritative Price Book totals!
      const tamperingMismatches: string[] = [];
      if (
        input.setupAmountMinor !== undefined &&
        Math.abs(Math.round(input.setupAmountMinor) - resolvedSetupMinor) > 1
      ) {
        tamperingMismatches.push(`setupAmountMinor (submitted=${input.setupAmountMinor}, authoritative=${resolvedSetupMinor})`);
      }
      if (
        input.recurringAmountMinor !== undefined &&
        Math.abs(Math.round(input.recurringAmountMinor) - resolvedRecurringMinor) > 1
      ) {
        tamperingMismatches.push(`recurringAmountMinor (submitted=${input.recurringAmountMinor}, authoritative=${resolvedRecurringMinor})`);
      }
      if (
        input.taxAmountMinor !== undefined &&
        Math.abs(Math.round(input.taxAmountMinor) - resolvedTaxMinor) > 1
      ) {
        tamperingMismatches.push(`taxAmountMinor (submitted=${input.taxAmountMinor}, authoritative=${resolvedTaxMinor})`);
      }
      if (
        input.discountAmountMinor !== undefined &&
        !input.discountAuthorization &&
        !input.promoCode &&
        Math.abs(Math.round(input.discountAmountMinor) - resolvedDiscountMinor) > 1
      ) {
        tamperingMismatches.push(`discountAmountMinor (submitted=${input.discountAmountMinor}, authoritative=${resolvedDiscountMinor})`);
      }
      if (
        input.totalDueMinor !== undefined &&
        Math.abs(Math.round(input.totalDueMinor) - resolvedTotalDueMinor) > 1
      ) {
        tamperingMismatches.push(`totalDueMinor (submitted=${input.totalDueMinor}, authoritative=${resolvedTotalDueMinor})`);
      }

      if (tamperingMismatches.length > 0) {
        throw new CommercialEntitlementError(
          'CLIENT_PRICE_TAMPERING_DETECTED',
          `Client-supplied financial values conflict with the published Authoritative Price Book: ${tamperingMismatches.join('; ')}.`,
          409,
          {
            mismatches: tamperingMismatches,
            authoritative: {
              priceBookVersionId: resolvedPriceBookVersionId,
              priceBookVersionCode: resolvedPriceBookVersionCode,
              currency: resolvedCurrency,
              setupAmountMinor: resolvedSetupMinor,
              recurringAmountMinor: resolvedRecurringMinor,
              discountAmountMinor: resolvedDiscountMinor,
              taxAmountMinor: resolvedTaxMinor,
              totalDueMinor: resolvedTotalDueMinor
            }
          }
        );
      }
    } else {
      // Pre-validated server path (used when no CommercialPlatformEngine instance was injected)
      if (!input.priceBookPublished || !resolvedPriceBookVersionCode) {
        throw new CommercialEntitlementError(
          'UNAPPROVED_PRICE_BOOK',
          'Indicative or unapproved prices cannot be issued as a final commercial proposal. A published Authoritative Price Book version is required.',
          409
        );
      }
      resolvedSetupMinor = Math.max(0, Math.round(input.setupAmountMinor ?? 0));
      resolvedRecurringMinor = Math.max(0, Math.round(input.recurringAmountMinor ?? 0));
      resolvedTaxMinor = Math.max(0, Math.round(input.taxAmountMinor ?? 0));
      resolvedDiscountMinor = Math.max(0, Math.round(input.discountAmountMinor ?? 0));
      resolvedTotalDueMinor = Math.max(
        0,
        resolvedSetupMinor + resolvedRecurringMinor + resolvedTaxMinor - resolvedDiscountMinor
      );
      resolvedPriceBookVersionId = input.expectedPriceBookVersionId ?? null;
    }

    const record = await inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, input.customerId);

      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.customer_onboarding_applications WHERE id = $1 FOR UPDATE`,
        [input.onboardingApplicationId]
      );
      const app = appRes.rows[0];
      if (!app) {
        throw new CommercialEntitlementError('ONBOARDING_NOT_FOUND', 'Onboarding application not found.', 404);
      }
      if (String(app.customer_id) !== input.customerId) {
        throw new CommercialEntitlementError('CUSTOMER_MISMATCH', 'Application does not belong to this customer.', 403);
      }
      if (!['approved', 'approved_with_kyc_grace'].includes(String(app.verification_status))) {
        throw new CommercialEntitlementError(
          'INSTITUTIONAL_VERIFICATION_REQUIRED',
          'Institution must satisfy required verification gates before commercial proposal issuance.',
          409
        );
      }

      const profRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.iiape_architecture_profiles WHERE id = $1 FOR UPDATE`,
        [input.iiapeProfileId]
      );
      const profile = profRes.rows[0];
      if (!profile) {
        throw new CommercialEntitlementError('IIAPE_PROFILE_NOT_FOUND', 'IIAPE architecture profile not found.', 404);
      }
      if (String(profile.customer_id) !== input.customerId) {
        throw new CommercialEntitlementError('CUSTOMER_MISMATCH', 'IIAPE profile belongs to a different customer.', 403);
      }
      if (String(profile.lifecycle_state) !== 'admin_approved') {
        throw new CommercialEntitlementError(
          'IIAPE_PROFILE_NOT_APPROVED',
          'Commercial proposal requires an admin_approved IIAPE architecture profile.',
          409
        );
      }
      if (Number(profile.current_version) !== input.iiapeProfileVersion) {
        throw new CommercialEntitlementError(
          'IIAPE_PROFILE_VERSION_MISMATCH',
          `Requested profile version v${input.iiapeProfileVersion} does not match current approved version v${profile.current_version}.`,
          409
        );
      }

      // Mark any prior UNACCEPTED proposals for this application as 'superseded' while preserving accepted proposals immutably
      await client.query(
        `UPDATE production.customer_commercial_entitlements
         SET agreement_status = 'superseded',
             entitlement_status = 'superseded',
             updated_at = now()
         WHERE onboarding_application_id = $1
           AND customer_id = $2
           AND agreement_status = 'proposed'`,
        [input.onboardingApplicationId, input.customerId]
      );

      const commercialSnapshotHash = computeCommercialSnapshotHash({
        customerId: input.customerId,
        onboardingApplicationId: input.onboardingApplicationId,
        iiapeProfileId: input.iiapeProfileId,
        iiapeProfileVersion: Number(profile.current_version),
        compositionHash: String(profile.composition_hash),
        priceBookVersionId: resolvedPriceBookVersionId,
        priceBookVersionCode: resolvedPriceBookVersionCode,
        planId: resolvedPlanId,
        billingPeriod: input.billingPeriod,
        currency: resolvedCurrency,
        setupAmountMinor: resolvedSetupMinor,
        recurringAmountMinor: resolvedRecurringMinor,
        taxAmountMinor: resolvedTaxMinor,
        discountAmountMinor: resolvedDiscountMinor,
        totalDueMinor: resolvedTotalDueMinor,
        quotationExpiresAt
      });

      const invoiceRef = `INV-${nowMs.toString(36).toUpperCase()}-${randomUUID().slice(0, 6).toUpperCase()}`;
      const proposalPayload: Record<string, unknown> = {
        institutionName: app.institution_name,
        iiapeProfileId: profile.id,
        iiapeProfileVersion: Number(profile.current_version),
        deploymentTarget: profile.deployment_target,
        databaseProvider: profile.database_provider,
        databaseIsolationModel: profile.database_isolation_model,
        compositionHash: profile.composition_hash,
        canonicalComposition: app.canonical_composition_json,
        priceBookVersionId: resolvedPriceBookVersionId,
        priceBookVersionCode: resolvedPriceBookVersionCode,
        planId: resolvedPlanId,
        currency: resolvedCurrency,
        billingPeriod: input.billingPeriod,
        setupAmountMinor: resolvedSetupMinor,
        recurringAmountMinor: resolvedRecurringMinor,
        taxAmountMinor: resolvedTaxMinor,
        discountAmountMinor: resolvedDiscountMinor,
        totalDueMinor: resolvedTotalDueMinor,
        taxTreatment: taxTreatmentSummary,
        discountAuthorization: discountAuthorizationMeta,
        quotationIssuedAt: new Date(nowMs).toISOString(),
        quotationExpiresAt,
        commercialSnapshotHash,
        authoritativePricingSource,
        termsSummary: input.termsSummary,
        auditTrail: [
          {
            event: 'PROPOSAL_ISSUED',
            actor: input.customerId,
            at: new Date(nowMs).toISOString(),
            priceBookVersionCode: resolvedPriceBookVersionCode,
            totalDueMinor: resolvedTotalDueMinor,
            commercialSnapshotHash
          }
        ]
      };

      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO production.customer_commercial_entitlements (
           id, onboarding_application_id, customer_id, iiape_profile_id, iiape_profile_version,
           composition_hash, price_book_version_code, currency, billing_period,
           setup_amount_minor, recurring_amount_minor, tax_amount_minor, discount_amount_minor,
           total_due_minor, proposal_json, agreement_status, payment_mode, invoice_reference,
           settlement_status, entitlement_status
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9,
           $10, $11, $12, $13,
           $14, $15::jsonb, 'proposed', $16, $17,
           'unpaid', 'pending'
         )
         RETURNING *`,
        [
          randomUUID(),
          input.onboardingApplicationId,
          input.customerId,
          input.iiapeProfileId,
          Number(profile.current_version),
          String(profile.composition_hash),
          resolvedPriceBookVersionCode,
          resolvedCurrency,
          input.billingPeriod,
          resolvedSetupMinor,
          resolvedRecurringMinor,
          resolvedTaxMinor,
          resolvedDiscountMinor,
          resolvedTotalDueMinor,
          JSON.stringify(proposalPayload),
          input.billingPeriod === 'zero_payment' ? 'authorized_zero_payment' : 'provider_settlement',
          invoiceRef
        ]
      );

      const entitlement = mapEntitlementRow(inserted.rows[0]);
      await client.query(
        `UPDATE production.customer_onboarding_applications
         SET commercial_entitlement_id = $2, updated_at = now()
         WHERE id = $1`,
        [input.onboardingApplicationId, entitlement.id]
      );

      return {
        entitlement,
        officialEmail: String(app.official_email),
        officialPhone: app.official_phone ? String(app.official_phone) : null
      };
    });

    await this.emitNotificationSafe({
      eventType: 'commercial_proposal_issued',
      recipientEmail: record.officialEmail,
      recipientPhone: record.officialPhone,
      payload: {
        entitlementId: record.entitlement.id,
        invoiceReference: record.entitlement.invoiceReference,
        totalDueMinor: record.entitlement.totalDueMinor,
        currency: record.entitlement.currency
      }
    });

    return record.entitlement;
  }

  /**
   * Customer explicitly accepts the commercial agreement bound to the exact IIAPE profile version
   * and immutable commercial snapshot. When BillingRemediationEngine is wired, issues the
   * authoritative open Invoice & Payment Obligation (strictly unpaid until verified settlement).
   */
  async acceptCommercialAgreement(
    entitlementId: string,
    customerId: string,
    acceptedByIdentity: string,
    options?: {
      expectedSnapshotHash?: string;
    }
  ): Promise<CommercialEntitlementRecord> {
    const nowMs = this.nowFn();
    const result = await inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, customerId);
      const found = await client.query<Record<string, unknown>>(
        `SELECT e.*, a.official_email, a.official_phone, a.institution_name, a.tenant_id
         FROM production.customer_commercial_entitlements e
         JOIN production.customer_onboarding_applications a ON a.id = e.onboarding_application_id
         WHERE e.id = $1
         FOR UPDATE OF e`,
        [entitlementId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new CommercialEntitlementError('ENTITLEMENT_NOT_FOUND', 'Commercial proposal not found.', 404);
      }
      if (String(row.customer_id) !== customerId) {
        throw new CommercialEntitlementError('CUSTOMER_MISMATCH', 'Commercial proposal belongs to another customer.', 403);
      }
      if (String(row.agreement_status) !== 'proposed') {
        throw new CommercialEntitlementError(
          'AGREEMENT_NOT_ACCEPTABLE',
          `Commercial proposal in state '${row.agreement_status}' is immutable and cannot be accepted again.`,
          409
        );
      }

      const proposalJson =
        row.proposal_json && typeof row.proposal_json === 'object'
          ? { ...(row.proposal_json as Record<string, unknown>) }
          : {};

      // Enforce quotation validity period
      if (typeof proposalJson.quotationExpiresAt === 'string') {
        const expMs = Date.parse(proposalJson.quotationExpiresAt);
        if (!Number.isNaN(expMs) && expMs <= nowMs) {
          throw new CommercialEntitlementError(
            'QUOTATION_EXPIRED',
            'This commercial quotation has expired. Request a fresh quotation against the current published Price Book.',
            409
          );
        }
      }

      // Enforce snapshot hash match if provided by caller
      if (
        options?.expectedSnapshotHash &&
        typeof proposalJson.commercialSnapshotHash === 'string' &&
        proposalJson.commercialSnapshotHash !== options.expectedSnapshotHash
      ) {
        throw new CommercialEntitlementError(
          'COMMERCIAL_SNAPSHOT_MISMATCH',
          'The commercial quotation snapshot has changed. Review and accept the latest quotation.',
          409
        );
      }

      // Ensure active published Price Book version was not superseded before acceptance
      if (this.priceBookAuthority) {
        const published = this.priceBookAuthority.getPublishedPriceBook();
        if (
          !published ||
          published.status !== 'published' ||
          published.versionCode !== String(row.price_book_version_code)
        ) {
          throw new CommercialEntitlementError(
            'PRICE_BOOK_VERSION_CHANGED',
            'The published Price Book changed after this quotation was issued. Generate a new quotation before accepting.',
            409
          );
        }
      }

      // Ensure IIAPE profile version has not been superseded since proposal issuance
      const prof = await client.query<{ current_version: number; lifecycle_state: string; composition_hash: string }>(
        `SELECT current_version, lifecycle_state, composition_hash
         FROM production.iiape_architecture_profiles
         WHERE id = $1`,
        [row.iiape_profile_id]
      );
      if (
        !prof.rows[0] ||
        prof.rows[0].lifecycle_state !== 'admin_approved' ||
        Number(prof.rows[0].current_version) !== Number(row.iiape_profile_version) ||
        String(prof.rows[0].composition_hash) !== String(row.composition_hash)
      ) {
        throw new CommercialEntitlementError(
          'PROFILE_SUPERSEDED',
          'Architecture profile or feature composition changed after proposal issuance; a fresh commercial proposal is required.',
          409
        );
      }

      let invoiceRef = row.invoice_reference ? String(row.invoice_reference) : null;
      const existingAudit = Array.isArray(proposalJson.auditTrail)
        ? [...(proposalJson.auditTrail as Array<Record<string, unknown>>)]
        : [];
      existingAudit.push({
        event: 'AGREEMENT_ACCEPTED',
        actor: acceptedByIdentity,
        at: new Date(nowMs).toISOString(),
        commercialSnapshotHash: proposalJson.commercialSnapshotHash ?? null
      });

      // Issue open authoritative Invoice & Payment Obligation in BillingRemediationEngine
      if (this.billingEngine && String(row.billing_period) !== 'zero_payment') {
        const billingTenantId = normalizeBillingTenantId(customerId, row);
        const billingSchoolId = String(row.onboarding_application_id);
        const issued = this.billingEngine.createCommercialOnboardingInvoice({
          tenantId: billingTenantId,
          schoolId: billingSchoolId,
          customerId,
          onboardingApplicationId: String(row.onboarding_application_id),
          entitlementId,
          invoiceNumber: invoiceRef || undefined,
          commercialSnapshotHash:
            typeof proposalJson.commercialSnapshotHash === 'string'
              ? proposalJson.commercialSnapshotHash
              : undefined,
          description: `${String(row.institution_name || 'School Instance')} — Commercial Onboarding (${String(row.price_book_version_code)})`,
          billingPeriod: row.billing_period as 'monthly' | 'annual' | 'lease_to_own' | 'zero_payment',
          setupAmountMinor: Number(row.setup_amount_minor || 0),
          recurringAmountMinor: Number(row.recurring_amount_minor || 0),
          discountAmountMinor: Number(row.discount_amount_minor || 0),
          taxAmountMinor: Number(row.tax_amount_minor || 0),
          totalDueMinor: Number(row.total_due_minor || 0),
          currency: String(row.currency || 'NGN'),
          actorId: acceptedByIdentity
        });
        invoiceRef = issued.invoice.invoiceNumber;
        proposalJson.billingTenantId = billingTenantId;
        proposalJson.billingEngineObligationId = issued.obligation.id;
        proposalJson.billingEngineInvoiceId = issued.invoice.id;
        proposalJson.billingEngineInvoiceNumber = issued.invoice.invoiceNumber;
        existingAudit.push({
          event: 'INVOICE_ISSUED',
          actor: acceptedByIdentity,
          at: new Date(nowMs).toISOString(),
          invoiceId: issued.invoice.id,
          invoiceNumber: issued.invoice.invoiceNumber,
          obligationId: issued.obligation.id,
          amountMinor: issued.invoice.amountMinor,
          currency: issued.invoice.currency
        });
      }

      proposalJson.auditTrail = existingAudit;

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.customer_commercial_entitlements
         SET agreement_status = 'accepted',
             agreement_accepted_by = $2,
             agreement_accepted_at = now(),
             invoice_reference = COALESCE($3, invoice_reference),
             proposal_json = $4::jsonb,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [entitlementId, acceptedByIdentity, invoiceRef, JSON.stringify(proposalJson)]
      );
      return {
        entitlement: mapEntitlementRow(updated.rows[0]),
        officialEmail: String(row.official_email),
        officialPhone: row.official_phone ? String(row.official_phone) : null
      };
    });

    await this.emitNotificationSafe({
      eventType: 'agreement_accepted',
      recipientEmail: result.officialEmail,
      recipientPhone: result.officialPhone,
      payload: {
        entitlementId: result.entitlement.id,
        invoiceReference: result.entitlement.invoiceReference,
        iiapeProfileVersion: result.entitlement.iiapeProfileVersion
      }
    });

    return result.entitlement;
  }

  /**
   * Initializes payment for an accepted commercial entitlement through the sole authoritative
   * BillingRemediationEngine. Derives payable amount and currency strictly from the database
   * entitlement/invoice record, rejects conflicting client amounts/currencies, enforces idempotency,
   * and NEVER activates an entitlement or marks an invoice settled on initialization.
   */
  async initializeEntitlementPayment(input: {
    entitlementId: string;
    customerId: string;
    customerEmail: string;
    provider: BillingPaymentProvider;
    idempotencyKey: string;
    callbackUrl: string;
    clientSuppliedAmountMinor?: number;
    clientSuppliedCurrency?: string;
    rawClientPayload?: unknown;
  }): Promise<{
    entitlement: CommercialEntitlementRecord;
    obligation: PaymentObligationRecord;
    invoice: BillingInvoiceRecord;
    transaction: PaymentTransactionRecord;
    authorizationUrl: string;
    reusedIdempotent: boolean;
  }> {
    const untrustedFlags = detectUntrustedPaymentFlags(input.rawClientPayload);
    if (untrustedFlags.length > 0) {
      throw new CommercialEntitlementError(
        'UNTRUSTED_PAYMENT_CONFIRMATION_FLAG',
        `Client-supplied payment status flags (${untrustedFlags.join(', ')}) are prohibited.`,
        400
      );
    }

    if (!this.billingEngine) {
      throw new CommercialEntitlementError(
        'PAYMENT_ENGINE_UNAVAILABLE',
        'Authoritative BillingRemediationEngine is not connected for payment initialization.',
        503
      );
    }

    if (!input.idempotencyKey?.trim() || input.idempotencyKey.trim().length < 8) {
      throw new CommercialEntitlementError(
        'VALIDATION_FAILED',
        'A valid Idempotency-Key (>= 8 characters) is required for payment initialization.',
        400
      );
    }

    const nowMs = this.nowFn();
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, input.customerId);
      const found = await client.query<Record<string, unknown>>(
        `SELECT e.*, a.institution_name, a.tenant_id
         FROM production.customer_commercial_entitlements e
         JOIN production.customer_onboarding_applications a ON a.id = e.onboarding_application_id
         WHERE e.id = $1
         FOR UPDATE OF e`,
        [input.entitlementId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new CommercialEntitlementError('ENTITLEMENT_NOT_FOUND', 'Commercial entitlement not found.', 404);
      }
      if (String(row.customer_id) !== input.customerId) {
        throw new CommercialEntitlementError('CUSTOMER_MISMATCH', 'Commercial entitlement belongs to another customer.', 403);
      }
      if (String(row.agreement_status) !== 'accepted') {
        throw new CommercialEntitlementError(
          'AGREEMENT_NOT_ACCEPTED',
          'Commercial agreement must be explicitly accepted before payment initialization.',
          409
        );
      }
      if (['revoked', 'superseded'].includes(String(row.entitlement_status))) {
        throw new CommercialEntitlementError(
          'ENTITLEMENT_NOT_PAYABLE',
          `Commercial entitlement in state '${row.entitlement_status}' cannot be paid.`,
          409
        );
      }
      if (['verified', 'zero_payment_authorized'].includes(String(row.settlement_status))) {
        throw new CommercialEntitlementError(
          'ALREADY_SETTLED',
          'This commercial entitlement has already been settled.',
          409
        );
      }

      const authoritativeAmountMinor = Number(row.total_due_minor || 0);
      const authoritativeCurrency = String(row.currency || 'NGN').trim().toUpperCase();

      if (authoritativeAmountMinor <= 0) {
        throw new CommercialEntitlementError(
          'ZERO_PAYMENT_REQUIRES_ADMIN_AUTHORIZATION',
          'Zero-amount entitlements cannot use provider checkout and require Platform Administrator zero-payment authorization.',
          409
        );
      }

      if (
        input.clientSuppliedAmountMinor !== undefined &&
        Math.round(Number(input.clientSuppliedAmountMinor)) !== authoritativeAmountMinor
      ) {
        throw new CommercialEntitlementError(
          'AMOUNT_MISMATCH',
          `Client-supplied amount (${input.clientSuppliedAmountMinor}) conflicts with authoritative invoice amount (${authoritativeAmountMinor}).`,
          422
        );
      }

      if (
        input.clientSuppliedCurrency !== undefined &&
        input.clientSuppliedCurrency.trim().toUpperCase() !== authoritativeCurrency
      ) {
        throw new CommercialEntitlementError(
          'CURRENCY_MISMATCH',
          `Client-supplied currency '${input.clientSuppliedCurrency}' conflicts with authoritative invoice currency '${authoritativeCurrency}'.`,
          422
        );
      }

      const proposalJson =
        row.proposal_json && typeof row.proposal_json === 'object'
          ? { ...(row.proposal_json as Record<string, unknown>) }
          : {};

      const billingTenantId =
        typeof proposalJson.billingTenantId === 'string' && proposalJson.billingTenantId
          ? proposalJson.billingTenantId
          : normalizeBillingTenantId(input.customerId, row);

      const issued = this.billingEngine!.createCommercialOnboardingInvoice({
        tenantId: billingTenantId,
        schoolId: String(row.onboarding_application_id),
        customerId: input.customerId,
        onboardingApplicationId: String(row.onboarding_application_id),
        entitlementId: input.entitlementId,
        invoiceNumber: row.invoice_reference ? String(row.invoice_reference) : undefined,
        commercialSnapshotHash:
          typeof proposalJson.commercialSnapshotHash === 'string'
            ? proposalJson.commercialSnapshotHash
            : undefined,
        description: `${String(row.institution_name || 'School Instance')} — Commercial Onboarding`,
        billingPeriod: row.billing_period as 'monthly' | 'annual' | 'lease_to_own' | 'zero_payment',
        setupAmountMinor: Number(row.setup_amount_minor || 0),
        recurringAmountMinor: Number(row.recurring_amount_minor || 0),
        discountAmountMinor: Number(row.discount_amount_minor || 0),
        taxAmountMinor: Number(row.tax_amount_minor || 0),
        totalDueMinor: authoritativeAmountMinor,
        currency: authoritativeCurrency,
        actorId: input.customerEmail
      });

      let initialized;
      try {
        initialized = await this.billingEngine!.initializePayment({
          tenantId: billingTenantId,
          obligationId: issued.obligation.id,
          provider: input.provider,
          customerEmail: input.customerEmail,
          idempotencyKey: input.idempotencyKey.trim(),
          callbackUrl: input.callbackUrl,
          clientSuppliedAmountMinor: input.clientSuppliedAmountMinor,
          clientSuppliedCurrency: input.clientSuppliedCurrency,
          actorId: input.customerId
        });
      } catch (err) {
        if (err instanceof BillingRemediationError) {
          throw new CommercialEntitlementError(err.code, err.message, err.httpStatus);
        }
        if (err instanceof ProviderIntegrationError) {
          const status = err.code === 'PROVIDER_NOT_CONFIGURED' ? 503 : err.code === 'PROVIDER_UNAVAILABLE' ? 502 : 422;
          throw new CommercialEntitlementError(err.code, err.message, status);
        }
        throw err;
      }

      proposalJson.billingTenantId = billingTenantId;
      proposalJson.billingEngineObligationId = issued.obligation.id;
      proposalJson.billingEngineInvoiceId = issued.invoice.id;
      proposalJson.billingEngineInvoiceNumber = issued.invoice.invoiceNumber;
      const auditTrail = Array.isArray(proposalJson.auditTrail)
        ? [...(proposalJson.auditTrail as Array<Record<string, unknown>>)]
        : [];
      auditTrail.push({
        event: 'PAYMENT_INITIALIZED',
        actor: input.customerId,
        at: new Date(nowMs).toISOString(),
        provider: input.provider,
        reference: initialized.transaction.reference,
        amountMinor: initialized.transaction.amountMinor,
        currency: initialized.transaction.currency,
        reusedIdempotent: initialized.reusedIdempotent
      });
      proposalJson.auditTrail = auditTrail;

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.customer_commercial_entitlements
         SET invoice_reference = $2,
             payment_reference = $3,
             payment_provider = $4,
             settlement_status = 'pending',
             proposal_json = $5::jsonb,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          input.entitlementId,
          issued.invoice.invoiceNumber,
          initialized.transaction.reference,
          input.provider,
          JSON.stringify(proposalJson)
        ]
      );

      return {
        entitlement: mapEntitlementRow(updated.rows[0]),
        obligation: issued.obligation,
        invoice: issued.invoice,
        transaction: initialized.transaction,
        authorizationUrl: initialized.authorizationUrl,
        reusedIdempotent: initialized.reusedIdempotent
      };
    });
  }

  /**
   * Independent server-side trusted payment verification (NEVER relies on a browser redirect
   * or client-side success message). Supports either an injected ServerPaymentVerifier or the
   * sole authoritative BillingRemediationEngine.
   */
  async verifyPaymentAndActivateEntitlement(
    input: {
      entitlementId: string;
      customerId: string;
      paymentReference: string;
      provider: 'paystack' | 'flutterwave' | 'bank_transfer';
      expectedInvoiceReference?: string;
      expectedOnboardingApplicationId?: string;
      rawClientPayload?: unknown;
    },
    verifier?: ServerPaymentVerifier
  ): Promise<CommercialEntitlementRecord> {
    const untrustedFlags = detectUntrustedPaymentFlags(input.rawClientPayload);
    if (untrustedFlags.length > 0) {
      throw new CommercialEntitlementError(
        'UNTRUSTED_PAYMENT_CONFIRMATION_FLAG',
        `Client-supplied payment status flags (${untrustedFlags.join(', ')}) are prohibited. Independent server-side settlement verification is required.`,
        400
      );
    }

    const paymentRef = input.paymentReference?.trim();
    if (!paymentRef) {
      throw new CommercialEntitlementError('PAYMENT_REFERENCE_REQUIRED', 'Payment reference is required.', 400);
    }

    const nowMs = this.nowFn();
    const result = await inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, input.customerId);
      const found = await client.query<Record<string, unknown>>(
        `SELECT e.*, a.official_email, a.official_phone, a.institution_name, a.selected_suites, a.tenant_id
         FROM production.customer_commercial_entitlements e
         JOIN production.customer_onboarding_applications a ON a.id = e.onboarding_application_id
         WHERE e.id = $1
         FOR UPDATE OF e`,
        [input.entitlementId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new CommercialEntitlementError('ENTITLEMENT_NOT_FOUND', 'Commercial entitlement not found.', 404);
      }
      if (String(row.customer_id) !== input.customerId) {
        throw new CommercialEntitlementError('CUSTOMER_MISMATCH', 'Commercial entitlement belongs to another customer.', 403);
      }
      if (
        input.expectedOnboardingApplicationId &&
        String(row.onboarding_application_id) !== input.expectedOnboardingApplicationId
      ) {
        throw new CommercialEntitlementError(
          'ENTITLEMENT_INSTITUTION_MISMATCH',
          'Commercial entitlement does not belong to the specified school application.',
          403
        );
      }
      if (
        input.expectedInvoiceReference &&
        String(row.invoice_reference || '') !== input.expectedInvoiceReference.trim()
      ) {
        throw new CommercialEntitlementError(
          'INVOICE_REFERENCE_MISMATCH',
          'Specified invoice reference does not match the commercial entitlement invoice.',
          422
        );
      }
      if (String(row.agreement_status) !== 'accepted') {
        throw new CommercialEntitlementError(
          'AGREEMENT_NOT_ACCEPTED',
          'Commercial agreement must be explicitly accepted before payment verification.',
          409
        );
      }
      if (['revoked', 'superseded'].includes(String(row.entitlement_status))) {
        throw new CommercialEntitlementError(
          'ENTITLEMENT_NOT_PAYABLE',
          `Commercial entitlement in state '${row.entitlement_status}' cannot be activated.`,
          409
        );
      }

      // Prevent cross-tenant or cross-entitlement replay of a payment reference
      const reuseCheck = await client.query<{ id: string; customer_id: string }>(
        `SELECT id, customer_id
         FROM production.customer_commercial_entitlements
         WHERE payment_reference = $1
           AND id <> $2
         LIMIT 1`,
        [paymentRef, input.entitlementId]
      );
      if (reuseCheck.rows[0]) {
        throw new CommercialEntitlementError(
          'PAYMENT_REFERENCE_ALREADY_USED',
          'This payment reference is already bound to another commercial entitlement and cannot be reused.',
          409
        );
      }

      // Idempotent return if this exact payment reference already settled & activated this entitlement
      if (
        String(row.settlement_status) === 'verified' &&
        String(row.entitlement_status) === 'active' &&
        String(row.payment_reference || '') === paymentRef
      ) {
        return {
          entitlement: mapEntitlementRow(row),
          officialEmail: String(row.official_email),
          officialPhone: row.official_phone ? String(row.official_phone) : null,
          alreadySettled: true
        };
      }

      const proposalJson =
        row.proposal_json && typeof row.proposal_json === 'object'
          ? { ...(row.proposal_json as Record<string, unknown>) }
          : {};
      const expectedAmountMinor = Number(row.total_due_minor || 0);
      const expectedCurrency = String(row.currency || 'NGN').trim().toUpperCase();

      let verification: {
        verified: boolean;
        status: 'verified' | 'pending' | 'expired' | 'failed';
        settledAmountMinor?: number;
        currency?: string;
        providerTransactionId?: string;
        settlementId?: string;
        receiptNumber?: string;
        expiresAt?: string | null;
        failureReason?: string;
      };

      if (verifier) {
        try {
          verification = await verifier.verifySettlement({
            paymentReference: paymentRef,
            provider: input.provider,
            expectedAmountMinor,
            expectedCurrency,
            customerId: input.customerId,
            onboardingApplicationId: String(row.onboarding_application_id),
            invoiceReference: row.invoice_reference ? String(row.invoice_reference) : null,
            entitlementId: input.entitlementId
          });
        } catch (err) {
          if (err instanceof ProviderIntegrationError && err.code === 'PROVIDER_UNAVAILABLE') {
            await client.query(
              `UPDATE production.customer_commercial_entitlements
               SET payment_reference = $2,
                   payment_provider = $3,
                   settlement_status = 'pending',
                   updated_at = now()
               WHERE id = $1`,
              [input.entitlementId, paymentRef, input.provider]
            );
            throw new CommercialEntitlementError(
              'PAYMENT_PROVIDER_UNAVAILABLE',
              'Payment provider is temporarily unavailable; transaction remains pending independent verification.',
              503
            );
          }
          throw err;
        }
      } else if (this.billingEngine) {
        const billingTenantId =
          typeof proposalJson.billingTenantId === 'string' && proposalJson.billingTenantId
            ? proposalJson.billingTenantId
            : normalizeBillingTenantId(input.customerId, row);

        const existingTx = this.billingEngine.getTransactionByReference(paymentRef);
        if (!existingTx) {
          throw new CommercialEntitlementError(
            'PAYMENT_NOT_FOUND',
            `Payment transaction reference '${paymentRef}' was not found for this entitlement.`,
            404
          );
        }
        const linkedObligation = this.billingEngine.getObligationById(existingTx.obligationId);
        if (
          !linkedObligation ||
          linkedObligation.tenantId !== billingTenantId ||
          linkedObligation.entitlementId !== input.entitlementId ||
          linkedObligation.onboardingApplicationId !== String(row.onboarding_application_id)
        ) {
          throw new CommercialEntitlementError(
            'PAYMENT_ENTITLEMENT_MISMATCH',
            'Payment transaction does not belong to this customer, school application, invoice, and entitlement.',
            403
          );
        }
        if (existingTx.provider !== input.provider) {
          throw new CommercialEntitlementError(
            'PAYMENT_PROVIDER_MISMATCH',
            `Payment reference belongs to provider '${existingTx.provider}', not '${input.provider}'.`,
            422
          );
        }

        try {
          const settled = await this.billingEngine.verifyAndSettlePayment({
            tenantId: billingTenantId,
            reference: paymentRef
          });
          const refreshedTx = this.billingEngine.getTransactionByReference(paymentRef);
          const settlementRec = refreshedTx
            ? this.billingEngine.getSettlementByTransactionId(refreshedTx.id)
            : undefined;
          verification = {
            verified: settled.status === 'settled',
            status:
              settled.status === 'settled'
                ? 'verified'
                : settled.status === 'pending'
                  ? 'pending'
                  : 'failed',
            settledAmountMinor: refreshedTx?.amountMinor,
            currency: refreshedTx?.currency,
            providerTransactionId: refreshedTx?.providerTransactionId,
            settlementId: settlementRec?.providerSettlementId,
            receiptNumber: settled.receipt?.receiptNumber,
            failureReason:
              settled.status === 'pending'
                ? 'Payment settlement is still pending with the payment provider.'
                : settled.status === 'failed'
                  ? 'Payment was declined or failed at the payment provider.'
                  : undefined
          };
        } catch (err) {
          if (err instanceof ProviderIntegrationError && err.code === 'PROVIDER_UNAVAILABLE') {
            await client.query(
              `UPDATE production.customer_commercial_entitlements
               SET payment_reference = $2,
                   payment_provider = $3,
                   settlement_status = 'pending',
                   updated_at = now()
               WHERE id = $1`,
              [input.entitlementId, paymentRef, input.provider]
            );
            throw new CommercialEntitlementError(
              'PAYMENT_PROVIDER_UNAVAILABLE',
              'Payment provider verification API is temporarily unavailable; transaction remains pending.',
              503
            );
          }
          if (err instanceof BillingRemediationError) {
            throw new CommercialEntitlementError(err.code, err.message, err.httpStatus);
          }
          throw err;
        }
      } else {
        throw new CommercialEntitlementError(
          'PAYMENT_VERIFIER_UNAVAILABLE',
          'No authoritative server-side payment verifier or BillingRemediationEngine is configured.',
          503
        );
      }

      // Handle delayed / pending settlement — MUST remain pending, NEVER failed or settled!
      if (verification.status === 'pending') {
        await client.query(
          `UPDATE production.customer_commercial_entitlements
           SET payment_reference = $2,
               payment_provider = $3,
               settlement_status = 'pending',
               updated_at = now()
           WHERE id = $1`,
          [input.entitlementId, paymentRef, input.provider]
        );
        throw new CommercialEntitlementError(
          'PAYMENT_PENDING',
          verification.failureReason || 'Payment settlement is still pending independent provider confirmation.',
          202
        );
      }

      const amountInsufficient =
        verification.settledAmountMinor !== undefined &&
        verification.settledAmountMinor < expectedAmountMinor;
      const currencyMismatch =
        Boolean(verification.currency) &&
        verification.currency!.trim().toUpperCase() !== expectedCurrency;

      if (!verification.verified || verification.status !== 'verified' || amountInsufficient || currencyMismatch) {
        const nextStatus = verification.status === 'expired' ? 'expired' : 'failed';
        await client.query(
          `UPDATE production.customer_commercial_entitlements
           SET payment_reference = $2,
               payment_provider = $3,
               settlement_status = $4,
               updated_at = now()
           WHERE id = $1`,
          [input.entitlementId, paymentRef, input.provider, nextStatus]
        );
        const errCode = currencyMismatch
          ? 'CURRENCY_MISMATCH'
          : amountInsufficient
            ? 'AMOUNT_MISMATCH'
            : verification.status === 'expired'
              ? 'PAYMENT_EXPIRED'
              : 'PAYMENT_VERIFICATION_FAILED';
        const errStatus = currencyMismatch || amountInsufficient ? 422 : 402;
        throw new CommercialEntitlementError(
          errCode,
          verification.failureReason ||
            (currencyMismatch
              ? `Settled currency '${verification.currency}' does not match expected currency '${expectedCurrency}'.`
              : amountInsufficient
                ? `Settled amount (${verification.settledAmountMinor}) is insufficient for invoice total (${expectedAmountMinor}).`
                : 'Server-side payment settlement verification failed.'),
          errStatus
        );
      }

      // Verified settlement -> activate entitlement + establish subscription lifecycle!
      const auditTrail = Array.isArray(proposalJson.auditTrail)
        ? [...(proposalJson.auditTrail as Array<Record<string, unknown>>)]
        : [];
      auditTrail.push({
        event: 'PAYMENT_SETTLEMENT_VERIFIED',
        actor: input.customerId,
        at: new Date(nowMs).toISOString(),
        provider: input.provider,
        paymentReference: paymentRef,
        providerTransactionId: verification.providerTransactionId ?? null,
        settlementId: verification.settlementId ?? null,
        receiptNumber: verification.receiptNumber ?? null,
        settledAmountMinor: verification.settledAmountMinor ?? expectedAmountMinor,
        currency: expectedCurrency
      });

      if (verification.receiptNumber) proposalJson.receiptNumber = verification.receiptNumber;
      if (verification.settlementId) proposalJson.settlementId = verification.settlementId;
      if (verification.providerTransactionId) proposalJson.providerTransactionId = verification.providerTransactionId;

      if (this.billingEngine && Number(row.recurring_amount_minor || 0) > 0) {
        const billingTenantId =
          typeof proposalJson.billingTenantId === 'string' && proposalJson.billingTenantId
            ? proposalJson.billingTenantId
            : normalizeBillingTenantId(input.customerId, row);
        const suites = Array.isArray(row.selected_suites)
          ? row.selected_suites.map(String)
          : ['administration'];
        const { subscription } = this.billingEngine.activateSubscriptionForCommercialEntitlement({
          tenantId: billingTenantId,
          schoolId: String(row.onboarding_application_id),
          schoolName: String(row.institution_name || 'School Instance'),
          entitlementId: input.entitlementId,
          onboardingApplicationId: String(row.onboarding_application_id),
          planName: String(proposalJson.planId || row.price_book_version_code || 'Curriculum Flow Subscription'),
          suites,
          interval: billingPeriodToSubscriptionInterval(
            row.billing_period as 'monthly' | 'annual' | 'lease_to_own' | 'zero_payment'
          ),
          recurringAmountMinor: Number(row.recurring_amount_minor || 0),
          currency: expectedCurrency,
          priceBookVersionCode: String(row.price_book_version_code || ''),
          commencementDate: new Date(nowMs).toISOString().slice(0, 10),
          actorId: input.customerId
        });
        proposalJson.billingEngineSubscriptionId = subscription.id;
        auditTrail.push({
          event: 'SUBSCRIPTION_ACTIVATED',
          actor: input.customerId,
          at: new Date(nowMs).toISOString(),
          subscriptionId: subscription.id,
          interval: subscription.interval,
          nextBillingDate: subscription.nextBillingDate
        });
      }

      proposalJson.auditTrail = auditTrail;

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.customer_commercial_entitlements
         SET payment_reference = $2,
             payment_provider = $3,
             settlement_status = 'verified',
             settlement_verified_at = now(),
             settlement_expires_at = $4,
             entitlement_status = 'active',
             proposal_json = $5::jsonb,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          input.entitlementId,
          paymentRef,
          input.provider,
          verification.expiresAt ? new Date(verification.expiresAt) : null,
          JSON.stringify(proposalJson)
        ]
      );
      return {
        entitlement: mapEntitlementRow(updated.rows[0]),
        officialEmail: String(row.official_email),
        officialPhone: row.official_phone ? String(row.official_phone) : null,
        alreadySettled: false
      };
    });

    if (!result.alreadySettled) {
      await this.emitNotificationSafe({
        eventType: 'payment_confirmed',
        recipientEmail: result.officialEmail,
        recipientPhone: result.officialPhone,
        payload: {
          entitlementId: result.entitlement.id,
          paymentReference: result.entitlement.paymentReference
        }
      });
    }

    return result.entitlement;
  }

  /**
   * Reconciles a signed Paystack/Flutterwave webhook through the sole BillingRemediationEngine
   * and activates the corresponding commercial entitlement ONLY after verified settlement,
   * rejecting invalid signatures, cross-tenant mismatches, replays, and pending/failed payments.
   */
  async reconcileProviderWebhook(input: {
    provider: BillingPaymentProvider;
    rawBody: Buffer;
    headers: IncomingHttpHeaders;
    correlationId?: string;
  }): Promise<{
    alreadyProcessed: boolean;
    status: string;
    receipt?: ReceiptRecord;
    entitlement: CommercialEntitlementRecord | null;
  }> {
    if (!this.billingEngine) {
      throw new CommercialEntitlementError(
        'PAYMENT_ENGINE_UNAVAILABLE',
        'Authoritative BillingRemediationEngine is required for webhook settlement reconciliation.',
        503
      );
    }

    let webhookResult;
    try {
      webhookResult = await this.billingEngine.processProviderWebhook(input);
    } catch (err) {
      if (err instanceof BillingRemediationError) {
        throw new CommercialEntitlementError(err.code, err.message, err.httpStatus);
      }
      if (err instanceof ProviderIntegrationError) {
        const status = err.code === 'PROVIDER_UNAVAILABLE' ? 503 : err.code === 'PROVIDER_NOT_CONFIGURED' ? 503 : 422;
        throw new CommercialEntitlementError(err.code, err.message, status);
      }
      throw err;
    }

    const parsedBody = JSON.parse(input.rawBody.toString('utf8')) as Record<string, unknown>;
    const dataNode =
      parsedBody.data && typeof parsedBody.data === 'object'
        ? (parsedBody.data as Record<string, unknown>)
        : parsedBody;
    const reference = String(dataNode.reference || dataNode.tx_ref || '').trim();
    const tx = reference ? this.billingEngine.getTransactionByReference(reference) : undefined;
    const obligation = tx ? this.billingEngine.getObligationById(tx.obligationId) : undefined;

    if (!tx || !obligation || !obligation.entitlementId || !obligation.customerId) {
      return {
        alreadyProcessed: webhookResult.alreadyProcessed,
        status: webhookResult.status,
        receipt: webhookResult.receipt,
        entitlement: null
      };
    }

    if (webhookResult.status !== 'settled') {
      // Pending or failed webhook MUST NEVER activate an entitlement!
      if (webhookResult.status === 'failed') {
        await inTransaction(this.pool, async client => {
          await applyControlPlaneContextIfConfigured(client, 'webhook-reconciler');
          await client.query(
            `UPDATE production.customer_commercial_entitlements
             SET settlement_status = 'failed', updated_at = now()
             WHERE id = $1 AND settlement_status <> 'verified'`,
            [obligation.entitlementId]
          );
        });
      }
      return {
        alreadyProcessed: webhookResult.alreadyProcessed,
        status: webhookResult.status,
        receipt: webhookResult.receipt,
        entitlement: null
      };
    }

    if (tx.tenantId !== obligation.tenantId) {
      throw new CommercialEntitlementError(
        'CROSS_TENANT_WEBHOOK_MISMATCH',
        'Webhook transaction tenant does not match the linked commercial obligation tenant.',
        403
      );
    }

    const linkedInvoice = tx.invoiceId ? this.billingEngine.getInvoiceById(tx.invoiceId) : undefined;
    const settlementRec = this.billingEngine.getSettlementByTransactionId(tx.id);
    const entitlement = await this.verifyPaymentAndActivateEntitlement(
      {
        entitlementId: obligation.entitlementId,
        customerId: obligation.customerId,
        paymentReference: tx.reference,
        provider: tx.provider as 'paystack' | 'flutterwave' | 'bank_transfer',
        expectedInvoiceReference: linkedInvoice?.invoiceNumber,
        expectedOnboardingApplicationId: obligation.onboardingApplicationId
      },
      {
        verifySettlement: async () => ({
          verified: true,
          status: 'verified',
          settledAmountMinor: tx.amountMinor,
          currency: tx.currency,
          providerTransactionId: tx.providerTransactionId,
          settlementId: settlementRec?.providerSettlementId,
          receiptNumber: webhookResult.receipt?.receiptNumber
        })
      }
    );

    return {
      alreadyProcessed: webhookResult.alreadyProcessed,
      status: webhookResult.status,
      receipt: webhookResult.receipt,
      entitlement
    };
  }

  /**
   * Processes a Platform-Admin-authorized refund for a settled commercial entitlement via
   * BillingRemediationEngine, updating the ledger and entitlement state cleanly.
   */
  async processEntitlementRefund(input: {
    entitlementId: string;
    amountMinor: number;
    reason: string;
    idempotencyKey: string;
    authorizedByPlatformAdmin: string;
    actorRole?: string;
  }): Promise<{
    refund: RefundRecord;
    entitlement: CommercialEntitlementRecord;
    reusedIdempotent: boolean;
  }> {
    if (input.actorRole && input.actorRole !== 'super_admin') {
      throw new CommercialEntitlementError(
        'PLATFORM_ADMIN_REQUIRED',
        'Refund execution requires Platform Administrator authority.',
        403
      );
    }
    if (!this.billingEngine) {
      throw new CommercialEntitlementError(
        'PAYMENT_ENGINE_UNAVAILABLE',
        'Authoritative BillingRemediationEngine is required for refund processing.',
        503
      );
    }

    const nowMs = this.nowFn();
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, input.authorizedByPlatformAdmin);
      const found = await client.query<Record<string, unknown>>(
        `SELECT e.*, a.tenant_id
         FROM production.customer_commercial_entitlements e
         JOIN production.customer_onboarding_applications a ON a.id = e.onboarding_application_id
         WHERE e.id = $1
         FOR UPDATE OF e`,
        [input.entitlementId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new CommercialEntitlementError('ENTITLEMENT_NOT_FOUND', 'Commercial entitlement not found.', 404);
      }
      if (!row.payment_reference) {
        throw new CommercialEntitlementError('PAYMENT_NOT_FOUND', 'No settled payment reference is bound to this entitlement.', 404);
      }

      const proposalJson =
        row.proposal_json && typeof row.proposal_json === 'object'
          ? { ...(row.proposal_json as Record<string, unknown>) }
          : {};
      const billingTenantId =
        typeof proposalJson.billingTenantId === 'string' && proposalJson.billingTenantId
          ? proposalJson.billingTenantId
          : normalizeBillingTenantId(String(row.customer_id), row);

      let refundRes;
      try {
        refundRes = await this.billingEngine!.processRefund({
          tenantId: billingTenantId,
          reference: String(row.payment_reference),
          amountMinor: input.amountMinor,
          reason: input.reason,
          idempotencyKey: input.idempotencyKey,
          authorizedBy: input.authorizedByPlatformAdmin,
          isPlatformAdmin: true
        });
      } catch (err) {
        if (err instanceof BillingRemediationError) {
          throw new CommercialEntitlementError(err.code, err.message, err.httpStatus);
        }
        throw err;
      }

      const isFullRefund = refundRes.transactionStatus === 'refunded';
      const auditTrail = Array.isArray(proposalJson.auditTrail)
        ? [...(proposalJson.auditTrail as Array<Record<string, unknown>>)]
        : [];
      auditTrail.push({
        event: isFullRefund ? 'PAYMENT_REFUNDED_FULL' : 'PAYMENT_REFUNDED_PARTIAL',
        actor: input.authorizedByPlatformAdmin,
        at: new Date(nowMs).toISOString(),
        refundId: refundRes.refund.id,
        amountMinor: input.amountMinor,
        reason: input.reason
      });
      proposalJson.auditTrail = auditTrail;
      proposalJson.lastRefundId = refundRes.refund.id;

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.customer_commercial_entitlements
         SET settlement_status = CASE WHEN $2 THEN 'refunded' ELSE settlement_status END,
             entitlement_status = CASE WHEN $2 THEN 'revoked' ELSE entitlement_status END,
             proposal_json = $3::jsonb,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [input.entitlementId, isFullRefund, JSON.stringify(proposalJson)]
      );

      return {
        refund: refundRes.refund,
        entitlement: mapEntitlementRow(updated.rows[0]),
        reusedIdempotent: refundRes.reusedIdempotent
      };
    });
  }

  /**
   * Explicitly authorized zero-payment arrangement (strictly Platform Administrator only,
   * policy-governed, bound to customer + application + accepted agreement + snapshot + optional expiry).
   */
  async authorizeZeroPaymentArrangement(input: {
    entitlementId: string;
    authorizedByPlatformAdmin: string;
    actorRole?: string;
    reason: string;
    policyCode?: string;
    policyAllowsZeroPayment?: boolean;
    expiresAt?: string | null;
    expectedSnapshotHash?: string;
  }): Promise<CommercialEntitlementRecord> {
    if (input.actorRole && input.actorRole !== 'super_admin') {
      throw new CommercialEntitlementError(
        'PLATFORM_ADMIN_REQUIRED',
        'Only an authorized Platform Administrator may approve a zero-payment commercial exception.',
        403
      );
    }
    if (input.policyAllowsZeroPayment === false) {
      throw new CommercialEntitlementError(
        'ZERO_PAYMENT_POLICY_DISALLOWED',
        'Commercial policy does not permit a zero-payment exception for this arrangement.',
        403
      );
    }
    if (!input.authorizedByPlatformAdmin?.trim() || !input.reason?.trim() || input.reason.trim().length < 5) {
      throw new CommercialEntitlementError(
        'ZERO_PAYMENT_AUTHORIZATION_REQUIRED',
        'Platform administrator identity and documented reason (at least 5 characters) are required for a zero-payment arrangement.',
        400
      );
    }

    const nowMs = this.nowFn();
    let expiresAtDate: Date | null = null;
    if (input.expiresAt) {
      const parsedMs = Date.parse(input.expiresAt);
      if (Number.isNaN(parsedMs) || parsedMs <= nowMs) {
        throw new CommercialEntitlementError(
          'ZERO_PAYMENT_EXPIRY_INVALID',
          'Zero-payment authorization expiry must be a valid future timestamp.',
          400
        );
      }
      expiresAtDate = new Date(parsedMs);
    }

    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, input.authorizedByPlatformAdmin);
      const found = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.customer_commercial_entitlements WHERE id = $1 FOR UPDATE`,
        [input.entitlementId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new CommercialEntitlementError('ENTITLEMENT_NOT_FOUND', 'Commercial entitlement not found.', 404);
      }
      if (String(row.agreement_status) !== 'accepted') {
        throw new CommercialEntitlementError(
          'AGREEMENT_NOT_ACCEPTED',
          'Commercial agreement must be accepted before zero-payment authorization.',
          409
        );
      }
      if (['revoked', 'superseded'].includes(String(row.entitlement_status))) {
        throw new CommercialEntitlementError(
          'ENTITLEMENT_NOT_ELIGIBLE',
          `Entitlement in state '${row.entitlement_status}' cannot receive zero-payment authorization.`,
          409
        );
      }

      const proposalJson =
        row.proposal_json && typeof row.proposal_json === 'object'
          ? { ...(row.proposal_json as Record<string, unknown>) }
          : {};

      if (
        input.expectedSnapshotHash &&
        typeof proposalJson.commercialSnapshotHash === 'string' &&
        proposalJson.commercialSnapshotHash !== input.expectedSnapshotHash
      ) {
        throw new CommercialEntitlementError(
          'COMMERCIAL_SNAPSHOT_MISMATCH',
          'Zero-payment authorization snapshot hash does not match the accepted commercial agreement.',
          409
        );
      }

      const auditTrail = Array.isArray(proposalJson.auditTrail)
        ? [...(proposalJson.auditTrail as Array<Record<string, unknown>>)]
        : [];
      auditTrail.push({
        event: 'ZERO_PAYMENT_AUTHORIZED',
        actor: input.authorizedByPlatformAdmin.trim(),
        at: new Date(nowMs).toISOString(),
        policyCode: input.policyCode?.trim() || 'PLATFORM_ADMIN_APPROVED_EXCEPTION',
        reason: input.reason.trim(),
        expiresAt: expiresAtDate ? expiresAtDate.toISOString() : null,
        commercialSnapshotHash: proposalJson.commercialSnapshotHash ?? null
      });
      proposalJson.auditTrail = auditTrail;
      proposalJson.zeroPaymentPolicyCode = input.policyCode?.trim() || 'PLATFORM_ADMIN_APPROVED_EXCEPTION';
      proposalJson.zeroPaymentAuthorizedAt = new Date(nowMs).toISOString();

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.customer_commercial_entitlements
         SET payment_mode = 'authorized_zero_payment',
             settlement_status = 'zero_payment_authorized',
             settlement_verified_at = now(),
             settlement_expires_at = COALESCE($4, settlement_expires_at),
             zero_payment_authorized_by = $2,
             zero_payment_reason = $3,
             entitlement_status = 'active',
             proposal_json = $5::jsonb,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          input.entitlementId,
          input.authorizedByPlatformAdmin.trim(),
          input.reason.trim(),
          expiresAtDate,
          JSON.stringify(proposalJson)
        ]
      );
      return mapEntitlementRow(updated.rows[0]);
    });
  }

  /**
   * Suspends or revokes an entitlement (Platform Administrator governance control).
   */
  async setEntitlementGovernanceStatus(input: {
    entitlementId: string;
    action: 'suspend' | 'revoke' | 'reinstate';
    actorIdentity: string;
    actorRole?: string;
    reason: string;
  }): Promise<CommercialEntitlementRecord> {
    if (input.actorRole && input.actorRole !== 'super_admin') {
      throw new CommercialEntitlementError(
        'PLATFORM_ADMIN_REQUIRED',
        'Platform administrator authority is required to suspend, revoke, or reinstate entitlements.',
        403
      );
    }
    const nowMs = this.nowFn();
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, input.actorIdentity);
      const found = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.customer_commercial_entitlements WHERE id = $1 FOR UPDATE`,
        [input.entitlementId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new CommercialEntitlementError('ENTITLEMENT_NOT_FOUND', 'Commercial entitlement not found.', 404);
      }
      const proposalJson =
        row.proposal_json && typeof row.proposal_json === 'object'
          ? { ...(row.proposal_json as Record<string, unknown>) }
          : {};
      proposalJson.suspended = input.action === 'suspend';
      proposalJson.governanceReason = input.reason.trim();
      const auditTrail = Array.isArray(proposalJson.auditTrail)
        ? [...(proposalJson.auditTrail as Array<Record<string, unknown>>)]
        : [];
      auditTrail.push({
        event: `ENTITLEMENT_${input.action.toUpperCase()}`,
        actor: input.actorIdentity,
        at: new Date(nowMs).toISOString(),
        reason: input.reason.trim()
      });
      proposalJson.auditTrail = auditTrail;

      const nextStatus =
        input.action === 'revoke'
          ? 'revoked'
          : input.action === 'reinstate'
            ? 'active'
            : String(row.entitlement_status);

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.customer_commercial_entitlements
         SET entitlement_status = $2,
             proposal_json = $3::jsonb,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [input.entitlementId, nextStatus, JSON.stringify(proposalJson)]
      );
      return mapEntitlementRow(updated.rows[0]);
    });
  }

  /**
   * Tenant/customer-isolated read of commercial entitlement, invoice, transactions,
   * receipts, and recurring subscription status (strictly read-only — NEVER settles on GET).
   */
  async getEntitlementStatusForCustomer(
    entitlementId: string,
    customerId: string,
    options?: { isPlatformAdmin?: boolean }
  ): Promise<{
    entitlement: CommercialEntitlementRecord;
    invoice: BillingInvoiceRecord | null;
    obligation: PaymentObligationRecord | null;
    transactions: PaymentTransactionRecord[];
    receipts: ReceiptRecord[];
    subscription: RecurringSubscriptionRecord | null;
  }> {
    const entitlement = await inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, customerId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.customer_commercial_entitlements WHERE id = $1`,
        [entitlementId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new CommercialEntitlementError('ENTITLEMENT_NOT_FOUND', 'Commercial entitlement not found.', 404);
      }
      if (!options?.isPlatformAdmin && String(row.customer_id) !== customerId) {
        throw new CommercialEntitlementError('CUSTOMER_MISMATCH', 'Commercial entitlement belongs to another customer.', 403);
      }
      return mapEntitlementRow(row);
    });

    const obligationId =
      typeof entitlement.proposal.billingEngineObligationId === 'string'
        ? entitlement.proposal.billingEngineObligationId
        : null;
    const invoiceId =
      typeof entitlement.proposal.billingEngineInvoiceId === 'string'
        ? entitlement.proposal.billingEngineInvoiceId
        : null;
    const billingTenantId =
      typeof entitlement.proposal.billingTenantId === 'string'
        ? entitlement.proposal.billingTenantId
        : `cust-tenant-${entitlement.customerId}`;

    const obligation = this.billingEngine && obligationId ? this.billingEngine.getObligationById(obligationId) ?? null : null;
    const invoice = this.billingEngine && invoiceId ? this.billingEngine.getInvoiceById(invoiceId) ?? null : null;
    const transactions = this.billingEngine && obligationId ? this.billingEngine.getTransactionsForObligation(obligationId) : [];
    const receipts = this.billingEngine && invoiceId ? this.billingEngine.getReceiptsForInvoice(invoiceId) : [];
    const subscription = this.billingEngine
      ? this.billingEngine.getSubscriptionsForTenant(billingTenantId).find(s => s.entitlementId === entitlement.id) ?? null
      : null;

    return { entitlement, invoice, obligation, transactions, receipts, subscription };
  }

  /**
   * Fail-closed pre-provisioning gate enforcing EVERY commercial, invoice, settlement,
   * snapshot, expiry, zero-payment, and concurrency invariant at the provisioning execution boundary.
   */
  async assertProvisioningEntitlementValid(input: {
    entitlementId: string;
    customerId: string;
    onboardingApplicationId: string;
    iiapeProfileId: string;
    iiapeProfileVersion: number;
    compositionHash: string;
    expectedSnapshotHash?: string;
    bindProvisioningRunId?: string;
  }): Promise<CommercialEntitlementRecord> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, 'provisioning-entitlement-gate');
      const res = await client.query<Record<string, unknown>>(
        `SELECT e.*,
                a.verification_status,
                a.composition_hash AS app_composition_hash,
                p.current_version AS profile_current_version,
                p.lifecycle_state AS profile_lifecycle_state,
                p.composition_hash AS profile_composition_hash
         FROM production.customer_commercial_entitlements e
         JOIN production.customer_onboarding_applications a ON a.id = e.onboarding_application_id
         JOIN production.iiape_architecture_profiles p ON p.id = e.iiape_profile_id
         WHERE e.id = $1
         FOR UPDATE OF e`,
        [input.entitlementId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new CommercialEntitlementError('ENTITLEMENT_NOT_FOUND', 'Commercial entitlement not found.', 404);
      }
      if (String(row.customer_id) !== input.customerId) {
        throw new CommercialEntitlementError('ENTITLEMENT_CUSTOMER_MISMATCH', 'Payment entitlement belongs to a different customer.', 403);
      }
      if (String(row.onboarding_application_id) !== input.onboardingApplicationId) {
        throw new CommercialEntitlementError('ENTITLEMENT_INSTITUTION_MISMATCH', 'Payment entitlement belongs to a different institution.', 403);
      }
      if (!['approved', 'approved_with_kyc_grace'].includes(String(row.verification_status))) {
        throw new CommercialEntitlementError('INSTITUTIONAL_VERIFICATION_REQUIRED', 'Institution has not passed required verification gates.', 403);
      }
      if (String(row.profile_lifecycle_state) !== 'admin_approved') {
        throw new CommercialEntitlementError('IIAPE_PROFILE_NOT_APPROVED', 'IIAPE profile has not received required approval.', 409);
      }
      if (
        String(row.iiape_profile_id) !== input.iiapeProfileId ||
        Number(row.iiape_profile_version) !== input.iiapeProfileVersion ||
        Number(row.profile_current_version) !== input.iiapeProfileVersion
      ) {
        throw new CommercialEntitlementError(
          'IIAPE_PROFILE_VERSION_MISMATCH',
          'Commercial entitlement does not match the approved IIAPE profile ID and version.',
          409
        );
      }
      if (
        String(row.composition_hash) !== input.compositionHash ||
        String(row.profile_composition_hash) !== input.compositionHash
      ) {
        throw new CommercialEntitlementError(
          'FEATURE_COMPOSITION_MISMATCH',
          'Feature composition has been modified and is not covered by the accepted commercial agreement.',
          409
        );
      }

      const proposalJson =
        row.proposal_json && typeof row.proposal_json === 'object'
          ? (row.proposal_json as Record<string, unknown>)
          : {};

      if (
        input.expectedSnapshotHash &&
        typeof proposalJson.commercialSnapshotHash === 'string' &&
        proposalJson.commercialSnapshotHash !== input.expectedSnapshotHash
      ) {
        throw new CommercialEntitlementError(
          'COMMERCIAL_SNAPSHOT_MISMATCH',
          'Provisioning contract commercial snapshot does not match the accepted commercial agreement.',
          409
        );
      }

      if (String(row.agreement_status) !== 'accepted') {
        throw new CommercialEntitlementError('AGREEMENT_NOT_ACCEPTED', 'Commercial agreement has not been accepted.', 409);
      }

      if (proposalJson.suspended === true) {
        throw new CommercialEntitlementError('ENTITLEMENT_SUSPENDED', 'Commercial entitlement is currently suspended.', 402);
      }

      if (String(row.entitlement_status) !== 'active') {
        throw new CommercialEntitlementError('ENTITLEMENT_INACTIVE', 'Commercial entitlement is not active.', 402);
      }

      const settlementStatus = String(row.settlement_status);
      const isAuthorizedZeroPayment =
        settlementStatus === 'zero_payment_authorized' && Boolean(row.zero_payment_authorized_by);

      // Paid mode MUST have a valid invoice reference & verified settlement
      if (!isAuthorizedZeroPayment && !row.invoice_reference) {
        throw new CommercialEntitlementError(
          'INVOICE_MISSING',
          'A valid commercial invoice is required before provisioning.',
          402
        );
      }

      const validSettlement = settlementStatus === 'verified' || isAuthorizedZeroPayment;
      if (!validSettlement) {
        const code =
          settlementStatus === 'expired'
            ? 'PAYMENT_EXPIRED'
            : settlementStatus === 'pending'
              ? 'PAYMENT_PENDING'
              : settlementStatus === 'failed'
                ? 'PAYMENT_FAILED'
                : settlementStatus === 'refunded'
                  ? 'PAYMENT_REFUNDED'
                  : 'PAYMENT_UNVERIFIED';
        throw new CommercialEntitlementError(
          code,
          'Verified payment settlement or explicitly authorized zero-payment arrangement is required before provisioning.',
          402
        );
      }

      if (row.settlement_expires_at && new Date(String(row.settlement_expires_at)).getTime() <= this.nowFn()) {
        throw new CommercialEntitlementError('PAYMENT_EXPIRED', 'Payment settlement or zero-payment authorization has expired.', 402);
      }

      // Concurrency / single-use entitlement binding check
      if (input.bindProvisioningRunId?.trim()) {
        const requestedRunId = input.bindProvisioningRunId.trim();
        const boundRunId = row.bound_provisioning_run_id ? String(row.bound_provisioning_run_id) : null;
        if (boundRunId && boundRunId !== requestedRunId) {
          throw new CommercialEntitlementError(
            'ENTITLEMENT_ALREADY_CONSUMED',
            `Commercial entitlement is already bound to provisioning run '${boundRunId}' and cannot be concurrently consumed by '${requestedRunId}'.`,
            409
          );
        }
        if (!boundRunId) {
          const boundUpdated = await client.query<Record<string, unknown>>(
            `UPDATE production.customer_commercial_entitlements
             SET bound_provisioning_run_id = $2,
                 updated_at = now()
             WHERE id = $1
             RETURNING *`,
            [input.entitlementId, requestedRunId]
          );
          if (boundUpdated.rows[0]) {
            return mapEntitlementRow(boundUpdated.rows[0]);
          }
        }
      }

      return mapEntitlementRow(row);
    });
  }

  private async emitNotificationSafe(input: {
    eventType: Parameters<CustomerOnboardingCmagNotifier['notify']>[0]['eventType'];
    recipientEmail: string;
    recipientPhone?: string | null;
    payload: Record<string, unknown>;
  }): Promise<void> {
    if (!this.notifier) return;
    try {
      await this.notifier.notify({
        ...input,
        emailProvider: 'resend',
        smsWhatsappProvider: 'sendchamp'
      });
    } catch {
      // Messaging failure must never falsify or block commercial state.
    }
  }
}
