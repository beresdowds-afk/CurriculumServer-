import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SchoolSettlementProvider as SettlementProvider } from '../../packages/shared-types/src/schoolSettlementAccounts';

export class PspGatewayError extends Error {
  constructor(
    public readonly code:
      | 'PROVIDER_NOT_CONFIGURED'
      | 'PROVIDER_UNAVAILABLE'
      | 'UNSUPPORTED_EXTERNAL_PSP_SPLIT'
      | 'INVALID_SIGNATURE'
      | 'PROVIDER_REJECTED',
    message: string,
    public readonly httpStatus = 502
  ) {
    super(message);
    this.name = 'PspGatewayError';
  }
}

export interface PspSplitLine {
  beneficiaryCode: string;
  subaccountCode?: string;
  shareBps: number;
  allocatedMinor: number;
}

export interface InitializeCheckoutInput {
  provider: SettlementProvider;
  reference: string;
  amountMinor: number;
  currency: string;
  customerEmail: string;
  callbackUrl?: string;
  splitLines: PspSplitLine[];
  requireExternalSplit: boolean;
}

export interface InitializeCheckoutResult {
  provider: SettlementProvider;
  reference: string;
  authorizationUrl: string;
  accessCode?: string;
  splitExecutionMode: 'external_psp_multi_split' | 'internal_ledger_split_with_disbursement';
}

export interface VerifyPaymentResult {
  provider: SettlementProvider;
  reference: string;
  status: 'succeeded' | 'pending' | 'failed';
  amountMinor: number;
  providerFeeMinor: number;
}

export interface PspPaymentAdapter {
  readonly provider: SettlementProvider;
  readonly supportsExternalMultiSplit: boolean;
  initializeCheckout(input: InitializeCheckoutInput): Promise<InitializeCheckoutResult>;
  verifyTransaction(reference: string): Promise<VerifyPaymentResult>;
  verifyWebhookSignature(rawBody: string, headers: Record<string, string | string[] | undefined>): boolean;
  refundTransaction(reference: string, amountMinor: number, reason: string): Promise<{ providerRefundRef: string; status: 'approved' | 'settled' }>;
}

export class PaystackBursaryAdapter implements PspPaymentAdapter {
  readonly provider: SettlementProvider = 'paystack';
  readonly supportsExternalMultiSplit = true;

  constructor(
    private readonly getSecret: () => string = () => (process.env.PAYSTACK_SECRET_KEY || '').trim(),
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private requireKey(): string {
    const key = this.getSecret();
    if (!key) {
      throw new PspGatewayError('PROVIDER_NOT_CONFIGURED', 'PAYSTACK_SECRET_KEY is not configured on the server.', 503);
    }
    return key;
  }

  async initializeCheckout(input: InitializeCheckoutInput): Promise<InitializeCheckoutResult> {
    const key = this.requireKey();
    const subaccounts = input.splitLines
      .filter(s => s.subaccountCode)
      .map(s => ({
        subaccount: s.subaccountCode,
        share: s.allocatedMinor
      }));

    if (input.requireExternalSplit && subaccounts.length !== input.splitLines.length) {
      throw new PspGatewayError(
        'UNSUPPORTED_EXTERNAL_PSP_SPLIT',
        'Every Paystack multi-split beneficiary must specify a verified Paystack subaccount code.',
        422
      );
    }

    const res = await this.fetchImpl('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        reference: input.reference,
        amount: input.amountMinor,
        currency: input.currency,
        email: input.customerEmail,
        ...(input.callbackUrl ? { callback_url: input.callbackUrl } : {}),
        ...(subaccounts.length > 0
          ? {
              split: {
                type: 'flat',
                currency: input.currency,
                subaccounts
              }
            }
          : {})
      })
    });
    const body = (await res.json().catch(() => ({}))) as {
      status?: unknown;
      message?: string;
      data?: { authorization_url?: unknown; access_code?: unknown };
    };
    if (!res.ok || !body?.status || !body?.data?.authorization_url) {
      throw new PspGatewayError('PROVIDER_REJECTED', body?.message || 'Paystack transaction initialization failed.', 502);
    }
    return {
      provider: 'paystack',
      reference: input.reference,
      authorizationUrl: String(body.data.authorization_url),
      accessCode: body.data.access_code ? String(body.data.access_code) : undefined,
      splitExecutionMode: 'external_psp_multi_split'
    };
  }

  async verifyTransaction(reference: string): Promise<VerifyPaymentResult> {
    const key = this.requireKey();
    const res = await this.fetchImpl(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${key}` }
    });
    const body = (await res.json().catch(() => ({}))) as {
      status?: unknown;
      message?: string;
      data?: { status?: unknown; amount?: unknown; fees?: unknown };
    };
    if (!res.ok || !body?.status) {
      throw new PspGatewayError('PROVIDER_REJECTED', body?.message || 'Paystack verification failed.', 502);
    }
    const statusRaw = String(body.data?.status || '').toLowerCase();
    return {
      provider: 'paystack',
      reference,
      status: statusRaw === 'success' ? 'succeeded' : statusRaw === 'failed' ? 'failed' : 'pending',
      amountMinor: Number(body.data?.amount || 0),
      providerFeeMinor: Number(body.data?.fees || 0)
    };
  }

  verifyWebhookSignature(rawBody: string, headers: Record<string, string | string[] | undefined>): boolean {
    const key = this.requireKey();
    const sig = String(headers['x-paystack-signature'] || '');
    if (!sig) return false;
    const expected = createHmac('sha512', key).update(rawBody).digest('hex');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async refundTransaction(reference: string, amountMinor: number, reason: string) {
    const key = this.requireKey();
    const res = await this.fetchImpl('https://api.paystack.co/refund', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ transaction: reference, amount: amountMinor, merchant_note: reason })
    });
    const body = (await res.json().catch(() => ({}))) as {
      status?: unknown;
      message?: string;
      data?: { id?: unknown };
    };
    if (!res.ok || !body?.status) {
      throw new PspGatewayError('PROVIDER_REJECTED', body?.message || 'Paystack refund failed.', 502);
    }
    return { providerRefundRef: String(body.data?.id || reference), status: 'approved' as const };
  }
}

export class FlutterwaveBursaryAdapter implements PspPaymentAdapter {
  readonly provider: SettlementProvider = 'flutterwave';
  readonly supportsExternalMultiSplit = true;

  constructor(
    private readonly getSecret: () => string = () => (process.env.FLUTTERWAVE_SECRET_KEY || '').trim(),
    private readonly getWebhookHash: () => string = () =>
      (process.env.FLUTTERWAVE_WEBHOOK_HASH || process.env.FLUTTERWAVE_WEBHOOK_SECRET_HASH || '').trim(),
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private requireKey(): string {
    const key = this.getSecret();
    if (!key) {
      throw new PspGatewayError('PROVIDER_NOT_CONFIGURED', 'FLUTTERWAVE_SECRET_KEY is not configured on the server.', 503);
    }
    return key;
  }

  async initializeCheckout(input: InitializeCheckoutInput): Promise<InitializeCheckoutResult> {
    const key = this.requireKey();
    const subaccounts = input.splitLines
      .filter(s => s.subaccountCode)
      .map(s => ({
        id: s.subaccountCode,
        transaction_split_ratio: Math.max(1, Math.round(s.shareBps / 100))
      }));

    if (input.requireExternalSplit && subaccounts.length !== input.splitLines.length) {
      throw new PspGatewayError(
        'UNSUPPORTED_EXTERNAL_PSP_SPLIT',
        'Every Flutterwave multi-split beneficiary must specify a verified subaccount ID.',
        422
      );
    }

    const res = await this.fetchImpl('https://api.flutterwave.com/v3/payments', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tx_ref: input.reference,
        amount: Number((input.amountMinor / 100).toFixed(2)),
        currency: input.currency,
        redirect_url: input.callbackUrl || 'https://curriculumflow.local/bursary/callback',
        customer: { email: input.customerEmail },
        ...(subaccounts.length > 0 ? { subaccounts } : {})
      })
    });
    const body = (await res.json().catch(() => ({}))) as {
      status?: unknown;
      message?: string;
      data?: { link?: unknown };
    };
    if (!res.ok || body?.status !== 'success' || !body?.data?.link) {
      throw new PspGatewayError('PROVIDER_REJECTED', body?.message || 'Flutterwave payment initialization failed.', 502);
    }
    return {
      provider: 'flutterwave',
      reference: input.reference,
      authorizationUrl: String(body.data.link),
      splitExecutionMode: 'external_psp_multi_split'
    };
  }

  async verifyTransaction(reference: string): Promise<VerifyPaymentResult> {
    const key = this.requireKey();
    const res = await this.fetchImpl(
      `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
      { headers: { Authorization: `Bearer ${key}` } }
    );
    const body = (await res.json().catch(() => ({}))) as {
      status?: unknown;
      message?: string;
      data?: { status?: unknown; amount?: unknown; app_fee?: unknown };
    };
    if (!res.ok || body?.status !== 'success') {
      throw new PspGatewayError('PROVIDER_REJECTED', body?.message || 'Flutterwave verification failed.', 502);
    }
    const statusRaw = String(body.data?.status || '').toLowerCase();
    return {
      provider: 'flutterwave',
      reference,
      status: statusRaw === 'successful' ? 'succeeded' : statusRaw === 'failed' ? 'failed' : 'pending',
      amountMinor: Math.round(Number(body.data?.amount || 0) * 100),
      providerFeeMinor: Math.round(Number(body.data?.app_fee || 0) * 100)
    };
  }

  verifyWebhookSignature(_rawBody: string, headers: Record<string, string | string[] | undefined>): boolean {
    const expected = this.getWebhookHash();
    const received = String(headers['verif-hash'] || '');
    if (!expected || !received) return false;
    const a = Buffer.from(received);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async refundTransaction(reference: string, amountMinor: number, reason: string) {
    const key = this.requireKey();
    const res = await this.fetchImpl(`https://api.flutterwave.com/v3/transactions/${encodeURIComponent(reference)}/refund`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: Number((amountMinor / 100).toFixed(2)), comments: reason })
    });
    const body = (await res.json().catch(() => ({}))) as {
      status?: unknown;
      message?: string;
      data?: { id?: unknown };
    };
    if (!res.ok || body?.status !== 'success') {
      throw new PspGatewayError('PROVIDER_REJECTED', body?.message || 'Flutterwave refund failed.', 502);
    }
    return { providerRefundRef: String(body.data?.id || reference), status: 'approved' as const };
  }
}

export class OPayBursaryAdapter implements PspPaymentAdapter {
  readonly provider: SettlementProvider = 'opay';
  readonly supportsExternalMultiSplit = false;

  constructor(
    private readonly getSecret: () => string = () => (process.env.OPAY_SECRET_KEY || '').trim(),
    private readonly getMerchantId: () => string = () => (process.env.OPAY_MERCHANT_ID || '').trim(),
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private requireCreds(): { secret: string; merchantId: string } {
    const secret = this.getSecret();
    const merchantId = this.getMerchantId();
    if (!secret || !merchantId) {
      throw new PspGatewayError('PROVIDER_NOT_CONFIGURED', 'OPAY_SECRET_KEY and OPAY_MERCHANT_ID are required on the server.', 503);
    }
    return { secret, merchantId };
  }

  async initializeCheckout(input: InitializeCheckoutInput): Promise<InitializeCheckoutResult> {
    if (input.requireExternalSplit && input.splitLines.length > 1) {
      throw new PspGatewayError(
        'UNSUPPORTED_EXTERNAL_PSP_SPLIT',
        'OPay gateway checkout does not support single-request external multi-beneficiary split; disable requireExternalPspSplitForMultiBeneficiary to use internal split + recipient disbursement, or route via Paystack/Flutterwave.',
        422
      );
    }
    const { secret, merchantId } = this.requireCreds();
    const res = await this.fetchImpl('https://api.opaycheckout.com/api/v1/international/cashier/create', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        MerchantId: merchantId,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        reference: input.reference,
        amount: { total: input.amountMinor, currency: input.currency },
        country: 'NG',
        returnUrl: input.callbackUrl || 'https://curriculumflow.local/bursary/callback',
        userInfo: { userEmail: input.customerEmail }
      })
    });
    const body = (await res.json().catch(() => ({}))) as {
      code?: unknown;
      message?: string;
      data?: { cashierUrl?: unknown };
    };
    if (!res.ok || body?.code !== '00000' || !body?.data?.cashierUrl) {
      throw new PspGatewayError('PROVIDER_REJECTED', body?.message || 'OPay cashier creation failed.', 502);
    }
    return {
      provider: 'opay',
      reference: input.reference,
      authorizationUrl: String(body.data.cashierUrl),
      splitExecutionMode: 'internal_ledger_split_with_disbursement'
    };
  }

  async verifyTransaction(reference: string): Promise<VerifyPaymentResult> {
    const { secret, merchantId } = this.requireCreds();
    const res = await this.fetchImpl('https://api.opaycheckout.com/api/v1/international/cashier/status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, MerchantId: merchantId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reference })
    });
    const body = (await res.json().catch(() => ({}))) as {
      code?: unknown;
      message?: string;
      data?: { status?: unknown; amount?: { total?: unknown } };
    };
    if (!res.ok || body?.code !== '00000') {
      throw new PspGatewayError('PROVIDER_REJECTED', body?.message || 'OPay verification failed.', 502);
    }
    const st = String(body.data?.status || '').toUpperCase();
    return {
      provider: 'opay',
      reference,
      status: st === 'SUCCESS' ? 'succeeded' : st === 'FAIL' ? 'failed' : 'pending',
      amountMinor: Number(body.data?.amount?.total || 0),
      providerFeeMinor: 0
    };
  }

  verifyWebhookSignature(rawBody: string, headers: Record<string, string | string[] | undefined>): boolean {
    const { secret } = this.requireCreds();
    const sig = String(headers['x-opay-signature'] || '');
    if (!sig) return false;
    const expected = createHmac('sha512', secret).update(rawBody).digest('hex');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async refundTransaction(_reference: string, _amountMinor: number, _reason: string): Promise<{ providerRefundRef: string; status: 'approved' | 'settled' }> {
    this.requireCreds();
    throw new PspGatewayError('PROVIDER_REJECTED', 'OPay refund API requires merchant settlement console reversal.', 422);
  }
}

export function createDefaultPspAdapters(): Record<SettlementProvider, PspPaymentAdapter> {
  return {
    paystack: new PaystackBursaryAdapter(),
    flutterwave: new FlutterwaveBursaryAdapter(),
    opay: new OPayBursaryAdapter()
  };
}
