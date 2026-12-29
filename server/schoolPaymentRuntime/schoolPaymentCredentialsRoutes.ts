/**
 * Authenticated School-Admin API Router for Payment-Provider Credential
 * Installation, Verification, Activation, Rotation, Rollback, Suspension,
 * Revocation, Disconnect, and Audit Visibility (backed exclusively by SCME).
 *
 * Security Invariants:
 *  - Every route requires authenticated principal (`req.authorizedPrincipal`)
 *    and school-admin role + permission authorization.
 *  - Authoritative tenantId is derived ONLY from `req.authorizedPrincipal.tenantId`
 *    (never from request bodies or unverified headers).
 *  - School ownership is verified server-side against `production.schools` (or
 *    injected verifier in unit tests) before calling SCME.
 *  - Plaintext secrets are NEVER returned in any HTTP response, error message,
 *    or audit payload.
 *  - Enforces strict JSON body size bounds (16KB) and per-school rate limiting.
 */

import express, { type Request, type Response, type Router } from 'express';
import { randomUUID } from 'node:crypto';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import { withTenantTransaction } from '../db/tenantContext';
import { hasSchoolFinancePermission } from '../db/schoolFinancePolicies';
import {
  listAllSchoolPaymentCatalogCapabilities,
  listSchoolPaymentProviderCapabilities,
  sanitizePaymentSecretText
} from '../scme/schoolPaymentCredentialCatalog';
import {
  assertNoCallerSuppliedSecretReference,
  SchoolPaymentCredentialError,
  type SchoolPaymentAdminActor,
  type ScmeSchoolPaymentCredentialService
} from '../scme/schoolPaymentCredentialService';
import type {
  PaymentProviderEnvironment,
  SchoolPaymentFeatureInstallationState
} from '../../packages/shared-types/src/schoolPaymentCredentials';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_CREDENTIAL_BODY_BYTES = 16 * 1024;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_WRITES = 60;

/**
 * Only authorized school administration roles may install, verify, activate,
 * rotate, suspend, revoke, or disconnect payment-provider credentials.
 */
export const AUTHORIZED_SCHOOL_PAYMENT_ADMIN_ROLES: readonly string[] = Object.freeze([
  'tenant_admin',
  'school_admin',
  'proprietor',
  'principal_administrator',
  'principal',
  'bursar'
]);

export interface SchoolOwnershipResolution {
  readonly schoolId: string;
  readonly schoolInstanceId: string;
}

export type SchoolOwnershipResolver = (
  principal: AuthorizedPrincipal,
  schoolId: string
) => Promise<SchoolOwnershipResolution | null>;

export interface SchoolPaymentFeatureAvailabilityResult {
  readonly enabled: boolean;
  readonly state: SchoolPaymentFeatureInstallationState;
  readonly reason?: string;
}

export type SchoolPaymentFeatureAvailabilityResolver = (
  actor: SchoolPaymentAdminActor
) => Promise<SchoolPaymentFeatureAvailabilityResult>;

export interface SchoolPaymentCredentialsRouterDeps {
  readonly getPool: () => DatabasePool | undefined;
  readonly authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
  readonly getCredentialService: () => ScmeSchoolPaymentCredentialService | null;
  readonly resolveOwnedSchool?: SchoolOwnershipResolver;
  readonly resolveFeatureAvailability?: SchoolPaymentFeatureAvailabilityResolver;
  readonly maxWritesPerWindow?: number;
}

async function defaultResolveOwnedSchool(
  pool: DatabasePool | undefined,
  principal: AuthorizedPrincipal,
  schoolId: string
): Promise<SchoolOwnershipResolution | null> {
  if (!UUID_RE.test(schoolId)) return null;
  if (!pool) return null;
  return withTenantTransaction(pool, principal.tenant, async client => {
    const res = await client.query<{ id: string }>(
      `SELECT id FROM production.schools WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
      [principal.tenantId, schoolId]
    );
    if (!res.rows[0]) return null;
    return {
      schoolId: String(res.rows[0].id),
      schoolInstanceId: `school-${String(res.rows[0].id)}`
    };
  });
}

function assertNoTenantOrSecretReferenceOverride(req: Request, actor: SchoolPaymentAdminActor): void {
  // Block caller-supplied Google Secret Manager / vault resource references in body or query.
  assertNoCallerSuppliedSecretReference(req.body);
  assertNoCallerSuppliedSecretReference(req.query);

  const checkPayload = (payload: unknown): void => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const rec = payload as Record<string, unknown>;
    if (
      typeof rec.tenantId === 'string' &&
      rec.tenantId.trim() !== '' &&
      rec.tenantId.trim().toLowerCase() !== actor.tenantId.toLowerCase()
    ) {
      throw new SchoolPaymentCredentialError(
        'CROSS_TENANT_OVERRIDE_FORBIDDEN',
        403,
        'Request tenantId does not match the authenticated school session; SCME rejects tenant overrides.'
      );
    }
    if (
      typeof rec.schoolId === 'string' &&
      rec.schoolId.trim() !== '' &&
      rec.schoolId.trim().toLowerCase() !== actor.schoolId.toLowerCase()
    ) {
      throw new SchoolPaymentCredentialError(
        'CROSS_SCHOOL_ACCESS_DENIED',
        403,
        'Request schoolId does not match the authorized school route context.'
      );
    }
    if (
      typeof rec.schoolInstanceId === 'string' &&
      rec.schoolInstanceId.trim() !== '' &&
      rec.schoolInstanceId.trim().toLowerCase() !== actor.schoolInstanceId.toLowerCase()
    ) {
      throw new SchoolPaymentCredentialError(
        'CROSS_SCHOOL_ACCESS_DENIED',
        403,
        'Request schoolInstanceId does not match the authorized school instance.'
      );
    }
  };

  checkPayload(req.body);
  checkPayload(req.query);
}

function sendCredentialRouteError(req: Request, res: Response, err: unknown): void {
  if (err instanceof SchoolPaymentCredentialError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: sanitizePaymentSecretText(err.message),
      correlationId: req.correlationId
    });
    return;
  }
  if (err instanceof Error && err.message === 'FORBIDDEN') {
    res.status(403).json({
      success: false,
      code: 'FORBIDDEN',
      error: 'You are not authorized to manage payment-provider credentials for this school.',
      correlationId: req.correlationId
    });
    return;
  }
  res.status(503).json({
    success: false,
    code: 'SCME_PAYMENT_CREDENTIALS_UNAVAILABLE',
    error: 'Payment-provider credential management service is temporarily unavailable.',
    correlationId: req.correlationId
  });
}

export function createSchoolPaymentCredentialsRouter(
  deps: SchoolPaymentCredentialsRouterDeps
): Router {
  const router = express.Router();
  const writeRateBuckets = new Map<string, { count: number; windowStart: number }>();
  const maxWrites = deps.maxWritesPerWindow ?? RATE_LIMIT_MAX_WRITES;

  const enforceWriteRateLimit = (tenantId: string, schoolId: string): boolean => {
    const now = Date.now();
    const key = `${tenantId.toLowerCase()}:${schoolId.toLowerCase()}`;
    const existing = writeRateBuckets.get(key);
    if (!existing || now - existing.windowStart > RATE_LIMIT_WINDOW_MS) {
      writeRateBuckets.set(key, { count: 1, windowStart: now });
      return true;
    }
    if (existing.count >= maxWrites) {
      return false;
    }
    existing.count += 1;
    return true;
  };

  const enforceBodySizeGuard = (req: Request, res: Response): boolean => {
    const contentLength = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_CREDENTIAL_BODY_BYTES) {
      res.status(413).json({
        success: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: 'Credential request payload exceeds the maximum permitted size.',
        correlationId: req.correlationId
      });
      return false;
    }
    return true;
  };

  const requireService = (res: Response): ScmeSchoolPaymentCredentialService | null => {
    const service = deps.getCredentialService();
    if (!service) {
      res.status(503).json({
        success: false,
        code: 'SCME_UNAVAILABLE',
        error: 'SCME payment-provider credential service is not configured; failing closed.'
      });
      return null;
    }
    return service;
  };

  const resolveFeatureState = async (
    service: ScmeSchoolPaymentCredentialService,
    actor: SchoolPaymentAdminActor
  ): Promise<SchoolPaymentFeatureAvailabilityResult> => {
    if (deps.resolveFeatureAvailability) {
      const external = await deps.resolveFeatureAvailability(actor);
      if (!external.enabled || external.state !== 'active') {
        return external;
      }
    }
    const scmeState = await service.getSchoolInstanceFeatureState({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      schoolInstanceId: actor.schoolInstanceId
    });
    return {
      enabled: scmeState.enabled,
      state: scmeState.state,
      ...(!scmeState.enabled
        ? {
            reason: `School Payment Provider Management feature is currently '${scmeState.state}' in SCME.`
          }
        : {})
    };
  };

  const assertFeatureActive = async (
    service: ScmeSchoolPaymentCredentialService,
    actor: SchoolPaymentAdminActor
  ): Promise<void> => {
    const availability = await resolveFeatureState(service, actor);
    if (!availability.enabled) {
      const code =
        availability.state === 'suspended'
          ? 'FEATURE_SUSPENDED'
          : availability.state === 'deprovisioned'
            ? 'FEATURE_DEPROVISIONED'
            : 'FEATURE_NOT_INSTALLED';
      throw new SchoolPaymentCredentialError(
        code,
        403,
        availability.reason ||
          `School Payment Provider Management is not active for this school instance (state=${availability.state}).`
      );
    }
  };

  const resolveAuthorizedActor = async (
    req: Request,
    permission: string,
    requireAdminRole: boolean
  ): Promise<SchoolPaymentAdminActor> => {
    const principal = req.authorizedPrincipal;
    if (!principal) {
      throw new Error('FORBIDDEN');
    }
    const schoolId = String(req.params.schoolId || '').trim();
    if (!UUID_RE.test(schoolId)) {
      throw new SchoolPaymentCredentialError('INVALID_INPUT', 400, 'Invalid schoolId format.');
    }

    const allowedRoles = requireAdminRole ? AUTHORIZED_SCHOOL_PAYMENT_ADMIN_ROLES : undefined;
    if (!hasSchoolFinancePermission(principal, permission, schoolId, allowedRoles)) {
      throw new Error('FORBIDDEN');
    }

    const matchingGrant = principal.grants.find(
      g =>
        g.permissions.includes(permission) &&
        (!allowedRoles || allowedRoles.includes(g.roleCode))
    );
    const resolvedSchool = deps.resolveOwnedSchool
      ? await deps.resolveOwnedSchool(principal, schoolId)
      : await defaultResolveOwnedSchool(deps.getPool(), principal, schoolId);

    if (!resolvedSchool) {
      throw new SchoolPaymentCredentialError(
        'CROSS_SCHOOL_ACCESS_DENIED',
        403,
        'School ownership verification failed for the authenticated tenant.'
      );
    }

    const actor: SchoolPaymentAdminActor = {
      userId: principal.userId,
      tenantId: principal.tenantId,
      schoolId: resolvedSchool.schoolId,
      schoolInstanceId: resolvedSchool.schoolInstanceId,
      roleCode: matchingGrant?.roleCode || 'school_admin',
      correlationId: req.correlationId || randomUUID()
    };

    assertNoTenantOrSecretReferenceOverride(req, actor);
    return actor;
  };

  // 1. Supported provider catalog & honest capability declarations (includes unimplemented catalog entries)
  router.get(
    '/school-payment-credentials/catalog',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementRead),
    (_req: Request, res: Response) => {
      res.json({
        success: true,
        providers: listSchoolPaymentProviderCapabilities(),
        allProviders: listAllSchoolPaymentCatalogCapabilities()
      });
    }
  );

  // 1b. Feature readiness & governance status for an authorized school instance
  router.get(
    '/school-payment-credentials/schools/:schoolId/readiness',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const actor = await resolveAuthorizedActor(
          req,
          PERMISSIONS.schoolFinanceSettlementRead,
          false
        );
        const availability = await resolveFeatureState(service, actor);
        res.json({
          success: true,
          data: {
            featureKey: 'school_payment_provider_management',
            parentFeatureKey: 'school_finance',
            ownerApplicationId: 'app_curriculum_flow',
            schoolId: actor.schoolId,
            schoolInstanceId: actor.schoolInstanceId,
            featureState: availability.state,
            enabled: availability.enabled,
            reason: availability.reason ?? null,
            storageGovernance: service.getStorageGovernanceMode(),
            supportedProviders: listSchoolPaymentProviderCapabilities(),
            allProviders: listAllSchoolPaymentCatalogCapabilities(),
            separationNotice:
              'PSP API credentials are governed by SCME (with Google Secret Manager brokered storage when configured). ' +
              'Settlement bank account and payout activation remain separately governed under Proprietor financial approval, ' +
              'and Curriculum Server platform subscription billing operates independently.'
          }
        });
      } catch (err) {
        sendCredentialRouteError(req, res, err);
      }
    }
  );

  // 2. List configured providers for an authorized school (masked metadata ONLY)
  router.get(
    '/school-payment-credentials/schools/:schoolId',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const actor = await resolveAuthorizedActor(
          req,
          PERMISSIONS.schoolFinanceSettlementRead,
          false
        );
        const envParam = typeof req.query.environment === 'string' ? req.query.environment : undefined;
        const environment: PaymentProviderEnvironment | undefined =
          envParam === 'sandbox' || envParam === 'live' ? envParam : undefined;
        const includeDisconnected = req.query.includeDisconnected === 'true';
        const availability = await resolveFeatureState(service, actor);
        const data = await service.listConfigurations(actor, {
          environment,
          includeDisconnected,
          includeVersions: true
        });
        res.json({
          success: true,
          data,
          providers: listSchoolPaymentProviderCapabilities(),
          allProviders: listAllSchoolPaymentCatalogCapabilities(),
          featureState: availability.state,
          featureEnabled: availability.enabled,
          storageGovernance: service.getStorageGovernanceMode()
        });
      } catch (err) {
        sendCredentialRouteError(req, res, err);
      }
    }
  );

  // 3. List immutable non-secret audit history for an authorized school
  router.get(
    '/school-payment-credentials/schools/:schoolId/audit',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const actor = await resolveAuthorizedActor(
          req,
          PERMISSIONS.schoolFinanceSettlementRead,
          false
        );
        const credentialId =
          typeof req.query.credentialId === 'string' && req.query.credentialId.trim()
            ? req.query.credentialId.trim()
            : undefined;
        const limit = req.query.limit ? Number(req.query.limit) : 50;
        const data = await service.listAuditEvents(actor, {
          credentialId,
          limit: Number.isFinite(limit) ? limit : 50
        });
        res.json({ success: true, data });
      } catch (err) {
        sendCredentialRouteError(req, res, err);
      }
    }
  );

  // 4. Install provider credentials into SCME (encrypts/brokers immediately, returns masked preview ONLY)
  router.post(
    '/school-payment-credentials/schools/:schoolId',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementManage),
    async (req: Request, res: Response) => {
      try {
        if (!enforceBodySizeGuard(req, res)) return;
        const service = requireService(res);
        if (!service) return;
        const actor = await resolveAuthorizedActor(
          req,
          PERMISSIONS.schoolFinanceSettlementManage,
          true
        );
        await assertFeatureActive(service, actor);
        if (!enforceWriteRateLimit(actor.tenantId, actor.schoolId)) {
          res.status(429).json({
            success: false,
            code: 'RATE_LIMITED',
            error: 'Too many credential management requests. Please wait before trying again.'
          });
          return;
        }
        const idempotencyKey = String(
          req.headers['idempotency-key'] || req.body?.idempotencyKey || ''
        ).trim() || undefined;
        const result = await service.installCredentials(actor, {
          provider: req.body?.provider,
          environment: req.body?.environment,
          credentials: req.body?.credentials,
          webhookSecret: req.body?.webhookSecret,
          providerAccountReference: req.body?.providerAccountReference,
          idempotencyKey
        });
        res.status(result.idempotentReplay ? 200 : 201).json({ success: true, data: result });
      } catch (err) {
        sendCredentialRouteError(req, res, err);
      }
    }
  );

  // 5. Inspect single masked configuration & version history
  router.get(
    '/school-payment-credentials/schools/:schoolId/:credentialId',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const actor = await resolveAuthorizedActor(
          req,
          PERMISSIONS.schoolFinanceSettlementRead,
          false
        );
        const data = await service.getConfiguration(actor, String(req.params.credentialId || ''));
        res.json({ success: true, data });
      } catch (err) {
        sendCredentialRouteError(req, res, err);
      }
    }
  );

  // 6. Verify provider connection via SCME
  router.post(
    '/school-payment-credentials/schools/:schoolId/:credentialId/verify',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const actor = await resolveAuthorizedActor(
          req,
          PERMISSIONS.schoolFinanceSettlementManage,
          true
        );
        await assertFeatureActive(service, actor);
        if (!enforceWriteRateLimit(actor.tenantId, actor.schoolId)) {
          res.status(429).json({
            success: false,
            code: 'RATE_LIMITED',
            error: 'Too many verification requests. Please wait before trying again.'
          });
          return;
        }
        const versionNumber =
          typeof req.body?.versionNumber === 'number' ? req.body.versionNumber : undefined;
        const report = await service.verifyConnection(
          actor,
          String(req.params.credentialId || ''),
          { versionNumber }
        );
        res.json({ success: true, data: report });
      } catch (err) {
        sendCredentialRouteError(req, res, err);
      }
    }
  );

  // 7. Activate verified configuration
  router.post(
    '/school-payment-credentials/schools/:schoolId/:credentialId/activate',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const actor = await resolveAuthorizedActor(
          req,
          PERMISSIONS.schoolFinanceSettlementManage,
          true
        );
        await assertFeatureActive(service, actor);
        const versionNumber =
          typeof req.body?.versionNumber === 'number' ? req.body.versionNumber : undefined;
        const result = await service.activateConfiguration(
          actor,
          String(req.params.credentialId || ''),
          { versionNumber }
        );
        res.json({ success: true, data: result });
      } catch (err) {
        sendCredentialRouteError(req, res, err);
      }
    }
  );

  // 8. Rotate credentials (stages new encrypted/brokered version, preserves version history)
  router.post(
    '/school-payment-credentials/schools/:schoolId/:credentialId/rotate',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementManage),
    async (req: Request, res: Response) => {
      try {
        if (!enforceBodySizeGuard(req, res)) return;
        const service = requireService(res);
        if (!service) return;
        const actor = await resolveAuthorizedActor(
          req,
          PERMISSIONS.schoolFinanceSettlementManage,
          true
        );
        await assertFeatureActive(service, actor);
        if (!enforceWriteRateLimit(actor.tenantId, actor.schoolId)) {
          res.status(429).json({
            success: false,
            code: 'RATE_LIMITED',
            error: 'Too many rotation requests. Please wait before trying again.'
          });
          return;
        }
        const idempotencyKey = String(
          req.headers['idempotency-key'] || req.body?.idempotencyKey || ''
        ).trim() || undefined;
        const result = await service.rotateCredentials(
          actor,
          String(req.params.credentialId || ''),
          {
            credentials: req.body?.credentials,
            webhookSecret: req.body?.webhookSecret,
            providerAccountReference: req.body?.providerAccountReference,
            reason: req.body?.reason,
            idempotencyKey
          }
        );
        res.json({ success: true, data: result });
      } catch (err) {
        sendCredentialRouteError(req, res, err);
      }
    }
  );

  // 9. Controlled rollback to a verified non-revoked/non-compromised version
  router.post(
    '/school-payment-credentials/schools/:schoolId/:credentialId/rollback',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const actor = await resolveAuthorizedActor(
          req,
          PERMISSIONS.schoolFinanceSettlementManage,
          true
        );
        await assertFeatureActive(service, actor);
        const result = await service.rollbackVersion(
          actor,
          String(req.params.credentialId || ''),
          {
            targetVersionNumber: Number(req.body?.targetVersionNumber),
            reason: String(req.body?.reason || '')
          }
        );
        res.json({ success: true, data: result });
      } catch (err) {
        sendCredentialRouteError(req, res, err);
      }
    }
  );

  // 10. Suspend provider configuration locally in SCME
  router.post(
    '/school-payment-credentials/schools/:schoolId/:credentialId/suspend',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const actor = await resolveAuthorizedActor(
          req,
          PERMISSIONS.schoolFinanceSettlementManage,
          true
        );
        const result = await service.suspendConfiguration(
          actor,
          String(req.params.credentialId || ''),
          { reason: String(req.body?.reason || '') }
        );
        res.json({ success: true, data: result });
      } catch (err) {
        sendCredentialRouteError(req, res, err);
      }
    }
  );

  // 11. Revoke provider credentials locally in SCME
  router.post(
    '/school-payment-credentials/schools/:schoolId/:credentialId/revoke',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const actor = await resolveAuthorizedActor(
          req,
          PERMISSIONS.schoolFinanceSettlementManage,
          true
        );
        const result = await service.revokeConfiguration(
          actor,
          String(req.params.credentialId || ''),
          {
            reason: String(req.body?.reason || ''),
            markCompromised: Boolean(req.body?.markCompromised)
          }
        );
        res.json({ success: true, data: result });
      } catch (err) {
        sendCredentialRouteError(req, res, err);
      }
    }
  );

  // 12. Disconnect provider configuration locally in SCME
  router.post(
    '/school-payment-credentials/schools/:schoolId/:credentialId/disconnect',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.schoolFinanceSettlementManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const actor = await resolveAuthorizedActor(
          req,
          PERMISSIONS.schoolFinanceSettlementManage,
          true
        );
        const result = await service.disconnectProvider(
          actor,
          String(req.params.credentialId || ''),
          { reason: String(req.body?.reason || '') }
        );
        res.json({ success: true, data: result });
      } catch (err) {
        sendCredentialRouteError(req, res, err);
      }
    }
  );

  return router;
}
