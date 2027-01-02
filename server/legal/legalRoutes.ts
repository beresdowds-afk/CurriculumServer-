/**
 * F0-LDPCM Domain-Aware Express Router (`/api/v1/legal/*`)
 *
 * Exposes strictly domain-separated APIs for:
 *  - Domain A: `/api/v1/legal/platform/*`
 *  - Domain B: `/api/v1/legal/schools/*`
 *  - Domain C: `/api/v1/legal/teachers-suite/*`
 *  - Shared Read-Only Metadata: `/api/v1/legal/jurisdictions`
 *
 * Security Invariants:
 *  - Server derives CSUID, tenantId, schoolId, and role exclusively from verified
 *    session/token context — never trusts client-supplied csuid, role, or tenantId.
 *  - Public school auth-page document discovery validates school identity via a
 *    verified server school-instance registry resolver.
 *  - Private endpoints set `Cache-Control: no-store, private`.
 *  - Unapproved/draft documents are never returned to ordinary end users.
 */

import { Router, type Request, type RequestHandler, type Response } from 'express';
import type {
  DocumentChangeImpactLevel,
  GuardianConsentAuthorityProof,
  LegalAcceptanceEventType,
  LegalAudienceRole,
  LegalDocumentType,
  SchoolLegalCustomizationInput
} from '../../packages/shared-types/src/legalPrivacyConsent';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import type { DatabasePool } from '../db/postgres';
import { withTenantTransaction, createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { F0TeacherIdentityService } from '../teachersSuite/f0TeacherIdentityService';
import {
  LegalDomainError,
  sharedLegalEngine,
  type GuardianAuthorityVerifierPort,
  type LegalGovernanceActor,
  type UnifiedLegalPrivacyRuntime
} from './legalDomainAdapters';
import { LegalRepositoryError } from './legalRepository';

export interface VerifiedSchoolPublicLookup {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolName: string;
  readonly applicationInstanceId: string;
}

export interface LegalRouterDependencies {
  readonly legalRuntime: UnifiedLegalPrivacyRuntime;
  readonly authorizationMiddleware?: Pick<
    AuthorizationMiddleware,
    'activeMembership' | 'platformAdministrator'
  >;
  readonly f0TeacherIdentity?: Pick<F0TeacherIdentityService, 'verifyExclusiveOwnerAccess'>;
  readonly resolveVerifiedPublicSchool?: (input: {
    host?: string;
    schoolSlug?: string;
    schoolId?: string;
  }) => Promise<VerifiedSchoolPublicLookup | null>;
}

const SCHOOL_ROLE_MAP: Readonly<Record<string, LegalAudienceRole>> = {
  proprietor: 'proprietor',
  owner: 'proprietor',
  school_owner: 'proprietor',
  principal: 'principal',
  school_admin: 'school_admin',
  admin: 'school_admin',
  ict_admin: 'school_admin',
  bursar: 'non_teaching_staff',
  school_bursar: 'non_teaching_staff',
  teacher: 'teacher',
  educator: 'teacher',
  non_teaching_staff: 'non_teaching_staff',
  staff: 'non_teaching_staff',
  student: 'student',
  learner: 'student',
  parent: 'parent',
  guardian: 'parent',
  hr: 'hr_recruitment',
  hr_recruitment: 'hr_recruitment'
};

const SCHOOL_ADMIN_ROLES = new Set<LegalAudienceRole>(['proprietor', 'principal', 'school_admin']);

export function mapSchoolLocalRoleToLegalRole(rawRole: string | undefined | null): LegalAudienceRole {
  const key = (rawRole || '').trim().toLowerCase();
  return SCHOOL_ROLE_MAP[key] ?? 'school_other';
}

/**
 * PostgreSQL Guardian Authority Verifier integrating with the existing
 * Parent-Ward Security Hub (`production.guardian_identity_bindings` &
 * `production.guardian_ward_permissions` from Migration 046).
 */
export class PostgresGuardianAuthorityVerifier implements GuardianAuthorityVerifierPort {
  constructor(private readonly pool: DatabasePool) {}

  async verifyGuardianConsentAuthority(input: {
    tenantId: string;
    schoolId: string;
    guardianCsuid: string;
    subjectStudentId: string;
  }): Promise<GuardianConsentAuthorityProof | null> {
    const principal = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId: input.tenantId,
        userId: input.guardianCsuid,
        role: 'parent',
        permissions: []
      } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
    });
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<{
        binding_id: string;
        verification_method: GuardianConsentAuthorityProof['verificationMethod'];
        can_manage_consent: boolean;
      }>(
        `SELECT b.id AS binding_id,
                b.verification_method,
                COALESCE(p.can_manage_consent, false) AS can_manage_consent
         FROM production.guardian_identity_bindings b
         JOIN production.guardian_ward_permissions p
           ON p.tenant_id = b.tenant_id
          AND p.guardian_id = b.guardian_id
         WHERE b.tenant_id = $1
           AND b.school_id = $2
           AND b.user_id::text = $3
           AND p.student_id::text = $4
           AND b.verification_status = 'verified'
           AND b.revoked_at IS NULL
         LIMIT 1`,
        [input.tenantId, input.schoolId, input.guardianCsuid, input.subjectStudentId]
      );
      if (res.rows.length === 0) return null;
      const row = res.rows[0];
      return {
        guardianCsuid: input.guardianCsuid,
        subjectStudentId: input.subjectStudentId,
        subjectAgeYears: null,
        relationshipType: 'legal_guardian',
        verificationBindingId: row.binding_id,
        verificationMethod: row.verification_method,
        canManageConsent: Boolean(row.can_manage_consent)
      };
    });
  }
}

function extractTeacherToken(req: Request): string {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader === 'string') {
    const match = cookieHeader
      .split(';')
      .map(s => s.trim())
      .find(s => s.startsWith('cs_f0_ts_session='));
    if (match) {
      try {
        return decodeURIComponent(match.slice('cs_f0_ts_session='.length));
      } catch {
        return '';
      }
    }
  }
  return '';
}

function handleLegalError(res: Response, err: unknown): void {
  if (err instanceof LegalDomainError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {})
    });
    return;
  }
  if (err instanceof LegalRepositoryError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message
    });
    return;
  }
  const errObj = err as { httpStatus?: number; code?: string; message?: string };
  if (typeof errObj?.httpStatus === 'number' && errObj.httpStatus >= 400 && errObj.httpStatus < 500) {
    res.status(errObj.httpStatus).json({
      success: false,
      code: errObj.code || 'LEGAL_ACCESS_DENIED',
      error: errObj.message || 'Access denied.'
    });
    return;
  }
  res.status(500).json({
    success: false,
    code: 'LEGAL_INTERNAL_ERROR',
    error: err instanceof Error ? err.message : 'Unexpected legal service error.'
  });
}

function sendPdf(res: Response, filename: string, buffer: Buffer): void {
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.status(200).send(buffer);
}

export function createUnifiedLegalRouter(deps: LegalRouterDependencies): Router {
  const router = Router();
  const { legalRuntime, authorizationMiddleware, f0TeacherIdentity, resolveVerifiedPublicSchool } = deps;

  const requirePlatformAdmin: RequestHandler = authorizationMiddleware
    ? authorizationMiddleware.platformAdministrator
    : (_req, res) => {
        res.status(503).json({
          success: false,
          code: 'PLATFORM_AUTH_UNAVAILABLE',
          error: 'Platform administrator authorization middleware is not configured.'
        });
      };

  const requireSchoolMembership: RequestHandler = authorizationMiddleware
    ? authorizationMiddleware.activeMembership
    : (_req, res) => {
        res.status(503).json({
          success: false,
          code: 'SCHOOL_AUTH_UNAVAILABLE',
          error: 'School membership authorization middleware is not configured.'
        });
      };

  const extractVerifiedSchoolContext = (req: Request) => {
    const authPrincipal = (req as unknown as {
      authorizedPrincipal?: {
        tenantId?: string;
        schoolId?: string;
        userId?: string;
        csuid?: string;
        role?: string;
        email?: string;
      };
      tenantContext?: {
        tenantId?: string;
        schoolId?: string;
        userId?: string;
        role?: string;
        email?: string;
      };
    });
    const p = authPrincipal.authorizedPrincipal ?? authPrincipal.tenantContext;
    if (!p?.tenantId || !p?.userId) {
      throw new LegalDomainError('FORBIDDEN', 'Verified school tenant membership context is required.', 403);
    }
    const legalRole = mapSchoolLocalRoleToLegalRole(p.role);
    const verifiedSchoolId = p.schoolId || p.tenantId;
    const requestedSchoolId = typeof req.params?.schoolId === 'string' ? req.params.schoolId.trim() : '';
    if (requestedSchoolId && requestedSchoolId !== verifiedSchoolId && requestedSchoolId !== p.tenantId) {
      throw new LegalDomainError(
        'CROSS_TENANT_ACCESS_DENIED',
        'Cross-school legal access is strictly prohibited.',
        403
      );
    }
    return {
      tenantId: p.tenantId,
      schoolId: verifiedSchoolId,
      userId: p.userId,
      csuid: (authPrincipal.authorizedPrincipal?.csuid || p.userId) as string,
      role: legalRole,
      isSchoolLegalAdmin: SCHOOL_ADMIN_ROLES.has(legalRole)
    };
  };

  const extractVerifiedPlatformAdminActor = (req: Request): LegalGovernanceActor => {
    const platformPrincipal = (req as unknown as {
      platformPrincipal?: { actorId: string; actorRole: string; email?: string };
      tenantContext?: { userId?: string; role?: string; email?: string };
    });
    const actorId =
      platformPrincipal.platformPrincipal?.actorId ||
      platformPrincipal.tenantContext?.email ||
      platformPrincipal.tenantContext?.userId ||
      'platform_admin';
    return {
      actorId,
      actorCsuid: actorId,
      actorRole: platformPrincipal.platformPrincipal?.actorRole || 'platform_admin',
      isPlatformLegalAdmin: true
    };
  };

  const verifyTeachersSuiteOwner = (req: Request) => {
    if (!f0TeacherIdentity) {
      throw new LegalDomainError('FORBIDDEN', 'Teachers Suite F0 identity verifier is not configured.', 503);
    }
    const token = extractTeacherToken(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const claimedCsuid =
      (typeof req.query?.csuid === 'string' && req.query.csuid) ||
      (typeof body.csuid === 'string' && body.csuid) ||
      null;
    const verified = f0TeacherIdentity.verifyExclusiveOwnerAccess({
      sessionToken: token,
      claimedCsuid,
      requireActiveEntitlement: false,
      allowAuthenticatedOwnerWithoutSubscription: true
    });
    return {
      ownerCsuid: verified.csuid,
      sessionId: verified.session.sessionId
    };
  };

  // Security headers on all legal endpoints
  router.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  // ---------------------------------------------------------------------------
  // SHARED JURISDICTION METADATA
  // ---------------------------------------------------------------------------

  router.get('/jurisdictions', (_req, res) => {
    res.json({
      success: true,
      jurisdictions: legalRuntime.jurisdictionRegistry.listProfiles()
    });
  });

  // ---------------------------------------------------------------------------
  // DOMAIN A — CURRICULUM SERVER PLATFORM LEGAL APIs
  // ---------------------------------------------------------------------------

  router.get('/platform/documents', async (req, res) => {
    try {
      const authPageOnly = req.query.authPageOnly === 'true';
      const role = typeof req.query.role === 'string' ? (req.query.role as LegalAudienceRole) : undefined;
      const jurisdictionCode =
        typeof req.query.jurisdictionCode === 'string' ? req.query.jurisdictionCode : undefined;
      const documents = await legalRuntime.platformAdapter.listPublishedDocuments({
        authPageOnly,
        role,
        jurisdictionCode
      });
      res.json({ success: true, domain: 'platform', documents });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.get('/platform/documents/:documentId', async (req, res) => {
    try {
      const document = await legalRuntime.platformAdapter.getPublishedDocument(req.params.documentId);
      res.json({ success: true, domain: 'platform', document });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.get('/platform/documents/:documentId/pdf', async (req, res) => {
    try {
      const document = await legalRuntime.platformAdapter.getPublishedDocument(req.params.documentId);
      const pdf = sharedLegalEngine.renderPdf(document);
      sendPdf(res, `${document.documentType}_v${document.versionNumber}.pdf`, pdf);
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.get('/platform/admin/documents', requirePlatformAdmin, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const actor = extractVerifiedPlatformAdminActor(req);
      const documents = await legalRuntime.platformAdapter.listAllDocumentsForAdmin(actor);
      res.json({ success: true, domain: 'platform', documents });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/platform/documents/:documentId/review', requirePlatformAdmin, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const actor = extractVerifiedPlatformAdminActor(req);
      const { approve, reviewNotes } = (req.body || {}) as { approve?: boolean; reviewNotes?: string };
      const document = await legalRuntime.platformAdapter.reviewAndApproveDocument(
        req.params.documentId,
        actor,
        { approve: Boolean(approve), reviewNotes: String(reviewNotes || 'Reviewed by platform legal governance.') }
      );
      res.json({ success: true, domain: 'platform', document });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/platform/documents/:documentId/publish', requirePlatformAdmin, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const actor = extractVerifiedPlatformAdminActor(req);
      const document = await legalRuntime.platformAdapter.publishDocument(req.params.documentId, actor);
      res.json({ success: true, domain: 'platform', document });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/platform/maintenance/rollout', requirePlatformAdmin, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const actor = extractVerifiedPlatformAdminActor(req);
      const body = (req.body || {}) as {
        documentType: LegalDocumentType;
        jurisdictionCode?: string;
        changeImpactLevel: DocumentChangeImpactLevel;
        changeSummary: string;
        updatedClauseNote?: string;
      };
      const result = await legalRuntime.platformAdapter.createControlledRevisionRollout(actor, {
        documentType: body.documentType,
        jurisdictionCode: body.jurisdictionCode || 'NG',
        changeImpactLevel: body.changeImpactLevel,
        changeSummary: body.changeSummary,
        updatedClauseNote: body.updatedClauseNote
      });
      res.status(201).json({ success: true, domain: 'platform', ...result });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/platform/consents', requirePlatformAdmin, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const actor = extractVerifiedPlatformAdminActor(req);
      const body = (req.body || {}) as {
        documentId: string;
        eventType: LegalAcceptanceEventType;
        collectionMethod?: 'portal_legal_center' | 'auth_gate' | 'institutional_onboarding' | 'reacceptance_prompt';
        representativeAuthorityRef?: string;
      };
      const event = await legalRuntime.platformAdapter.recordAcceptance(
        { csuid: actor.actorId, userId: actor.actorId, role: 'platform_admin' },
        {
          documentId: body.documentId,
          eventType: body.eventType,
          collectionMethod: body.collectionMethod ?? 'portal_legal_center',
          representativeAuthorityRef: body.representativeAuthorityRef,
          ipAddress: req.ip || null,
          userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
          correlationId: req.correlationId || null
        }
      );
      res.status(201).json({ success: true, domain: 'platform', event });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.get('/platform/consents/me', requirePlatformAdmin, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const actor = extractVerifiedPlatformAdminActor(req);
      const [history, pendingReacceptances] = await Promise.all([
        legalRuntime.platformAdapter.getMyConsentHistory(actor.actorId),
        legalRuntime.platformAdapter.getMyPendingReacceptances(actor.actorId, 'platform_admin')
      ]);
      res.json({ success: true, domain: 'platform', history, pendingReacceptances });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // DOMAIN B — PROVISIONED SCHOOL INSTANCE LEGAL APIs
  // ---------------------------------------------------------------------------

  /**
   * Public school-instance auth-page document discovery.
   * Resolves the school STRICTLY via server-verified school lookup (host/slug/schoolId);
   * NEVER accepts an unverified client tenantId.
   */
  router.get('/schools/public-documents', async (req, res) => {
    try {
      const schoolSlug = typeof req.query.schoolSlug === 'string' ? req.query.schoolSlug.trim() : undefined;
      const schoolId = typeof req.query.schoolId === 'string' ? req.query.schoolId.trim() : undefined;
      const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;

      if (!resolveVerifiedPublicSchool) {
        res.status(404).json({
          success: false,
          code: 'SCHOOL_CONTEXT_UNRESOLVED',
          error: 'Verified school instance could not be resolved for this authentication request.'
        });
        return;
      }

      const verifiedSchool = await resolveVerifiedPublicSchool({ host, schoolSlug, schoolId });
      if (!verifiedSchool) {
        res.status(404).json({
          success: false,
          code: 'SCHOOL_CONTEXT_NOT_FOUND',
          error: 'No verified school instance matches this domain or school identifier.'
        });
        return;
      }

      const authPageOnly = req.query.authPageOnly !== 'false';
      const documents = await legalRuntime.schoolAdapter.listPublishedDocumentsForRole(
        { tenantId: verifiedSchool.tenantId, schoolId: verifiedSchool.schoolId },
        { authPageOnly }
      );
      res.json({
        success: true,
        domain: 'school_instance',
        school: {
          schoolId: verifiedSchool.schoolId,
          schoolName: verifiedSchool.schoolName,
          applicationInstanceId: verifiedSchool.applicationInstanceId
        },
        documents
      });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.get('/schools/:schoolId/documents', requireSchoolMembership, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const ctx = extractVerifiedSchoolContext(req);
      const includeDrafts = req.query.includeDrafts === 'true';
      const scope = { tenantId: ctx.tenantId, schoolId: ctx.schoolId };

      if (includeDrafts) {
        const documents = await legalRuntime.schoolAdapter.listAllSchoolDocumentsForAdmin(scope, {
          actorId: ctx.userId,
          actorCsuid: ctx.csuid,
          actorRole: ctx.role,
          isSchoolLegalAdmin: ctx.isSchoolLegalAdmin
        });
        res.json({ success: true, domain: 'school_instance', role: ctx.role, documents });
        return;
      }

      const documents = await legalRuntime.schoolAdapter.listPublishedDocumentsForRole(scope, {
        role: ctx.role
      });
      res.json({ success: true, domain: 'school_instance', role: ctx.role, documents });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.get('/schools/:schoolId/documents/:documentId', requireSchoolMembership, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const ctx = extractVerifiedSchoolContext(req);
      const document = await legalRuntime.schoolAdapter.getPublishedDocument(
        { tenantId: ctx.tenantId, schoolId: ctx.schoolId },
        req.params.documentId,
        ctx.role
      );
      res.json({ success: true, domain: 'school_instance', document });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.get('/schools/:schoolId/documents/:documentId/pdf', requireSchoolMembership, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const ctx = extractVerifiedSchoolContext(req);
      const document = await legalRuntime.schoolAdapter.getPublishedDocument(
        { tenantId: ctx.tenantId, schoolId: ctx.schoolId },
        req.params.documentId,
        ctx.role
      );
      const pdf = sharedLegalEngine.renderPdf(document);
      sendPdf(res, `${ctx.schoolId}_${document.documentType}_v${document.versionNumber}.pdf`, pdf);
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/schools/:schoolId/package/generate', requireSchoolMembership, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const ctx = extractVerifiedSchoolContext(req);
      if (!ctx.isSchoolLegalAdmin) {
        throw new LegalDomainError('FORBIDDEN', 'School leadership permissions required to generate school legal documents.', 403);
      }
      const body = (req.body || {}) as Partial<SchoolLegalCustomizationInput>;
      const result = await legalRuntime.schoolAdapter.generateSchoolProvisioningPackage(
        {
          ...body,
          tenantId: ctx.tenantId,
          schoolId: ctx.schoolId,
          applicationInstanceId: body.applicationInstanceId || ctx.schoolId,
          registeredSchoolName: body.registeredSchoolName || 'Provisioned School',
          country: body.country || 'Nigeria'
        },
        {
          actorId: ctx.userId,
          actorCsuid: ctx.csuid,
          actorRole: ctx.role,
          isSchoolLegalAdmin: true
        }
      );
      res.status(201).json({ success: true, domain: 'school_instance', ...result });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/schools/:schoolId/documents/:documentId/review', requireSchoolMembership, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const ctx = extractVerifiedSchoolContext(req);
      const { approve, reviewNotes } = (req.body || {}) as { approve?: boolean; reviewNotes?: string };
      const document = await legalRuntime.schoolAdapter.reviewAndApproveSchoolDocument(
        { tenantId: ctx.tenantId, schoolId: ctx.schoolId },
        req.params.documentId,
        {
          actorId: ctx.userId,
          actorCsuid: ctx.csuid,
          actorRole: ctx.role,
          isSchoolLegalAdmin: ctx.isSchoolLegalAdmin
        },
        { approve: Boolean(approve), reviewNotes: String(reviewNotes || 'Reviewed by school governance.') }
      );
      res.json({ success: true, domain: 'school_instance', document });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/schools/:schoolId/documents/:documentId/publish', requireSchoolMembership, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const ctx = extractVerifiedSchoolContext(req);
      const document = await legalRuntime.schoolAdapter.publishSchoolDocument(
        { tenantId: ctx.tenantId, schoolId: ctx.schoolId },
        req.params.documentId,
        {
          actorId: ctx.userId,
          actorCsuid: ctx.csuid,
          actorRole: ctx.role,
          isSchoolLegalAdmin: ctx.isSchoolLegalAdmin
        }
      );
      res.json({ success: true, domain: 'school_instance', document });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/schools/:schoolId/package/approve-publish-ready', requireSchoolMembership, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const ctx = extractVerifiedSchoolContext(req);
      const { reviewNotes } = (req.body || {}) as { reviewNotes?: string };
      const result = await legalRuntime.schoolAdapter.approveAndPublishReadySchoolDocuments(
        { tenantId: ctx.tenantId, schoolId: ctx.schoolId },
        {
          actorId: ctx.userId,
          actorCsuid: ctx.csuid,
          actorRole: ctx.role,
          isSchoolLegalAdmin: ctx.isSchoolLegalAdmin
        },
        String(reviewNotes || 'Approved for publication by authorised school leadership.')
      );
      res.json({ success: true, domain: 'school_instance', ...result });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.get('/schools/:schoolId/compliance-status', requireSchoolMembership, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const ctx = extractVerifiedSchoolContext(req);
      const status = await legalRuntime.schoolAdapter.getSchoolComplianceStatus(
        { tenantId: ctx.tenantId, schoolId: ctx.schoolId },
        {
          actorId: ctx.userId,
          actorCsuid: ctx.csuid,
          actorRole: ctx.role,
          isSchoolLegalAdmin: ctx.isSchoolLegalAdmin
        }
      );
      res.json({ success: true, domain: 'school_instance', ...status });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.get('/schools/:schoolId/consents/me', requireSchoolMembership, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const ctx = extractVerifiedSchoolContext(req);
      const overview = await legalRuntime.schoolAdapter.getUserSchoolConsentOverview(
        { tenantId: ctx.tenantId, schoolId: ctx.schoolId },
        { csuid: ctx.csuid, role: ctx.role }
      );
      res.json({ success: true, domain: 'school_instance', role: ctx.role, ...overview });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/schools/:schoolId/consents', requireSchoolMembership, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const ctx = extractVerifiedSchoolContext(req);
      const body = (req.body || {}) as {
        documentId: string;
        eventType: LegalAcceptanceEventType;
        collectionMethod?: 'portal_legal_center' | 'auth_gate' | 'guardian_portal' | 'reacceptance_prompt';
        subjectStudentId?: string;
        subjectAgeYears?: number;
        withdrawalReason?: string;
      };
      const event = await legalRuntime.schoolAdapter.recordSchoolConsentOrAcceptance(
        { tenantId: ctx.tenantId, schoolId: ctx.schoolId },
        { csuid: ctx.csuid, userId: ctx.userId, role: ctx.role },
        {
          documentId: body.documentId,
          eventType: body.eventType,
          collectionMethod: body.collectionMethod ?? 'portal_legal_center',
          subjectStudentId: body.subjectStudentId ?? null,
          subjectAgeYears: typeof body.subjectAgeYears === 'number' ? body.subjectAgeYears : null,
          withdrawalReason: body.withdrawalReason ?? null,
          ipAddress: req.ip || null,
          userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
          correlationId: req.correlationId || null
        }
      );
      res.status(201).json({ success: true, domain: 'school_instance', event });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/schools/:schoolId/consents/withdraw', requireSchoolMembership, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const ctx = extractVerifiedSchoolContext(req);
      const body = (req.body || {}) as {
        documentId: string;
        subjectStudentId?: string;
        withdrawalReason?: string;
      };
      const event = await legalRuntime.schoolAdapter.recordSchoolConsentOrAcceptance(
        { tenantId: ctx.tenantId, schoolId: ctx.schoolId },
        { csuid: ctx.csuid, userId: ctx.userId, role: ctx.role },
        {
          documentId: body.documentId,
          eventType: 'consent_withdrawal',
          collectionMethod: body.subjectStudentId ? 'guardian_portal' : 'portal_legal_center',
          subjectStudentId: body.subjectStudentId ?? null,
          withdrawalReason: body.withdrawalReason ?? 'User withdrew optional consent.',
          ipAddress: req.ip || null,
          userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
          correlationId: req.correlationId || null
        }
      );
      res.status(201).json({ success: true, domain: 'school_instance', event });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // DOMAIN C — INDEPENDENT TEACHERS SUITE LEGAL APIs (STRICT OWNER ISOLATION)
  // ---------------------------------------------------------------------------

  router.get('/teachers-suite/documents', async (req, res) => {
    try {
      const authPageOnly = req.query.authPageOnly === 'true';
      const documents = await legalRuntime.teachersSuiteAdapter.listPublishedDocuments({ authPageOnly });
      res.json({ success: true, domain: 'teachers_suite', documents });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.get('/teachers-suite/documents/:documentId', async (req, res) => {
    try {
      const document = await legalRuntime.teachersSuiteAdapter.getPublishedDocument(req.params.documentId);
      res.json({ success: true, domain: 'teachers_suite', document });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.get('/teachers-suite/documents/:documentId/pdf', async (req, res) => {
    try {
      const document = await legalRuntime.teachersSuiteAdapter.getPublishedDocument(req.params.documentId);
      const pdf = sharedLegalEngine.renderPdf(document);
      sendPdf(res, `teachers_suite_${document.documentType}_v${document.versionNumber}.pdf`, pdf);
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.get('/teachers-suite/overview/me', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const verified = verifyTeachersSuiteOwner(req);
      const claimedCsuid = typeof req.query.csuid === 'string' ? req.query.csuid : null;
      const overview = await legalRuntime.teachersSuiteAdapter.getEducatorLegalOverview(
        verified.ownerCsuid,
        claimedCsuid
      );
      res.json({ success: true, domain: 'teachers_suite', csuid: verified.ownerCsuid, ...overview });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/teachers-suite/consents', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const verified = verifyTeachersSuiteOwner(req);
      const body = (req.body || {}) as {
        documentId: string;
        eventType: LegalAcceptanceEventType;
        collectionMethod?: 'portal_legal_center' | 'registration_form' | 'reacceptance_prompt';
        subjectCsuid?: string;
        withdrawalReason?: string;
      };
      const event = await legalRuntime.teachersSuiteAdapter.recordEducatorConsentOrAcceptance(
        verified.ownerCsuid,
        {
          documentId: body.documentId,
          eventType: body.eventType,
          collectionMethod: body.collectionMethod ?? 'portal_legal_center',
          subjectCsuid: body.subjectCsuid ?? null,
          withdrawalReason: body.withdrawalReason ?? null,
          ipAddress: req.ip || null,
          userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
          correlationId: req.correlationId || null,
          sessionId: verified.sessionId
        }
      );
      res.status(201).json({ success: true, domain: 'teachers_suite', event });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/teachers-suite/consents/withdraw', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const verified = verifyTeachersSuiteOwner(req);
      const body = (req.body || {}) as {
        documentId: string;
        withdrawalReason?: string;
      };
      const event = await legalRuntime.teachersSuiteAdapter.recordEducatorConsentOrAcceptance(
        verified.ownerCsuid,
        {
          documentId: body.documentId,
          eventType: 'consent_withdrawal',
          collectionMethod: 'portal_legal_center',
          withdrawalReason: body.withdrawalReason ?? 'Educator withdrew optional consent.',
          ipAddress: req.ip || null,
          userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
          correlationId: req.correlationId || null,
          sessionId: verified.sessionId
        }
      );
      res.status(201).json({ success: true, domain: 'teachers_suite', event });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/teachers-suite/documents/revise', requirePlatformAdmin, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const actor = extractVerifiedPlatformAdminActor(req);
      const body = (req.body || {}) as {
        documentType: LegalDocumentType;
        jurisdictionCode?: string;
        changeImpactLevel: DocumentChangeImpactLevel;
        changeSummary: string;
        updatedClauseNote: string;
      };
      const document = await legalRuntime.teachersSuiteAdapter.createRevisionVersion(actor, body);
      res.status(201).json({ success: true, domain: 'teachers_suite', document });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  router.post('/teachers-suite/documents/:documentId/approve-publish', requirePlatformAdmin, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const actor = extractVerifiedPlatformAdminActor(req);
      const { reviewNotes } = (req.body || {}) as { reviewNotes?: string };
      const document = await legalRuntime.teachersSuiteAdapter.approveAndPublishDocument(
        req.params.documentId,
        actor,
        String(reviewNotes || 'Approved for Teachers Suite publication.')
      );
      res.json({ success: true, domain: 'teachers_suite', document });
    } catch (err) {
      handleLegalError(res, err);
    }
  });

  return router;
}
