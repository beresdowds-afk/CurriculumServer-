import { randomUUID } from 'node:crypto';
import type { DatabasePool } from '../db/postgres';
import { inTransaction } from '../db/postgres';
import { applyControlPlaneContextIfConfigured } from '../db/tenantContext';
import type { CommercialEntitlementRecord } from '../../packages/shared-types/src/fourUnitIntegration';
import type { CustomerOnboardingCmagNotifier } from './customerAuthAndOnboardingService';

export class CommercialEntitlementError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CommercialEntitlementError';
  }
}

export interface ServerPaymentVerifier {
  verifySettlement(input: {
    paymentReference: string;
    provider: 'paystack' | 'flutterwave' | 'bank_transfer';
    expectedAmountMinor: number;
    expectedCurrency: string;
  }): Promise<{
    verified: boolean;
    status: 'verified' | 'pending' | 'expired' | 'failed';
    settledAmountMinor?: number;
    currency?: string;
    providerTransactionId?: string;
    expiresAt?: string | null;
    failureReason?: string;
  }>;
}

function mapEntitlementRow(row: Record<string, unknown>): CommercialEntitlementRecord {
  return {
    id: String(row.id),
    onboardingApplicationId: String(row.onboarding_application_id),
    customerId: String(row.customer_id),
    iiapeProfileId: String(row.iiape_profile_id),
    iiapeProfileVersion: Number(row.iiape_profile_version),
    compositionHash: String(row.composition_hash),
    priceBookVersionCode: String(row.price_book_version_code),
    currency: String(row.currency || 'NGN'),
    billingPeriod: row.billing_period as CommercialEntitlementRecord['billingPeriod'],
    setupAmountMinor: Number(row.setup_amount_minor || 0),
    recurringAmountMinor: Number(row.recurring_amount_minor || 0),
    taxAmountMinor: Number(row.tax_amount_minor || 0),
    discountAmountMinor: Number(row.discount_amount_minor || 0),
    totalDueMinor: Number(row.total_due_minor || 0),
    proposal: (row.proposal_json && typeof row.proposal_json === 'object'
      ? row.proposal_json
      : {}) as Record<string, unknown>,
    agreementStatus: row.agreement_status as CommercialEntitlementRecord['agreementStatus'],
    agreementAcceptedBy: row.agreement_accepted_by ? String(row.agreement_accepted_by) : null,
    agreementAcceptedAt: row.agreement_accepted_at ? new Date(String(row.agreement_accepted_at)).toISOString() : null,
    paymentMode: row.payment_mode as CommercialEntitlementRecord['paymentMode'],
    invoiceReference: row.invoice_reference ? String(row.invoice_reference) : null,
    paymentReference: row.payment_reference ? String(row.payment_reference) : null,
    paymentProvider: row.payment_provider ? String(row.payment_provider) : null,
    settlementStatus: row.settlement_status as CommercialEntitlementRecord['settlementStatus'],
    settlementVerifiedAt: row.settlement_verified_at ? new Date(String(row.settlement_verified_at)).toISOString() : null,
    settlementExpiresAt: row.settlement_expires_at ? new Date(String(row.settlement_expires_at)).toISOString() : null,
    zeroPaymentAuthorizedBy: row.zero_payment_authorized_by ? String(row.zero_payment_authorized_by) : null,
    zeroPaymentReason: row.zero_payment_reason ? String(row.zero_payment_reason) : null,
    entitlementStatus: row.entitlement_status as CommercialEntitlementRecord['entitlementStatus'],
    boundProvisioningRunId: row.bound_provisioning_run_id ? String(row.bound_provisioning_run_id) : null,
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString()
  };
}

/**
 * Immutable Commercial Agreement, Server-Verified Payment & Entitlement Enforcement Service (Unit 2).
 *
 * Binds customer, institution/onboarding application, exact approved IIAPE profile ID + version,
 * canonical feature composition hash, commercial agreement acceptance, server-verified payment
 * (or explicitly authorized zero-payment arrangement), entitlement, and provisioning run.
 */
export class CommercialEntitlementService {
  private readonly notifier: CustomerOnboardingCmagNotifier | null;
  private readonly nowFn: () => number;

  constructor(
    private readonly pool: DatabasePool,
    options?: {
      notifier?: CustomerOnboardingCmagNotifier | null;
      nowFn?: () => number;
    }
  ) {
    this.notifier = options?.notifier ?? null;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  /**
   * Issues a transparent commercial proposal bound to an approved IIAPE profile version
   * using published Authoritative Price Book rates (never indicative/unapproved prices).
   */
  async createCommercialProposal(input: {
    onboardingApplicationId: string;
    customerId: string;
    iiapeProfileId: string;
    iiapeProfileVersion: number;
    priceBookVersionCode: string;
    priceBookPublished: boolean;
    currency: string;
    billingPeriod: 'monthly' | 'annual' | 'lease_to_own' | 'zero_payment';
    setupAmountMinor: number;
    recurringAmountMinor: number;
    taxAmountMinor: number;
    discountAmountMinor?: number;
    termsSummary: string;
  }): Promise<CommercialEntitlementRecord> {
    if (!input.priceBookPublished || !input.priceBookVersionCode?.trim()) {
      throw new CommercialEntitlementError(
        'UNAPPROVED_PRICE_BOOK',
        'Indicative or unapproved prices cannot be issued as a final commercial proposal. A published Authoritative Price Book version is required.',
        409
      );
    }

    const discount = Math.max(0, Math.round(input.discountAmountMinor ?? 0));
    const totalDueMinor = Math.max(
      0,
      Math.round(input.setupAmountMinor) + Math.round(input.recurringAmountMinor) + Math.round(input.taxAmountMinor) - discount
    );

    const record = await inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, input.customerId);

      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.customer_onboarding_applications WHERE id = $1 FOR UPDATE`,
        [input.onboardingApplicationId]
      );
      const app = appRes.rows[0];
      if (!app) {
        throw new CommercialEntitlementError('ONBOARDING_NOT_FOUND', 'Onboarding application not found.', 404);
      }
      if (String(app.customer_id) !== input.customerId) {
        throw new CommercialEntitlementError('CUSTOMER_MISMATCH', 'Application does not belong to this customer.', 403);
      }
      if (!['approved', 'approved_with_kyc_grace'].includes(String(app.verification_status))) {
        throw new CommercialEntitlementError(
          'INSTITUTIONAL_VERIFICATION_REQUIRED',
          'Institution must satisfy required verification gates before commercial proposal acceptance.',
          409
        );
      }

      const profRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.iiape_architecture_profiles WHERE id = $1 FOR UPDATE`,
        [input.iiapeProfileId]
      );
      const profile = profRes.rows[0];
      if (!profile) {
        throw new CommercialEntitlementError('IIAPE_PROFILE_NOT_FOUND', 'IIAPE architecture profile not found.', 404);
      }
      if (String(profile.customer_id) !== input.customerId) {
        throw new CommercialEntitlementError('CUSTOMER_MISMATCH', 'IIAPE profile belongs to a different customer.', 403);
      }
      if (String(profile.lifecycle_state) !== 'admin_approved') {
        throw new CommercialEntitlementError(
          'IIAPE_PROFILE_NOT_APPROVED',
          'Commercial proposal requires an admin_approved IIAPE architecture profile.',
          409
        );
      }
      if (Number(profile.current_version) !== input.iiapeProfileVersion) {
        throw new CommercialEntitlementError(
          'IIAPE_PROFILE_VERSION_MISMATCH',
          `Requested profile version v${input.iiapeProfileVersion} does not match current approved version v${profile.current_version}.`,
          409
        );
      }

      const invoiceRef = `INV-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 6).toUpperCase()}`;
      const proposalPayload = {
        institutionName: app.institution_name,
        iiapeProfileId: profile.id,
        iiapeProfileVersion: Number(profile.current_version),
        deploymentTarget: profile.deployment_target,
        databaseProvider: profile.database_provider,
        databaseIsolationModel: profile.database_isolation_model,
        compositionHash: profile.composition_hash,
        canonicalComposition: app.canonical_composition_json,
        priceBookVersionCode: input.priceBookVersionCode.trim(),
        currency: input.currency,
        billingPeriod: input.billingPeriod,
        setupAmountMinor: Math.round(input.setupAmountMinor),
        recurringAmountMinor: Math.round(input.recurringAmountMinor),
        taxAmountMinor: Math.round(input.taxAmountMinor),
        discountAmountMinor: discount,
        totalDueMinor,
        termsSummary: input.termsSummary
      };

      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO production.customer_commercial_entitlements (
           id, onboarding_application_id, customer_id, iiape_profile_id, iiape_profile_version,
           composition_hash, price_book_version_code, currency, billing_period,
           setup_amount_minor, recurring_amount_minor, tax_amount_minor, discount_amount_minor,
           total_due_minor, proposal_json, agreement_status, payment_mode, invoice_reference,
           settlement_status, entitlement_status
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9,
           $10, $11, $12, $13,
           $14, $15::jsonb, 'proposed', $16, $17,
           'unpaid', 'pending'
         )
         RETURNING *`,
        [
          randomUUID(),
          input.onboardingApplicationId,
          input.customerId,
          input.iiapeProfileId,
          Number(profile.current_version),
          String(profile.composition_hash),
          input.priceBookVersionCode.trim(),
          input.currency,
          input.billingPeriod,
          Math.round(input.setupAmountMinor),
          Math.round(input.recurringAmountMinor),
          Math.round(input.taxAmountMinor),
          discount,
          totalDueMinor,
          JSON.stringify(proposalPayload),
          input.billingPeriod === 'zero_payment' ? 'authorized_zero_payment' : 'provider_settlement',
          invoiceRef
        ]
      );

      const entitlement = mapEntitlementRow(inserted.rows[0]);
      await client.query(
        `UPDATE production.customer_onboarding_applications
         SET commercial_entitlement_id = $2, updated_at = now()
         WHERE id = $1`,
        [input.onboardingApplicationId, entitlement.id]
      );

      return { entitlement, officialEmail: String(app.official_email), officialPhone: app.official_phone ? String(app.official_phone) : null };
    });

    await this.emitNotificationSafe({
      eventType: 'commercial_proposal_issued',
      recipientEmail: record.officialEmail,
      recipientPhone: record.officialPhone,
      payload: {
        entitlementId: record.entitlement.id,
        invoiceReference: record.entitlement.invoiceReference,
        totalDueMinor: record.entitlement.totalDueMinor,
        currency: record.entitlement.currency
      }
    });

    return record.entitlement;
  }

  /**
   * Customer explicitly accepts the commercial agreement bound to the exact IIAPE profile version.
   */
  async acceptCommercialAgreement(
    entitlementId: string,
    customerId: string,
    acceptedByIdentity: string
  ): Promise<CommercialEntitlementRecord> {
    const result = await inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, customerId);
      const found = await client.query<Record<string, unknown>>(
        `SELECT e.*, a.official_email, a.official_phone
         FROM production.customer_commercial_entitlements e
         JOIN production.customer_onboarding_applications a ON a.id = e.onboarding_application_id
         WHERE e.id = $1
         FOR UPDATE OF e`,
        [entitlementId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new CommercialEntitlementError('ENTITLEMENT_NOT_FOUND', 'Commercial proposal not found.', 404);
      }
      if (String(row.customer_id) !== customerId) {
        throw new CommercialEntitlementError('CUSTOMER_MISMATCH', 'Commercial proposal belongs to another customer.', 403);
      }
      if (String(row.agreement_status) !== 'proposed') {
        throw new CommercialEntitlementError(
          'AGREEMENT_NOT_ACCEPTABLE',
          `Commercial proposal in state '${row.agreement_status}' cannot be accepted.`,
          409
        );
      }

      // Ensure IIAPE profile version has not been superseded since proposal issuance
      const prof = await client.query<{ current_version: number; lifecycle_state: string; composition_hash: string }>(
        `SELECT current_version, lifecycle_state, composition_hash
         FROM production.iiape_architecture_profiles
         WHERE id = $1`,
        [row.iiape_profile_id]
      );
      if (
        !prof.rows[0] ||
        prof.rows[0].lifecycle_state !== 'admin_approved' ||
        Number(prof.rows[0].current_version) !== Number(row.iiape_profile_version) ||
        String(prof.rows[0].composition_hash) !== String(row.composition_hash)
      ) {
        throw new CommercialEntitlementError(
          'PROFILE_SUPERSEDED',
          'Architecture profile or feature composition changed after proposal issuance; a fresh commercial proposal is required.',
          409
        );
      }

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.customer_commercial_entitlements
         SET agreement_status = 'accepted',
             agreement_accepted_by = $2,
             agreement_accepted_at = now(),
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [entitlementId, acceptedByIdentity]
      );
      return {
        entitlement: mapEntitlementRow(updated.rows[0]),
        officialEmail: String(row.official_email),
        officialPhone: row.official_phone ? String(row.official_phone) : null
      };
    });

    await this.emitNotificationSafe({
      eventType: 'agreement_accepted',
      recipientEmail: result.officialEmail,
      recipientPhone: result.officialPhone,
      payload: {
        entitlementId: result.entitlement.id,
        iiapeProfileVersion: result.entitlement.iiapeProfileVersion
      }
    });

    return result.entitlement;
  }

  /**
   * Server-side trusted payment verification (NEVER relies on a browser success message).
   */
  async verifyPaymentAndActivateEntitlement(
    input: {
      entitlementId: string;
      customerId: string;
      paymentReference: string;
      provider: 'paystack' | 'flutterwave' | 'bank_transfer';
    },
    verifier: ServerPaymentVerifier
  ): Promise<CommercialEntitlementRecord> {
    if (!input.paymentReference?.trim()) {
      throw new CommercialEntitlementError('PAYMENT_REFERENCE_REQUIRED', 'Payment reference is required.', 400);
    }

    const result = await inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, input.customerId);
      const found = await client.query<Record<string, unknown>>(
        `SELECT e.*, a.official_email, a.official_phone
         FROM production.customer_commercial_entitlements e
         JOIN production.customer_onboarding_applications a ON a.id = e.onboarding_application_id
         WHERE e.id = $1
         FOR UPDATE OF e`,
        [input.entitlementId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new CommercialEntitlementError('ENTITLEMENT_NOT_FOUND', 'Commercial entitlement not found.', 404);
      }
      if (String(row.customer_id) !== input.customerId) {
        throw new CommercialEntitlementError('CUSTOMER_MISMATCH', 'Commercial entitlement belongs to another customer.', 403);
      }
      if (String(row.agreement_status) !== 'accepted') {
        throw new CommercialEntitlementError(
          'AGREEMENT_NOT_ACCEPTED',
          'Commercial agreement must be explicitly accepted before payment verification.',
          409
        );
      }

      const verification = await verifier.verifySettlement({
        paymentReference: input.paymentReference.trim(),
        provider: input.provider,
        expectedAmountMinor: Number(row.total_due_minor || 0),
        expectedCurrency: String(row.currency || 'NGN')
      });

      if (
        !verification.verified ||
        verification.status !== 'verified' ||
        (verification.settledAmountMinor !== undefined &&
          verification.settledAmountMinor < Number(row.total_due_minor || 0)) ||
        (verification.currency && verification.currency !== String(row.currency))
      ) {
        await client.query(
          `UPDATE production.customer_commercial_entitlements
           SET payment_reference = $2,
               payment_provider = $3,
               settlement_status = $4,
               updated_at = now()
           WHERE id = $1`,
          [
            input.entitlementId,
            input.paymentReference.trim(),
            input.provider,
            verification.status === 'expired' ? 'expired' : 'failed'
          ]
        );
        throw new CommercialEntitlementError(
          verification.status === 'expired' ? 'PAYMENT_EXPIRED' : 'PAYMENT_VERIFICATION_FAILED',
          verification.failureReason || 'Server-side payment settlement verification failed.',
          402
        );
      }

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.customer_commercial_entitlements
         SET payment_reference = $2,
             payment_provider = $3,
             settlement_status = 'verified',
             settlement_verified_at = now(),
             settlement_expires_at = $4,
             entitlement_status = 'active',
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          input.entitlementId,
          input.paymentReference.trim(),
          input.provider,
          verification.expiresAt ? new Date(verification.expiresAt) : null
        ]
      );
      return {
        entitlement: mapEntitlementRow(updated.rows[0]),
        officialEmail: String(row.official_email),
        officialPhone: row.official_phone ? String(row.official_phone) : null
      };
    });

    await this.emitNotificationSafe({
      eventType: 'payment_confirmed',
      recipientEmail: result.officialEmail,
      recipientPhone: result.officialPhone,
      payload: {
        entitlementId: result.entitlement.id,
        paymentReference: result.entitlement.paymentReference
      }
    });

    return result.entitlement;
  }

  /**
   * Explicitly authorized zero-payment arrangement (recorded with platform admin identity & reason).
   */
  async authorizeZeroPaymentArrangement(input: {
    entitlementId: string;
    authorizedByPlatformAdmin: string;
    reason: string;
  }): Promise<CommercialEntitlementRecord> {
    if (!input.authorizedByPlatformAdmin?.trim() || !input.reason?.trim()) {
      throw new CommercialEntitlementError(
        'ZERO_PAYMENT_AUTHORIZATION_REQUIRED',
        'Platform administrator identity and documented reason are required for a zero-payment arrangement.',
        400
      );
    }

    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, input.authorizedByPlatformAdmin);
      const found = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.customer_commercial_entitlements WHERE id = $1 FOR UPDATE`,
        [input.entitlementId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new CommercialEntitlementError('ENTITLEMENT_NOT_FOUND', 'Commercial entitlement not found.', 404);
      }
      if (String(row.agreement_status) !== 'accepted') {
        throw new CommercialEntitlementError(
          'AGREEMENT_NOT_ACCEPTED',
          'Commercial agreement must be accepted before zero-payment authorization.',
          409
        );
      }

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.customer_commercial_entitlements
         SET payment_mode = 'authorized_zero_payment',
             settlement_status = 'zero_payment_authorized',
             settlement_verified_at = now(),
             zero_payment_authorized_by = $2,
             zero_payment_reason = $3,
             entitlement_status = 'active',
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [input.entitlementId, input.authorizedByPlatformAdmin.trim(), input.reason.trim()]
      );
      return mapEntitlementRow(updated.rows[0]);
    });
  }

  /**
   * Fail-closed pre-provisioning gate enforcing EVERY Unit 2.4 commercial invariant.
   */
  async assertProvisioningEntitlementValid(input: {
    entitlementId: string;
    customerId: string;
    onboardingApplicationId: string;
    iiapeProfileId: string;
    iiapeProfileVersion: number;
    compositionHash: string;
  }): Promise<CommercialEntitlementRecord> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, 'provisioning-entitlement-gate');
      const res = await client.query<Record<string, unknown>>(
        `SELECT e.*,
                a.verification_status,
                a.composition_hash AS app_composition_hash,
                p.current_version AS profile_current_version,
                p.lifecycle_state AS profile_lifecycle_state,
                p.composition_hash AS profile_composition_hash
         FROM production.customer_commercial_entitlements e
         JOIN production.customer_onboarding_applications a ON a.id = e.onboarding_application_id
         JOIN production.iiape_architecture_profiles p ON p.id = e.iiape_profile_id
         WHERE e.id = $1`,
        [input.entitlementId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new CommercialEntitlementError('ENTITLEMENT_NOT_FOUND', 'Commercial entitlement not found.', 404);
      }
      if (String(row.customer_id) !== input.customerId) {
        throw new CommercialEntitlementError('ENTITLEMENT_CUSTOMER_MISMATCH', 'Payment entitlement belongs to a different customer.', 403);
      }
      if (String(row.onboarding_application_id) !== input.onboardingApplicationId) {
        throw new CommercialEntitlementError('ENTITLEMENT_INSTITUTION_MISMATCH', 'Payment entitlement belongs to a different institution.', 403);
      }
      if (!['approved', 'approved_with_kyc_grace'].includes(String(row.verification_status))) {
        throw new CommercialEntitlementError('INSTITUTIONAL_VERIFICATION_REQUIRED', 'Institution has not passed required verification gates.', 403);
      }
      if (String(row.profile_lifecycle_state) !== 'admin_approved') {
        throw new CommercialEntitlementError('IIAPE_PROFILE_NOT_APPROVED', 'IIAPE profile has not received required approval.', 409);
      }
      if (
        String(row.iiape_profile_id) !== input.iiapeProfileId ||
        Number(row.iiape_profile_version) !== input.iiapeProfileVersion ||
        Number(row.profile_current_version) !== input.iiapeProfileVersion
      ) {
        throw new CommercialEntitlementError(
          'IIAPE_PROFILE_VERSION_MISMATCH',
          'Commercial entitlement does not match the approved IIAPE profile ID and version.',
          409
        );
      }
      if (
        String(row.composition_hash) !== input.compositionHash ||
        String(row.profile_composition_hash) !== input.compositionHash
      ) {
        throw new CommercialEntitlementError(
          'FEATURE_COMPOSITION_MISMATCH',
          'Feature composition has been modified and is not covered by the accepted commercial agreement.',
          409
        );
      }
      if (String(row.agreement_status) !== 'accepted') {
        throw new CommercialEntitlementError('AGREEMENT_NOT_ACCEPTED', 'Commercial agreement has not been accepted.', 409);
      }
      if (String(row.entitlement_status) !== 'active') {
        throw new CommercialEntitlementError('ENTITLEMENT_INACTIVE', 'Commercial entitlement is not active.', 402);
      }

      const validSettlement =
        row.settlement_status === 'verified' ||
        (row.settlement_status === 'zero_payment_authorized' && Boolean(row.zero_payment_authorized_by));

      if (!validSettlement) {
        throw new CommercialEntitlementError(
          row.settlement_status === 'expired' ? 'PAYMENT_EXPIRED' : 'PAYMENT_UNVERIFIED',
          'Verified payment settlement or explicitly authorized zero-payment arrangement is required before provisioning.',
          402
        );
      }

      if (row.settlement_expires_at && new Date(String(row.settlement_expires_at)).getTime() <= this.nowFn()) {
        throw new CommercialEntitlementError('PAYMENT_EXPIRED', 'Payment settlement authorization has expired.', 402);
      }

      return mapEntitlementRow(row);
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
      // Messaging failure must never falsify or block commercial state.
    }
  }
}
