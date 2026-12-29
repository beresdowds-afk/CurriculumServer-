import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { TenantProvisioningContract } from './tenantDatabaseProvisioner';

export type PiamVerificationStatus =
  | 'verified'
  | 'unavailable'
  | 'pending'
  | 'rejected'
  | 'expired'
  | 'revoked'
  | 'cancelled'
  | 'reused'
  | 'invalid';

export const PIAM_VERIFICATION_STATUSES: readonly PiamVerificationStatus[] = [
  'verified', 'unavailable', 'pending', 'rejected', 'expired', 'revoked', 'cancelled', 'reused', 'invalid'
];

export type PiamVerificationOperation =
  | 'tenant_database_storage_provisioning'
  | 'csiime_governed_execution'
  | 'scme_privileged_operation';

export type PiamOperationRiskClass = 'low' | 'medium' | 'high' | 'critical';

export type PiamGovernanceAction =
  | 'health_check'
  | 'read_only_inspection'
  | 'compatibility_evaluation'
  | 'audit_export_read'
  | 'configuration_update'
  | 'feature_bundle_rollout'
  | 'schema_migration_check'
  | 'tenant_database_storage_provisioning'
  | 'production_deployment_mutation'
  | 'payment_gateway_onboarding'
  | 'secret_rotation_privileged'
  | 'scme_secret_revocation_emergency'
  | 'scme_policy_mutation'
  | 'create_gcp_project'
  | 'tenant_dedicated_project_provision'
  | 'destructive_operation'
  | 'decommission'
  | 'iam_policy_change'
  | 'billing_account_mutation'
  | 'csiime_governed_execution';

export interface PiamOperationRiskDecision {
  readonly action: PiamGovernanceAction;
  readonly riskClass: PiamOperationRiskClass;
  readonly requiresHumanPiamApproval: boolean;
  readonly requiresSeparationOfDuties: boolean;
  readonly requiresSingleUseConsumption: boolean;
  readonly requiresMfaAssurance: boolean;
  readonly maxApprovalTtlSeconds: number;
  readonly reason: string;
}

/**
 * Declarative operation-risk classification policy (CS-PROD-03).
 *
 * High-risk and critical privileged operations strictly require independent human PIAM
 * verification, requester/approver separation of duties, MFA assurance, and single-use
 * atomic consumption. Routine non-privileged read/health/compatibility operations do NOT
 * force human approval.
 */
export const PIAM_OPERATION_RISK_POLICY: Readonly<Record<PiamGovernanceAction, Omit<PiamOperationRiskDecision, 'action'>>> = Object.freeze({
  health_check: {
    riskClass: 'low',
    requiresHumanPiamApproval: false,
    requiresSeparationOfDuties: false,
    requiresSingleUseConsumption: false,
    requiresMfaAssurance: false,
    maxApprovalTtlSeconds: 0,
    reason: 'Routine non-privileged health check does not require human PIAM approval.'
  },
  read_only_inspection: {
    riskClass: 'low',
    requiresHumanPiamApproval: false,
    requiresSeparationOfDuties: false,
    requiresSingleUseConsumption: false,
    requiresMfaAssurance: false,
    maxApprovalTtlSeconds: 0,
    reason: 'Routine read-only inspection does not mutate infrastructure or require human PIAM approval.'
  },
  compatibility_evaluation: {
    riskClass: 'low',
    requiresHumanPiamApproval: false,
    requiresSeparationOfDuties: false,
    requiresSingleUseConsumption: false,
    requiresMfaAssurance: false,
    maxApprovalTtlSeconds: 0,
    reason: 'Read-only feature/application compatibility evaluation requires no human PIAM approval.'
  },
  audit_export_read: {
    riskClass: 'low',
    requiresHumanPiamApproval: false,
    requiresSeparationOfDuties: false,
    requiresSingleUseConsumption: false,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 0,
    reason: 'Read-only audit export requires authenticated MFA session without human PIAM approval.'
  },
  configuration_update: {
    riskClass: 'medium',
    requiresHumanPiamApproval: false,
    requiresSeparationOfDuties: false,
    requiresSingleUseConsumption: false,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 0,
    reason: 'Standard non-privileged tenant configuration update requires MFA-authenticated authorization.'
  },
  feature_bundle_rollout: {
    riskClass: 'medium',
    requiresHumanPiamApproval: false,
    requiresSeparationOfDuties: false,
    requiresSingleUseConsumption: false,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 0,
    reason: 'Standard tenant feature bundle rollout within approved boundary requires MFA authorization.'
  },
  schema_migration_check: {
    riskClass: 'medium',
    requiresHumanPiamApproval: false,
    requiresSeparationOfDuties: false,
    requiresSingleUseConsumption: false,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 0,
    reason: 'Non-mutating schema migration status check requires no human PIAM approval.'
  },
  tenant_database_storage_provisioning: {
    riskClass: 'high',
    requiresHumanPiamApproval: true,
    requiresSeparationOfDuties: true,
    requiresSingleUseConsumption: true,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 900,
    reason: 'Provisioning tenant database or storage infrastructure requires independent human PIAM approval.'
  },
  production_deployment_mutation: {
    riskClass: 'high',
    requiresHumanPiamApproval: true,
    requiresSeparationOfDuties: true,
    requiresSingleUseConsumption: true,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 900,
    reason: 'Production deployment infrastructure mutations require independent human PIAM approval.'
  },
  payment_gateway_onboarding: {
    riskClass: 'high',
    requiresHumanPiamApproval: true,
    requiresSeparationOfDuties: true,
    requiresSingleUseConsumption: true,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 900,
    reason: 'Financial payment gateway onboarding requires independent human PIAM approval.'
  },
  secret_rotation_privileged: {
    riskClass: 'high',
    requiresHumanPiamApproval: true,
    requiresSeparationOfDuties: true,
    requiresSingleUseConsumption: true,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 600,
    reason: 'Privileged platform secret rotation requires independent human PIAM approval.'
  },
  scme_secret_revocation_emergency: {
    riskClass: 'critical',
    requiresHumanPiamApproval: true,
    requiresSeparationOfDuties: true,
    requiresSingleUseConsumption: true,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 300,
    reason: 'Permanent or emergency secret revocation strictly requires independent human PIAM approval.'
  },
  scme_policy_mutation: {
    riskClass: 'high',
    requiresHumanPiamApproval: true,
    requiresSeparationOfDuties: true,
    requiresSingleUseConsumption: true,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 600,
    reason: 'Modifying CS-SCME workload credential access policies requires independent human PIAM approval.'
  },
  create_gcp_project: {
    riskClass: 'critical',
    requiresHumanPiamApproval: true,
    requiresSeparationOfDuties: true,
    requiresSingleUseConsumption: true,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 600,
    reason: 'Creating a new GCP project is critical and strictly requires independent human PIAM approval.'
  },
  tenant_dedicated_project_provision: {
    riskClass: 'critical',
    requiresHumanPiamApproval: true,
    requiresSeparationOfDuties: true,
    requiresSingleUseConsumption: true,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 600,
    reason: 'Provisioning a dedicated customer GCP project requires independent human PIAM approval.'
  },
  destructive_operation: {
    riskClass: 'critical',
    requiresHumanPiamApproval: true,
    requiresSeparationOfDuties: true,
    requiresSingleUseConsumption: true,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 300,
    reason: 'Destructive infrastructure operations strictly require short-lived human PIAM approval.'
  },
  decommission: {
    riskClass: 'critical',
    requiresHumanPiamApproval: true,
    requiresSeparationOfDuties: true,
    requiresSingleUseConsumption: true,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 300,
    reason: 'Resource decommissioning strictly requires short-lived human PIAM approval.'
  },
  iam_policy_change: {
    riskClass: 'critical',
    requiresHumanPiamApproval: true,
    requiresSeparationOfDuties: true,
    requiresSingleUseConsumption: true,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 600,
    reason: 'IAM policy and identity privilege mutations strictly require independent human PIAM approval.'
  },
  billing_account_mutation: {
    riskClass: 'critical',
    requiresHumanPiamApproval: true,
    requiresSeparationOfDuties: true,
    requiresSingleUseConsumption: true,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 600,
    reason: 'Cloud billing account mutations strictly require independent human PIAM approval.'
  },
  csiime_governed_execution: {
    riskClass: 'critical',
    requiresHumanPiamApproval: true,
    requiresSeparationOfDuties: true,
    requiresSingleUseConsumption: true,
    requiresMfaAssurance: true,
    maxApprovalTtlSeconds: 900,
    reason: 'CS-IIME governed Path B infrastructure dispatch strictly requires independent human PIAM approval.'
  }
});

/**
 * Evaluates whether an operation requires human PIAM approval based on its declared
 * action classification and optional escalation flags (e.g. destructive or cross-tenant).
 * Unknown actions fail closed to `critical` with mandatory human PIAM approval.
 */
export function evaluatePiamApprovalRequirement(input: {
  action: PiamGovernanceAction | string;
  destructive?: boolean;
  crossTenant?: boolean;
  escalatedToPrivileged?: boolean;
}): PiamOperationRiskDecision {
  const rawAction = String(input.action || '').trim();
  const entry = (PIAM_OPERATION_RISK_POLICY as Record<string, Omit<PiamOperationRiskDecision, 'action'> | undefined>)[rawAction];
  if (!entry) {
    return {
      action: 'csiime_governed_execution',
      riskClass: 'critical',
      requiresHumanPiamApproval: true,
      requiresSeparationOfDuties: true,
      requiresSingleUseConsumption: true,
      requiresMfaAssurance: true,
      maxApprovalTtlSeconds: 600,
      reason: `Unclassified operation '${rawAction || 'unknown'}' fails closed and requires human PIAM approval.`
    };
  }
  if (input.destructive) {
    return {
      action: rawAction as PiamGovernanceAction,
      riskClass: 'critical',
      requiresHumanPiamApproval: true,
      requiresSeparationOfDuties: true,
      requiresSingleUseConsumption: true,
      requiresMfaAssurance: true,
      maxApprovalTtlSeconds: 300,
      reason: `Operation '${rawAction}' marked destructive escalates to critical and requires human PIAM approval.`
    };
  }
  if (input.crossTenant || input.escalatedToPrivileged) {
    return {
      action: rawAction as PiamGovernanceAction,
      riskClass: entry.riskClass === 'critical' ? 'critical' : 'high',
      requiresHumanPiamApproval: true,
      requiresSeparationOfDuties: true,
      requiresSingleUseConsumption: true,
      requiresMfaAssurance: true,
      maxApprovalTtlSeconds: entry.maxApprovalTtlSeconds > 0 ? entry.maxApprovalTtlSeconds : 600,
      reason: `Operation '${rawAction}' escalated (${input.crossTenant ? 'cross-tenant' : 'privileged'}) and requires human PIAM approval.`
    };
  }
  return {
    action: rawAction as PiamGovernanceAction,
    ...entry
  };
}

export interface PiamVerificationRequest {
  approvalId: string;
  contractHash: string;
  contract: TenantProvisioningContract;
  operation: PiamVerificationOperation;
  requesterIdentity?: string;
  schoolId?: string | null;
  region?: string;
  authorizationPolicyHash?: string;
  /** Canonical SHA-256 hash binding exact target operations, resources, and project scope. */
  operationScopeHash?: string;
  /** Optional explicit target resource identifier bound to the approval. */
  targetResource?: string;
  /** Optional explicit list of scopes requested for execution (cannot exceed approvedScopes). */
  requestedScopes?: readonly string[];
  /** Optional operation risk class for explicit authority policy validation. */
  riskClass?: PiamOperationRiskClass;
  /** When true, assertPiamApprovalMatchesContract fails closed if result.expiresAt is absent. */
  requireExplicitExpiry?: boolean;
}

export interface PiamVerificationResult {
  status: PiamVerificationStatus;
  verifier?: string;
  approvalId?: string;
  contractHash?: string;
  operationScopeHash?: string;
  targetResource?: string;
  approvedScopes?: readonly string[];
  requestNonce?: string;
  tenantId?: string;
  schoolId?: string | null;
  applicationInstanceId?: string;
  operation?: PiamVerificationRequest['operation'];
  targetProjectId?: string | null;
  region?: string;
  approverIdentity?: string;
  authenticationAssurance?: 'mfa_verified';
  requesterApproverSeparated?: boolean;
  consumed?: boolean;
  revoked?: boolean;
  issuedAt?: string;
  expiresAt?: string;
  evidenceReference?: string;
  evidenceHash?: string;
  reason?: string;
}

export interface PiamHealthCheckResult {
  configured: boolean;
  reachable: boolean;
  authenticated?: boolean;
  verifier: string;
  detail: string;
  checkedAt?: string;
}

export function validatePiamVerificationRequest(request: PiamVerificationRequest): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  if (!request || typeof request !== 'object') {
    return { valid: false, errors: ['PIAM_REQUEST_OBJECT_REQUIRED'] };
  }
  if (!request.approvalId || typeof request.approvalId !== 'string' || !request.approvalId.trim()) {
    errors.push('PIAM_APPROVAL_ID_REQUIRED');
  }
  if (!request.contractHash || !/^[0-9a-f]{64}$/i.test(request.contractHash)) {
    errors.push('PIAM_CONTRACT_HASH_INVALID');
  }
  if (
    request.operation !== 'tenant_database_storage_provisioning' &&
    request.operation !== 'csiime_governed_execution' &&
    request.operation !== 'scme_privileged_operation'
  ) {
    errors.push('PIAM_OPERATION_INVALID');
  }
  if (!request.contract || typeof request.contract !== 'object') {
    errors.push('PIAM_CONTRACT_REQUIRED');
  } else {
    if (!request.contract.tenantId?.trim()) errors.push('PIAM_CONTRACT_TENANT_REQUIRED');
    if (!request.contract.applicationInstanceId?.trim()) errors.push('PIAM_CONTRACT_INSTANCE_REQUIRED');
    if (!request.contract.contractId?.trim()) errors.push('PIAM_CONTRACT_ID_REQUIRED');
  }
  if (request.operationScopeHash !== undefined && !/^[0-9a-f]{64}$/i.test(request.operationScopeHash)) {
    errors.push('PIAM_OPERATION_SCOPE_HASH_INVALID');
  }
  if (request.requestedScopes !== undefined) {
    if (!Array.isArray(request.requestedScopes) || request.requestedScopes.some(s => typeof s !== 'string' || !s.trim())) {
      errors.push('PIAM_REQUESTED_SCOPES_INVALID');
    }
  }
  return { valid: errors.length === 0, errors };
}

export function validatePiamVerificationResponse(raw: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['PIAM_RESPONSE_OBJECT_REQUIRED'] };
  }
  const obj = raw as Record<string, unknown>;
  const status = typeof obj.status === 'string' ? obj.status.trim() : '';
  if (!PIAM_VERIFICATION_STATUSES.includes(status as PiamVerificationStatus)) {
    errors.push('PIAM_RESPONSE_STATUS_INVALID');
  }
  if (obj.expiresAt !== undefined && obj.expiresAt !== null) {
    if (typeof obj.expiresAt !== 'string' || !Number.isFinite(Date.parse(obj.expiresAt))) {
      errors.push('PIAM_RESPONSE_EXPIRES_AT_INVALID');
    }
  }
  if (obj.approvedScopes !== undefined) {
    if (!Array.isArray(obj.approvedScopes) || obj.approvedScopes.some(s => typeof s !== 'string' || !s.trim())) {
      errors.push('PIAM_RESPONSE_APPROVED_SCOPES_INVALID');
    }
  }
  if (status === 'verified') {
    if (typeof obj.approverIdentity !== 'string' || !obj.approverIdentity.trim()) {
      errors.push('PIAM_RESPONSE_APPROVER_REQUIRED');
    }
    if (typeof obj.evidenceReference !== 'string' || !obj.evidenceReference.trim()) {
      errors.push('PIAM_RESPONSE_EVIDENCE_REF_REQUIRED');
    }
    if (typeof obj.evidenceHash !== 'string' || !/^[0-9a-f]{64}$/.test(obj.evidenceHash)) {
      errors.push('PIAM_RESPONSE_EVIDENCE_HASH_INVALID');
    }
  }
  return { valid: errors.length === 0, errors };
}

export interface PiamApprovalConsumptionRecord {
  approvalId: string;
  contractHash: string;
  operation: PiamVerificationOperation;
  operationScopeHash?: string | null;
  tenantId: string;
  applicationInstanceId: string;
  targetProjectId: string | null;
  region: string;
  requesterIdentity: string;
  approverIdentity: string;
  verifier: string;
  evidenceReference: string;
  evidenceHash: string;
  expiresAt?: string | null;
  consumedAt: string;
  metadata?: Record<string, unknown>;
}

export type PiamConsumptionOutcome =
  | { readonly consumed: true; readonly record: PiamApprovalConsumptionRecord }
  | { readonly consumed: false; readonly reason: 'ALREADY_CONSUMED'; readonly existing: PiamApprovalConsumptionRecord };

/**
 * Durable server-side approval consumption store.
 * Guarantees single-use enforcement across replicas and restarts via atomic unique-key insert.
 */
export interface PiamApprovalConsumptionStore {
  recordConsumptionAtomically(record: PiamApprovalConsumptionRecord): Promise<PiamConsumptionOutcome>;
  getConsumption(approvalId: string): Promise<PiamApprovalConsumptionRecord | null>;
}

export class InMemoryPiamApprovalConsumptionStore implements PiamApprovalConsumptionStore {
  private readonly records = new Map<string, PiamApprovalConsumptionRecord>();

  async recordConsumptionAtomically(record: PiamApprovalConsumptionRecord): Promise<PiamConsumptionOutcome> {
    const key = record.approvalId.trim();
    const existing = this.records.get(key);
    if (existing) {
      return { consumed: false, reason: 'ALREADY_CONSUMED', existing };
    }
    const stored: PiamApprovalConsumptionRecord = { ...record, approvalId: key };
    this.records.set(key, stored);
    return { consumed: true, record: stored };
  }

  async getConsumption(approvalId: string): Promise<PiamApprovalConsumptionRecord | null> {
    return this.records.get(approvalId.trim()) ?? null;
  }
}

export class PostgresPiamApprovalConsumptionStore implements PiamApprovalConsumptionStore {
  constructor(private readonly pool: {
    query<R extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      values?: unknown[]
    ): Promise<{ rows: R[] }>;
  }) {}

  async recordConsumptionAtomically(record: PiamApprovalConsumptionRecord): Promise<PiamConsumptionOutcome> {
    const approvalId = record.approvalId.trim();
    const inserted = await this.pool.query<Record<string, unknown>>(
      `INSERT INTO control_plane.piam_approval_consumptions (
         approval_id, contract_hash, operation, operation_scope_hash,
         tenant_id, application_instance_id, target_project_id, region,
         requester_identity, approver_identity, verifier,
         evidence_reference, evidence_hash, lifecycle_state, expires_at, consumed_at, metadata
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'consumed', $14::timestamptz, $15::timestamptz, $16::jsonb)
       ON CONFLICT (approval_id) DO NOTHING
       RETURNING *`,
      [
        approvalId,
        record.contractHash,
        record.operation,
        record.operationScopeHash ?? null,
        record.tenantId,
        record.applicationInstanceId,
        record.targetProjectId,
        record.region,
        record.requesterIdentity,
        record.approverIdentity,
        record.verifier,
        record.evidenceReference,
        record.evidenceHash,
        record.expiresAt ?? null,
        record.consumedAt,
        JSON.stringify(record.metadata ?? {})
      ]
    );

    if (inserted.rows.length === 1) {
      return { consumed: true, record: { ...record, approvalId } };
    }

    const existing = await this.getConsumption(approvalId);
    if (!existing) {
      throw new Error('PIAM_CONSUMPTION_PERSISTENCE_FAILED');
    }
    return { consumed: false, reason: 'ALREADY_CONSUMED', existing };
  }

  async getConsumption(approvalId: string): Promise<PiamApprovalConsumptionRecord | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM control_plane.piam_approval_consumptions WHERE approval_id = $1 LIMIT 1`,
      [approvalId.trim()]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      approvalId: String(row.approval_id),
      contractHash: String(row.contract_hash),
      operation: String(row.operation) as PiamVerificationOperation,
      operationScopeHash: row.operation_scope_hash ? String(row.operation_scope_hash) : null,
      tenantId: String(row.tenant_id),
      applicationInstanceId: String(row.application_instance_id),
      targetProjectId: row.target_project_id ? String(row.target_project_id) : null,
      region: String(row.region || 'europe-west1'),
      requesterIdentity: String(row.requester_identity),
      approverIdentity: String(row.approver_identity),
      verifier: String(row.verifier),
      evidenceReference: String(row.evidence_reference),
      evidenceHash: String(row.evidence_hash),
      expiresAt: row.expires_at ? new Date(String(row.expires_at)).toISOString() : null,
      consumedAt: row.consumed_at ? new Date(String(row.consumed_at)).toISOString() : new Date().toISOString(),
      metadata: (row.metadata as Record<string, unknown>) ?? {}
    };
  }
}

export type PiamAutomatedAuthorizationStatus =
  | 'authorized'
  | 'denied'
  | 'unavailable'
  | 'expired'
  | 'replayed'
  | 'invalid';

export interface PiamAutomatedAuthorizationRequest {
  readonly executionId: string;
  readonly contractHash: string;
  readonly operation: string;
  readonly principal: string;
  readonly serviceIdentity: string;
  readonly requiredPermissions: readonly string[];
  readonly targetProjectId: string;
  readonly targetResource: string;
  readonly tenantId: string | null;
  readonly schoolId: string | null;
  readonly environment: 'ci' | 'staging' | 'production';
  readonly cloudRunIsolation: 'shared' | 'dedicated' | null;
  readonly databaseIsolation: 'central_supabase' | 'shared_cloudsql' | 'dedicated_cloudsql' | null;
  readonly policyVersion: string;
  readonly expiresAt: string;
  readonly nonce: string;
}

export interface PiamAutomatedAuthorizationResult {
  readonly status: PiamAutomatedAuthorizationStatus;
  readonly verifier?: string;
  readonly executionId?: string;
  readonly contractHash?: string;
  readonly operation?: string;
  readonly principal?: string;
  readonly serviceIdentity?: string;
  readonly targetProjectId?: string;
  readonly targetResource?: string;
  readonly environment?: string;
  readonly cloudRunIsolation?: 'shared' | 'dedicated' | null;
  readonly databaseIsolation?: 'central_supabase' | 'shared_cloudsql' | 'dedicated_cloudsql' | null;
  readonly policyVersion?: string;
  readonly expiresAt?: string;
  readonly nonce?: string;
  readonly replayed?: boolean;
  readonly signatureVerified?: boolean;
  readonly evidenceReference?: string;
  readonly evidenceHash?: string;
  readonly reason?: string;
}

export interface PiamVerificationAdapter {
  verifyAndConsume(request: PiamVerificationRequest): Promise<PiamVerificationResult>;
  verifyAutomatedAuthorization?(request: PiamAutomatedAuthorizationRequest): Promise<PiamAutomatedAuthorizationResult>;
  checkHealth?(): Promise<PiamHealthCheckResult>;
}

export class UnavailablePiamVerificationAdapter implements PiamVerificationAdapter {
  async verifyAndConsume(_request: PiamVerificationRequest): Promise<PiamVerificationResult> {
    return { status: 'unavailable', verifier: 'unconfigured', reason: 'PIAM_UNAVAILABLE' };
  }

  async verifyAutomatedAuthorization(
    _request: PiamAutomatedAuthorizationRequest
  ): Promise<PiamAutomatedAuthorizationResult> {
    return {
      status: 'unavailable',
      verifier: 'unconfigured',
      reason: 'PIAM_AUTOMATED_AUTH_UNAVAILABLE'
    };
  }

  async checkHealth(): Promise<PiamHealthCheckResult> {
    return {
      configured: false,
      reachable: false,
      authenticated: false,
      verifier: 'unconfigured',
      detail: 'CSIIME_PIAM_VERIFY_ENDPOINT and CSIIME_PIAM_API_TOKEN are not configured; privileged Path B operations fail closed.',
      checkedAt: new Date().toISOString()
    };
  }
}

export interface HttpPiamVerificationAdapterOptions {
  /** Base or exact verification URL (must use https:// in production). */
  endpoint: string;
  /** Server-to-server bearer token for authenticating to the PIAM verification authority. */
  apiToken: string;
  /** Optional HMAC-SHA256 signing secret for request integrity (`X-PIAM-Request-Signature`). */
  signingSecret?: string;
  /** Optional HMAC-SHA256 secret for verifying PIAM authority response signatures (`X-PIAM-Response-Signature`). Defaults to signingSecret when requireSignedResponses is true. */
  responseSigningSecret?: string;
  /** When true, rejects unsigned responses from the PIAM verification authority. */
  requireSignedResponses?: boolean;
  /** Maximum acceptable clock skew / replay window in ms for signed responses (default 300000 = 5 min). */
  maxResponseClockSkewMs?: number;
  /** Request timeout in milliseconds (bounded 1000..15000, default 8000). */
  timeoutMs?: number;
  /** Maximum retries on transient 502/503/504/network failures (bounded 0..1, default 1). */
  maxTransientRetries?: number;
  /** Permit http://127.0.0.1 or http://localhost ONLY in non-production automated tests. */
  allowInsecureLocalhostForTests?: boolean;
  /** Optional custom fetch implementation for dependency injection. */
  fetchImpl?: typeof fetch;
}

function validatePiamEndpointUrl(rawEndpoint: string, allowInsecureLocalhostForTests: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint.trim());
  } catch {
    throw new Error('PIAM_ENDPOINT_INVALID: CSIIME_PIAM_VERIFY_ENDPOINT must be a valid URL.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('PIAM_ENDPOINT_INVALID: PIAM endpoint URL must not embed credentials.');
  }
  const isLocalhost =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '::1';
  if (parsed.protocol === 'https:') {
    return parsed;
  }
  if (
    parsed.protocol === 'http:' &&
    allowInsecureLocalhostForTests &&
    isLocalhost &&
    process.env.NODE_ENV !== 'production'
  ) {
    return parsed;
  }
  throw new Error('PIAM_ENDPOINT_INVALID: CSIIME_PIAM_VERIFY_ENDPOINT must use HTTPS.');
}

/**
 * Signs a PIAM authority response body using HMAC-SHA256 for response-integrity verification.
 */
export function signPiamAuthorityResponse(
  rawBody: string,
  timestampIso: string,
  secret: string
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestampIso}.${rawBody}`, 'utf8')
    .digest('hex');
  return `sha256=${digest}`;
}

/**
 * Real production server-to-server PIAM verification adapter.
 *
 * Security invariants:
 *  - Validates request schema before transmitting.
 *  - Validates HTTPS endpoint URL (preventing SSRF / credential-embedded URLs).
 *  - Authenticates server-to-server with Bearer token, request nonce, and optional HMAC-SHA256 signature.
 *  - Verifies PIAM authority response signatures and replay timestamps in constant time when configured or supplied.
 *  - Enforces bounded timeouts and at most 1 retry on transient 5xx/network outages.
 *  - Never logs secrets, tokens, or raw credentials.
 *  - Fails closed (`status: 'unavailable'` or `'invalid'`) on every unexpected response.
 */
export class HttpPiamVerificationAdapter implements PiamVerificationAdapter {
  private readonly endpointUrl: URL;
  private readonly apiToken: string;
  private readonly signingSecret?: string;
  private readonly responseSigningSecret?: string;
  private readonly requireSignedResponses: boolean;
  private readonly maxResponseClockSkewMs: number;
  private readonly timeoutMs: number;
  private readonly maxTransientRetries: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpPiamVerificationAdapterOptions) {
    this.endpointUrl = validatePiamEndpointUrl(
      options.endpoint,
      Boolean(options.allowInsecureLocalhostForTests)
    );
    const token = options.apiToken?.trim();
    if (!token) {
      throw new Error('PIAM_TOKEN_REQUIRED: CSIIME_PIAM_API_TOKEN is required for HttpPiamVerificationAdapter.');
    }
    this.apiToken = token;
    this.signingSecret = options.signingSecret?.trim() || undefined;
    this.responseSigningSecret = options.responseSigningSecret?.trim() || this.signingSecret;
    this.requireSignedResponses = Boolean(options.requireSignedResponses);
    if (this.requireSignedResponses && !this.responseSigningSecret) {
      throw new Error('PIAM_RESPONSE_SIGNING_SECRET_REQUIRED: requireSignedResponses requires a signingSecret or responseSigningSecret.');
    }
    this.maxResponseClockSkewMs = Math.min(900_000, Math.max(5_000, Math.floor(options.maxResponseClockSkewMs ?? 300_000)));
    this.timeoutMs = Math.min(15_000, Math.max(1_000, Math.floor(options.timeoutMs ?? 8_000)));
    this.maxTransientRetries = Math.min(1, Math.max(0, Math.floor(options.maxTransientRetries ?? 1)));
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private buildHeaders(bodyJson: string, requestNonce: string): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': 'curriculum-server-csiime-piam/2.0',
      'X-PIAM-Protocol-Version': '2',
      'X-PIAM-Request-Nonce': requestNonce
    };
    if (this.signingSecret) {
      const timestamp = new Date().toISOString();
      const sig = createHmac('sha256', this.signingSecret)
        .update(`${timestamp}.${bodyJson}`, 'utf8')
        .digest('hex');
      headers['X-PIAM-Request-Timestamp'] = timestamp;
      headers['X-PIAM-Request-Signature'] = `sha256=${sig}`;
    }
    return headers;
  }

  private verifyResponseIntegrity(
    res: Response,
    rawBody: string
  ): { ok: true } | { ok: false; reason: string } {
    const respSig = res.headers?.get?.('x-piam-response-signature')?.trim() || '';
    const respTs = res.headers?.get?.('x-piam-response-timestamp')?.trim() || '';

    if (!respSig && !this.requireSignedResponses) {
      return { ok: true };
    }
    if (!this.responseSigningSecret) {
      return { ok: false, reason: 'PIAM_RESPONSE_SIGNING_SECRET_MISSING' };
    }
    if (!respSig || !respTs) {
      return { ok: false, reason: 'PIAM_RESPONSE_SIGNATURE_MISSING' };
    }
    const tsMs = Date.parse(respTs);
    if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > this.maxResponseClockSkewMs) {
      return { ok: false, reason: 'PIAM_RESPONSE_TIMESTAMP_OUT_OF_WINDOW' };
    }
    const expected = signPiamAuthorityResponse(rawBody, respTs, this.responseSigningSecret);
    const suppliedBuf = Buffer.from(respSig, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (suppliedBuf.length !== expectedBuf.length || !timingSafeEqual(suppliedBuf, expectedBuf)) {
      return { ok: false, reason: 'PIAM_RESPONSE_SIGNATURE_INVALID' };
    }
    return { ok: true };
  }

  async verifyAndConsume(request: PiamVerificationRequest): Promise<PiamVerificationResult> {
    const validation = validatePiamVerificationRequest(request);
    if (!validation.valid) {
      return {
        status: 'invalid',
        verifier: `http-piam:${this.endpointUrl.host}`,
        reason: validation.errors.join(',')
      };
    }

    const requestNonce = randomBytes(16).toString('hex');
    const payload = {
      approvalId: request.approvalId,
      contractHash: request.contractHash,
      operation: request.operation,
      requesterIdentity: request.requesterIdentity ?? null,
      tenantId: request.contract.tenantId,
      schoolId: request.schoolId ?? null,
      applicationInstanceId: request.contract.applicationInstanceId,
      targetProjectId: request.contract.customerProjectId ?? null,
      targetResource: request.targetResource ?? null,
      requestedScopes: request.requestedScopes ? [...request.requestedScopes] : undefined,
      riskClass: request.riskClass ?? undefined,
      requestNonce,
      region: request.region ?? request.contract.region,
      authorizationPolicyHash: request.authorizationPolicyHash ?? null,
      operationScopeHash: request.operationScopeHash ?? null,
      contract: {
        contractId: request.contract.contractId,
        version: request.contract.version,
        issuer: request.contract.issuer,
        audience: request.contract.audience,
        issuedAt: request.contract.issuedAt,
        expiresAt: request.contract.expiresAt,
        databaseStrategy: request.contract.databaseStrategy,
        storageStrategy: request.contract.storageStrategy,
        region: request.contract.region,
        customerProjectId: request.contract.customerProjectId ?? null
      }
    };
    const bodyJson = JSON.stringify(payload);

    let lastFailureReason = 'PIAM_UNAVAILABLE';
    for (let attempt = 0; attempt <= this.maxTransientRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(this.endpointUrl.toString(), {
          method: 'POST',
          headers: this.buildHeaders(bodyJson, requestNonce),
          body: bodyJson,
          signal: controller.signal
        });
        clearTimeout(timer);

        // Retry only on transient upstream gateway / availability errors
        if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < this.maxTransientRetries) {
          lastFailureReason = `PIAM_UPSTREAM_HTTP_${res.status}`;
          continue;
        }

        if (res.status === 401 || res.status === 403) {
          return {
            status: 'unavailable',
            verifier: `http-piam:${this.endpointUrl.host}`,
            reason: `PIAM_AUTH_REJECTED_HTTP_${res.status}`
          };
        }

        if (res.status >= 500) {
          return {
            status: 'unavailable',
            verifier: `http-piam:${this.endpointUrl.host}`,
            reason: `PIAM_UPSTREAM_HTTP_${res.status}`
          };
        }

        let rawBody: string;
        try {
          rawBody = await res.text();
        } catch {
          return {
            status: 'invalid',
            verifier: `http-piam:${this.endpointUrl.host}`,
            reason: 'PIAM_RESPONSE_READ_FAILED'
          };
        }

        const integrity = this.verifyResponseIntegrity(res, rawBody);
        if (integrity.ok === false) {
          return {
            status: 'invalid',
            verifier: `http-piam:${this.endpointUrl.host}`,
            reason: integrity.reason
          };
        }

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          return {
            status: 'invalid',
            verifier: `http-piam:${this.endpointUrl.host}`,
            reason: 'PIAM_INVALID_JSON_RESPONSE'
          };
        }

        const responseValidation = validatePiamVerificationResponse(parsed);
        if (!responseValidation.valid) {
          return {
            status: 'invalid',
            verifier: `http-piam:${this.endpointUrl.host}`,
            reason: responseValidation.errors.join(',')
          };
        }

        if (typeof parsed.requestNonce === 'string' && parsed.requestNonce.trim() !== requestNonce) {
          return {
            status: 'invalid',
            verifier: `http-piam:${this.endpointUrl.host}`,
            reason: 'PIAM_RESPONSE_NONCE_MISMATCH'
          };
        }

        const rawStatus = String(parsed.status || '').trim() as PiamVerificationStatus;
        return {
          status: rawStatus,
          verifier: typeof parsed.verifier === 'string' && parsed.verifier.trim()
            ? parsed.verifier.trim()
            : `http-piam:${this.endpointUrl.host}`,
          approvalId: typeof parsed.approvalId === 'string' ? parsed.approvalId : undefined,
          contractHash: typeof parsed.contractHash === 'string' ? parsed.contractHash : undefined,
          operationScopeHash: typeof parsed.operationScopeHash === 'string' ? parsed.operationScopeHash : undefined,
          targetResource: typeof parsed.targetResource === 'string' ? parsed.targetResource : undefined,
          approvedScopes: Array.isArray(parsed.approvedScopes)
            ? parsed.approvedScopes.filter((s): s is string => typeof s === 'string')
            : undefined,
          requestNonce: typeof parsed.requestNonce === 'string' ? parsed.requestNonce : undefined,
          tenantId: typeof parsed.tenantId === 'string' ? parsed.tenantId : undefined,
          schoolId: typeof parsed.schoolId === 'string' ? parsed.schoolId : parsed.schoolId === null ? null : undefined,
          applicationInstanceId: typeof parsed.applicationInstanceId === 'string' ? parsed.applicationInstanceId : undefined,
          operation: typeof parsed.operation === 'string' ? (parsed.operation as PiamVerificationOperation) : undefined,
          targetProjectId: typeof parsed.targetProjectId === 'string'
            ? parsed.targetProjectId
            : parsed.targetProjectId === null
              ? null
              : undefined,
          region: typeof parsed.region === 'string' ? parsed.region : undefined,
          approverIdentity: typeof parsed.approverIdentity === 'string' ? parsed.approverIdentity : undefined,
          authenticationAssurance: parsed.authenticationAssurance === 'mfa_verified' ? 'mfa_verified' : undefined,
          requesterApproverSeparated: parsed.requesterApproverSeparated === true,
          consumed: parsed.consumed === true,
          revoked: parsed.revoked === true,
          issuedAt: typeof parsed.issuedAt === 'string' ? parsed.issuedAt : undefined,
          expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : undefined,
          evidenceReference: typeof parsed.evidenceReference === 'string' ? parsed.evidenceReference : undefined,
          evidenceHash: typeof parsed.evidenceHash === 'string' ? parsed.evidenceHash : undefined,
          reason: typeof parsed.reason === 'string' ? parsed.reason : undefined
        };
      } catch (err: unknown) {
        clearTimeout(timer);
        const isAbort = err instanceof Error && err.name === 'AbortError';
        lastFailureReason = isAbort ? 'PIAM_TIMEOUT' : 'PIAM_NETWORK_ERROR';
        if (attempt >= this.maxTransientRetries) {
          return {
            status: 'unavailable',
            verifier: `http-piam:${this.endpointUrl.host}`,
            reason: lastFailureReason
          };
        }
      }
    }

    return {
      status: 'unavailable',
      verifier: `http-piam:${this.endpointUrl.host}`,
      reason: lastFailureReason
    };
  }

  /**
   * Authenticated automated PIAM authorization verification (distinct from human approval).
   * Binds executionId, contractHash, operation, principal, serviceIdentity, permissions,
   * targetProject/resource, tenant/school, environment, isolation pair, policyVersion,
   * expiry, and replay-protection nonce.
   */
  async verifyAutomatedAuthorization(
    request: PiamAutomatedAuthorizationRequest
  ): Promise<PiamAutomatedAuthorizationResult> {
    const authUrl = new URL(this.endpointUrl.toString());
    authUrl.pathname = authUrl.pathname.replace(/\/verify(?:-and-consume)?\/?$/, '/authorize-automated');
    const bodyJson = JSON.stringify(request);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(authUrl.toString(), {
        method: 'POST',
        headers: this.buildHeaders(bodyJson, request.nonce),
        body: bodyJson,
        signal: controller.signal
      });
      clearTimeout(timer);
      if (res.status === 401 || res.status === 403 || res.status >= 500) {
        return {
          status: 'unavailable',
          verifier: `http-piam:${this.endpointUrl.host}`,
          reason: `PIAM_AUTOMATED_AUTH_HTTP_${res.status}`
        };
      }
      const rawBody = await res.text();
      const integrity = this.verifyResponseIntegrity(res, rawBody);
      if (integrity.ok === false) {
        return {
          status: 'invalid',
          verifier: `http-piam:${this.endpointUrl.host}`,
          signatureVerified: false,
          reason: integrity.reason
        };
      }
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      const status = String(parsed.status || 'invalid').trim() as PiamAutomatedAuthorizationStatus;
      return {
        status,
        verifier: typeof parsed.verifier === 'string' ? parsed.verifier : `http-piam:${this.endpointUrl.host}`,
        executionId: typeof parsed.executionId === 'string' ? parsed.executionId : undefined,
        contractHash: typeof parsed.contractHash === 'string' ? parsed.contractHash : undefined,
        operation: typeof parsed.operation === 'string' ? parsed.operation : undefined,
        principal: typeof parsed.principal === 'string' ? parsed.principal : undefined,
        serviceIdentity: typeof parsed.serviceIdentity === 'string' ? parsed.serviceIdentity : undefined,
        targetProjectId: typeof parsed.targetProjectId === 'string' ? parsed.targetProjectId : undefined,
        targetResource: typeof parsed.targetResource === 'string' ? parsed.targetResource : undefined,
        environment: typeof parsed.environment === 'string' ? parsed.environment : undefined,
        cloudRunIsolation:
          parsed.cloudRunIsolation === 'shared' || parsed.cloudRunIsolation === 'dedicated'
            ? parsed.cloudRunIsolation
            : parsed.cloudRunIsolation === null
              ? null
              : undefined,
        databaseIsolation:
          parsed.databaseIsolation === 'central_supabase' ||
          parsed.databaseIsolation === 'shared_cloudsql' ||
          parsed.databaseIsolation === 'dedicated_cloudsql'
            ? parsed.databaseIsolation
            : parsed.databaseIsolation === null
              ? null
              : undefined,
        policyVersion: typeof parsed.policyVersion === 'string' ? parsed.policyVersion : undefined,
        expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : undefined,
        nonce: typeof parsed.nonce === 'string' ? parsed.nonce : undefined,
        replayed: parsed.replayed === true,
        signatureVerified: parsed.signatureVerified === true || Boolean(this.responseSigningSecret),
        evidenceReference: typeof parsed.evidenceReference === 'string' ? parsed.evidenceReference : undefined,
        evidenceHash: typeof parsed.evidenceHash === 'string' ? parsed.evidenceHash : undefined,
        reason: typeof parsed.reason === 'string' ? parsed.reason : undefined
      };
    } catch (err: unknown) {
      clearTimeout(timer);
      return {
        status: 'unavailable',
        verifier: `http-piam:${this.endpointUrl.host}`,
        reason: err instanceof Error && err.name === 'AbortError' ? 'PIAM_TIMEOUT' : 'PIAM_NETWORK_ERROR'
      };
    }
  }

  /**
   * Non-consuming health probe suitable for readiness gates.
   */
  async checkHealth(): Promise<PiamHealthCheckResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(this.timeoutMs, 5_000));
    try {
      const healthUrl = new URL(this.endpointUrl.toString());
      healthUrl.pathname = healthUrl.pathname.replace(/\/verify(?:-and-consume)?\/?$/, '/health');
      const res = await this.fetchImpl(healthUrl.toString(), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          Accept: 'application/json',
          'User-Agent': 'curriculum-server-csiime-piam/2.0'
        },
        signal: controller.signal
      });
      clearTimeout(timer);
      const authenticated = res.status !== 401 && res.status !== 403;
      return {
        configured: true,
        reachable: res.ok,
        authenticated: res.ok ? true : authenticated,
        verifier: `http-piam:${this.endpointUrl.host}`,
        detail: res.ok
          ? `PIAM health endpoint responded HTTP ${res.status}.`
          : `PIAM health endpoint returned HTTP ${res.status}.`,
        checkedAt: new Date().toISOString()
      };
    } catch (err: unknown) {
      clearTimeout(timer);
      return {
        configured: true,
        reachable: false,
        authenticated: false,
        verifier: `http-piam:${this.endpointUrl.host}`,
        detail: err instanceof Error && err.name === 'AbortError'
          ? 'PIAM health probe timed out.'
          : 'PIAM health endpoint unreachable.',
        checkedAt: new Date().toISOString()
      };
    }
  }
}

/**
 * Creates the authoritative PIAM verification adapter from server environment variables.
 * Never falls back to a mock approval adapter: when unconfigured or invalid, returns
 * `UnavailablePiamVerificationAdapter` so every privileged Path B execution fails closed.
 */
export function createProductionPiamVerificationAdapter(
  env: NodeJS.ProcessEnv = process.env
): PiamVerificationAdapter {
  const endpoint = env.CSIIME_PIAM_VERIFY_ENDPOINT?.trim();
  const apiToken = env.CSIIME_PIAM_API_TOKEN?.trim();
  if (!endpoint || !apiToken) {
    return new UnavailablePiamVerificationAdapter();
  }
  try {
    return new HttpPiamVerificationAdapter({
      endpoint,
      apiToken,
      signingSecret: env.CSIIME_PIAM_SIGNING_SECRET?.trim() || undefined,
      responseSigningSecret: env.CSIIME_PIAM_RESPONSE_SIGNING_SECRET?.trim() || undefined,
      requireSignedResponses: env.CSIIME_PIAM_REQUIRE_SIGNED_RESPONSES === 'true',
      timeoutMs: env.CSIIME_PIAM_TIMEOUT_MS ? Number(env.CSIIME_PIAM_TIMEOUT_MS) : 8_000
    });
  } catch {
    // Fail closed if endpoint configuration is malformed or non-HTTPS in production
    return new UnavailablePiamVerificationAdapter();
  }
}

export function hashProvisioningContract(contract: TenantProvisioningContract): string {
  return createHash('sha256').update(JSON.stringify(contract), 'utf8').digest('hex');
}

export function assertPiamApprovalMatchesContract(
  request: PiamVerificationRequest,
  result: PiamVerificationResult | null | undefined,
  nowMs: number = Date.now()
): void {
  if (!result || typeof result !== 'object' ||
      !PIAM_VERIFICATION_STATUSES.includes(result.status)) {
    throw new Error('PIAM_APPROVAL_INVALID');
  }
  const contract = request.contract;

  if (result.revoked === true || result.status === 'revoked') {
    throw new Error('PIAM_APPROVAL_REVOKED');
  }
  if (result.status === 'cancelled') {
    throw new Error('PIAM_APPROVAL_CANCELLED');
  }
  if (result.status === 'reused') {
    throw new Error('PIAM_APPROVAL_REUSED');
  }
  if (result.expiresAt !== undefined) {
    if (typeof result.expiresAt !== 'string' || !Number.isFinite(Date.parse(result.expiresAt)) || Date.parse(result.expiresAt) <= nowMs) {
      throw new Error('PIAM_APPROVAL_EXPIRED');
    }
  } else if (request.requireExplicitExpiry) {
    throw new Error('PIAM_APPROVAL_EXPIRY_REQUIRED');
  }
  if (
    request.operationScopeHash &&
    result.operationScopeHash !== undefined &&
    result.operationScopeHash !== request.operationScopeHash
  ) {
    throw new Error('PIAM_APPROVAL_SCOPE_MISMATCH');
  }
  if (request.targetResource) {
    if (!result.targetResource || result.targetResource.trim() !== request.targetResource.trim()) {
      throw new Error('PIAM_APPROVAL_TARGET_RESOURCE_MISMATCH');
    }
  }
  if (request.requestedScopes && request.requestedScopes.length > 0) {
    if (!Array.isArray(result.approvedScopes) || result.approvedScopes.length === 0) {
      throw new Error('PIAM_APPROVAL_SCOPE_EXPANSION_FORBIDDEN');
    }
    const approvedSet = new Set(result.approvedScopes.map(s => s.trim()));
    for (const requestedScope of request.requestedScopes) {
      if (!approvedSet.has(requestedScope.trim())) {
        throw new Error('PIAM_APPROVAL_SCOPE_EXPANSION_FORBIDDEN');
      }
    }
  }
  if (
    request.requesterIdentity?.trim() &&
    result.approverIdentity?.trim() &&
    request.requesterIdentity.trim().toLowerCase() === result.approverIdentity.trim().toLowerCase()
  ) {
    throw new Error('PIAM_APPROVAL_SELF_APPROVAL_FORBIDDEN');
  }
  if (request.region && result.region && result.region !== request.region) {
    throw new Error('PIAM_APPROVAL_REGION_MISMATCH');
  }
  if (request.schoolId !== undefined && result.schoolId !== undefined && result.schoolId !== request.schoolId) {
    throw new Error('PIAM_APPROVAL_SCHOOL_MISMATCH');
  }

  if (result.status !== 'verified' ||
      result.approvalId !== request.approvalId ||
      result.contractHash !== request.contractHash ||
      result.tenantId !== contract.tenantId ||
      result.applicationInstanceId !== contract.applicationInstanceId ||
      result.operation !== request.operation ||
      result.targetProjectId !== (contract.customerProjectId ?? null) ||
      !result.approverIdentity?.trim() ||
      result.authenticationAssurance !== 'mfa_verified' ||
      result.requesterApproverSeparated !== true ||
      result.consumed !== true ||
      !result.evidenceReference?.trim() ||
      result.evidenceReference.length > 256 ||
      !/^[A-Za-z0-9._:/-]+$/.test(result.evidenceReference) ||
      !/^[0-9a-f]{64}$/.test(result.evidenceHash || '')) {
    throw new Error(result.status === 'unavailable'
      ? 'PIAM_UNAVAILABLE'
      : `PIAM_APPROVAL_${(result.status || 'invalid').toUpperCase()}`);
  }
}

/**
 * Validates an automated PIAM authorization assertion strictly bound to execution,
 * contract hash, operation, principal, service identity, target, environment,
 * isolation pair, policy version, expiry, replay nonce, and auditable evidence.
 */
export function assertAutomatedPiamAuthorizationValid(
  request: PiamAutomatedAuthorizationRequest,
  result: PiamAutomatedAuthorizationResult | null | undefined,
  nowMs: number = Date.now()
): void {
  if (!result || typeof result !== 'object') {
    throw new Error('PIAM_AUTOMATED_AUTH_INVALID');
  }
  if (result.status === 'unavailable') {
    throw new Error('PIAM_UNAVAILABLE');
  }
  if (result.status === 'replayed' || result.replayed === true) {
    throw new Error('PIAM_AUTOMATED_AUTH_REPLAYED');
  }
  if (result.status === 'expired') {
    throw new Error('PIAM_AUTOMATED_AUTH_EXPIRED');
  }
  if (result.expiresAt) {
    const expMs = Date.parse(result.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      throw new Error('PIAM_AUTOMATED_AUTH_EXPIRED');
    }
  } else {
    throw new Error('PIAM_AUTOMATED_AUTH_EXPIRY_REQUIRED');
  }
  if (result.status !== 'authorized') {
    throw new Error(`PIAM_AUTOMATED_AUTH_${(result.status || 'denied').toUpperCase()}`);
  }
  if (result.signatureVerified === false) {
    throw new Error('PIAM_AUTOMATED_AUTH_SIGNATURE_INVALID');
  }
  if (result.executionId !== request.executionId) {
    throw new Error('PIAM_AUTOMATED_AUTH_EXECUTION_MISMATCH');
  }
  if (result.contractHash !== request.contractHash) {
    throw new Error('PIAM_AUTOMATED_AUTH_CONTRACT_HASH_MISMATCH');
  }
  if (result.nonce !== request.nonce) {
    throw new Error('PIAM_AUTOMATED_AUTH_NONCE_MISMATCH');
  }
  if (result.policyVersion !== request.policyVersion) {
    throw new Error('PIAM_AUTOMATED_AUTH_POLICY_VERSION_MISMATCH');
  }
  if (result.operation !== undefined && result.operation !== request.operation) {
    throw new Error('PIAM_AUTOMATED_AUTH_OPERATION_MISMATCH');
  }
  if (result.principal !== undefined && result.principal !== request.principal) {
    throw new Error('PIAM_AUTOMATED_AUTH_PRINCIPAL_MISMATCH');
  }
  if (result.serviceIdentity !== undefined && result.serviceIdentity.toLowerCase() !== request.serviceIdentity.toLowerCase()) {
    throw new Error('PIAM_AUTOMATED_AUTH_SERVICE_IDENTITY_MISMATCH');
  }
  if (result.targetProjectId !== undefined && result.targetProjectId !== request.targetProjectId) {
    throw new Error('PIAM_AUTOMATED_AUTH_PROJECT_MISMATCH');
  }
  if (result.targetResource !== undefined && result.targetResource !== request.targetResource) {
    throw new Error('PIAM_AUTOMATED_AUTH_RESOURCE_MISMATCH');
  }
  if (
    request.cloudRunIsolation !== null &&
    result.cloudRunIsolation !== undefined &&
    result.cloudRunIsolation !== request.cloudRunIsolation
  ) {
    throw new Error('PIAM_AUTOMATED_AUTH_ISOLATION_MISMATCH');
  }
  if (
    request.databaseIsolation !== null &&
    result.databaseIsolation !== undefined &&
    result.databaseIsolation !== request.databaseIsolation
  ) {
    throw new Error('PIAM_AUTOMATED_AUTH_ISOLATION_MISMATCH');
  }
  if (
    !result.evidenceReference?.trim() ||
    result.evidenceReference.length > 256 ||
    !/^[A-Za-z0-9._:/-]+$/.test(result.evidenceReference) ||
    !/^[0-9a-f]{64}$/.test(result.evidenceHash || '')
  ) {
    throw new Error('PIAM_AUTOMATED_AUTH_EVIDENCE_REQUIRED');
  }
}
