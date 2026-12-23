/**
 * CS-IIME Official Google Cloud REST Resource Adapters, LRO Poller & Authoritative Verifiers.
 *
 * Implements Phases B, D, and E of CS-IIME Priority 1 Infrastructure Execution:
 *  - Strictly hardcoded `https://*.googleapis.com` endpoints per official Google Cloud REST specs.
 *  - Zero SSRF: every path segment, email, project ID, billing account ID, and LRO name is
 *    validated against strict allowlist regexes before URL construction.
 *  - Real Long-Running Operation (LRO) polling for Cloud Resource Manager v3, Service Usage v1,
 *    IAM/WIF v1, Cloud SQL Admin v1, Artifact Registry v1, and Cloud Run v2 with terminal-state
 *    inspection and explicit timeout handling.
 *  - Uniform resource adapter interface (`identify`, `discover`, `create`, `mutate`, `delete`,
 *    `getState`, `verify`, `classifyError`, `isRetryable`, `checkIdempotency`).
 *  - Authoritative independent post-mutation verification that reads live provider state back
 *    and compares observed fields against expected configuration, returning explicit drift items
 *    and `VERIFIED | VERIFICATION_PENDING | DRIFT_DETECTED | FAILED`.
 *  - Secret Manager metadata-only policy (NEVER calls `:access`), and Cloud SQL user passwords
 *    are NEVER persisted in state snapshots, evidence, or telemetry.
 */

import type {
  CsIimeErrorCategory,
  CsIimeOperationDriftItem,
  CsIimeOperationVerificationReport,
  CsIimeResourceType
} from '../../packages/shared-types/src/csiime';
import { redactSensitiveOutput } from '../cfipre/scriptExecutionRegistry';
import { FORBIDDEN_BROAD_IAM_ROLES } from './authorizationGovernance';
import { sha256Hex } from './ledgerRepository';

export type GcpAccessTokenProvider = () => Promise<string | null>;

const SAFE_GCP_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SAFE_BILLING_ACCOUNT_ID = /^(?:billingAccounts\/)?[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$/;
const SAFE_PARENT_RESOURCE = /^(?:organizations|folders)\/[0-9]{1,30}$/;
const SAFE_SERVICE_ACCOUNT_EMAIL = /^[a-z][a-z0-9-]{4,29}@[a-z0-9-]{4,63}\.iam\.gserviceaccount\.com$/;
const SAFE_SERVICE_ACCOUNT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SAFE_API_SERVICE_NAME = /^[a-z0-9][a-z0-9-]{1,62}\.googleapis\.com$/;
const SAFE_SQL_IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const SAFE_LRO_NAME = /^(?:operations\/[A-Za-z0-9._/-]{1,200}|projects\/[A-Za-z0-9._-]+\/locations\/[A-Za-z0-9._-]+\/operations\/[A-Za-z0-9._-]+|projects\/[A-Za-z0-9._-]+\/operations\/[A-Za-z0-9._-]+)$/;

export const ALLOWED_GCP_API_HOSTS = new Set<string>([
  'cloudresourcemanager.googleapis.com',
  'cloudbilling.googleapis.com',
  'serviceusage.googleapis.com',
  'iam.googleapis.com',
  'sqladmin.googleapis.com',
  'artifactregistry.googleapis.com',
  'storage.googleapis.com',
  'secretmanager.googleapis.com',
  'cloudkms.googleapis.com',
  'cloudbuild.googleapis.com',
  'run.googleapis.com',
  'pubsub.googleapis.com',
  'vpcaccess.googleapis.com',
  'compute.googleapis.com',
  'certificatemanager.googleapis.com',
  'logging.googleapis.com',
  'monitoring.googleapis.com'
]);

export function assertSafeGcpSegment(value: string, label: string): string {
  const trimmed = (value || '').trim();
  if (!SAFE_GCP_SEGMENT.test(trimmed)) {
    throw new GcpValidationError(`Invalid GCP ${label} identifier '${trimmed}'.`);
  }
  return encodeURIComponent(trimmed);
}

export function assertSafeProjectId(projectId: string): string {
  const trimmed = (projectId || '').trim();
  if (!SAFE_PROJECT_ID.test(trimmed)) {
    throw new GcpValidationError(
      `Invalid GCP projectId '${trimmed}'. Must be 6-30 lowercase letters, digits, or hyphens starting with a letter.`
    );
  }
  return trimmed;
}

export function normalizeBillingAccountName(billingAccount: string): string {
  const trimmed = (billingAccount || '').trim();
  if (!SAFE_BILLING_ACCOUNT_ID.test(trimmed)) {
    throw new GcpValidationError(
      `Invalid GCP billingAccount '${trimmed}'. Expected format 'billingAccounts/XXXXXX-XXXXXX-XXXXXX' or 'XXXXXX-XXXXXX-XXXXXX'.`
    );
  }
  return trimmed.startsWith('billingAccounts/') ? trimmed : `billingAccounts/${trimmed}`;
}

export function assertSafeParentResource(parent: string): string {
  const trimmed = (parent || '').trim();
  if (!SAFE_PARENT_RESOURCE.test(trimmed)) {
    throw new GcpValidationError(
      `Invalid GCP parent '${trimmed}'. Expected 'organizations/<numeric-id>' or 'folders/<numeric-id>'.`
    );
  }
  return trimmed;
}

export function assertSafeApiServiceName(serviceName: string): string {
  const trimmed = (serviceName || '').trim().toLowerCase();
  if (!SAFE_API_SERVICE_NAME.test(trimmed)) {
    throw new GcpValidationError(`Invalid Google Cloud API service name '${serviceName}'.`);
  }
  return trimmed;
}

export function normalizeServiceAccountEmail(projectId: string, accountIdOrEmail: string): {
  accountId: string;
  email: string;
} {
  const trimmed = (accountIdOrEmail || '').trim().toLowerCase();
  if (trimmed.includes('@')) {
    if (!SAFE_SERVICE_ACCOUNT_EMAIL.test(trimmed)) {
      throw new GcpValidationError(`Invalid GCP service account email '${accountIdOrEmail}'.`);
    }
    const accountId = trimmed.split('@')[0];
    return { accountId, email: trimmed };
  }
  if (!SAFE_SERVICE_ACCOUNT_ID.test(trimmed)) {
    throw new GcpValidationError(
      `Invalid GCP service accountId '${accountIdOrEmail}'. Must be 6-30 lowercase letters, digits, or hyphens starting with a letter.`
    );
  }
  return {
    accountId: trimmed,
    email: `${trimmed}@${projectId}.iam.gserviceaccount.com`
  };
}

export function assertSafeSqlIdentifier(value: string, label: string): string {
  const trimmed = (value || '').trim();
  if (!SAFE_SQL_IDENTIFIER.test(trimmed)) {
    throw new GcpValidationError(`Invalid Cloud SQL ${label} identifier '${value}'.`);
  }
  return trimmed;
}

export class GcpValidationError extends Error {
  readonly errorCategory: CsIimeErrorCategory = 'validation_error';
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = 'GcpValidationError';
  }
}

export function stripSensitiveGcpFields(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {};
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (/(?:payload|password|secretValue|privateKeyData|private_key|access_token|refresh_token|client_secret|token|authorization)/i.test(k)) {
      clean[k] = '[REDACTED]';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      clean[k] = stripSensitiveGcpFields(v);
    } else if (Array.isArray(v)) {
      clean[k] = v.map(item =>
        item && typeof item === 'object'
          ? stripSensitiveGcpFields(item)
          : typeof item === 'string'
            ? redactSensitiveOutput(item)
            : item
      );
    } else if (typeof v === 'string') {
      clean[k] = redactSensitiveOutput(v);
    } else {
      clean[k] = v;
    }
  }
  return clean;
}

export function classifyGcpHttpError(status: number, body?: Record<string, unknown>): {
  category: CsIimeErrorCategory;
  retryable: boolean;
  code: string;
  message: string;
} {
  const bodyErr = body?.error && typeof body.error === 'object' ? (body.error as { status?: unknown; message?: unknown }) : null;
  const apiStatus = String(bodyErr?.status || '');
  const apiMessage = redactSensitiveOutput(
    String(bodyErr?.message || body?.error_description || body?.message || `GCP API returned HTTP ${status}`)
  );

  if (status === 401 || status === 403 || apiStatus === 'PERMISSION_DENIED' || apiStatus === 'UNAUTHENTICATED') {
    return {
      category: 'auth_denied',
      retryable: false,
      code: `GCP_AUTH_DENIED_${status}`,
      message: apiMessage
    };
  }
  if (status === 404 || apiStatus === 'NOT_FOUND') {
    return {
      category: 'not_found',
      retryable: false,
      code: 'GCP_NOT_FOUND',
      message: apiMessage
    };
  }
  if (status === 409 || apiStatus === 'ALREADY_EXISTS') {
    const isPrecondition = /etag|precondition|aborted|concurrent/i.test(apiMessage) || apiStatus === 'ABORTED';
    return {
      category: isPrecondition ? 'precondition_failed' : 'already_exists',
      retryable: isPrecondition,
      code: isPrecondition ? 'GCP_PRECONDITION_CONFLICT' : 'GCP_ALREADY_EXISTS',
      message: apiMessage
    };
  }
  if (status === 412 || apiStatus === 'FAILED_PRECONDITION') {
    return {
      category: 'precondition_failed',
      retryable: false,
      code: 'GCP_PRECONDITION_FAILED',
      message: apiMessage
    };
  }
  if (status === 400 || status === 422 || apiStatus === 'INVALID_ARGUMENT') {
    return {
      category: 'validation_error',
      retryable: false,
      code: `GCP_VALIDATION_${status}`,
      message: apiMessage
    };
  }
  if (status === 429 || apiStatus === 'RESOURCE_EXHAUSTED') {
    return {
      category: 'rate_limited',
      retryable: true,
      code: 'GCP_RATE_LIMITED',
      message: apiMessage
    };
  }
  if (status === 408 || status === 504 || apiStatus === 'DEADLINE_EXCEEDED') {
    return {
      category: 'timeout',
      retryable: true,
      code: 'GCP_TIMEOUT',
      message: apiMessage
    };
  }
  if (status === 503 && String(body?.error || '').includes('PROVIDER_UNAVAILABLE')) {
    return {
      category: 'provider_unavailable',
      retryable: true,
      code: 'PROVIDER_UNAVAILABLE',
      message: apiMessage
    };
  }
  if (status >= 500) {
    return {
      category: 'transient_server_error',
      retryable: true,
      code: `GCP_SERVER_ERROR_${status}`,
      message: apiMessage
    };
  }
  return {
    category: 'unknown_error',
    retryable: false,
    code: `GCP_HTTP_${status}`,
    message: apiMessage
  };
}

export interface GcpHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly url: string;
  readonly method: string;
  readonly body: Record<string, unknown>;
  readonly unavailable?: boolean;
  readonly durationMs: number;
}

export interface GcpLroPollResult {
  readonly completed: boolean;
  readonly timedOut: boolean;
  readonly state: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED' | 'UNKNOWN';
  readonly operationName: string;
  readonly endpointCalled: string;
  readonly polls: number;
  readonly response?: Record<string, unknown>;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface GcpRestClientOptions {
  readonly tokenProvider: GcpAccessTokenProvider;
  readonly fetchImpl?: typeof fetch;
  readonly requestTimeoutMs?: number;
  readonly lroPollIntervalMs?: number;
  readonly lroMaxPolls?: number;
  readonly sleepImpl?: (ms: number) => Promise<void>;
}

/**
 * Hardened Google Cloud REST transport + Long-Running Operation poller.
 * Strictly validates that every outbound URL targets an allowlisted `https://*.googleapis.com` host.
 */
export class GcpRestTransport {
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly lroPollIntervalMs: number;
  private readonly lroMaxPolls: number;
  private readonly sleepImpl: (ms: number) => Promise<void>;

  constructor(private readonly options: GcpRestClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.lroPollIntervalMs = options.lroPollIntervalMs ?? 250;
    this.lroMaxPolls = options.lroMaxPolls ?? 40;
    this.sleepImpl = options.sleepImpl ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }

  private assertAllowedGcpUrl(url: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new GcpValidationError(`Malformed GCP API URL.`);
    }
    if (parsed.protocol !== 'https:' || !ALLOWED_GCP_API_HOSTS.has(parsed.hostname)) {
      throw new GcpValidationError(`Blocked disallowed outbound host '${parsed.hostname}'. Only allowlisted Google Cloud REST APIs are permitted.`);
    }
    return parsed;
  }

  async request(
    url: string,
    init: { method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; body?: Record<string, unknown> }
  ): Promise<GcpHttpResponse> {
    this.assertAllowedGcpUrl(url);
    const started = Date.now();
    const token = await this.options.tokenProvider();
    if (!token) {
      return {
        ok: false,
        status: 503,
        url,
        method: init.method,
        body: { error: 'PROVIDER_UNAVAILABLE: No authenticated GCP OAuth2 access token provider is configured.' },
        unavailable: true,
        durationMs: Date.now() - started
      };
    }

    const response = await this.fetchImpl(url, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(this.requestTimeoutMs)
    });

    const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      ok: response.ok,
      status: response.status,
      url,
      method: init.method,
      body: parsed,
      durationMs: Date.now() - started
    };
  }

  buildLroStatusUrl(
    service: 'cloudresourcemanager' | 'serviceusage' | 'iam' | 'sqladmin' | 'artifactregistry' | 'run',
    operationName: string,
    projectId?: string
  ): string {
    const trimmed = (operationName || '').trim();
    if (service === 'sqladmin') {
      const p = assertSafeGcpSegment(projectId || '', 'projectId');
      const opId = trimmed.includes('/operations/')
        ? trimmed.split('/operations/').pop() || ''
        : trimmed;
      const safeOp = assertSafeGcpSegment(opId, 'sqlOperationId');
      return `https://sqladmin.googleapis.com/v1/projects/${p}/operations/${safeOp}`;
    }

    if (!SAFE_LRO_NAME.test(trimmed)) {
      throw new GcpValidationError(`Invalid GCP Long-Running Operation name '${operationName}'.`);
    }

    switch (service) {
      case 'cloudresourcemanager':
        return `https://cloudresourcemanager.googleapis.com/v3/${trimmed}`;
      case 'serviceusage':
        return `https://serviceusage.googleapis.com/v1/${trimmed}`;
      case 'iam':
        return `https://iam.googleapis.com/v1/${trimmed}`;
      case 'artifactregistry':
        return `https://artifactregistry.googleapis.com/v1/${trimmed}`;
      case 'run':
        return `https://run.googleapis.com/v2/${trimmed}`;
    }
  }

  /**
   * Polls a standard Google Cloud LRO (`done: boolean`) or Cloud SQL Admin LRO (`status: PENDING|RUNNING|DONE`)
   * until terminal completion, failure, or poll budget exhaustion.
   */
  async pollLongRunningOperation(input: {
    service: 'cloudresourcemanager' | 'serviceusage' | 'iam' | 'sqladmin' | 'artifactregistry' | 'run';
    operationName: string;
    projectId?: string;
    initialBody?: Record<string, unknown>;
    maxPolls?: number;
    pollIntervalMs?: number;
  }): Promise<GcpLroPollResult> {
    const url = this.buildLroStatusUrl(input.service, input.operationName, input.projectId);
    const maxPolls = Math.max(1, input.maxPolls ?? this.lroMaxPolls);
    const pollIntervalMs = Math.max(0, input.pollIntervalMs ?? this.lroPollIntervalMs);

    const evaluateBody = (body: Record<string, unknown>, polls: number): GcpLroPollResult | null => {
      if (input.service === 'sqladmin') {
        const sqlStatus = String(body.status || '').toUpperCase();
        if (sqlStatus === 'DONE') {
          const sqlErrObj = body.error && typeof body.error === 'object'
            ? (body.error as { errors?: Array<{ code?: unknown; message?: unknown }>; message?: unknown })
            : null;
          const sqlErrors = Array.isArray(sqlErrObj?.errors) ? sqlErrObj.errors : [];
          if (sqlErrors.length > 0 || body.error) {
            const firstErr = sqlErrors[0];
            return {
              completed: true,
              timedOut: false,
              state: 'FAILED',
              operationName: input.operationName,
              endpointCalled: url,
              polls,
              errorCode: String(firstErr?.code || 'SQL_LRO_FAILED'),
              errorMessage: redactSensitiveOutput(
                String(firstErr?.message || sqlErrObj?.message || 'Cloud SQL operation failed.')
              )
            };
          }
          return {
            completed: true,
            timedOut: false,
            state: 'DONE',
            operationName: input.operationName,
            endpointCalled: url,
            polls,
            response: stripSensitiveGcpFields(body)
          };
        }
        return null;
      }

      if (body.done === true) {
        if (body.error) {
          const gcpErrObj = body.error && typeof body.error === 'object'
            ? (body.error as { status?: unknown; code?: unknown; message?: unknown })
            : null;
          return {
            completed: true,
            timedOut: false,
            state: 'FAILED',
            operationName: input.operationName,
            endpointCalled: url,
            polls,
            errorCode: String(gcpErrObj?.status || gcpErrObj?.code || 'GCP_LRO_FAILED'),
            errorMessage: redactSensitiveOutput(String(gcpErrObj?.message || 'GCP Long-Running Operation failed.'))
          };
        }
        return {
          completed: true,
          timedOut: false,
          state: 'DONE',
          operationName: input.operationName,
          endpointCalled: url,
          polls,
          response: stripSensitiveGcpFields(body.response ?? body)
        };
      }
      return null;
    };

    if (input.initialBody) {
      const immediate = evaluateBody(input.initialBody, 0);
      if (immediate) return immediate;
    }

    for (let attempt = 1; attempt <= maxPolls; attempt++) {
      if (attempt > 1 && pollIntervalMs > 0) {
        await this.sleepImpl(pollIntervalMs);
      }
      const resp = await this.request(url, { method: 'GET' });
      if (resp.unavailable) {
        return {
          completed: false,
          timedOut: false,
          state: 'FAILED',
          operationName: input.operationName,
          endpointCalled: url,
          polls: attempt,
          errorCode: 'PROVIDER_UNAVAILABLE',
          errorMessage: 'GCP credentials unavailable while polling Long-Running Operation.'
        };
      }
      if (!resp.ok) {
        const classified = classifyGcpHttpError(resp.status, resp.body);
        if (!classified.retryable || attempt === maxPolls) {
          return {
            completed: false,
            timedOut: false,
            state: 'FAILED',
            operationName: input.operationName,
            endpointCalled: url,
            polls: attempt,
            errorCode: classified.code,
            errorMessage: classified.message
          };
        }
        continue;
      }

      const terminal = evaluateBody(resp.body, attempt);
      if (terminal) {
        return terminal;
      }
    }

    return {
      completed: false,
      timedOut: true,
      state: 'RUNNING',
      operationName: input.operationName,
      endpointCalled: url,
      polls: maxPolls,
      errorCode: 'GCP_LRO_TIMEOUT',
      errorMessage: `Long-Running Operation '${input.operationName}' did not reach terminal state within ${maxPolls} polls.`
    };
  }
}

export interface CsIimeResourceAdapterInput {
  readonly projectId: string;
  readonly region: string;
  readonly resourceIdentifier: string;
  readonly expectedConfiguration: Record<string, unknown>;
  readonly idempotencyKey?: string;
  readonly dryRun?: boolean;
}

export interface CsIimeResourceMutationOutcome {
  readonly status: 'MUTATED' | 'ALREADY_EXISTS' | 'VERIFICATION_PENDING' | 'FAILED' | 'UNAVAILABLE' | 'AMBIGUOUS';
  readonly providerOperationId: string | null;
  readonly providerResourceId: string | null;
  readonly endpointCalled: string;
  readonly httpMethod: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  readonly httpStatus: number | null;
  readonly retryable: boolean;
  readonly errorCategory: CsIimeErrorCategory | null;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly lroPolled?: boolean;
  readonly lroState?: GcpLroPollResult['state'];
  readonly observedPayload?: Record<string, unknown> | null;
  readonly reversible: boolean;
}

export interface CsIimeResourceStateOutcome {
  readonly exists: boolean;
  readonly endpointCalled: string;
  readonly httpStatus: number | null;
  readonly providerResourceId: string | null;
  readonly state: Record<string, unknown> | null;
  readonly lifecycleState: string;
  readonly unavailable?: boolean;
  readonly errorCategory?: CsIimeErrorCategory | null;
  readonly errorMessage?: string;
}

export interface CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType;
  readonly adapterVersion: string;
  readonly endpointTemplate: string;
  readonly supportsLroPolling: boolean;
  readonly reversible: boolean;

  identify(input: CsIimeResourceAdapterInput): {
    canonicalId: string;
    projectId: string;
    region: string;
    resourceType: CsIimeResourceType;
  };
  discover(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome>;
  getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome>;
  create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome>;
  mutate(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome>;
  delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome>;
  verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport>;
  classifyError(status: number, body?: Record<string, unknown>): {
    category: CsIimeErrorCategory;
    retryable: boolean;
    code: string;
    message: string;
  };
  isRetryable(category: CsIimeErrorCategory, operation: 'create' | 'mutate' | 'delete' | 'read'): boolean;
  checkIdempotency(input: CsIimeResourceAdapterInput): Promise<{
    alreadyCompliant: boolean;
    exists: boolean;
    verification: CsIimeOperationVerificationReport | null;
  }>;
}

function defaultIsRetryable(category: CsIimeErrorCategory, operation: 'create' | 'mutate' | 'delete' | 'read'): boolean {
  if (category === 'rate_limited' || category === 'transient_server_error' || category === 'provider_unavailable') {
    return true;
  }
  if (category === 'precondition_failed' && operation === 'mutate') {
    return true;
  }
  // Never blindly retry timed-out create/mutate without reconciliation
  if (category === 'timeout') {
    return operation === 'read';
  }
  return false;
}

function makeVerificationReport(params: {
  verifier: string;
  resourceType: CsIimeResourceType;
  resourceIdentifier: string;
  providerResourceId: string | null;
  endpointCalled: string | null;
  status: CsIimeOperationVerificationReport['status'];
  checks: CsIimeOperationVerificationReport['checks'];
  drift?: CsIimeOperationDriftItem[];
  observedState: Record<string, unknown> | null;
}): CsIimeOperationVerificationReport {
  const verifiedAt = new Date().toISOString();
  const sanitizedState = params.observedState ? stripSensitiveGcpFields(params.observedState) : null;
  const observedConfigHash = sanitizedState ? sha256Hex(sanitizedState) : null;
  const verified = params.status === 'VERIFIED' && params.checks.every(c => c.passed) && (params.drift?.length ?? 0) === 0;
  return {
    status: verified ? 'VERIFIED' : params.status === 'VERIFIED' ? 'DRIFT_DETECTED' : params.status,
    verified,
    verifier: params.verifier,
    verifiedAt,
    resourceType: params.resourceType,
    resourceIdentifier: params.resourceIdentifier,
    providerResourceId: params.providerResourceId,
    endpointCalled: params.endpointCalled,
    checks: params.checks,
    drift: params.drift ?? [],
    observedState: sanitizedState,
    observedConfigHash,
    evidenceHash: sha256Hex({
      resourceType: params.resourceType,
      resourceIdentifier: params.resourceIdentifier,
      status: params.status,
      verified,
      checks: params.checks,
      drift: params.drift ?? [],
      observedConfigHash,
      verifiedAt
    })
  };
}

function handleTransportFailure(
  err: unknown,
  endpointCalled: string,
  httpMethod: CsIimeResourceMutationOutcome['httpMethod'],
  reversible: boolean
): CsIimeResourceMutationOutcome {
  if (err instanceof GcpValidationError) {
    return {
      status: 'FAILED',
      providerOperationId: null,
      providerResourceId: null,
      endpointCalled,
      httpMethod,
      httpStatus: 400,
      retryable: false,
      errorCategory: 'validation_error',
      errorCode: 'GCP_VALIDATION_ERROR',
      errorMessage: err.message,
      reversible
    };
  }
  const msg = redactSensitiveOutput(err instanceof Error ? err.message : 'Ambiguous GCP transport failure.');
  const isTimeout = /timeout|abort/i.test(msg);
  return {
    status: 'AMBIGUOUS',
    providerOperationId: null,
    providerResourceId: null,
    endpointCalled,
    httpMethod,
    httpStatus: null,
    retryable: false,
    errorCategory: isTimeout ? 'timeout' : 'transient_server_error',
    errorCode: isTimeout ? 'PROVIDER_TIMEOUT' : 'PROVIDER_AMBIGUOUS_OUTCOME',
    errorMessage: msg,
    reversible
  };
}

async function handleCommonHttpAndLro(params: {
  transport: GcpRestTransport;
  resp: GcpHttpResponse;
  lroService?: 'cloudresourcemanager' | 'serviceusage' | 'iam' | 'sqladmin' | 'artifactregistry' | 'run';
  projectId: string;
  resourceIdentifier: string;
  operationKind: 'create' | 'mutate' | 'delete';
  reversible: boolean;
}): Promise<CsIimeResourceMutationOutcome> {
  const { resp } = params;
  if (resp.unavailable) {
    return {
      status: 'UNAVAILABLE',
      providerOperationId: null,
      providerResourceId: null,
      endpointCalled: resp.url,
      httpMethod: resp.method as CsIimeResourceMutationOutcome['httpMethod'],
      httpStatus: 503,
      retryable: true,
      errorCategory: 'provider_unavailable',
      errorCode: 'PROVIDER_UNAVAILABLE',
      errorMessage: 'No authenticated GCP OAuth2 credentials are configured for live execution.',
      reversible: params.reversible
    };
  }

  if (resp.status === 409 && params.operationKind === 'create') {
    return {
      status: 'ALREADY_EXISTS',
      providerOperationId: `existing:${params.resourceIdentifier}`,
      providerResourceId: params.resourceIdentifier,
      endpointCalled: resp.url,
      httpMethod: resp.method as CsIimeResourceMutationOutcome['httpMethod'],
      httpStatus: 409,
      retryable: false,
      errorCategory: 'already_exists',
      reversible: params.reversible
    };
  }

  if (!resp.ok) {
    const classified = classifyGcpHttpError(resp.status, resp.body);
    return {
      status: 'FAILED',
      providerOperationId: null,
      providerResourceId: null,
      endpointCalled: resp.url,
      httpMethod: resp.method as CsIimeResourceMutationOutcome['httpMethod'],
      httpStatus: resp.status,
      retryable: defaultIsRetryable(classified.category, params.operationKind),
      errorCategory: classified.category,
      errorCode: classified.code,
      errorMessage: classified.message,
      reversible: params.reversible
    };
  }

  // Check if response is an LRO that must be polled to terminal state
  const opName = typeof resp.body?.name === 'string' ? resp.body.name : '';
  const isSqlLro = params.lroService === 'sqladmin' && Boolean(resp.body?.kind === 'sql#operation' || resp.body?.operationType || resp.body?.status === 'PENDING' || resp.body?.status === 'RUNNING');
  const isStandardLro = Boolean(
    params.lroService &&
    params.lroService !== 'sqladmin' &&
    opName &&
    (opName.includes('/operations/') || opName.startsWith('operations/') || typeof resp.body?.done === 'boolean')
  );

  if (params.lroService && (isSqlLro || isStandardLro) && opName) {
    const lro = await params.transport.pollLongRunningOperation({
      service: params.lroService,
      operationName: opName,
      projectId: params.projectId,
      initialBody: resp.body
    });
    if (lro.timedOut) {
      return {
        status: 'VERIFICATION_PENDING',
        providerOperationId: opName,
        providerResourceId: params.resourceIdentifier,
        endpointCalled: resp.url,
        httpMethod: resp.method as CsIimeResourceMutationOutcome['httpMethod'],
        httpStatus: resp.status,
        retryable: false,
        errorCategory: 'timeout',
        errorCode: lro.errorCode ?? 'GCP_LRO_TIMEOUT',
        errorMessage: lro.errorMessage,
        lroPolled: true,
        lroState: lro.state,
        reversible: params.reversible
      };
    }
    if (lro.state === 'FAILED') {
      return {
        status: 'FAILED',
        providerOperationId: opName,
        providerResourceId: null,
        endpointCalled: resp.url,
        httpMethod: resp.method as CsIimeResourceMutationOutcome['httpMethod'],
        httpStatus: resp.status,
        retryable: false,
        errorCategory: 'unknown_error',
        errorCode: lro.errorCode ?? 'GCP_LRO_FAILED',
        errorMessage: lro.errorMessage ?? 'GCP Long-Running Operation failed.',
        lroPolled: true,
        lroState: 'FAILED',
        reversible: params.reversible
      };
    }
    return {
      status: 'MUTATED',
      providerOperationId: opName,
      providerResourceId: params.resourceIdentifier,
      endpointCalled: resp.url,
      httpMethod: resp.method as CsIimeResourceMutationOutcome['httpMethod'],
      httpStatus: resp.status,
      retryable: false,
      errorCategory: null,
      lroPolled: true,
      lroState: 'DONE',
      observedPayload: lro.response ?? stripSensitiveGcpFields(resp.body),
      reversible: params.reversible
    };
  }

  return {
    status: 'MUTATED',
    providerOperationId: opName || String(resp.body?.id || `gcp:${params.resourceIdentifier}`),
    providerResourceId: params.resourceIdentifier,
    endpointCalled: resp.url,
    httpMethod: resp.method as CsIimeResourceMutationOutcome['httpMethod'],
    httpStatus: resp.status,
    retryable: false,
    errorCategory: null,
    lroPolled: false,
    observedPayload: stripSensitiveGcpFields(resp.body),
    reversible: params.reversible
  };
}

// =============================================================================
// 1. GCP PROJECT RESOURCE ADAPTER (Cloud Resource Manager API v3)
// =============================================================================

export class GcpProjectResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType = 'gcp_project';
  readonly adapterVersion = '2.0.0-crm-v3';
  readonly endpointTemplate = 'https://cloudresourcemanager.googleapis.com/v3/projects';
  readonly supportsLroPolling = true;
  readonly reversible = false; // Project creation is not safely auto-reversible

  constructor(private readonly transport: GcpRestTransport) {}

  identify(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.resourceIdentifier || input.projectId);
    return { canonicalId: `projects/${projectId}`, projectId, region: input.region || 'europe-west1', resourceType: this.resourceType };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const projectId = assertSafeProjectId(input.resourceIdentifier || input.projectId);
    const url = `https://cloudresourcemanager.googleapis.com/v3/projects/${encodeURIComponent(projectId)}`;
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return { exists: false, endpointCalled: url, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'GCP credentials unavailable.' };
    }
    if (resp.status === 404) {
      return { exists: false, endpointCalled: url, httpStatus: 404, providerResourceId: null, state: null, lifecycleState: 'MISSING' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { exists: false, endpointCalled: url, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
    }
    const clean = stripSensitiveGcpFields(resp.body);
    return {
      exists: true,
      endpointCalled: url,
      httpStatus: resp.status,
      providerResourceId: String(clean.name || `projects/${projectId}`),
      state: clean,
      lifecycleState: String(clean.state || 'UNKNOWN')
    };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    const url = 'https://cloudresourcemanager.googleapis.com/v3/projects';
    try {
      const projectId = assertSafeProjectId(input.resourceIdentifier || input.projectId);
      const displayName = String(input.expectedConfiguration.displayName || projectId).trim().slice(0, 30);
      const rawParent = input.expectedConfiguration.parent ?? input.expectedConfiguration.organizationOrFolder;
      const body: Record<string, unknown> = {
        projectId,
        displayName
      };
      if (typeof rawParent === 'string' && rawParent.trim()) {
        body.parent = assertSafeParentResource(rawParent);
      }
      if (input.expectedConfiguration.labels && typeof input.expectedConfiguration.labels === 'object') {
        body.labels = input.expectedConfiguration.labels;
      }
      const resp = await this.transport.request(url, { method: 'POST', body });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'cloudresourcemanager',
        projectId,
        resourceIdentifier: projectId,
        operationKind: 'create',
        reversible: this.reversible
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'POST', this.reversible);
    }
  }

  async mutate(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://cloudresourcemanager.googleapis.com/v3/projects';
    try {
      const projectId = assertSafeProjectId(input.resourceIdentifier || input.projectId);
      const updateFields: string[] = [];
      const body: Record<string, unknown> = {};
      if (typeof input.expectedConfiguration.displayName === 'string' && input.expectedConfiguration.displayName.trim()) {
        body.displayName = input.expectedConfiguration.displayName.trim().slice(0, 30);
        updateFields.push('displayName');
      }
      if (input.expectedConfiguration.labels && typeof input.expectedConfiguration.labels === 'object') {
        body.labels = input.expectedConfiguration.labels;
        updateFields.push('labels');
      }
      if (updateFields.length === 0) {
        throw new GcpValidationError('UPDATE_PROJECT requires displayName and/or labels.');
      }
      url = `https://cloudresourcemanager.googleapis.com/v3/projects/${encodeURIComponent(projectId)}?updateMask=${encodeURIComponent(updateFields.join(','))}`;
      const resp = await this.transport.request(url, { method: 'PATCH', body });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'cloudresourcemanager',
        projectId,
        resourceIdentifier: projectId,
        operationKind: 'mutate',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'PATCH', true);
    }
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://cloudresourcemanager.googleapis.com/v3/projects';
    try {
      const projectId = assertSafeProjectId(input.resourceIdentifier || input.projectId);
      url = `https://cloudresourcemanager.googleapis.com/v3/projects/${encodeURIComponent(projectId)}`;
      const resp = await this.transport.request(url, { method: 'DELETE' });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'cloudresourcemanager',
        projectId,
        resourceIdentifier: projectId,
        operationKind: 'delete',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'DELETE', false);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const projectId = input.resourceIdentifier || input.projectId;
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: projectId,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'provider_reachable', passed: false, detail: state.errorMessage || 'GCP unavailable' }],
        observedState: null
      });
    }
    if (!state.exists || !state.state) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: projectId,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'FAILED',
        checks: [{ check: 'project_exists', passed: false, detail: `GCP project '${projectId}' not found (HTTP ${state.httpStatus}).` }],
        observedState: null
      });
    }

    const drift: CsIimeOperationDriftItem[] = [];
    const checks: { check: string; passed: boolean; detail: string }[] = [];
    const observedProjectId = String(state.state.projectId || '');
    const projectName = String(state.state.name || '');
    const projectNumberMatch = /^projects\/([0-9]+)$/.exec(projectName);
    const active = String(state.state.state || '') === 'ACTIVE';

    checks.push(
      { check: 'project_id_matches', passed: observedProjectId === projectId, detail: `Observed projectId='${observedProjectId}'.` },
      { check: 'project_number_assigned', passed: Boolean(projectNumberMatch), detail: projectNumberMatch ? `Project number '${projectNumberMatch[1]}' assigned.` : `Missing numeric project resource name ('${projectName}').` },
      { check: 'project_lifecycle_active', passed: active, detail: `Observed lifecycle state='${state.lifecycleState}'.` }
    );

    if (typeof input.expectedConfiguration.displayName === 'string' && input.expectedConfiguration.displayName.trim()) {
      const expectedName = input.expectedConfiguration.displayName.trim();
      const actualName = String(state.state.displayName || '');
      const ok = actualName === expectedName;
      checks.push({ check: 'display_name_matches', passed: ok, detail: ok ? `displayName='${actualName}'.` : `Expected displayName='${expectedName}', observed '${actualName}'.` });
      if (!ok) drift.push({ field: 'displayName', expected: expectedName, observed: actualName, severity: 'low' });
    }

    const expectedParent = input.expectedConfiguration.parent ?? input.expectedConfiguration.organizationOrFolder;
    if (typeof expectedParent === 'string' && expectedParent.trim()) {
      const actualParent = String(state.state.parent || '');
      const ok = actualParent === expectedParent.trim();
      checks.push({ check: 'parent_hierarchy_matches', passed: ok, detail: ok ? `parent='${actualParent}'.` : `Expected parent='${expectedParent}', observed '${actualParent}'.` });
      if (!ok) drift.push({ field: 'parent', expected: expectedParent, observed: actualParent, severity: 'high' });
    }

    const expectedLabels = input.expectedConfiguration.labels as Record<string, string> | undefined;
    if (expectedLabels && typeof expectedLabels === 'object') {
      const actualLabels = (state.state.labels as Record<string, string> | undefined) ?? {};
      for (const [k, v] of Object.entries(expectedLabels)) {
        const ok = actualLabels[k] === v;
        checks.push({ check: `label_${k}`, passed: ok, detail: ok ? `Label ${k}=${v} verified.` : `Expected label ${k}=${v}, observed ${actualLabels[k] ?? 'undefined'}.` });
        if (!ok) drift.push({ field: `labels.${k}`, expected: v, observed: actualLabels[k] ?? null, severity: 'medium' });
      }
    }

    const status = drift.length > 0 ? 'DRIFT_DETECTED' : checks.every(c => c.passed) ? 'VERIFIED' : 'FAILED';
    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: projectId,
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status,
      checks,
      drift,
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const state = await this.getState(input);
    if (!state.exists) return { alreadyCompliant: false, exists: false, verification: null };
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: true, verification };
  }
}

// =============================================================================
// 2. CLOUD BILLING RESOURCE ADAPTER (Cloud Billing API v1)
// =============================================================================

export class GcpBillingResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType = 'cloud_billing_association';
  readonly adapterVersion = '2.0.0-cloudbilling-v1';
  readonly endpointTemplate = 'https://cloudbilling.googleapis.com/v1/projects/{projectId}/billingInfo';
  readonly supportsLroPolling = false;
  readonly reversible = true;

  constructor(private readonly transport: GcpRestTransport) {}

  identify(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.projectId);
    return { canonicalId: `projects/${projectId}/billingInfo`, projectId, region: input.region || 'global', resourceType: this.resourceType };
  }

  async checkBillingAccountEligibility(billingAccount: string): Promise<{
    eligible: boolean;
    billingAccountName: string;
    open: boolean;
    endpointCalled: string;
    detail: string;
  }> {
    const billingAccountName = normalizeBillingAccountName(billingAccount);
    const url = `https://cloudbilling.googleapis.com/v1/${billingAccountName}`;
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return { eligible: false, billingAccountName, open: false, endpointCalled: url, detail: 'GCP credentials unavailable for billing eligibility check.' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { eligible: false, billingAccountName, open: false, endpointCalled: url, detail: c.message };
    }
    const open = resp.body?.open === true;
    return {
      eligible: open,
      billingAccountName,
      open,
      endpointCalled: url,
      detail: open ? `Billing account '${billingAccountName}' is open and eligible.` : `Billing account '${billingAccountName}' is closed (open=false).`
    };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const url = `https://cloudbilling.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/billingInfo`;
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return { exists: false, endpointCalled: url, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'GCP credentials unavailable.' };
    }
    if (resp.status === 404) {
      return { exists: false, endpointCalled: url, httpStatus: 404, providerResourceId: null, state: null, lifecycleState: 'MISSING' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { exists: false, endpointCalled: url, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
    }
    const clean = stripSensitiveGcpFields(resp.body);
    return {
      exists: Boolean(clean.billingAccountName),
      endpointCalled: url,
      httpStatus: resp.status,
      providerResourceId: String(clean.name || `projects/${projectId}/billingInfo`),
      state: clean,
      lifecycleState: clean.billingEnabled ? 'BILLING_ENABLED' : 'BILLING_DISABLED'
    };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    return this.mutate(input);
  }

  async mutate(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://cloudbilling.googleapis.com/v1/projects/{projectId}/billingInfo';
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const billingAccountName = normalizeBillingAccountName(
        String(input.expectedConfiguration.billingAccountName || input.expectedConfiguration.billingAccountId || input.resourceIdentifier)
      );
      if (input.expectedConfiguration.verifyEligibility !== false) {
        const eligibility = await this.checkBillingAccountEligibility(billingAccountName);
        if (!eligibility.eligible) {
          return {
            status: eligibility.detail.includes('unavailable') ? 'UNAVAILABLE' : 'FAILED',
            providerOperationId: null,
            providerResourceId: null,
            endpointCalled: eligibility.endpointCalled,
            httpMethod: 'GET',
            httpStatus: eligibility.detail.includes('unavailable') ? 503 : 412,
            retryable: false,
            errorCategory: eligibility.detail.includes('unavailable') ? 'provider_unavailable' : 'precondition_failed',
            errorCode: 'BILLING_ACCOUNT_NOT_ELIGIBLE',
            errorMessage: eligibility.detail,
            reversible: true
          };
        }
      }

      url = `https://cloudbilling.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/billingInfo`;
      const resp = await this.transport.request(url, {
        method: 'PUT',
        body: { billingAccountName }
      });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: billingAccountName,
        operationKind: 'mutate',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'PUT', true);
    }
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://cloudbilling.googleapis.com/v1/projects/{projectId}/billingInfo';
    try {
      const projectId = assertSafeProjectId(input.projectId);
      url = `https://cloudbilling.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/billingInfo`;
      const resp = await this.transport.request(url, {
        method: 'PUT',
        body: { billingAccountName: '' }
      });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: `projects/${projectId}/billingInfo`,
        operationKind: 'delete',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'PUT', true);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const expectedAccount = normalizeBillingAccountName(
      String(input.expectedConfiguration.billingAccountName || input.expectedConfiguration.billingAccountId || input.resourceIdentifier)
    );
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: expectedAccount,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'billing_api_reachable', passed: false, detail: state.errorMessage || 'GCP Billing API unavailable.' }],
        observedState: null
      });
    }
    const observedAccount = String(state.state?.billingAccountName || '');
    const billingEnabled = state.state?.billingEnabled === true;
    const drift: CsIimeOperationDriftItem[] = [];
    const checks = [
      {
        check: 'billing_enabled',
        passed: billingEnabled,
        detail: billingEnabled ? 'Project billingEnabled=true verified.' : 'Project billingEnabled is NOT true.'
      },
      {
        check: 'billing_account_matches',
        passed: observedAccount === expectedAccount,
        detail: observedAccount === expectedAccount
          ? `Project linked to '${observedAccount}'.`
          : `Expected '${expectedAccount}', observed '${observedAccount || 'none'}'.`
      }
    ];
    if (observedAccount !== expectedAccount) {
      drift.push({ field: 'billingAccountName', expected: expectedAccount, observed: observedAccount || null, severity: 'critical' });
    }
    if (!billingEnabled) {
      drift.push({ field: 'billingEnabled', expected: true, observed: billingEnabled, severity: 'critical' });
    }
    const status = drift.length > 0 ? 'DRIFT_DETECTED' : 'VERIFIED';
    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: expectedAccount,
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status,
      checks,
      drift,
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: Boolean(verification.observedState?.billingAccountName), verification };
  }
}

// =============================================================================
// 3. SERVICE USAGE API RESOURCE ADAPTER (serviceusage.googleapis.com/v1)
// =============================================================================

export class GcpServiceUsageResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType = 'project_api_service';
  readonly adapterVersion = '2.0.0-serviceusage-v1';
  readonly endpointTemplate = 'https://serviceusage.googleapis.com/v1/projects/{projectId}/services:batchEnable';
  readonly supportsLroPolling = true;
  readonly reversible = false;

  constructor(private readonly transport: GcpRestTransport) {}

  private extractRequestedApis(input: CsIimeResourceAdapterInput): string[] {
    const raw = input.expectedConfiguration.serviceIds ?? input.expectedConfiguration.apis;
    const list = Array.isArray(raw)
      ? raw.map(v => assertSafeApiServiceName(String(v)))
      : [assertSafeApiServiceName(input.resourceIdentifier)];
    if (list.length === 0) {
      throw new GcpValidationError('At least one valid *.googleapis.com API service name is required.');
    }
    return [...new Set(list)];
  }

  identify(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.projectId);
    return { canonicalId: `projects/${projectId}/services`, projectId, region: 'global', resourceType: this.resourceType };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const baseUrl = `https://serviceusage.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/services?filter=state:ENABLED&pageSize=200`;
    const enabledServices: string[] = [];
    let pageToken: string | null = null;
    let lastUrl = baseUrl;
    let pages = 0;

    do {
      lastUrl = pageToken ? `${baseUrl}&pageToken=${encodeURIComponent(pageToken)}` : baseUrl;
      const resp = await this.transport.request(lastUrl, { method: 'GET' });
      if (resp.unavailable) {
        return { exists: false, endpointCalled: lastUrl, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'GCP Service Usage API unavailable.' };
      }
      if (!resp.ok) {
        const c = classifyGcpHttpError(resp.status, resp.body);
        return { exists: false, endpointCalled: lastUrl, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
      }
      const items = Array.isArray(resp.body?.services) ? resp.body.services : [];
      for (const item of items) {
        const name = String(item?.config?.name || (typeof item?.name === 'string' ? item.name.split('/').pop() : '') || '').toLowerCase();
        if (name && item?.state === 'ENABLED') {
          enabledServices.push(name);
        }
      }
      pageToken = typeof resp.body?.nextPageToken === 'string' && resp.body.nextPageToken ? resp.body.nextPageToken : null;
      pages++;
    } while (pageToken && pages < 10);

    return {
      exists: enabledServices.length > 0,
      endpointCalled: baseUrl,
      httpStatus: 200,
      providerResourceId: `projects/${projectId}/services`,
      state: { enabledServices: [...new Set(enabledServices)].sort() },
      lifecycleState: 'ENABLED'
    };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://serviceusage.googleapis.com/v1/projects/{projectId}/services:batchEnable';
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const serviceIds = this.extractRequestedApis(input);
      url = `https://serviceusage.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/services:batchEnable`;
      const resp = await this.transport.request(url, {
        method: 'POST',
        body: { serviceIds }
      });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'serviceusage',
        projectId,
        resourceIdentifier: serviceIds.join(','),
        operationKind: 'create',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'POST', false);
    }
  }

  mutate(input: CsIimeResourceAdapterInput) {
    return this.create(input);
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://serviceusage.googleapis.com/v1/projects/{projectId}/services/{service}:disable';
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const api = assertSafeApiServiceName(input.resourceIdentifier);
      url = `https://serviceusage.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(api)}:disable`;
      const resp = await this.transport.request(url, { method: 'POST', body: { disableDependentServices: false } });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'serviceusage',
        projectId,
        resourceIdentifier: api,
        operationKind: 'delete',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'POST', false);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const requestedApis = this.extractRequestedApis(input);
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: requestedApis.join(','),
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'serviceusage_reachable', passed: false, detail: state.errorMessage || 'Service Usage API unavailable.' }],
        observedState: null
      });
    }
    const enabled = new Set<string>(Array.isArray(state.state?.enabledServices) ? (state.state.enabledServices as string[]) : []);
    const checks: { check: string; passed: boolean; detail: string }[] = [];
    const drift: CsIimeOperationDriftItem[] = [];
    for (const api of requestedApis) {
      const ok = enabled.has(api);
      checks.push({
        check: `api_enabled:${api}`,
        passed: ok,
        detail: ok ? `API '${api}' is ENABLED.` : `Required API '${api}' is NOT enabled.`
      });
      if (!ok) {
        drift.push({ field: `services.${api}`, expected: 'ENABLED', observed: 'DISABLED', severity: 'high' });
      }
    }
    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: requestedApis.join(','),
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status: drift.length > 0 ? 'DRIFT_DETECTED' : 'VERIFIED',
      checks,
      drift,
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: verification.verified, verification };
  }
}

// =============================================================================
// 4. IAM SERVICE ACCOUNT & POLICY ADAPTERS (iam.googleapis.com/v1 & CRM v3)
// =============================================================================

export class GcpServiceAccountResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType = 'service_account';
  readonly adapterVersion = '2.0.0-iam-v1-sa';
  readonly endpointTemplate = 'https://iam.googleapis.com/v1/projects/{projectId}/serviceAccounts';
  readonly supportsLroPolling = false;
  readonly reversible = true;

  constructor(private readonly transport: GcpRestTransport) {}

  identify(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.projectId);
    const { email } = normalizeServiceAccountEmail(projectId, input.resourceIdentifier);
    return { canonicalId: `projects/${projectId}/serviceAccounts/${email}`, projectId, region: 'global', resourceType: this.resourceType };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const { email } = normalizeServiceAccountEmail(projectId, input.resourceIdentifier);
    const url = `https://iam.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/serviceAccounts/${encodeURIComponent(email)}`;
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return { exists: false, endpointCalled: url, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'GCP IAM API unavailable.' };
    }
    if (resp.status === 404) {
      return { exists: false, endpointCalled: url, httpStatus: 404, providerResourceId: null, state: null, lifecycleState: 'MISSING' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { exists: false, endpointCalled: url, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
    }
    const clean = stripSensitiveGcpFields(resp.body);
    return {
      exists: true,
      endpointCalled: url,
      httpStatus: resp.status,
      providerResourceId: String(clean.email || email),
      state: clean,
      lifecycleState: clean.disabled ? 'DISABLED' : 'ACTIVE'
    };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://iam.googleapis.com/v1/projects/{projectId}/serviceAccounts';
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const { accountId, email } = normalizeServiceAccountEmail(projectId, input.resourceIdentifier);
      url = `https://iam.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/serviceAccounts`;
      const body = {
        accountId,
        serviceAccount: {
          displayName: String(input.expectedConfiguration.displayName || accountId).trim().slice(0, 100),
          description: String(input.expectedConfiguration.description || `Managed by CS-IIME for ${projectId}`).trim().slice(0, 256)
        }
      };
      const resp = await this.transport.request(url, { method: 'POST', body });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: email,
        operationKind: 'create',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'POST', true);
    }
  }

  async mutate(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://iam.googleapis.com/v1/projects/{projectId}/serviceAccounts/{email}';
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const { email } = normalizeServiceAccountEmail(projectId, input.resourceIdentifier);
      url = `https://iam.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/serviceAccounts/${encodeURIComponent(email)}?updateMask=displayName,description`;
      const resp = await this.transport.request(url, {
        method: 'PATCH',
        body: {
          displayName: String(input.expectedConfiguration.displayName || ''),
          description: String(input.expectedConfiguration.description || '')
        }
      });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: email,
        operationKind: 'mutate',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'PATCH', true);
    }
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://iam.googleapis.com/v1/projects/{projectId}/serviceAccounts/{email}';
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const { email } = normalizeServiceAccountEmail(projectId, input.resourceIdentifier);
      url = `https://iam.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/serviceAccounts/${encodeURIComponent(email)}`;
      const resp = await this.transport.request(url, { method: 'DELETE' });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: email,
        operationKind: 'delete',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'DELETE', false);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const projectId = assertSafeProjectId(input.projectId);
    const { email } = normalizeServiceAccountEmail(projectId, input.resourceIdentifier);
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: email,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'iam_api_reachable', passed: false, detail: state.errorMessage || 'IAM API unavailable.' }],
        observedState: null
      });
    }
    if (!state.exists || !state.state) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: email,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'FAILED',
        checks: [{ check: 'service_account_exists', passed: false, detail: `Service account '${email}' not found.` }],
        observedState: null
      });
    }
    const disabled = state.state.disabled === true;
    const observedEmail = String(state.state.email || '').toLowerCase();
    const checks = [
      { check: 'service_account_exists', passed: true, detail: `Service account '${observedEmail}' verified.` },
      { check: 'service_account_email_matches', passed: observedEmail === email, detail: `Observed email='${observedEmail}'.` },
      { check: 'service_account_enabled', passed: !disabled, detail: disabled ? 'Service account is disabled.' : 'Service account is active.' }
    ];
    const drift: CsIimeOperationDriftItem[] = [];
    if (disabled) drift.push({ field: 'disabled', expected: false, observed: true, severity: 'high' });
    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: email,
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status: drift.length > 0 ? 'DRIFT_DETECTED' : checks.every(c => c.passed) ? 'VERIFIED' : 'FAILED',
      checks,
      drift,
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const state = await this.getState(input);
    if (!state.exists) return { alreadyCompliant: false, exists: false, verification: null };
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: true, verification };
  }
}

export interface GcpIamBindingSpec {
  readonly role: string;
  readonly member: string;
  readonly condition?: {
    readonly title: string;
    readonly description?: string;
    readonly expression: string;
  };
}

export class GcpIamPolicyResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType = 'iam_binding';
  readonly adapterVersion = '2.0.0-crm-v3-iam';
  readonly endpointTemplate = 'https://cloudresourcemanager.googleapis.com/v3/projects/{projectId}:setIamPolicy';
  readonly supportsLroPolling = false;
  readonly reversible = true;

  constructor(private readonly transport: GcpRestTransport) {}

  private extractBindings(input: CsIimeResourceAdapterInput): GcpIamBindingSpec[] {
    const rawList = Array.isArray(input.expectedConfiguration.bindings)
      ? input.expectedConfiguration.bindings
      : [input.expectedConfiguration];

    const bindings: GcpIamBindingSpec[] = [];
    for (const raw of rawList) {
      const obj = raw as Record<string, unknown>;
      const role = String(obj.role || '').trim();
      const member = String(obj.member || obj.principal || '').trim();
      if (!role || !member) {
        throw new GcpValidationError('IAM binding requires non-empty role and member/principal.');
      }
      if (FORBIDDEN_BROAD_IAM_ROLES.some(r => r.toLowerCase() === role.toLowerCase())) {
        throw new GcpValidationError(`Broad IAM role '${role}' is strictly prohibited by least-privilege policy.`);
      }
      if (!/^(?:serviceAccount|user|group|principal|principalSet):[^\s]+$/.test(member)) {
        throw new GcpValidationError(`Invalid IAM member principal '${member}'. Must include explicit prefix (e.g. serviceAccount:...).`);
      }
      bindings.push({
        role,
        member,
        ...(obj.condition && typeof obj.condition === 'object'
          ? { condition: obj.condition as NonNullable<GcpIamBindingSpec['condition']> }
          : {})
      });
    }
    return bindings;
  }

  private getPolicyEndpoints(input: CsIimeResourceAdapterInput): { getUrl: string; setUrl: string; scope: string } {
    const projectId = assertSafeProjectId(input.projectId);
    const targetSa = typeof input.expectedConfiguration.targetServiceAccount === 'string'
      ? input.expectedConfiguration.targetServiceAccount.trim()
      : '';
    if (targetSa) {
      const { email } = normalizeServiceAccountEmail(projectId, targetSa);
      const base = `https://iam.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/serviceAccounts/${encodeURIComponent(email)}`;
      return { getUrl: `${base}:getIamPolicy`, setUrl: `${base}:setIamPolicy`, scope: `serviceAccount:${email}` };
    }
    const base = `https://cloudresourcemanager.googleapis.com/v3/projects/${encodeURIComponent(projectId)}`;
    return { getUrl: `${base}:getIamPolicy`, setUrl: `${base}:setIamPolicy`, scope: `projects/${projectId}` };
  }

  identify(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.projectId);
    return { canonicalId: `projects/${projectId}/iamPolicy/${input.resourceIdentifier}`, projectId, region: 'global', resourceType: this.resourceType };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const { getUrl, scope } = this.getPolicyEndpoints(input);
    const resp = await this.transport.request(getUrl, {
      method: 'POST',
      body: { options: { requestedPolicyVersion: 3 } }
    });
    if (resp.unavailable) {
      return { exists: false, endpointCalled: getUrl, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'GCP IAM Policy API unavailable.' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { exists: false, endpointCalled: getUrl, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
    }
    const clean = stripSensitiveGcpFields(resp.body);
    return {
      exists: true,
      endpointCalled: getUrl,
      httpStatus: resp.status,
      providerResourceId: scope,
      state: clean,
      lifecycleState: 'ACTIVE'
    };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    return this.mutate(input);
  }

  /**
   * Safe Read-Modify-Write IAM Policy Update using Policy Version 3 + ETag concurrency guard.
   */
  async mutate(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let setUrl = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const desiredBindings = this.extractBindings(input);
      const endpoints = this.getPolicyEndpoints(input);
      setUrl = endpoints.setUrl;

      const currentState = await this.getState(input);
      if (currentState.unavailable) {
        return {
          status: 'UNAVAILABLE',
          providerOperationId: null,
          providerResourceId: null,
          endpointCalled: endpoints.getUrl,
          httpMethod: 'POST',
          httpStatus: 503,
          retryable: true,
          errorCategory: 'provider_unavailable',
          errorCode: 'PROVIDER_UNAVAILABLE',
          errorMessage: 'GCP credentials unavailable during :getIamPolicy.',
          reversible: true
        };
      }
      if (!currentState.exists || !currentState.state) {
        return {
          status: 'FAILED',
          providerOperationId: null,
          providerResourceId: null,
          endpointCalled: endpoints.getUrl,
          httpMethod: 'POST',
          httpStatus: currentState.httpStatus,
          retryable: false,
          errorCategory: currentState.errorCategory ?? 'auth_denied',
          errorCode: 'GET_IAM_POLICY_FAILED',
          errorMessage: currentState.errorMessage ?? 'Failed to read existing IAM policy before update.',
          reversible: true
        };
      }

      const existingPolicy = currentState.state;
      const existingBindings: Array<{ role: string; members: string[]; condition?: Record<string, unknown> }> = Array.isArray(existingPolicy.bindings)
        ? structuredClone(existingPolicy.bindings as Array<{ role: string; members: string[]; condition?: Record<string, unknown> }>)
        : [];

      for (const spec of desiredBindings) {
        const condKey = spec.condition ? JSON.stringify(spec.condition) : '';
        const match = existingBindings.find(
          b => b.role === spec.role && (b.condition ? JSON.stringify(b.condition) : '') === condKey
        );
        if (match) {
          if (!match.members.includes(spec.member)) {
            match.members.push(spec.member);
          }
        } else {
          existingBindings.push({
            role: spec.role,
            members: [spec.member],
            ...(spec.condition ? { condition: spec.condition } : {})
          });
        }
      }

      const nextPolicy: Record<string, unknown> = {
        version: 3,
        bindings: existingBindings,
        ...(existingPolicy.etag ? { etag: existingPolicy.etag } : {})
      };

      const resp = await this.transport.request(endpoints.setUrl, {
        method: 'POST',
        body: {
          policy: nextPolicy,
          updateMask: 'bindings,etag,version'
        }
      });

      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'mutate',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, setUrl, 'POST', true);
    }
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let setUrl = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const targetBindings = this.extractBindings(input);
      const endpoints = this.getPolicyEndpoints(input);
      setUrl = endpoints.setUrl;
      const currentState = await this.getState(input);
      if (currentState.unavailable || !currentState.state) {
        return {
          status: currentState.unavailable ? 'UNAVAILABLE' : 'FAILED',
          providerOperationId: null,
          providerResourceId: null,
          endpointCalled: endpoints.getUrl,
          httpMethod: 'POST',
          httpStatus: currentState.httpStatus,
          retryable: Boolean(currentState.unavailable),
          errorCategory: currentState.errorCategory ?? 'provider_unavailable',
          errorCode: 'GET_IAM_POLICY_FAILED',
          errorMessage: currentState.errorMessage ?? 'Unable to fetch IAM policy for binding removal.',
          reversible: true
        };
      }
      const existingBindings: Array<{ role: string; members: string[]; condition?: Record<string, unknown> }> = Array.isArray(currentState.state.bindings)
        ? structuredClone(currentState.state.bindings as Array<{ role: string; members: string[]; condition?: Record<string, unknown> }>)
        : [];
      const filtered = existingBindings
        .map(b => {
          const toRemove = targetBindings.filter(t => t.role === b.role).map(t => t.member);
          return { ...b, members: b.members.filter(m => !toRemove.includes(m)) };
        })
        .filter(b => b.members.length > 0);

      const resp = await this.transport.request(endpoints.setUrl, {
        method: 'POST',
        body: {
          policy: {
            version: 3,
            bindings: filtered,
            ...(currentState.state.etag ? { etag: currentState.state.etag } : {})
          },
          updateMask: 'bindings,etag,version'
        }
      });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'delete',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, setUrl, 'POST', true);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const desiredBindings = this.extractBindings(input);
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'iam_policy_reachable', passed: false, detail: state.errorMessage || 'IAM policy API unavailable.' }],
        observedState: null
      });
    }
    if (!state.exists || !state.state) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'FAILED',
        checks: [{ check: 'iam_policy_readable', passed: false, detail: state.errorMessage || 'Unable to read IAM policy.' }],
        observedState: null
      });
    }
    const observedBindings = Array.isArray(state.state.bindings)
      ? (state.state.bindings as Array<{ role?: string; members?: string[]; condition?: { expression?: string } }>)
      : [];

    const checks: { check: string; passed: boolean; detail: string }[] = [];
    const drift: CsIimeOperationDriftItem[] = [];

    for (const spec of desiredBindings) {
      const found = observedBindings.some(b => {
        if (b.role !== spec.role) return false;
        if (!Array.isArray(b.members) || !b.members.includes(spec.member)) return false;
        if (spec.condition && b.condition?.expression !== spec.condition.expression) return false;
        return true;
      });
      checks.push({
        check: `iam_binding:${spec.role}:${spec.member}`,
        passed: found,
        detail: found
          ? `Verified effective IAM binding ${spec.member} -> ${spec.role}.`
          : `Missing expected IAM binding ${spec.member} -> ${spec.role}.`
      });
      if (!found) {
        drift.push({ field: `bindings[${spec.role}]`, expected: spec.member, observed: 'missing', severity: 'critical' });
      }
    }

    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: input.resourceIdentifier,
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status: drift.length > 0 ? 'DRIFT_DETECTED' : 'VERIFIED',
      checks,
      drift,
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: verification.verified, verification };
  }
}

// =============================================================================
// 5. CLOUD SQL INSTANCE, DATABASE & USER ADAPTERS (sqladmin.googleapis.com/v1)
// =============================================================================

export class GcpCloudSqlInstanceResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType = 'cloud_sql_instance';
  readonly adapterVersion = '2.0.0-sqladmin-v1-instance';
  readonly endpointTemplate = 'https://sqladmin.googleapis.com/v1/projects/{projectId}/instances';
  readonly supportsLroPolling = true;
  readonly reversible = false;

  constructor(private readonly transport: GcpRestTransport) {}

  identify(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.projectId);
    const instanceName = assertSafeSqlIdentifier(input.resourceIdentifier, 'instance');
    return { canonicalId: `projects/${projectId}/instances/${instanceName}`, projectId, region: input.region || 'europe-west1', resourceType: this.resourceType };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const instanceName = assertSafeSqlIdentifier(input.resourceIdentifier, 'instance');
    const url = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(instanceName)}`;
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return { exists: false, endpointCalled: url, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'Cloud SQL Admin API unavailable.' };
    }
    if (resp.status === 404) {
      return { exists: false, endpointCalled: url, httpStatus: 404, providerResourceId: null, state: null, lifecycleState: 'MISSING' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { exists: false, endpointCalled: url, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
    }
    const clean = stripSensitiveGcpFields(resp.body);
    return {
      exists: true,
      endpointCalled: url,
      httpStatus: resp.status,
      providerResourceId: String(clean.connectionName || `${projectId}:${input.region}:${instanceName}`),
      state: clean,
      lifecycleState: String(clean.state || 'UNKNOWN')
    };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://sqladmin.googleapis.com/v1/projects/{projectId}/instances';
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const instanceName = assertSafeSqlIdentifier(input.resourceIdentifier, 'instance');
      const cfg = input.expectedConfiguration;
      const databaseVersion = String(cfg.databaseVersion || 'POSTGRES_17');
      const region = String(cfg.region || input.region || 'europe-west1');
      const tier = String((cfg.settings as Record<string, unknown> | undefined)?.tier || cfg.tier || 'db-custom-2-7680');
      const settings = {
        tier,
        availabilityType: String((cfg.settings as Record<string, unknown> | undefined)?.availabilityType || cfg.availabilityType || 'ZONAL'),
        backupConfiguration: (cfg.settings as Record<string, unknown> | undefined)?.backupConfiguration ?? {
          enabled: true,
          pointInTimeRecoveryEnabled: true
        },
        ipConfiguration: (cfg.settings as Record<string, unknown> | undefined)?.ipConfiguration ?? {
          requireSsl: true
        },
        ...(cfg.settings && typeof cfg.settings === 'object' ? cfg.settings : {})
      };
      url = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances`;
      const resp = await this.transport.request(url, {
        method: 'POST',
        body: {
          name: instanceName,
          databaseVersion,
          region,
          settings
        }
      });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'sqladmin',
        projectId,
        resourceIdentifier: instanceName,
        operationKind: 'create',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'POST', false);
    }
  }

  async mutate(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://sqladmin.googleapis.com/v1/projects/{projectId}/instances/{instance}';
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const instanceName = assertSafeSqlIdentifier(input.resourceIdentifier, 'instance');
      url = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(instanceName)}`;
      const body = input.expectedConfiguration.settings
        ? { settings: input.expectedConfiguration.settings }
        : { settings: input.expectedConfiguration };
      const resp = await this.transport.request(url, { method: 'PATCH', body });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'sqladmin',
        projectId,
        resourceIdentifier: instanceName,
        operationKind: 'mutate',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'PATCH', true);
    }
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://sqladmin.googleapis.com/v1/projects/{projectId}/instances/{instance}';
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const instanceName = assertSafeSqlIdentifier(input.resourceIdentifier, 'instance');
      url = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(instanceName)}`;
      const resp = await this.transport.request(url, { method: 'DELETE' });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'sqladmin',
        projectId,
        resourceIdentifier: instanceName,
        operationKind: 'delete',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'DELETE', false);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'sqladmin_reachable', passed: false, detail: state.errorMessage || 'Cloud SQL Admin API unavailable.' }],
        observedState: null
      });
    }
    if (!state.exists || !state.state) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'FAILED',
        checks: [{ check: 'instance_exists', passed: false, detail: `Cloud SQL instance '${input.resourceIdentifier}' not found.` }],
        observedState: null
      });
    }

    const drift: CsIimeOperationDriftItem[] = [];
    const checks: { check: string; passed: boolean; detail: string }[] = [];
    const runnable = state.lifecycleState === 'RUNNABLE';
    checks.push({
      check: 'instance_state_runnable',
      passed: runnable,
      detail: runnable ? 'Cloud SQL instance state is RUNNABLE.' : `Observed state='${state.lifecycleState}' (expected RUNNABLE).`
    });
    if (!runnable && state.lifecycleState === 'PENDING_CREATE') {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: state.providerResourceId,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks,
        observedState: state.state
      });
    }
    if (!runnable) {
      drift.push({ field: 'state', expected: 'RUNNABLE', observed: state.lifecycleState, severity: 'critical' });
    }

    const expectedVersion = input.expectedConfiguration.databaseVersion;
    if (typeof expectedVersion === 'string' && expectedVersion) {
      const actualVersion = String(state.state.databaseVersion || '');
      const ok = actualVersion === expectedVersion;
      checks.push({ check: 'database_version_matches', passed: ok, detail: `Observed databaseVersion='${actualVersion}'.` });
      if (!ok) drift.push({ field: 'databaseVersion', expected: expectedVersion, observed: actualVersion, severity: 'high' });
    }

    const expectedRegion = String(input.expectedConfiguration.region || input.region || '');
    if (expectedRegion) {
      const actualRegion = String(state.state.region || '');
      const ok = actualRegion === expectedRegion;
      checks.push({ check: 'region_matches', passed: ok, detail: `Observed region='${actualRegion}'.` });
      if (!ok) drift.push({ field: 'region', expected: expectedRegion, observed: actualRegion, severity: 'high' });
    }

    const expectedTier = (input.expectedConfiguration.settings as Record<string, unknown> | undefined)?.tier ?? input.expectedConfiguration.tier;
    if (typeof expectedTier === 'string' && expectedTier) {
      const actualTier = String((state.state.settings as Record<string, unknown> | undefined)?.tier || '');
      const ok = actualTier === expectedTier;
      checks.push({ check: 'tier_matches', passed: ok, detail: `Observed tier='${actualTier}'.` });
      if (!ok) drift.push({ field: 'settings.tier', expected: expectedTier, observed: actualTier, severity: 'medium' });
    }

    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: input.resourceIdentifier,
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status: drift.length > 0 ? 'DRIFT_DETECTED' : checks.every(c => c.passed) ? 'VERIFIED' : 'FAILED',
      checks,
      drift,
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const state = await this.getState(input);
    if (!state.exists) return { alreadyCompliant: false, exists: false, verification: null };
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: true, verification };
  }
}

export class GcpCloudSqlDatabaseResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType = 'postgresql_database';
  readonly adapterVersion = '2.0.0-sqladmin-v1-database';
  readonly endpointTemplate = 'https://sqladmin.googleapis.com/v1/projects/{projectId}/instances/{instance}/databases';
  readonly supportsLroPolling = true;
  readonly reversible = false;

  constructor(private readonly transport: GcpRestTransport) {}

  private resolveTarget(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.projectId);
    const instanceName = assertSafeSqlIdentifier(String(input.expectedConfiguration.instanceName || ''), 'instanceName');
    const databaseName = assertSafeSqlIdentifier(String(input.expectedConfiguration.databaseName || input.resourceIdentifier), 'databaseName');
    return { projectId, instanceName, databaseName };
  }

  identify(input: CsIimeResourceAdapterInput) {
    const { projectId, instanceName, databaseName } = this.resolveTarget(input);
    return { canonicalId: `projects/${projectId}/instances/${instanceName}/databases/${databaseName}`, projectId, region: input.region || 'europe-west1', resourceType: this.resourceType };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const { projectId, instanceName, databaseName } = this.resolveTarget(input);
    const url = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(instanceName)}/databases/${encodeURIComponent(databaseName)}`;
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return { exists: false, endpointCalled: url, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'Cloud SQL Database API unavailable.' };
    }
    if (resp.status === 404) {
      return { exists: false, endpointCalled: url, httpStatus: 404, providerResourceId: null, state: null, lifecycleState: 'MISSING' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { exists: false, endpointCalled: url, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
    }
    const clean = stripSensitiveGcpFields(resp.body);
    return {
      exists: true,
      endpointCalled: url,
      httpStatus: resp.status,
      providerResourceId: `${instanceName}/${databaseName}`,
      state: clean,
      lifecycleState: 'ACTIVE'
    };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const { projectId, instanceName, databaseName } = this.resolveTarget(input);
      url = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(instanceName)}/databases`;
      const resp = await this.transport.request(url, {
        method: 'POST',
        body: {
          name: databaseName,
          charset: String(input.expectedConfiguration.charset || 'UTF8'),
          collation: String(input.expectedConfiguration.collation || 'en_US.UTF8')
        }
      });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'sqladmin',
        projectId,
        resourceIdentifier: `${instanceName}/${databaseName}`,
        operationKind: 'create',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'POST', false);
    }
  }

  mutate(input: CsIimeResourceAdapterInput) {
    return this.create(input);
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const { projectId, instanceName, databaseName } = this.resolveTarget(input);
      url = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(instanceName)}/databases/${encodeURIComponent(databaseName)}`;
      const resp = await this.transport.request(url, { method: 'DELETE' });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'sqladmin',
        projectId,
        resourceIdentifier: `${instanceName}/${databaseName}`,
        operationKind: 'delete',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'DELETE', false);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const { instanceName, databaseName } = this.resolveTarget(input);
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: `${instanceName}/${databaseName}`,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'sql_database_api_reachable', passed: false, detail: state.errorMessage || 'Unavailable.' }],
        observedState: null
      });
    }
    const exists = state.exists && String(state.state?.name || '') === databaseName;
    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: `${instanceName}/${databaseName}`,
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status: exists ? 'VERIFIED' : 'FAILED',
      checks: [
        {
          check: 'cloud_sql_database_exists',
          passed: exists,
          detail: exists
            ? `Database '${databaseName}' verified on instance '${instanceName}'.`
            : `Database '${databaseName}' not found on instance '${instanceName}'.`
        }
      ],
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: verification.verified, verification };
  }
}

export class GcpCloudSqlUserResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType = 'cloud_sql_user';
  readonly adapterVersion = '2.0.0-sqladmin-v1-user';
  readonly endpointTemplate = 'https://sqladmin.googleapis.com/v1/projects/{projectId}/instances/{instance}/users';
  readonly supportsLroPolling = true;
  readonly reversible = true;

  constructor(private readonly transport: GcpRestTransport) {}

  private resolveTarget(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.projectId);
    const instanceName = assertSafeSqlIdentifier(String(input.expectedConfiguration.instanceName || ''), 'instanceName');
    const rawUser = String(input.expectedConfiguration.userName || input.resourceIdentifier).trim();
    if (!/^[a-zA-Z0-9._@-]{1,128}$/.test(rawUser)) {
      throw new GcpValidationError(`Invalid Cloud SQL userName '${rawUser}'.`);
    }
    return { projectId, instanceName, userName: rawUser };
  }

  identify(input: CsIimeResourceAdapterInput) {
    const { projectId, instanceName, userName } = this.resolveTarget(input);
    return { canonicalId: `projects/${projectId}/instances/${instanceName}/users/${userName}`, projectId, region: input.region || 'europe-west1', resourceType: this.resourceType };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const { projectId, instanceName, userName } = this.resolveTarget(input);
    const url = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(instanceName)}/users`;
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return { exists: false, endpointCalled: url, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'Cloud SQL Users API unavailable.' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { exists: false, endpointCalled: url, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
    }
    const items = Array.isArray(resp.body?.items) ? (resp.body.items as Record<string, unknown>[]) : [];
    const found = items.find(u => String(u.name || '') === userName);
    if (!found) {
      return { exists: false, endpointCalled: url, httpStatus: 200, providerResourceId: null, state: null, lifecycleState: 'MISSING' };
    }
    return {
      exists: true,
      endpointCalled: url,
      httpStatus: 200,
      providerResourceId: `${instanceName}/${userName}`,
      state: stripSensitiveGcpFields(found),
      lifecycleState: 'ACTIVE'
    };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const { projectId, instanceName, userName } = this.resolveTarget(input);
      const userType = String(input.expectedConfiguration.type || 'CLOUD_IAM_SERVICE_ACCOUNT');
      const body: Record<string, unknown> = {
        name: userName,
        type: userType
      };
      if (userType === 'BUILT_IN') {
        const pwd = typeof input.expectedConfiguration.password === 'string' ? input.expectedConfiguration.password : '';
        if (!pwd) {
          throw new GcpValidationError('BUILT_IN Cloud SQL user requires password (never persisted in ledger).');
        }
        body.password = pwd;
      }
      url = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(instanceName)}/users`;
      const resp = await this.transport.request(url, { method: 'POST', body });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'sqladmin',
        projectId,
        resourceIdentifier: `${instanceName}/${userName}`,
        operationKind: 'create',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'POST', true);
    }
  }

  mutate(input: CsIimeResourceAdapterInput) {
    return this.create(input);
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const { projectId, instanceName, userName } = this.resolveTarget(input);
      url = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(instanceName)}/users?name=${encodeURIComponent(userName)}`;
      const resp = await this.transport.request(url, { method: 'DELETE' });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'sqladmin',
        projectId,
        resourceIdentifier: `${instanceName}/${userName}`,
        operationKind: 'delete',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'DELETE', false);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const { instanceName, userName } = this.resolveTarget(input);
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: `${instanceName}/${userName}`,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'sql_users_api_reachable', passed: false, detail: state.errorMessage || 'Unavailable.' }],
        observedState: null
      });
    }
    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: `${instanceName}/${userName}`,
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status: state.exists ? 'VERIFIED' : 'FAILED',
      checks: [
        {
          check: 'cloud_sql_user_exists',
          passed: state.exists,
          detail: state.exists ? `Cloud SQL user '${userName}' verified on '${instanceName}'.` : `Cloud SQL user '${userName}' not found on '${instanceName}'.`
        }
      ],
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: verification.verified, verification };
  }
}

// =============================================================================
// 6. INFRASTRUCTURE BOOTSTRAP RESOURCE ADAPTERS
//    (Artifact Registry, Cloud Storage, Secret Manager metadata, Cloud Run v2, WIF, Pub/Sub)
// =============================================================================

export class GcpArtifactRegistryResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType = 'artifact_registry_repository';
  readonly adapterVersion = '2.0.0-artifactregistry-v1';
  readonly endpointTemplate = 'https://artifactregistry.googleapis.com/v1/projects/{projectId}/locations/{region}/repositories?repositoryId={repoId}';
  readonly supportsLroPolling = true;
  readonly reversible = true;

  constructor(private readonly transport: GcpRestTransport) {}

  identify(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.projectId);
    const region = assertSafeGcpSegment(input.region || 'europe-west1', 'region');
    const repoId = assertSafeGcpSegment(input.resourceIdentifier, 'repositoryId');
    return { canonicalId: `projects/${projectId}/locations/${region}/repositories/${repoId}`, projectId, region: input.region || 'europe-west1', resourceType: this.resourceType };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const region = assertSafeGcpSegment(input.region || 'europe-west1', 'region');
    const repoId = assertSafeGcpSegment(input.resourceIdentifier, 'repositoryId');
    const url = `https://artifactregistry.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/${region}/repositories/${repoId}`;
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return { exists: false, endpointCalled: url, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'Artifact Registry API unavailable.' };
    }
    if (resp.status === 404) {
      return { exists: false, endpointCalled: url, httpStatus: 404, providerResourceId: null, state: null, lifecycleState: 'MISSING' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { exists: false, endpointCalled: url, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
    }
    const clean = stripSensitiveGcpFields(resp.body);
    return {
      exists: true,
      endpointCalled: url,
      httpStatus: resp.status,
      providerResourceId: String(clean.name || `projects/${projectId}/locations/${region}/repositories/${repoId}`),
      state: clean,
      lifecycleState: 'ACTIVE'
    };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const region = assertSafeGcpSegment(input.region || 'europe-west1', 'region');
      const repoId = assertSafeGcpSegment(input.resourceIdentifier, 'repositoryId');
      url = `https://artifactregistry.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/${region}/repositories?repositoryId=${repoId}`;
      const body = {
        format: String(input.expectedConfiguration.format || 'DOCKER').toUpperCase(),
        description: String(input.expectedConfiguration.description || `CS-IIME managed repository ${input.resourceIdentifier}`),
        ...(input.expectedConfiguration.labels ? { labels: input.expectedConfiguration.labels } : {})
      };
      const resp = await this.transport.request(url, { method: 'POST', body });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'artifactregistry',
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'create',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'POST', true);
    }
  }

  async mutate(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const region = assertSafeGcpSegment(input.region || 'europe-west1', 'region');
      const repoId = assertSafeGcpSegment(input.resourceIdentifier, 'repositoryId');
      url = `https://artifactregistry.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/${region}/repositories/${repoId}?updateMask=description,labels`;
      const resp = await this.transport.request(url, {
        method: 'PATCH',
        body: {
          description: input.expectedConfiguration.description,
          labels: input.expectedConfiguration.labels
        }
      });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'mutate',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'PATCH', true);
    }
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const region = assertSafeGcpSegment(input.region || 'europe-west1', 'region');
      const repoId = assertSafeGcpSegment(input.resourceIdentifier, 'repositoryId');
      url = `https://artifactregistry.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/${region}/repositories/${repoId}`;
      const resp = await this.transport.request(url, { method: 'DELETE' });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'artifactregistry',
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'delete',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'DELETE', false);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'artifact_registry_reachable', passed: false, detail: state.errorMessage || 'Unavailable.' }],
        observedState: null
      });
    }
    if (!state.exists || !state.state) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'FAILED',
        checks: [{ check: 'repository_exists', passed: false, detail: `Artifact Registry repository '${input.resourceIdentifier}' not found.` }],
        observedState: null
      });
    }
    const expectedFormat = String(input.expectedConfiguration.format || 'DOCKER').toUpperCase();
    const actualFormat = String(state.state.format || '').toUpperCase();
    const drift: CsIimeOperationDriftItem[] = [];
    const checks = [
      { check: 'repository_exists', passed: true, detail: `Repository '${input.resourceIdentifier}' exists in '${input.region}'.` },
      { check: 'repository_format_matches', passed: actualFormat === expectedFormat, detail: `Observed format='${actualFormat}'.` }
    ];
    if (actualFormat !== expectedFormat) {
      drift.push({ field: 'format', expected: expectedFormat, observed: actualFormat, severity: 'high' });
    }
    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: input.resourceIdentifier,
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status: drift.length > 0 ? 'DRIFT_DETECTED' : 'VERIFIED',
      checks,
      drift,
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: verification.verified, verification };
  }
}

export class GcpStorageBucketResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType = 'storage_bucket';
  readonly adapterVersion = '2.0.0-gcs-v1';
  readonly endpointTemplate = 'https://storage.googleapis.com/storage/v1/b?project={projectId}';
  readonly supportsLroPolling = false;
  readonly reversible = true;

  constructor(private readonly transport: GcpRestTransport) {}

  identify(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.projectId);
    const bucket = assertSafeGcpSegment(input.resourceIdentifier, 'bucketName');
    return { canonicalId: `gs://${bucket}`, projectId, region: input.region || 'europe-west1', resourceType: this.resourceType };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const bucket = assertSafeGcpSegment(input.resourceIdentifier, 'bucketName');
    const url = `https://storage.googleapis.com/storage/v1/b/${bucket}`;
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return { exists: false, endpointCalled: url, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'Cloud Storage API unavailable.' };
    }
    if (resp.status === 404) {
      return { exists: false, endpointCalled: url, httpStatus: 404, providerResourceId: null, state: null, lifecycleState: 'MISSING' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { exists: false, endpointCalled: url, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
    }
    const clean = stripSensitiveGcpFields(resp.body);
    return { exists: true, endpointCalled: url, httpStatus: resp.status, providerResourceId: String(clean.id || input.resourceIdentifier), state: clean, lifecycleState: 'ACTIVE' };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      assertSafeGcpSegment(input.resourceIdentifier, 'bucketName');
      url = `https://storage.googleapis.com/storage/v1/b?project=${encodeURIComponent(projectId)}`;
      const body = {
        name: input.resourceIdentifier.trim(),
        location: String(input.expectedConfiguration.location || input.region || 'EUROPE-WEST1').toUpperCase(),
        iamConfiguration: {
          uniformBucketLevelAccess: { enabled: true },
          publicAccessPrevention: 'enforced'
        },
        versioning: { enabled: input.expectedConfiguration.versioningEnabled !== false },
        ...(input.expectedConfiguration.labels ? { labels: input.expectedConfiguration.labels } : {})
      };
      const resp = await this.transport.request(url, { method: 'POST', body });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'create',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'POST', true);
    }
  }

  async mutate(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://storage.googleapis.com/storage/v1/b/{bucket}';
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const bucket = assertSafeGcpSegment(input.resourceIdentifier, 'bucketName');
      url = `https://storage.googleapis.com/storage/v1/b/${bucket}`;
      const resp = await this.transport.request(url, { method: 'PATCH', body: input.expectedConfiguration });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'mutate',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'PATCH', true);
    }
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = 'https://storage.googleapis.com/storage/v1/b/{bucket}';
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const bucket = assertSafeGcpSegment(input.resourceIdentifier, 'bucketName');
      url = `https://storage.googleapis.com/storage/v1/b/${bucket}`;
      const resp = await this.transport.request(url, { method: 'DELETE' });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'delete',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'DELETE', false);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'gcs_reachable', passed: false, detail: state.errorMessage || 'Unavailable.' }],
        observedState: null
      });
    }
    if (!state.exists || !state.state) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'FAILED',
        checks: [{ check: 'bucket_exists', passed: false, detail: `GCS bucket '${input.resourceIdentifier}' not found.` }],
        observedState: null
      });
    }
    const expectedCfg = input.expectedConfiguration ?? {};
    const iamCfg = (state.state.iamConfiguration as {
      uniformBucketLevelAccess?: { enabled?: boolean };
      publicAccessPrevention?: string;
    } | undefined) ?? {};
    const ubla = Boolean(iamCfg.uniformBucketLevelAccess?.enabled);
    const pap = iamCfg.publicAccessPrevention === 'enforced';
    const drift: CsIimeOperationDriftItem[] = [];
    const checks: Array<{ check: string; passed: boolean; detail: string }> = [
      { check: 'bucket_exists', passed: true, detail: `Bucket '${input.resourceIdentifier}' verified.` }
    ];

    // 1. Project check (when projectNumber is expected or returned)
    const expectedProjectNumber =
      expectedCfg.projectNumber !== undefined && expectedCfg.projectNumber !== null
        ? String(expectedCfg.projectNumber).trim()
        : '';
    if (expectedProjectNumber) {
      const observedProjectNumber =
        state.state.projectNumber !== undefined && state.state.projectNumber !== null
          ? String(state.state.projectNumber).trim()
          : '';
      const projectOk = observedProjectNumber === expectedProjectNumber;
      checks.push({
        check: 'bucket_project',
        passed: projectOk,
        detail: projectOk
          ? `Bucket belongs to expected projectNumber '${expectedProjectNumber}'.`
          : `Expected projectNumber '${expectedProjectNumber}', observed '${observedProjectNumber || 'unset'}'.`
      });
      if (!projectOk) {
        drift.push({
          field: 'projectNumber',
          expected: expectedProjectNumber,
          observed: observedProjectNumber || null,
          severity: 'critical'
        });
      }
    }

    // 2. Bucket location check
    const expectedLocation =
      typeof expectedCfg.location === 'string' && expectedCfg.location.trim()
        ? expectedCfg.location.trim()
        : (input.region || '').trim();
    const observedLocation =
      typeof state.state.location === 'string' ? state.state.location.trim() : '';
    if (expectedLocation && (observedLocation || typeof expectedCfg.location === 'string')) {
      const locationOk = observedLocation.toLowerCase() === expectedLocation.toLowerCase();
      checks.push({
        check: 'bucket_location',
        passed: locationOk,
        detail: locationOk
          ? `Bucket location '${observedLocation}' matches expected '${expectedLocation}'.`
          : `Expected location '${expectedLocation}', observed '${observedLocation || 'unset'}'.`
      });
      if (!locationOk) {
        drift.push({
          field: 'location',
          expected: expectedLocation,
          observed: observedLocation || null,
          severity: 'high'
        });
      }
    }

    // 3. Uniform bucket-level access
    checks.push({
      check: 'uniform_bucket_level_access',
      passed: ubla,
      detail: ubla ? 'UBLA enabled.' : 'UBLA NOT enabled.'
    });
    if (!ubla) {
      drift.push({ field: 'iamConfiguration.uniformBucketLevelAccess.enabled', expected: true, observed: ubla, severity: 'high' });
    }

    // 4. Public access prevention
    checks.push({
      check: 'public_access_prevention_enforced',
      passed: pap,
      detail: pap ? 'PAP enforced.' : 'PAP NOT enforced.'
    });
    if (!pap) {
      drift.push({ field: 'iamConfiguration.publicAccessPrevention', expected: 'enforced', observed: iamCfg.publicAccessPrevention ?? null, severity: 'critical' });
    }

    // 5. Object versioning
    const expectVersioning =
      expectedCfg.versioningEnabled === true || expectedCfg.versioning === true;
    const versioningObj = state.state.versioning as { enabled?: boolean } | undefined;
    if (expectVersioning || versioningObj !== undefined) {
      const versioningEnabled = Boolean(versioningObj?.enabled);
      checks.push({
        check: 'object_versioning_enabled',
        passed: versioningEnabled,
        detail: versioningEnabled ? 'Object versioning enabled.' : 'Object versioning NOT enabled.'
      });
      if (!versioningEnabled) {
        drift.push({
          field: 'versioning.enabled',
          expected: true,
          observed: versioningEnabled,
          severity: 'high'
        });
      }
    }

    // 6. Required acceptance labels
    const expectedLabels =
      expectedCfg.labels && typeof expectedCfg.labels === 'object' && !Array.isArray(expectedCfg.labels)
        ? (expectedCfg.labels as Record<string, unknown>)
        : null;
    if (expectedLabels && Object.keys(expectedLabels).length > 0) {
      const observedLabels =
        state.state.labels && typeof state.state.labels === 'object' && !Array.isArray(state.state.labels)
          ? (state.state.labels as Record<string, unknown>)
          : {};
      const missingOrMismatched: string[] = [];
      for (const [labelKey, expectedVal] of Object.entries(expectedLabels)) {
        const observedVal = observedLabels[labelKey];
        if (String(observedVal ?? '') !== String(expectedVal)) {
          missingOrMismatched.push(`${labelKey} (expected='${String(expectedVal)}', observed='${String(observedVal ?? 'unset')}')`);
          drift.push({
            field: `labels.${labelKey}`,
            expected: String(expectedVal),
            observed: observedVal ?? null,
            severity: 'high'
          });
        }
      }
      checks.push({
        check: 'required_acceptance_labels',
        passed: missingOrMismatched.length === 0,
        detail:
          missingOrMismatched.length === 0
            ? `All ${Object.keys(expectedLabels).length} required bucket labels verified.`
            : `Bucket label mismatch: ${missingOrMismatched.join('; ')}`
      });
    }

    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: input.resourceIdentifier,
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status: drift.length > 0 ? 'DRIFT_DETECTED' : 'VERIFIED',
      checks,
      drift,
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: verification.verified, verification };
  }
}

export class GcpSecretMetadataResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType = 'secret_metadata';
  readonly adapterVersion = '2.0.0-secretmanager-v1-metadata';
  readonly endpointTemplate = 'https://secretmanager.googleapis.com/v1/projects/{projectId}/secrets?secretId={secretId}';
  readonly supportsLroPolling = false;
  readonly reversible = true;

  constructor(private readonly transport: GcpRestTransport) {}

  identify(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.projectId);
    const secretId = assertSafeGcpSegment(input.resourceIdentifier, 'secretId');
    return { canonicalId: `projects/${projectId}/secrets/${secretId}`, projectId, region: 'global', resourceType: this.resourceType };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const secretId = assertSafeGcpSegment(input.resourceIdentifier, 'secretId');
    // Strictly metadata endpoint — NEVER /versions/*:access
    const url = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/secrets/${secretId}`;
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return { exists: false, endpointCalled: url, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'Secret Manager API unavailable.' };
    }
    if (resp.status === 404) {
      return { exists: false, endpointCalled: url, httpStatus: 404, providerResourceId: null, state: null, lifecycleState: 'MISSING' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { exists: false, endpointCalled: url, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
    }
    const clean = stripSensitiveGcpFields(resp.body);
    return { exists: true, endpointCalled: url, httpStatus: resp.status, providerResourceId: String(clean.name || `projects/${projectId}/secrets/${secretId}`), state: clean, lifecycleState: 'ACTIVE' };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const secretId = assertSafeGcpSegment(input.resourceIdentifier, 'secretId');
      url = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/secrets?secretId=${secretId}`;
      const resp = await this.transport.request(url, {
        method: 'POST',
        body: {
          replication: input.expectedConfiguration.replication ?? { automatic: {} },
          ...(input.expectedConfiguration.labels ? { labels: input.expectedConfiguration.labels } : {})
        }
      });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'create',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'POST', true);
    }
  }

  async mutate(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const secretId = assertSafeGcpSegment(input.resourceIdentifier, 'secretId');
      url = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/secrets/${secretId}?updateMask=labels`;
      const resp = await this.transport.request(url, {
        method: 'PATCH',
        body: { labels: input.expectedConfiguration.labels ?? {} }
      });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'mutate',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'PATCH', true);
    }
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const secretId = assertSafeGcpSegment(input.resourceIdentifier, 'secretId');
      url = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/secrets/${secretId}`;
      const resp = await this.transport.request(url, { method: 'DELETE' });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'delete',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'DELETE', false);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'secretmanager_reachable', passed: false, detail: state.errorMessage || 'Unavailable.' }],
        observedState: null
      });
    }
    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: input.resourceIdentifier,
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status: state.exists ? 'VERIFIED' : 'FAILED',
      checks: [
        {
          check: 'secret_metadata_exists',
          passed: state.exists,
          detail: state.exists ? `Secret metadata '${input.resourceIdentifier}' verified (values never accessed).` : `Secret '${input.resourceIdentifier}' not found.`
        }
      ],
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: verification.verified, verification };
  }
}

export class GcpCloudRunResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly adapterVersion = '2.0.0-run-v2';
  readonly supportsLroPolling = true;
  readonly reversible = true;
  readonly endpointTemplate: string;

  constructor(
    private readonly transport: GcpRestTransport,
    public readonly resourceType: 'cloud_run_service' | 'cloud_run_job' = 'cloud_run_service'
  ) {
    const collection = resourceType === 'cloud_run_job' ? 'jobs' : 'services';
    const queryParam = resourceType === 'cloud_run_job' ? 'jobId' : 'serviceId';
    this.endpointTemplate = `https://run.googleapis.com/v2/projects/{projectId}/locations/{region}/${collection}?${queryParam}={id}`;
  }

  private collection(): { plural: 'services' | 'jobs'; idParam: 'serviceId' | 'jobId' } {
    return this.resourceType === 'cloud_run_job'
      ? { plural: 'jobs', idParam: 'jobId' }
      : { plural: 'services', idParam: 'serviceId' };
  }

  identify(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.projectId);
    const region = assertSafeGcpSegment(input.region || 'europe-west1', 'region');
    const id = assertSafeGcpSegment(input.resourceIdentifier, 'cloudRunId');
    return { canonicalId: `projects/${projectId}/locations/${region}/${this.collection().plural}/${id}`, projectId, region: input.region || 'europe-west1', resourceType: this.resourceType };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const region = assertSafeGcpSegment(input.region || 'europe-west1', 'region');
    const id = assertSafeGcpSegment(input.resourceIdentifier, 'cloudRunId');
    const url = `https://run.googleapis.com/v2/projects/${encodeURIComponent(projectId)}/locations/${region}/${this.collection().plural}/${id}`;
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return { exists: false, endpointCalled: url, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'Cloud Run v2 API unavailable.' };
    }
    if (resp.status === 404) {
      return { exists: false, endpointCalled: url, httpStatus: 404, providerResourceId: null, state: null, lifecycleState: 'MISSING' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { exists: false, endpointCalled: url, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
    }
    const clean = stripSensitiveGcpFields(resp.body);
    return { exists: true, endpointCalled: url, httpStatus: resp.status, providerResourceId: String(clean.name || id), state: clean, lifecycleState: clean.reconciling ? 'RECONCILING' : 'READY' };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const region = assertSafeGcpSegment(input.region || 'europe-west1', 'region');
      const id = assertSafeGcpSegment(input.resourceIdentifier, 'cloudRunId');
      const { plural, idParam } = this.collection();
      url = `https://run.googleapis.com/v2/projects/${encodeURIComponent(projectId)}/locations/${region}/${plural}?${idParam}=${id}`;
      const resp = await this.transport.request(url, { method: 'POST', body: input.expectedConfiguration });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'run',
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'create',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'POST', true);
    }
  }

  async mutate(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const region = assertSafeGcpSegment(input.region || 'europe-west1', 'region');
      const id = assertSafeGcpSegment(input.resourceIdentifier, 'cloudRunId');
      url = `https://run.googleapis.com/v2/projects/${encodeURIComponent(projectId)}/locations/${region}/${this.collection().plural}/${id}`;
      const resp = await this.transport.request(url, { method: 'PATCH', body: input.expectedConfiguration });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'run',
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'mutate',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'PATCH', true);
    }
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const region = assertSafeGcpSegment(input.region || 'europe-west1', 'region');
      const id = assertSafeGcpSegment(input.resourceIdentifier, 'cloudRunId');
      url = `https://run.googleapis.com/v2/projects/${encodeURIComponent(projectId)}/locations/${region}/${this.collection().plural}/${id}`;
      const resp = await this.transport.request(url, { method: 'DELETE' });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'run',
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'delete',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'DELETE', false);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'cloud_run_reachable', passed: false, detail: state.errorMessage || 'Unavailable.' }],
        observedState: null
      });
    }
    if (!state.exists || !state.state) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'FAILED',
        checks: [{ check: 'cloud_run_exists', passed: false, detail: `${this.resourceType} '${input.resourceIdentifier}' not found.` }],
        observedState: null
      });
    }
    const ready = state.state.reconciling !== true;
    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: input.resourceIdentifier,
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status: ready ? 'VERIFIED' : 'VERIFICATION_PENDING',
      checks: [
        { check: 'cloud_run_exists', passed: true, detail: `${this.resourceType} '${input.resourceIdentifier}' verified.` },
        { check: 'cloud_run_reconciled', passed: ready, detail: ready ? 'Service reconciliation complete.' : 'Service is still reconciling.' }
      ],
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: verification.verified, verification };
  }
}

export class GcpWifPoolResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType = 'wif_pool';
  readonly adapterVersion = '2.0.0-iam-v1-wif';
  readonly endpointTemplate = 'https://iam.googleapis.com/v1/projects/{projectId}/locations/global/workloadIdentityPools?workloadIdentityPoolId={poolId}';
  readonly supportsLroPolling = true;
  readonly reversible = true;

  constructor(private readonly transport: GcpRestTransport) {}

  identify(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.projectId);
    const poolId = assertSafeGcpSegment(input.resourceIdentifier, 'workloadIdentityPoolId');
    return { canonicalId: `projects/${projectId}/locations/global/workloadIdentityPools/${poolId}`, projectId, region: 'global', resourceType: this.resourceType };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const poolId = assertSafeGcpSegment(input.resourceIdentifier, 'workloadIdentityPoolId');
    const url = `https://iam.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/global/workloadIdentityPools/${poolId}`;
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return { exists: false, endpointCalled: url, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'WIF API unavailable.' };
    }
    if (resp.status === 404) {
      return { exists: false, endpointCalled: url, httpStatus: 404, providerResourceId: null, state: null, lifecycleState: 'MISSING' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { exists: false, endpointCalled: url, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
    }
    const clean = stripSensitiveGcpFields(resp.body);
    return { exists: true, endpointCalled: url, httpStatus: resp.status, providerResourceId: String(clean.name || poolId), state: clean, lifecycleState: String(clean.state || 'ACTIVE') };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const poolId = assertSafeGcpSegment(input.resourceIdentifier, 'workloadIdentityPoolId');
      url = `https://iam.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/global/workloadIdentityPools?workloadIdentityPoolId=${poolId}`;
      const resp = await this.transport.request(url, {
        method: 'POST',
        body: {
          displayName: String(input.expectedConfiguration.displayName || input.resourceIdentifier).slice(0, 32),
          description: String(input.expectedConfiguration.description || 'Managed by CS-IIME (keyless WIF)')
        }
      });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'iam',
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'create',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'POST', true);
    }
  }

  async mutate(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const poolId = assertSafeGcpSegment(input.resourceIdentifier, 'workloadIdentityPoolId');
      url = `https://iam.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/global/workloadIdentityPools/${poolId}?updateMask=displayName,description`;
      const resp = await this.transport.request(url, { method: 'PATCH', body: input.expectedConfiguration });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'iam',
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'mutate',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'PATCH', true);
    }
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const poolId = assertSafeGcpSegment(input.resourceIdentifier, 'workloadIdentityPoolId');
      url = `https://iam.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/global/workloadIdentityPools/${poolId}`;
      const resp = await this.transport.request(url, { method: 'DELETE' });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        lroService: 'iam',
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'delete',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'DELETE', false);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'wif_api_reachable', passed: false, detail: state.errorMessage || 'Unavailable.' }],
        observedState: null
      });
    }
    const active = state.exists && state.lifecycleState === 'ACTIVE';
    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: input.resourceIdentifier,
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status: active ? 'VERIFIED' : 'FAILED',
      checks: [
        { check: 'wif_pool_active', passed: active, detail: active ? `WIF pool '${input.resourceIdentifier}' is ACTIVE.` : `WIF pool '${input.resourceIdentifier}' state='${state.lifecycleState}'.` }
      ],
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: verification.verified, verification };
  }
}

export class GcpPubSubTopicResourceAdapter implements CsIimeGcpResourceAdapter {
  readonly resourceType: CsIimeResourceType = 'pubsub_topic';
  readonly adapterVersion = '2.0.0-pubsub-v1';
  readonly endpointTemplate = 'https://pubsub.googleapis.com/v1/projects/{projectId}/topics/{topicId}';
  readonly supportsLroPolling = false;
  readonly reversible = true;

  constructor(private readonly transport: GcpRestTransport) {}

  identify(input: CsIimeResourceAdapterInput) {
    const projectId = assertSafeProjectId(input.projectId);
    const topicId = assertSafeGcpSegment(input.resourceIdentifier, 'topicId');
    return { canonicalId: `projects/${projectId}/topics/${topicId}`, projectId, region: 'global', resourceType: this.resourceType };
  }

  async getState(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceStateOutcome> {
    const projectId = assertSafeProjectId(input.projectId);
    const topicId = assertSafeGcpSegment(input.resourceIdentifier, 'topicId');
    const url = `https://pubsub.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/topics/${topicId}`;
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return { exists: false, endpointCalled: url, httpStatus: 503, providerResourceId: null, state: null, lifecycleState: 'UNAVAILABLE', unavailable: true, errorCategory: 'provider_unavailable', errorMessage: 'Pub/Sub API unavailable.' };
    }
    if (resp.status === 404) {
      return { exists: false, endpointCalled: url, httpStatus: 404, providerResourceId: null, state: null, lifecycleState: 'MISSING' };
    }
    if (!resp.ok) {
      const c = classifyGcpHttpError(resp.status, resp.body);
      return { exists: false, endpointCalled: url, httpStatus: resp.status, providerResourceId: null, state: null, lifecycleState: 'ERROR', errorCategory: c.category, errorMessage: c.message };
    }
    const clean = stripSensitiveGcpFields(resp.body);
    return { exists: true, endpointCalled: url, httpStatus: resp.status, providerResourceId: String(clean.name || topicId), state: clean, lifecycleState: 'ACTIVE' };
  }

  discover(input: CsIimeResourceAdapterInput) {
    return this.getState(input);
  }

  async create(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const topicId = assertSafeGcpSegment(input.resourceIdentifier, 'topicId');
      // Official Pub/Sub v1 create verb is PUT
      url = `https://pubsub.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/topics/${topicId}`;
      const resp = await this.transport.request(url, {
        method: 'PUT',
        body: input.expectedConfiguration.labels ? { labels: input.expectedConfiguration.labels } : {}
      });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'create',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'PUT', true);
    }
  }

  async mutate(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const topicId = assertSafeGcpSegment(input.resourceIdentifier, 'topicId');
      url = `https://pubsub.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/topics/${topicId}`;
      const resp = await this.transport.request(url, {
        method: 'PATCH',
        body: { topic: { labels: input.expectedConfiguration.labels ?? {} }, updateMask: 'labels' }
      });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'mutate',
        reversible: true
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'PATCH', true);
    }
  }

  async delete(input: CsIimeResourceAdapterInput): Promise<CsIimeResourceMutationOutcome> {
    let url = this.endpointTemplate;
    try {
      const projectId = assertSafeProjectId(input.projectId);
      const topicId = assertSafeGcpSegment(input.resourceIdentifier, 'topicId');
      url = `https://pubsub.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/topics/${topicId}`;
      const resp = await this.transport.request(url, { method: 'DELETE' });
      return handleCommonHttpAndLro({
        transport: this.transport,
        resp,
        projectId,
        resourceIdentifier: input.resourceIdentifier,
        operationKind: 'delete',
        reversible: false
      });
    } catch (err) {
      return handleTransportFailure(err, url, 'DELETE', false);
    }
  }

  async verify(input: CsIimeResourceAdapterInput): Promise<CsIimeOperationVerificationReport> {
    const state = await this.getState(input);
    if (state.unavailable) {
      return makeVerificationReport({
        verifier: this.adapterVersion,
        resourceType: this.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        providerResourceId: null,
        endpointCalled: state.endpointCalled,
        status: 'VERIFICATION_PENDING',
        checks: [{ check: 'pubsub_reachable', passed: false, detail: state.errorMessage || 'Unavailable.' }],
        observedState: null
      });
    }
    return makeVerificationReport({
      verifier: this.adapterVersion,
      resourceType: this.resourceType,
      resourceIdentifier: input.resourceIdentifier,
      providerResourceId: state.providerResourceId,
      endpointCalled: state.endpointCalled,
      status: state.exists ? 'VERIFIED' : 'FAILED',
      checks: [{ check: 'pubsub_topic_exists', passed: state.exists, detail: state.exists ? `Pub/Sub topic '${input.resourceIdentifier}' verified.` : `Topic '${input.resourceIdentifier}' not found.` }],
      observedState: state.state
    });
  }

  classifyError = classifyGcpHttpError;
  isRetryable = defaultIsRetryable;

  async checkIdempotency(input: CsIimeResourceAdapterInput) {
    const verification = await this.verify(input);
    return { alreadyCompliant: verification.verified, exists: verification.verified, verification };
  }
}

/**
 * Unified GCP Resource Adapter Factory & Registry.
 */
export class CsIimeGcpResourceAdapterRegistry {
  private readonly adapters = new Map<CsIimeResourceType, CsIimeGcpResourceAdapter>();

  constructor(public readonly transport: GcpRestTransport) {
    this.register(new GcpProjectResourceAdapter(transport));
    this.register(new GcpBillingResourceAdapter(transport));
    this.register(new GcpServiceUsageResourceAdapter(transport));
    this.register(new GcpServiceAccountResourceAdapter(transport));
    this.register(new GcpIamPolicyResourceAdapter(transport));
    this.register(new GcpCloudSqlInstanceResourceAdapter(transport));
    this.register(new GcpCloudSqlDatabaseResourceAdapter(transport));
    this.register(new GcpCloudSqlUserResourceAdapter(transport));
    this.register(new GcpArtifactRegistryResourceAdapter(transport));
    this.register(new GcpStorageBucketResourceAdapter(transport));
    this.register(new GcpSecretMetadataResourceAdapter(transport));
    this.register(new GcpCloudRunResourceAdapter(transport, 'cloud_run_service'));
    this.register(new GcpCloudRunResourceAdapter(transport, 'cloud_run_job'));
    this.register(new GcpWifPoolResourceAdapter(transport));
    this.register(new GcpPubSubTopicResourceAdapter(transport));
  }

  register(adapter: CsIimeGcpResourceAdapter): void {
    this.adapters.set(adapter.resourceType, adapter);
  }

  get(resourceType: CsIimeResourceType): CsIimeGcpResourceAdapter | undefined {
    return this.adapters.get(resourceType);
  }

  list(): CsIimeGcpResourceAdapter[] {
    return [...this.adapters.values()];
  }
}
