/**
 * Curriculum Server — End-to-End Domain Provisioning Acceptance Test Suite
 *
 * Independent production-readiness acceptance verification covering Scenarios A–G
 * with ZERO live external network, DNS, registrar, TLS, GCP, or production DB mutations:
 *
 *  Scenario A — Platform-managed school subdomain (`school-slug.curriculumflow.com.ng`)
 *  Scenario B — Customer-owned domain (both external DNS manual flow & GO54 provider flow)
 *  Scenario C — GO54 provider (UTC-hour HMAC-SHA256 auth, DNS writes, readback, idempotency, errors)
 *  Scenario D — Go45 fail-closed verification (every operation returns PROVIDER_API_UNVERIFIED / 501)
 *  Scenario E — Dedicated school deployment isolation (never falls back to shared curriculum-flow or curriculum-server)
 *  Scenario F — Security failures (all 14 mandatory security & governance failure cases)
 *  Scenario G — Multi-stage failure recovery, durable checkpoints, idempotency & work preservation
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  classifyIpAddressSafety,
  TrustedDomainVerificationService,
  validatePlatformSchoolSubdomain,
  type TlsProbeResult
} from './domainVerificationService';
import {
  computeGo54AuthToken,
  getRegistrarCapabilityMatrix,
  Go45RegistrarAdapter,
  Go54RegistrarAdapter,
  RegistrarAdapterError
} from './registrarAdapters';
import { DnsExecutionService } from './dnsExecutionService';
import {
  createSchoolDomainProvisioningAdapter,
  DomainLifecycleError,
  DomainLifecycleService
} from './domainLifecycleService';
import {
  CsIimeCapacityAndPlacementEngine,
  CsIimeCapacityError,
  NodeDnsTlsVerifier
} from '../csiime/capacityAndPlacementEngine';
import { InMemoryCsIimeLedgerStore } from '../csiime/ledgerRepository';
import { CsTameApplicationRouter } from '../cstame/applicationRouter';
import { CsTamePolicyEngine } from '../cstame/policyEngine';
import {
  InMemoryCsTameStore,
  PostgresCsTameRepository
} from '../cstame/repository';
import type { DatabasePool } from '../db/postgres';
import { FeatureProvisioningOrchestrator } from '../features/provisioningOrchestrator';
import { InMemorySchoolProvisioningLifecycleStore } from '../provisioning/schoolProvisioningLifecycle';
import {
  buildDisposableSchoolRequest,
  createSimulatedDryRunAdapters
} from '../provisioning/schoolProvisioningDryRun';

process.env.CONTROL_PLANE_SECRET = 'acceptance-test-only-control-plane-key-32-chars';

const VALID_DIGEST =
  'europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-flow@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function validTlsResult(hostname: string, daysRemaining = 80): TlsProbeResult {
  const now = Date.now();
  return {
    connected: true,
    authorized: true,
    authorizationError: null,
    hostnameMatchesCert: true,
    protocol: 'TLSv1.3',
    issuer: 'Google Trust Services',
    subject: hostname,
    sanList: [hostname],
    fingerprint256: 'AA:BB:CC:DD:EE:FF:00:11',
    validFrom: new Date(now - 10 * 86_400_000).toISOString(),
    validTo: new Date(now + daysRemaining * 86_400_000).toISOString(),
    expired: daysRemaining <= 0,
    notYetValid: false,
    daysRemaining,
    revoked: false,
    revocationChecked: true,
    error: null
  };
}

function createMockGo54ZoneAdapter(options: {
  domain: string;
  initialRecords: Array<{ recid: string; hostname: string; type: string; address: string; ttl: number; priority?: number }>;
  username?: string;
  apiKey?: string;
  fixedNow?: Date;
}) {
  const username = options.username ?? 'reseller@curriculumserver.com.ng';
  const apiKey = options.apiKey ?? 'mock-go54-secret-key';
  const fixedNow = options.fixedNow ?? new Date('2026-12-31T10:15:00Z');
  const expectedToken = computeGo54AuthToken(username, apiKey, fixedNow);

  let records = options.initialRecords.map(r => ({ ...r }));
  let postWriteCount = 0;
  let getReadCount = 0;

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    assert.equal(headers.username, username);
    assert.equal(headers.token, expectedToken);

    if (url.endsWith(`/domains/${options.domain}/dns`) && init?.method === 'GET') {
      getReadCount += 1;
      return new Response(JSON.stringify({ dnsrecords: records }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (url.endsWith(`/domains/${options.domain}/dns`) && init?.method === 'POST') {
      postWriteCount += 1;
      const bodyParams = new URLSearchParams(String(init.body || ''));
      const parsed: typeof records = [];
      let idx = 0;
      while (bodyParams.has(`dnsrecords[${idx}][type]`)) {
        parsed.push({
          recid: `rec-${idx}`,
          hostname: bodyParams.get(`dnsrecords[${idx}][hostname]`) || '',
          type: bodyParams.get(`dnsrecords[${idx}][type]`) || '',
          address: bodyParams.get(`dnsrecords[${idx}][address]`) || '',
          ttl: Number(bodyParams.get(`dnsrecords[${idx}][ttl]`) || 300),
          ...(bodyParams.get(`dnsrecords[${idx}][priority]`)
            ? { priority: Number(bodyParams.get(`dnsrecords[${idx}][priority]`)) }
            : {})
        });
        idx += 1;
      }
      records = parsed;
      return new Response(JSON.stringify({ result: 'success' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (url.endsWith('/domains/lookup')) {
      return new Response(
        JSON.stringify({
          results: [{ domainName: options.domain, status: 'available', isPremium: false, currency: 'NGN' }]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  }) as typeof fetch;

  const adapter = new Go54RegistrarAdapter(
    {
      username,
      apiKey,
      apiBaseUrl: 'https://sandbox.go54.invalid/api/index.php',
      now: () => fixedNow
    },
    mockFetch
  );

  return {
    adapter,
    getRecords: () => records,
    getPostWriteCount: () => postWriteCount,
    getGetReadCount: () => getReadCount,
    expectedToken
  };
}

// =============================================================================
// SCENARIO A — Platform-managed school subdomain (`school-slug.curriculumflow.com.ng`)
// =============================================================================

test('[Scenario A] Platform-managed school subdomain completes full end-to-end chain from registration through CS-IIME placement, DNS, TLS, CS-TAME routing, HTTPS identity, and school activation', async () => {
  const slug = 'kings-academy';
  const validatedSubdomain = validatePlatformSchoolSubdomain(slug);
  assert.equal(validatedSubdomain.hostname, 'kings-academy.curriculumflow.com.ng');

  const csTameStore = new InMemoryCsTameStore();
  const router = new CsTameApplicationRouter(csTameStore, new CsTamePolicyEngine(csTameStore));
  const csiimeLedger = new InMemoryCsIimeLedgerStore();
  const lifecycleStore = new InMemorySchoolProvisioningLifecycleStore();
  const orchestrator = new FeatureProvisioningOrchestrator({} as unknown as DatabasePool, process.env, {
    lifecycleStore
  });

  // Mock GO54 managing curriculumflow.com.ng parent zone with existing root records
  const mockZone = createMockGo54ZoneAdapter({
    domain: 'curriculumflow.com.ng',
    initialRecords: [
      { recid: '1', hostname: '@', type: 'MX', address: 'mail.curriculumflow.com.ng', ttl: 3600, priority: 10 },
      { recid: '2', hostname: '@', type: 'TXT', address: 'v=spf1 include:_spf.google.com ~all', ttl: 3600 }
    ]
  });

  // Verification probes read directly from the mocked GO54 zone state
  const verifier = new TrustedDomainVerificationService({
    probes: {
      resolveTxt: async () => [],
      resolveCname: async (host) => {
        const label = host.replace(/\.curriculumflow\.com\.ng$/i, '').toLowerCase();
        const full = host.toLowerCase();
        const match = mockZone
          .getRecords()
          .find(r => r.type.toUpperCase() === 'CNAME' && (r.hostname.toLowerCase() === label || r.hostname.toLowerCase() === full));
        return match ? [match.address] : [];
      },
      resolve4: async (host) => {
        const label = host.replace(/\.curriculumflow\.com\.ng$/i, '').toLowerCase();
        const full = host.toLowerCase();
        const hasCname = mockZone
          .getRecords()
          .some(r => r.type.toUpperCase() === 'CNAME' && (r.hostname.toLowerCase() === label || r.hostname.toLowerCase() === full));
        return hasCname ? ['34.117.59.81'] : [];
      },
      resolve6: async () => [],
      probeTls: async ({ hostname }) => validTlsResult(hostname, 85),
      probeHttpsHealth: async () => ({
        reachable: true,
        statusCode: 200,
        redirectBlocked: false,
        redirectLocation: null,
        expectedAppIdentityMatched: true,
        observedAppIdentity: 'curriculum_flow',
        latencyMs: 14,
        error: null
      })
    }
  });

  const csiimeEngine = new CsIimeCapacityAndPlacementEngine(csiimeLedger, {
    dnsTlsVerifier: new NodeDnsTlsVerifier({
      expectedIngressTarget: 'ghs.googlehosted.com',
      approvedIngressIps: ['34.117.59.81'],
      verificationService: verifier
    })
  });

  const dnsExec = new DnsExecutionService({ go54: mockZone.adapter }, { verificationService: verifier });
  const domainLifecycle = new DomainLifecycleService({ router, verifier, registrarAdapters: { go54: mockZone.adapter } });
  const { adapters: baseAdapters } = createSimulatedDryRunAdapters();

  let assignedPlacementId = '';

  const request = buildDisposableSchoolRequest({
    slug,
    architecture: 'shared_database',
    paymentReference: 'PAY-DRYRUN-SETTLED-001',
    piamApprovalId: 'PIAM-DRYRUN-APPROVED-001'
  });

  const initiated = await orchestrator.initiateSchoolProvisioningLifecycle({
    rawPayload: request,
    idempotencyKey: `scenario-a-${randomUUID()}`,
    initiatedBy: 'platform-admin@curriculumserver.com.ng',
    executionStrategy: 'sync',
    executionMode: 'dry_run_simulated',
    adapters: {
      ...baseAdapters,
      provisionAndVerifyDomain: async (input) => {
        const { operation, deployment } = input;
        // CS-IIME placement evaluation & assignment before route binding
        const rec = await csiimeEngine.evaluateSchoolPlacement({
          tenantId: operation.tenantId,
          expectedStudents: 1200,
          expectedConcurrentUsers: 220,
          isolationRequirement: 'standard'
        });
        assert.equal(rec.targetApplication, 'curriculum_flow');
        assert.equal(rec.curriculumServerIsolated, true);
        assert.equal(rec.recommendedCloudRunService, 'curriculum-flow');

        const targetServiceUrl = deployment.endpointUrl || 'https://curriculumflow.com.ng';
        const placement = await csiimeEngine.assignSchoolPlacement({
          tenantId: operation.tenantId,
          schoolId: operation.schoolId,
          applicationInstanceId: operation.applicationInstanceId,
          placementMode: rec.recommendedPlacementMode,
          cloudRunServiceName: rec.recommendedCloudRunService,
          cloudRunServiceUrl: targetServiceUrl,
          pinnedImageDigest: VALID_DIGEST,
          databaseStrategy: rec.databaseStrategy,
          storageStrategy: rec.storageStrategy,
          expectedStudents: 1200,
          expectedConcurrentUsers: 220,
          rationale: 'Scenario A shared Curriculum Flow subdomain placement',
          requestedBy: 'platform-admin@curriculumserver.com.ng'
        });
        assignedPlacementId = placement.placementId;

        // Execute GO54 DNS write against the registered parent apex zone `curriculumflow.com.ng`
        const go54Upsert = await mockZone.adapter.upsertDnsRecord({
          domainName: 'curriculumflow.com.ng',
          hostName: validatedSubdomain.hostname,
          recordType: 'CNAME',
          recordValue: 'ghs.googlehosted.com',
          ttlSeconds: 300,
          idempotencyKey: `scenario-a-cname-${slug}`
        });
        assert.equal(go54Upsert.action, 'created');

        const adapterFn = createSchoolDomainProvisioningAdapter({
          resolveConfig: () => ({
            domainType: 'platform_subdomain',
            requestedHostnameOrSlug: slug,
            registrarProvider: 'external_dns',
            placementId: placement.placementId,
            deploymentModel: 'shared_multitenant',
            targetServiceName: placement.cloudRunServiceName,
            targetServiceUrl,
            expectedCnameTargets: ['ghs.googlehosted.com'],
            approvedIngressIps: ['34.117.59.81'],
            expectedAppIdentity: 'curriculum_flow'
          }),
          dnsExecutionService: dnsExec,
          verificationService: verifier,
          router,
          lifecycleService: domainLifecycle
        });
        const checkpoint = await adapterFn(input);

        // Also register and independently verify route in CS-IIME ledger
        const csRoute = await csiimeEngine.registerTenantWorkloadRoute({
          tenantId: operation.tenantId,
          schoolId: operation.schoolId,
          applicationInstanceId: operation.applicationInstanceId,
          hostname: checkpoint.hostname,
          routeType: 'platform_subdomain',
          placementId: placement.placementId,
          targetServiceUrl,
          requestedBy: 'platform-admin@curriculumserver.com.ng'
        });
        const activatedRoute = await csiimeEngine.verifyAndActivateTenantRoute(checkpoint.hostname, {
          requestedBy: 'domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com'
        });
        assert.equal(activatedRoute.verificationStatus, 'verified');
        assert.equal(activatedRoute.tlsStatus, 'verified');

        return checkpoint;
      }
    }
  });

  // Verify pre-activation checkpoints & readiness
  assert.equal(initiated.operation.currentState, 'admin_invitation_sent', `Expected admin_invitation_sent, got ${initiated.operation.currentState}: ${JSON.stringify(initiated.operation.failure)}`);
  assert.ok(initiated.operation.checkpoints.commercial?.authorized);
  assert.ok(initiated.operation.checkpoints.piam?.approved);
  assert.ok(initiated.operation.checkpoints.database);
  assert.ok(initiated.operation.checkpoints.applicationDeployment);
  assert.equal(initiated.operation.checkpoints.domainProvisioning?.hostname, 'kings-academy.curriculumflow.com.ng');
  assert.equal(initiated.operation.checkpoints.domainProvisioning?.dnsDestinationVerified, true);
  assert.equal(initiated.operation.checkpoints.domainProvisioning?.tlsVerified, true);
  assert.equal(initiated.operation.checkpoints.domainProvisioning?.httpsHealthVerified, true);
  assert.equal(initiated.operation.checkpoints.domainProvisioning?.routeRegistered, true);

  // Confirm GO54 wrote CNAME and preserved pre-existing MX & SPF records
  const records = mockZone.getRecords();
  assert.equal(
    records.some(
      r =>
        r.type === 'CNAME' &&
        (r.hostname === 'kings-academy' || r.hostname === 'kings-academy.curriculumflow.com.ng') &&
        r.address === 'ghs.googlehosted.com'
    ),
    true
  );
  assert.equal(records.some(r => r.type === 'MX' && r.address === 'mail.curriculumflow.com.ng'), true);
  assert.equal(records.some(r => r.type === 'TXT' && r.address.includes('v=spf1')), true);

  // Confirm authoritative CS-TAME routing resolves to exact tenant/school/instance/placement
  const routeDecision = await router.resolveRoute({ hostname: 'kings-academy.curriculumflow.com.ng' });
  assert.equal(routeDecision.allowed, true);
  assert.equal(routeDecision.httpStatus, 200);
  assert.equal(routeDecision.entry?.tenantId, initiated.operation.tenantId);
  assert.equal(routeDecision.entry?.schoolId, initiated.operation.schoolId);
  assert.equal(routeDecision.entry?.applicationInstanceId, initiated.operation.applicationInstanceId);
  assert.equal(routeDecision.entry?.placementId, assignedPlacementId);
  assert.equal(routeDecision.entry?.targetServiceName, initiated.operation.checkpoints.applicationDeployment?.serviceName);
  assert.notEqual(routeDecision.entry?.targetServiceName, 'curriculum-server');
  assert.equal(routeDecision.entry?.routeType, 'tenant_subdomain');

  // Complete school administrator activation -> operational
  const commissioned = await orchestrator.completeAdministratorActivationAndCommission(
    initiated.operation.operationId,
    { rawToken: initiated.rawInvitationToken!, actor: 'principal@kings-academy.edu.ng' },
    baseAdapters
  );
  assert.equal(commissioned.currentState, 'operational');
});

// =============================================================================
// SCENARIO B — Customer-owned domain (External DNS & GO54 Provider Execution)
// =============================================================================

test('[Scenario B] Customer-owned domain supports both external DNS manual verification and GO54 automated provider execution', async () => {
  // --- Subcase B1: External DNS (manual TXT + CNAME instructions -> verify -> activate) ---
  {
    const csTameStore = new InMemoryCsTameStore();
    const router = new CsTameApplicationRouter(csTameStore, new CsTamePolicyEngine(csTameStore));
    const orchestrator = new FeatureProvisioningOrchestrator({} as unknown as DatabasePool, process.env, {
      lifecycleStore: new InMemorySchoolProvisioningLifecycleStore()
    });
    const { adapters: baseAdapters } = createSimulatedDryRunAdapters();

    let customerPublishedDns = false;
    const expectedToken = 'curriculum-domain-verify=stmarks-owner-token-99';

    const verifier = new TrustedDomainVerificationService({
      probes: {
        resolveTxt: async () => (customerPublishedDns ? [expectedToken] : []),
        resolveCname: async () => (customerPublishedDns ? ['ghs.googlehosted.com'] : []),
        resolve4: async () => (customerPublishedDns ? ['34.117.59.81'] : []),
        resolve6: async () => [],
        probeTls: async ({ hostname }) => validTlsResult(hostname, 75),
        probeHttpsHealth: async () => ({
          reachable: customerPublishedDns,
          statusCode: customerPublishedDns ? 200 : 503,
          redirectBlocked: false,
          redirectLocation: null,
          expectedAppIdentityMatched: true,
          observedAppIdentity: 'curriculum_flow',
          latencyMs: 19,
          error: customerPublishedDns ? null : 'DNS not propagated'
        })
      }
    });

    const dnsExec = new DnsExecutionService({}, { verificationService: verifier });
    const lifecycle = new DomainLifecycleService({ router, verifier });
    const adapters = {
      ...baseAdapters,
      provisionAndVerifyDomain: createSchoolDomainProvisioningAdapter({
        resolveConfig: () => ({
          domainType: 'custom_school_domain',
          requestedHostnameOrSlug: 'portal.stmarks.edu.ng',
          registrarProvider: 'external_dns',
          placementId: randomUUID(),
          deploymentModel: 'shared_multitenant',
          expectedCnameTargets: ['ghs.googlehosted.com'],
          approvedIngressIps: ['34.117.59.81'],
          expectedAppIdentity: 'curriculum_flow',
          ownershipTxtValue: expectedToken
        }),
        dnsExecutionService: dnsExec,
        verificationService: verifier,
        router,
        lifecycleService: lifecycle
      })
    };

    // Verify manual instructions are explicitly generated before DNS is published
    const manualPlan = await dnsExec.executeDnsProvisioning({
      domainName: 'stmarks.edu.ng',
      provider: 'external_dns',
      desiredRecords: [
        {
          hostName: '_curriculumserver-verify.portal.stmarks.edu.ng',
          recordType: 'TXT',
          recordValue: expectedToken,
          ttlSeconds: 300,
          purpose: 'ownership_txt'
        },
        {
          hostName: 'portal.stmarks.edu.ng',
          recordType: 'CNAME',
          recordValue: 'ghs.googlehosted.com',
          ttlSeconds: 300,
          purpose: 'ingress_routing'
        }
      ],
      expectedCnameTargets: ['ghs.googlehosted.com'],
      approvedIngressIps: ['34.117.59.81'],
      ownershipTxtName: '_curriculumserver-verify.portal.stmarks.edu.ng',
      ownershipTxtValue: expectedToken,
      verifyPublicPropagation: false
    });
    assert.equal(manualPlan.providerExecutionState, 'manual_dns_required');
    assert.equal(manualPlan.manualInstructions.some(i => i.includes('TXT') && i.includes(expectedToken)), true);
    assert.equal(manualPlan.manualInstructions.some(i => i.includes('CNAME') && i.includes('ghs.googlehosted.com')), true);

    const request = buildDisposableSchoolRequest({
      slug: 'stmarks-lagos',
      architecture: 'shared_database',
      paymentReference: 'PAY-DRYRUN-SETTLED-001',
      piamApprovalId: 'PIAM-DRYRUN-APPROVED-001'
    });

    const attempt1 = await orchestrator.initiateSchoolProvisioningLifecycle({
      rawPayload: request,
      idempotencyKey: `scenario-b1-${randomUUID()}`,
      initiatedBy: 'platform-admin',
      executionStrategy: 'sync',
      executionMode: 'dry_run_simulated',
      adapters
    });
    assert.equal(attempt1.operation.currentState, 'failed');
    assert.equal(attempt1.operation.failure?.code, 'DOMAIN_MANUAL_INTERVENTION_REQUIRED');
    assert.equal((await router.resolveRoute({ hostname: 'portal.stmarks.edu.ng' })).allowed, false);

    // Customer publishes TXT + CNAME -> retry activates cleanly
    customerPublishedDns = true;
    const retry = await orchestrator.retrySchoolProvisioningOperation(attempt1.operation.operationId, adapters, {
      actor: 'platform-admin'
    });
    assert.equal(retry.operation.currentState, 'admin_invitation_sent');
    assert.equal(retry.operation.checkpoints.domainProvisioning?.dnsOwnershipVerified, true);
    assert.equal(retry.operation.checkpoints.domainProvisioning?.dnsDestinationVerified, true);
    assert.equal(retry.operation.checkpoints.domainProvisioning?.tlsVerified, true);
    assert.equal(retry.operation.checkpoints.domainProvisioning?.httpsHealthVerified, true);
    assert.equal(retry.operation.checkpoints.domainProvisioning?.routeRegistered, true);
    const activeRoute = await router.resolveRoute({ hostname: 'portal.stmarks.edu.ng' });
    assert.equal(activeRoute.allowed, true);
    assert.equal(activeRoute.entry?.routeType, 'custom_domain');
  }

  // --- Subcase B2: GO54 automated DNS execution for customer-owned domain ---
  {
    const csTameStore = new InMemoryCsTameStore();
    const router = new CsTameApplicationRouter(csTameStore, new CsTamePolicyEngine(csTameStore));
    const orchestrator = new FeatureProvisioningOrchestrator({} as unknown as DatabasePool, process.env, {
      lifecycleStore: new InMemorySchoolProvisioningLifecycleStore()
    });
    const { adapters: baseAdapters } = createSimulatedDryRunAdapters();
    const expectedToken = 'curriculum-domain-verify=royalcollege-tok-77';

    const mockZone = createMockGo54ZoneAdapter({
      domain: 'royalcollege.edu.ng',
      initialRecords: [
        { recid: '1', hostname: '@', type: 'MX', address: 'aspmx.l.google.com', ttl: 3600, priority: 1 }
      ]
    });

    const verifier = new TrustedDomainVerificationService({
      probes: {
        resolveTxt: async () =>
          mockZone
            .getRecords()
            .filter(r => r.type.toUpperCase() === 'TXT')
            .map(r => r.address),
        resolveCname: async () =>
          mockZone
            .getRecords()
            .filter(
              r =>
                r.type.toUpperCase() === 'CNAME' &&
                (r.hostname.toLowerCase() === 'learn' || r.hostname.toLowerCase() === 'learn.royalcollege.edu.ng')
            )
            .map(r => r.address),
        resolve4: async () =>
          mockZone
            .getRecords()
            .some(
              r =>
                r.type.toUpperCase() === 'CNAME' &&
                (r.hostname.toLowerCase() === 'learn' || r.hostname.toLowerCase() === 'learn.royalcollege.edu.ng')
            )
            ? ['34.117.59.81']
            : [],
        resolve6: async () => [],
        probeTls: async ({ hostname }) => validTlsResult(hostname, 90),
        probeHttpsHealth: async () => ({
          reachable: true,
          statusCode: 200,
          redirectBlocked: false,
          redirectLocation: null,
          expectedAppIdentityMatched: true,
          observedAppIdentity: 'curriculum_flow',
          latencyMs: 12,
          error: null
        })
      }
    });

    const dnsExec = new DnsExecutionService({ go54: mockZone.adapter }, { verificationService: verifier });
    const lifecycle = new DomainLifecycleService({ router, verifier, registrarAdapters: { go54: mockZone.adapter } });

    const request = buildDisposableSchoolRequest({
      slug: 'royal-college',
      architecture: 'shared_database',
      paymentReference: 'PAY-DRYRUN-SETTLED-001',
      piamApprovalId: 'PIAM-DRYRUN-APPROVED-001'
    });

    // Execute GO54 DNS writes against the customer's registered apex zone `royalcollege.edu.ng`
    const go54DnsExec = await dnsExec.executeDnsProvisioning({
      domainName: 'royalcollege.edu.ng',
      provider: 'go54',
      desiredRecords: [
        {
          hostName: '_curriculumserver-verify.learn.royalcollege.edu.ng',
          recordType: 'TXT',
          recordValue: expectedToken,
          ttlSeconds: 300,
          purpose: 'ownership_txt'
        },
        {
          hostName: 'learn.royalcollege.edu.ng',
          recordType: 'CNAME',
          recordValue: 'ghs.googlehosted.com',
          ttlSeconds: 300,
          purpose: 'ingress_routing'
        }
      ],
      expectedCnameTargets: ['ghs.googlehosted.com'],
      approvedIngressIps: ['34.117.59.81'],
      ownershipTxtName: '_curriculumserver-verify.learn.royalcollege.edu.ng',
      ownershipTxtValue: expectedToken,
      verifyPublicPropagation: true
    });
    assert.equal(go54DnsExec.providerExecutionState, 'executed');

    const run = await orchestrator.initiateSchoolProvisioningLifecycle({
      rawPayload: request,
      idempotencyKey: `scenario-b2-${randomUUID()}`,
      initiatedBy: 'platform-admin',
      executionStrategy: 'sync',
      executionMode: 'dry_run_simulated',
      adapters: {
        ...baseAdapters,
        provisionAndVerifyDomain: createSchoolDomainProvisioningAdapter({
          resolveConfig: () => ({
            domainType: 'custom_school_domain',
            requestedHostnameOrSlug: 'learn.royalcollege.edu.ng',
            registrarProvider: 'external_dns',
            placementId: randomUUID(),
            deploymentModel: 'shared_multitenant',
            expectedCnameTargets: ['ghs.googlehosted.com'],
            approvedIngressIps: ['34.117.59.81'],
            expectedAppIdentity: 'curriculum_flow',
            ownershipTxtValue: expectedToken
          }),
          dnsExecutionService: dnsExec,
          verificationService: verifier,
          router,
          lifecycleService: lifecycle
        })
      }
    });

    assert.equal(run.operation.currentState, 'admin_invitation_sent', `Expected admin_invitation_sent, got ${run.operation.currentState}: ${JSON.stringify(run.operation.failure)}`);
    assert.equal(run.operation.checkpoints.domainProvisioning?.hostname, 'learn.royalcollege.edu.ng');
    assert.equal(run.operation.checkpoints.domainProvisioning?.routeRegistered, true);
    // Pre-existing MX survived untouched alongside new TXT + CNAME
    assert.equal(mockZone.getRecords().some(r => r.type === 'MX' && r.address === 'aspmx.l.google.com'), true);
    assert.equal(mockZone.getRecords().some(r => r.type === 'TXT' && r.address === expectedToken), true);
    assert.equal(
      mockZone
        .getRecords()
        .some(r => r.type === 'CNAME' && (r.hostname === 'learn' || r.hostname === 'learn.royalcollege.edu.ng')),
      true
    );

    const commissioned = await orchestrator.completeAdministratorActivationAndCommission(
      run.operation.operationId,
      { rawToken: run.rawInvitationToken!, actor: 'bursar@royalcollege.edu.ng' },
      baseAdapters
    );
    assert.equal(commissioned.currentState, 'operational');
  }
});

// =============================================================================
// SCENARIO C — GO54 provider (Mocked Auth, Writes, Readback, Idempotency, Errors)
// =============================================================================

test('[Scenario C] GO54 provider enforces UTC-hour HMAC-SHA256 auth, DNS writes, readback, idempotent retry, and accurate error classification', async () => {
  const mockZone = createMockGo54ZoneAdapter({
    domain: 'veritas.edu.ng',
    initialRecords: [
      { recid: '1', hostname: '@', type: 'MX', address: 'mx1.veritas.edu.ng', ttl: 3600, priority: 10 }
    ]
  });

  // 1. Auth token deterministic for fixed UTC hour
  const tokenCheck = computeGo54AuthToken(
    'reseller@curriculumserver.com.ng',
    'mock-go54-secret-key',
    new Date('2026-12-31T10:59:59Z')
  );
  assert.equal(tokenCheck, mockZone.expectedToken);

  // 2. Write + readback + idempotent retry (no duplicate POST)
  const w1 = await mockZone.adapter.upsertDnsRecord({
    domainName: 'veritas.edu.ng',
    hostName: 'portal.veritas.edu.ng',
    recordType: 'CNAME',
    recordValue: 'ghs.googlehosted.com',
    ttlSeconds: 300,
    idempotencyKey: 'go54-idem-cname-1'
  });
  assert.equal(w1.action, 'created');
  assert.equal(mockZone.getPostWriteCount(), 1);

  const w2 = await mockZone.adapter.upsertDnsRecord({
    domainName: 'veritas.edu.ng',
    hostName: 'portal.veritas.edu.ng',
    recordType: 'CNAME',
    recordValue: 'ghs.googlehosted.com',
    ttlSeconds: 300,
    idempotencyKey: 'go54-idem-cname-1'
  });
  assert.equal(w2.providerRecordId, w1.providerRecordId);
  assert.equal(mockZone.getPostWriteCount(), 1, 'Idempotent retry MUST NOT send a second write');

  // Readback confirms both CNAME and preserved MX
  const readback = await mockZone.adapter.listDnsRecords('veritas.edu.ng');
  assert.equal(readback.some(r => r.recordType === 'CNAME' && r.recordValue === 'ghs.googlehosted.com'), true);
  assert.equal(readback.some(r => r.recordType === 'MX' && r.recordValue === 'mx1.veritas.edu.ng'), true);
  assert.ok(mockZone.getGetReadCount() >= 2);

  // 3. Error classification: 401, 403, 429, 503, and network rejection
  const makeStatusAdapter = (status: number) =>
    new Go54RegistrarAdapter(
      { username: 'u@cs.ng', apiKey: 'k' },
      (async () => new Response(JSON.stringify({ message: `HTTP ${status}` }), { status })) as typeof fetch
    );

  await assert.rejects(
    () => makeStatusAdapter(401).listDnsRecords('veritas.edu.ng'),
    (e: unknown) => e instanceof RegistrarAdapterError && e.code === 'REGISTRAR_AUTH_FAILED' && e.retryable === false
  );
  await assert.rejects(
    () => makeStatusAdapter(403).listDnsRecords('veritas.edu.ng'),
    (e: unknown) => e instanceof RegistrarAdapterError && e.code === 'REGISTRAR_AUTH_FAILED' && e.retryable === false
  );
  await assert.rejects(
    () => makeStatusAdapter(429).listDnsRecords('veritas.edu.ng'),
    (e: unknown) => e instanceof RegistrarAdapterError && e.code === 'REGISTRAR_RATE_LIMITED' && e.retryable === true
  );
  await assert.rejects(
    () => makeStatusAdapter(503).listDnsRecords('veritas.edu.ng'),
    (e: unknown) => e instanceof RegistrarAdapterError && e.code === 'REGISTRAR_OUTAGE' && e.retryable === true
  );

  const networkFailAdapter = new Go54RegistrarAdapter(
    { username: 'u@cs.ng', apiKey: 'k' },
    (async () => {
      throw new Error('ECONNRESET simulated network outage');
    }) as typeof fetch
  );
  await assert.rejects(
    () => networkFailAdapter.listDnsRecords('veritas.edu.ng'),
    (e: unknown) => e instanceof RegistrarAdapterError && e.code === 'REGISTRAR_OUTAGE' && e.retryable === true
  );
});

// =============================================================================
// SCENARIO D — Go45 Fail-Closed Behaviour
// =============================================================================

test('[Scenario D] Go45 registrar adapter fails closed on every operation with PROVIDER_API_UNVERIFIED (501) and never fabricates success', async () => {
  const go45 = new Go45RegistrarAdapter();
  const isFailClosed = (e: unknown) =>
    e instanceof RegistrarAdapterError && e.code === 'PROVIDER_API_UNVERIFIED' && e.httpStatus === 501 && e.retryable === false;

  await assert.rejects(() => go45.checkAvailability('school.edu.ng'), isFailClosed);
  await assert.rejects(() => go45.listDnsRecords('school.edu.ng'), isFailClosed);
  await assert.rejects(
    () =>
      go45.upsertDnsRecord({
        domainName: 'school.edu.ng',
        hostName: 'portal.school.edu.ng',
        recordType: 'CNAME',
        recordValue: 'ghs.googlehosted.com',
        ttlSeconds: 300,
        idempotencyKey: 'go45-upsert'
      }),
    isFailClosed
  );
  await assert.rejects(
    () =>
      go45.deleteDnsRecord({
        domainName: 'school.edu.ng',
        hostName: 'portal.school.edu.ng',
        recordType: 'CNAME',
        recordValue: 'ghs.googlehosted.com'
      }),
    isFailClosed
  );
  await assert.rejects(() => go45.getNameservers('school.edu.ng'), isFailClosed);
  await assert.rejects(
    () =>
      go45.updateNameservers({
        domainName: 'school.edu.ng',
        nameservers: ['ns1.example.com', 'ns2.example.com'],
        authorization: {
          authorizedBy: 'ops',
          approvalId: 'PIAM-1',
          reason: 'test',
          explicitOptIn: true
        }
      }),
    isFailClosed
  );

  // Through DnsExecutionService, Go45 MUST NOT fabricate execution success
  const dnsExec = new DnsExecutionService({ go45 });
  const execRes = await dnsExec.executeDnsProvisioning({
    domainName: 'school.edu.ng',
    provider: 'go45',
    desiredRecords: [
      {
        hostName: '_curriculumserver-verify.portal.school.edu.ng',
        recordType: 'TXT',
        recordValue: 'curriculum-domain-verify=go45-test',
        ttlSeconds: 300,
        purpose: 'ownership_txt'
      },
      {
        hostName: 'portal.school.edu.ng',
        recordType: 'CNAME',
        recordValue: 'ghs.googlehosted.com',
        ttlSeconds: 300,
        purpose: 'ingress_routing'
      }
    ],
    expectedCnameTargets: ['ghs.googlehosted.com'],
    approvedIngressIps: ['34.117.59.81'],
    ownershipTxtValue: 'curriculum-domain-verify=go45-test',
    verifyPublicPropagation: false
  });
  assert.notEqual(execRes.providerExecutionState, 'executed');
  assert.equal(execRes.providerExecutionState, 'manual_dns_required');
  assert.equal(execRes.errorCode, 'PROVIDER_API_UNVERIFIED');

  // Capability matrix explicitly marks Go45 unsupported
  const matrix = getRegistrarCapabilityMatrix();
  assert.ok(matrix.go45);
  assert.equal(matrix.go45.officialApiVerified, false);
  assert.equal(matrix.go45.dnsZoneWrite, false);
});

// =============================================================================
// SCENARIO E — Dedicated School Deployment Isolation
// =============================================================================

test('[Scenario E] Dedicated school deployment resolves exclusively to its dedicated Cloud Run service and never falls back to shared curriculum-flow or curriculum-server', async () => {
  const csTameStore = new InMemoryCsTameStore();
  const router = new CsTameApplicationRouter(csTameStore, new CsTamePolicyEngine(csTameStore));
  const csiimeLedger = new InMemoryCsIimeLedgerStore();
  const csiimeEngine = new CsIimeCapacityAndPlacementEngine(csiimeLedger);

  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const applicationInstanceId = randomUUID();
  const dedicatedServiceName = 'curriculum-flow-sovereign-01';
  const dedicatedServiceUrl = 'https://curriculum-flow-sovereign-01-ew.a.run.app';

  // 1. CS-IIME recommends dedicated placement for dedicated compute isolation
  const recommendation = await csiimeEngine.evaluateSchoolPlacement({
    tenantId,
    expectedStudents: 18_000,
    expectedConcurrentUsers: 3_000,
    isolationRequirement: 'dedicated_compute'
  });
  assert.equal(recommendation.recommendedPlacementMode, 'dedicated_flow_cloud_run');
  assert.equal(recommendation.infrastructureArchitecture, 'dedicated_cloud_run_shared_project');
  assert.equal(recommendation.curriculumServerIsolated, true);
  assert.notEqual(recommendation.recommendedCloudRunService, 'curriculum-flow');
  assert.notEqual(recommendation.recommendedCloudRunService, 'curriculum-server');

  // 2. Assigning dedicated placement to curriculum-server MUST be rejected
  await assert.rejects(
    () =>
      csiimeEngine.assignSchoolPlacement({
        tenantId,
        schoolId,
        applicationInstanceId,
        placementMode: 'dedicated_flow_cloud_run',
        cloudRunServiceName: 'curriculum-server',
        cloudRunServiceUrl: 'https://curriculumserver.com.ng',
        pinnedImageDigest: VALID_DIGEST,
        databaseStrategy: 'dedicated_database',
        storageStrategy: 'dedicated_regional_bucket',
        expectedStudents: 18_000,
        expectedConcurrentUsers: 3_000,
        rationale: 'Illegal targeting of control plane',
        requestedBy: 'ops'
      }),
    (e: unknown) => e instanceof CsIimeCapacityError && e.code === 'CURRICULUM_SERVER_ISOLATION_VIOLATION'
  );

  // 3. Assign valid dedicated placement & register verified route
  const placement = await csiimeEngine.assignSchoolPlacement({
    tenantId,
    schoolId,
    applicationInstanceId,
    placementMode: 'dedicated_flow_cloud_run',
    cloudRunServiceName: dedicatedServiceName,
    cloudRunServiceUrl: dedicatedServiceUrl,
    pinnedImageDigest: VALID_DIGEST,
    databaseStrategy: 'dedicated_database',
    storageStrategy: 'dedicated_regional_bucket',
    expectedStudents: 18_000,
    expectedConcurrentUsers: 3_000,
    rationale: 'Dedicated school workload',
    requestedBy: 'ops'
  });

  router.registerRoute({
    hostname: 'campus.sovereigncollege.edu.ng',
    tenantId,
    schoolId,
    applicationInstanceId,
    placementId: placement.placementId,
    routeType: 'custom_domain',
    deploymentModel: 'dedicated_cloud_run_shared_project',
    targetApplication: 'school_instance',
    targetServiceName: dedicatedServiceName,
    targetServiceUrl: dedicatedServiceUrl,
    domainVerified: true,
    tlsVerified: true,
    instanceActive: true,
    tenantSuspended: false
  });

  const resolved = await router.resolveRoute({ hostname: 'campus.sovereigncollege.edu.ng' });
  assert.equal(resolved.allowed, true);
  assert.equal(resolved.entry?.deploymentModel, 'dedicated_cloud_run_shared_project');
  assert.equal(resolved.entry?.targetServiceName, dedicatedServiceName);
  assert.equal(resolved.entry?.targetServiceUrl, dedicatedServiceUrl);
  assert.notEqual(resolved.entry?.targetServiceName, 'curriculum-flow');
  assert.notEqual(resolved.entry?.targetServiceName, 'curriculum-server');

  // 4. Authoritative PostgresCsTameRepository rejects misconfigured dedicated binding pointing to shared curriculum-flow
  const misconfiguredPool = {
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.trim() === 'BEGIN' || sql.trim() === 'COMMIT' || sql.trim() === 'ROLLBACK' || sql.startsWith('SELECT set_config')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('FROM control_plane.cs_iime_tenant_workload_routes')) {
          return {
            rows: [
              {
                route_id: randomUUID(),
                tenant_id: tenantId,
                school_id: schoolId,
                application_instance_id: applicationInstanceId,
                hostname: 'broken-dedicated.sovereigncollege.edu.ng',
                route_type: 'custom_domain',
                placement_id: placement.placementId,
                target_service_name: 'curriculum-flow', // INVALID for dedicated_flow_cloud_run!
                target_service_url: 'https://curriculumflow.com.ng',
                target_project_id: 'curious-subject-477114-e4',
                tls_status: 'active',
                verification_status: 'verified',
                placement_mode: 'dedicated_flow_cloud_run',
                placement_status: 'active'
              }
            ]
          };
        }
        if (sql.includes('FROM production.custom_domain_bindings')) {
          return { rows: [] };
        }
        return { rows: [] };
      },
      release() {}
    })
  } as unknown as DatabasePool;

  const pgRepo = new PostgresCsTameRepository(misconfiguredPool);
  const pgRouter = new CsTameApplicationRouter(pgRepo, new CsTamePolicyEngine(pgRepo));
  const brokenDecision = await pgRouter.resolveRoute({ hostname: 'broken-dedicated.sovereigncollege.edu.ng' });
  assert.equal(brokenDecision.allowed, false);
  assert.equal(brokenDecision.httpStatus, 500);
  assert.equal(brokenDecision.reasonCode, 'INVALID_ROUTING_CONFIGURATION');
});

// =============================================================================
// SCENARIO F — Security Failures (ALL 14 Mandatory Security & Governance Cases)
// =============================================================================

test('[Scenario F.1–F.8] Domain verification enforces ownership TXT, DNS destination, unsafe IP/SSRF, redirect block, DNS rebinding pinning, and untrusted/expired/mismatch TLS failures', async () => {
  const baseHealthOk = async () => ({
    reachable: true,
    statusCode: 200,
    redirectBlocked: false,
    redirectLocation: null,
    expectedAppIdentityMatched: true,
    observedAppIdentity: 'curriculum_flow',
    latencyMs: 10,
    error: null
  });

  // F.1 Unverified ownership TXT
  {
    const verifier = new TrustedDomainVerificationService({
      probes: {
        resolveTxt: async () => ['curriculum-domain-verify=wrong-token'],
        resolveCname: async () => ['ghs.googlehosted.com'],
        resolve4: async () => ['34.117.59.81'],
        resolve6: async () => [],
        probeTls: async ({ hostname }) => validTlsResult(hostname),
        probeHttpsHealth: baseHealthOk
      }
    });
    const ev = await verifier.verifyDomain({
      hostname: 'school.example.edu.ng',
      requireOwnershipTxt: true,
      expectedOwnershipTxtValue: 'curriculum-domain-verify=expected-token',
      expectedCnameTargets: ['ghs.googlehosted.com'],
      approvedIngressIps: ['34.117.59.81'],
      requireHttpsHealthCheck: true
    });
    assert.equal(ev.ownershipVerified, false);
    assert.equal(ev.eligibleForActivation, false);
    assert.equal(ev.failureCodes.includes('DNS_TXT_OWNERSHIP_MISMATCH'), true);
  }

  // F.2 Incorrect DNS destination (wrong CNAME + unapproved bare A record)
  {
    const verifier = new TrustedDomainVerificationService({
      probes: {
        resolveTxt: async () => ['curriculum-domain-verify=tok'],
        resolveCname: async () => ['evil-third-party.example.net'],
        resolve4: async () => ['93.184.216.34'],
        resolve6: async () => [],
        probeTls: async ({ hostname }) => validTlsResult(hostname),
        probeHttpsHealth: baseHealthOk
      }
    });
    const ev = await verifier.verifyDomain({
      hostname: 'wrongdest.example.edu.ng',
      requireOwnershipTxt: true,
      expectedOwnershipTxtValue: 'curriculum-domain-verify=tok',
      expectedCnameTargets: ['ghs.googlehosted.com'],
      approvedIngressIps: ['34.117.59.81'],
      requireHttpsHealthCheck: false
    });
    assert.equal(ev.destinationVerified, false);
    assert.equal(ev.eligibleForActivation, false);
    assert.equal(ev.failureCodes.includes('DNS_DESTINATION_MISMATCH'), true);
  }

  // F.3 Unsafe IP addresses (loopback, RFC1918, GCP metadata 169.254.169.254, IPv6 loopback, IPv4-mapped IPv6)
  for (const unsafeIp of ['127.0.0.1', '10.0.0.15', '172.16.0.5', '192.168.1.1', '169.254.169.254', '::1', '::ffff:169.254.169.254']) {
    const safety = classifyIpAddressSafety(unsafeIp);
    assert.equal(safety.safePublic, false, `Expected ${unsafeIp} to be rejected as unsafe`);
  }

  // F.4 SSRF attempt (metadata IP & HTTPS redirect to GCP metadata endpoint)
  {
    let tlsProbeCalled = false;
    const ssrfIpVerifier = new TrustedDomainVerificationService({
      probes: {
        resolveTxt: async () => ['curriculum-domain-verify=tok'],
        resolveCname: async () => ['ghs.googlehosted.com'],
        resolve4: async () => ['169.254.169.254'],
        resolve6: async () => [],
        probeTls: async ({ hostname }) => {
          tlsProbeCalled = true;
          return validTlsResult(hostname);
        },
        probeHttpsHealth: baseHealthOk
      }
    });
    const evMetadata = await ssrfIpVerifier.verifyDomain({
      hostname: 'ssrf-ip.example.edu.ng',
      requireOwnershipTxt: true,
      expectedOwnershipTxtValue: 'curriculum-domain-verify=tok',
      expectedCnameTargets: ['ghs.googlehosted.com'],
      approvedIngressIps: ['34.117.59.81']
    });
    assert.equal(evMetadata.eligibleForActivation, false);
    assert.equal(evMetadata.failureCodes.includes('SSRF_FORBIDDEN_IP_DETECTED'), true);
    assert.equal(tlsProbeCalled, false, 'TLS probe MUST NOT connect to forbidden metadata IP');

    // HTTPS redirect to metadata service blocked
    const redirectVerifier = new TrustedDomainVerificationService({
      probes: {
        resolveTxt: async () => ['curriculum-domain-verify=tok'],
        resolveCname: async () => ['ghs.googlehosted.com'],
        resolve4: async () => ['34.117.59.81'],
        resolve6: async () => [],
        probeTls: async ({ hostname }) => validTlsResult(hostname),
        probeHttpsHealth: async () => ({
          reachable: false,
          statusCode: 302,
          redirectBlocked: true,
          redirectLocation: 'http://169.254.169.254/computeMetadata/v1/',
          expectedAppIdentityMatched: false,
          observedAppIdentity: null,
          latencyMs: 8,
          error: 'Blocked HTTPS redirect to metadata endpoint'
        })
      }
    });
    const evRedirect = await redirectVerifier.verifyDomain({
      hostname: 'ssrf-redir.example.edu.ng',
      requireOwnershipTxt: true,
      expectedOwnershipTxtValue: 'curriculum-domain-verify=tok',
      expectedCnameTargets: ['ghs.googlehosted.com'],
      approvedIngressIps: ['34.117.59.81'],
      requireHttpsHealthCheck: true
    });
    assert.equal(evRedirect.eligibleForActivation, false);
    assert.equal(evRedirect.failureCodes.includes('HTTPS_HEALTH_REDIRECT_BLOCKED'), true);
  }

  // F.5 DNS rebinding defense (verified public IP pinned directly into TLS & HTTPS probes; rebinding to forbidden IP blocked)
  {
    let resolveCallCount = 0;
    const pinnedIpsObserved: string[] = [];
    const rebindVerifier = new TrustedDomainVerificationService({
      probes: {
        resolveTxt: async () => ['curriculum-domain-verify=tok'],
        resolveCname: async () => ['ghs.googlehosted.com'],
        resolve4: async () => {
          resolveCallCount += 1;
          // 1st resolution returns approved public IP; a hypothetical second lookup would rebind to 127.0.0.1
          return resolveCallCount === 1 ? ['34.117.59.81'] : ['127.0.0.1'];
        },
        resolve6: async () => [],
        probeTls: async ({ hostname, connectIp }) => {
          pinnedIpsObserved.push(`tls:${connectIp}`);
          return validTlsResult(hostname);
        },
        probeHttpsHealth: async ({ connectIp }) => {
          pinnedIpsObserved.push(`https:${connectIp}`);
          return baseHealthOk();
        }
      }
    });
    const evPinned = await rebindVerifier.verifyDomain({
      hostname: 'rebind-pin.example.edu.ng',
      requireOwnershipTxt: true,
      expectedOwnershipTxtValue: 'curriculum-domain-verify=tok',
      expectedCnameTargets: ['ghs.googlehosted.com'],
      approvedIngressIps: ['34.117.59.81'],
      requireHttpsHealthCheck: true
    });
    assert.equal(evPinned.eligibleForActivation, true);
    assert.deepEqual(
      pinnedIpsObserved,
      ['tls:34.117.59.81', 'https:34.117.59.81'],
      'TLS and HTTPS probes MUST connect strictly to the single pinned verified public IP'
    );

    // When DNS resolves both public and private IP (dual-record rebind attack), verifier blocks immediately
    let dualTlsCalled = false;
    const dualRebindVerifier = new TrustedDomainVerificationService({
      probes: {
        resolveTxt: async () => ['curriculum-domain-verify=tok'],
        resolveCname: async () => ['ghs.googlehosted.com'],
        resolve4: async () => ['34.117.59.81', '127.0.0.1'],
        resolve6: async () => [],
        probeTls: async ({ hostname }) => {
          dualTlsCalled = true;
          return validTlsResult(hostname);
        },
        probeHttpsHealth: baseHealthOk
      }
    });
    const evDual = await dualRebindVerifier.verifyDomain({
      hostname: 'rebind-dual.example.edu.ng',
      requireOwnershipTxt: true,
      expectedOwnershipTxtValue: 'curriculum-domain-verify=tok',
      expectedCnameTargets: ['ghs.googlehosted.com'],
      approvedIngressIps: ['34.117.59.81']
    });
    assert.equal(evDual.eligibleForActivation, false);
    assert.equal(evDual.failureCodes.includes('SSRF_FORBIDDEN_IP_DETECTED'), true);
    assert.equal(dualTlsCalled, false);
  }

  // F.6 Untrusted TLS certificate
  {
    const verifier = new TrustedDomainVerificationService({
      probes: {
        resolveTxt: async () => ['curriculum-domain-verify=tok'],
        resolveCname: async () => ['ghs.googlehosted.com'],
        resolve4: async () => ['34.117.59.81'],
        resolve6: async () => [],
        probeTls: async ({ hostname }) => ({
          ...validTlsResult(hostname),
          authorized: false,
          authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT'
        })
      }
    });
    const ev = await verifier.verifyDomain({
      hostname: 'selfsigned.example.edu.ng',
      requireOwnershipTxt: true,
      expectedOwnershipTxtValue: 'curriculum-domain-verify=tok',
      expectedCnameTargets: ['ghs.googlehosted.com'],
      approvedIngressIps: ['34.117.59.81']
    });
    assert.equal(ev.tlsVerified, false);
    assert.equal(ev.failureCodes.includes('TLS_UNTRUSTED_CHAIN'), true);
  }

  // F.7 Expired TLS certificate
  {
    const verifier = new TrustedDomainVerificationService({
      probes: {
        resolveTxt: async () => ['curriculum-domain-verify=tok'],
        resolveCname: async () => ['ghs.googlehosted.com'],
        resolve4: async () => ['34.117.59.81'],
        resolve6: async () => [],
        probeTls: async ({ hostname }) => ({
          ...validTlsResult(hostname, -5),
          expired: true,
          daysRemaining: -5
        })
      }
    });
    const ev = await verifier.verifyDomain({
      hostname: 'expired.example.edu.ng',
      requireOwnershipTxt: true,
      expectedOwnershipTxtValue: 'curriculum-domain-verify=tok',
      expectedCnameTargets: ['ghs.googlehosted.com'],
      approvedIngressIps: ['34.117.59.81']
    });
    assert.equal(ev.tlsVerified, false);
    assert.equal(ev.failureCodes.includes('TLS_CERTIFICATE_EXPIRED'), true);
  }

  // F.8 Hostname mismatch (wrong SAN)
  {
    const verifier = new TrustedDomainVerificationService({
      probes: {
        resolveTxt: async () => ['curriculum-domain-verify=tok'],
        resolveCname: async () => ['ghs.googlehosted.com'],
        resolve4: async () => ['34.117.59.81'],
        resolve6: async () => [],
        probeTls: async () => ({
          ...validTlsResult('other-school.edu.ng'),
          hostnameMatchesCert: false,
          sanList: ['other-school.edu.ng']
        })
      }
    });
    const ev = await verifier.verifyDomain({
      hostname: 'mismatch.example.edu.ng',
      requireOwnershipTxt: true,
      expectedOwnershipTxtValue: 'curriculum-domain-verify=tok',
      expectedCnameTargets: ['ghs.googlehosted.com'],
      approvedIngressIps: ['34.117.59.81']
    });
    assert.equal(ev.tlsVerified, false);
    assert.equal(ev.failureCodes.includes('TLS_HOSTNAME_MISMATCH'), true);
  }
});

test('[Scenario F.9–F.14] Lifecycle, routing, DB outage, PIAM rejection, and CS-IIME placement rejection fail closed cleanly', async () => {
  const csTameStore = new InMemoryCsTameStore();
  const router = new CsTameApplicationRouter(csTameStore, new CsTamePolicyEngine(csTameStore));
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const instanceA = randomUUID();
  const instanceB = randomUUID();
  const schoolA = randomUUID();
  const placementA = randomUUID();

  const mockZone = createMockGo54ZoneAdapter({
    domain: 'shield.edu.ng',
    initialRecords: [
      { recid: '1', hostname: '@', type: 'MX', address: 'mail.shield.edu.ng', ttl: 3600, priority: 10 },
      { recid: '2', hostname: '_curriculumserver-verify', type: 'TXT', address: 'curriculum-domain-verify=tokA', ttl: 300 },
      { recid: '3', hostname: 'portal', type: 'CNAME', address: 'ghs.googlehosted.com', ttl: 300 }
    ]
  });

  const verifier = new TrustedDomainVerificationService({
    probes: {
      resolveTxt: async () => ['curriculum-domain-verify=tokA'],
      resolveCname: async () => ['ghs.googlehosted.com'],
      resolve4: async () => ['34.117.59.81'],
      resolve6: async () => [],
      probeTls: async ({ hostname }) => validTlsResult(hostname)
    }
  });

  const lifecycle = new DomainLifecycleService({
    router,
    verifier,
    registrarAdapters: { go54: mockZone.adapter },
    reclaimCooldownMs: 24 * 60 * 60 * 1000
  });

  lifecycle.registerManagedDomain({
    bindingId: randomUUID(),
    tenantId: tenantA,
    schoolId: schoolA,
    applicationInstanceId: instanceA,
    placementId: placementA,
    hostname: 'portal.shield.edu.ng',
    dnsZoneDomain: 'shield.edu.ng',
    routeType: 'custom_domain',
    registrarProvider: 'go54',
    deploymentModel: 'shared_multitenant',
    targetServiceName: 'curriculum-flow',
    targetServiceUrl: 'https://curriculumflow.com.ng',
    ownershipTxtName: '_curriculumserver-verify.shield.edu.ng',
    ownershipTxtValue: 'curriculum-domain-verify=tokA',
    status: 'verified_active',
    tlsStatus: 'active',
    tlsExpiresAt: new Date(Date.now() + 60 * 86_400_000).toISOString(),
    lastVerificationEvidence: null,
    workflowDnsRecords: [
      { hostName: '_curriculumserver-verify.shield.edu.ng', recordType: 'TXT', recordValue: 'curriculum-domain-verify=tokA', workflowOwned: true },
      { hostName: 'portal.shield.edu.ng', recordType: 'CNAME', recordValue: 'ghs.googlehosted.com', workflowOwned: true },
      { hostName: 'shield.edu.ng', recordType: 'MX', recordValue: 'mail.shield.edu.ng', workflowOwned: false }
    ],
    suspendedBy: null,
    suspendedReason: null,
    suspendedAt: null,
    releasedAt: null,
    reclaimEligibleAfter: null,
    auditTrail: []
  });

  router.registerRoute({
    hostname: 'portal.shield.edu.ng',
    tenantId: tenantA,
    schoolId: schoolA,
    applicationInstanceId: instanceA,
    placementId: placementA,
    routeType: 'custom_domain',
    deploymentModel: 'shared_multitenant',
    targetApplication: 'school_instance',
    targetServiceName: 'curriculum-flow',
    targetServiceUrl: 'https://curriculumflow.com.ng',
    domainVerified: true,
    tlsVerified: true,
    instanceActive: true,
    tenantSuspended: false
  });

  // F.11 Cross-tenant hostname access (CS-TAME rejects forged tenant header AND foreign verifiedTenantId)
  const forgedHeader = await router.resolveRoute({
    hostname: 'portal.shield.edu.ng',
    clientSuppliedTenantHeader: tenantB
  });
  assert.equal(forgedHeader.allowed, false);
  assert.equal(forgedHeader.httpStatus, 403);
  assert.equal(forgedHeader.reasonCode, 'TENANT_HEADER_MISMATCH');

  const foreignToken = await router.resolveRoute({
    hostname: 'portal.shield.edu.ng',
    verifiedTenantId: tenantB
  });
  assert.equal(foreignToken.allowed, false);
  assert.equal(foreignToken.httpStatus, 403);
  assert.equal(foreignToken.reasonCode, 'TENANT_HEADER_MISMATCH');

  // F.9 Suspended domain -> 403 DOMAIN_SUSPENDED, DNS records untouched
  await lifecycle.suspendDomain({
    hostname: 'portal.shield.edu.ng',
    tenantId: tenantA,
    actorId: 'security-officer',
    reason: 'Compliance hold'
  });
  assert.equal(mockZone.getRecords().length, 3);
  const suspendedDecision = await router.resolveRoute({ hostname: 'portal.shield.edu.ng' });
  assert.equal(suspendedDecision.allowed, false);
  assert.equal(suspendedDecision.httpStatus, 403);
  assert.equal(suspendedDecision.reasonCode, 'DOMAIN_SUSPENDED');

  // F.10 Released domain -> inactive route, workflow-only DNS cleanup (MX survives), cooldown blocks immediate reclaim
  const released = await lifecycle.releaseDomain({
    hostname: 'portal.shield.edu.ng',
    tenantId: tenantA,
    applicationInstanceId: instanceA,
    actorId: 'school-owner',
    reason: 'Decommissioning domain'
  });
  assert.equal(released.state.status, 'released');
  assert.equal(mockZone.getRecords().length, 1);
  assert.equal(mockZone.getRecords()[0].type, 'MX');
  assert.throws(
    () =>
      lifecycle.claimReleasedDomainForNewTenant({
        hostname: 'portal.shield.edu.ng',
        newTenantId: tenantB,
        newSchoolId: randomUUID(),
        newApplicationInstanceId: instanceB,
        newPlacementId: randomUUID(),
        targetServiceName: 'curriculum-flow',
        targetServiceUrl: 'https://curriculumflow.com.ng',
        deploymentModel: 'shared_multitenant',
        actorId: 'tenant-b'
      }),
    (e: unknown) => e instanceof DomainLifecycleError && e.code === 'DOMAIN_RECLAIM_COOLDOWN_ACTIVE'
  );

  // F.12 Database unavailability -> 503 REGISTRY_UNAVAILABLE (NEVER 404 UNKNOWN_DOMAIN!)
  const downDbPool = {
    connect: async () => {
      throw new Error('ECONNREFUSED 10.0.0.4:5432');
    }
  } as unknown as DatabasePool;
  const pgRepoDown = new PostgresCsTameRepository(downDbPool);
  const pgRouterDown = new CsTameApplicationRouter(pgRepoDown, new CsTamePolicyEngine(pgRepoDown));
  const outageDecision = await pgRouterDown.resolveRoute({ hostname: 'portal.shield.edu.ng' });
  assert.equal(outageDecision.allowed, false);
  assert.equal(outageDecision.httpStatus, 503);
  assert.equal(outageDecision.reasonCode, 'REGISTRY_UNAVAILABLE');
  assert.notEqual(outageDecision.httpStatus, 404);

  // F.13 PIAM rejection halts school provisioning before DB, deployment, or domain provisioning
  {
    let dbCalls = 0;
    let deployCalls = 0;
    let domainCalls = 0;
    const orchestrator = new FeatureProvisioningOrchestrator({} as unknown as DatabasePool, process.env, {
      lifecycleStore: new InMemorySchoolProvisioningLifecycleStore()
    });
    const { adapters: baseAdapters } = createSimulatedDryRunAdapters();
    const request = buildDisposableSchoolRequest({
      slug: 'piam-blocked-school',
      architecture: 'shared_database',
      paymentReference: 'PAY-DRYRUN-SETTLED-001',
      piamApprovalId: 'PIAM-DENIED-001'
    });
    const blocked = await orchestrator.initiateSchoolProvisioningLifecycle({
      rawPayload: request,
      idempotencyKey: `piam-reject-${randomUUID()}`,
      initiatedBy: 'platform-admin',
      executionStrategy: 'sync',
      executionMode: 'dry_run_simulated',
      adapters: {
        ...baseAdapters,
        verifyPiam: async () => ({
          required: true,
          approved: false,
          approvalId: 'PIAM-DENIED-001',
          approverIdentity: null,
          requesterApproverSeparated: false,
          verifiedAt: new Date().toISOString(),
          reason: 'PIAM dual-approval missing'
        }),
        provisionDatabase: async (input) => {
          dbCalls += 1;
          return baseAdapters.provisionDatabase(input);
        },
        deployApplicationViaCloudBuild: async (input) => {
          deployCalls += 1;
          return baseAdapters.deployApplicationViaCloudBuild(input);
        },
        provisionAndVerifyDomain: async () => {
          domainCalls += 1;
          throw new Error('Should never reach domain provisioning after PIAM rejection');
        }
      }
    });
    assert.equal(blocked.operation.currentState, 'failed');
    assert.equal(dbCalls, 0);
    assert.equal(deployCalls, 0);
    assert.equal(domainCalls, 0);
  }

  // F.14 CS-IIME placement rejection (cross-tenant ownership mismatch, inactive placement, and cross-registry mismatch)
  {
    const csiimeLedger = new InMemoryCsIimeLedgerStore();
    const csiimeEngine = new CsIimeCapacityAndPlacementEngine(csiimeLedger);

    const activePlacement = await csiimeEngine.assignSchoolPlacement({
      tenantId: tenantA,
      schoolId: schoolA,
      applicationInstanceId: instanceA,
      placementMode: 'shared_curriculum_flow',
      cloudRunServiceName: 'curriculum-flow',
      cloudRunServiceUrl: 'https://curriculumflow.com.ng',
      pinnedImageDigest: VALID_DIGEST,
      databaseStrategy: 'shared_schema_multitenant',
      storageStrategy: 'shared_bucket_partition',
      expectedStudents: 500,
      expectedConcurrentUsers: 100,
      rationale: 'Tenant A active placement',
      requestedBy: 'ops'
    });

    // Cross-tenant attempt to bind Tenant A's placement to Tenant B
    await assert.rejects(
      () =>
        csiimeEngine.registerTenantWorkloadRoute({
          tenantId: tenantB,
          schoolId: randomUUID(),
          applicationInstanceId: instanceB,
          hostname: 'hijack.tenantb.edu.ng',
          routeType: 'custom_school_domain',
          placementId: activePlacement.placementId,
          targetServiceUrl: 'https://curriculumflow.com.ng',
          requestedBy: 'attacker'
        }),
      (e: unknown) => e instanceof CsIimeCapacityError && e.code === 'PLACEMENT_OWNERSHIP_MISMATCH'
    );

    // Inactive placement rejected
    await csiimeLedger.upsertWorkloadPlacement({
      ...activePlacement,
      placementId: randomUUID(),
      status: 'migrating'
    });
    const inactivePlacementId = randomUUID();
    await csiimeLedger.upsertWorkloadPlacement({
      ...activePlacement,
      placementId: inactivePlacementId,
      status: 'decommissioned'
    });
    await assert.rejects(
      () =>
        csiimeEngine.registerTenantWorkloadRoute({
          tenantId: tenantA,
          schoolId: schoolA,
          applicationInstanceId: instanceA,
          hostname: 'retired.tenanta.edu.ng',
          routeType: 'custom_school_domain',
          placementId: inactivePlacementId,
          targetServiceUrl: 'https://curriculumflow.com.ng',
          requestedBy: 'ops'
        }),
      (e: unknown) => e instanceof CsIimeCapacityError && e.code === 'PLACEMENT_NOT_ACTIVE'
    );

    // Cross-registry tenant mismatch between CS-IIME route and production.custom_domain_bindings -> 500 INVALID_ROUTING_CONFIGURATION
    const mismatchPool = {
      connect: async () => ({
        query: async (sql: string) => {
          if (sql.trim() === 'BEGIN' || sql.trim() === 'COMMIT' || sql.trim() === 'ROLLBACK' || sql.startsWith('SELECT set_config')) {
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes('FROM control_plane.cs_iime_tenant_workload_routes')) {
            return {
              rows: [
                {
                  route_id: randomUUID(),
                  tenant_id: tenantA,
                  school_id: schoolA,
                  application_instance_id: instanceA,
                  hostname: 'conflict.example.edu.ng',
                  route_type: 'custom_domain',
                  placement_id: activePlacement.placementId,
                  target_service_name: 'curriculum-flow',
                  target_service_url: 'https://curriculumflow.com.ng',
                  target_project_id: 'curious-subject-477114-e4',
                  tls_status: 'active',
                  verification_status: 'verified',
                  placement_mode: 'shared_curriculum_flow',
                  placement_status: 'active'
                }
              ]
            };
          }
          if (sql.includes('FROM production.custom_domain_bindings')) {
            return {
              rows: [
                {
                  binding_id: randomUUID(),
                  tenant_id: tenantB, // MISMATCHED TENANT!
                  school_id: randomUUID(),
                  application_instance_id: instanceB,
                  hostname: 'conflict.example.edu.ng',
                  status: 'verified_active',
                  tls_status: 'active',
                  placement_id: activePlacement.placementId,
                  deployment_model: 'shared_multitenant',
                  target_service_name: 'curriculum-flow',
                  target_service_url: 'https://curriculumflow.com.ng'
                }
              ]
            };
          }
          return { rows: [] };
        },
        release() {}
      })
    } as unknown as DatabasePool;

    const pgMismatchRepo = new PostgresCsTameRepository(mismatchPool);
    const pgMismatchRouter = new CsTameApplicationRouter(pgMismatchRepo, new CsTamePolicyEngine(pgMismatchRepo));
    const mismatchDecision = await pgMismatchRouter.resolveRoute({ hostname: 'conflict.example.edu.ng' });
    assert.equal(mismatchDecision.allowed, false);
    assert.equal(mismatchDecision.httpStatus, 500);
    assert.equal(mismatchDecision.reasonCode, 'INVALID_ROUTING_CONFIGURATION');
  }
});

// =============================================================================
// SCENARIO G — Multi-Stage Failure Recovery, Durable Checkpoints & Idempotency
// =============================================================================

test('[Scenario G] Simulates failures across DB, Cloud Build deployment, and domain verification stages while verifying idempotency, durable checkpoints, safe retry, and zero re-execution of completed stages', async () => {
  const csTameStore = new InMemoryCsTameStore();
  const router = new CsTameApplicationRouter(csTameStore, new CsTamePolicyEngine(csTameStore));
  const lifecycleStore = new InMemorySchoolProvisioningLifecycleStore();
  const orchestrator = new FeatureProvisioningOrchestrator({} as unknown as DatabasePool, process.env, {
    lifecycleStore
  });
  const { adapters: baseAdapters } = createSimulatedDryRunAdapters();

  let failDbOnce = true;
  let failDeployOnce = true;
  let domainReady = false;

  let dbCalls = 0;
  let migrationCalls = 0;
  let storageCalls = 0;
  let deployCalls = 0;
  let domainCalls = 0;

  const verifier = new TrustedDomainVerificationService({
    probes: {
      resolveTxt: async () => (domainReady ? ['curriculum-domain-verify=recover-ok'] : []),
      resolveCname: async () => (domainReady ? ['ghs.googlehosted.com'] : []),
      resolve4: async () => (domainReady ? ['34.117.59.81'] : []),
      resolve6: async () => [],
      probeTls: async ({ hostname }) => validTlsResult(hostname),
      probeHttpsHealth: async () => ({
        reachable: domainReady,
        statusCode: domainReady ? 200 : 503,
        redirectBlocked: false,
        redirectLocation: null,
        expectedAppIdentityMatched: true,
        observedAppIdentity: 'curriculum_flow',
        latencyMs: 15,
        error: domainReady ? null : 'Not ready yet'
      })
    }
  });
  const dnsExec = new DnsExecutionService({}, { verificationService: verifier });
  const domainLifecycle = new DomainLifecycleService({ router, verifier });

  const innerDomainAdapter = createSchoolDomainProvisioningAdapter({
    resolveConfig: () => ({
      domainType: 'custom_school_domain',
      requestedHostnameOrSlug: 'portal.recoveryacademy.edu.ng',
      registrarProvider: 'external_dns',
      placementId: randomUUID(),
      deploymentModel: 'shared_multitenant',
      expectedCnameTargets: ['ghs.googlehosted.com'],
      approvedIngressIps: ['34.117.59.81'],
      expectedAppIdentity: 'curriculum_flow',
      ownershipTxtValue: 'curriculum-domain-verify=recover-ok'
    }),
    dnsExecutionService: dnsExec,
    verificationService: verifier,
    router,
    lifecycleService: domainLifecycle
  });

  const adapters = {
    ...baseAdapters,
    provisionDatabase: async (input: Parameters<typeof baseAdapters.provisionDatabase>[0]) => {
      dbCalls += 1;
      if (failDbOnce) {
        failDbOnce = false;
        throw new Error('Simulated transient Cloud SQL timeout');
      }
      return baseAdapters.provisionDatabase(input);
    },
    runAndVerifyMigrations: async (input: Parameters<typeof baseAdapters.runAndVerifyMigrations>[0]) => {
      migrationCalls += 1;
      return baseAdapters.runAndVerifyMigrations(input);
    },
    provisionStorage: async (input: Parameters<typeof baseAdapters.provisionStorage>[0]) => {
      storageCalls += 1;
      return baseAdapters.provisionStorage(input);
    },
    deployApplicationViaCloudBuild: async (input: Parameters<typeof baseAdapters.deployApplicationViaCloudBuild>[0]) => {
      deployCalls += 1;
      if (failDeployOnce) {
        failDeployOnce = false;
        throw new Error('Simulated transient Cloud Build dispatch failure');
      }
      return baseAdapters.deployApplicationViaCloudBuild(input);
    },
    provisionAndVerifyDomain: async (input: Parameters<typeof innerDomainAdapter>[0]) => {
      domainCalls += 1;
      return innerDomainAdapter(input);
    }
  };

  const request = buildDisposableSchoolRequest({
    slug: 'recovery-academy',
    architecture: 'shared_database',
    paymentReference: 'PAY-DRYRUN-SETTLED-001',
    piamApprovalId: 'PIAM-DRYRUN-APPROVED-001'
  });
  const idemKey = `scenario-g-${randomUUID()}`;

  // Run 1: Fails at DB stage
  const run1 = await orchestrator.initiateSchoolProvisioningLifecycle({
    rawPayload: request,
    idempotencyKey: idemKey,
    initiatedBy: 'platform-admin',
    executionStrategy: 'sync',
    executionMode: 'dry_run_simulated',
    adapters
  });
  assert.equal(run1.operation.currentState, 'failed');
  assert.equal(dbCalls, 1);
  assert.equal(migrationCalls, 0);
  assert.equal(deployCalls, 0);

  // Duplicate initiate with same idempotencyKey MUST be idempotent and NOT re-trigger DB
  const dupRun = await orchestrator.initiateSchoolProvisioningLifecycle({
    rawPayload: request,
    idempotencyKey: idemKey,
    initiatedBy: 'platform-admin',
    executionStrategy: 'sync',
    executionMode: 'dry_run_simulated',
    adapters
  });
  assert.equal(dupRun.idempotentReplay, true);
  assert.equal(dupRun.operation.operationId, run1.operation.operationId);
  assert.equal(dbCalls, 1);

  // Retry 1: DB + migrations + storage succeed, fails at Cloud Build deployment
  const retry1 = await orchestrator.retrySchoolProvisioningOperation(run1.operation.operationId, adapters, {
    actor: 'platform-admin'
  });
  assert.equal(retry1.operation.currentState, 'failed');
  assert.equal(dbCalls, 2);
  assert.equal(migrationCalls, 1);
  assert.equal(storageCalls, 1);
  assert.equal(deployCalls, 1);
  assert.ok(retry1.operation.checkpoints.database);
  assert.ok(retry1.operation.checkpoints.migrations);
  assert.ok(retry1.operation.checkpoints.storage);
  assert.equal(retry1.operation.checkpoints.applicationDeployment, undefined);

  // Retry 2: Skips DB/migrations/storage, Cloud Build succeeds, fails at Domain manual DNS wait
  const retry2 = await orchestrator.retrySchoolProvisioningOperation(run1.operation.operationId, adapters, {
    actor: 'platform-admin'
  });
  assert.equal(retry2.operation.currentState, 'failed');
  assert.equal(retry2.operation.failure?.code, 'DOMAIN_MANUAL_INTERVENTION_REQUIRED');
  assert.equal(dbCalls, 2, 'Completed DB checkpoint MUST NOT be re-executed');
  assert.equal(migrationCalls, 1, 'Completed migration checkpoint MUST NOT be re-executed');
  assert.equal(storageCalls, 1, 'Completed storage checkpoint MUST NOT be re-executed');
  assert.equal(deployCalls, 2);
  assert.equal(domainCalls, 1);
  assert.ok(retry2.operation.checkpoints.applicationDeployment);

  // Retry 3: DNS/TLS become ready -> skips DB/migrations/storage/deployment and finishes cleanly
  domainReady = true;
  const retry3 = await orchestrator.retrySchoolProvisioningOperation(run1.operation.operationId, adapters, {
    actor: 'platform-admin'
  });
  assert.equal(retry3.operation.currentState, 'admin_invitation_sent');
  assert.equal(dbCalls, 2, 'DB checkpoint MUST remain preserved across domain retry');
  assert.equal(migrationCalls, 1, 'Migration checkpoint MUST remain preserved across domain retry');
  assert.equal(storageCalls, 1, 'Storage checkpoint MUST remain preserved across domain retry');
  assert.equal(deployCalls, 2, 'Cloud Build deployment checkpoint MUST remain preserved across domain retry');
  assert.equal(domainCalls, 2);
  assert.equal(retry3.operation.checkpoints.domainProvisioning?.routeRegistered, true);

  // Activate administrator -> operational
  const finalOp = await orchestrator.completeAdministratorActivationAndCommission(
    retry3.operation.operationId,
    { rawToken: retry3.rawInvitationToken!, actor: 'head@recoveryacademy.edu.ng' },
    adapters
  );
  assert.equal(finalOp.currentState, 'operational');
});
