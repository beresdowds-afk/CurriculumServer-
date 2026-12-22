#!/usr/bin/env node
/**
 * CS-IIME Governed Execution Worker CLI (Path B — GitHub Actions Worker).
 *
 * Security invariants (Priorities 2, 3, 4, 5 & Residual-Gap Remediation):
 *  - Accepts ONLY minimal execution references (dispatch_id, execution_id,
 *    contract_id, target_environment); retrieves the canonical immutable contract
 *    and plan directly from the CS-IIME control-plane API.
 *  - Recomputes and verifies SHA-256 contractHash, scope, expiry, environment,
 *    repository, workflow, project, region, and protected branch before execution.
 *  - Atomically claims one-time execution ownership via POST /github/runs/:id/claim.
 *  - Executes ONLY declared Path B operations via typed, least-privilege, idempotent
 *    adapters against the authorized GCP project/region using `execFileSync` (shell=false,
 *    zero generic shell execution) authenticated via keyless WIF.
 *  - Detects pre-existing resources and distinguishes compliant, non-compliant, and
 *    conflicting states without destructive replacement unless explicitly authorized.
 *  - Independently queries live provider state after mutation to build verifiedResources.
 *  - NEVER fabricates success, NEVER hardcodes `piamVerified: true`, and NEVER submits
 *    empty verifiedResources as a successful outcome.
 *  - Signs evidence payload with HMAC-SHA256 (`CSIIME_WORKER_AUTH_SECRET`) and reconciles
 *    back into CS-IIME via POST /github/runs/:id/reconcile.
 */

import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SAFE_PROJECT_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SAFE_REGION_RE = /^[a-z]+-[a-z]+\d+$/;
const SAFE_SERVICE_RE = /^[a-z][a-z0-9-]{1,62}$/;
const SAFE_SA_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SAFE_SA_EMAIL_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;
const SAFE_BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;
const SAFE_DB_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/;
const SAFE_TOPIC_OR_SECRET_RE = /^[a-zA-Z][a-zA-Z0-9._-]{0,254}$/;
const SAFE_ROLE_RE = /^(?:roles\/[a-zA-Z0-9._-]+|projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/roles\/[a-zA-Z0-9._-]+)$/;
const SAFE_MEMBER_RE = /^(?:serviceAccount:[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+|principalSet:\/\/iam\.googleapis\.com\/projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/attribute\.repository\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/;
const IMMUTABLE_DIGEST_RE = /^[a-z0-9._/-]+(?::[a-zA-Z0-9._-]+)?@sha256:[0-9a-f]{64}$/;

export const FORBIDDEN_BROAD_IAM_ROLES = Object.freeze([
  'roles/owner',
  'roles/editor',
  'roles/iam.securityAdmin',
  'roles/resourcemanager.organizationAdmin',
  'roles/resourcemanager.projectIamAdmin',
  'roles/billing.admin'
]);

export const SUPPORTED_WORKER_RESOURCE_TYPES = Object.freeze([
  'cloud_run_service',
  'cloud_run_job',
  'gcp_project',
  'service_account',
  'iam_binding',
  'cloud_sql_instance',
  'postgresql_database',
  'postgresql_schema',
  'storage_bucket',
  'artifact_registry_repository',
  'pubsub_topic',
  'secret_metadata',
  'script_target'
]);

export const UNSUPPORTED_WORKER_RESOURCE_TYPES = Object.freeze([
  'dns_record',
  'github_workflow_run'
]);

/**
 * Explicit allowlist of approved repository scripts that may be executed by the
 * `script_target` or `postgresql_schema` adapters after SHA-256 verification.
 * Arbitrary shell commands or paths outside this allowlist are permanently rejected.
 */
export const APPROVED_WORKER_SCRIPTS = Object.freeze({
  'scripts/run-migrations.sh': {
    interpreter: 'bash',
    allowedArgs: Object.freeze(['--dry-run'])
  },
  'scripts/verify-csiime-governed-readiness.sh': {
    interpreter: 'bash',
    allowedArgs: Object.freeze(['--mode=local-dev', '--mode=production', '--json', '--offline'])
  },
  'scripts/textbook-db/textbook-db-verify.sh': {
    interpreter: 'bash',
    allowedArgs: Object.freeze([])
  }
});

const ALLOWED_STEP_OPERATIONS = new Set([
  'discover',
  'create',
  'update',
  'configure',
  'migrate',
  'deploy',
  'verify',
  'decommission'
]);

/**
 * Maps each Path B contract operationType to the exact set of resource types it
 * is allowed to touch. Prevents a contract authorized for one scope from
 * creating or mutating unrelated GCP infrastructure.
 */
const OPERATION_TYPE_ALLOWED_RESOURCES = Object.freeze({
  new_gcp_project_creation: new Set([
    'gcp_project',
    'service_account',
    'iam_binding',
    'artifact_registry_repository',
    'storage_bucket',
    'pubsub_topic',
    'secret_metadata'
  ]),
  cloud_billing_association: new Set(['gcp_project']),
  dedicated_school_cloud_run_service: new Set([
    'cloud_run_service',
    'cloud_run_job',
    'service_account',
    'artifact_registry_repository'
  ]),
  dedicated_school_cloud_sql_instance: new Set([
    'cloud_sql_instance',
    'postgresql_database',
    'postgresql_schema',
    'secret_metadata'
  ]),
  dedicated_school_infrastructure_bootstrap: new Set([
    'gcp_project',
    'service_account',
    'iam_binding',
    'cloud_sql_instance',
    'postgresql_database',
    'postgresql_schema',
    'storage_bucket',
    'cloud_run_service',
    'cloud_run_job',
    'artifact_registry_repository',
    'pubsub_topic',
    'secret_metadata',
    'script_target'
  ]),
  shared_flow_material_capacity_expansion: new Set([
    'cloud_run_service',
    'cloud_run_job',
    'cloud_sql_instance',
    'storage_bucket'
  ]),
  central_curriculum_server_expansion: new Set([
    'cloud_run_service',
    'cloud_run_job',
    'cloud_sql_instance'
  ]),
  privileged_iam_or_wif_modification: new Set(['service_account', 'iam_binding']),
  privileged_infrastructure_script_apply: new Set(['script_target', 'postgresql_schema']),
  privileged_payment_provider_onboarding: new Set([
    'cloud_run_job',
    'secret_metadata',
    'pubsub_topic',
    'service_account'
  ]),
  cross_project_tenant_migration: new Set([
    'cloud_sql_instance',
    'postgresql_database',
    'postgresql_schema',
    'storage_bucket',
    'cloud_run_service',
    'script_target'
  ]),
  destructive_resource_decommission: new Set([
    'cloud_run_service',
    'cloud_run_job',
    'service_account',
    'iam_binding',
    'cloud_sql_instance',
    'postgresql_database',
    'storage_bucket',
    'artifact_registry_repository',
    'pubsub_topic',
    'secret_metadata'
  ])
});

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
      'User-Agent': 'csiime-github-governed-worker/2.1'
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

export function resolveExecutionPlatform(env = process.env) {
  const explicit = String(env.EXECUTION_PLATFORM || '').trim().toLowerCase();
  if (explicit === 'github_actions' || explicit === 'github-actions' || explicit === 'github') {
    throw new Error(
      'GITHUB_ACTIONS_EXECUTION_RETIRED: Legacy GitHub Actions execution is permanently retired. Google Cloud Build (cloud_build) is the sole authoritative execution platform.'
    );
  }
  if (explicit === 'cloud_build' || explicit === 'cloud-build' || explicit === 'google_cloud_build') {
    return 'cloud_build';
  }
  if (env.GITHUB_ACTIONS === 'true' || (env.GITHUB_RUN_ID && !env.CLOUD_BUILD_ID && !env.BUILD_ID)) {
    throw new Error(
      'GITHUB_ACTIONS_EXECUTION_RETIRED: GitHub Actions runtime detected without Google Cloud Build authority. Legacy GitHub Actions execution is permanently retired.'
    );
  }
  if (explicit) {
    throw new Error(`UNSUPPORTED_EXECUTION_PLATFORM: Unsupported EXECUTION_PLATFORM '${explicit}'. Only 'cloud_build' is permitted.`);
  }
  return 'cloud_build';
}

function writeOutput(values) {
  const content = Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  if (process.env.CLOUD_BUILD_OUTPUT_FILE) {
    appendFileSync(process.env.CLOUD_BUILD_OUTPUT_FILE, content, 'utf8');
  }
}

export function validateMinimalInputs(env) {
  const platform = resolveExecutionPlatform(env);
  const dispatchId = String(env.DISPATCH_ID || '').trim();
  const executionId = String(env.EXECUTION_ID || '').trim();
  const contractId = String(env.CONTRACT_ID || '').trim();
  const targetEnvironment = String(env.TARGET_ENVIRONMENT || '').trim();

  if (!UUID_RE.test(dispatchId)) throw new Error('dispatch_id must be a valid UUID.');
  if (!UUID_RE.test(executionId)) throw new Error('execution_id must be a valid UUID.');
  if (!contractId || contractId.length > 128) throw new Error('contract_id is required.');
  if (targetEnvironment !== 'staging' && targetEnvironment !== 'production') {
    throw new Error('target_environment must be staging or production.');
  }

  const prNumber = String(env.CLOUD_BUILD_PR_NUMBER || env._PR_NUMBER || '').trim();
  if (prNumber) {
    throw new Error('PR_PRIVILEGED_EXECUTION_FORBIDDEN: Pull-request builds cannot run the CS-IIME governed worker.');
  }
  const rawBranch = String(env.CLOUD_BUILD_BRANCH || env.BRANCH_NAME || '').trim();
  if (rawBranch !== 'main' && rawBranch !== 'refs/heads/main') {
    throw new Error(`Governed worker must only run from protected main branch (got '${rawBranch || '<unset>'}').`);
  }
  const refProtected = String(env.CLOUD_BUILD_REF_PROTECTED || 'true').trim();
  if (refProtected !== 'true') {
    throw new Error('Governed worker requires protected main branch enforcement.');
  }
  const executionTier = String(env.CLOUD_BUILD_EXECUTION_TIER || 'privileged_infrastructure').trim();
  const defaultConfigFile =
    executionTier === 'destructive_infrastructure'
      ? 'deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml'
      : 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml';
  const workflowFile = String(env.CSIIME_WORKFLOW_FILE || defaultConfigFile).trim();
  if (workflowFile.startsWith('.github/workflows/') || workflowFile.includes('/.github/workflows/')) {
    throw new Error(
      `GITHUB_ACTIONS_EXECUTION_RETIRED: Legacy workflow '${workflowFile}' is permanently retired; only deploy/cloud-build/*.cloudbuild.yaml configs are authorized.`
    );
  }
  return {
    platform,
    dispatchId,
    executionId,
    contractId,
    targetEnvironment,
    executionTier,
    workflowFile,
    ref: 'refs/heads/main',
    githubEnvironment: `csiime-privileged-${targetEnvironment}`
  };
}

export function validateAuthoritativeContract(contract, expectedEnvironment, nowMs = Date.now()) {
  if (!contract || typeof contract !== 'object') {
    throw new Error('Authoritative contract payload missing.');
  }
  if (contract.immutable !== true) {
    throw new Error(`Contract '${contract.contractId}' is not marked immutable.`);
  }
  if (
    contract.executionClassification !== 'CLOUD_BUILD_GOVERNED_EXECUTION' &&
    contract.executionClassification !== 'GITHUB_GOVERNED_EXECUTION'
  ) {
    throw new Error(`Contract '${contract.contractId}' is not a Path B Cloud Build governed contract.`);
  }
  const recomputed = computeContractHash(contract);
  if (!SHA256_RE.test(contract.contractHash || '') || recomputed !== contract.contractHash) {
    throw new Error('Contract SHA-256 integrity verification failed.');
  }
  if (!Number.isFinite(Date.parse(contract.executionDeadline)) || Date.parse(contract.executionDeadline) <= nowMs) {
    throw new Error('Execution contract deadline has expired.');
  }
  if (!SAFE_PROJECT_RE.test(contract.targetProjectId || '')) {
    throw new Error(`Invalid targetProjectId '${contract.targetProjectId}'.`);
  }
  if (!SAFE_REGION_RE.test(contract.region || '')) {
    throw new Error(`Invalid region '${contract.region}'.`);
  }
  if (expectedEnvironment) {
    const expectedEnvName = `csiime-privileged-${expectedEnvironment}`;
    if (contract.approvalPolicy?.requiredGitHubEnvironment && contract.approvalPolicy.requiredGitHubEnvironment !== expectedEnvName) {
      throw new Error(`Contract requires '${contract.approvalPolicy.requiredGitHubEnvironment}', not '${expectedEnvName}'.`);
    }
  }
  for (const [svc, digest] of Object.entries(contract.containerImageDigests || {})) {
    if (!IMMUTABLE_DIGEST_RE.test(String(digest)) || String(digest).endsWith(':latest')) {
      throw new Error(`Non-immutable container image digest declared for '${svc}'.`);
    }
  }
  for (const [scriptId, sum] of Object.entries(contract.scriptChecksums || {})) {
    if (!SHA256_RE.test(String(sum || '').toLowerCase())) {
      throw new Error(`Invalid SHA-256 script checksum declared for '${scriptId}'.`);
    }
  }
  return contract;
}

function defaultExecRunner(binary, args, options = {}) {
  return execFileSync(binary, args, {
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: options.cwd,
    env: options.env
  });
}

function isNotFoundError(err) {
  const msg = String(err?.stderr || err?.message || err || '').toLowerCase();
  return (
    msg.includes('not_found') ||
    msg.includes('not found') ||
    msg.includes('does not exist') ||
    msg.includes('404') ||
    msg.includes('could not find')
  );
}

function isPermissionDeniedError(err) {
  const msg = String(err?.stderr || err?.message || err || '').toLowerCase();
  return (
    msg.includes('permission_denied') ||
    msg.includes('permission denied') ||
    msg.includes('403') ||
    msg.includes('does not have permission') ||
    msg.includes('forbidden')
  );
}

function runGcloudJson(execRunner, args) {
  const out = execRunner('gcloud', [...args, '--format=json']);
  try {
    return JSON.parse(String(out || '{}'));
  } catch {
    throw new Error(`Provider returned non-JSON output for gcloud ${args.slice(0, 3).join(' ')}.`);
  }
}

function tryDescribeGcloud(execRunner, args) {
  try {
    return { exists: true, data: runGcloudJson(execRunner, args) };
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      throw new Error(`INSUFFICIENT_PERMISSIONS: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (isNotFoundError(err)) {
      return { exists: false, data: null };
    }
    throw err;
  }
}

function assertStepScopeAndGuards(contract, step, nowMs) {
  // Re-validate contract integrity & deadline before every step
  validateAuthoritativeContract(contract, null, nowMs);

  if (!step || typeof step !== 'object') {
    throw new Error('Execution step payload missing.');
  }
  const resourceType = String(step.resourceType || '').trim();
  const operation = String(step.operation || '').trim();
  const resourceIdentifier = String(step.resourceIdentifier || '').trim();

  if (!resourceIdentifier) {
    throw new Error(`Step '${step.stepKey || 'unknown'}' missing resourceIdentifier.`);
  }
  if (!ALLOWED_STEP_OPERATIONS.has(operation)) {
    throw new Error(`UNSUPPORTED_OPERATION: Operation '${operation}' is not supported by the governed worker.`);
  }
  if (!SUPPORTED_WORKER_RESOURCE_TYPES.includes(resourceType)) {
    throw new Error(
      `UNSUPPORTED_RESOURCE_TYPE: Resource type '${resourceType}' is not supported by the governed worker; failing closed.`
    );
  }

  // Enforce contract.operationType -> resourceType scope allowlist
  const allowedForOp = OPERATION_TYPE_ALLOWED_RESOURCES[contract.operationType];
  if (!allowedForOp) {
    throw new Error(`UNSUPPORTED_OPERATION_TYPE: Contract operationType '${contract.operationType}' is not recognized.`);
  }
  if (!allowedForOp.has(resourceType)) {
    throw new Error(
      `SCOPE_MISMATCH: Resource type '${resourceType}' is outside the authorized scope for contract operationType '${contract.operationType}'.`
    );
  }

  const cfg = step.expectedConfiguration && typeof step.expectedConfiguration === 'object'
    ? step.expectedConfiguration
    : {};

  // Reject wrong projectId or region in step or expectedConfiguration
  const stepProject = String(step.projectId || cfg.projectId || '').trim();
  if (stepProject && stepProject !== contract.targetProjectId) {
    throw new Error(
      `PROJECT_SCOPE_MISMATCH: Step targets project '${stepProject}', but contract authorizes '${contract.targetProjectId}'.`
    );
  }
  const stepRegion = String(step.region || cfg.region || cfg.location || '').trim();
  if (stepRegion && stepRegion !== contract.region) {
    throw new Error(
      `REGION_SCOPE_MISMATCH: Step targets region '${stepRegion}', but contract authorizes '${contract.region}'.`
    );
  }

  // Enforce non-destructive protection unless explicitly authorized
  if (step.destructive === true || operation === 'decommission') {
    if (
      contract.operationType !== 'destructive_resource_decommission' ||
      contract.approvalPolicy?.requiresSeparateDestructiveToken !== true
    ) {
      throw new Error(
        `UNAUTHORIZED_DESTRUCTIVE_OPERATION: Destructive operation '${operation}' on '${resourceIdentifier}' is not authorized by contract '${contract.contractId}'.`
      );
    }
  }

  // Reject generic shell execution keys in expectedConfiguration
  for (const forbiddenKey of ['command', 'shellCommand', 'bash', 'exec', 'rawSql']) {
    if (cfg[forbiddenKey] !== undefined) {
      throw new Error(
        `GENERIC_SHELL_EXECUTION_FORBIDDEN: Step configuration field '${forbiddenKey}' is strictly forbidden.`
      );
    }
  }
}

function buildEvidenceRecord({
  resourceType,
  resourceIdentifier,
  providerResourceId,
  projectId,
  region,
  operation,
  providerOperationId,
  verificationMethod,
  observedAt,
  verified,
  complianceStatus,
  beforeState,
  afterState,
  configFingerprintSource
}) {
  return {
    resourceType,
    resourceIdentifier,
    providerResourceId,
    projectId,
    region,
    operation,
    providerOperationId,
    verificationMethod,
    observedAt,
    verified: Boolean(verified),
    complianceStatus,
    beforeState: beforeState ?? null,
    afterState: afterState ?? null,
    observedConfigHash: sha256Hex(configFingerprintSource)
  };
}

function normalizeServiceAccountEmail(identifier, projectId) {
  const trimmed = String(identifier || '').trim();
  if (SAFE_SA_EMAIL_RE.test(trimmed)) {
    const expectedSuffix = `@${projectId}.iam.gserviceaccount.com`;
    if (!trimmed.endsWith(expectedSuffix)) {
      throw new Error(
        `PROJECT_SCOPE_MISMATCH: Service account '${trimmed}' does not belong to authorized project '${projectId}'.`
      );
    }
    return {
      email: trimmed,
      accountId: trimmed.slice(0, trimmed.indexOf('@'))
    };
  }
  if (SAFE_SA_ID_RE.test(trimmed)) {
    return {
      email: `${trimmed}@${projectId}.iam.gserviceaccount.com`,
      accountId: trimmed
    };
  }
  throw new Error(`Unsafe service account identifier '${identifier}'.`);
}

function resolveApprovedScript(scriptRef, repoRoot, contract) {
  const normalized = String(scriptRef || '').trim().replace(/^\.\//, '');
  const allowEntry = APPROVED_WORKER_SCRIPTS[normalized];
  if (!allowEntry) {
    throw new Error(
      `UNAPPROVED_SCRIPT_TARGET: Script '${scriptRef}' is not in the CS-IIME approved script allowlist.`
    );
  }
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedFile = path.resolve(resolvedRoot, normalized);
  if (!resolvedFile.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: Script '${scriptRef}' escapes repository root.`);
  }
  if (!existsSync(resolvedFile)) {
    throw new Error(`SCRIPT_NOT_FOUND: Approved script '${normalized}' does not exist on disk.`);
  }
  const expectedChecksum = String(contract.scriptChecksums?.[normalized] || '').trim().toLowerCase();
  if (!SHA256_RE.test(expectedChecksum)) {
    throw new Error(
      `SCRIPT_CHECKSUM_MISSING: Contract '${contract.contractId}' does not declare an approved SHA-256 checksum for '${normalized}'.`
    );
  }
  const content = readFileSync(resolvedFile, 'utf8');
  const actualChecksum = createHash('sha256').update(content, 'utf8').digest('hex');
  if (actualChecksum !== expectedChecksum) {
    throw new Error(
      `SCRIPT_CHECKSUM_MISMATCH: '${normalized}' on disk (${actualChecksum}) does not match contract checksum (${expectedChecksum}).`
    );
  }
  return { normalized, resolvedFile, actualChecksum, allowEntry };
}

/**
 * Executes a single declared Path B infrastructure step through its typed,
 * idempotent, least-privilege adapter and independently verifies live provider
 * state afterwards. Returns authentic provider-observed evidence (never fabricated).
 */
export function executeAndVerifyContractStep(contract, step, options = {}) {
  const execRunner = options.execRunner || defaultExecRunner;
  const repoRoot = options.repoRoot || process.cwd();
  const nowMs = options.nowMs ?? Date.now();
  const observedAt = new Date(nowMs).toISOString();

  assertStepScopeAndGuards(contract, step, nowMs);

  const projectId = contract.targetProjectId;
  const region = contract.region;
  const operation = String(step.operation).trim();
  const cfg = step.expectedConfiguration && typeof step.expectedConfiguration === 'object'
    ? step.expectedConfiguration
    : {};

  // ---------------------------------------------------------------------------
  // 1. Cloud Run Service
  // ---------------------------------------------------------------------------
  if (step.resourceType === 'cloud_run_service') {
    const serviceName = String(step.resourceIdentifier).trim();
    if (!SAFE_SERVICE_RE.test(serviceName)) {
      throw new Error(`Unsafe Cloud Run service name '${serviceName}'.`);
    }
    if (
      (serviceName === 'curriculum-server' || serviceName.startsWith('curriculum-server-')) &&
      (contract.tenantId || contract.schoolId || contract.targetApplication !== 'curriculum_server')
    ) {
      throw new Error('CURRICULUM_SERVER_ISOLATION_VIOLATION: Curriculum Server cannot be mutated by a school/tenant or non-control-plane contract.');
    }

    const beforeDesc = tryDescribeGcloud(execRunner, [
      'run', 'services', 'describe', serviceName, `--project=${projectId}`, `--region=${region}`
    ]);
    const beforeState = beforeDesc.data;

    if (operation === 'decommission') {
      if (beforeDesc.exists) {
        execRunner('gcloud', [
          'run', 'services', 'delete', serviceName, `--project=${projectId}`, `--region=${region}`, '--quiet'
        ]);
      }
      const afterCheck = tryDescribeGcloud(execRunner, [
        'run', 'services', 'describe', serviceName, `--project=${projectId}`, `--region=${region}`
      ]);
      const verified = !afterCheck.exists;
      return buildEvidenceRecord({
        resourceType: 'cloud_run_service',
        resourceIdentifier: serviceName,
        providerResourceId: `projects/${projectId}/locations/${region}/services/${serviceName}`,
        projectId,
        region,
        operation,
        providerOperationId: `decommission:${serviceName}`,
        verificationMethod: 'gcloud_run_services_describe_live_readback',
        observedAt,
        verified,
        complianceStatus: verified ? 'decommissioned' : 'non_compliant',
        beforeState: beforeState ? { latestReadyRevisionName: beforeState?.status?.latestReadyRevisionName ?? null } : null,
        afterState: { exists: afterCheck.exists },
        configFingerprintSource: { serviceName, exists: afterCheck.exists, operation }
      });
    }

    const imageDigest =
      String(contract.containerImageDigests?.[serviceName] || cfg.image || Object.values(contract.containerImageDigests || {})[0] || '').trim();
    if (!IMMUTABLE_DIGEST_RE.test(imageDigest)) {
      throw new Error(`Cloud Run step '${serviceName}' requires an immutable @sha256 image digest.`);
    }

    const currentImage = beforeState?.spec?.template?.spec?.containers?.[0]?.image || '';
    const currentReady = (beforeState?.status?.conditions || []).find(c => c.type === 'Ready')?.status === 'True';
    const maxInstances = cfg.maxInstances !== undefined ? Math.max(1, Math.floor(Number(cfg.maxInstances))) : null;
    const currentMax = Number(beforeState?.spec?.template?.metadata?.annotations?.['autoscaling.knative.dev/maxScale'] || 0);
    const alreadyCompliant =
      beforeDesc.exists &&
      currentImage === imageDigest &&
      currentReady &&
      (maxInstances === null || currentMax === maxInstances);

    if (operation !== 'verify' && operation !== 'discover' && !alreadyCompliant) {
      const deployArgs = [
        'run', 'deploy', serviceName,
        `--project=${projectId}`,
        `--region=${region}`,
        `--image=${imageDigest}`,
        '--quiet'
      ];
      if (maxInstances !== null) {
        deployArgs.push(`--max-instances=${maxInstances}`);
      }
      if (cfg.serviceAccount && SAFE_SA_EMAIL_RE.test(String(cfg.serviceAccount))) {
        deployArgs.push(`--service-account=${String(cfg.serviceAccount)}`);
      }
      execRunner('gcloud', deployArgs);
    }

    const afterState = runGcloudJson(execRunner, [
      'run', 'services', 'describe', serviceName, `--project=${projectId}`, `--region=${region}`
    ]);
    const deployedImage = afterState?.spec?.template?.spec?.containers?.[0]?.image || '';
    const readyCond = (afterState?.status?.conditions || []).find(c => c.type === 'Ready');
    const observedMax = Number(afterState?.spec?.template?.metadata?.annotations?.['autoscaling.knative.dev/maxScale'] || 0);
    const maxMatches = maxInstances === null || observedMax === maxInstances;
    const verified = deployedImage === imageDigest && readyCond?.status === 'True' && maxMatches;

    return buildEvidenceRecord({
      resourceType: 'cloud_run_service',
      resourceIdentifier: serviceName,
      providerResourceId: `projects/${projectId}/locations/${region}/services/${serviceName}`,
      projectId,
      region,
      operation,
      providerOperationId: afterState?.status?.latestReadyRevisionName || `rev:${serviceName}`,
      verificationMethod: 'gcloud_run_services_describe_live_readback',
      observedAt,
      verified,
      complianceStatus: verified ? (alreadyCompliant ? 'compliant_unchanged' : 'compliant') : 'non_compliant',
      beforeState: beforeState
        ? { latestReadyRevisionName: beforeState?.status?.latestReadyRevisionName ?? null, image: currentImage }
        : null,
      afterState: {
        url: afterState?.status?.url ?? null,
        latestReadyRevisionName: afterState?.status?.latestReadyRevisionName ?? null,
        deployedImage,
        readyStatus: readyCond?.status ?? 'Unknown',
        maxInstances: observedMax || null
      },
      configFingerprintSource: {
        serviceName,
        deployedImage,
        latestReadyRevisionName: afterState?.status?.latestReadyRevisionName ?? null,
        maxInstances: observedMax || null
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 2. Cloud Run Job
  // ---------------------------------------------------------------------------
  if (step.resourceType === 'cloud_run_job') {
    const jobName = String(step.resourceIdentifier).trim();
    if (!SAFE_SERVICE_RE.test(jobName)) {
      throw new Error(`Unsafe Cloud Run job name '${jobName}'.`);
    }
    const imageDigest =
      String(contract.containerImageDigests?.[jobName] || cfg.image || Object.values(contract.containerImageDigests || {})[0] || '').trim();
    if (operation !== 'decommission' && !IMMUTABLE_DIGEST_RE.test(imageDigest)) {
      throw new Error(`Cloud Run job '${jobName}' requires an immutable @sha256 image digest.`);
    }

    const beforeDesc = tryDescribeGcloud(execRunner, [
      'run', 'jobs', 'describe', jobName, `--project=${projectId}`, `--region=${region}`
    ]);
    const beforeImage = beforeDesc.data?.spec?.template?.spec?.template?.spec?.containers?.[0]?.image
      || beforeDesc.data?.template?.template?.containers?.[0]?.image
      || '';
    const alreadyCompliant = beforeDesc.exists && beforeImage === imageDigest;

    if (operation === 'decommission') {
      if (beforeDesc.exists) {
        execRunner('gcloud', ['run', 'jobs', 'delete', jobName, `--project=${projectId}`, `--region=${region}`, '--quiet']);
      }
      const afterCheck = tryDescribeGcloud(execRunner, [
        'run', 'jobs', 'describe', jobName, `--project=${projectId}`, `--region=${region}`
      ]);
      const verified = !afterCheck.exists;
      return buildEvidenceRecord({
        resourceType: 'cloud_run_job',
        resourceIdentifier: jobName,
        providerResourceId: `projects/${projectId}/locations/${region}/jobs/${jobName}`,
        projectId,
        region,
        operation,
        providerOperationId: `job-decommission:${jobName}`,
        verificationMethod: 'gcloud_run_jobs_describe_live_readback',
        observedAt,
        verified,
        complianceStatus: verified ? 'decommissioned' : 'non_compliant',
        beforeState: beforeDesc.exists ? { image: beforeImage } : null,
        afterState: { exists: afterCheck.exists },
        configFingerprintSource: { jobName, exists: afterCheck.exists }
      });
    }

    if (operation !== 'verify' && operation !== 'discover' && !alreadyCompliant) {
      const subCmd = beforeDesc.exists ? 'update' : 'create';
      const args = [
        'run', 'jobs', subCmd, jobName,
        `--project=${projectId}`,
        `--region=${region}`,
        `--image=${imageDigest}`,
        '--quiet'
      ];
      if (cfg.serviceAccount && SAFE_SA_EMAIL_RE.test(String(cfg.serviceAccount))) {
        args.push(`--service-account=${String(cfg.serviceAccount)}`);
      }
      execRunner('gcloud', args);
    }

    const afterState = runGcloudJson(execRunner, [
      'run', 'jobs', 'describe', jobName, `--project=${projectId}`, `--region=${region}`
    ]);
    const observedImage = afterState?.spec?.template?.spec?.template?.spec?.containers?.[0]?.image
      || afterState?.template?.template?.containers?.[0]?.image
      || '';
    const verified = observedImage === imageDigest;

    return buildEvidenceRecord({
      resourceType: 'cloud_run_job',
      resourceIdentifier: jobName,
      providerResourceId: `projects/${projectId}/locations/${region}/jobs/${jobName}`,
      projectId,
      region,
      operation,
      providerOperationId: afterState?.metadata?.generation ? `job-gen:${afterState.metadata.generation}` : `job:${jobName}`,
      verificationMethod: 'gcloud_run_jobs_describe_live_readback',
      observedAt,
      verified,
      complianceStatus: verified ? (alreadyCompliant ? 'compliant_unchanged' : 'compliant') : 'non_compliant',
      beforeState: beforeDesc.exists ? { image: beforeImage } : null,
      afterState: { image: observedImage, uid: afterState?.metadata?.uid ?? null },
      configFingerprintSource: { jobName, observedImage, uid: afterState?.metadata?.uid ?? null }
    });
  }

  // ---------------------------------------------------------------------------
  // 3. GCP Project (Create / Billing Association / Verify)
  // ---------------------------------------------------------------------------
  if (step.resourceType === 'gcp_project') {
    const targetProject = String(step.resourceIdentifier).trim();
    if (targetProject !== projectId) {
      throw new Error(`PROJECT_SCOPE_MISMATCH: gcp_project identifier '${targetProject}' does not match contract targetProjectId '${projectId}'.`);
    }
    const beforeDesc = tryDescribeGcloud(execRunner, ['projects', 'describe', projectId]);
    const existing = beforeDesc.data;
    if (existing && existing.lifecycleState && existing.lifecycleState !== 'ACTIVE') {
      throw new Error(`CONFLICTING_RESOURCE_STATE: GCP project '${projectId}' is in state '${existing.lifecycleState}'.`);
    }

    if (contract.operationType === 'new_gcp_project_creation' && operation !== 'verify' && operation !== 'discover') {
      if (!existing) {
        const createArgs = ['projects', 'create', projectId, '--quiet'];
        if (cfg.folderId && /^\d+$/.test(String(cfg.folderId))) {
          createArgs.push(`--folder=${String(cfg.folderId)}`);
        } else if (cfg.organizationId && /^\d+$/.test(String(cfg.organizationId))) {
          createArgs.push(`--organization=${String(cfg.organizationId)}`);
        }
        execRunner('gcloud', createArgs);
      }
    } else if (contract.operationType === 'cloud_billing_association' && operation !== 'verify' && operation !== 'discover') {
      const billingAccount = String(cfg.billingAccountId || '').trim();
      if (!/^[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6}$/.test(billingAccount)) {
        throw new Error(`Invalid GCP billingAccountId '${billingAccount}' for cloud_billing_association.`);
      }
      execRunner('gcloud', ['billing', 'projects', 'link', projectId, `--billing-account=${billingAccount}`, '--quiet']);
    }

    const observed = runGcloudJson(execRunner, ['projects', 'describe', projectId]);
    let billingInfo = null;
    if (contract.operationType === 'cloud_billing_association') {
      billingInfo = runGcloudJson(execRunner, ['billing', 'projects', 'describe', projectId]);
    }
    const billingOk =
      contract.operationType !== 'cloud_billing_association' ||
      (billingInfo?.billingEnabled === true && String(billingInfo?.billingAccountName || '').endsWith(String(cfg.billingAccountId || '')));
    const verified = observed?.projectId === projectId && observed?.lifecycleState === 'ACTIVE' && billingOk;

    return buildEvidenceRecord({
      resourceType: 'gcp_project',
      resourceIdentifier: projectId,
      providerResourceId: `projects/${observed?.projectNumber || projectId}`,
      projectId,
      region,
      operation,
      providerOperationId: `${contract.operationType}:${projectId}`,
      verificationMethod: 'gcloud_projects_describe_live_readback',
      observedAt,
      verified,
      complianceStatus: verified ? (existing ? 'compliant_unchanged' : 'compliant') : 'non_compliant',
      beforeState: existing ? { lifecycleState: existing.lifecycleState, projectNumber: existing.projectNumber ?? null } : null,
      afterState: {
        projectNumber: observed?.projectNumber ?? null,
        lifecycleState: observed?.lifecycleState ?? null,
        billingEnabled: billingInfo?.billingEnabled ?? null
      },
      configFingerprintSource: {
        projectId,
        projectNumber: observed?.projectNumber ?? null,
        lifecycleState: observed?.lifecycleState ?? null,
        billingEnabled: billingInfo?.billingEnabled ?? null
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 4. Service Account (Least-Privilege Identity)
  // ---------------------------------------------------------------------------
  if (step.resourceType === 'service_account') {
    const { email, accountId } = normalizeServiceAccountEmail(step.resourceIdentifier, projectId);
    const displayName = String(cfg.displayName || `CS-IIME ${accountId}`).trim().slice(0, 100);

    const beforeDesc = tryDescribeGcloud(execRunner, [
      'iam', 'service-accounts', 'describe', email, `--project=${projectId}`
    ]);
    const existing = beforeDesc.data;

    if (operation === 'decommission') {
      if (beforeDesc.exists) {
        execRunner('gcloud', ['iam', 'service-accounts', 'delete', email, `--project=${projectId}`, '--quiet']);
      }
      const afterCheck = tryDescribeGcloud(execRunner, [
        'iam', 'service-accounts', 'describe', email, `--project=${projectId}`
      ]);
      const verified = !afterCheck.exists;
      return buildEvidenceRecord({
        resourceType: 'service_account',
        resourceIdentifier: email,
        providerResourceId: `projects/${projectId}/serviceAccounts/${email}`,
        projectId,
        region,
        operation,
        providerOperationId: `sa-decommission:${accountId}`,
        verificationMethod: 'gcloud_iam_service_accounts_describe_live_readback',
        observedAt,
        verified,
        complianceStatus: verified ? 'decommissioned' : 'non_compliant',
        beforeState: existing ? { uniqueId: existing.uniqueId ?? null, disabled: Boolean(existing.disabled) } : null,
        afterState: { exists: afterCheck.exists },
        configFingerprintSource: { email, exists: afterCheck.exists }
      });
    }

    if (existing && existing.disabled === true) {
      throw new Error(`CONFLICTING_RESOURCE_STATE: Service account '${email}' exists but is disabled.`);
    }

    const alreadyCompliant = beforeDesc.exists && existing?.email === email && !existing?.disabled;
    if (operation !== 'verify' && operation !== 'discover') {
      if (!beforeDesc.exists) {
        execRunner('gcloud', [
          'iam', 'service-accounts', 'create', accountId,
          `--project=${projectId}`,
          `--display-name=${displayName}`,
          '--quiet'
        ]);
      } else if (cfg.displayName && existing?.displayName !== displayName) {
        execRunner('gcloud', [
          'iam', 'service-accounts', 'update', email,
          `--project=${projectId}`,
          `--display-name=${displayName}`,
          '--quiet'
        ]);
      }
    }

    const afterState = runGcloudJson(execRunner, [
      'iam', 'service-accounts', 'describe', email, `--project=${projectId}`
    ]);
    const verified = afterState?.email === email && afterState?.disabled !== true && Boolean(afterState?.uniqueId);

    return buildEvidenceRecord({
      resourceType: 'service_account',
      resourceIdentifier: email,
      providerResourceId: afterState?.name || `projects/${projectId}/serviceAccounts/${email}`,
      projectId,
      region,
      operation,
      providerOperationId: `sa:${afterState?.uniqueId || accountId}`,
      verificationMethod: 'gcloud_iam_service_accounts_describe_live_readback',
      observedAt,
      verified,
      complianceStatus: verified ? (alreadyCompliant ? 'compliant_unchanged' : 'compliant') : 'non_compliant',
      beforeState: existing ? { uniqueId: existing.uniqueId ?? null, displayName: existing.displayName ?? null } : null,
      afterState: {
        email: afterState?.email ?? null,
        uniqueId: afterState?.uniqueId ?? null,
        displayName: afterState?.displayName ?? null,
        disabled: Boolean(afterState?.disabled)
      },
      configFingerprintSource: {
        email: afterState?.email ?? null,
        uniqueId: afterState?.uniqueId ?? null,
        disabled: Boolean(afterState?.disabled)
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 5. IAM Binding (Least-Privilege Enforced, Project or Service-Account Scope)
  // ---------------------------------------------------------------------------
  if (step.resourceType === 'iam_binding') {
    const member = String(cfg.member || '').trim();
    const role = String(cfg.role || '').trim();
    const scope = String(cfg.scope || 'project').trim();

    if (!SAFE_MEMBER_RE.test(member)) {
      throw new Error(`Invalid or unsafe IAM member '${member}'.`);
    }
    if (!SAFE_ROLE_RE.test(role)) {
      throw new Error(`Invalid IAM role format '${role}'.`);
    }
    if (FORBIDDEN_BROAD_IAM_ROLES.some(r => r.toLowerCase() === role.toLowerCase())) {
      throw new Error(`FORBIDDEN_BROAD_IAM_ROLE: Broad role '${role}' violates CS-IIME least-privilege policy.`);
    }

    let getPolicyArgs;
    let mutateBaseArgs;
    let providerResourceId;
    if (scope === 'service_account') {
      const targetSa = normalizeServiceAccountEmail(cfg.targetServiceAccount || '', projectId).email;
      getPolicyArgs = ['iam', 'service-accounts', 'get-iam-policy', targetSa, `--project=${projectId}`];
      mutateBaseArgs = ['iam', 'service-accounts', operation === 'decommission' ? 'remove-iam-policy-binding' : 'add-iam-policy-binding', targetSa, `--project=${projectId}`];
      providerResourceId = `projects/${projectId}/serviceAccounts/${targetSa}#${role}`;
    } else if (scope === 'project') {
      getPolicyArgs = ['projects', 'get-iam-policy', projectId];
      mutateBaseArgs = ['projects', operation === 'decommission' ? 'remove-iam-policy-binding' : 'add-iam-policy-binding', projectId];
      providerResourceId = `projects/${projectId}#${role}`;
    } else {
      throw new Error(`Unsupported IAM binding scope '${scope}'.`);
    }

    const hasBinding = (policy) =>
      Array.isArray(policy?.bindings) &&
      policy.bindings.some(b => b.role === role && Array.isArray(b.members) && b.members.includes(member));

    const beforePolicy = runGcloudJson(execRunner, getPolicyArgs);
    const hadBinding = hasBinding(beforePolicy);

    if (operation === 'decommission') {
      if (hadBinding) {
        execRunner('gcloud', [...mutateBaseArgs, `--member=${member}`, `--role=${role}`, '--quiet']);
      }
      const afterPolicy = runGcloudJson(execRunner, getPolicyArgs);
      const stillPresent = hasBinding(afterPolicy);
      const verified = !stillPresent;
      return buildEvidenceRecord({
        resourceType: 'iam_binding',
        resourceIdentifier: String(step.resourceIdentifier).trim(),
        providerResourceId,
        projectId,
        region,
        operation,
        providerOperationId: `iam-remove:${afterPolicy?.etag || 'policy'}`,
        verificationMethod: 'gcloud_iam_policy_live_readback',
        observedAt,
        verified,
        complianceStatus: verified ? 'decommissioned' : 'non_compliant',
        beforeState: { bindingPresent: hadBinding, etag: beforePolicy?.etag ?? null },
        afterState: { bindingPresent: stillPresent, etag: afterPolicy?.etag ?? null, member, role, scope },
        configFingerprintSource: { providerResourceId, member, role, bindingPresent: stillPresent }
      });
    }

    if (operation !== 'verify' && operation !== 'discover' && !hadBinding) {
      execRunner('gcloud', [...mutateBaseArgs, `--member=${member}`, `--role=${role}`, '--quiet']);
    }

    const afterPolicy = runGcloudJson(execRunner, getPolicyArgs);
    const presentAfter = hasBinding(afterPolicy);

    return buildEvidenceRecord({
      resourceType: 'iam_binding',
      resourceIdentifier: String(step.resourceIdentifier).trim(),
      providerResourceId,
      projectId,
      region,
      operation,
      providerOperationId: `iam-policy:${afterPolicy?.etag || 'verified'}`,
      verificationMethod: 'gcloud_iam_policy_live_readback',
      observedAt,
      verified: presentAfter,
      complianceStatus: presentAfter ? (hadBinding ? 'compliant_unchanged' : 'compliant') : 'non_compliant',
      beforeState: { bindingPresent: hadBinding, etag: beforePolicy?.etag ?? null },
      afterState: { bindingPresent: presentAfter, etag: afterPolicy?.etag ?? null, member, role, scope },
      configFingerprintSource: { providerResourceId, member, role, bindingPresent: presentAfter }
    });
  }

  // ---------------------------------------------------------------------------
  // 6. Cloud SQL Instance
  // ---------------------------------------------------------------------------
  if (step.resourceType === 'cloud_sql_instance') {
    const instanceName = String(step.resourceIdentifier).trim();
    if (!SAFE_SERVICE_RE.test(instanceName)) {
      throw new Error(`Unsafe Cloud SQL instance name '${instanceName}'.`);
    }
    const desiredTier = String(cfg.tier || 'db-custom-2-7680').trim();
    const desiredVersion = String(cfg.databaseVersion || 'POSTGRES_17').trim();
    if (!/^db-[a-z0-9-]+$/.test(desiredTier)) {
      throw new Error(`Unsafe Cloud SQL tier '${desiredTier}'.`);
    }
    if (!/^POSTGRES_\d+$/.test(desiredVersion)) {
      throw new Error(`Unsupported Cloud SQL databaseVersion '${desiredVersion}'.`);
    }

    const beforeDesc = tryDescribeGcloud(execRunner, [
      'sql', 'instances', 'describe', instanceName, `--project=${projectId}`
    ]);
    const existing = beforeDesc.data;

    if (existing) {
      if (existing.region && existing.region !== region) {
        throw new Error(
          `CONFLICTING_RESOURCE_STATE: Cloud SQL instance '${instanceName}' exists in region '${existing.region}', expected '${region}'.`
        );
      }
      if (existing.state && existing.state !== 'RUNNABLE' && existing.state !== 'MAINTENANCE') {
        throw new Error(
          `CONFLICTING_RESOURCE_STATE: Cloud SQL instance '${instanceName}' is in non-runnable state '${existing.state}'.`
        );
      }
      if (existing.databaseVersion && existing.databaseVersion !== desiredVersion && operation !== 'decommission') {
        throw new Error(
          `CONFLICTING_RESOURCE_STATE: Cloud SQL instance '${instanceName}' runs '${existing.databaseVersion}', conflicting with '${desiredVersion}'.`
        );
      }
    }

    if (operation === 'decommission') {
      if (beforeDesc.exists) {
        execRunner('gcloud', ['sql', 'instances', 'delete', instanceName, `--project=${projectId}`, '--quiet']);
      }
      const afterCheck = tryDescribeGcloud(execRunner, [
        'sql', 'instances', 'describe', instanceName, `--project=${projectId}`
      ]);
      const verified = !afterCheck.exists;
      return buildEvidenceRecord({
        resourceType: 'cloud_sql_instance',
        resourceIdentifier: instanceName,
        providerResourceId: `projects/${projectId}/instances/${instanceName}`,
        projectId,
        region,
        operation,
        providerOperationId: `sql-decommission:${instanceName}`,
        verificationMethod: 'gcloud_sql_instances_describe_live_readback',
        observedAt,
        verified,
        complianceStatus: verified ? 'decommissioned' : 'non_compliant',
        beforeState: existing ? { state: existing.state ?? null, tier: existing.settings?.tier ?? null } : null,
        afterState: { exists: afterCheck.exists },
        configFingerprintSource: { instanceName, exists: afterCheck.exists }
      });
    }

    const currentTier = existing?.settings?.tier || '';
    const alreadyCompliant = beforeDesc.exists && existing?.state === 'RUNNABLE' && currentTier === desiredTier;

    if (operation !== 'verify' && operation !== 'discover' && !alreadyCompliant) {
      if (!beforeDesc.exists) {
        execRunner('gcloud', [
          'sql', 'instances', 'create', instanceName,
          `--project=${projectId}`,
          `--region=${region}`,
          `--database-version=${desiredVersion}`,
          `--tier=${desiredTier}`,
          '--storage-auto-increase',
          '--backup',
          '--quiet'
        ]);
      } else {
        execRunner('gcloud', [
          'sql', 'instances', 'patch', instanceName,
          `--project=${projectId}`,
          `--tier=${desiredTier}`,
          '--quiet'
        ]);
      }
    }

    const afterState = runGcloudJson(execRunner, [
      'sql', 'instances', 'describe', instanceName, `--project=${projectId}`
    ]);
    const observedTier = afterState?.settings?.tier || '';
    const verified =
      afterState?.name === instanceName &&
      afterState?.state === 'RUNNABLE' &&
      afterState?.region === region &&
      observedTier === desiredTier;

    return buildEvidenceRecord({
      resourceType: 'cloud_sql_instance',
      resourceIdentifier: instanceName,
      providerResourceId: `projects/${projectId}/instances/${instanceName}`,
      projectId,
      region,
      operation,
      providerOperationId: afterState?.connectionName || `sql:${instanceName}`,
      verificationMethod: 'gcloud_sql_instances_describe_live_readback',
      observedAt,
      verified,
      complianceStatus: verified ? (alreadyCompliant ? 'compliant_unchanged' : 'compliant') : 'non_compliant',
      beforeState: existing ? { state: existing.state ?? null, tier: currentTier } : null,
      afterState: {
        state: afterState?.state ?? null,
        tier: observedTier,
        databaseVersion: afterState?.databaseVersion ?? null,
        region: afterState?.region ?? null,
        connectionName: afterState?.connectionName ?? null
      },
      configFingerprintSource: {
        instanceName,
        state: afterState?.state ?? null,
        tier: observedTier,
        databaseVersion: afterState?.databaseVersion ?? null,
        region: afterState?.region ?? null
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 7. PostgreSQL Database on Cloud SQL
  // ---------------------------------------------------------------------------
  if (step.resourceType === 'postgresql_database') {
    const dbName = String(step.resourceIdentifier).trim();
    const instanceName = String(cfg.instanceName || '').trim();
    if (!SAFE_DB_NAME_RE.test(dbName)) {
      throw new Error(`Unsafe PostgreSQL database name '${dbName}'.`);
    }
    if (!SAFE_SERVICE_RE.test(instanceName)) {
      throw new Error(`PostgreSQL database step '${dbName}' requires a valid expectedConfiguration.instanceName.`);
    }

    const beforeDesc = tryDescribeGcloud(execRunner, [
      'sql', 'databases', 'describe', dbName, `--instance=${instanceName}`, `--project=${projectId}`
    ]);

    if (operation === 'decommission') {
      if (beforeDesc.exists) {
        execRunner('gcloud', [
          'sql', 'databases', 'delete', dbName, `--instance=${instanceName}`, `--project=${projectId}`, '--quiet'
        ]);
      }
      const afterCheck = tryDescribeGcloud(execRunner, [
        'sql', 'databases', 'describe', dbName, `--instance=${instanceName}`, `--project=${projectId}`
      ]);
      const verified = !afterCheck.exists;
      return buildEvidenceRecord({
        resourceType: 'postgresql_database',
        resourceIdentifier: dbName,
        providerResourceId: `projects/${projectId}/instances/${instanceName}/databases/${dbName}`,
        projectId,
        region,
        operation,
        providerOperationId: `sqldb-decommission:${instanceName}/${dbName}`,
        verificationMethod: 'gcloud_sql_databases_describe_live_readback',
        observedAt,
        verified,
        complianceStatus: verified ? 'decommissioned' : 'non_compliant',
        beforeState: beforeDesc.exists ? { name: dbName } : null,
        afterState: { exists: afterCheck.exists },
        configFingerprintSource: { instanceName, dbName, exists: afterCheck.exists }
      });
    }

    const alreadyCompliant = beforeDesc.exists && beforeDesc.data?.name === dbName;
    if (operation !== 'verify' && operation !== 'discover' && !alreadyCompliant) {
      execRunner('gcloud', [
        'sql', 'databases', 'create', dbName, `--instance=${instanceName}`, `--project=${projectId}`, '--quiet'
      ]);
    }

    const afterState = runGcloudJson(execRunner, [
      'sql', 'databases', 'describe', dbName, `--instance=${instanceName}`, `--project=${projectId}`
    ]);
    const verified = afterState?.name === dbName && afterState?.instance === instanceName;

    return buildEvidenceRecord({
      resourceType: 'postgresql_database',
      resourceIdentifier: dbName,
      providerResourceId: `projects/${projectId}/instances/${instanceName}/databases/${dbName}`,
      projectId,
      region,
      operation,
      providerOperationId: `sqldb:${instanceName}/${dbName}`,
      verificationMethod: 'gcloud_sql_databases_describe_live_readback',
      observedAt,
      verified,
      complianceStatus: verified ? (alreadyCompliant ? 'compliant_unchanged' : 'compliant') : 'non_compliant',
      beforeState: beforeDesc.exists ? { name: beforeDesc.data?.name ?? null } : null,
      afterState: {
        name: afterState?.name ?? null,
        instance: afterState?.instance ?? null,
        charset: afterState?.charset ?? null
      },
      configFingerprintSource: { instanceName, dbName: afterState?.name ?? null, charset: afterState?.charset ?? null }
    });
  }

  // ---------------------------------------------------------------------------
  // 8. Cloud Storage Bucket (UBLA + Public Access Prevention Enforced)
  // ---------------------------------------------------------------------------
  if (step.resourceType === 'storage_bucket') {
    const bucketName = String(step.resourceIdentifier).trim().replace(/^gs:\/\//, '');
    if (!SAFE_BUCKET_RE.test(bucketName)) {
      throw new Error(`Unsafe Cloud Storage bucket name '${bucketName}'.`);
    }
    const bucketUri = `gs://${bucketName}`;
    const beforeDesc = tryDescribeGcloud(execRunner, [
      'storage', 'buckets', 'describe', bucketUri, `--project=${projectId}`
    ]);
    const existing = beforeDesc.data;

    if (existing) {
      const existingLoc = String(existing.location || '').toLowerCase();
      if (existingLoc && existingLoc !== region.toLowerCase()) {
        throw new Error(
          `CONFLICTING_RESOURCE_STATE: Storage bucket '${bucketName}' exists in location '${existing.location}', expected '${region}'.`
        );
      }
    }

    if (operation === 'decommission') {
      if (beforeDesc.exists) {
        execRunner('gcloud', ['storage', 'buckets', 'delete', bucketUri, `--project=${projectId}`, '--quiet']);
      }
      const afterCheck = tryDescribeGcloud(execRunner, [
        'storage', 'buckets', 'describe', bucketUri, `--project=${projectId}`
      ]);
      const verified = !afterCheck.exists;
      return buildEvidenceRecord({
        resourceType: 'storage_bucket',
        resourceIdentifier: bucketName,
        providerResourceId: `projects/${projectId}/buckets/${bucketName}`,
        projectId,
        region,
        operation,
        providerOperationId: `gcs-decommission:${bucketName}`,
        verificationMethod: 'gcloud_storage_buckets_describe_live_readback',
        observedAt,
        verified,
        complianceStatus: verified ? 'decommissioned' : 'non_compliant',
        beforeState: existing ? { location: existing.location ?? null } : null,
        afterState: { exists: afterCheck.exists },
        configFingerprintSource: { bucketName, exists: afterCheck.exists }
      });
    }

    const hasSecurityControls = (b) =>
      b?.uniform_bucket_level_access === true &&
      String(b?.public_access_prevention || '').toLowerCase() === 'enforced';

    const alreadyCompliant = beforeDesc.exists && hasSecurityControls(existing);
    if (operation !== 'verify' && operation !== 'discover' && !alreadyCompliant) {
      if (!beforeDesc.exists) {
        execRunner('gcloud', [
          'storage', 'buckets', 'create', bucketUri,
          `--project=${projectId}`,
          `--location=${region}`,
          '--uniform-bucket-level-access',
          '--public-access-prevention',
          '--quiet'
        ]);
      } else {
        execRunner('gcloud', [
          'storage', 'buckets', 'update', bucketUri,
          `--project=${projectId}`,
          '--uniform-bucket-level-access',
          '--public-access-prevention',
          '--quiet'
        ]);
      }
    }

    const afterState = runGcloudJson(execRunner, [
      'storage', 'buckets', 'describe', bucketUri, `--project=${projectId}`
    ]);
    const verified =
      afterState?.name === bucketName &&
      String(afterState?.location || '').toLowerCase() === region.toLowerCase() &&
      hasSecurityControls(afterState);

    return buildEvidenceRecord({
      resourceType: 'storage_bucket',
      resourceIdentifier: bucketName,
      providerResourceId: `projects/${projectId}/buckets/${bucketName}`,
      projectId,
      region,
      operation,
      providerOperationId: `gcs:${bucketName}`,
      verificationMethod: 'gcloud_storage_buckets_describe_live_readback',
      observedAt,
      verified,
      complianceStatus: verified ? (alreadyCompliant ? 'compliant_unchanged' : 'compliant') : 'non_compliant',
      beforeState: existing ? { location: existing.location ?? null, ubla: existing.uniform_bucket_level_access ?? null } : null,
      afterState: {
        name: afterState?.name ?? null,
        location: afterState?.location ?? null,
        uniformBucketLevelAccess: Boolean(afterState?.uniform_bucket_level_access),
        publicAccessPrevention: afterState?.public_access_prevention ?? null
      },
      configFingerprintSource: {
        bucketName,
        location: afterState?.location ?? null,
        ubla: Boolean(afterState?.uniform_bucket_level_access),
        pap: afterState?.public_access_prevention ?? null
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 9. Artifact Registry Repository
  // ---------------------------------------------------------------------------
  if (step.resourceType === 'artifact_registry_repository') {
    const repoName = String(step.resourceIdentifier).trim();
    if (!SAFE_SERVICE_RE.test(repoName)) {
      throw new Error(`Unsafe Artifact Registry repository name '${repoName}'.`);
    }
    const desiredFormat = String(cfg.format || 'DOCKER').trim().toUpperCase();
    if (!['DOCKER', 'NPM', 'GENERIC'].includes(desiredFormat)) {
      throw new Error(`Unsupported Artifact Registry format '${desiredFormat}'.`);
    }

    const beforeDesc = tryDescribeGcloud(execRunner, [
      'artifacts', 'repositories', 'describe', repoName, `--project=${projectId}`, `--location=${region}`
    ]);
    const existing = beforeDesc.data;

    if (existing && existing.format && String(existing.format).toUpperCase() !== desiredFormat && operation !== 'decommission') {
      throw new Error(
        `CONFLICTING_RESOURCE_STATE: Artifact Registry repository '${repoName}' has format '${existing.format}', conflicting with '${desiredFormat}'.`
      );
    }

    if (operation === 'decommission') {
      if (beforeDesc.exists) {
        execRunner('gcloud', [
          'artifacts', 'repositories', 'delete', repoName, `--project=${projectId}`, `--location=${region}`, '--quiet'
        ]);
      }
      const afterCheck = tryDescribeGcloud(execRunner, [
        'artifacts', 'repositories', 'describe', repoName, `--project=${projectId}`, `--location=${region}`
      ]);
      const verified = !afterCheck.exists;
      return buildEvidenceRecord({
        resourceType: 'artifact_registry_repository',
        resourceIdentifier: repoName,
        providerResourceId: `projects/${projectId}/locations/${region}/repositories/${repoName}`,
        projectId,
        region,
        operation,
        providerOperationId: `ar-decommission:${repoName}`,
        verificationMethod: 'gcloud_artifacts_repositories_describe_live_readback',
        observedAt,
        verified,
        complianceStatus: verified ? 'decommissioned' : 'non_compliant',
        beforeState: existing ? { format: existing.format ?? null } : null,
        afterState: { exists: afterCheck.exists },
        configFingerprintSource: { repoName, exists: afterCheck.exists }
      });
    }

    const alreadyCompliant = beforeDesc.exists && String(existing?.format || '').toUpperCase() === desiredFormat;
    if (operation !== 'verify' && operation !== 'discover' && !alreadyCompliant) {
      execRunner('gcloud', [
        'artifacts', 'repositories', 'create', repoName,
        `--project=${projectId}`,
        `--location=${region}`,
        `--repository-format=${desiredFormat.toLowerCase()}`,
        '--quiet'
      ]);
    }

    const afterState = runGcloudJson(execRunner, [
      'artifacts', 'repositories', 'describe', repoName, `--project=${projectId}`, `--location=${region}`
    ]);
    const expectedFullName = `projects/${projectId}/locations/${region}/repositories/${repoName}`;
    const verified =
      (afterState?.name === expectedFullName || String(afterState?.name || '').endsWith(`/repositories/${repoName}`)) &&
      String(afterState?.format || '').toUpperCase() === desiredFormat;

    return buildEvidenceRecord({
      resourceType: 'artifact_registry_repository',
      resourceIdentifier: repoName,
      providerResourceId: afterState?.name || expectedFullName,
      projectId,
      region,
      operation,
      providerOperationId: `ar:${repoName}`,
      verificationMethod: 'gcloud_artifacts_repositories_describe_live_readback',
      observedAt,
      verified,
      complianceStatus: verified ? (alreadyCompliant ? 'compliant_unchanged' : 'compliant') : 'non_compliant',
      beforeState: existing ? { format: existing.format ?? null } : null,
      afterState: { name: afterState?.name ?? null, format: afterState?.format ?? null },
      configFingerprintSource: { name: afterState?.name ?? null, format: afterState?.format ?? null }
    });
  }

  // ---------------------------------------------------------------------------
  // 10. Pub/Sub Topic
  // ---------------------------------------------------------------------------
  if (step.resourceType === 'pubsub_topic') {
    const topicName = String(step.resourceIdentifier).trim();
    if (!SAFE_TOPIC_OR_SECRET_RE.test(topicName)) {
      throw new Error(`Unsafe Pub/Sub topic name '${topicName}'.`);
    }
    const beforeDesc = tryDescribeGcloud(execRunner, [
      'pubsub', 'topics', 'describe', topicName, `--project=${projectId}`
    ]);

    if (operation === 'decommission') {
      if (beforeDesc.exists) {
        execRunner('gcloud', ['pubsub', 'topics', 'delete', topicName, `--project=${projectId}`, '--quiet']);
      }
      const afterCheck = tryDescribeGcloud(execRunner, [
        'pubsub', 'topics', 'describe', topicName, `--project=${projectId}`
      ]);
      const verified = !afterCheck.exists;
      return buildEvidenceRecord({
        resourceType: 'pubsub_topic',
        resourceIdentifier: topicName,
        providerResourceId: `projects/${projectId}/topics/${topicName}`,
        projectId,
        region,
        operation,
        providerOperationId: `pubsub-decommission:${topicName}`,
        verificationMethod: 'gcloud_pubsub_topics_describe_live_readback',
        observedAt,
        verified,
        complianceStatus: verified ? 'decommissioned' : 'non_compliant',
        beforeState: beforeDesc.exists ? { name: beforeDesc.data?.name ?? null } : null,
        afterState: { exists: afterCheck.exists },
        configFingerprintSource: { topicName, exists: afterCheck.exists }
      });
    }

    const alreadyCompliant = beforeDesc.exists;
    if (operation !== 'verify' && operation !== 'discover' && !alreadyCompliant) {
      execRunner('gcloud', ['pubsub', 'topics', 'create', topicName, `--project=${projectId}`, '--quiet']);
    }

    const afterState = runGcloudJson(execRunner, [
      'pubsub', 'topics', 'describe', topicName, `--project=${projectId}`
    ]);
    const expectedName = `projects/${projectId}/topics/${topicName}`;
    const verified = afterState?.name === expectedName;

    return buildEvidenceRecord({
      resourceType: 'pubsub_topic',
      resourceIdentifier: topicName,
      providerResourceId: afterState?.name || expectedName,
      projectId,
      region,
      operation,
      providerOperationId: `pubsub:${topicName}`,
      verificationMethod: 'gcloud_pubsub_topics_describe_live_readback',
      observedAt,
      verified,
      complianceStatus: verified ? (alreadyCompliant ? 'compliant_unchanged' : 'compliant') : 'non_compliant',
      beforeState: beforeDesc.exists ? { name: beforeDesc.data?.name ?? null } : null,
      afterState: { name: afterState?.name ?? null },
      configFingerprintSource: { name: afterState?.name ?? null }
    });
  }

  // ---------------------------------------------------------------------------
  // 11. Secret Manager Metadata ONLY (NEVER reads or logs secret values!)
  // ---------------------------------------------------------------------------
  if (step.resourceType === 'secret_metadata') {
    const secretName = String(step.resourceIdentifier).trim();
    if (!SAFE_TOPIC_OR_SECRET_RE.test(secretName)) {
      throw new Error(`Unsafe Secret Manager name '${secretName}'.`);
    }
    const beforeDesc = tryDescribeGcloud(execRunner, [
      'secrets', 'describe', secretName, `--project=${projectId}`
    ]);

    if (operation === 'decommission') {
      if (beforeDesc.exists) {
        execRunner('gcloud', ['secrets', 'delete', secretName, `--project=${projectId}`, '--quiet']);
      }
      const afterCheck = tryDescribeGcloud(execRunner, [
        'secrets', 'describe', secretName, `--project=${projectId}`
      ]);
      const verified = !afterCheck.exists;
      return buildEvidenceRecord({
        resourceType: 'secret_metadata',
        resourceIdentifier: secretName,
        providerResourceId: `projects/${projectId}/secrets/${secretName}`,
        projectId,
        region,
        operation,
        providerOperationId: `secret-decommission:${secretName}`,
        verificationMethod: 'gcloud_secrets_describe_metadata_live_readback',
        observedAt,
        verified,
        complianceStatus: verified ? 'decommissioned' : 'non_compliant',
        beforeState: beforeDesc.exists ? { name: beforeDesc.data?.name ?? null } : null,
        afterState: { exists: afterCheck.exists },
        configFingerprintSource: { secretName, exists: afterCheck.exists }
      });
    }

    const alreadyCompliant = beforeDesc.exists;
    if (operation !== 'verify' && operation !== 'discover' && !alreadyCompliant) {
      execRunner('gcloud', [
        'secrets', 'create', secretName,
        `--project=${projectId}`,
        '--replication-policy=automatic',
        '--quiet'
      ]);
    }

    const afterState = runGcloudJson(execRunner, [
      'secrets', 'describe', secretName, `--project=${projectId}`
    ]);
    const verified = String(afterState?.name || '').endsWith(`/secrets/${secretName}`);

    return buildEvidenceRecord({
      resourceType: 'secret_metadata',
      resourceIdentifier: secretName,
      providerResourceId: afterState?.name || `projects/${projectId}/secrets/${secretName}`,
      projectId,
      region,
      operation,
      providerOperationId: `secret-metadata:${secretName}`,
      verificationMethod: 'gcloud_secrets_describe_metadata_live_readback',
      observedAt,
      verified,
      complianceStatus: verified ? (alreadyCompliant ? 'compliant_unchanged' : 'compliant') : 'non_compliant',
      beforeState: beforeDesc.exists ? { name: beforeDesc.data?.name ?? null } : null,
      afterState: { name: afterState?.name ?? null, replication: Boolean(afterState?.replication) },
      configFingerprintSource: { name: afterState?.name ?? null, etag: afterState?.etag ?? null }
    });
  }

  // ---------------------------------------------------------------------------
  // 12. Approved Repository Script Target & PostgreSQL Schema Migration Runner
  // ---------------------------------------------------------------------------
  if (step.resourceType === 'script_target' || step.resourceType === 'postgresql_schema') {
    const scriptRef =
      step.resourceType === 'postgresql_schema'
        ? 'scripts/run-migrations.sh'
        : String(step.resourceIdentifier).trim();
    const { normalized, resolvedFile, actualChecksum, allowEntry } = resolveApprovedScript(
      scriptRef,
      repoRoot,
      contract
    );

    const requestedArgs = Array.isArray(cfg.args) ? cfg.args.map(a => String(a)) : [];
    const effectiveArgs =
      step.resourceType === 'postgresql_schema' && (operation === 'verify' || operation === 'discover')
        ? ['--dry-run']
        : requestedArgs;

    for (const arg of effectiveArgs) {
      if (!allowEntry.allowedArgs.includes(arg)) {
        throw new Error(
          `UNAPPROVED_SCRIPT_ARGUMENT: Argument '${arg}' is not allowlisted for approved script '${normalized}'.`
        );
      }
    }

    const runOutput = String(execRunner(allowEntry.interpreter, [resolvedFile, ...effectiveArgs], { cwd: repoRoot }) || '');

    // Independent post-execution read-back verification for schema migrations
    let readbackOutput = null;
    if (step.resourceType === 'postgresql_schema' && !effectiveArgs.includes('--dry-run')) {
      readbackOutput = String(execRunner(allowEntry.interpreter, [resolvedFile, '--dry-run'], { cwd: repoRoot }) || '');
    }

    // Re-verify file checksum after execution to prove zero tampering during run
    const postChecksum = createHash('sha256').update(readFileSync(resolvedFile, 'utf8'), 'utf8').digest('hex');
    const verified = postChecksum === actualChecksum;

    return buildEvidenceRecord({
      resourceType: step.resourceType,
      resourceIdentifier: String(step.resourceIdentifier).trim(),
      providerResourceId: `repo:${normalized}@sha256:${actualChecksum}`,
      projectId,
      region,
      operation,
      providerOperationId: `script:${normalized}:${actualChecksum.slice(0, 12)}`,
      verificationMethod:
        step.resourceType === 'postgresql_schema'
          ? 'authoritative_migration_runner_checksum_and_status_readback'
          : 'approved_script_sha256_verified_execution',
      observedAt,
      verified,
      complianceStatus: verified ? 'compliant' : 'non_compliant',
      beforeState: { script: normalized, sha256: actualChecksum },
      afterState: {
        script: normalized,
        sha256: postChecksum,
        args: effectiveArgs,
        outputDigest: sha256Hex(runOutput),
        readbackDigest: readbackOutput !== null ? sha256Hex(readbackOutput) : null
      },
      configFingerprintSource: {
        script: normalized,
        sha256: postChecksum,
        args: effectiveArgs,
        outputDigest: sha256Hex(runOutput),
        readbackDigest: readbackOutput !== null ? sha256Hex(readbackOutput) : null
      }
    });
  }

  throw new Error(
    `UNSUPPORTED_RESOURCE_TYPE: Resource type '${step.resourceType}' for operation '${contract.operationType}' is not supported; failing closed.`
  );
}

/**
 * Executes an entire validated execution plan under contract deadline, duplicate/replay
 * step protection, and accurate partial-failure tracking.
 */
export function executeContractPlan(contract, plan, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  validateAuthoritativeContract(contract, options.expectedEnvironment ?? null, nowMs);

  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  /** @type {Array<{ resourceType: string; resourceIdentifier: string; providerResourceId: string; projectId: string; region: string; operation: string; verificationMethod: string; observedAt: string; verified: boolean; complianceStatus: string; afterState?: Record<string, unknown>; observedConfigHash: string }>} */
  const verifiedResources = [];
  const seenStepKeys = new Set();
  const seenResourceMutations = new Set();
  let executionFailed = false;
  let partialFailure = false;

  if (steps.length === 0) {
    return {
      outcome: 'failed',
      verifiedResources,
      error: 'Authoritative execution plan contains zero executable steps.'
    };
  }

  for (const step of steps) {
    const stepKey = String(step?.stepKey || '').trim();
    const resKey = `${step?.resourceType || ''}:${step?.resourceIdentifier || ''}:${step?.operation || ''}`;
    if (!stepKey || seenStepKeys.has(stepKey) || seenResourceMutations.has(resKey)) {
      executionFailed = true;
      if (verifiedResources.some(r => r.verified)) partialFailure = true;
      verifiedResources.push({
        resourceType: step?.resourceType || 'script_target',
        resourceIdentifier: step?.resourceIdentifier || stepKey || 'unknown',
        providerResourceId: `rejected:duplicate:${stepKey || resKey}`,
        projectId: contract.targetProjectId,
        region: contract.region,
        operation: step?.operation || 'verify',
        verificationMethod: 'plan_replay_guard',
        observedAt: new Date(nowMs).toISOString(),
        verified: false,
        complianceStatus: 'rejected',
        afterState: { error: `DUPLICATE_OR_REPLAYED_PLAN_STEP: '${stepKey || resKey}'` },
        observedConfigHash: sha256Hex({ duplicate: true, stepKey, resKey })
      });
      break;
    }
    seenStepKeys.add(stepKey);
    seenResourceMutations.add(resKey);

    try {
      const observed = executeAndVerifyContractStep(contract, step, options);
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
        observedAt: new Date(options.nowMs ?? Date.now()).toISOString(),
        verified: false,
        complianceStatus: 'failed',
        afterState: { error: err instanceof Error ? err.message : String(err) },
        observedConfigHash: sha256Hex({ failed: true, stepKey: step.stepKey })
      });
      break;
    }
  }

  const outcome =
    partialFailure
      ? 'manual_recovery_required'
      : !executionFailed && verifiedResources.length === steps.length && verifiedResources.every(r => r.verified)
        ? 'succeeded'
        : 'failed';

  return { outcome, verifiedResources };
}

async function runCli() {
  const rawPlatform = String(process.env.EXECUTION_PLATFORM || process.env.CSIIME_EXECUTION_PLATFORM || '')
    .trim()
    .toLowerCase();
  if (
    rawPlatform === 'github_actions' ||
    rawPlatform === 'github-actions' ||
    String(process.env.GITHUB_ACTIONS || '').trim().toLowerCase() === 'true'
  ) {
    throw new Error(
      'GITHUB_ACTIONS_EXECUTION_RETIRED: GitHub Actions execution is permanently retired. Google Cloud Build (cloud_build) is the sole authoritative execution platform.'
    );
  }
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

    if (minimal.platform === 'cloud_build') {
      const isDestructive = contract.operationType === 'destructive_resource_decommission';
      if (isDestructive && minimal.executionTier !== 'destructive_infrastructure') {
        throw new Error(
          `DESTRUCTIVE_TIER_REQUIRED: Contract '${contract.contractId}' (${contract.operationType}) must run via the dedicated Tier C destructive Cloud Build pipeline.`
        );
      }
      if (!isDestructive && minimal.executionTier === 'destructive_infrastructure') {
        throw new Error(
          `TIER_MISMATCH: Destructive Cloud Build pipeline cannot execute non-destructive contract '${contract.contractId}' (${contract.operationType}).`
        );
      }
    }

    writeOutput({
      github_environment: minimal.githubEnvironment,
      contract_hash: contract.contractHash,
      operation_type: contract.operationType,
      target_project_id: contract.targetProjectId,
      execution_platform: minimal.platform,
      validated_at: new Date().toISOString()
    });
    console.log(
      `Authoritative contract '${contract.contractId}' verified (platform=${minimal.platform}, hash=${contract.contractHash.slice(0, 12)}..., env=${minimal.githubEnvironment}).`
    );
    return;
  }

  if (command === 'claim-execute-and-reconcile') {
    const projectId = String(process.env.CLOUD_BUILD_PROJECT_ID || 'curious-subject-477114-e4').trim();
    const region = String(process.env.CLOUD_BUILD_REGION || 'europe-west1').trim();
    const runId = String(process.env.CLOUD_BUILD_ID || process.env.BUILD_ID || '').trim();
    const jobId = String(process.env.CLOUD_BUILD_TRIGGER_NAME || 'cloud-build-manual-trigger').trim();
    const repo = String(process.env.CLOUD_BUILD_REPOSITORY || 'beresdowds-afk/CurriculumServer-').trim();
    const commitSha = String(process.env.CLOUD_BUILD_COMMIT_SHA || process.env.COMMIT_SHA || '').trim();
    const actor = String(process.env.CLOUD_BUILD_ACTOR || process.env.CLOUD_BUILD_SERVICE_ACCOUNT || 'cloud-build-worker').trim();
    const activePrincipal = String(process.env.CLOUD_BUILD_SERVICE_ACCOUNT || '').trim();
    const runUrl = `https://console.cloud.google.com/cloud-build/builds;region=${encodeURIComponent(region)}/${encodeURIComponent(runId)}?project=${encodeURIComponent(projectId)}`;

    if (!runId) {
      throw new Error('CLOUD_BUILD_ID (or BUILD_ID) is required to claim execution.');
    }

    // 1. Atomic single-use claim from CS-IIME control plane (canonical Cloud Build endpoint)
    const claimRes = await csIimeApiRequest(
      baseUrl,
      workerSecret,
      'POST',
      `/api/v1/csiime/cloud-build/runs/${encodeURIComponent(minimal.dispatchId)}/claim`,
      {
        executionId: minimal.executionId,
        contractId: minimal.contractId,
        repository: repo,
        workflowFile: minimal.workflowFile,
        executionPlatform: 'cloud_build',
        cloudBuildBuildId: runId,
        cloudBuildLogUrl: runUrl,
        githubRunId: runId,
        githubRunUrl: runUrl,
        githubEnvironment: minimal.githubEnvironment,
        ref: minimal.ref,
        refProtected: true,
        actor
      }
    );

    const contract = validateAuthoritativeContract(claimRes.contract, minimal.targetEnvironment);
    const runRecord = claimRes.runRecord;
    const plan = claimRes.plan;

    // Enforce Tier B vs Tier C destructive token gate before executing any step
    if (contract.operationType === 'destructive_resource_decommission') {
      const destructiveToken = String(process.env.DESTRUCTIVE_CONFIRMATION_TOKEN || '').trim();
      if (minimal.executionTier !== 'destructive_infrastructure' || !destructiveToken || destructiveToken === 'UNSET') {
        throw new Error(
          'DESTRUCTIVE_CONFIRMATION_REQUIRED: Tier C destructive_resource_decommission requires dedicated destructive pipeline and DESTRUCTIVE_CONFIRMATION_TOKEN.'
        );
      }
    }

    // 2. Execute ONLY declared steps from the authoritative plan (or fail closed)
    const { outcome, verifiedResources } = executeContractPlan(contract, plan, {
      expectedEnvironment: minimal.targetEnvironment,
      repoRoot: process.cwd()
    });

    const evidenceBase = {
      dispatchId: minimal.dispatchId,
      contractId: contract.contractId,
      contractHash: contract.contractHash,
      executionPlatform: 'GOOGLE_CLOUD_BUILD',
      cloudBuildBuildId: runId,
      cloudBuildLogUrl: runUrl,
      cloudBuildServiceAccount: activePrincipal || undefined,
      githubRunId: runId,
      githubRunUrl: runUrl,
      githubJobId: jobId || undefined,
      wifPrincipal: activePrincipal || undefined,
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
    const evidenceOutPath = String(process.env.CSIIME_EVIDENCE_OUTPUT_PATH || 'csiime-governed-evidence.json').trim();
    writeFileSync(evidenceOutPath, `${JSON.stringify(signedEvidence, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    });

    // 3. Submit signed evidence back to CS-IIME for authoritative reconciliation (canonical Cloud Build endpoint)
    await csIimeApiRequest(
      baseUrl,
      workerSecret,
      'POST',
      `/api/v1/csiime/cloud-build/runs/${encodeURIComponent(minimal.dispatchId)}/reconcile`,
      { evidence: signedEvidence }
    );

    if (outcome !== 'succeeded') {
      throw new Error(`Governed Cloud Build execution did not succeed (outcome=${outcome}); evidence submitted to CS-IIME.`);
    }
    console.log(
      `Governed Cloud Build execution succeeded and verified evidence reconciled (platform=cloud_build, dispatchId=${minimal.dispatchId}, buildId=${runId}).`
    );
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
