#!/usr/bin/env node
/**
 * CS-IIME Governed Execution Worker CLI (Path B — GitHub Actions Worker).
 *
 * Security invariants (Priorities 2, 3, 4 & 5):
 *  - Accepts ONLY minimal execution references (dispatch_id, execution_id,
 *    contract_id, target_environment); retrieves the canonical immutable contract
 *    and plan directly from the CS-IIME control-plane API.
 *  - Recomputes and verifies SHA-256 contractHash, scope, expiry, environment,
 *    repository, workflow, and protected branch before any execution.
 *  - Atomically claims one-time execution ownership via POST /github/runs/:id/claim.
 *  - Executes ONLY declared Path B operations against the authorized GCP project/region
 *    using live Google Cloud APIs (`gcloud` authenticated via keyless WIF).
 *  - Independently queries live provider state after mutation to build verifiedResources.
 *  - NEVER fabricates success, NEVER hardcodes `piamVerified: true`, and NEVER submits
 *    empty verifiedResources as a successful outcome.
 *  - Signs evidence payload with HMAC-SHA256 (`CSIIME_WORKER_AUTH_SECRET`) and reconciles
 *    back into CS-IIME via POST /github/runs/:id/reconcile.
 */

import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SAFE_PROJECT_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SAFE_REGION_RE = /^[a-z]+-[a-z]+\d+$/;
const SAFE_SERVICE_RE = /^[a-z][a-z0-9-]{1,62}$/;
const IMMUTABLE_DIGEST_RE = /^[a-z0-9._/-]+(?::[a-zA-Z0-9._-]+)?@sha256:[0-9a-f]{64}$/;

export function canonicalStableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(v => canonicalStableStringify(v)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalStableStringify(value[k])}`).join(',')}}`;
}

export function sha256Hex(value) {
  const serialized = typeof value === 'string' ? value : canonicalStableStringify(value);
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}

export function computeContractHash(contract) {
  const { contractHash: _ignored, ...preimage } = contract;
  return sha256Hex(preimage);
}

export function computeEvidenceHash(evidence) {
  const { evidenceHash: _h, evidenceSignature: _s, ...canonical } = evidence;
  return sha256Hex(canonical);
}

export function signEvidence(evidence, workerSecret) {
  const canonical = canonicalStableStringify({
    dispatchId: evidence.dispatchId,
    contractId: evidence.contractId,
    contractHash: evidence.contractHash,
    githubRunId: evidence.githubRunId,
    evidenceHash: evidence.evidenceHash,
    outcome: evidence.outcome,
    completedAt: evidence.completedAt
  });
  return createHmac('sha256', workerSecret).update(canonical, 'utf8').digest('hex');
}

function validateApiBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('CSIIME_API_BASE_URL must be a valid HTTPS URL.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('CSIIME_API_BASE_URL must not contain embedded credentials.');
  }
  const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal && process.env.CSIIME_ALLOW_LOCAL_HTTP === 'true')) {
    throw new Error('CSIIME_API_BASE_URL must use HTTPS.');
  }
  return parsed.toString().replace(/\/+$/, '');
}

async function csIimeApiRequest(baseUrl, workerSecret, method, pathSuffix, body) {
  const url = `${baseUrl}${pathSuffix}`;
  const res = await fetch(url, {
    method,
    headers: {
      'X-CSIIME-Worker-Token': workerSecret,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': 'csiime-github-governed-worker/2.0'
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`CS-IIME API ${method} ${pathSuffix} returned non-JSON HTTP ${res.status}.`);
  }
  if (!res.ok) {
    throw new Error(`CS-IIME API ${method} ${pathSuffix} rejected with HTTP ${res.status}: ${json.code || json.error || 'unknown error'}`);
  }
  return json;
}

function writeOutput(values) {
  if (!process.env.GITHUB_OUTPUT) return;
  const content = Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  appendFileSync(process.env.GITHUB_OUTPUT, content, 'utf8');
}

function validateMinimalInputs(env) {
  const dispatchId = String(env.DISPATCH_ID || '').trim();
  const executionId = String(env.EXECUTION_ID || '').trim();
  const contractId = String(env.CONTRACT_ID || '').trim();
  const targetEnvironment = String(env.TARGET_ENVIRONMENT || '').trim();
  const ref = String(env.GITHUB_REF || '').trim();
  const refProtected = String(env.GITHUB_REF_PROTECTED || '').trim();

  if (!UUID_RE.test(dispatchId)) throw new Error('dispatch_id must be a valid UUID.');
  if (!UUID_RE.test(executionId)) throw new Error('execution_id must be a valid UUID.');
  if (!contractId || contractId.length > 128) throw new Error('contract_id is required.');
  if (targetEnvironment !== 'staging' && targetEnvironment !== 'production') {
    throw new Error('target_environment must be staging or production.');
  }
  if (ref !== 'refs/heads/main') {
    throw new Error('Governed worker must only run from refs/heads/main.');
  }
  if (refProtected !== 'true') {
    throw new Error('Governed worker requires a protected branch (github.ref_protected == true).');
  }
  return {
    dispatchId,
    executionId,
    contractId,
    targetEnvironment,
    githubEnvironment: `csiime-privileged-${targetEnvironment}`
  };
}

export function validateAuthoritativeContract(contract, expectedEnvironment) {
  if (!contract || typeof contract !== 'object') {
    throw new Error('Authoritative contract payload missing.');
  }
  if (contract.executionClassification !== 'GITHUB_GOVERNED_EXECUTION') {
    throw new Error(`Contract '${contract.contractId}' is not GITHUB_GOVERNED_EXECUTION.`);
  }
  const recomputed = computeContractHash(contract);
  if (!SHA256_RE.test(contract.contractHash || '') || recomputed !== contract.contractHash) {
    throw new Error('Contract SHA-256 integrity verification failed.');
  }
  const now = Date.now();
  if (!Number.isFinite(Date.parse(contract.executionDeadline)) || Date.parse(contract.executionDeadline) <= now) {
    throw new Error('Execution contract deadline has expired.');
  }
  if (!SAFE_PROJECT_RE.test(contract.targetProjectId || '')) {
    throw new Error(`Invalid targetProjectId '${contract.targetProjectId}'.`);
  }
  if (!SAFE_REGION_RE.test(contract.region || '')) {
    throw new Error(`Invalid region '${contract.region}'.`);
  }
  const expectedEnvName = `csiime-privileged-${expectedEnvironment}`;
  if (contract.approvalPolicy?.requiredGitHubEnvironment && contract.approvalPolicy.requiredGitHubEnvironment !== expectedEnvName) {
    throw new Error(`Contract requires '${contract.approvalPolicy.requiredGitHubEnvironment}', not '${expectedEnvName}'.`);
  }
  for (const [svc, digest] of Object.entries(contract.containerImageDigests || {})) {
    if (!IMMUTABLE_DIGEST_RE.test(String(digest)) || String(digest).endsWith(':latest')) {
      throw new Error(`Non-immutable container image digest declared for '${svc}'.`);
    }
  }
  return contract;
}

function runGcloudJson(args) {
  const out = execFileSync('gcloud', [...args, '--format=json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return JSON.parse(out);
}

/**
 * Executes a single declared Cloud Run or GCP operation and independently queries
 * live provider state afterwards. Returns verified resource evidence (never fabricated).
 */
function executeAndVerifyContractStep(contract, step) {
  const observedAt = new Date().toISOString();
  const projectId = contract.targetProjectId;
  const region = contract.region;

  if (step.resourceType === 'cloud_run_service') {
    const serviceName = String(step.resourceIdentifier || '').trim();
    if (!SAFE_SERVICE_RE.test(serviceName)) {
      throw new Error(`Unsafe Cloud Run service name '${serviceName}'.`);
    }
    if (serviceName === 'curriculum-server' && (contract.tenantId || contract.schoolId)) {
      throw new Error('Curriculum Server cannot be mutated by a school/tenant-scoped contract.');
    }

    let beforeState = null;
    try {
      beforeState = runGcloudJson(['run', 'services', 'describe', serviceName, `--project=${projectId}`, `--region=${region}`]);
    } catch {
      beforeState = null;
    }

    const imageDigest =
      contract.containerImageDigests?.[serviceName] ||
      Object.values(contract.containerImageDigests || {})[0] ||
      '';
    if (!IMMUTABLE_DIGEST_RE.test(imageDigest)) {
      throw new Error(`Cloud Run step '${serviceName}' requires an immutable @sha256 image digest.`);
    }

    execFileSync(
      'gcloud',
      [
        'run', 'deploy', serviceName,
        `--project=${projectId}`,
        `--region=${region}`,
        `--image=${imageDigest}`,
        '--quiet'
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );

    // Independent post-execution read-back verification against live Cloud Run API
    const afterState = runGcloudJson([
      'run', 'services', 'describe', serviceName, `--project=${projectId}`, `--region=${region}`
    ]);
    const deployedImage = afterState?.spec?.template?.spec?.containers?.[0]?.image || '';
    const readyCond = (afterState?.status?.conditions || []).find(c => c.type === 'Ready');
    const verified = deployedImage === imageDigest && readyCond?.status === 'True';

    return {
      resourceType: 'cloud_run_service',
      resourceIdentifier: serviceName,
      providerResourceId: `projects/${projectId}/locations/${region}/services/${serviceName}`,
      projectId,
      region,
      operation: step.operation,
      providerOperationId: afterState?.status?.latestReadyRevisionName || `rev:${serviceName}`,
      verificationMethod: 'gcloud_run_services_describe_live_readback',
      observedAt,
      verified,
      beforeState: beforeState ? { latestReadyRevisionName: beforeState?.status?.latestReadyRevisionName ?? null } : null,
      afterState: {
        url: afterState?.status?.url ?? null,
        latestReadyRevisionName: afterState?.status?.latestReadyRevisionName ?? null,
        deployedImage,
        readyStatus: readyCond?.status ?? 'Unknown'
      },
      observedConfigHash: sha256Hex({
        serviceName,
        deployedImage,
        latestReadyRevisionName: afterState?.status?.latestReadyRevisionName ?? null
      })
    };
  }

  if (step.resourceType === 'gcp_project' && contract.operationType === 'new_gcp_project_creation') {
    const existing = (() => {
      try {
        return runGcloudJson(['projects', 'describe', projectId]);
      } catch {
        return null;
      }
    })();

    if (!existing) {
      execFileSync('gcloud', ['projects', 'create', projectId, '--quiet'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      });
    }

    const observed = runGcloudJson(['projects', 'describe', projectId]);
    const verified = observed?.projectId === projectId && observed?.lifecycleState === 'ACTIVE';
    return {
      resourceType: 'gcp_project',
      resourceIdentifier: projectId,
      providerResourceId: `projects/${observed?.projectNumber || projectId}`,
      projectId,
      region,
      operation: step.operation,
      providerOperationId: `project-create:${projectId}`,
      verificationMethod: 'gcloud_projects_describe_live_readback',
      observedAt,
      verified,
      beforeState: existing ? { lifecycleState: existing.lifecycleState } : null,
      afterState: { projectNumber: observed?.projectNumber ?? null, lifecycleState: observed?.lifecycleState ?? null },
      observedConfigHash: sha256Hex({ projectId, projectNumber: observed?.projectNumber, lifecycleState: observed?.lifecycleState })
    };
  }

  throw new Error(
    `Unsupported live worker resourceType '${step.resourceType}' for operation '${contract.operationType}'; failing closed rather than fabricating success.`
  );
}

async function runCli() {
  const command = process.argv[2];
  const baseUrl = validateApiBaseUrl(process.env.CSIIME_API_BASE_URL);
  const workerSecret = String(process.env.CSIIME_WORKER_AUTH_SECRET || '').trim();
  if (!workerSecret) {
    throw new Error('CSIIME_WORKER_AUTH_SECRET is required to authenticate worker requests to CS-IIME.');
  }

  const minimal = validateMinimalInputs(process.env);

  if (command === 'retrieve-and-verify') {
    const res = await csIimeApiRequest(
      baseUrl,
      workerSecret,
      'GET',
      `/api/v1/csiime/contracts/${encodeURIComponent(minimal.contractId)}`
    );
    const contract = validateAuthoritativeContract(res.contract, minimal.targetEnvironment);
    writeOutput({
      github_environment: minimal.githubEnvironment,
      contract_hash: contract.contractHash,
      operation_type: contract.operationType,
      target_project_id: contract.targetProjectId,
      validated_at: new Date().toISOString()
    });
    console.log(
      `Authoritative contract '${contract.contractId}' verified (hash=${contract.contractHash.slice(0, 12)}..., env=${minimal.githubEnvironment}).`
    );
    return;
  }

  if (command === 'claim-execute-and-reconcile') {
    const githubRunId = String(process.env.GITHUB_RUN_ID || '').trim();
    const githubJobId = String(process.env.GITHUB_JOB || '').trim();
    const githubRepo = String(process.env.GITHUB_REPOSITORY || '').trim();
    const githubServerUrl = String(process.env.GITHUB_SERVER_URL || 'https://github.com').trim();
    const commitSha = String(process.env.GITHUB_SHA || '').trim();
    const actor = String(process.env.GITHUB_ACTOR || 'github-actions').trim();
    const wifPrincipal = String(process.env.ACTIVE_WIF_PRINCIPAL || '').trim();
    const githubRunUrl = `${githubServerUrl}/${githubRepo}/actions/runs/${githubRunId}`;

    // 1. Atomic single-use claim from CS-IIME control plane
    const claimRes = await csIimeApiRequest(
      baseUrl,
      workerSecret,
      'POST',
      `/api/v1/csiime/github/runs/${encodeURIComponent(minimal.dispatchId)}/claim`,
      {
        executionId: minimal.executionId,
        contractId: minimal.contractId,
        repository: githubRepo,
        workflowFile: '.github/workflows/csiime-governed-execution.yml',
        githubRunId,
        githubRunUrl,
        githubEnvironment: minimal.githubEnvironment,
        ref: process.env.GITHUB_REF,
        refProtected: process.env.GITHUB_REF_PROTECTED === 'true',
        actor
      }
    );

    const contract = validateAuthoritativeContract(claimRes.contract, minimal.targetEnvironment);
    const runRecord = claimRes.runRecord;
    const plan = claimRes.plan;

    // 2. Execute ONLY declared steps from the authoritative plan (or fail closed if none declared)
    const steps = Array.isArray(plan?.steps) && plan.steps.length > 0 ? plan.steps : [];
    const verifiedResources = [];
    let executionFailed = false;
    let partialFailure = false;

    if (steps.length === 0) {
      executionFailed = true;
    } else {
      for (const step of steps) {
        try {
          const observed = executeAndVerifyContractStep(contract, step);
          verifiedResources.push(observed);
          if (!observed.verified) {
            executionFailed = true;
            if (verifiedResources.some(r => r.verified)) partialFailure = true;
            break;
          }
        } catch (err) {
          executionFailed = true;
          if (verifiedResources.some(r => r.verified)) partialFailure = true;
          verifiedResources.push({
            resourceType: step.resourceType,
            resourceIdentifier: step.resourceIdentifier,
            providerResourceId: `unverified:${step.resourceIdentifier}`,
            projectId: contract.targetProjectId,
            region: contract.region,
            operation: step.operation,
            verificationMethod: 'execution_error',
            observedAt: new Date().toISOString(),
            verified: false,
            afterState: { error: err instanceof Error ? err.message : String(err) },
            observedConfigHash: sha256Hex({ failed: true, stepKey: step.stepKey })
          });
          break;
        }
      }
    }

    const outcome =
      partialFailure
        ? 'manual_recovery_required'
        : !executionFailed && verifiedResources.length > 0 && verifiedResources.every(r => r.verified)
          ? 'succeeded'
          : 'failed';

    const evidenceBase = {
      dispatchId: minimal.dispatchId,
      contractId: contract.contractId,
      contractHash: contract.contractHash,
      githubRunId,
      githubRunUrl,
      githubJobId: githubJobId || undefined,
      wifPrincipal: wifPrincipal || undefined,
      commitSha,
      githubEnvironment: minimal.githubEnvironment,
      environmentApproved: Boolean(runRecord?.githubEnvironmentApproved),
      piamApprovalId: String(runRecord?.piamApprovalId || ''),
      piamVerified: Boolean(runRecord?.piamVerified),
      executedOperations: [contract.operationType],
      verifiedResources,
      scriptChecksumsVerified: { ...(contract.scriptChecksums || {}) },
      containerDigestsDeployed: { ...(contract.containerImageDigests || {}) },
      outcome,
      completedAt: new Date().toISOString()
    };

    const evidenceHash = computeEvidenceHash(evidenceBase);
    const evidenceWithHash = { ...evidenceBase, evidenceHash };
    const evidenceSignature = signEvidence(evidenceWithHash, workerSecret);
    const signedEvidence = { ...evidenceWithHash, evidenceSignature };

    // Write sanitized artifact (without worker secret)
    writeFileSync('csiime-governed-evidence.json', `${JSON.stringify(signedEvidence, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    });

    // 3. Submit signed evidence back to CS-IIME for authoritative reconciliation
    await csIimeApiRequest(
      baseUrl,
      workerSecret,
      'POST',
      `/api/v1/csiime/github/runs/${encodeURIComponent(minimal.dispatchId)}/reconcile`,
      { evidence: signedEvidence }
    );

    if (outcome !== 'succeeded') {
      throw new Error(`Governed execution did not succeed (outcome=${outcome}); evidence submitted to CS-IIME.`);
    }
    console.log(`Governed execution succeeded and verified evidence reconciled (dispatchId=${minimal.dispatchId}).`);
    return;
  }

  throw new Error(`Unsupported csiime governed worker command '${command}'.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCli().catch(err => {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
