import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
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
  assert.doesNotMatch(pgWf, /echo[^\n]*\$\{?MIGRATION_DATABASE_URL\b/);
  assert.doesNotMatch(pgWf, /echo[^\n]*\$\{?CONTROL_PLANE_SECRET\b/);
  assert.match(pgScript, /migrations_applied_count >= 60/);
});

test('Blocker 3 & 5: Cross-workflow consistency across Curriculum Server, Curriculum Flow, and Unified Backend pipelines', () => {
  const pipelines = [
    {
      file: '.github/workflows/deploy-curriculum-server.yml',
      service: 'curriculum-server',
      runtimeSa: `vertex-express@${EXPECTED_PROJECT_ID}.iam.gserviceaccount.com`,
      dockerfile: 'apps/curriculum-server/Dockerfile',
      imageUri: `${EXPECTED_AR_PREFIX}curriculum-server`,
      concurrencyGroup: 'deploy-curriculum-server-${{ github.ref }}'
    },
    {
      file: '.github/workflows/deploy-curriculum-flow.yml',
      service: 'curriculum-flow',
      runtimeSa: `cf-frontend-runtime@${EXPECTED_PROJECT_ID}.iam.gserviceaccount.com`,
      dockerfile: 'apps/curriculum-flow/Dockerfile',
      imageUri: `${EXPECTED_AR_PREFIX}curriculum-flow`,
      concurrencyGroup: 'deploy-curriculum-flow-${{ github.ref }}'
    },
    {
      file: '.github/workflows/deploy-unified-backend.yml',
      service: 'unified-backend',
      runtimeSa: `backend-runtime@${EXPECTED_PROJECT_ID}.iam.gserviceaccount.com`,
      dockerfile: 'apps/unified-backend/Dockerfile',
      imageUri: `${EXPECTED_AR_PREFIX}unified-backend`,
      concurrencyGroup: 'deploy-unified-backend-${{ github.ref }}'
    }
  ];

  const seenRuntimeSas = new Set<string>();

  for (const p of pipelines) {
    const wf = readRepoFile(p.file);
    seenRuntimeSas.add(p.runtimeSa);

    assert.match(wf, new RegExp(`PROJECT_ID:\\s*${EXPECTED_PROJECT_ID}`), `${p.file} project ID`);
    assert.match(wf, new RegExp(`REGION:\\s*${EXPECTED_REGION}`), `${p.file} region`);
    assert.match(wf, new RegExp(`SERVICE_NAME:\\s*${p.service}`), `${p.file} service name`);
    assert.match(wf, new RegExp(`IMAGE_URI:\\s*${p.imageUri.replace(/\./g, '\\.')}`), `${p.file} AR image URI`);
    assert.match(wf, new RegExp(`WIF_PROVIDER:\\s*${EXPECTED_WIF_PROVIDER}`), `${p.file} WIF provider`);
    assert.match(wf, new RegExp(`CI_SERVICE_ACCOUNT:\\s*${EXPECTED_CI_SA.replace(/\./g, '\\.')}`), `${p.file} CI SA`);
    assert.match(wf, new RegExp(`RUNTIME_SERVICE_ACCOUNT:\\s*${p.runtimeSa.replace(/\./g, '\\.')}`), `${p.file} runtime SA`);
    assert.ok(wf.includes(p.concurrencyGroup), `${p.file} concurrency group`);
    assert.match(wf, /cancel-in-progress:\s*false/, `${p.file} must not cancel in-progress deploys`);
    assert.match(wf, /environment:\s*production/, `${p.file} must target production environment`);
    assert.match(wf, /if:\s*github\.event_name != 'pull_request' && github\.ref == 'refs\/heads\/main'/, `${p.file} must gate deploy job to non-PR main`);
    assert.match(wf, new RegExp(`-f\\s+${p.dockerfile.replace(/\./g, '\\.')}`), `${p.file} must build its dedicated Dockerfile`);
    assert.match(wf, /--service-account="\$RUNTIME_SERVICE_ACCOUNT"/, `${p.file} must preserve runtime SA`);
    assert.match(wf, /DEPLOYED_SA" == "\$CI_SERVICE_ACCOUNT"/, `${p.file} must reject CI SA as runtime SA`);
    assert.match(wf, /@sha256:/, `${p.file} must deploy immutable SHA-256 digest`);
    assert.doesNotMatch(wf, /:latest\b/, `${p.file} must never reference :latest`);
    assert.match(wf, /Verified keyless WIF identity/, `${p.file} must verify active WIF identity`);
    assert.match(wf, /GITHUB_STEP_SUMMARY/, `${p.file} must publish audit summary`);
  }

  assert.equal(seenRuntimeSas.size, 3, 'All three services must maintain distinct runtime service accounts');

  // Verify unified-backend workflow does NOT trigger on frontend-only app paths
  const backendWf = readRepoFile('.github/workflows/deploy-unified-backend.yml');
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
  const child = spawn(process.execPath, [bundlePath], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      UNIFIED_BACKEND_API_ONLY: 'true',
      BUILD_COMMIT_SHA: commitSha,
      K_SERVICE: 'unified-backend',
      CMAG_WORKER_DISABLED: 'true',
      DATABASE_URL: ''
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
  }
});
