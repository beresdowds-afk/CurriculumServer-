import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { F20SuitePortalError, F20SuitePortalService } from './suitePortalService';
import { LegacyF11MigrationError, LegacyF11ToF20MigrationService } from './f11ToF20MigrationService';
import { F20PaymentBridgeError, F20PaymentProvisioningBridge } from './f20PaymentProvisioningBridge';
import { BursaryEngineError } from '../bursary/bursaryService';

export interface CreateF20SuitePortalRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
}

function sendPortalError(req: Request, res: Response, err: unknown): void {
  if (
    err instanceof F20SuitePortalError ||
    err instanceof LegacyF11MigrationError ||
    err instanceof F20PaymentBridgeError ||
    err instanceof BursaryEngineError
  ) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      correlationId: req.correlationId
    });
    return;
  }
  res.status(503).json({
    success: false,
    code: 'F20_SCHOOL_FINANCE_SUITE_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'F20 School Finance suite endpoint unavailable.',
    correlationId: req.correlationId
  });
}

export function createF20SuitePortalRouter(options: CreateF20SuitePortalRouterOptions): Router {
  const router = express.Router();

  const requirePool = (res: Response): DatabasePool | null => {
    const pool = options.getPool();
    if (!pool) {
      res.status(503).json({
        success: false,
        code: 'DATABASE_UNAVAILABLE',
        error: 'PostgreSQL is not configured.'
      });
      return null;
    }
    return pool;
  };

  // Suite 2 — School Management and Operations Dashboard
  router.get(
    '/school-finance/management/dashboard',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceManagementOverviewRead),
    async (req: Request, res: Response) => {
      try {
        const pool = requirePool(res);
        if (!pool) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const service = new F20SuitePortalService(pool);
        const dashboard = await service.getManagementDashboard(principal, String(req.query.schoolId || ''));
        res.json({ success: true, dashboard });
      } catch (err) {
        sendPortalError(req, res, err);
      }
    }
  );

  // Suite 3 — Student-Facing Self-Finance Summary (strictly own obligations/invoices/receipts)
  router.get(
    '/school-finance/student/me/summary',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceStudentSelfRead),
    async (req: Request, res: Response) => {
      try {
        const pool = requirePool(res);
        if (!pool) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const service = new F20SuitePortalService(pool);
        const summary = await service.getStudentSelfFinanceSummary(
          principal,
          String(req.query.schoolId || ''),
          typeof req.query.studentId === 'string' ? req.query.studentId : undefined
        );
        res.json({ success: true, summary });
      } catch (err) {
        sendPortalError(req, res, err);
      }
    }
  );

  // Suite 4 — Guardian-Facing Linked Wards Finance Summary
  router.get(
    '/school-finance/guardian/me/wards/finance',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceGuardianWardRead),
    async (req: Request, res: Response) => {
      try {
        const pool = requirePool(res);
        if (!pool) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const service = new F20SuitePortalService(pool);
        const result = await service.getGuardianWardsFinance(principal, String(req.query.schoolId || ''));
        res.json({ success: true, ...result });
      } catch (err) {
        sendPortalError(req, res, err);
      }
    }
  );

  // Suite 4 — Guardian-Facing Single Verified Ward Invoices & Receipts
  router.get(
    '/school-finance/guardian/me/wards/:studentId/invoices',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceGuardianWardRead),
    async (req: Request, res: Response) => {
      try {
        const pool = requirePool(res);
        if (!pool) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const service = new F20SuitePortalService(pool);
        const ward = await service.getGuardianSingleWardFinance(
          principal,
          String(req.query.schoolId || ''),
          req.params.studentId
        );
        res.json({ success: true, ward });
      } catch (err) {
        sendPortalError(req, res, err);
      }
    }
  );

  // Suite 4 — Guardian-Facing Verified Ward Payment Initiation
  router.post(
    '/school-finance/guardian/me/wards/:studentId/payments/initialize',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceGuardianWardPay),
    async (req: Request, res: Response) => {
      try {
        const pool = requirePool(res);
        if (!pool) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const service = new F20SuitePortalService(pool);
        const payment = await service.initializeGuardianWardPayment(principal, {
          applicationInstanceId: String(req.body?.applicationInstanceId || ''),
          schoolId: String(req.body?.schoolId || ''),
          studentId: req.params.studentId,
          invoiceId: String(req.body?.invoiceId || ''),
          provider: req.body?.provider,
          amountMinor: Number(req.body?.amountMinor),
          customerEmail: String(req.body?.customerEmail || principal.email || ''),
          idempotencyKey: String(req.body?.idempotencyKey || ''),
          allocationRuleId: req.body?.allocationRuleId
        });
        res.status(201).json({ success: true, payment });
      } catch (err) {
        sendPortalError(req, res, err);
      }
    }
  );

  // F20 Payment Provisioning Runtime Status Verification (per-school, fail-closed)
  router.get(
    '/school-finance/schools/:schoolId/f20-runtime-status',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementRead),
    async (req: Request, res: Response) => {
      try {
        const pool = requirePool(res);
        if (!pool) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const bridge = new F20PaymentProvisioningBridge(pool);
        const report = await bridge.inspectPersistedRuntimeStatus(principal, {
          schoolId: req.params.schoolId,
          schoolInstanceId: String(req.query.schoolInstanceId || ''),
          onlinePaymentsEnabled: req.query.onlinePaymentsEnabled !== 'false'
        });
        res.json({ success: true, report });
      } catch (err) {
        sendPortalError(req, res, err);
      }
    }
  );

  // Controlled Legacy F11 -> Canonical F20 Migration Endpoint (Admin-only, idempotent)
  router.post(
    '/school-finance/instances/:instanceId/migrate-legacy-f11',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceAccountingPost),
    async (req: Request, res: Response) => {
      try {
        const pool = requirePool(res);
        if (!pool) return;
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const migrationService = new LegacyF11ToF20MigrationService(pool);
        const result = await migrationService.migrateSchoolInstanceToCanonicalF20(principal, {
          applicationInstanceId: req.params.instanceId,
          schoolId: typeof req.body?.schoolId === 'string' ? req.body.schoolId : undefined
        });
        res.json({ success: true, migration: result });
      } catch (err) {
        sendPortalError(req, res, err);
      }
    }
  );

  return router;
}
