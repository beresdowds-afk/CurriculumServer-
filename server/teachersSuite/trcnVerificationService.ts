/**
 * Phase 6 — Authoritative TRCN Professional Verification Service (Route A Interim + Route B Official API).
 *
 * Official Regulator Partner API Reference:
 *   https://public.trcn.gov.ng/developers/partner-api
 *
 * Non-Negotiable Invariants:
 *  - NEVER locally auto-marks a submitted TRCN registration number as regulator-verified.
 *  - NEVER scrapes the public TRCN web register as a substitute for the authorized Partner API.
 *  - NEVER stores NIN or unnecessary sensitive personal data (minimal evidence retention only).
 *  - Route A (Interim manual official-register verification) is explicitly labelled interim
 *    with `automatedRegulatorApiVerified: false`.
 *  - Route B (Official TRCN Partner API) becomes active default ONLY when configured,
 *    authenticated, connectivity-tested, AND explicitly approved for production use.
 *  - TRCN establishes professional credentials ONLY — never authenticates a teacher or grants
 *    Teacher's Suite workspace access.
 */

import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  TeacherTrcnVerificationRecord,
  TrcnVerificationStatus
} from '../../packages/shared-types/src/teachersSuite';

export const OFFICIAL_TRCN_PARTNER_API_BASE_URL = 'https://public.trcn.gov.ng/developers/partner-api';

export type TrcnVerificationRoute = 'interim_manual_register' | 'official_trcn_partner_api';

export type TrcnPartnerApiLicenceStatus = 'active' | 'expired' | 'revoked' | 'invalid' | 'not_found' | 'inconclusive';

export interface TrcnPartnerApiConfiguration {
  readonly baseUrl: string;
  readonly partnerId: string | null;
  readonly apiKeySecretConfigured: boolean;
  readonly signingSecret: string | null;
  readonly webhookSigningSecret: string | null;
  readonly authenticated: boolean;
  readonly connectivityTested: boolean;
  readonly productionApproved: boolean;
  readonly approvedBy: string | null;
}

export interface TrcnPartnerApiSignedResponse {
  readonly correlationId: string;
  readonly registrationNumber: string;
  readonly licenceStatus: TrcnPartnerApiLicenceStatus;
  readonly qualification?: string | null;
  readonly issuingState?: string | null;
  readonly licenceExpiresAt?: string | null;
  readonly issuedAt: string;
  readonly responseSignatureHex: string;
}

export interface TrcnPartnerApiClientPort {
  lookupRegistration(input: {
    baseUrl: string;
    partnerId: string;
    registrationNumber: string;
    idempotencyKey: string;
    correlationId: string;
    requestSignatureHex: string;
  }): Promise<TrcnPartnerApiSignedResponse>;
}

export interface TrcnExtendedVerificationRecord extends TeacherTrcnVerificationRecord {
  readonly verificationRoute: TrcnVerificationRoute;
  readonly automatedRegulatorApiVerified: boolean;
  readonly interimVerificationCompleted: boolean;
  readonly correlationId: string;
  readonly licenceExpiresAt: string | null;
  readonly evidenceSha256: string;
  readonly reverificationRequired: boolean;
}

export class TrcnVerificationError extends Error {
  constructor(
    public readonly code:
      | 'TRCN_INVALID_FORMAT'
      | 'TRCN_PROHIBITED_SENSITIVE_FIELD'
      | 'TRCN_SIGNATURE_INVALID'
      | 'TRCN_API_NOT_APPROVED'
      | 'TRCN_NOT_FOUND',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'TrcnVerificationError';
  }
}

export function signTrcnPayload(secret: string, canonicalPayload: string): string {
  return createHmac('sha256', secret).update(canonicalPayload, 'utf8').digest('hex');
}

function constantTimeHexMatch(aHex: string, bHex: string): boolean {
  const a = Buffer.from(String(aHex || '').trim().toLowerCase(), 'utf8');
  const b = Buffer.from(String(bHex || '').trim().toLowerCase(), 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function normalizeTrcnNumber(raw: string): string {
  const num = String(raw || '').trim().toUpperCase();
  if (!/^[A-Z0-9/-]{5,32}$/.test(num)) {
    throw new TrcnVerificationError(
      'TRCN_INVALID_FORMAT',
      'TRCN registration number must be 5-32 alphanumeric characters (letters, digits, /, -).',
      400
    );
  }
  return num;
}

function mapPartnerStatusToVerificationStatus(status: TrcnPartnerApiLicenceStatus): TrcnVerificationStatus {
  switch (status) {
    case 'active':
      return 'verified';
    case 'expired':
      return 'expired';
    case 'revoked':
    case 'invalid':
    case 'not_found':
      return 'rejected';
    case 'inconclusive':
      return 'pending_review';
  }
}

export class TrcnAuthoritativeVerificationService {
  private readonly recordsByCsuid = new Map<string, TrcnExtendedVerificationRecord>();
  private readonly csuidByRegNum = new Map<string, string>();
  private readonly idempotencyCache = new Map<string, TrcnExtendedVerificationRecord>();

  constructor(
    private config: TrcnPartnerApiConfiguration,
    private readonly partnerClient?: TrcnPartnerApiClientPort,
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  /**
   * Determines whether Route B (Official TRCN Partner API) is genuinely operational.
   * Never activates merely because an API key string was entered.
   */
  evaluateHealthAndActiveRoute(): {
    activeRoute: TrcnVerificationRoute;
    partnerApiOperational: boolean;
    checks: {
      officialEndpointMatches: boolean;
      partnerCredentialsPresent: boolean;
      authenticated: boolean;
      connectivityTested: boolean;
      productionApproved: boolean;
      clientWired: boolean;
    };
  } {
    const checks = {
      officialEndpointMatches: this.config.baseUrl.startsWith(OFFICIAL_TRCN_PARTNER_API_BASE_URL),
      partnerCredentialsPresent: Boolean(
        this.config.partnerId?.trim() && this.config.apiKeySecretConfigured && this.config.signingSecret?.trim()
      ),
      authenticated: this.config.authenticated,
      connectivityTested: this.config.connectivityTested,
      productionApproved: Boolean(this.config.productionApproved && this.config.approvedBy?.trim()),
      clientWired: Boolean(this.partnerClient)
    };
    const partnerApiOperational = Object.values(checks).every(Boolean);
    return {
      activeRoute: partnerApiOperational ? 'official_trcn_partner_api' : 'interim_manual_register',
      partnerApiOperational,
      checks
    };
  }

  updateConfiguration(next: Partial<TrcnPartnerApiConfiguration>): void {
    this.config = { ...this.config, ...next };
  }

  /**
   * Verifies a teacher's TRCN registration using the currently authorized active route:
   *  - Route B (Official TRCN Partner API) if genuinely operational & production-approved.
   *  - Route A (Interim manual review queue) otherwise — NEVER falsifying automated verification.
   */
  async submitAndVerifyRegistration(input: {
    csuid: string;
    trcnRegistrationNumber: string;
    qualification: string;
    issuingState?: string | null;
    idempotencyKey?: string;
    /** Explicit guard against storing NIN or prohibited sensitive personal identifiers. */
    nin?: string;
  }): Promise<TrcnExtendedVerificationRecord> {
    if (input.nin && input.nin.trim().length > 0) {
      throw new TrcnVerificationError(
        'TRCN_PROHIBITED_SENSITIVE_FIELD',
        'NIN and unnecessary sensitive personal data must not be submitted to or stored in the TRCN verification registry.',
        400
      );
    }

    const regNum = normalizeTrcnNumber(input.trcnRegistrationNumber);
    const idempKey = input.idempotencyKey?.trim() || `${input.csuid}:${regNum}`;
    const cached = this.idempotencyCache.get(idempKey);
    if (cached) return { ...cached };

    const health = this.evaluateHealthAndActiveRoute();
    const correlationId = `trcn_cor_${randomUUID()}`;
    const nowIso = new Date(this.nowFn()).toISOString();

    // Route A — Immediate Interim Verification (explicitly queued for manual official-register review)
    if (health.activeRoute === 'interim_manual_register' || !this.partnerClient) {
      const evidenceSha256 = createHash('sha256')
        .update(JSON.stringify({ regNum, route: 'interim_manual_register', correlationId, submittedAt: nowIso }))
        .digest('hex');

      const record: TrcnExtendedVerificationRecord = {
        id: `trcn_${randomUUID()}`,
        csuid: input.csuid,
        trcnRegistrationNumber: regNum,
        qualification: String(input.qualification || 'B.Ed / NCE').trim(),
        issuingState: input.issuingState?.trim() || null,
        status: 'pending_review',
        verifiedAt: null,
        verifiedBy: null,
        notes:
          'Submitted via Route A (Interim Verification). Awaiting authorized manual official-register review; NOT automated regulator API verified.',
        grantsAuthentication: false,
        grantsWorkspaceAccess: false,
        verificationRoute: 'interim_manual_register',
        automatedRegulatorApiVerified: false,
        interimVerificationCompleted: false,
        correlationId,
        licenceExpiresAt: null,
        evidenceSha256,
        reverificationRequired: true
      };
      this.recordsByCsuid.set(input.csuid, record);
      this.csuidByRegNum.set(regNum, input.csuid);
      this.idempotencyCache.set(idempKey, record);
      return { ...record };
    }

    // Route B — Official TRCN Partner API
    const requestSig = signTrcnPayload(
      this.config.signingSecret!,
      `${this.config.partnerId}|${regNum}|${idempKey}|${correlationId}`
    );

    try {
      const response = await this.partnerClient.lookupRegistration({
        baseUrl: this.config.baseUrl,
        partnerId: this.config.partnerId!,
        registrationNumber: regNum,
        idempotencyKey: idempKey,
        correlationId,
        requestSignatureHex: requestSig
      });

      // Validate signed regulator response
      const expectedRespSig = signTrcnPayload(
        this.config.signingSecret!,
        `${response.correlationId}|${response.registrationNumber}|${response.licenceStatus}|${response.issuedAt}`
      );
      if (
        response.correlationId !== correlationId ||
        !constantTimeHexMatch(response.responseSignatureHex, expectedRespSig)
      ) {
        throw new TrcnVerificationError(
          'TRCN_SIGNATURE_INVALID',
          'TRCN partner API response signature or correlation ID verification failed.',
          502
        );
      }

      const mappedStatus = mapPartnerStatusToVerificationStatus(response.licenceStatus);
      const isExpiredNow =
        response.licenceExpiresAt !== undefined &&
        response.licenceExpiresAt !== null &&
        Date.parse(response.licenceExpiresAt) <= this.nowFn();
      const finalStatus: TrcnVerificationStatus =
        mappedStatus === 'verified' && isExpiredNow ? 'expired' : mappedStatus;

      const evidenceSha256 = createHash('sha256')
        .update(
          JSON.stringify({
            correlationId,
            registrationNumber: regNum,
            licenceStatus: response.licenceStatus,
            issuedAt: response.issuedAt
          })
        )
        .digest('hex');

      const record: TrcnExtendedVerificationRecord = {
        id: `trcn_${randomUUID()}`,
        csuid: input.csuid,
        trcnRegistrationNumber: regNum,
        qualification: response.qualification?.trim() || String(input.qualification || 'B.Ed / NCE').trim(),
        issuingState: response.issuingState?.trim() || input.issuingState?.trim() || null,
        status: finalStatus,
        verifiedAt: finalStatus === 'verified' ? nowIso : null,
        verifiedBy: finalStatus === 'verified' ? 'official_trcn_partner_api' : null,
        notes:
          finalStatus === 'verified'
            ? 'Verified against official TRCN Partner API (professional credential only; does not grant authentication or workspace access).'
            : `Official TRCN Partner API outcome: '${response.licenceStatus}'.`,
        grantsAuthentication: false,
        grantsWorkspaceAccess: false,
        verificationRoute: 'official_trcn_partner_api',
        automatedRegulatorApiVerified: finalStatus === 'verified',
        interimVerificationCompleted: false,
        correlationId,
        licenceExpiresAt: response.licenceExpiresAt ?? null,
        evidenceSha256,
        reverificationRequired: finalStatus !== 'verified'
      };

      this.recordsByCsuid.set(input.csuid, record);
      this.csuidByRegNum.set(regNum, input.csuid);
      this.idempotencyCache.set(idempKey, record);
      return { ...record };
    } catch (err) {
      if (err instanceof TrcnVerificationError) throw err;

      // External TRCN API unavailable -> fail safely into manual review (never falsify verified)
      const evidenceSha256 = createHash('sha256')
        .update(JSON.stringify({ correlationId, regNum, fallback: 'manual_review', at: nowIso }))
        .digest('hex');

      const fallbackRecord: TrcnExtendedVerificationRecord = {
        id: `trcn_${randomUUID()}`,
        csuid: input.csuid,
        trcnRegistrationNumber: regNum,
        qualification: String(input.qualification || 'B.Ed / NCE').trim(),
        issuingState: input.issuingState?.trim() || null,
        status: 'pending_review',
        verifiedAt: null,
        verifiedBy: null,
        notes:
          'Official TRCN Partner API temporarily unavailable; queued for manual review. Automated verification NOT claimed.',
        grantsAuthentication: false,
        grantsWorkspaceAccess: false,
        verificationRoute: 'interim_manual_register',
        automatedRegulatorApiVerified: false,
        interimVerificationCompleted: false,
        correlationId,
        licenceExpiresAt: null,
        evidenceSha256,
        reverificationRequired: true
      };
      this.recordsByCsuid.set(input.csuid, fallbackRecord);
      this.csuidByRegNum.set(regNum, input.csuid);
      return { ...fallbackRecord };
    }
  }

  /**
   * Completes Route A interim manual official-register verification by an authorized reviewer.
   * Explicitly preserves `automatedRegulatorApiVerified: false` and `verificationRoute: 'interim_manual_register'`.
   */
  recordInterimManualReviewOutcome(input: {
    csuid: string;
    reviewerId: string;
    outcome: 'approved_interim' | 'rejected';
    registerCheckReference: string;
  }): TrcnExtendedVerificationRecord {
    const existing = this.recordsByCsuid.get(input.csuid);
    if (!existing) {
      throw new TrcnVerificationError('TRCN_NOT_FOUND', 'No pending TRCN verification record found for CSUID.', 404);
    }
    const nowIso = new Date(this.nowFn()).toISOString();
    const updated: TrcnExtendedVerificationRecord = {
      ...existing,
      status: input.outcome === 'approved_interim' ? 'verified' : 'rejected',
      verifiedAt: input.outcome === 'approved_interim' ? nowIso : null,
      verifiedBy: `interim_manual_reviewer:${input.reviewerId.trim()}`,
      notes:
        input.outcome === 'approved_interim'
          ? `Route A Interim manual official-register verification completed (ref: ${input.registerCheckReference.trim()}). Not automated regulator API verified; scheduled for API reverification.`
          : `Route A Interim manual review rejected (ref: ${input.registerCheckReference.trim()}).`,
      verificationRoute: 'interim_manual_register',
      automatedRegulatorApiVerified: false,
      interimVerificationCompleted: input.outcome === 'approved_interim',
      reverificationRequired: true
    };
    this.recordsByCsuid.set(input.csuid, updated);
    return { ...updated };
  }

  /**
   * Processes signed status-change webhooks from the official TRCN Partner API (e.g. licence revoked/expired).
   */
  handlePartnerStatusWebhook(input: {
    registrationNumber: string;
    newLicenceStatus: TrcnPartnerApiLicenceStatus;
    eventTimestampIso: string;
    webhookSignatureHex: string;
  }): TrcnExtendedVerificationRecord {
    if (!this.config.webhookSigningSecret) {
      throw new TrcnVerificationError('TRCN_API_NOT_APPROVED', 'TRCN webhook signing secret is not configured.', 503);
    }
    const regNum = normalizeTrcnNumber(input.registrationNumber);
    const expectedSig = signTrcnPayload(
      this.config.webhookSigningSecret,
      `${regNum}|${input.newLicenceStatus}|${input.eventTimestampIso}`
    );
    if (!constantTimeHexMatch(input.webhookSignatureHex, expectedSig)) {
      throw new TrcnVerificationError('TRCN_SIGNATURE_INVALID', 'TRCN status webhook signature invalid.', 401);
    }
    const csuid = this.csuidByRegNum.get(regNum);
    if (!csuid || !this.recordsByCsuid.has(csuid)) {
      throw new TrcnVerificationError('TRCN_NOT_FOUND', 'Registration number not found.', 404);
    }
    const existing = this.recordsByCsuid.get(csuid)!;
    const nextStatus = mapPartnerStatusToVerificationStatus(input.newLicenceStatus);
    const updated: TrcnExtendedVerificationRecord = {
      ...existing,
      status: nextStatus,
      automatedRegulatorApiVerified: nextStatus === 'verified',
      reverificationRequired: nextStatus !== 'verified',
      notes: `Updated via signed TRCN partner status webhook: '${input.newLicenceStatus}' at ${input.eventTimestampIso}.`
    };
    this.recordsByCsuid.set(csuid, updated);
    return { ...updated };
  }

  getVerificationRecord(csuid: string): TrcnExtendedVerificationRecord | null {
    const rec = this.recordsByCsuid.get(csuid);
    return rec ? { ...rec } : null;
  }
}
