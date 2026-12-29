import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  ALL_MANAGED_APPLICATION_SERVICES,
  APPLICATION_DEPLOY_CONTRACTS,
  CANONICAL_ARTIFACT_REGISTRY_PREFIX,
  CANONICAL_DEPLOYER_SA,
  CANONICAL_PROJECT_ID,
  CANONICAL_PROJECT_NUMBER,
  CANONICAL_REGION,
  CANONICAL_REPOSITORY,
  CANONICAL_VALIDATION_SA,
  LEGACY_FORBIDDEN_SA,
  PROVISIONING_AGENT_REGISTRATION_STATUS,
  assertDeploymentExecutionBoundary,
  assertImmutableImageDigest,
  buildDeploymentAuditRecord,
  verifyCrossServiceIsolation,
  verifyPreservedRuntimeConfig,
  verifyScmeAccessRestrictions,
  verifySourceProvenance
} from '../../scripts/cloudbuild/deploymentHelpers.js';

const REPO_ROOT = process.cwd();
const VALID_COMMIT_SHA = '0edbab6e90c5941f849beeee038fac461b9ccdea';
const VALID_DIGEST_HEX = 'a'.repeat(64);

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

test('All four dedicated Assignment 2 Cloud Build deployment pipelines exist and satisfy immutable, identity, approval, isolation, and env/secret preservation invariants', () => {
  for (const serviceName of ALL_MANAGED_APPLICATION_SERVICES) {
    const contract = APPLICATION_DEPLOY_CONTRACTS[serviceName];
    const yaml = readRepoFile(contract.cloudBuildConfigPath);
    const nonComment = yaml
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');

    // Canonical identity, region, repository, service, Dockerfile
    assert.match(yaml, new RegExp(`_PROJECT_ID:\\s*${CANONICAL_PROJECT_ID}`), `${serviceName} project ID`);
    assert.match(yaml, new RegExp(`_REGION:\\s*${CANONICAL_REGION}`), `${serviceName} region`);
    assert.match(yaml, /_REPOSITORY:\s*curriculum-registry/, `${serviceName} AR repo`);
    assert.match(yaml, new RegExp(`_SERVICE_NAME:\\s*${serviceName}`), `${serviceName} service name`);
    assert.match(
      yaml,
      new RegExp(`_DOCKERFILE:\\s*${contract.dockerfilePath.replace(/\//g, '\\/')}`),
      `${serviceName} Dockerfile`
    );
    assert.match(
      yaml,
      new RegExp(`_DEPLOYER_SA:\\s*${CANONICAL_DEPLOYER_SA.replace(/\./g, '\\.')}`),
      `${serviceName} reused deployer SA`
    );
    assert.match(
      yaml,
      new RegExp(`_RUNTIME_SA:\\s*${contract.runtimeServiceAccount.replace(/\./g, '\\.')}`),
      `${serviceName} canonical runtime SA`
    );

    // Fail-closed defaults, native logging, reproducible install, Assignment 1 validation
    assert.match(yaml, /_EXECUTE_DEPLOY:\s*'false'/, `${serviceName} must default _EXECUTE_DEPLOY to false`);
    assert.match(yaml, /logging:\s*CLOUD_LOGGING_ONLY/, `${serviceName} logging`);
    assert.match(nonComment, /test -f package-lock\.json/, `${serviceName} lockfile check`);
    assert.match(nonComment, /\bnpm ci\b/, `${serviceName} npm ci`);
    assert.doesNotMatch(nonComment, /\bnpm install\b/, `${serviceName} must not run npm install`);
    assert.match(nonComment, /npm run typecheck/, `${serviceName} typecheck`);
    assert.match(nonComment, /npm run lint:eslint/, `${serviceName} eslint`);
    assert.match(nonComment, /shell-script-governance\.sh check/, `${serviceName} shell governance`);

    // PR blocking, full 40-char SHA, immutable tag conflict, immutable @sha256: deploy, zero :latest
    assert.match(nonComment, /CB_TRIGGER_CONTEXT.*pull_request/, `${serviceName} must block pull requests`);
    assert.match(nonComment, /IMMUTABLE_COMMIT_TAG_CONFLICT/, `${serviceName} immutable tag conflict guard`);
    assert.match(nonComment, /@sha256:/, `${serviceName} immutable digest enforcement`);
    assert.doesNotMatch(nonComment, /:latest\b/, `${serviceName} must never reference :latest`);
    assert.doesNotMatch(nonComment, /workloadIdentityPools/i, `${serviceName} Cloud Build must not use GitHub WIF`);

    // Env vars & Secret Manager preservation (must never overwrite or clear live Cloud Run env/secrets)
    assert.doesNotMatch(nonComment, /--set-env-vars\b/, `${serviceName} must not wipe live env vars`);
    assert.doesNotMatch(nonComment, /--clear-env-vars\b/, `${serviceName} must not clear live env vars`);
    assert.doesNotMatch(nonComment, /--set-secrets\b/, `${serviceName} must not wipe live secrets`);
    assert.doesNotMatch(nonComment, /--clear-secrets\b/, `${serviceName} must not clear live secrets`);

    // Preserves runtime SA explicitly on deploy and checks config preservation + sibling isolation + audit record
    assert.match(nonComment, /--service-account="\$\{CB_RUNTIME_SA\}"/, `${serviceName} preserves runtime SA`);
    assert.match(nonComment, /deploymentHelpers\.ts assert-deploy-boundary/, `${serviceName} boundary helper`);
    assert.match(nonComment, /deploymentHelpers\.ts assert-immutable-digest/, `${serviceName} digest helper`);
    assert.match(nonComment, /deploymentHelpers\.ts verify-config-preservation/, `${serviceName} config preservation helper`);
    assert.match(nonComment, /deploymentHelpers\.ts verify-isolation/, `${serviceName} isolation helper`);
    assert.match(nonComment, /deploymentHelpers\.ts emit-audit-report/, `${serviceName} audit report helper`);

    for (const sibling of contract.siblingServices) {
      assert.ok(
        nonComment.includes(`"${sibling}"`),
        `${serviceName} pipeline must snapshot and verify unrelated sibling '${sibling}'`
      );
    }

    // Pre-deploy runtime SA fail-fast guard & zero standalone school infrastructure provisioning
    assert.match(nonComment, /BEFORE_SA="\$\(cat "\$\{OUT\}\/before-runtime-sa\.txt"\)"/, `${serviceName} must verify existing runtime SA before deploy`);
    assert.doesNotMatch(
      nonComment,
      /gcloud\s+(projects\s+create|sql\s+instances\s+create|billing\s+projects\s+link|iam\s+service-accounts\s+create)|governed-worker\.mjs/,
      `${serviceName} deployment pipeline must not invoke standalone school infrastructure provisioning`
    );

    // Service-specific safeguards
    if (serviceName === 'curriculum-server' || serviceName === 'curriculum-flow') {
      assert.match(nonComment, /domain-mappings list/, `${serviceName} must verify domain mappings untouched`);
      assert.match(nonComment, /diff -u "\$\{OUT\}\/before-domains\.txt" "\$\{OUT\}\/after-domains\.txt"/);
      assert.match(nonComment, /npm run test:separation/);
    } else if (serviceName === 'unified-backend') {
      assert.match(nonComment, /npm run test:migrations:static/);
      assert.match(nonComment, /server\/tenantDatabaseProvisioner\.test\.ts/);
      assert.match(nonComment, /run\.googleapis\.com\/ingress: internal/);
      assert.match(nonComment, /BEFORE_INGRESS="\$\(cat "\$\{OUT\}\/before-ingress\.txt"\)"/);
      assert.match(nonComment, /--ingress=internal/);
      assert.match(nonComment, /\/healthz/);
      assert.match(nonComment, /\/api\/health/);
      assert.match(nonComment, /"mode":"api_only"/);
    } else if (serviceName === 'curriculum-scme') {
      assert.match(nonComment, /postgres:17-alpine/, 'SCME deploy must validate durable outbox on PostgreSQL 17');
      assert.match(nonComment, /npm run test:scme/);
      assert.match(nonComment, /BEFORE_INGRESS="\$\(cat "\$\{OUT\}\/before-ingress\.txt"\)"/);
      assert.match(nonComment, /SCME_COMMISSIONING_INCOMPLETE/);
      assert.match(nonComment, /scmeCommissioningGate\.ts/);
      assert.match(nonComment, /DATABASE_URL:curriculum-scme-postgres-runtime-url/);
      assert.match(nonComment, /--ingress=internal/);
      assert.match(nonComment, /--no-allow-unauthenticated/);
      assert.match(nonComment, /get-iam-policy/);
      assert.match(nonComment, /deploymentHelpers\.ts verify-scme-access/);
      assert.match(nonComment, /run\.googleapis\.com\/ingress: internal/);
    }
  }
});

test('Deployment trigger specification enforces Decision 2 routine main automation, zero PR access, reused deployer SA, and excludes obsolete/Secret Manager resources', () => {
  const triggersYaml = readRepoFile('deploy/cloud-build/deployment-triggers.yaml');

  assert.match(triggersYaml, new RegExp(`projectId:\\s*${CANONICAL_PROJECT_ID}`));
  assert.match(triggersYaml, new RegExp(`projectNumber:\\s*"${CANONICAL_PROJECT_NUMBER}"`));
  assert.match(triggersYaml, new RegExp(`region:\\s*${CANONICAL_REGION}`));
  assert.match(triggersYaml, /owner:\s*beresdowds-afk/);
  assert.match(triggersYaml, /repository:\s*CurriculumServer-/);
  assert.match(triggersYaml, /connectionMode:\s*REUSE_EXISTING_GITHUB_CONNECTION/);
  assert.match(triggersYaml, /createNewServiceAccountWithoutHumanApproval:\s*false/);
  assert.doesNotMatch(triggersYaml, /^\s*pullRequest:/m, 'Deployment triggers must NEVER trigger on pullRequest');

  const expectedTriggers = [
    {
      name: 'curriculum-server-deploy',
      filename: 'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml',
      service: 'curriculum-server',
      image: APPLICATION_DEPLOY_CONTRACTS['curriculum-server'].artifactImageUri,
      runtimeSa: APPLICATION_DEPLOY_CONTRACTS['curriculum-server'].runtimeServiceAccount
    },
    {
      name: 'curriculum-flow-deploy',
      filename: 'deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml',
      service: 'curriculum-flow',
      image: APPLICATION_DEPLOY_CONTRACTS['curriculum-flow'].artifactImageUri,
      runtimeSa: APPLICATION_DEPLOY_CONTRACTS['curriculum-flow'].runtimeServiceAccount
    },
    {
      name: 'unified-backend-deploy',
      filename: 'deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml',
      service: 'unified-backend',
      image: APPLICATION_DEPLOY_CONTRACTS['unified-backend'].artifactImageUri,
      runtimeSa: APPLICATION_DEPLOY_CONTRACTS['unified-backend'].runtimeServiceAccount
    },
    {
      name: 'curriculum-scme-deploy',
      filename: 'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml',
      service: 'curriculum-scme',
      image: APPLICATION_DEPLOY_CONTRACTS['curriculum-scme'].artifactImageUri,
      runtimeSa: APPLICATION_DEPLOY_CONTRACTS['curriculum-scme'].runtimeServiceAccount
    }
  ];

  const uniqueNames = new Set(expectedTriggers.map((t) => t.name));
  const uniqueImages = new Set(expectedTriggers.map((t) => t.image));
  assert.equal(uniqueNames.size, 4, 'All 4 active deployment triggers must have unique names');
  assert.equal(uniqueImages.size, 4, 'All 4 active deployment services must have unique AR destinations');

  for (const t of expectedTriggers) {
    assert.equal(
      APPLICATION_DEPLOY_CONTRACTS[t.service as keyof typeof APPLICATION_DEPLOY_CONTRACTS].canonicalTriggerName,
      t.name
    );
    assert.match(triggersYaml, new RegExp(`name:\\s*${t.name}`));
    assert.match(triggersYaml, new RegExp(`filename:\\s*${t.filename.replace(/\//g, '\\/').replace(/\./g, '\\.')}`));
    assert.match(triggersYaml, new RegExp(`targetCloudRunService:\\s*${t.service}`));
    assert.match(triggersYaml, new RegExp(`canonicalArtifactImage:\\s*${t.image.replace(/\//g, '\\/').replace(/\./g, '\\.')}`));
    assert.match(triggersYaml, new RegExp(`_RUNTIME_SA:\\s*${t.runtimeSa.replace(/\./g, '\\.')}`));
  }

  const approvalMatches = triggersYaml.match(/^\s*approvalRequired:\s*true$/gm) ?? [];
  assert.equal(
    approvalMatches.length,
    0,
    'Routine shared-platform app deploy triggers run automatically after validation on main (Decision 2); privileged triggers retain approvalRequired: true'
  );

  // 4 active deployment triggers + 1 pending registration entry all bind curriculum-ci-deployer
  const saMatches = triggersYaml.match(/^\s*serviceAccount:\s*(.+)$/gm) ?? [];
  assert.equal(saMatches.length, 5, 'All 4 active triggers + 1 pending Provisioning Agent entry must bind explicit deployer serviceAccount');
  for (const line of saMatches) {
    assert.match(line, new RegExp(CANONICAL_DEPLOYER_SA.replace(/\./g, '\\.')));
    assert.doesNotMatch(line, /scme-build-validator|cloudbuild-governance-sa|vertex-express|-runtime@/);
  }

  // Provisioning Agent is explicitly tracked without inventing an unverified image destination
  assert.equal(PROVISIONING_AGENT_REGISTRATION_STATUS.canonicalTriggerName, 'curriculum-provisioning-agent-deploy');
  assert.equal(PROVISIONING_AGENT_REGISTRATION_STATUS.artifactImageUri, null);
  assert.match(triggersYaml, /pendingServiceRegistrations:/);
  assert.match(triggersYaml, /name:\s*curriculum-provisioning-agent-deploy/);
  assert.match(triggersYaml, /runtimeServiceAccount:\s*provisioning-agent-runtime@curious-subject-477114-e4\.iam\.gserviceaccount\.com/);
  assert.match(triggersYaml, /artifactImageDestination:\s*UNDETERMINED_AWAITING_ENTRYPOINT_AND_DOCKERFILE/);

  // Obsolete triggers explicitly flagged with exact IDs for Stage C deletion
  assert.match(triggersYaml, /obsoleteTriggersForRemoval:/);
  assert.match(triggersYaml, /b6347245-d736-4a70-a081-0aed979d91bf/);
  assert.match(triggersYaml, /b3b8f0e8-c106-427d-813d-5696d83a300d/);

  // Explicitly distinguishes out-of-scope obsolete services and Secret Manager resources
  assert.match(triggersYaml, /curriculumflow/);
  assert.match(triggersYaml, /secretManagerResourcesNotCloudRunServices:/);
  assert.match(triggersYaml, /curriculum-scme-storage-vault-keys/);
});

test('assertDeploymentExecutionBoundary enforces deployer-vs-runtime separation, approved main branch, and PR blocking', () => {
  for (const serviceName of ALL_MANAGED_APPLICATION_SERVICES) {
    const contract = APPLICATION_DEPLOY_CONTRACTS[serviceName];

    const valid = assertDeploymentExecutionBoundary({
      serviceName,
      executionIdentity: CANONICAL_DEPLOYER_SA,
      targetRuntimeServiceAccount: contract.runtimeServiceAccount,
      triggerContext: 'main_branch',
      branchName: 'main',
      commitSha: VALID_COMMIT_SHA,
      executeDeploy: true
    });
    assert.equal(valid.allowed, true, `${serviceName} canonical config must pass: ${valid.violations.join('; ')}`);

    // Reject pull requests
    const prDenied = assertDeploymentExecutionBoundary({
      serviceName,
      executionIdentity: CANONICAL_DEPLOYER_SA,
      targetRuntimeServiceAccount: contract.runtimeServiceAccount,
      triggerContext: 'pull_request',
      branchName: 'main',
      commitSha: VALID_COMMIT_SHA,
      executeDeploy: true
    });
    assert.equal(prDenied.allowed, false);
    assert.match(prDenied.violations.join(' '), /Pull-request builds are prohibited/);

    // Reject non-main live deployment
    const untrustedBranch = assertDeploymentExecutionBoundary({
      serviceName,
      executionIdentity: CANONICAL_DEPLOYER_SA,
      targetRuntimeServiceAccount: contract.runtimeServiceAccount,
      triggerContext: 'manual',
      branchName: 'feat/unreviewed-branch',
      commitSha: VALID_COMMIT_SHA,
      executeDeploy: true
    });
    assert.equal(untrustedBranch.allowed, false);
    assert.match(untrustedBranch.violations.join(' '), /UNTRUSTED_SOURCE_BRANCH/);

    // Allow controlled non-main dry-run with _EXECUTE_DEPLOY=false
    const controlledDryRun = assertDeploymentExecutionBoundary({
      serviceName,
      executionIdentity: CANONICAL_DEPLOYER_SA,
      targetRuntimeServiceAccount: contract.runtimeServiceAccount,
      triggerContext: 'manual',
      branchName: 'feat/cloud-build-deploy-migration',
      commitSha: VALID_COMMIT_SHA,
      allowNonMainDryRun: true,
      executeDeploy: false
    });
    assert.equal(controlledDryRun.allowed, true);

    // Reject deployer SA becoming runtime SA
    const deployerAsRuntime = assertDeploymentExecutionBoundary({
      serviceName,
      executionIdentity: CANONICAL_DEPLOYER_SA,
      targetRuntimeServiceAccount: CANONICAL_DEPLOYER_SA,
      triggerContext: 'main_branch',
      branchName: 'main',
      commitSha: VALID_COMMIT_SHA
    });
    assert.equal(deployerAsRuntime.allowed, false);
    assert.match(deployerAsRuntime.violations.join(' '), /DEPLOYER_AS_RUNTIME_FORBIDDEN/);

    // Reject runtime SA or PR validation SA executing deployment
    const runtimeAsDeployer = assertDeploymentExecutionBoundary({
      serviceName,
      executionIdentity: contract.runtimeServiceAccount,
      targetRuntimeServiceAccount: contract.runtimeServiceAccount,
      triggerContext: 'main_branch',
      branchName: 'main',
      commitSha: VALID_COMMIT_SHA
    });
    assert.equal(runtimeAsDeployer.allowed, false);

    const validationSaAsDeployer = assertDeploymentExecutionBoundary({
      serviceName,
      executionIdentity: CANONICAL_VALIDATION_SA,
      targetRuntimeServiceAccount: contract.runtimeServiceAccount,
      triggerContext: 'main_branch',
      branchName: 'main',
      commitSha: VALID_COMMIT_SHA
    });
    assert.equal(validationSaAsDeployer.allowed, false);

    // Reject legacy vertex-express runtime SA and mutable latest SHA
    const legacyRuntime = assertDeploymentExecutionBoundary({
      serviceName,
      executionIdentity: CANONICAL_DEPLOYER_SA,
      targetRuntimeServiceAccount: LEGACY_FORBIDDEN_SA,
      triggerContext: 'main_branch',
      branchName: 'main',
      commitSha: 'latest'
    });
    assert.equal(legacyRuntime.allowed, false);
    assert.match(legacyRuntime.violations.join(' '), /LEGACY_RUNTIME_FORBIDDEN/);
    assert.match(legacyRuntime.violations.join(' '), /INVALID_COMMIT_SHA/);
  }
});

test('assertImmutableImageDigest, verifyPreservedRuntimeConfig, verifyCrossServiceIsolation, and verifyScmeAccessRestrictions fail closed on violations', () => {
  // Immutable digest checks
  const validDigest = `${CANONICAL_ARTIFACT_REGISTRY_PREFIX}/unified-backend@sha256:${VALID_DIGEST_HEX}`;
  assert.equal(assertImmutableImageDigest('unified-backend', validDigest).allowed, true);
  assert.equal(
    assertImmutableImageDigest('unified-backend', `${CANONICAL_ARTIFACT_REGISTRY_PREFIX}/unified-backend:latest`).allowed,
    false
  );
  assert.equal(
    assertImmutableImageDigest('unified-backend', `${CANONICAL_ARTIFACT_REGISTRY_PREFIX}/curriculum-flow@sha256:${VALID_DIGEST_HEX}`).allowed,
    false
  );

  // Runtime config preservation checks (including Decision 4 retained internal ingress on unified-backend)
  const preservedOk = verifyPreservedRuntimeConfig({
    serviceName: 'unified-backend',
    before: {
      envVarNames: ['NODE_ENV', 'DATABASE_PROVIDER', 'PGSSLMODE'],
      secretReferences: ['DATABASE_URL:curriculum-postgres-runtime-url', 'CONTROL_PLANE_SECRET:curriculum-control-plane-secret'],
      serviceAccount: APPLICATION_DEPLOY_CONTRACTS['unified-backend'].runtimeServiceAccount,
      ingress: 'internal'
    },
    after: {
      envVarNames: ['NODE_ENV', 'DATABASE_PROVIDER', 'PGSSLMODE', 'BUILD_COMMIT_SHA'],
      secretReferences: ['DATABASE_URL:curriculum-postgres-runtime-url', 'CONTROL_PLANE_SECRET:curriculum-control-plane-secret'],
      serviceAccount: APPLICATION_DEPLOY_CONTRACTS['unified-backend'].runtimeServiceAccount,
      ingress: 'internal'
    }
  });
  assert.equal(preservedOk.allowed, true);

  const weakenedBackendIngress = verifyPreservedRuntimeConfig({
    serviceName: 'unified-backend',
    before: {
      envVarNames: ['NODE_ENV'],
      secretReferences: ['DATABASE_URL:curriculum-postgres-runtime-url'],
      serviceAccount: APPLICATION_DEPLOY_CONTRACTS['unified-backend'].runtimeServiceAccount,
      ingress: 'internal'
    },
    after: {
      envVarNames: ['NODE_ENV'],
      secretReferences: ['DATABASE_URL:curriculum-postgres-runtime-url'],
      serviceAccount: APPLICATION_DEPLOY_CONTRACTS['unified-backend'].runtimeServiceAccount,
      ingress: 'all'
    }
  });
  assert.equal(weakenedBackendIngress.allowed, false);

  const lostSecret = verifyPreservedRuntimeConfig({
    serviceName: 'unified-backend',
    before: {
      envVarNames: ['NODE_ENV', 'DATABASE_PROVIDER'],
      secretReferences: ['DATABASE_URL:curriculum-postgres-runtime-url', 'CONTROL_PLANE_SECRET:curriculum-control-plane-secret'],
      serviceAccount: APPLICATION_DEPLOY_CONTRACTS['unified-backend'].runtimeServiceAccount,
      ingress: 'internal'
    },
    after: {
      envVarNames: ['NODE_ENV'],
      secretReferences: ['DATABASE_URL:curriculum-postgres-runtime-url'],
      serviceAccount: APPLICATION_DEPLOY_CONTRACTS['unified-backend'].runtimeServiceAccount,
      ingress: 'internal'
    }
  });
  assert.equal(lostSecret.allowed, false);
  assert.match(lostSecret.violations.join(' '), /environment variable\(s\) lost/);
  assert.match(lostSecret.violations.join(' '), /Secret Manager binding\(s\) lost/);

  // Cross-service isolation checks
  const isolatedOk = verifyCrossServiceIsolation({
    targetService: 'curriculum-scme',
    beforeRevisions: {
      'curriculum-server': 'curriculum-server-00010',
      'curriculum-flow': 'curriculum-flow-00012',
      'unified-backend': 'unified-backend-00025'
    },
    afterRevisions: {
      'curriculum-server': 'curriculum-server-00010',
      'curriculum-flow': 'curriculum-flow-00012',
      'unified-backend': 'unified-backend-00025'
    }
  });
  assert.equal(isolatedOk.allowed, true);

  const isolatedFail = verifyCrossServiceIsolation({
    targetService: 'curriculum-scme',
    beforeRevisions: {
      'curriculum-server': 'curriculum-server-00010',
      'curriculum-flow': 'curriculum-flow-00012',
      'unified-backend': 'unified-backend-00025'
    },
    afterRevisions: {
      'curriculum-server': 'curriculum-server-00010',
      'curriculum-flow': 'curriculum-flow-00012',
      'unified-backend': 'unified-backend-00026'
    }
  });
  assert.equal(isolatedFail.allowed, false);
  assert.match(isolatedFail.violations.join(' '), /CROSS_SERVICE_ISOLATION_VIOLATION/);

  // SCME internal ingress & no-unauthenticated access checks
  assert.equal(
    verifyScmeAccessRestrictions({
      ingress: 'internal',
      iamPolicy: {
        bindings: [
          {
            role: 'roles/run.invoker',
            members: [`serviceAccount:${APPLICATION_DEPLOY_CONTRACTS['unified-backend'].runtimeServiceAccount}`]
          }
        ]
      }
    }).allowed,
    true
  );

  const publicScme = verifyScmeAccessRestrictions({
    ingress: 'all',
    iamPolicy: {
      bindings: [{ role: 'roles/run.invoker', members: ['allUsers'] }]
    }
  });
  assert.equal(publicScme.allowed, false);
  assert.match(publicScme.violations.join(' '), /SCME_INGRESS_VIOLATION/);
  assert.match(publicScme.violations.join(' '), /SCME_UNAUTHENTICATED_VIOLATION/);
});

test('buildDeploymentAuditRecord and CLI emit-audit-report emit structured audit evidence for all four applications', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-deploy-audit-'));
  try {
    for (const serviceName of ALL_MANAGED_APPLICATION_SERVICES) {
      const contract = APPLICATION_DEPLOY_CONTRACTS[serviceName];
      const digest = `${contract.artifactImageUri}@sha256:${VALID_DIGEST_HEX}`;
      const record = buildDeploymentAuditRecord({
        serviceName,
        branch: 'main',
        commitSha: VALID_COMMIT_SHA,
        cloudBuildId: `verify-${serviceName}-001`,
        triggerContext: 'main_branch',
        mode: 'DRY_RUN_NO_DEPLOY',
        deployerServiceAccount: CANONICAL_DEPLOYER_SA,
        runtimeServiceAccount: contract.runtimeServiceAccount,
        immutableImageDigest: digest,
        previousRevision: `${serviceName}-00009`,
        deployedRevision: 'DRY_RUN_NOT_DEPLOYED',
        serviceUrl: `https://${serviceName}-797788066041.europe-west1.run.app`,
        ingress: contract.expectedIngress,
        preservedEnvVarCount: 4,
        preservedSecretCount: serviceName.includes('curriculum-s') && serviceName !== 'curriculum-scme' ? 0 : 4,
        healthVerificationStatus: 'SKIPPED_DRY_RUN',
        crossServiceIsolationStatus: 'SKIPPED_DRY_RUN',
        siblingRevisionsUnchanged: {}
      });
      assert.equal(record.event, 'CLOUD_BUILD_DEPLOYMENT_AUDIT_RECORD');
      assert.equal(record.authority, 'GOOGLE_CLOUD_BUILD');
      assert.equal(record.repository, CANONICAL_REPOSITORY);
      assert.equal(record.status, 'PASS');

      const outPath = path.join(tmpDir, `${serviceName}.json`);
      execFileSync(
        process.execPath,
        ['--import', 'tsx', 'scripts/cloudbuild/deploymentHelpers.ts', 'emit-audit-report'],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          env: {
            ...process.env,
            CB_TARGET_SERVICE: serviceName,
            CB_BRANCH_NAME: 'main',
            CB_COMMIT_SHA: VALID_COMMIT_SHA,
            CB_BUILD_ID: `cli-${serviceName}-001`,
            CB_TRIGGER_CONTEXT: 'manual',
            CB_DEPLOY_MODE: 'DRY_RUN_NO_DEPLOY',
            CB_ACTIVE_IDENTITY: CANONICAL_DEPLOYER_SA,
            CB_RUNTIME_SA: contract.runtimeServiceAccount,
            CB_IMAGE_DIGEST: digest,
            CB_PREVIOUS_REVISION: `${serviceName}-00009`,
            CB_DEPLOYED_REVISION: 'DRY_RUN_NOT_DEPLOYED',
            CB_SERVICE_URL: 'DRY_RUN_NOT_DEPLOYED',
            CB_INGRESS: contract.expectedIngress,
            CB_PRESERVED_ENV_COUNT: '4',
            CB_PRESERVED_SECRET_COUNT: '0',
            CB_HEALTH_STATUS: 'SKIPPED_DRY_RUN',
            CB_ISOLATION_STATUS: 'SKIPPED_DRY_RUN',
            CB_AFTER_SIBLINGS_JSON: '{}',
            CB_AUDIT_REPORT_PATH: outPath
          }
        }
      );

      const written = JSON.parse(fs.readFileSync(outPath, 'utf8')) as {
        status: string;
        serviceName: string;
        deployerServiceAccount: string;
        runtimeServiceAccount: string;
      };
      assert.equal(written.status, 'PASS');
      assert.equal(written.serviceName, serviceName);
      assert.equal(written.deployerServiceAccount, CANONICAL_DEPLOYER_SA);
      assert.equal(written.runtimeServiceAccount, contract.runtimeServiceAccount);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Assignment 2 confirms all four retired GitHub deployment workflows are deleted and preserves root cloudbuild.yaml SCME parity', () => {
  for (const serviceName of ALL_MANAGED_APPLICATION_SERVICES) {
    const wfPath = APPLICATION_DEPLOY_CONTRACTS[serviceName].legacyGithubWorkflowPath;
    assert.equal(fs.existsSync(path.join(REPO_ROOT, wfPath)), false, `Retired workflow must be deleted: ${wfPath}`);
  }

  const rootCloudBuild = readRepoFile('cloudbuild.yaml');
  assert.match(rootCloudBuild, /_SCME_SERVICE:\s*curriculum-scme/);
  assert.match(rootCloudBuild, /_SCME_RUNTIME_SA:\s*scme-runtime@curious-subject-477114-e4\.iam\.gserviceaccount\.com/);
  assert.match(rootCloudBuild, /curriculum-scme\)/);
  assert.match(rootCloudBuild, /--ingress=internal/);
  assert.match(rootCloudBuild, /--no-allow-unauthenticated/);
  assert.match(rootCloudBuild, /get-iam-policy/);
  assert.match(rootCloudBuild, /allUsers\|allAuthenticatedUsers/);
  const unapproved = assertDeploymentExecutionBoundary({
    serviceName: 'unified-backend',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    targetRuntimeServiceAccount: APPLICATION_DEPLOY_CONTRACTS['unified-backend'].runtimeServiceAccount,
    triggerContext: 'manual',
    branchName: 'main',
    commitSha: VALID_COMMIT_SHA,
    executeDeploy: true,
    manualDeployApproved: false,
    approvalRef: 'UNSET'
  });
  assert.equal(unapproved.allowed, false);
  assert.match(unapproved.violations.join(' '), /MANUAL_LIVE_DEPLOY_UNAPPROVED/);
  assert.match(unapproved.violations.join(' '), /MANUAL_APPROVAL_REF_REQUIRED/);
});

test('All four deploy Cloud Build YAMLs prevent manual main_branch impersonation and verifySourceProvenance fails closed', () => {
  for (const serviceName of ALL_MANAGED_APPLICATION_SERVICES) {
    const yaml = readRepoFile(APPLICATION_DEPLOY_CONTRACTS[serviceName].cloudBuildConfigPath);
    assert.match(yaml, /_TRIGGER_CONTEXT:\s*manual/, `${serviceName} must default _TRIGGER_CONTEXT to manual`);
    assert.match(yaml, /_MANUAL_DEPLOY_APPROVED:\s*'false'/, `${serviceName} must default _MANUAL_DEPLOY_APPROVED to 'false'`);
    assert.match(yaml, /_APPROVAL_REF:\s*UNSET/, `${serviceName} must default _APPROVAL_REF to UNSET`);
    assert.doesNotMatch(yaml, /BRANCH="\$\{CB_BRANCH_NAME:-main\}"/, `${serviceName} must not default missing BRANCH_NAME to main`);
    assert.match(yaml, /git status --porcelain/, `${serviceName} must verify clean git working tree when .git exists`);
    assert.match(yaml, /git rev-parse HEAD/, `${serviceName} must verify git HEAD matches declared commit SHA`);
  }

  // Valid push-to-main trigger
  assert.equal(
    verifySourceProvenance({
      triggerContext: 'main_branch',
      branchName: 'main',
      nativeCommitSha: VALID_COMMIT_SHA,
      gitHeadCommitSha: VALID_COMMIT_SHA,
      workspaceClean: true,
      commitOnMainBranch: true,
      executeDeploy: true
    }).allowed,
    true
  );

  // Reject manual impersonating main_branch without native COMMIT_SHA
  const impersonation = verifySourceProvenance({
    triggerContext: 'main_branch',
    branchName: 'main',
    nativeCommitSha: '',
    commitShaOverride: VALID_COMMIT_SHA,
    executeDeploy: true
  });
  assert.equal(impersonation.allowed, false);
  assert.match(impersonation.violations.join(' '), /MAIN_TRIGGER_MISSING_NATIVE_SHA/);

  // Reject short SHA
  const shortSha = verifySourceProvenance({
    triggerContext: 'manual',
    branchName: 'main',
    commitShaOverride: VALID_COMMIT_SHA.slice(0, 12),
    executeDeploy: false
  });
  assert.equal(shortSha.allowed, false);
  assert.match(shortSha.violations.join(' '), /MANUAL_INVALID_COMMIT_SHA/);

  // Reject dirty workspace and HEAD mismatch and commit not on main
  const dirtyMismatch = verifySourceProvenance({
    triggerContext: 'manual',
    branchName: 'main',
    commitShaOverride: VALID_COMMIT_SHA,
    gitHeadCommitSha: 'b'.repeat(40),
    workspaceClean: false,
    commitOnMainBranch: false,
    executeDeploy: true,
    manualDeployApproved: true,
    approvalRef: 'CAB-2026-1229-01'
  });
  assert.equal(dirtyMismatch.allowed, false);
  assert.match(dirtyMismatch.violations.join(' '), /GIT_HEAD_MISMATCH/);
  assert.match(dirtyMismatch.violations.join(' '), /DIRTY_WORKSPACE_FORBIDDEN/);
  assert.match(dirtyMismatch.violations.join(' '), /COMMIT_NOT_ON_MAIN/);

  // Reject override mismatch against native SHA
  const overrideMismatch = verifySourceProvenance({
    triggerContext: 'main_branch',
    branchName: 'main',
    nativeCommitSha: VALID_COMMIT_SHA,
    commitShaOverride: 'c'.repeat(40),
    executeDeploy: true
  });
  assert.equal(overrideMismatch.allowed, false);
  assert.match(overrideMismatch.violations.join(' '), /COMMIT_SHA_OVERRIDE_MISMATCH/);

  // Reject manual live deploy with default placeholder approval ref
  const badApprovalRef = verifySourceProvenance({
    triggerContext: 'manual',
    branchName: 'main',
    commitShaOverride: VALID_COMMIT_SHA,
    executeDeploy: true,
    manualDeployApproved: true,
    approvalRef: 'CLOUD_BUILD_NATIVE_APPROVAL'
  });
  assert.equal(badApprovalRef.allowed, false);
  assert.match(badApprovalRef.violations.join(' '), /MANUAL_APPROVAL_REF_REQUIRED/);

  // Allow explicitly approved clean manual live deploy on main
  assert.equal(
    verifySourceProvenance({
      triggerContext: 'manual',
      branchName: 'main',
      commitShaOverride: VALID_COMMIT_SHA,
      gitHeadCommitSha: VALID_COMMIT_SHA,
      workspaceClean: true,
      commitOnMainBranch: true,
      executeDeploy: true,
      manualDeployApproved: true,
      approvalRef: 'CAB-2026-1229-01'
    }).allowed,
    true
  );
});
