import type { AiAuthMode, AiModelTier } from '../../packages/shared-types/src/aiGatewayContracts';

export const DEFAULT_GCP_PROJECT_ID = 'curious-subject-477114-e4';
export const DEFAULT_GCP_PROJECT_NUMBER = '797788066041';
export const DEFAULT_GCP_REGION = 'europe-west1';
export const DEFAULT_RUNTIME_SERVICE_ACCOUNT =
  'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com';
export const CANONICAL_BACKEND_RUNTIME_SA = DEFAULT_RUNTIME_SERVICE_ACCOUNT;

/**
 * Canonical dedicated Gemini / Vertex AI service account impersonated by `backend-runtime`
 * in production via IAM Credentials API (`roles/iam.serviceAccountTokenCreator`).
 */
export const CANONICAL_IMPERSONATED_GEMINI_SA =
  'ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com';

export const PLATFORM_GCP_ENVIRONMENT = Object.freeze({
  projectId: DEFAULT_GCP_PROJECT_ID,
  projectNumber: DEFAULT_GCP_PROJECT_NUMBER,
  region: DEFAULT_GCP_REGION,
  runtimeServiceAccount: DEFAULT_RUNTIME_SERVICE_ACCOUNT,
  impersonatedServiceAccount: CANONICAL_IMPERSONATED_GEMINI_SA
});

/**
 * Authoritative Gemini model configuration for Curriculum Server, Curriculum Flow,
 * School Instances, and the Read-Only Provisioning Agent.
 */
export const DEFAULT_FAST_MODEL = 'gemini-3.1-flash-lite';
export const DEFAULT_STANDARD_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_REASONING_MODEL = 'gemini-4-hydrogen';

export const ALLOWED_GEMINI_MODELS = new Set<string>([
  'gemini-4-hydrogen',
  'gemini-4-argon',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite'
]);

export type GeminiModelAvailabilityStatus = 'available' | 'deprecated' | 'unavailable';

export interface GeminiModelDescriptor {
  readonly modelId: string;
  readonly displayName: string;
  readonly family: 'gemini-4' | 'gemini-3.5' | 'gemini-3.1';
  readonly availabilityStatus: GeminiModelAvailabilityStatus;
  readonly supportedTiers: readonly AiModelTier[];
  readonly vertexAiSupported: boolean;
  readonly vertexAiRegions: readonly string[];
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly supportedResponseMimeTypes: readonly ('application/json' | 'text/plain')[];
  readonly omitSamplingTemperature: boolean;
  readonly estimatedCostPer1kInputUsd: number;
  readonly estimatedCostPer1kOutputUsd: number;
  readonly pricingVersion: string;
  readonly notes: string;
}

export const MODEL_PRICING_VERSION = '2026-12-platform-estimate-v1';

export const GEMINI_MODEL_REGISTRY: Readonly<Record<string, GeminiModelDescriptor>> = Object.freeze({
  'gemini-4-hydrogen': {
    modelId: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen (Standard & Reasoning)',
    family: 'gemini-4',
    availabilityStatus: 'available',
    supportedTiers: ['standard', 'reasoning'],
    vertexAiSupported: true,
    vertexAiRegions: ['europe-west1', 'us-central1', 'global'],
    maxInputTokens: 1_048_576,
    maxOutputTokens: 65_536,
    supportedResponseMimeTypes: ['application/json', 'text/plain'],
    omitSamplingTemperature: true,
    estimatedCostPer1kInputUsd: 0.0003,
    estimatedCostPer1kOutputUsd: 0.0025,
    pricingVersion: MODEL_PRICING_VERSION,
    notes: 'Authoritative default model for structured textbook, examination, CBT, lesson, and marking generation.'
  },
  'gemini-3.1-flash-lite': {
    modelId: 'gemini-3.1-flash-lite',
    displayName: 'Gemini 3.1 Flash Lite (Fast Tier)',
    family: 'gemini-3.1',
    availabilityStatus: 'available',
    supportedTiers: ['fast'],
    vertexAiSupported: true,
    vertexAiRegions: ['europe-west1', 'us-central1', 'global'],
    maxInputTokens: 1_048_576,
    maxOutputTokens: 65_536,
    supportedResponseMimeTypes: ['application/json', 'text/plain'],
    omitSamplingTemperature: false,
    estimatedCostPer1kInputUsd: 0.000075,
    estimatedCostPer1kOutputUsd: 0.0003,
    pricingVersion: MODEL_PRICING_VERSION,
    notes: 'Low-latency cost-efficient model for curriculum Q&A, advisory tutoring, and fallback routing.'
  },
  'gemini-3.5-flash-lite': {
    modelId: 'gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash Lite (Fast Tier)',
    family: 'gemini-3.5',
    availabilityStatus: 'available',
    supportedTiers: ['fast'],
    vertexAiSupported: true,
    vertexAiRegions: ['europe-west1', 'us-central1', 'global'],
    maxInputTokens: 1_048_576,
    maxOutputTokens: 65_536,
    supportedResponseMimeTypes: ['application/json', 'text/plain'],
    omitSamplingTemperature: false,
    estimatedCostPer1kInputUsd: 0.000075,
    estimatedCostPer1kOutputUsd: 0.0003,
    pricingVersion: MODEL_PRICING_VERSION,
    notes: 'Next-generation low-latency fast-tier model approved for high-volume curriculum Q&A and fallback routing.'
  },
  'gemini-4-argon': {
    modelId: 'gemini-4-argon',
    displayName: 'Gemini 4 Argon (Balanced Standard)',
    family: 'gemini-4',
    availabilityStatus: 'available',
    supportedTiers: ['fast', 'standard'],
    vertexAiSupported: true,
    vertexAiRegions: ['europe-west1', 'us-central1', 'global'],
    maxInputTokens: 1_048_576,
    maxOutputTokens: 65_536,
    supportedResponseMimeTypes: ['application/json', 'text/plain'],
    omitSamplingTemperature: true,
    estimatedCostPer1kInputUsd: 0.0002,
    estimatedCostPer1kOutputUsd: 0.0012,
    pricingVersion: MODEL_PRICING_VERSION,
    notes: 'Balanced Gemini 4 model suitable for fast/standard school workflows.'
  },
  'gemini-4-neon': {
    modelId: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon (Structured Reasoning)',
    family: 'gemini-4',
    availabilityStatus: 'available',
    supportedTiers: ['standard', 'reasoning'],
    vertexAiSupported: true,
    vertexAiRegions: ['europe-west1', 'us-central1', 'global'],
    maxInputTokens: 1_048_576,
    maxOutputTokens: 65_536,
    supportedResponseMimeTypes: ['application/json', 'text/plain'],
    omitSamplingTemperature: true,
    estimatedCostPer1kInputUsd: 0.0006,
    estimatedCostPer1kOutputUsd: 0.004,
    pricingVersion: MODEL_PRICING_VERSION,
    notes: 'Mid-high reasoning Gemini 4 model for complex curriculum alignment and marking rubrics.'
  },
  'gemini-4-carbon': {
    modelId: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon (Deep Reasoning)',
    family: 'gemini-4',
    availabilityStatus: 'available',
    supportedTiers: ['reasoning'],
    vertexAiSupported: true,
    vertexAiRegions: ['europe-west1', 'us-central1', 'global'],
    maxInputTokens: 1_048_576,
    maxOutputTokens: 65_536,
    supportedResponseMimeTypes: ['application/json', 'text/plain'],
    omitSamplingTemperature: true,
    estimatedCostPer1kInputUsd: 0.00125,
    estimatedCostPer1kOutputUsd: 0.01,
    pricingVersion: MODEL_PRICING_VERSION,
    notes: 'Higher-cost deep reasoning model reserved for explicitly entitled reasoning tasks.'
  }
});

/**
 * Legacy/deprecated models explicitly rejected for routing and platform configuration.
 */
export const DEPRECATED_GEMINI_MODELS = new Set<string>([
  'gemini-pro',
  'gemini-pro-vision',
  'gemini-1.0-pro',
  'gemini-1.5-pro',
  'gemini-1.5-flash',
  'gemini-1.5-flash-8b',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-pro'
]);

const GCP_SERVICE_ACCOUNT_EMAIL_RE =
  /^[a-z0-9](?:[a-z0-9-]{4,28}[a-z0-9])?@[a-z0-9-]+\.iam\.gserviceaccount\.com$/i;

export function isValidGcpServiceAccountEmail(email: string | undefined | null): boolean {
  if (!email) return false;
  return GCP_SERVICE_ACCOUNT_EMAIL_RE.test(email.trim());
}

export function isProductionRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.NODE_ENV === 'production' ||
    Boolean(env.K_SERVICE) ||
    env.DEPLOYMENT_ENV === 'production'
  );
}

export function getGeminiModelDescriptor(modelId: string | undefined | null): GeminiModelDescriptor | null {
  const cleaned = (modelId || '').trim().toLowerCase();
  if (!cleaned) return null;
  return GEMINI_MODEL_REGISTRY[cleaned] || null;
}

export function listGeminiModels(): GeminiModelDescriptor[] {
  return Object.values(GEMINI_MODEL_REGISTRY);
}

export function isDeprecatedGeminiModel(modelId: string | undefined | null): boolean {
  const cleaned = (modelId || '').trim().toLowerCase();
  return DEPRECATED_GEMINI_MODELS.has(cleaned);
}

export function shouldOmitSamplingParamsForModel(modelId: string): boolean {
  const cleaned = modelId.trim().toLowerCase();
  const descriptor = GEMINI_MODEL_REGISTRY[cleaned];
  if (descriptor) return descriptor.omitSamplingTemperature;
  return /^gemini-4/i.test(cleaned) || /^gemini-helium/i.test(cleaned);
}

export function validateRegisteredGeminiModel(
  modelId: string | undefined | null,
  options?: {
    requiredTier?: AiModelTier;
    disabledModels?: readonly string[];
    gcpRegion?: string;
  }
): { valid: true; descriptor: GeminiModelDescriptor } | { valid: false; reason: string; status: GeminiModelAvailabilityStatus | 'unregistered' } {
  const cleaned = (modelId || '').trim().toLowerCase();
  if (!cleaned) {
    return { valid: false, reason: 'Model identifier is required.', status: 'unregistered' };
  }
  if (DEPRECATED_GEMINI_MODELS.has(cleaned)) {
    return {
      valid: false,
      reason: `Model '${cleaned}' is deprecated and prohibited in production.`,
      status: 'deprecated'
    };
  }
  const descriptor = GEMINI_MODEL_REGISTRY[cleaned];
  if (!descriptor) {
    return {
      valid: false,
      reason: `Model '${cleaned}' is not registered in the approved Gemini Model Capability Registry.`,
      status: 'unregistered'
    };
  }
  if (descriptor.availabilityStatus !== 'available') {
    return {
      valid: false,
      reason: `Model '${cleaned}' is currently marked '${descriptor.availabilityStatus}'.`,
      status: descriptor.availabilityStatus
    };
  }
  if (options?.disabledModels?.map(m => m.trim().toLowerCase()).includes(cleaned)) {
    return {
      valid: false,
      reason: `Model '${cleaned}' has been disabled by platform administration.`,
      status: 'unavailable'
    };
  }
  if (options?.gcpRegion && !descriptor.vertexAiRegions.includes(options.gcpRegion) && !descriptor.vertexAiRegions.includes('global')) {
    return {
      valid: false,
      reason: `Model '${cleaned}' is not enabled for Vertex AI region '${options.gcpRegion}'.`,
      status: 'unavailable'
    };
  }
  return { valid: true, descriptor };
}

export interface GeminiCostEstimateResult {
  readonly costMetadataAvailable: boolean;
  readonly estimatedCostUsd: number | null;
  readonly verifiedProviderCostUsd: null;
  readonly costBasis: 'estimated_from_model_pricing' | 'unavailable';
  readonly pricingVersion: string | null;
}

/**
 * Computes estimated USD cost from authentic provider token counts and model pricing.
 * Verified Google Cloud Billing cost is ALWAYS kept null here until reconciled from BigQuery Billing Export.
 */
export function estimateGeminiUsageCostUsd(
  modelId: string,
  promptTokens: number | null,
  candidatesTokens: number | null,
  overrideRates?: {
    estimatedCostPer1kInputUsd?: number | null;
    estimatedCostPer1kOutputUsd?: number | null;
  }
): GeminiCostEstimateResult {
  if (promptTokens === null && candidatesTokens === null) {
    return {
      costMetadataAvailable: false,
      estimatedCostUsd: null,
      verifiedProviderCostUsd: null,
      costBasis: 'unavailable',
      pricingVersion: null
    };
  }
  const descriptor = getGeminiModelDescriptor(modelId);
  const inputRate =
    typeof overrideRates?.estimatedCostPer1kInputUsd === 'number' &&
    Number.isFinite(overrideRates.estimatedCostPer1kInputUsd) &&
    overrideRates.estimatedCostPer1kInputUsd >= 0
      ? overrideRates.estimatedCostPer1kInputUsd
      : descriptor?.estimatedCostPer1kInputUsd ?? null;
  const outputRate =
    typeof overrideRates?.estimatedCostPer1kOutputUsd === 'number' &&
    Number.isFinite(overrideRates.estimatedCostPer1kOutputUsd) &&
    overrideRates.estimatedCostPer1kOutputUsd >= 0
      ? overrideRates.estimatedCostPer1kOutputUsd
      : descriptor?.estimatedCostPer1kOutputUsd ?? null;

  if (inputRate === null || outputRate === null) {
    return {
      costMetadataAvailable: false,
      estimatedCostUsd: null,
      verifiedProviderCostUsd: null,
      costBasis: 'unavailable',
      pricingVersion: null
    };
  }

  const inTok = Math.max(0, promptTokens ?? 0);
  const outTok = Math.max(0, candidatesTokens ?? 0);
  const rawCost = (inTok / 1000) * inputRate + (outTok / 1000) * outputRate;
  const rounded = Math.round(rawCost * 1_000_000) / 1_000_000;

  return {
    costMetadataAvailable: true,
    estimatedCostUsd: rounded,
    verifiedProviderCostUsd: null,
    costBasis: 'estimated_from_model_pricing',
    pricingVersion: descriptor?.pricingVersion || MODEL_PRICING_VERSION
  };
}

export interface GeminiRuntimeConfig {
  authMode: AiAuthMode;
  apiKey?: string;
  gcpProjectId: string;
  gcpRegion: string;
  gcpLocation: string;
  runtimeServiceAccount: string;
  impersonatedServiceAccount?: string;
  isProduction: boolean;
  defaultModels: {
    fast: string;
    standard: string;
    reasoning: string;
  };
  timeoutMs: number;
  maxRetries: number;
  maxOutputTokens: number;
}

export function normalizeGeminiModelId(
  candidate: string | undefined | null,
  fallback: string = DEFAULT_STANDARD_MODEL
): string {
  const cleaned = (candidate || '').trim().toLowerCase();
  if (!cleaned) return fallback;
  if (ALLOWED_GEMINI_MODELS.has(cleaned)) return cleaned;
  return fallback;
}

/**
 * Resolves the authoritative backend Gemini authentication mode.
 *
 * Production / Cloud Run policy (fail-closed):
 *  - MUST use `vertex_ai_impersonated` with a valid `AI_IMPERSONATED_SERVICE_ACCOUNT`.
 *  - Never silently falls back to `GEMINI_API_KEY` or direct runtime ADC in production.
 *  - Returns `'unconfigured'` in production when `AI_IMPERSONATED_SERVICE_ACCOUNT` is missing or malformed.
 *
 * Non-production / local development policy:
 *  - Uses `vertex_ai_impersonated` when `AI_IMPERSONATED_SERVICE_ACCOUNT` is configured (unless an explicit
 *    local `GEMINI_API_KEY` is provided without `GOOGLE_GENAI_USE_VERTEXAI=true`).
 *  - Supports local `GEMINI_API_KEY` or local `vertex_ai_adc` for isolated developer testing.
 */
export function resolveGeminiAuthMode(env: NodeJS.ProcessEnv = process.env): AiAuthMode {
  const production = isProductionRuntime(env);
  const targetSa = (env.AI_IMPERSONATED_SERVICE_ACCOUNT || '').trim();
  const explicitVertex = env.GOOGLE_GENAI_USE_VERTEXAI === 'true';

  if (production) {
    if (isValidGcpServiceAccountEmail(targetSa)) {
      return 'vertex_ai_impersonated';
    }
    return 'unconfigured';
  }

  if (isValidGcpServiceAccountEmail(targetSa) && (explicitVertex || !env.GEMINI_API_KEY?.trim())) {
    return 'vertex_ai_impersonated';
  }

  const apiKey = (env.GEMINI_API_KEY || '').trim();
  if (apiKey && apiKey !== 'MY_GEMINI_API_KEY') {
    return 'api_key';
  }

  if (
    explicitVertex ||
    Boolean(env.GOOGLE_APPLICATION_CREDENTIALS) ||
    Boolean(env.GOOGLE_CLOUD_PROJECT)
  ) {
    return 'vertex_ai_adc';
  }

  return 'unconfigured';
}

export function resolveGeminiRuntimeConfig(env: NodeJS.ProcessEnv = process.env): GeminiRuntimeConfig {
  const production = isProductionRuntime(env);
  const authMode = resolveGeminiAuthMode(env);
  const gcpProjectId =
    (env.GOOGLE_CLOUD_PROJECT || env.GCP_PROJECT_ID || DEFAULT_GCP_PROJECT_ID).trim();
  const gcpRegion =
    (env.GOOGLE_CLOUD_LOCATION || env.GCP_REGION || DEFAULT_GCP_REGION).trim();
  const runtimeServiceAccount =
    (env.BACKEND_RUNTIME_SERVICE_ACCOUNT || DEFAULT_RUNTIME_SERVICE_ACCOUNT).trim();
  const rawImpersonatedSa = (env.AI_IMPERSONATED_SERVICE_ACCOUNT || '').trim();
  const impersonatedServiceAccount = isValidGcpServiceAccountEmail(rawImpersonatedSa)
    ? rawImpersonatedSa
    : undefined;
  const apiKey = !production && authMode === 'api_key' ? (env.GEMINI_API_KEY || '').trim() : undefined;

  const parsedTimeout = Number(env.GEMINI_GATEWAY_TIMEOUT_MS || env.AI_GATEWAY_TIMEOUT_MS || 45000);
  const timeoutMs = Number.isFinite(parsedTimeout)
    ? Math.max(100, Math.min(180000, parsedTimeout))
    : 45000;

  const parsedRetries = Number(env.GEMINI_GATEWAY_MAX_RETRIES ?? env.AI_GATEWAY_MAX_RETRIES ?? 2);
  const maxRetries = Number.isFinite(parsedRetries)
    ? Math.max(1, Math.min(5, Math.floor(parsedRetries)))
    : 2;

  const parsedMaxOutput = Number(env.AI_GATEWAY_MAX_OUTPUT_TOKENS || 8192);
  const maxOutputTokens = Number.isFinite(parsedMaxOutput)
    ? Math.max(256, Math.min(32768, Math.floor(parsedMaxOutput)))
    : 8192;

  return {
    authMode,
    apiKey,
    gcpProjectId,
    gcpRegion,
    gcpLocation: gcpRegion,
    runtimeServiceAccount,
    impersonatedServiceAccount,
    isProduction: production,
    defaultModels: {
      fast: normalizeGeminiModelId(env.AI_GEMINI_MODEL_FAST, DEFAULT_FAST_MODEL),
      standard: normalizeGeminiModelId(env.AI_GEMINI_MODEL_STANDARD, DEFAULT_STANDARD_MODEL),
      reasoning: normalizeGeminiModelId(env.AI_GEMINI_MODEL_REASONING, DEFAULT_REASONING_MODEL)
    },
    timeoutMs,
    maxRetries,
    maxOutputTokens
  };
}

export function resolveModelForTier(
  tier: AiModelTier,
  env: NodeJS.ProcessEnv = process.env,
  platformModelOverrides?: {
    defaultFastModel?: string | null;
    defaultStandardModel?: string | null;
    defaultReasoningModel?: string | null;
  }
): string {
  const cfg = resolveGeminiRuntimeConfig(env);
  if (tier === 'fast') {
    const candidate = platformModelOverrides?.defaultFastModel;
    return candidate && validateRegisteredGeminiModel(candidate).valid
      ? candidate.trim().toLowerCase()
      : cfg.defaultModels.fast;
  }
  if (tier === 'reasoning') {
    const candidate = platformModelOverrides?.defaultReasoningModel;
    return candidate && validateRegisteredGeminiModel(candidate).valid
      ? candidate.trim().toLowerCase()
      : cfg.defaultModels.reasoning;
  }
  const candidate = platformModelOverrides?.defaultStandardModel;
  return candidate && validateRegisteredGeminiModel(candidate).valid
    ? candidate.trim().toLowerCase()
    : cfg.defaultModels.standard;
}
