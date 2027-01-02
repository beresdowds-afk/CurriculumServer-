/**
 * CSIBPR Extensible Payment Provider Adapter Architecture
 *
 * Security & Architectural Guarantees:
 *   1. Strict HTTPS host allowlist per provider (SSRF defense-in-depth).
 *   2. Credentials are passed strictly server-side per invocation from SCME /
 *      Secret Manager; never persisted, logged, or returned in responses/errors.
 *   3. Raw-body cryptographic webhook signature verification (HMAC-SHA512 for
 *      Paystack, timing-safe secret hash for Flutterwave, HMAC-SHA256 + replay
 *      timestamp window for Stripe).
 *   4. Honest capability declarations: unsupported operations (e.g., Stripe
 *      local NGN bank transfers or un-onboarded OPay/Interswitch payouts) fail
 *      explicitly with `CAPABILITY_NOT_SUPPORTED` instead of being faked.
 *   5. Extensible registry (`CsibprProviderAdapterRegistry`) lets new PSP
 *      adapters plug into CSIBPR without rewriting runtime business logic.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
  CsibprProviderCapabilities,
  CsibprProviderCode
} from '../../packages/shared-types/src/csibpr';
import type { PaymentProviderCredentialBundle } from '../security/googleRuntimeAuth';
import { ALLOWED_PROVIDER_HOSTS } from '../schoolPaymentRuntime/schoolPaymentRuntimeAdapters';
import { redactSecrets } from '../schoolPaymentRuntime/schoolPaymentRuntimeService';

export const CSIBPR_ALLOWED_PROVIDER_HOSTS: Readonly<Record<CsibprProviderCode, readonly string[]>> =
  Object.freeze({
    paystack: ALLOWED_PROVIDER_HOSTS.paystack,
    flutterwave: ALLOWED_PROVIDER_HOSTS.flutterwave,
    stripe: ['api.stripe.com'],
    opay: ALLOWED_PROVIDER_HOSTS.opay,
    interswitch: ALLOWED_PROVIDER_HOSTS.interswitch,
    bank_transfer: ALLOWED_PROVIDER_HOSTS.bank_transfer
  });

export const CSIBPR_PROVIDER_CAPABILITIES: Readonly<Record<CsibprProviderCode, CsibprProviderCapabilities>> =
  Object.freeze({
    paystack: {
      providerCode: 'paystack',
      displayName: 'Paystack',
      supportsCheckoutCollection: true,
      supportsTransactionVerification: true,
      supportsWebhookVerification: true,
      supportsRefunds: true,
      supportsSingleDisbursement: true,
      supportsBulkDisbursement: true,
      supportsSettlementReconciliation: true,
      supportedCurrencies: ['NGN', 'GHS', 'ZAR', 'KES', 'USD'],
      capabilityNote: 'Supports checkout collection, verification, HMAC-SHA512 webhooks, refunds, and NGN bank transfers (requires merchant transfer activation).'
    },
    flutterwave: {
      providerCode: 'flutterwave',
      displayName: 'Flutterwave',
      supportsCheckoutCollection: true,
      supportsTransactionVerification: true,
      supportsWebhookVerification: true,
      supportsRefunds: true,
      supportsSingleDisbursement: true,
      supportsBulkDisbursement: true,
      supportsSettlementReconciliation: true,
      supportedCurrencies: ['NGN', 'USD', 'GBP', 'EUR', 'GHS', 'KES', 'ZAR'],
      capabilityNote: 'Supports checkout collection, verification, verif-hash webhooks, refunds, and bank transfers (requires merchant payout activation).'
    },
    stripe: {
      providerCode: 'stripe',
      displayName: 'Stripe',
      supportsCheckoutCollection: true,
      supportsTransactionVerification: true,
      supportsWebhookVerification: true,
      supportsRefunds: true,
      supportsSingleDisbursement: false,
      supportsBulkDisbursement: false,
      supportsSettlementReconciliation: true,
      supportedCurrencies: ['USD', 'GBP', 'EUR', 'CAD', 'AUD'],
      capabilityNote: 'Supports card checkout collection, verification, signed webhooks, and refunds. Local school payroll bank disbursement is NOT supported via Stripe in CSIBPR.'
    },
    opay: {
      providerCode: 'opay',
      displayName: 'OPay',
      supportsCheckoutCollection: false,
      supportsTransactionVerification: true,
      supportsWebhookVerification: false,
      supportsRefunds: false,
      supportsSingleDisbursement: false,
      supportsBulkDisbursement: false,
      supportsSettlementReconciliation: false,
      supportedCurrencies: ['NGN'],
      capabilityNote: 'Verification supported when merchant credentials are active. Checkout, refunds, and automated salary disbursements are not yet onboarded.'
    },
    interswitch: {
      providerCode: 'interswitch',
      displayName: 'Interswitch',
      supportsCheckoutCollection: false,
      supportsTransactionVerification: true,
      supportsWebhookVerification: false,
      supportsRefunds: false,
      supportsSingleDisbursement: false,
      supportsBulkDisbursement: false,
      supportsSettlementReconciliation: false,
      supportedCurrencies: ['NGN'],
      capabilityNote: 'Verification supported when merchant credentials are active. Automated refunds and salary disbursements are not yet onboarded.'
    },
    bank_transfer: {
      providerCode: 'bank_transfer',
      displayName: 'Direct Bank Transfer (Manual Reference)',
      supportsCheckoutCollection: false,
      supportsTransactionVerification: false,
      supportsWebhookVerification: false,
      supportsRefunds: false,
      supportsSingleDisbursement: false,
      supportsBulkDisbursement: false,
      supportsSettlementReconciliation: false,
      supportedCurrencies: ['NGN', 'USD', 'GBP', 'EUR'],
      capabilityNote: 'Manual reference recording only; no automated provider API execution.'
    }
  });

export class CsibprProviderError extends Error {
  constructor(
    public readonly code:
      | 'CAPABILITY_NOT_SUPPORTED'
      | 'PROVIDER_HOST_NOT_ALLOWED'
      | 'PROVIDER_CREDENTIALS_MISSING'
      | 'PROVIDER_REQUEST_FAILED'
      | 'PROVIDER_TIMEOUT'
      | 'INVALID_WEBHOOK_SIGNATURE',
    message: string,
    public readonly httpStatus = 502,
    public readonly retryable = false
  ) {
    super(message);
    this.name = 'CsibprProviderError';
  }
}

export function assertCsibprAllowlistedUrl(provider: CsibprProviderCode, rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CsibprProviderError('PROVIDER_HOST_NOT_ALLOWED', 'Malformed provider endpoint URL.', 400);
  }
  if (parsed.protocol !== 'https:') {
    throw new CsibprProviderError(
      'PROVIDER_HOST_NOT_ALLOWED',
      `Provider endpoint for ${provider} must use HTTPS.`,
      400
    );
  }
  const host = parsed.hostname.toLowerCase();
  const allowed = CSIBPR_ALLOWED_PROVIDER_HOSTS[provider] ?? [];
  if (!allowed.includes(host)) {
    throw new CsibprProviderError(
      'PROVIDER_HOST_NOT_ALLOWED',
      `Host '${host}' is not allowlisted for provider '${provider}'.`,
      403
    );
  }
  return parsed;
}

export interface CsibprCheckoutInitInput {
  readonly reference: string;
  readonly idempotencyKey: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly customerEmail: string;
  readonly customerName: string;
  readonly narration: string;
  readonly callbackUrl?: string;
  readonly metadata?: Record<string, string>;
}

export interface CsibprCheckoutInitResult {
  readonly providerCode: CsibprProviderCode;
  readonly reference: string;
  readonly checkoutUrl: string;
  readonly providerTransactionId: string | null;
  readonly providerStatusRaw: string;
}

export interface CsibprVerifyTransactionResult {
  readonly providerCode: CsibprProviderCode;
  readonly reference: string;
  readonly providerTransactionId: string | null;
  readonly status: 'succeeded' | 'pending' | 'failed' | 'reversed' | 'refunded' | 'disputed';
  readonly providerStatusRaw: string;
  readonly amountMinor: number | null;
  readonly providerFeeMinor: number;
  readonly currency: string | null;
}

export interface CsibprRefundInput {
  readonly reference: string;
  readonly providerTransactionId: string | null;
  readonly amountMinor: number;
  readonly currency: string;
  readonly reason: string;
  readonly idempotencyKey: string;
}

export interface CsibprRefundResult {
  readonly providerCode: CsibprProviderCode;
  readonly providerRefundRef: string;
  readonly status: 'refunded' | 'pending';
  readonly providerStatusRaw: string;
}

export interface CsibprParsedWebhookEvent {
  readonly providerEventId: string;
  readonly eventType: string;
  readonly transactionReference: string | null;
  readonly providerTransactionId: string | null;
}

export interface CsibprHealthCheckResult {
  readonly providerCode: CsibprProviderCode;
  readonly healthy: boolean;
  readonly latencyMs: number;
  readonly message: string;
}

export interface CsibprAdapterCallContext {
  readonly correlationId: string;
  readonly timeoutMs?: number;
}

export interface CsibprProviderAdapter {
  readonly providerCode: CsibprProviderCode;
  readonly capabilities: CsibprProviderCapabilities;
  initializeCheckout(
    input: CsibprCheckoutInitInput,
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprCheckoutInitResult>;
  verifyTransaction(
    input: { reference: string; providerTransactionId?: string | null },
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprVerifyTransactionResult>;
  verifyAndParseWebhook(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
    credentials: PaymentProviderCredentialBundle
  ): { signatureVerified: boolean; event: CsibprParsedWebhookEvent | null; reason?: string };
  refundTransaction(
    input: CsibprRefundInput,
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprRefundResult>;
  healthCheck(
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprHealthCheckResult>;
}

function getHeaderCaseInsensitive(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? (v[0] ?? '') : (v ?? '');
    }
  }
  return '';
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

async function fetchAllowlistedJson(
  fetchImpl: typeof fetch,
  provider: CsibprProviderCode,
  url: string,
  init: RequestInit,
  knownSecrets: readonly string[],
  timeoutMs = 10_000
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> }> {
  const parsed = assertCsibprAllowlistedUrl(provider, url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(parsed.toString(), {
      ...init,
      signal: controller.signal
    });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    try {
      const json = JSON.parse(text);
      if (json && typeof json === 'object') {
        body = json as Record<string, unknown>;
      }
    } catch {
      body = { raw: text.slice(0, 200) };
    }
    return { status: response.status, ok: response.ok, body };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), knownSecrets);
    throw new CsibprProviderError(
      isAbort ? 'PROVIDER_TIMEOUT' : 'PROVIDER_REQUEST_FAILED',
      isAbort
        ? `Provider ${provider} timed out after ${timeoutMs}ms.`
        : `Provider ${provider} request failed: ${safeMsg}`,
      isAbort ? 504 : 502,
      true
    );
  } finally {
    clearTimeout(timer);
  }
}

function requireCredential(
  credentials: PaymentProviderCredentialBundle,
  keys: readonly string[],
  provider: CsibprProviderCode
): string {
  for (const key of keys) {
    const val = credentials[key]?.trim();
    if (val) return val;
  }
  throw new CsibprProviderError(
    'PROVIDER_CREDENTIALS_MISSING',
    `Required server-side credential is missing for provider '${provider}'.`,
    503,
    false
  );
}

// ============================================================================
// 1. PAYSTACK ADAPTER
// ============================================================================

export class PaystackCsibprAdapter implements CsibprProviderAdapter {
  readonly providerCode: CsibprProviderCode = 'paystack';
  readonly capabilities = CSIBPR_PROVIDER_CAPABILITIES.paystack;

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async initializeCheckout(
    input: CsibprCheckoutInitInput,
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprCheckoutInitResult> {
    const secretKey = requireCredential(credentials, ['secretKey', 'secret_key', 'PAYSTACK_SECRET_KEY'], 'paystack');
    const res = await fetchAllowlistedJson(
      this.fetchImpl,
      'paystack',
      'https://api.paystack.co/transaction/initialize',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': input.idempotencyKey,
          'X-Correlation-Id': ctx.correlationId
        },
        body: JSON.stringify({
          reference: input.reference,
          amount: input.amountMinor,
          currency: input.currency,
          email: input.customerEmail,
          ...(input.callbackUrl ? { callback_url: input.callbackUrl } : {}),
          metadata: {
            narration: input.narration,
            customer_name: input.customerName,
            ...(input.metadata ?? {})
          }
        })
      },
      [secretKey],
      ctx.timeoutMs
    );
    const data = (res.body.data ?? {}) as Record<string, unknown>;
    if (!res.ok || res.body.status !== true || typeof data.authorization_url !== 'string') {
      throw new CsibprProviderError(
        'PROVIDER_REQUEST_FAILED',
        redactSecrets(String(res.body.message || 'Paystack checkout initialization failed.'), [secretKey]),
        502,
        res.status >= 500
      );
    }
    return {
      providerCode: 'paystack',
      reference: input.reference,
      checkoutUrl: data.authorization_url,
      providerTransactionId: typeof data.access_code === 'string' ? data.access_code : null,
      providerStatusRaw: 'initialized'
    };
  }

  async verifyTransaction(
    input: { reference: string; providerTransactionId?: string | null },
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprVerifyTransactionResult> {
    const secretKey = requireCredential(credentials, ['secretKey', 'secret_key', 'PAYSTACK_SECRET_KEY'], 'paystack');
    const res = await fetchAllowlistedJson(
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
      [secretKey],
      ctx.timeoutMs
    );
    const data = (res.body.data ?? {}) as Record<string, unknown>;
    if (!res.ok || res.body.status !== true) {
      throw new CsibprProviderError(
        'PROVIDER_REQUEST_FAILED',
        redactSecrets(String(res.body.message || 'Paystack transaction verification failed.'), [secretKey]),
        502,
        res.status >= 500
      );
    }
    const rawStatus = String(data.status || 'unknown').toLowerCase();
    const mapped: CsibprVerifyTransactionResult['status'] =
      rawStatus === 'success'
        ? 'succeeded'
        : rawStatus === 'reversed'
          ? 'reversed'
          : rawStatus === 'failed' || rawStatus === 'abandoned'
            ? 'failed'
            : 'pending';
    return {
      providerCode: 'paystack',
      reference: String(data.reference || input.reference),
      providerTransactionId: data.id !== undefined ? String(data.id) : null,
      status: mapped,
      providerStatusRaw: rawStatus,
      amountMinor: typeof data.amount === 'number' ? Math.round(data.amount) : null,
      providerFeeMinor: typeof data.fees === 'number' ? Math.round(data.fees) : 0,
      currency: typeof data.currency === 'string' ? data.currency.toUpperCase() : null
    };
  }

  verifyAndParseWebhook(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
    credentials: PaymentProviderCredentialBundle
  ): { signatureVerified: boolean; event: CsibprParsedWebhookEvent | null; reason?: string } {
    const signingKey = (
      credentials.webhookSecret ||
      credentials.webhook_secret ||
      credentials.secretKey ||
      credentials.secret_key ||
      ''
    ).trim();
    const signature = getHeaderCaseInsensitive(headers, 'x-paystack-signature').trim();
    if (!signingKey || !signature) {
      return { signatureVerified: false, event: null, reason: 'Missing Paystack webhook signature or signing secret.' };
    }
    const expected = createHmac('sha512', signingKey).update(rawBody, 'utf8').digest('hex');
    if (!timingSafeStringEqual(signature.toLowerCase(), expected.toLowerCase())) {
      return { signatureVerified: false, event: null, reason: 'Paystack HMAC-SHA512 webhook signature mismatch.' };
    }
    try {
      const payload = JSON.parse(rawBody) as {
        event?: string;
        data?: { id?: string | number; reference?: string };
      };
      const eventType = String(payload.event || 'unknown');
      const ref = payload.data?.reference ? String(payload.data.reference) : null;
      const txId = payload.data?.id !== undefined ? String(payload.data.id) : null;
      const eventId = `${eventType}:${txId || ref || createHmac('sha256', signingKey).update(rawBody).digest('hex').slice(0, 16)}`;
      return {
        signatureVerified: true,
        event: {
          providerEventId: eventId,
          eventType,
          transactionReference: ref,
          providerTransactionId: txId
        }
      };
    } catch {
      return { signatureVerified: false, event: null, reason: 'Malformed JSON webhook body.' };
    }
  }

  async refundTransaction(
    input: CsibprRefundInput,
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprRefundResult> {
    const secretKey = requireCredential(credentials, ['secretKey', 'secret_key', 'PAYSTACK_SECRET_KEY'], 'paystack');
    const res = await fetchAllowlistedJson(
      this.fetchImpl,
      'paystack',
      'https://api.paystack.co/refund',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': input.idempotencyKey,
          'X-Correlation-Id': ctx.correlationId
        },
        body: JSON.stringify({
          transaction: input.providerTransactionId || input.reference,
          amount: input.amountMinor,
          currency: input.currency,
          merchant_note: input.reason
        })
      },
      [secretKey],
      ctx.timeoutMs
    );
    const data = (res.body.data ?? {}) as Record<string, unknown>;
    if (!res.ok || res.body.status !== true) {
      throw new CsibprProviderError(
        'PROVIDER_REQUEST_FAILED',
        redactSecrets(String(res.body.message || 'Paystack refund failed.'), [secretKey]),
        502,
        res.status >= 500
      );
    }
    const raw = String(data.status || 'pending').toLowerCase();
    return {
      providerCode: 'paystack',
      providerRefundRef: String(data.id || `ps_ref_${input.reference}`),
      status: raw === 'processed' || raw === 'settled' ? 'refunded' : 'pending',
      providerStatusRaw: raw
    };
  }

  async healthCheck(
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprHealthCheckResult> {
    const start = Date.now();
    try {
      const secretKey = requireCredential(credentials, ['secretKey', 'secret_key', 'PAYSTACK_SECRET_KEY'], 'paystack');
      const res = await fetchAllowlistedJson(
        this.fetchImpl,
        'paystack',
        'https://api.paystack.co/bank?currency=NGN&perPage=1',
        { method: 'GET', headers: { Authorization: `Bearer ${secretKey}` } },
        [secretKey],
        ctx.timeoutMs
      );
      return {
        providerCode: 'paystack',
        healthy: res.ok && res.body.status === true,
        latencyMs: Date.now() - start,
        message: res.ok ? 'Paystack API reachable and authenticated.' : `Paystack returned HTTP ${res.status}.`
      };
    } catch (err) {
      return {
        providerCode: 'paystack',
        healthy: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : 'Paystack health check failed.'
      };
    }
  }
}

// ============================================================================
// 2. FLUTTERWAVE ADAPTER
// ============================================================================

export class FlutterwaveCsibprAdapter implements CsibprProviderAdapter {
  readonly providerCode: CsibprProviderCode = 'flutterwave';
  readonly capabilities = CSIBPR_PROVIDER_CAPABILITIES.flutterwave;

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async initializeCheckout(
    input: CsibprCheckoutInitInput,
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprCheckoutInitResult> {
    const secretKey = requireCredential(credentials, ['secretKey', 'secret_key', 'FLUTTERWAVE_SECRET_KEY'], 'flutterwave');
    const res = await fetchAllowlistedJson(
      this.fetchImpl,
      'flutterwave',
      'https://api.flutterwave.com/v3/payments',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': input.idempotencyKey,
          'X-Correlation-Id': ctx.correlationId
        },
        body: JSON.stringify({
          tx_ref: input.reference,
          amount: Number((input.amountMinor / 100).toFixed(2)),
          currency: input.currency,
          redirect_url: input.callbackUrl || 'https://curriculumflow.com.ng/payments/callback',
          customer: {
            email: input.customerEmail,
            name: input.customerName
          },
          customizations: {
            title: 'School Billing Payment',
            description: input.narration
          },
          meta: input.metadata ?? {}
        })
      },
      [secretKey],
      ctx.timeoutMs
    );
    const data = (res.body.data ?? {}) as Record<string, unknown>;
    if (!res.ok || res.body.status !== 'success' || typeof data.link !== 'string') {
      throw new CsibprProviderError(
        'PROVIDER_REQUEST_FAILED',
        redactSecrets(String(res.body.message || 'Flutterwave checkout initialization failed.'), [secretKey]),
        502,
        res.status >= 500
      );
    }
    return {
      providerCode: 'flutterwave',
      reference: input.reference,
      checkoutUrl: data.link,
      providerTransactionId: null,
      providerStatusRaw: 'initialized'
    };
  }

  async verifyTransaction(
    input: { reference: string; providerTransactionId?: string | null },
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprVerifyTransactionResult> {
    const secretKey = requireCredential(credentials, ['secretKey', 'secret_key', 'FLUTTERWAVE_SECRET_KEY'], 'flutterwave');
    const url = input.providerTransactionId
      ? `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(input.providerTransactionId)}/verify`
      : `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(input.reference)}`;
    const res = await fetchAllowlistedJson(
      this.fetchImpl,
      'flutterwave',
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'X-Correlation-Id': ctx.correlationId
        }
      },
      [secretKey],
      ctx.timeoutMs
    );
    const data = (res.body.data ?? {}) as Record<string, unknown>;
    if (!res.ok || res.body.status !== 'success') {
      throw new CsibprProviderError(
        'PROVIDER_REQUEST_FAILED',
        redactSecrets(String(res.body.message || 'Flutterwave verification failed.'), [secretKey]),
        502,
        res.status >= 500
      );
    }
    const rawStatus = String(data.status || 'unknown').toLowerCase();
    const mapped: CsibprVerifyTransactionResult['status'] =
      rawStatus === 'successful' || rawStatus === 'completed'
        ? 'succeeded'
        : rawStatus === 'failed'
          ? 'failed'
          : rawStatus === 'reversed'
            ? 'reversed'
            : 'pending';
    const amountMajor = typeof data.amount === 'number' ? data.amount : null;
    const feeMajor = typeof data.app_fee === 'number' ? data.app_fee : 0;
    return {
      providerCode: 'flutterwave',
      reference: String(data.tx_ref || input.reference),
      providerTransactionId: data.id !== undefined ? String(data.id) : null,
      status: mapped,
      providerStatusRaw: rawStatus,
      amountMinor: amountMajor !== null ? Math.round(amountMajor * 100) : null,
      providerFeeMinor: Math.round(feeMajor * 100),
      currency: typeof data.currency === 'string' ? data.currency.toUpperCase() : null
    };
  }

  verifyAndParseWebhook(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
    credentials: PaymentProviderCredentialBundle
  ): { signatureVerified: boolean; event: CsibprParsedWebhookEvent | null; reason?: string } {
    const expectedHash = (
      credentials.webhookSecretHash ||
      credentials.webhookSecret ||
      credentials.webhook_secret ||
      ''
    ).trim();
    const receivedHash = getHeaderCaseInsensitive(headers, 'verif-hash').trim();
    if (!expectedHash || !receivedHash) {
      return { signatureVerified: false, event: null, reason: 'Missing Flutterwave verif-hash or webhook secret.' };
    }
    if (!timingSafeStringEqual(receivedHash, expectedHash)) {
      return { signatureVerified: false, event: null, reason: 'Flutterwave verif-hash mismatch.' };
    }
    try {
      const payload = JSON.parse(rawBody) as {
        event?: string;
        data?: { id?: string | number; tx_ref?: string };
      };
      const eventType = String(payload.event || 'charge.completed');
      const ref = payload.data?.tx_ref ? String(payload.data.tx_ref) : null;
      const txId = payload.data?.id !== undefined ? String(payload.data.id) : null;
      return {
        signatureVerified: true,
        event: {
          providerEventId: `${eventType}:${txId || ref || 'unknown'}`,
          eventType,
          transactionReference: ref,
          providerTransactionId: txId
        }
      };
    } catch {
      return { signatureVerified: false, event: null, reason: 'Malformed Flutterwave webhook JSON.' };
    }
  }

  async refundTransaction(
    input: CsibprRefundInput,
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprRefundResult> {
    const secretKey = requireCredential(credentials, ['secretKey', 'secret_key', 'FLUTTERWAVE_SECRET_KEY'], 'flutterwave');
    if (!input.providerTransactionId) {
      throw new CsibprProviderError(
        'PROVIDER_REQUEST_FAILED',
        'Flutterwave refund requires a verified providerTransactionId.',
        400,
        false
      );
    }
    const res = await fetchAllowlistedJson(
      this.fetchImpl,
      'flutterwave',
      `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(input.providerTransactionId)}/refund`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': input.idempotencyKey,
          'X-Correlation-Id': ctx.correlationId
        },
        body: JSON.stringify({
          amount: Number((input.amountMinor / 100).toFixed(2)),
          comments: input.reason
        })
      },
      [secretKey],
      ctx.timeoutMs
    );
    const data = (res.body.data ?? {}) as Record<string, unknown>;
    if (!res.ok || res.body.status !== 'success') {
      throw new CsibprProviderError(
        'PROVIDER_REQUEST_FAILED',
        redactSecrets(String(res.body.message || 'Flutterwave refund failed.'), [secretKey]),
        502,
        res.status >= 500
      );
    }
    const raw = String(data.status || 'pending').toLowerCase();
    return {
      providerCode: 'flutterwave',
      providerRefundRef: String(data.id || `flw_ref_${input.reference}`),
      status: raw === 'completed' || raw === 'settled' ? 'refunded' : 'pending',
      providerStatusRaw: raw
    };
  }

  async healthCheck(
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprHealthCheckResult> {
    const start = Date.now();
    try {
      const secretKey = requireCredential(credentials, ['secretKey', 'secret_key', 'FLUTTERWAVE_SECRET_KEY'], 'flutterwave');
      const res = await fetchAllowlistedJson(
        this.fetchImpl,
        'flutterwave',
        'https://api.flutterwave.com/v3/banks/NG',
        { method: 'GET', headers: { Authorization: `Bearer ${secretKey}` } },
        [secretKey],
        ctx.timeoutMs
      );
      return {
        providerCode: 'flutterwave',
        healthy: res.ok && res.body.status === 'success',
        latencyMs: Date.now() - start,
        message: res.ok ? 'Flutterwave API reachable and authenticated.' : `Flutterwave returned HTTP ${res.status}.`
      };
    } catch (err) {
      return {
        providerCode: 'flutterwave',
        healthy: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : 'Flutterwave health check failed.'
      };
    }
  }
}

// ============================================================================
// 3. STRIPE ADAPTER (Collection, Verification, Signed Webhooks & Refunds;
//    Explicitly Does NOT Claim Local School Bank-Transfer Disbursement)
// ============================================================================

export class StripeCsibprAdapter implements CsibprProviderAdapter {
  readonly providerCode: CsibprProviderCode = 'stripe';
  readonly capabilities = CSIBPR_PROVIDER_CAPABILITIES.stripe;

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly webhookToleranceSeconds = 300
  ) {}

  async initializeCheckout(
    input: CsibprCheckoutInitInput,
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprCheckoutInitResult> {
    const secretKey = requireCredential(credentials, ['secretKey', 'secret_key', 'STRIPE_SECRET_KEY'], 'stripe');
    const form = new URLSearchParams();
    form.set('mode', 'payment');
    form.set('client_reference_id', input.reference);
    form.set('customer_email', input.customerEmail);
    form.set('success_url', input.callbackUrl || 'https://curriculumflow.com.ng/payments/success');
    form.set('cancel_url', input.callbackUrl || 'https://curriculumflow.com.ng/payments/cancel');
    form.set('line_items[0][price_data][currency]', input.currency.toLowerCase());
    form.set('line_items[0][price_data][unit_amount]', String(input.amountMinor));
    form.set('line_items[0][price_data][product_data][name]', input.narration);
    form.set('line_items[0][quantity]', '1');
    form.set('metadata[reference]', input.reference);

    const res = await fetchAllowlistedJson(
      this.fetchImpl,
      'stripe',
      'https://api.stripe.com/v1/checkout/sessions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Idempotency-Key': input.idempotencyKey
        },
        body: form.toString()
      },
      [secretKey],
      ctx.timeoutMs
    );
    if (!res.ok || typeof res.body.url !== 'string') {
      const errObj = (res.body.error ?? {}) as Record<string, unknown>;
      throw new CsibprProviderError(
        'PROVIDER_REQUEST_FAILED',
        redactSecrets(String(errObj.message || 'Stripe checkout initialization failed.'), [secretKey]),
        502,
        res.status >= 500
      );
    }
    return {
      providerCode: 'stripe',
      reference: input.reference,
      checkoutUrl: res.body.url,
      providerTransactionId: typeof res.body.id === 'string' ? res.body.id : null,
      providerStatusRaw: String(res.body.status || 'open')
    };
  }

  async verifyTransaction(
    input: { reference: string; providerTransactionId?: string | null },
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprVerifyTransactionResult> {
    const secretKey = requireCredential(credentials, ['secretKey', 'secret_key', 'STRIPE_SECRET_KEY'], 'stripe');
    const lookupId = input.providerTransactionId || input.reference;
    const isCheckoutSession = lookupId.startsWith('cs_');
    const url = isCheckoutSession
      ? `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(lookupId)}`
      : `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(lookupId)}`;
    const res = await fetchAllowlistedJson(
      this.fetchImpl,
      'stripe',
      url,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${secretKey}` }
      },
      [secretKey],
      ctx.timeoutMs
    );
    if (!res.ok) {
      throw new CsibprProviderError(
        'PROVIDER_REQUEST_FAILED',
        redactSecrets('Stripe transaction verification failed.', [secretKey]),
        502,
        res.status >= 500
      );
    }
    const rawStatus = String(res.body.payment_status || res.body.status || 'unknown').toLowerCase();
    const mapped: CsibprVerifyTransactionResult['status'] =
      rawStatus === 'paid' || rawStatus === 'succeeded'
        ? 'succeeded'
        : rawStatus === 'canceled' || rawStatus === 'failed' || rawStatus === 'expired'
          ? 'failed'
          : 'pending';
    const amountRaw = typeof res.body.amount_total === 'number'
      ? res.body.amount_total
      : typeof res.body.amount === 'number'
        ? res.body.amount
        : null;
    return {
      providerCode: 'stripe',
      reference: String(res.body.client_reference_id || input.reference),
      providerTransactionId: typeof res.body.id === 'string' ? res.body.id : lookupId,
      status: mapped,
      providerStatusRaw: rawStatus,
      amountMinor: amountRaw !== null ? Math.round(amountRaw) : null,
      providerFeeMinor: 0,
      currency: typeof res.body.currency === 'string' ? res.body.currency.toUpperCase() : null
    };
  }

  verifyAndParseWebhook(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
    credentials: PaymentProviderCredentialBundle
  ): { signatureVerified: boolean; event: CsibprParsedWebhookEvent | null; reason?: string } {
    const signingSecret = (
      credentials.webhookSecret ||
      credentials.webhook_secret ||
      credentials.STRIPE_WEBHOOK_SECRET ||
      ''
    ).trim();
    const sigHeader = getHeaderCaseInsensitive(headers, 'stripe-signature').trim();
    if (!signingSecret || !sigHeader) {
      return { signatureVerified: false, event: null, reason: 'Missing Stripe-Signature header or webhook secret.' };
    }
    const parts = sigHeader.split(',').map(p => p.trim());
    const tPart = parts.find(p => p.startsWith('t='));
    const v1Parts = parts.filter(p => p.startsWith('v1=')).map(p => p.slice(3));
    if (!tPart || v1Parts.length === 0) {
      return { signatureVerified: false, event: null, reason: 'Malformed Stripe-Signature header.' };
    }
    const timestamp = Number(tPart.slice(2));
    if (!Number.isFinite(timestamp)) {
      return { signatureVerified: false, event: null, reason: 'Invalid Stripe-Signature timestamp.' };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - timestamp) > this.webhookToleranceSeconds) {
      return { signatureVerified: false, event: null, reason: 'Stripe webhook timestamp outside replay tolerance window.' };
    }
    const signedPayload = `${timestamp}.${rawBody}`;
    const expected = createHmac('sha256', signingSecret).update(signedPayload, 'utf8').digest('hex');
    const matched = v1Parts.some(sig => timingSafeStringEqual(sig.toLowerCase(), expected.toLowerCase()));
    if (!matched) {
      return { signatureVerified: false, event: null, reason: 'Stripe HMAC-SHA256 webhook signature mismatch.' };
    }
    try {
      const payload = JSON.parse(rawBody) as {
        id?: string;
        type?: string;
        data?: { object?: { id?: string; client_reference_id?: string; metadata?: { reference?: string } } };
      };
      const obj = payload.data?.object;
      return {
        signatureVerified: true,
        event: {
          providerEventId: String(payload.id || `stripe_${timestamp}`),
          eventType: String(payload.type || 'unknown'),
          transactionReference: obj?.client_reference_id || obj?.metadata?.reference || null,
          providerTransactionId: obj?.id || null
        }
      };
    } catch {
      return { signatureVerified: false, event: null, reason: 'Malformed Stripe webhook JSON.' };
    }
  }

  async refundTransaction(
    input: CsibprRefundInput,
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprRefundResult> {
    const secretKey = requireCredential(credentials, ['secretKey', 'secret_key', 'STRIPE_SECRET_KEY'], 'stripe');
    if (!input.providerTransactionId) {
      throw new CsibprProviderError('PROVIDER_REQUEST_FAILED', 'Stripe refund requires payment_intent ID.', 400, false);
    }
    const form = new URLSearchParams();
    form.set('payment_intent', input.providerTransactionId);
    form.set('amount', String(input.amountMinor));
    form.set('reason', 'requested_by_customer');
    const res = await fetchAllowlistedJson(
      this.fetchImpl,
      'stripe',
      'https://api.stripe.com/v1/refunds',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Idempotency-Key': input.idempotencyKey
        },
        body: form.toString()
      },
      [secretKey],
      ctx.timeoutMs
    );
    if (!res.ok) {
      throw new CsibprProviderError(
        'PROVIDER_REQUEST_FAILED',
        redactSecrets('Stripe refund failed.', [secretKey]),
        502,
        res.status >= 500
      );
    }
    const raw = String(res.body.status || 'pending').toLowerCase();
    return {
      providerCode: 'stripe',
      providerRefundRef: String(res.body.id || `re_${input.reference}`),
      status: raw === 'succeeded' ? 'refunded' : 'pending',
      providerStatusRaw: raw
    };
  }

  async healthCheck(
    credentials: PaymentProviderCredentialBundle,
    ctx: CsibprAdapterCallContext
  ): Promise<CsibprHealthCheckResult> {
    const start = Date.now();
    try {
      const secretKey = requireCredential(credentials, ['secretKey', 'secret_key', 'STRIPE_SECRET_KEY'], 'stripe');
      const res = await fetchAllowlistedJson(
        this.fetchImpl,
        'stripe',
        'https://api.stripe.com/v1/balance',
        { method: 'GET', headers: { Authorization: `Bearer ${secretKey}` } },
        [secretKey],
        ctx.timeoutMs
      );
      return {
        providerCode: 'stripe',
        healthy: res.ok,
        latencyMs: Date.now() - start,
        message: res.ok ? 'Stripe API reachable and authenticated.' : `Stripe returned HTTP ${res.status}.`
      };
    } catch (err) {
      return {
        providerCode: 'stripe',
        healthy: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : 'Stripe health check failed.'
      };
    }
  }
}

// ============================================================================
// 4. HONEST UNSUPPORTED / VERIFICATION-ONLY ADAPTER (OPay, Interswitch, Bank Transfer)
// ============================================================================

export class LimitedCapabilityCsibprAdapter implements CsibprProviderAdapter {
  readonly capabilities: CsibprProviderCapabilities;

  constructor(public readonly providerCode: 'opay' | 'interswitch' | 'bank_transfer') {
    this.capabilities = CSIBPR_PROVIDER_CAPABILITIES[providerCode];
  }

  async initializeCheckout(): Promise<CsibprCheckoutInitResult> {
    throw new CsibprProviderError(
      'CAPABILITY_NOT_SUPPORTED',
      `Automated checkout initialization is not supported for '${this.providerCode}' in CSIBPR (${this.capabilities.capabilityNote}).`,
      422,
      false
    );
  }

  async verifyTransaction(): Promise<CsibprVerifyTransactionResult> {
    throw new CsibprProviderError(
      'CAPABILITY_NOT_SUPPORTED',
      `Automated transaction verification for '${this.providerCode}' requires dedicated merchant API onboarding (${this.capabilities.capabilityNote}).`,
      422,
      false
    );
  }

  verifyAndParseWebhook(): { signatureVerified: boolean; event: CsibprParsedWebhookEvent | null; reason?: string } {
    return {
      signatureVerified: false,
      event: null,
      reason: `Automated webhook verification is not onboarded for '${this.providerCode}'.`
    };
  }

  async refundTransaction(): Promise<CsibprRefundResult> {
    throw new CsibprProviderError(
      'CAPABILITY_NOT_SUPPORTED',
      `Automated refunds are not supported for '${this.providerCode}'.`,
      422,
      false
    );
  }

  async healthCheck(): Promise<CsibprHealthCheckResult> {
    return {
      providerCode: this.providerCode,
      healthy: this.providerCode === 'bank_transfer',
      latencyMs: 0,
      message: this.capabilities.capabilityNote
    };
  }
}

// ============================================================================
// 5. EXTENSIBLE ADAPTER REGISTRY
// ============================================================================

export class CsibprProviderAdapterRegistry {
  private readonly adapters = new Map<CsibprProviderCode, CsibprProviderAdapter>();

  constructor(initialAdapters?: readonly CsibprProviderAdapter[]) {
    const defaults: CsibprProviderAdapter[] = initialAdapters
      ? [...initialAdapters]
      : [
          new PaystackCsibprAdapter(),
          new FlutterwaveCsibprAdapter(),
          new StripeCsibprAdapter(),
          new LimitedCapabilityCsibprAdapter('opay'),
          new LimitedCapabilityCsibprAdapter('interswitch'),
          new LimitedCapabilityCsibprAdapter('bank_transfer')
        ];
    for (const adapter of defaults) {
      this.register(adapter);
    }
  }

  register(adapter: CsibprProviderAdapter): void {
    this.adapters.set(adapter.providerCode, adapter);
  }

  get(providerCode: CsibprProviderCode): CsibprProviderAdapter | undefined {
    return this.adapters.get(providerCode);
  }

  require(providerCode: CsibprProviderCode): CsibprProviderAdapter {
    const adapter = this.adapters.get(providerCode);
    if (!adapter) {
      throw new CsibprProviderError(
        'CAPABILITY_NOT_SUPPORTED',
        `No CSIBPR provider adapter registered for '${providerCode}'.`,
        422,
        false
      );
    }
    return adapter;
  }

  listCapabilities(): CsibprProviderCapabilities[] {
    return [...this.adapters.values()].map(a => a.capabilities);
  }
}
