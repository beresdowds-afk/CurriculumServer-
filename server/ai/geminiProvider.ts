import type { AiAuthMode, AiProviderId, AiTokenUsageSummary } from '../../packages/shared-types/src/aiGatewayContracts';
import {
  defaultGeminiCredentialProvider,
  GeminiImpersonationError,
  type ImpersonatedGeminiCredentialProvider
} from './impersonatedGeminiCredentials';
import { resolveGeminiRuntimeConfig, type GeminiRuntimeConfig } from './modelConfig';
import { AiGatewayError, type AiProviderAdapter, type AiProviderGenerateInput, type AiProviderGenerateResult } from './types';

export interface GeminiRawResponse {
  text?: string;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

export interface GeminiTransport {
  generateContent(
    config: GeminiRuntimeConfig,
    params: {
      model: string;
      contents: string;
      config: {
        systemInstruction: string;
        temperature: number;
        responseMimeType?: string;
        responseSchema?: unknown;
      };
      signal?: AbortSignal;
    }
  ): Promise<GeminiRawResponse>;
}

export function createDefaultGeminiTransport(
  credentialProvider: ImpersonatedGeminiCredentialProvider = defaultGeminiCredentialProvider,
  getEnv: () => NodeJS.ProcessEnv = () => process.env
): GeminiTransport {
  return {
    async generateContent(runtimeCfg, params) {
      if (runtimeCfg.authMode === 'unconfigured') {
        throw new AiGatewayError(
          'PROVIDER_UNAVAILABLE',
          runtimeCfg.isProduction
            ? 'Production Gemini authentication requires AI_IMPERSONATED_SERVICE_ACCOUNT (Vertex AI service-account impersonation). Direct runtime ADC and API-key fallbacks are disabled in production.'
            : 'GEMINI_API_KEY is not configured and Google Cloud Vertex AI credentials are not configured.',
          503,
          { authMode: runtimeCfg.authMode }
        );
      }

      let client;
      try {
        const resolved = await credentialProvider.getGenAiClient(getEnv());
        client = resolved.client;
      } catch (err) {
        if (err instanceof GeminiImpersonationError) {
          throw new AiGatewayError('PROVIDER_UNAVAILABLE', err.message, err.httpStatus, {
            authMode: runtimeCfg.authMode,
            impersonationErrorCode: err.code
          });
        }
        throw err;
      }

      const isGemini4 = /^gemini-4/i.test(params.model.trim());
      const response = await client.models.generateContent({
        model: params.model,
        contents: params.contents,
        config: {
          systemInstruction: params.config.systemInstruction,
          ...(isGemini4 ? {} : { temperature: params.config.temperature }),
          ...(params.config.responseMimeType ? { responseMimeType: params.config.responseMimeType } : {}),
          ...(params.config.responseSchema ? { responseSchema: params.config.responseSchema } : {}),
          ...(params.signal ? { abortSignal: params.signal } : {})
        }
      });

      return {
        text: response.text,
        usageMetadata: response.usageMetadata as GeminiRawResponse['usageMetadata']
      };
    }
  };
}

function isNonRetryableProviderError(err: unknown): boolean {
  if (err instanceof GeminiImpersonationError) {
    return true;
  }
  if (err instanceof AiGatewayError) {
    return err.code === 'VALIDATION_ERROR' ||
      err.code === 'INVALID_AI_RESPONSE' ||
      err.code === 'PROVIDER_TIMEOUT' ||
      (err.code === 'PROVIDER_UNAVAILABLE' &&
        (err.details?.authMode === 'unconfigured' || Boolean(err.details?.impersonationErrorCode)));
  }
  const message = err instanceof Error ? err.message : String(err);
  return /API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED|400 Bad Request|401 Unauthorized|403 Forbidden|GEMINI_API_KEY is not configured|serviceAccountTokenCreator/i.test(message);
}

async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            new AiGatewayError(
              'PROVIDER_TIMEOUT',
              `Google Gemini provider timed out after ${timeoutMs}ms (${label}).`,
              504,
              { timeoutMs, label }
            )
          );
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function extractAuthenticUsage(meta?: GeminiRawResponse['usageMetadata']): AiTokenUsageSummary {
  if (!meta) {
    return {
      promptTokens: null,
      candidatesTokens: null,
      totalTokens: null,
      costMetadataAvailable: false,
      estimatedCostUsd: null
    };
  }
  const promptTokens = typeof meta.promptTokenCount === 'number' ? meta.promptTokenCount : null;
  const candidatesTokens = typeof meta.candidatesTokenCount === 'number' ? meta.candidatesTokenCount : null;
  const totalTokens = typeof meta.totalTokenCount === 'number'
    ? meta.totalTokenCount
    : (promptTokens !== null && candidatesTokens !== null ? promptTokens + candidatesTokens : null);

  return {
    promptTokens,
    candidatesTokens,
    totalTokens,
    costMetadataAvailable: false,
    estimatedCostUsd: null
  };
}

export interface CircuitBreakerSnapshot {
  state: 'closed' | 'open' | 'half_open';
  consecutiveFailures: number;
  failureThreshold: number;
  cooldownMs: number;
  openedAt: string | null;
  nextProbeAt: string | null;
}

export class GoogleGeminiProviderAdapter implements AiProviderAdapter {
  readonly providerId: AiProviderId = 'GOOGLE_GEMINI';
  private consecutiveFailures = 0;
  private circuitOpenedAtMs: number | null = null;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  private readonly transport: GeminiTransport;

  constructor(
    transport?: GeminiTransport,
    private readonly getEnv: () => NodeJS.ProcessEnv = () => process.env,
    circuitOptions?: {
      failureThreshold?: number;
      cooldownMs?: number;
      credentialProvider?: ImpersonatedGeminiCredentialProvider;
    }
  ) {
    this.transport =
      transport ??
      createDefaultGeminiTransport(
        circuitOptions?.credentialProvider ?? defaultGeminiCredentialProvider,
        this.getEnv
      );
    this.failureThreshold = Math.max(1, circuitOptions?.failureThreshold ?? 5);
    this.cooldownMs = Math.max(1000, circuitOptions?.cooldownMs ?? 30_000);
  }

  getAuthMode(): AiAuthMode {
    return resolveGeminiRuntimeConfig(this.getEnv()).authMode;
  }

  getCircuitBreakerState(nowMs = Date.now()): CircuitBreakerSnapshot {
    if (this.circuitOpenedAtMs === null) {
      return {
        state: 'closed',
        consecutiveFailures: this.consecutiveFailures,
        failureThreshold: this.failureThreshold,
        cooldownMs: this.cooldownMs,
        openedAt: null,
        nextProbeAt: null
      };
    }
    const elapsed = nowMs - this.circuitOpenedAtMs;
    const state = elapsed >= this.cooldownMs ? 'half_open' : 'open';
    return {
      state,
      consecutiveFailures: this.consecutiveFailures,
      failureThreshold: this.failureThreshold,
      cooldownMs: this.cooldownMs,
      openedAt: new Date(this.circuitOpenedAtMs).toISOString(),
      nextProbeAt: new Date(this.circuitOpenedAtMs + this.cooldownMs).toISOString()
    };
  }

  resetCircuitBreaker(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenedAtMs = null;
  }

  private recordProviderSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenedAtMs = null;
  }

  private recordProviderFailure(nowMs = Date.now()): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.circuitOpenedAtMs = nowMs;
    }
  }

  async generate(input: AiProviderGenerateInput): Promise<AiProviderGenerateResult> {
    const runtimeCfg = resolveGeminiRuntimeConfig(this.getEnv());
    if (runtimeCfg.authMode === 'unconfigured') {
      throw new AiGatewayError(
        'PROVIDER_UNAVAILABLE',
        'GEMINI_API_KEY is not configured and Google Cloud Vertex AI ADC environment is not configured.',
        503,
        { authMode: 'unconfigured' }
      );
    }

    const cb = this.getCircuitBreakerState();
    if (cb.state === 'open') {
      throw new AiGatewayError(
        'PROVIDER_UNAVAILABLE',
        'Central AI Gateway circuit breaker is open due to repeated upstream provider failures.',
        503,
        {
          circuitBreakerState: cb.state,
          consecutiveFailures: cb.consecutiveFailures,
          nextProbeAt: cb.nextProbeAt
        }
      );
    }

    const startedAt = Date.now();
    let lastError: unknown;
    const maxAttempts = Math.max(1, Math.min(5, input.maxRetries));

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const raw = await withTimeout(
          signal => this.transport.generateContent(runtimeCfg, {
            model: input.modelId,
            contents: input.contents,
            signal,
            config: {
              systemInstruction: input.systemInstruction,
              temperature: input.temperature,
              ...(input.responseMimeType === 'application/json'
                ? {
                    responseMimeType: 'application/json',
                    ...(input.responseSchema ? { responseSchema: input.responseSchema } : {})
                  }
                : {})
            }
          }),
          input.timeoutMs,
          `${input.label}:attempt_${attempt}`
        );

        const rawText = (raw?.text || '').trim();
        if (!rawText) {
          throw new AiGatewayError(
            'INVALID_AI_RESPONSE',
            `Google Gemini returned an empty response for ${input.label}.`,
            502
          );
        }

        this.recordProviderSuccess();

        return {
          rawText,
          modelId: input.modelId,
          authMode: runtimeCfg.authMode,
          attemptCount: attempt,
          latencyMs: Math.max(1, Date.now() - startedAt),
          usage: extractAuthenticUsage(raw.usageMetadata)
        };
      } catch (err) {
        lastError = err;
        const isValidationOrEmpty = err instanceof AiGatewayError &&
          (err.code === 'VALIDATION_ERROR' || err.code === 'INVALID_AI_RESPONSE');
        if (isNonRetryableProviderError(err) || attempt === maxAttempts) {
          if (!isValidationOrEmpty) {
            this.recordProviderFailure();
          }
          if (err instanceof AiGatewayError) throw err;
          throw new AiGatewayError(
            'PROVIDER_UNAVAILABLE',
            'Google Gemini provider request failed.',
            502,
            { attemptCount: attempt }
          );
        }
        const backoffMs = Math.min(3000, 150 * Math.pow(2, attempt - 1));
        await new Promise(resolve => setTimeout(resolve, backoffMs));
      }
    }

    throw lastError instanceof AiGatewayError
      ? lastError
      : new AiGatewayError('PROVIDER_UNAVAILABLE', 'Google Gemini provider failed.', 502);
  }
}
