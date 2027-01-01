import { createHmac } from 'node:crypto';
import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';
import type {
  SchoolPaymentProviderHealthResult,
  SchoolPaymentProviderSettlementResult,
  SchoolPaymentProviderVerificationResult,
  SchoolPaymentRuntimeErrorClassification,
  SchoolPaymentRuntimeErrorCode,
  SchoolPaymentRuntimeOperation
} from '../../packages/shared-types/src/schoolPaymentRuntime';
import type { PaymentProviderCredentialBundle } from '../security/googleRuntimeAuth';

/**
 * Strictly allowlisted HTTPS provider hosts. Prevents SSRF or redirecting
 * tenant payment credentials to arbitrary URLs.
 */
export const ALLOWED_PROVIDER_HOSTS: Readonly<Record<SchoolPaymentProvider, readonly string[]>> = {
  paystack: ['api.paystack.co'],
  flutterwave: ['api.flutterwave.com'],
  opay: ['cashierapi.opayweb.com', 'liveapi.opaycheckout.com'],
  interswitch: ['passport.interswitchng.com', 'webpay.interswitchng.com'],
  bank_transfer: []
};

export class SchoolPaymentAdapterError extends Error {
  constructor(
    public readonly code: SchoolPaymentRuntimeErrorCode,
    public readonly classification: SchoolPaymentRuntimeErrorClassification,
    message: string,
    public readonly httpStatus?: number
  ) {
    super(message);
    this.name = 'SchoolPaymentAdapterError';
  }
}

export interface AdapterCallContext {
  signal: AbortSignal;
  idempotencyKey: string;
  correlationId: string;
}

export interface SchoolPaymentRuntimeProviderAdapter {
  readonly provider: SchoolPaymentProvider;
  readonly supportedOperations: readonly SchoolPaymentRuntimeOperation[];
  verifyTransaction(
    input: {
      reference: string;
      providerTransactionId?: string;
      expectedAmountMinor?: number;
      currency?: string;
    },
    credentials: PaymentProviderCredentialBundle,
    ctx: AdapterCallContext
  ): Promise<SchoolPaymentProviderVerificationResult>;
  verifySettlement(
    input: { settlementId: string; reference?: string },
    credentials: PaymentProviderCredentialBundle,
    ctx: AdapterCallContext
  ): Promise<SchoolPaymentProviderSettlementResult>;
  healthCheck(
    credentials: PaymentProviderCredentialBundle,
    ctx: AdapterCallContext
  ): Promise<SchoolPaymentProviderHealthResult>;
  /**
   * Optional safe retry execution for a transaction that has ALREADY been
   * verified as `failed` (never called on `settled`, `pending`, or unverified
   * ambiguous timeouts).
   */
  retryFailedPayment?(
    input: {
      reference: string;
      providerTransactionId?: string;
      expectedAmountMinor?: number;
      currency?: string;
    },
    credentials: PaymentProviderCredentialBundle,
    ctx: AdapterCallContext
  ): Promise<SchoolPaymentProviderVerificationResult>;
}

export type SchoolPaymentRuntimeAdapters = Partial<
  Record<SchoolPaymentProvider, SchoolPaymentRuntimeProviderAdapter>
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function normalizeStatus(value: unknown): 'settled' | 'failed' | 'pending' {
  const status = String(value || '').toLowerCase();
  if (['success', 'successful', 'completed', 'paid', 'settled', '00'].includes(status)) {
    return 'settled';
  }
  if (['failed', 'failure', 'declined', 'cancelled', 'canceled', 'abandoned', 'reversed'].includes(status)) {
    return 'failed';
  }
  return 'pending';
}

function parseMinorAmount(value: unknown, provider: SchoolPaymentProvider): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new SchoolPaymentAdapterError(
      'PROVIDER_REJECTED',
      'non_retryable',
      `${provider} returned an invalid transaction amount.`
    );
  }
  return parsed;
}

function requireCredential(
  credentials: PaymentProviderCredentialBundle,
  keys: readonly string[],
  provider: SchoolPaymentProvider
): string {
  for (const key of keys) {
    const val = credentials[key]?.trim();
    if (val) return val;
  }
  throw new SchoolPaymentAdapterError(
    'MISSING_PROVIDER_CREDENTIALS',
    'non_retryable',
    `Required credential (${keys[0]}) is missing for ${provider}.`
  );
}

function assertAllowedProviderUrl(provider: SchoolPaymentProvider, rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SchoolPaymentAdapterError(
      'PROVIDER_ENDPOINT_NOT_ALLOWED',
      'non_retryable',
      `Invalid endpoint URL for ${provider}.`
    );
  }
  const allowedHosts = ALLOWED_PROVIDER_HOSTS[provider];
  if (parsed.protocol !== 'https:' || !allowedHosts.includes(parsed.hostname.toLowerCase())) {
    throw new SchoolPaymentAdapterError(
      'PROVIDER_ENDPOINT_NOT_ALLOWED',
      'non_retryable',
      `Endpoint host is not allowlisted for ${provider}.`
    );
  }
  return parsed;
}

function classifyHttpStatus(
  provider: SchoolPaymentProvider,
  status: number
): SchoolPaymentAdapterError {
  if (status === 429) {
    return new SchoolPaymentAdapterError(
      'PROVIDER_RATE_LIMITED',
      'retryable',
      `${provider} rate-limited the request (HTTP 429).`,
      status
    );
  }
  if (status === 408 || status === 504) {
    return new SchoolPaymentAdapterError(
      'PROVIDER_REQUEST_TIMEOUT',
      'ambiguous_provider_timeout',
      `${provider} request timed out (HTTP ${status}); verify transaction status before retrying.`,
      status
    );
  }
  if (status >= 500) {
    return new SchoolPaymentAdapterError(
      'PROVIDER_UNAVAILABLE',
      'retryable',
      `${provider} is temporarily unavailable (HTTP ${status}).`,
      status
    );
  }
  return new SchoolPaymentAdapterError(
    'PROVIDER_REJECTED',
    'non_retryable',
    `${provider} rejected the request (HTTP ${status}).`,
    status
  );
}

async function fetchProviderJson(
  fetchImpl: typeof fetch,
  provider: SchoolPaymentProvider,
  rawUrl: string,
  init: RequestInit,
  signal: AbortSignal
): Promise<Record<string, unknown>> {
  const url = assertAllowedProviderUrl(provider, rawUrl);
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), { ...init, signal });
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === 'AbortError' || err.name === 'TimeoutError' || /timeout|aborted/i.test(err.message));
    if (isTimeout) {
      throw new SchoolPaymentAdapterError(
        'PROVIDER_REQUEST_TIMEOUT',
        'ambiguous_provider_timeout',
        `${provider} request timed out; verify transaction state before retrying.`
      );
    }
    throw new SchoolPaymentAdapterError(
      'PROVIDER_UNAVAILABLE',
      'retryable',
      `${provider} endpoint could not be reached.`
    );
  }

  if (!response.ok) {
    throw classifyHttpStatus(provider, response.status);
  }

  const body = await response.json().catch(() => null);
  if (!isRecord(body)) {
    throw new SchoolPaymentAdapterError(
      'PROVIDER_UNAVAILABLE',
      'retryable',
      `${provider} returned a malformed JSON response.`,
      response.status
    );
  }
  return body;
}

export class PaystackRuntimeAdapter implements SchoolPaymentRuntimeProviderAdapter {
  readonly provider: SchoolPaymentProvider = 'paystack';
  readonly supportedOperations: readonly SchoolPaymentRuntimeOperation[] = [
    'verify_transaction',
    'sync_payment_status',
    'retry_failed_payment',
    'reconcile_transactions',
    'provider_health_check'
  ];

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async verifyTransaction(
    input: { reference: string; providerTransactionId?: string },
    credentials: PaymentProviderCredentialBundle,
    ctx: AdapterCallContext
  ): Promise<SchoolPaymentProviderVerificationResult> {
    const secretKey = requireCredential(credentials, ['secretKey', 'PAYSTACK_SECRET_KEY'], 'paystack');
    const body = await fetchProviderJson(
      this.fetchImpl,
      'paystack',
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(input.reference)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'X-Correlation-Id': ctx.correlationId
        }
      },
      ctx.signal
    );
    const data = isRecord(body.data) ? body.data : {};
    if (body.status !== true) {
      throw new SchoolPaymentAdapterError(
        'PROVIDER_REJECTED',
        'non_retryable',
        'Paystack could not verify the transaction.'
      );
    }
    return {
      reference: String(data.reference || input.reference),
      providerTransactionId: String(data.id || input.providerTransactionId || ''),
      amountMinor: parseMinorAmount(data.amount, 'paystack'),
      currency: String(data.currency || '').toUpperCase(),
      status: normalizeStatus(data.status),
      providerStatus: String(data.status || 'unknown'),
      settlementId: data.id !== undefined ? String(data.id) : undefined,
      verifiedAt: new Date().toISOString()
    };
  }

  async verifySettlement(): Promise<SchoolPaymentProviderSettlementResult> {
    throw new SchoolPaymentAdapterError(
      'UNSUPPORTED_PROVIDER_OPERATION',
      'non_retryable',
      'Paystack standalone settlement verification endpoint is not enabled in this runtime adapter.'
    );
  }

  async healthCheck(
    credentials: PaymentProviderCredentialBundle,
    ctx: AdapterCallContext
  ): Promise<SchoolPaymentProviderHealthResult> {
    const secretKey = requireCredential(credentials, ['secretKey', 'PAYSTACK_SECRET_KEY'], 'paystack');
    const body = await fetchProviderJson(
      this.fetchImpl,
      'paystack',
      'https://api.paystack.co/integration/payment_session_timeout',
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'X-Correlation-Id': ctx.correlationId
        }
      },
      ctx.signal
    );
    if (body.status !== true) {
      throw new SchoolPaymentAdapterError(
        'PROVIDER_REJECTED',
        'non_retryable',
        'Paystack health check returned an unsuccessful status.'
      );
    }
    return {
      provider: 'paystack',
      healthy: true,
      checkedAt: new Date().toISOString(),
      providerStatus: 'ok'
    };
  }
}

export class FlutterwaveRuntimeAdapter implements SchoolPaymentRuntimeProviderAdapter {
  readonly provider: SchoolPaymentProvider = 'flutterwave';
  readonly supportedOperations: readonly SchoolPaymentRuntimeOperation[] = [
    'verify_transaction',
    'sync_payment_status',
    'retry_failed_payment',
    'reconcile_transactions',
    'provider_health_check'
  ];

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async verifyTransaction(
    input: { reference: string; providerTransactionId?: string },
    credentials: PaymentProviderCredentialBundle,
    ctx: AdapterCallContext
  ): Promise<SchoolPaymentProviderVerificationResult> {
    const secretKey = requireCredential(credentials, ['secretKey', 'FLUTTERWAVE_SECRET_KEY'], 'flutterwave');
    const txId = input.providerTransactionId?.trim();
    if (!txId || !/^\d+$/.test(txId)) {
      throw new SchoolPaymentAdapterError(
        'PROVIDER_REJECTED',
        'non_retryable',
        'A numeric Flutterwave transaction ID is required for verification.'
      );
    }
    const body = await fetchProviderJson(
      this.fetchImpl,
      'flutterwave',
      `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(txId)}/verify`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'X-Correlation-Id': ctx.correlationId
        }
      },
      ctx.signal
    );
    const data = isRecord(body.data) ? body.data : {};
    if (body.status !== 'success') {
      throw new SchoolPaymentAdapterError(
        'PROVIDER_REJECTED',
        'non_retryable',
        'Flutterwave could not verify the transaction.'
      );
    }
    return {
      reference: String(data.tx_ref || input.reference),
      providerTransactionId: String(data.id || txId),
      amountMinor: parseMinorAmount(Math.round(Number(data.amount) * 100), 'flutterwave'),
      currency: String(data.currency || '').toUpperCase(),
      status: normalizeStatus(data.status),
      providerStatus: String(data.status || 'unknown'),
      settlementId: data.id !== undefined ? String(data.id) : undefined,
      verifiedAt: new Date().toISOString()
    };
  }

  async verifySettlement(): Promise<SchoolPaymentProviderSettlementResult> {
    throw new SchoolPaymentAdapterError(
      'UNSUPPORTED_PROVIDER_OPERATION',
      'non_retryable',
      'Flutterwave standalone settlement verification endpoint is not enabled in this runtime adapter.'
    );
  }

  async healthCheck(
    credentials: PaymentProviderCredentialBundle,
    ctx: AdapterCallContext
  ): Promise<SchoolPaymentProviderHealthResult> {
    const secretKey = requireCredential(credentials, ['secretKey', 'FLUTTERWAVE_SECRET_KEY'], 'flutterwave');
    const body = await fetchProviderJson(
      this.fetchImpl,
      'flutterwave',
      'https://api.flutterwave.com/v3/balances',
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'X-Correlation-Id': ctx.correlationId
        }
      },
      ctx.signal
    );
    if (body.status !== 'success') {
      throw new SchoolPaymentAdapterError(
        'PROVIDER_REJECTED',
        'non_retryable',
        'Flutterwave health check returned an unsuccessful status.'
      );
    }
    return {
      provider: 'flutterwave',
      healthy: true,
      checkedAt: new Date().toISOString(),
      providerStatus: 'ok'
    };
  }
}

export class OPayRuntimeAdapter implements SchoolPaymentRuntimeProviderAdapter {
  readonly provider: SchoolPaymentProvider = 'opay';
  readonly supportedOperations: readonly SchoolPaymentRuntimeOperation[] = [
    'verify_transaction',
    'sync_payment_status',
    'retry_failed_payment',
    'reconcile_transactions',
    'provider_health_check'
  ];

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async verifyTransaction(
    input: { reference: string; providerTransactionId?: string },
    credentials: PaymentProviderCredentialBundle,
    ctx: AdapterCallContext
  ): Promise<SchoolPaymentProviderVerificationResult> {
    const merchantId = requireCredential(credentials, ['merchantId', 'OPAY_MERCHANT_ID'], 'opay');
    const publicKey = requireCredential(credentials, ['publicKey', 'OPAY_PUBLIC_KEY'], 'opay');
    const body = await fetchProviderJson(
      this.fetchImpl,
      'opay',
      'https://cashierapi.opayweb.com/api/v3/cashier/status',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${publicKey}`,
          MerchantId: merchantId,
          'Content-Type': 'application/json',
          'X-Correlation-Id': ctx.correlationId
        },
        body: JSON.stringify({ reference: input.reference })
      },
      ctx.signal
    );
    const data = isRecord(body.data) ? body.data : {};
    if (body.code !== '00000') {
      throw new SchoolPaymentAdapterError(
        'PROVIDER_REJECTED',
        'non_retryable',
        'OPay could not verify the transaction status.'
      );
    }
    const rawAmount = isRecord(data.amount) ? data.amount.total : data.amount;
    return {
      reference: String(data.reference || input.reference),
      providerTransactionId: String(data.orderNo || data.transactionId || input.providerTransactionId || input.reference),
      amountMinor: parseMinorAmount(rawAmount, 'opay'),
      currency: String((isRecord(data.amount) ? data.amount.currency : data.currency) || '').toUpperCase(),
      status: normalizeStatus(data.status),
      providerStatus: String(data.status || 'unknown'),
      verifiedAt: new Date().toISOString()
    };
  }

  async verifySettlement(): Promise<SchoolPaymentProviderSettlementResult> {
    throw new SchoolPaymentAdapterError(
      'UNSUPPORTED_PROVIDER_OPERATION',
      'non_retryable',
      'OPay standalone settlement verification is not implemented in this runtime adapter.'
    );
  }

  async healthCheck(
    credentials: PaymentProviderCredentialBundle,
    ctx: AdapterCallContext
  ): Promise<SchoolPaymentProviderHealthResult> {
    const merchantId = requireCredential(credentials, ['merchantId', 'OPAY_MERCHANT_ID'], 'opay');
    const privateKey = requireCredential(credentials, ['privateKey', 'secretKey', 'OPAY_SECRET_KEY'], 'opay');
    const payload = JSON.stringify({ merchantId, operationId: ctx.idempotencyKey });
    const signature = createHmac('sha512', privateKey).update(payload, 'utf8').digest('hex');
    const body = await fetchProviderJson(
      this.fetchImpl,
      'opay',
      'https://liveapi.opaycheckout.com/api/v1/international/merchant/status',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${signature}`,
          MerchantId: merchantId,
          'Content-Type': 'application/json',
          'X-Correlation-Id': ctx.correlationId
        },
        body: payload
      },
      ctx.signal
    );
    if (body.code !== '00000') {
      throw new SchoolPaymentAdapterError(
        'PROVIDER_REJECTED',
        'non_retryable',
        'OPay health check returned an unsuccessful code.'
      );
    }
    return {
      provider: 'opay',
      healthy: true,
      checkedAt: new Date().toISOString(),
      providerStatus: String(body.code)
    };
  }
}

export class InterswitchRuntimeAdapter implements SchoolPaymentRuntimeProviderAdapter {
  readonly provider: SchoolPaymentProvider = 'interswitch';
  readonly supportedOperations: readonly SchoolPaymentRuntimeOperation[] = [
    'verify_transaction',
    'sync_payment_status',
    'retry_failed_payment',
    'reconcile_transactions',
    'provider_health_check'
  ];

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async fetchAccessToken(
    credentials: PaymentProviderCredentialBundle,
    ctx: AdapterCallContext
  ): Promise<{ accessToken: string; merchantCode: string }> {
    const clientId = requireCredential(credentials, ['clientId', 'INTERSWITCH_CLIENT_ID'], 'interswitch');
    const clientSecret = requireCredential(credentials, ['clientSecret', 'INTERSWITCH_CLIENT_SECRET'], 'interswitch');
    const merchantCode = requireCredential(credentials, ['merchantCode', 'INTERSWITCH_MERCHANT_CODE'], 'interswitch');
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
    const body = await fetchProviderJson(
      this.fetchImpl,
      'interswitch',
      'https://passport.interswitchng.com/passport/oauth/token?grant_type=client_credentials',
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicAuth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Correlation-Id': ctx.correlationId
        },
        body: ''
      },
      ctx.signal
    );
    const accessToken = typeof body.access_token === 'string' ? body.access_token.trim() : '';
    if (!accessToken) {
      throw new SchoolPaymentAdapterError(
        'PROVIDER_REJECTED',
        'non_retryable',
        'Interswitch did not issue an access token.'
      );
    }
    return { accessToken, merchantCode };
  }

  async verifyTransaction(
    input: { reference: string; expectedAmountMinor?: number },
    credentials: PaymentProviderCredentialBundle,
    ctx: AdapterCallContext
  ): Promise<SchoolPaymentProviderVerificationResult> {
    if (!Number.isSafeInteger(input.expectedAmountMinor) || (input.expectedAmountMinor ?? -1) < 0) {
      throw new SchoolPaymentAdapterError(
        'INVALID_RUNTIME_REQUEST',
        'non_retryable',
        'Interswitch verification requires a non-negative integer expectedAmountMinor.'
      );
    }
    const { accessToken, merchantCode } = await this.fetchAccessToken(credentials, ctx);
    const query = new URLSearchParams({
      merchantcode: merchantCode,
      transactionreference: input.reference,
      amount: String(input.expectedAmountMinor)
    });
    const body = await fetchProviderJson(
      this.fetchImpl,
      'interswitch',
      `https://webpay.interswitchng.com/collections/api/v1/gettransaction.json?${query.toString()}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'X-Correlation-Id': ctx.correlationId
        }
      },
      ctx.signal
    );
    const responseCode = String(body.ResponseCode ?? body.responseCode ?? '');
    const currencyCode = String(body.CurrencyCode ?? body.currency ?? '566');
    return {
      reference: String(body.MerchantReference ?? body.merchantReference ?? input.reference),
      providerTransactionId: String(body.PaymentId ?? body.paymentId ?? input.reference),
      amountMinor: parseMinorAmount(body.Amount ?? body.amount, 'interswitch'),
      currency: currencyCode === '566' ? 'NGN' : currencyCode.toUpperCase(),
      status: normalizeStatus(responseCode),
      providerStatus: responseCode || 'unknown',
      verifiedAt: new Date().toISOString()
    };
  }

  async verifySettlement(): Promise<SchoolPaymentProviderSettlementResult> {
    throw new SchoolPaymentAdapterError(
      'UNSUPPORTED_PROVIDER_OPERATION',
      'non_retryable',
      'Interswitch standalone settlement verification is not implemented in this runtime adapter.'
    );
  }

  async healthCheck(
    credentials: PaymentProviderCredentialBundle,
    ctx: AdapterCallContext
  ): Promise<SchoolPaymentProviderHealthResult> {
    await this.fetchAccessToken(credentials, ctx);
    return {
      provider: 'interswitch',
      healthy: true,
      checkedAt: new Date().toISOString(),
      providerStatus: 'authenticated'
    };
  }
}

/**
 * Bank transfer has no single approved external provider API in this repository.
 * Fails closed explicitly rather than inventing bank API endpoints.
 */
export class BankTransferRuntimeAdapter implements SchoolPaymentRuntimeProviderAdapter {
  readonly provider: SchoolPaymentProvider = 'bank_transfer';
  readonly supportedOperations: readonly SchoolPaymentRuntimeOperation[] = [];

  async verifyTransaction(): Promise<SchoolPaymentProviderVerificationResult> {
    throw new SchoolPaymentAdapterError(
      'UNSUPPORTED_PROVIDER_OPERATION',
      'non_retryable',
      'No approved bank-transfer runtime API adapter is configured; manual bank reconciliation is required.'
    );
  }

  async verifySettlement(): Promise<SchoolPaymentProviderSettlementResult> {
    throw new SchoolPaymentAdapterError(
      'UNSUPPORTED_PROVIDER_OPERATION',
      'non_retryable',
      'No approved bank-transfer settlement verification API is configured.'
    );
  }

  async healthCheck(): Promise<SchoolPaymentProviderHealthResult> {
    throw new SchoolPaymentAdapterError(
      'UNSUPPORTED_PROVIDER_OPERATION',
      'non_retryable',
      'No approved bank-transfer health-check API is configured.'
    );
  }
}

export function createSchoolPaymentRuntimeAdapters(
  fetchImpl: typeof fetch = fetch
): Record<SchoolPaymentProvider, SchoolPaymentRuntimeProviderAdapter> {
  return {
    paystack: new PaystackRuntimeAdapter(fetchImpl),
    flutterwave: new FlutterwaveRuntimeAdapter(fetchImpl),
    opay: new OPayRuntimeAdapter(fetchImpl),
    interswitch: new InterswitchRuntimeAdapter(fetchImpl),
    bank_transfer: new BankTransferRuntimeAdapter()
  };
}
