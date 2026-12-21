import { createHash, randomUUID } from 'node:crypto';
import type { DatabasePool } from '../db/postgres';
import { inTransaction } from '../db/postgres';
import { applyControlPlaneContextIfConfigured } from '../db/tenantContext';
import { ServerTenantTokenService } from '../tenantTokenService';
import { hashPassword, isValidEmail, normalizeEmail, verifyPassword } from '../schoolProvisioning';
import { composeSchoolApplicationProvisioning } from '../../src/data/provisioningCompositionEngine';
import { computeCanonicalCompositionHash } from '../iiape/durableIiapeService';
import type {
  CampusLogisticsCapabilityId,
  CanonicalFeatureOrFoundationId,
  CanonicalFeatureSuiteId
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import type {
  CentralCustomerIdentity,
  CustomerOnboardingApplicationRecord,
  SchoolInstanceActivationState
} from '../../packages/shared-types/src/fourUnitIntegration';

export const CENTRAL_CUSTOMER_TENANT_SCOPE = 'central_customer_onboarding';
export const CENTRAL_CUSTOMER_ROLE = 'customer_owner';
const REPRESENTATIVE_KYC_GRACE_MS = 180 * 24 * 60 * 60 * 1000; // 6 months

export class CustomerOnboardingError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CustomerOnboardingError';
  }
}

export interface CustomerAuthSessionResult {
  customer: CentralCustomerIdentity;
  accessToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
  surfaces: readonly ['curriculum_server', 'curriculum_flow'];
}

export interface PublishedCatalogSnapshotForOnboarding {
  available: boolean;
  versionCode: string | null;
  priceBookVersionId: string | null;
  currency: string;
  publicPlans: ReadonlyArray<{
    serviceId: string;
    name: string;
    isCustomQuote?: boolean;
  }>;
}

export interface CustomerProvisioningSubmissionResult {
  application: CustomerOnboardingApplicationRecord;
  requestReference: string;
  idempotencyKey: string;
  idempotentReplay: boolean;
  governanceStatus: 'awaiting_platform_admin_approval';
  humanApprovalRequired: true;
  autonomousInfrastructureProvisioningAllowed: false;
  commercialCatalogStatus: 'validated_against_published_catalog' | 'quotation_requested_unpublished_catalog';
  validatedPlanServiceId: string | null;
  validatedPriceBookVersionCode: string | null;
  submittedAt: string;
  nextSteps: string[];
}

export interface CustomerGoogleTokenVerifier {
  (idToken: string): Promise<{
    sub: string;
    email: string;
    emailVerified: boolean;
    fullName?: string;
  }>;
}

export interface CustomerOnboardingCmagNotifier {
  notify(event: {
    eventType:
      | 'registration_received'
      | 'onboarding_progress_saved'
      | 'verification_updated'
      | 'iiape_recommended'
      | 'commercial_proposal_issued'
      | 'agreement_accepted'
      | 'payment_confirmed'
      | 'provisioning_ready'
      | 'provisioning_failed'
      | 'school_activated';
    recipientEmail: string;
    recipientPhone?: string | null;
    emailProvider: 'resend';
    smsWhatsappProvider: 'sendchamp';
    payload: Record<string, unknown>;
  }): Promise<void>;
}

function mapCustomerRow(row: Record<string, unknown>): CentralCustomerIdentity {
  return {
    id: String(row.id),
    email: String(row.email),
    fullName: String(row.full_name),
    phone: row.phone ? String(row.phone) : null,
    authProvider: row.auth_provider as CentralCustomerIdentity['authProvider'],
    emailVerified: Boolean(row.email_verified),
    status: row.status as CentralCustomerIdentity['status'],
    organizationRole: String(row.organization_role || 'authorized_representative'),
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString()
  };
}

function mapApplicationRow(row: Record<string, unknown>): CustomerOnboardingApplicationRecord {
  return {
    id: String(row.id),
    customerId: String(row.customer_id),
    institutionName: String(row.institution_name),
    institutionSlug: String(row.institution_slug),
    schoolType: String(row.school_type),
    country: String(row.country),
    stateProvince: row.state_province ? String(row.state_province) : null,
    city: row.city ? String(row.city) : null,
    officialEmail: String(row.official_email),
    officialPhone: row.official_phone ? String(row.official_phone) : null,
    representativeName: String(row.representative_name),
    representativeEmail: String(row.representative_email),
    representativeRole: String(row.representative_role),
    applicationFamily: String(row.application_family),
    selectedSuites: Array.isArray(row.selected_suites) ? row.selected_suites.map(String) : [],
    selectedFeatures: Array.isArray(row.selected_features) ? row.selected_features.map(String) : [],
    selectedChildCapabilities: Array.isArray(row.selected_child_capabilities)
      ? row.selected_child_capabilities.map(String)
      : [],
    canonicalComposition: (row.canonical_composition_json && typeof row.canonical_composition_json === 'object'
      ? row.canonical_composition_json
      : {}) as Record<string, unknown>,
    compositionHash: row.composition_hash ? String(row.composition_hash) : null,
    architecturePreferences: (row.architecture_preferences_json && typeof row.architecture_preferences_json === 'object'
      ? row.architecture_preferences_json
      : {}) as Record<string, unknown>,
    verificationCaseId: row.verification_case_id ? String(row.verification_case_id) : null,
    verificationStatus: row.verification_status as CustomerOnboardingApplicationRecord['verificationStatus'],
    representativeKycGraceUntil: row.representative_kyc_grace_until
      ? new Date(String(row.representative_kyc_grace_until)).toISOString()
      : null,
    iiapeProfileId: row.iiape_profile_id ? String(row.iiape_profile_id) : null,
    iiapeProfileVersion: row.iiape_profile_version != null ? Number(row.iiape_profile_version) : null,
    commercialEntitlementId: row.commercial_entitlement_id ? String(row.commercial_entitlement_id) : null,
    provisioningRunId: row.provisioning_run_id ? String(row.provisioning_run_id) : null,
    tenantId: row.tenant_id ? String(row.tenant_id) : null,
    applicationInstanceId: row.application_instance_id ? String(row.application_instance_id) : null,
    activationStatus: row.activation_status as SchoolInstanceActivationState,
    currentStep: Number(row.current_step || 1),
    draftPayload: (row.draft_payload_json && typeof row.draft_payload_json === 'object'
      ? row.draft_payload_json
      : {}) as Record<string, unknown>,
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString()
  };
}

function slugifyInstitution(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || `school-${randomUUID().slice(0, 8)}`;
}

/**
 * Authoritative Central IAM Customer Authentication & Save/Resume Onboarding Service (Unit 1).
 *
 * Architectural boundaries enforced:
 *  - Customer authentication is strictly separate from Platform Administrator (`super_admin`)
 *    authentication and strictly separate from School Instance authentication (`SIRAT`).
 *  - Ordinary customer registration NEVER requires `super_admin` credentials.
 *  - Never treats an unconfigured or placeholder Firebase adapter as a working auth provider.
 *  - Preserves the 6-month representative KYC grace period after institutional verification approval.
 */
export class CustomerAuthAndOnboardingService {
  private readonly googleVerifier: CustomerGoogleTokenVerifier | null;
  private readonly notifier: CustomerOnboardingCmagNotifier | null;
  private readonly nowFn: () => number;

  constructor(
    private readonly pool: DatabasePool,
    options?: {
      googleVerifier?: CustomerGoogleTokenVerifier | null;
      notifier?: CustomerOnboardingCmagNotifier | null;
      nowFn?: () => number;
    }
  ) {
    this.googleVerifier = options?.googleVerifier ?? null;
    this.notifier = options?.notifier ?? null;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  private issueCustomerSessionToken(customer: CentralCustomerIdentity): CustomerAuthSessionResult {
    const ttlSeconds = 3600 * 8;
    const accessToken = ServerTenantTokenService.issueCustomerSessionToken(
      {
        id: customer.id,
        email: customer.email,
        fullName: customer.fullName
      },
      ttlSeconds
    );
    return {
      customer,
      accessToken,
      tokenType: 'Bearer',
      expiresInSeconds: ttlSeconds,
      surfaces: ['curriculum_server', 'curriculum_flow']
    };
  }

  /**
   * Verifies a Central IAM customer Bearer token and enforces strict isolation from
   * `super_admin` and SIRAT school-instance tokens.
   */
  verifyCustomerToken(token: string): { customerId: string; email: string } {
    const verified = ServerTenantTokenService.verifyCustomerSessionToken(token);
    if (!verified.valid || !verified.customerId || !verified.email) {
      throw new CustomerOnboardingError(
        'CUSTOMER_AUTHENTICATION_REQUIRED',
        'A valid Central IAM customer session token is required.',
        401
      );
    }
    return {
      customerId: verified.customerId,
      email: verified.email
    };
  }

  async registerCustomerAccount(input: {
    email: string;
    fullName: string;
    password: string;
    phone?: string | null;
    organizationRole?: string;
  }): Promise<CustomerAuthSessionResult> {
    const email = normalizeEmail(input.email || '');
    if (!isValidEmail(email)) {
      throw new CustomerOnboardingError('INVALID_EMAIL', 'A valid customer email address is required.', 400);
    }
    if (!input.fullName?.trim() || input.fullName.trim().length < 2) {
      throw new CustomerOnboardingError('INVALID_NAME', 'Customer full name is required.', 400);
    }
    if (
      typeof input.password !== 'string' ||
      input.password.length < 12 ||
      !/[A-Z]/.test(input.password) ||
      !/[a-z]/.test(input.password) ||
      !/[0-9]/.test(input.password)
    ) {
      throw new CustomerOnboardingError(
        'WEAK_PASSWORD',
        'Password must be at least 12 characters with uppercase, lowercase, and numeric characters.',
        400
      );
    }

    const passwordHash = await hashPassword(input.password);
    const customer = await inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, `customer-register:${email}`);
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM production.central_customer_identities WHERE lower(email) = lower($1)`,
        [email]
      );
      if (existing.rows[0]) {
        throw new CustomerOnboardingError(
          'CUSTOMER_ALREADY_EXISTS',
          'An account with this email already exists. Please sign in to resume your onboarding.',
          409
        );
      }

      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO production.central_customer_identities (
           id, email, full_name, phone, password_hash, auth_provider, email_verified, status, organization_role
         ) VALUES ($1, $2, $3, $4, $5, 'central_iam_password', true, 'active', $6)
         RETURNING *`,
        [
          randomUUID(),
          email,
          input.fullName.trim(),
          input.phone?.trim() || null,
          passwordHash,
          input.organizationRole?.trim() || 'authorized_representative'
        ]
      );
      return mapCustomerRow(inserted.rows[0]);
    });

    return this.issueCustomerSessionToken(customer);
  }

  async authenticateCustomerPassword(input: {
    email: string;
    password: string;
  }): Promise<CustomerAuthSessionResult> {
    const email = normalizeEmail(input.email || '');
    if (!isValidEmail(email) || !input.password) {
      throw new CustomerOnboardingError('INVALID_CREDENTIALS', 'Invalid email or password.', 401);
    }

    const customer = await inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, `customer-login:${email}`);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.central_customer_identities WHERE lower(email) = lower($1)`,
        [email]
      );
      const row = res.rows[0];
      if (!row || !row.password_hash) {
        throw new CustomerOnboardingError('INVALID_CREDENTIALS', 'Invalid email or password.', 401);
      }
      if (row.status !== 'active') {
        throw new CustomerOnboardingError('CUSTOMER_ACCOUNT_INACTIVE', 'Customer account is suspended or revoked.', 403);
      }
      const ok = await verifyPassword(input.password, String(row.password_hash));
      if (!ok) {
        throw new CustomerOnboardingError('INVALID_CREDENTIALS', 'Invalid email or password.', 401);
      }
      await client.query(
        `UPDATE production.central_customer_identities SET last_login_at = now(), updated_at = now() WHERE id = $1`,
        [row.id]
      );
      return mapCustomerRow(row);
    });

    return this.issueCustomerSessionToken(customer);
  }

  async authenticateCustomerGoogle(input: { idToken: string }): Promise<CustomerAuthSessionResult> {
    if (!this.googleVerifier) {
      throw new CustomerOnboardingError(
        'GOOGLE_AUTH_NOT_CONFIGURED',
        'Google customer authentication verifier is not configured in this environment.',
        503
      );
    }
    if (!input.idToken?.trim()) {
      throw new CustomerOnboardingError('INVALID_GOOGLE_TOKEN', 'A verified Google ID token is required.', 400);
    }

    const verified = await this.googleVerifier(input.idToken.trim());
    if (!verified.sub || !isValidEmail(verified.email) || !verified.emailVerified) {
      throw new CustomerOnboardingError(
        'GOOGLE_EMAIL_UNVERIFIED',
        'Google identity must provide a verified email address.',
        403
      );
    }

    const email = normalizeEmail(verified.email);
    const customer = await inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, `customer-google:${email}`);
      const bySub = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.central_customer_identities WHERE google_sub = $1`,
        [verified.sub]
      );
      if (bySub.rows[0]) {
        const row = bySub.rows[0];
        if (row.status !== 'active') {
          throw new CustomerOnboardingError('CUSTOMER_ACCOUNT_INACTIVE', 'Customer account is inactive.', 403);
        }
        await client.query(
          `UPDATE production.central_customer_identities SET last_login_at = now(), updated_at = now() WHERE id = $1`,
          [row.id]
        );
        return mapCustomerRow(row);
      }

      const byEmail = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.central_customer_identities WHERE lower(email) = lower($1)`,
        [email]
      );
      if (byEmail.rows[0]) {
        const row = byEmail.rows[0];
        if (row.status !== 'active') {
          throw new CustomerOnboardingError('CUSTOMER_ACCOUNT_INACTIVE', 'Customer account is inactive.', 403);
        }
        if (row.google_sub && String(row.google_sub) !== verified.sub) {
          throw new CustomerOnboardingError(
            'GOOGLE_SUBJECT_MISMATCH',
            'This customer account is already linked to a different Google identity.',
            409
          );
        }
        const linked = await client.query<Record<string, unknown>>(
          `UPDATE production.central_customer_identities
           SET google_sub = COALESCE(google_sub, $2),
               email_verified = true,
               last_login_at = now(),
               updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [row.id, verified.sub]
        );
        return mapCustomerRow(linked.rows[0]);
      }

      const created = await client.query<Record<string, unknown>>(
        `INSERT INTO production.central_customer_identities (
           id, email, full_name, google_sub, auth_provider, email_verified, status, last_login_at
         ) VALUES ($1, $2, $3, $4, 'google_oidc', true, 'active', now())
         RETURNING *`,
        [randomUUID(), email, verified.fullName?.trim() || email.split('@')[0], verified.sub]
      );
      return mapCustomerRow(created.rows[0]);
    });

    return this.issueCustomerSessionToken(customer);
  }

  /**
   * Creates or updates a durable customer onboarding draft (supports save & resume
   * without losing submitted institution, representative, feature, or architecture data).
   */
  async saveOnboardingApplication(
    customerId: string,
    input: {
      applicationId?: string;
      institutionName: string;
      institutionSlug?: string;
      schoolType?: string;
      country?: string;
      stateProvince?: string | null;
      city?: string | null;
      officialEmail: string;
      officialPhone?: string | null;
      representativeName: string;
      representativeEmail: string;
      representativeRole?: string;
      applicationFamily?: 'app_curriculum_flow' | 'app_curriculum_server';
      selectedSuites?: CanonicalFeatureSuiteId[];
      selectedFeatures?: CanonicalFeatureOrFoundationId[];
      selectedChildCapabilities?: CampusLogisticsCapabilityId[];
      architecturePreferences?: Record<string, unknown>;
      currentStep?: number;
      draftPayload?: Record<string, unknown>;
    }
  ): Promise<CustomerOnboardingApplicationRecord> {
    if (!input.institutionName?.trim()) {
      throw new CustomerOnboardingError('VALIDATION_FAILED', 'Institution name is required.', 400);
    }
    const officialEmail = normalizeEmail(input.officialEmail || '');
    const repEmail = normalizeEmail(input.representativeEmail || '');
    if (!isValidEmail(officialEmail) || !isValidEmail(repEmail)) {
      throw new CustomerOnboardingError('VALIDATION_FAILED', 'Valid official and representative emails are required.', 400);
    }

    const applicationFamily = input.applicationFamily ?? 'app_curriculum_flow';
    const selectedSuites = input.selectedSuites ?? [];
    const selectedFeatures = input.selectedFeatures ?? ['school_administration'];
    const selectedChildCapabilities = input.selectedChildCapabilities ?? [];

    const compositionModel =
      selectedSuites.length > 0 && selectedFeatures.length > 0
        ? 'application_plus_suites_and_features'
        : selectedSuites.length > 0
          ? 'application_plus_suites'
          : selectedFeatures.length > 0
            ? 'application_plus_features'
            : 'application_only';

    const composition = composeSchoolApplicationProvisioning({
      applicationId: applicationFamily,
      compositionModel,
      selectedSuites,
      selectedFeatures,
      campusLogisticsCapabilities: selectedChildCapabilities,
      resolveLegacyAliases: false
    });

    if (!composition.valid) {
      throw new CustomerOnboardingError(
        'COMPOSITION_INVALID',
        `Selected suites/features are invalid: ${composition.errors.join('; ')}`,
        422,
        { errors: composition.errors }
      );
    }

    const compositionHash = computeCanonicalCompositionHash({
      applicationId: applicationFamily,
      selectedSuites,
      resolvedCanonicalFeatures: composition.resolvedInstallOrder,
      resolvedChildCapabilities: composition.resolvedCampusLogisticsCapabilities
    });

    const slug = slugifyInstitution(input.institutionSlug || input.institutionName);

    const saved = await inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, customerId);

      if (input.applicationId) {
        const existing = await client.query<Record<string, unknown>>(
          `SELECT * FROM production.customer_onboarding_applications WHERE id = $1 FOR UPDATE`,
          [input.applicationId]
        );
        if (!existing.rows[0]) {
          throw new CustomerOnboardingError('ONBOARDING_NOT_FOUND', 'Onboarding application not found.', 404);
        }
        if (String(existing.rows[0].customer_id) !== customerId) {
          throw new CustomerOnboardingError('FORBIDDEN', 'Onboarding application belongs to another customer.', 403);
        }

        const updated = await client.query<Record<string, unknown>>(
          `UPDATE production.customer_onboarding_applications
           SET institution_name = $2,
               institution_slug = $3,
               school_type = $4,
               country = $5,
               state_province = $6,
               city = $7,
               official_email = $8,
               official_phone = $9,
               representative_name = $10,
               representative_email = $11,
               representative_role = $12,
               application_family = $13,
               selected_suites = $14::text[],
               selected_features = $15::text[],
               selected_child_capabilities = $16::text[],
               canonical_composition_json = $17::jsonb,
               composition_hash = $18,
               architecture_preferences_json = $19::jsonb,
               current_step = $20,
               draft_payload_json = $21::jsonb,
               updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [
            input.applicationId,
            input.institutionName.trim(),
            slug,
            input.schoolType || 'secondary',
            input.country || 'Nigeria',
            input.stateProvince ?? null,
            input.city ?? null,
            officialEmail,
            input.officialPhone ?? null,
            input.representativeName.trim(),
            repEmail,
            input.representativeRole || 'proprietor',
            applicationFamily,
            selectedSuites,
            selectedFeatures,
            selectedChildCapabilities,
            JSON.stringify({
              resolvedFeatureOrder: composition.resolvedInstallOrder,
              activeCampusLogisticsCapabilities: composition.resolvedCampusLogisticsCapabilities,
              legacyEnabledCapabilities: composition.builderConfiguration?.enabledCapabilities ?? []
            }),
            compositionHash,
            JSON.stringify(input.architecturePreferences ?? {}),
            Math.max(1, Number(input.currentStep || 1)),
            JSON.stringify(input.draftPayload ?? {})
          ]
        );
        return mapApplicationRow(updated.rows[0]);
      }

      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO production.customer_onboarding_applications (
           id, customer_id, institution_name, institution_slug, school_type, country,
           state_province, city, official_email, official_phone,
           representative_name, representative_email, representative_role,
           application_family, selected_suites, selected_features, selected_child_capabilities,
           canonical_composition_json, composition_hash, architecture_preferences_json,
           current_step, draft_payload_json
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10,
           $11, $12, $13,
           $14, $15::text[], $16::text[], $17::text[],
           $18::jsonb, $19, $20::jsonb,
           $21, $22::jsonb
         )
         RETURNING *`,
        [
          randomUUID(),
          customerId,
          input.institutionName.trim(),
          slug,
          input.schoolType || 'secondary',
          input.country || 'Nigeria',
          input.stateProvince ?? null,
          input.city ?? null,
          officialEmail,
          input.officialPhone ?? null,
          input.representativeName.trim(),
          repEmail,
          input.representativeRole || 'proprietor',
          applicationFamily,
          selectedSuites,
          selectedFeatures,
          selectedChildCapabilities,
          JSON.stringify({
            resolvedFeatureOrder: composition.resolvedInstallOrder,
            activeCampusLogisticsCapabilities: composition.resolvedCampusLogisticsCapabilities,
            legacyEnabledCapabilities: composition.builderConfiguration?.enabledCapabilities ?? []
          }),
          compositionHash,
          JSON.stringify(input.architecturePreferences ?? {}),
          Math.max(1, Number(input.currentStep || 1)),
          JSON.stringify(input.draftPayload ?? {})
        ]
      );
      return mapApplicationRow(inserted.rows[0]);
    });

    await this.emitNotificationSafe({
      eventType: input.applicationId ? 'onboarding_progress_saved' : 'registration_received',
      recipientEmail: saved.officialEmail,
      recipientPhone: saved.officialPhone,
      payload: {
        applicationId: saved.id,
        institutionName: saved.institutionName,
        currentStep: saved.currentStep
      }
    });

    return saved;
  }

  async getOnboardingApplicationForCustomer(
    customerId: string,
    applicationId: string
  ): Promise<CustomerOnboardingApplicationRecord> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, customerId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.customer_onboarding_applications WHERE id = $1`,
        [applicationId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new CustomerOnboardingError('ONBOARDING_NOT_FOUND', 'Onboarding application not found.', 404);
      }
      if (String(row.customer_id) !== customerId) {
        throw new CustomerOnboardingError('FORBIDDEN', 'Onboarding application belongs to another customer.', 403);
      }
      return mapApplicationRow(row);
    });
  }

  async listOnboardingApplicationsForCustomer(
    customerId: string
  ): Promise<CustomerOnboardingApplicationRecord[]> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, customerId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.customer_onboarding_applications
         WHERE customer_id = $1
         ORDER BY updated_at DESC`,
        [customerId]
      );
      return res.rows.map(mapApplicationRow);
    });
  }

  /**
   * Narrowly scoped, customer-authorized self-service provisioning request submission.
   *
   * Security & Governance guarantees:
   * - Requires verified Central IAM customer ownership (never grants platform super_admin).
   * - Enforces idempotency via customer-scoped idempotencyKey + SHA-256 request hash.
   * - Validates selected commercial plan strictly against the authoritative active PUBLISHED catalog.
   * - Persists a durable provisioning request queued for mandatory human-in-the-loop Platform Admin
   *   approval before any standalone GCP infrastructure or tenant provisioning executes.
   */
  async submitCustomerProvisioningRequest(
    customerId: string,
    customerEmail: string,
    input: {
      applicationId?: string;
      idempotencyKey: string;
      institutionName: string;
      institutionSlug?: string;
      schoolType?: string;
      country?: string;
      stateProvince?: string | null;
      city?: string | null;
      officialEmail: string;
      officialPhone?: string | null;
      representativeName: string;
      representativeEmail: string;
      representativeRole?: string;
      applicationFamily?: 'app_curriculum_flow' | 'app_curriculum_server';
      selectedSuites?: CanonicalFeatureSuiteId[];
      selectedFeatures?: CanonicalFeatureOrFoundationId[];
      selectedChildCapabilities?: CampusLogisticsCapabilityId[];
      architecturePreferences?: Record<string, unknown>;
      commercialSelection?: {
        commercialModel?: string;
        planServiceId?: string | null;
        priceBookVersionId?: string | null;
        priceBookVersionCode?: string | null;
        currency?: string;
      };
      draftPayload?: Record<string, unknown>;
    },
    activeCatalog: PublishedCatalogSnapshotForOnboarding
  ): Promise<CustomerProvisioningSubmissionResult> {
    const cleanIdempotencyKey = String(input.idempotencyKey || '').trim();
    if (cleanIdempotencyKey.length < 8 || cleanIdempotencyKey.length > 128) {
      throw new CustomerOnboardingError(
        'IDEMPOTENCY_KEY_REQUIRED',
        'A valid Idempotency-Key (8–128 characters) is required to submit a school provisioning request.',
        400
      );
    }

    const requestedPlanId = String(input.commercialSelection?.planServiceId || '').trim() || null;
    const requestedVersionCode = String(input.commercialSelection?.priceBookVersionCode || '').trim() || null;
    let commercialCatalogStatus: CustomerProvisioningSubmissionResult['commercialCatalogStatus'];
    let validatedPlanServiceId: string | null = null;
    let validatedPriceBookVersionCode: string | null = null;

    if (activeCatalog.available && activeCatalog.versionCode) {
      if (requestedVersionCode && requestedVersionCode !== activeCatalog.versionCode) {
        throw new CustomerOnboardingError(
          'STALE_PRICE_BOOK_VERSION',
          `Selected price book version '${requestedVersionCode}' is no longer active. Reconfirm against active published catalog '${activeCatalog.versionCode}'.`,
          409,
          { activeVersionCode: activeCatalog.versionCode }
        );
      }
      if (requestedPlanId) {
        const matchedPlan = activeCatalog.publicPlans.find(p => p.serviceId === requestedPlanId);
        if (!matchedPlan) {
          throw new CustomerOnboardingError(
            'INVALID_COMMERCIAL_PLAN',
            `Selected plan '${requestedPlanId}' is not available in the active published catalog (${activeCatalog.versionCode}).`,
            422,
            { activeVersionCode: activeCatalog.versionCode }
          );
        }
        validatedPlanServiceId = matchedPlan.serviceId;
      } else if (activeCatalog.publicPlans.length > 0) {
        throw new CustomerOnboardingError(
          'COMMERCIAL_PLAN_REQUIRED',
          'Select an available plan from the active published commercial catalog before submitting.',
          400
        );
      }
      validatedPriceBookVersionCode = activeCatalog.versionCode;
      commercialCatalogStatus = 'validated_against_published_catalog';
    } else {
      // Unpublished catalog: never fabricate prices or claim a plan is commercially active
      commercialCatalogStatus = 'quotation_requested_unpublished_catalog';
      validatedPlanServiceId = null;
      validatedPriceBookVersionCode = null;
    }

    const canonicalRequestDigest = createHash('sha256')
      .update(
        JSON.stringify({
          institutionName: input.institutionName.trim().toLowerCase(),
          officialEmail: normalizeEmail(input.officialEmail || ''),
          representativeEmail: normalizeEmail(input.representativeEmail || ''),
          applicationFamily: input.applicationFamily ?? 'app_curriculum_flow',
          selectedFeatures: [...(input.selectedFeatures ?? ['school_administration'])].sort(),
          validatedPlanServiceId,
          commercialModel: input.commercialSelection?.commercialModel || 'annual'
        })
      )
      .digest('hex');

    // Check idempotency against previously submitted applications owned by this customer
    const existingApps = await this.listOnboardingApplicationsForCustomer(customerId);
    const matchingIdempotent = existingApps.find(
      app => app.draftPayload && app.draftPayload.submissionIdempotencyKey === cleanIdempotencyKey
    );
    if (matchingIdempotent) {
      const priorHash = String(matchingIdempotent.draftPayload.submissionRequestHash || '');
      if (priorHash && priorHash !== canonicalRequestDigest) {
        throw new CustomerOnboardingError(
          'IDEMPOTENCY_CONFLICT',
          'This Idempotency-Key was already used for a different school registration request.',
          409
        );
      }
      return {
        application: matchingIdempotent,
        requestReference: String(
          matchingIdempotent.draftPayload.requestReference || `CS-REQ-${matchingIdempotent.id.slice(0, 8).toUpperCase()}`
        ),
        idempotencyKey: cleanIdempotencyKey,
        idempotentReplay: true,
        governanceStatus: 'awaiting_platform_admin_approval',
        humanApprovalRequired: true,
        autonomousInfrastructureProvisioningAllowed: false,
        commercialCatalogStatus:
          (matchingIdempotent.draftPayload.commercialCatalogStatus as CustomerProvisioningSubmissionResult['commercialCatalogStatus']) ||
          commercialCatalogStatus,
        validatedPlanServiceId:
          typeof matchingIdempotent.draftPayload.validatedPlanServiceId === 'string'
            ? matchingIdempotent.draftPayload.validatedPlanServiceId
            : null,
        validatedPriceBookVersionCode:
          typeof matchingIdempotent.draftPayload.validatedPriceBookVersionCode === 'string'
            ? matchingIdempotent.draftPayload.validatedPriceBookVersionCode
            : null,
        submittedAt: String(matchingIdempotent.draftPayload.submittedAt || matchingIdempotent.updatedAt),
        nextSteps: [
          'Your school registration request is durably recorded and queued for Platform Governance review.',
          'Standalone infrastructure and tenant provisioning require authorized Platform Administrator approval.',
          'Once approved and provisioned, your designated first school administrator will receive an activation link.'
        ]
      };
    }

    const submittedAt = new Date(this.nowFn()).toISOString();
    const saved = await this.saveOnboardingApplication(customerId, {
      applicationId: input.applicationId,
      institutionName: input.institutionName,
      institutionSlug: input.institutionSlug,
      schoolType: input.schoolType,
      country: input.country,
      stateProvince: input.stateProvince,
      city: input.city,
      officialEmail: input.officialEmail,
      officialPhone: input.officialPhone,
      representativeName: input.representativeName,
      representativeEmail: input.representativeEmail,
      representativeRole: input.representativeRole,
      applicationFamily: input.applicationFamily,
      selectedSuites: input.selectedSuites,
      selectedFeatures: input.selectedFeatures,
      selectedChildCapabilities: input.selectedChildCapabilities,
      architecturePreferences: {
        ...(input.architecturePreferences ?? {}),
        humanApprovalRequired: true,
        autonomousInfrastructureProvisioningAllowed: false
      },
      currentStep: 5,
      draftPayload: {
        ...(input.draftPayload ?? {}),
        submittedAt,
        submittedByCustomerId: customerId,
        submittedByCustomerEmail: customerEmail,
        submissionIdempotencyKey: cleanIdempotencyKey,
        submissionRequestHash: canonicalRequestDigest,
        governanceStatus: 'awaiting_platform_admin_approval',
        humanApprovalRequired: true,
        autonomousInfrastructureProvisioningAllowed: false,
        commercialCatalogStatus,
        validatedPlanServiceId,
        validatedPriceBookVersionCode,
        commercialModel: input.commercialSelection?.commercialModel || 'annual'
      }
    });

    const requestReference = `CS-REQ-${saved.id.slice(0, 8).toUpperCase()}`;
    const updated = await this.updateActivationStatus(saved.id, 'registration_received');
    const finalApp = await this.saveOnboardingApplication(customerId, {
      applicationId: updated.id,
      institutionName: updated.institutionName,
      institutionSlug: updated.institutionSlug,
      schoolType: updated.schoolType,
      country: updated.country,
      stateProvince: updated.stateProvince,
      city: updated.city,
      officialEmail: updated.officialEmail,
      officialPhone: updated.officialPhone,
      representativeName: updated.representativeName,
      representativeEmail: updated.representativeEmail,
      representativeRole: updated.representativeRole,
      applicationFamily: updated.applicationFamily === 'app_curriculum_server' ? 'app_curriculum_server' : 'app_curriculum_flow',
      selectedSuites: updated.selectedSuites as CanonicalFeatureSuiteId[],
      selectedFeatures: updated.selectedFeatures as CanonicalFeatureOrFoundationId[],
      selectedChildCapabilities: updated.selectedChildCapabilities as CampusLogisticsCapabilityId[],
      architecturePreferences: updated.architecturePreferences,
      currentStep: 5,
      draftPayload: {
        ...updated.draftPayload,
        requestReference
      }
    });

    return {
      application: finalApp,
      requestReference,
      idempotencyKey: cleanIdempotencyKey,
      idempotentReplay: false,
      governanceStatus: 'awaiting_platform_admin_approval',
      humanApprovalRequired: true,
      autonomousInfrastructureProvisioningAllowed: false,
      commercialCatalogStatus,
      validatedPlanServiceId,
      validatedPriceBookVersionCode,
      submittedAt,
      nextSteps: [
        commercialCatalogStatus === 'quotation_requested_unpublished_catalog'
          ? 'Commercial quotation requested: Finance approval and price-book publication are pending before billing activation.'
          : `Commercial selection validated against active published catalog ${validatedPriceBookVersionCode}.`,
        'Your school registration request is durably recorded and queued for mandatory Platform Administrator human approval.',
        'Once approved and provisioned, your first school administrator will receive an activation link to sign in and take possession.'
      ]
    };
  }

  /**
   * Durably links institutional verification outcome to the onboarding application.
   * Preserves the 6-month grace period for individual representative KYC after
   * institutional verification approval so ordinary school onboarding is not unnecessarily blocked.
   */
  async recordInstitutionalVerificationOutcome(input: {
    applicationId: string;
    verificationCaseId: string;
    institutionApproved: boolean;
    representativeKycCompleted: boolean;
    actorIdentity: string;
  }): Promise<CustomerOnboardingApplicationRecord> {
    const now = this.nowFn();
    const verificationStatus: CustomerOnboardingApplicationRecord['verificationStatus'] = !input.institutionApproved
      ? 'rejected'
      : input.representativeKycCompleted
        ? 'approved'
        : 'approved_with_kyc_grace';

    const graceUntil =
      verificationStatus === 'approved_with_kyc_grace'
        ? new Date(now + REPRESENTATIVE_KYC_GRACE_MS)
        : null;

    const updated = await inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, input.actorIdentity);
      const res = await client.query<Record<string, unknown>>(
        `UPDATE production.customer_onboarding_applications
         SET verification_case_id = $2,
             verification_status = $3,
             representative_kyc_grace_until = $4,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [input.applicationId, input.verificationCaseId, verificationStatus, graceUntil]
      );
      if (!res.rows[0]) {
        throw new CustomerOnboardingError('ONBOARDING_NOT_FOUND', 'Onboarding application not found.', 404);
      }
      return mapApplicationRow(res.rows[0]);
    });

    await this.emitNotificationSafe({
      eventType: 'verification_updated',
      recipientEmail: updated.officialEmail,
      recipientPhone: updated.officialPhone,
      payload: {
        applicationId: updated.id,
        verificationStatus: updated.verificationStatus,
        representativeKycGraceUntil: updated.representativeKycGraceUntil
      }
    });

    return updated;
  }

  async updateActivationStatus(
    applicationId: string,
    status: SchoolInstanceActivationState,
    links?: {
      provisioningRunId?: string | null;
      tenantId?: string | null;
      applicationInstanceId?: string | null;
    }
  ): Promise<CustomerOnboardingApplicationRecord> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, 'activation-lifecycle');
      const res = await client.query<Record<string, unknown>>(
        `UPDATE production.customer_onboarding_applications
         SET activation_status = $2,
             provisioning_run_id = COALESCE($3, provisioning_run_id),
             tenant_id = COALESCE($4, tenant_id),
             application_instance_id = COALESCE($5, application_instance_id),
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          applicationId,
          status,
          links?.provisioningRunId ?? null,
          links?.tenantId ?? null,
          links?.applicationInstanceId ?? null
        ]
      );
      if (!res.rows[0]) {
        throw new CustomerOnboardingError('ONBOARDING_NOT_FOUND', 'Onboarding application not found.', 404);
      }
      return mapApplicationRow(res.rows[0]);
    });
  }

  private async emitNotificationSafe(input: {
    eventType: Parameters<CustomerOnboardingCmagNotifier['notify']>[0]['eventType'];
    recipientEmail: string;
    recipientPhone?: string | null;
    payload: Record<string, unknown>;
  }): Promise<void> {
    if (!this.notifier) return;
    try {
      await this.notifier.notify({
        ...input,
        emailProvider: 'resend',
        smsWhatsappProvider: 'sendchamp'
      });
    } catch {
      // Messaging failures must NEVER falsify or block underlying onboarding/commercial state.
    }
  }
}
