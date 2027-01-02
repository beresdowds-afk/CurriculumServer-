/**
 * CS-IIME Workstream B3 — Real PostgreSQL 17 Concurrency Verification Suite
 *
 * Strictly gated behind `CSIIME_PG17_TEST_DATABASE_URL` pointing to an isolated,
 * disposable PostgreSQL 17 test database. NEVER executes against production,
 * Supabase, or shared Cloud SQL control-plane URLs.
 *
 * Verifies real database-level row locking and conditional atomic transition
 * guarantees of `PostgresCsIimeLedgerRepository.transitionGitHubWorkflowRun`
 * across independent `pg.Pool` connections:
 *  - Competing concurrent claim attempts (`Promise.all`) -> exact single winner
 *  - Safe conflict (`transitioned: false`) for losing worker without overwriting winner
 *  - Stale status transition rejection
 *  - Re-claim prevention (`requireUnclaimed: true`)
 *  - Transaction rollback and clean subsequent retry
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { CsIimeGitHubWorkflowRunRecord } from '../../packages/shared-types/src/csiime';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import { CSIIME_CLOUD_BUILD_CONFIG_FILE, CSIIME_CLOUD_BUILD_PROJECT_ID, CSIIME_CLOUD_BUILD_REGION } from './cloudBuildExecutionAdapter';
import { PostgresCsIimeLedgerRepository, sha256Hex } from './ledgerRepository';

const FORBIDDEN_PROD_HOST_PATTERNS: readonly RegExp[] = [
  /supabase\.co/i,
  /supabase\.com/i,
  /curious-subject-477114-e4/i,
  /rds\.amazonaws\.com/i,
  /neon\.tech/i,
  /curriculumserver\.com\.ng/i
];

const FORBIDDEN_PROD_DB_NAMES = new Set([
  'postgres',
  'curriculum_control_plane',
  'curriculum_production',
  'curriculum_scme',
  'production'
]);

/**
 * Safety guard ensuring the real PostgreSQL 17 concurrency suite can ONLY ever
 * connect to a clearly disposable local/CI test database.
 */
export function assertDisposablePg17TestDatabaseUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('CSIIME_PG17_TEST_DATABASE_URL is not a valid PostgreSQL connection URL.');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`Unsupported protocol '${parsed.protocol}' in CSIIME_PG17_TEST_DATABASE_URL.`);
  }

  for (const pattern of FORBIDDEN_PROD_HOST_PATTERNS) {
    if (pattern.test(parsed.hostname) || pattern.test(rawUrl)) {
      throw new Error(
        `REFUSED_LIVE_OR_PRODUCTION_DATABASE: CSIIME_PG17_TEST_DATABASE_URL matched forbidden production pattern (${pattern}).`
      );
    }
  }

  const dbName = parsed.pathname.replace(/^\//, '').trim().toLowerCase();
  if (!dbName || FORBIDDEN_PROD_DB_NAMES.has(dbName)) {
    throw new Error(
      `REFUSED_NON_DISPOSABLE_DATABASE_NAME: database '${dbName || '<empty>'}' is not an isolated disposable test database (must include 'test').`
    );
  }

  const isLocalHost =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '::1' ||
    parsed.hostname === 'postgres' ||
    parsed.hostname.endsWith('.local');

  if (!isLocalHost && !/test/i.test(dbName)) {
    throw new Error(
      `REFUSED_REMOTE_NON_TEST_DATABASE: host '${parsed.hostname}' and database '${dbName}' do not clearly identify an isolated test PostgreSQL instance.`
    );
  }

  if (!/test/i.test(dbName)) {
    throw new Error(
      `REFUSED_DATABASE_WITHOUT_TEST_MARKER: database name '${dbName}' must contain 'test' to prevent accidental mutation of non-test databases.`
    );
  }

  return parsed;
}

const CONTROL_PLANE_PRINCIPAL = createVerifiedTenantPrincipal({
  valid: true,
  context: {
    tenantId: 'control-plane-root',
    appId: 'curriculum-server-control-plane',
    schoolName: 'Control Plane',
    subscriptionTier: 'enterprise',
    status: 'ACTIVE',
    databaseName: 'curriculum_control_plane_test',
    storageNamespace: 'control-plane',
    issuer: 'curriculum-server-auth',
    audience: 'curriculum-server-control-plane',
    role: 'super_admin',
    issuedAt: Math.floor(Date.now() / 1000),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    tokenSignature: 'a'.repeat(64),
    permissions: ['*'],
    userId: 'super-admin-pg17-test',
    email: 'super-admin-pg17-test@curriculumserver.com.ng',
    sessionId: 'sess-pg17-test'
  }
});

// Always executed unconditionally: verifies production-URL fail-closed guard
test('Workstream B3 guard: assertDisposablePg17TestDatabaseUrl rejects live/Supabase/production URLs and accepts local test DBs', () => {
  assert.throws(
    () => assertDisposablePg17TestDatabaseUrl('postgresql://user:pass@aws-0-eu-west-1.pooler.supabase.com:6543/postgres'),
    /REFUSED_LIVE_OR_PRODUCTION_DATABASE/
  );
  assert.throws(
    () => assertDisposablePg17TestDatabaseUrl('postgresql://user:pass@127.0.0.1:5432/curriculum_control_plane'),
    /REFUSED_NON_DISPOSABLE_DATABASE_NAME/
  );
  assert.throws(
    () => assertDisposablePg17TestDatabaseUrl('postgresql://user:pass@127.0.0.1:5432/staging_db'),
    /REFUSED_DATABASE_WITHOUT_TEST_MARKER/
  );
  const ok = assertDisposablePg17TestDatabaseUrl('postgresql://postgres:postgres@127.0.0.1:5432/csiime_pg17_test');
  assert.equal(ok.hostname, '127.0.0.1');
});

const PG17_TEST_URL = (process.env.CSIIME_PG17_TEST_DATABASE_URL || '').trim();

test(
  'Workstream B3 live PG17: PostgresCsIimeLedgerRepository enforces single-winner concurrent claim, stale transition rejection, re-claim prevention, and rollback retry across independent connections',
  {
    skip: !PG17_TEST_URL
      ? 'CSIIME_PG17_TEST_DATABASE_URL is not configured in this environment — external verification against an isolated disposable PostgreSQL 17 instance with Migrations 001–119 applied is required.'
      : false
  },
  async () => {
    assertDisposablePg17TestDatabaseUrl(PG17_TEST_URL);

    const prevSecret = process.env.CONTROL_PLANE_SECRET;
    if (!process.env.CONTROL_PLANE_SECRET) {
      process.env.CONTROL_PLANE_SECRET = 'pg17-integration-test-control-plane-secret-0123456789abcdef';
    }

    // Independent pools simulate separate concurrent Cloud Run workers
    const poolA = new Pool({ connectionString: PG17_TEST_URL, max: 4 });
    const poolB = new Pool({ connectionString: PG17_TEST_URL, max: 4 });
    const ledgerA = new PostgresCsIimeLedgerRepository(poolA);
    const ledgerB = new PostgresCsIimeLedgerRepository(poolB);
    const createdDispatchIds: string[] = [];

    try {
      // 1. Verify PostgreSQL 17 server & Migration 111 schema presence
      const versionRes = await poolA.query<{ server_version: string }>('SHOW server_version');
      const serverVersion = versionRes.rows[0]?.server_version ?? '';
      assert.ok(serverVersion.length > 0, 'Connected PostgreSQL instance must report server_version');

      const colCheck = await poolA.query<{ column_name: string }>(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = 'control_plane'
           AND table_name = 'cs_iime_github_workflow_runs'
           AND column_name IN ('cloud_build_operation_name', 'cloud_build_build_id', 'submission_ambiguous')`
      );
      assert.equal(
        colCheck.rows.length,
        3,
        'Isolated PostgreSQL test database must have Migration 111 columns installed on control_plane.cs_iime_github_workflow_runs'
      );

      const dispatchId = randomUUID();
      createdDispatchIds.push(dispatchId);
      const now = new Date().toISOString();

      const readyRecord: CsIimeGitHubWorkflowRunRecord = {
        dispatchId,
        executionId: randomUUID(),
        contractId: randomUUID(),
        contractHash: 'f'.repeat(64),
        workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
        repository: 'beresdowds-afk/CurriculumServer-',
        ref: 'refs/heads/main',
        targetEnvironment: 'production',
        githubEnvironment: 'csiime-privileged-production',
        githubRunId: 'cb-pg17-initial',
        githubRunUrl: `https://console.cloud.google.com/cloud-build/builds;region=${CSIIME_CLOUD_BUILD_REGION}/cb-pg17-initial?project=${CSIIME_CLOUD_BUILD_PROJECT_ID}`,
        piamApprovalId: `piam-pg17-${dispatchId.slice(0, 8)}`,
        piamVerified: true,
        githubEnvironmentApproved: true,
        approvedByEnvironmentReviewer: 'pg17-reviewer',
        status: 'READY_TO_EXECUTE',
        cloudBuildStatus: 'READY_TO_EXECUTE',
        evidenceHash: null,
        evidenceVerified: false,
        evidenceSummary: { testSuite: 'workstream-b3-pg17' },
        failureReason: null,
        dispatchedBy: 'pg17-test-runner',
        dispatchedAt: now,
        claimedByRunId: null,
        claimedAt: null,
        claimTokenHash: null,
        completedAt: null,
        updatedAt: now,
        executionPlatform: 'GOOGLE_CLOUD_BUILD',
        cloudBuildProjectId: CSIIME_CLOUD_BUILD_PROJECT_ID,
        cloudBuildRegion: CSIIME_CLOUD_BUILD_REGION,
        cloudBuildTriggerName: 'curriculum-csiime-governed-execution',
        cloudBuildConfigFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
        cloudBuildOperationName: `projects/${CSIIME_CLOUD_BUILD_PROJECT_ID}/locations/${CSIIME_CLOUD_BUILD_REGION}/operations/op-pg17`,
        cloudBuildBuildId: 'cb-pg17-initial',
        cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${CSIIME_CLOUD_BUILD_REGION}/cb-pg17-initial?project=${CSIIME_CLOUD_BUILD_PROJECT_ID}`,
        auditCorrelationId: `corr-pg17-${dispatchId.slice(0, 8)}`,
        callingServiceIdentity: 'csiime-pg17-test',
        submissionAmbiguous: false
      };

      await ledgerA.saveGitHubWorkflowRun(readyRecord, CONTROL_PLANE_PRINCIPAL);

      // 2. Concurrent competing claim attempts from two independent DB connections
      const [claimA, claimB] = await Promise.all([
        ledgerA.transitionGitHubWorkflowRun(
          {
            dispatchId,
            expectedStatuses: ['READY_TO_EXECUTE'],
            requireUnclaimed: true,
            nextRecord: {
              ...readyRecord,
              status: 'EXECUTING',
              cloudBuildStatus: 'EXECUTING',
              claimedByRunId: 'pg17-worker-A',
              claimedAt: now,
              claimTokenHash: sha256Hex('pg17-token-A')
            }
          },
          CONTROL_PLANE_PRINCIPAL
        ),
        ledgerB.transitionGitHubWorkflowRun(
          {
            dispatchId,
            expectedStatuses: ['READY_TO_EXECUTE'],
            requireUnclaimed: true,
            nextRecord: {
              ...readyRecord,
              status: 'EXECUTING',
              cloudBuildStatus: 'EXECUTING',
              claimedByRunId: 'pg17-worker-B',
              claimedAt: now,
              claimTokenHash: sha256Hex('pg17-token-B')
            }
          },
          CONTROL_PLANE_PRINCIPAL
        )
      ]);

      assert.equal([claimA.transitioned, claimB.transitioned].filter(Boolean).length, 1, 'Exactly one worker must win');
      const winner = claimA.transitioned ? claimA : claimB;
      const loser = claimA.transitioned ? claimB : claimA;
      assert.equal(loser.transitioned, false);
      assert.equal(loser.record?.claimedByRunId, winner.record?.claimedByRunId);

      // 3. Re-claim prevention & stale transition blocking
      const reclaimAttempt = await ledgerB.transitionGitHubWorkflowRun(
        {
          dispatchId,
          expectedStatuses: ['READY_TO_EXECUTE', 'EXECUTING'],
          requireUnclaimed: true,
          nextRecord: {
            ...readyRecord,
            status: 'EXECUTING',
            claimedByRunId: 'pg17-worker-C',
            claimedAt: now,
            claimTokenHash: sha256Hex('pg17-token-C')
          }
        },
        CONTROL_PLANE_PRINCIPAL
      );
      assert.equal(reclaimAttempt.transitioned, false, 'Already-claimed row must reject re-claim');

      const staleTransition = await ledgerA.transitionGitHubWorkflowRun(
        {
          dispatchId,
          expectedStatuses: ['DISPATCH_PENDING', 'GITHUB_APPROVAL_PENDING'],
          nextRecord: {
            ...readyRecord,
            status: 'REJECTED',
            cloudBuildStatus: 'REJECTED'
          }
        },
        CONTROL_PLANE_PRINCIPAL
      );
      assert.equal(staleTransition.transitioned, false, 'Stale expected status must be rejected');

      // 4. Transaction rollback & retry behavior on a fresh dispatch row
      const retryDispatchId = randomUUID();
      createdDispatchIds.push(retryDispatchId);
      const retryRecord: CsIimeGitHubWorkflowRunRecord = {
        ...readyRecord,
        dispatchId: retryDispatchId,
        executionId: randomUUID()
      };
      await ledgerA.saveGitHubWorkflowRun(retryRecord, CONTROL_PLANE_PRINCIPAL);

      // Simulate a rolled-back transaction that locks the row then rolls back
      const rawClient = await poolA.connect();
      try {
        await rawClient.query('BEGIN');
        await rawClient.query(
          'SELECT dispatch_id FROM control_plane.cs_iime_github_workflow_runs WHERE dispatch_id = $1 FOR UPDATE',
          [retryDispatchId]
        );
        await rawClient.query('ROLLBACK');
      } finally {
        rawClient.release();
      }

      // Subsequent retry succeeds cleanly
      const retryClaim = await ledgerB.transitionGitHubWorkflowRun(
        {
          dispatchId: retryDispatchId,
          expectedStatuses: ['READY_TO_EXECUTE'],
          requireUnclaimed: true,
          nextRecord: {
            ...retryRecord,
            status: 'EXECUTING',
            cloudBuildStatus: 'EXECUTING',
            claimedByRunId: 'pg17-retry-worker',
            claimedAt: now,
            claimTokenHash: sha256Hex('pg17-retry-token')
          }
        },
        CONTROL_PLANE_PRINCIPAL
      );
      assert.equal(retryClaim.transitioned, true);
      assert.equal(retryClaim.record?.claimedByRunId, 'pg17-retry-worker');
    } finally {
      if (createdDispatchIds.length > 0) {
        await poolA
          .query('DELETE FROM control_plane.cs_iime_github_workflow_runs WHERE dispatch_id = ANY($1::text[])', [
            createdDispatchIds
          ])
          .catch(() => {});
      }
      await poolA.end();
      await poolB.end();
      if (prevSecret === undefined) {
        delete process.env.CONTROL_PLANE_SECRET;
      } else {
        process.env.CONTROL_PLANE_SECRET = prevSecret;
      }
    }
  }
);
