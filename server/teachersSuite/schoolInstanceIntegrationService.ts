/**
 * Teacher's Suite <-> Provisioned School-Instance Integration & F18 Bridge Service.
 *
 * Enforces strict architectural boundaries between:
 *  - Independent Teacher's Suite individual accounts, personal workspaces, and subscriptions
 *  - Authoritative provisioned school instances (School-Instance F0 `school_instance_iam` + SIRAT + F18 entitlement)
 *
 * Security Invariants:
 *  1. Browser-supplied school identifiers (`tenantId`, `schoolId`, `applicationInstanceId`, `schoolName`)
 *     are NEVER trusted directly. Every school affiliation and F18 publication resolves against an
 *     authoritative `AuthoritativeSchoolInstanceRegistryPort` and `SiratSchoolAuthorizationBridgePort`.
 *  2. Educator affiliation requires active CSUID, authoritative active & F0-verified school instance,
 *     explicit teacher consent (`teacherConsented: true`), and verified school-side SIRAT membership/role.
 *  3. Multi-school isolation: teachers may hold independent affiliations with multiple schools; revoking
 *     School A revokes ONLY School A's affiliation and School A's F18 publications while preserving the
 *     teacher's CSUID, personal workspace, subscription, and School B affiliation.
 *  4. Entitlement separation: Teacher's Suite subscription never grants school F18 entitlement, and
 *     school F18 entitlement never grants individual Teacher's Suite subscription.
 *  5. Student F18 access on `/api/v1/f18/student/*` requires a cryptographically verified school-mediated
 *     bearer token (`Authorization: Bearer <token>`) with validated issuer, audience, expiry, school
 *     active status, school F18 entitlement, active enrollment, and class/session/instance scope. Raw
 *     query-param/header student or tenant IDs are never trusted.
 *  6. Downstream school-instance outages never corrupt or lock out the teacher's personal workspace.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  F18StudentPublicationRecord,
  TeacherSchoolAffiliationRecord
} from '../../packages/shared-types/src/teachersSuite';
import {
  F0TeacherAccessError,
  type F0TeacherIdentityService
} from './f0TeacherIdentityService';
import type {
  TeachersSuiteContentService
} from './teachersSuiteContentService';
import type { TeachersSuiteDurableStore } from './teachersSuiteDurableRepository';

export class SchoolIntegrationError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 403) {
    super(message);
    this.name = 'SchoolIntegrationError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export type ProvisionedSchoolInstanceStatus =
  | 'active'
  | 'provisioning'
  | 'suspended'
  | 'deprovisioned';

export type SchoolF18EntitlementStatus =
  | 'active'
  | 'not_provisioned'
  | 'suspended'
  | 'disabled';

export interface VerifiedProvisionedSchoolInstance {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  schoolName: string;
  domain: string;
  status: ProvisionedSchoolInstanceStatus;
  f0FoundationVerified: boolean;
  f18Provisioned: boolean;
  f18Status: SchoolF18EntitlementStatus;
  oidcAudience: string;
  expectedTokenIssuer: string;
  integrationBaseUrl?: string | null;
}

export interface AuthoritativeSchoolInstanceRegistryPort {
  resolveByLookup(lookup: {
    schoolLookupCode?: string | null;
    applicationInstanceId?: string | null;
    tenantId?: string | null;
    schoolId?: string | null;
    domain?: string | null;
  }): Promise<VerifiedProvisionedSchoolInstance | null> | VerifiedProvisionedSchoolInstance | null;
}

export interface SiratEducatorAuthorizationResult {
  authorized: boolean;
  invitationVerified: boolean;
  siratMembershipActive: boolean;
  roleInSchool: string | null;
  authorizationReference: string | null;
  reasonCode: string;
  reasonMessage?: string;
}

export interface SiratSchoolAuthorizationBridgePort {
  verifyEducatorSchoolAuthorization(input: {
    csuid: string;
    email: string;
    school: VerifiedProvisionedSchoolInstance;
    invitationCode?: string | null;
    action: 'link_affiliation' | 'publish_f18';
  }): Promise<SiratEducatorAuthorizationResult> | SiratEducatorAuthorizationResult;
}

export interface SchoolInstanceF18DeliveryPort {
  deliverF18Publication(input: {
    school: VerifiedProvisionedSchoolInstance;
    publication: F18StudentPublicationRecord;
    provenance: F18ContentProvenance;
  }): Promise<{ delivered: boolean; remoteReference?: string | null; errorCode?: string | null }>;
}

export interface SchoolStudentAccessTokenPayload {
  iss: string;
  aud: string;
  jti: string;
  iat: number;
  exp: number;
  studentId: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  classGrade: string;
  academicSession: string;
  enrolledSubjects?: string[];
  enrollmentActive: boolean;
  schoolServiceIdentity: string;
}

export interface SchoolServiceIdentityVerifierPort {
  verifyStudentAccessToken(
    bearerToken: string,
    opts?: { expectedAudience?: string; nowMs?: number }
  ): Promise<SchoolStudentAccessTokenPayload> | SchoolStudentAccessTokenPayload;
}

export interface F18ContentProvenance {
  sourceOrigin: 'independent_personal';
  targetOrigin: 'school_instance';
  ownerCsuid: string;
  sourceWorkspaceId: string;
  sourceLectureNoteId: string;
  sourceLectureNoteVersion: number;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  classGrade: string;
  academicSession: string;
  publicationId: string;
  publicationVersion: number;
  status: F18StudentPublicationRecord['status'];
  publishedAt: string;
  schoolAuthorizationReference: string;
  personalWorkspaceExposed: false;
}

export interface F18SchoolIntegrationPublicationReceipt {
  publication: F18StudentPublicationRecord;
  provenance: F18ContentProvenance;
  deliveryStatus: 'delivered' | 'queued_school_unavailable';
  remoteReference: string | null;
  personalWorkspacePreserved: true;
  outageErrorCode: string | null;
}

export interface IntegrationAuditRecord {
  auditId: string;
  timestamp: string;
  eventType:
    | 'school_discovery_resolved'
    | 'school_discovery_rejected'
    | 'affiliation_verified_and_linked'
    | 'affiliation_rejected'
    | 'affiliation_revoked_isolated'
    | 'f18_school_publish_allowed'
    | 'f18_school_publish_denied'
    | 'f18_school_delivery_outage_queued'
    | 'f18_student_token_verified'
    | 'f18_student_token_denied';
  actorCsuid: string | null;
  studentId: string | null;
  tenantId: string | null;
  schoolId: string | null;
  applicationInstanceId: string | null;
  outcome: 'allowed' | 'denied' | 'queued';
  reasonCode: string;
  details: string;
}

export const DEFAULT_F18_BRIDGE_AUDIENCE = 'curriculum-server:teachers-suite:f18-bridge';

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecodeToString(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

/**
 * Signs a school-mediated student access token using HMAC-SHA256 (`HS256` JWT-compatible format).
 * Production deployments may replace the verifier with an OIDC/JWKS verifier implementing
 * `SchoolServiceIdentityVerifierPort`.
 */
export function createSignedSchoolStudentAccessToken(
  payload: SchoolStudentAccessTokenPayload,
  signingSecret: string
): string {
  if (!signingSecret || signingSecret.length < 32) {
    throw new SchoolIntegrationError(
      'SCHOOL_TOKEN_SIGNING_SECRET_WEAK',
      'School integration token signing secret must be at least 32 characters.',
      500
    );
  }
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const sig = createHmac('sha256', signingSecret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');
  return `${headerB64}.${payloadB64}.${sig}`;
}

/**
 * Built-in HMAC-SHA256 verifier with issuer, audience, expiry, and single-use/replay JTI protection.
 */
export class HmacSchoolServiceIdentityVerifier implements SchoolServiceIdentityVerifierPort {
  private readonly signingSecret: string;
  private readonly expectedAudience: string;
  private readonly allowedIssuers: ReadonlySet<string> | null;
  private readonly enforceSingleUseJti: boolean;
  private readonly consumedJtis = new Map<string, number>();

  constructor(options: {
    signingSecret: string;
    expectedAudience?: string;
    allowedIssuers?: string[];
    enforceSingleUseJti?: boolean;
  }) {
    if (!options.signingSecret || options.signingSecret.length < 32) {
      throw new SchoolIntegrationError(
        'SCHOOL_TOKEN_SIGNING_SECRET_WEAK',
        'School integration token signing secret must be at least 32 characters.',
        500
      );
    }
    this.signingSecret = options.signingSecret;
    this.expectedAudience = options.expectedAudience || DEFAULT_F18_BRIDGE_AUDIENCE;
    this.allowedIssuers =
      options.allowedIssuers && options.allowedIssuers.length > 0
        ? new Set(options.allowedIssuers.map(i => i.trim()))
        : null;
    this.enforceSingleUseJti = Boolean(options.enforceSingleUseJti);
  }

  verifyStudentAccessToken(
    bearerToken: string,
    opts?: { expectedAudience?: string; nowMs?: number }
  ): SchoolStudentAccessTokenPayload {
    const raw = (bearerToken || '').trim();
    const parts = raw.split('.');
    if (parts.length !== 3) {
      throw new SchoolIntegrationError(
        'F18_SCHOOL_TOKEN_INVALID',
        'Authenticated school-instance student token is malformed or missing.',
        401
      );
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const expectedSig = createHmac('sha256', this.signingSecret)
      .update(`${headerB64}.${payloadB64}`)
      .digest();
    let providedSig: Buffer;
    try {
      providedSig = Buffer.from(sigB64, 'base64url');
    } catch {
      throw new SchoolIntegrationError(
        'F18_SCHOOL_TOKEN_INVALID',
        'Authenticated school-instance student token signature encoding is invalid.',
        401
      );
    }
    if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
      throw new SchoolIntegrationError(
        'F18_SCHOOL_TOKEN_SIGNATURE_INVALID',
        'Authenticated school-instance student token signature verification failed.',
        401
      );
    }

    let payload: SchoolStudentAccessTokenPayload;
    try {
      const header = JSON.parse(base64UrlDecodeToString(headerB64)) as { alg?: string };
      if (header.alg !== 'HS256') {
        throw new Error('Unsupported algorithm');
      }
      payload = JSON.parse(base64UrlDecodeToString(payloadB64)) as SchoolStudentAccessTokenPayload;
    } catch {
      throw new SchoolIntegrationError(
        'F18_SCHOOL_TOKEN_INVALID',
        'Authenticated school-instance student token payload could not be parsed.',
        401
      );
    }

    const nowSec = Math.floor((opts?.nowMs ?? Date.now()) / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
      throw new SchoolIntegrationError(
        'F18_SCHOOL_TOKEN_EXPIRED',
        'Authenticated school-instance student token has expired.',
        401
      );
    }
    if (typeof payload.iat !== 'number' || payload.iat > nowSec + 30) {
      throw new SchoolIntegrationError(
        'F18_SCHOOL_TOKEN_INVALID',
        'Authenticated school-instance student token issue timestamp is invalid.',
        401
      );
    }

    const expectedAud = opts?.expectedAudience || this.expectedAudience;
    if (!payload.aud || payload.aud !== expectedAud) {
      throw new SchoolIntegrationError(
        'F18_SCHOOL_TOKEN_AUDIENCE_MISMATCH',
        'Authenticated school-instance student token audience is invalid for this bridge.',
        401
      );
    }

    if (this.allowedIssuers && (!payload.iss || !this.allowedIssuers.has(payload.iss))) {
      throw new SchoolIntegrationError(
        'F18_SCHOOL_TOKEN_ISSUER_DENIED',
        'Authenticated school-instance student token issuer is not authorized.',
        401
      );
    }

    if (!payload.jti || payload.jti.trim().length < 8) {
      throw new SchoolIntegrationError(
        'F18_SCHOOL_TOKEN_JTI_REQUIRED',
        'Authenticated school-instance student token must carry a unique jti for replay protection.',
        401
      );
    }

    if (this.enforceSingleUseJti) {
      // Prune expired entries first
      for (const [seenJti, expSec] of this.consumedJtis.entries()) {
        if (expSec <= nowSec) this.consumedJtis.delete(seenJti);
      }
      if (this.consumedJtis.has(payload.jti)) {
        throw new SchoolIntegrationError(
          'F18_SCHOOL_TOKEN_REPLAYED',
          'Authenticated school-instance student token replay detected and blocked.',
          401
        );
      }
      this.consumedJtis.set(payload.jti, payload.exp);
    }

    if (
      !payload.studentId?.trim() ||
      !payload.tenantId?.trim() ||
      !payload.schoolId?.trim() ||
      !payload.applicationInstanceId?.trim() ||
      !payload.classGrade?.trim() ||
      !payload.academicSession?.trim() ||
      !payload.schoolServiceIdentity?.trim()
    ) {
      throw new SchoolIntegrationError(
        'F18_SCHOOL_TOKEN_CLAIMS_INCOMPLETE',
        'Authenticated school-instance student token is missing required school/student identity claims.',
        401
      );
    }

    return payload;
  }
}

export class InMemoryAuthoritativeSchoolRegistry implements AuthoritativeSchoolInstanceRegistryPort {
  private readonly schools = new Map<string, VerifiedProvisionedSchoolInstance>();
  private readonly lookupCodes = new Map<string, string>();

  registerSchool(
    school: VerifiedProvisionedSchoolInstance,
    lookupCodes: string[] = []
  ): void {
    this.schools.set(school.applicationInstanceId, { ...school });
    for (const code of lookupCodes) {
      this.lookupCodes.set(code.trim().toLowerCase(), school.applicationInstanceId);
    }
    this.lookupCodes.set(school.domain.trim().toLowerCase(), school.applicationInstanceId);
  }

  updateSchool(
    applicationInstanceId: string,
    patch: Partial<VerifiedProvisionedSchoolInstance>
  ): void {
    const existing = this.schools.get(applicationInstanceId);
    if (!existing) return;
    this.schools.set(applicationInstanceId, { ...existing, ...patch });
  }

  resolveByLookup(lookup: {
    schoolLookupCode?: string | null;
    applicationInstanceId?: string | null;
    tenantId?: string | null;
    schoolId?: string | null;
    domain?: string | null;
  }): VerifiedProvisionedSchoolInstance | null {
    if (lookup.applicationInstanceId) {
      const byInst = this.schools.get(lookup.applicationInstanceId.trim());
      if (byInst) {
        if (lookup.tenantId && byInst.tenantId !== lookup.tenantId.trim()) return null;
        if (lookup.schoolId && byInst.schoolId !== lookup.schoolId.trim()) return null;
        return { ...byInst };
      }
    }
    if (lookup.schoolLookupCode) {
      const instId = this.lookupCodes.get(lookup.schoolLookupCode.trim().toLowerCase());
      if (instId) {
        const found = this.schools.get(instId);
        return found ? { ...found } : null;
      }
    }
    if (lookup.domain) {
      const instId = this.lookupCodes.get(lookup.domain.trim().toLowerCase());
      if (instId) {
        const found = this.schools.get(instId);
        return found ? { ...found } : null;
      }
    }
    if (lookup.tenantId && lookup.schoolId) {
      for (const s of this.schools.values()) {
        if (s.tenantId === lookup.tenantId.trim() && s.schoolId === lookup.schoolId.trim()) {
          return { ...s };
        }
      }
    }
    return null;
  }
}

export class TeacherSchoolInstanceIntegrationService {
  private readonly f0Identity: F0TeacherIdentityService;
  private readonly contentService: TeachersSuiteContentService;
  private readonly schoolRegistry?: AuthoritativeSchoolInstanceRegistryPort;
  private readonly siratBridge?: SiratSchoolAuthorizationBridgePort;
  private readonly studentTokenVerifier?: SchoolServiceIdentityVerifierPort;
  private readonly f18DeliveryPort?: SchoolInstanceF18DeliveryPort;
  private readonly durableStore?: TeachersSuiteDurableStore;
  private readonly integrationAudits: IntegrationAuditRecord[] = [];
  private readonly revokedPublicationIds = new Set<string>();
  private readonly publicationProvenance = new Map<string, F18ContentProvenance>();
  private readonly pendingOutageDeliveries = new Map<
    string,
    {
      publicationId: string;
      applicationInstanceId: string;
      ownerCsuid: string;
      queuedAt: string;
      lastErrorCode: string;
    }
  >();

  constructor(options: {
    f0Identity: F0TeacherIdentityService;
    contentService: TeachersSuiteContentService;
    schoolRegistry?: AuthoritativeSchoolInstanceRegistryPort;
    siratBridge?: SiratSchoolAuthorizationBridgePort;
    studentTokenVerifier?: SchoolServiceIdentityVerifierPort;
    f18DeliveryPort?: SchoolInstanceF18DeliveryPort;
    durableStore?: TeachersSuiteDurableStore;
  }) {
    this.f0Identity = options.f0Identity;
    this.contentService = options.contentService;
    this.schoolRegistry = options.schoolRegistry;
    this.siratBridge = options.siratBridge;
    this.studentTokenVerifier = options.studentTokenVerifier;
    this.f18DeliveryPort = options.f18DeliveryPort;
    this.durableStore = options.durableStore;
  }

  private recordAudit(entry: Omit<IntegrationAuditRecord, 'auditId' | 'timestamp'>): IntegrationAuditRecord {
    const rec: IntegrationAuditRecord = {
      auditId: `tsint_${randomUUID()}`,
      timestamp: new Date().toISOString(),
      ...entry
    };
    this.integrationAudits.push(rec);
    return rec;
  }

  listIntegrationAuditEvents(filter?: {
    actorCsuid?: string;
    tenantId?: string;
    applicationInstanceId?: string;
  }): IntegrationAuditRecord[] {
    return this.integrationAudits
      .filter(
        a =>
          (!filter?.actorCsuid || a.actorCsuid === filter.actorCsuid) &&
          (!filter?.tenantId || a.tenantId === filter.tenantId) &&
          (!filter?.applicationInstanceId || a.applicationInstanceId === filter.applicationInstanceId)
      )
      .map(a => ({ ...a }));
  }

  getPublicationProvenance(publicationId: string): F18ContentProvenance | null {
    const p = this.publicationProvenance.get(publicationId);
    return p ? { ...p } : null;
  }

  listPendingOutageDeliveries(ownerCsuid?: string): Array<{
    publicationId: string;
    applicationInstanceId: string;
    ownerCsuid: string;
    queuedAt: string;
    lastErrorCode: string;
  }> {
    return Array.from(this.pendingOutageDeliveries.values())
      .filter(item => !ownerCsuid || item.ownerCsuid === ownerCsuid)
      .map(item => ({ ...item }));
  }

  /**
   * Resolves a school exclusively through the authoritative school-instance registry.
   * Never creates or trusts browser-supplied tenant/school records.
   */
  async discoverAuthoritativeSchoolInstance(lookup: {
    schoolLookupCode?: string | null;
    applicationInstanceId?: string | null;
    domain?: string | null;
  }): Promise<VerifiedProvisionedSchoolInstance> {
    if (!this.schoolRegistry) {
      throw new SchoolIntegrationError(
        'SCHOOL_REGISTRY_UNCONFIGURED',
        'Authoritative school-instance registry is not configured; unverified school linking is prohibited.',
        503
      );
    }

    const school = await this.schoolRegistry.resolveByLookup(lookup);
    if (!school) {
      this.recordAudit({
        eventType: 'school_discovery_rejected',
        actorCsuid: null,
        studentId: null,
        tenantId: null,
        schoolId: null,
        applicationInstanceId: lookup.applicationInstanceId ?? null,
        outcome: 'denied',
        reasonCode: 'SCHOOL_INSTANCE_NOT_FOUND',
        details: 'Rejected lookup for non-existent or browser-invented school instance.'
      });
      throw new SchoolIntegrationError(
        'SCHOOL_INSTANCE_NOT_FOUND',
        'No authoritative provisioned school instance matches the requested identifier.',
        404
      );
    }

    if (school.status !== 'active') {
      this.recordAudit({
        eventType: 'school_discovery_rejected',
        actorCsuid: null,
        studentId: null,
        tenantId: school.tenantId,
        schoolId: school.schoolId,
        applicationInstanceId: school.applicationInstanceId,
        outcome: 'denied',
        reasonCode: 'SCHOOL_INSTANCE_NOT_ACTIVE',
        details: `School instance '${school.applicationInstanceId}' is in status '${school.status}'.`
      });
      throw new SchoolIntegrationError(
        'SCHOOL_INSTANCE_NOT_ACTIVE',
        `School instance '${school.schoolName}' is currently '${school.status}' and cannot accept integrations.`,
        403
      );
    }

    if (!school.f0FoundationVerified) {
      this.recordAudit({
        eventType: 'school_discovery_rejected',
        actorCsuid: null,
        studentId: null,
        tenantId: school.tenantId,
        schoolId: school.schoolId,
        applicationInstanceId: school.applicationInstanceId,
        outcome: 'denied',
        reasonCode: 'SCHOOL_F0_FOUNDATION_UNVERIFIED',
        details: `School instance '${school.applicationInstanceId}' has not completed verified School-Instance F0 (school_instance_iam) activation.`
      });
      throw new SchoolIntegrationError(
        'SCHOOL_F0_FOUNDATION_UNVERIFIED',
        'Target school instance has not passed mandatory School-Instance F0 identity and SIRAT verification.',
        403
      );
    }

    this.recordAudit({
      eventType: 'school_discovery_resolved',
      actorCsuid: null,
      studentId: null,
      tenantId: school.tenantId,
      schoolId: school.schoolId,
      applicationInstanceId: school.applicationInstanceId,
      outcome: 'allowed',
      reasonCode: 'SCHOOL_INSTANCE_VERIFIED',
      details: `Resolved authoritative active school instance '${school.applicationInstanceId}'.`
    });
    return { ...school };
  }

  /**
   * Verified educator school affiliation lifecycle:
   *  - Requires valid Teacher's Suite owner session (CSUID)
   *  - Requires explicit teacher consent (`teacherConsented === true`)
   *  - Resolves school ONLY from authoritative registry (rejects browser-supplied tenantId/schoolName tampering)
   *  - Verifies school-side invitation/approval & SIRAT membership + role via `SiratSchoolAuthorizationBridgePort`
   *  - Preserves personal workspace ownership & allows independent multi-school affiliations
   */
  async verifyAndLinkSchoolAffiliation(
    sessionToken: string,
    input: {
      schoolLookupCode?: string | null;
      applicationInstanceId?: string | null;
      domain?: string | null;
      invitationCode?: string | null;
      teacherConsented: boolean;
      nowMs?: number;
    }
  ): Promise<{
    affiliation: TeacherSchoolAffiliationRecord;
    school: VerifiedProvisionedSchoolInstance;
    siratAuthorization: SiratEducatorAuthorizationResult;
  }> {
    const nowMs = input.nowMs ?? Date.now();
    const sessions = this.f0Identity.listActiveSessions(sessionToken, nowMs);
    const ownerCsuid = sessions[0]?.csuid;
    if (!ownerCsuid) {
      throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Valid authentication session required.', 401);
    }

    if (input.teacherConsented !== true) {
      this.recordAudit({
        eventType: 'affiliation_rejected',
        actorCsuid: ownerCsuid,
        studentId: null,
        tenantId: null,
        schoolId: null,
        applicationInstanceId: input.applicationInstanceId ?? null,
        outcome: 'denied',
        reasonCode: 'AFFILIATION_TEACHER_CONSENT_REQUIRED',
        details: 'Teacher explicit consent is required before linking a personal CSUID to a school instance.'
      });
      throw new SchoolIntegrationError(
        'AFFILIATION_TEACHER_CONSENT_REQUIRED',
        'Explicit teacher consent (teacherConsented: true) is required before linking to a school instance.',
        400
      );
    }

    if (!this.siratBridge) {
      throw new SchoolIntegrationError(
        'SIRAT_AUTHORIZATION_BRIDGE_UNCONFIGURED',
        'SIRAT school authorization bridge is not configured; unverified school linking is prohibited.',
        503
      );
    }

    const school = await this.discoverAuthoritativeSchoolInstance({
      schoolLookupCode: input.schoolLookupCode,
      applicationInstanceId: input.applicationInstanceId,
      domain: input.domain
    });

    const identity = this.f0Identity.getIdentityByCsuid(ownerCsuid);
    if (!identity) {
      throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Teacher CSUID record not found.', 401);
    }

    const siratResult = await this.siratBridge.verifyEducatorSchoolAuthorization({
      csuid: ownerCsuid,
      email: identity.email,
      school,
      invitationCode: input.invitationCode ?? null,
      action: 'link_affiliation'
    });

    if (!siratResult.authorized || !siratResult.siratMembershipActive || !siratResult.roleInSchool) {
      this.recordAudit({
        eventType: 'affiliation_rejected',
        actorCsuid: ownerCsuid,
        studentId: null,
        tenantId: school.tenantId,
        schoolId: school.schoolId,
        applicationInstanceId: school.applicationInstanceId,
        outcome: 'denied',
        reasonCode: siratResult.reasonCode || 'SIRAT_AFFILIATION_DENIED',
        details:
          siratResult.reasonMessage ||
          'School-side SIRAT educator membership or invitation verification failed.'
      });
      throw new SchoolIntegrationError(
        siratResult.reasonCode || 'SIRAT_AFFILIATION_DENIED',
        siratResult.reasonMessage ||
          'School administrator verification and active SIRAT educator membership are required to link this school.',
        403
      );
    }

    // Bind ONLY authoritative school metadata — never client-supplied schoolName/tenantId/roleInSchool
    const affiliation = this.f0Identity.linkSchoolAffiliation({
      csuid: ownerCsuid,
      tenantId: school.tenantId,
      schoolId: school.schoolId,
      schoolName: school.schoolName,
      applicationInstanceId: school.applicationInstanceId,
      roleInSchool: siratResult.roleInSchool,
      nowMs
    });

    this.recordAudit({
      eventType: 'affiliation_verified_and_linked',
      actorCsuid: ownerCsuid,
      studentId: null,
      tenantId: school.tenantId,
      schoolId: school.schoolId,
      applicationInstanceId: school.applicationInstanceId,
      outcome: 'allowed',
      reasonCode: 'SIRAT_VERIFIED_AFFILIATION_LINKED',
      details: `Linked CSUID '${ownerCsuid}' to authoritative school '${school.applicationInstanceId}' with SIRAT role '${siratResult.roleInSchool}'.`
    });

    return { affiliation, school, siratAuthorization: siratResult };
  }

  /**
   * Revokes a teacher's affiliation to ONE specific school instance without affecting:
   *  - the teacher's CSUID,
   *  - the teacher's personal Teacher's Suite workspace or content,
   *  - the teacher's individual subscription, or
   *  - any other active school affiliations (multi-school isolation).
   *
   * Also withdraws/revokes school-scoped F18 publications for that target school instance so
   * students of the revoked school immediately lose access to revoked publications while personal
   * F16 source notes remain intact in the teacher's workspace.
   */
  async revokeSchoolAffiliationIsolated(input: {
    csuid: string;
    tenantId: string;
    schoolId: string;
    applicationInstanceId: string;
    reason: string;
    sessionTokenForWithdrawal?: string | null;
    nowMs?: number;
  }): Promise<{
    affiliation: TeacherSchoolAffiliationRecord;
    revokedPublicationIds: string[];
    personalWorkspacePreserved: true;
  }> {
    const nowMs = input.nowMs ?? Date.now();
    const affiliation = this.f0Identity.revokeSchoolAffiliation(
      input.csuid,
      input.tenantId,
      input.applicationInstanceId,
      nowMs
    );

    const revokedPublicationIds: string[] = [];
    if (input.sessionTokenForWithdrawal) {
      const myPubs = this.contentService.listTeacherF18Publications(input.sessionTokenForWithdrawal, {
        nowMs
      });
      for (const pub of myPubs) {
        if (
          pub.status === 'published' &&
          pub.tenantId === input.tenantId &&
          pub.schoolId === input.schoolId &&
          pub.applicationInstanceId === input.applicationInstanceId
        ) {
          this.contentService.withdrawF18Publication(
            input.sessionTokenForWithdrawal,
            pub.publicationId,
            `School affiliation revoked: ${input.reason}`,
            nowMs
          );
          this.revokedPublicationIds.add(pub.publicationId);
          revokedPublicationIds.push(pub.publicationId);
          const prov = this.publicationProvenance.get(pub.publicationId);
          if (prov) {
            prov.status = 'withdrawn';
          }
          if (this.durableStore) {
            await this.durableStore.appendAuditEvent({
              eventId: `ev_${randomUUID()}`,
              timestamp: new Date(nowMs).toISOString(),
              eventType: 'f18_withdrawn',
              actorCsuid: input.csuid,
              targetWorkspaceId: null,
              targetTenantId: input.tenantId,
              outcome: 'allowed',
              reasonCode: 'F18_REVOKED_ON_SCHOOL_AFFILIATION_REMOVAL',
              details: `Withdrew F18 publication '${pub.publicationId}' on school affiliation revocation: ${input.reason}`
            });
          }
        }
      }
    } else {
      // Even on school-initiated revocation without an active teacher session token, mark matching
      // publications revoked in the integration guard and durable store so student access stops immediately.
      for (const [pubId, prov] of this.publicationProvenance.entries()) {
        if (
          prov.ownerCsuid === input.csuid &&
          prov.tenantId === input.tenantId &&
          prov.schoolId === input.schoolId &&
          prov.applicationInstanceId === input.applicationInstanceId &&
          prov.status === 'published'
        ) {
          prov.status = 'withdrawn';
          this.revokedPublicationIds.add(pubId);
          revokedPublicationIds.push(pubId);
          if (this.durableStore) {
            await this.durableStore.appendAuditEvent({
              eventId: `ev_${randomUUID()}`,
              timestamp: new Date(nowMs).toISOString(),
              eventType: 'f18_withdrawn',
              actorCsuid: input.csuid,
              targetWorkspaceId: null,
              targetTenantId: input.tenantId,
              outcome: 'allowed',
              reasonCode: 'F18_REVOKED_BY_SCHOOL_AFFILIATION',
              details: `School-initiated revocation of F18 publication '${pubId}': ${input.reason}`
            });
          }
        }
      }
    }

    this.recordAudit({
      eventType: 'affiliation_revoked_isolated',
      actorCsuid: input.csuid,
      studentId: null,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      outcome: 'allowed',
      reasonCode: 'SCHOOL_AFFILIATION_REVOKED_PERSONAL_PRESERVED',
      details: `Revoked affiliation for '${input.applicationInstanceId}' and withdrew ${revokedPublicationIds.length} school-scoped F18 publication(s); personal workspace and other schools preserved.`
    });

    return {
      affiliation,
      revokedPublicationIds,
      personalWorkspacePreserved: true
    };
  }

  /**
   * Controlled explicit F18 publication from the teacher's personal workspace to an authoritative
   * provisioned school instance.
   *
   * Enforces:
   *  - Active Teacher's Suite subscription (via `contentService.publishF16ToF18`)
   *  - Active verified educator affiliation for target school instance
   *  - Authoritative school instance is `active`, `f0FoundationVerified === true`,
   *    `f18Provisioned === true`, and `f18Status === 'active'`
   *  - Live SIRAT educator publish authorization check
   *  - Full provenance recording (`independent_personal` -> `school_instance`)
   *  - Resilient downstream school-instance outage handling without touching personal workspace
   */
  async publishF18ToProvisionedSchool(
    sessionToken: string,
    input: {
      lectureNoteId: string;
      applicationInstanceId: string;
      academicSession: string;
      term: string;
      classGrade?: string;
      classId?: string | null;
      subjectId?: string | null;
      authorizedRecipientScope?: 'class' | 'subject' | 'selected_students';
      authorizedStudentIds?: string[];
      expiresAt?: string | null;
      nowMs?: number;
    }
  ): Promise<F18SchoolIntegrationPublicationReceipt> {
    const nowMs = input.nowMs ?? Date.now();
    const owner = this.f0Identity.verifyExclusiveOwnerAccess({
      sessionToken,
      requireActiveEntitlement: true,
      nowMs
    });

    const school = await this.discoverAuthoritativeSchoolInstance({
      applicationInstanceId: input.applicationInstanceId
    });

    // Strict F18 school entitlement separation: teacher subscription does NOT imply school F18 entitlement.
    if (!school.f18Provisioned || school.f18Status !== 'active') {
      this.recordAudit({
        eventType: 'f18_school_publish_denied',
        actorCsuid: owner.csuid,
        studentId: null,
        tenantId: school.tenantId,
        schoolId: school.schoolId,
        applicationInstanceId: school.applicationInstanceId,
        outcome: 'denied',
        reasonCode: 'F18_SCHOOL_ENTITLEMENT_REQUIRED',
        details: `Blocked F18 publish to '${school.applicationInstanceId}': f18Provisioned=${school.f18Provisioned}, f18Status=${school.f18Status}.`
      });
      throw new SchoolIntegrationError(
        'F18_SCHOOL_ENTITLEMENT_REQUIRED',
        `School instance '${school.schoolName}' does not have an active F18 Student Lecture Notes entitlement (${school.f18Status}).`,
        403
      );
    }

    if (!this.siratBridge) {
      throw new SchoolIntegrationError(
        'SIRAT_AUTHORIZATION_BRIDGE_UNCONFIGURED',
        'SIRAT school authorization bridge is not configured.',
        503
      );
    }

    const siratAuth = await this.siratBridge.verifyEducatorSchoolAuthorization({
      csuid: owner.csuid,
      email: owner.email,
      school,
      action: 'publish_f18'
    });
    if (!siratAuth.authorized || !siratAuth.siratMembershipActive) {
      this.recordAudit({
        eventType: 'f18_school_publish_denied',
        actorCsuid: owner.csuid,
        studentId: null,
        tenantId: school.tenantId,
        schoolId: school.schoolId,
        applicationInstanceId: school.applicationInstanceId,
        outcome: 'denied',
        reasonCode: siratAuth.reasonCode || 'SIRAT_F18_PUBLISH_DENIED',
        details: siratAuth.reasonMessage || 'Educator lacks active SIRAT F18 publication authorization in target school.'
      });
      throw new SchoolIntegrationError(
        siratAuth.reasonCode || 'SIRAT_F18_PUBLISH_DENIED',
        siratAuth.reasonMessage || 'Educator is not currently authorized by school SIRAT to publish F18 content.',
        403
      );
    }

    const authRef =
      siratAuth.authorizationReference ||
      `SIRAT-${school.applicationInstanceId}-${randomUUID().slice(0, 8)}`;

    const publication = this.contentService.publishF16ToF18(sessionToken, {
      lectureNoteId: input.lectureNoteId,
      tenantId: school.tenantId,
      schoolId: school.schoolId,
      applicationInstanceId: school.applicationInstanceId,
      academicSession: input.academicSession,
      term: input.term,
      classGrade: input.classGrade,
      classId: input.classId,
      subjectId: input.subjectId,
      authorizedRecipientScope: input.authorizedRecipientScope,
      authorizedStudentIds: input.authorizedStudentIds,
      expiresAt: input.expiresAt,
      schoolAuthorizationReference: authRef,
      nowMs
    });

    const provenance: F18ContentProvenance = {
      sourceOrigin: 'independent_personal',
      targetOrigin: 'school_instance',
      ownerCsuid: owner.csuid,
      sourceWorkspaceId: owner.workspace.workspaceId,
      sourceLectureNoteId: publication.lectureNoteId,
      sourceLectureNoteVersion: publication.lectureNoteVersion,
      tenantId: school.tenantId,
      schoolId: school.schoolId,
      applicationInstanceId: school.applicationInstanceId,
      classGrade: publication.classGrade,
      academicSession: publication.academicSession,
      publicationId: publication.publicationId,
      publicationVersion: publication.publicationVersion,
      status: publication.status,
      publishedAt: publication.publishedAt,
      schoolAuthorizationReference: authRef,
      personalWorkspaceExposed: false
    };
    this.publicationProvenance.set(publication.publicationId, provenance);

    if (this.durableStore) {
      await this.durableStore.appendAuditEvent({
        eventId: `ev_${randomUUID()}`,
        timestamp: publication.publishedAt,
        eventType: 'f18_published',
        actorCsuid: owner.csuid,
        targetWorkspaceId: owner.workspace.workspaceId,
        targetTenantId: school.tenantId,
        outcome: 'allowed',
        reasonCode: 'F18_PUBLISHED_TO_PROVISIONED_SCHOOL',
        details: `Published F18 '${publication.publicationId}' v${publication.publicationVersion} to '${school.applicationInstanceId}' (${publication.classGrade}/${publication.academicSession}).`
      });
    }

    let deliveryStatus: 'delivered' | 'queued_school_unavailable' = 'delivered';
    let remoteReference: string | null = null;
    let outageErrorCode: string | null = null;

    if (this.f18DeliveryPort) {
      try {
        const delivery = await this.f18DeliveryPort.deliverF18Publication({
          school,
          publication,
          provenance
        });
        if (delivery.delivered) {
          remoteReference = delivery.remoteReference ?? null;
        } else {
          deliveryStatus = 'queued_school_unavailable';
          outageErrorCode = delivery.errorCode || 'SCHOOL_INSTANCE_UNAVAILABLE';
        }
      } catch (err) {
        deliveryStatus = 'queued_school_unavailable';
        outageErrorCode = err instanceof Error ? err.message : 'SCHOOL_INSTANCE_OUTAGE';
      }

      if (deliveryStatus === 'queued_school_unavailable') {
        this.pendingOutageDeliveries.set(publication.publicationId, {
          publicationId: publication.publicationId,
          applicationInstanceId: school.applicationInstanceId,
          ownerCsuid: owner.csuid,
          queuedAt: new Date(nowMs).toISOString(),
          lastErrorCode: outageErrorCode || 'SCHOOL_INSTANCE_UNAVAILABLE'
        });
        this.recordAudit({
          eventType: 'f18_school_delivery_outage_queued',
          actorCsuid: owner.csuid,
          studentId: null,
          tenantId: school.tenantId,
          schoolId: school.schoolId,
          applicationInstanceId: school.applicationInstanceId,
          outcome: 'queued',
          reasonCode: 'SCHOOL_DELIVERY_QUEUED_PERSONAL_WORKSPACE_PRESERVED',
          details: `Downstream school instance '${school.applicationInstanceId}' unavailable (${outageErrorCode}); publication queued and personal workspace preserved.`
        });
      }
    }

    this.recordAudit({
      eventType: 'f18_school_publish_allowed',
      actorCsuid: owner.csuid,
      studentId: null,
      tenantId: school.tenantId,
      schoolId: school.schoolId,
      applicationInstanceId: school.applicationInstanceId,
      outcome: deliveryStatus === 'delivered' ? 'allowed' : 'queued',
      reasonCode: 'F18_PUBLISHED_WITH_VERIFIED_PROVENANCE',
      details: `Published F18 '${publication.publicationId}' v${publication.publicationVersion} to '${school.applicationInstanceId}' (${deliveryStatus}).`
    });

    return {
      publication,
      provenance: { ...provenance },
      deliveryStatus,
      remoteReference,
      personalWorkspacePreserved: true,
      outageErrorCode
    };
  }

  /**
   * Verifies a school-mediated student access bearer token and validates live school & F18 state.
   */
  private async verifyStudentAccessContext(
    bearerToken: string,
    nowMs = Date.now()
  ): Promise<{ claims: SchoolStudentAccessTokenPayload; school: VerifiedProvisionedSchoolInstance }> {
    if (!bearerToken || !bearerToken.trim()) {
      this.recordAudit({
        eventType: 'f18_student_token_denied',
        actorCsuid: null,
        studentId: null,
        tenantId: null,
        schoolId: null,
        applicationInstanceId: null,
        outcome: 'denied',
        reasonCode: 'F18_STUDENT_AUTH_REQUIRED',
        details: 'Rejected unauthenticated F18 student access request (missing Bearer school token).'
      });
      throw new SchoolIntegrationError(
        'F18_STUDENT_AUTH_REQUIRED',
        'Authenticated school-instance student Bearer token is required; unauthenticated query parameters are not accepted.',
        401
      );
    }

    if (!this.studentTokenVerifier) {
      throw new SchoolIntegrationError(
        'F18_STUDENT_VERIFIER_UNCONFIGURED',
        'School-mediated student token verifier is not configured; refusing unauthenticated student access.',
        503
      );
    }

    const claims = await this.studentTokenVerifier.verifyStudentAccessToken(bearerToken, { nowMs });

    if (claims.enrollmentActive !== true) {
      this.recordAudit({
        eventType: 'f18_student_token_denied',
        actorCsuid: null,
        studentId: claims.studentId,
        tenantId: claims.tenantId,
        schoolId: claims.schoolId,
        applicationInstanceId: claims.applicationInstanceId,
        outcome: 'denied',
        reasonCode: 'F18_STUDENT_ENROLLMENT_INACTIVE',
        details: `Denied student '${claims.studentId}' whose school enrollment is inactive.`
      });
      throw new SchoolIntegrationError(
        'F18_STUDENT_ENROLLMENT_INACTIVE',
        'Student enrollment is no longer active for this school instance.',
        403
      );
    }

    const school = await this.discoverAuthoritativeSchoolInstance({
      applicationInstanceId: claims.applicationInstanceId
    });

    if (school.tenantId !== claims.tenantId || school.schoolId !== claims.schoolId) {
      this.recordAudit({
        eventType: 'f18_student_token_denied',
        actorCsuid: null,
        studentId: claims.studentId,
        tenantId: claims.tenantId,
        schoolId: claims.schoolId,
        applicationInstanceId: claims.applicationInstanceId,
        outcome: 'denied',
        reasonCode: 'F18_STUDENT_SCHOOL_IDENTITY_MISMATCH',
        details: 'Token tenant/school claims disagree with authoritative school instance record.'
      });
      throw new SchoolIntegrationError(
        'F18_STUDENT_SCHOOL_IDENTITY_MISMATCH',
        'Student token school identity does not match the authoritative provisioned school instance.',
        403
      );
    }

    if (school.expectedTokenIssuer && claims.iss !== school.expectedTokenIssuer) {
      this.recordAudit({
        eventType: 'f18_student_token_denied',
        actorCsuid: null,
        studentId: claims.studentId,
        tenantId: school.tenantId,
        schoolId: school.schoolId,
        applicationInstanceId: school.applicationInstanceId,
        outcome: 'denied',
        reasonCode: 'F18_SCHOOL_TOKEN_ISSUER_MISMATCH',
        details: `Token issuer '${claims.iss}' does not match school's authoritative issuer '${school.expectedTokenIssuer}'.`
      });
      throw new SchoolIntegrationError(
        'F18_SCHOOL_TOKEN_ISSUER_MISMATCH',
        'Student token issuer does not match the authoritative school instance issuer.',
        401
      );
    }

    if (!school.f18Provisioned || school.f18Status !== 'active') {
      this.recordAudit({
        eventType: 'f18_student_token_denied',
        actorCsuid: null,
        studentId: claims.studentId,
        tenantId: school.tenantId,
        schoolId: school.schoolId,
        applicationInstanceId: school.applicationInstanceId,
        outcome: 'denied',
        reasonCode: 'F18_SCHOOL_ENTITLEMENT_INACTIVE',
        details: `Denied student '${claims.studentId}': school F18 entitlement is '${school.f18Status}'.`
      });
      throw new SchoolIntegrationError(
        'F18_SCHOOL_ENTITLEMENT_INACTIVE',
        'F18 Student Lecture Notes is not currently active for this school instance.',
        403
      );
    }

    this.recordAudit({
      eventType: 'f18_student_token_verified',
      actorCsuid: null,
      studentId: claims.studentId,
      tenantId: school.tenantId,
      schoolId: school.schoolId,
      applicationInstanceId: school.applicationInstanceId,
      outcome: 'allowed',
      reasonCode: 'F18_STUDENT_CONTEXT_VERIFIED',
      details: `Verified school-mediated student session for '${claims.studentId}' in '${school.applicationInstanceId}' (${claims.classGrade} / ${claims.academicSession}).`
    });

    return { claims, school };
  }

  /**
   * Lists F18 publications authorized for an authenticated school-mediated student.
   */
  async listAuthorizedStudentLibrary(
    bearerToken: string,
    opts?: { nowMs?: number }
  ): Promise<F18StudentPublicationRecord[]> {
    const nowMs = opts?.nowMs ?? Date.now();
    const { claims, school } = await this.verifyStudentAccessContext(bearerToken, nowMs);

    const candidates = this.contentService.listStudentLibraryF18({
      studentId: claims.studentId,
      tenantId: school.tenantId,
      schoolId: school.schoolId,
      classGrade: claims.classGrade,
      academicSession: claims.academicSession
    });

    return candidates.filter(pub => {
      if (pub.applicationInstanceId !== school.applicationInstanceId) return false;
      if (this.revokedPublicationIds.has(pub.publicationId)) return false;
      if (pub.expiresAt && new Date(pub.expiresAt).getTime() <= nowMs) return false;
      const eligibility = this.contentService.isStudentEligibleUnderF18(
        pub.publicationId,
        {
          studentId: claims.studentId,
          tenantId: school.tenantId,
          schoolId: school.schoolId,
          classGrade: claims.classGrade,
          enrolledSubjects: claims.enrolledSubjects,
          academicSession: claims.academicSession,
          isActive: claims.enrollmentActive
        },
        nowMs
      );
      return eligibility.eligible;
    });
  }

  /**
   * Fetches one specific F18 publication for an authenticated school-mediated student.
   */
  async getAuthorizedStudentPublication(
    bearerToken: string,
    publicationId: string,
    opts?: { nowMs?: number }
  ): Promise<F18StudentPublicationRecord> {
    const nowMs = opts?.nowMs ?? Date.now();
    const { claims, school } = await this.verifyStudentAccessContext(bearerToken, nowMs);

    if (this.revokedPublicationIds.has(publicationId)) {
      throw new SchoolIntegrationError(
        'F18_STUDENT_ACCESS_DENIED',
        'Requested publication has been withdrawn or revoked for this school instance.',
        403
      );
    }

    const eligibility = this.contentService.isStudentEligibleUnderF18(
      publicationId,
      {
        studentId: claims.studentId,
        tenantId: school.tenantId,
        schoolId: school.schoolId,
        classGrade: claims.classGrade,
        enrolledSubjects: claims.enrolledSubjects,
        academicSession: claims.academicSession,
        isActive: claims.enrollmentActive
      },
      nowMs
    );
    if (!eligibility.eligible) {
      throw new SchoolIntegrationError(
        'F18_STUDENT_ACCESS_DENIED',
        eligibility.reasonMessage || 'Student is not eligible to access this F18 publication.',
        403
      );
    }

    const publication = this.contentService.getStudentPublicationF18(
      {
        studentId: claims.studentId,
        tenantId: school.tenantId,
        schoolId: school.schoolId,
        classGrade: claims.classGrade,
        academicSession: claims.academicSession
      },
      publicationId
    );

    if (publication.applicationInstanceId !== school.applicationInstanceId) {
      throw new SchoolIntegrationError(
        'F18_STUDENT_ACCESS_DENIED',
        'Publication belongs to a different school application instance.',
        403
      );
    }

    return publication;
  }
}
