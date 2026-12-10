import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ARCHITECTURE_BOUNDARIES,
  CENTRAL_SHARED_SERVICE_REGISTRY,
  getCentralSharedService,
  getSharedServicePermission
} from './registry';
import {
  evaluateSharedServiceAccess,
  sharedServiceDiscovery,
  sharedServiceHealth
} from './authorization';
import { evaluateProductionCapabilityGate } from '../capabilities/productionCapabilityRegistry';
import { GoogleGeminiProviderAdapter, type GeminiTransport } from '../ai/geminiProvider';
import { CentralAiGatewayService } from '../ai/gatewayService';
import { AiGatewayError } from '../ai/types';

const INSTANCE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

test('Central AI Gateway (Feature 30) is registered in CENTRAL_SHARED_SERVICE_REGISTRY and ARCHITECTURE_BOUNDARIES', () => {
  const svc = getCentralSharedService('central_ai_gateway');
  assert.ok(svc, 'central_ai_gateway must be registered');
  assert.equal(svc.owner, 'Curriculum Server Platform');
  assert.equal(svc.availability, 'available');
  assert.equal(svc.provisioningStatus, 'provisioned');
  assert.equal(svc.entitlementRequired, true);
  assert.ok(svc.operations.includes('ai.curriculum.generate'));
  assert.ok(svc.operations.includes('ai.question_bank.generate'));
  assert.ok(CENTRAL_SHARED_SERVICE_REGISTRY.some(s => s.id === 'central_ai_gateway'));
  assert.ok(ARCHITECTURE_BOUNDARIES.central_shared_services.includes('central_ai_gateway'));

  assert.equal(getSharedServicePermission('central_ai_gateway', 'discover'), 'shared.ai_gateway.discover');
  assert.equal(getSharedServicePermission('central_ai_gateway', 'authorize'), 'shared.ai_gateway.authorize');
  assert.equal(getSharedServicePermission('central_ai_gateway', 'health'), 'shared.ai_gateway.health');
  assert.equal(getSharedServicePermission('central_ai_gateway', 'consume'), 'shared.ai_gateway.consume');

  const discovery = sharedServiceDiscovery('central_ai_gateway');
  assert.ok(discovery);
  assert.equal(discovery.service.id, 'central_ai_gateway');

  const health = sharedServiceHealth('central_ai_gateway');
  assert.ok(health);
  assert.equal(health.status, 'healthy');
});

test('Central AI Gateway shared routes pass production capability gate', () => {
  assert.equal(evaluateProductionCapabilityGate('GET', '/shared/ai-gateway/discovery').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('GET', '/shared/ai-gateway/health').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('POST', '/shared/ai-gateway/authorization').allowed, true);
});

test('Central AI Gateway entitlement and authorization evaluation enforces strict dependency & entitlement boundaries', () => {
  const validRow = {
    application_id: 'app_curriculum_flow',
    application_status: 'active',
    service_dependencies: ['central_ai_gateway'],
    entitlement_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    entitlement_status: 'active',
    entitlement_expires_at: new Date(Date.now() + 86_400_000),
    entitlement_revoked_at: null
  };

  // Allowed when dependency declared, entitlement active, permission granted, operation supported
  const allowed = evaluateSharedServiceAccess({
    serviceId: 'central_ai_gateway',
    operation: 'authorize',
    requestedOperation: 'ai.curriculum.generate',
    applicationInstanceId: INSTANCE_ID,
    row: validRow,
    hasPermissions: () => true,
    entitlementMode: 'strict'
  });
  assert.equal(allowed.allowed, true);

  // Blocked when central_ai_gateway not declared in centralServiceDependencies
  const missingDep = evaluateSharedServiceAccess({
    serviceId: 'central_ai_gateway',
    operation: 'authorize',
    requestedOperation: 'ai.curriculum.generate',
    applicationInstanceId: INSTANCE_ID,
    row: { ...validRow, service_dependencies: ['central_curriculum'] },
    hasPermissions: () => true,
    entitlementMode: 'strict'
  });
  assert.equal(missingDep.allowed, false);
  assert.equal(missingDep.reason, 'SERVICE_DEPENDENCY_NOT_DECLARED');

  // Blocked when entitlement revoked
  const revoked = evaluateSharedServiceAccess({
    serviceId: 'central_ai_gateway',
    operation: 'authorize',
    requestedOperation: 'ai.curriculum.generate',
    applicationInstanceId: INSTANCE_ID,
    row: { ...validRow, entitlement_status: 'revoked', entitlement_revoked_at: new Date() },
    hasPermissions: () => true,
    entitlementMode: 'strict'
  });
  assert.equal(revoked.allowed, false);
  assert.equal(revoked.reason, 'SERVICE_ENTITLEMENT_REVOKED');

  // Blocked when entitlement missing in strict mode
  const missingEnt = evaluateSharedServiceAccess({
    serviceId: 'central_ai_gateway',
    operation: 'authorize',
    requestedOperation: 'ai.curriculum.generate',
    applicationInstanceId: INSTANCE_ID,
    row: { ...validRow, entitlement_id: null, entitlement_status: null, entitlement_expires_at: null },
    hasPermissions: () => true,
    entitlementMode: 'strict'
  });
  assert.equal(missingEnt.allowed, false);
  assert.equal(missingEnt.reason, 'SERVICE_ENTITLEMENT_MISSING');
});

test('Gemini provider adapter circuit breaker opens after consecutive failures and degrades gateway health cleanly', async () => {
  // 1. Unconfigured provider fails closed with PROVIDER_UNAVAILABLE
  const unconfiguredProvider = new GoogleGeminiProviderAdapter(undefined, () => ({}));
  await assert.rejects(
    () =>
      unconfiguredProvider.generate({
        modelId: 'gemini-3.1-flash-lite',
        systemInstruction: 'System',
        contents: 'Explain photosynthesis',
        responseMimeType: 'text/plain',
        correlationId: 'corr-unit-test',
        temperature: 0.2,
        timeoutMs: 1000,
        maxRetries: 1,
        label: 'unit-test'
      }),
    (err: unknown) => err instanceof AiGatewayError && err.code === 'PROVIDER_UNAVAILABLE'
  );

  // 2. Failing transport trips circuit breaker after failureThreshold=2
  let transportCalls = 0;
  const failingTransport: GeminiTransport = {
    async generateContent() {
      transportCalls += 1;
      throw new Error('Upstream 503 Service Unavailable');
    }
  };
  const cbProvider = new GoogleGeminiProviderAdapter(
    failingTransport,
    () => ({ GEMINI_API_KEY: 'test-stub-key-not-live' }),
    { failureThreshold: 2, cooldownMs: 60_000 }
  );
  assert.equal(cbProvider.getCircuitBreakerState().state, 'closed');

  const req = {
    modelId: 'gemini-3.1-flash-lite',
    systemInstruction: 'System',
    contents: 'Hello',
    responseMimeType: 'text/plain' as const,
    correlationId: 'corr-cb-test',
    temperature: 0.2,
    timeoutMs: 1000,
    maxRetries: 1,
    label: 'cb-test'
  };
  await assert.rejects(() => cbProvider.generate(req));
  await assert.rejects(() => cbProvider.generate(req));
  assert.equal(cbProvider.getCircuitBreakerState().state, 'open');
  const callsBeforeOpen = transportCalls;

  // 3. While open, subsequent requests short-circuit without calling upstream transport
  await assert.rejects(
    () => cbProvider.generate(req),
    (err: unknown) => err instanceof AiGatewayError && err.code === 'PROVIDER_UNAVAILABLE' && err.details?.circuitBreakerState === 'open'
  );
  assert.equal(transportCalls, callsBeforeOpen);

  // 4. CentralAiGatewayService.getHealth reflects open circuit breaker as degraded / not ready
  const gateway = new CentralAiGatewayService({ provider: cbProvider, getEnv: () => ({ GEMINI_API_KEY: 'test-stub-key-not-live' }) });
  const health = gateway.getHealth();
  assert.equal(health.gatewayReady, false);
  assert.equal(health.circuitBreaker?.state, 'open');
});
