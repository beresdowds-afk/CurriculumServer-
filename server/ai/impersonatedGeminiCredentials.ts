/**
 * Centralized Backend Gemini / Vertex AI Service-Account Impersonation Provider
 *
 * Authoritative Identity Chain (Production):
 *   unified-backend (Cloud Run)
 *     -> backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com (ADC source identity)
 *     -> IAM Credentials API generateAccessToken (via existing roles/iam.serviceAccountTokenCreator)
 *     -> ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com (existing roles/aiplatform.user)
 *     -> Vertex AI Gemini API
 *
 * Security Invariants:
 *  - Zero static service-account JSON keys or private-key env variables.
 *  - Zero manual access-token persistence; short-lived tokens are refreshed automatically
 *    by `google-auth-library`'s `Impersonated` client.
 *  - Fails closed in production if target identity is missing/invalid, source identity is not
 *    `backend-runtime`, or IAM impersonation fails.
 *  - Never silently falls back to direct runtime ADC or `GEMINI_API_KEY` in production.
 *  - Verified compatible with `@google/genai@3.4.0` (`googleAuthOptions.authClient`) and
 *    `google-auth-library@10.9.1` (`GoogleAuth`, `Impersonated`).
 */

import { GoogleGenAI, type GoogleGenAIOptions } from '@google/genai';
import { GoogleAuth, Impersonated, type AuthClient, type ImpersonatedOptions } from 'google-auth-library';
import type { AiAuthMode } from '../../packages/shared-types/src/aiGatewayContracts';
import {
  CANONICAL_BACKEND_RUNTIME_SA,
  CANONICAL_IMPERSONATED_GEMINI_SA,
  isProductionRuntime,
  isValidGcpServiceAccountEmail,
  resolveGeminiRuntimeConfig,
  type GeminiRuntimeConfig
} from './modelConfig';

/**
 * Minimum OAuth 2.0 scope accepted by Vertex AI REST endpoints and strictly required by
 * `@google/genai@3.4.0` (`REQUIRED_VERTEX_AI_SCOPE` in `buildGoogleAuthOptions`).
 */
export const VERTEX_AI_OAUTH_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

/**
 * Short-lived impersonated access token lifetime (seconds).
 * IAM Credentials API default and maximum without org-policy override is 3600s;
 * `google-auth-library`'s `Impersonated` client refreshes automatically before expiry.
 */
export const DEFAULT_IMPERSONATED_TOKEN_LIFETIME_SECONDS = 3600;

const GCP_METADATA_SA_EMAIL_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email';

const DISALLOWED_IMPERSONATION_TARGETS = new Set<string>([
  'cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
  'cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
  'curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
  'vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com'
]);

export type GeminiImpersonationErrorCode =
  | 'MISSING_TARGET_IDENTITY'
  | 'INVALID_TARGET_IDENTITY'
  | 'SOURCE_IDENTITY_MISMATCH'
  | 'SOURCE_CREDENTIALS_UNAVAILABLE'
  | 'IMPERSONATION_PERMISSION_DENIED'
  | 'IMPERSONATION_FAILED'
  | 'PRODUCTION_FALLBACK_FORBIDDEN';

export class GeminiImpersonationError extends Error {
  readonly code: GeminiImpersonationErrorCode;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: GeminiImpersonationErrorCode,
    message: string,
    httpStatus = 503,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'GeminiImpersonationError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export interface ImpersonatedCredentialBundle {
  readonly authClient: AuthClient;
  readonly sourceServiceAccount: string | null;
  readonly targetServiceAccount: string;
  readonly scopes: readonly string[];
  readonly lifetimeSeconds: number;
}

export interface ImpersonatedGeminiDiagnostics {
  readonly authMode: AiAuthMode;
  readonly isProduction: boolean;
  readonly expectedSourceServiceAccount: string;
  readonly configuredTargetServiceAccount: string | null;
  readonly requiredScope: string;
  readonly cachedCredentialEntries: number;
  readonly cachedGenAiClients: number;
}

export interface ImpersonatedGeminiDependencies {
  /** Obtain ADC source AuthClient (defaults to `new GoogleAuth({ scopes: [VERTEX_AI_OAUTH_SCOPE] }).getClient()`). */
  getSourceClient?: (scopes: string[]) => Promise<AuthClient>;
  /** Resolve the Cloud Run / GCE metadata server default service-account email when not populated on the source client. */
  resolveMetadataServiceAccountEmail?: () => Promise<string | null>;
  /** Construct an Impersonated AuthClient (defaults to `new Impersonated(options)`). */
  createImpersonatedClient?: (options: ImpersonatedOptions) => AuthClient;
  /** Construct a GoogleGenAI SDK instance (defaults to `new GoogleGenAI(options)`). */
  createGoogleGenAi?: (options: GoogleGenAIOptions) => GoogleGenAI;
  /** Token lifetime in seconds (clamped safely to [300, 3600]). */
  lifetimeSeconds?: number;
}

function isPermissionDeniedError(err: unknown): boolean {
  const status =
    (err as { status?: number; code?: number | string; response?: { status?: number } })?.response?.status ??
    (err as { status?: number; code?: number | string })?.status ??
    (err as { code?: number | string })?.code;
  if (status === 403 || status === 401 || status === 'PERMISSION_DENIED' || status === 'UNAUTHENTICATED') {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /PERMISSION_DENIED|UNAUTHENTICATED|iam\.serviceAccounts\.getAccessToken|serviceAccountTokenCreator|403|401/i.test(
    message
  );
}

function extractClientEmailFromSourceClient(sourceClient: AuthClient): string | null {
  const candidate = sourceClient as unknown as {
    email?: unknown;
    serviceAccountEmail?: unknown;
    credentials?: { client_email?: unknown };
  };
  for (const raw of [candidate.email, candidate.serviceAccountEmail, candidate.credentials?.client_email]) {
    if (typeof raw === 'string' && raw.trim().includes('@')) {
      return raw.trim();
    }
  }
  return null;
}

async function defaultResolveMetadataServiceAccountEmail(): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetch(GCP_METADATA_SA_EMAIL_URL, {
      method: 'GET',
      headers: { 'Metadata-Flavor': 'Google' },
      signal: controller.signal
    });
    if (!res.ok) return null;
    const email = (await res.text()).trim();
    return email.includes('@') ? email : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function clampLifetimeSeconds(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_IMPERSONATED_TOKEN_LIFETIME_SECONDS;
  }
  return Math.max(300, Math.min(3600, Math.floor(value)));
}

export class ImpersonatedGeminiCredentialProvider {
  private readonly getSourceClientFn: (scopes: string[]) => Promise<AuthClient>;
  private readonly resolveMetadataEmailFn: () => Promise<string | null>;
  private readonly createImpersonatedClientFn: (options: ImpersonatedOptions) => AuthClient;
  private readonly createGoogleGenAiFn: (options: GoogleGenAIOptions) => GoogleGenAI;
  private readonly lifetimeSeconds: number;

  private readonly credentialCache = new Map<string, Promise<ImpersonatedCredentialBundle>>();
  private readonly genAiClientCache = new Map<string, Promise<GoogleGenAI>>();

  constructor(deps: ImpersonatedGeminiDependencies = {}) {
    this.getSourceClientFn =
      deps.getSourceClient ??
      (async (scopes: string[]) => {
        const googleAuth = new GoogleAuth({ scopes });
        return googleAuth.getClient();
      });
    this.resolveMetadataEmailFn =
      deps.resolveMetadataServiceAccountEmail ?? defaultResolveMetadataServiceAccountEmail;
    this.createImpersonatedClientFn =
      deps.createImpersonatedClient ?? ((options: ImpersonatedOptions) => new Impersonated(options));
    this.createGoogleGenAiFn =
      deps.createGoogleGenAi ?? ((options: GoogleGenAIOptions) => new GoogleGenAI(options));
    this.lifetimeSeconds = clampLifetimeSeconds(deps.lifetimeSeconds);
  }

  /**
   * Resolve and validate the target impersonated Gemini service account from environment.
   * Rejects missing, malformed, or disallowed (frontend / CI / legacy) target identities.
   */
  resolveTargetServiceAccount(env: NodeJS.ProcessEnv = process.env): string {
    const rawTarget = (env.AI_IMPERSONATED_SERVICE_ACCOUNT || '').trim();
    if (!rawTarget) {
      throw new GeminiImpersonationError(
        'MISSING_TARGET_IDENTITY',
        `AI_IMPERSONATED_SERVICE_ACCOUNT is required for Vertex AI service-account impersonation (expected '${CANONICAL_IMPERSONATED_GEMINI_SA}').`,
        503,
        { expectedEnvVar: 'AI_IMPERSONATED_SERVICE_ACCOUNT' }
      );
    }

    if (!isValidGcpServiceAccountEmail(rawTarget)) {
      throw new GeminiImpersonationError(
        'INVALID_TARGET_IDENTITY',
        'AI_IMPERSONATED_SERVICE_ACCOUNT must be a valid Google Cloud service-account email.',
        503,
        { expectedEnvVar: 'AI_IMPERSONATED_SERVICE_ACCOUNT' }
      );
    }

    if (DISALLOWED_IMPERSONATION_TARGETS.has(rawTarget.toLowerCase())) {
      throw new GeminiImpersonationError(
        'INVALID_TARGET_IDENTITY',
        `Service account '${rawTarget}' is prohibited as a Vertex AI impersonation target.`,
        503,
        { targetServiceAccount: rawTarget }
      );
    }

    return rawTarget;
  }

  /**
   * Obtain (and safely cache) short-lived impersonated credentials for Vertex AI.
   * Verifies that production source ADC identity equals `backend-runtime`, validates
   * impersonation authorization immediately, and never manually stores access tokens.
   */
  async getImpersonatedCredentials(
    env: NodeJS.ProcessEnv = process.env
  ): Promise<ImpersonatedCredentialBundle> {
    const production = isProductionRuntime(env);
    const targetPrincipal = this.resolveTargetServiceAccount(env);
    const expectedSourceSa = (env.AI_RUNTIME_SERVICE_ACCOUNT || CANONICAL_BACKEND_RUNTIME_SA).trim();
    const cacheKey = `${production ? 'prod' : 'nonprod'}::${expectedSourceSa.toLowerCase()}::${targetPrincipal.toLowerCase()}`;

    const existing = this.credentialCache.get(cacheKey);
    if (existing) {
      return existing;
    }

    const pending = this.buildImpersonatedCredentialBundle({
      production,
      expectedSourceSa,
      targetPrincipal
    }).catch(err => {
      // Evict failed promise immediately so transient IAM/metadata issues can recover cleanly.
      this.credentialCache.delete(cacheKey);
      throw err;
    });

    this.credentialCache.set(cacheKey, pending);
    return pending;
  }

  private async buildImpersonatedCredentialBundle(params: {
    production: boolean;
    expectedSourceSa: string;
    targetPrincipal: string;
  }): Promise<ImpersonatedCredentialBundle> {
    const scopes = [VERTEX_AI_OAUTH_SCOPE];

    let sourceClient: AuthClient;
    try {
      sourceClient = await this.getSourceClientFn(scopes);
    } catch (err) {
      throw new GeminiImpersonationError(
        'SOURCE_CREDENTIALS_UNAVAILABLE',
        `Unable to obtain Google Application Default Credentials for source identity '${params.expectedSourceSa}'.`,
        503,
        {
          expectedSourceServiceAccount: params.expectedSourceSa,
          cause: err instanceof Error ? err.message : String(err)
        }
      );
    }

    let sourceEmail = extractClientEmailFromSourceClient(sourceClient);
    if (!sourceEmail) {
      sourceEmail = await this.resolveMetadataEmailFn();
    }

    if (params.production) {
      if (!sourceEmail || sourceEmail.toLowerCase() !== params.expectedSourceSa.toLowerCase()) {
        throw new GeminiImpersonationError(
          'SOURCE_IDENTITY_MISMATCH',
          `Production Vertex AI impersonation requires ADC source identity '${params.expectedSourceSa}', but resolved '${sourceEmail || 'unknown'}'. Refusing to proceed.`,
          503,
          {
            expectedSourceServiceAccount: params.expectedSourceSa,
            resolvedSourceServiceAccount: sourceEmail || null
          }
        );
      }
    }

    const impersonatedClient = this.createImpersonatedClientFn({
      sourceClient,
      targetPrincipal: params.targetPrincipal,
      targetScopes: scopes,
      lifetime: this.lifetimeSeconds
    });

    // Fail closed immediately if IAM Credentials impersonation (roles/iam.serviceAccountTokenCreator)
    // is denied or unavailable, without storing or logging the returned token string.
    try {
      const tokenResponse = await impersonatedClient.getAccessToken();
      if (!tokenResponse || !tokenResponse.token) {
        throw new GeminiImpersonationError(
          'IMPERSONATION_FAILED',
          `IAM Credentials API returned an empty impersonated access token for '${params.targetPrincipal}'.`,
          503,
          { targetServiceAccount: params.targetPrincipal }
        );
      }
    } catch (err) {
      if (err instanceof GeminiImpersonationError) throw err;
      if (isPermissionDeniedError(err)) {
        throw new GeminiImpersonationError(
          'IMPERSONATION_PERMISSION_DENIED',
          `Service-account impersonation denied for target '${params.targetPrincipal}'. Confirm source identity '${params.expectedSourceSa}' holds roles/iam.serviceAccountTokenCreator on the target service account.`,
          503,
          {
            sourceServiceAccount: sourceEmail || params.expectedSourceSa,
            targetServiceAccount: params.targetPrincipal
          }
        );
      }
      throw new GeminiImpersonationError(
        'IMPERSONATION_FAILED',
        `Failed to acquire impersonated Vertex AI credentials for '${params.targetPrincipal}'.`,
        503,
        {
          sourceServiceAccount: sourceEmail || params.expectedSourceSa,
          targetServiceAccount: params.targetPrincipal
        }
      );
    }

    return {
      authClient: impersonatedClient,
      sourceServiceAccount: sourceEmail,
      targetServiceAccount: params.targetPrincipal,
      scopes,
      lifetimeSeconds: this.lifetimeSeconds
    };
  }

  /**
   * Authoritative GoogleGenAI client factory shared across all backend Gemini services
   * (Central AI Gateway, Assessment Generation, and Textbook Illustration Governance).
   *
   * Production enforces strict Vertex AI service-account impersonation with zero fallback
   * to direct runtime ADC or `GEMINI_API_KEY`.
   */
  async getGenAiClient(
    env: NodeJS.ProcessEnv = process.env,
    overrides?: { locationOverride?: string }
  ): Promise<{ client: GoogleGenAI; runtimeConfig: GeminiRuntimeConfig }> {
    const runtimeConfig = resolveGeminiRuntimeConfig(env);
    const effectiveLocation = (overrides?.locationOverride || runtimeConfig.gcpLocation).trim();

    if (runtimeConfig.isProduction) {
      if (runtimeConfig.authMode !== 'vertex_ai_impersonated') {
        const hasApiKey = Boolean((env.GEMINI_API_KEY || '').trim());
        throw new GeminiImpersonationError(
          hasApiKey ? 'PRODUCTION_FALLBACK_FORBIDDEN' : 'MISSING_TARGET_IDENTITY',
          hasApiKey
            ? 'Production Gemini authentication requires Vertex AI service-account impersonation via AI_IMPERSONATED_SERVICE_ACCOUNT; falling back to GEMINI_API_KEY or direct runtime ADC is prohibited in production.'
            : 'Production Gemini authentication requires AI_IMPERSONATED_SERVICE_ACCOUNT to be configured; falling back to direct runtime ADC is prohibited in production.',
          503,
          {
            authMode: runtimeConfig.authMode,
            isProduction: true
          }
        );
      }
    }

    if (runtimeConfig.authMode === 'unconfigured') {
      throw new GeminiImpersonationError(
        'MISSING_TARGET_IDENTITY',
        'Gemini credentials are not configured. Configure AI_IMPERSONATED_SERVICE_ACCOUNT for Vertex AI impersonation (or GEMINI_API_KEY in non-production local development).',
        503,
        { authMode: 'unconfigured', isProduction: runtimeConfig.isProduction }
      );
    }

    if (runtimeConfig.authMode === 'vertex_ai_impersonated') {
      const targetPrincipal = this.resolveTargetServiceAccount(env);
      const expectedSourceSa = runtimeConfig.runtimeServiceAccount;
      const clientKey = [
        'vertex_ai_impersonated',
        runtimeConfig.isProduction ? 'prod' : 'nonprod',
        expectedSourceSa.toLowerCase(),
        targetPrincipal.toLowerCase(),
        runtimeConfig.gcpProjectId,
        effectiveLocation
      ].join('::');

      let clientPromise = this.genAiClientCache.get(clientKey);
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
            },
            httpOptions: {
              headers: { 'User-Agent': 'aistudio-build' }
            }
          });
        })().catch(err => {
          this.genAiClientCache.delete(clientKey);
          throw err;
        });
        this.genAiClientCache.set(clientKey, clientPromise);
      }

      const client = await clientPromise;
      return { client, runtimeConfig };
    }

    // Non-production only paths below (production is guaranteed rejected above).
    if (runtimeConfig.authMode === 'api_key') {
      const client = this.createGoogleGenAiFn({
        apiKey: runtimeConfig.apiKey,
        httpOptions: {
          headers: { 'User-Agent': 'aistudio-build' }
        }
      });
      return { client, runtimeConfig };
    }

    // Non-production local developer ADC only (strictly unreachable in production).
    const client = this.createGoogleGenAiFn({
      vertexai: true,
      project: runtimeConfig.gcpProjectId,
      location: effectiveLocation,
      googleAuthOptions: {
        scopes: [VERTEX_AI_OAUTH_SCOPE]
      },
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' }
      }
    });
    return { client, runtimeConfig };
  }

  clearCache(): void {
    this.credentialCache.clear();
    this.genAiClientCache.clear();
  }

  getDiagnostics(env: NodeJS.ProcessEnv = process.env): ImpersonatedGeminiDiagnostics {
    const cfg = resolveGeminiRuntimeConfig(env);
    return {
      authMode: cfg.authMode,
      isProduction: cfg.isProduction,
      expectedSourceServiceAccount: cfg.runtimeServiceAccount,
      configuredTargetServiceAccount: cfg.impersonatedServiceAccount ?? null,
      requiredScope: VERTEX_AI_OAUTH_SCOPE,
      cachedCredentialEntries: this.credentialCache.size,
      cachedGenAiClients: this.genAiClientCache.size
    };
  }
}

export const defaultGeminiCredentialProvider = new ImpersonatedGeminiCredentialProvider();
