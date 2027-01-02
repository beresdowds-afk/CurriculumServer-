/**
 * Curriculum Server School Instance Billing & Payments Runtime (CSIBPR) Core Service
 *
 * Enforces every non-negotiable architectural & security boundary:
 *   1. ONE SCHOOL INSTANCE = ONE DEDICATED RUNTIME:
 *      Locked at instantiation to a single `CsibprSchoolInstanceIdentity`.
 *      Refuses any request targeting another tenant/school/instance.
 *   2. ZERO PLATFORM BILLING CONFLATION:
 *      Never touches `billing.*` or `curriculum-payment-provider-provisioner`.
 *   3. SCME / SECRET MANAGER ONLY CREDENTIALS:
 *      Discovers only authorized providers provisioned for THIS school and leases
 *      credentials strictly server-side per provider operation.
 *   4. NEVER TRUST FRONTEND PAYMENT STATUS:
 *      Payment initiation always creates `initialized`; only independent provider
 *      verification transitions a transaction to `succeeded` and settles the invoice.
 *   5. VERIFIED, IDEMPOTENT WEBHOOKS:
 *      Raw-body HMAC signature verification precedes JSON parsing; duplicate events
 *      are ignored safely; settlement triggers independent provider verification.
 *   6. F20 GENERAL LEDGER INTEGRATION (NO DUPLICATE LEDGER):
 *      Posts balanced double-entry journals via `F20AccountingPort` with durable
 *      retryable outbox resilience when F20 is temporarily unreachable.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  CSIBPR_API_PREFIX,
  CSIBPR_CONTRACT_VERSION,
  CSIBPR_LOGICAL_WORKLOAD,
  type CsibprAuditEvent,
  type CsibprAuthorizedProviderRecord,
  type CsibprBillingCategory,
  type CsibprBillingSummaryReport,
  type CsibprF20AccountingOutboxEvent,
  type CsibprInvoiceStatus,
  type CsibprPaymentTransaction,
  type CsibprProviderCode,
  type CsibprReconciliationEntry,
  type CsibprReconciliationRunSummary,
  type CsibprRuntimeReadinessReport,
  type CsibprSchoolInstanceIdentity,
  type CsibprSchoolInvoice,
  type CsibprWebhookEventRecord
} from '../../packages/shared-types/src/csibpr';
import {
  createAuthorizedPrincipal,
  type AuthorizedPrincipal
} from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import {
  createVerifiedTenantPrincipal,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import type { F20AccountingPort, F20JournalLineInput } from '../payroll/payrollF20Bridge';
import { assertNoRawPaymentSecrets } from '../schoolFinance/f20PaymentProvisioningBridge';
import {
  assertDedicatedSchoolRuntimeServiceAccount,
  assertNoProvisionerSigningKey,
  assertTenantScopedRuntimeSecretVersion
} from '../schoolPaymentRuntime/schoolPaymentIdentityResolver';
import type { PaymentProviderCredentialBundle, SecretManager } from '../security/googleRuntimeAuth';
import {
  CSIBPR_PROVIDER_CAPABILITIES,
  CsibprProviderAdapterRegistry,
  CsibprProviderError,
  type CsibprHealthCheckResult
} from './csibprProviderAdapters';
import type { CsibprRepository } from './csibprRepository';

export class CsibprError extends Error {
  constructor(
    public readonly code:
      | 'SCHOOL_INSTANCE_IDENTITY_MISMATCH'
      | 'UNAUTHORIZED_ACTION'
      | 'VALIDATION_ERROR'
      | 'NOT_FOUND'
      | 'CONFLICT'
      | 'PROVIDER_NOT_AUTHORIZED'
      | 'NO_AUTHORIZED_PROVIDER'
      | 'CAPABILITY_NOT_SUPPORTED'
      | 'WEBHOOK_SIGNATURE_INVALID'
      | 'AMOUNT_OR_CURRENCY_MISMATCH'
      | 'REFUND_EXCEEDS_ELIGIBLE'
      | 'PROVIDER_EXECUTION_FAILED',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'CsibprError';
  }
}

export interface CsibprProviderConfigPort {
  listAuthorizedProviders(identity: CsibprSchoolInstanceIdentity): Promise<readonly CsibprAuthorizedProviderRecord[]>;
  leaseServerSideCredentials(
    identity: CsibprSchoolInstanceIdentity,
    providerCode: CsibprProviderCode,
    correlationId: string
  ): Promise<PaymentProviderCredentialBundle | null>;
}

/**
 * Secret-Manager-backed provider credential loader for a dedicated school CSIBPR runtime.
 * Validates every secret resource name against this school's exact tenant/project scope
 * (`projects/{projectId}/secrets/curriculum-payment-{tenantId}-{provider}/versions/...`).
 */
export class SecretManagerCsibprProviderConfigPort implements CsibprProviderConfigPort {
  constructor(
    private readonly secretManager: SecretManager,
    private readonly listProvisionedRecords: (
      identity: CsibprSchoolInstanceIdentity
    ) => Promise<readonly CsibprAuthorizedProviderRecord[]>
  ) {}

  async listAuthorizedProviders(
    identity: CsibprSchoolInstanceIdentity
  ): Promise<readonly CsibprAuthorizedProviderRecord[]> {
    return this.listProvisionedRecords(identity);
  }

  async leaseServerSideCredentials(
    identity: CsibprSchoolInstanceIdentity,
    providerCode: CsibprProviderCode
  ): Promise<PaymentProviderCredentialBundle | null> {
    const providers = await this.listProvisionedRecords(identity);
    const matched = providers.find(
      p => p.providerCode === providerCode && p.enabled && p.credentialStatus === 'active'
    );
    if (!matched || !matched.secretVersionRef) {
      return null;
    }
    if (
      providerCode === 'paystack' ||
      providerCode === 'flutterwave' ||
      providerCode === 'opay' ||
      providerCode === 'interswitch'
    ) {
      assertTenantScopedRuntimeSecretVersion(
        matched.secretVersionRef,
        identity.projectId,
        identity.tenantId,
        providerCode
      );
    } else {
      const expectedPrefix = `projects/${identity.projectId}/secrets/curriculum-payment-${identity.tenantId.toLowerCase()}-${providerCode}`;
      if (!matched.secretVersionRef.toLowerCase().startsWith(expectedPrefix)) {
        throw new CsibprError(
          'SCHOOL_INSTANCE_IDENTITY_MISMATCH',
          `${providerCode} secret version reference does not belong to this school instance.`,
          403
        );
      }
    }
    const raw = await this.secretManager.readSecretVersion(matched.secretVersionRef);
    const parsed = JSON.parse(raw) as PaymentProviderCredentialBundle;
    return parsed;
  }
}

export class FailClosedCsibprProviderConfigPort implements CsibprProviderConfigPort {
  async listAuthorizedProviders(): Promise<readonly CsibprAuthorizedProviderRecord[]> {
    return [];
  }

  async leaseServerSideCredentials(): Promise<PaymentProviderCredentialBundle | null> {
    return null;
  }
}

export interface CsibprServiceOptions {
  readonly identity: CsibprSchoolInstanceIdentity;
  readonly repository: CsibprRepository;
  readonly providerConfigPort?: CsibprProviderConfigPort;
  readonly adapterRegistry?: CsibprProviderAdapterRegistry;
  readonly f20AccountingPort?: F20AccountingPort;
  readonly env?: NodeJS.ProcessEnv;
}

const F20_ACCOUNT_CASH_BANK = '1010';
const F20_ACCOUNT_RECEIVABLE = '1100';
const F20_ACCOUNT_REVENUE = '4000';

function buildBalancedBillingJournal(input: {
  eventType: CsibprF20AccountingOutboxEvent['eventType'];
  amountMinor: number;
  description: string;
}): F20JournalLineInput[] {
  switch (input.eventType) {
    case 'invoice_issued':
      return [
        { accountCode: F20_ACCOUNT_RECEIVABLE, debitMinor: input.amountMinor, creditMinor: 0, description: input.description },
        { accountCode: F20_ACCOUNT_REVENUE, debitMinor: 0, creditMinor: input.amountMinor, description: input.description }
      ];
    case 'payment_settled':
      return [
        { accountCode: F20_ACCOUNT_CASH_BANK, debitMinor: input.amountMinor, creditMinor: 0, description: input.description },
        { accountCode: F20_ACCOUNT_RECEIVABLE, debitMinor: 0, creditMinor: input.amountMinor, description: input.description }
      ];
    case 'payment_refunded':
    case 'payment_reversed':
      return [
        { accountCode: F20_ACCOUNT_RECEIVABLE, debitMinor: input.amountMinor, creditMinor: 0, description: input.description },
        { accountCode: F20_ACCOUNT_CASH_BANK, debitMinor: 0, creditMinor: input.amountMinor, description: input.description }
      ];
  }
}

export class CsibprService {
  readonly identity: CsibprSchoolInstanceIdentity;
  private readonly repository: CsibprRepository;
  private readonly providerConfigPort: CsibprProviderConfigPort;
  private readonly adapterRegistry: CsibprProviderAdapterRegistry;
  private readonly f20AccountingPort?: F20AccountingPort;

  constructor(options: CsibprServiceOptions) {
    // Hard boundary: refuse startup if central provisioner signing key is present
    assertNoProvisionerSigningKey(options.env ?? process.env);
    // Hard boundary: enforce dedicated per-school service account (rejects shared/central SAs)
    assertDedicatedSchoolRuntimeServiceAccount(
      options.identity.runtimeServiceAccountEmail,
      options.identity.projectId
    );

    this.identity = Object.freeze({ ...options.identity });
    this.repository = options.repository;
    this.providerConfigPort = options.providerConfigPort ?? new FailClosedCsibprProviderConfigPort();
    this.adapterRegistry = options.adapterRegistry ?? new CsibprProviderAdapterRegistry();
    this.f20AccountingPort = options.f20AccountingPort;
  }

  private assertSchoolBoundary(principal: VerifiedTenantPrincipal, requestedSchoolId?: string): void {
    if (principal.tenantId.toLowerCase() !== this.identity.tenantId.toLowerCase()) {
      throw new CsibprError(
        'SCHOOL_INSTANCE_IDENTITY_MISMATCH',
        'Authenticated tenant does not match this dedicated CSIBPR school instance.',
        403
      );
    }
    if (
      requestedSchoolId &&
      requestedSchoolId.toLowerCase() !== this.identity.schoolId.toLowerCase() &&
      requestedSchoolId.toLowerCase() !== this.identity.schoolInstanceId.toLowerCase()
    ) {
      throw new CsibprError(
        'SCHOOL_INSTANCE_IDENTITY_MISMATCH',
        'Requested schoolId does not match this dedicated CSIBPR school instance.',
        403
      );
    }
  }

  private assertAnyPermission(actor: AuthorizedPrincipal, permissions: readonly string[], actionLabel: string): void {
    const allowed = permissions.some(p => actor.hasPermission(p));
    if (!allowed) {
      throw new CsibprError(
        'UNAUTHORIZED_ACTION',
        `Actor lacks required PIAM/School IAM permission to ${actionLabel}.`,
        403
      );
    }
  }

  private buildInternalWebhookPrincipal(): VerifiedTenantPrincipal {
    const now = Math.floor(Date.now() / 1000);
    return createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId: this.identity.tenantId,
        appId: 'app_curriculum_flow',
        schoolName: this.identity.schoolSlug,
        subscriptionTier: 'standard',
        status: 'ACTIVE',
        databaseName: this.identity.databaseArchitecture,
        storageNamespace: `tenants/${this.identity.tenantId}`,
        issuer: 'csibpr-verified-webhook-runtime',
        audience: CSIBPR_LOGICAL_WORKLOAD,
        role: 'school_bursar',
        issuedAt: now,
        expiresAt: now + 120,
        tokenSignature: 'csibpr-internal-webhook-verified',
        permissions: [PERMISSIONS.payrollReconcile],
        userId: `csibpr-webhook:${this.identity.schoolInstanceId}`,
        applicationInstanceId: this.identity.schoolInstanceId
      }
    });
  }

  private async audit(
    principal: VerifiedTenantPrincipal,
    params: {
      actorUserId: string;
      actorRole: string;
      action: string;
      targetType: CsibprAuditEvent['targetType'];
      targetId: string;
      outcome: CsibprAuditEvent['outcome'];
      correlationId: string;
      details: Record<string, unknown>;
    }
  ): Promise<void> {
    await this.repository.appendAuditEvent(principal, {
      tenantId: this.identity.tenantId,
      schoolId: this.identity.schoolId,
      schoolInstanceId: this.identity.schoolInstanceId,
      ...params
    });
  }

  // =========================================================================
  // 1. READINESS, PROVIDERS & CAPABILITIES
  // =========================================================================

  async listAuthorizedProviders(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal
  ): Promise<CsibprAuthorizedProviderRecord[]> {
    this.assertSchoolBoundary(principal);
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollView, PERMISSIONS.payrollPaymentView, PERMISSIONS.schoolFinanceAccountingRead, PERMISSIONS.bursaryFeesManage],
      'view authorized school payment providers'
    );
    const providers = await this.providerConfigPort.listAuthorizedProviders(this.identity);
    return providers.map(p => ({
      ...p,
      webhookEndpointPath: `${CSIBPR_API_PREFIX}/webhooks/${p.providerCode}`,
      capabilities: CSIBPR_PROVIDER_CAPABILITIES[p.providerCode]
    }));
  }

  async evaluateReadiness(options?: { probeProviders?: boolean }): Promise<CsibprRuntimeReadinessReport> {
    const blockingReasons: string[] = [];
    let boundaryClean = true;
    try {
      assertNoProvisionerSigningKey(process.env);
    } catch (err) {
      boundaryClean = false;
      blockingReasons.push(err instanceof Error ? err.message : 'Provisioner signing key present.');
    }

    const dbReachable = await this.repository.ping();
    if (!dbReachable) {
      blockingReasons.push('School database connection failed health ping.');
    }

    let providers: readonly CsibprAuthorizedProviderRecord[] = [];
    let providerRegistryLoaded = true;
    try {
      providers = await this.providerConfigPort.listAuthorizedProviders(this.identity);
    } catch (err) {
      providerRegistryLoaded = false;
      blockingReasons.push(err instanceof Error ? err.message : 'Authorized provider discovery failed.');
    }

    if (options?.probeProviders) {
      for (const p of providers.filter(x => x.enabled && x.credentialStatus === 'active')) {
        const creds = await this.providerConfigPort.leaseServerSideCredentials(
          this.identity,
          p.providerCode,
          `readiness-${randomUUID()}`
        );
        if (creds) {
          const adapter = this.adapterRegistry.get(p.providerCode);
          if (adapter) {
            const health: CsibprHealthCheckResult = await adapter.healthCheck(creds, {
              correlationId: `readiness-${p.providerCode}`
            });
            if (!health.healthy) {
              blockingReasons.push(`Provider '${p.providerCode}' health check unhealthy: ${health.message}`);
            }
          }
        }
      }
    }

    return {
      service: CSIBPR_LOGICAL_WORKLOAD,
      contractVersion: CSIBPR_CONTRACT_VERSION,
      ready: boundaryClean && dbReachable && providerRegistryLoaded && blockingReasons.length === 0,
      identityLocked: true,
      schoolInstance: {
        tenantId: this.identity.tenantId,
        schoolId: this.identity.schoolId,
        schoolInstanceId: this.identity.schoolInstanceId,
        schoolSlug: this.identity.schoolSlug,
        runtimeServiceAccountEmail: this.identity.runtimeServiceAccountEmail,
        databaseArchitecture: this.identity.databaseArchitecture,
        providerEnvironment: this.identity.providerEnvironment
      },
      checks: {
        boundaryClean,
        identityVerified: true,
        databaseReachable: dbReachable,
        providerRegistryLoaded,
        f20AccountingBridgeConfigured: Boolean(this.f20AccountingPort)
      },
      authorizedProviders: providers.map(p => ({
        ...p,
        secretVersionRef: p.secretVersionRef ? '[CONFIGURED_IN_SECRET_MANAGER]' : null,
        webhookEndpointPath: `${CSIBPR_API_PREFIX}/webhooks/${p.providerCode}`,
        capabilities: CSIBPR_PROVIDER_CAPABILITIES[p.providerCode]
      })),
      blockingReasons,
      checkedAt: new Date().toISOString()
    };
  }

  // =========================================================================
  // 2. F21.1 — SCHOOL SERVICE BILLING & INVOICES
  // =========================================================================

  async createInvoice(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    input: {
      readonly invoiceNumber?: string;
      readonly payerType: CsibprSchoolInvoice['payerType'];
      readonly payerReferenceId: string;
      readonly payerName: string;
      readonly payerEmail?: string | null;
      readonly academicSession?: string | null;
      readonly academicTerm?: string | null;
      readonly currency?: string;
      readonly discountMinor?: number;
      readonly dueDate: string;
      readonly status?: 'draft' | 'issued';
      readonly lineItems: ReadonlyArray<{
        description: string;
        category: CsibprBillingCategory;
        quantity: number;
        unitAmountMinor: number;
      }>;
      readonly correlationId?: string;
    }
  ): Promise<{ invoice: CsibprSchoolInvoice; f20OutboxEvent: CsibprF20AccountingOutboxEvent | null }> {
    this.assertSchoolBoundary(principal);
    assertNoRawPaymentSecrets(input, 'createInvoice');
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollPrepare, PERMISSIONS.bursaryFeesManage, PERMISSIONS.schoolFinanceAccountingPost],
      'create school billing invoice'
    );

    if (!input.payerReferenceId?.trim() || !input.payerName?.trim()) {
      throw new CsibprError('VALIDATION_ERROR', 'payerReferenceId and payerName are required.', 400);
    }
    if (!Array.isArray(input.lineItems) || input.lineItems.length === 0) {
      throw new CsibprError('VALIDATION_ERROR', 'At least one invoice line item is required.', 400);
    }

    const currency = (input.currency || 'NGN').toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new CsibprError('VALIDATION_ERROR', 'Currency must be a 3-letter ISO code.', 400);
    }

    const computedLines = input.lineItems.map(l => {
      if (!l.description?.trim() || !Number.isInteger(l.quantity) || l.quantity <= 0 || !Number.isInteger(l.unitAmountMinor) || l.unitAmountMinor < 0) {
        throw new CsibprError('VALIDATION_ERROR', 'Invalid invoice line item quantity or unitAmountMinor.', 400);
      }
      return {
        id: randomUUID(),
        description: l.description.trim(),
        category: l.category,
        quantity: l.quantity,
        unitAmountMinor: l.unitAmountMinor,
        totalAmountMinor: l.quantity * l.unitAmountMinor
      };
    });

    const subtotalMinor = computedLines.reduce((acc, l) => acc + l.totalAmountMinor, 0);
    const discountMinor = input.discountMinor ?? 0;
    if (!Number.isInteger(discountMinor) || discountMinor < 0 || discountMinor > subtotalMinor) {
      throw new CsibprError('VALIDATION_ERROR', 'discountMinor must be between 0 and subtotalMinor.', 400);
    }
    const totalAmountMinor = subtotalMinor - discountMinor;
    const invoiceNumber =
      input.invoiceNumber?.trim() ||
      `INV-${this.identity.schoolSlug.toUpperCase().slice(0, 6)}-${Date.now().toString(36).toUpperCase()}`;
    const status: CsibprInvoiceStatus = input.status ?? 'issued';

    let invoice: CsibprSchoolInvoice;
    try {
      invoice = await this.repository.createInvoice(principal, {
        tenantId: this.identity.tenantId,
        schoolId: this.identity.schoolId,
        schoolInstanceId: this.identity.schoolInstanceId,
        invoiceNumber,
        payerType: input.payerType,
        payerReferenceId: input.payerReferenceId.trim(),
        payerName: input.payerName.trim(),
        payerEmail: input.payerEmail?.trim() || null,
        academicSession: input.academicSession?.trim() || null,
        academicTerm: input.academicTerm?.trim() || null,
        currency,
        subtotalMinor,
        discountMinor,
        totalAmountMinor,
        amountPaidMinor: 0,
        balanceDueMinor: totalAmountMinor,
        status,
        dueDate: input.dueDate,
        lineItems: computedLines,
        f20JournalEntryId: null,
        createdBy: actor.userId
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('DUPLICATE_INVOICE_NUMBER')) {
        throw new CsibprError('CONFLICT', `Invoice number '${invoiceNumber}' already exists.`, 409);
      }
      throw err;
    }

    const correlationId = input.correlationId || randomUUID();
    let f20OutboxEvent: CsibprF20AccountingOutboxEvent | null = null;
    if (status === 'issued' && totalAmountMinor > 0) {
      f20OutboxEvent = await this.dispatchF20Event(principal, {
        eventType: 'invoice_issued',
        idempotencyKey: `csibpr:invoice:${invoice.id}`,
        sourceReferenceId: invoice.invoiceNumber,
        amountMinor: totalAmountMinor,
        currency,
        description: `School Billing Invoice ${invoice.invoiceNumber} (${invoice.payerName})`,
        postedBy: actor.userId
      });
      if (f20OutboxEvent.f20JournalEntryId) {
        invoice = await this.repository.updateInvoicePaymentTotals(principal, this.identity.schoolId, invoice.id, {
          amountPaidMinor: 0,
          balanceDueMinor: totalAmountMinor,
          status,
          f20JournalEntryId: f20OutboxEvent.f20JournalEntryId
        });
      }
    }

    await this.audit(principal, {
      actorUserId: actor.userId,
      actorRole: actor.roles[0] || 'school_bursar',
      action: 'invoice.created',
      targetType: 'invoice',
      targetId: invoice.id,
      outcome: 'allowed',
      correlationId,
      details: { invoiceNumber: invoice.invoiceNumber, totalAmountMinor, currency, status }
    });

    return { invoice, f20OutboxEvent };
  }

  async listInvoices(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    filter?: { status?: CsibprInvoiceStatus; payerReferenceId?: string }
  ): Promise<CsibprSchoolInvoice[]> {
    this.assertSchoolBoundary(principal);
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollView, PERMISSIONS.bursaryFeesManage, PERMISSIONS.schoolFinanceAccountingRead],
      'list school billing invoices'
    );
    return this.repository.listInvoices(principal, this.identity.schoolId, filter);
  }

  async voidInvoice(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    invoiceId: string,
    reason: string
  ): Promise<CsibprSchoolInvoice> {
    this.assertSchoolBoundary(principal);
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollFinalize, PERMISSIONS.bursaryFeesManage, PERMISSIONS.schoolFinanceAccountingPost],
      'void school billing invoice'
    );
    const inv = await this.repository.getInvoiceById(principal, this.identity.schoolId, invoiceId);
    if (!inv) throw new CsibprError('NOT_FOUND', 'Invoice not found in this school instance.', 404);
    if (inv.amountPaidMinor > 0) {
      throw new CsibprError('CONFLICT', 'Cannot void an invoice that already has settled payments; issue a refund instead.', 409);
    }
    const updated = await this.repository.updateInvoicePaymentTotals(principal, this.identity.schoolId, invoiceId, {
      amountPaidMinor: 0,
      balanceDueMinor: 0,
      status: 'voided'
    });
    await this.audit(principal, {
      actorUserId: actor.userId,
      actorRole: actor.roles[0] || 'principal',
      action: 'invoice.voided',
      targetType: 'invoice',
      targetId: invoiceId,
      outcome: 'allowed',
      correlationId: randomUUID(),
      details: { reason: reason || 'Voided by authorized officer' }
    });
    return updated;
  }

  // =========================================================================
  // 3. F21.6 — PAYMENT COLLECTION, PRIMARY/FALLBACK ROUTING & VERIFICATION
  // =========================================================================

  private async resolveOrderedCandidateProviders(
    requestedProvider?: CsibprProviderCode,
    allowFallback = true
  ): Promise<CsibprAuthorizedProviderRecord[]> {
    const all = await this.providerConfigPort.listAuthorizedProviders(this.identity);
    const active = all.filter(p => p.enabled && p.credentialStatus === 'active');
    if (active.length === 0) {
      throw new CsibprError(
        'NO_AUTHORIZED_PROVIDER',
        'No active payment service provider is provisioned and authorized for this school instance.',
        503
      );
    }
    if (requestedProvider) {
      const explicit = active.find(p => p.providerCode === requestedProvider);
      if (!explicit) {
        throw new CsibprError(
          'PROVIDER_NOT_AUTHORIZED',
          `Payment provider '${requestedProvider}' is not provisioned and active for this school instance.`,
          403
        );
      }
      if (!allowFallback) return [explicit];
      const fallbacks = active
        .filter(p => p.providerCode !== requestedProvider)
        .sort((a, b) => a.fallbackPriority - b.fallbackPriority);
      return [explicit, ...fallbacks];
    }
    return [...active].sort((a, b) => {
      if (a.isPrimary && !b.isPrimary) return -1;
      if (!a.isPrimary && b.isPrimary) return 1;
      return a.fallbackPriority - b.fallbackPriority;
    });
  }

  async initiatePaymentCollection(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    input: {
      readonly invoiceId?: string | null;
      readonly amountMinor: number;
      readonly currency?: string;
      readonly payerEmail: string;
      readonly payerName: string;
      readonly narration?: string;
      readonly providerCode?: CsibprProviderCode;
      readonly allowFallback?: boolean;
      readonly idempotencyKey: string;
      readonly callbackUrl?: string;
      readonly correlationId?: string;
    }
  ): Promise<{ transaction: CsibprPaymentTransaction; idempotentReplay: boolean; fallbackUsed: boolean }> {
    this.assertSchoolBoundary(principal);
    assertNoRawPaymentSecrets(input, 'initiatePaymentCollection');
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollPaymentInitiate, PERMISSIONS.payrollPrepare, PERMISSIONS.bursaryFeesManage, PERMISSIONS.schoolFinanceAccountingPost],
      'initiate school payment collection'
    );

    if (!input.idempotencyKey?.trim()) {
      throw new CsibprError('VALIDATION_ERROR', 'idempotencyKey is required for payment initiation.', 400);
    }
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new CsibprError('VALIDATION_ERROR', 'amountMinor must be a positive integer.', 400);
    }
    if (!input.payerEmail?.includes('@')) {
      throw new CsibprError('VALIDATION_ERROR', 'A valid payerEmail is required.', 400);
    }

    // Strict Idempotency Replay Check
    const existing = await this.repository.findTransactionByIdempotencyKey(
      principal,
      this.identity.schoolId,
      input.idempotencyKey.trim()
    );
    if (existing) {
      return { transaction: existing, idempotentReplay: true, fallbackUsed: false };
    }

    let invoice: CsibprSchoolInvoice | null = null;
    if (input.invoiceId) {
      invoice = await this.repository.getInvoiceById(principal, this.identity.schoolId, input.invoiceId);
      if (!invoice) throw new CsibprError('NOT_FOUND', 'Referenced invoice not found in this school.', 404);
      if (invoice.status === 'voided' || invoice.status === 'paid') {
        throw new CsibprError('CONFLICT', `Invoice ${invoice.invoiceNumber} is '${invoice.status}' and cannot accept new collections.`, 409);
      }
      if (input.amountMinor > invoice.balanceDueMinor) {
        throw new CsibprError('VALIDATION_ERROR', 'Payment amount exceeds remaining invoice balanceDueMinor.', 400);
      }
    }

    const currency = (input.currency || invoice?.currency || 'NGN').toUpperCase();
    const candidates = await this.resolveOrderedCandidateProviders(
      input.providerCode,
      input.allowFallback ?? !input.providerCode
    );
    const correlationId = input.correlationId || randomUUID();
    const txRef = `CSIBPR-${this.identity.schoolSlug.toUpperCase().slice(0, 6)}-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 6).toUpperCase()}`;

    let lastError: Error | null = null;
    let attemptIndex = 0;

    for (const candidate of candidates) {
      const adapter = this.adapterRegistry.get(candidate.providerCode);
      if (!adapter || !adapter.capabilities.supportsCheckoutCollection) {
        if (input.providerCode === candidate.providerCode) {
          throw new CsibprError(
            'CAPABILITY_NOT_SUPPORTED',
            `Provider '${candidate.providerCode}' does not support automated checkout collection.`,
            422
          );
        }
        attemptIndex += 1;
        continue;
      }

      const credentials = await this.providerConfigPort.leaseServerSideCredentials(
        this.identity,
        candidate.providerCode,
        correlationId
      );
      if (!credentials) {
        lastError = new CsibprError(
          'PROVIDER_EXECUTION_FAILED',
          `Server-side credentials unavailable for '${candidate.providerCode}'.`,
          503
        );
        attemptIndex += 1;
        continue;
      }

      try {
        const initRes = await adapter.initializeCheckout(
          {
            reference: txRef,
            idempotencyKey: input.idempotencyKey.trim(),
            amountMinor: input.amountMinor,
            currency,
            customerEmail: input.payerEmail.trim(),
            customerName: input.payerName.trim(),
            narration: input.narration?.trim() || (invoice ? `Payment for ${invoice.invoiceNumber}` : 'School Billing Payment'),
            callbackUrl: input.callbackUrl,
            metadata: {
              school_instance_id: this.identity.schoolInstanceId,
              ...(invoice ? { invoice_number: invoice.invoiceNumber } : {})
            }
          },
          credentials,
          { correlationId }
        );

        // NEVER mark succeeded upon checkout initialization — always `initialized` until independently verified
        const saved = await this.repository.createTransaction(principal, {
          tenantId: this.identity.tenantId,
          schoolId: this.identity.schoolId,
          schoolInstanceId: this.identity.schoolInstanceId,
          invoiceId: invoice?.id ?? null,
          payrollBatchId: null,
          payrollLineItemId: null,
          direction: 'collection',
          providerCode: candidate.providerCode,
          idempotencyKey: input.idempotencyKey.trim(),
          transactionReference: txRef,
          providerTransactionId: initRes.providerTransactionId,
          amountMinor: input.amountMinor,
          providerFeeMinor: 0,
          refundedAmountMinor: 0,
          currency,
          status: 'initialized',
          checkoutUrl: initRes.checkoutUrl,
          payerEmail: input.payerEmail.trim(),
          narration: input.narration?.trim() || (invoice ? `Payment for ${invoice.invoiceNumber}` : 'School Billing Payment'),
          providerVerified: false,
          providerStatusRaw: initRes.providerStatusRaw,
          verifiedAt: null,
          f20JournalEntryId: null,
          failureCode: null,
          failureReason: null,
          initiatedBy: actor.userId
        });

        await this.audit(principal, {
          actorUserId: actor.userId,
          actorRole: actor.roles[0] || 'school_bursar',
          action: 'payment.collection.initialized',
          targetType: 'transaction',
          targetId: saved.id,
          outcome: 'allowed',
          correlationId,
          details: {
            providerCode: candidate.providerCode,
            transactionReference: txRef,
            amountMinor: input.amountMinor,
            currency,
            fallbackUsed: attemptIndex > 0
          }
        });

        return { transaction: saved, idempotentReplay: false, fallbackUsed: attemptIndex > 0 };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        const retryable = err instanceof CsibprProviderError ? err.retryable : false;
        if (!retryable) {
          throw new CsibprError('PROVIDER_EXECUTION_FAILED', lastError.message, 502);
        }
        attemptIndex += 1;
      }
    }

    throw new CsibprError(
      'PROVIDER_EXECUTION_FAILED',
      lastError?.message || 'All authorized school payment providers failed during checkout initialization.',
      502
    );
  }

  async verifyPaymentTransaction(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    transactionReference: string,
    correlationId: string = randomUUID()
  ): Promise<{
    transaction: CsibprPaymentTransaction;
    invoice: CsibprSchoolInvoice | null;
    f20OutboxEvent: CsibprF20AccountingOutboxEvent | null;
  }> {
    this.assertSchoolBoundary(principal);
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollPaymentView, PERMISSIONS.payrollReconcile, PERMISSIONS.bursaryFeesManage, PERMISSIONS.schoolFinanceAccountingRead],
      'verify payment transaction with provider'
    );

    const tx = await this.repository.findTransactionByReference(
      principal,
      this.identity.schoolId,
      transactionReference.trim()
    );
    if (!tx) {
      throw new CsibprError('NOT_FOUND', `Transaction '${transactionReference}' not found in this school.`, 404);
    }

    const adapter = this.adapterRegistry.require(tx.providerCode);
    const credentials = await this.providerConfigPort.leaseServerSideCredentials(
      this.identity,
      tx.providerCode,
      correlationId
    );
    if (!credentials) {
      throw new CsibprError(
        'PROVIDER_NOT_AUTHORIZED',
        `Active server-side credentials are unavailable for '${tx.providerCode}'.`,
        503
      );
    }

    const verifyRes = await adapter.verifyTransaction(
      { reference: tx.transactionReference, providerTransactionId: tx.providerTransactionId },
      credentials,
      { correlationId }
    );

    // Integrity check: never settle if provider amount or currency differs from expected
    if (
      verifyRes.status === 'succeeded' &&
      ((verifyRes.amountMinor !== null && verifyRes.amountMinor !== tx.amountMinor) ||
        (verifyRes.currency !== null && verifyRes.currency !== tx.currency))
    ) {
      const flagged = await this.repository.updateTransaction(principal, this.identity.schoolId, tx.id, {
        status: 'disputed',
        providerVerified: false,
        providerStatusRaw: verifyRes.providerStatusRaw,
        failureCode: 'AMOUNT_OR_CURRENCY_MISMATCH',
        failureReason: `Provider reported ${verifyRes.amountMinor} ${verifyRes.currency}; expected ${tx.amountMinor} ${tx.currency}.`
      });
      await this.audit(principal, {
        actorUserId: actor.userId,
        actorRole: actor.roles[0] || 'school_bursar',
        action: 'payment.verification.mismatch_blocked',
        targetType: 'transaction',
        targetId: tx.id,
        outcome: 'denied',
        correlationId,
        details: { expectedAmountMinor: tx.amountMinor, providerAmountMinor: verifyRes.amountMinor, currency: verifyRes.currency }
      });
      throw new CsibprError(
        'AMOUNT_OR_CURRENCY_MISMATCH',
        flagged.failureReason || 'Verified provider amount/currency mismatch.',
        409
      );
    }

    const wasAlreadySucceeded = tx.status === 'succeeded' && tx.providerVerified;
    const nowIso = new Date().toISOString();
    let updatedTx = await this.repository.updateTransaction(principal, this.identity.schoolId, tx.id, {
      providerTransactionId: verifyRes.providerTransactionId ?? tx.providerTransactionId,
      providerFeeMinor: verifyRes.providerFeeMinor,
      status: verifyRes.status,
      providerVerified: verifyRes.status === 'succeeded',
      providerStatusRaw: verifyRes.providerStatusRaw,
      verifiedAt: nowIso
    });

    let updatedInvoice: CsibprSchoolInvoice | null = null;
    let f20OutboxEvent: CsibprF20AccountingOutboxEvent | null = null;

    if (verifyRes.status === 'succeeded' && !wasAlreadySucceeded) {
      if (tx.invoiceId) {
        const inv = await this.repository.getInvoiceById(principal, this.identity.schoolId, tx.invoiceId);
        if (inv) {
          const newPaid = Math.min(inv.totalAmountMinor, inv.amountPaidMinor + tx.amountMinor);
          const newBalance = Math.max(0, inv.totalAmountMinor - newPaid);
          const newStatus: CsibprInvoiceStatus = newBalance === 0 ? 'paid' : 'partially_paid';
          updatedInvoice = await this.repository.updateInvoicePaymentTotals(
            principal,
            this.identity.schoolId,
            inv.id,
            { amountPaidMinor: newPaid, balanceDueMinor: newBalance, status: newStatus }
          );
        }
      }

      f20OutboxEvent = await this.dispatchF20Event(principal, {
        eventType: 'payment_settled',
        idempotencyKey: `csibpr:settlement:${tx.id}`,
        sourceReferenceId: tx.transactionReference,
        amountMinor: tx.amountMinor,
        currency: tx.currency,
        description: `Verified ${tx.providerCode} collection ${tx.transactionReference}`,
        postedBy: actor.userId
      });
      if (f20OutboxEvent.f20JournalEntryId) {
        updatedTx = await this.repository.updateTransaction(principal, this.identity.schoolId, tx.id, {
          f20JournalEntryId: f20OutboxEvent.f20JournalEntryId
        });
      }
    } else if (verifyRes.status === 'reversed' && wasAlreadySucceeded) {
      f20OutboxEvent = await this.dispatchF20Event(principal, {
        eventType: 'payment_reversed',
        idempotencyKey: `csibpr:reversal:${tx.id}`,
        sourceReferenceId: tx.transactionReference,
        amountMinor: tx.amountMinor,
        currency: tx.currency,
        description: `Verified ${tx.providerCode} payment reversal ${tx.transactionReference}`,
        postedBy: actor.userId
      });
    }

    await this.audit(principal, {
      actorUserId: actor.userId,
      actorRole: actor.roles[0] || 'school_bursar',
      action: 'payment.verified_with_provider',
      targetType: 'transaction',
      targetId: tx.id,
      outcome: 'allowed',
      correlationId,
      details: {
        providerCode: tx.providerCode,
        transactionReference: tx.transactionReference,
        verifiedStatus: verifyRes.status,
        providerStatusRaw: verifyRes.providerStatusRaw
      }
    });

    return { transaction: updatedTx, invoice: updatedInvoice, f20OutboxEvent };
  }

  // =========================================================================
  // 4. SCHOOL-SPECIFIC VERIFIED & IDEMPOTENT WEBHOOK INGESTION
  // =========================================================================

  async processProviderWebhook(input: {
    readonly providerCode: CsibprProviderCode;
    readonly rawBody: string;
    readonly headers: Record<string, string | string[] | undefined>;
    readonly correlationId?: string;
  }): Promise<{
    accepted: boolean;
    duplicateIgnored: boolean;
    webhookEvent: CsibprWebhookEventRecord;
    verifiedTransaction: CsibprPaymentTransaction | null;
  }> {
    const correlationId = input.correlationId || randomUUID();
    const principal = this.buildInternalWebhookPrincipal();
    const payloadHashSha256 = createHash('sha256').update(input.rawBody, 'utf8').digest('hex');

    const providers = await this.providerConfigPort.listAuthorizedProviders(this.identity);
    const authorized = providers.find(
      p => p.providerCode === input.providerCode && p.enabled && p.credentialStatus === 'active'
    );
    if (!authorized) {
      throw new CsibprError(
        'PROVIDER_NOT_AUTHORIZED',
        `Provider '${input.providerCode}' is not active for school instance '${this.identity.schoolInstanceId}'.`,
        403
      );
    }

    const adapter = this.adapterRegistry.require(input.providerCode);
    const credentials = await this.providerConfigPort.leaseServerSideCredentials(
      this.identity,
      input.providerCode,
      correlationId
    );
    if (!credentials) {
      throw new CsibprError('PROVIDER_NOT_AUTHORIZED', 'Provider webhook credentials unavailable.', 503);
    }

    const verification = adapter.verifyAndParseWebhook(input.rawBody, input.headers, credentials);
    if (!verification.signatureVerified || !verification.event) {
      const rejectedEvent = await this.repository.insertWebhookEvent(principal, {
        tenantId: this.identity.tenantId,
        schoolId: this.identity.schoolId,
        schoolInstanceId: this.identity.schoolInstanceId,
        providerCode: input.providerCode,
        providerEventId: `rejected:${payloadHashSha256.slice(0, 24)}:${Date.now()}`,
        eventType: 'signature_rejected',
        transactionReference: null,
        signatureVerified: false,
        processingStatus: 'rejected_signature',
        verificationOutcome: verification.reason || 'Signature verification failed.',
        payloadHashSha256,
        processedAt: new Date().toISOString()
      });
      await this.audit(principal, {
        actorUserId: `webhook:${input.providerCode}`,
        actorRole: 'provider_webhook',
        action: 'webhook.signature_rejected',
        targetType: 'webhook',
        targetId: rejectedEvent.id,
        outcome: 'denied',
        correlationId,
        details: { providerCode: input.providerCode, reason: verification.reason }
      });
      throw new CsibprError(
        'WEBHOOK_SIGNATURE_INVALID',
        verification.reason || 'Invalid provider webhook signature.',
        401
      );
    }

    // Strict Idempotent Deduplication by (providerCode, providerEventId)
    const existing = await this.repository.findWebhookEvent(
      principal,
      this.identity.schoolId,
      input.providerCode,
      verification.event.providerEventId
    );
    if (existing) {
      return {
        accepted: true,
        duplicateIgnored: true,
        webhookEvent: existing,
        verifiedTransaction: null
      };
    }

    let verifiedTx: CsibprPaymentTransaction | null = null;
    let verificationOutcome = 'no_matching_transaction';
    let processingStatus: CsibprWebhookEventRecord['processingStatus'] = 'processed';

    if (verification.event.transactionReference) {
      const existingTx = await this.repository.findTransactionByReference(
        principal,
        this.identity.schoolId,
        verification.event.transactionReference
      );
      if (existingTx) {
        // NEVER trust webhook payload alone — ALWAYS verify independently with provider API
        const webhookActor = createAuthorizedPrincipal({
          tenant: principal,
          userId: `webhook:${input.providerCode}`,
          sessionId: correlationId,
          grants: [{ roleCode: 'school_bursar', permissions: [PERMISSIONS.payrollReconcile], scopes: [] }]
        });
        try {
          const verified = await this.verifyPaymentTransaction(
            principal,
            webhookActor,
            existingTx.transactionReference,
            correlationId
          );
          verifiedTx = verified.transaction;
          verificationOutcome = `provider_verified:${verified.transaction.status}`;
        } catch (err) {
          processingStatus = 'failed_verification';
          verificationOutcome = err instanceof Error ? err.message : 'Independent verification failed.';
        }
      }
    }

    const savedEvent = await this.repository.insertWebhookEvent(principal, {
      tenantId: this.identity.tenantId,
      schoolId: this.identity.schoolId,
      schoolInstanceId: this.identity.schoolInstanceId,
      providerCode: input.providerCode,
      providerEventId: verification.event.providerEventId,
      eventType: verification.event.eventType,
      transactionReference: verification.event.transactionReference,
      signatureVerified: true,
      processingStatus,
      verificationOutcome,
      payloadHashSha256,
      processedAt: new Date().toISOString()
    });

    return {
      accepted: true,
      duplicateIgnored: false,
      webhookEvent: savedEvent,
      verifiedTransaction: verifiedTx
    };
  }

  // =========================================================================
  // 5. REFUNDS (Authorized + Provider-Capability-Checked + F20 Posted)
  // =========================================================================

  async initiateRefund(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    input: {
      readonly transactionId: string;
      readonly amountMinor: number;
      readonly reason: string;
      readonly idempotencyKey: string;
      readonly correlationId?: string;
    }
  ): Promise<{ transaction: CsibprPaymentTransaction; providerRefundRef: string; f20OutboxEvent: CsibprF20AccountingOutboxEvent }> {
    this.assertSchoolBoundary(principal);
    assertNoRawPaymentSecrets(input, 'initiateRefund');
    // Principal, Proprietor, or authorized finance officer may execute refund (Principal does NOT require a Bursar)
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollPaymentAuthorize, PERMISSIONS.payrollFinalize, PERMISSIONS.bursaryFeesManage],
      'authorize and execute payment refund'
    );

    const tx = await this.repository.getTransactionById(principal, this.identity.schoolId, input.transactionId);
    if (!tx) throw new CsibprError('NOT_FOUND', 'Transaction not found.', 404);
    if (tx.status !== 'succeeded' && tx.status !== 'partially_refunded') {
      throw new CsibprError('CONFLICT', `Only verified succeeded transactions can be refunded (current: '${tx.status}').`, 409);
    }

    const eligibleMinor = tx.amountMinor - tx.refundedAmountMinor;
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0 || input.amountMinor > eligibleMinor) {
      throw new CsibprError(
        'REFUND_EXCEEDS_ELIGIBLE',
        `Refund amount ${input.amountMinor} exceeds eligible refundable balance ${eligibleMinor}.`,
        400
      );
    }

    const adapter = this.adapterRegistry.require(tx.providerCode);
    if (!adapter.capabilities.supportsRefunds) {
      throw new CsibprError(
        'CAPABILITY_NOT_SUPPORTED',
        `Provider '${tx.providerCode}' does not support automated refunds.`,
        422
      );
    }

    const correlationId = input.correlationId || randomUUID();
    const credentials = await this.providerConfigPort.leaseServerSideCredentials(
      this.identity,
      tx.providerCode,
      correlationId
    );
    if (!credentials) {
      throw new CsibprError('PROVIDER_NOT_AUTHORIZED', `Server-side credentials unavailable for '${tx.providerCode}'.`, 503);
    }

    const refundRes = await adapter.refundTransaction(
      {
        reference: tx.transactionReference,
        providerTransactionId: tx.providerTransactionId,
        amountMinor: input.amountMinor,
        currency: tx.currency,
        reason: input.reason.trim() || 'Authorized school refund',
        idempotencyKey: input.idempotencyKey.trim()
      },
      credentials,
      { correlationId }
    );

    const newRefunded = tx.refundedAmountMinor + input.amountMinor;
    const newStatus: CsibprPaymentTransaction['status'] =
      newRefunded >= tx.amountMinor ? 'refunded' : 'partially_refunded';
    const updatedTx = await this.repository.updateTransaction(principal, this.identity.schoolId, tx.id, {
      refundedAmountMinor: newRefunded,
      status: newStatus
    });

    if (tx.invoiceId) {
      const inv = await this.repository.getInvoiceById(principal, this.identity.schoolId, tx.invoiceId);
      if (inv) {
        const reducedPaid = Math.max(0, inv.amountPaidMinor - input.amountMinor);
        const newBalance = Math.min(inv.totalAmountMinor, inv.totalAmountMinor - reducedPaid);
        await this.repository.updateInvoicePaymentTotals(principal, this.identity.schoolId, inv.id, {
          amountPaidMinor: reducedPaid,
          balanceDueMinor: newBalance,
          status: reducedPaid === 0 ? 'refunded' : 'partially_paid'
        });
      }
    }

    const f20OutboxEvent = await this.dispatchF20Event(principal, {
      eventType: 'payment_refunded',
      idempotencyKey: `csibpr:refund:${input.idempotencyKey.trim()}`,
      sourceReferenceId: refundRes.providerRefundRef,
      amountMinor: input.amountMinor,
      currency: tx.currency,
      description: `Refund for ${tx.transactionReference} (${input.reason})`,
      postedBy: actor.userId
    });

    await this.audit(principal, {
      actorUserId: actor.userId,
      actorRole: actor.roles[0] || 'principal',
      action: 'payment.refund.executed',
      targetType: 'refund',
      targetId: tx.id,
      outcome: 'allowed',
      correlationId,
      details: { providerRefundRef: refundRes.providerRefundRef, amountMinor: input.amountMinor, newStatus }
    });

    return { transaction: updatedTx, providerRefundRef: refundRes.providerRefundRef, f20OutboxEvent };
  }

  // =========================================================================
  // 6. F21.7 — PROVIDER & INTERNAL RECONCILIATION
  // =========================================================================

  async runReconciliation(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    input?: { providerCode?: CsibprProviderCode; correlationId?: string }
  ): Promise<CsibprReconciliationRunSummary> {
    this.assertSchoolBoundary(principal);
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollReconcile, PERMISSIONS.bursaryFeesManage, PERMISSIONS.schoolFinanceAccountingPost],
      'execute provider and internal transaction reconciliation'
    );

    const runId = randomUUID();
    const correlationId = input?.correlationId || runId;
    const txs = await this.repository.listTransactions(principal, this.identity.schoolId, {
      providerCode: input?.providerCode
    });

    const entries: CsibprReconciliationEntry[] = [];
    let matchedCount = 0;
    let autoUpdatedCount = 0;
    let discrepancyCount = 0;

    for (const tx of txs) {
      const adapter = this.adapterRegistry.get(tx.providerCode);
      if (!adapter || !adapter.capabilities.supportsTransactionVerification) continue;

      const credentials = await this.providerConfigPort.leaseServerSideCredentials(
        this.identity,
        tx.providerCode,
        correlationId
      );
      if (!credentials) {
        const entry = await this.repository.insertReconciliationEntry(principal, {
          runId,
          tenantId: this.identity.tenantId,
          schoolId: this.identity.schoolId,
          schoolInstanceId: this.identity.schoolInstanceId,
          transactionId: tx.id,
          transactionReference: tx.transactionReference,
          providerCode: tx.providerCode,
          internalStatus: tx.status,
          providerStatus: 'credentials_unavailable',
          internalAmountMinor: tx.amountMinor,
          providerAmountMinor: null,
          discrepancyType: 'unverified_pending',
          resolutionAction: 'failed_closed',
          notes: `Credentials unavailable for provider '${tx.providerCode}'.`
        });
        entries.push(entry);
        discrepancyCount += 1;
        continue;
      }

      try {
        const verifyRes = await adapter.verifyTransaction(
          { reference: tx.transactionReference, providerTransactionId: tx.providerTransactionId },
          credentials,
          { correlationId }
        );

        let discrepancyType: CsibprReconciliationEntry['discrepancyType'] = 'none';
        let resolutionAction: CsibprReconciliationEntry['resolutionAction'] = 'matched';
        let notes = 'Internal ledger status and amount match verified provider state.';

        if (verifyRes.currency && verifyRes.currency !== tx.currency) {
          discrepancyType = 'currency_mismatch';
          resolutionAction = 'flagged_for_bursar_review';
          notes = `Currency mismatch: internal=${tx.currency}, provider=${verifyRes.currency}.`;
          discrepancyCount += 1;
        } else if (verifyRes.amountMinor !== null && verifyRes.amountMinor !== tx.amountMinor) {
          discrepancyType = 'amount_mismatch';
          resolutionAction = 'flagged_for_bursar_review';
          notes = `Amount mismatch: internal=${tx.amountMinor}, provider=${verifyRes.amountMinor}.`;
          discrepancyCount += 1;
        } else if (verifyRes.status !== tx.status && !(tx.status === 'refunded' || tx.status === 'partially_refunded')) {
          discrepancyType = 'status_mismatch';
          resolutionAction = 'auto_updated_from_provider';
          notes = `Auto-reconciled internal status '${tx.status}' -> '${verifyRes.status}' from authoritative provider verification.`;
          await this.verifyPaymentTransaction(principal, actor, tx.transactionReference, correlationId);
          autoUpdatedCount += 1;
        } else {
          matchedCount += 1;
        }

        const entry = await this.repository.insertReconciliationEntry(principal, {
          runId,
          tenantId: this.identity.tenantId,
          schoolId: this.identity.schoolId,
          schoolInstanceId: this.identity.schoolInstanceId,
          transactionId: tx.id,
          transactionReference: tx.transactionReference,
          providerCode: tx.providerCode,
          internalStatus: tx.status,
          providerStatus: verifyRes.providerStatusRaw,
          internalAmountMinor: tx.amountMinor,
          providerAmountMinor: verifyRes.amountMinor,
          discrepancyType,
          resolutionAction,
          notes
        });
        entries.push(entry);
      } catch (err) {
        const entry = await this.repository.insertReconciliationEntry(principal, {
          runId,
          tenantId: this.identity.tenantId,
          schoolId: this.identity.schoolId,
          schoolInstanceId: this.identity.schoolInstanceId,
          transactionId: tx.id,
          transactionReference: tx.transactionReference,
          providerCode: tx.providerCode,
          internalStatus: tx.status,
          providerStatus: 'lookup_failed',
          internalAmountMinor: tx.amountMinor,
          providerAmountMinor: null,
          discrepancyType: 'missing_at_provider',
          resolutionAction: 'flagged_for_bursar_review',
          notes: err instanceof Error ? err.message : 'Provider lookup failed.'
        });
        entries.push(entry);
        discrepancyCount += 1;
      }
    }

    await this.audit(principal, {
      actorUserId: actor.userId,
      actorRole: actor.roles[0] || 'school_bursar',
      action: 'reconciliation.run.completed',
      targetType: 'reconciliation',
      targetId: runId,
      outcome: 'allowed',
      correlationId,
      details: { checkedCount: entries.length, matchedCount, autoUpdatedCount, discrepancyCount }
    });

    return {
      runId,
      tenantId: this.identity.tenantId,
      schoolId: this.identity.schoolId,
      schoolInstanceId: this.identity.schoolInstanceId,
      providerCode: input?.providerCode ?? 'all',
      checkedCount: entries.length,
      matchedCount,
      autoUpdatedCount,
      discrepancyCount,
      entries,
      executedBy: actor.userId,
      executedAt: new Date().toISOString()
    };
  }

  // =========================================================================
  // 7. F20 ACCOUNTING OUTBOX DISPATCH & RETRY (ZERO DUPLICATE GL)
  // =========================================================================

  private async dispatchF20Event(
    principal: VerifiedTenantPrincipal,
    input: {
      eventType: CsibprF20AccountingOutboxEvent['eventType'];
      idempotencyKey: string;
      sourceReferenceId: string;
      amountMinor: number;
      currency: string;
      description: string;
      postedBy: string;
    }
  ): Promise<CsibprF20AccountingOutboxEvent> {
    const outbox = await this.repository.upsertF20OutboxEvent(principal, {
      tenantId: this.identity.tenantId,
      schoolId: this.identity.schoolId,
      schoolInstanceId: this.identity.schoolInstanceId,
      eventType: input.eventType,
      idempotencyKey: input.idempotencyKey,
      sourceReferenceId: input.sourceReferenceId,
      payloadJson: {
        amountMinor: input.amountMinor,
        currency: input.currency,
        description: input.description,
        postedBy: input.postedBy
      },
      status: 'pending',
      f20JournalEntryId: null,
      attemptCount: 0,
      lastError: null
    });

    if (outbox.status === 'posted' && outbox.f20JournalEntryId) {
      return outbox;
    }

    if (!this.f20AccountingPort) {
      return this.repository.updateF20OutboxEvent(principal, this.identity.schoolId, outbox.id, {
        status: 'f20_unavailable',
        f20JournalEntryId: null,
        attemptCount: outbox.attemptCount + 1,
        lastError: 'F20 School Finance Accounting bridge is not attached.'
      });
    }

    const available = await this.f20AccountingPort.isAvailableForSchool(
      this.identity.tenantId,
      this.identity.schoolId
    );
    if (!available) {
      return this.repository.updateF20OutboxEvent(principal, this.identity.schoolId, outbox.id, {
        status: 'f20_unavailable',
        f20JournalEntryId: null,
        attemptCount: outbox.attemptCount + 1,
        lastError: 'F20 School Finance service is temporarily unavailable; queued for retry.'
      });
    }

    try {
      const lines = buildBalancedBillingJournal({
        eventType: input.eventType,
        amountMinor: input.amountMinor,
        description: input.description
      });
      const res = await this.f20AccountingPort.postIdempotentJournalEntry({
        tenantId: this.identity.tenantId,
        schoolId: this.identity.schoolId,
        idempotencyKey: input.idempotencyKey,
        sourceType: 'payroll',
        sourceReferenceId: input.sourceReferenceId,
        entryDate: new Date().toISOString().slice(0, 10),
        currencyCode: input.currency,
        description: input.description,
        lines,
        postedBy: input.postedBy
      });
      return this.repository.updateF20OutboxEvent(principal, this.identity.schoolId, outbox.id, {
        status: 'posted',
        f20JournalEntryId: res.journalEntryId,
        attemptCount: outbox.attemptCount + 1,
        lastError: null
      });
    } catch (err) {
      return this.repository.updateF20OutboxEvent(principal, this.identity.schoolId, outbox.id, {
        status: 'failed_retryable',
        f20JournalEntryId: null,
        attemptCount: outbox.attemptCount + 1,
        lastError: err instanceof Error ? err.message : 'F20 journal posting failed.'
      });
    }
  }

  async retryPendingF20Outbox(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal
  ): Promise<CsibprF20AccountingOutboxEvent[]> {
    this.assertSchoolBoundary(principal);
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollReconcile, PERMISSIONS.schoolFinanceAccountingPost, PERMISSIONS.bursaryFeesManage],
      'retry pending F20 accounting outbox events'
    );
    const pending = await this.repository.listPendingF20OutboxEvents(principal, this.identity.schoolId);
    const results: CsibprF20AccountingOutboxEvent[] = [];
    for (const evt of pending) {
      const payload = evt.payloadJson as {
        amountMinor?: number;
        currency?: string;
        description?: string;
        postedBy?: string;
      };
      const retried = await this.dispatchF20Event(principal, {
        eventType: evt.eventType,
        idempotencyKey: evt.idempotencyKey,
        sourceReferenceId: evt.sourceReferenceId,
        amountMinor: Number(payload.amountMinor || 0),
        currency: String(payload.currency || 'NGN'),
        description: String(payload.description || evt.sourceReferenceId),
        postedBy: String(payload.postedBy || actor.userId)
      });
      results.push(retried);
    }
    return results;
  }

  async listF20OutboxEvents(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal
  ): Promise<CsibprF20AccountingOutboxEvent[]> {
    this.assertSchoolBoundary(principal);
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollReconcile, PERMISSIONS.payrollReportsView, PERMISSIONS.schoolFinanceAccountingRead],
      'view F20 accounting outbox events'
    );
    return this.repository.listPendingF20OutboxEvents(principal, this.identity.schoolId);
  }

  // =========================================================================
  // 8. F21.8 — BILLING, PAYMENT, RECONCILIATION & AUDIT REPORTS
  // =========================================================================

  async listTransactions(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    filter?: { invoiceId?: string; providerCode?: CsibprProviderCode; status?: CsibprPaymentTransaction['status'] }
  ): Promise<CsibprPaymentTransaction[]> {
    this.assertSchoolBoundary(principal);
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollPaymentView, PERMISSIONS.payrollView, PERMISSIONS.bursaryFeesManage, PERMISSIONS.schoolFinanceAccountingRead],
      'list school payment transactions'
    );
    return this.repository.listTransactions(principal, this.identity.schoolId, filter);
  }

  async listWebhookEvents(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    limit = 100
  ): Promise<CsibprWebhookEventRecord[]> {
    this.assertSchoolBoundary(principal);
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollReconcile, PERMISSIONS.payrollReportsView, PERMISSIONS.schoolFinanceAccountingRead],
      'view provider webhook events'
    );
    return this.repository.listWebhookEvents(principal, this.identity.schoolId, limit);
  }

  async listReconciliationEntries(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    limit = 100
  ): Promise<CsibprReconciliationEntry[]> {
    this.assertSchoolBoundary(principal);
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollReconcile, PERMISSIONS.payrollReportsView, PERMISSIONS.schoolFinanceAccountingRead],
      'view reconciliation entries'
    );
    return this.repository.listReconciliationEntries(principal, this.identity.schoolId, limit);
  }

  async listAuditEvents(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    limit = 100
  ): Promise<CsibprAuditEvent[]> {
    this.assertSchoolBoundary(principal);
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollReportsView, PERMISSIONS.schoolFinanceAccountingRead, PERMISSIONS.bursaryFeesManage],
      'view CSIBPR audit trail'
    );
    return this.repository.listAuditEvents(principal, this.identity.schoolId, limit);
  }

  async getBillingSummaryReport(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal
  ): Promise<CsibprBillingSummaryReport> {
    this.assertSchoolBoundary(principal);
    this.assertAnyPermission(
      actor,
      [PERMISSIONS.payrollReportsView, PERMISSIONS.payrollView, PERMISSIONS.schoolFinanceAccountingRead, PERMISSIONS.bursaryFeesManage],
      'view school billing summary report'
    );

    const [invoices, transactions, pendingOutbox, recons] = await Promise.all([
      this.repository.listInvoices(principal, this.identity.schoolId),
      this.repository.listTransactions(principal, this.identity.schoolId),
      this.repository.listPendingF20OutboxEvents(principal, this.identity.schoolId),
      this.repository.listReconciliationEntries(principal, this.identity.schoolId, 200)
    ]);

    const invoiceCountByStatus: Record<CsibprInvoiceStatus, number> = {
      draft: 0,
      issued: 0,
      partially_paid: 0,
      paid: 0,
      overdue: 0,
      voided: 0,
      refunded: 0
    };
    let totalInvoicedMinor = 0;
    let totalOutstandingMinor = 0;
    for (const inv of invoices) {
      invoiceCountByStatus[inv.status] = (invoiceCountByStatus[inv.status] || 0) + 1;
      if (inv.status !== 'voided' && inv.status !== 'draft') {
        totalInvoicedMinor += inv.totalAmountMinor;
        totalOutstandingMinor += inv.balanceDueMinor;
      }
    }

    const transactionCountByStatus: Record<CsibprPaymentTransaction['status'], number> = {
      initialized: 0,
      pending: 0,
      pending_verification: 0,
      succeeded: 0,
      failed: 0,
      reversed: 0,
      refunded: 0,
      partially_refunded: 0,
      disputed: 0
    };
    let totalCollectedMinor = 0;
    let totalRefundedMinor = 0;
    let totalDisbursedMinor = 0;
    for (const tx of transactions) {
      transactionCountByStatus[tx.status] = (transactionCountByStatus[tx.status] || 0) + 1;
      if (tx.direction === 'collection' && (tx.status === 'succeeded' || tx.status === 'partially_refunded' || tx.status === 'refunded')) {
        totalCollectedMinor += tx.amountMinor;
        totalRefundedMinor += tx.refundedAmountMinor;
      }
      if (tx.direction === 'disbursement' && tx.status === 'succeeded') {
        totalDisbursedMinor += tx.amountMinor;
      }
    }

    const unresolvedDiscrepancyCount = recons.filter(
      r => r.discrepancyType !== 'none' && r.resolutionAction === 'flagged_for_bursar_review'
    ).length;

    return {
      tenantId: this.identity.tenantId,
      schoolId: this.identity.schoolId,
      schoolInstanceId: this.identity.schoolInstanceId,
      currency: invoices[0]?.currency || transactions[0]?.currency || 'NGN',
      totalInvoicedMinor,
      totalCollectedMinor,
      totalOutstandingMinor,
      totalRefundedMinor,
      totalDisbursedMinor,
      invoiceCountByStatus,
      transactionCountByStatus,
      pendingF20OutboxCount: pendingOutbox.length,
      unresolvedDiscrepancyCount,
      generatedAt: new Date().toISOString()
    };
  }
}
