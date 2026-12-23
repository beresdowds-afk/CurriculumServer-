import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CSIIME_DEVELOPER_CONNECT_CONNECTION,
  CSIIME_DEVELOPER_CONNECT_GIT_REPO_LINK,
  CSIIME_DEVELOPER_CONNECT_REPO_LINK,
  CsIimeCloudBuildError,
  GoogleCloudBuildApiClient,
  type CloudBuildApiClient,
  type CloudBuildExecutionStatusSnapshot
} from '../csiime/cloudBuildExecutionAdapter';
import {
  CloudBuildSubmissionError,
  GoogleCloudBuildSubmissionAdapter
} from '../csiime/cloudBuildSubmissionAdapter';
import { createDefaultGcpDomainAdapterRegistry } from '../csiime/gcpDomainAdapters';
import {
  GcpInfrastructureExecutionError,
  GcpInfrastructureExecutionService,
  type GcpInfrastructurePlan
} from '../csiime/gcpInfrastructureExecutionService';
import { GcpRestTransport } from '../csiime/gcpResourceAdapters';
import { CsIimeGovernedOrchestrationService } from '../csiime/governedOrchestrationService';
import { CURRICULUM_INFRA_PROVISIONER_SA } from '../csiime/iamSpecificationRegistry';
import { InMemoryCsIimeLedgerStore, sha256Hex } from '../csiime/ledgerRepository';
import {
  AUTHORITATIVE_PIAM_POLICY_VERSION,
  CsIimePiamGovernanceAdapter,
  type PiamPrincipalContext
} from '../csiime/piamGovernanceBridge';
import {
  DryRunCloudBuildScriptDispatcher,
  ShellScriptGovernanceError,
  ShellScriptGovernanceService
} from '../csiime/shellScriptGovernanceService';
import type {
  PiamVerificationAdapter,
  PiamVerificationRequest,
  PiamVerificationResult
} from '../piamVerificationAdapter';
import { evaluateProductionReadinessGate } from './productionReadinessGate';

const REPO_ROOT = process.cwd();
const PROJECT_ID = 'curious-subject-477114-e4';
const PROJECT_NUMBER = '797788066041';
const REGION = 'europe-west1';
const ACCEPTANCE_BUCKET = 'curriculum-stage4-acceptance-verify-797788066041';
const INFRA_PROVISIONER_SA = `curriculum-infra-provisioner@${PROJECT_ID}.iam.gserviceaccount.com`;
const FOUNDATION_SCRIPT_REL = 'deploy/provision-curriculum-gcp-foundation.sh';
const FOUNDATION_SCRIPT_ABS = path.join(REPO_ROOT, FOUNDATION_SCRIPT_REL);

const OPERATOR_PRINCIPAL: PiamPrincipalContext = {
  userId: 'ops-engineer@curriculum.edu',
  role: 'platform_admin',
  status: 'active',
  authenticated: true,
  mfaVerified: true,
  grantedPermissions: ['platform.infrastructure.execute', 'platform.infrastructure.read']
};

function createMockGcloudBinDir(options: {
  activeAccount: string;
  mutationLogFile: string;
  devConnectExists?: boolean;
  legacyWifExists?: boolean;
}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'curriculum-mock-gcloud-'));

  // Minimal deterministic node-backed jq shim for sandbox environments without jq binary
  const jqPath = path.join(dir, 'jq');
  const jqShim = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
let exitStatus = false;
const vars = {};
const positional = [];
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '-r') continue;
  if (a === '-e') { exitStatus = true; continue; }
  if (a === '--arg') { vars[args[i + 1]] = args[i + 2]; i += 2; continue; }
  positional.push(a);
}
const filter = positional[0] || '.';
const filePath = positional[1];
const raw = filePath ? fs.readFileSync(filePath, 'utf8') : fs.readFileSync(0, 'utf8');
const data = raw.trim() ? JSON.parse(raw) : null;

function evalFilter(f, obj) {
  const s = f.trim();
  if (s === '.isExecutionAllowList') return obj?.isExecutionAllowList;
  if (s.includes('.scripts[] | select(.path==$p) | .sha256')) {
    return (obj?.scripts || []).find((x) => x.path === vars.p)?.sha256 ?? '';
  }
  if (s.includes('.scripts[] | select(.path==$p) | .risk')) {
    return (obj?.scripts || []).find((x) => x.path === vars.p)?.risk ?? '';
  }
  if (s.includes('.bindings // []') && s.includes('workloadIdentityUser')) {
    return (obj?.bindings || []).some(
      (b) => b.role === 'roles/iam.workloadIdentityUser' &&
        (b.members || []).some((m) => String(m).includes(vars.pool || ''))
    );
  }
  if (s.includes('.bindings // []') && s.includes('$role') && s.includes('$member')) {
    return (obj?.bindings || []).some(
      (b) => b.role === vars.role && (b.members || []).includes(vars.member)
    );
  }
  if (s.includes('.spec.template.spec.serviceAccountName')) {
    return obj?.spec?.template?.spec?.serviceAccountName || '';
  }
  if (s.includes('.[] | select(.topic == $topic)')) {
    return '';
  }
  const simpleMatch = /^\\.([A-Za-z0-9_.]+)(?:\\s*\\/\\/\\s*(.+))?$/.exec(s);
  if (simpleMatch) {
    const parts = simpleMatch[1].split('.');
    let cur = obj;
    for (const p of parts) cur = cur != null ? cur[p] : undefined;
    if (cur !== undefined && cur !== null) return cur;
    const fb = (simpleMatch[2] || '').trim();
    if (fb === 'empty' || fb === '""') return '';
    if (fb === 'false') return false;
    if (fb === '0') return 0;
    return '';
  }
  return '';
}

const out = evalFilter(filter, data);
if (exitStatus) {
  process.exit(out ? 0 : 1);
}
if (out !== undefined && out !== null && out !== '') {
  process.stdout.write(String(out) + '\\n');
}
`;
  fs.writeFileSync(jqPath, jqShim, { mode: 0o755 });

  const gcloudPath = path.join(dir, 'gcloud');
  const script = `#!/usr/bin/env bash
set -euo pipefail
ARGS="$*"
case "$ARGS" in
  *" create "*|*" enable "*|*" add-iam-policy-binding "*|*" update "*|*" delete "*)
    echo "$ARGS" >> "${options.mutationLogFile}"
    ;;
esac

if [[ "$1" == "auth" && "$2" == "list" ]]; then
  echo "${options.activeAccount}"
  exit 0
fi

if [[ "$1" == "projects" && "$2" == "describe" ]]; then
  if [[ "$ARGS" == *"projectNumber"* ]]; then
    echo "${PROJECT_NUMBER}"
  else
    echo "${PROJECT_ID}"
  fi
  exit 0
fi

if [[ "$1" == "projects" && "$2" == "get-iam-policy" ]]; then
  echo '{"bindings":[]}'
  exit 0
fi

if [[ "$1" == "services" && "$2" == "list" ]]; then
  echo "run.googleapis.com"
  echo "cloudbuild.googleapis.com"
  echo "developerconnect.googleapis.com"
  exit 0
fi

if [[ "$1" == "developer-connect" ]]; then
  if [[ "${options.devConnectExists ? 'true' : 'false'}" == "true" ]]; then
    echo "name: ${CSIIME_DEVELOPER_CONNECT_GIT_REPO_LINK}"
    exit 0
  fi
  exit 1
fi

if [[ "$1" == "iam" && "$2" == "workload-identity-pools" ]]; then
  if [[ "${options.legacyWifExists ? 'true' : 'false'}" == "true" ]]; then
    echo "projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github-actions-pool"
    exit 0
  fi
  exit 1
fi

if [[ "$1" == "iam" && "$2" == "service-accounts" && "$3" == "describe" ]]; then
  if [[ "$4" == "backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com" ]]; then
    echo '{"email":"backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com","displayName":"Unified Backend Cloud Run runtime identity"}'
    exit 0
  fi
  if [[ "$4" == "curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com" ]]; then
    echo '{"email":"curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com","displayName":"Google Cloud Build application deployment identity (least-privilege)"}'
    exit 0
  fi
  if [[ "$4" == "scme-runtime@${PROJECT_ID}.iam.gserviceaccount.com" ]]; then
    echo '{"email":"scme-runtime@${PROJECT_ID}.iam.gserviceaccount.com","displayName":"Curriculum SCME Runtime (existing, adopt-only)"}'
    exit 0
  fi
  exit 1
fi

if [[ "$1" == "iam" && "$2" == "service-accounts" && "$3" == "get-iam-policy" ]]; then
  echo '{"bindings":[]}'
  exit 0
fi

if [[ "$1" == "artifacts" && "$2" == "repositories" && "$3" == "describe" ]]; then
  echo '{"name":"curriculum-registry"}'
  exit 0
fi

if [[ "$1" == "artifacts" && "$2" == "repositories" && "$3" == "get-iam-policy" ]]; then
  echo '{"bindings":[]}'
  exit 0
fi

if [[ "$1" == "run" && "$2" == "services" && "$3" == "describe" ]]; then
  echo '{"spec":{"template":{"spec":{"serviceAccountName":"backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com"}}}}'
  exit 0
fi

if [[ "$1" == "run" && "$2" == "services" && "$3" == "get-iam-policy" ]]; then
  echo '{"bindings":[]}'
  exit 0
fi

if [[ "$1" == "pubsub" && "$2" == "subscriptions" && "$3" == "list" ]]; then
  echo '[]'
  exit 0
fi

if [[ "$1" == "pubsub" || "$1" == "tasks" || "$1" == "secrets" ]]; then
  exit 1
fi

exit 0
`;
  fs.writeFileSync(gcloudPath, script, { mode: 0o755 });
  return dir;
}

function createControllablePiamAdapter(options?: {
  revokedApprovals?: ReadonlySet<string>;
  approverIdentity?: string;
}): PiamVerificationAdapter {
  const consumed = new Set<string>();
  return {
    async verifyAndConsume(req: PiamVerificationRequest): Promise<PiamVerificationResult> {
      if (options?.revokedApprovals?.has(req.approvalId)) {
        return {
          status: 'rejected',
          approvalId: req.approvalId,
          reason: `Authoritative PIAM approval '${req.approvalId}' has been REVOKED.`,
          consumed: false
        };
      }
      if (consumed.has(req.approvalId)) {
        return {
          status: 'rejected',
          approvalId: req.approvalId,
          reason: `Approval '${req.approvalId}' was already consumed (replay rejected).`,
          consumed: false
        };
      }
      consumed.add(req.approvalId);
      return {
        status: 'verified',
        approvalId: req.approvalId,
        approverIdentity: options?.approverIdentity ?? 'human-security-approver@curriculum.edu',
        contractHash: req.contractHash,
        operation: req.operation,
        tenantId: req.contract.tenantId,
        applicationInstanceId: req.contract.applicationInstanceId,
        targetProjectId: req.contract.customerProjectId ?? PROJECT_ID,
        targetResource: req.targetResource ?? ACCEPTANCE_BUCKET,
        expiresAt: req.contract.expiresAt,
        authenticationAssurance: 'mfa_verified',
        requesterApproverSeparated: true,
        consumed: true,
        evidenceReference: `piam_ev_${req.approvalId}`,
        evidenceHash: sha256Hex({ approvalId: req.approvalId, contractHash: req.contractHash })
      };
    }
  };
}

function createMockCloudBuildClient(options?: {
  buildStatus?: CloudBuildExecutionStatusSnapshot['status'];
  throwOnTrigger?: Error;
}): {
  client: CloudBuildApiClient;
  triggerCalls: Array<{ triggerName: string; substitutions: Record<string, string> }>;
  getBuildCalls: string[];
} {
  const triggerCalls: Array<{ triggerName: string; substitutions: Record<string, string> }> = [];
  const getBuildCalls: string[] = [];
  let buildCounter = 0;

  const client: CloudBuildApiClient = {
    async getTriggerProtection({ projectId, region, triggerName }) {
      return {
        name: `projects/${projectId}/locations/${region}/triggers/${triggerName}`,
        triggerName,
        disabled: false,
        filename: 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
        approvalConfig: { approvalRequired: true }
      };
    },
    async runTrigger(input) {
      if (options?.throwOnTrigger) {
        throw options.throwOnTrigger;
      }
      triggerCalls.push({ triggerName: input.triggerName, substitutions: input.substitutions });
      buildCounter += 1;
      const buildId = `cb-reconcile-build-${String(buildCounter).padStart(4, '0')}`;
      return {
        accepted: true,
        operationName: `projects/${input.projectId}/locations/${input.region}/operations/op-${buildId}`,
        cloudBuildBuildId: buildId,
        cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${input.region}/${buildId}?project=${input.projectId}`
      };
    },
    async getBuild({ buildId, projectId, region }) {
      getBuildCalls.push(buildId);
      const status = options?.buildStatus ?? 'SUCCESS';
      return {
        buildId,
        projectId,
        region,
        status,
        logUrl: `https://console.cloud.google.com/cloud-build/builds;region=${region}/${buildId}?project=${projectId}`,
        serviceAccount: CURRICULUM_INFRA_PROVISIONER_SA,
        startTime: '2026-12-23T00:00:05Z',
        finishTime: status === 'WORKING' || status === 'QUEUED' ? null : '2026-12-23T00:01:00Z',
        statusDetail: status === 'FAILURE' ? 'Simulated Cloud Build worker step failure' : null
      };
    }
  };

  return { client, triggerCalls, getBuildCalls };
}

// =============================================================================
// 1. GCP FOUNDATION SCRIPT RECONCILIATION & FAIL-CLOSED --apply BOUNDARY TESTS
// =============================================================================

test('Foundation script dry-run: non-mutating, adopts existing resources, audits retired WIF read-only, inspects Developer Connect read-only, uses Cloud Build description for curriculum-ci-deployer', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curriculum-foundation-dryrun-'));
  const mutationLog = path.join(tmpDir, 'mutations.log');
  const mockBin = createMockGcloudBinDir({
    activeAccount: 'operator@example.com',
    mutationLogFile: mutationLog,
    devConnectExists: true,
    legacyWifExists: true
  });

  try {
    const res = spawnSync('bash', [FOUNDATION_SCRIPT_ABS], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${mockBin}:${process.env.PATH ?? ''}`
      }
    });

    assert.equal(res.status, 0, `Dry-run should exit 0. stderr=${res.stderr}\nstdout=${res.stdout}`);
    assert.equal(fs.existsSync(mutationLog), false, 'Dry-run MUST perform zero mutating gcloud commands');

    const output = res.stdout;
    assert.match(output, /Mode\s*:\s*dry-run/i);
    assert.match(output, /\[PRESENT\].*developerconnect\.googleapis\.com/i);
    assert.match(output, /\[ADOPT-PRESENT\].*Developer Connect link.*curriculumserver-github.*curriculumserver-repo/i);
    assert.match(output, /\[LEGACY-RETIRED\].*github-actions-pool/i);
    assert.match(output, /\[ADOPT-PRESENT\].*curriculum-ci-deployer/i);
    assert.match(output, /\[ADOPT-PRESENT\].*scme-runtime/i);
    assert.match(output, /Google Cloud Build application deployment identity/i);

    // Must NEVER propose creating or binding retired GitHub Actions WIF
    assert.doesNotMatch(output, /workload-identity-pools create/i);
    assert.doesNotMatch(output, /providers create-oidc/i);
    assert.doesNotMatch(output, /roles\/iam\.workloadIdentityUser/i);
    assert.doesNotMatch(output, /token\.actions\.githubusercontent\.com/i);
    assert.doesNotMatch(output, /GitHub Actions CI deployment identity/i);

    // Verify script itself starts with #!/usr/bin/env bash on line 1
    const rawScript = fs.readFileSync(FOUNDATION_SCRIPT_ABS, 'utf8');
    assert.equal(rawScript.split('\n')[0], '#!/usr/bin/env bash');
  } finally {
    fs.rmSync(mockBin, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Foundation script --apply: rejects direct developer shell, spoofed BUILD_ID without metadata, personal gcloud account, and tampered script hash', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curriculum-foundation-apply-'));
  const mutationLog = path.join(tmpDir, 'mutations.log');
  const mockBinPersonal = createMockGcloudBinDir({
    activeAccount: 'developer-personal@gmail.com',
    mutationLogFile: mutationLog
  });
  const mockBinProvisioner = createMockGcloudBinDir({
    activeAccount: INFRA_PROVISIONER_SA,
    mutationLogFile: mutationLog
  });

  try {
    // Case A: Direct shell --apply without BUILD_ID
    const resNoBuild = spawnSync('bash', [FOUNDATION_SCRIPT_ABS, '--apply'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        PATH: `${mockBinPersonal}:${process.env.PATH ?? ''}`,
        HOME: tmpDir
      }
    });
    assert.notEqual(resNoBuild.status, 0, 'Direct --apply without BUILD_ID MUST fail closed');
    assert.match(resNoBuild.stderr + resNoBuild.stdout, /GOVERNED_APPLY_REQUIRES_CLOUD_BUILD|Missing Cloud Build BUILD_ID/i);

    // Case B: Spoofed BUILD_ID without governed metadata JSON
    const resNoMeta = spawnSync('bash', [FOUNDATION_SCRIPT_ABS, '--apply'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        PATH: `${mockBinProvisioner}:${process.env.PATH ?? ''}`,
        HOME: tmpDir,
        BUILD_ID: 'spoofed-local-build-id',
        CSIIME_GOVERNED_META_FILE: path.join(tmpDir, 'nonexistent-meta.json')
      }
    });
    assert.notEqual(resNoMeta.status, 0, 'Spoofed BUILD_ID without governed metadata JSON MUST fail closed');
    assert.match(resNoMeta.stderr + resNoMeta.stdout, /GOVERNED_APPLY_MISSING_VERIFIED_CONTRACT|governed metadata/i);

    // Case C: Valid-looking metadata JSON but personal gcloud account (not curriculum-infra-provisioner)
    const liveSha = createHash('sha256').update(fs.readFileSync(FOUNDATION_SCRIPT_ABS)).digest('hex');
    const metaFile = path.join(tmpDir, 'governed-meta.json');
    fs.writeFileSync(
      metaFile,
      JSON.stringify({
        scriptPath: FOUNDATION_SCRIPT_REL,
        operation: 'apply',
        executeLive: true,
        executionMode: 'LIVE_EXECUTION',
        adoptVerified: true,
        decisionId: 'csiime-dec-test-001',
        executionId: 'exec-test-001',
        piamAuthorizationId: 'piam-auth-test-001',
        approvalRef: 'human-approval-ref-001',
        executionContractSha256: 'a'.repeat(64),
        liveSha
      }),
      'utf8'
    );

    const resPersonalSa = spawnSync('bash', [FOUNDATION_SCRIPT_ABS, '--apply'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        PATH: `${mockBinPersonal}:${process.env.PATH ?? ''}`,
        HOME: tmpDir,
        BUILD_ID: 'cb-build-test-001',
        CSIIME_GOVERNED_META_FILE: metaFile,
        CSIIME_GOVERNANCE_BASELINE_FILE: path.join(REPO_ROOT, 'scripts/governance/reviewed-script-baseline.json')
      }
    });
    assert.notEqual(resPersonalSa.status, 0, '--apply under personal developer account MUST fail closed');
    assert.match(resPersonalSa.stderr + resPersonalSa.stdout, /GOVERNED_APPLY_UNAUTHORIZED_IDENTITY/i);

    // Case D: Tampered script hash (metadata liveSha mismatch)
    const tamperedMetaFile = path.join(tmpDir, 'tampered-meta.json');
    fs.writeFileSync(
      tamperedMetaFile,
      JSON.stringify({
        scriptPath: FOUNDATION_SCRIPT_REL,
        operation: 'apply',
        executeLive: true,
        executionMode: 'LIVE_EXECUTION',
        adoptVerified: true,
        decisionId: 'csiime-dec-test-002',
        executionId: 'exec-test-002',
        piamAuthorizationId: 'piam-auth-test-002',
        approvalRef: 'human-approval-ref-002',
        executionContractSha256: 'b'.repeat(64),
        liveSha: '0'.repeat(64)
      }),
      'utf8'
    );
    const resTampered = spawnSync('bash', [FOUNDATION_SCRIPT_ABS, '--apply'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        PATH: `${mockBinProvisioner}:${process.env.PATH ?? ''}`,
        HOME: tmpDir,
        BUILD_ID: 'cb-build-test-002',
        CSIIME_GOVERNED_META_FILE: tamperedMetaFile,
        CSIIME_GOVERNANCE_BASELINE_FILE: path.join(REPO_ROOT, 'scripts/governance/reviewed-script-baseline.json')
      }
    });
    assert.notEqual(resTampered.status, 0, '--apply with tampered liveSha MUST fail closed');
    assert.match(resTampered.stderr + resTampered.stdout, /GOVERNED_APPLY_HASH_MISMATCH|does not match/i);

    assert.equal(fs.existsSync(mutationLog), false, 'Zero mutating gcloud calls allowed when --apply is blocked');
  } finally {
    fs.rmSync(mockBinPersonal, { recursive: true, force: true });
    fs.rmSync(mockBinProvisioner, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ShellScriptGovernanceService rejects modified/unreviewed foundation script hash', async () => {
  const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'curriculum-shell-drift-'));
  try {
    fs.mkdirSync(path.join(tmpWorkspace, 'deploy'), { recursive: true });
    fs.mkdirSync(path.join(tmpWorkspace, 'scripts/governance'), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, 'scripts/governance/reviewed-script-baseline.json'),
      path.join(tmpWorkspace, 'scripts/governance/reviewed-script-baseline.json')
    );
    fs.writeFileSync(
      path.join(tmpWorkspace, FOUNDATION_SCRIPT_REL),
      fs.readFileSync(FOUNDATION_SCRIPT_ABS, 'utf8') + '\n# unauthorized unreviewed edit\n',
      'utf8'
    );

    const gov = new ShellScriptGovernanceService({ workspaceRoot: tmpWorkspace, requireLiveDispatcher: false });
    const result = await gov.evaluateExecutionEligibility({
      scriptPath: FOUNDATION_SCRIPT_REL,
      operation: 'dry_run',
      targetEnvironment: 'staging',
      targetProjectId: PROJECT_ID,
      requestedBy: 'ops-engineer@curriculum.edu',
      executionIdentity: 'curriculum-infra-provisioner',
      targetResourceScope: `projects/${PROJECT_ID}`,
      adoptBeforeCreateVerified: true
    });

    assert.equal(result.decision.eligible, false);
    assert.equal(result.decision.code, 'SCRIPT_CONTENT_DRIFT_DETECTED');
    assert.ok(
      result.decision.reasons.some((r) => /drift|SHA-256|baseline/i.test(r)),
      `Expected drift/SHA-256 rejection reason, got: ${result.decision.reasons.join('; ')}`
    );
  } finally {
    fs.rmSync(tmpWorkspace, { recursive: true, force: true });
  }
});

// =============================================================================
// 2. PRODUCTION CLOUD BUILD DISPATCHER WIRING & MONITORING TESTS
// =============================================================================

test('ShellScriptGovernanceService & CsIimeGovernedOrchestrationService production wiring: selects GoogleCloudBuildSubmissionAdapter in production, DryRun in non-prod, and fails closed on dry-run/null in production', () => {
  const ledger = new InMemoryCsIimeLedgerStore();

  // 1. Non-production mode defaults to dry_run
  const nonProdGov = new ShellScriptGovernanceService({
    workspaceRoot: REPO_ROOT,
    ledger,
    requireLiveDispatcher: false
  });
  assert.equal(nonProdGov.dispatcherMode, 'dry_run');
  assert.equal(nonProdGov.getExecutionWiringSummary().supportsLiveBuildMonitoring, false);

  // 2. Production mode automatically wires GoogleCloudBuildSubmissionAdapter
  const prodGov = new ShellScriptGovernanceService({
    workspaceRoot: REPO_ROOT,
    ledger,
    requireLiveDispatcher: true
  });
  assert.equal(prodGov.dispatcherMode, 'live_cloud_build');
  const prodSummary = prodGov.getExecutionWiringSummary();
  assert.equal(prodSummary.productionLiveRequired, true);
  assert.equal(prodSummary.supportsLiveBuildMonitoring, true);
  assert.equal(prodSummary.triggerName, 'shell-script-controlled-execution');
  assert.equal(prodSummary.developerConnectGitRepositoryLink, CSIIME_DEVELOPER_CONNECT_GIT_REPO_LINK);

  // 3. Passing DryRunCloudBuildScriptDispatcher in production fails closed (503)
  assert.throws(
    () =>
      new ShellScriptGovernanceService({
        workspaceRoot: REPO_ROOT,
        ledger,
        requireLiveDispatcher: true,
        dispatcher: new DryRunCloudBuildScriptDispatcher()
      }),
    (err: unknown) =>
      err instanceof ShellScriptGovernanceError &&
      err.code === 'LIVE_CLOUD_BUILD_DISPATCHER_REQUIRED' &&
      err.httpStatus === 503
  );

  // 4. Passing null dispatcher in production fails closed (503)
  assert.throws(
    () =>
      new ShellScriptGovernanceService({
        workspaceRoot: REPO_ROOT,
        ledger,
        requireLiveDispatcher: true,
        dispatcher: null
      }),
    (err: unknown) =>
      err instanceof ShellScriptGovernanceError &&
      err.code === 'LIVE_CLOUD_BUILD_DISPATCHER_REQUIRED' &&
      err.httpStatus === 503
  );

  // 5. CsIimeGovernedOrchestrationService wires GoogleCloudBuildSubmissionAdapter directly (no silent DryRun)
  const { client: mockCbClient } = createMockCloudBuildClient({ buildStatus: 'SUCCESS' });
  const orchestration = new CsIimeGovernedOrchestrationService({
    workspaceRoot: REPO_ROOT,
    ledger,
    cloudBuildSubmissionAdapter: new GoogleCloudBuildSubmissionAdapter({ apiClient: mockCbClient, ledger })
  });
  assert.equal(orchestration.shellGovernance.dispatcherMode, 'live_cloud_build');
  assert.equal(orchestration.shellGovernance.getExecutionWiringSummary().supportsLiveBuildMonitoring, true);
});

test('Live Cloud Build submission & monitoring: missing GCP auth fails closed, unauthorized request makes 0 API calls, mocked Cloud Build client submits & monitors and handles build/permission failures', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const baselineJson = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'scripts/governance/reviewed-script-baseline.json'), 'utf8')
  ) as { scripts: Array<{ path: string; sha256: string }> };
  const foundationSha = baselineJson.scripts.find((s) => s.path === FOUNDATION_SCRIPT_REL)?.sha256;
  assert.ok(foundationSha);

  // Case A: Missing GCP auth fails closed before submitting to Cloud Build
  const noAuthClient = new GoogleCloudBuildApiClient({
    tokenProvider: async () => null
  });
  const noAuthAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: noAuthClient, ledger });

  await assert.rejects(
    () =>
      noAuthAdapter.submitGovernedBuild({
        executionId: 'exec-no-auth-001',
        operatingMode: 'LIVE_EXECUTION',
        targetProjectId: PROJECT_ID,
        targetRegion: REGION,
        triggerName: 'shell-script-controlled-execution',
        buildConfigPath: 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
        buildServiceAccount: 'curriculum-infra-provisioner',
        repository: 'beresdowds-afk/CurriculumServer-',
        commitSha: '1234567890abcdef1234567890abcdef12345678',
        scriptPath: FOUNDATION_SCRIPT_REL,
        scriptSha256: foundationSha,
        expectedScriptSha256: foundationSha,
        csiimeDecisionId: 'csiime-dec-no-auth-001',
        piamAuthorizationId: 'piam-auth-no-auth-001',
        piamAuthorizationExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        approvalRequired: true,
        approvalRef: 'human-approval-no-auth-001',
        executionContractHash: 'c'.repeat(64),
        targetEnvironment: 'staging',
        targetResourceScope: `projects/${PROJECT_ID}`,
        operation: 'apply',
        requestedBy: 'ops-engineer@curriculum.edu'
      }),
    (err: unknown) =>
      err instanceof CsIimeCloudBuildError &&
      /bearer token|not configured|auth/i.test(err.message)
  );

  // Case B: Unauthorized shell execution rejected before submission (0 Cloud Build API calls)
  const { client: mockCbClient, triggerCalls, getBuildCalls } = createMockCloudBuildClient({ buildStatus: 'SUCCESS' });
  const liveAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: mockCbClient, ledger });
  const prodGov = new ShellScriptGovernanceService({
    workspaceRoot: REPO_ROOT,
    ledger,
    requireLiveDispatcher: true,
    dispatcher: liveAdapter
  });

  await assert.rejects(
    () =>
      prodGov.submitControlledCloudBuildExecution({
        scriptPath: FOUNDATION_SCRIPT_REL,
        operation: 'apply',
        targetEnvironment: 'staging',
        targetProjectId: PROJECT_ID,
        requestedBy: 'ops-engineer@curriculum.edu',
        executionIdentity: 'curriculum-infra-provisioner',
        targetResourceScope: `projects/${PROJECT_ID}`,
        adoptBeforeCreateVerified: true
        // Missing approvalRef -> MUST reject before touching Cloud Build
      }),
    (err: unknown) => err instanceof ShellScriptGovernanceError
  );
  assert.equal(triggerCalls.length, 0, 'Unauthorized shell execution MUST make 0 Cloud Build API calls');

  // Case C: Authorized apply submits via GoogleCloudBuildSubmissionAdapter & monitors build status
  const approval = prodGov.registerReviewedApproval({
    approvalRef: 'piam-shell-approval-001',
    scriptPath: FOUNDATION_SCRIPT_REL,
    approvedSha256: foundationSha,
    approvedCommitSha: '1234567890abcdef1234567890abcdef12345678',
    approvedOperations: ['apply'],
    allowedEnvironments: ['staging'],
    allowedExecutionIdentity: 'curriculum-infra-provisioner',
    allowedDatabaseProvider: 'none',
    approvedTargetScope: `projects/${PROJECT_ID}`,
    approvedBy: 'security-approver@curriculum.edu',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    piamApprovalId: 'piam-auth-shell-001',
    adoptBeforeCreateVerified: true,
    notes: 'Authorized Stage 4 foundation reconciliation test'
  });

  const submitted = await prodGov.submitControlledCloudBuildExecution({
    scriptPath: FOUNDATION_SCRIPT_REL,
    operation: 'apply',
    targetEnvironment: 'staging',
    targetProjectId: PROJECT_ID,
    requestedBy: 'ops-engineer@curriculum.edu',
    executionIdentity: 'curriculum-infra-provisioner',
    databaseProvider: 'none',
    targetResourceScope: `projects/${PROJECT_ID}`,
    commitSha: '1234567890abcdef1234567890abcdef12345678',
    adoptBeforeCreateVerified: true,
    approvalRef: approval.approvalRef
  });
  assert.equal(triggerCalls.length, 1);
  assert.equal(triggerCalls[0].triggerName, 'shell-script-controlled-execution');
  assert.equal(submitted.submission.accepted, true);
  assert.ok(submitted.submission.cloudBuildId);

  const monitored = await prodGov.monitorControlledCloudBuildExecution({
    executionId: submitted.decision.decisionId,
    cloudBuildId: submitted.submission.cloudBuildId!,
    requestedBy: 'ops-engineer@curriculum.edu'
  });
  assert.equal(getBuildCalls.length, 1);
  assert.equal(monitored.nativeStatus, 'SUCCESS');
  assert.equal(monitored.milestone, 'BUILD_SUCCEEDED');
  assert.equal(monitored.infrastructureVerified, false, 'BUILD_SUCCEEDED MUST NOT imply INFRASTRUCTURE_VERIFIED');

  // Case D: Cloud Build API permission error fails closed safely
  const { client: permErrClient } = createMockCloudBuildClient({
    throwOnTrigger: new Error('403 PERMISSION_DENIED: cloudbuild.builds.create denied')
  });
  const permErrAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: permErrClient, ledger });
  await assert.rejects(
    () =>
      permErrAdapter.submitGovernedBuild({
        executionId: 'exec-perm-denied-001',
        operatingMode: 'LIVE_EXECUTION',
        targetProjectId: PROJECT_ID,
        targetRegion: REGION,
        triggerName: 'shell-script-controlled-execution',
        buildConfigPath: 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
        buildServiceAccount: 'curriculum-infra-provisioner',
        repository: 'beresdowds-afk/CurriculumServer-',
        commitSha: '1234567890abcdef1234567890abcdef12345678',
        scriptPath: FOUNDATION_SCRIPT_REL,
        scriptSha256: foundationSha,
        expectedScriptSha256: foundationSha,
        csiimeDecisionId: 'csiime-dec-perm-001',
        piamAuthorizationId: 'piam-auth-perm-001',
        piamAuthorizationExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        approvalRequired: true,
        approvalRef: 'human-approval-perm-001',
        executionContractHash: 'd'.repeat(64),
        targetEnvironment: 'staging',
        targetResourceScope: `projects/${PROJECT_ID}`,
        operation: 'apply',
        requestedBy: 'ops-engineer@curriculum.edu'
      }),
    (err: unknown) => err instanceof CloudBuildSubmissionError && /PERMISSION_DENIED/i.test(err.message)
  );
});

// =============================================================================
// 3. FIRST INFRASTRUCTURE ACCEPTANCE PIPELINE (DISPOSABLE GCS BUCKET)
//    6-POINT INDEPENDENT VERIFICATION + ABSENCE-VERIFIED ROLLBACK
// =============================================================================

test('Track 1 acceptance pipeline (gs://curriculum-stage4-acceptance-verify-797788066041): 6-point independent verification, drift rejection on every invariant, missing bucket 404, and separately approved absence-verified rollback', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();

  type MockBucketState =
    | { mode: 'absent' }
    | { mode: 'unreachable' }
    | {
        mode: 'present';
        projectNumber: string;
        location: string;
        ubla: boolean;
        pap: string;
        versioning: boolean;
        labels: Record<string, string>;
      };

  let bucketState: MockBucketState = { mode: 'absent' };

  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes(`storage.googleapis.com/storage/v1/b/${ACCEPTANCE_BUCKET}`)) {
      if (bucketState.mode === 'absent') {
        return new Response(JSON.stringify({ error: { code: 404, message: 'Not Found' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (bucketState.mode === 'unreachable') {
        return new Response(JSON.stringify({ error: { code: 503, message: 'Backend Unavailable' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(
        JSON.stringify({
          name: ACCEPTANCE_BUCKET,
          projectNumber: bucketState.projectNumber,
          location: bucketState.location,
          iamConfiguration: {
            uniformBucketLevelAccess: { enabled: bucketState.ubla },
            publicAccessPrevention: bucketState.pap
          },
          versioning: { enabled: bucketState.versioning },
          labels: bucketState.labels
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ error: { code: 404, message: 'Not Found' } }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  const transport = new GcpRestTransport({ tokenProvider: async () => 'mock-oauth2-token', fetchImpl });
  const { client: cbClient } = createMockCloudBuildClient({ buildStatus: 'SUCCESS' });
  const cbSubmission = new GoogleCloudBuildSubmissionAdapter({ apiClient: cbClient, ledger });
  const domainAdapters = createDefaultGcpDomainAdapterRegistry({ transport, cloudBuildSubmissionAdapter: cbSubmission });
  const piamBridge = new CsIimePiamGovernanceAdapter({
    piamAdapter: createControllablePiamAdapter({ revokedApprovals: new Set(['piam-revoked-rollback']) })
  });
  const shellGov = new ShellScriptGovernanceService({ workspaceRoot: REPO_ROOT, ledger, requireLiveDispatcher: false });
  const execService = new GcpInfrastructureExecutionService({
    ledger,
    piamAdapter: piamBridge,
    domainAdapters,
    cloudBuildAdapter: cbSubmission,
    shellGovernance: shellGov
  });

  const requiredLabels = {
    'managed-by': 'cs-iime',
    stage: 'stage4-acceptance',
    disposable: 'true'
  };

  const plan: GcpInfrastructurePlan = {
    summary: 'Track 1 disposable non-production GCS bucket acceptance verification',
    capabilityId: 'gcp.storage.bucket.manage',
    operation: 'create',
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: ACCEPTANCE_BUCKET,
    targetEnvironment: 'staging',
    parameters: {
      projectNumber: PROJECT_NUMBER,
      location: REGION,
      uniformBucketLevelAccess: true,
      publicAccessPrevention: 'enforced',
      versioningEnabled: true,
      labels: requiredLabels
    },
    recoveryStrategy: `Delete empty disposable bucket ${ACCEPTANCE_BUCKET} under separate PIAM approval and confirm 404 absence`
  };
  const planHash = sha256Hex(plan);
  const bucketPermissions = ['storage.buckets.create', 'storage.buckets.update', 'storage.buckets.get', 'storage.buckets.delete'];

  async function submitAndExecute(idempotencyKey: string, approvalId: string) {
    const submitted = await execService.submitOperation({
      idempotencyKey,
      capabilityId: 'gcp.storage.bucket.manage',
      operation: 'create',
      principal: OPERATOR_PRINCIPAL,
      targetProjectId: PROJECT_ID,
      targetRegion: REGION,
      targetResource: ACCEPTANCE_BUCKET,
      targetEnvironment: 'staging',
      executionIdentity: 'curriculum-infra-provisioner',
      plan,
      approvalBoundPlanHash: planHash,
      policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
      piamApprovalId: approvalId,
      approverIdentity: 'human-security-approver@curriculum.edu',
      approvalExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      identityGrantedIamPermissions: bucketPermissions,
      recoveryStrategy: plan.recoveryStrategy
    });
    assert.equal(submitted.executionStatus, 'SUBMITTED');
    const executed = await execService.monitorOperation(submitted.executionId);
    assert.equal(executed.executionStatus, 'EXECUTED');
    assert.equal(executed.verificationStatus, 'PENDING');
    return executed;
  }

  // Case 1: Missing bucket (404) -> VERIFICATION_FAILED (never VERIFIED/COMPLETED)
  bucketState = { mode: 'absent' };
  const execMissing = await submitAndExecute('t1-missing-001', 'piam-t1-missing-001');
  const recMissing = await execService.reconcileOperation(execMissing.executionId);
  assert.equal(recMissing.executionStatus, 'VERIFICATION_FAILED');
  assert.equal(recMissing.verificationStatus, 'VERIFICATION_FAILED');

  // Case 2: Each of the 6 invariant violations triggers STATE_DRIFT_DETECTED -> ROLLBACK_REQUIRED
  const driftScenarios: Array<{ name: string; state: Extract<MockBucketState, { mode: 'present' }> }> = [
    {
      name: 'wrong_project_number',
      state: { mode: 'present', projectNumber: '999999999999', location: 'EUROPE-WEST1', ubla: true, pap: 'enforced', versioning: true, labels: requiredLabels }
    },
    {
      name: 'wrong_location',
      state: { mode: 'present', projectNumber: PROJECT_NUMBER, location: 'US-CENTRAL1', ubla: true, pap: 'enforced', versioning: true, labels: requiredLabels }
    },
    {
      name: 'disabled_ubla',
      state: { mode: 'present', projectNumber: PROJECT_NUMBER, location: 'EUROPE-WEST1', ubla: false, pap: 'enforced', versioning: true, labels: requiredLabels }
    },
    {
      name: 'non_enforced_pap',
      state: { mode: 'present', projectNumber: PROJECT_NUMBER, location: 'EUROPE-WEST1', ubla: true, pap: 'inherited', versioning: true, labels: requiredLabels }
    },
    {
      name: 'disabled_versioning',
      state: { mode: 'present', projectNumber: PROJECT_NUMBER, location: 'EUROPE-WEST1', ubla: true, pap: 'enforced', versioning: false, labels: requiredLabels }
    },
    {
      name: 'missing_required_label',
      state: { mode: 'present', projectNumber: PROJECT_NUMBER, location: 'EUROPE-WEST1', ubla: true, pap: 'enforced', versioning: true, labels: { 'managed-by': 'cs-iime' } }
    }
  ];

  for (const scenario of driftScenarios) {
    bucketState = scenario.state;
    const executed = await submitAndExecute(`t1-drift-${scenario.name}`, `piam-t1-drift-${scenario.name}`);
    const reconciled = await execService.reconcileOperation(executed.executionId);
    assert.equal(reconciled.executionStatus, 'ROLLBACK_REQUIRED', `${scenario.name} MUST transition to ROLLBACK_REQUIRED`);
    assert.equal(reconciled.verificationStatus, 'STATE_DRIFT_DETECTED', `${scenario.name} MUST report STATE_DRIFT_DETECTED`);
  }

  // Case 3: Compliant 6-point bucket -> VERIFIED -> COMPLETED
  bucketState = {
    mode: 'present',
    projectNumber: PROJECT_NUMBER,
    location: 'EUROPE-WEST1',
    ubla: true,
    pap: 'enforced',
    versioning: true,
    labels: requiredLabels
  };
  const execCompliant = await submitAndExecute('t1-compliant-001', 'piam-t1-compliant-001');
  const completed = await execService.reconcileOperation(execCompliant.executionId);
  assert.equal(completed.executionStatus, 'COMPLETED');
  assert.equal(completed.verificationStatus, 'VERIFIED');
  assert.equal(completed.reconciliationResult?.checks.length, 7);
  assert.ok(completed.reconciliationResult?.checks.every((c) => c.passed));

  // Case 4: Rollback from COMPLETED requires separate approval & independent 404 absence verification
  // 4a. Self-approval rejected (SoD)
  await assert.rejects(
    () =>
      execService.executeAuthorizedRollback(completed.executionId, {
        principal: OPERATOR_PRINCIPAL,
        piamApprovalId: 'piam-rollback-self-001',
        approverIdentity: OPERATOR_PRINCIPAL.userId,
        approvalExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        reason: 'Attempt self-approved rollback'
      }),
    (err: unknown) => err instanceof Error && /self-approve/i.test(err.message)
  );

  // 4b. Bucket still exists (200) -> fails closed with ROLLBACK_VERIFICATION_FAILED (409)
  await assert.rejects(
    () =>
      execService.executeAuthorizedRollback(completed.executionId, {
        principal: OPERATOR_PRINCIPAL,
        piamApprovalId: 'piam-rollback-still-exists-001',
        approverIdentity: 'human-rollback-approver@curriculum.edu',
        approvalExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        reason: 'Cleanup disposable Stage 4 bucket'
      }),
    (err: unknown) =>
      err instanceof GcpInfrastructureExecutionError &&
      err.code === 'ROLLBACK_VERIFICATION_FAILED' &&
      err.httpStatus === 409
  );

  // 4c. GCP API unreachable (503) -> fails closed with ROLLBACK_VERIFICATION_FAILED (503)
  bucketState = { mode: 'unreachable' };
  await assert.rejects(
    () =>
      execService.executeAuthorizedRollback(completed.executionId, {
        principal: OPERATOR_PRINCIPAL,
        piamApprovalId: 'piam-rollback-unreachable-001',
        approverIdentity: 'human-rollback-approver@curriculum.edu',
        approvalExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        reason: 'Cleanup disposable Stage 4 bucket while API unavailable'
      }),
    (err: unknown) =>
      err instanceof GcpInfrastructureExecutionError &&
      err.code === 'ROLLBACK_VERIFICATION_FAILED' &&
      err.httpStatus === 503
  );

  // 4d. Confirmed 404 absence after deletion -> ROLLED_BACK with audit evidence
  bucketState = { mode: 'absent' };
  const rolledBack = await execService.executeAuthorizedRollback(completed.executionId, {
    principal: OPERATOR_PRINCIPAL,
    piamApprovalId: 'piam-rollback-verified-001',
    approverIdentity: 'human-rollback-approver@curriculum.edu',
    approvalExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    reason: 'Authorized cleanup of disposable Stage 4 acceptance bucket'
  });
  assert.equal(rolledBack.executionStatus, 'ROLLED_BACK');
  assert.ok(rolledBack.auditReference);

  const ledgerRecords = await ledger.listAuditEvents({ executionId: completed.executionId });
  const rollbackAudit = ledgerRecords.find((r) => r.action === 'GCP_INFRA_ROLLED_BACK');
  assert.ok(rollbackAudit, 'GCP_INFRA_ROLLED_BACK audit event MUST be recorded in tamper-evident ledger');
  const absenceVerification = rollbackAudit.details?.absenceVerification as Record<string, unknown> | undefined;
  assert.equal(absenceVerification?.absenceVerified, true, 'Rollback audit event MUST include independent absenceVerification evidence');
});

// =============================================================================
// 4. CLOUD BUILD TRIGGER SPECS & STAGE 4 TRACK 1 vs. TRACK 2 SEPARATION
// =============================================================================

test('Cloud Build trigger specifications & Stage 4 readiness gate: canonical Developer Connect link reconciled and Track 1 cleanly separated from Track 2', () => {
  const triggerFiles = [
    'deploy/cloud-build/validation-triggers.yaml',
    'deploy/cloud-build/deployment-triggers.yaml',
    'deploy/cloud-build/privileged-execution-triggers.yaml',
    'deploy/cloud-build/shell-script-governance-triggers.yaml'
  ];

  for (const rel of triggerFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(
      content.includes(CSIIME_DEVELOPER_CONNECT_CONNECTION),
      `${rel} must reference canonical connection ${CSIIME_DEVELOPER_CONNECT_CONNECTION}`
    );
    assert.ok(
      content.includes(CSIIME_DEVELOPER_CONNECT_REPO_LINK),
      `${rel} must reference canonical repo link ${CSIIME_DEVELOPER_CONNECT_REPO_LINK}`
    );
    assert.ok(
      content.includes(CSIIME_DEVELOPER_CONNECT_GIT_REPO_LINK),
      `${rel} must reference canonical full GitRepositoryLink`
    );
    assert.equal(
      content.includes('connection-bvijrxk'),
      false,
      `${rel} must NOT contain stale connection-bvijrxk reference`
    );
  }

  const gate = evaluateProductionReadinessGate({ workspaceRoot: REPO_ROOT });
  assert.equal(gate.repositoryReady, true);
  assert.equal(gate.overallProductionVerdict, 'NOT_READY');
  assert.equal(gate.bypassPermitted, false);

  // Track 1: Repository ready and NOT blocked by Track 2 standalone provisioning
  assert.equal(gate.readinessTracks.track1InitialInfrastructureAcceptance.repositoryReady, true);
  assert.equal(gate.readinessTracks.track1InitialInfrastructureAcceptance.blockedByStandaloneProvisioning, false);
  assert.equal(gate.readinessTracks.track1InitialInfrastructureAcceptance.liveStatus, 'BLOCKED_LIVE_AUTHORIZATION');
  assert.equal(
    gate.readinessTracks.track1InitialInfrastructureAcceptance.targetAcceptanceResource,
    `gs://${ACCEPTANCE_BUCKET}`
  );
  assert.equal(
    gate.readinessTracks.track1InitialInfrastructureAcceptance.developerConnectLink,
    CSIIME_DEVELOPER_CONNECT_GIT_REPO_LINK
  );

  // Track 2: Retains independent BLOCKED_PREREQUISITE gates for all 5 missing components
  assert.equal(gate.readinessTracks.track2StandaloneCustomerProvisioning.repositoryReady, false);
  assert.equal(gate.readinessTracks.track2StandaloneCustomerProvisioning.liveStatus, 'BLOCKED_PREREQUISITE');
  assert.deepEqual(gate.readinessTracks.track2StandaloneCustomerProvisioning.missingComponents, [
    'curriculum-provisioning-agent',
    'curriculum-project-factory',
    'curriculum-infrastructure-deployer',
    'curriculum-domain-manager',
    'cloud-workflows-orchestrator'
  ]);
});
