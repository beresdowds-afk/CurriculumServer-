import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.CURRICULUM_APP_AUTOSTART = 'false';

import { createCurriculumServerApp } from '../apps/curriculum-server/server';
import { createCurriculumFlowApp } from '../apps/curriculum-flow/server';

const REPO_ROOT = process.cwd();

async function withServer(
  app: import('express').Express,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'Expected bound TCP server address');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

test('Standalone Curriculum Server Express runtime serves only Curriculum Server identity, HTML, and JSON APIs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-server-dist-'));
  fs.mkdirSync(path.join(tmpDir, 'assets'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'index.html'),
    '<!DOCTYPE html><html data-app-identity="curriculum_server"><head><title>Curriculum Server — SaaS Control Plane</title></head><body><script type="module" src="/assets/curriculum-server-index-abc123.js"></script></body></html>'
  );

  try {
    const app = createCurriculumServerApp({ staticDir: tmpDir, commitSha: 'sha-server-test-001' });
    await withServer(app, async (baseUrl) => {
      const healthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get('x-curriculum-app'), 'curriculum_server');
      assert.equal(healthRes.headers.get('x-curriculum-service'), 'curriculum-server');
      assert.equal(healthRes.headers.get('x-curriculum-commit'), 'sha-server-test-001');
      const healthBody = (await healthRes.json()) as Record<string, unknown>;
      assert.equal(healthBody.status, 'healthy');
      assert.equal(healthBody.service, 'curriculum-server');
      assert.equal(healthBody.appIdentity, 'curriculum_server');
      assert.equal(healthBody.commitSha, 'sha-server-test-001');
      assert.deepEqual(healthBody.canonicalDomains, [
        'curriculumserver.com.ng',
        'www.curriculumserver.com.ng'
      ]);

      const idRes = await fetch(`${baseUrl}/api/v1/identity`);
      assert.equal(idRes.status, 200);
      const idBody = (await idRes.json()) as Record<string, unknown>;
      assert.equal(idBody.appIdentity, 'curriculum_server');

      const rootRes = await fetch(`${baseUrl}/`);
      assert.equal(rootRes.status, 200);
      assert.equal(rootRes.headers.get('x-curriculum-app'), 'curriculum_server');
      const html = await rootRes.text();
      assert.match(html, /<title>Curriculum Server/);
      assert.match(html, /data-app-identity="curriculum_server"/);
      assert.match(html, /assets\/curriculum-server-[^"]+\.js/);
      assert.doesNotMatch(html, /Curriculum Flow/);

      const syncRes = await fetch(`${baseUrl}/api/v1/sync/status`);
      assert.equal(syncRes.status, 200);
      const syncJson = (await syncRes.json()) as Record<string, unknown>;
      assert.equal(syncJson.success, true);

      const unknownApiRes = await fetch(`${baseUrl}/api/v1/does-not-exist`);
      assert.equal(unknownApiRes.status, 404);
      const unknownJson = (await unknownApiRes.json()) as Record<string, unknown>;
      assert.equal(unknownJson.code, 'API_ROUTE_NOT_FOUND');
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Standalone Curriculum Flow Express runtime serves only Curriculum Flow identity, HTML, and JSON APIs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-flow-dist-'));
  fs.mkdirSync(path.join(tmpDir, 'assets'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'index.html'),
    '<!DOCTYPE html><html data-app-identity="curriculum_flow"><head><title>Curriculum Flow — Academic Management ERP</title></head><body><script type="module" src="/assets/curriculum-flow-index-xyz789.js"></script></body></html>'
  );

  try {
    const app = createCurriculumFlowApp({ staticDir: tmpDir, commitSha: 'sha-flow-test-002' });
    await withServer(app, async (baseUrl) => {
      const healthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get('x-curriculum-app'), 'curriculum_flow');
      assert.equal(healthRes.headers.get('x-curriculum-service'), 'curriculum-flow');
      assert.equal(healthRes.headers.get('x-curriculum-commit'), 'sha-flow-test-002');
      const healthBody = (await healthRes.json()) as Record<string, unknown>;
      assert.equal(healthBody.status, 'healthy');
      assert.equal(healthBody.service, 'curriculum-flow');
      assert.equal(healthBody.appIdentity, 'curriculum_flow');
      assert.equal(healthBody.commitSha, 'sha-flow-test-002');
      assert.deepEqual(healthBody.canonicalDomains, [
        'curriculumflow.com.ng',
        'www.curriculumflow.com.ng'
      ]);

      const rootRes = await fetch(`${baseUrl}/timetable/term-1`);
      assert.equal(rootRes.status, 200);
      assert.equal(rootRes.headers.get('x-curriculum-app'), 'curriculum_flow');
      const html = await rootRes.text();
      assert.match(html, /<title>Curriculum Flow/);
      assert.match(html, /data-app-identity="curriculum_flow"/);
      assert.match(html, /assets\/curriculum-flow-[^"]+\.js/);
      assert.doesNotMatch(html, /Curriculum Server/);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Production Dockerfiles use npm ci, compile Express runtime without tsx, and isolate app outputs', () => {
  const serverDockerfile = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/curriculum-server/Dockerfile'),
    'utf8'
  );
  const flowDockerfile = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/curriculum-flow/Dockerfile'),
    'utf8'
  );

  for (const [name, content] of [
    ['apps/curriculum-server/Dockerfile', serverDockerfile],
    ['apps/curriculum-flow/Dockerfile', flowDockerfile]
  ]) {
    const executableLines = content
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    assert.match(executableLines, /RUN npm ci\b/, `${name} must use reproducible npm ci in builder`);
    assert.match(executableLines, /RUN npm ci --omit=dev\b/, `${name} must install production-only deps via npm ci --omit=dev`);
    assert.doesNotMatch(executableLines, /\btsx\b/, `${name} must not execute server via tsx`);
    assert.doesNotMatch(executableLines, /\bnpx\b/, `${name} must not invoke npx at runtime`);
    assert.match(executableLines, /USER node/, `${name} must run as non-root node user`);
  }

  assert.match(serverDockerfile, /npm run build:server/);
  assert.match(serverDockerfile, /npm run build:server:runtime/);
  assert.match(serverDockerfile, /CMD \["node", "dist\/server-runtime\/index\.cjs"\]/);
  assert.doesNotMatch(serverDockerfile, /COPY.*curriculum-flow/);

  assert.match(flowDockerfile, /npm run build:flow/);
  assert.match(flowDockerfile, /npm run build:flow:runtime/);
  assert.match(flowDockerfile, /CMD \["node", "dist\/flow-runtime\/index\.cjs"\]/);
  assert.doesNotMatch(flowDockerfile, /COPY.*curriculum-server/);

  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'package-lock.json')), 'package-lock.json must exist for npm ci');
  assert.ok(fs.existsSync(path.join(REPO_ROOT, '.dockerignore')), '.dockerignore must exist');
});

test('HTML entry points are well-formed and declare distinct immutable identities', () => {
  const serverHtml = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/curriculum-server/index.html'),
    'utf8'
  );
  const flowHtml = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/curriculum-flow/index.html'),
    'utf8'
  );

  assert.equal((serverHtml.match(/<\/body>/g) || []).length, 1);
  assert.equal((flowHtml.match(/<\/body>/g) || []).length, 1);
  assert.match(serverHtml, /<title>Curriculum Server/);
  assert.match(serverHtml, /data-app-identity="curriculum_server"/);
  assert.match(serverHtml, /https:\/\/curriculumserver\.com\.ng\//);
  assert.doesNotMatch(serverHtml, /Curriculum Flow/);

  assert.match(flowHtml, /<title>Curriculum Flow/);
  assert.match(flowHtml, /data-app-identity="curriculum_flow"/);
  assert.match(flowHtml, /https:\/\/curriculumflow\.com\.ng\//);
  assert.doesNotMatch(flowHtml, /Curriculum Server/);
});

test('Legacy combined frontend entrypoints, root vite config, and backend frontend fallback are retired', () => {
  for (const retiredPath of [
    'index.html',
    'src/main.tsx',
    'src/App.tsx',
    'vite.config.ts',
    'public/manifest.json',
    'public/sw.js'
  ]) {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, retiredPath)),
      false,
      `Retired legacy combined frontend artifact must not remain active: ${retiredPath}`
    );
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  assert.doesNotMatch(
    pkg.scripts.build || '',
    /\bvite build\b(?!\s+--config\s+vite\.(?:server|flow)\.config\.ts)/,
    'package.json build script must not invoke legacy root vite build'
  );
  assert.equal(pkg.scripts.preview, undefined, 'Legacy root vite preview script must be retired');

  const rootServerTs = fs.readFileSync(path.join(REPO_ROOT, 'server.ts'), 'utf8');
  assert.doesNotMatch(rootServerTs, /express\.static\(distPath\)/, 'server.ts must not serve legacy root dist/ fallback');
  assert.doesNotMatch(rootServerTs, /vite\.config\.ts/, 'server.ts must never reference retired root vite.config.ts');
  assert.match(
    rootServerTs,
    /process\.env\.NODE_ENV !== 'production' && process\.env\.UNIFIED_BACKEND_API_ONLY !== 'true'/,
    'Sandbox preview middleware must remain disabled in production and API-only mode'
  );
  assert.match(
    rootServerTs,
    /configFile:\s*path\.resolve\(process\.cwd\(\),\s*'vite\.server\.config\.ts'\)/,
    'Sandbox dev preview must serve standalone Curriculum Server via vite.server.config.ts'
  );
});

test('Cloud Build holds exclusive frontend production deployment authority and legacy GitHub Actions frontend workflows are retired', () => {
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, '.github/workflows/deploy-curriculum-server.yml')),
    false,
    'Retired GitHub Actions workflow deploy-curriculum-server.yml must be deleted'
  );
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, '.github/workflows/deploy-curriculum-flow.yml')),
    false,
    'Retired GitHub Actions workflow deploy-curriculum-flow.yml must be deleted'
  );

  const serverCb = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml'),
    'utf8'
  );
  const flowCb = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml'),
    'utf8'
  );
  const cloudbuild = fs.readFileSync(path.join(REPO_ROOT, 'cloudbuild.yaml'), 'utf8');

  for (const [name, cb] of [
    ['deploy-curriculum-server.cloudbuild.yaml', serverCb],
    ['deploy-curriculum-flow.cloudbuild.yaml', flowCb]
  ]) {
    assert.match(cb, /\bnpm ci\b/, `${name} must use npm ci`);
    assert.match(cb, /npm run typecheck/, `${name} must run typecheck`);
    assert.match(cb, /npm run test:separation/, `${name} must run separation tests`);
    assert.match(cb, /_EXECUTE_DEPLOY:\s*'false'/, `${name} must default _EXECUTE_DEPLOY to false`);
    assert.match(cb, /@sha256:/, `${name} must deploy strictly by immutable @sha256: digest`);
    assert.doesNotMatch(cb, /--image\s+\S+:latest\b/, `${name} must never deploy :latest`);
    assert.doesNotMatch(cb, /google-github-actions\/auth/, `${name} must not depend on retired GitHub Actions auth`);
    assert.match(cb, /emit-audit-report/, `${name} must emit structured Cloud Build audit record`);
  }

  assert.match(serverCb, /_SERVICE_NAME:\s*curriculum-server/);
  assert.match(serverCb, /curriculumserver\.com\.ng/);
  assert.match(serverCb, /www\.curriculumserver\.com\.ng/);

  assert.match(flowCb, /_SERVICE_NAME:\s*curriculum-flow/);
  assert.match(flowCb, /curriculumflow\.com\.ng/);
  assert.match(flowCb, /www\.curriculumflow\.com\.ng/);

  assert.match(cloudbuild, /_DEPLOY_TARGET:\s*UNSET/);
  assert.match(cloudbuild, /_COORDINATED_BOTH_APPROVAL:\s*REQUIRED_FOR_BOTH/);
  assert.match(cloudbuild, /CONFIRMED_COORDINATED_DEPLOY/);
  assert.match(cloudbuild, /curriculum-server\)/);
  assert.match(cloudbuild, /curriculum-flow\)/);
  assert.match(cloudbuild, /cs-frontend-runtime@curious-subject-477114-e4\.iam\.gserviceaccount\.com/);
  assert.match(cloudbuild, /cf-frontend-runtime@curious-subject-477114-e4\.iam\.gserviceaccount\.com/);
  assert.match(cloudbuild, /--service-account="\$\{expected_runtime_sa\}"/);
  assert.match(cloudbuild, /IMMUTABLE_COMMIT_TAG_CONFLICT/);
  assert.match(cloudbuild, /DEPLOYMENT_AUDIT_RECORD/);
  assert.match(cloudbuild, /@sha256:/);
  assert.doesNotMatch(cloudbuild, /:latest\b/, 'cloudbuild.yaml must never build, push, or deploy :latest');
});

test('Authoritative production architecture contract is enforced end-to-end for Curriculum Server and Curriculum Flow', () => {
  const serverApp = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-server/src/App.tsx'), 'utf8');
  const flowApp = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-flow/src/App.tsx'), 'utf8');
  const serverMain = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-server/src/main.tsx'), 'utf8');
  const flowMain = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-flow/src/main.tsx'), 'utf8');
  const serverVite = fs.readFileSync(path.join(REPO_ROOT, 'vite.server.config.ts'), 'utf8');
  const flowVite = fs.readFileSync(path.join(REPO_ROOT, 'vite.flow.config.ts'), 'utf8');
  const serverRuntime = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-server/server.ts'), 'utf8');
  const flowRuntime = fs.readFileSync(path.join(REPO_ROOT, 'apps/curriculum-flow/server.ts'), 'utf8');
  const serverServiceYaml = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-run/curriculum-server-service.yaml'),
    'utf8'
  );
  const flowServiceYaml = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-run/curriculum-flow-service.yaml'),
    'utf8'
  );
  const cloudbuild = fs.readFileSync(path.join(REPO_ROOT, 'cloudbuild.yaml'), 'utf8');

  // Authoritative landing-page sources exist
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'src/components/CurriculumServerPublicHome.tsx')));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'src/components/CurriculumFlowPublicHome.tsx')));

  // Curriculum Server authoritative landing page & entry point (zero cross-import)
  assert.match(serverMain, /import CurriculumServerApp from '\.\/App'/);
  assert.match(serverMain, /lockProductionApplicationIdentity\('curriculum_server'\)/);
  assert.match(
    serverApp,
    /import\s*\{\s*CurriculumServerPublicHome\s*\}\s*from\s*'\.\.\/\.\.\/\.\.\/src\/components\/CurriculumServerPublicHome'/
  );
  assert.match(serverApp, /<CurriculumServerPublicHome\b/);
  assert.doesNotMatch(serverApp, /CurriculumFlowPublicHome/);

  // Curriculum Flow authoritative landing page & entry point (zero cross-import)
  assert.match(flowMain, /import CurriculumFlowApp from '\.\/App'/);
  assert.match(flowMain, /lockProductionApplicationIdentity\('curriculum_flow'\)/);
  assert.match(
    flowApp,
    /import\s*\{\s*CurriculumFlowPublicHome\s*\}\s*from\s*'\.\.\/\.\.\/\.\.\/src\/components\/CurriculumFlowPublicHome'/
  );
  assert.match(flowApp, /<CurriculumFlowPublicHome\b/);
  assert.doesNotMatch(flowApp, /CurriculumServerPublicHome/);

  // Vite configs target independent roots, outputs, and build-time identities
  assert.match(serverVite, /path\.resolve\(__dirname,\s*'apps\/curriculum-server'\)/);
  assert.match(serverVite, /path\.resolve\(__dirname,\s*'dist\/server-app'\)/);
  assert.match(serverVite, /__CURRICULUM_APP_IDENTITY__:\s*JSON\.stringify\('curriculum_server'\)/);

  assert.match(flowVite, /path\.resolve\(__dirname,\s*'apps\/curriculum-flow'\)/);
  assert.match(flowVite, /path\.resolve\(__dirname,\s*'dist\/flow-app'\)/);
  assert.match(flowVite, /__CURRICULUM_APP_IDENTITY__:\s*JSON\.stringify\('curriculum_flow'\)/);

  // Runtime servers bind to exact static output and application identity
  assert.match(serverRuntime, /appIdentity:\s*'curriculum_server'/);
  assert.match(serverRuntime, /path\.resolve\(process\.cwd\(\),\s*'dist\/server-app'\)/);
  assert.match(flowRuntime, /appIdentity:\s*'curriculum_flow'/);
  assert.match(flowRuntime, /path\.resolve\(process\.cwd\(\),\s*'dist\/flow-app'\)/);

  // Cloud Run service manifests & Cloud Build enforce image-to-service mapping
  assert.match(serverServiceYaml, /name:\s*curriculum-server/);
  assert.match(serverServiceYaml, /curriculum-registry\/curriculum-server@sha256:/);
  assert.match(serverServiceYaml, /name:\s*APP_IDENTITY\s*\n\s*value:\s*"curriculum_server"/);

  assert.match(flowServiceYaml, /name:\s*curriculum-flow/);
  assert.match(flowServiceYaml, /curriculum-registry\/curriculum-flow@sha256:/);
  assert.match(flowServiceYaml, /name:\s*APP_IDENTITY\s*\n\s*value:\s*"curriculum_flow"/);

  assert.match(cloudbuild, /_SERVER_SERVICE:\s*curriculum-server/);
  assert.match(cloudbuild, /_FLOW_SERVICE:\s*curriculum-flow/);
  assert.match(cloudbuild, /build_and_push "\$\{_SERVER_SERVICE\}" "apps\/curriculum-server\/Dockerfile"/);
  assert.match(cloudbuild, /build_and_push "\$\{_FLOW_SERVICE\}" "apps\/curriculum-flow\/Dockerfile"/);
});
