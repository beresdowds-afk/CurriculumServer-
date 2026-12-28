/**
 * CS-SCME — Express REST API Router (`/api/v1/scme/*`)
 *
 * Security & Provenance Controls:
 *  - Human platform administration endpoints strictly enforce platform-level
 *    authorization (`authorizationMiddleware.requirePlatformPermission(...)`) using
 *    the existing platform administrator authentication mechanism (HttpOnly platform
 *    session cookie or verified Central IAM platform Bearer token).
 *  - Tenant-only `requirePermission()` is NEVER used for platform SCME routes.
 *  - Granular SCME permissions are enforced per route (dashboard, register, read,
 *    manage, rotate, revoke, policies, approvals, integrations, audit).
 *  - Internal service authentication (`POST /access/authorize`) uses Google OIDC
 *    service-to-service identity tokens ONLY, rejects client-spoofed workloadIdentity
 *    mismatches, and can NEVER be confused with human administrator authentication.
 *  - Client-supplied actor/role/permission headers or body fields are NEVER trusted.
 *  - Unknown client IP addresses are recorded as `'unknown'`, NEVER `'127.0.0.1'`.
 *  - GET endpoints NEVER return plaintext secret values.
 */

import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import {
  verifyGoogleServiceIdentityToken,
  type GoogleServiceIdentity
} from '../authorization/googleServiceIdentity';
import {
  detectSpoofedActorHeaders,
  resolveRequestClientIp,
  resolveRequestCorrelationId,
  type AuthorizationMiddleware,
  type VerifiedPlatformPrincipal
} from '../authorization/middleware';
import {
  PLATFORM_PERMISSIONS,
  type PlatformPermissionCode
} from '../authorization/permissions';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';
import { isScmeError, ScmeError } from './scmeErrors';
import { SCME_WORKLOAD_ASSERTION_HEADER } from './f0WorkloadBinding';
import { CsIamIdentityService } from './csIamIdentityService';
import { createCsIamRouter } from './csIamRoutes';
import { ScmeService } from './scmeService';
import type {
  ScmeActorContext,
  ScmeCredentialStatus,
  ScmeEnvironment,
  ScmeOwnerClassification
} from './scmeTypes';

export interface ScmeRouterDependencies {
  scmeService?: ScmeService;
  csIamService?: CsIamIdentityService;
  authorizationMiddleware?: Pick<AuthorizationMiddleware, 'requirePlatformPermission' | 'platformAdministrator'>;
  /**
   * @deprecated Prefer passing `authorizationMiddleware` so granular platform-level
   * `requirePlatformPermission(...)` guards are enforced on every SCME route.
   */
  requireSuperAdmin?: (req: Request, res: Response, next: NextFunction) => void;
  verifyServiceToken?: (token: string, expectedAudience: string) => Promise<GoogleServiceIdentity | undefined>;
}

/**
 * Extracts a server-verified human platform administrator context exclusively from
 * `req.platformPrincipal` (attached by `authorizationMiddleware.requirePlatformPermission`).
 *
 * Security invariants:
 *  - Never trusts client headers (`x-user-role`, `x-actor-id`, `x-permissions`, etc.) or `req.body`.
 *  - Never defaults an unknown role to `SUPER_ADMIN` or `super_admin`.
 *  - Explicitly rejects tenant principals (`req.authorizedPrincipal`) and internal service principals
 *    (`req.internalServiceIdentity`) if somehow invoked without platform auth middleware.
 */
function extractVerifiedPlatformActorContext(req: Request): ScmeActorContext {
  const correlationId = resolveRequestCorrelationId(req);
  const ipAddress = resolveRequestClientIp(req);

  if (req.internalServiceIdentity) {
    throw new ScmeError(
      'SCME_PERMISSION_DENIED',
      'Internal service credentials cannot execute human platform administrator SCME operations.',
      403
    );
  }

  const platformPrincipal = (req as Request & { platformPrincipal?: VerifiedPlatformPrincipal }).platformPrincipal;
  if (platformPrincipal && platformPrincipal.principalType === 'platform_admin') {
    return {
      actorId: platformPrincipal.actorId,
      actorRole: platformPrincipal.actorRole,
      permissions: [...platformPrincipal.permissions],
      principalType: 'platform_admin',
      authMethod: platformPrincipal.authMethod,
      sessionId: platformPrincipal.sessionId,
      mfaVerified: platformPrincipal.mfaVerified,
      ipAddress: platformPrincipal.ipAddress || ipAddress,
      correlationId: platformPrincipal.correlationId || correlationId
    };
  }

  throw new ScmeError(
    'SCME_PERMISSION_DENIED',
    'Verified platform administrator authentication is required for CS-SCME administration operations.',
    401
  );
}

function handleScmeError(res: Response, err: unknown, req?: Request): void {
  const correlationId = req ? resolveRequestCorrelationId(req) : undefined;
  if (isScmeError(err)) {
    res.status(err.statusCode).json({
      success: false,
      errorCode: err.code,
      error: err.message,
      details: err.details,
      correlationId
    });
    return;
  }
  const message = err instanceof Error ? err.message : 'Internal CS-SCME operation failure.';
  res.status(500).json({
    success: false,
    errorCode: 'SCME_INTERNAL_ERROR',
    error: message,
    correlationId
  });
}

export function createScmeRouter(deps: ScmeRouterDependencies = {}): Router {
  const router = Router();
  const service = deps.scmeService ?? new ScmeService();
  const csIamService = deps.csIamService ?? new CsIamIdentityService();
  const verifyToken = deps.verifyServiceToken ?? verifyGoogleServiceIdentityToken;

  /**
   * Builds a platform-level permission guard for every human SCME administration route.
   * Fails closed if no platform authorization middleware is wired.
   */
  const requireScmePermission = (
    permissions: PlatformPermissionCode | readonly PlatformPermissionCode[],
    operation: string,
    resourceType = 'scme_credential'
  ): RequestHandler => {
    if (deps.authorizationMiddleware) {
      return deps.authorizationMiddleware.requirePlatformPermission(permissions, {
        resourceType,
        operation,
        resolveResourceId: req => req.params.id || req.originalUrl || req.path
      });
    }
    if (deps.requireSuperAdmin) {
      return (req: Request, res: Response, next: NextFunction) => {
        deps.requireSuperAdmin!(req, res, () => {
          const principal = (req as Request & { platformPrincipal?: VerifiedPlatformPrincipal }).platformPrincipal;
          if (!principal || principal.principalType !== 'platform_admin') {
            res.status(401).json({
              success: false,
              errorCode: 'SCME_PERMISSION_DENIED',
              error: 'Verified platform administrator principal is required.',
              correlationId: resolveRequestCorrelationId(req)
            });
            return;
          }
          next();
        });
      };
    }
    return (req: Request, res: Response) => {
      res.status(503).json({
        success: false,
        errorCode: 'SCME_AUTH_NOT_CONFIGURED',
        error: 'Platform authorization middleware is not configured for CS-SCME routes.',
        correlationId: resolveRequestCorrelationId(req)
      });
    };
  };

  // 1. Liveness Probe (minimal unauthenticated probe for Cloud Run; zero IAM/KMS/project metadata)
  router.get('/health', (_req: Request, res: Response) => {
    res.json({
      success: true,
      service: 'curriculum-scme',
      status: 'alive',
      timestamp: new Date().toISOString()
    });
  });

  // Protected Readiness & Active IAM Compliance Probe (strictly platform-administrator authenticated)
  router.get(
    '/readiness',
    requireScmePermission(
      [PLATFORM_PERMISSIONS.scmeDashboardRead, PLATFORM_PERMISSIONS.scmeAuditRead],
      'scme_readiness_read',
      'scme_readiness'
    ),
    async (req: Request, res: Response) => {
      try {
        extractVerifiedPlatformActorContext(req);
        const report = await service.evaluateReadinessAsync();
        res.status(report.overallStatus === 'not_ready' ? 503 : 200).json({
          success: report.overallStatus !== 'not_ready',
          data: report
        });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.get(
    '/persistence-health',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeAuditRead, 'scme_persistence_health_read', 'scme_audit'),
    async (req: Request, res: Response) => {
      try {
        extractVerifiedPlatformActorContext(req);
        const health = await service.getPersistenceHealthAsync();
        res.json({
          success: true,
          data: health
        });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.get(
    '/persistence/outbox',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeAuditRead, 'scme_persistence_outbox_read', 'scme_audit'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim() : '';
        const statuses = rawStatus
          ? (rawStatus.split(',').map(s => s.trim()).filter(Boolean) as NonNullable<Parameters<typeof service.listOutboxEvents>[1]>['status'])
          : undefined;
        const rows = await service.listOutboxEvents(actor, {
          tenantId: typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : undefined,
          status: statuses,
          limit: req.query.limit ? Number(req.query.limit) : 100
        });
        res.json({ success: true, data: rows });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/persistence/recover',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsManage, 'scme_persistence_recover', 'scme_audit'),
    async (req: Request, res: Response) => {
      try {
        extractVerifiedPlatformActorContext(req);
        const includeQuarantined = req.body?.includeQuarantined !== false;
        const result = await service.recoverPendingPersistence({ includeQuarantined });
        res.json({ success: true, data: result });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/persistence/outbox/purge',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsManage, 'scme_persistence_outbox_purge', 'scme_audit'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const result = await service.purgeExpiredDeliveredOutbox(actor, {
          archiveReference: typeof req.body?.archiveReference === 'string' ? req.body.archiveReference.trim() : null,
          limit: req.body?.limit ? Number(req.body.limit) : 1000
        });
        res.json({ success: true, data: result });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  // 1b. SCME Dashboard (granular scme.dashboard.read permission)
  router.get(
    '/dashboard',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeDashboardRead, 'scme_dashboard_read', 'scme_dashboard'),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        res.json({ success: true, data: service.getDashboardSummary(actor) });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  // 2. Credential Inventory & Registration (metadata only on GET)
  router.get(
    '/credentials',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsRead, 'scme_credentials_list'),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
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
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/credentials',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsRegister, 'scme_credential_register'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const result = await service.registerCredential(req.body, actor);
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
        handleScmeError(res, err, req);
      }
    }
  );

  router.get(
    '/credentials/:id',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsRead, 'scme_credential_read'),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const detail = service.getCredentialDetail(req.params.id, actor);
        res.json({ success: true, data: detail });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  // 3. Lifecycle Actions (Validate, Activate, Rotate, Rollback, Suspend, Revoke)
  router.post(
    '/credentials/:id/validate',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsManage, 'scme_credential_validate'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const result = await service.validateCredential(req.params.id, actor, undefined, {
          verifyIamPolicy: req.body?.verifyIamPolicy === true
        });
        res.json({ success: true, data: result });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/credentials/:id/verify-iam',
    requireScmePermission(
      [PLATFORM_PERMISSIONS.scmeCredentialsRead, PLATFORM_PERMISSIONS.scmeAuditRead],
      'scme_credential_verify_iam',
      'scme_iam_verification'
    ),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const report = await service.verifyCredentialIamCompliance(req.params.id, actor);
        res.status(report.iamVerified && report.compliant ? 200 : 409).json({
          success: report.iamVerified && report.compliant,
          data: report
        });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/credentials/:id/activate',
    requireScmePermission(
      [PLATFORM_PERMISSIONS.scmeCredentialsRegister, PLATFORM_PERMISSIONS.scmeCredentialsManage],
      'scme_credential_activate'
    ),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const credential = await service.activateCredential(req.params.id, actor);
        res.json({ success: true, data: credential });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/credentials/:id/rotate',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsRotate, 'scme_credential_rotate'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const result = await service.rotateCredential(
          {
            credentialId: req.params.id,
            trigger: req.body?.trigger || 'manual',
            strategy: req.body?.strategy,
            overlapWindowSeconds: req.body?.overlapWindowSeconds,
            replacementSecretValue: req.body?.replacementSecretValue,
            generationPolicy: req.body?.generationPolicy,
            idempotencyKey: req.body?.idempotencyKey,
            piamApproval: req.body?.piamApproval,
            reason: req.body?.reason || 'Controlled CS-SCME rotation'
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
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/credentials/:id/rollback',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsRotate, 'scme_credential_rollback'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const result = await service.rollbackCredential(
          req.params.id,
          req.body?.reason || 'Operator initiated rotation rollback',
          actor,
          req.body?.piamApproval
        );
        res.json({ success: true, data: result });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/credentials/:id/suspend',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsRevoke, 'scme_credential_suspend'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const credential = await service.suspendCredential(
          req.params.id,
          req.body?.reason || 'Suspended via CS-SCME administration plane',
          actor,
          req.body?.piamApproval
        );
        res.json({ success: true, data: credential });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/credentials/:id/resume',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsManage, 'scme_credential_resume'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const credential = await service.resumeCredential(
          req.params.id,
          req.body?.reason || 'Resumed via CS-SCME administration plane',
          actor
        );
        res.json({ success: true, data: credential });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.get(
    '/credentials/:id/dependencies',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsRead, 'scme_credential_dependencies_read', 'scme_dependency'),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const data = service.listDependencies(actor, { credentialId: req.params.id });
        res.json({ success: true, data });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/credentials/:id/dependencies',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsManage, 'scme_credential_dependency_register', 'scme_dependency'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const record = await service.registerDependency(
          {
            credentialId: req.params.id,
            consumingService: String(req.body?.consumingService || ''),
            workloadIdentity: req.body?.workloadIdentity ?? null,
            dependencyType: req.body?.dependencyType,
            criticality: req.body?.criticality,
            notes: req.body?.notes ?? null
          },
          actor
        );
        res.status(201).json({ success: true, data: record });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/credentials/:id/revoke',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsRevoke, 'scme_credential_revoke'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const result = await service.revokeCredential(
          {
            credentialId: req.params.id,
            reason: req.body?.reason,
            emergency: Boolean(req.body?.emergency),
            piamApproval: req.body?.piamApproval,
            destroyVersions: Boolean(req.body?.destroyVersions)
          },
          actor
        );
        res.json({ success: true, data: result });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  // 4. Service-to-Service Workload Access Authorization Gateway
  // Strictly isolated to internal service identities (Google OIDC service tokens).
  // Human platform administrator sessions/cookies cannot be used here, and internal
  // service tokens cannot be used on human admin routes above.
  router.post('/access/authorize', async (req: Request, res: Response) => {
    const correlationId = resolveRequestCorrelationId(req);
    const ipAddress = resolveRequestClientIp(req);
    const spoofedHeaders = detectSpoofedActorHeaders(req);

    try {
      // Explicitly reject human session cookie auth attempts on internal workload route
      const rawServerlessAuth = req.headers['x-serverless-authorization'] as string | undefined;
      const rawAuth = rawServerlessAuth || (req.headers.authorization as string | undefined);
      const bearerToken = rawAuth?.startsWith('Bearer ') ? rawAuth.slice(7).trim() : null;

      if (!bearerToken) {
        TamperEvidentAuditService.logPlatformAction({
          actor: 'unauthenticated_workload',
          actorId: 'unauthenticated_workload',
          actorRole: 'internal_service',
          action: 'scme_workload_auth_blocked',
          target: String(req.body?.credentialId || req.originalUrl || req.path),
          resourceType: 'scme_credential',
          resourceId: String(req.body?.credentialId || 'unspecified'),
          result: 'BLOCKED',
          outcome: 'BLOCKED',
          reason: 'Missing Google OIDC service-to-service identity token on /api/v1/scme/access/authorize.',
          details: 'Missing Google OIDC service-to-service identity token on /api/v1/scme/access/authorize.',
          ipAddress,
          correlationId,
          metadata: {
            principalType: 'internal_service',
            ...(spoofedHeaders.length > 0 ? { spoofedActorHeadersIgnored: spoofedHeaders } : {})
          }
        });
        throw new ScmeError(
          'SCME_SERVICE_AUTH_FAILED',
          'Missing Bearer Google OIDC identity token on /api/v1/scme/access/authorize.',
          401
        );
      }

      if (!service.config.serviceAudience) {
        throw new ScmeError(
          'SCME_CONFIGURATION_INVALID',
          'SCME_SERVICE_AUDIENCE is not configured for service-to-service OIDC verification.',
          503
        );
      }

      const verified = await verifyToken(bearerToken, service.config.serviceAudience);
      if (!verified) {
        TamperEvidentAuditService.logPlatformAction({
          actor: 'unverified_workload',
          actorId: 'unverified_workload',
          actorRole: 'internal_service',
          action: 'scme_workload_auth_blocked',
          target: String(req.body?.credentialId || req.originalUrl || req.path),
          resourceType: 'scme_credential',
          resourceId: String(req.body?.credentialId || 'unspecified'),
          result: 'BLOCKED',
          outcome: 'BLOCKED',
          reason: 'Invalid or expired Google OIDC service-to-service identity token (human/tenant tokens are not accepted).',
          details: 'Invalid or expired Google OIDC service-to-service identity token (human/tenant tokens are not accepted).',
          ipAddress,
          correlationId,
          metadata: {
            principalType: 'internal_service',
            ...(spoofedHeaders.length > 0 ? { spoofedActorHeadersIgnored: spoofedHeaders } : {})
          }
        });
        throw new ScmeError(
          'SCME_SERVICE_AUTH_FAILED',
          'Invalid or expired Google OIDC service-to-service identity token.',
          401
        );
      }

      // Reject client-supplied workloadIdentity spoofing if body disagrees with verified OIDC identity
      const claimedWorkload = typeof req.body?.workloadIdentity === 'string'
        ? req.body.workloadIdentity.trim()
        : '';
      if (claimedWorkload && claimedWorkload.toLowerCase() !== verified.email.toLowerCase()) {
        TamperEvidentAuditService.logPlatformAction({
          actor: verified.email,
          actorId: verified.email,
          actorRole: 'internal_service',
          action: 'scme_workload_identity_spoof_blocked',
          target: String(req.body?.credentialId || req.originalUrl || req.path),
          resourceType: 'scme_credential',
          resourceId: String(req.body?.credentialId || 'unspecified'),
          result: 'BLOCKED',
          outcome: 'BLOCKED',
          reason: 'Client-supplied workloadIdentity does not match cryptographically verified service account identity.',
          details: 'Client-supplied workloadIdentity does not match cryptographically verified service account identity.',
          ipAddress,
          correlationId,
          metadata: {
            principalType: 'internal_service',
            verifiedWorkloadIdentity: verified.email,
            claimedWorkloadIdentity: claimedWorkload
          }
        });
        throw new ScmeError(
          'SCME_WORKLOAD_UNAUTHORIZED',
          'Client-supplied workloadIdentity does not match verified Google OIDC service identity.',
          403
        );
      }

      const workloadIdentity = verified.email;
      const actor: ScmeActorContext = {
        actorId: verified.email,
        actorRole: 'internal_service',
        permissions: [PLATFORM_PERMISSIONS.scmeCredentialsAccess],
        principalType: 'internal_service',
        authMethod: 'google_oidc_identity_token',
        workloadIdentity: verified.email,
        ipAddress,
        correlationId
      };

      const assertionHeader = req.header(SCME_WORKLOAD_ASSERTION_HEADER);
      const workloadAssertion =
        (typeof assertionHeader === 'string' && assertionHeader.trim()) ||
        (typeof req.body?.workloadAssertion === 'string' && req.body.workloadAssertion.trim()) ||
        undefined;

      const authz = await service.authorizeAccess(
        {
          credentialId: String(req.body?.credentialId || ''),
          consumingService: String(req.body?.consumingService || ''),
          workloadIdentity,
          environment: req.body?.environment,
          tenantId: req.body?.tenantId ?? null,
          schoolId: req.body?.schoolId ?? null,
          applicationInstanceId: req.body?.applicationInstanceId ?? null,
          workloadAssertion,
          purpose: String(req.body?.purpose || ''),
          piamApproval: req.body?.piamApproval,
          correlationId
        },
        actor
      );

      // Returns lease & version reference metadata (never dumps plaintext into JSON)
      const { resolveSecretValue: _omitResolver, ...metadataLease } = authz;
      res.json({ success: true, data: metadataLease });
    } catch (err) {
      handleScmeError(res, err, req);
    }
  });

  // 5. Approvals Management (Separation of Duties & Dual Control)
  router.get(
    '/approvals',
    requireScmePermission(
      [PLATFORM_PERMISSIONS.scmeApprovalsManage, PLATFORM_PERMISSIONS.scmeCredentialsApprove],
      'scme_approvals_list',
      'scme_approval'
    ),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        res.json({ success: true, data: service.listApprovals(actor) });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/approvals',
    requireScmePermission(
      [PLATFORM_PERMISSIONS.scmeApprovalsManage, PLATFORM_PERMISSIONS.scmeCredentialsApprove],
      'scme_approval_issue',
      'scme_approval'
    ),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const approval = await service.issueApprovalDurable(
          {
            requesterId: String(req.body?.requesterId || ''),
            operationType: String(req.body?.operationType || '') as
              | 'secret_rotation_privileged'
              | 'scme_secret_revocation_emergency'
              | 'scme_policy_mutation',
            targetCredentialId: req.body?.targetCredentialId ? String(req.body.targetCredentialId) : undefined,
            justification: String(req.body?.justification || req.body?.reason || ''),
            ttlSeconds:
              req.body?.ttlSeconds !== undefined
                ? Number(req.body.ttlSeconds)
                : req.body?.ttlMinutes !== undefined
                  ? Number(req.body.ttlMinutes) * 60
                  : undefined,
            mfaVerified: actor.mfaVerified || req.body?.mfaVerified === true,
            emergencyOverride: Boolean(req.body?.emergencyOverride)
          },
          actor
        );
        res.status(201).json({ success: true, data: approval });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  // 6. Integrations, Access Policies, Rotation Policies, Expiry Monitoring, Audit & Access Events
  router.get(
    '/expiry-monitoring',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsRead, 'scme_expiry_monitoring_read', 'scme_credential'),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        res.json({ success: true, data: service.getExpiryMonitoringSummary(actor) });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.get(
    '/integrations',
    requireScmePermission(
      [PLATFORM_PERMISSIONS.scmeIntegrationsManage, PLATFORM_PERMISSIONS.scmeCredentialsRead],
      'scme_integrations_list',
      'scme_integration'
    ),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        res.json({ success: true, data: service.listIntegrations(actor) });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/integrations',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeIntegrationsManage, 'scme_integration_register', 'scme_integration'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const record = await service.registerIntegrationDurable(req.body, actor);
        res.status(201).json({ success: true, data: record });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  // 6B. Tenant-Bound School Workload Bindings (F0/SIRAT <-> SCME Boundary)
  router.get(
    '/workload-bindings',
    requireScmePermission(
      [PLATFORM_PERMISSIONS.scmeIntegrationsManage, PLATFORM_PERMISSIONS.scmeCredentialsRead],
      'scme_workload_bindings_list',
      'scme_workload_binding'
    ),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        res.json({
          success: true,
          data: service.listSchoolWorkloadBindings(actor, {
            tenantId: req.query.tenantId as string | undefined,
            applicationInstanceId: req.query.applicationInstanceId as string | undefined,
            status: req.query.status as 'active' | 'suspended' | 'revoked' | undefined
          })
        });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/workload-bindings',
    requireScmePermission(
      PLATFORM_PERMISSIONS.scmeIntegrationsManage,
      'scme_workload_binding_register',
      'scme_workload_binding'
    ),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const record = await service.registerSchoolWorkloadBinding(req.body, actor);
        res.status(201).json({ success: true, data: record });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/workload-bindings/:id/suspend',
    requireScmePermission(
      PLATFORM_PERMISSIONS.scmeCredentialsRevoke,
      'scme_workload_binding_suspend',
      'scme_workload_binding'
    ),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const record = await service.suspendSchoolWorkloadBinding(
          String(req.params.id),
          String(req.body?.reason || ''),
          actor
        );
        res.json({ success: true, data: record });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/workload-bindings/:id/resume',
    requireScmePermission(
      PLATFORM_PERMISSIONS.scmeCredentialsManage,
      'scme_workload_binding_resume',
      'scme_workload_binding'
    ),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const record = await service.resumeSchoolWorkloadBinding(
          String(req.params.id),
          String(req.body?.reason || ''),
          actor,
          req.body?.piamApproval
        );
        res.json({ success: true, data: record });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/workload-bindings/:id/revoke',
    requireScmePermission(
      PLATFORM_PERMISSIONS.scmeCredentialsRevoke,
      'scme_workload_binding_revoke',
      'scme_workload_binding'
    ),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const record = await service.revokeSchoolWorkloadBinding(
          String(req.params.id),
          String(req.body?.reason || ''),
          actor,
          req.body?.piamApproval
        );
        res.json({ success: true, data: record });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.get(
    '/access-policies',
    requireScmePermission(
      [PLATFORM_PERMISSIONS.scmePoliciesManage, PLATFORM_PERMISSIONS.scmeCredentialsRead],
      'scme_access_policies_list',
      'scme_policy'
    ),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        res.json({ success: true, data: service.listAccessPolicies(actor) });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/access-policies',
    requireScmePermission(PLATFORM_PERMISSIONS.scmePoliciesManage, 'scme_access_policy_create', 'scme_policy'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const record = await service.createAccessPolicyDurable(req.body, actor, req.body?.piamApproval);
        res.status(201).json({ success: true, data: record });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.get(
    '/rotation-policies',
    requireScmePermission(
      [PLATFORM_PERMISSIONS.scmePoliciesManage, PLATFORM_PERMISSIONS.scmeCredentialsRead],
      'scme_rotation_policies_list',
      'scme_policy'
    ),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        res.json({ success: true, data: service.listRotationPolicies(actor) });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.post(
    '/rotation-policies',
    requireScmePermission(PLATFORM_PERMISSIONS.scmePoliciesManage, 'scme_rotation_policy_create', 'scme_policy'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const record = await service.createRotationPolicyDurable(req.body, actor, req.body?.piamApproval);
        res.status(201).json({ success: true, data: record });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.get(
    '/audit-events',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeAuditRead, 'scme_audit_events_read', 'scme_audit'),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const limit = Number(req.query.limit || 100);
        res.json({ success: true, data: service.listAuditEvents(actor, limit) });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.get(
    '/access-events',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeAuditRead, 'scme_access_events_read', 'scme_audit'),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        res.json({
          success: true,
          data: service.listAccessEvents(actor, {
            credentialId: req.query.credentialId as string | undefined,
            outcome: req.query.outcome as string | undefined,
            tenantId: req.query.tenantId as string | undefined,
            limit: req.query.limit ? Number(req.query.limit) : 100
          })
        });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.get(
    '/security-alerts',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeAuditRead, 'scme_security_alerts_read', 'scme_audit'),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        res.json({ success: true, data: service.listSecurityAlerts(actor) });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  router.get(
    '/operations',
    requireScmePermission(
      [PLATFORM_PERMISSIONS.scmeCredentialsRead, PLATFORM_PERMISSIONS.scmeAuditRead],
      'scme_operations_list',
      'scme_operation'
    ),
    (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const limit = Number(req.query.limit || 100);
        res.json({ success: true, data: service.listOperations(actor, limit) });
      } catch (err) {
        handleScmeError(res, err, req);
      }
    }
  );

  // 7. Embedded CS-IAM Universal Identity, Policy, Custody & Service-to-Service Governance
  router.use(
    '/cs-iam',
    createCsIamRouter({
      csIamService,
      requireScmePermission,
      extractVerifiedPlatformActorContext,
      verifyServiceToken: verifyToken,
      getServiceAudience: () => service.config.serviceAudience
    })
  );

  return router;
}
