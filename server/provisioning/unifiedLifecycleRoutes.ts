/**
 * Production Express Routes for the Unified End-to-End School Instance
 * Provisioning (Mode A) & Composition Upgrade (Mode B) Lifecycle.
 *
 * Mounted at `/api/v1/school-lifecycle` in `server.ts`.
 * Routes all operations through the single authoritative orchestrator
 * (`FeatureProvisioningOrchestrator`) backed by PostgreSQL Migration 095
 * (`PostgresUnifiedProvisioningLifecycleRepository`).
 *
 * Security:
 *   - Every endpoint enforces Central IAM / tenant RBAC via `authorizationMiddleware`.
 *   - Privileged approvals & activation require `platformAdministrator` (super_admin).
 *   - Tenant-scoped operations enforce strict principal tenant matching.
 *   - Fail-closed `503 DATABASE_UNAVAILABLE` if PostgreSQL pool is unconfigured
 *     (NEVER falls back to in-memory persistence in production).
 */

import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { CsIimeExecutionEngine } from '../csiime/executionEngine';
import type { ShellScriptGovernanceService } from '../csiime/shellScriptGovernanceService';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { UnifiedProvisioningLifecycleStore } from '../db/unifiedProvisioningLifecycleRepository';
import { FeatureProvisioningOrchestrator } from '../features/provisioningOrchestrator';
import {
  UnifiedLifecycleError,
  type UnifiedLifecycleExecutionAdapters
} from './unifiedLifecycleCoordinator';
import {
  UNIFIED_LIFECYCLE_STATUS_META,
  UNIFIED_SCHOOL_LIFECYCLE_STATUSES,
  areAllMandatoryActivationGatesPassed,
  type UnifiedSchoolLifecycleStatus
} from '../../packages/shared-types/src/unifiedSchoolLifecycle';

export interface CreateUnifiedSchoolLifecycleRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<
    AuthorizationMiddleware,
    'requirePermission' | 'platformAdministrator'
  >;
  getCsIimeEngine?: () => CsIimeExecutionEngine | undefined;
  shellScriptGovernance?: ShellScriptGovernanceService;
  /** Optional store injection strictly for integration tests; production uses PostgreSQL pool. */
  testStoreOverride?: UnifiedProvisioningLifecycleStore;
  /** Optional execution adapters factory for production runtime wiring or tests. */
  buildExecutionAdapters?: (req: Request) => UnifiedLifecycleExecutionAdapters;
}

function resolvePrincipal(req: Request): VerifiedTenantPrincipal | null {
  return (req as unknown as { verifiedPrincipal?: VerifiedTenantPrincipal }).verifiedPrincipal ?? null;
}

function sendLifecycleError(req: Request, res: Response, err: unknown): void {
  if (err instanceof UnifiedLifecycleError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
      correlationId: req.correlationId
    });
    return;
  }
  const message = err instanceof Error ? err.message : 'Unified lifecycle operation failed.';
  if (message.startsWith('IDEMPOTENCY_CONFLICT')) {
    res.status(409).json({
      success: false,
      code: 'IDEMPOTENCY_CONFLICT',
      error: message,
      correlationId: req.correlationId
    });
    return;
  }
  if (message.startsWith('CROSS_TENANT_ACCESS_FORBIDDEN')) {
    res.status(403).json({
      success: false,
      code: 'CROSS_TENANT_ACCESS_FORBIDDEN',
      error: message,
      correlationId: req.correlationId
    });
    return;
  }
  res.status(503).json({
    success: false,
    code: 'UNIFIED_LIFECYCLE_UNAVAILABLE',
    error: message,
    correlationId: req.correlationId
  });
}

export function createUnifiedSchoolLifecycleRouter(
  options: CreateUnifiedSchoolLifecycleRouterOptions
): Router {
  const router = express.Router();

  const buildOrchestrator = (res: Response, req: Request): FeatureProvisioningOrchestrator | null => {
    const pool = options.getPool();
    if (!pool && !options.testStoreOverride) {
      res.status(503).json({
        success: false,
        code: 'DATABASE_UNAVAILABLE',
        error:
          'Durable PostgreSQL persistence is required for the unified school provisioning and composition lifecycle.',
        correlationId: req.correlationId
      });
      return null;
    }
    return new FeatureProvisioningOrchestrator(
      pool as DatabasePool,
      process.env,
      {
        csiimeEngine: options.getCsIimeEngine?.() ?? null,
        shellScriptGovernance: options.shellScriptGovernance ?? null,
        ...(options.testStoreOverride ? { unifiedLifecycleStore: options.testStoreOverride } : {})
      }
    );
  };

  // Catalog of all 14 governed lifecycle states for UI synchronization
  router.get(
    '/school-lifecycle/statuses',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    (_req: Request, res: Response) => {
      res.json({
        success: true,
        statuses: UNIFIED_SCHOOL_LIFECYCLE_STATUSES,
        metadata: UNIFIED_LIFECYCLE_STATUS_META
      });
    }
  );

  // 1. Dry-run composition & delta evaluation (Mode A or Mode B, zero state mutation)
  router.post(
    '/school-lifecycle/evaluate',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    async (req: Request, res: Response) => {
      const principal = resolvePrincipal(req);
      if (!principal) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const orchestrator = buildOrchestrator(res, req);
      if (!orchestrator) return;

      try {
        const body = req.body ?? {};
        const tenantId =
          principal.role === 'super_admin' && typeof body.tenantId === 'string' && body.tenantId.trim()
            ? body.tenantId.trim()
            : principal.tenantId;

        const evaluation = await orchestrator.evaluateUnifiedCompositionDryRun(principal, {
          ...body,
          tenantId,
          operationMode:
            body.operationMode === 'existing_instance_upgrade'
              ? 'existing_instance_upgrade'
              : 'new_school_instance'
        });
        res.json({ success: true, data: evaluation, correlationId: req.correlationId });
      } catch (err) {
        sendLifecycleError(req, res, err);
      }
    }
  );

  // 2. Mode A: Submit new school application instance provisioning request
  router.post(
    '/school-lifecycle/requests',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleManage),
    async (req: Request, res: Response) => {
      const principal = resolvePrincipal(req);
      if (!principal) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const orchestrator = buildOrchestrator(res, req);
      if (!orchestrator) return;

      try {
        const body = req.body ?? {};
        const tenantId =
          principal.role === 'super_admin' && typeof body.tenantId === 'string' && body.tenantId.trim()
            ? body.tenantId.trim()
            : principal.tenantId;
        const headerIdempotency =
          typeof req.headers['idempotency-key'] === 'string'
            ? req.headers['idempotency-key'].trim()
            : '';
        const idempotencyKey =
          (typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()) ||
          headerIdempotency;

        const adapters = options.buildExecutionAdapters?.(req) ?? {};
        const result = await orchestrator.submitUnifiedModeASchoolProvisioning(
          principal,
          {
            ...body,
            tenantId,
            idempotencyKey
          },
          adapters
        );
        res.status(result.idempotentReplay ? 200 : 201).json({
          success: true,
          idempotentReplay: result.idempotentReplay,
          data: result.run,
          allMandatoryGatesPassed: areAllMandatoryActivationGatesPassed(result.run.activationGates),
          correlationId: req.correlationId
        });
      } catch (err) {
        sendLifecycleError(req, res, err);
      }
    }
  );

  // 3. List Mode A & Mode B lifecycle runs (tenant-scoped or platform-wide for super_admin)
  router.get(
    '/school-lifecycle/runs',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    async (req: Request, res: Response) => {
      const principal = resolvePrincipal(req);
      if (!principal) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const orchestrator = buildOrchestrator(res, req);
      if (!orchestrator) return;

      try {
        const queryTenant =
          principal.role === 'super_admin' && typeof req.query.tenantId === 'string'
            ? req.query.tenantId.trim() || undefined
            : principal.tenantId;
        const runs = await orchestrator.listUnifiedLifecycleRuns(principal, {
          tenantId: queryTenant,
          applicationInstanceId:
            typeof req.query.applicationInstanceId === 'string'
              ? req.query.applicationInstanceId.trim() || undefined
              : undefined,
          operationMode:
            req.query.operationMode === 'new_school_instance' ||
            req.query.operationMode === 'existing_instance_upgrade'
              ? req.query.operationMode
              : undefined,
          unifiedStatus:
            typeof req.query.unifiedStatus === 'string' &&
            (UNIFIED_SCHOOL_LIFECYCLE_STATUSES as readonly string[]).includes(req.query.unifiedStatus)
              ? (req.query.unifiedStatus as UnifiedSchoolLifecycleStatus)
              : undefined,
          limit: typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined
        });
        res.json({ success: true, data: runs, correlationId: req.correlationId });
      } catch (err) {
        sendLifecycleError(req, res, err);
      }
    }
  );

  // 4. Inspect provisioning / upgrade run status, checkpoints, gates, and history
  router.get(
    '/school-lifecycle/runs/:runId',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    async (req: Request, res: Response) => {
      const principal = resolvePrincipal(req);
      if (!principal) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const orchestrator = buildOrchestrator(res, req);
      if (!orchestrator) return;

      try {
        const details = await orchestrator.getUnifiedLifecycleRunDetails(principal, req.params.runId);
        if (!details) {
          res.status(404).json({
            success: false,
            code: 'LIFECYCLE_RUN_NOT_FOUND',
            error: `Lifecycle run '${req.params.runId}' was not found.`,
            correlationId: req.correlationId
          });
          return;
        }
        res.json({
          success: true,
          data: details.run,
          events: details.events,
          allMandatoryGatesPassed: areAllMandatoryActivationGatesPassed(details.run.activationGates),
          statusMeta: UNIFIED_LIFECYCLE_STATUS_META[details.run.unifiedStatus],
          correlationId: req.correlationId
        });
      } catch (err) {
        sendLifecycleError(req, res, err);
      }
    }
  );

  // 5. View readiness, activation gates, and explicit blockers for a run
  router.get(
    '/school-lifecycle/runs/:runId/readiness',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    async (req: Request, res: Response) => {
      const principal = resolvePrincipal(req);
      if (!principal) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const orchestrator = buildOrchestrator(res, req);
      if (!orchestrator) return;

      try {
        const details = await orchestrator.getUnifiedLifecycleRunDetails(principal, req.params.runId);
        if (!details) {
          res.status(404).json({
            success: false,
            code: 'LIFECYCLE_RUN_NOT_FOUND',
            error: `Lifecycle run '${req.params.runId}' was not found.`,
            correlationId: req.correlationId
          });
          return;
        }
        res.json({
          success: true,
          data: {
            runId: details.run.runId,
            operationMode: details.run.operationMode,
            unifiedStatus: details.run.unifiedStatus,
            allMandatoryGatesPassed: areAllMandatoryActivationGatesPassed(details.run.activationGates),
            activationGates: details.run.activationGates,
            approval: details.run.approval,
            blockers: details.run.blockers,
            recoveryState: details.run.recoveryState
          },
          correlationId: req.correlationId
        });
      } catch (err) {
        sendLifecycleError(req, res, err);
      }
    }
  );

  // 6. Approve or reject required internal / PIAM operations (Platform Administrator only)
  router.post(
    '/school-lifecycle/runs/:runId/approve',
    options.authorizationMiddleware.platformAdministrator,
    async (req: Request, res: Response) => {
      const principal = resolvePrincipal(req);
      if (!principal) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const orchestrator = buildOrchestrator(res, req);
      if (!orchestrator) return;

      try {
        const body = req.body ?? {};
        const updated = await orchestrator.approveUnifiedLifecycleRun(principal, req.params.runId, {
          approved: body.approved !== false,
          reason: typeof body.reason === 'string' ? body.reason : '',
          piamApprovalReference:
            typeof body.piamApprovalReference === 'string'
              ? body.piamApprovalReference
              : undefined
        });
        res.json({ success: true, data: updated, correlationId: req.correlationId });
      } catch (err) {
        sendLifecycleError(req, res, err);
      }
    }
  );

  // 7. Start or resume provisioning / upgrade execution
  router.post(
    '/school-lifecycle/runs/:runId/execute',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleManage),
    async (req: Request, res: Response) => {
      const principal = resolvePrincipal(req);
      if (!principal) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const orchestrator = buildOrchestrator(res, req);
      if (!orchestrator) return;

      try {
        const adapters = options.buildExecutionAdapters?.(req) ?? {};
        const updated = await orchestrator.executeOrResumeUnifiedLifecycleRun(
          principal,
          req.params.runId,
          adapters
        );
        res.json({
          success: true,
          data: updated,
          allMandatoryGatesPassed: areAllMandatoryActivationGatesPassed(updated.activationGates),
          correlationId: req.correlationId
        });
      } catch (err) {
        sendLifecycleError(req, res, err);
      }
    }
  );

  // 8. Retry a recoverable failure from the last verified checkpoint
  router.post(
    '/school-lifecycle/runs/:runId/retry',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleManage),
    async (req: Request, res: Response) => {
      const principal = resolvePrincipal(req);
      if (!principal) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const orchestrator = buildOrchestrator(res, req);
      if (!orchestrator) return;

      try {
        const adapters = options.buildExecutionAdapters?.(req) ?? {};
        const updated = await orchestrator.executeOrResumeUnifiedLifecycleRun(
          principal,
          req.params.runId,
          adapters
        );
        res.json({
          success: true,
          data: updated,
          allMandatoryGatesPassed: areAllMandatoryActivationGatesPassed(updated.activationGates),
          correlationId: req.correlationId
        });
      } catch (err) {
        sendLifecycleError(req, res, err);
      }
    }
  );

  // 9. Mode A: Activate verified school instance (Platform Administrator only; requires ALL mandatory gates)
  router.post(
    '/school-lifecycle/runs/:runId/activate',
    options.authorizationMiddleware.platformAdministrator,
    async (req: Request, res: Response) => {
      const principal = resolvePrincipal(req);
      if (!principal) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const orchestrator = buildOrchestrator(res, req);
      if (!orchestrator) return;

      try {
        const body = req.body ?? {};
        const updated = await orchestrator.activateVerifiedSchoolInstance(
          principal,
          req.params.runId,
          {
            adminOwnerVerified: body.adminOwnerVerified === true,
            adminEmail: typeof body.adminEmail === 'string' ? body.adminEmail : '',
            invitationDelivered: body.invitationDelivered === true,
            adminActivated: body.adminActivated === true,
            verificationNotes:
              typeof body.verificationNotes === 'string' ? body.verificationNotes : undefined
          }
        );
        res.json({
          success: true,
          data: updated,
          allMandatoryGatesPassed: areAllMandatoryActivationGatesPassed(updated.activationGates),
          correlationId: req.correlationId
        });
      } catch (err) {
        sendLifecycleError(req, res, err);
      }
    }
  );

  // 10. Mode B: Request an existing school instance composition upgrade
  router.post(
    '/school-lifecycle/instances/:instanceId/upgrades',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleManage),
    async (req: Request, res: Response) => {
      const principal = resolvePrincipal(req);
      if (!principal) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const orchestrator = buildOrchestrator(res, req);
      if (!orchestrator) return;

      try {
        const body = req.body ?? {};
        const tenantId =
          principal.role === 'super_admin' && typeof body.tenantId === 'string' && body.tenantId.trim()
            ? body.tenantId.trim()
            : principal.tenantId;
        const headerIdempotency =
          typeof req.headers['idempotency-key'] === 'string'
            ? req.headers['idempotency-key'].trim()
            : '';
        const idempotencyKey =
          (typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()) ||
          headerIdempotency;

        const adapters = options.buildExecutionAdapters?.(req) ?? {};
        const result = await orchestrator.requestUnifiedModeBCompositionUpgrade(
          principal,
          {
            ...body,
            tenantId,
            applicationInstanceId: req.params.instanceId,
            idempotencyKey
          },
          adapters
        );
        res.status(result.idempotentReplay ? 200 : 201).json({
          success: true,
          idempotentReplay: result.idempotentReplay,
          data: result.run,
          correlationId: req.correlationId
        });
      } catch (err) {
        sendLifecycleError(req, res, err);
      }
    }
  );

  // 11. Mode B: Review proposed deterministic composition delta
  router.get(
    '/school-lifecycle/runs/:runId/delta',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    async (req: Request, res: Response) => {
      const principal = resolvePrincipal(req);
      if (!principal) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const orchestrator = buildOrchestrator(res, req);
      if (!orchestrator) return;

      try {
        const details = await orchestrator.getUnifiedLifecycleRunDetails(principal, req.params.runId);
        if (!details) {
          res.status(404).json({
            success: false,
            code: 'LIFECYCLE_RUN_NOT_FOUND',
            error: `Lifecycle run '${req.params.runId}' was not found.`,
            correlationId: req.correlationId
          });
          return;
        }
        res.json({
          success: true,
          data: {
            runId: details.run.runId,
            operationMode: details.run.operationMode,
            unifiedStatus: details.run.unifiedStatus,
            currentComposition: details.run.previousComposition,
            targetComposition: details.run.targetComposition,
            compositionDelta: details.run.compositionDelta,
            iiapeProfileId: details.run.iiapeProfileId,
            iiapeProfileVersion: details.run.iiapeProfileVersion,
            iiapeLiveUpgradeApplied: details.run.iiapeLiveUpgradeApplied,
            approval: details.run.approval,
            blockers: details.run.blockers
          },
          correlationId: req.correlationId
        });
      } catch (err) {
        sendLifecycleError(req, res, err);
      }
    }
  );

  // 12. Mode B: Governed rollback for a failed or unverified upgrade
  router.post(
    '/school-lifecycle/runs/:runId/rollback',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleManage),
    async (req: Request, res: Response) => {
      const principal = resolvePrincipal(req);
      if (!principal) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const orchestrator = buildOrchestrator(res, req);
      if (!orchestrator) return;

      try {
        const reason =
          typeof req.body?.reason === 'string' && req.body.reason.trim()
            ? req.body.reason.trim()
            : 'Operator initiated governed rollback to previous verified composition.';
        const adapters = options.buildExecutionAdapters?.(req) ?? {};
        const updated = await orchestrator.rollbackFailedCompositionUpgrade(
          principal,
          req.params.runId,
          reason,
          adapters
        );
        res.json({ success: true, data: updated, correlationId: req.correlationId });
      } catch (err) {
        sendLifecycleError(req, res, err);
      }
    }
  );

  // 13. View active & historical canonical composition versions + verification/recovery status
  router.get(
    '/school-lifecycle/instances/:instanceId/compositions',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    async (req: Request, res: Response) => {
      const principal = resolvePrincipal(req);
      if (!principal) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const orchestrator = buildOrchestrator(res, req);
      if (!orchestrator) return;

      try {
        const tenantId =
          principal.role === 'super_admin' && typeof req.query.tenantId === 'string' && req.query.tenantId.trim()
            ? req.query.tenantId.trim()
            : principal.tenantId;
        const result = await orchestrator.getUnifiedInstanceCompositionHistory(
          principal,
          tenantId,
          req.params.instanceId
        );
        res.json({ success: true, data: result, correlationId: req.correlationId });
      } catch (err) {
        sendLifecycleError(req, res, err);
      }
    }
  );

  return router;
}
