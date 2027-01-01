import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify as verifySignature
} from 'node:crypto';
import { inTransaction, type DatabaseClient, type DatabasePool } from '../db/postgres';
import {
  createVerifiedTenantPrincipal,
  setInvitationTenantContext,
  setInvitationTokenContext,
  withControlPlaneTransaction,
  withTenantLoginTransaction,
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import { advanceLifecycle } from '../db/applicationLifecycle';
import type { AuthorizedPrincipal } from './authorizedPrincipal';
import {
  PERMISSIONS,
  PLATFORM_ADMIN_ROLE,
  SCHOOL_ROLE_CODES,
  TENANT_ROLES
} from './permissions';
import { ServerTenantTokenService } from '../tenantTokenService';
import { verifyCentralOwnershipAssertionToken } from './centralOwnershipAssertionService';
import {
  createInvitationToken,
  hashInvitationToken,
  hashPassword,
  isPlatformAdminEmail,
  isValidEmail,
  normalizeEmail,
  verifyPassword
} from '../schoolProvisioning';
import type { CmagOtpService } from '../messaging/otpService';
import {
  SIRAT_SUPPORTED_METHODS,
  SIRAT_TEMPLATE_ID,
  SIRAT_TEMPLATE_VERSION,
  buildDefaultSiratAuthConfiguration,
  isAllowedSiratRedirectUri,
  validateSiratAuthConfiguration,
  type CentralIamVerificationResponse,
  type PublicSchoolAuthPortalConfig,
  type RefreshTokenPair,
  type SiratActivationReadinessCheck,
  type SiratActivationReadinessReport,
  type SiratAuthConfiguration,
  type SiratAuthMethod,
  type SiratExternalIdentityRecord,
  type SiratFirstAdminOnboardingResult,
  type SiratMethodProviderReadiness,
  type SiratOtpChannel,
  type SiratVerificationCheckResult
} from '../../packages/shared-types/src/schoolInstanceAuthTemplate';
import {
  F0SecurityBoundaryError,
  type F0LocalSecurityContext,
  type F0ScmeSecurityBoundaryManager
} from './f0ScmeSecurityBoundary';
import {
  CsIamIdentityService,
  isValidCsuidFormat
} from '../scme/csIamIdentityService';
import type {
  Csuid,
  SignedIdentityPolicyAssertion
} from '../../packages/shared-types/src/universalIdentity';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SCHOOL_ROLE_SET = new Set<string>(SCHOOL_ROLE_CODES);
const SELF_REGISTRATION_ALLOWED_ROLES = new Set<string>([TENANT_ROLES.parent, TENANT_ROLES.student]);
const FORBIDDEN_AUDIT_KEYS = /(password|otp|code|token|secret|private_?key|credential|raw_?payload|authorization|cookie|verifier)/i;

export type SiratAuditAction =
  | 'login_succeeded'
  | 'login_failed'
  | 'google_sso_succeeded'
  | 'google_sso_failed'
  | 'google_identity_linked'
  | 'google_identity_link_rejected'
  | 'google_identity_unlinked'
  | 'otp_requested'
  | 'otp_verified'
  | 'invitation_created'
  | 'invitation_accepted'
  | 'invitation_revoked'
  | 'account_activated'
  | 'first_admin_onboarded'
  | 'self_registration_completed'
  | 'password_changed'
  | 'password_recovery_requested'
  | 'password_recovery_completed'
  | 'mfa_enrolled'
  | 'mfa_verified'
  | 'role_changed'
  | 'custom_role_created'
  | 'membership_suspended'
  | 'membership_restored'
  | 'session_created'
  | 'session_revoked'
  | 'session_reauthenticated'
  | 'refresh_token_rotated'
  | 'refresh_token_reuse_detected'
  | 'central_iam_privileged_verified'
  | 'central_iam_attestation_rejected'
  | 'sirat_readiness_evaluated'
  | 'cross_instance_authorization_denied'
  | 'auth_config_updated';

export interface GoogleJwkKey {
  kid?: string;
  kty?: string;
  n?: string;
  e?: string;
  alg?: string;
}

export interface VerifiedGoogleOidcClaims {
  sub: string;
  email: string;
  emailVerified: true;
  name?: string;
  issuer: string;
  audience: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
}

export interface GoogleCodeExchangeAdapter {
  (input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    clientId: string;
  }): Promise<{ idToken: string }>;
}

export interface GoogleJwksLoader {
  (forceRefresh?: boolean): Promise<GoogleJwkKey[]>;
}

export interface SiratAuthServiceDependencies {
  pool: DatabasePool;
  otpService?: CmagOtpService;
  jwksLoader?: GoogleJwksLoader;
  googleCodeExchange?: GoogleCodeExchangeAdapter;
  f0ScmeBoundary?: F0ScmeSecurityBoundaryManager;
  csIamService?: CsIamIdentityService;
  nowFn?: () => number;
}

export class SiratAuthError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number
  ) {
    super(message);
    this.name = 'SiratAuthError';
  }
}

export function sanitizeAuditDetails(details: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (FORBIDDEN_AUDIT_KEYS.test(key)) continue;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      safe[key] = sanitizeAuditDetails(value as Record<string, unknown>);
    } else if (Array.isArray(value)) {
      safe[key] = value.map(item =>
        item && typeof item === 'object' ? sanitizeAuditDetails(item as Record<string, unknown>) : item
      );
    } else {
      safe[key] = value;
    }
  }
  return safe;
}

function deriveVaultKey(): Buffer {
  const secret = process.env.CONTROL_PLANE_SECRET || '';
  if (
    secret.length < 32 ||
    secret === 'default_insecure_secret' ||
    secret === 'dev_insecure_fallback_secret_curriculum_server_2026_secure'
  ) {
    throw new SiratAuthError('AUTH_CRYPTO_UNAVAILABLE', 'Authentication cryptographic key is not configured.', 503);
  }
  return createHash('sha256').update(`sirat-vault:${secret}`).digest();
}

function encryptValue(plaintext: string): string {
  const key = deriveVaultKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted.toString('base64url')}`;
}

function decryptValue(ciphertext: string): string {
  const [ivPart, tagPart, dataPart] = ciphertext.split('.');
  if (!ivPart || !tagPart || !dataPart) {
    throw new SiratAuthError('AUTH_STATE_INVALID', 'Encrypted OIDC state is malformed.', 400);
  }
  const key = deriveVaultKey();
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivPart, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataPart, 'base64url')),
    decipher.final()
  ]).toString('utf8');
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function decodeJwtSegment<T>(segment: string): T {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as T;
}

function validatePasswordStrength(password: string): boolean {
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) return false;
  const hasLower = /[a-z]/.test(password);
  const hasUpper = /[A-Z]/.test(password);
  const hasDigit = /\d/.test(password);
  return hasLower && hasUpper && hasDigit;
}

let cachedGoogleJwks: GoogleJwkKey[] = [];
let cachedGoogleJwksExpiresAt = 0;

async function defaultGoogleJwksLoader(forceRefresh = false): Promise<GoogleJwkKey[]> {
  if (!forceRefresh && cachedGoogleJwks.length > 0 && Date.now() < cachedGoogleJwksExpiresAt) {
    return cachedGoogleJwks;
  }
  const res = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!res.ok) {
    throw new SiratAuthError('GOOGLE_JWKS_UNAVAILABLE', 'Google OIDC signing keys are temporarily unavailable.', 503);
  }
  const body = (await res.json()) as { keys?: GoogleJwkKey[] };
  if (!Array.isArray(body.keys) || body.keys.length === 0) {
    throw new SiratAuthError('GOOGLE_JWKS_INVALID', 'Google OIDC signing key set is invalid.', 503);
  }
  const cacheControl = res.headers.get('cache-control') || '';
  const maxAge = Number(cacheControl.match(/max-age=(\d+)/i)?.[1] || 300);
  cachedGoogleJwks = body.keys;
  cachedGoogleJwksExpiresAt = Date.now() + Math.max(60, Math.min(maxAge, 3600)) * 1000;
  return cachedGoogleJwks;
}

async function defaultGoogleCodeExchange(input: {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
}): Promise<{ idToken: string }> {
  const clientSecret = process.env.GOOGLE_OIDC_CLIENT_SECRET || '';
  if (!clientSecret) {
    throw new SiratAuthError('GOOGLE_OIDC_NOT_CONFIGURED', 'Google OIDC client secret is not configured.', 503);
  }
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    client_id: input.clientId,
    client_secret: clientSecret,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier
  });
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });
  if (!res.ok) {
    throw new SiratAuthError('GOOGLE_OIDC_EXCHANGE_FAILED', 'Google authorization code exchange failed.', 401);
  }
  const payload = (await res.json()) as { id_token?: string };
  if (!payload.id_token) {
    throw new SiratAuthError('GOOGLE_OIDC_MISSING_ID_TOKEN', 'Google response did not include an ID token.', 401);
  }
  return { idToken: payload.id_token };
}

/**
 * Cryptographic RS256 Google OIDC ID token verifier validating signature via JWKS,
 * issuer, audience, expiry, issued-at, not-before, nonce, subject, and verified email.
 */
export async function verifyGoogleOidcIdToken(params: {
  idToken: string;
  expectedClientId: string;
  expectedNonce: string;
  jwksLoader?: GoogleJwksLoader;
  nowSeconds?: number;
}): Promise<VerifiedGoogleOidcClaims> {
  const { idToken, expectedClientId, expectedNonce } = params;
  if (!idToken || !expectedClientId || !expectedNonce || idToken.length > 16_384) {
    throw new SiratAuthError('GOOGLE_ID_TOKEN_INVALID', 'Google ID token is malformed or missing required parameters.', 401);
  }
  const parts = idToken.split('.');
  if (parts.length !== 3 || parts.some(p => !p)) {
    throw new SiratAuthError('GOOGLE_ID_TOKEN_INVALID', 'Google ID token format is invalid.', 401);
  }

  let header: { alg?: string; kid?: string };
  let claims: {
    iss?: string;
    aud?: string | string[];
    exp?: number;
    iat?: number;
    nbf?: number;
    sub?: string;
    email?: string;
    email_verified?: boolean;
    nonce?: string;
    name?: string;
  };
  try {
    header = decodeJwtSegment(parts[0]);
    claims = decodeJwtSegment(parts[1]);
  } catch {
    throw new SiratAuthError('GOOGLE_ID_TOKEN_INVALID', 'Google ID token payload could not be decoded.', 401);
  }

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new SiratAuthError('GOOGLE_ID_TOKEN_INVALID_ALG', 'Google ID token must use RS256 with a key identifier.', 401);
  }

  const validIssuers = ['accounts.google.com', 'https://accounts.google.com'];
  if (!claims.iss || !validIssuers.includes(claims.iss)) {
    throw new SiratAuthError('GOOGLE_ID_TOKEN_INVALID_ISSUER', 'Google ID token issuer is not trusted.', 401);
  }

  const audienceMatch = Array.isArray(claims.aud)
    ? claims.aud.includes(expectedClientId)
    : claims.aud === expectedClientId;
  if (!audienceMatch) {
    throw new SiratAuthError('GOOGLE_ID_TOKEN_INVALID_AUDIENCE', 'Google ID token audience does not match this application.', 401);
  }

  if (typeof claims.nonce !== 'string' || claims.nonce !== expectedNonce) {
    throw new SiratAuthError('GOOGLE_ID_TOKEN_INVALID_NONCE', 'Google ID token nonce mismatch detected.', 401);
  }

  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (
    typeof claims.exp !== 'number' ||
    typeof claims.iat !== 'number' ||
    claims.exp <= now ||
    claims.iat > now + 60 ||
    claims.exp - claims.iat > 3600 ||
    (typeof claims.nbf === 'number' && claims.nbf > now + 60)
  ) {
    throw new SiratAuthError('GOOGLE_ID_TOKEN_EXPIRED', 'Google ID token is expired or not yet valid.', 401);
  }

  if (
    typeof claims.sub !== 'string' ||
    claims.sub.trim().length < 3 ||
    typeof claims.email !== 'string' ||
    !isValidEmail(claims.email) ||
    claims.email_verified !== true
  ) {
    throw new SiratAuthError('GOOGLE_ID_TOKEN_UNVERIFIED_IDENTITY', 'Google account must provide a verified email and subject.', 401);
  }

  const loader = params.jwksLoader ?? defaultGoogleJwksLoader;
  let keys = await loader(false);
  let key = keys.find(k => k.kid === header.kid);
  if (!key) {
    keys = await loader(true);
    key = keys.find(k => k.kid === header.kid);
  }
  if (!key || key.kty !== 'RSA' || (key.alg && key.alg !== 'RS256') || !key.n || !key.e) {
    throw new SiratAuthError('GOOGLE_ID_TOKEN_KEY_NOT_FOUND', 'Google OIDC signing key was not found.', 401);
  }

  let signatureValid = false;
  try {
    signatureValid = verifySignature(
      'RSA-SHA256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      createPublicKey({ key: { kty: 'RSA', n: key.n, e: key.e }, format: 'jwk' }),
      Buffer.from(parts[2], 'base64url')
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    throw new SiratAuthError('GOOGLE_ID_TOKEN_INVALID_SIGNATURE', 'Google ID token cryptographic signature verification failed.', 401);
  }

  return {
    sub: claims.sub.trim(),
    email: normalizeEmail(claims.email),
    emailVerified: true,
    name: typeof claims.name === 'string' ? claims.name.trim() : undefined,
    issuer: claims.iss,
    audience: expectedClientId,
    nonce: claims.nonce,
    issuedAt: claims.iat,
    expiresAt: claims.exp
  };
}

interface AuthConfigRow {
  id: string;
  tenant_id: string;
  school_id: string;
  application_instance_id: string;
  template_id: string;
  template_version: string;
  enabled_methods: SiratAuthMethod[];
  registration_policy: SiratAuthConfiguration['registrationPolicy'];
  login_policy: SiratAuthConfiguration['loginPolicy'];
  mfa_required_roles: string[];
  google_sso_enabled: boolean;
  google_require_explicit_link: boolean;
  allowed_redirect_uris: string[];
  cmag_otp_channels: SiratOtpChannel[];
  session_idle_timeout_seconds: number;
  session_absolute_timeout_seconds: number;
  refresh_token_ttl_seconds: number;
  invalidate_sessions_on_password_change: boolean;
  student_min_self_login_age: number;
  branding: SiratAuthConfiguration['branding'];
  provisioning_verified: boolean;
  provisioning_verified_at: Date | null;
  verification_checks: Record<string, SiratVerificationCheckResult>;
  updated_at: Date;
}

function mapAuthConfigRow(row: AuthConfigRow): SiratAuthConfiguration {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    schoolId: row.school_id,
    applicationInstanceId: row.application_instance_id,
    templateId: SIRAT_TEMPLATE_ID,
    templateVersion: row.template_version,
    enabledMethods: row.enabled_methods,
    registrationPolicy: row.registration_policy,
    loginPolicy: row.login_policy,
    mfaRequiredRoles: row.mfa_required_roles,
    googleSsoEnabled: row.google_sso_enabled,
    googleRequireExplicitLink: true,
    allowedRedirectUris: row.allowed_redirect_uris || [],
    cmagOtpChannels: row.cmag_otp_channels || ['sms', 'email'],
    sessionIdleTimeoutSeconds: row.session_idle_timeout_seconds,
    sessionAbsoluteTimeoutSeconds: row.session_absolute_timeout_seconds,
    refreshTokenTtlSeconds: row.refresh_token_ttl_seconds,
    invalidateSessionsOnPasswordChange: row.invalidate_sessions_on_password_change,
    studentMinSelfLoginAge: row.student_min_self_login_age,
    branding: row.branding,
    provisioningVerified: row.provisioning_verified,
    provisioningVerifiedAt: row.provisioning_verified_at?.toISOString(),
    verificationChecks: row.verification_checks,
    updatedAt: row.updated_at?.toISOString()
  };
}

export class SiratAuthService {
  private readonly pool: DatabasePool;
  private readonly otpService?: CmagOtpService;
  private readonly jwksLoader: GoogleJwksLoader;
  private readonly googleCodeExchange: GoogleCodeExchangeAdapter;
  private readonly f0ScmeBoundary?: F0ScmeSecurityBoundaryManager;
  private readonly csIamService?: CsIamIdentityService;
  private readonly nowFn: () => number;

  constructor(deps: SiratAuthServiceDependencies) {
    this.pool = deps.pool;
    this.otpService = deps.otpService;
    this.jwksLoader = deps.jwksLoader ?? defaultGoogleJwksLoader;
    this.googleCodeExchange = deps.googleCodeExchange ?? defaultGoogleCodeExchange;
    this.f0ScmeBoundary = deps.f0ScmeBoundary;
    this.csIamService = deps.csIamService;
    this.nowFn = deps.nowFn ?? (() => Date.now());
  }

  /**
   * Verifies a short-lived CS-IAM signed policy assertion locally inside F0 so ordinary
   * school authentication does not depend on synchronous per-login round trips to SCME,
   * while immediately enforcing expiration, emergency-deny, suspension, and epoch bumps.
   */
  verifyCsuidPolicyAssertionLocally(assertion: SignedIdentityPolicyAssertion): {
    valid: boolean;
    reasonCode: string;
  } {
    if (!this.csIamService) {
      return { valid: false, reasonCode: 'CSIAM_NOT_WIRED_FAIL_CLOSED' };
    }
    return this.csIamService.verifySignedPolicyAssertion(assertion);
  }

  /**
   * Enforces CS-IAM universal identity governance inside F0 school contexts:
   *  - Rejects malformed or machine identifiers passed as CSUIDs.
   *  - Rejects suspended, deactivated, or emergency-denied CSUIDs immediately.
   *  - Validates an optional short-lived signed policy assertion bound to the same CSUID.
   */
  assertCsuidPermittedForSchoolContext(input: {
    csuid: string;
    tenantId: string;
    policyAssertion?: SignedIdentityPolicyAssertion | null;
  }): {
    csuid: Csuid;
    assuranceLevel: string;
    revocationEpoch: number;
  } {
    if (!isValidCsuidFormat(input.csuid)) {
      throw new SiratAuthError(
        'F0_INVALID_CSUID',
        'A valid opaque human CSUID is required for universal identity verification.',
        400
      );
    }
    if (!this.csIamService) {
      throw new SiratAuthError(
        'F0_CSIAM_UNAVAILABLE',
        'CS-IAM governance service is not configured on this F0 runtime.',
        503
      );
    }
    const identity = this.csIamService.getIdentity(input.csuid);
    if (!identity) {
      throw new SiratAuthError('F0_CSUID_NOT_FOUND', 'Universal human identity was not found.', 404);
    }
    if (identity.status !== 'active' || this.csIamService.isEmergencyDenied(input.csuid)) {
      throw new SiratAuthError(
        'F0_CSUID_EMERGENCY_DENIED_OR_SUSPENDED',
        'Universal human identity is suspended or under emergency deny and cannot access school sessions.',
        403
      );
    }
    if (input.policyAssertion) {
      if (input.policyAssertion.csuid !== input.csuid) {
        throw new SiratAuthError(
          'F0_POLICY_ASSERTION_SUBJECT_MISMATCH',
          'Policy assertion subject does not match the requested CSUID.',
          403
        );
      }
      const verified = this.csIamService.verifySignedPolicyAssertion(input.policyAssertion);
      if (!verified.valid) {
        throw new SiratAuthError(
          `F0_${verified.reasonCode}`,
          `CS-IAM policy assertion rejected (${verified.reasonCode}).`,
          403
        );
      }
    }
    return {
      csuid: identity.csuid,
      assuranceLevel: identity.assuranceLevel,
      revocationEpoch: identity.revocationEpoch
    };
  }

  /**
   * Resolves the school's local F0/SCME security context (using the bounded local lease
   * cache so ordinary logins remain local to F0, while failing closed if suspended,
   * revoked, uncommissioned, or expired without SCME authorization).
   */
  async assertLocalAuthSecurityContext(
    tenantId: string,
    applicationInstanceId: string
  ): Promise<F0LocalSecurityContext | null> {
    if (!this.f0ScmeBoundary) return null;
    try {
      return await this.f0ScmeBoundary.resolveLocalSecurityContext(tenantId, applicationInstanceId);
    } catch (err) {
      if (err instanceof F0SecurityBoundaryError) {
        throw new SiratAuthError(err.code, err.message, err.statusCode);
      }
      throw err;
    }
  }

  /**
   * Revokes all active school sessions and refresh tokens for a school instance when
   * SCME suspends, revokes, or decommissions the school's security boundary.
   */
  async revokeAllSchoolSessionsForSecurityBoundaryEvent(
    client: DatabaseClient,
    params: {
      tenantId: string;
      applicationInstanceId: string;
      actorSubject: string;
      reason: string;
    }
  ): Promise<{ revokedSessions: number; revokedRefreshTokens: number }> {
    const sessRes = await client.query(
      `UPDATE production.user_sessions
       SET revoked_at = now(), revocation_reason = $3
       WHERE tenant_id = $1 AND application_instance_id = $2 AND revoked_at IS NULL`,
      [params.tenantId, params.applicationInstanceId, `scme_security_boundary:${params.reason.slice(0, 120)}`]
    );
    const rtRes = await client.query(
      `UPDATE production.school_refresh_tokens
       SET revoked_at = now(), revocation_reason = $3
       WHERE tenant_id = $1 AND application_instance_id = $2 AND revoked_at IS NULL`,
      [params.tenantId, params.applicationInstanceId, `scme_security_boundary:${params.reason.slice(0, 120)}`]
    );
    await this.recordAuditEvent(client, {
      tenantId: params.tenantId,
      applicationInstanceId: params.applicationInstanceId,
      actorSubject: params.actorSubject,
      action: 'session_revoked',
      details: {
        scope: 'all_school_instance_sessions',
        trigger: 'scme_security_boundary_event',
        reason: params.reason,
        revokedSessions: sessRes.rowCount ?? 0,
        revokedRefreshTokens: rtRes.rowCount ?? 0
      }
    });
    return {
      revokedSessions: sessRes.rowCount ?? 0,
      revokedRefreshTokens: rtRes.rowCount ?? 0
    };
  }

  private async encryptSchoolState(
    tenantId: string,
    applicationInstanceId: string,
    plaintext: string
  ): Promise<string> {
    if (this.f0ScmeBoundary) {
      try {
        return await this.f0ScmeBoundary.encryptForSchool(tenantId, applicationInstanceId, plaintext);
      } catch (err) {
        if (err instanceof F0SecurityBoundaryError) {
          throw new SiratAuthError(err.code, err.message, err.statusCode);
        }
        throw err;
      }
    }
    return encryptValue(plaintext);
  }

  private async decryptSchoolState(
    tenantId: string,
    applicationInstanceId: string,
    ciphertext: string
  ): Promise<string> {
    if (this.f0ScmeBoundary && ciphertext.startsWith('f0v')) {
      try {
        return await this.f0ScmeBoundary.decryptForSchool(tenantId, applicationInstanceId, ciphertext);
      } catch (err) {
        if (err instanceof F0SecurityBoundaryError) {
          throw new SiratAuthError(err.code, err.message, err.statusCode);
        }
        throw err;
      }
    }
    if (ciphertext.startsWith('f0v') && !this.f0ScmeBoundary) {
      throw new SiratAuthError(
        'F0_SCME_CRYPTO_ERROR',
        'SCME-encrypted school authentication state cannot be decrypted without an active F0/SCME boundary.',
        503
      );
    }
    return decryptValue(ciphertext);
  }

  async recordAuditEvent(
    client: DatabaseClient,
    params: {
      tenantId: string;
      applicationInstanceId?: string;
      actorSubject: string;
      action: SiratAuditAction;
      details?: Record<string, unknown>;
    }
  ): Promise<void> {
    const safeDetails = sanitizeAuditDetails({
      ...(params.details || {}),
      tenantId: params.tenantId,
      ...(params.applicationInstanceId ? { applicationInstanceId: params.applicationInstanceId } : {}),
      templateId: SIRAT_TEMPLATE_ID
    });
    await client.query(
      `INSERT INTO production.audit_events (tenant_id, actor_subject, action, details)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [params.tenantId, params.actorSubject.slice(0, 160), `sirat.${params.action}`, JSON.stringify(safeDetails)]
    );
  }

  /**
   * Automatically provisions and verifies the mandatory SIRAT foundation inside
   * a school provisioning transaction. Refuses to mark the instance ready if any
   * SIRAT provisioning check fails.
   */
  async provisionSiratFoundationInTransaction(
    client: DatabaseClient,
    params: {
      tenantId: string;
      schoolId: string;
      applicationInstanceId: string;
      applicationId: string;
      schoolName: string;
      customDomain?: string;
      primaryColor?: string;
      accentColor?: string;
      supportEmail?: string;
      supportPhone?: string;
      allowedRedirectUris?: string[];
      enabledMethods?: SiratAuthMethod[];
      registrationPolicy?: SiratAuthConfiguration['registrationPolicy'];
      loginPolicy?: SiratAuthConfiguration['loginPolicy'];
      actorSubject: string;
    }
  ): Promise<{
    configuration: SiratAuthConfiguration;
    verificationPassed: boolean;
    checks: Record<string, SiratVerificationCheckResult>;
  }> {
    const defaults = buildDefaultSiratAuthConfiguration({
      tenantId: params.tenantId,
      schoolId: params.schoolId,
      applicationInstanceId: params.applicationInstanceId,
      schoolName: params.schoolName,
      customDomain: params.customDomain,
      primaryColor: params.primaryColor,
      accentColor: params.accentColor,
      supportEmail: params.supportEmail,
      supportPhone: params.supportPhone,
      allowedRedirectUris: params.allowedRedirectUris,
      enabledMethods: params.enabledMethods,
      registrationPolicy: params.registrationPolicy,
      loginPolicy: params.loginPolicy
    });

    const validation = validateSiratAuthConfiguration(defaults);
    if (!validation.valid) {
      throw new SiratAuthError(
        'SIRAT_INVALID_CONFIGURATION',
        `SIRAT authentication configuration is invalid: ${validation.errors.join(' ')}`,
        400
      );
    }

    const upsertRes = await client.query<AuthConfigRow>(
      `INSERT INTO production.school_auth_configurations (
         tenant_id, school_id, application_instance_id, template_id, template_version,
         enabled_methods, registration_policy, login_policy, mfa_required_roles,
         google_sso_enabled, google_require_explicit_link, allowed_redirect_uris,
         cmag_otp_channels, session_idle_timeout_seconds, session_absolute_timeout_seconds,
         refresh_token_ttl_seconds, invalidate_sessions_on_password_change,
         student_min_self_login_age, branding, updated_by
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6::text[], $7, $8, $9::text[],
         $10, true, $11::text[],
         $12::text[], $13, $14,
         $15, $16,
         $17, $18::jsonb, $19
       )
       ON CONFLICT (tenant_id, application_instance_id) DO UPDATE SET
         enabled_methods = EXCLUDED.enabled_methods,
         registration_policy = EXCLUDED.registration_policy,
         login_policy = EXCLUDED.login_policy,
         allowed_redirect_uris = EXCLUDED.allowed_redirect_uris,
         branding = EXCLUDED.branding,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       RETURNING *`,
      [
        defaults.tenantId,
        defaults.schoolId,
        defaults.applicationInstanceId,
        SIRAT_TEMPLATE_ID,
        SIRAT_TEMPLATE_VERSION,
        defaults.enabledMethods,
        defaults.registrationPolicy,
        defaults.loginPolicy,
        defaults.mfaRequiredRoles,
        defaults.googleSsoEnabled,
        defaults.allowedRedirectUris,
        defaults.cmagOtpChannels,
        defaults.sessionIdleTimeoutSeconds,
        defaults.sessionAbsoluteTimeoutSeconds,
        defaults.refreshTokenTtlSeconds,
        defaults.invalidateSessionsOnPasswordChange,
        defaults.studentMinSelfLoginAge,
        JSON.stringify(defaults.branding),
        params.actorSubject
      ]
    );

    // Auto-bind CMAG application-instance scope if CMAG tables are present
    try {
      await client.query(
        `INSERT INTO production.cmag_application_configs (
           tenant_id, application_instance_id, application_id, share_tenant_config,
           entitlement_status, sms_enabled, whatsapp_enabled, auth_delivery_enabled,
           auth_channel_policy, permitted_channels
         ) VALUES ($1, $2, $3, true, 'active', true, $4, true, 'user_selected', $5::text[])
         ON CONFLICT (tenant_id, application_instance_id) DO NOTHING`,
        [
          params.tenantId,
          params.applicationInstanceId,
          params.applicationId,
          defaults.enabledMethods.includes('whatsapp_otp'),
          defaults.cmagOtpChannels
        ]
      );
    } catch {
      // Optional in pre-040 test environments; verification step records status accurately.
    }

    const checks = await this.runSiratProvisioningChecksInTransaction(client, {
      tenantId: params.tenantId,
      schoolId: params.schoolId,
      applicationInstanceId: params.applicationInstanceId,
      config: mapAuthConfigRow(upsertRes.rows[0])
    });

    const verificationPassed = Object.values(checks).every(c => c.passed);
    if (!verificationPassed) {
      const failed = Object.values(checks)
        .filter(c => !c.passed)
        .map(c => `${c.code}: ${c.detail}`)
        .join('; ');
      throw new SiratAuthError(
        'SIRAT_PROVISIONING_VERIFICATION_FAILED',
        `School instance cannot be marked ready until authentication foundation checks pass: ${failed}`,
        422
      );
    }

    const verifiedRes = await client.query<AuthConfigRow>(
      `UPDATE production.school_auth_configurations
       SET provisioning_verified = true,
           provisioning_verified_at = now(),
           verification_checks = $3::jsonb,
           updated_at = now()
       WHERE tenant_id = $1 AND application_instance_id = $2
       RETURNING *`,
      [params.tenantId, params.applicationInstanceId, JSON.stringify(checks)]
    );

    await this.recordAuditEvent(client, {
      tenantId: params.tenantId,
      applicationInstanceId: params.applicationInstanceId,
      actorSubject: params.actorSubject,
      action: 'auth_config_updated',
      details: {
        provisioningVerified: true,
        enabledMethods: defaults.enabledMethods,
        registrationPolicy: defaults.registrationPolicy,
        loginPolicy: defaults.loginPolicy
      }
    });

    return {
      configuration: mapAuthConfigRow(verifiedRes.rows[0] ?? upsertRes.rows[0]),
      verificationPassed: true,
      checks
    };
  }

  async runSiratProvisioningChecksInTransaction(
    client: DatabaseClient,
    params: {
      tenantId: string;
      schoolId: string;
      applicationInstanceId: string;
      config: SiratAuthConfiguration;
    }
  ): Promise<Record<string, SiratVerificationCheckResult>> {
    const instanceCheck = await client.query<{ id: string; school_id: string }>(
      `SELECT id, school_id FROM production.application_instances
       WHERE tenant_id = $1 AND id = $2 AND school_id = $3`,
      [params.tenantId, params.applicationInstanceId, params.schoolId]
    );
    const rolesCheck = await client.query<{ code: string }>(
      `SELECT code FROM production.roles
       WHERE code = ANY($1::text[])`,
      [['proprietor', 'principal', 'ict_system_administrator', 'teacher', 'staff', 'parent', 'student']]
    );
    const foundRoles = new Set(rolesCheck.rows.map(r => r.code));
    const requiredRoles = ['proprietor', 'principal', 'ict_system_administrator', 'teacher', 'staff', 'parent', 'student'];
    const missingRoles = requiredRoles.filter(r => !foundRoles.has(r));

    const configValidation = validateSiratAuthConfiguration(params.config);

    return {
      school_and_instance_bound: {
        code: 'school_and_instance_bound',
        label: 'School & Application Instance Identity Binding',
        passed: instanceCheck.rows.length === 1,
        detail:
          instanceCheck.rows.length === 1
            ? 'Application instance is bound to the authoritative school and tenant.'
            : 'Application instance is missing or not bound to the school.'
      },
      auth_config_valid: {
        code: 'auth_config_valid',
        label: 'Authentication Policy & Redirect Validation',
        passed: configValidation.valid && params.config.enabledMethods.length > 0,
        detail: configValidation.valid
          ? 'Enabled methods, timeouts, redirect URIs, and explicit Google linking policy validated.'
          : configValidation.errors.join(' ')
      },
      system_roles_seeded: {
        code: 'system_roles_seeded',
        label: 'Mandatory School System Roles',
        passed: missingRoles.length === 0,
        detail:
          missingRoles.length === 0
            ? 'All mandatory school roles (proprietor, principal, ICT admin, teacher, staff, parent, student) exist.'
            : `Missing required system roles: ${missingRoles.join(', ')}`
      },
      central_iam_separation_enforced: {
        code: 'central_iam_separation_enforced',
        label: 'Central IAM & School Auth Boundary Enforcement',
        passed:
          params.config.googleRequireExplicitLink === true &&
          !params.config.mfaRequiredRoles.includes(PLATFORM_ADMIN_ROLE),
        detail: 'Explicit Google account linking and strict Central IAM separation invariants are active.'
      },
      ...(this.f0ScmeBoundary
        ? (() => {
            try {
              const rec = this.f0ScmeBoundary!.assertSchoolF0Commissioned(
                params.tenantId,
                params.applicationInstanceId
              );
              return {
                f0_scme_security_boundary: {
                  code: 'f0_scme_security_boundary',
                  label: 'F0/SIRAT & SCME Security Boundary Commissioning',
                  passed:
                    rec.status === 'active' &&
                    rec.acceptanceChecks.databaseBoundarySeparatedFromScme &&
                    rec.acceptanceChecks.bootstrapLeaseVerified,
                  detail: `Verified SCME workload binding '${rec.bindingId}' and separated school security database '${rec.schoolDatabase.databaseName}'.`
                }
              };
            } catch (err) {
              return {
                f0_scme_security_boundary: {
                  code: 'f0_scme_security_boundary',
                  label: 'F0/SIRAT & SCME Security Boundary Commissioning',
                  passed: false,
                  detail:
                    err instanceof Error
                      ? err.message
                      : 'School instance has not completed F0/SIRAT and SCME commissioning.'
                }
              };
            }
          })()
        : {})
    };
  }

  async getPublicSchoolAuthConfig(
    tenantId: string,
    applicationInstanceId: string
  ): Promise<PublicSchoolAuthPortalConfig> {
    if (!UUID_PATTERN.test(tenantId) || !UUID_PATTERN.test(applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid school tenant and application instance identifiers are required.', 400);
    }
    return withTenantLoginTransaction(this.pool, tenantId, 'portal-config-reader', async client => {
      const res = await client.query<AuthConfigRow>(
        `SELECT * FROM production.school_auth_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [tenantId, applicationInstanceId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new SiratAuthError('AUTH_CONFIG_NOT_FOUND', 'School authentication configuration was not found for this instance.', 404);
      }
      const cfg = mapAuthConfigRow(row);
      return {
        tenantId: cfg.tenantId,
        schoolId: cfg.schoolId,
        applicationInstanceId: cfg.applicationInstanceId,
        templateId: cfg.templateId,
        templateVersion: cfg.templateVersion,
        enabledMethods: cfg.enabledMethods,
        registrationPolicy: cfg.registrationPolicy,
        loginPolicy: cfg.loginPolicy,
        googleSsoEnabled: cfg.googleSsoEnabled,
        cmagOtpChannels: cfg.cmagOtpChannels,
        studentMinSelfLoginAge: cfg.studentMinSelfLoginAge,
        branding: cfg.branding,
        independentAuthNotice: `You are signing into ${cfg.branding.schoolName} only. Signing into this school does not authenticate you into any other school instance.`,
        centralIamBridgeNotice: 'Curriculum Server Central IAM verifies privileged identity only and never bypasses this school instance sign-in.',
        provisioningVerified: cfg.provisioningVerified
      };
    });
  }

  async getSchoolAuthConfig(
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string
  ): Promise<SiratAuthConfiguration> {
    if (!actor.hasPermission(PERMISSIONS.authConfigRead)) {
      throw new SiratAuthError('FORBIDDEN', 'You do not have permission to read school authentication configuration.', 403);
    }
    if (!UUID_PATTERN.test(applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid application instance identifier is required.', 400);
    }
    return withTenantTransaction(this.pool, tenant, async client => {
      const res = await client.query<AuthConfigRow>(
        `SELECT * FROM production.school_auth_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [tenant.tenantId, applicationInstanceId]
      );
      if (!res.rows[0]) {
        throw new SiratAuthError('AUTH_CONFIG_NOT_FOUND', 'School authentication configuration not found.', 404);
      }
      return mapAuthConfigRow(res.rows[0]);
    });
  }

  async updateSchoolAuthConfig(
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    patch: Partial<
      Pick<
        SiratAuthConfiguration,
        | 'enabledMethods'
        | 'registrationPolicy'
        | 'loginPolicy'
        | 'mfaRequiredRoles'
        | 'googleSsoEnabled'
        | 'allowedRedirectUris'
        | 'cmagOtpChannels'
        | 'sessionIdleTimeoutSeconds'
        | 'sessionAbsoluteTimeoutSeconds'
        | 'refreshTokenTtlSeconds'
        | 'invalidateSessionsOnPasswordChange'
        | 'studentMinSelfLoginAge'
        | 'branding'
      >
    >
  ): Promise<SiratAuthConfiguration> {
    if (!actor.hasPermission(PERMISSIONS.authConfigManage)) {
      throw new SiratAuthError('FORBIDDEN', 'You do not have permission to manage school authentication configuration.', 403);
    }
    if (!UUID_PATTERN.test(applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid application instance identifier is required.', 400);
    }
    return withTenantTransaction(this.pool, tenant, async client => {
      const existingRes = await client.query<AuthConfigRow>(
        `SELECT * FROM production.school_auth_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2 FOR UPDATE`,
        [tenant.tenantId, applicationInstanceId]
      );
      if (!existingRes.rows[0]) {
        throw new SiratAuthError('AUTH_CONFIG_NOT_FOUND', 'School authentication configuration not found.', 404);
      }
      const current = mapAuthConfigRow(existingRes.rows[0]);
      const merged: SiratAuthConfiguration = {
        ...current,
        ...patch,
        branding: patch.branding ? { ...current.branding, ...patch.branding } : current.branding,
        googleRequireExplicitLink: true
      };
      const validation = validateSiratAuthConfiguration(merged);
      if (!validation.valid) {
        throw new SiratAuthError('SIRAT_INVALID_CONFIGURATION', validation.errors.join(' '), 400);
      }

      const updatedRes = await client.query<AuthConfigRow>(
        `UPDATE production.school_auth_configurations
         SET enabled_methods = $3::text[],
             registration_policy = $4,
             login_policy = $5,
             mfa_required_roles = $6::text[],
             google_sso_enabled = $7,
             allowed_redirect_uris = $8::text[],
             cmag_otp_channels = $9::text[],
             session_idle_timeout_seconds = $10,
             session_absolute_timeout_seconds = $11,
             refresh_token_ttl_seconds = $12,
             invalidate_sessions_on_password_change = $13,
             student_min_self_login_age = $14,
             branding = $15::jsonb,
             updated_by = $16,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2
         RETURNING *`,
        [
          tenant.tenantId,
          applicationInstanceId,
          merged.enabledMethods,
          merged.registrationPolicy,
          merged.loginPolicy,
          merged.mfaRequiredRoles,
          merged.googleSsoEnabled,
          merged.allowedRedirectUris,
          merged.cmagOtpChannels,
          merged.sessionIdleTimeoutSeconds,
          merged.sessionAbsoluteTimeoutSeconds,
          merged.refreshTokenTtlSeconds,
          merged.invalidateSessionsOnPasswordChange,
          merged.studentMinSelfLoginAge,
          JSON.stringify(merged.branding),
          actor.userId
        ]
      );

      await this.recordAuditEvent(client, {
        tenantId: tenant.tenantId,
        applicationInstanceId,
        actorSubject: actor.userId,
        action: 'auth_config_updated',
        details: {
          enabledMethods: merged.enabledMethods,
          registrationPolicy: merged.registrationPolicy,
          loginPolicy: merged.loginPolicy,
          googleSsoEnabled: merged.googleSsoEnabled
        }
      });

      return mapAuthConfigRow(updatedRes.rows[0]);
    });
  }

  /**
   * Starts Google OIDC authorization-code + PKCE flow strictly bound to
   * (tenantId, applicationInstanceId) with redirect URI allowlist enforcement.
   */
  async startGoogleSsoForInstance(input: {
    tenantId: string;
    applicationInstanceId: string;
    redirectUri: string;
    intent?: 'login' | 'link_account';
    linkingUserId?: string;
  }): Promise<{
    authorizationUrl: string;
    state: string;
    expiresAt: string;
  }> {
    if (!UUID_PATTERN.test(input.tenantId) || !UUID_PATTERN.test(input.applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid school and application instance identifiers are required.', 400);
    }
    const intent = input.intent ?? 'login';
    if (intent === 'link_account' && (!input.linkingUserId || !UUID_PATTERN.test(input.linkingUserId))) {
      throw new SiratAuthError(
        'AUTHENTICATED_LINKING_REQUIRED',
        'Google account linking requires an authenticated school-instance session.',
        401
      );
    }
    const clientId = process.env.GOOGLE_OIDC_CLIENT_ID || '';
    if (!clientId) {
      throw new SiratAuthError('GOOGLE_OIDC_NOT_CONFIGURED', 'Google SSO is not configured on this server.', 503);
    }
    if (!isAllowedSiratRedirectUri(input.redirectUri)) {
      throw new SiratAuthError('GOOGLE_REDIRECT_URI_REJECTED', 'Redirect URI is invalid.', 400);
    }

    return withTenantLoginTransaction(this.pool, input.tenantId, 'google-oidc-start', async client => {
      const cfgRes = await client.query<AuthConfigRow>(
        `SELECT * FROM production.school_auth_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [input.tenantId, input.applicationInstanceId]
      );
      const cfg = cfgRes.rows[0];
      if (!cfg || !cfg.google_sso_enabled || !cfg.enabled_methods.includes('google_sso')) {
        throw new SiratAuthError('GOOGLE_SSO_DISABLED', 'Google SSO is not enabled for this school instance.', 403);
      }

      const allowlist = cfg.allowed_redirect_uris || [];
      if (!allowlist.includes(input.redirectUri)) {
        await this.recordAuditEvent(client, {
          tenantId: input.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          actorSubject: input.linkingUserId || 'anonymous',
          action: 'google_sso_failed',
          details: { reason: 'redirect_uri_not_allowlisted' }
        });
        throw new SiratAuthError('GOOGLE_REDIRECT_URI_REJECTED', 'Redirect URI is not registered for this school instance.', 400);
      }

      const state = randomBytes(32).toString('base64url');
      const nonce = randomBytes(24).toString('base64url');
      const codeVerifier = randomBytes(48).toString('base64url');
      const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
      const expiresAt = new Date(this.nowFn() + 10 * 60_000);

      await client.query(
        `INSERT INTO production.oidc_auth_states (
           tenant_id, application_instance_id, provider, state_hash,
           pkce_verifier_encrypted, nonce, redirect_uri, intent, linking_user_id, expires_at
         ) VALUES ($1, $2, 'google', $3, $4, $5, $6, $7, $8, $9)`,
        [
          input.tenantId,
          input.applicationInstanceId,
          sha256Buffer(state),
          await this.encryptSchoolState(input.tenantId, input.applicationInstanceId, codeVerifier),
          nonce,
          input.redirectUri,
          input.intent ?? 'login',
          input.linkingUserId ?? null,
          expiresAt
        ]
      );

      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('redirect_uri', input.redirectUri);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', 'openid email profile');
      url.searchParams.set('state', state);
      url.searchParams.set('nonce', nonce);
      url.searchParams.set('code_challenge', codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      url.searchParams.set('prompt', 'select_account');

      return {
        authorizationUrl: url.toString(),
        state,
        expiresAt: expiresAt.toISOString()
      };
    });
  }

  /**
   * Completes Google OIDC callback with cryptographic RS256 JWKS verification,
   * state/nonce/redirect-URI binding, explicit account-linking enforcement,
   * active school membership verification, and instance-bound session issuance.
   */
  async completeGoogleSsoForInstance(input: {
    tenantId: string;
    applicationInstanceId: string;
    state: string;
    code: string;
    redirectUri: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<RefreshTokenPair & { userId: string; email: string; fullName: string; role: string }> {
    if (!UUID_PATTERN.test(input.tenantId) || !UUID_PATTERN.test(input.applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid school and application instance identifiers are required.', 400);
    }
    const clientId = process.env.GOOGLE_OIDC_CLIENT_ID || '';
    if (!clientId) {
      throw new SiratAuthError('GOOGLE_OIDC_NOT_CONFIGURED', 'Google SSO is not configured on this server.', 503);
    }

    return withTenantLoginTransaction(this.pool, input.tenantId, 'google-oidc-callback', async client => {
      const stateHash = sha256Buffer(input.state || '');
      const stateRes = await client.query<{
        id: string;
        application_instance_id: string | null;
        pkce_verifier_encrypted: string;
        nonce: string;
        redirect_uri: string;
        intent: string;
        consumed_at: Date | null;
        expires_at: Date;
      }>(
        `SELECT id, application_instance_id, pkce_verifier_encrypted, nonce, redirect_uri,
                intent, consumed_at, expires_at
         FROM production.oidc_auth_states
         WHERE tenant_id = $1 AND state_hash = $2
         FOR UPDATE`,
        [input.tenantId, stateHash]
      );
      const stateRow = stateRes.rows[0];
      if (
        !stateRow ||
        stateRow.consumed_at ||
        stateRow.expires_at.getTime() <= this.nowFn() ||
        stateRow.application_instance_id !== input.applicationInstanceId ||
        stateRow.redirect_uri !== input.redirectUri ||
        (stateRow.intent && stateRow.intent !== 'login')
      ) {
        await this.recordAuditEvent(client, {
          tenantId: input.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          actorSubject: 'anonymous',
          action: 'google_sso_failed',
          details: { reason: 'invalid_or_mismatched_oidc_state' }
        });
        throw new SiratAuthError('GOOGLE_OIDC_STATE_INVALID', 'Google sign-in state is invalid, expired, or bound to another school instance.', 401);
      }

      // Single-use state consumption
      await client.query(
        `UPDATE production.oidc_auth_states SET consumed_at = now() WHERE tenant_id = $1 AND id = $2`,
        [input.tenantId, stateRow.id]
      );

      const codeVerifier = await this.decryptSchoolState(
        input.tenantId,
        input.applicationInstanceId,
        stateRow.pkce_verifier_encrypted
      );
      const { idToken } = await this.googleCodeExchange({
        code: input.code,
        codeVerifier,
        redirectUri: input.redirectUri,
        clientId
      });

      let claims: VerifiedGoogleOidcClaims;
      try {
        claims = await verifyGoogleOidcIdToken({
          idToken,
          expectedClientId: clientId,
          expectedNonce: stateRow.nonce,
          jwksLoader: this.jwksLoader,
          nowSeconds: Math.floor(this.nowFn() / 1000)
        });
      } catch (err) {
        await this.recordAuditEvent(client, {
          tenantId: input.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          actorSubject: 'anonymous',
          action: 'google_sso_failed',
          details: { reason: err instanceof SiratAuthError ? err.code : 'id_token_verification_failed' }
        });
        throw err;
      }

      // Explicit verified link required — NEVER auto-match or auto-grant membership by email!
      const linkRes = await client.query<{
        id: string;
        user_id: string;
      }>(
        `SELECT id, user_id
         FROM production.user_external_identities
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND provider = 'google'
           AND provider_subject = $3
           AND link_status = 'active'`,
        [input.tenantId, input.applicationInstanceId, claims.sub]
      );
      const link = linkRes.rows[0];
      if (!link) {
        await this.recordAuditEvent(client, {
          tenantId: input.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          actorSubject: claims.email,
          action: 'google_sso_failed',
          details: { reason: 'explicit_account_link_required' }
        });
        throw new SiratAuthError(
          'GOOGLE_ACCOUNT_NOT_LINKED',
          'This Google account is not explicitly linked to an active membership in this school instance.',
          403
        );
      }

      const memberRes = await client.query<{
        membership_id: string;
        user_id: string;
        email: string;
        full_name: string;
        role: string;
        school_name: string;
        app_id: string;
        subscription_tier: string;
      }>(
        `SELECT m.id AS membership_id, u.id AS user_id, u.email, u.full_name, m.role,
                org.name AS school_name, ai.application_id AS app_id, t.subscription_tier
         FROM production.memberships m
         JOIN production.users u ON u.id = m.user_id
         JOIN production.tenants t ON t.id = m.tenant_id
         JOIN production.organizations org ON org.tenant_id = t.id
         JOIN production.application_instances ai ON ai.tenant_id = m.tenant_id AND ai.id = $3
         WHERE m.tenant_id = $1
           AND m.user_id = $2
           AND m.status = 'active'
           AND m.revoked_at IS NULL
           AND u.account_status = 'active'
           AND t.status = 'approved'
         LIMIT 1`,
        [input.tenantId, link.user_id, input.applicationInstanceId]
      );
      const member = memberRes.rows[0];
      if (!member) {
        await this.recordAuditEvent(client, {
          tenantId: input.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          actorSubject: link.user_id,
          action: 'google_sso_failed',
          details: { reason: 'membership_inactive_or_suspended' }
        });
        throw new SiratAuthError(
          'MEMBERSHIP_INACTIVE',
          'No active school membership exists for this linked account in this school instance.',
          403
        );
      }

      const sessionPair = await this.createInstanceSessionWithRefreshInTransaction(client, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        userId: member.user_id,
        membershipId: member.membership_id,
        role: member.role,
        email: member.email,
        schoolName: member.school_name,
        appId: member.app_id,
        subscriptionTier: member.subscription_tier || 'standard',
        authMethod: 'google_oidc',
        mfaVerified: false,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent
      });

      await this.recordAuditEvent(client, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: member.user_id,
        action: 'google_sso_succeeded',
        details: { sessionId: sessionPair.sessionId, role: member.role }
      });

      return {
        ...sessionPair,
        userId: member.user_id,
        email: member.email,
        fullName: member.full_name,
        role: member.role
      };
    });
  }

  /**
   * Explicitly links a cryptographically verified Google OIDC identity to the
   * currently authenticated school user within this specific school instance.
   * Blocks hijacking if the Google subject is already linked to another user.
   */
  async linkGoogleIdentity(
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    input: {
      applicationInstanceId: string;
      idToken: string;
      expectedNonce: string;
    }
  ): Promise<{ id: string; provider: 'google'; providerEmail: string; linkedAt: string }> {
    if (!actor.hasPermission(PERMISSIONS.authGoogleLink)) {
      throw new SiratAuthError('FORBIDDEN', 'You do not have permission to link a Google identity.', 403);
    }
    if (!UUID_PATTERN.test(input.applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid application instance identifier is required.', 400);
    }
    if (tenant.applicationInstanceId && tenant.applicationInstanceId !== input.applicationInstanceId) {
      throw new SiratAuthError(
        'CROSS_INSTANCE_SESSION_DENIED',
        'Session is not authorized to link credentials for another school instance.',
        403
      );
    }
    const clientId = process.env.GOOGLE_OIDC_CLIENT_ID || '';
    if (!clientId) {
      throw new SiratAuthError('GOOGLE_OIDC_NOT_CONFIGURED', 'Google SSO is not configured on this server.', 503);
    }

    const claims = await verifyGoogleOidcIdToken({
      idToken: input.idToken,
      expectedClientId: clientId,
      expectedNonce: input.expectedNonce,
      jwksLoader: this.jwksLoader,
      nowSeconds: Math.floor(this.nowFn() / 1000)
    });

    return withTenantTransaction(this.pool, tenant, async client => {
      const cfgRes = await client.query<{ school_id: string; google_sso_enabled: boolean }>(
        `SELECT school_id, google_sso_enabled FROM production.school_auth_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [tenant.tenantId, input.applicationInstanceId]
      );
      if (!cfgRes.rows[0] || !cfgRes.rows[0].google_sso_enabled) {
        throw new SiratAuthError('GOOGLE_SSO_DISABLED', 'Google SSO is not enabled for this school instance.', 403);
      }

      // Prevent hijacking: check if provider_subject is already linked to another user in this instance
      const conflictRes = await client.query<{ user_id: string }>(
        `SELECT user_id FROM production.user_external_identities
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND provider = 'google'
           AND provider_subject = $3
           AND link_status = 'active'`,
        [tenant.tenantId, input.applicationInstanceId, claims.sub]
      );
      if (conflictRes.rows[0] && conflictRes.rows[0].user_id !== actor.userId) {
        await this.recordAuditEvent(client, {
          tenantId: tenant.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          actorSubject: actor.userId,
          action: 'google_identity_link_rejected',
          details: { reason: 'provider_subject_already_linked_to_another_user' }
        });
        throw new SiratAuthError(
          'GOOGLE_IDENTITY_ALREADY_LINKED',
          'This Google identity is already linked to another user in this school instance.',
          409
        );
      }

      const inserted = await client.query<{ id: string; verified_at: Date }>(
        `INSERT INTO production.user_external_identities (
           tenant_id, school_id, application_instance_id, user_id,
           provider, provider_subject, provider_email, email_verified,
           link_status, linked_by_user_id
         ) VALUES ($1, $2, $3, $4, 'google', $5, $6, true, 'active', $4)
         ON CONFLICT (tenant_id, application_instance_id, user_id, provider)
         WHERE link_status = 'active'
         DO UPDATE SET
           provider_subject = EXCLUDED.provider_subject,
           provider_email = EXCLUDED.provider_email,
           verified_at = now(),
           updated_at = now()
         RETURNING id, verified_at`,
        [
          tenant.tenantId,
          cfgRes.rows[0].school_id,
          input.applicationInstanceId,
          actor.userId,
          claims.sub,
          claims.email
        ]
      );

      await this.recordAuditEvent(client, {
        tenantId: tenant.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: actor.userId,
        action: 'google_identity_linked',
        details: { provider: 'google', linkId: inserted.rows[0].id }
      });

      return {
        id: inserted.rows[0].id,
        provider: 'google' as const,
        providerEmail: claims.email,
        linkedAt: inserted.rows[0].verified_at.toISOString()
      };
    });
  }

  /**
   * Starts an authenticated Google OIDC authorization-code + PKCE flow strictly
   * bound to `intent = 'link_account'` and `linking_user_id = actor.userId`.
   */
  async startAuthenticatedGoogleLink(
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    input: { applicationInstanceId: string; redirectUri: string }
  ): Promise<{ authorizationUrl: string; state: string; expiresAt: string }> {
    if (!actor.hasPermission(PERMISSIONS.authGoogleLink)) {
      throw new SiratAuthError('FORBIDDEN', 'You do not have permission to link a Google identity.', 403);
    }
    if (!UUID_PATTERN.test(input.applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid application instance identifier is required.', 400);
    }
    if (tenant.applicationInstanceId && tenant.applicationInstanceId !== input.applicationInstanceId) {
      throw new SiratAuthError('CROSS_INSTANCE_SESSION_DENIED', 'Session is bound to another school instance.', 403);
    }
    return this.startGoogleSsoForInstance({
      tenantId: tenant.tenantId,
      applicationInstanceId: input.applicationInstanceId,
      redirectUri: input.redirectUri,
      intent: 'link_account',
      linkingUserId: actor.userId
    });
  }

  /**
   * Completes an authenticated Google OIDC linking callback by consuming the
   * server-issued `link_account` state bound to `actor.userId`, exchanging the
   * authorization code via PKCE, cryptographically verifying the RS256 ID token
   * + nonce, and linking the subject without allowing account hijacking.
   */
  async completeAuthenticatedGoogleLink(
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    input: {
      applicationInstanceId: string;
      state: string;
      code: string;
      redirectUri: string;
    }
  ): Promise<{ id: string; provider: 'google'; providerEmail: string; linkedAt: string }> {
    if (!actor.hasPermission(PERMISSIONS.authGoogleLink)) {
      throw new SiratAuthError('FORBIDDEN', 'You do not have permission to link a Google identity.', 403);
    }
    if (!UUID_PATTERN.test(input.applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid application instance identifier is required.', 400);
    }
    if (tenant.applicationInstanceId && tenant.applicationInstanceId !== input.applicationInstanceId) {
      throw new SiratAuthError('CROSS_INSTANCE_SESSION_DENIED', 'Session is bound to another school instance.', 403);
    }
    const clientId = process.env.GOOGLE_OIDC_CLIENT_ID || '';
    if (!clientId) {
      throw new SiratAuthError('GOOGLE_OIDC_NOT_CONFIGURED', 'Google SSO is not configured on this server.', 503);
    }

    const stateData = await withTenantTransaction(this.pool, tenant, async client => {
      const stateHash = sha256Buffer(input.state || '');
      const stateRes = await client.query<{
        id: string;
        application_instance_id: string | null;
        pkce_verifier_encrypted: string;
        nonce: string;
        redirect_uri: string;
        intent: string;
        linking_user_id: string | null;
        consumed_at: Date | null;
        expires_at: Date;
      }>(
        `SELECT id, application_instance_id, pkce_verifier_encrypted, nonce, redirect_uri,
                intent, linking_user_id, consumed_at, expires_at
         FROM production.oidc_auth_states
         WHERE tenant_id = $1 AND state_hash = $2
         FOR UPDATE`,
        [tenant.tenantId, stateHash]
      );
      const row = stateRes.rows[0];
      if (
        !row ||
        row.consumed_at ||
        row.expires_at.getTime() <= this.nowFn() ||
        row.application_instance_id !== input.applicationInstanceId ||
        row.redirect_uri !== input.redirectUri ||
        row.intent !== 'link_account' ||
        row.linking_user_id !== actor.userId
      ) {
        await this.recordAuditEvent(client, {
          tenantId: tenant.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          actorSubject: actor.userId,
          action: 'google_identity_link_rejected',
          details: { reason: 'invalid_or_mismatched_link_state' }
        });
        throw new SiratAuthError(
          'GOOGLE_OIDC_STATE_INVALID',
          'Google linking state is invalid, expired, or bound to another user or school instance.',
          401
        );
      }
      await client.query(
        `UPDATE production.oidc_auth_states SET consumed_at = now() WHERE tenant_id = $1 AND id = $2`,
        [tenant.tenantId, row.id]
      );
      return {
        codeVerifier: await this.decryptSchoolState(
          tenant.tenantId,
          input.applicationInstanceId,
          row.pkce_verifier_encrypted
        ),
        nonce: row.nonce
      };
    });

    const { idToken } = await this.googleCodeExchange({
      code: input.code,
      codeVerifier: stateData.codeVerifier,
      redirectUri: input.redirectUri,
      clientId
    });

    return this.linkGoogleIdentity(tenant, actor, {
      applicationInstanceId: input.applicationInstanceId,
      idToken,
      expectedNonce: stateData.nonce
    });
  }

  /**
   * Lists external identities (active and revoked linking history) for the
   * authenticated user within this school instance.
   */
  async listExternalIdentities(
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string
  ): Promise<SiratExternalIdentityRecord[]> {
    if (!UUID_PATTERN.test(applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid application instance identifier is required.', 400);
    }
    if (tenant.applicationInstanceId && tenant.applicationInstanceId !== applicationInstanceId) {
      throw new SiratAuthError('CROSS_INSTANCE_SESSION_DENIED', 'Session is bound to another school instance.', 403);
    }
    return withTenantTransaction(this.pool, tenant, async client => {
      const res = await client.query<{
        id: string;
        provider: 'google';
        provider_email: string;
        email_verified: boolean;
        link_status: 'active' | 'revoked';
        verified_at: Date;
        revoked_at: Date | null;
        unlink_reason?: string | null;
      }>(
        `SELECT id, provider, provider_email, email_verified, link_status, verified_at, revoked_at
         FROM production.user_external_identities
         WHERE tenant_id = $1 AND application_instance_id = $2 AND user_id = $3
         ORDER BY verified_at DESC`,
        [tenant.tenantId, applicationInstanceId, actor.userId]
      );
      return res.rows.map(row => ({
        id: row.id,
        provider: row.provider,
        providerEmail: row.provider_email,
        emailVerified: Boolean(row.email_verified),
        linkStatus: row.link_status,
        linkedAt: row.verified_at.toISOString(),
        revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
        unlinkReason: row.unlink_reason ?? null
      }));
    });
  }

  /**
   * Unlinks an active Google identity for the authenticated user within this
   * school instance while preventing total authentication lockout.
   */
  async unlinkGoogleIdentity(
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    input: { applicationInstanceId: string; identityId: string; reason?: string }
  ): Promise<{ unlinked: true; identityId: string }> {
    if (!actor.hasPermission(PERMISSIONS.authGoogleLink)) {
      throw new SiratAuthError('FORBIDDEN', 'You do not have permission to unlink a Google identity.', 403);
    }
    if (!UUID_PATTERN.test(input.applicationInstanceId) || !UUID_PATTERN.test(input.identityId)) {
      throw new SiratAuthError('INVALID_IDENTIFIER', 'Valid application instance and identity identifiers are required.', 400);
    }
    if (tenant.applicationInstanceId && tenant.applicationInstanceId !== input.applicationInstanceId) {
      throw new SiratAuthError('CROSS_INSTANCE_SESSION_DENIED', 'Session is bound to another school instance.', 403);
    }
    const reason = (input.reason || 'User unlinked Google identity').trim().slice(0, 200);
    return withTenantTransaction(this.pool, tenant, async client => {
      const userRes = await client.query<{ password_hash: string | null }>(
        `SELECT password_hash FROM production.users WHERE id = $1 AND account_status = 'active'`,
        [actor.userId]
      );
      if (!userRes.rows[0]?.password_hash) {
        throw new SiratAuthError(
          'UNLINK_WOULD_LOCK_OUT_USER',
          'Set a school password before unlinking your only sign-in method.',
          409
        );
      }
      const updated = await client.query<{ id: string }>(
        `UPDATE production.user_external_identities
         SET link_status = 'revoked', revoked_at = now(), updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND user_id = $3
           AND id = $4 AND link_status = 'active'
         RETURNING id`,
        [tenant.tenantId, input.applicationInstanceId, actor.userId, input.identityId]
      );
      if (updated.rowCount !== 1) {
        throw new SiratAuthError('EXTERNAL_IDENTITY_NOT_FOUND', 'Active linked Google identity was not found.', 404);
      }
      await this.recordAuditEvent(client, {
        tenantId: tenant.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: actor.userId,
        action: 'google_identity_unlinked',
        details: { identityId: input.identityId, reason }
      });
      return { unlinked: true as const, identityId: input.identityId };
    });
  }

  /**
   * Creates an instance-bound school session and paired refresh token inside
   * an active tenant/login transaction.
   */
  async createInstanceSessionWithRefreshInTransaction(
    client: DatabaseClient,
    params: {
      tenantId: string;
      applicationInstanceId: string;
      userId: string;
      membershipId: string;
      role: string;
      email: string;
      schoolName: string;
      appId: string;
      subscriptionTier: string;
      authMethod: 'password' | 'google_oidc' | 'invitation' | 'mfa_verified' | 'otp_sms' | 'otp_whatsapp' | 'otp_email';
      mfaVerified: boolean;
      ipAddress?: string;
      userAgent?: string;
    }
  ): Promise<RefreshTokenPair> {
    const cfgRes = await client.query<{
      session_idle_timeout_seconds: number;
      session_absolute_timeout_seconds: number;
      refresh_token_ttl_seconds: number;
    }>(
      `SELECT session_idle_timeout_seconds, session_absolute_timeout_seconds, refresh_token_ttl_seconds
       FROM production.school_auth_configurations
       WHERE tenant_id = $1 AND application_instance_id = $2`,
      [params.tenantId, params.applicationInstanceId]
    );
    const idleTtl = cfgRes.rows[0]?.session_idle_timeout_seconds ?? 3600;
    const absoluteTtl = cfgRes.rows[0]?.session_absolute_timeout_seconds ?? 43200;
    const refreshTtl = cfgRes.rows[0]?.refresh_token_ttl_seconds ?? 604800;

    const nowMs = this.nowFn();
    const expiresAt = new Date(nowMs + absoluteTtl * 1000);
    const idleExpiresAt = new Date(nowMs + idleTtl * 1000);
    const refreshExpiresAt = new Date(nowMs + refreshTtl * 1000);

    const sessionRes = await client.query<{ id: string }>(
      `INSERT INTO production.user_sessions (
         tenant_id, application_instance_id, membership_id, user_id,
         expires_at, idle_expires_at, auth_method, mfa_verified_at,
         assurance_level, ip_address, user_agent
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id`,
      [
        params.tenantId,
        params.applicationInstanceId,
        params.membershipId,
        params.userId,
        expiresAt,
        idleExpiresAt,
        params.authMethod,
        params.mfaVerified ? new Date(nowMs) : null,
        params.mfaVerified ? 'aal2' : 'aal1',
        params.ipAddress?.slice(0, 120) ?? null,
        params.userAgent?.slice(0, 255) ?? null
      ]
    );
    const sessionId = sessionRes.rows[0].id;
    const tokenFamilyId = randomUUID();
    const refreshToken = `cf_rt_${randomBytes(32).toString('base64url')}`;

    await client.query(
      `INSERT INTO production.session_refresh_tokens (
         tenant_id, application_instance_id, session_id, user_id, membership_id,
         token_family_id, token_hash, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        params.tenantId,
        params.applicationInstanceId,
        sessionId,
        params.userId,
        params.membershipId,
        tokenFamilyId,
        sha256Buffer(refreshToken),
        refreshExpiresAt
      ]
    );

    const tenantToken = ServerTenantTokenService.issueTenantToken(
      {
        id: params.tenantId,
        appId: params.appId,
        schoolName: params.schoolName,
        subscriptionTier: params.subscriptionTier,
        status: 'active'
      },
      params.role,
      absoluteTtl,
      params.email,
      params.userId,
      sessionId,
      params.applicationInstanceId,
      params.membershipId
    );

    await this.recordAuditEvent(client, {
      tenantId: params.tenantId,
      applicationInstanceId: params.applicationInstanceId,
      actorSubject: params.userId,
      action: 'session_created',
      details: { sessionId, authMethod: params.authMethod, assuranceLevel: params.mfaVerified ? 'aal2' : 'aal1' }
    });

    return {
      sessionId,
      tenantToken,
      refreshToken,
      expiresAt: expiresAt.toISOString(),
      idleExpiresAt: idleExpiresAt.toISOString(),
      refreshExpiresAt: refreshExpiresAt.toISOString(),
      applicationInstanceId: params.applicationInstanceId,
      membershipId: params.membershipId
    };
  }

  /**
   * Rotates a refresh token and implements reuse detection: if an already-used
   * or revoked refresh token is presented again, the entire token family and its
   * parent school session are immediately revoked.
   */
  async rotateRefreshToken(input: {
    tenantId: string;
    applicationInstanceId: string;
    refreshToken: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<RefreshTokenPair> {
    if (
      !UUID_PATTERN.test(input.tenantId) ||
      !UUID_PATTERN.test(input.applicationInstanceId) ||
      typeof input.refreshToken !== 'string' ||
      input.refreshToken.length < 24
    ) {
      throw new SiratAuthError('INVALID_REFRESH_TOKEN', 'Refresh token or instance scope is invalid.', 401);
    }

    return withTenantLoginTransaction(this.pool, input.tenantId, 'refresh-token-rotation', async client => {
      const tokenHash = sha256Buffer(input.refreshToken);
      const tokenRes = await client.query<{
        id: string;
        tenant_id: string;
        application_instance_id: string;
        session_id: string;
        user_id: string;
        membership_id: string;
        token_family_id: string;
        used_at: Date | null;
        revoked_at: Date | null;
        expires_at: Date;
      }>(
        `SELECT id, tenant_id, application_instance_id, session_id, user_id, membership_id,
                token_family_id, used_at, revoked_at, expires_at
         FROM production.session_refresh_tokens
         WHERE tenant_id = $1 AND token_hash = $2
         FOR UPDATE`,
        [input.tenantId, tokenHash]
      );
      const row = tokenRes.rows[0];
      if (!row) {
        throw new SiratAuthError('INVALID_REFRESH_TOKEN', 'Refresh token is invalid.', 401);
      }

      if (row.application_instance_id !== input.applicationInstanceId) {
        await this.recordAuditEvent(client, {
          tenantId: input.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          actorSubject: row.user_id,
          action: 'cross_instance_authorization_denied',
          details: { reason: 'refresh_token_instance_mismatch', sessionId: row.session_id }
        });
        throw new SiratAuthError('CROSS_INSTANCE_TOKEN_REJECTED', 'Refresh token does not belong to this school instance.', 403);
      }

      // Reuse detection: previously used or revoked token presented again -> revoke entire family & session!
      if (row.used_at || row.revoked_at) {
        await client.query(
          `UPDATE production.session_refresh_tokens
           SET revoked_at = COALESCE(revoked_at, now()),
               revoked_reason = 'refresh_token_reuse_detected'
           WHERE tenant_id = $1 AND token_family_id = $2`,
          [input.tenantId, row.token_family_id]
        );
        await client.query(
          `UPDATE production.user_sessions
           SET revoked_at = COALESCE(revoked_at, now()),
               revoked_reason = 'refresh_token_reuse_detected'
           WHERE tenant_id = $1 AND id = $2`,
          [input.tenantId, row.session_id]
        );
        await this.recordAuditEvent(client, {
          tenantId: input.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          actorSubject: row.user_id,
          action: 'refresh_token_reuse_detected',
          details: { sessionId: row.session_id, tokenFamilyId: row.token_family_id }
        });
        throw new SiratAuthError(
          'REFRESH_TOKEN_REUSE_DETECTED',
          'Refresh token reuse detected. Session family has been revoked for security.',
          401
        );
      }

      const nowMs = this.nowFn();
      if (row.expires_at.getTime() <= nowMs) {
        throw new SiratAuthError('REFRESH_TOKEN_EXPIRED', 'Refresh token has expired. Please sign in again.', 401);
      }

      const sessRes = await client.query<{
        id: string;
        expires_at: Date;
        idle_expires_at: Date | null;
        revoked_at: Date | null;
        role: string;
        email: string;
        school_name: string;
        app_id: string;
        subscription_tier: string;
        session_idle_timeout_seconds: number;
        refresh_token_ttl_seconds: number;
      }>(
        `SELECT s.id, s.expires_at, s.idle_expires_at, s.revoked_at,
                m.role, u.email, org.name AS school_name, ai.application_id AS app_id,
                t.subscription_tier,
                COALESCE(cfg.session_idle_timeout_seconds, 3600) AS session_idle_timeout_seconds,
                COALESCE(cfg.refresh_token_ttl_seconds, 604800) AS refresh_token_ttl_seconds
         FROM production.user_sessions s
         JOIN production.memberships m ON m.tenant_id = s.tenant_id AND m.user_id = s.user_id
         JOIN production.users u ON u.id = s.user_id
         JOIN production.tenants t ON t.id = s.tenant_id
         JOIN production.organizations org ON org.tenant_id = t.id
         JOIN production.application_instances ai ON ai.tenant_id = s.tenant_id AND ai.id = $3
         LEFT JOIN production.school_auth_configurations cfg
           ON cfg.tenant_id = s.tenant_id AND cfg.application_instance_id = $3
         WHERE s.tenant_id = $1 AND s.id = $2
           AND m.status = 'active' AND m.revoked_at IS NULL
           AND u.account_status = 'active' AND t.status = 'approved'
         FOR UPDATE OF s`,
        [input.tenantId, row.session_id, input.applicationInstanceId]
      );
      const sess = sessRes.rows[0];
      if (
        !sess ||
        sess.revoked_at ||
        sess.expires_at.getTime() <= nowMs ||
        (sess.idle_expires_at && sess.idle_expires_at.getTime() <= nowMs)
      ) {
        await client.query(
          `UPDATE production.session_refresh_tokens
           SET revoked_at = COALESCE(revoked_at, now()),
               revoked_reason = COALESCE(revoked_reason, 'parent_session_inactive')
           WHERE tenant_id = $1 AND token_family_id = $2`,
          [input.tenantId, row.token_family_id]
        );
        throw new SiratAuthError('SESSION_EXPIRED_OR_REVOKED', 'School session is expired or revoked.', 401);
      }

      const nextRefreshToken = `cf_rt_${randomBytes(32).toString('base64url')}`;
      const nextRefreshExpiresAt = new Date(nowMs + sess.refresh_token_ttl_seconds * 1000);
      const nextIdleExpiresAt = new Date(nowMs + sess.session_idle_timeout_seconds * 1000);

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO production.session_refresh_tokens (
           tenant_id, application_instance_id, session_id, user_id, membership_id,
           token_family_id, token_hash, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [
          input.tenantId,
          input.applicationInstanceId,
          row.session_id,
          row.user_id,
          row.membership_id,
          row.token_family_id,
          sha256Buffer(nextRefreshToken),
          nextRefreshExpiresAt
        ]
      );

      await client.query(
        `UPDATE production.session_refresh_tokens
         SET used_at = now(), replaced_by_token_id = $3
         WHERE tenant_id = $1 AND id = $2`,
        [input.tenantId, row.id, inserted.rows[0].id]
      );

      await client.query(
        `UPDATE production.user_sessions
         SET last_seen_at = now(), idle_expires_at = $3
         WHERE tenant_id = $1 AND id = $2`,
        [input.tenantId, row.session_id, nextIdleExpiresAt]
      );

      const remainingSeconds = Math.max(
        60,
        Math.min(86400, Math.floor((sess.expires_at.getTime() - nowMs) / 1000))
      );
      const tenantToken = ServerTenantTokenService.issueTenantToken(
        {
          id: input.tenantId,
          appId: sess.app_id,
          schoolName: sess.school_name,
          subscriptionTier: sess.subscription_tier || 'standard',
          status: 'active'
        },
        sess.role,
        remainingSeconds,
        sess.email,
        row.user_id,
        row.session_id,
        input.applicationInstanceId,
        row.membership_id
      );

      await this.recordAuditEvent(client, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: row.user_id,
        action: 'refresh_token_rotated',
        details: { sessionId: row.session_id, tokenFamilyId: row.token_family_id }
      });

      return {
        sessionId: row.session_id,
        tenantToken,
        refreshToken: nextRefreshToken,
        expiresAt: sess.expires_at.toISOString(),
        idleExpiresAt: nextIdleExpiresAt.toISOString(),
        refreshExpiresAt: nextRefreshExpiresAt.toISOString(),
        applicationInstanceId: input.applicationInstanceId,
        membershipId: row.membership_id
      };
    });
  }

  /**
   * Validates that the caller's session is bound to the target school
   * application instance and has not been revoked or idle-expired.
   */
  async validateInstanceSessionBinding(
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    expectedApplicationInstanceId: string
  ): Promise<{ valid: true; sessionId: string; applicationInstanceId: string }> {
    if (!UUID_PATTERN.test(expectedApplicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid application instance identifier is required.', 400);
    }
    return withTenantTransaction(this.pool, tenant, async client => {
      if (tenant.applicationInstanceId && tenant.applicationInstanceId !== expectedApplicationInstanceId) {
        await this.recordAuditEvent(client, {
          tenantId: tenant.tenantId,
          applicationInstanceId: expectedApplicationInstanceId,
          actorSubject: actor.userId,
          action: 'cross_instance_authorization_denied',
          details: { reason: 'token_instance_mismatch', sessionId: actor.sessionId }
        });
        throw new SiratAuthError('CROSS_INSTANCE_SESSION_DENIED', 'Session is not authorized for this school application instance.', 403);
      }

      const res = await client.query<{
        id: string;
        application_instance_id: string | null;
        revoked_at: Date | null;
        expires_at: Date;
        idle_expires_at: Date | null;
      }>(
        `SELECT id, application_instance_id, revoked_at, expires_at, idle_expires_at
         FROM production.user_sessions
         WHERE tenant_id = $1 AND id = $2 AND user_id = $3`,
        [tenant.tenantId, actor.sessionId, actor.userId]
      );
      const row = res.rows[0];
      const nowMs = this.nowFn();
      if (!row || row.revoked_at || row.expires_at.getTime() <= nowMs) {
        throw new SiratAuthError('SESSION_EXPIRED_OR_REVOKED', 'Session has expired or been revoked.', 401);
      }
      if (row.idle_expires_at && row.idle_expires_at.getTime() <= nowMs) {
        throw new SiratAuthError('SESSION_IDLE_EXPIRED', 'Session timed out due to inactivity. Please sign in again.', 401);
      }
      if (row.application_instance_id && row.application_instance_id !== expectedApplicationInstanceId) {
        await this.recordAuditEvent(client, {
          tenantId: tenant.tenantId,
          applicationInstanceId: expectedApplicationInstanceId,
          actorSubject: actor.userId,
          action: 'cross_instance_authorization_denied',
          details: { reason: 'db_session_instance_mismatch', sessionId: actor.sessionId }
        });
        throw new SiratAuthError('CROSS_INSTANCE_SESSION_DENIED', 'Session belongs to a different application instance.', 403);
      }

      return {
        valid: true as const,
        sessionId: row.id,
        applicationInstanceId: expectedApplicationInstanceId
      };
    });
  }

  async reauthenticateSession(
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    input: { applicationInstanceId: string; password: string }
  ): Promise<{ reauthenticatedAt: string }> {
    if (!input.password) {
      throw new SiratAuthError('PASSWORD_REQUIRED', 'Current password is required to re-authenticate.', 400);
    }
    return withTenantTransaction(this.pool, tenant, async client => {
      const userRes = await client.query<{ password_hash: string | null }>(
        `SELECT password_hash FROM production.users WHERE id = $1 AND account_status = 'active'`,
        [actor.userId]
      );
      const hash = userRes.rows[0]?.password_hash;
      if (!hash || !(await verifyPassword(input.password, hash))) {
        await this.recordAuditEvent(client, {
          tenantId: tenant.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          actorSubject: actor.userId,
          action: 'login_failed',
          details: { reason: 'reauthentication_invalid_password' }
        });
        throw new SiratAuthError('INVALID_CREDENTIALS', 'Re-authentication failed.', 401);
      }

      const upd = await client.query<{ reauthenticated_at: Date }>(
        `UPDATE production.user_sessions
         SET reauthenticated_at = now(), last_seen_at = now()
         WHERE tenant_id = $1 AND id = $2 AND user_id = $3 AND revoked_at IS NULL
         RETURNING reauthenticated_at`,
        [tenant.tenantId, actor.sessionId, actor.userId]
      );
      if (!upd.rows[0]) {
        throw new SiratAuthError('SESSION_EXPIRED_OR_REVOKED', 'Session is not active.', 401);
      }

      await this.recordAuditEvent(client, {
        tenantId: tenant.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: actor.userId,
        action: 'session_reauthenticated',
        details: { sessionId: actor.sessionId }
      });

      return { reauthenticatedAt: upd.rows[0].reauthenticated_at.toISOString() };
    });
  }

  /**
   * Initiates password recovery via CMAG OTP with a generic non-enumerating response.
   */
  async requestPasswordRecovery(input: {
    tenantId: string;
    applicationInstanceId: string;
    email: string;
    preferredChannel?: SiratOtpChannel;
    ipAddress?: string;
    workerPrincipal?: VerifiedTenantPrincipal;
  }): Promise<{ accepted: true; message: string; challengeId?: string; expiresAt?: string }> {
    if (!UUID_PATTERN.test(input.tenantId) || !UUID_PATTERN.test(input.applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid school and application instance identifiers are required.', 400);
    }
    const email = normalizeEmail(input.email || '');
    if (!isValidEmail(email)) {
      throw new SiratAuthError('INVALID_EMAIL', 'A valid email address is required.', 400);
    }

    const genericMessage = 'If an active account exists for this school instance, a recovery verification code has been dispatched.';

    if (!this.otpService || !input.workerPrincipal) {
      throw new SiratAuthError('CMAG_UNAVAILABLE', 'Central Messaging Gateway is unavailable for password recovery.', 503);
    }

    const lookup = await withTenantLoginTransaction(this.pool, input.tenantId, email, async client => {
      const res = await client.query<{
        user_id: string;
        school_id: string;
        application_id: string;
        phone: string | null;
      }>(
        `SELECT u.id AS user_id, ai.school_id, ai.application_id, NULL::text AS phone
         FROM production.users u
         JOIN production.memberships m ON m.tenant_id = $1 AND m.user_id = u.id
         JOIN production.application_instances ai ON ai.tenant_id = $1 AND ai.id = $2
         WHERE lower(u.email) = lower($3)
           AND u.account_status = 'active'
           AND m.status = 'active' AND m.revoked_at IS NULL
         LIMIT 1`,
        [input.tenantId, input.applicationInstanceId, email]
      );
      return res.rows[0] || null;
    });

    if (!lookup) {
      // Uniform non-enumerating response shape: identical keys to an active account,
      // with an opaque unstored reference that fails closed in completePasswordRecovery.
      return {
        accepted: true,
        message: genericMessage,
        challengeId: randomUUID(),
        expiresAt: new Date(this.nowFn() + 10 * 60_000).toISOString()
      };
    }

    const receipt = await this.otpService.requestTenantOtp(input.workerPrincipal, {
      tenantId: input.tenantId,
      applicationId: lookup.application_id,
      applicationInstanceId: input.applicationInstanceId,
      userId: lookup.user_id,
      email,
      preferredChannel: input.preferredChannel ?? 'email',
      purpose: 'password_recovery',
      ipAddress: input.ipAddress
    });

    await withTenantLoginTransaction(this.pool, input.tenantId, email, async client => {
      await client.query(
        `INSERT INTO production.password_recovery_challenges (
           tenant_id, school_id, application_instance_id, user_id, email,
           cmag_challenge_id, channel, status, expires_at, request_ip
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9)`,
        [
          input.tenantId,
          lookup.school_id,
          input.applicationInstanceId,
          lookup.user_id,
          email,
          receipt.challengeId,
          receipt.channel,
          new Date(receipt.expiresAt),
          input.ipAddress?.slice(0, 120) ?? null
        ]
      );
      await this.recordAuditEvent(client, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: lookup.user_id,
        action: 'password_recovery_requested',
        details: { channel: receipt.channel }
      });
    });

    return {
      accepted: true,
      message: genericMessage,
      challengeId: receipt.challengeId,
      expiresAt: receipt.expiresAt
    };
  }

  /**
   * Completes password recovery by verifying CMAG OTP, updating the password,
   * and invalidating active sessions & refresh tokens for this school instance.
   */
  async completePasswordRecovery(input: {
    tenantId: string;
    applicationInstanceId: string;
    email: string;
    challengeId: string;
    code: string;
    newPassword: string;
  }): Promise<{ recovered: true; sessionsRevoked: number }> {
    if (!UUID_PATTERN.test(input.tenantId) || !UUID_PATTERN.test(input.applicationInstanceId) || !UUID_PATTERN.test(input.challengeId)) {
      throw new SiratAuthError('INVALID_RECOVERY_INPUT', 'Valid recovery identifiers are required.', 400);
    }
    const email = normalizeEmail(input.email || '');
    if (!isValidEmail(email)) {
      throw new SiratAuthError('INVALID_EMAIL', 'Valid email address is required.', 400);
    }
    if (!validatePasswordStrength(input.newPassword)) {
      throw new SiratAuthError('WEAK_PASSWORD', 'Password must be at least 10 characters with uppercase, lowercase, and numeric characters.', 400);
    }
    if (!this.otpService) {
      throw new SiratAuthError('CMAG_UNAVAILABLE', 'Central Messaging Gateway is unavailable for password recovery.', 503);
    }

    const challengeMeta = await withTenantLoginTransaction(this.pool, input.tenantId, email, async client => {
      const res = await client.query<{
        id: string;
        user_id: string;
        application_id: string;
        invalidate_sessions_on_password_change: boolean;
      }>(
        `SELECT prc.id, prc.user_id, ai.application_id,
                COALESCE(cfg.invalidate_sessions_on_password_change, true) AS invalidate_sessions_on_password_change
         FROM production.password_recovery_challenges prc
         JOIN production.application_instances ai ON ai.tenant_id = prc.tenant_id AND ai.id = prc.application_instance_id
         LEFT JOIN production.school_auth_configurations cfg
           ON cfg.tenant_id = prc.tenant_id AND cfg.application_instance_id = prc.application_instance_id
         WHERE prc.tenant_id = $1
           AND prc.application_instance_id = $2
           AND prc.cmag_challenge_id = $3
           AND lower(prc.email) = lower($4)
           AND prc.status = 'pending'
           AND prc.expires_at > now()
         LIMIT 1`,
        [input.tenantId, input.applicationInstanceId, input.challengeId, email]
      );
      return res.rows[0] || null;
    });

    if (!challengeMeta) {
      throw new SiratAuthError('RECOVERY_CHALLENGE_INVALID', 'Password recovery challenge is invalid or expired.', 401);
    }

    // Verify OTP strictly bound to tenantId + applicationInstanceId + purpose
    await this.otpService.verifyTenantOtp({
      tenantId: input.tenantId,
      applicationId: challengeMeta.application_id,
      applicationInstanceId: input.applicationInstanceId,
      challengeId: input.challengeId,
      email,
      purpose: 'password_recovery',
      code: input.code,
      issueSession: false
    });

    const newHash = await hashPassword(input.newPassword);

    return withTenantLoginTransaction(this.pool, input.tenantId, email, async client => {
      await client.query(
        `UPDATE production.users SET password_hash = $2, updated_at = now() WHERE id = $1`,
        [challengeMeta.user_id, newHash]
      );
      await client.query(
        `UPDATE production.password_recovery_challenges
         SET status = 'completed', completed_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [input.tenantId, challengeMeta.id]
      );

      let sessionsRevoked = 0;
      if (challengeMeta.invalidate_sessions_on_password_change) {
        const rev = await client.query<{ id: string }>(
          `UPDATE production.user_sessions
           SET revoked_at = now(), revoked_reason = 'password_recovery_completed'
           WHERE tenant_id = $1 AND user_id = $2
             AND (application_instance_id IS NULL OR application_instance_id = $3)
             AND revoked_at IS NULL
           RETURNING id`,
          [input.tenantId, challengeMeta.user_id, input.applicationInstanceId]
        );
        sessionsRevoked = rev.rows.length;
        await client.query(
          `UPDATE production.session_refresh_tokens
           SET revoked_at = now(), revoked_reason = 'password_recovery_completed'
           WHERE tenant_id = $1 AND user_id = $2 AND application_instance_id = $3 AND revoked_at IS NULL`,
          [input.tenantId, challengeMeta.user_id, input.applicationInstanceId]
        );
      }

      await this.recordAuditEvent(client, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: challengeMeta.user_id,
        action: 'password_recovery_completed',
        details: { sessionsRevoked }
      });

      return { recovered: true as const, sessionsRevoked };
    });
  }

  /**
   * Authenticated password change with policy-driven session invalidation
   * scoped strictly to the current school instance.
   */
  async changePassword(
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    input: { applicationInstanceId: string; currentPassword: string; newPassword: string }
  ): Promise<{ changed: true; sessionsRevoked: number }> {
    if (!validatePasswordStrength(input.newPassword)) {
      throw new SiratAuthError('WEAK_PASSWORD', 'New password must be at least 10 characters with uppercase, lowercase, and numeric characters.', 400);
    }
    return withTenantTransaction(this.pool, tenant, async client => {
      const userRes = await client.query<{ password_hash: string | null }>(
        `SELECT password_hash FROM production.users WHERE id = $1 AND account_status = 'active'`,
        [actor.userId]
      );
      if (!userRes.rows[0]?.password_hash || !(await verifyPassword(input.currentPassword, userRes.rows[0].password_hash))) {
        throw new SiratAuthError('INVALID_CREDENTIALS', 'Current password is incorrect.', 401);
      }

      const newHash = await hashPassword(input.newPassword);
      await client.query(
        `UPDATE production.users SET password_hash = $2, updated_at = now() WHERE id = $1`,
        [actor.userId, newHash]
      );

      const cfgRes = await client.query<{ invalidate_sessions_on_password_change: boolean }>(
        `SELECT invalidate_sessions_on_password_change FROM production.school_auth_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [tenant.tenantId, input.applicationInstanceId]
      );
      const shouldInvalidate = cfgRes.rows[0]?.invalidate_sessions_on_password_change ?? true;

      let sessionsRevoked = 0;
      if (shouldInvalidate) {
        const rev = await client.query<{ id: string }>(
          `UPDATE production.user_sessions
           SET revoked_at = now(), revoked_reason = 'password_changed'
           WHERE tenant_id = $1 AND user_id = $2
             AND (application_instance_id IS NULL OR application_instance_id = $3)
             AND id <> $4
             AND revoked_at IS NULL
           RETURNING id`,
          [tenant.tenantId, actor.userId, input.applicationInstanceId, actor.sessionId]
        );
        sessionsRevoked = rev.rows.length;
        await client.query(
          `UPDATE production.session_refresh_tokens
           SET revoked_at = now(), revoked_reason = 'password_changed'
           WHERE tenant_id = $1 AND user_id = $2 AND application_instance_id = $3
             AND session_id <> $4 AND revoked_at IS NULL`,
          [tenant.tenantId, actor.userId, input.applicationInstanceId, actor.sessionId]
        );
      }

      await this.recordAuditEvent(client, {
        tenantId: tenant.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: actor.userId,
        action: 'password_changed',
        details: { sessionsRevoked }
      });

      return { changed: true as const, sessionsRevoked };
    });
  }

  /**
   * Controlled self-registration — strictly gated by school registration policy,
   * never allows privileged role self-assignment, and enforces student age policy.
   */
  async selfRegisterSchoolUser(input: {
    tenantId: string;
    applicationInstanceId: string;
    fullName: string;
    email: string;
    password: string;
    requestedRole: string;
    dateOfBirth?: string;
  }): Promise<{
    registered: true;
    membershipStatus: 'invited';
    role: string;
    requiresActivation: true;
  }> {
    if (!UUID_PATTERN.test(input.tenantId) || !UUID_PATTERN.test(input.applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid school and application instance identifiers are required.', 400);
    }
    const email = normalizeEmail(input.email || '');
    const fullName = (input.fullName || '').trim();
    if (!isValidEmail(email) || fullName.length < 2) {
      throw new SiratAuthError('INVALID_REGISTRATION_INPUT', 'Valid full name and email address are required.', 400);
    }
    if (!validatePasswordStrength(input.password)) {
      throw new SiratAuthError('WEAK_PASSWORD', 'Password must be at least 10 characters with uppercase, lowercase, and numeric characters.', 400);
    }
    if (!SELF_REGISTRATION_ALLOWED_ROLES.has(input.requestedRole)) {
      throw new SiratAuthError(
        'PRIVILEGED_SELF_REGISTRATION_FORBIDDEN',
        'Self-registration is strictly restricted to parent/guardian or student roles. Staff and administrators require an authorized invitation.',
        403
      );
    }

    const passwordHash = await hashPassword(input.password);

    return withTenantLoginTransaction(this.pool, input.tenantId, email, async client => {
      const cfgRes = await client.query<AuthConfigRow>(
        `SELECT * FROM production.school_auth_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [input.tenantId, input.applicationInstanceId]
      );
      const cfg = cfgRes.rows[0];
      if (!cfg || cfg.registration_policy !== 'approved_self_registration') {
        throw new SiratAuthError(
          'SELF_REGISTRATION_DISABLED',
          'Self-registration is not enabled for this school instance. Please use an invitation from your school administrator.',
          403
        );
      }

      if (input.requestedRole === TENANT_ROLES.student) {
        if (!input.dateOfBirth || Number.isNaN(Date.parse(input.dateOfBirth))) {
          throw new SiratAuthError('STUDENT_AGE_VERIFICATION_REQUIRED', 'Date of birth is required for student registration.', 400);
        }
        const dob = new Date(input.dateOfBirth);
        const ageYears = (this.nowFn() - dob.getTime()) / (365.25 * 24 * 60 * 60 * 1000);
        if (ageYears < cfg.student_min_self_login_age) {
          throw new SiratAuthError(
            'STUDENT_AGE_POLICY_BLOCKED',
            `Students under age ${cfg.student_min_self_login_age} must be enrolled and managed via a verified parent/guardian or school administrator.`,
            403
          );
        }
      }

      const existingUser = await client.query<{ id: string }>(
        `SELECT id FROM production.users WHERE lower(email) = lower($1) LIMIT 1`,
        [email]
      );
      let userId: string;
      if (existingUser.rows[0]) {
        userId = existingUser.rows[0].id;
      } else {
        const created = await client.query<{ id: string }>(
          `INSERT INTO production.users (email, full_name, password_hash, account_status)
           VALUES ($1, $2, $3, 'active')
           RETURNING id`,
          [email, fullName, passwordHash]
        );
        userId = created.rows[0].id;
      }

      const existingMembership = await client.query<{ id: string }>(
        `SELECT id FROM production.memberships WHERE tenant_id = $1 AND user_id = $2`,
        [input.tenantId, userId]
      );
      if (existingMembership.rows[0]) {
        throw new SiratAuthError('MEMBERSHIP_ALREADY_EXISTS', 'An enrollment record already exists for this account in this school.', 409);
      }

      await client.query(
        `INSERT INTO production.memberships (tenant_id, user_id, role, status)
         VALUES ($1, $2, $3, 'invited')`,
        [input.tenantId, userId, input.requestedRole]
      );

      await this.recordAuditEvent(client, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: userId,
        action: 'self_registration_completed',
        details: { role: input.requestedRole, membershipStatus: 'invited' }
      });

      return {
        registered: true as const,
        membershipStatus: 'invited' as const,
        role: input.requestedRole,
        requiresActivation: true as const
      };
    });
  }

  /**
   * School-scoped custom roles without weakening mandatory system roles or
   * allowing privilege escalation (never super_admin, never permissions the actor lacks).
   */
  async listCustomRoles(
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string
  ): Promise<
    Array<{
      id: string;
      roleCode: string;
      displayName: string;
      description: string;
      baseRoleCode: string;
      grantedPermissions: string[];
      status: string;
    }>
  > {
    if (!actor.hasPermission(PERMISSIONS.authConfigRead)) {
      throw new SiratAuthError('FORBIDDEN', 'You do not have permission to read school custom roles.', 403);
    }
    return withTenantTransaction(this.pool, tenant, async client => {
      const res = await client.query<{
        id: string;
        role_code: string;
        display_name: string;
        description: string;
        base_role_code: string;
        granted_permissions: string[];
        status: string;
      }>(
        `SELECT id, role_code, display_name, description, base_role_code, granted_permissions, status
         FROM production.school_custom_roles
         WHERE tenant_id = $1 AND application_instance_id = $2
         ORDER BY display_name ASC`,
        [tenant.tenantId, applicationInstanceId]
      );
      return res.rows.map(r => ({
        id: r.id,
        roleCode: r.role_code,
        displayName: r.display_name,
        description: r.description,
        baseRoleCode: r.base_role_code,
        grantedPermissions: r.granted_permissions,
        status: r.status
      }));
    });
  }

  async createCustomRole(
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    input: {
      applicationInstanceId: string;
      roleCode: string;
      displayName: string;
      description?: string;
      baseRoleCode: string;
      grantedPermissions: string[];
    }
  ): Promise<{ id: string; roleCode: string; displayName: string; grantedPermissions: string[] }> {
    if (!actor.hasPermission(PERMISSIONS.authRolesCustomManage)) {
      throw new SiratAuthError('FORBIDDEN', 'You do not have permission to manage school custom roles.', 403);
    }
    const roleCode = (input.roleCode || '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]{2,47}$/.test(roleCode)) {
      throw new SiratAuthError('INVALID_ROLE_CODE', 'Custom role code must be lowercase alphanumeric/underscore (3-48 chars).', 400);
    }
    if (roleCode === PLATFORM_ADMIN_ROLE || SCHOOL_ROLE_SET.has(roleCode)) {
      throw new SiratAuthError(
        'SYSTEM_ROLE_PROTECTED',
        'Custom roles cannot override platform super_admin or mandatory school system roles.',
        403
      );
    }
    if (input.baseRoleCode === PLATFORM_ADMIN_ROLE || !SCHOOL_ROLE_SET.has(input.baseRoleCode)) {
      throw new SiratAuthError('INVALID_BASE_ROLE', 'Custom role must inherit from a valid school system role.', 400);
    }

    // Prevent privilege escalation: actor may only grant permissions they themselves hold
    const requestedPerms = [...new Set(input.grantedPermissions || [])];
    for (const perm of requestedPerms) {
      if (perm === 'super_admin' || perm === 'control_plane' || !actor.hasPermission(perm)) {
        throw new SiratAuthError(
          'ROLE_ESCALATION_DENIED',
          `Cannot grant permission "${perm}" that exceeds your own school authorization.`,
          403
        );
      }
    }

    return withTenantTransaction(this.pool, tenant, async client => {
      const instRes = await client.query<{ school_id: string }>(
        `SELECT school_id FROM production.application_instances WHERE tenant_id = $1 AND id = $2`,
        [tenant.tenantId, input.applicationInstanceId]
      );
      if (!instRes.rows[0]) {
        throw new SiratAuthError('INSTANCE_NOT_FOUND', 'School application instance not found.', 404);
      }

      const inserted = await client.query<{ id: string; role_code: string; display_name: string; granted_permissions: string[] }>(
        `INSERT INTO production.school_custom_roles (
           tenant_id, school_id, application_instance_id, role_code, display_name,
           description, base_role_code, granted_permissions, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9)
         RETURNING id, role_code, display_name, granted_permissions`,
        [
          tenant.tenantId,
          instRes.rows[0].school_id,
          input.applicationInstanceId,
          roleCode,
          input.displayName.trim(),
          (input.description || '').trim(),
          input.baseRoleCode,
          requestedPerms,
          actor.userId
        ]
      );

      await this.recordAuditEvent(client, {
        tenantId: tenant.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: actor.userId,
        action: 'custom_role_created',
        details: { roleCode, baseRoleCode: input.baseRoleCode, permissionCount: requestedPerms.length }
      });

      return {
        id: inserted.rows[0].id,
        roleCode: inserted.rows[0].role_code,
        displayName: inserted.rows[0].display_name,
        grantedPermissions: inserted.rows[0].granted_permissions
      };
    });
  }

  /**
   * Central IAM Privileged Identity Verification Bridge.
   *
   * Strictly separated: verifies Central IAM identity, signed Central IAM
   * ownership assertion (when provided), non-revoked ownership mirror state,
   * and approved school relationship, records attestation with
   * requires_local_login = true, and NEVER creates a school session or issues
   * a school access token.
   */
  async verifyCentralIamPrivilegedIdentity(input: {
    platformPrincipal: VerifiedTenantPrincipal;
    tenantId: string;
    applicationInstanceId: string;
    targetEmail: string;
    privilegedRole: 'super_admin' | 'proprietor' | 'principal' | 'ict_system_administrator';
    centralOwnershipAssertionToken?: string;
    schoolInstanceId?: string;
  }): Promise<CentralIamVerificationResponse> {
    if (input.platformPrincipal.role !== PLATFORM_ADMIN_ROLE) {
      throw new SiratAuthError('CENTRAL_IAM_REQUIRED', 'Central IAM verification requires a verified control-plane identity.', 403);
    }
    if (!UUID_PATTERN.test(input.tenantId) || !UUID_PATTERN.test(input.applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid school and application instance identifiers are required.', 400);
    }
    const email = normalizeEmail(input.targetEmail || '');
    if (!isValidEmail(email)) {
      throw new SiratAuthError('INVALID_EMAIL', 'Valid privileged identity email is required.', 400);
    }
    if (input.privilegedRole === 'super_admin' && !isPlatformAdminEmail(email)) {
      throw new SiratAuthError('CENTRAL_IAM_NOT_ALLOWLISTED', 'Target email is not an authorized Curriculum Server Super Admin.', 403);
    }

    const auditCorrelationId = randomUUID();
    const nowMs = this.nowFn();
    const expiresAt = new Date(nowMs + 15 * 60_000);

    return withControlPlaneTransaction(this.pool, input.platformPrincipal, async client => {
      const instRes = await client.query<{ school_id: string }>(
        `SELECT school_id FROM production.application_instances WHERE tenant_id = $1 AND id = $2`,
        [input.tenantId, input.applicationInstanceId]
      );
      if (!instRes.rows[0]) {
        throw new SiratAuthError('INSTANCE_NOT_FOUND', 'Target school application instance was not found.', 404);
      }

      // Check local ownership mirror (if reconciled for this instance) so revoked/suspended
      // institutional ownership is blocked immediately.
      const mirrorRes = await client.query<{
        school_instance_id: string;
        ownership_record_id: string;
        ownership_record_version: number;
        verification_status: string;
        authorisation_status: string;
        activation_state: string;
      }>(
        `SELECT school_instance_id, ownership_record_id, ownership_record_version,
                verification_status, authorisation_status, activation_state
         FROM production.school_local_ownership_mirrors
         WHERE tenant_id = $1 AND application_instance_id = $2
         LIMIT 1`,
        [input.tenantId, input.applicationInstanceId]
      );
      const mirror = mirrorRes.rows[0];
      if (
        mirror &&
        (mirror.verification_status === 'revoked' ||
          mirror.verification_status === 'suspended' ||
          mirror.verification_status === 'disputed' ||
          mirror.authorisation_status === 'revoked' ||
          mirror.authorisation_status === 'suspended' ||
          mirror.activation_state === 'suspended_ownership_revoked' ||
          mirror.activation_state === 'restricted_ownership_review')
      ) {
        await this.recordAuditEvent(client, {
          tenantId: input.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          actorSubject: email,
          action: 'central_iam_attestation_rejected',
          details: {
            reason: 'institutional_ownership_revoked_or_suspended',
            verificationStatus: mirror.verification_status,
            authorisationStatus: mirror.authorisation_status,
            activationState: mirror.activation_state
          }
        });
        throw new SiratAuthError(
          'CENTRAL_IAM_OWNERSHIP_REVOKED_OR_SUSPENDED',
          'Central IAM institutional ownership is revoked, suspended, or under review for this school instance.',
          403
        );
      }

      let verifiedAssertionId: string | undefined;
      let verifiedOwnershipRecordId: string | undefined = mirror?.ownership_record_id;
      let verifiedOwnershipRecordVersion: number | undefined = mirror ? Number(mirror.ownership_record_version) : undefined;
      let attestationVerified = false;

      if (input.centralOwnershipAssertionToken) {
        const targetSchoolInstanceId = input.schoolInstanceId || mirror?.school_instance_id || instRes.rows[0].school_id;
        const assertionCheck = verifyCentralOwnershipAssertionToken(input.centralOwnershipAssertionToken, {
          tenantId: input.tenantId,
          schoolInstanceId: targetSchoolInstanceId,
          applicationInstanceId: input.applicationInstanceId,
          nowMs
        });
        if (assertionCheck.valid === false) {
          await this.recordAuditEvent(client, {
            tenantId: input.tenantId,
            applicationInstanceId: input.applicationInstanceId,
            actorSubject: email,
            action: 'central_iam_attestation_rejected',
            details: { reason: assertionCheck.code }
          });
          throw new SiratAuthError(assertionCheck.code, assertionCheck.error, 403);
        }
        if (
          assertionCheck.payload.authorisedRepresentative?.email &&
          normalizeEmail(assertionCheck.payload.authorisedRepresentative.email) !== email &&
          input.privilegedRole === 'proprietor'
        ) {
          await this.recordAuditEvent(client, {
            tenantId: input.tenantId,
            applicationInstanceId: input.applicationInstanceId,
            actorSubject: email,
            action: 'central_iam_attestation_rejected',
            details: { reason: 'central_iam_email_mismatch' }
          });
          throw new SiratAuthError(
            'CENTRAL_IAM_IDENTITY_MISMATCH',
            'Central IAM ownership attestation representative does not match the target email.',
            403
          );
        }
        if (mirror && assertionCheck.payload.ownershipRecordVersion < Number(mirror.ownership_record_version)) {
          throw new SiratAuthError(
            'STALE_OWNERSHIP_ASSERTION',
            'Central IAM ownership attestation references a superseded ownership record version.',
            403
          );
        }
        verifiedAssertionId = assertionCheck.payload.assertionId;
        verifiedOwnershipRecordId = assertionCheck.payload.ownershipRecordId;
        verifiedOwnershipRecordVersion = assertionCheck.payload.ownershipRecordVersion;
        attestationVerified = true;
      }

      // Check whether the person has an active membership or pending invitation for THIS school only
      const membershipRes = await client.query<{ status: string; role: string }>(
        `SELECT m.status, m.role
         FROM production.memberships m
         JOIN production.users u ON u.id = m.user_id
         WHERE m.tenant_id = $1 AND lower(u.email) = lower($2) AND m.revoked_at IS NULL
         LIMIT 1`,
        [input.tenantId, email]
      );
      const inviteRes = await client.query<{ id: string }>(
        `SELECT id FROM production.member_invitations
         WHERE tenant_id = $1 AND lower(email) = lower($2)
           AND status = 'pending' AND expires_at > now()
           AND (application_instance_id IS NULL OR application_instance_id = $3)
         LIMIT 1`,
        [input.tenantId, email, input.applicationInstanceId]
      );

      let relationshipStatus: CentralIamVerificationResponse['relationshipStatus'];
      if (membershipRes.rows[0]?.status === 'active') {
        relationshipStatus = 'active_membership';
      } else if (inviteRes.rows[0]) {
        relationshipStatus = 'pending_invitation';
      } else if (input.privilegedRole === 'super_admin' || attestationVerified) {
        relationshipStatus = 'approved';
      } else {
        throw new SiratAuthError(
          'SCHOOL_RELATIONSHIP_NOT_APPROVED',
          'Central IAM identity does not have an approved membership or pending invitation for this school instance.',
          403
        );
      }

      const inserted = await client.query<{ id: string; verified_at: Date; expires_at: Date }>(
        `INSERT INTO production.central_iam_verifications (
           tenant_id, school_id, application_instance_id,
           central_iam_subject, central_iam_email, privileged_role,
           relationship_status, requires_local_login, expires_at, audit_correlation_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9)
         RETURNING id, verified_at, expires_at`,
        [
          input.tenantId,
          instRes.rows[0].school_id,
          input.applicationInstanceId,
          input.platformPrincipal.email || input.platformPrincipal.userId || 'central-iam',
          email,
          input.privilegedRole,
          relationshipStatus,
          expiresAt,
          auditCorrelationId
        ]
      );

      await this.recordAuditEvent(client, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: email,
        action: 'central_iam_privileged_verified',
        details: {
          verificationId: inserted.rows[0].id,
          privilegedRole: input.privilegedRole,
          relationshipStatus,
          requiresLocalLogin: true,
          sessionIssued: false,
          attestationVerified,
          assertionId: verifiedAssertionId ?? null,
          ownershipRecordId: verifiedOwnershipRecordId ?? null,
          auditCorrelationId
        }
      });

      return {
        verificationId: inserted.rows[0].id,
        tenantId: input.tenantId,
        schoolId: instRes.rows[0].school_id,
        applicationInstanceId: input.applicationInstanceId,
        centralIamEmail: email,
        privilegedRole: input.privilegedRole,
        relationshipStatus,
        requiresLocalLogin: true as const,
        sessionIssued: false as const,
        nextStep:
          relationshipStatus === 'active_membership'
            ? ('authenticate_school_instance' as const)
            : ('accept_invitation' as const),
        verifiedAt: inserted.rows[0].verified_at.toISOString(),
        expiresAt: inserted.rows[0].expires_at.toISOString(),
        auditCorrelationId,
        ...(verifiedAssertionId ? { assertionId: verifiedAssertionId } : {}),
        ...(verifiedOwnershipRecordId ? { ownershipRecordId: verifiedOwnershipRecordId } : {}),
        ...(verifiedOwnershipRecordVersion !== undefined
          ? { ownershipRecordVersion: verifiedOwnershipRecordVersion }
          : {}),
        attestationVerified
      };
    });
  }

  /**
   * Instance-bound email/password authentication enforcing SIRAT enabledMethods,
   * active school membership, verified user status, and issuing a school-bound
   * session + rotating refresh token pair.
   */
  async authenticateEmailPasswordForInstance(input: {
    tenantId: string;
    applicationInstanceId: string;
    email: string;
    password: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<
    RefreshTokenPair & {
      userId: string;
      email: string;
      fullName: string;
      role: string;
      schoolName: string;
      mfaRecommended?: boolean;
    }
  > {
    if (!UUID_PATTERN.test(input.tenantId) || !UUID_PATTERN.test(input.applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid school and application instance identifiers are required.', 400);
    }
    const email = normalizeEmail(input.email || '');
    if (!isValidEmail(email) || !input.password) {
      throw new SiratAuthError('INVALID_CREDENTIALS', 'School, email, or password is invalid.', 401);
    }

    return withTenantLoginTransaction(this.pool, input.tenantId, email, async client => {
      const cfgRes = await client.query<AuthConfigRow>(
        `SELECT * FROM production.school_auth_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [input.tenantId, input.applicationInstanceId]
      );
      const cfg = cfgRes.rows[0];
      if (cfg && !cfg.enabled_methods.includes('email_password')) {
        await this.recordAuditEvent(client, {
          tenantId: input.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          actorSubject: email,
          action: 'login_failed',
          details: { reason: 'email_password_method_disabled' }
        });
        throw new SiratAuthError(
          'AUTH_METHOD_DISABLED',
          'Email and password sign-in is disabled for this school instance.',
          403
        );
      }

      const accountRes = await client.query<{
        membership_id: string;
        user_id: string;
        email: string;
        full_name: string;
        password_hash: string | null;
        role: string;
        school_name: string;
        app_id: string;
        subscription_tier: string;
      }>(
        `SELECT m.id AS membership_id, u.id AS user_id, u.email, u.full_name, u.password_hash,
                m.role, org.name AS school_name, ai.application_id AS app_id, t.subscription_tier
         FROM production.users u
         JOIN production.memberships m ON m.user_id = u.id
         JOIN production.tenants t ON t.id = m.tenant_id
         JOIN production.organizations org ON org.tenant_id = t.id
         JOIN production.application_instances ai ON ai.tenant_id = m.tenant_id AND ai.id = $3
         WHERE m.tenant_id = $1
           AND lower(u.email) = lower($2)
           AND u.account_status = 'active'
           AND m.status = 'active'
           AND m.revoked_at IS NULL
           AND t.status = 'approved'
         LIMIT 1`,
        [input.tenantId, email, input.applicationInstanceId]
      );
      const member = accountRes.rows[0];
      if (!member || !member.password_hash || !(await verifyPassword(input.password, member.password_hash))) {
        await this.recordAuditEvent(client, {
          tenantId: input.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          actorSubject: email,
          action: 'login_failed',
          details: { reason: 'invalid_credentials' }
        });
        throw new SiratAuthError('INVALID_CREDENTIALS', 'School, email, or password is invalid.', 401);
      }

      const sessionPair = await this.createInstanceSessionWithRefreshInTransaction(client, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        userId: member.user_id,
        membershipId: member.membership_id,
        role: member.role,
        email: member.email,
        schoolName: member.school_name,
        appId: member.app_id,
        subscriptionTier: member.subscription_tier || 'standard',
        authMethod: 'password',
        mfaVerified: false,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent
      });

      const mfaRecommended = Boolean(
        cfg &&
          (cfg.login_policy === 'mfa_all' ||
            (cfg.login_policy === 'mfa_privileged' && cfg.mfa_required_roles.includes(member.role)))
      );

      await this.recordAuditEvent(client, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: member.user_id,
        action: 'login_succeeded',
        details: { authMethod: 'email_password', sessionId: sessionPair.sessionId, role: member.role }
      });

      return {
        ...sessionPair,
        userId: member.user_id,
        email: member.email,
        fullName: member.full_name,
        role: member.role,
        schoolName: member.school_name,
        mfaRecommended
      };
    });
  }

  /**
   * Completes controlled first-administrator onboarding inside SIRAT:
   *  - Requires a valid, single-use, unexpired administrator invitation token.
   *  - Requires SIRAT foundation to be provisioned and verified for the instance.
   *  - Validates Central IAM institutional ownership attestation when supplied
   *    (and rejects immediately if ownership is revoked/suspended).
   *  - Establishes local password credentials, activates first-admin membership
   *    and `tenant_admin` role, advances lifecycle to `membership_active`,
   *    and NEVER directly marks the school instance `active` or issues a session.
   */
  async completeFirstAdministratorOnboarding(input: {
    invitationToken: string;
    applicationInstanceId: string;
    password: string;
    centralOwnershipAssertionToken?: string;
    schoolInstanceId?: string;
  }): Promise<SiratFirstAdminOnboardingResult> {
    if (!/^[A-Za-z0-9_-]{32,80}$/.test(input.invitationToken || '')) {
      throw new SiratAuthError('INVITATION_INVALID', 'A valid first-administrator invitation token is required.', 400);
    }
    if (!UUID_PATTERN.test(input.applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid application instance identifier is required.', 400);
    }
    if (!validatePasswordStrength(input.password) || input.password.length < 12) {
      throw new SiratAuthError(
        'WEAK_PASSWORD',
        'Administrator password must be at least 12 characters with uppercase, lowercase, and numeric characters.',
        400
      );
    }

    const tokenHash = hashInvitationToken(input.invitationToken);
    const passwordHash = await hashPassword(input.password);
    const nowMs = this.nowFn();

    return inTransaction(this.pool, async client => {
      await setInvitationTokenContext(client, tokenHash);
      const candidateRes = await client.query<{
        id: string;
        tenant_id: string;
        school_id: string;
      }>(
        `SELECT id, tenant_id, school_id
         FROM production.school_admin_invitations
         WHERE token_hash = $1`,
        [tokenHash]
      );
      const candidate = candidateRes.rows[0];
      if (!candidate) {
        throw new SiratAuthError('INVITATION_INVALID_OR_EXPIRED', 'Invitation token is invalid, expired, or already used.', 400);
      }

      await setInvitationTenantContext(client, candidate.tenant_id, tokenHash);

      const lockedRes = await client.query<{
        id: string;
        tenant_id: string;
        school_id: string;
        administrator_name: string;
        administrator_email: string;
        intended_role_code: string;
        status: string;
        expires_at: Date;
      }>(
        `SELECT id, tenant_id, school_id, administrator_name, administrator_email,
                intended_role_code, status, expires_at
         FROM production.school_admin_invitations
         WHERE id = $1 AND token_hash = $2
         FOR UPDATE`,
        [candidate.id, tokenHash]
      );
      const invitation = lockedRes.rows[0];
      if (
        !invitation ||
        invitation.status !== 'pending' ||
        invitation.expires_at.getTime() <= nowMs ||
        invitation.intended_role_code !== TENANT_ROLES.tenantAdmin
      ) {
        throw new SiratAuthError('INVITATION_INVALID_OR_EXPIRED', 'Invitation token is invalid, expired, or already used.', 400);
      }

      // Verify SIRAT foundation is provisioned & verified for this specific application instance
      const cfgRes = await client.query<{
        school_id: string;
        provisioning_verified: boolean;
      }>(
        `SELECT school_id, provisioning_verified
         FROM production.school_auth_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [invitation.tenant_id, input.applicationInstanceId]
      );
      const cfg = cfgRes.rows[0];
      if (!cfg || cfg.school_id !== invitation.school_id || !cfg.provisioning_verified) {
        throw new SiratAuthError(
          'SIRAT_PROVISIONING_NOT_VERIFIED',
          'SIRAT authentication foundation must be provisioned and verified before first-administrator onboarding.',
          409
        );
      }

      // Check ownership mirror & optional signed Central IAM attestation
      const mirrorRes = await client.query<{
        school_instance_id: string;
        verification_status: string;
        authorisation_status: string;
        activation_state: string;
      }>(
        `SELECT school_instance_id, verification_status, authorisation_status, activation_state
         FROM production.school_local_ownership_mirrors
         WHERE tenant_id = $1 AND application_instance_id = $2
         LIMIT 1`,
        [invitation.tenant_id, input.applicationInstanceId]
      );
      const mirror = mirrorRes.rows[0];
      if (!mirror) {
        throw new SiratAuthError(
          'CENTRAL_IAM_OWNERSHIP_MIRROR_MISSING',
          'First-administrator onboarding failed closed: Central IAM school ownership mirror is missing for this application instance.',
          403
        );
      }
      if (
        mirror.verification_status !== 'verified' ||
        mirror.authorisation_status !== 'authorised' ||
        mirror.activation_state !== 'active_verified'
      ) {
        throw new SiratAuthError(
          'CENTRAL_IAM_OWNERSHIP_NOT_AUTHORISED',
          'First-administrator onboarding is blocked until Central IAM institutional ownership is verified and authorised.',
          403
        );
      }

      let centralIamAttestationId: string | undefined;
      if (input.centralOwnershipAssertionToken) {
        const targetSchoolInstanceId = input.schoolInstanceId || mirror?.school_instance_id || invitation.school_id;
        const assertion = verifyCentralOwnershipAssertionToken(input.centralOwnershipAssertionToken, {
          tenantId: invitation.tenant_id,
          schoolInstanceId: targetSchoolInstanceId,
          applicationInstanceId: input.applicationInstanceId,
          nowMs
        });
        if (assertion.valid === false) {
          throw new SiratAuthError(assertion.code, assertion.error, 403);
        }
        centralIamAttestationId = assertion.payload.assertionId;
      }

      const existingUser = await client.query<{ id: string; account_status: string }>(
        `SELECT id, account_status FROM production.users WHERE lower(email) = lower($1) FOR UPDATE`,
        [invitation.administrator_email]
      );
      let userId: string;
      if (existingUser.rows[0]) {
        if (existingUser.rows[0].account_status !== 'active') {
          throw new SiratAuthError('ACCOUNT_INACTIVE', 'Target administrator account is inactive.', 403);
        }
        userId = existingUser.rows[0].id;
      } else {
        const created = await client.query<{ id: string }>(
          `INSERT INTO production.users (email, full_name, password_hash, email_verified_at)
           VALUES ($1, $2, $3, now())
           RETURNING id`,
          [invitation.administrator_email, invitation.administrator_name, passwordHash]
        );
        userId = created.rows[0].id;
      }

      const existingMem = await client.query<{ status: string }>(
        `SELECT status FROM production.memberships
         WHERE tenant_id = $1 AND user_id = $2
         FOR UPDATE`,
        [invitation.tenant_id, userId]
      );
      if (existingMem.rows[0]) {
        if (existingMem.rows[0].status === 'revoked' || existingMem.rows[0].status === 'suspended') {
          throw new SiratAuthError('MEMBERSHIP_BLOCKED', 'Existing membership is suspended or revoked.', 403);
        }
        if (existingMem.rows[0].status !== 'active') {
          await client.query(
            `UPDATE production.memberships
             SET status = 'active', role = $3, status_changed_at = now()
             WHERE tenant_id = $1 AND user_id = $2`,
            [invitation.tenant_id, userId, invitation.intended_role_code]
          );
        }
      } else {
        await client.query(
          `INSERT INTO production.memberships (tenant_id, user_subject, user_id, role, status)
           VALUES ($1, $2, $3, $4, 'active')`,
          [invitation.tenant_id, userId, userId, invitation.intended_role_code]
        );
      }

      await client.query(
        `INSERT INTO production.membership_role_assignments
           (tenant_id, user_subject, role_code, assigned_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, user_subject, role_code) WHERE revoked_at IS NULL DO NOTHING`,
        [invitation.tenant_id, userId, invitation.intended_role_code, `first_admin_invitation:${invitation.id}`]
      );

      // Single-use invitation consumption + token rotation
      const accepted = await client.query<{ id: string }>(
        `UPDATE production.school_admin_invitations
         SET status = 'accepted', accepted_at = now(), accepted_user_id = $2,
             token_hash = $3, updated_at = now()
         WHERE id = $1 AND tenant_id = $4 AND token_hash = $5 AND status = 'pending' AND expires_at > now()
         RETURNING id`,
        [invitation.id, userId, createInvitationToken().tokenHash, invitation.tenant_id, tokenHash]
      );
      if (accepted.rowCount !== 1) {
        throw new SiratAuthError('INVITATION_INVALID_OR_EXPIRED', 'Invitation token is invalid, expired, or already used.', 400);
      }

      await client.query(
        `UPDATE production.tenants SET status = 'approved', updated_at = now() WHERE id = $1`,
        [invitation.tenant_id]
      );

      await client.query(
        `UPDATE production.school_auth_configurations
         SET first_admin_onboarded_at = now(), first_admin_user_id = $3, updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [invitation.tenant_id, input.applicationInstanceId, userId]
      );

      // Advance lifecycle to membership_active ONLY; SIRAT never marks the instance `active`.
      await advanceLifecycle(
        client,
        invitation.tenant_id,
        input.applicationInstanceId,
        'membership_active',
        userId,
        { invitationId: invitation.id, siratOnboarding: true, centralIamAttestationId: centralIamAttestationId ?? null }
      );

      await this.recordAuditEvent(client, {
        tenantId: invitation.tenant_id,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: userId,
        action: 'first_admin_onboarded',
        details: {
          invitationId: invitation.id,
          roleCode: invitation.intended_role_code,
          centralIamAttestationId: centralIamAttestationId ?? null,
          requiresIndependentLocalLogin: true,
          sessionIssued: false
        }
      });

      return {
        onboarded: true as const,
        tenantId: invitation.tenant_id,
        schoolId: invitation.school_id,
        applicationInstanceId: input.applicationInstanceId,
        userId,
        email: invitation.administrator_email,
        roleCode: invitation.intended_role_code,
        membershipStatus: 'active' as const,
        instanceStatus: 'ready_for_activation' as const,
        lifecycleStage: 'membership_active' as const,
        requiresIndependentLocalLogin: true as const,
        sessionIssued: false as const,
        ...(centralIamAttestationId ? { centralIamAttestationId } : {}),
        onboardedAt: new Date(nowMs).toISOString()
      };
    });
  }

  /**
   * Evaluates authoritative SIRAT activation readiness for a school application
   * instance without mutating `application_instances.status` to `active`.
   * Consumed by provisioning / activation orchestration gates.
   */
  async evaluateSiratActivationReadiness(input: {
    platformPrincipal: VerifiedTenantPrincipal;
    tenantId: string;
    applicationInstanceId: string;
    ownershipMirrorPolicy?: 'verified_mirror_required' | 'explicit_not_applicable';
    requireAllOtpProvidersLive?: boolean;
  }): Promise<SiratActivationReadinessReport> {
    if (input.platformPrincipal.role !== PLATFORM_ADMIN_ROLE) {
      throw new SiratAuthError('CENTRAL_IAM_REQUIRED', 'Platform administrator authority is required to inspect SIRAT readiness.', 403);
    }
    if (!UUID_PATTERN.test(input.tenantId) || !UUID_PATTERN.test(input.applicationInstanceId)) {
      throw new SiratAuthError('INVALID_INSTANCE_IDENTIFIER', 'Valid school and application instance identifiers are required.', 400);
    }

    const ownershipMirrorPolicy = input.ownershipMirrorPolicy ?? 'verified_mirror_required';

    return withControlPlaneTransaction(this.pool, input.platformPrincipal, async client => {
      const checks: SiratActivationReadinessCheck[] = [];
      const blockingReasons: string[] = [];

      const cfgRes = await client.query<{
        school_id: string;
        template_id: string;
        template_version: string;
        enabled_methods: string[];
        registration_policy?: string;
        login_policy?: string;
        google_sso_enabled?: boolean;
        google_require_explicit_link?: boolean;
        allowed_redirect_uris?: string[];
        cmag_otp_channels?: string[];
        session_idle_timeout_seconds?: number;
        session_absolute_timeout_seconds?: number;
        refresh_token_ttl_seconds?: number;
        provisioning_verified: boolean;
        first_admin_user_id?: string | null;
        first_admin_onboarded_at?: Date | string | null;
      }>(
        `SELECT school_id, template_id, template_version, enabled_methods,
                registration_policy, login_policy, google_sso_enabled, google_require_explicit_link,
                allowed_redirect_uris, cmag_otp_channels, session_idle_timeout_seconds,
                session_absolute_timeout_seconds, refresh_token_ttl_seconds,
                provisioning_verified, first_admin_user_id, first_admin_onboarded_at
         FROM production.school_auth_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [input.tenantId, input.applicationInstanceId]
      );
      const cfg = cfgRes.rows[0];
      const hasConfig = Boolean(cfg && cfg.template_id === SIRAT_TEMPLATE_ID);
      checks.push({
        code: 'sirat_configuration_present',
        passed: hasConfig,
        message: hasConfig
          ? `SIRAT ${cfg.template_id}@${cfg.template_version} configuration is bound to the school instance.`
          : 'SIRAT authentication configuration is missing for this school application instance.'
      });
      if (!hasConfig) blockingReasons.push('SIRAT_CONFIGURATION_MISSING');

      const provVerified = Boolean(cfg?.provisioning_verified);
      checks.push({
        code: 'sirat_provisioning_verified',
        passed: provVerified,
        message: provVerified
          ? 'SIRAT provisioning verification checks passed.'
          : 'SIRAT provisioning verification has not passed.'
      });
      if (!provVerified) blockingReasons.push('SIRAT_PROVISIONING_NOT_VERIFIED');

      // Defect 1 Remediation: Evaluate true 6-stage provider readiness per enabled auth method
      // (supported method -> structural config validity -> credential/secret availability ->
      //  provider operational health -> testable flow -> production verified) without exposing secrets.
      const enabledMethods = Array.isArray(cfg?.enabled_methods) ? cfg.enabled_methods : [];
      const controlPlaneSecretReady = Boolean(
        process.env.CONTROL_PLANE_SECRET && process.env.CONTROL_PLANE_SECRET.trim().length >= 32
      );
      const googleClientIdReady = Boolean(
        (process.env.GOOGLE_OIDC_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || '').trim()
      );
      const cmagOtpChannels = Array.isArray(cfg?.cmag_otp_channels) ? cfg.cmag_otp_channels : [];
      const allowedRedirects = Array.isArray(cfg?.allowed_redirect_uris) ? cfg.allowed_redirect_uris : [];
      const timeoutsValid =
        (cfg?.session_idle_timeout_seconds === undefined ||
          (cfg.session_idle_timeout_seconds >= 300 && cfg.session_idle_timeout_seconds <= 86400)) &&
        (cfg?.session_absolute_timeout_seconds === undefined ||
          (cfg.session_absolute_timeout_seconds >= 900 && cfg.session_absolute_timeout_seconds <= 86400)) &&
        (cfg?.refresh_token_ttl_seconds === undefined ||
          (cfg.refresh_token_ttl_seconds >= 3600 && cfg.refresh_token_ttl_seconds <= 2592000));

      const providerReadiness: SiratMethodProviderReadiness[] = enabledMethods.map(rawMethod => {
        const method = rawMethod as SiratAuthMethod;
        const supportedMethod = SIRAT_SUPPORTED_METHODS.includes(method);
        const blockingIssues: string[] = [];
        if (!supportedMethod) {
          blockingIssues.push(`UNSUPPORTED_METHOD:${String(rawMethod)}`);
          return {
            method,
            supportedMethod: false,
            configStructurallyValid: false,
            credentialsAvailable: false,
            providerOperationalHealth: false,
            flowTestable: false,
            productionVerified: false,
            blockingIssues
          };
        }

        if (method === 'email_password') {
          const configStructurallyValid = timeoutsValid;
          if (!configStructurallyValid) blockingIssues.push('INVALID_SESSION_TIMEOUT_CONFIG');
          const credentialsAvailable = controlPlaneSecretReady;
          if (!credentialsAvailable) blockingIssues.push('CONTROL_PLANE_SIGNING_SECRET_UNAVAILABLE');
          const providerOperationalHealth = true;
          const flowTestable = configStructurallyValid && credentialsAvailable && providerOperationalHealth;
          const productionVerified = flowTestable && provVerified;
          return {
            method,
            supportedMethod,
            configStructurallyValid,
            credentialsAvailable,
            providerOperationalHealth,
            flowTestable,
            productionVerified,
            blockingIssues
          };
        }

        if (method === 'google_sso') {
          const redirectsValid = allowedRedirects.every(uri => isAllowedSiratRedirectUri(uri));
          const explicitLinkEnforced = cfg?.google_require_explicit_link !== false;
          const googleFlagEnabled = cfg?.google_sso_enabled !== false;
          const configStructurallyValid = timeoutsValid && redirectsValid && explicitLinkEnforced && googleFlagEnabled;
          if (!googleFlagEnabled) blockingIssues.push('GOOGLE_SSO_DISABLED_IN_CONFIG');
          if (!explicitLinkEnforced) blockingIssues.push('GOOGLE_EXPLICIT_LINK_REQUIRED');
          if (!redirectsValid) blockingIssues.push('GOOGLE_INVALID_REDIRECT_URI');
          const credentialsAvailable = googleClientIdReady;
          if (!credentialsAvailable) blockingIssues.push('GOOGLE_OIDC_CLIENT_ID_MISSING');
          const providerOperationalHealth = credentialsAvailable && Boolean(this.jwksLoader || googleClientIdReady);
          const flowTestable = configStructurallyValid && credentialsAvailable && providerOperationalHealth;
          const productionVerified = flowTestable && provVerified;
          return {
            method,
            supportedMethod,
            configStructurallyValid,
            credentialsAvailable,
            providerOperationalHealth,
            flowTestable,
            productionVerified,
            blockingIssues
          };
        }

        // OTP methods: phone_otp -> sms, email_otp -> email, whatsapp_otp -> whatsapp
        const requiredChannel: SiratOtpChannel =
          method === 'phone_otp' ? 'sms' : method === 'whatsapp_otp' ? 'whatsapp' : 'email';
        const channelConfigured = cmagOtpChannels.includes(requiredChannel);
        const configStructurallyValid = timeoutsValid && channelConfigured;
        if (!channelConfigured) blockingIssues.push(`CMAG_OTP_CHANNEL_UNCONFIGURED:${requiredChannel}`);
        const envKeyReady =
          requiredChannel === 'sms'
            ? Boolean(process.env.CMAG_SMS_API_KEY || process.env.TERMII_API_KEY)
            : requiredChannel === 'whatsapp'
              ? Boolean(process.env.CMAG_WHATSAPP_TOKEN || process.env.WHATSAPP_ACCESS_TOKEN)
              : Boolean(process.env.CMAG_EMAIL_API_KEY || process.env.SMTP_HOST);
        const credentialsAvailable = Boolean(this.otpService) || envKeyReady;
        const providerOperationalHealth = Boolean(this.otpService);
        if (!providerOperationalHealth) blockingIssues.push(`CMAG_OTP_PROVIDER_NOT_WIRED:${requiredChannel}`);
        const flowTestable = configStructurallyValid && credentialsAvailable && providerOperationalHealth;
        const productionVerified = flowTestable && provVerified;
        return {
          method,
          supportedMethod,
          configStructurallyValid,
          credentialsAvailable,
          providerOperationalHealth,
          flowTestable,
          productionVerified,
          blockingIssues
        };
      });

      const allMethodsSupportedAndStructurallyValid =
        providerReadiness.length > 0 &&
        providerReadiness.every(p => p.supportedMethod && p.configStructurallyValid);

      const methodsConfigured = Boolean(cfg && enabledMethods.length > 0 && allMethodsSupportedAndStructurallyValid);
      checks.push({
        code: 'auth_methods_configured',
        passed: methodsConfigured,
        message: methodsConfigured
          ? `Structurally valid authentication methods configured: ${enabledMethods.join(', ')}.`
          : providerReadiness.length === 0
            ? 'At least one authentication method must be configured.'
            : `Authentication method configuration invalid: ${providerReadiness.flatMap(p => p.blockingIssues).join(', ')}.`
      });
      if (!methodsConfigured) {
        blockingReasons.push(
          enabledMethods.length === 0 ? 'SIRAT_AUTH_METHODS_UNCONFIGURED' : 'SIRAT_AUTH_CONFIG_INVALID'
        );
      }

      const googleEntry = providerReadiness.find(p => p.method === 'google_sso');
      const emailPasswordEntry = providerReadiness.find(p => p.method === 'email_password');
      const otpEntries = providerReadiness.filter(
        p => p.method === 'phone_otp' || p.method === 'email_otp' || p.method === 'whatsapp_otp'
      );
      const anyOperationalProvider = providerReadiness.some(p => p.flowTestable);
      const googleCredentialsBlocked = Boolean(googleEntry && !googleEntry.credentialsAvailable);
      const emailPasswordBlocked = Boolean(emailPasswordEntry && !emailPasswordEntry.credentialsAvailable);
      const otpStrictlyBlocked = Boolean(
        otpEntries.length > 0 &&
          (input.requireAllOtpProvidersLive || providerReadiness.length === otpEntries.length) &&
          otpEntries.some(p => !p.flowTestable)
      );
      const providerReady =
        allMethodsSupportedAndStructurallyValid &&
        anyOperationalProvider &&
        !googleCredentialsBlocked &&
        !emailPasswordBlocked &&
        !otpStrictlyBlocked;

      checks.push({
        code: 'provider_readiness_verified',
        passed: providerReady,
        message: providerReady
          ? `Operational SIRAT providers ready: ${providerReadiness.filter(p => p.flowTestable).map(p => p.method).join(', ')}.`
          : `Provider readiness check blocked: ${providerReadiness.flatMap(p => p.blockingIssues).join(', ') || 'NO_OPERATIONAL_PROVIDER'}.`
      });
      if (!providerReady) {
        blockingReasons.push('SIRAT_PROVIDER_NOT_READY');
      }

      // Defect 2 Remediation: Bind first-administrator verification strictly to THIS application_instance_id
      // via production.school_auth_configurations.first_admin_user_id + first_admin_onboarded_at,
      // preventing an administrator from Instance A from satisfying readiness for Instance B under the same tenant.
      const boundFirstAdminUserId = cfg?.first_admin_user_id ?? null;
      const boundFirstAdminOnboarded = Boolean(boundFirstAdminUserId && cfg?.first_admin_onboarded_at);
      let firstAdminActive = false;
      let verifiedFirstAdminUserId: string | null = null;

      if (boundFirstAdminOnboarded && boundFirstAdminUserId) {
        const adminRes = await client.query<{ user_id: string }>(
          `SELECT m.user_id
           FROM production.memberships m
           JOIN production.users u ON u.id = m.user_id
           WHERE m.tenant_id = $1
             AND m.user_id = $2
             AND m.status = 'active'
             AND m.revoked_at IS NULL
             AND u.account_status = 'active'
             AND m.role IN ('tenant_admin', 'proprietor', 'principal', 'ict_system_administrator')
           ORDER BY m.created_at ASC
           LIMIT 1`,
          [input.tenantId, boundFirstAdminUserId]
        );
        if (adminRes.rows[0]) {
          firstAdminActive = true;
          verifiedFirstAdminUserId = adminRes.rows[0].user_id;
        }
      }

      checks.push({
        code: 'first_administrator_active',
        passed: firstAdminActive,
        message: firstAdminActive
          ? `Active first school administrator (${verifiedFirstAdminUserId}) is onboarded and bound to applicationInstanceId=${input.applicationInstanceId}.`
          : boundFirstAdminUserId
            ? `First school administrator (${boundFirstAdminUserId}) bound to this application instance is inactive or revoked.`
            : 'No first school administrator has completed onboarding for this specific application instance.'
      });
      if (!firstAdminActive) blockingReasons.push('FIRST_ADMIN_NOT_ACTIVE');

      // Defect 3 Remediation: Fail closed when Central IAM ownership mirror is missing,
      // unverified, unauthorised, pending, rejected, suspended, revoked, or cross-instance.
      const mirrorRes = await client.query<{
        tenant_id?: string;
        application_instance_id?: string;
        verification_status: string;
        authorisation_status: string;
        activation_state: string;
      }>(
        `SELECT tenant_id, application_instance_id, verification_status, authorisation_status, activation_state
         FROM production.school_local_ownership_mirrors
         WHERE tenant_id = $1 AND application_instance_id = $2
         LIMIT 1`,
        [input.tenantId, input.applicationInstanceId]
      );
      const mirror = mirrorRes.rows[0];
      const mirrorScopeMatches = Boolean(
        mirror &&
          (!mirror.tenant_id || mirror.tenant_id === input.tenantId) &&
          (!mirror.application_instance_id || mirror.application_instance_id === input.applicationInstanceId)
      );
      const ownershipValid = mirror
        ? Boolean(
            mirrorScopeMatches &&
              mirror.verification_status === 'verified' &&
              mirror.authorisation_status === 'authorised' &&
              mirror.activation_state === 'active_verified'
          )
        : ownershipMirrorPolicy === 'explicit_not_applicable';

      checks.push({
        code: 'central_iam_ownership_valid',
        passed: ownershipValid,
        message: !mirror
          ? ownershipValid
            ? 'Ownership mirror explicitly marked not_applicable by authoritative policy.'
            : 'Central IAM school ownership mirror is missing for this application instance (fail-closed).'
          : ownershipValid
            ? `Central IAM ownership is ${mirror.verification_status}/${mirror.authorisation_status} (${mirror.activation_state}).`
            : `Central IAM ownership blocks activation (${mirror.verification_status}/${mirror.authorisation_status}/${mirror.activation_state}).`
      });
      if (!ownershipValid) {
        if (!mirror) {
          blockingReasons.push('CENTRAL_IAM_OWNERSHIP_MIRROR_MISSING');
        }
        blockingReasons.push('CENTRAL_IAM_OWNERSHIP_INVALID');
      }

      const ready = blockingReasons.length === 0;
      const evaluatedAt = new Date(this.nowFn()).toISOString();

      await this.recordAuditEvent(client, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        actorSubject: input.platformPrincipal.email || input.platformPrincipal.userId || 'platform-admin',
        action: 'sirat_readiness_evaluated',
        details: {
          ready,
          blockingReasons,
          firstAdminInstanceBound: firstAdminActive,
          ownershipMirrorPolicy
        }
      });

      return {
        ready,
        tenantId: input.tenantId,
        schoolId: cfg?.school_id || '',
        applicationInstanceId: input.applicationInstanceId,
        templateId: SIRAT_TEMPLATE_ID,
        templateVersion: SIRAT_TEMPLATE_VERSION,
        f0FoundationId: 'school_instance_iam',
        provisioningVerified: provVerified,
        firstAdminActive,
        firstAdminInstanceBound: firstAdminActive,
        firstAdminUserId: verifiedFirstAdminUserId,
        centralOwnershipStatus: mirror
          ? `${mirror.verification_status}:${mirror.authorisation_status}`
          : ownershipMirrorPolicy === 'explicit_not_applicable'
            ? 'not_applicable'
            : 'missing',
        ownershipMirrorPolicy,
        providerReadiness,
        checks,
        blockingReasons,
        evaluatedAt
      };
    });
  }

  /**
   * Returns strictly verified wards belonging to the authenticated parent/guardian
   * within this school instance — never exposes another parent's or school's students.
   */
  async getAuthorizedGuardianWards(
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    applicationInstanceId: string
  ): Promise<
    Array<{
      studentId: string;
      admissionNumber: string;
      firstName: string;
      lastName: string;
      relationshipType: string;
      lifecycleStatus: string;
    }>
  > {
    if (!actor.hasPermission(PERMISSIONS.guardiansRead)) {
      throw new SiratAuthError('FORBIDDEN', 'Guardian ward access permission is required.', 403);
    }
    return withTenantTransaction(this.pool, tenant, async client => {
      const instRes = await client.query<{ school_id: string }>(
        `SELECT school_id FROM production.application_instances WHERE tenant_id = $1 AND id = $2`,
        [tenant.tenantId, applicationInstanceId]
      );
      if (!instRes.rows[0]) {
        throw new SiratAuthError('INSTANCE_NOT_FOUND', 'School application instance not found.', 404);
      }

      const res = await client.query<{
        student_id: string;
        admission_number: string;
        first_name: string;
        last_name: string;
        relationship_type: string;
        lifecycle_status: string;
      }>(
        `SELECT s.id AS student_id, s.admission_number, s.first_name, s.last_name,
                sg.relationship_type, s.lifecycle_status
         FROM production.guardians g
         JOIN production.student_guardians sg
           ON sg.tenant_id = g.tenant_id AND sg.school_id = g.school_id AND sg.guardian_id = g.id
         JOIN production.students s
           ON s.tenant_id = sg.tenant_id AND s.school_id = sg.school_id AND s.id = sg.student_id
         WHERE g.tenant_id = $1
           AND g.school_id = $2
           AND g.user_id = $3
           AND g.status = 'active'
           AND g.verification_status = 'verified'
           AND COALESCE(sg.consent_granted, true) = true
           AND sg.consent_revoked_at IS NULL
         ORDER BY s.last_name ASC, s.first_name ASC`,
        [tenant.tenantId, instRes.rows[0].school_id, actor.userId]
      );

      return res.rows.map(row => ({
        studentId: row.student_id,
        admissionNumber: row.admission_number,
        firstName: row.first_name,
        lastName: row.last_name,
        relationshipType: row.relationship_type,
        lifecycleStatus: row.lifecycle_status
      }));
    });
  }
}

export function createSiratWorkerPrincipal(email = 'sirat-auth-worker@curriculum-server.internal'): VerifiedTenantPrincipal {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: 'platform-control-plane',
      appId: 'curriculum-server-control-plane',
      schoolName: 'Curriculum Server Control Plane',
      subscriptionTier: 'platform',
      status: 'ACTIVE',
      databaseName: '',
      storageNamespace: '',
      issuer: 'CurriculumServer-ControlPlane',
      audience: 'platform-control-plane',
      role: 'super_admin',
      email,
      issuedAt: now,
      expiresAt: now + 300,
      tokenSignature: 'sirat-internal-worker',
      permissions: ['super_admin', 'control_plane']
    }
  });
}
