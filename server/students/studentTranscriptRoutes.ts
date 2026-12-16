import express, { type Request, type Response, type Router } from 'express';
import type { DatabasePool } from '../db/postgres';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import {
  StudentTranscriptError,
  StudentTranscriptService
} from './studentTranscriptService';

export interface CreateStudentTranscriptRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'activeMembership'>;
  resolveSchoolId: (req: Request, res: Response) => Promise<string | null | undefined>;
}

function sendTranscriptError(req: Request, res: Response, err: unknown): void {
  if (err instanceof StudentTranscriptError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      correlationId: req.correlationId
    });
    return;
  }
  res.status(500).json({
    success: false,
    code: 'STUDENT_TRANSCRIPT_INTERNAL_ERROR',
    error: err instanceof Error ? err.message : 'Student transcript service error.',
    correlationId: req.correlationId
  });
}

export function createStudentTranscriptRouter(
  options: CreateStudentTranscriptRouterOptions
): Router {
  const router = express.Router();

  const requirePool = (res: Response): DatabasePool | null => {
    const pool = options.getPool();
    if (!pool) {
      res.status(503).json({
        success: false,
        code: 'DATABASE_UNAVAILABLE',
        error: 'PostgreSQL is required for student transcripts.'
      });
      return null;
    }
    return pool;
  };

  // Explicit exclusion: interschool student transfers are permanently unsupported
  router.all('/schools/me/students/transfers*', (_req: Request, res: Response) => {
    res.status(410).json({
      success: false,
      code: 'INTERSCHOOL_TRANSFER_NOT_SUPPORTED',
      error:
        'Curriculum Server does not handle interschool student transfers. Students complete their school cycle or apply for a Principal-approved official transcript.'
    });
  });

  router.get(
    '/schools/me/transcripts',
    options.authorizationMiddleware.activeMembership,
    async (req: Request, res: Response) => {
      const pool = requirePool(res);
      if (!pool) return;
      try {
        const schoolId = await options.resolveSchoolId(req, res);
        if (!schoolId) return;
        const service = new StudentTranscriptService(pool);
        const items = await service.listTranscriptRequests(
          req.trustedTenantContext as VerifiedTenantPrincipal,
          req.authorizedPrincipal as AuthorizedPrincipal,
          schoolId
        );
        res.json({ success: true, data: items });
      } catch (err) {
        sendTranscriptError(req, res, err);
      }
    }
  );

  router.post(
    '/schools/me/transcripts',
    options.authorizationMiddleware.activeMembership,
    async (req: Request, res: Response) => {
      const pool = requirePool(res);
      if (!pool) return;
      try {
        const schoolId = await options.resolveSchoolId(req, res);
        if (!schoolId) return;
        const service = new StudentTranscriptService(pool);
        const created = await service.submitTranscriptApplication(
          req.trustedTenantContext as VerifiedTenantPrincipal,
          req.authorizedPrincipal as AuthorizedPrincipal,
          schoolId,
          {
            studentId: String(req.body?.studentId || ''),
            applicantType: req.body?.applicantType === 'parent_guardian' ? 'parent_guardian' : 'student',
            reason: String(req.body?.reason || ''),
            deliveryFormat:
              req.body?.deliveryFormat === 'official_certified_extract'
                ? 'official_certified_extract'
                : 'official_pdf_json'
          }
        );
        res.status(201).json({ success: true, data: created });
      } catch (err) {
        sendTranscriptError(req, res, err);
      }
    }
  );

  router.post(
    '/schools/me/transcripts/:requestId/review',
    options.authorizationMiddleware.activeMembership,
    async (req: Request, res: Response) => {
      const pool = requirePool(res);
      if (!pool) return;
      try {
        const schoolId = await options.resolveSchoolId(req, res);
        if (!schoolId) return;
        const service = new StudentTranscriptService(pool);
        const reviewed = await service.reviewTranscriptApplication(
          req.trustedTenantContext as VerifiedTenantPrincipal,
          req.authorizedPrincipal as AuthorizedPrincipal,
          schoolId,
          req.params.requestId,
          String(req.body?.reviewNotes || '')
        );
        res.json({ success: true, data: reviewed });
      } catch (err) {
        sendTranscriptError(req, res, err);
      }
    }
  );

  router.post(
    '/schools/me/transcripts/:requestId/principal-decision',
    options.authorizationMiddleware.activeMembership,
    async (req: Request, res: Response) => {
      const pool = requirePool(res);
      if (!pool) return;
      try {
        const schoolId = await options.resolveSchoolId(req, res);
        if (!schoolId) return;
        const service = new StudentTranscriptService(pool);
        const decided = await service.decideTranscriptByPrincipal(
          req.trustedTenantContext as VerifiedTenantPrincipal,
          req.authorizedPrincipal as AuthorizedPrincipal,
          schoolId,
          req.params.requestId,
          {
            decision: req.body?.decision === 'rejected' ? 'rejected' : 'approved',
            notes: typeof req.body?.notes === 'string' ? req.body.notes : undefined
          }
        );
        res.json({ success: true, data: decided });
      } catch (err) {
        sendTranscriptError(req, res, err);
      }
    }
  );

  router.get(
    '/schools/me/transcripts/:requestId/download',
    options.authorizationMiddleware.activeMembership,
    async (req: Request, res: Response) => {
      const pool = requirePool(res);
      if (!pool) return;
      try {
        const schoolId = await options.resolveSchoolId(req, res);
        if (!schoolId) return;
        const service = new StudentTranscriptService(pool);
        const artifact = await service.downloadApprovedTranscript(
          req.trustedTenantContext as VerifiedTenantPrincipal,
          req.authorizedPrincipal as AuthorizedPrincipal,
          schoolId,
          req.params.requestId
        );
        res.json({ success: true, data: artifact });
      } catch (err) {
        sendTranscriptError(req, res, err);
      }
    }
  );

  return router;
}
