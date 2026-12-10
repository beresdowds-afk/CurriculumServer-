import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  assertPiamApprovalMatchesContract,
  createProductionPiamVerificationAdapter,
  evaluatePiamApprovalRequirement,
  hashProvisioningContract,
  HttpPiamVerificationAdapter,
  InMemoryPiamApprovalConsumptionStore,
  PIAM_OPERATION_RISK_POLICY,
  signPiamAuthorityResponse,
  UnavailablePiamVerificationAdapter,
  validatePiamVerificationRequest,
  validatePiamVerificationResponse,
  type PiamVerificationRequest,
  type PiamVerificationResult
} from './piamVerificationAdapter';
import type { TenantProvisioningContract } from './tenantDatabaseProvisioner';
import { CsIimeAuthorizationError, CsIimeAuthorizationGovernance } from './csiime/authorizationGovernance';
import { InMemoryCsIimeLedgerStore } from './csiime/ledgerRepository';
import type { CsIimeExecutionPlan } from '../packages/shared-types/src/csiime';

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function buildSampleContract(overrides: Partial<TenantProvisioningContract> = {}): TenantProvisioningContract {
  const issuedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  return {
    version: 1,
    contractId: 'contract-p1-001',
    approvalId: 'piam-appr-001',
    tenantId: 'tenant-alpha',
    applicationInstanceId: 'inst-alpha-001',
    issuer: 'curriculum-server-csiime',
    audience: 'curriculum-tenant-database-provisioner',
    issuedAt,
    expiresAt,
    databaseStrategy: 'shared_schema_isolated',
    storageStrategy: 'platform_storage',
    region: 'europe-west1',
    customerProjectId: 'curious-subject-477114-e4',
    ...overrides
  };
}

function buildRequest(overrides: Partial<PiamVerificationRequest> = {}): PiamVerificationRequest {
  const contract = overrides.contract ?? buildSampleContract();
  return {
    approvalId: contract.approvalId,
    contractHash: hashProvisioningContract(contract),
    contract,
    operation: 'csiime_governed_execution',
    requesterIdentity: 'requester@curriculum.edu',
    schoolId: 'school-alpha',
    region: 'europe-west1',
    operationScopeHash: sha256('scope-v1'),
    targetResource: 'projects/curious-subject-477114-e4/services/unified-backend',
    requestedScopes: ['cloudrun:deploy', 'db:migrate'],
    riskClass: 'critical',
    requireExplicitExpiry: true,
    ...overrides
  };
}

function buildValidResult(req: PiamVerificationRequest, overrides: Partial<PiamVerificationResult> = {}): PiamVerificationResult {
  return {
    status: 'verified',
    verifier: 'http-piam:piam.authority.example',
    approvalId: req.approvalId,
    contractHash: req.contractHash,
    operationScopeHash: req.operationScopeHash,
    targetResource: req.targetResource,
    approvedScopes: ['cloudrun:deploy', 'db:migrate'],
    tenantId: req.contract.tenantId,
    schoolId: req.schoolId,
    applicationInstanceId: req.contract.applicationInstanceId,
    operation: req.operation,
    targetProjectId: req.contract.customerProjectId ?? null,
    region: req.region,
    approverIdentity: 'human-approver@curriculum.edu',
    authenticationAssurance: 'mfa_verified',
    requesterApproverSeparated: true,
    consumed: true,
    revoked: false,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    evidenceReference: 'piam/audit/2026/001',
    evidenceHash: sha256('evidence-001'),
    ...overrides
  };
}

test('WP-A CS-PROD-03: operation-risk classification requires human PIAM for privileged ops and exempts routine non-privileged ops', () => {
  const createProj = evaluatePiamApprovalRequirement({ action: 'create_gcp_project' });
  assert.equal(createProj.riskClass, 'critical');
  assert.equal(createProj.requiresHumanPiamApproval, true);
  assert.equal(createProj.requiresSeparationOfDuties, true);
  assert.equal(createProj.requiresSingleUseConsumption, true);

  const destructive = evaluatePiamApprovalRequirement({ action: 'destructive_operation' });
  assert.equal(destructive.riskClass, 'critical');
  assert.equal(destructive.requiresHumanPiamApproval, true);

  const iamChange = evaluatePiamApprovalRequirement({ action: 'iam_policy_change' });
  assert.equal(iamChange.requiresHumanPiamApproval, true);

  const billing = evaluatePiamApprovalRequirement({ action: 'billing_account_mutation' });
  assert.equal(billing.requiresHumanPiamApproval, true);

  // Routine non-privileged operations do NOT require human PIAM approval
  for (const routine of ['health_check', 'read_only_inspection', 'compatibility_evaluation', 'configuration_update'] as const) {
    const decision = evaluatePiamApprovalRequirement({ action: routine });
    assert.equal(decision.requiresHumanPiamApproval, false, `Expected ${routine} not to require human PIAM approval`);
  }

  // Escalation flags force human PIAM approval even on medium/low actions
  const escalated = evaluatePiamApprovalRequirement({ action: 'configuration_update', destructive: true });
  assert.equal(escalated.riskClass, 'critical');
  assert.equal(escalated.requiresHumanPiamApproval, true);

  // Unknown action fails closed
  const unknown = evaluatePiamApprovalRequirement({ action: 'unclassified_mutation_xyz' });
  assert.equal(unknown.riskClass, 'critical');
  assert.equal(unknown.requiresHumanPiamApproval, true);
  assert.ok(Object.keys(PIAM_OPERATION_RISK_POLICY).length >= 15);
});

test('WP-A CS-PROD-03: production PIAM factory fails closed when unconfigured or given non-HTTPS URL', async () => {
  const unconfigured = createProductionPiamVerificationAdapter({});
  assert.ok(unconfigured instanceof UnavailablePiamVerificationAdapter);
  const res = await unconfigured.verifyAndConsume(buildRequest());
  assert.equal(res.status, 'unavailable');
  assert.equal(res.reason, 'PIAM_UNAVAILABLE');

  const insecure = createProductionPiamVerificationAdapter({
    CSIIME_PIAM_VERIFY_ENDPOINT: 'http://piam.external.example/verify',
    CSIIME_PIAM_API_TOKEN: 'secret-token-value'
  });
  assert.ok(insecure instanceof UnavailablePiamVerificationAdapter);
});

test('WP-A CS-PROD-03: HttpPiamVerificationAdapter verifies signed responses, nonce binding, and rejects forged/replayed/stale responses (mocked HTTP authority in isolated test)', async () => {
  const secret = 'test-only-piam-hmac-secret-at-least-32-chars';
  const req = buildRequest();

  // 1. Valid signed response with matching nonce
  const validAdapter = new HttpPiamVerificationAdapter({
    endpoint: 'https://piam.authority.example/v2/verify-and-consume',
    apiToken: 'test-only-piam-bearer-token',
    signingSecret: secret,
    requireSignedResponses: true,
    fetchImpl: async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      assert.ok(headers['X-PIAM-Request-Nonce']);
      assert.ok(headers['X-PIAM-Request-Signature']?.startsWith('sha256='));
      const sentBody = JSON.parse(String(init?.body)) as { requestNonce: string };
      const body = JSON.stringify({
        ...buildValidResult(req),
        requestNonce: sentBody.requestNonce
      });
      const ts = new Date().toISOString();
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-piam-response-timestamp': ts,
          'x-piam-response-signature': signPiamAuthorityResponse(body, ts, secret)
        }
      });
    }
  });
  const verified = await validAdapter.verifyAndConsume(req);
  assert.equal(verified.status, 'verified');
  assertPiamApprovalMatchesContract(req, verified);

  // 2. Rejects tampered response signature
  const forgedAdapter = new HttpPiamVerificationAdapter({
    endpoint: 'https://piam.authority.example/v2/verify-and-consume',
    apiToken: 'test-only-piam-bearer-token',
    signingSecret: secret,
    requireSignedResponses: true,
    fetchImpl: async () => {
      const body = JSON.stringify(buildValidResult(req));
      const ts = new Date().toISOString();
      return new Response(body, {
        status: 200,
        headers: {
          'x-piam-response-timestamp': ts,
          'x-piam-response-signature': 'sha256=' + '0'.repeat(64)
        }
      });
    }
  });
  const forged = await forgedAdapter.verifyAndConsume(req);
  assert.equal(forged.status, 'invalid');
  assert.equal(forged.reason, 'PIAM_RESPONSE_SIGNATURE_INVALID');

  // 3. Rejects stale response timestamp outside replay window
  const staleAdapter = new HttpPiamVerificationAdapter({
    endpoint: 'https://piam.authority.example/v2/verify-and-consume',
    apiToken: 'test-only-piam-bearer-token',
    signingSecret: secret,
    requireSignedResponses: true,
    maxResponseClockSkewMs: 30_000,
    fetchImpl: async () => {
      const body = JSON.stringify(buildValidResult(req));
      const oldTs = new Date(Date.now() - 120_000).toISOString();
      return new Response(body, {
        status: 200,
        headers: {
          'x-piam-response-timestamp': oldTs,
          'x-piam-response-signature': signPiamAuthorityResponse(body, oldTs, secret)
        }
      });
    }
  });
  const stale = await staleAdapter.verifyAndConsume(req);
  assert.equal(stale.status, 'invalid');
  assert.equal(stale.reason, 'PIAM_RESPONSE_TIMESTAMP_OUT_OF_WINDOW');

  // 4. Rejects response nonce mismatch (MITM replay substitution)
  const wrongNonceAdapter = new HttpPiamVerificationAdapter({
    endpoint: 'https://piam.authority.example/v2/verify-and-consume',
    apiToken: 'test-only-piam-bearer-token',
    signingSecret: secret,
    requireSignedResponses: true,
    fetchImpl: async () => {
      const body = JSON.stringify({
        ...buildValidResult(req),
        requestNonce: 'different-nonce-value'
      });
      const ts = new Date().toISOString();
      return new Response(body, {
        status: 200,
        headers: {
          'x-piam-response-timestamp': ts,
          'x-piam-response-signature': signPiamAuthorityResponse(body, ts, secret)
        }
      });
    }
  });
  const wrongNonce = await wrongNonceAdapter.verifyAndConsume(req);
  assert.equal(wrongNonce.status, 'invalid');
  assert.equal(wrongNonce.reason, 'PIAM_RESPONSE_NONCE_MISMATCH');
});

test('WP-A CS-PROD-03: negative/adversarial contract checks reject expired, revoked, self-approved, wrong-resource, and scope-expanded approvals', () => {
  const req = buildRequest();

  assert.throws(
    () => assertPiamApprovalMatchesContract(req, buildValidResult(req, { expiresAt: new Date(Date.now() - 10_000).toISOString() })),
    /PIAM_APPROVAL_EXPIRED/
  );
  assert.throws(
    () => assertPiamApprovalMatchesContract(req, buildValidResult(req, { expiresAt: undefined })),
    /PIAM_APPROVAL_EXPIRY_REQUIRED/
  );
  assert.throws(
    () => assertPiamApprovalMatchesContract(req, buildValidResult(req, { revoked: true })),
    /PIAM_APPROVAL_REVOKED/
  );
  assert.throws(
    () => assertPiamApprovalMatchesContract(req, buildValidResult(req, { approverIdentity: 'REQUESTER@curriculum.edu' })),
    /PIAM_APPROVAL_SELF_APPROVAL_FORBIDDEN/
  );
  assert.throws(
    () => assertPiamApprovalMatchesContract(req, buildValidResult(req, { targetResource: 'projects/other-project/services/other' })),
    /PIAM_APPROVAL_TARGET_RESOURCE_MISMATCH/
  );
  // Scope expansion: request asks for ['cloudrun:deploy', 'db:migrate'], authority only approved ['db:migrate']
  assert.throws(
    () => assertPiamApprovalMatchesContract(req, buildValidResult(req, { approvedScopes: ['db:migrate'] })),
    /PIAM_APPROVAL_SCOPE_EXPANSION_FORBIDDEN/
  );
  // Scope hash mismatch
  assert.throws(
    () => assertPiamApprovalMatchesContract(req, buildValidResult(req, { operationScopeHash: sha256('widened-scope') })),
    /PIAM_APPROVAL_SCOPE_MISMATCH/
  );
  // Missing MFA assurance
  assert.throws(
    () => assertPiamApprovalMatchesContract(req, buildValidResult(req, { authenticationAssurance: undefined })),
    /PIAM_APPROVAL_VERIFIED/
  );
});

test('WP-A CS-PROD-03: schema validators and atomic single-use consumption prevent approval replay across governance calls', async () => {
  assert.equal(validatePiamVerificationRequest(buildRequest()).valid, true);
  assert.equal(validatePiamVerificationRequest({ ...buildRequest(), contractHash: 'not-a-sha256' }).valid, false);
  assert.equal(validatePiamVerificationResponse({ status: 'bogus' }).valid, false);

  const ledger = new InMemoryCsIimeLedgerStore();
  const consumptionStore = new InMemoryPiamApprovalConsumptionStore();
  const governance = new CsIimeAuthorizationGovernance(ledger, {
    consumptionStore,
    piamAdapter: {
      async verifyAndConsume(req) {
        return buildValidResult(req, { targetResource: undefined, approvedScopes: undefined });
      }
    }
  });

  const plan: CsIimeExecutionPlan = {
    planId: 'plan-p1-replay-001',
    planVersion: 1,
    planHash: 'a'.repeat(64),
    parentProvisioningRunId: null,
    projectId: 'curious-subject-477114-e4',
    environment: 'production',
    immutable: true,
    requiresPiam: true,
    requiresProjectCreationApproval: false,
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    applicationInstanceId: 'inst-alpha-001',
    createdBy: 'requester@curriculum.edu',
    createdAt: new Date().toISOString(),
    approvedAt: null,
    status: 'PLANNED',
    steps: []
  };

  // First verification consumes the approval atomically
  const first = await governance.verifyPrivilegedPiamApproval({
    approvalId: 'piam-single-use-999',
    plan,
    requesterIdentity: 'requester@curriculum.edu'
  });
  assert.equal(first.status, 'verified');

  // Replaying the same approvalId must be blocked with 409 PIAM_APPROVAL_REPLAY_DETECTED
  await assert.rejects(
    governance.verifyPrivilegedPiamApproval({
      approvalId: 'piam-single-use-999',
      plan,
      requesterIdentity: 'requester@curriculum.edu'
    }),
    (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'PIAM_APPROVAL_REPLAY_DETECTED'
  );
});
