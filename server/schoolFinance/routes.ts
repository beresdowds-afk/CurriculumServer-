import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  SchoolFinanceAccountingError,
  SchoolFinanceAccountingService
} from './accountingService';

export interface CreateSchoolFinanceAccountingRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
}

function sendError(req: Request, res: Response, err: unknown): void {
  if (err instanceof SchoolFinanceAccountingError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
      correlationId: req.correlationId
    });
    return;
  }
  res.status(503).json({
    success: false,
    code: 'SCHOOL_FINANCE_ACCOUNTING_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'School finance accounting service unavailable.',
    correlationId: req.correlationId
  });
}

export function createSchoolFinanceAccountingRouter(
  options: CreateSchoolFinanceAccountingRouterOptions
): Router {
  const router = express.Router();

  const requireService = (res: Response): SchoolFinanceAccountingService | null => {
    const pool = options.getPool();
    if (!pool) {
      res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
      return null;
    }
    return new SchoolFinanceAccountingService(pool);
  };

  router.get(
    '/school-finance-accounting/accounts',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceAccountingRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const accounts = await service.listAccounts(principal, String(req.query.schoolId || ''));
        res.json({ success: true, accounts });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/school-finance-accounting/accounts',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceAccountingPost),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const account = await service.createAccount(principal, {
          schoolId: String(req.body?.schoolId || ''),
          accountCode: String(req.body?.accountCode || ''),
          accountName: String(req.body?.accountName || ''),
          accountType: req.body?.accountType,
          currency: req.body?.currency
        });
        res.status(201).json({ success: true, account });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/school-finance-accounting/accounts/seed-default',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceAccountingPost),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const accounts = await service.seedDefaultAccounts(
          principal,
          String(req.body?.schoolId || ''),
          typeof req.body?.currency === 'string' ? req.body.currency : 'NGN'
        );
        res.status(201).json({ success: true, accounts });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/school-finance-accounting/journals',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceAccountingRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const journals = await service.listJournals(principal, String(req.query.schoolId || ''));
        res.json({ success: true, journals });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/school-finance-accounting/journals',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceAccountingPost),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const journal = await service.postJournalEntry(principal, {
          schoolId: String(req.body?.schoolId || ''),
          entryDate: req.body?.entryDate,
          description: String(req.body?.description || ''),
          sourceType: req.body?.sourceType,
          sourceReferenceId: req.body?.sourceReferenceId,
          currency: req.body?.currency,
          lines: Array.isArray(req.body?.lines) ? req.body.lines : []
        });
        res.status(201).json({ success: true, journal });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/school-finance-accounting/journals/:journalId/reverse',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceAccountingPost),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const reversal = await service.reverseJournalEntry(
          principal,
          req.params.journalId,
          String(req.body?.reason || '')
        );
        res.status(201).json({ success: true, reversal });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/school-finance-accounting/expenses',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceExpensesManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const expense = await service.submitExpense(principal, {
          schoolId: String(req.body?.schoolId || ''),
          category: String(req.body?.category || ''),
          vendorName: String(req.body?.vendorName || ''),
          description: String(req.body?.description || ''),
          amountMinor: Number(req.body?.amountMinor),
          currency: req.body?.currency,
          expenseAccountId: String(req.body?.expenseAccountId || ''),
          paymentAccountId: String(req.body?.paymentAccountId || ''),
          voucherStorageObjectId: req.body?.voucherStorageObjectId ?? null
        });
        res.status(201).json({ success: true, expense });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/school-finance-accounting/expenses/:expenseId/approve',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceExpensesApprove),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const result = await service.approveExpense(
          principal,
          req.params.expenseId,
          req.body?.decision === 'rejected' ? 'rejected' : 'approved'
        );
        res.json({ success: true, ...result });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/school-finance-accounting/payroll',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinancePayrollManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const payrollRun = await service.createPayrollRun(principal, {
          schoolId: String(req.body?.schoolId || ''),
          payPeriod: String(req.body?.payPeriod || ''),
          currency: req.body?.currency,
          lineItems: Array.isArray(req.body?.lineItems) ? req.body.lineItems : []
        });
        res.status(201).json({ success: true, payrollRun });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/school-finance-accounting/payroll/:payrollId/approve',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinancePayrollApprove),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const result = await service.approvePayrollRun(principal, req.params.payrollId, {
          decision: req.body?.decision === 'rejected' ? 'rejected' : 'approved',
          salaryExpenseAccountId: req.body?.salaryExpenseAccountId,
          payrollLiabilityAccountId: req.body?.payrollLiabilityAccountId,
          deductionsLiabilityAccountId: req.body?.deductionsLiabilityAccountId
        });
        res.json({ success: true, ...result });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/school-finance-accounting/disbursements',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinancePayrollManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const disbursement = await service.requestDisbursement(principal, {
          schoolId: String(req.body?.schoolId || ''),
          disbursementType: req.body?.disbursementType,
          referenceId: String(req.body?.referenceId || ''),
          beneficiaryName: String(req.body?.beneficiaryName || ''),
          amountMinor: Number(req.body?.amountMinor),
          currency: req.body?.currency
        });
        res.status(201).json({ success: true, disbursement });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/school-finance-accounting/disbursements/:disbursementId/authorize',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinancePayrollApprove),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const disbursement = await service.authorizeDisbursement(
          principal,
          req.params.disbursementId,
          req.body?.decision === 'rejected' ? 'rejected' : 'authorized'
        );
        res.json({ success: true, disbursement });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/school-finance-accounting/expenses',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceAccountingRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const expenses = await service.listExpenses(principal, String(req.query.schoolId || ''));
        res.json({ success: true, expenses });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/school-finance-accounting/payroll',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceAccountingRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const payrollRuns = await service.listPayrollRuns(principal, String(req.query.schoolId || ''));
        res.json({ success: true, payrollRuns });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/school-finance-accounting/disbursements',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceAccountingRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const disbursements = await service.listDisbursements(principal, String(req.query.schoolId || ''));
        res.json({ success: true, disbursements });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/school-finance-accounting/reconciliation/subledger',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceStatementsRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const reconciliation = await service.reconcileBursarySubledgerToGeneralLedger(
          principal,
          String(req.query.schoolId || '')
        );
        res.json({ success: true, reconciliation });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/school-finance-accounting/reconciliation/subledger/backfill',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceAccountingPost),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const result = await service.backfillUnpostedSubledgerJournals(
          principal,
          String(req.body?.schoolId || '')
        );
        res.json({ success: true, ...result });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/school-finance-accounting/statements/:statementType',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceStatementsRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const statement = await service.generateFinancialStatement(
          principal,
          String(req.query.schoolId || ''),
          req.params.statementType as 'trial_balance' | 'income_statement' | 'balance_sheet'
        );
        res.json({ success: true, statement });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  return router;
}
