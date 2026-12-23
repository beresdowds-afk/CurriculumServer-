/**
 * Curriculum Server — Authenticated Production-Readiness & Execution Evidence Contract.
 *
 * Enforces fail-closed cryptographic verification, issuer trust, target/resource/gate
 * binding, freshness, revocation, replay prevention, and authoritative ledger correlation
 * for every production-readiness gate and repository execution record.
 *
 * Security Invariants:
 *  1. Caller-supplied strings or booleans NEVER establish live or executed verification.
 *  2. Zero static private signing keys exist in this repository. Verification keys
 *     (public keys or explicitly configured HMAC verification secrets) MUST be supplied
 *     through an explicit TrustedEvidenceIssuerRegistry.
 *  3. Evidence progresses strictly through 5 distinct stages:
 *       SUBMITTED -> RETRIEVED_FROM_TRUSTED_SOURCE -> CRYPTOGRAPHICALLY_AUTHENTICATED
 *       -> GATE_AUTHORIZED -> ACCEPTED
 *  4. Permission-denied or unavailable evidence sources fail closed as BLOCKED or UNVERIFIED
 *     and NEVER promote a gate to PASS_LIVE_VERIFIED or EXECUTION_VERIFIED.
 */

import crypto from 'node:crypto';

export const CANONICAL_GCP_PROJECT_ID = 'curious-subject-477114-e4';
export const CANONICAL_GCP_PROJECT_NUMBER = '797788066041';
export const CANONICAL_GCP_REGION = 'europe-west1';
export const CANONICAL_REPOSITORY_SLUG = 'beresdowds-afk/CurriculumServer-';

export type EvidenceClassification =
  | 'DECLARED'
  | 'STRUCTURALLY_VALIDATED'
  | 'EXECUTED'
  | 'EXECUTION_VERIFIED'
  | 'LIVE_VERIFIED'
  | 'BLOCKED'
  | 'UNVERIFIED'
  | 'FAILED'
  | 'NOT_APPLICABLE';

export type EvidenceVerificationStage =
  | 'SUBMITTED'
  | 'RETRIEVED_FROM_TRUSTED_SOURCE'
  | 'CRYPTOGRAPHICALLY_AUTHENTICATED'
  | 'GATE_AUTHORIZED'
  | 'ACCEPTED';

export type EvidenceSignatureAlgorithm = 'ed25519' | 'rsa-sha256' | 'hmac-sha256';

export type TrustedEvidenceIssuerType =
  | 'CLOUD_BUILD'
  | 'CS_IIME'
  | 'PIAM'
  | 'GCP_LIVE_VERIFIER'
  | 'SCME_VERIFIER'
  | 'PRIVATE_CONNECTIVITY_VERIFIER';

export interface EvidenceSignature {
  algorithm: EvidenceSignatureAlgorithm;
  keyId: string;
  /** Base64-encoded signature (Ed25519 / RSA-SHA256) or hex/base64 HMAC-SHA256 digest */
  value: string;
}

export interface EvidenceAuthorizationContext {
  authorizationRef: string;
  authority: string;
  executionMode: 'LIVE_VERIFICATION' | 'READ_ONLY_INSPECTION' | 'COMMISSIONING_VERIFICATION';
  scope: string;
  authorizedBy?: string;
}

export interface EvidenceSourceDescriptor {
  sourceType:
    | 'TRUSTED_EVIDENCE_STORE'
    | 'CLOUD_BUILD_LOG'
    | 'GCP_READ_ONLY_API'
    | 'PIAM_AUTHORIZATION_RECORD'
    | 'DURABLE_EXECUTION_LEDGER';
  sourceUri: string;
  retrievedAt: string;
}

export interface AuthenticatedReadinessEvidence {
  schemaVersion: '1.0';
  evidenceId: string;
  issuer: TrustedEvidenceIssuerType | string;
  authenticatedIssuerId: string;
  authorizedVerifierId: string;
  gcpProjectId: string;
  gcpProjectNumber: string;
  region?: string;
  resourceIdentity: string;
  resourceType: string;
  gateId: string;
  collectedAt: string;
  validFrom: string;
  expiresAt: string;
  authorizationContext: EvidenceAuthorizationContext;
  executionId: string;
  evidenceSource: EvidenceSourceDescriptor;
  payload: Record<string, unknown>;
  payloadSha256: string;
  verificationStatus: 'VERIFIED' | 'FAILED' | 'UNVERIFIED' | 'BLOCKED';
  revocationStatus: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED';
  ledgerCorrelationRef: string;
  signature: EvidenceSignature;
}

export interface TrustedIssuerKeyEntry {
  keyId: string;
  issuer: TrustedEvidenceIssuerType | string;
  authenticatedIssuerId: string;
  algorithm: EvidenceSignatureAlgorithm;
  /** PEM-encoded public key for ed25519/rsa-sha256, or explicit verification secret for hmac-sha256 */
  verificationKey: string | crypto.KeyObject;
  allowedGatePrefixes?: string[];
  allowedVerifierIds?: string[];
  active: boolean;
}

export interface TrustedEvidenceIssuerRegistry {
  getKey(keyId: string): TrustedIssuerKeyEntry | null;
}

export class StaticTrustedEvidenceIssuerRegistry implements TrustedEvidenceIssuerRegistry {
  private readonly keys = new Map<string, TrustedIssuerKeyEntry>();

  constructor(entries: TrustedIssuerKeyEntry[] = []) {
    for (const entry of entries) {
      this.keys.set(entry.keyId, entry);
    }
  }

  getKey(keyId: string): TrustedIssuerKeyEntry | null {
    return this.keys.get(keyId) ?? null;
  }
}

export type TrustedSourceRetrievalResult =
  | { status: 'FOUND'; record: AuthenticatedReadinessEvidence }
  | { status: 'NOT_FOUND'; reason?: string }
  | { status: 'PERMISSION_DENIED'; reason: string }
  | { status: 'UNAVAILABLE'; reason: string };

export interface TrustedEvidenceSource {
  retrieveByEvidenceId(evidenceId: string): TrustedSourceRetrievalResult;
}

export type LedgerCorrelationResult =
  | { status: 'CORRELATED'; ledgerRecordId: string; executionId: string; gateId: string }
  | { status: 'MISSING'; reason: string }
  | { status: 'MISMATCH'; reason: string }
  | { status: 'PERMISSION_DENIED'; reason: string }
  | { status: 'UNAVAILABLE'; reason: string };

export interface EvidenceLedgerCorrelator {
  verifyCorrelation(record: AuthenticatedReadinessEvidence): LedgerCorrelationResult;
}

export type RevocationCheckResult =
  | { status: 'ACTIVE' }
  | { status: 'REVOKED'; reason: string }
  | { status: 'PERMISSION_DENIED'; reason: string }
  | { status: 'UNAVAILABLE'; reason: string };

export interface EvidenceRevocationChecker {
  checkRevocation(evidenceId: string): RevocationCheckResult;
}

export interface EvidenceReplayGuard {
  hasBeenConsumed(evidenceId: string, bindingFingerprint: string): boolean;
  markConsumed(evidenceId: string, bindingFingerprint: string): void;
}

export class InMemoryEvidenceReplayGuard implements EvidenceReplayGuard {
  private readonly seenIds = new Set<string>();
  private readonly seenBindings = new Set<string>();

  hasBeenConsumed(evidenceId: string, bindingFingerprint: string): boolean {
    return this.seenIds.has(evidenceId) || this.seenBindings.has(bindingFingerprint);
  }

  markConsumed(evidenceId: string, bindingFingerprint: string): void {
    this.seenIds.add(evidenceId);
    this.seenBindings.add(bindingFingerprint);
  }
}

export interface ExpectedGateBinding {
  gateId: string;
  gcpProjectId?: string;
  gcpProjectNumber?: string;
  expectedResourceTypes?: string[];
  expectedResourceIdentity?: string | RegExp;
  expectedExecutionId?: string;
  allowedIssuers?: string[];
  allowedVerifierIds?: string[];
  requiredAuthorizationAuthorities?: string[];
  maxEvidenceAgeMs?: number;
}

export interface EvidenceStageTrace {
  stage: EvidenceVerificationStage;
  status: 'PASSED' | 'FAILED' | 'BLOCKED' | 'UNVERIFIED' | 'NOT_REACHED';
  detail: string;
}

export interface EvidenceVerificationDecision {
  accepted: boolean;
  classification: EvidenceClassification;
  failureCategory:
    | 'NONE'
    | 'INVALID_INPUT'
    | 'SOURCE_NOT_FOUND'
    | 'PERMISSION_DENIED'
    | 'PROVIDER_UNAVAILABLE'
    | 'SIGNATURE_INVALID'
    | 'PAYLOAD_TAMPERED'
    | 'UNTRUSTED_ISSUER'
    | 'UNAUTHORIZED_VERIFIER'
    | 'TARGET_BINDING_MISMATCH'
    | 'GATE_BINDING_MISMATCH'
    | 'EXECUTION_BINDING_MISMATCH'
    | 'AUTHORIZATION_CONTEXT_INVALID'
    | 'EXPIRED_OR_NOT_YET_VALID'
    | 'REVOKED'
    | 'REPLAY_DETECTED'
    | 'LEDGER_CORRELATION_FAILED'
    | 'VERIFICATION_STATUS_NOT_VERIFIED';
  failureReason: string | null;
  stages: EvidenceStageTrace[];
  verifiedEvidenceId: string | null;
  verifiedExecutionId: string | null;
  verifiedLedgerRecordId: string | null;
}

export interface VerifyAuthenticatedEvidenceOptions {
  /** Evidence submitted directly by caller OR just an evidenceId to retrieve from trusted source */
  submittedEvidence?: unknown;
  evidenceId?: string;
  binding: ExpectedGateBinding;
  issuerRegistry?: TrustedEvidenceIssuerRegistry;
  trustedSource?: TrustedEvidenceSource;
  ledgerCorrelator?: EvidenceLedgerCorrelator;
  revocationChecker?: EvidenceRevocationChecker;
  replayGuard?: EvidenceReplayGuard;
  now?: Date;
}

// =============================================================================
// CANONICAL SERIALIZATION & CRYPTOGRAPHIC VERIFICATION HELPERS
// =============================================================================

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(record[key])}`).join(',')}}`;
}

export function computeSha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function computeEvidencePayloadHash(payload: Record<string, unknown>): string {
  return computeSha256Hex(canonicalizeJson(payload));
}

export function buildEvidenceSigningEnvelope(
  evidence: Omit<AuthenticatedReadinessEvidence, 'signature'>
): string {
  return canonicalizeJson({
    schemaVersion: evidence.schemaVersion,
    evidenceId: evidence.evidenceId,
    issuer: evidence.issuer,
    authenticatedIssuerId: evidence.authenticatedIssuerId,
    authorizedVerifierId: evidence.authorizedVerifierId,
    gcpProjectId: evidence.gcpProjectId,
    gcpProjectNumber: evidence.gcpProjectNumber,
    region: evidence.region ?? null,
    resourceIdentity: evidence.resourceIdentity,
    resourceType: evidence.resourceType,
    gateId: evidence.gateId,
    collectedAt: evidence.collectedAt,
    validFrom: evidence.validFrom,
    expiresAt: evidence.expiresAt,
    authorizationContext: evidence.authorizationContext,
    executionId: evidence.executionId,
    evidenceSource: evidence.evidenceSource,
    payloadSha256: evidence.payloadSha256,
    verificationStatus: evidence.verificationStatus,
    revocationStatus: evidence.revocationStatus,
    ledgerCorrelationRef: evidence.ledgerCorrelationRef
  });
}

export function verifySignatureWithKey(
  envelope: string,
  signature: EvidenceSignature,
  keyEntry: TrustedIssuerKeyEntry
): boolean {
  if (!signature || typeof signature.value !== 'string' || signature.value.trim().length < 16) {
    return false;
  }
  if (signature.algorithm !== keyEntry.algorithm) {
    return false;
  }
  const data = Buffer.from(envelope, 'utf8');

  try {
    if (keyEntry.algorithm === 'ed25519') {
      const sigBuf = Buffer.from(signature.value, 'base64');
      if (sigBuf.length === 0) return false;
      return crypto.verify(null, data, keyEntry.verificationKey, sigBuf);
    }
    if (keyEntry.algorithm === 'rsa-sha256') {
      const sigBuf = Buffer.from(signature.value, 'base64');
      if (sigBuf.length === 0) return false;
      return crypto.verify('sha256', data, keyEntry.verificationKey, sigBuf);
    }
    if (keyEntry.algorithm === 'hmac-sha256') {
      if (typeof keyEntry.verificationKey !== 'string' || keyEntry.verificationKey.length < 16) {
        return false;
      }
      const expected = crypto
        .createHmac('sha256', keyEntry.verificationKey)
        .update(data)
        .digest('base64');
      const actualBuf = Buffer.from(signature.value, 'utf8');
      const expectedBuf = Buffer.from(expected, 'utf8');
      if (actualBuf.length !== expectedBuf.length) {
        return false;
      }
      return crypto.timingSafeEqual(actualBuf, expectedBuf);
    }
    return false;
  } catch {
    return false;
  }
}

function isNonEmptyString(value: unknown, minLen = 1): value is string {
  return typeof value === 'string' && value.trim().length >= minLen;
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseIsoTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim().length < 10) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function validateEvidenceStructure(candidate: unknown): candidate is AuthenticatedReadinessEvidence {
  if (!isRecordObject(candidate)) return false;
  if (candidate.schemaVersion !== '1.0') return false;
  const requiredStrings = [
    'evidenceId',
    'issuer',
    'authenticatedIssuerId',
    'authorizedVerifierId',
    'gcpProjectId',
    'gcpProjectNumber',
    'resourceIdentity',
    'resourceType',
    'gateId',
    'collectedAt',
    'validFrom',
    'expiresAt',
    'executionId',
    'payloadSha256',
    'verificationStatus',
    'revocationStatus',
    'ledgerCorrelationRef'
  ];
  for (const field of requiredStrings) {
    if (!isNonEmptyString(candidate[field], 2)) return false;
  }
  if (!isRecordObject(candidate.payload)) return false;
  if (!isRecordObject(candidate.authorizationContext)) return false;
  if (!isRecordObject(candidate.evidenceSource)) return false;
  if (!isRecordObject(candidate.signature)) return false;
  const sig = candidate.signature;
  if (!isNonEmptyString(sig.algorithm) || !isNonEmptyString(sig.keyId) || !isNonEmptyString(sig.value, 16)) {
    return false;
  }
  return true;
}

function buildStages(
  reached: Partial<Record<EvidenceVerificationStage, { status: EvidenceStageTrace['status']; detail: string }>>
): EvidenceStageTrace[] {
  const ordered: EvidenceVerificationStage[] = [
    'SUBMITTED',
    'RETRIEVED_FROM_TRUSTED_SOURCE',
    'CRYPTOGRAPHICALLY_AUTHENTICATED',
    'GATE_AUTHORIZED',
    'ACCEPTED'
  ];
  return ordered.map((stage) => ({
    stage,
    status: reached[stage]?.status ?? 'NOT_REACHED',
    detail: reached[stage]?.detail ?? 'Stage not reached because an earlier verification stage failed closed.'
  }));
}

// =============================================================================
// 5-STAGE FAIL-CLOSED PRODUCTION-READINESS EVIDENCE VERIFIER
// =============================================================================

export function verifyAuthenticatedReadinessEvidence(
  options: VerifyAuthenticatedEvidenceOptions
): EvidenceVerificationDecision {
  const nowMs = (options.now ?? new Date()).getTime();
  const expectedProjectId = options.binding.gcpProjectId ?? CANONICAL_GCP_PROJECT_ID;
  const expectedProjectNumber = options.binding.gcpProjectNumber ?? CANONICAL_GCP_PROJECT_NUMBER;

  // Stage 1: SUBMITTED
  const submittedRaw = options.submittedEvidence;
  const requestedId =
    options.evidenceId ??
    (isRecordObject(submittedRaw) && typeof submittedRaw.evidenceId === 'string'
      ? submittedRaw.evidenceId
      : null);

  // Reject bare legacy string evidence objects ({ evidenceRef, verifiedBy, verifiedAt }) immediately
  if (
    isRecordObject(submittedRaw) &&
    'evidenceRef' in submittedRaw &&
    !('signature' in submittedRaw)
  ) {
    return {
      accepted: false,
      classification: 'UNVERIFIED',
      failureCategory: 'INVALID_INPUT',
      failureReason:
        'Caller-supplied legacy evidenceRef string is rejected. Cryptographically authenticated evidence retrieved from a trusted source is required.',
      stages: buildStages({
        SUBMITTED: {
          status: 'FAILED',
          detail: 'Rejected unauthenticated legacy caller string evidence.'
        }
      }),
      verifiedEvidenceId: null,
      verifiedExecutionId: null,
      verifiedLedgerRecordId: null
    };
  }

  if (!requestedId && !submittedRaw) {
    return {
      accepted: false,
      classification: 'UNVERIFIED',
      failureCategory: 'INVALID_INPUT',
      failureReason: 'No authenticated evidence or trusted evidence identifier was supplied.',
      stages: buildStages({
        SUBMITTED: { status: 'UNVERIFIED', detail: 'No evidence submitted for gate.' }
      }),
      verifiedEvidenceId: null,
      verifiedExecutionId: null,
      verifiedLedgerRecordId: null
    };
  }

  if (!requestedId || requestedId.trim().length < 6) {
    return {
      accepted: false,
      classification: 'FAILED',
      failureCategory: 'INVALID_INPUT',
      failureReason: 'Submitted evidence is missing a valid evidenceId or required contract fields.',
      stages: buildStages({
        SUBMITTED: { status: 'FAILED', detail: 'Malformed evidence submission without valid evidenceId.' }
      }),
      verifiedEvidenceId: null,
      verifiedExecutionId: null,
      verifiedLedgerRecordId: null
    };
  }

  // Stage 2: RETRIEVED_FROM_TRUSTED_SOURCE
  if (!options.trustedSource) {
    return {
      accepted: false,
      classification: 'BLOCKED',
      failureCategory: 'PROVIDER_UNAVAILABLE',
      failureReason:
        'No trusted evidence source provider is configured to independently retrieve evidence.',
      stages: buildStages({
        SUBMITTED: { status: 'PASSED', detail: `Evidence submission ${requestedId} received.` },
        RETRIEVED_FROM_TRUSTED_SOURCE: {
          status: 'BLOCKED',
          detail: 'Trusted evidence source is unavailable in this execution environment.'
        }
      }),
      verifiedEvidenceId: null,
      verifiedExecutionId: null,
      verifiedLedgerRecordId: null
    };
  }

  const retrieved = options.trustedSource.retrieveByEvidenceId(requestedId);
  if (retrieved.status === 'PERMISSION_DENIED') {
    return {
      accepted: false,
      classification: 'BLOCKED',
      failureCategory: 'PERMISSION_DENIED',
      failureReason: `Trusted evidence source returned PERMISSION_DENIED: ${retrieved.reason}`,
      stages: buildStages({
        SUBMITTED: { status: 'PASSED', detail: `Evidence submission ${requestedId} received.` },
        RETRIEVED_FROM_TRUSTED_SOURCE: {
          status: 'BLOCKED',
          detail: `Permission denied retrieving evidence ${requestedId}: ${retrieved.reason}`
        }
      }),
      verifiedEvidenceId: null,
      verifiedExecutionId: null,
      verifiedLedgerRecordId: null
    };
  }

  if (retrieved.status === 'UNAVAILABLE') {
    return {
      accepted: false,
      classification: 'UNVERIFIED',
      failureCategory: 'PROVIDER_UNAVAILABLE',
      failureReason: `Trusted evidence source is unavailable: ${retrieved.reason}`,
      stages: buildStages({
        SUBMITTED: { status: 'PASSED', detail: `Evidence submission ${requestedId} received.` },
        RETRIEVED_FROM_TRUSTED_SOURCE: {
          status: 'UNVERIFIED',
          detail: `Trusted evidence source unavailable: ${retrieved.reason}`
        }
      }),
      verifiedEvidenceId: null,
      verifiedExecutionId: null,
      verifiedLedgerRecordId: null
    };
  }

  if (retrieved.status === 'NOT_FOUND') {
    return {
      accepted: false,
      classification: 'FAILED',
      failureCategory: 'SOURCE_NOT_FOUND',
      failureReason: `Evidence ${requestedId} was not found in the trusted evidence source.`,
      stages: buildStages({
        SUBMITTED: { status: 'PASSED', detail: `Evidence submission ${requestedId} received.` },
        RETRIEVED_FROM_TRUSTED_SOURCE: {
          status: 'FAILED',
          detail: retrieved.reason ?? `Evidence ${requestedId} does not exist in trusted source.`
        }
      }),
      verifiedEvidenceId: null,
      verifiedExecutionId: null,
      verifiedLedgerRecordId: null
    };
  }

  const record = retrieved.record;
  if (!validateEvidenceStructure(record)) {
    return {
      accepted: false,
      classification: 'FAILED',
      failureCategory: 'INVALID_INPUT',
      failureReason: 'Retrieved evidence record failed canonical schema validation.',
      stages: buildStages({
        SUBMITTED: { status: 'PASSED', detail: `Evidence submission ${requestedId} received.` },
        RETRIEVED_FROM_TRUSTED_SOURCE: {
          status: 'FAILED',
          detail: 'Retrieved record is missing mandatory authenticated evidence fields.'
        }
      }),
      verifiedEvidenceId: null,
      verifiedExecutionId: null,
      verifiedLedgerRecordId: null
    };
  }

  // If caller also submitted an inline copy, verify it matches the trusted retrieved record (detect tampering)
  if (submittedRaw !== undefined && isRecordObject(submittedRaw)) {
    const submittedCanonical = canonicalizeJson(submittedRaw);
    const retrievedCanonical = canonicalizeJson(record);
    if (submittedCanonical !== retrievedCanonical) {
      return {
        accepted: false,
        classification: 'FAILED',
        failureCategory: 'PAYLOAD_TAMPERED',
        failureReason:
          'Caller-submitted evidence diverges from the authoritative record retrieved from the trusted source.',
        stages: buildStages({
          SUBMITTED: { status: 'PASSED', detail: `Evidence submission ${requestedId} received.` },
          RETRIEVED_FROM_TRUSTED_SOURCE: {
            status: 'FAILED',
            detail: 'Tampering detected between submitted evidence and trusted source record.'
          }
        }),
        verifiedEvidenceId: null,
        verifiedExecutionId: null,
        verifiedLedgerRecordId: null
      };
    }
  }

  // Stage 3: CRYPTOGRAPHICALLY_AUTHENTICATED
  if (!options.issuerRegistry) {
    return {
      accepted: false,
      classification: 'BLOCKED',
      failureCategory: 'PROVIDER_UNAVAILABLE',
      failureReason: 'Trusted evidence issuer key registry is not configured.',
      stages: buildStages({
        SUBMITTED: { status: 'PASSED', detail: `Evidence ${record.evidenceId} received.` },
        RETRIEVED_FROM_TRUSTED_SOURCE: {
          status: 'PASSED',
          detail: `Retrieved from ${record.evidenceSource.sourceType}.`
        },
        CRYPTOGRAPHICALLY_AUTHENTICATED: {
          status: 'BLOCKED',
          detail: 'No trusted issuer key registry configured for signature verification.'
        }
      }),
      verifiedEvidenceId: null,
      verifiedExecutionId: null,
      verifiedLedgerRecordId: null
    };
  }

  const keyEntry = options.issuerRegistry.getKey(record.signature.keyId);
  if (!keyEntry || !keyEntry.active) {
    return {
      accepted: false,
      classification: 'FAILED',
      failureCategory: 'UNTRUSTED_ISSUER',
      failureReason: `Signing key "${record.signature.keyId}" is unknown, untrusted, or inactive.`,
      stages: buildStages({
        SUBMITTED: { status: 'PASSED', detail: `Evidence ${record.evidenceId} received.` },
        RETRIEVED_FROM_TRUSTED_SOURCE: {
          status: 'PASSED',
          detail: `Retrieved from ${record.evidenceSource.sourceType}.`
        },
        CRYPTOGRAPHICALLY_AUTHENTICATED: {
          status: 'FAILED',
          detail: `Untrusted or inactive issuer key "${record.signature.keyId}".`
        }
      }),
      verifiedEvidenceId: null,
      verifiedExecutionId: null,
      verifiedLedgerRecordId: null
    };
  }

  if (
    keyEntry.issuer !== record.issuer ||
    keyEntry.authenticatedIssuerId !== record.authenticatedIssuerId
  ) {
    return {
      accepted: false,
      classification: 'FAILED',
      failureCategory: 'UNTRUSTED_ISSUER',
      failureReason: `Evidence issuer (${record.issuer} / ${record.authenticatedIssuerId}) does not match trusted key binding (${keyEntry.issuer} / ${keyEntry.authenticatedIssuerId}).`,
      stages: buildStages({
        SUBMITTED: { status: 'PASSED', detail: `Evidence ${record.evidenceId} received.` },
        RETRIEVED_FROM_TRUSTED_SOURCE: {
          status: 'PASSED',
          detail: `Retrieved from ${record.evidenceSource.sourceType}.`
        },
        CRYPTOGRAPHICALLY_AUTHENTICATED: {
          status: 'FAILED',
          detail: 'Issuer identity mismatch against trusted key registry.'
        }
      }),
      verifiedEvidenceId: null,
      verifiedExecutionId: null,
      verifiedLedgerRecordId: null
    };
  }

  // Verify payload integrity hash BEFORE signature verification
  const recomputedPayloadHash = computeEvidencePayloadHash(record.payload);
  if (recomputedPayloadHash !== record.payloadSha256) {
    return {
      accepted: false,
      classification: 'FAILED',
      failureCategory: 'PAYLOAD_TAMPERED',
      failureReason: 'Evidence payload SHA-256 hash does not match signed payloadSha256.',
      stages: buildStages({
        SUBMITTED: { status: 'PASSED', detail: `Evidence ${record.evidenceId} received.` },
        RETRIEVED_FROM_TRUSTED_SOURCE: {
          status: 'PASSED',
          detail: `Retrieved from ${record.evidenceSource.sourceType}.`
        },
        CRYPTOGRAPHICALLY_AUTHENTICATED: {
          status: 'FAILED',
          detail: 'Payload digest mismatch indicates post-issuance payload alteration.'
        }
      }),
      verifiedEvidenceId: null,
      verifiedExecutionId: null,
      verifiedLedgerRecordId: null
    };
  }

  const envelope = buildEvidenceSigningEnvelope({
    schemaVersion: record.schemaVersion,
    evidenceId: record.evidenceId,
    issuer: record.issuer,
    authenticatedIssuerId: record.authenticatedIssuerId,
    authorizedVerifierId: record.authorizedVerifierId,
    gcpProjectId: record.gcpProjectId,
    gcpProjectNumber: record.gcpProjectNumber,
    region: record.region,
    resourceIdentity: record.resourceIdentity,
    resourceType: record.resourceType,
    gateId: record.gateId,
    collectedAt: record.collectedAt,
    validFrom: record.validFrom,
    expiresAt: record.expiresAt,
    authorizationContext: record.authorizationContext,
    executionId: record.executionId,
    evidenceSource: record.evidenceSource,
    payload: record.payload,
    payloadSha256: record.payloadSha256,
    verificationStatus: record.verificationStatus,
    revocationStatus: record.revocationStatus,
    ledgerCorrelationRef: record.ledgerCorrelationRef
  });

  if (!verifySignatureWithKey(envelope, record.signature, keyEntry)) {
    return {
      accepted: false,
      classification: 'FAILED',
      failureCategory: 'SIGNATURE_INVALID',
      failureReason: `Cryptographic signature verification failed for evidence ${record.evidenceId}.`,
      stages: buildStages({
        SUBMITTED: { status: 'PASSED', detail: `Evidence ${record.evidenceId} received.` },
        RETRIEVED_FROM_TRUSTED_SOURCE: {
          status: 'PASSED',
          detail: `Retrieved from ${record.evidenceSource.sourceType}.`
        },
        CRYPTOGRAPHICALLY_AUTHENTICATED: {
          status: 'FAILED',
          detail: 'Signature verification failed against trusted issuer public/verification key.'
        }
      }),
      verifiedEvidenceId: null,
      verifiedExecutionId: null,
      verifiedLedgerRecordId: null
    };
  }

  // Stage 4: GATE_AUTHORIZED (binding, verifier, timestamps, authorization context, revocation, replay, ledger)
  const failStage4 = (
    failureCategory: EvidenceVerificationDecision['failureCategory'],
    failureReason: string,
    classification: EvidenceClassification = 'FAILED',
    stageStatus: EvidenceStageTrace['status'] = 'FAILED'
  ): EvidenceVerificationDecision => ({
    accepted: false,
    classification,
    failureCategory,
    failureReason,
    stages: buildStages({
      SUBMITTED: { status: 'PASSED', detail: `Evidence ${record.evidenceId} received.` },
      RETRIEVED_FROM_TRUSTED_SOURCE: {
        status: 'PASSED',
        detail: `Retrieved from ${record.evidenceSource.sourceType}.`
      },
      CRYPTOGRAPHICALLY_AUTHENTICATED: {
        status: 'PASSED',
        detail: `Signature verified with key ${record.signature.keyId} (${record.signature.algorithm}).`
      },
      GATE_AUTHORIZED: { status: stageStatus, detail: failureReason }
    }),
    verifiedEvidenceId: null,
    verifiedExecutionId: null,
    verifiedLedgerRecordId: null
  });

  if (record.verificationStatus !== 'VERIFIED') {
    return failStage4(
      'VERIFICATION_STATUS_NOT_VERIFIED',
      `Evidence verificationStatus is "${record.verificationStatus}", not "VERIFIED".`,
      record.verificationStatus === 'BLOCKED' ? 'BLOCKED' : 'FAILED'
    );
  }

  // Exact gate binding
  if (record.gateId !== options.binding.gateId) {
    return failStage4(
      'GATE_BINDING_MISMATCH',
      `Evidence gateId "${record.gateId}" does not match target gate "${options.binding.gateId}".`
    );
  }

  // Key-level gate prefix restriction
  if (
    keyEntry.allowedGatePrefixes &&
    keyEntry.allowedGatePrefixes.length > 0 &&
    !keyEntry.allowedGatePrefixes.some((prefix) => record.gateId.startsWith(prefix))
  ) {
    return failStage4(
      'UNTRUSTED_ISSUER',
      `Issuer key "${keyEntry.keyId}" is not authorized to sign evidence for gate "${record.gateId}".`
    );
  }

  // Allowed issuers & authorized verifier identity
  if (
    options.binding.allowedIssuers &&
    options.binding.allowedIssuers.length > 0 &&
    !options.binding.allowedIssuers.includes(record.issuer)
  ) {
    return failStage4(
      'UNTRUSTED_ISSUER',
      `Evidence issuer "${record.issuer}" is not permitted for gate "${options.binding.gateId}".`
    );
  }

  if (
    keyEntry.allowedVerifierIds &&
    keyEntry.allowedVerifierIds.length > 0 &&
    !keyEntry.allowedVerifierIds.includes(record.authorizedVerifierId)
  ) {
    return failStage4(
      'UNAUTHORIZED_VERIFIER',
      `Verifier identity "${record.authorizedVerifierId}" is not authorized under key "${keyEntry.keyId}".`
    );
  }

  if (
    options.binding.allowedVerifierIds &&
    options.binding.allowedVerifierIds.length > 0 &&
    !options.binding.allowedVerifierIds.includes(record.authorizedVerifierId)
  ) {
    return failStage4(
      'UNAUTHORIZED_VERIFIER',
      `Verifier identity "${record.authorizedVerifierId}" is not authorized for gate "${options.binding.gateId}".`
    );
  }

  // Exact GCP project ID & project number binding
  if (record.gcpProjectId !== expectedProjectId) {
    return failStage4(
      'TARGET_BINDING_MISMATCH',
      `Evidence gcpProjectId "${record.gcpProjectId}" does not match required project "${expectedProjectId}".`
    );
  }
  if (record.gcpProjectNumber !== expectedProjectNumber) {
    return failStage4(
      'TARGET_BINDING_MISMATCH',
      `Evidence gcpProjectNumber "${record.gcpProjectNumber}" does not match required project number "${expectedProjectNumber}".`
    );
  }

  // Exact resource type & resource identity binding
  if (
    options.binding.expectedResourceTypes &&
    options.binding.expectedResourceTypes.length > 0 &&
    !options.binding.expectedResourceTypes.includes(record.resourceType)
  ) {
    return failStage4(
      'TARGET_BINDING_MISMATCH',
      `Evidence resourceType "${record.resourceType}" is not permitted for gate "${options.binding.gateId}".`
    );
  }
  if (options.binding.expectedResourceIdentity) {
    const expected = options.binding.expectedResourceIdentity;
    const matched =
      typeof expected === 'string'
        ? record.resourceIdentity === expected
        : expected.test(record.resourceIdentity);
    if (!matched) {
      return failStage4(
        'TARGET_BINDING_MISMATCH',
        `Evidence resourceIdentity "${record.resourceIdentity}" does not match expected resource for gate "${options.binding.gateId}".`
      );
    }
  }

  // Execution / operation binding
  if (
    options.binding.expectedExecutionId &&
    record.executionId !== options.binding.expectedExecutionId
  ) {
    return failStage4(
      'EXECUTION_BINDING_MISMATCH',
      `Evidence executionId "${record.executionId}" does not match expected execution "${options.binding.expectedExecutionId}".`
    );
  }

  // Authorization context validation
  const authCtx = record.authorizationContext;
  if (
    !isNonEmptyString(authCtx.authorizationRef, 6) ||
    !isNonEmptyString(authCtx.authority, 3) ||
    !isNonEmptyString(authCtx.scope, 3) ||
    !['LIVE_VERIFICATION', 'READ_ONLY_INSPECTION', 'COMMISSIONING_VERIFICATION'].includes(
      authCtx.executionMode
    )
  ) {
    return failStage4(
      'AUTHORIZATION_CONTEXT_INVALID',
      'Evidence authorizationContext is missing required authorizationRef, authority, scope, or valid executionMode.'
    );
  }
  if (
    options.binding.requiredAuthorizationAuthorities &&
    options.binding.requiredAuthorizationAuthorities.length > 0 &&
    !options.binding.requiredAuthorizationAuthorities.includes(authCtx.authority)
  ) {
    return failStage4(
      'AUTHORIZATION_CONTEXT_INVALID',
      `Authorization authority "${authCtx.authority}" is not accepted for gate "${options.binding.gateId}".`
    );
  }

  // Timestamps, freshness, and validity window
  const collectedMs = parseIsoTimestamp(record.collectedAt);
  const validFromMs = parseIsoTimestamp(record.validFrom);
  const expiresAtMs = parseIsoTimestamp(record.expiresAt);
  if (collectedMs === null || validFromMs === null || expiresAtMs === null) {
    return failStage4(
      'EXPIRED_OR_NOT_YET_VALID',
      'Evidence timestamps (collectedAt, validFrom, expiresAt) must be valid ISO-8601 timestamps.'
    );
  }
  if (expiresAtMs <= validFromMs || nowMs < validFromMs || nowMs >= expiresAtMs) {
    return failStage4(
      'EXPIRED_OR_NOT_YET_VALID',
      `Evidence ${record.evidenceId} is expired or outside its validity window (${record.validFrom}..${record.expiresAt}).`
    );
  }
  if (
    options.binding.maxEvidenceAgeMs !== undefined &&
    nowMs - collectedMs > options.binding.maxEvidenceAgeMs
  ) {
    return failStage4(
      'EXPIRED_OR_NOT_YET_VALID',
      `Evidence ${record.evidenceId} exceeds maximum permitted freshness age (${options.binding.maxEvidenceAgeMs}ms).`
    );
  }

  // Revocation / invalidation check (both inline status and independent revocation checker)
  if (record.revocationStatus !== 'ACTIVE') {
    return failStage4(
      'REVOKED',
      `Evidence ${record.evidenceId} carries non-active revocationStatus "${record.revocationStatus}".`
    );
  }
  if (options.revocationChecker) {
    const rev = options.revocationChecker.checkRevocation(record.evidenceId);
    if (rev.status === 'REVOKED') {
      return failStage4('REVOKED', `Evidence ${record.evidenceId} has been revoked: ${rev.reason}`);
    }
    if (rev.status === 'PERMISSION_DENIED') {
      return failStage4(
        'PERMISSION_DENIED',
        `Revocation lookup returned PERMISSION_DENIED: ${rev.reason}`,
        'BLOCKED',
        'BLOCKED'
      );
    }
    if (rev.status === 'UNAVAILABLE') {
      return failStage4(
        'PROVIDER_UNAVAILABLE',
        `Revocation checker unavailable: ${rev.reason}`,
        'UNVERIFIED',
        'UNVERIFIED'
      );
    }
  }

  // Authoritative execution ledger correlation (mandatory)
  if (!options.ledgerCorrelator) {
    return failStage4(
      'LEDGER_CORRELATION_FAILED',
      'Authoritative execution ledger correlator is unavailable; cannot correlate evidence to an approved execution record.',
      'BLOCKED',
      'BLOCKED'
    );
  }
  const ledger = options.ledgerCorrelator.verifyCorrelation(record);
  if (ledger.status === 'PERMISSION_DENIED') {
    return failStage4(
      'PERMISSION_DENIED',
      `Execution ledger lookup returned PERMISSION_DENIED: ${ledger.reason}`,
      'BLOCKED',
      'BLOCKED'
    );
  }
  if (ledger.status === 'UNAVAILABLE') {
    return failStage4(
      'PROVIDER_UNAVAILABLE',
      `Execution ledger unavailable: ${ledger.reason}`,
      'UNVERIFIED',
      'UNVERIFIED'
    );
  }
  if (ledger.status === 'MISSING' || ledger.status === 'MISMATCH') {
    return failStage4('LEDGER_CORRELATION_FAILED', ledger.reason);
  }
  if (ledger.executionId !== record.executionId || ledger.gateId !== record.gateId) {
    return failStage4(
      'LEDGER_CORRELATION_FAILED',
      `Ledger record ${ledger.ledgerRecordId} binding (${ledger.gateId}/${ledger.executionId}) does not match evidence (${record.gateId}/${record.executionId}).`
    );
  }

  // Replay prevention
  const bindingFingerprint = computeSha256Hex(
    `${record.gateId}:${record.executionId}:${record.payloadSha256}:${record.ledgerCorrelationRef}`
  );
  if (options.replayGuard) {
    if (options.replayGuard.hasBeenConsumed(record.evidenceId, bindingFingerprint)) {
      return failStage4(
        'REPLAY_DETECTED',
        `Evidence ${record.evidenceId} has already been consumed; replay is prohibited.`
      );
    }
    options.replayGuard.markConsumed(record.evidenceId, bindingFingerprint);
  }

  // Stage 5: ACCEPTED
  return {
    accepted: true,
    classification: 'LIVE_VERIFIED',
    failureCategory: 'NONE',
    failureReason: null,
    stages: buildStages({
      SUBMITTED: { status: 'PASSED', detail: `Evidence ${record.evidenceId} submitted.` },
      RETRIEVED_FROM_TRUSTED_SOURCE: {
        status: 'PASSED',
        detail: `Retrieved from ${record.evidenceSource.sourceType} (${record.evidenceSource.sourceUri}).`
      },
      CRYPTOGRAPHICALLY_AUTHENTICATED: {
        status: 'PASSED',
        detail: `Verified signature with trusted key ${record.signature.keyId} (${record.signature.algorithm}).`
      },
      GATE_AUTHORIZED: {
        status: 'PASSED',
        detail: `Verified binding to ${record.gateId}, ${record.gcpProjectId} (${record.gcpProjectNumber}), ${record.resourceIdentity}, ledger ${ledger.ledgerRecordId}.`
      },
      ACCEPTED: {
        status: 'PASSED',
        detail: `Evidence ${record.evidenceId} accepted for gate ${record.gateId}.`
      }
    }),
    verifiedEvidenceId: record.evidenceId,
    verifiedExecutionId: record.executionId,
    verifiedLedgerRecordId: ledger.ledgerRecordId
  };
}

// =============================================================================
// WORKSTREAM D — COMMIT-BOUND REPOSITORY EXECUTION EVIDENCE CONTRACT
// =============================================================================

export interface RepositoryExecutionEvidence {
  schemaVersion: '1.0';
  evidenceId: string;
  repository: string;
  branch: string;
  commitSha: string;
  buildId: string;
  executionId: string;
  cloudBuildConfigPath: string;
  suiteName: string;
  command: string;
  startedAt: string;
  completedAt: string;
  exitCode: number;
  testsPassed: number;
  testsFailed: number;
  testsSkipped: number;
  logReference: string;
  issuer: TrustedEvidenceIssuerType | string;
  authenticatedIssuerId: string;
  validFrom: string;
  expiresAt: string;
  signature: EvidenceSignature;
}

export interface RepositoryExecutionVerificationResult {
  verified: boolean;
  classification: EvidenceClassification;
  failureReason: string | null;
  suiteName: string;
  commitSha: string | null;
  buildId: string | null;
  logReference: string | null;
}

export function buildRepositoryExecutionSigningEnvelope(
  record: Omit<RepositoryExecutionEvidence, 'signature'>
): string {
  return canonicalizeJson({
    schemaVersion: record.schemaVersion,
    evidenceId: record.evidenceId,
    repository: record.repository,
    branch: record.branch,
    commitSha: record.commitSha,
    buildId: record.buildId,
    executionId: record.executionId,
    cloudBuildConfigPath: record.cloudBuildConfigPath,
    suiteName: record.suiteName,
    command: record.command,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    exitCode: record.exitCode,
    testsPassed: record.testsPassed,
    testsFailed: record.testsFailed,
    testsSkipped: record.testsSkipped,
    logReference: record.logReference,
    issuer: record.issuer,
    authenticatedIssuerId: record.authenticatedIssuerId,
    validFrom: record.validFrom,
    expiresAt: record.expiresAt
  });
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

export function verifyRepositoryExecutionEvidence(options: {
  record: unknown;
  expectedCommitSha: string | null;
  expectedRepository?: string;
  expectedSuiteName: string;
  issuerRegistry?: TrustedEvidenceIssuerRegistry;
  maxAgeMs?: number;
  now?: Date;
}): RepositoryExecutionVerificationResult {
  const expectedRepo = options.expectedRepository ?? CANONICAL_REPOSITORY_SLUG;
  const nowMs = (options.now ?? new Date()).getTime();
  const maxAgeMs = options.maxAgeMs ?? 7 * 24 * 60 * 60 * 1000;

  if (!options.expectedCommitSha || !COMMIT_SHA_RE.test(options.expectedCommitSha)) {
    return {
      verified: false,
      classification: 'UNVERIFIED',
      failureReason:
        'Evaluated commit SHA is unavailable or invalid; cannot bind execution evidence to an authoritative commit.',
      suiteName: options.expectedSuiteName,
      commitSha: null,
      buildId: null,
      logReference: null
    };
  }

  if (!isRecordObject(options.record)) {
    return {
      verified: false,
      classification: 'UNVERIFIED',
      failureReason: `No authenticated execution evidence supplied for suite "${options.expectedSuiteName}".`,
      suiteName: options.expectedSuiteName,
      commitSha: null,
      buildId: null,
      logReference: null
    };
  }

  const r = options.record as Partial<RepositoryExecutionEvidence>;
  if (
    r.schemaVersion !== '1.0' ||
    !isNonEmptyString(r.evidenceId, 6) ||
    !isNonEmptyString(r.repository) ||
    !isNonEmptyString(r.branch) ||
    !isNonEmptyString(r.commitSha) ||
    !isNonEmptyString(r.buildId, 4) ||
    !isNonEmptyString(r.executionId, 4) ||
    !isNonEmptyString(r.cloudBuildConfigPath, 4) ||
    !isNonEmptyString(r.suiteName, 2) ||
    !isNonEmptyString(r.command, 2) ||
    !isNonEmptyString(r.logReference, 8) ||
    !isNonEmptyString(r.issuer, 2) ||
    !isNonEmptyString(r.authenticatedIssuerId, 4) ||
    typeof r.exitCode !== 'number' ||
    typeof r.testsPassed !== 'number' ||
    typeof r.testsFailed !== 'number' ||
    typeof r.testsSkipped !== 'number' ||
    !isRecordObject(r.signature)
  ) {
    return {
      verified: false,
      classification: 'FAILED',
      failureReason: 'Execution evidence record is missing mandatory commit, build, result, log, or signature fields.',
      suiteName: options.expectedSuiteName,
      commitSha: typeof r.commitSha === 'string' ? r.commitSha : null,
      buildId: typeof r.buildId === 'string' ? r.buildId : null,
      logReference: typeof r.logReference === 'string' ? r.logReference : null
    };
  }

  const rec = r as RepositoryExecutionEvidence;

  // Cryptographic signature verification
  if (!options.issuerRegistry) {
    return {
      verified: false,
      classification: 'BLOCKED',
      failureReason: 'No trusted issuer key registry configured to authenticate execution evidence.',
      suiteName: options.expectedSuiteName,
      commitSha: rec.commitSha,
      buildId: rec.buildId,
      logReference: rec.logReference
    };
  }
  const keyEntry = options.issuerRegistry.getKey(rec.signature.keyId);
  if (
    !keyEntry ||
    !keyEntry.active ||
    keyEntry.issuer !== rec.issuer ||
    keyEntry.authenticatedIssuerId !== rec.authenticatedIssuerId
  ) {
    return {
      verified: false,
      classification: 'FAILED',
      failureReason: `Execution evidence issuer (${rec.issuer}/${rec.authenticatedIssuerId}) or key (${rec.signature.keyId}) is untrusted.`,
      suiteName: options.expectedSuiteName,
      commitSha: rec.commitSha,
      buildId: rec.buildId,
      logReference: rec.logReference
    };
  }

  const envelope = buildRepositoryExecutionSigningEnvelope({
    schemaVersion: rec.schemaVersion,
    evidenceId: rec.evidenceId,
    repository: rec.repository,
    branch: rec.branch,
    commitSha: rec.commitSha,
    buildId: rec.buildId,
    executionId: rec.executionId,
    cloudBuildConfigPath: rec.cloudBuildConfigPath,
    suiteName: rec.suiteName,
    command: rec.command,
    startedAt: rec.startedAt,
    completedAt: rec.completedAt,
    exitCode: rec.exitCode,
    testsPassed: rec.testsPassed,
    testsFailed: rec.testsFailed,
    testsSkipped: rec.testsSkipped,
    logReference: rec.logReference,
    issuer: rec.issuer,
    authenticatedIssuerId: rec.authenticatedIssuerId,
    validFrom: rec.validFrom,
    expiresAt: rec.expiresAt
  });

  if (!verifySignatureWithKey(envelope, rec.signature, keyEntry)) {
    return {
      verified: false,
      classification: 'FAILED',
      failureReason: `Execution evidence cryptographic signature failed verification for ${rec.evidenceId}.`,
      suiteName: options.expectedSuiteName,
      commitSha: rec.commitSha,
      buildId: rec.buildId,
      logReference: rec.logReference
    };
  }

  // Repository, commit, and suite binding
  if (rec.repository !== expectedRepo) {
    return {
      verified: false,
      classification: 'FAILED',
      failureReason: `Execution evidence repository "${rec.repository}" does not match expected "${expectedRepo}".`,
      suiteName: options.expectedSuiteName,
      commitSha: rec.commitSha,
      buildId: rec.buildId,
      logReference: rec.logReference
    };
  }
  if (rec.commitSha.toLowerCase() !== options.expectedCommitSha.toLowerCase()) {
    return {
      verified: false,
      classification: 'FAILED',
      failureReason: `Execution evidence commit SHA "${rec.commitSha}" does not match evaluated commit "${options.expectedCommitSha}".`,
      suiteName: options.expectedSuiteName,
      commitSha: rec.commitSha,
      buildId: rec.buildId,
      logReference: rec.logReference
    };
  }
  if (rec.suiteName !== options.expectedSuiteName) {
    return {
      verified: false,
      classification: 'FAILED',
      failureReason: `Execution evidence suite "${rec.suiteName}" does not match required suite "${options.expectedSuiteName}".`,
      suiteName: options.expectedSuiteName,
      commitSha: rec.commitSha,
      buildId: rec.buildId,
      logReference: rec.logReference
    };
  }

  // Freshness & timestamps
  const startedMs = parseIsoTimestamp(rec.startedAt);
  const completedMs = parseIsoTimestamp(rec.completedAt);
  const validFromMs = parseIsoTimestamp(rec.validFrom);
  const expiresAtMs = parseIsoTimestamp(rec.expiresAt);
  if (
    startedMs === null ||
    completedMs === null ||
    validFromMs === null ||
    expiresAtMs === null ||
    completedMs < startedMs
  ) {
    return {
      verified: false,
      classification: 'FAILED',
      failureReason: 'Execution evidence timestamps are invalid or out of chronological order.',
      suiteName: options.expectedSuiteName,
      commitSha: rec.commitSha,
      buildId: rec.buildId,
      logReference: rec.logReference
    };
  }
  if (nowMs < validFromMs || nowMs >= expiresAtMs || nowMs - completedMs > maxAgeMs) {
    return {
      verified: false,
      classification: 'FAILED',
      failureReason: `Execution evidence ${rec.evidenceId} is stale or expired.`,
      suiteName: options.expectedSuiteName,
      commitSha: rec.commitSha,
      buildId: rec.buildId,
      logReference: rec.logReference
    };
  }

  // Exit code & test result integrity
  if (rec.exitCode !== 0 || rec.testsFailed > 0 || rec.testsPassed <= 0) {
    return {
      verified: false,
      classification: 'FAILED',
      failureReason: `Execution evidence shows failed or empty execution (exitCode=${rec.exitCode}, passed=${rec.testsPassed}, failed=${rec.testsFailed}).`,
      suiteName: options.expectedSuiteName,
      commitSha: rec.commitSha,
      buildId: rec.buildId,
      logReference: rec.logReference
    };
  }

  return {
    verified: true,
    classification: 'EXECUTION_VERIFIED',
    failureReason: null,
    suiteName: rec.suiteName,
    commitSha: rec.commitSha,
    buildId: rec.buildId,
    logReference: rec.logReference
  };
}
