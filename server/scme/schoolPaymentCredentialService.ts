/**
 * CS-SCME — School Payment-Provider Credential Governance, Envelope Encryption,
 * Verification, Rotation, Suspension/Revocation, Webhook Verification &
 * Runtime Job Authorization Service
 *
 * Security & Architecture Boundaries:
 *  - Dedicated SCME security boundary: stores ONLY Cloud KMS / SCME envelope-encrypted
 *    ciphertexts in the dedicated SCME Cloud SQL database (`control_plane.scme_school_payment_*`).
 *  - Strictly separate from platform billing (`billing.*`), school finance transactions
 *    (`school_finance.*`), central provisioner contracts, and standalone school DBs.
 *  - NEVER returns plaintext credentials in admin APIs, masked summaries, logs, errors,
 *    or audit entries.
 *  - Fails closed whenever Cloud KMS/encryption, database persistence, ownership checks,
 *    or workload authorization fail.
 *  - Truthfully reports local-only suspension/revocation (`localOnly: true`,
 *    `providerSideActionSupported: false`) and unsupported automated verification
 *    (e.g. `bank_transfer`).
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';
import type {
  InstallSchoolPaymentCredentialRequest,
  LifecycleMutationReasonRequest,
  MaskedCredentialFieldPreview,
  PaymentProviderEnvironment,
  RollbackSchoolPaymentCredentialRequest,
  RotateSchoolPaymentCredentialRequest,
  SchoolPaymentCredentialAuditAction,
  SchoolPaymentCredentialAuditEntry,
  SchoolPaymentCredentialAuditOutcome,
  SchoolPaymentCredentialLifecycleState,
  SchoolPaymentCredentialVersionStatus,
  SchoolPaymentCredentialVersionSummary,
  SchoolPaymentLifecycleActionResult,
  SchoolPaymentProviderConfigSummary,
  SchoolPaymentRuntimeBindingSpec,
  SchoolPaymentVerificationReport,
  ScmeRuntimeCredentialAccessRequest,
  ScmeRuntimeCredentialLeaseMetadata
} from '../../packages/shared-types/src/schoolPaymentCredentials';
import type { PaymentProviderCredentialBundle } from '../paymentProviderProvisioning';
import { createSchoolPaymentRuntimeAdapters, type SchoolPaymentRuntimeAdapters } from '../schoolPaymentRuntime/schoolPaymentRuntimeAdapters';
import { inTransaction, type DatabasePool } from '../db/postgres';
import { applyControlPlaneContextIfConfigured } from '../db/tenantContext';
import { ScmeEncryptionProvider } from './encryptionProvider';
import {
  getSchoolPaymentProviderCapability,
  sanitizePaymentSecretText,
  validateAndNormalizeProviderCredentials
} from './schoolPaymentCredentialCatalog';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CIPHERTEXT_ENVELOPE_RE = /^(kms-v1\.|v1\.|v2\.)/;
const WORKLOAD_ASSERTION_PREFIX = 'scme_spw_v1.';
const MAX_ASSERTION_TTL_SECONDS = 120;
const MAX_LEASE_SECONDS = 300;

export type SchoolPaymentCredentialErrorCode =
  | 'INVALID_INPUT'
  | 'UNAUTHORIZED'
  | 'CROSS_SCHOOL_ACCESS_DENIED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INVALID_LIFECYCLE_TRANSITION'
  | 'COMPROMISED_OR_REVOKED_VERSION'
  | 'CREDENTIAL_NOT_ACTIVE'
  | 'RUNTIME_AUTHORIZATION_DENIED'
  | 'ENCRYPTION_UNAVAILABLE'
  | 'STORAGE_UNAVAILABLE'
  | 'PLAINTEXT_STORAGE_FORBIDDEN'
  | 'VERIFICATION_FAILED';

export class SchoolPaymentCredentialError extends Error {
  constructor(
    public readonly code: SchoolPaymentCredentialErrorCode,
    public readonly httpStatus: number,
    message: string
  ) {
    super(message);
    this.name = 'SchoolPaymentCredentialError';
  }
}

export interface SchoolPaymentAdminActor {
  readonly userId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly roleCode: string;
  readonly correlationId?: string;
}

export interface StoredSchoolPaymentCredentialRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  provider: SchoolPaymentProvider;
  environment: PaymentProviderEnvironment;
  lifecycleState: SchoolPaymentCredentialLifecycleState;
  activeVersionNumber: number | null;
  latestVersionNumber: number;
  providerAccountReference: string | null;
  storageBackend: 'cloud_kms_envelope' | 'server_secret_vault';
  encryptionKeyVersionRef: string;
  webhookSecretConfigured: boolean;
  webhookSecretVersionNumber: number | null;
  maskedFields: MaskedCredentialFieldPreview[];
  lastVerificationStatus: 'unverified' | 'verified' | 'failed' | 'unsupported';
  lastVerificationMessage: string | null;
  lastVerifiedAt: string | null;
  lastAuditRef: string | null;
  installedBy: string;
  updatedBy: string;
  installedAt: string;
  verifiedAt: string | null;
  activatedAt: string | null;
  suspendedAt: string | null;
  revokedAt: string | null;
  disconnectedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoredSchoolPaymentCredentialVersion {
  id: string;
  credentialId: string;
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  provider: SchoolPaymentProvider;
  environment: PaymentProviderEnvironment;
  versionNumber: number;
  storageBackend: 'cloud_kms_envelope' | 'server_secret_vault';
  encryptionKeyVersionRef: string;
  envelopeCiphertext: string;
  aadContextSha256: string;
  payloadSha256: string;
  maskedFields: MaskedCredentialFieldPreview[];
  versionStatus: SchoolPaymentCredentialVersionStatus;
  compromised: boolean;
  verificationStatus: 'unverified' | 'verified' | 'failed' | 'unsupported';
  verificationSummary: string | null;
  verifiedAt: string | null;
  activatedAt: string | null;
  revokedAt: string | null;
  idempotencyKey: string | null;
  createdBy: string;
  createdAt: string;
}

export interface StoredSchoolPaymentWebhookSecret {
  id: string;
  credentialId: string;
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  provider: SchoolPaymentProvider;
  environment: PaymentProviderEnvironment;
  versionNumber: number;
  storageBackend: 'cloud_kms_envelope' | 'server_secret_vault';
  encryptionKeyVersionRef: string;
  envelopeCiphertext: string;
  aadContextSha256: string;
  payloadSha256: string;
  status: 'active' | 'superseded' | 'revoked';
  createdBy: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface SchoolPaymentCredentialRepository {
  findById(credentialId: string): Promise<StoredSchoolPaymentCredentialRecord | null>;
  findActiveSlot(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    provider: SchoolPaymentProvider;
    environment: PaymentProviderEnvironment;
  }): Promise<StoredSchoolPaymentCredentialRecord | null>;
  listBySchool(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId?: string;
    environment?: PaymentProviderEnvironment;
    includeDisconnected?: boolean;
  }): Promise<StoredSchoolPaymentCredentialRecord[]>;
  saveCredential(record: StoredSchoolPaymentCredentialRecord): Promise<void>;
  findVersionByIdempotencyKey(scope: {
    tenantId: string;
    schoolId: string;
    provider: SchoolPaymentProvider;
    environment: PaymentProviderEnvironment;
    idempotencyKey: string;
  }): Promise<StoredSchoolPaymentCredentialVersion | null>;
  listVersions(credentialId: string): Promise<StoredSchoolPaymentCredentialVersion[]>;
  saveVersion(version: StoredSchoolPaymentCredentialVersion): Promise<void>;
  findActiveWebhookSecret(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    provider: SchoolPaymentProvider;
    environment: PaymentProviderEnvironment;
  }): Promise<StoredSchoolPaymentWebhookSecret | null>;
  saveWebhookSecret(secret: StoredSchoolPaymentWebhookSecret): Promise<void>;
  revokeWebhookSecretsForCredential(credentialId: string, revokedAt: string): Promise<void>;
  appendAuditEvent(entry: SchoolPaymentCredentialAuditEntry): Promise<void>;
  listAuditEvents(scope: {
    tenantId: string;
    schoolId: string;
    credentialId?: string;
    limit?: number;
  }): Promise<SchoolPaymentCredentialAuditEntry[]>;
}

function assertCiphertextEnvelope(envelope: string): void {
  if (typeof envelope !== 'string' || !CIPHERTEXT_ENVELOPE_RE.test(envelope) || envelope.length < 24) {
    throw new SchoolPaymentCredentialError(
      'PLAINTEXT_STORAGE_FORBIDDEN',
      500,
      'SCME rejected persistence: secret payload is not a valid encrypted envelope.'
    );
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function buildCredentialAadContext(parts: {
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  provider: SchoolPaymentProvider;
  environment: PaymentProviderEnvironment;
  credentialId: string;
  versionNumber: number;
  kind: 'credentials' | 'webhook_secret';
}): string {
  return [
    'scme-school-payment-v1',
    parts.kind,
    parts.tenantId.toLowerCase(),
    parts.schoolId.toLowerCase(),
    parts.schoolInstanceId.toLowerCase(),
    parts.provider,
    parts.environment,
    parts.credentialId.toLowerCase(),
    `v${parts.versionNumber}`
  ].join(':');
}

export interface SignedSchoolPaymentWorkloadAssertionPayload {
  readonly v: 1;
  readonly tokenKind: 'scme_school_payment_workload_assertion';
  readonly bindingId: string;
  readonly workloadIdentity: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly provider: SchoolPaymentProvider;
  readonly environment: PaymentProviderEnvironment;
  readonly operation: string;
  readonly nonce: string;
  readonly iat: number;
  readonly exp: number;
}

function deriveAssertionKey(secret: string): Buffer {
  const trimmed = (secret || '').trim();
  if (trimmed.length < 32) {
    throw new SchoolPaymentCredentialError(
      'RUNTIME_AUTHORIZATION_DENIED',
      503,
      'SCME workload assertion signing key is not configured.'
    );
  }
  return createHash('sha256')
    .update(`curriculum-scme-school-payment-workload-assertion-v1:${trimmed}`, 'utf8')
    .digest();
}

export function signSchoolPaymentWorkloadAssertion(input: {
  bindingId: string;
  workloadIdentity: string;
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  provider: SchoolPaymentProvider;
  environment: PaymentProviderEnvironment;
  operation: string;
  signingSecret: string;
  ttlSeconds?: number;
  nowMs?: number;
}): { token: string; payload: SignedSchoolPaymentWorkloadAssertionPayload } {
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const ttl = Math.max(5, Math.min(MAX_ASSERTION_TTL_SECONDS, Math.floor(input.ttlSeconds ?? 60)));
  const payload: SignedSchoolPaymentWorkloadAssertionPayload = {
    v: 1,
    tokenKind: 'scme_school_payment_workload_assertion',
    bindingId: input.bindingId.trim(),
    workloadIdentity: input.workloadIdentity.trim().toLowerCase(),
    tenantId: input.tenantId.trim().toLowerCase(),
    schoolId: input.schoolId.trim().toLowerCase(),
    schoolInstanceId: input.schoolInstanceId.trim().toLowerCase(),
    provider: input.provider,
    environment: input.environment,
    operation: input.operation.trim(),
    nonce: randomBytes(12).toString('hex'),
    iat: nowSec,
    exp: nowSec + ttl
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', deriveAssertionKey(input.signingSecret))
    .update(`${WORKLOAD_ASSERTION_PREFIX}${encoded}`, 'utf8')
    .digest('base64url');
  return {
    token: `${WORKLOAD_ASSERTION_PREFIX}${encoded}.${sig}`,
    payload
  };
}

export function verifySchoolPaymentWorkloadAssertion(
  token: string,
  expected: {
    workloadIdentity: string;
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    provider: SchoolPaymentProvider;
    environment: PaymentProviderEnvironment;
    operation: string;
  },
  signingSecret: string,
  nowMs = Date.now()
): SignedSchoolPaymentWorkloadAssertionPayload {
  const raw = (token || '').trim();
  if (!raw.startsWith(WORKLOAD_ASSERTION_PREFIX)) {
    throw new SchoolPaymentCredentialError(
      'RUNTIME_AUTHORIZATION_DENIED',
      403,
      'Missing or malformed SCME school payment workload assertion.'
    );
  }
  const rest = raw.slice(WORKLOAD_ASSERTION_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0) {
    throw new SchoolPaymentCredentialError(
      'RUNTIME_AUTHORIZATION_DENIED',
      403,
      'Malformed SCME school payment workload assertion.'
    );
  }
  const encoded = rest.slice(0, dot);
  const sig = rest.slice(dot + 1);
  const expectedSig = createHmac('sha256', deriveAssertionKey(signingSecret))
    .update(`${WORKLOAD_ASSERTION_PREFIX}${encoded}`, 'utf8')
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    throw new SchoolPaymentCredentialError(
      'RUNTIME_AUTHORIZATION_DENIED',
      403,
      'SCME workload assertion signature verification failed.'
    );
  }

  let payload: SignedSchoolPaymentWorkloadAssertionPayload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SignedSchoolPaymentWorkloadAssertionPayload;
  } catch {
    throw new SchoolPaymentCredentialError(
      'RUNTIME_AUTHORIZATION_DENIED',
      403,
      'Invalid SCME workload assertion payload.'
    );
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (
    payload.v !== 1 ||
    payload.tokenKind !== 'scme_school_payment_workload_assertion' ||
    !payload.bindingId ||
    payload.iat > nowSec + 10 ||
    payload.exp <= nowSec ||
    payload.exp - payload.iat > MAX_ASSERTION_TTL_SECONDS
  ) {
    throw new SchoolPaymentCredentialError(
      'RUNTIME_AUTHORIZATION_DENIED',
      403,
      'SCME workload assertion is expired or outside permitted TTL.'
    );
  }

  if (
    payload.workloadIdentity.toLowerCase() !== expected.workloadIdentity.trim().toLowerCase() ||
    payload.tenantId.toLowerCase() !== expected.tenantId.trim().toLowerCase() ||
    payload.schoolId.toLowerCase() !== expected.schoolId.trim().toLowerCase() ||
    payload.schoolInstanceId.toLowerCase() !== expected.schoolInstanceId.trim().toLowerCase() ||
    payload.provider !== expected.provider ||
    payload.environment !== expected.environment ||
    payload.operation !== expected.operation
  ) {
    throw new SchoolPaymentCredentialError(
      'RUNTIME_AUTHORIZATION_DENIED',
      403,
      'SCME workload assertion scope mismatch for school, provider, environment, or operation.'
    );
  }

  return payload;
}

/**
 * In-memory repository strictly mirroring the SCME Cloud SQL schema invariants
 * (ciphertext-only check, unique active slot, immutable append-only audit log).
 */
export class InMemoryScmeSchoolPaymentCredentialRepository implements SchoolPaymentCredentialRepository {
  private readonly credentials = new Map<string, StoredSchoolPaymentCredentialRecord>();
  private readonly versions = new Map<string, StoredSchoolPaymentCredentialVersion[]>();
  private readonly webhookSecrets = new Map<string, StoredSchoolPaymentWebhookSecret[]>();
  private readonly auditLog: SchoolPaymentCredentialAuditEntry[] = [];
  public failAllOperationsWith: Error | null = null;

  private assertHealthy(): void {
    if (this.failAllOperationsWith) {
      throw new SchoolPaymentCredentialError(
        'STORAGE_UNAVAILABLE',
        503,
        this.failAllOperationsWith.message
      );
    }
  }

  /** Test inspection helper returning raw stored version records (ciphertexts only). */
  inspectStoredVersions(credentialId: string): readonly StoredSchoolPaymentCredentialVersion[] {
    return (this.versions.get(credentialId) ?? []).map(v => structuredClone(v));
  }

  /** Test inspection helper returning raw stored webhook secret records (ciphertexts only). */
  inspectStoredWebhookSecrets(credentialId: string): readonly StoredSchoolPaymentWebhookSecret[] {
    return (this.webhookSecrets.get(credentialId) ?? []).map(s => structuredClone(s));
  }

  /** Test inspection helper returning all immutable audit records. */
  inspectAllAuditEvents(): readonly SchoolPaymentCredentialAuditEntry[] {
    return this.auditLog.map(e => structuredClone(e));
  }

  async findById(credentialId: string): Promise<StoredSchoolPaymentCredentialRecord | null> {
    this.assertHealthy();
    const found = this.credentials.get(credentialId);
    return found ? structuredClone(found) : null;
  }

  async findActiveSlot(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    provider: SchoolPaymentProvider;
    environment: PaymentProviderEnvironment;
  }): Promise<StoredSchoolPaymentCredentialRecord | null> {
    this.assertHealthy();
    for (const rec of this.credentials.values()) {
      if (
        rec.tenantId.toLowerCase() === scope.tenantId.toLowerCase() &&
        rec.schoolId.toLowerCase() === scope.schoolId.toLowerCase() &&
        rec.schoolInstanceId.toLowerCase() === scope.schoolInstanceId.toLowerCase() &&
        rec.provider === scope.provider &&
        rec.environment === scope.environment &&
        rec.lifecycleState !== 'revoked' &&
        rec.lifecycleState !== 'disconnected'
      ) {
        return structuredClone(rec);
      }
    }
    return null;
  }

  async listBySchool(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId?: string;
    environment?: PaymentProviderEnvironment;
    includeDisconnected?: boolean;
  }): Promise<StoredSchoolPaymentCredentialRecord[]> {
    this.assertHealthy();
    return [...this.credentials.values()]
      .filter(rec => {
        if (rec.tenantId.toLowerCase() !== scope.tenantId.toLowerCase()) return false;
        if (rec.schoolId.toLowerCase() !== scope.schoolId.toLowerCase()) return false;
        if (
          scope.schoolInstanceId &&
          rec.schoolInstanceId.toLowerCase() !== scope.schoolInstanceId.toLowerCase()
        ) {
          return false;
        }
        if (scope.environment && rec.environment !== scope.environment) return false;
        if (!scope.includeDisconnected && rec.lifecycleState === 'disconnected') return false;
        return true;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(rec => structuredClone(rec));
  }

  async saveCredential(record: StoredSchoolPaymentCredentialRecord): Promise<void> {
    this.assertHealthy();
    const existing = this.credentials.get(record.id);
    if (existing) {
      if (
        existing.tenantId !== record.tenantId ||
        existing.schoolId !== record.schoolId ||
        existing.schoolInstanceId !== record.schoolInstanceId ||
        existing.provider !== record.provider ||
        existing.environment !== record.environment
      ) {
        throw new SchoolPaymentCredentialError(
          'INVALID_INPUT',
          400,
          'SCME_PAYMENT_CREDENTIAL_SCOPE_IMMUTABLE: scope cannot be reassigned.'
        );
      }
    }
    this.credentials.set(record.id, structuredClone(record));
  }

  async findVersionByIdempotencyKey(scope: {
    tenantId: string;
    schoolId: string;
    provider: SchoolPaymentProvider;
    environment: PaymentProviderEnvironment;
    idempotencyKey: string;
  }): Promise<StoredSchoolPaymentCredentialVersion | null> {
    this.assertHealthy();
    for (const list of this.versions.values()) {
      for (const ver of list) {
        if (
          ver.tenantId.toLowerCase() === scope.tenantId.toLowerCase() &&
          ver.schoolId.toLowerCase() === scope.schoolId.toLowerCase() &&
          ver.provider === scope.provider &&
          ver.environment === scope.environment &&
          ver.idempotencyKey === scope.idempotencyKey
        ) {
          return structuredClone(ver);
        }
      }
    }
    return null;
  }

  async listVersions(credentialId: string): Promise<StoredSchoolPaymentCredentialVersion[]> {
    this.assertHealthy();
    return (this.versions.get(credentialId) ?? [])
      .slice()
      .sort((a, b) => b.versionNumber - a.versionNumber)
      .map(v => structuredClone(v));
  }

  async saveVersion(version: StoredSchoolPaymentCredentialVersion): Promise<void> {
    this.assertHealthy();
    assertCiphertextEnvelope(version.envelopeCiphertext);
    const list = this.versions.get(version.credentialId) ?? [];
    const idx = list.findIndex(v => v.id === version.id || v.versionNumber === version.versionNumber);
    if (idx >= 0) {
      list[idx] = structuredClone(version);
    } else {
      list.push(structuredClone(version));
    }
    this.versions.set(version.credentialId, list);
  }

  async findActiveWebhookSecret(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    provider: SchoolPaymentProvider;
    environment: PaymentProviderEnvironment;
  }): Promise<StoredSchoolPaymentWebhookSecret | null> {
    this.assertHealthy();
    for (const list of this.webhookSecrets.values()) {
      const match = list
        .filter(
          s =>
            s.tenantId.toLowerCase() === scope.tenantId.toLowerCase() &&
            s.schoolId.toLowerCase() === scope.schoolId.toLowerCase() &&
            s.schoolInstanceId.toLowerCase() === scope.schoolInstanceId.toLowerCase() &&
            s.provider === scope.provider &&
            s.environment === scope.environment &&
            s.status === 'active'
        )
        .sort((a, b) => b.versionNumber - a.versionNumber)[0];
      if (match) return structuredClone(match);
    }
    return null;
  }

  async saveWebhookSecret(secret: StoredSchoolPaymentWebhookSecret): Promise<void> {
    this.assertHealthy();
    assertCiphertextEnvelope(secret.envelopeCiphertext);
    const list = this.webhookSecrets.get(secret.credentialId) ?? [];
    // Supersede previous active webhook secrets when adding a new active version
    if (secret.status === 'active') {
      for (const existing of list) {
        if (existing.id !== secret.id && existing.status === 'active') {
          existing.status = 'superseded';
        }
      }
    }
    const idx = list.findIndex(s => s.id === secret.id);
    if (idx >= 0) {
      list[idx] = structuredClone(secret);
    } else {
      list.push(structuredClone(secret));
    }
    this.webhookSecrets.set(secret.credentialId, list);
  }

  async revokeWebhookSecretsForCredential(credentialId: string, revokedAt: string): Promise<void> {
    this.assertHealthy();
    const list = this.webhookSecrets.get(credentialId) ?? [];
    for (const item of list) {
      if (item.status !== 'revoked') {
        item.status = 'revoked';
        item.revokedAt = revokedAt;
      }
    }
    this.webhookSecrets.set(credentialId, list);
  }

  async appendAuditEvent(entry: SchoolPaymentCredentialAuditEntry): Promise<void> {
    this.assertHealthy();
    this.auditLog.push(Object.freeze(structuredClone(entry)));
  }

  async listAuditEvents(scope: {
    tenantId: string;
    schoolId: string;
    credentialId?: string;
    limit?: number;
  }): Promise<SchoolPaymentCredentialAuditEntry[]> {
    this.assertHealthy();
    const limit = Math.min(200, Math.max(1, scope.limit ?? 50));
    return this.auditLog
      .filter(e => {
        if (e.tenantId.toLowerCase() !== scope.tenantId.toLowerCase()) return false;
        if (e.schoolId.toLowerCase() !== scope.schoolId.toLowerCase()) return false;
        if (scope.credentialId && e.credentialId !== scope.credentialId) return false;
        return true;
      })
      .slice()
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
      .slice(0, limit)
      .map(e => structuredClone(e));
  }
}

/**
 * Durable PostgreSQL repository targeting ONLY the dedicated SCME Cloud SQL
 * tables (`control_plane.scme_school_payment_*`) using parameterized queries
 * inside a verified control-plane transaction context.
 */
export class PostgresScmeSchoolPaymentCredentialRepository
  implements SchoolPaymentCredentialRepository
{
  constructor(private readonly pool: DatabasePool) {}

  private mapCredentialRow(r: Record<string, unknown>): StoredSchoolPaymentCredentialRecord {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      schoolInstanceId: String(r.school_instance_id),
      provider: String(r.provider) as SchoolPaymentProvider,
      environment: String(r.environment) as PaymentProviderEnvironment,
      lifecycleState: String(r.lifecycle_state) as SchoolPaymentCredentialLifecycleState,
      activeVersionNumber: r.active_version_number === null ? null : Number(r.active_version_number),
      latestVersionNumber: Number(r.latest_version_number),
      providerAccountReference: r.provider_account_reference ? String(r.provider_account_reference) : null,
      storageBackend: String(r.storage_backend) as 'cloud_kms_envelope' | 'server_secret_vault',
      encryptionKeyVersionRef: String(r.encryption_key_version_ref),
      webhookSecretConfigured: Boolean(r.webhook_secret_configured),
      webhookSecretVersionNumber:
        r.webhook_secret_version_number === null ? null : Number(r.webhook_secret_version_number),
      maskedFields: Array.isArray(r.masked_fields_jsonb)
        ? (r.masked_fields_jsonb as MaskedCredentialFieldPreview[])
        : [],
      lastVerificationStatus: String(r.last_verification_status) as
        | 'unverified'
        | 'verified'
        | 'failed'
        | 'unsupported',
      lastVerificationMessage: r.last_verification_message ? String(r.last_verification_message) : null,
      lastVerifiedAt: r.last_verified_at ? new Date(String(r.last_verified_at)).toISOString() : null,
      lastAuditRef: r.last_audit_ref ? String(r.last_audit_ref) : null,
      installedBy: String(r.installed_by),
      updatedBy: String(r.updated_by),
      installedAt: new Date(String(r.installed_at)).toISOString(),
      verifiedAt: r.verified_at ? new Date(String(r.verified_at)).toISOString() : null,
      activatedAt: r.activated_at ? new Date(String(r.activated_at)).toISOString() : null,
      suspendedAt: r.suspended_at ? new Date(String(r.suspended_at)).toISOString() : null,
      revokedAt: r.revoked_at ? new Date(String(r.revoked_at)).toISOString() : null,
      disconnectedAt: r.disconnected_at ? new Date(String(r.disconnected_at)).toISOString() : null,
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString()
    };
  }

  private mapVersionRow(r: Record<string, unknown>): StoredSchoolPaymentCredentialVersion {
    return {
      id: String(r.id),
      credentialId: String(r.credential_id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      schoolInstanceId: String(r.school_instance_id),
      provider: String(r.provider) as SchoolPaymentProvider,
      environment: String(r.environment) as PaymentProviderEnvironment,
      versionNumber: Number(r.version_number),
      storageBackend: String(r.storage_backend) as 'cloud_kms_envelope' | 'server_secret_vault',
      encryptionKeyVersionRef: String(r.encryption_key_version_ref),
      envelopeCiphertext: String(r.envelope_ciphertext),
      aadContextSha256: String(r.aad_context_sha256),
      payloadSha256: String(r.payload_sha256),
      maskedFields: Array.isArray(r.masked_fields_jsonb)
        ? (r.masked_fields_jsonb as MaskedCredentialFieldPreview[])
        : [],
      versionStatus: String(r.version_status) as SchoolPaymentCredentialVersionStatus,
      compromised: Boolean(r.compromised),
      verificationStatus: String(r.verification_status) as
        | 'unverified'
        | 'verified'
        | 'failed'
        | 'unsupported',
      verificationSummary: r.verification_summary ? String(r.verification_summary) : null,
      verifiedAt: r.verified_at ? new Date(String(r.verified_at)).toISOString() : null,
      activatedAt: r.activated_at ? new Date(String(r.activated_at)).toISOString() : null,
      revokedAt: r.revoked_at ? new Date(String(r.revoked_at)).toISOString() : null,
      idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : null,
      createdBy: String(r.created_by),
      createdAt: new Date(String(r.created_at)).toISOString()
    };
  }

  private async runControlPlane<T>(fn: (client: import('../db/postgres').DatabaseClient) => Promise<T>): Promise<T> {
    try {
      return await inTransaction(this.pool, async client => {
        await applyControlPlaneContextIfConfigured(client, 'scme-school-payment-governance');
        return fn(client);
      });
    } catch (err) {
      if (err instanceof SchoolPaymentCredentialError) throw err;
      throw new SchoolPaymentCredentialError(
        'STORAGE_UNAVAILABLE',
        503,
        'SCME credential storage is unavailable; failing closed.'
      );
    }
  }

  async findById(credentialId: string): Promise<StoredSchoolPaymentCredentialRecord | null> {
    return this.runControlPlane(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.scme_school_payment_credentials WHERE id = $1 LIMIT 1`,
        [credentialId]
      );
      return res.rows[0] ? this.mapCredentialRow(res.rows[0] as Record<string, unknown>) : null;
    });
  }

  async findActiveSlot(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    provider: SchoolPaymentProvider;
    environment: PaymentProviderEnvironment;
  }): Promise<StoredSchoolPaymentCredentialRecord | null> {
    return this.runControlPlane(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.scme_school_payment_credentials
         WHERE tenant_id = $1
           AND school_id = $2
           AND school_instance_id = $3
           AND provider = $4
           AND environment = $5
           AND lifecycle_state NOT IN ('revoked', 'disconnected')
         LIMIT 1`,
        [scope.tenantId, scope.schoolId, scope.schoolInstanceId, scope.provider, scope.environment]
      );
      return res.rows[0] ? this.mapCredentialRow(res.rows[0] as Record<string, unknown>) : null;
    });
  }

  async listBySchool(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId?: string;
    environment?: PaymentProviderEnvironment;
    includeDisconnected?: boolean;
  }): Promise<StoredSchoolPaymentCredentialRecord[]> {
    return this.runControlPlane(async client => {
      const params: unknown[] = [scope.tenantId, scope.schoolId];
      const clauses = ['tenant_id = $1', 'school_id = $2'];
      if (scope.schoolInstanceId) {
        params.push(scope.schoolInstanceId);
        clauses.push(`school_instance_id = $${params.length}`);
      }
      if (scope.environment) {
        params.push(scope.environment);
        clauses.push(`environment = $${params.length}`);
      }
      if (!scope.includeDisconnected) {
        clauses.push(`lifecycle_state <> 'disconnected'`);
      }
      const res = await client.query(
        `SELECT * FROM control_plane.scme_school_payment_credentials
         WHERE ${clauses.join(' AND ')}
         ORDER BY updated_at DESC`,
        params
      );
      return res.rows.map(r => this.mapCredentialRow(r as Record<string, unknown>));
    });
  }

  async saveCredential(record: StoredSchoolPaymentCredentialRecord): Promise<void> {
    await this.runControlPlane(async client => {
      await client.query(
        `INSERT INTO control_plane.scme_school_payment_credentials (
           id, tenant_id, school_id, school_instance_id, provider, environment,
           lifecycle_state, active_version_number, latest_version_number,
           provider_account_reference, storage_backend, encryption_key_version_ref,
           webhook_secret_configured, webhook_secret_version_number, masked_fields_jsonb,
           last_verification_status, last_verification_message, last_verified_at,
           last_audit_ref, installed_by, updated_by, installed_at, verified_at,
           activated_at, suspended_at, revoked_at, disconnected_at, created_at, updated_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29
         )
         ON CONFLICT (id) DO UPDATE SET
           lifecycle_state = EXCLUDED.lifecycle_state,
           active_version_number = EXCLUDED.active_version_number,
           latest_version_number = EXCLUDED.latest_version_number,
           provider_account_reference = EXCLUDED.provider_account_reference,
           storage_backend = EXCLUDED.storage_backend,
           encryption_key_version_ref = EXCLUDED.encryption_key_version_ref,
           webhook_secret_configured = EXCLUDED.webhook_secret_configured,
           webhook_secret_version_number = EXCLUDED.webhook_secret_version_number,
           masked_fields_jsonb = EXCLUDED.masked_fields_jsonb,
           last_verification_status = EXCLUDED.last_verification_status,
           last_verification_message = EXCLUDED.last_verification_message,
           last_verified_at = EXCLUDED.last_verified_at,
           last_audit_ref = EXCLUDED.last_audit_ref,
           updated_by = EXCLUDED.updated_by,
           verified_at = EXCLUDED.verified_at,
           activated_at = EXCLUDED.activated_at,
           suspended_at = EXCLUDED.suspended_at,
           revoked_at = EXCLUDED.revoked_at,
           disconnected_at = EXCLUDED.disconnected_at,
           updated_at = EXCLUDED.updated_at`,
        [
          record.id,
          record.tenantId,
          record.schoolId,
          record.schoolInstanceId,
          record.provider,
          record.environment,
          record.lifecycleState,
          record.activeVersionNumber,
          record.latestVersionNumber,
          record.providerAccountReference,
          record.storageBackend,
          record.encryptionKeyVersionRef,
          record.webhookSecretConfigured,
          record.webhookSecretVersionNumber,
          JSON.stringify(record.maskedFields),
          record.lastVerificationStatus,
          record.lastVerificationMessage,
          record.lastVerifiedAt,
          record.lastAuditRef,
          record.installedBy,
          record.updatedBy,
          record.installedAt,
          record.verifiedAt,
          record.activatedAt,
          record.suspendedAt,
          record.revokedAt,
          record.disconnectedAt,
          record.createdAt,
          record.updatedAt
        ]
      );
    });
  }

  async findVersionByIdempotencyKey(scope: {
    tenantId: string;
    schoolId: string;
    provider: SchoolPaymentProvider;
    environment: PaymentProviderEnvironment;
    idempotencyKey: string;
  }): Promise<StoredSchoolPaymentCredentialVersion | null> {
    return this.runControlPlane(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.scme_school_payment_credential_versions
         WHERE tenant_id = $1 AND school_id = $2 AND provider = $3
           AND environment = $4 AND idempotency_key = $5
         LIMIT 1`,
        [scope.tenantId, scope.schoolId, scope.provider, scope.environment, scope.idempotencyKey]
      );
      return res.rows[0] ? this.mapVersionRow(res.rows[0] as Record<string, unknown>) : null;
    });
  }

  async listVersions(credentialId: string): Promise<StoredSchoolPaymentCredentialVersion[]> {
    return this.runControlPlane(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.scme_school_payment_credential_versions
         WHERE credential_id = $1
         ORDER BY version_number DESC`,
        [credentialId]
      );
      return res.rows.map(r => this.mapVersionRow(r as Record<string, unknown>));
    });
  }

  async saveVersion(version: StoredSchoolPaymentCredentialVersion): Promise<void> {
    assertCiphertextEnvelope(version.envelopeCiphertext);
    await this.runControlPlane(async client => {
      await client.query(
        `INSERT INTO control_plane.scme_school_payment_credential_versions (
           id, credential_id, tenant_id, school_id, school_instance_id, provider, environment,
           version_number, storage_backend, encryption_key_version_ref, envelope_ciphertext,
           aad_context_sha256, payload_sha256, masked_fields_jsonb, version_status, compromised,
           verification_status, verification_summary, verified_at, activated_at, revoked_at,
           idempotency_key, created_by, created_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24
         )
         ON CONFLICT (credential_id, version_number) DO UPDATE SET
           storage_backend = EXCLUDED.storage_backend,
           encryption_key_version_ref = EXCLUDED.encryption_key_version_ref,
           envelope_ciphertext = EXCLUDED.envelope_ciphertext,
           version_status = EXCLUDED.version_status,
           compromised = EXCLUDED.compromised,
           verification_status = EXCLUDED.verification_status,
           verification_summary = EXCLUDED.verification_summary,
           verified_at = EXCLUDED.verified_at,
           activated_at = EXCLUDED.activated_at,
           revoked_at = EXCLUDED.revoked_at`,
        [
          version.id,
          version.credentialId,
          version.tenantId,
          version.schoolId,
          version.schoolInstanceId,
          version.provider,
          version.environment,
          version.versionNumber,
          version.storageBackend,
          version.encryptionKeyVersionRef,
          version.envelopeCiphertext,
          version.aadContextSha256,
          version.payloadSha256,
          JSON.stringify(version.maskedFields),
          version.versionStatus,
          version.compromised,
          version.verificationStatus,
          version.verificationSummary,
          version.verifiedAt,
          version.activatedAt,
          version.revokedAt,
          version.idempotencyKey,
          version.createdBy,
          version.createdAt
        ]
      );
    });
  }

  async findActiveWebhookSecret(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    provider: SchoolPaymentProvider;
    environment: PaymentProviderEnvironment;
  }): Promise<StoredSchoolPaymentWebhookSecret | null> {
    return this.runControlPlane(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.scme_school_payment_webhook_secrets
         WHERE tenant_id = $1 AND school_id = $2 AND school_instance_id = $3
           AND provider = $4 AND environment = $5 AND status = 'active'
         ORDER BY version_number DESC
         LIMIT 1`,
        [scope.tenantId, scope.schoolId, scope.schoolInstanceId, scope.provider, scope.environment]
      );
      const r = res.rows[0] as Record<string, unknown> | undefined;
      if (!r) return null;
      return {
        id: String(r.id),
        credentialId: String(r.credential_id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        schoolInstanceId: String(r.school_instance_id),
        provider: String(r.provider) as SchoolPaymentProvider,
        environment: String(r.environment) as PaymentProviderEnvironment,
        versionNumber: Number(r.version_number),
        storageBackend: String(r.storage_backend) as 'cloud_kms_envelope' | 'server_secret_vault',
        encryptionKeyVersionRef: String(r.encryption_key_version_ref),
        envelopeCiphertext: String(r.envelope_ciphertext),
        aadContextSha256: String(r.aad_context_sha256),
        payloadSha256: String(r.payload_sha256),
        status: String(r.status) as 'active' | 'superseded' | 'revoked',
        createdBy: String(r.created_by),
        createdAt: new Date(String(r.created_at)).toISOString(),
        revokedAt: r.revoked_at ? new Date(String(r.revoked_at)).toISOString() : null
      };
    });
  }

  async saveWebhookSecret(secret: StoredSchoolPaymentWebhookSecret): Promise<void> {
    assertCiphertextEnvelope(secret.envelopeCiphertext);
    await this.runControlPlane(async client => {
      if (secret.status === 'active') {
        await client.query(
          `UPDATE control_plane.scme_school_payment_webhook_secrets
           SET status = 'superseded'
           WHERE credential_id = $1 AND status = 'active' AND id <> $2`,
          [secret.credentialId, secret.id]
        );
      }
      await client.query(
        `INSERT INTO control_plane.scme_school_payment_webhook_secrets (
           id, credential_id, tenant_id, school_id, school_instance_id, provider, environment,
           version_number, storage_backend, encryption_key_version_ref, envelope_ciphertext,
           aad_context_sha256, payload_sha256, status, created_by, created_at, revoked_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          secret.id,
          secret.credentialId,
          secret.tenantId,
          secret.schoolId,
          secret.schoolInstanceId,
          secret.provider,
          secret.environment,
          secret.versionNumber,
          secret.storageBackend,
          secret.encryptionKeyVersionRef,
          secret.envelopeCiphertext,
          secret.aadContextSha256,
          secret.payloadSha256,
          secret.status,
          secret.createdBy,
          secret.createdAt,
          secret.revokedAt
        ]
      );
    });
  }

  async revokeWebhookSecretsForCredential(credentialId: string, revokedAt: string): Promise<void> {
    await this.runControlPlane(async client => {
      await client.query(
        `UPDATE control_plane.scme_school_payment_webhook_secrets
         SET status = 'revoked', revoked_at = $2
         WHERE credential_id = $1 AND status <> 'revoked'`,
        [credentialId, revokedAt]
      );
    });
  }

  async appendAuditEvent(entry: SchoolPaymentCredentialAuditEntry): Promise<void> {
    await this.runControlPlane(async client => {
      await client.query(
        `INSERT INTO control_plane.scme_school_payment_credential_audit (
           id, credential_id, tenant_id, school_id, school_instance_id, provider, environment,
           action, outcome, actor_identity, workload_identity, denial_reason, reason,
           version_number, correlation_id, recorded_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          entry.auditId,
          entry.credentialId,
          entry.tenantId,
          entry.schoolId,
          entry.schoolInstanceId,
          entry.provider,
          entry.environment,
          entry.action,
          entry.outcome,
          entry.actorIdentity,
          entry.workloadIdentity,
          entry.denialReason,
          entry.reason,
          entry.versionNumber,
          entry.correlationId,
          entry.recordedAt
        ]
      );
    });
  }

  async listAuditEvents(scope: {
    tenantId: string;
    schoolId: string;
    credentialId?: string;
    limit?: number;
  }): Promise<SchoolPaymentCredentialAuditEntry[]> {
    const limit = Math.min(200, Math.max(1, scope.limit ?? 50));
    return this.runControlPlane(async client => {
      const params: unknown[] = [scope.tenantId, scope.schoolId];
      const clauses = ['tenant_id = $1', 'school_id = $2'];
      if (scope.credentialId) {
        params.push(scope.credentialId);
        clauses.push(`credential_id = $${params.length}`);
      }
      params.push(limit);
      const res = await client.query(
        `SELECT * FROM control_plane.scme_school_payment_credential_audit
         WHERE ${clauses.join(' AND ')}
         ORDER BY recorded_at DESC
         LIMIT $${params.length}`,
        params
      );
      return res.rows.map(r => {
        const row = r as Record<string, unknown>;
        return {
          auditId: String(row.id),
          credentialId: row.credential_id ? String(row.credential_id) : null,
          tenantId: String(row.tenant_id),
          schoolId: String(row.school_id),
          schoolInstanceId: String(row.school_instance_id),
          provider: row.provider ? (String(row.provider) as SchoolPaymentProvider) : null,
          environment: row.environment ? (String(row.environment) as PaymentProviderEnvironment) : null,
          action: String(row.action) as SchoolPaymentCredentialAuditAction,
          outcome: String(row.outcome) as SchoolPaymentCredentialAuditOutcome,
          actorIdentity: String(row.actor_identity),
          workloadIdentity: row.workload_identity ? String(row.workload_identity) : null,
          denialReason: row.denial_reason ? String(row.denial_reason) : null,
          reason: row.reason ? String(row.reason) : null,
          versionNumber: row.version_number === null ? null : Number(row.version_number),
          correlationId: String(row.correlation_id),
          recordedAt: new Date(String(row.recorded_at)).toISOString()
        };
      });
    });
  }
}

export interface ProviderConnectionVerificationResult {
  readonly verified: boolean;
  readonly supported: boolean;
  readonly providerStatus: string;
  readonly accountReference?: string | null;
  readonly message: string;
}

export type SchoolPaymentConnectionVerifier = (input: {
  provider: SchoolPaymentProvider;
  environment: PaymentProviderEnvironment;
  credentials: PaymentProviderCredentialBundle;
  correlationId: string;
  timeoutMs: number;
}) => Promise<ProviderConnectionVerificationResult>;

/**
 * Default live provider connection verifier delegating to the strict HTTPS
 * allowlisted `SchoolPaymentRuntimeAdapters` health checks (and honestly
 * reporting `unsupported` for `bank_transfer` without faking success).
 */
export function createDefaultSchoolPaymentConnectionVerifier(
  adapters: SchoolPaymentRuntimeAdapters = createSchoolPaymentRuntimeAdapters()
): SchoolPaymentConnectionVerifier {
  return async ({ provider, environment, credentials, correlationId, timeoutMs }) => {
    const cap = getSchoolPaymentProviderCapability(provider);
    if (!cap.supportsAutomatedConnectionVerification) {
      return {
        verified: false,
        supported: false,
        providerStatus: 'verification_not_supported',
        message: cap.verificationMethodDescription
      };
    }

    const adapter = adapters[provider];
    if (!adapter) {
      return {
        verified: false,
        supported: false,
        providerStatus: 'adapter_not_available',
        message: `No automated verification adapter is available for ${cap.displayName}.`
      };
    }

    const signal = AbortSignal.timeout(timeoutMs);
    const knownSecrets = Object.values(credentials).filter(Boolean);
    try {
      const health = await adapter.healthCheck(
        {
          ...credentials,
          environment
        },
        {
          idempotencyKey: `verify-${provider}-${environment}-${correlationId}`,
          correlationId,
          signal
        }
      );
      if (health.healthy) {
        return {
          verified: true,
          supported: true,
          providerStatus: health.providerStatus,
          message: `${cap.displayName} (${environment}) credentials verified over HTTPS.`
        };
      }
      return {
        verified: false,
        supported: true,
        providerStatus: health.providerStatus,
        message: `${cap.displayName} (${environment}) rejected the credentials (${health.providerStatus}).`
      };
    } catch (err) {
      const safe = sanitizePaymentSecretText(
        err instanceof Error ? err.message : 'Provider verification request failed.',
        knownSecrets
      );
      return {
        verified: false,
        supported: true,
        providerStatus: 'verification_error',
        message: `${cap.displayName} (${environment}) connection verification failed: ${safe}`
      };
    }
  };
}

export interface ScmeSchoolPaymentCredentialServiceOptions {
  readonly repository: SchoolPaymentCredentialRepository;
  readonly encryptionProvider: ScmeEncryptionProvider;
  /**
   * When true (default in production), refuses fallback to ServerSecretVault
   * and requires Cloud KMS envelope encryption; fails closed if KMS is unavailable.
   */
  readonly requireKmsEnvelope?: boolean;
  readonly connectionVerifier?: SchoolPaymentConnectionVerifier;
  readonly workloadAssertionSigningSecret?: string;
  readonly verificationTimeoutMs?: number;
  readonly onLog?: (entry: Record<string, unknown>) => void;
}

export interface AuthorizedRuntimeCredentialResult {
  readonly lease: ScmeRuntimeCredentialLeaseMetadata;
  readonly credentials: PaymentProviderCredentialBundle;
}

export class ScmeSchoolPaymentCredentialService {
  private readonly requireKmsEnvelope: boolean;
  private readonly connectionVerifier: SchoolPaymentConnectionVerifier;
  private readonly verificationTimeoutMs: number;
  private readonly runtimeBindings = new Map<string, SchoolPaymentRuntimeBindingSpec>();

  constructor(private readonly options: ScmeSchoolPaymentCredentialServiceOptions) {
    this.requireKmsEnvelope =
      options.requireKmsEnvelope ?? process.env.NODE_ENV === 'production';
    this.connectionVerifier =
      options.connectionVerifier ?? createDefaultSchoolPaymentConnectionVerifier();
    this.verificationTimeoutMs = options.verificationTimeoutMs ?? 10_000;
  }

  /**
   * Registers or updates an authorized SCME workload binding establishing which
   * dedicated per-school runtime Job identity may retrieve credentials for a
   * specific school and environment.
   */
  registerRuntimeBinding(binding: SchoolPaymentRuntimeBindingSpec): void {
    this.runtimeBindings.set(binding.bindingId, structuredClone(binding));
  }

  getRuntimeBinding(bindingId: string): SchoolPaymentRuntimeBindingSpec | null {
    const found = this.runtimeBindings.get(bindingId);
    return found ? structuredClone(found) : null;
  }

  listRuntimeBindingsForSchool(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId?: string;
  }): SchoolPaymentRuntimeBindingSpec[] {
    return [...this.runtimeBindings.values()]
      .filter(
        b =>
          b.tenantId.toLowerCase() === scope.tenantId.toLowerCase() &&
          b.schoolId.toLowerCase() === scope.schoolId.toLowerCase() &&
          (!scope.schoolInstanceId ||
            b.schoolInstanceId.toLowerCase() === scope.schoolInstanceId.toLowerCase())
      )
      .map(b => structuredClone(b));
  }

  private assertValidActor(actor: SchoolPaymentAdminActor): void {
    if (
      !actor ||
      !actor.userId?.trim() ||
      !UUID_RE.test(actor.tenantId || '') ||
      !UUID_RE.test(actor.schoolId || '') ||
      !actor.schoolInstanceId?.trim()
    ) {
      throw new SchoolPaymentCredentialError(
        'UNAUTHORIZED',
        401,
        'Authenticated school administrator identity with authoritative tenant and school scope is required.'
      );
    }
  }

  private async encryptPayload(
    plaintext: string,
    aadContext: string
  ): Promise<{
    envelopeCiphertext: string;
    storageBackend: 'cloud_kms_envelope' | 'server_secret_vault';
    encryptionKeyVersionRef: string;
  }> {
    const kmsManager = this.options.encryptionProvider.getKmsManager();
    if (kmsManager && kmsManager.isConfigured()) {
      try {
        const res = await this.options.encryptionProvider.encryptWithKmsEnvelope(
          plaintext,
          aadContext
        );
        return {
          envelopeCiphertext: res.envelope,
          storageBackend: 'cloud_kms_envelope',
          encryptionKeyVersionRef: res.kmsKeyVersionName
        };
      } catch {
        throw new SchoolPaymentCredentialError(
          'ENCRYPTION_UNAVAILABLE',
          503,
          'Cloud KMS envelope encryption failed; refusing to store credentials.'
        );
      }
    }

    if (this.requireKmsEnvelope) {
      throw new SchoolPaymentCredentialError(
        'ENCRYPTION_UNAVAILABLE',
        503,
        'Cloud KMS envelope encryption is required but unavailable; failing closed.'
      );
    }

    try {
      const vault = this.options.encryptionProvider.encryptForVault(plaintext);
      return {
        envelopeCiphertext: vault.envelope,
        storageBackend: 'server_secret_vault',
        encryptionKeyVersionRef: `vault:${vault.keyId}`
      };
    } catch {
      throw new SchoolPaymentCredentialError(
        'ENCRYPTION_UNAVAILABLE',
        503,
        'SCME vault encryption is unavailable; failing closed.'
      );
    }
  }

  private async decryptPayload(
    envelopeCiphertext: string,
    storageBackend: 'cloud_kms_envelope' | 'server_secret_vault',
    aadContext: string
  ): Promise<{ plaintext: string; needsRewrap: boolean; kmsKeyVersionName?: string }> {
    if (storageBackend === 'cloud_kms_envelope' || envelopeCiphertext.startsWith('kms-v1.')) {
      try {
        const res = await this.options.encryptionProvider.decryptWithKmsEnvelope(
          envelopeCiphertext,
          aadContext
        );
        return {
          plaintext: res.plaintext,
          needsRewrap: res.needsRewrap,
          kmsKeyVersionName: res.kmsKeyVersionName
        };
      } catch {
        throw new SchoolPaymentCredentialError(
          'ENCRYPTION_UNAVAILABLE',
          503,
          'Cloud KMS envelope decryption failed; failing closed.'
        );
      }
    }

    try {
      const plaintext = this.options.encryptionProvider.decryptFromVault(envelopeCiphertext);
      const inspected = this.options.encryptionProvider.inspectVaultEnvelope(envelopeCiphertext);
      return {
        plaintext,
        needsRewrap: !inspected.isActiveKey
      };
    } catch {
      throw new SchoolPaymentCredentialError(
        'ENCRYPTION_UNAVAILABLE',
        503,
        'SCME vault decryption failed; failing closed.'
      );
    }
  }

  private toVersionSummary(v: StoredSchoolPaymentCredentialVersion): SchoolPaymentCredentialVersionSummary {
    return {
      versionId: v.id,
      versionNumber: v.versionNumber,
      status: v.versionStatus,
      storageBackend: v.storageBackend,
      encryptionKeyVersionRef: v.encryptionKeyVersionRef,
      payloadSha256Prefix: v.payloadSha256.slice(0, 12),
      maskedFields: v.maskedFields.map(f => ({ ...f })),
      verificationStatus: v.verificationStatus,
      verificationSummary: v.verificationSummary,
      verifiedAt: v.verifiedAt,
      activatedAt: v.activatedAt,
      revokedAt: v.revokedAt,
      compromised: v.compromised,
      createdBy: v.createdBy,
      createdAt: v.createdAt
    };
  }

  private toConfigSummary(
    rec: StoredSchoolPaymentCredentialRecord,
    versions?: StoredSchoolPaymentCredentialVersion[]
  ): SchoolPaymentProviderConfigSummary {
    return {
      credentialId: rec.id,
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      lifecycleState: rec.lifecycleState,
      activeVersionNumber: rec.activeVersionNumber,
      latestVersionNumber: rec.latestVersionNumber,
      providerAccountReference: rec.providerAccountReference,
      storageBackend: rec.storageBackend,
      encryptionKeyVersionRef: rec.encryptionKeyVersionRef,
      webhookSecretConfigured: rec.webhookSecretConfigured,
      webhookSecretVersionNumber: rec.webhookSecretVersionNumber,
      maskedFields: rec.maskedFields.map(f => ({ ...f })),
      installedAt: rec.installedAt,
      verifiedAt: rec.verifiedAt,
      activatedAt: rec.activatedAt,
      suspendedAt: rec.suspendedAt,
      revokedAt: rec.revokedAt,
      disconnectedAt: rec.disconnectedAt,
      lastVerificationStatus: rec.lastVerificationStatus,
      lastVerificationMessage: rec.lastVerificationMessage,
      lastVerifiedAt: rec.lastVerifiedAt,
      lastAuditRef: rec.lastAuditRef,
      capabilities: getSchoolPaymentProviderCapability(rec.provider),
      ...(versions ? { versions: versions.map(v => this.toVersionSummary(v)) } : {}),
      updatedAt: rec.updatedAt
    };
  }

  private async recordAudit(input: {
    credentialId: string | null;
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    provider: SchoolPaymentProvider | null;
    environment: PaymentProviderEnvironment | null;
    action: SchoolPaymentCredentialAuditAction;
    outcome: SchoolPaymentCredentialAuditOutcome;
    actorIdentity: string;
    workloadIdentity?: string | null;
    denialReason?: string | null;
    reason?: string | null;
    versionNumber?: number | null;
    correlationId: string;
    knownSecrets?: readonly string[];
  }): Promise<string> {
    const auditId = randomUUID();
    const entry: SchoolPaymentCredentialAuditEntry = {
      auditId,
      credentialId: input.credentialId,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolInstanceId: input.schoolInstanceId,
      provider: input.provider,
      environment: input.environment,
      action: input.action,
      outcome: input.outcome,
      actorIdentity: input.actorIdentity,
      workloadIdentity: input.workloadIdentity ?? null,
      denialReason: input.denialReason
        ? sanitizePaymentSecretText(input.denialReason, input.knownSecrets)
        : null,
      reason: input.reason
        ? sanitizePaymentSecretText(input.reason, input.knownSecrets)
        : null,
      versionNumber: input.versionNumber ?? null,
      correlationId: input.correlationId,
      recordedAt: new Date().toISOString()
    };
    await this.options.repository.appendAuditEvent(entry);
    this.options.onLog?.({
      service: 'scme-school-payment-credentials',
      auditId,
      action: entry.action,
      outcome: entry.outcome,
      tenantId: entry.tenantId,
      schoolId: entry.schoolId,
      schoolInstanceId: entry.schoolInstanceId,
      provider: entry.provider,
      environment: entry.environment,
      versionNumber: entry.versionNumber,
      correlationId: entry.correlationId
    });
    return auditId;
  }

  private async loadOwnedCredentialOrDeny(
    actor: SchoolPaymentAdminActor,
    credentialId: string,
    action: SchoolPaymentCredentialAuditAction
  ): Promise<StoredSchoolPaymentCredentialRecord> {
    this.assertValidActor(actor);
    if (!UUID_RE.test(credentialId || '')) {
      throw new SchoolPaymentCredentialError('INVALID_INPUT', 400, 'Invalid credentialId format.');
    }
    const existing = await this.options.repository.findById(credentialId);
    if (!existing) {
      throw new SchoolPaymentCredentialError('NOT_FOUND', 404, 'Payment provider configuration not found.');
    }
    if (
      existing.tenantId.toLowerCase() !== actor.tenantId.toLowerCase() ||
      existing.schoolId.toLowerCase() !== actor.schoolId.toLowerCase()
    ) {
      await this.recordAudit({
        credentialId: existing.id,
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        schoolInstanceId: actor.schoolInstanceId,
        provider: existing.provider,
        environment: existing.environment,
        action,
        outcome: 'DENIED',
        actorIdentity: actor.userId,
        denialReason: 'CROSS_SCHOOL_ACCESS_DENIED',
        correlationId: actor.correlationId || randomUUID()
      }).catch(() => {});
      throw new SchoolPaymentCredentialError(
        'CROSS_SCHOOL_ACCESS_DENIED',
        403,
        'Access denied: payment provider configuration belongs to another school.'
      );
    }
    return existing;
  }

  async installCredentials(
    actor: SchoolPaymentAdminActor,
    request: InstallSchoolPaymentCredentialRequest
  ): Promise<SchoolPaymentLifecycleActionResult> {
    this.assertValidActor(actor);
    const correlationId = actor.correlationId || randomUUID();
    const idempotencyKey = request.idempotencyKey?.trim() || null;

    let validated;
    try {
      validated = validateAndNormalizeProviderCredentials({
        provider: request.provider,
        environment: request.environment,
        credentials: request.credentials as Record<string, unknown>,
        webhookSecret: request.webhookSecret,
        providerAccountReference: request.providerAccountReference
      });
    } catch (err) {
      const msg = sanitizePaymentSecretText(
        err instanceof Error ? err.message : 'Invalid payment provider credentials.',
        Object.values(request.credentials || {})
      );
      await this.recordAudit({
        credentialId: null,
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        schoolInstanceId: actor.schoolInstanceId,
        provider: request.provider ?? null,
        environment: request.environment ?? null,
        action: 'INSTALL',
        outcome: 'FAILED',
        actorIdentity: actor.userId,
        denialReason: msg,
        correlationId
      }).catch(() => {});
      throw new SchoolPaymentCredentialError('INVALID_INPUT', 400, msg);
    }

    const knownSecrets = [
      ...Object.values(validated.normalizedCredentials),
      ...(validated.normalizedWebhookSecret ? [validated.normalizedWebhookSecret] : [])
    ];

    if (idempotencyKey) {
      const priorVer = await this.options.repository.findVersionByIdempotencyKey({
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        provider: request.provider,
        environment: request.environment,
        idempotencyKey
      });
      if (priorVer) {
        const priorCred = await this.options.repository.findById(priorVer.credentialId);
        if (priorCred) {
          const versions = await this.options.repository.listVersions(priorCred.id);
          return {
            config: this.toConfigSummary(priorCred, versions),
            auditEventId: priorCred.lastAuditRef || correlationId,
            actionNotice: 'Idempotent installation replay returned existing SCME configuration.',
            idempotentReplay: true
          };
        }
      }
    }

    const existingSlot = await this.options.repository.findActiveSlot({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      schoolInstanceId: actor.schoolInstanceId,
      provider: request.provider,
      environment: request.environment
    });
    if (existingSlot) {
      throw new SchoolPaymentCredentialError(
        'CONFLICT',
        409,
        `An existing ${request.provider} (${request.environment}) configuration already exists for this school. Use credential rotation to update keys or disconnect/revoke first.`
      );
    }

    const credentialId = randomUUID();
    const versionNumber = 1;
    const nowIso = new Date().toISOString();
    const aadContext = buildCredentialAadContext({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      schoolInstanceId: actor.schoolInstanceId,
      provider: request.provider,
      environment: request.environment,
      credentialId,
      versionNumber,
      kind: 'credentials'
    });
    const plaintextJson = JSON.stringify(validated.normalizedCredentials);
    const encrypted = await this.encryptPayload(plaintextJson, aadContext);

    let webhookVersion: StoredSchoolPaymentWebhookSecret | null = null;
    if (validated.normalizedWebhookSecret) {
      const whAad = buildCredentialAadContext({
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        schoolInstanceId: actor.schoolInstanceId,
        provider: request.provider,
        environment: request.environment,
        credentialId,
        versionNumber: 1,
        kind: 'webhook_secret'
      });
      const whEncrypted = await this.encryptPayload(validated.normalizedWebhookSecret, whAad);
      webhookVersion = {
        id: randomUUID(),
        credentialId,
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        schoolInstanceId: actor.schoolInstanceId,
        provider: request.provider,
        environment: request.environment,
        versionNumber: 1,
        storageBackend: whEncrypted.storageBackend,
        encryptionKeyVersionRef: whEncrypted.encryptionKeyVersionRef,
        envelopeCiphertext: whEncrypted.envelopeCiphertext,
        aadContextSha256: sha256Hex(whAad),
        payloadSha256: sha256Hex(validated.normalizedWebhookSecret),
        status: 'active',
        createdBy: actor.userId,
        createdAt: nowIso,
        revokedAt: null
      };
    }

    const versionRecord: StoredSchoolPaymentCredentialVersion = {
      id: randomUUID(),
      credentialId,
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      schoolInstanceId: actor.schoolInstanceId,
      provider: request.provider,
      environment: request.environment,
      versionNumber,
      storageBackend: encrypted.storageBackend,
      encryptionKeyVersionRef: encrypted.encryptionKeyVersionRef,
      envelopeCiphertext: encrypted.envelopeCiphertext,
      aadContextSha256: sha256Hex(aadContext),
      payloadSha256: sha256Hex(plaintextJson),
      maskedFields: [...validated.maskedFields],
      versionStatus: 'pending_verification',
      compromised: false,
      verificationStatus: 'unverified',
      verificationSummary: null,
      verifiedAt: null,
      activatedAt: null,
      revokedAt: null,
      idempotencyKey,
      createdBy: actor.userId,
      createdAt: nowIso
    };

    const record: StoredSchoolPaymentCredentialRecord = {
      id: credentialId,
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      schoolInstanceId: actor.schoolInstanceId,
      provider: request.provider,
      environment: request.environment,
      lifecycleState: 'installed',
      activeVersionNumber: null,
      latestVersionNumber: versionNumber,
      providerAccountReference: validated.derivedAccountReference,
      storageBackend: encrypted.storageBackend,
      encryptionKeyVersionRef: encrypted.encryptionKeyVersionRef,
      webhookSecretConfigured: Boolean(webhookVersion),
      webhookSecretVersionNumber: webhookVersion ? 1 : null,
      maskedFields: [...validated.maskedFields],
      lastVerificationStatus: 'unverified',
      lastVerificationMessage: null,
      lastVerifiedAt: null,
      lastAuditRef: null,
      installedBy: actor.userId,
      updatedBy: actor.userId,
      installedAt: nowIso,
      verifiedAt: null,
      activatedAt: null,
      suspendedAt: null,
      revokedAt: null,
      disconnectedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    await this.options.repository.saveCredential(record);
    await this.options.repository.saveVersion(versionRecord);
    if (webhookVersion) {
      await this.options.repository.saveWebhookSecret(webhookVersion);
    }

    const auditEventId = await this.recordAudit({
      credentialId,
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      schoolInstanceId: actor.schoolInstanceId,
      provider: request.provider,
      environment: request.environment,
      action: 'INSTALL',
      outcome: 'ALLOWED',
      actorIdentity: actor.userId,
      versionNumber,
      correlationId,
      knownSecrets
    });
    record.lastAuditRef = auditEventId;
    await this.options.repository.saveCredential(record);

    return {
      config: this.toConfigSummary(record, [versionRecord]),
      auditEventId,
      actionNotice: `Credentials encrypted and installed in SCME for ${request.provider} (${request.environment}). Verify connection before activation.`
    };
  }

  async verifyConnection(
    actor: SchoolPaymentAdminActor,
    credentialId: string,
    options?: { versionNumber?: number }
  ): Promise<SchoolPaymentVerificationReport> {
    const rec = await this.loadOwnedCredentialOrDeny(actor, credentialId, 'VERIFY_CONNECTION');
    const correlationId = actor.correlationId || randomUUID();

    if (rec.lifecycleState === 'revoked' || rec.lifecycleState === 'disconnected') {
      throw new SchoolPaymentCredentialError(
        'INVALID_LIFECYCLE_TRANSITION',
        409,
        `Cannot verify credentials in '${rec.lifecycleState}' state.`
      );
    }

    const versions = await this.options.repository.listVersions(rec.id);
    const targetVersionNumber = options?.versionNumber ?? rec.latestVersionNumber;
    const targetVersion = versions.find(v => v.versionNumber === targetVersionNumber);
    if (!targetVersion) {
      throw new SchoolPaymentCredentialError('NOT_FOUND', 404, `Credential version v${targetVersionNumber} not found.`);
    }
    if (targetVersion.compromised || targetVersion.versionStatus === 'revoked') {
      throw new SchoolPaymentCredentialError(
        'COMPROMISED_OR_REVOKED_VERSION',
        409,
        'Cannot verify a revoked or compromised credential version.'
      );
    }

    const aadContext = buildCredentialAadContext({
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      credentialId: rec.id,
      versionNumber: targetVersion.versionNumber,
      kind: 'credentials'
    });

    const decrypted = await this.decryptPayload(
      targetVersion.envelopeCiphertext,
      targetVersion.storageBackend,
      aadContext
    );
    const bundle = JSON.parse(decrypted.plaintext) as PaymentProviderCredentialBundle;
    const knownSecrets = Object.values(bundle).filter(Boolean);

    const verification = await this.connectionVerifier({
      provider: rec.provider,
      environment: rec.environment,
      credentials: bundle,
      correlationId,
      timeoutMs: this.verificationTimeoutMs
    });

    const checkedAt = new Date().toISOString();
    const safeMessage = sanitizePaymentSecretText(verification.message, knownSecrets);
    const outcome: 'verified' | 'failed' | 'unsupported' = !verification.supported
      ? 'unsupported'
      : verification.verified
        ? 'verified'
        : 'failed';

    targetVersion.verificationStatus = outcome;
    targetVersion.verificationSummary = safeMessage;
    if (outcome === 'verified') {
      targetVersion.verifiedAt = checkedAt;
      if (targetVersion.versionStatus !== 'active') {
        targetVersion.versionStatus = 'verified';
      }
    } else if (outcome === 'failed') {
      if (targetVersion.versionStatus !== 'active') {
        targetVersion.versionStatus = 'failed';
      }
    }
    await this.options.repository.saveVersion(targetVersion);

    rec.lastVerificationStatus = outcome;
    rec.lastVerificationMessage = safeMessage;
    rec.lastVerifiedAt = checkedAt;
    rec.updatedBy = actor.userId;
    rec.updatedAt = checkedAt;
    if (verification.accountReference) {
      rec.providerAccountReference = verification.accountReference;
    }
    if (outcome === 'verified') {
      rec.verifiedAt = checkedAt;
      if (rec.lifecycleState !== 'active' && rec.lifecycleState !== 'rotation_pending') {
        rec.lifecycleState = 'verified';
      }
    } else if (outcome === 'failed' && rec.lifecycleState !== 'active' && rec.lifecycleState !== 'rotation_pending') {
      rec.lifecycleState = 'failed';
    }

    const auditEventId = await this.recordAudit({
      credentialId: rec.id,
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      action: 'VERIFY_CONNECTION',
      outcome: outcome === 'verified' ? 'ALLOWED' : 'FAILED',
      actorIdentity: actor.userId,
      versionNumber: targetVersion.versionNumber,
      reason: safeMessage,
      correlationId,
      knownSecrets
    });
    rec.lastAuditRef = auditEventId;
    await this.options.repository.saveCredential(rec);

    return {
      credentialId: rec.id,
      versionNumber: targetVersion.versionNumber,
      provider: rec.provider,
      environment: rec.environment,
      verified: outcome === 'verified',
      supported: verification.supported,
      outcome,
      providerStatus: verification.providerStatus,
      accountReference: rec.providerAccountReference,
      message: safeMessage,
      checkedAt,
      auditEventId
    };
  }

  async activateConfiguration(
    actor: SchoolPaymentAdminActor,
    credentialId: string,
    options?: { versionNumber?: number }
  ): Promise<SchoolPaymentLifecycleActionResult> {
    const rec = await this.loadOwnedCredentialOrDeny(actor, credentialId, 'ACTIVATE');
    const correlationId = actor.correlationId || randomUUID();

    if (rec.lifecycleState === 'revoked' || rec.lifecycleState === 'disconnected') {
      throw new SchoolPaymentCredentialError(
        'INVALID_LIFECYCLE_TRANSITION',
        409,
        `Cannot activate credentials in '${rec.lifecycleState}' state.`
      );
    }

    const versions = await this.options.repository.listVersions(rec.id);
    const targetVersionNumber = options?.versionNumber ?? rec.latestVersionNumber;
    const targetVersion = versions.find(v => v.versionNumber === targetVersionNumber);
    if (!targetVersion) {
      throw new SchoolPaymentCredentialError('NOT_FOUND', 404, `Credential version v${targetVersionNumber} not found.`);
    }
    if (targetVersion.compromised || targetVersion.versionStatus === 'revoked') {
      throw new SchoolPaymentCredentialError(
        'COMPROMISED_OR_REVOKED_VERSION',
        409,
        'Revoked or compromised credential versions cannot be activated.'
      );
    }
    if (targetVersion.verificationStatus !== 'verified') {
      throw new SchoolPaymentCredentialError(
        'INVALID_LIFECYCLE_TRANSITION',
        409,
        `Credential version v${targetVersion.versionNumber} must pass provider verification before activation (current status: '${targetVersion.verificationStatus}').`
      );
    }

    const nowIso = new Date().toISOString();
    for (const v of versions) {
      if (v.versionNumber === targetVersion.versionNumber) {
        v.versionStatus = 'active';
        v.activatedAt = nowIso;
        await this.options.repository.saveVersion(v);
      } else if (v.versionStatus === 'active') {
        v.versionStatus = 'superseded';
        await this.options.repository.saveVersion(v);
      }
    }

    rec.lifecycleState = 'active';
    rec.activeVersionNumber = targetVersion.versionNumber;
    rec.maskedFields = [...targetVersion.maskedFields];
    rec.encryptionKeyVersionRef = targetVersion.encryptionKeyVersionRef;
    rec.storageBackend = targetVersion.storageBackend;
    rec.activatedAt = nowIso;
    rec.suspendedAt = null;
    rec.updatedBy = actor.userId;
    rec.updatedAt = nowIso;

    const auditEventId = await this.recordAudit({
      credentialId: rec.id,
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      action: 'ACTIVATE',
      outcome: 'ALLOWED',
      actorIdentity: actor.userId,
      versionNumber: targetVersion.versionNumber,
      correlationId
    });
    rec.lastAuditRef = auditEventId;
    await this.options.repository.saveCredential(rec);

    const updatedVersions = await this.options.repository.listVersions(rec.id);
    return {
      config: this.toConfigSummary(rec, updatedVersions),
      auditEventId,
      actionNotice: `Activated verified ${rec.provider} (${rec.environment}) credential version v${targetVersion.versionNumber}.`
    };
  }

  async rotateCredentials(
    actor: SchoolPaymentAdminActor,
    credentialId: string,
    request: RotateSchoolPaymentCredentialRequest
  ): Promise<SchoolPaymentLifecycleActionResult> {
    const rec = await this.loadOwnedCredentialOrDeny(actor, credentialId, 'ROTATE');
    const correlationId = actor.correlationId || randomUUID();
    const idempotencyKey = request.idempotencyKey?.trim() || null;

    if (rec.lifecycleState === 'revoked' || rec.lifecycleState === 'disconnected') {
      throw new SchoolPaymentCredentialError(
        'INVALID_LIFECYCLE_TRANSITION',
        409,
        `Cannot rotate credentials in '${rec.lifecycleState}' state. Install a fresh configuration instead.`
      );
    }

    let validated;
    try {
      validated = validateAndNormalizeProviderCredentials({
        provider: rec.provider,
        environment: rec.environment,
        credentials: request.credentials as Record<string, unknown>,
        webhookSecret: request.webhookSecret,
        providerAccountReference: request.providerAccountReference
      });
    } catch (err) {
      const msg = sanitizePaymentSecretText(
        err instanceof Error ? err.message : 'Invalid replacement credentials.',
        Object.values(request.credentials || {})
      );
      throw new SchoolPaymentCredentialError('INVALID_INPUT', 400, msg);
    }

    const knownSecrets = [
      ...Object.values(validated.normalizedCredentials),
      ...(validated.normalizedWebhookSecret ? [validated.normalizedWebhookSecret] : [])
    ];

    if (idempotencyKey) {
      const priorVer = await this.options.repository.findVersionByIdempotencyKey({
        tenantId: rec.tenantId,
        schoolId: rec.schoolId,
        provider: rec.provider,
        environment: rec.environment,
        idempotencyKey
      });
      if (priorVer && priorVer.credentialId === rec.id) {
        const versions = await this.options.repository.listVersions(rec.id);
        return {
          config: this.toConfigSummary(rec, versions),
          auditEventId: rec.lastAuditRef || correlationId,
          actionNotice: 'Idempotent rotation replay returned existing staged credential version.',
          idempotentReplay: true
        };
      }
    }

    const nextVersionNumber = rec.latestVersionNumber + 1;
    const nowIso = new Date().toISOString();
    const aadContext = buildCredentialAadContext({
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      credentialId: rec.id,
      versionNumber: nextVersionNumber,
      kind: 'credentials'
    });
    const plaintextJson = JSON.stringify(validated.normalizedCredentials);
    const encrypted = await this.encryptPayload(plaintextJson, aadContext);

    const newVersion: StoredSchoolPaymentCredentialVersion = {
      id: randomUUID(),
      credentialId: rec.id,
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      versionNumber: nextVersionNumber,
      storageBackend: encrypted.storageBackend,
      encryptionKeyVersionRef: encrypted.encryptionKeyVersionRef,
      envelopeCiphertext: encrypted.envelopeCiphertext,
      aadContextSha256: sha256Hex(aadContext),
      payloadSha256: sha256Hex(plaintextJson),
      maskedFields: [...validated.maskedFields],
      versionStatus: 'pending_verification',
      compromised: false,
      verificationStatus: 'unverified',
      verificationSummary: null,
      verifiedAt: null,
      activatedAt: null,
      revokedAt: null,
      idempotencyKey,
      createdBy: actor.userId,
      createdAt: nowIso
    };
    await this.options.repository.saveVersion(newVersion);

    if (validated.normalizedWebhookSecret) {
      const nextWhVer = (rec.webhookSecretVersionNumber ?? 0) + 1;
      const whAad = buildCredentialAadContext({
        tenantId: rec.tenantId,
        schoolId: rec.schoolId,
        schoolInstanceId: rec.schoolInstanceId,
        provider: rec.provider,
        environment: rec.environment,
        credentialId: rec.id,
        versionNumber: nextWhVer,
        kind: 'webhook_secret'
      });
      const whEnc = await this.encryptPayload(validated.normalizedWebhookSecret, whAad);
      await this.options.repository.saveWebhookSecret({
        id: randomUUID(),
        credentialId: rec.id,
        tenantId: rec.tenantId,
        schoolId: rec.schoolId,
        schoolInstanceId: rec.schoolInstanceId,
        provider: rec.provider,
        environment: rec.environment,
        versionNumber: nextWhVer,
        storageBackend: whEnc.storageBackend,
        encryptionKeyVersionRef: whEnc.encryptionKeyVersionRef,
        envelopeCiphertext: whEnc.envelopeCiphertext,
        aadContextSha256: sha256Hex(whAad),
        payloadSha256: sha256Hex(validated.normalizedWebhookSecret),
        status: 'active',
        createdBy: actor.userId,
        createdAt: nowIso,
        revokedAt: null
      });
      rec.webhookSecretConfigured = true;
      rec.webhookSecretVersionNumber = nextWhVer;
    }

    rec.latestVersionNumber = nextVersionNumber;
    if (validated.derivedAccountReference) {
      rec.providerAccountReference = validated.derivedAccountReference;
    }
    rec.lifecycleState = 'rotation_pending';
    rec.updatedBy = actor.userId;
    rec.updatedAt = nowIso;

    const auditEventId = await this.recordAudit({
      credentialId: rec.id,
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      action: 'ROTATE',
      outcome: 'ALLOWED',
      actorIdentity: actor.userId,
      versionNumber: nextVersionNumber,
      reason: request.reason || 'Credential rotation staged',
      correlationId,
      knownSecrets
    });
    rec.lastAuditRef = auditEventId;
    await this.options.repository.saveCredential(rec);

    const versions = await this.options.repository.listVersions(rec.id);
    return {
      config: this.toConfigSummary(rec, versions),
      auditEventId,
      actionNotice: `Staged replacement credential version v${nextVersionNumber} in SCME. Verify and activate v${nextVersionNumber} to complete rotation.`
    };
  }

  async rollbackVersion(
    actor: SchoolPaymentAdminActor,
    credentialId: string,
    request: RollbackSchoolPaymentCredentialRequest
  ): Promise<SchoolPaymentLifecycleActionResult> {
    const rec = await this.loadOwnedCredentialOrDeny(actor, credentialId, 'ROLLBACK');
    const correlationId = actor.correlationId || randomUUID();

    if (!request.reason?.trim() || request.reason.trim().length < 3) {
      throw new SchoolPaymentCredentialError('INVALID_INPUT', 400, 'Rollback reason (minimum 3 characters) is required.');
    }
    if (rec.lifecycleState === 'revoked' || rec.lifecycleState === 'disconnected') {
      throw new SchoolPaymentCredentialError(
        'COMPROMISED_OR_REVOKED_VERSION',
        409,
        `Rollback is prohibited for configurations in '${rec.lifecycleState}' state.`
      );
    }

    const versions = await this.options.repository.listVersions(rec.id);
    const target = versions.find(v => v.versionNumber === request.targetVersionNumber);
    if (!target) {
      throw new SchoolPaymentCredentialError('NOT_FOUND', 404, `Target version v${request.targetVersionNumber} not found.`);
    }
    if (
      target.compromised ||
      target.versionStatus === 'revoked' ||
      target.versionStatus === 'compromised'
    ) {
      await this.recordAudit({
        credentialId: rec.id,
        tenantId: rec.tenantId,
        schoolId: rec.schoolId,
        schoolInstanceId: rec.schoolInstanceId,
        provider: rec.provider,
        environment: rec.environment,
        action: 'ROLLBACK',
        outcome: 'DENIED',
        actorIdentity: actor.userId,
        versionNumber: target.versionNumber,
        denialReason: 'COMPROMISED_OR_REVOKED_VERSION',
        reason: request.reason.trim(),
        correlationId
      });
      throw new SchoolPaymentCredentialError(
        'COMPROMISED_OR_REVOKED_VERSION',
        409,
        `Cannot roll back to version v${target.versionNumber}: revoked or compromised credentials can never be reactivated.`
      );
    }
    if (target.verificationStatus !== 'verified') {
      throw new SchoolPaymentCredentialError(
        'INVALID_LIFECYCLE_TRANSITION',
        409,
        `Cannot roll back to unverified version v${target.versionNumber}.`
      );
    }

    const nowIso = new Date().toISOString();
    for (const v of versions) {
      if (v.versionNumber === target.versionNumber) {
        v.versionStatus = 'active';
        v.activatedAt = nowIso;
        await this.options.repository.saveVersion(v);
      } else if (v.versionStatus === 'active') {
        v.versionStatus = 'superseded';
        await this.options.repository.saveVersion(v);
      }
    }

    rec.lifecycleState = 'active';
    rec.activeVersionNumber = target.versionNumber;
    rec.maskedFields = [...target.maskedFields];
    rec.encryptionKeyVersionRef = target.encryptionKeyVersionRef;
    rec.storageBackend = target.storageBackend;
    rec.activatedAt = nowIso;
    rec.updatedBy = actor.userId;
    rec.updatedAt = nowIso;

    const auditEventId = await this.recordAudit({
      credentialId: rec.id,
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      action: 'ROLLBACK',
      outcome: 'ALLOWED',
      actorIdentity: actor.userId,
      versionNumber: target.versionNumber,
      reason: request.reason.trim(),
      correlationId
    });
    rec.lastAuditRef = auditEventId;
    await this.options.repository.saveCredential(rec);

    const updatedVersions = await this.options.repository.listVersions(rec.id);
    return {
      config: this.toConfigSummary(rec, updatedVersions),
      auditEventId,
      actionNotice: `Rolled back ${rec.provider} (${rec.environment}) to verified credential version v${target.versionNumber}.`
    };
  }

  /**
   * Re-encrypts stored credential version ciphertext under the latest KMS key
   * version without altering plaintext or credential version numbers.
   */
  async reEncryptVersionForKeyRotation(
    actor: SchoolPaymentAdminActor,
    credentialId: string,
    versionNumber: number
  ): Promise<{ rotated: boolean; encryptionKeyVersionRef: string; auditEventId: string }> {
    const rec = await this.loadOwnedCredentialOrDeny(actor, credentialId, 'REENCRYPT_KEY_ROTATION');
    const correlationId = actor.correlationId || randomUUID();
    const versions = await this.options.repository.listVersions(rec.id);
    const target = versions.find(v => v.versionNumber === versionNumber);
    if (!target) {
      throw new SchoolPaymentCredentialError('NOT_FOUND', 404, `Version v${versionNumber} not found.`);
    }
    const aadContext = buildCredentialAadContext({
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      credentialId: rec.id,
      versionNumber: target.versionNumber,
      kind: 'credentials'
    });
    const decrypted = await this.decryptPayload(
      target.envelopeCiphertext,
      target.storageBackend,
      aadContext
    );
    const reEncrypted = await this.encryptPayload(decrypted.plaintext, aadContext);
    const rotated = reEncrypted.encryptionKeyVersionRef !== target.encryptionKeyVersionRef;
    target.envelopeCiphertext = reEncrypted.envelopeCiphertext;
    target.encryptionKeyVersionRef = reEncrypted.encryptionKeyVersionRef;
    target.storageBackend = reEncrypted.storageBackend;
    await this.options.repository.saveVersion(target);

    if (rec.activeVersionNumber === target.versionNumber || rec.latestVersionNumber === target.versionNumber) {
      rec.encryptionKeyVersionRef = reEncrypted.encryptionKeyVersionRef;
      rec.storageBackend = reEncrypted.storageBackend;
      rec.updatedAt = new Date().toISOString();
      await this.options.repository.saveCredential(rec);
    }

    const auditEventId = await this.recordAudit({
      credentialId: rec.id,
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      action: 'REENCRYPT_KEY_ROTATION',
      outcome: 'ALLOWED',
      actorIdentity: actor.userId,
      versionNumber: target.versionNumber,
      reason: `Re-encrypted envelope under key ${reEncrypted.encryptionKeyVersionRef}`,
      correlationId
    });
    return {
      rotated,
      encryptionKeyVersionRef: reEncrypted.encryptionKeyVersionRef,
      auditEventId
    };
  }

  async suspendConfiguration(
    actor: SchoolPaymentAdminActor,
    credentialId: string,
    request: LifecycleMutationReasonRequest
  ): Promise<SchoolPaymentLifecycleActionResult> {
    const rec = await this.loadOwnedCredentialOrDeny(actor, credentialId, 'SUSPEND');
    const correlationId = actor.correlationId || randomUUID();
    if (!request.reason?.trim() || request.reason.trim().length < 3) {
      throw new SchoolPaymentCredentialError('INVALID_INPUT', 400, 'Suspension reason is required.');
    }
    if (rec.lifecycleState === 'revoked' || rec.lifecycleState === 'disconnected') {
      throw new SchoolPaymentCredentialError(
        'INVALID_LIFECYCLE_TRANSITION',
        409,
        `Cannot suspend a configuration in '${rec.lifecycleState}' state.`
      );
    }

    const nowIso = new Date().toISOString();
    const versions = await this.options.repository.listVersions(rec.id);
    for (const v of versions) {
      if (v.versionStatus === 'active') {
        v.versionStatus = 'suspended';
        await this.options.repository.saveVersion(v);
      }
    }

    rec.lifecycleState = 'suspended';
    rec.suspendedAt = nowIso;
    rec.updatedBy = actor.userId;
    rec.updatedAt = nowIso;

    const auditEventId = await this.recordAudit({
      credentialId: rec.id,
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      action: 'SUSPEND',
      outcome: 'ALLOWED',
      actorIdentity: actor.userId,
      versionNumber: rec.activeVersionNumber,
      reason: request.reason.trim(),
      correlationId
    });
    rec.lastAuditRef = auditEventId;
    await this.options.repository.saveCredential(rec);

    const cap = getSchoolPaymentProviderCapability(rec.provider);
    const updatedVersions = await this.options.repository.listVersions(rec.id);
    return {
      config: this.toConfigSummary(rec, updatedVersions),
      auditEventId,
      localOnly: true,
      providerSideActionSupported: cap.supportsProviderSideSuspension,
      actionNotice: `Configuration suspended locally in SCME; runtime access is blocked immediately. ${cap.localControlNotice}`
    };
  }

  async revokeConfiguration(
    actor: SchoolPaymentAdminActor,
    credentialId: string,
    request: LifecycleMutationReasonRequest
  ): Promise<SchoolPaymentLifecycleActionResult> {
    const rec = await this.loadOwnedCredentialOrDeny(actor, credentialId, 'REVOKE');
    const correlationId = actor.correlationId || randomUUID();
    if (!request.reason?.trim() || request.reason.trim().length < 3) {
      throw new SchoolPaymentCredentialError('INVALID_INPUT', 400, 'Revocation reason is required.');
    }

    const nowIso = new Date().toISOString();
    const versions = await this.options.repository.listVersions(rec.id);
    for (const v of versions) {
      v.versionStatus = request.markCompromised ? 'compromised' : 'revoked';
      v.compromised = v.compromised || Boolean(request.markCompromised);
      v.revokedAt = v.revokedAt || nowIso;
      await this.options.repository.saveVersion(v);
    }
    await this.options.repository.revokeWebhookSecretsForCredential(rec.id, nowIso);

    rec.lifecycleState = 'revoked';
    rec.activeVersionNumber = null;
    rec.webhookSecretConfigured = false;
    rec.revokedAt = nowIso;
    rec.updatedBy = actor.userId;
    rec.updatedAt = nowIso;

    const auditEventId = await this.recordAudit({
      credentialId: rec.id,
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      action: 'REVOKE',
      outcome: 'ALLOWED',
      actorIdentity: actor.userId,
      reason: request.reason.trim(),
      correlationId
    });
    rec.lastAuditRef = auditEventId;
    await this.options.repository.saveCredential(rec);

    const cap = getSchoolPaymentProviderCapability(rec.provider);
    const updatedVersions = await this.options.repository.listVersions(rec.id);
    return {
      config: this.toConfigSummary(rec, updatedVersions),
      auditEventId,
      localOnly: true,
      providerSideActionSupported: cap.supportsProviderSideRevocation,
      actionNotice: `Credentials revoked locally in SCME and permanently blocked from runtime use or rollback reactivation. ${cap.localControlNotice}`
    };
  }

  async disconnectProvider(
    actor: SchoolPaymentAdminActor,
    credentialId: string,
    request: LifecycleMutationReasonRequest
  ): Promise<SchoolPaymentLifecycleActionResult> {
    const rec = await this.loadOwnedCredentialOrDeny(actor, credentialId, 'DISCONNECT');
    const correlationId = actor.correlationId || randomUUID();
    if (!request.reason?.trim() || request.reason.trim().length < 3) {
      throw new SchoolPaymentCredentialError('INVALID_INPUT', 400, 'Disconnect reason is required.');
    }

    const nowIso = new Date().toISOString();
    const versions = await this.options.repository.listVersions(rec.id);
    for (const v of versions) {
      if (v.versionStatus !== 'revoked' && v.versionStatus !== 'compromised') {
        v.versionStatus = 'revoked';
        v.revokedAt = nowIso;
        await this.options.repository.saveVersion(v);
      }
    }
    await this.options.repository.revokeWebhookSecretsForCredential(rec.id, nowIso);

    rec.lifecycleState = 'disconnected';
    rec.activeVersionNumber = null;
    rec.webhookSecretConfigured = false;
    rec.disconnectedAt = nowIso;
    rec.revokedAt = rec.revokedAt || nowIso;
    rec.updatedBy = actor.userId;
    rec.updatedAt = nowIso;

    const auditEventId = await this.recordAudit({
      credentialId: rec.id,
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      action: 'DISCONNECT',
      outcome: 'ALLOWED',
      actorIdentity: actor.userId,
      reason: request.reason.trim(),
      correlationId
    });
    rec.lastAuditRef = auditEventId;
    await this.options.repository.saveCredential(rec);

    const cap = getSchoolPaymentProviderCapability(rec.provider);
    const updatedVersions = await this.options.repository.listVersions(rec.id);
    return {
      config: this.toConfigSummary(rec, updatedVersions),
      auditEventId,
      localOnly: true,
      providerSideActionSupported: cap.supportsProviderSideRevocation,
      actionNotice: `Provider disconnected locally in SCME and credentials revoked for runtime use. ${cap.localControlNotice}`
    };
  }

  async listConfigurations(
    actor: SchoolPaymentAdminActor,
    filters?: {
      environment?: PaymentProviderEnvironment;
      includeDisconnected?: boolean;
      includeVersions?: boolean;
    }
  ): Promise<SchoolPaymentProviderConfigSummary[]> {
    this.assertValidActor(actor);
    const rows = await this.options.repository.listBySchool({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      environment: filters?.environment,
      includeDisconnected: filters?.includeDisconnected
    });
    const results: SchoolPaymentProviderConfigSummary[] = [];
    for (const rec of rows) {
      const versions = filters?.includeVersions
        ? await this.options.repository.listVersions(rec.id)
        : undefined;
      results.push(this.toConfigSummary(rec, versions));
    }
    return results;
  }

  async getConfiguration(
    actor: SchoolPaymentAdminActor,
    credentialId: string
  ): Promise<SchoolPaymentProviderConfigSummary> {
    const rec = await this.loadOwnedCredentialOrDeny(actor, credentialId, 'ADMIN_LIST_CONFIGS');
    const versions = await this.options.repository.listVersions(rec.id);
    return this.toConfigSummary(rec, versions);
  }

  async listAuditEvents(
    actor: SchoolPaymentAdminActor,
    options?: { credentialId?: string; limit?: number }
  ): Promise<SchoolPaymentCredentialAuditEntry[]> {
    this.assertValidActor(actor);
    if (options?.credentialId) {
      await this.loadOwnedCredentialOrDeny(actor, options.credentialId, 'ADMIN_VIEW_AUDIT');
    }
    return this.options.repository.listAuditEvents({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      credentialId: options?.credentialId,
      limit: options?.limit
    });
  }

  /**
   * Authenticates an incoming provider webhook using the school's independent
   * encrypted webhook signing secret inside the SCME security boundary,
   * never exposing the secret outside SCME.
   */
  async verifyWebhookSignature(input: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    provider: SchoolPaymentProvider;
    environment: PaymentProviderEnvironment;
    rawBody: string;
    signatureHeader: string;
    correlationId?: string;
  }): Promise<{ valid: boolean; reason: string; auditEventId: string }> {
    const correlationId = input.correlationId || randomUUID();
    const webhookSecretRec = await this.options.repository.findActiveWebhookSecret({
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolInstanceId: input.schoolInstanceId,
      provider: input.provider,
      environment: input.environment
    });
    if (!webhookSecretRec) {
      const auditEventId = await this.recordAudit({
        credentialId: null,
        tenantId: input.tenantId,
        schoolId: input.schoolId,
        schoolInstanceId: input.schoolInstanceId,
        provider: input.provider,
        environment: input.environment,
        action: 'WEBHOOK_VERIFY',
        outcome: 'DENIED',
        actorIdentity: 'webhook-verifier',
        denialReason: 'WEBHOOK_SECRET_NOT_CONFIGURED',
        correlationId
      });
      return { valid: false, reason: 'No active webhook signing secret is configured in SCME.', auditEventId };
    }

    const whAad = buildCredentialAadContext({
      tenantId: webhookSecretRec.tenantId,
      schoolId: webhookSecretRec.schoolId,
      schoolInstanceId: webhookSecretRec.schoolInstanceId,
      provider: webhookSecretRec.provider,
      environment: webhookSecretRec.environment,
      credentialId: webhookSecretRec.credentialId,
      versionNumber: webhookSecretRec.versionNumber,
      kind: 'webhook_secret'
    });
    const decrypted = await this.decryptPayload(
      webhookSecretRec.envelopeCiphertext,
      webhookSecretRec.storageBackend,
      whAad
    );
    const secret = decrypted.plaintext;
    const supplied = (input.signatureHeader || '').trim();

    let valid = false;
    if (supplied) {
      if (input.provider === 'flutterwave') {
        const a = Buffer.from(supplied, 'utf8');
        const b = Buffer.from(secret, 'utf8');
        valid = a.length === b.length && timingSafeEqual(a, b);
      } else {
        const computed = createHmac('sha512', secret).update(input.rawBody, 'utf8').digest('hex');
        const a = Buffer.from(supplied.toLowerCase(), 'utf8');
        const b = Buffer.from(computed.toLowerCase(), 'utf8');
        valid = a.length === b.length && timingSafeEqual(a, b);
      }
    }

    const auditEventId = await this.recordAudit({
      credentialId: webhookSecretRec.credentialId,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolInstanceId: input.schoolInstanceId,
      provider: input.provider,
      environment: input.environment,
      action: 'WEBHOOK_VERIFY',
      outcome: valid ? 'ALLOWED' : 'DENIED',
      actorIdentity: 'webhook-verifier',
      denialReason: valid ? null : 'INVALID_WEBHOOK_SIGNATURE',
      versionNumber: webhookSecretRec.versionNumber,
      correlationId,
      knownSecrets: [secret]
    });

    return {
      valid,
      reason: valid ? 'Webhook signature verified.' : 'Webhook signature verification failed.',
      auditEventId
    };
  }

  /**
   * Authoritative SCME runtime access gate for the Reusable School Payment
   * Provider Runtime Job.
   *
   * Strictly enforces:
   *  1. Signed short-lived tenant/school/provider/environment/operation workload assertion.
   *  2. Active registered `SchoolPaymentRuntimeBindingSpec` matching that exact workload identity & school.
   *  3. Active, verified, non-suspended, non-revoked credential matching exact tenant, school,
   *     instance, provider, and environment.
   *  4. Fail-closed KMS/vault decryption and immutable audit logging of EVERY allowed and denied attempt.
   */
  async authorizeAndRetrieveForRuntimeJob(
    request: ScmeRuntimeCredentialAccessRequest
  ): Promise<AuthorizedRuntimeCredentialResult> {
    const correlationId = request.correlationId || randomUUID();
    const signingSecret =
      this.options.workloadAssertionSigningSecret ?? process.env.CONTROL_PLANE_SECRET ?? '';

    const denyAndThrow = async (
      code: SchoolPaymentCredentialErrorCode,
      denialReason: string,
      credentialId: string | null = request.credentialId ?? null
    ): Promise<never> => {
      await this.recordAudit({
        credentialId,
        tenantId: UUID_RE.test(request.tenantId) ? request.tenantId : '00000000-0000-4000-8000-000000000000',
        schoolId: UUID_RE.test(request.schoolId) ? request.schoolId : '00000000-0000-4000-8000-000000000000',
        schoolInstanceId: request.schoolInstanceId || 'unknown',
        provider: request.provider ?? null,
        environment: request.environment ?? null,
        action: 'RUNTIME_CREDENTIAL_ACCESS',
        outcome: 'DENIED',
        actorIdentity: request.workloadIdentity || 'unknown-workload',
        workloadIdentity: request.workloadIdentity || 'unknown-workload',
        denialReason,
        reason: `Operation: ${request.operation || 'unknown'}`,
        correlationId
      }).catch(() => {});
      throw new SchoolPaymentCredentialError(code, 403, denialReason);
    };

    if (
      !UUID_RE.test(request.tenantId || '') ||
      !UUID_RE.test(request.schoolId || '') ||
      !request.schoolInstanceId?.trim() ||
      !request.workloadIdentity?.trim() ||
      !request.operation?.trim()
    ) {
      return denyAndThrow(
        'RUNTIME_AUTHORIZATION_DENIED',
        'Invalid or incomplete SCME runtime credential access request.'
      );
    }

    let assertionPayload: SignedSchoolPaymentWorkloadAssertionPayload;
    try {
      assertionPayload = verifySchoolPaymentWorkloadAssertion(
        request.workloadAssertion,
        {
          workloadIdentity: request.workloadIdentity,
          tenantId: request.tenantId,
          schoolId: request.schoolId,
          schoolInstanceId: request.schoolInstanceId,
          provider: request.provider,
          environment: request.environment,
          operation: request.operation
        },
        signingSecret
      );
    } catch (err) {
      return denyAndThrow(
        'RUNTIME_AUTHORIZATION_DENIED',
        err instanceof Error ? err.message : 'SCME workload assertion rejected.'
      );
    }

    const binding = this.runtimeBindings.get(assertionPayload.bindingId);
    if (
      !binding ||
      binding.status !== 'active' ||
      binding.runtimeServiceAccountEmail.toLowerCase() !== request.workloadIdentity.trim().toLowerCase() ||
      binding.tenantId.toLowerCase() !== request.tenantId.toLowerCase() ||
      binding.schoolId.toLowerCase() !== request.schoolId.toLowerCase() ||
      binding.schoolInstanceId.toLowerCase() !== request.schoolInstanceId.toLowerCase() ||
      binding.environment !== request.environment ||
      !binding.allowedProviders.includes(request.provider) ||
      !binding.allowedOperations.includes(request.operation)
    ) {
      return denyAndThrow(
        'RUNTIME_AUTHORIZATION_DENIED',
        'SCME workload binding is missing, inactive, or does not authorize this school, provider, environment, or operation.'
      );
    }

    const rec = request.credentialId
      ? await this.options.repository.findById(request.credentialId)
      : await this.options.repository.findActiveSlot({
          tenantId: request.tenantId,
          schoolId: request.schoolId,
          schoolInstanceId: request.schoolInstanceId,
          provider: request.provider,
          environment: request.environment
        });

    if (!rec) {
      return denyAndThrow(
        'NOT_FOUND',
        'No matching school payment provider credential exists in SCME.'
      );
    }

    if (
      rec.tenantId.toLowerCase() !== request.tenantId.toLowerCase() ||
      rec.schoolId.toLowerCase() !== request.schoolId.toLowerCase() ||
      rec.schoolInstanceId.toLowerCase() !== request.schoolInstanceId.toLowerCase() ||
      rec.provider !== request.provider ||
      rec.environment !== request.environment
    ) {
      return denyAndThrow(
        'CROSS_SCHOOL_ACCESS_DENIED',
        'Cross-school, cross-provider, or cross-environment credential access denied by SCME.',
        rec.id
      );
    }

    if (
      binding.allowedCredentialIds.length > 0 &&
      !binding.allowedCredentialIds.includes(rec.id)
    ) {
      return denyAndThrow(
        'RUNTIME_AUTHORIZATION_DENIED',
        'Workload binding does not permit access to the requested credential ID.',
        rec.id
      );
    }

    // Strict active check: revoked, suspended, disconnected, unverified, failed are ALL denied.
    // Note: during 'rotation_pending', an activeVersionNumber from the previously verified active
    // version may still serve traffic ONLY if activeVersionNumber is set and that version is active.
    if (
      (rec.lifecycleState !== 'active' && rec.lifecycleState !== 'rotation_pending') ||
      rec.activeVersionNumber === null
    ) {
      return denyAndThrow(
        'CREDENTIAL_NOT_ACTIVE',
        `SCME denied runtime credential access: configuration is in '${rec.lifecycleState}' state.`,
        rec.id
      );
    }

    const versions = await this.options.repository.listVersions(rec.id);
    const activeVer = versions.find(v => v.versionNumber === rec.activeVersionNumber);
    if (
      !activeVer ||
      activeVer.versionStatus !== 'active' ||
      activeVer.compromised ||
      activeVer.revokedAt !== null
    ) {
      return denyAndThrow(
        'CREDENTIAL_NOT_ACTIVE',
        'SCME denied runtime credential access: active credential version is revoked, compromised, or unavailable.',
        rec.id
      );
    }

    const aadContext = buildCredentialAadContext({
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      credentialId: rec.id,
      versionNumber: activeVer.versionNumber,
      kind: 'credentials'
    });

    const decrypted = await this.decryptPayload(
      activeVer.envelopeCiphertext,
      activeVer.storageBackend,
      aadContext
    );
    const bundle = JSON.parse(decrypted.plaintext) as PaymentProviderCredentialBundle;
    const knownSecrets = Object.values(bundle).filter(Boolean);

    const issuedAtMs = Date.now();
    const leaseSeconds = Math.min(MAX_LEASE_SECONDS, Math.max(30, binding.maxLeaseSeconds));
    const issuedAt = new Date(issuedAtMs).toISOString();
    const expiresAt = new Date(issuedAtMs + leaseSeconds * 1000).toISOString();

    const auditEventId = await this.recordAudit({
      credentialId: rec.id,
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      action: 'RUNTIME_CREDENTIAL_ACCESS',
      outcome: 'ALLOWED',
      actorIdentity: request.workloadIdentity,
      workloadIdentity: request.workloadIdentity,
      versionNumber: activeVer.versionNumber,
      reason: `Authorized runtime lease for ${request.operation}`,
      correlationId,
      knownSecrets
    });

    return {
      lease: {
        leaseId: randomUUID(),
        credentialId: rec.id,
        versionNumber: activeVer.versionNumber,
        encryptionKeyVersionRef: activeVer.encryptionKeyVersionRef,
        provider: rec.provider,
        environment: rec.environment,
        issuedAt,
        expiresAt,
        auditEventId
      },
      credentials: bundle
    };
  }
}
