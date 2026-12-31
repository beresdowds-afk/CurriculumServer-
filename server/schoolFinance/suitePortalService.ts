import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';
import {
  SchoolFinanceAccountingService,
  type ExpenseRecord,
  type PayrollRunRecord,
  type DisbursementRecord
} from './accountingService';
import { BursaryPspMultiSplitService } from '../bursary/bursaryService';
import type { SchoolSettlementProvider } from '../../packages/shared-types/src/schoolSettlementAccounts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class F20SuitePortalError extends Error {
  constructor(
    public readonly code:
      | 'VALIDATION_ERROR'
      | 'STUDENT_SELF_ISOLATION_VIOLATION'
      | 'STUDENT_IDENTITY_NOT_FOUND'
      | 'GUARDIAN_WARD_ACCESS_DENIED'
      | 'FORBIDDEN'
      | 'NOT_FOUND',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'F20SuitePortalError';
  }
}

export interface StudentInvoiceSummary {
  invoiceId: string;
  invoiceNumber: string;
  studentId: string;
  academicSession: string;
  term: string;
  currency: string;
  grossAmountMinor: number;
  netAmountMinor: number;
  paidAmountMinor: number;
  balanceMinor: number;
  status: string;
  dueDate: string;
  issuedAt: string;
}

export interface OfficialReceiptSummary {
  receiptId: string;
  receiptNumber: string;
  invoiceId: string;
  transactionId: string;
  studentId: string;
  amountMinor: number;
  currency: string;
  verificationHash: string;
  issuedAt: string;
}

export interface PaymentHistoryItem {
  transactionId: string;
  invoiceId: string;
  studentId: string;
  provider: string;
  reference: string;
  amountMinor: number;
  currency: string;
  status: string;
  createdAt: string;
}

export interface RefundStatusItem {
  refundId: string;
  transactionId: string;
  amountMinor: number;
  reason: string;
  status: string;
  providerRefundRef: string | null;
  settledAt: string | null;
}

export interface StudentSelfFinanceSummary {
  suite: 'student_facing';
  canonicalFeatureId: 'school_finance';
  canonicalFeatureCode: 'F20';
  schoolId: string;
  studentId: string;
  totals: {
    totalInvoicedMinor: number;
    totalPaidMinor: number;
    totalOutstandingMinor: number;
    currency: string;
  };
  invoices: StudentInvoiceSummary[];
  receipts: OfficialReceiptSummary[];
  payments: PaymentHistoryItem[];
}

export interface GuardianWardFinanceSummary {
  studentId: string;
  wardName: string | null;
  canViewFinance: boolean;
  totals: {
    totalInvoicedMinor: number;
    totalPaidMinor: number;
    totalOutstandingMinor: number;
    currency: string;
  };
  invoices: StudentInvoiceSummary[];
  receipts: OfficialReceiptSummary[];
  payments: PaymentHistoryItem[];
  refunds: RefundStatusItem[];
}

export interface ManagementFinanceDashboard {
  suite: 'school_management_and_operations';
  canonicalFeatureId: 'school_finance';
  canonicalFeatureCode: 'F20';
  schoolId: string;
  generatedAt: string;
  feeCollectionPerformance: {
    totalInvoicedMinor: number;
    totalCollectedMinor: number;
    totalOutstandingMinor: number;
    collectionRatePercent: number;
    invoiceCount: number;
    paidInvoiceCount: number;
    overdueInvoiceCount: number;
    currency: string;
  };
  approvalQueues: {
    pendingExpensesCount: number;
    pendingExpensesTotalMinor: number;
    pendingPayrollRunsCount: number;
    pendingDisbursementsCount: number;
  };
  financialStatements: {
    trialBalance: Record<string, unknown>;
    incomeStatement: Record<string, unknown>;
    balanceSheet: Record<string, unknown>;
  };
  subledgerToGlReconciliation: {
    subledgerJournalCount: number;
    consolidatedGlJournalCount: number;
    unpostedSubledgerCount: number;
    varianceMinor: number;
    reconciled: boolean;
  };
  recentExpenses: ExpenseRecord[];
  recentPayrollRuns: PayrollRunRecord[];
  recentDisbursements: DisbursementRecord[];
}

function emitSecurityAudit(params: {
  tenantId: string;
  actor: string;
  actorRole: string;
  action: string;
  target: string;
  result: 'SUCCESS' | 'BLOCKED';
  details: Record<string, unknown>;
}): void {
  try {
    TamperEvidentAuditService.logPlatformAction({
      actor: params.actor,
      actorRole: params.actorRole,
      action: params.action as Parameters<typeof TamperEvidentAuditService.logPlatformAction>[0]['action'],
      target: params.target,
      tenantId: params.tenantId,
      result: params.result,
      outcome: params.result,
      details: JSON.stringify(params.details)
    });
  } catch {
    // Audit logging never masks security denials
  }
}

/**
 * Authoritative F20 Four-Suite Portal Service.
 *
 * Serves School Management & Operations, Student-Facing, and Guardian-Facing
 * finance experiences directly from the single canonical F20 PostgreSQL domain
 * (`school_finance.*`), enforcing strict tenant, self-student, and verified
 * guardian-to-ward isolation (zero IDOR, zero shadow ledgers).
 */
export class F20SuitePortalService {
  private readonly accounting: SchoolFinanceAccountingService;
  private readonly bursary: BursaryPspMultiSplitService;

  constructor(
    private readonly pool: DatabasePool,
    bursaryService?: BursaryPspMultiSplitService
  ) {
    this.accounting = new SchoolFinanceAccountingService(pool);
    this.bursary = bursaryService ?? new BursaryPspMultiSplitService(pool);
  }

  private assertValidUuid(value: string, label: string): void {
    if (!UUID_RE.test(value || '')) {
      throw new F20SuitePortalError('VALIDATION_ERROR', `Valid ${label} UUID is required.`, 400);
    }
  }

  /**
   * Suite 2 — School Management and Operations Suite
   * Aggregated school-level financial visibility: statements, fee collection performance,
   * approval queues, and subledger-to-GL reconciliation. Never exposes unauthorized
   * individual student PII.
   */
  async getManagementDashboard(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<ManagementFinanceDashboard> {
    this.assertValidUuid(schoolId, 'schoolId');

    const [
      trialBalance,
      incomeStatement,
      balanceSheet,
      reconciliation,
      recentExpenses,
      recentPayrollRuns,
      recentDisbursements
    ] = await Promise.all([
      this.accounting.generateFinancialStatement(principal, schoolId, 'trial_balance'),
      this.accounting.generateFinancialStatement(principal, schoolId, 'income_statement'),
      this.accounting.generateFinancialStatement(principal, schoolId, 'balance_sheet'),
      this.accounting.reconcileBursarySubledgerToGeneralLedger(principal, schoolId),
      this.accounting.listExpenses(principal, schoolId),
      this.accounting.listPayrollRuns(principal, schoolId),
      this.accounting.listDisbursements(principal, schoolId)
    ]);

    const feeMetrics = await withTenantTransaction(this.pool, principal, async client => {
      const invAgg = await client.query<{
        total_invoiced_minor: string;
        total_collected_minor: string;
        invoice_count: string;
        paid_invoice_count: string;
        overdue_invoice_count: string;
        currency: string | null;
      }>(
        `SELECT
           COALESCE(SUM(net_amount_minor), 0)::text AS total_invoiced_minor,
           COALESCE(SUM(paid_amount_minor), 0)::text AS total_collected_minor,
           COUNT(*)::text AS invoice_count,
           COUNT(*) FILTER (WHERE status = 'paid')::text AS paid_invoice_count,
           COUNT(*) FILTER (WHERE status NOT IN ('paid', 'cancelled', 'refunded') AND due_date < CURRENT_DATE)::text AS overdue_invoice_count,
           MAX(currency) AS currency
         FROM school_finance.student_invoices
         WHERE tenant_id = $1 AND school_id = $2`,
        [principal.tenantId, schoolId]
      );
      const row = invAgg.rows[0];
      const totalInvoicedMinor = Number(row?.total_invoiced_minor || 0);
      const totalCollectedMinor = Number(row?.total_collected_minor || 0);
      const totalOutstandingMinor = Math.max(0, totalInvoicedMinor - totalCollectedMinor);
      const collectionRatePercent =
        totalInvoicedMinor > 0 ? Math.round((totalCollectedMinor / totalInvoicedMinor) * 10000) / 100 : 0;

      return {
        totalInvoicedMinor,
        totalCollectedMinor,
        totalOutstandingMinor,
        collectionRatePercent,
        invoiceCount: Number(row?.invoice_count || 0),
        paidInvoiceCount: Number(row?.paid_invoice_count || 0),
        overdueInvoiceCount: Number(row?.overdue_invoice_count || 0),
        currency: row?.currency || 'NGN'
      };
    });

    const pendingExpenses = recentExpenses.filter(e => e.status === 'pending_approval');
    const pendingPayroll = recentPayrollRuns.filter(
      p => p.status === 'draft' || p.status === 'pending_proprietor_approval'
    );
    const pendingDisbursements = recentDisbursements.filter(d => d.status === 'pending_authorization');

    return {
      suite: 'school_management_and_operations',
      canonicalFeatureId: 'school_finance',
      canonicalFeatureCode: 'F20',
      schoolId,
      generatedAt: new Date().toISOString(),
      feeCollectionPerformance: feeMetrics,
      approvalQueues: {
        pendingExpensesCount: pendingExpenses.length,
        pendingExpensesTotalMinor: pendingExpenses.reduce((s, e) => s + e.amountMinor, 0),
        pendingPayrollRunsCount: pendingPayroll.length,
        pendingDisbursementsCount: pendingDisbursements.length
      },
      financialStatements: {
        trialBalance,
        incomeStatement,
        balanceSheet
      },
      subledgerToGlReconciliation: {
        subledgerJournalCount: reconciliation.subledgerJournalCount,
        consolidatedGlJournalCount: reconciliation.consolidatedGlJournalCount,
        unpostedSubledgerCount: reconciliation.unpostedSubledgerJournalIds.length,
        varianceMinor: reconciliation.varianceMinor,
        reconciled: reconciliation.reconciled
      },
      recentExpenses: recentExpenses.slice(0, 20),
      recentPayrollRuns: recentPayrollRuns.slice(0, 10),
      recentDisbursements: recentDisbursements.slice(0, 20)
    };
  }

  /**
   * Resolves the authenticated student's own canonical `student_id` strictly inside
   * the verified tenant & school boundary, rejecting any cross-student spoofing attempt.
   */
  private async resolveAuthenticatedStudentIdTx(
    client: DatabaseClient,
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    requestedStudentId?: string
  ): Promise<string> {
    const actorUserId = principal.userId || '';
    if (!UUID_RE.test(actorUserId)) {
      throw new F20SuitePortalError('FORBIDDEN', 'Authenticated student user identity is required.', 401);
    }

    const res = await client.query<{ id: string }>(
      `SELECT id FROM production.students
       WHERE tenant_id = $1 AND school_id = $2 AND (user_id = $3 OR id = $3)
       LIMIT 1`,
      [principal.tenantId, schoolId, actorUserId]
    );
    const resolvedStudentId = res.rows[0]?.id;
    if (!resolvedStudentId) {
      throw new F20SuitePortalError(
        'STUDENT_IDENTITY_NOT_FOUND',
        'No active student record is bound to the authenticated user in this school.',
        403
      );
    }

    if (requestedStudentId && requestedStudentId.trim() && requestedStudentId.trim() !== resolvedStudentId) {
      emitSecurityAudit({
        tenantId: principal.tenantId,
        actor: actorUserId,
        actorRole: principal.role || 'student',
        action: 'f20.student.cross_student_access_blocked',
        target: `student:${requestedStudentId}`,
        result: 'BLOCKED',
        details: { schoolId, authenticatedStudentId: resolvedStudentId, requestedStudentId }
      });
      throw new F20SuitePortalError(
        'STUDENT_SELF_ISOLATION_VIOLATION',
        'Students may only view their own fee obligations, invoices, balances, and receipts.',
        403
      );
    }

    return resolvedStudentId;
  }

  private async fetchStudentFinanceDataTx(
    client: DatabaseClient,
    tenantId: string,
    schoolId: string,
    studentId: string
  ): Promise<{
    totals: { totalInvoicedMinor: number; totalPaidMinor: number; totalOutstandingMinor: number; currency: string };
    invoices: StudentInvoiceSummary[];
    receipts: OfficialReceiptSummary[];
    payments: PaymentHistoryItem[];
    refunds: RefundStatusItem[];
  }> {
    const [invRes, rcptRes, txRes] = await Promise.all([
      client.query<Record<string, unknown>>(
        `SELECT id, invoice_number, student_id, academic_session, term, currency,
                gross_amount_minor, net_amount_minor, paid_amount_minor, status, due_date, issued_at
         FROM school_finance.student_invoices
         WHERE tenant_id = $1 AND school_id = $2 AND student_id = $3
         ORDER BY issued_at DESC LIMIT 100`,
        [tenantId, schoolId, studentId]
      ),
      client.query<Record<string, unknown>>(
        `SELECT id, receipt_number, invoice_id, transaction_id, student_id,
                amount_minor, currency, verification_hash, issued_at
         FROM school_finance.official_receipts
         WHERE tenant_id = $1 AND school_id = $2 AND student_id = $3
         ORDER BY issued_at DESC LIMIT 100`,
        [tenantId, schoolId, studentId]
      ),
      client.query<Record<string, unknown>>(
        `SELECT id, invoice_id, student_id, provider, reference, amount_minor, currency, status, created_at
         FROM school_finance.psp_transactions
         WHERE tenant_id = $1 AND school_id = $2 AND student_id = $3
         ORDER BY created_at DESC LIMIT 100`,
        [tenantId, schoolId, studentId]
      )
    ]);

    const txIds = txRes.rows.map(r => String(r.id));
    let refunds: RefundStatusItem[] = [];
    if (txIds.length > 0) {
      const refRes = await client.query<Record<string, unknown>>(
        `SELECT id, transaction_id, amount_minor, reason, status, provider_refund_ref, settled_at
         FROM school_finance.refunds_and_reversals
         WHERE tenant_id = $1 AND school_id = $2 AND transaction_id = ANY($3::uuid[])
         ORDER BY created_at DESC LIMIT 50`,
        [tenantId, schoolId, txIds]
      );
      refunds = refRes.rows.map(r => ({
        refundId: String(r.id),
        transactionId: String(r.transaction_id),
        amountMinor: Number(r.amount_minor || 0),
        reason: String(r.reason || ''),
        status: String(r.status || 'pending'),
        providerRefundRef: r.provider_refund_ref ? String(r.provider_refund_ref) : null,
        settledAt: r.settled_at ? new Date(String(r.settled_at)).toISOString() : null
      }));
    }

    const invoices: StudentInvoiceSummary[] = invRes.rows.map(r => {
      const net = Number(r.net_amount_minor || r.gross_amount_minor || 0);
      const paid = Number(r.paid_amount_minor || 0);
      return {
        invoiceId: String(r.id),
        invoiceNumber: String(r.invoice_number),
        studentId: String(r.student_id),
        academicSession: String(r.academic_session || ''),
        term: String(r.term || ''),
        currency: String(r.currency || 'NGN'),
        grossAmountMinor: Number(r.gross_amount_minor || net),
        netAmountMinor: net,
        paidAmountMinor: paid,
        balanceMinor: Math.max(0, net - paid),
        status: String(r.status || 'issued'),
        dueDate: String(r.due_date || '').slice(0, 10),
        issuedAt: r.issued_at ? new Date(String(r.issued_at)).toISOString() : ''
      };
    });

    const receipts: OfficialReceiptSummary[] = rcptRes.rows.map(r => ({
      receiptId: String(r.id),
      receiptNumber: String(r.receipt_number),
      invoiceId: String(r.invoice_id),
      transactionId: String(r.transaction_id),
      studentId: String(r.student_id),
      amountMinor: Number(r.amount_minor || 0),
      currency: String(r.currency || 'NGN'),
      verificationHash: String(r.verification_hash || ''),
      issuedAt: r.issued_at ? new Date(String(r.issued_at)).toISOString() : ''
    }));

    const payments: PaymentHistoryItem[] = txRes.rows.map(r => ({
      transactionId: String(r.id),
      invoiceId: String(r.invoice_id),
      studentId: String(r.student_id),
      provider: String(r.provider || ''),
      reference: String(r.reference || ''),
      amountMinor: Number(r.amount_minor || 0),
      currency: String(r.currency || 'NGN'),
      status: String(r.status || 'initialized'),
      createdAt: r.created_at ? new Date(String(r.created_at)).toISOString() : ''
    }));

    const totalInvoicedMinor = invoices.reduce((s, i) => s + i.netAmountMinor, 0);
    const totalPaidMinor = invoices.reduce((s, i) => s + i.paidAmountMinor, 0);

    return {
      totals: {
        totalInvoicedMinor,
        totalPaidMinor,
        totalOutstandingMinor: Math.max(0, totalInvoicedMinor - totalPaidMinor),
        currency: invoices[0]?.currency || 'NGN'
      },
      invoices,
      receipts,
      payments,
      refunds
    };
  }

  /**
   * Suite 3 — Student-Facing Application Suite
   * Strictly returns ONLY the authenticated student's own invoices, balances,
   * payment status, payment history, and official receipts.
   */
  async getStudentSelfFinanceSummary(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    requestedStudentId?: string
  ): Promise<StudentSelfFinanceSummary> {
    this.assertValidUuid(schoolId, 'schoolId');
    return withTenantTransaction(this.pool, principal, async client => {
      const studentId = await this.resolveAuthenticatedStudentIdTx(client, principal, schoolId, requestedStudentId);
      const data = await this.fetchStudentFinanceDataTx(client, principal.tenantId, schoolId, studentId);
      return {
        suite: 'student_facing',
        canonicalFeatureId: 'school_finance',
        canonicalFeatureCode: 'F20',
        schoolId,
        studentId,
        totals: data.totals,
        invoices: data.invoices,
        receipts: data.receipts,
        payments: data.payments
      };
    });
  }

  /**
   * Resolves verified, non-revoked wards linked to the authenticated guardian user
   * with `can_view_finance = true`. Prevents all IDOR and revoked-guardian access.
   */
  private async listVerifiedGuardianWardsTx(
    client: DatabaseClient,
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<Array<{ studentId: string; wardName: string | null; canViewFinance: boolean }>> {
    const actorUserId = principal.userId || '';
    if (!UUID_RE.test(actorUserId)) {
      throw new F20SuitePortalError('FORBIDDEN', 'Authenticated guardian user identity is required.', 401);
    }

    const res = await client.query<{
      student_id: string;
      ward_name: string | null;
      can_view_finance: boolean;
    }>(
      `SELECT DISTINCT gwp.student_id,
              s.full_name AS ward_name,
              gwp.can_view_finance
       FROM production.guardian_identity_bindings gib
       INNER JOIN production.guardian_ward_permissions gwp
         ON gwp.tenant_id = gib.tenant_id
        AND gwp.school_id = gib.school_id
        AND gwp.guardian_id = gib.guardian_id
       LEFT JOIN production.students s
         ON s.tenant_id = gwp.tenant_id
        AND s.id = gwp.student_id
       WHERE gib.tenant_id = $1
         AND gib.school_id = $2
         AND gib.user_id = $3
         AND gib.verification_status = 'verified'
         AND gib.revoked_at IS NULL
         AND gwp.can_view_finance = true`,
      [principal.tenantId, schoolId, actorUserId]
    );

    return res.rows.map(r => ({
      studentId: String(r.student_id),
      wardName: r.ward_name ? String(r.ward_name) : null,
      canViewFinance: Boolean(r.can_view_finance)
    }));
  }

  /**
   * Suite 4 — Guardian-Facing Application Suite
   * Returns financial obligations, invoices, balances, receipts, payment history,
   * and refund status strictly for verified linked wards.
   */
  async getGuardianWardsFinance(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<{
    suite: 'guardian_facing';
    canonicalFeatureId: 'school_finance';
    canonicalFeatureCode: 'F20';
    schoolId: string;
    wards: GuardianWardFinanceSummary[];
  }> {
    this.assertValidUuid(schoolId, 'schoolId');
    return withTenantTransaction(this.pool, principal, async client => {
      const wards = await this.listVerifiedGuardianWardsTx(client, principal, schoolId);
      const summaries: GuardianWardFinanceSummary[] = [];
      for (const ward of wards) {
        const data = await this.fetchStudentFinanceDataTx(client, principal.tenantId, schoolId, ward.studentId);
        summaries.push({
          studentId: ward.studentId,
          wardName: ward.wardName,
          canViewFinance: ward.canViewFinance,
          ...data
        });
      }
      return {
        suite: 'guardian_facing',
        canonicalFeatureId: 'school_finance',
        canonicalFeatureCode: 'F20',
        schoolId,
        wards: summaries
      };
    });
  }

  async getGuardianSingleWardFinance(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    studentId: string
  ): Promise<GuardianWardFinanceSummary> {
    this.assertValidUuid(schoolId, 'schoolId');
    this.assertValidUuid(studentId, 'studentId');

    return withTenantTransaction(this.pool, principal, async client => {
      const wards = await this.listVerifiedGuardianWardsTx(client, principal, schoolId);
      const ward = wards.find(w => w.studentId === studentId);
      if (!ward) {
        emitSecurityAudit({
          tenantId: principal.tenantId,
          actor: principal.userId || 'unknown',
          actorRole: principal.role || 'guardian',
          action: 'f20.guardian.unlinked_ward_access_blocked',
          target: `student:${studentId}`,
          result: 'BLOCKED',
          details: { schoolId, requestedStudentId: studentId }
        });
        throw new F20SuitePortalError(
          'GUARDIAN_WARD_ACCESS_DENIED',
          'Access denied: guardian does not have a verified active finance-authorized relationship with this student.',
          403
        );
      }

      const data = await this.fetchStudentFinanceDataTx(client, principal.tenantId, schoolId, studentId);
      return {
        studentId: ward.studentId,
        wardName: ward.wardName,
        canViewFinance: ward.canViewFinance,
        ...data
      };
    });
  }

  async initializeGuardianWardPayment(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      studentId: string;
      invoiceId: string;
      provider: SchoolSettlementProvider;
      amountMinor: number;
      customerEmail: string;
      idempotencyKey: string;
      allocationRuleId?: string;
    }
  ) {
    this.assertValidUuid(input.schoolId, 'schoolId');
    this.assertValidUuid(input.studentId, 'studentId');
    this.assertValidUuid(input.invoiceId, 'invoiceId');

    // Verify active guardian-ward finance authorization AND confirm invoice belongs to this exact ward
    await withTenantTransaction(this.pool, principal, async client => {
      const wards = await this.listVerifiedGuardianWardsTx(client, principal, input.schoolId);
      if (!wards.some(w => w.studentId === input.studentId)) {
        emitSecurityAudit({
          tenantId: principal.tenantId,
          actor: principal.userId || 'unknown',
          actorRole: principal.role || 'guardian',
          action: 'f20.guardian.unlinked_ward_payment_blocked',
          target: `student:${input.studentId}:invoice:${input.invoiceId}`,
          result: 'BLOCKED',
          details: { schoolId: input.schoolId, studentId: input.studentId, invoiceId: input.invoiceId }
        });
        throw new F20SuitePortalError(
          'GUARDIAN_WARD_ACCESS_DENIED',
          'Payment initiation denied: guardian is not verified and finance-authorized for this student.',
          403
        );
      }

      const invRes = await client.query<{ id: string; student_id: string }>(
        `SELECT id, student_id FROM school_finance.student_invoices
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3`,
        [principal.tenantId, input.schoolId, input.invoiceId]
      );
      if (invRes.rows.length === 0) {
        throw new F20SuitePortalError('NOT_FOUND', 'Student invoice not found in this school.', 404);
      }
      if (invRes.rows[0].student_id !== input.studentId) {
        throw new F20SuitePortalError(
          'GUARDIAN_WARD_ACCESS_DENIED',
          'Invoice does not belong to the specified verified ward.',
          403
        );
      }
    });

    if (!input.allocationRuleId?.trim()) {
      throw new F20SuitePortalError(
        'VALIDATION_ERROR',
        'An approved allocationRuleId is required to initiate a verified ward payment.',
        400
      );
    }

    return this.bursary.initializePayment(principal, {
      applicationInstanceId: input.applicationInstanceId,
      schoolId: input.schoolId,
      invoiceId: input.invoiceId,
      amountMinor: input.amountMinor,
      customerEmail: input.customerEmail,
      idempotencyKey: input.idempotencyKey,
      allocationRuleId: input.allocationRuleId.trim()
    });
  }
}
