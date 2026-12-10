import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CSIIME_14_CAPABILITY_IDS,
  CSIIME_14_CAPABILITY_SPECS,
  CsIimeGovernedExecutionCoordinator,
  getCsIimeCapabilitySpec,
  validateCapabilityInput
} from './infrastructureExecutionReadiness';
import { GcpRestTransport } from './gcpResourceAdapters';
import { InMemoryCsIimeLedgerStore, type CsIimeLedgerStore } from './ledgerRepository';
import type { PiamVerificationAdapter } from '../piamVerificationAdapter';

function createMockDurableLedger(): CsIimeLedgerStore {
  // Wraps InMemoryCsIimeLedgerStore in a non-InMemory Proxy to simulate a PostgreSQL-backed store in Level 2 tests
  const inner = new InMemoryCsIimeLedgerStore();
  return new Proxy({ storageBackend: 'postgresql' as const } as unknown as CsIimeLedgerStore, {
    get(_target, prop) {
      if (prop === 'storageBackend') return 'postgresql';
      const val = (inner as unknown as Record<PropertyKey, unknown>)[prop];
      return typeof val === 'function' ? val.bind(inner) : val;
    }
  });
}

function createApprovedPiamMock(): PiamVerificationAdapter {
  return {
    async verifyAndConsume(req) {
      return {
        status: 'verified',
        verifier: 'level2-isolated-test-piam',
        approvalId: req.approvalId,
        contractHash: req.contractHash,
        approverIdentity: 'human-approver@curriculum.edu',
        authenticationAssurance: 'mfa_verified',
        requesterApproverSeparated: true,
        consumed: true,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        evidenceReference: 'piam-ev-level2-001',
        evidenceHash: 'a'.repeat(64)
      };
    }
  };
}

test('WP-A Level 1: all 14 CS-IIME capability specifications are registered with schemas, permissions, retries, and verification criteria', () => {
  assert.equal(CSIIME_14_CAPABILITY_SPECS.length, 14);
  for (const id of CSIIME_14_CAPABILITY_IDS) {
    const spec = getCsIimeCapabilitySpec(id);
    assert.ok(spec.requiredGcpPermissions.length > 0, `${id} must declare GCP permissions`);
    assert.ok(spec.verificationCriteria.length > 0, `${id} must declare independent verification criteria`);
    assert.ok(spec.preconditions.length > 0, `${id} must declare preconditions`);
    assert.ok(spec.retryPolicy.maxAttempts >= 2, `${id} must define bounded retry policy`);
  }

  // Project creation and deletion MUST require human PIAM; routine API enablement & SA management do not require unnecessary PIAM
  assert.equal(getCsIimeCapabilitySpec('gcp_project_creation').requiresHumanPiam, true);
  assert.equal(getCsIimeCapabilitySpec('authorized_resource_deletion').requiresHumanPiam, true);
  assert.equal(getCsIimeCapabilitySpec('authorized_resource_deletion').requiresExplicitDeletionAuthorization, true);
  assert.equal(getCsIimeCapabilitySpec('api_enablement').requiresHumanPiam, false);
  assert.equal(getCsIimeCapabilitySpec('service_account_management').requiresHumanPiam, false);

  // Broad IAM roles rejected at input validation
  const iamErrs = validateCapabilityInput(getCsIimeCapabilitySpec('iam_configuration'), {
    capabilityId: 'iam_configuration',
    projectId: 'curious-subject-477114-e4',
    actorIdentity: 'admin@curriculum.edu',
    idempotencyKey: 'idem-iam-bad-001',
    parameters: { member: 'serviceAccount:backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com', role: 'roles/owner' }
  });
  assert.ok(iamErrs.some(e => /Forbidden overly broad IAM role/i.test(e)));
});

test('WP-A Level 2: production durable ledger gate rejects InMemoryCsIimeLedgerStore fail-closed', async () => {
  const transport = new GcpRestTransport({
    tokenProvider: async () => 'mock-test-token',
    fetchImpl: async () => new Response('{}', { status: 200 })
  });
  const coordinator = new CsIimeGovernedExecutionCoordinator({
    transport,
    ledger: new InMemoryCsIimeLedgerStore(),
    requireDurableLedger: true
  });

  await assert.rejects(
    () =>
      coordinator.executeCapability({
        capabilityId: 'api_enablement',
        projectId: 'curious-subject-477114-e4',
        actorIdentity: 'ops@curriculum.edu',
        idempotencyKey: 'idem-durable-check',
        parameters: { services: ['run.googleapis.com'] }
      }),
    /DURABLE_LEDGER_REQUIRED/
  );
});

test('WP-A Level 2: VPC networking & domain mapping execute, retry transient 503, verify read-back, detect drift, and enforce PIAM/deletion gates', async () => {
  let vpcCalls = 0;
  let vpcDeleted = false;
  let forceDriftOnDomain = false;

  const mockFetch: typeof fetch = (async (urlInput: string | URL, init?: RequestInit) => {
    const url = String(urlInput);
    const method = (init?.method || 'GET').toUpperCase();

    // VPC Serverless Access Connector (simulates transient 503 on first POST, then succeeds + LRO + GET READY)
    if (url.includes('vpcaccess.googleapis.com')) {
      if (method === 'POST') {
        vpcCalls += 1;
        if (vpcCalls === 1) {
          return new Response(JSON.stringify({ error: { message: 'transient unavailable' } }), { status: 503 });
        }
        return new Response(JSON.stringify({ name: 'projects/curious-subject-477114-e4/locations/europe-west1/operations/op-vpc-1', done: true }), { status: 200 });
      }
      if (method === 'DELETE') {
        vpcDeleted = true;
        return new Response(JSON.stringify({ done: true }), { status: 200 });
      }
      if (method === 'GET') {
        if (vpcDeleted) return new Response('{}', { status: 404 });
        return new Response(
          JSON.stringify({
            name: 'projects/curious-subject-477114-e4/locations/europe-west1/connectors/cs-vpc-conn',
            network: 'default',
            ipCidrRange: '10.8.0.0/28',
            state: 'READY'
          }),
          { status: 200 }
        );
      }
    }

    // Cloud Run Domain Mapping
    if (url.includes('run.googleapis.com') && url.includes('domainmappings')) {
      if (method === 'POST') {
        return new Response(JSON.stringify({ metadata: { name: 'api.curriculumserver.com.ng' } }), { status: 200 });
      }
      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            spec: { routeName: forceDriftOnDomain ? 'wrong-service' : 'unified-backend' },
            status: {
              conditions: [
                { type: 'CertificateProvisioned', status: 'True' },
                { type: 'DomainRoutable', status: 'True' }
              ]
            }
          }),
          { status: 200 }
        );
      }
    }

    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const transport = new GcpRestTransport({
    tokenProvider: async () => 'isolated-test-token',
    fetchImpl: mockFetch
  });
  const ledger = createMockDurableLedger();
  const coordinator = new CsIimeGovernedExecutionCoordinator({
    transport,
    ledger,
    piamAdapter: createApprovedPiamMock(),
    requireDurableLedger: true,
    sleepFn: async () => {}
  });

  // 1. Project creation WITHOUT PIAM approval -> AUTHORIZATION_DENIED
  const deniedProject = await coordinator.executeCapability({
    capabilityId: 'gcp_project_creation',
    projectId: 'curious-subject-new-01',
    actorIdentity: 'ops@curriculum.edu',
    idempotencyKey: 'idem-proj-no-piam',
    parameters: { displayName: 'New School Project', parent: 'organizations/123456' }
  });
  assert.equal(deniedProject.state, 'AUTHORIZATION_DENIED');

  // 2. VPC networking with PIAM retries transient 503 and passes independent GET verification
  const vpcRes = await coordinator.executeCapability({
    capabilityId: 'networking_configuration',
    projectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    actorIdentity: 'ops@curriculum.edu',
    idempotencyKey: 'idem-vpc-001',
    piamApprovalId: 'piam-vpc-approved-001',
    parameters: {
      connectorName: 'cs-vpc-conn',
      network: 'default',
      ipCidrRange: '10.8.0.0/28'
    }
  });
  assert.equal(vpcRes.state, 'VERIFIED');
  assert.equal(vpcRes.attempts, 2);
  assert.equal(vpcRes.verificationPassed, true);

  // Idempotent replay does NOT re-execute mutation
  const vpcReplay = await coordinator.executeCapability({
    capabilityId: 'networking_configuration',
    projectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    actorIdentity: 'ops@curriculum.edu',
    idempotencyKey: 'idem-vpc-001',
    piamApprovalId: 'piam-vpc-approved-001',
    parameters: {
      connectorName: 'cs-vpc-conn',
      network: 'default',
      ipCidrRange: '10.8.0.0/28'
    }
  });
  assert.equal(vpcReplay.idempotentReplay, true);
  assert.equal(vpcCalls, 2);

  // 3. Domain mapping HTTP 200 mutation with drifted GET read-back MUST return DRIFT_DETECTED (never VERIFIED!)
  forceDriftOnDomain = true;
  const driftedDomain = await coordinator.executeCapability({
    capabilityId: 'domain_management',
    projectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    actorIdentity: 'ops@curriculum.edu',
    idempotencyKey: 'idem-domain-drift-001',
    parameters: {
      domainName: 'api.curriculumserver.com.ng',
      targetServiceName: 'unified-backend'
    }
  });
  assert.equal(driftedDomain.state, 'DRIFT_DETECTED');
  assert.equal(driftedDomain.verificationPassed, false);
  assert.ok(driftedDomain.driftDetails.some(d => /wrong-service/i.test(d)));

  // 4. Domain mapping with matching live read-back returns VERIFIED
  forceDriftOnDomain = false;
  const okDomain = await coordinator.executeCapability({
    capabilityId: 'domain_management',
    projectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    actorIdentity: 'ops@curriculum.edu',
    idempotencyKey: 'idem-domain-ok-001',
    parameters: {
      domainName: 'api.curriculumserver.com.ng',
      targetServiceName: 'unified-backend'
    }
  });
  assert.equal(okDomain.state, 'VERIFIED');
  assert.equal(okDomain.verificationPassed, true);

  // 5. Deletion without explicitDeletionAuthorized is rejected; with flag + PIAM succeeds and verifies 404 absence
  const unauthDel = await coordinator.executeCapability({
    capabilityId: 'authorized_resource_deletion',
    projectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    actorIdentity: 'ops@curriculum.edu',
    idempotencyKey: 'idem-del-unauth',
    piamApprovalId: 'piam-del-001',
    parameters: {
      targetResourceType: 'vpc_networking',
      resourceName: 'cs-vpc-conn',
      connectorName: 'cs-vpc-conn',
      explicitDeletionAuthorized: false,
      deletionReason: 'Decommissioning unused connector'
    }
  });
  assert.equal(unauthDel.state, 'VALIDATION_FAILED');

  const okDel = await coordinator.executeCapability({
    capabilityId: 'authorized_resource_deletion',
    projectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    actorIdentity: 'ops@curriculum.edu',
    idempotencyKey: 'idem-del-auth-001',
    piamApprovalId: 'piam-del-002',
    parameters: {
      targetResourceType: 'vpc_networking',
      resourceName: 'cs-vpc-conn',
      connectorName: 'cs-vpc-conn',
      explicitDeletionAuthorized: true,
      deletionReason: 'Decommissioning unused VPC connector after migration'
    }
  });
  assert.equal(okDel.state, 'VERIFIED_DELETED');
  assert.equal(okDel.verificationPassed, true);

  // Durable ledger recorded complete tamper-evident audit chain
  const auditChain = await ledger.verifyAuditChain();
  assert.equal(auditChain.valid, true);
  assert.ok(auditChain.totalEvents >= 4);
});
