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

test('Blocker 2 & GitHub Actions Retirement: Zero GitHub Actions workflows exist and all Cloud Build pipelines have valid YAML structure', () => {
  const workflowFiles = fs.existsSync(WORKFLOWS_DIR)
    ? fs
        .readdirSync(WORKFLOWS_DIR)
        .filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'))
        .sort()
    : [];

  assert.equal(
    workflowFiles.length,
    0,
    `GitHub Actions is permanently retired; expected 0 workflow files under .github/workflows/, found: ${workflowFiles.join(', ')}`
  );

  const cloudBuildDir = path.join(REPO_ROOT, 'deploy/cloud-build');
  const pipelineFiles = fs
    .readdirSync(cloudBuildDir)
    .filter((file) => file.endsWith('.cloudbuild.yaml'))
    .sort();
  assert.ok(pipelineFiles.length >= 9, `Expected >= 9 Cloud Build pipelines, found ${pipelineFiles.length}`);

  for (const file of pipelineFiles) {
    const content = readRepoFile(`deploy/cloud-build/${file}`);
    const lines = content.split('\n');
    for (let idx = 0; idx < lines.length; idx += 1) {
      assert.doesNotMatch(lines[idx], /^\t/, `${file}:${idx + 1} contains tab indentation`);
    }
    assert.match(content, /^steps:/m, `${file} must declare Cloud Build steps`);
    assert.match(content, /logging:\s*CLOUD_LOGGING_ONLY/, `${file} must enforce CLOUD_LOGGING_ONLY`);
    assert.doesNotMatch(
      content,
      /\b(GCP_SA_KEY|GOOGLE_APPLICATION_CREDENTIALS_JSON|credentials_json)\b/,
      `${file} must never reference static GCP service account key secrets`
    );
  }
});

test('Blocker 1 & 2: Cloud Build validation and PostgreSQL provisioning pipelines enforce npm ci, 10-schema non-owner role, checksums, and safe secret handling', () => {
  const valCb = readRepoFile('deploy/cloud-build/validation.cloudbuild.yaml');
  const valHelpers = readRepoFile('scripts/cloudbuild/validationHelpers.ts');
  const pgCb = readRepoFile('deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml');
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
    ['validationHelpers.ts', valHelpers],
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
      /REVOKE ALL ON (?:TABLE )?control_plane\.authorization_context_keys FROM (?:\$\{RUNTIME_ROLE\}|\$\{roleName\}|curriculum_runtime)/i,
      `${label} must revoke authorization_context_keys from runtime role`
    );
  }

  // Cloud Build validation checks reproducible install, checksum status, acceptance tests, CI/CD authority gate, and all production artifacts
  assert.match(valCb, /\bnpm ci\b/);
  assert.doesNotMatch(valCb, /\bnpm install\b/);
  assert.match(valCb, /scripts\/governance\/verify-cicd-authority\.ts/);
  assert.match(valCb, /npm run db:migrate:status/);
  assert.match(valCb, /npm run test:postgres:acceptance/);
  assert.match(valCb, /npm run build:all/);

  // Cloud Build PostgreSQL pipeline enforces reproducible install, Secret Manager delivery, and zero secret echo
  assert.match(pgCb, /\bnpm ci\b/);
  assert.doesNotMatch(pgCb, /\bnpm install\b/);
  assert.match(pgCb, /_PROVISION_MODE:\s*supabase-postgres/);
  assert.match(pgCb, /_DRY_RUN:\s*'true'/);
  assert.match(pgCb, /_CONFIRM_GCP_INFRASTRUCTURE:\s*'false'/);
  assert.match(pgCb, /server\/csiime\/\*\.test\.ts/);
  assert.match(pgCb, /server\/verification\/\*\.test\.ts/);
  assert.doesNotMatch(pgCb, /echo[^\n]*\$\{?MIGRATION_DATABASE_URL\b/);
  assert.doesNotMatch(pgCb, /echo[^\n]*\$\{?CONTROL_PLANE_SECRET\b/);
  assert.match(pgScript, /migrations_applied_count >= 82/);
  assert.match(pgScript, /institutional_verification_rls_count == 9/);
});

test('Blocker 3 & 5: Cross-pipeline consistency across Cloud Build frontends and Unified Backend pipeline', () => {
  const servicePipelines = [
    {
      file: 'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml',
      service: 'curriculum-server',
      runtimeSa: `cs-frontend-runtime@${EXPECTED_PROJECT_ID}.iam.gserviceaccount.com`,
      dockerfile: 'apps/curriculum-server/Dockerfile'
    },
    {
      file: 'deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml',
      service: 'curriculum-flow',
      runtimeSa: `cf-frontend-runtime@${EXPECTED_PROJECT_ID}.iam.gserviceaccount.com`,
      dockerfile: 'apps/curriculum-flow/Dockerfile'
    },
    {
      file: 'deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml',
      service: 'unified-backend',
      runtimeSa: `backend-runtime@${EXPECTED_PROJECT_ID}.iam.gserviceaccount.com`,
      dockerfile: 'apps/unified-backend/Dockerfile'
    }
  ];

  const seenRuntimeSas = new Set<string>();

  for (const p of servicePipelines) {
    const cb = readRepoFile(p.file);
    seenRuntimeSas.add(p.runtimeSa);

    assert.match(cb, new RegExp(`_PROJECT_ID:\\s*${EXPECTED_PROJECT_ID}`), `${p.file} project ID`);
    assert.match(cb, new RegExp(`_REGION:\\s*${EXPECTED_REGION}`), `${p.file} region`);
    assert.match(cb, new RegExp(`_SERVICE_NAME:\\s*${p.service}`), `${p.file} service name`);
    assert.match(cb, new RegExp(`_DEPLOYER_SA:\\s*${EXPECTED_CI_SA.replace(/\./g, '\\.')}`), `${p.file} deployer SA`);
    assert.match(cb, new RegExp(`_RUNTIME_SA:\\s*${p.runtimeSa.replace(/\./g, '\\.')}`), `${p.file} runtime SA`);
    assert.match(cb, new RegExp(`_DOCKERFILE:\\s*${p.dockerfile.replace(/\./g, '\\.')}`), `${p.file} Dockerfile`);
    assert.match(cb, /_EXECUTE_DEPLOY:\s*'false'/, `${p.file} fail-closed dry-run default`);
    assert.match(cb, /--service-account="\$\{CB_RUNTIME_SA\}"/, `${p.file} explicit runtime SA`);
    assert.match(cb, /@sha256:/, `${p.file} immutable digest`);
    assert.doesNotMatch(cb, /--image\s+\S+:latest\b/, `${p.file} must never deploy :latest`);
    assert.doesNotMatch(cb, /workloadIdentityPools\/github-actions-pool/, `${p.file} must not depend on retired GitHub WIF`);
    assert.match(cb, /emit-audit-report/, `${p.file} must emit audit report`);
  }

  assert.equal(seenRuntimeSas.size, 3, 'All three services must maintain distinct runtime service accounts');

  // Verify cloudbuild.yaml also preserves canonical runtime SAs & immutable digests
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

  // Verify curriculum-server pipeline explicitly prevents canonical SA drift to legacy vertex-express
  const csCb = readRepoFile('deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml');
  assert.doesNotMatch(csCb, /^\s*_RUNTIME_SA:\s*vertex-express@/m);

  // Verify unified-backend pipeline preserves internal ingress and runs migration/security checks
  const backendCb = readRepoFile('deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml');
  assert.match(backendCb, /deploy\/cloud-run\/unified-backend-service\.yaml/);
  assert.match(backendCb, /--ingress=internal/);
  assert.match(backendCb, /npm run test:migrations:static/);
  assert.match(backendCb, /server\/p3SecurityIntegrity\.test\.ts/);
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

test('P0 Remediation: Cloud Build validation is decoupled from GCP deployment/billing and enforces fail-closed dry-run defaults', () => {
  const valCb = readRepoFile('deploy/cloud-build/validation.cloudbuild.yaml');
  assert.match(valCb, /npm run typecheck\b/, 'validation.cloudbuild.yaml must run TypeScript typecheck');
  assert.match(valCb, /npm run lint:eslint\b/, 'validation.cloudbuild.yaml must run ESLint static analysis');
  assert.match(valCb, /npm run test:migrations:static/, 'validation.cloudbuild.yaml must run static migration discovery & integrity verification');
  assert.match(valCb, /verify-p3-production-readiness\.ts/, 'validation.cloudbuild.yaml must execute the static P3 security readiness evaluator');
  assert.match(valCb, /scripts\/governance\/verify-cicd-authority\.ts/, 'validation.cloudbuild.yaml must enforce sole Cloud Build CI/CD authority');
  assert.doesNotMatch(valCb, /\bgcloud run deploy\b/, 'validation.cloudbuild.yaml must remain validation-only with zero deploy authority');

  // Unified backend Cloud Build deployment pipeline defaults fail-closed to dry-run (_EXECUTE_DEPLOY: false)
  const backendCb = readRepoFile('deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml');
  assert.match(backendCb, /_EXECUTE_DEPLOY:\s*'false'/, 'deploy-unified-backend.cloudbuild.yaml must default _EXECUTE_DEPLOY to false');
  assert.match(backendCb, /npm run test:migrations:static/);
  assert.match(backendCb, /server\/p3SecurityIntegrity\.test\.ts/);
  assert.match(backendCb, /DRY_RUN_NO_DEPLOY/);

  // Frontend Cloud Build deployment pipelines enforce fail-closed dry-run defaults and canonical runtime SAs
  for (const feCbPath of [
    'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml',
    'deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml'
  ]) {
    const feCb = readRepoFile(feCbPath);
    assert.match(feCb, /_EXECUTE_DEPLOY:\s*'false'/, `${feCbPath} must default _EXECUTE_DEPLOY to false`);
    assert.match(feCb, /DRY_RUN_NO_DEPLOY/, `${feCbPath} must report dry-run status honestly`);
    assert.match(feCb, /emit-audit-report/, `${feCbPath} must emit audit report`);
  }

  // PostgreSQL Cloud Build pipeline separates ephemeral PG17 validation from target provisioning behind explicit authorization
  const pgCb = readRepoFile('deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml');
  assert.match(pgCb, /npm run test:migrations:static/);
  assert.match(pgCb, /server\/p3SecurityIntegrity\.test\.ts/);
  assert.match(pgCb, /_DRY_RUN:\s*'true'/);
  assert.match(pgCb, /_CONFIRM_GCP_INFRASTRUCTURE:\s*'false'/);
  assert.match(pgCb, /_PIAM_APPROVAL_REF:\s*UNSET/);
  assert.match(pgCb, /DRY_RUN_NO_MUTATION/);
});

test('P0 Remediation: PIAM Cloud Build pipeline uses reproducible npm ci, least-privilege runtime role, and zero static GCP credentials across all pipelines', () => {
  const piamCb = readRepoFile('deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml');
  assert.match(piamCb, /\bnpm ci\b/, 'piam-governance-coordination.cloudbuild.yaml must use npm ci');
  assert.doesNotMatch(piamCb, /\bnpm install\b/, 'piam-governance-coordination.cloudbuild.yaml must not use npm install');
  assert.match(piamCb, /scripts\/cloudbuild\/validationHelpers\.ts setup-ephemeral-pg-role/);
  assert.match(piamCb, /PIAM_UNAVAILABLE_CLOUD_BUILD_NEVER_FABRICATES_APPROVAL/);

  const valHelpers = readRepoFile('scripts/cloudbuild/validationHelpers.ts');
  assert.match(valHelpers, /NOSUPERUSER/, 'validationHelpers.ts must enforce NOSUPERUSER');
  assert.match(valHelpers, /NOBYPASSRLS/, 'validationHelpers.ts must enforce NOBYPASSRLS');
  assert.match(valHelpers, /\bcloud_billing\b/, 'validationHelpers.ts must include cloud_billing schema');

  const cloudBuildDir = path.join(REPO_ROOT, 'deploy/cloud-build');
  const pipelineFiles = fs
    .readdirSync(cloudBuildDir)
    .filter((file) => file.endsWith('.cloudbuild.yaml'));

  for (const file of pipelineFiles) {
    const content = readRepoFile(`deploy/cloud-build/${file}`);
    assert.doesNotMatch(
      content,
      /\b(GCP_SA_KEY|GOOGLE_APPLICATION_CREDENTIALS_JSON|credentials_json)\b/,
      `${file} must never use static GCP service account key secrets`
    );
  }
});

test('P0 Remediation: Frontend Dockerfiles copy shared frontendBackendProxy.ts and Postgres Cloud Build pipeline invokes provisioning script via bash', () => {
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

  const pgCb = readRepoFile('deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml');
  assert.match(pgCb, /bash deploy\/provision-postgresql-databases\.sh/);
  assert.doesNotMatch(pgCb, /test -x deploy\/provision-postgresql-databases\.sh/);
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

  // Legacy GitHub Actions unified-backend workflow is permanently retired
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, '.github/workflows/deploy-unified-backend.yml')),
    false,
    'Retired GitHub Actions deploy-unified-backend.yml must be deleted'
  );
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



