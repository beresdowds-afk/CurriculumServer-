/**
 * CS-SCME Browser Administration Plane API Client
 *
 * Security invariant:
 *  - Communicates exclusively with `/api/v1/scme/*` using authenticated session cookies / headers.
 *  - NEVER caches or persists secret values in localStorage, sessionStorage, or telemetry.
 */

export interface ScmeReadinessData {
  service: 'curriculum-scme';
  runtimeServiceAccount: string;
  gcpProjectId: string;
  gcpRegion: string;
  overallStatus: 'ready' | 'degraded' | 'not_ready';
  evaluatedAt: string;
  components: Record<string, { status: 'ready' | 'degraded' | 'not_configured'; detail: string }>;
  integrationsRegistered: number;
  activeCredentials: number;
}

export interface ScmeCredentialItem {
  id: string;
  credentialName: string;
  displayName: string;
  credentialType: string;
  ownerClassification: 'PLATFORM' | 'APPLICATION' | 'TENANT' | 'INFRASTRUCTURE' | 'INTEGRATION';
  ownerIdentifier: string;
  ownerTeam: string;
  tenantId: string | null;
  consumingServices: string[];
  environment: 'DEVELOPMENT' | 'STAGING' | 'PRODUCTION';
  storageBackend: string;
  secretResourceRef: string;
  activeVersionId: string | null;
  activeVersionNumber: number;
  previousVersionId: string | null;
  status: string;
  lifecycleStage: string;
  rotationPolicyId: string | null;
  originMode: string;
  purpose: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastValidatedAt: string | null;
  lastRotatedAt: string | null;
  lastAccessedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  revocationReason: string | null;
}

export interface ScmeVersionItem {
  id: string;
  versionNumber: number;
  backendVersionRef: string;
  storageBackend: string;
  keyVersionOrKmsRef: string | null;
  checksumSha256: string;
  status: string;
  createdBy: string;
  createdAt: string;
  validatedAt: string | null;
  activatedAt: string | null;
  retiredAt: string | null;
  overlapExpiresAt: string | null;
}

export interface ScmeOperationItem {
  id: string;
  credentialId: string;
  operationType: string;
  status: string;
  actor: string;
  actorRole: string;
  piamApprovalId: string | null;
  correlationId: string;
  startedAt: string;
  completedAt: string | null;
  summary: string;
  errorCode: string | null;
}

export interface ScmeAccessPolicyItem {
  id: string;
  policyName: string;
  consumingService: string;
  workloadIdentity: string;
  credentialId: string | null;
  ownerClassification: string;
  tenantId: string | null;
  environment: string;
  allowedPurposes: string[];
  requirePiam: boolean;
  maxLeaseSeconds: number;
  active: boolean;
  createdAt: string;
}

export interface ScmeRotationPolicyItem {
  id: string;
  policyName: string;
  credentialType: string;
  environment: string;
  rotationIntervalDays: number;
  overlapWindowSeconds: number;
  strategy: string;
  requirePiamApproval: boolean;
  requireProviderValidation: boolean;
}

export interface ScmeIntegrationItem {
  id: string;
  serviceName: string;
  displayName: string;
  workloadIdentity: string;
  allowedEnvironments: string[];
  allowedClassifications: string[];
  credentialTypes: string[];
  keylessOnly: boolean;
  status: string;
  adapterMode: string;
  notes?: string;
}

export interface ScmeSecurityAlertItem {
  id: string;
  alertType: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  credentialId: string | null;
  credentialName: string | null;
  tenantId: string | null;
  environment: string | null;
  actorOrWorkload: string;
  message: string;
  correlationId: string;
  createdAt: string;
}

export interface ScmeAuditEventItem {
  id: string;
  timestamp: string;
  actor: string;
  actorRole: string;
  action: string;
  target: string;
  result: string;
  outcome?: string;
  details: string;
  correlationId?: string;
  sequenceNumber?: number;
  entryHash?: string;
}

async function scmeFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = typeof window !== 'undefined' ? window.sessionStorage.getItem('curriculum_admin_token') : null;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  };
  const response = await fetch(`/api/v1/scme${path}`, {
    ...init,
    credentials: 'include',
    headers: {
      ...headers,
      ...(init?.headers as Record<string, string> | undefined)
    }
  });
  const body = await response.json().catch(() => ({ success: false, error: `HTTP ${response.status}` }));
  if (!response.ok || body.success === false) {
    throw new Error(body.error || `CS-SCME request failed (${response.status})`);
  }
  return body.data as T;
}

export const scmeClient = {
  getReadiness: () => scmeFetch<ScmeReadinessData>('/readiness'),
  listCredentials: (params?: Record<string, string>) => {
    const qs = params ? `?${new URLSearchParams(params).toString()}` : '';
    return scmeFetch<ScmeCredentialItem[]>(`/credentials${qs}`);
  },
  getCredentialDetail: (id: string) =>
    scmeFetch<{ credential: ScmeCredentialItem; versions: ScmeVersionItem[]; recentOperations: ScmeOperationItem[] }>(
      `/credentials/${encodeURIComponent(id)}`
    ),
  registerCredential: (payload: Record<string, unknown>) =>
    scmeFetch<{ credential: ScmeCredentialItem; version: ScmeVersionItem; operation: ScmeOperationItem }>(
      '/credentials',
      { method: 'POST', body: JSON.stringify(payload) }
    ),
  validateCredential: (id: string) =>
    scmeFetch<{ credential: ScmeCredentialItem; valid: boolean; summary: string }>(
      `/credentials/${encodeURIComponent(id)}/validate`,
      { method: 'POST', body: JSON.stringify({}) }
    ),
  activateCredential: (id: string) =>
    scmeFetch<ScmeCredentialItem>(`/credentials/${encodeURIComponent(id)}/activate`, {
      method: 'POST',
      body: JSON.stringify({})
    }),
  rotateCredential: (id: string, payload: Record<string, unknown>) =>
    scmeFetch<Record<string, unknown>>(`/credentials/${encodeURIComponent(id)}/rotate`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  rollbackCredential: (id: string, payload: Record<string, unknown>) =>
    scmeFetch<Record<string, unknown>>(`/credentials/${encodeURIComponent(id)}/rollback`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  suspendCredential: (id: string, reason: string) =>
    scmeFetch<ScmeCredentialItem>(`/credentials/${encodeURIComponent(id)}/suspend`, {
      method: 'POST',
      body: JSON.stringify({ reason })
    }),
  revokeCredential: (id: string, payload: Record<string, unknown>) =>
    scmeFetch<Record<string, unknown>>(`/credentials/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  listIntegrations: () => scmeFetch<ScmeIntegrationItem[]>('/integrations'),
  listAccessPolicies: () => scmeFetch<ScmeAccessPolicyItem[]>('/access-policies'),
  createAccessPolicy: (payload: Record<string, unknown>) =>
    scmeFetch<ScmeAccessPolicyItem>('/access-policies', { method: 'POST', body: JSON.stringify(payload) }),
  listRotationPolicies: () => scmeFetch<ScmeRotationPolicyItem[]>('/rotation-policies'),
  listAuditEvents: (limit = 100) => scmeFetch<ScmeAuditEventItem[]>(`/audit-events?limit=${limit}`),
  listSecurityAlerts: () => scmeFetch<ScmeSecurityAlertItem[]>('/security-alerts'),
  listOperations: (limit = 100) => scmeFetch<ScmeOperationItem[]>(`/operations?limit=${limit}`)
};
