/**
 * Authoritative TRCN Professional Credential Verification Service
 * (Route A Interim Manual Register + Route B Official TRCN Public & Inter-Agency Partner APIs).
 *
 * Official TRCN API Surfaces (verified against trcn.gov.ng documentation):
 *  - Public Teacher Licence Verification API:
 *      POST https://api.trcn.gov.ng/teacher/verify-license
 *      Body: { "searchTerm": "<TRCN registration number>" } (NEVER send NIN/email/phone)
 *  - Official Inter-Agency Partner API:
 *      Base: https://api.trcn.gov.ng/v1/inter-agency
 *      Health: GET /health
 *      JWKS:   GET /.well-known/jwks.json
 *      Auth:   mTLS client cert / Authorization: Bearer <key> / x-trcn-api-key: <key>
 *      Signed Envelope: RS256 JWS verified cryptographically via JWKS
 *      Webhooks: HMAC-SHA256 using `whsec_...` partner signing secret
 *
 * Non-Negotiable Invariants:
 *  - NEVER locally auto-marks a submitted TRCN registration number as regulator-verified.
 *  - NEVER scrapes the public TRCN web register as a substitute for official APIs.
 *  - NEVER collects, forwards, or stores NIN or unnecessary sensitive personal identifiers.
 *  - Route A (Interim manual official-register verification) is explicitly labelled interim
 *    with `automatedRegulatorApiVerified: false`, `partnerAttestationSigned: false`.
 *  - Route B Partner API becomes active ONLY when configured with official endpoints,
 *    credentials, auth, health check, JWKS validation, AND explicit production approval.
 *  - TRCN establishes professional credentials ONLY — never authenticates a teacher,
 *    never grants Teacher's Suite workspace access, and never bypasses subscription controls.
 */

import {
  createHash,
  createHmac,
  createPublicKey,
  randomUUID,
  timingSafeEqual,
  verify as cryptoVerify,
  type JsonWebKey
} from 'node:crypto';
import type {
  TeacherTrcnVerificationRecord,
  TrcnVerificationRoute,
  TrcnVerificationStatus
} from '../../packages/shared-types/src/teachersSuite';
import {
  InMemoryTrcnDurableRepository,
  TrcnPersistenceConflictError,
  type DurableTrcnVerificationRow,
  type TrcnDurableRepository
} from './trcnDurableRepository';

export type { TrcnVerificationRoute };

export const OFFICIAL_TRCN_API_HOST = 'api.trcn.gov.ng';
export const OFFICIAL_TRCN_PUBLIC_API_BASE_URL = 'https://api.trcn.gov.ng';
export const OFFICIAL_TRCN_PUBLIC_VERIFY_PATH = '/teacher/verify-license';
export const OFFICIAL_TRCN_PARTNER_API_BASE_URL = 'https://api.trcn.gov.ng/v1/inter-agency';
export const OFFICIAL_TRCN_PARTNER_HEALTH_PATH = '/health';
export const OFFICIAL_TRCN_PARTNER_JWKS_URL =
  'https://api.trcn.gov.ng/v1/inter-agency/.well-known/jwks.json';

export const DEFAULT_TRCN_WEBHOOK_MAX_SKEW_MS = 5 * 60 * 1000; // 5 minutes

export type TrcnPartnerApiLicenceStatus =
  | 'active'
  | 'expired'
  | 'revoked'
  | 'invalid'
  | 'not_found'
  | 'inconclusive';

export interface TrcnJwksKey extends JsonWebKey {
  readonly kty: 'RSA';
  readonly kid: string;
  readonly alg?: string;
  readonly use?: string;
  readonly n: string;
  readonly e: string;
}

export interface TrcnJwksDocument {
  readonly keys: readonly TrcnJwksKey[];
}

export interface TrcnPartnerApiConfiguration {
  /** Official Inter-Agency Partner API base URL (must be https://api.trcn.gov.ng/v1/inter-agency). */
  readonly baseUrl: string;
  /** Official Partner JWKS URL (defaults to https://api.trcn.gov.ng/v1/inter-agency/.well-known/jwks.json). */
  readonly jwksUrl?: string | null;
  /** Optional static JWKS snapshot (primarily for offline/unit cryptographic verification or pinned cache). */
  readonly staticJwks?: TrcnJwksDocument | null;
  readonly expectedIssuer?: string | null;
  readonly expectedAudience?: string | null;
  readonly partnerId: string | null;
  readonly apiKeySecretConfigured: boolean;
  /** Optional runtime API key value resolved from Secret Manager / env (never logged or serialized). */
  readonly apiKey?: string | null;
  /** Optional mTLS client certificate configured flag (preferred auth when provisioned by TRCN). */
  readonly mtlsConfigured?: boolean;
  /** Webhook signing secret (`whsec_...`) resolved from Secret Manager / env. */
  readonly webhookSigningSecret: string | null;
  readonly authenticated: boolean;
  readonly connectivityTested: boolean;
  readonly productionApproved: boolean;
  readonly approvedBy: string | null;
  /** Distinct Surface A policy: Official TRCN Public Licence Verification API. */
  readonly publicApiEnabled?: boolean;
  readonly publicApiBaseUrl?: string | null;
  readonly publicApiConnectivityTested?: boolean;
  /** Configurable partner verification path once confirmed during official TRCN partner onboarding. */
  readonly partnerVerifyPath?: string | null;
  /** Optional webhook timestamp replay window in ms (default 300000ms). */
  readonly webhookMaxSkewMs?: number;
}

export interface TrcnPublicApiVerifyResponse {
  readonly found: boolean;
  readonly name?: string | null;
  readonly status?: string | null;
  readonly state?: string | null;
  readonly qualification?: string | null;
  readonly certificate?: {
    readonly status?: string | null;
    readonly regNo?: string | null;
    readonly issueDate?: string | null;
  } | null;
  readonly license?: {
    readonly status?: 'VALID' | 'EXPIRED' | 'NOT_FOUND' | string | null;
    readonly issueDate?: string | null;
    readonly expiryDate?: string | null;
    readonly daysRemaining?: number | null;
  } | null;
  readonly verifiedAt?: string | null;
}

export interface TrcnPublicApiClientPort {
  verifyLicense(input: {
    baseUrl: string;
    registrationNumber: string;
    correlationId: string;
    timeoutMs?: number;
  }): Promise<TrcnPublicApiVerifyResponse>;
  healthCheck?(baseUrl: string): Promise<boolean>;
}

export interface TrcnPartnerJwsClaims {
  readonly iss: string;
  readonly aud: string | readonly string[];
  readonly iat: number;
  readonly exp: number;
  readonly jti?: string;
  readonly correlationId: string;
  readonly registrationNumber: string;
  readonly licenceStatus: TrcnPartnerApiLicenceStatus;
  readonly teacherName?: string | null;
  readonly qualification?: string | null;
  readonly issuingState?: string | null;
  readonly licenceExpiresAt?: string | null;
  readonly issuedAt: string;
}

export interface TrcnPartnerApiSignedEnvelope {
  /** Compact RS256 JWS (`header.payload.signature`) signed by TRCN Inter-Agency JWKS key. */
  readonly jws: string;
}

export interface TrcnPartnerApiClientPort {
  lookupRegistration(input: {
    baseUrl: string;
    verifyPath: string;
    partnerId: string;
    registrationNumber: string;
    idempotencyKey: string;
    correlationId: string;
  }): Promise<TrcnPartnerApiSignedEnvelope>;
  fetchJwks?(jwksUrl: string): Promise<TrcnJwksDocument>;
  healthCheck?(baseUrl: string): Promise<boolean>;
}

export interface TrcnExtendedVerificationRecord extends TeacherTrcnVerificationRecord {
  readonly verificationRoute: TrcnVerificationRoute;
  readonly automatedRegulatorApiVerified: boolean;
  readonly interimVerificationCompleted: boolean;
  readonly partnerAttestationSigned: boolean;
  readonly correlationId: string;
  readonly licenceExpiresAt: string | null;
  readonly evidenceSha256: string;
  readonly reverificationRequired: boolean;
  readonly temporarilyUnavailable: boolean;
  readonly reviewerActorId?: string | null;
  readonly registerCheckReference?: string | null;
  readonly version?: number;
}

export interface TrcnRouteHealthEvaluation {
  readonly activeRoute: TrcnVerificationRoute;
  readonly partnerApiOperational: boolean;
  readonly publicApiOperational: boolean;
  readonly checks: {
    readonly officialEndpointMatches: boolean;
    readonly jwksEndpointValid: boolean;
    readonly partnerCredentialsPresent: boolean;
    readonly authenticated: boolean;
    readonly connectivityTested: boolean;
    readonly cryptoValidationConfigured: boolean;
    readonly productionApproved: boolean;
    readonly clientWired: boolean;
  };
  readonly publicChecks: {
    readonly publicApiEnabled: boolean;
    readonly officialPublicEndpointMatches: boolean;
    readonly publicConnectivityTested: boolean;
    readonly publicClientWired: boolean;
  };
}

export interface TrcnWebhookProcessingResult {
  readonly duplicate: boolean;
  readonly outcomeStatus: 'applied' | 'ignored_stale' | 'rejected_not_found';
  readonly record: TrcnExtendedVerificationRecord | null;
}

export class TrcnVerificationError extends Error {
  constructor(
    public readonly code:
      | 'TRCN_INVALID_FORMAT'
      | 'TRCN_PROHIBITED_SENSITIVE_FIELD'
      | 'TRCN_SIGNATURE_INVALID'
      | 'TRCN_WEBHOOK_TIMESTAMP_EXPIRED'
      | 'TRCN_API_NOT_APPROVED'
      | 'TRCN_SELF_APPROVAL_PROHIBITED'
      | 'TRCN_INVALID_STATE_TRANSITION'
      | 'TRCN_INVALID_REVIEWER_INPUT'
      | 'TRCN_ENDPOINT_NOT_ALLOWLISTED'
      | 'TRCN_PERSISTENCE_UNAVAILABLE'
      | 'TRCN_NOT_FOUND',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'TrcnVerificationError';
  }
}

/**
 * Strict SSRF allowlist guard: outbound TRCN requests may ONLY target `https://api.trcn.gov.ng`.
 */
export function assertOfficialTrcnUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TrcnVerificationError(
      'TRCN_ENDPOINT_NOT_ALLOWLISTED',
      'Configured TRCN endpoint URL is invalid.',
      500
    );
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname.toLowerCase() !== OFFICIAL_TRCN_API_HOST ||
    (parsed.port !== '' && parsed.port !== '443') ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw new TrcnVerificationError(
      'TRCN_ENDPOINT_NOT_ALLOWLISTED',
      'TRCN outbound endpoint must use HTTPS on the official api.trcn.gov.ng host.',
      500
    );
  }
  return parsed;
}

function isOfficialPartnerBaseUrl(rawUrl: string): boolean {
  try {
    const parsed = assertOfficialTrcnUrl(rawUrl);
    return parsed.pathname.replace(/\/+$/, '') === '/v1/inter-agency';
  } catch {
    return false;
  }
}

function isOfficialPublicBaseUrl(rawUrl: string): boolean {
  try {
    const parsed = assertOfficialTrcnUrl(rawUrl);
    return parsed.pathname === '/' || parsed.pathname === '';
  } catch {
    return false;
  }
}

function isOfficialJwksUrl(rawUrl: string): boolean {
  try {
    const parsed = assertOfficialTrcnUrl(rawUrl);
    return parsed.pathname.endsWith('/.well-known/jwks.json');
  } catch {
    return false;
  }
}

export function signTrcnWebhookPayload(secret: string, timestampIso: string, rawPayload: string): string {
  return createHmac('sha256', secret).update(`${timestampIso}.${rawPayload}`, 'utf8').digest('hex');
}

function constantTimeHexMatch(aHex: string, bHex: string): boolean {
  const a = Buffer.from(String(aHex || '').trim().toLowerCase(), 'utf8');
  const b = Buffer.from(String(bHex || '').trim().toLowerCase(), 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

export function normalizeTrcnNumber(raw: string): string {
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

function decodeBase64UrlToBuffer(segment: string): Buffer {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLen), 'base64');
}

function parseJsonObjectFromBase64Url(segment: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(decodeBase64UrlToBuffer(segment).toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Not a JSON object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new TrcnVerificationError(
      'TRCN_SIGNATURE_INVALID',
      'TRCN Partner API signed JWS envelope could not be decoded.',
      502
    );
  }
}

/**
 * Cryptographically verifies a TRCN Inter-Agency Partner API RS256 JWS envelope against JWKS.
 * Enforces `alg === 'RS256'`, known `kid`, valid RSA-SHA256 signature, issuer, audience,
 * expiration/issued-at bounds, correlation ID, and registration number binding.
 */
export function verifyTrcnPartnerJws(input: {
  jws: string;
  jwks: TrcnJwksDocument;
  expectedIssuer: string;
  expectedAudience: string;
  expectedCorrelationId: string;
  expectedRegistrationNumber: string;
  nowMs?: number;
}): TrcnPartnerJwsClaims {
  const parts = String(input.jws || '').trim().split('.');
  if (parts.length !== 3 || parts.some(p => p.length === 0)) {
    throw new TrcnVerificationError(
      'TRCN_SIGNATURE_INVALID',
      'TRCN Partner API response is not a valid compact JWS.',
      502
    );
  }

  const [headerB64, payloadB64, sigB64] = parts;
  const header = parseJsonObjectFromBase64Url(headerB64);
  if (header.alg !== 'RS256') {
    throw new TrcnVerificationError(
      'TRCN_SIGNATURE_INVALID',
      `TRCN Partner API JWS algorithm '${String(header.alg || 'missing')}' rejected; RS256 is required.`,
      502
    );
  }
  const kid = typeof header.kid === 'string' ? header.kid.trim() : '';
  if (!kid) {
    throw new TrcnVerificationError(
      'TRCN_SIGNATURE_INVALID',
      'TRCN Partner API JWS header is missing key identifier (kid).',
      502
    );
  }

  const jwk = input.jwks.keys.find(
    k => k.kid === kid && k.kty === 'RSA' && (!k.use || k.use === 'sig')
  );
  if (!jwk) {
    throw new TrcnVerificationError(
      'TRCN_SIGNATURE_INVALID',
      'TRCN Partner API JWS signing key (kid) was not found in official JWKS.',
      502
    );
  }

  let signatureValid = false;
  try {
    const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    const signatureBuf = decodeBase64UrlToBuffer(sigB64);
    signatureValid = cryptoVerify('RSA-SHA256', signingInput, publicKey, signatureBuf);
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    throw new TrcnVerificationError(
      'TRCN_SIGNATURE_INVALID',
      'TRCN Partner API JWS cryptographic signature verification failed.',
      502
    );
  }

  const payload = parseJsonObjectFromBase64Url(payloadB64);
  const iss = typeof payload.iss === 'string' ? payload.iss : '';
  const aud = payload.aud;
  const exp = typeof payload.exp === 'number' ? payload.exp : Number.NaN;
  const iat = typeof payload.iat === 'number' ? payload.iat : Number.NaN;
  const correlationId = typeof payload.correlationId === 'string' ? payload.correlationId : '';
  const rawRegNo = typeof payload.registrationNumber === 'string' ? payload.registrationNumber : '';
  const licenceStatus = typeof payload.licenceStatus === 'string' ? payload.licenceStatus : '';
  const issuedAt = typeof payload.issuedAt === 'string' ? payload.issuedAt : '';

  if (iss !== input.expectedIssuer) {
    throw new TrcnVerificationError(
      'TRCN_SIGNATURE_INVALID',
      'TRCN Partner API JWS issuer (iss) does not match expected TRCN issuer.',
      502
    );
  }

  const audMatches = Array.isArray(aud)
    ? aud.includes(input.expectedAudience)
    : typeof aud === 'string' && aud === input.expectedAudience;
  if (!audMatches) {
    throw new TrcnVerificationError(
      'TRCN_SIGNATURE_INVALID',
      'TRCN Partner API JWS audience (aud) does not match expected partner audience.',
      502
    );
  }

  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const clockSkewSec = 60;
  if (!Number.isFinite(exp) || exp + clockSkewSec < nowSec) {
    throw new TrcnVerificationError(
      'TRCN_SIGNATURE_INVALID',
      'TRCN Partner API JWS attestation has expired.',
      502
    );
  }
  if (!Number.isFinite(iat) || iat - clockSkewSec > nowSec) {
    throw new TrcnVerificationError(
      'TRCN_SIGNATURE_INVALID',
      'TRCN Partner API JWS issued-at (iat) timestamp is invalid.',
      502
    );
  }

  if (correlationId !== input.expectedCorrelationId) {
    throw new TrcnVerificationError(
      'TRCN_SIGNATURE_INVALID',
      'TRCN Partner API JWS correlationId does not match the verification request.',
      502
    );
  }

  let normalizedPayloadRegNo = '';
  try {
    normalizedPayloadRegNo = normalizeTrcnNumber(rawRegNo);
  } catch {
    normalizedPayloadRegNo = '';
  }
  if (normalizedPayloadRegNo !== input.expectedRegistrationNumber) {
    throw new TrcnVerificationError(
      'TRCN_SIGNATURE_INVALID',
      'TRCN Partner API JWS registrationNumber does not match the submitted registration number.',
      502
    );
  }

  const allowedStatuses: readonly TrcnPartnerApiLicenceStatus[] = [
    'active',
    'expired',
    'revoked',
    'invalid',
    'not_found',
    'inconclusive'
  ];
  if (!allowedStatuses.includes(licenceStatus as TrcnPartnerApiLicenceStatus) || !issuedAt) {
    throw new TrcnVerificationError(
      'TRCN_SIGNATURE_INVALID',
      'TRCN Partner API JWS payload contains an invalid licence status or missing issuedAt.',
      502
    );
  }

  return {
    iss,
    aud: aud as string | readonly string[],
    iat,
    exp,
    jti: typeof payload.jti === 'string' ? payload.jti : undefined,
    correlationId,
    registrationNumber: normalizedPayloadRegNo,
    licenceStatus: licenceStatus as TrcnPartnerApiLicenceStatus,
    teacherName: typeof payload.teacherName === 'string' ? payload.teacherName : null,
    qualification: typeof payload.qualification === 'string' ? payload.qualification : null,
    issuingState: typeof payload.issuingState === 'string' ? payload.issuingState : null,
    licenceExpiresAt: typeof payload.licenceExpiresAt === 'string' ? payload.licenceExpiresAt : null,
    issuedAt
  };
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

const HONORIFIC_TOKENS = new Set([
  'mr',
  'mrs',
  'ms',
  'miss',
  'dr',
  'prof',
  'chief',
  'alhaji',
  'alhaja',
  'pastor',
  'rev',
  'engr',
  'sir',
  'lady'
]);

function tokenizePersonName(name: string): string[] {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .map(t => t.trim())
    .filter(t => t.length >= 2 && !HONORIFIC_TOKENS.has(t));
}

function doesTeacherNameMatchRegister(expectedFullName: string | null | undefined, registerName: string | null | undefined): boolean {
  const expectedTokens = tokenizePersonName(expectedFullName || '');
  const registerTokens = tokenizePersonName(registerName || '');
  if (expectedTokens.length === 0 || registerTokens.length === 0) return false;
  const registerSet = new Set(registerTokens);
  const overlap = expectedTokens.filter(t => registerSet.has(t)).length;
  const requiredOverlap = expectedTokens.length === 1 ? 1 : 2;
  return overlap >= requiredOverlap;
}

function mapDurableRowToRecord(row: DurableTrcnVerificationRow): TrcnExtendedVerificationRecord {
  return {
    id: row.id,
    csuid: row.csuid,
    trcnRegistrationNumber: row.trcnRegistrationNumber,
    qualification: row.qualification,
    issuingState: row.issuingState,
    status: row.status,
    verifiedAt: row.verifiedAt,
    verifiedBy: row.verifiedBy,
    notes: row.notes,
    grantsAuthentication: false,
    grantsWorkspaceAccess: false,
    verificationRoute: row.verificationRoute,
    automatedRegulatorApiVerified: row.automatedRegulatorApiVerified,
    interimVerificationCompleted: row.interimVerificationCompleted,
    partnerAttestationSigned: row.partnerAttestationSigned,
    correlationId: row.correlationId,
    licenceExpiresAt: row.licenceExpiresAt,
    evidenceSha256: row.evidenceSha256,
    reverificationRequired: row.reverificationRequired,
    temporarilyUnavailable: row.temporarilyUnavailable,
    submittedAt: row.createdAt,
    updatedAt: row.updatedAt,
    reviewerActorId: row.reviewerActorId,
    registerCheckReference: row.registerCheckReference,
    version: row.version
  };
}

/**
 * Official TRCN Public Teacher Licence Verification HTTP Client (Surface A).
 * Calls `POST https://api.trcn.gov.ng/teacher/verify-license` with `{ searchTerm: registrationNumber }` ONLY.
 */
export class HttpTrcnPublicApiClient implements TrcnPublicApiClientPort {
  async verifyLicense(input: {
    baseUrl: string;
    registrationNumber: string;
    correlationId: string;
    timeoutMs?: number;
  }): Promise<TrcnPublicApiVerifyResponse> {
    const base = assertOfficialTrcnUrl(input.baseUrl);
    const endpoint = new URL(OFFICIAL_TRCN_PUBLIC_VERIFY_PATH, base).toString();
    const regNum = normalizeTrcnNumber(input.registrationNumber);

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Correlation-Id': input.correlationId
      },
      body: JSON.stringify({ searchTerm: regNum }),
      signal: AbortSignal.timeout(input.timeoutMs ?? 10000)
    });

    if (!response.ok) {
      throw new Error(`TRCN_PUBLIC_API_HTTP_${response.status}`);
    }

    const body = (await response.json()) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('TRCN_PUBLIC_API_INVALID_JSON');
    }
    const obj = body as Record<string, unknown>;
    return {
      found: obj.found === true,
      name: typeof obj.name === 'string' ? obj.name : null,
      status: typeof obj.status === 'string' ? obj.status : null,
      state: typeof obj.state === 'string' ? obj.state : null,
      qualification: typeof obj.qualification === 'string' ? obj.qualification : null,
      certificate:
        obj.certificate && typeof obj.certificate === 'object'
          ? {
              status:
                typeof (obj.certificate as Record<string, unknown>).status === 'string'
                  ? String((obj.certificate as Record<string, unknown>).status)
                  : null,
              regNo:
                typeof (obj.certificate as Record<string, unknown>).regNo === 'string'
                  ? String((obj.certificate as Record<string, unknown>).regNo)
                  : null,
              issueDate:
                typeof (obj.certificate as Record<string, unknown>).issueDate === 'string'
                  ? String((obj.certificate as Record<string, unknown>).issueDate)
                  : null
            }
          : null,
      license:
        obj.license && typeof obj.license === 'object'
          ? {
              status:
                typeof (obj.license as Record<string, unknown>).status === 'string'
                  ? String((obj.license as Record<string, unknown>).status)
                  : null,
              issueDate:
                typeof (obj.license as Record<string, unknown>).issueDate === 'string'
                  ? String((obj.license as Record<string, unknown>).issueDate)
                  : null,
              expiryDate:
                typeof (obj.license as Record<string, unknown>).expiryDate === 'string'
                  ? String((obj.license as Record<string, unknown>).expiryDate)
                  : null,
              daysRemaining:
                typeof (obj.license as Record<string, unknown>).daysRemaining === 'number'
                  ? Number((obj.license as Record<string, unknown>).daysRemaining)
                  : null
            }
          : null,
      verifiedAt: typeof obj.verifiedAt === 'string' ? obj.verifiedAt : null
    };
  }
}

/**
 * Official TRCN Inter-Agency Partner API HTTP Client (Surface B).
 * Uses strict `api.trcn.gov.ng` SSRF allowlist, Bearer / x-trcn-api-key authentication,
 * `/health` probe, and `/.well-known/jwks.json` public key retrieval.
 */
export class HttpTrcnPartnerApiClient implements TrcnPartnerApiClientPort {
  constructor(private readonly apiKeyProvider: () => string | null) {}

  async lookupRegistration(input: {
    baseUrl: string;
    verifyPath: string;
    partnerId: string;
    registrationNumber: string;
    idempotencyKey: string;
    correlationId: string;
  }): Promise<TrcnPartnerApiSignedEnvelope> {
    assertOfficialTrcnUrl(input.baseUrl);
    const apiKey = this.apiKeyProvider();
    if (!apiKey) {
      throw new TrcnVerificationError(
        'TRCN_API_NOT_APPROVED',
        'TRCN Partner API key is not configured.',
        503
      );
    }
    const cleanBase = input.baseUrl.replace(/\/+$/, '');
    const cleanPath = input.verifyPath.startsWith('/') ? input.verifyPath : `/${input.verifyPath}`;
    const targetUrl = `${cleanBase}${cleanPath}`;
    assertOfficialTrcnUrl(targetUrl);

    const response = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'x-trcn-api-key': apiKey,
        'X-TRCN-Partner-Id': input.partnerId,
        'Idempotency-Key': input.idempotencyKey,
        'X-Correlation-Id': input.correlationId
      },
      body: JSON.stringify({
        registrationNumber: normalizeTrcnNumber(input.registrationNumber),
        correlationId: input.correlationId
      }),
      signal: AbortSignal.timeout(10000)
    });

    if (!response.ok) {
      throw new Error(`TRCN_PARTNER_API_HTTP_${response.status}`);
    }

    const body = (await response.json()) as Record<string, unknown>;
    const jws =
      (typeof body.jws === 'string' && body.jws) ||
      (typeof body.attestationJws === 'string' && body.attestationJws) ||
      (typeof body.signedEnvelope === 'string' && body.signedEnvelope) ||
      '';
    if (!jws) {
      throw new TrcnVerificationError(
        'TRCN_SIGNATURE_INVALID',
        'TRCN Partner API response did not include a signed RS256 JWS envelope.',
        502
      );
    }
    return { jws };
  }

  async fetchJwks(jwksUrl: string): Promise<TrcnJwksDocument> {
    assertOfficialTrcnUrl(jwksUrl);
    const response = await fetch(jwksUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) {
      throw new Error(`TRCN_JWKS_HTTP_${response.status}`);
    }
    const body = (await response.json()) as Record<string, unknown>;
    if (!Array.isArray(body.keys)) {
      throw new Error('TRCN_JWKS_INVALID');
    }
    return { keys: body.keys as TrcnJwksKey[] };
  }

  async healthCheck(baseUrl: string): Promise<boolean> {
    assertOfficialTrcnUrl(baseUrl);
    const healthUrl = `${baseUrl.replace(/\/+$/, '')}${OFFICIAL_TRCN_PARTNER_HEALTH_PATH}`;
    assertOfficialTrcnUrl(healthUrl);
    const response = await fetch(healthUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000)
    });
    return response.ok;
  }
}

export class TrcnAuthoritativeVerificationService {
  private readonly repository: TrcnDurableRepository | null;
  private readonly environment: string;
  private cachedJwks: { doc: TrcnJwksDocument; fetchedAtMs: number } | null = null;

  constructor(
    private config: TrcnPartnerApiConfiguration,
    private readonly partnerClient?: TrcnPartnerApiClientPort,
    private readonly nowFn: () => number = () => Date.now(),
    options?: {
      repository?: TrcnDurableRepository | null;
      publicClient?: TrcnPublicApiClientPort;
      environment?: string;
    }
  ) {
    this.environment = options?.environment ?? process.env.NODE_ENV ?? 'development';
    this.publicClient = options?.publicClient;
    if (options?.repository !== undefined) {
      this.repository = options.repository;
    } else if (this.environment === 'production') {
      // Fail closed in production when no durable PostgreSQL repository is configured
      this.repository = null;
    } else {
      this.repository = new InMemoryTrcnDurableRepository();
    }
  }

  private readonly publicClient?: TrcnPublicApiClientPort;

  private requireRepository(): TrcnDurableRepository {
    if (!this.repository) {
      throw new TrcnVerificationError(
        'TRCN_PERSISTENCE_UNAVAILABLE',
        'Durable PostgreSQL TRCN repository is required in production.',
        503
      );
    }
    return this.repository;
  }

  /**
   * Determines the active verification route strictly from verified runtime readiness:
   *  1. `official_trcn_partner_api` ONLY when official endpoint, JWKS/crypto validation,
   *     credentials, authentication, health check, client adapter, AND production approval are all met.
   *  2. `official_trcn_public_api` ONLY when explicitly enabled, official endpoint matches,
   *     connectivity tested, and public client adapter is wired.
   *  3. `interim_manual_register` safe default otherwise.
   */
  evaluateHealthAndActiveRoute(): TrcnRouteHealthEvaluation {
    const jwksUrl = this.config.jwksUrl?.trim() || OFFICIAL_TRCN_PARTNER_JWKS_URL;
    const checks = {
      officialEndpointMatches: isOfficialPartnerBaseUrl(this.config.baseUrl),
      jwksEndpointValid: Boolean(this.config.staticJwks?.keys.length) || isOfficialJwksUrl(jwksUrl),
      partnerCredentialsPresent: Boolean(
        this.config.partnerId?.trim() &&
          (this.config.apiKeySecretConfigured || this.config.mtlsConfigured)
      ),
      authenticated: Boolean(this.config.authenticated),
      connectivityTested: Boolean(this.config.connectivityTested),
      cryptoValidationConfigured: Boolean(
        this.config.expectedIssuer?.trim() &&
          this.config.expectedAudience?.trim() &&
          (Boolean(this.config.staticJwks?.keys.length) || Boolean(this.partnerClient?.fetchJwks))
      ),
      productionApproved: Boolean(
        this.config.productionApproved && this.config.approvedBy?.trim()
      ),
      clientWired: Boolean(this.partnerClient)
    };
    const partnerApiOperational = Object.values(checks).every(Boolean);

    const publicBaseUrl = this.config.publicApiBaseUrl?.trim() || OFFICIAL_TRCN_PUBLIC_API_BASE_URL;
    const publicChecks = {
      publicApiEnabled: this.config.publicApiEnabled === true,
      officialPublicEndpointMatches: isOfficialPublicBaseUrl(publicBaseUrl),
      publicConnectivityTested: Boolean(this.config.publicApiConnectivityTested),
      publicClientWired: Boolean(this.publicClient)
    };
    const publicApiOperational = Object.values(publicChecks).every(Boolean);

    const activeRoute: TrcnVerificationRoute = partnerApiOperational
      ? 'official_trcn_partner_api'
      : publicApiOperational
        ? 'official_trcn_public_api'
        : 'interim_manual_register';

    return {
      activeRoute,
      partnerApiOperational,
      publicApiOperational,
      checks,
      publicChecks
    };
  }

  updateConfiguration(next: Partial<TrcnPartnerApiConfiguration>): void {
    this.config = { ...this.config, ...next };
  }

  private async resolvePartnerJwks(): Promise<TrcnJwksDocument> {
    if (this.config.staticJwks && this.config.staticJwks.keys.length > 0) {
      return this.config.staticJwks;
    }
    const nowMs = this.nowFn();
    if (this.cachedJwks && nowMs - this.cachedJwks.fetchedAtMs < 10 * 60 * 1000) {
      return this.cachedJwks.doc;
    }
    if (!this.partnerClient?.fetchJwks) {
      throw new TrcnVerificationError(
        'TRCN_SIGNATURE_INVALID',
        'No JWKS provider is configured to verify TRCN Partner API JWS signatures.',
        502
      );
    }
    const jwksUrl = this.config.jwksUrl?.trim() || OFFICIAL_TRCN_PARTNER_JWKS_URL;
    assertOfficialTrcnUrl(jwksUrl);
    const doc = await this.partnerClient.fetchJwks(jwksUrl);
    this.cachedJwks = { doc, fetchedAtMs: nowMs };
    return doc;
  }

  /**
   * Submits and verifies a teacher's TRCN registration using the currently authorized active route:
   *  - Route B Partner API (signed RS256 JWS via JWKS) if fully operational & production-approved.
   *  - Route B Public Licence Verification API (regNo + name validation) if enabled & operational.
   *  - Route A Interim manual review queue otherwise — NEVER falsifying automated verification.
   */
  async submitAndVerifyRegistration(input: {
    csuid: string;
    trcnRegistrationNumber: string;
    qualification: string;
    issuingState?: string | null;
    teacherFullName?: string | null;
    idempotencyKey?: string;
    /** Explicit guard against storing or transmitting NIN. */
    nin?: string;
  }): Promise<TrcnExtendedVerificationRecord> {
    if (input.nin && input.nin.trim().length > 0) {
      throw new TrcnVerificationError(
        'TRCN_PROHIBITED_SENSITIVE_FIELD',
        'NIN and unnecessary sensitive personal data must not be submitted to or stored in the TRCN verification registry.',
        400
      );
    }

    const repo = this.requireRepository();
    const regNum = normalizeTrcnNumber(input.trcnRegistrationNumber);
    const idempKey = input.idempotencyKey?.trim() || `${input.csuid}:${regNum}`;

    // Durable idempotency check (survives service restarts)
    const idempotentHit = await repo.findByIdempotencyKey(idempKey);
    if (idempotentHit) {
      if (idempotentHit.csuid !== input.csuid) {
        throw new TrcnPersistenceConflictError(
          'TRCN_DUPLICATE_REGISTRATION_NUMBER',
          'Idempotency key belongs to a different educator identity.',
          409
        );
      }
      return mapDurableRowToRecord(idempotentHit);
    }

    // Duplicate registration number owned by a different CSUID check before any external call
    const existingRegOwner = await repo.findByRegistrationNumber(regNum);
    if (existingRegOwner && existingRegOwner.csuid !== input.csuid) {
      throw new TrcnPersistenceConflictError(
        'TRCN_DUPLICATE_REGISTRATION_NUMBER',
        'This TRCN registration number is already linked to another educator identity.',
        409
      );
    }

    const existingForTeacher = await repo.findByCsuid(input.csuid);
    const health = this.evaluateHealthAndActiveRoute();
    const correlationId = `trcn_cor_${randomUUID()}`;
    const nowIso = new Date(this.nowFn()).toISOString();
    const qualification = String(input.qualification || 'B.Ed / NCE').trim();
    const issuingState = input.issuingState?.trim() || null;

    // -------------------------------------------------------------------------
    // ROUTE A — Interim Manual Official-Register Review Queue
    // -------------------------------------------------------------------------
    if (health.activeRoute === 'interim_manual_register') {
      return this.persistManualQueueFallback({
        repo,
        existingForTeacher,
        csuid: input.csuid,
        regNum,
        qualification,
        issuingState,
        correlationId,
        idempKey,
        nowIso,
        temporarilyUnavailable: false,
        notes:
          'Submitted via Route A (Interim Verification). Awaiting authorized manual official-register review; NOT automated regulator API verified.'
      });
    }

    // -------------------------------------------------------------------------
    // ROUTE B (SURFACE A) — Official TRCN Public Teacher Licence Verification API
    // -------------------------------------------------------------------------
    if (health.activeRoute === 'official_trcn_public_api' && this.publicClient) {
      const publicBaseUrl = this.config.publicApiBaseUrl?.trim() || OFFICIAL_TRCN_PUBLIC_API_BASE_URL;
      assertOfficialTrcnUrl(publicBaseUrl);
      try {
        const resp = await this.publicClient.verifyLicense({
          baseUrl: publicBaseUrl,
          registrationNumber: regNum,
          correlationId
        });

        const returnedRegNo = resp.certificate?.regNo
          ? normalizeTrcnNumber(resp.certificate.regNo)
          : null;
        const regMatches = returnedRegNo === regNum;
        const nameMatches = doesTeacherNameMatchRegister(input.teacherFullName, resp.name);
        const licenseStatusRaw = String(resp.license?.status || '').trim().toUpperCase();
        const certStatusRaw = String(resp.certificate?.status || '').trim().toUpperCase();
        const expiryIso = resp.license?.expiryDate ? new Date(resp.license.expiryDate).toISOString() : null;
        const isExpiredByDate =
          expiryIso !== null && !Number.isNaN(Date.parse(expiryIso)) && Date.parse(expiryIso) <= this.nowFn();

        let finalStatus: TrcnVerificationStatus = 'pending_review';
        let notes = '';

        if (!resp.found || licenseStatusRaw === 'NOT_FOUND') {
          finalStatus = 'rejected';
          notes = 'Official TRCN Public Licence Verification API reported registration number not found.';
        } else if (!regMatches) {
          finalStatus = 'pending_review';
          notes =
            'Official TRCN Public API response registration number did not match submitted registration; queued for manual compliance review.';
        } else if (certStatusRaw === 'REVOKED' || certStatusRaw === 'SUSPENDED' || certStatusRaw === 'INVALID') {
          finalStatus = 'rejected';
          notes = `Official TRCN Public API reported certificate status '${certStatusRaw}'.`;
        } else if (licenseStatusRaw === 'EXPIRED' || isExpiredByDate) {
          finalStatus = 'expired';
          notes = 'Official TRCN Public Licence Verification API reported an expired teaching licence.';
        } else if (licenseStatusRaw === 'VALID') {
          if (!input.teacherFullName || !nameMatches) {
            finalStatus = 'pending_review';
            notes =
              'Official TRCN Public API returned a valid licence, but educator name could not be conclusively matched; queued for manual compliance review.';
          } else {
            finalStatus = 'verified';
            notes =
              'Verified against Official TRCN Public Teacher Licence Verification API (unsigned public register check; professional credential only — never grants authentication or workspace access).';
          }
        } else {
          finalStatus = 'pending_review';
          notes = `Official TRCN Public API returned inconclusive licence status '${licenseStatusRaw || 'UNKNOWN'}'; queued for manual review.`;
        }

        const evidenceSha256 = createHash('sha256')
          .update(
            JSON.stringify({
              route: 'official_trcn_public_api',
              correlationId,
              registrationNumber: regNum,
              found: resp.found,
              returnedRegNo,
              licenseStatus: licenseStatusRaw,
              verifiedAt: resp.verifiedAt ?? nowIso
            })
          )
          .digest('hex');

        const saved = await repo.upsertAuthoritativeRecord(
          {
            id: existingForTeacher?.id ?? `trcn_${randomUUID()}`,
            evidenceId: existingForTeacher?.evidenceId ?? `trcn_ev_${randomUUID()}`,
            csuid: input.csuid,
            trcnRegistrationNumber: regNum,
            qualification: resp.qualification?.trim() || qualification,
            issuingState: resp.state?.trim() || issuingState,
            status: finalStatus,
            verifiedAt: finalStatus === 'verified' ? nowIso : null,
            verifiedBy: finalStatus === 'verified' ? 'official_trcn_public_api' : null,
            notes,
            verificationRoute:
              finalStatus === 'pending_review' ? 'interim_manual_register' : 'official_trcn_public_api',
            automatedRegulatorApiVerified: finalStatus === 'verified',
            interimVerificationCompleted: false,
            partnerAttestationSigned: false,
            correlationId,
            idempotencyKey: idempKey,
            licenceExpiresAt: expiryIso,
            evidenceSha256,
            reverificationRequired: finalStatus !== 'verified',
            temporarilyUnavailable: false,
            reviewerActorId: null,
            registerCheckReference: null,
            reviewerCorrelationId: null,
            lastEventAt: nowIso,
            version: existingForTeacher?.version ?? 0,
            createdAt: existingForTeacher?.createdAt ?? nowIso,
            updatedAt: nowIso
          },
          { expectedVersion: existingForTeacher?.version ?? null }
        );
        return mapDurableRowToRecord(saved);
      } catch (err) {
        if (err instanceof TrcnVerificationError || err instanceof TrcnPersistenceConflictError) {
          throw err;
        }
        return this.handleApiOutageSafely({
          repo,
          existingForTeacher,
          csuid: input.csuid,
          regNum,
          qualification,
          issuingState,
          correlationId,
          idempKey,
          nowIso,
          apiLabel: 'Official TRCN Public API'
        });
      }
    }

    // -------------------------------------------------------------------------
    // ROUTE B (SURFACE B) — Official TRCN Inter-Agency Partner API (RS256 JWS / JWKS)
    // -------------------------------------------------------------------------
    if (!this.partnerClient || !this.config.partnerId) {
      return this.persistManualQueueFallback({
        repo,
        existingForTeacher,
        csuid: input.csuid,
        regNum,
        qualification,
        issuingState,
        correlationId,
        idempKey,
        nowIso,
        temporarilyUnavailable: false,
        notes:
          'TRCN Partner API not wired; queued safely via Route A (Interim Verification).'
      });
    }

    assertOfficialTrcnUrl(this.config.baseUrl);
    const verifyPath = this.config.partnerVerifyPath?.trim() || '/teachers/verify';

    try {
      const envelope = await this.partnerClient.lookupRegistration({
        baseUrl: this.config.baseUrl,
        verifyPath,
        partnerId: this.config.partnerId,
        registrationNumber: regNum,
        idempotencyKey: idempKey,
        correlationId
      });

      const jwks = await this.resolvePartnerJwks();
      const claims = verifyTrcnPartnerJws({
        jws: envelope.jws,
        jwks,
        expectedIssuer: this.config.expectedIssuer!,
        expectedAudience: this.config.expectedAudience!,
        expectedCorrelationId: correlationId,
        expectedRegistrationNumber: regNum,
        nowMs: this.nowFn()
      });

      const mappedStatus = mapPartnerStatusToVerificationStatus(claims.licenceStatus);
      const isExpiredNow =
        claims.licenceExpiresAt !== undefined &&
        claims.licenceExpiresAt !== null &&
        !Number.isNaN(Date.parse(claims.licenceExpiresAt)) &&
        Date.parse(claims.licenceExpiresAt) <= this.nowFn();
      const finalStatus: TrcnVerificationStatus =
        mappedStatus === 'verified' && isExpiredNow ? 'expired' : mappedStatus;

      const evidenceSha256 = createHash('sha256')
        .update(
          JSON.stringify({
            route: 'official_trcn_partner_api',
            correlationId,
            registrationNumber: regNum,
            licenceStatus: claims.licenceStatus,
            issuedAt: claims.issuedAt,
            jti: claims.jti ?? null
          })
        )
        .digest('hex');

      const saved = await repo.upsertAuthoritativeRecord(
        {
          id: existingForTeacher?.id ?? `trcn_${randomUUID()}`,
          evidenceId: existingForTeacher?.evidenceId ?? `trcn_ev_${randomUUID()}`,
          csuid: input.csuid,
          trcnRegistrationNumber: regNum,
          qualification: claims.qualification?.trim() || qualification,
          issuingState: claims.issuingState?.trim() || issuingState,
          status: finalStatus,
          verifiedAt: finalStatus === 'verified' ? nowIso : null,
          verifiedBy: finalStatus === 'verified' ? 'official_trcn_partner_api' : null,
          notes:
            finalStatus === 'verified'
              ? 'Verified against official TRCN Inter-Agency Partner API with RS256 JWS attestation (professional credential only; does not grant authentication or workspace access).'
              : `Official TRCN Inter-Agency Partner API outcome: '${claims.licenceStatus}'.`,
          verificationRoute: 'official_trcn_partner_api',
          automatedRegulatorApiVerified: finalStatus === 'verified',
          interimVerificationCompleted: false,
          partnerAttestationSigned: true,
          correlationId,
          idempotencyKey: idempKey,
          licenceExpiresAt: claims.licenceExpiresAt ?? null,
          evidenceSha256,
          reverificationRequired: finalStatus !== 'verified',
          temporarilyUnavailable: false,
          reviewerActorId: null,
          registerCheckReference: null,
          reviewerCorrelationId: null,
          lastEventAt: claims.issuedAt,
          version: existingForTeacher?.version ?? 0,
          createdAt: existingForTeacher?.createdAt ?? nowIso,
          updatedAt: nowIso
        },
        { expectedVersion: existingForTeacher?.version ?? null }
      );
      return mapDurableRowToRecord(saved);
    } catch (err) {
      if (err instanceof TrcnVerificationError || err instanceof TrcnPersistenceConflictError) {
        throw err;
      }
      return this.handleApiOutageSafely({
        repo,
        existingForTeacher,
        csuid: input.csuid,
        regNum,
        qualification,
        issuingState,
        correlationId,
        idempKey,
        nowIso,
        apiLabel: 'Official TRCN Partner API'
      });
    }
  }

  private async handleApiOutageSafely(input: {
    repo: TrcnDurableRepository;
    existingForTeacher: DurableTrcnVerificationRow | null;
    csuid: string;
    regNum: string;
    qualification: string;
    issuingState: string | null;
    correlationId: string;
    idempKey: string;
    nowIso: string;
    apiLabel: string;
  }): Promise<TrcnExtendedVerificationRecord> {
    // Non-negotiable invariant: NEVER invalidate or downgrade an already-verified credential on API outage
    if (
      input.existingForTeacher &&
      input.existingForTeacher.status === 'verified' &&
      input.existingForTeacher.trcnRegistrationNumber === input.regNum
    ) {
      return {
        ...mapDurableRowToRecord(input.existingForTeacher),
        temporarilyUnavailable: true
      };
    }

    return this.persistManualQueueFallback({
      repo: input.repo,
      existingForTeacher: input.existingForTeacher,
      csuid: input.csuid,
      regNum: input.regNum,
      qualification: input.qualification,
      issuingState: input.issuingState,
      correlationId: input.correlationId,
      idempKey: input.idempKey,
      nowIso: input.nowIso,
      temporarilyUnavailable: true,
      notes: `${input.apiLabel} temporarily unavailable; safely queued for Route A manual verification. Not rejected and automated verification NOT claimed.`
    });
  }

  private async persistManualQueueFallback(input: {
    repo: TrcnDurableRepository;
    existingForTeacher: DurableTrcnVerificationRow | null;
    csuid: string;
    regNum: string;
    qualification: string;
    issuingState: string | null;
    correlationId: string;
    idempKey: string;
    nowIso: string;
    temporarilyUnavailable: boolean;
    notes: string;
  }): Promise<TrcnExtendedVerificationRecord> {
    const evidenceSha256 = createHash('sha256')
      .update(
        JSON.stringify({
          regNum: input.regNum,
          route: 'interim_manual_register',
          correlationId: input.correlationId,
          temporarilyUnavailable: input.temporarilyUnavailable,
          submittedAt: input.nowIso
        })
      )
      .digest('hex');

    const saved = await input.repo.upsertAuthoritativeRecord(
      {
        id: input.existingForTeacher?.id ?? `trcn_${randomUUID()}`,
        evidenceId: input.existingForTeacher?.evidenceId ?? `trcn_ev_${randomUUID()}`,
        csuid: input.csuid,
        trcnRegistrationNumber: input.regNum,
        qualification: input.qualification,
        issuingState: input.issuingState,
        status: 'pending_review',
        verifiedAt: null,
        verifiedBy: null,
        notes: input.notes,
        verificationRoute: 'interim_manual_register',
        automatedRegulatorApiVerified: false,
        interimVerificationCompleted: false,
        partnerAttestationSigned: false,
        correlationId: input.correlationId,
        idempotencyKey: input.idempKey,
        licenceExpiresAt: null,
        evidenceSha256,
        reverificationRequired: true,
        temporarilyUnavailable: input.temporarilyUnavailable,
        reviewerActorId: null,
        registerCheckReference: null,
        reviewerCorrelationId: null,
        lastEventAt: null,
        version: input.existingForTeacher?.version ?? 0,
        createdAt: input.existingForTeacher?.createdAt ?? input.nowIso,
        updatedAt: input.nowIso
      },
      { expectedVersion: input.existingForTeacher?.version ?? null }
    );
    return mapDurableRowToRecord(saved);
  }

  /**
   * Lists pending Route A interim manual review cases from durable storage.
   */
  async listPendingReviews(limit = 50): Promise<TrcnExtendedVerificationRecord[]> {
    const repo = this.requireRepository();
    const rows = await repo.listPendingReviews(limit);
    return rows.map(mapDurableRowToRecord);
  }

  /**
   * Completes Route A interim manual official-register verification by an authenticated compliance reviewer.
   * Security invariants:
   *  - Reviewer identity (`reviewerActorId`) MUST be derived from authenticated server principal, never body input.
   *  - Blocks self-approval (reviewer CSUID/actorId or email matches educator).
   *  - Only transitions records in `pending_review` state and enforces optimistic version lock.
   *  - Preserves `verificationRoute: 'interim_manual_register'`, `automatedRegulatorApiVerified: false`,
   *    and `partnerAttestationSigned: false`.
   */
  async recordInterimManualReviewOutcome(input: {
    csuid: string;
    reviewerActorId: string;
    reviewerEmail?: string | null;
    teacherEmail?: string | null;
    reviewerCorrelationId?: string | null;
    outcome: 'approved_interim' | 'rejected';
    registerCheckReference: string;
    notes?: string | null;
    expectedVersion?: number | null;
  }): Promise<TrcnExtendedVerificationRecord> {
    const reviewerId = String(input.reviewerActorId || '').trim();
    const ref = String(input.registerCheckReference || '').trim();
    if (!reviewerId) {
      throw new TrcnVerificationError(
        'TRCN_INVALID_REVIEWER_INPUT',
        'Authenticated compliance reviewer identity is required.',
        401
      );
    }
    if (ref.length < 3 || ref.length > 128) {
      throw new TrcnVerificationError(
        'TRCN_INVALID_REVIEWER_INPUT',
        'Official register check reference (3-128 characters) is required.',
        400
      );
    }
    if (input.outcome !== 'approved_interim' && input.outcome !== 'rejected') {
      throw new TrcnVerificationError(
        'TRCN_INVALID_REVIEWER_INPUT',
        'Review outcome must be either approved_interim or rejected.',
        400
      );
    }

    // Self-approval prohibition
    const normalizedReviewerEmail = input.reviewerEmail?.trim().toLowerCase() || null;
    const normalizedTeacherEmail = input.teacherEmail?.trim().toLowerCase() || null;
    if (
      reviewerId === input.csuid ||
      (normalizedReviewerEmail && normalizedTeacherEmail && normalizedReviewerEmail === normalizedTeacherEmail)
    ) {
      throw new TrcnVerificationError(
        'TRCN_SELF_APPROVAL_PROHIBITED',
        'Educators cannot review or approve their own TRCN verification submission.',
        403
      );
    }

    const repo = this.requireRepository();
    const existing = await repo.findByCsuid(input.csuid);
    if (!existing) {
      throw new TrcnVerificationError(
        'TRCN_NOT_FOUND',
        'No TRCN verification record found for CSUID.',
        404
      );
    }

    if (existing.status !== 'pending_review') {
      throw new TrcnVerificationError(
        'TRCN_INVALID_STATE_TRANSITION',
        `TRCN verification record is currently '${existing.status}' and is not awaiting manual review.`,
        409
      );
    }

    const nowIso = new Date(this.nowFn()).toISOString();
    const reviewerCorrelationId = input.reviewerCorrelationId?.trim() || `trcn_rev_${randomUUID()}`;
    const evidenceSha256 = createHash('sha256')
      .update(
        JSON.stringify({
          priorEvidenceSha256: existing.evidenceSha256,
          outcome: input.outcome,
          reviewerActorId: reviewerId,
          registerCheckReference: ref,
          reviewedAt: nowIso
        })
      )
      .digest('hex');

    const extraNotes = input.notes?.trim() ? ` Reviewer note: ${input.notes.trim()}` : '';
    const updatedNotes =
      input.outcome === 'approved_interim'
        ? `Route A Interim manual official-register verification completed (ref: ${ref}). Not automated regulator API verified; scheduled for official API reverification.${extraNotes}`
        : `Route A Interim manual review rejected (ref: ${ref}).${extraNotes}`;

    const saved = await repo.upsertAuthoritativeRecord(
      {
        ...existing,
        status: input.outcome === 'approved_interim' ? 'verified' : 'rejected',
        verifiedAt: input.outcome === 'approved_interim' ? nowIso : null,
        verifiedBy: `interim_manual_reviewer:${reviewerId}`,
        notes: updatedNotes,
        verificationRoute: 'interim_manual_register',
        automatedRegulatorApiVerified: false,
        interimVerificationCompleted: input.outcome === 'approved_interim',
        partnerAttestationSigned: false,
        evidenceSha256,
        reverificationRequired: true,
        temporarilyUnavailable: false,
        reviewerActorId: reviewerId,
        registerCheckReference: ref,
        reviewerCorrelationId,
        lastEventAt: nowIso,
        updatedAt: nowIso
      },
      { expectedVersion: input.expectedVersion ?? existing.version }
    );

    return mapDurableRowToRecord(saved);
  }

  /**
   * Processes signed status-change webhooks from the official TRCN Partner API (`whsec_...` HMAC-SHA256).
   * Enforces:
   *  - Configured webhook signing secret
   *  - Constant-time HMAC-SHA256 verification over `${eventTimestampIso}.${rawPayload}`
   *  - Replay timestamp window (`<= webhookMaxSkewMs`, default 5 minutes)
   *  - Durable `eventId` deduplication (`control_plane.trcn_webhook_events`)
   *  - Monotonic timestamp check (stale events never overwrite newer verification state)
   */
  async handlePartnerStatusWebhook(input: {
    eventId: string;
    registrationNumber: string;
    newLicenceStatus: TrcnPartnerApiLicenceStatus;
    eventTimestampIso: string;
    rawPayload: string;
    webhookSignatureHex: string;
    licenceExpiresAt?: string | null;
  }): Promise<TrcnWebhookProcessingResult> {
    const secret = this.config.webhookSigningSecret?.trim() || '';
    if (!secret || secret.length < 16) {
      throw new TrcnVerificationError(
        'TRCN_API_NOT_APPROVED',
        'TRCN webhook signing secret is not configured.',
        503
      );
    }

    const eventId = String(input.eventId || '').trim();
    if (!eventId || eventId.length > 128) {
      throw new TrcnVerificationError(
        'TRCN_SIGNATURE_INVALID',
        'TRCN status webhook requires a valid eventId.',
        400
      );
    }

    const eventTsMs = Date.parse(input.eventTimestampIso);
    if (Number.isNaN(eventTsMs)) {
      throw new TrcnVerificationError(
        'TRCN_WEBHOOK_TIMESTAMP_EXPIRED',
        'TRCN status webhook timestamp is invalid.',
        401
      );
    }

    const maxSkewMs = this.config.webhookMaxSkewMs ?? DEFAULT_TRCN_WEBHOOK_MAX_SKEW_MS;
    if (Math.abs(this.nowFn() - eventTsMs) > maxSkewMs) {
      throw new TrcnVerificationError(
        'TRCN_WEBHOOK_TIMESTAMP_EXPIRED',
        'TRCN status webhook timestamp is outside the allowed replay window.',
        401
      );
    }

    const expectedSig = signTrcnWebhookPayload(secret, input.eventTimestampIso, input.rawPayload);
    if (!constantTimeHexMatch(input.webhookSignatureHex, expectedSig)) {
      throw new TrcnVerificationError(
        'TRCN_SIGNATURE_INVALID',
        'TRCN status webhook signature invalid.',
        401
      );
    }

    const regNum = normalizeTrcnNumber(input.registrationNumber);
    const payloadSha256 = createHash('sha256').update(input.rawPayload, 'utf8').digest('hex');
    const nowIso = new Date(this.nowFn()).toISOString();
    const repo = this.requireRepository();

    const txResult = await repo.applyWebhookUpdateTransactionally({
      event: {
        eventId,
        trcnRegistrationNumber: regNum,
        eventType: `licence.${input.newLicenceStatus}`,
        eventTimestamp: new Date(eventTsMs).toISOString(),
        payloadSha256
      },
      computeNextRecord: current => {
        // Monotonic timestamp guard: stale webhook never overwrites newer state
        const lastEventMs = current.lastEventAt ? Date.parse(current.lastEventAt) : Number.NaN;
        if (!Number.isNaN(lastEventMs) && eventTsMs <= lastEventMs) {
          return { apply: false };
        }

        const nextStatus = mapPartnerStatusToVerificationStatus(input.newLicenceStatus);
        const nextEvidenceSha = createHash('sha256')
          .update(
            JSON.stringify({
              priorEvidenceSha256: current.evidenceSha256,
              eventId,
              newLicenceStatus: input.newLicenceStatus,
              eventTimestampIso: input.eventTimestampIso
            })
          )
          .digest('hex');

        return {
          apply: true,
          nextRow: {
            ...current,
            status: nextStatus,
            verifiedAt: nextStatus === 'verified' ? current.verifiedAt ?? nowIso : null,
            verifiedBy: nextStatus === 'verified' ? 'official_trcn_partner_api' : null,
            notes: `Updated via signed TRCN partner status webhook (${eventId}): '${input.newLicenceStatus}' at ${input.eventTimestampIso}.`,
            verificationRoute: 'official_trcn_partner_api',
            automatedRegulatorApiVerified: nextStatus === 'verified',
            partnerAttestationSigned: true,
            licenceExpiresAt: input.licenceExpiresAt ?? current.licenceExpiresAt,
            evidenceSha256: nextEvidenceSha,
            reverificationRequired: nextStatus !== 'verified',
            temporarilyUnavailable: false,
            lastEventAt: new Date(eventTsMs).toISOString(),
            updatedAt: nowIso
          }
        };
      }
    });

    if (txResult.outcomeStatus === 'rejected_not_found' && !txResult.duplicate) {
      throw new TrcnVerificationError('TRCN_NOT_FOUND', 'Registration number not found.', 404);
    }

    return {
      duplicate: txResult.duplicate,
      outcomeStatus: txResult.outcomeStatus,
      record: txResult.record ? mapDurableRowToRecord(txResult.record) : null
    };
  }

  async getVerificationRecord(csuid: string): Promise<TrcnExtendedVerificationRecord | null> {
    const repo = this.requireRepository();
    const row = await repo.findByCsuid(csuid);
    return row ? mapDurableRowToRecord(row) : null;
  }
}

/**
 * Constructs `TrcnAuthoritativeVerificationService` strictly from environment variables
 * (never hardcoding credentials or production approval). Defaults safely to Route A
 * interim manual verification unless official configuration + approval are genuinely present.
 */
export function buildTrcnVerificationServiceFromEnv(options?: {
  repository?: TrcnDurableRepository | null;
  publicClient?: TrcnPublicApiClientPort;
  partnerClient?: TrcnPartnerApiClientPort;
  nowFn?: () => number;
  environment?: string;
}): TrcnAuthoritativeVerificationService {
  const env = process.env;
  const partnerApiKey = (env.TRCN_PARTNER_API_KEY || '').trim() || null;
  const partnerBaseUrl = (env.TRCN_PARTNER_API_BASE_URL || OFFICIAL_TRCN_PARTNER_API_BASE_URL).trim();
  const publicBaseUrl = (env.TRCN_PUBLIC_API_BASE_URL || OFFICIAL_TRCN_PUBLIC_API_BASE_URL).trim();
  const publicApiEnabled = (env.TRCN_PUBLIC_API_ENABLED || '').trim().toLowerCase() === 'true';

  const config: TrcnPartnerApiConfiguration = {
    baseUrl: partnerBaseUrl,
    jwksUrl: (env.TRCN_PARTNER_JWKS_URL || OFFICIAL_TRCN_PARTNER_JWKS_URL).trim(),
    expectedIssuer: (env.TRCN_PARTNER_EXPECTED_ISSUER || '').trim() || null,
    expectedAudience: (env.TRCN_PARTNER_EXPECTED_AUDIENCE || '').trim() || null,
    partnerId: (env.TRCN_PARTNER_ID || '').trim() || null,
    apiKeySecretConfigured: Boolean(partnerApiKey),
    apiKey: partnerApiKey,
    mtlsConfigured: (env.TRCN_PARTNER_MTLS_CONFIGURED || '').trim().toLowerCase() === 'true',
    webhookSigningSecret: (env.TRCN_WEBHOOK_SIGNING_SECRET || '').trim() || null,
    authenticated: (env.TRCN_PARTNER_AUTHENTICATED || '').trim().toLowerCase() === 'true',
    connectivityTested: (env.TRCN_PARTNER_HEALTH_VERIFIED || '').trim().toLowerCase() === 'true',
    productionApproved: (env.TRCN_PARTNER_PRODUCTION_APPROVED || '').trim().toLowerCase() === 'true',
    approvedBy: (env.TRCN_PARTNER_APPROVED_BY || '').trim() || null,
    publicApiEnabled,
    publicApiBaseUrl: publicBaseUrl,
    publicApiConnectivityTested:
      (env.TRCN_PUBLIC_API_HEALTH_VERIFIED || '').trim().toLowerCase() === 'true',
    partnerVerifyPath: (env.TRCN_PARTNER_VERIFY_PATH || '').trim() || null
  };

  const publicClient =
    options?.publicClient ?? (publicApiEnabled ? new HttpTrcnPublicApiClient() : undefined);
  const partnerClient =
    options?.partnerClient ??
    (config.partnerId && partnerApiKey ? new HttpTrcnPartnerApiClient(() => partnerApiKey) : undefined);

  return new TrcnAuthoritativeVerificationService(
    config,
    partnerClient,
    options?.nowFn,
    {
      repository: options?.repository,
      publicClient,
      environment: options?.environment
    }
  );
}
