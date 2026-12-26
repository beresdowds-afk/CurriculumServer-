import type { AiAuthMode, AiProviderId, AiTokenUsageSummary } from '../../packages/shared-types/src/aiGatewayContracts';
import {
  defaultGeminiCredentialProvider,
  GeminiImpersonationError,
  isPermissionDeniedError,
  type ImpersonatedGeminiCredentialProvider,
  type ProductionAuthChainVerificationResult
} from './impersonatedGeminiCredentials';
import {
  estimateGeminiUsageCostUsd,
  resolveGeminiRuntimeConfig,
  shouldOmitSamplingParamsForModel,
  validateRegisteredGeminiModel,
  type GeminiRuntimeConfig
} from './modelConfig';
import { AiGatewayError, type AiProviderCallParams, type AiProviderCallResult } from './types';

export interface GeminiRawResponse {
  text?: string;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

export interface GeminiGenerateContentParams {
  runtimeConfig?: GeminiRuntimeConfig;
  model: string;
  systemInstruction?: string;
  contents: string;
  temperature?: number;
  responseMimeType?: 'application/json' | 'text/plain';
  responseSchema?: unknown;
  maxOutputTokens?: number;
  config?: Record<string, unknown>;
}

export interface GeminiSdkTransport {
  generateContent(
    cfg: GeminiRuntimeConfig,
    params: Omit<GeminiGenerateContentParams, 'runtimeConfig'>
  ): Promise<GeminiRawResponse>;
}

/** Backwards-compatible alias used across existing test suites. */
export type GeminiTransport = GeminiSdkTransport;

export interface GeminiProviderProbeResult {
  readonly healthy: boolean;
  readonly failureCategory:
    | 'none'
    | 'unconfigured'
    | 'circuit_breaker_open'
    | 'auth_impersonation_failed'
    | 'provider_unavailable'
    | 'model_unavailable';
  readonly authMode: AiAuthMode;
  readonly circuitOpen: boolean;
  readonly consecutiveFailures: number;
  readonly authVerification: ProductionAuthChainVerificationResult;
  readonly probedModel: string;
  readonly liveInferenceProbed: boolean;
  readonly latencyMs: number;
  readonly message: string;
  readonly checkedAt: string;
}

export function createDefaultGeminiTransport(
  credentialProvider: ImpersonatedGeminiCredentialProvider = defaultGeminiCredentialProvider,
  getEnv: () => NodeJS.ProcessEnv = () => process.env
): GeminiSdkTransport {
  return {
    async generateContent(
      cfg: GeminiRuntimeConfig,
      rawParams: Omit<GeminiGenerateContentParams, 'runtimeConfig'>
    ) {
      const params: GeminiGenerateContentParams = { ...rawParams, runtimeConfig: cfg };
      const effectiveCfg = cfg || resolveGeminiRuntimeConfig(getEnv());

      if (effectiveCfg.authMode === 'unconfigured') {
        throw new AiGatewayError(
          'PROVIDER_UNAVAILABLE',
          cfg.isProduction
            ? 'Production Gemini authentication requires Vertex AI service-account impersonation (AI_IMPERSONATED_SERVICE_ACCOUNT); fallback to GEMINI_API_KEY or direct ADC is prohibited.'
            : 'GEMINI_API_KEY is not configured and Google Cloud Vertex AI credentials are not configured.',
          503
        );
      }

      let client;
      try {
        const resolved = await credentialProvider.getGenAiClient(getEnv());
        client = resolved.client;
      } catch (err) {
        if (err instanceof GeminiImpersonationError) {
          throw new AiGatewayError('PROVIDER_UNAVAILABLE', err.message, err.httpStatus, {
            impersonationErrorCode: err.code
          });
        }
        throw err;
      }

      const config: Record<string, unknown> = {
        systemInstruction: params.systemInstruction,
        maxOutputTokens: params.maxOutputTokens ?? cfg.maxOutputTokens
      };
      // Gemini 4 / Gemini Helium reject temperature/top_p/top_k overrides on Vertex AI
      if (!shouldOmitSamplingParamsForModel(params.model) && params.temperature !== undefined) {
        config.temperature = params.temperature;
      }
      if (params.responseMimeType === 'application/json') {
        config.responseMimeType = 'application/json';
      }
      if (params.responseSchema) {
        config.responseSchema = params.responseSchema;
      }

      try {
        const response = await client.models.generateContent({
          model: params.model,
          contents: params.contents,
          config
        });

        return {
          text: response.text,
          usageMetadata: response.usageMetadata
        };
      } catch (err) {
        // Evict cached impersonated credentials immediately if Vertex AI rejects the token (revocation/expiry)
        credentialProvider.handleProviderAuthFailure(err);
        throw err;
      }
    }
  };
}

function isNonRetryableProviderError(err: unknown): boolean {
  if (err instanceof GeminiImpersonationError) {
    return !err.retryable;
  }
  if (err instanceof AiGatewayError) {
    return err.httpStatus >= 400 && err.httpStatus < 500;
  }
  if (isPermissionDeniedError(err)) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED|400 Bad Request|401 Unauthorized|403 Forbidden|GEMINI_API_KEY is not configured|serviceAccountTokenCreator|INVALID_ARGUMENT/i.test(
    message
  );
}

function extractAuthenticUsage(
  modelId: string,
  meta?: GeminiRawResponse['usageMetadata'],
  overrideRates?: {
    estimatedCostPer1kInputUsd?: number | null;
    estimatedCostPer1kOutputUsd?: number | null;
  }
): AiTokenUsageSummary {
  const promptTokens =
    typeof meta?.promptTokenCount === 'number' && Number.isFinite(meta.promptTokenCount)
      ? Math.max(0, Math.floor(meta.promptTokenCount))
      : null;
  const candidatesTokens =
    typeof meta?.candidatesTokenCount === 'number' && Number.isFinite(meta.candidatesTokenCount)
      ? Math.max(0, Math.floor(meta.candidatesTokenCount))
      : null;
  const totalTokens =
    typeof meta?.totalTokenCount === 'number' && Number.isFinite(meta.totalTokenCount)
      ? Math.max(0, Math.floor(meta.totalTokenCount))
      : promptTokens !== null && candidatesTokens !== null
      ? promptTokens + candidatesTokens
      : null;

  const costEstimate = estimateGeminiUsageCostUsd(modelId, promptTokens, candidatesTokens, overrideRates);

  return {
    promptTokens,
    candidatesTokens,
    totalTokens,
    // Vertex AI usageMetadata does not include verified Google Cloud Billing USD cost.
    // Keep costMetadataAvailable=false and estimatedCostUsd=null in the raw response envelope;
    // model-rate cost estimates are attached separately for accounting & BigQuery reconciliation.
    costMetadataAvailable: false,
    estimatedCostUsd: null,
    ...(costEstimate.estimatedCostUsd !== null
      ? {
          estimatedModelCostUsd: costEstimate.estimatedCostUsd,
          costBasis: costEstimate.costBasis,
          pricingVersion: costEstimate.pricingVersion
        }
      : {})
  } as AiTokenUsageSummary;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new AiGatewayError(
          'PROVIDER_TIMEOUT',
          `Gemini AI provider timed out after ${timeoutMs}ms.`,
          504,
          { timeoutMs }
        )
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface GeminiProviderAdapterOptions {
  transport?: GeminiSdkTransport;
  credentialProvider?: ImpersonatedGeminiCredentialProvider;
  env?: NodeJS.ProcessEnv;
  getEnv?: () => NodeJS.ProcessEnv;
  circuitFailureThreshold?: number;
  circuitResetMs?: number;
  retryBaseDelayMs?: number;
  maxResponseChars?: number;
}

/**
 * Resilient Google Gemini provider adapter featuring:
 *  - Model Capability Registry enforcement (rejects deprecated/unregistered models)
 *  - Bounded timeouts per attempt
 *  - Exponential backoff retries on transient failures (never retries permanent auth/4xx errors)
 *  - Optional governed fallback model execution on transient primary model failure
 *  - Automatic credential eviction on Vertex AI 401/403 revocation responses
 *  - Circuit breaker preventing cascading failure under provider outages
 *  - Authentic usageMetadata extraction + separate estimated cost calculation
 *  - Authenticated health probe distinguishing auth vs provider vs circuit failures
 */
export class GeminiProviderAdapter {
  public readonly providerId: AiProviderId = 'GOOGLE_GEMINI';
  private readonly transport: GeminiSdkTransport;
  private readonly credentialProvider: ImpersonatedGeminiCredentialProvider;
  private readonly getEnvFn: () => NodeJS.ProcessEnv;
  private readonly circuitFailureThreshold: number;
  private readonly circuitResetMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly explicitMaxResponseChars?: number;

  private consecutiveFailures = 0;
  private circuitOpenedAt: number | null = null;

  constructor(
    optionsOrTransport: GeminiProviderAdapterOptions | GeminiSdkTransport = {},
    legacyGetEnv?: () => NodeJS.ProcessEnv,
    legacyCircuitOptions?: { failureThreshold?: number; cooldownMs?: number }
  ) {
    const isLegacyTransport =
      typeof (optionsOrTransport as GeminiSdkTransport)?.generateContent === 'function';
    const opts: GeminiProviderAdapterOptions = isLegacyTransport
      ? {
          transport: optionsOrTransport as GeminiSdkTransport,
          getEnv: legacyGetEnv,
          circuitFailureThreshold: legacyCircuitOptions?.failureThreshold,
          circuitResetMs: legacyCircuitOptions?.cooldownMs
        }
      : (optionsOrTransport as GeminiProviderAdapterOptions);

    this.credentialProvider = opts.credentialProvider || defaultGeminiCredentialProvider;
    this.getEnvFn = opts.getEnv || (() => opts.env || process.env);
    this.transport =
      opts.transport || createDefaultGeminiTransport(this.credentialProvider, this.getEnvFn);
    this.circuitFailureThreshold = Math.max(2, opts.circuitFailureThreshold ?? 5);
    this.circuitResetMs = Math.max(5000, opts.circuitResetMs ?? 30_000);
    this.retryBaseDelayMs = Math.max(20, opts.retryBaseDelayMs ?? 250);
    this.explicitMaxResponseChars = opts.maxResponseChars;
  }

  private resolveMaxResponseChars(): number {
    if (this.explicitMaxResponseChars !== undefined) {
      return Math.max(200, this.explicitMaxResponseChars);
    }
    const envVal = Number(this.getEnvFn().AI_GATEWAY_MAX_RESPONSE_CHARS);
    if (Number.isFinite(envVal) && envVal >= 200) {
      return Math.floor(envVal);
    }
    return 250_000;
  }

  getRuntimeConfig(): GeminiRuntimeConfig {
    return resolveGeminiRuntimeConfig(this.getEnvFn());
  }

  getAuthMode(): AiAuthMode {
    return this.getRuntimeConfig().authMode;
  }

  isCircuitOpen(now = Date.now()): boolean {
    if (this.circuitOpenedAt === null) return false;
    if (now - this.circuitOpenedAt >= this.circuitResetMs) {
      this.circuitOpenedAt = null;
      this.consecutiveFailures = Math.max(0, this.circuitFailureThreshold - 1);
      return false;
    }
    return true;
  }

  getCircuitStatus(): { open: boolean; consecutiveFailures: number; resetMs: number } {
    return {
      open: this.isCircuitOpen(),
      consecutiveFailures: this.consecutiveFailures,
      resetMs: this.circuitResetMs
    };
  }

  getCircuitBreakerState(): { state: 'closed' | 'open'; consecutiveFailures: number; resetMs: number } {
    const status = this.getCircuitStatus();
    return {
      state: status.open ? 'open' : 'closed',
      consecutiveFailures: status.consecutiveFailures,
      resetMs: status.resetMs
    };
  }

  resetCircuit(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenedAt = null;
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenedAt = null;
  }

  private recordFailure(): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.circuitFailureThreshold) {
      this.circuitOpenedAt = Date.now();
    }
  }

  private invokeTransport(
    runtimeConfig: GeminiRuntimeConfig,
    params: GeminiGenerateContentParams
  ): Promise<GeminiRawResponse> {
    return this.transport.generateContent(runtimeConfig, params);
  }

  async probeHealth(options?: {
    liveInferenceProbe?: boolean;
    modelId?: string;
    disabledModels?: readonly string[];
  }): Promise<GeminiProviderProbeResult> {
    const startedAt = Date.now();
    const env = this.getEnvFn();
    const runtimeConfig = resolveGeminiRuntimeConfig(env);
    const probedModel = options?.modelId || runtimeConfig.defaultModels.fast;
    const checkedAt = new Date().toISOString();

    const authVerification = await this.credentialProvider.verifyProductionAuthChain(env);

    if (runtimeConfig.authMode === 'unconfigured') {
      return {
        healthy: false,
        failureCategory: 'unconfigured',
        authMode: runtimeConfig.authMode,
        circuitOpen: this.isCircuitOpen(),
        consecutiveFailures: this.consecutiveFailures,
        authVerification,
        probedModel,
        liveInferenceProbed: false,
        latencyMs: Date.now() - startedAt,
        message: authVerification.message,
        checkedAt
      };
    }

    if (!authVerification.verified) {
      return {
        healthy: false,
        failureCategory: 'auth_impersonation_failed',
        authMode: runtimeConfig.authMode,
        circuitOpen: this.isCircuitOpen(),
        consecutiveFailures: this.consecutiveFailures,
        authVerification,
        probedModel,
        liveInferenceProbed: false,
        latencyMs: Date.now() - startedAt,
        message: authVerification.message,
        checkedAt
      };
    }

    const modelValidation = validateRegisteredGeminiModel(probedModel, {
      disabledModels: options?.disabledModels,
      gcpRegion: runtimeConfig.gcpRegion
    });
    if (!modelValidation.valid) {
      return {
        healthy: false,
        failureCategory: 'model_unavailable',
        authMode: runtimeConfig.authMode,
        circuitOpen: this.isCircuitOpen(),
        consecutiveFailures: this.consecutiveFailures,
        authVerification,
        probedModel,
        liveInferenceProbed: false,
        latencyMs: Date.now() - startedAt,
        message: modelValidation.reason,
        checkedAt
      };
    }

    if (this.isCircuitOpen()) {
      return {
        healthy: false,
        failureCategory: 'circuit_breaker_open',
        authMode: runtimeConfig.authMode,
        circuitOpen: true,
        consecutiveFailures: this.consecutiveFailures,
        authVerification,
        probedModel,
        liveInferenceProbed: false,
        latencyMs: Date.now() - startedAt,
        message: 'Gemini provider circuit breaker is currently open after repeated provider failures.',
        checkedAt
      };
    }

    if (options?.liveInferenceProbe) {
      try {
        await withTimeout(
          this.invokeTransport(runtimeConfig, {
            model: probedModel,
            systemInstruction: 'Respond with OK.',
            contents: 'Health probe: reply with OK.',
            temperature: 0,
            responseMimeType: 'text/plain',
            maxOutputTokens: 16
          }),
          Math.min(runtimeConfig.timeoutMs, 15_000)
        );
        this.recordSuccess();
        return {
          healthy: true,
          failureCategory: 'none',
          authMode: runtimeConfig.authMode,
          circuitOpen: false,
          consecutiveFailures: this.consecutiveFailures,
          authVerification,
          probedModel,
          liveInferenceProbed: true,
          latencyMs: Date.now() - startedAt,
          message: `Authenticated Vertex AI live inference probe succeeded using model '${probedModel}'.`,
          checkedAt
        };
      } catch (err) {
        const isAuthErr = isPermissionDeniedError(err) || err instanceof GeminiImpersonationError;
        return {
          healthy: false,
          failureCategory: isAuthErr ? 'auth_impersonation_failed' : 'provider_unavailable',
          authMode: runtimeConfig.authMode,
          circuitOpen: this.isCircuitOpen(),
          consecutiveFailures: this.consecutiveFailures,
          authVerification,
          probedModel,
          liveInferenceProbed: true,
          latencyMs: Date.now() - startedAt,
          message: err instanceof Error ? err.message : String(err),
          checkedAt
        };
      }
    }

    return {
      healthy: true,
      failureCategory: 'none',
      authMode: runtimeConfig.authMode,
      circuitOpen: false,
      consecutiveFailures: this.consecutiveFailures,
      authVerification,
      probedModel,
      liveInferenceProbed: false,
      latencyMs: Date.now() - startedAt,
      message: authVerification.message,
      checkedAt
    };
  }

  async generate(
    params: AiProviderCallParams & {
      fallbackModelId?: string | null;
      disabledModels?: readonly string[];
      overrideCostRates?: {
        estimatedCostPer1kInputUsd?: number | null;
        estimatedCostPer1kOutputUsd?: number | null;
      };
    }
  ): Promise<AiProviderCallResult & { effectiveModelId?: string; fallbackUsed?: boolean }> {
    const runtimeConfig = this.getRuntimeConfig();
    if (runtimeConfig.authMode === 'unconfigured') {
      throw new AiGatewayError(
        'PROVIDER_UNAVAILABLE',
        runtimeConfig.isProduction
          ? 'Production Gemini authentication requires Vertex AI service-account impersonation (AI_IMPERSONATED_SERVICE_ACCOUNT); fallback to GEMINI_API_KEY or direct ADC is prohibited.'
          : 'GEMINI_API_KEY is not configured and Google Cloud Vertex AI ADC environment is not configured.',
        503
      );
    }

    const primaryCheck = validateRegisteredGeminiModel(params.modelId, {
      disabledModels: params.disabledModels,
      gcpRegion: runtimeConfig.gcpRegion
    });
    if (!primaryCheck.valid) {
      throw new AiGatewayError('PROVIDER_UNAVAILABLE', primaryCheck.reason, 503, {
        modelId: params.modelId,
        modelStatus: primaryCheck.status
      });
    }

    if (this.isCircuitOpen()) {
      throw new AiGatewayError(
        'PROVIDER_UNAVAILABLE',
        'Central AI Gateway temporarily halted Gemini requests due to repeated upstream failures. Retry shortly.',
        503,
        { circuitBreakerState: 'open', consecutiveFailures: this.consecutiveFailures }
      );
    }

    const modelsToTry: string[] = [params.modelId];
    if (
      params.fallbackModelId &&
      params.fallbackModelId.trim().toLowerCase() !== params.modelId.trim().toLowerCase()
    ) {
      const fbCheck = validateRegisteredGeminiModel(params.fallbackModelId, {
        disabledModels: params.disabledModels,
        gcpRegion: runtimeConfig.gcpRegion
      });
      if (fbCheck.valid) {
        modelsToTry.push(fbCheck.descriptor.modelId);
      }
    }

    const maxResponseChars = this.resolveMaxResponseChars();
    const startedAt = Date.now();
    let totalAttempts = 0;
    let lastError: unknown = null;

    for (let modelIdx = 0; modelIdx < modelsToTry.length; modelIdx += 1) {
      const activeModel = modelsToTry[modelIdx];
      const maxAttempts = modelIdx === 0 ? Math.max(1, params.maxRetries) : 1;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        totalAttempts += 1;
        try {
          const raw = await withTimeout(
            this.invokeTransport(runtimeConfig, {
              model: activeModel,
              systemInstruction: params.systemInstruction,
              contents: params.contents,
              temperature: params.temperature,
              responseMimeType: params.responseMimeType,
              responseSchema: params.responseSchema,
              maxOutputTokens: runtimeConfig.maxOutputTokens
            }),
            params.timeoutMs
          );

          const rawText = (raw.text || '').trim();
          if (!rawText) {
            throw new AiGatewayError(
              'INVALID_AI_RESPONSE',
              'Gemini AI provider returned an empty response body.',
              502
            );
          }
          if (rawText.length > maxResponseChars) {
            throw new AiGatewayError(
              'INVALID_AI_RESPONSE',
              `Gemini AI provider response exceeded maximum safe payload size (${maxResponseChars} chars).`,
              502,
              { maxResponseChars, receivedChars: rawText.length }
            );
          }

          this.recordSuccess();
          return {
            rawText,
            modelId: activeModel,
            authMode: runtimeConfig.authMode,
            usage: extractAuthenticUsage(activeModel, raw.usageMetadata, params.overrideCostRates),
            attemptCount: totalAttempts,
            latencyMs: Date.now() - startedAt,
            effectiveModelId: activeModel,
            fallbackUsed: modelIdx > 0
          };
        } catch (err) {
          lastError = err;

          if (err instanceof AiGatewayError && err.code === 'INVALID_AI_RESPONSE') {
            throw err;
          }

          if (isNonRetryableProviderError(err)) {
            this.recordFailure();
            const message = err instanceof Error ? err.message : String(err);
            throw new AiGatewayError(
              'PROVIDER_UNAVAILABLE',
              `Gemini provider rejected request: ${message}`,
              503,
              { attemptCount: totalAttempts, modelId: activeModel }
            );
          }

          if (attempt < maxAttempts) {
            const backoffMs = this.retryBaseDelayMs * Math.pow(2, attempt - 1);
            await new Promise(resolve => setTimeout(resolve, backoffMs));
          }
        }
      }
    }

    this.recordFailure();

    if (lastError instanceof AiGatewayError) {
      throw new AiGatewayError(lastError.code, lastError.message, lastError.httpStatus, {
        ...(lastError.details || {}),
        attemptCount: totalAttempts
      });
    }

    throw new AiGatewayError(
      'PROVIDER_ERROR',
      `Gemini provider failed after ${totalAttempts} attempt(s): ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
      502,
      { attemptCount: totalAttempts }
    );
  }
}

/** Backwards-compatible alias used across existing routes & test suites. */
export const GoogleGeminiProviderAdapter = GeminiProviderAdapter;
