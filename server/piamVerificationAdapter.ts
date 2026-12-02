import { createHash, createHmac } from 'node:crypto';
import type { TenantProvisioningContract } from './tenantDatabaseProvisioner';

export type PiamVerificationStatus =
  | 'verified'
  | 'unavailable'
  | 'pending'
  | 'rejected'
  | 'expired'
  | 'revoked'
  | 'reused'
  | 'invalid';

export const PIAM_VERIFICATION_STATUSES: readonly PiamVerificationStatus[] = [
  'verified', 'unavailable', 'pending', 'rejected', 'expired', 'revoked', 'reused', 'invalid'
];

export type PiamVerificationOperation =
  | 'tenant_database_storage_provisioning'
  | 'csiime_governed_execution';

export interface PiamVerificationRequest {
  approvalId: string;
  contractHash: string;
  contract: TenantProvisioningContract;
  operation: PiamVerificationOperation;
  requesterIdentity?: string;
  schoolId?: string | null;
  region?: string;
  authorizationPolicyHash?: string;
}

export interface PiamVerificationResult {
  status: PiamVerificationStatus;
  verifier?: string;
  approvalId?: string;
  contractHash?: string;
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
  expiresAt?: string;
  evidenceReference?: string;
  evidenceHash?: string;
  reason?: string;
}

export interface PiamHealthCheckResult {
  configured: boolean;
  reachable: boolean;
  verifier: string;
  detail: string;
}

export interface PiamVerificationAdapter {
  verifyAndConsume(request: PiamVerificationRequest): Promise<PiamVerificationResult>;
  checkHealth?(): Promise<PiamHealthCheckResult>;
}

export class UnavailablePiamVerificationAdapter implements PiamVerificationAdapter {
  async verifyAndConsume(_request: PiamVerificationRequest): Promise<PiamVerificationResult> {
    return { status: 'unavailable', verifier: 'unconfigured', reason: 'PIAM_UNAVAILABLE' };
  }

  async checkHealth(): Promise<PiamHealthCheckResult> {
    return {
      configured: false,
      reachable: false,
      verifier: 'unconfigured',
      detail: 'CSIIME_PIAM_VERIFY_ENDPOINT and CSIIME_PIAM_API_TOKEN are not configured; privileged Path B operations fail closed.'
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
 * Real production server-to-server PIAM verification adapter.
 *
 * Security invariants:
 *  - Validates HTTPS endpoint URL (preventing SSRF / credential-embedded URLs).
 *  - Authenticates server-to-server with Bearer token + optional HMAC-SHA256 signature.
 *  - Enforces bounded timeouts and at most 1 retry on transient 5xx/network outages.
 *  - Never logs secrets, tokens, or raw credentials.
 *  - Fails closed (`status: 'unavailable'` or `'invalid'`) on every unexpected response.
 */
export class HttpPiamVerificationAdapter implements PiamVerificationAdapter {
  private readonly endpointUrl: URL;
  private readonly apiToken: string;
  private readonly signingSecret?: string;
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
    this.timeoutMs = Math.min(15_000, Math.max(1_000, Math.floor(options.timeoutMs ?? 8_000)));
    this.maxTransientRetries = Math.min(1, Math.max(0, Math.floor(options.maxTransientRetries ?? 1)));
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private buildHeaders(bodyJson: string): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': 'curriculum-server-csiime-piam/1.0'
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

  async verifyAndConsume(request: PiamVerificationRequest): Promise<PiamVerificationResult> {
    const payload = {
      approvalId: request.approvalId,
      contractHash: request.contractHash,
      operation: request.operation,
      requesterIdentity: request.requesterIdentity ?? null,
      tenantId: request.contract.tenantId,
      schoolId: request.schoolId ?? null,
      applicationInstanceId: request.contract.applicationInstanceId,
      targetProjectId: request.contract.customerProjectId ?? null,
      region: request.region ?? request.contract.region,
      authorizationPolicyHash: request.authorizationPolicyHash ?? null,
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
          headers: this.buildHeaders(bodyJson),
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

        let parsed: Record<string, unknown>;
        try {
          parsed = (await res.json()) as Record<string, unknown>;
        } catch {
          return {
            status: 'invalid',
            verifier: `http-piam:${this.endpointUrl.host}`,
            reason: 'PIAM_INVALID_JSON_RESPONSE'
          };
        }

        const rawStatus = String(parsed.status || '').trim() as PiamVerificationStatus;
        if (!PIAM_VERIFICATION_STATUSES.includes(rawStatus)) {
          return {
            status: 'invalid',
            verifier: `http-piam:${this.endpointUrl.host}`,
            reason: 'PIAM_UNKNOWN_STATUS'
          };
        }

        return {
          status: rawStatus,
          verifier: typeof parsed.verifier === 'string' && parsed.verifier.trim()
            ? parsed.verifier.trim()
            : `http-piam:${this.endpointUrl.host}`,
          approvalId: typeof parsed.approvalId === 'string' ? parsed.approvalId : undefined,
          contractHash: typeof parsed.contractHash === 'string' ? parsed.contractHash : undefined,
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
          'User-Agent': 'curriculum-server-csiime-piam/1.0'
        },
        signal: controller.signal
      });
      clearTimeout(timer);
      return {
        configured: true,
        reachable: res.ok,
        verifier: `http-piam:${this.endpointUrl.host}`,
        detail: res.ok
          ? `PIAM health endpoint responded HTTP ${res.status}.`
          : `PIAM health endpoint returned HTTP ${res.status}.`
      };
    } catch (err: unknown) {
      clearTimeout(timer);
      return {
        configured: true,
        reachable: false,
        verifier: `http-piam:${this.endpointUrl.host}`,
        detail: err instanceof Error && err.name === 'AbortError'
          ? 'PIAM health probe timed out.'
          : 'PIAM health endpoint unreachable.'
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
  if (result.expiresAt && (!Number.isFinite(Date.parse(result.expiresAt)) || Date.parse(result.expiresAt) <= nowMs)) {
    throw new Error('PIAM_APPROVAL_EXPIRED');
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
