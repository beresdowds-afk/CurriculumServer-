import crypto from 'node:crypto';
import type {
  AsamActorContext,
  AsamAttestationStatus,
  AsamDevicePlatform,
  AsamGeoPoint,
  AsamLocationConsentRecord,
  AsamLocationReadinessResult,
  AsamPhoneOtpChallengeReceipt,
  AsamPhoneOtpVerificationResult,
  AsamQrCommissioningTransaction,
  AsamRegisteredDevice,
  AsamTabletPresenceAssuranceMode,
  AsamTeacherOnboardingStatus,
  AsamTwinDevicePairing,
} from '../../packages/shared-types/src/asamAttendance';
import { AsamAttendanceService, AsamDomainError } from './asamAttendanceService';
import {
  evaluateMultiCampusGeofence,
  validateEcdsaP256PublicKeyPem,
  verifyAsymmetricDeviceSignature,
} from './geofenceEngine';

export interface AsamTeacherEmploymentBinding {
  teacherId: string;
  csuid: string;
  fullName: string;
  phoneE164: string;
  tenantId: string;
  schoolInstanceId: string;
  schoolName: string;
  employmentAssociationId: string;
  status: 'active' | 'pending' | 'suspended' | 'terminated' | 'revoked';
  teacherConsentRecorded: boolean;
  schoolEmploymentVerified: boolean;
  updatedAt: string;
}

interface StoredOtpChallenge {
  challengeId: string;
  tenantId: string;
  schoolInstanceId: string;
  teacherId: string;
  csuid: string;
  employmentAssociationId: string;
  phoneE164: string;
  otpHmacHash: string;
  attemptCount: number;
  maxAttempts: number;
  resendCount: number;
  issuedAt: string;
  expiresAt: string;
  lastSentAt: string;
  consumedAt?: string;
}

interface StoredOnboardingGrant {
  onboardingToken: string;
  registrationChallenge: string;
  tenantId: string;
  schoolInstanceId: string;
  teacherId: string;
  csuid: string;
  employmentAssociationId: string;
  phoneE164: string;
  issuedAt: string;
  expiresAt: string;
  consumedAt?: string;
}

interface StoredQrCommissioning extends AsamQrCommissioningTransaction {
  tokenHmacHash: string;
  approvalChallenge: string;
  tabletRegistrationChallenge?: string;
  campusId?: string;
  presenceAssuranceMode: AsamTabletPresenceAssuranceMode;
  pairingValidityDays: number;
}

export interface AsamSerializedOnboardingState {
  tenantId: string;
  schoolInstanceId: string;
  employmentBindings: AsamTeacherEmploymentBinding[];
  otpChallenges: StoredOtpChallenge[];
  onboardingGrants: StoredOnboardingGrant[];
  phoneVerifiedTeachers: Record<string, { phoneE164: string; verifiedAt: string; csuid: string }>;
  locationConsents: AsamLocationConsentRecord[];
  qrTransactions: StoredQrCommissioning[];
}

export interface AsamOtpDispatcher {
  sendOtp(params: {
    phoneE164: string;
    code: string;
    schoolName: string;
    expiresInSeconds: number;
  }): Promise<void> | void;
}

interface SchoolOnboardingBucket {
  tenantId: string;
  schoolInstanceId: string;
  employmentBindings: Map<string, AsamTeacherEmploymentBinding>; // keyed by teacherId
  otpChallenges: Map<string, StoredOtpChallenge>;
  otpRateWindow: Map<string, number[]>; // phoneE164 -> timestamps
  onboardingGrants: Map<string, StoredOnboardingGrant>;
  phoneVerifiedTeachers: Map<string, { phoneE164: string; verifiedAt: string; csuid: string }>;
  locationConsents: Map<string, AsamLocationConsentRecord>; // keyed by teacherId
  qrTransactions: Map<string, StoredQrCommissioning>;
}

const DEFAULT_OTP_TTL_SECONDS = 300;
const DEFAULT_OTP_MAX_ATTEMPTS = 5;
const DEFAULT_OTP_RESEND_COOLDOWN_SECONDS = 45;
const DEFAULT_OTP_RATE_LIMIT_MAX_PER_15M = 5;
const DEFAULT_ONBOARDING_GRANT_TTL_SECONDS = 900;
const DEFAULT_QR_TTL_SECONDS = 300;
const MAX_QR_TTL_SECONDS = 900;
const DEFAULT_PAIRING_VALIDITY_DAYS = 180;

const ADMIN_ROLES = new Set(['school_admin', 'principal', 'hr_officer']);

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function makeNumericOtpCode(): string {
  const num = crypto.randomInt(0, 1_000_000);
  return String(num).padStart(6, '0');
}

/**
 * Normalizes Nigerian (070/080/081/090/091, 234..., +234...) and international phone numbers to E.164.
 */
export function normalizeAsamPhoneNumber(rawInput: string): { valid: boolean; e164?: string; reason?: string } {
  if (!rawInput || typeof rawInput !== 'string') {
    return { valid: false, reason: 'Phone number is required.' };
  }
  const stripped = rawInput.trim().replace(/[\s\-().]/g, '');
  if (!stripped) {
    return { valid: false, reason: 'Phone number cannot be empty.' };
  }

  let candidate = stripped;
  if (candidate.startsWith('00')) {
    candidate = `+${candidate.slice(2)}`;
  }

  // Nigerian local format: 070..., 080..., 081..., 090..., 091... (11 digits)
  if (/^0[789][01]\d{8}$/.test(candidate)) {
    candidate = `+234${candidate.slice(1)}`;
  } else if (/^2340[789][01]\d{8}$/.test(candidate)) {
    candidate = `+234${candidate.slice(4)}`;
  } else if (/^234[789][01]\d{8}$/.test(candidate)) {
    candidate = `+${candidate}`;
  } else if (/^\+2340[789][01]\d{8}$/.test(candidate)) {
    candidate = `+234${candidate.slice(5)}`;
  }

  // Strict E.164 validation (+[1-9] followed by 7 to 14 digits total)
  if (!/^\+[1-9]\d{7,14}$/.test(candidate)) {
    return {
      valid: false,
      reason: 'Enter a valid Nigerian (e.g. 0803... or +234803...) or international E.164 phone number.',
    };
  }
  return { valid: true, e164: candidate };
}

export function maskPhoneNumber(e164: string): string {
  if (e164.length <= 6) return '***';
  return `${e164.slice(0, 4)}****${e164.slice(-4)}`;
}

export class AsamOnboardingService {
  private readonly buckets = new Map<string, SchoolOnboardingBucket>();
  private readonly signingKey: string;
  private readonly otpDispatcher?: AsamOtpDispatcher;
  private readonly nowFn: () => Date;

  constructor(
    private readonly asamService: AsamAttendanceService,
    options?: {
      signingSecret?: string;
      otpDispatcher?: AsamOtpDispatcher;
      nowFn?: () => Date;
    },
  ) {
    this.signingKey =
      options?.signingSecret ||
      process.env.CONTROL_PLANE_SECRET ||
      process.env.OTP_SIGNING_SECRET ||
      crypto.randomBytes(32).toString('hex');
    this.otpDispatcher = options?.otpDispatcher;
    this.nowFn = options?.nowFn || (() => new Date());
  }

  private bucketKey(tenantId: string, schoolInstanceId: string): string {
    return `${tenantId}::${schoolInstanceId}`;
  }

  private getOrCreateBucket(tenantId: string, schoolInstanceId: string): SchoolOnboardingBucket {
    const key = this.bucketKey(tenantId, schoolInstanceId);
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        tenantId,
        schoolInstanceId,
        employmentBindings: new Map(),
        otpChallenges: new Map(),
        otpRateWindow: new Map(),
        onboardingGrants: new Map(),
        phoneVerifiedTeachers: new Map(),
        locationConsents: new Map(),
        qrTransactions: new Map(),
      };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  private hmacDigest(purpose: string, value: string): string {
    return crypto.createHmac('sha256', this.signingKey).update(`${purpose}:${value}`).digest('hex');
  }

  private constantTimeEqualHex(aHex: string, bHex: string): boolean {
    try {
      const a = Buffer.from(aHex, 'hex');
      const b = Buffer.from(bHex, 'hex');
      if (a.length !== b.length || a.length === 0) return false;
      return crypto.timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }

  private assertAuthorizedOrigin(actor: AsamActorContext): void {
    if (!actor.tenantId || !actor.schoolInstanceId || !actor.actorId) {
      throw new AsamDomainError('Authenticated tenant, school instance, and actor context are required.', 401, 'MISSING_ACTOR_CONTEXT');
    }
    if (actor.productOrigin === 'teachers_suite_standalone') {
      throw new AsamDomainError(
        'ASAM device onboarding and attendance are strictly School Administration Suite capabilities.',
        403,
        'PRODUCT_BOUNDARY_VIOLATION',
      );
    }
  }

  private assertAdmin(actor: AsamActorContext): void {
    this.assertAuthorizedOrigin(actor);
    if (!ADMIN_ROLES.has(actor.actorRole)) {
      throw new AsamDomainError('School administrator authorization is required for this operation.', 403, 'ADMIN_ROLE_REQUIRED');
    }
  }

  private assertActiveConsentedEmployment(binding: AsamTeacherEmploymentBinding | undefined): AsamTeacherEmploymentBinding {
    if (!binding) {
      throw new AsamDomainError(
        'No verified teacher identity and school employment association was found for this school instance.',
        404,
        'EMPLOYMENT_ASSOCIATION_NOT_FOUND',
      );
    }
    if (binding.status !== 'active') {
      throw new AsamDomainError(
        `Teacher employment association is currently "${binding.status}". Only actively employed teachers can onboard devices or record attendance.`,
        403,
        'EMPLOYMENT_ASSOCIATION_INACTIVE',
      );
    }
    if (!binding.teacherConsentRecorded) {
      throw new AsamDomainError(
        'Teacher consent for school employment association must be recorded before ASAM onboarding.',
        403,
        'EMPLOYMENT_CONSENT_REQUIRED',
      );
    }
    if (!binding.schoolEmploymentVerified) {
      throw new AsamDomainError(
        'School employment verification is incomplete. Contact school administration.',
        403,
        'EMPLOYMENT_NOT_VERIFIED',
      );
    }
    return binding;
  }

  // ==========================================================================
  // 1. TEACHER IDENTITY (CSUID) & VERIFIED SCHOOL EMPLOYMENT DIRECTORY
  // ==========================================================================

  registerEmploymentBinding(
    actor: AsamActorContext,
    input: {
      teacherId: string;
      csuid: string;
      fullName: string;
      phoneNumber: string;
      schoolName: string;
      employmentAssociationId: string;
      status?: AsamTeacherEmploymentBinding['status'];
      teacherConsentRecorded?: boolean;
      schoolEmploymentVerified?: boolean;
    },
  ): AsamTeacherEmploymentBinding {
    this.assertAdmin(actor);
    const normalized = normalizeAsamPhoneNumber(input.phoneNumber);
    if (!normalized.valid || !normalized.e164) {
      throw new AsamDomainError(normalized.reason || 'Invalid phone number.', 400, 'INVALID_PHONE_NUMBER');
    }

    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const nowIso = this.nowFn().toISOString();

    const binding: AsamTeacherEmploymentBinding = {
      teacherId: input.teacherId.trim(),
      csuid: input.csuid.trim(),
      fullName: input.fullName.trim(),
      phoneE164: normalized.e164,
      tenantId: actor.tenantId,
      schoolInstanceId: actor.schoolInstanceId,
      schoolName: input.schoolName.trim(),
      employmentAssociationId: input.employmentAssociationId.trim(),
      status: input.status || 'active',
      teacherConsentRecorded: input.teacherConsentRecorded ?? true,
      schoolEmploymentVerified: input.schoolEmploymentVerified ?? true,
      updatedAt: nowIso,
    };
    bucket.employmentBindings.set(binding.teacherId, binding);
    return { ...binding };
  }

  updateTeacherPhoneNumber(
    actor: AsamActorContext,
    input: { teacherId: string; newPhoneNumber: string; reason: string },
  ): AsamTeacherEmploymentBinding {
    this.assertAdmin(actor);
    const normalized = normalizeAsamPhoneNumber(input.newPhoneNumber);
    if (!normalized.valid || !normalized.e164) {
      throw new AsamDomainError(normalized.reason || 'Invalid phone number.', 400, 'INVALID_PHONE_NUMBER');
    }

    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const binding = bucket.employmentBindings.get(input.teacherId);
    if (!binding) {
      throw new AsamDomainError('Teacher employment association not found.', 404, 'EMPLOYMENT_ASSOCIATION_NOT_FOUND');
    }

    // Prevent silent takeover of another active teacher's phone number
    const conflicting = Array.from(bucket.employmentBindings.values()).find(
      (b) => b.phoneE164 === normalized.e164 && b.csuid !== binding.csuid && b.status === 'active',
    );
    if (conflicting) {
      throw new AsamDomainError(
        'Phone number is already associated with another active teacher identity in this school.',
        409,
        'CONFLICTING_PHONE_NUMBER',
      );
    }

    const previousMasked = maskPhoneNumber(binding.phoneE164);
    binding.phoneE164 = normalized.e164;
    binding.updatedAt = this.nowFn().toISOString();
    // Require re-verification of the updated phone number
    bucket.phoneVerifiedTeachers.delete(binding.teacherId);

    this.asamService.appendAuditInternal(
      actor,
      'TEACHER_PHONE_UPDATED',
      'employment_binding',
      binding.teacherId,
      `Updated verified phone for ${binding.fullName} (${binding.csuid}) from ${previousMasked} to ${maskPhoneNumber(normalized.e164)} (${input.reason}).`,
      { csuid: binding.csuid, reason: input.reason },
      binding.updatedAt,
    );
    return { ...binding };
  }

  updateEmploymentStatus(
    actor: AsamActorContext,
    input: {
      teacherId: string;
      status: AsamTeacherEmploymentBinding['status'];
      reason: string;
    },
  ): {
    binding: AsamTeacherEmploymentBinding;
    invalidation?: { revokedDeviceIds: string[]; revokedPairingIds: string[]; terminatedSessionIds: string[] };
  } {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const binding = bucket.employmentBindings.get(input.teacherId);
    if (!binding) {
      throw new AsamDomainError('Teacher employment association not found.', 404, 'EMPLOYMENT_ASSOCIATION_NOT_FOUND');
    }

    binding.status = input.status;
    binding.updatedAt = this.nowFn().toISOString();

    let invalidation: { revokedDeviceIds: string[]; revokedPairingIds: string[]; terminatedSessionIds: string[] } | undefined;
    if (input.status === 'suspended' || input.status === 'terminated' || input.status === 'revoked') {
      invalidation = this.asamService.invalidateTeacherDevicesOnEmploymentChange(actor, {
        teacherId: input.teacherId,
        status: input.status,
        reason: input.reason,
      });
      // Cancel any pending QR commissioning transactions for this teacher
      for (const tx of bucket.qrTransactions.values()) {
        if (tx.teacherId === input.teacherId && (tx.status === 'pending_scan' || tx.status === 'teacher_approved')) {
          tx.status = 'cancelled';
          tx.cancelledAt = binding.updatedAt;
          tx.cancelledBy = actor.actorId;
          tx.rejectionReason = `Employment ${input.status}: ${input.reason}`;
        }
      }
    }

    return { binding: { ...binding }, invalidation };
  }

  getEmploymentBinding(tenantId: string, schoolInstanceId: string, teacherId: string): AsamTeacherEmploymentBinding | undefined {
    const b = this.buckets.get(this.bucketKey(tenantId, schoolInstanceId))?.employmentBindings.get(teacherId);
    return b ? { ...b } : undefined;
  }

  private resolveBindingByPhone(bucket: SchoolOnboardingBucket, phoneE164: string): AsamTeacherEmploymentBinding {
    const matches = Array.from(bucket.employmentBindings.values()).filter((b) => b.phoneE164 === phoneE164);
    if (matches.length === 0) {
      throw new AsamDomainError(
        'This phone number is not linked to an existing verified teacher profile at this school. No duplicate account was created.',
        404,
        'PHONE_NOT_REGISTERED_TO_TEACHER',
      );
    }

    const distinctCsuids = new Set(matches.map((m) => m.csuid));
    if (distinctCsuids.size > 1) {
      throw new AsamDomainError(
        'Phone number conflicts across multiple teacher identities. School administrator identity reconciliation is required.',
        409,
        'CONFLICTING_PHONE_NUMBER',
      );
    }

    return this.assertActiveConsentedEmployment(matches[0]);
  }

  // ==========================================================================
  // 2. STEP 1: TEACHER PHONE OTP VERIFICATION
  // ==========================================================================

  async requestPhoneOtp(
    actor: AsamActorContext,
    input: {
      phoneNumber: string;
      channel?: 'sms' | 'whatsapp';
      challengeIdToResend?: string;
    },
  ): Promise<AsamPhoneOtpChallengeReceipt> {
    this.assertAuthorizedOrigin(actor);
    const normalized = normalizeAsamPhoneNumber(input.phoneNumber);
    if (!normalized.valid || !normalized.e164) {
      throw new AsamDomainError(normalized.reason || 'Invalid phone number.', 400, 'INVALID_PHONE_NUMBER');
    }

    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const now = this.nowFn();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    // Resolve strictly to existing CSUID + active consented employment association
    const binding = this.resolveBindingByPhone(bucket, normalized.e164);

    // If a teacher actor calls directly, ensure they aren't requesting OTP for a different teacher's phone
    if (actor.actorRole === 'teacher' && actor.actorId !== binding.teacherId) {
      throw new AsamDomainError(
        'Phone number does not match the signed-in teacher identity.',
        403,
        'PHONE_IDENTITY_MISMATCH',
      );
    }

    // Enforce resend cooldown on recent unconsumed challenge
    const recentChallenge = Array.from(bucket.otpChallenges.values())
      .filter((c) => c.phoneE164 === normalized.e164 && !c.consumedAt)
      .sort((a, b) => b.lastSentAt.localeCompare(a.lastSentAt))[0];

    if (recentChallenge) {
      const elapsedSec = Math.floor((nowMs - Date.parse(recentChallenge.lastSentAt)) / 1000);
      if (elapsedSec < DEFAULT_OTP_RESEND_COOLDOWN_SECONDS) {
        throw new AsamDomainError(
          `Please wait ${DEFAULT_OTP_RESEND_COOLDOWN_SECONDS - elapsedSec} seconds before requesting another OTP.`,
          429,
          'OTP_RESEND_COOLDOWN',
        );
      }
    }

    // Enforce sliding 15-minute rate limit per phone number
    const windowCutoff = nowMs - 15 * 60 * 1000;
    const recentRequests = (bucket.otpRateWindow.get(normalized.e164) || []).filter((ts) => ts >= windowCutoff);
    if (recentRequests.length >= DEFAULT_OTP_RATE_LIMIT_MAX_PER_15M) {
      throw new AsamDomainError(
        'Too many OTP requests for this phone number. Please try again in 15 minutes.',
        429,
        'OTP_RATE_LIMITED',
      );
    }
    recentRequests.push(nowMs);
    bucket.otpRateWindow.set(normalized.e164, recentRequests);

    // Invalidate any previous open OTP challenges for this teacher so old codes cannot replay
    for (const prev of bucket.otpChallenges.values()) {
      if (prev.teacherId === binding.teacherId && !prev.consumedAt) {
        prev.consumedAt = nowIso;
      }
    }

    const challengeId = makeId('otp');
    const code = makeNumericOtpCode();
    const expiresAt = new Date(nowMs + DEFAULT_OTP_TTL_SECONDS * 1000).toISOString();
    const stored: StoredOtpChallenge = {
      challengeId,
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      teacherId: binding.teacherId,
      csuid: binding.csuid,
      employmentAssociationId: binding.employmentAssociationId,
      phoneE164: normalized.e164,
      otpHmacHash: this.hmacDigest('asam_otp', `${challengeId}:${normalized.e164}:${code}`),
      attemptCount: 0,
      maxAttempts: DEFAULT_OTP_MAX_ATTEMPTS,
      resendCount: recentChallenge ? recentChallenge.resendCount + 1 : 0,
      issuedAt: nowIso,
      expiresAt,
      lastSentAt: nowIso,
    };
    bucket.otpChallenges.set(challengeId, stored);

    if (this.otpDispatcher) {
      await this.otpDispatcher.sendOtp({
        phoneE164: normalized.e164,
        code,
        schoolName: binding.schoolName,
        expiresInSeconds: DEFAULT_OTP_TTL_SECONDS,
      });
    }

    this.asamService.appendAuditInternal(
      actor,
      'ONBOARDING_OTP_ISSUED',
      'onboarding_otp',
      challengeId,
      `Issued phone OTP challenge for ${binding.fullName} (${binding.csuid}) to ${maskPhoneNumber(normalized.e164)}.`,
      { csuid: binding.csuid, channel: input.channel || 'sms', expiresAt },
      nowIso,
    );

    const includeDevPreview = !this.otpDispatcher && process.env.NODE_ENV !== 'production';
    return {
      challengeId,
      phoneMasked: maskPhoneNumber(normalized.e164),
      phoneE164: normalized.e164,
      expiresAt,
      resendAvailableAt: new Date(nowMs + DEFAULT_OTP_RESEND_COOLDOWN_SECONDS * 1000).toISOString(),
      maxAttempts: DEFAULT_OTP_MAX_ATTEMPTS,
      deliveryChannel: this.otpDispatcher ? (input.channel || 'sms') : 'in_app_preview',
      devPreviewCode: includeDevPreview ? code : undefined,
    };
  }

  verifyPhoneOtp(
    actor: AsamActorContext,
    input: { challengeId: string; code: string },
  ): AsamPhoneOtpVerificationResult {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const challenge = bucket.otpChallenges.get(input.challengeId);
    if (!challenge) {
      throw new AsamDomainError('OTP challenge not found or belongs to another school instance.', 404, 'OTP_CHALLENGE_NOT_FOUND');
    }
    if (actor.actorRole === 'teacher' && actor.actorId !== challenge.teacherId) {
      throw new AsamDomainError('You are not authorized to verify another teacher’s OTP challenge.', 403, 'OTP_ACTOR_MISMATCH');
    }
    if (challenge.consumedAt) {
      throw new AsamDomainError('This OTP challenge has already been used or superseded. Request a new code.', 409, 'OTP_ALREADY_CONSUMED');
    }

    const now = this.nowFn();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    if (Date.parse(challenge.expiresAt) < nowMs) {
      challenge.consumedAt = nowIso;
      throw new AsamDomainError('OTP code has expired. Please request a fresh verification code.', 410, 'OTP_EXPIRED');
    }

    if (challenge.attemptCount >= challenge.maxAttempts) {
      challenge.consumedAt = nowIso;
      throw new AsamDomainError('Maximum OTP verification attempts exceeded. Please request a new code.', 429, 'OTP_MAX_ATTEMPTS_EXCEEDED');
    }

    challenge.attemptCount += 1;
    const cleanCode = String(input.code || '').trim();
    const expectedHash = this.hmacDigest('asam_otp', `${challenge.challengeId}:${challenge.phoneE164}:${cleanCode}`);
    if (!this.constantTimeEqualHex(challenge.otpHmacHash, expectedHash)) {
      if (challenge.attemptCount >= challenge.maxAttempts) {
        challenge.consumedAt = nowIso;
      }
      throw new AsamDomainError(
        `Invalid OTP code. ${Math.max(0, challenge.maxAttempts - challenge.attemptCount)} attempt(s) remaining.`,
        401,
        'OTP_INVALID_CODE',
      );
    }

    // Re-check employment association right at verification time (in case it was suspended/terminated since OTP request)
    const binding = this.assertActiveConsentedEmployment(bucket.employmentBindings.get(challenge.teacherId));

    // Mark OTP consumed permanently (replay protection)
    challenge.consumedAt = nowIso;

    bucket.phoneVerifiedTeachers.set(binding.teacherId, {
      phoneE164: binding.phoneE164,
      verifiedAt: nowIso,
      csuid: binding.csuid,
    });

    const onboardingToken = makeId('onb');
    const registrationChallenge = crypto.randomBytes(24).toString('hex');
    const grantExpiresAt = new Date(nowMs + DEFAULT_ONBOARDING_GRANT_TTL_SECONDS * 1000).toISOString();

    bucket.onboardingGrants.set(onboardingToken, {
      onboardingToken,
      registrationChallenge,
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      teacherId: binding.teacherId,
      csuid: binding.csuid,
      employmentAssociationId: binding.employmentAssociationId,
      phoneE164: binding.phoneE164,
      issuedAt: nowIso,
      expiresAt: grantExpiresAt,
    });

    this.asamService.appendAuditInternal(
      actor,
      'ONBOARDING_OTP_VERIFIED',
      'onboarding_otp',
      challenge.challengeId,
      `Verified phone OTP for ${binding.fullName} (${binding.csuid}) and resolved active employment ${binding.employmentAssociationId}.`,
      { csuid: binding.csuid, employmentAssociationId: binding.employmentAssociationId },
      nowIso,
    );

    const devices = this.asamService.listDevices(
      { ...actor, actorRole: 'school_admin' },
      binding.teacherId,
    );
    const activeMobile = devices.find((d) => d.deviceType === 'personal_mobile_phone' && d.status === 'active');
    const activePairing = this.asamService
      .listPairings({ ...actor, actorRole: 'school_admin' }, binding.teacherId)
      .find((p) => p.status === 'active');

    return {
      verified: true,
      onboardingToken,
      registrationChallenge,
      expiresAt: grantExpiresAt,
      teacherId: binding.teacherId,
      csuid: binding.csuid,
      teacherFullName: binding.fullName,
      tenantId: binding.tenantId,
      schoolInstanceId: binding.schoolInstanceId,
      schoolName: binding.schoolName,
      employmentAssociationId: binding.employmentAssociationId,
      employmentStatus: 'active',
      existingActiveMobileDeviceId: activeMobile?.deviceId,
      existingActivePairingId: activePairing?.pairingId,
    };
  }

  // ==========================================================================
  // 3. STEP 2: AUTOMATIC CRYPTOGRAPHIC MOBILE DEVICE REGISTRATION
  // ==========================================================================

  registerMobileDeviceIdentity(
    actor: AsamActorContext,
    input: {
      onboardingToken: string;
      platform: AsamDevicePlatform;
      displayName: string;
      publicKeyPem: string;
      proofOfPossessionSignature: string;
      osVersion?: string;
      appVersion?: string;
      attestationStatus?: AsamAttestationStatus;
      replaceExisting?: boolean;
      replacementReason?: string;
    },
  ): {
    device: AsamRegisteredDevice;
    replacedPreviousDeviceId?: string;
    updatedPairing?: AsamTwinDevicePairing;
  } {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const grant = bucket.onboardingGrants.get(input.onboardingToken);
    if (!grant) {
      throw new AsamDomainError('Onboarding authorization token is invalid or not found.', 401, 'INVALID_ONBOARDING_TOKEN');
    }
    if (grant.consumedAt) {
      throw new AsamDomainError('Onboarding authorization token has already been used.', 409, 'ONBOARDING_TOKEN_REPLAYED');
    }

    const now = this.nowFn();
    const nowIso = now.toISOString();
    if (Date.parse(grant.expiresAt) < now.getTime()) {
      grant.consumedAt = nowIso;
      throw new AsamDomainError('Onboarding authorization token has expired. Please re-verify your phone via OTP.', 410, 'ONBOARDING_TOKEN_EXPIRED');
    }

    if (actor.actorRole === 'teacher' && actor.actorId !== grant.teacherId) {
      throw new AsamDomainError('Authenticated actor does not match the verified OTP teacher identity.', 403, 'ACTOR_GRANT_MISMATCH');
    }

    const binding = this.assertActiveConsentedEmployment(bucket.employmentBindings.get(grant.teacherId));

    // Validate ECDSA P-256 public key & proof-of-possession signature (private key never leaves device!)
    const keyValidation = validateEcdsaP256PublicKeyPem(input.publicKeyPem);
    if (!keyValidation.valid || !keyValidation.normalizedPem || !keyValidation.fingerprint) {
      throw new AsamDomainError(
        keyValidation.reason || 'Valid ECDSA P-256 device public key is required.',
        400,
        'INVALID_DEVICE_PUBLIC_KEY',
      );
    }

    const canonicalPop = [
      'register',
      grant.onboardingToken,
      grant.registrationChallenge,
      binding.csuid,
      binding.tenantId,
      binding.schoolInstanceId,
    ].join('|');

    if (!verifyAsymmetricDeviceSignature(canonicalPop, input.proofOfPossessionSignature, keyValidation.normalizedPem)) {
      throw new AsamDomainError(
        'Mobile device proof-of-possession cryptographic signature verification failed.',
        401,
        'INVALID_DEVICE_POP_SIGNATURE',
      );
    }

    const adminProxyActor: AsamActorContext = {
      ...actor,
      actorId: actor.actorId,
      actorRole: ADMIN_ROLES.has(actor.actorRole) ? actor.actorRole : 'school_admin',
    };

    const existingDevices = this.asamService.listDevices(adminProxyActor, binding.teacherId);
    const existingActiveMobile = existingDevices.find(
      (d) => d.deviceType === 'personal_mobile_phone' && d.status === 'active',
    );

    let replacedPreviousDeviceId: string | undefined;
    if (existingActiveMobile) {
      if (!input.replaceExisting) {
        throw new AsamDomainError(
          `Teacher ${binding.teacherId} already has an active registered mobile phone (${existingActiveMobile.deviceId}). Confirm replacement to rotate mobile device identity.`,
          409,
          'MOBILE_DEVICE_ALREADY_REGISTERED',
        );
      }
      this.asamService.revokeDevice(adminProxyActor, {
        deviceId: existingActiveMobile.deviceId,
        reason: input.replacementReason?.trim() || 'Replaced via OTP-verified mobile re-registration',
      });
      replacedPreviousDeviceId = existingActiveMobile.deviceId;
    }

    const hardwareIdentifier = `app-key-${keyValidation.fingerprint.slice(0, 24)}`;
    const { device } = this.asamService.registerDevice(actor, {
      teacherId: binding.teacherId,
      csuid: binding.csuid,
      employmentAssociationId: binding.employmentAssociationId,
      deviceType: 'personal_mobile_phone',
      platform: input.platform,
      displayName: input.displayName.trim() || `${binding.fullName} Mobile`,
      hardwareIdentifier,
      mdmManaged: false,
      attestationLevel: input.attestationStatus === 'hardware_keystore_attested' ? 'hardware_backed' : 'app_signed',
      keyAlgorithm: 'ECDSA_P256',
      publicKeyPem: keyValidation.normalizedPem,
      credentialFingerprint: keyValidation.fingerprint,
      osVersion: input.osVersion,
      appVersion: input.appVersion,
      attestationStatus: input.attestationStatus || 'key_pair_verified',
      allowAuthenticatedSelfRegister: true,
    });

    grant.consumedAt = nowIso;

    // If teacher previously had an active workstation tablet and replaced their phone, automatically re-pair
    // ONLY if an active tablet still exists (requires explicit audit trail).
    let updatedPairing: AsamTwinDevicePairing | undefined;
    if (replacedPreviousDeviceId) {
      const activeTablet = this.asamService
        .listDevices(adminProxyActor, binding.teacherId)
        .find((d) => d.deviceType === 'school_workstation_tablet' && d.status === 'active');
      if (activeTablet) {
        updatedPairing = this.asamService.pairTeacherDevices(adminProxyActor, {
          teacherId: binding.teacherId,
          schoolWorkstationDeviceId: activeTablet.deviceId,
          personalMobileDeviceId: device.deviceId,
          csuid: binding.csuid,
          employmentAssociationId: binding.employmentAssociationId,
          teacherAuthorisedAt: nowIso,
          expiresAt: new Date(now.getTime() + DEFAULT_PAIRING_VALIDITY_DAYS * 86_400_000).toISOString(),
          allowCommissioningSystem: true,
        });
      }
    }

    this.asamService.appendAuditInternal(
      actor,
      'MOBILE_DEVICE_AUTO_REGISTERED',
      'device',
      device.deviceId,
      `Cryptographically registered personal mobile device (${device.platform}, ECDSA_P256) for ${binding.fullName} (${binding.csuid}).`,
      {
        csuid: binding.csuid,
        employmentAssociationId: binding.employmentAssociationId,
        credentialFingerprint: device.credentialFingerprint,
        replacedPreviousDeviceId,
        attestationStatus: device.attestationStatus,
      },
      nowIso,
    );

    return { device, replacedPreviousDeviceId, updatedPairing };
  }

  // ==========================================================================
  // 4. STEP 3: EXPLICIT GEOLOCATION CONSENT & LOCATION-READINESS VERIFICATION
  // ==========================================================================

  recordLocationConsent(
    actor: AsamActorContext,
    input: {
      teacherId?: string;
      consentGranted: boolean;
      purposeDisclosed: boolean;
      privacyNoticeVersion?: string;
      foregroundPermissionStatus: AsamLocationConsentRecord['foregroundPermissionStatus'];
      backgroundPermissionStatus: AsamLocationConsentRecord['backgroundPermissionStatus'];
      notificationPermissionStatus?: AsamLocationConsentRecord['notificationPermissionStatus'];
      locationServicesEnabled: boolean;
    },
  ): AsamLocationConsentRecord {
    this.assertAuthorizedOrigin(actor);
    const targetTeacherId = input.teacherId || actor.actorId;
    if (!ADMIN_ROLES.has(actor.actorRole) && actor.actorId !== targetTeacherId) {
      throw new AsamDomainError('You can only update your own geolocation consent and permission state.', 403, 'STAFF_SCOPE_VIOLATION');
    }

    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const binding = this.assertActiveConsentedEmployment(bucket.employmentBindings.get(targetTeacherId));
    const policy = this.asamService.getPolicyInternal(actor.tenantId, actor.schoolInstanceId);
    const nowIso = this.nowFn().toISOString();

    if (input.consentGranted && !input.purposeDisclosed) {
      throw new AsamDomainError(
        'Location consent cannot be granted until the campus-boundary attendance purpose notice has been explicitly disclosed.',
        400,
        'PURPOSE_DISCLOSURE_REQUIRED',
      );
    }

    const existing = bucket.locationConsents.get(targetTeacherId);
    const record: AsamLocationConsentRecord = {
      consentId: existing?.consentId || makeId('locc'),
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      teacherId: targetTeacherId,
      csuid: binding.csuid,
      privacyNoticeVersion: input.privacyNoticeVersion || policy.privacyNoticeVersion,
      purposeDisclosed: input.purposeDisclosed,
      consentGranted: input.consentGranted,
      consentedAt: input.consentGranted ? existing?.consentedAt || nowIso : existing?.consentedAt,
      revokedAt: input.consentGranted ? undefined : nowIso,
      foregroundPermissionStatus: input.foregroundPermissionStatus,
      backgroundPermissionStatus: input.backgroundPermissionStatus,
      notificationPermissionStatus: input.notificationPermissionStatus || 'not_requested',
      locationServicesEnabled: input.locationServicesEnabled,
      updatedAt: nowIso,
    };
    bucket.locationConsents.set(targetTeacherId, record);

    this.asamService.appendAuditInternal(
      actor,
      input.consentGranted ? 'LOCATION_CONSENT_RECORDED' : 'LOCATION_CONSENT_REVOKED',
      'location_consent',
      record.consentId,
      `${input.consentGranted ? 'Recorded' : 'Revoked'} geolocation consent for ${binding.fullName} (foreground=${record.foregroundPermissionStatus}, background=${record.backgroundPermissionStatus}, locationServices=${record.locationServicesEnabled}).`,
      {
        csuid: binding.csuid,
        foregroundPermissionStatus: record.foregroundPermissionStatus,
        backgroundPermissionStatus: record.backgroundPermissionStatus,
        locationServicesEnabled: record.locationServicesEnabled,
      },
      nowIso,
    );

    return { ...record };
  }

  evaluateLocationReadiness(
    actor: AsamActorContext,
    input: {
      teacherId?: string;
      coordinates?: AsamGeoPoint;
      accuracyMeters?: number;
      clientMode?: 'pwa_foreground' | 'native_android_background';
    },
  ): AsamLocationReadinessResult {
    this.assertAuthorizedOrigin(actor);
    const targetTeacherId = input.teacherId || actor.actorId;
    if (!ADMIN_ROLES.has(actor.actorRole) && actor.actorId !== targetTeacherId) {
      throw new AsamDomainError('You can only evaluate your own location readiness.', 403, 'STAFF_SCOPE_VIOLATION');
    }

    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const binding = bucket.employmentBindings.get(targetTeacherId);
    const consent = bucket.locationConsents.get(targetTeacherId);
    const policy = this.asamService.getPolicyInternal(actor.tenantId, actor.schoolInstanceId);
    const campuses = this.asamService.listCampusesInternal(actor.tenantId, actor.schoolInstanceId);
    const nowIso = this.nowFn().toISOString();

    const remediationSteps: string[] = [];
    const activeEmployment =
      Boolean(binding) && binding!.status === 'active' && binding!.teacherConsentRecorded && binding!.schoolEmploymentVerified;
    if (!activeEmployment) {
      remediationSteps.push('Confirm active, teacher-consented, school-verified employment before enabling attendance monitoring.');
    }

    const devices = this.asamService.listDevices({ ...actor, actorRole: 'school_admin' }, targetTeacherId);
    const activeMobile = devices.find((d) => d.deviceType === 'personal_mobile_phone' && d.status === 'active');
    if (!activeMobile) {
      remediationSteps.push('Complete phone OTP verification and register your mobile device identity first.');
    }

    const consentGranted = Boolean(consent?.consentGranted && consent?.purposeDisclosed);
    if (!consentGranted) {
      remediationSteps.push('Review the campus-boundary privacy disclosure and explicitly grant geolocation consent.');
    }

    const foregroundGranted = consent?.foregroundPermissionStatus === 'granted';
    if (!foregroundGranted) {
      remediationSteps.push('Enable foreground location access ("While using the app") in device/browser settings.');
    }

    const backgroundGranted = consent?.backgroundPermissionStatus === 'granted';
    if (input.clientMode === 'native_android_background' && !backgroundGranted) {
      remediationSteps.push('Grant "Allow all the time" background location permission for automated campus entry/exit geofencing on Android.');
    }

    const locationServicesEnabled = Boolean(consent?.locationServicesEnabled);
    if (!locationServicesEnabled) {
      remediationSteps.push('Turn on device GPS / Location Services.');
    }

    const geofenceEvaluation = evaluateMultiCampusGeofence({
      coordinates: input.coordinates,
      accuracyMeters: input.accuracyMeters,
      campuses,
      maxAllowedGpsAccuracyMeters: policy.maxAllowedGpsAccuracyMeters,
      boundaryUncertaintyToleranceMeters: policy.boundaryUncertaintyToleranceMeters,
    });

    const freshFixAvailable =
      Boolean(input.coordinates) &&
      geofenceEvaluation.outcome !== 'no_coordinates' &&
      geofenceEvaluation.outcome !== 'uncertain_low_accuracy';

    if (!input.coordinates || geofenceEvaluation.outcome === 'no_coordinates') {
      remediationSteps.push('Acquire a fresh GPS location reading to verify location readiness.');
    } else if (geofenceEvaluation.outcome === 'uncertain_low_accuracy') {
      remediationSteps.push(
        `Current GPS accuracy (${input.accuracyMeters}m) exceeds the ${policy.maxAllowedGpsAccuracyMeters}m policy threshold. Move toward an open area and retry.`,
      );
    }

    // CRITICAL: Permission granted NEVER implies presence inside the school campus!
    const insideSchoolBoundary =
      geofenceEvaluation.outcome === 'inside_polygon' || geofenceEvaluation.outcome === 'inside_uncertainty_buffer';

    const permissionsGranted = consentGranted && foregroundGranted && locationServicesEnabled;
    const backgroundRequirementMet = input.clientMode === 'native_android_background' ? backgroundGranted : true;
    const monitoringEnabled =
      activeEmployment && Boolean(activeMobile) && permissionsGranted && backgroundRequirementMet && freshFixAvailable;

    if (consent) {
      consent.lastReadinessCheckAt = nowIso;
      consent.lastReadinessOutcome = monitoringEnabled
        ? insideSchoolBoundary
          ? 'ready_inside_campus'
          : 'ready_outside_campus'
        : 'blocked_prerequisites';
      consent.updatedAt = nowIso;
    }

    const summary = monitoringEnabled
      ? insideSchoolBoundary
        ? `Location readiness verified. Device is inside ${geofenceEvaluation.matchedCampusName || 'school campus'} perimeter.`
        : `Permissions and GPS readiness verified, but device is currently outside the school campus boundary (${geofenceEvaluation.distanceToBoundaryMeters ?? 'unknown'}m from perimeter). Permission alone does not mark school presence.`
      : `Attendance geofence monitoring remains disabled until ${remediationSteps.length} prerequisite(s) are completed.`;

    return {
      ready: monitoringEnabled,
      monitoringEnabled,
      consentGranted,
      permissionsGranted,
      locationServicesEnabled,
      freshFixAvailable,
      insideSchoolBoundary,
      accuracyMeters: input.accuracyMeters,
      geofenceEvaluation,
      remediationSteps,
      checkedAt: nowIso,
      summary,
    };
  }

  /**
   * Enforcement gate checked before accepting location events from a teacher's phone.
   * Ensures terminated/suspended teachers or teachers who revoked geolocation consent
   * cannot continue posting attendance events.
   */
  assertLocationMonitoringAuthorized(tenantId: string, schoolInstanceId: string, teacherId: string): void {
    const bucket = this.buckets.get(this.bucketKey(tenantId, schoolInstanceId));
    if (!bucket) return;

    const binding = bucket.employmentBindings.get(teacherId);
    if (binding) {
      this.assertActiveConsentedEmployment(binding);
    }

    const consent = bucket.locationConsents.get(teacherId);
    if (consent && (!consent.consentGranted || consent.foregroundPermissionStatus !== 'granted' || !consent.locationServicesEnabled)) {
      throw new AsamDomainError(
        'Geolocation consent or OS location permission has been revoked or disabled. Attendance monitoring is paused until restored.',
        403,
        'LOCATION_PERMISSION_OR_CONSENT_REVOKED',
      );
    }
  }

  // ==========================================================================
  // 5. STEP 4: QR-BASED WORKSTATION TABLET COMMISSIONING & PAIRING
  // ==========================================================================

  createQrCommissioningTransaction(
    actor: AsamActorContext,
    input: {
      teacherId: string;
      workstationDisplayName: string;
      campusId?: string;
      presenceAssuranceMode?: AsamTabletPresenceAssuranceMode;
      ttlSeconds?: number;
      pairingValidityDays?: number;
      replacePending?: boolean;
    },
  ): {
    transaction: AsamQrCommissioningTransaction;
    qrToken: string;
    qrPayload: string;
  } {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const binding = this.assertActiveConsentedEmployment(bucket.employmentBindings.get(input.teacherId));

    const now = this.nowFn();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    // Expire stale pending transactions first
    for (const tx of bucket.qrTransactions.values()) {
      if ((tx.status === 'pending_scan' || tx.status === 'teacher_approved') && Date.parse(tx.expiresAt) < nowMs) {
        tx.status = 'expired';
      }
    }

    // Prevent concurrent conflicting commissioning transactions for the same teacher
    const existingPending = Array.from(bucket.qrTransactions.values()).find(
      (tx) => tx.teacherId === binding.teacherId && (tx.status === 'pending_scan' || tx.status === 'teacher_approved'),
    );
    if (existingPending) {
      if (!input.replacePending) {
        throw new AsamDomainError(
          `An active QR commissioning request (${existingPending.transactionId}) is already open for ${binding.fullName}. Cancel or replace it first.`,
          409,
          'CONCURRENT_COMMISSIONING_CONFLICT',
        );
      }
      existingPending.status = 'cancelled';
      existingPending.cancelledAt = nowIso;
      existingPending.cancelledBy = actor.actorId;
      existingPending.rejectionReason = 'Superseded by a new commissioning transaction';
    }

    const ttlSec = Math.max(60, Math.min(input.ttlSeconds || DEFAULT_QR_TTL_SECONDS, MAX_QR_TTL_SECONDS));
    const expiresAt = new Date(nowMs + ttlSec * 1000).toISOString();
    const transactionId = makeId('qrc');
    const qrToken = crypto.randomBytes(24).toString('base64url');
    const tokenHmacHash = this.hmacDigest('asam_qr', `${transactionId}:${qrToken}`);
    const approvalChallenge = crypto.randomBytes(16).toString('hex');

    const qrPayload = JSON.stringify({
      v: 1,
      type: 'ASAM_TABLET_COMMISSIONING',
      transactionId,
      token: qrToken,
      tenantId: binding.tenantId,
      schoolInstanceId: binding.schoolInstanceId,
      schoolName: binding.schoolName,
      teacherId: binding.teacherId,
      csuid: binding.csuid,
      workstationDisplayName: input.workstationDisplayName.trim(),
      expiresAt,
    });

    const stored: StoredQrCommissioning = {
      transactionId,
      tenantId: binding.tenantId,
      schoolInstanceId: binding.schoolInstanceId,
      schoolName: binding.schoolName,
      teacherId: binding.teacherId,
      csuid: binding.csuid,
      teacherFullName: binding.fullName,
      employmentAssociationId: binding.employmentAssociationId,
      workstationDisplayName: input.workstationDisplayName.trim(),
      status: 'pending_scan',
      createdBy: actor.actorId,
      createdAt: nowIso,
      expiresAt,
      tokenHmacHash,
      approvalChallenge,
      campusId: input.campusId,
      presenceAssuranceMode: input.presenceAssuranceMode || 'independent_gps_verified',
      pairingValidityDays: input.pairingValidityDays || DEFAULT_PAIRING_VALIDITY_DAYS,
    };

    bucket.qrTransactions.set(transactionId, stored);

    this.asamService.appendAuditInternal(
      actor,
      'QR_COMMISSIONING_CREATED',
      'qr_commissioning',
      transactionId,
      `Created single-use QR tablet commissioning request for ${binding.fullName} (${binding.csuid}) — tablet "${stored.workstationDisplayName}".`,
      {
        teacherId: binding.teacherId,
        csuid: binding.csuid,
        expiresAt,
        presenceAssuranceMode: stored.presenceAssuranceMode,
      },
      nowIso,
    );

    return {
      transaction: this.toPublicQrTransaction(stored),
      qrToken,
      qrPayload,
    };
  }

  private toPublicQrTransaction(stored: StoredQrCommissioning): AsamQrCommissioningTransaction {
    return {
      transactionId: stored.transactionId,
      tenantId: stored.tenantId,
      schoolInstanceId: stored.schoolInstanceId,
      schoolName: stored.schoolName,
      teacherId: stored.teacherId,
      csuid: stored.csuid,
      teacherFullName: stored.teacherFullName,
      employmentAssociationId: stored.employmentAssociationId,
      workstationDisplayName: stored.workstationDisplayName,
      status: stored.status,
      createdBy: stored.createdBy,
      createdAt: stored.createdAt,
      expiresAt: stored.expiresAt,
      approvedAt: stored.approvedAt,
      approvedByMobileDeviceId: stored.approvedByMobileDeviceId,
      completedAt: stored.completedAt,
      registeredTabletDeviceId: stored.registeredTabletDeviceId,
      pairingId: stored.pairingId,
      cancelledAt: stored.cancelledAt,
      cancelledBy: stored.cancelledBy,
      rejectionReason: stored.rejectionReason,
    };
  }

  private getValidatedQrTransaction(
    bucket: SchoolOnboardingBucket,
    transactionId: string,
    qrToken: string,
  ): StoredQrCommissioning {
    const stored = bucket.qrTransactions.get(transactionId);
    if (!stored) {
      throw new AsamDomainError(
        'QR commissioning transaction not found in this school instance.',
        404,
        'QR_TRANSACTION_NOT_FOUND',
      );
    }
    const expectedHash = this.hmacDigest('asam_qr', `${transactionId}:${qrToken}`);
    if (!this.constantTimeEqualHex(stored.tokenHmacHash, expectedHash)) {
      throw new AsamDomainError('QR commissioning token is invalid or tampered.', 401, 'INVALID_QR_TOKEN');
    }
    if (stored.status === 'cancelled') {
      throw new AsamDomainError('QR commissioning transaction was cancelled by school administration.', 409, 'QR_TRANSACTION_CANCELLED');
    }
    if (stored.status === 'teacher_rejected') {
      throw new AsamDomainError('QR commissioning transaction was rejected by the teacher.', 409, 'QR_TRANSACTION_REJECTED');
    }
    if (stored.status === 'completed') {
      throw new AsamDomainError('QR commissioning token has already been used and cannot be replayed.', 409, 'QR_TRANSACTION_REPLAYED');
    }
    if (Date.parse(stored.expiresAt) < this.nowFn().getTime()) {
      stored.status = 'expired';
      throw new AsamDomainError('QR commissioning token has expired. Ask school admin to generate a fresh QR code.', 410, 'QR_TRANSACTION_EXPIRED');
    }
    return stored;
  }

  previewQrCommissioning(
    actor: AsamActorContext,
    input: { transactionId: string; qrToken: string },
  ): {
    transaction: AsamQrCommissioningTransaction;
    approvalChallenge: string;
    canonicalApprovalMessage: string;
  } {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const stored = this.getValidatedQrTransaction(bucket, input.transactionId, input.qrToken);

    if (actor.actorRole === 'teacher' && actor.actorId !== stored.teacherId) {
      throw new AsamDomainError(
        'This workstation commissioning QR code is assigned to a different teacher.',
        403,
        'WRONG_TEACHER_FOR_COMMISSIONING',
      );
    }

    const activeMobile = this.asamService
      .listDevices({ ...actor, actorRole: 'school_admin' }, stored.teacherId)
      .find((d) => d.deviceType === 'personal_mobile_phone' && d.status === 'active');

    return {
      transaction: this.toPublicQrTransaction(stored),
      approvalChallenge: stored.approvalChallenge,
      canonicalApprovalMessage: [
        'approve',
        stored.transactionId,
        input.qrToken,
        stored.csuid,
        stored.tenantId,
        stored.schoolInstanceId,
        activeMobile?.deviceId || '',
      ].join('|'),
    };
  }

  approveQrCommissioning(
    actor: AsamActorContext,
    input: {
      transactionId: string;
      qrToken: string;
      mobileDeviceId: string;
      mobileApprovalSignature: string;
    },
  ): {
    transaction: AsamQrCommissioningTransaction;
    tabletRegistrationChallenge: string;
  } {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const stored = this.getValidatedQrTransaction(bucket, input.transactionId, input.qrToken);

    if (stored.status !== 'pending_scan') {
      throw new AsamDomainError(
        `QR commissioning transaction cannot be approved in status "${stored.status}".`,
        409,
        'QR_TRANSACTION_INVALID_STATE',
      );
    }

    // Enforce exact teacher identity match (wrong teacher cannot approve!)
    if (actor.actorRole !== 'teacher' || actor.actorId !== stored.teacherId) {
      throw new AsamDomainError(
        'Only the assigned authenticated teacher may authorise workstation tablet commissioning from their registered phone.',
        403,
        'UNAUTHORIZED_COMMISSIONING_APPROVAL',
      );
    }

    // Re-check active consented employment
    this.assertActiveConsentedEmployment(bucket.employmentBindings.get(stored.teacherId));

    // Verify registered active mobile device belongs to this teacher & school
    const mobileDevice = this.asamService.getDeviceInternal(bucket.tenantId, bucket.schoolInstanceId, input.mobileDeviceId);
    if (!mobileDevice || mobileDevice.deviceType !== 'personal_mobile_phone') {
      throw new AsamDomainError('Registered personal mobile phone not found.', 403, 'MOBILE_DEVICE_NOT_FOUND');
    }
    if (mobileDevice.status !== 'active') {
      throw new AsamDomainError('Revoked or inactive mobile device cannot approve workstation commissioning.', 403, 'MOBILE_DEVICE_NOT_ACTIVE');
    }
    if (mobileDevice.teacherId !== stored.teacherId) {
      throw new AsamDomainError('Mobile device does not belong to the assigned teacher.', 403, 'MOBILE_DEVICE_TEACHER_MISMATCH');
    }
    if (!mobileDevice.publicKeyPem || mobileDevice.keyAlgorithm !== 'ECDSA_P256') {
      throw new AsamDomainError(
        'Mobile device must be registered with an ECDSA P-256 cryptographic key pair to approve tablet commissioning.',
        403,
        'MOBILE_CRYPTO_IDENTITY_REQUIRED',
      );
    }

    // Cryptographically verify teacher's mobile phone signed the approval
    const canonicalApproval = [
      'approve',
      stored.transactionId,
      input.qrToken,
      stored.csuid,
      stored.tenantId,
      stored.schoolInstanceId,
      mobileDevice.deviceId,
    ].join('|');

    if (!verifyAsymmetricDeviceSignature(canonicalApproval, input.mobileApprovalSignature, mobileDevice.publicKeyPem)) {
      throw new AsamDomainError(
        'Cryptographic approval signature from the teacher’s mobile device failed verification.',
        401,
        'INVALID_MOBILE_APPROVAL_SIGNATURE',
      );
    }

    const nowIso = this.nowFn().toISOString();
    const tabletRegistrationChallenge = crypto.randomBytes(24).toString('hex');
    stored.status = 'teacher_approved';
    stored.approvedAt = nowIso;
    stored.approvedByMobileDeviceId = mobileDevice.deviceId;
    stored.tabletRegistrationChallenge = tabletRegistrationChallenge;

    this.asamService.appendAuditInternal(
      actor,
      'QR_COMMISSIONING_TEACHER_APPROVED',
      'qr_commissioning',
      stored.transactionId,
      `Teacher ${stored.teacherFullName} (${stored.csuid}) cryptographically approved workstation "${stored.workstationDisplayName}" from mobile ${mobileDevice.deviceId}.`,
      { mobileDeviceId: mobileDevice.deviceId, csuid: stored.csuid },
      nowIso,
    );

    return {
      transaction: this.toPublicQrTransaction(stored),
      tabletRegistrationChallenge,
    };
  }

  rejectQrCommissioning(
    actor: AsamActorContext,
    input: { transactionId: string; qrToken: string; reason?: string },
  ): AsamQrCommissioningTransaction {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const stored = this.getValidatedQrTransaction(bucket, input.transactionId, input.qrToken);

    if (actor.actorRole === 'teacher' && actor.actorId !== stored.teacherId) {
      throw new AsamDomainError('You cannot reject another teacher’s commissioning request.', 403, 'WRONG_TEACHER_FOR_COMMISSIONING');
    }

    const nowIso = this.nowFn().toISOString();
    stored.status = 'teacher_rejected';
    stored.rejectionReason = input.reason?.trim() || 'Rejected by teacher on mobile device';

    this.asamService.appendAuditInternal(
      actor,
      'QR_COMMISSIONING_TEACHER_REJECTED',
      'qr_commissioning',
      stored.transactionId,
      `Teacher rejected workstation commissioning request "${stored.workstationDisplayName}": ${stored.rejectionReason}.`,
      { reason: stored.rejectionReason },
      nowIso,
    );

    return this.toPublicQrTransaction(stored);
  }

  cancelQrCommissioning(
    actor: AsamActorContext,
    input: { transactionId: string; reason?: string },
  ): AsamQrCommissioningTransaction {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const stored = bucket.qrTransactions.get(input.transactionId);
    if (!stored) {
      throw new AsamDomainError('QR commissioning transaction not found.', 404, 'QR_TRANSACTION_NOT_FOUND');
    }
    if (stored.status === 'completed') {
      throw new AsamDomainError('Completed commissioning transaction cannot be cancelled; revoke the tablet instead.', 409, 'QR_ALREADY_COMPLETED');
    }

    const nowIso = this.nowFn().toISOString();
    stored.status = 'cancelled';
    stored.cancelledAt = nowIso;
    stored.cancelledBy = actor.actorId;
    stored.rejectionReason = input.reason?.trim() || 'Cancelled by school administrator';

    this.asamService.appendAuditInternal(
      actor,
      'QR_COMMISSIONING_CANCELLED',
      'qr_commissioning',
      stored.transactionId,
      `Administrator cancelled QR commissioning transaction ${stored.transactionId} (${stored.rejectionReason}).`,
      { reason: stored.rejectionReason },
      nowIso,
    );

    return this.toPublicQrTransaction(stored);
  }

  /**
   * Executed by the SCHOOL WORKSTATION TABLET itself after teacher approval.
   * The tablet independently generates its own ECDSA P-256 key pair and submits its public key +
   * proof-of-possession signature. The server explicitly prevents the teacher's mobile phone from
   * impersonating the tablet by rejecting matching keys/fingerprints.
   */
  completeTabletCommissioning(
    actor: AsamActorContext,
    input: {
      transactionId: string;
      qrToken: string;
      platform: AsamDevicePlatform;
      tabletPublicKeyPem: string;
      tabletProofOfPossessionSignature: string;
      osVersion?: string;
      appVersion?: string;
      attestationStatus?: AsamAttestationStatus;
      mdmManaged?: boolean;
      replaceExistingTablet?: boolean;
    },
  ): {
    transaction: AsamQrCommissioningTransaction;
    tabletDevice: AsamRegisteredDevice;
    pairing: AsamTwinDevicePairing;
  } {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const stored = this.getValidatedQrTransaction(bucket, input.transactionId, input.qrToken);

    if (stored.status !== 'teacher_approved' || !stored.approvedByMobileDeviceId || !stored.tabletRegistrationChallenge) {
      throw new AsamDomainError(
        'Workstation tablet commissioning requires prior cryptographic approval from the teacher’s registered mobile phone.',
        409,
        'TEACHER_APPROVAL_REQUIRED',
      );
    }

    // Re-verify active consented employment right before committing pairing
    const binding = this.assertActiveConsentedEmployment(bucket.employmentBindings.get(stored.teacherId));

    // Validate tablet's independently generated ECDSA P-256 public key
    const keyValidation = validateEcdsaP256PublicKeyPem(input.tabletPublicKeyPem);
    if (!keyValidation.valid || !keyValidation.normalizedPem || !keyValidation.fingerprint) {
      throw new AsamDomainError(
        keyValidation.reason || 'Valid ECDSA P-256 SPKI public key generated on the workstation tablet is required.',
        400,
        'INVALID_TABLET_PUBLIC_KEY',
      );
    }

    // ANTI-IMPERSONATION CHECK: The teacher's mobile phone MUST NOT be able to impersonate the workstation tablet!
    const mobileDevice = this.asamService.getDeviceInternal(
      bucket.tenantId,
      bucket.schoolInstanceId,
      stored.approvedByMobileDeviceId,
    );
    if (!mobileDevice || mobileDevice.status !== 'active') {
      throw new AsamDomainError(
        'The approving personal mobile device is no longer active. Commissioning aborted.',
        403,
        'APPROVING_MOBILE_INACTIVE',
      );
    }
    if (mobileDevice.credentialFingerprint === keyValidation.fingerprint) {
      throw new AsamDomainError(
        'Security violation: workstation tablet cannot reuse the teacher’s mobile phone cryptographic identity. The tablet must generate its own independent key pair.',
        403,
        'PHONE_CANNOT_IMPERSONATE_TABLET',
      );
    }

    // Verify tablet's proof-of-possession signature over server-issued tabletRegistrationChallenge
    const canonicalTabletPop = [
      'commission_tablet',
      stored.transactionId,
      stored.tabletRegistrationChallenge,
      stored.tenantId,
      stored.schoolInstanceId,
      stored.teacherId,
    ].join('|');

    if (!verifyAsymmetricDeviceSignature(canonicalTabletPop, input.tabletProofOfPossessionSignature, keyValidation.normalizedPem)) {
      throw new AsamDomainError(
        'Workstation tablet proof-of-possession cryptographic signature verification failed.',
        401,
        'INVALID_TABLET_POP_SIGNATURE',
      );
    }

    const now = this.nowFn();
    const nowIso = now.toISOString();
    const adminSystemActor: AsamActorContext = {
      tenantId: stored.tenantId,
      schoolInstanceId: stored.schoolInstanceId,
      actorId: stored.createdBy,
      actorName: actor.actorName || 'ASAM Commissioning System',
      actorRole: 'school_admin',
      productOrigin: 'school_admin_suite',
    };

    // Handle existing active tablet or active pairing cleanly
    const existingActiveTablet = this.asamService
      .listDevices(adminSystemActor, stored.teacherId)
      .find((d) => d.deviceType === 'school_workstation_tablet' && d.status === 'active');

    if (existingActiveTablet) {
      if (!input.replaceExistingTablet) {
        throw new AsamDomainError(
          `Teacher ${stored.teacherId} already has an active workstation tablet (${existingActiveTablet.deviceId}). Set replaceExistingTablet=true or revoke the previous tablet first.`,
          409,
          'DUPLICATE_ACTIVE_WORKSTATION_TABLET',
        );
      }
      this.asamService.revokeDevice(adminSystemActor, {
        deviceId: existingActiveTablet.deviceId,
        reason: `Replaced via QR commissioning transaction ${stored.transactionId}`,
      });
    }

    const { device: tabletDevice } = this.asamService.registerDevice(adminSystemActor, {
      teacherId: stored.teacherId,
      csuid: binding.csuid,
      employmentAssociationId: binding.employmentAssociationId,
      deviceType: 'school_workstation_tablet',
      platform: input.platform,
      displayName: stored.workstationDisplayName,
      hardwareIdentifier: `tablet-key-${keyValidation.fingerprint.slice(0, 24)}`,
      mdmManaged: input.mdmManaged ?? true,
      attestationLevel: input.attestationStatus === 'hardware_keystore_attested' ? 'hardware_backed' : 'os_managed',
      keyAlgorithm: 'ECDSA_P256',
      publicKeyPem: keyValidation.normalizedPem,
      credentialFingerprint: keyValidation.fingerprint,
      osVersion: input.osVersion,
      appVersion: input.appVersion,
      attestationStatus: input.attestationStatus || 'key_pair_verified',
      presenceAssuranceMode: stored.presenceAssuranceMode,
    });

    const pairingExpiresAt = new Date(now.getTime() + stored.pairingValidityDays * 86_400_000).toISOString();
    const pairing = this.asamService.pairTeacherDevices(adminSystemActor, {
      teacherId: stored.teacherId,
      schoolWorkstationDeviceId: tabletDevice.deviceId,
      personalMobileDeviceId: mobileDevice.deviceId,
      csuid: binding.csuid,
      employmentAssociationId: binding.employmentAssociationId,
      commissioningTransactionId: stored.transactionId,
      teacherAuthorisedAt: stored.approvedAt,
      expiresAt: pairingExpiresAt,
      allowCommissioningSystem: true,
    });

    // Consume QR transaction permanently
    stored.status = 'completed';
    stored.completedAt = nowIso;
    stored.registeredTabletDeviceId = tabletDevice.deviceId;
    stored.pairingId = pairing.pairingId;
    stored.tabletRegistrationChallenge = undefined;

    this.asamService.appendAuditInternal(
      adminSystemActor,
      'QR_COMMISSIONING_COMPLETED',
      'qr_commissioning',
      stored.transactionId,
      `Completed QR commissioning for ${binding.fullName} (${binding.csuid}): tablet ${tabletDevice.deviceId} paired with mobile ${mobileDevice.deviceId} (pairing ${pairing.pairingId}).`,
      {
        tabletDeviceId: tabletDevice.deviceId,
        mobileDeviceId: mobileDevice.deviceId,
        pairingId: pairing.pairingId,
        presenceAssuranceMode: stored.presenceAssuranceMode,
        pairingExpiresAt,
      },
      nowIso,
    );

    return {
      transaction: this.toPublicQrTransaction(stored),
      tabletDevice,
      pairing,
    };
  }

  listQrCommissioningTransactions(
    actor: AsamActorContext,
    teacherId?: string,
  ): AsamQrCommissioningTransaction[] {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const nowMs = this.nowFn().getTime();
    const results: AsamQrCommissioningTransaction[] = [];

    for (const tx of bucket.qrTransactions.values()) {
      if ((tx.status === 'pending_scan' || tx.status === 'teacher_approved') && Date.parse(tx.expiresAt) < nowMs) {
        tx.status = 'expired';
      }
      if (!ADMIN_ROLES.has(actor.actorRole) && tx.teacherId !== actor.actorId) continue;
      if (teacherId && tx.teacherId !== teacherId) continue;
      results.push(this.toPublicQrTransaction(tx));
    }

    return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getQrCommissioningTransaction(
    actor: AsamActorContext,
    transactionId: string,
  ): { transaction: AsamQrCommissioningTransaction; tabletRegistrationChallenge?: string } {
    this.assertAuthorizedOrigin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const stored = bucket.qrTransactions.get(transactionId);
    if (!stored) {
      throw new AsamDomainError('QR commissioning transaction not found.', 404, 'QR_TRANSACTION_NOT_FOUND');
    }
    if (!ADMIN_ROLES.has(actor.actorRole) && actor.actorId !== stored.teacherId) {
      throw new AsamDomainError('Not authorized to inspect this commissioning transaction.', 403, 'STAFF_SCOPE_VIOLATION');
    }
    if ((stored.status === 'pending_scan' || stored.status === 'teacher_approved') && Date.parse(stored.expiresAt) < this.nowFn().getTime()) {
      stored.status = 'expired';
    }
    return {
      transaction: this.toPublicQrTransaction(stored),
      // Expose tabletRegistrationChallenge only once teacher has approved so the waiting tablet kiosk can complete
      tabletRegistrationChallenge:
        stored.status === 'teacher_approved' && ADMIN_ROLES.has(actor.actorRole)
          ? stored.tabletRegistrationChallenge
          : undefined,
    };
  }

  // ==========================================================================
  // 6. TEACHER & SCHOOL ADMIN ONBOARDING VISIBILITY
  // ==========================================================================

  getTeacherOnboardingStatus(actor: AsamActorContext, teacherId?: string): AsamTeacherOnboardingStatus {
    this.assertAuthorizedOrigin(actor);
    const targetTeacherId = teacherId || actor.actorId;
    if (!ADMIN_ROLES.has(actor.actorRole) && actor.actorId !== targetTeacherId) {
      throw new AsamDomainError('Cannot inspect another teacher’s onboarding status.', 403, 'STAFF_SCOPE_VIOLATION');
    }

    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const binding = bucket.employmentBindings.get(targetTeacherId);
    const phoneVerification = bucket.phoneVerifiedTeachers.get(targetTeacherId);
    const consent = bucket.locationConsents.get(targetTeacherId);

    const adminProxy: AsamActorContext = { ...actor, actorRole: 'school_admin' };
    const devices = this.asamService.listDevices(adminProxy, targetTeacherId);
    const activeMobile = devices.find((d) => d.deviceType === 'personal_mobile_phone' && d.status === 'active');
    const activeTablet = devices.find((d) => d.deviceType === 'school_workstation_tablet' && d.status === 'active');
    const activePairing = this.asamService
      .listPairings(adminProxy, targetTeacherId)
      .find((p) => p.status === 'active');

    const nowMs = this.nowFn().getTime();
    const pendingQr = Array.from(bucket.qrTransactions.values()).find((tx) => {
      if (tx.teacherId !== targetTeacherId) return false;
      if ((tx.status === 'pending_scan' || tx.status === 'teacher_approved') && Date.parse(tx.expiresAt) < nowMs) {
        tx.status = 'expired';
      }
      return tx.status === 'pending_scan' || tx.status === 'teacher_approved';
    });

    const missingPrerequisites: string[] = [];
    const employmentActive =
      Boolean(binding) && binding!.status === 'active' && binding!.teacherConsentRecorded && binding!.schoolEmploymentVerified;
    if (!employmentActive) missingPrerequisites.push('active_consented_employment');
    if (!phoneVerification) missingPrerequisites.push('phone_otp_verification');
    if (!activeMobile) missingPrerequisites.push('mobile_device_registration');
    if (!consent?.consentGranted) missingPrerequisites.push('geolocation_consent');
    if (consent?.foregroundPermissionStatus !== 'granted' || !consent?.locationServicesEnabled) {
      missingPrerequisites.push('location_permission_and_gps');
    }
    if (!activeTablet || !activePairing) missingPrerequisites.push('workstation_tablet_qr_pairing');

    return {
      teacherId: targetTeacherId,
      csuid: binding?.csuid,
      fullName: binding?.fullName,
      phoneMasked: binding?.phoneE164 ? maskPhoneNumber(binding.phoneE164) : undefined,
      phoneVerified: Boolean(phoneVerification),
      phoneVerifiedAt: phoneVerification?.verifiedAt,
      employmentAssociationId: binding?.employmentAssociationId,
      employmentStatus: binding
        ? binding.status === 'active' && binding.teacherConsentRecorded && binding.schoolEmploymentVerified
          ? 'active'
          : binding.status
        : 'missing',
      activeMobileDevice: activeMobile,
      activeWorkstationTablet: activeTablet,
      activePairing,
      locationConsent: consent ? { ...consent } : undefined,
      pendingQrTransaction: pendingQr ? this.toPublicQrTransaction(pendingQr) : undefined,
      attendanceMonitoringReady: missingPrerequisites.length === 0,
      missingPrerequisites,
    };
  }

  listSchoolOnboardingStatuses(actor: AsamActorContext): AsamTeacherOnboardingStatus[] {
    this.assertAdmin(actor);
    const bucket = this.getOrCreateBucket(actor.tenantId, actor.schoolInstanceId);
    const teacherIds = new Set<string>(bucket.employmentBindings.keys());
    for (const s of this.asamService.listStaffProfiles(actor)) {
      teacherIds.add(s.teacherId);
    }
    return Array.from(teacherIds).map((tid) => this.getTeacherOnboardingStatus(actor, tid));
  }

  // ==========================================================================
  // 7. STATE EXPORT / IMPORT FOR DURABLE POSTGRESQL PERSISTENCE
  // ==========================================================================

  exportOnboardingState(tenantId: string, schoolInstanceId: string): AsamSerializedOnboardingState {
    const bucket = this.getOrCreateBucket(tenantId, schoolInstanceId);
    return {
      tenantId: bucket.tenantId,
      schoolInstanceId: bucket.schoolInstanceId,
      employmentBindings: Array.from(bucket.employmentBindings.values()).map((v) => structuredClone(v)),
      otpChallenges: Array.from(bucket.otpChallenges.values()).map((v) => structuredClone(v)),
      onboardingGrants: Array.from(bucket.onboardingGrants.values()).map((v) => structuredClone(v)),
      phoneVerifiedTeachers: Object.fromEntries(bucket.phoneVerifiedTeachers.entries()),
      locationConsents: Array.from(bucket.locationConsents.values()).map((v) => structuredClone(v)),
      qrTransactions: Array.from(bucket.qrTransactions.values()).map((v) => structuredClone(v)),
    };
  }

  importOnboardingState(state: AsamSerializedOnboardingState): void {
    const bucket: SchoolOnboardingBucket = {
      tenantId: state.tenantId,
      schoolInstanceId: state.schoolInstanceId,
      employmentBindings: new Map((state.employmentBindings || []).map((b) => [b.teacherId, structuredClone(b)])),
      otpChallenges: new Map((state.otpChallenges || []).map((c) => [c.challengeId, structuredClone(c)])),
      otpRateWindow: new Map(),
      onboardingGrants: new Map((state.onboardingGrants || []).map((g) => [g.onboardingToken, structuredClone(g)])),
      phoneVerifiedTeachers: new Map(Object.entries(state.phoneVerifiedTeachers || {})),
      locationConsents: new Map((state.locationConsents || []).map((l) => [l.teacherId, structuredClone(l)])),
      qrTransactions: new Map((state.qrTransactions || []).map((q) => [q.transactionId, structuredClone(q)])),
    };
    this.buckets.set(this.bucketKey(state.tenantId, state.schoolInstanceId), bucket);
  }
}
