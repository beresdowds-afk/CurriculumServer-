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

test('GitHub Actions workflows and cloudbuild.yaml enforce independent deploys, immutable digests, and no :latest tags', () => {
  const serverWf = fs.readFileSync(
    path.join(REPO_ROOT, '.github/workflows/deploy-curriculum-server.yml'),
    'utf8'
  );
  const flowWf = fs.readFileSync(
    path.join(REPO_ROOT, '.github/workflows/deploy-curriculum-flow.yml'),
    'utf8'
  );
  const cloudbuild = fs.readFileSync(path.join(REPO_ROOT, 'cloudbuild.yaml'), 'utf8');

  for (const [name, wf] of [
    ['deploy-curriculum-server.yml', serverWf],
    ['deploy-curriculum-flow.yml', flowWf]
  ]) {
    assert.match(wf, /run:\s*npm ci\b/, `${name} must use npm ci`);
    assert.match(wf, /npm run lint/, `${name} must run type check`);
    assert.match(wf, /npm run test:separation/, `${name} must run separation tests`);
    assert.match(wf, /concurrency:/, `${name} must define a concurrency guard`);
    assert.match(wf, /curriculum-ci-deployer@curious-subject-477114-e4\.iam\.gserviceaccount\.com/);
    assert.match(wf, /github-actions-pool\/providers\/github-actions-provider/);
    assert.match(wf, /@sha256:/, `${name} must resolve and deploy immutable SHA-256 digest`);
    assert.doesNotMatch(wf, /:latest\b/, `${name} must never reference :latest`);
    assert.match(wf, /GITHUB_STEP_SUMMARY/, `${name} must record commit SHA and image digest summary`);
  }

  assert.match(serverWf, /SERVICE_NAME:\s*curriculum-server/);
  assert.match(serverWf, /curriculumserver\.com\.ng/);
  assert.match(serverWf, /www\.curriculumserver\.com\.ng/);

  assert.match(flowWf, /SERVICE_NAME:\s*curriculum-flow/);
  assert.match(flowWf, /curriculumflow\.com\.ng/);
  assert.match(flowWf, /www\.curriculumflow\.com\.ng/);

  assert.match(cloudbuild, /_DEPLOY_TARGET:\s*UNSET/);
  assert.match(cloudbuild, /_COORDINATED_BOTH_APPROVAL:\s*REQUIRED_FOR_BOTH/);
  assert.match(cloudbuild, /CONFIRMED_COORDINATED_DEPLOY/);
  assert.match(cloudbuild, /curriculum-server\|curriculum-flow/);
  assert.match(cloudbuild, /@sha256:/);
  assert.doesNotMatch(cloudbuild, /:latest\b/, 'cloudbuild.yaml must never build, push, or deploy :latest');
});
