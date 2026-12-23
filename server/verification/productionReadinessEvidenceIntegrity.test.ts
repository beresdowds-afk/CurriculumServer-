/**
 * Curriculum Server — Production Readiness Evidence Integrity Adversarial & Negative Test Suite.
 *
 * Implements all 62 required adversarial/negative test cases plus cryptographic positive controls:
 *  - Section 8.1: 20 Production-Readiness Evidence Integrity cases (Workstream A)
 *  - Section 8.2: 16 Private Backend Connectivity Verification cases (Workstream B)
 *  - Section 8.3: 16 SCME Commissioning Evidence & PIAM Integrity cases (Workstream C)
 *  - Section 8.4: 10 Repository Gate & Execution Evidence Integrity cases (Workstream D)
 *
 * Security Note: All cryptographic keys used below are generated ephemerally at runtime
 * via `crypto.generateKeyPairSync('ed25519')` strictly inside tests. Zero static signing keys.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import {
  CANONICAL_GCP_PROJECT_ID,
  CANONICAL_GCP_PROJECT_NUMBER,
  CANONICAL_REPOSITORY_SLUG,
  InMemoryEvidenceReplayGuard,
  StaticTrustedEvidenceIssuerRegistry,
  buildEvidenceSigningEnvelope,
  buildRepositoryExecutionSigningEnvelope,
  computeEvidencePayloadHash,
  verifyAuthenticatedReadinessEvidence,
  verifyRepositoryExecutionEvidence,
  type AuthenticatedReadinessEvidence,
  type EvidenceLedgerCorrelator,
  type EvidenceRevocationChecker,
  type RepositoryExecutionEvidence,
  type TrustedEvidenceSource
} from './readinessEvidenceContract';
import {
  DEFAULT_REQUIRED_EXECUTION_SUITES,
  evaluateProductionReadinessGate
} from './productionReadinessGate';
import {
  runPrivateBackendConnectivityProbe,
  validateInternalServiceProbeTarget,
  type CloudRunIngressInspector,
  type OidcTokenVerifier
} from '../../scripts/gcp-acceptance/verify-private-backend-connectivity';
import {
  SCME_CONTROL_TO_GROUP_MAPPING,
  buildScmePiamApprovalSigningEnvelope,
  computeScmeEvidenceBundleHash,
  evaluateScmeCommissioningGate,
  validateScmeControlToGroupMappingIntegrity,
  type ScmePiamApprovalRecord,
  type ScmePiamApprovalSource
} from '../scme/scmeCommissioningGate';

const REPO_ROOT = path.resolve(process.cwd());
const FIXED_NOW = new Date('2026-12-23T12:00:00.000Z');
const SAMPLE_COMMIT_SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

// Ephemeral test-only keypairs (generated per test run; never persisted)
const TEST_KEYS = {
  cloudBuild: crypto.generateKeyPairSync('ed25519'),
  scmeVerifier: crypto.generateKeyPairSync('ed25519'),
  piam: crypto.generateKeyPairSync('ed25519'),
  rogueAttacker: crypto.generateKeyPairSync('ed25519')
};

function createTestRegistry() {
  return new StaticTrustedEvidenceIssuerRegistry([
    {
      keyId: 'cb-key-1',
      issuer: 'CLOUD_BUILD',
      authenticatedIssuerId: 'cloud-build-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
      algorithm: 'ed25519',
      verificationKey: TEST_KEYS.cloudBuild.publicKey,
      allowedVerifierIds: ['cloud-build-deployer@curious-subject-477114-e4.iam.gserviceaccount.com'],
      active: true
    },
    {
      keyId: 'scme-key-1',
      issuer: 'SCME_VERIFIER',
      authenticatedIssuerId: 'scme-verifier@curious-subject-477114-e4.iam.gserviceaccount.com',
      algorithm: 'ed25519',
      verificationKey: TEST_KEYS.scmeVerifier.publicKey,
      active: true
    },
    {
      keyId: 'piam-key-1',
      issuer: 'PIAM',
      authenticatedIssuerId: 'piam-authority@curious-subject-477114-e4.iam.gserviceaccount.com',
      algorithm: 'ed25519',
      verificationKey: TEST_KEYS.piam.publicKey,
      active: true
    }
  ]);
}

function makeSignedReadinessEvidence(
  overrides: Partial<Omit<AuthenticatedReadinessEvidence, 'signature'>> = {},
  signingPrivateKey: crypto.KeyObject = TEST_KEYS.cloudBuild.privateKey,
  keyId = 'cb-key-1'
): AuthenticatedReadinessEvidence {
  const payload = overrides.payload ?? { verified: true, observedState: 'compliant' };
  const base: Omit<AuthenticatedReadinessEvidence, 'signature'> = {
    schemaVersion: '1.0',
    evidenceId: 'ev-infra-01-0001',
    issuer: 'CLOUD_BUILD',
    authenticatedIssuerId: 'cloud-build-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    authorizedVerifierId: 'cloud-build-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    gcpProjectId: CANONICAL_GCP_PROJECT_ID,
    gcpProjectNumber: CANONICAL_GCP_PROJECT_NUMBER,
    region: 'europe-west1',
    resourceIdentity: 'projects/curious-subject-477114-e4/services/run.googleapis.com',
    resourceType: 'gcp_service_usage',
    gateId: 'INFRA-01',
    collectedAt: '2026-12-23T11:55:00.000Z',
    validFrom: '2026-12-23T11:50:00.000Z',
    expiresAt: '2026-12-24T12:00:00.000Z',
    authorizationContext: {
      authorizationRef: 'PIAM-LIVE-AUTH-2026-01',
      authority: 'PIAM',
      executionMode: 'LIVE_VERIFICATION',
      scope: 'curious-subject-477114-e4:read-only-verify'
    },
    executionId: 'exec-live-verify-001',
    evidenceSource: {
      sourceType: 'TRUSTED_EVIDENCE_STORE',
      sourceUri: 'gs://curious-subject-477114-e4-evidence/ev-infra-01-0001.json',
      retrievedAt: '2026-12-23T11:56:00.000Z'
    },
    payload,
    payloadSha256: overrides.payloadSha256 ?? computeEvidencePayloadHash(payload),
    verificationStatus: 'VERIFIED',
    revocationStatus: 'ACTIVE',
    ledgerCorrelationRef: 'ledger-rec-0001',
    ...overrides
  };
  const envelope = buildEvidenceSigningEnvelope(base);
  const sig = crypto.sign(null, Buffer.from(envelope, 'utf8'), signingPrivateKey).toString('base64');
  return {
    ...base,
    signature: {
      algorithm: 'ed25519',
      keyId,
      value: sig
    }
  };
}

function makeSourceFromMap(map: Map<string, AuthenticatedReadinessEvidence>): TrustedEvidenceSource {
  return {
    retrieveByEvidenceId: (id) => {
      const rec = map.get(id);
      return rec ? { status: 'FOUND', record: rec } : { status: 'NOT_FOUND' };
    }
  };
}

function makeMatchingLedger(): EvidenceLedgerCorrelator {
  return {
    verifyCorrelation: (rec) => ({
      status: 'CORRELATED',
      ledgerRecordId: rec.ledgerCorrelationRef,
      executionId: rec.executionId,
      gateId: rec.gateId
    })
  };
}

function makeActiveRevocation(): EvidenceRevocationChecker {
  return {
    checkRevocation: () => ({ status: 'ACTIVE' })
  };
}

// =============================================================================
// SECTION 8.1 — PRODUCTION-READINESS EVIDENCE INTEGRITY (20 ADVERSARIAL CASES + POSITIVE)
// =============================================================================

test('Workstream A (20 adversarial cases + positive): authenticated evidence contract fails closed on every forgery, tamper, mismatch, expiry, revocation, replay, and provider error', () => {
  const registry = createTestRegistry();

  // Positive control: genuine signed, trusted-source, ledger-correlated evidence passes all 5 stages
  const valid = makeSignedReadinessEvidence();
  const validStore = new Map([[valid.evidenceId, valid]]);
  const accepted = verifyAuthenticatedReadinessEvidence({
    evidenceId: valid.evidenceId,
    binding: {
      gateId: 'INFRA-01',
      expectedResourceTypes: ['gcp_service_usage'],
      expectedExecutionId: 'exec-live-verify-001'
    },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(validStore),
    ledgerCorrelator: makeMatchingLedger(),
    revocationChecker: makeActiveRevocation(),
    replayGuard: new InMemoryEvidenceReplayGuard(),
    now: FIXED_NOW
  });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.classification, 'LIVE_VERIFIED');
  assert.equal(accepted.stages.every((s) => s.status === 'PASSED'), true);

  // Case 1: Fabricated legacy evidenceRef string MUST NEVER promote gate
  const gateForgedRef = evaluateProductionReadinessGate({
    workspaceRoot: REPO_ROOT,
    liveEvidence: {
      'INFRA-01': {
        evidenceRef: 'FABRICATED-REF-12345678',
        verifiedBy: 'attacker',
        verifiedAt: '2026-12-23T11:59:00.000Z'
      }
    }
  });
  const infra01Forged = gateForgedRef.checks.find((c) => c.id === 'INFRA-01')!;
  assert.equal(infra01Forged.status, 'FAIL');
  assert.notEqual(infra01Forged.status, 'PASS_LIVE_VERIFIED');
  assert.equal(gateForgedRef.overallProductionVerdict, 'NOT_READY');

  // Case 2: Missing signature
  const missingSig = { ...valid, signature: { algorithm: 'ed25519' as const, keyId: 'cb-key-1', value: '' } };
  const c2 = verifyAuthenticatedReadinessEvidence({
    evidenceId: missingSig.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(new Map([[missingSig.evidenceId, missingSig]])),
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c2.accepted, false);
  assert.equal(c2.failureCategory, 'INVALID_INPUT');

  // Case 3: Invalid signature
  const badSig = { ...valid, signature: { ...valid.signature, value: Buffer.from('corrupted-signature-bytes-000000000').toString('base64') } };
  const c3 = verifyAuthenticatedReadinessEvidence({
    evidenceId: badSig.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(new Map([[badSig.evidenceId, badSig]])),
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c3.accepted, false);
  assert.equal(c3.failureCategory, 'SIGNATURE_INVALID');

  // Case 4: Untrusted issuer (signed by unknown rogue key)
  const rogue = makeSignedReadinessEvidence({}, TEST_KEYS.rogueAttacker.privateKey, 'rogue-key-999');
  const c4 = verifyAuthenticatedReadinessEvidence({
    evidenceId: rogue.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(new Map([[rogue.evidenceId, rogue]])),
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c4.accepted, false);
  assert.equal(c4.failureCategory, 'UNTRUSTED_ISSUER');

  // Case 5: Wrong / unauthorized verifier identity
  const wrongVerifier = makeSignedReadinessEvidence({
    authorizedVerifierId: 'unauthorized-sa@curious-subject-477114-e4.iam.gserviceaccount.com'
  });
  const c5 = verifyAuthenticatedReadinessEvidence({
    evidenceId: wrongVerifier.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(new Map([[wrongVerifier.evidenceId, wrongVerifier]])),
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c5.accepted, false);
  assert.equal(c5.failureCategory, 'UNAUTHORIZED_VERIFIER');

  // Case 6: Wrong GCP project ID
  const wrongProj = makeSignedReadinessEvidence({ gcpProjectId: 'other-project-999' });
  const c6 = verifyAuthenticatedReadinessEvidence({
    evidenceId: wrongProj.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(new Map([[wrongProj.evidenceId, wrongProj]])),
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c6.accepted, false);
  assert.equal(c6.failureCategory, 'TARGET_BINDING_MISMATCH');

  // Case 7: Wrong GCP project number
  const wrongProjNum = makeSignedReadinessEvidence({ gcpProjectNumber: '111111111111' });
  const c7 = verifyAuthenticatedReadinessEvidence({
    evidenceId: wrongProjNum.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(new Map([[wrongProjNum.evidenceId, wrongProjNum]])),
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c7.accepted, false);
  assert.equal(c7.failureCategory, 'TARGET_BINDING_MISMATCH');

  // Case 8: Wrong resource type / identity
  const wrongResource = makeSignedReadinessEvidence({ resourceType: 'unrelated_bucket', resourceIdentity: 'gs://unrelated-bucket' });
  const c8 = verifyAuthenticatedReadinessEvidence({
    evidenceId: wrongResource.evidenceId,
    binding: { gateId: 'INFRA-01', expectedResourceTypes: ['gcp_service_usage'] },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(new Map([[wrongResource.evidenceId, wrongResource]])),
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c8.accepted, false);
  assert.equal(c8.failureCategory, 'TARGET_BINDING_MISMATCH');

  // Case 9: Wrong readiness gate ID
  const wrongGate = makeSignedReadinessEvidence({ gateId: 'INFRA-02' });
  const c9 = verifyAuthenticatedReadinessEvidence({
    evidenceId: wrongGate.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(new Map([[wrongGate.evidenceId, wrongGate]])),
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c9.accepted, false);
  assert.equal(c9.failureCategory, 'GATE_BINDING_MISMATCH');

  // Case 10: Expired evidence
  const expired = makeSignedReadinessEvidence({
    validFrom: '2026-12-20T00:00:00.000Z',
    expiresAt: '2026-12-22T00:00:00.000Z'
  });
  const c10 = verifyAuthenticatedReadinessEvidence({
    evidenceId: expired.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(new Map([[expired.evidenceId, expired]])),
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c10.accepted, false);
  assert.equal(c10.failureCategory, 'EXPIRED_OR_NOT_YET_VALID');

  // Case 11: Revoked evidence (checked via independent revocation service)
  const c11 = verifyAuthenticatedReadinessEvidence({
    evidenceId: valid.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(validStore),
    ledgerCorrelator: makeMatchingLedger(),
    revocationChecker: { checkRevocation: () => ({ status: 'REVOKED', reason: 'Superseded by security rotation' }) },
    now: FIXED_NOW
  });
  assert.equal(c11.accepted, false);
  assert.equal(c11.failureCategory, 'REVOKED');

  // Case 12: Replayed evidence (same guard rejects second consumption)
  const replayGuard = new InMemoryEvidenceReplayGuard();
  const firstUse = verifyAuthenticatedReadinessEvidence({
    evidenceId: valid.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(validStore),
    ledgerCorrelator: makeMatchingLedger(),
    replayGuard,
    now: FIXED_NOW
  });
  assert.equal(firstUse.accepted, true);
  const secondUse = verifyAuthenticatedReadinessEvidence({
    evidenceId: valid.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(validStore),
    ledgerCorrelator: makeMatchingLedger(),
    replayGuard,
    now: FIXED_NOW
  });
  assert.equal(secondUse.accepted, false);
  assert.equal(secondUse.failureCategory, 'REPLAY_DETECTED');

  // Case 13: Evidence from a different execution ID
  const diffExec = makeSignedReadinessEvidence({ executionId: 'exec-old-unrelated-999' });
  const c13 = verifyAuthenticatedReadinessEvidence({
    evidenceId: diffExec.evidenceId,
    binding: { gateId: 'INFRA-01', expectedExecutionId: 'exec-live-verify-001' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(new Map([[diffExec.evidenceId, diffExec]])),
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c13.accepted, false);
  assert.equal(c13.failureCategory, 'EXECUTION_BINDING_MISMATCH');

  // Case 14: Altered payload after signing
  const tamperedPayload: AuthenticatedReadinessEvidence = {
    ...valid,
    payload: { verified: true, observedState: 'TAMPERED' }
  };
  const c14 = verifyAuthenticatedReadinessEvidence({
    evidenceId: tamperedPayload.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(new Map([[tamperedPayload.evidenceId, tamperedPayload]])),
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c14.accepted, false);
  assert.equal(c14.failureCategory, 'PAYLOAD_TAMPERED');

  // Case 15: Valid signature for wrong resource (signed by trusted key for cs-frontend, presented for INFRA-04 artifact registry)
  const validForWrongResource = makeSignedReadinessEvidence({
    gateId: 'INFRA-04',
    resourceType: 'artifact_registry_repository',
    resourceIdentity: 'projects/curious-subject-477114-e4/locations/europe-west1/repositories/wrong-repo'
  });
  const c15 = verifyAuthenticatedReadinessEvidence({
    evidenceId: validForWrongResource.evidenceId,
    binding: {
      gateId: 'INFRA-04',
      expectedResourceTypes: ['artifact_registry_repository'],
      expectedResourceIdentity: /curriculum-registry/
    },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(new Map([[validForWrongResource.evidenceId, validForWrongResource]])),
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c15.accepted, false);
  assert.equal(c15.failureCategory, 'TARGET_BINDING_MISMATCH');

  // Case 16: Valid signature for wrong project presented via evaluateProductionReadinessGate
  const validWrongProject = makeSignedReadinessEvidence({
    evidenceId: 'ev-wrong-proj',
    gcpProjectId: 'staging-other-project-000'
  });
  const gateWrongProj = evaluateProductionReadinessGate({
    workspaceRoot: REPO_ROOT,
    liveVerification: {
      liveEvidence: { 'INFRA-01': { evidenceId: validWrongProject.evidenceId } },
      issuerRegistry: registry,
      trustedSource: makeSourceFromMap(new Map([[validWrongProject.evidenceId, validWrongProject]])),
      ledgerCorrelator: makeMatchingLedger(),
      now: FIXED_NOW
    }
  });
  assert.equal(gateWrongProj.checks.find((c) => c.id === 'INFRA-01')?.status, 'FAIL');

  // Case 17: Missing ledger correlation record
  const c17 = verifyAuthenticatedReadinessEvidence({
    evidenceId: valid.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(validStore),
    ledgerCorrelator: { verifyCorrelation: () => ({ status: 'MISSING', reason: 'Execution ledger record not found' }) },
    now: FIXED_NOW
  });
  assert.equal(c17.accepted, false);
  assert.equal(c17.failureCategory, 'LEDGER_CORRELATION_FAILED');

  // Case 18: Permission-denied evidence lookup -> BLOCKED_LIVE_AUTHORIZATION
  const gatePermDenied = evaluateProductionReadinessGate({
    workspaceRoot: REPO_ROOT,
    liveVerification: {
      liveEvidence: { 'INFRA-01': { evidenceId: 'ev-perm-denied' } },
      issuerRegistry: registry,
      trustedSource: {
        retrieveByEvidenceId: () => ({ status: 'PERMISSION_DENIED', reason: 'IAM roles/storage.objectViewer missing' })
      },
      ledgerCorrelator: makeMatchingLedger(),
      now: FIXED_NOW
    }
  });
  const infra01Perm = gatePermDenied.checks.find((c) => c.id === 'INFRA-01')!;
  assert.equal(infra01Perm.status, 'BLOCKED_LIVE_AUTHORIZATION');
  assert.equal(infra01Perm.evidenceClassification, 'BLOCKED');

  // Case 19: Unavailable evidence provider -> stays BLOCKED / UNVERIFIED
  const c19 = verifyAuthenticatedReadinessEvidence({
    evidenceId: 'ev-unavailable',
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: { retrieveByEvidenceId: () => ({ status: 'UNAVAILABLE', reason: 'GCS timeout' }) },
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c19.accepted, false);
  assert.equal(c19.classification, 'UNVERIFIED');
  assert.equal(c19.failureCategory, 'PROVIDER_UNAVAILABLE');

  // Case 20: Missing or invalid authorization context
  const badAuthCtx = makeSignedReadinessEvidence({
    authorizationContext: {
      authorizationRef: '',
      authority: '',
      executionMode: 'LIVE_VERIFICATION',
      scope: ''
    }
  });
  const c20 = verifyAuthenticatedReadinessEvidence({
    evidenceId: badAuthCtx.evidenceId,
    binding: { gateId: 'INFRA-01' },
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(new Map([[badAuthCtx.evidenceId, badAuthCtx]])),
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  assert.equal(c20.accepted, false);
  assert.equal(c20.failureCategory, 'AUTHORIZATION_CONTEXT_INVALID');
});

// =============================================================================
// SECTION 8.2 — PRIVATE BACKEND CONNECTIVITY VERIFICATION (16 ADVERSARIAL CASES + POSITIVE)
// =============================================================================

const CANONICAL_UB_URL = 'https://unified-backend-797788066041.europe-west1.run.app';
const CANONICAL_SCME_URL = 'https://curriculum-scme-797788066041.europe-west1.run.app';
const FAKE_JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJlMTIzNDU2Nzg5MA';

function makeValidIngressInspector(
  service: 'unified-backend' | 'curriculum-scme' = 'unified-backend',
  ingress = 'INGRESS_TRAFFIC_INTERNAL_ONLY'
): CloudRunIngressInspector {
  const uri = service === 'unified-backend' ? CANONICAL_UB_URL : CANONICAL_SCME_URL;
  return async () => ({
    status: 'INSPECTED',
    service: {
      name: `projects/${CANONICAL_GCP_PROJECT_ID}/locations/europe-west1/services/${service}`,
      uri,
      ingress,
      latestReadyRevision: `${service}-00042`
    }
  });
}

function makeValidOidcVerifier(
  overrides: Partial<{
    iss: string;
    aud: string;
    email: string;
    email_verified: boolean;
    exp: number;
  }> = {}
): OidcTokenVerifier {
  return async () => ({
    valid: true,
    claims: {
      iss: 'https://accounts.google.com',
      aud: CANONICAL_UB_URL,
      email: 'cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
      email_verified: true,
      exp: Math.floor(FIXED_NOW.getTime() / 1000) + 600,
      ...overrides
    }
  });
}

function makeJsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = { 'content-type': 'application/json' }
): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers
  });
}

test('Workstream B (16 adversarial cases + positive): private connectivity probe enforces strict target binding, live ingress inspection, OIDC validation, no redirects, and health identity', async () => {
  // Positive control: full verified private connectivity flow passes
  const passRes = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      oidcToken: FAKE_JWT,
      expectedCommitSha: SAMPLE_COMMIT_SHA,
      expectedRevision: 'unified-backend-00042',
      now: FIXED_NOW,
      cloudRunInspector: makeValidIngressInspector('unified-backend'),
      oidcTokenVerifier: makeValidOidcVerifier(),
      fetchImpl: async () =>
        makeJsonResponse({
          status: 'alive',
          service: 'unified-backend',
          runtime: 'unified-backend',
          projectId: CANONICAL_GCP_PROJECT_ID,
          region: 'europe-west1',
          revision: 'unified-backend-00042',
          commitSha: SAMPLE_COMMIT_SHA
        })
    },
    {}
  );
  assert.equal(passRes.status, 'PASS_LIVE_VERIFIED');
  assert.equal(passRes.internalIngressPreserved, true);
  assert.equal(passRes.ingressVerificationStatus, 'VERIFIED_INTERNAL_ONLY');
  assert.equal(passRes.oidcVerificationStatus, 'VERIFIED');
  assert.equal(passRes.healthVerificationStatus, 'VERIFIED');
  assert.equal(passRes.readinessEvidenceDraft.unsigned, true);

  // Case 1: Generic *.run.app host MUST be rejected
  assert.throws(
    () => validateInternalServiceProbeTarget('unified-backend', 'https://attacker-service-12345.europe-west1.run.app'),
    /UNTRUSTED_TARGET_HOST/
  );

  // Case 2: Wrong service name in URL
  const c2 = await runPrivateBackendConnectivityProbe(
    { service: 'unified-backend', targetUrl: CANONICAL_SCME_URL, oidcToken: FAKE_JWT, now: FIXED_NOW },
    {}
  );
  assert.equal(c2.status, 'FAIL');
  assert.equal(c2.failureCode, 'INVALID_TARGET_BINDING');

  // Case 3: Wrong GCP project / project number
  const c3 = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: 'https://unified-backend-999999999999.europe-west1.run.app',
      oidcToken: FAKE_JWT,
      now: FIXED_NOW
    },
    {}
  );
  assert.equal(c3.status, 'FAIL');
  assert.equal(c3.failureCode, 'INVALID_TARGET_BINDING');

  // Case 4: Wrong region
  const c4 = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: 'https://unified-backend-797788066041.us-central1.run.app',
      oidcToken: FAKE_JWT,
      now: FIXED_NOW
    },
    {}
  );
  assert.equal(c4.status, 'FAIL');
  assert.equal(c4.failureCode, 'INVALID_TARGET_BINDING');

  // Case 5: Public or unexpected ingress (INGRESS_TRAFFIC_ALL)
  const c5 = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      oidcToken: FAKE_JWT,
      now: FIXED_NOW,
      cloudRunInspector: makeValidIngressInspector('unified-backend', 'INGRESS_TRAFFIC_ALL'),
      oidcTokenVerifier: makeValidOidcVerifier()
    },
    {}
  );
  assert.equal(c5.status, 'FAIL');
  assert.equal(c5.internalIngressPreserved, false);
  assert.equal(c5.failureCode, 'NON_INTERNAL_INGRESS_DETECTED');

  // Case 6: Unable to inspect ingress (UNAVAILABLE & PERMISSION_DENIED) -> internalIngressPreserved MUST be false
  const c6a = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      oidcToken: FAKE_JWT,
      now: FIXED_NOW,
      cloudRunInspector: async () => ({ status: 'UNAVAILABLE', reason: 'Network unreachable' })
    },
    {}
  );
  assert.equal(c6a.status, 'BLOCKED_LIVE_AUTHORIZATION');
  assert.equal(c6a.internalIngressPreserved, false);
  assert.equal(c6a.ingressVerificationStatus, 'UNVERIFIED');

  const c6b = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      oidcToken: FAKE_JWT,
      now: FIXED_NOW,
      cloudRunInspector: async () => ({ status: 'PERMISSION_DENIED', reason: '403 run.services.get denied' })
    },
    {}
  );
  assert.equal(c6b.status, 'BLOCKED_LIVE_AUTHORIZATION');
  assert.equal(c6b.internalIngressPreserved, false);
  assert.equal(c6b.ingressVerificationStatus, 'PERMISSION_DENIED');

  // Case 7: Missing OIDC token
  const c7 = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      now: FIXED_NOW,
      cloudRunInspector: makeValidIngressInspector('unified-backend')
    },
    {}
  );
  assert.equal(c7.status, 'BLOCKED_LIVE_AUTHORIZATION');
  assert.equal(c7.failureCode, 'MISSING_OIDC_TOKEN');

  // Case 8: Invalid OIDC token (failed cryptographic verification)
  const c8 = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      oidcToken: FAKE_JWT,
      now: FIXED_NOW,
      cloudRunInspector: makeValidIngressInspector('unified-backend'),
      oidcTokenVerifier: async () => ({ valid: false, reason: 'Invalid RS256 signature' })
    },
    {}
  );
  assert.equal(c8.status, 'FAIL');
  assert.equal(c8.failureCode, 'INVALID_OIDC_TOKEN');

  // Case 9: Wrong OIDC audience
  const c9 = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      oidcToken: FAKE_JWT,
      now: FIXED_NOW,
      cloudRunInspector: makeValidIngressInspector('unified-backend'),
      oidcTokenVerifier: makeValidOidcVerifier({ aud: 'https://some-other-service.run.app' })
    },
    {}
  );
  assert.equal(c9.status, 'FAIL');
  assert.equal(c9.failureCode, 'OIDC_AUDIENCE_MISMATCH');

  // Case 10: Wrong caller identity (unlisted SA)
  const c10 = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      oidcToken: FAKE_JWT,
      now: FIXED_NOW,
      cloudRunInspector: makeValidIngressInspector('unified-backend'),
      oidcTokenVerifier: makeValidOidcVerifier({
        email: 'untrusted-caller@other-project.iam.gserviceaccount.com'
      })
    },
    {}
  );
  assert.equal(c10.status, 'FAIL');
  assert.equal(c10.failureCode, 'OIDC_CALLER_NOT_ALLOWLISTED');

  // Case 11: Redirect to another host (302) MUST be rejected
  const c11 = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      oidcToken: FAKE_JWT,
      now: FIXED_NOW,
      cloudRunInspector: makeValidIngressInspector('unified-backend'),
      oidcTokenVerifier: makeValidOidcVerifier(),
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/fake-health' }
        })
    },
    {}
  );
  assert.equal(c11.status, 'FAIL');
  assert.equal(c11.failureCode, 'REDIRECT_PROHIBITED');

  // Case 12: Generic HTTP 200 (HTML/text) MUST be rejected
  const c12 = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      oidcToken: FAKE_JWT,
      now: FIXED_NOW,
      cloudRunInspector: makeValidIngressInspector('unified-backend'),
      oidcTokenVerifier: makeValidOidcVerifier(),
      fetchImpl: async () =>
        new Response('<html>OK</html>', { status: 200, headers: { 'content-type': 'text/html' } })
    },
    {}
  );
  assert.equal(c12.status, 'FAIL');
  assert.equal(c12.failureCode, 'GENERIC_NON_JSON_200');

  // Case 13: Wrong health service identity
  const c13 = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      oidcToken: FAKE_JWT,
      now: FIXED_NOW,
      cloudRunInspector: makeValidIngressInspector('unified-backend'),
      oidcTokenVerifier: makeValidOidcVerifier(),
      fetchImpl: async () =>
        makeJsonResponse({
          status: 'alive',
          service: 'different-service',
          runtime: 'different-service',
          projectId: CANONICAL_GCP_PROJECT_ID,
          region: 'europe-west1'
        })
    },
    {}
  );
  assert.equal(c13.status, 'FAIL');
  assert.equal(c13.failureCode, 'HEALTH_SERVICE_IDENTITY_MISMATCH');

  // Case 14: Wrong project in health response
  const c14 = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      oidcToken: FAKE_JWT,
      now: FIXED_NOW,
      cloudRunInspector: makeValidIngressInspector('unified-backend'),
      oidcTokenVerifier: makeValidOidcVerifier(),
      fetchImpl: async () =>
        makeJsonResponse({
          status: 'alive',
          service: 'unified-backend',
          runtime: 'unified-backend',
          projectId: 'wrong-gcp-project-000',
          region: 'europe-west1'
        })
    },
    {}
  );
  assert.equal(c14.status, 'FAIL');
  assert.equal(c14.failureCode, 'HEALTH_PROJECT_OR_REGION_MISMATCH');

  // Case 15: Unexpected health schema
  const c15 = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      oidcToken: FAKE_JWT,
      now: FIXED_NOW,
      cloudRunInspector: makeValidIngressInspector('unified-backend'),
      oidcTokenVerifier: makeValidOidcVerifier(),
      fetchImpl: async () => makeJsonResponse({ ok: true })
    },
    {}
  );
  assert.equal(c15.status, 'FAIL');
  assert.equal(c15.failureCode, 'UNEXPECTED_HEALTH_SCHEMA');

  // Case 16: Stale / mismatched deployment identity (commitSha mismatch)
  const c16 = await runPrivateBackendConnectivityProbe(
    {
      service: 'unified-backend',
      targetUrl: CANONICAL_UB_URL,
      oidcToken: FAKE_JWT,
      expectedCommitSha: SAMPLE_COMMIT_SHA,
      now: FIXED_NOW,
      cloudRunInspector: makeValidIngressInspector('unified-backend'),
      oidcTokenVerifier: makeValidOidcVerifier(),
      fetchImpl: async () =>
        makeJsonResponse({
          status: 'alive',
          service: 'unified-backend',
          runtime: 'unified-backend',
          projectId: CANONICAL_GCP_PROJECT_ID,
          region: 'europe-west1',
          commitSha: '0000000000000000000000000000000000000000'
        })
    },
    {}
  );
  assert.equal(c16.status, 'FAIL');
  assert.equal(c16.failureCode, 'DEPLOYMENT_COMMIT_MISMATCH');
});

// =============================================================================
// SECTION 8.3 — SCME COMMISSIONING INTEGRITY (16 ADVERSARIAL CASES)
// =============================================================================

function buildFullScmeEvidenceFixture(omitGateId?: string) {
  const executionId = 'exec-scme-adv-001';
  const liveSpecs: Array<[string, string, string]> = [
    ['GATE_01_DEDICATED_CLOUD_SQL_DB_ON_EXISTING_SHARED_CORE', 'cloud_sql_database', 'curriculum_scme'],
    ['GATE_02_DEDICATED_NON_OWNER_SCME_ROLE', 'cloud_sql_role', 'scme_runtime_user'],
    ['GATE_05_DEDICATED_SECRET_MANAGER_DB_SECRETS', 'secret_manager_access', 'curriculum-scme-postgres-runtime-url'],
    ['GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS', 'secret_manager_access', 'curriculum-control-plane-secret'],
    ['GATE_07_CLOUD_KMS_KEY_AND_RUNTIME_IAM', 'cloud_kms_key', 'scme-master-key'],
    ['GATE_08_SCME_SCHEMA_MIGRATIONS_APPLIED', 'scme_schema_migration', 'curriculum_scme'],
    ['GATE_09_INTERNAL_INGRESS_AND_ZERO_PUBLIC_IAM', 'cloud_run_service', 'curriculum-scme'],
    ['GATE_10_OIDC_INVOKER_BINDING_BACKEND_ONLY', 'cloud_run_iam_policy', 'curriculum-scme'],
    ['GATE_13_TENANT_CREDENTIAL_ISOLATION_TESTS_PASSED', 'scme_tenant_isolation_test', 'curriculum-scme']
  ];

  const store = new Map<string, AuthenticatedReadinessEvidence>();
  const evidenceByGate: Record<string, { evidenceId: string }> = {};
  const verifiedIds: string[] = [];

  for (const [gateId, resourceType, resourceIdentity] of liveSpecs) {
    if (gateId === omitGateId) continue;
    const evidenceId = `scme-ev-${gateId.toLowerCase()}`;
    const rec = makeSignedReadinessEvidence(
      {
        evidenceId,
        issuer: 'SCME_VERIFIER',
        authenticatedIssuerId: 'scme-verifier@curious-subject-477114-e4.iam.gserviceaccount.com',
        authorizedVerifierId: 'scme-verifier@curious-subject-477114-e4.iam.gserviceaccount.com',
        gateId,
        resourceType,
        resourceIdentity,
        executionId,
        ledgerCorrelationRef: `ledger-${evidenceId}`
      },
      TEST_KEYS.scmeVerifier.privateKey,
      'scme-key-1'
    );
    store.set(evidenceId, rec);
    evidenceByGate[gateId] = { evidenceId };
    verifiedIds.push(evidenceId);
  }

  return { executionId, store, evidenceByGate, bundleHash: computeScmeEvidenceBundleHash(verifiedIds) };
}

function makeSignedPiamApproval(
  bundleHash: string,
  overrides: Partial<Omit<ScmePiamApprovalRecord, 'signature'>> = {},
  signingKey: crypto.KeyObject = TEST_KEYS.piam.privateKey,
  keyId = 'piam-key-1'
): ScmePiamApprovalRecord {
  const base: Omit<ScmePiamApprovalRecord, 'signature'> = {
    schemaVersion: '1.0',
    approvalId: 'PIAM-SCME-2026-001',
    issuer: 'PIAM',
    authenticatedIssuerId: 'piam-authority@curious-subject-477114-e4.iam.gserviceaccount.com',
    operation: 'scme.commissioning.approve',
    targetService: 'curriculum-scme',
    gcpProjectId: CANONICAL_GCP_PROJECT_ID,
    gcpProjectNumber: CANONICAL_GCP_PROJECT_NUMBER,
    requesterIdentity: 'requester@curriculum.example',
    approverIdentity: 'approver@curriculum.example',
    approverAuthorityRole: 'SECURITY_GOVERNANCE_APPROVER',
    status: 'ACTIVE',
    approvedAt: '2026-12-23T11:55:00.000Z',
    validFrom: '2026-12-23T11:55:00.000Z',
    expiresAt: '2026-12-24T12:00:00.000Z',
    executionId: 'exec-scme-adv-001',
    evidenceBundleSha256: bundleHash,
    ...overrides
  };
  const sig = crypto
    .sign(null, Buffer.from(buildScmePiamApprovalSigningEnvelope(base), 'utf8'), signingKey)
    .toString('base64');
  return { ...base, signature: { algorithm: 'ed25519', keyId, value: sig } };
}

test('Workstream C (16 adversarial cases): SCME commissioning gate blocks untrusted approvals, invalid PIAM records, missing live evidence, mapping drift, and deploy overrides', () => {
  const registry = createTestRegistry();
  const full = buildFullScmeEvidenceFixture();
  const makeApprovalSrc = (rec: ScmePiamApprovalRecord | null): ScmePiamApprovalSource => ({
    retrieveApprovalById: (id) =>
      rec && rec.approvalId === id ? { status: 'FOUND', record: rec } : { status: 'NOT_FOUND' }
  });

  // Case 1: Caller passes SCME_COMMISSIONING_APPROVED=true
  const c1 = evaluateScmeCommissioningGate({ repoRoot: REPO_ROOT, env: { SCME_COMMISSIONING_APPROVED: 'true' }, now: FIXED_NOW });
  assert.equal(c1.passed, false);
  assert.equal(c1.status, 'NOT_COMMISSIONED_BLOCKED');
  assert.ok(c1.securityViolations.some((v) => v.includes('UNTRUSTED_OVERRIDE_REJECTED')));

  // Case 2: Caller passes fake bare humanApprovalRef string
  const c2 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: {},
    liveEvidence: { humanCommissioningApproved: true, humanApprovalRef: 'FAKE-CAB-9999' },
    now: FIXED_NOW
  });
  assert.equal(c2.passed, false);
  assert.ok(c2.securityViolations.some((v) => v.includes('UNTRUSTED_BOOLEAN_EVIDENCE_REJECTED')));

  // Case 3: PIAM approval record not found
  const c3 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: {},
    authenticatedEvidenceByGate: full.evidenceByGate,
    piamApprovalId: 'PIAM-DOES-NOT-EXIST',
    piamApprovalSource: makeApprovalSrc(null),
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(full.store),
    ledgerCorrelator: makeMatchingLedger(),
    expectedExecutionId: full.executionId,
    now: FIXED_NOW
  });
  assert.equal(c3.passed, false);
  assert.equal(c3.checks.find((c) => c.id === 'GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL')?.failureCategory, 'NOT_FOUND');

  // Case 4: Non-PIAM issuer
  const nonPiam = makeSignedPiamApproval(full.bundleHash, { issuer: 'SELF_ATTESTED' });
  const c4 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: {},
    authenticatedEvidenceByGate: full.evidenceByGate,
    piamApprovalId: nonPiam.approvalId,
    piamApprovalSource: makeApprovalSrc(nonPiam),
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(full.store),
    ledgerCorrelator: makeMatchingLedger(),
    expectedExecutionId: full.executionId,
    now: FIXED_NOW
  });
  assert.equal(c4.passed, false);
  assert.equal(c4.checks.find((c) => c.id === 'GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL')?.failureCategory, 'NON_PIAM_ISSUER');

  // Case 5: Unauthorized approver role
  const unauthRole = makeSignedPiamApproval(full.bundleHash, { approverAuthorityRole: 'INTERN_DEVELOPER' });
  const c5 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: {},
    authenticatedEvidenceByGate: full.evidenceByGate,
    piamApprovalId: unauthRole.approvalId,
    piamApprovalSource: makeApprovalSrc(unauthRole),
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(full.store),
    ledgerCorrelator: makeMatchingLedger(),
    expectedExecutionId: full.executionId,
    now: FIXED_NOW
  });
  assert.equal(c5.passed, false);
  assert.equal(c5.checks.find((c) => c.id === 'GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL')?.failureCategory, 'UNAUTHORIZED_APPROVER');

  // Case 6: Expired PIAM approval
  const expiredPiam = makeSignedPiamApproval(full.bundleHash, {
    validFrom: '2026-12-20T00:00:00.000Z',
    expiresAt: '2026-12-22T00:00:00.000Z'
  });
  const c6 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: {},
    authenticatedEvidenceByGate: full.evidenceByGate,
    piamApprovalId: expiredPiam.approvalId,
    piamApprovalSource: makeApprovalSrc(expiredPiam),
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(full.store),
    ledgerCorrelator: makeMatchingLedger(),
    expectedExecutionId: full.executionId,
    now: FIXED_NOW
  });
  assert.equal(c6.passed, false);
  assert.equal(c6.checks.find((c) => c.id === 'GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL')?.failureCategory, 'EXPIRED_OR_INACTIVE');

  // Case 7: Revoked PIAM approval
  const revokedPiam = makeSignedPiamApproval(full.bundleHash, { status: 'REVOKED' });
  const c7 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: {},
    authenticatedEvidenceByGate: full.evidenceByGate,
    piamApprovalId: revokedPiam.approvalId,
    piamApprovalSource: makeApprovalSrc(revokedPiam),
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(full.store),
    ledgerCorrelator: makeMatchingLedger(),
    expectedExecutionId: full.executionId,
    now: FIXED_NOW
  });
  assert.equal(c7.passed, false);
  assert.equal(c7.checks.find((c) => c.id === 'GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL')?.failureCategory, 'REVOKED');

  // Case 8: Wrong operation or wrong target service
  const wrongOp = makeSignedPiamApproval(full.bundleHash, { operation: 'gcs.bucket.create', targetService: 'unified-backend' });
  const c8 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: {},
    authenticatedEvidenceByGate: full.evidenceByGate,
    piamApprovalId: wrongOp.approvalId,
    piamApprovalSource: makeApprovalSrc(wrongOp),
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(full.store),
    ledgerCorrelator: makeMatchingLedger(),
    expectedExecutionId: full.executionId,
    now: FIXED_NOW
  });
  assert.equal(c8.passed, false);
  assert.equal(c8.checks.find((c) => c.id === 'GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL')?.failureCategory, 'WRONG_OPERATION_OR_TARGET');

  // Case 9: Missing separation of duties (approver === requester)
  const selfApproved = makeSignedPiamApproval(full.bundleHash, {
    requesterIdentity: 'same-person@curriculum.example',
    approverIdentity: 'same-person@curriculum.example'
  });
  const c9 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: {},
    authenticatedEvidenceByGate: full.evidenceByGate,
    piamApprovalId: selfApproved.approvalId,
    piamApprovalSource: makeApprovalSrc(selfApproved),
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(full.store),
    ledgerCorrelator: makeMatchingLedger(),
    expectedExecutionId: full.executionId,
    now: FIXED_NOW
  });
  assert.equal(c9.passed, false);
  assert.equal(c9.checks.find((c) => c.id === 'GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL')?.failureCategory, 'SEPARATION_OF_DUTIES_VIOLATION');

  // Case 10: Missing Secret Manager consumption evidence (GATE_06 curriculum-control-plane-secret)
  const noSecretEv = buildFullScmeEvidenceFixture('GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS');
  const c10 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: {},
    authenticatedEvidenceByGate: noSecretEv.evidenceByGate,
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(noSecretEv.store),
    ledgerCorrelator: makeMatchingLedger(),
    expectedExecutionId: noSecretEv.executionId,
    now: FIXED_NOW
  });
  const gate06 = c10.checks.find((c) => c.id === 'GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS')!;
  assert.equal(gate06.passed, false);
  assert.match(gate06.detail, /curriculum-control-plane-secret is installed in Secret Manager/i);

  // Case 11: Missing backend-to-SCME OIDC evidence (GATE_10)
  const noOidcEv = buildFullScmeEvidenceFixture('GATE_10_OIDC_INVOKER_BINDING_BACKEND_ONLY');
  const c11 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: {},
    authenticatedEvidenceByGate: noOidcEv.evidenceByGate,
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(noOidcEv.store),
    ledgerCorrelator: makeMatchingLedger(),
    expectedExecutionId: noOidcEv.executionId,
    now: FIXED_NOW
  });
  assert.equal(c11.checks.find((c) => c.id === 'GATE_10_OIDC_INVOKER_BINDING_BACKEND_ONLY')?.passed, false);

  // Case 12: Missing Cloud KMS evidence (GATE_07)
  const noKmsEv = buildFullScmeEvidenceFixture('GATE_07_CLOUD_KMS_KEY_AND_RUNTIME_IAM');
  const c12 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: {},
    authenticatedEvidenceByGate: noKmsEv.evidenceByGate,
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(noKmsEv.store),
    ledgerCorrelator: makeMatchingLedger(),
    expectedExecutionId: noKmsEv.executionId,
    now: FIXED_NOW
  });
  assert.equal(c12.checks.find((c) => c.id === 'GATE_07_CLOUD_KMS_KEY_AND_RUNTIME_IAM')?.passed, false);

  // Case 13: Permission-denied evidence retrieval -> classified as BLOCKED access limitation, never proof of absence
  const c13 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: {},
    authenticatedEvidenceByGate: {
      GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS: { evidenceId: 'ev-secret-perm-denied' }
    },
    issuerRegistry: registry,
    trustedSource: {
      retrieveByEvidenceId: () => ({ status: 'PERMISSION_DENIED', reason: 'Secret Manager viewer role denied' })
    },
    ledgerCorrelator: makeMatchingLedger(),
    now: FIXED_NOW
  });
  const gate06Perm = c13.checks.find((c) => c.id === 'GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS')!;
  assert.equal(gate06Perm.passed, false);
  assert.equal(gate06Perm.evidenceClassification, 'BLOCKED');
  assert.match(gate06Perm.detail, /ACCESS_LIMITATION.*does NOT prove resource\/secret absence/i);

  // Case 14: 15-to-9 mapping integrity validator passes on canonical mapping and detects mismatch/missing control
  const canonicalMappingCheck = validateScmeControlToGroupMappingIntegrity(SCME_CONTROL_TO_GROUP_MAPPING);
  assert.equal(canonicalMappingCheck.valid, true);
  const brokenMappingCheck = validateScmeControlToGroupMappingIntegrity(SCME_CONTROL_TO_GROUP_MAPPING.slice(0, 14));
  assert.equal(brokenMappingCheck.valid, false);
  assert.ok(brokenMappingCheck.errors.some((e) => e.includes('Expected exactly 15')));

  // Case 15: Attempt to override _SCME_COMMISSIONING_APPROVED=false via env
  const validApproval = makeSignedPiamApproval(full.bundleHash);
  const c15 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: { _SCME_COMMISSIONING_APPROVED: 'true' },
    authenticatedEvidenceByGate: full.evidenceByGate,
    piamApprovalId: validApproval.approvalId,
    piamApprovalSource: makeApprovalSrc(validApproval),
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(full.store),
    ledgerCorrelator: makeMatchingLedger(),
    expectedExecutionId: full.executionId,
    now: FIXED_NOW
  });
  assert.equal(c15.passed, false);
  assert.equal(c15.status, 'NOT_COMMISSIONED_BLOCKED');

  // Case 16: Attempt to override _EXECUTE_DEPLOY=false via env
  const c16 = evaluateScmeCommissioningGate({
    repoRoot: REPO_ROOT,
    env: { _EXECUTE_DEPLOY: 'true' },
    authenticatedEvidenceByGate: full.evidenceByGate,
    piamApprovalId: validApproval.approvalId,
    piamApprovalSource: makeApprovalSrc(validApproval),
    issuerRegistry: registry,
    trustedSource: makeSourceFromMap(full.store),
    ledgerCorrelator: makeMatchingLedger(),
    expectedExecutionId: full.executionId,
    now: FIXED_NOW
  });
  assert.equal(c16.passed, false);
  assert.equal(c16.status, 'NOT_COMMISSIONED_BLOCKED');
  assert.equal(c16.deploymentSeparatelyAuthorized, false);
});

// =============================================================================
// SECTION 8.4 — REPOSITORY GATE & EXECUTION EVIDENCE INTEGRITY (10 ADVERSARIAL CASES + POSITIVE)
// =============================================================================

function makeSignedExecutionEvidence(
  suiteName: string,
  overrides: Partial<Omit<RepositoryExecutionEvidence, 'signature'>> = {},
  signingKey: crypto.KeyObject = TEST_KEYS.cloudBuild.privateKey,
  keyId = 'cb-key-1'
): RepositoryExecutionEvidence {
  const base: Omit<RepositoryExecutionEvidence, 'signature'> = {
    schemaVersion: '1.0',
    evidenceId: `exec-ev-${suiteName}`,
    repository: CANONICAL_REPOSITORY_SLUG,
    branch: 'main',
    commitSha: SAMPLE_COMMIT_SHA,
    buildId: 'cb-build-20261223-001',
    executionId: 'exec-cb-001',
    cloudBuildConfigPath: 'deploy/cloud-build/verify-and-test.cloudbuild.yaml',
    suiteName,
    command: `npm run ${suiteName}`,
    startedAt: '2026-12-23T11:40:00.000Z',
    completedAt: '2026-12-23T11:45:00.000Z',
    exitCode: 0,
    testsPassed: 42,
    testsFailed: 0,
    testsSkipped: 0,
    logReference: `https://console.cloud.google.com/cloud-build/builds;region=europe-west1/cb-build-20261223-001?project=${CANONICAL_GCP_PROJECT_ID}`,
    issuer: 'CLOUD_BUILD',
    authenticatedIssuerId: 'cloud-build-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    validFrom: '2026-12-23T11:40:00.000Z',
    expiresAt: '2026-12-24T12:00:00.000Z',
    ...overrides
  };
  const envelope = buildRepositoryExecutionSigningEnvelope(base);
  const sig = crypto.sign(null, Buffer.from(envelope, 'utf8'), signingKey).toString('base64');
  return { ...base, signature: { algorithm: 'ed25519', keyId, value: sig } };
}

test('Workstream D (10 adversarial cases + positive): repository structural checks never masquerade as executed/live verified and require commit-bound signed execution evidence', () => {
  const registry = createTestRegistry();

  // Case 1 & Case 2: Test files and Cloud Build configs exist on disk WITHOUT execution evidence
  // -> classified as STRUCTURALLY_VALIDATED, repositoryExecutionStatus=UNVERIFIED, overallProductionVerdict=NOT_READY
  const defaultGate = evaluateProductionReadinessGate({ workspaceRoot: REPO_ROOT });
  assert.equal(defaultGate.repositoryReady, true);
  assert.equal(defaultGate.repositoryExecutionVerified, false);
  assert.equal(defaultGate.executionVerification.repositoryImplementationStatus, 'STRUCTURALLY_VALIDATED');
  assert.equal(defaultGate.executionVerification.repositoryExecutionStatus, 'UNVERIFIED');
  assert.equal(defaultGate.checks.find((c) => c.id === 'REPO-02')?.evidenceClassification, 'STRUCTURALLY_VALIDATED');
  assert.equal(defaultGate.checks.find((c) => c.id === 'REPO-05')?.evidenceClassification, 'STRUCTURALLY_VALIDATED');
  assert.equal(defaultGate.overallProductionVerdict, 'NOT_READY');

  // Case 3: Execution evidence for wrong commit SHA
  const wrongCommit = makeSignedExecutionEvidence('cloud-build-verify', {
    commitSha: 'ffffffffffffffffffffffffffffffffffffffff'
  });
  const c3 = verifyRepositoryExecutionEvidence({
    record: wrongCommit,
    expectedCommitSha: SAMPLE_COMMIT_SHA,
    expectedSuiteName: 'cloud-build-verify',
    issuerRegistry: registry,
    now: FIXED_NOW
  });
  assert.equal(c3.verified, false);
  assert.equal(c3.classification, 'FAILED');

  // Case 4: Execution evidence for wrong repository
  const wrongRepo = makeSignedExecutionEvidence('cloud-build-verify', {
    repository: 'someone-else/unrelated-repo'
  });
  const c4 = verifyRepositoryExecutionEvidence({
    record: wrongRepo,
    expectedCommitSha: SAMPLE_COMMIT_SHA,
    expectedSuiteName: 'cloud-build-verify',
    issuerRegistry: registry,
    now: FIXED_NOW
  });
  assert.equal(c4.verified, false);
  assert.equal(c4.classification, 'FAILED');

  // Case 5: Execution evidence with failed exit status
  const failedExit = makeSignedExecutionEvidence('unit-and-governance-tests', {
    exitCode: 1,
    testsFailed: 3
  });
  const c5 = verifyRepositoryExecutionEvidence({
    record: failedExit,
    expectedCommitSha: SAMPLE_COMMIT_SHA,
    expectedSuiteName: 'unit-and-governance-tests',
    issuerRegistry: registry,
    now: FIXED_NOW
  });
  assert.equal(c5.verified, false);
  assert.equal(c5.classification, 'FAILED');

  // Case 6: Stale / expired execution evidence
  const stale = makeSignedExecutionEvidence('typecheck-and-lint', {
    startedAt: '2026-12-01T00:00:00.000Z',
    completedAt: '2026-12-01T00:05:00.000Z',
    validFrom: '2026-12-01T00:00:00.000Z',
    expiresAt: '2026-12-02T00:00:00.000Z'
  });
  const c6 = verifyRepositoryExecutionEvidence({
    record: stale,
    expectedCommitSha: SAMPLE_COMMIT_SHA,
    expectedSuiteName: 'typecheck-and-lint',
    issuerRegistry: registry,
    now: FIXED_NOW
  });
  assert.equal(c6.verified, false);
  assert.equal(c6.classification, 'FAILED');

  // Case 7: Unsigned / unauthenticated execution evidence (rogue key)
  const unsigned = makeSignedExecutionEvidence(
    'shell-script-governance',
    {},
    TEST_KEYS.rogueAttacker.privateKey,
    'untrusted-key'
  );
  const c7 = verifyRepositoryExecutionEvidence({
    record: unsigned,
    expectedCommitSha: SAMPLE_COMMIT_SHA,
    expectedSuiteName: 'shell-script-governance',
    issuerRegistry: registry,
    now: FIXED_NOW
  });
  assert.equal(c7.verified, false);
  assert.equal(c7.classification, 'FAILED');

  // Case 8: Build exists without required test suite (only 1 of 5 suites provided)
  const partialSuites = evaluateProductionReadinessGate({
    workspaceRoot: REPO_ROOT,
    executionVerification: {
      evaluatedCommitSha: SAMPLE_COMMIT_SHA,
      issuerRegistry: registry,
      executionEvidenceBySuite: {
        'cloud-build-verify': makeSignedExecutionEvidence('cloud-build-verify')
      },
      now: FIXED_NOW
    }
  });
  assert.equal(partialSuites.repositoryExecutionVerified, false);
  assert.equal(partialSuites.executionVerification.verifiedSuites.length, 1);
  assert.equal(partialSuites.executionVerification.unverifiedOrFailedSuites.length, 4);

  // Case 9: Test suite ran without retrievable log/results reference
  const noLog = makeSignedExecutionEvidence('cicd-authority', { logReference: '' });
  const c9 = verifyRepositoryExecutionEvidence({
    record: noLog,
    expectedCommitSha: SAMPLE_COMMIT_SHA,
    expectedSuiteName: 'cicd-authority',
    issuerRegistry: registry,
    now: FIXED_NOW
  });
  assert.equal(c9.verified, false);
  assert.equal(c9.classification, 'FAILED');

  // Case 10: Caller attempts to promote a structural repository check (REPO-02) to LIVE_VERIFIED
  const promotedRepoAttempt = evaluateProductionReadinessGate({
    workspaceRoot: REPO_ROOT,
    liveEvidence: {
      'REPO-02': makeSignedReadinessEvidence({ gateId: 'REPO-02' })
    }
  });
  const repo02AfterAttempt = promotedRepoAttempt.checks.find((c) => c.id === 'REPO-02')!;
  assert.equal(repo02AfterAttempt.status, 'FAIL');
  assert.notEqual(repo02AfterAttempt.evidenceClassification, 'LIVE_VERIFIED');

  // Positive control: supplying signed commit-bound execution evidence for ALL 5 required suites
  // advances repositoryExecutionStatus -> EXECUTION_VERIFIED while overallProductionVerdict STILL stays NOT_READY
  const allSuitesMap: Record<string, RepositoryExecutionEvidence> = {};
  for (const suite of DEFAULT_REQUIRED_EXECUTION_SUITES) {
    allSuitesMap[suite] = makeSignedExecutionEvidence(suite);
  }
  const fullExecGate = evaluateProductionReadinessGate({
    workspaceRoot: REPO_ROOT,
    executionVerification: {
      evaluatedCommitSha: SAMPLE_COMMIT_SHA,
      issuerRegistry: registry,
      executionEvidenceBySuite: allSuitesMap,
      now: FIXED_NOW
    }
  });
  assert.equal(fullExecGate.repositoryExecutionVerified, true);
  assert.equal(fullExecGate.executionVerification.repositoryExecutionStatus, 'EXECUTION_VERIFIED');
  assert.equal(fullExecGate.checks.find((c) => c.id === 'REPO-02')?.evidenceClassification, 'EXECUTION_VERIFIED');
  assert.equal(fullExecGate.overallProductionVerdict, 'NOT_READY');
});
