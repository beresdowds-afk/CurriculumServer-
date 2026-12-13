import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
  CorporateEntityVerificationRequest,
  CorporateEntityVerificationResult,
  ExternalVerificationProvider,
  IndividualIdentityVerificationRequest,
  IndividualIdentityVerificationResult,
  VerificationProviderHealthStatus,
  WebhookSignatureVerificationResult
} from '../../packages/shared-types/src/institutionalVerification';
import {
  areInstitutionalNamesCompatible,
  getJurisdictionVerificationConfig,
  inferNigerianCacCompanyType,
  normalizeCorporateRegistrationNumber,
  stripCacPrefix
} from './jurisdictionRegistry';
import {
  PremblyScmeCredentialManager,
  redactPremblySecrets,
  type ResolvedPremblyCredentials
} from './premblyScmeCredentials';
import { hashSensitiveIdentityNumber } from './verificationProviderContract';

/**
 * Verified Official Prembly (Identitypass) API Endpoints:
 * - Base URL: https://api.prembly.com (environment determined by API key in CS-SCME)
 * - Auth Header: X-API-Key (plus optional app-id when configured for account)
 * - CAC Advance: POST /api/v1/verification/api/cac_advance/
 * - CAC Basic:   POST /api/v1/verification/cac/
 * - NIN:         POST /api/v1/verification/nin/
 * - BVN:         POST /api/v1/verification/bvn/
 * - Doc w/ Face: POST /api/v1/verification/api/document_w_face/
 * - Face Comp:   POST /api/v1/verification/api/image_comparison/
 * - Webhook Sig: X-Prembly-Signature (HMAC-SHA256 over raw body, verified with timingSafeEqual)
 *
 * Security & Honesty Guarantees:
 * - NEVER fabricates or mocks verification success in production pathways.
 * - Fails closed when CS-SCME credentials are unconfigured.
 * - Returns explicit 'manual_verification_required' for unsupported jurisdictions or ID types.
 * - Never exposes raw API keys, webhook secrets, raw NIN/BVN, or raw biometric payloads.
 */

export const PREMBLY_VERIFIED_ENDPOINTS = {
  cacAdvance: '/api/v1/verification/api/cac_advance/',
  cacBasic: '/api/v1/verification/cac/',
  nin: '/api/v1/verification/nin/',
  bvn: '/api/v1/verification/bvn/',
  documentWithFace: '/api/v1/verification/api/document_w_face/',
  imageComparison: '/api/v1/verification/api/image_comparison/'
} as const;

export type PremblyFetchLike = (
  url: string,
  init: {
    method: 'POST' | 'GET';
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

interface PremblyHttpResponseEnvelope {
  status?: boolean;
  detail?: unknown;
  message?: unknown;
  response_code?: unknown;
  verification?: {
    status?: unknown;
    reference?: unknown;
  };
  data?: Record<string, unknown>;
  nin_data?: Record<string, unknown>;
  bvn_data?: Record<string, unknown>;
  face_data?: Record<string, unknown>;
  widget_info?: Record<string, unknown>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractNonEmptyString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function extractProviderReference(envelope: PremblyHttpResponseEnvelope): string | null {
  if (isPlainRecord(envelope.verification)) {
    const verificationRef = extractNonEmptyString(envelope.verification.reference);
    if (verificationRef) {
      return verificationRef;
    }
  }
  if (isPlainRecord(envelope.data)) {
    const dataRef = extractNonEmptyString(envelope.data.reference);
    if (dataRef) {
      return dataRef;
    }
  }
  return null;
}

function extractVerificationStatus(envelope: PremblyHttpResponseEnvelope): string | null {
  if (!isPlainRecord(envelope.verification)) {
    return null;
  }
  const raw = extractNonEmptyString(envelope.verification.status);
  return raw ? raw.toUpperCase() : null;
}

export class PremblyVerificationAdapter implements ExternalVerificationProvider {
  readonly providerName = 'prembly';
  private readonly credentialsManager: PremblyScmeCredentialManager;
  private readonly fetchImpl: PremblyFetchLike;
  private readonly timeoutMs: number;
  private readonly liveVerifiedFlag: boolean;

  constructor(options: {
    credentialsManager: PremblyScmeCredentialManager;
    fetchImpl?: PremblyFetchLike;
    timeoutMs?: number;
    liveVerifiedFlag?: boolean;
  }) {
    this.credentialsManager = options.credentialsManager;
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as PremblyFetchLike);
    this.timeoutMs = options.timeoutMs ?? Number(process.env.PREMBLY_API_TIMEOUT_MS || 15000);
    this.liveVerifiedFlag =
      options.liveVerifiedFlag ?? process.env.PREMBLY_LIVE_VERIFIED === 'true';
  }

  async getHealthStatus(): Promise<VerificationProviderHealthStatus> {
    const creds = await this.credentialsManager.resolveCredentials();
    const envLower = creds.environment.toLowerCase() as 'development' | 'staging' | 'production';
    return {
      provider: this.providerName,
      configured: creds.configured,
      liveVerified: creds.configured && this.liveVerifiedFlag,
      environment: envLower,
      baseUrl: creds.baseUrl,
      credentialSource: creds.credentialSource,
      webhookSecretConfigured: Boolean(creds.webhookSecret),
      supportedCapabilities: [
        'ng_cac_advance',
        'ng_cac_basic',
        'ng_nin',
        'ng_bvn',
        'document_with_face',
        'image_comparison',
        'webhook_hmac_sha256'
      ],
      detail: creds.configured
        ? this.liveVerifiedFlag
          ? 'Prembly credentials resolved via CS-SCME and live verification has been confirmed.'
          : 'Prembly credentials resolved via CS-SCME; live verification against Prembly sandbox/production has not yet been confirmed.'
        : 'Prembly API credentials are not configured in CS-SCME. Live verification is unavailable.'
    };
  }

  async verifyCorporateEntity(
    request: CorporateEntityVerificationRequest
  ): Promise<CorporateEntityVerificationResult> {
    const nowIso = new Date().toISOString();
    const jurisdiction = getJurisdictionVerificationConfig(request.jurisdictionCode);
    const method = request.useAdvanceLookup === false ? 'prembly_cac_basic' : 'prembly_cac_advance';

    if (!jurisdiction.automatedCorporateProviderSupported || jurisdiction.jurisdictionCode !== 'NG') {
      return {
        provider: this.providerName,
        method: 'manual_compliance_review',
        outcome: 'manual_verification_required',
        verified: false,
        providerReference: null,
        matchedLegalName: null,
        matchedRegistrationNumber: null,
        registryEntityStatus: null,
        registeredAddress: null,
        nameMatched: false,
        registrationNumberMatched: false,
        mismatchReasons: [`AUTOMATED_CORPORATE_LOOKUP_NOT_SUPPORTED_FOR_${jurisdiction.jurisdictionCode}`],
        providerEventTimestamp: nowIso,
        rawStatusCode: null,
        message: `Automated Prembly corporate verification is only supported for Nigeria (CAC). Route ${jurisdiction.countryName} entities to controlled manual compliance verification.`
      };
    }

    const normalizedReg = normalizeCorporateRegistrationNumber(request.registrationNumber);
    const digitsOnly = stripCacPrefix(normalizedReg);
    if (!digitsOnly || digitsOnly.length < 4) {
      return {
        provider: this.providerName,
        method,
        outcome: 'failed',
        verified: false,
        providerReference: null,
        matchedLegalName: null,
        matchedRegistrationNumber: null,
        registryEntityStatus: null,
        registeredAddress: null,
        nameMatched: false,
        registrationNumberMatched: false,
        mismatchReasons: ['INVALID_CAC_REGISTRATION_NUMBER_FORMAT'],
        providerEventTimestamp: nowIso,
        rawStatusCode: null,
        message: 'Provided CAC registration number format is invalid.'
      };
    }

    const creds = await this.credentialsManager.resolveCredentials(request.correlationId);
    if (!creds.configured || !creds.apiKey) {
      return {
        provider: this.providerName,
        method,
        outcome: 'provider_not_configured',
        verified: false,
        providerReference: null,
        matchedLegalName: null,
        matchedRegistrationNumber: null,
        registryEntityStatus: null,
        registeredAddress: null,
        nameMatched: false,
        registrationNumberMatched: false,
        mismatchReasons: ['PREMBLY_NOT_CONFIGURED'],
        providerEventTimestamp: nowIso,
        rawStatusCode: null,
        message: 'Prembly API key is not configured in CS-SCME. Cannot execute automated CAC verification.'
      };
    }

    const companyType = inferNigerianCacCompanyType(normalizedReg, undefined, request.companyType);
    const endpoint =
      method === 'prembly_cac_basic'
        ? PREMBLY_VERIFIED_ENDPOINTS.cacBasic
        : PREMBLY_VERIFIED_ENDPOINTS.cacAdvance;

    const payload =
      method === 'prembly_cac_basic'
        ? {
            rc_number: digitsOnly,
            company_name: request.expectedLegalName.trim(),
            company_type: companyType,
            service_type: 'cac'
          }
        : {
            rc_number: digitsOnly,
            company_type: companyType
          };

    const httpResult = await this.postPrembly(creds, endpoint, payload);
    if (!httpResult.transportOk) {
      return {
        provider: this.providerName,
        method,
        outcome: 'failed',
        verified: false,
        providerReference: null,
        matchedLegalName: null,
        matchedRegistrationNumber: null,
        registryEntityStatus: null,
        registeredAddress: null,
        nameMatched: false,
        registrationNumberMatched: false,
        mismatchReasons: ['PROVIDER_TRANSPORT_ERROR'],
        providerEventTimestamp: nowIso,
        rawStatusCode: httpResult.statusCode ? String(httpResult.statusCode) : null,
        message: redactPremblySecrets(httpResult.errorMessage || 'Prembly CAC verification request failed.', [
          creds.apiKey,
          creds.webhookSecret
        ])
      };
    }

    const envelope = httpResult.body;
    if (!envelope || !isPlainRecord(envelope)) {
      return {
        provider: this.providerName,
        method,
        outcome: 'failed',
        verified: false,
        providerReference: null,
        matchedLegalName: null,
        matchedRegistrationNumber: null,
        registryEntityStatus: null,
        registeredAddress: null,
        nameMatched: false,
        registrationNumberMatched: false,
        mismatchReasons: ['PROVIDER_RESPONSE_MALFORMED'],
        providerEventTimestamp: nowIso,
        rawStatusCode: httpResult.statusCode ? String(httpResult.statusCode) : null,
        message: 'Prembly CAC verification returned an empty or malformed response.'
      };
    }

    const providerReference: string | null = extractProviderReference(envelope);
    const responseCode = extractNonEmptyString(envelope.response_code);
    const verificationStatus = extractVerificationStatus(envelope);

    if (verificationStatus === 'PENDING' || verificationStatus === 'IN_PROGRESS') {
      return {
        provider: this.providerName,
        method,
        outcome: 'pending',
        verified: false,
        providerReference,
        matchedLegalName: null,
        matchedRegistrationNumber: null,
        registryEntityStatus: null,
        registeredAddress: null,
        nameMatched: false,
        registrationNumberMatched: false,
        mismatchReasons: [],
        providerEventTimestamp: nowIso,
        rawStatusCode: responseCode,
        message: 'Prembly CAC verification is still pending provider completion.'
      };
    }

    if (responseCode === '01' || envelope.status === false) {
      const detail =
        extractNonEmptyString(envelope.detail) ??
        extractNonEmptyString(envelope.message) ??
        'Entity record not found in CAC registry.';
      const notFound = /not\s+found|no\s+record|does\s+not\s+exist/i.test(detail) || responseCode === '01';
      return {
        provider: this.providerName,
        method,
        outcome: notFound ? 'not_found' : 'failed',
        verified: false,
        providerReference,
        matchedLegalName: null,
        matchedRegistrationNumber: null,
        registryEntityStatus: null,
        registeredAddress: null,
        nameMatched: false,
        registrationNumberMatched: false,
        mismatchReasons: [notFound ? 'CAC_ENTITY_NOT_FOUND' : 'CAC_VERIFICATION_FAILED'],
        providerEventTimestamp: nowIso,
        rawStatusCode: responseCode,
        message: redactPremblySecrets(detail, [creds.apiKey, creds.webhookSecret])
      };
    }

    const data = isPlainRecord(envelope.data) ? envelope.data : null;
    if (!data) {
      return {
        provider: this.providerName,
        method,
        outcome: 'failed',
        verified: false,
        providerReference,
        matchedLegalName: null,
        matchedRegistrationNumber: null,
        registryEntityStatus: null,
        registeredAddress: null,
        nameMatched: false,
        registrationNumberMatched: false,
        mismatchReasons: ['CAC_PROVIDER_DATA_MISSING'],
        providerEventTimestamp: nowIso,
        rawStatusCode: responseCode,
        message: 'Prembly CAC verification response omitted required entity data.'
      };
    }

    const returnedName =
      extractNonEmptyString(data.company_name) ??
      extractNonEmptyString(data.approved_name) ??
      extractNonEmptyString(data.name) ??
      extractNonEmptyString(data.entity_name) ??
      '';
    const returnedRegRaw =
      extractNonEmptyString(data.rc_number) ??
      extractNonEmptyString(data.registration_number) ??
      extractNonEmptyString(data.bn_number) ??
      extractNonEmptyString(data.it_number) ??
      '';
    const returnedStatus =
      extractNonEmptyString(data.status) ?? extractNonEmptyString(data.company_status);
    const returnedAddress =
      extractNonEmptyString(data.address) ??
      extractNonEmptyString(data.head_office_address) ??
      extractNonEmptyString(data.branch_address);

    const returnedDigits = stripCacPrefix(returnedRegRaw);
    const registrationNumberMatched = Boolean(returnedDigits && returnedDigits === digitsOnly);
    const nameMatched = Boolean(
      returnedName && areInstitutionalNamesCompatible(request.expectedLegalName, returnedName)
    );
    const entityActive =
      returnedStatus !== null &&
      !/dissolved|struck\s*off|inactive|revoked|cancelled/i.test(returnedStatus);

    const mismatchReasons: string[] = [];
    if (!registrationNumberMatched) mismatchReasons.push('CAC_REGISTRATION_NUMBER_MISMATCH');
    if (!nameMatched) mismatchReasons.push('CAC_LEGAL_NAME_MISMATCH');
    if (returnedStatus === null) {
      mismatchReasons.push('CAC_ENTITY_STATUS_MISSING');
    } else if (!entityActive) {
      mismatchReasons.push(`CAC_ENTITY_STATUS_${returnedStatus.toUpperCase().replace(/\s+/g, '_')}`);
    }

    const providerSuccess =
      envelope.status === true &&
      (responseCode === '00' || responseCode === null) &&
      verificationStatus !== 'FAILED';
    const verified = providerSuccess && registrationNumberMatched && nameMatched && entityActive;

    return {
      provider: this.providerName,
      method,
      outcome: verified ? 'verified' : mismatchReasons.length > 0 ? 'mismatch' : 'failed',
      verified,
      providerReference,
      matchedLegalName: returnedName || null,
      matchedRegistrationNumber: returnedRegRaw || null,
      registryEntityStatus: returnedStatus,
      registeredAddress: returnedAddress,
      nameMatched,
      registrationNumberMatched,
      mismatchReasons,
      providerEventTimestamp: nowIso,
      rawStatusCode: responseCode,
      message: verified
        ? 'CAC corporate entity verified via Prembly.'
        : `CAC verification did not pass: ${mismatchReasons.join(', ') || 'provider returned unsuccessful status'}.`
    };
  }

  async verifyIndividualIdentity(
    request: IndividualIdentityVerificationRequest
  ): Promise<IndividualIdentityVerificationResult> {
    const nowIso = new Date().toISOString();
    const jurisdiction = getJurisdictionVerificationConfig(request.jurisdictionCode);

    const supportedMethodMap: Partial<
      Record<
        IndividualIdentityVerificationRequest['idType'],
        {
          endpoint: string;
          method: IndividualIdentityVerificationResult['method'];
        }
      >
    > = {
      nin: { endpoint: PREMBLY_VERIFIED_ENDPOINTS.nin, method: 'prembly_nin' },
      bvn: { endpoint: PREMBLY_VERIFIED_ENDPOINTS.bvn, method: 'prembly_bvn' },
      document_w_face: {
        endpoint: PREMBLY_VERIFIED_ENDPOINTS.documentWithFace,
        method: 'prembly_document_w_face'
      },
      image_comparison: {
        endpoint: PREMBLY_VERIFIED_ENDPOINTS.imageComparison,
        method: 'prembly_image_comparison'
      }
    };

    const routeSpec = supportedMethodMap[request.idType];
    if (
      !routeSpec ||
      ((request.idType === 'nin' || request.idType === 'bvn') && jurisdiction.jurisdictionCode !== 'NG')
    ) {
      return {
        provider: this.providerName,
        method: 'manual_compliance_review',
        outcome: 'manual_verification_required',
        verified: false,
        providerReference: null,
        nameMatched: false,
        minimizedIdentityDigest: request.idNumber
          ? hashSensitiveIdentityNumber(jurisdiction.jurisdictionCode, request.idType, request.idNumber)
          : null,
        providerEventTimestamp: nowIso,
        rawStatusCode: null,
        message: `Automated Prembly verification for '${request.idType}' in jurisdiction '${jurisdiction.jurisdictionCode}' is not configured; manual compliance review is required.`
      };
    }

    const minimizedDigest = request.idNumber
      ? hashSensitiveIdentityNumber(jurisdiction.jurisdictionCode, request.idType, request.idNumber)
      : null;

    const creds = await this.credentialsManager.resolveCredentials(request.correlationId);
    if (!creds.configured || !creds.apiKey) {
      return {
        provider: this.providerName,
        method: routeSpec.method,
        outcome: 'provider_not_configured',
        verified: false,
        providerReference: null,
        nameMatched: false,
        minimizedIdentityDigest: minimizedDigest,
        providerEventTimestamp: nowIso,
        rawStatusCode: null,
        message: 'Prembly API key is not configured in CS-SCME. Individual KYC cannot execute until configured.'
      };
    }

    let bodyPayload: Record<string, unknown>;
    if (request.idType === 'nin' || request.idType === 'bvn') {
      const digits = (request.idNumber || '').trim().replace(/\s+/g, '');
      if (!/^\d{11}$/.test(digits)) {
        return {
          provider: this.providerName,
          method: routeSpec.method,
          outcome: 'failed',
          verified: false,
          providerReference: null,
          nameMatched: false,
          minimizedIdentityDigest: minimizedDigest,
          providerEventTimestamp: nowIso,
          rawStatusCode: null,
          message: `Provided ${request.idType.toUpperCase()} must be an 11-digit numeric identifier.`
        };
      }
      bodyPayload = { number: digits };
    } else if (request.idType === 'document_w_face') {
      if (!request.documentImageBase64 || !request.selfieImageBase64) {
        return {
          provider: this.providerName,
          method: routeSpec.method,
          outcome: 'failed',
          verified: false,
          providerReference: null,
          nameMatched: false,
          minimizedIdentityDigest: minimizedDigest,
          providerEventTimestamp: nowIso,
          rawStatusCode: null,
          message: 'Document image and selfie image are required for document-with-face verification.'
        };
      }
      bodyPayload = {
        doc_image: request.documentImageBase64,
        selfie_image: request.selfieImageBase64,
        doc_country: jurisdiction.jurisdictionCode
      };
    } else {
      if (!request.documentImageBase64 || !request.selfieImageBase64) {
        return {
          provider: this.providerName,
          method: routeSpec.method,
          outcome: 'failed',
          verified: false,
          providerReference: null,
          nameMatched: false,
          minimizedIdentityDigest: minimizedDigest,
          providerEventTimestamp: nowIso,
          rawStatusCode: null,
          message: 'Two face images are required for Prembly face comparison.'
        };
      }
      bodyPayload = {
        image_one: request.documentImageBase64,
        image_two: request.selfieImageBase64
      };
    }

    const httpResult = await this.postPrembly(creds, routeSpec.endpoint, bodyPayload);
    if (!httpResult.transportOk) {
      return {
        provider: this.providerName,
        method: routeSpec.method,
        outcome: 'failed',
        verified: false,
        providerReference: null,
        nameMatched: false,
        minimizedIdentityDigest: minimizedDigest,
        providerEventTimestamp: nowIso,
        rawStatusCode: httpResult.statusCode ? String(httpResult.statusCode) : null,
        message: redactPremblySecrets(httpResult.errorMessage || 'Prembly individual verification request failed.', [
          creds.apiKey,
          creds.webhookSecret,
          request.idNumber
        ])
      };
    }

    const envelope = httpResult.body;
    if (!envelope || !isPlainRecord(envelope)) {
      return {
        provider: this.providerName,
        method: routeSpec.method,
        outcome: 'failed',
        verified: false,
        providerReference: null,
        nameMatched: false,
        minimizedIdentityDigest: minimizedDigest,
        providerEventTimestamp: nowIso,
        rawStatusCode: httpResult.statusCode ? String(httpResult.statusCode) : null,
        message: 'Prembly individual verification returned an empty or malformed response.'
      };
    }

    const providerReference: string | null = extractProviderReference(envelope);
    const responseCode = extractNonEmptyString(envelope.response_code);
    const verificationStatus = extractVerificationStatus(envelope);

    if (verificationStatus === 'PENDING' || verificationStatus === 'IN_PROGRESS') {
      return {
        provider: this.providerName,
        method: routeSpec.method,
        outcome: 'pending',
        verified: false,
        providerReference,
        nameMatched: false,
        minimizedIdentityDigest: minimizedDigest,
        providerEventTimestamp: nowIso,
        rawStatusCode: responseCode,
        message: 'Prembly individual identity verification is still pending provider completion.'
      };
    }

    const providerSuccess =
      envelope.status === true && responseCode === '00' && verificationStatus !== 'FAILED';

    if (!providerSuccess) {
      const detail =
        extractNonEmptyString(envelope.detail) ??
        extractNonEmptyString(envelope.message) ??
        'Prembly individual identity verification did not succeed.';
      return {
        provider: this.providerName,
        method: routeSpec.method,
        outcome: responseCode === '01' ? 'not_found' : 'failed',
        verified: false,
        providerReference,
        nameMatched: false,
        minimizedIdentityDigest: minimizedDigest,
        providerEventTimestamp: nowIso,
        rawStatusCode: responseCode,
        message: redactPremblySecrets(detail, [creds.apiKey, creds.webhookSecret, request.idNumber])
      };
    }

    // Extract name for comparison without retaining raw biometric or ID payload
    const record = isPlainRecord(envelope.nin_data)
      ? envelope.nin_data
      : isPlainRecord(envelope.bvn_data)
        ? envelope.bvn_data
        : isPlainRecord(envelope.data)
          ? envelope.data
          : null;

    const returnedNameParts = record
      ? [
          extractNonEmptyString(record.firstname) ??
            extractNonEmptyString(record.first_name) ??
            extractNonEmptyString(record.firstName),
          extractNonEmptyString(record.middlename) ??
            extractNonEmptyString(record.middle_name) ??
            extractNonEmptyString(record.middleName),
          extractNonEmptyString(record.surname) ??
            extractNonEmptyString(record.last_name) ??
            extractNonEmptyString(record.lastName)
        ].filter((part): part is string => part !== null)
      : [];
    const returnedFullName =
      returnedNameParts.length > 0
        ? returnedNameParts.join(' ')
        : record
          ? (extractNonEmptyString(record.full_name) ?? extractNonEmptyString(record.fullName) ?? '')
          : '';

    let nameMatched = true;
    if (request.idType === 'nin' || request.idType === 'bvn') {
      nameMatched = Boolean(
        record && checkPersonNameCompatibility(request.expectedFullName, returnedFullName)
      );
    }

    const faceVerified =
      request.idType === 'image_comparison' || request.idType === 'document_w_face'
        ? isPlainRecord(envelope.face_data) &&
          envelope.face_data.status === true &&
          verificationStatus !== 'FAILED'
        : true;

    const verified = providerSuccess && nameMatched && faceVerified;

    return {
      provider: this.providerName,
      method: routeSpec.method,
      outcome: verified ? 'verified' : 'mismatch',
      verified,
      providerReference,
      nameMatched,
      minimizedIdentityDigest: minimizedDigest,
      providerEventTimestamp: nowIso,
      rawStatusCode: responseCode,
      message: verified
        ? 'Individual identity verified via Prembly.'
        : 'Prembly returned a record, but representative identity details did not match.'
    };
  }

  /**
   * Verifies Prembly webhook HMAC signature (`X-Prembly-Signature`) over raw request body
   * using constant-time comparison (`crypto.timingSafeEqual`).
   */
  async verifyWebhookSignature(
    rawBody: string | Buffer,
    signatureHeader: string | undefined
  ): Promise<WebhookSignatureVerificationResult> {
    if (!signatureHeader || !signatureHeader.trim()) {
      return { valid: false, reason: 'MISSING_PREMBLY_SIGNATURE_HEADER' };
    }
    const creds = await this.credentialsManager.resolveCredentials();
    if (!creds.webhookSecret) {
      return { valid: false, reason: 'PREMBLY_WEBHOOK_SECRET_NOT_CONFIGURED' };
    }

    const payloadBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
    const cleanedSig = signatureHeader.trim().replace(/^sha256=/i, '');
    const expectedHex = createHmac('sha256', creds.webhookSecret).update(payloadBuffer).digest('hex');

    const providedBuf = Buffer.from(cleanedSig, 'utf8');
    const expectedBuf = Buffer.from(expectedHex, 'utf8');
    if (providedBuf.length !== expectedBuf.length) {
      return { valid: false, reason: 'INVALID_PREMBLY_WEBHOOK_SIGNATURE' };
    }

    const matches = timingSafeEqual(providedBuf, expectedBuf);
    return matches
      ? { valid: true }
      : { valid: false, reason: 'INVALID_PREMBLY_WEBHOOK_SIGNATURE' };
  }

  private async postPrembly(
    creds: ResolvedPremblyCredentials,
    endpointPath: string,
    body: Record<string, unknown>
  ): Promise<{
    transportOk: boolean;
    statusCode?: number;
    body?: PremblyHttpResponseEnvelope;
    errorMessage?: string;
  }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-API-Key': creds.apiKey || ''
      };
      if (creds.appId) {
        headers['app-id'] = creds.appId;
      }

      const response = await this.fetchImpl(`${creds.baseUrl}${endpointPath}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const text = await response.text();
      const trimmedText = text.trim();
      if (!trimmedText) {
        return {
          transportOk: false,
          statusCode: response.status,
          errorMessage: response.ok
            ? 'Prembly API returned an empty response body.'
            : `Prembly API returned HTTP ${response.status}.`
        };
      }
      let rawParsed: unknown;
      try {
        rawParsed = JSON.parse(trimmedText);
      } catch {
        return {
          transportOk: false,
          statusCode: response.status,
          errorMessage: response.ok
            ? 'Prembly API returned a malformed non-JSON response.'
            : `Prembly API returned HTTP ${response.status}.`
        };
      }
      if (!isPlainRecord(rawParsed)) {
        return {
          transportOk: false,
          statusCode: response.status,
          errorMessage: 'Prembly API returned an unexpected non-object JSON payload.'
        };
      }
      return {
        transportOk: true,
        statusCode: response.status,
        body: rawParsed as PremblyHttpResponseEnvelope
      };
    } catch (error) {
      return {
        transportOk: false,
        errorMessage: error instanceof Error ? error.message : 'Prembly transport error'
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

function checkPersonNameCompatibility(expectedFullName: string, returnedFullName: string): boolean {
  const norm = (s: string) =>
    s
      .trim()
      .toUpperCase()
      .replace(/[^A-Z\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 2);
  const expectedTokens = norm(expectedFullName);
  const returnedTokens = new Set(norm(returnedFullName));
  if (expectedTokens.length === 0 || returnedTokens.size === 0) return false;
  const matched = expectedTokens.filter(t => returnedTokens.has(t)).length;
  // Require at least first + last name (minimum 2 matching tokens when 2+ provided)
  const required = Math.min(2, expectedTokens.length);
  return matched >= required;
}
