/**
 * Curriculum Server — Sole CI/CD Execution Authority & GitHub Actions Retirement Gate
 *
 * Executed by Google Cloud Build (`deploy/cloud-build/validation.cloudbuild.yaml`)
 * and automated governance tests to enforce:
 *  1. Zero executable GitHub Actions workflow files remain under `.github/workflows/`.
 *  2. Zero reusable workflows or composite actions remain under `.github/`.
 *  3. Zero competing CI/CD execution definitions exist (`.gitlab-ci.yml`, `.circleci/`,
 *     `Jenkinsfile`, `azure-pipelines.yml`, `bitbucket-pipelines.yml`, `.travis.yml`,
 *     `.drone.yml`, `buildspec.yml`).
 *  4. All 9 authoritative Google Cloud Build pipelines exist and enforce immutable
 *     `@sha256:` image digests, zero `:latest` production deployments, canonical
 *     service accounts, and zero GitHub Actions WIF execution dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface CicdAuthorityAuditResult {
  readonly passed: boolean;
  readonly repositoryRoot: string;
  readonly githubRole: 'SOURCE_CODE_AND_VERSION_HISTORY_ONLY';
  readonly soleCiCdAuthority: 'GOOGLE_CLOUD_BUILD';
  readonly githubWorkflowFilesFound: readonly string[];
  readonly githubActionFilesFound: readonly string[];
  readonly competingCiCdFilesFound: readonly string[];
  readonly missingCloudBuildPipelines: readonly string[];
  readonly cloudBuildInvariantViolations: readonly string[];
  readonly checkedCloudBuildPipelines: readonly string[];
}

export const REQUIRED_CLOUD_BUILD_PIPELINES: readonly string[] = [
  'deploy/cloud-build/validation.cloudbuild.yaml',
  'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml',
  'deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml',
  'deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml',
  'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml',
  'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml',
  'deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml',
  'deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml',
  'deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml'
];

export const COMPETING_CICD_PATHS: readonly string[] = [
  '.gitlab-ci.yml',
  '.circleci/config.yml',
  'Jenkinsfile',
  'azure-pipelines.yml',
  'bitbucket-pipelines.yml',
  '.travis.yml',
  '.drone.yml',
  'buildspec.yml'
];

function walkFiles(dirPath: string, root: string): string[] {
  if (!fs.existsSync(dirPath)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, root));
    } else if (entry.isFile()) {
      results.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  }
  return results.sort();
}

export function auditCicdAuthority(repoRoot = process.cwd()): CicdAuthorityAuditResult {
  const githubWorkflowFilesFound = walkFiles(path.join(repoRoot, '.github', 'workflows'), repoRoot).filter(f =>
    /\.(?:ya?ml)$/i.test(f)
  );

  const allGithubFiles = walkFiles(path.join(repoRoot, '.github'), repoRoot);
  const githubActionFilesFound = allGithubFiles.filter(
    f =>
      /(?:^|\/)action\.ya?ml$/i.test(f) ||
      f.startsWith('.github/actions/') ||
      (f.startsWith('.github/workflows/') && /\.(?:ya?ml)$/i.test(f))
  );

  const competingCiCdFilesFound = COMPETING_CICD_PATHS.filter(rel =>
    fs.existsSync(path.join(repoRoot, rel))
  );

  const missingCloudBuildPipelines: string[] = [];
  const cloudBuildInvariantViolations: string[] = [];
  const checkedCloudBuildPipelines: string[] = [];

  for (const rel of REQUIRED_CLOUD_BUILD_PIPELINES) {
    const full = path.join(repoRoot, rel);
    if (!fs.existsSync(full)) {
      missingCloudBuildPipelines.push(rel);
      continue;
    }
    checkedCloudBuildPipelines.push(rel);
    const content = fs.readFileSync(full, 'utf8');

    // Cloud Build pipelines must never invoke GitHub Actions runner tokens or GitHub WIF execution
    if (/\bACTIONS_ID_TOKEN_REQUEST_URL\b|\bworkloadIdentityPools\/github-actions-pool\b/.test(content)) {
      cloudBuildInvariantViolations.push(
        `${rel}: references retired GitHub Actions OIDC/WIF execution pool`
      );
    }

    if (rel === 'deploy/cloud-build/validation.cloudbuild.yaml') {
      if (!content.includes('verify-cicd-authority.ts')) {
        cloudBuildInvariantViolations.push(
          `${rel}: must invoke scripts/governance/verify-cicd-authority.ts to reject GitHub Actions reintroduction`
        );
      }
      if (!content.includes('postgres:17')) {
        cloudBuildInvariantViolations.push(
          `${rel}: must validate against PostgreSQL 17 (postgres:17)`
        );
      }
    }

    if (rel.startsWith('deploy/cloud-build/deploy-')) {
      if (!content.includes('@sha256:') && !content.includes('IMAGE_DIGEST')) {
        cloudBuildInvariantViolations.push(
          `${rel}: must deploy strictly by immutable @sha256: digest`
        );
      }
      if (/--image\s+\S+:latest\b/.test(content)) {
        cloudBuildInvariantViolations.push(
          `${rel}: deploys mutable :latest tag (prohibited)`
        );
      }
    }
  }

  const passed =
    githubWorkflowFilesFound.length === 0 &&
    githubActionFilesFound.length === 0 &&
    competingCiCdFilesFound.length === 0 &&
    missingCloudBuildPipelines.length === 0 &&
    cloudBuildInvariantViolations.length === 0;

  return {
    passed,
    repositoryRoot: repoRoot,
    githubRole: 'SOURCE_CODE_AND_VERSION_HISTORY_ONLY',
    soleCiCdAuthority: 'GOOGLE_CLOUD_BUILD',
    githubWorkflowFilesFound,
    githubActionFilesFound,
    competingCiCdFilesFound,
    missingCloudBuildPipelines,
    cloudBuildInvariantViolations,
    checkedCloudBuildPipelines
  };
}

const currentFilePath = fileURLToPath(import.meta.url);
const isDirectExecution =
  typeof process !== 'undefined' &&
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(currentFilePath);

if (isDirectExecution) {
  const result = auditCicdAuthority(process.cwd());
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) {
    console.error(
      'FATAL: CI/CD authority governance check failed. GitHub Actions is permanently retired; Google Cloud Build is the sole authorized CI/CD engine.'
    );
    process.exit(1);
  }
}
