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

import { Router, type Request, type RequestHandler, type Response } from 'express';
import { CurriculumIntelligenceResolver } from './curriculumIntelligenceResolver';
import {
  F0TeacherAccessError,
  F0TeacherIdentityService,
  type TeacherSuitePaymentVerificationPort
} from './f0TeacherIdentityService';
import {
  TeachersSuiteContentError,
  TeachersSuiteContentService,
  type F18WhatsAppDispatchPort,
  type TeachersSuiteAiGeneratorPort
} from './teachersSuiteContentService';
import type { TeachersSuiteDurableStore } from './teachersSuiteDurableRepository';
import {
  SchoolIntegrationError,
  TeacherSchoolInstanceIntegrationService,
  type AuthoritativeSchoolInstanceRegistryPort,
  type SchoolInstanceF18DeliveryPort,
  type SchoolServiceIdentityVerifierPort,
  type SiratSchoolAuthorizationBridgePort
} from './schoolInstanceIntegrationService';
import { centralLanguageRegistry } from '../curriculum/languageCapabilityRegistry';
import type { CsIamIdentityService } from '../scme/csIamIdentityService';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { createAuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import {
  buildTrcnVerificationServiceFromEnv,
  TrcnAuthoritativeVerificationService,
  TrcnVerificationError,
  type TrcnPartnerApiClientPort,
  type TrcnPartnerApiConfiguration,
  type TrcnPartnerApiLicenceStatus,
  type TrcnPublicApiClientPort
} from './trcnVerificationService';
import {
  TrcnPersistenceConflictError,
  type TrcnDurableRepository
} from './trcnDurableRepository';

import type { StaffPayrollService } from '../payroll/payrollService';
import { PERMISSIONS } from '../authorization/permissions';
import { LegalDomainError, type UnifiedLegalPrivacyRuntime } from '../legal/legalDomainAdapters';
import type { RegistrationLegalAcceptanceSubmission } from '../../packages/shared-types/src/legalPrivacyConsent';

export interface TeachersSuiteRuntime {
  f0Identity: F0TeacherIdentityService;
  curriculumResolver: CurriculumIntelligenceResolver;
  contentService: TeachersSuiteContentService;
  schoolIntegration: TeacherSchoolInstanceIntegrationService;
  trcnVerificationService: TrcnAuthoritativeVerificationService;
  staffPayrollService?: StaffPayrollService | null;
}

export function createTeachersSuiteRuntime(options?: {
  signingSecret?: string;
  csIamService?: CsIamIdentityService;
  durableStore?: TeachersSuiteDurableStore;
  paymentVerificationPort?: TeacherSuitePaymentVerificationPort;
  aiGeneratorPort?: TeachersSuiteAiGeneratorPort;
  whatsAppDispatchPort?: F18WhatsAppDispatchPort;
  schoolRegistry?: AuthoritativeSchoolInstanceRegistryPort;
  siratBridge?: SiratSchoolAuthorizationBridgePort;
  studentTokenVerifier?: SchoolServiceIdentityVerifierPort;
  f18DeliveryPort?: SchoolInstanceF18DeliveryPort;
  trcnVerificationService?: TrcnAuthoritativeVerificationService;
  trcnRepository?: TrcnDurableRepository | null;
  trcnConfig?: TrcnPartnerApiConfiguration;
  trcnPublicClient?: TrcnPublicApiClientPort;
  trcnPartnerClient?: TrcnPartnerApiClientPort;
  environment?: string;
}): TeachersSuiteRuntime {
  const f0Identity = new F0TeacherIdentityService({
    signingSecret: options?.signingSecret,
    csIamService: options?.csIamService,
    durableStore: options?.durableStore,
    paymentVerificationPort: options?.paymentVerificationPort
  });
  const curriculumResolver = new CurriculumIntelligenceResolver();
  const contentService = new TeachersSuiteContentService(
    f0Identity,
    curriculumResolver,
    options?.aiGeneratorPort,
    options?.whatsAppDispatchPort
  );
  const schoolIntegration = new TeacherSchoolInstanceIntegrationService({
    f0Identity,
    contentService,
    schoolRegistry: options?.schoolRegistry,
    siratBridge: options?.siratBridge,
    studentTokenVerifier: options?.studentTokenVerifier,
    f18DeliveryPort: options?.f18DeliveryPort,
    durableStore: options?.durableStore
  });
  const trcnVerificationService =
    options?.trcnVerificationService ??
    (options?.trcnConfig
      ? new TrcnAuthoritativeVerificationService(
          options.trcnConfig,
          options.trcnPartnerClient,
          undefined,
          {
            repository: options.trcnRepository,
            publicClient: options.trcnPublicClient,
            environment: options.environment
          }
        )
      : buildTrcnVerificationServiceFromEnv({
          repository: options?.trcnRepository,
          publicClient: options?.trcnPublicClient,
          partnerClient: options?.trcnPartnerClient,
          environment: options?.environment
        }));
  return {
    f0Identity,
    curriculumResolver,
    contentService,
    schoolIntegration,
    trcnVerificationService
  };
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
  if (err instanceof SchoolIntegrationError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message
    });
    return;
  }
  if (err instanceof TrcnVerificationError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message
    });
    return;
  }
  if (err instanceof TrcnPersistenceConflictError) {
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

export interface TeachersSuiteRouterOptions {
  authorizationMiddleware?: Pick<AuthorizationMiddleware, 'requirePlatformPermission'>;
  requireComplianceReviewer?: (action: 'read' | 'manage') => RequestHandler;
  legalRuntime?: UnifiedLegalPrivacyRuntime;
}

export function createTeachersSuiteRouter(
  runtime: TeachersSuiteRuntime,
  routerOptions?: TeachersSuiteRouterOptions
): Router {
  const router = Router();
  const { f0Identity, curriculumResolver, contentService, schoolIntegration, trcnVerificationService } =
    runtime;

  const buildComplianceReviewerGuard = (action: 'read' | 'manage'): RequestHandler => {
    if (routerOptions?.requireComplianceReviewer) {
      return routerOptions.requireComplianceReviewer(action);
    }
    if (routerOptions?.authorizationMiddleware) {
      return routerOptions.authorizationMiddleware.requirePlatformPermission(
        action === 'read' ? 'platform.iam.read' : 'platform.iam.manage',
        {
          resourceType: 'trcn_verification',
          operation: action === 'read' ? 'trcn_review_queue_read' : 'trcn_review_decision'
        }
      );
    }
    return (_req, res) => {
      res.status(503).json({
        success: false,
        code: 'TRCN_REVIEW_AUTH_UNAVAILABLE',
        error: 'Compliance reviewer authorization middleware is not configured.'
      });
    };
  };

  const complianceReadGuard = buildComplianceReviewerGuard('read');
  const complianceManageGuard = buildComplianceReviewerGuard('manage');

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

  router.post('/teachers-suite/auth/register', async (req, res) => {
    try {
      const {
        email,
        fullName,
        password,
        phoneNumber,
        displayName,
        primarySubjects,
        preferredClasses,
        legalAcceptances,
        enforceLegalAcceptance
      } = req.body || {};

      const tsLegalAdapter = routerOptions?.legalRuntime?.teachersSuiteAdapter;
      const submittedLegal =
        legalAcceptances && typeof legalAcceptances === 'object'
          ? (legalAcceptances as RegistrationLegalAcceptanceSubmission)
          : null;

      // Pre-validate mandatory contractual acceptance BEFORE creating account when requested or submitted
      if (tsLegalAdapter && (enforceLegalAcceptance === true || submittedLegal !== null)) {
        const publishedDocs = await tsLegalAdapter.listPublishedDocuments();
        const requiredDocs = publishedDocs.filter(d => d.requiredOnRegistration && !d.isOptionalConsent);
        const acceptedSet = new Set(
          Array.isArray(submittedLegal?.acceptedDocumentIds) ? submittedLegal!.acceptedDocumentIds : []
        );
        const missingRequired = requiredDocs.filter(d => !acceptedSet.has(d.documentId));
        if (missingRequired.length > 0) {
          res.status(400).json({
            success: false,
            code: 'MANDATORY_ACCEPTANCE_REQUIRED',
            error: `Teachers Suite registration requires accepting: ${missingRequired.map(d => d.title).join(', ')}.`,
            missingDocumentIds: missingRequired.map(d => d.documentId)
          });
          return;
        }
      }

      const identity = f0Identity.registerCsuid({ email, fullName, password, phoneNumber });
      const workspace = f0Identity.registerTeacherSuiteWorkspace({
        csuid: identity.csuid,
        displayName,
        primarySubjects,
        preferredClasses
      });

      let recordedLegalEvents: unknown[] = [];
      if (tsLegalAdapter && (enforceLegalAcceptance === true || submittedLegal !== null)) {
        recordedLegalEvents = await tsLegalAdapter.verifyAndRecordRegistrationAcceptances(
          identity.csuid,
          submittedLegal ?? { acceptedDocumentIds: [] },
          {
            ipAddress: req.ip || null,
            userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
            correlationId: (req as unknown as { correlationId?: string }).correlationId ?? null
          }
        );
      }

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
        entitlement: f0Identity.evaluateSubscriptionEntitlement(identity.csuid).entitlement,
        legalAcceptanceEvents: recordedLegalEvents
      });
    } catch (err) {
      if (err instanceof LegalDomainError) {
        res.status(err.httpStatus).json({
          success: false,
          code: err.code,
          error: err.message
        });
        return;
      }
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
  // EMAIL OWNERSHIP VERIFICATION (OTP CHALLENGE)
  // ---------------------------------------------------------------------------

  router.post('/teachers-suite/auth/email-verification/request', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const sessions = f0Identity.listActiveSessions(token);
      const ownerCsuid = sessions[0]?.csuid;
      if (!ownerCsuid) {
        throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Valid authentication session required.', 401);
      }
      const challenge = f0Identity.issueEmailVerificationOtp({ csuid: ownerCsuid });
      res.status(201).json({
        success: true,
        challengeId: challenge.challengeId,
        email: challenge.email,
        expiresAt: challenge.expiresAt,
        deliveryStatus: 'dispatched_out_of_band'
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/auth/email-verification/verify', (req, res) => {
    try {
      const token = extractSessionToken(req);
      const sessions = f0Identity.listActiveSessions(token);
      const ownerCsuid = sessions[0]?.csuid;
      if (!ownerCsuid) {
        throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Valid authentication session required.', 401);
      }
      const identity = f0Identity.verifyEmailWithOtp({
        csuid: ownerCsuid,
        challengeId: String(req.body?.challengeId || ''),
        otpCode: String(req.body?.otpCode || '')
      });
      res.json({ success: true, identity });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // WORKSPACE, SERVER-VERIFIED SUBSCRIPTION ACTIVATION, TRCN & SCHOOL AFFILIATIONS
  // ---------------------------------------------------------------------------

  router.post('/teachers-suite/subscriptions/activate', async (req, res) => {
    try {
      const token = extractSessionToken(req);
      const sessions = f0Identity.listActiveSessions(token);
      const ownerCsuid = sessions[0]?.csuid;
      if (!ownerCsuid) {
        throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Valid authentication session required.', 401);
      }
      // Security Invariant: NEVER trust client-supplied `paymentVerified` or `amountPaidNgn`.
      // All payment truth is resolved strictly server-side through TeacherSuitePaymentVerificationPort.
      const { billingCycle, paymentReference } = req.body || {};
      const workspace = f0Identity.registerTeacherSuiteWorkspace({ csuid: ownerCsuid });
      const { subscription, paymentVerification, idempotentReplay } =
        await f0Identity.verifyAndActivateSubscriptionFromProvider({
          ownerCsuid,
          billingCycle:
            billingCycle === 'academic_session_12_months'
              ? 'academic_session_12_months'
              : 'term_4_months',
          paymentReference: String(paymentReference || '')
        });
      const { entitlement } = f0Identity.evaluateSubscriptionEntitlement(ownerCsuid);
      res.status(idempotentReplay ? 200 : 201).json({
        success: true,
        workspace,
        subscription,
        paymentVerification,
        idempotentReplay,
        entitlement
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/teachers-suite/workspace/me', async (req, res) => {
    try {
      const token = extractSessionToken(req);
      const probes = readTamperProbes(req);
      const ctx = f0Identity.verifyExclusiveOwnerAccess({
        sessionToken: token,
        ...probes,
        requireActiveEntitlement: false,
        allowExpiredReadOnly: true
      });
      // Hydrate latest durable TRCN verification outcome if available
      try {
        const durableTrcn = await trcnVerificationService.getVerificationRecord(ctx.csuid);
        if (durableTrcn) {
          const synced = f0Identity.applyAuthoritativeTrcnResult(durableTrcn);
          ctx.trcnVerification = synced;
        }
      } catch {
        // Non-fatal read hydration: workspace bootstrap must never be blocked by TRCN storage
      }
      res.json({ success: true, data: ctx });
    } catch (err) {
      handleError(res, err);
    }
  });

  const requireAuthenticatedTeacherForTrcn = (req: Request) => {
    const token = extractSessionToken(req);
    const sessions = f0Identity.listActiveSessions(token);
    const ownerCsuid = sessions[0]?.csuid;
    if (!ownerCsuid) {
      throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Valid authentication session required.', 401);
    }
    const probes = readTamperProbes(req);
    if (probes.claimedCsuid && probes.claimedCsuid !== ownerCsuid) {
      throw new F0TeacherAccessError(
        'F0_IDENTIFIER_TAMPERING_DENIED',
        'Client-supplied CSUID does not match authenticated teacher session.',
        403
      );
    }
    const identity = f0Identity.getIdentityByCsuid(ownerCsuid);
    if (!identity) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', 'Teacher identity not found.', 404);
    }
    return identity;
  };

  // Authoritative TRCN submission endpoint (derives CSUID strictly from authenticated teacher session)
  router.post('/teachers-suite/trcn/verify', async (req, res) => {
    try {
      const identity = requireAuthenticatedTeacherForTrcn(req);
      const ownerCsuid = identity.csuid;
      const idempotencyKey =
        (typeof req.headers['idempotency-key'] === 'string' && req.headers['idempotency-key'].trim()) ||
        (typeof req.body?.idempotencyKey === 'string' && req.body.idempotencyKey.trim()) ||
        undefined;

      const record = await trcnVerificationService.submitAndVerifyRegistration({
        csuid: ownerCsuid,
        trcnRegistrationNumber: String(req.body?.trcnRegistrationNumber || ''),
        qualification: String(req.body?.qualification || 'B.Ed'),
        issuingState: typeof req.body?.issuingState === 'string' ? req.body.issuingState : null,
        teacherFullName: identity.fullName,
        idempotencyKey,
        nin: typeof req.body?.nin === 'string' ? req.body.nin : undefined
      });
      const synced = f0Identity.applyAuthoritativeTrcnResult(record);
      res.status(201).json({
        success: true,
        trcn: synced,
        verificationRoute: record.verificationRoute,
        status: record.status
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Authenticated teacher status lookup (reads authoritative durable TRCN status)
  router.get('/teachers-suite/trcn/status', async (req, res) => {
    try {
      const identity = requireAuthenticatedTeacherForTrcn(req);
      const record = await trcnVerificationService.getVerificationRecord(identity.csuid);
      const synced = record ? f0Identity.applyAuthoritativeTrcnResult(record) : null;
      const health = trcnVerificationService.evaluateHealthAndActiveRoute();
      res.json({
        success: true,
        trcn: synced,
        routeHealth: {
          activeRoute: health.activeRoute,
          partnerApiOperational: health.partnerApiOperational,
          publicApiOperational: health.publicApiOperational
        }
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Route A — Authenticated Compliance Reviewer Queue (never accessible to teachers or unauthenticated callers)
  router.get('/teachers-suite/trcn/reviews/pending', complianceReadGuard, async (req, res) => {
    try {
      const rawLimit = Number(req.query?.limit ?? 50);
      const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
      const pendingReviews = await trcnVerificationService.listPendingReviews(limit);
      res.json({
        success: true,
        pendingReviews
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Route A — Authenticated Compliance Reviewer Decision (derives reviewer strictly from req.platformPrincipal)
  router.post(
    '/teachers-suite/trcn/reviews/:csuid/decision',
    complianceManageGuard,
    async (req, res) => {
      try {
        const principal = req.platformPrincipal;
        if (!principal || !principal.actorId) {
          res.status(401).json({
            success: false,
            code: 'TRCN_REVIEWER_UNAUTHENTICATED',
            error: 'Authenticated compliance reviewer identity is required.'
          });
          return;
        }
        const targetCsuid = String(req.params.csuid || '').trim();
        const teacherIdentity = f0Identity.getIdentityByCsuid(targetCsuid);
        const record = await trcnVerificationService.recordInterimManualReviewOutcome({
          csuid: targetCsuid,
          reviewerActorId: principal.actorId,
          reviewerEmail: principal.email,
          teacherEmail: teacherIdentity?.email ?? null,
          reviewerCorrelationId: principal.correlationId,
          outcome: req.body?.outcome,
          registerCheckReference: String(req.body?.registerCheckReference || ''),
          notes: typeof req.body?.notes === 'string' ? req.body.notes : null,
          expectedVersion:
            typeof req.body?.expectedVersion === 'number' ? req.body.expectedVersion : undefined
        });
        if (teacherIdentity) {
          f0Identity.applyAuthoritativeTrcnResult(record);
        }
        res.json({
          success: true,
          trcn: record
        });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  // Route B — Official TRCN Partner Status Webhook (HMAC-SHA256 whsec_ verification + replay/staleness protection)
  router.post('/teachers-suite/trcn/webhooks/status', async (req, res) => {
    try {
      const rawBodyCandidate = (req as Request & { rawBody?: string | Buffer }).rawBody;
      const rawPayload =
        typeof rawBodyCandidate === 'string'
          ? rawBodyCandidate
          : Buffer.isBuffer(rawBodyCandidate)
            ? rawBodyCandidate.toString('utf8')
            : JSON.stringify(req.body || {});
      const eventId =
        (typeof req.headers['x-trcn-event-id'] === 'string' && req.headers['x-trcn-event-id'].trim()) ||
        String(req.body?.eventId || '');
      const eventTimestampIso =
        (typeof req.headers['x-trcn-timestamp'] === 'string' && req.headers['x-trcn-timestamp'].trim()) ||
        String(req.body?.eventTimestampIso || '');
      const webhookSignatureHex =
        (typeof req.headers['x-trcn-signature'] === 'string' && req.headers['x-trcn-signature'].trim()) ||
        String(req.body?.webhookSignatureHex || '');

      const result = await trcnVerificationService.handlePartnerStatusWebhook({
        eventId,
        registrationNumber: String(req.body?.registrationNumber || ''),
        newLicenceStatus: req.body?.newLicenceStatus as TrcnPartnerApiLicenceStatus,
        eventTimestampIso,
        rawPayload,
        webhookSignatureHex,
        licenceExpiresAt:
          typeof req.body?.licenceExpiresAt === 'string' ? req.body.licenceExpiresAt : null
      });
      if (result.record && f0Identity.getIdentityByCsuid(result.record.csuid)) {
        f0Identity.applyAuthoritativeTrcnResult(result.record);
      }
      res.json({
        success: true,
        duplicate: result.duplicate,
        outcomeStatus: result.outcomeStatus,
        trcn: result.record
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Authoritative school-instance discovery (never accepts browser-invented schools)
  router.get('/teachers-suite/schools/discover', async (req, res) => {
    try {
      const token = extractSessionToken(req);
      const sessions = f0Identity.listActiveSessions(token);
      if (!sessions[0]?.csuid) {
        throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Valid authentication session required.', 401);
      }
      const school = await schoolIntegration.discoverAuthoritativeSchoolInstance({
        schoolLookupCode:
          typeof req.query.schoolLookupCode === 'string' ? req.query.schoolLookupCode : null,
        applicationInstanceId:
          typeof req.query.applicationInstanceId === 'string'
            ? req.query.applicationInstanceId
            : null,
        domain: typeof req.query.domain === 'string' ? req.query.domain : null
      });
      res.json({
        success: true,
        school: {
          applicationInstanceId: school.applicationInstanceId,
          schoolName: school.schoolName,
          domain: school.domain,
          status: school.status,
          f0FoundationVerified: school.f0FoundationVerified,
          f18Provisioned: school.f18Provisioned,
          f18Status: school.f18Status
        }
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/affiliations/link', async (req, res) => {
    try {
      const token = extractSessionToken(req);
      // Security Invariant: NEVER trust browser-supplied tenantId, schoolId, schoolName, or roleInSchool.
      // Resolve school exclusively through authoritative school registry + SIRAT authorization bridge.
      const result = await schoolIntegration.verifyAndLinkSchoolAffiliation(token, {
        schoolLookupCode:
          typeof req.body?.schoolLookupCode === 'string' ? req.body.schoolLookupCode : null,
        applicationInstanceId:
          typeof req.body?.applicationInstanceId === 'string'
            ? req.body.applicationInstanceId
            : null,
        domain: typeof req.body?.domain === 'string' ? req.body.domain : null,
        invitationCode:
          typeof req.body?.invitationCode === 'string' ? req.body.invitationCode : null,
        teacherConsented: req.body?.teacherConsented === true
      });
      res.status(201).json({
        success: true,
        affiliation: result.affiliation,
        school: {
          applicationInstanceId: result.school.applicationInstanceId,
          schoolName: result.school.schoolName,
          domain: result.school.domain,
          f18Provisioned: result.school.f18Provisioned,
          f18Status: result.school.f18Status
        }
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/teachers-suite/affiliations/revoke', async (req, res) => {
    try {
      const token = extractSessionToken(req);
      const sessions = f0Identity.listActiveSessions(token);
      const ownerCsuid = sessions[0]?.csuid;
      if (!ownerCsuid) {
        throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Valid authentication session required.', 401);
      }
      const result = await schoolIntegration.revokeSchoolAffiliationIsolated({
        csuid: ownerCsuid,
        tenantId: String(req.body?.tenantId || ''),
        schoolId: String(req.body?.schoolId || ''),
        applicationInstanceId: String(req.body?.applicationInstanceId || ''),
        reason: String(req.body?.reason || 'Revoked by teacher'),
        sessionTokenForWithdrawal: token
      });
      res.json({ success: true, ...result });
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

  router.post('/teachers-suite/f18/publications', async (req, res) => {
    try {
      const token = extractSessionToken(req);
      const receipt = await schoolIntegration.publishF18ToProvisionedSchool(token, {
        lectureNoteId: String(req.body?.lectureNoteId || ''),
        applicationInstanceId: String(req.body?.applicationInstanceId || ''),
        academicSession: String(req.body?.academicSession || ''),
        term: String(req.body?.term || ''),
        classGrade: typeof req.body?.classGrade === 'string' ? req.body.classGrade : undefined,
        classId: typeof req.body?.classId === 'string' ? req.body.classId : null,
        subjectId: typeof req.body?.subjectId === 'string' ? req.body.subjectId : null,
        authorizedRecipientScope: req.body?.authorizedRecipientScope,
        authorizedStudentIds: Array.isArray(req.body?.authorizedStudentIds)
          ? req.body.authorizedStudentIds
          : undefined,
        expiresAt: typeof req.body?.expiresAt === 'string' ? req.body.expiresAt : null
      });
      res.status(201).json({ success: true, ...receipt });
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

  // Student-facing Curriculum Flow F18 Library endpoints
  // Security Invariant: NEVER accept raw unauthenticated query params or headers (studentId/tenantId/schoolId).
  // Strictly requires a cryptographically verified school-mediated Bearer token via TeacherSchoolInstanceIntegrationService.
  router.get('/f18/student/library', async (req, res) => {
    try {
      const auth = req.headers.authorization;
      const bearerToken =
        typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')
          ? auth.slice(7).trim()
          : '';
      const publications = await schoolIntegration.listAuthorizedStudentLibrary(bearerToken);
      res.json({ success: true, publications });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/f18/student/publications/:publicationId', async (req, res) => {
    try {
      const auth = req.headers.authorization;
      const bearerToken =
        typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')
          ? auth.slice(7).trim()
          : '';
      const publication = await schoolIntegration.getAuthorizedStudentPublication(
        bearerToken,
        req.params.publicationId
      );
      res.json({ success: true, publication });
    } catch (err) {
      handleError(res, err);
    }
  });

  // F21 Teacher & Staff Self-Service Payslips (Strictly Owner-Scoped via CSUID & Active School Affiliation)
  // Security Invariant: Teacher Suite NEVER becomes a payroll administration system.
  // Authenticated teacher may ONLY read their own payslips & salary history across active affiliated schools.
  router.get('/teachers-suite/payroll/me/payslips', async (req, res) => {
    try {
      const owner = requireAuthenticatedTeacherForTrcn(req);
      const requestedTargetEmployeeId =
        typeof req.query.employeeId === 'string' ? req.query.employeeId : null;
      const requestedSchoolId =
        typeof req.query.schoolId === 'string' ? req.query.schoolId : null;

      const affiliations = f0Identity.listSchoolAffiliations(owner.csuid);
      const activeAffiliations = affiliations.filter(a => a.status === 'active');

      if (
        requestedSchoolId &&
        !activeAffiliations.some(
          a =>
            a.schoolId === requestedSchoolId ||
            a.applicationInstanceId === requestedSchoolId ||
            a.tenantId === requestedSchoolId
        )
      ) {
        res.status(403).json({
          success: false,
          code: 'SCHOOL_AFFILIATION_REQUIRED',
          error: 'No verified active employment affiliation found for the requested school.'
        });
        return;
      }

      const payrollSvc = runtime.staffPayrollService ?? null;
      if (!payrollSvc) {
        res.json({
          success: true,
          ownerCsuid: owner.csuid,
          affiliationsCount: activeAffiliations.length,
          payslips: [],
          salaryHistory: [],
          allowances: [],
          notice: 'No school payroll service is currently attached to this Teacher Suite instance.'
        });
        return;
      }

      const allPayslips: unknown[] = [];
      const allSalaryHistory: unknown[] = [];
      const allAllowances: unknown[] = [];

      for (const aff of activeAffiliations) {
        const targetSchoolId = aff.schoolId || aff.applicationInstanceId;
        if (
          requestedSchoolId &&
          targetSchoolId !== requestedSchoolId &&
          aff.applicationInstanceId !== requestedSchoolId &&
          aff.tenantId !== requestedSchoolId
        ) {
          continue;
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const tenantPrincipal = createVerifiedTenantPrincipal({
          valid: true,
          context: {
            tenantId: aff.tenantId,
            appId: 'app_curriculum_flow',
            schoolName: aff.schoolName,
            subscriptionTier: 'standard',
            status: 'ACTIVE',
            databaseName: 'school_tenant_db',
            storageNamespace: `tenants/${aff.tenantId}`,
            issuer: 'teachers-suite-f0-session-verified',
            audience: 'school_payroll_self_service',
            role: 'teacher',
            issuedAt: nowSec,
            expiresAt: nowSec + 120,
            tokenSignature: 'session-verified',
            permissions: [PERMISSIONS.payrollSelfRead],
            userId: owner.csuid,
            applicationInstanceId: aff.applicationInstanceId
          }
        });
        const selfActor = createAuthorizedPrincipal({
          tenant: tenantPrincipal,
          userId: owner.csuid,
          sessionId: `ts-self-${owner.csuid}`,
          grants: [
            {
              roleCode: 'teacher',
              permissions: [PERMISSIONS.payrollSelfRead],
              scopes: []
            }
          ]
        });
        const result = await payrollSvc.getMyPayslipsAndCompensation(
          tenantPrincipal,
          selfActor,
          {
            schoolId: targetSchoolId,
            csuid: owner.csuid,
            requestedTargetEmployeeId
          }
        );
        for (const ps of result.payslips) {
          allPayslips.push({ ...ps, schoolName: aff.schoolName });
        }
        allSalaryHistory.push(...result.salaryHistory);
        allAllowances.push(...result.allowances);
      }

      res.json({
        success: true,
        ownerCsuid: owner.csuid,
        affiliationsCount: activeAffiliations.length,
        payslips: allPayslips,
        salaryHistory: allSalaryHistory,
        allowances: allAllowances
      });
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
