/**
 * Centralized Google Cloud Vertex AI Impersonated Credential Provider.
 *
 * Implements keyless service-account impersonation for all backend Gemini workloads:
 *   Unified Backend (Cloud Run)
 *     -> backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com (ADC source identity)
 *     -> IAM Credentials API generateAccessToken (via existing roles/iam.serviceAccountTokenCreator)
 *     -> ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com (existing roles/aiplatform.user)
 *     -> Vertex AI Gemini API
 *
 * Security invariants:
 *  - Zero static service-account JSON keys.
 *  - Zero manual long-lived bearer token storage; short-lived access tokens (~1h) are minted and
 *    automatically refreshed by `google-auth-library`'s `Impersonated` AuthClient.
 *  - Bounded retries on transient IAM Credentials API errors; immediate fail-closed on permanent IAM errors.
 *  - Automatic credential/client cache eviction upon Vertex AI 401/403 revocation responses.
 *  - Concurrent token refresh deduplication prevents thundering-herd IAM calls.
 *  - Never silently falls back to direct runtime ADC or `GEMINI_API_KEY` in production.
 *  - Verified compatible with `@google/genai@3.4.0` (`googleAuthOptions.authClient`) and
 *    `google-auth-library@10.x` (`GoogleAuth` + `Impersonated`).
 */

import { GoogleGenAI, type GoogleGenAIOptions } from '@google/genai';
import {
  GoogleAuth,
  Impersonated,
  type AuthClient,
  type ImpersonatedOptions
} from 'google-auth-library';
import type { AiAuthMode } from '../../packages/shared-types/src/aiGatewayContracts';
import {
  CANONICAL_BACKEND_RUNTIME_SA,
  CANONICAL_IMPERSONATED_GEMINI_SA,
  DEFAULT_GCP_PROJECT_ID,
  DEFAULT_GCP_REGION,
  DEFAULT_RUNTIME_SERVICE_ACCOUNT,
  isProductionRuntime,
  isValidGcpServiceAccountEmail,
  resolveGeminiRuntimeConfig,
  type GeminiRuntimeConfig
} from './modelConfig';

/**
 * Required OAuth scope for Vertex AI endpoints, matching the default scope asserted by
 * `@google/genai@3.4.0` (`REQUIRED_VERTEX_AI_SCOPE` in `buildGoogleAuthOptions`).
 */
export const VERTEX_AI_OAUTH_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
export const VERTEX_AI_OAUTH_SCOPES: readonly string[] = [VERTEX_AI_OAUTH_SCOPE];

/** Default short-lived impersonated access token lifetime (seconds). Max allowed by Google IAM is 3600s. */
export const DEFAULT_IMPERSONATED_TOKEN_LIFETIME_SECONDS = 3600;

/**
 * Prohibited impersonation targets: frontend identities, CI deployers, legacy Vertex Express,
 * and unrelated runtime identities must never be targeted for Gemini inference impersonation.
 */
export const PROHIBITED_IMPERSONATION_TARGETS = new Set<string>([
  'cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
  'cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
  'curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
  'vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com',
  'scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com'
]);

export type GeminiImpersonationErrorCode =
  | 'PRODUCTION_IMPERSONATION_REQUIRED'
  | 'PRODUCTION_FALLBACK_FORBIDDEN'
  | 'MISSING_TARGET_IDENTITY'
  | 'INVALID_TARGET_IDENTITY'
  | 'SOURCE_IDENTITY_MISMATCH'
  | 'SOURCE_ADC_UNAVAILABLE'
  | 'IMPERSONATION_PERMISSION_DENIED'
  | 'IMPERSONATION_TOKEN_ERROR'
  | 'UNCONFIGURED_CREDENTIALS';

export class GeminiImpersonationError extends Error {
  public readonly retryable: boolean;

  constructor(
    public readonly code: GeminiImpersonationErrorCode,
    message: string,
    public readonly httpStatus = 503,
    public readonly details?: Record<string, unknown>,
    retryable = false
  ) {
    super(message);
    this.name = 'GeminiImpersonationError';
    this.retryable = retryable;
  }
}

export interface ImpersonatedCredentialBundle {
  readonly authClient: AuthClient;
  readonly sourceServiceAccount: string | null;
  readonly targetServiceAccount: string;
  readonly tokenLifetimeSeconds: number;
}

export interface ImpersonatedGeminiCredentialProviderDeps {
  /** Acquire the runtime ADC source client (defaults to `new GoogleAuth({ scopes }).getClient()`). */
  getSourceClient?: (scopes: string[]) => Promise<AuthClient>;
  /** Resolve source service account email from GCE/Cloud Run metadata server when absent on client. */
  resolveMetadataServiceAccountEmail?: () => Promise<string | null>;
  /** Construct an Impersonated AuthClient (defaults to `new Impersonated(options)`). */
  createImpersonatedClient?: (options: ImpersonatedOptions) => AuthClient;
  /** Construct a GoogleGenAI SDK instance (defaults to `new GoogleGenAI(options)`). */
  createGoogleGenAi?: (options: GoogleGenAIOptions) => GoogleGenAI;
  /** Token lifetime in seconds (clamped to [300, 3600]). */
  tokenLifetimeSeconds?: number;
  /** Maximum retries on transient IAM Credentials API errors (default: 2). */
  maxAuthRetries?: number;
  /** Backwards-compatible alias for maxAuthRetries. */
  retryMaxAttempts?: number;
  /** Base backoff delay in ms for transient IAM retries (default: 100). */
  authRetryBaseDelayMs?: number;
  /** Backwards-compatible alias for authRetryBaseDelayMs. */
  retryBaseDelayMs?: number;
  /** Optional clock provider for deterministic tests. */
  now?: () => number;
  /** Optional sleep function for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ImpersonationDiagnostics {
  readonly authMode: AiAuthMode;
  readonly isProduction: boolean;
  readonly gcpProjectId: string;
  readonly gcpRegion: string;
  readonly expectedSourceServiceAccount: string;
  readonly configuredTargetServiceAccount: string | null;
  readonly targetServiceAccount: string | null;
  readonly targetMatchesCanonical: boolean;
  readonly tokenLifetimeSeconds: number;
  readonly cachedCredentialEntries: number;
  readonly cachedGenAiClients: number;
  readonly staticKeyUsed: false;
  readonly fallbackAllowedInProduction: false;
}

export interface CredentialLifecycleMetrics {
  readonly cachedCredentialEntries: number;
  readonly cachedGenAiClients: number;
  readonly tokenAcquisitionSuccessCount: number;
  readonly tokenRefreshCount: number;
  readonly transientRetryCount: number;
  readonly revocationEvictionCount: number;
  readonly lastTokenObtainedAt: string | null;
  readonly lastTokenExpiryAt: string | null;
  readonly lastInvalidatedAt: string | null;
  readonly lastInvalidationReason: string | null;
  readonly lastErrorCode: GeminiImpersonationErrorCode | null;
}

export interface ProductionAuthChainVerificationResult {
  readonly verified: boolean;
  readonly authMode: AiAuthMode;
  readonly sourceServiceAccount: string | null;
  readonly expectedSourceServiceAccount: string;
  readonly targetServiceAccount: string | null;
  readonly gcpProjectId: string;
  readonly gcpRegion: string;
  readonly tokenObtained: boolean;
  readonly tokenExpiresAt: string | null;
  readonly latencyMs: number;
  readonly failureCategory:
    | 'none'
    | 'production_impersonation_required'
    | 'invalid_target_identity'
    | 'invalid_source_identity'
    | 'source_adc_unavailable'
    | 'iam_permission_denied'
    | 'transient_iam_error'
    | 'unconfigured';
  readonly message: string;
}

export function isPermissionDeniedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  const status =
    typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : NaN;
  if (status === 401 || status === 403 || code === '401' || code === '403') return true;
  return /PERMISSION_DENIED|UNAUTHENTICATED|iam\.serviceAccounts\.getAccessToken|serviceAccountTokenCreator|403|401|invalid_grant|revoked/i.test(
    msg
  );
}

export function isRetryableIamError(err: unknown): boolean {
  if (isPermissionDeniedError(err)) return false;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  const status =
    typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : NaN;
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  if (/^(429|500|502|503|504|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED)$/i.test(code)) {
    return true;
  }
  return /ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|UNAVAILABLE|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|socket hang up|500|502|503|504|429|temporarily unavailable/i.test(
    msg
  );
}

async function fetchMetadataServiceAccountEmail(): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email',
      {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: controller.signal
      }
    );
    if (!res.ok) return null;
    const text = (await res.text()).trim();
    return text || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function defaultGetSourceClient(scopes: string[]): Promise<AuthClient> {
  const auth = new GoogleAuth({ scopes });
  return auth.getClient();
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export class ImpersonatedGeminiCredentialProvider {
  private readonly getSourceClientFn: (scopes: string[]) => Promise<AuthClient>;
  private readonly resolveMetadataEmailFn: () => Promise<string | null>;
  private readonly createImpersonatedClientFn: (options: ImpersonatedOptions) => AuthClient;
  private readonly createGoogleGenAiFn: (options: GoogleGenAIOptions) => GoogleGenAI;
  private readonly tokenLifetimeSeconds: number;
  private readonly maxAuthRetries: number;
  private readonly authRetryBaseDelayMs: number;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private readonly credentialCache = new Map<string, Promise<ImpersonatedCredentialBundle>>();
  private readonly genAiClientCache = new Map<string, Promise<GoogleGenAI>>();
  private readonly inFlightTokenRefresh = new Map<string, Promise<{ token: string; expiresAt: string | null }>>();

  private tokenAcquisitionSuccessCount = 0;
  private tokenRefreshCount = 0;
  private transientRetryCount = 0;
  private revocationEvictionCount = 0;
  private lastTokenObtainedAt: string | null = null;
  private lastTokenExpiryAt: string | null = null;
  private lastInvalidatedAt: string | null = null;
  private lastInvalidationReason: string | null = null;
  private lastErrorCode: GeminiImpersonationErrorCode | null = null;

  constructor(deps: ImpersonatedGeminiCredentialProviderDeps = {}) {
    this.getSourceClientFn = deps.getSourceClient ?? defaultGetSourceClient;
    this.resolveMetadataEmailFn =
      deps.resolveMetadataServiceAccountEmail ?? fetchMetadataServiceAccountEmail;
    this.createImpersonatedClientFn =
      deps.createImpersonatedClient ?? (options => new Impersonated(options));
    this.createGoogleGenAiFn =
      deps.createGoogleGenAi ?? ((options: GoogleGenAIOptions) => new GoogleGenAI(options));
    const requestedLifetime = deps.tokenLifetimeSeconds ?? DEFAULT_IMPERSONATED_TOKEN_LIFETIME_SECONDS;
    this.tokenLifetimeSeconds = Math.max(300, Math.min(3600, Math.floor(requestedLifetime)));
    this.maxAuthRetries = Math.max(
      0,
      Math.min(4, Math.floor(deps.maxAuthRetries ?? deps.retryMaxAttempts ?? 2))
    );
    this.authRetryBaseDelayMs = Math.max(
      10,
      Math.min(2000, Math.floor(deps.authRetryBaseDelayMs ?? deps.retryBaseDelayMs ?? 100))
    );
    this.nowFn = deps.now ?? (() => Date.now());
    this.sleepFn = deps.sleep ?? defaultSleep;
  }

  /**
   * Validates the target service account identity from environment variables.
   * Fails closed on missing, malformed, or prohibited service accounts.
   */
  resolveTargetServiceAccount(env: NodeJS.ProcessEnv = process.env): string {
    const rawTarget = (env.AI_IMPERSONATED_SERVICE_ACCOUNT || '').trim();
    if (!rawTarget) {
      this.lastErrorCode = 'MISSING_TARGET_IDENTITY';
      throw new GeminiImpersonationError(
        'MISSING_TARGET_IDENTITY',
        `AI_IMPERSONATED_SERVICE_ACCOUNT is required for Vertex AI service-account impersonation (expected '${CANONICAL_IMPERSONATED_GEMINI_SA}').`,
        503,
        { expectedEnvVar: 'AI_IMPERSONATED_SERVICE_ACCOUNT' }
      );
    }

    if (!isValidGcpServiceAccountEmail(rawTarget)) {
      this.lastErrorCode = 'INVALID_TARGET_IDENTITY';
      throw new GeminiImpersonationError(
        'INVALID_TARGET_IDENTITY',
        'AI_IMPERSONATED_SERVICE_ACCOUNT must be a valid Google Cloud service-account email.',
        503,
        { expectedEnvVar: 'AI_IMPERSONATED_SERVICE_ACCOUNT' }
      );
    }

    const normalized = rawTarget.toLowerCase();
    const expectedSource = (
      env.BACKEND_RUNTIME_SERVICE_ACCOUNT || CANONICAL_BACKEND_RUNTIME_SA
    )
      .trim()
      .toLowerCase();

    if (PROHIBITED_IMPERSONATION_TARGETS.has(normalized) || normalized === expectedSource) {
      this.lastErrorCode = 'INVALID_TARGET_IDENTITY';
      throw new GeminiImpersonationError(
        'INVALID_TARGET_IDENTITY',
        `Refusing to impersonate prohibited service account '${rawTarget}' for Gemini inference.`,
        503,
        { targetPrincipal: rawTarget }
      );
    }

    return rawTarget;
  }

  /** Alias preserved for callers expecting resolveValidatedTargetPrincipal. */
  resolveValidatedTargetPrincipal(env: NodeJS.ProcessEnv = process.env): string {
    return this.resolveTargetServiceAccount(env);
  }

  /**
   * Returns a cached, verified `ImpersonatedCredentialBundle` (with `authClient`,
   * `sourceServiceAccount`, `targetServiceAccount`, and `tokenLifetimeSeconds`).
   */
  async getImpersonatedCredentials(
    env: NodeJS.ProcessEnv = process.env
  ): Promise<ImpersonatedCredentialBundle> {
    const targetPrincipal = this.resolveTargetServiceAccount(env);
    const expectedSourceSa = (
      env.BACKEND_RUNTIME_SERVICE_ACCOUNT || CANONICAL_BACKEND_RUNTIME_SA
    ).trim();
    const production = isProductionRuntime(env);
    const cacheKey = `${targetPrincipal}|${expectedSourceSa}|${production ? 'prod' : 'nonprod'}|${this.tokenLifetimeSeconds}`;

    const existing = this.credentialCache.get(cacheKey);
    if (existing) {
      return existing;
    }

    const pending = this.initializeImpersonatedBundle({
      targetPrincipal,
      expectedSourceSa,
      production
    }).catch(err => {
      this.credentialCache.delete(cacheKey);
      throw err;
    });

    this.credentialCache.set(cacheKey, pending);
    return pending;
  }

  /**
   * Obtains a fresh impersonated access token with concurrent-call deduplication.
   */
  async refreshImpersonatedAccessToken(
    env: NodeJS.ProcessEnv = process.env
  ): Promise<{ token: string; expiresAt: string | null }> {
    const targetPrincipal = this.resolveTargetServiceAccount(env);
    const refreshKey = targetPrincipal.toLowerCase();
    const existingRefresh = this.inFlightTokenRefresh.get(refreshKey);
    if (existingRefresh) {
      return existingRefresh;
    }

    const task = (async () => {
      const bundle = await this.getImpersonatedCredentials(env);
      const result = await this.mintAccessTokenWithRetry(
        bundle.authClient,
        targetPrincipal,
        (env.BACKEND_RUNTIME_SERVICE_ACCOUNT || CANONICAL_BACKEND_RUNTIME_SA).trim()
      );
      this.tokenRefreshCount += 1;
      return result;
    })().finally(() => {
      this.inFlightTokenRefresh.delete(refreshKey);
    });

    this.inFlightTokenRefresh.set(refreshKey, task);
    return task;
  }

  private async mintAccessTokenWithRetry(
    impersonatedClient: AuthClient,
    targetPrincipal: string,
    expectedSourceSa: string
  ): Promise<{ token: string; expiresAt: string | null }> {
    let lastErr: unknown;

    for (let attempt = 0; attempt <= this.maxAuthRetries; attempt += 1) {
      try {
        const tokenResponse = await impersonatedClient.getAccessToken();
        if (!tokenResponse?.token) {
          this.lastErrorCode = 'IMPERSONATION_TOKEN_ERROR';
          throw new GeminiImpersonationError(
            'IMPERSONATION_TOKEN_ERROR',
            `IAM Credentials API returned an empty access token when impersonating '${targetPrincipal}'.`,
            503,
            { targetPrincipal },
            true
          );
        }

        const obtainedAtIso = new Date(this.nowFn()).toISOString();
        const expiryEpoch = impersonatedClient.credentials?.expiry_date ?? null;
        const expiresAt =
          typeof expiryEpoch === 'number' && Number.isFinite(expiryEpoch) && expiryEpoch > 0
            ? new Date(expiryEpoch).toISOString()
            : new Date(this.nowFn() + this.tokenLifetimeSeconds * 1000).toISOString();

        this.tokenAcquisitionSuccessCount += 1;
        this.lastTokenObtainedAt = obtainedAtIso;
        this.lastTokenExpiryAt = expiresAt;
        return { token: tokenResponse.token, expiresAt };
      } catch (err) {
        lastErr = err;
        if (err instanceof GeminiImpersonationError && !err.retryable) {
          throw err;
        }
        if (isPermissionDeniedError(err)) {
          this.lastErrorCode = 'IMPERSONATION_PERMISSION_DENIED';
          throw new GeminiImpersonationError(
            'IMPERSONATION_PERMISSION_DENIED',
            `Service-account impersonation denied for target '${targetPrincipal}'. Confirm source identity '${expectedSourceSa}' holds roles/iam.serviceAccountTokenCreator on the target service account.`,
            503,
            {
              targetPrincipal,
              expectedSourceServiceAccount: expectedSourceSa,
              reason: err instanceof Error ? err.message : String(err)
            },
            false
          );
        }
        if (attempt < this.maxAuthRetries && isRetryableIamError(err)) {
          this.transientRetryCount += 1;
          await this.sleepFn(this.authRetryBaseDelayMs * Math.pow(2, attempt));
          continue;
        }
        break;
      }
    }

    if (lastErr instanceof GeminiImpersonationError) {
      throw lastErr;
    }

    this.lastErrorCode = 'IMPERSONATION_TOKEN_ERROR';
    throw new GeminiImpersonationError(
      'IMPERSONATION_TOKEN_ERROR',
      `Failed to generate short-lived impersonated access token for '${targetPrincipal}': ${
        lastErr instanceof Error ? lastErr.message : String(lastErr)
      }`,
      503,
      { targetPrincipal, attempts: this.maxAuthRetries + 1 },
      isRetryableIamError(lastErr)
    );
  }

  private async initializeImpersonatedBundle(params: {
    targetPrincipal: string;
    expectedSourceSa: string;
    production: boolean;
  }): Promise<ImpersonatedCredentialBundle> {
    let sourceClient: AuthClient;
    try {
      sourceClient = await this.getSourceClientFn([VERTEX_AI_OAUTH_SCOPE]);
    } catch (err) {
      this.lastErrorCode = 'SOURCE_ADC_UNAVAILABLE';
      throw new GeminiImpersonationError(
        'SOURCE_ADC_UNAVAILABLE',
        `Unable to resolve source Application Default Credentials for Vertex AI impersonation: ${
          err instanceof Error ? err.message : String(err)
        }`,
        503,
        { expectedSourceServiceAccount: params.expectedSourceSa },
        isRetryableIamError(err)
      );
    }

    const maybeClient = sourceClient as unknown as { email?: string };
    let actualSource: string | null =
      typeof maybeClient.email === 'string' && maybeClient.email.trim()
        ? maybeClient.email.trim()
        : null;

    if (!actualSource) {
      actualSource = (await this.resolveMetadataEmailFn())?.trim() || null;
    }

    if (params.production) {
      if (!actualSource) {
        this.lastErrorCode = 'SOURCE_IDENTITY_MISMATCH';
        throw new GeminiImpersonationError(
          'SOURCE_IDENTITY_MISMATCH',
          `Production runtime could not verify ADC source service account identity (expected '${params.expectedSourceSa}').`,
          503,
          { expectedSourceServiceAccount: params.expectedSourceSa }
        );
      }
      if (actualSource.toLowerCase() !== params.expectedSourceSa.toLowerCase()) {
        this.lastErrorCode = 'SOURCE_IDENTITY_MISMATCH';
        throw new GeminiImpersonationError(
          'SOURCE_IDENTITY_MISMATCH',
          `Production runtime source identity '${actualSource}' does not match required backend runtime service account '${params.expectedSourceSa}'.`,
          503,
          {
            actualSourceServiceAccount: actualSource,
            expectedSourceServiceAccount: params.expectedSourceSa
          }
        );
      }
    }

    if (actualSource && actualSource.toLowerCase() === params.targetPrincipal.toLowerCase()) {
      this.lastErrorCode = 'INVALID_TARGET_IDENTITY';
      throw new GeminiImpersonationError(
        'INVALID_TARGET_IDENTITY',
        `Source runtime identity '${actualSource}' must not equal impersonation target '${params.targetPrincipal}'.`,
        503
      );
    }

    const impersonatedClient = this.createImpersonatedClientFn({
      sourceClient,
      targetPrincipal: params.targetPrincipal,
      targetScopes: [VERTEX_AI_OAUTH_SCOPE],
      lifetime: this.tokenLifetimeSeconds
    });

    // Fail closed immediately if IAM Credentials impersonation (roles/iam.serviceAccountTokenCreator)
    // is missing, revoked, or misconfigured; retry bounded transient IAM errors.
    await this.mintAccessTokenWithRetry(
      impersonatedClient,
      params.targetPrincipal,
      params.expectedSourceSa
    );

    return {
      authClient: impersonatedClient,
      sourceServiceAccount: actualSource,
      targetServiceAccount: params.targetPrincipal,
      tokenLifetimeSeconds: this.tokenLifetimeSeconds
    };
  }

  /**
   * Authoritative GoogleGenAI client factory shared across all backend Gemini services
   * (Central AI Gateway, Assessment Generation, and Textbook Generation).
   */
  async getGenAiClient(
    env: NodeJS.ProcessEnv = process.env,
    options?: { locationOverride?: string }
  ): Promise<{ client: GoogleGenAI; runtimeConfig: GeminiRuntimeConfig }> {
    const runtimeConfig = resolveGeminiRuntimeConfig(env);
    const effectiveLocation = (options?.locationOverride || '').trim() || runtimeConfig.gcpRegion;

    if (runtimeConfig.isProduction) {
      if (runtimeConfig.authMode !== 'vertex_ai_impersonated') {
        const hasApiKey = Boolean((env.GEMINI_API_KEY || '').trim());
        const errorCode: GeminiImpersonationErrorCode = hasApiKey
          ? 'PRODUCTION_FALLBACK_FORBIDDEN'
          : 'MISSING_TARGET_IDENTITY';
        this.lastErrorCode = errorCode;
        throw new GeminiImpersonationError(
          errorCode,
          hasApiKey
            ? 'Production Gemini authentication requires Vertex AI service-account impersonation via AI_IMPERSONATED_SERVICE_ACCOUNT; falling back to GEMINI_API_KEY or direct runtime ADC is prohibited in production.'
            : 'Production Gemini authentication requires AI_IMPERSONATED_SERVICE_ACCOUNT to be configured; falling back to direct runtime ADC is prohibited in production.',
          503,
          {
            expectedEnvVar: 'AI_IMPERSONATED_SERVICE_ACCOUNT',
            expectedTarget: CANONICAL_IMPERSONATED_GEMINI_SA,
            apiKeyIgnoredInProduction: hasApiKey
          }
        );
      }
    } else if (runtimeConfig.authMode === 'unconfigured') {
      this.lastErrorCode = 'UNCONFIGURED_CREDENTIALS';
      throw new GeminiImpersonationError(
        'UNCONFIGURED_CREDENTIALS',
        'Gemini credentials are not configured. Configure AI_IMPERSONATED_SERVICE_ACCOUNT for Vertex AI impersonation (or GEMINI_API_KEY in non-production local development).',
        503
      );
    }

    if (runtimeConfig.authMode === 'vertex_ai_impersonated') {
      const targetPrincipal = this.resolveTargetServiceAccount(env);
      const clientCacheKey = [
        'vertex_ai_impersonated',
        runtimeConfig.gcpProjectId,
        effectiveLocation,
        targetPrincipal,
        runtimeConfig.runtimeServiceAccount,
        runtimeConfig.isProduction ? 'prod' : 'nonprod'
      ].join('|');

      let clientPromise = this.genAiClientCache.get(clientCacheKey);
      if (!clientPromise) {
        clientPromise = (async () => {
          const bundle = await this.getImpersonatedCredentials(env);
          return this.createGoogleGenAiFn({
            vertexai: true,
            project: runtimeConfig.gcpProjectId,
            location: effectiveLocation,
            googleAuthOptions: {
              authClient: bundle.authClient,
              scopes: [VERTEX_AI_OAUTH_SCOPE]
            }
          });
        })().catch(err => {
          this.genAiClientCache.delete(clientCacheKey);
          throw err;
        });
        this.genAiClientCache.set(clientCacheKey, clientPromise);
      }

      const client = await clientPromise;
      return { client, runtimeConfig };
    }

    if (runtimeConfig.authMode === 'api_key' && runtimeConfig.apiKey) {
      const client = this.createGoogleGenAiFn({ apiKey: runtimeConfig.apiKey });
      return { client, runtimeConfig };
    }

    // Non-production local development ADC mode only (never reachable when isProduction=true)
    const client = this.createGoogleGenAiFn({
      vertexai: true,
      project: runtimeConfig.gcpProjectId,
      location: runtimeConfig.gcpRegion
    });
    return { client, runtimeConfig };
  }

  /**
   * Evicts cached impersonated credentials and GenAI SDK clients immediately (for example,
   * when Vertex AI rejects a token with 401/403 after IAM revocation or credential rotation).
   */
  invalidateCredentials(reason = 'manual_invalidation'): void {
    this.credentialCache.clear();
    this.genAiClientCache.clear();
    this.inFlightTokenRefresh.clear();
    this.revocationEvictionCount += 1;
    this.lastInvalidatedAt = new Date(this.nowFn()).toISOString();
    this.lastInvalidationReason = reason;
  }

  /**
   * Handles a downstream Vertex AI provider error. If the error indicates auth/revocation
   * (401/403/UNAUTHENTICATED/PERMISSION_DENIED), evicts cached credentials immediately so
   * subsequent requests mint a fresh token or fail closed cleanly.
   */
  handleProviderAuthFailure(err: unknown): boolean {
    if (isPermissionDeniedError(err)) {
      this.invalidateCredentials('vertex_ai_provider_auth_rejected');
      return true;
    }
    return false;
  }

  /**
   * Returns non-secret diagnostics for health checks and operational telemetry.
   */
  getDiagnostics(env: NodeJS.ProcessEnv = process.env): ImpersonationDiagnostics {
    const cfg = resolveGeminiRuntimeConfig(env);
    const targetSa = cfg.impersonatedServiceAccount ?? null;
    return {
      authMode: cfg.authMode,
      isProduction: cfg.isProduction,
      gcpProjectId: cfg.gcpProjectId || DEFAULT_GCP_PROJECT_ID,
      gcpRegion: cfg.gcpRegion || DEFAULT_GCP_REGION,
      expectedSourceServiceAccount: cfg.runtimeServiceAccount || DEFAULT_RUNTIME_SERVICE_ACCOUNT,
      configuredTargetServiceAccount: targetSa,
      targetServiceAccount: targetSa,
      targetMatchesCanonical:
        Boolean(targetSa) && targetSa!.toLowerCase() === CANONICAL_IMPERSONATED_GEMINI_SA.toLowerCase(),
      tokenLifetimeSeconds: this.tokenLifetimeSeconds,
      cachedCredentialEntries: this.credentialCache.size,
      cachedGenAiClients: this.genAiClientCache.size,
      staticKeyUsed: false,
      fallbackAllowedInProduction: false
    };
  }

  /**
   * Executes an end-to-end authentication chain verification (source ADC identity check,
   * target service account validation, and short-lived impersonated access token minting).
   */
  async verifyProductionAuthChain(
    env: NodeJS.ProcessEnv = process.env
  ): Promise<ProductionAuthChainVerificationResult> {
    const startedAt = this.nowFn();
    const runtimeConfig = resolveGeminiRuntimeConfig(env);
    const expectedSourceSa = runtimeConfig.runtimeServiceAccount;

    if (runtimeConfig.isProduction && runtimeConfig.authMode !== 'vertex_ai_impersonated') {
      return {
        verified: false,
        authMode: runtimeConfig.authMode,
        sourceServiceAccount: null,
        expectedSourceServiceAccount: expectedSourceSa,
        targetServiceAccount: runtimeConfig.impersonatedServiceAccount ?? null,
        gcpProjectId: runtimeConfig.gcpProjectId,
        gcpRegion: runtimeConfig.gcpRegion,
        tokenObtained: false,
        tokenExpiresAt: null,
        latencyMs: Math.max(0, this.nowFn() - startedAt),
        failureCategory: 'production_impersonation_required',
        message: 'Production requires AI_IMPERSONATED_SERVICE_ACCOUNT for Vertex AI impersonation.'
      };
    }

    if (runtimeConfig.authMode === 'unconfigured') {
      return {
        verified: false,
        authMode: 'unconfigured',
        sourceServiceAccount: null,
        expectedSourceServiceAccount: expectedSourceSa,
        targetServiceAccount: null,
        gcpProjectId: runtimeConfig.gcpProjectId,
        gcpRegion: runtimeConfig.gcpRegion,
        tokenObtained: false,
        tokenExpiresAt: null,
        latencyMs: Math.max(0, this.nowFn() - startedAt),
        failureCategory: 'unconfigured',
        message: 'Gemini credentials are not configured.'
      };
    }

    if (runtimeConfig.authMode !== 'vertex_ai_impersonated') {
      return {
        verified: true,
        authMode: runtimeConfig.authMode,
        sourceServiceAccount: null,
        expectedSourceServiceAccount: expectedSourceSa,
        targetServiceAccount: null,
        gcpProjectId: runtimeConfig.gcpProjectId,
        gcpRegion: runtimeConfig.gcpRegion,
        tokenObtained: false,
        tokenExpiresAt: null,
        latencyMs: Math.max(0, this.nowFn() - startedAt),
        failureCategory: 'none',
        message: `Non-production local auth mode '${runtimeConfig.authMode}' active.`
      };
    }

    try {
      const targetSa = this.resolveTargetServiceAccount(env);
      const bundle = await this.getImpersonatedCredentials(env);
      const tokenInfo = await this.refreshImpersonatedAccessToken(env);
      const observedSourceSa = bundle.sourceServiceAccount || null;
      return {
        verified: true,
        authMode: 'vertex_ai_impersonated',
        sourceServiceAccount: observedSourceSa,
        expectedSourceServiceAccount: expectedSourceSa,
        targetServiceAccount: targetSa,
        gcpProjectId: runtimeConfig.gcpProjectId,
        gcpRegion: runtimeConfig.gcpRegion,
        tokenObtained: Boolean(tokenInfo.token),
        tokenExpiresAt: tokenInfo.expiresAt,
        latencyMs: Math.max(0, this.nowFn() - startedAt),
        failureCategory: 'none',
        message: `Impersonated short-lived Vertex AI credential verified for target '${targetSa}'.`
      };
    } catch (err) {
      const impErr = err instanceof GeminiImpersonationError ? err : null;
      let failureCategory: ProductionAuthChainVerificationResult['failureCategory'] = 'transient_iam_error';
      if (impErr) {
        switch (impErr.code) {
          case 'PRODUCTION_IMPERSONATION_REQUIRED':
            failureCategory = 'production_impersonation_required';
            break;
          case 'MISSING_TARGET_IDENTITY':
          case 'INVALID_TARGET_IDENTITY':
            failureCategory = 'invalid_target_identity';
            break;
          case 'SOURCE_IDENTITY_MISMATCH':
            failureCategory = 'invalid_source_identity';
            break;
          case 'SOURCE_ADC_UNAVAILABLE':
            failureCategory = 'source_adc_unavailable';
            break;
          case 'IMPERSONATION_PERMISSION_DENIED':
            failureCategory = 'iam_permission_denied';
            break;
          default:
            failureCategory = 'transient_iam_error';
        }
      }
      return {
        verified: false,
        authMode: runtimeConfig.authMode,
        sourceServiceAccount: null,
        expectedSourceServiceAccount: expectedSourceSa,
        targetServiceAccount: runtimeConfig.impersonatedServiceAccount ?? null,
        gcpProjectId: runtimeConfig.gcpProjectId,
        gcpRegion: runtimeConfig.gcpRegion,
        tokenObtained: false,
        tokenExpiresAt: null,
        latencyMs: Math.max(0, this.nowFn() - startedAt),
        failureCategory,
        message: err instanceof Error ? err.message : String(err)
      };
    }
  }

  getCredentialLifecycleMetrics(): CredentialLifecycleMetrics {
    return {
      cachedCredentialEntries: this.credentialCache.size,
      cachedGenAiClients: this.genAiClientCache.size,
      tokenAcquisitionSuccessCount: this.tokenAcquisitionSuccessCount,
      tokenRefreshCount: this.tokenRefreshCount,
      transientRetryCount: this.transientRetryCount,
      revocationEvictionCount: this.revocationEvictionCount,
      lastTokenObtainedAt: this.lastTokenObtainedAt,
      lastTokenExpiryAt: this.lastTokenExpiryAt,
      lastInvalidatedAt: this.lastInvalidatedAt,
      lastInvalidationReason: this.lastInvalidationReason,
      lastErrorCode: this.lastErrorCode
    };
  }

  /** Clears cached credentials and SDK clients (intended for tests or credential rotation). */
  resetCache(): void {
    this.credentialCache.clear();
    this.genAiClientCache.clear();
    this.inFlightTokenRefresh.clear();
  }
}

export function buildVertexImpersonationDiagnostics(
  env: NodeJS.ProcessEnv = process.env
): ImpersonationDiagnostics {
  return defaultGeminiCredentialProvider.getDiagnostics(env);
}

export const defaultGeminiCredentialProvider = new ImpersonatedGeminiCredentialProvider();
