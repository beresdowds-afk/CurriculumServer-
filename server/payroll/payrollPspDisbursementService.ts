/**
 * F21 Real School-Instance PSP Disbursement Service
 *
 * CRITICAL ARCHITECTURAL & SECURITY INVARIANTS:
 *   1. Discovers ONLY active PSPs already configured for the school instance via
 *      existing SCME + school payment runtime infrastructure. NEVER maintains a
 *      duplicate PSP registry and NEVER accepts raw PSP credentials in F21 inputs.
 *   2. Retrieves PSP credentials strictly server-side at disbursement execution
 *      time through ScmeRuntimeCredentialClient; credentials are NEVER returned
 *      to callers, persisted in school_payroll.*, or emitted in logs/errors.
 *   3. Enforces a strict HTTPS host allowlist matching SchoolPaymentRuntimeAdapters
 *      (SSRF defense-in-depth).
 *   4. Distinguishes bulk-capable vs single-instruction PSPs via explicit capability
 *      declarations. Providers without onboarded transfer/payout capability are
 *      honestly marked ineligible instead of faked.
 *   5. NEVER treats API submission as proof of payment — only verified provider
 *      evidence establishes `paid`.
 *   6. Handles ambiguous network timeouts explicitly (`ambiguous_timeout`) so the
 *      caller marks the instruction `pending_verification` / `reconciliation_required`
 *      and MUST verify status with the provider BEFORE any retry.
 */

import type {
  EligibleSchoolPspProvider,
  PayrollDisbursementMode,
  PayrollPspProviderCode
} from '../../packages/shared-types/src/staffPayroll';
import { ALLOWED_PROVIDER_HOSTS } from '../schoolPaymentRuntime/schoolPaymentRuntimeAdapters';

export interface SchoolProvisionedPspSnapshot {
  readonly providerCode: PayrollPspProviderCode;
  readonly displayName: string;
  readonly credentialStatus: 'active' | 'inactive' | 'unverified' | 'revoked';
  readonly runtimeProvisioned: boolean;
  readonly environment: 'sandbox' | 'production' | 'unknown';
  readonly disbursementEnabledBySchool?: boolean;
  readonly secretRefId?: string | null;
}

export interface LeasedPspCredentials {
  readonly providerCode: PayrollPspProviderCode;
  readonly secretKey: string;
  readonly environment: 'sandbox' | 'production';
}

export interface SchoolPspDiscoveryPort {
  listSchoolProvisionedPsps(tenantId: string, schoolId: string): Promise<readonly SchoolProvisionedPspSnapshot[]>;
  leaseServerSideCredentials(
    tenantId: string,
    schoolId: string,
    providerCode: PayrollPspProviderCode,
    correlationId: string
  ): Promise<LeasedPspCredentials | null>;
}

export interface DisbursementTransferRequest {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly providerCode: PayrollPspProviderCode;
  readonly idempotencyKey: string;
  readonly amountMinor: number;
  readonly currencyCode: string;
  readonly recipientCode: string | null;
  readonly bankCode: string | null;
  readonly accountNumber: string | null;
  readonly accountName: string | null;
  readonly narration: string;
  readonly correlationId: string;
}

export interface DisbursementExecutionOutcome {
  readonly outcome: 'paid' | 'processing' | 'failed' | 'ambiguous_timeout';
  readonly providerReference: string | null;
  readonly providerTransferCode: string | null;
  readonly providerStatusRaw: string;
  readonly providerVerified: boolean;
  readonly failureCode: string | null;
  readonly failureReason: string | null;
}

export interface TransferVerificationOutcome {
  readonly outcome: 'paid' | 'processing' | 'failed' | 'unknown';
  readonly providerReference: string | null;
  readonly providerStatusRaw: string;
  readonly verifiedAmountMinor: number | null;
  readonly providerVerified: boolean;
  readonly failureReason: string | null;
}

interface ProviderDisbursementCapability {
  readonly displayName: string;
  readonly disbursementSupported: boolean;
  readonly supportsBulkTransfer: boolean;
  readonly supportsSingleTransfer: boolean;
  readonly supportsTransferVerification: boolean;
  readonly unsupportedReason: string | null;
}

const PROVIDER_DISBURSEMENT_CAPABILITIES: Readonly<
  Record<PayrollPspProviderCode, ProviderDisbursementCapability>
> = Object.freeze({
  paystack: {
    displayName: 'Paystack',
    disbursementSupported: true,
    supportsBulkTransfer: true,
    supportsSingleTransfer: true,
    supportsTransferVerification: true,
    unsupportedReason: null
  },
  flutterwave: {
    displayName: 'Flutterwave',
    disbursementSupported: true,
    supportsBulkTransfer: true,
    supportsSingleTransfer: true,
    supportsTransferVerification: true,
    unsupportedReason: null
  },
  opay: {
    displayName: 'OPay',
    disbursementSupported: false,
    supportsBulkTransfer: false,
    supportsSingleTransfer: false,
    supportsTransferVerification: false,
    unsupportedReason:
      'OPay school payout/disbursement API requires separate merchant payout onboarding and is not enabled for automated payroll transfers.'
  },
  interswitch: {
    displayName: 'Interswitch',
    disbursementSupported: false,
    supportsBulkTransfer: false,
    supportsSingleTransfer: false,
    supportsTransferVerification: false,
    unsupportedReason:
      'Interswitch salary transfer disbursement requires separate Quickteller Payout onboarding and is not enabled for automated payroll transfers.'
  }
});

function assertAllowlistedPspUrl(providerCode: PayrollPspProviderCode, rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error(`F21_PSP_HTTPS_REQUIRED: Non-HTTPS endpoint rejected for provider ${providerCode}.`);
  }
  const allowedHosts = ALLOWED_PROVIDER_HOSTS[providerCode] ?? [];
  if (!allowedHosts.includes(parsed.hostname)) {
    throw new Error(
      `F21_PSP_HOST_NOT_ALLOWLISTED: Host '${parsed.hostname}' is not in the verified allowlist for ${providerCode}.`
    );
  }
  return parsed;
}

export interface PayrollDisbursementAdapter {
  executeSingleTransfer(
    credentials: LeasedPspCredentials,
    request: DisbursementTransferRequest
  ): Promise<DisbursementExecutionOutcome>;
  executeBulkTransfer?(
    credentials: LeasedPspCredentials,
    requests: readonly DisbursementTransferRequest[]
  ): Promise<ReadonlyMap<string, DisbursementExecutionOutcome>>;
  verifyTransferStatus(
    credentials: LeasedPspCredentials,
    input: {
      readonly idempotencyKey: string;
      readonly providerReference: string | null;
      readonly providerTransferCode: string | null;
      readonly correlationId: string;
    }
  ): Promise<TransferVerificationOutcome>;
}

/**
 * Production HTTP adapter for Paystack Transfers API (`https://api.paystack.co`).
 * Uses strict HTTPS host allowlist, bearer auth from SCME leased secret, and never
 * assumes submission means final settlement unless Paystack explicitly returns `success`.
 */
export class PaystackPayrollDisbursementAdapter implements PayrollDisbursementAdapter {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async executeSingleTransfer(
    credentials: LeasedPspCredentials,
    request: DisbursementTransferRequest
  ): Promise<DisbursementExecutionOutcome> {
    const url = assertAllowlistedPspUrl('paystack', 'https://api.paystack.co/transfer');
    const recipient = request.recipientCode;
    if (!recipient) {
      return {
        outcome: 'failed',
        providerReference: null,
        providerTransferCode: null,
        providerStatusRaw: 'missing_recipient_code',
        providerVerified: false,
        failureCode: 'MISSING_PSP_RECIPIENT',
        failureReason: 'Employee Paystack transfer recipient code is not configured.'
      };
    }

    try {
      const response = await this.fetchImpl(url.toString(), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credentials.secretKey}`,
          'Content-Type': 'application/json',
          'X-Correlation-Id': request.correlationId
        },
        body: JSON.stringify({
          source: 'balance',
          amount: request.amountMinor,
          currency: request.currencyCode,
          recipient,
          reference: request.idempotencyKey,
          reason: request.narration
        })
      });

      const body = (await response.json().catch(() => ({}))) as {
        status?: boolean;
        message?: string;
        data?: { status?: string; reference?: string; transfer_code?: string };
      };

      if (!response.ok || body.status === false) {
        return {
          outcome: 'failed',
          providerReference: body.data?.reference ?? request.idempotencyKey,
          providerTransferCode: body.data?.transfer_code ?? null,
          providerStatusRaw: body.data?.status ?? `http_${response.status}`,
          providerVerified: false,
          failureCode: `PAYSTACK_HTTP_${response.status}`,
          failureReason: body.message || 'Paystack rejected salary transfer request.'
        };
      }

      const rawStatus = String(body.data?.status ?? 'pending').toLowerCase();
      // NEVER treat `pending` / `otp` / `queued` submission as PAID.
      if (rawStatus === 'success') {
        return {
          outcome: 'paid',
          providerReference: body.data?.reference ?? request.idempotencyKey,
          providerTransferCode: body.data?.transfer_code ?? null,
          providerStatusRaw: rawStatus,
          providerVerified: true,
          failureCode: null,
          failureReason: null
        };
      }

      if (rawStatus === 'failed' || rawStatus === 'reversed') {
        return {
          outcome: 'failed',
          providerReference: body.data?.reference ?? request.idempotencyKey,
          providerTransferCode: body.data?.transfer_code ?? null,
          providerStatusRaw: rawStatus,
          providerVerified: true,
          failureCode: 'PAYSTACK_TRANSFER_FAILED',
          failureReason: body.message || `Paystack transfer ended in status '${rawStatus}'.`
        };
      }

      return {
        outcome: 'processing',
        providerReference: body.data?.reference ?? request.idempotencyKey,
        providerTransferCode: body.data?.transfer_code ?? null,
        providerStatusRaw: rawStatus,
        providerVerified: false,
        failureCode: null,
        failureReason: null
      };
    } catch (err) {
      return {
        outcome: 'ambiguous_timeout',
        providerReference: request.idempotencyKey,
        providerTransferCode: null,
        providerStatusRaw: 'network_timeout_or_error',
        providerVerified: false,
        failureCode: 'AMBIGUOUS_PROVIDER_TIMEOUT',
        failureReason:
          err instanceof Error
            ? `Provider transport interrupted (${err.name}); status must be verified before any retry.`
            : 'Provider transport interrupted; status must be verified before any retry.'
      };
    }
  }

  async executeBulkTransfer(
    credentials: LeasedPspCredentials,
    requests: readonly DisbursementTransferRequest[]
  ): Promise<ReadonlyMap<string, DisbursementExecutionOutcome>> {
    const outcomes = new Map<string, DisbursementExecutionOutcome>();
    const validRequests: DisbursementTransferRequest[] = [];

    for (const req of requests) {
      if (!req.recipientCode) {
        outcomes.set(req.idempotencyKey, {
          outcome: 'failed',
          providerReference: null,
          providerTransferCode: null,
          providerStatusRaw: 'missing_recipient_code',
          providerVerified: false,
          failureCode: 'MISSING_PSP_RECIPIENT',
          failureReason: 'Employee Paystack transfer recipient code is not configured.'
        });
      } else {
        validRequests.push(req);
      }
    }

    if (validRequests.length === 0) return outcomes;

    const url = assertAllowlistedPspUrl('paystack', 'https://api.paystack.co/transfer/bulk');
    try {
      const response = await this.fetchImpl(url.toString(), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credentials.secretKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          currency: validRequests[0].currencyCode,
          source: 'balance',
          transfers: validRequests.map(req => ({
            amount: req.amountMinor,
            recipient: req.recipientCode,
            reference: req.idempotencyKey,
            reason: req.narration
          }))
        })
      });

      const body = (await response.json().catch(() => ({}))) as {
        status?: boolean;
        message?: string;
        data?: Array<{ reference?: string; transfer_code?: string; status?: string }>;
      };

      if (!response.ok || body.status === false) {
        for (const req of validRequests) {
          outcomes.set(req.idempotencyKey, {
            outcome: 'failed',
            providerReference: req.idempotencyKey,
            providerTransferCode: null,
            providerStatusRaw: `http_${response.status}`,
            providerVerified: false,
            failureCode: `PAYSTACK_BULK_HTTP_${response.status}`,
            failureReason: body.message || 'Paystack bulk transfer request was rejected.'
          });
        }
        return outcomes;
      }

      const byRef = new Map(
        (body.data ?? []).map(item => [String(item.reference ?? ''), item])
      );

      for (const req of validRequests) {
        const entry = byRef.get(req.idempotencyKey);
        const rawStatus = String(entry?.status ?? 'pending').toLowerCase();
        outcomes.set(req.idempotencyKey, {
          outcome: rawStatus === 'success' ? 'paid' : rawStatus === 'failed' ? 'failed' : 'processing',
          providerReference: entry?.reference ?? req.idempotencyKey,
          providerTransferCode: entry?.transfer_code ?? null,
          providerStatusRaw: rawStatus,
          providerVerified: rawStatus === 'success' || rawStatus === 'failed',
          failureCode: rawStatus === 'failed' ? 'PAYSTACK_TRANSFER_FAILED' : null,
          failureReason: rawStatus === 'failed' ? 'Paystack bulk transfer item failed.' : null
        });
      }
      return outcomes;
    } catch {
      for (const req of validRequests) {
        outcomes.set(req.idempotencyKey, {
          outcome: 'ambiguous_timeout',
          providerReference: req.idempotencyKey,
          providerTransferCode: null,
          providerStatusRaw: 'bulk_network_timeout',
          providerVerified: false,
          failureCode: 'AMBIGUOUS_PROVIDER_TIMEOUT',
          failureReason: 'Paystack bulk transfer timed out; verify each transfer reference before retrying.'
        });
      }
      return outcomes;
    }
  }

  async verifyTransferStatus(
    credentials: LeasedPspCredentials,
    input: {
      readonly idempotencyKey: string;
      readonly providerReference: string | null;
      readonly providerTransferCode: string | null;
      readonly correlationId: string;
    }
  ): Promise<TransferVerificationOutcome> {
    const ref = encodeURIComponent(input.providerReference || input.idempotencyKey);
    const url = assertAllowlistedPspUrl('paystack', `https://api.paystack.co/transfer/verify/${ref}`);
    try {
      const response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${credentials.secretKey}`,
          'X-Correlation-Id': input.correlationId
        }
      });
      const body = (await response.json().catch(() => ({}))) as {
        status?: boolean;
        message?: string;
        data?: { status?: string; reference?: string; amount?: number };
      };
      if (response.status === 404) {
        return {
          outcome: 'failed',
          providerReference: input.providerReference,
          providerStatusRaw: 'not_found_at_provider',
          verifiedAmountMinor: null,
          providerVerified: true,
          failureReason: 'Transfer reference not found at Paystack; safe for controlled retry.'
        };
      }
      if (!response.ok || body.status === false || !body.data) {
        return {
          outcome: 'unknown',
          providerReference: input.providerReference,
          providerStatusRaw: `verify_http_${response.status}`,
          verifiedAmountMinor: null,
          providerVerified: false,
          failureReason: body.message || 'Unable to verify Paystack transfer status.'
        };
      }

      const rawStatus = String(body.data.status ?? 'unknown').toLowerCase();
      if (rawStatus === 'success') {
        return {
          outcome: 'paid',
          providerReference: body.data.reference ?? input.providerReference,
          providerStatusRaw: rawStatus,
          verifiedAmountMinor: typeof body.data.amount === 'number' ? body.data.amount : null,
          providerVerified: true,
          failureReason: null
        };
      }
      if (rawStatus === 'failed' || rawStatus === 'reversed' || rawStatus === 'abandoned') {
        return {
          outcome: 'failed',
          providerReference: body.data.reference ?? input.providerReference,
          providerStatusRaw: rawStatus,
          verifiedAmountMinor: typeof body.data.amount === 'number' ? body.data.amount : null,
          providerVerified: true,
          failureReason: `Provider confirmed transfer status '${rawStatus}'.`
        };
      }
      return {
        outcome: 'processing',
        providerReference: body.data.reference ?? input.providerReference,
        providerStatusRaw: rawStatus,
        verifiedAmountMinor: typeof body.data.amount === 'number' ? body.data.amount : null,
        providerVerified: true,
        failureReason: null
      };
    } catch {
      return {
        outcome: 'unknown',
        providerReference: input.providerReference,
        providerStatusRaw: 'verify_network_error',
        verifiedAmountMinor: null,
        providerVerified: false,
        failureReason: 'Network error while verifying transfer status with Paystack.'
      };
    }
  }
}

/**
 * Production HTTP adapter for Flutterwave Transfers API (`https://api.flutterwave.com`).
 */
export class FlutterwavePayrollDisbursementAdapter implements PayrollDisbursementAdapter {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async executeSingleTransfer(
    credentials: LeasedPspCredentials,
    request: DisbursementTransferRequest
  ): Promise<DisbursementExecutionOutcome> {
    if (!request.bankCode || !request.accountNumber) {
      return {
        outcome: 'failed',
        providerReference: null,
        providerTransferCode: null,
        providerStatusRaw: 'missing_bank_details',
        providerVerified: false,
        failureCode: 'MISSING_BANK_ACCOUNT',
        failureReason: 'Employee bank code and account number are required for Flutterwave transfer.'
      };
    }

    const url = assertAllowlistedPspUrl('flutterwave', 'https://api.flutterwave.com/v3/transfers');
    try {
      const response = await this.fetchImpl(url.toString(), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credentials.secretKey}`,
          'Content-Type': 'application/json',
          'X-Correlation-Id': request.correlationId
        },
        body: JSON.stringify({
          account_bank: request.bankCode,
          account_number: request.accountNumber,
          amount: Number((request.amountMinor / 100).toFixed(2)),
          currency: request.currencyCode,
          reference: request.idempotencyKey,
          narration: request.narration
        })
      });

      const body = (await response.json().catch(() => ({}))) as {
        status?: string;
        message?: string;
        data?: { id?: number | string; status?: string; reference?: string };
      };

      if (!response.ok || body.status !== 'success') {
        return {
          outcome: 'failed',
          providerReference: body.data?.reference ?? request.idempotencyKey,
          providerTransferCode: body.data?.id ? String(body.data.id) : null,
          providerStatusRaw: body.data?.status ?? `http_${response.status}`,
          providerVerified: false,
          failureCode: `FLW_HTTP_${response.status}`,
          failureReason: body.message || 'Flutterwave rejected salary transfer request.'
        };
      }

      const rawStatus = String(body.data?.status ?? 'NEW').toUpperCase();
      if (rawStatus === 'SUCCESSFUL') {
        return {
          outcome: 'paid',
          providerReference: body.data?.reference ?? request.idempotencyKey,
          providerTransferCode: body.data?.id ? String(body.data.id) : null,
          providerStatusRaw: rawStatus,
          providerVerified: true,
          failureCode: null,
          failureReason: null
        };
      }
      if (rawStatus === 'FAILED') {
        return {
          outcome: 'failed',
          providerReference: body.data?.reference ?? request.idempotencyKey,
          providerTransferCode: body.data?.id ? String(body.data.id) : null,
          providerStatusRaw: rawStatus,
          providerVerified: true,
          failureCode: 'FLW_TRANSFER_FAILED',
          failureReason: body.message || 'Flutterwave transfer failed.'
        };
      }

      return {
        outcome: 'processing',
        providerReference: body.data?.reference ?? request.idempotencyKey,
        providerTransferCode: body.data?.id ? String(body.data.id) : null,
        providerStatusRaw: rawStatus,
        providerVerified: false,
        failureCode: null,
        failureReason: null
      };
    } catch {
      return {
        outcome: 'ambiguous_timeout',
        providerReference: request.idempotencyKey,
        providerTransferCode: null,
        providerStatusRaw: 'network_timeout_or_error',
        providerVerified: false,
        failureCode: 'AMBIGUOUS_PROVIDER_TIMEOUT',
        failureReason: 'Flutterwave transfer request timed out; verify status before retrying.'
      };
    }
  }

  async verifyTransferStatus(
    credentials: LeasedPspCredentials,
    input: {
      readonly idempotencyKey: string;
      readonly providerReference: string | null;
      readonly providerTransferCode: string | null;
      readonly correlationId: string;
    }
  ): Promise<TransferVerificationOutcome> {
    const id = encodeURIComponent(input.providerTransferCode || input.providerReference || input.idempotencyKey);
    const url = assertAllowlistedPspUrl('flutterwave', `https://api.flutterwave.com/v3/transfers/${id}`);
    try {
      const response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${credentials.secretKey}`,
          'X-Correlation-Id': input.correlationId
        }
      });
      const body = (await response.json().catch(() => ({}))) as {
        status?: string;
        message?: string;
        data?: { status?: string; reference?: string; amount?: number };
      };
      if (response.status === 404) {
        return {
          outcome: 'failed',
          providerReference: input.providerReference,
          providerStatusRaw: 'not_found_at_provider',
          verifiedAmountMinor: null,
          providerVerified: true,
          failureReason: 'Transfer not found at Flutterwave; safe for controlled retry.'
        };
      }
      if (!response.ok || body.status !== 'success' || !body.data) {
        return {
          outcome: 'unknown',
          providerReference: input.providerReference,
          providerStatusRaw: `verify_http_${response.status}`,
          verifiedAmountMinor: null,
          providerVerified: false,
          failureReason: body.message || 'Unable to verify Flutterwave transfer status.'
        };
      }
      const rawStatus = String(body.data.status ?? 'UNKNOWN').toUpperCase();
      const verifiedAmountMinor =
        typeof body.data.amount === 'number' ? Math.round(body.data.amount * 100) : null;
      if (rawStatus === 'SUCCESSFUL') {
        return {
          outcome: 'paid',
          providerReference: body.data.reference ?? input.providerReference,
          providerStatusRaw: rawStatus,
          verifiedAmountMinor,
          providerVerified: true,
          failureReason: null
        };
      }
      if (rawStatus === 'FAILED') {
        return {
          outcome: 'failed',
          providerReference: body.data.reference ?? input.providerReference,
          providerStatusRaw: rawStatus,
          verifiedAmountMinor,
          providerVerified: true,
          failureReason: 'Flutterwave confirmed transfer failed.'
        };
      }
      return {
        outcome: 'processing',
        providerReference: body.data.reference ?? input.providerReference,
        providerStatusRaw: rawStatus,
        verifiedAmountMinor,
        providerVerified: true,
        failureReason: null
      };
    } catch {
      return {
        outcome: 'unknown',
        providerReference: input.providerReference,
        providerStatusRaw: 'verify_network_error',
        verifiedAmountMinor: null,
        providerVerified: false,
        failureReason: 'Network error while verifying transfer status with Flutterwave.'
      };
    }
  }
}

export class PayrollPspDisbursementService {
  private readonly adapters: Partial<Record<PayrollPspProviderCode, PayrollDisbursementAdapter>>;

  constructor(
    private readonly discoveryPort: SchoolPspDiscoveryPort,
    adapters?: Partial<Record<PayrollPspProviderCode, PayrollDisbursementAdapter>>
  ) {
    this.adapters = {
      paystack: adapters?.paystack ?? new PaystackPayrollDisbursementAdapter(),
      flutterwave: adapters?.flutterwave ?? new FlutterwavePayrollDisbursementAdapter(),
      ...(adapters?.opay ? { opay: adapters.opay } : {}),
      ...(adapters?.interswitch ? { interswitch: adapters.interswitch } : {})
    };
  }

  /**
   * Discovers school-instance PSPs solely from existing SCME / school payment runtime
   * configuration and evaluates disbursement eligibility honestly.
   */
  async discoverEligibleSchoolPsps(
    tenantId: string,
    schoolId: string
  ): Promise<readonly EligibleSchoolPspProvider[]> {
    const snapshots = await this.discoveryPort.listSchoolProvisionedPsps(tenantId, schoolId);
    return snapshots.map(snapshot => {
      const cap = PROVIDER_DISBURSEMENT_CAPABILITIES[snapshot.providerCode];
      const hasAdapter = Boolean(this.adapters[snapshot.providerCode]);
      const disbursementSupported = cap.disbursementSupported && hasAdapter;

      let ineligibilityReason: string | null = null;
      if (snapshot.credentialStatus !== 'active') {
        ineligibilityReason = `School PSP credentials are '${snapshot.credentialStatus}' in SCME; active verified credentials are required.`;
      } else if (!snapshot.runtimeProvisioned) {
        ineligibilityReason = 'School payment runtime is not provisioned/active for this PSP.';
      } else if (!disbursementSupported) {
        ineligibilityReason = cap.unsupportedReason || 'Disbursement adapter is not enabled for this provider.';
      } else if (snapshot.disbursementEnabledBySchool === false) {
        ineligibilityReason = 'Payroll disbursement is disabled for this PSP in school payment settings.';
      }

      return {
        providerCode: snapshot.providerCode,
        displayName: snapshot.displayName || cap.displayName,
        credentialStatus: snapshot.credentialStatus,
        runtimeProvisioned: snapshot.runtimeProvisioned,
        disbursementSupported,
        supportsBulkTransfer: disbursementSupported && cap.supportsBulkTransfer,
        supportsSingleTransfer: disbursementSupported && cap.supportsSingleTransfer,
        supportsTransferVerification: disbursementSupported && cap.supportsTransferVerification,
        environment: snapshot.environment,
        eligibleForPayrollDisbursement: ineligibilityReason === null,
        ineligibilityReason
      };
    });
  }

  resolveDisbursementMode(
    provider: EligibleSchoolPspProvider,
    instructionCount: number
  ): PayrollDisbursementMode {
    if (instructionCount > 1 && provider.supportsBulkTransfer && this.adapters[provider.providerCode]?.executeBulkTransfer) {
      return 'bulk';
    }
    return 'individual';
  }

  async executeDisbursements(
    tenantId: string,
    schoolId: string,
    providerCode: PayrollPspProviderCode,
    requests: readonly DisbursementTransferRequest[],
    correlationId: string
  ): Promise<{
    readonly mode: PayrollDisbursementMode;
    readonly outcomes: ReadonlyMap<string, DisbursementExecutionOutcome>;
  }> {
    const eligible = await this.discoverEligibleSchoolPsps(tenantId, schoolId);
    const selected = eligible.find(p => p.providerCode === providerCode);
    if (!selected || !selected.eligibleForPayrollDisbursement) {
      throw new Error(
        selected?.ineligibilityReason ||
          `PSP '${providerCode}' is not an active, eligible payroll disbursement provider for this school.`
      );
    }

    const adapter = this.adapters[providerCode];
    if (!adapter) {
      throw new Error(`No disbursement adapter registered for provider '${providerCode}'.`);
    }

    const credentials = await this.discoveryPort.leaseServerSideCredentials(
      tenantId,
      schoolId,
      providerCode,
      correlationId
    );
    if (!credentials || !credentials.secretKey) {
      throw new Error(
        `Unable to lease active server-side SCME credentials for school PSP '${providerCode}'.`
      );
    }

    const mode = this.resolveDisbursementMode(selected, requests.length);
    if (mode === 'bulk' && adapter.executeBulkTransfer) {
      const outcomes = await adapter.executeBulkTransfer(credentials, requests);
      return { mode: 'bulk', outcomes };
    }

    const outcomes = new Map<string, DisbursementExecutionOutcome>();
    for (const req of requests) {
      const outcome = await adapter.executeSingleTransfer(credentials, req);
      outcomes.set(req.idempotencyKey, outcome);
    }
    return { mode: 'individual', outcomes };
  }

  async verifyInstructionStatus(
    tenantId: string,
    schoolId: string,
    providerCode: PayrollPspProviderCode,
    input: {
      readonly idempotencyKey: string;
      readonly providerReference: string | null;
      readonly providerTransferCode: string | null;
      readonly correlationId: string;
    }
  ): Promise<TransferVerificationOutcome> {
    const adapter = this.adapters[providerCode];
    if (!adapter) {
      throw new Error(`No transfer verification adapter registered for provider '${providerCode}'.`);
    }
    const credentials = await this.discoveryPort.leaseServerSideCredentials(
      tenantId,
      schoolId,
      providerCode,
      input.correlationId
    );
    if (!credentials || !credentials.secretKey) {
      throw new Error(
        `Unable to lease active server-side SCME credentials for school PSP '${providerCode}'.`
      );
    }
    return adapter.verifyTransferStatus(credentials, input);
  }
}

/**
 * Default Fail-Closed School PSP Discovery Port when no school SCME credentials
 * are provisioned. Never invents or simulates a PSP.
 */
export class FailClosedSchoolPspDiscoveryPort implements SchoolPspDiscoveryPort {
  async listSchoolProvisionedPsps(): Promise<readonly SchoolProvisionedPspSnapshot[]> {
    return [];
  }
  async leaseServerSideCredentials(): Promise<LeasedPspCredentials | null> {
    return null;
  }
}
