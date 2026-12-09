/**
 * CS-SCME — Express REST API Router (`/api/v1/scme/*`)
 *
 * Security controls:
 *  - Every administrative endpoint enforces Central IAM (`scme.*` permissions) via
 *    authenticated actor context (`requireSuperAdmin` or `authorizationMiddleware`).
 *  - Workload access endpoint (`/access/authorize`) verifies Google OIDC service-to-service
 *    identity tokens (`verifyGoogleServiceIdentityToken`) or authenticated admin context.
 *  - GET endpoints NEVER return plaintext secret values.
 *  - Privileged mutations (rotate, revoke, policy changes) enforce PIAM approval metadata.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  verifyGoogleServiceIdentityToken,
  type GoogleServiceIdentity
} from '../authorization/googleServiceIdentity';
import { PERMISSIONS } from '../authorization/permissions';
import { isScmeError, ScmeError } from './scmeErrors';
import { ScmeService } from './scmeService';
import type { ScmeActorContext, ScmeEnvironment, ScmeOwnerClassification, ScmeCredentialStatus } from './scmeTypes';

export interface ScmeRouterDependencies {
  scmeService?: ScmeService;
  requireSuperAdmin?: (req: Request, res: Response, next: NextFunction) => void;
  verifyServiceToken?: (token: string, expectedAudience: string) => Promise<GoogleServiceIdentity | undefined>;
}

function extractActorContext(req: Request): ScmeActorContext {
  const user = (req as any).user || (req as any).authPrincipal || (req as any).adminUser;
  const correlationId = (req as any).correlationId || (req.headers['x-correlation-id'] as string | undefined);
  if (user) {
    const permissions: string[] = Array.isArray(user.permissions)
      ? user.permissions
      : user.role === 'SUPER_ADMIN' || user.isSuperAdmin
        ? ['*']
        : [];
    return {
      actorId: String(user.id || user.email || user.actorId || 'admin'),
      actorRole: String(user.role || 'SUPER_ADMIN'),
      permissions,
      workloadIdentity: user.workloadIdentity,
      ipAddress: req.ip,
      correlationId
    };
  }
  throw new ScmeError('SCME_PERMISSION_DENIED', 'Authenticated platform principal is required.', 401);
}

function handleScmeError(res: Response, err: unknown): void {
  if (isScmeError(err)) {
    res.status(err.statusCode).json({
      success: false,
      errorCode: err.code,
      error: err.message,
      details: err.details
    });
    return;
  }
  const message = err instanceof Error ? err.message : 'Internal CS-SCME operation failure.';
  res.status(500).json({
    success: false,
    errorCode: 'SCME_INTERNAL_ERROR',
    error: message
  });
}

export function createScmeRouter(deps: ScmeRouterDependencies = {}): Router {
  const router = Router();
  const service = deps.scmeService ?? new ScmeService();
  const verifyToken = deps.verifyServiceToken ?? verifyGoogleServiceIdentityToken;
  const adminGuard: (req: Request, res: Response, next: NextFunction) => void =
    deps.requireSuperAdmin ??
    ((req: Request, res: Response, next: NextFunction) => {
      if ((req as any).user || (req as any).authPrincipal || (req as any).adminUser) {
        next();
        return;
      }
      res.status(401).json({ success: false, errorCode: 'SCME_PERMISSION_DENIED', error: 'Authentication required.' });
    });

  // 1. Health & Readiness (non-secret operational probes)
  router.get('/health', (_req: Request, res: Response) => {
    res.json({
      success: true,
      service: 'curriculum-scme',
      status: 'alive',
      runtimeServiceAccount: service.config.runtimeServiceAccount,
      gcpProjectId: service.config.gcpProjectId,
      gcpRegion: service.config.gcpRegion,
      timestamp: new Date().toISOString()
    });
  });

  router.get('/readiness', (_req: Request, res: Response) => {
    const report = service.evaluateReadiness();
    res.status(report.overallStatus === 'not_ready' ? 503 : 200).json({
      success: true,
      data: report
    });
  });

  // 2. Credential Inventory & Registration (metadata only on GET)
  router.get('/credentials', adminGuard, (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const data = service.listCredentials(actor, {
        environment: req.query.environment as ScmeEnvironment | undefined,
        ownerClassification: req.query.ownerClassification as ScmeOwnerClassification | undefined,
        status: req.query.status as ScmeCredentialStatus | undefined,
        consumingService: req.query.consumingService as string | undefined,
        tenantId: req.query.tenantId as string | undefined,
        search: req.query.search as string | undefined
      });
      res.json({ success: true, data });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.post('/credentials', adminGuard, async (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const result = await service.registerCredential(req.body, actor);
      // One-time plaintext value is NEVER returned by default on HTTP response unless
      // explicitly generated internally and requested for immediate one-time handoff.
      const oneTimeReceipt = result.oneTimeSecretHandle
        ? {
            fingerprintPrefix: result.oneTimeSecretHandle.fingerprintPrefix,
            checksumSha256: result.oneTimeSecretHandle.checksumSha256,
            oneTimePlaintextValue: req.body?.deliverOneTimeSecret === true
              ? result.oneTimeSecretHandle.consumeOnce()
              : undefined
          }
        : undefined;
      if (result.oneTimeSecretHandle && !result.oneTimeSecretHandle.isConsumed()) {
        result.oneTimeSecretHandle.destroy();
      }
      res.status(201).json({
        success: true,
        data: {
          credential: result.credential,
          version: result.version,
          operation: result.operation,
          oneTimeReceipt
        }
      });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.get('/credentials/:id', adminGuard, (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const detail = service.getCredentialDetail(req.params.id, actor);
      res.json({ success: true, data: detail });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  // 3. Lifecycle Actions (Validate, Activate, Rotate, Rollback, Suspend, Revoke)
  router.post('/credentials/:id/validate', adminGuard, async (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const result = await service.validateCredential(req.params.id, actor);
      res.json({ success: true, data: result });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.post('/credentials/:id/activate', adminGuard, async (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const credential = await service.activateCredential(req.params.id, actor);
      res.json({ success: true, data: credential });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.post('/credentials/:id/rotate', adminGuard, async (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const result = await service.rotateCredential(
        {
          credentialId: req.params.id,
          trigger: req.body.trigger || 'manual',
          strategy: req.body.strategy,
          overlapWindowSeconds: req.body.overlapWindowSeconds,
          replacementSecretValue: req.body.replacementSecretValue,
          generationPolicy: req.body.generationPolicy,
          idempotencyKey: req.body.idempotencyKey,
          piamApproval: req.body.piamApproval,
          reason: req.body.reason || 'Controlled CS-SCME rotation'
        },
        actor
      );
      if (result.oneTimeSecretHandle && !result.oneTimeSecretHandle.isConsumed()) {
        result.oneTimeSecretHandle.destroy();
      }
      res.json({
        success: true,
        data: {
          credential: result.credential,
          previousVersion: result.previousVersion,
          activeVersion: result.activeVersion,
          operation: result.operation,
          retiredPreviousVersion: result.retiredPreviousVersion
        }
      });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.post('/credentials/:id/rollback', adminGuard, async (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const result = await service.rollbackCredential(
        req.params.id,
        req.body.reason || 'Operator initiated rotation rollback',
        actor,
        req.body.piamApproval
      );
      res.json({ success: true, data: result });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.post('/credentials/:id/suspend', adminGuard, async (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const credential = await service.suspendCredential(
        req.params.id,
        req.body.reason || 'Suspended via CS-SCME administration plane',
        actor
      );
      res.json({ success: true, data: credential });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.post('/credentials/:id/revoke', adminGuard, async (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const result = await service.revokeCredential(
        {
          credentialId: req.params.id,
          reason: req.body.reason,
          emergency: Boolean(req.body.emergency),
          piamApproval: req.body.piamApproval,
          destroyVersions: Boolean(req.body.destroyVersions)
        },
        actor
      );
      res.json({ success: true, data: result });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  // 4. Service-to-Service Workload Access Authorization Gateway
  router.post('/access/authorize', async (req: Request, res: Response) => {
    try {
      const rawAuth =
        (req.headers['x-serverless-authorization'] as string | undefined) ||
        (req.headers.authorization as string | undefined);
      const bearerToken = rawAuth?.startsWith('Bearer ') ? rawAuth.slice(7).trim() : null;

      let actor: ScmeActorContext;
      let workloadIdentity = String(req.body?.workloadIdentity || '').trim();

      if (bearerToken) {
        const verified = await verifyToken(bearerToken, service.config.serviceAudience);
        if (!verified) {
          throw new ScmeError(
            'SCME_SERVICE_AUTH_FAILED',
            'Invalid or expired Google OIDC service-to-service identity token.',
            401
          );
        }
        workloadIdentity = verified.email;
        actor = {
          actorId: verified.email,
          actorRole: 'SERVICE_WORKLOAD',
          permissions: [PERMISSIONS.scmeCredentialsAccess],
          workloadIdentity: verified.email,
          ipAddress: req.ip,
          correlationId: (req as any).correlationId
        };
      } else {
        throw new ScmeError(
          'SCME_SERVICE_AUTH_FAILED',
          'Missing Bearer Google OIDC identity token on /api/v1/scme/access/authorize.',
          401
        );
      }

      const authz = await service.authorizeAccess(
        {
          credentialId: String(req.body?.credentialId || ''),
          consumingService: String(req.body?.consumingService || ''),
          workloadIdentity,
          environment: req.body?.environment,
          tenantId: req.body?.tenantId ?? null,
          purpose: String(req.body?.purpose || ''),
          piamApproval: req.body?.piamApproval,
          correlationId: actor.correlationId
        },
        actor
      );

      // Returns lease & version reference metadata (never dumps plaintext into JSON unless authorized internal exchange)
      const { resolveSecretValue: _omitResolver, ...metadataLease } = authz;
      res.json({ success: true, data: metadataLease });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  // 5. Integrations, Access Policies, Rotation Policies, Audit & Security Alerts
  router.get('/integrations', adminGuard, (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      res.json({ success: true, data: service.listIntegrations(actor) });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.post('/integrations', adminGuard, (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const record = service.registerIntegration(req.body, actor);
      res.status(201).json({ success: true, data: record });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.get('/access-policies', adminGuard, (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      res.json({ success: true, data: service.listAccessPolicies(actor) });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.post('/access-policies', adminGuard, (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const record = service.createAccessPolicy(req.body, actor, req.body?.piamApproval);
      res.status(201).json({ success: true, data: record });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.get('/rotation-policies', adminGuard, (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      res.json({ success: true, data: service.listRotationPolicies(actor) });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.post('/rotation-policies', adminGuard, (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const record = service.createRotationPolicy(req.body, actor);
      res.status(201).json({ success: true, data: record });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.get('/audit-events', adminGuard, (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const limit = Number(req.query.limit || 100);
      res.json({ success: true, data: service.listAuditEvents(actor, limit) });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.get('/security-alerts', adminGuard, (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      res.json({ success: true, data: service.listSecurityAlerts(actor) });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  router.get('/operations', adminGuard, (req: Request, res: Response) => {
    try {
      const actor = extractActorContext(req);
      const limit = Number(req.query.limit || 100);
      res.json({ success: true, data: service.listOperations(actor, limit) });
    } catch (err) {
      handleScmeError(res, err);
    }
  });

  return router;
}
