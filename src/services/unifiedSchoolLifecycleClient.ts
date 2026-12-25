/**
 * Typed frontend client for the Unified School Instance Provisioning (Mode A)
 * and Composition Upgrade (Mode B) Lifecycle API (`/api/v1/school-lifecycle/*`).
 */

import type {
  CanonicalInstanceCompositionRecord,
  UnifiedDryRunEvaluationResult,
  UnifiedLifecycleEventRecord,
  UnifiedLifecycleRunRecord,
  UnifiedSchoolLifecycleStatus
} from '../../packages/shared-types/src/unifiedSchoolLifecycle';
import { unifiedApiClient } from './unifiedApiClient';

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method || 'GET').toUpperCase();
  const parsedBody =
    typeof init.body === 'string' && init.body.trim().length > 0
      ? (JSON.parse(init.body) as Record<string, unknown>)
      : undefined;

  const res =
    method === 'POST'
      ? await unifiedApiClient.post<unknown>(path, parsedBody)
      : await unifiedApiClient.get<unknown>(path);

  if (!res.success) {
    throw new Error(res.error || `Lifecycle API request failed for ${path}.`);
  }
  return res as unknown as T;
}

export const unifiedSchoolLifecycleClient = {
  async listRuns(params?: {
    tenantId?: string;
    applicationInstanceId?: string;
    operationMode?: 'new_school_instance' | 'existing_instance_upgrade';
    unifiedStatus?: UnifiedSchoolLifecycleStatus;
  }): Promise<UnifiedLifecycleRunRecord[]> {
    const query = new URLSearchParams();
    if (params?.tenantId) query.set('tenantId', params.tenantId);
    if (params?.applicationInstanceId) query.set('applicationInstanceId', params.applicationInstanceId);
    if (params?.operationMode) query.set('operationMode', params.operationMode);
    if (params?.unifiedStatus) query.set('unifiedStatus', params.unifiedStatus);
    const qs = query.toString() ? `?${query.toString()}` : '';
    const res = await apiFetch<{ data: UnifiedLifecycleRunRecord[] }>(
      `/api/v1/school-lifecycle/runs${qs}`
    );
    return res.data ?? [];
  },

  async getRunDetails(runId: string): Promise<{
    run: UnifiedLifecycleRunRecord;
    events: UnifiedLifecycleEventRecord[];
    allMandatoryGatesPassed: boolean;
  }> {
    const res = await apiFetch<{
      data: UnifiedLifecycleRunRecord;
      events: UnifiedLifecycleEventRecord[];
      allMandatoryGatesPassed: boolean;
    }>(`/api/v1/school-lifecycle/runs/${encodeURIComponent(runId)}`);
    return {
      run: res.data,
      events: res.events ?? [],
      allMandatoryGatesPassed: Boolean(res.allMandatoryGatesPassed)
    };
  },

  async evaluateDryRun(body: Record<string, unknown>): Promise<UnifiedDryRunEvaluationResult> {
    const res = await apiFetch<{ data: UnifiedDryRunEvaluationResult }>(
      '/api/v1/school-lifecycle/evaluate',
      { method: 'POST', body: JSON.stringify(body) }
    );
    return res.data;
  },

  async submitModeARequest(body: Record<string, unknown>): Promise<UnifiedLifecycleRunRecord> {
    const res = await apiFetch<{ data: UnifiedLifecycleRunRecord }>(
      '/api/v1/school-lifecycle/requests',
      { method: 'POST', body: JSON.stringify(body) }
    );
    return res.data;
  },

  async requestModeBUpgrade(
    instanceId: string,
    body: Record<string, unknown>
  ): Promise<UnifiedLifecycleRunRecord> {
    const res = await apiFetch<{ data: UnifiedLifecycleRunRecord }>(
      `/api/v1/school-lifecycle/instances/${encodeURIComponent(instanceId)}/upgrades`,
      { method: 'POST', body: JSON.stringify(body) }
    );
    return res.data;
  },

  async approveRun(
    runId: string,
    body: { approved: boolean; reason: string; piamApprovalReference?: string }
  ): Promise<UnifiedLifecycleRunRecord> {
    const res = await apiFetch<{ data: UnifiedLifecycleRunRecord }>(
      `/api/v1/school-lifecycle/runs/${encodeURIComponent(runId)}/approve`,
      { method: 'POST', body: JSON.stringify(body) }
    );
    return res.data;
  },

  async executeRun(runId: string): Promise<UnifiedLifecycleRunRecord> {
    const res = await apiFetch<{ data: UnifiedLifecycleRunRecord }>(
      `/api/v1/school-lifecycle/runs/${encodeURIComponent(runId)}/execute`,
      { method: 'POST', body: JSON.stringify({}) }
    );
    return res.data;
  },

  async retryRun(runId: string): Promise<UnifiedLifecycleRunRecord> {
    const res = await apiFetch<{ data: UnifiedLifecycleRunRecord }>(
      `/api/v1/school-lifecycle/runs/${encodeURIComponent(runId)}/retry`,
      { method: 'POST', body: JSON.stringify({}) }
    );
    return res.data;
  },

  async activateRun(
    runId: string,
    body: {
      adminOwnerVerified: boolean;
      adminEmail: string;
      invitationDelivered: boolean;
      adminActivated?: boolean;
      verificationNotes?: string;
    }
  ): Promise<UnifiedLifecycleRunRecord> {
    const res = await apiFetch<{ data: UnifiedLifecycleRunRecord }>(
      `/api/v1/school-lifecycle/runs/${encodeURIComponent(runId)}/activate`,
      { method: 'POST', body: JSON.stringify(body) }
    );
    return res.data;
  },

  async rollbackRun(runId: string, reason: string): Promise<UnifiedLifecycleRunRecord> {
    const res = await apiFetch<{ data: UnifiedLifecycleRunRecord }>(
      `/api/v1/school-lifecycle/runs/${encodeURIComponent(runId)}/rollback`,
      { method: 'POST', body: JSON.stringify({ reason }) }
    );
    return res.data;
  },

  async getCompositionHistory(
    instanceId: string,
    tenantId?: string
  ): Promise<{
    activeComposition: CanonicalInstanceCompositionRecord | null;
    history: CanonicalInstanceCompositionRecord[];
  }> {
    const qs = tenantId ? `?tenantId=${encodeURIComponent(tenantId)}` : '';
    const res = await apiFetch<{
      data: {
        activeComposition: CanonicalInstanceCompositionRecord | null;
        history: CanonicalInstanceCompositionRecord[];
      };
    }>(`/api/v1/school-lifecycle/instances/${encodeURIComponent(instanceId)}/compositions${qs}`);
    return res.data;
  }
};
