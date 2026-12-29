/**
 * CS-IAM — Central Universal Identity & Access Governance Engine (Embedded within SCME)
 *
 * Governs the canonical human identity spine across Curriculum Server, Curriculum Flow (F0/SIRAT),
 * Teacher's Suite (Lesson Notes, F16, F17), and Institutional Authority — without becoming a
 * synchronous per-login bottleneck and without duplicating existing school-local or secret engines.
 *
 * Core Invariants:
 *  - CSUID is globally unique, opaque, non-semantic, CSPRNG-generated, permanent, immutable,
 *    and NEVER an authentication secret/credential.
 *  - Machine/service-account/workload identities are strictly rejected from the human CSUID registry.
 *  - Personal identity data is separated from school-local, institutional, and product records.
 *  - Email or name similarity NEVER triggers automatic identity merging.
 *  - Account linking requires unexpired, single-use proof-of-control tokens for the target CSUID.
 *  - Policy assertions are short-lived, signed, versioned, and immediately invalidated by
 *    revocation epoch bumps or emergency-deny flags.
 *  - Missing or ambiguous authorization policies ALWAYS fail closed (`deny`).
 *  - Audit logs strictly redact secrets, passwords, private keys, and raw bearer tokens.
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  AuthorizationDecision,
  AuthorizationEvaluationRequest,
  Csuid,
  ExistingUserMigrationPlan,
  IdentityAssuranceLevel,
  IdentityDomainLink,
  IdentityDomainType,
  IdentityPolicyRecord,
  IdentitySecurityAlert,
  IdentitySecurityAlertType,
  InstitutionalCustodyRecord,
  LegacyAccountInventoryEntry,
  MigrationPlanItem,
  SignedIdentityPolicyAssertion,
  TokenAudience,
  UnifiedIdentityAuditEvent,
  UniversalHumanIdentity,
  UniversalIdentityStatus,
  VerifiedEmailAssociation,
  ContextBoundAccessTokenClaims
} from '../../packages/shared-types/src/universalIdentity';
import type { IServerAuditBackend } from '../../src/services/tamperEvidentAuditService';
import type { CsIamPersistencePort, CsIamStateSnapshot } from './csIamDurableRepository';

export type CsIamErrorCode =
  | 'CSIAM_INVALID_INPUT'
  | 'CSIAM_MACHINE_IDENTITY_REJECTED'
  | 'CSIAM_DUPLICATE_VERIFIED_EMAIL'
  | 'CSIAM_IDENTITY_NOT_FOUND'
  | 'CSIAM_IDENTITY_NOT_ACTIVE'
  | 'CSIAM_CSUID_IMMUTABLE'
  | 'CSIAM_LINK_VERIFICATION_REQUIRED'
  | 'CSIAM_LINK_TOKEN_INVALID'
  | 'CSIAM_LINK_TOKEN_REUSED'
  | 'CSIAM_EMAIL_COLLISION_MANUAL_REVIEW'
  | 'CSIAM_POLICY_NOT_FOUND'
  | 'CSIAM_TOKEN_INVALID'
  | 'CSIAM_TOKEN_EXPIRED'
  | 'CSIAM_TOKEN_REVOKED'
  | 'CSIAM_TOKEN_REPLAYED'
  | 'CSIAM_TOKEN_AUDIENCE_MISMATCH'
  | 'CSIAM_TOKEN_TENANT_MISMATCH'
  | 'CSIAM_CUSTODY_UNAUTHORIZED'
  | 'CSIAM_CUSTODY_CONFLICT'
  | 'CSIAM_DELEGATION_INVALID'
  | 'CSIAM_ASSURANCE_INSUFFICIENT'
  | 'CSIAM_SIGNING_SECRET_UNCONFIGURED';

export class CsIamError extends Error {
  constructor(
    public readonly code: CsIamErrorCode,
    message: string,
    public readonly httpStatus = 403
  ) {
    super(message);
    this.name = 'CsIamError';
  }
}

const ASSURANCE_RANK: Record<IdentityAssuranceLevel, number> = {
  registered: 1,
  contact_verified: 2,
  identity_verified: 3,
  authority_verified: 4
};

const MACHINE_IDENTITY_PATTERNS: readonly RegExp[] = [
  /\.iam\.gserviceaccount\.com$/i,
  /^service[_-]?account[:/]/i,
  /^workload[:/]/i,
  /^system[:/]/i,
  /^bot[:/]/i,
  /^spiffe:\/\//i
];

const SENSITIVE_REDACTION_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /f0ts_v1\.[A-Za-z0-9._-]+/gi,
  /csiam_tok_v1\.[A-Za-z0-9._-]+/gi,
  /csiam_lnk_v1\.[A-Za-z0-9._-]+/gi,
  /scme_wba_v1\.[A-Za-z0-9._-]+/gi,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
  /(password|secret|private[_-]?key|api[_-]?key|token)\s*[:=]\s*["']?[^\s"',;]+/gi
];

export function redactSensitiveIdentityText(raw: string): string {
  let text = String(raw || '');
  for (const pattern of SENSITIVE_REDACTION_PATTERNS) {
    text = text.replace(pattern, '[REDACTED]');
  }
  return text;
}

export function normalizeCanonicalEmail(email: string): string {
  return String(email || '').trim().toLowerCase();
}

export function isMachineIdentityIdentifier(identifier: string): boolean {
  const trimmed = String(identifier || '').trim();
  if (!trimmed) return false;
  return MACHINE_IDENTITY_PATTERNS.some(re => re.test(trimmed));
}

export function isValidCsuidFormat(value: string): value is Csuid {
  return /^csuid_[0-9a-f]{32}$/.test(value);
}

export function generateOpaqueCsuid(): Csuid {
  // Pure CSPRNG 128-bit opaque identifier — zero email, name, school, role, or timestamp semantics
  return `csuid_${randomBytes(16).toString('hex')}` as Csuid;
}

function hmacSignBase64Url(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload, 'utf8').digest('base64url');
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function hashProofToken(raw: string): string {
  return createHmac('sha256', 'cs_iam_proof_digest_v1').update(raw, 'utf8').digest('hex');
}

interface PendingLinkProof {
  tokenHash: string;
  csuid: Csuid;
  domainType: IdentityDomainType;
  domainObjectId: string;
  tenantId: string | null;
  schoolId: string | null;
  applicationInstanceId: string | null;
  expiresAtMs: number;
  consumed: boolean;
}

const TOKEN_PREFIX = 'csiam_tok_v1.';
const LINK_TOKEN_PREFIX = 'csiam_lnk_v1.';
const DEFAULT_TOKEN_TTL_SECONDS = 300; // 5 minutes max default
const MAX_TOKEN_TTL_SECONDS = 900; // 15 minutes hard ceiling
const DEFAULT_POLICY_ASSERTION_TTL_SECONDS = 120; // short-lived PAP/PDP -> PEP assertion

export interface CsIamIdentityServiceOptions {
  signingSecret?: string;
  auditBackend?: IServerAuditBackend;
  persistencePort?: CsIamPersistencePort;
  nowFn?: () => number;
  failFastOnMissingSecret?: boolean;
}

export class CsIamIdentityService {
  private readonly signingSecret: string;
  private readonly signingSecretConfigured: boolean;
  private readonly auditBackend?: IServerAuditBackend;
  private readonly persistencePort?: CsIamPersistencePort;
  private readonly nowFn: () => number;

  private readonly identitiesByCsuid = new Map<Csuid, UniversalHumanIdentity>();
  private readonly csuidByVerifiedEmail = new Map<string, Csuid>();
  private readonly linksById = new Map<string, IdentityDomainLink>();
  private readonly linkIdsByCsuid = new Map<Csuid, string[]>();
  private readonly linkIdByDomainObject = new Map<string, string>();
  private readonly pendingLinkProofs = new Map<string, PendingLinkProof>();
  private readonly linkInFlightLocks = new Set<string>();

  private readonly policiesById = new Map<string, IdentityPolicyRecord>();
  private readonly emergencyDenyList = new Map<Csuid, { reason: string; appliedAt: string; appliedBy: string }>();
  private readonly revokedTokenJtis = new Set<string>();
  private readonly consumedNonces = new Map<string, number>();

  private readonly custodiesByInstitution = new Map<string, InstitutionalCustodyRecord>();
  private readonly custodyTransferLocks = new Set<string>();

  private readonly auditEvents: UnifiedIdentityAuditEvent[] = [];
  private readonly alerts: IdentitySecurityAlert[] = [];
  private readonly anomalyCounters = new Map<string, number[]>();

  constructor(options: CsIamIdentityServiceOptions = {}) {
    const envSecret =
      options.signingSecret?.trim() ||
      process.env.CS_IAM_SIGNING_SECRET?.trim() ||
      process.env.CONTROL_PLANE_SECRET?.trim();
    const hasValidSecret = Boolean(envSecret && envSecret.length >= 32);
    const isProd = process.env.NODE_ENV === 'production';
    const failFast = options.failFastOnMissingSecret ?? process.env.CS_IAM_FAIL_FAST_ON_BOOT === 'true';

    if (isProd && !hasValidSecret) {
      if (failFast) {
        throw new Error(
          'CsIamIdentityService requires CS_IAM_SIGNING_SECRET or CONTROL_PLANE_SECRET (>= 32 chars) in production.'
        );
      }
      console.error(
        '[CS-IAM] Signing secret is not configured (fail-closed active): set CS_IAM_SIGNING_SECRET or CONTROL_PLANE_SECRET (>= 32 chars) in production to enable CS-IAM token signing/verification.'
      );
      this.signingSecretConfigured = false;
      this.signingSecret = randomBytes(32).toString('hex');
    } else {
      this.signingSecretConfigured = true;
      this.signingSecret = hasValidSecret ? envSecret! : randomBytes(32).toString('hex');
    }
    this.auditBackend = options.auditBackend;
    this.persistencePort = options.persistencePort;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  isSigningSecretConfigured(): boolean {
    return this.signingSecretConfigured;
  }

  private requireSigningSecret(): string {
    if (!this.signingSecretConfigured) {
      throw new CsIamError(
        'CSIAM_SIGNING_SECRET_UNCONFIGURED',
        'CS-IAM token signing is unavailable until CS_IAM_SIGNING_SECRET or CONTROL_PLANE_SECRET (>= 32 chars) is configured.',
        503
      );
    }
    return this.signingSecret;
  }

  private nowIso(): string {
    return new Date(this.nowFn()).toISOString();
  }

  private emitAudit(
    event: Omit<UnifiedIdentityAuditEvent, 'eventId' | 'timestamp' | 'redactedDetails' | 'correlationId'> & {
      details: string;
      correlationId?: string | null;
    }
  ): void {
    const record: UnifiedIdentityAuditEvent = {
      eventId: `csiam_evt_${randomUUID()}`,
      timestamp: this.nowIso(),
      action: event.action,
      actorSubjectId: event.actorSubjectId,
      actorKind: event.actorKind,
      targetCsuid: event.targetCsuid,
      tenantId: event.tenantId,
      resourceType: event.resourceType,
      resourceId: event.resourceId,
      outcome: event.outcome,
      reasonCode: event.reasonCode,
      redactedDetails: redactSensitiveIdentityText(event.details),
      correlationId: event.correlationId ?? null
    };
    this.auditEvents.push(record);

    if (this.auditBackend) {
      this.auditBackend.logPlatformAction({
        actor: event.actorSubjectId || 'system',
        actorId: event.actorSubjectId || 'system',
        actorRole: event.actorKind,
        action: event.action,
        target: event.resourceId,
        result: event.outcome === 'allowed' ? 'SUCCESS' : 'BLOCKED',
        details: record.redactedDetails,
        tenantId: event.tenantId ?? undefined,
        resourceType: event.resourceType,
        resourceId: event.resourceId,
        outcome: event.outcome === 'allowed' ? 'SUCCESS' : 'BLOCKED',
        reason: event.reasonCode,
        correlationId: event.correlationId ?? undefined
      });
    }
  }

  private recordSecurityAlert(input: {
    alertType: IdentitySecurityAlertType;
    severity: 'medium' | 'high' | 'critical';
    actorSubjectId: string | null;
    targetTenantId: string | null;
    targetResourceId: string | null;
    summary: string;
    threshold?: number;
    windowMs?: number;
    metadata?: Record<string, string | number | boolean | null>;
  }): IdentitySecurityAlert | null {
    const now = this.nowFn();
    const windowMs = input.windowMs ?? 15 * 60 * 1000;
    const threshold = input.threshold ?? 1;
    const key = `${input.alertType}:${input.actorSubjectId || 'anon'}:${input.targetTenantId || 'global'}`;
    const recent = (this.anomalyCounters.get(key) || []).filter(ts => now - ts < windowMs);
    recent.push(now);
    this.anomalyCounters.set(key, recent);

    if (recent.length < threshold) {
      return null;
    }

    const alert: IdentitySecurityAlert = {
      alertId: `csiam_alrt_${randomUUID()}`,
      alertType: input.alertType,
      severity: input.severity,
      actorSubjectId: input.actorSubjectId,
      targetTenantId: input.targetTenantId,
      targetResourceId: input.targetResourceId,
      summary: redactSensitiveIdentityText(input.summary),
      occurrenceCount: recent.length,
      triggeredAt: new Date(now).toISOString(),
      metadata: input.metadata ?? {}
    };
    this.alerts.push(alert);
    return alert;
  }

  // ---------------------------------------------------------------------------
  // 1. UNIVERSAL HUMAN IDENTITY LIFECYCLE (CSUID REGISTRY)
  // ---------------------------------------------------------------------------

  registerHumanIdentity(input: {
    fullName: string;
    email?: string | null;
    emailVerified?: boolean;
    emailVerificationMethod?: VerifiedEmailAssociation['verificationMethod'];
    emailProofReference?: string | null;
    phoneNumber?: string | null;
    mfaEnabled?: boolean;
    preferredLocale?: string;
    subjectKind?: string;
    principalIdentifierHint?: string | null;
  }): UniversalHumanIdentity {
    // Reject machine/service-account/workload identities from the human CSUID registry
    if (
      (input.subjectKind && input.subjectKind !== 'human') ||
      (input.principalIdentifierHint && isMachineIdentityIdentifier(input.principalIdentifierHint)) ||
      (input.email && isMachineIdentityIdentifier(input.email))
    ) {
      this.recordSecurityAlert({
        alertType: 'machine_identity_misuse',
        severity: 'high',
        actorSubjectId: input.principalIdentifierHint || input.email || null,
        targetTenantId: null,
        targetResourceId: 'csuid_registry',
        summary: 'Rejected attempt to register a machine/workload identity in the human CSUID registry.'
      });
      this.emitAudit({
        action: 'csiam.identity.register',
        actorSubjectId: input.principalIdentifierHint || null,
        actorKind: 'service',
        targetCsuid: null,
        tenantId: null,
        resourceType: 'universal_identity',
        resourceId: 'csuid_registry',
        outcome: 'denied',
        reasonCode: 'MACHINE_IDENTITY_REJECTED',
        details: 'Machine and service-account principals cannot receive human CSUIDs.'
      });
      throw new CsIamError(
        'CSIAM_MACHINE_IDENTITY_REJECTED',
        'Machine, workload, and service-account identities must not be registered in the human CSUID registry.',
        400
      );
    }

    const fullName = String(input.fullName || '').trim();
    if (!fullName) {
      throw new CsIamError('CSIAM_INVALID_INPUT', 'fullName is required to create a universal human identity.', 400);
    }

    const now = this.nowIso();
    const verifiedEmails: VerifiedEmailAssociation[] = [];
    let assuranceLevel: IdentityAssuranceLevel = 'registered';

    if (input.email) {
      const normalized = normalizeCanonicalEmail(input.email);
      if (!normalized.includes('@')) {
        throw new CsIamError('CSIAM_INVALID_INPUT', 'Valid email address is required.', 400);
      }
      if (input.emailVerified) {
        if (this.csuidByVerifiedEmail.has(normalized)) {
          // Never auto-merge on email match — fail closed and require explicit verified linking flow
          this.recordSecurityAlert({
            alertType: 'unauthorized_linking_attempt',
            severity: 'medium',
            actorSubjectId: null,
            targetTenantId: null,
            targetResourceId: 'csuid_registry',
            summary: 'Duplicate verified email registration blocked without auto-merge.'
          });
          throw new CsIamError(
            'CSIAM_DUPLICATE_VERIFIED_EMAIL',
            'A verified universal identity already exists for this email. Use the verified account-linking workflow instead of duplicating or auto-merging.',
            409
          );
        }
        verifiedEmails.push({
          emailNormalized: normalized,
          isPrimary: true,
          verifiedAt: now,
          verificationMethod: input.emailVerificationMethod ?? 'email_otp',
          proofReference: input.emailProofReference?.trim() || `proof_${randomUUID()}`
        });
        assuranceLevel = 'contact_verified';
      }
    }

    let csuid = generateOpaqueCsuid();
    while (this.identitiesByCsuid.has(csuid)) {
      csuid = generateOpaqueCsuid();
    }

    const identity: UniversalHumanIdentity = {
      csuid,
      subjectKind: 'human',
      status: 'active',
      assuranceLevel,
      personalProfile: {
        fullName,
        phoneNumber: input.phoneNumber?.trim() || null,
        mfaEnabled: Boolean(input.mfaEnabled),
        preferredLocale: input.preferredLocale?.trim() || 'en-NG'
      },
      verifiedEmails,
      revocationEpoch: 1,
      createdAt: now,
      updatedAt: now,
      suspendedAt: null,
      suspensionReason: null,
      deactivatedAt: null
    };

    this.identitiesByCsuid.set(csuid, identity);
    for (const v of verifiedEmails) {
      this.csuidByVerifiedEmail.set(v.emailNormalized, csuid);
    }

    this.emitAudit({
      action: 'csiam.identity.register',
      actorSubjectId: csuid,
      actorKind: 'human',
      targetCsuid: csuid,
      tenantId: null,
      resourceType: 'universal_identity',
      resourceId: csuid,
      outcome: 'allowed',
      reasonCode: 'CSUID_CREATED',
      details: `Created immutable universal human identity with assurance '${assuranceLevel}'.`
    });

    return this.cloneIdentity(identity);
  }

  getIdentity(csuid: string): UniversalHumanIdentity | null {
    if (!isValidCsuidFormat(csuid)) return null;
    const identity = this.identitiesByCsuid.get(csuid);
    return identity ? this.cloneIdentity(identity) : null;
  }

  resolveByVerifiedEmail(email: string): UniversalHumanIdentity | null {
    const csuid = this.csuidByVerifiedEmail.get(normalizeCanonicalEmail(email));
    if (!csuid) return null;
    return this.getIdentity(csuid);
  }

  updatePersonalProfile(
    csuid: Csuid,
    patch: {
      csuid?: string;
      fullName?: string;
      phoneNumber?: string | null;
      mfaEnabled?: boolean;
      preferredLocale?: string;
    }
  ): UniversalHumanIdentity {
    if (patch.csuid && patch.csuid !== csuid) {
      throw new CsIamError('CSIAM_CSUID_IMMUTABLE', 'CSUID is permanent and immutable and cannot be changed.', 400);
    }
    const identity = this.requireActiveIdentity(csuid);
    if (patch.fullName !== undefined) {
      const next = String(patch.fullName).trim();
      if (!next) throw new CsIamError('CSIAM_INVALID_INPUT', 'fullName cannot be empty.', 400);
      identity.personalProfile.fullName = next;
    }
    if (patch.phoneNumber !== undefined) {
      identity.personalProfile.phoneNumber = patch.phoneNumber?.trim() || null;
    }
    if (patch.mfaEnabled !== undefined) {
      identity.personalProfile.mfaEnabled = Boolean(patch.mfaEnabled);
    }
    if (patch.preferredLocale !== undefined) {
      identity.personalProfile.preferredLocale = patch.preferredLocale.trim() || 'en-NG';
    }
    identity.updatedAt = this.nowIso();
    return this.cloneIdentity(identity);
  }

  associateVerifiedEmail(input: {
    csuid: Csuid;
    email: string;
    verificationMethod: VerifiedEmailAssociation['verificationMethod'];
    proofReference: string;
    setAsPrimary?: boolean;
  }): UniversalHumanIdentity {
    const identity = this.requireActiveIdentity(input.csuid);
    const normalized = normalizeCanonicalEmail(input.email);
    if (!normalized.includes('@') || !input.proofReference?.trim()) {
      throw new CsIamError(
        'CSIAM_INVALID_INPUT',
        'Valid email and verification proofReference are required.',
        400
      );
    }
    const existingOwner = this.csuidByVerifiedEmail.get(normalized);
    if (existingOwner && existingOwner !== input.csuid) {
      this.recordSecurityAlert({
        alertType: 'unauthorized_linking_attempt',
        severity: 'high',
        actorSubjectId: input.csuid,
        targetTenantId: null,
        targetResourceId: normalized,
        summary: 'Blocked email association collision against another existing CSUID (no auto-merge).'
      });
      throw new CsIamError(
        'CSIAM_EMAIL_COLLISION_MANUAL_REVIEW',
        'Email is already verified under a different CSUID. Automatic merging is prohibited.',
        409
      );
    }

    const now = this.nowIso();
    const existingEntry = identity.verifiedEmails.find(e => e.emailNormalized === normalized);
    if (!existingEntry) {
      const makePrimary = Boolean(input.setAsPrimary) || identity.verifiedEmails.length === 0;
      if (makePrimary) {
        for (const e of identity.verifiedEmails) e.isPrimary = false;
      }
      identity.verifiedEmails.push({
        emailNormalized: normalized,
        isPrimary: makePrimary,
        verifiedAt: now,
        verificationMethod: input.verificationMethod,
        proofReference: input.proofReference.trim()
      });
      this.csuidByVerifiedEmail.set(normalized, input.csuid);
    } else if (input.setAsPrimary) {
      for (const e of identity.verifiedEmails) e.isPrimary = e.emailNormalized === normalized;
    }

    if (ASSURANCE_RANK[identity.assuranceLevel] < ASSURANCE_RANK.contact_verified) {
      identity.assuranceLevel = 'contact_verified';
    }
    identity.updatedAt = now;
    this.emitAudit({
      action: 'csiam.identity.email_verified',
      actorSubjectId: input.csuid,
      actorKind: 'human',
      targetCsuid: input.csuid,
      tenantId: null,
      resourceType: 'universal_identity',
      resourceId: input.csuid,
      outcome: 'allowed',
      reasonCode: 'EMAIL_VERIFIED_ASSOCIATED',
      details: `Associated verified email via ${input.verificationMethod}.`
    });
    return this.cloneIdentity(identity);
  }

  elevateAssuranceLevel(
    csuid: Csuid,
    nextLevel: IdentityAssuranceLevel,
    proofReference: string,
    actorSubjectId: string
  ): UniversalHumanIdentity {
    const identity = this.requireActiveIdentity(csuid);
    if (!proofReference?.trim()) {
      throw new CsIamError('CSIAM_INVALID_INPUT', 'Verification proof reference is required.', 400);
    }
    if (ASSURANCE_RANK[nextLevel] > ASSURANCE_RANK[identity.assuranceLevel]) {
      identity.assuranceLevel = nextLevel;
      identity.updatedAt = this.nowIso();
      this.emitAudit({
        action: 'csiam.identity.assurance_elevated',
        actorSubjectId,
        actorKind: 'system',
        targetCsuid: csuid,
        tenantId: null,
        resourceType: 'universal_identity',
        resourceId: csuid,
        outcome: 'allowed',
        reasonCode: `ASSURANCE_${nextLevel.toUpperCase()}`,
        details: `Elevated assurance level to '${nextLevel}' with verified proof.`
      });
    }
    return this.cloneIdentity(identity);
  }

  suspendIdentity(csuid: Csuid, reason: string, actorSubjectId: string, emergencyDeny = true): UniversalHumanIdentity {
    const identity = this.identitiesByCsuid.get(csuid);
    if (!identity) throw new CsIamError('CSIAM_IDENTITY_NOT_FOUND', 'CSUID not found.', 404);
    const now = this.nowIso();
    identity.status = 'suspended';
    identity.suspendedAt = now;
    identity.suspensionReason = reason.trim() || 'Administrative suspension';
    identity.revocationEpoch += 1;
    identity.updatedAt = now;

    if (emergencyDeny) {
      this.emergencyDenyList.set(csuid, {
        reason: identity.suspensionReason,
        appliedAt: now,
        appliedBy: actorSubjectId
      });
    }

    this.emitAudit({
      action: 'csiam.identity.suspended',
      actorSubjectId,
      actorKind: 'human',
      targetCsuid: csuid,
      tenantId: null,
      resourceType: 'universal_identity',
      resourceId: csuid,
      outcome: 'allowed',
      reasonCode: emergencyDeny ? 'SUSPENDED_EMERGENCY_DENY' : 'SUSPENDED',
      details: `Suspended identity and bumped revocation epoch to ${identity.revocationEpoch}.`
    });
    return this.cloneIdentity(identity);
  }

  reactivateIdentity(csuid: Csuid, reason: string, actorSubjectId: string): UniversalHumanIdentity {
    const identity = this.identitiesByCsuid.get(csuid);
    if (!identity) throw new CsIamError('CSIAM_IDENTITY_NOT_FOUND', 'CSUID not found.', 404);
    if (identity.status === 'deactivated') {
      throw new CsIamError('CSIAM_IDENTITY_NOT_ACTIVE', 'Deactivated identities cannot be reactivated.', 409);
    }
    identity.status = 'active';
    identity.suspendedAt = null;
    identity.suspensionReason = null;
    identity.updatedAt = this.nowIso();
    this.emergencyDenyList.delete(csuid);

    this.emitAudit({
      action: 'csiam.identity.reactivated',
      actorSubjectId,
      actorKind: 'human',
      targetCsuid: csuid,
      tenantId: null,
      resourceType: 'universal_identity',
      resourceId: csuid,
      outcome: 'allowed',
      reasonCode: 'REACTIVATED',
      details: `Reactivated identity: ${reason.trim() || 'cleared'}.`
    });
    return this.cloneIdentity(identity);
  }

  deactivateIdentity(csuid: Csuid, reason: string, actorSubjectId: string): UniversalHumanIdentity {
    const identity = this.identitiesByCsuid.get(csuid);
    if (!identity) throw new CsIamError('CSIAM_IDENTITY_NOT_FOUND', 'CSUID not found.', 404);
    const now = this.nowIso();
    identity.status = 'deactivated';
    identity.deactivatedAt = now;
    identity.suspensionReason = reason.trim() || 'Deactivated';
    identity.revocationEpoch += 1;
    identity.updatedAt = now;
    this.emergencyDenyList.set(csuid, {
      reason: identity.suspensionReason,
      appliedAt: now,
      appliedBy: actorSubjectId
    });
    return this.cloneIdentity(identity);
  }

  // ---------------------------------------------------------------------------
  // 2. VERIFIED ACCOUNT LINKING & DOMAIN REFERENCES (NO UNVERIFIED AUTO-MERGE)
  // ---------------------------------------------------------------------------

  issueVerifiedLinkProofToken(input: {
    csuid: Csuid;
    domainType: IdentityDomainType;
    domainObjectId: string;
    tenantId?: string | null;
    schoolId?: string | null;
    applicationInstanceId?: string | null;
    ttlSeconds?: number;
  }): { linkToken: string; expiresAt: string } {
    this.requireActiveIdentity(input.csuid);
    const raw = `${LINK_TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`;
    const ttlMs = Math.max(30, Math.min(600, input.ttlSeconds ?? 300)) * 1000;
    const expiresAtMs = this.nowFn() + ttlMs;
    this.pendingLinkProofs.set(hashProofToken(raw), {
      tokenHash: hashProofToken(raw),
      csuid: input.csuid,
      domainType: input.domainType,
      domainObjectId: input.domainObjectId.trim(),
      tenantId: input.tenantId?.trim() || null,
      schoolId: input.schoolId?.trim() || null,
      applicationInstanceId: input.applicationInstanceId?.trim() || null,
      expiresAtMs,
      consumed: false
    });
    return { linkToken: raw, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  linkDomainAccountWithProof(input: {
    csuid: Csuid;
    domainType: IdentityDomainType;
    domainObjectId: string;
    linkToken: string;
    tenantId?: string | null;
    schoolId?: string | null;
    applicationInstanceId?: string | null;
    roleCode?: string | null;
    actorSubjectId: string;
  }): IdentityDomainLink {
    const domainKey = `${input.domainType}:${input.tenantId || 'global'}:${input.domainObjectId.trim()}`;
    if (this.linkInFlightLocks.has(domainKey)) {
      throw new CsIamError(
        'CSIAM_LINK_TOKEN_REUSED',
        'A concurrent linking operation is already in progress for this domain account.',
        409
      );
    }
    this.linkInFlightLocks.add(domainKey);
    try {
      this.requireActiveIdentity(input.csuid);

      if (!input.linkToken || !input.linkToken.startsWith(LINK_TOKEN_PREFIX)) {
        this.recordSecurityAlert({
          alertType: 'unauthorized_linking_attempt',
          severity: 'high',
          actorSubjectId: input.actorSubjectId,
          targetTenantId: input.tenantId ?? null,
          targetResourceId: input.domainObjectId,
          summary: 'Attempted account linking without a valid proof-of-control token.'
        });
        throw new CsIamError(
          'CSIAM_LINK_VERIFICATION_REQUIRED',
          'Verified proof-of-control token is required to link accounts to a CSUID.',
          403
        );
      }

      const proof = this.pendingLinkProofs.get(hashProofToken(input.linkToken));
      if (!proof || proof.consumed || proof.expiresAtMs <= this.nowFn()) {
        this.recordSecurityAlert({
          alertType: 'unauthorized_linking_attempt',
          severity: 'high',
          actorSubjectId: input.actorSubjectId,
          targetTenantId: input.tenantId ?? null,
          targetResourceId: input.domainObjectId,
          summary: 'Attempted account linking with invalid, expired, or reused link proof token.'
        });
        throw new CsIamError(
          proof?.consumed ? 'CSIAM_LINK_TOKEN_REUSED' : 'CSIAM_LINK_TOKEN_INVALID',
          'Link proof token is invalid, expired, or already used.',
          403
        );
      }

      if (
        proof.csuid !== input.csuid ||
        proof.domainType !== input.domainType ||
        proof.domainObjectId !== input.domainObjectId.trim() ||
        (proof.tenantId || null) !== (input.tenantId?.trim() || null)
      ) {
        this.recordSecurityAlert({
          alertType: 'unauthorized_linking_attempt',
          severity: 'critical',
          actorSubjectId: input.actorSubjectId,
          targetTenantId: input.tenantId ?? null,
          targetResourceId: input.domainObjectId,
          summary: 'Link proof token scope mismatch detected during identity linking.'
        });
        throw new CsIamError(
          'CSIAM_LINK_TOKEN_INVALID',
          'Link proof token does not match the target CSUID, domain, or tenant.',
          403
        );
      }

      const existingLinkId = this.linkIdByDomainObject.get(domainKey);
      if (existingLinkId) {
        const existing = this.linksById.get(existingLinkId)!;
        if (existing.csuid !== input.csuid && existing.status === 'active') {
          throw new CsIamError(
            'CSIAM_EMAIL_COLLISION_MANUAL_REVIEW',
            'Domain account is already actively linked to a different CSUID.',
            409
          );
        }
      }

      proof.consumed = true;
      const now = this.nowIso();
      const link: IdentityDomainLink = {
        linkId: `link_${randomUUID()}`,
        csuid: input.csuid,
        domainType: input.domainType,
        tenantId: input.tenantId?.trim() || null,
        schoolId: input.schoolId?.trim() || null,
        applicationInstanceId: input.applicationInstanceId?.trim() || null,
        domainObjectId: input.domainObjectId.trim(),
        roleCode: input.roleCode?.trim() || null,
        status: 'active',
        verificationProofRef: proof.tokenHash.slice(0, 16),
        linkedAt: now,
        revokedAt: null,
        revocationReason: null
      };

      this.linksById.set(link.linkId, link);
      this.linkIdByDomainObject.set(domainKey, link.linkId);
      const list = this.linkIdsByCsuid.get(input.csuid) || [];
      list.push(link.linkId);
      this.linkIdsByCsuid.set(input.csuid, list);

      this.emitAudit({
        action: 'csiam.identity.domain_linked',
        actorSubjectId: input.actorSubjectId,
        actorKind: 'human',
        targetCsuid: input.csuid,
        tenantId: link.tenantId,
        resourceType: link.domainType,
        resourceId: link.domainObjectId,
        outcome: 'allowed',
        reasonCode: 'DOMAIN_LINK_VERIFIED',
        details: `Verified link created between ${input.csuid} and ${link.domainType}:${link.domainObjectId}.`
      });
      return { ...link };
    } finally {
      this.linkInFlightLocks.delete(domainKey);
    }
  }

  /**
   * Revokes ONLY the specified domain link (e.g., School A departure).
   * Never deletes the CSUID, never revokes School B memberships, and never revokes Teacher's Suite.
   */
  revokeDomainLink(input: {
    csuid: Csuid;
    domainType: IdentityDomainType;
    tenantId?: string | null;
    domainObjectId?: string | null;
    reason: string;
    actorSubjectId: string;
  }): number {
    const ids = this.linkIdsByCsuid.get(input.csuid) || [];
    const now = this.nowIso();
    let count = 0;
    for (const id of ids) {
      const link = this.linksById.get(id);
      if (!link || link.status === 'revoked') continue;
      if (link.domainType !== input.domainType) continue;
      if (input.tenantId !== undefined && link.tenantId !== (input.tenantId || null)) continue;
      if (input.domainObjectId && link.domainObjectId !== input.domainObjectId) continue;
      link.status = 'revoked';
      link.revokedAt = now;
      link.revocationReason = input.reason.trim() || 'Domain link revoked';
      count += 1;
    }

    if (count > 0) {
      this.emitAudit({
        action: 'csiam.identity.domain_link_revoked',
        actorSubjectId: input.actorSubjectId,
        actorKind: 'human',
        targetCsuid: input.csuid,
        tenantId: input.tenantId ?? null,
        resourceType: input.domainType,
        resourceId: input.domainObjectId || input.tenantId || input.csuid,
        outcome: 'allowed',
        reasonCode: 'DOMAIN_LINK_REVOKED_ISOLATED',
        details: `Revoked ${count} ${input.domainType} link(s) while preserving CSUID and unrelated domain links.`
      });
    }
    return count;
  }

  listDomainLinks(csuid: Csuid, filter?: { domainType?: IdentityDomainType; activeOnly?: boolean }): IdentityDomainLink[] {
    const ids = this.linkIdsByCsuid.get(csuid) || [];
    return ids
      .map(id => this.linksById.get(id)!)
      .filter(Boolean)
      .filter(link => (!filter?.domainType || link.domainType === filter.domainType))
      .filter(link => (!filter?.activeOnly || link.status === 'active'))
      .map(link => ({ ...link }));
  }

  // ---------------------------------------------------------------------------
  // 3. PAP/PDP POLICY VERSIONING & SHORT-LIVED SIGNED ASSERTIONS
  // ---------------------------------------------------------------------------

  registerPolicy(input: Omit<IdentityPolicyRecord, 'policyId' | 'status' | 'createdAt'>): IdentityPolicyRecord {
    const policyId = `pol_${randomUUID()}`;
    const policy: IdentityPolicyRecord = {
      ...input,
      policyId,
      allowedActions: [...input.allowedActions],
      deniedActions: [...input.deniedActions],
      conditions: { ...input.conditions },
      status: 'active',
      createdAt: this.nowIso()
    };
    this.policiesById.set(policyId, policy);
    this.emitAudit({
      action: 'csiam.policy.registered',
      actorSubjectId: input.createdBy,
      actorKind: 'human',
      targetCsuid: input.subjectCsuid,
      tenantId: input.tenantId,
      resourceType: 'identity_policy',
      resourceId: policyId,
      outcome: 'allowed',
      reasonCode: 'POLICY_VERSION_CREATED',
      details: `Registered policy v${policy.version} for ${policy.domainType}/${policy.resourceType}.`
    });
    return { ...policy };
  }

  revokePolicy(policyId: string, actorSubjectId: string, reason: string): IdentityPolicyRecord {
    const policy = this.policiesById.get(policyId);
    if (!policy) throw new CsIamError('CSIAM_POLICY_NOT_FOUND', 'Policy not found.', 404);
    policy.status = 'revoked';
    this.emitAudit({
      action: 'csiam.policy.revoked',
      actorSubjectId,
      actorKind: 'human',
      targetCsuid: policy.subjectCsuid,
      tenantId: policy.tenantId,
      resourceType: 'identity_policy',
      resourceId: policyId,
      outcome: 'allowed',
      reasonCode: 'POLICY_REVOKED',
      details: `Revoked policy ${policyId}: ${reason}`
    });
    return { ...policy };
  }

  issueSignedPolicyAssertion(input: {
    csuid: Csuid;
    policyVersion: number;
    ttlSeconds?: number;
  }): SignedIdentityPolicyAssertion {
    const identity = this.identitiesByCsuid.get(input.csuid);
    if (!identity) throw new CsIamError('CSIAM_IDENTITY_NOT_FOUND', 'CSUID not found.', 404);
    const nowMs = this.nowFn();
    const ttlSec = Math.max(15, Math.min(300, input.ttlSeconds ?? DEFAULT_POLICY_ASSERTION_TTL_SECONDS));
    const emergencyEntry = this.emergencyDenyList.get(input.csuid);

    const payload: Omit<SignedIdentityPolicyAssertion, 'signature'> = {
      assertionId: `asrt_${randomUUID()}`,
      csuid: input.csuid,
      policyVersion: input.policyVersion,
      revocationEpoch: identity.revocationEpoch,
      identityStatus: identity.status,
      assuranceLevel: identity.assuranceLevel,
      emergencyDeny: Boolean(emergencyEntry),
      emergencyDenyReason: emergencyEntry?.reason ?? null,
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlSec * 1000).toISOString()
    };
    const signature = hmacSignBase64Url(JSON.stringify(payload), this.requireSigningSecret());
    return { ...payload, signature };
  }

  verifySignedPolicyAssertion(assertion: SignedIdentityPolicyAssertion): { valid: boolean; reasonCode: string } {
    if (!this.signingSecretConfigured) {
      return { valid: false, reasonCode: 'POLICY_ASSERTION_SIGNING_UNCONFIGURED' };
    }
    const { signature, ...payload } = assertion;
    const expected = hmacSignBase64Url(JSON.stringify(payload), this.signingSecret);
    if (!constantTimeEquals(signature || '', expected)) {
      return { valid: false, reasonCode: 'POLICY_ASSERTION_SIGNATURE_INVALID' };
    }
    if (new Date(assertion.expiresAt).getTime() <= this.nowFn()) {
      return { valid: false, reasonCode: 'POLICY_ASSERTION_EXPIRED' };
    }
    if (assertion.emergencyDeny || this.emergencyDenyList.has(assertion.csuid)) {
      return { valid: false, reasonCode: 'POLICY_ASSERTION_EMERGENCY_DENY' };
    }
    const current = this.identitiesByCsuid.get(assertion.csuid);
    if (!current || current.status !== 'active') {
      return { valid: false, reasonCode: 'POLICY_ASSERTION_IDENTITY_NOT_ACTIVE' };
    }
    if (assertion.revocationEpoch < current.revocationEpoch) {
      return { valid: false, reasonCode: 'POLICY_ASSERTION_EPOCH_REVOKED' };
    }
    return { valid: true, reasonCode: 'POLICY_ASSERTION_VALID' };
  }

  // ---------------------------------------------------------------------------
  // 4. CONTEXT-BOUND, AUDIENCE-RESTRICTED, SHORT-LIVED ACCESS TOKENS (sub=CSUID)
  // ---------------------------------------------------------------------------

  issueContextBoundToken(input: {
    csuid: Csuid;
    audience: TokenAudience;
    tenantId?: string | null;
    schoolId?: string | null;
    applicationInstanceId?: string | null;
    membershipId?: string | null;
    workspaceId?: string | null;
    scope: string[];
    policyVersion: number;
    ttlSeconds?: number;
    nonce?: string;
  }): { token: string; claims: ContextBoundAccessTokenClaims } {
    const identity = this.requireActiveIdentity(input.csuid);
    const nowSec = Math.floor(this.nowFn() / 1000);
    const ttlSec = Math.max(30, Math.min(MAX_TOKEN_TTL_SECONDS, input.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS));

    // School API tokens MUST carry tenant binding
    if (input.audience === 'curriculum_flow_school_api' && !input.tenantId) {
      throw new CsIamError(
        'CSIAM_INVALID_INPUT',
        'School API access tokens require explicit tenantId binding.',
        400
      );
    }

    const claims: ContextBoundAccessTokenClaims = {
      sub: input.csuid,
      aud: input.audience,
      iss: 'curriculum_server_cs_iam',
      jti: `jti_${randomUUID()}`,
      nonce: input.nonce,
      tenant_id: input.tenantId?.trim() || null,
      school_id: input.schoolId?.trim() || null,
      application_instance_id: input.applicationInstanceId?.trim() || null,
      membership_id: input.membershipId?.trim() || null,
      workspace_id: input.workspaceId?.trim() || null,
      scope: [...new Set(input.scope.map(s => s.trim()).filter(Boolean))],
      assurance_level: identity.assuranceLevel,
      policy_version: input.policyVersion,
      revocation_epoch: identity.revocationEpoch,
      auth_time: nowSec,
      iat: nowSec,
      exp: nowSec + ttlSec
    };

    const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
    const sig = hmacSignBase64Url(encoded, this.requireSigningSecret());
    return { token: `${TOKEN_PREFIX}${encoded}.${sig}`, claims };
  }

  verifyContextBoundToken(input: {
    token: string;
    expectedAudience: TokenAudience;
    expectedTenantId?: string | null;
    enforceSingleUseNonce?: boolean;
  }): ContextBoundAccessTokenClaims {
    if (!input.token || !input.token.startsWith(TOKEN_PREFIX)) {
      this.recordSecurityAlert({
        alertType: 'suspicious_token_use',
        severity: 'medium',
        actorSubjectId: null,
        targetTenantId: input.expectedTenantId ?? null,
        targetResourceId: input.expectedAudience,
        summary: 'Presented malformed or missing context-bound access token.'
      });
      throw new CsIamError('CSIAM_TOKEN_INVALID', 'Access token is missing or malformed.', 401);
    }
    const body = input.token.slice(TOKEN_PREFIX.length);
    const dotIdx = body.indexOf('.');
    if (dotIdx <= 0) {
      throw new CsIamError('CSIAM_TOKEN_INVALID', 'Access token structure is invalid.', 401);
    }
    const encoded = body.slice(0, dotIdx);
    const providedSig = body.slice(dotIdx + 1);
    const expectedSig = hmacSignBase64Url(encoded, this.requireSigningSecret());
    if (!constantTimeEquals(providedSig, expectedSig)) {
      this.recordSecurityAlert({
        alertType: 'suspicious_token_use',
        severity: 'critical',
        actorSubjectId: null,
        targetTenantId: input.expectedTenantId ?? null,
        targetResourceId: input.expectedAudience,
        summary: 'Rejected tampered context-bound token signature.'
      });
      throw new CsIamError('CSIAM_TOKEN_INVALID', 'Access token signature verification failed.', 401);
    }

    let claims: ContextBoundAccessTokenClaims;
    try {
      claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as ContextBoundAccessTokenClaims;
    } catch {
      throw new CsIamError('CSIAM_TOKEN_INVALID', 'Access token payload cannot be parsed.', 401);
    }

    if (claims.iss !== 'curriculum_server_cs_iam' || !isValidCsuidFormat(claims.sub)) {
      throw new CsIamError('CSIAM_TOKEN_INVALID', 'Access token issuer or subject CSUID is invalid.', 401);
    }

    const nowSec = Math.floor(this.nowFn() / 1000);
    if (claims.exp <= nowSec) {
      throw new CsIamError('CSIAM_TOKEN_EXPIRED', 'Access token has expired.', 401);
    }

    if (this.revokedTokenJtis.has(claims.jti)) {
      throw new CsIamError('CSIAM_TOKEN_REVOKED', 'Access token has been revoked.', 401);
    }

    const identity = this.identitiesByCsuid.get(claims.sub);
    if (!identity || identity.status !== 'active' || this.emergencyDenyList.has(claims.sub)) {
      throw new CsIamError('CSIAM_TOKEN_REVOKED', 'Identity associated with token is not active.', 403);
    }
    if (claims.revocation_epoch < identity.revocationEpoch) {
      throw new CsIamError('CSIAM_TOKEN_REVOKED', 'Access token invalidated by identity revocation epoch bump.', 401);
    }

    if (claims.aud !== input.expectedAudience) {
      this.recordSecurityAlert({
        alertType: 'cross_tenant_access_attempt',
        severity: 'high',
        actorSubjectId: claims.sub,
        targetTenantId: input.expectedTenantId ?? null,
        targetResourceId: input.expectedAudience,
        summary: `Blocked cross-audience token replay (${claims.aud} -> ${input.expectedAudience}).`
      });
      throw new CsIamError(
        'CSIAM_TOKEN_AUDIENCE_MISMATCH',
        'Access token is not valid for this service audience.',
        403
      );
    }

    if (input.expectedTenantId && claims.tenant_id !== input.expectedTenantId) {
      this.recordSecurityAlert({
        alertType: 'cross_tenant_access_attempt',
        severity: 'critical',
        actorSubjectId: claims.sub,
        targetTenantId: input.expectedTenantId,
        targetResourceId: input.expectedAudience,
        summary: 'Blocked cross-school token usage across mismatched tenant boundaries.'
      });
      throw new CsIamError(
        'CSIAM_TOKEN_TENANT_MISMATCH',
        'Access token is bound to a different school tenant.',
        403
      );
    }

    if (input.enforceSingleUseNonce && claims.nonce) {
      const existing = this.consumedNonces.get(claims.nonce);
      if (existing && existing > nowSec) {
        this.recordSecurityAlert({
          alertType: 'suspicious_token_use',
          severity: 'high',
          actorSubjectId: claims.sub,
          targetTenantId: claims.tenant_id,
          targetResourceId: input.expectedAudience,
          summary: 'Blocked replayed access token nonce.'
        });
        throw new CsIamError('CSIAM_TOKEN_REPLAYED', 'Access token nonce has already been consumed.', 401);
      }
      this.consumedNonces.set(claims.nonce, claims.exp);
    }

    return claims;
  }

  revokeTokenJti(jti: string): void {
    this.revokedTokenJtis.add(jti);
  }

  // ---------------------------------------------------------------------------
  // 5. UNIFIED RBAC + ABAC + ReBAC AUTHORIZATION EVALUATOR (FAIL-CLOSED)
  // ---------------------------------------------------------------------------

  evaluateAuthorization(req: AuthorizationEvaluationRequest): AuthorizationDecision {
    const evaluatedAt = this.nowIso();
    const deny = (
      reasonCode: string,
      reason: string,
      layers: Partial<AuthorizationDecision['evaluatedLayers']> = {},
      alertType?: IdentitySecurityAlertType,
      severity: 'medium' | 'high' | 'critical' = 'high'
    ): AuthorizationDecision => {
      if (alertType) {
        this.recordSecurityAlert({
          alertType,
          severity,
          actorSubjectId: req.subjectId,
          targetTenantId: req.resourceTenantId,
          targetResourceId: req.resourceId,
          summary: reason
        });
      }
      this.recordSecurityAlert({
        alertType: 'repeated_policy_failure',
        severity: 'medium',
        actorSubjectId: req.subjectId,
        targetTenantId: req.resourceTenantId,
        targetResourceId: req.resourceId,
        summary: `Repeated authorization denials for ${req.subjectId}.`,
        threshold: 3
      });
      this.emitAudit({
        action: `csiam.authz.${req.action}`,
        actorSubjectId: req.subjectId,
        actorKind: req.principalKind === 'service_workload' ? 'service' : 'human',
        targetCsuid: isValidCsuidFormat(req.subjectId) ? req.subjectId : null,
        tenantId: req.resourceTenantId,
        resourceType: req.resourceType,
        resourceId: req.resourceId,
        outcome: 'denied',
        reasonCode,
        details: reason
      });
      return {
        allowed: false,
        decision: 'deny',
        reasonCode,
        reason,
        evaluatedLayers: {
          identityValid: layers.identityValid ?? false,
          rbacAllowed: layers.rbacAllowed ?? false,
          abacAllowed: layers.abacAllowed ?? false,
          rebacAllowed: layers.rebacAllowed ?? false,
          policyBound: layers.policyBound ?? false
        },
        failClosed: true,
        evaluatedAt
      };
    };

    // Layer 0: Explicit policy assertion verification when provided
    if (req.policyAssertion) {
      const check = this.verifySignedPolicyAssertion(req.policyAssertion);
      if (!check.valid) {
        return deny(check.reasonCode, `Signed policy assertion rejected: ${check.reasonCode}.`, { identityValid: false });
      }
    }

    // Layer 1: Human vs Machine identity integrity
    let identityValid = false;
    if (req.principalKind === 'service_workload') {
      if (isValidCsuidFormat(req.subjectId)) {
        return deny(
          'MACHINE_USING_HUMAN_CSUID',
          'Service workload cannot authenticate using a human CSUID.',
          { identityValid: false },
          'machine_identity_misuse',
          'critical'
        );
      }
      identityValid = Boolean(req.subjectId.trim());
    } else {
      if (!isValidCsuidFormat(req.subjectId)) {
        return deny('INVALID_HUMAN_CSUID', 'Human principal must present a valid CSUID.', { identityValid: false });
      }
      const identity = this.identitiesByCsuid.get(req.subjectId);
      if (!identity || identity.status !== 'active' || this.emergencyDenyList.has(req.subjectId)) {
        return deny('IDENTITY_SUSPENDED_OR_DENIED', 'Identity is inactive, suspended, or under emergency deny.', {
          identityValid: false
        });
      }
      identityValid = true;
    }

    // Layer 2: Explicit Policy Presence & Fail-Closed on Ambiguity/Expiry
    if (req.policyId) {
      const policy = this.policiesById.get(req.policyId);
      if (!policy || policy.status !== 'active') {
        return deny('POLICY_MISSING_OR_REVOKED', 'Required authorization policy is missing or revoked.', { identityValid });
      }
      if (policy.expiresAt && new Date(policy.expiresAt).getTime() <= this.nowFn()) {
        return deny('POLICY_EXPIRED', 'Authorization policy has expired.', { identityValid });
      }
      if (policy.deniedActions.includes(req.action)) {
        return deny('POLICY_EXPLICIT_DENY', `Action '${req.action}' is explicitly denied by policy.`, { identityValid });
      }
      if (policy.allowedActions.length > 0 && !policy.allowedActions.includes(req.action)) {
        return deny('POLICY_ACTION_NOT_ALLOWED', `Action '${req.action}' is not allowed by policy.`, { identityValid });
      }
      if (ASSURANCE_RANK[req.callerAssuranceLevel] < ASSURANCE_RANK[policy.requiredAssuranceLevel]) {
        return deny('INSUFFICIENT_ASSURANCE_LEVEL', `Requires assurance '${policy.requiredAssuranceLevel}'.`, {
          identityValid
        });
      }
      if (policy.requireMfa && !req.callerMfaVerified) {
        return deny('MFA_REQUIRED', 'MFA verification is required for this sensitive operation.', { identityValid });
      }
    }

    // Layer 3: Section 9.1 Canonical Resource Separation Rules (RBAC + ABAC + ReBAC)
    switch (req.resourceType) {
      case 'platform_master_secret':
      case 'scme_policy_plane': {
        if (req.principalKind === 'human_ict_admin' || req.principalKind === 'human_principal' || req.principalKind === 'human_teacher') {
          return deny(
            'TENANT_CANNOT_ACCESS_MASTER_SECRETS',
            'School roles cannot access platform master secrets or SCME policy controls.',
            { identityValid },
            'privilege_escalation_attempt',
            'critical'
          );
        }
        if (req.principalKind !== 'human_platform_admin' && req.principalKind !== 'service_workload') {
          return deny('PLATFORM_SECRET_ACCESS_DENIED', 'Access to master secrets requires authorized platform or workload identity.', {
            identityValid
          });
        }
        if (req.principalKind === 'human_platform_admin' && !req.callerMfaVerified) {
          return deny('MFA_REQUIRED', 'Platform secret governance requires verified MFA.', { identityValid });
        }
        break;
      }

      case 'platform_admin_console': {
        if (req.principalKind !== 'human_platform_admin') {
          return deny(
            'PLATFORM_ADMIN_REQUIRED',
            'Institutional custodians, school users, and Teacher Suite subscribers are not platform administrators.',
            { identityValid },
            'privilege_escalation_attempt',
            'critical'
          );
        }
        if (!req.callerMfaVerified) {
          return deny('MFA_REQUIRED', 'Platform admin console requires MFA.', { identityValid });
        }
        break;
      }

      case 'institutional_ownership': {
        if (req.principalKind === 'human_teacher' || req.principalKind === 'human_principal' || req.principalKind === 'human_ict_admin') {
          return deny(
            'SCHOOL_ROLE_CANNOT_CLAIM_OWNERSHIP',
            'Ordinary school roles (teacher, principal, ICT admin) do not hold institutional ownership authority.',
            { identityValid },
            'custody_dispute',
            'high'
          );
        }
        if (req.principalKind === 'human_institutional_custodian') {
          if (!req.callerInstitutionalAuthorityVerified || !req.callerMfaVerified) {
            return deny('INSTITUTIONAL_VERIFICATION_REQUIRED', 'Verified institutional authority and MFA are required.', {
              identityValid
            });
          }
          if (!req.callerTenantId || req.callerTenantId !== req.resourceTenantId) {
            return deny('CROSS_INSTITUTION_DENIED', 'Custodian authority is bound strictly to their verified institution.', {
              identityValid
            }, 'cross_tenant_access_attempt');
          }
        } else if (req.principalKind === 'human_delegated_representative') {
          if (
            !req.callerDelegationExpiresAt ||
            new Date(req.callerDelegationExpiresAt).getTime() <= this.nowFn()
          ) {
            return deny('DELEGATION_EXPIRED', 'Delegated institutional authority has expired.', { identityValid });
          }
          if (!req.callerDelegationScope?.includes(req.action)) {
            return deny(
              'DELEGATION_SCOPE_EXCEEDED',
              `Delegated authority does not include action '${req.action}'.`,
              { identityValid },
              'privilege_escalation_attempt'
            );
          }
          if (!req.callerTenantId || req.callerTenantId !== req.resourceTenantId) {
            return deny('CROSS_INSTITUTION_DENIED', 'Delegation is bound strictly to the granting institution.', {
              identityValid
            }, 'cross_tenant_access_attempt');
          }
        } else {
          return deny('OWNERSHIP_AUTHORITY_DENIED', 'Principal lacks institutional ownership authorization.', { identityValid });
        }
        break;
      }

      case 'school_record':
      case 'school_settings':
      case 'student_publication': {
        // Teacher's Suite entitlement NEVER grants access to school records or database
        if (req.principalKind === 'human_teachers_suite_subscriber' || req.audience === 'teachers_suite_api') {
          return deny(
            'TEACHERS_SUITE_CANNOT_ACCESS_SCHOOL_DATA',
            'Teacher Suite subscriptions and tokens never grant access to school records or databases.',
            { identityValid },
            'cross_tenant_access_attempt'
          );
        }
        if (req.principalKind === 'human_platform_admin') {
          if (!req.emergencyOverrideGranted || !req.explicitAuditReason?.trim() || !req.callerMfaVerified) {
            return deny(
              'PLATFORM_ADMIN_NO_DEFAULT_PRIVATE_ACCESS',
              'Platform administrators do not receive automatic access to private school content without explicit audited emergency approval.',
              { identityValid },
              'privilege_escalation_attempt'
            );
          }
        } else if (req.principalKind === 'human_teacher' || req.principalKind === 'human_principal' || req.principalKind === 'human_ict_admin') {
          if (!req.callerHasActiveMembership) {
            return deny('MEMBERSHIP_INACTIVE', 'Active school membership is required.', { identityValid });
          }
          if (!req.resourceTenantId || !req.callerTenantId || req.callerTenantId !== req.resourceTenantId) {
            return deny(
              'CROSS_TENANT_SCHOOL_ACCESS_DENIED',
              'Caller membership does not match the target school tenant.',
              { identityValid },
              'cross_tenant_access_attempt',
              'critical'
            );
          }
          if (req.resourceType === 'school_settings' && req.principalKind === 'human_teacher') {
            return deny('INSUFFICIENT_SCHOOL_ROLE', 'Teachers cannot modify school administrative settings.', { identityValid });
          }
        } else {
          return deny('SCHOOL_RESOURCE_ACCESS_DENIED', 'Principal is not authorized for school resources.', { identityValid });
        }
        break;
      }

      case 'teachers_suite_workspace':
      case 'teachers_suite_content': {
        // School membership/admin/principal roles NEVER grant access to a teacher's personal workspace
        if (req.principalKind === 'human_platform_admin') {
          if (!req.emergencyOverrideGranted || !req.explicitAuditReason?.trim() || !req.callerMfaVerified) {
            return deny(
              'PLATFORM_ADMIN_NO_DEFAULT_PRIVATE_ACCESS',
              'Platform administrators do not have default access to private Teacher Suite content.',
              { identityValid },
              'privilege_escalation_attempt'
            );
          }
        } else if (req.principalKind !== 'human_teachers_suite_subscriber') {
          return deny(
            'SCHOOL_ROLE_CANNOT_ACCESS_PERSONAL_SUITE',
            'School membership or admin roles never grant access to a teacher personal workspace.',
            { identityValid },
            'cross_tenant_access_attempt'
          );
        } else {
          if (!req.resourceOwnerCsuid || req.resourceOwnerCsuid !== req.subjectId) {
            return deny(
              'CROSS_OWNER_WORKSPACE_DENIED',
              'Authenticated CSUID does not own this Teacher Suite workspace or content.',
              { identityValid },
              'cross_tenant_access_attempt',
              'critical'
            );
          }
          if (req.audience !== 'teachers_suite_api') {
            return deny(
              'WRONG_AUDIENCE_FOR_TEACHERS_SUITE',
              'A Teacher Suite audience-restricted token is required.',
              { identityValid }
            );
          }
          if (req.callerActiveEntitlementProduct !== 'teachers_suite') {
            return deny(
              'TEACHERS_SUITE_ENTITLEMENT_REQUIRED',
              'An active independent Teacher Suite entitlement is required (school subscriptions do not grant access).',
              { identityValid }
            );
          }
        }
        break;
      }

      default: {
        // Fail closed on unknown/unrecognized resource types
        return deny('UNKNOWN_RESOURCE_TYPE_FAIL_CLOSED', 'No authorization rule exists for this resource type.', {
          identityValid
        });
      }
    }

    this.emitAudit({
      action: `csiam.authz.${req.action}`,
      actorSubjectId: req.subjectId,
      actorKind: req.principalKind === 'service_workload' ? 'service' : 'human',
      targetCsuid: isValidCsuidFormat(req.subjectId) ? req.subjectId : null,
      tenantId: req.resourceTenantId,
      resourceType: req.resourceType,
      resourceId: req.resourceId,
      outcome: 'allowed',
      reasonCode: 'AUTHORIZED_RBAC_ABAC_REBAC',
      details: `Authorized ${req.principalKind} for '${req.action}' on ${req.resourceType}:${req.resourceId}.`
    });

    return {
      allowed: true,
      decision: 'allow',
      reasonCode: 'AUTHORIZED_RBAC_ABAC_REBAC',
      reason: 'All identity, RBAC, ABAC, ReBAC, and policy checks passed.',
      evaluatedLayers: {
        identityValid: true,
        rbacAllowed: true,
        abacAllowed: true,
        rebacAllowed: true,
        policyBound: Boolean(req.policyId || req.policyAssertion)
      },
      failClosed: !Boolean(true),
      evaluatedAt
    };
  }

  // ---------------------------------------------------------------------------
  // 6. INSTITUTIONAL AUTHORITY CUSTODY, DELEGATION, TRANSFER & RECOVERY
  // ---------------------------------------------------------------------------

  claimInitialInstitutionalCustody(input: {
    institutionId: string;
    legalEntityName: string;
    claimantCsuid: Csuid;
    claimantRole: string;
    verificationProofRef: string;
    institutionVerified: boolean;
    mfaVerified: boolean;
  }): InstitutionalCustodyRecord {
    const ordinarySchoolRoles = new Set(['teacher', 'principal', 'ict_system_administrator', 'ict_admin', 'staff', 'bursar']);
    if (ordinarySchoolRoles.has(input.claimantRole.trim().toLowerCase())) {
      this.recordSecurityAlert({
        alertType: 'custody_dispute',
        severity: 'high',
        actorSubjectId: input.claimantCsuid,
        targetTenantId: input.institutionId,
        targetResourceId: input.institutionId,
        summary: `Blocked ordinary school role '${input.claimantRole}' from claiming institutional ownership.`
      });
      throw new CsIamError(
        'CSIAM_CUSTODY_UNAUTHORIZED',
        'Ordinary school roles cannot unilaterally claim institutional ownership.',
        403
      );
    }
    if (!input.institutionVerified || !input.mfaVerified || !input.verificationProofRef?.trim()) {
      throw new CsIamError(
        'CSIAM_CUSTODY_UNAUTHORIZED',
        'Initial institutional custody claim requires verified institutional evidence and MFA.',
        403
      );
    }
    if (this.custodiesByInstitution.has(input.institutionId)) {
      throw new CsIamError(
        'CSIAM_CUSTODY_CONFLICT',
        'Institution already has a registered custodian. Use the verified custody transfer or recovery workflow.',
        409
      );
    }
    const identity = this.requireActiveIdentity(input.claimantCsuid);
    if (ASSURANCE_RANK[identity.assuranceLevel] < ASSURANCE_RANK.authority_verified) {
      identity.assuranceLevel = 'authority_verified';
    }
    const record: InstitutionalCustodyRecord = {
      institutionId: input.institutionId,
      legalEntityName: input.legalEntityName.trim(),
      currentCustodianCsuid: input.claimantCsuid,
      custodyStatus: 'claimed',
      verifiedEvidenceRef: input.verificationProofRef.trim(),
      delegatedRepresentatives: [],
      transferHistory: [],
      updatedAt: this.nowIso()
    };
    this.custodiesByInstitution.set(input.institutionId, record);
    this.emitAudit({
      action: 'csiam.custody.initial_claim',
      actorSubjectId: input.claimantCsuid,
      actorKind: 'human',
      targetCsuid: input.claimantCsuid,
      tenantId: input.institutionId,
      resourceType: 'institutional_ownership',
      resourceId: input.institutionId,
      outcome: 'allowed',
      reasonCode: 'INITIAL_CUSTODY_CLAIMED',
      details: `Verified initial institutional custody claimed for ${record.legalEntityName}.`
    });
    return structuredClone(record);
  }

  grantDelegatedAuthority(input: {
    institutionId: string;
    custodianCsuid: Csuid;
    representativeCsuid: Csuid;
    scopes: string[];
    expiresAt: string;
  }): InstitutionalCustodyRecord['delegatedRepresentatives'][number] {
    const custody = this.custodiesByInstitution.get(input.institutionId);
    if (!custody || custody.currentCustodianCsuid !== input.custodianCsuid) {
      throw new CsIamError(
        'CSIAM_CUSTODY_UNAUTHORIZED',
        'Only the verified current institutional custodian can delegate authority.',
        403
      );
    }
    this.requireActiveIdentity(input.representativeCsuid);
    if (!input.scopes.length || new Date(input.expiresAt).getTime() <= this.nowFn()) {
      throw new CsIamError(
        'CSIAM_DELEGATION_INVALID',
        'Delegated authority requires non-empty scopes and a future expiration timestamp.',
        400
      );
    }
    const delegation = {
      delegationId: `del_${randomUUID()}`,
      representativeCsuid: input.representativeCsuid,
      scopes: [...new Set(input.scopes.map(s => s.trim()).filter(Boolean))],
      expiresAt: input.expiresAt,
      status: 'active' as const,
      grantedByCsuid: input.custodianCsuid,
      grantedAt: this.nowIso()
    };
    custody.delegatedRepresentatives.push(delegation);
    custody.updatedAt = this.nowIso();
    return { ...delegation, scopes: [...delegation.scopes] };
  }

  transferInstitutionalCustody(input: {
    institutionId: string;
    requestedByCsuid: Csuid;
    newCustodianCsuid: Csuid;
    approvalReference: string;
    approvedBy: string;
    verificationProofRef: string;
    piamVerified: boolean;
    outgoingCustodianConsent: boolean;
  }): InstitutionalCustodyRecord {
    if (this.custodyTransferLocks.has(input.institutionId)) {
      throw new CsIamError('CSIAM_CUSTODY_CONFLICT', 'Another custody transfer is already in progress.', 409);
    }
    this.custodyTransferLocks.add(input.institutionId);
    try {
      const custody = this.custodiesByInstitution.get(input.institutionId);
      if (!custody) throw new CsIamError('CSIAM_IDENTITY_NOT_FOUND', 'Institution custody record not found.', 404);
      this.requireActiveIdentity(input.newCustodianCsuid);

      const authorized = Boolean(
        input.piamVerified &&
          input.outgoingCustodianConsent &&
          input.approvalReference.trim().length >= 8 &&
          input.verificationProofRef.trim().length >= 6 &&
          input.approvedBy.trim().length >= 3 &&
          input.approvedBy.trim() !== input.requestedByCsuid &&
          input.newCustodianCsuid !== custody.currentCustodianCsuid
      );

      if (!authorized) {
        this.recordSecurityAlert({
          alertType: 'custody_dispute',
          severity: 'critical',
          actorSubjectId: input.requestedByCsuid,
          targetTenantId: input.institutionId,
          targetResourceId: input.institutionId,
          summary: 'Blocked unauthorized institutional custody transfer attempt.'
        });
        throw new CsIamError(
          'CSIAM_CUSTODY_UNAUTHORIZED',
          'Custody transfer requires PIAM verification, independent approval, verification proof, and outgoing custodian consent.',
          403
        );
      }

      const previousCustodianCsuid = custody.currentCustodianCsuid;
      custody.currentCustodianCsuid = input.newCustodianCsuid;
      custody.custodyStatus = 'claimed';
      custody.updatedAt = this.nowIso();
      custody.transferHistory.push({
        transferId: `ctrf_${randomUUID()}`,
        fromCsuid: previousCustodianCsuid,
        toCsuid: input.newCustodianCsuid,
        approvalReference: input.approvalReference.trim(),
        approvedBy: input.approvedBy.trim(),
        verificationProofRef: input.verificationProofRef.trim(),
        transferredAt: custody.updatedAt
      });

      // Critically: former custodian's CSUID remains active and intact (only custody transfers)
      this.emitAudit({
        action: 'csiam.custody.transferred',
        actorSubjectId: input.requestedByCsuid,
        actorKind: 'human',
        targetCsuid: input.newCustodianCsuid,
        tenantId: input.institutionId,
        resourceType: 'institutional_ownership',
        resourceId: input.institutionId,
        outcome: 'allowed',
        reasonCode: 'CUSTODY_TRANSFERRED_FORMER_CSUID_PRESERVED',
        details: `Transferred institutional custody under approval ${input.approvalReference.trim()}. Former custodian CSUID preserved.`
      });
      return structuredClone(custody);
    } finally {
      this.custodyTransferLocks.delete(input.institutionId);
    }
  }

  recoverInstitutionalControl(input: {
    institutionId: string;
    requesterCsuid: Csuid;
    requesterSchoolRole: string;
    newCustodianCsuid: Csuid;
    piamApprovalReference: string | null;
    independentReviewCompleted: boolean;
    institutionalLegalProofVerified: boolean;
  }): InstitutionalCustodyRecord {
    const ordinaryRoles = new Set(['principal', 'teacher', 'ict_system_administrator', 'ict_admin', 'tenant_admin', 'staff']);
    if (
      ordinaryRoles.has(input.requesterSchoolRole.trim().toLowerCase()) ||
      !input.piamApprovalReference?.trim() ||
      !input.independentReviewCompleted ||
      !input.institutionalLegalProofVerified
    ) {
      this.recordSecurityAlert({
        alertType: 'unusual_recovery_request',
        severity: 'critical',
        actorSubjectId: input.requesterCsuid,
        targetTenantId: input.institutionId,
        targetResourceId: input.institutionId,
        summary: 'Blocked unilateral or unverified institutional control recovery attempt.'
      });
      throw new CsIamError(
        'CSIAM_CUSTODY_UNAUTHORIZED',
        'Institutional control recovery blocks unilateral school-admin takeover and requires independent PIAM-approved legal verification.',
        403
      );
    }

    const custody = this.custodiesByInstitution.get(input.institutionId);
    if (!custody) throw new CsIamError('CSIAM_IDENTITY_NOT_FOUND', 'Institution custody record not found.', 404);
    this.requireActiveIdentity(input.newCustodianCsuid);

    const prev = custody.currentCustodianCsuid;
    custody.currentCustodianCsuid = input.newCustodianCsuid;
    custody.custodyStatus = 'claimed';
    custody.updatedAt = this.nowIso();
    custody.transferHistory.push({
      transferId: `crec_${randomUUID()}`,
      fromCsuid: prev,
      toCsuid: input.newCustodianCsuid,
      approvalReference: input.piamApprovalReference.trim(),
      approvedBy: 'independent_piam_recovery_board',
      verificationProofRef: 'legal_proof_verified',
      transferredAt: custody.updatedAt
    });
    return structuredClone(custody);
  }

  getInstitutionalCustody(institutionId: string): InstitutionalCustodyRecord | null {
    const rec = this.custodiesByInstitution.get(institutionId);
    return rec ? structuredClone(rec) : null;
  }

  // ---------------------------------------------------------------------------
  // 7. STAGED EXISTING-USER MIGRATION PLANNER (DRY-RUN, ZERO AUTO-MERGING)
  // ---------------------------------------------------------------------------

  planStagedIdentityMigration(inventory: LegacyAccountInventoryEntry[]): ExistingUserMigrationPlan {
    const items: MigrationPlanItem[] = [];
    const seenVerifiedEmails = new Map<string, Csuid>();
    const seenNormalizedNames = new Map<string, string>();

    const summary: ExistingUserMigrationPlan['summary'] = {
      totalScanned: inventory.length,
      createNewCsuid: 0,
      linkVerifiedContinuity: 0,
      manualReviewCollisions: 0,
      manualReviewNameSimilarity: 0,
      excludedMachineIdentities: 0,
      quarantinedUnverified: 0,
      autoMergedCount: 0
    };

    for (const entry of inventory) {
      // Rule 1: Never assign CSUIDs to machines, service accounts, workloads, or bots
      if (
        entry.accountKind !== 'human' ||
        entry.sourceSystem === 'workload' ||
        (entry.email && isMachineIdentityIdentifier(entry.email))
      ) {
        summary.excludedMachineIdentities += 1;
        items.push({
          legacyAccountId: entry.legacyAccountId,
          sourceSystem: entry.sourceSystem,
          classification: 'exclude_machine_identity',
          assignedCsuid: null,
          autoMerged: false,
          reason: 'Excluded non-human machine/workload/service account from CSUID migration.',
          rollbackMetadata: {
            previousCsuid: entry.existingCsuid,
            previousTenantId: entry.tenantId,
            action: 'exclude_machine'
          }
        });
        continue;
      }

      // Rule 2: Existing verified CSUID with continuity proof links cleanly without recreating
      if (entry.existingCsuid && isValidCsuidFormat(entry.existingCsuid) && entry.proofOfContinuityRef?.trim()) {
        summary.linkVerifiedContinuity += 1;
        if (entry.email && entry.emailVerified) {
          seenVerifiedEmails.set(normalizeCanonicalEmail(entry.email), entry.existingCsuid);
        }
        items.push({
          legacyAccountId: entry.legacyAccountId,
          sourceSystem: entry.sourceSystem,
          classification: 'link_verified_continuity',
          assignedCsuid: entry.existingCsuid,
          autoMerged: false,
          reason: 'Preserved existing verified CSUID continuity without altering or merging.',
          rollbackMetadata: {
            previousCsuid: entry.existingCsuid,
            previousTenantId: entry.tenantId,
            action: 'link_existing_csuid'
          }
        });
        continue;
      }

      // Rule 3: Unverified account must NOT auto-merge or silently obtain elevated status
      if (!entry.email || !entry.emailVerified) {
        summary.quarantinedUnverified += 1;
        items.push({
          legacyAccountId: entry.legacyAccountId,
          sourceSystem: entry.sourceSystem,
          classification: 'quarantine_unverified_account',
          assignedCsuid: null,
          autoMerged: false,
          reason: 'Unverified email/account queued for user-led verification before CSUID assignment.',
          rollbackMetadata: {
            previousCsuid: entry.existingCsuid,
            previousTenantId: entry.tenantId,
            action: 'hold_manual_review'
          }
        });
        continue;
      }

      const normEmail = normalizeCanonicalEmail(entry.email);
      // Rule 4: Email collision against registry or earlier entry -> manual review (NEVER auto-merge)
      if (this.csuidByVerifiedEmail.has(normEmail) || seenVerifiedEmails.has(normEmail)) {
        summary.manualReviewCollisions += 1;
        items.push({
          legacyAccountId: entry.legacyAccountId,
          sourceSystem: entry.sourceSystem,
          classification: 'manual_review_email_collision',
          assignedCsuid: null,
          autoMerged: false,
          reason: 'Verified email collision detected across records; automatic merging is strictly prohibited.',
          rollbackMetadata: {
            previousCsuid: entry.existingCsuid,
            previousTenantId: entry.tenantId,
            action: 'hold_manual_review'
          }
        });
        continue;
      }

      // Rule 5: Similar/identical full names with different emails -> manual review flag (never auto-merge)
      const normName = String(entry.fullName || '').trim().toLowerCase().replace(/\s+/g, ' ');
      if (normName && seenNormalizedNames.has(normName)) {
        summary.manualReviewNameSimilarity += 1;
        items.push({
          legacyAccountId: entry.legacyAccountId,
          sourceSystem: entry.sourceSystem,
          classification: 'manual_review_name_similarity',
          assignedCsuid: null,
          autoMerged: false,
          reason: 'Name similarity detected with distinct email; held for review with zero auto-merging.',
          rollbackMetadata: {
            previousCsuid: entry.existingCsuid,
            previousTenantId: entry.tenantId,
            action: 'hold_manual_review'
          }
        });
        continue;
      }

      // Rule 6: Clean verified unique human account -> allocate candidate CSUID (dry-run only; not persisted)
      const candidateCsuid = generateOpaqueCsuid();
      seenVerifiedEmails.set(normEmail, candidateCsuid);
      if (normName) seenNormalizedNames.set(normName, normEmail);
      summary.createNewCsuid += 1;
      items.push({
        legacyAccountId: entry.legacyAccountId,
        sourceSystem: entry.sourceSystem,
        classification: 'create_new_csuid_verified',
        assignedCsuid: candidateCsuid,
        autoMerged: false,
        reason: 'Unique verified human account eligible for new opaque CSUID assignment in staged rollout.',
        rollbackMetadata: {
          previousCsuid: entry.existingCsuid,
          previousTenantId: entry.tenantId,
          action: 'assign_csuid'
        }
      });
    }

    return {
      planId: `migplan_${randomUUID()}`,
      mode: 'dry_run_inventory',
      generatedAt: this.nowIso(),
      summary,
      items
    };
  }

  // ---------------------------------------------------------------------------
  // 8. AUDIT & ALERT READERS
  // ---------------------------------------------------------------------------

  listAuditEvents(filter?: { actorSubjectId?: string; tenantId?: string; outcome?: 'allowed' | 'denied' }): UnifiedIdentityAuditEvent[] {
    return this.auditEvents
      .filter(e => (!filter?.actorSubjectId || e.actorSubjectId === filter.actorSubjectId))
      .filter(e => (!filter?.tenantId || e.tenantId === filter.tenantId))
      .filter(e => (!filter?.outcome || e.outcome === filter.outcome))
      .map(e => ({ ...e }));
  }

  listSecurityAlerts(filter?: { alertType?: IdentitySecurityAlertType; actorSubjectId?: string }): IdentitySecurityAlert[] {
    return this.alerts
      .filter(a => (!filter?.alertType || a.alertType === filter.alertType))
      .filter(a => (!filter?.actorSubjectId || a.actorSubjectId === filter.actorSubjectId))
      .map(a => ({ ...a, metadata: { ...a.metadata } }));
  }

  isEmergencyDenied(csuid: Csuid): boolean {
    return this.emergencyDenyList.has(csuid);
  }

  getEmergencyDenyRecord(csuid: Csuid): { reason: string; appliedAt: string; appliedBy: string } | null {
    const rec = this.emergencyDenyList.get(csuid);
    return rec ? { ...rec } : null;
  }

  // ---------------------------------------------------------------------------
  // 9. DURABLE SNAPSHOT PERSISTENCE & RESTART HYDRATION (Migration 106)
  // ---------------------------------------------------------------------------

  exportSnapshot(): CsIamStateSnapshot {
    return {
      identities: Array.from(this.identitiesByCsuid.values()).map(id => this.cloneIdentity(id)),
      domainLinks: Array.from(this.linksById.values()).map(link => ({ ...link })),
      policies: Array.from(this.policiesById.values()).map(p => ({
        ...p,
        allowedActions: [...p.allowedActions],
        deniedActions: [...p.deniedActions],
        conditions: { ...p.conditions }
      })),
      custodies: Array.from(this.custodiesByInstitution.values()).map(c => ({
        ...c,
        delegatedRepresentatives: c.delegatedRepresentatives.map(d => ({ ...d, scopes: [...d.scopes] })),
        transferHistory: c.transferHistory.map(t => ({ ...t }))
      })),
      emergencyDenies: Array.from(this.emergencyDenyList.entries()).map(([csuid, entry]) => ({
        csuid,
        ...entry
      })),
      revokedTokenJtis: Array.from(this.revokedTokenJtis.values()),
      auditEvents: this.auditEvents.map(e => ({ ...e })),
      securityAlerts: this.alerts.map(a => ({ ...a, metadata: { ...a.metadata } }))
    };
  }

  async persistState(): Promise<void> {
    if (!this.persistencePort) return;
    await this.persistencePort.saveSnapshot(this.exportSnapshot());
  }

  async hydrateFromPersistence(): Promise<{
    hydrated: boolean;
    backendKind: 'postgres' | 'in_memory' | 'none';
    identitiesLoaded: number;
    linksLoaded: number;
    policiesLoaded: number;
    custodiesLoaded: number;
  }> {
    if (!this.persistencePort) {
      return {
        hydrated: false,
        backendKind: 'none',
        identitiesLoaded: 0,
        linksLoaded: 0,
        policiesLoaded: 0,
        custodiesLoaded: 0
      };
    }

    const snapshot = await this.persistencePort.loadSnapshot();
    this.identitiesByCsuid.clear();
    this.csuidByVerifiedEmail.clear();
    this.linksById.clear();
    this.linkIdsByCsuid.clear();
    this.linkIdByDomainObject.clear();
    this.policiesById.clear();
    this.custodiesByInstitution.clear();
    this.emergencyDenyList.clear();
    this.revokedTokenJtis.clear();
    this.auditEvents.length = 0;
    this.alerts.length = 0;

    for (const identity of snapshot.identities) {
      const cloned = this.cloneIdentity(identity);
      this.identitiesByCsuid.set(cloned.csuid, cloned);
      for (const emailRec of cloned.verifiedEmails) {
        this.csuidByVerifiedEmail.set(normalizeCanonicalEmail(emailRec.emailNormalized), cloned.csuid);
      }
    }

    for (const link of snapshot.domainLinks) {
      const copy = { ...link };
      this.linksById.set(copy.linkId, copy);
      const list = this.linkIdsByCsuid.get(copy.csuid) ?? [];
      list.push(copy.linkId);
      this.linkIdsByCsuid.set(copy.csuid, list);
      if (copy.status === 'active') {
        this.linkIdByDomainObject.set(`${copy.domainType}:${copy.domainObjectId}`, copy.linkId);
      }
    }

    for (const policy of snapshot.policies) {
      this.policiesById.set(policy.policyId, {
        ...policy,
        allowedActions: [...policy.allowedActions],
        deniedActions: [...policy.deniedActions],
        conditions: { ...policy.conditions }
      });
    }

    for (const custody of snapshot.custodies) {
      this.custodiesByInstitution.set(custody.institutionId, {
        ...custody,
        delegatedRepresentatives: custody.delegatedRepresentatives.map(d => ({ ...d, scopes: [...d.scopes] })),
        transferHistory: custody.transferHistory.map(t => ({ ...t }))
      });
    }

    for (const deny of snapshot.emergencyDenies) {
      this.emergencyDenyList.set(deny.csuid, {
        reason: deny.reason,
        appliedAt: deny.appliedAt,
        appliedBy: deny.appliedBy
      });
    }

    for (const jti of snapshot.revokedTokenJtis) {
      this.revokedTokenJtis.add(jti);
    }

    for (const evt of snapshot.auditEvents) {
      this.auditEvents.push({ ...evt });
    }

    for (const alert of snapshot.securityAlerts) {
      this.alerts.push({ ...alert, metadata: { ...alert.metadata } });
    }

    return {
      hydrated: true,
      backendKind: this.persistencePort.backendKind,
      identitiesLoaded: snapshot.identities.length,
      linksLoaded: snapshot.domainLinks.length,
      policiesLoaded: snapshot.policies.length,
      custodiesLoaded: snapshot.custodies.length
    };
  }

  private requireActiveIdentity(csuid: Csuid): UniversalHumanIdentity {
    const identity = this.identitiesByCsuid.get(csuid);
    if (!identity) {
      throw new CsIamError('CSIAM_IDENTITY_NOT_FOUND', 'Universal human identity not found.', 404);
    }
    if (identity.status !== 'active' || this.emergencyDenyList.has(csuid)) {
      throw new CsIamError('CSIAM_IDENTITY_NOT_ACTIVE', `Identity is currently '${identity.status}'.`, 403);
    }
    return identity;
  }

  private cloneIdentity(identity: UniversalHumanIdentity): UniversalHumanIdentity {
    return {
      ...identity,
      personalProfile: { ...identity.personalProfile },
      verifiedEmails: identity.verifiedEmails.map(e => ({ ...e }))
    };
  }
}
