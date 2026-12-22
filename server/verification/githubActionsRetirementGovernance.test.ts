import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  auditCicdAuthority,
  REQUIRED_CLOUD_BUILD_PIPELINES
} from '../../scripts/governance/verify-cicd-authority';
import {
  assertNotLegacyGitHubActionsPlatform,
  CloudBuildExecutionAdapter,
  CsIimeCloudBuildError
} from '../csiime/cloudBuildExecutionAdapter';
import { CsIimeAuthorizationGovernance } from '../csiime/authorizationGovernance';
import { CsIimeExecutionEngine } from '../csiime/executionEngine';
import { InMemoryCsIimeLedgerStore } from '../csiime/ledgerRepository';
import { CsIimeProviderAdapterRegistry } from '../csiime/providerAdapters';
import { createCsIimeRouter } from '../csiime/routes';

const execFileAsync = promisify(execFile);

test('GitHub Actions is completely retired and Google Cloud Build is the sole CI/CD authority in this repository (all 14 invariants)', () => {
  const result = auditCicdAuthority(process.cwd());
  assert.equal(
    result.passed,
    true,
    `CI/CD authority audit failed: ${JSON.stringify(result, null, 2)}`
  );
  assert.equal(result.githubRole, 'SOURCE_CODE_AND_VERSION_HISTORY_ONLY');
  assert.equal(result.soleCiCdAuthority, 'GOOGLE_CLOUD_BUILD');
  assert.equal(result.enforcedInvariantsCount, 14);
  assert.deepEqual(result.githubWorkflowFilesFound, []);
  assert.deepEqual(result.githubActionFilesFound, []);
  assert.deepEqual(result.competingCiCdFilesFound, []);
  assert.deepEqual(result.missingCloudBuildPipelines, []);
  assert.deepEqual(result.cloudBuildInvariantViolations, []);
  assert.deepEqual(result.legacyExecutionViolations, []);
  assert.equal(result.checkedCloudBuildPipelines.length, REQUIRED_CLOUD_BUILD_PIPELINES.length);
});

test('Anti-reintroduction gate rejects reintroduced GitHub Actions workflows, composite actions, legacy adapter, dispatch token, or competing CI/CD configs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curriculum-cicd-gate-'));
  try {
    // Copy required Cloud Build pipelines & authoritative Cloud Build adapter into temp repo
    for (const rel of [
      ...REQUIRED_CLOUD_BUILD_PIPELINES,
      'server/csiime/cloudBuildExecutionAdapter.ts',
      'deploy/cloud-build/validation-triggers.yaml',
      'deploy/cloud-build/deployment-triggers.yaml',
      'deploy/cloud-build/privileged-execution-triggers.yaml',
      'deploy/cloud-build/shell-script-governance-triggers.yaml'
    ]) {
      const dst = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(process.cwd(), rel), dst);
    }

    // Clean temp repo passes
    assert.equal(auditCicdAuthority(tmpDir).passed, true);

    // 1. Reintroducing .github/workflows/ci.yml must FAIL
    const ghWorkflow = path.join(tmpDir, '.github', 'workflows', 'ci.yml');
    fs.mkdirSync(path.dirname(ghWorkflow), { recursive: true });
    fs.writeFileSync(ghWorkflow, 'name: Rogue CI\non: push\njobs: {}\n', 'utf8');
    const withGh = auditCicdAuthority(tmpDir);
    assert.equal(withGh.passed, false);
    assert.deepEqual(withGh.githubWorkflowFilesFound, ['.github/workflows/ci.yml']);
    fs.rmSync(ghWorkflow);

    // 2. Reintroducing composite action (.github/actions/deploy/action.yml) must FAIL
    const compositeAction = path.join(tmpDir, '.github', 'actions', 'deploy', 'action.yml');
    fs.mkdirSync(path.dirname(compositeAction), { recursive: true });
    fs.writeFileSync(compositeAction, 'name: Rogue Action\nruns:\n  using: composite\n', 'utf8');
    const withAction = auditCicdAuthority(tmpDir);
    assert.equal(withAction.passed, false);
    assert.ok(withAction.githubActionFilesFound.includes('.github/actions/deploy/action.yml'));
    fs.rmSync(compositeAction);

    // 3. Reintroducing server/csiime/githubActionsAdapter.ts must FAIL
    const legacyAdapter = path.join(tmpDir, 'server', 'csiime', 'githubActionsAdapter.ts');
    fs.writeFileSync(legacyAdapter, 'export class GitHubActionsExecutionAdapter {}\n', 'utf8');
    const withLegacyAdapter = auditCicdAuthority(tmpDir);
    assert.equal(withLegacyAdapter.passed, false);
    assert.ok(
      withLegacyAdapter.legacyExecutionViolations.some((v) =>
        v.includes('server/csiime/githubActionsAdapter.ts')
      )
    );
    fs.rmSync(legacyAdapter);

    // 4. Reintroducing GITHUB_ACTIONS_DISPATCH_TOKEN in .env.example must FAIL
    const envFile = path.join(tmpDir, '.env.example');
    fs.writeFileSync(envFile, 'GITHUB_ACTIONS_DISPATCH_TOKEN=ghp_legacy\n', 'utf8');
    const withToken = auditCicdAuthority(tmpDir);
    assert.equal(withToken.passed, false);
    assert.ok(
      withToken.legacyExecutionViolations.some((v) =>
        v.includes('GITHUB_ACTIONS_DISPATCH_TOKEN')
      )
    );
    fs.rmSync(envFile);

    // 5. Reintroducing a competing CI/CD config (.gitlab-ci.yml) must FAIL
    const gitlabCi = path.join(tmpDir, '.gitlab-ci.yml');
    fs.writeFileSync(gitlabCi, 'stages: [test]\n', 'utf8');
    const withGitlab = auditCicdAuthority(tmpDir);
    assert.equal(withGitlab.passed, false);
    assert.deepEqual(withGitlab.competingCiCdFilesFound, ['.gitlab-ci.yml']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Runtime negative checks: legacy /api/v1/csiime/github/* routes return HTTP 410 Gone, worker & adapter reject github_actions', async () => {
  // 1. Adapter guard rejects legacy github_actions / .github/workflows / workflow_dispatch fail-closed (HTTP 410)
  for (const legacyInput of [
    { executionPlatform: 'github_actions' },
    { executionPlatform: 'GITHUB_ACTIONS' },
    { workflowFile: '.github/workflows/csiime-governed-execution.yml' },
    { eventName: 'workflow_dispatch' }
  ]) {
    assert.throws(
      () => assertNotLegacyGitHubActionsPlatform(legacyInput),
      (err: unknown) =>
        err instanceof CsIimeCloudBuildError &&
        err.code === 'GITHUB_ACTIONS_EXECUTION_RETIRED' &&
        err.httpStatus === 410
    );
  }

  // 2. ExecutionEngine rejects retired provider 'github_actions' in execution plans
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger);
  const cloudBuildAdapter = new CloudBuildExecutionAdapter(ledger, governance);
  const adapters = new CsIimeProviderAdapterRegistry();
  adapters.register(cloudBuildAdapter);
  const engine = new CsIimeExecutionEngine(ledger, governance, adapters, { cloudBuildAdapter });

  const plan = await engine.planner.createPlan({
    tenantId: 'school-legacy-test',
    schoolId: 'school-legacy-test',
    applicationInstanceId: 'inst-legacy-test',
    projectId: 'curious-subject-477114-e4',
    environment: 'staging',
    createdBy: 'platform-admin@curriculum.ng',
    steps: [
      {
        stepKey: 'legacy-step',
        provider: 'github_actions' as unknown as 'cloud_build',
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'curriculum-flow-legacy',
        operation: 'create',
        adapterOrScriptRef: 'legacy-ref',
        expectedConfiguration: {},
        dependsOn: [],
        rollbackSupported: false,
        destructive: false,
        requiresPiam: true,
        requiresHumanApproval: true,
        requiredPermissions: ['run.services.create'],
        verificationProcedure: 'none',
        recoveryStrategy: 'none'
      }
    ]
  });

  await assert.rejects(
    () =>
      engine.executePlan({
        planId: plan.planId,
        idempotencyKey: 'legacy-gh-plan-test-001',
        executionIdentity: 'curriculum-ci-deployer',
        requestedBy: 'platform-admin@curriculum.ng'
      }),
    /LEGACY_EXECUTION_PLATFORM_RETIRED|retired provider 'github_actions'/
  );

  // 3. Governed worker CLI rejects EXECUTION_PLATFORM=github_actions fail-closed
  await assert.rejects(
    () =>
      execFileAsync(process.execPath, ['scripts/csiime-worker/governed-worker.mjs', 'retrieve-and-verify'], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          EXECUTION_PLATFORM: 'github_actions'
        }
      }),
    /GITHUB_ACTIONS_EXECUTION_RETIRED/
  );

  // 4. Express router returns HTTP 410 Gone with GITHUB_ACTIONS_EXECUTION_RETIRED on all 6 retired /github/* endpoints
  const WORKER_SECRET = 'test-worker-secret-410-check-0123456789';
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/csiime',
    createCsIimeRouter({
      engine,
      workerAuthSecret: WORKER_SECRET,
      resolveCaller: () => ({
        authenticated: true,
        userId: 'super-admin',
        role: 'super_admin',
        isPlatformAdmin: true
      })
    })
  );

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}/api/v1/csiime`;

    const retiredEndpoints: Array<{ method: string; path: string }> = [
      { method: 'POST', path: '/github/dispatch' },
      { method: 'GET', path: '/github/runs' },
      { method: 'GET', path: '/github/runs/dispatch-123' },
      { method: 'POST', path: '/github/runs/dispatch-123/environment-approval' },
      { method: 'POST', path: '/github/runs/dispatch-123/claim' },
      { method: 'POST', path: '/github/runs/dispatch-123/reconcile' }
    ];

    for (const ep of retiredEndpoints) {
      const resp = await fetch(`${base}${ep.path}`, {
        method: ep.method,
        headers: { 'Content-Type': 'application/json' },
        body: ep.method === 'POST' ? JSON.stringify({}) : undefined
      });
      assert.equal(resp.status, 410, `Expected HTTP 410 Gone for ${ep.method} ${ep.path}`);
      const json = (await resp.json()) as { code: string; authoritativePlatform: string };
      assert.equal(json.code, 'GITHUB_ACTIONS_EXECUTION_RETIRED');
      assert.equal(json.authoritativePlatform, 'GOOGLE_CLOUD_BUILD');
    }

    // Worker token alone MUST NOT bypass auth on retired /github/runs/* endpoints (401 when unauthenticated caller)
    const workerOnlyApp = express();
    workerOnlyApp.use(express.json());
    workerOnlyApp.use(
      '/api/v1/csiime',
      createCsIimeRouter({
        engine,
        workerAuthSecret: WORKER_SECRET,
        resolveCaller: () => ({ authenticated: false, userId: '', role: '', isPlatformAdmin: false })
      })
    );
    const workerSrv = await new Promise<ReturnType<typeof workerOnlyApp.listen>>((resolve) => {
      const s = workerOnlyApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const wPort = (workerSrv.address() as AddressInfo).port;
      const wResp = await fetch(`http://127.0.0.1:${wPort}/api/v1/csiime/github/runs/dispatch-123/claim`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSIIME-Worker-Token': WORKER_SECRET
        },
        body: JSON.stringify({})
      });
      assert.equal(wResp.status, 401, 'Worker token must NOT authorize retired /github/runs/* paths');
    } finally {
      workerSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => workerSrv.close(() => resolve()));
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
