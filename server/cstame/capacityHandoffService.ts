import { randomUUID } from 'node:crypto';
import type { DatabasePool } from '../db/postgres';
import { inTransaction } from '../db/postgres';
import { applyControlPlaneContextIfConfigured } from '../db/tenantContext';
import type { CsTameCapacityRecommendationRecord } from '../../packages/shared-types/src/fourUnitIntegration';
import { DEFAULT_PLATFORM_ID } from './policyEngine';

export class CsTameCapacityHandoffError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'CsTameCapacityHandoffError';
  }
}

function mapRecommendationRow(row: Record<string, unknown>): CsTameCapacityRecommendationRecord {
  return {
    id: String(row.id),
    platformId: String(row.platform_id || DEFAULT_PLATFORM_ID),
    tenantId: String(row.tenant_id),
    applicationInstanceId: row.application_instance_id ? String(row.application_instance_id) : null,
    serviceId: String(row.service_id),
    capabilityId: String(row.capability_id),
    recommendationType: row.recommendation_type as CsTameCapacityRecommendationRecord['recommendationType'],
    severity: row.severity as CsTameCapacityRecommendationRecord['severity'],
    rationale: String(row.rationale),
    observedMetrics: (row.observed_metrics_json && typeof row.observed_metrics_json === 'object'
      ? row.observed_metrics_json
      : {}) as Record<string, unknown>,
    recommendedAction: (row.recommended_action_json && typeof row.recommended_action_json === 'object'
      ? row.recommended_action_json
      : {}) as Record<string, unknown>,
    handoffStatus: row.handoff_status as CsTameCapacityRecommendationRecord['handoffStatus'],
    csiimePlanId: row.csiime_plan_id ? String(row.csiime_plan_id) : null,
    reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewedAt: row.reviewed_at ? new Date(String(row.reviewed_at)).toISOString() : null,
    createdAt: new Date(row.created_at ? String(row.created_at) : Date.now()).toISOString(),
    updatedAt: new Date(row.updated_at ? String(row.updated_at) : Date.now()).toISOString()
  };
}

/**
 * Auditable CS-TAME -> CS-IIME Capacity Expansion Recommendation Contract (Unit 3.7).
 *
 * Strict authority boundary:
 *  - CS-TAME governs traffic, monitors utilization/noisy-neighbours, and emits auditable
 *    capacity-expansion recommendations keyed by the 5-dimensional enforcement identity:
 *    `platform_id : tenant_id : application_instance_id : service_id : capability_id`.
 *  - CS-TAME NEVER directly mutates or provisions infrastructure.
 *  - CS-IIME reviews, plans, authorizes, and executes approved infrastructure changes.
 */
export class CsTameToCsIimeCapacityHandoffService {
  constructor(private readonly pool: DatabasePool) {}

  async emitCapacityRecommendation(input: {
    platformId?: string;
    tenantId: string;
    applicationInstanceId?: string | null;
    serviceId: string;
    capabilityId: string;
    recommendationType: CsTameCapacityRecommendationRecord['recommendationType'];
    severity: CsTameCapacityRecommendationRecord['severity'];
    rationale: string;
    observedMetrics: Record<string, unknown>;
    recommendedAction: Record<string, unknown>;
  }): Promise<CsTameCapacityRecommendationRecord> {
    if (!input.tenantId?.trim() || !input.serviceId?.trim() || !input.capabilityId?.trim() || !input.rationale?.trim()) {
      throw new CsTameCapacityHandoffError(
        'VALIDATION_FAILED',
        'tenantId, serviceId, capabilityId, and rationale are required for CS-TAME capacity recommendations.',
        400
      );
    }

    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, 'cstame-capacity-emitter');
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO production.cstame_capacity_recommendations (
           id, platform_id, tenant_id, application_instance_id, service_id, capability_id,
           recommendation_type, severity, rationale, observed_metrics_json,
           recommended_action_json, handoff_status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, 'pending_csiime_review')
         RETURNING *`,
        [
          randomUUID(),
          input.platformId || DEFAULT_PLATFORM_ID,
          input.tenantId.trim(),
          input.applicationInstanceId ?? null,
          input.serviceId.trim(),
          input.capabilityId.trim(),
          input.recommendationType,
          input.severity,
          input.rationale.trim(),
          JSON.stringify(input.observedMetrics ?? {}),
          JSON.stringify(input.recommendedAction ?? {})
        ]
      );
      return mapRecommendationRow(res.rows[0]);
    });
  }

  /**
   * Called strictly by CS-IIME / authorized platform governance to ingest and bind a CS-TAME
   * capacity recommendation to a governed CS-IIME execution plan.
   */
  async reviewRecommendationInCsIime(input: {
    recommendationId: string;
    decision: 'accepted_by_csiime' | 'planned_in_csiime' | 'rejected';
    reviewerIdentity: string;
    csiimePlanId?: string | null;
  }): Promise<CsTameCapacityRecommendationRecord> {
    if (!input.reviewerIdentity?.trim()) {
      throw new CsTameCapacityHandoffError('VALIDATION_FAILED', 'Reviewer identity is required.', 400);
    }
    if (input.decision === 'planned_in_csiime' && !input.csiimePlanId?.trim()) {
      throw new CsTameCapacityHandoffError(
        'CSIIME_PLAN_REQUIRED',
        'A governed CS-IIME execution plan ID is required when marking a recommendation planned.',
        400
      );
    }

    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, input.reviewerIdentity);
      const res = await client.query<Record<string, unknown>>(
        `UPDATE production.cstame_capacity_recommendations
         SET handoff_status = $2,
             csiime_plan_id = COALESCE($3, csiime_plan_id),
             reviewed_by = $4,
             reviewed_at = now(),
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          input.recommendationId,
          input.decision,
          input.csiimePlanId ?? null,
          input.reviewerIdentity.trim()
        ]
      );
      if (!res.rows[0]) {
        throw new CsTameCapacityHandoffError('RECOMMENDATION_NOT_FOUND', 'CS-TAME capacity recommendation not found.', 404);
      }
      return mapRecommendationRow(res.rows[0]);
    });
  }

  async listRecommendations(filters?: {
    tenantId?: string;
    handoffStatus?: CsTameCapacityRecommendationRecord['handoffStatus'];
  }): Promise<CsTameCapacityRecommendationRecord[]> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, 'cstame-capacity-list');
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filters?.tenantId) {
        params.push(filters.tenantId);
        clauses.push(`tenant_id = $${params.length}`);
      }
      if (filters?.handoffStatus) {
        params.push(filters.handoffStatus);
        clauses.push(`handoff_status = $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.cstame_capacity_recommendations ${where} ORDER BY created_at DESC LIMIT 100`,
        params
      );
      return res.rows.map(mapRecommendationRow);
    });
  }
}
