/**
 * Browser API client for the School Intelligence Layer (SIL) (/api/v1/sil/*).
 *
 * Security boundaries:
 *  - Zero Gemini API keys or GCP credentials ever enter the browser.
 *  - Every call routes exclusively through the Unified Backend with the
 *    authenticated school session cookie or tenant Bearer token.
 *  - Zero server-side imports (preserves Siamese frontend separation).
 */

import type {
  SchoolSilConfiguration,
  SilAuditEventRecord,
  SilChatResponse,
  SilKnowledgeSourceId,
  SilModuleContextId,
  SilReadinessAssessment,
  SilRoleIntelligenceProfile,
  SilSchoolPreferences,
  SilUsageSummary
} from '../../packages/shared-types/src/schoolIntelligenceLayer';

export interface SilConfigResponse {
  readonly success: true;
  readonly config: SchoolSilConfiguration;
  readonly readiness: SilReadinessAssessment | null;
  readonly activeRoleProfile: SilRoleIntelligenceProfile;
  readonly canManageSettings: boolean;
  readonly allKnowledgeSources: readonly SilKnowledgeSourceId[];
  readonly platformControlledBoundaries: readonly string[];
}

export interface SilCapabilitiesResponse {
  readonly success: true;
  readonly configVersion: string;
  readonly role: string;
  readonly activeRoleProfile: SilRoleIntelligenceProfile;
  readonly canManageSettings: boolean;
}

export interface SilActionExecutionResponse {
  readonly executed: true;
  readonly actionId: string;
  readonly targetApi: string;
  readonly verifiedPermission: string;
  readonly auditEventId: string;
  readonly message: string;
}

export class SilClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'SilClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function buildHeaders(authToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  const trimmed = String(authToken || '').trim();
  if (trimmed) {
    headers.Authorization = `Bearer ${trimmed}`;
  }
  return headers;
}

async function parseJson<T>(res: Response): Promise<T> {
  const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new SilClientError(
      res.status,
      String(payload.code || 'SIL_REQUEST_FAILED'),
      String(payload.error || `Request failed (${res.status}).`),
      payload.details && typeof payload.details === 'object'
        ? (payload.details as Record<string, unknown>)
        : undefined
    );
  }
  return payload as T;
}

export const silClient = {
  async getConfig(authToken?: string | null): Promise<SilConfigResponse> {
    const res = await fetch('/api/v1/sil/config', {
      method: 'GET',
      credentials: 'include',
      headers: buildHeaders(authToken)
    });
    return parseJson<SilConfigResponse>(res);
  },

  async provision(
    input: { schoolName?: string; preferredDisplayName?: string },
    authToken?: string | null
  ): Promise<{ config: SchoolSilConfiguration; readiness: SilReadinessAssessment }> {
    const res = await fetch('/api/v1/sil/provision', {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders(authToken),
      body: JSON.stringify(input)
    });
    return parseJson<{ config: SchoolSilConfiguration; readiness: SilReadinessAssessment }>(res);
  },

  async getCapabilities(authToken?: string | null): Promise<SilCapabilitiesResponse> {
    const res = await fetch('/api/v1/sil/capabilities', {
      method: 'GET',
      credentials: 'include',
      headers: buildHeaders(authToken)
    });
    return parseJson<SilCapabilitiesResponse>(res);
  },

  async updateDisplayName(
    displayName: string,
    authToken?: string | null
  ): Promise<SchoolSilConfiguration> {
    const res = await fetch('/api/v1/sil/name', {
      method: 'PUT',
      credentials: 'include',
      headers: buildHeaders(authToken),
      body: JSON.stringify({ displayName })
    });
    const data = await parseJson<{ success: true; config: SchoolSilConfiguration }>(res);
    return data.config;
  },

  async updateSettings(
    input: {
      displayName?: string;
      enabledKnowledgeSources?: readonly SilKnowledgeSourceId[];
      preferences?: Partial<SilSchoolPreferences> & {
        optionalCapabilities?: Partial<SilSchoolPreferences['optionalCapabilities']>;
      };
    },
    authToken?: string | null
  ): Promise<SchoolSilConfiguration> {
    const res = await fetch('/api/v1/sil/settings', {
      method: 'PUT',
      credentials: 'include',
      headers: buildHeaders(authToken),
      body: JSON.stringify(input)
    });
    const data = await parseJson<{ success: true; config: SchoolSilConfiguration }>(res);
    return data.config;
  },

  async verifyReadiness(authToken?: string | null): Promise<SilReadinessAssessment> {
    const res = await fetch('/api/v1/sil/readiness/verify', {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders(authToken),
      body: JSON.stringify({})
    });
    const payload = (await res.json().catch(() => ({}))) as {
      readiness?: SilReadinessAssessment;
      code?: string;
      error?: string;
    };
    if ((res.ok || res.status === 422) && payload.readiness) {
      return payload.readiness;
    }
    throw new SilClientError(
      res.status,
      String(payload.code || 'SIL_READINESS_FAILED'),
      String(payload.error || 'Could not verify SIL readiness.')
    );
  },

  async getUsage(authToken?: string | null): Promise<SilUsageSummary> {
    const res = await fetch('/api/v1/sil/usage', {
      method: 'GET',
      credentials: 'include',
      headers: buildHeaders(authToken)
    });
    const data = await parseJson<{ success: true; usage: SilUsageSummary }>(res);
    return data.usage;
  },

  async getAuditEvents(authToken?: string | null, limit = 40): Promise<SilAuditEventRecord[]> {
    const res = await fetch(`/api/v1/sil/audit?limit=${encodeURIComponent(String(limit))}`, {
      method: 'GET',
      credentials: 'include',
      headers: buildHeaders(authToken)
    });
    const data = await parseJson<{ success: true; events: SilAuditEventRecord[] }>(res);
    return data.events;
  },

  async sendChatMessage(
    input: {
      message: string;
      moduleContext?: SilModuleContextId;
      conversationId?: string;
      inputChannel?: 'text' | 'voice_transcript';
      requestedWardId?: string;
    },
    authToken?: string | null
  ): Promise<SilChatResponse> {
    const res = await fetch('/api/v1/sil/chat', {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders(authToken),
      body: JSON.stringify(input)
    });
    const data = await parseJson<{ success: true; response: SilChatResponse }>(res);
    return data.response;
  },

  async executeAuthorizedAction(
    input: {
      actionId: string;
      confirmed: boolean;
      parameters?: Record<string, unknown>;
    },
    authToken?: string | null
  ): Promise<SilActionExecutionResponse> {
    const res = await fetch('/api/v1/sil/actions/execute', {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders(authToken),
      body: JSON.stringify(input)
    });
    const data = await parseJson<{ success: true; result: SilActionExecutionResponse }>(res);
    return data.result;
  }
};
