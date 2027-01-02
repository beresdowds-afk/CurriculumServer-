/**
 * Frontend API Client for CSIBPR (Curriculum Server School Instance Billing & Payments Runtime)
 *
 * Calls the authenticated school backend boundary (`/api/v1/school-billing-runtime/*`),
 * which proxies to the school's dedicated CSIBPR Cloud Run service (or local school-scoped
 * runtime in dev). Never touches provider credentials or platform SaaS billing endpoints.
 */

import type {
  CsibprAuditEvent,
  CsibprAuthorizedProviderRecord,
  CsibprBillingCategory,
  CsibprBillingSummaryReport,
  CsibprF20AccountingOutboxEvent,
  CsibprInvoiceStatus,
  CsibprPaymentTransaction,
  CsibprProviderCode,
  CsibprReconciliationEntry,
  CsibprReconciliationRunSummary,
  CsibprRuntimeReadinessReport,
  CsibprSchoolInvoice
} from '../../packages/shared-types/src/csibpr';

const CSIBPR_BASE = '/api/v1/school-billing-runtime';

function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  if (typeof window !== 'undefined') {
    const token =
      window.sessionStorage.getItem('curriculum_flow_access_token') ||
      window.sessionStorage.getItem('school_session_token') ||
      window.localStorage.getItem('curriculum_flow_access_token') ||
      window.localStorage.getItem('school_session_token');
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  }
  return headers;
}

async function csibprFetch<T>(
  path: string,
  options: { method?: string; body?: unknown; idempotencyKey?: string } = {}
): Promise<T> {
  const headers = getAuthHeaders();
  if (options.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }
  const response = await fetch(`${CSIBPR_BASE}${path}`, {
    method: options.method ?? 'GET',
    headers,
    credentials: 'include',
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });

  const payload = (await response.json().catch(() => ({}))) as {
    success?: boolean;
    error?: string;
    code?: string;
  } & T;

  if (!response.ok || payload.success === false) {
    throw new Error(payload.error || `Billing runtime request failed (${response.status}).`);
  }
  return payload;
}

export const csibprClient = {
  async getReadiness(): Promise<CsibprRuntimeReadinessReport> {
    const data = await csibprFetch<{ readiness: CsibprRuntimeReadinessReport }>('/readiness');
    return data.readiness;
  },

  async listProviders(): Promise<readonly CsibprAuthorizedProviderRecord[]> {
    const data = await csibprFetch<{ providers: readonly CsibprAuthorizedProviderRecord[] }>('/providers');
    return data.providers;
  },

  async listInvoices(filter?: { status?: CsibprInvoiceStatus }): Promise<readonly CsibprSchoolInvoice[]> {
    const qs = filter?.status ? `?status=${encodeURIComponent(filter.status)}` : '';
    const data = await csibprFetch<{ invoices: readonly CsibprSchoolInvoice[] }>(`/invoices${qs}`);
    return data.invoices;
  },

  async createInvoice(input: {
    readonly invoiceNumber?: string;
    readonly payerType: CsibprSchoolInvoice['payerType'];
    readonly payerReferenceId: string;
    readonly payerName: string;
    readonly payerEmail?: string | null;
    readonly academicSession?: string | null;
    readonly academicTerm?: string | null;
    readonly currency?: string;
    readonly dueDate: string;
    readonly discountMinor?: number;
    readonly status?: 'draft' | 'issued';
    readonly lineItems: ReadonlyArray<{
      readonly description: string;
      readonly category: CsibprBillingCategory;
      readonly quantity: number;
      readonly unitAmountMinor: number;
    }>;
  }): Promise<{ invoice: CsibprSchoolInvoice; f20OutboxEvent: CsibprF20AccountingOutboxEvent | null }> {
    return csibprFetch('/invoices', {
      method: 'POST',
      body: input
    });
  },

  async voidInvoice(invoiceId: string, reason: string): Promise<CsibprSchoolInvoice> {
    const data = await csibprFetch<{ invoice: CsibprSchoolInvoice }>(
      `/invoices/${encodeURIComponent(invoiceId)}/void`,
      { method: 'POST', body: { reason } }
    );
    return data.invoice;
  },

  async listTransactions(): Promise<readonly CsibprPaymentTransaction[]> {
    const data = await csibprFetch<{ transactions: readonly CsibprPaymentTransaction[] }>('/transactions');
    return data.transactions;
  },

  async initiatePaymentCollection(input: {
    readonly invoiceId?: string | null;
    readonly amountMinor: number;
    readonly currency?: string;
    readonly payerEmail: string;
    readonly payerName: string;
    readonly narration?: string;
    readonly providerCode?: CsibprProviderCode;
    readonly allowFallback?: boolean;
    readonly idempotencyKey: string;
    readonly callbackUrl?: string;
  }): Promise<{
    transaction: CsibprPaymentTransaction;
    idempotentReplay: boolean;
    fallbackUsed: boolean;
  }> {
    return csibprFetch('/payments/collect', {
      method: 'POST',
      idempotencyKey: input.idempotencyKey,
      body: input
    });
  },

  async verifyTransaction(transactionReference: string): Promise<{
    transaction: CsibprPaymentTransaction;
    invoice: CsibprSchoolInvoice | null;
    f20OutboxEvent: CsibprF20AccountingOutboxEvent | null;
  }> {
    return csibprFetch(`/payments/${encodeURIComponent(transactionReference)}/verify`, {
      method: 'POST'
    });
  },

  async initiateRefund(input: {
    readonly transactionId: string;
    readonly amountMinor: number;
    readonly reason: string;
    readonly idempotencyKey: string;
  }): Promise<{
    transaction: CsibprPaymentTransaction;
    providerRefundRef: string;
    f20OutboxEvent: CsibprF20AccountingOutboxEvent;
  }> {
    return csibprFetch(`/payments/${encodeURIComponent(input.transactionId)}/refund`, {
      method: 'POST',
      idempotencyKey: input.idempotencyKey,
      body: {
        amountMinor: input.amountMinor,
        reason: input.reason,
        idempotencyKey: input.idempotencyKey
      }
    });
  },

  async runReconciliation(providerCode?: CsibprProviderCode): Promise<CsibprReconciliationRunSummary> {
    const data = await csibprFetch<{ summary: CsibprReconciliationRunSummary }>(
      '/reconciliation/run',
      { method: 'POST', body: providerCode ? { providerCode } : {} }
    );
    return data.summary;
  },

  async listReconciliationEntries(): Promise<readonly CsibprReconciliationEntry[]> {
    const data = await csibprFetch<{ entries: readonly CsibprReconciliationEntry[] }>('/reconciliation');
    return data.entries;
  },

  async listF20Outbox(): Promise<readonly CsibprF20AccountingOutboxEvent[]> {
    const data = await csibprFetch<{ events: readonly CsibprF20AccountingOutboxEvent[] }>('/f20/outbox');
    return data.events;
  },

  async retryF20Outbox(): Promise<readonly CsibprF20AccountingOutboxEvent[]> {
    const data = await csibprFetch<{ events: readonly CsibprF20AccountingOutboxEvent[] }>(
      '/f20/outbox/retry',
      { method: 'POST' }
    );
    return data.events;
  },

  async getSummaryReport(): Promise<CsibprBillingSummaryReport> {
    const data = await csibprFetch<{ summary: CsibprBillingSummaryReport }>('/reports/summary');
    return data.summary;
  },

  async listAuditEvents(limit = 50): Promise<readonly CsibprAuditEvent[]> {
    const data = await csibprFetch<{ events: readonly CsibprAuditEvent[] }>(
      `/audit?limit=${encodeURIComponent(String(limit))}`
    );
    return data.events;
  }
};
