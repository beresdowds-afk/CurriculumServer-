import type {
  AuthoritativePriceBook,
  CommercialPromoOffer,
  CommercialQuoteRequest,
  CommercialQuoteResult,
  FinancialReportingSummary,
  PriceBookItem,
  PriceChangeAuditEntry,
  StudentOveragePolicyConfig,
  TaxPolicyRule
} from '../../packages/shared-types/src/commercialBillingArchitecture';

export interface ActiveCommercialCatalogResponse {
  priceBook: AuthoritativePriceBook;
  paymentExecutionStatus: {
    livePaymentsEnabled: boolean;
    sandboxPaymentsEnabled: boolean;
    notice: string;
  };
}

export interface AdminPriceBookBundle {
  activePriceBook: AuthoritativePriceBook;
  auditLogs: PriceChangeAuditEntry[];
  paymentExecutionStatus: {
    livePaymentsEnabled: boolean;
    sandboxPaymentsEnabled: boolean;
  };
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
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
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
    throw new Error(payload?.error || `Commercial billing API failed (${response.status})`);
  }
  return payload.data as T;
}

export const commercialBillingClient = {
  async getActiveCatalog(): Promise<ActiveCommercialCatalogResponse> {
    return apiRequest<ActiveCommercialCatalogResponse>('/api/v1/commercial/catalog/active');
  },

  async calculateQuote(request: CommercialQuoteRequest): Promise<CommercialQuoteResult> {
    return apiRequest<CommercialQuoteResult>('/api/v1/commercial/quotes/calculate', {
      method: 'POST',
      body: JSON.stringify(request)
    });
  },

  async getAdminPriceBook(): Promise<AdminPriceBookBundle> {
    return apiRequest<AdminPriceBookBundle>('/api/v1/admin/commercial/price-book');
  },

  async upsertPriceBookItem(item: PriceBookItem, reason: string): Promise<PriceBookItem> {
    return apiRequest<PriceBookItem>('/api/v1/admin/commercial/price-book/items', {
      method: 'PUT',
      body: JSON.stringify({ item, reason })
    });
  },

  async approvePriceBookItem(
    serviceId: string,
    reason: string,
    publishImmediately = false
  ): Promise<PriceBookItem> {
    return apiRequest<PriceBookItem>(
      `/api/v1/admin/commercial/price-book/items/${encodeURIComponent(serviceId)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({ reason, publishImmediately })
      }
    );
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
    return apiRequest<AuthoritativePriceBook>('/api/v1/admin/commercial/price-book/schedule-policy', {
      method: 'PATCH',
      body: JSON.stringify({ ...patch, reason })
    });
  },

  async upsertTaxRule(rule: TaxPolicyRule, reason: string): Promise<TaxPolicyRule> {
    return apiRequest<TaxPolicyRule>('/api/v1/admin/commercial/tax-rules', {
      method: 'PUT',
      body: JSON.stringify({ rule, reason })
    });
  },

  async upsertPromoOffer(promo: CommercialPromoOffer, reason: string): Promise<CommercialPromoOffer> {
    return apiRequest<CommercialPromoOffer>('/api/v1/admin/commercial/promos', {
      method: 'PUT',
      body: JSON.stringify({ promo, reason })
    });
  },

  async updateStudentOveragePolicy(
    policy: Partial<StudentOveragePolicyConfig>,
    reason: string
  ): Promise<StudentOveragePolicyConfig> {
    return apiRequest<StudentOveragePolicyConfig>('/api/v1/admin/commercial/student-overage-policy', {
      method: 'PATCH',
      body: JSON.stringify({ policy, reason })
    });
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
  async getTenantBillingSummary(tenantId: string): Promise<any> {
    return apiRequest<any>(
      `/api/v1/commercial/billing/tenants/${encodeURIComponent(tenantId)}/summary`
    );
  },

  async createOneTimeAcquisition(payload: Record<string, unknown>): Promise<any> {
    return apiRequest<any>('/api/v1/commercial/billing/acquisitions/one-time', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async createLeaseToOwnContract(payload: Record<string, unknown>): Promise<any> {
    return apiRequest<any>('/api/v1/commercial/billing/acquisitions/lease-to-own', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async issueLeaseInstallmentObligation(
    contractId: string,
    installmentNumber: number,
    payload: { tenantId: string; requestedAmountMinor?: number }
  ): Promise<any> {
    return apiRequest<any>(
      `/api/v1/commercial/billing/acquisitions/${encodeURIComponent(contractId)}/installments/${installmentNumber}/obligation`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  },

  async createEarlySettlementObligation(contractId: string, tenantId: string): Promise<any> {
    return apiRequest<any>(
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
  }): Promise<any> {
    return apiRequest<any>('/api/v1/commercial/billing/payments/initialize', {
      method: 'POST',
      headers: {
        'Idempotency-Key': payload.idempotencyKey
      },
      body: JSON.stringify(payload)
    });
  },

  async verifyPaymentReference(tenantId: string, reference: string): Promise<any> {
    return apiRequest<any>('/api/v1/commercial/billing/payments/verify', {
      method: 'POST',
      body: JSON.stringify({ tenantId, reference })
    });
  },

  async getAdminBillingOverview(): Promise<any> {
    return apiRequest<any>('/api/v1/admin/commercial/billing/overview');
  },

  async getAdminPaymentReadiness(): Promise<any> {
    return apiRequest<any>('/api/v1/admin/commercial/billing/readiness');
  },

  async runAdminRecurringBillingCycle(asOfDate?: string): Promise<any> {
    return apiRequest<any>('/api/v1/admin/commercial/billing/recurring-cycle/run', {
      method: 'POST',
      body: JSON.stringify({ asOfDate })
    });
  },

  async evaluateAdminLeaseDelinquencies(asOfDate?: string): Promise<any> {
    return apiRequest<any>('/api/v1/admin/commercial/billing/lease-delinquencies/evaluate', {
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
  }): Promise<any> {
    return apiRequest<any>('/api/v1/admin/commercial/billing/refunds', {
      method: 'POST',
      headers: {
        'Idempotency-Key': payload.idempotencyKey
      },
      body: JSON.stringify(payload)
    });
  },

  // Authoritative Pay-As-You-Go Service Billing APIs (Communication, Domains, Vehicle Tracking, Consolidated Invoices)
  async getCustomerPaygDashboard(tenantId: string): Promise<any> {
    return apiRequest<any>(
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
  }): Promise<any> {
    return apiRequest<any>('/api/v1/commercial/payg/domains/register', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async updatePaygDomainAutoCharge(
    domainId: string,
    payload: { tenantId: string; autoRenew: boolean; customerAutoChargeAuthorized: boolean }
  ): Promise<any> {
    return apiRequest<any>(`/api/v1/commercial/payg/domains/${encodeURIComponent(domainId)}/auto-charge`, {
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
  }): Promise<any> {
    return apiRequest<any>('/api/v1/commercial/payg/tracking/subscriptions', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async cancelVehicleTrackingSubscription(
    subscriptionId: string,
    payload: { tenantId: string; reason: string }
  ): Promise<any> {
    return apiRequest<any>(
      `/api/v1/commercial/payg/tracking/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  },

  async getAdminPaygOverview(): Promise<any> {
    return apiRequest<any>('/api/v1/admin/commercial/payg/overview');
  },

  async generateAdminConsolidatedPaygInvoice(payload: {
    tenantId: string;
    schoolId: string;
    billingPeriod: string;
    currency: string;
    creditAdjustmentMinor?: number;
    creditAdjustmentReason?: string;
  }): Promise<any> {
    return apiRequest<any>('/api/v1/admin/commercial/payg/invoices/consolidate', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async runAdminPaygScheduledJob(payload: {
    jobType: string;
    asOfDate?: string;
    tenantId?: string;
    billingPeriod?: string;
  }): Promise<any> {
    return apiRequest<any>('/api/v1/admin/commercial/payg/jobs/run', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }
};
