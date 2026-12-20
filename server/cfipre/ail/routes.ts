import { Router, type NextFunction, type Request, type Response } from 'express';
import { PLATFORM_ADMIN_ROLE } from '../../authorization/permissions';
import type { DatabasePool } from '../../db/postgres';
import { DurableEngineStateRepository } from '../../db/durableEngineStateRepository';
import { createVerifiedTenantPrincipal, withControlPlaneTransaction } from '../../db/tenantContext';
import { CustomerAuthAndOnboardingService } from '../../onboarding/customerAuthAndOnboardingService';
import { CfipreAiIntelligenceService, CfipreAilError } from './cfipreAilService';
import type {
  CfipreActivationEvidenceBundle,
  CfipreAilApprovalDecision,
  CfipreAilCallerIdentity,
  CfipreAilCustomerEntitlementPolicy,
  CfipreAilInfrastructureAvailabilitySnapshot,
  CfipreAilInputMode,
  CfipreAilSessionState
} from './types';

export interface VerifiedPlatformSessionSummary {
  readonly adminId: string;
  readonly email?: string;
  readonly roles: readonly string[];
}

export interface VerifiedTenantTokenSummary {
  readonly userId: string;
  readonly email?: string;
  readonly role: string;
  readonly tenantId: string;
  readonly schoolId?: string;
}

export interface CreateCfipreAilRouterOptions {
  readonly service: CfipreAiIntelligenceService;
  readonly getPool?: () => DatabasePool | undefined;
  readonly requireDurablePersistence?: boolean;
  readonly verifyTenantToken?: (token: string) => VerifiedTenantTokenSummary | null;
  readonly resolvePlatformSessionCookie?: (
    cookieHeader?: string
  ) => Promise<VerifiedPlatformSessionSummary | null> | VerifiedPlatformSessionSummary | null;
  readonly resolveCaller?: (req: Request) => CfipreAilCallerIdentity | Promise<CfipreAilCallerIdentity>;
}

const VALID_APPROVAL_DECISIONS = new Set<CfipreAilApprovalDecision>([
  'APPROVE_AND_PROCEED',
  'REQUEST_CONFIGURATION_CHANGES',
  'DECLINE'
]);

function extractBearerToken(req: Request): string {
  const header = String(req.headers.authorization || '').trim();
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function createDefaultCallerResolver(
  options: Pick<CreateCfipreAilRouterOptions, 'getPool' | 'verifyTenantToken' | 'resolvePlatformSessionCookie'>
): (req: Request) => Promise<CfipreAilCallerIdentity> {
  return async (req: Request): Promise<CfipreAilCallerIdentity> => {
    const extReq = req as Request & {
      user?: { id?: string; userId?: string; email?: string; role?: string; tenantId?: string; schoolId?: string };
      tenantPrincipal?: { userId?: string; email?: string; role?: string; tenantId?: string; schoolId?: string };
      authPrincipal?: { userId?: string; email?: string; role?: string; tenantId?: string; schoolId?: string };
      platformPrincipal?: { actorId?: string; email?: string; actorRole?: string };
      centralCustomer?: { customerId?: string; email?: string };
    };

    // 1. Verified Platform Administrator principal already attached on request
    if (extReq.platformPrincipal?.actorId) {
      const actorId = String(extReq.platformPrincipal.actorId);
      return {
        authenticated: true,
        userId: actorId,
        email: extReq.platformPrincipal.email,
        customerId: actorId,
        tenantId: 'platform-control-plane',
        schoolId: 'platform-control-plane',
        role: PLATFORM_ADMIN_ROLE,
        isPlatformAdmin: true
      };
    }

    // 2. Verified Central IAM Platform Administrator session cookie
    if (options.resolvePlatformSessionCookie && req.headers.cookie) {
      try {
        const platformSession = await options.resolvePlatformSessionCookie(req.headers.cookie);
        if (platformSession?.adminId) {
          const isSuperAdmin = platformSession.roles.includes(PLATFORM_ADMIN_ROLE);
          return {
            authenticated: true,
            userId: platformSession.adminId,
            email: platformSession.email,
            customerId: platformSession.adminId,
            tenantId: 'platform-control-plane',
            schoolId: 'platform-control-plane',
            role: isSuperAdmin ? PLATFORM_ADMIN_ROLE : platformSession.roles[0] || 'platform_operator',
            isPlatformAdmin: isSuperAdmin
          };
        }
      } catch {
        // Fall through to bearer token verification
      }
    }

    // 3. Verified Tenant / School principal already attached on request
    const principal = extReq.tenantPrincipal || extReq.authPrincipal || extReq.user;
    const principalUserId = String(
      principal?.userId || (principal as { id?: string } | undefined)?.id || ''
    ).trim();
    if (principalUserId) {
      const role = String(principal?.role || '').trim();
      const isPlatformAdmin = role === PLATFORM_ADMIN_ROLE;
      const tenantId = String(principal?.tenantId || (isPlatformAdmin ? 'platform-control-plane' : '')).trim();
      const schoolId = String(principal?.schoolId || tenantId).trim();
      return {
        authenticated: Boolean(tenantId),
        userId: principalUserId,
        email: principal?.email,
        customerId: principalUserId,
        tenantId,
        schoolId,
        role,
        isPlatformAdmin
      };
    }

    // 4. Verified Central IAM Tenant JWT Bearer token
    const bearer = extractBearerToken(req);
    if (bearer && options.verifyTenantToken) {
      try {
        const verifiedTenant = options.verifyTenantToken(bearer);
        if (verifiedTenant?.userId && verifiedTenant.tenantId) {
          const isPlatformAdmin = verifiedTenant.role === PLATFORM_ADMIN_ROLE;
          return {
            authenticated: true,
            userId: verifiedTenant.userId,
            email: verifiedTenant.email,
            customerId: verifiedTenant.userId,
            tenantId: verifiedTenant.tenantId,
            schoolId: verifiedTenant.schoolId || verifiedTenant.tenantId,
            role: verifiedTenant.role,
            isPlatformAdmin
          };
        }
      } catch {
        // Token may be an institutional customer onboarding JWT; continue to step 5
      }
    }

    // 5. Verified Central IAM Institutional Customer JWT Bearer token
    const pool = options.getPool?.();
    if (bearer && pool) {
      try {
        const customerSvc = new CustomerAuthAndOnboardingService(pool);
        const verified = customerSvc.verifyCustomerToken(bearer);
        return {
          authenticated: true,
          userId: verified.customerId,
          email: verified.email,
          customerId: verified.customerId,
          tenantId: `cust-tenant-${verified.customerId}`,
          schoolId: `cust-school-${verified.customerId}`,
          role: 'institutional_customer',
          isPlatformAdmin: false
        };
      } catch {
        // Fall through to unauthenticated
      }
    }

    return {
      authenticated: false,
      userId: '',
      customerId: '',
      tenantId: '',
      schoolId: '',
      role: '',
      isPlatformAdmin: false
    };
  };
}

export function createCfipreAilRouter(options: CreateCfipreAilRouterOptions): Router {
  const router = Router();
  const service = options.service;
  const resolveCaller =
    options.resolveCaller ??
    createDefaultCallerResolver({
      getPool: options.getPool,
      verifyTenantToken: options.verifyTenantToken,
      resolvePlatformSessionCookie: options.resolvePlatformSessionCookie
    });

  interface AuthedAilRequest extends Request {
    cfipreAilCaller?: CfipreAilCallerIdentity;
  }

  const requireAuthenticated = async (
    req: AuthedAilRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const caller = await resolveCaller(req);
      if (!caller.authenticated || !caller.userId) {
        res.status(401).json({
          success: false,
          code: 'UNAUTHENTICATED',
          error: 'Authentication is required to access the CFIPRE AI Provisioning Intelligence API.'
        });
        return;
      }
      req.cfipreAilCaller = caller;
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
    if (err instanceof CfipreAilError) {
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
      code: 'CFIPRE_AIL_INTERNAL_ERROR',
      error: err instanceof Error ? err.message : 'Internal CFIPRE-AIL error.'
    });
  };

  const requireDurableSessionStore = (req: AuthedAilRequest, res: Response, next: NextFunction): void => {
    if (options.requireDurablePersistence && !options.getPool?.()) {
      res.status(503).json({
        success: false,
        code: 'DATABASE_UNAVAILABLE',
        error:
          'PostgreSQL durable persistence is unavailable for CFIPRE AI Provisioning Advisor sessions. Configure DATABASE_URL to enable stateful AI provisioning sessions.'
      });
      return;
    }
    next();
  };

  const persistSessionIfAvailable = async (
    session: CfipreAilSessionState,
    caller: CfipreAilCallerIdentity
  ): Promise<void> => {
    const pool = options.getPool?.();
    if (!pool) {
      if (options.requireDurablePersistence) {
        throw new CfipreAilError(
          'DATABASE_UNAVAILABLE',
          'PostgreSQL durable persistence is unavailable for CFIPRE AI Provisioning Advisor sessions.',
          503
        );
      }
      return;
    }
    const repo = new DurableEngineStateRepository(pool);
    await repo.upsertSnapshot('cfipre_ail_session', session.sessionId, session, {
      tenantScope: session.tenantId || 'control_plane',
      actor: caller.email || caller.userId
    });
  };

  const hydrateSessionIfMissing = async (
    sessionId: string,
    caller: CfipreAilCallerIdentity
  ): Promise<void> => {
    if (service.hasSession(sessionId)) return;
    const pool = options.getPool?.();
    if (!pool) return;
    const repo = new DurableEngineStateRepository(pool);
    const scope = caller.tenantId || 'control_plane';
    const record = await repo.readState<CfipreAilSessionState>('cfipre_ail_session', sessionId, {
      tenantScope: scope
    });
    if (record?.payload) {
      service.hydrateSession(record.payload);
      return;
    }
    // Authorized platform administrators reviewing standalone dedicated approvals after restart
    // may hydrate a persisted customer session across tenant scopes via parameterized control-plane lookup.
    if (caller.isPlatformAdmin) {
      const adminPrincipal = createVerifiedTenantPrincipal({
        valid: true,
        context: {
          tenantId: 'platform-control-plane',
          role: 'super_admin',
          userId: caller.userId,
          email: caller.email,
          sessionId: `cfipre-ail:${sessionId}`
        } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
      });
      const adminPayload = await withControlPlaneTransaction<CfipreAilSessionState | null>(
        pool,
        adminPrincipal,
        async client => {
          const result = await client.query<{ payload_json: CfipreAilSessionState }>(
            `SELECT payload_json
             FROM control_plane.durable_engine_states
             WHERE engine_name = $1 AND state_key = $2
             LIMIT 1`,
            ['cfipre_ail_session', sessionId]
          );
          return result.rows[0]?.payload_json ?? null;
        }
      );
      if (adminPayload) {
        service.hydrateSession(adminPayload);
      }
    }
  };

  // 1. Discover real CFIPRE & Commercial Catalog
  router.get('/catalog', requireAuthenticated, (_req: AuthedAilRequest, res: Response) => {
    try {
      res.json({ success: true, catalog: service.getCatalog() });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 2. Create tenant-isolated provisioning intelligence session
  router.post('/sessions', requireAuthenticated, requireDurableSessionStore, async (req: AuthedAilRequest, res: Response) => {
    try {
      const caller = req.cfipreAilCaller!;
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const session = service.createSession(caller, {
        schoolName: typeof body.schoolName === 'string' ? body.schoolName : undefined,
        applicationInstanceId:
          typeof body.applicationInstanceId === 'string' ? body.applicationInstanceId : undefined,
        ...(caller.isPlatformAdmin
          ? {
              targetCustomerId: typeof body.customerId === 'string' ? body.customerId : undefined,
              targetTenantId: typeof body.tenantId === 'string' ? body.tenantId : undefined,
              targetSchoolId: typeof body.schoolId === 'string' ? body.schoolId : undefined,
              entitlementPolicy:
                body.entitlementPolicy && typeof body.entitlementPolicy === 'object'
                  ? (body.entitlementPolicy as CfipreAilCustomerEntitlementPolicy)
                  : undefined,
              availabilitySnapshot:
                body.availabilitySnapshot && typeof body.availabilitySnapshot === 'object'
                  ? (body.availabilitySnapshot as CfipreAilInfrastructureAvailabilitySnapshot)
                  : undefined
            }
          : {})
      });
      await persistSessionIfAvailable(session, caller);
      res.status(201).json({ success: true, session });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 3. Get session state (enforces strict cross-school / cross-tenant isolation)
  router.get('/sessions/:sessionId', requireAuthenticated, requireDurableSessionStore, async (req: AuthedAilRequest, res: Response) => {
    try {
      await hydrateSessionIfMissing(req.params.sessionId, req.cfipreAilCaller!);
      const session = service.getSession(req.params.sessionId, req.cfipreAilCaller!);
      res.json({ success: true, session });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 4. Send conversational text or voice-transcript message
  router.post('/sessions/:sessionId/messages', requireAuthenticated, requireDurableSessionStore, async (req: AuthedAilRequest, res: Response) => {
    try {
      const caller = req.cfipreAilCaller!;
      await hydrateSessionIfMissing(req.params.sessionId, caller);
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const inputMode: CfipreAilInputMode = body.inputMode === 'voice' ? 'voice' : 'text';
      const result = await service.processMessage(req.params.sessionId, caller, {
        message: typeof body.message === 'string' ? body.message : '',
        inputMode
      });
      await persistSessionIfAvailable(result.session, caller);
      res.status(result.blockedBySecurityPolicy ? 403 : 200).json({
        success: !result.blockedBySecurityPolicy,
        blockedBySecurityPolicy: result.blockedBySecurityPolicy,
        voiceApprovalBlocked: result.voiceApprovalBlocked,
        approvalInvalidated: result.approvalInvalidated,
        session: result.session
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 5. Select evaluated infrastructure option
  router.post('/sessions/:sessionId/select-option', requireAuthenticated, requireDurableSessionStore, async (req: AuthedAilRequest, res: Response) => {
    try {
      const caller = req.cfipreAilCaller!;
      await hydrateSessionIfMissing(req.params.sessionId, caller);
      const optionId = typeof req.body?.optionId === 'string' ? req.body.optionId.trim() : '';
      if (!optionId) {
        res.status(400).json({ success: false, code: 'INVALID_INPUT', error: 'optionId is required.' });
        return;
      }
      const result = service.selectOption(req.params.sessionId, caller, optionId);
      await persistSessionIfAvailable(result.session, caller);
      res.json({
        success: true,
        approvalInvalidated: result.approvalInvalidated,
        session: result.session
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 6. Explicit authenticated customer billing approval (APPROVE_AND_PROCEED / REQUEST_CONFIGURATION_CHANGES / DECLINE)
  router.post('/sessions/:sessionId/approval', requireAuthenticated, requireDurableSessionStore, async (req: AuthedAilRequest, res: Response) => {
    try {
      const caller = req.cfipreAilCaller!;
      await hydrateSessionIfMissing(req.params.sessionId, caller);
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const decision = String(body.decision || '') as CfipreAilApprovalDecision;
      if (!VALID_APPROVAL_DECISIONS.has(decision)) {
        res.status(400).json({
          success: false,
          code: 'INVALID_INPUT',
          error: 'decision must be APPROVE_AND_PROCEED, REQUEST_CONFIGURATION_CHANGES, or DECLINE.'
        });
        return;
      }
      const session = service.recordCustomerApproval(req.params.sessionId, caller, {
        decision,
        expectedSnapshotHash: typeof body.expectedSnapshotHash === 'string' ? body.expectedSnapshotHash : '',
        interactionChannel: typeof body.interactionChannel === 'string' ? body.interactionChannel : '',
        note: typeof body.note === 'string' ? body.note : undefined
      });
      await persistSessionIfAvailable(session, caller);
      res.json({ success: true, session });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 7. Submit approved configuration to CFIPRE + Provisioning Orchestrator
  router.post('/sessions/:sessionId/submit', requireAuthenticated, requireDurableSessionStore, async (req: AuthedAilRequest, res: Response) => {
    try {
      const caller = req.cfipreAilCaller!;
      await hydrateSessionIfMissing(req.params.sessionId, caller);
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const session = await service.submitApprovedProvisioning(req.params.sessionId, caller, {
        evidenceBundle: body.evidenceBundle as CfipreActivationEvidenceBundle | undefined,
        piamApprovalId: typeof body.piamApprovalId === 'string' ? body.piamApprovalId : null,
        commercialEntitlementId:
          typeof body.commercialEntitlementId === 'string' ? body.commercialEntitlementId : null,
        commercialSnapshotHash:
          typeof body.commercialSnapshotHash === 'string' ? body.commercialSnapshotHash : null
      });
      await persistSessionIfAvailable(session, caller);
      const statusCode =
        session.lifecycleState === 'AWAITING_INTERNAL_HUMAN_APPROVAL'
          ? 202
          : session.lifecycleState === 'ACTIVATED'
            ? 200
            : 422;
      res.status(statusCode).json({ success: session.execution.activated || statusCode === 202, session });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 8. Independent internal human-in-the-loop approval for standalone dedicated infrastructure (Platform Admin only)
  router.post('/sessions/:sessionId/internal-approval', requireAuthenticated, requireDurableSessionStore, async (req: AuthedAilRequest, res: Response) => {
    try {
      const caller = req.cfipreAilCaller!;
      await hydrateSessionIfMissing(req.params.sessionId, caller);
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const decision = body.decision === 'approved' || body.decision === 'rejected' ? body.decision : null;
      if (!decision) {
        res.status(400).json({
          success: false,
          code: 'INVALID_INPUT',
          error: 'decision must be "approved" or "rejected".'
        });
        return;
      }
      const session = service.recordInternalHumanApproval(req.params.sessionId, caller, {
        decision,
        piamApprovalId: typeof body.piamApprovalId === 'string' ? body.piamApprovalId : null,
        note: typeof body.note === 'string' ? body.note : undefined
      });
      await persistSessionIfAvailable(session, caller);
      res.json({ success: true, session });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 9. Read-only provisioning progress & verification status
  router.get('/sessions/:sessionId/status', requireAuthenticated, requireDurableSessionStore, async (req: AuthedAilRequest, res: Response) => {
    try {
      await hydrateSessionIfMissing(req.params.sessionId, req.cfipreAilCaller!);
      const status = service.getProvisioningStatus(req.params.sessionId, req.cfipreAilCaller!);
      res.json({ success: true, status });
    } catch (err) {
      handleError(res, err);
    }
  });

  // 10. Failure diagnosis & corrective recommendations (strictly non-mutating)
  router.post('/sessions/:sessionId/diagnose', requireAuthenticated, requireDurableSessionStore, async (req: AuthedAilRequest, res: Response) => {
    try {
      const caller = req.cfipreAilCaller!;
      await hydrateSessionIfMissing(req.params.sessionId, caller);
      const diagnosis = await service.diagnoseCurrentSession(req.params.sessionId, caller);
      const updatedSession = service.getSession(req.params.sessionId, caller);
      await persistSessionIfAvailable(updatedSession, caller);
      res.json({ success: true, diagnosis });
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}
