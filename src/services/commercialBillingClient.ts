import type {
  AuthoritativePriceBook,
  CommercialPromoOffer,
  CommercialQuoteRequest,
  CommercialQuoteResult,
  FinancialReportingSummary,
  PriceBookItem,
  PriceBookVersionSummary,
  PriceChangeAuditEntry,
  PublicCommercialBillingCycle,
  PublicCommercialCatalog,
  PublicCommercialPlan,
  StudentOveragePolicyConfig,
  TaxPolicyRule
} from '../../packages/shared-types/src/commercialBillingArchitecture';

export interface ActiveCommercialCatalogResponse {
  catalog: PublicCommercialCatalog;
  paymentExecutionStatus: {
    livePaymentsEnabled: boolean;
    sandboxPaymentsEnabled: boolean;
    notice: string;
  };
}

export interface AdminPriceBookBundle {
  activePriceBook: AuthoritativePriceBook;
  publishedPriceBook: AuthoritativePriceBook | null;
  workingDraftPriceBook: AuthoritativePriceBook | null;
  versions: PriceBookVersionSummary[];
  allPriceBooks: AuthoritativePriceBook[];
  auditLogs: PriceChangeAuditEntry[];
  storageMode?: string;
  stateVersion?: number;
  paymentExecutionStatus: {
    livePaymentsEnabled: boolean;
    sandboxPaymentsEnabled: boolean;
  };
}

export interface ValidatedPublicPlanSelection {
  priceBookVersionId: string;
  versionCode: string;
  currency: 'NGN';
  billingCycle: PublicCommercialBillingCycle;
  plan: PublicCommercialPlan;
  authoritativeAmountNgn: number | null;
  vatRatePercent: number;
  vatAmountNgn: number;
  grossAmountNgn: number | null;
  isCustomQuote: boolean;
}

export interface CustomerCommercialPaymentStatus {
  entitlementId: string;
  onboardingApplicationId: string;
  agreementStatus: 'proposed' | 'accepted' | 'rejected' | 'superseded';
  invoiceReference: string | null;
  paymentReference: string | null;
  paymentProvider: string | null;
  settlementStatus:
    | 'unpaid'
    | 'pending'
    | 'verified'
    | 'expired'
    | 'failed'
    | 'refunded'
    | 'zero_payment_authorized';
  settlementVerifiedAt: string | null;
  entitlementStatus: 'pending' | 'active' | 'revoked' | 'superseded';
  currency: string;
  totalDueMinor: number;
  commercialSnapshotHash: string | null;
  invoice: Record<string, unknown> | null;
  obligation: Record<string, unknown> | null;
  transactions: Array<Record<string, unknown>>;
  receipts: Array<Record<string, unknown>>;
  subscription: Record<string, unknown> | null;
}

export class CommercialApiError extends Error {
  public readonly code?: string;
  public readonly status?: number;
  public readonly requiresReconfirmation?: boolean;
  public readonly currentPriceBookVersionId?: string | null;
  public readonly currentVersionCode?: string | null;

  constructor(
    message: string,
    meta?: {
      code?: string;
      status?: number;
      requiresReconfirmation?: boolean;
      currentPriceBookVersionId?: string | null;
      currentVersionCode?: string | null;
    }
  ) {
    super(message);
    this.name = 'CommercialApiError';
    this.code = meta?.code;
    this.status = meta?.status;
    this.requiresReconfirmation = meta?.requiresReconfirmation;
    this.currentPriceBookVersionId = meta?.currentPriceBookVersionId;
    this.currentVersionCode = meta?.currentVersionCode;
  }
}

type PriceBookSyncListener = () => void;
const priceBookListeners = new Set<PriceBookSyncListener>();
let inFlightActiveCatalogRequest: Promise<ActiveCommercialCatalogResponse> | null = null;

export function subscribePriceBookUpdates(listener: PriceBookSyncListener): () => void {
  priceBookListeners.add(listener);
  return () => {
    priceBookListeners.delete(listener);
  };
}

export function notifyPriceBookUpdated(): void {
  inFlightActiveCatalogRequest = null;
  for (const listener of priceBookListeners) {
    try {
      listener();
    } catch {
      // Ignore individual subscriber errors so all views remain synced
    }
  }
}

function getAuthToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return (
      window.sessionStorage.getItem('cf_control_plane_jwt') ||
      window.sessionStorage.getItem('cf_school_flow_jwt') ||
      window.sessionStorage.getItem('curriculum_server_admin_token') ||
      window.localStorage.getItem('curriculum_server_admin_token') ||
      window.sessionStorage.getItem('curriculum_server_tenant_token') ||
      window.localStorage.getItem('curriculum_server_tenant_token') ||
      window.localStorage.getItem('cs_jwt_token') ||
      null
    );
  } catch {
    return null;
  }
}

async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const method = (init.method || 'GET').toUpperCase();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(method !== 'GET' && method !== 'HEAD' ? { 'X-Requested-With': 'XMLHttpRequest' } : {}),
    ...(init.headers as Record<string, string> | undefined)
  };
  if (token && !headers.Authorization) {
    headers.Authorization = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
  }
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    headers
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.success === false) {
    throw new CommercialApiError(
      payload?.error || `Commercial billing API failed (${response.status})`,
      {
        code: typeof payload?.code === 'string' ? payload.code : undefined,
        status: response.status,
        requiresReconfirmation: Boolean(payload?.requiresReconfirmation),
        currentPriceBookVersionId: payload?.currentPriceBookVersionId ?? null,
        currentVersionCode: payload?.currentVersionCode ?? null
      }
    );
  }
  return payload.data as T;
}

export const commercialBillingClient = {
  async getActiveCatalog(): Promise<ActiveCommercialCatalogResponse> {
    if (!inFlightActiveCatalogRequest) {
      inFlightActiveCatalogRequest = apiRequest<ActiveCommercialCatalogResponse>(
        '/api/v1/commercial/catalog/active',
        { cache: 'no-store' }
      ).finally(() => {
        inFlightActiveCatalogRequest = null;
      });
    }
    return inFlightActiveCatalogRequest;
  },

  async validatePublicPlanSelection(payload: {
    planId?: string;
    serviceId?: string;
    billingCycle: PublicCommercialBillingCycle;
    expectedPriceBookVersionId?: string;
    clientSuppliedAmountNgn?: number;
  }): Promise<ValidatedPublicPlanSelection> {
    return apiRequest<ValidatedPublicPlanSelection>('/api/v1/commercial/checkout/validate-selection', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async calculateQuote(request: CommercialQuoteRequest): Promise<CommercialQuoteResult> {
    return apiRequest<CommercialQuoteResult>('/api/v1/commercial/quotes/calculate', {
      method: 'POST',
      body: JSON.stringify(request)
    });
  },

  async getAdminPriceBook(): Promise<AdminPriceBookBundle> {
    return apiRequest<AdminPriceBookBundle>('/api/v1/admin/commercial/price-book', {
      cache: 'no-store'
    });
  },

  async createDraftVersion(payload: {
    reason: string;
    versionCode?: string;
    baseVersionId?: string;
  }): Promise<AuthoritativePriceBook> {
    const created = await apiRequest<AuthoritativePriceBook>('/api/v1/admin/commercial/price-book/versions', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    notifyPriceBookUpdated();
    return created;
  },

  async submitPriceBookVersion(versionId: string, reason: string): Promise<AuthoritativePriceBook> {
    const submitted = await apiRequest<AuthoritativePriceBook>(
      `/api/v1/admin/commercial/price-book/versions/${encodeURIComponent(versionId)}/submit`,
      {
        method: 'POST',
        body: JSON.stringify({ reason })
      }
    );
    notifyPriceBookUpdated();
    return submitted;
  },

  async approvePriceBookVersion(versionId: string, reason: string): Promise<AuthoritativePriceBook> {
    const approved = await apiRequest<AuthoritativePriceBook>(
      `/api/v1/admin/commercial/price-book/versions/${encodeURIComponent(versionId)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({ reason })
      }
    );
    notifyPriceBookUpdated();
    return approved;
  },

  async rejectPriceBookVersion(versionId: string, reason: string): Promise<AuthoritativePriceBook> {
    const rejected = await apiRequest<AuthoritativePriceBook>(
      `/api/v1/admin/commercial/price-book/versions/${encodeURIComponent(versionId)}/reject`,
      {
        method: 'POST',
        body: JSON.stringify({ reason })
      }
    );
    notifyPriceBookUpdated();
    return rejected;
  },

  async publishPriceBookVersion(
    versionId: string,
    reason: string,
    expectedVersion?: number
  ): Promise<{ published: AuthoritativePriceBook; superseded?: AuthoritativePriceBook; stateVersion: number }> {
    const published = await apiRequest<{
      published: AuthoritativePriceBook;
      superseded?: AuthoritativePriceBook;
      stateVersion: number;
    }>(
      `/api/v1/admin/commercial/price-book/versions/${encodeURIComponent(versionId)}/publish`,
      {
        method: 'POST',
        body: JSON.stringify({ reason, expectedVersion })
      }
    );
    notifyPriceBookUpdated();
    return published;
  },

  async upsertPriceBookItem(item: PriceBookItem, reason: string): Promise<PriceBookItem> {
    const saved = await apiRequest<PriceBookItem>('/api/v1/admin/commercial/price-book/items', {
      method: 'PUT',
      body: JSON.stringify({ item, reason })
    });
    notifyPriceBookUpdated();
    return saved;
  },

  async archivePriceBookItem(serviceId: string, reason: string): Promise<PriceBookItem> {
    const archived = await apiRequest<PriceBookItem>(
      `/api/v1/admin/commercial/price-book/items/${encodeURIComponent(serviceId)}`,
      {
        method: 'DELETE',
        body: JSON.stringify({ reason })
      }
    );
    notifyPriceBookUpdated();
    return archived;
  },

  async approvePriceBookItem(
    serviceId: string,
    reason: string,
    publishImmediately = false
  ): Promise<PriceBookItem> {
    const approved = await apiRequest<PriceBookItem>(
      `/api/v1/admin/commercial/price-book/items/${encodeURIComponent(serviceId)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({ reason, publishImmediately })
      }
    );
    notifyPriceBookUpdated();
    return approved;
  },

  async updateSchedulePolicy(
    patch: {
      annualDiscountPercent?: number;
      monthlyInstalmentSurchargePercent?: number;
      monthlyInstalmentsPerTerm?: number;
      termsPerAcademicYear?: number;
    },
    reason: string
  ): Promise<AuthoritativePriceBook> {
    const updated = await apiRequest<AuthoritativePriceBook>('/api/v1/admin/commercial/price-book/schedule-policy', {
      method: 'PATCH',
      body: JSON.stringify({ ...patch, reason })
    });
    notifyPriceBookUpdated();
    return updated;
  },

  async upsertTaxRule(rule: TaxPolicyRule, reason: string): Promise<TaxPolicyRule> {
    const saved = await apiRequest<TaxPolicyRule>('/api/v1/admin/commercial/tax-rules', {
      method: 'PUT',
      body: JSON.stringify({ rule, reason })
    });
    notifyPriceBookUpdated();
    return saved;
  },

  async upsertPromoOffer(promo: CommercialPromoOffer, reason: string): Promise<CommercialPromoOffer> {
    const saved = await apiRequest<CommercialPromoOffer>('/api/v1/admin/commercial/promos', {
      method: 'PUT',
      body: JSON.stringify({ promo, reason })
    });
    notifyPriceBookUpdated();
    return saved;
  },

  async deletePromoOffer(promoIdOrCode: string, reason: string): Promise<CommercialPromoOffer> {
    const removed = await apiRequest<CommercialPromoOffer>(
      `/api/v1/admin/commercial/promos/${encodeURIComponent(promoIdOrCode)}`,
      {
        method: 'DELETE',
        body: JSON.stringify({ reason })
      }
    );
    notifyPriceBookUpdated();
    return removed;
  },

  async updateStudentOveragePolicy(
    policy: Partial<StudentOveragePolicyConfig>,
    reason: string
  ): Promise<StudentOveragePolicyConfig> {
    const updated = await apiRequest<StudentOveragePolicyConfig>('/api/v1/admin/commercial/student-overage-policy', {
      method: 'PATCH',
      body: JSON.stringify({ policy, reason })
    });
    notifyPriceBookUpdated();
    return updated;
  },

  async getFinancialReporting(): Promise<FinancialReportingSummary> {
    return apiRequest<FinancialReportingSummary>('/api/v1/admin/commercial/financial-reporting');
  },

  async getPriceBookReviewReport(): Promise<Array<Record<string, unknown>>> {
    return apiRequest<Array<Record<string, unknown>>>('/api/v1/admin/commercial/price-book/review-report');
  },

  async getTenantProfile(tenantId: string): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>(
      `/api/v1/commercial/tenants/${encodeURIComponent(tenantId)}/profile`
    );
  },

  async createSoftwareAcquisition(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/commercial/acquisitions', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async createSubscription(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/commercial/subscriptions', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async recordWhtCredit(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/commercial/wht-credits', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  // Authoritative Billing Engine Remediation APIs
  async getTenantBillingSummary(tenantId: string): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>(
      `/api/v1/commercial/billing/tenants/${encodeURIComponent(tenantId)}/summary`
    );
  },

  async createOneTimeAcquisition(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/commercial/billing/acquisitions/one-time', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async createLeaseToOwnContract(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/commercial/billing/acquisitions/lease-to-own', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async issueLeaseInstallmentObligation(
    contractId: string,
    installmentNumber: number,
    payload: { tenantId: string; requestedAmountMinor?: number }
  ): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>(
      `/api/v1/commercial/billing/acquisitions/${encodeURIComponent(contractId)}/installments/${installmentNumber}/obligation`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  },

  async createEarlySettlementObligation(contractId: string, tenantId: string): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>(
      `/api/v1/commercial/billing/acquisitions/${encodeURIComponent(contractId)}/early-settlement`,
      {
        method: 'POST',
        body: JSON.stringify({ tenantId })
      }
    );
  },

  async initializeObligationPayment(payload: {
    tenantId: string;
    obligationId: string;
    provider: 'paystack' | 'flutterwave';
    customerEmail: string;
    idempotencyKey: string;
  }): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/commercial/billing/payments/initialize', {
      method: 'POST',
      headers: {
        'Idempotency-Key': payload.idempotencyKey
      },
      body: JSON.stringify(payload)
    });
  },

  async verifyPaymentReference(tenantId: string, reference: string): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/commercial/billing/payments/verify', {
      method: 'POST',
      body: JSON.stringify({ tenantId, reference })
    });
  },

  async getAdminBillingOverview(): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/admin/commercial/billing/overview');
  },

  async getAdminPaymentReadiness(): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/admin/commercial/billing/readiness');
  },

  async runAdminRecurringBillingCycle(asOfDate?: string): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/admin/commercial/billing/recurring-cycle/run', {
      method: 'POST',
      body: JSON.stringify({ asOfDate })
    });
  },

  async evaluateAdminLeaseDelinquencies(asOfDate?: string): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/admin/commercial/billing/lease-delinquencies/evaluate', {
      method: 'POST',
      body: JSON.stringify({ asOfDate })
    });
  },

  async submitAdminRefund(payload: {
    tenantId: string;
    reference: string;
    amountMinor: number;
    reason: string;
    idempotencyKey: string;
  }): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/admin/commercial/billing/refunds', {
      method: 'POST',
      headers: {
        'Idempotency-Key': payload.idempotencyKey
      },
      body: JSON.stringify(payload)
    });
  },

  // Authoritative Pay-As-You-Go Service Billing APIs (Communication, Domains, Vehicle Tracking, Consolidated Invoices)
  async getCustomerPaygDashboard(tenantId: string): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>(
      `/api/v1/commercial/payg/tenants/${encodeURIComponent(tenantId)}/dashboard`
    );
  },

  async requestPaygDomainRegistration(payload: {
    tenantId: string;
    schoolId: string;
    domainName: string;
    registrar: string;
    periodMonths?: number;
    currency?: string;
    autoRenew?: boolean;
    customerAutoChargeAuthorized?: boolean;
  }): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/commercial/payg/domains/register', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async updatePaygDomainAutoCharge(
    domainId: string,
    payload: { tenantId: string; autoRenew: boolean; customerAutoChargeAuthorized: boolean }
  ): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>(`/api/v1/commercial/payg/domains/${encodeURIComponent(domainId)}/auto-charge`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async createVehicleTrackingSubscription(payload: {
    tenantId: string;
    schoolId: string;
    vehicleId: string;
    trackingDeviceId: string;
    serviceModel: string;
    provider?: string;
    serviceStartDate: string;
    billingFrequency?: string;
    currency?: string;
  }): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/commercial/payg/tracking/subscriptions', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async cancelVehicleTrackingSubscription(
    subscriptionId: string,
    payload: { tenantId: string; reason: string }
  ): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>(
      `/api/v1/commercial/payg/tracking/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  },

  async getAdminPaygOverview(): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/admin/commercial/payg/overview');
  },

  async generateAdminConsolidatedPaygInvoice(payload: {
    tenantId: string;
    schoolId: string;
    billingPeriod: string;
    currency: string;
    creditAdjustmentMinor?: number;
    creditAdjustmentReason?: string;
  }): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/admin/commercial/payg/invoices/consolidate', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async runAdminPaygScheduledJob(payload: {
    jobType: string;
    asOfDate?: string;
    tenantId?: string;
    billingPeriod?: string;
  }): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/admin/commercial/payg/jobs/run', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  // Customer Commercial Onboarding: Authoritative Proposal -> Agreement -> Invoice -> Payment Init -> Verification
  async createCustomerCommercialProposal(
    customerToken: string,
    payload: {
      onboardingApplicationId: string;
      iiapeProfileId: string;
      iiapeProfileVersion: number;
      planId?: string;
      serviceId?: string;
      expectedPriceBookVersionId?: string;
      currency?: string;
      billingPeriod: 'monthly' | 'annual' | 'lease_to_own' | 'zero_payment';
      promoCode?: string;
      termsSummary?: string;
    }
  ): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>('/api/v1/customer/commercial/proposals', {
      method: 'POST',
      headers: { Authorization: `Bearer ${customerToken}` },
      body: JSON.stringify(payload)
    });
  },

  async acceptCustomerCommercialAgreement(
    customerToken: string,
    entitlementId: string,
    payload?: { expectedSnapshotHash?: string }
  ): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>(
      `/api/v1/customer/commercial/entitlements/${encodeURIComponent(entitlementId)}/accept`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${customerToken}` },
        body: JSON.stringify(payload || {})
      }
    );
  },

  async getCustomerCommercialEntitlementStatus(
    customerToken: string,
    entitlementId: string
  ): Promise<CustomerCommercialPaymentStatus> {
    return apiRequest<CustomerCommercialPaymentStatus>(
      `/api/v1/customer/commercial/entitlements/${encodeURIComponent(entitlementId)}/payment-status`,
      {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${customerToken}` }
      }
    );
  },

  async initializeCustomerEntitlementPayment(
    customerToken: string,
    entitlementId: string,
    payload: {
      provider: 'paystack' | 'flutterwave';
      idempotencyKey: string;
      callbackUrl?: string;
    }
  ): Promise<{
    entitlement: Record<string, unknown>;
    invoice: Record<string, unknown>;
    obligation: Record<string, unknown>;
    transaction: Record<string, unknown>;
    authorizationUrl: string;
    reusedIdempotent: boolean;
  }> {
    return apiRequest(
      `/api/v1/customer/commercial/entitlements/${encodeURIComponent(entitlementId)}/payments/initialize`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${customerToken}`,
          'Idempotency-Key': payload.idempotencyKey
        },
        body: JSON.stringify(payload)
      }
    );
  },

  async verifyCustomerEntitlementPayment(
    customerToken: string,
    entitlementId: string,
    payload: {
      provider: 'paystack' | 'flutterwave' | 'bank_transfer';
      paymentReference: string;
      expectedInvoiceReference?: string;
    }
  ): Promise<Record<string, unknown>> {
    return apiRequest<Record<string, unknown>>(
      `/api/v1/customer/commercial/entitlements/${encodeURIComponent(entitlementId)}/payments/verify`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${customerToken}` },
        body: JSON.stringify(payload)
      }
    );
  }
};
