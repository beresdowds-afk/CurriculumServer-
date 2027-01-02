/**
 * Independent Teacher's Suite — Individual Educator Identity, Portable CSUID,
 * Server-Verified Individual Subscription Entitlement & Exclusive Owner Access Gate.
 *
 * ARCHITECTURAL BOUNDARY CLARIFICATION (F0 Naming Reconciliation):
 *   - This service (`TeacherSuiteIndividualIdentityService`, backward-compatible export
 *     `F0TeacherIdentityService`) governs ONLY the Independent Teacher's Suite individual
 *     educator access layer.
 *   - Canonical School-Instance F0 is `school_instance_iam` (SIRAT + SCME/F0 boundary),
 *     which is a mandatory, standard, non-billable school-instance foundation and is
 *     NEVER owned, provisioned, or controlled by Teacher's Suite.
 *
 * Security & Durability Guarantees:
 *   - Durable PostgreSQL 17 persistence (`teachers_suite` dedicated Cloud SQL DB) with
 *     fail-closed production enforcement (no silent production fallback to in-memory Maps).
 *   - Email ownership is NEVER marked verified automatically on registration; requires
 *     durable OTP verification or cryptographically verified external IdP proof.
 *   - Individual subscription activation requires server-side payment provider verification
 *     (never trusting client-supplied `paymentVerified` or `amountPaidNgn` flags).
 *   - School affiliation linking/revocation never transfers or deletes personal workspace ownership.
 *   - TRCN registration proves professional credentials ONLY — never authenticates or grants access.
 */

import { createHmac, randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type {
  CsuidIdentityRecord,
  TeacherSchoolAffiliationRecord,
  TeacherSuiteBillingCycle,
  TeacherSuiteEntitlementSnapshot,
  TeacherSuiteOwnershipTransferRecord,
  TeacherSuitePriceBookPlan,
  TeacherSuiteSecurityAuditEvent,
  TeacherSuiteSessionRecord,
  TeacherSuiteSubscriptionRecord,
  TeacherSuiteSubscriptionStatus,
  TeacherSuiteWorkspaceRecord,
  TeacherTrcnVerificationRecord
} from '../../packages/shared-types/src/teachersSuite';
import { createInitialNigeriaDraftPriceBook } from '../commercial/defaultDraftPriceBook';
import { CsIamIdentityService, isValidCsuidFormat } from '../scme/csIamIdentityService';
import type { Csuid } from '../../packages/shared-types/src/universalIdentity';
import {
  InMemoryTeachersSuiteDurableStore,
  type DurableEmailVerificationChallenge,
  type DurablePaymentVerificationRecord,
  type TeachersSuiteDurableStore
} from './teachersSuiteDurableRepository';

export const TEACHERS_SUITE_IDENTITY_BOUNDARY = 'independent_teachers_suite_individual_access' as const;

export type F0TeacherAccessErrorCode =
  | 'F0_INVALID_INPUT'
  | 'F0_DUPLICATE_IDENTITY'
  | 'F0_AUTHENTICATION_FAILED'
  | 'F0_RATE_LIMITED'
  | 'F0_ACCOUNT_SUSPENDED'
  | 'F0_SESSION_INVALID'
  | 'F0_SESSION_REVOKED'
  | 'F0_SESSION_EXPIRED'
  | 'F0_WORKSPACE_NOT_FOUND'
  | 'F0_OWNER_MISMATCH_DENIED'
  | 'F0_IDENTIFIER_TAMPERING_DENIED'
  | 'F0_SUBSCRIPTION_REQUIRED'
  | 'F0_SUBSCRIPTION_EXPIRED_READ_ONLY'
  | 'F0_FAIR_USE_QUOTA_EXCEEDED'
  | 'F0_TRCN_CANNOT_AUTHENTICATE'
  | 'F0_OWNERSHIP_TRANSFER_DENIED'
  | 'F0_SIGNING_SECRET_UNCONFIGURED'
  | 'F0_DURABLE_STORE_REQUIRED'
  | 'F0_EMAIL_VERIFICATION_FAILED'
  | 'F0_EMAIL_VERIFICATION_EXPIRED'
  | 'F0_EMAIL_ALREADY_VERIFIED'
  | 'F0_PAYMENT_VERIFIER_UNCONFIGURED'
  | 'F0_PAYMENT_VERIFICATION_FAILED'
  | 'F0_PAYMENT_REFERENCE_REPLAYED'
  | 'F0_NOT_FOUND';

export interface VerifiedTeacherSuitePaymentReceipt {
  verified: boolean;
  paymentReference: string;
  provider: 'paystack' | 'flutterwave' | 'interswitch' | 'teachers_suite_checkout';
  providerTransactionId: string;
  status: 'succeeded' | 'pending' | 'failed' | 'refunded' | 'reversed' | 'chargeback';
  payerCsuid: string;
  payerEmail?: string | null;
  productCode: 'TEACHERS_SUITE_INDIVIDUAL';
  planCode: 'TEACHERS_SUITE_TERM' | 'TEACHERS_SUITE_ACADEMIC_SESSION';
  currency: 'NGN';
  amountPaidNgn: number;
  verifiedAt: string;
}

/**
 * Isolated Server-Side Payment Verification Port strictly for Independent Teacher's Suite
 * individual educator subscriptions. Separate from Curriculum Billing Payments (platform SaaS)
 * and School Payment Provider Provisioner (school fee collections).
 */
export interface TeacherSuitePaymentVerificationPort {
  verifyPaymentTransaction(input: {
    paymentReference: string;
    expectedPayerCsuid: string;
    expectedPayerEmail: string;
    expectedPlanCode: 'TEACHERS_SUITE_TERM' | 'TEACHERS_SUITE_ACADEMIC_SESSION';
    expectedAmountNgn: number;
    expectedCurrency: 'NGN';
  }): Promise<VerifiedTeacherSuitePaymentReceipt>;
}

export interface VerifiedExternalIdpEmailProof {
  provider: 'google_oidc' | 'verified_idp';
  subject: string;
  email: string;
  emailVerified: true;
  proofReference: string;
}

export class F0TeacherAccessError extends Error {
  constructor(
    public readonly code: F0TeacherAccessErrorCode,
    message: string,
    public readonly httpStatus = 403,
    public readonly details?: Record<string, string | number | boolean | null>
  ) {
    super(message);
    this.name = 'F0TeacherAccessError';
  }
}

interface InternalCsuidUser {
  record: CsuidIdentityRecord;
  passwordSalt: string;
  passwordHash: string;
}

interface RecoveryTokenRecord {
  tokenHash: string;
  csuid: string;
  expiresAtMs: number;
  consumed: boolean;
}

export interface VerifiedF0OwnerContext {
  csuid: string;
  email: string;
  fullName: string;
  workspace: TeacherSuiteWorkspaceRecord;
  session: TeacherSuiteSessionRecord;
  subscription: TeacherSuiteSubscriptionRecord | null;
  entitlement: TeacherSuiteEntitlementSnapshot;
  trcnVerification: TeacherTrcnVerificationRecord | null;
  schoolAffiliations: TeacherSchoolAffiliationRecord[];
}

export interface VerifyExclusiveOwnerAccessInput {
  sessionToken: string;
  targetWorkspaceId?: string | null;
  claimedCsuid?: string | null;
  claimedSubscriptionId?: string | null;
  requireActiveEntitlement?: boolean;
  allowExpiredReadOnly?: boolean;
  /**
   * Explicitly permits an authenticated, non-suspended owner to access statutory
   * legal/privacy self-service endpoints (e.g. viewing acceptances or withdrawing
   * optional consents) prior to paid subscription activation. Defaults to false
   * so all workspace and billing operations remain fail-closed.
   */
  allowAuthenticatedOwnerWithoutSubscription?: boolean;
  nowMs?: number;
}

const SESSION_TOKEN_PREFIX = 'f0ts_v1.';
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const MAX_FAILED_LOGINS_WINDOW = 5;
const FAILED_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function normalizeEmail(email: string): string {
  return String(email || '').trim().toLowerCase();
}

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 32).toString('hex');
}

function sha256Hex(value: string): string {
  return createHmac('sha256', 'cs_f0_ts_hash_v1').update(value).digest('hex');
}

export class F0TeacherIdentityService {
  public readonly identityBoundary = TEACHERS_SUITE_IDENTITY_BOUNDARY;
  public readonly ownsSchoolInstanceF0 = false as const;

  private readonly signingSecret: string;
  private readonly signingSecretConfigured: boolean;
  private readonly csIamService: CsIamIdentityService;
  private readonly durableStore: TeachersSuiteDurableStore;
  private readonly paymentVerificationPort?: TeacherSuitePaymentVerificationPort;
  private readonly durablePersistenceFailures: string[] = [];

  private readonly usersByCsuid = new Map<string, InternalCsuidUser>();
  private readonly csuidByEmail = new Map<string, string>();
  private readonly workspacesById = new Map<string, TeacherSuiteWorkspaceRecord>();
  private readonly workspaceIdByOwner = new Map<string, string>();
  private readonly sessionsById = new Map<string, TeacherSuiteSessionRecord>();
  private readonly subscriptionsById = new Map<string, TeacherSuiteSubscriptionRecord>();
  private readonly latestSubscriptionByOwner = new Map<string, string>();
  private readonly emailChallengesById = new Map<string, DurableEmailVerificationChallenge>();
  private readonly emailChallengeIssueTimestamps = new Map<string, number[]>();
  private readonly paymentVerificationsByRef = new Map<string, DurablePaymentVerificationRecord>();
  private readonly trcnByCsuid = new Map<string, TeacherTrcnVerificationRecord>();
  private readonly trcnNumberToCsuid = new Map<string, string>();
  private readonly affiliationsByCsuid = new Map<string, TeacherSchoolAffiliationRecord[]>();
  private readonly ownershipTransfers: TeacherSuiteOwnershipTransferRecord[] = [];
  private readonly recoveryTokens = new Map<string, RecoveryTokenRecord>();
  private readonly failedLoginTimestamps = new Map<string, number[]>();
  private readonly auditEvents: TeacherSuiteSecurityAuditEvent[] = [];
  private readonly priceBookPlans = new Map<
    'TEACHERS_SUITE_TERM' | 'TEACHERS_SUITE_ACADEMIC_SESSION',
    TeacherSuitePriceBookPlan
  >();

  constructor(options?: {
    signingSecret?: string;
    csIamService?: CsIamIdentityService;
    durableStore?: TeachersSuiteDurableStore;
    paymentVerificationPort?: TeacherSuitePaymentVerificationPort;
    failFastOnMissingSecret?: boolean;
  }) {
    const configuredSecret =
      options?.signingSecret?.trim() ||
      process.env.TEACHERS_SUITE_SESSION_SECRET?.trim() ||
      process.env.CONTROL_PLANE_SECRET?.trim();
    const hasValidSecret = Boolean(configuredSecret && configuredSecret.length >= 32);
    const isProd = process.env.NODE_ENV === 'production';
    const failFast = options?.failFastOnMissingSecret ?? process.env.TEACHERS_SUITE_FAIL_FAST_ON_BOOT === 'true';

    // Defect 4 Remediation: Fail closed in production when no dedicated PostgreSQL 17
    // durable store is configured. Never silently fall back to in-memory Maps in production.
    if (isProd && (!options?.durableStore || options.durableStore.storageKind !== 'postgres_cloud_sql_pg17')) {
      throw new F0TeacherAccessError(
        'F0_DURABLE_STORE_REQUIRED',
        'Independent Teacher Suite requires a dedicated Cloud SQL PostgreSQL 17 durable store in production; in-memory fallback is prohibited.',
        503
      );
    }
    this.durableStore = options?.durableStore ?? new InMemoryTeachersSuiteDurableStore();
    this.paymentVerificationPort = options?.paymentVerificationPort;

    if (isProd && !hasValidSecret) {
      if (failFast) {
        throw new Error(
          'F0TeacherIdentityService requires TEACHERS_SUITE_SESSION_SECRET or CONTROL_PLANE_SECRET (>= 32 chars) in production.'
        );
      }
      console.error(
        '[F0TeacherIdentity] Session signing secret is not configured (fail-closed active): set TEACHERS_SUITE_SESSION_SECRET or CONTROL_PLANE_SECRET (>= 32 chars) in production to enable Teacher Suite sessions.'
      );
      this.signingSecretConfigured = false;
      this.signingSecret = randomBytes(32).toString('hex');
    } else {
      this.signingSecretConfigured = true;
      this.signingSecret = hasValidSecret ? configuredSecret! : randomBytes(32).toString('hex');
    }
    this.csIamService =
      options?.csIamService ??
      new CsIamIdentityService({
        signingSecret: this.signingSecretConfigured ? this.signingSecret : undefined,
        failFastOnMissingSecret: failFast
      });

    this.seedPlansFromControlPlanePriceBook();
  }

  getStorageBoundaryInfo(): {
    storageKind: TeachersSuiteDurableStore['storageKind'];
    databaseBoundary: TeachersSuiteDurableStore['databaseBoundary'];
    identityBoundary: typeof TEACHERS_SUITE_IDENTITY_BOUNDARY;
    ownsSchoolInstanceF0: false;
    paymentVerifierConfigured: boolean;
  } {
    return {
      storageKind: this.durableStore.storageKind,
      databaseBoundary: this.durableStore.databaseBoundary,
      identityBoundary: this.identityBoundary,
      ownsSchoolInstanceF0: false,
      paymentVerifierConfigured: Boolean(this.paymentVerificationPort)
    };
  }

  private persistAsync(op: () => Promise<void>, label: string): void {
    void op().catch(err => {
      this.durablePersistenceFailures.push(
        `${label}:${err instanceof Error ? err.message : String(err)}`
      );
    });
  }

  /**
   * Hydrates runtime caches from the durable PostgreSQL 17 store on service startup / restart,
   * preserving identities, sessions, workspaces, subscriptions, email challenges, payment receipts,
   * TRCN records, school affiliations, recovery tokens, and security audit history.
   */
  async hydrateFromDurableStore(): Promise<{
    identitiesLoaded: number;
    workspacesLoaded: number;
    sessionsLoaded: number;
    subscriptionsLoaded: number;
    paymentVerificationsLoaded: number;
    affiliationsLoaded: number;
  }> {
    const snap = await this.durableStore.loadSnapshot();
    this.usersByCsuid.clear();
    this.csuidByEmail.clear();
    this.workspacesById.clear();
    this.workspaceIdByOwner.clear();
    this.sessionsById.clear();
    this.subscriptionsById.clear();
    this.latestSubscriptionByOwner.clear();
    this.emailChallengesById.clear();
    this.paymentVerificationsByRef.clear();
    this.trcnByCsuid.clear();
    this.trcnNumberToCsuid.clear();
    this.affiliationsByCsuid.clear();
    this.recoveryTokens.clear();
    this.ownershipTransfers.length = 0;
    this.auditEvents.length = 0;

    for (const id of snap.identities) {
      const [salt, hash] = id.passwordHash.includes(':')
        ? id.passwordHash.split(':', 2)
        : ['', id.passwordHash];
      const record: CsuidIdentityRecord = {
        csuid: id.csuid,
        email: id.emailNormalized,
        fullName: id.fullName,
        phoneNumber: null,
        status: id.status === 'revoked' ? 'suspended' : id.status,
        mfaEnabled: id.mfaEnabled,
        emailVerified: id.emailVerified,
        emailVerifiedAt: id.emailVerifiedAt,
        emailVerificationMethod: id.emailVerificationMethod,
        createdAt: id.createdAt,
        updatedAt: id.updatedAt
      };
      this.usersByCsuid.set(id.csuid, { record, passwordSalt: salt, passwordHash: hash });
      this.csuidByEmail.set(id.emailNormalized, id.csuid);
    }
    for (const ws of snap.workspaces) {
      this.workspacesById.set(ws.workspaceId, { ...ws });
      this.workspaceIdByOwner.set(ws.ownerCsuid, ws.workspaceId);
    }
    for (const s of snap.sessions) {
      this.sessionsById.set(s.sessionId, { ...s });
    }
    for (const sub of snap.subscriptions) {
      this.subscriptionsById.set(sub.subscriptionId, { ...sub });
      this.latestSubscriptionByOwner.set(sub.ownerCsuid, sub.subscriptionId);
    }
    for (const ch of snap.emailChallenges) {
      this.emailChallengesById.set(ch.challengeId, { ...ch });
    }
    for (const pv of snap.paymentVerifications) {
      this.paymentVerificationsByRef.set(pv.paymentReference, { ...pv });
    }
    for (const t of snap.trcnRecords) {
      this.trcnByCsuid.set(t.csuid, { ...t });
      this.trcnNumberToCsuid.set(t.trcnRegistrationNumber, t.csuid);
    }
    for (const aff of snap.affiliations) {
      const list = this.affiliationsByCsuid.get(aff.csuid) || [];
      list.push({ ...aff });
      this.affiliationsByCsuid.set(aff.csuid, list);
    }
    for (const trf of snap.ownershipTransfers) {
      this.ownershipTransfers.push({ ...trf });
    }
    for (const rec of snap.recoveryTokens) {
      this.recoveryTokens.set(rec.tokenHash, {
        tokenHash: rec.tokenHash,
        csuid: rec.ownerCsuid,
        expiresAtMs: new Date(rec.expiresAt).getTime(),
        consumed: Boolean(rec.usedAt)
      });
    }
    for (const ev of snap.auditEvents) {
      this.auditEvents.push({ ...ev });
    }

    return {
      identitiesLoaded: snap.identities.length,
      workspacesLoaded: snap.workspaces.length,
      sessionsLoaded: snap.sessions.length,
      subscriptionsLoaded: snap.subscriptions.length,
      paymentVerificationsLoaded: snap.paymentVerifications.length,
      affiliationsLoaded: snap.affiliations.length
    };
  }

  /**
   * Flushes current state to the durable store synchronously-awaitable for tests & graceful shutdown.
   */
  async flushToDurableStore(): Promise<void> {
    for (const [csuid, u] of this.usersByCsuid.entries()) {
      await this.durableStore.upsertIdentity({
        csuid,
        emailNormalized: u.record.email,
        fullName: u.record.fullName,
        passwordHash: `${u.passwordSalt}:${u.passwordHash}`,
        status: u.record.status === 'locked' ? 'suspended' : u.record.status,
        emailVerified: Boolean(u.record.emailVerified),
        emailVerifiedAt: u.record.emailVerifiedAt ?? null,
        emailVerificationMethod: u.record.emailVerificationMethod ?? null,
        emailVerificationProofRef: u.record.emailVerified ? `verified:${csuid}` : null,
        mfaEnabled: u.record.mfaEnabled,
        createdAt: u.record.createdAt,
        updatedAt: u.record.updatedAt
      });
    }
    for (const ws of this.workspacesById.values()) {
      await this.durableStore.upsertWorkspace(ws);
    }
    for (const s of this.sessionsById.values()) {
      await this.durableStore.upsertSession(s);
    }
    for (const sub of this.subscriptionsById.values()) {
      await this.durableStore.upsertSubscription(sub);
    }
    for (const ch of this.emailChallengesById.values()) {
      await this.durableStore.upsertEmailChallenge(ch);
    }
    for (const pv of this.paymentVerificationsByRef.values()) {
      await this.durableStore.upsertPaymentVerification(pv);
    }
    for (const trcn of this.trcnByCsuid.values()) {
      await this.durableStore.upsertTrcnRecord(trcn);
    }
    for (const list of this.affiliationsByCsuid.values()) {
      for (const aff of list) {
        await this.durableStore.upsertAffiliation(aff);
      }
    }
    for (const rec of this.recoveryTokens.values()) {
      await this.durableStore.upsertRecoveryToken({
        tokenHash: rec.tokenHash,
        ownerCsuid: rec.csuid,
        expiresAt: new Date(rec.expiresAtMs).toISOString(),
        usedAt: rec.consumed ? new Date().toISOString() : null,
        createdAt: new Date().toISOString()
      });
    }
  }

  private requireSigningSecret(): string {
    if (!this.signingSecretConfigured) {
      throw new F0TeacherAccessError(
        'F0_SIGNING_SECRET_UNCONFIGURED',
        'Teacher Suite session signing is unavailable until TEACHERS_SUITE_SESSION_SECRET or CONTROL_PLANE_SECRET (>= 32 chars) is configured.',
        503
      );
    }
    return this.signingSecret;
  }

  getCsIamService(): CsIamIdentityService {
    return this.csIamService;
  }

  private seedPlansFromControlPlanePriceBook(): void {
    const priceBook = createInitialNigeriaDraftPriceBook();
    const termItem = priceBook.items.find(i => i.serviceId === 'TEACHERS_SUITE_TERM');
    const sessionItem = priceBook.items.find(i => i.serviceId === 'TEACHERS_SUITE_ACADEMIC_SESSION');
    const now = new Date().toISOString();

    this.priceBookPlans.set('TEACHERS_SUITE_TERM', {
      planCode: 'TEACHERS_SUITE_TERM',
      billingCycle: 'term_4_months',
      displayName: termItem?.displayName || "Teacher's Suite — Individual Term Subscription (4 Months)",
      durationMonths: 4,
      termsCovered: 1,
      currency: 'NGN',
      amountNgn: Number(termItem?.amountNgn ?? 13000),
      gracePeriodDays: Number((termItem?.metadata as Record<string, unknown> | undefined)?.configurableGracePeriodDays ?? 7),
      monthlyAiGenerationQuota: Number(
        (termItem?.metadata as Record<string, unknown> | undefined)?.monthlyAiGenerationQuota ?? 150
      ),
      monthlyAiTokenCap: Number(
        (termItem?.metadata as Record<string, unknown> | undefined)?.monthlyAiTokenCap ?? 750000
      ),
      priceSource: 'control_plane_price_book',
      editableInControlPlane: true,
      updatedAt: now
    });

    this.priceBookPlans.set('TEACHERS_SUITE_ACADEMIC_SESSION', {
      planCode: 'TEACHERS_SUITE_ACADEMIC_SESSION',
      billingCycle: 'academic_session_12_months',
      displayName:
        sessionItem?.displayName || "Teacher's Suite — Individual Academic Session Subscription (12 Months / 3 Terms)",
      durationMonths: 12,
      termsCovered: 3,
      currency: 'NGN',
      amountNgn: Number(sessionItem?.amountNgn ?? 35000),
      gracePeriodDays: Number(
        (sessionItem?.metadata as Record<string, unknown> | undefined)?.configurableGracePeriodDays ?? 7
      ),
      monthlyAiGenerationQuota: Number(
        (sessionItem?.metadata as Record<string, unknown> | undefined)?.monthlyAiGenerationQuota ?? 200
      ),
      monthlyAiTokenCap: Number(
        (sessionItem?.metadata as Record<string, unknown> | undefined)?.monthlyAiTokenCap ?? 1000000
      ),
      priceSource: 'control_plane_price_book',
      editableInControlPlane: true,
      updatedAt: now
    });
  }

  private recordAudit(event: Omit<TeacherSuiteSecurityAuditEvent, 'eventId' | 'timestamp'>): void {
    this.auditEvents.push({
      eventId: `f0evt_${randomUUID()}`,
      timestamp: new Date().toISOString(),
      ...event
    });
  }

  private signSessionToken(sessionId: string, csuid: string): string {
    const sig = createHmac('sha256', this.requireSigningSecret())
      .update(`${sessionId}:${csuid}`)
      .digest('base64url');
    return `${SESSION_TOKEN_PREFIX}${sessionId}.${sig}`;
  }

  private parseAndVerifySessionToken(token: string): { sessionId: string; session: TeacherSuiteSessionRecord } {
    const secret = this.requireSigningSecret();
    if (!token || !token.startsWith(SESSION_TOKEN_PREFIX)) {
      throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Authentication session is missing or invalid.', 401);
    }
    const body = token.slice(SESSION_TOKEN_PREFIX.length);
    const dotIdx = body.indexOf('.');
    if (dotIdx <= 0) {
      throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Authentication session token is malformed.', 401);
    }
    const sessionId = body.slice(0, dotIdx);
    const providedSig = body.slice(dotIdx + 1);
    const session = this.sessionsById.get(sessionId);
    if (!session) {
      throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Authentication session could not be verified.', 401);
    }
    const expectedSig = createHmac('sha256', secret)
      .update(`${session.sessionId}:${session.csuid}`)
      .digest('base64url');
    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Authentication session signature is invalid.', 401);
    }
    return { sessionId, session };
  }

  // ---------------------------------------------------------------------------
  // 1. PORTABLE UNIVERSAL IDENTITY (CSUID)
  // ---------------------------------------------------------------------------

  registerCsuid(input: {
    email: string;
    fullName: string;
    password: string;
    phoneNumber?: string | null;
    verifiedIdpProof?: VerifiedExternalIdpEmailProof | null;
  }): CsuidIdentityRecord {
    const email = normalizeEmail(input.email);
    const fullName = String(input.fullName || '').trim();
    const password = String(input.password || '');

    if (!email || !email.includes('@') || !fullName) {
      throw new F0TeacherAccessError('F0_INVALID_INPUT', 'Valid email and fullName are required.', 400);
    }
    if (password.length < 10) {
      throw new F0TeacherAccessError(
        'F0_INVALID_INPUT',
        'Password must be at least 10 characters long.',
        400
      );
    }
    if (this.csuidByEmail.has(email) || this.csIamService.resolveByVerifiedEmail(email)) {
      throw new F0TeacherAccessError(
        'F0_DUPLICATE_IDENTITY',
        'A Curriculum Server universal identity already exists for this email. Reuse your existing CSUID instead of duplicating identity.',
        409
      );
    }

    // Defect 5 Remediation: NEVER hardcode emailVerified = true on registration.
    // Email starts unverified unless a cryptographically verified external IdP proof
    // matching this exact email is explicitly supplied by a trusted server verifier.
    const hasVerifiedIdpProof = Boolean(
      input.verifiedIdpProof &&
        input.verifiedIdpProof.emailVerified === true &&
        normalizeEmail(input.verifiedIdpProof.email) === email &&
        input.verifiedIdpProof.proofReference.trim().length >= 8 &&
        input.verifiedIdpProof.subject.trim().length >= 3
    );

    const centralIdentity = this.csIamService.registerHumanIdentity({
      fullName,
      email,
      emailVerified: hasVerifiedIdpProof,
      emailVerificationMethod: hasVerifiedIdpProof
        ? input.verifiedIdpProof!.provider === 'google_oidc'
          ? 'verified_oidc_google'
          : 'migration_verified_continuity'
        : undefined,
      emailProofReference: hasVerifiedIdpProof ? input.verifiedIdpProof!.proofReference.trim() : null,
      phoneNumber: input.phoneNumber?.trim() || null
    });
    const now = centralIdentity.createdAt;
    const csuid = centralIdentity.csuid;
    const passwordSalt = randomBytes(16).toString('hex');
    const passwordHash = hashPassword(password, passwordSalt);
    const record: CsuidIdentityRecord = {
      csuid,
      email,
      fullName,
      phoneNumber: input.phoneNumber?.trim() || null,
      status: 'active',
      mfaEnabled: false,
      emailVerified: hasVerifiedIdpProof,
      emailVerifiedAt: hasVerifiedIdpProof ? now : null,
      emailVerificationMethod: hasVerifiedIdpProof ? input.verifiedIdpProof!.provider : null,
      createdAt: now,
      updatedAt: now
    };

    this.usersByCsuid.set(csuid, { record, passwordSalt, passwordHash });
    this.csuidByEmail.set(email, csuid);
    this.persistAsync(
      () =>
        this.durableStore.upsertIdentity({
          csuid,
          emailNormalized: email,
          fullName,
          passwordHash: `${passwordSalt}:${passwordHash}`,
          status: 'active',
          emailVerified: hasVerifiedIdpProof,
          emailVerifiedAt: hasVerifiedIdpProof ? now : null,
          emailVerificationMethod: hasVerifiedIdpProof ? input.verifiedIdpProof!.provider : null,
          emailVerificationProofRef: hasVerifiedIdpProof ? input.verifiedIdpProof!.proofReference.trim() : null,
          mfaEnabled: false,
          createdAt: now,
          updatedAt: now
        }),
      'upsertIdentity'
    );
    this.recordAudit({
      eventType: 'csuid_registered',
      actorCsuid: csuid,
      targetWorkspaceId: null,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: hasVerifiedIdpProof ? 'CSUID_CREATED_IDP_VERIFIED' : 'CSUID_CREATED_EMAIL_UNVERIFIED',
      details: `Registered universal Curriculum Server identity ${csuid} via central CS-IAM registry (emailVerified=${hasVerifiedIdpProof}).`
    });
    return { ...record };
  }

  getIdentityByCsuid(csuid: string): CsuidIdentityRecord | null {
    const entry = this.usersByCsuid.get(csuid);
    return entry ? { ...entry.record } : null;
  }

  /**
   * Issues a single-use, expiring (10-minute), rate-limited OTP challenge for email ownership verification.
   */
  issueEmailVerificationOtp(input: {
    csuid: string;
    nowMs?: number;
  }): { challengeId: string; otpCode: string; expiresAt: string; email: string } {
    const nowMs = input.nowMs ?? Date.now();
    const user = this.usersByCsuid.get(input.csuid);
    if (!user) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', 'Identity not found.', 404);
    }
    if (user.record.emailVerified) {
      throw new F0TeacherAccessError('F0_EMAIL_ALREADY_VERIFIED', 'Email address is already verified.', 409);
    }

    const recent = (this.emailChallengeIssueTimestamps.get(input.csuid) || []).filter(
      ts => nowMs - ts < FAILED_LOGIN_WINDOW_MS
    );
    if (recent.length >= 5) {
      throw new F0TeacherAccessError(
        'F0_RATE_LIMITED',
        'Too many email verification challenges requested. Please wait before retrying.',
        429
      );
    }
    recent.push(nowMs);
    this.emailChallengeIssueTimestamps.set(input.csuid, recent);

    const challengeId = `emv_${randomUUID()}`;
    const otpCode = String(randomInt(100000, 999999));
    const expiresAt = new Date(nowMs + 10 * 60 * 1000).toISOString();
    const challenge: DurableEmailVerificationChallenge = {
      challengeId,
      ownerCsuid: input.csuid,
      emailNormalized: user.record.email,
      otpHash: sha256Hex(`${challengeId}:${user.record.email}:${otpCode}`),
      expiresAt,
      consumedAt: null,
      attemptCount: 0,
      maxAttempts: 5,
      createdAt: new Date(nowMs).toISOString()
    };
    this.emailChallengesById.set(challengeId, challenge);
    this.persistAsync(() => this.durableStore.upsertEmailChallenge(challenge), 'upsertEmailChallenge');
    return { challengeId, otpCode, expiresAt, email: user.record.email };
  }

  /**
   * Verifies email ownership using a single-use, unexpired OTP challenge and updates CS-IAM.
   */
  verifyEmailWithOtp(input: {
    csuid: string;
    challengeId: string;
    otpCode: string;
    nowMs?: number;
  }): CsuidIdentityRecord {
    const nowMs = input.nowMs ?? Date.now();
    const user = this.usersByCsuid.get(input.csuid);
    if (!user) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', 'Identity not found.', 404);
    }
    const challenge = this.emailChallengesById.get(String(input.challengeId || '').trim());
    if (!challenge || challenge.ownerCsuid !== input.csuid) {
      throw new F0TeacherAccessError(
        'F0_EMAIL_VERIFICATION_FAILED',
        'Email verification challenge is invalid.',
        400
      );
    }
    if (challenge.consumedAt) {
      throw new F0TeacherAccessError(
        'F0_EMAIL_VERIFICATION_FAILED',
        'Email verification challenge has already been consumed.',
        409
      );
    }
    if (new Date(challenge.expiresAt).getTime() <= nowMs) {
      throw new F0TeacherAccessError(
        'F0_EMAIL_VERIFICATION_EXPIRED',
        'Email verification challenge has expired.',
        410
      );
    }
    if (challenge.attemptCount >= challenge.maxAttempts) {
      throw new F0TeacherAccessError(
        'F0_RATE_LIMITED',
        'Maximum email verification attempts exceeded for this challenge.',
        429
      );
    }

    const expectedBuf = Buffer.from(challenge.otpHash, 'hex');
    const providedHash = sha256Hex(`${challenge.challengeId}:${challenge.emailNormalized}:${String(input.otpCode || '').trim()}`);
    const providedBuf = Buffer.from(providedHash, 'hex');
    challenge.attemptCount += 1;
    if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
      this.persistAsync(() => this.durableStore.upsertEmailChallenge(challenge), 'upsertEmailChallenge');
      throw new F0TeacherAccessError(
        'F0_EMAIL_VERIFICATION_FAILED',
        'Invalid email verification OTP code.',
        400
      );
    }

    const nowIso = new Date(nowMs).toISOString();
    challenge.consumedAt = nowIso;
    user.record.emailVerified = true;
    user.record.emailVerifiedAt = nowIso;
    user.record.emailVerificationMethod = 'email_otp';
    user.record.updatedAt = nowIso;

    if (isValidCsuidFormat(input.csuid)) {
      this.csIamService.associateVerifiedEmail({
        csuid: input.csuid,
        email: user.record.email,
        verificationMethod: 'email_otp',
        proofReference: `otp_challenge:${challenge.challengeId}`,
        setAsPrimary: true
      });
    }

    this.persistAsync(() => this.durableStore.upsertEmailChallenge(challenge), 'upsertEmailChallenge');
    this.persistAsync(
      () =>
        this.durableStore.upsertIdentity({
          csuid: input.csuid,
          emailNormalized: user.record.email,
          fullName: user.record.fullName,
          passwordHash: `${user.passwordSalt}:${user.passwordHash}`,
          status: user.record.status === 'locked' ? 'suspended' : user.record.status,
          emailVerified: true,
          emailVerifiedAt: nowIso,
          emailVerificationMethod: 'email_otp',
          emailVerificationProofRef: `otp_challenge:${challenge.challengeId}`,
          mfaEnabled: user.record.mfaEnabled,
          createdAt: user.record.createdAt,
          updatedAt: nowIso
        }),
      'upsertIdentity'
    );
    this.recordAudit({
      eventType: 'csuid_registered',
      actorCsuid: input.csuid,
      targetWorkspaceId: this.workspaceIdByOwner.get(input.csuid) || null,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: 'EMAIL_OWNERSHIP_VERIFIED_OTP',
      details: `Verified email ownership via single-use OTP challenge ${challenge.challengeId}.`
    });
    return { ...user.record };
  }

  /**
   * Verifies email ownership from a cryptographically verified external IdP proof (e.g., Google OIDC).
   */
  verifyEmailFromIdpClaim(input: {
    csuid: string;
    proof: VerifiedExternalIdpEmailProof;
    nowMs?: number;
  }): CsuidIdentityRecord {
    const nowMs = input.nowMs ?? Date.now();
    const user = this.usersByCsuid.get(input.csuid);
    if (!user) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', 'Identity not found.', 404);
    }
    if (
      !input.proof ||
      input.proof.emailVerified !== true ||
      normalizeEmail(input.proof.email) !== user.record.email ||
      input.proof.proofReference.trim().length < 8
    ) {
      throw new F0TeacherAccessError(
        'F0_EMAIL_VERIFICATION_FAILED',
        'Verified external IdP proof does not match the registered email or lacks proof reference.',
        403
      );
    }
    const nowIso = new Date(nowMs).toISOString();
    user.record.emailVerified = true;
    user.record.emailVerifiedAt = nowIso;
    user.record.emailVerificationMethod = input.proof.provider;
    user.record.updatedAt = nowIso;

    if (isValidCsuidFormat(input.csuid)) {
      this.csIamService.associateVerifiedEmail({
        csuid: input.csuid,
        email: user.record.email,
        verificationMethod:
          input.proof.provider === 'google_oidc' ? 'verified_oidc_google' : 'migration_verified_continuity',
        proofReference: input.proof.proofReference.trim(),
        setAsPrimary: true
      });
    }
    return { ...user.record };
  }

  /**
   * Links an existing verified CS-IAM CSUID (e.g., an existing school teacher) into Teacher's Suite
   * using a single-use CS-IAM link proof token without duplicating identity or granting school access.
   */
  linkExistingCsuidIdentity(input: {
    csuid: Csuid;
    email: string;
    password: string;
    linkToken: string;
    fullName?: string;
  }): CsuidIdentityRecord {
    const email = normalizeEmail(input.email);
    const password = String(input.password || '');
    if (!email || !email.includes('@') || password.length < 10) {
      throw new F0TeacherAccessError('F0_INVALID_INPUT', 'Valid email and password (>= 10 chars) are required.', 400);
    }
    const centralIdentity = this.csIamService.getIdentity(input.csuid);
    if (!centralIdentity || centralIdentity.status !== 'active') {
      throw new F0TeacherAccessError('F0_ACCOUNT_SUSPENDED', 'Existing CSUID could not be verified or is inactive.', 403);
    }
    if (this.usersByCsuid.has(input.csuid)) {
      throw new F0TeacherAccessError('F0_DUPLICATE_IDENTITY', 'This CSUID is already linked to Teacher Suite.', 409);
    }

    this.csIamService.linkDomainAccountWithProof({
      csuid: input.csuid,
      domainType: 'teachers_suite',
      domainObjectId: `ts_account:${input.csuid}`,
      linkToken: input.linkToken,
      actorSubjectId: input.csuid
    });

    const now = new Date().toISOString();
    const passwordSalt = randomBytes(16).toString('hex');
    const passwordHash = hashPassword(password, passwordSalt);
    const record: CsuidIdentityRecord = {
      csuid: input.csuid,
      email,
      fullName: input.fullName?.trim() || centralIdentity.personalProfile.fullName,
      phoneNumber: centralIdentity.personalProfile.phoneNumber,
      status: 'active',
      mfaEnabled: centralIdentity.personalProfile.mfaEnabled,
      createdAt: now,
      updatedAt: now
    };
    this.usersByCsuid.set(input.csuid, { record, passwordSalt, passwordHash });
    this.csuidByEmail.set(email, input.csuid);
    this.recordAudit({
      eventType: 'csuid_registered',
      actorCsuid: input.csuid,
      targetWorkspaceId: null,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: 'CSUID_LINKED_VERIFIED',
      details: `Linked existing central CSUID ${input.csuid} to Teacher Suite via verified proof token.`
    });
    return { ...record };
  }

  resolveCsuidByEmail(email: string): CsuidIdentityRecord | null {
    const csuid = this.csuidByEmail.get(normalizeEmail(email));
    if (!csuid) return null;
    const entry = this.usersByCsuid.get(csuid);
    return entry ? { ...entry.record } : null;
  }

  getCsuidIdentity(csuid: string): CsuidIdentityRecord | null {
    const entry = this.usersByCsuid.get(csuid);
    return entry ? { ...entry.record } : null;
  }

  /**
   * Authenticates an individual human user into their authoritative CSUID.
   * Note: Authentication establishes WHO the user is — it does NOT grant Teacher's Suite access by itself.
   */
  authenticateIndividual(input: {
    email?: string;
    password?: string;
    trcnOnlyAttempt?: string;
    deviceLabel?: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    nowMs?: number;
  }): {
    identity: CsuidIdentityRecord;
    sessionToken: string;
    session: TeacherSuiteSessionRecord;
    hasPersonalWorkspace: boolean;
    workspaceId: string | null;
  } {
    // Explicit rule B1.6: TRCN number alone must NEVER authenticate a user
    if (input.trcnOnlyAttempt && (!input.email || !input.password)) {
      this.recordAudit({
        eventType: 'login_failed',
        actorCsuid: null,
        targetWorkspaceId: null,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'TRCN_NOT_AUTHENTICATION',
        details: 'Rejected attempt to authenticate using TRCN registration number alone.'
      });
      throw new F0TeacherAccessError(
        'F0_TRCN_CANNOT_AUTHENTICATE',
        'TRCN registration numbers verify professional credentials only and cannot be used to sign in.',
        401
      );
    }

    const email = normalizeEmail(input.email || '');
    const password = String(input.password || '');
    const nowMs = input.nowMs ?? Date.now();

    // Abuse protection & rate limiting
    const recentFailures = (this.failedLoginTimestamps.get(email) || []).filter(
      ts => nowMs - ts < FAILED_LOGIN_WINDOW_MS
    );
    if (recentFailures.length >= MAX_FAILED_LOGINS_WINDOW) {
      this.recordAudit({
        eventType: 'login_failed',
        actorCsuid: this.csuidByEmail.get(email) || null,
        targetWorkspaceId: null,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'AUTH_RATE_LIMITED',
        details: 'Too many failed authentication attempts within rate-limit window.'
      });
      throw new F0TeacherAccessError(
        'F0_RATE_LIMITED',
        'Too many failed sign-in attempts. Please wait before trying again.',
        429
      );
    }

    const csuid = this.csuidByEmail.get(email);
    const user = csuid ? this.usersByCsuid.get(csuid) : undefined;
    if (!user) {
      recentFailures.push(nowMs);
      this.failedLoginTimestamps.set(email, recentFailures);
      this.recordAudit({
        eventType: 'login_failed',
        actorCsuid: null,
        targetWorkspaceId: null,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'INVALID_CREDENTIALS',
        details: 'Rejected authentication with unrecognized credentials.'
      });
      throw new F0TeacherAccessError('F0_AUTHENTICATION_FAILED', 'Invalid email or password.', 401);
    }

    const centralStatus = isValidCsuidFormat(user.record.csuid)
      ? this.csIamService.getIdentity(user.record.csuid)?.status
      : undefined;
    if (user.record.status !== 'active' || (centralStatus && centralStatus !== 'active')) {
      this.recordAudit({
        eventType: 'login_failed',
        actorCsuid: user.record.csuid,
        targetWorkspaceId: this.workspaceIdByOwner.get(user.record.csuid) || null,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'ACCOUNT_SUSPENDED',
        details: `Rejected login for non-active account status '${centralStatus && centralStatus !== 'active' ? centralStatus : user.record.status}'.`
      });
      throw new F0TeacherAccessError(
        'F0_ACCOUNT_SUSPENDED',
        'This account is currently suspended or locked.',
        403
      );
    }

    const candidateHash = hashPassword(password, user.passwordSalt);
    const a = Buffer.from(candidateHash, 'hex');
    const b = Buffer.from(user.passwordHash, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      recentFailures.push(nowMs);
      this.failedLoginTimestamps.set(email, recentFailures);
      this.recordAudit({
        eventType: 'login_failed',
        actorCsuid: user.record.csuid,
        targetWorkspaceId: this.workspaceIdByOwner.get(user.record.csuid) || null,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'INVALID_CREDENTIALS',
        details: 'Password verification failed.'
      });
      throw new F0TeacherAccessError('F0_AUTHENTICATION_FAILED', 'Invalid email or password.', 401);
    }

    // Clear failed counter on success
    this.failedLoginTimestamps.delete(email);

    const workspaceId = this.workspaceIdByOwner.get(user.record.csuid) || '';
    const sessionId = randomUUID();
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + DEFAULT_SESSION_TTL_MS).toISOString();
    const deviceLabel = String(input.deviceLabel || 'Teacher Browser PWA').trim().slice(0, 120);
    const session: TeacherSuiteSessionRecord = {
      sessionId,
      csuid: user.record.csuid,
      workspaceId,
      deviceLabel,
      deviceFingerprintHash: sha256Hex(`${deviceLabel}:${input.userAgent || ''}`),
      ipAddress: input.ipAddress || null,
      userAgent: input.userAgent || null,
      issuedAt,
      expiresAt,
      lastSeenAt: issuedAt,
      revokedAt: null,
      revocationReason: null
    };
    this.sessionsById.set(sessionId, session);
    const sessionToken = this.signSessionToken(sessionId, user.record.csuid);

    this.recordAudit({
      eventType: 'login_success',
      actorCsuid: user.record.csuid,
      targetWorkspaceId: workspaceId || null,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: 'CSUID_AUTHENTICATED',
      details: `Issued session ${sessionId} on device '${deviceLabel}'.`
    });

    return {
      identity: { ...user.record },
      sessionToken,
      session: { ...session },
      hasPersonalWorkspace: Boolean(workspaceId),
      workspaceId: workspaceId || null
    };
  }

  // ---------------------------------------------------------------------------
  // 2. SESSION MANAGEMENT, ACCOUNT RECOVERY & SUSPENSION
  // ---------------------------------------------------------------------------

  revokeSession(sessionTokenOrId: string, reason = 'User logout'): void {
    let session: TeacherSuiteSessionRecord | undefined;
    if (sessionTokenOrId.startsWith(SESSION_TOKEN_PREFIX)) {
      const parsed = this.parseAndVerifySessionToken(sessionTokenOrId);
      session = parsed.session;
    } else {
      session = this.sessionsById.get(sessionTokenOrId);
    }
    if (!session) return;
    session.revokedAt = new Date().toISOString();
    session.revocationReason = reason;
    this.recordAudit({
      eventType: 'session_revoked',
      actorCsuid: session.csuid,
      targetWorkspaceId: session.workspaceId || null,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: 'SESSION_REVOKED',
      details: `Revoked session ${session.sessionId}: ${reason}`
    });
  }

  revokeAllSessionsForCsuid(csuid: string, reason: string): number {
    let count = 0;
    const now = new Date().toISOString();
    for (const session of this.sessionsById.values()) {
      if (session.csuid === csuid && !session.revokedAt) {
        session.revokedAt = now;
        session.revocationReason = reason;
        count += 1;
      }
    }
    this.recordAudit({
      eventType: 'session_revoked',
      actorCsuid: csuid,
      targetWorkspaceId: this.workspaceIdByOwner.get(csuid) || null,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: 'ALL_SESSIONS_REVOKED',
      details: `Revoked ${count} active session(s): ${reason}`
    });
    return count;
  }

  listActiveSessions(sessionToken: string, nowMs = Date.now()): TeacherSuiteSessionRecord[] {
    const { session } = this.parseAndVerifySessionToken(sessionToken);
    if (session.revokedAt || new Date(session.expiresAt).getTime() <= nowMs) {
      throw new F0TeacherAccessError('F0_SESSION_REVOKED', 'Session is no longer valid.', 401);
    }
    return Array.from(this.sessionsById.values())
      .filter(s => s.csuid === session.csuid && !s.revokedAt && new Date(s.expiresAt).getTime() > nowMs)
      .map(s => ({ ...s }));
  }

  initiateAccountRecovery(email: string, nowMs = Date.now()): { recoveryToken: string; expiresAt: string } {
    const csuid = this.csuidByEmail.get(normalizeEmail(email));
    if (!csuid) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', 'Account recovery request could not be processed.', 404);
    }
    const rawToken = `f0rec_${randomBytes(24).toString('base64url')}`;
    const tokenHash = sha256Hex(rawToken);
    const expiresAtMs = nowMs + 30 * 60 * 1000;
    this.recoveryTokens.set(tokenHash, { tokenHash, csuid, expiresAtMs, consumed: false });
    return { recoveryToken: rawToken, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  completeAccountRecovery(recoveryToken: string, newPassword: string, nowMs = Date.now()): void {
    if (newPassword.length < 10) {
      throw new F0TeacherAccessError('F0_INVALID_INPUT', 'New password must be at least 10 characters long.', 400);
    }
    const entry = this.recoveryTokens.get(sha256Hex(recoveryToken));
    if (!entry || entry.consumed || entry.expiresAtMs <= nowMs) {
      throw new F0TeacherAccessError('F0_SESSION_INVALID', 'Recovery token is invalid or expired.', 400);
    }
    const user = this.usersByCsuid.get(entry.csuid);
    if (!user) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', 'Identity not found.', 404);
    }
    const nextSalt = randomBytes(16).toString('hex');
    user.passwordSalt = nextSalt;
    user.passwordHash = hashPassword(newPassword, nextSalt);
    user.record.updatedAt = new Date(nowMs).toISOString();
    entry.consumed = true;
    this.revokeAllSessionsForCsuid(entry.csuid, 'Password recovered — all existing sessions revoked');
  }

  suspendAccount(csuid: string, reason: string): void {
    const user = this.usersByCsuid.get(csuid);
    if (!user) throw new F0TeacherAccessError('F0_NOT_FOUND', 'Identity not found.', 404);
    const now = new Date().toISOString();
    user.record.status = 'suspended';
    user.record.updatedAt = now;
    const wsId = this.workspaceIdByOwner.get(csuid);
    if (wsId) {
      const ws = this.workspacesById.get(wsId);
      if (ws) {
        ws.status = 'suspended';
        ws.suspendedAt = now;
        ws.suspensionReason = reason;
        ws.updatedAt = now;
      }
    }
    this.revokeAllSessionsForCsuid(csuid, `Account suspended: ${reason}`);
    if (isValidCsuidFormat(csuid) && this.csIamService.getIdentity(csuid)) {
      this.csIamService.suspendIdentity(csuid, reason, 'teachers_suite_admin', true);
    }
  }

  reactivateAccount(csuid: string): void {
    const user = this.usersByCsuid.get(csuid);
    if (!user) throw new F0TeacherAccessError('F0_NOT_FOUND', 'Identity not found.', 404);
    const now = new Date().toISOString();
    user.record.status = 'active';
    user.record.updatedAt = now;
    const wsId = this.workspaceIdByOwner.get(csuid);
    if (wsId) {
      const ws = this.workspacesById.get(wsId);
      if (ws) {
        ws.status = 'active';
        ws.suspendedAt = null;
        ws.suspensionReason = null;
        ws.updatedAt = now;
      }
    }
    if (isValidCsuidFormat(csuid) && this.csIamService.getIdentity(csuid)?.status === 'suspended') {
      this.csIamService.reactivateIdentity(csuid, 'Account reactivated', 'teachers_suite_admin');
    }
  }

  // ---------------------------------------------------------------------------
  // 3. TRCN PROFESSIONAL CREDENTIAL VERIFICATION (NEVER AUTH OR WORKSPACE ACCESS)
  // ---------------------------------------------------------------------------

  /**
   * Submits a teacher's TRCN registration number for authoritative verification.
   * NEVER locally marks a registration number as regulator-verified; starts in `pending_review`
   * until validated via Route B (Official TRCN Partner API) or explicit Route A interim reviewer.
   */
  submitTrcnVerification(input: {
    csuid: string;
    trcnRegistrationNumber: string;
    qualification: string;
    issuingState?: string | null;
  }): TeacherTrcnVerificationRecord {
    if (!this.usersByCsuid.has(input.csuid)) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', 'CSUID not found.', 404);
    }
    const trcnNum = String(input.trcnRegistrationNumber || '').trim().toUpperCase();
    if (!/^[A-Z0-9/-]{5,32}$/.test(trcnNum)) {
      throw new F0TeacherAccessError(
        'F0_INVALID_INPUT',
        'TRCN registration number must be 5-32 alphanumeric characters (letters, digits, /, -).',
        400
      );
    }
    const existingOwner = this.trcnNumberToCsuid.get(trcnNum);
    if (existingOwner && existingOwner !== input.csuid) {
      throw new F0TeacherAccessError(
        'F0_DUPLICATE_IDENTITY',
        'This TRCN registration number is already linked to another professional record.',
        409
      );
    }
    const record: TeacherTrcnVerificationRecord = {
      id: `trcn_${randomUUID()}`,
      csuid: input.csuid,
      trcnRegistrationNumber: trcnNum,
      qualification: String(input.qualification || 'B.Ed / NCE').trim(),
      issuingState: input.issuingState?.trim() || null,
      status: 'pending_review',
      verifiedAt: null,
      verifiedBy: null,
      notes:
        'Submitted for authoritative TRCN verification (Route A interim queue or Route B Partner API). Not yet regulator-verified; never grants login or Teacher Suite access.',
      grantsAuthentication: false,
      grantsWorkspaceAccess: false
    };
    this.trcnByCsuid.set(input.csuid, record);
    this.trcnNumberToCsuid.set(trcnNum, input.csuid);
    this.persistAsync(() => this.durableStore.upsertTrcnRecord(record), 'upsertTrcnRecord');
    this.recordAudit({
      eventType: 'trcn_verified',
      actorCsuid: input.csuid,
      targetWorkspaceId: this.workspaceIdByOwner.get(input.csuid) || null,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: 'TRCN_SUBMITTED_PENDING_VERIFICATION',
      details: `Queued TRCN credential ${trcnNum} for authoritative verification (never locally auto-verified).`
    });
    return { ...record };
  }

  /**
   * Records a validated outcome produced by `TrcnAuthoritativeVerificationService` (Route A interim
   * reviewer or Route B Official TRCN Public/Partner API response).
   */
  applyAuthoritativeTrcnResult(record: TeacherTrcnVerificationRecord): TeacherTrcnVerificationRecord {
    if (!this.usersByCsuid.has(record.csuid)) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', 'CSUID not found.', 404);
    }
    const existingOwner = this.trcnNumberToCsuid.get(record.trcnRegistrationNumber);
    if (existingOwner && existingOwner !== record.csuid) {
      throw new F0TeacherAccessError(
        'F0_DUPLICATE_IDENTITY',
        'This TRCN registration number is already linked to another professional record.',
        409
      );
    }
    const prior = this.trcnByCsuid.get(record.csuid);
    if (prior && prior.trcnRegistrationNumber !== record.trcnRegistrationNumber) {
      this.trcnNumberToCsuid.delete(prior.trcnRegistrationNumber);
    }
    const stored: TeacherTrcnVerificationRecord = {
      ...record,
      grantsAuthentication: false,
      grantsWorkspaceAccess: false
    };
    this.trcnByCsuid.set(record.csuid, stored);
    this.trcnNumberToCsuid.set(record.trcnRegistrationNumber, record.csuid);
    this.persistAsync(() => this.durableStore.upsertTrcnRecord(stored), 'upsertTrcnRecord');
    this.recordAudit({
      eventType: 'trcn_verified',
      actorCsuid: record.csuid,
      targetWorkspaceId: this.workspaceIdByOwner.get(record.csuid) || null,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: `TRCN_STATUS_${stored.status.toUpperCase()}`,
      details: `Synchronized authoritative TRCN outcome '${stored.status}' via route '${stored.verificationRoute ?? 'interim_manual_register'}' (never grants login or workspace access).`
    });
    return { ...stored };
  }

  getTrcnVerification(csuid: string): TeacherTrcnVerificationRecord | null {
    const rec = this.trcnByCsuid.get(csuid);
    return rec ? { ...rec } : null;
  }

  // ---------------------------------------------------------------------------
  // 4. SCHOOL MEMBERSHIP INDEPENDENCE
  // ---------------------------------------------------------------------------

  linkSchoolAffiliation(input: {
    csuid: string;
    tenantId: string;
    schoolId: string;
    schoolName: string;
    applicationInstanceId: string;
    roleInSchool?: string;
    nowMs?: number;
  }): TeacherSchoolAffiliationRecord {
    if (!this.usersByCsuid.has(input.csuid)) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', 'CSUID not found.', 404);
    }
    const existingList = this.affiliationsByCsuid.get(input.csuid) || [];
    const existing = existingList.find(
      a => a.tenantId === input.tenantId && a.applicationInstanceId === input.applicationInstanceId
    );
    const now = new Date(input.nowMs ?? Date.now()).toISOString();
    if (existing) {
      existing.status = 'active';
      existing.revokedAt = null;
      existing.roleInSchool = input.roleInSchool || existing.roleInSchool;
      this.persistAsync(() => this.durableStore.upsertAffiliation(existing), 'upsertSchoolAffiliation');
      return { ...existing };
    }
    const record: TeacherSchoolAffiliationRecord = {
      id: `aff_${randomUUID()}`,
      csuid: input.csuid,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolName: input.schoolName,
      applicationInstanceId: input.applicationInstanceId,
      roleInSchool: input.roleInSchool || 'teacher',
      status: 'active',
      linkedAt: now,
      revokedAt: null,
      grantsPersonalSuiteAccess: false
    };
    existingList.push(record);
    this.affiliationsByCsuid.set(input.csuid, existingList);
    this.persistAsync(() => this.durableStore.upsertAffiliation(record), 'upsertSchoolAffiliation');
    this.recordAudit({
      eventType: 'school_affiliation_linked',
      actorCsuid: input.csuid,
      targetWorkspaceId: this.workspaceIdByOwner.get(input.csuid) || null,
      targetTenantId: input.tenantId,
      outcome: 'allowed',
      reasonCode: 'MEMBERSHIP_LINKED',
      details: `Linked school affiliation '${input.schoolName}' without altering personal workspace ownership.`
    });
    return { ...record };
  }

  revokeSchoolAffiliation(
    csuid: string,
    tenantId: string,
    applicationInstanceId: string,
    nowMs?: number
  ): TeacherSchoolAffiliationRecord {
    const list = this.affiliationsByCsuid.get(csuid) || [];
    const target = list.find(a => a.tenantId === tenantId && a.applicationInstanceId === applicationInstanceId);
    if (!target) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', 'School affiliation not found.', 404);
    }
    target.status = 'revoked';
    target.revokedAt = new Date(nowMs ?? Date.now()).toISOString();
    this.persistAsync(() => this.durableStore.upsertAffiliation(target), 'upsertSchoolAffiliation');
    if (isValidCsuidFormat(csuid)) {
      this.csIamService.revokeDomainLink({
        csuid,
        domainType: 'curriculum_flow_school',
        tenantId,
        reason: 'School affiliation revoked; personal CSUID and Teacher Suite preserved',
        actorSubjectId: csuid
      });
    }
    this.recordAudit({
      eventType: 'school_affiliation_revoked',
      actorCsuid: csuid,
      targetWorkspaceId: this.workspaceIdByOwner.get(csuid) || null,
      targetTenantId: tenantId,
      outcome: 'allowed',
      reasonCode: 'MEMBERSHIP_REVOKED_PERSONAL_PRESERVED',
      details: `Revoked school affiliation for tenant '${tenantId}'. Personal CSUID, workspace, and subscription preserved intact.`
    });
    return { ...target };
  }

  listSchoolAffiliations(csuid: string): TeacherSchoolAffiliationRecord[] {
    return (this.affiliationsByCsuid.get(csuid) || []).map(a => ({ ...a }));
  }

  // ---------------------------------------------------------------------------
  // 5. TEACHER'S SUITE OWNERSHIP & CONTROL PLANE SUBSCRIPTION/PRICE BOOK
  // ---------------------------------------------------------------------------

  registerTeacherSuiteWorkspace(input: {
    csuid: string;
    displayName?: string;
    primarySubjects?: string[];
    preferredClasses?: string[];
    curriculumAuthority?: string;
  }): TeacherSuiteWorkspaceRecord {
    const user = this.usersByCsuid.get(input.csuid);
    if (!user) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', 'CSUID not found.', 404);
    }
    const existingWsId = this.workspaceIdByOwner.get(input.csuid);
    if (existingWsId) {
      return { ...this.workspacesById.get(existingWsId)! };
    }
    const now = new Date().toISOString();
    const workspaceId = randomUUID();
    const workspace: TeacherSuiteWorkspaceRecord = {
      workspaceId,
      ownerCsuid: input.csuid,
      displayName: input.displayName?.trim() || `${user.record.fullName}'s Teacher Workspace`,
      status: 'active',
      primarySubjects: input.primarySubjects?.length ? [...input.primarySubjects] : ['Mathematics'],
      preferredClasses: input.preferredClasses?.length ? [...input.preferredClasses] : ['Primary 5'],
      curriculumAuthority: input.curriculumAuthority || 'NERDC',
      createdAt: now,
      updatedAt: now,
      suspendedAt: null,
      suspensionReason: null
    };
    this.workspacesById.set(workspaceId, workspace);
    this.workspaceIdByOwner.set(input.csuid, workspaceId);

    // Bind any existing open sessions for this CSUID to their newly created personal workspace
    for (const s of this.sessionsById.values()) {
      if (s.csuid === input.csuid && !s.workspaceId) {
        s.workspaceId = workspaceId;
      }
    }
    return { ...workspace };
  }

  getPriceBookPlans(): TeacherSuitePriceBookPlan[] {
    return Array.from(this.priceBookPlans.values()).map(p => ({ ...p }));
  }

  updateControlPlanePriceBookPlan(
    planCode: 'TEACHERS_SUITE_TERM' | 'TEACHERS_SUITE_ACADEMIC_SESSION',
    patch: {
      amountNgn?: number;
      gracePeriodDays?: number;
      monthlyAiGenerationQuota?: number;
      monthlyAiTokenCap?: number;
    }
  ): TeacherSuitePriceBookPlan {
    const existing = this.priceBookPlans.get(planCode);
    if (!existing) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', `Plan '${planCode}' not found.`, 404);
    }
    if (patch.amountNgn !== undefined && (!Number.isFinite(patch.amountNgn) || patch.amountNgn <= 0)) {
      throw new F0TeacherAccessError('F0_INVALID_INPUT', 'Plan amountNgn must be positive.', 400);
    }
    if (patch.gracePeriodDays !== undefined && (!Number.isInteger(patch.gracePeriodDays) || patch.gracePeriodDays < 0)) {
      throw new F0TeacherAccessError('F0_INVALID_INPUT', 'gracePeriodDays must be a non-negative integer.', 400);
    }
    const updated: TeacherSuitePriceBookPlan = {
      ...existing,
      amountNgn: patch.amountNgn ?? existing.amountNgn,
      gracePeriodDays: patch.gracePeriodDays ?? existing.gracePeriodDays,
      monthlyAiGenerationQuota: patch.monthlyAiGenerationQuota ?? existing.monthlyAiGenerationQuota,
      monthlyAiTokenCap: patch.monthlyAiTokenCap ?? existing.monthlyAiTokenCap,
      updatedAt: new Date().toISOString()
    };
    this.priceBookPlans.set(planCode, updated);
    return { ...updated };
  }

  /**
   * Authoritative server-side payment verification & subscription activation.
   * NEVER trusts client-supplied `paymentVerified` or `amountPaidNgn` flags.
   * Validates reference, provider, status, payer/CSUID match, product/plan, exact NGN amount,
   * currency, idempotency, and cross-account replay protection.
   */
  async verifyAndActivateSubscriptionFromProvider(input: {
    ownerCsuid: string;
    billingCycle: TeacherSuiteBillingCycle;
    paymentReference: string;
    startsAtMs?: number;
  }): Promise<{
    subscription: TeacherSuiteSubscriptionRecord;
    paymentVerification: DurablePaymentVerificationRecord;
    idempotentReplay: boolean;
  }> {
    const owner = this.usersByCsuid.get(input.ownerCsuid);
    if (!owner) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', 'Educator CSUID not found.', 404);
    }
    const workspaceId = this.workspaceIdByOwner.get(input.ownerCsuid);
    if (!workspaceId) {
      throw new F0TeacherAccessError(
        'F0_WORKSPACE_NOT_FOUND',
        'Teacher must register a personal Teacher Suite workspace before activating a subscription.',
        404
      );
    }
    const paymentReference = String(input.paymentReference || '').trim();
    if (!paymentReference || paymentReference.length < 6) {
      throw new F0TeacherAccessError(
        'F0_INVALID_INPUT',
        'A valid paymentReference is required for server-side payment verification.',
        400
      );
    }

    const planCode =
      input.billingCycle === 'academic_session_12_months'
        ? 'TEACHERS_SUITE_ACADEMIC_SESSION'
        : 'TEACHERS_SUITE_TERM';
    const plan = this.priceBookPlans.get(planCode)!;

    // Replay & idempotency check
    const existingPayment = this.paymentVerificationsByRef.get(paymentReference);
    if (existingPayment) {
      if (existingPayment.ownerCsuid !== input.ownerCsuid) {
        this.recordAudit({
          eventType: 'f0_identifier_tampering_blocked',
          actorCsuid: input.ownerCsuid,
          targetWorkspaceId: workspaceId,
          targetTenantId: null,
          outcome: 'denied',
          reasonCode: 'PAYMENT_REFERENCE_CROSS_ACCOUNT_REPLAY',
          details: `Blocked attempt to replay payment reference '${paymentReference}' owned by another CSUID.`
        });
        throw new F0TeacherAccessError(
          'F0_PAYMENT_REFERENCE_REPLAYED',
          'Payment reference has already been consumed by another account.',
          409
        );
      }
      if (
        existingPayment.status === 'verified' &&
        existingPayment.planCode === planCode &&
        existingPayment.subscriptionId
      ) {
        const existingSub = this.subscriptionsById.get(existingPayment.subscriptionId);
        if (existingSub) {
          return {
            subscription: { ...existingSub },
            paymentVerification: { ...existingPayment },
            idempotentReplay: true
          };
        }
      }
      if (['refunded', 'reversed', 'chargeback', 'rejected'].includes(existingPayment.status)) {
        throw new F0TeacherAccessError(
          'F0_PAYMENT_VERIFICATION_FAILED',
          `Payment reference '${paymentReference}' is in '${existingPayment.status}' state and cannot activate a subscription.`,
          402
        );
      }
    }

    if (!this.paymentVerificationPort) {
      throw new F0TeacherAccessError(
        'F0_PAYMENT_VERIFIER_UNCONFIGURED',
        'Server-side Teacher Suite payment provider verification is not configured; client-asserted payment flags are prohibited.',
        503
      );
    }

    const receipt = await this.paymentVerificationPort.verifyPaymentTransaction({
      paymentReference,
      expectedPayerCsuid: input.ownerCsuid,
      expectedPayerEmail: owner.record.email,
      expectedPlanCode: planCode,
      expectedAmountNgn: plan.amountNgn,
      expectedCurrency: 'NGN'
    });

    const payerEmailMismatch = Boolean(
      receipt.payerEmail && normalizeEmail(receipt.payerEmail) !== owner.record.email
    );
    const failedReason =
      !receipt.verified || receipt.status !== 'succeeded'
        ? `Provider reported unverified or non-succeeded status '${receipt.status}'.`
        : receipt.paymentReference.trim() !== paymentReference
          ? 'Provider transaction reference mismatch.'
          : receipt.productCode !== 'TEACHERS_SUITE_INDIVIDUAL'
            ? `Invalid product code '${receipt.productCode}'.`
            : receipt.planCode !== planCode
              ? `Payment plan '${receipt.planCode}' does not match requested '${planCode}'.`
              : receipt.currency !== 'NGN'
                ? `Unsupported payment currency '${receipt.currency}'.`
                : receipt.payerCsuid !== input.ownerCsuid || payerEmailMismatch
                  ? 'Verified payer does not match authenticated educator CSUID.'
                  : !Number.isFinite(receipt.amountPaidNgn) || receipt.amountPaidNgn < plan.amountNgn
                    ? `Verified payment amount ₦${receipt.amountPaidNgn} is below required ₦${plan.amountNgn}.`
                    : null;

    if (failedReason) {
      this.recordAudit({
        eventType: 'f0_owner_access_denied',
        actorCsuid: input.ownerCsuid,
        targetWorkspaceId: workspaceId,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'SERVER_PAYMENT_VERIFICATION_REJECTED',
        details: failedReason
      });
      throw new F0TeacherAccessError('F0_PAYMENT_VERIFICATION_FAILED', failedReason, 402);
    }

    const subscription = this.activateSubscriptionFromVerifiedPayment({
      ownerCsuid: input.ownerCsuid,
      billingCycle: input.billingCycle,
      paymentReference,
      amountPaidNgn: receipt.amountPaidNgn,
      paymentVerified: true,
      startsAtMs: input.startsAtMs
    });

    const nowIso = new Date(input.startsAtMs ?? Date.now()).toISOString();
    const verificationRecord: DurablePaymentVerificationRecord = {
      verificationId: `pv_ts_${randomUUID().slice(0, 12)}`,
      ownerCsuid: input.ownerCsuid,
      paymentReference,
      idempotencyKey: `idem_${input.ownerCsuid}_${paymentReference}`,
      provider: receipt.provider,
      providerTransactionId: receipt.providerTransactionId,
      productCode: 'TEACHERS_SUITE_INDIVIDUAL',
      planCode,
      billingCycle: plan.billingCycle,
      currency: 'NGN',
      amountNgn: receipt.amountPaidNgn,
      status: 'verified',
      payerEmail: receipt.payerEmail ?? owner.record.email,
      subscriptionId: subscription.subscriptionId,
      verifiedAt: receipt.verifiedAt || nowIso,
      revokedAt: null,
      revocationReason: null,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    this.paymentVerificationsByRef.set(paymentReference, verificationRecord);
    this.persistAsync(
      () => this.durableStore.upsertPaymentVerification(verificationRecord),
      'upsertPaymentVerification'
    );
    return {
      subscription,
      paymentVerification: { ...verificationRecord },
      idempotentReplay: false
    };
  }

  /**
   * Processes a verified refund, reversal, or chargeback from the payment provider:
   * revokes the active subscription entitlement immediately while preserving personal CSUID & workspace.
   */
  processPaymentReversalOrRefund(input: {
    paymentReference: string;
    eventType: 'refunded' | 'reversed' | 'chargeback';
    reason: string;
    actorId: string;
    nowMs?: number;
  }): { paymentVerification: DurablePaymentVerificationRecord; subscription: TeacherSuiteSubscriptionRecord | null } {
    const ref = String(input.paymentReference || '').trim();
    const pv = this.paymentVerificationsByRef.get(ref);
    if (!pv) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', `Payment verification '${ref}' not found.`, 404);
    }
    const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
    pv.status = input.eventType;
    pv.revokedAt = nowIso;
    pv.revocationReason = input.reason.trim() || `Payment ${input.eventType}`;
    pv.updatedAt = nowIso;
    this.persistAsync(() => this.durableStore.upsertPaymentVerification(pv), 'upsertPaymentVerification');

    let updatedSub: TeacherSuiteSubscriptionRecord | null = null;
    if (pv.subscriptionId) {
      const sub = this.subscriptionsById.get(pv.subscriptionId);
      if (sub) {
        sub.status = 'suspended';
        sub.paymentVerified = false;
        sub.updatedAt = nowIso;
        updatedSub = { ...sub };
        this.persistAsync(() => this.durableStore.upsertSubscription(sub), 'upsertSubscription');
      }
    }
    this.recordAudit({
      eventType: 'f0_owner_access_denied',
      actorCsuid: pv.ownerCsuid,
      targetWorkspaceId: this.workspaceIdByOwner.get(pv.ownerCsuid) || null,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: `PAYMENT_${input.eventType.toUpperCase()}_ENTITLEMENT_REVOKED`,
      details: `Revoked Teacher Suite subscription entitlement for '${ref}' due to ${input.eventType} by ${input.actorId}; personal CSUID & workspace preserved.`
    });
    return { paymentVerification: { ...pv }, subscription: updatedSub };
  }

  getPaymentVerification(paymentReference: string): DurablePaymentVerificationRecord | null {
    const pv = this.paymentVerificationsByRef.get(paymentReference.trim());
    return pv ? { ...pv } : null;
  }

  activateSubscriptionFromVerifiedPayment(input: {
    ownerCsuid: string;
    billingCycle: TeacherSuiteBillingCycle;
    paymentReference: string;
    amountPaidNgn: number;
    paymentVerified: boolean;
    startsAtMs?: number;
  }): TeacherSuiteSubscriptionRecord {
    const workspaceId = this.workspaceIdByOwner.get(input.ownerCsuid);
    if (!workspaceId) {
      throw new F0TeacherAccessError(
        'F0_WORKSPACE_NOT_FOUND',
        'Teacher must register a personal Teacher Suite workspace before activating a subscription.',
        404
      );
    }
    const normalizedRef = String(input.paymentReference || '').trim();
    const existingSubForRef = Array.from(this.subscriptionsById.values()).find(
      s => s.paymentReference === normalizedRef
    );
    if (existingSubForRef && existingSubForRef.ownerCsuid !== input.ownerCsuid) {
      throw new F0TeacherAccessError(
        'F0_PAYMENT_REFERENCE_REPLAYED',
        'Payment reference has already been consumed by another educator account.',
        409
      );
    }

    const planCode =
      input.billingCycle === 'academic_session_12_months'
        ? 'TEACHERS_SUITE_ACADEMIC_SESSION'
        : 'TEACHERS_SUITE_TERM';
    const plan = this.priceBookPlans.get(planCode)!;
    if (!input.paymentVerified || input.amountPaidNgn < plan.amountNgn) {
      throw new F0TeacherAccessError(
        'F0_SUBSCRIPTION_REQUIRED',
        `Verified payment of at least ₦${plan.amountNgn.toLocaleString()} is required for '${plan.displayName}'.`,
        402
      );
    }

    const startMs = input.startsAtMs ?? Date.now();
    const durationDays = plan.durationMonths === 12 ? 365 : 120;
    const endMs = startMs + durationDays * DAY_MS;
    const graceEndMs = endMs + plan.gracePeriodDays * DAY_MS;
    const now = new Date(startMs).toISOString();

    const subscription: TeacherSuiteSubscriptionRecord = {
      subscriptionId: `sub_ts_${randomUUID().slice(0, 12)}`,
      ownerCsuid: input.ownerCsuid,
      workspaceId,
      planCode,
      billingCycle: plan.billingCycle,
      currency: 'NGN',
      amountPaidNgn: input.amountPaidNgn,
      paymentReference: normalizedRef,
      paymentVerified: true,
      status: 'active',
      startsAt: new Date(startMs).toISOString(),
      endsAt: new Date(endMs).toISOString(),
      gracePeriodDays: plan.gracePeriodDays,
      graceEndsAt: new Date(graceEndMs).toISOString(),
      monthlyAiGenerationLimit: plan.monthlyAiGenerationQuota,
      monthlyAiGenerationsUsed: 0,
      monthlyAiTokenLimit: plan.monthlyAiTokenCap,
      monthlyAiTokensUsed: 0,
      createdAt: now,
      updatedAt: now
    };
    this.subscriptionsById.set(subscription.subscriptionId, subscription);
    this.latestSubscriptionByOwner.set(input.ownerCsuid, subscription.subscriptionId);
    this.persistAsync(() => this.durableStore.upsertSubscription(subscription), 'upsertSubscription');
    return { ...subscription };
  }

  evaluateSubscriptionEntitlement(
    ownerCsuid: string,
    nowMs = Date.now()
  ): { subscription: TeacherSuiteSubscriptionRecord | null; entitlement: TeacherSuiteEntitlementSnapshot } {
    const workspaceId = this.workspaceIdByOwner.get(ownerCsuid) || '';
    const subId = this.latestSubscriptionByOwner.get(ownerCsuid);
    const sub = subId ? this.subscriptionsById.get(subId) || null : null;

    if (!sub || !sub.paymentVerified) {
      return {
        subscription: sub ? { ...sub } : null,
        entitlement: {
          csuid: ownerCsuid,
          workspaceId,
          subscriptionId: sub?.subscriptionId || null,
          status: sub?.status || 'none',
          canEnterWorkspace: false,
          canGenerateAiContent: false,
          canCreateOrEditDocuments: false,
          canReadOwnDocuments: false,
          canPublishF18: false,
          readOnlyExpiredMode: false,
          graceRemainingDays: 0,
          remainingMonthlyAiGenerations: 0,
          remainingMonthlyAiTokens: 0,
          effectivePermissions: [],
          reason: 'No active Teacher Suite subscription entitlement.'
        }
      };
    }

    const endsMs = new Date(sub.endsAt).getTime();
    const graceEndsMs = new Date(sub.graceEndsAt).getTime();
    let computedStatus: TeacherSuiteSubscriptionStatus = sub.status;
    if (sub.status !== 'suspended' && sub.status !== 'cancelled') {
      if (nowMs <= endsMs) {
        computedStatus = 'active';
      } else if (nowMs <= graceEndsMs) {
        computedStatus = 'grace_period';
      } else {
        computedStatus = 'expired_read_only';
      }
      sub.status = computedStatus;
    }

    const remainingGens = Math.max(0, sub.monthlyAiGenerationLimit - sub.monthlyAiGenerationsUsed);
    const remainingTokens = Math.max(0, sub.monthlyAiTokenLimit - sub.monthlyAiTokensUsed);

    if (computedStatus === 'active' || computedStatus === 'grace_period') {
      const graceRemainingDays =
        computedStatus === 'grace_period' ? Math.max(1, Math.ceil((graceEndsMs - nowMs) / DAY_MS)) : 0;
      return {
        subscription: { ...sub },
        entitlement: {
          csuid: ownerCsuid,
          workspaceId,
          subscriptionId: sub.subscriptionId,
          status: computedStatus,
          canEnterWorkspace: true,
          canGenerateAiContent: remainingGens > 0 && remainingTokens > 0,
          canCreateOrEditDocuments: true,
          canReadOwnDocuments: true,
          canPublishF18: true,
          readOnlyExpiredMode: false,
          graceRemainingDays,
          remainingMonthlyAiGenerations: remainingGens,
          remainingMonthlyAiTokens: remainingTokens,
          effectivePermissions: [
            'teachers_suite.workspace.access',
            'teachers_suite.lesson_notes.manage',
            'teachers_suite.f16.manage',
            'teachers_suite.f17.manage',
            'teachers_suite.f18.publish',
            'teachers_suite.documents.export',
            'ai.curriculum.generate'
          ],
          reason:
            computedStatus === 'grace_period'
              ? `Subscription in configurable grace period (${graceRemainingDays} day(s) remaining).`
              : 'Active verified Teacher Suite subscription entitlement.'
        }
      };
    }

    if (computedStatus === 'expired_read_only') {
      return {
        subscription: { ...sub },
        entitlement: {
          csuid: ownerCsuid,
          workspaceId,
          subscriptionId: sub.subscriptionId,
          status: 'expired_read_only',
          canEnterWorkspace: true,
          canGenerateAiContent: false,
          canCreateOrEditDocuments: false,
          canReadOwnDocuments: true,
          canPublishF18: false,
          readOnlyExpiredMode: true,
          graceRemainingDays: 0,
          remainingMonthlyAiGenerations: 0,
          remainingMonthlyAiTokens: 0,
          effectivePermissions: ['teachers_suite.documents.read_own'],
          reason: 'Subscription and grace period expired. Active operations disabled; read-only access to personal documents preserved.'
        }
      };
    }

    return {
      subscription: { ...sub },
      entitlement: {
        csuid: ownerCsuid,
        workspaceId,
        subscriptionId: sub.subscriptionId,
        status: computedStatus,
        canEnterWorkspace: false,
        canGenerateAiContent: false,
        canCreateOrEditDocuments: false,
        canReadOwnDocuments: false,
        canPublishF18: false,
        readOnlyExpiredMode: false,
        graceRemainingDays: 0,
        remainingMonthlyAiGenerations: 0,
        remainingMonthlyAiTokens: 0,
        effectivePermissions: [],
        reason: `Subscription status '${computedStatus}' does not permit access.`
      }
    };
  }

  recordAiUsageForOwner(ownerCsuid: string, tokensUsed: number, nowMs = Date.now()): void {
    const { subscription, entitlement } = this.evaluateSubscriptionEntitlement(ownerCsuid, nowMs);
    if (!subscription || !entitlement.canGenerateAiContent) {
      throw new F0TeacherAccessError(
        'F0_FAIR_USE_QUOTA_EXCEEDED',
        'AI generation quota or active subscription entitlement is unavailable.',
        429
      );
    }
    const stored = this.subscriptionsById.get(subscription.subscriptionId)!;
    if (
      stored.monthlyAiGenerationsUsed + 1 > stored.monthlyAiGenerationLimit ||
      stored.monthlyAiTokensUsed + tokensUsed > stored.monthlyAiTokenLimit
    ) {
      throw new F0TeacherAccessError(
        'F0_FAIR_USE_QUOTA_EXCEEDED',
        'Monthly Teacher Suite AI fair-use quota exceeded.',
        429
      );
    }
    stored.monthlyAiGenerationsUsed += 1;
    stored.monthlyAiTokensUsed += Math.max(0, Math.round(tokensUsed));
    stored.updatedAt = new Date(nowMs).toISOString();
  }

  // ---------------------------------------------------------------------------
  // 6. F0 EXCLUSIVE OWNER VERIFICATION GATE (EVERY PROTECTED OPERATION)
  // ---------------------------------------------------------------------------

  /**
   * Authoritative 7-step F0 verification gate:
   *  1. Verify signed session token & ensure session is non-revoked & non-expired.
   *  2. Resolve authenticated CSUID & account status strictly server-side.
   *  3. Reject any client-supplied CSUID / subscriptionId / workspaceId tampering.
   *  4. Verify workspace ownership (`resolvedCsuid === workspace.ownerCsuid`).
   *  5. Verify subscription & entitlement status (active/grace vs expired read-only vs unsubscribed).
   *  6. Emit structured security audit trail without disclosing private details on denial.
   */
  verifyExclusiveOwnerAccess(input: VerifyExclusiveOwnerAccessInput): VerifiedF0OwnerContext {
    const nowMs = input.nowMs ?? Date.now();
    const { session } = this.parseAndVerifySessionToken(input.sessionToken);

    if (session.revokedAt) {
      this.recordAudit({
        eventType: 'f0_owner_access_denied',
        actorCsuid: session.csuid,
        targetWorkspaceId: input.targetWorkspaceId || session.workspaceId || null,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'SESSION_REVOKED',
        details: 'Rejected request presenting a revoked Teacher Suite session.'
      });
      throw new F0TeacherAccessError('F0_SESSION_REVOKED', 'Your session has been revoked. Please sign in again.', 401);
    }
    if (new Date(session.expiresAt).getTime() <= nowMs) {
      this.recordAudit({
        eventType: 'f0_owner_access_denied',
        actorCsuid: session.csuid,
        targetWorkspaceId: input.targetWorkspaceId || session.workspaceId || null,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'SESSION_EXPIRED',
        details: 'Rejected request presenting an expired Teacher Suite session.'
      });
      throw new F0TeacherAccessError('F0_SESSION_EXPIRED', 'Your session has expired. Please sign in again.', 401);
    }

    const user = this.usersByCsuid.get(session.csuid);
    const centralIdentity = isValidCsuidFormat(session.csuid)
      ? this.csIamService.getIdentity(session.csuid)
      : null;
    if (!user || user.record.status !== 'active' || (centralIdentity && centralIdentity.status !== 'active')) {
      throw new F0TeacherAccessError('F0_ACCOUNT_SUSPENDED', 'Account access is suspended.', 403);
    }

    // Reject client-supplied CSUID spoofing
    if (input.claimedCsuid && input.claimedCsuid.trim() !== session.csuid) {
      this.recordAudit({
        eventType: 'f0_identifier_tampering_blocked',
        actorCsuid: session.csuid,
        targetWorkspaceId: input.targetWorkspaceId || null,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'CLAIMED_CSUID_MISMATCH',
        details: 'Blocked request whose claimed CSUID did not match server-resolved session identity.'
      });
      throw new F0TeacherAccessError('F0_IDENTIFIER_TAMPERING_DENIED', 'Access denied.', 403);
    }

    // Resolve owner's personal workspace strictly server-side
    const ownerWorkspaceId = this.workspaceIdByOwner.get(session.csuid);
    const requestedWorkspaceId = input.targetWorkspaceId?.trim() || ownerWorkspaceId || '';

    // Cross-owner check: NEVER disclose whether another workspace exists or who owns it
    if (!requestedWorkspaceId || !ownerWorkspaceId || requestedWorkspaceId !== ownerWorkspaceId) {
      this.recordAudit({
        eventType: 'f0_cross_owner_attempt_blocked',
        actorCsuid: session.csuid,
        targetWorkspaceId: requestedWorkspaceId || null,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'NON_OWNER_WORKSPACE_ACCESS_BLOCKED',
        details: 'Blocked attempt to enter or read a Teacher Suite workspace not owned by authenticated CSUID.'
      });
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }

    const workspace = this.workspacesById.get(ownerWorkspaceId);
    if (!workspace || workspace.ownerCsuid !== session.csuid) {
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }
    if (workspace.status !== 'active') {
      throw new F0TeacherAccessError('F0_ACCOUNT_SUSPENDED', 'Teacher Suite workspace is currently suspended.', 403);
    }

    const { subscription, entitlement } = this.evaluateSubscriptionEntitlement(session.csuid, nowMs);

    // Reject client-supplied subscriptionId tampering
    if (
      input.claimedSubscriptionId &&
      (!subscription || input.claimedSubscriptionId.trim() !== subscription.subscriptionId)
    ) {
      this.recordAudit({
        eventType: 'f0_identifier_tampering_blocked',
        actorCsuid: session.csuid,
        targetWorkspaceId: workspace.workspaceId,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'CLAIMED_SUBSCRIPTION_MISMATCH',
        details: 'Blocked request supplying a subscription identifier not belonging to the authenticated owner.'
      });
      throw new F0TeacherAccessError('F0_IDENTIFIER_TAMPERING_DENIED', 'Access denied.', 403);
    }

    const requireActive = input.requireActiveEntitlement ?? true;
    const allowExpiredReadOnly = input.allowExpiredReadOnly ?? false;
    const allowWithoutSubscription = input.allowAuthenticatedOwnerWithoutSubscription ?? false;

    if (
      !allowWithoutSubscription &&
      (entitlement.status === 'none' ||
        entitlement.status === 'pending_payment' ||
        entitlement.status === 'suspended' ||
        entitlement.status === 'cancelled')
    ) {
      this.recordAudit({
        eventType: 'f0_owner_access_denied',
        actorCsuid: session.csuid,
        targetWorkspaceId: workspace.workspaceId,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'NO_ACTIVE_SUBSCRIPTION',
        details: 'Denied Teacher Suite workspace entry due to missing active individual subscription.'
      });
      throw new F0TeacherAccessError(
        'F0_SUBSCRIPTION_REQUIRED',
        'An active individual Teacher Suite subscription is required to access this workspace.',
        402
      );
    }

    if (!allowWithoutSubscription && entitlement.readOnlyExpiredMode && requireActive && !allowExpiredReadOnly) {
      this.recordAudit({
        eventType: 'f0_subscription_expired_read_only',
        actorCsuid: session.csuid,
        targetWorkspaceId: workspace.workspaceId,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'SUBSCRIPTION_EXPIRED_READ_ONLY',
        details: 'Blocked active write/AI operation after subscription and grace expiry; personal read-only access remains available.'
      });
      throw new F0TeacherAccessError(
        'F0_SUBSCRIPTION_EXPIRED_READ_ONLY',
        'Your Teacher Suite subscription and grace period have expired. Renew to resume active editing and AI generation; your personal documents remain safely accessible in read-only mode.',
        402
      );
    }

    session.lastSeenAt = new Date(nowMs).toISOString();
    this.recordAudit({
      eventType: 'f0_owner_access_granted',
      actorCsuid: session.csuid,
      targetWorkspaceId: workspace.workspaceId,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: entitlement.readOnlyExpiredMode ? 'OWNER_VERIFIED_READ_ONLY' : 'OWNER_VERIFIED_ACTIVE',
      details: `Verified exclusive owner access for ${session.csuid}.`
    });

    return {
      csuid: session.csuid,
      email: user.record.email,
      fullName: user.record.fullName,
      workspace: { ...workspace },
      session: { ...session },
      subscription,
      entitlement,
      trcnVerification: this.getTrcnVerification(session.csuid),
      schoolAffiliations: this.listSchoolAffiliations(session.csuid)
    };
  }

  // ---------------------------------------------------------------------------
  // 7. OWNERSHIP TRANSFER PROTECTION (DEFAULT-DENY UNLESS FORMALLY AUTHORIZED)
  // ---------------------------------------------------------------------------

  attemptWorkspaceOwnershipTransfer(input: {
    workspaceId: string;
    requestedByCsuid: string;
    newOwnerCsuid: string;
    reason: string;
    formalApproval?: {
      approvalReference: string;
      approvedBy: string;
      piamVerified: boolean;
      ownerSignedConsent: boolean;
    };
  }): TeacherSuiteOwnershipTransferRecord {
    const workspace = this.workspacesById.get(input.workspaceId);
    if (!workspace) {
      throw new F0TeacherAccessError('F0_WORKSPACE_NOT_FOUND', 'Workspace not found.', 404);
    }
    const targetUser = this.usersByCsuid.get(input.newOwnerCsuid);
    if (!targetUser) {
      throw new F0TeacherAccessError('F0_NOT_FOUND', 'Target CSUID not found.', 404);
    }

    const authorized = Boolean(
      input.formalApproval &&
        input.formalApproval.piamVerified &&
        input.formalApproval.ownerSignedConsent &&
        input.formalApproval.approvalReference.trim().length >= 8 &&
        input.formalApproval.approvedBy.trim().length >= 3 &&
        input.formalApproval.approvedBy.trim() !== input.requestedByCsuid
    );

    if (!authorized) {
      this.recordAudit({
        eventType: 'f0_ownership_transfer_denied',
        actorCsuid: input.requestedByCsuid,
        targetWorkspaceId: workspace.workspaceId,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'UNAUTHORIZED_OWNERSHIP_TRANSFER',
        details: 'Rejected unauthorized attempt to transfer Teacher Suite workspace ownership.'
      });
      throw new F0TeacherAccessError(
        'F0_OWNERSHIP_TRANSFER_DENIED',
        'Workspace ownership cannot be transferred without formal PIAM-verified authorization and explicit owner consent.',
        403
      );
    }

    const previousOwner = workspace.ownerCsuid;
    this.workspaceIdByOwner.delete(previousOwner);
    workspace.ownerCsuid = input.newOwnerCsuid;
    workspace.updatedAt = new Date().toISOString();
    this.workspaceIdByOwner.set(input.newOwnerCsuid, workspace.workspaceId);
    this.revokeAllSessionsForCsuid(previousOwner, 'Authorized workspace ownership transfer completed');

    const transferRecord: TeacherSuiteOwnershipTransferRecord = {
      transferId: `trf_${randomUUID()}`,
      workspaceId: workspace.workspaceId,
      fromCsuid: previousOwner,
      toCsuid: input.newOwnerCsuid,
      reason: input.reason.trim(),
      approvalReference: input.formalApproval!.approvalReference.trim(),
      approvedBy: input.formalApproval!.approvedBy.trim(),
      status: 'completed',
      createdAt: new Date().toISOString()
    };
    this.ownershipTransfers.push(transferRecord);
    this.recordAudit({
      eventType: 'f0_ownership_transfer_completed',
      actorCsuid: input.requestedByCsuid,
      targetWorkspaceId: workspace.workspaceId,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: 'AUTHORIZED_OWNERSHIP_TRANSFER',
      details: `Transferred workspace ${workspace.workspaceId} under approval ${transferRecord.approvalReference}.`
    });
    return { ...transferRecord };
  }

  listAuditEvents(filter?: { actorCsuid?: string; targetWorkspaceId?: string }): TeacherSuiteSecurityAuditEvent[] {
    return this.auditEvents
      .filter(e => (!filter?.actorCsuid || e.actorCsuid === filter.actorCsuid) && (!filter?.targetWorkspaceId || e.targetWorkspaceId === filter.targetWorkspaceId))
      .map(e => ({ ...e }));
  }

  getOwnershipTransfers(): TeacherSuiteOwnershipTransferRecord[] {
    return this.ownershipTransfers.map(t => ({ ...t }));
  }
}

/**
 * Canonical clarified name for the Independent Teacher's Suite individual educator access layer.
 * Preserves backward-compatible `F0TeacherIdentityService` export while making explicit that
 * this service does NOT own canonical School-Instance F0 (`school_instance_iam`).
 */
export const TeacherSuiteIndividualIdentityService = F0TeacherIdentityService;
export type TeacherSuiteIndividualIdentityService = F0TeacherIdentityService;

