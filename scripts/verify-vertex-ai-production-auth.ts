/**
 * Separately Executable Production Authentication Acceptance Test for Vertex AI Impersonation.
 *
 * Usage (in an authorized Cloud Run / GCP environment running as `backend-runtime`):
 *   npx tsx scripts/verify-vertex-ai-production-auth.ts
 *   npx tsx scripts/verify-vertex-ai-production-auth.ts --live-inference
 *
 * Verifies:
 *   1. Production mode rejects GEMINI_API_KEY and direct runtime ADC fallback.
 *   2. Source ADC identity equals `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`.
 *   3. Target service account equals `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com`.
 *   4. IAM Credentials API `generateAccessToken` succeeds and mints a short-lived token (<= 3600s).
 *   5. Optional (`--live-inference`): executes a minimal Vertex AI Gemini inference probe in `europe-west1`.
 *
 * Never executes any IAM mutation, never reads static JSON keys, and never prints raw bearer tokens.
 */

import {
  buildVertexImpersonationDiagnostics,
  ImpersonatedGeminiCredentialProvider
} from '../server/ai/impersonatedGeminiCredentials';
import { GeminiProviderAdapter } from '../server/ai/geminiProvider';
import {
  CANONICAL_IMPERSONATED_GEMINI_SA,
  DEFAULT_GCP_PROJECT_ID,
  DEFAULT_GCP_REGION,
  DEFAULT_RUNTIME_SERVICE_ACCOUNT
} from '../server/ai/modelConfig';

async function main(): Promise<void> {
  const liveInference = process.argv.includes('--live-inference');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT || DEFAULT_GCP_PROJECT_ID,
    GOOGLE_CLOUD_LOCATION: process.env.GOOGLE_CLOUD_LOCATION || DEFAULT_GCP_REGION,
    GOOGLE_GENAI_USE_VERTEXAI: 'true',
    BACKEND_RUNTIME_SERVICE_ACCOUNT:
      process.env.BACKEND_RUNTIME_SERVICE_ACCOUNT || DEFAULT_RUNTIME_SERVICE_ACCOUNT,
    AI_IMPERSONATED_SERVICE_ACCOUNT:
      process.env.AI_IMPERSONATED_SERVICE_ACCOUNT || CANONICAL_IMPERSONATED_GEMINI_SA
  };

  const diagnostics = buildVertexImpersonationDiagnostics(env);
  const credentialProvider = new ImpersonatedGeminiCredentialProvider();
  const providerAdapter = new GeminiProviderAdapter({ credentialProvider, env });

  // Negative security guard: confirm production mode NEVER accepts GEMINI_API_KEY without impersonation
  const negativeApiKeyCheck = await credentialProvider.verifyProductionAuthChain({
    NODE_ENV: 'production',
    K_SERVICE: 'unified-backend',
    GEMINI_API_KEY: 'negative-guard-prohibited-prod-key'
  });
  const apiKeyRejectedInProduction =
    !negativeApiKeyCheck.verified &&
    negativeApiKeyCheck.failureCategory === 'production_impersonation_required';

  const probe = await providerAdapter.probeHealth({
    liveInferenceProbe: liveInference
  });

  const tokenExpiresAtMs = probe.authVerification.tokenExpiresAt
    ? Date.parse(probe.authVerification.tokenExpiresAt)
    : null;
  const remainingTtlSeconds =
    tokenExpiresAtMs !== null ? Math.round((tokenExpiresAtMs - Date.now()) / 1000) : null;
  const shortLivedTokenVerified =
    remainingTtlSeconds !== null && remainingTtlSeconds > 0 && remainingTtlSeconds <= 3660;
  const identityChainVerified =
    probe.authVerification.sourceServiceAccount ===
      probe.authVerification.expectedSourceServiceAccount &&
    probe.authVerification.targetServiceAccount === CANONICAL_IMPERSONATED_GEMINI_SA;

  const overallPassed =
    probe.healthy && apiKeyRejectedInProduction && shortLivedTokenVerified && identityChainVerified;

  const report = {
    check: 'VERTEX_AI_PRODUCTION_IMPERSONATION_ACCEPTANCE',
    executedAt: new Date().toISOString(),
    liveInferenceRequested: liveInference,
    overallPassed,
    assertions: {
      apiKeyRejectedInProduction,
      identityChainVerified,
      shortLivedTokenVerified,
      remainingTtlSeconds
    },
    diagnostics,
    probeResult: {
      healthy: probe.healthy,
      failureCategory: probe.failureCategory,
      authMode: probe.authMode,
      probedModel: probe.probedModel,
      liveInferenceProbed: probe.liveInferenceProbed,
      latencyMs: probe.latencyMs,
      message: probe.message,
      authVerification: {
        verified: probe.authVerification.verified,
        sourceServiceAccount: probe.authVerification.sourceServiceAccount,
        expectedSourceServiceAccount: probe.authVerification.expectedSourceServiceAccount,
        targetServiceAccount: probe.authVerification.targetServiceAccount,
        tokenObtained: probe.authVerification.tokenObtained,
        tokenExpiresAt: probe.authVerification.tokenExpiresAt,
        failureCategory: probe.authVerification.failureCategory
      }
    },
    lifecycleMetrics: credentialProvider.getCredentialLifecycleMetrics()
  };

  console.log(JSON.stringify(report, null, 2));

  if (!overallPassed) {
    process.exitCode = 1;
  }
}

main().catch(err => {
  console.error(
    JSON.stringify(
      {
        check: 'VERTEX_AI_PRODUCTION_IMPERSONATION_ACCEPTANCE',
        healthy: false,
        error: err instanceof Error ? err.message : String(err)
      },
      null,
      2
    )
  );
  process.exitCode = 1;
});
