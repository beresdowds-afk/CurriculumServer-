/**
 * CSIBPR Durable Persistence Layer (PostgreSQL 17 Forced RLS + In-Memory Mirror)
 *
 * Operates exclusively inside `school_finance.csibpr_*` (Migration 118),
 * preserving compatibility with both:
 *   - Default school instances (Central Supabase PostgreSQL with FORCE RLS)
 *   - Standalone school instances (Dedicated Cloud SQL PostgreSQL)
 *
 * Every SQL statement is 100% parameterized and executed inside
 * `withTenantTransaction` so PostgreSQL RLS policies always evaluate verified
 * tenant context.
 */

import { randomUUID } from 'node:crypto';
import type { DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type {
  CsibprAuditEvent,
  CsibprF20AccountingOutboxEvent,
  CsibprInvoiceLineItem,
  CsibprInvoiceStatus,
  CsibprPaymentTransaction,
  CsibprProviderCode,
  CsibprReconciliationEntry,
  CsibprSchoolInvoice,
  CsibprWebhookEventRecord
} from '../../packages/shared-types/src/csibpr';

export interface CsibprRepository {
  ping(): Promise<boolean>;

  // Invoices
  createInvoice(
    principal: VerifiedTenantPrincipal,
    invoice: Omit<CsibprSchoolInvoice, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<CsibprSchoolInvoice>;
  getInvoiceById(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    invoiceId: string
  ): Promise<CsibprSchoolInvoice | null>;
  listInvoices(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    filter?: { status?: CsibprInvoiceStatus; payerReferenceId?: string }
  ): Promise<CsibprSchoolInvoice[]>;
  updateInvoicePaymentTotals(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    invoiceId: string,
    patch: {
      amountPaidMinor: number;
      balanceDueMinor: number;
      status: CsibprInvoiceStatus;
      f20JournalEntryId?: string | null;
    }
  ): Promise<CsibprSchoolInvoice>;

  // Transactions
  createTransaction(
    principal: VerifiedTenantPrincipal,
    tx: Omit<CsibprPaymentTransaction, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<CsibprPaymentTransaction>;
  findTransactionByIdempotencyKey(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    idempotencyKey: string
  ): Promise<CsibprPaymentTransaction | null>;
  findTransactionByReference(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    reference: string
  ): Promise<CsibprPaymentTransaction | null>;
  getTransactionById(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    transactionId: string
  ): Promise<CsibprPaymentTransaction | null>;
  listTransactions(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    filter?: { invoiceId?: string; providerCode?: CsibprProviderCode; status?: CsibprPaymentTransaction['status'] }
  ): Promise<CsibprPaymentTransaction[]>;
  updateTransaction(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    transactionId: string,
    patch: Partial<
      Pick<
        CsibprPaymentTransaction,
        | 'providerTransactionId'
        | 'providerFeeMinor'
        | 'refundedAmountMinor'
        | 'status'
        | 'checkoutUrl'
        | 'providerVerified'
        | 'providerStatusRaw'
        | 'verifiedAt'
        | 'f20JournalEntryId'
        | 'failureCode'
        | 'failureReason'
      >
    >
  ): Promise<CsibprPaymentTransaction>;

  // Webhooks (Append-Only + Idempotent by Provider Event ID)
  findWebhookEvent(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    providerCode: CsibprProviderCode,
    providerEventId: string
  ): Promise<CsibprWebhookEventRecord | null>;
  insertWebhookEvent(
    principal: VerifiedTenantPrincipal,
    event: Omit<CsibprWebhookEventRecord, 'id' | 'receivedAt'>
  ): Promise<CsibprWebhookEventRecord>;
  listWebhookEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    limit?: number
  ): Promise<CsibprWebhookEventRecord[]>;

  // Reconciliation
  insertReconciliationEntry(
    principal: VerifiedTenantPrincipal,
    entry: Omit<CsibprReconciliationEntry, 'id' | 'reconciledAt'>
  ): Promise<CsibprReconciliationEntry>;
  listReconciliationEntries(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    limit?: number
  ): Promise<CsibprReconciliationEntry[]>;

  // F20 Accounting Outbox
  upsertF20OutboxEvent(
    principal: VerifiedTenantPrincipal,
    event: Omit<CsibprF20AccountingOutboxEvent, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<CsibprF20AccountingOutboxEvent>;
  updateF20OutboxEvent(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    eventId: string,
    patch: Pick<CsibprF20AccountingOutboxEvent, 'status' | 'f20JournalEntryId' | 'attemptCount' | 'lastError'>
  ): Promise<CsibprF20AccountingOutboxEvent>;
  listPendingF20OutboxEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<CsibprF20AccountingOutboxEvent[]>;

  // Append-Only Audit Events
  appendAuditEvent(
    principal: VerifiedTenantPrincipal,
    event: Omit<CsibprAuditEvent, 'id' | 'recordedAt'>
  ): Promise<CsibprAuditEvent>;
  listAuditEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    limit?: number
  ): Promise<CsibprAuditEvent[]>;
}

// ============================================================================
// 1. POSTGRESQL REPOSITORY (Migration 118 — Forced RLS + Parameterized SQL)
// ============================================================================

export class PostgresCsibprRepository implements CsibprRepository {
  constructor(private readonly pool: DatabasePool) {}

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async createInvoice(
    principal: VerifiedTenantPrincipal,
    invoice: Omit<CsibprSchoolInvoice, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<CsibprSchoolInvoice> {
    return withTenantTransaction(this.pool, principal, async client => {
      const invRes = await client.query<{
        id: string;
        created_at: Date;
        updated_at: Date;
      }>(
        `INSERT INTO school_finance.csibpr_invoices (
          tenant_id, school_id, school_instance_id, invoice_number,
          payer_type, payer_reference_id, payer_name, payer_email,
          academic_session, academic_term, currency,
          subtotal_minor, discount_minor, total_amount_minor,
          amount_paid_minor, balance_due_minor, status, due_date,
          f20_journal_entry_id, created_by
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
          $12, $13, $14, $15, $16, $17, $18, $19, $20
        )
        RETURNING id, created_at, updated_at`,
        [
          principal.tenantId,
          invoice.schoolId,
          invoice.schoolInstanceId,
          invoice.invoiceNumber,
          invoice.payerType,
          invoice.payerReferenceId,
          invoice.payerName,
          invoice.payerEmail,
          invoice.academicSession,
          invoice.academicTerm,
          invoice.currency,
          invoice.subtotalMinor,
          invoice.discountMinor,
          invoice.totalAmountMinor,
          invoice.amountPaidMinor,
          invoice.balanceDueMinor,
          invoice.status,
          invoice.dueDate,
          invoice.f20JournalEntryId,
          invoice.createdBy
        ]
      );
      const row = invRes.rows[0];
      const savedLines: CsibprInvoiceLineItem[] = [];
      for (const line of invoice.lineItems) {
        const lineRes = await client.query<{ id: string }>(
          `INSERT INTO school_finance.csibpr_invoice_line_items (
            tenant_id, school_id, invoice_id, description, category,
            quantity, unit_amount_minor, total_amount_minor
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          RETURNING id`,
          [
            principal.tenantId,
            invoice.schoolId,
            row.id,
            line.description,
            line.category,
            line.quantity,
            line.unitAmountMinor,
            line.totalAmountMinor
          ]
        );
        savedLines.push({ ...line, id: lineRes.rows[0].id });
      }
      return {
        ...invoice,
        id: row.id,
        tenantId: principal.tenantId,
        lineItems: savedLines,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString()
      };
    });
  }

  private mapInvoiceRow(
    r: Record<string, unknown>,
    lineItems: CsibprInvoiceLineItem[]
  ): CsibprSchoolInvoice {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      schoolInstanceId: String(r.school_instance_id),
      invoiceNumber: String(r.invoice_number),
      payerType: r.payer_type as CsibprSchoolInvoice['payerType'],
      payerReferenceId: String(r.payer_reference_id),
      payerName: String(r.payer_name),
      payerEmail: r.payer_email ? String(r.payer_email) : null,
      academicSession: r.academic_session ? String(r.academic_session) : null,
      academicTerm: r.academic_term ? String(r.academic_term) : null,
      currency: String(r.currency),
      subtotalMinor: Number(r.subtotal_minor),
      discountMinor: Number(r.discount_minor),
      totalAmountMinor: Number(r.total_amount_minor),
      amountPaidMinor: Number(r.amount_paid_minor),
      balanceDueMinor: Number(r.balance_due_minor),
      status: r.status as CsibprInvoiceStatus,
      dueDate: r.due_date instanceof Date ? r.due_date.toISOString().slice(0, 10) : String(r.due_date).slice(0, 10),
      lineItems,
      f20JournalEntryId: r.f20_journal_entry_id ? String(r.f20_journal_entry_id) : null,
      createdBy: String(r.created_by),
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString()
    };
  }

  async getInvoiceById(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    invoiceId: string
  ): Promise<CsibprSchoolInvoice | null> {
    return withTenantTransaction(this.pool, principal, async client => {
      const inv = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.csibpr_invoices
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3`,
        [principal.tenantId, schoolId, invoiceId]
      );
      if (!inv.rows[0]) return null;
      const lines = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.csibpr_invoice_line_items
         WHERE tenant_id = $1 AND invoice_id = $2
         ORDER BY created_at ASC`,
        [principal.tenantId, invoiceId]
      );
      const mappedLines: CsibprInvoiceLineItem[] = lines.rows.map(l => ({
        id: String(l.id),
        description: String(l.description),
        category: l.category as CsibprInvoiceLineItem['category'],
        quantity: Number(l.quantity),
        unitAmountMinor: Number(l.unit_amount_minor),
        totalAmountMinor: Number(l.total_amount_minor)
      }));
      return this.mapInvoiceRow(inv.rows[0], mappedLines);
    });
  }

  async listInvoices(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    filter?: { status?: CsibprInvoiceStatus; payerReferenceId?: string }
  ): Promise<CsibprSchoolInvoice[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const params: unknown[] = [principal.tenantId, schoolId];
      let where = 'WHERE tenant_id = $1 AND school_id = $2';
      if (filter?.status) {
        params.push(filter.status);
        where += ` AND status = $${params.length}`;
      }
      if (filter?.payerReferenceId) {
        params.push(filter.payerReferenceId);
        where += ` AND payer_reference_id = $${params.length}`;
      }
      const invRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.csibpr_invoices ${where} ORDER BY created_at DESC LIMIT 200`,
        params
      );
      if (invRes.rows.length === 0) return [];
      const ids = invRes.rows.map(r => String(r.id));
      const linesRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.csibpr_invoice_line_items
         WHERE tenant_id = $1 AND invoice_id = ANY($2::uuid[])`,
        [principal.tenantId, ids]
      );
      const byInvoice = new Map<string, CsibprInvoiceLineItem[]>();
      for (const l of linesRes.rows) {
        const iid = String(l.invoice_id);
        const arr = byInvoice.get(iid) ?? [];
        arr.push({
          id: String(l.id),
          description: String(l.description),
          category: l.category as CsibprInvoiceLineItem['category'],
          quantity: Number(l.quantity),
          unitAmountMinor: Number(l.unit_amount_minor),
          totalAmountMinor: Number(l.total_amount_minor)
        });
        byInvoice.set(iid, arr);
      }
      return invRes.rows.map(r => this.mapInvoiceRow(r, byInvoice.get(String(r.id)) ?? []));
    });
  }

  async updateInvoicePaymentTotals(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    invoiceId: string,
    patch: {
      amountPaidMinor: number;
      balanceDueMinor: number;
      status: CsibprInvoiceStatus;
      f20JournalEntryId?: string | null;
    }
  ): Promise<CsibprSchoolInvoice> {
    await withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `UPDATE school_finance.csibpr_invoices
         SET amount_paid_minor = $4,
             balance_due_minor = $5,
             status = $6,
             f20_journal_entry_id = COALESCE($7, f20_journal_entry_id),
             updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3`,
        [
          principal.tenantId,
          schoolId,
          invoiceId,
          patch.amountPaidMinor,
          patch.balanceDueMinor,
          patch.status,
          patch.f20JournalEntryId ?? null
        ]
      );
    });
    const updated = await this.getInvoiceById(principal, schoolId, invoiceId);
    if (!updated) throw new Error('INVOICE_NOT_FOUND');
    return updated;
  }

  private mapTxRow(r: Record<string, unknown>): CsibprPaymentTransaction {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      schoolInstanceId: String(r.school_instance_id),
      invoiceId: r.invoice_id ? String(r.invoice_id) : null,
      payrollBatchId: r.payroll_batch_id ? String(r.payroll_batch_id) : null,
      payrollLineItemId: r.payroll_line_item_id ? String(r.payroll_line_item_id) : null,
      direction: r.direction as CsibprPaymentTransaction['direction'],
      providerCode: r.provider_code as CsibprProviderCode,
      idempotencyKey: String(r.idempotency_key),
      transactionReference: String(r.transaction_reference),
      providerTransactionId: r.provider_transaction_id ? String(r.provider_transaction_id) : null,
      amountMinor: Number(r.amount_minor),
      providerFeeMinor: Number(r.provider_fee_minor),
      refundedAmountMinor: Number(r.refunded_amount_minor),
      currency: String(r.currency),
      status: r.status as CsibprPaymentTransaction['status'],
      checkoutUrl: r.checkout_url ? String(r.checkout_url) : null,
      payerEmail: r.payer_email ? String(r.payer_email) : null,
      narration: String(r.narration),
      providerVerified: Boolean(r.provider_verified),
      providerStatusRaw: r.provider_status_raw ? String(r.provider_status_raw) : null,
      verifiedAt: r.verified_at ? new Date(String(r.verified_at)).toISOString() : null,
      f20JournalEntryId: r.f20_journal_entry_id ? String(r.f20_journal_entry_id) : null,
      failureCode: r.failure_code ? String(r.failure_code) : null,
      failureReason: r.failure_reason ? String(r.failure_reason) : null,
      initiatedBy: String(r.initiated_by),
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString()
    };
  }

  async createTransaction(
    principal: VerifiedTenantPrincipal,
    tx: Omit<CsibprPaymentTransaction, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<CsibprPaymentTransaction> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO school_finance.csibpr_transactions (
          tenant_id, school_id, school_instance_id, invoice_id,
          payroll_batch_id, payroll_line_item_id, direction, provider_code,
          idempotency_key, transaction_reference, provider_transaction_id,
          amount_minor, provider_fee_minor, refunded_amount_minor, currency,
          status, checkout_url, payer_email, narration, provider_verified,
          provider_status_raw, verified_at, f20_journal_entry_id,
          failure_code, failure_reason, initiated_by
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
          $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26
        )
        RETURNING *`,
        [
          principal.tenantId,
          tx.schoolId,
          tx.schoolInstanceId,
          tx.invoiceId,
          tx.payrollBatchId,
          tx.payrollLineItemId,
          tx.direction,
          tx.providerCode,
          tx.idempotencyKey,
          tx.transactionReference,
          tx.providerTransactionId,
          tx.amountMinor,
          tx.providerFeeMinor,
          tx.refundedAmountMinor,
          tx.currency,
          tx.status,
          tx.checkoutUrl,
          tx.payerEmail,
          tx.narration,
          tx.providerVerified,
          tx.providerStatusRaw,
          tx.verifiedAt,
          tx.f20JournalEntryId,
          tx.failureCode,
          tx.failureReason,
          tx.initiatedBy
        ]
      );
      return this.mapTxRow(res.rows[0]);
    });
  }

  async findTransactionByIdempotencyKey(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    idempotencyKey: string
  ): Promise<CsibprPaymentTransaction | null> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.csibpr_transactions
         WHERE tenant_id = $1 AND school_id = $2 AND idempotency_key = $3`,
        [principal.tenantId, schoolId, idempotencyKey]
      );
      return res.rows[0] ? this.mapTxRow(res.rows[0]) : null;
    });
  }

  async findTransactionByReference(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    reference: string
  ): Promise<CsibprPaymentTransaction | null> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.csibpr_transactions
         WHERE tenant_id = $1 AND school_id = $2 AND transaction_reference = $3`,
        [principal.tenantId, schoolId, reference]
      );
      return res.rows[0] ? this.mapTxRow(res.rows[0]) : null;
    });
  }

  async getTransactionById(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    transactionId: string
  ): Promise<CsibprPaymentTransaction | null> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.csibpr_transactions
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3`,
        [principal.tenantId, schoolId, transactionId]
      );
      return res.rows[0] ? this.mapTxRow(res.rows[0]) : null;
    });
  }

  async listTransactions(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    filter?: { invoiceId?: string; providerCode?: CsibprProviderCode; status?: CsibprPaymentTransaction['status'] }
  ): Promise<CsibprPaymentTransaction[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const params: unknown[] = [principal.tenantId, schoolId];
      let where = 'WHERE tenant_id = $1 AND school_id = $2';
      if (filter?.invoiceId) {
        params.push(filter.invoiceId);
        where += ` AND invoice_id = $${params.length}`;
      }
      if (filter?.providerCode) {
        params.push(filter.providerCode);
        where += ` AND provider_code = $${params.length}`;
      }
      if (filter?.status) {
        params.push(filter.status);
        where += ` AND status = $${params.length}`;
      }
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.csibpr_transactions ${where} ORDER BY created_at DESC LIMIT 300`,
        params
      );
      return res.rows.map(r => this.mapTxRow(r));
    });
  }

  async updateTransaction(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    transactionId: string,
    patch: Partial<
      Pick<
        CsibprPaymentTransaction,
        | 'providerTransactionId'
        | 'providerFeeMinor'
        | 'refundedAmountMinor'
        | 'status'
        | 'checkoutUrl'
        | 'providerVerified'
        | 'providerStatusRaw'
        | 'verifiedAt'
        | 'f20JournalEntryId'
        | 'failureCode'
        | 'failureReason'
      >
    >
  ): Promise<CsibprPaymentTransaction> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE school_finance.csibpr_transactions
         SET provider_transaction_id = COALESCE($4, provider_transaction_id),
             provider_fee_minor = COALESCE($5, provider_fee_minor),
             refunded_amount_minor = COALESCE($6, refunded_amount_minor),
             status = COALESCE($7, status),
             checkout_url = COALESCE($8, checkout_url),
             provider_verified = COALESCE($9, provider_verified),
             provider_status_raw = COALESCE($10, provider_status_raw),
             verified_at = COALESCE($11, verified_at),
             f20_journal_entry_id = COALESCE($12, f20_journal_entry_id),
             failure_code = COALESCE($13, failure_code),
             failure_reason = COALESCE($14, failure_reason),
             updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          transactionId,
          patch.providerTransactionId ?? null,
          patch.providerFeeMinor ?? null,
          patch.refundedAmountMinor ?? null,
          patch.status ?? null,
          patch.checkoutUrl ?? null,
          patch.providerVerified ?? null,
          patch.providerStatusRaw ?? null,
          patch.verifiedAt ?? null,
          patch.f20JournalEntryId ?? null,
          patch.failureCode ?? null,
          patch.failureReason ?? null
        ]
      );
      if (!res.rows[0]) throw new Error('TRANSACTION_NOT_FOUND');
      return this.mapTxRow(res.rows[0]);
    });
  }

  async findWebhookEvent(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    providerCode: CsibprProviderCode,
    providerEventId: string
  ): Promise<CsibprWebhookEventRecord | null> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.csibpr_webhook_events
         WHERE tenant_id = $1 AND school_id = $2 AND provider_code = $3 AND provider_event_id = $4`,
        [principal.tenantId, schoolId, providerCode, providerEventId]
      );
      if (!res.rows[0]) return null;
      const r = res.rows[0];
      return {
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        schoolInstanceId: String(r.school_instance_id),
        providerCode: r.provider_code as CsibprProviderCode,
        providerEventId: String(r.provider_event_id),
        eventType: String(r.event_type),
        transactionReference: r.transaction_reference ? String(r.transaction_reference) : null,
        signatureVerified: Boolean(r.signature_verified),
        processingStatus: r.processing_status as CsibprWebhookEventRecord['processingStatus'],
        verificationOutcome: r.verification_outcome ? String(r.verification_outcome) : null,
        payloadHashSha256: String(r.payload_hash_sha256),
        receivedAt: new Date(String(r.received_at)).toISOString(),
        processedAt: r.processed_at ? new Date(String(r.processed_at)).toISOString() : null
      };
    });
  }

  async insertWebhookEvent(
    principal: VerifiedTenantPrincipal,
    event: Omit<CsibprWebhookEventRecord, 'id' | 'receivedAt'>
  ): Promise<CsibprWebhookEventRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<{ id: string; received_at: Date }>(
        `INSERT INTO school_finance.csibpr_webhook_events (
          tenant_id, school_id, school_instance_id, provider_code,
          provider_event_id, event_type, transaction_reference,
          signature_verified, processing_status, verification_outcome,
          payload_hash_sha256, processed_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        RETURNING id, received_at`,
        [
          principal.tenantId,
          event.schoolId,
          event.schoolInstanceId,
          event.providerCode,
          event.providerEventId,
          event.eventType,
          event.transactionReference,
          event.signatureVerified,
          event.processingStatus,
          event.verificationOutcome,
          event.payloadHashSha256,
          event.processedAt
        ]
      );
      return {
        ...event,
        id: res.rows[0].id,
        tenantId: principal.tenantId,
        receivedAt: new Date(res.rows[0].received_at).toISOString()
      };
    });
  }

  async listWebhookEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    limit = 100
  ): Promise<CsibprWebhookEventRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.csibpr_webhook_events
         WHERE tenant_id = $1 AND school_id = $2
         ORDER BY received_at DESC LIMIT $3`,
        [principal.tenantId, schoolId, Math.min(Math.max(limit, 1), 250)]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        schoolInstanceId: String(r.school_instance_id),
        providerCode: r.provider_code as CsibprProviderCode,
        providerEventId: String(r.provider_event_id),
        eventType: String(r.event_type),
        transactionReference: r.transaction_reference ? String(r.transaction_reference) : null,
        signatureVerified: Boolean(r.signature_verified),
        processingStatus: r.processing_status as CsibprWebhookEventRecord['processingStatus'],
        verificationOutcome: r.verification_outcome ? String(r.verification_outcome) : null,
        payloadHashSha256: String(r.payload_hash_sha256),
        receivedAt: new Date(String(r.received_at)).toISOString(),
        processedAt: r.processed_at ? new Date(String(r.processed_at)).toISOString() : null
      }));
    });
  }

  async insertReconciliationEntry(
    principal: VerifiedTenantPrincipal,
    entry: Omit<CsibprReconciliationEntry, 'id' | 'reconciledAt'>
  ): Promise<CsibprReconciliationEntry> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<{ id: string; reconciled_at: Date }>(
        `INSERT INTO school_finance.csibpr_reconciliation_entries (
          run_id, tenant_id, school_id, school_instance_id,
          transaction_id, transaction_reference, provider_code,
          internal_status, provider_status, internal_amount_minor,
          provider_amount_minor, discrepancy_type, resolution_action, notes
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        RETURNING id, reconciled_at`,
        [
          entry.runId,
          principal.tenantId,
          entry.schoolId,
          entry.schoolInstanceId,
          entry.transactionId,
          entry.transactionReference,
          entry.providerCode,
          entry.internalStatus,
          entry.providerStatus,
          entry.internalAmountMinor,
          entry.providerAmountMinor,
          entry.discrepancyType,
          entry.resolutionAction,
          entry.notes
        ]
      );
      return {
        ...entry,
        id: res.rows[0].id,
        tenantId: principal.tenantId,
        reconciledAt: new Date(res.rows[0].reconciled_at).toISOString()
      };
    });
  }

  async listReconciliationEntries(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    limit = 100
  ): Promise<CsibprReconciliationEntry[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.csibpr_reconciliation_entries
         WHERE tenant_id = $1 AND school_id = $2
         ORDER BY reconciled_at DESC LIMIT $3`,
        [principal.tenantId, schoolId, Math.min(Math.max(limit, 1), 250)]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        runId: String(r.run_id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        schoolInstanceId: String(r.school_instance_id),
        transactionId: String(r.transaction_id),
        transactionReference: String(r.transaction_reference),
        providerCode: r.provider_code as CsibprProviderCode,
        internalStatus: r.internal_status as CsibprPaymentTransaction['status'],
        providerStatus: String(r.provider_status),
        internalAmountMinor: Number(r.internal_amount_minor),
        providerAmountMinor: r.provider_amount_minor !== null ? Number(r.provider_amount_minor) : null,
        discrepancyType: r.discrepancy_type as CsibprReconciliationEntry['discrepancyType'],
        resolutionAction: r.resolution_action as CsibprReconciliationEntry['resolutionAction'],
        notes: String(r.notes),
        reconciledAt: new Date(String(r.reconciled_at)).toISOString()
      }));
    });
  }

  async upsertF20OutboxEvent(
    principal: VerifiedTenantPrincipal,
    event: Omit<CsibprF20AccountingOutboxEvent, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<CsibprF20AccountingOutboxEvent> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO school_finance.csibpr_f20_outbox_events (
          tenant_id, school_id, school_instance_id, event_type,
          idempotency_key, source_reference_id, payload_jsonb,
          status, f20_journal_entry_id, attempt_count, last_error
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11)
        ON CONFLICT (tenant_id, school_id, idempotency_key)
        DO UPDATE SET updated_at = now()
        RETURNING *`,
        [
          principal.tenantId,
          event.schoolId,
          event.schoolInstanceId,
          event.eventType,
          event.idempotencyKey,
          event.sourceReferenceId,
          JSON.stringify(event.payloadJson),
          event.status,
          event.f20JournalEntryId,
          event.attemptCount,
          event.lastError
        ]
      );
      const r = res.rows[0];
      return {
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        schoolInstanceId: String(r.school_instance_id),
        eventType: r.event_type as CsibprF20AccountingOutboxEvent['eventType'],
        idempotencyKey: String(r.idempotency_key),
        sourceReferenceId: String(r.source_reference_id),
        payloadJson: (r.payload_jsonb as Record<string, unknown>) ?? {},
        status: r.status as CsibprF20AccountingOutboxEvent['status'],
        f20JournalEntryId: r.f20_journal_entry_id ? String(r.f20_journal_entry_id) : null,
        attemptCount: Number(r.attempt_count),
        lastError: r.last_error ? String(r.last_error) : null,
        createdAt: new Date(String(r.created_at)).toISOString(),
        updatedAt: new Date(String(r.updated_at)).toISOString()
      };
    });
  }

  async updateF20OutboxEvent(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    eventId: string,
    patch: Pick<CsibprF20AccountingOutboxEvent, 'status' | 'f20JournalEntryId' | 'attemptCount' | 'lastError'>
  ): Promise<CsibprF20AccountingOutboxEvent> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE school_finance.csibpr_f20_outbox_events
         SET status = $4,
             f20_journal_entry_id = $5,
             attempt_count = $6,
             last_error = $7,
             updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          eventId,
          patch.status,
          patch.f20JournalEntryId,
          patch.attemptCount,
          patch.lastError
        ]
      );
      const r = res.rows[0];
      return {
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        schoolInstanceId: String(r.school_instance_id),
        eventType: r.event_type as CsibprF20AccountingOutboxEvent['eventType'],
        idempotencyKey: String(r.idempotency_key),
        sourceReferenceId: String(r.source_reference_id),
        payloadJson: (r.payload_jsonb as Record<string, unknown>) ?? {},
        status: r.status as CsibprF20AccountingOutboxEvent['status'],
        f20JournalEntryId: r.f20_journal_entry_id ? String(r.f20_journal_entry_id) : null,
        attemptCount: Number(r.attempt_count),
        lastError: r.last_error ? String(r.last_error) : null,
        createdAt: new Date(String(r.created_at)).toISOString(),
        updatedAt: new Date(String(r.updated_at)).toISOString()
      };
    });
  }

  async listPendingF20OutboxEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<CsibprF20AccountingOutboxEvent[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.csibpr_f20_outbox_events
         WHERE tenant_id = $1 AND school_id = $2 AND status <> 'posted'
         ORDER BY created_at ASC`,
        [principal.tenantId, schoolId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        schoolInstanceId: String(r.school_instance_id),
        eventType: r.event_type as CsibprF20AccountingOutboxEvent['eventType'],
        idempotencyKey: String(r.idempotency_key),
        sourceReferenceId: String(r.source_reference_id),
        payloadJson: (r.payload_jsonb as Record<string, unknown>) ?? {},
        status: r.status as CsibprF20AccountingOutboxEvent['status'],
        f20JournalEntryId: r.f20_journal_entry_id ? String(r.f20_journal_entry_id) : null,
        attemptCount: Number(r.attempt_count),
        lastError: r.last_error ? String(r.last_error) : null,
        createdAt: new Date(String(r.created_at)).toISOString(),
        updatedAt: new Date(String(r.updated_at)).toISOString()
      }));
    });
  }

  async appendAuditEvent(
    principal: VerifiedTenantPrincipal,
    event: Omit<CsibprAuditEvent, 'id' | 'recordedAt'>
  ): Promise<CsibprAuditEvent> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<{ id: string; recorded_at: Date }>(
        `INSERT INTO school_finance.csibpr_audit_events (
          tenant_id, school_id, school_instance_id, actor_user_id,
          actor_role, action, target_type, target_id, outcome,
          correlation_id, details_jsonb
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
        RETURNING id, recorded_at`,
        [
          principal.tenantId,
          event.schoolId,
          event.schoolInstanceId,
          event.actorUserId,
          event.actorRole,
          event.action,
          event.targetType,
          event.targetId,
          event.outcome,
          event.correlationId,
          JSON.stringify(event.details)
        ]
      );
      return {
        ...event,
        id: res.rows[0].id,
        tenantId: principal.tenantId,
        recordedAt: new Date(res.rows[0].recorded_at).toISOString()
      };
    });
  }

  async listAuditEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    limit = 100
  ): Promise<CsibprAuditEvent[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.csibpr_audit_events
         WHERE tenant_id = $1 AND school_id = $2
         ORDER BY recorded_at DESC LIMIT $3`,
        [principal.tenantId, schoolId, Math.min(Math.max(limit, 1), 250)]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        schoolInstanceId: String(r.school_instance_id),
        actorUserId: String(r.actor_user_id),
        actorRole: String(r.actor_role),
        action: String(r.action),
        targetType: r.target_type as CsibprAuditEvent['targetType'],
        targetId: String(r.target_id),
        outcome: r.outcome as CsibprAuditEvent['outcome'],
        correlationId: String(r.correlation_id),
        details: (r.details_jsonb as Record<string, unknown>) ?? {},
        recordedAt: new Date(String(r.recorded_at)).toISOString()
      }));
    });
  }
}

// ============================================================================
// 2. IN-MEMORY REPOSITORY (Mirrors All Tenant Isolation & Uniqueness Guards)
// ============================================================================

export class InMemoryCsibprRepository implements CsibprRepository {
  private readonly invoices = new Map<string, CsibprSchoolInvoice>();
  private readonly transactions = new Map<string, CsibprPaymentTransaction>();
  private readonly webhooks = new Map<string, CsibprWebhookEventRecord>();
  private readonly reconciliations: CsibprReconciliationEntry[] = [];
  private readonly outbox = new Map<string, CsibprF20AccountingOutboxEvent>();
  private readonly audits: CsibprAuditEvent[] = [];

  async ping(): Promise<boolean> {
    return true;
  }

  async createInvoice(
    principal: VerifiedTenantPrincipal,
    invoice: Omit<CsibprSchoolInvoice, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<CsibprSchoolInvoice> {
    for (const existing of this.invoices.values()) {
      if (
        existing.tenantId === principal.tenantId &&
        existing.schoolId === invoice.schoolId &&
        existing.invoiceNumber === invoice.invoiceNumber
      ) {
        throw new Error(`DUPLICATE_INVOICE_NUMBER:${invoice.invoiceNumber}`);
      }
    }
    const now = new Date().toISOString();
    const saved: CsibprSchoolInvoice = {
      ...invoice,
      id: randomUUID(),
      tenantId: principal.tenantId,
      lineItems: invoice.lineItems.map(l => ({ ...l, id: l.id || randomUUID() })),
      createdAt: now,
      updatedAt: now
    };
    this.invoices.set(saved.id, saved);
    return saved;
  }

  async getInvoiceById(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    invoiceId: string
  ): Promise<CsibprSchoolInvoice | null> {
    const inv = this.invoices.get(invoiceId);
    if (!inv || inv.tenantId !== principal.tenantId || inv.schoolId !== schoolId) return null;
    return inv;
  }

  async listInvoices(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    filter?: { status?: CsibprInvoiceStatus; payerReferenceId?: string }
  ): Promise<CsibprSchoolInvoice[]> {
    return [...this.invoices.values()]
      .filter(i => i.tenantId === principal.tenantId && i.schoolId === schoolId)
      .filter(i => (!filter?.status || i.status === filter.status))
      .filter(i => (!filter?.payerReferenceId || i.payerReferenceId === filter.payerReferenceId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async updateInvoicePaymentTotals(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    invoiceId: string,
    patch: {
      amountPaidMinor: number;
      balanceDueMinor: number;
      status: CsibprInvoiceStatus;
      f20JournalEntryId?: string | null;
    }
  ): Promise<CsibprSchoolInvoice> {
    const existing = await this.getInvoiceById(principal, schoolId, invoiceId);
    if (!existing) throw new Error('INVOICE_NOT_FOUND');
    const updated: CsibprSchoolInvoice = {
      ...existing,
      amountPaidMinor: patch.amountPaidMinor,
      balanceDueMinor: patch.balanceDueMinor,
      status: patch.status,
      f20JournalEntryId: patch.f20JournalEntryId ?? existing.f20JournalEntryId,
      updatedAt: new Date().toISOString()
    };
    this.invoices.set(invoiceId, updated);
    return updated;
  }

  async createTransaction(
    principal: VerifiedTenantPrincipal,
    tx: Omit<CsibprPaymentTransaction, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<CsibprPaymentTransaction> {
    for (const existing of this.transactions.values()) {
      if (existing.tenantId === principal.tenantId && existing.schoolId === tx.schoolId) {
        if (existing.idempotencyKey === tx.idempotencyKey) {
          throw new Error(`DUPLICATE_IDEMPOTENCY_KEY:${tx.idempotencyKey}`);
        }
        if (existing.transactionReference === tx.transactionReference) {
          throw new Error(`DUPLICATE_TRANSACTION_REFERENCE:${tx.transactionReference}`);
        }
      }
    }
    const now = new Date().toISOString();
    const saved: CsibprPaymentTransaction = {
      ...tx,
      id: randomUUID(),
      tenantId: principal.tenantId,
      createdAt: now,
      updatedAt: now
    };
    this.transactions.set(saved.id, saved);
    return saved;
  }

  async findTransactionByIdempotencyKey(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    idempotencyKey: string
  ): Promise<CsibprPaymentTransaction | null> {
    for (const tx of this.transactions.values()) {
      if (
        tx.tenantId === principal.tenantId &&
        tx.schoolId === schoolId &&
        tx.idempotencyKey === idempotencyKey
      ) {
        return tx;
      }
    }
    return null;
  }

  async findTransactionByReference(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    reference: string
  ): Promise<CsibprPaymentTransaction | null> {
    for (const tx of this.transactions.values()) {
      if (
        tx.tenantId === principal.tenantId &&
        tx.schoolId === schoolId &&
        tx.transactionReference === reference
      ) {
        return tx;
      }
    }
    return null;
  }

  async getTransactionById(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    transactionId: string
  ): Promise<CsibprPaymentTransaction | null> {
    const tx = this.transactions.get(transactionId);
    if (!tx || tx.tenantId !== principal.tenantId || tx.schoolId !== schoolId) return null;
    return tx;
  }

  async listTransactions(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    filter?: { invoiceId?: string; providerCode?: CsibprProviderCode; status?: CsibprPaymentTransaction['status'] }
  ): Promise<CsibprPaymentTransaction[]> {
    return [...this.transactions.values()]
      .filter(tx => tx.tenantId === principal.tenantId && tx.schoolId === schoolId)
      .filter(tx => (!filter?.invoiceId || tx.invoiceId === filter.invoiceId))
      .filter(tx => (!filter?.providerCode || tx.providerCode === filter.providerCode))
      .filter(tx => (!filter?.status || tx.status === filter.status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async updateTransaction(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    transactionId: string,
    patch: Partial<
      Pick<
        CsibprPaymentTransaction,
        | 'providerTransactionId'
        | 'providerFeeMinor'
        | 'refundedAmountMinor'
        | 'status'
        | 'checkoutUrl'
        | 'providerVerified'
        | 'providerStatusRaw'
        | 'verifiedAt'
        | 'f20JournalEntryId'
        | 'failureCode'
        | 'failureReason'
      >
    >
  ): Promise<CsibprPaymentTransaction> {
    const existing = await this.getTransactionById(principal, schoolId, transactionId);
    if (!existing) throw new Error('TRANSACTION_NOT_FOUND');
    const updated: CsibprPaymentTransaction = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString()
    };
    this.transactions.set(transactionId, updated);
    return updated;
  }

  async findWebhookEvent(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    providerCode: CsibprProviderCode,
    providerEventId: string
  ): Promise<CsibprWebhookEventRecord | null> {
    const key = `${principal.tenantId}:${schoolId}:${providerCode}:${providerEventId}`;
    return this.webhooks.get(key) ?? null;
  }

  async insertWebhookEvent(
    principal: VerifiedTenantPrincipal,
    event: Omit<CsibprWebhookEventRecord, 'id' | 'receivedAt'>
  ): Promise<CsibprWebhookEventRecord> {
    const key = `${principal.tenantId}:${event.schoolId}:${event.providerCode}:${event.providerEventId}`;
    if (this.webhooks.has(key)) {
      throw new Error(`DUPLICATE_WEBHOOK_EVENT:${event.providerEventId}`);
    }
    const saved: CsibprWebhookEventRecord = {
      ...event,
      id: randomUUID(),
      tenantId: principal.tenantId,
      receivedAt: new Date().toISOString()
    };
    this.webhooks.set(key, saved);
    return saved;
  }

  async listWebhookEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    limit = 100
  ): Promise<CsibprWebhookEventRecord[]> {
    return [...this.webhooks.values()]
      .filter(w => w.tenantId === principal.tenantId && w.schoolId === schoolId)
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
      .slice(0, limit);
  }

  async insertReconciliationEntry(
    principal: VerifiedTenantPrincipal,
    entry: Omit<CsibprReconciliationEntry, 'id' | 'reconciledAt'>
  ): Promise<CsibprReconciliationEntry> {
    const saved: CsibprReconciliationEntry = {
      ...entry,
      id: randomUUID(),
      tenantId: principal.tenantId,
      reconciledAt: new Date().toISOString()
    };
    this.reconciliations.push(saved);
    return saved;
  }

  async listReconciliationEntries(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    limit = 100
  ): Promise<CsibprReconciliationEntry[]> {
    return this.reconciliations
      .filter(r => r.tenantId === principal.tenantId && r.schoolId === schoolId)
      .sort((a, b) => b.reconciledAt.localeCompare(a.reconciledAt))
      .slice(0, limit);
  }

  async upsertF20OutboxEvent(
    principal: VerifiedTenantPrincipal,
    event: Omit<CsibprF20AccountingOutboxEvent, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<CsibprF20AccountingOutboxEvent> {
    const key = `${principal.tenantId}:${event.schoolId}:${event.idempotencyKey}`;
    const existing = this.outbox.get(key);
    if (existing) return existing;
    const now = new Date().toISOString();
    const saved: CsibprF20AccountingOutboxEvent = {
      ...event,
      id: randomUUID(),
      tenantId: principal.tenantId,
      createdAt: now,
      updatedAt: now
    };
    this.outbox.set(key, saved);
    return saved;
  }

  async updateF20OutboxEvent(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    eventId: string,
    patch: Pick<CsibprF20AccountingOutboxEvent, 'status' | 'f20JournalEntryId' | 'attemptCount' | 'lastError'>
  ): Promise<CsibprF20AccountingOutboxEvent> {
    for (const [k, v] of this.outbox.entries()) {
      if (v.id === eventId && v.tenantId === principal.tenantId && v.schoolId === schoolId) {
        const updated: CsibprF20AccountingOutboxEvent = {
          ...v,
          ...patch,
          updatedAt: new Date().toISOString()
        };
        this.outbox.set(k, updated);
        return updated;
      }
    }
    throw new Error('OUTBOX_EVENT_NOT_FOUND');
  }

  async listPendingF20OutboxEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<CsibprF20AccountingOutboxEvent[]> {
    return [...this.outbox.values()]
      .filter(e => e.tenantId === principal.tenantId && e.schoolId === schoolId && e.status !== 'posted')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async appendAuditEvent(
    principal: VerifiedTenantPrincipal,
    event: Omit<CsibprAuditEvent, 'id' | 'recordedAt'>
  ): Promise<CsibprAuditEvent> {
    const saved: CsibprAuditEvent = {
      ...event,
      id: randomUUID(),
      tenantId: principal.tenantId,
      recordedAt: new Date().toISOString()
    };
    this.audits.push(saved);
    return saved;
  }

  async listAuditEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    limit = 100
  ): Promise<CsibprAuditEvent[]> {
    return this.audits
      .filter(a => a.tenantId === principal.tenantId && a.schoolId === schoolId)
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
      .slice(0, limit);
  }
}
