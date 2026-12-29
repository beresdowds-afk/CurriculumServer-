import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';
import {
  SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
  type SchoolPaymentRuntimeAuditEvent,
  type SchoolPaymentRuntimeErrorClassification,
  type SchoolPaymentRuntimeErrorCode,
  type SchoolPaymentRuntimeOperation,
  type SchoolPaymentRuntimeReconciliationItem,
  type SchoolPaymentRuntimeReconciliationSummary,
  type SchoolPaymentRuntimeRequest,
  type SchoolPaymentRuntimeResult,
  type SchoolPaymentRuntimeRetryPolicy,
  type SchoolPaymentRuntimeTransactionSnapshot
} from '../../packages/shared-types/src/schoolPaymentRuntime';
import type { PaymentProviderCredentialBundle, SecretManager } from '../paymentProviderProvisioning';
import type {
  ScmeRuntimeCredentialAccessRequest,
  ScmeRuntimeCredentialLeaseMetadata
} from '../../packages/shared-types/src/schoolPaymentCredentials';
import {
  ScmeSchoolPaymentCredentialService,
  SchoolPaymentCredentialError
} from '../scme/schoolPaymentCredentialService';
import {
  SchoolPaymentIdentityError,
  SchoolPaymentRuntimeIdentityResolver,
  assertTenantScopedRuntimeSecretVersion
} from './schoolPaymentIdentityResolver';
import {
  SchoolPaymentAdapterError,
  type SchoolPaymentRuntimeAdapters
} from './schoolPaymentRuntimeAdapters';

export interface ScmeRuntimeCredentialClient {
  retrieveAuthorizedCredentials(
    request: ScmeRuntimeCredentialAccessRequest
  ): Promise<{
    lease: ScmeRuntimeCredentialLeaseMetadata;
    credentials: PaymentProviderCredentialBundle;
  }>;
}

export class InProcessScmeRuntimeCredentialClient implements ScmeRuntimeCredentialClient {
  constructor(private readonly scmeService: ScmeSchoolPaymentCredentialService) {}

  async retrieveAuthorizedCredentials(
    request: ScmeRuntimeCredentialAccessRequest
  ): Promise<{
    lease: ScmeRuntimeCredentialLeaseMetadata;
    credentials: PaymentProviderCredentialBundle;
  }> {
    return this.scmeService.authorizeAndRetrieveForRuntimeJob(request);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDERS = new Set<SchoolPaymentProvider>([
  'paystack',
  'flutterwave',
  'opay',
  'interswitch',
  'bank_transfer'
]);
const OPERATIONS = new Set<SchoolPaymentRuntimeOperation>([
  'verify_transaction',
  'sync_payment_status',
  'retry_failed_payment',
  'verify_settlement',
  'reconcile_transactions',
  'provider_health_check'
]);

const DEFAULT_RETRY_POLICY: SchoolPaymentRuntimeRetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 250,
  maxDelayMs: 4000,
  jitterRatio: 0.2
};
const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_BATCH_SIZE = 25;
const MAX_BATCH_SIZE = 100;
const DEFAULT_LOCK_TTL_MS = 30_000;

export class SchoolPaymentRuntimeError extends Error {
  constructor(
    public readonly code: SchoolPaymentRuntimeErrorCode,
    public readonly classification: SchoolPaymentRuntimeErrorClassification,
    message: string
  ) {
    super(message);
    this.name = 'SchoolPaymentRuntimeError';
  }
}

export function redactSecrets(input: string, knownSecrets: readonly string[] = []): string {
  let out = String(input || '');
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]');
  out = out.replace(/(Basic\s+)[A-Za-z0-9+/=]+/gi, '$1[REDACTED]');
  out = out.replace(/\b(sk_live_|sk_test_|FLWSECK_TEST-|FLWSECK-)[A-Za-z0-9_-]{8,}\b/g, '$1[REDACTED]');
  return out;
}

export function canonicalRuntimeAuthPayload(request: SchoolPaymentRuntimeRequest): string {
  return JSON.stringify({
    schemaVersion: request.schemaVersion,
    operationId: request.operationId,
    idempotencyKey: request.idempotencyKey,
    tenantId: request.tenantId.toLowerCase(),
    schoolId: request.schoolId.toLowerCase(),
    schoolInstanceId: request.schoolInstanceId.toLowerCase(),
    projectId: request.executionContext.projectId.toLowerCase(),
    logicalWorkload: request.executionContext.logicalWorkload,
    runtimeServiceAccountEmail: request.executionContext.runtimeServiceAccountEmail.toLowerCase(),
    provider: request.provider,
    operation: request.operation,
    credentialSecretVersion: request.credentialSecretVersion,
    authorizationId: request.executionContext.authorizationId,
    authorizedAt: request.executionContext.authorizedAt,
    expiresAt: request.executionContext.expiresAt
  });
}

export interface SchoolPaymentRuntimeAuthVerifier {
  verify(request: SchoolPaymentRuntimeRequest, authorizationToken: string): Promise<void>;
}

/**
 * Verifies short-lived execution authorization tokens issued specifically for
 * the school payment runtime job. Completely separate from the central
 * provisioner contract signing key.
 */
export class HmacSchoolRuntimeAuthVerifier implements SchoolPaymentRuntimeAuthVerifier {
  constructor(private readonly signingSecret: string) {
    if (!signingSecret || signingSecret.length < 32) {
      throw new SchoolPaymentRuntimeError(
        'EXECUTION_AUTHORIZATION_INVALID',
        'non_retryable',
        'School runtime execution authorization secret must be at least 32 characters.'
      );
    }
  }

  sign(request: SchoolPaymentRuntimeRequest): string {
    return createHmac('sha256', this.signingSecret)
      .update(canonicalRuntimeAuthPayload(request), 'utf8')
      .digest('hex');
  }

  async verify(request: SchoolPaymentRuntimeRequest, authorizationToken: string): Promise<void> {
    const token = (authorizationToken || '').trim();
    if (!/^[0-9a-f]{64}$/i.test(token)) {
      throw new SchoolPaymentRuntimeError(
        'EXECUTION_AUTHORIZATION_INVALID',
        'non_retryable',
        'Missing or malformed runtime execution authorization token.'
      );
    }
    const expected = createHmac('sha256', this.signingSecret)
      .update(canonicalRuntimeAuthPayload(request), 'utf8')
      .digest();
    const supplied = Buffer.from(token, 'hex');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new SchoolPaymentRuntimeError(
        'EXECUTION_AUTHORIZATION_INVALID',
        'non_retryable',
        'Runtime execution authorization token signature verification failed.'
      );
    }

    const now = Date.now();
    const authorizedAt = Date.parse(request.executionContext.authorizedAt);
    const expiresAt = Date.parse(request.executionContext.expiresAt);
    if (
      !request.executionContext.authorizationId.trim() ||
      !Number.isFinite(authorizedAt) ||
      !Number.isFinite(expiresAt) ||
      authorizedAt > now + 5_000 ||
      expiresAt <= authorizedAt ||
      expiresAt <= now
    ) {
      throw new SchoolPaymentRuntimeError(
        'EXECUTION_AUTHORIZATION_EXPIRED',
        'non_retryable',
        'Runtime execution authorization token is expired or has an invalid validity window.'
      );
    }
  }
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  operation: SchoolPaymentRuntimeOperation;
  provider: SchoolPaymentProvider;
  paymentReference?: string;
  result: SchoolPaymentRuntimeResult;
  recordedAt: string;
}

export interface SchoolPaymentRuntimeStore {
  getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | null>;
  saveIdempotencyRecord(record: IdempotencyRecord): Promise<void>;
  acquireLock(lockKey: string, ownerId: string, ttlMs: number): Promise<boolean>;
  releaseLock(lockKey: string, ownerId: string): Promise<void>;
  findTransactionByReference(
    paymentReference: string
  ): Promise<SchoolPaymentRuntimeTransactionSnapshot | null>;
  listTransactionsForReconciliation(input: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    provider: SchoolPaymentProvider;
    cursor: string | null;
    limit: number;
  }): Promise<{
    items: SchoolPaymentRuntimeTransactionSnapshot[];
    nextCursor: string | null;
  }>;
  updateTransaction(
    snapshot: SchoolPaymentRuntimeTransactionSnapshot
  ): Promise<void>;
  getReconciliationCheckpoint(checkpointKey: string): Promise<string | null>;
  saveReconciliationCheckpoint(checkpointKey: string, cursor: string | null): Promise<void>;
  recordAuditEvent(event: SchoolPaymentRuntimeAuditEvent): Promise<void>;
}

/**
 * In-memory tenant-scoped runtime store for deterministic unit, security, and
 * reliability testing. Production deployments must inject a durable
 * PostgreSQL-backed store operating under `withTenantTransaction` RLS.
 */
export class InMemorySchoolPaymentRuntimeStore implements SchoolPaymentRuntimeStore {
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private readonly locks = new Map<string, { ownerId: string; expiresAt: number }>();
  private readonly transactions = new Map<string, SchoolPaymentRuntimeTransactionSnapshot>();
  private readonly checkpoints = new Map<string, string>();
  public readonly auditEvents: SchoolPaymentRuntimeAuditEvent[] = [];

  seedTransaction(tx: SchoolPaymentRuntimeTransactionSnapshot): void {
    this.transactions.set(tx.paymentReference, { ...tx });
  }

  getTransactionSnapshot(paymentReference: string): SchoolPaymentRuntimeTransactionSnapshot | undefined {
    const found = this.transactions.get(paymentReference);
    return found ? { ...found } : undefined;
  }

  async getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | null> {
    const found = this.idempotency.get(idempotencyKey);
    return found ? structuredClone(found) : null;
  }

  async saveIdempotencyRecord(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.idempotencyKey, structuredClone(record));
  }

  async acquireLock(lockKey: string, ownerId: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    const existing = this.locks.get(lockKey);
    if (existing && existing.expiresAt > now && existing.ownerId !== ownerId) {
      return false;
    }
    this.locks.set(lockKey, { ownerId, expiresAt: now + ttlMs });
    return true;
  }

  async releaseLock(lockKey: string, ownerId: string): Promise<void> {
    const existing = this.locks.get(lockKey);
    if (existing && existing.ownerId === ownerId) {
      this.locks.delete(lockKey);
    }
  }

  async findTransactionByReference(
    paymentReference: string
  ): Promise<SchoolPaymentRuntimeTransactionSnapshot | null> {
    const found = this.transactions.get(paymentReference);
    return found ? { ...found } : null;
  }

  async listTransactionsForReconciliation(input: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    provider: SchoolPaymentProvider;
    cursor: string | null;
    limit: number;
  }): Promise<{
    items: SchoolPaymentRuntimeTransactionSnapshot[];
    nextCursor: string | null;
  }> {
    const matching = [...this.transactions.values()]
      .filter(
        tx =>
          tx.tenantId.toLowerCase() === input.tenantId.toLowerCase() &&
          tx.schoolId.toLowerCase() === input.schoolId.toLowerCase() &&
          tx.schoolInstanceId.toLowerCase() === input.schoolInstanceId.toLowerCase() &&
          tx.provider === input.provider
      )
      .sort((a, b) => a.transactionId.localeCompare(b.transactionId));

    const startIndex = input.cursor
      ? Math.max(0, matching.findIndex(tx => tx.transactionId === input.cursor) + 1)
      : 0;
    if (input.cursor && matching.findIndex(tx => tx.transactionId === input.cursor) === -1) {
      return { items: [], nextCursor: null };
    }
    const page = matching.slice(startIndex, startIndex + input.limit);
    const hasMore = startIndex + page.length < matching.length;
    return {
      items: page.map(item => ({ ...item })),
      nextCursor: hasMore && page.length > 0 ? page[page.length - 1].transactionId : null
    };
  }

  async updateTransaction(snapshot: SchoolPaymentRuntimeTransactionSnapshot): Promise<void> {
    this.transactions.set(snapshot.paymentReference, { ...snapshot });
  }

  async getReconciliationCheckpoint(checkpointKey: string): Promise<string | null> {
    return this.checkpoints.get(checkpointKey) ?? null;
  }

  async saveReconciliationCheckpoint(checkpointKey: string, cursor: string | null): Promise<void> {
    if (cursor === null) {
      this.checkpoints.delete(checkpointKey);
    } else {
      this.checkpoints.set(checkpointKey, cursor);
    }
  }

  async recordAuditEvent(event: SchoolPaymentRuntimeAuditEvent): Promise<void> {
    this.auditEvents.push(structuredClone(event));
  }
}

function parseCredentialBundle(raw: string): PaymentProviderCredentialBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SchoolPaymentRuntimeError(
      'INVALID_PROVIDER_CREDENTIALS',
      'non_retryable',
      'Provider credential secret payload is not valid JSON.'
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SchoolPaymentRuntimeError(
      'INVALID_PROVIDER_CREDENTIALS',
      'non_retryable',
      'Provider credential secret payload must be a JSON object.'
    );
  }
  const entries = Object.entries(parsed);
  if (
    entries.length === 0 ||
    entries.some(([k, v]) => !k.trim() || typeof v !== 'string' || v.trim().length === 0)
  ) {
    throw new SchoolPaymentRuntimeError(
      'INVALID_PROVIDER_CREDENTIALS',
      'non_retryable',
      'Provider credential secret payload contains empty or non-string entries.'
    );
  }
  return Object.fromEntries(entries) as PaymentProviderCredentialBundle;
}

function normalizeRetryPolicy(override?: Partial<SchoolPaymentRuntimeRetryPolicy>): SchoolPaymentRuntimeRetryPolicy {
  const maxAttempts = Math.min(5, Math.max(1, Math.floor(override?.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts)));
  const baseDelayMs = Math.min(10_000, Math.max(0, Math.floor(override?.baseDelayMs ?? DEFAULT_RETRY_POLICY.baseDelayMs)));
  const maxDelayMs = Math.min(30_000, Math.max(baseDelayMs, Math.floor(override?.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs)));
  const jitterRatio = Math.min(0.5, Math.max(0, override?.jitterRatio ?? DEFAULT_RETRY_POLICY.jitterRatio));
  return { maxAttempts, baseDelayMs, maxDelayMs, jitterRatio };
}

function computeBackoffDelay(
  policy: SchoolPaymentRuntimeRetryPolicy,
  attempt: number,
  randomFn: () => number
): number {
  const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * Math.pow(2, attempt - 1));
  const jitter = exponential * policy.jitterRatio * randomFn();
  return Math.round(exponential + jitter);
}

function validateRequestShape(request: SchoolPaymentRuntimeRequest): void {
  if (!request || request.schemaVersion !== 1) {
    throw new SchoolPaymentRuntimeError(
      'INVALID_RUNTIME_REQUEST',
      'non_retryable',
      'Runtime request schemaVersion must be 1.'
    );
  }
  if (
    !request.operationId?.trim() ||
    !request.idempotencyKey?.trim() ||
    !request.executionContext?.correlationId?.trim() ||
    !request.executionContext?.triggeredBy?.trim()
  ) {
    throw new SchoolPaymentRuntimeError(
      'INVALID_RUNTIME_REQUEST',
      'non_retryable',
      'operationId, idempotencyKey, correlationId, and triggeredBy are required.'
    );
  }
  if (!UUID_RE.test(request.tenantId) || !UUID_RE.test(request.schoolId) || !request.schoolInstanceId?.trim()) {
    throw new SchoolPaymentRuntimeError(
      'INVALID_RUNTIME_REQUEST',
      'non_retryable',
      'tenantId and schoolId must be valid UUIDs and schoolInstanceId is required.'
    );
  }
  if (!PROVIDERS.has(request.provider)) {
    throw new SchoolPaymentRuntimeError(
      'INVALID_RUNTIME_REQUEST',
      'non_retryable',
      `Unsupported payment provider '${String(request.provider)}'.`
    );
  }
  if (!OPERATIONS.has(request.operation)) {
    throw new SchoolPaymentRuntimeError(
      'INVALID_RUNTIME_REQUEST',
      'non_retryable',
      `Unsupported runtime operation '${String(request.operation)}'.`
    );
  }
  if (
    request.batchSize !== undefined &&
    (!Number.isInteger(request.batchSize) || request.batchSize < 1 || request.batchSize > MAX_BATCH_SIZE)
  ) {
    throw new SchoolPaymentRuntimeError(
      'BATCH_SIZE_OUT_OF_RANGE',
      'non_retryable',
      `Reconciliation batchSize must be an integer between 1 and ${MAX_BATCH_SIZE}.`
    );
  }
  if (
    request.timeoutMs !== undefined &&
    (!Number.isInteger(request.timeoutMs) || request.timeoutMs < MIN_TIMEOUT_MS || request.timeoutMs > MAX_TIMEOUT_MS)
  ) {
    throw new SchoolPaymentRuntimeError(
      'INVALID_RUNTIME_REQUEST',
      'non_retryable',
      `timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`
    );
  }
  if (
    (request.operation === 'verify_transaction' ||
      request.operation === 'sync_payment_status' ||
      request.operation === 'retry_failed_payment') &&
    !request.paymentReference?.trim()
  ) {
    throw new SchoolPaymentRuntimeError(
      'INVALID_RUNTIME_REQUEST',
      'non_retryable',
      `Operation '${request.operation}' requires a paymentReference.`
    );
  }
  if (request.operation === 'verify_settlement' && !request.settlementId?.trim()) {
    throw new SchoolPaymentRuntimeError(
      'INVALID_RUNTIME_REQUEST',
      'non_retryable',
      'Operation verify_settlement requires a settlementId.'
    );
  }
}

function classifyError(err: unknown): {
  code: SchoolPaymentRuntimeErrorCode;
  classification: SchoolPaymentRuntimeErrorClassification;
  message: string;
} {
  if (err instanceof SchoolPaymentRuntimeError || err instanceof SchoolPaymentAdapterError) {
    return {
      code: err.code,
      classification: err.classification,
      message: err.message
    };
  }
  if (err instanceof SchoolPaymentIdentityError) {
    return {
      code: err.code,
      classification: 'non_retryable',
      message: err.message
    };
  }
  if (err instanceof SchoolPaymentCredentialError) {
    return {
      code: 'SCME_CREDENTIAL_ACCESS_DENIED',
      classification: 'non_retryable',
      message: err.message
    };
  }
  if (err instanceof Error && err.message.includes('SECRET_MANAGER_')) {
    return {
      code: 'MISSING_PROVIDER_CREDENTIALS',
      classification: 'non_retryable',
      message: 'Authorized provider credential secret could not be retrieved.'
    };
  }
  return {
    code: 'PROVIDER_UNAVAILABLE',
    classification: 'non_retryable',
    message: err instanceof Error ? err.message : 'School payment runtime execution failed.'
  };
}

export interface SchoolPaymentRuntimeServiceOptions {
  adapters: SchoolPaymentRuntimeAdapters;
  /**
   * Authoritative SCME credential client. When configured, credentials are
   * obtained strictly through SCME's authorized runtime interface and the job
   * fails closed whenever SCME authorization or decryption fails.
   */
  scmeCredentialClient?: ScmeRuntimeCredentialClient;
  /** Legacy/fallback Secret Manager adapter (used only when scmeCredentialClient is not configured). */
  secretManager?: SecretManager;
  identityResolver: SchoolPaymentRuntimeIdentityResolver;
  authVerifier: SchoolPaymentRuntimeAuthVerifier;
  store: SchoolPaymentRuntimeStore;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  lockTtlMs?: number;
  onLog?: (entry: Record<string, unknown>) => void;
}

export class SchoolPaymentRuntimeService {
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly lockTtlMs: number;

  constructor(private readonly options: SchoolPaymentRuntimeServiceOptions) {
    this.sleepFn = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.randomFn = options.random ?? Math.random;
    this.lockTtlMs = options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;
  }

  private assertTransactionOwnership(
    tx: SchoolPaymentRuntimeTransactionSnapshot,
    request: SchoolPaymentRuntimeRequest
  ): void {
    if (
      tx.tenantId.toLowerCase() !== request.tenantId.toLowerCase() ||
      tx.schoolId.toLowerCase() !== request.schoolId.toLowerCase() ||
      tx.schoolInstanceId.toLowerCase() !== request.schoolInstanceId.toLowerCase() ||
      tx.provider !== request.provider
    ) {
      throw new SchoolPaymentRuntimeError(
        'CROSS_SCHOOL_TRANSACTION_DENIED',
        'non_retryable',
        'Transaction does not belong to the authorized tenant, school instance, and provider.'
      );
    }
  }

  private async runWithRetry<T>(
    policy: SchoolPaymentRuntimeRetryPolicy,
    timeoutMs: number,
    fn: (signal: AbortSignal, attempt: number) => Promise<T>,
    onAttempt: (attempt: number) => void
  ): Promise<{ value: T; attempts: number }> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
      onAttempt(attempt);
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        const value = await fn(signal, attempt);
        return { value, attempts: attempt };
      } catch (err) {
        lastError = err;
        const classified = classifyError(err);
        if (classified.classification !== 'retryable' || attempt === policy.maxAttempts) {
          throw err;
        }
        const delay = computeBackoffDelay(policy, attempt, this.randomFn);
        if (delay > 0) {
          await this.sleepFn(delay);
        }
      }
    }
    throw lastError;
  }

  async execute(
    request: SchoolPaymentRuntimeRequest,
    authorizationToken: string,
    runtimeEnvIdentity?: {
      tenantId: string;
      schoolId: string;
      schoolInstanceId: string;
      projectId: string;
      serviceAccountEmail: string;
    }
  ): Promise<SchoolPaymentRuntimeResult> {
    const startedAt = Date.now();
    let knownSecrets: string[] = [];
    let attempts = 0;
    let verifiedBeforeRetry = false;
    let lockKey: string | null = null;
    const lockOwner = request?.operationId || randomUUID();

    try {
      validateRequestShape(request);

      const identity = await this.options.identityResolver.resolveAndAssert(
        request,
        runtimeEnvIdentity
      );

      await this.options.authVerifier.verify(request, authorizationToken);

      if (!this.options.scmeCredentialClient) {
        assertTenantScopedRuntimeSecretVersion(
          request.credentialSecretVersion,
          identity.projectId,
          identity.tenantId,
          request.provider
        );
      } else if (
        request.credentialSecretVersion &&
        !request.credentialSecretVersion.startsWith('scme://')
      ) {
        assertTenantScopedRuntimeSecretVersion(
          request.credentialSecretVersion,
          identity.projectId,
          identity.tenantId,
          request.provider
        );
      }

      const existingIdempotency = await this.options.store.getIdempotencyRecord(
        request.idempotencyKey
      );
      if (existingIdempotency) {
        if (
          existingIdempotency.tenantId.toLowerCase() !== identity.tenantId ||
          existingIdempotency.schoolId.toLowerCase() !== identity.schoolId ||
          existingIdempotency.schoolInstanceId.toLowerCase() !== identity.schoolInstanceId ||
          existingIdempotency.operation !== request.operation ||
          existingIdempotency.provider !== request.provider ||
          (existingIdempotency.paymentReference || '') !== (request.paymentReference || '')
        ) {
          throw new SchoolPaymentRuntimeError(
            'IDEMPOTENCY_KEY_CONFLICT',
            'non_retryable',
            'Idempotency key is already bound to a different school or operation.'
          );
        }

        const replay: SchoolPaymentRuntimeResult = {
          ...existingIdempotency.result,
          status: 'idempotent_replay'
        };
        await this.options.store.recordAuditEvent({
          auditId: randomUUID(),
          operationId: request.operationId,
          idempotencyKey: request.idempotencyKey,
          correlationId: request.executionContext.correlationId,
          tenantId: identity.tenantId,
          schoolId: identity.schoolId,
          schoolInstanceId: identity.schoolInstanceId,
          logicalWorkload: SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
          runtimeServiceAccountEmail: identity.serviceAccountEmail,
          provider: request.provider,
          operation: request.operation,
          status: 'idempotent_replay',
          attempts: 0,
          durationMs: Date.now() - startedAt,
          secretVersionRef: request.credentialSecretVersion,
          paymentReference: request.paymentReference,
          message: 'Returned previously completed idempotent result.',
          recordedAt: new Date().toISOString()
        });
        return replay;
      }

      const adapter = this.options.adapters[request.provider];
      if (!adapter || !adapter.supportedOperations.includes(request.operation)) {
        throw new SchoolPaymentRuntimeError(
          'UNSUPPORTED_PROVIDER_OPERATION',
          'non_retryable',
          `Operation '${request.operation}' is not supported by the '${request.provider}' runtime adapter.`
        );
      }

      let targetTx: SchoolPaymentRuntimeTransactionSnapshot | null = null;
      if (request.paymentReference) {
        const found = await this.options.store.findTransactionByReference(request.paymentReference);
        if (found) {
          this.assertTransactionOwnership(found, request);
          targetTx = found;
        } else if (
          request.operation === 'sync_payment_status' ||
          request.operation === 'retry_failed_payment'
        ) {
          throw new SchoolPaymentRuntimeError(
            'TRANSACTION_NOT_FOUND',
            'non_retryable',
            `Transaction '${request.paymentReference}' was not found for this school instance.`
          );
        }

        lockKey = `tx:${identity.tenantId}:${identity.schoolId}:${identity.schoolInstanceId}:${request.paymentReference}`;
        const acquired = await this.options.store.acquireLock(lockKey, lockOwner, this.lockTtlMs);
        if (!acquired) {
          lockKey = null;
          throw new SchoolPaymentRuntimeError(
            'CONCURRENT_EXECUTION_CONFLICT',
            'retryable',
            `Another payment runtime execution is already active for '${request.paymentReference}'.`
          );
        }
      }

      // Fetch fresh credentials per execution — never cached across invocations or schools.
      let credentials: PaymentProviderCredentialBundle;
      let resolvedSecretVersionRef = request.credentialSecretVersion;
      if (this.options.scmeCredentialClient) {
        if (!request.scmeWorkloadAssertion?.trim()) {
          throw new SchoolPaymentRuntimeError(
            'SCME_CREDENTIAL_ACCESS_DENIED',
            'non_retryable',
            'SCME runtime workload assertion is required to retrieve school payment credentials.'
          );
        }
        const scmeResult = await this.options.scmeCredentialClient.retrieveAuthorizedCredentials({
          tenantId: identity.tenantId,
          schoolId: identity.schoolId,
          schoolInstanceId: identity.schoolInstanceId,
          provider: request.provider,
          environment: request.environment ?? 'live',
          credentialId: request.credentialId,
          credentialRef: request.credentialSecretVersion,
          operation: request.operation,
          workloadIdentity: identity.serviceAccountEmail,
          workloadAssertion: request.scmeWorkloadAssertion,
          correlationId: request.executionContext.correlationId
        });
        credentials = scmeResult.credentials;
        resolvedSecretVersionRef = `scme://${scmeResult.lease.credentialId}/v${scmeResult.lease.versionNumber}`;
      } else if (this.options.secretManager) {
        const rawCredentials = await this.options.secretManager.readSecretVersion(
          request.credentialSecretVersion
        );
        credentials = parseCredentialBundle(rawCredentials);
      } else {
        throw new SchoolPaymentRuntimeError(
          'MISSING_PROVIDER_CREDENTIALS',
          'non_retryable',
          'Neither SCME credential client nor secret manager is configured for runtime job.'
        );
      }
      knownSecrets = Object.values(credentials).filter(Boolean);

      const retryPolicy = normalizeRetryPolicy(request.retryPolicy);
      const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const callBase = {
        idempotencyKey: request.idempotencyKey,
        correlationId: request.executionContext.correlationId
      };

      const result: SchoolPaymentRuntimeResult = {
        schemaVersion: 1,
        status: 'completed',
        operationId: request.operationId,
        idempotencyKey: request.idempotencyKey,
        correlationId: request.executionContext.correlationId,
        tenantId: identity.tenantId,
        schoolId: identity.schoolId,
        schoolInstanceId: identity.schoolInstanceId,
        logicalWorkload: SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
        runtimeServiceAccountEmail: identity.serviceAccountEmail,
        provider: request.provider,
        operation: request.operation,
        attempts: 0,
        verifiedBeforeRetry: false,
        secretVersionRef: resolvedSecretVersionRef,
        completedAt: new Date().toISOString()
      };

      if (request.operation === 'provider_health_check') {
        const { value } = await this.runWithRetry(
          retryPolicy,
          timeoutMs,
          signal => adapter.healthCheck(credentials, { ...callBase, signal }),
          a => { attempts = a; }
        );
        result.health = value;
      } else if (request.operation === 'verify_settlement') {
        const { value } = await this.runWithRetry(
          retryPolicy,
          timeoutMs,
          signal =>
            adapter.verifySettlement(
              { settlementId: request.settlementId!, reference: request.paymentReference },
              credentials,
              { ...callBase, signal }
            ),
          a => { attempts = a; }
        );
        result.settlement = value;
      } else if (
        request.operation === 'verify_transaction' ||
        request.operation === 'sync_payment_status'
      ) {
        const { value } = await this.runWithRetry(
          retryPolicy,
          timeoutMs,
          signal =>
            adapter.verifyTransaction(
              {
                reference: request.paymentReference!,
                providerTransactionId:
                  request.providerTransactionId ?? targetTx?.providerTransactionId,
                expectedAmountMinor:
                  request.expectedAmountMinor ?? targetTx?.expectedAmountMinor,
                currency: request.currency ?? targetTx?.currency
              },
              credentials,
              { ...callBase, signal }
            ),
          a => { attempts = a; }
        );
        result.verification = value;

        if (targetTx && request.operation === 'sync_payment_status') {
          await this.options.store.updateTransaction({
            ...targetTx,
            providerTransactionId: value.providerTransactionId || targetTx.providerTransactionId,
            providerStatus: value.providerStatus,
            settlementId: value.settlementId || targetTx.settlementId,
            status: value.status,
            reconciledAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            attemptCount: targetTx.attemptCount + attempts
          });
        }
      } else if (request.operation === 'retry_failed_payment') {
        // SAFETY INVARIANT: Always verify provider state BEFORE retrying any payment.
        verifiedBeforeRetry = true;
        const { value: verified } = await this.runWithRetry(
          retryPolicy,
          timeoutMs,
          signal =>
            adapter.verifyTransaction(
              {
                reference: request.paymentReference!,
                providerTransactionId:
                  request.providerTransactionId ?? targetTx?.providerTransactionId,
                expectedAmountMinor:
                  request.expectedAmountMinor ?? targetTx?.expectedAmountMinor,
                currency: request.currency ?? targetTx?.currency
              },
              credentials,
              { ...callBase, signal }
            ),
          a => { attempts = a; }
        );

        if (verified.status === 'settled') {
          // Already succeeded at the provider — reconcile instead of re-charging.
          result.verification = verified;
          if (targetTx) {
            await this.options.store.updateTransaction({
              ...targetTx,
              providerTransactionId: verified.providerTransactionId || targetTx.providerTransactionId,
              providerStatus: verified.providerStatus,
              settlementId: verified.settlementId || targetTx.settlementId,
              status: 'settled',
              reconciledAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              attemptCount: targetTx.attemptCount + attempts
            });
          }
        } else if (verified.status === 'pending') {
          throw new SchoolPaymentRuntimeError(
            'RETRY_ABORTED_STILL_PENDING',
            'retryable',
            'Provider reports transaction is still pending; refusing blind retry to prevent duplicate charges.'
          );
        } else if (!adapter.retryFailedPayment) {
          result.verification = verified;
          if (targetTx) {
            await this.options.store.updateTransaction({
              ...targetTx,
              providerStatus: verified.providerStatus,
              status: 'failed',
              updatedAt: new Date().toISOString(),
              attemptCount: targetTx.attemptCount + attempts
            });
          }
        } else {
          // Verified failed — invoke retry with verify-before-retry guard on ambiguous timeout.
          try {
            attempts += 1;
            const retryResult = await adapter.retryFailedPayment(
              {
                reference: request.paymentReference!,
                providerTransactionId:
                  request.providerTransactionId ?? targetTx?.providerTransactionId,
                expectedAmountMinor:
                  request.expectedAmountMinor ?? targetTx?.expectedAmountMinor,
                currency: request.currency ?? targetTx?.currency
              },
              credentials,
              { ...callBase, signal: AbortSignal.timeout(timeoutMs) }
            );
            result.verification = retryResult;
            if (targetTx) {
              await this.options.store.updateTransaction({
                ...targetTx,
                providerTransactionId: retryResult.providerTransactionId || targetTx.providerTransactionId,
                providerStatus: retryResult.providerStatus,
                settlementId: retryResult.settlementId || targetTx.settlementId,
                status: retryResult.status,
                reconciledAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                attemptCount: targetTx.attemptCount + 1
              });
            }
          } catch (retryErr) {
            const classified = classifyError(retryErr);
            if (classified.classification === 'ambiguous_provider_timeout') {
              // Post-timeout check: verify whether the provider actually accepted it!
              attempts += 1;
              const postTimeoutCheck = await adapter.verifyTransaction(
                {
                  reference: request.paymentReference!,
                  providerTransactionId:
                    request.providerTransactionId ?? targetTx?.providerTransactionId,
                  expectedAmountMinor:
                    request.expectedAmountMinor ?? targetTx?.expectedAmountMinor,
                  currency: request.currency ?? targetTx?.currency
                },
                credentials,
                { ...callBase, signal: AbortSignal.timeout(timeoutMs) }
              );
              if (postTimeoutCheck.status === 'settled') {
                result.verification = postTimeoutCheck;
                if (targetTx) {
                  await this.options.store.updateTransaction({
                    ...targetTx,
                    providerTransactionId:
                      postTimeoutCheck.providerTransactionId || targetTx.providerTransactionId,
                    providerStatus: postTimeoutCheck.providerStatus,
                    settlementId: postTimeoutCheck.settlementId || targetTx.settlementId,
                    status: 'settled',
                    reconciledAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                    attemptCount: targetTx.attemptCount + 1
                  });
                }
              } else {
                throw new SchoolPaymentRuntimeError(
                  'PROVIDER_REQUEST_TIMEOUT',
                  'ambiguous_provider_timeout',
                  'Retry timed out and post-timeout verification did not confirm settlement; manual review required.'
                );
              }
            } else {
              throw retryErr;
            }
          }
        }
      } else if (request.operation === 'reconcile_transactions') {
        const batchSize = request.batchSize ?? DEFAULT_BATCH_SIZE;
        const checkpointKey = `recon:${identity.tenantId}:${identity.schoolId}:${identity.schoolInstanceId}:${request.provider}`;
        const startCursor =
          request.reconciliationCursor !== undefined
            ? request.reconciliationCursor
            : await this.options.store.getReconciliationCheckpoint(checkpointKey);

        const page = await this.options.store.listTransactionsForReconciliation({
          tenantId: identity.tenantId,
          schoolId: identity.schoolId,
          schoolInstanceId: identity.schoolInstanceId,
          provider: request.provider,
          cursor: startCursor,
          limit: batchSize
        });

        const items: SchoolPaymentRuntimeReconciliationItem[] = [];
        let matchedCount = 0;
        let updatedCount = 0;
        let mismatchedCount = 0;
        let errorCount = 0;
        let lastProcessedCursor: string | null = startCursor;

        for (const tx of page.items) {
          this.assertTransactionOwnership(tx, request);
          try {
            const verified = await adapter.verifyTransaction(
              {
                reference: tx.paymentReference,
                providerTransactionId: tx.providerTransactionId,
                expectedAmountMinor: tx.expectedAmountMinor,
                currency: tx.currency
              },
              credentials,
              {
                idempotencyKey: `${request.idempotencyKey}:${tx.transactionId}`,
                correlationId: request.executionContext.correlationId,
                signal: AbortSignal.timeout(timeoutMs)
              }
            );
            attempts += 1;
            const amountMatched = verified.amountMinor === tx.expectedAmountMinor;
            const currencyMatched =
              !tx.currency || verified.currency.toUpperCase() === tx.currency.toUpperCase();
            const matched = amountMatched && currencyMatched;

            if (matched) matchedCount += 1;
            else mismatchedCount += 1;

            if (tx.status !== verified.status || !tx.reconciledAt) {
              updatedCount += 1;
              await this.options.store.updateTransaction({
                ...tx,
                providerTransactionId: verified.providerTransactionId || tx.providerTransactionId,
                providerStatus: verified.providerStatus,
                settlementId: verified.settlementId || tx.settlementId,
                status: matched ? verified.status : tx.status,
                reconciledAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                attemptCount: tx.attemptCount + 1
              });
            }

            items.push({
              transactionId: tx.transactionId,
              paymentReference: tx.paymentReference,
              previousStatus: tx.status,
              verifiedStatus: verified.status,
              matched,
              amountMatched,
              currencyMatched,
              providerStatus: verified.providerStatus
            });
            lastProcessedCursor = tx.transactionId;
            await this.options.store.saveReconciliationCheckpoint(checkpointKey, lastProcessedCursor);
          } catch (itemErr) {
            attempts += 1;
            errorCount += 1;
            const classified = classifyError(itemErr);
            items.push({
              transactionId: tx.transactionId,
              paymentReference: tx.paymentReference,
              previousStatus: tx.status,
              verifiedStatus: 'error',
              matched: false,
              errorCode: classified.code
            });
            // Persist checkpoint at previous successful cursor so next run resumes cleanly.
            await this.options.store.saveReconciliationCheckpoint(checkpointKey, lastProcessedCursor);
          }
        }

        const completed = page.nextCursor === null && errorCount === 0;
        if (completed) {
          await this.options.store.saveReconciliationCheckpoint(checkpointKey, null);
        }

        const reconciliation: SchoolPaymentRuntimeReconciliationSummary = {
          batchSize,
          processedCount: items.length,
          matchedCount,
          updatedCount,
          mismatchedCount,
          errorCount,
          nextCursor: errorCount > 0 ? lastProcessedCursor : page.nextCursor,
          completed,
          items
        };
        result.reconciliation = reconciliation;
        if (errorCount > 0 || page.nextCursor !== null) {
          result.status = 'partial';
        }
      }

      result.attempts = attempts;
      result.verifiedBeforeRetry = verifiedBeforeRetry;
      result.completedAt = new Date().toISOString();

      await this.options.store.saveIdempotencyRecord({
        idempotencyKey: request.idempotencyKey,
        tenantId: identity.tenantId,
        schoolId: identity.schoolId,
        schoolInstanceId: identity.schoolInstanceId,
        operation: request.operation,
        provider: request.provider,
        paymentReference: request.paymentReference,
        result,
        recordedAt: result.completedAt
      });

      await this.options.store.recordAuditEvent({
        auditId: randomUUID(),
        operationId: request.operationId,
        idempotencyKey: request.idempotencyKey,
        correlationId: request.executionContext.correlationId,
        tenantId: identity.tenantId,
        schoolId: identity.schoolId,
        schoolInstanceId: identity.schoolInstanceId,
        logicalWorkload: SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
        runtimeServiceAccountEmail: identity.serviceAccountEmail,
        provider: request.provider,
        operation: request.operation,
        status: result.status,
        attempts,
        durationMs: Date.now() - startedAt,
        secretVersionRef: request.credentialSecretVersion,
        paymentReference: request.paymentReference,
        message: redactSecrets(`Completed ${request.operation} (${result.status}).`, knownSecrets),
        recordedAt: result.completedAt
      });

      this.options.onLog?.({
        service: SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
        status: result.status,
        operationId: request.operationId,
        correlationId: request.executionContext.correlationId,
        tenantId: identity.tenantId,
        schoolId: identity.schoolId,
        schoolInstanceId: identity.schoolInstanceId,
        runtimeServiceAccountEmail: identity.serviceAccountEmail,
        provider: request.provider,
        operation: request.operation,
        attempts,
        verifiedBeforeRetry
      });

      return result;
    } catch (err) {
      const classified = classifyError(err);
      const safeMessage = redactSecrets(classified.message, knownSecrets);

      if (request?.tenantId && request?.schoolId && request?.operationId) {
        await this.options.store
          .recordAuditEvent({
            auditId: randomUUID(),
            operationId: request.operationId,
            idempotencyKey: request.idempotencyKey || 'missing',
            correlationId: request.executionContext?.correlationId || 'missing',
            tenantId: request.tenantId,
            schoolId: request.schoolId,
            schoolInstanceId: request.schoolInstanceId || 'missing',
            logicalWorkload: SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
            runtimeServiceAccountEmail:
              request.executionContext?.runtimeServiceAccountEmail || 'unknown',
            provider: request.provider,
            operation: request.operation,
            status: 'failed',
            errorCode: classified.code,
            errorClassification: classified.classification,
            attempts,
            durationMs: Date.now() - startedAt,
            secretVersionRef: request.credentialSecretVersion,
            paymentReference: request.paymentReference,
            message: safeMessage,
            recordedAt: new Date().toISOString()
          })
          .catch(() => {});
      }

      this.options.onLog?.({
        service: SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
        status: 'failed',
        operationId: request?.operationId || 'unknown',
        correlationId: request?.executionContext?.correlationId || 'unknown',
        tenantId: request?.tenantId || 'unknown',
        schoolId: request?.schoolId || 'unknown',
        schoolInstanceId: request?.schoolInstanceId || 'unknown',
        provider: request?.provider || 'unknown',
        operation: request?.operation || 'unknown',
        errorCode: classified.code,
        errorClassification: classified.classification,
        error: safeMessage
      });

      throw new SchoolPaymentRuntimeError(
        classified.code,
        classified.classification,
        safeMessage
      );
    } finally {
      if (lockKey) {
        await this.options.store.releaseLock(lockKey, lockOwner).catch(() => {});
      }
    }
  }
}
