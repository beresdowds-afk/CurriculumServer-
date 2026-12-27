/**
 * CMAG Educational Content Distribution (ECD) HTTP Routers
 *
 * Mounts server-side authenticated routes for:
 *  - Teacher & School Admin ECD workflows (`/api/v1/messaging/ecd/*`)
 *  - Platform Admin ECD operations overview (`/api/v1/platform/messaging/ecd/*`)
 *  - Signed, revocable F18 secure learning links (`/api/v1/f18/secure-link/:token`)
 *
 * Security Invariants:
 *  - Enforces server-side authentication & tenant isolation on every endpoint.
 *  - Never exposes WhatsApp API keys, Meta tokens, or raw teacher workspace keys.
 *  - Applies `Cache-Control: no-store` on all personal/educational responses.
 */

import { Router, type Request, type RequestHandler, type Response } from 'express';
import {
  createVerifiedTenantPrincipal,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import type { F0TeacherIdentityService } from '../teachersSuite/f0TeacherIdentityService';
import {
  CmagEcdError,
  type CmagEducationalDistributionService
} from './educationalDistributionService';

function createSlidingWindowLimiter(opts: { windowMs: number; max: number }): RequestHandler {
  const hits = new Map<string, number[]>();
  return (req, res, next) => {
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const windowStart = now - opts.windowMs;
    const recent = (hits.get(key) || []).filter(ts => ts > windowStart);
    if (recent.length >= opts.max) {
      res.status(429).json({
        success: false,
        code: 'ECD_RATE_LIMIT_EXCEEDED',
        error: 'Too many educational distribution requests. Please retry shortly.'
      });
      return;
    }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 5000) {
      for (const [k, list] of hits.entries()) {
        if (list.every(ts => ts <= windowStart)) hits.delete(k);
      }
    }
    next();
  };
}

export interface CmagEcdRouterDeps {
  getEcdService: () => CmagEducationalDistributionService | null;
  f0IdentityService: F0TeacherIdentityService;
  requirePlatformAdmin: RequestHandler;
  requireTenantPermission: (permission: string) => RequestHandler;
}

function sendEcdError(req: Request, res: Response, error: unknown): void {
  if (error instanceof CmagEcdError) {
    res.status(error.statusCode).json({
      success: false,
      code: error.code,
      error: error.message,
      ...(error.details ? { details: error.details } : {}),
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  const err = error as Error & { statusCode?: number; code?: string };
  const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
  res.status(status).json({
    success: false,
    code: err?.code || 'ECD_INTERNAL_ERROR',
    error: status >= 500 ? 'Educational content distribution request failed.' : err.message,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

function extractBearerToken(req: Request): string {
  const authHeader = req.get('authorization') || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

/**
 * Resolves either:
 *  (a) A verified Curriculum Flow tenant principal attached by tenant RBAC middleware, OR
 *  (b) An authenticated Teacher's Suite F0 CSUID session token bound to an active school affiliation.
 */
function resolveTeacherOrTenantCaller(
  req: Request,
  f0IdentityService: F0TeacherIdentityService,
  requestedTenantId?: string
): { principal: VerifiedTenantPrincipal; teacherCsuid: string; isSchoolAdmin: boolean } | null {
  const existingPrincipal = req.trustedTenantContext as VerifiedTenantPrincipal | undefined;
  if (existingPrincipal && existingPrincipal.tenantId) {
    return {
      principal: existingPrincipal,
      teacherCsuid: existingPrincipal.userId || existingPrincipal.email || 'school_staff',
      isSchoolAdmin: ['tenant_admin', 'principal', 'principal_administrator', 'proprietor', 'vice_principal_academic'].includes(
        String(existingPrincipal.role || '').toLowerCase()
      )
    };
  }

  const token = extractBearerToken(req);
  if (!token) return null;
  try {
    const owner = f0IdentityService.verifyExclusiveOwnerAccess({
      sessionToken: token,
      requireActiveEntitlement: false,
      allowExpiredReadOnly: true
    });
    const targetTenantId = requestedTenantId?.trim() ||
      (typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '') ||
      (typeof req.body?.tenantId === 'string' ? req.body.tenantId.trim() : '') ||
      owner.schoolAffiliations.find(a => a.status === 'active')?.tenantId;
    if (!targetTenantId) return null;

    const activeAff = owner.schoolAffiliations.find(
      a => a.status === 'active' && a.tenantId === targetTenantId
    );
    if (!activeAff) return null;

    const principal = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId: activeAff.tenantId,
        userId: owner.csuid,
        email: owner.email,
        role: activeAff.roleInSchool || 'teacher',
        permissions: ['messaging.ecd.distribute', 'messaging.ecd.monitor', 'messaging.ecd.revoke']
      } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
    });
    return {
      principal,
      teacherCsuid: owner.csuid,
      isSchoolAdmin: false
    };
  } catch {
    return null;
  }
}

export function createCmagEcdRouters(deps: CmagEcdRouterDeps): {
  tenantEcdRouter: Router;
  platformEcdRouter: Router;
  secureLinkRouter: Router;
} {
  const ecdLimiter = createSlidingWindowLimiter({
    windowMs: 60 * 1000,
    max: 120
  });

  const tenantEcdRouter = Router();
  tenantEcdRouter.use(ecdLimiter, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, private');
    next();
  });

  const requireService = (req: Request, res: Response): CmagEducationalDistributionService | null => {
    const svc = deps.getEcdService();
    if (!svc) {
      res.status(503).json({
        success: false,
        code: 'CMAG_ECD_UNAVAILABLE',
        error: 'CMAG Educational Content Distribution service is not configured in this runtime.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return null;
    }
    return svc;
  };

  // Optional tenant auth wrapper: if an F0 Teacher's Suite token is presented, authenticate via F0 + active affiliation;
  // otherwise enforce standard Curriculum Flow RBAC permission middleware!
  const requireTeacherOrPermission = (permission: string): RequestHandler => {
    const rbacGuard = deps.requireTenantPermission(permission);
    return (req, res, next) => {
      const f0Caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService);
      if (f0Caller) {
        req.trustedTenantContext = f0Caller.principal;
        next();
        return;
      }
      rbacGuard(req, res, next);
    };
  };

  // 1. Preview eligible & ineligible recipients (Layer A + Layer B dry-run)
  tenantEcdRouter.post('/preview', requireTeacherOrPermission('messaging.ecd.distribute'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService, req.body?.tenantId);
      if (!caller) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const preview = await svc.previewDistributionRecipients(caller.principal, caller.teacherCsuid, req.body);
      res.json({ success: true, data: preview, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  // 2. Initiate or schedule educational content distribution
  tenantEcdRouter.post('/distributions', requireTeacherOrPermission('messaging.ecd.distribute'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService, req.body?.tenantId);
      if (!caller) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const result = await svc.createEducationalDistribution(caller.principal, caller.teacherCsuid, req.body);
      res.status(result.idempotentReplay ? 200 : 201).json({
        success: true,
        data: result.distribution,
        idempotentReplay: result.idempotentReplay,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  // 3. List distributions (Teacher sees own; School Admin sees school-wide)
  tenantEcdRouter.get('/distributions', requireTeacherOrPermission('messaging.ecd.monitor'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService);
      if (!caller) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const publicationId = typeof req.query.publicationId === 'string' ? req.query.publicationId : undefined;
      const distributions = svc.listDistributions(caller.principal.tenantId, {
        ...(caller.isSchoolAdmin ? {} : { teacherCsuid: caller.teacherCsuid }),
        ...(publicationId ? { publicationId } : {})
      });
      res.json({ success: true, data: distributions, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  // 4. Inspect single distribution & per-recipient delivery jobs
  tenantEcdRouter.get('/distributions/:distributionId', requireTeacherOrPermission('messaging.ecd.monitor'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService);
      if (!caller) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const dist = svc.getDistributionById(caller.principal.tenantId, req.params.distributionId);
      if (!dist || (!caller.isSchoolAdmin && dist.teacherCsuid !== caller.teacherCsuid)) {
        res.status(404).json({ success: false, code: 'DISTRIBUTION_NOT_FOUND', error: 'Distribution not found.' });
        return;
      }
      res.json({ success: true, data: dist, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  // 5. Revoke / cancel pending distribution & secure learning links
  tenantEcdRouter.post('/distributions/:distributionId/revoke', requireTeacherOrPermission('messaging.ecd.revoke'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService);
      if (!caller) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Revoked by teacher or school administrator';
      const event = await svc.cancelOrRevokeDistribution(caller.principal, req.params.distributionId, reason);
      res.json({ success: true, data: event, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  // 6. Revoke all distributions & secure links for a publication
  tenantEcdRouter.post('/publications/:publicationId/revoke', requireTeacherOrPermission('messaging.ecd.revoke'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService);
      if (!caller) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Publication withdrawn or revoked';
      const event = await svc.revokePublicationDistributions(caller.principal, req.params.publicationId, reason);
      res.json({ success: true, data: event, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  // 7. Retry eligible failed recipient delivery job
  tenantEcdRouter.post('/jobs/:jobId/retry', requireTeacherOrPermission('messaging.ecd.distribute'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService);
      if (!caller) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const job = await svc.retryFailedRecipientJob(caller.principal, req.params.jobId);
      res.json({ success: true, data: job, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  // 8. Student / Guardian WhatsApp Destination Registration & Verification
  tenantEcdRouter.post('/destinations/register', requireTeacherOrPermission('messaging.ecd.consent.manage'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService, req.body?.tenantId);
      if (!caller) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const result = await svc.registerWhatsAppDestination(caller.principal, req.body);
      res.status(201).json({
        success: true,
        data: {
          destination: result.destination,
          verificationChallengeId: result.verificationChallengeId
        },
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  tenantEcdRouter.post('/destinations/verify', requireTeacherOrPermission('messaging.ecd.consent.manage'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService, req.body?.tenantId);
      if (!caller) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const verified = await svc.verifyWhatsAppDestination(caller.principal, req.body);
      res.json({ success: true, data: verified, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  tenantEcdRouter.get('/destinations', requireTeacherOrPermission('messaging.ecd.monitor'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService);
      if (!caller) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const studentId = typeof req.query.studentId === 'string' ? req.query.studentId : undefined;
      res.json({
        success: true,
        data: svc.listDestinations(caller.principal.tenantId, { studentId }),
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  // 9. NDPA Explicit Consent Management
  tenantEcdRouter.post('/consents', requireTeacherOrPermission('messaging.ecd.consent.manage'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService, req.body?.tenantId);
      if (!caller) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const consent = await svc.recordConsent(caller.principal, req.body);
      res.status(201).json({ success: true, data: consent, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  tenantEcdRouter.post('/consents/:consentId/withdraw', requireTeacherOrPermission('messaging.ecd.consent.manage'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService);
      if (!caller) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const consent = await svc.withdrawConsent(
        caller.principal,
        req.params.consentId,
        typeof req.body?.reason === 'string' ? req.body.reason : 'Withdrawn'
      );
      res.json({ success: true, data: consent, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  tenantEcdRouter.get('/consents', requireTeacherOrPermission('messaging.ecd.monitor'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const caller = resolveTeacherOrTenantCaller(req, deps.f0IdentityService);
      if (!caller) {
        res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
        return;
      }
      const studentId = typeof req.query.studentId === 'string' ? req.query.studentId : undefined;
      res.json({
        success: true,
        data: svc.listConsents(caller.principal.tenantId, { studentId }),
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  // 10. School Administrator Educational Distribution & Consent Governance Report
  tenantEcdRouter.get('/reports/school', deps.requireTenantPermission('messaging.ecd.monitor'), async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
      const schoolId = typeof req.query.schoolId === 'string' ? req.query.schoolId : undefined;
      const report = svc.getSchoolReport(principal.tenantId, schoolId);
      res.json({ success: true, data: report, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  // ---------------------------------------------------------------------------
  // Platform Administrator ECD Operations Router
  // ---------------------------------------------------------------------------
  const platformEcdRouter = Router();
  platformEcdRouter.use(deps.requirePlatformAdmin, ecdLimiter, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, private');
    next();
  });

  platformEcdRouter.get('/overview', async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
      const overview = await svc.getPlatformOverview(principal);
      res.json({ success: true, data: overview, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  // ---------------------------------------------------------------------------
  // Signed, Short-Lived, Revocable Secure Learning Link Router (Format C & B)
  // ---------------------------------------------------------------------------
  const secureLinkRouter = Router();
  secureLinkRouter.use(ecdLimiter, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, private');
    next();
  });

  secureLinkRouter.get('/f18/secure-link/:token', async (req, res) => {
    const svc = requireService(req, res);
    if (!svc) return;
    try {
      const tenantId =
        (req.trustedTenantContext as VerifiedTenantPrincipal | undefined)?.tenantId ||
        (typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '');
      const studentId = typeof req.query.studentId === 'string' ? req.query.studentId.trim() : undefined;
      const guardianId = typeof req.query.guardianId === 'string' ? req.query.guardianId.trim() : undefined;
      const format = req.query.format === 'pdf' ? 'pdf' : 'json';

      if (!tenantId || (!studentId && !guardianId)) {
        res.status(401).json({
          success: false,
          code: 'SECURE_LINK_IDENTITY_REQUIRED',
          error: 'Authenticated tenant and recipient identity (student or authorized guardian) are required to open this link.'
        });
        return;
      }

      const resolved = await svc.resolveSecureLearningLink(req.params.token, {
        tenantId,
        studentId,
        guardianId,
        format
      });

      if (format === 'pdf' && resolved.pdf) {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${resolved.pdf.filename}"`);
        res.setHeader('X-Content-SHA256', resolved.pdf.checksumSha256);
        res.send(resolved.pdf.buffer);
        return;
      }

      res.json({
        success: true,
        data: {
          publication: resolved.publication,
          accessCount: resolved.accessCount
        },
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      sendEcdError(req, res, error);
    }
  });

  return { tenantEcdRouter, platformEcdRouter, secureLinkRouter };
}
