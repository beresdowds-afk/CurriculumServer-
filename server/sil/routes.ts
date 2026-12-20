/**
 * School Intelligence Layer (SIL) — Versioned REST API Router (/api/v1/sil)
 *
 * Security boundaries:
 *  - Every route requires an authenticated caller resolved from verified backend
 *    principals / Tenant JWT / Platform Admin session cookie (never trusts browser
 *    tenantId, role, or permission claims).
 *  - Cross-school / cross-tenant requests fail closed with 403.
 *  - School SIL administration routes (rename, settings, audit) require proprietor,
 *    authorised principal, tenant_admin, or ICT administrator privileges.
 *  - Zero Gemini API keys, GCP credentials, or raw stack traces are ever returned.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  SIL_CONFIG_VERSION,
  type SilKnowledgeSourceId,
  type SilModuleContextId
} from '../../packages/shared-types/src/schoolIntelligenceLayer';
import { PERMISSIONS, PLATFORM_ADMIN_ROLE } from '../authorization/permissions';
import {
  createVerifiedTenantPrincipal,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import {
  ALL_SIL_KNOWLEDGE_SOURCES,
  createDefaultSilRoleProfiles,
  isAuthorizedSilAdmin,
  resolveSilRoleProfileForRole
} from './silNamingAndProfiles';
import {
  SchoolIntelligenceLayerService,
  SilError,
  type SilAuthenticatedCaller
} from './silService';

export interface VerifiedSilTenantToken {
  readonly userId: string;
  readonly email?: string;
  readonly role: string;
  readonly tenantId: string;
  readonly schoolId?: string;
  readonly applicationInstanceId?: string;
  readonly permissions?: readonly string[];
  readonly authorizedWardIds?: readonly string[];
  readonly verifiedPrincipal?: VerifiedTenantPrincipal;
}

export interface VerifiedSilPlatformSession {
  readonly adminId: string;
  readonly email?: string;
  readonly roles: readonly string[];
  readonly permissions?: readonly string[];
}

export interface CreateSilRouterOptions {
  readonly service: SchoolIntelligenceLayerService;
  readonly verifyTenantToken?: (token: string) => VerifiedSilTenantToken | null;
  readonly resolvePlatformSessionCookie?: (
    cookieHeader?: string
  ) => Promise<VerifiedSilPlatformSession | null> | VerifiedSilPlatformSession | null;
  /**
   * Authoritative backend RBAC / PIAM permission resolver (e.g. backed by AuthorizationRepository).
   * WP2 Security Invariant: SIL NEVER synthesizes permissions from role strings.
   */
  readonly resolvePermissions?: (params: {
    userId: string;
    tenantId: string;
    applicationInstanceId: string;
    role: string;
    isPlatformAdmin: boolean;
    roles?: readonly string[];
  }) => Promise<readonly string[] | null> | readonly string[] | null;
  readonly resolveCaller?: (req: Request) => SilAuthenticatedCaller | null | Promise<SilAuthenticatedCaller | null>;
}

function extractBearerToken(req: Request): string {
  const header = String(req.headers.authorization || '').trim();
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function buildVerifiedPrincipal(params: {
  tenantId: string;
  role: string;
  userId: string;
  email?: string;
  applicationInstanceId?: string;
}): VerifiedTenantPrincipal {
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: params.tenantId,
      role: params.role,
      userId: params.userId,
      email: params.email ?? `${params.userId}@curriculumserver.local`,
      applicationInstanceId: params.applicationInstanceId
    } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
  });
}

function createDefaultSilCallerResolver(
  options: Pick<
    CreateSilRouterOptions,
    'verifyTenantToken' | 'resolvePlatformSessionCookie' | 'resolvePermissions'
  >
): (req: Request) => Promise<SilAuthenticatedCaller | null> {
  return async (req: Request): Promise<SilAuthenticatedCaller | null> => {
    const extReq = req as Request & {
      user?: {
        id?: string;
        userId?: string;
        email?: string;
        role?: string;
        tenantId?: string;
        schoolId?: string;
        applicationInstanceId?: string;
        permissions?: string[];
        authorizedWardIds?: string[];
      };
      tenantPrincipal?: {
        userId?: string;
        email?: string;
        role?: string;
        tenantId?: string;
        schoolId?: string;
        applicationInstanceId?: string;
        permissions?: string[];
        authorizedWardIds?: string[];
      };
      authPrincipal?: {
        userId?: string;
        email?: string;
        role?: string;
        tenantId?: string;
        schoolId?: string;
        applicationInstanceId?: string;
        permissions?: string[];
        authorizedWardIds?: string[];
      };
      platformPrincipal?: {
        actorId?: string;
        email?: string;
        actorRole?: string;
        permissions?: string[];
        roles?: string[];
      };
    };

    // 1. Pre-verified platform principal from PIAM / platform auth middleware
    if (extReq.platformPrincipal?.actorId) {
      const explicitPermissions = Array.isArray(extReq.platformPrincipal.permissions)
        ? [...extReq.platformPrincipal.permissions]
        : options.resolvePermissions
          ? [
              ...((await options.resolvePermissions({
                userId: String(extReq.platformPrincipal.actorId),
                tenantId: 'platform-control-plane',
                applicationInstanceId: 'platform-control-plane',
                role: PLATFORM_ADMIN_ROLE,
                isPlatformAdmin: true,
                roles: extReq.platformPrincipal.roles
              })) ?? [])
            ]
          : [];
      return {
        userId: String(extReq.platformPrincipal.actorId),
        email: extReq.platformPrincipal.email ?? 'platform-admin@curriculumserver.local',
        role: PLATFORM_ADMIN_ROLE,
        tenantId: 'platform-control-plane',
        schoolId: 'platform-control-plane',
        applicationInstanceId: 'platform-control-plane',
        permissions: explicitPermissions,
        isPlatformAdmin: true,
        verifiedPrincipal: buildVerifiedPrincipal({
          tenantId: 'platform-control-plane',
          role: PLATFORM_ADMIN_ROLE,
          userId: String(extReq.platformPrincipal.actorId),
          email: extReq.platformPrincipal.email
        })
      };
    }

    // 2. Verified Platform Admin Google SSO session cookie
    if (options.resolvePlatformSessionCookie && req.headers.cookie) {
      try {
        const session = await options.resolvePlatformSessionCookie(req.headers.cookie);
        if (session?.adminId) {
          const isPlatformAdmin = session.roles.includes(PLATFORM_ADMIN_ROLE);
          const role = isPlatformAdmin ? PLATFORM_ADMIN_ROLE : session.roles[0] || 'platform_operator';
          const explicitPermissions = Array.isArray(session.permissions)
            ? [...session.permissions]
            : options.resolvePermissions
              ? [
                  ...((await options.resolvePermissions({
                    userId: session.adminId,
                    tenantId: 'platform-control-plane',
                    applicationInstanceId: 'platform-control-plane',
                    role,
                    isPlatformAdmin,
                    roles: session.roles
                  })) ?? [])
                ]
              : [];
          return {
            userId: session.adminId,
            email: session.email ?? 'platform-admin@curriculumserver.local',
            role,
            tenantId: 'platform-control-plane',
            schoolId: 'platform-control-plane',
            applicationInstanceId: 'platform-control-plane',
            permissions: explicitPermissions,
            isPlatformAdmin,
            verifiedPrincipal: buildVerifiedPrincipal({
              tenantId: 'platform-control-plane',
              role,
              userId: session.adminId,
              email: session.email
            })
          };
        }
      } catch {
        // Fall through to bearer verification
      }
    }

    // 3. Pre-verified tenant/school principal attached by server auth middleware
    const principal = extReq.tenantPrincipal || extReq.authPrincipal || extReq.user;
    const principalUserId = String(
      principal?.userId || (principal as { id?: string } | undefined)?.id || ''
    ).trim();
    if (principalUserId) {
      const role = String(principal?.role || '').trim();
      const isPlatformAdmin = role === PLATFORM_ADMIN_ROLE;
      const tenantId = String(principal?.tenantId || (isPlatformAdmin ? 'platform-control-plane' : '')).trim();
      if (!tenantId) return null;
      const schoolId = String(principal?.schoolId || tenantId).trim();
      const applicationInstanceId = String(principal?.applicationInstanceId || tenantId).trim();
      const explicitPermissions = Array.isArray(principal?.permissions)
        ? [...principal.permissions]
        : options.resolvePermissions
          ? [
              ...((await options.resolvePermissions({
                userId: principalUserId,
                tenantId,
                applicationInstanceId,
                role,
                isPlatformAdmin
              })) ?? [])
            ]
          : [];
      return {
        userId: principalUserId,
        email: principal?.email ?? `${principalUserId}@school.local`,
        role,
        tenantId,
        schoolId,
        applicationInstanceId,
        permissions: explicitPermissions,
        authorizedWardIds: Array.isArray(principal?.authorizedWardIds)
          ? principal.authorizedWardIds
          : undefined,
        isPlatformAdmin,
        verifiedPrincipal: buildVerifiedPrincipal({
          tenantId,
          role,
          userId: principalUserId,
          email: principal?.email,
          applicationInstanceId
        })
      };
    }

    // 4. Verified Tenant JWT Bearer token — NEVER fabricates permissions from role string
    const bearer = extractBearerToken(req);
    if (bearer && options.verifyTenantToken) {
      try {
        const verified = options.verifyTenantToken(bearer);
        if (verified?.userId && verified.tenantId) {
          const isPlatformAdmin = verified.role === PLATFORM_ADMIN_ROLE;
          const applicationInstanceId = verified.applicationInstanceId || verified.tenantId;
          const explicitPermissions = Array.isArray(verified.permissions)
            ? [...verified.permissions]
            : options.resolvePermissions
              ? [
                  ...((await options.resolvePermissions({
                    userId: verified.userId,
                    tenantId: verified.tenantId,
                    applicationInstanceId,
                    role: verified.role,
                    isPlatformAdmin
                  })) ?? [])
                ]
              : [];
          return {
            userId: verified.userId,
            email: verified.email ?? `${verified.userId}@school.local`,
            role: verified.role,
            tenantId: verified.tenantId,
            schoolId: verified.schoolId || verified.tenantId,
            applicationInstanceId,
            permissions: explicitPermissions,
            authorizedWardIds: verified.authorizedWardIds,
            isPlatformAdmin,
            verifiedPrincipal:
              verified.verifiedPrincipal ??
              buildVerifiedPrincipal({
                tenantId: verified.tenantId,
                role: verified.role,
                userId: verified.userId,
                email: verified.email,
                applicationInstanceId
              })
          };
        }
      } catch {
        return null;
      }
    }

    return null;
  };
}

export function createSilRouter(options: CreateSilRouterOptions): Router {
  const router = Router();
  const service = options.service;
  const resolveCaller =
    options.resolveCaller ??
    createDefaultSilCallerResolver({
      verifyTenantToken: options.verifyTenantToken,
      resolvePlatformSessionCookie: options.resolvePlatformSessionCookie,
      resolvePermissions: options.resolvePermissions
    });

  interface AuthedSilRequest extends Request {
    silCaller?: SilAuthenticatedCaller;
  }

  const requireAuthenticated = async (
    req: AuthedSilRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const caller = await resolveCaller(req);
      if (!caller || !caller.userId || !caller.tenantId) {
        res.status(401).json({
          success: false,
          code: 'UNAUTHENTICATED',
          error: 'Authentication is required to access the School Intelligence Layer (SIL) API.'
        });
        return;
      }
      req.silCaller = caller;
      next();
    } catch {
      res.status(401).json({
        success: false,
        code: 'UNAUTHENTICATED',
        error: 'Caller authentication verification failed.'
      });
    }
  };

  const handleError = (res: Response, err: unknown): void => {
    if (err instanceof SilError) {
      res.status(err.httpStatus).json({
        success: false,
        code: err.code,
        error: err.message,
        ...(err.details ? { details: err.details } : {})
      });
      return;
    }
    res.status(500).json({
      success: false,
      code: 'SIL_INTERNAL_ERROR',
      error: err instanceof Error ? err.message : 'Internal School Intelligence Layer error.'
    });
  };

  // 1. Get school SIL configuration, active role profile, and latest readiness
  router.get('/config', requireAuthenticated, async (req: AuthedSilRequest, res: Response) => {
    try {
      const caller = req.silCaller!;
      const requestedTenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
      const requestedInstanceId =
        typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId : undefined;
      const result = await service.getSchoolSilConfig(caller, requestedTenantId, requestedInstanceId);
      res.json({
        success: true,
        ...result,
        allKnowledgeSources: ALL_SIL_KNOWLEDGE_SOURCES,
        platformControlledBoundaries: [
          'Central Gemini / Vertex AI gateway & GCP service account identity',
          'Commercial entitlement & subscription usage quotas',
          'CFIPRE mandatory SIL readiness verification gates',
          'Cross-school tenant isolation & RBAC permission authority'
        ]
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 2. Provision / initialize SIL for an existing school (authorized school admin or platform admin)
  router.post('/provision', requireAuthenticated, async (req: AuthedSilRequest, res: Response) => {
    try {
      const caller = req.silCaller!;
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const targetTenantId =
        caller.isPlatformAdmin && typeof body.tenantId === 'string' && body.tenantId.trim()
          ? body.tenantId.trim()
          : caller.tenantId;
      const targetSchoolId =
        caller.isPlatformAdmin && typeof body.schoolId === 'string' && body.schoolId.trim()
          ? body.schoolId.trim()
          : caller.schoolId;
      const targetInstanceId =
        caller.isPlatformAdmin &&
        typeof body.applicationInstanceId === 'string' &&
        body.applicationInstanceId.trim()
          ? body.applicationInstanceId.trim()
          : caller.applicationInstanceId;

      if (!isAuthorizedSilAdmin(caller.role, caller.permissions)) {
        res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          error: 'Explicit verified sil.config.manage permission is required to provision SIL.'
        });
        return;
      }

      const schoolName =
        typeof body.schoolName === 'string' && body.schoolName.trim()
          ? body.schoolName.trim()
          : targetSchoolId;

      const result = await service.provisionSchoolSil({
        tenantId: targetTenantId,
        schoolId: targetSchoolId,
        applicationInstanceId: targetInstanceId,
        schoolName,
        preferredDisplayName:
          typeof body.preferredDisplayName === 'string' ? body.preferredDisplayName : undefined,
        initiatedBy: caller.userId,
        principal: caller.verifiedPrincipal
      });
      res.status(201).json({ success: true, ...result });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 3. School-selectable SIL display name update (immediate, no redeploy, audited)
  router.put('/name', requireAuthenticated, async (req: AuthedSilRequest, res: Response) => {
    try {
      const caller = req.silCaller!;
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const displayName = typeof body.displayName === 'string' ? body.displayName : '';
      const updated = await service.updateSchoolSilDisplayName(caller, {
        displayName,
        targetTenantId: typeof body.tenantId === 'string' ? body.tenantId : undefined,
        targetApplicationInstanceId:
          typeof body.applicationInstanceId === 'string' ? body.applicationInstanceId : undefined
      });
      res.json({ success: true, config: updated });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 4. School SIL administration settings update (permitted school-scoped preferences only)
  router.put('/settings', requireAuthenticated, async (req: AuthedSilRequest, res: Response) => {
    try {
      const caller = req.silCaller!;
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const updated = await service.updateSchoolSilSettings(caller, {
        ...body,
        targetTenantId: typeof body.tenantId === 'string' ? body.tenantId : undefined,
        targetApplicationInstanceId:
          typeof body.applicationInstanceId === 'string' ? body.applicationInstanceId : undefined,
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        enabledKnowledgeSources: Array.isArray(body.enabledKnowledgeSources)
          ? (body.enabledKnowledgeSources.filter(
              (s): s is SilKnowledgeSourceId => typeof s === 'string'
            ) as SilKnowledgeSourceId[])
          : undefined
      });
      res.json({ success: true, config: updated });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 5. Latest CFIPRE SIL readiness assessment (does NOT auto-create missing SIL config)
  router.get('/readiness', requireAuthenticated, async (req: AuthedSilRequest, res: Response) => {
    try {
      const caller = req.silCaller!;
      const hasReadinessPerm =
        caller.permissions.includes(PERMISSIONS.silReadinessRead) ||
        isAuthorizedSilAdmin(caller.role, caller.permissions);
      if (!hasReadinessPerm) {
        res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          error: 'Explicit sil.readiness.read or sil.config.manage permission is required.'
        });
        return;
      }
      const targetTenantId =
        typeof req.query.tenantId === 'string' && req.query.tenantId.trim()
          ? req.query.tenantId.trim()
          : caller.tenantId;
      if (!caller.isPlatformAdmin && targetTenantId.toLowerCase() !== caller.tenantId.toLowerCase()) {
        res.status(403).json({
          success: false,
          code: 'TENANT_ISOLATION_VIOLATION',
          error: 'Cross-school SIL readiness inspection is prohibited.'
        });
        return;
      }
      const targetInstanceId =
        typeof req.query.applicationInstanceId === 'string' && req.query.applicationInstanceId.trim()
          ? req.query.applicationInstanceId.trim()
          : caller.applicationInstanceId;
      const readiness = await service.verifySchoolSilReadiness({
        tenantId: targetTenantId,
        schoolId: caller.isPlatformAdmin ? targetTenantId : caller.schoolId,
        applicationInstanceId: targetInstanceId,
        actorUserId: caller.userId,
        actorRole: caller.role,
        principal: caller.verifiedPrincipal
      });
      res.status(readiness.acceptedByPolicy ? 200 : 422).json({ success: readiness.acceptedByPolicy, readiness });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 6. Explicit repeatable CFIPRE SIL readiness verification
  router.post('/readiness/verify', requireAuthenticated, async (req: AuthedSilRequest, res: Response) => {
    try {
      const caller = req.silCaller!;
      const hasReadinessPerm =
        caller.permissions.includes(PERMISSIONS.silReadinessRead) ||
        isAuthorizedSilAdmin(caller.role, caller.permissions);
      if (!hasReadinessPerm) {
        res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          error: 'Explicit sil.readiness.read or sil.config.manage permission is required.'
        });
        return;
      }
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const targetTenantId =
        typeof body.tenantId === 'string' && body.tenantId.trim()
          ? body.tenantId.trim()
          : caller.tenantId;
      if (!caller.isPlatformAdmin && targetTenantId.toLowerCase() !== caller.tenantId.toLowerCase()) {
        res.status(403).json({
          success: false,
          code: 'TENANT_ISOLATION_VIOLATION',
          error: 'Cross-school SIL readiness verification is prohibited.'
        });
        return;
      }
      const targetInstanceId =
        typeof body.applicationInstanceId === 'string' && body.applicationInstanceId.trim()
          ? body.applicationInstanceId.trim()
          : caller.applicationInstanceId;
      const readiness = await service.verifySchoolSilReadiness({
        tenantId: targetTenantId,
        schoolId:
          caller.isPlatformAdmin && typeof body.schoolId === 'string' && body.schoolId.trim()
            ? body.schoolId.trim()
            : caller.schoolId,
        applicationInstanceId: targetInstanceId,
        actorUserId: caller.userId,
        actorRole: caller.role,
        allowDegradedByPolicy: caller.isPlatformAdmin ? body.allowDegradedByPolicy === true : false,
        principal: caller.verifiedPrincipal
      });
      res.status(readiness.acceptedByPolicy ? 200 : 422).json({
        success: readiness.acceptedByPolicy,
        readiness
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 7. Role-adapted SIL capabilities discovery for the authenticated caller
  router.get('/capabilities', requireAuthenticated, async (req: AuthedSilRequest, res: Response) => {
    try {
      const caller = req.silCaller!;
      const profile = resolveSilRoleProfileForRole(caller.role, createDefaultSilRoleProfiles());
      res.json({
        success: true,
        configVersion: SIL_CONFIG_VERSION,
        role: caller.role,
        activeRoleProfile: profile,
        canManageSettings: isAuthorizedSilAdmin(caller.role, caller.permissions)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 8. School SIL usage & quota summary
  router.get('/usage', requireAuthenticated, async (req: AuthedSilRequest, res: Response) => {
    try {
      const caller = req.silCaller!;
      const requestedTenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
      const requestedInstanceId =
        typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId : undefined;
      const billingPeriod = typeof req.query.billingPeriod === 'string' ? req.query.billingPeriod : undefined;
      const usage = await service.getUsageSummary(
        caller,
        requestedTenantId,
        requestedInstanceId,
        billingPeriod
      );
      res.json({ success: true, usage });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 9. School SIL audit events (authorized school admins & platform admins only)
  router.get('/audit', requireAuthenticated, async (req: AuthedSilRequest, res: Response) => {
    try {
      const caller = req.silCaller!;
      const requestedTenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
      const requestedInstanceId =
        typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId : undefined;
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
      const events = await service.listAuditEvents(caller, requestedTenantId, requestedInstanceId, limit);
      res.json({ success: true, events });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 10. Role-aware school SIL conversational interaction (text or voice transcript)
  router.post('/chat', requireAuthenticated, async (req: AuthedSilRequest, res: Response) => {
    try {
      const caller = req.silCaller!;
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const response = await service.interact(caller, {
        message: typeof body.message === 'string' ? body.message : '',
        moduleContext:
          typeof body.moduleContext === 'string' ? (body.moduleContext as SilModuleContextId) : 'general',
        conversationId: typeof body.conversationId === 'string' ? body.conversationId : undefined,
        inputChannel: body.inputChannel === 'voice_transcript' ? 'voice_transcript' : 'text',
        requestedWardId: typeof body.requestedWardId === 'string' ? body.requestedWardId : undefined,
        targetTenantId: typeof body.tenantId === 'string' ? body.tenantId : undefined,
        targetApplicationInstanceId:
          typeof body.applicationInstanceId === 'string' ? body.applicationInstanceId : undefined
      });
      res.json({ success: true, response });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 11. Level-3 Authorized action execution gate (independent backend RBAC + explicit confirmation)
  router.post('/actions/execute', requireAuthenticated, async (req: AuthedSilRequest, res: Response) => {
    try {
      const caller = req.silCaller!;
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const actionId = typeof body.actionId === 'string' ? body.actionId.trim() : '';
      if (!actionId) {
        res.status(400).json({ success: false, code: 'VALIDATION_ERROR', error: 'actionId is required.' });
        return;
      }
      const result = await service.executeAuthorizedAction(caller, {
        actionId,
        confirmed: body.confirmed === true,
        parameters:
          body.parameters && typeof body.parameters === 'object'
            ? (body.parameters as Record<string, unknown>)
            : undefined,
        targetTenantId: typeof body.tenantId === 'string' ? body.tenantId : undefined,
        targetApplicationInstanceId:
          typeof body.applicationInstanceId === 'string' ? body.applicationInstanceId : undefined
      });
      res.json({ success: true, result });
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}
