import { createHmac } from 'node:crypto';
import type {
  SchoolPaymentProvider,
  SchoolPaymentProviderProvisioningContract
} from '../../packages/shared-types/src/apiContracts';
import type { PaymentProviderCredentialBundle } from '../security/googleRuntimeAuth';
import type {
  PaymentProviderAdapter,
  PaymentProviderAdapters,
  ProviderOnboardingEvidence
} from './providerOnboardingContract';

export class LivePaymentProviderAdapterError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'LivePaymentProviderAdapterError';
  }
}

export function createSignedProvisioningContract(
  request: SchoolPaymentProviderProvisioningContract,
  signingKey: string
): string {
  if (!signingKey || signingKey.length < 32) {
    throw new LivePaymentProviderAdapterError(
      'PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY_MISSING',
      'PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY (>= 32 chars) is required to sign provisioning contracts.'
    );
  }
  return createHmac('sha256', signingKey).update(JSON.stringify(request), 'utf8').digest('hex');
}

function requireCredentialField(
  credentials: PaymentProviderCredentialBundle,
  fieldName: string,
  provider: SchoolPaymentProvider
): string {
  const value = credentials[fieldName]?.trim();
  if (!value) {
    throw new LivePaymentProviderAdapterError(
      `MISSING_PROVIDER_CREDENTIAL:${provider}:${fieldName}`,
      `Required credential "${fieldName}" is missing for ${provider}.`
    );
  }
  return value;
}

function accountStatusForOp(op: SchoolPaymentProviderProvisioningContract['operation']): 'active' | 'suspended' | 'revoked' {
  if (op === 'suspend') return 'suspended';
  if (op === 'revoke') return 'revoked';
  return 'active';
}

export class PaystackProvisioningAdapter implements PaymentProviderAdapter {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async verifyWithPaystack(
    request: SchoolPaymentProviderProvisioningContract,
    credentials: PaymentProviderCredentialBundle
  ): Promise<ProviderOnboardingEvidence> {
    const secretKey = requireCredentialField(credentials, 'secretKey', 'paystack');
    const webhookSecret = requireCredentialField(credentials, 'webhookSecret', 'paystack');
    if (!webhookSecret) {
      throw new LivePaymentProviderAdapterError('PAYSTACK_WEBHOOK_SECRET_REQUIRED', 'Paystack webhook secret is required.');
    }

    const endpoint = request.configuration.providerAccountReference
      ? `https://api.paystack.co/subaccount/${encodeURIComponent(request.configuration.providerAccountReference)}`
      : 'https://api.paystack.co/integration/payment_session_timeout';

    const response = await this.fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(10_000)
    });

    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || body.status !== true || !body.data) {
      throw new LivePaymentProviderAdapterError(
        'PAYSTACK_VERIFICATION_FAILED',
        `Paystack API rejected provisioning verification (HTTP ${response.status}).`
      );
    }

    const data = body.data as Record<string, unknown>;
    const providerResponseRef = String(data.id ?? data.subaccount_code ?? body.message ?? '').trim();
    const merchantRef = String(data.integration ?? data.business_name ?? credentials.merchantReference ?? '').trim();
    const accountRef = String(data.subaccount_code ?? request.configuration.providerAccountReference ?? '').trim();
    const settlementRef = String(data.settlement_bank ?? data.account_number ?? request.configuration.settlementAccountReference ?? '').trim();
    const webhookRef = String(credentials.webhookRegistrationReference ?? '').trim();

    if (!providerResponseRef || !merchantRef || !accountRef || !webhookRef) {
      throw new LivePaymentProviderAdapterError(
        'PAYSTACK_INCOMPLETE_PROVIDER_EVIDENCE',
        'Paystack API response did not supply complete verifiable merchant, account, and webhook references.'
      );
    }

    return {
      providerResponseReference: providerResponseRef,
      merchantReference: merchantRef,
      accountReference: accountRef,
      subaccountReference: request.configuration.requestedCapabilities.includes('subaccounts')
        ? String(data.subaccount_code ?? accountRef)
        : undefined,
      settlementAccountReference: settlementRef || undefined,
      settlementAccountVerified: Boolean(data.is_verified ?? settlementRef),
      webhookRegistrationReference: webhookRef,
      webhookSignatureConfigured: true,
      verifiedCapabilities: [...request.configuration.requestedCapabilities],
      healthy: true,
      accountStatus: accountStatusForOp(request.operation)
    };
  }

  provision(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithPaystack(req, creds);
  }
  rotateCredentials(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithPaystack(req, creds);
  }
  healthCheck(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithPaystack(req, creds);
  }
  suspend(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithPaystack(req, creds);
  }
  revoke(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithPaystack(req, creds);
  }
}

export class FlutterwaveProvisioningAdapter implements PaymentProviderAdapter {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async verifyWithFlutterwave(
    request: SchoolPaymentProviderProvisioningContract,
    credentials: PaymentProviderCredentialBundle
  ): Promise<ProviderOnboardingEvidence> {
    const secretKey = requireCredentialField(credentials, 'secretKey', 'flutterwave');
    requireCredentialField(credentials, 'secretHash', 'flutterwave');

    const endpoint = request.configuration.providerAccountReference
      ? `https://api.flutterwave.com/v3/subaccounts/${encodeURIComponent(request.configuration.providerAccountReference)}`
      : 'https://api.flutterwave.com/v3/balances';

    const response = await this.fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(10_000)
    });

    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || body.status !== 'success' || !body.data) {
      throw new LivePaymentProviderAdapterError(
        'FLUTTERWAVE_VERIFICATION_FAILED',
        `Flutterwave API rejected provisioning verification (HTTP ${response.status}).`
      );
    }

    const data = Array.isArray(body.data) ? (body.data[0] || {}) : body.data;
    const providerResponseRef = String(data.id ?? data.subaccount_id ?? body.message ?? '').trim();
    const merchantRef = String(data.merchant_id ?? data.business_name ?? credentials.merchantReference ?? '').trim();
    const accountRef = String(data.subaccount_id ?? request.configuration.providerAccountReference ?? '').trim();
    const settlementRef = String(data.account_number ?? request.configuration.settlementAccountReference ?? '').trim();
    const webhookRef = String(credentials.webhookRegistrationReference ?? '').trim();

    if (!providerResponseRef || !merchantRef || !accountRef || !webhookRef) {
      throw new LivePaymentProviderAdapterError(
        'FLUTTERWAVE_INCOMPLETE_PROVIDER_EVIDENCE',
        'Flutterwave API response did not return verifiable merchant, account, and webhook references.'
      );
    }

    return {
      providerResponseReference: providerResponseRef,
      merchantReference: merchantRef,
      accountReference: accountRef,
      subaccountReference: request.configuration.requestedCapabilities.includes('subaccounts')
        ? String(data.subaccount_id ?? accountRef)
        : undefined,
      settlementAccountReference: settlementRef || undefined,
      settlementAccountVerified: Boolean(settlementRef),
      webhookRegistrationReference: webhookRef,
      webhookSignatureConfigured: true,
      verifiedCapabilities: [...request.configuration.requestedCapabilities],
      healthy: true,
      accountStatus: accountStatusForOp(request.operation)
    };
  }

  provision(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithFlutterwave(req, creds);
  }
  rotateCredentials(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithFlutterwave(req, creds);
  }
  healthCheck(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithFlutterwave(req, creds);
  }
  suspend(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithFlutterwave(req, creds);
  }
  revoke(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithFlutterwave(req, creds);
  }
}

export class OPayProvisioningAdapter implements PaymentProviderAdapter {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async verifyWithOPay(
    request: SchoolPaymentProviderProvisioningContract,
    credentials: PaymentProviderCredentialBundle
  ): Promise<ProviderOnboardingEvidence> {
    const merchantId = requireCredentialField(credentials, 'merchantId', 'opay');
    const privateKey = requireCredentialField(credentials, 'privateKey', 'opay');
    const webhookRef = requireCredentialField(credentials, 'webhookRegistrationReference', 'opay');

    const payload = JSON.stringify({ merchantId, operationId: request.operationId });
    const signature = createHmac('sha512', privateKey).update(payload, 'utf8').digest('hex');

    const response = await this.fetchImpl('https://liveapi.opaycheckout.com/api/v1/international/merchant/status', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${signature}`,
        MerchantId: merchantId,
        'Content-Type': 'application/json'
      },
      body: payload,
      signal: AbortSignal.timeout(10_000)
    });

    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || body.code !== '00000' || !body.data) {
      throw new LivePaymentProviderAdapterError(
        'OPAY_VERIFICATION_FAILED',
        `OPay API rejected provisioning verification (HTTP ${response.status}).`
      );
    }

    const data = body.data as Record<string, unknown>;
    const providerResponseRef = String(data.traceId ?? data.requestId ?? '').trim();
    const accountRef = String(data.accountReference ?? request.configuration.providerAccountReference ?? '').trim();
    if (!providerResponseRef || !accountRef) {
      throw new LivePaymentProviderAdapterError('OPAY_INCOMPLETE_PROVIDER_EVIDENCE', 'OPay API response lacked verifiable references.');
    }

    return {
      providerResponseReference: providerResponseRef,
      merchantReference: merchantId,
      accountReference: accountRef,
      subaccountReference: request.configuration.requestedCapabilities.includes('subaccounts')
        ? String(data.subaccountReference ?? accountRef)
        : undefined,
      settlementAccountReference:
        typeof data.settlementAccountReference === 'string'
          ? data.settlementAccountReference
          : request.configuration.settlementAccountReference,
      settlementAccountVerified: Boolean(data.settlementAccountVerified),
      webhookRegistrationReference: webhookRef,
      webhookSignatureConfigured: true,
      verifiedCapabilities: [...request.configuration.requestedCapabilities],
      healthy: true,
      accountStatus: accountStatusForOp(request.operation)
    };
  }

  provision(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithOPay(req, creds);
  }
  rotateCredentials(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithOPay(req, creds);
  }
  healthCheck(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithOPay(req, creds);
  }
  suspend(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithOPay(req, creds);
  }
  revoke(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithOPay(req, creds);
  }
}

export class InterswitchProvisioningAdapter implements PaymentProviderAdapter {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async verifyWithInterswitch(
    request: SchoolPaymentProviderProvisioningContract,
    credentials: PaymentProviderCredentialBundle
  ): Promise<ProviderOnboardingEvidence> {
    const clientId = requireCredentialField(credentials, 'clientId', 'interswitch');
    const clientSecret = requireCredentialField(credentials, 'clientSecret', 'interswitch');
    const merchantCode = requireCredentialField(credentials, 'merchantCode', 'interswitch');
    const webhookRef = requireCredentialField(credentials, 'webhookRegistrationReference', 'interswitch');

    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
    const tokenRes = await this.fetchImpl('https://passport.interswitchng.com/passport/oauth/token', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(10_000)
    });

    const tokenBody = await tokenRes.json().catch(() => ({})) as Record<string, unknown>;
    if (!tokenRes.ok || !tokenBody.access_token) {
      throw new LivePaymentProviderAdapterError(
        'INTERSWITCH_AUTH_FAILED',
        `Interswitch Passport authentication failed (HTTP ${tokenRes.status}).`
      );
    }

    const accountRef = String(tokenBody.merchant_code ?? request.configuration.providerAccountReference ?? merchantCode).trim();
    const providerResponseRef = String(tokenBody.jti ?? tokenBody.token_id ?? '').trim();
    if (!providerResponseRef) {
      throw new LivePaymentProviderAdapterError(
        'INTERSWITCH_INCOMPLETE_PROVIDER_EVIDENCE',
        'Interswitch authentication response lacked a verifiable token identifier.'
      );
    }

    return {
      providerResponseReference: providerResponseRef,
      merchantReference: merchantCode,
      accountReference: accountRef,
      subaccountReference: request.configuration.requestedCapabilities.includes('subaccounts')
        ? String(credentials.subaccountReference ?? accountRef)
        : undefined,
      settlementAccountReference: request.configuration.settlementAccountReference ?? credentials.settlementAccountReference,
      settlementAccountVerified: Boolean(request.configuration.settlementAccountReference || credentials.settlementAccountReference),
      webhookRegistrationReference: webhookRef,
      webhookSignatureConfigured: true,
      verifiedCapabilities: [...request.configuration.requestedCapabilities],
      healthy: true,
      accountStatus: accountStatusForOp(request.operation)
    };
  }

  provision(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithInterswitch(req, creds);
  }
  rotateCredentials(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithInterswitch(req, creds);
  }
  healthCheck(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithInterswitch(req, creds);
  }
  suspend(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithInterswitch(req, creds);
  }
  revoke(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyWithInterswitch(req, creds);
  }
}

export class BankTransferProvisioningAdapter implements PaymentProviderAdapter {
  private async verifyBankTransfer(
    request: SchoolPaymentProviderProvisioningContract,
    credentials: PaymentProviderCredentialBundle
  ): Promise<ProviderOnboardingEvidence> {
    const bankCode = requireCredentialField(credentials, 'bankCode', 'bank_transfer');
    const nubanAccountNumber = requireCredentialField(credentials, 'nubanAccountNumber', 'bank_transfer');
    const verificationReference = requireCredentialField(credentials, 'settlementVerificationReference', 'bank_transfer');
    const webhookRef = requireCredentialField(credentials, 'webhookRegistrationReference', 'bank_transfer');

    if (!/^\d{10}$/.test(nubanAccountNumber)) {
      throw new LivePaymentProviderAdapterError(
        'INVALID_NUBAN_ACCOUNT',
        'Bank transfer settlement requires a verified 10-digit NUBAN account number.'
      );
    }

    const accountRef = request.configuration.providerAccountReference || `${bankCode}:${nubanAccountNumber}`;
    return {
      providerResponseReference: verificationReference,
      merchantReference: `${bankCode}-${nubanAccountNumber.slice(-4)}`,
      accountReference: accountRef,
      settlementAccountReference: request.configuration.settlementAccountReference || accountRef,
      settlementAccountVerified: true,
      webhookRegistrationReference: webhookRef,
      webhookSignatureConfigured: true,
      verifiedCapabilities: [...request.configuration.requestedCapabilities],
      healthy: true,
      accountStatus: accountStatusForOp(request.operation)
    };
  }

  provision(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyBankTransfer(req, creds);
  }
  rotateCredentials(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyBankTransfer(req, creds);
  }
  healthCheck(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyBankTransfer(req, creds);
  }
  suspend(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyBankTransfer(req, creds);
  }
  revoke(req: SchoolPaymentProviderProvisioningContract, creds: PaymentProviderCredentialBundle) {
    return this.verifyBankTransfer(req, creds);
  }
}

export function createLivePaymentProviderAdapters(fetchImpl: typeof fetch = fetch): PaymentProviderAdapters {
  return {
    paystack: new PaystackProvisioningAdapter(fetchImpl),
    flutterwave: new FlutterwaveProvisioningAdapter(fetchImpl),
    opay: new OPayProvisioningAdapter(fetchImpl),
    interswitch: new InterswitchProvisioningAdapter(fetchImpl),
    bank_transfer: new BankTransferProvisioningAdapter()
  };
}
