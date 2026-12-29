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
  SchoolPaymentAccessPolicyDecision,
  SchoolPaymentCredentialAuditAction,
  SchoolPaymentCredentialAuditEntry,
  SchoolPaymentCredentialAuditOutcome,
  SchoolPaymentCredentialLifecycleState,
  SchoolPaymentCredentialPurpose,
  SchoolPaymentCredentialStorageBackend,
  SchoolPaymentCredentialVersionStatus,
  SchoolPaymentCredentialVersionSummary,
  SchoolPaymentFeatureInstallationState,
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
import type { ScmeSecretManagerClient } from './secretManagerAdapter';
import {
  getSchoolPaymentProviderCapability,
  isSupportedSchoolPaymentProvider,
  sanitizePaymentSecretText,
  validateAndNormalizeProviderCredentials
} from './schoolPaymentCredentialCatalog';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CIPHERTEXT_ENVELOPE_RE = /^(kms-v1\.|v1\.|v2\.)/;
const GSM_SENTINEL_RE = /^gsm-ref-v1\.[0-9a-f]{64}$/;
const GSM_SECRET_RESOURCE_RE =
  /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/secrets\/curriculum-payment-[0-9a-f-]{36}-(paystack|flutterwave|opay|interswitch|bank_transfer)-[0-9a-f]{12}$/;
const GSM_SECRET_VERSION_RE =
  /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/secrets\/curriculum-payment-[0-9a-f-]{36}-(paystack|flutterwave|opay|interswitch|bank_transfer)-[0-9a-f]{12}\/versions\/[1-9][0-9]*$/;
const WORKLOAD_ASSERTION_PREFIX = 'scme_spw_v1.';
const MAX_ASSERTION_TTL_SECONDS = 120;
const MAX_LEASE_SECONDS = 300;

export const SCHOOL_PAYMENT_ASSERTION_ISSUER = 'curriculum-server-school-payment-runtime-service';
export const SCHOOL_PAYMENT_ASSERTION_AUDIENCE = 'curriculum-scme-school-payment-broker';

export const CALLER_FORBIDDEN_SECRET_REFERENCE_FIELDS: readonly string[] = Object.freeze([
  'secretResourceName',
  'secretName',
  'credentialSecretVersion',
  'secretVersionRef',
  'secretManagerResourceRef',
  'secretManagerVersionRef',
  'googleSecretName',
  'kmsKeyVersionRef'
]);

const AUTHORIZED_SCHOOL_PAYMENT_ADMIN_ROLES: ReadonlySet<string> = new Set([
  'school_admin',
  'tenant_admin',
  'bursar',
  'proprietor',
  'principal',
  'admin',
  'school_finance_admin',
  'super_admin'
]);

export type SchoolPaymentCredentialErrorCode =
  | 'INVALID_INPUT'
  | 'UNAUTHORIZED'
  | 'CROSS_SCHOOL_ACCESS_DENIED'
  | 'CROSS_TENANT_OVERRIDE_FORBIDDEN'
  | 'SECRET_REFERENCE_OVERRIDE_FORBIDDEN'
  | 'FEATURE_NOT_INSTALLED'
  | 'FEATURE_SUSPENDED'
  | 'FEATURE_DEPROVISIONED'
  | 'POLICY_DENIED'
  | 'ASSERTION_REPLAYED'
  | 'PROVIDER_UNIMPLEMENTED'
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
  readonly permissions?: readonly string[];
  readonly correlationId?: string;
}

export interface SchoolPaymentAccessPolicyRecord {
  policyRef: string;
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  featureInstallationState: SchoolPaymentFeatureInstallationState;
  allowedProviders: SchoolPaymentProvider[];
  revokedAdminUserIds: string[];
  updatedBy: string;
  updatedAt: string;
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
  storageBackend: SchoolPaymentCredentialStorageBackend;
  encryptionKeyVersionRef: string;
  secretManagerResourceRef?: string | null;
  secretManagerVersionRef?: string | null;
  scmePolicyRef?: string | null;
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
  storageBackend: SchoolPaymentCredentialStorageBackend;
  encryptionKeyVersionRef: string;
  secretManagerResourceRef?: string | null;
  secretManagerVersionRef?: string | null;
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
  storageBackend: SchoolPaymentCredentialStorageBackend;
  encryptionKeyVersionRef: string;
  secretManagerResourceRef?: string | null;
  secretManagerVersionRef?: string | null;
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
  getAccessPolicy?(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
  }): Promise<SchoolPaymentAccessPolicyRecord | null>;
  saveAccessPolicy?(policy: SchoolPaymentAccessPolicyRecord): Promise<void>;
  /**
   * Atomically records a workload assertion JTI to prevent replay attacks.
   * Returns `true` if newly recorded, `false` if this JTI was already consumed.
   */
  consumeAssertionJti?(input: {
    jti: string;
    bindingId: string;
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    workloadIdentity: string;
    expiresAt: string;
  }): Promise<boolean>;
}

export function assertNoCallerSuppliedSecretReference(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const checkObject = (obj: Record<string, unknown>, pathPrefix = ''): void => {
    for (const key of Object.keys(obj)) {
      if (CALLER_FORBIDDEN_SECRET_REFERENCE_FIELDS.includes(key)) {
        throw new SchoolPaymentCredentialError(
          'SECRET_REFERENCE_OVERRIDE_FORBIDDEN',
          403,
          `Caller-supplied Secret Manager or KMS reference '${pathPrefix}${key}' is forbidden; SCME generates and governs all secret references exclusively.`
        );
      }
      const val = obj[key];
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        checkObject(val as Record<string, unknown>, `${pathPrefix}${key}.`);
      }
    }
  };
  checkObject(payload as Record<string, unknown>);
}

export function buildSchoolPaymentPolicyRef(scope: {
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
}): string {
  return `scme:policy:school-payment:${scope.tenantId.toLowerCase()}:${scope.schoolId.toLowerCase()}:${scope.schoolInstanceId.toLowerCase()}`;
}

export function buildSchoolPaymentSecretId(scope: {
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  provider: SchoolPaymentProvider;
  environment: PaymentProviderEnvironment;
  kind: 'credentials' | 'webhook_secret';
}): string {
  const hash12 = createHash('sha256')
    .update(
      `scme-school-payment-secret-v1:${scope.tenantId.toLowerCase()}:${scope.schoolId.toLowerCase()}:${scope.schoolInstanceId.toLowerCase()}:${scope.provider}:${scope.environment}:${scope.kind}`,
      'utf8'
    )
    .digest('hex')
    .slice(0, 12);
  return `curriculum-payment-${scope.tenantId.toLowerCase()}-${scope.provider}-${hash12}`;
}

export function buildSchoolPaymentSecretResourceName(
  gcpProjectId: string,
  scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    provider: SchoolPaymentProvider;
    environment: PaymentProviderEnvironment;
    kind: 'credentials' | 'webhook_secret';
  }
): string {
  const secretId = buildSchoolPaymentSecretId(scope);
  return `projects/${gcpProjectId}/secrets/${secretId}`;
}

function assertStoredSecretPayloadGuard(input: {
  storageBackend: SchoolPaymentCredentialStorageBackend;
  envelopeCiphertext: string;
  secretManagerResourceRef?: string | null;
  secretManagerVersionRef?: string | null;
}): void {
  if (input.storageBackend === 'google_secret_manager') {
    if (
      !GSM_SENTINEL_RE.test(input.envelopeCiphertext) ||
      !input.secretManagerResourceRef ||
      !GSM_SECRET_RESOURCE_RE.test(input.secretManagerResourceRef) ||
      !input.secretManagerVersionRef ||
      !GSM_SECRET_VERSION_RE.test(input.secretManagerVersionRef) ||
      !input.secretManagerVersionRef.startsWith(`${input.secretManagerResourceRef}/versions/`)
    ) {
      throw new SchoolPaymentCredentialError(
        'PLAINTEXT_STORAGE_FORBIDDEN',
        500,
        'SCME rejected persistence: Google Secret Manager record must carry a valid backend-generated secret reference and sentinel hash (never plaintext).'
      );
    }
    return;
  }

  if (
    typeof input.envelopeCiphertext !== 'string' ||
    !CIPHERTEXT_ENVELOPE_RE.test(input.envelopeCiphertext) ||
    input.envelopeCiphertext.length < 24
  ) {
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
  readonly iss: string;
  readonly aud: string;
  readonly jti: string;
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
  issuer?: string;
  audience?: string;
  jti?: string;
  ttlSeconds?: number;
  nowMs?: number;
}): { token: string; payload: SignedSchoolPaymentWorkloadAssertionPayload } {
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const ttl = Math.max(5, Math.min(MAX_ASSERTION_TTL_SECONDS, Math.floor(input.ttlSeconds ?? 60)));
  const jti = input.jti?.trim() || randomUUID();
  const payload: SignedSchoolPaymentWorkloadAssertionPayload = {
    v: 1,
    tokenKind: 'scme_school_payment_workload_assertion',
    iss: input.issuer?.trim() || SCHOOL_PAYMENT_ASSERTION_ISSUER,
    aud: input.audience?.trim() || SCHOOL_PAYMENT_ASSERTION_AUDIENCE,
    jti,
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
    expectedIssuer?: string;
    expectedAudience?: string;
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
  const expectedIss = expected.expectedIssuer || SCHOOL_PAYMENT_ASSERTION_ISSUER;
  const expectedAud = expected.expectedAudience || SCHOOL_PAYMENT_ASSERTION_AUDIENCE;
  if (
    payload.v !== 1 ||
    payload.tokenKind !== 'scme_school_payment_workload_assertion' ||
    payload.iss !== expectedIss ||
    payload.aud !== expectedAud ||
    !payload.jti ||
    payload.jti.trim().length < 8 ||
    !payload.bindingId ||
    payload.iat > nowSec + 10 ||
    payload.exp <= nowSec ||
    payload.exp - payload.iat > MAX_ASSERTION_TTL_SECONDS
  ) {
    throw new SchoolPaymentCredentialError(
      'RUNTIME_AUTHORIZATION_DENIED',
      403,
      'SCME workload assertion is expired, missing issuer/audience/jti claims, or outside permitted TTL.'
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
  private readonly policies = new Map<string, SchoolPaymentAccessPolicyRecord>();
  private readonly consumedJtis = new Map<string, number>();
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
    assertStoredSecretPayloadGuard(version);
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
    assertStoredSecretPayloadGuard(secret);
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

  async getAccessPolicy(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
  }): Promise<SchoolPaymentAccessPolicyRecord | null> {
    this.assertHealthy();
    const key = buildSchoolPaymentPolicyRef(scope);
    const found = this.policies.get(key);
    return found ? structuredClone(found) : null;
  }

  async saveAccessPolicy(policy: SchoolPaymentAccessPolicyRecord): Promise<void> {
    this.assertHealthy();
    const key = buildSchoolPaymentPolicyRef(policy);
    this.policies.set(key, structuredClone(policy));
  }

  async consumeAssertionJti(input: {
    jti: string;
    bindingId: string;
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    workloadIdentity: string;
    expiresAt: string;
  }): Promise<boolean> {
    this.assertHealthy();
    const now = Date.now();
    // Prune expired entries opportunistically
    for (const [key, exp] of this.consumedJtis.entries()) {
      if (exp < now) this.consumedJtis.delete(key);
    }
    if (this.consumedJtis.has(input.jti)) {
      return false;
    }
    this.consumedJtis.set(input.jti, Date.parse(input.expiresAt) || now + MAX_ASSERTION_TTL_SECONDS * 1000);
    return true;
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
      storageBackend: String(r.storage_backend) as SchoolPaymentCredentialStorageBackend,
      encryptionKeyVersionRef: String(r.encryption_key_version_ref),
      secretManagerResourceRef: r.secret_manager_resource_ref ? String(r.secret_manager_resource_ref) : null,
      secretManagerVersionRef: r.secret_manager_version_ref ? String(r.secret_manager_version_ref) : null,
      scmePolicyRef: r.scme_policy_ref ? String(r.scme_policy_ref) : null,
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
      storageBackend: String(r.storage_backend) as SchoolPaymentCredentialStorageBackend,
      encryptionKeyVersionRef: String(r.encryption_key_version_ref),
      secretManagerResourceRef: r.secret_manager_resource_ref ? String(r.secret_manager_resource_ref) : null,
      secretManagerVersionRef: r.secret_manager_version_ref ? String(r.secret_manager_version_ref) : null,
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
           secret_manager_resource_ref, secret_manager_version_ref, scme_policy_ref,
           webhook_secret_configured, webhook_secret_version_number, masked_fields_jsonb,
           last_verification_status, last_verification_message, last_verified_at,
           last_audit_ref, installed_by, updated_by, installed_at, verified_at,
           activated_at, suspended_at, revoked_at, disconnected_at, created_at, updated_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32
         )
         ON CONFLICT (id) DO UPDATE SET
           lifecycle_state = EXCLUDED.lifecycle_state,
           active_version_number = EXCLUDED.active_version_number,
           latest_version_number = EXCLUDED.latest_version_number,
           provider_account_reference = EXCLUDED.provider_account_reference,
           storage_backend = EXCLUDED.storage_backend,
           encryption_key_version_ref = EXCLUDED.encryption_key_version_ref,
           secret_manager_resource_ref = EXCLUDED.secret_manager_resource_ref,
           secret_manager_version_ref = EXCLUDED.secret_manager_version_ref,
           scme_policy_ref = EXCLUDED.scme_policy_ref,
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
          record.secretManagerResourceRef ?? null,
          record.secretManagerVersionRef ?? null,
          record.scmePolicyRef ?? null,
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
    assertStoredSecretPayloadGuard(version);
    await this.runControlPlane(async client => {
      await client.query(
        `INSERT INTO control_plane.scme_school_payment_credential_versions (
           id, credential_id, tenant_id, school_id, school_instance_id, provider, environment,
           version_number, storage_backend, encryption_key_version_ref,
           secret_manager_resource_ref, secret_manager_version_ref, envelope_ciphertext,
           aad_context_sha256, payload_sha256, masked_fields_jsonb, version_status, compromised,
           verification_status, verification_summary, verified_at, activated_at, revoked_at,
           idempotency_key, created_by, created_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26
         )
         ON CONFLICT (credential_id, version_number) DO UPDATE SET
           storage_backend = EXCLUDED.storage_backend,
           encryption_key_version_ref = EXCLUDED.encryption_key_version_ref,
           secret_manager_resource_ref = EXCLUDED.secret_manager_resource_ref,
           secret_manager_version_ref = EXCLUDED.secret_manager_version_ref,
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
          version.secretManagerResourceRef ?? null,
          version.secretManagerVersionRef ?? null,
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
        storageBackend: String(r.storage_backend) as SchoolPaymentCredentialStorageBackend,
        encryptionKeyVersionRef: String(r.encryption_key_version_ref),
        secretManagerResourceRef: r.secret_manager_resource_ref ? String(r.secret_manager_resource_ref) : null,
        secretManagerVersionRef: r.secret_manager_version_ref ? String(r.secret_manager_version_ref) : null,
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
    assertStoredSecretPayloadGuard(secret);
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
           version_number, storage_backend, encryption_key_version_ref,
           secret_manager_resource_ref, secret_manager_version_ref, envelope_ciphertext,
           aad_context_sha256, payload_sha256, status, created_by, created_at, revoked_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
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
          secret.secretManagerResourceRef ?? null,
          secret.secretManagerVersionRef ?? null,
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

  async getAccessPolicy(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
  }): Promise<SchoolPaymentAccessPolicyRecord | null> {
    return this.runControlPlane(async client => {
      const res = await client.query(
        `SELECT policy_ref, tenant_id, school_id, school_instance_id,
                feature_installation_state, allowed_providers, revoked_admin_user_ids,
                updated_by, updated_at
           FROM control_plane.scme_school_payment_access_policies
          WHERE tenant_id = $1 AND school_id = $2 AND school_instance_id = $3
          LIMIT 1`,
        [scope.tenantId, scope.schoolId, scope.schoolInstanceId]
      );
      const r = res.rows[0] as Record<string, unknown> | undefined;
      if (!r) return null;
      return {
        policyRef: String(r.policy_ref),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        schoolInstanceId: String(r.school_instance_id),
        featureInstallationState: String(r.feature_installation_state) as SchoolPaymentFeatureInstallationState,
        allowedProviders: Array.isArray(r.allowed_providers)
          ? (r.allowed_providers as SchoolPaymentProvider[])
          : ['paystack', 'flutterwave', 'opay', 'interswitch', 'bank_transfer'],
        revokedAdminUserIds: Array.isArray(r.revoked_admin_user_ids)
          ? (r.revoked_admin_user_ids as string[])
          : [],
        updatedBy: String(r.updated_by),
        updatedAt: new Date(String(r.updated_at)).toISOString()
      };
    });
  }

  async saveAccessPolicy(policy: SchoolPaymentAccessPolicyRecord): Promise<void> {
    await this.runControlPlane(async client => {
      await client.query(
        `INSERT INTO control_plane.scme_school_payment_access_policies (
           policy_ref, tenant_id, school_id, school_instance_id,
           feature_installation_state, allowed_providers, revoked_admin_user_ids,
           updated_by, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6::text[],$7::text[],$8,$9)
         ON CONFLICT (tenant_id, school_id, school_instance_id) DO UPDATE SET
           feature_installation_state = EXCLUDED.feature_installation_state,
           allowed_providers = EXCLUDED.allowed_providers,
           revoked_admin_user_ids = EXCLUDED.revoked_admin_user_ids,
           updated_by = EXCLUDED.updated_by,
           updated_at = EXCLUDED.updated_at`,
        [
          policy.policyRef,
          policy.tenantId,
          policy.schoolId,
          policy.schoolInstanceId,
          policy.featureInstallationState,
          policy.allowedProviders,
          policy.revokedAdminUserIds,
          policy.updatedBy,
          policy.updatedAt
        ]
      );
    });
  }

  async consumeAssertionJti(input: {
    jti: string;
    bindingId: string;
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    workloadIdentity: string;
    expiresAt: string;
  }): Promise<boolean> {
    return this.runControlPlane(async client => {
      await client.query(
        `DELETE FROM control_plane.scme_school_payment_assertion_jti_replay
          WHERE expires_at < now()`
      );
      const res = await client.query(
        `INSERT INTO control_plane.scme_school_payment_assertion_jti_replay (
           jti, binding_id, tenant_id, school_id, school_instance_id, workload_identity, expires_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (jti) DO NOTHING
         RETURNING jti`,
        [
          input.jti,
          input.bindingId,
          input.tenantId,
          input.schoolId,
          input.schoolInstanceId,
          input.workloadIdentity,
          input.expiresAt
        ]
      );
      return res.rows.length > 0;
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
   * Optional Google Secret Manager client brokered EXCLUSIVELY by SCME.
   * When configured (with a valid projectId), SCME stores protected school PSP
   * credential material in Google Secret Manager under backend-generated
   * tenant/school/provider/environment secret names while retaining full
   * ownership, policy, lifecycle, and audit authority in SCME Cloud SQL.
   */
  readonly secretManager?: ScmeSecretManagerClient;
  readonly gcpProjectId?: string;
  /**
   * When true (default in production), refuses fallback to ServerSecretVault
   * and requires Google Secret Manager or Cloud KMS envelope encryption; fails closed if unavailable.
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

interface StoredSecretMaterialResult {
  readonly envelopeCiphertext: string;
  readonly storageBackend: SchoolPaymentCredentialStorageBackend;
  readonly encryptionKeyVersionRef: string;
  readonly secretManagerResourceRef: string | null;
  readonly secretManagerVersionRef: string | null;
}

export class ScmeSchoolPaymentCredentialService {
  private readonly requireKmsEnvelope: boolean;
  private readonly connectionVerifier: SchoolPaymentConnectionVerifier;
  private readonly verificationTimeoutMs: number;
  private readonly runtimeBindings = new Map<string, SchoolPaymentRuntimeBindingSpec>();
  private readonly localPolicies = new Map<string, SchoolPaymentAccessPolicyRecord>();
  private readonly localConsumedJtis = new Map<string, number>();

  constructor(private readonly options: ScmeSchoolPaymentCredentialServiceOptions) {
    this.requireKmsEnvelope =
      options.requireKmsEnvelope ?? process.env.NODE_ENV === 'production';
    this.connectionVerifier =
      options.connectionVerifier ?? createDefaultSchoolPaymentConnectionVerifier();
    this.verificationTimeoutMs = options.verificationTimeoutMs ?? 10_000;
  }

  getStorageGovernanceMode(): {
    storageBackend: SchoolPaymentCredentialStorageBackend;
    secretManagerBrokeredByScme: boolean;
    gcpProjectId: string | null;
  } {
    const projectId = this.resolveSecretManagerProjectId();
    if (this.options.secretManager && projectId) {
      return {
        storageBackend: 'google_secret_manager',
        secretManagerBrokeredByScme: true,
        gcpProjectId: projectId
      };
    }
    const kmsManager = this.options.encryptionProvider.getKmsManager();
    if (kmsManager && kmsManager.isConfigured()) {
      return {
        storageBackend: 'cloud_kms_envelope',
        secretManagerBrokeredByScme: false,
        gcpProjectId: null
      };
    }
    return {
      storageBackend: 'server_secret_vault',
      secretManagerBrokeredByScme: false,
      gcpProjectId: null
    };
  }

  private resolveSecretManagerProjectId(): string | null {
    const candidate = (
      this.options.gcpProjectId ||
      this.options.secretManager?.projectId ||
      ''
    ).trim();
    return candidate || null;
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

  private async loadAccessPolicy(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
  }): Promise<SchoolPaymentAccessPolicyRecord> {
    const policyRef = buildSchoolPaymentPolicyRef(scope);
    const persisted = this.options.repository.getAccessPolicy
      ? await this.options.repository.getAccessPolicy(scope)
      : this.localPolicies.get(policyRef) ?? null;
    if (persisted) return persisted;
    return {
      policyRef,
      tenantId: scope.tenantId,
      schoolId: scope.schoolId,
      schoolInstanceId: scope.schoolInstanceId,
      featureInstallationState: 'active',
      allowedProviders: ['paystack', 'flutterwave', 'opay', 'interswitch', 'bank_transfer'],
      revokedAdminUserIds: [],
      updatedBy: 'scme-default-policy',
      updatedAt: new Date(0).toISOString()
    };
  }

  private async persistAccessPolicy(policy: SchoolPaymentAccessPolicyRecord): Promise<void> {
    this.localPolicies.set(policy.policyRef, structuredClone(policy));
    if (this.options.repository.saveAccessPolicy) {
      await this.options.repository.saveAccessPolicy(policy);
    }
  }

  async getSchoolInstanceFeatureState(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
  }): Promise<{
    state: SchoolPaymentFeatureInstallationState;
    enabled: boolean;
    policyRef: string;
    allowedProviders: readonly SchoolPaymentProvider[];
  }> {
    const policy = await this.loadAccessPolicy(scope);
    const enabled =
      policy.featureInstallationState === 'installed' ||
      policy.featureInstallationState === 'active';
    return {
      state: policy.featureInstallationState,
      enabled,
      policyRef: policy.policyRef,
      allowedProviders: [...policy.allowedProviders]
    };
  }

  /**
   * Synchronizes school-instance payment feature lifecycle state into SCME.
   * Suspending or deprovisioning the feature immediately suspends/revokes all
   * runtime workload bindings for that school instance and blocks further
   * credential access through SCME.
   */
  async setSchoolInstanceFeatureState(input: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    state: SchoolPaymentFeatureInstallationState;
    allowedProviders?: readonly SchoolPaymentProvider[];
    updatedBy: string;
    reason?: string;
    correlationId?: string;
  }): Promise<{
    policyRef: string;
    state: SchoolPaymentFeatureInstallationState;
    revokedBindingIds: string[];
    auditEventId: string;
  }> {
    const existing = await this.loadAccessPolicy(input);
    const nowIso = new Date().toISOString();
    const updated: SchoolPaymentAccessPolicyRecord = {
      ...existing,
      featureInstallationState: input.state,
      allowedProviders: input.allowedProviders
        ? [...input.allowedProviders]
        : existing.allowedProviders,
      updatedBy: input.updatedBy,
      updatedAt: nowIso
    };
    await this.persistAccessPolicy(updated);

    const revokedBindingIds: string[] = [];
    if (
      input.state === 'suspended' ||
      input.state === 'deprovisioned' ||
      input.state === 'not_installed'
    ) {
      for (const [id, binding] of this.runtimeBindings.entries()) {
        if (
          binding.tenantId.toLowerCase() === input.tenantId.toLowerCase() &&
          binding.schoolId.toLowerCase() === input.schoolId.toLowerCase() &&
          binding.schoolInstanceId.toLowerCase() === input.schoolInstanceId.toLowerCase()
        ) {
          const nextStatus = input.state === 'suspended' ? 'suspended' : 'revoked';
          this.runtimeBindings.set(id, { ...binding, status: nextStatus });
          revokedBindingIds.push(id);
        }
      }
    }

    const auditEventId = await this.recordAudit({
      credentialId: null,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolInstanceId: input.schoolInstanceId,
      provider: null,
      environment: null,
      action: 'FEATURE_LIFECYCLE_SYNC',
      outcome: 'ALLOWED',
      actorIdentity: input.updatedBy,
      reason:
        input.reason ||
        `School payment feature state updated to '${input.state}' (bindings affected: ${revokedBindingIds.length}).`,
      correlationId: input.correlationId || randomUUID()
    });

    return {
      policyRef: updated.policyRef,
      state: updated.featureInstallationState,
      revokedBindingIds,
      auditEventId
    };
  }

  /**
   * Immediately revokes a school administrator's SCME payment credential
   * management privileges for a school instance (e.g. role change or termination).
   */
  async revokeAdminAccess(input: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    targetUserId: string;
    revokedBy: string;
    reason: string;
    correlationId?: string;
  }): Promise<{ policyRef: string; auditEventId: string }> {
    const policy = await this.loadAccessPolicy(input);
    const normalized = input.targetUserId.trim().toLowerCase();
    const set = new Set(policy.revokedAdminUserIds.map(u => u.toLowerCase()));
    set.add(normalized);
    policy.revokedAdminUserIds = [...set];
    policy.updatedBy = input.revokedBy;
    policy.updatedAt = new Date().toISOString();
    await this.persistAccessPolicy(policy);

    const auditEventId = await this.recordAudit({
      credentialId: null,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolInstanceId: input.schoolInstanceId,
      provider: null,
      environment: null,
      action: 'PRINCIPAL_ACCESS_REVOKED',
      outcome: 'ALLOWED',
      actorIdentity: input.revokedBy,
      reason: `Revoked payment credential admin access for '${input.targetUserId}': ${input.reason}`,
      correlationId: input.correlationId || randomUUID()
    });

    return { policyRef: policy.policyRef, auditEventId };
  }

  async restoreAdminAccess(input: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    targetUserId: string;
    restoredBy: string;
  }): Promise<void> {
    const policy = await this.loadAccessPolicy(input);
    const normalized = input.targetUserId.trim().toLowerCase();
    policy.revokedAdminUserIds = policy.revokedAdminUserIds.filter(
      u => u.toLowerCase() !== normalized
    );
    policy.updatedBy = input.restoredBy;
    policy.updatedAt = new Date().toISOString();
    await this.persistAccessPolicy(policy);
  }

  /**
   * Authoritative 10-factor SCME credential access policy decision point (PDP).
   * Evaluates school-instance ownership, tenant isolation, principal identity,
   * role/permission & revocation state, provider/environment validity, purpose,
   * credential lifecycle state, operation, workload identity/binding, and
   * school-instance feature installation state BEFORE any Secret Manager read/write.
   */
  async evaluateCredentialAccessPolicy(input: {
    principalKind: 'school_admin' | 'runtime_workload';
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    actor?: SchoolPaymentAdminActor;
    workloadIdentity?: string;
    binding?: SchoolPaymentRuntimeBindingSpec | null;
    record?: StoredSchoolPaymentCredentialRecord | null;
    provider?: SchoolPaymentProvider;
    environment?: PaymentProviderEnvironment;
    purpose: SchoolPaymentCredentialPurpose;
    operation: string;
  }): Promise<SchoolPaymentAccessPolicyDecision> {
    const evaluatedAt = new Date().toISOString();
    const policy = await this.loadAccessPolicy({
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolInstanceId: input.schoolInstanceId
    });

    const deny = (
      denialCode: string,
      denialReason: string,
      factors: SchoolPaymentAccessPolicyDecision['evaluatedFactors']
    ): SchoolPaymentAccessPolicyDecision => ({
      allowed: false,
      policyRef: policy.policyRef,
      denialCode,
      denialReason,
      evaluatedFactors: factors,
      evaluatedAt
    });

    const tenantIsolated =
      UUID_RE.test(input.tenantId) &&
      UUID_RE.test(input.schoolId) &&
      Boolean(input.schoolInstanceId?.trim()) &&
      (!input.record ||
        (input.record.tenantId.toLowerCase() === input.tenantId.toLowerCase() &&
          input.record.schoolId.toLowerCase() === input.schoolId.toLowerCase() &&
          input.record.schoolInstanceId.toLowerCase() === input.schoolInstanceId.toLowerCase()));

    const schoolInstanceOwnershipVerified = tenantIsolated;
    const featureEnabled =
      policy.featureInstallationState === 'installed' ||
      policy.featureInstallationState === 'active';

    const providerAndEnvironmentValid =
      (!input.provider ||
        (isSupportedSchoolPaymentProvider(input.provider) &&
          policy.allowedProviders.includes(input.provider))) &&
      (!input.environment ||
        input.environment === 'sandbox' ||
        input.environment === 'live');

    const purposeValid =
      input.purpose === 'api_credentials' || input.purpose === 'webhook_signing_secret';

    const baseFactors: SchoolPaymentAccessPolicyDecision['evaluatedFactors'] = {
      schoolInstanceOwnershipVerified,
      tenantIsolated,
      principalIdentityVerified: false,
      roleOrBindingAuthorized: false,
      providerAndEnvironmentValid,
      purposeValid,
      credentialLifecyclePermitted: true,
      operationAuthorized: Boolean(input.operation?.trim()),
      runtimeWorkloadVerified: input.principalKind === 'school_admin',
      featureInstalledAndActive: featureEnabled
    };

    if (!tenantIsolated) {
      return deny(
        'CROSS_SCHOOL_ACCESS_DENIED',
        'Tenant or school-instance ownership verification failed.',
        baseFactors
      );
    }

    if (!featureEnabled) {
      return deny(
        'FEATURE_NOT_INSTALLED',
        `School payment provider feature is '${policy.featureInstallationState}' for this school instance.`,
        baseFactors
      );
    }

    if (!providerAndEnvironmentValid) {
      return deny(
        'POLICY_DENIED',
        'Requested payment provider or environment is not permitted by SCME school policy.',
        baseFactors
      );
    }

    if (!purposeValid) {
      return deny('POLICY_DENIED', 'Invalid credential purpose.', baseFactors);
    }

    if (input.principalKind === 'school_admin') {
      const actor = input.actor;
      const actorId = actor?.userId?.trim() || '';
      const roleNormalized = actor?.roleCode?.trim().toLowerCase() || '';
      const isRevoked = policy.revokedAdminUserIds.some(
        id => id.toLowerCase() === actorId.toLowerCase()
      );
      const principalIdentityVerified = Boolean(actorId) && !isRevoked;
      const roleAuthorized =
        Boolean(roleNormalized) && AUTHORIZED_SCHOOL_PAYMENT_ADMIN_ROLES.has(roleNormalized);

      const factors = {
        ...baseFactors,
        principalIdentityVerified,
        roleOrBindingAuthorized: roleAuthorized
      };

      if (!actorId) {
        return deny('UNAUTHORIZED', 'Authenticated school administrator identity is required.', factors);
      }
      if (isRevoked) {
        return deny(
          'POLICY_DENIED',
          'Administrator access to school payment credentials has been revoked in SCME.',
          factors
        );
      }
      if (!roleAuthorized) {
        return deny(
          'UNAUTHORIZED',
          `Role '${actor?.roleCode || 'unknown'}' is not authorized to manage school payment provider credentials.`,
          factors
        );
      }

      return {
        allowed: true,
        policyRef: policy.policyRef,
        denialCode: null,
        denialReason: null,
        evaluatedFactors: factors,
        evaluatedAt
      };
    }

    // Runtime workload evaluation
    const binding = input.binding ?? null;
    const workloadOk =
      Boolean(input.workloadIdentity?.trim()) &&
      Boolean(binding) &&
      binding!.status === 'active' &&
      binding!.runtimeServiceAccountEmail.toLowerCase() ===
        input.workloadIdentity!.trim().toLowerCase() &&
      binding!.tenantId.toLowerCase() === input.tenantId.toLowerCase() &&
      binding!.schoolId.toLowerCase() === input.schoolId.toLowerCase() &&
      binding!.schoolInstanceId.toLowerCase() === input.schoolInstanceId.toLowerCase();

    const opOk =
      Boolean(binding) &&
      (!input.environment || binding!.environment === input.environment) &&
      (!input.provider || binding!.allowedProviders.includes(input.provider)) &&
      binding!.allowedOperations.includes(input.operation);

    const lifecycleOk =
      !input.record ||
      ((input.record.lifecycleState === 'active' ||
        input.record.lifecycleState === 'rotation_pending') &&
        input.record.activeVersionNumber !== null);

    const factors = {
      ...baseFactors,
      principalIdentityVerified: workloadOk,
      roleOrBindingAuthorized: workloadOk && opOk,
      credentialLifecyclePermitted: lifecycleOk,
      operationAuthorized: opOk,
      runtimeWorkloadVerified: workloadOk
    };

    if (!workloadOk || !opOk) {
      return deny(
        'RUNTIME_AUTHORIZATION_DENIED',
        'SCME workload binding is missing, inactive, or does not authorize this school, provider, environment, or operation.',
        factors
      );
    }

    if (!lifecycleOk) {
      return deny(
        'CREDENTIAL_NOT_ACTIVE',
        `SCME denied runtime credential access: configuration is in '${input.record?.lifecycleState ?? 'unknown'}' state.`,
        factors
      );
    }

    return {
      allowed: true,
      policyRef: policy.policyRef,
      denialCode: null,
      denialReason: null,
      evaluatedFactors: factors,
      evaluatedAt
    };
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

  private async enforceAdminAccessPolicy(
    actor: SchoolPaymentAdminActor,
    operation: string,
    options?: {
      provider?: SchoolPaymentProvider;
      environment?: PaymentProviderEnvironment;
      record?: StoredSchoolPaymentCredentialRecord | null;
      allowWhenSuspendedFeature?: boolean;
    }
  ): Promise<SchoolPaymentAccessPolicyDecision> {
    this.assertValidActor(actor);
    const decision = await this.evaluateCredentialAccessPolicy({
      principalKind: 'school_admin',
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      schoolInstanceId: actor.schoolInstanceId,
      actor,
      record: options?.record ?? null,
      provider: options?.provider,
      environment: options?.environment,
      purpose: 'api_credentials',
      operation
    });

    if (!decision.allowed) {
      if (
        options?.allowWhenSuspendedFeature &&
        decision.denialCode === 'FEATURE_NOT_INSTALLED'
      ) {
        return decision;
      }
      await this.recordAudit({
        credentialId: options?.record?.id ?? null,
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        schoolInstanceId: actor.schoolInstanceId,
        provider: options?.provider ?? options?.record?.provider ?? null,
        environment: options?.environment ?? options?.record?.environment ?? null,
        action: 'POLICY_EVALUATION',
        outcome: 'DENIED',
        actorIdentity: actor.userId,
        denialReason: decision.denialCode || 'POLICY_DENIED',
        reason: decision.denialReason || 'SCME access policy denied admin operation.',
        correlationId: actor.correlationId || randomUUID()
      }).catch(() => {});

      const code = (decision.denialCode || 'POLICY_DENIED') as SchoolPaymentCredentialErrorCode;
      const status = code === 'UNAUTHORIZED' ? 401 : 403;
      throw new SchoolPaymentCredentialError(
        code,
        status,
        decision.denialReason || 'SCME access policy denied this operation.'
      );
    }
    return decision;
  }

  private async storeSecretMaterial(
    plaintext: string,
    aadContext: string,
    scope: {
      tenantId: string;
      schoolId: string;
      schoolInstanceId: string;
      provider: SchoolPaymentProvider;
      environment: PaymentProviderEnvironment;
      kind: 'credentials' | 'webhook_secret';
    }
  ): Promise<StoredSecretMaterialResult> {
    const projectId = this.resolveSecretManagerProjectId();
    if (this.options.secretManager && projectId) {
      try {
        const secretId = buildSchoolPaymentSecretId(scope);
        const secretMeta = await this.options.secretManager.registerSecret(secretId, {
          'managed-by': 'curriculum-scme',
          'tenant-id': scope.tenantId.toLowerCase(),
          'provider': scope.provider,
          'environment': scope.environment,
          'secret-kind': scope.kind
        });
        const versionName = await this.options.secretManager.addSecretVersion(
          secretMeta.name,
          plaintext
        );
        return {
          envelopeCiphertext: `gsm-ref-v1.${sha256Hex(versionName)}`,
          storageBackend: 'google_secret_manager',
          encryptionKeyVersionRef: 'google-secret-manager:managed',
          secretManagerResourceRef: secretMeta.name,
          secretManagerVersionRef: versionName
        };
      } catch {
        throw new SchoolPaymentCredentialError(
          'STORAGE_UNAVAILABLE',
          503,
          'SCME Google Secret Manager broker failed to store secret material; failing closed.'
        );
      }
    }

    const encrypted = await this.encryptPayload(plaintext, aadContext);
    return {
      envelopeCiphertext: encrypted.envelopeCiphertext,
      storageBackend: encrypted.storageBackend,
      encryptionKeyVersionRef: encrypted.encryptionKeyVersionRef,
      secretManagerResourceRef: null,
      secretManagerVersionRef: null
    };
  }

  private async retrieveSecretMaterial(
    stored: {
      storageBackend: SchoolPaymentCredentialStorageBackend;
      envelopeCiphertext: string;
      secretManagerResourceRef?: string | null;
      secretManagerVersionRef?: string | null;
      tenantId: string;
      schoolId: string;
      schoolInstanceId: string;
      provider: SchoolPaymentProvider;
      environment: PaymentProviderEnvironment;
    },
    aadContext: string,
    kind: 'credentials' | 'webhook_secret'
  ): Promise<{ plaintext: string; needsRewrap: boolean; kmsKeyVersionName?: string }> {
    if (stored.storageBackend === 'google_secret_manager') {
      const projectId = this.resolveSecretManagerProjectId();
      if (!this.options.secretManager || !projectId) {
        throw new SchoolPaymentCredentialError(
          'STORAGE_UNAVAILABLE',
          503,
          'SCME Google Secret Manager broker is not configured for retrieving this credential; failing closed.'
        );
      }
      const expectedResource = buildSchoolPaymentSecretResourceName(projectId, {
        tenantId: stored.tenantId,
        schoolId: stored.schoolId,
        schoolInstanceId: stored.schoolInstanceId,
        provider: stored.provider,
        environment: stored.environment,
        kind
      });
      if (
        !stored.secretManagerVersionRef ||
        !stored.secretManagerVersionRef.startsWith(`${expectedResource}/versions/`)
      ) {
        throw new SchoolPaymentCredentialError(
          'CROSS_SCHOOL_ACCESS_DENIED',
          403,
          'SCME rejected Secret Manager retrieval: stored secret reference does not match authoritative school ownership.'
        );
      }
      try {
        const plaintext = await this.options.secretManager.readSecretVersion(
          stored.secretManagerVersionRef
        );
        return { plaintext, needsRewrap: false };
      } catch {
        throw new SchoolPaymentCredentialError(
          'STORAGE_UNAVAILABLE',
          503,
          'SCME Google Secret Manager broker could not retrieve active secret version (disabled, destroyed, or unavailable).'
        );
      }
    }

    return this.decryptPayload(stored.envelopeCiphertext, stored.storageBackend, aadContext);
  }

  private async syncSecretManagerVersionState(
    versionRef: string | null | undefined,
    action: 'enable' | 'disable' | 'destroy'
  ): Promise<void> {
    if (!versionRef || !this.options.secretManager) return;
    try {
      if (action === 'enable') {
        await this.options.secretManager.enableSecretVersion(versionRef);
      } else if (action === 'disable') {
        await this.options.secretManager.disableSecretVersion(versionRef);
      } else if (action === 'destroy') {
        await this.options.secretManager.destroySecretVersion(versionRef);
      }
    } catch {
      // Fail safe on disable/destroy if already disabled/destroyed; surface errors on enable
      if (action === 'enable') {
        throw new SchoolPaymentCredentialError(
          'STORAGE_UNAVAILABLE',
          503,
          'SCME could not re-enable Secret Manager version during activation/rollback.'
        );
      }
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
      secretManagerVersionRef: v.secretManagerVersionRef ?? null,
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
      secretManagerResourceRef: rec.secretManagerResourceRef ?? null,
      secretManagerVersionRef: rec.secretManagerVersionRef ?? null,
      scmePolicyRef:
        rec.scmePolicyRef ??
        buildSchoolPaymentPolicyRef({
          tenantId: rec.tenantId,
          schoolId: rec.schoolId,
          schoolInstanceId: rec.schoolInstanceId
        }),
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
    await this.enforceAdminAccessPolicy(actor, action, {
      record: existing,
      provider: existing.provider,
      environment: existing.environment,
      allowWhenSuspendedFeature:
        action === 'ADMIN_LIST_CONFIGS' ||
        action === 'ADMIN_VIEW_AUDIT' ||
        action === 'REVOKE' ||
        action === 'DISCONNECT'
    });
    return existing;
  }

  async installCredentials(
    actor: SchoolPaymentAdminActor,
    request: InstallSchoolPaymentCredentialRequest
  ): Promise<SchoolPaymentLifecycleActionResult> {
    this.assertValidActor(actor);
    const correlationId = actor.correlationId || randomUUID();
    const idempotencyKey = request.idempotencyKey?.trim() || null;

    // Reject any caller-supplied Secret Manager resource name or KMS reference
    try {
      assertNoCallerSuppliedSecretReference(request);
    } catch (err) {
      await this.recordAudit({
        credentialId: null,
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        schoolInstanceId: actor.schoolInstanceId,
        provider: isSupportedSchoolPaymentProvider(request.provider) ? request.provider : null,
        environment: request.environment ?? null,
        action: 'POLICY_EVALUATION',
        outcome: 'DENIED',
        actorIdentity: actor.userId,
        denialReason: 'SECRET_REFERENCE_OVERRIDE_FORBIDDEN',
        reason: err instanceof Error ? err.message : 'Caller supplied forbidden secret reference.',
        correlationId
      }).catch(() => {});
      throw err;
    }

    if (!isSupportedSchoolPaymentProvider(request.provider)) {
      throw new SchoolPaymentCredentialError(
        'PROVIDER_UNIMPLEMENTED',
        400,
        `Payment provider '${String(request.provider)}' does not have an implemented runtime adapter in this release.`
      );
    }

    const policyDecision = await this.enforceAdminAccessPolicy(actor, 'INSTALL', {
      provider: request.provider,
      environment: request.environment
    });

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
    const encrypted = await this.storeSecretMaterial(plaintextJson, aadContext, {
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      schoolInstanceId: actor.schoolInstanceId,
      provider: request.provider,
      environment: request.environment,
      kind: 'credentials'
    });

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
      const whEncrypted = await this.storeSecretMaterial(validated.normalizedWebhookSecret, whAad, {
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        schoolInstanceId: actor.schoolInstanceId,
        provider: request.provider,
        environment: request.environment,
        kind: 'webhook_secret'
      });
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
        secretManagerResourceRef: whEncrypted.secretManagerResourceRef,
        secretManagerVersionRef: whEncrypted.secretManagerVersionRef,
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
      secretManagerResourceRef: encrypted.secretManagerResourceRef,
      secretManagerVersionRef: encrypted.secretManagerVersionRef,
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
      secretManagerResourceRef: encrypted.secretManagerResourceRef,
      secretManagerVersionRef: encrypted.secretManagerVersionRef,
      scmePolicyRef: policyDecision.policyRef,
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

    const decrypted = await this.retrieveSecretMaterial(
      targetVersion,
      aadContext,
      'credentials'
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
        if (v.storageBackend === 'google_secret_manager' && v.versionStatus === 'suspended') {
          await this.syncSecretManagerVersionState(v.secretManagerVersionRef, 'enable');
        }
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
    rec.secretManagerResourceRef = targetVersion.secretManagerResourceRef ?? rec.secretManagerResourceRef ?? null;
    rec.secretManagerVersionRef = targetVersion.secretManagerVersionRef ?? rec.secretManagerVersionRef ?? null;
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

    assertNoCallerSuppliedSecretReference(request);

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
    const encrypted = await this.storeSecretMaterial(plaintextJson, aadContext, {
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment,
      kind: 'credentials'
    });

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
      secretManagerResourceRef: encrypted.secretManagerResourceRef,
      secretManagerVersionRef: encrypted.secretManagerVersionRef,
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
      const whEnc = await this.storeSecretMaterial(validated.normalizedWebhookSecret, whAad, {
        tenantId: rec.tenantId,
        schoolId: rec.schoolId,
        schoolInstanceId: rec.schoolInstanceId,
        provider: rec.provider,
        environment: rec.environment,
        kind: 'webhook_secret'
      });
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
        secretManagerResourceRef: whEnc.secretManagerResourceRef,
        secretManagerVersionRef: whEnc.secretManagerVersionRef,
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
        if (v.storageBackend === 'google_secret_manager' && v.versionStatus === 'suspended') {
          await this.syncSecretManagerVersionState(v.secretManagerVersionRef, 'enable');
        }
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
    rec.secretManagerResourceRef = target.secretManagerResourceRef ?? rec.secretManagerResourceRef ?? null;
    rec.secretManagerVersionRef = target.secretManagerVersionRef ?? rec.secretManagerVersionRef ?? null;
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
    if (target.storageBackend === 'google_secret_manager') {
      return {
        rotated: false,
        encryptionKeyVersionRef: target.encryptionKeyVersionRef,
        auditEventId: await this.recordAudit({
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
          reason: 'Credential material is managed in Google Secret Manager; KMS envelope re-wrap not required.',
          correlationId
        })
      };
    }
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
        if (v.storageBackend === 'google_secret_manager') {
          await this.syncSecretManagerVersionState(v.secretManagerVersionRef, 'disable');
        }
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
      if (v.storageBackend === 'google_secret_manager') {
        await this.syncSecretManagerVersionState(
          v.secretManagerVersionRef,
          request.markCompromised ? 'destroy' : 'disable'
        );
      }
      v.versionStatus = request.markCompromised ? 'compromised' : 'revoked';
      v.compromised = v.compromised || Boolean(request.markCompromised);
      v.revokedAt = v.revokedAt || nowIso;
      await this.options.repository.saveVersion(v);
    }
    const activeWh = await this.options.repository.findActiveWebhookSecret({
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment
    });
    if (activeWh?.storageBackend === 'google_secret_manager') {
      await this.syncSecretManagerVersionState(
        activeWh.secretManagerVersionRef,
        request.markCompromised ? 'destroy' : 'disable'
      );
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
      if (v.storageBackend === 'google_secret_manager') {
        await this.syncSecretManagerVersionState(v.secretManagerVersionRef, 'disable');
      }
      if (v.versionStatus !== 'revoked' && v.versionStatus !== 'compromised') {
        v.versionStatus = 'revoked';
        v.revokedAt = nowIso;
        await this.options.repository.saveVersion(v);
      }
    }
    const activeWh = await this.options.repository.findActiveWebhookSecret({
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolInstanceId: rec.schoolInstanceId,
      provider: rec.provider,
      environment: rec.environment
    });
    if (activeWh?.storageBackend === 'google_secret_manager') {
      await this.syncSecretManagerVersionState(activeWh.secretManagerVersionRef, 'disable');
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
    await this.enforceAdminAccessPolicy(actor, 'ADMIN_LIST_CONFIGS', {
      allowWhenSuspendedFeature: true
    });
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
    await this.enforceAdminAccessPolicy(actor, 'ADMIN_VIEW_AUDIT', {
      allowWhenSuspendedFeature: true
    });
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
   * webhook signing secret inside the SCME security boundary,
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
    const decrypted = await this.retrieveSecretMaterial(
      webhookSecretRec,
      whAad,
      'webhook_secret'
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

    // Reject any caller-supplied Secret Manager reference override on runtime requests too
    try {
      assertNoCallerSuppliedSecretReference(request);
    } catch (err) {
      return denyAndThrow(
        'SECRET_REFERENCE_OVERRIDE_FORBIDDEN',
        err instanceof Error ? err.message : 'Caller-supplied secret reference is forbidden.'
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

    // Strict JTI replay protection: each short-lived assertion may only be redeemed once
    const expiresAtIso = new Date(assertionPayload.exp * 1000).toISOString();
    let jtiAccepted = true;
    if (this.options.repository.consumeAssertionJti) {
      jtiAccepted = await this.options.repository.consumeAssertionJti({
        jti: assertionPayload.jti,
        bindingId: assertionPayload.bindingId,
        tenantId: request.tenantId,
        schoolId: request.schoolId,
        schoolInstanceId: request.schoolInstanceId,
        workloadIdentity: request.workloadIdentity,
        expiresAt: expiresAtIso
      });
    } else {
      const now = Date.now();
      for (const [key, exp] of this.localConsumedJtis.entries()) {
        if (exp < now) this.localConsumedJtis.delete(key);
      }
      if (this.localConsumedJtis.has(assertionPayload.jti)) {
        jtiAccepted = false;
      } else {
        this.localConsumedJtis.set(assertionPayload.jti, assertionPayload.exp * 1000);
      }
    }
    if (!jtiAccepted) {
      return denyAndThrow(
        'ASSERTION_REPLAYED',
        'SCME workload assertion replay detected (jti already consumed).'
      );
    }

    const binding = this.runtimeBindings.get(assertionPayload.bindingId);

    // Evaluate SCME 10-factor policy (school feature state, tenant isolation, workload binding, provider/env, op)
    const preDecision = await this.evaluateCredentialAccessPolicy({
      principalKind: 'runtime_workload',
      tenantId: request.tenantId,
      schoolId: request.schoolId,
      schoolInstanceId: request.schoolInstanceId,
      workloadIdentity: request.workloadIdentity,
      binding,
      provider: request.provider,
      environment: request.environment,
      purpose: 'api_credentials',
      operation: request.operation
    });
    if (!preDecision.allowed) {
      return denyAndThrow(
        (preDecision.denialCode as SchoolPaymentCredentialErrorCode) || 'RUNTIME_AUTHORIZATION_DENIED',
        preDecision.denialReason || 'SCME access policy denied runtime workload access.'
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
      binding &&
      binding.allowedCredentialIds.length > 0 &&
      !binding.allowedCredentialIds.includes(rec.id)
    ) {
      return denyAndThrow(
        'RUNTIME_AUTHORIZATION_DENIED',
        'Workload binding does not permit access to the requested credential ID.',
        rec.id
      );
    }

    const recordDecision = await this.evaluateCredentialAccessPolicy({
      principalKind: 'runtime_workload',
      tenantId: request.tenantId,
      schoolId: request.schoolId,
      schoolInstanceId: request.schoolInstanceId,
      workloadIdentity: request.workloadIdentity,
      binding,
      record: rec,
      provider: request.provider,
      environment: request.environment,
      purpose: 'api_credentials',
      operation: request.operation
    });
    if (!recordDecision.allowed) {
      return denyAndThrow(
        (recordDecision.denialCode as SchoolPaymentCredentialErrorCode) || 'CREDENTIAL_NOT_ACTIVE',
        recordDecision.denialReason || `SCME denied runtime credential access: configuration is in '${rec.lifecycleState}' state.`,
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

    const decrypted = await this.retrieveSecretMaterial(
      activeVer,
      aadContext,
      'credentials'
    );
    const bundle = JSON.parse(decrypted.plaintext) as PaymentProviderCredentialBundle;
    const knownSecrets = Object.values(bundle).filter(Boolean);

    const issuedAtMs = Date.now();
    const leaseSeconds = Math.min(MAX_LEASE_SECONDS, Math.max(30, binding!.maxLeaseSeconds));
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
      reason: `Authorized runtime lease for ${request.operation} via ${activeVer.storageBackend}`,
      correlationId,
      knownSecrets
    });

    return {
      lease: {
        leaseId: randomUUID(),
        credentialId: rec.id,
        versionNumber: activeVer.versionNumber,
        storageBackend: activeVer.storageBackend,
        encryptionKeyVersionRef: activeVer.encryptionKeyVersionRef,
        secretManagerVersionRef: activeVer.secretManagerVersionRef ?? null,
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
