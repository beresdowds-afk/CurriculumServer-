/**
 * Curriculum Server — Stage 4.1–4.3 Remediation, Governance Hardening & Adversarial Test Suite
 *
 * SCOPE: REPOSITORY_MOCKED_ACCEPTANCE (zero live GCP API calls, zero live mutations).
 * Covers Stage 4.1 (migration 001–090 registry closure), Stage 4.2 (access-failure-safe
 * discovery, provenance, adopt-before-create 7-action classifier, internal-ingress protection),
 * and Stage 4.3 (all 17 Part F6 adversarial/negative PIAM, Shell Governance & Cloud Build tests).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  CANONICAL_MIGRATION_REGISTRY,
  generateF0ToF15MigrationCoverageReport
} from '../cfipre/canonicalMigrationRegistry';
import { CsIimeAuthorizationGovernance } from '../csiime/authorizationGovernance';
import {
  CloudBuildSubmissionError,
  GoogleCloudBuildSubmissionAdapter
} from '../csiime/cloudBuildSubmissionAdapter';
import type { CloudBuildApiClient } from '../csiime/cloudBuildExecutionAdapter';
import { CsIimeDiscoveryService } from '../csiime/discoveryService';
import {
  CsIimeExecutionPlanner,
  CsIimePlanningError,
  evaluateAdoptBeforeCreatePlan
} from '../csiime/executionPlanner';
import {
  GcpInfrastructureExecutionError,
  GcpInfrastructureExecutionService
} from '../csiime/gcpInfrastructureExecutionService';
import { createDefaultGcpDomainAdapterRegistry } from '../csiime/gcpDomainAdapters';
import { GcpRestTransport } from '../csiime/gcpResourceAdapters';
import { InMemoryCsIimeLedgerStore, sha256Hex } from '../csiime/ledgerRepository';
import {
  AUTHORITATIVE_PIAM_POLICY_VERSION,
  CsIimePiamGovernanceAdapter,
  type PiamPrincipalContext
} from '../csiime/piamGovernanceBridge';
import { CsIimeProviderAdapterRegistry } from '../csiime/providerAdapters';
import {
  DryRunCloudBuildScriptDispatcher,
  ShellScriptGovernanceError,
  ShellScriptGovernanceService
} from '../csiime/shellScriptGovernanceService';
import type { PiamVerificationAdapter } from '../piamVerificationAdapter';

const REPO_ROOT = process.cwd();
const PROJECT_ID = 'curious-subject-477114-e4';
const REGION = 'europe-west1';
const REPO_SLUG = 'beresdowds-afk/CurriculumServer-';
const SAMPLE_COMMIT_SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const SAMPLE_CONTRACT_HASH = 'b'.repeat(64);

const OPERATOR_PRINCIPAL: PiamPrincipalContext = {
  userId: 'operator@curriculumserver.test',
  role: 'platform_admin',
  status: 'active',
  authenticated: true,
  mfaVerified: true,
  grantedPermissions: ['*'],
  tenantId: null
};

function createMockCloudBuildClient(options?: {
  approvalRequired?: boolean;
  filename?: string;
}): { client: CloudBuildApiClient; runCount: () => number } {
  let runs = 0;
  const client: CloudBuildApiClient = {
    async getTriggerProtection(req) {
      return {
        name: req.triggerName,
        triggerName: req.triggerName,
        triggerId: `trig_${req.triggerName}`,
        disabled: false,
        filename: options?.filename ?? 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
        approvalConfig: { approvalRequired: options?.approvalRequired ?? true }
      };
    },
    async runTrigger(req) {
      runs += 1;
      return {
        accepted: true,
        operationName: `projects/${req.projectId}/locations/${req.region}/operations/op_${runs}`,
        cloudBuildBuildId: `cb_mock_${runs}`,
        cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds/cb_mock_${runs}`,
        submittedAt: new Date().toISOString()
      };
    },
    async getBuild(req) {
      return {
        buildId: req.buildId,
        projectId: req.projectId,
        region: req.region,
        status: 'SUCCESS',
        logUrl: `https://console.cloud.google.com/cloud-build/builds/${req.buildId}`,
        serviceAccount: `curriculum-infra-provisioner@${PROJECT_ID}.iam.gserviceaccount.com`,
        startTime: new Date().toISOString(),
        finishTime: new Date().toISOString(),
        statusDetail: null
      };
    }
  };
  return { client, runCount: () => runs };
}

// =============================================================================
// 1. Stage 4.1 — Canonical Migration Registry 001–090 Closure
// =============================================================================
test('Stage 4.1: CANONICAL_MIGRATION_REGISTRY covers all disk migrations (001–N) with zero unregistered files', () => {
  const report = generateF0ToF15MigrationCoverageReport(REPO_ROOT);
  assert.ok(CANONICAL_MIGRATION_REGISTRY.length >= 119);
  assert.equal(report.totalDiskMigrations, CANONICAL_MIGRATION_REGISTRY.length);
  assert.equal(report.totalRegistryMigrations, CANONICAL_MIGRATION_REGISTRY.length);
  assert.equal(report.unregisteredDiskFiles.length, 0);
  assert.equal(report.missingRegistryFiles.length, 0);
  assert.equal(report.allValid, true);

  const entry90 = CANONICAL_MIGRATION_REGISTRY.find(m => m.version === 90);
  assert.ok(entry90);
  assert.equal(entry90.filename, '090_textbook_generator_production_readiness.sql');
  assert.equal(entry90.ownerDomain, 'central_textbooks');
  assert.equal(entry90.postgresql17Compatible, true);

  const entry93 = CANONICAL_MIGRATION_REGISTRY.find(m => m.version === 93);
  assert.ok(entry93);
  assert.equal(entry93.filename, '093_reconcile_051_052_tenant_and_session_constraints.sql');
  assert.equal(entry93.postgresql17Compatible, true);

  const entry94 = CANONICAL_MIGRATION_REGISTRY.find(m => m.version === 94);
  assert.ok(entry94);
  assert.equal(entry94.filename, '094_approval_bound_database_provider_hardening.sql');
  assert.equal(entry94.postgresql17Compatible, true);

  const entry95 = CANONICAL_MIGRATION_REGISTRY.find(m => m.version === 95);
  assert.ok(entry95);
  assert.equal(entry95.filename, '095_unified_school_provisioning_composition_lifecycle.sql');
  assert.equal(entry95.postgresql17Compatible, true);
});

// =============================================================================
// 2. Stage 4.2 — Discovery Access-Failure Protection, Provenance & Adopt-Before-Create
// =============================================================================
test('Stage 4.2: Permission-denied and failed discovery inspections are classified INSPECTION_DENIED/UNKNOWN (never MISSING) and BLOCKED by adopt-before-create', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const adapters = new CsIimeProviderAdapterRegistry();

  const mockAdapter: Parameters<CsIimeProviderAdapterRegistry['register']>[0] = {
    providerId: 'gcp',
    adapterVersion: '1.0.0-stage42-mock',
    supportedResourceTypes: ['cloud_run_service'],
    async discover(input) {
      if (input.resourceIdentifier === 'secret-locked-svc') {
        throw new Error('HTTP 403 PERMISSION_DENIED: missing run.services.get');
      }
      if (input.resourceIdentifier === 'unreachable-svc') {
        throw new Error('ECONNRESET: upstream discovery API unavailable');
      }
      if (input.resourceIdentifier === 'existing-unadopted-svc') {
        return [
          {
            provider: 'gcp',
            resourceType: 'cloud_run_service',
            resourceIdentifier: 'existing-unadopted-svc',
            projectId: input.projectId,
            region: input.region,
            tenantId: null,
            schoolId: null,
            ownershipVerified: false,
            parentResourceId: null,
            currentConfiguration: { ingress: 'internal' },
            desiredConfigHash: null,
            observedConfigHash: sha256Hex({ ingress: 'internal' }),
            lifecycleStatus: 'ACTIVE',
            verificationLevel: 'provider_observed',
            discoveredAt: new Date().toISOString(),
            lastVerifiedAt: new Date().toISOString(),
            evidenceSource: 'mock_gcp_discovery',
            evidenceRef: 'mock://cloudrun/existing-unadopted-svc'
          }
        ];
      }
      if (input.resourceIdentifier === 'healthy-svc') {
        return [
          {
            provider: 'gcp',
            resourceType: 'cloud_run_service',
            resourceIdentifier: 'healthy-svc',
            projectId: input.projectId,
            region: input.region,
            tenantId: null,
            schoolId: null,
            ownershipVerified: true,
            parentResourceId: null,
            currentConfiguration: { ingress: 'internal' },
            desiredConfigHash: sha256Hex({ ingress: 'internal' }),
            observedConfigHash: sha256Hex({ ingress: 'internal' }),
            lifecycleStatus: 'ACTIVE',
            verificationLevel: 'provider_observed',
            discoveredAt: new Date().toISOString(),
            lastVerifiedAt: new Date().toISOString(),
            evidenceSource: 'mock_gcp_discovery',
            evidenceRef: 'mock://cloudrun/healthy-svc'
          }
        ];
      }
      if (input.resourceIdentifier === 'drifted-svc') {
        return [
          {
            provider: 'gcp',
            resourceType: 'cloud_run_service',
            resourceIdentifier: 'drifted-svc',
            projectId: input.projectId,
            region: input.region,
            tenantId: null,
            schoolId: null,
            ownershipVerified: true,
            parentResourceId: null,
            currentConfiguration: { ingress: 'internal', maxScale: 2 },
            desiredConfigHash: sha256Hex({ ingress: 'internal', maxScale: 10 }),
            observedConfigHash: sha256Hex({ ingress: 'internal', maxScale: 2 }),
            lifecycleStatus: 'ACTIVE',
            verificationLevel: 'provider_observed',
            discoveredAt: new Date().toISOString(),
            lastVerifiedAt: new Date().toISOString(),
            evidenceSource: 'mock_gcp_discovery',
            evidenceRef: 'mock://cloudrun/drifted-svc'
          }
        ];
      }
      // genuinely absent target returns []
      return [];
    },
    async validate() {
      return { valid: true, errors: [] };
    },
    async plan() {
      throw new Error('Read-only discovery test must never invoke adapter plan.');
    },
    async execute() {
      throw new Error('Read-only discovery test must never execute mutations.');
    },
    async verify() {
      throw new Error('Read-only discovery test must never verify mutations.');
    },
    async reconcile() {
      throw new Error('Read-only discovery test must never reconcile mutations.');
    },
    async getOperationStatus() {
      throw new Error('Read-only discovery test must never poll live operations.');
    }
  };

  adapters.register(mockAdapter);
  const discovery = new CsIimeDiscoveryService(ledger, adapters);

  const disc = await discovery.discoverResources({
    projectId: PROJECT_ID,
    region: REGION,
    requestedBy: OPERATOR_PRINCIPAL.userId,
    targets: [
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'secret-locked-svc' },
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'unreachable-svc' },
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'existing-unadopted-svc' },
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'healthy-svc' },
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'drifted-svc' },
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'genuinely-missing-svc' }
    ]
  });

  assert.equal(disc.errors.length, 2);
  assert.equal(disc.errors[0].kind, 'INSPECTION_DENIED');
  assert.equal(disc.errors[1].kind, 'UNKNOWN');

  // Seed one orphaned resource to cover DELETE_EXISTING vs BLOCKED
  await ledger.upsertDiscoveredResource({
    provider: 'gcp',
    resourceType: 'storage_bucket',
    resourceIdentifier: 'orphaned-temp-bucket',
    projectId: PROJECT_ID,
    region: REGION,
    tenantId: null,
    schoolId: null,
    ownershipVerified: true,
    parentResourceId: null,
    currentConfiguration: { bucket: 'orphaned-temp-bucket' },
    desiredConfigHash: null,
    observedConfigHash: sha256Hex({ bucket: 'orphaned-temp-bucket' }),
    lifecycleStatus: 'ACTIVE',
    verificationLevel: 'provider_observed',
    discoveredAt: new Date().toISOString(),
    lastVerifiedAt: new Date().toISOString(),
    evidenceSource: 'mock_gcp_discovery',
    evidenceRef: 'mock://gcs/orphaned-temp-bucket'
  });

  const report = await discovery.reconcile({
    projectId: PROJECT_ID,
    tenantId: null,
    requestedBy: OPERATOR_PRINCIPAL.userId,
    desiredResources: [
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'secret-locked-svc', projectId: PROJECT_ID, region: REGION, tenantId: null, expectedConfiguration: { ingress: 'internal' } },
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'unreachable-svc', projectId: PROJECT_ID, region: REGION, tenantId: null, expectedConfiguration: { ingress: 'internal' } },
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'existing-unadopted-svc', projectId: PROJECT_ID, region: REGION, tenantId: null, expectedConfiguration: { ingress: 'internal' } },
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'healthy-svc', projectId: PROJECT_ID, region: REGION, tenantId: null, expectedConfiguration: { ingress: 'internal' } },
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'drifted-svc', projectId: PROJECT_ID, region: REGION, tenantId: null, expectedConfiguration: { ingress: 'internal', maxScale: 10 } },
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'genuinely-missing-svc', projectId: PROJECT_ID, region: REGION, tenantId: null, expectedConfiguration: { ingress: 'internal' } }
    ]
  });

  const byId = new Map(report.findings.map(f => [f.resourceIdentifier, f]));
  assert.equal(byId.get('secret-locked-svc')?.status, 'INSPECTION_DENIED');
  assert.equal(byId.get('secret-locked-svc')?.provenance?.confidence, 'UNVERIFIED');
  assert.equal(byId.get('unreachable-svc')?.status, 'UNKNOWN');
  assert.equal(byId.get('unreachable-svc')?.provenance?.confidence, 'UNVERIFIED');
  assert.equal(byId.get('existing-unadopted-svc')?.status, 'OWNERSHIP_UNCERTAIN');
  assert.equal(byId.get('healthy-svc')?.status, 'COMPLIANT');
  assert.equal(byId.get('drifted-svc')?.status, 'NON_COMPLIANT');
  assert.equal(byId.get('genuinely-missing-svc')?.status, 'MISSING');
  assert.equal(byId.get('genuinely-missing-svc')?.provenance?.confidence, 'HIGH');
  assert.equal(byId.get('orphaned-temp-bucket')?.status, 'ORPHANED');
  assert.equal(report.summary.inspectionDenied, 1);
  assert.equal(report.summary.unknown, 1);
  assert.equal(report.summary.missing, 1);

  // Adopt-before-create default decisions (no explicit replacement/deletion opt-in)
  const defaultActions = new Map(
    evaluateAdoptBeforeCreatePlan(report.findings).map(d => [d.resourceIdentifier, d])
  );
  assert.equal(defaultActions.get('secret-locked-svc')?.action, 'BLOCKED');
  assert.equal(defaultActions.get('unreachable-svc')?.action, 'BLOCKED');
  assert.equal(defaultActions.get('existing-unadopted-svc')?.action, 'ADOPT_EXISTING');
  assert.equal(defaultActions.get('healthy-svc')?.action, 'NO_ACTION');
  assert.equal(defaultActions.get('drifted-svc')?.action, 'RECONCILE_EXISTING');
  assert.equal(defaultActions.get('genuinely-missing-svc')?.action, 'CREATE_NEW');
  assert.equal(defaultActions.get('orphaned-temp-bucket')?.action, 'BLOCKED');

  // Explicit replacement / deletion opt-in requires PIAM + human approval
  const explicitActions = new Map(
    evaluateAdoptBeforeCreatePlan(report.findings, {
      allowExplicitReplacementIds: ['drifted-svc'],
      allowExplicitDeletionIds: ['orphaned-temp-bucket']
    }).map(d => [d.resourceIdentifier, d])
  );
  assert.equal(explicitActions.get('drifted-svc')?.action, 'REPLACE_EXISTING');
  assert.equal(explicitActions.get('drifted-svc')?.requiresPiam, true);
  assert.equal(explicitActions.get('drifted-svc')?.requiresHumanApproval, true);
  assert.equal(explicitActions.get('orphaned-temp-bucket')?.action, 'DELETE_EXISTING');
  assert.equal(explicitActions.get('orphaned-temp-bucket')?.requiresPiam, true);
  assert.equal(explicitActions.get('orphaned-temp-bucket')?.requiresHumanApproval, true);
});

// =============================================================================
// 3. Stage 4.2 / Part C5 — Internal Ingress Protection on unified-backend & curriculum-scme
// =============================================================================
test('Stage 4.2: Execution planner rejects public-ingress weakening on unified-backend and curriculum-scme', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger);
  const planner = new CsIimeExecutionPlanner(ledger, governance);

  for (const serviceName of ['unified-backend', 'curriculum-scme']) {
    await assert.rejects(
      () =>
        planner.createPlan({
          projectId: PROJECT_ID,
          environment: 'production',
          createdBy: OPERATOR_PRINCIPAL.userId,
          steps: [
            {
              stepKey: `weaken-${serviceName}`,
              provider: 'gcp',
              resourceType: 'cloud_run_service',
              resourceIdentifier: serviceName,
              operation: 'configure',
              dependsOn: [],
              expectedConfiguration: { ingress: 'all' },
              requiredPermissions: ['run.services.update'],
              requiresPiam: true,
              requiresHumanApproval: true,
              destructive: false,
              rollbackSupported: true,
              adapterOrScriptRef: 'gcp.cloudrun.service.configure',
              verificationProcedure: 'Inspect ingress annotation',
              recoveryStrategy: 'Restore ingress=internal'
            }
          ]
        }),
      (err: unknown) =>
        err instanceof CsIimePlanningError && err.code === 'FORBIDDEN_INTERNAL_INGRESS_WEAKENING'
    );
  }
});

// =============================================================================
// 4. Stage 4.3 — Adversarial & Negative Governance Tests (Part F6 — Shell + PIAM + Cloud Build)
// =============================================================================
test('Stage 4.3: Shell Script Governance rejects missing, expired, revoked, wrong-scope, self-approved, AI-approved, hash-mismatched, path-substituted, and replayed approvals with zero dispatches', async () => {
  let fakeNow = Date.parse('2026-12-22T10:00:00Z');
  const ledger = new InMemoryCsIimeLedgerStore();
  const dispatcher = new DryRunCloudBuildScriptDispatcher();
  const shellGov = new ShellScriptGovernanceService({
    workspaceRoot: REPO_ROOT,
    ledger,
    dispatcher,
    now: () => fakeNow
  });

  const inspection = shellGov.inspectInventory();
  assert.equal(inspection.totalScripts, 24);
  assert.equal(inspection.classifiedScripts, 24);
  assert.equal(inspection.unclassifiedScripts.length, 0);
  assert.equal(inspection.driftedScripts.length, 0);

  const migrateRec = inspection.records.find(r => r.path === 'scripts/run-migrations.sh');
  assert.ok(migrateRec);

  const baseReq = {
    scriptPath: 'scripts/run-migrations.sh',
    operation: 'migrate' as const,
    targetEnvironment: 'production' as const,
    executionIdentity: 'curriculum-migration-worker',
    requestedBy: 'operator@curriculumserver.test',
    targetProjectId: PROJECT_ID,
    targetResourceScope: 'db:supabase-shared-prod',
    databaseProvider: 'supabase_postgres' as const,
    usesSeparateMigrationCredentials: true,
    adoptBeforeCreateVerified: true,
    commitSha: SAMPLE_COMMIT_SHA
  };

  // (a) Missing approval -> denied & submission blocked
  const missingRes = await shellGov.evaluateExecutionEligibility(baseReq);
  assert.equal(missingRes.decision.eligible, false);
  await assert.rejects(
    () => shellGov.submitControlledCloudBuildExecution(baseReq),
    (err: unknown) => err instanceof ShellScriptGovernanceError
  );

  // (b) Script path substitution / traversal / wildcard batch -> denied
  for (const badPath of ['../../etc/passwd.sh', 'scripts/*.sh', 'scripts/run-migrations.sh;id']) {
    const badRes = await shellGov.evaluateExecutionEligibility({ ...baseReq, scriptPath: badPath });
    assert.equal(badRes.decision.eligible, false);
  }

  // (c) Self-approval (approvedBy === requestedBy) -> rejected
  shellGov.registerReviewedApproval({
    approvalRef: 'PIAM-SELF-APPROVE',
    scriptPath: 'scripts/run-migrations.sh',
    approvedSha256: migrateRec.sha256,
    approvedCommitSha: SAMPLE_COMMIT_SHA,
    approvedOperations: ['migrate'],
    allowedEnvironments: ['production'],
    allowedExecutionIdentity: 'curriculum-migration-worker',
    allowedDatabaseProvider: 'supabase_postgres',
    approvedTargetScope: 'db:supabase-shared-prod',
    approvedBy: 'operator@curriculumserver.test',
    expiresAt: '2026-12-22T12:00:00Z',
    piamApprovalId: 'piam-self-1',
    adoptBeforeCreateVerified: true
  });
  const selfRes = await shellGov.evaluateExecutionEligibility({ ...baseReq, approvalRef: 'PIAM-SELF-APPROVE' });
  assert.equal(selfRes.decision.eligible, false);
  assert.match(selfRes.decision.reasons.join(' '), /separation-of-duties/i);

  // (d) AI / automated approving principal -> rejected
  shellGov.registerReviewedApproval({
    approvalRef: 'PIAM-AI-APPROVE',
    scriptPath: 'scripts/run-migrations.sh',
    approvedSha256: migrateRec.sha256,
    approvedCommitSha: SAMPLE_COMMIT_SHA,
    approvedOperations: ['migrate'],
    allowedEnvironments: ['production'],
    allowedExecutionIdentity: 'curriculum-migration-worker',
    allowedDatabaseProvider: 'supabase_postgres',
    approvedTargetScope: 'db:supabase-shared-prod',
    approvedBy: 'gemini-assistant@curriculumserver.test',
    expiresAt: '2026-12-22T12:00:00Z',
    piamApprovalId: 'piam-ai-1',
    adoptBeforeCreateVerified: true
  });
  const aiRes = await shellGov.evaluateExecutionEligibility({ ...baseReq, approvalRef: 'PIAM-AI-APPROVE' });
  assert.equal(aiRes.decision.eligible, false);
  assert.match(aiRes.decision.reasons.join(' '), /unauthorized approving principal/i);

  // (e) Valid approval bound to scope -> scope mismatch rejected, wrong script rejected, wrong SA rejected
  shellGov.registerReviewedApproval({
    approvalRef: 'PIAM-VALID-SINGLE-USE',
    scriptPath: 'scripts/run-migrations.sh',
    approvedSha256: migrateRec.sha256,
    approvedCommitSha: SAMPLE_COMMIT_SHA,
    approvedOperations: ['migrate'],
    allowedEnvironments: ['production'],
    allowedExecutionIdentity: 'curriculum-migration-worker',
    allowedDatabaseProvider: 'supabase_postgres',
    approvedTargetScope: 'db:supabase-shared-prod',
    approvedBy: 'security-lead@curriculumserver.test',
    expiresAt: '2026-12-22T12:00:00Z',
    piamApprovalId: 'piam-valid-1',
    adoptBeforeCreateVerified: true
  });

  const scopeMismatch = await shellGov.evaluateExecutionEligibility({
    ...baseReq,
    targetResourceScope: 'db:other-tenant-prod',
    approvalRef: 'PIAM-VALID-SINGLE-USE'
  });
  assert.equal(scopeMismatch.decision.eligible, false);
  assert.match(scopeMismatch.decision.reasons.join(' '), /targetResourceScope/i);

  const wrongSa = await shellGov.evaluateExecutionEligibility({
    ...baseReq,
    executionIdentity: 'backend-runtime',
    approvalRef: 'PIAM-VALID-SINGLE-USE'
  });
  assert.equal(wrongSa.decision.eligible, false);

  // Zero dispatches so far across all adversarial checks
  assert.equal(dispatcher.submittedRequests.length, 0);

  // First valid mutating submission succeeds and consumes approval
  const firstRun = await shellGov.submitControlledCloudBuildExecution({
    ...baseReq,
    approvalRef: 'PIAM-VALID-SINGLE-USE'
  });
  assert.equal(firstRun.submission.accepted, true);
  assert.equal(dispatcher.submittedRequests.length, 1);

  // (f) Replay of consumed mutating approval -> rejected fail-closed!
  await assert.rejects(
    () =>
      shellGov.submitControlledCloudBuildExecution({
        ...baseReq,
        approvalRef: 'PIAM-VALID-SINGLE-USE'
      }),
    (err: unknown) =>
      err instanceof ShellScriptGovernanceError && /CONSUMED/i.test(err.message)
  );
  assert.equal(dispatcher.submittedRequests.length, 1);

  // (g) Revoked approval -> rejected
  shellGov.registerReviewedApproval({
    approvalRef: 'PIAM-TO-REVOKE',
    scriptPath: 'scripts/run-migrations.sh',
    approvedSha256: migrateRec.sha256,
    approvedCommitSha: SAMPLE_COMMIT_SHA,
    approvedOperations: ['migrate'],
    allowedEnvironments: ['production'],
    allowedExecutionIdentity: 'curriculum-migration-worker',
    allowedDatabaseProvider: 'supabase_postgres',
    approvedTargetScope: 'db:supabase-shared-prod',
    approvedBy: 'security-lead@curriculumserver.test',
    expiresAt: '2026-12-22T12:00:00Z',
    piamApprovalId: 'piam-revoke-1',
    adoptBeforeCreateVerified: true
  });
  shellGov.revokeReviewedApproval('PIAM-TO-REVOKE');
  const revokedRes = await shellGov.evaluateExecutionEligibility({ ...baseReq, approvalRef: 'PIAM-TO-REVOKE' });
  assert.equal(revokedRes.decision.eligible, false);
  assert.match(revokedRes.decision.reasons.join(' '), /REVOKED/i);

  // (h) Expired approval -> rejected
  shellGov.registerReviewedApproval({
    approvalRef: 'PIAM-TO-EXPIRE',
    scriptPath: 'scripts/run-migrations.sh',
    approvedSha256: migrateRec.sha256,
    approvedCommitSha: SAMPLE_COMMIT_SHA,
    approvedOperations: ['migrate'],
    allowedEnvironments: ['production'],
    allowedExecutionIdentity: 'curriculum-migration-worker',
    allowedDatabaseProvider: 'supabase_postgres',
    approvedTargetScope: 'db:supabase-shared-prod',
    approvedBy: 'security-lead@curriculumserver.test',
    expiresAt: '2026-12-22T10:30:00Z',
    piamApprovalId: 'piam-expire-1',
    adoptBeforeCreateVerified: true
  });
  fakeNow = Date.parse('2026-12-22T11:00:00Z');
  const expiredRes = await shellGov.evaluateExecutionEligibility({ ...baseReq, approvalRef: 'PIAM-TO-EXPIRE' });
  assert.equal(expiredRes.decision.eligible, false);
  assert.match(expiredRes.decision.reasons.join(' '), /expired/i);

  // (i) Hash mismatch -> rejected
  fakeNow = Date.parse('2026-12-22T10:05:00Z');
  shellGov.registerReviewedApproval({
    approvalRef: 'PIAM-BAD-HASH',
    scriptPath: 'scripts/run-migrations.sh',
    approvedSha256: 'f'.repeat(64),
    approvedCommitSha: SAMPLE_COMMIT_SHA,
    approvedOperations: ['migrate'],
    allowedEnvironments: ['production'],
    allowedExecutionIdentity: 'curriculum-migration-worker',
    allowedDatabaseProvider: 'supabase_postgres',
    approvedTargetScope: 'db:supabase-shared-prod',
    approvedBy: 'security-lead@curriculumserver.test',
    expiresAt: '2026-12-22T12:00:00Z',
    piamApprovalId: 'piam-hash-1',
    adoptBeforeCreateVerified: true
  });
  const hashRes = await shellGov.evaluateExecutionEligibility({ ...baseReq, approvalRef: 'PIAM-BAD-HASH' });
  assert.equal(hashRes.decision.eligible, false);
  assert.match(hashRes.decision.reasons.join(' '), /does not match live script SHA-256/i);
});

// =============================================================================
// 5. Stage 4.3 — Cloud Build Substitution Allowlist, Plan Modification, Project/SA/Mode/Duplicate Guards
// =============================================================================
test('Stage 4.3: Cloud Build submission blocks unexpected substitutions, protected overrides, wrong project, forbidden SA, simulation/unapproved live execution, modified plan, and duplicate execution requests', async () => {
  const { client, runCount } = createMockCloudBuildClient();
  const adapter = new GoogleCloudBuildSubmissionAdapter({
    apiClient: client,
    allowedProjects: [PROJECT_ID]
  });

  const validInput = {
    executionId: 'exec_stage43_001',
    operatingMode: 'LIVE_EXECUTION' as const,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    triggerName: 'shell-script-controlled-execution',
    buildConfigPath: 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
    buildServiceAccount: 'curriculum-infra-provisioner',
    repository: REPO_SLUG,
    commitSha: SAMPLE_COMMIT_SHA,
    scriptPath: 'scripts/run-migrations.sh',
    scriptSha256: 'a'.repeat(64),
    expectedScriptSha256: 'a'.repeat(64),
    csiimeDecisionId: 'csiime_dec_1',
    piamAuthorizationId: 'piam_auth_1',
    piamAuthorizationExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    approvalRequired: true,
    approvalRef: 'PIAM-LIVE-APPROVAL-001',
    executionContractHash: SAMPLE_CONTRACT_HASH,
    targetEnvironment: 'production' as const,
    targetResourceScope: 'db:supabase-shared-prod',
    operation: 'migrate',
    requestedBy: OPERATOR_PRINCIPAL.userId
  };

  // (a) Unexpected Cloud Build substitution key rejected fail-closed
  await assert.rejects(
    () =>
      adapter.submitGovernedBuild({
        ...validInput,
        substitutions: { _EXECUTE_DEPLOY: 'true', _ARBITRARY_INJECTED: '1' }
      }),
    (err: unknown) =>
      err instanceof CloudBuildSubmissionError && err.code === 'UNEXPECTED_BUILD_SUBSTITUTION'
  );

  // (b) Shell metacharacter injection in allowed substitution value rejected fail-closed
  await assert.rejects(
    () =>
      adapter.submitGovernedBuild({
        ...validInput,
        substitutions: { _CAPABILITY_ID: 'gcp.storage;rm -rf /' }
      }),
    (err: unknown) =>
      err instanceof CloudBuildSubmissionError && err.code === 'UNEXPECTED_BUILD_SUBSTITUTION'
  );

  // (c) Protected substitution override mismatch rejected fail-closed
  await assert.rejects(
    () =>
      adapter.submitGovernedBuild({
        ...validInput,
        operatingMode: 'VALIDATION',
        operation: 'verify',
        approvalRequired: false,
        substitutions: { _EXECUTE_LIVE: 'true' }
      }),
    (err: unknown) =>
      err instanceof CloudBuildSubmissionError && err.code === 'UNEXPECTED_BUILD_SUBSTITUTION'
  );

  // (d) Changed target project rejected
  await assert.rejects(
    () => adapter.submitGovernedBuild({ ...validInput, targetProjectId: 'unauthorized-gcp-project' }),
    (err: unknown) =>
      err instanceof CloudBuildSubmissionError && err.code === 'INVALID_TARGET_PROJECT'
  );

  // (e) Unauthorized / forbidden build service account rejected
  for (const badSa of ['backend-runtime', 'vertex-express', '797788066041@cloudbuild.gserviceaccount.com']) {
    await assert.rejects(
      () => adapter.submitGovernedBuild({ ...validInput, buildServiceAccount: badSa }),
      (err: unknown) =>
        err instanceof CloudBuildSubmissionError && err.code === 'INVALID_BUILD_SERVICE_ACCOUNT'
    );
  }

  // (f) Attempted execution without explicit live authorization (SIMULATION mode & VALIDATION mutating op)
  await assert.rejects(
    () => adapter.submitGovernedBuild({ ...validInput, operatingMode: 'SIMULATION' }),
    (err: unknown) =>
      err instanceof CloudBuildSubmissionError && err.code === 'SIMULATION_MODE_SUBMISSION_BLOCKED'
  );
  await assert.rejects(
    () => adapter.submitGovernedBuild({ ...validInput, operatingMode: 'VALIDATION', operation: 'apply' }),
    (err: unknown) =>
      err instanceof CloudBuildSubmissionError && err.code === 'UNSUPPORTED_OPERATION'
  );

  // Zero Cloud Build runs triggered by any invalid request
  assert.equal(runCount(), 0);

  // (g) Modified execution plan invalidates PIAM approval (`PLAN_MODIFIED`)
  const mockPiam: PiamVerificationAdapter = {
    async verifyAndConsume(req) {
      return {
        status: 'verified',
        approvalId: req.approvalId,
        contractHash: req.contractHash,
        approverIdentity: 'security-lead@curriculumserver.test',
        approvedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        evidenceReference: 'piam-ev-1',
        evidenceHash: 'c'.repeat(64)
      };
    }
  };
  const piamBridge = new CsIimePiamGovernanceAdapter({ piamAdapter: mockPiam });
  const planMod = await piamBridge.evaluateAuthorization({
    executionId: 'exec_plan_mod',
    principal: OPERATOR_PRINCIPAL,
    serviceIdentity: 'curriculum-infra-provisioner',
    action: 'production_deployment_mutation',
    requiredPermissions: ['storage.buckets.create'],
    targetProjectId: PROJECT_ID,
    targetResource: 'gs://curriculum-stage4-acceptance-verify-797788066041',
    targetEnvironment: 'production',
    tenantId: null,
    region: REGION,
    planHash: '1'.repeat(64),
    approvalBoundPlanHash: '2'.repeat(64),
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
    piamApprovalId: 'piam-plan-1',
    approvalExpiresAt: new Date(Date.now() + 300_000).toISOString()
  });
  assert.equal(planMod.authorized, false);
  assert.equal(planMod.status, 'PLAN_MODIFIED');

  // (h) Duplicate execution request (`DUPLICATE_EXECUTION_REQUEST`) blocked fail-closed
  const ledger = new InMemoryCsIimeLedgerStore();
  const noopTransport = new GcpRestTransport({
    tokenProvider: async () => 'mock-gcp-token',
    fetchImpl: async () =>
      new Response(JSON.stringify({ name: 'curriculum-stage4-acceptance-verify-797788066041' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
  });
  const domainRegistry = createDefaultGcpDomainAdapterRegistry({
    transport: noopTransport,
    cloudBuildSubmissionAdapter: adapter
  });
  const shellGovernance = new ShellScriptGovernanceService({ workspaceRoot: REPO_ROOT, ledger });
  const execService = new GcpInfrastructureExecutionService({
    ledger,
    piamAdapter: piamBridge,
    cloudBuildAdapter: adapter,
    domainAdapters: domainRegistry,
    shellGovernance
  });

  const dupPlan = {
    summary: 'Create disposable Stage 4.3 duplicate-guard bucket',
    capabilityId: 'gcp.storage.bucket.manage',
    operation: 'create' as const,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: 'curriculum-stage4-acceptance-verify-797788066041',
    targetEnvironment: 'staging' as const,
    parameters: { bucketName: 'curriculum-stage4-acceptance-verify-797788066041', location: REGION },
    recoveryStrategy: 'Delete empty disposable test bucket via PIAM-approved rollback'
  };
  const dupPayload = {
    idempotencyKey: 'stage43-dup-key-001',
    capabilityId: 'gcp.storage.bucket.manage',
    operation: 'create' as const,
    principal: OPERATOR_PRINCIPAL,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: 'curriculum-stage4-acceptance-verify-797788066041',
    targetEnvironment: 'staging' as const,
    executionIdentity: 'curriculum-infra-provisioner',
    plan: dupPlan,
    approvalBoundPlanHash: sha256Hex(dupPlan),
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
    piamApprovalId: 'piam-dup-001',
    approverIdentity: 'security-lead@curriculumserver.test',
    approvalExpiresAt: new Date(Date.now() + 300_000).toISOString(),
    identityGrantedIamPermissions: ['storage.buckets.create', 'storage.buckets.update', 'storage.buckets.get'],
    recoveryStrategy: dupPlan.recoveryStrategy,
    operatingMode: 'SIMULATION' as const
  };

  await execService.submitOperation(dupPayload);
  await assert.rejects(
    () => execService.submitOperation(dupPayload),
    (err: unknown) =>
      err instanceof GcpInfrastructureExecutionError && err.code === 'DUPLICATE_EXECUTION_REQUEST'
  );
  // Confirm workspace path constant sanity without mutating disk
  assert.ok(path.isAbsolute(REPO_ROOT));
});
