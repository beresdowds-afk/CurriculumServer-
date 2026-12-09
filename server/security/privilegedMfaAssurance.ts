/**
 * CS-PROD-04: Privileged MFA Assurance Verification & Step-Up Authorization Middleware.
 *
 * Security invariants:
 *  - Verifies standard OIDC / identity-provider JWT assertions cryptographically
 *    (RS256, ES256, or server-configured HS256) via Node `node:crypto`.
 *  - Strictly rejects `alg: "none"`, unknown key IDs, tampered signatures,
 *    untrusted issuers (`iss`), mismatched audiences (`aud`), expired (`exp`),
 *    not-yet-valid (`nbf`), and stale `auth_time` claims.
 *  - Evaluates standard `amr` (Authentication Methods References, RFC 8176) and
 *    `acr` (Authentication Context Class Reference) into explicit assurance levels:
 *      AAL1_ORDINARY < AAL2_PRIVILEGED_MFA < AAL3_HARDWARE_MFA_FRESH
 *  - NEVER accepts client-supplied booleans (`mfa: true`, `mfaVerified: true`,
 *    `x-mfa-verified: true`) as proof of MFA.
 *  - Separates ordinary authenticated sessions from privileged step-up operations.
 *  - Fails closed whenever IdP verification keys/issuers are unconfigured.
 *  - Records structured, tamper-evident audit evidence on every allow and deny.
 */

import {
  createHash,
  createHmac,
  createPublicKey,
  createVerify,
  timingSafeEqual,
  type JsonWebKey,
  type KeyObject
} from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { TamperEvidentAuditService, UNKNOWN_CLIENT_IP } from '../../src/services/tamperEvidentAuditService';

export type MfaAssuranceLevel =
  | 'AAL1_ORDINARY'
  | 'AAL2_PRIVILEGED_MFA'
  | 'AAL3_HARDWARE_MFA_FRESH';

export type PrivilegedMfaOperationClass =
  | 'privileged_read'
  | 'platform_admin_mutation'
  | 'iam_governance'
  | 'infrastructure_dispatch'
  | 'destructive_operation';

export interface PrivilegedMfaPolicyRequirement {
  readonly operationClass: PrivilegedMfaOperationClass;
  readonly minimumAssuranceLevel: MfaAssuranceLevel;
  readonly maxAuthTimeAgeSeconds: number;
  readonly requireEmailVerified: boolean;
}

export const PRIVILEGED_MFA_OPERATION_POLICY: Readonly<
  Record<PrivilegedMfaOperationClass, PrivilegedMfaPolicyRequirement>
> = Object.freeze({
  privileged_read: {
    operationClass: 'privileged_read',
    minimumAssuranceLevel: 'AAL2_PRIVILEGED_MFA',
    maxAuthTimeAgeSeconds: 3600,
    requireEmailVerified: true
  },
  platform_admin_mutation: {
    operationClass: 'platform_admin_mutation',
    minimumAssuranceLevel: 'AAL2_PRIVILEGED_MFA',
    maxAuthTimeAgeSeconds: 900,
    requireEmailVerified: true
  },
  iam_governance: {
    operationClass: 'iam_governance',
    minimumAssuranceLevel: 'AAL2_PRIVILEGED_MFA',
    maxAuthTimeAgeSeconds: 600,
    requireEmailVerified: true
  },
  infrastructure_dispatch: {
    operationClass: 'infrastructure_dispatch',
    minimumAssuranceLevel: 'AAL2_PRIVILEGED_MFA',
    maxAuthTimeAgeSeconds: 600,
    requireEmailVerified: true
  },
  destructive_operation: {
    operationClass: 'destructive_operation',
    minimumAssuranceLevel: 'AAL3_HARDWARE_MFA_FRESH',
    maxAuthTimeAgeSeconds: 300,
    requireEmailVerified: true
  }
});

const ASSURANCE_RANK: Readonly<Record<MfaAssuranceLevel, number>> = {
  AAL1_ORDINARY: 1,
  AAL2_PRIVILEGED_MFA: 2,
  AAL3_HARDWARE_MFA_FRESH: 3
};

const AAL2_AMR_VALUES = new Set([
  'mfa',
  'otp',
  'totp',
  'hotp',
  'swk',
  'hwk',
  'fido',
  'webauthn',
  'u2f',
  'pop',
  'sms',
  'sc'
]);

const AAL3_HARDWARE_AMR_VALUES = new Set([
  'hwk',
  'fido',
  'webauthn',
  'u2f',
  'sc'
]);

const AAL2_ACR_VALUES = new Set([
  'aal2',
  'aal3',
  'phr',
  'phrh',
  'urn:nist:800-63:aal:2',
  'urn:nist:800-63:aal:3',
  'urn:oasis:names:tc:saml:2.0:ac:classes:multifactor',
  'urn:oasis:names:tc:saml:2.0:ac:classes:multifactorphishingresistant',
  'http://schemas.openid.net/pape/policies/2007/06/multi-factor',
  'http://schemas.openid.net/pape/policies/2007/06/phishing-resistant'
]);

const AAL3_ACR_VALUES = new Set([
  'aal3',
  'phrh',
  'urn:nist:800-63:aal:3',
  'urn:oasis:names:tc:saml:2.0:ac:classes:multifactorphishingresistant',
  'http://schemas.openid.net/pape/policies/2007/06/phishing-resistant'
]);

export interface TrustedIdpSigningKey {
  /** Key identifier matching JWT header `kid` (optional if single key configured). */
  kid?: string;
  /** Cryptographic algorithm bound explicitly to this key. */
  alg: 'RS256' | 'ES256' | 'HS256';
  /** PEM public key for RS256/ES256. */
  publicKeyPem?: string;
  /** Standard JWK public key for RS256/ES256. */
  jwk?: JsonWebKey;
  /** Shared HMAC secret (>= 32 bytes) strictly for server-trusted HS256 IdP assertions. */
  sharedSecret?: string;
}

export interface PrivilegedMfaVerifierConfig {
  /** Exact allowlist of trusted OIDC / IdP issuer URLs (`iss`). */
  trustedIssuers: readonly string[];
  /** Expected JWT audience (`aud`) representing Curriculum Server control plane. */
  expectedAudience: string;
  /** Trusted cryptographic verification keys (PEM, JWK, or server-only HS256 secret). */
  keys: readonly TrustedIdpSigningKey[];
  /** Allowed clock skew in seconds for `exp`/`nbf`/`iat` (default 30, max 120). */
  clockSkewSeconds?: number;
  /** Optional custom audit recorder (in addition to TamperEvidentAuditService). */
  onAuditEvent?: (event: PrivilegedMfaAuditEvidence) => void;
}

export interface VerifiedPrivilegedMfaEvidence {
  readonly assuranceLevel: MfaAssuranceLevel;
  readonly issuer: string;
  readonly audience: string;
  readonly subject: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly amr: readonly string[];
  readonly acr: string | null;
  readonly authTime: number;
  readonly authTimeIso: string;
  readonly freshnessSeconds: number;
  readonly expiresAt: number;
  readonly jti: string | null;
  readonly keyId: string | null;
  readonly algorithm: 'RS256' | 'ES256' | 'HS256';
  readonly evidenceHash: string;
  readonly verifiedAt: string;
}

export interface PrivilegedMfaAuditEvidence {
  readonly outcome: 'ALLOW' | 'DENY';
  readonly operationClass: PrivilegedMfaOperationClass;
  readonly requiredLevel: MfaAssuranceLevel;
  readonly achievedLevel: MfaAssuranceLevel | null;
  readonly failureCode: string | null;
  readonly failureReason: string | null;
  readonly actorEmail: string;
  readonly issuer: string | null;
  readonly audience: string | null;
  readonly subject: string | null;
  readonly amr: readonly string[];
  readonly acr: string | null;
  readonly authTimeIso: string | null;
  readonly freshnessSeconds: number | null;
  readonly jti: string | null;
  readonly keyId: string | null;
  readonly endpoint: string;
  readonly timestamp: string;
}

export type PrivilegedMfaVerificationOutcome =
  | { readonly ok: true; readonly evidence: VerifiedPrivilegedMfaEvidence }
  | {
      readonly ok: false;
      readonly code:
        | 'MFA_VERIFIER_UNCONFIGURED'
        | 'MFA_ASSERTION_REQUIRED'
        | 'MFA_CLIENT_BOOLEAN_REJECTED'
        | 'MFA_TOKEN_MALFORMED'
        | 'MFA_UNSUPPORTED_ALG'
        | 'MFA_UNKNOWN_KEY_ID'
        | 'MFA_SIGNATURE_INVALID'
        | 'MFA_UNTRUSTED_ISSUER'
        | 'MFA_AUDIENCE_MISMATCH'
        | 'MFA_ASSERTION_EXPIRED'
        | 'MFA_ASSERTION_NOT_YET_VALID'
        | 'MFA_SUBJECT_REQUIRED'
        | 'MFA_EMAIL_UNVERIFIED'
        | 'MFA_IDENTITY_MISMATCH'
        | 'MFA_AUTH_TIME_REQUIRED'
        | 'MFA_AUTH_TIME_STALE'
        | 'MFA_ASSURANCE_INSUFFICIENT';
      readonly message: string;
      readonly httpStatus: 401 | 403 | 503;
      readonly achievedLevel?: MfaAssuranceLevel;
    };

function base64UrlDecode(segment: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new Error('INVALID_BASE64URL');
  }
  const padLen = (4 - (segment.length % 4)) % 4;
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  return Buffer.from(padded, 'base64');
}

function resolvePublicKey(key: TrustedIdpSigningKey): KeyObject {
  if (key.publicKeyPem) {
    return createPublicKey(key.publicKeyPem);
  }
  if (key.jwk) {
    return createPublicKey({ key: key.jwk, format: 'jwk' });
  }
  throw new Error('MFA_PUBLIC_KEY_MISSING');
}

function verifyJwtSignature(
  signingInput: string,
  signatureBytes: Buffer,
  alg: 'RS256' | 'ES256' | 'HS256',
  key: TrustedIdpSigningKey
): boolean {
  if (key.alg !== alg) return false;

  if (alg === 'HS256') {
    if (!key.sharedSecret || key.sharedSecret.length < 32) return false;
    const expected = createHmac('sha256', key.sharedSecret).update(signingInput, 'utf8').digest();
    return expected.length === signatureBytes.length && timingSafeEqual(expected, signatureBytes);
  }

  const pubKey = resolvePublicKey(key);
  if (alg === 'RS256') {
    const verifier = createVerify('RSA-SHA256');
    verifier.update(signingInput, 'utf8');
    verifier.end();
    return verifier.verify(pubKey, signatureBytes);
  }

  if (alg === 'ES256') {
    const verifier = createVerify('SHA256');
    verifier.update(signingInput, 'utf8');
    verifier.end();
    return verifier.verify({ key: pubKey, dsaEncoding: 'ieee-p1363' }, signatureBytes);
  }

  return false;
}

/**
 * Classifies verified OIDC `amr` and `acr` claims into NIST-aligned assurance levels.
 * Never trusts custom boolean flags like `mfa: true` or `mfa_verified: true`.
 */
export function classifyMfaAssuranceLevel(
  amr: readonly string[],
  acr: string | null
): MfaAssuranceLevel {
  const normalizedAmr = new Set(amr.map(v => v.trim().toLowerCase()).filter(Boolean));
  const normalizedAcr = acr ? acr.trim().toLowerCase() : '';

  const hasHardwareAmr = [...normalizedAmr].some(v => AAL3_HARDWARE_AMR_VALUES.has(v));
  const hasAal3Acr = normalizedAcr !== '' && AAL3_ACR_VALUES.has(normalizedAcr);
  if (hasHardwareAmr || hasAal3Acr) {
    return 'AAL3_HARDWARE_MFA_FRESH';
  }

  const hasMfaAmr = [...normalizedAmr].some(v => AAL2_AMR_VALUES.has(v));
  const hasAal2Acr = normalizedAcr !== '' && AAL2_ACR_VALUES.has(normalizedAcr);
  if (hasMfaAmr || hasAal2Acr) {
    return 'AAL2_PRIVILEGED_MFA';
  }

  return 'AAL1_ORDINARY';
}

export function meetsAssuranceLevel(
  achieved: MfaAssuranceLevel,
  required: MfaAssuranceLevel
): boolean {
  return ASSURANCE_RANK[achieved] >= ASSURANCE_RANK[required];
}

/**
 * Detects client-supplied boolean MFA spoofing attempts in headers or body.
 */
export function detectClientSuppliedMfaBoolean(req: {
  headers?: Record<string, unknown>;
  body?: unknown;
}): boolean {
  const headers = req.headers || {};
  const forbiddenHeaders = ['x-mfa-verified', 'x-mfa-passed', 'x-mfa-assurance', 'x-mfa'];
  for (const h of forbiddenHeaders) {
    const val = headers[h];
    if (val !== undefined && String(val).trim() !== '') {
      return true;
    }
  }
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    const body = req.body as Record<string, unknown>;
    if (
      body.mfa === true ||
      body.mfaVerified === true ||
      body.mfa_verified === true ||
      body.mfaPassed === true
    ) {
      return true;
    }
  }
  return false;
}

export class PrivilegedMfaAssuranceVerifier {
  private readonly trustedIssuers: Set<string>;
  private readonly expectedAudience: string;
  private readonly keys: readonly TrustedIdpSigningKey[];
  private readonly clockSkewSeconds: number;
  private readonly onAuditEvent?: (event: PrivilegedMfaAuditEvidence) => void;

  constructor(config: PrivilegedMfaVerifierConfig | null) {
    if (!config || !config.expectedAudience?.trim() || config.trustedIssuers.length === 0 || config.keys.length === 0) {
      this.trustedIssuers = new Set();
      this.expectedAudience = '';
      this.keys = [];
      this.clockSkewSeconds = 30;
      this.onAuditEvent = config?.onAuditEvent;
      return;
    }
    this.trustedIssuers = new Set(config.trustedIssuers.map(i => i.trim()).filter(Boolean));
    this.expectedAudience = config.expectedAudience.trim();
    this.keys = [...config.keys];
    this.clockSkewSeconds = Math.min(120, Math.max(0, Math.floor(config.clockSkewSeconds ?? 30)));
    this.onAuditEvent = config.onAuditEvent;
  }

  isConfigured(): boolean {
    return this.trustedIssuers.size > 0 && this.expectedAudience.length > 0 && this.keys.length > 0;
  }

  recordAudit(event: PrivilegedMfaAuditEvidence): void {
    TamperEvidentAuditService.logPlatformAction({
      actor: event.actorEmail || 'unknown',
      actorRole: 'super_admin',
      tenantId: 'platform_control_plane',
      action: `privileged_mfa.${event.operationClass}.${event.outcome.toLowerCase()}`,
      target: event.endpoint || event.operationClass,
      result: event.outcome === 'ALLOW' ? 'SUCCESS' : 'BLOCKED',
      outcome: event.outcome === 'ALLOW' ? 'SUCCESS' : 'BLOCKED',
      details: JSON.stringify({
        operationClass: event.operationClass,
        requiredLevel: event.requiredLevel,
        achievedLevel: event.achievedLevel,
        failureCode: event.failureCode,
        issuer: event.issuer,
        audience: event.audience,
        subject: event.subject,
        amr: event.amr,
        acr: event.acr,
        authTimeIso: event.authTimeIso,
        freshnessSeconds: event.freshnessSeconds,
        jti: event.jti,
        keyId: event.keyId
      }),
      ipAddress: UNKNOWN_CLIENT_IP
    });
    this.onAuditEvent?.(event);
  }

  verifyAssertion(input: {
    assertionJwt: string | null | undefined;
    operationClass: PrivilegedMfaOperationClass;
    expectedEmail?: string;
    endpoint?: string;
    nowSeconds?: number;
  }): PrivilegedMfaVerificationOutcome {
    const policy = PRIVILEGED_MFA_OPERATION_POLICY[input.operationClass];
    const now = Math.floor(input.nowSeconds ?? Date.now() / 1000);
    const endpoint = input.endpoint || input.operationClass;
    const actorEmail = (input.expectedEmail || 'unknown').trim().toLowerCase();

    const fail = (
      code: Extract<PrivilegedMfaVerificationOutcome, { ok: false }>['code'],
      message: string,
      httpStatus: 401 | 403 | 503,
      partial?: {
        achievedLevel?: MfaAssuranceLevel;
        issuer?: string | null;
        audience?: string | null;
        subject?: string | null;
        amr?: readonly string[];
        acr?: string | null;
        authTimeIso?: string | null;
        freshnessSeconds?: number | null;
        jti?: string | null;
        keyId?: string | null;
      }
    ): PrivilegedMfaVerificationOutcome => {
      this.recordAudit({
        outcome: 'DENY',
        operationClass: input.operationClass,
        requiredLevel: policy.minimumAssuranceLevel,
        achievedLevel: partial?.achievedLevel ?? null,
        failureCode: code,
        failureReason: message,
        actorEmail,
        issuer: partial?.issuer ?? null,
        audience: partial?.audience ?? null,
        subject: partial?.subject ?? null,
        amr: partial?.amr ?? [],
        acr: partial?.acr ?? null,
        authTimeIso: partial?.authTimeIso ?? null,
        freshnessSeconds: partial?.freshnessSeconds ?? null,
        jti: partial?.jti ?? null,
        keyId: partial?.keyId ?? null,
        endpoint,
        timestamp: new Date(now * 1000).toISOString()
      });
      return {
        ok: false,
        code,
        message,
        httpStatus,
        ...(partial?.achievedLevel ? { achievedLevel: partial.achievedLevel } : {})
      };
    };

    if (!this.isConfigured()) {
      return fail(
        'MFA_VERIFIER_UNCONFIGURED',
        'Privileged MFA identity provider verification is not configured; privileged operation fails closed.',
        503
      );
    }

    const token = typeof input.assertionJwt === 'string' ? input.assertionJwt.trim() : '';
    if (!token) {
      return fail(
        'MFA_ASSERTION_REQUIRED',
        `A cryptographically verified IdP MFA assertion (${policy.minimumAssuranceLevel}) is required for '${input.operationClass}'.`,
        403
      );
    }

    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(p => !p)) {
      return fail('MFA_TOKEN_MALFORMED', 'MFA assertion must be a compact three-segment JWT.', 401);
    }

    let header: Record<string, unknown>;
    let payload: Record<string, unknown>;
    let signatureBytes: Buffer;
    try {
      header = JSON.parse(base64UrlDecode(parts[0]).toString('utf8')) as Record<string, unknown>;
      payload = JSON.parse(base64UrlDecode(parts[1]).toString('utf8')) as Record<string, unknown>;
      signatureBytes = base64UrlDecode(parts[2]);
    } catch {
      return fail('MFA_TOKEN_MALFORMED', 'MFA assertion header, payload, or signature could not be decoded.', 401);
    }

    const alg = typeof header.alg === 'string' ? header.alg.trim() : '';
    if (alg !== 'RS256' && alg !== 'ES256' && alg !== 'HS256') {
      return fail(
        'MFA_UNSUPPORTED_ALG',
        `JWT signing algorithm '${alg || 'none'}' is rejected; only RS256, ES256, or configured HS256 are permitted.`,
        401
      );
    }

    const kid = typeof header.kid === 'string' && header.kid.trim() ? header.kid.trim() : null;
    const candidateKeys = kid
      ? this.keys.filter(k => k.kid === kid && k.alg === alg)
      : this.keys.filter(k => !k.kid && k.alg === alg);
    if (candidateKeys.length === 0) {
      return fail(
        'MFA_UNKNOWN_KEY_ID',
        `No trusted IdP signing key matches kid='${kid ?? 'default'}' and alg='${alg}'.`,
        401,
        { keyId: kid }
      );
    }

    const signingInput = `${parts[0]}.${parts[1]}`;
    const signatureValid = candidateKeys.some(key => {
      try {
        return verifyJwtSignature(signingInput, signatureBytes, alg, key);
      } catch {
        return false;
      }
    });
    if (!signatureValid) {
      return fail('MFA_SIGNATURE_INVALID', 'MFA assertion cryptographic signature verification failed.', 401, {
        keyId: kid
      });
    }

    const iss = typeof payload.iss === 'string' ? payload.iss.trim() : '';
    const audRaw = payload.aud;
    const audList = typeof audRaw === 'string'
      ? [audRaw.trim()]
      : Array.isArray(audRaw)
        ? audRaw.filter((a): a is string => typeof a === 'string').map(a => a.trim())
        : [];
    const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    const emailVerified = payload.email_verified === true;
    const jti = typeof payload.jti === 'string' && payload.jti.trim() ? payload.jti.trim() : null;
    const amr = Array.isArray(payload.amr)
      ? payload.amr.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim().toLowerCase())
      : [];
    const acr = typeof payload.acr === 'string' && payload.acr.trim() ? payload.acr.trim() : null;
    const exp = typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? Math.floor(payload.exp) : null;
    const nbf = typeof payload.nbf === 'number' && Number.isFinite(payload.nbf) ? Math.floor(payload.nbf) : null;
    const iat = typeof payload.iat === 'number' && Number.isFinite(payload.iat) ? Math.floor(payload.iat) : null;
    const authTime = typeof payload.auth_time === 'number' && Number.isFinite(payload.auth_time)
      ? Math.floor(payload.auth_time)
      : null;

    const achievedLevel = classifyMfaAssuranceLevel(amr, acr);
    const authTimeIso = authTime !== null ? new Date(authTime * 1000).toISOString() : null;
    const freshnessSeconds = authTime !== null ? Math.max(0, now - authTime) : null;
    const partial = {
      achievedLevel,
      issuer: iss || null,
      audience: audList.join(',') || null,
      subject: sub || null,
      amr,
      acr,
      authTimeIso,
      freshnessSeconds,
      jti,
      keyId: kid
    };

    if (!iss || !this.trustedIssuers.has(iss)) {
      return fail('MFA_UNTRUSTED_ISSUER', `MFA assertion issuer '${iss || 'missing'}' is not trusted.`, 401, partial);
    }

    if (!audList.includes(this.expectedAudience)) {
      return fail(
        'MFA_AUDIENCE_MISMATCH',
        `MFA assertion audience does not include expected audience '${this.expectedAudience}'.`,
        401,
        partial
      );
    }

    if (exp === null || exp <= now - this.clockSkewSeconds) {
      return fail('MFA_ASSERTION_EXPIRED', 'MFA assertion has expired or lacks a valid exp claim.', 401, partial);
    }

    if (nbf !== null && nbf > now + this.clockSkewSeconds) {
      return fail('MFA_ASSERTION_NOT_YET_VALID', 'MFA assertion is not yet valid (nbf in future).', 401, partial);
    }

    if (iat !== null && iat > now + this.clockSkewSeconds) {
      return fail('MFA_ASSERTION_NOT_YET_VALID', 'MFA assertion iat claim is in the future.', 401, partial);
    }

    if (!sub) {
      return fail('MFA_SUBJECT_REQUIRED', 'MFA assertion must include a non-empty sub claim.', 401, partial);
    }

    if (policy.requireEmailVerified && (!email || !emailVerified)) {
      return fail('MFA_EMAIL_UNVERIFIED', 'Privileged MFA assertion requires a verified email claim (email_verified=true).', 403, partial);
    }

    if (input.expectedEmail && email !== input.expectedEmail.trim().toLowerCase()) {
      return fail(
        'MFA_IDENTITY_MISMATCH',
        'MFA assertion email does not match the authenticated privileged administrator identity.',
        403,
        partial
      );
    }

    if (authTime === null || authTime <= 0 || authTime > now + this.clockSkewSeconds) {
      return fail(
        'MFA_AUTH_TIME_REQUIRED',
        'Privileged MFA assertion must include a valid auth_time claim from the identity provider.',
        403,
        partial
      );
    }

    const ageSeconds = now - authTime;
    if (ageSeconds > policy.maxAuthTimeAgeSeconds) {
      return fail(
        'MFA_AUTH_TIME_STALE',
        `MFA authentication is stale (${ageSeconds}s old; maximum allowed for '${input.operationClass}' is ${policy.maxAuthTimeAgeSeconds}s). Step-up re-authentication required.`,
        403,
        partial
      );
    }

    if (!meetsAssuranceLevel(achievedLevel, policy.minimumAssuranceLevel)) {
      return fail(
        'MFA_ASSURANCE_INSUFFICIENT',
        `Assurance level '${achievedLevel}' does not satisfy required '${policy.minimumAssuranceLevel}' for '${input.operationClass}'.`,
        403,
        partial
      );
    }

    const verifiedAt = new Date(now * 1000).toISOString();
    const evidenceHash = createHash('sha256')
      .update(JSON.stringify({ iss, aud: this.expectedAudience, sub, email, amr, acr, authTime, jti, achievedLevel }), 'utf8')
      .digest('hex');

    const evidence: VerifiedPrivilegedMfaEvidence = {
      assuranceLevel: achievedLevel,
      issuer: iss,
      audience: this.expectedAudience,
      subject: sub,
      email,
      emailVerified,
      amr,
      acr,
      authTime,
      authTimeIso: authTimeIso!,
      freshnessSeconds: Math.max(0, ageSeconds),
      expiresAt: exp,
      jti,
      keyId: kid,
      algorithm: alg,
      evidenceHash,
      verifiedAt
    };

    this.recordAudit({
      outcome: 'ALLOW',
      operationClass: input.operationClass,
      requiredLevel: policy.minimumAssuranceLevel,
      achievedLevel,
      failureCode: null,
      failureReason: null,
      actorEmail: email || actorEmail,
      issuer: iss,
      audience: this.expectedAudience,
      subject: sub,
      amr,
      acr,
      authTimeIso: evidence.authTimeIso,
      freshnessSeconds: evidence.freshnessSeconds,
      jti,
      keyId: kid,
      endpoint,
      timestamp: verifiedAt
    });

    return { ok: true, evidence };
  }
}

/**
 * Loads the production privileged MFA verifier from environment variables.
 * Fails closed (unconfigured verifier) if trusted issuers, expected audience,
 * or cryptographic verification keys are missing or malformed.
 */
export function createProductionPrivilegedMfaVerifier(
  env: NodeJS.ProcessEnv = process.env
): PrivilegedMfaAssuranceVerifier {
  const rawIssuers = (env.PRIVILEGED_MFA_TRUSTED_ISSUERS || '').trim();
  const expectedAudience = (env.PRIVILEGED_MFA_EXPECTED_AUDIENCE || '').trim();
  const keys: TrustedIdpSigningKey[] = [];

  if (env.PRIVILEGED_MFA_JWKS_JSON?.trim()) {
    try {
      const parsed = JSON.parse(env.PRIVILEGED_MFA_JWKS_JSON) as { keys?: Array<JsonWebKey & { kid?: string; alg?: string }> };
      for (const jwk of Array.isArray(parsed?.keys) ? parsed.keys : []) {
        const alg = jwk.alg === 'ES256' || jwk.kty === 'EC' ? 'ES256' : 'RS256';
        keys.push({ kid: typeof jwk.kid === 'string' ? jwk.kid : undefined, alg, jwk });
      }
    } catch {
      return new PrivilegedMfaAssuranceVerifier(null);
    }
  }

  if (env.PRIVILEGED_MFA_PUBLIC_KEY_PEM?.trim()) {
    const alg = env.PRIVILEGED_MFA_PUBLIC_KEY_ALG === 'ES256' ? 'ES256' : 'RS256';
    keys.push({
      kid: env.PRIVILEGED_MFA_KEY_ID?.trim() || undefined,
      alg,
      publicKeyPem: env.PRIVILEGED_MFA_PUBLIC_KEY_PEM.replace(/\\n/g, '\n')
    });
  }

  const trustedIssuers = rawIssuers.split(',').map(v => v.trim()).filter(Boolean);
  if (trustedIssuers.length === 0 || !expectedAudience || keys.length === 0) {
    return new PrivilegedMfaAssuranceVerifier(null);
  }

  return new PrivilegedMfaAssuranceVerifier({
    trustedIssuers,
    expectedAudience,
    keys
  });
}

/**
 * Express middleware factory enforcing privileged MFA step-up assurance on top of
 * an authenticated platform administrator session.
 */
export function createPrivilegedMfaMiddleware(
  getVerifier: () => PrivilegedMfaAssuranceVerifier,
  operationClass: PrivilegedMfaOperationClass
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const verifier = getVerifier();
    const actorEmail =
      String((req as any).tenantContext?.email || (req as any).trustedTenantContext?.email || '').trim().toLowerCase();

    const headerAssertion = typeof req.headers['x-privileged-mfa-assertion'] === 'string'
      ? req.headers['x-privileged-mfa-assertion'].trim()
      : '';

    // Explicitly reject client-supplied boolean MFA flags (e.g. x-mfa-verified: true or body.mfa: true)
    if (detectClientSuppliedMfaBoolean({ headers: req.headers as Record<string, unknown>, body: req.body })) {
      const policy = PRIVILEGED_MFA_OPERATION_POLICY[operationClass];
      verifier.recordAudit({
        outcome: 'DENY',
        operationClass,
        requiredLevel: policy.minimumAssuranceLevel,
        achievedLevel: null,
        failureCode: 'MFA_CLIENT_BOOLEAN_REJECTED',
        failureReason: 'Client-supplied MFA boolean headers or payload flags are untrusted and rejected.',
        actorEmail: actorEmail || 'unknown',
        issuer: null,
        audience: null,
        subject: null,
        amr: [],
        acr: null,
        authTimeIso: null,
        freshnessSeconds: null,
        jti: null,
        keyId: null,
        endpoint: req.originalUrl || req.path,
        timestamp: new Date().toISOString()
      });
      res.status(403).json({
        success: false,
        code: 'MFA_CLIENT_BOOLEAN_REJECTED',
        error: 'Client-supplied MFA flags are not accepted. Supply a cryptographically verified IdP MFA assertion.',
        correlationId: (req as any).correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }

    const result = verifier.verifyAssertion({
      assertionJwt: headerAssertion,
      operationClass,
      expectedEmail: actorEmail || undefined,
      endpoint: req.originalUrl || req.path
    });

    if (result.ok === false) {
      res.status(result.httpStatus).json({
        success: false,
        code: result.code,
        error: result.message,
        operationClass,
        requiredAssuranceLevel: PRIVILEGED_MFA_OPERATION_POLICY[operationClass].minimumAssuranceLevel,
        ...(result.achievedLevel ? { achievedAssuranceLevel: result.achievedLevel } : {}),
        correlationId: (req as any).correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }

    (req as any).privilegedMfaEvidence = Object.freeze(result.evidence);
    next();
  };
}
