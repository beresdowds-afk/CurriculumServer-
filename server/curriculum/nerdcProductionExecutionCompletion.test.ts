import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { Pool } from 'pg';
import {
  CurriculumAcquisitionOrchestrator,
  InMemoryCurriculumAcquisitionStore,
} from './acquisition/curriculumAcquisitionOrchestrator';
import { LocalDevTestCurriculumDocumentStore } from './acquisition/curriculumDocumentStore';
import { NerdcHttpClient } from './acquisition/nerdcHttpClient';
import { buildOfficialNerdcSeedSources } from './acquisition/nerdcSourceRegistry';
import { ALL_NIGERIAN_CLASS_LEVELS } from './acquisition/curriculumAcquisitionTypes';
import {
  buildDeterministicCloudTaskId,
  GoogleCloudTasksEnqueuer,
  StandbyCloudTasksEnqueuer,
} from './acquisition/nerdcOidcAndCloudTasks';
import { createNerdcInternalExecutionRouter } from './acquisition/nerdcInternalRoutes';
import {
  InMemoryNerdcTaskStateStore,
  NERDC_PRODUCTION_SCHEDULE_CONTRACT,
  NerdcProductionExecutionError,
  NerdcProductionTaskCoordinator,
  PostgresNerdcTaskStateStore,
} from './acquisition/nerdcProductionExecution';
import type { GoogleServiceIdentity } from '../authorization/googleServiceIdentity';
import {
  getCanonicalMigrationEntry,
  resolveCanonicalMigrationClosure,
} from '../../packages/shared-types/src/canonicalMigrationRegistry';

const TEST_AUDIENCE = NERDC_PRODUCTION_SCHEDULE_CONTRACT.cloudRunServiceUrl;
const WORKER_URL = `${TEST_AUDIENCE}${NERDC_PRODUCTION_SCHEDULE_CONTRACT.workerEndpointPath}`;

const SAMPLE_OFFICIAL_NERDC_HTML = `<!doctype html>
<html lang="en">
  <head><title>NERDC Official National Curriculum - Primary 1 to SSS 3</title></head>
  <body>
    <h1>NERDC National Curriculum Syllabus</h1>
    <table>
      <thead>
        <tr>
          <th>Class</th>
          <th>Subject</th>
          <th>Theme</th>
          <th>Topic</th>
          <th>Performance Objectives</th>
          <th>Content</th>
          <th>Evaluation Guide</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>Primary 1</td>
          <td>Mathematics</td>
          <td>Number and Numeration</td>
          <td>Whole Numbers 1-100</td>
          <td>Count and identify whole numbers from 1 to 100</td>
          <td>Counting, ordering and place value of whole numbers</td>
          <td>Ask pupils to count and write numbers 1 to 100</td>
        </tr>
        <tr>
          <td>JSS 1</td>
          <td>Basic Science</td>
          <td>Learning About Our Environment</td>
          <td>Living and Non-Living Things</td>
          <td>Classify living and non-living things in the environment</td>
          <td>Characteristics of living organisms</td>
          <td>List five differences between plants and animals</td>
        </tr>
        <tr>
          <td>SSS 1</td>
          <td>Physics</td>
          <td>Interaction of Matter, Space and Time</td>
          <td>Fundamental and Derived Quantities</td>
          <td>Distinguish between fundamental and derived physical quantities</td>
          <td>SI units, dimensions and measurement instruments</td>
          <td>Derive SI units of velocity, acceleration and force</td>
        </tr>
      </tbody>
    </table>
  </body>
</html>`;

/**
 * Generates an RSA-2048 keypair and a verifier mimicking Google OIDC RS256 verification
 * so HTTP tests validate real cryptographic signatures, issuer, email_verified, audience, and expiry.
 */
function createRsaOidcTestHarness() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const signToken = (claims: Record<string, unknown>, kid = 'google-test-kid-1'): string => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sig = crypto
      .sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey)
      .toString('base64url');
    return `${header}.${payload}.${sig}`;
  };

  const verifyServiceToken = async (
    token: string,
    expectedAudience: string,
  ): Promise<GoogleServiceIdentity | undefined> => {
    const parts = token.split('.');
    if (parts.length !== 3) return undefined;
    try {
      const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as { alg?: string };
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
      if (header.alg !== 'RS256') return undefined;
      const validSig = crypto.verify(
        'RSA-SHA256',
        Buffer.from(`${parts[0]}.${parts[1]}`),
        publicKey,
        Buffer.from(parts[2], 'base64url'),
      );
      if (!validSig) return undefined;
      const now = Math.floor(Date.now() / 1000);
      if (
        !['accounts.google.com', 'https://accounts.google.com'].includes(String(claims.iss || '')) ||
        claims.aud !== expectedAudience ||
        claims.email_verified !== true ||
        typeof claims.email !== 'string' ||
        typeof claims.sub !== 'string' ||
        typeof claims.exp !== 'number' ||
        claims.exp <= now
      ) {
        return undefined;
      }
      return { email: claims.email, audience: expectedAudience, subject: claims.sub };
    } catch {
      return undefined;
    }
  };

  return { signToken, verifyServiceToken };
}

function makeTempDocStore(): { docStore: LocalDevTestCurriculumDocumentStore; rootDir: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerdc-prod-exec-test-'));
  return { docStore: new LocalDevTestCurriculumDocumentStore({ rootDir }), rootDir };
}

test('1 & 2: OIDC authentication rejects missing tokens, spoofed headers/body, wrong service accounts, wrong audiences, and fails closed if audience unconfigured', async () => {
  const { signToken, verifyServiceToken } = createRsaOidcTestHarness();
  const store = new InMemoryCurriculumAcquisitionStore();
  for (const s of buildOfficialNerdcSeedSources().slice(0, 2)) {
    await store.upsertSource(s);
  }
  const { docStore, rootDir } = makeTempDocStore();
  const taskStore = new InMemoryNerdcTaskStateStore();
  const enqueued: Array<{ taskName: string; scheduleTimeIso: string; payload: Record<string, unknown> }> = [];
  const orchestrator = new CurriculumAcquisitionOrchestrator({
    store,
    documentStore: docStore,
    httpClient: new NerdcHttpClient({
      fetchImpl: async () =>
        new Response(SAMPLE_OFFICIAL_NERDC_HTML, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    }),
  });
  const coordinator = new NerdcProductionTaskCoordinator({
    orchestrator,
    taskStore,
    tasksEnqueuer: {
      enqueueTask: async (input) => {
        enqueued.push({
          taskName: input.taskName,
          scheduleTimeIso: input.scheduleTimeIso,
          payload: input.payload,
        });
        return { taskName: input.taskName };
      },
    },
    workerTargetUrl: WORKER_URL,
    expectedOidcAudience: TEST_AUDIENCE,
  });

  let configuredAudience: string | undefined = TEST_AUDIENCE;
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/internal/nerdc/acquisition',
    createNerdcInternalExecutionRouter({
      getCoordinator: () => coordinator,
      getExpectedAudience: () => configuredAudience,
      verifyServiceToken,
    }),
  );

  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const nowSec = Math.floor(Date.now() / 1000);

  try {
    // Missing OIDC token + spoofed header & body -> 401
    const noTokenRes = await fetch(`${baseUrl}/api/v1/internal/nerdc/acquisition/annual-trigger`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-caller-service-account': NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount,
      },
      body: JSON.stringify({
        callerServiceAccount: NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount,
        cycleYear: 2026,
      }),
    });
    assert.equal(noTokenRes.status, 401);
    assert.equal(((await noTokenRes.json()) as { code: string }).code, 'NERDC_OIDC_TOKEN_MISSING');

    // Wrong audience on validly signed token -> 401
    const wrongAudToken = signToken({
      iss: 'https://accounts.google.com',
      aud: 'https://wrong-audience.run.app',
      sub: 'sub-sched-1',
      email: NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount,
      email_verified: true,
      iat: nowSec - 10,
      exp: nowSec + 300,
    });
    const wrongAudRes = await fetch(`${baseUrl}/api/v1/internal/nerdc/acquisition/annual-trigger`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${wrongAudToken}`,
      },
      body: JSON.stringify({ cycleYear: 2026 }),
    });
    assert.equal(wrongAudRes.status, 401);
    assert.equal(((await wrongAudRes.json()) as { code: string }).code, 'NERDC_OIDC_TOKEN_INVALID');

    // Wrong service account (attacker OR worker calling scheduler route) -> 403
    const workerToken = signToken({
      iss: 'https://accounts.google.com',
      aud: TEST_AUDIENCE,
      sub: 'sub-worker-1',
      email: NERDC_PRODUCTION_SCHEDULE_CONTRACT.workerServiceAccount,
      email_verified: true,
      iat: nowSec - 10,
      exp: nowSec + 300,
    });
    const wrongSaRes = await fetch(`${baseUrl}/api/v1/internal/nerdc/acquisition/annual-trigger`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${workerToken}`,
      },
      body: JSON.stringify({ cycleYear: 2026 }),
    });
    assert.equal(wrongSaRes.status, 403);
    assert.equal(((await wrongSaRes.json()) as { code: string }).code, 'NERDC_UNAUTHORIZED_SERVICE_ACCOUNT');

    // Scheduler SA calling worker endpoint -> 403
    const schedulerToken = signToken({
      iss: 'https://accounts.google.com',
      aud: TEST_AUDIENCE,
      sub: 'sub-sched-1',
      email: NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount,
      email_verified: true,
      iat: nowSec - 10,
      exp: nowSec + 300,
    });
    const schedCallingWorker = await fetch(`${baseUrl}/api/v1/internal/nerdc/acquisition/worker`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${schedulerToken}`,
      },
      body: JSON.stringify({ taskId: 'ntask_any' }),
    });
    assert.equal(schedCallingWorker.status, 403);
    assert.equal(((await schedCallingWorker.json()) as { code: string }).code, 'NERDC_UNAUTHORIZED_SERVICE_ACCOUNT');

    // Auto-publish flag rejected unconditionally at HTTP boundary -> 403
    const autoPubRes = await fetch(`${baseUrl}/api/v1/internal/nerdc/acquisition/annual-trigger`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${schedulerToken}`,
      },
      body: JSON.stringify({ cycleYear: 2026, autoPublishToSchools: true }),
    });
    assert.equal(autoPubRes.status, 403);
    assert.equal(((await autoPubRes.json()) as { code: string }).code, 'NERDC_AUTO_PUBLISH_FORBIDDEN');

    // Missing configured audience -> fails closed 503
    configuredAudience = undefined;
    const unconfiguredRes = await fetch(`${baseUrl}/api/v1/internal/nerdc/acquisition/annual-trigger`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${schedulerToken}`,
      },
      body: JSON.stringify({ cycleYear: 2026 }),
    });
    assert.equal(unconfiguredRes.status, 503);
    assert.equal(((await unconfiguredRes.json()) as { code: string }).code, 'NERDC_OIDC_AUDIENCE_NOT_CONFIGURED');

    // Restore audience & verify valid authenticated end-to-end HTTP trigger -> worker -> orchestrator chain!
    configuredAudience = TEST_AUDIENCE;
    const okTrigger = await fetch(`${baseUrl}/api/v1/internal/nerdc/acquisition/annual-trigger`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${schedulerToken}`,
      },
      body: JSON.stringify({ cycleYear: 2026, maxBatchSize: 2 }),
    });
    assert.equal(okTrigger.status, 202);
    const triggerBody = (await okTrigger.json()) as {
      success: boolean;
      data: {
        jobId: string;
        resumedJob: boolean;
        enqueuedCount: number;
        deduplicatedCount: number;
        editorialReviewMandatory: boolean;
        autoPublishToSchoolInstances: boolean;
        tasks: Array<{ taskId: string; sourceId: string; nextAttemptAt: string }>;
      };
    };
    assert.equal(triggerBody.success, true);
    assert.equal(triggerBody.data.resumedJob, false);
    assert.equal(triggerBody.data.enqueuedCount, 2);
    assert.equal(triggerBody.data.editorialReviewMandatory, true);
    assert.equal(triggerBody.data.autoPublishToSchoolInstances, false);

    // Durable job exists in authoritative acquisition store
    const durableJob = await store.getJobById(triggerBody.data.jobId);
    assert.ok(durableJob, 'Scheduler trigger must create a durable job in central_curriculum.curriculum_acquisition_jobs');
    assert.equal(durableJob.idempotencyKey, 'nerdc:annual-job:2026');
    assert.equal(durableJob.triggerMode, 'ANNUAL_SCHEDULE');

    // Rate-staggered schedule (at least 500ms apart -> <= 2/sec)
    assert.equal(enqueued.length, 2);
    const deltaMs = Date.parse(enqueued[1].scheduleTimeIso) - Date.parse(enqueued[0].scheduleTimeIso);
    assert.ok(deltaMs >= 500, `Expected >=500ms stagger between Cloud Tasks, got ${deltaMs}ms`);

    // Replay trigger resumes exact same durable job and deduplicates tasks
    const replayTrigger = await fetch(`${baseUrl}/api/v1/internal/nerdc/acquisition/annual-trigger`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${schedulerToken}`,
      },
      body: JSON.stringify({ cycleYear: 2026, maxBatchSize: 2 }),
    });
    assert.equal(replayTrigger.status, 202);
    const replayBody = (await replayTrigger.json()) as {
      data: { jobId: string; resumedJob: boolean; enqueuedCount: number; deduplicatedCount: number };
    };
    assert.equal(replayBody.data.jobId, triggerBody.data.jobId);
    assert.equal(replayBody.data.resumedJob, true);
    assert.equal(replayBody.data.enqueuedCount, 0);
    assert.equal(replayBody.data.deduplicatedCount, 2);

    // Worker executes first task over authenticated OIDC HTTP
    const firstTaskId = triggerBody.data.tasks[0].taskId;
    const workerRes = await fetch(`${baseUrl}/api/v1/internal/nerdc/acquisition/worker`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${workerToken}`,
      },
      body: JSON.stringify({ taskId: firstTaskId }),
    });
    assert.equal(workerRes.status, 200);
    const workerBody = (await workerRes.json()) as {
      data: {
        outcome: string;
        task: {
          status: string;
          acquiredDocumentId: string;
          extractedArtifactId: string;
          documentSha256: string;
          changesDetectedCount: number;
        };
      };
    };
    assert.equal(workerBody.data.outcome, 'succeeded');
    assert.equal(workerBody.data.task.status, 'succeeded');
    assert.ok(workerBody.data.task.acquiredDocumentId);
    assert.ok(workerBody.data.task.extractedArtifactId);
    assert.ok(workerBody.data.task.changesDetectedCount > 0, 'curriculumDiffEngine must detect changes against empty baseline');

    // Verify real bytes stored in authoritative CurriculumDocumentStorageAdapter & SHA-256 matches
    const storedDoc = await store.getDocumentById(workerBody.data.task.acquiredDocumentId);
    assert.ok(storedDoc);
    assert.equal(storedDoc.processingStatus, 'AWAITING_EDITORIAL_REVIEW');
    const storedBytes = await docStore.getDocumentBytes(storedDoc.storageObjectKey);
    assert.equal(storedBytes.toString('utf8'), SAMPLE_OFFICIAL_NERDC_HTML);
    const integrity = await orchestrator.verifyDocumentIntegrity(storedDoc.id);
    assert.equal(integrity.verified, true);
    assert.equal(integrity.actualSha256, storedDoc.sha256Checksum);

    // Verify extracted artifact & diff change records require mandatory human editorial review
    const artifacts = await store.listExtractedArtifacts();
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].requiresHumanReview, true);
    assert.equal(artifacts[0].validationStatus, 'AWAITING_EDITORIAL_REVIEW');
    assert.ok(artifacts[0].normalizedStructure.subjects.length >= 3);

    const changes = await store.listChangeRecords();
    assert.ok(changes.length > 0);
    for (const chg of changes) {
      assert.equal(chg.editorialReviewStatus, 'AWAITING_EDITORIAL_REVIEW');
    }

    // Duplicate delivery of same taskId returns 200 already_terminal and NEVER duplicates document
    const duplicateDelivery = await fetch(`${baseUrl}/api/v1/internal/nerdc/acquisition/worker`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${workerToken}`,
      },
      body: JSON.stringify({ taskId: firstTaskId }),
    });
    assert.equal(duplicateDelivery.status, 200);
    const dupBody = (await duplicateDelivery.json()) as { data: { outcome: string } };
    assert.equal(dupBody.data.outcome, 'already_terminal');
    assert.equal((await store.listDocuments()).length, 1);

    // Worker autoPublishToSchools=true rejected 403
    const workerAutoPub = await fetch(`${baseUrl}/api/v1/internal/nerdc/acquisition/worker`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${workerToken}`,
      },
      body: JSON.stringify({ taskId: triggerBody.data.tasks[1].taskId, autoPublishToSchools: true }),
    });
    assert.equal(workerAutoPub.status, 403);
    assert.equal(((await workerAutoPub.json()) as { code: string }).code, 'NERDC_AUTO_PUBLISH_FORBIDDEN');
  } finally {
    server.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('3, 4 & 5: GoogleCloudTasksEnqueuer REST v2 payload, HTTP 409 idempotency, standby fail-closed, and batch limit >25 rejected', async () => {
  const captured: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  let callIndex = 0;

  const enqueuer = new GoogleCloudTasksEnqueuer({
    projectId: NERDC_PRODUCTION_SCHEDULE_CONTRACT.projectId,
    region: NERDC_PRODUCTION_SCHEDULE_CONTRACT.region,
    getAccessToken: async () => 'adc-test-token-123',
    fetchImpl: async (url, init) => {
      callIndex += 1;
      const headers = new Headers(init?.headers);
      captured.push({
        url: String(url),
        auth: headers.get('authorization'),
        body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
      });
      if (callIndex === 2) {
        return new Response(JSON.stringify({ error: { code: 409, status: 'ALREADY_EXISTS' } }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          name: `projects/curious-subject-477114-e4/locations/europe-west1/queues/nerdc-curriculum-acquisition-queue/tasks/${buildDeterministicCloudTaskId('nerdc:2026:src-1')}`,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const first = await enqueuer.enqueueTask({
    queueName: NERDC_PRODUCTION_SCHEDULE_CONTRACT.cloudTasksQueue,
    taskName: 'ignored-legacy-name',
    targetUrl: WORKER_URL,
    oidcServiceAccountEmail: NERDC_PRODUCTION_SCHEDULE_CONTRACT.workerServiceAccount,
    oidcAudience: TEST_AUDIENCE,
    scheduleTimeIso: '2026-08-15T01:00:00.000Z',
    payload: { taskId: 'ntask_1', idempotencyKey: 'nerdc:2026:src-1' },
  });
  assert.equal(first.alreadyExisted, false);
  assert.equal(captured[0].auth, 'Bearer adc-test-token-123');
  assert.ok(captured[0].url.includes('/projects/curious-subject-477114-e4/locations/europe-west1/queues/nerdc-curriculum-acquisition-queue/tasks'));
  const taskObj = captured[0].body.task as {
    name: string;
    httpRequest: { url: string; oidcToken: { serviceAccountEmail: string; audience: string } };
  };
  assert.equal(taskObj.httpRequest.url, WORKER_URL);
  assert.equal(
    taskObj.httpRequest.oidcToken.serviceAccountEmail,
    NERDC_PRODUCTION_SCHEDULE_CONTRACT.workerServiceAccount,
  );
  assert.equal(taskObj.httpRequest.oidcToken.audience, TEST_AUDIENCE);

  // HTTP 409 ALREADY_EXISTS handled cleanly as idempotent deduplication
  const second = await enqueuer.enqueueTask({
    queueName: NERDC_PRODUCTION_SCHEDULE_CONTRACT.cloudTasksQueue,
    taskName: 'ignored-legacy-name',
    targetUrl: WORKER_URL,
    oidcServiceAccountEmail: NERDC_PRODUCTION_SCHEDULE_CONTRACT.workerServiceAccount,
    oidcAudience: TEST_AUDIENCE,
    scheduleTimeIso: '2026-08-15T01:00:00.000Z',
    payload: { taskId: 'ntask_1', idempotencyKey: 'nerdc:2026:src-1' },
  });
  assert.equal(second.alreadyExisted, true);

  // Standby enqueuer fails closed
  const standby = new StandbyCloudTasksEnqueuer();
  await assert.rejects(() => standby.enqueueTask(), /NERDC_CLOUD_TASKS_DISPATCH_DISABLED/);

  // Batch limit > 25 rejected
  const store = new InMemoryCurriculumAcquisitionStore();
  const { docStore, rootDir } = makeTempDocStore();
  try {
    const coord = new NerdcProductionTaskCoordinator({
      orchestrator: new CurriculumAcquisitionOrchestrator({
        store,
        documentStore: docStore,
        httpClient: new NerdcHttpClient(),
      }),
      taskStore: new InMemoryNerdcTaskStateStore(),
      tasksEnqueuer: enqueuer,
      workerTargetUrl: WORKER_URL,
      expectedOidcAudience: TEST_AUDIENCE,
    });
    await assert.rejects(
      () =>
        coord.handleAnnualSchedulerTrigger({
          callerServiceAccount: NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount,
          oidcAudience: TEST_AUDIENCE,
          cycleYear: 2026,
          maxBatchSize: 26,
        }),
      (err: unknown) => err instanceof NerdcProductionExecutionError && err.code === 'NERDC_BATCH_LIMIT_EXCEEDED',
    );
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('5 & 6: Process restart recovery & expired lease takeover without duplicating documents', async () => {
  const store = new InMemoryCurriculumAcquisitionStore();
  for (const s of buildOfficialNerdcSeedSources().slice(0, 1)) {
    await store.upsertSource(s);
  }
  const { docStore, rootDir } = makeTempDocStore();
  const durableTaskStore = new InMemoryNerdcTaskStateStore();
  let fakeNowMs = Date.parse('2026-08-15T01:00:00.000Z');

  const makeCoordinator = () =>
    new NerdcProductionTaskCoordinator({
      orchestrator: new CurriculumAcquisitionOrchestrator({
        store,
        documentStore: docStore,
        httpClient: new NerdcHttpClient({
          fetchImpl: async () =>
            new Response(SAMPLE_OFFICIAL_NERDC_HTML, {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            }),
        }),
      }),
      taskStore: durableTaskStore,
      tasksEnqueuer: {
        enqueueTask: async (i) => ({ taskName: i.taskName }),
      },
      workerTargetUrl: WORKER_URL,
      expectedOidcAudience: TEST_AUDIENCE,
      nowFn: () => fakeNowMs,
    });

  try {
    // Instance #1 schedules and worker-A claims lease then crashes
    const coordBeforeRestart = makeCoordinator();
    const dispatched = await coordBeforeRestart.handleAnnualSchedulerTrigger({
      callerServiceAccount: NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount,
      oidcAudience: TEST_AUDIENCE,
      cycleYear: 2026,
      maxBatchSize: 1,
    });
    const taskId = dispatched.tasks[0].taskId;
    await coordBeforeRestart.claimTaskLease(taskId, 'worker-A', 30_000);

    // Instance #2 boots after Cloud Run restart
    const coordAfterRestart = makeCoordinator();
    // While lease is still active (t+10s), worker-B gets 409 NERDC_LEASE_CONFLICT
    fakeNowMs += 10_000;
    await assert.rejects(
      () => coordAfterRestart.claimTaskLease(taskId, 'worker-B', 30_000),
      (err: unknown) => err instanceof NerdcProductionExecutionError && err.code === 'NERDC_LEASE_CONFLICT',
    );

    // Once lease expires (t+35s), worker-B safely recovers task and executes it
    fakeNowMs += 25_000;
    const recoveredClaim = await coordAfterRestart.claimTaskLease(taskId, 'worker-B', 30_000);
    assert.equal(recoveredClaim.leaseOwner, 'worker-B');

    // Stale worker-A is rejected if it wakes up late
    await assert.rejects(
      () => coordAfterRestart.executeClaimedTask({ taskId, workerId: 'worker-A' }),
      (err: unknown) => err instanceof NerdcProductionExecutionError && err.code === 'NERDC_LEASE_CONFLICT',
    );

    // Worker-B finishes execution cleanly
    const finished = await coordAfterRestart.executeClaimedTask({ taskId, workerId: 'worker-B' });
    assert.equal(finished.status, 'succeeded');
    assert.equal((await store.listDocuments()).length, 1);

    // Job transitioned cleanly to COMPLETED with honest 12-class coverage
    const job = await store.getJobById(dispatched.jobId);
    assert.ok(job);
    assert.equal(job.status, 'COMPLETED');
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('8, 10, 11 & 13: Storage failure never writes metadata without bytes; retry backoff, dead-lettering, auditable recovery & honest 12-class coverage', async () => {
  const store = new InMemoryCurriculumAcquisitionStore();
  for (const s of buildOfficialNerdcSeedSources().slice(0, 2)) {
    await store.upsertSource(s);
  }
  const { docStore, rootDir } = makeTempDocStore();
  const taskStore = new InMemoryNerdcTaskStateStore();
  let fakeNowMs = Date.parse('2026-08-15T01:00:00.000Z');
  let failHttp = true;

  try {
    // Part A: Storage outage -> ZERO metadata rows inserted without bytes
    const failingDocStore = {
      ...docStore,
      provider: docStore.provider,
      bucketName: docStore.bucketName,
      putImmutableDocument: async () => {
        throw new Error('SUPABASE_STORAGE_UNAVAILABLE: simulated outage');
      },
      getDocumentBytes: docStore.getDocumentBytes.bind(docStore),
      verifyDocumentChecksum: docStore.verifyDocumentChecksum.bind(docStore),
      putExtractedText: docStore.putExtractedText.bind(docStore),
      deleteImmutableDocument: docStore.deleteImmutableDocument.bind(docStore),
    };
    const storageFailOrchestrator = new CurriculumAcquisitionOrchestrator({
      store,
      documentStore: failingDocStore,
      httpClient: new NerdcHttpClient({
        fetchImpl: async () =>
          new Response(SAMPLE_OFFICIAL_NERDC_HTML, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      }),
    });
    const storageFailCoord = new NerdcProductionTaskCoordinator({
      orchestrator: storageFailOrchestrator,
      taskStore: new InMemoryNerdcTaskStateStore(),
      tasksEnqueuer: { enqueueTask: async (i) => ({ taskName: i.taskName }) },
      workerTargetUrl: WORKER_URL,
      expectedOidcAudience: TEST_AUDIENCE,
      nowFn: () => fakeNowMs,
    });
    const sfDispatch = await storageFailCoord.handleAnnualSchedulerTrigger({
      callerServiceAccount: NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount,
      oidcAudience: TEST_AUDIENCE,
      cycleYear: 2025,
      maxBatchSize: 1,
    });
    const sfDelivery = await storageFailCoord.handleWorkerTaskDelivery({
      taskId: sfDispatch.tasks[0].taskId,
      workerId: 'worker-storage-check',
    });
    assert.equal(sfDelivery.outcome, 'retry_scheduled');
    assert.equal(
      (await store.listDocuments()).length,
      0,
      'Must NEVER insert acquired_documents metadata when original bytes failed to persist',
    );

    // Part B: Exponential backoff retries -> dead-letter -> auditable recovery -> honest 12-class matrix
    const recoveredEnqueues: string[] = [];
    const orchestrator = new CurriculumAcquisitionOrchestrator({
      store,
      documentStore: docStore,
      httpClient: new NerdcHttpClient({
        maxRetries: 0,
        fetchImpl: async () => {
          if (failHttp) {
            return new Response('Upstream maintenance', { status: 503 });
          }
          return new Response(SAMPLE_OFFICIAL_NERDC_HTML, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        },
      }),
    });
    const coord = new NerdcProductionTaskCoordinator({
      orchestrator,
      taskStore,
      tasksEnqueuer: {
        enqueueTask: async (i) => {
          recoveredEnqueues.push(i.taskName);
          return { taskName: i.taskName };
        },
      },
      workerTargetUrl: WORKER_URL,
      expectedOidcAudience: TEST_AUDIENCE,
      nowFn: () => fakeNowMs,
    });

    const dispatch = await coord.handleAnnualSchedulerTrigger({
      callerServiceAccount: NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount,
      oidcAudience: TEST_AUDIENCE,
      cycleYear: 2026,
      maxBatchSize: 1,
    });
    const taskId = dispatch.tasks[0].taskId;

    const backoffDelays: number[] = [];
    for (let attempt = 1; attempt <= NERDC_PRODUCTION_SCHEDULE_CONTRACT.maxRetryAttempts; attempt += 1) {
      const beforeMs = fakeNowMs;
      const res = await coord.handleWorkerTaskDelivery({
        taskId,
        workerId: `worker-retry-${attempt}`,
      });
      if (attempt < NERDC_PRODUCTION_SCHEDULE_CONTRACT.maxRetryAttempts) {
        assert.equal(res.outcome, 'retry_scheduled');
        assert.equal(res.retryable, true);
        backoffDelays.push(Date.parse(res.task.nextAttemptAt) - beforeMs);
        fakeNowMs += 5_000;
      } else {
        assert.equal(res.outcome, 'dead_letter');
        assert.equal(res.retryable, false);
        assert.ok(res.task.deadLetteredAt);
      }
    }

    // Verify exponential backoff increases (30s, 60s, 120s, 240s)
    assert.deepEqual(backoffDelays, [30_000, 60_000, 120_000, 240_000]);
    const deadLetters = await coord.getDeadLetterTasks();
    assert.equal(deadLetters.length, 1);
    assert.equal(deadLetters[0].taskId, taskId);

    const deadJob = await store.getJobById(dispatch.jobId);
    assert.equal(deadJob?.status, 'DEAD_LETTERED');

    // Auditable dead-letter recovery -> source recovers -> succeeds cleanly
    failHttp = false;
    const recovered = await coord.recoverDeadLetterTask({
      taskId,
      actor: 'chief-editor@curriculumflow.com.ng',
      oidcAudience: TEST_AUDIENCE,
    });
    assert.equal(recovered.status, 'queued');
    assert.equal(recovered.attemptCount, 0);
    assert.equal(recovered.recoveredBy, 'chief-editor@curriculumflow.com.ng');
    assert.ok(recovered.recoveredAt);

    const postRecovery = await coord.handleWorkerTaskDelivery({
      taskId,
      workerId: 'worker-post-recovery',
    });
    assert.equal(postRecovery.outcome, 'succeeded');

    // Verify honest 12-class coverage reporting (Primary 1-6, JSS 1-3, SSS 1-3)
    const coverage = await orchestrator.getClassCoverageMatrix();
    assert.equal(coverage.totalRequiredClasses, 12);
    assert.deepEqual(
      coverage.perClass.map((c) => c.classGradeName),
      [...ALL_NIGERIAN_CLASS_LEVELS],
    );
    // Discovery/acquisition must NEVER fabricate published complete official syllabi
    assert.equal(coverage.classesWithPublishedContent, 0);
    assert.equal(coverage.isCompleteAcrossAll12Classes, false);
    assert.ok(coverage.summaryWarnings.length > 0);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('12 & 14: Migration 115 registry/SQL guardrails and PostgresNerdcTaskStateStore parameterized SQL verification', async () => {
  // Verify Migration 115 file & canonical registry closure
  const migrationPath = path.join(
    process.cwd(),
    'src/db/migrations/115_nerdc_production_execution_durable_tasks.sql',
  );
  assert.ok(fs.existsSync(migrationPath), 'Migration 115 SQL file must exist');
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS central_curriculum\.curriculum_acquisition_tasks/);
  assert.match(sql, /CHECK \(editorial_review_required = true\)/);
  assert.match(sql, /CHECK \(auto_publish_blocked = true\)/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /REVOKE ALL ON TABLE central_curriculum\.curriculum_acquisition_tasks FROM PUBLIC/);

  const entry = getCanonicalMigrationEntry(115);
  assert.ok(entry);
  assert.equal(entry.databaseTarget, 'control_plane_central_db');
  assert.equal(entry.standaloneSchoolSafe, false);
  const standaloneClosure = resolveCanonicalMigrationClosure({
    features: ['curriculum_intelligence'],
    centralServices: ['central_curriculum'],
    standaloneSchoolDatabaseOnly: true,
  });
  assert.ok(
    standaloneClosure.excludedControlPlaneOnlyMigrations.includes(115),
    'Migration 115 must be excluded from standalone school databases',
  );
  const m115Violations = standaloneClosure.brokenStandaloneDependencies.filter(
    (v) => v.migrationVersion === 115 || v.excludedDependencyVersion === 115,
  );
  assert.equal(m115Violations.length, 0);

  // Verify PostgresNerdcTaskStateStore uses strictly parameterized SQL ($1, $2...)
  const executedQueries: Array<{ text: string; params: unknown[] }> = [];
  const sampleRow = {
    task_id: 'ntask_pg_1',
    idempotency_key: 'nerdc:2026:src-1',
    cycle_year: 2026,
    job_id: 'acq-1',
    source_id: 'src-1',
    official_url: 'https://www.nerdc.org.ng/CurriculumView.aspx',
    cloud_task_name: null,
    status: 'leased',
    attempt_count: 0,
    max_attempts: 5,
    next_attempt_at: '2026-08-15T01:00:00.000Z',
    lease_owner: 'worker-pg-1',
    lease_expires_at: '2026-08-15T01:02:00.000Z',
    last_error: null,
    acquired_document_id: null,
    extracted_artifact_id: null,
    document_sha256: null,
    changes_detected_count: 0,
    editorial_review_required: true,
    auto_publish_blocked: true,
    dead_lettered_at: null,
    recovered_by: null,
    recovered_at: null,
    created_at: '2026-08-15T01:00:00.000Z',
    updated_at: '2026-08-15T01:00:00.000Z',
  };
  const mockPool = {
    query: async (text: string, params: unknown[] = []) => {
      executedQueries.push({ text, params });
      return { rows: [sampleRow] };
    },
  } as unknown as Pool;

  const pgTaskStore = new PostgresNerdcTaskStateStore(mockPool);
  const claim = await pgTaskStore.claimTaskLease({
    taskId: 'ntask_pg_1',
    workerId: 'worker-pg-1',
    leaseDurationMs: 120_000,
    nowMs: Date.parse('2026-08-15T01:00:00.000Z'),
  });
  assert.equal(claim.outcome, 'claimed');
  assert.equal(claim.task?.taskId, 'ntask_pg_1');
  assert.match(executedQueries[0].text, /lease_expires_at <= \$4::timestamptz/);
  assert.deepEqual(executedQueries[0].params.slice(0, 2), ['ntask_pg_1', 'worker-pg-1']);
});
