import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = process.cwd();
const WORKFLOWS_DIR = path.join(REPO_ROOT, '.github/workflows');

const EXPECTED_PROJECT_ID = 'curious-subject-477114-e4';
const EXPECTED_REGION = 'europe-west1';
const EXPECTED_AR_PREFIX = `${EXPECTED_REGION}-docker.pkg.dev/${EXPECTED_PROJECT_ID}/curriculum-registry/`;
const EXPECTED_WIF_PROVIDER =
  'projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/providers/github-actions-provider';
const EXPECTED_CI_SA = `curriculum-ci-deployer@${EXPECTED_PROJECT_ID}.iam.gserviceaccount.com`;

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr !== 'object') {
        srv.close();
        reject(new Error('Failed to bind ephemeral port'));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

test('Blocker 2: Zero GitHub Actions workflows reference secrets.* in if: conditionals and all workflows have valid structure', () => {
  const workflowFiles = fs
    .readdirSync(WORKFLOWS_DIR)
    .filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'))
    .sort();

  assert.ok(workflowFiles.length >= 7, `Expected >= 7 workflows, found ${workflowFiles.length}`);

  for (const file of workflowFiles) {
    const content = readRepoFile(`.github/workflows/${file}`);
    const lines = content.split('\n');

    // Verify no tab indentation (invalid YAML) and no secrets.* in if: conditionals
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      assert.doesNotMatch(line, /^\t/, `${file}:${idx + 1} contains tab indentation`);
      if (/^\s*if:/.test(line)) {
        assert.doesNotMatch(
          line,
          /\bsecrets\./,
          `${file}:${idx + 1} illegally references secrets.* inside an if: conditional`
        );
      }
    }

    // Verify required top-level keys exist
    assert.match(content, /^name:\s+\S/m, `${file} must declare a workflow name`);
    assert.match(content, /^on:/m, `${file} must declare triggers`);
    assert.match(content, /^jobs:/m, `${file} must declare jobs`);

    // Verify every action `uses:` reference is pinned to a 40-char immutable commit SHA
    const usesMatches = [...content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)];
    for (const match of usesMatches) {
      const ref = match[1];
      assert.match(
        ref,
        /@[0-9a-f]{40}$/,
        `${file} action '${ref}' must be pinned to a 40-char immutable commit SHA`
      );
    }
  }

  // Enforce zero SHA drift across all workflows for any shared third-party GitHub Action
  const actionPins = new Map<string, Set<string>>();
  for (const file of workflowFiles) {
    const content = readRepoFile(`.github/workflows/${file}`);
    for (const match of content.matchAll(/^\s*-?\s*uses:\s*([^@\s]+)@([0-9a-f]{40})\b/gm)) {
      const [, actionName, sha] = match;
      const pins = actionPins.get(actionName) ?? new Set<string>();
      pins.add(sha);
      actionPins.set(actionName, pins);
    }
  }
  for (const [actionName, shas] of actionPins.entries()) {
    assert.equal(
      shas.size,
      1,
      `Action '${actionName}' has drifted commit SHAs across workflows: ${[...shas].join(', ')}`
    );
  }
});

test('Blocker 1 & 2: CI and PostgreSQL provisioning workflows enforce npm ci, 10-schema non-owner role, checksums, and safe secret handling', () => {
  const ciWf = readRepoFile('.github/workflows/ci.yml');
  const pgWf = readRepoFile('.github/workflows/provision-postgresql-databases.yml');
  const pgScript = readRepoFile('deploy/provision-postgresql-databases.sh');

  // Bash syntax check on provisioning script
  execFileSync('bash', ['-n', path.join(REPO_ROOT, 'deploy/provision-postgresql-databases.sh')], {
    stdio: 'pipe'
  });

  const requiredSchemas = [
    'public',
    'production',
    'control_plane',
    'curriculum_flow',
    'central_curriculum',
    'central_textbooks',
    'school_finance',
    'attendance',
    'billing',
    'cloud_billing'
  ];

  for (const [label, content] of [
    ['ci.yml', ciWf],
    ['provision-postgresql-databases.sh', pgScript]
  ]) {
    for (const schema of requiredSchemas) {
      assert.match(
        content,
        new RegExp(`\\b${schema}\\b`),
        `${label} must grant non-owner runtime privileges on schema '${schema}'`
      );
    }
    assert.match(content, /NOSUPERUSER/, `${label} must enforce NOSUPERUSER on curriculum_runtime`);
    assert.match(content, /NOBYPASSRLS/, `${label} must enforce NOBYPASSRLS on curriculum_runtime`);
    assert.match(
      content,
      /REVOKE ALL ON (?:TABLE )?control_plane\.authorization_context_keys FROM PUBLIC/i,
      `${label} must revoke authorization_context_keys from PUBLIC`
    );
    assert.match(
      content,
      /REVOKE ALL ON (?:TABLE )?control_plane\.authorization_context_keys FROM (?:\$\{RUNTIME_ROLE\}|curriculum_runtime)/i,
      `${label} must revoke authorization_context_keys from runtime role`
    );
  }

  // CI checks reproducible install, checksum status, acceptance tests, and all production artifacts
  assert.match(ciWf, /run:\s*npm ci\b/);
  assert.doesNotMatch(ciWf, /run:\s*npm install\b/);
  assert.match(ciWf, /npm run db:migrate:status/);
  assert.match(ciWf, /npm run test:postgres:acceptance/);
  assert.match(ciWf, /npm run build:all/);
  assert.match(ciWf, /workflow_dispatch:/);

  // PostgreSQL workflow resolves connection mode via step-scoped env (zero secrets in if:, zero secret echo)
  assert.match(pgWf, /run:\s*npm ci\b/);
  assert.doesNotMatch(pgWf, /run:\s*npm install\b/);
  assert.match(pgWf, /id:\s*resolve_connection_mode/);
  assert.match(pgWf, /steps\.resolve_connection_mode\.outputs\.resolved_mode == 'direct-postgres'/);
  assert.match(pgWf, /steps\.resolve_connection_mode\.outputs\.resolved_mode == 'gcp-cloudsql'/);
  assert.match(pgWf, /server\/csiime\/\*\.test\.ts/);
  assert.match(pgWf, /server\/verification\/\*\.test\.ts/);
  assert.match(pgWf, /migrations \(001-082\)/);
  assert.match(pgWf, /migrations 001-082/);
  assert.doesNotMatch(pgWf, /001-063|001-079/);
  assert.doesNotMatch(pgWf, /echo[^\n]*\$\{?MIGRATION_DATABASE_URL\b/);
  assert.doesNotMatch(pgWf, /echo[^\n]*\$\{?CONTROL_PLANE_SECRET\b/);
  assert.match(pgScript, /migrations_applied_count >= 82/);
  assert.match(pgScript, /institutional_verification_rls_count == 9/);
});

test('Blocker 3 & 5: Cross-pipeline consistency across Cloud Build frontends and Unified Backend WIF pipeline', () => {
  const frontendValidationWorkflows = [
    {
      file: '.github/workflows/deploy-curriculum-server.yml',
      service: 'curriculum-server',
      runtimeSa: `cs-frontend-runtime@${EXPECTED_PROJECT_ID}.iam.gserviceaccount.com`,
      dockerfile: 'apps/curriculum-server/Dockerfile',
      concurrencyGroup: 'validate-curriculum-server-${{ github.ref }}'
    },
    {
      file: '.github/workflows/deploy-curriculum-flow.yml',
      service: 'curriculum-flow',
      runtimeSa: `cf-frontend-runtime@${EXPECTED_PROJECT_ID}.iam.gserviceaccount.com`,
      dockerfile: 'apps/curriculum-flow/Dockerfile',
      concurrencyGroup: 'validate-curriculum-flow-${{ github.ref }}'
    }
  ];

  const seenRuntimeSas = new Set<string>();

  for (const p of frontendValidationWorkflows) {
    const wf = readRepoFile(p.file);
    seenRuntimeSas.add(p.runtimeSa);

    assert.match(wf, new RegExp(`PROJECT_ID:\\s*${EXPECTED_PROJECT_ID}`), `${p.file} project ID`);
    assert.match(wf, new RegExp(`REGION:\\s*${EXPECTED_REGION}`), `${p.file} region`);
    assert.match(wf, new RegExp(`SERVICE_NAME:\\s*${p.service}`), `${p.file} service name`);
    assert.match(wf, new RegExp(`RUNTIME_SERVICE_ACCOUNT:\\s*${p.runtimeSa.replace(/\./g, '\\.')}`), `${p.file} runtime SA`);
    assert.ok(wf.includes(p.concurrencyGroup), `${p.file} concurrency group`);
    assert.match(wf, /cancel-in-progress:\s*false/, `${p.file} must not cancel in-progress runs`);
    assert.match(wf, new RegExp(`-f\\s+${p.dockerfile.replace(/\./g, '\\.')}`), `${p.file} must dry-run its dedicated Dockerfile`);
    assert.doesNotMatch(wf, /:latest\b/, `${p.file} must never reference :latest`);
    assert.doesNotMatch(wf, /\bgcloud\s+run\s+deploy\b/, `${p.file} must not bypass Cloud Build frontend deploy authority`);
    assert.doesNotMatch(wf, /\bdocker\s+push\b/, `${p.file} must not push images outside Cloud Build`);
    assert.doesNotMatch(wf, /google-github-actions\/auth/, `${p.file} must remain GCP-independent validation only`);
    assert.match(wf, /GITHUB_STEP_SUMMARY/, `${p.file} must publish validation summary`);
  }

  // Cloud Build holds exclusive frontend production deployment authority with canonical runtime SAs & immutable digests
  const cloudbuild = readRepoFile('cloudbuild.yaml');
  assert.match(cloudbuild, new RegExp(`_PROJECT_ID:\\s*${EXPECTED_PROJECT_ID}`));
  assert.match(cloudbuild, new RegExp(`_REGION:\\s*${EXPECTED_REGION}`));
  assert.match(cloudbuild, /_REPOSITORY:\s*curriculum-registry/);
  assert.match(cloudbuild, new RegExp(`_SERVER_RUNTIME_SA:\\s*cs-frontend-runtime@${EXPECTED_PROJECT_ID}\\.iam\\.gserviceaccount\\.com`));
  assert.match(cloudbuild, new RegExp(`_FLOW_RUNTIME_SA:\\s*cf-frontend-runtime@${EXPECTED_PROJECT_ID}\\.iam\\.gserviceaccount\\.com`));
  assert.match(cloudbuild, /_LEGACY_FORBIDDEN_SA:\s*vertex-express@/);
  assert.match(cloudbuild, /_CI_FORBIDDEN_RUNTIME_SA:\s*curriculum-ci-deployer@/);
  assert.match(cloudbuild, /--service-account="\$\{expected_runtime_sa\}"/);
  assert.match(cloudbuild, /IMMUTABLE_COMMIT_TAG_CONFLICT/);
  assert.match(cloudbuild, /@sha256:/);
  assert.doesNotMatch(cloudbuild, /:latest\b/);

  // Unified Backend retains its dedicated keyless WIF GitHub Actions deployment pipeline
  const backendRuntimeSa = `backend-runtime@${EXPECTED_PROJECT_ID}.iam.gserviceaccount.com`;
  seenRuntimeSas.add(backendRuntimeSa);
  const backendWf = readRepoFile('.github/workflows/deploy-unified-backend.yml');
  assert.match(backendWf, new RegExp(`PROJECT_ID:\\s*${EXPECTED_PROJECT_ID}`));
  assert.match(backendWf, new RegExp(`REGION:\\s*${EXPECTED_REGION}`));
  assert.match(backendWf, /SERVICE_NAME:\s*unified-backend/);
  assert.match(backendWf, new RegExp(`IMAGE_URI:\\s*${(`${EXPECTED_AR_PREFIX}unified-backend`).replace(/\./g, '\\.')}`));
  assert.match(backendWf, new RegExp(`WIF_PROVIDER:\\s*${EXPECTED_WIF_PROVIDER}`));
  assert.match(backendWf, new RegExp(`CI_SERVICE_ACCOUNT:\\s*${EXPECTED_CI_SA.replace(/\./g, '\\.')}`));
  assert.match(backendWf, new RegExp(`RUNTIME_SERVICE_ACCOUNT:\\s*${backendRuntimeSa.replace(/\./g, '\\.')}`));
  assert.ok(backendWf.includes('deploy-unified-backend-${{ github.ref }}'));
  assert.match(backendWf, /cancel-in-progress:\s*false/);
  assert.match(backendWf, /environment:\s*production/);
  assert.match(backendWf, /if:\s*github\.event_name != 'pull_request' && github\.ref == 'refs\/heads\/main'/);
  assert.match(backendWf, /-f\s+apps\/unified-backend\/Dockerfile/);
  assert.match(backendWf, /--service-account="\$RUNTIME_SERVICE_ACCOUNT"/);
  assert.match(backendWf, /DEPLOYED_SA" == "\$CI_SERVICE_ACCOUNT"/);
  assert.match(backendWf, /@sha256:/);
  assert.doesNotMatch(backendWf, /:latest\b/);
  assert.match(backendWf, /Verified keyless WIF identity/);
  assert.match(backendWf, /GITHUB_STEP_SUMMARY/);

  assert.equal(seenRuntimeSas.size, 3, 'All three services must maintain distinct runtime service accounts');

  // Verify curriculum-server workflow explicitly prevents canonical SA drift to legacy vertex-express
  const csWf = readRepoFile('.github/workflows/deploy-curriculum-server.yml');
  assert.doesNotMatch(csWf, /^\s*RUNTIME_SERVICE_ACCOUNT:\s*vertex-express@/m);

  // Verify unified-backend workflow watches backend manifests/scripts and does NOT trigger on frontend-only app paths
  assert.match(backendWf, /deploy\/cloud-run\/unified-backend-service\.yaml/);
  assert.match(backendWf, /scripts\/verify-migrations-static\.ts/);
  assert.match(backendWf, /'src\/db\/\*\*'/);
  assert.doesNotMatch(backendWf, /apps\/curriculum-server/);
  assert.doesNotMatch(backendWf, /apps\/curriculum-flow/);
  assert.doesNotMatch(backendWf, /src\/components/);
});

test('Blocker 5: Unified Backend Dockerfile and Knative spec isolate backend runtime and preserve backend-runtime SA', () => {
  const dockerfile = readRepoFile('apps/unified-backend/Dockerfile');
  const executableLines = dockerfile
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

  assert.match(executableLines, /RUN npm ci\b/);
  assert.match(executableLines, /RUN npm ci --omit=dev\b/);
  assert.match(executableLines, /npm run build:backend/);
  assert.match(executableLines, /ENV UNIFIED_BACKEND_API_ONLY=true/);
  assert.match(executableLines, /COPY --from=builder --chown=node:node \/app\/dist\/server\.cjs/);
  assert.match(executableLines, /COPY --from=builder --chown=node:node \/app\/src\/db\/migrations/);
  assert.match(executableLines, /USER node/);
  assert.match(executableLines, /CMD \["node", "dist\/server\.cjs"\]/);
  assert.doesNotMatch(executableLines, /\btsx\b/);
  assert.doesNotMatch(executableLines, /\bnpx\b/);
  assert.doesNotMatch(executableLines, /curriculum-server|curriculum-flow/);

  const serviceYaml = readRepoFile('deploy/cloud-run/unified-backend-service.yaml');
  assert.match(serviceYaml, /name:\s*unified-backend/);
  assert.match(serviceYaml, /serviceAccountName:\s*backend-runtime@curious-subject-477114-e4\.iam\.gserviceaccount\.com/);
  assert.match(serviceYaml, /path:\s*\/healthz/);
});

test('Blocker 5: Compiled unified-backend bundle (dist/server.cjs) boots cleanly in API-only production mode without Vite', async () => {
  const bundlePath = path.join(REPO_ROOT, 'dist/server.cjs');
  if (!fs.existsSync(bundlePath)) {
    execFileSync('npm', ['run', 'build:backend'], { cwd: REPO_ROOT, stdio: 'pipe' });
  }
  assert.ok(fs.existsSync(bundlePath), 'dist/server.cjs must exist after build:backend');

  const port = await getFreePort();
  const commitSha = 'smoke-test-commit-sha-p0';
  const kmsKeyVersion =
    'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-audit-signing/cryptoKeys/central-audit-ledger-signer/cryptoKeyVersions/1';
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const shimPath = path.join(os.tmpdir(), `curriculum-kms-smoke-shim-${process.pid}-${Date.now()}.cjs`);
  fs.writeFileSync(
    shimPath,
    [
      `'use strict';`,
      `const crypto = require('node:crypto');`,
      `const origFetch = globalThis.fetch;`,
      `const KMS_KEY_VERSION = ${JSON.stringify(kmsKeyVersion)};`,
      `const PUBLIC_KEY_PEM = ${JSON.stringify(publicKeyPem)};`,
      `const PRIVATE_KEY_PEM = ${JSON.stringify(privateKeyPem)};`,
      `globalThis.fetch = async function patchedFetch(input, init) {`,
      `  const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url);`,
      `  if (url.startsWith('http://metadata.google.internal/')) {`,
      `    return new Response(JSON.stringify({ access_token: 'smoke-test-kms-token', expires_in: 3600 }), {`,
      `      status: 200,`,
      `      headers: { 'Content-Type': 'application/json' }`,
      `    });`,
      `  }`,
      `  if (url === 'https://cloudkms.googleapis.com/v1/' + KMS_KEY_VERSION + '/publicKey') {`,
      `    return new Response(JSON.stringify({ pem: PUBLIC_KEY_PEM, algorithm: 'EC_SIGN_P256_SHA256', name: KMS_KEY_VERSION }), {`,
      `      status: 200,`,
      `      headers: { 'Content-Type': 'application/json' }`,
      `    });`,
      `  }`,
      `  if (url === 'https://cloudkms.googleapis.com/v1/' + KMS_KEY_VERSION + ':asymmetricSign') {`,
      `    const parsed = JSON.parse(String(init && init.body ? init.body : '{}'));`,
      `    const digest = Buffer.from(parsed.digest.sha256, 'base64');`,
      `    const sig = crypto.sign('sha256', digest, { key: PRIVATE_KEY_PEM, dsaEncoding: 'der' });`,
      `    return new Response(JSON.stringify({ signature: sig.toString('base64'), name: KMS_KEY_VERSION }), {`,
      `      status: 200,`,
      `      headers: { 'Content-Type': 'application/json' }`,
      `    });`,
      `  }`,
      `  return origFetch(input, init);`,
      `};`
    ].join('\n'),
    'utf8'
  );

  const child = spawn(process.execPath, ['--require', shimPath, bundlePath], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      UNIFIED_BACKEND_API_ONLY: 'true',
      BUILD_COMMIT_SHA: commitSha,
      K_SERVICE: 'unified-backend',
      CMAG_WORKER_DISABLED: 'true',
      DATABASE_URL: '',
      AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION: kmsKeyVersion
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });

  try {
    let healthy = false;
    for (let i = 0; i < 40; i += 1) {
      if (child.exitCode !== null) {
        throw new Error(`unified-backend exited prematurely with code ${child.exitCode}: ${stderr}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (res.status === 200) {
          healthy = true;
          const body = (await res.json()) as Record<string, unknown>;
          assert.equal(body.status, 'alive');
          assert.equal(body.service, 'unified-backend');
          assert.equal(body.runtime, 'unified-backend');
          assert.equal(body.commitSha, commitSha);
          assert.equal(res.headers.get('x-curriculum-service'), 'unified-backend');
          assert.equal(res.headers.get('x-curriculum-commit'), commitSha);
          break;
        }
      } catch {
        // wait until listening
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(healthy, `unified-backend /healthz did not become ready. stderr=${stderr}`);

    const apiHealthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(apiHealthRes.status, 200);
    const apiHealth = (await apiHealthRes.json()) as Record<string, unknown>;
    assert.equal(apiHealth.status, 'alive');
    assert.equal(apiHealth.service, 'unified-backend');
    assert.equal(apiHealth.commitSha, commitSha);

    const rootRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(rootRes.status, 200);
    const rootJson = (await rootRes.json()) as Record<string, unknown>;
    assert.equal(rootJson.runtime, 'unified-backend');
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    fs.rmSync(shimPath, { force: true });
  }
});

test('P0 Remediation: Software validation is decoupled from GCP deployment/billing and reports skipped deploys honestly', () => {
  const ciWf = readRepoFile('.github/workflows/ci.yml');
  assert.match(ciWf, /^\s*software-validation:/m, 'ci.yml must expose an independent software-validation job');
  assert.match(ciWf, /^\s*postgres-integration:/m, 'ci.yml must expose an independent postgres-integration job');
  assert.match(ciWf, /run:\s*npm run typecheck\b/, 'ci.yml must run TypeScript typecheck');
  assert.match(ciWf, /run:\s*npm run lint:eslint\b/, 'ci.yml must run ESLint static analysis');
  assert.match(ciWf, /npm run test:migrations:static/, 'ci.yml must run static migration discovery & integrity verification');
  assert.match(ciWf, /verify-p3-production-readiness\.ts/, 'ci.yml must execute the static P3 security readiness evaluator');
  assert.match(ciWf, /actions\/upload-artifact@[0-9a-f]{40}/, 'ci.yml must upload validation artifacts with SHA-pinned action');
  assert.doesNotMatch(ciWf, /google-github-actions\/auth/, 'ci.yml must remain completely GCP-independent');

  // Unified backend deployment workflow remains explicitly gated behind ENABLE_GCP_DEPLOYMENTS / confirm_gcp_deploy
  const backendDeployWf = readRepoFile('.github/workflows/deploy-unified-backend.yml');
  assert.match(
    backendDeployWf,
    /confirm_gcp_deploy:/,
    'deploy-unified-backend.yml must declare confirm_gcp_deploy workflow_dispatch boolean input'
  );
  assert.match(
    backendDeployWf,
    /vars\.ENABLE_GCP_DEPLOYMENTS == 'true' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.confirm_gcp_deploy == true\)/,
    'deploy-unified-backend.yml deploy job must require explicit GCP deployment authorization'
  );
  assert.match(backendDeployWf, /^\s*deployment-status:/m);
  assert.match(backendDeployWf, /NOT_EXECUTED \/ GATED/);
  assert.match(backendDeployWf, /actions\/upload-artifact@[0-9a-f]{40}/);

  // Frontend workflows are validation-only (Cloud Build holds deploy authority) and watch frontendBackendProxy.ts
  for (const feWfPath of [
    '.github/workflows/deploy-curriculum-server.yml',
    '.github/workflows/deploy-curriculum-flow.yml'
  ]) {
    const feWf = readRepoFile(feWfPath);
    assert.match(
      feWf,
      /server\/security\/frontendBackendProxy\.ts/,
      `${feWfPath} must watch server/security/frontendBackendProxy.ts`
    );
    assert.match(
      feWf,
      /'!src\/db\/\*\*'/,
      `${feWfPath} must exclude backend-only src/db/** from frontend path triggers`
    );
    assert.doesNotMatch(
      feWf,
      /tailwind\.config|postcss\.config/,
      `${feWfPath} must not retain obsolete Tailwind v3/PostCSS path globs`
    );
    assert.match(feWf, /^\s*deployment-status:/m, `${feWfPath} must publish honest validation status`);
    assert.match(feWf, /NOT_EXECUTED \(Cloud Build authority only/, `${feWfPath} must document Cloud Build deploy authority`);
    assert.match(feWf, /actions\/upload-artifact@[0-9a-f]{40}/, `${feWfPath} must upload validation artifacts with SHA-pinned action`);
  }

  // Unified backend validate job must verify static migrations and P3 security integrity
  const backendWf = readRepoFile('.github/workflows/deploy-unified-backend.yml');
  assert.match(backendWf, /npm run test:migrations:static/);
  assert.match(backendWf, /server\/p3SecurityIntegrity\.test\.ts/);

  // PostgreSQL provisioning workflow must separate ephemeral validation from target GCP provisioning
  const pgWf = readRepoFile('.github/workflows/provision-postgresql-databases.yml');
  assert.match(pgWf, /npm run test:migrations:static/);
  assert.match(pgWf, /server\/p3SecurityIntegrity\.test\.ts/);
  assert.match(pgWf, /confirm_gcp_infrastructure:/);
  assert.match(
    pgWf,
    /inputs\.mode == 'direct-postgres' \|\| vars\.ENABLE_GCP_DEPLOYMENTS == 'true' \|\| inputs\.confirm_gcp_infrastructure == true/,
    'provision-postgresql-databases.yml must gate GCP Cloud SQL target provisioning behind explicit authorization'
  );
  assert.match(pgWf, /^\s*provisioning-status:/m);
  assert.match(pgWf, /NOT_EXECUTED \/ GATED/);
  assert.match(pgWf, /actions\/upload-artifact@[0-9a-f]{40}/);
});

test('P0 Remediation: PIAM workflow uses reproducible npm ci, least-privilege runtime role, and zero static GCP credentials across all workflows', () => {
  const piamWf = readRepoFile('.github/workflows/piam-human-in-the-loop.yml');
  assert.match(piamWf, /run:\s*npm ci\b/, 'piam-human-in-the-loop.yml must use npm ci');
  assert.doesNotMatch(piamWf, /run:\s*npm install\b/, 'piam-human-in-the-loop.yml must not use npm install');
  assert.match(piamWf, /NOSUPERUSER/, 'piam-human-in-the-loop.yml must enforce NOSUPERUSER');
  assert.match(piamWf, /NOBYPASSRLS/, 'piam-human-in-the-loop.yml must enforce NOBYPASSRLS');
  assert.match(piamWf, /\bcloud_billing\b/, 'piam-human-in-the-loop.yml must include cloud_billing schema');

  const workflowFiles = fs
    .readdirSync(WORKFLOWS_DIR)
    .filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'));

  for (const file of workflowFiles) {
    const content = readRepoFile(`.github/workflows/${file}`);
    assert.doesNotMatch(
      content,
      /\b(GCP_SA_KEY|GOOGLE_APPLICATION_CREDENTIALS_JSON|credentials_json)\b/,
      `${file} must never use static GCP service account key secrets`
    );
  }
});

test('P0 Remediation: Frontend Dockerfiles copy shared frontendBackendProxy.ts and Postgres workflow invokes provisioning script via bash', () => {
  const csDockerfile = readRepoFile('apps/curriculum-server/Dockerfile');
  const cfDockerfile = readRepoFile('apps/curriculum-flow/Dockerfile');
  assert.match(
    csDockerfile,
    /COPY server\/security\/frontendBackendProxy\.ts \.\/server\/security\/frontendBackendProxy\.ts/,
    'apps/curriculum-server/Dockerfile must copy server/security/frontendBackendProxy.ts for build:server:runtime'
  );
  assert.match(
    cfDockerfile,
    /COPY server\/security\/frontendBackendProxy\.ts \.\/server\/security\/frontendBackendProxy\.ts/,
    'apps/curriculum-flow/Dockerfile must copy server/security/frontendBackendProxy.ts for build:flow:runtime'
  );

  const pgWf = readRepoFile('.github/workflows/provision-postgresql-databases.yml');
  assert.match(pgWf, /bash deploy\/provision-postgresql-databases\.sh/);
  assert.doesNotMatch(pgWf, /test -x deploy\/provision-postgresql-databases\.sh/);
  assert.match(pgWf, /NOT_EXECUTED \(blocked by ephemeral PostgreSQL validation:/);

  const backendStatusWf = readRepoFile('.github/workflows/deploy-unified-backend.yml');
  assert.match(
    backendStatusWf,
    /NOT_EXECUTED \(blocked by software validation:/,
    'deploy-unified-backend.yml must distinguish validation-blocked skips from gated skips'
  );
});

test('WP6 Governance: cloudbuild.yaml governs unified-backend with canonical backend-runtime SA, immutable digest, and frontend isolation', () => {
  const cloudbuild = readRepoFile('cloudbuild.yaml');
  const backendRuntimeSa = `backend-runtime@${EXPECTED_PROJECT_ID}.iam.gserviceaccount.com`;

  assert.match(cloudbuild, /_DEPLOY_TARGET:\s*UNSET/, 'cloudbuild.yaml must preserve fail-closed UNSET default');
  assert.match(cloudbuild, /_BACKEND_SERVICE:\s*unified-backend/);
  assert.match(
    cloudbuild,
    new RegExp(`_BACKEND_RUNTIME_SA:\\s*${backendRuntimeSa.replace(/\./g, '\\.')}`),
    'cloudbuild.yaml must bind unified-backend to canonical backend-runtime SA'
  );
  assert.match(cloudbuild, /unified-backend\)/, 'validate-deploy-target must support unified-backend');
  assert.match(cloudbuild, /build_and_push "\$\{_BACKEND_SERVICE\}" "apps\/unified-backend\/Dockerfile"/);
  assert.match(cloudbuild, /npm run typecheck/);
  assert.match(cloudbuild, /npm run lint:eslint/);
  assert.match(cloudbuild, /npm run test:migrations:static/);
  assert.match(cloudbuild, /server\/wp6DurablePersistence\.test\.ts/);
  assert.match(cloudbuild, /deploy_and_verify_backend "\$\{_BACKEND_SERVICE\}" "\$\{_BACKEND_RUNTIME_SA\}"/);
  assert.match(cloudbuild, /"\$\{service_url\}\/healthz"/);
  assert.match(cloudbuild, /"\$\{service_url\}\/api\/health"/);
  assert.match(cloudbuild, /"mode":"api_only"|\\"mode\\":\\"api_only\\"/);
  assert.match(cloudbuild, /Frontend Cloud Run services changed during/);
  assert.match(cloudbuild, /application_identity=unified_backend/);
  assert.doesNotMatch(cloudbuild, /:latest\b/);

  // Transitional WIF workflow must remain intact and gated until live GCP Cloud Build cutover is verified
  const backendWf = readRepoFile('.github/workflows/deploy-unified-backend.yml');
  assert.match(backendWf, /vars\.ENABLE_GCP_DEPLOYMENTS == 'true'/);
  assert.match(backendWf, /NOT_EXECUTED \/ GATED/);
});

test('WP6 Container Hygiene: .dockerignore and all 5 Dockerfiles exclude tests, secrets, runtime data, and AI Studio attachments', () => {
  const dockerignore = readRepoFile('.dockerignore');
  for (const requiredRule of [
    '**/node_modules',
    '.git',
    '.github',
    '.aistudio',
    '.env',
    '.env.*',
    'data',
    'docs',
    'deploy',
    'scripts',
    'coverage',
    'public/assets/aistudio',
    '**/*.test.ts',
    '**/*.test.tsx',
    '**/*.spec.ts',
    '**/*.spec.tsx'
  ]) {
    assert.ok(
      dockerignore.split('\n').map(l => l.trim()).includes(requiredRule),
      `.dockerignore must exclude '${requiredRule}'`
    );
  }

  const dockerfiles = [
    'apps/unified-backend/Dockerfile',
    'apps/curriculum-server/Dockerfile',
    'apps/curriculum-flow/Dockerfile',
    'apps/billing-payments/Dockerfile',
    'apps/payment-provider-provisioner/Dockerfile'
  ];

  for (const dfPath of dockerfiles) {
    const content = readRepoFile(dfPath);
    const executable = content
      .split('\n')
      .filter(l => !l.trim().startsWith('#'))
      .join('\n');
    assert.match(executable, /RUN npm ci\b/, `${dfPath} must install deterministically with npm ci`);
    assert.match(executable, /RUN npm ci --omit=dev\b/, `${dfPath} runner must omit devDependencies`);
    assert.match(executable, /USER node/, `${dfPath} must execute as non-root node user`);
    assert.doesNotMatch(executable, /COPY\s+\.\s+\./, `${dfPath} must use explicit COPY allowlists instead of COPY . .`);
    assert.doesNotMatch(executable, /COPY\s+data\b/, `${dfPath} must never copy workspace data/ into container images`);
    assert.doesNotMatch(executable, /COPY\s+\.env\b/, `${dfPath} must never copy .env secrets into container images`);
  }
});



