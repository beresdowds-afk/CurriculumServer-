/**
 * Durable Control-Plane PostgreSQL Repository for TRCN Professional Verification.
 *
 * Uses ONLY the existing central control-plane tables established in Migrations 100, 104 & 116:
 *  - control_plane.teacher_trcn_verifications (authoritative status & uniqueness per CSUID / regNo)
 *  - control_plane.trcn_verification_evidence (route, correlation ID, idempotency, evidence hash, reviewer audit)
 *  - control_plane.trcn_webhook_events (durable idempotent webhook replay guard)
 *
 * Security Invariants:
 *  - Parameterized SQL exclusively.
 *  - Executes inside `withControlPlaneTransaction` so PostgreSQL FORCE ROW LEVEL SECURITY
 *    (`production.is_verified_control_plane_context()`) is strictly enforced.
 *  - ZERO storage of NIN, raw API keys, or unnecessary identity documents.
 *  - Transactional consistency across both TRCN tables + optimistic version checking for
 *    concurrent reviews and submissions.
 */

import type { DatabasePool } from '../db/postgres';
import {
  createVerifiedTenantPrincipal,
  withControlPlaneTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import type { TrcnVerificationStatus } from '../../packages/shared-types/src/teachersSuite';

export type TrcnDurableVerificationRoute =
  | 'interim_manual_register'
  | 'official_trcn_public_api'
  | 'official_trcn_partner_api';

export interface DurableTrcnVerificationRow {
  readonly id: string;
  readonly evidenceId: string;
  readonly csuid: string;
  readonly trcnRegistrationNumber: string;
  readonly qualification: string;
  readonly issuingState: string | null;
  readonly status: TrcnVerificationStatus;
  readonly verifiedAt: string | null;
  readonly verifiedBy: string | null;
  readonly notes: string | null;
  readonly verificationRoute: TrcnDurableVerificationRoute;
  readonly automatedRegulatorApiVerified: boolean;
  readonly interimVerificationCompleted: boolean;
  readonly partnerAttestationSigned: boolean;
  readonly correlationId: string;
  readonly idempotencyKey: string | null;
  readonly licenceExpiresAt: string | null;
  readonly evidenceSha256: string;
  readonly reverificationRequired: boolean;
  readonly temporarilyUnavailable: boolean;
  readonly reviewerActorId: string | null;
  readonly registerCheckReference: string | null;
  readonly reviewerCorrelationId: string | null;
  readonly lastEventAt: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DurableTrcnWebhookEventRow {
  readonly eventId: string;
  readonly trcnRegistrationNumber: string;
  readonly eventType: string;
  readonly eventTimestamp: string;
  readonly payloadSha256: string;
  readonly outcomeStatus: 'applied' | 'ignored_stale' | 'rejected_not_found';
  readonly processedAt: string;
}

export class TrcnPersistenceConflictError extends Error {
  constructor(
    public readonly code:
      | 'TRCN_DUPLICATE_REGISTRATION_NUMBER'
      | 'TRCN_CONCURRENT_MODIFICATION'
      | 'TRCN_PERSISTENCE_UNAVAILABLE',
    message: string,
    public readonly httpStatus: number
  ) {
    super(message);
    this.name = 'TrcnPersistenceConflictError';
  }
}

export interface TrcnDurableRepository {
  readonly storageKind: 'postgres_control_plane' | 'in_memory_test_only';
  findByCsuid(csuid: string): Promise<DurableTrcnVerificationRow | null>;
  findByRegistrationNumber(regNum: string): Promise<DurableTrcnVerificationRow | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<DurableTrcnVerificationRow | null>;
  listPendingReviews(limit?: number): Promise<DurableTrcnVerificationRow[]>;
  /**
   * Atomically persists both `control_plane.teacher_trcn_verifications` and
   * `control_plane.trcn_verification_evidence`.
   * Rejects duplicate registration numbers owned by a different CSUID and rejects
   * concurrent modifications if `expectedVersion` does not match the stored version.
   */
  upsertAuthoritativeRecord(
    row: DurableTrcnVerificationRow,
    options?: { expectedVersion?: number | null }
  ): Promise<DurableTrcnVerificationRow>;
  /**
   * Atomically checks webhook event replay, applies monotonic status updates if newer,
   * and records the processed event in `control_plane.trcn_webhook_events`.
   */
  applyWebhookUpdateTransactionally(input: {
    event: Omit<DurableTrcnWebhookEventRow, 'outcomeStatus' | 'processedAt'>;
    computeNextRecord: (current: DurableTrcnVerificationRow) => {
      apply: boolean;
      nextRow?: DurableTrcnVerificationRow;
    };
  }): Promise<{
    duplicate: boolean;
    outcomeStatus: 'applied' | 'ignored_stale' | 'rejected_not_found';
    record: DurableTrcnVerificationRow | null;
  }>;
  healthCheck(): Promise<{ healthy: boolean; storageKind: string }>;
}

function buildSystemControlPlanePrincipal(): VerifiedTenantPrincipal {
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: 'platform-control-plane',
      appId: 'curriculum-server',
      schoolName: 'Curriculum Server Control Plane',
      role: 'super_admin',
      userId: 'system_trcn_verification_service',
      email: 'trcn-verification@curriculumserver.internal',
      sessionId: 'trcn_control_plane_tx',
      subscriptionTier: 'enterprise',
      status: 'active'
    } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
  });
}

function toIsoOrNull(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  const str = String(val);
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? str : new Date(parsed).toISOString();
}

function mapJoinedRow(r: Record<string, unknown>): DurableTrcnVerificationRow {
  return {
    id: String(r.id),
    evidenceId: String(r.evidence_id),
    csuid: String(r.csuid),
    trcnRegistrationNumber: String(r.trcn_registration_number),
    qualification: String(r.qualification || 'B.Ed / NCE'),
    issuingState: r.issuing_state ? String(r.issuing_state) : null,
    status: String(r.status || r.verification_status) as TrcnVerificationStatus,
    verifiedAt: toIsoOrNull(r.verified_at),
    verifiedBy: r.verified_by ? String(r.verified_by) : null,
    notes: r.notes ? String(r.notes) : null,
    verificationRoute: String(r.verification_route) as TrcnDurableVerificationRoute,
    automatedRegulatorApiVerified: Boolean(r.automated_regulator_api_verified),
    interimVerificationCompleted: Boolean(r.interim_verification_completed),
    partnerAttestationSigned: Boolean(r.partner_attestation_signed),
    correlationId: String(r.correlation_id),
    idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : null,
    licenceExpiresAt: toIsoOrNull(r.licence_expires_at),
    evidenceSha256: String(r.evidence_sha256),
    reverificationRequired: Boolean(r.reverification_required),
    temporarilyUnavailable: Boolean(r.temporarily_unavailable),
    reviewerActorId: r.reviewer_actor_id ? String(r.reviewer_actor_id) : null,
    registerCheckReference: r.register_check_reference ? String(r.register_check_reference) : null,
    reviewerCorrelationId: r.reviewer_correlation_id ? String(r.reviewer_correlation_id) : null,
    lastEventAt: toIsoOrNull(r.last_event_at),
    version: Number(r.version ?? 1),
    createdAt: toIsoOrNull(r.created_at) ?? new Date().toISOString(),
    updatedAt: toIsoOrNull(r.updated_at) ?? new Date().toISOString()
  };
}

const JOINED_SELECT_SQL = `
  SELECT
    v.id::text AS id,
    e.evidence_id,
    e.csuid,
    e.trcn_registration_number,
    v.qualification,
    v.issuing_state,
    v.verification_status,
    e.status,
    e.verified_at,
    e.verified_by,
    v.notes,
    e.verification_route,
    e.automated_regulator_api_verified,
    e.interim_verification_completed,
    e.partner_attestation_signed,
    e.correlation_id,
    e.idempotency_key,
    e.licence_expires_at,
    e.evidence_sha256,
    e.reverification_required,
    e.temporarily_unavailable,
    e.reviewer_actor_id,
    e.register_check_reference,
    e.reviewer_correlation_id,
    e.last_event_at,
    e.version,
    e.created_at,
    e.updated_at
  FROM control_plane.trcn_verification_evidence e
  JOIN control_plane.teacher_trcn_verifications v
    ON v.csuid = e.csuid
`;

/**
 * Production PostgreSQL repository backed by the existing central Supabase PostgreSQL
 * control-plane pool (`control_plane.teacher_trcn_verifications`,
 * `control_plane.trcn_verification_evidence`, `control_plane.trcn_webhook_events`).
 */
export class PostgresTrcnDurableRepository implements TrcnDurableRepository {
  public readonly storageKind = 'postgres_control_plane' as const;

  constructor(
    private readonly pool: DatabasePool,
    private readonly principalProvider: () => VerifiedTenantPrincipal = buildSystemControlPlanePrincipal
  ) {}

  async findByCsuid(csuid: string): Promise<DurableTrcnVerificationRow | null> {
    return withControlPlaneTransaction(this.pool, this.principalProvider(), async client => {
      const res = await client.query<Record<string, unknown>>(
        `${JOINED_SELECT_SQL} WHERE e.csuid = $1 LIMIT 1`,
        [csuid]
      );
      return res.rows[0] ? mapJoinedRow(res.rows[0]) : null;
    });
  }

  async findByRegistrationNumber(regNum: string): Promise<DurableTrcnVerificationRow | null> {
    return withControlPlaneTransaction(this.pool, this.principalProvider(), async client => {
      const res = await client.query<Record<string, unknown>>(
        `${JOINED_SELECT_SQL} WHERE e.trcn_registration_number = $1 LIMIT 1`,
        [regNum]
      );
      return res.rows[0] ? mapJoinedRow(res.rows[0]) : null;
    });
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<DurableTrcnVerificationRow | null> {
    return withControlPlaneTransaction(this.pool, this.principalProvider(), async client => {
      const res = await client.query<Record<string, unknown>>(
        `${JOINED_SELECT_SQL} WHERE e.idempotency_key = $1 LIMIT 1`,
        [idempotencyKey]
      );
      return res.rows[0] ? mapJoinedRow(res.rows[0]) : null;
    });
  }

  async listPendingReviews(limit = 50): Promise<DurableTrcnVerificationRow[]> {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 200);
    return withControlPlaneTransaction(this.pool, this.principalProvider(), async client => {
      const res = await client.query<Record<string, unknown>>(
        `${JOINED_SELECT_SQL}
         WHERE e.status = 'pending_review'
         ORDER BY e.created_at ASC
         LIMIT $1`,
        [safeLimit]
      );
      return res.rows.map(mapJoinedRow);
    });
  }

  async upsertAuthoritativeRecord(
    row: DurableTrcnVerificationRow,
    options?: { expectedVersion?: number | null }
  ): Promise<DurableTrcnVerificationRow> {
    return withControlPlaneTransaction(this.pool, this.principalProvider(), async client => {
      // 1. Check duplicate TRCN registration number owned by a different CSUID (row-level lock)
      const ownerRes = await client.query<{ csuid: string }>(
        `SELECT csuid
         FROM control_plane.teacher_trcn_verifications
         WHERE trcn_registration_number = $1
         FOR UPDATE`,
        [row.trcnRegistrationNumber]
      );
      if (ownerRes.rows[0] && ownerRes.rows[0].csuid !== row.csuid) {
        throw new TrcnPersistenceConflictError(
          'TRCN_DUPLICATE_REGISTRATION_NUMBER',
          'This TRCN registration number is already linked to another educator identity.',
          409
        );
      }

      // 2. Check existing row for this CSUID & enforce optimistic concurrency if requested
      const existingEvRes = await client.query<{ version: number }>(
        `SELECT version
         FROM control_plane.trcn_verification_evidence
         WHERE csuid = $1
         FOR UPDATE`,
        [row.csuid]
      );
      const currentVersion = existingEvRes.rows[0]?.version ?? null;
      if (
        options?.expectedVersion !== undefined &&
        options.expectedVersion !== null &&
        currentVersion !== options.expectedVersion
      ) {
        throw new TrcnPersistenceConflictError(
          'TRCN_CONCURRENT_MODIFICATION',
          'TRCN verification record was modified concurrently by another review or request.',
          409
        );
      }

      const nextVersion = currentVersion === null ? 1 : currentVersion + 1;

      // 3. Upsert authoritative state into control_plane.teacher_trcn_verifications
      await client.query(
        `INSERT INTO control_plane.teacher_trcn_verifications (
           csuid, trcn_registration_number, qualification, issuing_state,
           verification_status, verified_at, verified_by, notes, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (csuid) DO UPDATE SET
           trcn_registration_number = EXCLUDED.trcn_registration_number,
           qualification = EXCLUDED.qualification,
           issuing_state = EXCLUDED.issuing_state,
           verification_status = EXCLUDED.verification_status,
           verified_at = EXCLUDED.verified_at,
           verified_by = EXCLUDED.verified_by,
           notes = EXCLUDED.notes,
           updated_at = EXCLUDED.updated_at`,
        [
          row.csuid,
          row.trcnRegistrationNumber,
          row.qualification,
          row.issuingState,
          row.status,
          row.verifiedAt,
          row.verifiedBy,
          row.notes,
          row.createdAt,
          row.updatedAt
        ]
      );

      // 4. Upsert evidence & audit metadata into control_plane.trcn_verification_evidence
      await client.query(
        `INSERT INTO control_plane.trcn_verification_evidence (
           evidence_id, csuid, trcn_registration_number, verification_route,
           automated_regulator_api_verified, interim_verification_completed,
           partner_attestation_signed, status, correlation_id, idempotency_key,
           licence_expires_at, evidence_sha256, reverification_required,
           temporarily_unavailable, verified_at, verified_by, reviewer_actor_id,
           register_check_reference, reviewer_correlation_id, last_event_at,
           version, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
           $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
           $21, $22, $23
         )
         ON CONFLICT (csuid) DO UPDATE SET
           trcn_registration_number = EXCLUDED.trcn_registration_number,
           verification_route = EXCLUDED.verification_route,
           automated_regulator_api_verified = EXCLUDED.automated_regulator_api_verified,
           interim_verification_completed = EXCLUDED.interim_verification_completed,
           partner_attestation_signed = EXCLUDED.partner_attestation_signed,
           status = EXCLUDED.status,
           correlation_id = EXCLUDED.correlation_id,
           idempotency_key = COALESCE(EXCLUDED.idempotency_key, control_plane.trcn_verification_evidence.idempotency_key),
           licence_expires_at = EXCLUDED.licence_expires_at,
           evidence_sha256 = EXCLUDED.evidence_sha256,
           reverification_required = EXCLUDED.reverification_required,
           temporarily_unavailable = EXCLUDED.temporarily_unavailable,
           verified_at = EXCLUDED.verified_at,
           verified_by = EXCLUDED.verified_by,
           reviewer_actor_id = EXCLUDED.reviewer_actor_id,
           register_check_reference = EXCLUDED.register_check_reference,
           reviewer_correlation_id = EXCLUDED.reviewer_correlation_id,
           last_event_at = EXCLUDED.last_event_at,
           version = EXCLUDED.version,
           updated_at = EXCLUDED.updated_at`,
        [
          row.evidenceId,
          row.csuid,
          row.trcnRegistrationNumber,
          row.verificationRoute,
          row.automatedRegulatorApiVerified,
          row.interimVerificationCompleted,
          row.partnerAttestationSigned,
          row.status,
          row.correlationId,
          row.idempotencyKey,
          row.licenceExpiresAt,
          row.evidenceSha256,
          row.reverificationRequired,
          row.temporarilyUnavailable,
          row.verifiedAt,
          row.verifiedBy,
          row.reviewerActorId,
          row.registerCheckReference,
          row.reviewerCorrelationId,
          row.lastEventAt,
          nextVersion,
          row.createdAt,
          row.updatedAt
        ]
      );

      const saved = await client.query<Record<string, unknown>>(
        `${JOINED_SELECT_SQL} WHERE e.csuid = $1 LIMIT 1`,
        [row.csuid]
      );
      if (!saved.rows[0]) {
        throw new TrcnPersistenceConflictError(
          'TRCN_PERSISTENCE_UNAVAILABLE',
          'Failed to read back persisted TRCN verification record.',
          500
        );
      }
      return mapJoinedRow(saved.rows[0]);
    });
  }

  async applyWebhookUpdateTransactionally(input: {
    event: Omit<DurableTrcnWebhookEventRow, 'outcomeStatus' | 'processedAt'>;
    computeNextRecord: (current: DurableTrcnVerificationRow) => {
      apply: boolean;
      nextRow?: DurableTrcnVerificationRow;
    };
  }): Promise<{
    duplicate: boolean;
    outcomeStatus: 'applied' | 'ignored_stale' | 'rejected_not_found';
    record: DurableTrcnVerificationRow | null;
  }> {
    return withControlPlaneTransaction(this.pool, this.principalProvider(), async client => {
      // 1. Durable event_id deduplication guard
      const dupRes = await client.query<{ outcome_status: string }>(
        `SELECT outcome_status
         FROM control_plane.trcn_webhook_events
         WHERE event_id = $1
         FOR UPDATE`,
        [input.event.eventId]
      );
      if (dupRes.rows[0]) {
        const curRes = await client.query<Record<string, unknown>>(
          `${JOINED_SELECT_SQL} WHERE e.trcn_registration_number = $1 LIMIT 1`,
          [input.event.trcnRegistrationNumber]
        );
        return {
          duplicate: true,
          outcomeStatus: dupRes.rows[0].outcome_status as 'applied' | 'ignored_stale' | 'rejected_not_found',
          record: curRes.rows[0] ? mapJoinedRow(curRes.rows[0]) : null
        };
      }

      // 2. Lock current TRCN record by registration number
      const currentRes = await client.query<Record<string, unknown>>(
        `${JOINED_SELECT_SQL} WHERE e.trcn_registration_number = $1 FOR UPDATE OF e`,
        [input.event.trcnRegistrationNumber]
      );
      if (!currentRes.rows[0]) {
        await client.query(
          `INSERT INTO control_plane.trcn_webhook_events (
             event_id, trcn_registration_number, event_type, event_timestamp, payload_sha256, outcome_status
           ) VALUES ($1, $2, $3, $4, $5, 'rejected_not_found')`,
          [
            input.event.eventId,
            input.event.trcnRegistrationNumber,
            input.event.eventType,
            input.event.eventTimestamp,
            input.event.payloadSha256
          ]
        );
        return { duplicate: false, outcomeStatus: 'rejected_not_found', record: null };
      }

      const current = mapJoinedRow(currentRes.rows[0]);
      const decision = input.computeNextRecord(current);
      if (!decision.apply || !decision.nextRow) {
        await client.query(
          `INSERT INTO control_plane.trcn_webhook_events (
             event_id, trcn_registration_number, event_type, event_timestamp, payload_sha256, outcome_status
           ) VALUES ($1, $2, $3, $4, $5, 'ignored_stale')`,
          [
            input.event.eventId,
            input.event.trcnRegistrationNumber,
            input.event.eventType,
            input.event.eventTimestamp,
            input.event.payloadSha256
          ]
        );
        return { duplicate: false, outcomeStatus: 'ignored_stale', record: current };
      }

      const nextRow = decision.nextRow;
      const nextVersion = current.version + 1;

      await client.query(
        `UPDATE control_plane.teacher_trcn_verifications
         SET verification_status = $2,
             verified_at = $3,
             verified_by = $4,
             notes = $5,
             updated_at = $6
         WHERE csuid = $1`,
        [
          current.csuid,
          nextRow.status,
          nextRow.verifiedAt,
          nextRow.verifiedBy,
          nextRow.notes,
          nextRow.updatedAt
        ]
      );

      await client.query(
        `UPDATE control_plane.trcn_verification_evidence
         SET status = $2,
             automated_regulator_api_verified = $3,
             partner_attestation_signed = $4,
             reverification_required = $5,
             licence_expires_at = $6,
             evidence_sha256 = $7,
             verified_at = $8,
             verified_by = $9,
             last_event_at = $10,
             version = $11,
             updated_at = $12
         WHERE csuid = $1`,
        [
          current.csuid,
          nextRow.status,
          nextRow.automatedRegulatorApiVerified,
          nextRow.partnerAttestationSigned,
          nextRow.reverificationRequired,
          nextRow.licenceExpiresAt,
          nextRow.evidenceSha256,
          nextRow.verifiedAt,
          nextRow.verifiedBy,
          nextRow.lastEventAt,
          nextVersion,
          nextRow.updatedAt
        ]
      );

      await client.query(
        `INSERT INTO control_plane.trcn_webhook_events (
           event_id, trcn_registration_number, event_type, event_timestamp, payload_sha256, outcome_status
         ) VALUES ($1, $2, $3, $4, $5, 'applied')`,
        [
          input.event.eventId,
          input.event.trcnRegistrationNumber,
          input.event.eventType,
          input.event.eventTimestamp,
          input.event.payloadSha256
        ]
      );

      return {
        duplicate: false,
        outcomeStatus: 'applied',
        record: { ...nextRow, version: nextVersion }
      };
    });
  }

  async healthCheck(): Promise<{ healthy: boolean; storageKind: string }> {
    try {
      await this.pool.query('SELECT 1');
      return { healthy: true, storageKind: this.storageKind };
    } catch {
      return { healthy: false, storageKind: this.storageKind };
    }
  }
}

/**
 * Controlled in-memory durable repository strictly for unit/integration tests and local
 * non-production runs without PostgreSQL. Enforces the exact same uniqueness, idempotency,
 * optimistic version concurrency, and webhook replay semantics as PostgresTrcnDurableRepository.
 */
export class InMemoryTrcnDurableRepository implements TrcnDurableRepository {
  public readonly storageKind = 'in_memory_test_only' as const;
  private readonly rowsByCsuid = new Map<string, DurableTrcnVerificationRow>();
  private readonly csuidByRegNum = new Map<string, string>();
  private readonly csuidByIdempotencyKey = new Map<string, string>();
  private readonly webhookEvents = new Map<string, DurableTrcnWebhookEventRow>();
  private failAllWrites = false;

  setFailWritesForTest(fail: boolean): void {
    this.failAllWrites = fail;
  }

  async findByCsuid(csuid: string): Promise<DurableTrcnVerificationRow | null> {
    const row = this.rowsByCsuid.get(csuid);
    return row ? { ...row } : null;
  }

  async findByRegistrationNumber(regNum: string): Promise<DurableTrcnVerificationRow | null> {
    const csuid = this.csuidByRegNum.get(regNum);
    if (!csuid) return null;
    return this.findByCsuid(csuid);
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<DurableTrcnVerificationRow | null> {
    const csuid = this.csuidByIdempotencyKey.get(idempotencyKey);
    if (!csuid) return null;
    return this.findByCsuid(csuid);
  }

  async listPendingReviews(limit = 50): Promise<DurableTrcnVerificationRow[]> {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 200);
    return [...this.rowsByCsuid.values()]
      .filter(r => r.status === 'pending_review')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, safeLimit)
      .map(r => ({ ...r }));
  }

  async upsertAuthoritativeRecord(
    row: DurableTrcnVerificationRow,
    options?: { expectedVersion?: number | null }
  ): Promise<DurableTrcnVerificationRow> {
    if (this.failAllWrites) {
      throw new TrcnPersistenceConflictError(
        'TRCN_PERSISTENCE_UNAVAILABLE',
        'Simulated TRCN persistence failure.',
        503
      );
    }
    const existingOwner = this.csuidByRegNum.get(row.trcnRegistrationNumber);
    if (existingOwner && existingOwner !== row.csuid) {
      throw new TrcnPersistenceConflictError(
        'TRCN_DUPLICATE_REGISTRATION_NUMBER',
        'This TRCN registration number is already linked to another educator identity.',
        409
      );
    }

    const existing = this.rowsByCsuid.get(row.csuid) ?? null;
    const currentVersion = existing?.version ?? null;
    if (
      options?.expectedVersion !== undefined &&
      options.expectedVersion !== null &&
      currentVersion !== options.expectedVersion
    ) {
      throw new TrcnPersistenceConflictError(
        'TRCN_CONCURRENT_MODIFICATION',
        'TRCN verification record was modified concurrently by another review or request.',
        409
      );
    }

    // Release old registration number mapping if teacher resubmitted a corrected number
    if (existing && existing.trcnRegistrationNumber !== row.trcnRegistrationNumber) {
      this.csuidByRegNum.delete(existing.trcnRegistrationNumber);
    }

    const saved: DurableTrcnVerificationRow = {
      ...row,
      version: currentVersion === null ? 1 : currentVersion + 1
    };
    this.rowsByCsuid.set(saved.csuid, saved);
    this.csuidByRegNum.set(saved.trcnRegistrationNumber, saved.csuid);
    if (saved.idempotencyKey) {
      this.csuidByIdempotencyKey.set(saved.idempotencyKey, saved.csuid);
    }
    return { ...saved };
  }

  async applyWebhookUpdateTransactionally(input: {
    event: Omit<DurableTrcnWebhookEventRow, 'outcomeStatus' | 'processedAt'>;
    computeNextRecord: (current: DurableTrcnVerificationRow) => {
      apply: boolean;
      nextRow?: DurableTrcnVerificationRow;
    };
  }): Promise<{
    duplicate: boolean;
    outcomeStatus: 'applied' | 'ignored_stale' | 'rejected_not_found';
    record: DurableTrcnVerificationRow | null;
  }> {
    if (this.failAllWrites) {
      throw new TrcnPersistenceConflictError(
        'TRCN_PERSISTENCE_UNAVAILABLE',
        'Simulated TRCN persistence failure.',
        503
      );
    }
    const existingEvent = this.webhookEvents.get(input.event.eventId);
    if (existingEvent) {
      const current = await this.findByRegistrationNumber(input.event.trcnRegistrationNumber);
      return {
        duplicate: true,
        outcomeStatus: existingEvent.outcomeStatus,
        record: current
      };
    }

    const current = await this.findByRegistrationNumber(input.event.trcnRegistrationNumber);
    if (!current) {
      this.webhookEvents.set(input.event.eventId, {
        ...input.event,
        outcomeStatus: 'rejected_not_found',
        processedAt: new Date().toISOString()
      });
      return { duplicate: false, outcomeStatus: 'rejected_not_found', record: null };
    }

    const decision = input.computeNextRecord(current);
    if (!decision.apply || !decision.nextRow) {
      this.webhookEvents.set(input.event.eventId, {
        ...input.event,
        outcomeStatus: 'ignored_stale',
        processedAt: new Date().toISOString()
      });
      return { duplicate: false, outcomeStatus: 'ignored_stale', record: current };
    }

    const saved: DurableTrcnVerificationRow = {
      ...decision.nextRow,
      version: current.version + 1
    };
    this.rowsByCsuid.set(saved.csuid, saved);
    this.webhookEvents.set(input.event.eventId, {
      ...input.event,
      outcomeStatus: 'applied',
      processedAt: new Date().toISOString()
    });
    return { duplicate: false, outcomeStatus: 'applied', record: { ...saved } };
  }

  async healthCheck(): Promise<{ healthy: boolean; storageKind: string }> {
    return { healthy: !this.failAllWrites, storageKind: this.storageKind };
  }
}
