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
  }
};
