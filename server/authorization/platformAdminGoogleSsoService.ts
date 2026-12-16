/**
 * Curriculum Server Administration Plane & Curriculum Flow — Shared Google OAuth 2.0 / OIDC SSO Service.
 *
 * Architectural & Security Invariants:
 *  - Single centrally governed Google OAuth 2.0 Authorization Code flow + PKCE S256 + OIDC RS256 JWKS.
 *  - Serves BOTH administrative surfaces (`curriculum_server` and `curriculum_flow`) without duplicating
 *    identity providers, administrator tables, or OAuth clients.
 *  - ZERO Firebase Authentication dependencies or Firebase SDK usage.
 *  - Strictly separated from school-instance SIRAT (`server/authorization/siratAuthService.ts`).
 *    Platform admin sessions NEVER grant school-instance access; SIRAT sessions NEVER access
 *    either Curriculum Server Administration Plane or Curriculum Flow administration.
 *  - Authentication vs Authorization separation:
 *      1. Google cryptographically authenticates the user's identity (`sub`, verified `email`).
 *      2. Central IAM resolves and enforces explicit platform administrator records, active
 *         status, roles, permissions, and independent per-surface authorization (`curriculum_server`
 *         vs `curriculum_flow`).
 *      3. Never auto-creates platform administrator accounts, never auto-assigns `super_admin`,
 *         and never treats Google Workspace domain membership / email-domain match as authority.
 *  - Cross-domain authentication handoff between `curriculumserver.com.ng` and `curriculumflow.com.ng`
 *    uses short-lived (60s), single-use, origin- and surface-bound opaque handoff codes exchanged
 *    server-side for first-party HttpOnly cookies — NEVER passing Google or session tokens in URLs.
 *  - Never exposes Google access tokens, refresh tokens, ID tokens, or client secrets to
 *    browser JavaScript, frontend responses, cookies, or audit logs.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual
} from 'node:crypto';
import type { DatabasePool } from '../db/postgres';
import {
  createVerifiedTenantPrincipal,
  withControlPlaneTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import {
  verifyGoogleOidcIdToken,
  sanitizeAuditDetails,
  type GoogleCodeExchangeAdapter,
  type GoogleJwksLoader,
  type VerifiedGoogleOidcClaims
} from './siratAuthService';
import { isValidEmail, normalizeEmail } from '../schoolProvisioning';
import { ServerTenantTokenService } from '../tenantTokenService';

export const ADMIN_SESSION_COOKIE_NAME = 'cs_admin_session';
export const ADMIN_REFRESH_COOKIE_NAME = 'cs_admin_refresh';
export const ADMIN_OIDC_TX_COOKIE_NAME = 'cs_admin_oidc_tx';

export const GOOGLE_OIDC_AUTHORIZE_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_OIDC_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
export const GOOGLE_OIDC_SCOPES = 'openid email profile';

export const PLATFORM_ADMIN_ROLES = Object.freeze({
  superAdmin: 'super_admin',
  platformOperator: 'platform_operator',
  platformAuditor: 'platform_auditor',
  platformSupport: 'platform_support'
} as const);

export type PlatformAdminSurface = 'curriculum_server' | 'curriculum_flow';
export type PlatformAdminAuditSurface = PlatformAdminSurface | 'cross_surface';

export const CANONICAL_SURFACE_ORIGINS: Readonly<Record<PlatformAdminSurface, readonly string[]>> = Object.freeze({
  curriculum_server: Object.freeze([
    'https://curriculumserver.com.ng',
    'https://www.curriculumserver.com.ng'
  ]),
  curriculum_flow: Object.freeze([
    'https://curriculumflow.com.ng',
    'https://www.curriculumflow.com.ng'
  ])
});

export const PLATFORM_ADMIN_PERMISSIONS = Object.freeze({
  adminAccess: 'platform.admin.access',
  iamRead: 'platform.iam.read',
  iamManage: 'platform.iam.manage',
  auditRead: 'platform.audit.read',
  tenantsRead: 'platform.tenants.read',
  tenantsProvision: 'platform.tenants.provision',
  controlPlaneAll: 'platform.control_plane.all',
  flowAdminAccess: 'flow.admin.access',
  flowProvisioningManage: 'flow.provisioning.manage',
  flowTenantsConfigure: 'flow.tenants.configure',
  flowFeaturesManage: 'flow.features.manage',
  flowMonitoringRead: 'flow.monitoring.read',
  scmeDashboardRead: 'scme.dashboard.read',
  scmeCredentialsRegister: 'scme.credentials.register',
  scmeCredentialsRead: 'scme.credentials.read',
  scmeCredentialsManage: 'scme.credentials.manage',
  scmeCredentialsAccess: 'scme.credentials.access',
  scmeCredentialsRotate: 'scme.credentials.rotate',
  scmeCredentialsRevoke: 'scme.credentials.revoke',
  scmePoliciesManage: 'scme.policies.manage',
  scmeApprovalsManage: 'scme.approvals.manage',
  scmeCredentialsApprove: 'scme.credentials.approve',
  scmeIntegrationsManage: 'scme.integrations.manage',
  scmeAuditRead: 'scme.audit.read'
} as const);

export type PlatformAdminStatus = 'active' | 'suspended' | 'revoked';
export type PlatformAdminEnrollmentStatus =
  | 'enrolled'
  | 'pending_google_enrollment'
  | 'recovery_only';

export type PlatformAdminAuditEventType =
  | 'google_sso_initiated'
  | 'google_auth_succeeded'
  | 'google_auth_failed'
  | 'central_iam_authorized'
  | 'unauthorized_admin_access_attempt'
  | 'google_identity_linked'
  | 'google_identity_unlinked'
  | 'logout'
  | 'session_revoked'
  | 'refresh_token_rotated'
  | 'refresh_token_reuse_detected'
  | 'suspicious_auth_transaction'
  | 'curriculum_server_access'
  | 'curriculum_flow_access'
  | 'cross_surface_handoff_issued'
  | 'cross_surface_handoff_exchanged'
  | 'cross_surface_handoff_denied';

export interface PlatformAdministratorRecord {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly status: PlatformAdminStatus;
  readonly centralIamRoles: readonly string[];
  readonly centralIamPermissions: readonly string[];
  readonly enrollmentStatus: PlatformAdminEnrollmentStatus;
  readonly enrollmentSource: string;
  readonly suspendedAt?: string | null;
  readonly revokedAt?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PlatformAdminGoogleLinkRecord {
  readonly id: string;
  readonly adminId: string;
  readonly googleSub: string;
  readonly googleEmail: string;
  readonly linkingMethod: 'authenticated_link' | 'controlled_initial_enrollment';
  readonly linkedBy: string;
  readonly linkedAt: string;
  readonly unlinkedAt?: string | null;
  readonly unlinkedBy?: string | null;
  readonly unlinkReason?: string | null;
}

export interface PlatformAdminOidcTransactionRecord {
  readonly id: string;
  readonly stateHashHex: string;
  readonly nonce: string;
  readonly pkceVerifierCiphertext: string;
  readonly redirectUri: string;
  readonly intent: 'login' | 'link';
  readonly targetSurface: PlatformAdminSurface;
  readonly targetOrigin?: string | null;
  readonly targetAdminId?: string | null;
  readonly returnTo: string;
  readonly txCookieHashHex: string;
  readonly createdIp?: string | null;
  readonly createdUserAgent?: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly consumedAt?: string | null;
}

export interface PlatformAdminSessionRecord {
  readonly id: string;
  readonly adminId: string;
  readonly surface: PlatformAdminSurface;
  readonly centralSessionGroupId: string;
  readonly authMethod: 'google_oidc' | 'security_key';
  readonly googleSub?: string | null;
  readonly centralIamRoles: readonly string[];
  readonly centralIamPermissions: readonly string[];
  readonly sessionTokenHashHex: string;
  readonly tokenFamilyId: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly idleExpiresAt: string;
  readonly expiresAt: string;
  readonly revokedAt?: string | null;
  readonly revokedBy?: string | null;
  readonly revokeReason?: string | null;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
}

export interface PlatformAdminSurfaceHandoffRecord {
  readonly id: string;
  readonly codeHashHex: string;
  readonly adminId: string;
  readonly centralSessionGroupId: string;
  readonly sourceSurface: PlatformAdminSurface;
  readonly targetSurface: PlatformAdminSurface;
  readonly targetOrigin: string;
  readonly returnTo: string;
  readonly googleSub?: string | null;
  readonly authMethod: 'google_oidc' | 'security_key';
  readonly createdIp?: string | null;
  readonly createdUserAgent?: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly consumedAt?: string | null;
  readonly consumedIp?: string | null;
}

export interface PlatformAdminRefreshTokenRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly adminId: string;
  readonly tokenFamilyId: string;
  readonly tokenHashHex: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly usedAt?: string | null;
  readonly replacedByTokenId?: string | null;
  readonly revokedAt?: string | null;
}

export interface PlatformAdminAuditEventRecord {
  readonly id: string;
  readonly eventType: PlatformAdminAuditEventType;
  readonly outcome: 'success' | 'failure' | 'blocked';
  readonly surface: PlatformAdminAuditSurface;
  readonly correlationGroupId?: string | null;
  readonly adminId?: string | null;
  readonly actorEmail?: string | null;
  readonly googleSub?: string | null;
  readonly sessionId?: string | null;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  readonly reasonCode?: string | null;
  readonly details: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface GoogleOidcRuntimeConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly allowedRedirectUris: readonly string[];
}

export interface PlatformAdminSurfaceAuthorization {
  readonly canAccessCurriculumServer: boolean;
  readonly canAccessCurriculumFlow: boolean;
  readonly authorizedSurfaces: readonly PlatformAdminSurface[];
  readonly flowPermissions: readonly string[];
}

export interface PlatformAdminSessionPublicView {
  readonly authenticated: true;
  readonly authDomain: 'curriculum_server_administration_plane';
  readonly surface: PlatformAdminSurface;
  readonly centralSessionGroupId: string;
  readonly authorizedSurfaces: readonly PlatformAdminSurface[];
  readonly sessionId: string;
  readonly authMethod: 'google_oidc' | 'security_key';
  readonly expiresAt: string;
  readonly idleExpiresAt: string;
  readonly administrator: {
    readonly id: string;
    readonly email: string;
    readonly fullName: string;
    readonly status: PlatformAdminStatus;
    readonly roles: readonly string[];
    readonly permissions: readonly string[];
    readonly flowPermissions: readonly string[];
    readonly isSuperAdmin: boolean;
    readonly canAccessCurriculumServer: boolean;
    readonly canAccessCurriculumFlow: boolean;
    readonly googleLinked: boolean;
    readonly googleEmail?: string | null;
  };
  readonly controlPlaneToken?: string;
}

export class PlatformAdminSsoError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number
  ) {
    super(message);
    this.name = 'PlatformAdminSsoError';
  }
}

export interface PlatformAdminAuthStore {
  findAdminById(adminId: string): Promise<PlatformAdministratorRecord | null>;
  findAdminByEmail(email: string): Promise<PlatformAdministratorRecord | null>;
  findActiveGoogleLinkBySub(googleSub: string): Promise<PlatformAdminGoogleLinkRecord | null>;
  findActiveGoogleLinkByAdminId(adminId: string): Promise<PlatformAdminGoogleLinkRecord | null>;
  createGoogleLink(input: {
    adminId: string;
    googleSub: string;
    googleEmail: string;
    linkingMethod: 'authenticated_link' | 'controlled_initial_enrollment';
    linkedBy: string;
  }): Promise<PlatformAdminGoogleLinkRecord>;
  unlinkGoogleIdentity(input: {
    adminId: string;
    unlinkedBy: string;
    reason: string;
  }): Promise<boolean>;
  markAdminEnrolled(adminId: string): Promise<void>;

  createOidcTransaction(input: {
    stateHashHex: string;
    nonce: string;
    pkceVerifierCiphertext: string;
    redirectUri: string;
    intent: 'login' | 'link';
    targetSurface: PlatformAdminSurface;
    targetOrigin?: string | null;
    targetAdminId?: string | null;
    returnTo: string;
    txCookieHashHex: string;
    createdIp?: string | null;
    createdUserAgent?: string | null;
    expiresAt: Date;
  }): Promise<PlatformAdminOidcTransactionRecord>;
  findOidcTransactionByStateHash(stateHashHex: string): Promise<PlatformAdminOidcTransactionRecord | null>;
  consumeOidcTransaction(id: string, consumedAt: Date): Promise<boolean>;

  createSessionWithRefreshToken(input: {
    adminId: string;
    surface: PlatformAdminSurface;
    centralSessionGroupId: string;
    authMethod: 'google_oidc' | 'security_key';
    googleSub?: string | null;
    centralIamRoles: readonly string[];
    centralIamPermissions: readonly string[];
    sessionTokenHashHex: string;
    tokenFamilyId: string;
    idleExpiresAt: Date;
    expiresAt: Date;
    refreshTokenHashHex: string;
    refreshExpiresAt: Date;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{ session: PlatformAdminSessionRecord; refreshTokenId: string }>;

  findSessionByTokenHash(sessionTokenHashHex: string): Promise<PlatformAdminSessionRecord | null>;
  findSessionById(sessionId: string): Promise<PlatformAdminSessionRecord | null>;
  touchSession(sessionId: string, lastSeenAt: Date, nextIdleExpiresAt: Date): Promise<void>;
  revokeSessionById(sessionId: string, revokedBy: string, reason: string, revokedAt: Date): Promise<boolean>;
  revokeCentralSessionGroup(centralSessionGroupId: string, revokedBy: string, reason: string, revokedAt: Date): Promise<number>;
  isCentralSessionGroupRevoked(centralSessionGroupId: string): Promise<boolean>;
  revokeAllSessionsForAdmin(adminId: string, revokedBy: string, reason: string, revokedAt: Date): Promise<number>;
  revokeTokenFamily(tokenFamilyId: string, revokedBy: string, reason: string, revokedAt: Date): Promise<void>;

  createSurfaceHandoff(input: {
    codeHashHex: string;
    adminId: string;
    centralSessionGroupId: string;
    sourceSurface: PlatformAdminSurface;
    targetSurface: PlatformAdminSurface;
    targetOrigin: string;
    returnTo: string;
    googleSub?: string | null;
    authMethod: 'google_oidc' | 'security_key';
    createdIp?: string | null;
    createdUserAgent?: string | null;
    expiresAt: Date;
  }): Promise<PlatformAdminSurfaceHandoffRecord>;
  findSurfaceHandoffByCodeHash(codeHashHex: string): Promise<PlatformAdminSurfaceHandoffRecord | null>;
  consumeSurfaceHandoff(id: string, consumedAt: Date, consumedIp?: string | null): Promise<boolean>;

  findRefreshTokenByHash(tokenHashHex: string): Promise<PlatformAdminRefreshTokenRecord | null>;
  rotateRefreshTokenAtomic(input: {
    currentTokenId: string;
    sessionId: string;
    adminId: string;
    tokenFamilyId: string;
    nextTokenHashHex: string;
    nextRefreshExpiresAt: Date;
    nextIdleExpiresAt: Date;
    now: Date;
  }): Promise<{ rotated: boolean; nextTokenId?: string }>;

  appendAuditEvent(event: {
    eventType: PlatformAdminAuditEventType;
    outcome: 'success' | 'failure' | 'blocked';
    surface?: PlatformAdminAuditSurface;
    correlationGroupId?: string | null;
    adminId?: string | null;
    actorEmail?: string | null;
    googleSub?: string | null;
    sessionId?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    reasonCode?: string | null;
    details?: Record<string, unknown>;
  }): Promise<PlatformAdminAuditEventRecord>;
  listAuditEvents(limit: number): Promise<readonly PlatformAdminAuditEventRecord[]>;
}

// ============================================================================
// CRYPTO & SANITIZATION HELPERS
// ============================================================================

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function computePkceChallengeS256(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

function timingSafeHexEquals(leftHex: string, rightHex: string): boolean {
  if (!leftHex || !rightHex || leftHex.length !== rightHex.length) return false;
  try {
    return timingSafeEqual(Buffer.from(leftHex, 'hex'), Buffer.from(rightHex, 'hex'));
  } catch {
    return false;
  }
}

function deriveOidcVaultKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const secret = env.CONTROL_PLANE_SECRET || '';
  if (
    secret.length < 32 ||
    secret === 'default_insecure_secret' ||
    secret === 'dev_insecure_fallback_secret_curriculum_server_2026_secure'
  ) {
    throw new PlatformAdminSsoError(
      'AUTH_CONFIGURATION_UNAVAILABLE',
      'CONTROL_PLANE_SECRET (32+ chars, non-default) is required for Administration Plane SSO.',
      503
    );
  }
  return createHash('sha256').update(`cs-admin-oidc-vault:${secret}`).digest();
}

function encryptPkceVerifier(verifier: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = deriveOidcVaultKey(env);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(verifier, 'utf8'), cipher.final()]);
  return `${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted.toString('base64url')}`;
}

function decryptPkceVerifier(ciphertext: string, env: NodeJS.ProcessEnv = process.env): string {
  const [ivPart, tagPart, dataPart] = ciphertext.split('.');
  if (!ivPart || !tagPart || !dataPart) {
    throw new PlatformAdminSsoError('OIDC_STATE_INVALID', 'OAuth transaction verifier payload is malformed.', 400);
  }
  const key = deriveOidcVaultKey(env);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivPart, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataPart, 'base64url')),
    decipher.final()
  ]).toString('utf8');
}

export function normalizePlatformSurface(raw?: string | null): PlatformAdminSurface {
  const normalized = String(raw || '').trim().toLowerCase();
  if (normalized === 'curriculum_flow' || normalized === 'flow') {
    return 'curriculum_flow';
  }
  return 'curriculum_server';
}

export function sanitizeReturnToPath(
  raw?: string | null,
  surface: PlatformAdminSurface = 'curriculum_server'
): string {
  const fallback = surface === 'curriculum_flow' ? '/#/flow_admin' : '/#/platform_overview';
  if (!raw || typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\') || /[\r\n]/.test(trimmed)) {
    return fallback;
  }
  if (/^\/?(?:javascript|data|vbscript):/i.test(trimmed)) {
    return fallback;
  }
  return trimmed.slice(0, 256);
}

function validateRedirectUriValue(rawUri: string, env: NodeJS.ProcessEnv, errorCode: string, statusCode: number): string {
  const trimmed = rawUri.trim();
  if (!trimmed || trimmed.includes('*')) {
    throw new PlatformAdminSsoError(
      errorCode,
      'Redirect URI must be an exact URL without wildcards.',
      statusCode
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PlatformAdminSsoError(
      errorCode,
      'Redirect URI is not a valid URL.',
      statusCode
    );
  }
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  const isProd = env.NODE_ENV === 'production';
  if (parsed.username || parsed.password || parsed.hash) {
    throw new PlatformAdminSsoError(
      errorCode,
      'Redirect URI must not contain credentials or fragments.',
      statusCode
    );
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal && !isProd)) {
    throw new PlatformAdminSsoError(
      errorCode,
      'Redirect URI must use HTTPS in production.',
      statusCode
    );
  }
  return parsed.toString();
}

/**
 * Resolves Google OIDC credentials strictly from server-side environment variables.
 * Supports exact-match validation of an optional requested redirectUri against the
 * primary redirect URI and optional `GOOGLE_OIDC_ALLOWED_REDIRECT_URIS` allowlist.
 * Fails closed with `GOOGLE_OIDC_NOT_CONFIGURED` or `UNAPPROVED_REDIRECT_URI`.
 */
export function resolvePlatformGoogleOidcConfig(
  env: NodeJS.ProcessEnv = process.env,
  requestedRedirectUri?: string | null
): GoogleOidcRuntimeConfig {
  const clientId = (env.ADMIN_GOOGLE_OIDC_CLIENT_ID || env.GOOGLE_OIDC_CLIENT_ID || '').trim();
  const clientSecret = (env.ADMIN_GOOGLE_OIDC_CLIENT_SECRET || env.GOOGLE_OIDC_CLIENT_SECRET || '').trim();
  const primaryRedirectRaw = (env.ADMIN_GOOGLE_OIDC_REDIRECT_URI || env.GOOGLE_OIDC_REDIRECT_URI || '').trim();

  if (!clientId || !clientSecret || !primaryRedirectRaw) {
    throw new PlatformAdminSsoError(
      'GOOGLE_OIDC_NOT_CONFIGURED',
      'Google Single Sign-On for the Administration Plane is not configured. Set GOOGLE_OIDC_CLIENT_ID, GOOGLE_OIDC_CLIENT_SECRET, and GOOGLE_OIDC_REDIRECT_URI.',
      503
    );
  }

  const primaryRedirectUri = validateRedirectUriValue(primaryRedirectRaw, env, 'GOOGLE_OIDC_NOT_CONFIGURED', 503);
  const allowedSet = new Set<string>([primaryRedirectUri]);

  const extraRaw = (env.GOOGLE_OIDC_ALLOWED_REDIRECT_URIS || '').trim();
  if (extraRaw) {
    for (const candidate of extraRaw.split(',').map(v => v.trim()).filter(Boolean)) {
      allowedSet.add(validateRedirectUriValue(candidate, env, 'GOOGLE_OIDC_NOT_CONFIGURED', 503));
    }
  }

  let effectiveRedirectUri = primaryRedirectUri;
  if (requestedRedirectUri && requestedRedirectUri.trim()) {
    const validatedRequested = validateRedirectUriValue(
      requestedRedirectUri,
      env,
      'UNAPPROVED_REDIRECT_URI',
      400
    );
    if (!allowedSet.has(validatedRequested)) {
      throw new PlatformAdminSsoError(
        'UNAPPROVED_REDIRECT_URI',
        'Requested Google OAuth redirect URI is not in the exact approved callback allowlist.',
        400
      );
    }
    effectiveRedirectUri = validatedRequested;
  }

  return {
    clientId,
    clientSecret,
    redirectUri: effectiveRedirectUri,
    allowedRedirectUris: Object.freeze([...allowedSet])
  };
}

export function resolveApprovedSurfaceOrigins(
  surface: PlatformAdminSurface,
  env: NodeJS.ProcessEnv = process.env
): readonly string[] {
  const origins = new Set<string>(CANONICAL_SURFACE_ORIGINS[surface]);
  const isProd = env.NODE_ENV === 'production';

  // Include configured primary redirect URI origin for curriculum_server (or preview environments)
  const primaryRedirect = (env.ADMIN_GOOGLE_OIDC_REDIRECT_URI || env.GOOGLE_OIDC_REDIRECT_URI || '').trim();
  if (primaryRedirect) {
    try {
      const parsed = new URL(primaryRedirect);
      const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
      if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocal && !isProd)) {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed env here; resolvePlatformGoogleOidcConfig rejects it fail-closed.
    }
  }

  const extraOriginsRaw = (env.PLATFORM_ALLOWED_SURFACE_ORIGINS || '').trim();
  if (extraOriginsRaw) {
    for (const token of extraOriginsRaw.split(',').map(v => v.trim()).filter(Boolean)) {
      if (token.includes('*')) continue;
      // Support optional surface-prefixed format `curriculum_flow=https://...` or shared `https://...`
      const eqIdx = token.indexOf('=');
      let scopedSurface: PlatformAdminSurface | null = null;
      let originCandidate = token;
      if (eqIdx > 0) {
        const prefix = token.slice(0, eqIdx).trim().toLowerCase();
        if (prefix === 'curriculum_server' || prefix === 'curriculum_flow') {
          scopedSurface = prefix;
          originCandidate = token.slice(eqIdx + 1).trim();
        }
      }
      if (scopedSurface && scopedSurface !== surface) continue;
      try {
        const parsed = new URL(originCandidate);
        const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
        if (
          !parsed.username &&
          !parsed.password &&
          (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocal && !isProd))
        ) {
          origins.add(parsed.origin);
        }
      } catch {
        // Ignore unparseable configured entry
      }
    }
  }

  return Object.freeze([...origins]);
}

export function resolveApprovedSurfaceOrigin(
  surface: PlatformAdminSurface,
  requestedOrigin: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): string {
  const defaultOrigin = CANONICAL_SURFACE_ORIGINS[surface][0];
  if (!requestedOrigin || !requestedOrigin.trim()) {
    return defaultOrigin;
  }
  const trimmed = requestedOrigin.trim();
  if (trimmed.includes('*')) {
    throw new PlatformAdminSsoError(
      'UNAPPROVED_SURFACE_ORIGIN',
      'Wildcard origins are strictly prohibited for administrative SSO.',
      400
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PlatformAdminSsoError(
      'UNAPPROVED_SURFACE_ORIGIN',
      'Requested target surface origin is not a valid URL.',
      400
    );
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new PlatformAdminSsoError(
      'UNAPPROVED_SURFACE_ORIGIN',
      'Target surface origin must be a clean scheme+host(+port) origin.',
      400
    );
  }
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  const isProd = env.NODE_ENV === 'production';
  if (parsed.protocol === 'http:' && isLocal && !isProd) {
    return parsed.origin;
  }
  if (parsed.protocol !== 'https:') {
    throw new PlatformAdminSsoError(
      'UNAPPROVED_SURFACE_ORIGIN',
      'Target surface origin must use HTTPS.',
      400
    );
  }
  const approved = resolveApprovedSurfaceOrigins(surface, env);
  if (!approved.includes(parsed.origin)) {
    throw new PlatformAdminSsoError(
      'UNAPPROVED_SURFACE_ORIGIN',
      `Origin '${parsed.origin}' is not approved for surface '${surface}'.`,
      400
    );
  }
  return parsed.origin;
}

/**
 * Evaluates independent Central IAM authorization for Curriculum Server Administration Plane
 * vs Curriculum Flow surface.
 *
 * Rules:
 *  - `super_admin` or `platform.control_plane.all` grants access to BOTH surfaces.
 *  - `platform.*` permissions grant access to `curriculum_server` ONLY (never automatically Flow).
 *  - `flow.*` permissions grant access to `curriculum_flow` ONLY (never automatically Server).
 *  - Inactive (`suspended` or `revoked`) accounts have ZERO surface access.
 */
export function evaluatePlatformAdminSurfaceAuthorization(
  admin: Pick<PlatformAdministratorRecord, 'status' | 'centralIamRoles' | 'centralIamPermissions'>
): PlatformAdminSurfaceAuthorization {
  if (admin.status !== 'active') {
    return {
      canAccessCurriculumServer: false,
      canAccessCurriculumFlow: false,
      authorizedSurfaces: [],
      flowPermissions: []
    };
  }
  const roles = admin.centralIamRoles || [];
  const perms = admin.centralIamPermissions || [];
  const isSuperAdmin =
    roles.includes(PLATFORM_ADMIN_ROLES.superAdmin) ||
    perms.includes(PLATFORM_ADMIN_PERMISSIONS.controlPlaneAll);

  const hasPlatformPerm = perms.some(p => p.startsWith('platform.') || p.startsWith('scme.'));
  const explicitFlowPerms = perms.filter(p => p.startsWith('flow.'));
  const allFlowPerms = isSuperAdmin
    ? [
        PLATFORM_ADMIN_PERMISSIONS.flowAdminAccess,
        PLATFORM_ADMIN_PERMISSIONS.flowProvisioningManage,
        PLATFORM_ADMIN_PERMISSIONS.flowTenantsConfigure,
        PLATFORM_ADMIN_PERMISSIONS.flowFeaturesManage,
        PLATFORM_ADMIN_PERMISSIONS.flowMonitoringRead
      ]
    : explicitFlowPerms;

  const canAccessCurriculumServer = roles.length > 0 && (isSuperAdmin || hasPlatformPerm);
  const canAccessCurriculumFlow = roles.length > 0 && (isSuperAdmin || explicitFlowPerms.length > 0);
  const authorizedSurfaces: PlatformAdminSurface[] = [];
  if (canAccessCurriculumServer) authorizedSurfaces.push('curriculum_server');
  if (canAccessCurriculumFlow) authorizedSurfaces.push('curriculum_flow');

  return {
    canAccessCurriculumServer,
    canAccessCurriculumFlow,
    authorizedSurfaces: Object.freeze(authorizedSurfaces),
    flowPermissions: Object.freeze(Array.from(new Set(allFlowPerms)))
  };
}

export function hasRequiredFlowPermissions(
  admin: Pick<PlatformAdministratorRecord, 'status' | 'centralIamRoles' | 'centralIamPermissions'>,
  requiredPermissions: readonly string[] = []
): boolean {
  const authz = evaluatePlatformAdminSurfaceAuthorization(admin);
  if (!authz.canAccessCurriculumFlow) return false;
  if (requiredPermissions.length === 0) return true;
  if (
    admin.centralIamRoles.includes(PLATFORM_ADMIN_ROLES.superAdmin) ||
    admin.centralIamPermissions.includes(PLATFORM_ADMIN_PERMISSIONS.controlPlaneAll)
  ) {
    return true;
  }
  return requiredPermissions.every(perm => admin.centralIamPermissions.includes(perm));
}

export function isPlatformGoogleOidcConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    resolvePlatformGoogleOidcConfig(env);
    return true;
  } catch {
    return false;
  }
}

export async function defaultPlatformGoogleCodeExchange(
  input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    clientId: string;
  },
  clientSecret: string
): Promise<{ idToken: string }> {
  if (!clientSecret) {
    throw new PlatformAdminSsoError(
      'GOOGLE_OIDC_NOT_CONFIGURED',
      'Google OAuth client secret is not configured.',
      503
    );
  }
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    client_id: input.clientId,
    client_secret: clientSecret,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier
  });

  const response = await fetch(GOOGLE_OIDC_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(10_000)
  });

  if (!response.ok) {
    throw new PlatformAdminSsoError(
      'GOOGLE_OIDC_EXCHANGE_FAILED',
      'Google authorization code exchange failed.',
      401
    );
  }
  const payload = (await response.json()) as { id_token?: unknown };
  if (typeof payload.id_token !== 'string' || !payload.id_token) {
    throw new PlatformAdminSsoError(
      'GOOGLE_OIDC_MISSING_ID_TOKEN',
      'Google token response did not include a valid ID token.',
      401
    );
  }
  // Discard Google access_token / refresh_token immediately — NEVER return or store them.
  return { idToken: payload.id_token };
}

// ============================================================================
// POSTGRESQL PRODUCTION STORE (CONTROL PLANE CONTEXT + FORCED RLS)
// ============================================================================

function createPlatformSsoSystemPrincipal(): VerifiedTenantPrincipal {
  const nowSec = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: 'platform-control-plane',
      appId: 'curriculum-server',
      schoolName: 'Curriculum Server Control Plane',
      subscriptionTier: 'platform',
      status: 'ACTIVE',
      databaseName: 'control_plane',
      storageNamespace: '/storage/control-plane',
      role: 'super_admin',
      permissions: ['platform.control_plane.all'],
      email: 'central-iam-sso@curriculumserver.local',
      userId: 'central-iam-sso-engine',
      sessionId: 'central-iam-sso-tx',
      issuer: 'CurriculumServer-ControlPlane',
      audience: 'platform-control-plane',
      issuedAt: nowSec,
      expiresAt: nowSec + 300,
      tokenSignature: 'control-plane-internal-sso'
    }
  });
}

interface AdminRow {
  id: string;
  email: string;
  full_name: string;
  status: PlatformAdminStatus;
  central_iam_roles: string[];
  central_iam_permissions: string[];
  enrollment_status: PlatformAdminEnrollmentStatus;
  enrollment_source: string;
  suspended_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function mapAdminRow(row: AdminRow): PlatformAdministratorRecord {
  return {
    id: row.id,
    email: normalizeEmail(row.email),
    fullName: row.full_name,
    status: row.status,
    centralIamRoles: [...(row.central_iam_roles || [])],
    centralIamPermissions: [...(row.central_iam_permissions || [])],
    enrollmentStatus: row.enrollment_status,
    enrollmentSource: row.enrollment_source,
    suspendedAt: row.suspended_at?.toISOString() ?? null,
    revokedAt: row.revoked_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}

export class PostgresPlatformAdminAuthStore implements PlatformAdminAuthStore {
  constructor(private readonly pool: DatabasePool) {}

  private withTx<T>(fn: Parameters<typeof withControlPlaneTransaction<T>>[2]): Promise<T> {
    return withControlPlaneTransaction(this.pool, createPlatformSsoSystemPrincipal(), fn);
  }

  async findAdminById(adminId: string): Promise<PlatformAdministratorRecord | null> {
    return this.withTx(async client => {
      const res = await client.query<AdminRow>(
        `SELECT * FROM control_plane.platform_administrators WHERE id = $1 LIMIT 1`,
        [adminId]
      );
      return res.rows[0] ? mapAdminRow(res.rows[0]) : null;
    });
  }

  async findAdminByEmail(email: string): Promise<PlatformAdministratorRecord | null> {
    return this.withTx(async client => {
      const res = await client.query<AdminRow>(
        `SELECT * FROM control_plane.platform_administrators WHERE lower(email) = lower($1) LIMIT 1`,
        [normalizeEmail(email)]
      );
      return res.rows[0] ? mapAdminRow(res.rows[0]) : null;
    });
  }

  async findActiveGoogleLinkBySub(googleSub: string): Promise<PlatformAdminGoogleLinkRecord | null> {
    return this.withTx(async client => {
      const res = await client.query<{
        id: string;
        admin_id: string;
        google_sub: string;
        google_email: string;
        linking_method: 'authenticated_link' | 'controlled_initial_enrollment';
        linked_by: string;
        linked_at: Date;
        unlinked_at: Date | null;
        unlinked_by: string | null;
        unlink_reason: string | null;
      }>(
        `SELECT * FROM control_plane.platform_admin_google_links
         WHERE google_sub = $1 AND unlinked_at IS NULL LIMIT 1`,
        [googleSub]
      );
      const r = res.rows[0];
      if (!r) return null;
      return {
        id: r.id,
        adminId: r.admin_id,
        googleSub: r.google_sub,
        googleEmail: normalizeEmail(r.google_email),
        linkingMethod: r.linking_method,
        linkedBy: r.linked_by,
        linkedAt: r.linked_at.toISOString(),
        unlinkedAt: r.unlinked_at?.toISOString() ?? null,
        unlinkedBy: r.unlinked_by,
        unlinkReason: r.unlink_reason
      };
    });
  }

  async findActiveGoogleLinkByAdminId(adminId: string): Promise<PlatformAdminGoogleLinkRecord | null> {
    return this.withTx(async client => {
      const res = await client.query<{
        id: string;
        admin_id: string;
        google_sub: string;
        google_email: string;
        linking_method: 'authenticated_link' | 'controlled_initial_enrollment';
        linked_by: string;
        linked_at: Date;
        unlinked_at: Date | null;
        unlinked_by: string | null;
        unlink_reason: string | null;
      }>(
        `SELECT * FROM control_plane.platform_admin_google_links
         WHERE admin_id = $1 AND unlinked_at IS NULL LIMIT 1`,
        [adminId]
      );
      const r = res.rows[0];
      if (!r) return null;
      return {
        id: r.id,
        adminId: r.admin_id,
        googleSub: r.google_sub,
        googleEmail: normalizeEmail(r.google_email),
        linkingMethod: r.linking_method,
        linkedBy: r.linked_by,
        linkedAt: r.linked_at.toISOString(),
        unlinkedAt: r.unlinked_at?.toISOString() ?? null,
        unlinkedBy: r.unlinked_by,
        unlinkReason: r.unlink_reason
      };
    });
  }

  async createGoogleLink(input: {
    adminId: string;
    googleSub: string;
    googleEmail: string;
    linkingMethod: 'authenticated_link' | 'controlled_initial_enrollment';
    linkedBy: string;
  }): Promise<PlatformAdminGoogleLinkRecord> {
    return this.withTx(async client => {
      const res = await client.query<{
        id: string;
        admin_id: string;
        google_sub: string;
        google_email: string;
        linking_method: 'authenticated_link' | 'controlled_initial_enrollment';
        linked_by: string;
        linked_at: Date;
      }>(
        `INSERT INTO control_plane.platform_admin_google_links (
           admin_id, google_sub, google_email, linking_method, linked_by
         ) VALUES ($1, $2, $3, $4, $5)
         RETURNING id, admin_id, google_sub, google_email, linking_method, linked_by, linked_at`,
        [input.adminId, input.googleSub, normalizeEmail(input.googleEmail), input.linkingMethod, input.linkedBy]
      );
      const r = res.rows[0];
      return {
        id: r.id,
        adminId: r.admin_id,
        googleSub: r.google_sub,
        googleEmail: normalizeEmail(r.google_email),
        linkingMethod: r.linking_method,
        linkedBy: r.linked_by,
        linkedAt: r.linked_at.toISOString(),
        unlinkedAt: null
      };
    });
  }

  async unlinkGoogleIdentity(input: {
    adminId: string;
    unlinkedBy: string;
    reason: string;
  }): Promise<boolean> {
    return this.withTx(async client => {
      const res = await client.query(
        `UPDATE control_plane.platform_admin_google_links
         SET unlinked_at = now(), unlinked_by = $2, unlink_reason = $3
         WHERE admin_id = $1 AND unlinked_at IS NULL`,
        [input.adminId, input.unlinkedBy, input.reason]
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async markAdminEnrolled(adminId: string): Promise<void> {
    await this.withTx(async client => {
      await client.query(
        `UPDATE control_plane.platform_administrators
         SET enrollment_status = 'enrolled', updated_at = now()
         WHERE id = $1 AND enrollment_status = 'pending_google_enrollment'`,
        [adminId]
      );
    });
  }

  async createOidcTransaction(input: {
    stateHashHex: string;
    nonce: string;
    pkceVerifierCiphertext: string;
    redirectUri: string;
    intent: 'login' | 'link';
    targetSurface: PlatformAdminSurface;
    targetOrigin?: string | null;
    targetAdminId?: string | null;
    returnTo: string;
    txCookieHashHex: string;
    createdIp?: string | null;
    createdUserAgent?: string | null;
    expiresAt: Date;
  }): Promise<PlatformAdminOidcTransactionRecord> {
    return this.withTx(async client => {
      const res = await client.query<{
        id: string;
        nonce: string;
        pkce_verifier_ciphertext: string;
        redirect_uri: string;
        intent: 'login' | 'link';
        target_surface: PlatformAdminSurface;
        target_origin: string | null;
        target_admin_id: string | null;
        return_to: string;
        created_ip: string | null;
        created_user_agent: string | null;
        created_at: Date;
        expires_at: Date;
        consumed_at: Date | null;
      }>(
        `INSERT INTO control_plane.platform_admin_oidc_transactions (
           state_hash, nonce, pkce_verifier_ciphertext, redirect_uri, intent,
           target_surface, target_origin, target_admin_id, return_to, tx_cookie_hash,
           created_ip, created_user_agent, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING id, nonce, pkce_verifier_ciphertext, redirect_uri, intent,
                   target_surface, target_origin, target_admin_id, return_to,
                   created_ip, created_user_agent, created_at, expires_at, consumed_at`,
        [
          Buffer.from(input.stateHashHex, 'hex'),
          input.nonce,
          input.pkceVerifierCiphertext,
          input.redirectUri,
          input.intent,
          input.targetSurface,
          input.targetOrigin ?? null,
          input.targetAdminId ?? null,
          input.returnTo,
          Buffer.from(input.txCookieHashHex, 'hex'),
          input.createdIp?.slice(0, 120) ?? null,
          input.createdUserAgent?.slice(0, 256) ?? null,
          input.expiresAt
        ]
      );
      const r = res.rows[0];
      return {
        id: r.id,
        stateHashHex: input.stateHashHex,
        nonce: r.nonce,
        pkceVerifierCiphertext: r.pkce_verifier_ciphertext,
        redirectUri: r.redirect_uri,
        intent: r.intent,
        targetSurface: r.target_surface,
        targetOrigin: r.target_origin,
        targetAdminId: r.target_admin_id,
        returnTo: r.return_to,
        txCookieHashHex: input.txCookieHashHex,
        createdIp: r.created_ip,
        createdUserAgent: r.created_user_agent,
        createdAt: r.created_at.toISOString(),
        expiresAt: r.expires_at.toISOString(),
        consumedAt: r.consumed_at?.toISOString() ?? null
      };
    });
  }

  async findOidcTransactionByStateHash(stateHashHex: string): Promise<PlatformAdminOidcTransactionRecord | null> {
    return this.withTx(async client => {
      const res = await client.query<{
        id: string;
        state_hash: Buffer;
        nonce: string;
        pkce_verifier_ciphertext: string;
        redirect_uri: string;
        intent: 'login' | 'link';
        target_surface: PlatformAdminSurface;
        target_origin: string | null;
        target_admin_id: string | null;
        return_to: string;
        tx_cookie_hash: Buffer;
        created_ip: string | null;
        created_user_agent: string | null;
        created_at: Date;
        expires_at: Date;
        consumed_at: Date | null;
      }>(
        `SELECT * FROM control_plane.platform_admin_oidc_transactions
         WHERE state_hash = $1 LIMIT 1`,
        [Buffer.from(stateHashHex, 'hex')]
      );
      const r = res.rows[0];
      if (!r) return null;
      return {
        id: r.id,
        stateHashHex: r.state_hash.toString('hex'),
        nonce: r.nonce,
        pkceVerifierCiphertext: r.pkce_verifier_ciphertext,
        redirectUri: r.redirect_uri,
        intent: r.intent,
        targetSurface: r.target_surface || 'curriculum_server',
        targetOrigin: r.target_origin,
        targetAdminId: r.target_admin_id,
        returnTo: r.return_to,
        txCookieHashHex: r.tx_cookie_hash.toString('hex'),
        createdIp: r.created_ip,
        createdUserAgent: r.created_user_agent,
        createdAt: r.created_at.toISOString(),
        expiresAt: r.expires_at.toISOString(),
        consumedAt: r.consumed_at?.toISOString() ?? null
      };
    });
  }

  async consumeOidcTransaction(id: string, consumedAt: Date): Promise<boolean> {
    return this.withTx(async client => {
      const res = await client.query(
        `UPDATE control_plane.platform_admin_oidc_transactions
         SET consumed_at = $2
         WHERE id = $1 AND consumed_at IS NULL`,
        [id, consumedAt]
      );
      return (res.rowCount ?? 0) === 1;
    });
  }

  async createSessionWithRefreshToken(input: {
    adminId: string;
    surface: PlatformAdminSurface;
    centralSessionGroupId: string;
    authMethod: 'google_oidc' | 'security_key';
    googleSub?: string | null;
    centralIamRoles: readonly string[];
    centralIamPermissions: readonly string[];
    sessionTokenHashHex: string;
    tokenFamilyId: string;
    idleExpiresAt: Date;
    expiresAt: Date;
    refreshTokenHashHex: string;
    refreshExpiresAt: Date;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{ session: PlatformAdminSessionRecord; refreshTokenId: string }> {
    return this.withTx(async client => {
      const sessRes = await client.query<{
        id: string;
        created_at: Date;
        last_seen_at: Date;
      }>(
        `INSERT INTO control_plane.platform_admin_sessions (
           admin_id, surface, central_session_group_id, auth_method, google_sub,
           central_iam_roles, central_iam_permissions, session_token_hash,
           token_family_id, idle_expires_at, expires_at, ip_address, user_agent
         ) VALUES ($1, $2, $3, $4, $5, $6::text[], $7::text[], $8, $9, $10, $11, $12, $13)
         RETURNING id, created_at, last_seen_at`,
        [
          input.adminId,
          input.surface,
          input.centralSessionGroupId,
          input.authMethod,
          input.googleSub ?? null,
          [...input.centralIamRoles],
          [...input.centralIamPermissions],
          Buffer.from(input.sessionTokenHashHex, 'hex'),
          input.tokenFamilyId,
          input.idleExpiresAt,
          input.expiresAt,
          input.ipAddress?.slice(0, 120) ?? null,
          input.userAgent?.slice(0, 256) ?? null
        ]
      );
      const sessRow = sessRes.rows[0];
      const refRes = await client.query<{ id: string }>(
        `INSERT INTO control_plane.platform_admin_refresh_tokens (
           session_id, admin_id, token_family_id, token_hash, expires_at
         ) VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [
          sessRow.id,
          input.adminId,
          input.tokenFamilyId,
          Buffer.from(input.refreshTokenHashHex, 'hex'),
          input.refreshExpiresAt
        ]
      );
      return {
        session: {
          id: sessRow.id,
          adminId: input.adminId,
          surface: input.surface,
          centralSessionGroupId: input.centralSessionGroupId,
          authMethod: input.authMethod,
          googleSub: input.googleSub ?? null,
          centralIamRoles: [...input.centralIamRoles],
          centralIamPermissions: [...input.centralIamPermissions],
          sessionTokenHashHex: input.sessionTokenHashHex,
          tokenFamilyId: input.tokenFamilyId,
          createdAt: sessRow.created_at.toISOString(),
          lastSeenAt: sessRow.last_seen_at.toISOString(),
          idleExpiresAt: input.idleExpiresAt.toISOString(),
          expiresAt: input.expiresAt.toISOString(),
          revokedAt: null,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null
        },
        refreshTokenId: refRes.rows[0].id
      };
    });
  }

  private mapSessionRow(r: {
    id: string;
    admin_id: string;
    surface?: PlatformAdminSurface;
    central_session_group_id?: string;
    auth_method: 'google_oidc' | 'security_key';
    google_sub: string | null;
    central_iam_roles: string[];
    central_iam_permissions: string[];
    session_token_hash: Buffer;
    token_family_id: string;
    created_at: Date;
    last_seen_at: Date;
    idle_expires_at: Date;
    expires_at: Date;
    revoked_at: Date | null;
    revoked_by: string | null;
    revoke_reason: string | null;
    ip_address: string | null;
    user_agent: string | null;
  }): PlatformAdminSessionRecord {
    return {
      id: r.id,
      adminId: r.admin_id,
      surface: r.surface || 'curriculum_server',
      centralSessionGroupId: r.central_session_group_id || r.token_family_id,
      authMethod: r.auth_method,
      googleSub: r.google_sub,
      centralIamRoles: [...(r.central_iam_roles || [])],
      centralIamPermissions: [...(r.central_iam_permissions || [])],
      sessionTokenHashHex: r.session_token_hash.toString('hex'),
      tokenFamilyId: r.token_family_id,
      createdAt: r.created_at.toISOString(),
      lastSeenAt: r.last_seen_at.toISOString(),
      idleExpiresAt: r.idle_expires_at.toISOString(),
      expiresAt: r.expires_at.toISOString(),
      revokedAt: r.revoked_at?.toISOString() ?? null,
      revokedBy: r.revoked_by,
      revokeReason: r.revoke_reason,
      ipAddress: r.ip_address,
      userAgent: r.user_agent
    };
  }

  async findSessionByTokenHash(sessionTokenHashHex: string): Promise<PlatformAdminSessionRecord | null> {
    return this.withTx(async client => {
      const res = await client.query<Parameters<typeof this.mapSessionRow>[0]>(
        `SELECT * FROM control_plane.platform_admin_sessions WHERE session_token_hash = $1 LIMIT 1`,
        [Buffer.from(sessionTokenHashHex, 'hex')]
      );
      return res.rows[0] ? this.mapSessionRow(res.rows[0]) : null;
    });
  }

  async findSessionById(sessionId: string): Promise<PlatformAdminSessionRecord | null> {
    return this.withTx(async client => {
      const res = await client.query<Parameters<typeof this.mapSessionRow>[0]>(
        `SELECT * FROM control_plane.platform_admin_sessions WHERE id = $1 LIMIT 1`,
        [sessionId]
      );
      return res.rows[0] ? this.mapSessionRow(res.rows[0]) : null;
    });
  }

  async touchSession(sessionId: string, lastSeenAt: Date, nextIdleExpiresAt: Date): Promise<void> {
    await this.withTx(async client => {
      await client.query(
        `UPDATE control_plane.platform_admin_sessions
         SET last_seen_at = $2, idle_expires_at = $3
         WHERE id = $1 AND revoked_at IS NULL`,
        [sessionId, lastSeenAt, nextIdleExpiresAt]
      );
    });
  }

  async revokeSessionById(sessionId: string, revokedBy: string, reason: string, revokedAt: Date): Promise<boolean> {
    return this.withTx(async client => {
      const res = await client.query(
        `UPDATE control_plane.platform_admin_sessions
         SET revoked_at = $2, revoked_by = $3, revoke_reason = $4
         WHERE id = $1 AND revoked_at IS NULL`,
        [sessionId, revokedAt, revokedBy, reason]
      );
      await client.query(
        `UPDATE control_plane.platform_admin_refresh_tokens
         SET revoked_at = $2
         WHERE session_id = $1 AND revoked_at IS NULL`,
        [sessionId, revokedAt]
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async revokeCentralSessionGroup(
    centralSessionGroupId: string,
    revokedBy: string,
    reason: string,
    revokedAt: Date
  ): Promise<number> {
    return this.withTx(async client => {
      const res = await client.query<{ id: string }>(
        `UPDATE control_plane.platform_admin_sessions
         SET revoked_at = $2, revoked_by = $3, revoke_reason = $4
         WHERE central_session_group_id = $1 AND revoked_at IS NULL
         RETURNING id`,
        [centralSessionGroupId, revokedAt, revokedBy, reason]
      );
      await client.query(
        `UPDATE control_plane.platform_admin_refresh_tokens rt
         SET revoked_at = $2
         FROM control_plane.platform_admin_sessions s
         WHERE rt.session_id = s.id
           AND s.central_session_group_id = $1
           AND rt.revoked_at IS NULL`,
        [centralSessionGroupId, revokedAt]
      );
      await client.query(
        `UPDATE control_plane.platform_admin_surface_handoffs
         SET consumed_at = $2
         WHERE central_session_group_id = $1 AND consumed_at IS NULL`,
        [centralSessionGroupId, revokedAt]
      );
      return res.rowCount ?? 0;
    });
  }

  async isCentralSessionGroupRevoked(centralSessionGroupId: string): Promise<boolean> {
    return this.withTx(async client => {
      const res = await client.query<{ total: string; revoked: string }>(
        `SELECT COUNT(*)::text AS total,
                COUNT(*) FILTER (WHERE revoked_at IS NOT NULL)::text AS revoked
         FROM control_plane.platform_admin_sessions
         WHERE central_session_group_id = $1`,
        [centralSessionGroupId]
      );
      const total = Number(res.rows[0]?.total ?? 0);
      const revoked = Number(res.rows[0]?.revoked ?? 0);
      return total > 0 && revoked === total;
    });
  }

  async revokeAllSessionsForAdmin(adminId: string, revokedBy: string, reason: string, revokedAt: Date): Promise<number> {
    return this.withTx(async client => {
      const res = await client.query(
        `UPDATE control_plane.platform_admin_sessions
         SET revoked_at = $2, revoked_by = $3, revoke_reason = $4
         WHERE admin_id = $1 AND revoked_at IS NULL`,
        [adminId, revokedAt, revokedBy, reason]
      );
      await client.query(
        `UPDATE control_plane.platform_admin_refresh_tokens
         SET revoked_at = $2
         WHERE admin_id = $1 AND revoked_at IS NULL`,
        [adminId, revokedAt]
      );
      await client.query(
        `UPDATE control_plane.platform_admin_surface_handoffs
         SET consumed_at = $2
         WHERE admin_id = $1 AND consumed_at IS NULL`,
        [adminId, revokedAt]
      );
      return res.rowCount ?? 0;
    });
  }

  async revokeTokenFamily(tokenFamilyId: string, revokedBy: string, reason: string, revokedAt: Date): Promise<void> {
    await this.withTx(async client => {
      await client.query(
        `UPDATE control_plane.platform_admin_refresh_tokens
         SET revoked_at = $2
         WHERE token_family_id = $1 AND revoked_at IS NULL`,
        [tokenFamilyId, revokedAt]
      );
      await client.query(
        `UPDATE control_plane.platform_admin_sessions
         SET revoked_at = $2, revoked_by = $3, revoke_reason = $4
         WHERE token_family_id = $1 AND revoked_at IS NULL`,
        [tokenFamilyId, revokedAt, revokedBy, reason]
      );
    });
  }

  async createSurfaceHandoff(input: {
    codeHashHex: string;
    adminId: string;
    centralSessionGroupId: string;
    sourceSurface: PlatformAdminSurface;
    targetSurface: PlatformAdminSurface;
    targetOrigin: string;
    returnTo: string;
    googleSub?: string | null;
    authMethod: 'google_oidc' | 'security_key';
    createdIp?: string | null;
    createdUserAgent?: string | null;
    expiresAt: Date;
  }): Promise<PlatformAdminSurfaceHandoffRecord> {
    return this.withTx(async client => {
      const res = await client.query<{ id: string; created_at: Date }>(
        `INSERT INTO control_plane.platform_admin_surface_handoffs (
           code_hash, admin_id, central_session_group_id, source_surface, target_surface,
           target_origin, return_to, google_sub, auth_method, created_ip, created_user_agent, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING id, created_at`,
        [
          Buffer.from(input.codeHashHex, 'hex'),
          input.adminId,
          input.centralSessionGroupId,
          input.sourceSurface,
          input.targetSurface,
          input.targetOrigin,
          input.returnTo,
          input.googleSub ?? null,
          input.authMethod,
          input.createdIp?.slice(0, 120) ?? null,
          input.createdUserAgent?.slice(0, 256) ?? null,
          input.expiresAt
        ]
      );
      return {
        id: res.rows[0].id,
        codeHashHex: input.codeHashHex,
        adminId: input.adminId,
        centralSessionGroupId: input.centralSessionGroupId,
        sourceSurface: input.sourceSurface,
        targetSurface: input.targetSurface,
        targetOrigin: input.targetOrigin,
        returnTo: input.returnTo,
        googleSub: input.googleSub ?? null,
        authMethod: input.authMethod,
        createdIp: input.createdIp ?? null,
        createdUserAgent: input.createdUserAgent ?? null,
        createdAt: res.rows[0].created_at.toISOString(),
        expiresAt: input.expiresAt.toISOString(),
        consumedAt: null,
        consumedIp: null
      };
    });
  }

  async findSurfaceHandoffByCodeHash(codeHashHex: string): Promise<PlatformAdminSurfaceHandoffRecord | null> {
    return this.withTx(async client => {
      const res = await client.query<{
        id: string;
        code_hash: Buffer;
        admin_id: string;
        central_session_group_id: string;
        source_surface: PlatformAdminSurface;
        target_surface: PlatformAdminSurface;
        target_origin: string;
        return_to: string;
        google_sub: string | null;
        auth_method: 'google_oidc' | 'security_key';
        created_ip: string | null;
        created_user_agent: string | null;
        created_at: Date;
        expires_at: Date;
        consumed_at: Date | null;
        consumed_ip: string | null;
      }>(
        `SELECT * FROM control_plane.platform_admin_surface_handoffs WHERE code_hash = $1 LIMIT 1`,
        [Buffer.from(codeHashHex, 'hex')]
      );
      const r = res.rows[0];
      if (!r) return null;
      return {
        id: r.id,
        codeHashHex: r.code_hash.toString('hex'),
        adminId: r.admin_id,
        centralSessionGroupId: r.central_session_group_id,
        sourceSurface: r.source_surface,
        targetSurface: r.target_surface,
        targetOrigin: r.target_origin,
        returnTo: r.return_to,
        googleSub: r.google_sub,
        authMethod: r.auth_method,
        createdIp: r.created_ip,
        createdUserAgent: r.created_user_agent,
        createdAt: r.created_at.toISOString(),
        expiresAt: r.expires_at.toISOString(),
        consumedAt: r.consumed_at?.toISOString() ?? null,
        consumedIp: r.consumed_ip
      };
    });
  }

  async consumeSurfaceHandoff(id: string, consumedAt: Date, consumedIp?: string | null): Promise<boolean> {
    return this.withTx(async client => {
      const res = await client.query(
        `UPDATE control_plane.platform_admin_surface_handoffs
         SET consumed_at = $2, consumed_ip = $3
         WHERE id = $1 AND consumed_at IS NULL`,
        [id, consumedAt, consumedIp?.slice(0, 120) ?? null]
      );
      return (res.rowCount ?? 0) === 1;
    });
  }

  async findRefreshTokenByHash(tokenHashHex: string): Promise<PlatformAdminRefreshTokenRecord | null> {
    return this.withTx(async client => {
      const res = await client.query<{
        id: string;
        session_id: string;
        admin_id: string;
        token_family_id: string;
        token_hash: Buffer;
        created_at: Date;
        expires_at: Date;
        used_at: Date | null;
        replaced_by_token_id: string | null;
        revoked_at: Date | null;
      }>(
        `SELECT * FROM control_plane.platform_admin_refresh_tokens WHERE token_hash = $1 LIMIT 1`,
        [Buffer.from(tokenHashHex, 'hex')]
      );
      const r = res.rows[0];
      if (!r) return null;
      return {
        id: r.id,
        sessionId: r.session_id,
        adminId: r.admin_id,
        tokenFamilyId: r.token_family_id,
        tokenHashHex: r.token_hash.toString('hex'),
        createdAt: r.created_at.toISOString(),
        expiresAt: r.expires_at.toISOString(),
        usedAt: r.used_at?.toISOString() ?? null,
        replacedByTokenId: r.replaced_by_token_id,
        revokedAt: r.revoked_at?.toISOString() ?? null
      };
    });
  }

  async rotateRefreshTokenAtomic(input: {
    currentTokenId: string;
    sessionId: string;
    adminId: string;
    tokenFamilyId: string;
    nextTokenHashHex: string;
    nextRefreshExpiresAt: Date;
    nextIdleExpiresAt: Date;
    now: Date;
  }): Promise<{ rotated: boolean; nextTokenId?: string }> {
    return this.withTx(async client => {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO control_plane.platform_admin_refresh_tokens (
           session_id, admin_id, token_family_id, token_hash, expires_at
         ) VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [
          input.sessionId,
          input.adminId,
          input.tokenFamilyId,
          Buffer.from(input.nextTokenHashHex, 'hex'),
          input.nextRefreshExpiresAt
        ]
      );
      const nextTokenId = inserted.rows[0].id;
      const marked = await client.query(
        `UPDATE control_plane.platform_admin_refresh_tokens
         SET used_at = $2, replaced_by_token_id = $3
         WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
        [input.currentTokenId, input.now, nextTokenId]
      );
      if ((marked.rowCount ?? 0) !== 1) {
        throw new PlatformAdminSsoError(
          'REFRESH_TOKEN_REUSE_DETECTED',
          'Refresh token has already been used or revoked.',
          401
        );
      }
      await client.query(
        `UPDATE control_plane.platform_admin_sessions
         SET last_seen_at = $2, idle_expires_at = $3
         WHERE id = $1 AND revoked_at IS NULL`,
        [input.sessionId, input.now, input.nextIdleExpiresAt]
      );
      return { rotated: true, nextTokenId };
    });
  }

  async appendAuditEvent(event: {
    eventType: PlatformAdminAuditEventType;
    outcome: 'success' | 'failure' | 'blocked';
    surface?: PlatformAdminAuditSurface;
    correlationGroupId?: string | null;
    adminId?: string | null;
    actorEmail?: string | null;
    googleSub?: string | null;
    sessionId?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    reasonCode?: string | null;
    details?: Record<string, unknown>;
  }): Promise<PlatformAdminAuditEventRecord> {
    const safeDetails = sanitizeAuditDetails(event.details ?? {});
    const surface: PlatformAdminAuditSurface = event.surface ?? 'curriculum_server';
    return this.withTx(async client => {
      const res = await client.query<{ id: string; created_at: Date }>(
        `INSERT INTO control_plane.platform_admin_auth_audit_logs (
           event_type, outcome, surface, correlation_group_id, admin_id, actor_email,
           google_sub, session_id, ip_address, user_agent, reason_code, details
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
         RETURNING id, created_at`,
        [
          event.eventType,
          event.outcome,
          surface,
          event.correlationGroupId ?? null,
          event.adminId ?? null,
          event.actorEmail ? normalizeEmail(event.actorEmail) : null,
          event.googleSub ?? null,
          event.sessionId ?? null,
          event.ipAddress?.slice(0, 120) ?? null,
          event.userAgent?.slice(0, 256) ?? null,
          event.reasonCode ?? null,
          JSON.stringify(safeDetails)
        ]
      );
      return {
        id: res.rows[0].id,
        eventType: event.eventType,
        outcome: event.outcome,
        surface,
        correlationGroupId: event.correlationGroupId ?? null,
        adminId: event.adminId ?? null,
        actorEmail: event.actorEmail ? normalizeEmail(event.actorEmail) : null,
        googleSub: event.googleSub ?? null,
        sessionId: event.sessionId ?? null,
        ipAddress: event.ipAddress ?? null,
        userAgent: event.userAgent ?? null,
        reasonCode: event.reasonCode ?? null,
        details: Object.freeze({ ...safeDetails }),
        createdAt: res.rows[0].created_at.toISOString()
      };
    });
  }

  async listAuditEvents(limit: number): Promise<readonly PlatformAdminAuditEventRecord[]> {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.withTx(async client => {
      const res = await client.query<{
        id: string;
        event_type: PlatformAdminAuditEventType;
        outcome: 'success' | 'failure' | 'blocked';
        surface?: PlatformAdminAuditSurface;
        correlation_group_id?: string | null;
        admin_id: string | null;
        actor_email: string | null;
        google_sub: string | null;
        session_id: string | null;
        ip_address: string | null;
        user_agent: string | null;
        reason_code: string | null;
        details: Record<string, unknown>;
        created_at: Date;
      }>(
        `SELECT * FROM control_plane.platform_admin_auth_audit_logs
         ORDER BY created_at DESC LIMIT $1`,
        [bounded]
      );
      return res.rows.map(r =>
        Object.freeze({
          id: r.id,
          eventType: r.event_type,
          outcome: r.outcome,
          surface: r.surface ?? 'curriculum_server',
          correlationGroupId: r.correlation_group_id ?? null,
          adminId: r.admin_id,
          actorEmail: r.actor_email,
          googleSub: r.google_sub,
          sessionId: r.session_id,
          ipAddress: r.ip_address,
          userAgent: r.user_agent,
          reasonCode: r.reason_code,
          details: Object.freeze({ ...(r.details || {}) }),
          createdAt: r.created_at.toISOString()
        })
      );
    });
  }
}

// ============================================================================
// IN-MEMORY STORE (FOR AUTOMATED TESTS & ENV-BACKED FALLBACK WITHOUT MOCK ADMINS)
// ============================================================================

export class InMemoryPlatformAdminAuthStore implements PlatformAdminAuthStore {
  private readonly admins = new Map<string, PlatformAdministratorRecord>();
  private readonly googleLinks: PlatformAdminGoogleLinkRecord[] = [];
  private readonly transactions = new Map<string, PlatformAdminOidcTransactionRecord>();
  private readonly sessions = new Map<string, PlatformAdminSessionRecord>();
  private readonly handoffs = new Map<string, PlatformAdminSurfaceHandoffRecord>();
  private readonly refreshTokens = new Map<string, PlatformAdminRefreshTokenRecord>();
  private readonly auditEvents: PlatformAdminAuditEventRecord[] = [];

  upsertAdmin(record: PlatformAdministratorRecord): void {
    this.admins.set(record.id, {
      ...record,
      email: normalizeEmail(record.email),
      centralIamRoles: [...record.centralIamRoles],
      centralIamPermissions: [...record.centralIamPermissions]
    });
  }

  updateAdminStatus(adminId: string, status: PlatformAdminStatus): void {
    const existing = this.admins.get(adminId);
    if (!existing) return;
    const nowIso = new Date().toISOString();
    this.admins.set(adminId, {
      ...existing,
      status,
      suspendedAt: status === 'suspended' ? nowIso : existing.suspendedAt,
      revokedAt: status === 'revoked' ? nowIso : existing.revokedAt,
      updatedAt: nowIso
    });
  }

  async findAdminById(adminId: string): Promise<PlatformAdministratorRecord | null> {
    return this.admins.get(adminId) ?? null;
  }

  async findAdminByEmail(email: string): Promise<PlatformAdministratorRecord | null> {
    const target = normalizeEmail(email);
    for (const admin of this.admins.values()) {
      if (admin.email === target) return admin;
    }
    return null;
  }

  async findActiveGoogleLinkBySub(googleSub: string): Promise<PlatformAdminGoogleLinkRecord | null> {
    return this.googleLinks.find(l => l.googleSub === googleSub && !l.unlinkedAt) ?? null;
  }

  async findActiveGoogleLinkByAdminId(adminId: string): Promise<PlatformAdminGoogleLinkRecord | null> {
    return this.googleLinks.find(l => l.adminId === adminId && !l.unlinkedAt) ?? null;
  }

  async createGoogleLink(input: {
    adminId: string;
    googleSub: string;
    googleEmail: string;
    linkingMethod: 'authenticated_link' | 'controlled_initial_enrollment';
    linkedBy: string;
  }): Promise<PlatformAdminGoogleLinkRecord> {
    if (this.googleLinks.some(l => l.googleSub === input.googleSub && !l.unlinkedAt)) {
      throw new PlatformAdminSsoError(
        'GOOGLE_IDENTITY_ALREADY_LINKED',
        'This Google identity is already linked to another platform administrator account.',
        409
      );
    }
    if (this.googleLinks.some(l => l.adminId === input.adminId && !l.unlinkedAt)) {
      throw new PlatformAdminSsoError(
        'ADMIN_ALREADY_LINKED',
        'This platform administrator account already has an active Google identity link.',
        409
      );
    }
    const created: PlatformAdminGoogleLinkRecord = {
      id: randomUUID(),
      adminId: input.adminId,
      googleSub: input.googleSub,
      googleEmail: normalizeEmail(input.googleEmail),
      linkingMethod: input.linkingMethod,
      linkedBy: input.linkedBy,
      linkedAt: new Date().toISOString(),
      unlinkedAt: null
    };
    this.googleLinks.push(created);
    return created;
  }

  async unlinkGoogleIdentity(input: { adminId: string; unlinkedBy: string; reason: string }): Promise<boolean> {
    const idx = this.googleLinks.findIndex(l => l.adminId === input.adminId && !l.unlinkedAt);
    if (idx === -1) return false;
    this.googleLinks[idx] = {
      ...this.googleLinks[idx],
      unlinkedAt: new Date().toISOString(),
      unlinkedBy: input.unlinkedBy,
      unlinkReason: input.reason
    };
    return true;
  }

  async markAdminEnrolled(adminId: string): Promise<void> {
    const existing = this.admins.get(adminId);
    if (existing && existing.enrollmentStatus === 'pending_google_enrollment') {
      this.admins.set(adminId, {
        ...existing,
        enrollmentStatus: 'enrolled',
        updatedAt: new Date().toISOString()
      });
    }
  }

  async createOidcTransaction(input: {
    stateHashHex: string;
    nonce: string;
    pkceVerifierCiphertext: string;
    redirectUri: string;
    intent: 'login' | 'link';
    targetSurface: PlatformAdminSurface;
    targetOrigin?: string | null;
    targetAdminId?: string | null;
    returnTo: string;
    txCookieHashHex: string;
    createdIp?: string | null;
    createdUserAgent?: string | null;
    expiresAt: Date;
  }): Promise<PlatformAdminOidcTransactionRecord> {
    const record: PlatformAdminOidcTransactionRecord = {
      id: randomUUID(),
      stateHashHex: input.stateHashHex,
      nonce: input.nonce,
      pkceVerifierCiphertext: input.pkceVerifierCiphertext,
      redirectUri: input.redirectUri,
      intent: input.intent,
      targetSurface: input.targetSurface,
      targetOrigin: input.targetOrigin ?? null,
      targetAdminId: input.targetAdminId ?? null,
      returnTo: input.returnTo,
      txCookieHashHex: input.txCookieHashHex,
      createdIp: input.createdIp ?? null,
      createdUserAgent: input.createdUserAgent ?? null,
      createdAt: new Date().toISOString(),
      expiresAt: input.expiresAt.toISOString(),
      consumedAt: null
    };
    this.transactions.set(record.id, record);
    return record;
  }

  async findOidcTransactionByStateHash(stateHashHex: string): Promise<PlatformAdminOidcTransactionRecord | null> {
    for (const tx of this.transactions.values()) {
      if (timingSafeHexEquals(tx.stateHashHex, stateHashHex)) return tx;
    }
    return null;
  }

  async consumeOidcTransaction(id: string, consumedAt: Date): Promise<boolean> {
    const existing = this.transactions.get(id);
    if (!existing || existing.consumedAt) return false;
    this.transactions.set(id, { ...existing, consumedAt: consumedAt.toISOString() });
    return true;
  }

  async createSessionWithRefreshToken(input: {
    adminId: string;
    surface: PlatformAdminSurface;
    centralSessionGroupId: string;
    authMethod: 'google_oidc' | 'security_key';
    googleSub?: string | null;
    centralIamRoles: readonly string[];
    centralIamPermissions: readonly string[];
    sessionTokenHashHex: string;
    tokenFamilyId: string;
    idleExpiresAt: Date;
    expiresAt: Date;
    refreshTokenHashHex: string;
    refreshExpiresAt: Date;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{ session: PlatformAdminSessionRecord; refreshTokenId: string }> {
    const nowIso = new Date().toISOString();
    const session: PlatformAdminSessionRecord = {
      id: randomUUID(),
      adminId: input.adminId,
      surface: input.surface,
      centralSessionGroupId: input.centralSessionGroupId,
      authMethod: input.authMethod,
      googleSub: input.googleSub ?? null,
      centralIamRoles: [...input.centralIamRoles],
      centralIamPermissions: [...input.centralIamPermissions],
      sessionTokenHashHex: input.sessionTokenHashHex,
      tokenFamilyId: input.tokenFamilyId,
      createdAt: nowIso,
      lastSeenAt: nowIso,
      idleExpiresAt: input.idleExpiresAt.toISOString(),
      expiresAt: input.expiresAt.toISOString(),
      revokedAt: null,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null
    };
    this.sessions.set(session.id, session);
    const refreshId = randomUUID();
    this.refreshTokens.set(refreshId, {
      id: refreshId,
      sessionId: session.id,
      adminId: input.adminId,
      tokenFamilyId: input.tokenFamilyId,
      tokenHashHex: input.refreshTokenHashHex,
      createdAt: nowIso,
      expiresAt: input.refreshExpiresAt.toISOString(),
      usedAt: null,
      replacedByTokenId: null,
      revokedAt: null
    });
    return { session, refreshTokenId: refreshId };
  }

  async findSessionByTokenHash(sessionTokenHashHex: string): Promise<PlatformAdminSessionRecord | null> {
    for (const s of this.sessions.values()) {
      if (timingSafeHexEquals(s.sessionTokenHashHex, sessionTokenHashHex)) return s;
    }
    return null;
  }

  async findSessionById(sessionId: string): Promise<PlatformAdminSessionRecord | null> {
    return this.sessions.get(sessionId) ?? null;
  }

  async touchSession(sessionId: string, lastSeenAt: Date, nextIdleExpiresAt: Date): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s || s.revokedAt) return;
    this.sessions.set(sessionId, {
      ...s,
      lastSeenAt: lastSeenAt.toISOString(),
      idleExpiresAt: nextIdleExpiresAt.toISOString()
    });
  }

  async revokeSessionById(sessionId: string, revokedBy: string, reason: string, revokedAt: Date): Promise<boolean> {
    const s = this.sessions.get(sessionId);
    if (!s || s.revokedAt) return false;
    const iso = revokedAt.toISOString();
    this.sessions.set(sessionId, { ...s, revokedAt: iso, revokedBy, revokeReason: reason });
    for (const [id, rt] of this.refreshTokens.entries()) {
      if (rt.sessionId === sessionId && !rt.revokedAt) {
        this.refreshTokens.set(id, { ...rt, revokedAt: iso });
      }
    }
    return true;
  }

  async revokeCentralSessionGroup(
    centralSessionGroupId: string,
    revokedBy: string,
    reason: string,
    revokedAt: Date
  ): Promise<number> {
    let count = 0;
    const iso = revokedAt.toISOString();
    const affectedSessionIds = new Set<string>();
    for (const [id, s] of this.sessions.entries()) {
      if (s.centralSessionGroupId === centralSessionGroupId) {
        affectedSessionIds.add(id);
        if (!s.revokedAt) {
          this.sessions.set(id, { ...s, revokedAt: iso, revokedBy, revokeReason: reason });
          count += 1;
        }
      }
    }
    for (const [id, rt] of this.refreshTokens.entries()) {
      if (affectedSessionIds.has(rt.sessionId) && !rt.revokedAt) {
        this.refreshTokens.set(id, { ...rt, revokedAt: iso });
      }
    }
    for (const [id, h] of this.handoffs.entries()) {
      if (h.centralSessionGroupId === centralSessionGroupId && !h.consumedAt) {
        this.handoffs.set(id, { ...h, consumedAt: iso });
      }
    }
    return count;
  }

  async isCentralSessionGroupRevoked(centralSessionGroupId: string): Promise<boolean> {
    let total = 0;
    let revoked = 0;
    for (const s of this.sessions.values()) {
      if (s.centralSessionGroupId === centralSessionGroupId) {
        total += 1;
        if (s.revokedAt) revoked += 1;
      }
    }
    return total > 0 && revoked === total;
  }

  async revokeAllSessionsForAdmin(adminId: string, revokedBy: string, reason: string, revokedAt: Date): Promise<number> {
    let count = 0;
    const iso = revokedAt.toISOString();
    for (const [id, s] of this.sessions.entries()) {
      if (s.adminId === adminId && !s.revokedAt) {
        this.sessions.set(id, { ...s, revokedAt: iso, revokedBy, revokeReason: reason });
        count += 1;
      }
    }
    for (const [id, rt] of this.refreshTokens.entries()) {
      if (rt.adminId === adminId && !rt.revokedAt) {
        this.refreshTokens.set(id, { ...rt, revokedAt: iso });
      }
    }
    for (const [id, h] of this.handoffs.entries()) {
      if (h.adminId === adminId && !h.consumedAt) {
        this.handoffs.set(id, { ...h, consumedAt: iso });
      }
    }
    return count;
  }

  async revokeTokenFamily(tokenFamilyId: string, revokedBy: string, reason: string, revokedAt: Date): Promise<void> {
    const iso = revokedAt.toISOString();
    for (const [id, rt] of this.refreshTokens.entries()) {
      if (rt.tokenFamilyId === tokenFamilyId && !rt.revokedAt) {
        this.refreshTokens.set(id, { ...rt, revokedAt: iso });
      }
    }
    for (const [id, s] of this.sessions.entries()) {
      if (s.tokenFamilyId === tokenFamilyId && !s.revokedAt) {
        this.sessions.set(id, { ...s, revokedAt: iso, revokedBy, revokeReason: reason });
      }
    }
  }

  async createSurfaceHandoff(input: {
    codeHashHex: string;
    adminId: string;
    centralSessionGroupId: string;
    sourceSurface: PlatformAdminSurface;
    targetSurface: PlatformAdminSurface;
    targetOrigin: string;
    returnTo: string;
    googleSub?: string | null;
    authMethod: 'google_oidc' | 'security_key';
    createdIp?: string | null;
    createdUserAgent?: string | null;
    expiresAt: Date;
  }): Promise<PlatformAdminSurfaceHandoffRecord> {
    const record: PlatformAdminSurfaceHandoffRecord = {
      id: randomUUID(),
      codeHashHex: input.codeHashHex,
      adminId: input.adminId,
      centralSessionGroupId: input.centralSessionGroupId,
      sourceSurface: input.sourceSurface,
      targetSurface: input.targetSurface,
      targetOrigin: input.targetOrigin,
      returnTo: input.returnTo,
      googleSub: input.googleSub ?? null,
      authMethod: input.authMethod,
      createdIp: input.createdIp ?? null,
      createdUserAgent: input.createdUserAgent ?? null,
      createdAt: new Date().toISOString(),
      expiresAt: input.expiresAt.toISOString(),
      consumedAt: null,
      consumedIp: null
    };
    this.handoffs.set(record.id, record);
    return record;
  }

  async findSurfaceHandoffByCodeHash(codeHashHex: string): Promise<PlatformAdminSurfaceHandoffRecord | null> {
    for (const h of this.handoffs.values()) {
      if (timingSafeHexEquals(h.codeHashHex, codeHashHex)) return h;
    }
    return null;
  }

  async consumeSurfaceHandoff(id: string, consumedAt: Date, consumedIp?: string | null): Promise<boolean> {
    const existing = this.handoffs.get(id);
    if (!existing || existing.consumedAt) return false;
    this.handoffs.set(id, {
      ...existing,
      consumedAt: consumedAt.toISOString(),
      consumedIp: consumedIp ?? null
    });
    return true;
  }

  async findRefreshTokenByHash(tokenHashHex: string): Promise<PlatformAdminRefreshTokenRecord | null> {
    for (const rt of this.refreshTokens.values()) {
      if (timingSafeHexEquals(rt.tokenHashHex, tokenHashHex)) return rt;
    }
    return null;
  }

  async rotateRefreshTokenAtomic(input: {
    currentTokenId: string;
    sessionId: string;
    adminId: string;
    tokenFamilyId: string;
    nextTokenHashHex: string;
    nextRefreshExpiresAt: Date;
    nextIdleExpiresAt: Date;
    now: Date;
  }): Promise<{ rotated: boolean; nextTokenId?: string }> {
    const current = this.refreshTokens.get(input.currentTokenId);
    if (!current || current.usedAt || current.revokedAt) {
      return { rotated: false };
    }
    const nextTokenId = randomUUID();
    const nowIso = input.now.toISOString();
    this.refreshTokens.set(nextTokenId, {
      id: nextTokenId,
      sessionId: input.sessionId,
      adminId: input.adminId,
      tokenFamilyId: input.tokenFamilyId,
      tokenHashHex: input.nextTokenHashHex,
      createdAt: nowIso,
      expiresAt: input.nextRefreshExpiresAt.toISOString(),
      usedAt: null,
      replacedByTokenId: null,
      revokedAt: null
    });
    this.refreshTokens.set(input.currentTokenId, {
      ...current,
      usedAt: nowIso,
      replacedByTokenId: nextTokenId
    });
    const s = this.sessions.get(input.sessionId);
    if (s && !s.revokedAt) {
      this.sessions.set(input.sessionId, {
        ...s,
        lastSeenAt: nowIso,
        idleExpiresAt: input.nextIdleExpiresAt.toISOString()
      });
    }
    return { rotated: true, nextTokenId };
  }

  async appendAuditEvent(event: {
    eventType: PlatformAdminAuditEventType;
    outcome: 'success' | 'failure' | 'blocked';
    surface?: PlatformAdminAuditSurface;
    correlationGroupId?: string | null;
    adminId?: string | null;
    actorEmail?: string | null;
    googleSub?: string | null;
    sessionId?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    reasonCode?: string | null;
    details?: Record<string, unknown>;
  }): Promise<PlatformAdminAuditEventRecord> {
    const safeDetails = sanitizeAuditDetails(event.details ?? {});
    const record: PlatformAdminAuditEventRecord = Object.freeze({
      id: randomUUID(),
      eventType: event.eventType,
      outcome: event.outcome,
      surface: event.surface ?? 'curriculum_server',
      correlationGroupId: event.correlationGroupId ?? null,
      adminId: event.adminId ?? null,
      actorEmail: event.actorEmail ? normalizeEmail(event.actorEmail) : null,
      googleSub: event.googleSub ?? null,
      sessionId: event.sessionId ?? null,
      ipAddress: event.ipAddress ?? null,
      userAgent: event.userAgent ?? null,
      reasonCode: event.reasonCode ?? null,
      details: Object.freeze({ ...safeDetails }),
      createdAt: new Date().toISOString()
    });
    this.auditEvents.push(record);
    return record;
  }

  async listAuditEvents(limit: number): Promise<readonly PlatformAdminAuditEventRecord[]> {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    return Object.freeze([...this.auditEvents].reverse().slice(0, bounded));
  }
}

// ============================================================================
// MAIN ADMINISTRATION PLANE GOOGLE SSO & SESSION SERVICE
// ============================================================================

export interface PlatformAdminGoogleSsoServiceOptions {
  store: PlatformAdminAuthStore;
  env?: NodeJS.ProcessEnv;
  jwksLoader?: GoogleJwksLoader;
  codeExchange?: GoogleCodeExchangeAdapter;
  nowFn?: () => number;
  transactionTtlSeconds?: number;
  handoffTtlSeconds?: number;
  sessionIdleTtlSeconds?: number;
  sessionAbsoluteTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
}

export class PlatformAdminGoogleSsoService {
  private readonly store: PlatformAdminAuthStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly jwksLoader?: GoogleJwksLoader;
  private readonly codeExchange?: GoogleCodeExchangeAdapter;
  private readonly nowFn: () => number;
  private readonly transactionTtlSeconds: number;
  private readonly handoffTtlSeconds: number;
  private readonly sessionIdleTtlSeconds: number;
  private readonly sessionAbsoluteTtlSeconds: number;
  private readonly refreshTokenTtlSeconds: number;

  constructor(options: PlatformAdminGoogleSsoServiceOptions) {
    this.store = options.store;
    this.env = options.env ?? process.env;
    this.jwksLoader = options.jwksLoader;
    this.codeExchange = options.codeExchange;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.transactionTtlSeconds = options.transactionTtlSeconds ?? 600; // 10 min
    this.handoffTtlSeconds = options.handoffTtlSeconds ?? 60; // 60 seconds single-use
    this.sessionIdleTtlSeconds = options.sessionIdleTtlSeconds ?? 1800; // 30 min
    this.sessionAbsoluteTtlSeconds = options.sessionAbsoluteTtlSeconds ?? 28_800; // 8 hours
    this.refreshTokenTtlSeconds = options.refreshTokenTtlSeconds ?? 28_800; // 8 hours
  }

  /**
   * Step A: Initiate Google OAuth 2.0 Authorization Code + PKCE S256 transaction
   * for either `curriculum_server` or `curriculum_flow` through the single central provider.
   */
  async startGoogleSso(input: {
    intent?: 'login' | 'link';
    surface?: PlatformAdminSurface | string | null;
    targetOrigin?: string | null;
    redirectUri?: string | null;
    targetAdminId?: string | null;
    returnTo?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
  } = {}): Promise<{
    authorizationUrl: string;
    txCookieValue: string;
    txCookieMaxAgeSeconds: number;
    expiresAt: string;
    intent: 'login' | 'link';
    surface: PlatformAdminSurface;
    targetOrigin: string;
  }> {
    const config = resolvePlatformGoogleOidcConfig(this.env, input.redirectUri);
    const intent = input.intent === 'link' ? 'link' : 'login';
    const targetSurface = normalizePlatformSurface(input.surface);
    const callbackOrigin = new URL(config.redirectUri).origin;

    const targetOrigin = input.targetOrigin
      ? resolveApprovedSurfaceOrigin(targetSurface, input.targetOrigin, this.env)
      : targetSurface === 'curriculum_flow'
      ? resolveApprovedSurfaceOrigin('curriculum_flow', null, this.env)
      : callbackOrigin;

    if (intent === 'link') {
      if (!input.targetAdminId) {
        throw new PlatformAdminSsoError(
          'LINK_TARGET_ADMIN_REQUIRED',
          'An authenticated active administrator account is required to link Google identity.',
          401
        );
      }
      const target = await this.store.findAdminById(input.targetAdminId);
      if (!target || target.status !== 'active') {
        throw new PlatformAdminSsoError(
          'PLATFORM_ADMIN_UNAUTHORIZED',
          'Target platform administrator account is not active.',
          403
        );
      }
    }

    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(48).toString('base64url');
    const codeChallenge = computePkceChallengeS256(codeVerifier);
    const txCookieValue = randomBytes(32).toString('base64url');

    const nowMs = this.nowFn();
    const expiresAt = new Date(nowMs + this.transactionTtlSeconds * 1000);
    const returnTo = sanitizeReturnToPath(input.returnTo, targetSurface);

    await this.store.createOidcTransaction({
      stateHashHex: sha256Hex(state),
      nonce,
      pkceVerifierCiphertext: encryptPkceVerifier(codeVerifier, this.env),
      redirectUri: config.redirectUri,
      intent,
      targetSurface,
      targetOrigin,
      targetAdminId: intent === 'link' ? input.targetAdminId : null,
      returnTo,
      txCookieHashHex: sha256Hex(txCookieValue),
      createdIp: input.ipAddress ?? null,
      createdUserAgent: input.userAgent ?? null,
      expiresAt
    });

    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: 'code',
      scope: GOOGLE_OIDC_SCOPES,
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account'
    });

    await this.store.appendAuditEvent({
      eventType: 'google_sso_initiated',
      outcome: 'success',
      surface: targetSurface,
      adminId: intent === 'link' ? input.targetAdminId : null,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      details: { intent, targetSurface, targetOrigin, scopes: GOOGLE_OIDC_SCOPES }
    });

    return {
      authorizationUrl: `${GOOGLE_OIDC_AUTHORIZE_ENDPOINT}?${params.toString()}`,
      txCookieValue,
      txCookieMaxAgeSeconds: this.transactionTtlSeconds,
      expiresAt: expiresAt.toISOString(),
      intent,
      surface: targetSurface,
      targetOrigin
    };
  }

  /**
   * Step B & C & D: Complete Google OAuth callback, cryptographically verify ID token,
   * enforce Central IAM identity & per-surface authorization, and either:
   *  - establish a first-party surface session (same-origin), OR
   *  - issue a short-lived single-use opaque cross-surface handoff code (cross-origin, e.g. Flow).
   */
  async completeGoogleSsoCallback(input: {
    state?: string | null;
    code?: string | null;
    error?: string | null;
    errorDescription?: string | null;
    txCookieValue?: string | null;
    existingSessionToken?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<
    | {
        mode: 'login';
        surface: PlatformAdminSurface;
        session: PlatformAdminSessionPublicView;
        sessionCookieValue: string;
        refreshCookieValue: string;
        sessionMaxAgeSeconds: number;
        refreshMaxAgeSeconds: number;
        returnTo: string;
      }
    | {
        mode: 'handoff';
        surface: PlatformAdminSurface;
        targetOrigin: string;
        handoffCode: string;
        handoffExpiresAt: string;
        returnTo: string;
      }
    | {
        mode: 'link';
        linkedAdminId: string;
        googleEmail: string;
        returnTo: string;
      }
  > {
    const config = resolvePlatformGoogleOidcConfig(this.env);
    const nowMs = this.nowFn();
    const nowDate = new Date(nowMs);

    if (input.error) {
      const normalizedErr = String(input.error).trim().toLowerCase();
      const isCancelled = normalizedErr === 'access_denied';
      await this.store.appendAuditEvent({
        eventType: 'google_auth_failed',
        outcome: 'failure',
        surface: 'cross_surface',
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: isCancelled ? 'GOOGLE_AUTH_CANCELLED' : 'GOOGLE_AUTH_PROVIDER_ERROR',
        details: { providerError: normalizedErr.slice(0, 64) }
      });
      throw new PlatformAdminSsoError(
        isCancelled ? 'GOOGLE_AUTH_CANCELLED' : 'GOOGLE_AUTH_PROVIDER_ERROR',
        isCancelled
          ? 'Google sign-in was cancelled before authentication completed.'
          : 'Google could not complete authentication. Please try again.',
        401
      );
    }

    const state = typeof input.state === 'string' ? input.state.trim() : '';
    const code = typeof input.code === 'string' ? input.code.trim() : '';
    const txCookieValue = typeof input.txCookieValue === 'string' ? input.txCookieValue.trim() : '';

    if (!state || !code) {
      await this.store.appendAuditEvent({
        eventType: 'suspicious_auth_transaction',
        outcome: 'blocked',
        surface: 'cross_surface',
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: 'OIDC_CALLBACK_MALFORMED',
        details: { hasState: Boolean(state), hasCode: Boolean(code) }
      });
      throw new PlatformAdminSsoError(
        'OIDC_CALLBACK_MALFORMED',
        'Google authentication callback is missing required authorization parameters.',
        400
      );
    }

    const tx = await this.store.findOidcTransactionByStateHash(sha256Hex(state));
    if (!tx) {
      await this.store.appendAuditEvent({
        eventType: 'suspicious_auth_transaction',
        outcome: 'blocked',
        surface: 'cross_surface',
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: 'OIDC_STATE_INVALID',
        details: { reason: 'state_not_found' }
      });
      throw new PlatformAdminSsoError(
        'OIDC_STATE_INVALID',
        'Authentication transaction state is invalid or unknown.',
        400
      );
    }

    const txSurface = tx.targetSurface || 'curriculum_server';

    if (tx.consumedAt) {
      await this.store.appendAuditEvent({
        eventType: 'suspicious_auth_transaction',
        outcome: 'blocked',
        surface: txSurface,
        adminId: tx.targetAdminId ?? null,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: 'OIDC_TRANSACTION_REPLAYED',
        details: { transactionId: tx.id }
      });
      throw new PlatformAdminSsoError(
        'OIDC_TRANSACTION_REPLAYED',
        'This authentication transaction has already been used. Start a new sign-in.',
        401
      );
    }

    if (new Date(tx.expiresAt).getTime() <= nowMs) {
      await this.store.appendAuditEvent({
        eventType: 'suspicious_auth_transaction',
        outcome: 'blocked',
        surface: txSurface,
        adminId: tx.targetAdminId ?? null,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: 'OIDC_TRANSACTION_EXPIRED',
        details: { transactionId: tx.id }
      });
      throw new PlatformAdminSsoError(
        'OIDC_TRANSACTION_EXPIRED',
        'Authentication transaction expired. Please try signing in again.',
        401
      );
    }

    // Login-CSRF protection: verify browser transaction binding cookie matches server record
    if (!txCookieValue || !timingSafeHexEquals(sha256Hex(txCookieValue), tx.txCookieHashHex)) {
      await this.store.appendAuditEvent({
        eventType: 'suspicious_auth_transaction',
        outcome: 'blocked',
        surface: txSurface,
        adminId: tx.targetAdminId ?? null,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: 'OIDC_CSRF_MISMATCH',
        details: { transactionId: tx.id }
      });
      throw new PlatformAdminSsoError(
        'OIDC_CSRF_MISMATCH',
        'Authentication browser session check failed (possible CSRF or cleared cookies). Please restart sign-in.',
        401
      );
    }

    // Consume transaction atomically BEFORE code exchange so concurrent replays cannot succeed
    const consumed = await this.store.consumeOidcTransaction(tx.id, nowDate);
    if (!consumed) {
      await this.store.appendAuditEvent({
        eventType: 'suspicious_auth_transaction',
        outcome: 'blocked',
        surface: txSurface,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: 'OIDC_TRANSACTION_REPLAYED',
        details: { transactionId: tx.id, reason: 'concurrent_replay' }
      });
      throw new PlatformAdminSsoError(
        'OIDC_TRANSACTION_REPLAYED',
        'This authentication transaction has already been consumed.',
        401
      );
    }

    const codeVerifier = decryptPkceVerifier(tx.pkceVerifierCiphertext, this.env);

    // Exchange authorization code with Google token endpoint & cryptographically verify ID token
    let verifiedClaims: VerifiedGoogleOidcClaims;
    try {
      const exchangeFn: GoogleCodeExchangeAdapter =
        this.codeExchange ??
        (exchangeInput => defaultPlatformGoogleCodeExchange(exchangeInput, config.clientSecret));

      const { idToken } = await exchangeFn({
        code,
        codeVerifier,
        redirectUri: tx.redirectUri,
        clientId: config.clientId
      });

      verifiedClaims = await verifyGoogleOidcIdToken({
        idToken,
        expectedClientId: config.clientId,
        expectedNonce: tx.nonce,
        jwksLoader: this.jwksLoader,
        nowSeconds: Math.floor(nowMs / 1000)
      });
    } catch (err) {
      const codeStr =
        err instanceof PlatformAdminSsoError
          ? err.code
          : (err as { code?: string })?.code || 'GOOGLE_ID_TOKEN_VERIFICATION_FAILED';
      const status =
        err instanceof PlatformAdminSsoError
          ? err.statusCode
          : (err as { statusCode?: number })?.statusCode || 401;
      const msg =
        err instanceof Error ? err.message : 'Google identity verification failed.';

      await this.store.appendAuditEvent({
        eventType: 'google_auth_failed',
        outcome: 'failure',
        surface: txSurface,
        adminId: tx.targetAdminId ?? null,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: codeStr,
        details: { intent: tx.intent, targetSurface: txSurface }
      });
      throw new PlatformAdminSsoError(codeStr, msg, status);
    }

    await this.store.appendAuditEvent({
      eventType: 'google_auth_succeeded',
      outcome: 'success',
      surface: txSurface,
      actorEmail: verifiedClaims.email,
      googleSub: verifiedClaims.sub,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      details: { intent: tx.intent, targetSurface: txSurface, issuer: verifiedClaims.issuer }
    });

    // Branch 1: Explicit authenticated account linking (`intent === 'link'`)
    if (tx.intent === 'link') {
      if (!tx.targetAdminId) {
        throw new PlatformAdminSsoError('LINK_TARGET_ADMIN_REQUIRED', 'Missing target administrator for Google linking.', 400);
      }
      const targetAdmin = await this.store.findAdminById(tx.targetAdminId);
      if (!targetAdmin || targetAdmin.status !== 'active') {
        throw new PlatformAdminSsoError('PLATFORM_ADMIN_UNAUTHORIZED', 'Target platform administrator is not active.', 403);
      }

      if (normalizeEmail(verifiedClaims.email) !== normalizeEmail(targetAdmin.email)) {
        await this.store.appendAuditEvent({
          eventType: 'unauthorized_admin_access_attempt',
          outcome: 'blocked',
          surface: txSurface,
          adminId: targetAdmin.id,
          actorEmail: verifiedClaims.email,
          googleSub: verifiedClaims.sub,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
          reasonCode: 'GOOGLE_LINK_EMAIL_MISMATCH',
          details: { expectedAdminEmail: targetAdmin.email }
        });
        throw new PlatformAdminSsoError(
          'GOOGLE_LINK_EMAIL_MISMATCH',
          'Verified Google email does not match your authorized platform administrator account email.',
          403
        );
      }

      const existingSubLink = await this.store.findActiveGoogleLinkBySub(verifiedClaims.sub);
      if (existingSubLink && existingSubLink.adminId !== targetAdmin.id) {
        await this.store.appendAuditEvent({
          eventType: 'unauthorized_admin_access_attempt',
          outcome: 'blocked',
          surface: txSurface,
          adminId: targetAdmin.id,
          actorEmail: verifiedClaims.email,
          googleSub: verifiedClaims.sub,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
          reasonCode: 'GOOGLE_IDENTITY_ALREADY_LINKED',
          details: { reason: 'sub_bound_to_other_admin' }
        });
        throw new PlatformAdminSsoError(
          'GOOGLE_IDENTITY_ALREADY_LINKED',
          'This Google identity is already linked to another platform administrator account.',
          409
        );
      }

      if (!existingSubLink) {
        await this.store.createGoogleLink({
          adminId: targetAdmin.id,
          googleSub: verifiedClaims.sub,
          googleEmail: verifiedClaims.email,
          linkingMethod: 'authenticated_link',
          linkedBy: targetAdmin.email
        });
        await this.store.markAdminEnrolled(targetAdmin.id);
      }

      await this.store.appendAuditEvent({
        eventType: 'google_identity_linked',
        outcome: 'success',
        surface: txSurface,
        adminId: targetAdmin.id,
        actorEmail: targetAdmin.email,
        googleSub: verifiedClaims.sub,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        details: { linkingMethod: 'authenticated_link' }
      });

      return {
        mode: 'link',
        linkedAdminId: targetAdmin.id,
        googleEmail: verifiedClaims.email,
        returnTo: tx.returnTo
      };
    }

    // Branch 2: Login — Independent Central IAM Resolution & Surface Authorization
    let admin: PlatformAdministratorRecord | null = null;
    let activeLink = await this.store.findActiveGoogleLinkBySub(verifiedClaims.sub);

    if (activeLink) {
      admin = await this.store.findAdminById(activeLink.adminId);
    } else {
      const candidate = await this.store.findAdminByEmail(verifiedClaims.email);
      if (candidate && candidate.enrollmentStatus === 'pending_google_enrollment') {
        const candidateExistingLink = await this.store.findActiveGoogleLinkByAdminId(candidate.id);
        if (!candidateExistingLink) {
          if (candidate.status !== 'active') {
            await this.rejectInactiveAdmin(candidate, verifiedClaims.sub, input.ipAddress, input.userAgent, txSurface);
          }
          activeLink = await this.store.createGoogleLink({
            adminId: candidate.id,
            googleSub: verifiedClaims.sub,
            googleEmail: verifiedClaims.email,
            linkingMethod: 'controlled_initial_enrollment',
            linkedBy: 'central_iam_initial_enrollment'
          });
          await this.store.markAdminEnrolled(candidate.id);
          await this.store.appendAuditEvent({
            eventType: 'google_identity_linked',
            outcome: 'success',
            surface: txSurface,
            adminId: candidate.id,
            actorEmail: candidate.email,
            googleSub: verifiedClaims.sub,
            ipAddress: input.ipAddress ?? null,
            userAgent: input.userAgent ?? null,
            details: { linkingMethod: 'controlled_initial_enrollment' }
          });
          admin = (await this.store.findAdminById(candidate.id)) ?? candidate;
        }
      } else if (candidate) {
        await this.store.appendAuditEvent({
          eventType: 'unauthorized_admin_access_attempt',
          outcome: 'blocked',
          surface: txSurface,
          adminId: candidate.id,
          actorEmail: verifiedClaims.email,
          googleSub: verifiedClaims.sub,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
          reasonCode: 'GOOGLE_ACCOUNT_NOT_LINKED',
          details: { reason: 'explicit_google_link_required_no_email_only_takeover', targetSurface: txSurface }
        });
        throw new PlatformAdminSsoError(
          'GOOGLE_ACCOUNT_NOT_LINKED',
          'This Google identity is not linked to an authorized platform administrator account. Sign in with your recovery key to link your Google account or complete controlled enrollment.',
          403
        );
      }
    }

    if (!admin) {
      await this.store.appendAuditEvent({
        eventType: 'unauthorized_admin_access_attempt',
        outcome: 'blocked',
        surface: txSurface,
        actorEmail: verifiedClaims.email,
        googleSub: verifiedClaims.sub,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: 'PLATFORM_ADMIN_UNAUTHORIZED',
        details: { reason: 'no_central_iam_admin_record', targetSurface: txSurface }
      });
      throw new PlatformAdminSsoError(
        'PLATFORM_ADMIN_UNAUTHORIZED',
        'Your Google account is authenticated, but it is not authorized to access Curriculum Server administrative surfaces.',
        403
      );
    }

    // Enforce Central IAM active status, general validity, AND target surface authorization
    await this.assertCentralIamAuthorized(admin, verifiedClaims.sub, input.ipAddress, input.userAgent, txSurface);
    await this.assertSurfaceAuthorized(admin, txSurface, verifiedClaims.sub, input.ipAddress, input.userAgent);

    const callbackOrigin = new URL(tx.redirectUri).origin;
    const resolvedTargetOrigin = tx.targetOrigin
      ? resolveApprovedSurfaceOrigin(txSurface, tx.targetOrigin, this.env)
      : callbackOrigin;

    // Cross-origin login (e.g., Flow at curriculumflow.com.ng using central callback on curriculumserver.com.ng):
    // issue a short-lived (60s), single-use, origin- & surface-bound opaque handoff code instead of passing tokens in URLs.
    if (resolvedTargetOrigin !== callbackOrigin) {
      const centralSessionGroupId = randomUUID();
      const handoffCode = randomBytes(32).toString('base64url');
      const handoffExpiresAt = new Date(nowMs + this.handoffTtlSeconds * 1000);

      await this.store.createSurfaceHandoff({
        codeHashHex: sha256Hex(handoffCode),
        adminId: admin.id,
        centralSessionGroupId,
        sourceSurface: 'curriculum_server',
        targetSurface: txSurface,
        targetOrigin: resolvedTargetOrigin,
        returnTo: tx.returnTo,
        googleSub: verifiedClaims.sub,
        authMethod: 'google_oidc',
        createdIp: input.ipAddress ?? null,
        createdUserAgent: input.userAgent ?? null,
        expiresAt: handoffExpiresAt
      });

      await this.store.appendAuditEvent({
        eventType: 'cross_surface_handoff_issued',
        outcome: 'success',
        surface: 'cross_surface',
        correlationGroupId: centralSessionGroupId,
        adminId: admin.id,
        actorEmail: admin.email,
        googleSub: verifiedClaims.sub,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        details: {
          sourceSurface: 'curriculum_server',
          targetSurface: txSurface,
          targetOrigin: resolvedTargetOrigin,
          trigger: 'google_oidc_callback'
        }
      });

      return {
        mode: 'handoff',
        surface: txSurface,
        targetOrigin: resolvedTargetOrigin,
        handoffCode,
        handoffExpiresAt: handoffExpiresAt.toISOString(),
        returnTo: tx.returnTo
      };
    }

    // Same-origin login: revoke prior session (fixation prevention) and issue first-party surface session
    if (input.existingSessionToken) {
      const priorSession = await this.store.findSessionByTokenHash(sha256Hex(input.existingSessionToken));
      if (priorSession && !priorSession.revokedAt) {
        await this.store.revokeSessionById(
          priorSession.id,
          admin.email,
          'replaced_on_relogin_fixation_prevention',
          nowDate
        );
      }
    }

    const sessionCookieValue = randomBytes(32).toString('base64url');
    const refreshCookieValue = randomBytes(32).toString('base64url');
    const tokenFamilyId = randomUUID();
    const centralSessionGroupId = tokenFamilyId;
    const idleExpiresAt = new Date(nowMs + this.sessionIdleTtlSeconds * 1000);
    const expiresAt = new Date(nowMs + this.sessionAbsoluteTtlSeconds * 1000);
    const refreshExpiresAt = new Date(nowMs + this.refreshTokenTtlSeconds * 1000);

    const { session } = await this.store.createSessionWithRefreshToken({
      adminId: admin.id,
      surface: txSurface,
      centralSessionGroupId,
      authMethod: 'google_oidc',
      googleSub: verifiedClaims.sub,
      centralIamRoles: admin.centralIamRoles,
      centralIamPermissions: admin.centralIamPermissions,
      sessionTokenHashHex: sha256Hex(sessionCookieValue),
      tokenFamilyId,
      idleExpiresAt,
      expiresAt,
      refreshTokenHashHex: sha256Hex(refreshCookieValue),
      refreshExpiresAt,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null
    });

    await this.store.appendAuditEvent({
      eventType: 'central_iam_authorized',
      outcome: 'success',
      surface: txSurface,
      correlationGroupId: centralSessionGroupId,
      adminId: admin.id,
      actorEmail: admin.email,
      googleSub: verifiedClaims.sub,
      sessionId: session.id,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      details: {
        surface: txSurface,
        roles: admin.centralIamRoles,
        permissionCount: admin.centralIamPermissions.length,
        authMethod: 'google_oidc'
      }
    });

    await this.store.appendAuditEvent({
      eventType: txSurface === 'curriculum_flow' ? 'curriculum_flow_access' : 'curriculum_server_access',
      outcome: 'success',
      surface: txSurface,
      correlationGroupId: centralSessionGroupId,
      adminId: admin.id,
      actorEmail: admin.email,
      googleSub: verifiedClaims.sub,
      sessionId: session.id,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      details: { method: 'direct_oidc_login', roles: admin.centralIamRoles }
    });

    const publicSession = await this.buildPublicSessionView(session, admin, activeLink);

    return {
      mode: 'login',
      surface: txSurface,
      session: publicSession,
      sessionCookieValue,
      refreshCookieValue,
      sessionMaxAgeSeconds: this.sessionAbsoluteTtlSeconds,
      refreshMaxAgeSeconds: this.refreshTokenTtlSeconds,
      returnTo: tx.returnTo
    };
  }

  /**
   * Issues a short-lived (60s), single-use, origin- & surface-bound opaque handoff code
   * allowing an authenticated platform administrator to transition cleanly between
   * `curriculum_server` and `curriculum_flow` without sharing cookies across apex domains
   * and without exposing tokens in URLs.
   */
  async createCrossSurfaceHandoff(input: {
    sessionToken: string;
    targetSurface: PlatformAdminSurface | string;
    targetOrigin?: string | null;
    returnTo?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{
    handoffCode: string;
    sourceSurface: PlatformAdminSurface;
    targetSurface: PlatformAdminSurface;
    targetOrigin: string;
    returnTo: string;
    redirectUrl: string;
    expiresAt: string;
  }> {
    const validated = await this.validateSessionToken(input.sessionToken);
    const targetSurface = normalizePlatformSurface(input.targetSurface);
    const resolvedOrigin = resolveApprovedSurfaceOrigin(targetSurface, input.targetOrigin, this.env);
    const safeReturnTo = sanitizeReturnToPath(input.returnTo, targetSurface);

    // Enforce independent Central IAM authorization for the destination surface BEFORE minting a handoff
    try {
      await this.assertSurfaceAuthorized(
        validated.administrator,
        targetSurface,
        validated.session.googleSub ?? undefined,
        input.ipAddress,
        input.userAgent,
        validated.session.centralSessionGroupId
      );
    } catch (err) {
      await this.store.appendAuditEvent({
        eventType: 'cross_surface_handoff_denied',
        outcome: 'blocked',
        surface: 'cross_surface',
        correlationGroupId: validated.session.centralSessionGroupId,
        adminId: validated.administrator.id,
        actorEmail: validated.administrator.email,
        googleSub: validated.session.googleSub,
        sessionId: validated.session.id,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: err instanceof PlatformAdminSsoError ? err.code : 'SURFACE_UNAUTHORIZED',
        details: {
          sourceSurface: validated.session.surface,
          targetSurface,
          targetOrigin: resolvedOrigin
        }
      });
      throw err;
    }

    const nowMs = this.nowFn();
    const handoffCode = randomBytes(32).toString('base64url');
    const expiresAt = new Date(nowMs + this.handoffTtlSeconds * 1000);

    await this.store.createSurfaceHandoff({
      codeHashHex: sha256Hex(handoffCode),
      adminId: validated.administrator.id,
      centralSessionGroupId: validated.session.centralSessionGroupId,
      sourceSurface: validated.session.surface,
      targetSurface,
      targetOrigin: resolvedOrigin,
      returnTo: safeReturnTo,
      googleSub: validated.session.googleSub,
      authMethod: validated.session.authMethod,
      createdIp: input.ipAddress ?? null,
      createdUserAgent: input.userAgent ?? null,
      expiresAt
    });

    await this.store.appendAuditEvent({
      eventType: 'cross_surface_handoff_issued',
      outcome: 'success',
      surface: 'cross_surface',
      correlationGroupId: validated.session.centralSessionGroupId,
      adminId: validated.administrator.id,
      actorEmail: validated.administrator.email,
      googleSub: validated.session.googleSub,
      sessionId: validated.session.id,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      details: {
        sourceSurface: validated.session.surface,
        targetSurface,
        targetOrigin: resolvedOrigin,
        trigger: 'authenticated_surface_switch'
      }
    });

    const hashDest = targetSurface === 'curriculum_flow' ? '#/flow_admin' : '#/platform_overview';
    const qs = new URLSearchParams({
      handoff_code: handoffCode,
      handoff_return: safeReturnTo
    }).toString();

    return {
      handoffCode,
      sourceSurface: validated.session.surface,
      targetSurface,
      targetOrigin: resolvedOrigin,
      returnTo: safeReturnTo,
      redirectUrl: `${resolvedOrigin}/?${qs}${hashDest}`,
      expiresAt: expiresAt.toISOString()
    };
  }

  /**
   * Atomically exchanges a short-lived, single-use opaque handoff code for a first-party
   * surface-scoped session + rotating refresh token on the target surface.
   */
  async exchangeCrossSurfaceHandoff(input: {
    handoffCode?: string | null;
    expectedSurface?: PlatformAdminSurface | string | null;
    requestOrigin?: string | null;
    existingSessionToken?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{
    surface: PlatformAdminSurface;
    session: PlatformAdminSessionPublicView;
    sessionCookieValue: string;
    refreshCookieValue: string;
    sessionMaxAgeSeconds: number;
    refreshMaxAgeSeconds: number;
    returnTo: string;
  }> {
    const rawCode = typeof input.handoffCode === 'string' ? input.handoffCode.trim() : '';
    const nowMs = this.nowFn();
    const nowDate = new Date(nowMs);

    if (!rawCode || rawCode.length < 16) {
      await this.store.appendAuditEvent({
        eventType: 'cross_surface_handoff_denied',
        outcome: 'blocked',
        surface: 'cross_surface',
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: 'HANDOFF_CODE_INVALID',
        details: { reason: 'missing_or_malformed' }
      });
      throw new PlatformAdminSsoError(
        'HANDOFF_CODE_INVALID',
        'Cross-surface authentication handoff code is missing or invalid.',
        400
      );
    }

    const handoff = await this.store.findSurfaceHandoffByCodeHash(sha256Hex(rawCode));
    if (!handoff) {
      await this.store.appendAuditEvent({
        eventType: 'cross_surface_handoff_denied',
        outcome: 'blocked',
        surface: 'cross_surface',
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: 'HANDOFF_CODE_INVALID',
        details: { reason: 'not_found' }
      });
      throw new PlatformAdminSsoError(
        'HANDOFF_CODE_INVALID',
        'Cross-surface authentication handoff code is invalid.',
        400
      );
    }

    if (handoff.consumedAt) {
      await this.store.appendAuditEvent({
        eventType: 'cross_surface_handoff_denied',
        outcome: 'blocked',
        surface: handoff.targetSurface,
        correlationGroupId: handoff.centralSessionGroupId,
        adminId: handoff.adminId,
        googleSub: handoff.googleSub,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: 'HANDOFF_CODE_REPLAYED',
        details: { handoffId: handoff.id }
      });
      throw new PlatformAdminSsoError(
        'HANDOFF_CODE_REPLAYED',
        'This authentication handoff code has already been used.',
        401
      );
    }

    if (new Date(handoff.expiresAt).getTime() <= nowMs) {
      await this.store.appendAuditEvent({
        eventType: 'cross_surface_handoff_denied',
        outcome: 'blocked',
        surface: handoff.targetSurface,
        correlationGroupId: handoff.centralSessionGroupId,
        adminId: handoff.adminId,
        googleSub: handoff.googleSub,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: 'HANDOFF_CODE_EXPIRED',
        details: { handoffId: handoff.id }
      });
      throw new PlatformAdminSsoError(
        'HANDOFF_CODE_EXPIRED',
        'This authentication handoff code has expired. Please restart sign-in.',
        401
      );
    }

    if (input.expectedSurface) {
      const normalizedExpected = normalizePlatformSurface(input.expectedSurface);
      if (handoff.targetSurface !== normalizedExpected) {
        await this.store.appendAuditEvent({
          eventType: 'cross_surface_handoff_denied',
          outcome: 'blocked',
          surface: handoff.targetSurface,
          correlationGroupId: handoff.centralSessionGroupId,
          adminId: handoff.adminId,
          googleSub: handoff.googleSub,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
          reasonCode: 'HANDOFF_SURFACE_MISMATCH',
          details: { expected: normalizedExpected, actual: handoff.targetSurface }
        });
        throw new PlatformAdminSsoError(
          'HANDOFF_SURFACE_MISMATCH',
          'Authentication handoff code was not issued for this administrative surface.',
          403
        );
      }
    }

    if (input.requestOrigin && input.requestOrigin.trim()) {
      let parsedOrigin = '';
      try {
        parsedOrigin = new URL(input.requestOrigin.trim()).origin;
      } catch {
        parsedOrigin = '';
      }
      if (!parsedOrigin || parsedOrigin !== handoff.targetOrigin) {
        await this.store.appendAuditEvent({
          eventType: 'cross_surface_handoff_denied',
          outcome: 'blocked',
          surface: handoff.targetSurface,
          correlationGroupId: handoff.centralSessionGroupId,
          adminId: handoff.adminId,
          googleSub: handoff.googleSub,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
          reasonCode: 'HANDOFF_ORIGIN_MISMATCH',
          details: { expectedOrigin: handoff.targetOrigin, receivedOrigin: parsedOrigin || 'invalid' }
        });
        throw new PlatformAdminSsoError(
          'HANDOFF_ORIGIN_MISMATCH',
          'Authentication handoff code is bound to a different origin.',
          403
        );
      }
    }

    // Reject exchange if the parent central session group was already revoked
    const groupRevoked = await this.store.isCentralSessionGroupRevoked(handoff.centralSessionGroupId);
    if (groupRevoked) {
      await this.store.appendAuditEvent({
        eventType: 'cross_surface_handoff_denied',
        outcome: 'blocked',
        surface: handoff.targetSurface,
        correlationGroupId: handoff.centralSessionGroupId,
        adminId: handoff.adminId,
        googleSub: handoff.googleSub,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: 'SESSION_REVOKED',
        details: { reason: 'central_session_group_revoked' }
      });
      throw new PlatformAdminSsoError(
        'SESSION_REVOKED',
        'Central authentication session has been revoked.',
        401
      );
    }

    // Consume atomically BEFORE creating the target session
    const consumed = await this.store.consumeSurfaceHandoff(handoff.id, nowDate, input.ipAddress ?? null);
    if (!consumed) {
      throw new PlatformAdminSsoError(
        'HANDOFF_CODE_REPLAYED',
        'This authentication handoff code has already been used.',
        401
      );
    }

    // Live Central IAM check at exchange time
    const admin = await this.store.findAdminById(handoff.adminId);
    if (!admin) {
      throw new PlatformAdminSsoError('PLATFORM_ADMIN_UNAUTHORIZED', 'Administrator account is no longer authorized.', 403);
    }
    await this.assertCentralIamAuthorized(
      admin,
      handoff.googleSub ?? undefined,
      input.ipAddress,
      input.userAgent,
      handoff.targetSurface
    );
    await this.assertSurfaceAuthorized(
      admin,
      handoff.targetSurface,
      handoff.googleSub ?? undefined,
      input.ipAddress,
      input.userAgent,
      handoff.centralSessionGroupId
    );

    if (input.existingSessionToken) {
      const priorSession = await this.store.findSessionByTokenHash(sha256Hex(input.existingSessionToken));
      if (priorSession && !priorSession.revokedAt) {
        await this.store.revokeSessionById(
          priorSession.id,
          admin.email,
          'replaced_on_handoff_fixation_prevention',
          nowDate
        );
      }
    }

    const sessionCookieValue = randomBytes(32).toString('base64url');
    const refreshCookieValue = randomBytes(32).toString('base64url');
    const tokenFamilyId = randomUUID();
    const idleExpiresAt = new Date(nowMs + this.sessionIdleTtlSeconds * 1000);
    const expiresAt = new Date(nowMs + this.sessionAbsoluteTtlSeconds * 1000);
    const refreshExpiresAt = new Date(nowMs + this.refreshTokenTtlSeconds * 1000);

    const { session } = await this.store.createSessionWithRefreshToken({
      adminId: admin.id,
      surface: handoff.targetSurface,
      centralSessionGroupId: handoff.centralSessionGroupId,
      authMethod: handoff.authMethod,
      googleSub: handoff.googleSub,
      centralIamRoles: admin.centralIamRoles,
      centralIamPermissions: admin.centralIamPermissions,
      sessionTokenHashHex: sha256Hex(sessionCookieValue),
      tokenFamilyId,
      idleExpiresAt,
      expiresAt,
      refreshTokenHashHex: sha256Hex(refreshCookieValue),
      refreshExpiresAt,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null
    });

    await this.store.appendAuditEvent({
      eventType: 'cross_surface_handoff_exchanged',
      outcome: 'success',
      surface: handoff.targetSurface,
      correlationGroupId: handoff.centralSessionGroupId,
      adminId: admin.id,
      actorEmail: admin.email,
      googleSub: handoff.googleSub,
      sessionId: session.id,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      details: {
        sourceSurface: handoff.sourceSurface,
        targetSurface: handoff.targetSurface,
        targetOrigin: handoff.targetOrigin
      }
    });

    await this.store.appendAuditEvent({
      eventType: handoff.targetSurface === 'curriculum_flow' ? 'curriculum_flow_access' : 'curriculum_server_access',
      outcome: 'success',
      surface: handoff.targetSurface,
      correlationGroupId: handoff.centralSessionGroupId,
      adminId: admin.id,
      actorEmail: admin.email,
      googleSub: handoff.googleSub,
      sessionId: session.id,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      details: { method: 'cross_surface_handoff', roles: admin.centralIamRoles }
    });

    const activeLink = await this.store.findActiveGoogleLinkByAdminId(admin.id);
    const publicSession = await this.buildPublicSessionView(session, admin, activeLink);

    return {
      surface: handoff.targetSurface,
      session: publicSession,
      sessionCookieValue,
      refreshCookieValue,
      sessionMaxAgeSeconds: this.sessionAbsoluteTtlSeconds,
      refreshMaxAgeSeconds: this.refreshTokenTtlSeconds,
      returnTo: handoff.returnTo
    };
  }

  /**
   * Validates an active server-side session token, re-checking revocation, expiration,
   * idle timeout, live Central IAM status, and independent surface/permission authorization.
   */
  async validateSessionToken(
    sessionToken: string,
    options?: {
      requiredSurface?: PlatformAdminSurface;
      requiredPermissions?: readonly string[];
    }
  ): Promise<{
    session: PlatformAdminSessionRecord;
    administrator: PlatformAdministratorRecord;
    publicView: PlatformAdminSessionPublicView;
  }> {
    if (!sessionToken || typeof sessionToken !== 'string') {
      throw new PlatformAdminSsoError('UNAUTHENTICATED', 'Administrative session cookie is required.', 401);
    }
    const session = await this.store.findSessionByTokenHash(sha256Hex(sessionToken));
    if (!session) {
      throw new PlatformAdminSsoError('UNAUTHENTICATED', 'Administrative session is invalid.', 401);
    }

    const nowMs = this.nowFn();
    if (session.revokedAt) {
      throw new PlatformAdminSsoError('SESSION_REVOKED', 'Administrative session has been revoked.', 401);
    }
    if (new Date(session.expiresAt).getTime() <= nowMs) {
      throw new PlatformAdminSsoError('SESSION_EXPIRED', 'Administrative session has expired.', 401);
    }
    if (new Date(session.idleExpiresAt).getTime() <= nowMs) {
      throw new PlatformAdminSsoError('SESSION_IDLE_EXPIRED', 'Administrative session timed out due to inactivity.', 401);
    }

    const admin = await this.store.findAdminById(session.adminId);
    if (!admin) {
      await this.store.revokeSessionById(session.id, 'system', 'admin_record_removed', new Date(nowMs));
      throw new PlatformAdminSsoError('PLATFORM_ADMIN_UNAUTHORIZED', 'Administrator account is no longer authorized.', 403);
    }
    if (admin.status !== 'active') {
      await this.store.revokeAllSessionsForAdmin(admin.id, 'system', `admin_${admin.status}`, new Date(nowMs));
      await this.rejectInactiveAdmin(admin, session.googleSub ?? undefined, undefined, undefined, session.surface);
    }
    if (!this.hasValidCentralIamAuthorization(admin)) {
      throw new PlatformAdminSsoError(
        'CENTRAL_IAM_AUTHORIZATION_INVALID',
        'Administrator no longer holds valid Central IAM authorization.',
        403
      );
    }

    const surfaceToCheck = options?.requiredSurface ?? session.surface;
    await this.assertSurfaceAuthorized(
      admin,
      surfaceToCheck,
      session.googleSub ?? undefined,
      undefined,
      undefined,
      session.centralSessionGroupId
    );

    if (options?.requiredPermissions && options.requiredPermissions.length > 0) {
      const isSuperAdmin =
        admin.centralIamRoles.includes(PLATFORM_ADMIN_ROLES.superAdmin) ||
        admin.centralIamPermissions.includes(PLATFORM_ADMIN_PERMISSIONS.controlPlaneAll);
      const hasAll =
        isSuperAdmin ||
        options.requiredPermissions.every(perm => admin.centralIamPermissions.includes(perm));
      if (!hasAll) {
        const code = surfaceToCheck === 'curriculum_flow' ? 'FLOW_ACCESS_FORBIDDEN' : 'FORBIDDEN';
        throw new PlatformAdminSsoError(
          code,
          `Missing required Central IAM permission(s): ${options.requiredPermissions.join(', ')}.`,
          403
        );
      }
    }

    const nextIdle = new Date(Math.min(new Date(session.expiresAt).getTime(), nowMs + this.sessionIdleTtlSeconds * 1000));
    await this.store.touchSession(session.id, new Date(nowMs), nextIdle);

    const activeLink = await this.store.findActiveGoogleLinkByAdminId(admin.id);
    const updatedSession: PlatformAdminSessionRecord = {
      ...session,
      centralIamRoles: admin.centralIamRoles,
      centralIamPermissions: admin.centralIamPermissions,
      lastSeenAt: new Date(nowMs).toISOString(),
      idleExpiresAt: nextIdle.toISOString()
    };
    const publicView = await this.buildPublicSessionView(updatedSession, admin, activeLink);

    return { session: updatedSession, administrator: admin, publicView };
  }

  /**
   * Validates that a sessionId embedded in a short-lived signed control-plane Bearer token
   * is still active and its administrator has not been suspended or revoked.
   */
  async assertSessionIdActive(sessionId: string): Promise<{
    session: PlatformAdminSessionRecord;
    administrator: PlatformAdministratorRecord;
  }> {
    const session = await this.store.findSessionById(sessionId);
    const nowMs = this.nowFn();
    if (!session || session.revokedAt || new Date(session.expiresAt).getTime() <= nowMs) {
      throw new PlatformAdminSsoError('SESSION_REVOKED', 'Administrative session is expired or revoked.', 401);
    }
    const admin = await this.store.findAdminById(session.adminId);
    if (!admin || admin.status !== 'active' || !this.hasValidCentralIamAuthorization(admin)) {
      throw new PlatformAdminSsoError('PLATFORM_ADMIN_UNAUTHORIZED', 'Platform administrator is no longer active.', 403);
    }
    return { session, administrator: admin };
  }

  /**
   * Resolves a platform administrator's authoritative Central IAM roles, permissions,
   * active status, and Curriculum Server surface authorization from the platform admin store.
   * When a sessionId is provided, also validates that the session has not expired or been revoked.
   */
  async resolveAdministratorProfile(
    email: string,
    sessionId?: string
  ): Promise<{
    adminId: string;
    email: string;
    roles: readonly string[];
    permissions: readonly string[];
    status: 'active' | 'suspended' | 'revoked';
    canAccessCurriculumServer: boolean;
    mfaVerified: boolean;
  } | null> {
    if (sessionId) {
      try {
        const { administrator } = await this.assertSessionIdActive(sessionId);
        const surfaceAuth = evaluatePlatformAdminSurfaceAuthorization(administrator);
        return {
          adminId: administrator.id,
          email: administrator.email,
          roles: administrator.centralIamRoles,
          permissions: administrator.centralIamPermissions,
          status: administrator.status,
          canAccessCurriculumServer: surfaceAuth.canAccessCurriculumServer,
          mfaVerified: true
        };
      } catch {
        return null;
      }
    }

    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) return null;
    const administrator = await this.store.findAdminByEmail(normalizedEmail);
    if (!administrator) return null;
    const surfaceAuth = evaluatePlatformAdminSurfaceAuthorization(administrator);
    return {
      adminId: administrator.id,
      email: administrator.email,
      roles: administrator.centralIamRoles,
      permissions: administrator.centralIamPermissions,
      status: administrator.status,
      canAccessCurriculumServer: surfaceAuth.canAccessCurriculumServer,
      mfaVerified: false
    };
  }

  /**
   * Rotates a single-use refresh token.
   * Detects refresh-token reuse and immediately revokes the entire central session group + token family!
   */
  async refreshSession(input: {
    refreshToken: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{
    session: PlatformAdminSessionPublicView;
    nextRefreshCookieValue: string;
    refreshMaxAgeSeconds: number;
  }> {
    const rawRefresh = typeof input.refreshToken === 'string' ? input.refreshToken.trim() : '';
    if (!rawRefresh) {
      throw new PlatformAdminSsoError('REFRESH_TOKEN_MISSING', 'Refresh token is required.', 401);
    }

    const nowMs = this.nowFn();
    const nowDate = new Date(nowMs);
    const tokenRow = await this.store.findRefreshTokenByHash(sha256Hex(rawRefresh));
    if (!tokenRow) {
      throw new PlatformAdminSsoError('REFRESH_TOKEN_INVALID', 'Refresh token is invalid.', 401);
    }

    const existingSession = await this.store.findSessionById(tokenRow.sessionId);

    // Reuse detection: presenting an already-used refresh token compromises the session -> revoke across ALL surfaces!
    if (tokenRow.usedAt || tokenRow.revokedAt) {
      await this.store.revokeTokenFamily(
        tokenRow.tokenFamilyId,
        'system',
        'refresh_token_reuse_detected',
        nowDate
      );
      if (existingSession) {
        await this.store.revokeCentralSessionGroup(
          existingSession.centralSessionGroupId,
          'system',
          'refresh_token_reuse_detected',
          nowDate
        );
      }
      await this.store.appendAuditEvent({
        eventType: 'refresh_token_reuse_detected',
        outcome: 'blocked',
        surface: existingSession?.surface ?? 'cross_surface',
        correlationGroupId: existingSession?.centralSessionGroupId ?? null,
        adminId: tokenRow.adminId,
        sessionId: tokenRow.sessionId,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        reasonCode: 'REFRESH_TOKEN_REUSE_DETECTED',
        details: { tokenFamilyId: tokenRow.tokenFamilyId }
      });
      throw new PlatformAdminSsoError(
        'REFRESH_TOKEN_REUSE_DETECTED',
        'Refresh token reuse detected. Session family has been revoked for security.',
        401
      );
    }

    if (new Date(tokenRow.expiresAt).getTime() <= nowMs) {
      throw new PlatformAdminSsoError('REFRESH_TOKEN_EXPIRED', 'Refresh token has expired.', 401);
    }

    const session = existingSession;
    if (!session || session.revokedAt || new Date(session.expiresAt).getTime() <= nowMs) {
      throw new PlatformAdminSsoError('SESSION_REVOKED', 'Associated session is expired or revoked.', 401);
    }

    const admin = await this.store.findAdminById(tokenRow.adminId);
    if (!admin || admin.status !== 'active' || !this.hasValidCentralIamAuthorization(admin)) {
      await this.store.revokeCentralSessionGroup(
        session.centralSessionGroupId,
        'system',
        'admin_inactive_during_refresh',
        nowDate
      );
      if (admin && admin.status !== 'active') {
        await this.rejectInactiveAdmin(admin, session.googleSub ?? undefined, input.ipAddress, input.userAgent, session.surface);
      }
      throw new PlatformAdminSsoError('PLATFORM_ADMIN_UNAUTHORIZED', 'Administrator is no longer authorized.', 403);
    }

    // Re-check surface authorization during refresh so removed Flow/Server privileges take effect immediately
    await this.assertSurfaceAuthorized(
      admin,
      session.surface,
      session.googleSub ?? undefined,
      input.ipAddress,
      input.userAgent,
      session.centralSessionGroupId
    );

    const nextRefreshCookieValue = randomBytes(32).toString('base64url');
    const sessionEndMs = new Date(session.expiresAt).getTime();
    const nextIdleExpiresAt = new Date(Math.min(sessionEndMs, nowMs + this.sessionIdleTtlSeconds * 1000));
    const nextRefreshExpiresAt = new Date(Math.min(sessionEndMs, nowMs + this.refreshTokenTtlSeconds * 1000));

    const rotation = await this.store.rotateRefreshTokenAtomic({
      currentTokenId: tokenRow.id,
      sessionId: session.id,
      adminId: admin.id,
      tokenFamilyId: tokenRow.tokenFamilyId,
      nextTokenHashHex: sha256Hex(nextRefreshCookieValue),
      nextRefreshExpiresAt,
      nextIdleExpiresAt,
      now: nowDate
    });

    if (!rotation.rotated) {
      await this.store.revokeCentralSessionGroup(
        session.centralSessionGroupId,
        'system',
        'concurrent_refresh_reuse',
        nowDate
      );
      throw new PlatformAdminSsoError('REFRESH_TOKEN_REUSE_DETECTED', 'Refresh token reuse detected.', 401);
    }

    await this.store.appendAuditEvent({
      eventType: 'refresh_token_rotated',
      outcome: 'success',
      surface: session.surface,
      correlationGroupId: session.centralSessionGroupId,
      adminId: admin.id,
      actorEmail: admin.email,
      googleSub: session.googleSub,
      sessionId: session.id,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      details: { tokenFamilyId: tokenRow.tokenFamilyId, surface: session.surface }
    });

    const activeLink = await this.store.findActiveGoogleLinkByAdminId(admin.id);
    const updatedSession: PlatformAdminSessionRecord = {
      ...session,
      centralIamRoles: admin.centralIamRoles,
      centralIamPermissions: admin.centralIamPermissions,
      lastSeenAt: nowDate.toISOString(),
      idleExpiresAt: nextIdleExpiresAt.toISOString()
    };
    const publicSession = await this.buildPublicSessionView(updatedSession, admin, activeLink);

    return {
      session: publicSession,
      nextRefreshCookieValue,
      refreshMaxAgeSeconds: Math.max(60, Math.floor((nextRefreshExpiresAt.getTime() - nowMs) / 1000))
    };
  }

  /**
   * Revokes the current session and — by default (`scope: 'all_surfaces'`) — ALL sibling
   * sessions in the central session group across Curriculum Server & Curriculum Flow immediately.
   */
  async logoutSession(input: {
    sessionToken?: string | null;
    refreshToken?: string | null;
    scope?: 'all_surfaces' | 'current_surface';
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{
    loggedOut: true;
    scope: 'all_surfaces' | 'current_surface';
    revokedSessionId?: string;
    revokedCount: number;
  }> {
    const scope = input.scope === 'current_surface' ? 'current_surface' : 'all_surfaces';
    const nowDate = new Date(this.nowFn());
    let session: PlatformAdminSessionRecord | null = null;
    if (input.sessionToken) {
      session = await this.store.findSessionByTokenHash(sha256Hex(input.sessionToken));
    }
    if (!session && input.refreshToken) {
      const rt = await this.store.findRefreshTokenByHash(sha256Hex(input.refreshToken));
      if (rt) {
        session = await this.store.findSessionById(rt.sessionId);
      }
    }

    if (session) {
      const admin = await this.store.findAdminById(session.adminId);
      let revokedCount = 0;
      if (scope === 'all_surfaces') {
        revokedCount = await this.store.revokeCentralSessionGroup(
          session.centralSessionGroupId,
          admin?.email || 'self',
          'user_logout_all_surfaces',
          nowDate
        );
      } else {
        await this.store.revokeTokenFamily(session.tokenFamilyId, admin?.email || 'self', 'user_logout', nowDate);
        revokedCount = 1;
      }

      await this.store.appendAuditEvent({
        eventType: 'logout',
        outcome: 'success',
        surface: scope === 'all_surfaces' ? 'cross_surface' : session.surface,
        correlationGroupId: session.centralSessionGroupId,
        adminId: session.adminId,
        actorEmail: admin?.email ?? null,
        googleSub: session.googleSub,
        sessionId: session.id,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        details: { reason: 'user_logout', scope, revokedCount, initiatedFromSurface: session.surface }
      });
      await this.store.appendAuditEvent({
        eventType: 'session_revoked',
        outcome: 'success',
        surface: scope === 'all_surfaces' ? 'cross_surface' : session.surface,
        correlationGroupId: session.centralSessionGroupId,
        adminId: session.adminId,
        actorEmail: admin?.email ?? null,
        sessionId: session.id,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        details: { revokedBy: admin?.email || 'self', reason: 'user_logout', scope, revokedCount }
      });
      return { loggedOut: true, scope, revokedSessionId: session.id, revokedCount };
    }

    return { loggedOut: true, scope, revokedCount: 0 };
  }

  /**
   * Server-side revocation of a specific session, a central session group, or ALL sessions
   * (across both Curriculum Server and Curriculum Flow) for a target administrator.
   */
  async revokeSessions(input: {
    actor: PlatformAdministratorRecord;
    targetAdminId?: string;
    targetSessionId?: string;
    targetCentralGroupId?: string;
    reason?: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{ revokedCount: number }> {
    const reason = (input.reason || 'administrative_revocation').slice(0, 120);
    const nowDate = new Date(this.nowFn());
    const canManageOthers = this.canManagePlatformIam(input.actor);

    if (input.targetCentralGroupId) {
      if (!canManageOthers) {
        throw new PlatformAdminSsoError(
          'FORBIDDEN',
          'Central IAM permission platform.iam.manage is required to revoke a central session group.',
          403
        );
      }
      const count = await this.store.revokeCentralSessionGroup(
        input.targetCentralGroupId,
        input.actor.email,
        reason,
        nowDate
      );
      await this.store.appendAuditEvent({
        eventType: 'session_revoked',
        outcome: 'success',
        surface: 'cross_surface',
        correlationGroupId: input.targetCentralGroupId,
        actorEmail: input.actor.email,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        details: { revokedBy: input.actor.email, revokedGroup: true, revokedCount: count, reason }
      });
      return { revokedCount: count };
    }

    if (input.targetSessionId) {
      const targetSession = await this.store.findSessionById(input.targetSessionId);
      if (!targetSession) return { revokedCount: 0 };
      if (targetSession.adminId !== input.actor.id && !canManageOthers) {
        throw new PlatformAdminSsoError(
          'FORBIDDEN',
          'Central IAM permission platform.iam.manage is required to revoke another administrator session.',
          403
        );
      }
      const revoked = await this.store.revokeSessionById(targetSession.id, input.actor.email, reason, nowDate);
      if (revoked) {
        await this.store.appendAuditEvent({
          eventType: 'session_revoked',
          outcome: 'success',
          surface: targetSession.surface,
          correlationGroupId: targetSession.centralSessionGroupId,
          adminId: targetSession.adminId,
          actorEmail: input.actor.email,
          sessionId: targetSession.id,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
          details: { revokedBy: input.actor.email, reason, surface: targetSession.surface }
        });
      }
      return { revokedCount: revoked ? 1 : 0 };
    }

    const targetId = input.targetAdminId || input.actor.id;
    if (targetId !== input.actor.id && !canManageOthers) {
      throw new PlatformAdminSsoError(
        'FORBIDDEN',
        'Central IAM permission platform.iam.manage is required to revoke another administrator.',
        403
      );
    }

    const count = await this.store.revokeAllSessionsForAdmin(targetId, input.actor.email, reason, nowDate);
    await this.store.appendAuditEvent({
      eventType: 'session_revoked',
      outcome: 'success',
      surface: 'cross_surface',
      adminId: targetId,
      actorEmail: input.actor.email,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      details: { revokedBy: input.actor.email, revokedAll: true, revokedCount: count, reason }
    });
    return { revokedCount: count };
  }

  /**
   * Unlinks an administrator's Google identity and revokes ALL sessions across BOTH surfaces.
   */
  async unlinkGoogleIdentity(input: {
    actor: PlatformAdministratorRecord;
    targetAdminId?: string;
    reason?: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{ unlinked: boolean; revokedSessions: number }> {
    const targetId = input.targetAdminId || input.actor.id;
    if (targetId !== input.actor.id && !this.canManagePlatformIam(input.actor)) {
      throw new PlatformAdminSsoError(
        'FORBIDDEN',
        'Central IAM permission platform.iam.manage is required to unlink another administrator Google identity.',
        403
      );
    }

    const existingLink = await this.store.findActiveGoogleLinkByAdminId(targetId);
    const reason = (input.reason || 'authorized_unlink').slice(0, 120);
    const unlinked = await this.store.unlinkGoogleIdentity({
      adminId: targetId,
      unlinkedBy: input.actor.email,
      reason
    });

    let revokedSessions = 0;
    if (unlinked) {
      revokedSessions = await this.store.revokeAllSessionsForAdmin(
        targetId,
        input.actor.email,
        'google_identity_unlinked',
        new Date(this.nowFn())
      );
      await this.store.appendAuditEvent({
        eventType: 'google_identity_unlinked',
        outcome: 'success',
        surface: 'cross_surface',
        adminId: targetId,
        actorEmail: input.actor.email,
        googleSub: existingLink?.googleSub ?? null,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        details: { unlinkedBy: input.actor.email, reason, revokedSessions }
      });
    }

    return { unlinked, revokedSessions };
  }

  async listAuditEvents(actor: PlatformAdministratorRecord, limit = 50): Promise<readonly PlatformAdminAuditEventRecord[]> {
    const canReadAudit =
      actor.centralIamRoles.includes(PLATFORM_ADMIN_ROLES.superAdmin) ||
      actor.centralIamPermissions.includes(PLATFORM_ADMIN_PERMISSIONS.auditRead) ||
      actor.centralIamPermissions.includes(PLATFORM_ADMIN_PERMISSIONS.controlPlaneAll) ||
      actor.centralIamPermissions.includes(PLATFORM_ADMIN_PERMISSIONS.flowMonitoringRead);
    if (!canReadAudit) {
      throw new PlatformAdminSsoError(
        'FORBIDDEN',
        'Central IAM permission platform.audit.read or flow.monitoring.read is required to inspect authentication audit logs.',
        403
      );
    }
    return this.store.listAuditEvents(limit);
  }

  private canManagePlatformIam(admin: PlatformAdministratorRecord): boolean {
    return (
      admin.centralIamRoles.includes(PLATFORM_ADMIN_ROLES.superAdmin) ||
      admin.centralIamPermissions.includes(PLATFORM_ADMIN_PERMISSIONS.iamManage) ||
      admin.centralIamPermissions.includes(PLATFORM_ADMIN_PERMISSIONS.controlPlaneAll)
    );
  }

  private hasValidCentralIamAuthorization(admin: PlatformAdministratorRecord): boolean {
    const surfaceAuthz = evaluatePlatformAdminSurfaceAuthorization(admin);
    return surfaceAuthz.canAccessCurriculumServer || surfaceAuthz.canAccessCurriculumFlow;
  }

  private async assertSurfaceAuthorized(
    admin: PlatformAdministratorRecord,
    surface: PlatformAdminSurface,
    googleSub?: string,
    ipAddress?: string | null,
    userAgent?: string | null,
    correlationGroupId?: string | null
  ): Promise<void> {
    const surfaceAuthz = evaluatePlatformAdminSurfaceAuthorization(admin);
    if (surface === 'curriculum_flow' && !surfaceAuthz.canAccessCurriculumFlow) {
      await this.store.appendAuditEvent({
        eventType: 'unauthorized_admin_access_attempt',
        outcome: 'blocked',
        surface: 'curriculum_flow',
        correlationGroupId: correlationGroupId ?? null,
        adminId: admin.id,
        actorEmail: admin.email,
        googleSub: googleSub ?? null,
        ipAddress: ipAddress ?? null,
        userAgent: userAgent ?? null,
        reasonCode: 'FLOW_SURFACE_UNAUTHORIZED',
        details: { roles: admin.centralIamRoles, targetSurface: 'curriculum_flow' }
      });
      throw new PlatformAdminSsoError(
        'FLOW_SURFACE_UNAUTHORIZED',
        'Your platform administrator identity is not authorized in Central IAM to access the Curriculum Flow administrative surface.',
        403
      );
    }
    if (surface === 'curriculum_server' && !surfaceAuthz.canAccessCurriculumServer) {
      await this.store.appendAuditEvent({
        eventType: 'unauthorized_admin_access_attempt',
        outcome: 'blocked',
        surface: 'curriculum_server',
        correlationGroupId: correlationGroupId ?? null,
        adminId: admin.id,
        actorEmail: admin.email,
        googleSub: googleSub ?? null,
        ipAddress: ipAddress ?? null,
        userAgent: userAgent ?? null,
        reasonCode: 'SERVER_SURFACE_UNAUTHORIZED',
        details: { roles: admin.centralIamRoles, targetSurface: 'curriculum_server' }
      });
      throw new PlatformAdminSsoError(
        'SERVER_SURFACE_UNAUTHORIZED',
        'Your platform administrator identity is not authorized in Central IAM to access the Curriculum Server Administration Plane.',
        403
      );
    }
  }

  private async rejectInactiveAdmin(
    admin: PlatformAdministratorRecord,
    googleSub?: string,
    ipAddress?: string | null,
    userAgent?: string | null,
    surface: PlatformAdminAuditSurface = 'cross_surface'
  ): Promise<never> {
    const code = admin.status === 'suspended' ? 'PLATFORM_ADMIN_SUSPENDED' : 'PLATFORM_ADMIN_REVOKED';
    await this.store.appendAuditEvent({
      eventType: 'unauthorized_admin_access_attempt',
      outcome: 'blocked',
      surface,
      adminId: admin.id,
      actorEmail: admin.email,
      googleSub: googleSub ?? null,
      ipAddress: ipAddress ?? null,
      userAgent: userAgent ?? null,
      reasonCode: code,
      details: { status: admin.status }
    });
    throw new PlatformAdminSsoError(
      code,
      admin.status === 'suspended'
        ? 'Your platform administrator account is currently suspended.'
        : 'Your platform administrator account has been revoked.',
      403
    );
  }

  private async assertCentralIamAuthorized(
    admin: PlatformAdministratorRecord,
    googleSub?: string,
    ipAddress?: string | null,
    userAgent?: string | null,
    surface: PlatformAdminAuditSurface = 'curriculum_server'
  ): Promise<void> {
    if (admin.status !== 'active') {
      await this.rejectInactiveAdmin(admin, googleSub, ipAddress, userAgent, surface);
    }
    if (!this.hasValidCentralIamAuthorization(admin)) {
      await this.store.appendAuditEvent({
        eventType: 'unauthorized_admin_access_attempt',
        outcome: 'blocked',
        surface,
        adminId: admin.id,
        actorEmail: admin.email,
        googleSub: googleSub ?? null,
        ipAddress: ipAddress ?? null,
        userAgent: userAgent ?? null,
        reasonCode: 'CENTRAL_IAM_AUTHORIZATION_INVALID',
        details: { roles: admin.centralIamRoles }
      });
      throw new PlatformAdminSsoError(
        'CENTRAL_IAM_AUTHORIZATION_INVALID',
        'Platform administrator lacks active Central IAM roles or permissions.',
        403
      );
    }
  }

  private async buildPublicSessionView(
    session: PlatformAdminSessionRecord,
    admin: PlatformAdministratorRecord,
    activeLink: PlatformAdminGoogleLinkRecord | null
  ): Promise<PlatformAdminSessionPublicView> {
    const isSuperAdmin = admin.centralIamRoles.includes(PLATFORM_ADMIN_ROLES.superAdmin);
    const surfaceAuthz = evaluatePlatformAdminSurfaceAuthorization(admin);
    let controlPlaneToken: string | undefined;

    // Issue a short-lived signed control-plane bearer token ONLY for super_admin sessions
    // (never escalate restricted-privilege admins or Flow-only operators to super_admin!).
    if (isSuperAdmin && surfaceAuthz.canAccessCurriculumServer) {
      try {
        const remaining = Math.max(
          60,
          Math.min(3600, Math.floor((new Date(session.expiresAt).getTime() - this.nowFn()) / 1000))
        );
        controlPlaneToken = ServerTenantTokenService.issuePlatformAdminToken(
          admin.email,
          remaining,
          undefined,
          {
            sessionId: session.id,
            adminId: admin.id,
            allowNonAllowlistedVerifiedCentralIam: true
          }
        );
      } catch {
        // Session cookie still remains valid even if optional bearer token issuance is unavailable
      }
    }

    return {
      authenticated: true,
      authDomain: 'curriculum_server_administration_plane',
      surface: session.surface,
      centralSessionGroupId: session.centralSessionGroupId,
      authorizedSurfaces: surfaceAuthz.authorizedSurfaces,
      sessionId: session.id,
      authMethod: session.authMethod,
      expiresAt: session.expiresAt,
      idleExpiresAt: session.idleExpiresAt,
      administrator: {
        id: admin.id,
        email: admin.email,
        fullName: admin.fullName,
        status: admin.status,
        roles: [...admin.centralIamRoles],
        permissions: [...admin.centralIamPermissions],
        flowPermissions: surfaceAuthz.flowPermissions,
        isSuperAdmin,
        canAccessCurriculumServer: surfaceAuthz.canAccessCurriculumServer,
        canAccessCurriculumFlow: surfaceAuthz.canAccessCurriculumFlow,
        googleLinked: Boolean(activeLink && !activeLink.unlinkedAt),
        googleEmail: activeLink && !activeLink.unlinkedAt ? activeLink.googleEmail : null
      },
      ...(controlPlaneToken ? { controlPlaneToken } : {})
    };
  }
}

/**
 * Loads optional structured Central IAM platform administrator records from
 * `PLATFORM_ADMIN_ACCOUNTS_JSON` when operating without PostgreSQL (e.g. local dev).
 * Never fabricates or hardcodes administrator accounts.
 */
export function loadConfiguredPlatformAdminAccountsFromEnv(
  env: NodeJS.ProcessEnv = process.env
): PlatformAdministratorRecord[] {
  const raw = (env.PLATFORM_ADMIN_ACCOUNTS_JSON || '').trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const nowIso = new Date().toISOString();
    const records: PlatformAdministratorRecord[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const email = typeof item.email === 'string' ? normalizeEmail(item.email) : '';
      if (!isValidEmail(email)) continue;
      const status: PlatformAdminStatus =
        item.status === 'suspended' || item.status === 'revoked' ? item.status : 'active';
      const roles = Array.isArray(item.roles)
        ? item.roles.filter((r: unknown): r is string => typeof r === 'string' && r.trim().length > 0)
        : [];
      const permissions = Array.isArray(item.permissions)
        ? item.permissions.filter((p: unknown): p is string => typeof p === 'string' && p.trim().length > 0)
        : [];
      if (roles.length === 0) continue;
      records.push({
        id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : randomUUID(),
        email,
        fullName: typeof item.fullName === 'string' && item.fullName.trim() ? item.fullName.trim() : email,
        status,
        centralIamRoles: roles,
        centralIamPermissions: permissions,
        enrollmentStatus:
          item.enrollmentStatus === 'pending_google_enrollment' || item.enrollmentStatus === 'recovery_only'
            ? item.enrollmentStatus
            : 'enrolled',
        enrollmentSource: 'env_central_iam_config',
        createdAt: nowIso,
        updatedAt: nowIso
      });
    }
    return records;
  } catch {
    return [];
  }
}

export { sha256Buffer };
