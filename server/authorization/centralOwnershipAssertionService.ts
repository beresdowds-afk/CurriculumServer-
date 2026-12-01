import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  CentralIamConnectivityDecision,
  CentralOwnershipAssertionPayload,
  LocalOwnershipMirrorRecord,
  OwnershipAssertionOperation,
  OwnershipAuthorisationStatus,
  OwnershipEntityType,
  OwnershipVerificationStatus,
  SignedCentralOwnershipAssertion
} from '../../packages/shared-types/src/centralOwnership';

export const CENTRAL_OWNERSHIP_ASSERTION_PREFIX = 'cs_own_v1.';
export const CENTRAL_OWNERSHIP_ISSUER = 'CurriculumServer-CentralIAM' as const;
export const DEFAULT_OWNERSHIP_ASSERTION_TTL_SECONDS = 300;
export const MAX_OWNERSHIP_ASSERTION_TTL_SECONDS = 900;
export const DEFAULT_OFFLINE_GRACE_SECONDS = 900;

function resolveAssertionSigningKey(): Buffer {
  const secret = process.env.CONTROL_PLANE_SECRET || '';
  if (
    secret.length < 32 ||
    secret === 'default_insecure_secret' ||
    secret === 'dev_insecure_fallback_secret_curriculum_server_2026_secure'
  ) {
    throw new Error('CENTRAL_IAM_SIGNING_NOT_CONFIGURED');
  }
  return createHash('sha256')
    .update(`central-iam-ownership-assertion-v1:${secret}`)
    .digest();
}

export function buildOwnershipAssertionAudience(schoolInstanceId: string): string {
  return `curriculum-flow-instance:${schoolInstanceId}`;
}

export function signCentralOwnershipAssertion(
  input: {
    schoolInstanceId: string;
    tenantId: string;
    applicationInstanceId: string;
    ownershipRecordId: string;
    ownershipRecordVersion: number;
    verifiedOwnerSubject: string;
    ownershipEntityId: string;
    ownershipEntityName: string;
    ownershipType: OwnershipEntityType;
    ownershipRelationship: string;
    authorisedRepresentative?: CentralOwnershipAssertionPayload['authorisedRepresentative'];
    verificationStatus: OwnershipVerificationStatus;
    authorisationStatus: OwnershipAuthorisationStatus;
    verificationTransactionId: string;
    intendedOperation: OwnershipAssertionOperation;
    ttlSeconds?: number;
    nowMs?: number;
    assertionId?: string;
  }
): { signed: SignedCentralOwnershipAssertion; payloadSha256: string } {
  const ttl = input.ttlSeconds ?? DEFAULT_OWNERSHIP_ASSERTION_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 30 || ttl > MAX_OWNERSHIP_ASSERTION_TTL_SECONDS) {
    throw new Error('INVALID_OWNERSHIP_ASSERTION_TTL');
  }
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const payload: CentralOwnershipAssertionPayload = {
    tokenKind: 'central_ownership_assertion',
    assertionId: input.assertionId || randomUUID(),
    issuer: CENTRAL_OWNERSHIP_ISSUER,
    audience: buildOwnershipAssertionAudience(input.schoolInstanceId),
    schoolInstanceId: input.schoolInstanceId,
    tenantId: input.tenantId,
    applicationInstanceId: input.applicationInstanceId,
    ownershipRecordId: input.ownershipRecordId,
    ownershipRecordVersion: input.ownershipRecordVersion,
    verifiedOwnerSubject: input.verifiedOwnerSubject,
    ownershipEntityId: input.ownershipEntityId,
    ownershipEntityName: input.ownershipEntityName,
    ownershipType: input.ownershipType,
    ownershipRelationship: input.ownershipRelationship,
    authorisedRepresentative: input.authorisedRepresentative ?? null,
    verificationStatus: input.verificationStatus,
    authorisationStatus: input.authorisationStatus,
    verificationTransactionId: input.verificationTransactionId,
    intendedOperation: input.intendedOperation,
    requiresLocalAuthentication: true,
    notASchoolSessionToken: true,
    issuedAt: nowSec,
    expiresAt: nowSec + ttl
  };

  const canonical = JSON.stringify(payload);
  const encoded = Buffer.from(canonical, 'utf8').toString('base64url');
  const sig = createHmac('sha256', resolveAssertionSigningKey()).update(encoded).digest('hex');
  const payloadSha256 = createHash('sha256').update(canonical, 'utf8').digest('hex');

  return {
    signed: {
      assertionToken: `${CENTRAL_OWNERSHIP_ASSERTION_PREFIX}${encoded}.${sig}`,
      payload
    },
    payloadSha256
  };
}

export function verifyCentralOwnershipAssertionToken(
  token: string,
  expected: {
    tenantId: string;
    schoolInstanceId: string;
    applicationInstanceId?: string;
    intendedOperation?: OwnershipAssertionOperation;
    nowMs?: number;
  }
): { valid: true; payload: CentralOwnershipAssertionPayload; payloadSha256: string } | { valid: false; code: string; error: string } {
  if (typeof token !== 'string' || !token.startsWith(CENTRAL_OWNERSHIP_ASSERTION_PREFIX)) {
    return { valid: false, code: 'MALFORMED_OWNERSHIP_ASSERTION', error: 'Invalid Central IAM ownership assertion format.' };
  }
  const body = token.slice(CENTRAL_OWNERSHIP_ASSERTION_PREFIX.length);
  const [encoded, suppliedSig, extra] = body.split('.');
  if (!encoded || !suppliedSig || extra !== undefined || !/^[a-f0-9]{64}$/i.test(suppliedSig)) {
    return { valid: false, code: 'MALFORMED_OWNERSHIP_ASSERTION', error: 'Malformed signed ownership assertion.' };
  }

  let expectedSig: Buffer;
  try {
    expectedSig = Buffer.from(
      createHmac('sha256', resolveAssertionSigningKey()).update(encoded).digest('hex'),
      'hex'
    );
  } catch {
    return { valid: false, code: 'CENTRAL_IAM_SIGNING_UNAVAILABLE', error: 'Central IAM signature verification is unavailable.' };
  }

  const suppliedBuf = Buffer.from(suppliedSig, 'hex');
  if (suppliedBuf.length !== expectedSig.length || !timingSafeEqual(suppliedBuf, expectedSig)) {
    return { valid: false, code: 'INVALID_ASSERTION_SIGNATURE', error: 'Ownership assertion signature verification failed.' };
  }

  let payload: CentralOwnershipAssertionPayload;
  let canonical: string;
  try {
    canonical = Buffer.from(encoded, 'base64url').toString('utf8');
    payload = JSON.parse(canonical) as CentralOwnershipAssertionPayload;
  } catch {
    return { valid: false, code: 'MALFORMED_OWNERSHIP_ASSERTION', error: 'Ownership assertion payload could not be decoded.' };
  }

  if (
    payload.tokenKind !== 'central_ownership_assertion' ||
    payload.issuer !== CENTRAL_OWNERSHIP_ISSUER ||
    payload.notASchoolSessionToken !== true ||
    payload.requiresLocalAuthentication !== true
  ) {
    return { valid: false, code: 'INVALID_ASSERTION_CLAIMS', error: 'Assertion does not carry valid Central IAM ownership claims.' };
  }

  const nowSec = Math.floor((expected.nowMs ?? Date.now()) / 1000);
  if (!Number.isInteger(payload.issuedAt) || !Number.isInteger(payload.expiresAt)) {
    return { valid: false, code: 'INVALID_ASSERTION_TIMESTAMPS', error: 'Assertion timestamps are invalid.' };
  }
  if (payload.expiresAt <= nowSec || payload.issuedAt > nowSec + 30) {
    return { valid: false, code: 'ASSERTION_EXPIRED', error: 'Central IAM ownership assertion has expired.' };
  }
  if (payload.expiresAt - payload.issuedAt > MAX_OWNERSHIP_ASSERTION_TTL_SECONDS) {
    return { valid: false, code: 'ASSERTION_TTL_EXCEEDED', error: 'Ownership assertion lifetime exceeds short-lived maximum.' };
  }
  if (payload.tenantId !== expected.tenantId) {
    return { valid: false, code: 'ASSERTION_TENANT_MISMATCH', error: 'Ownership assertion is bound to a different school tenant.' };
  }
  if (payload.schoolInstanceId !== expected.schoolInstanceId) {
    return { valid: false, code: 'ASSERTION_INSTANCE_MISMATCH', error: 'Ownership assertion is bound to a different school instance.' };
  }
  if (expected.applicationInstanceId && payload.applicationInstanceId !== expected.applicationInstanceId) {
    return { valid: false, code: 'ASSERTION_APPLICATION_INSTANCE_MISMATCH', error: 'Ownership assertion is bound to a different Curriculum Flow instance.' };
  }
  if (payload.audience !== buildOwnershipAssertionAudience(expected.schoolInstanceId)) {
    return { valid: false, code: 'ASSERTION_AUDIENCE_MISMATCH', error: 'Ownership assertion audience does not match target school instance.' };
  }
  if (expected.intendedOperation && payload.intendedOperation !== expected.intendedOperation) {
    return { valid: false, code: 'ASSERTION_OPERATION_MISMATCH', error: 'Ownership assertion is not authorised for this operation.' };
  }
  if (payload.verificationStatus !== 'verified' || payload.authorisationStatus !== 'authorised') {
    return { valid: false, code: 'OWNERSHIP_NOT_AUTHORISED', error: 'Ownership assertion does not represent a verified and authorised ownership record.' };
  }

  const payloadSha256 = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return { valid: true, payload, payloadSha256 };
}

/**
 * Risk-based Central IAM connectivity & local reconciliation policy:
 * - New ownership activations, proprietor registrations, or ownership transfers
 *   ALWAYS FAIL CLOSED when Central IAM cannot be contacted.
 * - Known suspended, revoked, or disputed ownership states are enforced immediately.
 * - Existing non-ownership sessions may operate within a bounded offline grace window
 *   (default 15 minutes from last successful central reconciliation) ONLY if the last
 *   reconciled state was verified + authorised + active_operational.
 */
export function evaluateCentralConnectivityPolicy(input: {
  centralReachable: boolean;
  operationKind: 'ownership_mutation_or_activation' | 'existing_local_session';
  mirror: LocalOwnershipMirrorRecord | null;
  nowMs?: number;
  maxOfflineGraceSeconds?: number;
}): CentralIamConnectivityDecision {
  const nowMs = input.nowMs ?? Date.now();
  const maxGraceSec = input.maxOfflineGraceSeconds ?? DEFAULT_OFFLINE_GRACE_SECONDS;

  if (!input.mirror) {
    return {
      allowed: false,
      mode: 'fail_closed_denied',
      code: 'MIRROR_UNVERIFIED',
      message: 'School instance has no verified Central IAM ownership mirror.'
    };
  }

  const revokedOrRestricted =
    input.mirror.verificationStatus !== 'verified' ||
    input.mirror.authorisationStatus !== 'authorised' ||
    input.mirror.activationState === 'suspended_ownership_revoked' ||
    input.mirror.activationState === 'restricted_ownership_review';

  if (revokedOrRestricted) {
    return {
      allowed: false,
      mode: 'fail_closed_denied',
      code: 'OWNERSHIP_REVOKED_OR_SUSPENDED',
      message: `School ownership is ${input.mirror.verificationStatus}/${input.mirror.authorisationStatus}; access restricted per Central IAM policy.`
    };
  }

  if (input.centralReachable) {
    return {
      allowed: true,
      mode: 'central_verified',
      code: 'ALLOWED',
      message: 'Central IAM ownership status verified.'
    };
  }

  if (input.operationKind === 'ownership_mutation_or_activation') {
    return {
      allowed: false,
      mode: 'fail_closed_denied',
      code: 'CENTRAL_IAM_UNAVAILABLE_OWNERSHIP_MUTATION_BLOCKED',
      message: 'Central IAM is unreachable; new ownership activations, proprietor registrations, and transfers fail closed.'
    };
  }

  const reconciledMs = Date.parse(input.mirror.reconciledAt);
  const elapsedSec = Number.isFinite(reconciledMs) ? Math.max(0, Math.floor((nowMs - reconciledMs) / 1000)) : Infinity;
  if (elapsedSec <= maxGraceSec && input.mirror.activationState === 'active_operational') {
    return {
      allowed: true,
      mode: 'bounded_offline_grace',
      code: 'ALLOWED',
      message: 'Central IAM temporarily unreachable; existing operational session permitted within bounded offline grace window.',
      graceRemainingSeconds: maxGraceSec - elapsedSec
    };
  }

  return {
    allowed: false,
    mode: 'fail_closed_denied',
    code: 'OFFLINE_GRACE_EXPIRED',
    message: 'Bounded Central IAM offline grace window has expired; central re-verification is required.'
  };
}
