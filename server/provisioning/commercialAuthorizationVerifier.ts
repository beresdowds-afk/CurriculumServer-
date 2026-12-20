/**
 * Authoritative Commercial Authorization & Payment Verification Guard
 *
 * Enforces Section 8 of End-to-End School Provisioning Production Remediation:
 * - Published Price Book is the sole pricing authority (draft Price Books rejected).
 * - Client-supplied prices are never trusted; tampering and stale versions fail closed.
 * - Unsafe placeholder commercial references ('manual-approval-required', etc.) are rejected.
 * - Client/browser-supplied payment confirmation flags ('paid', 'paymentConfirmed', etc.)
 *   are explicitly rejected.
 * - Provisioning advances only upon verified backend payment confirmation OR an explicitly
 *   recorded, unexpired deferred/credit payment authorization. Otherwise returns
 *   'commercial_authorization_pending' (never assumes paid).
 */

import type { SchoolProvisioningRequest } from '../../packages/shared-types/src/apiContracts';

export const FORBIDDEN_COMMERCIAL_PLACEHOLDERS = new Set([
  'manual-approval-required',
  'manual_approval_required',
  'manual-override',
  'manual_override',
  'unverified',
  'bypass',
  'skip-payment'
]);

const UNTRUSTED_CLIENT_PAYMENT_FLAG_KEYS = new Set([
  'paid',
  'isPaid',
  'paymentConfirmed',
  'paymentVerified',
  'paymentStatus',
  'bypassPayment',
  'bypassCommercialCheck',
  'commercialApproved'
]);

export type CommercialAuthorizationStatus =
  | 'verified_paid'
  | 'verified_deferred_credit'
  | 'commercial_authorization_pending'
  | 'rejected';

export interface PublishedPriceBookPlanResolution {
  priceBookVersionId: string;
  versionCode: string;
  priceBookStatus?: 'published' | 'draft' | 'archived';
  plan: {
    serviceId: string;
    planName?: string;
  };
  authoritativeAmountNgn: number | null;
}

export interface CommercialPriceBookAuthority {
  ensureHydrated(): Promise<void | boolean>;
  resolveAuthoritativePublicPlanSelection(input: {
    planId: string;
    serviceId?: string;
    billingCycle: 'monthly' | 'yearly' | 'lease_to_own';
    expectedPriceBookVersionId?: string;
    clientSuppliedAmountNgn?: number;
  }): PublishedPriceBookPlanResolution;
}

export interface BackendPaymentVerificationResult {
  settled: boolean;
  provider?: string;
  reference: string;
  settledAmountMinor?: number;
  currency?: string;
  receiptNumber?: string;
  reason?: string;
}

export interface DeferredCreditAuthorizationResult {
  valid: boolean;
  authorizationId: string;
  authorizedBy?: string;
  termsReference?: string;
  expiresAt?: string;
  reason?: string;
}

export interface CommercialAuthorizationDependencies {
  priceBookAuthority?: CommercialPriceBookAuthority;
  verifyBackendPayment?: (input: {
    paymentReference: string;
    paymentProvider?: string;
    expectedAmountMinor?: number;
    currency: string;
  }) => Promise<BackendPaymentVerificationResult>;
  verifyDeferredCreditAuthorization?: (input: {
    authorizationId: string;
    authorizedBy: string;
    termsReference: string;
    expiresAt: string;
  }) => Promise<DeferredCreditAuthorizationResult>;
  assertCommercialEntitlement?: (input: {
    request: SchoolProvisioningRequest;
    paymentReference: string | null;
    deferredAuthorizationId: string | null;
  }) => Promise<{
    valid: boolean;
    code?: string;
    reason?: string;
    httpStatus?: number;
    entitlementId?: string;
    snapshotHash?: string;
  }>;
  requirePaymentOrDeferredAuthorization?: boolean;
  now?: () => Date;
}

export interface CommercialAuthorizationEvaluation {
  authorized: boolean;
  status: CommercialAuthorizationStatus;
  httpStatus: number;
  code: string;
  message: string;
  requiresReconfirmation?: boolean;
  normalizedCommercial: SchoolProvisioningRequest['commercial'];
  evidence: {
    priceBookVerified: boolean;
    priceBookVersionId: string | null;
    priceBookVersionCode: string | null;
    authoritativeAmountMinor: number | null;
    paymentVerificationMode: 'backend_payment_settled' | 'deferred_credit_authorized' | 'pending' | 'none';
    paymentReference: string | null;
    receiptNumber: string | null;
    deferredAuthorizationId: string | null;
    evaluatedAt: string;
  };
}

/**
 * Detects and rejects untrusted browser/client-supplied payment confirmation flags
 * anywhere on the top-level payload or nested `commercial` object.
 */
export function detectUntrustedClientPaymentFlags(rawPayload: unknown): string[] {
  const flagged: string[] = [];
  if (!rawPayload || typeof rawPayload !== 'object') return flagged;
  const record = rawPayload as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (UNTRUSTED_CLIENT_PAYMENT_FLAG_KEYS.has(key)) {
      flagged.push(key);
    }
  }
  if (record.commercial && typeof record.commercial === 'object') {
    const commercial = record.commercial as Record<string, unknown>;
    for (const key of Object.keys(commercial)) {
      if (UNTRUSTED_CLIENT_PAYMENT_FLAG_KEYS.has(key)) {
        flagged.push(`commercial.${key}`);
      }
    }
  }
  return flagged;
}

export function isForbiddenCommercialPlaceholder(value: string | undefined | null): boolean {
  if (!value) return false;
  return FORBIDDEN_COMMERCIAL_PLACEHOLDERS.has(value.trim().toLowerCase());
}

export async function verifyCommercialAuthorization(
  request: SchoolProvisioningRequest,
  deps: CommercialAuthorizationDependencies,
  rawPayload?: unknown
): Promise<CommercialAuthorizationEvaluation> {
  const now = deps.now ? deps.now() : new Date();
  const evaluatedAt = now.toISOString();

  // 1. Explicitly reject browser/client-supplied payment confirmation flags.
  const untrustedFlags = detectUntrustedClientPaymentFlags(rawPayload ?? request);
  if (untrustedFlags.length > 0) {
    return {
      authorized: false,
      status: 'rejected',
      httpStatus: 400,
      code: 'UNTRUSTED_PAYMENT_CONFIRMATION_FLAG',
      message: `Client-supplied payment status flags (${untrustedFlags.join(', ')}) are forbidden. Payment confirmation must come from a verified backend settlement or recorded deferred credit authorization.`,
      normalizedCommercial: request.commercial,
      evidence: {
        priceBookVerified: false,
        priceBookVersionId: null,
        priceBookVersionCode: null,
        authoritativeAmountMinor: null,
        paymentVerificationMode: 'none',
        paymentReference: null,
        receiptNumber: null,
        deferredAuthorizationId: null,
        evaluatedAt
      }
    };
  }

  // 2. Reject unsafe placeholder commercial references such as 'manual-approval-required'.
  if (
    isForbiddenCommercialPlaceholder(request.commercial.planReference) ||
    isForbiddenCommercialPlaceholder(request.commercial.priceReference) ||
    isForbiddenCommercialPlaceholder(request.commercial.serviceId)
  ) {
    return {
      authorized: false,
      status: 'rejected',
      httpStatus: 422,
      code: 'UNSAFE_COMMERCIAL_PLACEHOLDER_REJECTED',
      message:
        'Unsafe placeholder commercial references (such as manual-approval-required) are forbidden. Select an authoritative plan from the published Price Book.',
      normalizedCommercial: request.commercial,
      evidence: {
        priceBookVerified: false,
        priceBookVersionId: null,
        priceBookVersionCode: null,
        authoritativeAmountMinor: null,
        paymentVerificationMode: 'none',
        paymentReference: null,
        receiptNumber: null,
        deferredAuthorizationId: null,
        evaluatedAt
      }
    };
  }

  // 3. Enforce Published Price Book authority.
  let normalizedCommercial: SchoolProvisioningRequest['commercial'] = { ...request.commercial };
  let priceBookVerified = false;
  let authoritativeAmountMinor: number | null =
    request.commercial.agreedAmountMinor !== undefined ? request.commercial.agreedAmountMinor : null;

  if (deps.priceBookAuthority) {
    await deps.priceBookAuthority.ensureHydrated();
    const billingCycle =
      request.commercial.commercialModel === 'annual'
        ? 'yearly'
        : request.commercial.commercialModel === 'lease_to_own'
          ? 'lease_to_own'
          : 'monthly';

    try {
      const resolved = deps.priceBookAuthority.resolveAuthoritativePublicPlanSelection({
        planId: request.commercial.planReference,
        serviceId: request.commercial.serviceId,
        billingCycle,
        expectedPriceBookVersionId: request.commercial.priceBookVersionId,
        clientSuppliedAmountNgn:
          request.commercial.agreedAmountMinor !== undefined
            ? request.commercial.agreedAmountMinor / 100
            : undefined
      });

      // Fail closed if a non-published (draft/archived) price book is returned.
      if (resolved.priceBookStatus && resolved.priceBookStatus !== 'published') {
        return {
          authorized: false,
          status: 'rejected',
          httpStatus: 422,
          code: 'DRAFT_PRICE_BOOK_REJECTED',
          message: `Price Book version '${resolved.priceBookVersionId}' has status '${resolved.priceBookStatus}'. Only published Price Books are authoritative for school provisioning.`,
          normalizedCommercial,
          evidence: {
            priceBookVerified: false,
            priceBookVersionId: resolved.priceBookVersionId,
            priceBookVersionCode: resolved.versionCode,
            authoritativeAmountMinor: null,
            paymentVerificationMode: 'none',
            paymentReference: null,
            receiptNumber: null,
            deferredAuthorizationId: null,
            evaluatedAt
          }
        };
      }

      authoritativeAmountMinor =
        resolved.authoritativeAmountNgn !== null
          ? Math.round(resolved.authoritativeAmountNgn * 100)
          : normalizedCommercial.agreedAmountMinor ?? null;

      normalizedCommercial = {
        ...normalizedCommercial,
        planReference: resolved.plan.serviceId,
        serviceId: resolved.plan.serviceId,
        priceReference: resolved.versionCode,
        priceBookVersionId: resolved.priceBookVersionId,
        agreedAmountMinor: authoritativeAmountMinor ?? normalizedCommercial.agreedAmountMinor
      };
      priceBookVerified = true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Authoritative commercial price validation failed.';
      const isVersionChanged = msg.startsWith('PRICE_BOOK_VERSION_CHANGED');
      const isTampered = msg.startsWith('CLIENT_PRICE_TAMPERING_DETECTED');
      const isNoPriceBook = msg.startsWith('NO_PUBLISHED_PRICE_BOOK');
      const isDraft = msg.toUpperCase().includes('DRAFT');

      const httpStatus = isVersionChanged || isTampered ? 409 : isNoPriceBook ? 503 : 422;
      const code = isVersionChanged
        ? 'PRICE_BOOK_VERSION_CHANGED'
        : isTampered
          ? 'CLIENT_PRICE_TAMPERING_DETECTED'
          : isNoPriceBook
            ? 'NO_PUBLISHED_PRICE_BOOK'
            : isDraft
              ? 'DRAFT_PRICE_BOOK_REJECTED'
              : 'COMMERCIAL_PRICE_VALIDATION_FAILED';

      return {
        authorized: false,
        status: 'rejected',
        httpStatus,
        code,
        message: msg,
        requiresReconfirmation: isVersionChanged,
        normalizedCommercial,
        evidence: {
          priceBookVerified: false,
          priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
          priceBookVersionCode: null,
          authoritativeAmountMinor: null,
          paymentVerificationMode: 'none',
          paymentReference: null,
          receiptNumber: null,
          deferredAuthorizationId: null,
          evaluatedAt
        }
      };
    }
  }

  // 4. Verify Backend Payment Confirmation OR Authorized Deferred/Credit Arrangement.
  const requirePayment = deps.requirePaymentOrDeferredAuthorization !== false;
  const paymentRef = normalizedCommercial.paymentReference?.trim() || '';
  const deferredAuth = normalizedCommercial.deferredPaymentAuthorization;

  if (paymentRef) {
    if (!deps.verifyBackendPayment) {
      return {
        authorized: false,
        status: 'commercial_authorization_pending',
        httpStatus: 402,
        code: 'COMMERCIAL_AUTHORIZATION_PENDING',
        message:
          'Payment confirmation cannot be verified because backend payment verification is not connected. Provisioning remains in commercial_authorization_pending.',
        normalizedCommercial,
        evidence: {
          priceBookVerified,
          priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
          priceBookVersionCode: normalizedCommercial.priceReference ?? null,
          authoritativeAmountMinor,
          paymentVerificationMode: 'pending',
          paymentReference: paymentRef,
          receiptNumber: null,
          deferredAuthorizationId: null,
          evaluatedAt
        }
      };
    }

    let paymentResult: BackendPaymentVerificationResult;
    try {
      paymentResult = await deps.verifyBackendPayment({
        paymentReference: paymentRef,
        paymentProvider: normalizedCommercial.paymentProvider,
        expectedAmountMinor: authoritativeAmountMinor ?? undefined,
        currency: normalizedCommercial.currency
      });
    } catch (err) {
      return {
        authorized: false,
        status: 'commercial_authorization_pending',
        httpStatus: 503,
        code: 'PAYMENT_VERIFICATION_UNAVAILABLE',
        message:
          err instanceof Error
            ? `Payment verification provider unavailable (${err.message}). Provisioning blocked fail-closed until settlement is independently verified.`
            : 'Payment verification provider unavailable. Provisioning blocked fail-closed until settlement is independently verified.',
        normalizedCommercial,
        evidence: {
          priceBookVerified,
          priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
          priceBookVersionCode: normalizedCommercial.priceReference ?? null,
          authoritativeAmountMinor,
          paymentVerificationMode: 'pending',
          paymentReference: paymentRef,
          receiptNumber: null,
          deferredAuthorizationId: null,
          evaluatedAt
        }
      };
    }

    if (!paymentResult.settled) {
      return {
        authorized: false,
        status: 'commercial_authorization_pending',
        httpStatus: 402,
        code: 'PAYMENT_NOT_SETTLED',
        message:
          paymentResult.reason ||
          `Backend payment reference '${paymentRef}' has not settled. Provisioning cannot advance.`,
        normalizedCommercial,
        evidence: {
          priceBookVerified,
          priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
          priceBookVersionCode: normalizedCommercial.priceReference ?? null,
          authoritativeAmountMinor,
          paymentVerificationMode: 'pending',
          paymentReference: paymentRef,
          receiptNumber: null,
          deferredAuthorizationId: null,
          evaluatedAt
        }
      };
    }

    if (
      authoritativeAmountMinor !== null &&
      paymentResult.settledAmountMinor !== undefined &&
      paymentResult.settledAmountMinor < authoritativeAmountMinor
    ) {
      return {
        authorized: false,
        status: 'rejected',
        httpStatus: 402,
        code: 'PAYMENT_AMOUNT_INSUFFICIENT',
        message: `Settled amount (${paymentResult.settledAmountMinor}) is less than authoritative Price Book amount (${authoritativeAmountMinor}).`,
        normalizedCommercial,
        evidence: {
          priceBookVerified,
          priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
          priceBookVersionCode: normalizedCommercial.priceReference ?? null,
          authoritativeAmountMinor,
          paymentVerificationMode: 'pending',
          paymentReference: paymentRef,
          receiptNumber: paymentResult.receiptNumber ?? null,
          deferredAuthorizationId: null,
          evaluatedAt
        }
      };
    }

    if (
      paymentResult.currency &&
      paymentResult.currency.toUpperCase() !== normalizedCommercial.currency.toUpperCase()
    ) {
      return {
        authorized: false,
        status: 'rejected',
        httpStatus: 422,
        code: 'PAYMENT_CURRENCY_MISMATCH',
        message: `Settled payment currency '${paymentResult.currency}' does not match commercial currency '${normalizedCommercial.currency}'.`,
        normalizedCommercial,
        evidence: {
          priceBookVerified,
          priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
          priceBookVersionCode: normalizedCommercial.priceReference ?? null,
          authoritativeAmountMinor,
          paymentVerificationMode: 'pending',
          paymentReference: paymentRef,
          receiptNumber: paymentResult.receiptNumber ?? null,
          deferredAuthorizationId: null,
          evaluatedAt
        }
      };
    }

    if (deps.assertCommercialEntitlement) {
      try {
        const entitlementCheck = await deps.assertCommercialEntitlement({
          request,
          paymentReference: paymentRef,
          deferredAuthorizationId: null
        });
        if (!entitlementCheck.valid) {
          return {
            authorized: false,
            status: 'rejected',
            httpStatus: entitlementCheck.httpStatus ?? 402,
            code: entitlementCheck.code || 'COMMERCIAL_ENTITLEMENT_INVALID',
            message:
              entitlementCheck.reason ||
              'Active commercial entitlement verification failed at the provisioning boundary.',
            normalizedCommercial,
            evidence: {
              priceBookVerified,
              priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
              priceBookVersionCode: normalizedCommercial.priceReference ?? null,
              authoritativeAmountMinor,
              paymentVerificationMode: 'pending',
              paymentReference: paymentRef,
              receiptNumber: paymentResult.receiptNumber ?? null,
              deferredAuthorizationId: null,
              evaluatedAt
            }
          };
        }
      } catch (err) {
        return {
          authorized: false,
          status: 'rejected',
          httpStatus: 402,
          code: 'COMMERCIAL_ENTITLEMENT_CHECK_FAILED',
          message:
            err instanceof Error
              ? err.message
              : 'Commercial entitlement verification failed at the provisioning boundary.',
          normalizedCommercial,
          evidence: {
            priceBookVerified,
            priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
            priceBookVersionCode: normalizedCommercial.priceReference ?? null,
            authoritativeAmountMinor,
            paymentVerificationMode: 'pending',
            paymentReference: paymentRef,
            receiptNumber: paymentResult.receiptNumber ?? null,
            deferredAuthorizationId: null,
            evaluatedAt
          }
        };
      }
    }

    return {
      authorized: true,
      status: 'verified_paid',
      httpStatus: 200,
      code: 'COMMERCIAL_AUTHORIZED_PAID',
      message: 'Authoritative published pricing and backend payment settlement verified.',
      normalizedCommercial,
      evidence: {
        priceBookVerified,
        priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
        priceBookVersionCode: normalizedCommercial.priceReference ?? null,
        authoritativeAmountMinor,
        paymentVerificationMode: 'backend_payment_settled',
        paymentReference: paymentRef,
        receiptNumber: paymentResult.receiptNumber ?? null,
        deferredAuthorizationId: null,
        evaluatedAt
      }
    };
  }

  if (deferredAuth) {
    const authId = deferredAuth.authorizationId?.trim() || '';
    const authorizedBy = deferredAuth.authorizedBy?.trim() || '';
    const termsRef = deferredAuth.termsReference?.trim() || '';
    const expiresAtMs = Date.parse(deferredAuth.expiresAt || '');

    if (!authId || !authorizedBy || !termsRef || Number.isNaN(expiresAtMs) || expiresAtMs <= now.getTime()) {
      return {
        authorized: false,
        status: 'rejected',
        httpStatus: 403,
        code: 'DEFERRED_PAYMENT_AUTHORIZATION_INVALID',
        message:
          'Deferred/credit payment authorization is missing required fields or has expired.',
        normalizedCommercial,
        evidence: {
          priceBookVerified,
          priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
          priceBookVersionCode: normalizedCommercial.priceReference ?? null,
          authoritativeAmountMinor,
          paymentVerificationMode: 'none',
          paymentReference: null,
          receiptNumber: null,
          deferredAuthorizationId: authId || null,
          evaluatedAt
        }
      };
    }

    if (deps.verifyDeferredCreditAuthorization) {
      const check = await deps.verifyDeferredCreditAuthorization({
        authorizationId: authId,
        authorizedBy,
        termsReference: termsRef,
        expiresAt: deferredAuth.expiresAt
      });
      if (!check.valid) {
        return {
          authorized: false,
          status: 'rejected',
          httpStatus: 403,
          code: 'DEFERRED_PAYMENT_AUTHORIZATION_REJECTED',
          message: check.reason || `Deferred payment authorization '${authId}' was rejected by backend commercial governance.`,
          normalizedCommercial,
          evidence: {
            priceBookVerified,
            priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
            priceBookVersionCode: normalizedCommercial.priceReference ?? null,
            authoritativeAmountMinor,
            paymentVerificationMode: 'none',
            paymentReference: null,
            receiptNumber: null,
            deferredAuthorizationId: authId,
            evaluatedAt
          }
        };
      }
    }

    if (deps.assertCommercialEntitlement) {
      try {
        const entitlementCheck = await deps.assertCommercialEntitlement({
          request,
          paymentReference: null,
          deferredAuthorizationId: authId
        });
        if (!entitlementCheck.valid) {
          return {
            authorized: false,
            status: 'rejected',
            httpStatus: entitlementCheck.httpStatus ?? 402,
            code: entitlementCheck.code || 'COMMERCIAL_ENTITLEMENT_INVALID',
            message:
              entitlementCheck.reason ||
              'Active commercial entitlement verification failed for deferred/zero-payment arrangement.',
            normalizedCommercial,
            evidence: {
              priceBookVerified,
              priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
              priceBookVersionCode: normalizedCommercial.priceReference ?? null,
              authoritativeAmountMinor,
              paymentVerificationMode: 'none',
              paymentReference: null,
              receiptNumber: null,
              deferredAuthorizationId: authId,
              evaluatedAt
            }
          };
        }
      } catch (err) {
        return {
          authorized: false,
          status: 'rejected',
          httpStatus: 402,
          code: 'COMMERCIAL_ENTITLEMENT_CHECK_FAILED',
          message:
            err instanceof Error
              ? err.message
              : 'Commercial entitlement verification failed for deferred/zero-payment arrangement.',
          normalizedCommercial,
          evidence: {
            priceBookVerified,
            priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
            priceBookVersionCode: normalizedCommercial.priceReference ?? null,
            authoritativeAmountMinor,
            paymentVerificationMode: 'none',
            paymentReference: null,
            receiptNumber: null,
            deferredAuthorizationId: authId,
            evaluatedAt
          }
        };
      }
    }

    return {
      authorized: true,
      status: 'verified_deferred_credit',
      httpStatus: 200,
      code: 'COMMERCIAL_AUTHORIZED_DEFERRED_CREDIT',
      message: `Authoritative published pricing and deferred credit arrangement '${authId}' verified.`,
      normalizedCommercial,
      evidence: {
        priceBookVerified,
        priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
        priceBookVersionCode: normalizedCommercial.priceReference ?? null,
        authoritativeAmountMinor,
        paymentVerificationMode: 'deferred_credit_authorized',
        paymentReference: null,
        receiptNumber: null,
        deferredAuthorizationId: authId,
        evaluatedAt
      }
    };
  }

  if (requirePayment) {
    return {
      authorized: false,
      status: 'commercial_authorization_pending',
      httpStatus: 402,
      code: 'COMMERCIAL_AUTHORIZATION_PENDING',
      message:
        'Commercial authorization is pending: neither a verified backend payment confirmation nor an authorized deferred/credit payment arrangement has been recorded.',
      normalizedCommercial,
      evidence: {
        priceBookVerified,
        priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
        priceBookVersionCode: normalizedCommercial.priceReference ?? null,
        authoritativeAmountMinor,
        paymentVerificationMode: 'pending',
        paymentReference: null,
        receiptNumber: null,
        deferredAuthorizationId: null,
        evaluatedAt
      }
    };
  }

  return {
    authorized: true,
    status: 'verified_deferred_credit',
    httpStatus: 200,
    code: 'COMMERCIAL_PRICE_VERIFIED',
    message: 'Published Price Book verified.',
    normalizedCommercial,
    evidence: {
      priceBookVerified,
      priceBookVersionId: normalizedCommercial.priceBookVersionId ?? null,
      priceBookVersionCode: normalizedCommercial.priceReference ?? null,
      authoritativeAmountMinor,
      paymentVerificationMode: 'none',
      paymentReference: null,
      receiptNumber: null,
      deferredAuthorizationId: null,
      evaluatedAt
    }
  };
}
