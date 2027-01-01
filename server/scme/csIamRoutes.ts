/**
 * CS-IAM — Internal SCME Governance & Service-to-Service Express Router (`/api/v1/scme/cs-iam/*`)
 *
 * Security Boundary Enforcement:
 *  - Human platform governance endpoints strictly enforce verified platform administrator
 *    authentication and granular SCME permissions (`requireScmePermission`).
 *  - Internal service-to-service endpoints (`/service/*`) strictly enforce Google OIDC
 *    workload identity tokens (`verifyServiceToken`) and explicitly reject human cookies
 *    or unauthenticated browser requests.
 *  - Mutating governance actions automatically flush state via `csIamService.persistState()`
 *    when durable PostgreSQL persistence (Migration 106) is attached.
 *  - Zero plaintext secrets, passwords, or raw bearer tokens are returned in audit responses.
 */

import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { GoogleServiceIdentity } from '../authorization/googleServiceIdentity';
import { resolveRequestCorrelationId } from '../authorization/middleware';
import { PLATFORM_PERMISSIONS, type PlatformPermissionCode } from '../authorization/permissions';
import type { Csuid } from '../../packages/shared-types/src/universalIdentity';
import { CsIamError, CsIamIdentityService, isValidCsuidFormat } from './csIamIdentityService';
import type { ScmeActorContext } from './scmeTypes';

export interface CsIamRouterDependencies {
  csIamService: CsIamIdentityService;
  requireScmePermission: (
    permissions: PlatformPermissionCode | readonly PlatformPermissionCode[],
    operation: string,
    resourceType?: string
  ) => RequestHandler;
  extractVerifiedPlatformActorContext: (req: Request) => ScmeActorContext;
  verifyServiceToken: (token: string, expectedAudience: string) => Promise<GoogleServiceIdentity | undefined>;
  getServiceAudience: () => string | null | undefined;
}

function handleCsIamError(res: Response, err: unknown, req: Request): void {
  const correlationId = resolveRequestCorrelationId(req);
  if (err instanceof CsIamError) {
    res.status(err.httpStatus).json({
      success: false,
      errorCode: err.code,
      error: err.message,
      correlationId
    });
    return;
  }
  const message = err instanceof Error ? err.message : 'Internal CS-IAM operation failure.';
  res.status(500).json({
    success: false,
    errorCode: 'CSIAM_INTERNAL_ERROR',
    error: message,
    correlationId
  });
}

function requireCsuidParam(raw: string): Csuid {
  const trimmed = String(raw || '').trim();
  if (!isValidCsuidFormat(trimmed)) {
    throw new CsIamError('CSIAM_INVALID_INPUT', 'A valid opaque CSUID is required.', 400);
  }
  return trimmed;
}

export function createCsIamRouter(deps: CsIamRouterDependencies): Router {
  const router = Router();
  const {
    csIamService,
    requireScmePermission,
    extractVerifiedPlatformActorContext,
    verifyServiceToken,
    getServiceAudience
  } = deps;

  /**
   * Strict internal workload-only OIDC authentication middleware for `/service/*`.
   * Rejects browser cookies, missing Bearer tokens, and unverified service identities.
   */
  const requireInternalWorkloadOidc: RequestHandler = async (req: Request, res: Response, next) => {
    const correlationId = resolveRequestCorrelationId(req);
    try {
      // Explicitly forbid browser/cookie callers from hitting internal CS-IAM service endpoints
      if (req.headers.cookie && !req.headers['x-serverless-authorization']) {
        res.status(403).json({
          success: false,
          errorCode: 'CSIAM_BROWSER_ACCESS_FORBIDDEN',
          error: 'CS-IAM internal service endpoints reject browser session cookies.',
          correlationId
        });
        return;
      }

      const rawServerlessAuth = req.headers['x-serverless-authorization'] as string | undefined;
      const rawAuth = rawServerlessAuth || (req.headers.authorization as string | undefined);
      const bearerToken = rawAuth?.startsWith('Bearer ') ? rawAuth.slice(7).trim() : null;
      if (!bearerToken) {
        res.status(401).json({
          success: false,
          errorCode: 'CSIAM_SERVICE_AUTH_REQUIRED',
          error: 'Valid Google OIDC service-to-service Bearer token is required.',
          correlationId
        });
        return;
      }

      const expectedAudience = getServiceAudience();
      if (!expectedAudience) {
        res.status(503).json({
          success: false,
          errorCode: 'CSIAM_SERVICE_AUDIENCE_UNCONFIGURED',
          error: 'SCME_SERVICE_AUDIENCE is not configured for CS-IAM internal workload verification.',
          correlationId
        });
        return;
      }

      const verified = await verifyServiceToken(bearerToken, expectedAudience);
      if (!verified) {
        res.status(401).json({
          success: false,
          errorCode: 'CSIAM_SERVICE_AUTH_FAILED',
          error: 'Invalid or expired Google OIDC service-to-service identity token.',
          correlationId
        });
        return;
      }

      (req as Request & { verifiedCsIamWorkload?: GoogleServiceIdentity }).verifiedCsIamWorkload = verified;
      next();
    } catch (err) {
      handleCsIamError(res, err, req);
    }
  };

  // ===========================================================================
  // A. HUMAN PLATFORM GOVERNANCE ENDPOINTS (Verified Platform Admin + RBAC)
  // ===========================================================================

  router.post(
    '/identities',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsManage, 'csiam_identity_register', 'csiam_identity'),
    async (req: Request, res: Response) => {
      try {
        extractVerifiedPlatformActorContext(req);
        const requestedEmailVerified = Boolean(req.body?.emailVerified);
        const proofReference =
          typeof req.body?.emailProofReference === 'string' ? req.body.emailProofReference.trim() : '';
        const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
        const isMachineAttempt =
          (typeof req.body?.subjectKind === 'string' && req.body.subjectKind !== 'human') ||
          rawEmail.endsWith('.gserviceaccount.com');
        if (!isMachineAttempt && requestedEmailVerified && !proofReference) {
          res.status(400).json({
            success: false,
            errorCode: 'CSIAM_EMAIL_PROOF_REQUIRED',
            error: 'Client-asserted email verification is prohibited; provide a verified emailProofReference.',
            correlationId: resolveRequestCorrelationId(req)
          });
          return;
        }
        const identity = csIamService.registerHumanIdentity({
          fullName: String(req.body?.fullName || ''),
          email: req.body?.email ?? null,
          emailVerified: requestedEmailVerified,
          emailVerificationMethod: req.body?.emailVerificationMethod,
          emailProofReference: proofReference || null,
          phoneNumber: req.body?.phoneNumber ?? null,
          mfaEnabled: Boolean(req.body?.mfaEnabled),
          preferredLocale: req.body?.preferredLocale,
          subjectKind: req.body?.subjectKind,
          principalIdentifierHint: req.body?.principalIdentifierHint ?? null
        });
        await csIamService.persistState();
        res.status(201).json({ success: true, data: identity });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  router.get(
    '/identities/:csuid',
    requireScmePermission(
      [PLATFORM_PERMISSIONS.scmeCredentialsRead, PLATFORM_PERMISSIONS.scmeAuditRead],
      'csiam_identity_read',
      'csiam_identity'
    ),
    (req: Request, res: Response) => {
      try {
        extractVerifiedPlatformActorContext(req);
        const csuid = requireCsuidParam(req.params.csuid);
        const identity = csIamService.getIdentity(csuid);
        if (!identity) {
          res.status(404).json({
            success: false,
            errorCode: 'CSIAM_IDENTITY_NOT_FOUND',
            error: 'Universal human identity not found.',
            correlationId: resolveRequestCorrelationId(req)
          });
          return;
        }
        const links = csIamService.listDomainLinks(csuid);
        res.json({
          success: true,
          data: {
            identity,
            domainLinks: links,
            emergencyDenied: csIamService.isEmergencyDenied(csuid)
          }
        });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  router.post(
    '/identities/:csuid/suspend',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsRevoke, 'csiam_identity_suspend', 'csiam_identity'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const csuid = requireCsuidParam(req.params.csuid);
        const updated = csIamService.suspendIdentity(
          csuid,
          String(req.body?.reason || 'Suspended by verified platform administrator'),
          actor.actorId,
          req.body?.emergencyDeny !== false
        );
        await csIamService.persistState();
        res.json({ success: true, data: updated });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  router.post(
    '/identities/:csuid/reactivate',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeCredentialsManage, 'csiam_identity_reactivate', 'csiam_identity'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const csuid = requireCsuidParam(req.params.csuid);
        const updated = csIamService.reactivateIdentity(
          csuid,
          String(req.body?.reason || 'Reactivated after verification'),
          actor.actorId
        );
        await csIamService.persistState();
        res.json({ success: true, data: updated });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  router.post(
    '/policies',
    requireScmePermission(PLATFORM_PERMISSIONS.scmePoliciesManage, 'csiam_policy_register', 'csiam_policy'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const policy = csIamService.registerPolicy({
          version: Number(req.body?.version ?? 1),
          subjectCsuid: req.body?.subjectCsuid ?? null,
          domainType: req.body?.domainType,
          tenantId: req.body?.tenantId ?? null,
          schoolId: req.body?.schoolId ?? null,
          resourceType: String(req.body?.resourceType || ''),
          allowedActions: Array.isArray(req.body?.allowedActions) ? req.body.allowedActions : [],
          deniedActions: Array.isArray(req.body?.deniedActions) ? req.body.deniedActions : [],
          requiredAssuranceLevel: req.body?.requiredAssuranceLevel ?? 'contact_verified',
          requireMfa: Boolean(req.body?.requireMfa),
          requireActiveMembership: Boolean(req.body?.requireActiveMembership),
          requireActiveEntitlement: Boolean(req.body?.requireActiveEntitlement),
          allowDelegatedAuthority: Boolean(req.body?.allowDelegatedAuthority),
          conditions: req.body?.conditions ?? {},
          expiresAt: req.body?.expiresAt ?? null,
          createdBy: actor.actorId
        });
        await csIamService.persistState();
        res.status(201).json({ success: true, data: policy });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  router.post(
    '/policies/:policyId/revoke',
    requireScmePermission(PLATFORM_PERMISSIONS.scmePoliciesManage, 'csiam_policy_revoke', 'csiam_policy'),
    async (req: Request, res: Response) => {
      try {
        const actor = extractVerifiedPlatformActorContext(req);
        const revoked = csIamService.revokePolicy(
          String(req.params.policyId || ''),
          actor.actorId,
          String(req.body?.reason || 'Policy revoked by platform administrator')
        );
        await csIamService.persistState();
        res.json({ success: true, data: revoked });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  router.post(
    '/custody/claim',
    requireScmePermission(PLATFORM_PERMISSIONS.scmePoliciesManage, 'csiam_custody_claim', 'csiam_custody'),
    async (req: Request, res: Response) => {
      try {
        extractVerifiedPlatformActorContext(req);
        const record = csIamService.claimInitialInstitutionalCustody({
          institutionId: String(req.body?.institutionId || ''),
          legalEntityName: String(req.body?.legalEntityName || ''),
          claimantCsuid: requireCsuidParam(req.body?.claimantCsuid),
          claimantRole: String(req.body?.claimantRole || ''),
          verificationProofRef: String(req.body?.verificationProofRef || ''),
          institutionVerified: Boolean(req.body?.institutionVerified),
          mfaVerified: Boolean(req.body?.mfaVerified)
        });
        await csIamService.persistState();
        res.status(201).json({ success: true, data: record });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  router.post(
    '/custody/delegate',
    requireScmePermission(PLATFORM_PERMISSIONS.scmePoliciesManage, 'csiam_custody_delegate', 'csiam_custody'),
    async (req: Request, res: Response) => {
      try {
        extractVerifiedPlatformActorContext(req);
        const delegation = csIamService.grantDelegatedAuthority({
          institutionId: String(req.body?.institutionId || ''),
          custodianCsuid: requireCsuidParam(req.body?.custodianCsuid),
          representativeCsuid: requireCsuidParam(req.body?.representativeCsuid),
          scopes: Array.isArray(req.body?.scopes) ? req.body.scopes : [],
          expiresAt: String(req.body?.expiresAt || '')
        });
        await csIamService.persistState();
        res.status(201).json({ success: true, data: delegation });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  router.post(
    '/custody/transfer',
    requireScmePermission(PLATFORM_PERMISSIONS.scmePoliciesManage, 'csiam_custody_transfer', 'csiam_custody'),
    async (req: Request, res: Response) => {
      try {
        extractVerifiedPlatformActorContext(req);
        const updated = csIamService.transferInstitutionalCustody({
          institutionId: String(req.body?.institutionId || ''),
          requestedByCsuid: requireCsuidParam(req.body?.requestedByCsuid),
          newCustodianCsuid: requireCsuidParam(req.body?.newCustodianCsuid),
          approvalReference: String(req.body?.approvalReference || ''),
          approvedBy: String(req.body?.approvedBy || ''),
          verificationProofRef: String(req.body?.verificationProofRef || ''),
          piamVerified: Boolean(req.body?.piamVerified),
          outgoingCustodianConsent: Boolean(req.body?.outgoingCustodianConsent)
        });
        await csIamService.persistState();
        res.json({ success: true, data: updated });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  router.post(
    '/custody/recover',
    requireScmePermission(PLATFORM_PERMISSIONS.scmePoliciesManage, 'csiam_custody_recover', 'csiam_custody'),
    async (req: Request, res: Response) => {
      try {
        extractVerifiedPlatformActorContext(req);
        const updated = csIamService.recoverInstitutionalControl({
          institutionId: String(req.body?.institutionId || ''),
          requesterCsuid: requireCsuidParam(req.body?.requesterCsuid),
          requesterSchoolRole: String(req.body?.requesterSchoolRole || ''),
          newCustodianCsuid: requireCsuidParam(req.body?.newCustodianCsuid),
          piamApprovalReference: req.body?.piamApprovalReference ?? null,
          independentReviewCompleted: Boolean(req.body?.independentReviewCompleted),
          institutionalLegalProofVerified: Boolean(req.body?.institutionalLegalProofVerified)
        });
        await csIamService.persistState();
        res.json({ success: true, data: updated });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  router.get(
    '/custody/:institutionId',
    requireScmePermission(
      [PLATFORM_PERMISSIONS.scmePoliciesManage, PLATFORM_PERMISSIONS.scmeAuditRead],
      'csiam_custody_read',
      'csiam_custody'
    ),
    (req: Request, res: Response) => {
      try {
        extractVerifiedPlatformActorContext(req);
        const record = csIamService.getInstitutionalCustody(String(req.params.institutionId || ''));
        if (!record) {
          res.status(404).json({
            success: false,
            errorCode: 'CSIAM_CUSTODY_NOT_FOUND',
            error: 'Institutional custody record not found.',
            correlationId: resolveRequestCorrelationId(req)
          });
          return;
        }
        res.json({ success: true, data: record });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  router.post(
    '/migration/plan',
    requireScmePermission(PLATFORM_PERMISSIONS.scmePoliciesManage, 'csiam_migration_plan', 'csiam_migration'),
    (req: Request, res: Response) => {
      try {
        extractVerifiedPlatformActorContext(req);
        const inventory = Array.isArray(req.body?.inventory) ? req.body.inventory : [];
        const plan = csIamService.planStagedIdentityMigration(inventory);
        res.json({ success: true, data: plan });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  router.get(
    '/audit',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeAuditRead, 'csiam_audit_read', 'csiam_audit'),
    (req: Request, res: Response) => {
      try {
        extractVerifiedPlatformActorContext(req);
        const events = csIamService.listAuditEvents({
          actorSubjectId: typeof req.query.actorSubjectId === 'string' ? req.query.actorSubjectId : undefined,
          tenantId: typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined,
          outcome:
            req.query.outcome === 'allowed' || req.query.outcome === 'denied' ? req.query.outcome : undefined
        });
        res.json({ success: true, data: events });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  router.get(
    '/alerts',
    requireScmePermission(PLATFORM_PERMISSIONS.scmeAuditRead, 'csiam_alerts_read', 'csiam_audit'),
    (req: Request, res: Response) => {
      try {
        extractVerifiedPlatformActorContext(req);
        const alerts = csIamService.listSecurityAlerts({
          actorSubjectId: typeof req.query.actorSubjectId === 'string' ? req.query.actorSubjectId : undefined
        });
        res.json({ success: true, data: alerts });
      } catch (err) {
        handleCsIamError(res, err, req);
      }
    }
  );

  // ===========================================================================
  // B. INTERNAL SERVICE-TO-SERVICE ENDPOINTS (Google OIDC Workload Auth ONLY)
  // ===========================================================================

  router.post('/service/authorize', requireInternalWorkloadOidc, (req: Request, res: Response) => {
    try {
      const decision = csIamService.evaluateAuthorization(req.body);
      res.status(decision.allowed ? 200 : 403).json({ success: decision.allowed, data: decision });
    } catch (err) {
      handleCsIamError(res, err, req);
    }
  });

  router.post('/service/policy-assertion', requireInternalWorkloadOidc, (req: Request, res: Response) => {
    try {
      const assertion = csIamService.issueSignedPolicyAssertion({
        csuid: requireCsuidParam(req.body?.csuid),
        policyVersion: Number(req.body?.policyVersion ?? 1),
        ttlSeconds: req.body?.ttlSeconds !== undefined ? Number(req.body.ttlSeconds) : undefined
      });
      res.json({ success: true, data: assertion });
    } catch (err) {
      handleCsIamError(res, err, req);
    }
  });

  router.post('/service/tokens/issue', requireInternalWorkloadOidc, (req: Request, res: Response) => {
    try {
      const issued = csIamService.issueContextBoundToken({
        csuid: requireCsuidParam(req.body?.csuid),
        audience: req.body?.audience,
        tenantId: req.body?.tenantId ?? null,
        schoolId: req.body?.schoolId ?? null,
        applicationInstanceId: req.body?.applicationInstanceId ?? null,
        membershipId: req.body?.membershipId ?? null,
        workspaceId: req.body?.workspaceId ?? null,
        scope: Array.isArray(req.body?.scope) ? req.body.scope : [],
        policyVersion: Number(req.body?.policyVersion ?? 1),
        ttlSeconds: req.body?.ttlSeconds !== undefined ? Number(req.body.ttlSeconds) : undefined,
        nonce: typeof req.body?.nonce === 'string' ? req.body.nonce : undefined
      });
      res.status(201).json({ success: true, data: issued });
    } catch (err) {
      handleCsIamError(res, err, req);
    }
  });

  router.post('/service/tokens/verify', requireInternalWorkloadOidc, (req: Request, res: Response) => {
    try {
      const claims = csIamService.verifyContextBoundToken({
        token: String(req.body?.token || ''),
        expectedAudience: req.body?.expectedAudience,
        expectedTenantId: req.body?.expectedTenantId ?? null,
        enforceSingleUseNonce: Boolean(req.body?.enforceSingleUseNonce)
      });
      res.json({ success: true, data: claims });
    } catch (err) {
      handleCsIamError(res, err, req);
    }
  });

  router.post('/service/tokens/revoke', requireInternalWorkloadOidc, async (req: Request, res: Response) => {
    try {
      const jti = String(req.body?.jti || '').trim();
      if (!jti) {
        throw new CsIamError('CSIAM_INVALID_INPUT', 'Token jti is required for revocation.', 400);
      }
      csIamService.revokeTokenJti(jti);
      await csIamService.persistState();
      res.json({ success: true, data: { revokedJti: jti } });
    } catch (err) {
      handleCsIamError(res, err, req);
    }
  });

  router.post('/service/link-proof', requireInternalWorkloadOidc, (req: Request, res: Response) => {
    try {
      const proof = csIamService.issueVerifiedLinkProofToken({
        csuid: requireCsuidParam(req.body?.csuid),
        domainType: req.body?.domainType,
        domainObjectId: String(req.body?.domainObjectId || ''),
        tenantId: req.body?.tenantId ?? null,
        schoolId: req.body?.schoolId ?? null,
        applicationInstanceId: req.body?.applicationInstanceId ?? null,
        ttlSeconds: req.body?.ttlSeconds !== undefined ? Number(req.body.ttlSeconds) : undefined
      });
      res.status(201).json({ success: true, data: proof });
    } catch (err) {
      handleCsIamError(res, err, req);
    }
  });

  router.post('/service/link', requireInternalWorkloadOidc, async (req: Request, res: Response) => {
    try {
      const workload = (req as Request & { verifiedCsIamWorkload?: GoogleServiceIdentity }).verifiedCsIamWorkload;
      const link = csIamService.linkDomainAccountWithProof({
        csuid: requireCsuidParam(req.body?.csuid),
        domainType: req.body?.domainType,
        domainObjectId: String(req.body?.domainObjectId || ''),
        linkToken: String(req.body?.linkToken || ''),
        tenantId: req.body?.tenantId ?? null,
        schoolId: req.body?.schoolId ?? null,
        applicationInstanceId: req.body?.applicationInstanceId ?? null,
        roleCode: req.body?.roleCode ?? null,
        actorSubjectId: workload?.email || 'internal_service'
      });
      await csIamService.persistState();
      res.status(201).json({ success: true, data: link });
    } catch (err) {
      handleCsIamError(res, err, req);
    }
  });

  return router;
}
