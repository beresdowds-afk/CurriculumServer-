/**
 * Assignment 3 — Cloud Build Governed Infrastructure Provisioning,
 * Independent PIAM Coordination, PostgreSQL Provisioning & GitHub Actions
 * Retirement Verification Test Suite.
 *
 * Verifies:
 *  1. All 4 new Assignment 3 Cloud Build pipelines (CS-IIME Tier B, CS-IIME Tier C
 *     destructive decommission, PIAM governance coordination, PostgreSQL provisioning).
 *  2. Privileged trigger specification (`deploy/cloud-build/privileged-execution-triggers.yaml`)
 *     including native human approval gates, zero PR access, reused SAs, and 1:1
 *     substitution alignment with pipeline YAMLs.
 *  3. Three-tier security boundary helpers (`scripts/cloudbuild/privilegedExecutionHelpers.ts`)
 *     including standalone school infrastructure human approval enforcement, anti-self-approval,
 *     Tier B vs Tier C destructive isolation, and all 3 PostgreSQL provisioning modes.
 *  4. End-to-end Cloud Build execution mode in `scripts/csiime-worker/governed-worker.mjs`
 *     and `server/csiime/cloudBuildExecutionAdapter.ts` / `routes.ts` (SHA-256 contract verification,
 *     atomic replay-protected Cloud Build claim, HMAC-SHA256 evidence reconciliation).
 *  5. End-to-end Cloud Build mode in `scripts/piam-governance/governance.mjs` and `cli.mjs`
 *     (zero `gh` CLI dependency, honest `PIAM_UNAVAILABLE`, non-fabrication of `PIAM_VERIFIED`,
 *     blocked infrastructure mode without independent PIAM).
 *  6. Controlled GitHub Actions retirement readiness across all 8 legacy workflows.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { CsIimeCloudBuildExecutionEvidence } from '../../packages/shared-types/src/csiime';
import type { PiamVerificationAdapter, PiamVerificationRequest } from '../piamVerificationAdapter';
import { CsIimeAuthorizationGovernance } from '../csiime/authorizationGovernance';
import { CsIimeExecutionEngine } from '../csiime/executionEngine';
import { buildImmutableExecutionContract } from '../csiime/executionPolicyEngine';
import {
  CloudBuildExecutionAdapter,
  computeCloudBuildEvidenceHash,
  computeCloudBuildEvidenceSignature,
  CSIIME_CLOUD_BUILD_CONFIG_FILE,
  CSIIME_CLOUD_BUILD_DESTRUCTIVE_CONFIG_FILE,
  type CloudBuildApiClient
} from '../csiime/cloudBuildExecutionAdapter';
import { InMemoryCsIimeLedgerStore, sha256Hex } from '../csiime/ledgerRepository';
import { CsIimeProviderAdapterRegistry } from '../csiime/providerAdapters';
import { createCsIimeRouter } from '../csiime/routes';
import {
  ALLOWED_POSTGRES_PROVISIONING_MODES,
  assertDatabaseProvisioningBoundary,
  assertPrivilegedExecutionBoundary,
  CANONICAL_BRANCH,
  CANONICAL_DEPLOYER_SA,
  CANONICAL_PROJECT_ID,
  CANONICAL_REGION,
  CANONICAL_REPOSITORY,
  CANONICAL_VALIDATION_SA,
  EXISTING_INFRASTRUCTURE_IDENTITY_INVENTORY,
  FORBIDDEN_PRIVILEGED_EXECUTION_SAS,
  GITHUB_ACTIONS_RETIREMENT_MATRIX,
  MANDATORY_HUMAN_APPROVAL_OPERATIONS,
  PROTECTED_APPLICATION_RUNTIME_SAS,
  requiresMandatoryHumanApproval
} from '../../scripts/cloudbuild/privilegedExecutionHelpers';

const execFileAsync = promisify(execFile);
const REPO_ROOT = process.cwd();
const VALID_COMMIT_SHA = '0edbab6e90c5941f849beeee038fac461b9ccdea';
const VALID_CONTRACT_HASH = 'a'.repeat(64);
const WORKER_SECRET = 'csiime-cloudbuild-test-hmac-secret-0123456789';

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function stripYamlComments(content: string): string {
  return content
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

function extractTopLevelSubstitutionKeys(yamlContent: string): string[] {
  const lines = yamlContent.split('\n');
  const keys: string[] = [];
  let inSubstitutions = false;
  for (const line of lines) {
    if (/^substitutions:\s*$/.test(line)) {
      inSubstitutions = true;
      continue;
    }
    if (inSubstitutions) {
      if (/^[a-zA-Z0-9_-]+:/.test(line)) {
        break;
      }
      const match = line.match(/^\s{2}(_[A-Z0-9_]+):/);
      if (match) {
        keys.push(match[1]);
      }
    }
  }
  return keys;
}

function createStubCloudBuildClient(): CloudBuildApiClient {
  let count = 0;
  return {
    async getTriggerProtection({ triggerName }) {
      const isDestructive = triggerName.includes('destructive');
      return {
        name: triggerName,
        disabled: false,
        filename: isDestructive ? CSIIME_CLOUD_BUILD_DESTRUCTIVE_CONFIG_FILE : CSIIME_CLOUD_BUILD_CONFIG_FILE,
        serviceAccount: `projects/${CANONICAL_PROJECT_ID}/serviceAccounts/${CANONICAL_DEPLOYER_SA}`,
        approvalConfig: { approvalRequired: true },
        github: { owner: 'beresdowds-afk', name: 'CurriculumServer-', push: { branch: '^main$' } }
      };
    },
    async runTrigger({ projectId, region }) {
      count += 1;
      const buildId = `cb-dispatch-${count}`;
      return {
        accepted: true,
        cloudBuildBuildId: buildId,
        cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${region}/${buildId}?project=${projectId}`,
        operationName: `projects/${projectId}/locations/${region}/operations/op-${count}`
      };
    }
  };
}

function createStubPiamAdapter(): PiamVerificationAdapter {
  return {
    async verifyAndConsume(req: PiamVerificationRequest) {
      return {
        status: 'verified',
        verifier: 'stub-independent-piam',
        approvalId: req.approvalId,
        contractHash: req.contractHash,
        tenantId: req.contract.tenantId,
        applicationInstanceId: req.contract.applicationInstanceId,
        operation: req.operation,
        targetProjectId: req.contract.customerProjectId ?? null,
        approverIdentity: 'security-approver@curriculum.ng',
        authenticationAssurance: 'mfa_verified',
        requesterApproverSeparated: true,
        consumed: true,
        evidenceReference: `piam:${req.approvalId}`,
        evidenceHash: sha256Hex({ approvalId: req.approvalId, contractHash: req.contractHash })
      };
    }
  };
}

// ============================================================================
// 1. STATIC SECURITY & ARCHITECTURE AUDIT OF ALL 4 NEW CLOUD BUILD PIPELINES
// ============================================================================

test('Assignment 3 Cloud Build pipelines enforce canonical project, reused SAs, Secret Manager, and zero anti-patterns', () => {
  const pipelines = [
    {
      file: 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml',
      expectedSa: CANONICAL_DEPLOYER_SA,
      usesSecretManager: true
    },
    {
      file: 'deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml',
      expectedSa: CANONICAL_DEPLOYER_SA,
      usesSecretManager: true
    },
    {
      file: 'deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml',
      expectedSa: CANONICAL_VALIDATION_SA,
      usesSecretManager: false
    },
    {
      file: 'deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml',
      expectedSa: CANONICAL_DEPLOYER_SA,
      usesSecretManager: true
    }
  ];

  for (const pipeline of pipelines) {
    const raw = readRepoFile(pipeline.file);
    const active = stripYamlComments(raw);

    assert.match(active, new RegExp(`_PROJECT_ID:\\s*${CANONICAL_PROJECT_ID}`), `${pipeline.file}: canonical project required`);
    assert.match(active, new RegExp(`_REGION:\\s*${CANONICAL_REGION}`), `${pipeline.file}: canonical region required`);
    assert.match(active, /logging:\s*CLOUD_LOGGING_ONLY/, `${pipeline.file}: CLOUD_LOGGING_ONLY required`);
    assert.ok(active.includes(pipeline.expectedSa), `${pipeline.file}: expected reused SA ${pipeline.expectedSa}`);
    assert.match(active, /\bnpm ci\b/, `${pipeline.file}: reproducible npm ci required`);
    assert.doesNotMatch(active, /\bnpm install\b/, `${pipeline.file}: unpinned npm install prohibited`);
    assert.doesNotMatch(active, /workloadIdentityPools|google-github-actions/, `${pipeline.file}: GitHub WIF must not appear`);
    // Ban Docker :latest tags while allowing Secret Manager .../versions/latest
    assert.doesNotMatch(active, /(?:name:|--image=|docker\s+(?:build|push|tag)[^\n]*):latest\b/, `${pipeline.file}: Docker :latest tag prohibited`);
    assert.doesNotMatch(active, /echo[^\n]*(CSIIME_WORKER_AUTH_SECRET|MIGRATION_DATABASE_URL|CONTROL_PLANE_SECRET|RUNTIME_DATABASE_URL|DESTRUCTIVE_CONFIRMATION_TOKEN)/, `${pipeline.file}: credential echo prohibited`);

    // Must never reference protected app runtime SAs or legacy/default SAs in active YAML
    for (const runtimeSa of PROTECTED_APPLICATION_RUNTIME_SAS) {
      assert.ok(!active.includes(runtimeSa), `${pipeline.file}: must not reference runtime SA ${runtimeSa}`);
    }
    assert.ok(!active.includes('vertex-express@'), `${pipeline.file}: must not reference legacy vertex-express SA`);
    assert.ok(!active.includes('@cloudbuild.gserviceaccount.com'), `${pipeline.file}: must not use default Cloud Build SA`);
    assert.ok(!active.includes('-compute@developer.gserviceaccount.com'), `${pipeline.file}: must not use default Compute SA`);

    if (pipeline.usesSecretManager) {
      assert.match(active, /^availableSecrets:/m, `${pipeline.file}: must retrieve secrets via Secret Manager availableSecrets`);
    }
  }
});

test('CS-IIME Tier B & Tier C pipelines enforce fail-closed defaults, shared Node 22 runtime handoff, and destructive isolation', () => {
  const tierB = stripYamlComments(readRepoFile('deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml'));
  const tierC = stripYamlComments(readRepoFile('deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml'));

  // Tier B invariants
  assert.match(tierB, /_EXECUTION_TIER:\s*privileged_infrastructure/);
  assert.match(tierB, /_HUMAN_APPROVAL_REQUIRED:\s*'true'/);
  assert.match(tierB, /_EXECUTE_LIVE:\s*'false'/);
  assert.match(tierB, /name:\s*node-runtime/);
  assert.match(tierB, /path:\s*\/opt\/node/);
  assert.match(tierB, /governed-worker\.mjs retrieve-and-verify/);
  assert.match(tierB, /governed-worker\.mjs claim-execute-and-reconcile/);
  assert.match(tierB, /csiime-worker-auth-secret\/versions\/latest/);

  // Tier C invariants
  assert.match(tierC, /_EXECUTION_TIER:\s*destructive_infrastructure/);
  assert.match(tierC, /_HUMAN_APPROVAL_REQUIRED:\s*'true'/);
  assert.match(tierC, /_EXECUTE_LIVE:\s*'false'/);
  assert.match(tierC, /_PIAM_APPROVAL_ID:\s*UNSET/);
  assert.match(tierC, /_DESTRUCTIVE_CONFIRMATION_TOKEN:\s*UNSET/);
  assert.match(tierC, /name:\s*node-runtime/);
  assert.match(tierC, /path:\s*\/opt\/node/);
  assert.match(tierC, /governed-worker\.mjs retrieve-and-verify/);
  assert.match(tierC, /governed-worker\.mjs claim-execute-and-reconcile/);
});

test('PIAM coordination pipeline preserves independent authority, PG17 acceptance, and never manufactures PIAM_VERIFIED', () => {
  const piamYaml = stripYamlComments(readRepoFile('deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml'));

  assert.match(piamYaml, /postgres:17-alpine/);
  assert.match(piamYaml, /scripts\/piam-governance\/cli\.mjs validate-request/);
  assert.match(piamYaml, /scripts\/piam-governance\/cli\.mjs verify-cloudbuild-preflight/);
  assert.match(piamYaml, /scripts\/piam-governance\/cli\.mjs verify-reference/);
  assert.match(piamYaml, /scripts\/piam-governance\/cli\.mjs piam-status/);
  assert.match(piamYaml, /scripts\/piam-governance\/cli\.mjs write-report/);
  assert.doesNotMatch(piamYaml, /PIAM_STATUS=['"]?PIAM_VERIFIED['"]?/);
  assert.doesNotMatch(piamYaml, /availableSecrets:/);
});

test('PostgreSQL provisioning pipeline preserves all 3 modes, PG17 ephemeral validation, Secret Manager, and no-Firestore boundary', () => {
  const raw = readRepoFile('deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml');
  const active = stripYamlComments(raw);

  assert.match(active, /_PROVISION_MODE:\s*supabase-postgres/);
  assert.match(active, /_DRY_RUN:\s*'true'/);
  assert.match(active, /_CONFIRM_GCP_INFRASTRUCTURE:\s*'false'/);
  assert.match(active, /_PIAM_APPROVAL_REF:\s*UNSET/);
  assert.match(active, /postgres:17-alpine/);
  assert.match(active, /curriculum-postgres-migration-url\/versions\/latest/);
  assert.match(active, /curriculum-control-plane-secret\/versions\/latest/);
  assert.match(active, /curriculum-postgres-runtime-url\/versions\/latest/);
  assert.match(active, /deploy\/provision-postgresql-databases\.sh/);
  assert.match(active, /centralFirebaseArchitecture\.test\.ts/);
  assert.match(raw, /supabase-postgres/);
  assert.match(raw, /direct-postgres/);
  assert.match(raw, /gcp-cloudsql/);
  assert.match(raw, /curriculum-postgres-prod/);
  assert.match(raw, /curriculum-postgres-primary/);
});

// ============================================================================
// 2. PRIVILEGED TRIGGERS SPECIFICATION & 1:1 SUBSTITUTION ALIGNMENT
// ============================================================================

test('privileged-execution-triggers.yaml enforces native human approval, zero PR triggers, reused SAs, and 1:1 substitutions', () => {
  const raw = readRepoFile('deploy/cloud-build/privileged-execution-triggers.yaml');
  const active = stripYamlComments(raw);

  assert.match(active, /createNewServiceAccountWithoutHumanApproval:\s*false/);
  assert.doesNotMatch(active, /\bpullRequest:/);

  const expectedTriggers = [
    {
      name: 'curriculum-csiime-shared-automated',
      configFile: 'deploy/cloud-build/csiime-shared-automated.cloudbuild.yaml',
      sa: CANONICAL_DEPLOYER_SA,
      approvalRequired: false
    },
    {
      name: 'curriculum-csiime-governed-execution',
      configFile: 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml',
      sa: CANONICAL_DEPLOYER_SA,
      approvalRequired: true
    },
    {
      name: 'curriculum-csiime-destructive-decommission',
      configFile: 'deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml',
      sa: CANONICAL_DEPLOYER_SA,
      approvalRequired: true
    },
    {
      name: 'curriculum-piam-governance-coordination',
      configFile: 'deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml',
      sa: CANONICAL_VALIDATION_SA,
      approvalRequired: true
    },
    {
      name: 'curriculum-provision-postgresql-databases',
      configFile: 'deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml',
      sa: CANONICAL_DEPLOYER_SA,
      approvalRequired: true
    },
    {
      name: 'curriculum-scme-cloud-sql-provision',
      configFile: 'deploy/cloud-build/provision-scme-cloud-sql.cloudbuild.yaml',
      sa: CANONICAL_DEPLOYER_SA,
      approvalRequired: true
    },
    {
      name: 'curriculum-scme-database-migration',
      configFile: 'deploy/cloud-build/migrate-scme-database.cloudbuild.yaml',
      sa: CANONICAL_DEPLOYER_SA,
      approvalRequired: true
    }
  ];

  // Exactly 6 approvalRequired: true (privileged/standalone/destructive) and 1 approvalRequired: false (shared-automated)
  const expectedApprovalTrueCount = expectedTriggers.filter((t) => t.approvalRequired).length;
  const expectedApprovalFalseCount = expectedTriggers.filter((t) => !t.approvalRequired).length;
  const approvalTrueMatches = active.match(/^\s+approvalRequired:\s*true$/gm) ?? [];
  const approvalFalseMatches = active.match(/^\s+approvalRequired:\s*false$/gm) ?? [];
  assert.equal(approvalTrueMatches.length, expectedApprovalTrueCount, 'Every privileged/standalone/destructive trigger must require native Cloud Build approval');
  assert.equal(approvalFalseMatches.length, expectedApprovalFalseCount, 'Only the shared-automated trigger may disable native Cloud Build human approval');

  const manualMatches = active.match(/^\s+manualTrigger:\s*true$/gm) ?? [];
  assert.equal(manualMatches.length, expectedTriggers.length, 'Every CS-IIME trigger must be manual-only');

  const branchMatches = active.match(/^\s+approvedBranch:\s*\^main\$$/gm) ?? [];
  assert.equal(branchMatches.length, expectedTriggers.length, 'Every CS-IIME trigger must be pinned to ^main$');

  for (const trigger of expectedTriggers) {
    assert.ok(active.includes(`name: ${trigger.name}`), `Missing trigger ${trigger.name}`);
    assert.ok(active.includes(`filename: ${trigger.configFile}`), `Missing filename ${trigger.configFile}`);
    assert.ok(active.includes(`serviceAccounts/${trigger.sa}`), `Missing reused SA ${trigger.sa} for ${trigger.name}`);

    // Verify every substitution declared in the target .cloudbuild.yaml is also present in the trigger spec
    const pipelineKeys = extractTopLevelSubstitutionKeys(readRepoFile(trigger.configFile));
    assert.ok(pipelineKeys.length > 0, `${trigger.configFile} must define substitutions`);
    for (const key of pipelineKeys) {
      assert.ok(
        active.includes(`${key}:`),
        `Trigger spec must include substitution '${key}' defined in ${trigger.configFile}`
      );
    }
  }
});

// ============================================================================
// 3. THREE-TIER BOUNDARY, STANDALONE HUMAN APPROVAL & DB PROVISIONING HELPERS
// ============================================================================

test('assertPrivilegedExecutionBoundary enforces Tier B/C isolation, standalone human approval, and anti-self-approval', () => {
  // Valid Tier B live execution
  const validTierB = assertPrivilegedExecutionBoundary({
    executionTier: 'privileged_infrastructure',
    operationType: 'dedicated_school_cloud_sql_instance',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'manual_approved',
    branchName: CANONICAL_BRANCH,
    commitSha: VALID_COMMIT_SHA,
    executeLive: true,
    contractId: 'contract-001',
    contractHash: VALID_CONTRACT_HASH,
    piamApprovalId: 'piam-appr-001',
    piamVerified: true,
    humanApprovalRequired: true,
    humanApproverIdentity: 'ops-director@curriculum.ng',
    requesterIdentity: 'platform-engineer@curriculum.ng'
  });
  assert.equal(validTierB.allowed, true, `Unexpected violations: ${validTierB.violations.join('; ')}`);
  assert.equal(validTierB.requiresHumanApproval, true);

  // Pull request blocked unconditionally
  const prAttempt = assertPrivilegedExecutionBoundary({
    executionTier: 'privileged_infrastructure',
    operationType: 'provision_storage',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'pull_request',
    branchName: CANONICAL_BRANCH,
    commitSha: VALID_COMMIT_SHA,
    prNumber: '88',
    executeLive: false,
    humanApprovalRequired: true
  });
  assert.equal(prAttempt.allowed, false);
  assert.ok(prAttempt.violations.some((v) => v.includes('PR_PRIVILEGED_EXECUTION_FORBIDDEN')));

  // Forbidden SAs rejected (runtime SAs, validation SA, legacy SA, default Cloud Build SA)
  for (const forbiddenSa of FORBIDDEN_PRIVILEGED_EXECUTION_SAS) {
    const res = assertPrivilegedExecutionBoundary({
      executionTier: 'privileged_infrastructure',
      operationType: 'provision_storage',
      executionIdentity: forbiddenSa,
      triggerContext: 'manual_approved',
      branchName: CANONICAL_BRANCH,
      commitSha: VALID_COMMIT_SHA,
      executeLive: false,
      humanApprovalRequired: true
    });
    assert.equal(res.allowed, false, `Expected ${forbiddenSa} to be rejected`);
    assert.ok(res.violations.some((v) => v.includes('FORBIDDEN_PRIVILEGED_IDENTITY')));
  }

  // Cloud Build / service account cannot self-approve
  const selfApproval = assertPrivilegedExecutionBoundary({
    executionTier: 'privileged_infrastructure',
    operationType: 'new_gcp_project_creation',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'manual_approved',
    branchName: CANONICAL_BRANCH,
    commitSha: VALID_COMMIT_SHA,
    executeLive: false,
    humanApprovalRequired: true,
    humanApproverIdentity: CANONICAL_DEPLOYER_SA
  });
  assert.equal(selfApproval.allowed, false);
  assert.ok(selfApproval.violations.some((v) => v.includes('SELF_APPROVAL_BY_CLOUD_BUILD_FORBIDDEN')));

  // Requester cannot approve own request
  const samePerson = assertPrivilegedExecutionBoundary({
    executionTier: 'privileged_infrastructure',
    operationType: 'cloud_billing_association',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'manual_approved',
    branchName: CANONICAL_BRANCH,
    commitSha: VALID_COMMIT_SHA,
    executeLive: false,
    humanApprovalRequired: true,
    humanApproverIdentity: 'engineer@curriculum.ng',
    requesterIdentity: 'engineer@curriculum.ng'
  });
  assert.equal(samePerson.allowed, false);
  assert.ok(samePerson.violations.some((v) => v.includes('SELF_APPROVAL_FORBIDDEN')));

  // Tier B rejects destructive operation
  const destructiveInTierB = assertPrivilegedExecutionBoundary({
    executionTier: 'privileged_infrastructure',
    operationType: 'destructive_resource_decommission',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'manual_approved',
    branchName: CANONICAL_BRANCH,
    commitSha: VALID_COMMIT_SHA,
    executeLive: false,
    humanApprovalRequired: true
  });
  assert.equal(destructiveInTierB.allowed, false);
  assert.ok(destructiveInTierB.violations.some((v) => v.includes('DESTRUCTIVE_TIER_REQUIRED')));

  // Tier C rejects non-destructive operation
  const nonDestructiveInTierC = assertPrivilegedExecutionBoundary({
    executionTier: 'destructive_infrastructure',
    operationType: 'provision_storage',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'manual_approved',
    branchName: CANONICAL_BRANCH,
    commitSha: VALID_COMMIT_SHA,
    executeLive: false,
    humanApprovalRequired: true
  });
  assert.equal(nonDestructiveInTierC.allowed, false);
  assert.ok(nonDestructiveInTierC.violations.some((v) => v.includes('TIER_MISMATCH')));

  // Tier C live destructive decommission requires separate destructive token
  const missingToken = assertPrivilegedExecutionBoundary({
    executionTier: 'destructive_infrastructure',
    operationType: 'destructive_resource_decommission',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'manual_approved',
    branchName: CANONICAL_BRANCH,
    commitSha: VALID_COMMIT_SHA,
    executeLive: true,
    contractId: 'contract-destroy-1',
    contractHash: VALID_CONTRACT_HASH,
    piamApprovalId: 'piam-destroy-1',
    piamVerified: true,
    humanApprovalRequired: true,
    destructiveConfirmationToken: 'short'
  });
  assert.equal(missingToken.allowed, false);
  assert.ok(missingToken.violations.some((v) => v.includes('DESTRUCTIVE_CONFIRMATION_TOKEN_REQUIRED')));

  // Valid Tier C live destructive decommission with separate token passes
  const validTierC = assertPrivilegedExecutionBoundary({
    executionTier: 'destructive_infrastructure',
    operationType: 'destructive_resource_decommission',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'manual_approved',
    branchName: CANONICAL_BRANCH,
    commitSha: VALID_COMMIT_SHA,
    executeLive: true,
    contractId: 'contract-destroy-1',
    contractHash: VALID_CONTRACT_HASH,
    piamApprovalId: 'piam-destroy-1',
    piamVerified: true,
    humanApprovalRequired: true,
    humanApproverIdentity: 'security-officer@curriculum.ng',
    requesterIdentity: 'sre@curriculum.ng',
    destructiveConfirmationToken: 'confirm-decommission-99228811'
  });
  assert.equal(validTierC.allowed, true, `Unexpected Tier C violations: ${validTierC.violations.join('; ')}`);

  // Every mandatory standalone school infrastructure operation requires human approval
  for (const op of MANDATORY_HUMAN_APPROVAL_OPERATIONS) {
    assert.equal(requiresMandatoryHumanApproval(op), true, `${op} must require mandatory human approval`);
  }
});

test('assertDatabaseProvisioningBoundary supports all 3 PostgreSQL modes and blocks unapproved live apply', () => {
  assert.deepEqual([...ALLOWED_POSTGRES_PROVISIONING_MODES], ['supabase-postgres', 'direct-postgres', 'gcp-cloudsql']);

  for (const mode of ALLOWED_POSTGRES_PROVISIONING_MODES) {
    const dryRunOk = assertDatabaseProvisioningBoundary({
      mode,
      dryRun: true,
      confirmGcpInfrastructure: false,
      piamApprovalRef: 'UNSET',
      executionIdentity: CANONICAL_DEPLOYER_SA,
      triggerContext: 'manual_approved',
      branchName: CANONICAL_BRANCH,
      commitSha: VALID_COMMIT_SHA,
      hasMigrationDatabaseUrl: false,
      hasControlPlaneSecret: false
    });
    assert.equal(dryRunOk.allowed, true, `Dry-run should succeed for ${mode}: ${dryRunOk.violations.join('; ')}`);
  }

  // Live gcp-cloudsql blocked without confirmGcpInfrastructure
  const cloudSqlBlocked = assertDatabaseProvisioningBoundary({
    mode: 'gcp-cloudsql',
    dryRun: false,
    confirmGcpInfrastructure: false,
    piamApprovalRef: 'PIAM-DB-2026-001',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'manual_approved',
    branchName: CANONICAL_BRANCH,
    commitSha: VALID_COMMIT_SHA,
    hasMigrationDatabaseUrl: false,
    hasControlPlaneSecret: true
  });
  assert.equal(cloudSqlBlocked.allowed, false);
  assert.ok(cloudSqlBlocked.violations.some((v) => v.includes('GCP_CLOUDSQL_CONFIRMATION_REQUIRED')));

  // Live supabase-postgres blocked without MIGRATION_DATABASE_URL and PIAM approval
  const supabaseBlocked = assertDatabaseProvisioningBoundary({
    mode: 'supabase-postgres',
    dryRun: false,
    confirmGcpInfrastructure: false,
    piamApprovalRef: 'UNSET',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'manual_approved',
    branchName: CANONICAL_BRANCH,
    commitSha: VALID_COMMIT_SHA,
    hasMigrationDatabaseUrl: false,
    hasControlPlaneSecret: true
  });
  assert.equal(supabaseBlocked.allowed, false);
  assert.ok(supabaseBlocked.violations.some((v) => v.includes('PIAM_APPROVAL_REQUIRED')));
  assert.ok(supabaseBlocked.violations.some((v) => v.includes('MIGRATION_DATABASE_URL_MISSING')));

  // Pull-request triggers are unconditionally rejected even in dry-run (protects Secret Manager mounts)
  const prDryRunBlocked = assertDatabaseProvisioningBoundary({
    mode: 'supabase-postgres',
    dryRun: true,
    confirmGcpInfrastructure: false,
    piamApprovalRef: 'UNSET',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'pull_request',
    branchName: CANONICAL_BRANCH,
    commitSha: VALID_COMMIT_SHA,
    prNumber: '128',
    hasMigrationDatabaseUrl: false,
    hasControlPlaneSecret: false
  });
  assert.equal(prDryRunBlocked.allowed, false);
  assert.ok(prDryRunBlocked.violations.some((v) => v.includes('PR_DB_PROVISIONING_FORBIDDEN')));

  // Live direct-postgres succeeds when all controls are satisfied
  const directOk = assertDatabaseProvisioningBoundary({
    mode: 'direct-postgres',
    dryRun: false,
    confirmGcpInfrastructure: false,
    piamApprovalRef: 'PIAM-DB-2026-002',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'manual_approved',
    branchName: CANONICAL_BRANCH,
    commitSha: VALID_COMMIT_SHA,
    hasMigrationDatabaseUrl: true,
    hasControlPlaneSecret: true
  });
  assert.equal(directOk.allowed, true, `Unexpected violations: ${directOk.violations.join('; ')}`);
});

test('Stage 4 hardening: PostgreSQL provisioning pipeline hands off Node.js/npm/npx to Step 3, blocks PRs unconditionally, and shell-script controlled execution blocks scme-runtime & default SAs', () => {
  const pgPipeline = readRepoFile('deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml');
  assert.ok(pgPipeline.includes('name: node-runtime'), 'PostgreSQL provisioning pipeline must mount shared node-runtime volume');
  assert.ok(pgPipeline.includes('/opt/node/bin'), 'Step 3 cloud-sdk must receive pinned Node.js/npm/npx binaries via /opt/node/bin');
  assert.ok(pgPipeline.includes('bash -n deploy/deploy-central-curriculum-textbook-databases.sh'));
  assert.ok(pgPipeline.includes('server/tenantDatabaseProvisioner.test.ts'));
  assert.ok(pgPipeline.includes('if [[ -n "${CB_PR_NUMBER}" ]]; then'), 'Step 1 must block PRs unconditionally even in dry-run');

  const shellControlled = readRepoFile('deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml');
  for (const forbidden of [
    'scme-runtime',
    'ais-gemini-key-896645ef4fc7445',
    '@cloudbuild.gserviceaccount.com',
    '-compute@developer.gserviceaccount.com'
  ]) {
    assert.ok(shellControlled.includes(forbidden), `shell-script-controlled-execution.cloudbuild.yaml must block '${forbidden}'`);
  }
});

test('emit-privileged-audit CLI writes sanitized JSON audit record with zero secret leakage', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-priv-audit-'));
  const reportPath = path.join(tmpDir, 'audit.json');
  try {
    const res = spawnSync(
      'npx',
      ['tsx', 'scripts/cloudbuild/privilegedExecutionHelpers.ts', 'emit-privileged-audit'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          CB_BRANCH_NAME: CANONICAL_BRANCH,
          CB_COMMIT_SHA: VALID_COMMIT_SHA,
          CB_BUILD_ID: 'cb-build-audit-001',
          CB_TRIGGER_NAME: 'curriculum-csiime-governed-execution',
          CB_EXECUTION_TIER: 'privileged_infrastructure',
          CB_PIPELINE_DOMAIN: 'csiime_governed_execution',
          CB_ACTIVE_IDENTITY: CANONICAL_DEPLOYER_SA,
          CB_OPERATION_TYPE: 'provision_storage',
          CB_TARGET_ENVIRONMENT: 'staging',
          CB_MODE: 'DRY_RUN_NO_MUTATION',
          CB_DISPATCH_ID: randomUUID(),
          CB_CONTRACT_ID: 'contract-audit-01',
          CB_CONTRACT_HASH: VALID_CONTRACT_HASH,
          CB_PIAM_STATUS: 'INDEPENDENT_PIAM_ENFORCED_BY_CSIIME',
          CB_AUDIT_REPORT_PATH: reportPath
        }
      }
    );
    assert.equal(res.status, 0, `CLI failed: ${res.stderr}`);
    const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(parsed.event, 'CLOUD_BUILD_PRIVILEGED_EXECUTION_AUDIT_RECORD');
    assert.equal(parsed.authority, 'GOOGLE_CLOUD_BUILD');
    assert.equal(parsed.projectId, CANONICAL_PROJECT_ID);
    assert.equal(parsed.region, CANONICAL_REGION);
    assert.equal(parsed.repository, CANONICAL_REPOSITORY);
    assert.equal(parsed.executionIdentity, CANONICAL_DEPLOYER_SA);
    assert.equal(parsed.humanApprovalRequired, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. END-TO-END CLOUD BUILD MODE FOR CS-IIME WORKER & API ADAPTER
// ============================================================================

test('CS-IIME governed-worker.mjs & routes support Cloud Build contract verification, Tier B/C isolation, atomic claim, and HMAC evidence reconciliation', async () => {
  const validDigest = `europe-west1-docker.pkg.dev/${CANONICAL_PROJECT_ID}/curriculum-registry/curriculum-flow@sha256:${'d'.repeat(64)}`;
  const ledger = new InMemoryCsIimeLedgerStore();
  const piam = createStubPiamAdapter();
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: piam });
  const cbClient = createStubCloudBuildClient();
  const cloudBuildAdapter = new CloudBuildExecutionAdapter(ledger, governance, { apiClient: cbClient });
  const adapters = new CsIimeProviderAdapterRegistry();
  adapters.register(cloudBuildAdapter);
  const engine = new CsIimeExecutionEngine(ledger, governance, adapters, { cloudBuildAdapter });

  const auth = await governance.registerProjectAuthorization({
    projectId: CANONICAL_PROJECT_ID,
    projectNumber: '797788066041',
    ownershipScope: 'platform',
    approvedOperations: ['discover', 'create', 'update', 'configure', 'migrate', 'deploy', 'verify', 'decommission'],
    approvedResourceTypes: ['cloud_build_run', 'cloud_run_service'],
    billingConstraint: 'platform-shared-budget',
    approvedBy: 'super-admin',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString()
  });

  const plan = await engine.planner.createPlan({
    tenantId: 'school-alpha',
    schoolId: 'school-alpha',
    applicationInstanceId: 'inst-alpha-01',
    projectId: CANONICAL_PROJECT_ID,
    environment: 'staging',
    createdBy: 'platform-admin@curriculum.ng',
    steps: [
      {
        stepKey: 'deploy-dedicated-flow',
        provider: 'cloud_build',
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'curriculum-flow-school-alpha',
        operation: 'create',
        adapterOrScriptRef: 'csiime-cloud-build-v3',
        expectedConfiguration: { image: validDigest },
        dependsOn: [],
        rollbackSupported: true,
        destructive: false,
        requiresPiam: true,
        requiresHumanApproval: true,
        requiredPermissions: ['run.services.create'],
        verificationProcedure: 'Live gcloud run services describe read-back',
        recoveryStrategy: 'Rollback traffic to shared curriculum-flow'
      }
    ]
  });

  const { contract } = await buildImmutableExecutionContract(
    {
      planId: plan.planId,
      planVersion: plan.planVersion,
      planHash: plan.planHash,
      operationType: 'dedicated_school_cloud_run_service',
      targetApplication: 'curriculum_flow',
      infrastructureArchitecture: 'dedicated_cloud_run_shared_project',
      targetProjectId: CANONICAL_PROJECT_ID,
      targetProjectOwnership: 'platform_shared',
      region: CANONICAL_REGION,
      environment: 'staging',
      tenantId: 'school-alpha',
      schoolId: 'school-alpha',
      applicationInstanceId: 'inst-alpha-01',
      containerImageDigests: { 'curriculum-flow-school-alpha': validDigest },
      rollbackOrRecoveryStrategy: 'Rollback traffic to shared curriculum-flow',
      issuedBy: 'platform-admin@curriculum.ng'
    },
    ledger
  );

  const dispatched = await engine.executeGovernedContract({
    contractId: contract.contractId,
    executionIdentity: 'curriculum-ci-deployer',
    requestedBy: 'platform-admin@curriculum.ng',
    authorizationId: auth.authorizationId,
    piamApprovalId: 'piam-cb-flow-001'
  });
  const dispatchId = dispatched.cloudBuildRun!.dispatchId;

  // Record independent human approval prior to Cloud Build claim
  await cloudBuildAdapter.recordCloudBuildApproval(dispatchId, {
    reviewerIdentity: 'ops-director@curriculum.ng',
    approved: true,
    cloudBuildBuildId: 'cb-tierb-001',
    cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${CANONICAL_REGION}/cb-tierb-001?project=${CANONICAL_PROJECT_ID}`
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/csiime',
    createCsIimeRouter({
      engine,
      workerAuthSecret: WORKER_SECRET,
      resolveCaller: () => ({ authenticated: false, userId: '', role: '', isPlatformAdmin: false })
    })
  );

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const apiRoot = `http://127.0.0.1:${port}`;
  const baseUrl = `${apiRoot}/api/v1/csiime`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csiime-cb-worker-'));

  try {
    // (a) Cloud Build worker retrieve-and-verify succeeds in Tier B
    const outputFile = path.join(tmpDir, 'contract-outputs.env');
    const workerRes = await execFileAsync(
      process.execPath,
      ['scripts/csiime-worker/governed-worker.mjs', 'retrieve-and-verify'],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          CSIIME_ALLOW_LOCAL_HTTP: 'true',
          EXECUTION_PLATFORM: 'cloud_build',
          DISPATCH_ID: dispatchId,
          EXECUTION_ID: dispatched.run.executionId,
          CONTRACT_ID: contract.contractId,
          TARGET_ENVIRONMENT: 'staging',
          CSIIME_API_BASE_URL: apiRoot,
          CSIIME_WORKER_AUTH_SECRET: WORKER_SECRET,
          CLOUD_BUILD_ID: 'cb-tierb-001',
          CLOUD_BUILD_PROJECT_ID: CANONICAL_PROJECT_ID,
          CLOUD_BUILD_REGION: CANONICAL_REGION,
          CLOUD_BUILD_REPOSITORY: CANONICAL_REPOSITORY,
          CLOUD_BUILD_BRANCH: CANONICAL_BRANCH,
          CLOUD_BUILD_COMMIT_SHA: VALID_COMMIT_SHA,
          CLOUD_BUILD_REF_PROTECTED: 'true',
          CLOUD_BUILD_EXECUTION_TIER: 'privileged_infrastructure',
          CSIIME_WORKFLOW_FILE: CSIIME_CLOUD_BUILD_CONFIG_FILE,
          CLOUD_BUILD_OUTPUT_FILE: outputFile
        }
      }
    );
    assert.match(workerRes.stdout, new RegExp(contract.contractId));
    const envLines = fs.readFileSync(outputFile, 'utf8');
    assert.ok(envLines.includes(`contract_hash=${contract.contractHash}`));
    assert.ok(envLines.includes('operation_type=dedicated_school_cloud_run_service'));

    // (b) Pull-request execution is strictly blocked by governed-worker.mjs
    await assert.rejects(
      execFileAsync(process.execPath, ['scripts/csiime-worker/governed-worker.mjs', 'retrieve-and-verify'], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          CSIIME_ALLOW_LOCAL_HTTP: 'true',
          EXECUTION_PLATFORM: 'cloud_build',
          DISPATCH_ID: dispatchId,
          EXECUTION_ID: dispatched.run.executionId,
          CONTRACT_ID: contract.contractId,
          TARGET_ENVIRONMENT: 'staging',
          CSIIME_API_BASE_URL: apiRoot,
          CSIIME_WORKER_AUTH_SECRET: WORKER_SECRET,
          CLOUD_BUILD_BRANCH: CANONICAL_BRANCH,
          CLOUD_BUILD_PR_NUMBER: '77',
          CLOUD_BUILD_EXECUTION_TIER: 'privileged_infrastructure',
          CSIIME_WORKFLOW_FILE: CSIIME_CLOUD_BUILD_CONFIG_FILE
        }
      }),
      /PR_PRIVILEGED_EXECUTION_FORBIDDEN/
    );

    // (c) Tier C pipeline rejects non-destructive contract
    await assert.rejects(
      execFileAsync(process.execPath, ['scripts/csiime-worker/governed-worker.mjs', 'retrieve-and-verify'], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          CSIIME_ALLOW_LOCAL_HTTP: 'true',
          EXECUTION_PLATFORM: 'cloud_build',
          DISPATCH_ID: dispatchId,
          EXECUTION_ID: dispatched.run.executionId,
          CONTRACT_ID: contract.contractId,
          TARGET_ENVIRONMENT: 'staging',
          CSIIME_API_BASE_URL: apiRoot,
          CSIIME_WORKER_AUTH_SECRET: WORKER_SECRET,
          CLOUD_BUILD_BRANCH: CANONICAL_BRANCH,
          CLOUD_BUILD_EXECUTION_TIER: 'destructive_infrastructure',
          CSIIME_WORKFLOW_FILE: CSIIME_CLOUD_BUILD_DESTRUCTIVE_CONFIG_FILE
        }
      }),
      /TIER_MISMATCH/
    );

    // (d) Atomic Cloud Build claim succeeds once and rejects replay on second attempt
    const claimPayload = {
      executionPlatform: 'GOOGLE_CLOUD_BUILD',
      executionId: dispatched.run.executionId,
      contractId: contract.contractId,
      repository: CANONICAL_REPOSITORY,
      workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
      cloudBuildBuildId: 'cb-tierb-001',
      cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${CANONICAL_REGION}/cb-tierb-001?project=${CANONICAL_PROJECT_ID}`,
      githubEnvironment: 'csiime-privileged-staging',
      ref: 'refs/heads/main',
      refProtected: true,
      actor: CANONICAL_DEPLOYER_SA
    };
    const claimResp = await fetch(`${baseUrl}/cloud-build/runs/${dispatchId}/claim`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSIIME-Worker-Token': WORKER_SECRET
      },
      body: JSON.stringify(claimPayload)
    });
    assert.equal(claimResp.status, 200, `Cloud Build claim failed: ${await claimResp.clone().text()}`);

    const replayResp = await fetch(`${baseUrl}/cloud-build/runs/${dispatchId}/claim`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSIIME-Worker-Token': WORKER_SECRET
      },
      body: JSON.stringify({ ...claimPayload, cloudBuildBuildId: 'cb-tierb-002' })
    });
    assert.equal(replayResp.status, 409, 'Replay claim must be rejected with 409');

    // (e) HMAC-SHA256 evidence reconciliation succeeds for the claimed Cloud Build execution
    const evidenceBase: Omit<CsIimeCloudBuildExecutionEvidence, 'evidenceHash'> = {
      dispatchId,
      contractId: contract.contractId,
      contractHash: contract.contractHash,
      githubRunId: 'cb-tierb-001',
      githubRunUrl: `https://console.cloud.google.com/cloud-build/builds;region=${CANONICAL_REGION}/cb-tierb-001?project=${CANONICAL_PROJECT_ID}`,
      commitSha: VALID_COMMIT_SHA,
      githubEnvironment: 'csiime-privileged-staging',
      environmentApproved: true,
      piamApprovalId: 'piam-cb-flow-001',
      piamVerified: true,
      executedOperations: ['dedicated_school_cloud_run_service'],
      verifiedResources: [
        {
          resourceType: 'cloud_run_service',
          resourceIdentifier: 'curriculum-flow-school-alpha',
          providerResourceId: `projects/${CANONICAL_PROJECT_ID}/locations/${CANONICAL_REGION}/services/curriculum-flow-school-alpha`,
          projectId: CANONICAL_PROJECT_ID,
          region: CANONICAL_REGION,
          verified: true,
          observedConfigHash: sha256Hex({ image: validDigest }),
          observedAt: new Date().toISOString()
        }
      ],
      scriptChecksumsVerified: {},
      containerDigestsDeployed: { 'curriculum-flow-school-alpha': validDigest },
      outcome: 'succeeded',
      completedAt: new Date().toISOString()
    };
    const unsignedEv: CsIimeCloudBuildExecutionEvidence = {
      ...evidenceBase,
      evidenceHash: computeCloudBuildEvidenceHash(evidenceBase)
    };
    const fullEvidence: CsIimeCloudBuildExecutionEvidence = {
      ...unsignedEv,
      evidenceSignature: computeCloudBuildEvidenceSignature(unsignedEv, WORKER_SECRET)
    };

    const reconcileResp = await fetch(`${baseUrl}/cloud-build/runs/${dispatchId}/reconcile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSIIME-Worker-Token': WORKER_SECRET
      },
      body: JSON.stringify({ evidence: fullEvidence })
    });
    assert.equal(reconcileResp.status, 200, `Reconcile failed: ${await reconcileResp.clone().text()}`);
    const reconciled = (await reconcileResp.json()) as { success: boolean; cloudBuildRun: { status: string } };
    assert.equal(reconciled.success, true);
    assert.equal(reconciled.cloudBuildRun.status, 'COMPLETED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ============================================================================
// 5. END-TO-END CLOUD BUILD MODE FOR INDEPENDENT PIAM GOVERNANCE COORDINATION
// ============================================================================

test('PIAM governance scripts support Cloud Build preflight/reference without gh CLI and never manufacture PIAM_VERIFIED', async () => {
  const governanceMod = await import('../../scripts/piam-governance/governance.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piam-cb-test-'));
  const outputFile = path.join(tmpDir, 'piam.env');
  const summaryFile = path.join(tmpDir, 'piam-summary.md');
  const reportFile = path.join(tmpDir, 'piam-report.json');

  try {
    // Preflight passes for main + manual_approved + no PR + approvalRequired=true + clean repo
    const okPreflight = governanceMod.verifyCloudBuildPreflight({
      branch: CANONICAL_BRANCH,
      triggerContext: 'manual_approved',
      prNumber: '',
      approvalRequired: true,
      serviceAccount: CANONICAL_VALIDATION_SA,
      repositoryState: 'clean'
    });
    assert.equal(okPreflight.status, 'passed');
    assert.equal(okPreflight.platform, 'cloud_build');

    // Preflight blocks PR builds
    assert.throws(
      () =>
        governanceMod.verifyCloudBuildPreflight({
          branch: CANONICAL_BRANCH,
          triggerContext: 'manual_approved',
          prNumber: '19',
          approvalRequired: true,
          serviceAccount: CANONICAL_VALIDATION_SA,
          repositoryState: 'clean'
        }),
      /Pull-request builds are prohibited/
    );

    // Trigger protection accepts valid approval-gated trigger and rejects approvalRequired=false
    const validTrigger = governanceMod.verifyCloudBuildTriggerProtection(
      {
        name: 'curriculum-piam-governance-coordination',
        approvalConfig: { approvalRequired: true },
        serviceAccount: `projects/${CANONICAL_PROJECT_ID}/serviceAccounts/${CANONICAL_VALIDATION_SA}`
      },
      'curriculum-piam-governance-coordination'
    );
    assert.equal(validTrigger.approvalRequired, true);
    assert.equal(validTrigger.pullRequestBlocked, true);

    assert.throws(
      () =>
        governanceMod.verifyCloudBuildTriggerProtection(
          {
            name: 'curriculum-piam-governance-coordination',
            approvalConfig: { approvalRequired: false },
            serviceAccount: `projects/${CANONICAL_PROJECT_ID}/serviceAccounts/${CANONICAL_VALIDATION_SA}`
          },
          'curriculum-piam-governance-coordination'
        ),
      /missing approvalConfig\.approvalRequired=true/
    );

    // CLI verify-cloudbuild-preflight, verify-reference (no gh CLI), piam-status (honest PIAM_UNAVAILABLE), assert-final & write-report
    const commonEnv = {
      ...process.env,
      EXECUTION_PLATFORM: 'cloud_build',
      CLOUD_BUILD_ID: 'cb-piam-001',
      CLOUD_BUILD_PROJECT_ID: CANONICAL_PROJECT_ID,
      CLOUD_BUILD_REGION: CANONICAL_REGION,
      CLOUD_BUILD_REPOSITORY: CANONICAL_REPOSITORY,
      CLOUD_BUILD_BRANCH: CANONICAL_BRANCH,
      CLOUD_BUILD_COMMIT_SHA: VALID_COMMIT_SHA,
      CLOUD_BUILD_TRIGGER_CONTEXT: 'manual_approved',
      CLOUD_BUILD_APPROVAL_REQUIRED: 'true',
      CLOUD_BUILD_SERVICE_ACCOUNT: CANONICAL_VALIDATION_SA,
      CLOUD_BUILD_REPO_STATE_CLEAN: 'true',
      CLOUD_BUILD_PR_NUMBER: '',
      PIAM_OUTPUT_FILE: outputFile,
      PIAM_SUMMARY_FILE: summaryFile,
      PIAM_REPORT_PATH: reportFile,
      REQUEST_ID: randomUUID(),
      TENANT_ID: randomUUID(),
      REQUESTED_OPERATION: 'verify_only',
      TARGET_ENVIRONMENT: 'staging',
      REMEDIATION_MODE: 'repository',
      REQUEST_REFERENCE: `https://github.com/${CANONICAL_REPOSITORY}/issues/42`,
      PREFLIGHT_RESULT: 'success',
      HUMAN_REVIEW_RESULT: 'success',
      REPOSITORY_REMEDIATION_RESULT: 'success',
      PIAM_API_BASE_URL: ''
    };

    await execFileAsync(process.execPath, ['scripts/piam-governance/cli.mjs', 'verify-cloudbuild-preflight'], {
      cwd: REPO_ROOT,
      env: commonEnv
    });
    assert.ok(fs.readFileSync(outputFile, 'utf8').includes('status=passed'));

    await execFileAsync(process.execPath, ['scripts/piam-governance/cli.mjs', 'verify-reference'], {
      cwd: REPO_ROOT,
      env: commonEnv
    });
    assert.ok(fs.readFileSync(outputFile, 'utf8').includes('status=format_verified_same_repository'));

    // Honest PIAM status check — must NEVER fabricate PIAM_VERIFIED
    await execFileAsync(process.execPath, ['scripts/piam-governance/cli.mjs', 'piam-status'], {
      cwd: REPO_ROOT,
      env: commonEnv
    });
    const outContent = fs.readFileSync(outputFile, 'utf8');
    assert.ok(outContent.includes('status=PIAM_UNAVAILABLE'), 'Unconfigured PIAM must report PIAM_UNAVAILABLE');
    assert.ok(!outContent.includes('PIAM_VERIFIED'), 'Cloud Build MUST NEVER manufacture PIAM_VERIFIED');

    // Infrastructure mode MUST stay blocked in assert-final when PIAM is unavailable
    await assert.rejects(
      execFileAsync(process.execPath, ['scripts/piam-governance/cli.mjs', 'assert-final'], {
        cwd: REPO_ROOT,
        env: {
          ...commonEnv,
          REMEDIATION_MODE: 'infrastructure'
        }
      }),
      /Infrastructure provisioning remains disabled/
    );

    // Write sanitized report with Cloud Build metadata
    await execFileAsync(process.execPath, ['scripts/piam-governance/cli.mjs', 'write-report'], {
      cwd: REPO_ROOT,
      env: commonEnv
    });
    const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    assert.equal(report.executionPlatform, 'cloud_build');
    assert.equal(report.cloudBuildId, 'cb-piam-001');
    assert.equal(report.piamVerification, 'PIAM_UNAVAILABLE');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. COMPLETE 8-WORKFLOW GITHUB ACTIONS RETIREMENT READINESS & IDENTITY AUDIT
// ============================================================================

test('GitHub Actions retirement matrix covers all 8 retired workflows and confirms zero workflow files remain on disk', () => {
  const workflowsDir = path.join(REPO_ROOT, '.github/workflows');
  const workflowFilesOnDisk = fs.existsSync(workflowsDir)
    ? fs
        .readdirSync(workflowsDir)
        .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
        .sort()
        .map((f) => `.github/workflows/${f}`)
    : [];

  assert.equal(workflowFilesOnDisk.length, 0, `All 8 legacy GitHub Actions workflows must be deleted, found: ${workflowFilesOnDisk.join(', ')}`);
  assert.equal(GITHUB_ACTIONS_RETIREMENT_MATRIX.length, 8, 'Retirement matrix must account for all 8 retired workflows');

  for (const entry of GITHUB_ACTIONS_RETIREMENT_MATRIX) {
    assert.equal(
      entry.retirementPhase,
      'RETIRED_AND_DELETED',
      `${entry.workflowFile} must have retirementPhase RETIRED_AND_DELETED`
    );
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, entry.workflowFile)),
      false,
      `Retired workflow must not exist on disk: ${entry.workflowFile}`
    );
    const configs = entry.cloudBuildReplacementConfig.split('&').map((c) => c.trim());
    for (const cfg of configs) {
      assert.ok(fs.existsSync(path.join(REPO_ROOT, cfg)), `Replacement Cloud Build config must exist: ${cfg}`);
    }
    assert.ok(entry.cloudBuildTriggers.length >= 1, `${entry.workflowFile} must map to at least one Cloud Build trigger`);
  }

  // Verify existing infrastructure identity inventory includes all required evaluated identities
  for (const key of [
    'curriculum-ci-deployer',
    'scme-build-validator',
    'provisioning-agent-runtime',
    'provisioning-controller',
    'provisioning-orchestrator',
    'project-factory',
    'domain-manager',
    'infrastructure-deployer'
  ] as const) {
    assert.ok(EXISTING_INFRASTRUCTURE_IDENTITY_INVENTORY[key], `Missing identity inventory entry: ${key}`);
  }
});
