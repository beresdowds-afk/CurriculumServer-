import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import test from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import type { TenantSecurityContext } from '../../src/services/tenantSecurityContext';
import { createVerifiedTenantPrincipal, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { CommercialPlatformEngine } from './commercialPlatformEngine';
import {
  BillingRemediationEngine,
  type PaymentProviderGateway
} from '../billing/billingRemediationEngine';
import {
  ProviderIntegrationError,
  type BillingPaymentProvider,
  type PaymentInitialization,
  type ProviderCheckout,
  type VerifiedProviderPayment,
  type VerifiedWebhook
} from '../billingPaymentsProviders';
import { CustomerAuthAndOnboardingService } from '../onboarding/customerAuthAndOnboardingService';
import { DurableIiapeService } from '../iiape/durableIiapeService';
import {
  CommercialEntitlementError,
  CommercialEntitlementService
} from '../onboarding/commercialEntitlementService';
import { createCustomerOnboardingRouter } from '../onboarding/customerOnboardingRoutes';
import {
  FeatureProvisioningOrchestrator,
  ProvisioningOrchestrationError
} from '../features/provisioningOrchestrator';
import { verifyCommercialAuthorization } from '../provisioning/commercialAuthorizationVerifier';
import { CfipreAiIntelligenceService } from '../cfipre/ail/cfipreAilService';
import { InMemoryCsIimeLedgerStore, sha256Hex } from '../csiime/ledgerRepository';
import { CsIimeAuthorizationGovernance } from '../csiime/authorizationGovernance';
import { CsIimeProviderAdapterRegistry } from '../csiime/providerAdapters';
import { CsIimeExecutionEngine } from '../csiime/executionEngine';
import type {
  CsIimePlanStepSpec,
  CsIimeProviderAdapter,
  CsIimeProviderAdapterContext,
  CsIimeProviderOperationResult,
  CsIimeProviderRollbackResult,
  CsIimeVerificationEvidence
} from '../../packages/shared-types/src/csiime';
import type { PiamVerificationAdapter, PiamVerificationRequest, PiamVerificationResult } from '../piamVerificationAdapter';

process.env.CONTROL_PLANE_SECRET =
  process.env.CONTROL_PLANE_SECRET || 'e2e-commercial-billing-test-secret-key-2026-32bytes!';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const SCHOOL_ID = '22222222-2222-4222-8222-222222222222';
const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const PLATFORM_ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const TEST_WEBHOOK_SECRET = 'sandbox-only-hmac-webhook-secret-key-2026';

function makePlatformAdminPrincipal(userId = PLATFORM_ADMIN_ID): VerifiedTenantPrincipal {
  const now = Math.floor(Date.now() / 1000);
  const context: TenantSecurityContext = {
    tenantId: TENANT_ID,
    appId: `CF-${TENANT_ID}`,
    schoolName: 'Curriculum Server Platform',
    subscriptionTier: 'enterprise',
    status: 'ACTIVE',
    databaseName: `db_${TENANT_ID.replace(/-/g, '_')}`,
    storageNamespace: `/storage/tenants/${TENANT_ID}`,
    issuer: 'CurriculumServer-ControlPlane',
    audience: TENANT_ID,
    role: 'super_admin',
    email: 'platform-admin@curriculumserver.com.ng',
    userId,
    sessionId: randomUUID(),
    applicationInstanceId: INSTANCE_ID,
    issuedAt: now,
    expiresAt: now + 3600,
    tokenSignature: 'a'.repeat(64),
    permissions: ['read', 'write', 'admin']
  };
  return createVerifiedTenantPrincipal({ valid: true, context });
}

class DeterministicSandboxPaymentGateway implements PaymentProviderGateway {
  public failInitWith: 'PROVIDER_UNAVAILABLE' | 'PROVIDER_REJECTED' | null = null;
  public verifyMode: 'settled' | 'pending' | 'failed' | 'outage' | 'underpaid' | 'wrong_currency' = 'settled';
  public verifiedReferences = new Map<string, { amountMinor: number; currency: string; providerTransactionId: string }>();
  public initCalls = 0;
  public verifyCalls = 0;
  public refundCalls = 0;

  async initializePayment(
    provider: BillingPaymentProvider,
    input: PaymentInitialization
  ): Promise<ProviderCheckout> {
    this.initCalls += 1;
    if (this.failInitWith === 'PROVIDER_UNAVAILABLE') {
      throw new ProviderIntegrationError('Sandbox PSP initialize outage', 'PROVIDER_UNAVAILABLE');
    }
    if (this.failInitWith === 'PROVIDER_REJECTED') {
      throw new ProviderIntegrationError('Sandbox PSP rejected checkout initialization', 'PROVIDER_REJECTED');
    }
    const providerTransactionId = `sbx_${provider}_tx_${input.reference}`;
    this.verifiedReferences.set(input.reference, {
      amountMinor: input.amountMinor,
      currency: input.currency,
      providerTransactionId
    });
    return {
      authorizationUrl: `https://checkout.sandbox.${provider}.example/pay/${encodeURIComponent(input.reference)}`,
      providerTransactionId
    };
  }

  async verifyPayment(
    provider: BillingPaymentProvider,
    reference: string,
    amountExpectedMinor: number,
    providerTransactionId?: string
  ): Promise<VerifiedProviderPayment> {
    this.verifyCalls += 1;
    if (this.verifyMode === 'outage') {
      throw new ProviderIntegrationError('PSP verify API timed out (503)', 'PROVIDER_UNAVAILABLE');
    }
    const recorded = this.verifiedReferences.get(reference);
    const txId = providerTransactionId || recorded?.providerTransactionId || `sbx_${provider}_tx_${reference}`;
    const currency = this.verifyMode === 'wrong_currency' ? 'USD' : (recorded?.currency || 'NGN');
    const amountMinor =
      this.verifyMode === 'underpaid'
        ? Math.max(0, Math.floor((recorded?.amountMinor ?? amountExpectedMinor) / 2))
        : (recorded?.amountMinor ?? amountExpectedMinor);
    const status =
      this.verifyMode === 'pending'
        ? 'pending'
        : this.verifyMode === 'failed'
          ? 'failed'
          : 'settled';
    return {
      reference,
      providerTransactionId: txId,
      amountMinor,
      currency,
      status,
      providerStatus: status === 'settled' ? 'success' : status,
      settlementId: `sbx_settle_${reference}`
    };
  }

  verifyWebhookSignature(
    provider: BillingPaymentProvider,
    rawBody: Buffer,
    headers: IncomingHttpHeaders
  ): boolean {
    if (provider === 'paystack') {
      const sig = String(headers['x-paystack-signature'] || '');
      const expected = createHmac('sha512', TEST_WEBHOOK_SECRET).update(rawBody).digest('hex');
      return sig.length > 0 && sig === expected;
    }
    if (provider === 'flutterwave') {
      const sig = String(headers['verif-hash'] || '');
      return sig.length > 0 && sig === TEST_WEBHOOK_SECRET;
    }
    return false;
  }

  normalizeWebhook(provider: BillingPaymentProvider, payload: unknown): VerifiedWebhook {
    const body = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const data = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>;
    const ref = String(data.reference || data.tx_ref || '');
    const statusRaw = String(data.status || body.event || '').toLowerCase();
    const status: VerifiedWebhook['status'] =
      statusRaw.includes('success') || statusRaw === 'settled' || statusRaw === 'successful'
        ? 'settled'
        : statusRaw.includes('fail')
          ? 'failed'
          : 'pending';
    return {
      eventId: String(body.id || data.id || `evt_${provider}_${ref}`),
      reference: ref,
      providerTransactionId: String(data.id || `sbx_${provider}_tx_${ref}`),
      amountMinor: Number(data.amount || 0),
      currency: String(data.currency || 'NGN').toUpperCase(),
      status,
      providerStatus: statusRaw || status,
      settlementId: `sbx_wh_settle_${ref}`
    };
  }

  async refundPayment(
    provider: BillingPaymentProvider,
    providerTransactionId: string,
    amountMinor: number,
    currency: string,
    _reason?: string
  ) {
    this.refundCalls += 1;
    return {
      providerRefundId: `sbx_ref_${provider}_${randomUUID().slice(0, 8)}`,
      providerRefundStatus: 'processed' as const,
      amountMinor,
      currency
    };
  }

  evaluateReadiness() {
    return {
      ready: false,
      environmentMode: 'sandbox' as const,
      liveFlagEnabled: false,
      sandboxEnabled: true,
      checks: {
        liveFlagEnabled: false,
        productionEnvironment: false,
        productionActivationConfirmed: false,
        providerCredentialsVerified: false,
        providerConnectivityVerified: false,
        webhookConfigured: false,
        callbackAndRefundVerified: false,
        reconciliationVerified: false
      },
      configuredLiveProviders: [],
      missingPrerequisites: ['BILLING_PAYMENTS_LIVE_ENABLED=false'],
      summary: 'Sandbox test gateway; live PSP payments remain disabled.'
    };
  }
}

class E2EInMemoryDb {
  customers: Record<string, unknown>[] = [];
  onboardingApps: Record<string, unknown>[] = [];
  iiapeProfiles: Record<string, unknown>[] = [];
  iiapeVersions: Record<string, unknown>[] = [];
  entitlements: Record<string, unknown>[] = [];
  provisioningRuns: Record<string, unknown>[] = [];
  auditEvents: Record<string, unknown>[] = [];

  createPool(): DatabasePool {
    const query = async <T extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> => {
      const sql = text.replace(/\s+/g, ' ').trim();

      if (/^(?:BEGIN|COMMIT|ROLLBACK|SELECT set_config|SET LOCAL)/i.test(sql)) {
        return { rows: [] as T[], rowCount: 0 };
      }

      // --- central_customer_identities ---
      if (
        sql.includes('FROM production.central_customer_identities WHERE email = $1') ||
        sql.includes('FROM production.central_customer_identities WHERE lower(email) = lower($1)')
      ) {
        const target = String(params[0] || '').toLowerCase();
        const rows = this.customers.filter(c => String(c.email || '').toLowerCase() === target);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('INSERT INTO production.central_customer_identities')) {
        const now = new Date().toISOString();
        const row = {
          id: params[0],
          email: params[1],
          full_name: params[2],
          phone: params[3],
          organization_role: params[4],
          auth_provider: 'password',
          google_sub: null,
          password_hash: params[5],
          email_verified: false,
          status: 'active',
          last_login_at: now,
          created_at: now,
          updated_at: now
        };
        this.customers.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.central_customer_identities')) {
        const row = this.customers.find(c => c.id === params[0]);
        if (row) {
          row.last_login_at = new Date().toISOString();
          return { rows: [row as unknown as T], rowCount: 1 };
        }
        return { rows: [] as T[], rowCount: 0 };
      }

      // --- customer_onboarding_applications ---
      if (sql.includes('INSERT INTO production.customer_onboarding_applications')) {
        const now = new Date().toISOString();
        const row = {
          id: params[0],
          customer_id: params[1],
          tenant_id: null,
          application_instance_id: null,
          institution_name: params[2],
          institution_slug: params[3],
          school_type: params[4],
          country: params[5],
          state_province: params[6],
          city: params[7],
          official_email: params[8],
          official_phone: params[9],
          representative_name: params[10],
          representative_email: params[11],
          representative_role: params[12],
          application_family: params[13],
          selected_suites: Array.isArray(params[14]) ? params[14] : [],
          selected_features: Array.isArray(params[15]) ? params[15] : [],
          selected_child_capabilities: Array.isArray(params[16]) ? params[16] : [],
          canonical_composition_json: JSON.parse(String(params[17])),
          composition_hash: params[18],
          architecture_preferences_json: JSON.parse(String(params[19])),
          verification_case_id: null,
          verification_status: 'not_started',
          representative_kyc_grace_until: null,
          iiape_profile_id: null,
          iiape_profile_version: null,
          commercial_entitlement_id: null,
          provisioning_run_id: null,
          activation_status: 'pending_verification',
          current_step: params[20],
          draft_payload_json: JSON.parse(String(params[21])),
          created_at: now,
          updated_at: now
        };
        this.onboardingApps.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_onboarding_applications') && sql.includes('verification_case_id = $2')) {
        const row = this.onboardingApps.find(a => a.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.verification_case_id = params[1];
        row.verification_status = params[2];
        row.representative_kyc_grace_until = params[3];
        row.updated_at = new Date().toISOString();
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_onboarding_applications') && sql.includes('activation_status = CASE')) {
        const row = this.onboardingApps.find(a => a.id === params[0]);
        if (row && row.activation_status === 'registration_received') {
          row.activation_status = 'configuration_approved';
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.customer_onboarding_applications') && sql.includes('activation_status = $2')) {
        const row = this.onboardingApps.find(a => a.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.activation_status = params[1];
        if (params[2]) row.provisioning_run_id = params[2];
        if (params[3]) row.tenant_id = params[3];
        if (params[4]) row.application_instance_id = params[4];
        row.updated_at = new Date().toISOString();
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_onboarding_applications') && sql.includes('iiape_profile_id = $2')) {
        const row = this.onboardingApps.find(a => a.id === params[0]);
        if (row) {
          row.iiape_profile_id = params[1];
          if (params[2] !== undefined) row.iiape_profile_version = params[2];
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.customer_onboarding_applications') && sql.includes('commercial_entitlement_id = $2')) {
        const row = this.onboardingApps.find(a => a.id === params[0]);
        if (row) row.commercial_entitlement_id = params[1];
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.customer_onboarding_applications') && sql.includes('iiape_profile_version = $2')) {
        const row = this.onboardingApps.find(a => a.id === params[0]);
        if (row) {
          row.iiape_profile_version = params[1];
          row.composition_hash = params[2];
          row.canonical_composition_json = JSON.parse(String(params[3]));
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('FROM production.customer_onboarding_applications WHERE id = $1 AND customer_id = $2')) {
        const rows = this.onboardingApps.filter(a => a.id === params[0] && a.customer_id === params[1]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('FROM production.customer_onboarding_applications WHERE id = $1')) {
        const rows = this.onboardingApps.filter(a => a.id === params[0]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('FROM production.customer_onboarding_applications WHERE customer_id = $1')) {
        const rows = this.onboardingApps.filter(a => a.customer_id === params[0]);
        return { rows: rows as T[], rowCount: rows.length };
      }

      // --- iiape_architecture_profiles & versions ---
      if (sql.includes('INSERT INTO production.iiape_architecture_profiles')) {
        const now = new Date().toISOString();
        const row = {
          id: params[0],
          onboarding_application_id: params[1],
          tenant_id: null,
          customer_id: params[2],
          institution_name: params[3],
          instance_type: params[4],
          application_family: params[5],
          current_version: 1,
          lifecycle_state: 'system_recommended',
          deployment_target: params[6],
          database_provider: params[7],
          database_isolation_model: params[8],
          connection_budget: params[9],
          composition_hash: params[10],
          profile_snapshot_json: JSON.parse(String(params[11])),
          approved_by: null,
          approved_at: null,
          provisioned_at: null,
          created_at: now,
          updated_at: now
        };
        this.iiapeProfiles.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO production.iiape_profile_versions')) {
        const row = { id: randomUUID(), profile_id: params[0], created_at: new Date().toISOString() };
        this.iiapeVersions.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('FROM production.iiape_architecture_profiles WHERE id = $1')) {
        const rows = this.iiapeProfiles.filter(p => p.id === params[0]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('UPDATE production.iiape_architecture_profiles') && sql.includes("lifecycle_state = 'customer_requested'")) {
        const row = this.iiapeProfiles.find(p => p.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.lifecycle_state = 'customer_requested';
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.iiape_architecture_profiles') && sql.includes("lifecycle_state = 'admin_approved'")) {
        const row = this.iiapeProfiles.find(p => p.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.lifecycle_state = 'admin_approved';
        row.approved_by = params[1];
        row.approved_at = new Date().toISOString();
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.iiape_architecture_profiles') && sql.includes("lifecycle_state = 'provisioned'")) {
        const row = this.iiapeProfiles.find(p => p.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.lifecycle_state = 'provisioned';
        row.tenant_id = params[1] ?? row.tenant_id;
        row.provisioned_at = new Date().toISOString();
        return { rows: [row as unknown as T], rowCount: 1 };
      }

      // --- customer_commercial_entitlements ---
      if (sql.includes('INSERT INTO production.customer_commercial_entitlements')) {
        const now = new Date().toISOString();
        const row = {
          id: params[0],
          onboarding_application_id: params[1],
          customer_id: params[2],
          tenant_id: null,
          iiape_profile_id: params[3],
          iiape_profile_version: params[4],
          composition_hash: params[5],
          price_book_version_code: params[6],
          currency: params[7],
          billing_period: params[8],
          setup_amount_minor: params[9],
          recurring_amount_minor: params[10],
          tax_amount_minor: params[11],
          discount_amount_minor: params[12],
          total_due_minor: params[13],
          proposal_json: JSON.parse(String(params[14])),
          agreement_status: 'proposed',
          agreement_accepted_at: null,
          agreement_accepted_by: null,
          payment_mode: params[15],
          invoice_reference: params[16],
          settlement_status: 'unpaid',
          payment_provider: null,
          payment_reference: null,
          settlement_verified_at: null,
          settlement_expires_at: null,
          zero_payment_authorized_by: null,
          zero_payment_reason: null,
          entitlement_status: 'pending',
          bound_provisioning_run_id: null,
          created_at: now,
          updated_at: now
        };
        this.entitlements.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('FROM production.customer_commercial_entitlements') && sql.includes('WHERE payment_reference = $1 AND id <> $2')) {
        const rows = this.entitlements.filter(e => e.payment_reference === params[0] && e.id !== params[1]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('FROM production.customer_commercial_entitlements e JOIN production.customer_onboarding_applications a') && sql.includes('JOIN production.iiape_architecture_profiles p')) {
        const e = this.entitlements.find(x => x.id === params[0]);
        if (!e) return { rows: [] as T[], rowCount: 0 };
        const a = this.onboardingApps.find(x => x.id === e.onboarding_application_id);
        const p = this.iiapeProfiles.find(x => x.id === e.iiape_profile_id);
        return {
          rows: [
            {
              ...e,
              verification_status: a?.verification_status ?? 'not_started',
              app_composition_hash: a?.composition_hash ?? null,
              profile_current_version: p?.current_version ?? 1,
              profile_lifecycle_state: p?.lifecycle_state ?? 'draft',
              profile_composition_hash: p?.composition_hash ?? null
            } as unknown as T
          ],
          rowCount: 1
        };
      }
      if (sql.includes('FROM production.customer_commercial_entitlements e JOIN production.customer_onboarding_applications a')) {
        const e = this.entitlements.find(x => x.id === params[0]);
        if (!e) return { rows: [] as T[], rowCount: 0 };
        const a = this.onboardingApps.find(x => x.id === e.onboarding_application_id);
        return {
          rows: [
            {
              ...e,
              official_email: a?.official_email ?? '',
              official_phone: a?.official_phone ?? null,
              tenant_id: a?.tenant_id ?? null,
              institution_name: a?.institution_name ?? ''
            } as unknown as T
          ],
          rowCount: 1
        };
      }
      if (sql.includes('FROM production.customer_commercial_entitlements WHERE id = $1')) {
        const rows = this.entitlements.filter(e => e.id === params[0]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes("agreement_status = 'superseded'")) {
        this.entitlements
          .filter(e =>
            sql.includes('onboarding_application_id = $1')
              ? e.onboarding_application_id === params[0] && e.agreement_status === 'proposed'
              : e.iiape_profile_id === params[0] && Number(e.iiape_profile_version) < Number(params[1])
          )
          .forEach(e => {
            e.agreement_status = 'superseded';
            e.entitlement_status = 'superseded';
          });
        return { rows: [] as T[], rowCount: 0 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes("agreement_status = 'accepted'")) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.agreement_status = 'accepted';
        row.agreement_accepted_by = params[1];
        row.agreement_accepted_at = new Date().toISOString();
        if (params[2]) row.invoice_reference = params[2];
        if (params[3]) row.proposal_json = JSON.parse(String(params[3]));
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes('invoice_reference = $2')) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.invoice_reference = params[1];
        row.payment_reference = params[2];
        row.payment_provider = params[3];
        row.settlement_status = 'pending';
        if (params[4]) row.proposal_json = JSON.parse(String(params[4]));
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes("settlement_status = 'verified'")) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.payment_reference = params[1];
        row.payment_provider = params[2];
        row.settlement_status = 'verified';
        row.settlement_verified_at = new Date().toISOString();
        row.settlement_expires_at = params[3] ? new Date(String(params[3])).toISOString() : null;
        row.entitlement_status = 'active';
        if (params[4]) row.proposal_json = JSON.parse(String(params[4]));
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes("settlement_status = 'pending'")) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (row) {
          row.payment_reference = params[1];
          row.payment_provider = params[2];
          row.settlement_status = 'pending';
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes('settlement_status = $4')) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (row) {
          row.payment_reference = params[1];
          row.payment_provider = params[2];
          row.settlement_status = params[3];
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes("settlement_status = 'failed'")) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (row && row.settlement_status !== 'verified') {
          row.settlement_status = 'failed';
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes("WHEN $2 THEN 'refunded'")) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        if (params[1] === true) {
          row.settlement_status = 'refunded';
          row.entitlement_status = 'revoked';
        }
        if (params[2]) row.proposal_json = JSON.parse(String(params[2]));
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes("settlement_status = 'zero_payment_authorized'")) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.payment_mode = 'authorized_zero_payment';
        row.settlement_status = 'zero_payment_authorized';
        row.settlement_verified_at = new Date().toISOString();
        row.zero_payment_authorized_by = params[1];
        row.zero_payment_reason = params[2];
        if (params[3]) row.settlement_expires_at = new Date(String(params[3])).toISOString();
        row.entitlement_status = 'active';
        if (params[4]) row.proposal_json = JSON.parse(String(params[4]));
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes('entitlement_status = $2')) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.entitlement_status = params[1];
        if (params[2]) row.proposal_json = JSON.parse(String(params[2]));
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes('bound_provisioning_run_id = NULL')) {
        const row = this.entitlements.find(e => e.id === params[0] && e.bound_provisioning_run_id === params[1]);
        if (row) row.bound_provisioning_run_id = null;
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes('bound_provisioning_run_id = $2')) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.bound_provisioning_run_id = params[1];
        return { rows: [row as unknown as T], rowCount: 1 };
      }

      // --- feature_provisioning_runs ---
      if (sql.includes('FROM production.feature_provisioning_runs WHERE tenant_id = $1 AND idempotency_key = $2')) {
        const rows = this.provisioningRuns.filter(r => r.tenant_id === params[0] && r.idempotency_key === params[1]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('INSERT INTO production.feature_provisioning_runs')) {
        const existing = this.provisioningRuns.find(r => r.tenant_id === params[0] && r.idempotency_key === params[4]);
        if (existing) {
          existing.lifecycle_state = params[6];
          existing.failure_reason = params[9];
          existing.verification_checks_json = JSON.parse(String(params[18]));
          existing.retry_count = (Number(existing.retry_count) || 0) + 1;
          return { rows: [existing as T], rowCount: 1 };
        }
        const row = {
          tenant_id: params[0],
          id: params[1],
          application_instance_id: params[2],
          school_id: params[3],
          idempotency_key: params[4],
          requested_features: params[5],
          lifecycle_state: params[6],
          requires_human_approval: params[7],
          approval_status: params[8],
          failure_reason: params[9],
          onboarding_application_id: params[10],
          iiape_profile_id: params[11],
          iiape_profile_version: params[12],
          commercial_entitlement_id: params[13],
          csiime_plan_id: params[14],
          csiime_execution_id: params[15],
          target_database_provider: params[16],
          composition_hash: params[17],
          verification_checks_json: JSON.parse(String(params[18])),
          retry_count: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        this.provisioningRuns.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.feature_provisioning_runs') && sql.includes('lifecycle_state = $2')) {
        const row = this.provisioningRuns.find(r => r.id === params[0]);
        if (row) {
          row.lifecycle_state = params[1];
          row.failure_reason = params[2];
          row.csiime_plan_id = params[3] ?? row.csiime_plan_id;
          row.csiime_execution_id = params[4] ?? row.csiime_execution_id;
          row.verification_checks_json = JSON.parse(String(params[5]));
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }

      if (sql.includes('INSERT INTO production.platform_audit_events')) {
        this.auditEvents.push({ sql, params });
        return { rows: [] as T[], rowCount: 1 };
      }

      return { rows: [] as T[], rowCount: 0 };
    };

    const typedQuery = query as DatabaseClient['query'];
    const client: DatabaseClient = {
      query: typedQuery,
      release: () => undefined
    };

    const pool: DatabasePool = {
      query: typedQuery,
      connect: async () => client,
      end: async () => undefined,
      on: () => pool
    };
    return pool;
  }
}

async function buildTestCsIimeEngine(failFlag: { failStep: boolean }) {
  const ledger = new InMemoryCsIimeLedgerStore();
  const piamAdapter: PiamVerificationAdapter = {
    async verifyAndConsume(req: PiamVerificationRequest): Promise<PiamVerificationResult> {
      return {
        status: 'verified',
        verifier: 'test-piam',
        approvalId: req.approvalId,
        contractHash: req.contractHash,
        tenantId: req.contract.tenantId,
        applicationInstanceId: req.contract.applicationInstanceId,
        operation: req.operation,
        targetProjectId: req.contract.customerProjectId ?? null,
        approverIdentity: 'security-officer@curriculumserver.com.ng',
        authenticationAssurance: 'mfa_verified',
        requesterApproverSeparated: true,
        consumed: true,
        evidenceReference: `piam://approvals/${req.approvalId}`,
        evidenceHash: sha256Hex({ approvalId: req.approvalId, contractHash: req.contractHash })
      };
    }
  };
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter });
  await governance.registerProjectAuthorization({
    projectId: 'curious-subject-477114-e4',
    projectNumber: '797788066041',
    ownershipScope: 'platform',
    approvedOperations: ['configure', 'create', 'update', 'verify'],
    approvedResourceTypes: ['cloud_run_service', 'cloud_sql_instance', 'storage_bucket'],
    billingConstraint: 'platform-budget-cap',
    approvedBy: 'platform-admin@curriculumserver.com.ng',
    expiresAt: new Date(Date.now() + 86_400_000 * 30).toISOString()
  });

  const gcpAdapter: CsIimeProviderAdapter = {
    providerId: 'gcp',
    adapterVersion: '1.0.0-e2e-commercial-test',
    supportedResourceTypes: ['cloud_run_service', 'cloud_sql_instance', 'storage_bucket'] as const,
    async discover() {
      return [];
    },
    async validate() {
      return { valid: true, errors: [] };
    },
    async plan(step: CsIimePlanStepSpec) {
      return {
        action: 'create' as const,
        summary: `Plan ${step.stepKey}`,
        expectedConfigHash: sha256Hex(step.expectedConfiguration),
        rollbackSupported: step.rollbackSupported
      };
    },
    async execute(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext): Promise<CsIimeProviderOperationResult> {
      if (failFlag.failStep) {
        return {
          status: 'FAILED',
          providerOperationId: null,
          providerResourceId: null,
          outputReference: null,
          retryable: false,
          errorCode: 'GCP_TEST_FAILURE',
          errorMessage: 'Simulated GCP adapter error',
          metadata: {}
        };
      }
      return {
        status: 'PROVIDER_ACCEPTED',
        providerOperationId: `op-${context.executionId}-${step.stepKey}`,
        providerResourceId: step.resourceIdentifier,
        outputReference: `gcp://${context.projectId}/${step.resourceType}/${step.resourceIdentifier}`,
        retryable: false,
        metadata: { verifiedTarget: true }
      };
    },
    async verify(step: CsIimePlanStepSpec): Promise<CsIimeVerificationEvidence> {
      const verifiedAt = new Date().toISOString();
      const ok = !failFlag.failStep;
      return {
        verified: ok,
        verifier: '1.0.0-e2e-commercial-test',
        verifiedAt,
        resourceIdentifier: step.resourceIdentifier,
        providerResourceId: ok ? step.resourceIdentifier : null,
        verificationLevel: ok ? 'independently_verified' : 'provider_observed',
        checks: [
          {
            check: 'independent_runtime_check',
            passed: ok,
            detail: ok ? `Verified ${step.resourceIdentifier}` : `Failed ${step.resourceIdentifier}`
          }
        ],
        observedConfigHash: ok ? sha256Hex(step.expectedConfiguration) : null,
        evidenceHash: sha256Hex({ stepKey: step.stepKey, ok, verifiedAt })
      };
    },
    async reconcile(step: CsIimePlanStepSpec) {
      const verifiedAt = new Date().toISOString();
      return {
        outcome: 'succeeded' as const,
        observedResource: null,
        verification: {
          verified: true,
          verifier: '1.0.0-e2e-commercial-test',
          verifiedAt,
          resourceIdentifier: step.resourceIdentifier,
          providerResourceId: step.resourceIdentifier,
          verificationLevel: 'independently_verified' as const,
          checks: [{ check: 'reconcile_probe', passed: true, detail: 'Verified live state.' }],
          observedConfigHash: sha256Hex(step.expectedConfiguration),
          evidenceHash: sha256Hex({ reconcile: true, verifiedAt })
        },
        detail: 'Reconciled'
      };
    },
    async rollback(step: CsIimePlanStepSpec): Promise<CsIimeProviderRollbackResult> {
      return {
        supported: true,
        rolledBack: true,
        providerOperationId: `rb-${step.resourceIdentifier}`,
        status: 'ROLLED_BACK',
        detail: 'Rolled back.',
        forwardRecoveryProcedure: 'Re-run idempotent deployment.'
      };
    },
    async getOperationStatus(input: { providerOperationId: string }) {
      return { providerOperationId: input.providerOperationId, state: 'DONE' as const };
    }
  };

  return new CsIimeExecutionEngine(ledger, governance, new CsIimeProviderAdapterRegistry([gcpAdapter]));
}

function makeStandardProvisioningCallbacks() {
  return {
    verifyCfipreReadiness: async () => ({ ready: true }),
    provisionDatabaseResource: async (spec: { databaseProvider: string }) => ({
      provisioned: true,
      provider: spec.databaseProvider
    }),
    runPostgresMigrations: async () => ({ migrated: true, highestVersion: 89 }),
    verifyTenantIsolation: async () => ({ isolated: true }),
    verifyCentralStorage: async () => ({ ready: true }),
    verifyCustomDomain: async () => ({ status: 'verified' as const }),
    allocateCsTameQuotas: async (spec: {
      platformId: string;
      tenantId: string;
      applicationInstanceId: string;
      serviceId: string;
      capabilityId: string;
    }) => ({
      allocated: true,
      enforcementKey: `${spec.platformId}:${spec.tenantId}:${spec.applicationInstanceId}:${spec.serviceId}:${spec.capabilityId}`
    }),
    verifySiratAndHealth: async () => ({
      healthy: true,
      siratReady: true,
      adminInvitationAccepted: true
    }),
    sendCmagNotification: async () => undefined
  };
}

async function createHarness(options?: { nowMs?: () => number; publishPriceBook?: boolean }) {
  const db = new E2EInMemoryDb();
  const pool = db.createPool();
  const gateway = new DeterministicSandboxPaymentGateway();
  const commercialEngine = new CommercialPlatformEngine({ persistencePath: null });
  const billingEngine = new BillingRemediationEngine({ persistencePath: null, gateway });
  const onboardingService = new CustomerAuthAndOnboardingService(pool);
  const iiapeService = new DurableIiapeService(pool);
  const entitlementService = new CommercialEntitlementService(pool, {
    priceBookAuthority: commercialEngine,
    billingEngine,
    nowFn: options?.nowMs
  });

  const csiimeFailFlag = { failStep: false };
  const csiimeEngine = await buildTestCsIimeEngine(csiimeFailFlag);
  const orchestrator = new FeatureProvisioningOrchestrator(pool, { NODE_ENV: 'staging' }, {
    csiimeEngine
  });

  if (options?.publishPriceBook !== false) {
    const initialDraft = commercialEngine.getActivePriceBook();
    if (initialDraft.status === 'draft') {
      commercialEngine.submitPriceBookVersion(initialDraft.id, {
        id: 'usr_maker_ops',
        email: 'ops.maker@curriculumserver.ng',
        reason: 'Submit draft for Finance review'
      });
      commercialEngine.approvePriceBookVersion(initialDraft.id, {
        id: 'usr_finance_controller',
        email: 'finance.controller@curriculumserver.ng',
        role: 'finance_controller',
        reason: 'Finance verified NGN tariffs and VAT policy'
      });
      commercialEngine.publishPriceBookVersion(initialDraft.id, {
        id: 'usr_finance_controller',
        email: 'finance.controller@curriculumserver.ng',
        role: 'finance_controller',
        reason: 'Publish approved price book live'
      });
    }
  }

  const publicCatalog = commercialEngine.getPublicCommercialCatalog();
  const activePlan = publicCatalog.publicPlans.find(p => !p.isCustomQuote && (p.pricing.yearlyNgn ?? 0) > 0);
  const activePlanId = activePlan?.planId || 'pro';

  async function seedVerifiedApplicationAndApprovedIiape(email = 'bursar@greenfield.edu.ng', dedicated = false) {
    const registered = await onboardingService.registerCustomerAccount({
      email,
      password: 'StrongPassword!2026',
      fullName: 'Amina Yusuf',
      phone: '+2348091234567',
      organizationRole: 'Proprietor'
    });
    const app = await onboardingService.saveOnboardingApplication(registered.customer.id, {
      institutionName: dedicated ? 'Meridian Dedicated College' : 'Greenfield International Academy',
      schoolType: 'secondary',
      country: 'Nigeria',
      stateProvince: 'Lagos',
      city: 'Ikeja',
      officialEmail: email,
      officialPhone: '+2348091234567',
      representativeName: 'Amina Yusuf',
      representativeEmail: email,
      representativeRole: 'Proprietor',
      selectedSuites: ['administration', 'accounts_billing'],
      currentStep: 3,
      draftPayload: { dedicated }
    });
    const verifiedApp = await onboardingService.recordInstitutionalVerificationOutcome({
      applicationId: app.id,
      verificationCaseId: randomUUID(),
      institutionApproved: true,
      representativeKycCompleted: true,
      actorIdentity: PLATFORM_ADMIN_ID
    });
    const evaluated = await iiapeService.evaluateAndCreateProfile({
      onboardingApplicationId: app.id,
      customerId: registered.customer.id,
      customerName: verifiedApp.institutionName,
      instanceType: 'full_school_management',
      applicationFamily: 'app_curriculum_flow',
      selectedSuites: ['administration', 'accounts_billing'],
      expectedStudents: dedicated ? 4500 : 850,
      expectedFaculty: dedicated ? 260 : 55,
      expectedConcurrentUsers: dedicated ? 1200 : 120,
      dataVolumeGb: dedicated ? 300 : 25,
      availabilitySla: dedicated ? '99.9' : '99.5',
      requiresDedicatedDatabase: dedicated,
      requiresCustomDomain: dedicated,
      securityTier: dedicated ? 'strict' : 'standard',
      budgetPreference: 'balanced',
      actorIdentity: registered.customer.email
    });
    await iiapeService.markCustomerRequested(evaluated.profile.id, registered.customer.id);
    const approvedProfile = await iiapeService.approveProfile(
      evaluated.profile.id,
      'superadmin@curriculumserver.com.ng'
    );
    return {
      customer: registered.customer,
      customerToken: registered.accessToken,
      app: verifiedApp,
      profile: approvedProfile,
      composition: evaluated.composition,
      compositionHash: approvedProfile.compositionHash
    };
  }

  return {
    db,
    pool,
    gateway,
    commercialEngine,
    billingEngine,
    onboardingService,
    iiapeService,
    entitlementService,
    orchestrator,
    csiimeFailFlag,
    activePlanId,
    seedVerifiedApplicationAndApprovedIiape
  };
}

function buildOrchestratorInput(params: {
  idempotencyKey: string;
  seeded: Awaited<ReturnType<Awaited<ReturnType<typeof createHarness>>['seedVerifiedApplicationAndApprovedIiape']>>;
  entitlement: Awaited<ReturnType<CommercialEntitlementService['createCommercialProposal']>>;
  expectedSnapshotHash?: string;
}) {
  const { seeded, entitlement, idempotencyKey } = params;
  return {
    idempotencyKey,
    onboardingApplicationId: seeded.app.id,
    customerId: seeded.customer.id,
    schoolId: SCHOOL_ID,
    applicationInstanceId: INSTANCE_ID,
    institutionalVerificationStatus: seeded.app.verificationStatus,
    iiapeProfile: {
      id: seeded.profile.id,
      version: seeded.profile.currentVersion,
      lifecycleState: seeded.profile.lifecycleState,
      deploymentTarget: seeded.profile.deploymentTarget,
      databaseProvider: seeded.profile.databaseProvider,
      databaseIsolationModel: seeded.profile.databaseIsolationModel,
      createProject: Boolean(seeded.profile.profileSnapshot.createProject),
      compositionHash: seeded.profile.compositionHash,
      connectionBudget: seeded.profile.connectionBudget
    },
    commercialEntitlement: {
      id: entitlement.id,
      customerId: entitlement.customerId,
      onboardingApplicationId: entitlement.onboardingApplicationId,
      iiapeProfileId: entitlement.iiapeProfileId,
      iiapeProfileVersion: entitlement.iiapeProfileVersion,
      compositionHash: entitlement.compositionHash,
      expectedSnapshotHash:
        params.expectedSnapshotHash ??
        (typeof entitlement.proposal.commercialSnapshotHash === 'string'
          ? entitlement.proposal.commercialSnapshotHash
          : undefined),
      agreementStatus: entitlement.agreementStatus,
      settlementStatus: entitlement.settlementStatus,
      entitlementStatus: entitlement.entitlementStatus,
      paymentReference: entitlement.paymentReference,
      zeroPaymentAuthorizedBy: entitlement.zeroPaymentAuthorizedBy
    },
    requestedFeatures: seeded.composition.resolvedInstallOrder,
    callbacks: makeStandardProvisioningCallbacks()
  };
}

// ============================================================================
// GROUP A — COMMERCIAL PRICING & AUTHORITATIVE QUOTATION
// ============================================================================
test('Group A: Authoritative Price Book pricing, VAT, discounts, currency, tampering, expiry, and agreement immutability', async () => {
  // 2a. Unpublished draft Price Book engine rejects proposals fail-closed
  const unpublishedHarness = await createHarness({ publishPriceBook: false });
  const unpubSeeded = await unpublishedHarness.seedVerifiedApplicationAndApprovedIiape('unpub@school.edu.ng');
  await assert.rejects(
    () =>
      unpublishedHarness.entitlementService.createCommercialProposal({
        onboardingApplicationId: unpubSeeded.app.id,
        customerId: unpubSeeded.customer.id,
        iiapeProfileId: unpubSeeded.profile.id,
        iiapeProfileVersion: unpubSeeded.profile.currentVersion,
        planId: 'pro',
        billingPeriod: 'annual',
        termsSummary: 'Unpublished Price Book must fail'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'UNAPPROVED_PRICE_BOOK'
  );

  let fakeNow = Date.parse('2026-06-01T10:00:00.000Z');
  const h = await createHarness({ nowMs: () => fakeNow });
  const seeded = await h.seedVerifiedApplicationAndApprovedIiape();

  // 1. Published Price Book pricing accepted & snapshot hash computed
  const proposal = await h.entitlementService.createCommercialProposal({
    onboardingApplicationId: seeded.app.id,
    customerId: seeded.customer.id,
    iiapeProfileId: seeded.profile.id,
    iiapeProfileVersion: seeded.profile.currentVersion,
    planId: h.activePlanId,
    billingPeriod: 'annual',
    currency: 'NGN',
    termsSummary: 'Annual Curriculum Flow Institutional Agreement'
  });
  assert.equal(proposal.agreementStatus, 'proposed');
  assert.equal(proposal.settlementStatus, 'unpaid');
  assert.equal(proposal.currency, 'NGN');
  assert.ok(typeof proposal.proposal.commercialSnapshotHash === 'string' && proposal.proposal.commercialSnapshotHash.length === 64);

  // 5. VAT calculation accurate (7.5% standard Nigeria VAT on taxable subtotal)
  const taxableSubtotal = proposal.setupAmountMinor + proposal.recurringAmountMinor - proposal.discountAmountMinor;
  const expectedVat = Math.round((taxableSubtotal * 750) / 10_000);
  assert.equal(proposal.taxAmountMinor, expectedVat);
  assert.equal(proposal.totalDueMinor, taxableSubtotal + expectedVat);

  // 2b. Explicit unpublished flag rejected
  await assert.rejects(
    () =>
      h.entitlementService.createCommercialProposal({
        onboardingApplicationId: seeded.app.id,
        customerId: seeded.customer.id,
        iiapeProfileId: seeded.profile.id,
        iiapeProfileVersion: seeded.profile.currentVersion,
        planId: h.activePlanId,
        priceBookPublished: false,
        billingPeriod: 'annual',
        termsSummary: 'Should fail unpublished'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'UNAPPROVED_PRICE_BOOK'
  );

  // 3. Superseded / mismatched Price Book version rejected
  await assert.rejects(
    () =>
      h.entitlementService.createCommercialProposal({
        onboardingApplicationId: seeded.app.id,
        customerId: seeded.customer.id,
        iiapeProfileId: seeded.profile.id,
        iiapeProfileVersion: seeded.profile.currentVersion,
        planId: h.activePlanId,
        expectedPriceBookVersionId: 'pb_old_superseded_v0',
        billingPeriod: 'annual',
        termsSummary: 'Should fail stale version'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'PRICE_BOOK_VERSION_CHANGED'
  );

  // 4. Client-supplied price/amount tampering rejected
  await assert.rejects(
    () =>
      h.entitlementService.createCommercialProposal({
        onboardingApplicationId: seeded.app.id,
        customerId: seeded.customer.id,
        iiapeProfileId: seeded.profile.id,
        iiapeProfileVersion: seeded.profile.currentVersion,
        planId: h.activePlanId,
        billingPeriod: 'annual',
        totalDueMinor: 100,
        termsSummary: 'Tampered price attempt'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'CLIENT_PRICE_TAMPERING_DETECTED'
  );

  // 6a. Unauthorized discount rejected
  await assert.rejects(
    () =>
      h.entitlementService.createCommercialProposal({
        onboardingApplicationId: seeded.app.id,
        customerId: seeded.customer.id,
        iiapeProfileId: seeded.profile.id,
        iiapeProfileVersion: seeded.profile.currentVersion,
        planId: h.activePlanId,
        billingPeriod: 'annual',
        discountAmountMinor: 500_000,
        termsSummary: 'Unauthorized discount attempt'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'DISCOUNT_NOT_AUTHORIZED'
  );

  // 6b. Authorized discount accepted
  const discountedProposal = await h.entitlementService.createCommercialProposal({
    onboardingApplicationId: seeded.app.id,
    customerId: seeded.customer.id,
    iiapeProfileId: seeded.profile.id,
    iiapeProfileVersion: seeded.profile.currentVersion,
    planId: h.activePlanId,
    billingPeriod: 'annual',
    discountAmountMinor: 100_000,
    discountAuthorization: {
      authorizedBy: PLATFORM_ADMIN_ID,
      reason: 'Early-adopter institutional scholarship discount'
    },
    termsSummary: 'Authorized discounted agreement'
  });
  assert.equal(discountedProposal.discountAmountMinor, 100_000);
  assert.ok(discountedProposal.totalDueMinor < proposal.totalDueMinor);

  // 7. Currency mismatch rejected
  await assert.rejects(
    () =>
      h.entitlementService.createCommercialProposal({
        onboardingApplicationId: seeded.app.id,
        customerId: seeded.customer.id,
        iiapeProfileId: seeded.profile.id,
        iiapeProfileVersion: seeded.profile.currentVersion,
        planId: h.activePlanId,
        billingPeriod: 'annual',
        currency: 'USD',
        termsSummary: 'Wrong currency'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'CURRENCY_MISMATCH'
  );

  // 8. Stale / expired quotation rejected on acceptance
  const shortLived = await h.entitlementService.createCommercialProposal({
    onboardingApplicationId: seeded.app.id,
    customerId: seeded.customer.id,
    iiapeProfileId: seeded.profile.id,
    iiapeProfileVersion: seeded.profile.currentVersion,
    planId: h.activePlanId,
    billingPeriod: 'annual',
    quotationValidDays: 1,
    termsSummary: 'Short-lived quote'
  });
  fakeNow += 3 * 24 * 60 * 60 * 1000;
  await assert.rejects(
    () =>
      h.entitlementService.acceptCommercialAgreement(
        shortLived.id,
        seeded.customer.id,
        seeded.customer.email
      ),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'QUOTATION_EXPIRED'
  );

  // 9. Accepted quotation is immutable (cannot re-accept or mutate)
  const freshQuote = await h.entitlementService.createCommercialProposal({
    onboardingApplicationId: seeded.app.id,
    customerId: seeded.customer.id,
    iiapeProfileId: seeded.profile.id,
    iiapeProfileVersion: seeded.profile.currentVersion,
    planId: h.activePlanId,
    billingPeriod: 'annual',
    termsSummary: 'Fresh authoritative quote'
  });
  const accepted = await h.entitlementService.acceptCommercialAgreement(
    freshQuote.id,
    seeded.customer.id,
    seeded.customer.email,
    { expectedSnapshotHash: String(freshQuote.proposal.commercialSnapshotHash) }
  );
  assert.equal(accepted.agreementStatus, 'accepted');
  assert.ok(accepted.invoiceReference, 'Acceptance must issue an authoritative unpaid invoice reference');

  await assert.rejects(
    () =>
      h.entitlementService.acceptCommercialAgreement(
        freshQuote.id,
        seeded.customer.id,
        seeded.customer.email
      ),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'AGREEMENT_NOT_ACCEPTABLE' && err.httpStatus === 409
  );
});

// ============================================================================
// GROUP B — PAYMENTS, WEBHOOKS, IDEMPOTENCY, OUTAGES & REFUNDS
// ============================================================================
test('Group B: Payment init/failure, independent verification, untrusted flags, HMAC webhooks, idempotency, outage pending, and admin refunds', async () => {
  const h = await createHarness();
  const seeded = await h.seedVerifiedApplicationAndApprovedIiape();

  const quote = await h.entitlementService.createCommercialProposal({
    onboardingApplicationId: seeded.app.id,
    customerId: seeded.customer.id,
    iiapeProfileId: seeded.profile.id,
    iiapeProfileVersion: seeded.profile.currentVersion,
    planId: h.activePlanId,
    billingPeriod: 'annual',
    termsSummary: 'Payment test agreement'
  });
  const accepted = await h.entitlementService.acceptCommercialAgreement(
    quote.id,
    seeded.customer.id,
    seeded.customer.email
  );

  // 13. Browser redirect / client success flags unconditionally rejected
  await assert.rejects(
    () =>
      h.entitlementService.initializeEntitlementPayment({
        entitlementId: accepted.id,
        customerId: seeded.customer.id,
        customerEmail: seeded.customer.email,
        callbackUrl: 'https://curriculumserver.com.ng/onboarding/billing/callback',
        provider: 'paystack',
        idempotencyKey: 'init-untrusted-1',
        rawClientPayload: { paid: true, bypassPayment: true }
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'UNTRUSTED_PAYMENT_CONFIRMATION_FLAG'
  );

  // 11. Payment initialization failure fails safely without creating false receipt or settling invoice
  h.gateway.failInitWith = 'PROVIDER_UNAVAILABLE';
  await assert.rejects(
    () =>
      h.entitlementService.initializeEntitlementPayment({
        entitlementId: accepted.id,
        customerId: seeded.customer.id,
        customerEmail: seeded.customer.email,
        callbackUrl: 'https://curriculumserver.com.ng/onboarding/billing/callback',
        provider: 'paystack',
        idempotencyKey: 'init-fail-1'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.httpStatus >= 500
  );
  const statusAfterInitFail = await h.entitlementService.getEntitlementStatusForCustomer(accepted.id, seeded.customer.id);
  assert.equal(statusAfterInitFail.entitlement.settlementStatus, 'unpaid');
  assert.equal(statusAfterInitFail.receipts.length, 0);

  // 10 & 16. Payment initialization succeeds, sets pending (NOT active), and same Idempotency-Key is idempotent
  h.gateway.failInitWith = null;
  const init1 = await h.entitlementService.initializeEntitlementPayment({
    entitlementId: accepted.id,
    customerId: seeded.customer.id,
    customerEmail: seeded.customer.email,
    callbackUrl: 'https://curriculumserver.com.ng/onboarding/billing/callback',
    provider: 'paystack',
    idempotencyKey: 'init-key-1'
  });
  assert.ok(init1.authorizationUrl.startsWith('https://checkout.sandbox.paystack.example/'));
  assert.equal(init1.entitlement.settlementStatus, 'pending');
  assert.equal(init1.entitlement.entitlementStatus, 'pending');
  assert.equal(init1.reusedIdempotent, false);

  const initCallsBeforeReplay = h.gateway.initCalls;
  const init2 = await h.entitlementService.initializeEntitlementPayment({
    entitlementId: accepted.id,
    customerId: seeded.customer.id,
    customerEmail: seeded.customer.email,
    callbackUrl: 'https://curriculumserver.com.ng/onboarding/billing/callback',
    provider: 'paystack',
    idempotencyKey: 'init-key-1'
  });
  assert.equal(init2.reusedIdempotent, true);
  assert.equal(init2.transaction.reference, init1.transaction.reference);
  assert.equal(h.gateway.initCalls, initCallsBeforeReplay);

  // 17. Amount mismatch rejected at init AND verification
  await assert.rejects(
    () =>
      h.entitlementService.initializeEntitlementPayment({
        entitlementId: accepted.id,
        customerId: seeded.customer.id,
        customerEmail: seeded.customer.email,
        callbackUrl: 'https://curriculumserver.com.ng/onboarding/billing/callback',
        provider: 'paystack',
        idempotencyKey: 'init-tampered-amount',
        clientSuppliedAmountMinor: 1
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'AMOUNT_MISMATCH'
  );

  // 18. Provider outage during verification leaves transaction & entitlement PENDING (never failed/verified)
  h.gateway.verifyMode = 'outage';
  await assert.rejects(
    () =>
      h.entitlementService.verifyPaymentAndActivateEntitlement({
        entitlementId: accepted.id,
        customerId: seeded.customer.id,
        paymentReference: init1.transaction.reference,
        provider: 'paystack'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'PAYMENT_PROVIDER_UNAVAILABLE' && err.httpStatus === 503
  );
  const statusAfterOutage = await h.entitlementService.getEntitlementStatusForCustomer(accepted.id, seeded.customer.id);
  assert.equal(statusAfterOutage.entitlement.settlementStatus, 'pending');
  assert.equal(statusAfterOutage.entitlement.entitlementStatus, 'pending');

  // 17b. Underpayment rejected
  h.gateway.verifyMode = 'underpaid';
  await assert.rejects(
    () =>
      h.entitlementService.verifyPaymentAndActivateEntitlement({
        entitlementId: accepted.id,
        customerId: seeded.customer.id,
        paymentReference: init1.transaction.reference,
        provider: 'paystack'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'AMOUNT_MISMATCH'
  );

  // 17c. Currency mismatch rejected
  h.gateway.verifyMode = 'wrong_currency';
  await assert.rejects(
    () =>
      h.entitlementService.verifyPaymentAndActivateEntitlement({
        entitlementId: accepted.id,
        customerId: seeded.customer.id,
        paymentReference: init1.transaction.reference,
        provider: 'paystack'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'CURRENCY_MISMATCH'
  );

  // 19. Failed payment does not activate entitlement
  h.gateway.verifyMode = 'failed';
  await assert.rejects(
    () =>
      h.entitlementService.verifyPaymentAndActivateEntitlement({
        entitlementId: accepted.id,
        customerId: seeded.customer.id,
        paymentReference: init1.transaction.reference,
        provider: 'paystack'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'PAYMENT_VERIFICATION_FAILED'
  );
  const statusAfterFail = await h.entitlementService.getEntitlementStatusForCustomer(accepted.id, seeded.customer.id);
  assert.equal(statusAfterFail.entitlement.entitlementStatus, 'pending');

  // Re-initialize fresh payment reference for webhook & settlement verification
  h.gateway.verifyMode = 'settled';
  const initFresh = await h.entitlementService.initializeEntitlementPayment({
    entitlementId: accepted.id,
    customerId: seeded.customer.id,
    customerEmail: seeded.customer.email,
    callbackUrl: 'https://curriculumserver.com.ng/onboarding/billing/callback',
    provider: 'paystack',
    idempotencyKey: 'init-key-fresh-2'
  });

  // 14. Invalid webhook signature rejected with 401
  const whPayload = {
    id: 'evt_paystack_001',
    event: 'charge.success',
    data: {
      id: initFresh.transaction.providerTransactionId,
      reference: initFresh.transaction.reference,
      amount: accepted.totalDueMinor,
      currency: 'NGN',
      status: 'success'
    }
  };
  const rawBody = Buffer.from(JSON.stringify(whPayload));
  await assert.rejects(
    () =>
      h.entitlementService.reconcileProviderWebhook({
        provider: 'paystack',
        rawBody,
        headers: { 'x-paystack-signature': 'invalid-hmac-signature' }
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.httpStatus === 401
  );

  // 12 & 15. Valid HMAC webhook settles invoice, issues receipt, activates entitlement & subscription; duplicate replay is idempotent
  const validSig = createHmac('sha512', TEST_WEBHOOK_SECRET).update(rawBody).digest('hex');
  const wh1 = await h.entitlementService.reconcileProviderWebhook({
    provider: 'paystack',
    rawBody,
    headers: { 'x-paystack-signature': validSig }
  });
  assert.equal(wh1.alreadyProcessed, false);
  assert.equal(wh1.status, 'settled');
  assert.ok(wh1.receipt);
  assert.equal(wh1.entitlement?.entitlementStatus, 'active');
  assert.equal(wh1.entitlement?.settlementStatus, 'verified');

  const whReplay = await h.entitlementService.reconcileProviderWebhook({
    provider: 'paystack',
    rawBody,
    headers: { 'x-paystack-signature': validSig }
  });
  assert.equal(whReplay.alreadyProcessed, true);
  const statusSettled = await h.entitlementService.getEntitlementStatusForCustomer(accepted.id, seeded.customer.id);
  assert.equal(statusSettled.receipts.length, 1, 'Duplicate webhook must not duplicate receipt');
  assert.ok(statusSettled.subscription && statusSettled.subscription.status === 'active');

  // 20. Non-admin refund rejected (403); Platform Admin refund updates ledger & revokes unconsumed entitlement
  await assert.rejects(
    () =>
      h.entitlementService.processEntitlementRefund({
        entitlementId: accepted.id,
        authorizedByPlatformAdmin: seeded.customer.id,
        actorRole: 'customer',
        amountMinor: accepted.totalDueMinor,
        reason: 'Unauthorized self-refund',
        idempotencyKey: 'refund-unauth-1'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.httpStatus === 403
  );

  const refundRes = await h.entitlementService.processEntitlementRefund({
    entitlementId: accepted.id,
    authorizedByPlatformAdmin: PLATFORM_ADMIN_ID,
    actorRole: 'super_admin',
    amountMinor: accepted.totalDueMinor,
    reason: 'School postponed onboarding prior to provisioning',
    idempotencyKey: 'refund-admin-1'
  });
  assert.equal(refundRes.entitlement.settlementStatus, 'refunded');
  assert.equal(refundRes.entitlement.entitlementStatus, 'revoked');
});

// ============================================================================
// GROUP C — COMMERCIAL ENTITLEMENTS, ZERO-PAYMENT GOVERNANCE & ISOLATION
// ============================================================================
test('Group C: Zero-payment governance, expiry, suspension/revocation, and cross-customer isolation', async () => {
  let fakeNow = Date.parse('2026-06-01T10:00:00.000Z');
  const h = await createHarness({ nowMs: () => fakeNow });
  const schoolA = await h.seedVerifiedApplicationAndApprovedIiape('school-a@example.edu.ng');
  const schoolB = await h.seedVerifiedApplicationAndApprovedIiape('school-b@example.edu.ng');

  const quoteA = await h.entitlementService.createCommercialProposal({
    onboardingApplicationId: schoolA.app.id,
    customerId: schoolA.customer.id,
    iiapeProfileId: schoolA.profile.id,
    iiapeProfileVersion: schoolA.profile.currentVersion,
    planId: h.activePlanId,
    billingPeriod: 'annual',
    termsSummary: 'School A agreement'
  });
  const acceptedA = await h.entitlementService.acceptCommercialAgreement(
    quoteA.id,
    schoolA.customer.id,
    schoolA.customer.email
  );

  // 26. Cross-customer entitlement read & payment init rejected (403)
  await assert.rejects(
    () => h.entitlementService.getEntitlementStatusForCustomer(acceptedA.id, schoolB.customer.id),
    (err: unknown) => err instanceof CommercialEntitlementError && err.httpStatus === 403
  );
  await assert.rejects(
    () =>
      h.entitlementService.initializeEntitlementPayment({
        entitlementId: acceptedA.id,
        customerId: schoolB.customer.id,
        customerEmail: schoolB.customer.email,
        callbackUrl: 'https://curriculumserver.com.ng/onboarding/billing/callback',
        provider: 'paystack',
        idempotencyKey: 'cross-cust-init'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.httpStatus === 403
  );

  // 24. Unauthorized zero-payment (non-admin or policy-disallowed) rejected (403)
  await assert.rejects(
    () =>
      h.entitlementService.authorizeZeroPaymentArrangement({
        entitlementId: acceptedA.id,
        authorizedByPlatformAdmin: schoolA.customer.id,
        actorRole: 'customer',
        reason: 'Trying to self-approve zero payment'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.httpStatus === 403
  );
  await assert.rejects(
    () =>
      h.entitlementService.authorizeZeroPaymentArrangement({
        entitlementId: acceptedA.id,
        authorizedByPlatformAdmin: PLATFORM_ADMIN_ID,
        actorRole: 'super_admin',
        policyAllowsZeroPayment: false,
        reason: 'Policy disallows zero payment'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.httpStatus === 403
  );

  // 23. Authorized zero-payment passes provisioning gate
  const expiresAt = new Date(fakeNow + 24 * 60 * 60 * 1000).toISOString();
  const zp = await h.entitlementService.authorizeZeroPaymentArrangement({
    entitlementId: acceptedA.id,
    authorizedByPlatformAdmin: PLATFORM_ADMIN_ID,
    actorRole: 'super_admin',
    policyAllowsZeroPayment: true,
    policyCode: 'PILOT_SCHOLARSHIP_2026',
    reason: 'Approved 1-day pilot waiver by Executive Governance',
    expiresAt,
    expectedSnapshotHash: String(acceptedA.proposal.commercialSnapshotHash)
  });
  assert.equal(zp.settlementStatus, 'zero_payment_authorized');
  assert.equal(zp.entitlementStatus, 'active');

  const validCheck = await h.entitlementService.assertProvisioningEntitlementValid({
    entitlementId: zp.id,
    customerId: schoolA.customer.id,
    onboardingApplicationId: schoolA.app.id,
    iiapeProfileId: schoolA.profile.id,
    iiapeProfileVersion: schoolA.profile.currentVersion,
    compositionHash: schoolA.compositionHash,
    expectedSnapshotHash: String(acceptedA.proposal.commercialSnapshotHash)
  });
  assert.equal(validCheck.id, zp.id);

  // 22. Suspended entitlement blocks provisioning; reinstate restores
  await h.entitlementService.setEntitlementGovernanceStatus({
    entitlementId: zp.id,
    action: 'suspend',
    actorIdentity: PLATFORM_ADMIN_ID,
    actorRole: 'super_admin',
    reason: 'Compliance review hold'
  });
  await assert.rejects(
    () =>
      h.entitlementService.assertProvisioningEntitlementValid({
        entitlementId: zp.id,
        customerId: schoolA.customer.id,
        onboardingApplicationId: schoolA.app.id,
        iiapeProfileId: schoolA.profile.id,
        iiapeProfileVersion: schoolA.profile.currentVersion,
        compositionHash: schoolA.compositionHash
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'ENTITLEMENT_SUSPENDED'
  );

  await h.entitlementService.setEntitlementGovernanceStatus({
    entitlementId: zp.id,
    action: 'reinstate',
    actorIdentity: PLATFORM_ADMIN_ID,
    actorRole: 'super_admin',
    reason: 'Compliance cleared'
  });

  // 25. Expired zero-payment authorization fails provisioning gate
  fakeNow += 2 * 24 * 60 * 60 * 1000;
  await assert.rejects(
    () =>
      h.entitlementService.assertProvisioningEntitlementValid({
        entitlementId: zp.id,
        customerId: schoolA.customer.id,
        onboardingApplicationId: schoolA.app.id,
        iiapeProfileId: schoolA.profile.id,
        iiapeProfileVersion: schoolA.profile.currentVersion,
        compositionHash: schoolA.compositionHash
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'PAYMENT_EXPIRED' && err.httpStatus === 402
  );
});

// ============================================================================
// GROUP D — PROVISIONING ORCHESTRATOR EXECUTION BOUNDARY
// ============================================================================
test('Group D: Provisioning Orchestrator fail-closed checks, snapshot mismatch, concurrency lock, idempotency, and recoverable retry', async () => {
  const h = await createHarness();
  const seeded = await h.seedVerifiedApplicationAndApprovedIiape();
  const adminPrincipal = makePlatformAdminPrincipal();

  const quote = await h.entitlementService.createCommercialProposal({
    onboardingApplicationId: seeded.app.id,
    customerId: seeded.customer.id,
    iiapeProfileId: seeded.profile.id,
    iiapeProfileVersion: seeded.profile.currentVersion,
    planId: h.activePlanId,
    billingPeriod: 'annual',
    termsSummary: 'Orchestrator boundary test'
  });
  const accepted = await h.entitlementService.acceptCommercialAgreement(
    quote.id,
    seeded.customer.id,
    seeded.customer.email
  );

  // 28a. Unpaid entitlement fails closed BEFORE CS-IIME allocation
  await assert.rejects(
    () =>
      h.orchestrator.executeCoordinatedSchoolProvisioning(
        adminPrincipal,
        buildOrchestratorInput({ idempotencyKey: 'orch-unpaid-1', seeded, entitlement: accepted })
      ),
    (err: unknown) =>
      (err instanceof CommercialEntitlementError || err instanceof ProvisioningOrchestrationError) &&
      err.httpStatus === 402
  );
  assert.equal(h.db.provisioningRuns.length, 0, 'Unpaid provisioning must not allocate a run or infrastructure');

  // Settle payment independently
  const init = await h.entitlementService.initializeEntitlementPayment({
    entitlementId: accepted.id,
    customerId: seeded.customer.id,
    customerEmail: seeded.customer.email,
    callbackUrl: 'https://curriculumserver.com.ng/onboarding/billing/callback',
    provider: 'paystack',
    idempotencyKey: 'orch-pay-1'
  });
  const paidEntitlement = await h.entitlementService.verifyPaymentAndActivateEntitlement({
    entitlementId: accepted.id,
    customerId: seeded.customer.id,
    paymentReference: init.transaction.reference,
    provider: 'paystack'
  });

  // 28b. Mismatched commercial snapshot hash fails closed
  await assert.rejects(
    () =>
      h.orchestrator.executeCoordinatedSchoolProvisioning(
        adminPrincipal,
        buildOrchestratorInput({
          idempotencyKey: 'orch-bad-hash-1',
          seeded,
          entitlement: paidEntitlement,
          expectedSnapshotHash: '0'.repeat(64)
        })
      ),
    (err: unknown) =>
      (err instanceof CommercialEntitlementError && err.code === 'COMMERCIAL_SNAPSHOT_MISMATCH') ||
      (err instanceof ProvisioningOrchestrationError && err.message.includes('COMMERCIAL_SNAPSHOT_MISMATCH') && err.httpStatus === 409)
  );

  // 28c. CommercialAuthorizationVerifier fails closed on PSP provider outage (503 pending, never authorized)
  const verifierOutage = await verifyCommercialAuthorization(
    {
      schoolName: 'Greenfield International Academy',
      schoolCode: 'GFA-2026',
      subdomain: 'greenfield',
      adminEmail: seeded.customer.email,
      adminFullName: 'Amina Yusuf',
      schoolType: 'secondary',
      country: 'Nigeria',
      commercial: {
        planReference: h.activePlanId,
        billingCycle: 'yearly',
        currency: 'NGN',
        paymentReference: 'ref-outage',
        paymentProvider: 'paystack'
      }
    } as unknown as Parameters<typeof verifyCommercialAuthorization>[0],
    {
      priceBookAuthority: h.commercialEngine,
      verifyBackendPayment: async () => {
        throw new ProviderIntegrationError('PSP verify API down', 'PROVIDER_UNAVAILABLE');
      }
    }
  );
  assert.equal(verifierOutage.authorized, false);
  assert.equal(verifierOutage.status, 'commercial_authorization_pending');
  assert.equal(verifierOutage.httpStatus, 503);

  // 31. Recoverable failure returns FAILED and releases entitlement run lock so safe retry succeeds
  h.csiimeFailFlag.failStep = true;
  const failedRun = await h.orchestrator.executeCoordinatedSchoolProvisioning(
    adminPrincipal,
    buildOrchestratorInput({ idempotencyKey: 'orch-retry-key', seeded, entitlement: paidEntitlement })
  );
  assert.equal(failedRun.lifecycleState, 'FAILED');
  h.csiimeFailFlag.failStep = false;

  // 27. Provisioning succeeds when payment is verified & entitlement is active
  const run1 = await h.orchestrator.executeCoordinatedSchoolProvisioning(
    adminPrincipal,
    buildOrchestratorInput({ idempotencyKey: 'orch-success-1', seeded, entitlement: paidEntitlement })
  );
  assert.equal(run1.lifecycleState, 'ACTIVATE');
  assert.equal(run1.activationStatus, 'active');

  // 29. Duplicate provisioning request with same idempotencyKey returns idempotent result
  const runReplay = await h.orchestrator.executeCoordinatedSchoolProvisioning(
    adminPrincipal,
    buildOrchestratorInput({ idempotencyKey: 'orch-success-1', seeded, entitlement: paidEntitlement })
  );
  assert.equal(runReplay.runId, run1.runId);
  assert.equal(runReplay.lifecycleState, 'ACTIVATE');

  // 30. Concurrent/second consumption of the same entitlement with a DIFFERENT idempotency key is blocked (409)
  await assert.rejects(
    () =>
      h.orchestrator.executeCoordinatedSchoolProvisioning(
        adminPrincipal,
        buildOrchestratorInput({ idempotencyKey: 'orch-second-consume-attempt', seeded, entitlement: paidEntitlement })
      ),
    (err: unknown) =>
      ((err instanceof CommercialEntitlementError && err.code === 'ENTITLEMENT_ALREADY_CONSUMED') ||
        (err instanceof ProvisioningOrchestrationError && err.message.includes('ENTITLEMENT_ALREADY_CONSUMED'))) &&
      err.httpStatus === 409
  );
});

// ============================================================================
// GROUP E — CFIPRE APPROVAL VS PAYMENT SEMANTICS
// ============================================================================
test('Group E: CFIPRE-AIL 8-stage separation — OPEX approval alone blocked, config change invalidates binding, verified entitlement & zero-payment pass, dedicated still enforces internal approval', async () => {
  const h = await createHarness();
  const seeded = await h.seedVerifiedApplicationAndApprovedIiape('cfipre-school@example.edu.ng', true);

  const quote = await h.entitlementService.createCommercialProposal({
    onboardingApplicationId: seeded.app.id,
    customerId: seeded.customer.id,
    iiapeProfileId: seeded.profile.id,
    iiapeProfileVersion: seeded.profile.currentVersion,
    planId: h.activePlanId,
    billingPeriod: 'annual',
    termsSummary: 'CFIPRE dedicated school agreement'
  });
  const accepted = await h.entitlementService.acceptCommercialAgreement(
    quote.id,
    seeded.customer.id,
    seeded.customer.email
  );

  const cfipreService = new CfipreAiIntelligenceService({
    commercialEngine: h.commercialEngine,
    commercialEntitlementVerifier: {
      verifyCommercialEntitlement: async input => {
        if (!input.commercialEntitlementId) {
          return {
            authorized: false,
            code: 'COMMERCIAL_ENTITLEMENT_REQUIRED',
            httpStatus: 402,
            reason: 'Verified commercial entitlement ID is required.'
          };
        }
        try {
          const checked = await h.entitlementService.assertProvisioningEntitlementValid({
            entitlementId: input.commercialEntitlementId,
            customerId: input.customerId,
            onboardingApplicationId: seeded.app.id,
            iiapeProfileId: seeded.profile.id,
            iiapeProfileVersion: seeded.profile.currentVersion,
            compositionHash: seeded.compositionHash,
            expectedSnapshotHash: input.expectedSnapshotHash || undefined
          });
          const isZero = checked.settlementStatus === 'zero_payment_authorized';
          return {
            authorized: true,
            entitlementId: checked.id,
            invoiceReference: checked.invoiceReference,
            paymentReference: checked.paymentReference,
            snapshotHash: String(checked.proposal.commercialSnapshotHash || ''),
            mode: isZero ? 'authorized_zero_payment' : 'provider_settlement',
            verifiedAt: new Date().toISOString()
          };
        } catch (err) {
          return {
            authorized: false,
            code: err instanceof CommercialEntitlementError ? err.code : 'COMMERCIAL_ENTITLEMENT_REQUIRED',
            httpStatus: err instanceof CommercialEntitlementError ? err.httpStatus : 402,
            reason: err instanceof Error ? err.message : 'Commercial entitlement check failed.'
          };
        }
      }
    }
  });

  const actor = {
    authenticated: true,
    userId: seeded.customer.id,
    email: seeded.customer.email,
    customerId: seeded.customer.id,
    tenantId: TENANT_ID,
    schoolId: SCHOOL_ID,
    role: 'customer',
    isPlatformAdmin: false
  };

  const createdSession = cfipreService.createSession(actor, {
    schoolName: 'Meridian Dedicated College'
  });
  const msgResult = await cfipreService.processMessage(createdSession.sessionId, actor, {
    message: 'We need dedicated Cloud SQL infrastructure for 4500 students with Administration, Bursary, and CBT.',
    inputMode: 'text'
  });
  const session = msgResult.session;
  const dedicatedOpt =
    session.evaluatedOptions.find(o => o.requiresInternalHumanApproval) ??
    session.evaluatedOptions[0];
  assert.ok(dedicatedOpt, 'CFIPRE-AIL should generate selectable infrastructure options');
  const selected = cfipreService.selectOption(session.sessionId, actor, dedicatedOpt.optionId);
  assert.ok(selected.session.activeSnapshotHash);

  // Record explicit customer OPEX estimate approval in UI
  const approvedOpex = cfipreService.recordCustomerApproval(session.sessionId, actor, {
    decision: 'APPROVE_AND_PROCEED',
    expectedSnapshotHash: selected.session.activeSnapshotHash!,
    interactionChannel: 'authenticated_ui_action'
  });
  assert.equal(approvedOpex.commercialStages.customerOpexApproval, 'approved');
  assert.equal(approvedOpex.commercialStages.paymentSettlement, 'unpaid');
  assert.equal(approvedOpex.commercialStages.provisioningAuthorization, 'awaiting_payment_or_entitlement');

  // 32 & 33. OPEX estimate approval alone (and agreement acceptance without payment) MUST FAIL CLOSED (402)
  await assert.rejects(
    () =>
      cfipreService.submitApprovedProvisioning(session.sessionId, actor, {
        commercialEntitlementId: accepted.id,
        commercialSnapshotHash: String(accepted.proposal.commercialSnapshotHash)
      }),
    (err: unknown) => {
      const e = err as { code?: string; httpStatus?: number };
      return e.code === 'COMMERCIAL_ENTITLEMENT_REQUIRED' && e.httpStatus === 402;
    }
  );

  // 35 & 37. Settle payment independently
  const init = await h.entitlementService.initializeEntitlementPayment({
    entitlementId: accepted.id,
    customerId: seeded.customer.id,
    customerEmail: seeded.customer.email,
    callbackUrl: 'https://curriculumserver.com.ng/onboarding/billing/callback',
    provider: 'paystack',
    idempotencyKey: 'cfipre-pay-1'
  });
  await h.entitlementService.verifyPaymentAndActivateEntitlement({
    entitlementId: accepted.id,
    customerId: seeded.customer.id,
    paymentReference: init.transaction.reference,
    provider: 'paystack'
  });

  // 34. Configuration modification invalidates prior OPEX approval & commercial binding
  await cfipreService.processMessage(session.sessionId, actor, {
    message: 'Actually increase capacity to 6000 students and add Transport and Hostel management.',
    inputMode: 'text'
  });
  await assert.rejects(
    () =>
      cfipreService.submitApprovedProvisioning(session.sessionId, actor, {
        commercialEntitlementId: accepted.id
      }),
    (err: unknown) => {
      const e = err as { code?: string; httpStatus?: number };
      return (e.code === 'APPROVAL_REQUIRED' || e.code === 'CUSTOMER_APPROVAL_REQUIRED') && e.httpStatus === 409;
    }
  );

  // Re-select dedicated option and re-approve OPEX snapshot, then submit with verified paid entitlement
  const refreshed = cfipreService.getSession(session.sessionId, actor);
  const refreshedDed =
    refreshed.evaluatedOptions.find(o => o.requiresInternalHumanApproval) ??
    refreshed.evaluatedOptions[0];
  assert.ok(refreshedDed);
  const reSelected = cfipreService.selectOption(session.sessionId, actor, refreshedDed.optionId);
  cfipreService.recordCustomerApproval(session.sessionId, actor, {
    decision: 'APPROVE_AND_PROCEED',
    expectedSnapshotHash: reSelected.session.activeSnapshotHash!,
    interactionChannel: 'authenticated_ui_action'
  });

  const submitted = await cfipreService.submitApprovedProvisioning(session.sessionId, actor, {
    commercialEntitlementId: accepted.id,
    commercialSnapshotHash: String(accepted.proposal.commercialSnapshotHash)
  });
  assert.equal(submitted.commercialStages.paymentSettlement, 'verified');
  assert.equal(submitted.commercialStages.internalPlatformAdminApproval, 'pending_internal_approval');
  assert.equal(
    submitted.commercialStages.provisioningAuthorization,
    'awaiting_internal_approval',
    'provisioningAuthorization MUST stay awaiting_internal_approval until Platform Admin approves dedicated infrastructure'
  );
  assert.equal(
    submitted.lifecycleState,
    'AWAITING_INTERNAL_HUMAN_APPROVAL',
    'Dedicated infrastructure MUST still enforce internal approval even after verified payment'
  );

  // Record explicit Platform Administrator internal governance approval and verify stage transition
  const adminCaller = {
    ...actor,
    userId: PLATFORM_ADMIN_ID,
    email: 'admin@curriculumserver.com.ng',
    role: 'super_admin',
    isPlatformAdmin: true
  };
  const internallyApproved = cfipreService.recordInternalHumanApproval(session.sessionId, adminCaller, {
    decision: 'approved',
    piamApprovalId: 'piam-approval-e2e-001',
    note: 'Standalone dedicated infrastructure approved by Platform Admin'
  });
  assert.equal(internallyApproved.commercialStages.internalPlatformAdminApproval, 'approved');
  assert.equal(internallyApproved.commercialStages.provisioningAuthorization, 'authorized');
});

// ============================================================================
// GROUP F — FULL 17-STEP DETERMINISTIC END-TO-END HTTP + ORCHESTRATOR JOURNEY
// ============================================================================
test('Group F: Complete 17-step deterministic E2E journey via real Express routes + Orchestrator + negative pre-payment rejection', async () => {
  const h = await createHarness();
  const adminPrincipal = makePlatformAdminPrincipal();

  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
      }
    })
  );
  app.use(
    '/api/v1',
    createCustomerOnboardingRouter({
      getPool: () => h.pool,
      getCommercialEngine: () => h.commercialEngine,
      getBillingEngine: () => h.billingEngine,
      authorizationMiddleware: {
        platformAdministrator: (req, res, next) => {
          const auth = String(req.headers.authorization || '');
          if (auth === 'Bearer platform-admin-token') {
            (req as express.Request & { trustedTenantContext?: VerifiedTenantPrincipal }).trustedTenantContext = adminPrincipal;
            next();
            return;
          }
          res.status(403).json({ success: false, code: 'PLATFORM_ADMIN_REQUIRED', error: 'Forbidden' });
        }
      }
    })
  );

  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}/api/v1`;

  async function api(method: string, route: string, body?: unknown, headers?: Record<string, string>) {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(headers || {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json, data: (json.data ?? json) as Record<string, unknown> };
  }

  try {
    // Step 1: Register school customer via real HTTP route
    const regRes = await api('POST', '/customer/auth/register', {
      email: 'director@luminaacademy.edu.ng',
      password: 'SecurePassword!2026',
      fullName: 'Dr. Ngozi Eze',
      phone: '+2348030001122',
      organizationRole: 'School Director'
    });
    assert.equal(regRes.status, 201);
    const customerToken = String(regRes.data.accessToken);
    const customerId = String((regRes.data.customer as Record<string, unknown>).id);
    const custHeaders = { Authorization: `Bearer ${customerToken}` };
    const adminHeaders = { Authorization: 'Bearer platform-admin-token' };

    // Step 2: Save onboarding application & requirements
    const appRes = await api(
      'POST',
      '/customer/onboarding/applications',
      {
        institutionName: 'Lumina Model Academy',
        schoolType: 'secondary',
        country: 'Nigeria',
        stateProvince: 'Abuja FCT',
        city: 'Gwarinpa',
        officialEmail: 'director@luminaacademy.edu.ng',
        officialPhone: '+2348030001122',
        representativeName: 'Dr. Ngozi Eze',
        representativeEmail: 'director@luminaacademy.edu.ng',
        representativeRole: 'School Director',
        selectedSuites: ['administration', 'accounts_billing'],
        currentStep: 3
      },
      custHeaders
    );
    assert.equal(appRes.status, 201);
    const applicationId = String(appRes.data.id);

    // Step 3: Institutional verification approval (Platform Admin)
    const verifyInstRes = await api(
      'POST',
      `/platform/onboarding/applications/${applicationId}/verification-outcome`,
      {
        verificationCaseId: randomUUID(),
        institutionApproved: true,
        representativeKycCompleted: true
      },
      adminHeaders
    );
    assert.equal(verifyInstRes.status, 200);

    // Step 4: Evaluate & approve IIAPE architecture profile
    const iiapeEvalRes = await api(
      'POST',
      '/customer/iiape/evaluate',
      {
        onboardingApplicationId: applicationId,
        customerName: 'Lumina Model Academy',
        instanceType: 'full_school_management',
        applicationFamily: 'app_curriculum_flow',
        selectedSuites: ['administration', 'accounts_billing'],
        expectedStudents: 600,
        expectedFaculty: 40,
        expectedConcurrentUsers: 90,
        dataVolumeGb: 20,
        availabilitySla: '99.5',
        requiresDedicatedDatabase: false,
        requiresCustomDomain: false,
        securityTier: 'standard',
        budgetPreference: 'balanced'
      },
      custHeaders
    );
    assert.equal(iiapeEvalRes.status, 201);
    const iiapeProfileId = String((iiapeEvalRes.data.profile as Record<string, unknown>).id);

    const iiapeReqRes = await api('POST', `/customer/iiape/profiles/${iiapeProfileId}/request`, {}, custHeaders);
    assert.equal(iiapeReqRes.status, 200);

    const iiapeApproveRes = await api(
      'POST',
      `/platform/iiape/profiles/${iiapeProfileId}/approve`,
      { reason: 'Shared Supabase capacity approved for 600 students' },
      adminHeaders
    );
    assert.equal(iiapeApproveRes.status, 200);
    const approvedProfileVersion = Number(iiapeApproveRes.data.currentVersion);

    // Step 5: Issue authoritative commercial proposal from published Price Book
    const proposalRes = await api(
      'POST',
      '/customer/commercial/proposals',
      {
        onboardingApplicationId: applicationId,
        iiapeProfileId,
        iiapeProfileVersion: approvedProfileVersion,
        planId: h.activePlanId,
        billingPeriod: 'annual',
        currency: 'NGN',
        termsSummary: 'Lumina Model Academy Annual Subscription'
      },
      custHeaders
    );
    assert.equal(proposalRes.status, 201);
    const entitlementId = String(proposalRes.data.id);
    const snapshotHash = String((proposalRes.data.proposal as Record<string, unknown>).commercialSnapshotHash);

    // Step 6: Accept commercial agreement -> authoritative unpaid Invoice issued
    const acceptRes = await api(
      'POST',
      `/customer/commercial/entitlements/${entitlementId}/accept`,
      { expectedSnapshotHash: snapshotHash },
      custHeaders
    );
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.data.agreementStatus, 'accepted');
    assert.ok(acceptRes.data.invoiceReference);

    // Negative Pre-Payment Proof: provisioning BEFORE verified payment MUST fail closed with zero infrastructure allocated
    const appObj = await h.onboardingService.getOnboardingApplicationForCustomer(customerId, applicationId);
    const profileObj = await h.iiapeService.getProfileById(iiapeProfileId);
    assert.ok(profileObj);
    const prePayEntitlement = (await h.entitlementService.getEntitlementStatusForCustomer(entitlementId, customerId)).entitlement;

    await assert.rejects(
      () =>
        h.orchestrator.executeCoordinatedSchoolProvisioning(adminPrincipal, {
          idempotencyKey: 'e2e-pre-payment-blocked',
          onboardingApplicationId: appObj.id,
          customerId,
          schoolId: SCHOOL_ID,
          applicationInstanceId: INSTANCE_ID,
          institutionalVerificationStatus: appObj.verificationStatus,
          iiapeProfile: {
            id: profileObj.id,
            version: profileObj.currentVersion,
            lifecycleState: profileObj.lifecycleState,
            deploymentTarget: profileObj.deploymentTarget,
            databaseProvider: profileObj.databaseProvider,
            databaseIsolationModel: profileObj.databaseIsolationModel,
            createProject: Boolean(profileObj.profileSnapshot.createProject),
            compositionHash: profileObj.compositionHash,
            connectionBudget: profileObj.connectionBudget
          },
          commercialEntitlement: {
            id: prePayEntitlement.id,
            customerId: prePayEntitlement.customerId,
            onboardingApplicationId: prePayEntitlement.onboardingApplicationId,
            iiapeProfileId: prePayEntitlement.iiapeProfileId,
            iiapeProfileVersion: prePayEntitlement.iiapeProfileVersion,
            compositionHash: prePayEntitlement.compositionHash,
            expectedSnapshotHash: snapshotHash,
            agreementStatus: prePayEntitlement.agreementStatus,
            settlementStatus: prePayEntitlement.settlementStatus,
            entitlementStatus: prePayEntitlement.entitlementStatus,
            paymentReference: prePayEntitlement.paymentReference,
            zeroPaymentAuthorizedBy: prePayEntitlement.zeroPaymentAuthorizedBy
          },
          requestedFeatures: ['school_administration', 'accounts_billing'],
          callbacks: makeStandardProvisioningCallbacks()
        }),
      (err: unknown) =>
        (err instanceof CommercialEntitlementError || err instanceof ProvisioningOrchestrationError) &&
        err.httpStatus === 402
    );
    assert.equal(h.db.provisioningRuns.length, 0);

    // Step 7: Initialize Paystack hosted checkout via HTTP
    const initPayRes = await api(
      'POST',
      `/customer/commercial/entitlements/${entitlementId}/payments/initialize`,
      { provider: 'paystack', idempotencyKey: 'e2e-pay-init-001' },
      custHeaders
    );
    assert.equal(initPayRes.status, 201);
    assert.ok(String(initPayRes.data.authorizationUrl).startsWith('https://checkout.sandbox.paystack.example/'));
    const paymentReference = String((initPayRes.data.transaction as Record<string, unknown>).reference);

    // Step 8: Independent server-side payment verification via HTTP
    const verifyPayRes = await api(
      'POST',
      `/customer/commercial/entitlements/${entitlementId}/payments/verify`,
      { provider: 'paystack', paymentReference },
      custHeaders
    );
    assert.equal(verifyPayRes.status, 200);
    assert.equal(verifyPayRes.data.settlementStatus, 'verified');
    assert.equal(verifyPayRes.data.entitlementStatus, 'active');

    // Step 9: Check customer payment-status read endpoint confirms official receipt & active recurring subscription
    const statusRes = await api(
      'GET',
      `/customer/commercial/entitlements/${entitlementId}/payment-status`,
      undefined,
      custHeaders
    );
    assert.equal(statusRes.status, 200);
    assert.equal((statusRes.data.invoice as Record<string, unknown>).status, 'paid');
    assert.equal((statusRes.data.receipts as unknown[]).length, 1);
    assert.equal((statusRes.data.subscription as Record<string, unknown>).status, 'active');

    // Step 10: Execute Provisioning Orchestrator -> CS-IIME -> Post-provisioning verification -> School activation
    const activeEntitlement = (await h.entitlementService.getEntitlementStatusForCustomer(entitlementId, customerId)).entitlement;
    const provisioned = await h.orchestrator.executeCoordinatedSchoolProvisioning(adminPrincipal, {
      idempotencyKey: 'e2e-provision-final-001',
      onboardingApplicationId: appObj.id,
      customerId,
      schoolId: SCHOOL_ID,
      applicationInstanceId: INSTANCE_ID,
      institutionalVerificationStatus: appObj.verificationStatus,
      iiapeProfile: {
        id: profileObj.id,
        version: profileObj.currentVersion,
        lifecycleState: profileObj.lifecycleState,
        deploymentTarget: profileObj.deploymentTarget,
        databaseProvider: profileObj.databaseProvider,
        databaseIsolationModel: profileObj.databaseIsolationModel,
        createProject: Boolean(profileObj.profileSnapshot.createProject),
        compositionHash: profileObj.compositionHash,
        connectionBudget: profileObj.connectionBudget
      },
      commercialEntitlement: {
        id: activeEntitlement.id,
        customerId: activeEntitlement.customerId,
        onboardingApplicationId: activeEntitlement.onboardingApplicationId,
        iiapeProfileId: activeEntitlement.iiapeProfileId,
        iiapeProfileVersion: activeEntitlement.iiapeProfileVersion,
        compositionHash: activeEntitlement.compositionHash,
        expectedSnapshotHash: snapshotHash,
        agreementStatus: activeEntitlement.agreementStatus,
        settlementStatus: activeEntitlement.settlementStatus,
        entitlementStatus: activeEntitlement.entitlementStatus,
        paymentReference: activeEntitlement.paymentReference,
        zeroPaymentAuthorizedBy: activeEntitlement.zeroPaymentAuthorizedBy
      },
      requestedFeatures: ['school_administration', 'accounts_billing'],
      callbacks: makeStandardProvisioningCallbacks()
    });
    assert.equal(provisioned.lifecycleState, 'ACTIVATE');
    assert.equal(provisioned.activationStatus, 'active');
    assert.ok(provisioned.runId);

    // Final invariant check: live PSP payments remain disabled fail-closed
    assert.equal(h.gateway.evaluateReadiness().liveFlagEnabled, false);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

// ============================================================================
// ADDITIONAL GROUP B & C — PAYMENT ISOLATION, CROSS-TENANT REUSE & EXPIRY
// ============================================================================
test('Group B/C Addendum: Rejects wrong invoice reference, wrong customer, wrong application, cross-tenant payment reuse, expired checkout, and expired entitlement', async () => {
  const h = await createHarness();
  const seededA = await h.seedVerifiedApplicationAndApprovedIiape('alpha@schoola.edu.ng', false);
  const seededB = await h.seedVerifiedApplicationAndApprovedIiape('beta@schoolb.edu.ng', false);

  const propA = await h.entitlementService.createCommercialProposal({
    onboardingApplicationId: seededA.app.id,
    customerId: seededA.customer.id,
    iiapeProfileId: seededA.profile.id,
    iiapeProfileVersion: seededA.profile.currentVersion,
    planId: h.activePlanId,
    billingPeriod: 'annual',
    currency: 'NGN',
    termsSummary: 'Alpha Academy Annual Terms'
  });
  const accA = await h.entitlementService.acceptCommercialAgreement(propA.id, seededA.customer.id, seededA.customer.email);
  const initA = await h.entitlementService.initializeEntitlementPayment({
    entitlementId: accA.id,
    customerId: seededA.customer.id,
    customerEmail: seededA.customer.email,
    callbackUrl: 'https://curriculumserver.com.ng/onboarding/payment-return',
    provider: 'paystack',
    idempotencyKey: 'iso-pay-a-1'
  });

  // 1. Wrong invoice reference rejected explicitly
  await assert.rejects(
    () =>
      h.entitlementService.verifyPaymentAndActivateEntitlement({
        entitlementId: accA.id,
        customerId: seededA.customer.id,
        paymentReference: initA.transaction.reference,
        provider: 'paystack',
        expectedInvoiceReference: 'INV-WRONG-999999'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'INVOICE_REFERENCE_MISMATCH' && err.httpStatus === 422
  );

  // 2. Wrong customer rejected explicitly (IDOR protection)
  await assert.rejects(
    () =>
      h.entitlementService.verifyPaymentAndActivateEntitlement({
        entitlementId: accA.id,
        customerId: seededB.customer.id,
        paymentReference: initA.transaction.reference,
        provider: 'paystack'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'CUSTOMER_MISMATCH' && err.httpStatus === 403
  );

  // 3. Wrong school application rejected explicitly
  await assert.rejects(
    () =>
      h.entitlementService.verifyPaymentAndActivateEntitlement({
        entitlementId: accA.id,
        customerId: seededA.customer.id,
        paymentReference: initA.transaction.reference,
        provider: 'paystack',
        expectedOnboardingApplicationId: seededB.app.id
      }),
    (err: unknown) =>
      err instanceof CommercialEntitlementError && err.code === 'ENTITLEMENT_INSTITUTION_MISMATCH' && err.httpStatus === 403
  );

  // Settle A legitimately
  const activeA = await h.entitlementService.verifyPaymentAndActivateEntitlement({
    entitlementId: accA.id,
    customerId: seededA.customer.id,
    paymentReference: initA.transaction.reference,
    provider: 'paystack',
    expectedInvoiceReference: accA.invoiceReference || undefined,
    expectedOnboardingApplicationId: seededA.app.id
  });
  assert.equal(activeA.entitlementStatus, 'active');

  // 4. Cross-tenant reuse of School A's payment reference on School B's entitlement MUST fail closed
  const propB = await h.entitlementService.createCommercialProposal({
    onboardingApplicationId: seededB.app.id,
    customerId: seededB.customer.id,
    iiapeProfileId: seededB.profile.id,
    iiapeProfileVersion: seededB.profile.currentVersion,
    planId: h.activePlanId,
    billingPeriod: 'annual',
    currency: 'NGN',
    termsSummary: 'Beta College Annual Terms'
  });
  const accB = await h.entitlementService.acceptCommercialAgreement(propB.id, seededB.customer.id, seededB.customer.email);
  await assert.rejects(
    () =>
      h.entitlementService.verifyPaymentAndActivateEntitlement({
        entitlementId: accB.id,
        customerId: seededB.customer.id,
        paymentReference: initA.transaction.reference,
        provider: 'paystack'
      }),
    (err: unknown) =>
      err instanceof CommercialEntitlementError && err.code === 'PAYMENT_REFERENCE_ALREADY_USED' && err.httpStatus === 409
  );

  // 5. Abandoned / expired checkout does NOT activate entitlement
  await assert.rejects(
    () =>
      h.entitlementService.verifyPaymentAndActivateEntitlement(
        {
          entitlementId: accB.id,
          customerId: seededB.customer.id,
          paymentReference: 'CS-EXPIRED-REF-001',
          provider: 'paystack'
        },
        {
          verifySettlement: async () => ({
            verified: false,
            status: 'expired',
            failureReason: 'Hosted checkout session expired before customer completed payment.'
          })
        }
      ),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'PAYMENT_EXPIRED' && err.httpStatus === 402
  );
  const statusB = await h.entitlementService.getEntitlementStatusForCustomer(accB.id, seededB.customer.id);
  assert.equal(statusB.entitlement.settlementStatus, 'expired');
  assert.notEqual(statusB.entitlement.entitlementStatus, 'active');

  // 6. Expired zero-payment / settlement entitlement blocks provisioning gate fail-closed
  const rowA = h.db.entitlements.find(e => e.id === activeA.id)!;
  rowA.settlement_expires_at = new Date(Date.now() - 60_000).toISOString();
  await assert.rejects(
    () =>
      h.entitlementService.assertProvisioningEntitlementValid({
        entitlementId: activeA.id,
        customerId: seededA.customer.id,
        onboardingApplicationId: seededA.app.id,
        iiapeProfileId: seededA.profile.id,
        iiapeProfileVersion: seededA.profile.currentVersion,
        compositionHash: seededA.compositionHash
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'PAYMENT_EXPIRED' && err.httpStatus === 402
  );
});

// ============================================================================
// ADDITIONAL GROUP D — /api/v1/schools/provision VERIFICATION BOUNDARY WIRING
// ============================================================================
test('Group D Addendum: verifyCommercialAuthorization with live BillingRemediationEngine + CommercialEntitlementService blocks pending payment and allows verified settled entitlement', async () => {
  const h = await createHarness();
  const seeded = await h.seedVerifiedApplicationAndApprovedIiape('direct@provision.edu.ng', false);

  const prop = await h.entitlementService.createCommercialProposal({
    onboardingApplicationId: seeded.app.id,
    customerId: seeded.customer.id,
    iiapeProfileId: seeded.profile.id,
    iiapeProfileVersion: seeded.profile.currentVersion,
    planId: h.activePlanId,
    billingPeriod: 'annual',
    currency: 'NGN',
    termsSummary: 'Direct Provision School Annual Terms'
  });
  const acc = await h.entitlementService.acceptCommercialAgreement(prop.id, seeded.customer.id, seeded.customer.email);
  const init = await h.entitlementService.initializeEntitlementPayment({
    entitlementId: acc.id,
    customerId: seeded.customer.id,
    customerEmail: seeded.customer.email,
    callbackUrl: 'https://curriculumserver.com.ng/onboarding/payment-return',
    provider: 'paystack',
    idempotencyKey: 'direct-prov-pay-1'
  });

  const catalog = h.commercialEngine.getPublicCommercialCatalog();
  const matchedPlan = catalog.publicPlans.find(p => p.planId === h.activePlanId) || catalog.publicPlans[0];
  const baseReq = {
    school: {
      name: 'Direct Provision School',
      displayName: 'Direct Provision School',
      shortName: 'DPS',
      slug: 'direct-provision-school',
      schoolType: 'secondary' as const,
      country: 'Nigeria',
      stateProvince: 'Lagos',
      city: 'Ikeja',
      physicalAddress: '10 Allen Avenue',
      officialContactEmail: 'direct@provision.edu.ng',
      telephone: '+2348091112233'
    },
    configuration: {
      timeZone: 'Africa/Lagos',
      currency: 'NGN',
      language: 'en',
      academicSession: '2026-2027',
      academicTermStructure: [{ name: 'First Term', startMonth: 9, endMonth: 12 }],
      educationLevels: ['Secondary'],
      gradingConfiguration: { maximumScore: 100 }
    },
    administrator: { fullName: 'Mrs. Grace Obi', email: 'admin@provision.edu.ng' },
    applicationId: 'app_curriculum_flow',
    architecture: 'shared_database' as const,
    templateId: 'school-standard',
    templateVersion: '1',
    enabledFeatures: ['feat_school_administration_identity'],
    commercial: {
      commercialModel: 'annual' as const,
      planReference: h.activePlanId,
      serviceId: matchedPlan?.serviceId,
      priceBookVersionId: catalog.priceBookVersionId || undefined,
      priceReference: catalog.versionCode || 'PB-PUBLISHED',
      currency: 'NGN',
      billingInterval: 'year' as const,
      paymentReference: init.transaction.reference,
      paymentProvider: 'paystack'
    },
    deployment: {}
  };

  const makeDeps = () => ({
    priceBookAuthority: h.commercialEngine,
    requirePaymentOrDeferredAuthorization: true,
    verifyBackendPayment: async ({ paymentReference, currency }: { paymentReference: string; currency: string }) => {
      const tx = h.billingEngine.getTransactionByReference(paymentReference);
      if (!tx) return { settled: false, reference: paymentReference, reason: 'Not found' };
      if (tx.status === 'pending') return { settled: false, reference: paymentReference, provider: tx.provider, currency: tx.currency, reason: 'Pending' };
      if (tx.status !== 'settled') return { settled: false, reference: paymentReference, provider: tx.provider, currency: tx.currency, reason: tx.status };
      if (tx.currency.toUpperCase() !== currency.toUpperCase()) {
        return { settled: false, reference: paymentReference, provider: tx.provider, currency: tx.currency, reason: 'Currency mismatch' };
      }
      const receipts = h.billingEngine.getReceiptsForInvoice(tx.invoiceId);
      return { settled: true, reference: paymentReference, provider: tx.provider, settledAmountMinor: tx.amountMinor, currency: tx.currency, receiptNumber: receipts[0]?.receiptNumber };
    },
    assertCommercialEntitlement: async () => {
      try {
        const verified = await h.entitlementService.assertProvisioningEntitlementValid({
          entitlementId: acc.id,
          customerId: seeded.customer.id,
          onboardingApplicationId: seeded.app.id,
          iiapeProfileId: seeded.profile.id,
          iiapeProfileVersion: seeded.profile.currentVersion,
          compositionHash: seeded.compositionHash
        });
        return { valid: true, entitlementId: verified.id };
      } catch (err) {
        if (err instanceof CommercialEntitlementError) {
          return { valid: false, httpStatus: err.httpStatus, code: err.code, reason: err.message };
        }
        throw err;
      }
    }
  });

  // 1. Before settlement: pending transaction MUST block fail-closed (402)
  const pendingEval = await verifyCommercialAuthorization(baseReq, makeDeps(), baseReq);
  assert.equal(pendingEval.authorized, false);
  assert.equal(pendingEval.httpStatus, 402);

  // 2. After independent verification & entitlement activation: succeeds with receipt evidence
  await h.entitlementService.verifyPaymentAndActivateEntitlement({
    entitlementId: acc.id,
    customerId: seeded.customer.id,
    paymentReference: init.transaction.reference,
    provider: 'paystack'
  });
  const settledEval = await verifyCommercialAuthorization(baseReq, makeDeps(), baseReq);
  assert.equal(settledEval.authorized, true, `Expected authorized=true, got ${settledEval.code}: ${settledEval.message}`);
  assert.equal(settledEval.status, 'verified_paid');
  assert.ok(settledEval.evidence.receiptNumber);
});

// ============================================================================
// ADDITIONAL GROUP E — CFIPRE ZERO-PAYMENT EXCEPTION & INTERNAL APPROVAL REJECTION
// ============================================================================
test('Group E Addendum: CFIPRE accepts Platform-Admin zero-payment exception and blocks provisioning fail-closed if internal approval is rejected', async () => {
  const h = await createHarness();
  const seeded = await h.seedVerifiedApplicationAndApprovedIiape('gov@pilot.edu.ng', true);

  const prop = await h.entitlementService.createCommercialProposal({
    onboardingApplicationId: seeded.app.id,
    customerId: seeded.customer.id,
    iiapeProfileId: seeded.profile.id,
    iiapeProfileVersion: seeded.profile.currentVersion,
    planId: h.activePlanId,
    billingPeriod: 'zero_payment',
    currency: 'NGN',
    termsSummary: 'Authorized Government Pilot Zero-Payment Exception'
  });
  const accepted = await h.entitlementService.acceptCommercialAgreement(prop.id, seeded.customer.id, seeded.customer.email);
  const zeroAuthorized = await h.entitlementService.authorizeZeroPaymentArrangement({
    entitlementId: accepted.id,
    authorizedByPlatformAdmin: 'director@curriculumserver.com.ng',
    actorRole: 'super_admin',
    reason: 'Approved 90-day government pilot deployment with full audit record',
    policyCode: 'GOV_PILOT_ZERO_PAY',
    policyAllowsZeroPayment: true,
    expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString()
  });
  assert.equal(zeroAuthorized.settlementStatus, 'zero_payment_authorized');

  const cfipreService = new CfipreAiIntelligenceService({
    commercialEngine: h.commercialEngine,
    commercialEntitlementVerifier: {
      verifyCommercialEntitlement: async ({ commercialEntitlementId }) => {
        if (!commercialEntitlementId) {
          return { authorized: false, code: 'ENTITLEMENT_NOT_FOUND', httpStatus: 402, reason: 'Missing entitlement' };
        }
        const verified = await h.entitlementService.assertProvisioningEntitlementValid({
          entitlementId: commercialEntitlementId,
          customerId: seeded.customer.id,
          onboardingApplicationId: seeded.app.id,
          iiapeProfileId: seeded.profile.id,
          iiapeProfileVersion: seeded.profile.currentVersion,
          compositionHash: seeded.compositionHash
        });
        return {
          authorized: true,
          entitlementId: verified.id,
          invoiceReference: verified.invoiceReference,
          paymentReference: verified.paymentReference,
          snapshotHash: String(verified.proposal.commercialSnapshotHash || ''),
          mode: 'authorized_zero_payment',
          verifiedAt: verified.settlementVerifiedAt
        };
      }
    },
    orchestratorHook: {
      notifyProvisioningRun: async () => ({ orchestratorRunId: `orch-zero-${randomUUID().slice(0, 8)}` })
    }
  });

  const actor = {
    authenticated: true,
    userId: seeded.customer.id,
    email: seeded.customer.email,
    customerId: seeded.customer.id,
    tenantId: TENANT_ID,
    schoolId: SCHOOL_ID,
    role: 'customer_owner',
    isPlatformAdmin: false
  };
  const created = cfipreService.createSession(actor, { applicationInstanceId: INSTANCE_ID });
  const msg = await cfipreService.processMessage(created.sessionId, actor, {
    message: 'Federal Pilot School needs a dedicated Cloud SQL database for 3500 students with Administration and Academics.',
    inputMode: 'text'
  });
  const dedicatedOpt =
    msg.session.evaluatedOptions.find(o => o.requiresInternalHumanApproval) ?? msg.session.evaluatedOptions[0];
  assert.ok(dedicatedOpt);
  const selected = cfipreService.selectOption(created.sessionId, actor, dedicatedOpt.optionId);
  cfipreService.recordCustomerApproval(created.sessionId, actor, {
    decision: 'APPROVE_AND_PROCEED',
    expectedSnapshotHash: selected.session.activeSnapshotHash!,
    interactionChannel: 'authenticated_ui_action'
  });

  // Valid zero-payment exception passes financial gate and queues for internal human approval
  const queued = await cfipreService.submitApprovedProvisioning(created.sessionId, actor, {
    commercialEntitlementId: zeroAuthorized.id,
    commercialSnapshotHash: String(zeroAuthorized.proposal.commercialSnapshotHash)
  });
  assert.equal(queued.commercialStages.paymentSettlement, 'zero_payment_authorized');
  assert.equal(queued.commercialStages.internalPlatformAdminApproval, 'pending_internal_approval');
  assert.equal(queued.commercialStages.provisioningAuthorization, 'awaiting_internal_approval');

  // Platform Admin rejects internal governance approval -> provisioningAuthorization becomes 'blocked' and submission fails closed (403)
  const rejected = cfipreService.recordInternalHumanApproval(
    created.sessionId,
    { ...actor, userId: PLATFORM_ADMIN_ID, role: 'super_admin', isPlatformAdmin: true },
    { decision: 'rejected', note: 'Insufficient dedicated capacity approval' }
  );
  assert.equal(rejected.commercialStages.internalPlatformAdminApproval, 'rejected');
  assert.equal(rejected.commercialStages.provisioningAuthorization, 'blocked');
  await assert.rejects(
    () =>
      cfipreService.submitApprovedProvisioning(created.sessionId, actor, {
        commercialEntitlementId: zeroAuthorized.id,
        commercialSnapshotHash: String(zeroAuthorized.proposal.commercialSnapshotHash)
      }),
    (err: unknown) => {
      const e = err as { code?: string; httpStatus?: number };
      return e.code === 'PROVISIONING_BLOCKED' && e.httpStatus === 403;
    }
  );
});

// ============================================================================
// PHASE 7 — SUBSCRIPTION & RECURRING BILLING LIFECYCLE RECONCILIATION
// ============================================================================
test('Phase 7: Commercial entitlement activation establishes recurring subscription lifecycle (separate setup/recurring, renewal, grace period without auto-termination, suspension, reactivation, cancellation)', async () => {
  const h = await createHarness();
  const seeded = await h.seedVerifiedApplicationAndApprovedIiape('finance@horizon.edu.ng', false);

  const prop = await h.entitlementService.createCommercialProposal({
    onboardingApplicationId: seeded.app.id,
    customerId: seeded.customer.id,
    iiapeProfileId: seeded.profile.id,
    iiapeProfileVersion: seeded.profile.currentVersion,
    planId: h.activePlanId,
    billingPeriod: 'monthly',
    currency: 'NGN',
    termsSummary: 'Horizon Monthly Subscription Terms'
  });
  const acc = await h.entitlementService.acceptCommercialAgreement(prop.id, seeded.customer.id, seeded.customer.email);
  const init = await h.entitlementService.initializeEntitlementPayment({
    entitlementId: acc.id,
    customerId: seeded.customer.id,
    customerEmail: seeded.customer.email,
    callbackUrl: 'https://curriculumserver.com.ng/onboarding/payment-return',
    provider: 'paystack',
    idempotencyKey: 'sub-life-init-1'
  });

  // Verify initial onboarding invoice explicitly distinguishes setup vs recurring charges
  assert.ok(init.invoice.lineItems.some(li => li.category === 'subscription'));
  if (prop.setupAmountMinor > 0) {
    assert.ok(init.invoice.lineItems.some(li => li.category === 'software_acquisition'));
  }

  // Independently verify initial payment -> subscription becomes active with start date & nextBillingDate
  await h.entitlementService.verifyPaymentAndActivateEntitlement({
    entitlementId: acc.id,
    customerId: seeded.customer.id,
    paymentReference: init.transaction.reference,
    provider: 'paystack'
  });

  const statusAfterPay = await h.entitlementService.getEntitlementStatusForCustomer(acc.id, seeded.customer.id);
  const sub = statusAfterPay.subscription;
  assert.ok(sub, 'Verified commercial entitlement settlement MUST establish an active recurring subscription');
  assert.equal(sub.status, 'active');
  assert.equal(sub.interval, 'monthly');
  assert.ok(sub.commencementDate);
  assert.ok(sub.nextBillingDate > sub.commencementDate);

  // 1. Scheduled recurring billing cycle generates renewal invoice idempotently (no duplicate on re-run)
  const renewalDate = sub.nextBillingDate;
  const run1 = h.billingEngine.runRecurringBillingCycle(renewalDate);
  assert.equal(run1.invoicesGenerated, 1);
  const renewalInvoiceId = run1.generatedInvoiceIds[0];
  const renewalInvoice = h.billingEngine.getInvoiceById(renewalInvoiceId)!;
  assert.equal(renewalInvoice.status, 'open');
  const run1Repeat = h.billingEngine.runRecurringBillingCycle(renewalDate);
  assert.equal(run1Repeat.invoicesGenerated, 0, 'Idempotent billing run MUST NEVER duplicate renewal invoices');

  // 2. Payment failure enters grace period — NEVER immediately terminates or suspends active school!
  const failure = h.billingEngine.recordSubscriptionPaymentFailure({
    tenantId: sub.tenantId,
    subscriptionId: sub.id,
    obligationId: renewalInvoice.obligationId,
    failureCategory: 'transient_provider_error',
    providerErrorCode: 'GATEWAY_TIMEOUT',
    occurredAt: `${renewalDate}T12:00:00.000Z`
  });
  assert.equal(failure.immediatelySuspended, false);
  assert.equal(failure.subscription.status, 'grace_period');
  assert.ok(failure.subscription.graceExpiresAt);

  // 3. After grace period expires, billing cycle suspends subscription cleanly (non-destructive)
  const postGraceDate = new Date(Date.parse(failure.subscription.graceExpiresAt!) + 2 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const suspensionRun = h.billingEngine.runRecurringBillingCycle(postGraceDate);
  assert.equal(suspensionRun.suspensionsApplied, 1);
  assert.equal(h.billingEngine.getSubscriptionsForTenant(sub.tenantId)[0].status, 'suspended');

  // 4. Verified payment of overdue renewal invoice reactivates the suspended subscription
  const renewalInit = await h.billingEngine.initializePayment({
    tenantId: sub.tenantId,
    obligationId: renewalInvoice.obligationId,
    provider: 'paystack',
    customerEmail: seeded.customer.email,
    idempotencyKey: 'renewal-reactivate-001',
    callbackUrl: 'https://curriculumserver.com.ng/onboarding/payment-return'
  });
  const renewalSettled = await h.billingEngine.verifyAndSettlePayment({
    tenantId: sub.tenantId,
    reference: renewalInit.transaction.reference
  });
  assert.equal(renewalSettled.status, 'settled');
  const reactivatedSub = h.billingEngine.getSubscriptionsForTenant(sub.tenantId)[0];
  assert.equal(reactivatedSub.status, 'active');
  assert.ok(reactivatedSub.reactivatedAt);

  // 5. Explicit cancellation disables auto-renewal cleanly
  const cancelled = h.billingEngine.cancelSubscription({
    tenantId: sub.tenantId,
    subscriptionId: sub.id,
    reason: 'School opted out at end of academic session',
    actorId: seeded.customer.id
  });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.autoRenew, false);
  assert.ok(cancelled.cancelledAt);
});

