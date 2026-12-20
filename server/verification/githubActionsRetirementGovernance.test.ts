import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  auditCicdAuthority,
  REQUIRED_CLOUD_BUILD_PIPELINES
} from '../../scripts/governance/verify-cicd-authority';

test('GitHub Actions is completely retired and Google Cloud Build is the sole CI/CD authority in this repository', () => {
  const result = auditCicdAuthority(process.cwd());
  assert.equal(
    result.passed,
    true,
    `CI/CD authority audit failed: ${JSON.stringify(result, null, 2)}`
  );
  assert.equal(result.githubRole, 'SOURCE_CODE_AND_VERSION_HISTORY_ONLY');
  assert.equal(result.soleCiCdAuthority, 'GOOGLE_CLOUD_BUILD');
  assert.deepEqual(result.githubWorkflowFilesFound, []);
  assert.deepEqual(result.githubActionFilesFound, []);
  assert.deepEqual(result.competingCiCdFilesFound, []);
  assert.deepEqual(result.missingCloudBuildPipelines, []);
  assert.deepEqual(result.cloudBuildInvariantViolations, []);
  assert.equal(result.checkedCloudBuildPipelines.length, REQUIRED_CLOUD_BUILD_PIPELINES.length);
});

test('Anti-reintroduction gate rejects any reintroduced GitHub Actions workflow, composite action, or competing CI/CD config', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curriculum-cicd-gate-'));
  try {
    // Copy required Cloud Build pipelines into temp repo
    for (const rel of REQUIRED_CLOUD_BUILD_PIPELINES) {
      const dst = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(process.cwd(), rel), dst);
    }

    // Clean temp repo passes
    assert.equal(auditCicdAuthority(tmpDir).passed, true);

    // Reintroducing .github/workflows/ci.yml must FAIL
    const ghWorkflow = path.join(tmpDir, '.github', 'workflows', 'ci.yml');
    fs.mkdirSync(path.dirname(ghWorkflow), { recursive: true });
    fs.writeFileSync(ghWorkflow, 'name: Rogue CI\non: push\njobs: {}\n', 'utf8');
    const withGh = auditCicdAuthority(tmpDir);
    assert.equal(withGh.passed, false);
    assert.deepEqual(withGh.githubWorkflowFilesFound, ['.github/workflows/ci.yml']);
    fs.rmSync(ghWorkflow);

    // Reintroducing a competing CI/CD config (.gitlab-ci.yml) must FAIL
    const gitlabCi = path.join(tmpDir, '.gitlab-ci.yml');
    fs.writeFileSync(gitlabCi, 'stages: [test]\n', 'utf8');
    const withGitlab = auditCicdAuthority(tmpDir);
    assert.equal(withGitlab.passed, false);
    assert.deepEqual(withGitlab.competingCiCdFilesFound, ['.gitlab-ci.yml']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
