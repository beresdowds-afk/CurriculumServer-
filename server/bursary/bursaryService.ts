import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import {
  createVerifiedTenantPrincipal,
  withControlPlaneTransaction,
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import type { SchoolSettlementProvider as SettlementProvider } from '../../packages/shared-types/src/schoolSettlementAccounts';
import { FeatureLifecycleError, FeatureLifecycleService } from '../features/featureLifecycleService';
import type { BursaryPspMultiSplitConfigSettings } from '../../packages/shared-types/src/reusableFeatures';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';
import {
  createDefaultPspAdapters,
  PspGatewayError,
  type PspPaymentAdapter,
  type PspSplitLine
} from './pspPaymentAdapters';
import { consolidateBursarySubledgerJournalToGlTx } from '../schoolFinance/accountingService';

const SETTLEMENT_EVENT_TYPES = new Set([
  'charge.success',
  'charge.completed',
  'payment.succeeded',
  'payment.completed',
  'transaction.successful',
  'transfer.success'
]);

const ALLOWED_SETTLEMENT_FROM_STATUSES = new Set(['initialized', 'pending']);

function recordPaymentAudit(params: {
  tenantId: string;
  actor: string;
  actorRole?: string;
  action: string;
  target: string;
  result: 'SUCCESS' | 'DENIED' | 'FAILED';
  details?: Record<string, unknown>;
}): void {
  try {
    TamperEvidentAuditService.logPlatformAction({
      actor: params.actor,
      actorRole: params.actorRole || 'system',
      action: params.action as Parameters<typeof TamperEvidentAuditService.logPlatformAction>[0]['action'],
      target: params.target,
      tenantId: params.tenantId,
      result: params.result === 'DENIED' ? 'BLOCKED' : params.result,
      outcome: params.result === 'DENIED' ? 'BLOCKED' : params.result === 'FAILED' ? 'FAILURE' : 'SUCCESS',
      details: JSON.stringify(params.details || {})
    });
  } catch {
    // Audit emission never masks security denials
  }
}

export class BursaryEngineError extends Error {
  constructor(
    public readonly code:
      | 'VALIDATION_ERROR'
      | 'NOT_FOUND'
      | 'CONFLICT'
      | 'FORBIDDEN'
      | 'FEATURE_NOT_ENABLED'
      | 'LEDGER_IMBALANCE'
      | 'TENANT_SPOOFING_REJECTED'
      | 'UNTRUSTED_TENANT_HEADER_REJECTED'
      | 'CROSS_INSTANCE_ACCESS_FORBIDDEN'
      | 'CROSS_TENANT_PAYMENT_MISMATCH'
      | 'PAYMENT_AMOUNT_MISMATCH'
      | 'PAYMENT_CURRENCY_MISMATCH'
      | 'REFUND_EXCEEDS_ELIGIBLE_AMOUNT',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'BursaryEngineError';
  }
}

export interface AllocationBeneficiarySpec {
  beneficiaryCode: string;
  beneficiaryName: string;
  subaccountCode?: string;
  shareBps?: number;
  flatMinor?: number;
  isResidual?: boolean;
}

export function validateAllocationBeneficiaries(
  splitMode: 'percentage_bps' | 'flat_minor_with_residual',
  beneficiaries: AllocationBeneficiarySpec[]
): void {
  if (!Array.isArray(beneficiaries) || beneficiaries.length === 0) {
    throw new BursaryEngineError('VALIDATION_ERROR', 'At least one allocation beneficiary is required.', 400);
  }
  const codes = new Set<string>();
  for (const b of beneficiaries) {
    if (!b.beneficiaryCode?.trim() || !b.beneficiaryName?.trim()) {
      throw new BursaryEngineError('VALIDATION_ERROR', 'Each beneficiary requires beneficiaryCode and beneficiaryName.', 400);
    }
    if (codes.has(b.beneficiaryCode)) {
      throw new BursaryEngineError('VALIDATION_ERROR', `Duplicate beneficiaryCode '${b.beneficiaryCode}'.`, 400);
    }
    codes.add(b.beneficiaryCode);
  }
  if (splitMode === 'percentage_bps') {
    let totalBps = 0;
    for (const b of beneficiaries) {
      if (!Number.isInteger(b.shareBps) || (b.shareBps as number) <= 0) {
        throw new BursaryEngineError('VALIDATION_ERROR', 'Each percentage beneficiary must have positive integer shareBps.', 400);
      }
      totalBps += b.shareBps as number;
    }
    if (totalBps !== 10000) {
      throw new BursaryEngineError(
        'VALIDATION_ERROR',
        `Multi-beneficiary percentage shares must total exactly 10000 bps (100.00%); got ${totalBps}.`,
        400
      );
    }
  } else {
    const residuals = beneficiaries.filter(b => b.isResidual);
    if (residuals.length !== 1) {
      throw new BursaryEngineError('VALIDATION_ERROR', 'Flat minor split mode requires exactly one residual beneficiary.', 400);
    }
    for (const b of beneficiaries) {
      if (!b.isResidual && (!Number.isInteger(b.flatMinor) || (b.flatMinor as number) <= 0)) {
        throw new BursaryEngineError('VALIDATION_ERROR', 'Non-residual beneficiaries require positive integer flatMinor.', 400);
      }
    }
  }
}

export function computeDeterministicSplitDistribution(
  amountMinor: number,
  splitMode: 'percentage_bps' | 'flat_minor_with_residual',
  beneficiaries: AllocationBeneficiarySpec[]
): PspSplitLine[] {
  validateAllocationBeneficiaries(splitMode, beneficiaries);
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
    throw new BursaryEngineError('VALIDATION_ERROR', 'Payment amountMinor must be a positive integer.', 400);
  }

  if (splitMode === 'percentage_bps') {
    const lines: PspSplitLine[] = [];
    let allocated = 0;
    for (let i = 0; i < beneficiaries.length; i += 1) {
      const b = beneficiaries[i];
      const shareBps = b.shareBps!;
      const isLast = i === beneficiaries.length - 1;
      const minor = isLast ? amountMinor - allocated : Math.floor((amountMinor * shareBps) / 10000);
      allocated += minor;
      lines.push({
        beneficiaryCode: b.beneficiaryCode,
        subaccountCode: b.subaccountCode,
        shareBps,
        allocatedMinor: minor
      });
    }
    if (lines.reduce((s, l) => s + l.allocatedMinor, 0) !== amountMinor) {
      throw new BursaryEngineError('LEDGER_IMBALANCE', 'Computed split distribution failed sum invariant.', 500);
    }
    return lines;
  }

  const nonResiduals = beneficiaries.filter(b => !b.isResidual);
  const residual = beneficiaries.find(b => b.isResidual)!;
  const fixedTotal = nonResiduals.reduce((s, b) => s + (b.flatMinor || 0), 0);
  if (fixedTotal > amountMinor) {
    throw new BursaryEngineError(
      'VALIDATION_ERROR',
      `Fixed flat minor splits (${fixedTotal}) exceed payment amount (${amountMinor}).`,
      400
    );
  }
  const residualMinor = amountMinor - fixedTotal;
  return [
    ...nonResiduals.map(b => ({
      beneficiaryCode: b.beneficiaryCode,
      subaccountCode: b.subaccountCode,
      shareBps: Math.round(((b.flatMinor || 0) / amountMinor) * 10000),
      allocatedMinor: b.flatMinor || 0
    })),
    {
      beneficiaryCode: residual.beneficiaryCode,
      subaccountCode: residual.subaccountCode,
      shareBps: Math.round((residualMinor / amountMinor) * 10000),
      allocatedMinor: residualMinor
    }
  ];
}

export class BursaryPspMultiSplitService {
  private readonly featureService: FeatureLifecycleService;
  private readonly adapters: Record<SettlementProvider, PspPaymentAdapter>;

  constructor(
    private readonly pool: DatabasePool,
    adapters: Record<SettlementProvider, PspPaymentAdapter> = createDefaultPspAdapters()
  ) {
    this.featureService = new FeatureLifecycleService(pool);
    this.adapters = adapters;
  }

  private async ensureActive(
    client: DatabaseClient,
    tenantId: string,
    instanceId: string
  ): Promise<BursaryPspMultiSplitConfigSettings> {
    // Check canonical F20 ('school_finance') first; fall back to consolidated optional
    // capability record ('bursary_psp_multi_split') for pre-migration instances & tests.
    try {
      const canonical = await client.query<{ state: string; config: Record<string, unknown> }>(
        `SELECT state, config
         FROM production.instance_feature_states
         WHERE tenant_id = $1 AND application_instance_id = $2 AND feature_id = 'school_finance'
         LIMIT 1`,
        [tenantId, instanceId]
      );
      const row = canonical.rows[0];
      if (row && (row.state === 'enabled' || row.state === 'operational')) {
        return (row.config || {}) as unknown as BursaryPspMultiSplitConfigSettings;
      }
    } catch {
      // Fall through to FeatureLifecycleService check
    }

    try {
      const record = await this.featureService.assertInstanceFeatureActive(
        client,
        tenantId,
        instanceId,
        'bursary_psp_multi_split'
      );
      return record.config as unknown as BursaryPspMultiSplitConfigSettings;
    } catch (err) {
      if (err instanceof FeatureLifecycleError) {
        throw new BursaryEngineError('FEATURE_NOT_ENABLED', err.message, err.httpStatus);
      }
      throw err;
    }
  }

  async createFeeSchedule(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      feePolicyId: string;
      title: string;
      academicSession: string;
      term: string;
      classGroupLabel: string;
      currency: 'NGN' | 'GHS' | 'KES' | 'USD';
      lineItems: Array<{ code: string; description: string; amountMinor: number }>;
      dueDate: string;
    }
  ) {
    const totalMinor = input.lineItems.reduce((s, item) => s + Number(item.amountMinor || 0), 0);
    if (!input.title.trim() || totalMinor <= 0) {
      throw new BursaryEngineError('VALIDATION_ERROR', 'Valid fee schedule title and positive line items are required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const res = await client.query<{ id: string }>(
        `INSERT INTO school_finance.fee_schedules (
           tenant_id, school_id, fee_policy_id, title, academic_session, term,
           class_group_label, currency, line_items, total_amount_minor, due_date, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::date, $12)
         RETURNING id`,
        [
          principal.tenantId,
          input.schoolId,
          input.feePolicyId,
          input.title.trim(),
          input.academicSession,
          input.term,
          input.classGroupLabel,
          input.currency,
          JSON.stringify(input.lineItems),
          totalMinor,
          input.dueDate,
          principal.userId || randomUUID()
        ]
      );
      return { id: res.rows[0].id, totalAmountMinor: totalMinor, status: 'active' };
    });
  }

  async issueStudentInvoice(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      studentId: string;
      feeScheduleId?: string;
      academicSession: string;
      term: string;
      currency: 'NGN' | 'GHS' | 'KES' | 'USD';
      dueDate: string;
      items: Array<{ itemCode: string; description: string; quantity: number; unitAmountMinor: number }>;
    }
  ) {
    const grossAmountMinor = input.items.reduce((s, i) => s + i.quantity * i.unitAmountMinor, 0);
    if (!input.studentId || grossAmountMinor <= 0) {
      throw new BursaryEngineError('VALIDATION_ERROR', 'Valid studentId and positive invoice items are required.', 400);
    }
    const invoiceNumber = `INV-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 4).toUpperCase()}`;

    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const invRes = await client.query<{ id: string; net_amount_minor: string }>(
        `INSERT INTO school_finance.student_invoices (
           tenant_id, school_id, student_id, fee_schedule_id, invoice_number,
           academic_session, term, currency, gross_amount_minor, due_date, issued_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date, $11)
         RETURNING id, net_amount_minor::text`,
        [
          principal.tenantId,
          input.schoolId,
          input.studentId,
          input.feeScheduleId ?? null,
          invoiceNumber,
          input.academicSession,
          input.term,
          input.currency,
          grossAmountMinor,
          input.dueDate,
          principal.userId || randomUUID()
        ]
      );
      const invoiceId = invRes.rows[0].id;
      for (const item of input.items) {
        await client.query(
          `INSERT INTO school_finance.invoice_line_items (
             tenant_id, school_id, invoice_id, item_code, description, quantity, unit_amount_minor
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            principal.tenantId,
            input.schoolId,
            invoiceId,
            item.itemCode,
            item.description,
            item.quantity,
            item.unitAmountMinor
          ]
        );
      }

      // Post balanced double-entry journal for issued invoice (Debit Receivable, Credit Deferred Revenue)
      await this.postBalancedJournalTx(client, {
        tenantId: principal.tenantId,
        schoolId: input.schoolId,
        sourceType: 'invoice_issued',
        sourceId: invoiceId,
        description: `Student invoice ${invoiceNumber} issued`,
        currency: input.currency,
        postedBy: principal.userId || null,
        entries: [
          { accountCode: '1100-AR-STUDENT', accountName: 'Student Tuition Receivable', side: 'debit', amountMinor: grossAmountMinor, studentId: input.studentId },
          { accountCode: '2200-DEFERRED-TUITION', accountName: 'Deferred Tuition Revenue', side: 'credit', amountMinor: grossAmountMinor, studentId: input.studentId }
        ]
      });

      return {
        invoiceId,
        invoiceNumber,
        grossAmountMinor,
        netAmountMinor: Number(invRes.rows[0].net_amount_minor),
        status: 'issued'
      };
    });
  }

  async createAllocationRule(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      ruleName: string;
      provider: SettlementProvider;
      splitMode: 'percentage_bps' | 'flat_minor_with_residual';
      beneficiaries: AllocationBeneficiarySpec[];
    }
  ) {
    validateAllocationBeneficiaries(input.splitMode, input.beneficiaries);
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const adapter = this.adapters[input.provider];
      const res = await client.query<{ id: string }>(
        `INSERT INTO school_finance.allocation_rules (
           tenant_id, school_id, rule_name, provider, split_mode,
           beneficiaries, external_split_supported, status, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'pending_proprietor_approval', $8)
         RETURNING id`,
        [
          principal.tenantId,
          input.schoolId,
          input.ruleName.trim(),
          input.provider,
          input.splitMode,
          JSON.stringify(input.beneficiaries),
          adapter.supportsExternalMultiSplit,
          principal.userId || randomUUID()
        ]
      );
      return {
        id: res.rows[0].id,
        status: 'pending_proprietor_approval',
        externalSplitSupported: adapter.supportsExternalMultiSplit
      };
    });
  }

  async approveAllocationRule(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      ruleId: string;
      decision: 'approved' | 'rejected';
      notes?: string;
    }
  ) {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const ruleRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.allocation_rules WHERE tenant_id = $1 AND school_id = $2 AND id = $3 FOR UPDATE`,
        [principal.tenantId, input.schoolId, input.ruleId]
      );
      if (ruleRes.rows.length === 0) throw new BursaryEngineError('NOT_FOUND', 'Allocation rule not found.', 404);
      const rule = ruleRes.rows[0];
      if (principal.userId && String(rule.created_by) === principal.userId) {
        throw new BursaryEngineError(
          'FORBIDDEN',
          'Maker-checker separation prevents the allocation rule creator from approving their own rule.',
          403
        );
      }

      await client.query(
        `INSERT INTO school_finance.allocation_rule_approvals (
           tenant_id, school_id, rule_id, decision, approved_by, notes
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          principal.tenantId,
          input.schoolId,
          input.ruleId,
          input.decision,
          principal.userId || randomUUID(),
          input.notes ?? null
        ]
      );
      await client.query(
        `UPDATE school_finance.allocation_rules SET status = $1 WHERE tenant_id = $2 AND id = $3`,
        [input.decision, principal.tenantId, input.ruleId]
      );
      return { ruleId: input.ruleId, status: input.decision };
    });
  }

  async initializePayment(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      invoiceId: string;
      allocationRuleId: string;
      amountMinor: number;
      customerEmail: string;
      idempotencyKey: string;
      callbackUrl?: string;
    }
  ) {
    if (!input.idempotencyKey.trim()) {
      throw new BursaryEngineError('VALIDATION_ERROR', 'idempotencyKey is required for payment initialization.', 400);
    }

    const prep = await withTenantTransaction(this.pool, principal, async client => {
      const cfg = await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);

      const dupRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.psp_transactions
         WHERE tenant_id = $1 AND school_id = $2 AND idempotency_key = $3`,
        [principal.tenantId, input.schoolId, input.idempotencyKey]
      );
      if (dupRes.rows.length > 0) {
        return { existing: dupRes.rows[0], cfg };
      }

      const invRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.student_invoices WHERE tenant_id = $1 AND school_id = $2 AND id = $3`,
        [principal.tenantId, input.schoolId, input.invoiceId]
      );
      if (invRes.rows.length === 0) throw new BursaryEngineError('NOT_FOUND', 'Student invoice not found.', 404);
      const invoice = invRes.rows[0];
      const outstanding = Math.max(0, Number(invoice.net_amount_minor) - Number(invoice.paid_amount_minor));
      if (input.amountMinor <= 0 || input.amountMinor > outstanding) {
        throw new BursaryEngineError('VALIDATION_ERROR', `Payment amount (${input.amountMinor}) exceeds invoice balance (${outstanding}).`, 400);
      }
      if (!cfg.allowPartialPayments && input.amountMinor < outstanding) {
        throw new BursaryEngineError('VALIDATION_ERROR', 'Partial payments are disabled by bursary configuration.', 400);
      }

      const ruleRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.allocation_rules WHERE tenant_id = $1 AND school_id = $2 AND id = $3`,
        [principal.tenantId, input.schoolId, input.allocationRuleId]
      );
      if (ruleRes.rows.length === 0) throw new BursaryEngineError('NOT_FOUND', 'Allocation rule not found.', 404);
      const rule = ruleRes.rows[0];
      if (rule.status !== 'approved') {
        throw new BursaryEngineError('CONFLICT', 'Allocation rule requires proprietor approval before payment execution.', 409);
      }

      const splitLines = computeDeterministicSplitDistribution(
        input.amountMinor,
        String(rule.split_mode) as Parameters<typeof computeDeterministicSplitDistribution>[1],
        rule.beneficiaries as AllocationBeneficiarySpec[]
      );

      return {
        existing: null,
        cfg,
        invoice,
        rule,
        splitLines
      };
    });

    if (prep.existing) {
      return {
        transactionId: String(prep.existing.id),
        reference: String(prep.existing.reference),
        authorizationUrl: String(prep.existing.provider_authorization_url || ''),
        splitExecutionMode: prep.existing.split_execution_mode,
        idempotentReplay: true
      };
    }

    const provider = prep.rule!.provider as SettlementProvider;
    const adapter = this.adapters[provider];
    const reference = `BRS-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 8).toUpperCase()}`;

    const checkout = await adapter.initializeCheckout({
      provider,
      reference,
      amountMinor: input.amountMinor,
      currency: String(prep.invoice!.currency),
      customerEmail: input.customerEmail,
      callbackUrl: input.callbackUrl,
      splitLines: prep.splitLines!,
      requireExternalSplit: Boolean(prep.cfg.requireExternalPspSplitForMultiBeneficiary)
    });

    return withTenantTransaction(this.pool, principal, async client => {
      const txRes = await client.query<{ id: string }>(
        `INSERT INTO school_finance.psp_transactions (
           tenant_id, school_id, invoice_id, student_id, allocation_rule_id,
           provider, reference, idempotency_key, currency, amount_minor,
           provider_authorization_url, provider_access_code, split_execution_mode, status, initiated_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'initialized', $14)
         RETURNING id`,
        [
          principal.tenantId,
          input.schoolId,
          input.invoiceId,
          prep.invoice!.student_id,
          input.allocationRuleId,
          provider,
          reference,
          input.idempotencyKey,
          prep.invoice!.currency,
          input.amountMinor,
          checkout.authorizationUrl,
          checkout.accessCode ?? null,
          checkout.splitExecutionMode,
          principal.userId || randomUUID()
        ]
      );
      const transactionId = txRes.rows[0].id;
      const execChannel =
        checkout.splitExecutionMode === 'external_psp_multi_split'
          ? 'psp_gateway_split'
          : 'internal_disbursement_pending';

      const benMap = new Map(
        (prep.rule!.beneficiaries as AllocationBeneficiarySpec[]).map(b => [b.beneficiaryCode, b.beneficiaryName])
      );
      for (const line of prep.splitLines!) {
        await client.query(
          `INSERT INTO school_finance.psp_split_distributions (
             tenant_id, school_id, transaction_id, beneficiary_code, beneficiary_name,
             subaccount_code, share_bps, allocated_minor, execution_channel
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            principal.tenantId,
            input.schoolId,
            transactionId,
            line.beneficiaryCode,
            benMap.get(line.beneficiaryCode) || line.beneficiaryCode,
            line.subaccountCode ?? null,
            line.shareBps,
            line.allocatedMinor,
            execChannel
          ]
        );
      }

      return {
        transactionId,
        reference,
        authorizationUrl: checkout.authorizationUrl,
        splitExecutionMode: checkout.splitExecutionMode,
        splitLines: prep.splitLines,
        idempotentReplay: false
      };
    });
  }

  /**
   * Resolves the authoritative `(tenantId, schoolId)` for a cryptographically verified
   * PSP webhook strictly from the server-persisted `school_finance.psp_transactions`
   * record by `(provider, reference)` — NEVER from untrusted headers or metadata.
   * Rejects any cross-tenant or cross-school metadata tampering with 403.
   */
  async resolveAuthoritativeWebhookTarget(input: {
    provider: SettlementProvider;
    reference: string;
    claimedMetadataTenantId?: string;
    claimedMetadataSchoolId?: string;
  }): Promise<{
    transactionId: string;
    tenantId: string;
    schoolId: string;
    amountMinor: number;
    currency: string;
    status: string;
  }> {
    const reference = String(input.reference || '').trim();
    if (!reference) {
      throw new BursaryEngineError('VALIDATION_ERROR', 'Webhook payment reference is required.', 400);
    }
    const resolverPrincipal = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId: 'platform-control-plane',
        appId: 'bursary-webhook-resolver',
        schoolName: 'Control Plane',
        subscriptionTier: 'platform',
        status: 'ACTIVE',
        databaseName: 'postgres',
        storageNamespace: 'platform-control-plane',
        issuer: 'CurriculumServer-ControlPlane',
        audience: 'platform-control-plane',
        role: 'super_admin',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Math.floor(Date.now() / 1000) + 60,
        tokenSignature: 'a'.repeat(64),
        permissions: ['read'],
        email: `webhook-resolver@${input.provider}.internal`
      }
    });

    return withControlPlaneTransaction(this.pool, resolverPrincipal, async client => {
      const res = await client.query<{
        id: string;
        tenant_id: string;
        school_id: string;
        amount_minor: string | number;
        currency: string;
        status: string;
      }>(
        `SELECT id, tenant_id, school_id, amount_minor, currency, status
         FROM school_finance.psp_transactions
         WHERE provider = $1 AND reference = $2
         LIMIT 1`,
        [input.provider, reference]
      );

      const row = res.rows[0];
      if (!row) {
        recordPaymentAudit({
          tenantId: 'platform_control_plane',
          actor: `webhook@${input.provider}.psp`,
          action: 'bursary.webhook.transaction_not_found',
          target: `${input.provider}:${reference}`,
          result: 'DENIED',
          details: { provider: input.provider, reference }
        });
        throw new BursaryEngineError(
          'NOT_FOUND',
          `No persisted payment transaction found for provider '${input.provider}' and reference '${reference}'.`,
          404
        );
      }

      const persistedTenantId = String(row.tenant_id);
      const persistedSchoolId = String(row.school_id);

      if (input.claimedMetadataTenantId?.trim() && input.claimedMetadataTenantId.trim() !== persistedTenantId) {
        recordPaymentAudit({
          tenantId: persistedTenantId,
          actor: `webhook@${input.provider}.psp`,
          action: 'bursary.webhook.cross_tenant_mismatch_rejected',
          target: `${input.provider}:${reference}`,
          result: 'DENIED',
          details: {
            persistedTenantId,
            claimedMetadataTenantId: input.claimedMetadataTenantId.trim()
          }
        });
        throw new BursaryEngineError(
          'CROSS_TENANT_PAYMENT_MISMATCH',
          'Webhook metadata tenantId does not match the authoritative persisted payment transaction.',
          403
        );
      }

      if (input.claimedMetadataSchoolId?.trim() && input.claimedMetadataSchoolId.trim() !== persistedSchoolId) {
        recordPaymentAudit({
          tenantId: persistedTenantId,
          actor: `webhook@${input.provider}.psp`,
          action: 'bursary.webhook.cross_school_mismatch_rejected',
          target: `${input.provider}:${reference}`,
          result: 'DENIED',
          details: {
            persistedSchoolId,
            claimedMetadataSchoolId: input.claimedMetadataSchoolId.trim()
          }
        });
        throw new BursaryEngineError(
          'CROSS_TENANT_PAYMENT_MISMATCH',
          'Webhook metadata schoolId does not match the authoritative persisted payment transaction.',
          403
        );
      }

      return {
        transactionId: String(row.id),
        tenantId: persistedTenantId,
        schoolId: persistedSchoolId,
        amountMinor: Number(row.amount_minor),
        currency: String(row.currency),
        status: String(row.status)
      };
    });
  }

  async ingestVerifiedWebhook(
    principal: VerifiedTenantPrincipal,
    input: {
      schoolId: string;
      provider: SettlementProvider;
      externalEventId: string;
      eventType: string;
      reference: string;
      rawBody: string;
      headers: Record<string, string | string[] | undefined>;
      payload: Record<string, unknown>;
    }
  ) {
    const adapter = this.adapters[input.provider];
    const sigOk = adapter.verifyWebhookSignature(input.rawBody, input.headers);
    if (!sigOk) {
      recordPaymentAudit({
        tenantId: principal.tenantId,
        actor: principal.email || `webhook@${input.provider}.psp`,
        action: 'bursary.webhook.signature_rejected',
        target: `${input.provider}:${input.reference || 'unknown'}`,
        result: 'DENIED',
        details: { provider: input.provider, externalEventId: input.externalEventId }
      });
      throw new PspGatewayError('INVALID_SIGNATURE', `Invalid ${input.provider} webhook HMAC signature.`, 401);
    }

    const externalEventId = String(input.externalEventId || '').trim();
    const reference = String(input.reference || '').trim();
    if (!externalEventId || !reference) {
      throw new BursaryEngineError('VALIDATION_ERROR', 'Webhook externalEventId and reference are required.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const existingEv = await client.query<{ id: string; processing_status: string }>(
        `SELECT id, processing_status FROM school_finance.webhook_events
         WHERE tenant_id = $1 AND provider = $2 AND external_event_id = $3`,
        [principal.tenantId, input.provider, externalEventId]
      );
      if (existingEv.rows.length > 0) {
        recordPaymentAudit({
          tenantId: principal.tenantId,
          actor: principal.email || `webhook@${input.provider}.psp`,
          action: 'bursary.webhook.duplicate_ignored',
          target: `${input.provider}:${reference}`,
          result: 'SUCCESS',
          details: { webhookEventId: existingEv.rows[0].id, externalEventId }
        });
        return { webhookEventId: existingEv.rows[0].id, status: 'ignored_duplicate' };
      }

      const evRes = await client.query<{ id: string }>(
        `INSERT INTO school_finance.webhook_events (
           tenant_id, school_id, provider, external_event_id, event_type,
           reference, signature_verified, payload, processing_status
         ) VALUES ($1, $2, $3, $4, $5, $6, true, $7::jsonb, 'received')
         RETURNING id`,
        [
          principal.tenantId,
          input.schoolId,
          input.provider,
          externalEventId,
          input.eventType,
          reference,
          JSON.stringify(input.payload)
        ]
      );
      const webhookEventId = evRes.rows[0].id;

      const txRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.psp_transactions
         WHERE tenant_id = $1 AND reference = $2 FOR UPDATE`,
        [principal.tenantId, reference]
      );
      if (txRes.rows.length === 0) {
        await client.query(
          `INSERT INTO school_finance.webhook_dead_letters (
             tenant_id, school_id, webhook_event_id, provider, failure_reason
           ) VALUES ($1, $2, $3, $4, 'Referenced transaction was not found')`,
          [principal.tenantId, input.schoolId, webhookEventId, input.provider]
        );
        await client.query(
          `UPDATE school_finance.webhook_events SET processing_status = 'dead_lettered' WHERE tenant_id = $1 AND id = $2`,
          [principal.tenantId, webhookEventId]
        );
        return { webhookEventId, status: 'dead_lettered' };
      }

      const tx = txRes.rows[0];
      if (String(tx.provider) !== input.provider || String(tx.school_id) !== input.schoolId) {
        recordPaymentAudit({
          tenantId: principal.tenantId,
          actor: principal.email || `webhook@${input.provider}.psp`,
          action: 'bursary.webhook.cross_scope_mismatch',
          target: `${input.provider}:${reference}`,
          result: 'DENIED',
          details: { expectedProvider: tx.provider, gotProvider: input.provider, expectedSchool: tx.school_id, gotSchool: input.schoolId }
        });
        throw new BursaryEngineError(
          'CROSS_TENANT_PAYMENT_MISMATCH',
          'Webhook provider or school boundary does not match the persisted payment transaction.',
          403
        );
      }

      // Verify webhook payload amount and currency (when supplied by PSP) match persisted transaction
      const payloadData = (input.payload?.data && typeof input.payload.data === 'object'
        ? input.payload.data
        : input.payload) as Record<string, unknown>;
      if (typeof payloadData?.amount === 'number' && Number.isFinite(payloadData.amount)) {
        if (Math.round(payloadData.amount) !== Number(tx.amount_minor)) {
          recordPaymentAudit({
            tenantId: principal.tenantId,
            actor: principal.email || `webhook@${input.provider}.psp`,
            action: 'bursary.webhook.amount_mismatch_rejected',
            target: `${input.provider}:${reference}`,
            result: 'DENIED',
            details: { expectedAmountMinor: Number(tx.amount_minor), webhookAmount: payloadData.amount }
          });
          throw new BursaryEngineError(
            'PAYMENT_AMOUNT_MISMATCH',
            'Webhook settlement amount does not match the authorized transaction amount.',
            409
          );
        }
      }
      if (typeof payloadData?.currency === 'string' && payloadData.currency.trim()) {
        if (payloadData.currency.trim().toUpperCase() !== String(tx.currency || '').trim().toUpperCase()) {
          recordPaymentAudit({
            tenantId: principal.tenantId,
            actor: principal.email || `webhook@${input.provider}.psp`,
            action: 'bursary.webhook.currency_mismatch_rejected',
            target: `${input.provider}:${reference}`,
            result: 'DENIED',
            details: { expectedCurrency: tx.currency, webhookCurrency: payloadData.currency }
          });
          throw new BursaryEngineError(
            'PAYMENT_CURRENCY_MISMATCH',
            'Webhook settlement currency does not match the authorized transaction currency.',
            409
          );
        }
      }

      const normalizedEventType = String(input.eventType || '').trim().toLowerCase();
      if (!SETTLEMENT_EVENT_TYPES.has(normalizedEventType)) {
        await client.query(
          `UPDATE school_finance.webhook_events
           SET processing_status = 'processed', processed_at = now()
           WHERE tenant_id = $1 AND id = $2`,
          [principal.tenantId, webhookEventId]
        );
        return { webhookEventId, status: 'ignored_non_settlement_event' };
      }

      // Guard against duplicate settlement when a second webhook arrives with a new external_event_id
      if (!ALLOWED_SETTLEMENT_FROM_STATUSES.has(String(tx.status))) {
        await client.query(
          `UPDATE school_finance.webhook_events
           SET processing_status = 'processed', processed_at = now()
           WHERE tenant_id = $1 AND id = $2`,
          [principal.tenantId, webhookEventId]
        );
        recordPaymentAudit({
          tenantId: principal.tenantId,
          actor: principal.email || `webhook@${input.provider}.psp`,
          action: 'bursary.settlement.duplicate_blocked',
          target: String(tx.id),
          result: 'SUCCESS',
          details: { currentStatus: tx.status, externalEventId, reference }
        });
        return { webhookEventId, status: 'already_settled', transactionStatus: String(tx.status) };
      }

      const settled = await this.settleTransactionTx(client, {
        tenantId: principal.tenantId,
        schoolId: String(tx.school_id),
        transactionId: String(tx.id),
        invoiceId: String(tx.invoice_id),
        studentId: String(tx.student_id),
        amountMinor: Number(tx.amount_minor),
        currency: String(tx.currency),
        actorUserId: principal.userId || null
      });

      await client.query(
        `UPDATE school_finance.webhook_events
         SET processing_status = 'processed', processed_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, webhookEventId]
      );

      recordPaymentAudit({
        tenantId: principal.tenantId,
        actor: principal.email || `webhook@${input.provider}.psp`,
        action: 'bursary.payment.settled',
        target: String(tx.id),
        result: 'SUCCESS',
        details: {
          provider: input.provider,
          reference,
          externalEventId,
          amountMinor: Number(tx.amount_minor),
          currency: String(tx.currency),
          invoiceId: String(tx.invoice_id),
          alreadySettled: Boolean('alreadySettled' in settled && settled.alreadySettled)
        }
      });

      const isAlreadySettled = 'alreadySettled' in settled && Boolean(settled.alreadySettled);
      return { webhookEventId, status: isAlreadySettled ? 'already_settled' : 'processed', ...settled };
    });
  }

  private async settleTransactionTx(
    client: DatabaseClient,
    params: {
      tenantId: string;
      schoolId: string;
      transactionId: string;
      invoiceId: string;
      studentId: string;
      amountMinor: number;
      currency: string;
      actorUserId: string | null;
    }
  ) {
    // Atomic guarded status transition: ONLY transitions from initialized/pending -> succeeded once.
    // Prevents double-crediting invoices across retries or distinct webhook event IDs.
    const transitionRes = await client.query<{ id: string }>(
      `UPDATE school_finance.psp_transactions
       SET status = 'succeeded', verified_at = now(), updated_at = now()
       WHERE tenant_id = $1 AND id = $2 AND status IN ('initialized', 'pending')
       RETURNING id`,
      [params.tenantId, params.transactionId]
    );
    if ((transitionRes.rowCount ?? transitionRes.rows.length) === 0) {
      return {
        alreadySettled: true,
        invoiceStatus: 'paid',
        receiptNumber: null,
        verificationHash: null
      };
    }

    const invRes = await client.query<{ net_amount_minor: string; paid_amount_minor: string }>(
      `UPDATE school_finance.student_invoices
       SET paid_amount_minor = paid_amount_minor + $1,
           status = CASE WHEN paid_amount_minor + $1 >= net_amount_minor THEN 'paid' ELSE 'partially_paid' END,
           updated_at = now()
       WHERE tenant_id = $2 AND id = $3
       RETURNING net_amount_minor::text, paid_amount_minor::text`,
      [params.amountMinor, params.tenantId, params.invoiceId]
    );

    const splitsRes = await client.query<{ beneficiary_code: string; allocated_minor: string }>(
      `SELECT beneficiary_code, allocated_minor::text
       FROM school_finance.psp_split_distributions
       WHERE tenant_id = $1 AND transaction_id = $2`,
      [params.tenantId, params.transactionId]
    );

    const entries: Array<{ accountCode: string; accountName: string; side: 'debit' | 'credit'; amountMinor: number; studentId?: string; beneficiaryCode?: string }> = [
      {
        accountCode: '1010-PSP-CLEARING',
        accountName: 'PSP Settlement Clearing',
        side: 'debit',
        amountMinor: params.amountMinor,
        studentId: params.studentId
      }
    ];
    if (splitsRes.rows.length > 0) {
      for (const s of splitsRes.rows) {
        entries.push({
          accountCode: `2100-SPLIT-${s.beneficiary_code}`,
          accountName: `Beneficiary Allocation (${s.beneficiary_code})`,
          side: 'credit',
          amountMinor: Number(s.allocated_minor),
          studentId: params.studentId,
          beneficiaryCode: s.beneficiary_code
        });
      }
    } else {
      entries.push({
        accountCode: '1100-AR-STUDENT',
        accountName: 'Student Tuition Receivable',
        side: 'credit',
        amountMinor: params.amountMinor,
        studentId: params.studentId
      });
    }

    // Recognize earned Tuition Revenue upon settled fee payment (DR Deferred Tuition, CR Tuition Revenue)
    entries.push(
      {
        accountCode: '2200-DEFERRED-TUITION',
        accountName: 'Deferred Tuition Revenue',
        side: 'debit',
        amountMinor: params.amountMinor,
        studentId: params.studentId
      },
      {
        accountCode: '4000-TUITION-REVENUE',
        accountName: 'Tuition & School Fees Revenue',
        side: 'credit',
        amountMinor: params.amountMinor,
        studentId: params.studentId
      }
    );

    await this.postBalancedJournalTx(client, {
      tenantId: params.tenantId,
      schoolId: params.schoolId,
      sourceType: 'payment_settled',
      sourceId: params.transactionId,
      description: `Fee payment settled (${params.amountMinor} ${params.currency})`,
      currency: params.currency,
      postedBy: params.actorUserId,
      entries
    });

    const receiptNumber = `RCPT-${Date.now().toString(36).toUpperCase()}-${params.transactionId.slice(0, 6).toUpperCase()}`;
    const verificationHash = createHash('sha256')
      .update(`${params.tenantId}:${params.transactionId}:${params.invoiceId}:${params.amountMinor}:${receiptNumber}`)
      .digest('hex');

    await client.query(
      `INSERT INTO school_finance.official_receipts (
         tenant_id, school_id, transaction_id, invoice_id, student_id,
         receipt_number, verification_hash, amount_minor, currency
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (tenant_id, transaction_id) DO NOTHING`,
      [
        params.tenantId,
        params.schoolId,
        params.transactionId,
        params.invoiceId,
        params.studentId,
        receiptNumber,
        verificationHash,
        params.amountMinor,
        params.currency
      ]
    );

    return {
      invoiceStatus: Number(invRes.rows[0]?.paid_amount_minor || 0) >= Number(invRes.rows[0]?.net_amount_minor || 0) ? 'paid' : 'partially_paid',
      receiptNumber,
      verificationHash
    };
  }

  private async postBalancedJournalTx(
    client: DatabaseClient,
    params: {
      tenantId: string;
      schoolId: string;
      sourceType: 'invoice_issued' | 'payment_settled' | 'split_allocated' | 'fee_adjustment' | 'refund_issued' | 'reconciliation_adjustment';
      sourceId: string;
      description: string;
      currency: string;
      postedBy: string | null;
      entries: Array<{
        accountCode: string;
        accountName: string;
        side: 'debit' | 'credit';
        amountMinor: number;
        studentId?: string;
        beneficiaryCode?: string;
      }>;
    }
  ) {
    const totalDebit = params.entries.filter(e => e.side === 'debit').reduce((s, e) => s + e.amountMinor, 0);
    const totalCredit = params.entries.filter(e => e.side === 'credit').reduce((s, e) => s + e.amountMinor, 0);
    if (totalDebit <= 0 || totalDebit !== totalCredit) {
      throw new BursaryEngineError(
        'LEDGER_IMBALANCE',
        `Double-entry invariant violated: debits (${totalDebit}) !== credits (${totalCredit}).`,
        500
      );
    }

    const journalRes = await client.query<{ id: string }>(
      `INSERT INTO school_finance.ledger_journals (
         tenant_id, school_id, source_type, source_id, description,
         currency, total_debit_minor, total_credit_minor, posted_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (tenant_id, school_id, source_type, source_id) DO NOTHING
       RETURNING id`,
      [
        params.tenantId,
        params.schoolId,
        params.sourceType,
        params.sourceId,
        params.description,
        params.currency,
        totalDebit,
        totalCredit,
        params.postedBy
      ]
    );
    if (journalRes.rows.length === 0) return null;
    const journalId = journalRes.rows[0].id;

    for (const entry of params.entries) {
      await client.query(
        `INSERT INTO school_finance.ledger_entries (
           tenant_id, school_id, journal_id, account_code, account_name,
           entry_side, amount_minor, currency, student_id, beneficiary_code
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          params.tenantId,
          params.schoolId,
          journalId,
          entry.accountCode,
          entry.accountName,
          entry.side,
          entry.amountMinor,
          params.currency,
          entry.studentId ?? null,
          entry.beneficiaryCode ?? null
        ]
      );
    }

    // Authoritative F20 General Ledger consolidation: every student invoice, fee payment,
    // split allocation, and refund atomically posts into school_finance.journal_entries / journal_lines
    // so Trial Balance, Income Statement, and Balance Sheet are always complete and reconciled.
    await consolidateBursarySubledgerJournalToGlTx(client, {
      tenantId: params.tenantId,
      schoolId: params.schoolId,
      subledgerJournalId: journalId,
      subledgerSourceType: params.sourceType,
      description: params.description,
      currency: params.currency,
      postedBy: params.postedBy,
      entries: params.entries
    });

    return journalId;
  }

  async runReconciliation(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      provider: SettlementProvider;
      periodStart: string;
      periodEnd: string;
      settledMinor: number;
      notes?: string;
    }
  ) {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const sumRes = await client.query<{ expected: string }>(
        `SELECT COALESCE(SUM(amount_minor), 0)::text AS expected
         FROM school_finance.psp_transactions
         WHERE tenant_id = $1 AND school_id = $2 AND provider = $3
           AND status = 'succeeded'
           AND created_at::date BETWEEN $4::date AND $5::date`,
        [principal.tenantId, input.schoolId, input.provider, input.periodStart, input.periodEnd]
      );
      const expectedMinor = Number(sumRes.rows[0]?.expected || 0);
      const discrepancy = input.settledMinor - expectedMinor;
      const status = discrepancy === 0 ? 'matched' : 'discrepancy_flagged';

      const res = await client.query<{ id: string }>(
        `INSERT INTO school_finance.settlement_reconciliations (
           tenant_id, school_id, provider, period_start, period_end,
           expected_minor, settled_minor, status, notes, reconciled_by
         ) VALUES ($1, $2, $3, $4::date, $5::date, $6, $7, $8, $9, $10)
         RETURNING id`,
        [
          principal.tenantId,
          input.schoolId,
          input.provider,
          input.periodStart,
          input.periodEnd,
          expectedMinor,
          input.settledMinor,
          status,
          input.notes ?? null,
          principal.userId || randomUUID()
        ]
      );
      return { reconciliationId: res.rows[0].id, expectedMinor, settledMinor: input.settledMinor, discrepancyMinor: discrepancy, status };
    });
  }

  async issueRefund(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      transactionId: string;
      amountMinor: number;
      reason: string;
      idempotencyKey?: string;
    }
  ) {
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new BursaryEngineError('VALIDATION_ERROR', 'Refund amountMinor must be a positive integer.', 400);
    }
    if (!input.reason || input.reason.trim().length < 5) {
      throw new BursaryEngineError('VALIDATION_ERROR', 'Refund reason must be at least 5 characters.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const txRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.psp_transactions
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3 FOR UPDATE`,
        [principal.tenantId, input.schoolId, input.transactionId]
      );
      if (txRes.rows.length === 0) {
        throw new BursaryEngineError('NOT_FOUND', 'PSP transaction not found.', 404);
      }
      const tx = txRes.rows[0];
      if (tx.status !== 'succeeded') {
        throw new BursaryEngineError('CONFLICT', 'Only succeeded transactions can be refunded or reversed.', 409);
      }

      // Enforce cumulative refund cap across all prior partial refunds on this transaction
      const priorRefundsRes = await client.query<{ refunded_total: string }>(
        `SELECT COALESCE(SUM(amount_minor), 0)::text AS refunded_total
         FROM school_finance.refunds_and_reversals
         WHERE tenant_id = $1 AND transaction_id = $2 AND status <> 'failed'`,
        [principal.tenantId, input.transactionId]
      );
      const alreadyRefundedMinor = Number(priorRefundsRes.rows[0]?.refunded_total || 0);
      const cumulativeRefundedMinor = alreadyRefundedMinor + input.amountMinor;
      const originalAmountMinor = Number(tx.amount_minor);
      if (cumulativeRefundedMinor > originalAmountMinor) {
        recordPaymentAudit({
          tenantId: principal.tenantId,
          actor: principal.userId || principal.email || 'bursary-operator',
          actorRole: principal.role,
          action: 'bursary.refund.overcap_blocked',
          target: input.transactionId,
          result: 'DENIED',
          details: {
            originalAmountMinor,
            alreadyRefundedMinor,
            requestedAmountMinor: input.amountMinor,
            remainingEligibleMinor: Math.max(0, originalAmountMinor - alreadyRefundedMinor)
          }
        });
        throw new BursaryEngineError(
          'REFUND_EXCEEDS_ELIGIBLE_AMOUNT',
          `Cumulative refund (${cumulativeRefundedMinor}) exceeds original settled amount (${originalAmountMinor}); remaining refundable amount is ${Math.max(0, originalAmountMinor - alreadyRefundedMinor)}.`,
          409
        );
      }

      const refRes = await client.query<{ id: string }>(
        `INSERT INTO school_finance.refunds_and_reversals (
           tenant_id, school_id, transaction_id, amount_minor, reason,
           provider_refund_ref, status, requested_by, approved_by, settled_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'settled', $7, $8, now())
         RETURNING id`,
        [
          principal.tenantId,
          input.schoolId,
          input.transactionId,
          input.amountMinor,
          input.reason.trim(),
          `REF-${randomUUID().slice(0, 8).toUpperCase()}`,
          principal.userId || randomUUID(),
          principal.userId || randomUUID()
        ]
      );
      const refundId = refRes.rows[0].id;

      await client.query(
        `UPDATE school_finance.psp_transactions
         SET status = CASE WHEN $1 >= amount_minor THEN 'refunded' ELSE status END,
             updated_at = now()
         WHERE tenant_id = $2 AND id = $3`,
        [cumulativeRefundedMinor, principal.tenantId, input.transactionId]
      );

      await client.query(
        `UPDATE school_finance.student_invoices
         SET paid_amount_minor = GREATEST(0, paid_amount_minor - $1),
             status = CASE
               WHEN GREATEST(0, paid_amount_minor - $1) = 0 THEN 'refunded'
               ELSE 'partially_paid'
             END,
             updated_at = now()
         WHERE tenant_id = $2 AND id = $3`,
        [input.amountMinor, principal.tenantId, tx.invoice_id]
      );

      recordPaymentAudit({
        tenantId: principal.tenantId,
        actor: principal.userId || principal.email || 'bursary-operator',
        actorRole: principal.role,
        action: 'bursary.refund.issued',
        target: refundId,
        result: 'SUCCESS',
        details: {
          transactionId: input.transactionId,
          amountMinor: input.amountMinor,
          cumulativeRefundedMinor,
          originalAmountMinor,
          reason: input.reason.trim()
        }
      });

      await this.postBalancedJournalTx(client, {
        tenantId: principal.tenantId,
        schoolId: input.schoolId,
        sourceType: 'refund_issued',
        sourceId: refundId,
        description: `Fee refund issued (${input.amountMinor} ${tx.currency}): ${input.reason.trim()}`,
        currency: String(tx.currency || 'NGN'),
        postedBy: principal.userId || null,
        entries: [
          {
            accountCode: '2200-DEFERRED-TUITION',
            accountName: 'Deferred Tuition Revenue (Reversal)',
            side: 'debit',
            amountMinor: input.amountMinor,
            studentId: String(tx.student_id)
          },
          {
            accountCode: '1010-PSP-CLEARING',
            accountName: 'PSP Settlement Clearing (Refund)',
            side: 'credit',
            amountMinor: input.amountMinor,
            studentId: String(tx.student_id)
          }
        ]
      });

      return { refundId, transactionId: input.transactionId, amountMinor: input.amountMinor, status: 'settled' };
    });
  }

  async listDeadLetters(principal: VerifiedTenantPrincipal, applicationInstanceId: string, schoolId?: string) {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT dl.id, dl.school_id, dl.webhook_event_id, dl.provider, dl.failure_reason,
                dl.retry_count, dl.resolved, dl.resolved_at, dl.created_at,
                we.reference, we.external_event_id, we.event_type
         FROM school_finance.webhook_dead_letters dl
         JOIN school_finance.webhook_events we
           ON we.tenant_id = dl.tenant_id AND we.id = dl.webhook_event_id
         WHERE dl.tenant_id = $1 AND ($2::uuid IS NULL OR dl.school_id = $2)
         ORDER BY dl.created_at DESC LIMIT 50`,
        [principal.tenantId, schoolId ?? null]
      );
      return res.rows;
    });
  }

  async retryDeadLetter(
    principal: VerifiedTenantPrincipal,
    input: { applicationInstanceId: string; deadLetterId: string }
  ) {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const dlRes = await client.query<Record<string, unknown>>(
        `SELECT dl.*, we.reference
         FROM school_finance.webhook_dead_letters dl
         JOIN school_finance.webhook_events we
           ON we.tenant_id = dl.tenant_id AND we.id = dl.webhook_event_id
         WHERE dl.tenant_id = $1 AND dl.id = $2 FOR UPDATE`,
        [principal.tenantId, input.deadLetterId]
      );
      if (dlRes.rows.length === 0) {
        throw new BursaryEngineError('NOT_FOUND', 'Webhook dead letter record not found.', 404);
      }
      const dl = dlRes.rows[0];
      if (dl.resolved) {
        return { deadLetterId: dl.id, status: 'already_resolved' };
      }

      const txRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.psp_transactions
         WHERE tenant_id = $1 AND reference = $2 FOR UPDATE`,
        [principal.tenantId, dl.reference]
      );
      if (txRes.rows.length === 0) {
        await client.query(
          `UPDATE school_finance.webhook_dead_letters
           SET retry_count = retry_count + 1
           WHERE tenant_id = $1 AND id = $2`,
          [principal.tenantId, dl.id]
        );
        throw new BursaryEngineError('NOT_FOUND', 'Referenced transaction is still missing; retry recorded.', 404);
      }

      const tx = txRes.rows[0];
      const settled = await this.settleTransactionTx(client, {
        tenantId: principal.tenantId,
        schoolId: String(tx.school_id),
        transactionId: String(tx.id),
        invoiceId: String(tx.invoice_id),
        studentId: String(tx.student_id),
        amountMinor: Number(tx.amount_minor),
        currency: String(tx.currency),
        actorUserId: principal.userId || null
      });

      await client.query(
        `UPDATE school_finance.webhook_dead_letters
         SET resolved = true, resolved_by = $1, resolved_at = now(), retry_count = retry_count + 1
         WHERE tenant_id = $2 AND id = $3`,
        [principal.userId || null, principal.tenantId, dl.id]
      );
      await client.query(
        `UPDATE school_finance.webhook_events
         SET processing_status = 'processed', processed_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, dl.webhook_event_id]
      );

      return { deadLetterId: dl.id, status: 'resolved', ...settled };
    });
  }

  async listOverview(principal: VerifiedTenantPrincipal, applicationInstanceId: string, schoolId?: string) {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, applicationInstanceId);
      const invoices = await client.query<Record<string, unknown>>(
        `SELECT id, invoice_number, student_id, currency, net_amount_minor, paid_amount_minor, status, due_date
         FROM school_finance.student_invoices
         WHERE tenant_id = $1 AND ($2::uuid IS NULL OR school_id = $2)
         ORDER BY issued_at DESC LIMIT 50`,
        [principal.tenantId, schoolId ?? null]
      );
      const rules = await client.query<Record<string, unknown>>(
        `SELECT id, rule_name, provider, split_mode, beneficiaries, external_split_supported, status
         FROM school_finance.allocation_rules
         WHERE tenant_id = $1 AND ($2::uuid IS NULL OR school_id = $2)
         ORDER BY created_at DESC LIMIT 50`,
        [principal.tenantId, schoolId ?? null]
      );
      const journals = await client.query<Record<string, unknown>>(
        `SELECT id, source_type, description, currency, total_debit_minor, total_credit_minor, posted_at
         FROM school_finance.ledger_journals
         WHERE tenant_id = $1 AND ($2::uuid IS NULL OR school_id = $2)
         ORDER BY posted_at DESC LIMIT 50`,
        [principal.tenantId, schoolId ?? null]
      );
      const receipts = await client.query<Record<string, unknown>>(
        `SELECT id, receipt_number, student_id, amount_minor, currency, verification_hash, issued_at
         FROM school_finance.official_receipts
         WHERE tenant_id = $1 AND ($2::uuid IS NULL OR school_id = $2)
         ORDER BY issued_at DESC LIMIT 50`,
        [principal.tenantId, schoolId ?? null]
      );
      const transactions = await client.query<Record<string, unknown>>(
        `SELECT id, invoice_id, provider, reference, currency, amount_minor, split_execution_mode, status, created_at
         FROM school_finance.psp_transactions
         WHERE tenant_id = $1 AND ($2::uuid IS NULL OR school_id = $2)
         ORDER BY created_at DESC LIMIT 50`,
        [principal.tenantId, schoolId ?? null]
      );
      const deadLetters = await client.query<Record<string, unknown>>(
        `SELECT id, webhook_event_id, provider, failure_reason, retry_count, resolved, created_at
         FROM school_finance.webhook_dead_letters
         WHERE tenant_id = $1 AND ($2::uuid IS NULL OR school_id = $2)
         ORDER BY created_at DESC LIMIT 50`,
        [principal.tenantId, schoolId ?? null]
      );
      return {
        invoices: invoices.rows,
        allocationRules: rules.rows,
        ledgerJournals: journals.rows,
        receipts: receipts.rows,
        transactions: transactions.rows,
        deadLetters: deadLetters.rows
      };
    });
  }
}
