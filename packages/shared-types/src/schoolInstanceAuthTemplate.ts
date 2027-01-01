/**
 * Canonical School Instance Reusable Authentication Template (SIRAT) contract.
 *
 * SIRAT is a mandatory, published, provisionable foundation automatically
 * provisioned for every Curriculum Flow school instance. It extends and
 * consumes CMAG, Google OIDC, Central IAM privileged verification, and
 * PostgreSQL Forced-RLS tenant/instance identity infrastructure without
 * duplicating any shared service.
 */

export const SIRAT_TEMPLATE_ID = 'school_instance_authentication_template' as const;
export const SIRAT_TEMPLATE_VERSION = '1.0.0' as const;

export type SiratAuthMethod =
  | 'google_sso'
  | 'email_password'
  | 'phone_otp'
  | 'email_otp'
  | 'whatsapp_otp';

export type SiratRegistrationPolicy =
  | 'invitation_only'
  | 'approved_self_registration'
  | 'admin_created_only';

export type SiratLoginPolicy =
  | 'standard'
  | 'mfa_privileged'
  | 'mfa_all';

export type SiratOtpChannel = 'sms' | 'whatsapp' | 'email';

export type SiratUserCategory =
  | 'proprietor'
  | 'principal'
  | 'ict_admin'
  | 'support_staff'
  | 'teacher'
  | 'parent_guardian'
  | 'student';

export interface SiratBrandingConfig {
  schoolName: string;
  logoUrl?: string;
  primaryColor: string;
  accentColor: string;
  customDomain?: string;
  supportEmail?: string;
  supportPhone?: string;
  termsUrl?: string;
  privacyUrl?: string;
}

export interface SiratVerificationCheckResult {
  code: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface SiratAuthConfiguration {
  id?: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  templateId: typeof SIRAT_TEMPLATE_ID;
  templateVersion: string;
  enabledMethods: SiratAuthMethod[];
  registrationPolicy: SiratRegistrationPolicy;
  loginPolicy: SiratLoginPolicy;
  mfaRequiredRoles: string[];
  googleSsoEnabled: boolean;
  googleRequireExplicitLink: true;
  allowedRedirectUris: string[];
  cmagOtpChannels: SiratOtpChannel[];
  sessionIdleTimeoutSeconds: number;
  sessionAbsoluteTimeoutSeconds: number;
  refreshTokenTtlSeconds: number;
  invalidateSessionsOnPasswordChange: boolean;
  studentMinSelfLoginAge: number;
  branding: SiratBrandingConfig;
  provisioningVerified: boolean;
  provisioningVerifiedAt?: string;
  verificationChecks?: Record<string, SiratVerificationCheckResult>;
  updatedAt?: string;
}

export interface PublicSchoolAuthPortalConfig {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  templateId: typeof SIRAT_TEMPLATE_ID;
  templateVersion: string;
  enabledMethods: SiratAuthMethod[];
  registrationPolicy: SiratRegistrationPolicy;
  loginPolicy: SiratLoginPolicy;
  googleSsoEnabled: boolean;
  cmagOtpChannels: SiratOtpChannel[];
  studentMinSelfLoginAge: number;
  branding: SiratBrandingConfig;
  independentAuthNotice: string;
  centralIamBridgeNotice: string;
  provisioningVerified: boolean;
}

export interface CentralIamVerificationResponse {
  verificationId: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  centralIamEmail: string;
  privilegedRole: 'super_admin' | 'proprietor' | 'principal' | 'ict_system_administrator';
  relationshipStatus: 'approved' | 'pending_invitation' | 'active_membership';
  requiresLocalLogin: true;
  sessionIssued: false;
  nextStep: 'accept_invitation' | 'authenticate_school_instance';
  verifiedAt: string;
  expiresAt: string;
  auditCorrelationId: string;
  assertionId?: string;
  ownershipRecordId?: string;
  ownershipRecordVersion?: number;
  attestationVerified?: boolean;
}

export interface SiratExternalIdentityRecord {
  id: string;
  provider: 'google';
  providerEmail: string;
  emailVerified: boolean;
  linkStatus: 'active' | 'revoked';
  linkedAt: string;
  revokedAt?: string | null;
  unlinkReason?: string | null;
}

export interface SiratFirstAdminOnboardingResult {
  onboarded: true;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  userId: string;
  email: string;
  roleCode: string;
  membershipStatus: 'active';
  instanceStatus: 'ready_for_activation';
  lifecycleStage: 'membership_active';
  requiresIndependentLocalLogin: true;
  sessionIssued: false;
  centralIamAttestationId?: string;
  onboardedAt: string;
}

export type SiratProviderReadinessStage =
  | 'supported_method'
  | 'config_structurally_valid'
  | 'credentials_available'
  | 'provider_operational_health'
  | 'flow_testable'
  | 'production_verified';

export interface SiratMethodProviderReadiness {
  method: SiratAuthMethod;
  supportedMethod: boolean;
  configStructurallyValid: boolean;
  credentialsAvailable: boolean;
  providerOperationalHealth: boolean;
  flowTestable: boolean;
  productionVerified: boolean;
  blockingIssues: string[];
}

export interface SiratActivationReadinessCheck {
  code:
    | 'sirat_configuration_present'
    | 'sirat_provisioning_verified'
    | 'auth_methods_configured'
    | 'provider_readiness_verified'
    | 'first_administrator_active'
    | 'central_iam_ownership_valid';
  passed: boolean;
  message: string;
}

export interface SiratActivationReadinessReport {
  ready: boolean;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  templateId: typeof SIRAT_TEMPLATE_ID;
  templateVersion: typeof SIRAT_TEMPLATE_VERSION;
  f0FoundationId?: 'school_instance_iam';
  provisioningVerified: boolean;
  firstAdminActive: boolean;
  firstAdminInstanceBound?: boolean;
  firstAdminUserId?: string | null;
  centralOwnershipStatus?: string | null;
  ownershipMirrorPolicy?: 'verified_mirror_required' | 'explicit_not_applicable';
  providerReadiness?: SiratMethodProviderReadiness[];
  checks: SiratActivationReadinessCheck[];
  blockingReasons: string[];
  evaluatedAt: string;
}

export interface RefreshTokenPair {
  sessionId: string;
  tenantToken: string;
  refreshToken: string;
  expiresAt: string;
  idleExpiresAt: string;
  refreshExpiresAt: string;
  applicationInstanceId: string;
  membershipId: string;
}

export interface SiratTemplateManifest {
  readonly templateId: typeof SIRAT_TEMPLATE_ID;
  readonly templateVersion: typeof SIRAT_TEMPLATE_VERSION;
  readonly status: 'published';
  readonly provisionable: true;
  readonly mandatoryForSchoolInstances: true;
  readonly displayName: string;
  readonly description: string;
  readonly sharedServicesConsumed: readonly string[];
  readonly supportedAuthMethods: readonly SiratAuthMethod[];
  readonly supportedUserCategories: readonly SiratUserCategory[];
  readonly supportedPortalScreens: readonly string[];
  readonly architecturalInvariants: readonly string[];
}

export const SIRAT_SUPPORTED_METHODS: readonly SiratAuthMethod[] = Object.freeze([
  'google_sso',
  'email_password',
  'phone_otp',
  'email_otp',
  'whatsapp_otp'
]);

export const SIRAT_PORTAL_SCREENS = Object.freeze([
  'school_login',
  'google_sso_login',
  'email_password_login',
  'phone_otp_login',
  'email_otp_login',
  'whatsapp_otp_login',
  'account_registration',
  'invitation_acceptance',
  'account_activation',
  'password_recovery',
  'mfa_verification',
  'parent_guardian_access',
  'student_access',
  'staff_access',
  'session_expired_and_access_denied'
] as const);

export const SIRAT_AUTHENTICATION_TEMPLATE: SiratTemplateManifest = Object.freeze({
  templateId: SIRAT_TEMPLATE_ID,
  templateVersion: SIRAT_TEMPLATE_VERSION,
  status: 'published',
  provisionable: true,
  mandatoryForSchoolInstances: true,
  displayName: 'School Instance Reusable Authentication Template (SIRAT)',
  description:
    'Mandatory, school-instance-isolated authentication foundation consuming CMAG OTP, Google OIDC with explicit account linking, Central IAM privileged identity verification, refresh-token rotation, and school-scoped RBAC.',
  sharedServicesConsumed: Object.freeze([
    'central_messaging_and_auth_gateway',
    'google_oidc_identity_provider',
    'curriculum_server_central_iam',
    'tenant_membership_and_session_authority'
  ]),
  supportedAuthMethods: SIRAT_SUPPORTED_METHODS,
  supportedUserCategories: Object.freeze([
    'proprietor',
    'principal',
    'ict_admin',
    'support_staff',
    'teacher',
    'parent_guardian',
    'student'
  ] as const),
  supportedPortalScreens: SIRAT_PORTAL_SCREENS,
  architecturalInvariants: Object.freeze([
    'Central IAM verifies privileged authority but never substitutes for school-instance authentication or issues automatic school sessions.',
    'Logging into School A never authenticates or authorizes the user in School B.',
    'Google OIDC verifies external identity only and requires explicit verified account linking plus an active school membership.',
    'CMAG OTP challenges are bound to (tenant_id, application_id, application_instance_id, purpose, recipient_hash) and cannot be replayed across schools, instances, or purposes.',
    'Every provisioned school instance receives SIRAT automatically and cannot be marked active until SIRAT provisioning checks pass.'
  ])
});

export function buildDefaultSiratAuthConfiguration(params: {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  schoolName: string;
  customDomain?: string;
  primaryColor?: string;
  accentColor?: string;
  supportEmail?: string;
  supportPhone?: string;
  allowedRedirectUris?: string[];
  enabledMethods?: SiratAuthMethod[];
  registrationPolicy?: SiratRegistrationPolicy;
  loginPolicy?: SiratLoginPolicy;
}): SiratAuthConfiguration {
  const safeDomain = params.customDomain?.trim() || undefined;
  const defaultRedirects =
    params.allowedRedirectUris && params.allowedRedirectUris.length > 0
      ? params.allowedRedirectUris
      : safeDomain
        ? [`https://${safeDomain.replace(/^https?:\/\//i, '')}/auth/google/callback`]
        : [];

  return {
    tenantId: params.tenantId,
    schoolId: params.schoolId,
    applicationInstanceId: params.applicationInstanceId,
    templateId: SIRAT_TEMPLATE_ID,
    templateVersion: SIRAT_TEMPLATE_VERSION,
    enabledMethods:
      params.enabledMethods && params.enabledMethods.length > 0
        ? [...new Set(params.enabledMethods)]
        : ['email_password', 'google_sso', 'phone_otp', 'email_otp'],
    registrationPolicy: params.registrationPolicy ?? 'invitation_only',
    loginPolicy: params.loginPolicy ?? 'mfa_privileged',
    mfaRequiredRoles: ['proprietor', 'principal', 'tenant_admin', 'ict_system_administrator'],
    googleSsoEnabled: true,
    googleRequireExplicitLink: true,
    allowedRedirectUris: defaultRedirects,
    cmagOtpChannels: ['sms', 'email'],
    sessionIdleTimeoutSeconds: 3600,
    sessionAbsoluteTimeoutSeconds: 43200,
    refreshTokenTtlSeconds: 604800,
    invalidateSessionsOnPasswordChange: true,
    studentMinSelfLoginAge: 13,
    branding: {
      schoolName: params.schoolName.trim() || 'School Portal',
      primaryColor: params.primaryColor || '#1e3a8a',
      accentColor: params.accentColor || '#0f766e',
      customDomain: safeDomain,
      supportEmail: params.supportEmail,
      supportPhone: params.supportPhone
    },
    provisioningVerified: false
  };
}

const SECRET_KEY_PATTERN = /(secret|password|private_key|api_key|token|credential|client_secret)/i;
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

export function isAllowedSiratRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.hash) return false;
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function validateSiratAuthConfiguration(
  config: Partial<SiratAuthConfiguration>
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (!Array.isArray(config.enabledMethods) || config.enabledMethods.length === 0) {
    errors.push('At least one authentication method must be enabled.');
  } else {
    for (const method of config.enabledMethods) {
      if (!SIRAT_SUPPORTED_METHODS.includes(method)) {
        errors.push(`Unsupported authentication method: ${String(method)}.`);
      }
    }
  }

  if (
    config.registrationPolicy &&
    !['invitation_only', 'approved_self_registration', 'admin_created_only'].includes(
      config.registrationPolicy
    )
  ) {
    errors.push('Invalid registration policy.');
  }

  if (
    config.loginPolicy &&
    !['standard', 'mfa_privileged', 'mfa_all'].includes(config.loginPolicy)
  ) {
    errors.push('Invalid login policy.');
  }

  if (config.googleRequireExplicitLink === (false as unknown as true)) {
    errors.push('Google SSO must enforce explicit verified account linking.');
  }

  if (config.allowedRedirectUris) {
    for (const uri of config.allowedRedirectUris) {
      if (!isAllowedSiratRedirectUri(uri)) {
        errors.push(`Invalid OIDC redirect URI: ${uri}. Must be HTTPS (or localhost for dev) without fragments.`);
      }
    }
  }

  if (
    typeof config.sessionIdleTimeoutSeconds === 'number' &&
    (config.sessionIdleTimeoutSeconds < 300 || config.sessionIdleTimeoutSeconds > 86400)
  ) {
    errors.push('Session idle timeout must be between 300 and 86400 seconds.');
  }

  if (
    typeof config.sessionAbsoluteTimeoutSeconds === 'number' &&
    (config.sessionAbsoluteTimeoutSeconds < 900 || config.sessionAbsoluteTimeoutSeconds > 86400)
  ) {
    errors.push('Session absolute timeout must be between 900 and 86400 seconds.');
  }

  if (
    typeof config.sessionIdleTimeoutSeconds === 'number' &&
    typeof config.sessionAbsoluteTimeoutSeconds === 'number' &&
    config.sessionAbsoluteTimeoutSeconds < config.sessionIdleTimeoutSeconds
  ) {
    errors.push('Session absolute timeout must be greater than or equal to idle timeout.');
  }

  if (
    typeof config.refreshTokenTtlSeconds === 'number' &&
    (config.refreshTokenTtlSeconds < 3600 || config.refreshTokenTtlSeconds > 2592000)
  ) {
    errors.push('Refresh token TTL must be between 3600 and 2592000 seconds.');
  }

  if (config.branding) {
    if (config.branding.primaryColor && !HEX_COLOR_PATTERN.test(config.branding.primaryColor)) {
      errors.push('Branding primaryColor must be a 6-digit hex color.');
    }
    if (config.branding.accentColor && !HEX_COLOR_PATTERN.test(config.branding.accentColor)) {
      errors.push('Branding accentColor must be a 6-digit hex color.');
    }
    for (const key of Object.keys(config.branding)) {
      if (SECRET_KEY_PATTERN.test(key)) {
        errors.push(`Branding configuration must not embed secret field "${key}".`);
      }
    }
  }

  if (config.mfaRequiredRoles?.includes('super_admin')) {
    errors.push('School authentication configuration cannot reference platform super_admin role.');
  }

  return { valid: errors.length === 0, errors };
}
