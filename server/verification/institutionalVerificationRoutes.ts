import express, { type Request, type Response } from 'express';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import type { createAuthorizationMiddleware } from '../authorization/middleware';
import type { ScmeService } from '../scme/scmeService';
import type {
  ExternalVerificationProvider,
  SensitiveAdminOperationCode
} from '../../packages/shared-types/src/institutionalVerification';
import { JURISDICTION_VERIFICATION_REGISTRY, getJurisdictionVerificationConfig } from './jurisdictionRegistry';
import { PremblyScmeCredentialManager } from './premblyScmeCredentials';
import { PremblyVerificationAdapter } from './premblyVerificationAdapter';
import { InstitutionalCompliancePolicyService } from './compliancePolicyService';
import {
  PostgresInstitutionalVerificationRepository,
  type InstitutionalVerificationRepository
} from './institutionalVerificationRepository';
import {
  EducationalAuthorizationVerificationService,
  InstitutionLegalVerificationService,
  InstitutionVerificationOrchestrator,
  InstitutionalVerificationError,
  RepresentativeIdentityVerificationService,
  VerificationAuditService,
  VerificationWebhookHandler,
  type VerificationActorContext
} from './institutionalVerificationServices';

export interface InstitutionalVerificationRoutesDependencies {
  getPool: () => DatabasePool | null;
  authorizationMiddleware: ReturnType<typeof createAuthorizationMiddleware>;
  scmeService?: ScmeService | null;
  orchestrator?: InstitutionVerificationOrchestrator;
  repository?: InstitutionalVerificationRepository;
  provider?: ExternalVerificationProvider;
}

const FORBIDDEN_CLIENT_APPROVAL_KEYS = [
  'verificationStatus',
  'verification_status',
  'verified',
  'verifiedAt',
  'verified_at',
  'institutionalActivationApproved',
  'educationalAuthorizationVerified',
  'identityVerificationStatus',
  'identity_verification_status'
];

function rejectClientSpoofedVerificationStatus(body: Record<string, unknown> | undefined): void {
  if (!body || typeof body !== 'object') return;
  for (const key of FORBIDDEN_CLIENT_APPROVAL_KEYS) {
    if (key in body && body[key] !== undefined) {
      throw new InstitutionalVerificationError(
        'CLIENT_VERIFICATION_STATUS_FORBIDDEN',
        `Client-supplied verification status field '${key}' is not permitted; verification outcomes are authoritative server-side only.`,
        403
      );
    }
  }
}

function sendOk(req: Request, res: Response, data: unknown, status = 200): void {
  res.status(status).json({
    success: true,
    data,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

function sendError(req: Request, res: Response, err: unknown): void {
  if (err instanceof InstitutionalVerificationError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  const message = err instanceof Error ? err.message : 'Unexpected institutional verification error.';
  res.status(500).json({
    success: false,
    code: 'INSTITUTIONAL_VERIFICATION_INTERNAL_ERROR',
    error: message,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

function platformActorFromReq(req: Request): VerificationActorContext {
  const principal = req.trustedTenantContext as VerifiedTenantPrincipal | undefined;
  return {
    actorIdentity: principal?.userId || 'platform-admin',
    actorRole: 'platform_super_admin',
    tenantId: principal?.tenantId ?? null
  };
}

function schoolActorFromReq(req: Request): VerificationActorContext {
  const principal = req.authorizedPrincipal as AuthorizedPrincipal | undefined;
  return {
    actorIdentity: principal?.userId || 'school-representative',
    actorRole: 'school_representative',
    tenantId: principal?.tenantId ?? null,
    schoolId: principal?.tenantId ?? null
  };
}

export function createInstitutionalVerificationRouter(
  deps: InstitutionalVerificationRoutesDependencies
): express.Router {
  const router = express.Router();
  let cachedOrchestrator: InstitutionVerificationOrchestrator | null = deps.orchestrator ?? null;

  const getOrchestrator = (): InstitutionVerificationOrchestrator => {
    if (cachedOrchestrator) return cachedOrchestrator;
    const repo =
      deps.repository ??
      (() => {
        const pool = deps.getPool();
        if (!pool) {
          throw new InstitutionalVerificationError(
            'DATABASE_UNAVAILABLE',
            'Institutional verification requires PostgreSQL.',
            503
          );
        }
        return new PostgresInstitutionalVerificationRepository(pool);
      })();

    const credentialsManager = new PremblyScmeCredentialManager({
      scmeService: deps.scmeService ?? null
    });
    const provider = deps.provider ?? new PremblyVerificationAdapter({ credentialsManager });
    const policyService = new InstitutionalCompliancePolicyService();
    const audit = new VerificationAuditService(repo);
    const legalService = new InstitutionLegalVerificationService(repo, provider, audit);
    const educationService = new EducationalAuthorizationVerificationService(repo, audit);
    const representativeService = new RepresentativeIdentityVerificationService(
      repo,
      provider,
      policyService,
      audit
    );
    const webhookHandler = new VerificationWebhookHandler(repo, provider, policyService, audit);

    cachedOrchestrator = new InstitutionVerificationOrchestrator(
      repo,
      legalService,
      educationService,
      representativeService,
      webhookHandler,
      policyService,
      audit,
      provider
    );
    return cachedOrchestrator;
  };

  // ===========================================================================
  // 1. JURISDICTION REGISTRY & PROVIDER HEALTH (ZERO SECRETS EXPOSED)
  // ===========================================================================

  router.get(
    '/platform/central-iam/verification/jurisdictions',
    deps.authorizationMiddleware.platformAdministrator,
    (_req, res) => {
      sendOk(_req, res, {
        defaultJurisdiction: 'NG',
        jurisdictions: Object.values(JURISDICTION_VERIFICATION_REGISTRY)
      });
    }
  );

  router.get(
    '/platform/central-iam/verification/provider-health',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const orchestrator = getOrchestrator();
        const health = await orchestrator.provider.getHealthStatus();
        const policy = orchestrator.policyService.getActivePolicy();
        sendOk(req, res, { providerHealth: health, compliancePolicy: policy });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // ===========================================================================
  // 2. CENTRAL IAM PLATFORM COMPLIANCE ADMINISTRATION ROUTES
  // ===========================================================================

  router.get(
    '/platform/central-iam/verification/overview',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const orchestrator = getOrchestrator();
        const [legalEntities, schoolLinks, representatives, webhookEvents, providerHealth] =
          await Promise.all([
            orchestrator.repository.listLegalEntities(),
            orchestrator.repository.listAllSchoolLinks(),
            orchestrator.repository.listAllRepresentatives(),
            orchestrator.repository.listWebhookEvents(50),
            orchestrator.provider.getHealthStatus()
          ]);
        sendOk(req, res, {
          providerHealth,
          policy: orchestrator.policyService.getActivePolicy(),
          legalEntities,
          schoolLinks,
          representatives,
          webhookEvents
        });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/platform/central-iam/verification/schools/:schoolId/dossier',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const dossier = await getOrchestrator().getSchoolComplianceDossier(req.params.schoolId);
        sendOk(req, res, dossier);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // Register legal entity + link to school (rejects client-spoofed verification statuses)
  router.post(
    '/platform/central-iam/verification/schools/:schoolId/legal-entity',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        rejectClientSpoofedVerificationStatus(req.body);
        const actor = platformActorFromReq(req);
        const result = await getOrchestrator().legalService.registerLegalEntityAndLink(
          { ...(req.body || {}), schoolId: req.params.schoolId },
          actor
        );
        sendOk(req, res, result, 201);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // Execute automated Prembly CAC verification
  router.post(
    '/platform/central-iam/verification/schools/:schoolId/legal-entity/:legalEntityId/verify-cac',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = platformActorFromReq(req);
        const result = await getOrchestrator().legalService.verifyLegalEntityWithProvider(
          {
            schoolId: req.params.schoolId,
            tenantId: String(req.body?.tenantId || ''),
            legalEntityId: req.params.legalEntityId,
            useAdvanceLookup: req.body?.useAdvanceLookup !== false
          },
          actor
        );
        sendOk(req, res, result);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // Manual compliance decision for non-CAC / government / foreign legal entities
  router.post(
    '/platform/central-iam/verification/schools/:schoolId/legal-entity/:legalEntityId/manual-review',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = platformActorFromReq(req);
        const result = await getOrchestrator().legalService.reviewLegalEntityManually(
          {
            schoolId: req.params.schoolId,
            tenantId: String(req.body?.tenantId || ''),
            legalEntityId: req.params.legalEntityId,
            decision: req.body?.decision,
            reviewNotes: String(req.body?.reviewNotes || ''),
            evidenceDocumentRef: req.body?.evidenceDocumentRef,
            verifySchoolLink: Boolean(req.body?.verifySchoolLink)
          },
          actor
        );
        sendOk(req, res, result);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/verification/schools/:schoolId/legal-entity-link/verify',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = platformActorFromReq(req);
        const result = await getOrchestrator().legalService.verifySchoolEntityLink(
          {
            schoolId: req.params.schoolId,
            relationshipEvidenceRef: req.body?.relationshipEvidenceRef
          },
          actor
        );
        sendOk(req, res, result);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // Separate Educational Authorization submission & compliance review
  router.post(
    '/platform/central-iam/verification/schools/:schoolId/educational-authorization',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        rejectClientSpoofedVerificationStatus(req.body);
        const actor = platformActorFromReq(req);
        const result = await getOrchestrator().educationService.submitEducationalAuthorization(
          { ...(req.body || {}), schoolId: req.params.schoolId },
          actor
        );
        sendOk(req, res, result, 201);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/verification/educational-authorizations/:authorizationId/review',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = platformActorFromReq(req);
        const result = await getOrchestrator().educationService.reviewEducationalAuthorization(
          {
            authorizationId: req.params.authorizationId,
            expectedSchoolName: String(req.body?.expectedSchoolName || ''),
            decision: req.body?.decision,
            reviewNotes: String(req.body?.reviewNotes || ''),
            allowNameAliasOverride: Boolean(req.body?.allowNameAliasOverride)
          },
          actor
        );
        sendOk(req, res, result);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // Governance & Representatives
  router.post(
    '/platform/central-iam/verification/schools/:schoolId/representatives',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        rejectClientSpoofedVerificationStatus(req.body);
        const actor = platformActorFromReq(req);
        const result = await getOrchestrator().representativeService.registerRepresentative(
          { ...(req.body || {}), schoolId: req.params.schoolId },
          actor
        );
        sendOk(req, res, result, 201);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/verification/representatives/:representativeId/review-authority',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = platformActorFromReq(req);
        const result = await getOrchestrator().representativeService.reviewRepresentativeAuthority(
          {
            representativeId: req.params.representativeId,
            decision: req.body?.decision,
            authorityEvidenceRef: req.body?.authorityEvidenceRef,
            notes: String(req.body?.notes || '')
          },
          actor
        );
        sendOk(req, res, result);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/verification/schools/:schoolId/governance',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = platformActorFromReq(req);
        const result = await getOrchestrator().establishGovernance(
          { ...(req.body || {}), schoolId: req.params.schoolId },
          actor
        );
        sendOk(req, res, result, 201);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // Approve institutional onboarding (starts 6-month deferred KYC grace period; NEVER blocks on individual KYC)
  router.post(
    '/platform/central-iam/verification/schools/:schoolId/approve-onboarding',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = platformActorFromReq(req);
        const result = await getOrchestrator().approveInstitutionalOnboarding(
          { schoolId: req.params.schoolId },
          actor
        );
        sendOk(req, res, result);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // Grant audited compliance extension for deferred individual KYC
  router.post(
    '/platform/central-iam/verification/representatives/:representativeId/extend-kyc',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = platformActorFromReq(req);
        const result = await getOrchestrator().representativeService.grantComplianceExtension(
          {
            representativeId: req.params.representativeId,
            extensionMonths: Number(req.body?.extensionMonths),
            reason: String(req.body?.reason || '')
          },
          actor
        );
        sendOk(req, res, result);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // Run deadline & reminder compliance sweep
  router.post(
    '/platform/central-iam/verification/process-deadlines',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = platformActorFromReq(req);
        const result = await getOrchestrator().representativeService.processComplianceDeadlinesAndReminders(
          { schoolId: req.body?.schoolId },
          actor
        );
        sendOk(req, res, result);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // Update central compliance policy (e.g., configurable grace period months)
  router.put(
    '/platform/central-iam/verification/policy',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = platformActorFromReq(req);
        const orchestrator = getOrchestrator();
        const updated = orchestrator.policyService.updateActivePolicy(
          req.body || {},
          actor.actorIdentity
        );
        await orchestrator.repository.saveCompliancePolicy(updated);
        sendOk(req, res, updated);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // ===========================================================================
  // 3. SCHOOL-SCOPED REPRESENTATIVE SELF-SERVICE (STRICT CROSS-TENANT ISOLATION)
  // ===========================================================================

  router.get(
    '/schools/me/verification/status',
    deps.authorizationMiddleware.activeMembership,
    async (req, res) => {
      try {
        const actor = schoolActorFromReq(req);
        if (!actor.schoolId) {
          throw new InstitutionalVerificationError('SCHOOL_CONTEXT_REQUIRED', 'Active school context required.', 403);
        }
        const dossier = await getOrchestrator().getSchoolComplianceDossier(actor.schoolId);
        // Strip internal cross-school sibling details & return school-scoped view only
        sendOk(req, res, {
          eligibility: dossier.eligibility,
          legalEntityStatus: dossier.legalEntity?.verificationStatus ?? 'not_submitted',
          educationalAuthorizationStatus: dossier.educationalAuthorizations[0]?.verificationStatus ?? 'not_submitted',
          governanceClassification: dossier.governance?.governanceClassification ?? null,
          representatives: dossier.representatives.map(r => ({
            representativeId: r.representativeId,
            fullName: r.fullName,
            email: r.email,
            representativeRole: r.representativeRole,
            authorityVerificationStatus: r.authorityVerificationStatus,
            identityVerificationStatus: r.identityVerificationStatus,
            gracePeriodStartAt: r.gracePeriodStartAt,
            identityVerificationDueAt: r.identityVerificationDueAt,
            extensionUntil: r.extensionUntil,
            complianceRestrictionStatus: r.complianceRestrictionStatus
          })),
          jurisdiction: getJurisdictionVerificationConfig(dossier.legalEntity?.jurisdictionCode)
        });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/schools/me/verification/representatives/:representativeId/verify-kyc',
    deps.authorizationMiddleware.activeMembership,
    async (req, res) => {
      try {
        rejectClientSpoofedVerificationStatus(req.body);
        const actor = schoolActorFromReq(req);
        if (!actor.schoolId) {
          throw new InstitutionalVerificationError('SCHOOL_CONTEXT_REQUIRED', 'Active school context required.', 403);
        }
        const result = await getOrchestrator().representativeService.verifyRepresentativeIdentity(
          {
            representativeId: req.params.representativeId,
            schoolId: actor.schoolId,
            jurisdictionCode: req.body?.jurisdictionCode,
            idType: req.body?.idType,
            idNumber: req.body?.idNumber,
            dateOfBirth: req.body?.dateOfBirth,
            documentImageBase64: req.body?.documentImageBase64,
            selfieImageBase64: req.body?.selfieImageBase64
          },
          actor
        );
        sendOk(req, res, result);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/schools/me/verification/representatives/:representativeId/evaluate-sensitive-operation',
    deps.authorizationMiddleware.activeMembership,
    async (req, res) => {
      try {
        const actor = schoolActorFromReq(req);
        const orchestrator = getOrchestrator();
        const rep = await orchestrator.repository.getRepresentativeById(req.params.representativeId);
        if (!rep || rep.schoolId !== actor.schoolId) {
          throw new InstitutionalVerificationError(
            'CROSS_TENANT_ACCESS_DENIED',
            'Representative is outside your authorized school scope.',
            403
          );
        }
        const decision = await orchestrator.representativeService.enforceSensitiveOperationPolicy({
          representativeId: rep.representativeId,
          operation: req.body?.operation as SensitiveAdminOperationCode
        });
        sendOk(req, res, decision, decision.allowed ? 200 : 403);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // ===========================================================================
  // 4. PREMBLY SIGNED WEBHOOK ENDPOINT (HMAC-SHA256 + REPLAY + IDEMPOTENCY)
  // ===========================================================================

  router.post('/webhooks/prembly/verification', async (req, res) => {
    try {
      const rawBody: string | Buffer =
        req.rawBody instanceof Buffer || typeof req.rawBody === 'string'
          ? req.rawBody
          : typeof req.body === 'string' || Buffer.isBuffer(req.body)
            ? req.body
            : JSON.stringify(req.body || {});
      const signatureHeader =
        (req.headers['x-prembly-signature'] as string | undefined) ||
        (req.headers['x-signature'] as string | undefined);

      const outcome = await getOrchestrator().webhookHandler.handlePremblyWebhook({
        rawBody,
        signatureHeader
      });

      res.status(outcome.httpStatus).json({
        success: outcome.accepted,
        status: outcome.status,
        reason: outcome.reason ?? null,
        webhookEventId: outcome.webhookEvent?.webhookEventId ?? null
      });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  return router;
}
