/**
 * Express Router for the Unified Teacher's Suite (F0, Personal Lesson Notes, F16, F17, PDF Export)
 * and Curriculum Flow F18 Student Lecture Notes Bridge.
 *
 * Security Invariants:
 *  - Every protected Teacher's Suite endpoint extracts the session token strictly from Authorization: Bearer
 *    or HttpOnly cookie and passes any client-supplied workspaceId/csuid/subscriptionId into
 *    F0TeacherIdentityService.verifyExclusiveOwnerAccess() so tampering is rejected server-side.
 *  - Private authenticated responses emit `Cache-Control: no-store, private` so PWA Service Workers and
 *    shared proxies never cache sensitive personal teaching assets.
 */

import { Router, type Request, type Response } from 'express';
import { CurriculumIntelligenceResolver } from './curriculumIntelligenceResolver';
import {
  F0TeacherAccessError,
  F0TeacherIdentityService
} from './f0TeacherIdentityService';
import {
  TeachersSuiteContentError,
  TeachersSuiteContentService,
  type F18WhatsAppDispatchPort,
  type TeachersSuiteAiGeneratorPort
} from './teachersSuiteContentService';
import { centralLanguageRegistry } from '../curriculum/languageCapabilityRegistry';

import type { CsIamIdentityService } from '../scme/csIamIdentityService';

export interface TeachersSuiteRuntime {
  f0Identity: F0TeacherIdentityService;
  curriculumResolver: CurriculumIntelligenceResolver;
  contentService: TeachersSuiteContentService;
}

export function createTeachersSuiteRuntime(options?: {
  signingSecret?: string;
  csIamService?: CsIamIdentityService;
  aiGeneratorPort?: TeachersSuiteAiGeneratorPort;
  whatsAppDispatchPort?: F18WhatsAppDispatchPort;
}): TeachersSuiteRuntime {
  const f0Identity = new F0TeacherIdentityService({
    signingSecret: options?.signingSecret,
    csIamService: options?.csIamService
  });
  const curriculumResolver = new CurriculumIntelligenceResolver();
  const contentService = new TeachersSuiteContentService(
    f0Identity,
    curriculumResolver,
    options?.aiGeneratorPort,
    options?.whatsAppDispatchPort
  );
  return { f0Identity, curriculumResolver, contentService };
}

const TEACHER_SESSION_COOKIE_NAME = 'cs_f0_ts_session';
const TEACHER_SESSION_COOKIE_MAX_AGE_SECONDS = 12 * 60 * 60;

function isSecureCookieRequest(req: Request): boolean {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return Boolean(req.secure || forwardedProto.includes('https') || process.env.NODE_ENV === 'production');
}

function appendSetCookieHeader(res: Response, cookieValue: string): void {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) {
    res.setHeader('Set-Cookie', cookieValue);
  } else if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing, cookieValue]);
  } else {
    res.setHeader('Set-Cookie', [String(existing), cookieValue]);
  }
}

function setTeacherSessionCookie(req: Request, res: Response, sessionToken: string): void {
  const attrs = [
    `${TEACHER_SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}`,
    'Path=/api/v1',
    'HttpOnly',
    `Max-Age=${TEACHER_SESSION_COOKIE_MAX_AGE_SECONDS}`
  ];
  if (isSecureCookieRequest(req)) {
    attrs.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  appendSetCookieHeader(res, attrs.join('; '));
}

function clearTeacherSessionCookie(req: Request, res: Response): void {
  const attrs = [
    `${TEACHER_SESSION_COOKIE_NAME}=`,
    'Path=/api/v1',
    'HttpOnly',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT'
  ];
  if (isSecureCookieRequest(req)) {
    attrs.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  appendSetCookieHeader(res, attrs.join('; '));
}

function readCookieSessionToken(req: Request): string {
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader === 'string') {
    const match = cookieHeader
      .split(';')
      .map(p => p.trim())
      .find(p => p.startsWith(`${TEACHER_SESSION_COOKIE_NAME}=`));
    if (match) {
      try {
        return decodeURIComponent(match.slice(`${TEACHER_SESSION_COOKIE_NAME}=`.length));
      } catch {
        return '';
      }
    }
  }
  return '';
}

function extractSessionToken(req: Request): string {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return readCookieSessionToken(req);
}

function readTamperProbes(req: Request): {
  targetWorkspaceId?: string | null;
  claimedCsuid?: string | null;
  claimedSubscriptionId?: string | null;
} {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const targetWorkspaceId =
    (typeof req.params?.workspaceId === 'string' && req.params.workspaceId) ||
    (typeof req.query?.workspaceId === 'string' && req.query.workspaceId) ||
    (typeof body.workspaceId === 'string' && body.workspaceId) ||
    null;
  const claimedCsuid =
    (typeof req.query?.csuid === 'string' && req.query.csuid) ||
    (typeof body.csuid === 'string' && body.csuid) ||
    (typeof req.headers['x-claimed-csuid'] === 'string' && req.headers['x-claimed-csuid']) ||
    null;
  const claimedSubscriptionId =
    (typeof req.query?.subscriptionId === 'string' && req.query.subscriptionId) ||
    (typeof body.subscriptionId === 'string' && body.subscriptionId) ||
    null;
  return { targetWorkspaceId, claimedCsuid, claimedSubscriptionId };
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof F0TeacherAccessError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message
    });
    return;
  }
  if (err instanceof TeachersSuiteContentError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message
    });
    return;
  }
  const message = err instanceof Error ? err.message : 'Unexpected Teacher Suite error.';
  res.status(500).json({
    success: false,
    code: 'TEACHERS_SUITE_INTERNAL_ERROR',
    error: message
  });
}

export function createTeachersSuiteRouter(runtime: TeachersSuiteRuntime): Router {
  const router = Router();
  const { f0Identity, curriculumResolver, contentService } = runtime;

  // Never allow caching of authenticated Teacher's Suite API responses
  // and guard cookie-authenticated mutations against cross-site request forgery.
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');

    const method = req.method.toUpperCase();
    const isMutating = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
    const hasBearer =
      typeof req.headers.authorization === 'string' &&
      req.headers.authorization.toLowerCase().startsWith('bearer ');
    const hasCookieSession = Boolean(readCookieSessionToken(req));

    if (isMutating && hasCookieSession && !hasBearer) {
      const requestedWith = String(req.headers['x-requested-with'] || '');
      const originHeader = String(req.headers.origin || '');
      const hostHeader = String(req.headers.host || '');
      let sameOrigin = false;
      if (originHeader && hostHeader) {
        try {
          sameOrigin = new URL(originHeader).host.toLowerCase() === hostHeader.toLowerCase();
        } catch {
          sameOrigin = false;
        }
      }
      if (requestedWith !== 'XMLHttpRequest' && !sameOrigin) {
        res.status(403).json({
          success: false,
          code: 'F0_CSRF_CHECK_FAILED',
          error: 'Cross-site state-changing request rejected.'
        });
        return;
      }
    }

    next();
  });

  // Public health & Price Book discovery (safe unauthenticated metadata only)
  router.get('/teachers-suite/health', (_req, res) => {
    res.json({
      success: true,
      service: 'curriculum-server-teachers-suite',
      productCapabilities: ['F0', 'PERSONAL_LESSON_NOTES', 'F16', 'F17', 'F18_BRIDGE'],
      timestamp: new Date().toISOString()
    });
  });

  router.get('/teachers-suite/price-book', (_req, res) => {
    res.json({
      success: true,
      plans: f0Identity.getPriceBookPlans()
    });
  });

  router.get('/teachers-suite/languages', (_req, res) => {
    res.json({
      success: true,
      languages: centralLanguageRegistry.listLanguages()
    });
  });

  // ---------------------------------------------------------------------------
  // F0 AUTHENTICATION, REGISTRATION, SESSIONS & RECOVERY
  // ---------------------------------------------------------------------------

  router.post('/teachers-suite/auth/register', (req, res) => {
    try {
      const { email, fullName, password, phoneNumber, displayName, primarySubjects, preferredClasses } = req.body || {};
      const identity = f0Identity.registerCsuid({ email, fullName, password, phoneNumber });
      const workspace = f0Identity.registerTeacherSuiteWorkspace({
        csuid: identity.csuid,
        displayName,
        primarySubjects,
        preferredClasses
      });
      const auth = f0Identity.authenticateIndividual({
        email,
        password,
        deviceLabel: typeof req.body?.deviceLabel === 'string' ? req.body.deviceLabel : 'Teacher Suite PWA',
        ipAddress: req.ip || null,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null
      });
      setTeacherSessionCookie(req, res, auth.sessionToken);
      res.status(201).json({
        success: true,
        identity: auth.identity,
        workspace,
        sessionToken: auth.sessionToken,
        session: auth.session,
        entitlement: f0Identity.evaluateSubscriptionEntitlement(identity.csuid).entitlement
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/auth/login', (req, res) => {
    try {
      const { email, password, trcnOnlyAttempt, deviceLabel } = req.body || {};
      const auth = f0Identity.authenticateIndividual({
        email,
        password,
        trcnOnlyAttempt,
        deviceLabel,
        ipAddress: req.ip || null,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null
      });
      const { entitlement, subscription } = f0Identity.evaluateSubscriptionEntitlement(auth.identity.csuid);
      setTeacherSessionCookie(req, res, auth.sessionToken);
      res.json({
        success: true,
        identity: auth.identity,
        sessionToken: auth.sessionToken,
        session: auth.session,
        hasPersonalWorkspace: auth.hasPersonalWorkspace,
        workspaceId: auth.workspaceId,
        subscription,
        entitlement
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/auth/logout', (req, res) => {
    try {
      const token = extractSessionToken(req);
      if (token) {
        f0Identity.revokeSession(token, 'Explicit teacher sign-out');
      }
      clearTeacherSessionCookie(req, res);
      res.json({ success: true, clearedLocalStateRequired: true });
    } catch (err) {
      clearTeacherSessionCookie(req, res);
      handleError(res, err);
    }
  });

  router.get('/teachers-suite/auth/sessions', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const sessions = f0Identity.listActiveSessions(token);
      res.json({ success: true, sessions });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/auth/sessions/revoke-all', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const sessions = f0Identity.listActiveSessions(token);
      const csuid = sessions[0]?.csuid;
      const revokedCount = csuid ? f0Identity.revokeAllSessionsForCsuid(csuid, 'Owner revoked all active devices') : 0;
      clearTeacherSessionCookie(req, res);
      res.json({ success: true, revokedCount });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/auth/sessions/:sessionId/revoke', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const activeSessions = f0Identity.listActiveSessions(token);
      const target = activeSessions.find(s => s.sessionId === req.params.sessionId);
      if (!target) {
        throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
      }
      f0Identity.revokeSession(target.sessionId, 'Owner revoked specific device session');
      res.json({ success: true, revokedSessionId: target.sessionId });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/auth/recovery/initiate', (req, res) => {
    try {
      const result = f0Identity.initiateAccountRecovery(String(req.body?.email || ''));
      res.json({ success: true, ...result });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/auth/recovery/complete', (req, res) => {
    try {
      f0Identity.completeAccountRecovery(String(req.body?.recoveryToken || ''), String(req.body?.newPassword || ''));
      clearTeacherSessionCookie(req, res);
      res.json({ success: true, allExistingSessionsRevoked: true });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // WORKSPACE, SUBSCRIPTION ACTIVATION, TRCN & SCHOOL AFFILIATIONS
  // ---------------------------------------------------------------------------

  router.post('/teachers-suite/subscriptions/activate', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const sessions = f0Identity.listActiveSessions(token);
      const ownerCsuid = sessions[0]?.csuid;
      if (!ownerCsuid) {
        throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Valid authentication session required.', 401);
      }
      const { billingCycle, paymentReference, amountPaidNgn, paymentVerified } = req.body || {};
      const workspace = f0Identity.registerTeacherSuiteWorkspace({ csuid: ownerCsuid });
      const subscription = f0Identity.activateSubscriptionFromVerifiedPayment({
        ownerCsuid,
        billingCycle: billingCycle === 'academic_session_12_months' ? 'academic_session_12_months' : 'term_4_months',
        paymentReference: String(paymentReference || ''),
        amountPaidNgn: Number(amountPaidNgn || 0),
        paymentVerified: Boolean(paymentVerified)
      });
      const { entitlement } = f0Identity.evaluateSubscriptionEntitlement(ownerCsuid);
      res.status(201).json({ success: true, workspace, subscription, entitlement });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/teachers-suite/workspace/me', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const probes = readTamperProbes(req);
      const ctx = f0Identity.verifyExclusiveOwnerAccess({
        sessionToken: token,
        ...probes,
        requireActiveEntitlement: false,
        allowExpiredReadOnly: true
      });
      res.json({ success: true, data: ctx });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/trcn/verify', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const sessions = f0Identity.listActiveSessions(token);
      const ownerCsuid = sessions[0]?.csuid;
      if (!ownerCsuid) {
        throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Valid authentication session required.', 401);
      }
      const record = f0Identity.submitTrcnVerification({
        csuid: ownerCsuid,
        trcnRegistrationNumber: String(req.body?.trcnRegistrationNumber || ''),
        qualification: String(req.body?.qualification || 'B.Ed'),
        issuingState: typeof req.body?.issuingState === 'string' ? req.body.issuingState : null
      });
      res.status(201).json({ success: true, trcn: record });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/affiliations/link', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const sessions = f0Identity.listActiveSessions(token);
      const ownerCsuid = sessions[0]?.csuid;
      if (!ownerCsuid) {
        throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Valid authentication session required.', 401);
      }
      const affiliation = f0Identity.linkSchoolAffiliation({
        csuid: ownerCsuid,
        tenantId: String(req.body?.tenantId || ''),
        schoolId: String(req.body?.schoolId || ''),
        schoolName: String(req.body?.schoolName || ''),
        applicationInstanceId: String(req.body?.applicationInstanceId || ''),
        roleInSchool: typeof req.body?.roleInSchool === 'string' ? req.body.roleInSchool : 'teacher'
      });
      res.status(201).json({ success: true, affiliation });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/affiliations/revoke', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const sessions = f0Identity.listActiveSessions(token);
      const ownerCsuid = sessions[0]?.csuid;
      if (!ownerCsuid) {
        throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Valid authentication session required.', 401);
      }
      const affiliation = f0Identity.revokeSchoolAffiliation(
        ownerCsuid,
        String(req.body?.tenantId || ''),
        String(req.body?.applicationInstanceId || '')
      );
      res.json({ success: true, affiliation });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // CURRICULUM INTELLIGENCE
  // ---------------------------------------------------------------------------

  router.get('/teachers-suite/curriculum/subjects', (_req, res) => {
    res.json({ success: true, subjects: curriculumResolver.listAvailableSubjects() });
  });

  router.post('/teachers-suite/curriculum/ground', (req, res) => {
    try {
      const token = extractSessionToken(req);
      f0Identity.verifyExclusiveOwnerAccess({
        sessionToken: token,
        ...readTamperProbes(req),
        requireActiveEntitlement: false,
        allowExpiredReadOnly: true
      });
      const grounded = curriculumResolver.resolveGroundedContext({
        filter: req.body?.filter || req.body,
        teacherPreferences: typeof req.body?.teacherPreferences === 'string' ? req.body.teacherPreferences : null
      });
      res.json({ success: true, grounded });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // STAGE 4: PERSONAL LESSON NOTES
  // ---------------------------------------------------------------------------

  router.get('/teachers-suite/lesson-notes', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const notes = contentService.listPersonalLessonNotes(token, readTamperProbes(req));
      res.json({ success: true, lessonNotes: notes });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/lesson-notes', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const note = contentService.createPersonalLessonNote(token, {
        ...(req.body || {}),
        ...readTamperProbes(req)
      });
      res.status(201).json({ success: true, lessonNote: note });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.put('/teachers-suite/lesson-notes/:id', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const note = contentService.updatePersonalLessonNote(token, req.params.id, req.body || {});
      res.json({ success: true, lessonNote: note });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/lesson-notes/:id/approve', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const note = contentService.approvePersonalLessonNote(token, req.params.id);
      res.json({ success: true, lessonNote: note });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // STAGE 5A: F16 LECTURE NOTES
  // ---------------------------------------------------------------------------

  router.get('/teachers-suite/f16', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const items = contentService.listF16LectureNotes(token, readTamperProbes(req));
      res.json({ success: true, lectureNotes: items });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/teachers-suite/f16/:id', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const item = contentService.getF16LectureNote(token, req.params.id);
      res.json({ success: true, lectureNote: item });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/f16/generate', async (req, res) => {
    try {
      const token = extractSessionToken(req);
      const result = await contentService.generateF16LectureNote(token, {
        ...(req.body || {}),
        ...readTamperProbes(req)
      });
      res.status(201).json({ success: true, ...result });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.put('/teachers-suite/f16/:id', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const updated = contentService.editF16LectureNote(token, req.params.id, req.body || {});
      res.json({ success: true, lectureNote: updated });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/f16/:id/approve', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const approved = contentService.approveF16LectureNote(token, req.params.id);
      res.json({ success: true, lectureNote: approved });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // STAGE 5B: F17 TEACHING GUIDES
  // ---------------------------------------------------------------------------

  router.get('/teachers-suite/f17', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const guides = contentService.listF17TeachingGuides(token);
      res.json({ success: true, teachingGuides: guides });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/f17/generate', async (req, res) => {
    try {
      const token = extractSessionToken(req);
      const result = await contentService.generateF17TeachingGuide(token, req.body || {});
      res.status(201).json({ success: true, ...result });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.put('/teachers-suite/f17/:id', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const updated = contentService.editF17TeachingGuide(token, req.params.id, req.body || {});
      res.json({ success: true, teachingGuide: updated });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/f17/:id/approve', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const approved = contentService.approveF17TeachingGuide(token, req.params.id);
      res.json({ success: true, teachingGuide: approved });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // STAGE 5C: OWNER-EXCLUSIVE PDF EXPORT & DOCUMENT LIBRARY
  // ---------------------------------------------------------------------------

  router.get('/teachers-suite/documents', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const documents = contentService.listMyDocuments(token);
      res.json({ success: true, documents });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/documents/export', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const { documentType, sourceEntityId, format } = req.body || {};
      const resolvedFormat =
        format === 'html' || format === 'markdown' || format === 'pdf' ? format : 'pdf';
      const { document } = contentService.exportDocumentFormatted(token, {
        documentType,
        sourceEntityId,
        format: resolvedFormat
      });
      res.status(201).json({ success: true, document });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/teachers-suite/documents/:documentId/download', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const { document, buffer } = contentService.downloadDocument(token, req.params.documentId);
      const ext =
        document.mimeType === 'text/html'
          ? 'html'
          : document.mimeType === 'text/markdown'
            ? 'md'
            : 'pdf';
      const safeFileName = `${document.title.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 64) || 'document'}.${ext}`;
      const contentType =
        document.mimeType === 'text/html'
          ? 'text/html; charset=utf-8'
          : document.mimeType === 'text/markdown'
            ? 'text/markdown; charset=utf-8'
            : 'application/pdf';
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
      res.setHeader('X-Document-Sha256', document.checksumSha256);
      res.send(buffer);
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // STAGE 6: F18 STUDENT LECTURE NOTES PUBLICATION & CURRICULUM FLOW STUDENT LIBRARY
  // ---------------------------------------------------------------------------

  router.get('/teachers-suite/f18/publications', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const publications = contentService.listTeacherF18Publications(token);
      res.json({ success: true, publications });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/f18/publications', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const publication = contentService.publishF16ToF18(token, req.body || {});
      res.status(201).json({ success: true, publication });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/f18/publications/:publicationId/withdraw', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const publication = contentService.withdrawF18Publication(
        token,
        req.params.publicationId,
        String(req.body?.reason || 'Withdrawn by author teacher')
      );
      res.json({ success: true, publication });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/f18/publications/:publicationId/whatsapp', async (req, res) => {
    try {
      const token = extractSessionToken(req);
      const distribution = await contentService.distributeF18ViaWhatsApp(token, {
        publicationId: req.params.publicationId,
        recipients: Array.isArray(req.body?.recipients) ? req.body.recipients : []
      });
      res.status(201).json({ success: true, distribution });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Student-facing Curriculum Flow F18 Library endpoints (strict tenant + school + class + session isolation)
  router.get('/f18/student/library', (req, res) => {
    try {
      const studentId = String(req.query.studentId || req.headers['x-student-id'] || '').trim();
      const tenantId = String(req.query.tenantId || req.headers['x-tenant-id'] || '').trim();
      const schoolId = String(req.query.schoolId || req.headers['x-school-id'] || '').trim();
      const classGrade = String(req.query.classGrade || '').trim();
      const academicSession = String(req.query.academicSession || '').trim();
      if (!studentId || !tenantId || !schoolId || !classGrade || !academicSession) {
        res.status(400).json({
          success: false,
          code: 'F18_STUDENT_CONTEXT_REQUIRED',
          error: 'studentId, tenantId, schoolId, classGrade, and academicSession are required.'
        });
        return;
      }
      const publications = contentService.listStudentLibraryF18({
        studentId,
        tenantId,
        schoolId,
        classGrade,
        academicSession
      });
      res.json({ success: true, publications });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/f18/student/publications/:publicationId', (req, res) => {
    try {
      const studentId = String(req.query.studentId || req.headers['x-student-id'] || '').trim();
      const tenantId = String(req.query.tenantId || req.headers['x-tenant-id'] || '').trim();
      const schoolId = String(req.query.schoolId || req.headers['x-school-id'] || '').trim();
      const classGrade = String(req.query.classGrade || '').trim();
      const academicSession = String(req.query.academicSession || '').trim();
      const publication = contentService.getStudentPublicationF18(
        { studentId, tenantId, schoolId, classGrade, academicSession },
        req.params.publicationId
      );
      res.json({ success: true, publication });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Owner security audit log (strictly scoped to authenticated owner's CSUID & workspace)
  router.get('/teachers-suite/audit', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const owner = f0Identity.verifyExclusiveOwnerAccess({
        sessionToken: token,
        ...readTamperProbes(req),
        requireActiveEntitlement: false,
        allowExpiredReadOnly: true
      });
      const events = contentService.listAllSecurityAuditEvents({
        actorCsuid: owner.csuid
      });
      res.json({ success: true, events });
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}
