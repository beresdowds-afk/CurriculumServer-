/**
 * Automated Unit & Contract Tests — Backend Gemini Service-Account Impersonation
 *
 * Scope & Honesty Boundary:
 *  - These tests use mocked `GoogleAuth` / `Impersonated` / `GoogleGenAI` dependencies to verify
 *    credential-chain wiring, fail-closed security invariants, caching, token refresh delegation,
 *    service integration across all migrated Gemini clients, and absence of frontend credential leaks.
 *  - Mocked unit tests do NOT prove live GCP IAM impersonation works; live verification requires
 *    a controlled request executed against the deployed `unified-backend` Cloud Run service.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { GoogleGenAI, GoogleGenAIOptions } from '@google/genai';
import type { AuthClient, ImpersonatedOptions } from 'google-auth-library';
import {
  DEFAULT_IMPERSONATED_TOKEN_LIFETIME_SECONDS,
  GeminiImpersonationError,
  ImpersonatedGeminiCredentialProvider,
  VERTEX_AI_OAUTH_SCOPE
} from './impersonatedGeminiCredentials';
import {
  CANONICAL_BACKEND_RUNTIME_SA,
  CANONICAL_IMPERSONATED_GEMINI_SA,
  resolveGeminiAuthMode,
  resolveGeminiRuntimeConfig
} from './modelConfig';
import { createDefaultGeminiTransport } from './geminiProvider';
import { createDefaultGeminiAssessmentTransport } from '../assessments/geminiAssessmentClient';
import { createDefaultVisualTransport } from '../textbooks/textbookIllustrationService';

const WORKSPACE_ROOT = process.cwd();

function makeMockSourceClient(email?: string): AuthClient {
  return {
    ...(email ? { email } : {}),
    getAccessToken: async () => ({ token: 'mock-source-adc-token' }),
    getRequestHeaders: async () => ({ Authorization: 'Bearer mock-source-adc-token' })
  } as unknown as AuthClient;
}

function makeMockImpersonatedClient(options?: {
  tokens?: string[];
  failWith?: Error;
  onGetAccessToken?: () => void;
}): AuthClient {
  const queue = [...(options?.tokens ?? ['mock-impersonated-token-1'])];
  let callIndex = 0;
  return {
    getAccessToken: async () => {
      options?.onGetAccessToken?.();
      if (options?.failWith) {
        throw options.failWith;
      }
      const token = queue[Math.min(callIndex, queue.length - 1)];
      callIndex += 1;
      return { token };
    },
    getRequestHeaders: async () => {
      options?.onGetAccessToken?.();
      if (options?.failWith) {
        throw options.failWith;
      }
      const token = queue[Math.min(callIndex, queue.length - 1)];
      callIndex += 1;
      return { Authorization: `Bearer ${token}` };
    }
  } as unknown as AuthClient;
}

function makeProdEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    K_SERVICE: 'unified-backend',
    GOOGLE_CLOUD_PROJECT: 'curious-subject-477114-e4',
    GOOGLE_CLOUD_LOCATION: 'europe-west1',
    GOOGLE_GENAI_USE_VERTEXAI: 'true',
    AI_IMPERSONATED_SERVICE_ACCOUNT: CANONICAL_IMPERSONATED_GEMINI_SA,
    ...overrides
  };
}

function walkFiles(dir: string, extensions: Set<string>, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, extensions, out);
    } else if (extensions.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

test('1. ADC source identity selection: resolves from client email or metadata server and enforces backend-runtime in production', async () => {
  // 1a. Resolves directly from sourceClient.email
  let receivedScopes: string[] = [];
  let metadataCalls = 0;
  const providerDirect = new ImpersonatedGeminiCredentialProvider({
    getSourceClient: async scopes => {
      receivedScopes = scopes;
      return makeMockSourceClient(CANONICAL_BACKEND_RUNTIME_SA);
    },
    resolveMetadataServiceAccountEmail: async () => {
      metadataCalls += 1;
      return CANONICAL_BACKEND_RUNTIME_SA;
    },
    createImpersonatedClient: () => makeMockImpersonatedClient()
  });

  const bundleDirect = await providerDirect.getImpersonatedCredentials(makeProdEnv());
  assert.deepEqual(receivedScopes, [VERTEX_AI_OAUTH_SCOPE]);
  assert.equal(bundleDirect.sourceServiceAccount, CANONICAL_BACKEND_RUNTIME_SA);
  assert.equal(metadataCalls, 0);

  // 1b. Falls back to GCE/Cloud Run metadata server email when sourceClient lacks email property
  let fallbackMetadataCalls = 0;
  const providerMetadata = new ImpersonatedGeminiCredentialProvider({
    getSourceClient: async () => makeMockSourceClient(undefined),
    resolveMetadataServiceAccountEmail: async () => {
      fallbackMetadataCalls += 1;
      return CANONICAL_BACKEND_RUNTIME_SA;
    },
    createImpersonatedClient: () => makeMockImpersonatedClient()
  });

  const bundleMetadata = await providerMetadata.getImpersonatedCredentials(makeProdEnv());
  assert.equal(fallbackMetadataCalls, 1);
  assert.equal(bundleMetadata.sourceServiceAccount, CANONICAL_BACKEND_RUNTIME_SA);

  // 1c. Rejects unexpected source identity in production (e.g. legacy vertex-express or frontend SA)
  const providerWrongSource = new ImpersonatedGeminiCredentialProvider({
    getSourceClient: async () =>
      makeMockSourceClient('vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com'),
    createImpersonatedClient: () => {
      throw new Error('Impersonated client must not be constructed on source mismatch');
    }
  });

  await assert.rejects(
    () => providerWrongSource.getImpersonatedCredentials(makeProdEnv()),
    (err: unknown) => {
      assert.ok(err instanceof GeminiImpersonationError);
      assert.equal(err.code, 'SOURCE_IDENTITY_MISMATCH');
      assert.equal(err.httpStatus, 503);
      return true;
    }
  );
});

test('2. Target service-account selection: accepts canonical Gemini SA and rejects malformed or prohibited targets', () => {
  const provider = new ImpersonatedGeminiCredentialProvider();

  assert.equal(
    provider.resolveTargetServiceAccount({
      AI_IMPERSONATED_SERVICE_ACCOUNT: CANONICAL_IMPERSONATED_GEMINI_SA
    }),
    CANONICAL_IMPERSONATED_GEMINI_SA
  );

  // Reject malformed service-account email
  assert.throws(
    () =>
      provider.resolveTargetServiceAccount({
        AI_IMPERSONATED_SERVICE_ACCOUNT: 'not-a-service-account@example.com'
      }),
    (err: unknown) => {
      assert.ok(err instanceof GeminiImpersonationError);
      assert.equal(err.code, 'INVALID_TARGET_IDENTITY');
      return true;
    }
  );

  // Reject frontend, CI deployer, and legacy vertex-express service accounts
  for (const prohibited of [
    'cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
    'cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
    'curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    'vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com'
  ]) {
    assert.throws(
      () =>
        provider.resolveTargetServiceAccount({
          AI_IMPERSONATED_SERVICE_ACCOUNT: prohibited
        }),
      (err: unknown) => {
        assert.ok(err instanceof GeminiImpersonationError);
        assert.equal(err.code, 'INVALID_TARGET_IDENTITY');
        return true;
      }
    );
  }
});

test('3. Successful impersonated credential construction, GoogleGenAI injection, and safe promise caching', async () => {
  const sourceClient = makeMockSourceClient(CANONICAL_BACKEND_RUNTIME_SA);
  const impersonatedClient = makeMockImpersonatedClient({ tokens: ['short-lived-token-A'] });

  let capturedImpersonatedOpts: ImpersonatedOptions | null = null;
  let capturedGenAiOpts: GoogleGenAIOptions | null = null;
  let impersonatedCtorCount = 0;
  let genAiCtorCount = 0;

  const mockGenAiInstance = { models: {} } as unknown as GoogleGenAI;

  const provider = new ImpersonatedGeminiCredentialProvider({
    getSourceClient: async () => sourceClient,
    createImpersonatedClient: opts => {
      impersonatedCtorCount += 1;
      capturedImpersonatedOpts = opts;
      return impersonatedClient;
    },
    createGoogleGenAi: opts => {
      genAiCtorCount += 1;
      capturedGenAiOpts = opts;
      return mockGenAiInstance;
    }
  });

  const prodEnv = makeProdEnv();
  // Concurrent calls must coalesce onto the same cached credential bundle and GoogleGenAI instance
  const [res1, res2] = await Promise.all([
    provider.getGenAiClient(prodEnv),
    provider.getGenAiClient(prodEnv)
  ]);

  assert.equal(res1.client, mockGenAiInstance);
  assert.equal(res2.client, mockGenAiInstance);
  assert.equal(res1.runtimeConfig.authMode, 'vertex_ai_impersonated');
  assert.equal(impersonatedCtorCount, 1);
  assert.equal(genAiCtorCount, 1);

  assert.ok(capturedImpersonatedOpts);
  assert.equal((capturedImpersonatedOpts as ImpersonatedOptions).sourceClient, sourceClient);
  assert.equal(
    (capturedImpersonatedOpts as ImpersonatedOptions).targetPrincipal,
    CANONICAL_IMPERSONATED_GEMINI_SA
  );
  assert.deepEqual((capturedImpersonatedOpts as ImpersonatedOptions).targetScopes, [
    VERTEX_AI_OAUTH_SCOPE
  ]);
  assert.equal(
    (capturedImpersonatedOpts as ImpersonatedOptions).lifetime,
    DEFAULT_IMPERSONATED_TOKEN_LIFETIME_SECONDS
  );

  assert.ok(capturedGenAiOpts);
  assert.equal((capturedGenAiOpts as GoogleGenAIOptions).vertexai, true);
  assert.equal((capturedGenAiOpts as GoogleGenAIOptions).project, 'curious-subject-477114-e4');
  assert.equal((capturedGenAiOpts as GoogleGenAIOptions).location, 'europe-west1');
  assert.equal((capturedGenAiOpts as GoogleGenAIOptions).apiKey, undefined);
  assert.equal(
    (capturedGenAiOpts as GoogleGenAIOptions).googleAuthOptions?.authClient,
    impersonatedClient
  );
  assert.deepEqual((capturedGenAiOpts as GoogleGenAIOptions).googleAuthOptions?.scopes, [
    VERTEX_AI_OAUTH_SCOPE
  ]);

  // Diagnostics expose non-secret metadata only
  const diagnostics = provider.getDiagnostics(prodEnv);
  assert.equal(diagnostics.authMode, 'vertex_ai_impersonated');
  assert.equal(diagnostics.cachedCredentialEntries, 1);
  assert.equal(diagnostics.cachedGenAiClients, 1);
  assert.equal(diagnostics.configuredTargetServiceAccount, CANONICAL_IMPERSONATED_GEMINI_SA);
  assert.ok(!JSON.stringify(diagnostics).includes('short-lived-token-A'));
});

test('4. Token refresh without manual token storage: delegates refreshes to Impersonated AuthClient', async () => {
  let tokenFetchCount = 0;
  const impersonatedClient = makeMockImpersonatedClient({
    tokens: ['ephemeral-token-initial', 'ephemeral-token-refreshed-1', 'ephemeral-token-refreshed-2'],
    onGetAccessToken: () => {
      tokenFetchCount += 1;
    }
  });

  const provider = new ImpersonatedGeminiCredentialProvider({
    getSourceClient: async () => makeMockSourceClient(CANONICAL_BACKEND_RUNTIME_SA),
    createImpersonatedClient: () => impersonatedClient
  });

  const bundle = await provider.getImpersonatedCredentials(makeProdEnv());
  // Initial validation verified token issuance once without persisting the raw token string on the bundle
  assert.equal(tokenFetchCount, 1);
  assert.equal((bundle as unknown as Record<string, unknown>).accessToken, undefined);
  assert.equal((bundle as unknown as Record<string, unknown>).token, undefined);

  // Subsequent SDK requests via bundle.authClient transparently receive refreshed tokens
  const t1 = await bundle.authClient.getAccessToken();
  const t2 = await bundle.authClient.getAccessToken();
  assert.equal(t1.token, 'ephemeral-token-refreshed-1');
  assert.equal(t2.token, 'ephemeral-token-refreshed-2');
  assert.equal(tokenFetchCount, 3);
});

test('5. Missing target identity fails closed with MISSING_TARGET_IDENTITY', async () => {
  const provider = new ImpersonatedGeminiCredentialProvider({
    getSourceClient: async () => makeMockSourceClient(CANONICAL_BACKEND_RUNTIME_SA)
  });

  assert.throws(
    () => provider.resolveTargetServiceAccount({ NODE_ENV: 'production' }),
    (err: unknown) => {
      assert.ok(err instanceof GeminiImpersonationError);
      assert.equal(err.code, 'MISSING_TARGET_IDENTITY');
      assert.equal(err.httpStatus, 503);
      return true;
    }
  );

  await assert.rejects(
    () => provider.getImpersonatedCredentials({ NODE_ENV: 'production' }),
    (err: unknown) => {
      assert.ok(err instanceof GeminiImpersonationError);
      assert.equal(err.code, 'MISSING_TARGET_IDENTITY');
      return true;
    }
  );
});

test('6. Impersonation permission failure (403 / PERMISSION_DENIED) fails closed and evicts cache', async () => {
  let attempts = 0;
  const permissionErr = Object.assign(
    new Error('Permission iam.serviceAccounts.getAccessToken denied on resource'),
    { status: 403, code: 'PERMISSION_DENIED' }
  );

  const provider = new ImpersonatedGeminiCredentialProvider({
    getSourceClient: async () => makeMockSourceClient(CANONICAL_BACKEND_RUNTIME_SA),
    createImpersonatedClient: () =>
      makeMockImpersonatedClient({
        failWith: permissionErr,
        onGetAccessToken: () => {
          attempts += 1;
        }
      })
  });

  const prodEnv = makeProdEnv();
  await assert.rejects(
    () => provider.getImpersonatedCredentials(prodEnv),
    (err: unknown) => {
      assert.ok(err instanceof GeminiImpersonationError);
      assert.equal(err.code, 'IMPERSONATION_PERMISSION_DENIED');
      assert.equal(err.httpStatus, 503);
      return true;
    }
  );

  // Failed promise must be evicted from cache so recovery is possible once IAM/metadata recovers
  assert.equal(provider.getDiagnostics(prodEnv).cachedCredentialEntries, 0);
  assert.equal(attempts, 1);
});

test('7. No production fallback to direct ADC when AI_IMPERSONATED_SERVICE_ACCOUNT is missing', async () => {
  const prodWithoutTarget: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    K_SERVICE: 'unified-backend',
    GOOGLE_CLOUD_PROJECT: 'curious-subject-477114-e4',
    GOOGLE_CLOUD_LOCATION: 'europe-west1',
    GOOGLE_GENAI_USE_VERTEXAI: 'true'
  };

  assert.equal(resolveGeminiAuthMode(prodWithoutTarget), 'unconfigured');
  assert.equal(resolveGeminiRuntimeConfig(prodWithoutTarget).authMode, 'unconfigured');

  let genAiConstructed = false;
  const provider = new ImpersonatedGeminiCredentialProvider({
    getSourceClient: async () => makeMockSourceClient(CANONICAL_BACKEND_RUNTIME_SA),
    createGoogleGenAi: () => {
      genAiConstructed = true;
      return {} as unknown as GoogleGenAI;
    }
  });

  await assert.rejects(
    () => provider.getGenAiClient(prodWithoutTarget),
    (err: unknown) => {
      assert.ok(err instanceof GeminiImpersonationError);
      assert.equal(err.code, 'MISSING_TARGET_IDENTITY');
      return true;
    }
  );
  assert.equal(genAiConstructed, false);
});

test('8. No production fallback to API-key authentication even if GEMINI_API_KEY is present', async () => {
  const prodWithApiKeyOnly: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    K_SERVICE: 'unified-backend',
    GOOGLE_CLOUD_PROJECT: 'curious-subject-477114-e4',
    GOOGLE_CLOUD_LOCATION: 'europe-west1',
    GEMINI_API_KEY: 'live-api-key-that-must-not-be-used-in-production'
  };

  assert.equal(resolveGeminiAuthMode(prodWithApiKeyOnly), 'unconfigured');

  let genAiConstructed = false;
  const provider = new ImpersonatedGeminiCredentialProvider({
    getSourceClient: async () => makeMockSourceClient(CANONICAL_BACKEND_RUNTIME_SA),
    createGoogleGenAi: () => {
      genAiConstructed = true;
      return {} as unknown as GoogleGenAI;
    }
  });

  await assert.rejects(
    () => provider.getGenAiClient(prodWithApiKeyOnly),
    (err: unknown) => {
      assert.ok(err instanceof GeminiImpersonationError);
      assert.equal(err.code, 'PRODUCTION_FALLBACK_FORBIDDEN');
      return true;
    }
  );
  assert.equal(genAiConstructed, false);

  // Even when BOTH AI_IMPERSONATED_SERVICE_ACCOUNT and GEMINI_API_KEY are set in production,
  // impersonation is strictly chosen and apiKey is never forwarded to GoogleGenAI.
  let capturedOpts: GoogleGenAIOptions | null = null;
  const providerWithBoth = new ImpersonatedGeminiCredentialProvider({
    getSourceClient: async () => makeMockSourceClient(CANONICAL_BACKEND_RUNTIME_SA),
    createImpersonatedClient: () => makeMockImpersonatedClient(),
    createGoogleGenAi: opts => {
      capturedOpts = opts;
      return { models: {} } as unknown as GoogleGenAI;
    }
  });

  const prodWithBoth = makeProdEnv({ GEMINI_API_KEY: 'must-be-ignored-in-prod' });
  const { runtimeConfig } = await providerWithBoth.getGenAiClient(prodWithBoth);
  assert.equal(runtimeConfig.authMode, 'vertex_ai_impersonated');
  assert.equal((capturedOpts as GoogleGenAIOptions | null)?.vertexai, true);
  assert.equal((capturedOpts as GoogleGenAIOptions | null)?.apiKey, undefined);
});

test('9. Shared credential provider is used by ALL migrated backend Gemini services and is the sole GoogleGenAI factory', async () => {
  const prodEnv = makeProdEnv();
  let generateCalls = 0;
  let embedCalls = 0;
  let impersonatedCtorCount = 0;
  let genAiCtorCount = 0;

  const mockGenAi = {
    models: {
      generateContent: async (req: { model: string; config?: { imageConfig?: unknown } }) => {
        generateCalls += 1;
        if (req.config?.imageConfig) {
          return {
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }]
                }
              }
            ]
          };
        }
        return {
          text: JSON.stringify({
            conceptAccurate: true,
            labelsMatchExplanation: true,
            captionMatchesImage: true,
            unitsAndValuesConsistent: true,
            contradictions: [],
            missingLabels: [],
            summary: 'Verified illustration'
          }),
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 12, totalTokenCount: 22 }
        };
      },
      embedContent: async () => {
        embedCalls += 1;
        return { embeddings: [{ values: [0.1, 0.2, 0.3] }] };
      }
    }
  } as unknown as GoogleGenAI;

  const sharedProvider = new ImpersonatedGeminiCredentialProvider({
    getSourceClient: async () => makeMockSourceClient(CANONICAL_BACKEND_RUNTIME_SA),
    createImpersonatedClient: () => {
      impersonatedCtorCount += 1;
      return makeMockImpersonatedClient();
    },
    createGoogleGenAi: () => {
      genAiCtorCount += 1;
      return mockGenAi;
    }
  });

  const runtimeConfig = resolveGeminiRuntimeConfig(prodEnv);

  // Service 1: Central AI Gateway Gemini provider
  const gatewayTransport = createDefaultGeminiTransport(sharedProvider, () => prodEnv);
  const gwRes = await gatewayTransport.generateContent(runtimeConfig, {
    model: 'gemini-2.5-flash',
    contents: 'Explain photosynthesis',
    config: { systemInstruction: 'Be accurate', temperature: 0.2 }
  });
  assert.ok(gwRes.text);

  // Service 2: School Assessment Generation & Embeddings
  const assessmentTransport = createDefaultGeminiAssessmentTransport(sharedProvider, () => prodEnv);
  const assessRes = await assessmentTransport.generateQuestionsJson({
    runtimeConfig,
    modelId: 'gemini-2.5-flash',
    systemInstruction: 'Return JSON',
    userPrompt: 'Generate 1 question',
    responseSchema: {},
    timeoutMs: 5000
  });
  assert.ok(assessRes.rawText);
  const embedding = await assessmentTransport.embedText?.({
    runtimeConfig,
    modelId: 'gemini-embedding-001',
    text: 'Photosynthesis converts light energy'
  });
  assert.deepEqual(embedding, [0.1, 0.2, 0.3]);

  // Service 3: Textbook Illustration Governance (image render + multimodal vision inspection)
  const visualTransport = createDefaultVisualTransport(sharedProvider, () => prodEnv);
  const rendered = await visualTransport.renderIllustrationImage({
    model: 'gemini-3.1-flash-lite-image',
    prompt: 'Labelled diagram of a plant cell',
    aspectRatio: '4:3'
  });
  assert.equal(rendered.mimeType, 'image/png');
  const inspected = await visualTransport.inspectRenderedIllustration({
    model: 'gemini-4-hydrogen',
    mimeType: rendered.mimeType,
    base64Data: rendered.base64Data,
    specification: {
      illustrationTitle: 'Plant Cell',
      illustrationType: 'labelled_diagram',
      conceptDescription: 'Basic structure of a plant cell',
      requiredComponents: ['cell wall', 'nucleus'],
      requiredLabels: ['Cell wall', 'Nucleus'],
      caption: 'Figure 1: Plant cell',
      verbalExplanation: 'A plant cell has a rigid cell wall and a nucleus.',
      valuesUnitsSymbols: [],
      lessonExcerpt: 'Plant cells contain a cell wall and nucleus.'
    }
  });
  assert.equal(inspected.conceptAccurate, true);

  // All 3 services shared the exact same cached impersonated credential & GoogleGenAI client
  assert.equal(impersonatedCtorCount, 1);
  assert.equal(genAiCtorCount, 1);
  assert.equal(generateCalls, 4);
  assert.equal(embedCalls, 1);

  // Repository source scan: `new GoogleGenAI(` must appear ONLY in server/ai/impersonatedGeminiCredentials.ts
  const serverFiles = walkFiles(path.join(WORKSPACE_ROOT, 'server'), new Set(['.ts', '.tsx', '.js']));
  const factories: string[] = [];
  for (const file of serverFiles) {
    if (file.endsWith('.test.ts')) continue;
    const content = fs.readFileSync(file, 'utf8');
    if (/\bnew\s+GoogleGenAI\s*\(/.test(content)) {
      factories.push(path.relative(WORKSPACE_ROOT, file));
    }
  }
  assert.deepEqual(factories, ['server/ai/impersonatedGeminiCredentials.ts']);
});

test('10. Zero frontend credential exposure and intact Cloud Run backend-runtime service identity', () => {
  const frontendRoots = [
    path.join(WORKSPACE_ROOT, 'src'),
    path.join(WORKSPACE_ROOT, 'apps', 'curriculum-server'),
    path.join(WORKSPACE_ROOT, 'apps', 'curriculum-flow')
  ];
  const forbiddenPatterns = [
    /impersonatedGeminiCredentials/,
    /google-auth-library/,
    /AI_IMPERSONATED_SERVICE_ACCOUNT/,
    /ais-gemini-key-896645ef4fc7445/,
    /from\s+['"]@google\/genai['"]/
  ];

  for (const root of frontendRoots) {
    const files = walkFiles(root, new Set(['.ts', '.tsx', '.js', '.jsx', '.html']));
    for (const file of files) {
      if (file.endsWith('.test.ts') || file.endsWith('.test.tsx')) continue;
      const content = fs.readFileSync(file, 'utf8');
      for (const pattern of forbiddenPatterns) {
        assert.equal(
          pattern.test(content),
          false,
          `Frontend file ${path.relative(WORKSPACE_ROOT, file)} must not match ${pattern}`
        );
      }
    }
  }

  // Verify Vite build configs do not expose Gemini secrets or impersonation env vars to browser bundles
  for (const viteConfigName of ['vite.config.ts', 'vite.server.config.ts', 'vite.flow.config.ts']) {
    const vitePath = path.join(WORKSPACE_ROOT, viteConfigName);
    if (!fs.existsSync(vitePath)) continue;
    const content = fs.readFileSync(vitePath, 'utf8');
    assert.equal(/AI_IMPERSONATED_SERVICE_ACCOUNT/.test(content), false);
    assert.equal(/GOOGLE_APPLICATION_CREDENTIALS/.test(content), false);
    assert.equal(/ais-gemini-key-896645ef4fc7445/.test(content), false);
  }

  // Verify unified-backend Cloud Run spec preserves backend-runtime identity and adds impersonation env var without static keys
  const cloudRunYaml = fs.readFileSync(
    path.join(WORKSPACE_ROOT, 'deploy', 'cloud-run', 'unified-backend-service.yaml'),
    'utf8'
  );
  assert.match(
    cloudRunYaml,
    /serviceAccountName:\s*backend-runtime@curious-subject-477114-e4\.iam\.gserviceaccount\.com/
  );
  assert.match(cloudRunYaml, /name:\s*AI_IMPERSONATED_SERVICE_ACCOUNT/);
  assert.match(
    cloudRunYaml,
    /value:\s*"?ais-gemini-key-896645ef4fc7445@797788066041\.iam\.gserviceaccount\.com"?/
  );
  assert.equal(/GOOGLE_APPLICATION_CREDENTIALS|PRIVATE_KEY|SERVICE_ACCOUNT_KEY/i.test(cloudRunYaml), false);
});
