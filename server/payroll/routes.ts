/**
 * F21 — Staff Salaries, Allowances & Payments Management Express Router
 *
 * Mounted at `/api/v1/school-payroll/*`.
 * Security guarantees:
 *   - Every route requires authenticated tenant context (`req.trustedTenantContext`)
 *     and server-side RBAC (`authorizationMiddleware.requirePermission(...)`).
 *   - `tenantId` is derived EXCLUSIVELY from `req.trustedTenantContext` (never from
 *     client body/query/headers).
 *   - No raw PSP credentials are accepted or returned on any endpoint.
 *   - Self-service payslip endpoint `/me/payslips` enforces strict owner isolation.
 */

import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { StaffPayrollError, type StaffPayrollService } from './payrollService';

export interface StaffPayrollRouterOptions {
  readonly service?: StaffPayrollService;
  readonly getService?: () => StaffPayrollService | null;
  readonly authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
}

interface AuthenticatedPayrollRequest extends Request {
  trustedTenantContext?: VerifiedTenantPrincipal;
  authorizedPrincipal?: AuthorizedPrincipal;
  correlationId?: string;
}

function getContext(req: Request): {
  principal: VerifiedTenantPrincipal;
  actor: AuthorizedPrincipal;
  schoolId: string;
} {
  const authReq = req as AuthenticatedPayrollRequest;
  const principal = authReq.trustedTenantContext;
  const actor = authReq.authorizedPrincipal;
  if (!principal || !actor) {
    throw new StaffPayrollError('UNAUTHENTICATED', 'Authenticated tenant context is required.', 401);
  }
  const schoolId =
    (typeof req.params.schoolId === 'string' && req.params.schoolId) ||
    (typeof req.query.schoolId === 'string' && req.query.schoolId) ||
    (typeof req.body?.schoolId === 'string' && req.body.schoolId) ||
    principal.applicationInstanceId ||
    '';
  if (!schoolId) {
    throw new StaffPayrollError('SCHOOL_ID_REQUIRED', 'schoolId is required.', 400);
  }
  return { principal, actor, schoolId };
}

function handlePayrollError(res: Response, err: unknown): void {
  if (err instanceof StaffPayrollError) {
    res.status(err.statusCode).json({
      success: false,
      code: err.code,
      error: err.message
    });
    return;
  }
  const msg = err instanceof Error ? err.message : 'Unexpected payroll server error.';
  if (msg.includes('F21_FINALIZED_') || msg.includes('DUPLICATE_')) {
    res.status(409).json({ success: false, code: 'CONFLICT', error: msg });
    return;
  }
  res.status(500).json({
    success: false,
    code: 'INTERNAL_PAYROLL_ERROR',
    error: 'Internal payroll processing error.'
  });
}

export function createStaffPayrollRouter(options: StaffPayrollRouterOptions): Router {
  const router = express.Router();
  const { authorizationMiddleware } = options;
  const resolveService = (): StaffPayrollService => {
    const svc = options.service ?? options.getService?.() ?? null;
    if (!svc) {
      throw new StaffPayrollError(
        'PAYROLL_SERVICE_UNAVAILABLE',
        'F21 Staff Payroll persistence runtime is not currently connected.',
        503
      );
    }
    return svc;
  };
  const service = new Proxy({} as StaffPayrollService, {
    get(_target, prop) {
      const resolved = resolveService();
      const value = resolved[prop as keyof StaffPayrollService];
      return typeof value === 'function' ? value.bind(resolved) : value;
    }
  });

  // Readiness & Eligible School PSPs
  router.get(
    '/school-payroll/readiness',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollView),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const readiness = await service.getReadinessStatus(principal, actor, schoolId);
        res.json({ success: true, readiness });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.get(
    '/school-payroll/psps/eligible',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollView),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const providers = await service.listEligiblePsps(principal, actor, schoolId);
        res.json({ success: true, providers });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  // Governance & Provisioning Lifecycle
  router.post(
    '/school-payroll/provision',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollConfigurationManage),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const config = await service.provisionFeature(principal, actor, {
          schoolId,
          applicationInstanceId: String(req.body?.applicationInstanceId || principal.applicationInstanceId || schoolId),
          governanceMode: req.body?.governanceMode,
          currencyCode: req.body?.currencyCode,
          defaultPayFrequency: req.body?.defaultPayFrequency,
          taxJurisdiction: req.body?.taxJurisdiction,
          payeEnabled: req.body?.payeEnabled,
          pensionEnabled: req.body?.pensionEnabled,
          pensionEmployeeRateBps: req.body?.pensionEmployeeRateBps,
          pensionEmployerRateBps: req.body?.pensionEmployerRateBps
        });
        res.status(201).json({ success: true, config });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.get(
    '/school-payroll/governance',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollView),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const config = await service.getGovernanceConfig(principal, actor, schoolId);
        res.json({ success: true, config });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.put(
    '/school-payroll/governance',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollConfigurationManage),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const config = await service.updateGovernanceConfig(principal, actor, schoolId, req.body || {});
        res.json({ success: true, config });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  // Staff Payroll Profiles, HR Sync, Grades, Allowances, Deductions
  router.post(
    '/school-payroll/employees/sync-hr',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollStaffManage),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const result = await service.syncEmployeesFromHr(principal, actor, schoolId);
        res.json({ success: true, ...result });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.get(
    '/school-payroll/employees',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollView),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const employees = await service.listEmployeeProfiles(principal, actor, schoolId);
        res.json({ success: true, employees });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/employees',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollStaffManage),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const profile = await service.upsertEmployeePayrollProfile(principal, actor, schoolId, req.body || {});
        res.status(201).json({ success: true, profile });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.get(
    '/school-payroll/salary-grades',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollView),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const grades = await service.listSalaryGrades(principal, actor, schoolId);
        res.json({ success: true, grades });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/salary-grades',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollCompensationManage),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const grade = await service.createSalaryGrade(principal, actor, schoolId, req.body || {});
        res.status(201).json({ success: true, grade });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/allowances',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollAllowancesManage),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const allowance = await service.addAllowance(principal, actor, schoolId, req.body || {});
        res.status(201).json({ success: true, allowance });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/deductions',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollDeductionsManage),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const deduction = await service.addDeduction(principal, actor, schoolId, req.body || {});
        res.status(201).json({ success: true, deduction });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  // Payroll Batches & Workflow Transitions
  router.get(
    '/school-payroll/batches',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollView),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const batches = await service.listBatches(principal, actor, schoolId);
        res.json({ success: true, batches });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/batches',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollPrepare),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const batch = await service.createPayrollBatch(principal, actor, schoolId, req.body || {});
        res.status(201).json({ success: true, batch });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.get(
    '/school-payroll/batches/:batchId',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollView),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const detail = await service.getBatchDetail(principal, actor, schoolId, req.params.batchId);
        res.json({ success: true, ...detail });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/batches/:batchId/calculate',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollPrepare),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const result = await service.calculatePayrollBatch(
          principal,
          actor,
          schoolId,
          req.params.batchId,
          req.body
        );
        res.json({ success: true, ...result });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/batches/:batchId/review',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollReview),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const batch = await service.reviewPayrollBatch(principal, actor, schoolId, req.params.batchId);
        res.json({ success: true, batch });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/batches/:batchId/submit',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollSubmit),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const batch = await service.submitPayrollBatch(principal, actor, schoolId, req.params.batchId);
        res.json({ success: true, batch });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/batches/:batchId/reject',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollReview),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const batch = await service.rejectPayrollBatch(
          principal,
          actor,
          schoolId,
          req.params.batchId,
          String(req.body?.reason || '')
        );
        res.json({ success: true, batch });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/batches/:batchId/finalize',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollFinalize),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const result = await service.approveAndFinalizePayrollBatch(
          principal,
          actor,
          schoolId,
          req.params.batchId
        );
        res.json({ success: true, ...result });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  // Payment Authorization, Initiation, Verification & Retry
  router.post(
    '/school-payroll/batches/:batchId/authorize-payment',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollPaymentAuthorize),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const batch = await service.authorizePayrollPayment(
          principal,
          actor,
          schoolId,
          req.params.batchId,
          { selectedPspProvider: req.body?.selectedPspProvider }
        );
        res.json({ success: true, batch });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/batches/:batchId/initiate-payment',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollPaymentInitiate),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const corrId = (req as AuthenticatedPayrollRequest).correlationId;
        const result = await service.initiatePayrollPayment(
          principal,
          actor,
          schoolId,
          req.params.batchId,
          corrId
        );
        res.json({ success: true, ...result });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/payments/:instructionId/verify',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollReconcile),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const corrId = (req as AuthenticatedPayrollRequest).correlationId;
        const result = await service.verifyAndReconcileInstruction(
          principal,
          actor,
          schoolId,
          req.params.instructionId,
          corrId
        );
        res.json({ success: true, ...result });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/payments/:instructionId/retry',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollReconcile),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const corrId = (req as AuthenticatedPayrollRequest).correlationId;
        const result = await service.retryFailedInstruction(
          principal,
          actor,
          schoolId,
          req.params.instructionId,
          corrId
        );
        res.json({ success: true, ...result });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  // F20 Accounting Events & Audit Trail
  router.get(
    '/school-payroll/f20-events',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollReportsView),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const batchId = typeof req.query.batchId === 'string' ? req.query.batchId : undefined;
        const events = await service.listF20Events(principal, actor, schoolId, batchId);
        res.json({ success: true, events });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.post(
    '/school-payroll/f20-events/retry',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollReconcile),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const events = await service.retryPendingF20Events(principal, actor, schoolId);
        res.json({ success: true, events });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  router.get(
    '/school-payroll/audit',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollReportsView),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 100;
        const events = await service.listAuditEvents(principal, actor, schoolId, limit);
        res.json({ success: true, events });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  // Strict Self-Service Employee Payslips (Owner-Only)
  router.get(
    '/school-payroll/me/payslips',
    authorizationMiddleware.requirePermission(PERMISSIONS.payrollSelfRead),
    async (req, res) => {
      try {
        const { principal, actor, schoolId } = getContext(req);
        const requestedTargetEmployeeId =
          typeof req.query.employeeId === 'string' ? req.query.employeeId : null;
        const data = await service.getMyPayslipsAndCompensation(principal, actor, {
          schoolId,
          userId: actor.userId,
          requestedTargetEmployeeId
        });
        res.json({ success: true, ...data });
      } catch (err) {
        handlePayrollError(res, err);
      }
    }
  );

  return router;
}
