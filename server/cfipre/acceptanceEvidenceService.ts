/**
 * CFIPRE Genuine CI Acceptance Evidence Verification Service
 *
 * Fixes the fake freshness defect where missing evidence defaulted to `nowMs`.
 *
 * Architectural Guarantees:
 *  - Every CI acceptance evidence record carries:
 *      evidenceId, featureId, suiteId, testName, commitSha, environment,
 *      executedAt, result, passedCount, failedCount, skippedCount, checksum,
 *      source, validityPeriodMs, evidenceClass.
 *  - Cryptographic SHA-256 checksum binds all immutable record fields.
 *  - Fail-closed verification: missing, stale, failed, zero-pass, commit-mismatched,
 *    invalid-checksum, or untrusted-source evidence ALWAYS fails closed.
 *  - NEVER fabricates timestamps from `Date.now()` when evidence is missing!
 */

import { createHash } from 'node:crypto';
import type {
  CfipreAcceptanceEvidenceSource,
  CfipreCiAcceptanceEvidenceRecord,
  CfipreEvidenceClass,
  CfipreReadinessBlockerCode
} from '../../packages/shared-types/src/cfipre';

export const TRUSTED_CI_EVIDENCE_SOURCES: readonly CfipreAcceptanceEvidenceSource[] = [
  'cloud_build_ci',
  'verified_ci_runner'
] as const;

export const DEFAULT_ACCEPTANCE_EVIDENCE_VALIDITY_MS = 14 * 24 * 60 * 60 * 1000;

export function computeAcceptanceEvidenceChecksum(
  record: Omit<CfipreCiAcceptanceEvidenceRecord, 'checksum'>
): string {
  const canonical = JSON.stringify({
    evidenceId: record.evidenceId,
    featureId: record.featureId,
    suiteId: record.suiteId ?? null,
    testName: record.testName,
    commitSha: record.commitSha,
    environment: record.environment,
    executedAt: record.executedAt,
    result: record.result,
    passedCount: record.passedCount,
    failedCount: record.failedCount,
    skippedCount: record.skippedCount,
    source: record.source,
    validityPeriodMs: record.validityPeriodMs,
    evidenceClass: record.evidenceClass
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function createSignedCiAcceptanceEvidenceRecord(
  input: Omit<CfipreCiAcceptanceEvidenceRecord, 'checksum'>
): CfipreCiAcceptanceEvidenceRecord {
  const checksum = computeAcceptanceEvidenceChecksum(input);
  return {
    ...input,
    checksum
  };
}

export interface CiEvidenceVerificationOutcome {
  readonly valid: boolean;
  readonly featureId: string;
  readonly status:
    | 'verified_ci'
    | 'missing'
    | 'stale'
    | 'failed'
    | 'commit_mismatch'
    | 'checksum_invalid'
    | 'untrusted_source';
  readonly blockerCode?: CfipreReadinessBlockerCode;
  readonly reason: string;
  readonly record: CfipreCiAcceptanceEvidenceRecord | null;
  readonly expiresAt: string | null;
}

export function verifyCiAcceptanceEvidenceForFeature(input: {
  featureId: string;
  records: readonly CfipreCiAcceptanceEvidenceRecord[];
  expectedCommitSha?: string;
  requiredEvidenceClasses?: readonly CfipreEvidenceClass[];
  nowMs?: number;
  allowLocalSourceInTests?: boolean;
}): CiEvidenceVerificationOutcome {
  const nowMs = input.nowMs ?? Date.now();
  const featureRecords = input.records.filter(r => r.featureId === input.featureId);

  if (featureRecords.length === 0) {
    return {
      valid: false,
      featureId: input.featureId,
      status: 'missing',
      blockerCode: 'MISSING_ACCEPTANCE_EVIDENCE',
      reason: `No structured CI acceptance evidence record found for feature '${input.featureId}'. Missing evidence fails closed.`,
      record: null,
      expiresAt: null
    };
  }

  // Pick the newest record for primary validation, and verify required classes if specified
  const sorted = [...featureRecords].sort((a, b) => {
    const ta = Date.parse(a.executedAt);
    const tb = Date.parse(b.executedAt);
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });

  const validateSingle = (record: CfipreCiAcceptanceEvidenceRecord): CiEvidenceVerificationOutcome => {
    // 1. Source trust check
    const allowedSources: readonly CfipreAcceptanceEvidenceSource[] = input.allowLocalSourceInTests
      ? [...TRUSTED_CI_EVIDENCE_SOURCES, 'local_unverified']
      : TRUSTED_CI_EVIDENCE_SOURCES;
    if (!allowedSources.includes(record.source)) {
      return {
        valid: false,
        featureId: input.featureId,
        status: 'untrusted_source',
        blockerCode: 'UNTRUSTED_ACCEPTANCE_EVIDENCE_SOURCE',
        reason: `Acceptance evidence '${record.evidenceId}' has untrusted source '${record.source}'. Trusted CI source required.`,
        record,
        expiresAt: null
      };
    }

    // 2. Cryptographic checksum integrity check
    const { checksum, ...unsigned } = record;
    const expectedChecksum = computeAcceptanceEvidenceChecksum(unsigned);
    if (!checksum || checksum !== expectedChecksum) {
      return {
        valid: false,
        featureId: input.featureId,
        status: 'checksum_invalid',
        blockerCode: 'ACCEPTANCE_EVIDENCE_CHECKSUM_INVALID',
        reason: `Acceptance evidence '${record.evidenceId}' failed SHA-256 checksum verification (tampered or corrupt artifact).`,
        record,
        expiresAt: null
      };
    }

    // 3. Commit SHA binding check
    if (input.expectedCommitSha && record.commitSha !== input.expectedCommitSha) {
      return {
        valid: false,
        featureId: input.featureId,
        status: 'commit_mismatch',
        blockerCode: 'ACCEPTANCE_EVIDENCE_COMMIT_MISMATCH',
        reason: `Acceptance evidence '${record.evidenceId}' is for commit '${record.commitSha}', expected '${input.expectedCommitSha}'.`,
        record,
        expiresAt: null
      };
    }

    // 4. Execution result & counts check
    if (record.result !== 'passed' || record.failedCount > 0 || record.passedCount <= 0) {
      return {
        valid: false,
        featureId: input.featureId,
        status: 'failed',
        blockerCode: 'FAILED_ACCEPTANCE_EVIDENCE',
        reason: `Acceptance evidence '${record.evidenceId}' did not pass (result=${record.result}, passed=${record.passedCount}, failed=${record.failedCount}).`,
        record,
        expiresAt: null
      };
    }

    // 5. Timestamp parsing & freshness window check (NEVER defaults missing timestamp to nowMs!)
    const executedMs = Date.parse(record.executedAt);
    if (!Number.isFinite(executedMs) || record.validityPeriodMs <= 0) {
      return {
        valid: false,
        featureId: input.featureId,
        status: 'stale',
        blockerCode: 'STALE_ACCEPTANCE_EVIDENCE',
        reason: `Acceptance evidence '${record.evidenceId}' has invalid execution timestamp '${record.executedAt}' or non-positive validity window.`,
        record,
        expiresAt: null
      };
    }

    const expiresMs = executedMs + record.validityPeriodMs;
    const expiresAt = new Date(expiresMs).toISOString();
    if (nowMs > expiresMs) {
      return {
        valid: false,
        featureId: input.featureId,
        status: 'stale',
        blockerCode: 'STALE_ACCEPTANCE_EVIDENCE',
        reason: `Acceptance evidence '${record.evidenceId}' expired at ${expiresAt} (executed at ${record.executedAt}).`,
        record,
        expiresAt
      };
    }

    return {
      valid: true,
      featureId: input.featureId,
      status: 'verified_ci',
      reason: `Verified CI acceptance evidence '${record.evidenceId}' (${record.evidenceClass}, ${record.passedCount} passed, commit ${record.commitSha}).`,
      record,
      expiresAt
    };
  };

  // Validate required evidence classes if requested
  if (input.requiredEvidenceClasses && input.requiredEvidenceClasses.length > 0) {
    for (const reqClass of input.requiredEvidenceClasses) {
      const classRecords = sorted.filter(r => r.evidenceClass === reqClass);
      if (classRecords.length === 0) {
        return {
          valid: false,
          featureId: input.featureId,
          status: 'missing',
          blockerCode: 'MISSING_ACCEPTANCE_EVIDENCE',
          reason: `Missing required CI evidence class '${reqClass}' for feature '${input.featureId}'.`,
          record: null,
          expiresAt: null
        };
      }
      const classOutcome = validateSingle(classRecords[0]);
      if (!classOutcome.valid) {
        return classOutcome;
      }
    }
  }

  return validateSingle(sorted[0]);
}
