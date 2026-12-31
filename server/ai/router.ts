import type { AiTaskType } from '../../packages/shared-types/src/aiGatewayContracts';
import {
  resolveGeminiRuntimeConfig,
  resolveModelForTier,
  validateRegisteredGeminiModel
} from './modelConfig';
import { AiGatewayError, type AiCapabilityPolicy, type AiRoutingDecision } from './types';

export interface PlatformRoutingGovernanceConfig {
  readonly enabled: boolean;
  readonly emergencyShutdown?: boolean;
  readonly emergencyShutdownReason?: string | null;
  readonly defaultFastModel?: string | null;
  readonly defaultStandardModel?: string | null;
  readonly defaultReasoningModel?: string | null;
  readonly fallbackModel?: string | null;
  readonly fallbackEnabled?: boolean;
  readonly disabledModels?: readonly string[];
  readonly disabledCapabilities?: readonly string[];
  readonly estimatedCostPer1kInputUsd?: number | null;
  readonly estimatedCostPer1kOutputUsd?: number | null;
  readonly globalRateLimitRpm?: number | null;
  readonly globalDailyRequestLimit?: number | null;
  readonly globalMonthlyTokenLimit?: number | null;
}

export interface RouteRequestInput {
  policy: AiCapabilityPolicy;
  requestedTask?: AiTaskType;
  modelOverride?: string;
  env?: NodeJS.ProcessEnv;
  platformConfig?: PlatformRoutingGovernanceConfig | null;
  tenantAllowedModels?: readonly string[] | null;
}

export interface ExtendedAiRoutingDecision extends AiRoutingDecision {
  fallbackModelId?: string | null;
  disabledModels?: readonly string[];
  overrideCostRates?: {
    estimatedCostPer1kInputUsd?: number | null;
    estimatedCostPer1kOutputUsd?: number | null;
  };
}

/**
 * Policy-driven Intelligent AI Request Router.
 * Selects provider, tier, model, fallback model, response format, retry/timeout budget,
 * and governance flags from registered capability policies + live platform configuration
 * + tenant model entitlements, enforcing the Gemini Model Capability Registry.
 */
export class IntelligentAiRequestRouter {
  route(input: RouteRequestInput): ExtendedAiRoutingDecision {
    const env = input.env || process.env;
    const cfg = resolveGeminiRuntimeConfig(env);
    const taskType = input.requestedTask || input.policy.defaultTask;
    const platformCfg = input.platformConfig;

    if (input.modelOverride && input.modelOverride.trim()) {
      throw new AiGatewayError(
        'VALIDATION_ERROR',
        'Model selection is controlled by backend AI policy.',
        400
      );
    }

    if (platformCfg?.emergencyShutdown) {
      throw new AiGatewayError(
        'PROVIDER_UNAVAILABLE',
        `Central AI Gateway is currently paused under emergency shutdown${
          platformCfg.emergencyShutdownReason ? `: ${platformCfg.emergencyShutdownReason}` : '.'
        }`,
        503,
        { emergencyShutdown: true }
      );
    }

    if (platformCfg && platformCfg.enabled === false) {
      throw new AiGatewayError(
        'PROVIDER_UNAVAILABLE',
        'Google Gemini provider is currently disabled by platform administration.',
        503,
        { providerId: 'GOOGLE_GEMINI', enabled: false }
      );
    }

    if (
      platformCfg?.disabledCapabilities &&
      platformCfg.disabledCapabilities.includes(input.policy.capability)
    ) {
      throw new AiGatewayError(
        'UNSUPPORTED_CAPABILITY',
        `AI capability '${input.policy.capability}' is temporarily disabled by platform administration.`,
        503,
        { capability: input.policy.capability }
      );
    }

    const overrides = platformCfg
      ? {
          defaultFastModel: platformCfg.defaultFastModel,
          defaultStandardModel: platformCfg.defaultStandardModel,
          defaultReasoningModel: platformCfg.defaultReasoningModel
        }
      : undefined;

    let selectedModel = resolveModelForTier(input.policy.defaultModelTier, env, overrides);
    let strategy = `policy_tier:${input.policy.defaultModelTier}`;

    if (taskType === 'curriculum_tutor') {
      selectedModel = resolveModelForTier('fast', env, overrides);
      strategy = 'task_optimized:fast_curriculum_qa';
    } else if (
      taskType === 'textbook_outline' ||
      taskType === 'textbook_chapter' ||
      taskType === 'secure_exam' ||
      taskType === 'marking_scheme' ||
      taskType === 'cbt_paper' ||
      taskType === 'provisioning_recommend'
    ) {
      selectedModel = resolveModelForTier('standard', env, overrides);
      strategy = `high_rigor_structured:${input.policy.capability.toLowerCase()}`;
    }

    const disabledModels = platformCfg?.disabledModels || [];
    const primaryValidation = validateRegisteredGeminiModel(selectedModel, {
      disabledModels,
      gcpRegion: cfg.gcpRegion
    });

    const fallbackCandidate =
      platformCfg?.fallbackEnabled && platformCfg.fallbackModel
        ? platformCfg.fallbackModel.trim().toLowerCase()
        : null;

    if (!primaryValidation.valid) {
      // If primary model was explicitly disabled by platform admin, only route to fallback if fallback is valid & enabled
      if (fallbackCandidate) {
        const fbValidation = validateRegisteredGeminiModel(fallbackCandidate, {
          disabledModels,
          gcpRegion: cfg.gcpRegion
        });
        if (fbValidation.valid) {
          selectedModel = fbValidation.descriptor.modelId;
          strategy = `platform_fallback:${strategy}`;
        } else {
          throw new AiGatewayError('PROVIDER_UNAVAILABLE', primaryValidation.reason, 503, {
            modelId: selectedModel,
            fallbackModelId: fallbackCandidate
          });
        }
      } else {
        throw new AiGatewayError('PROVIDER_UNAVAILABLE', primaryValidation.reason, 503, {
          modelId: selectedModel
        });
      }
    }

    // Enforce tenant-level allowed model restrictions if configured
    if (input.tenantAllowedModels && input.tenantAllowedModels.length > 0) {
      const normalizedAllowed = new Set(input.tenantAllowedModels.map(m => m.trim().toLowerCase()));
      if (!normalizedAllowed.has(selectedModel.toLowerCase())) {
        if (fallbackCandidate && normalizedAllowed.has(fallbackCandidate)) {
          selectedModel = fallbackCandidate;
          strategy = `tenant_entitled_fallback:${strategy}`;
        } else {
          throw new AiGatewayError(
            'ENTITLEMENT_DENIED',
            `Selected Gemini model '${selectedModel}' is not permitted under this school's active AI entitlement.`,
            403,
            { modelId: selectedModel, allowedModels: [...normalizedAllowed] }
          );
        }
      }
    }

    let validFallbackModelId: string | null = null;
    if (fallbackCandidate && fallbackCandidate !== selectedModel.toLowerCase()) {
      const fbCheck = validateRegisteredGeminiModel(fallbackCandidate, {
        disabledModels,
        gcpRegion: cfg.gcpRegion
      });
      if (
        fbCheck.valid &&
        (!input.tenantAllowedModels ||
          input.tenantAllowedModels.length === 0 ||
          input.tenantAllowedModels.map(m => m.trim().toLowerCase()).includes(fbCheck.descriptor.modelId))
      ) {
        validFallbackModelId = fbCheck.descriptor.modelId;
      }
    }

    return {
      providerId: 'GOOGLE_GEMINI',
      modelId: selectedModel,
      modelTier: input.policy.defaultModelTier,
      authMode: cfg.authMode,
      strategy,
      timeoutMs: cfg.timeoutMs,
      maxRetries: cfg.maxRetries,
      temperature: input.policy.temperature,
      responseMimeType: taskType === 'curriculum_tutor' ? 'text/plain' : 'application/json',
      taskType,
      requiresTenantContext: input.policy.requiresTenantContext,
      requiresTeacherReview: input.policy.requiresTeacherReview,
      readOnlyAdvisory: input.policy.readOnlyAdvisory,
      fallbackModelId: validFallbackModelId,
      disabledModels,
      overrideCostRates: platformCfg
        ? {
            estimatedCostPer1kInputUsd: platformCfg.estimatedCostPer1kInputUsd ?? null,
            estimatedCostPer1kOutputUsd: platformCfg.estimatedCostPer1kOutputUsd ?? null
          }
        : undefined
    };
  }
}

export const defaultAiRequestRouter = new IntelligentAiRequestRouter();
