/**
 * Curriculum Server — Unified Audit Checkpoint Verification Engine
 *
 * Performs complete end-to-end cryptographic and structural verification of audit
 * checkpoints across both durable PostgreSQL storage and local file-backed storage:
 *
 *   1. Cryptographic checkpoint signature verification (Cloud KMS ECDSA-P256 & legacy HMAC)
 *   2. Checkpoint root-hash verification against the verified audit event hash chain
 *   3. Start and end sequence validation (range bounds & window alignment)
 *   4. Event-count validation (eventCount === endSequence - startSequence + 1)
 *   5. Detection of missing checkpoints against the expected interval schedule
 *   6. Detection of duplicated, altered, overlapping, or reordered checkpoints
 *   7. Detection of checkpoint rollback (chain head / archive vs live checkpoints & timestamp regression)
 *   8. Consistency between durable audit repository state and checkpoint records
 *   9. Clear structured failure diagnostics identifying exact sequence & checkpoint ID
 *  10. Safe detection & reporting of incomplete or interrupted checkpoint writes
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  AuditCheckpointVerificationSummary,
  AuditIntegrityFailureCode
} from '../../src/services/tamperEvidentAuditService';
import { canonicalDeterministicStringify } from '../../src/services/tamperEvidentAuditService';
import type { AuditSigningAlgorithm } from './auditSigningKeyGovernance';

export interface VerifiableAuditCheckpoint {
  checkpointId: string;
  startSequence: number;
  endSequence: number;
  eventCount: number;
  chainedRootHash: string;
  timestamp: string;
  signedBy: string;
  signature: string;
  signingKeyVersion?: string;
  signingAlgorithm?: AuditSigningAlgorithm;
}

export interface ExpectedCheckpointSpec {
  startSequence: number;
  endSequence: number;
  eventCount: number;
  isGenesis: boolean;
}

export interface CheckpointParseFailure {
  source: string;
  reason: string;
}

export type AsyncCheckpointSignatureVerifier = (
  checkpoint: VerifiableAuditCheckpoint,
  canonicalManifest: string
) => Promise<{ valid: boolean; reason?: string }>;

export type SyncCheckpointSignatureVerifier = (
  checkpoint: VerifiableAuditCheckpoint,
  canonicalManifest: string
) => { valid: boolean; reason?: string };

export interface CheckpointVerificationInput {
  totalEvents: number;
  eventHashBySequence: ReadonlyMap<number, string>;
  checkpoints: readonly VerifiableAuditCheckpoint[];
  checkpointInterval: number;
  includeGenesisCheckpoint?: boolean;
  /** Authoritative last_checkpoint_sequence from central_audit_chain_head (PostgreSQL). */
  chainHeadLastCheckpointSequence?: number;
  /** Independent archive checkpoints for rollback & drift detection (file mode). */
  archiveCheckpoints?: readonly VerifiableAuditCheckpoint[];
  /** Corrupted/truncated files or stray .tmp files left by interrupted checkpoint writes. */
  parseOrIncompleteFailures?: readonly CheckpointParseFailure[];
  /** If true, enforces that caller-supplied checkpoint array is already monotonically ordered. */
  enforceInputOrder?: boolean;
}

const HEX_64_RE = /^[0-9a-f]{64}$/i;

export function buildCanonicalCheckpointManifest(checkpoint: {
  checkpointId: string;
  startSequence: number;
  endSequence: number;
  eventCount: number;
  chainedRootHash: string;
  timestamp: string;
  signedBy: string;
}): string {
  return canonicalDeterministicStringify({
    checkpointId: checkpoint.checkpointId,
    startSequence: checkpoint.startSequence,
    endSequence: checkpoint.endSequence,
    eventCount: checkpoint.eventCount,
    chainedRootHash: checkpoint.chainedRootHash,
    timestamp: checkpoint.timestamp,
    signedBy: checkpoint.signedBy
  });
}

/**
 * Computes the exact expected checkpoint schedule for a ledger of `totalEvents` records.
 */
export function computeExpectedCheckpointSpecs(
  totalEvents: number,
  checkpointInterval: number,
  includeGenesisCheckpoint = true
): ExpectedCheckpointSpec[] {
  if (totalEvents <= 0) return [];
  const interval = Math.max(1, Math.floor(checkpointInterval));
  const specs: ExpectedCheckpointSpec[] = [];

  if (includeGenesisCheckpoint) {
    specs.push({
      startSequence: 1,
      endSequence: 1,
      eventCount: 1,
      isGenesis: true
    });
  }

  for (let endSeq = interval; endSeq <= totalEvents; endSeq += interval) {
    if (endSeq === 1 && includeGenesisCheckpoint) {
      continue;
    }
    const startSeq = Math.max(1, endSeq - interval + 1);
    specs.push({
      startSequence: startSeq,
      endSequence: endSeq,
      eventCount: endSeq - startSeq + 1,
      isGenesis: false
    });
  }

  return specs;
}

function makeFailure(
  base: {
    totalCheckpoints: number;
    expectedSpecs: ExpectedCheckpointSpec[];
    verifiedCount: number;
    highestVerifiedSeq: number;
    missingSequences?: number[];
  },
  failureCode: AuditIntegrityFailureCode,
  reason: string,
  corruptedAtSequence?: number,
  corruptedCheckpointId?: string
): AuditCheckpointVerificationSummary {
  return {
    isValid: false,
    totalCheckpoints: base.totalCheckpoints,
    expectedCheckpointCount: base.expectedSpecs.length,
    verifiedCheckpointCount: base.verifiedCount,
    expectedCheckpointSequences: base.expectedSpecs.map(s => s.endSequence),
    missingCheckpointSequences: base.missingSequences ?? [],
    highestVerifiedCheckpointSequence: base.highestVerifiedSeq,
    corruptedCheckpointId,
    corruptedAtSequence,
    failureCode,
    reason
  };
}

interface StructuralCheckResult {
  ok: boolean;
  failure?: AuditCheckpointVerificationSummary;
  orderedCheckpoints: VerifiableAuditCheckpoint[];
  expectedSpecs: ExpectedCheckpointSpec[];
  expectedByEndSeq: Map<number, ExpectedCheckpointSpec>;
}

/**
 * Shared structural validation (steps 1–8 excluding signature check) used by both
 * async (PostgreSQL/KMS) and sync (local file) verification paths.
 */
function runStructuralCheckpointChecks(input: CheckpointVerificationInput): StructuralCheckResult {
  const includeGenesis = input.includeGenesisCheckpoint ?? true;
  const expectedSpecs = computeExpectedCheckpointSpecs(
    input.totalEvents,
    input.checkpointInterval,
    includeGenesis
  );
  const expectedByEndSeq = new Map<number, ExpectedCheckpointSpec>(
    expectedSpecs.map(s => [s.endSequence, s])
  );
  const totalCheckpoints = input.checkpoints.length;

  const baseCtx = {
    totalCheckpoints,
    expectedSpecs,
    verifiedCount: 0,
    highestVerifiedSeq: 0
  };

  // 1. Detect incomplete / truncated / interrupted checkpoint artifacts immediately
  if (input.parseOrIncompleteFailures && input.parseOrIncompleteFailures.length > 0) {
    const first = input.parseOrIncompleteFailures[0];
    return {
      ok: false,
      orderedCheckpoints: [],
      expectedSpecs,
      expectedByEndSeq,
      failure: makeFailure(
        baseCtx,
        'CHECKPOINT_CORRUPTED_OR_INCOMPLETE',
        `Incomplete or corrupted checkpoint artifact detected (${first.source}): ${first.reason}`,
        undefined,
        first.source
      )
    };
  }

  // 2. Check for reordered input list when storage order is supposed to be monotonic
  if (input.enforceInputOrder && input.checkpoints.length > 1) {
    for (let i = 1; i < input.checkpoints.length; i += 1) {
      const prev = input.checkpoints[i - 1];
      const curr = input.checkpoints[i];
      if (curr.endSequence < prev.endSequence) {
        return {
          ok: false,
          orderedCheckpoints: [],
          expectedSpecs,
          expectedByEndSeq,
          failure: makeFailure(
            baseCtx,
            'CHECKPOINT_REORDERED',
            `Checkpoints are out of sequence order: checkpoint ${curr.checkpointId} (endSequence=${curr.endSequence}) appears after checkpoint ${prev.checkpointId} (endSequence=${prev.endSequence}).`,
            curr.endSequence,
            curr.checkpointId
          )
        };
      }
    }
  }

  // Sort copy ascending by endSequence for deterministic validation
  const ordered = [...input.checkpoints].sort((a, b) => a.endSequence - b.endSequence);

  const seenIds = new Set<string>();
  const seenEndSequences = new Map<number, string>();
  let prevPeriodicEnd = 0;
  let prevTimestampMs: number | null = null;
  let prevCheckpointId: string | null = null;

  for (const cp of ordered) {
    // 3. Required field & format validation
    if (!cp.checkpointId || typeof cp.checkpointId !== 'string' || !cp.checkpointId.trim()) {
      return {
        ok: false,
        orderedCheckpoints: ordered,
        expectedSpecs,
        expectedByEndSeq,
        failure: makeFailure(
          baseCtx,
          'CHECKPOINT_CORRUPTED_OR_INCOMPLETE',
          'Checkpoint record is missing a valid checkpointId.',
          cp.endSequence
        )
      };
    }

    if (
      !Number.isInteger(cp.startSequence) ||
      !Number.isInteger(cp.endSequence) ||
      cp.startSequence < 1 ||
      cp.endSequence < cp.startSequence
    ) {
      return {
        ok: false,
        orderedCheckpoints: ordered,
        expectedSpecs,
        expectedByEndSeq,
        failure: makeFailure(
          baseCtx,
          'CHECKPOINT_INVALID_RANGE',
          `Checkpoint ${cp.checkpointId} has invalid sequence range (${cp.startSequence}..${cp.endSequence}).`,
          Number.isInteger(cp.endSequence) ? cp.endSequence : undefined,
          cp.checkpointId
        )
      };
    }

    // 4. Event-count validation
    const calculatedEventCount = cp.endSequence - cp.startSequence + 1;
    if (!Number.isInteger(cp.eventCount) || cp.eventCount !== calculatedEventCount) {
      return {
        ok: false,
        orderedCheckpoints: ordered,
        expectedSpecs,
        expectedByEndSeq,
        failure: makeFailure(
          baseCtx,
          'CHECKPOINT_EVENT_COUNT_MISMATCH',
          `Checkpoint ${cp.checkpointId} eventCount mismatch: expected ${calculatedEventCount} for range ${cp.startSequence}..${cp.endSequence}, found ${cp.eventCount}.`,
          cp.endSequence,
          cp.checkpointId
        )
      };
    }

    // 5. Duplicated checkpoint ID or duplicated endSequence
    if (seenIds.has(cp.checkpointId)) {
      return {
        ok: false,
        orderedCheckpoints: ordered,
        expectedSpecs,
        expectedByEndSeq,
        failure: makeFailure(
          baseCtx,
          'CHECKPOINT_DUPLICATE',
          `Duplicate checkpointId detected: ${cp.checkpointId} (endSequence=${cp.endSequence}).`,
          cp.endSequence,
          cp.checkpointId
        )
      };
    }
    seenIds.add(cp.checkpointId);

    const existingForEnd = seenEndSequences.get(cp.endSequence);
    if (existingForEnd) {
      return {
        ok: false,
        orderedCheckpoints: ordered,
        expectedSpecs,
        expectedByEndSeq,
        failure: makeFailure(
          baseCtx,
          'CHECKPOINT_DUPLICATE',
          `Duplicate checkpoint detected for endSequence ${cp.endSequence}: both ${existingForEnd} and ${cp.checkpointId} claim sequence ${cp.endSequence}.`,
          cp.endSequence,
          cp.checkpointId
        )
      };
    }
    seenEndSequences.set(cp.endSequence, cp.checkpointId);

    // 6. Consistency with audit event count (detects orphaned/future checkpoints or event truncation)
    if (cp.endSequence > input.totalEvents) {
      return {
        ok: false,
        orderedCheckpoints: ordered,
        expectedSpecs,
        expectedByEndSeq,
        failure: makeFailure(
          baseCtx,
          'CHECKPOINT_ROLLBACK_DETECTED',
          `Checkpoint ${cp.checkpointId} references endSequence ${cp.endSequence}, which exceeds total verified audit events (${input.totalEvents}). Possible audit event truncation or ledger rollback.`,
          cp.endSequence,
          cp.checkpointId
        )
      };
    }

    // 7. Sequence range alignment against expected schedule & overlap detection
    const expectedSpec = expectedByEndSeq.get(cp.endSequence);
    if (expectedSpec) {
      if (cp.startSequence !== expectedSpec.startSequence) {
        return {
          ok: false,
          orderedCheckpoints: ordered,
          expectedSpecs,
          expectedByEndSeq,
          failure: makeFailure(
            baseCtx,
            'CHECKPOINT_INVALID_RANGE',
            `Checkpoint ${cp.checkpointId} startSequence mismatch at endSequence ${cp.endSequence}: expected startSequence ${expectedSpec.startSequence}, found ${cp.startSequence}.`,
            cp.endSequence,
            cp.checkpointId
          )
        };
      }
    } else if (cp.endSequence !== 1) {
      // Non-genesis checkpoint not aligned to interval boundary: still verify no overlap with previous periodic window
      if (prevPeriodicEnd > 0 && cp.startSequence <= prevPeriodicEnd) {
        return {
          ok: false,
          orderedCheckpoints: ordered,
          expectedSpecs,
          expectedByEndSeq,
          failure: makeFailure(
            baseCtx,
            'CHECKPOINT_DUPLICATE',
            `Checkpoint ${cp.checkpointId} range ${cp.startSequence}..${cp.endSequence} overlaps prior checkpoint ending at sequence ${prevPeriodicEnd}.`,
            cp.endSequence,
            cp.checkpointId
          )
        };
      }
    }
    if (cp.endSequence > 1) {
      prevPeriodicEnd = cp.endSequence;
    }

    // 8. Timestamp monotonicity / rollback / reordering check
    const tsMs = Date.parse(cp.timestamp);
    if (!cp.timestamp || Number.isNaN(tsMs)) {
      return {
        ok: false,
        orderedCheckpoints: ordered,
        expectedSpecs,
        expectedByEndSeq,
        failure: makeFailure(
          baseCtx,
          'CHECKPOINT_CORRUPTED_OR_INCOMPLETE',
          `Checkpoint ${cp.checkpointId} has an invalid or missing timestamp.`,
          cp.endSequence,
          cp.checkpointId
        )
      };
    }
    if (prevTimestampMs !== null && tsMs < prevTimestampMs) {
      return {
        ok: false,
        orderedCheckpoints: ordered,
        expectedSpecs,
        expectedByEndSeq,
        failure: makeFailure(
          baseCtx,
          'CHECKPOINT_REORDERED',
          `Checkpoint timestamp regression detected at ${cp.checkpointId} (endSequence=${cp.endSequence}, timestamp=${cp.timestamp}) relative to prior checkpoint ${prevCheckpointId}. Possible checkpoint reordering or rollback.`,
          cp.endSequence,
          cp.checkpointId
        )
      };
    }
    prevTimestampMs = tsMs;
    prevCheckpointId = cp.checkpointId;

    // 9. Root hash format & verification against audit events
    if (!cp.chainedRootHash || !HEX_64_RE.test(cp.chainedRootHash)) {
      return {
        ok: false,
        orderedCheckpoints: ordered,
        expectedSpecs,
        expectedByEndSeq,
        failure: makeFailure(
          baseCtx,
          'CHECKPOINT_ROOT_HASH_MISMATCH',
          `Checkpoint ${cp.checkpointId} has malformed chainedRootHash at sequence ${cp.endSequence}.`,
          cp.endSequence,
          cp.checkpointId
        )
      };
    }

    const expectedRootHash = input.eventHashBySequence.get(cp.endSequence);
    if (!expectedRootHash || expectedRootHash !== cp.chainedRootHash) {
      return {
        ok: false,
        orderedCheckpoints: ordered,
        expectedSpecs,
        expectedByEndSeq,
        failure: makeFailure(
          baseCtx,
          'CHECKPOINT_ROOT_HASH_MISMATCH',
          `Checkpoint ${cp.checkpointId} root hash mismatch at sequence ${cp.endSequence}: stored root hash (${cp.chainedRootHash}) does not match verified audit event hash (${expectedRootHash || 'MISSING'}).`,
          cp.endSequence,
          cp.checkpointId
        )
      };
    }

    // Verify all covered sequences exist in verified event map
    for (let s = cp.startSequence; s <= cp.endSequence; s += 1) {
      if (!input.eventHashBySequence.has(s)) {
        return {
          ok: false,
          orderedCheckpoints: ordered,
          expectedSpecs,
          expectedByEndSeq,
          failure: makeFailure(
            baseCtx,
            'CHECKPOINT_INVALID_RANGE',
            `Checkpoint ${cp.checkpointId} covers sequence ${s} which is missing from verified audit events.`,
            s,
            cp.checkpointId
          )
        };
      }
    }
  }

  return {
    ok: true,
    orderedCheckpoints: ordered,
    expectedSpecs,
    expectedByEndSeq
  };
}

function runPostSignatureConsistencyChecks(
  input: CheckpointVerificationInput,
  ordered: VerifiableAuditCheckpoint[],
  expectedSpecs: ExpectedCheckpointSpec[],
  verifiedCount: number
): AuditCheckpointVerificationSummary {
  const presentEndSequences = new Set(ordered.map(c => c.endSequence));
  const highestVerifiedSeq = ordered.length > 0 ? ordered[ordered.length - 1].endSequence : 0;
  const baseCtx = {
    totalCheckpoints: ordered.length,
    expectedSpecs,
    verifiedCount,
    highestVerifiedSeq
  };

  // 10. Missing checkpoint detection against expected schedule
  const missingSequences = expectedSpecs
    .map(s => s.endSequence)
    .filter(seq => !presentEndSequences.has(seq));

  if (missingSequences.length > 0) {
    return makeFailure(
      { ...baseCtx, missingSequences },
      'CHECKPOINT_MISSING',
      `Missing required audit checkpoint(s) at sequence(s): ${missingSequences.join(', ')}. Expected ${expectedSpecs.length} checkpoint(s) for ${input.totalEvents} audit events.`,
      missingSequences[0]
    );
  }

  // 11. Checkpoint rollback & chain-head consistency check (PostgreSQL chain head)
  if (typeof input.chainHeadLastCheckpointSequence === 'number') {
    if (input.chainHeadLastCheckpointSequence > highestVerifiedSeq) {
      return makeFailure(
        baseCtx,
        'CHECKPOINT_ROLLBACK_DETECTED',
        `Checkpoint rollback detected: authoritative chain head records last_checkpoint_sequence=${input.chainHeadLastCheckpointSequence}, but highest verified checkpoint is ${highestVerifiedSeq}.`,
        input.chainHeadLastCheckpointSequence
      );
    }
    if (input.chainHeadLastCheckpointSequence < highestVerifiedSeq) {
      return makeFailure(
        baseCtx,
        'CHECKPOINT_HEAD_INCONSISTENCY',
        `Chain head checkpoint inconsistency: authoritative chain head records last_checkpoint_sequence=${input.chainHeadLastCheckpointSequence}, which lags behind verified checkpoint ${highestVerifiedSeq}.`,
        highestVerifiedSeq
      );
    }
  }

  // 12. Independent archive consistency & rollback check (file-backed storage)
  if (input.archiveCheckpoints && input.archiveCheckpoints.length > 0) {
    const liveByEndSeq = new Map(ordered.map(c => [c.endSequence, c]));
    for (const archived of input.archiveCheckpoints) {
      const live = liveByEndSeq.get(archived.endSequence);
      if (!live) {
        return makeFailure(
          baseCtx,
          'CHECKPOINT_ROLLBACK_DETECTED',
          `Checkpoint rollback detected: archived checkpoint ${archived.checkpointId} (endSequence=${archived.endSequence}) is missing from active checkpoints store.`,
          archived.endSequence,
          archived.checkpointId
        );
      }
      if (
        live.checkpointId !== archived.checkpointId ||
        live.chainedRootHash !== archived.chainedRootHash ||
        live.signature !== archived.signature
      ) {
        return makeFailure(
          baseCtx,
          'CHECKPOINT_ARCHIVE_MISMATCH',
          `Checkpoint drift detected at sequence ${archived.endSequence}: active checkpoint ${live.checkpointId} does not match archived checkpoint ${archived.checkpointId}.`,
          archived.endSequence,
          live.checkpointId
        );
      }
    }
  }

  return {
    isValid: true,
    totalCheckpoints: ordered.length,
    expectedCheckpointCount: expectedSpecs.length,
    verifiedCheckpointCount: verifiedCount,
    expectedCheckpointSequences: expectedSpecs.map(s => s.endSequence),
    missingCheckpointSequences: [],
    highestVerifiedCheckpointSequence: highestVerifiedSeq
  };
}

/**
 * Full async checkpoint verification (used by PostgreSQL durable audit repository with Cloud KMS or legacy HMAC).
 */
export async function verifyAuditCheckpointsAsync(
  input: CheckpointVerificationInput,
  verifySignature: AsyncCheckpointSignatureVerifier
): Promise<AuditCheckpointVerificationSummary> {
  const structural = runStructuralCheckpointChecks(input);
  if (!structural.ok && structural.failure) {
    return structural.failure;
  }

  let verifiedCount = 0;
  let highestVerifiedSeq = 0;

  for (const cp of structural.orderedCheckpoints) {
    const canonicalManifest = buildCanonicalCheckpointManifest(cp);
    const sigCheck = await verifySignature(cp, canonicalManifest);
    if (!sigCheck.valid) {
      return makeFailure(
        {
          totalCheckpoints: structural.orderedCheckpoints.length,
          expectedSpecs: structural.expectedSpecs,
          verifiedCount,
          highestVerifiedSeq
        },
        'CHECKPOINT_SIGNATURE_INVALID',
        `Checkpoint ${cp.checkpointId} signature verification failed at sequence ${cp.endSequence}: ${sigCheck.reason || 'invalid cryptographic signature'}`,
        cp.endSequence,
        cp.checkpointId
      );
    }
    verifiedCount += 1;
    highestVerifiedSeq = cp.endSequence;
  }

  return runPostSignatureConsistencyChecks(
    input,
    structural.orderedCheckpoints,
    structural.expectedSpecs,
    verifiedCount
  );
}

/**
 * Full synchronous checkpoint verification (used by local file-backed ServerAuditLedger).
 */
export function verifyAuditCheckpointsSync(
  input: CheckpointVerificationInput,
  verifySignature: SyncCheckpointSignatureVerifier
): AuditCheckpointVerificationSummary {
  const structural = runStructuralCheckpointChecks(input);
  if (!structural.ok && structural.failure) {
    return structural.failure;
  }

  let verifiedCount = 0;
  let highestVerifiedSeq = 0;

  for (const cp of structural.orderedCheckpoints) {
    const canonicalManifest = buildCanonicalCheckpointManifest(cp);
    const sigCheck = verifySignature(cp, canonicalManifest);
    if (!sigCheck.valid) {
      return makeFailure(
        {
          totalCheckpoints: structural.orderedCheckpoints.length,
          expectedSpecs: structural.expectedSpecs,
          verifiedCount,
          highestVerifiedSeq
        },
        'CHECKPOINT_SIGNATURE_INVALID',
        `Checkpoint ${cp.checkpointId} signature verification failed at sequence ${cp.endSequence}: ${sigCheck.reason || 'invalid cryptographic signature'}`,
        cp.endSequence,
        cp.checkpointId
      );
    }
    verifiedCount += 1;
    highestVerifiedSeq = cp.endSequence;
  }

  return runPostSignatureConsistencyChecks(
    input,
    structural.orderedCheckpoints,
    structural.expectedSpecs,
    verifiedCount
  );
}

/**
 * Atomically writes a file using temp-file + fsync + rename so an interrupted
 * process crash never leaves a partially written checkpoint JSON file.
 */
export function writeFileAtomically(targetPath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tempPath = path.join(dir, `.${base}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);

  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, 'w', mode);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    if (fs.existsSync(tempPath)) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }
}

/**
 * Loads checkpoint JSON files from a directory while explicitly capturing any
 * truncated/unparseable JSON files or leftover `.tmp` artifacts from interrupted writes.
 */
export function loadCheckpointsFromDirectory(directory: string): {
  checkpoints: VerifiableAuditCheckpoint[];
  failures: CheckpointParseFailure[];
} {
  const checkpoints: VerifiableAuditCheckpoint[] = [];
  const failures: CheckpointParseFailure[] = [];

  if (!fs.existsSync(directory)) {
    return { checkpoints, failures };
  }

  const entries = fs.readdirSync(directory).sort();
  for (const filename of entries) {
    const fullPath = path.join(directory, filename);
    if (filename.includes('.tmp.')) {
      failures.push({
        source: filename,
        reason: 'Leftover temporary checkpoint artifact from an interrupted checkpoint write.'
      });
      continue;
    }
    if (!filename.endsWith('.json')) {
      continue;
    }
    try {
      const raw = fs.readFileSync(fullPath, 'utf8');
      if (!raw.trim()) {
        failures.push({
          source: filename,
          reason: 'Checkpoint file is empty (truncated or interrupted write).'
        });
        continue;
      }
      const parsed = JSON.parse(raw) as VerifiableAuditCheckpoint;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        failures.push({
          source: filename,
          reason: 'Checkpoint JSON payload is not an object.'
        });
        continue;
      }
      checkpoints.push(parsed);
    } catch (err: unknown) {
      failures.push({
        source: filename,
        reason: `Unparseable checkpoint JSON (possible interrupted write or corruption): ${err instanceof Error ? err.message : String(err)}`
      });
    }
  }

  return { checkpoints, failures };
}
