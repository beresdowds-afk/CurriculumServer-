/**
 * CS-IIME Shell Script Governance & Controlled Execution Eligibility Service.
 *
 * Architectural Authority Boundaries:
 *  - Repository inventory/classification utility: `scripts/governance/shell-script-governance.sh`
 *    (assessment metadata ONLY — never an unrestricted execution allow-list).
 *  - Execution eligibility & approval enforcement authority: CS-IIME (this service).
 *  - Provisioning readiness authority: CFIPRE (consumed via verified readiness attestations;
 *    never duplicated inside the shell-script manager).
 *  - Exclusive automated & controlled execution plane: Google Cloud Build
 *    (`deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml`).
 *
 * Security Invariants:
 *  - Never executes shell scripts directly from HTTP handlers or backend memory.
 *  - Strictly confines script paths inside the repository root (`assertSafeWorkspacePath`).
 *  - Enforces single-script execution (never batch execution).
 *  - Verifies live SHA-256 content hashes against reviewed baseline & approval records.
 *  - Enforces adopt-before-create, Supabase-default vs Cloud SQL dedicated safeguards,
 *    and separate migration vs runtime credentials.
 *  - Emits complete Section 12 audit & execution evidence and appends tamper-evident
 *    entries to the CS-IIME execution ledger.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CloudBuildScriptExecutionRequest,
  CloudBuildSubmissionResult,
  ShellScriptBaselineManifest,
  ShellScriptCanonicalClassification,
  ShellScriptControlRecord,
  ShellScriptDatabaseProvider,
  ShellScriptEligibilityDecision,
  ShellScriptEligibilityOutcome,
  ShellScriptEligibilityRequest,
  ShellScriptExecutionAuditEvidence,
  ShellScriptOperation,
  ShellScriptReviewedApprovalRecord,
  ShellScriptRiskLevel,
  ShellScriptTargetEnvironment
} from '../../packages/shared-types/src/shellScriptGovernance';
import {
  assertSafeWorkspacePath,
  computeFileSha256,
  redactSensitiveOutput
} from '../cfipre/scriptExecutionRegistry';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { CSIIME_DEVELOPER_CONNECT_GIT_REPO_LINK } from './cloudBuildExecutionAdapter';
import {
  GoogleCloudBuildSubmissionAdapter,
  type CloudBuildMonitoringOutcome
} from './cloudBuildSubmissionAdapter';
import type { CsIimeLedgerStore } from './ledgerRepository';

export class ShellScriptGovernanceError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, httpStatus = 403, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ShellScriptGovernanceError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export interface CloudBuildScriptDispatcher {
  submit(request: CloudBuildScriptExecutionRequest): Promise<CloudBuildSubmissionResult>;
}

/**
 * Default non-mutating Cloud Build submission recorder used in local/staging/test
 * environments where direct GCP Cloud Build API invocation is not explicitly enabled.
 * Never spawns local shell processes or mutates live GCP infrastructure.
 */
export class DryRunCloudBuildScriptDispatcher implements CloudBuildScriptDispatcher {
  readonly submittedRequests: CloudBuildScriptExecutionRequest[] = [];

  async submit(request: CloudBuildScriptExecutionRequest): Promise<CloudBuildSubmissionResult> {
    this.submittedRequests.push(request);
    const cloudBuildId = `cb_governed_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    return {
      accepted: true,
      cloudBuildId,
      status: 'QUEUED',
      logUrl: `https://console.cloud.google.com/cloud-build/builds;region=${encodeURIComponent(
        request.targetRegion
      )}/${encodeURIComponent(cloudBuildId)}?project=${encodeURIComponent(request.targetProjectId)}`,
      request
    };
  }
}

export interface ShellScriptInventoryInspection {
  readonly generatedAt: string;
  readonly workspaceRoot: string;
  readonly baselinePath: string;
  readonly isExecutionAllowList: false;
  readonly totalScripts: number;
  readonly classifiedScripts: number;
  readonly unclassifiedScripts: readonly string[];
  readonly driftedScripts: readonly {
    readonly path: string;
    readonly baselineSha256: string;
    readonly liveSha256: string;
  }[];
  readonly missingBaselineScripts: readonly string[];
  readonly records: readonly ShellScriptControlRecord[];
}

export type ShellScriptDispatcherMode = 'live_cloud_build' | 'dry_run' | 'custom';

export function isProductionCloudBuildDispatcherRequired(): boolean {
  return process.env.NODE_ENV === 'production' || process.env.CSIIME_REQUIRE_LIVE_CLOUD_BUILD === 'true';
}

export interface ShellScriptGovernanceServiceOptions {
  readonly workspaceRoot?: string;
  readonly baselinePath?: string;
  readonly ledger?: CsIimeLedgerStore | null;
  readonly dispatcher?: CloudBuildScriptDispatcher | null;
  readonly liveDispatcherFactory?: () => CloudBuildScriptDispatcher | null | undefined;
  readonly requireLiveDispatcher?: boolean;
  readonly allowDryRunDispatcher?: boolean;
  readonly now?: () => number;
  readonly emitStructuredLogs?: boolean;
  readonly projectId?: string;
  readonly region?: string;
}

export interface ShellScriptExecutionWiringSummary {
  readonly dispatcherMode: ShellScriptDispatcherMode;
  readonly productionLiveRequired: boolean;
  readonly projectId: string;
  readonly region: string;
  readonly triggerName: 'shell-script-controlled-execution';
  readonly configPath: 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml';
  readonly developerConnectGitRepositoryLink: string;
  readonly supportsLiveBuildMonitoring: boolean;
}

const DEFAULT_PROJECT_ID = 'curious-subject-477114-e4';
const DEFAULT_REGION = 'europe-west1';
const DEFAULT_BASELINE_REL_PATH = 'scripts/governance/reviewed-script-baseline.json';

const IGNORED_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  'artifacts',
  '.aistudio'
]);

/**
 * Scripts that belong to feature, tenant, textbook, or central storage provisioning
 * and MUST establish provisioning readiness through CFIPRE before execution is permitted.
 */
const CFIPRE_READINESS_REQUIRED_SCRIPTS = new Set<string>([
  'scripts/provision-sirat-auth.sh',
  'scripts/provision-cf-hr.sh',
  'scripts/provision-tenant-db.sh',
  'scripts/textbook-db/textbook-db-provision.sh',
  'scripts/textbook-db/textbook-db-migrate.sh',
  'scripts/provision-central-storage.sh'
]);

/**
 * Scripts whose current source code does NOT implement a genuine --dry-run preview
 * (remediation required before dry-run can be claimed safe).
 */
const DRY_RUN_UNSUPPORTED_SCRIPTS = new Set<string>([
  'scripts/provision-central-storage.sh'
]);

/**
 * Service accounts explicitly forbidden from executing repository shell scripts.
 */
const FORBIDDEN_EXECUTION_IDENTITY_PREFIXES = [
  'vertex-express',
  'cs-frontend-runtime',
  'cf-frontend-runtime',
  'backend-runtime'
];

const MUTATING_OPERATIONS = new Set<ShellScriptOperation>(['apply', 'migrate', 'seed']);

function normalizeIdentityName(identity: string): string {
  const trimmed = identity.trim().toLowerCase();
  const atIndex = trimmed.indexOf('@');
  return atIndex > 0 ? trimmed.slice(0, atIndex) : trimmed;
}

function normalizeScriptPath(scriptPath: string): string {
  return scriptPath.trim().replace(/^\.\//, '').replace(/\\/g, '/');
}

function isMutatingOperation(op: ShellScriptOperation): boolean {
  return MUTATING_OPERATIONS.has(op);
}

export function mapToCanonicalScriptClassification(
  category: string,
  scriptPath: string,
  operation?: ShellScriptOperation
): ShellScriptCanonicalClassification {
  const cat = (category || '').toUpperCase();
  const rel = (scriptPath || '').toLowerCase();
  if (cat.includes('DESTRUCT') || rel.includes('decommission') || rel.includes('destroy') || rel.includes('delete')) {
    return 'DESTRUCTIVE';
  }
  if (cat.includes('MIGRAT') || rel.includes('migrat') || operation === 'migrate') {
    return 'MIGRATION';
  }
  if (cat.includes('READ_ONLY') || cat.includes('AUDIT') || rel.includes('governance')) {
    return 'READ_ONLY';
  }
  if (cat.includes('VERIFY') || cat.includes('VALIDAT') || rel.includes('verify')) {
    return 'VALIDATION';
  }
  if (cat.includes('PROVISION') || rel.includes('provision') || rel.includes('install')) {
    return 'PROVISIONING';
  }
  if (cat.includes('CONFIG') || rel.includes('config') || rel.includes('bootstrap')) {
    return 'CONFIGURATION';
  }
  return 'MODIFICATION';
}

export function resolveScriptBoundResourceTypes(scriptPath: string): readonly string[] {
  const rel = (scriptPath || '').toLowerCase();
  if (rel.includes('storage')) return ['storage_bucket', 'iam_binding'];
  if (rel.includes('textbook-db') || rel.includes('postgres') || rel.includes('tenant-db') || rel.includes('migrat')) {
    return ['postgresql_database', 'postgresql_schema', 'cloud_sql_instance'];
  }
  if (rel.includes('sirat') || rel.includes('auth')) return ['cloud_run_service', 'postgresql_database', 'secret_metadata'];
  if (rel.includes('cf-hr')) return ['postgresql_schema', 'cloud_run_service'];
  if (rel.includes('governance') || rel.includes('verify')) return ['script_target'];
  return ['cloud_run_service', 'script_target'];
}

export function deriveShellScriptEligibilityOutcome(params: {
  eligible: boolean;
  code: string;
  requiresHumanApproval: boolean;
  approvalVerified: boolean;
  driftDetected?: boolean;
}): ShellScriptEligibilityOutcome {
  if (params.eligible) return 'ELIGIBLE';
  if (
    params.driftDetected ||
    params.code === 'SCRIPT_CONTENT_DRIFT_DETECTED' ||
    params.code === 'COMMIT_SHA_MISMATCH'
  ) {
    return 'REQUIRES_REVALIDATION';
  }
  if (
    params.code === 'APPROVAL_ENFORCEMENT_FAILED' ||
    params.code === 'TENANT_DB_MUTATING_APPROVAL_REQUIRED' ||
    (params.requiresHumanApproval && !params.approvalVerified)
  ) {
    return 'REQUIRES_APPROVAL';
  }
  if (
    params.code === 'INVALID_OR_BATCH_SCRIPT_PATH' ||
    params.code === 'SCRIPT_PATH_TRAVERSAL_BLOCKED' ||
    params.code === 'SCRIPT_UNCLASSIFIED_BLOCKED' ||
    params.code === 'SCRIPT_COMPOSITE_BATCH_PROHIBITED' ||
    params.code === 'UNAUTHORIZED_EXECUTION_IDENTITY'
  ) {
    return 'REJECTED';
  }
  return 'INELIGIBLE';
}

function isEnvironmentAllowed(allowedEnv: string, target: ShellScriptTargetEnvironment): boolean {
  switch (allowedEnv) {
    case 'CI_STAGING_PROD':
      return target === 'ci' || target === 'staging' || target === 'production';
    case 'STAGING_AND_PROD_APPROVED':
      return target === 'staging' || target === 'production';
    case 'MANUAL_REVIEW_ONLY':
      return false;
    default:
      return false;
  }
}

function discoverShellScriptsRecursive(rootDir: string, currentDir = rootDir, acc: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_SCAN_DIRS.has(entry.name)) continue;
      discoverShellScriptsRecursive(rootDir, path.join(currentDir, entry.name), acc);
    } else if (entry.isFile() && entry.name.endsWith('.sh')) {
      const rel = path.relative(rootDir, path.join(currentDir, entry.name)).replace(/\\/g, '/');
      acc.push(rel);
    }
  }
  return acc;
}

export class ShellScriptGovernanceService {
  readonly workspaceRoot: string;
  readonly baselinePath: string;
  readonly dispatcherMode: ShellScriptDispatcherMode;
  readonly productionLiveRequired: boolean;
  private readonly ledger: CsIimeLedgerStore | null;
  private readonly dispatcher: CloudBuildScriptDispatcher;
  private readonly now: () => number;
  private readonly emitStructuredLogs: boolean;
  private readonly defaultProjectId: string;
  private readonly defaultRegion: string;

  private readonly approvals = new Map<string, ShellScriptReviewedApprovalRecord>();
  private readonly evidenceStore: ShellScriptExecutionAuditEvidence[] = [];

  constructor(options: ShellScriptGovernanceServiceOptions = {}) {
    this.workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd());
    this.baselinePath = path.resolve(
      this.workspaceRoot,
      options.baselinePath ?? DEFAULT_BASELINE_REL_PATH
    );
    this.ledger = options.ledger ?? null;
    this.now = options.now ?? (() => Date.now());
    this.emitStructuredLogs = options.emitStructuredLogs ?? process.env.NODE_ENV === 'production';
    this.defaultProjectId = options.projectId ?? process.env.GCP_PROJECT_ID ?? DEFAULT_PROJECT_ID;
    this.defaultRegion = options.region ?? process.env.GCP_REGION ?? DEFAULT_REGION;
    this.productionLiveRequired =
      options.requireLiveDispatcher ?? isProductionCloudBuildDispatcherRequired();

    if (options.dispatcher === null && this.productionLiveRequired) {
      throw new ShellScriptGovernanceError(
        'LIVE_CLOUD_BUILD_DISPATCHER_REQUIRED',
        'Production CS-IIME shell-script governance requires an authenticated Google Cloud Build dispatcher; refusing to initialize with a null dispatcher.',
        503
      );
    }

    if (options.dispatcher) {
      if (
        this.productionLiveRequired &&
        options.dispatcher instanceof DryRunCloudBuildScriptDispatcher &&
        options.allowDryRunDispatcher !== true
      ) {
        throw new ShellScriptGovernanceError(
          'LIVE_CLOUD_BUILD_DISPATCHER_REQUIRED',
          'DryRunCloudBuildScriptDispatcher is prohibited when live Cloud Build execution is required. Wire GoogleCloudBuildSubmissionAdapter in production.',
          503
        );
      }
      this.dispatcher = options.dispatcher;
      this.dispatcherMode =
        options.dispatcher instanceof DryRunCloudBuildScriptDispatcher
          ? 'dry_run'
          : options.dispatcher instanceof GoogleCloudBuildSubmissionAdapter
            ? 'live_cloud_build'
            : 'custom';
    } else if (this.productionLiveRequired) {
      const liveDispatcher = options.liveDispatcherFactory
        ? options.liveDispatcherFactory()
        : new GoogleCloudBuildSubmissionAdapter({
            ledger: this.ledger,
            allowedProjects: [this.defaultProjectId]
          });
      if (!liveDispatcher || liveDispatcher instanceof DryRunCloudBuildScriptDispatcher) {
        throw new ShellScriptGovernanceError(
          'LIVE_CLOUD_BUILD_DISPATCHER_REQUIRED',
          'Live Google Cloud Build dispatcher could not be constructed in production mode; failing closed.',
          503
        );
      }
      this.dispatcher = liveDispatcher;
      this.dispatcherMode =
        liveDispatcher instanceof GoogleCloudBuildSubmissionAdapter ? 'live_cloud_build' : 'custom';
    } else {
      this.dispatcher = new DryRunCloudBuildScriptDispatcher();
      this.dispatcherMode = 'dry_run';
    }
  }

  getExecutionWiringSummary(): ShellScriptExecutionWiringSummary {
    return {
      dispatcherMode: this.dispatcherMode,
      productionLiveRequired: this.productionLiveRequired,
      projectId: this.defaultProjectId,
      region: this.defaultRegion,
      triggerName: 'shell-script-controlled-execution',
      configPath: 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
      developerConnectGitRepositoryLink: CSIIME_DEVELOPER_CONNECT_GIT_REPO_LINK,
      supportsLiveBuildMonitoring: this.dispatcher instanceof GoogleCloudBuildSubmissionAdapter
    };
  }

  async monitorControlledCloudBuildExecution(
    input: {
      readonly executionId: string;
      readonly cloudBuildId: string;
      readonly projectId?: string;
      readonly region?: string;
      readonly requestedBy?: string;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CloudBuildMonitoringOutcome> {
    if (!(this.dispatcher instanceof GoogleCloudBuildSubmissionAdapter)) {
      throw new ShellScriptGovernanceError(
        'LIVE_CLOUD_BUILD_MONITORING_UNAVAILABLE',
        `Build status polling requires an active GoogleCloudBuildSubmissionAdapter (current dispatcher mode: '${this.dispatcherMode}').`,
        503
      );
    }
    return this.dispatcher.monitorBuild(
      {
        executionId: input.executionId,
        projectId: input.projectId || this.defaultProjectId,
        region: input.region || this.defaultRegion,
        cloudBuildId: input.cloudBuildId,
        requestedBy: input.requestedBy
      },
      principal
    );
  }

  loadBaselineManifest(): ShellScriptBaselineManifest {
    if (!fs.existsSync(this.baselinePath)) {
      throw new ShellScriptGovernanceError(
        'GOVERNANCE_BASELINE_MISSING',
        `Reviewed shell-script governance baseline manifest not found at '${path.basename(this.baselinePath)}'.`,
        503
      );
    }
    const raw = JSON.parse(fs.readFileSync(this.baselinePath, 'utf8')) as ShellScriptBaselineManifest;
    if (raw.isExecutionAllowList !== false || !Array.isArray(raw.scripts)) {
      throw new ShellScriptGovernanceError(
        'GOVERNANCE_BASELINE_INVALID',
        'Shell-script governance baseline manifest is invalid or improperly claims to be an execution allow-list.',
        500
      );
    }
    return raw;
  }

  inspectInventory(): ShellScriptInventoryInspection {
    const manifest = this.loadBaselineManifest();
    const baselineMap = new Map<string, ShellScriptControlRecord>(
      manifest.scripts.map((record) => [normalizeScriptPath(record.path), record])
    );

    const discovered = discoverShellScriptsRecursive(this.workspaceRoot).sort();
    const seen = new Set<string>();
    const unclassifiedScripts: string[] = [];
    const driftedScripts: { path: string; baselineSha256: string; liveSha256: string }[] = [];
    const records: ShellScriptControlRecord[] = [];

    for (const relPath of discovered) {
      seen.add(relPath);
      const absPath = assertSafeWorkspacePath(this.workspaceRoot, relPath);
      const liveSha = computeFileSha256(absPath);
      const baseline = baselineMap.get(relPath);

      if (!baseline || baseline.category === 'UNCLASSIFIED') {
        unclassifiedScripts.push(relPath);
        records.push({
          path: relPath,
          sha256: liveSha,
          baselineSha256: null,
          category: 'UNCLASSIFIED',
          risk: 'CRITICAL',
          autoExecPolicy: 'BLOCKED_UNCLASSIFIED',
          approvalRequired: 'YES_REVIEW_REQUIRED',
          allowedEnv: 'NONE',
          executionIdentity: 'NONE',
          databaseProviderRule: 'UNKNOWN',
          adoptBeforeCreate: 'UNKNOWN',
          driftStatus: 'NEW_NOT_IN_BASELINE',
          remediationStatus: 'BLOCKED_UNCLASSIFIED',
          conflictStatus: 'UNCLASSIFIED_SCRIPT',
          executionApprovalStatus: 'ASSESSMENT_ONLY_NOT_EXECUTION_ALLOWLIST',
          controls: 'BLOCKED — UNCLASSIFIED. Cannot be executed until reviewed, classified, hash-pinned, and approved.',
          notes: 'Unclassified script discovered during live workspace inspection.'
        });
        continue;
      }

      const drifted = baseline.sha256 !== liveSha;
      if (drifted) {
        driftedScripts.push({
          path: relPath,
          baselineSha256: baseline.sha256,
          liveSha256: liveSha
        });
      }

      records.push({
        ...baseline,
        sha256: liveSha,
        baselineSha256: baseline.sha256,
        driftStatus: drifted ? 'MODIFIED_RE_REVIEW_REQUIRED' : 'MATCHES_BASELINE',
        executionApprovalStatus: 'ASSESSMENT_ONLY_NOT_EXECUTION_ALLOWLIST'
      });
    }

    const missingBaselineScripts: string[] = [];
    for (const relPath of baselineMap.keys()) {
      if (!seen.has(relPath)) {
        missingBaselineScripts.push(relPath);
      }
    }

    return {
      generatedAt: new Date(this.now()).toISOString(),
      workspaceRoot: this.workspaceRoot,
      baselinePath: this.baselinePath,
      isExecutionAllowList: false,
      totalScripts: discovered.length,
      classifiedScripts: discovered.length - unclassifiedScripts.length,
      unclassifiedScripts,
      driftedScripts,
      missingBaselineScripts: missingBaselineScripts.sort(),
      records
    };
  }

  registerReviewedApproval(
    input: Omit<ShellScriptReviewedApprovalRecord, 'status' | 'approvedAt'> & {
      approvedAt?: string;
      status?: 'ACTIVE' | 'REVOKED' | 'EXPIRED';
    }
  ): ShellScriptReviewedApprovalRecord {
    const approvalRef = input.approvalRef.trim();
    const scriptPath = normalizeScriptPath(input.scriptPath);
    if (!approvalRef) {
      throw new ShellScriptGovernanceError(
        'INVALID_APPROVAL_REF',
        'approvalRef is required to register a reviewed script approval record.',
        400
      );
    }
    if (!/^[a-f0-9]{64}$/i.test(input.approvedSha256.trim())) {
      throw new ShellScriptGovernanceError(
        'INVALID_APPROVAL_SHA256',
        'approvedSha256 must be a valid 64-character lowercase SHA-256 hex digest.',
        400
      );
    }
    if (!input.approvedBy.trim()) {
      throw new ShellScriptGovernanceError(
        'INVALID_APPROVER',
        'approvedBy is required and must identify the human reviewer or PIAM authority.',
        400
      );
    }
    const expiresMs = Date.parse(input.expiresAt);
    if (!Number.isFinite(expiresMs)) {
      throw new ShellScriptGovernanceError(
        'INVALID_APPROVAL_EXPIRY',
        'expiresAt must be a valid ISO-8601 timestamp.',
        400
      );
    }

    // Never allow registering an approval for an unclassified or overlap-blocked script
    const manifest = this.loadBaselineManifest();
    const baseline = manifest.scripts.find((s) => normalizeScriptPath(s.path) === scriptPath);
    if (!baseline || baseline.category === 'UNCLASSIFIED') {
      throw new ShellScriptGovernanceError(
        'SCRIPT_UNCLASSIFIED_BLOCKED',
        `Cannot register execution approval for unclassified script '${scriptPath}'.`,
        403
      );
    }
    if (baseline.autoExecPolicy === 'BLOCKED_UNTIL_OVERLAP_RESOLVED') {
      throw new ShellScriptGovernanceError(
        'SCRIPT_OVERLAP_CONFLICT_BLOCKED',
        `Cannot approve '${scriptPath}' for automated execution while overlap conflict '${baseline.conflictStatus}' remains unresolved.`,
        409
      );
    }
    if (baseline.autoExecPolicy === 'PROHIBITED_BATCH_MANUAL_APPROVAL_ONLY') {
      throw new ShellScriptGovernanceError(
        'SCRIPT_COMPOSITE_BATCH_PROHIBITED',
        `Composite batch script '${scriptPath}' is prohibited from automated execution; approve individual single-script stages instead.`,
        403
      );
    }

    const record: ShellScriptReviewedApprovalRecord = {
      approvalRef,
      scriptPath,
      approvedSha256: input.approvedSha256.trim().toLowerCase(),
      approvedCommitSha: input.approvedCommitSha ? input.approvedCommitSha.trim() : null,
      approvedOperations: [...input.approvedOperations],
      allowedEnvironments: [...input.allowedEnvironments],
      allowedExecutionIdentity: input.allowedExecutionIdentity.trim(),
      allowedDatabaseProvider: input.allowedDatabaseProvider,
      approvedTargetScope: input.approvedTargetScope.trim(),
      approvedBy: input.approvedBy.trim(),
      approvedAt: input.approvedAt ?? new Date(this.now()).toISOString(),
      expiresAt: input.expiresAt,
      piamApprovalId: input.piamApprovalId ? input.piamApprovalId.trim() : null,
      adoptBeforeCreateVerified: Boolean(input.adoptBeforeCreateVerified),
      status: input.status ?? 'ACTIVE',
      notes: input.notes
    };

    this.approvals.set(approvalRef, record);
    return record;
  }

  revokeReviewedApproval(approvalRef: string): ShellScriptReviewedApprovalRecord | null {
    const existing = this.approvals.get(approvalRef);
    if (!existing) return null;
    const revoked: ShellScriptReviewedApprovalRecord = { ...existing, status: 'REVOKED' };
    this.approvals.set(approvalRef, revoked);
    return revoked;
  }

  getReviewedApproval(approvalRef: string): ShellScriptReviewedApprovalRecord | null {
    return this.approvals.get(approvalRef) ?? null;
  }

  listEvidence(filters?: {
    scriptPath?: string;
    outcome?: ShellScriptExecutionAuditEvidence['outcome'];
  }): readonly ShellScriptExecutionAuditEvidence[] {
    return this.evidenceStore.filter((e) => {
      if (filters?.scriptPath && e.scriptPath !== normalizeScriptPath(filters.scriptPath)) return false;
      if (filters?.outcome && e.outcome !== filters.outcome) return false;
      return true;
    });
  }

  async evaluateExecutionEligibility(
    request: ShellScriptEligibilityRequest,
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    decision: ShellScriptEligibilityDecision;
    evidence: ShellScriptExecutionAuditEvidence;
  }> {
    const evaluatedAt = new Date(this.now()).toISOString();
    const decisionId = `csiime_sh_elig_${randomUUID()}`;
    const rawPath = String(request.scriptPath ?? '').trim();
    const scriptPath = normalizeScriptPath(rawPath);
    const databaseProvider: ShellScriptDatabaseProvider =
      request.databaseProvider ?? 'supabase_postgres';
    const reasons: string[] = [];

    const finalize = async (params: {
      eligible: boolean;
      code: string;
      liveSha256: string | null;
      baselineSha256: string | null;
      category: string;
      risk: ShellScriptRiskLevel;
      autoExecPolicy: ShellScriptEligibilityDecision['autoExecPolicy'];
      requiresHumanApproval: boolean;
      approvalVerified: boolean;
      adoptBeforeCreateVerified: boolean;
      databaseProviderCompliant: boolean;
      cfipreReadinessVerified: boolean;
      commitVerified?: boolean;
    }): Promise<{
      decision: ShellScriptEligibilityDecision;
      evidence: ShellScriptExecutionAuditEvidence;
    }> => {
      const canonicalClassification = mapToCanonicalScriptClassification(
        params.category,
        scriptPath,
        request.operation
      );
      const boundResourceTypes = resolveScriptBoundResourceTypes(scriptPath);
      const commitVerified = params.commitVerified ?? true;
      const eligibilityOutcome = deriveShellScriptEligibilityOutcome({
        eligible: params.eligible,
        code: params.code,
        requiresHumanApproval: params.requiresHumanApproval,
        approvalVerified: params.approvalVerified,
        driftDetected: params.code === 'SCRIPT_CONTENT_DRIFT_DETECTED'
      });

      const decision: ShellScriptEligibilityDecision = {
        decisionId,
        eligible: params.eligible,
        eligibilityOutcome,
        canonicalClassification,
        boundResourceTypes,
        commitVerified,
        code: params.code,
        reasons: [...reasons],
        scriptPath,
        liveSha256: params.liveSha256,
        baselineSha256: params.baselineSha256,
        category: params.category,
        risk: params.risk,
        autoExecPolicy: params.autoExecPolicy,
        requiresHumanApproval: params.requiresHumanApproval,
        approvalVerified: params.approvalVerified,
        approvalRef: request.approvalRef ?? null,
        adoptBeforeCreateVerified: params.adoptBeforeCreateVerified,
        databaseProviderCompliant: params.databaseProviderCompliant,
        cfipreReadinessVerified: params.cfipreReadinessVerified,
        executionControlPlane: 'GOOGLE_CLOUD_BUILD',
        evaluatedAt
      };

      const evidence = await this.recordEvidence(
        {
          scriptPath,
          scriptSha256: params.liveSha256,
          commitSha: request.commitSha ?? null,
          classification: params.category,
          risk: params.risk,
          requestingWorkflowOrUser: request.requestingWorkflow
            ? `${request.requestingWorkflow}:${request.requestedBy}`
            : request.requestedBy,
          approvalReference: request.approvalRef ?? null,
          executionIdentity: request.executionIdentity,
          cloudBuildId: null,
          targetEnvironment: request.targetEnvironment,
          targetResourceScope: request.targetResourceScope,
          outcome: params.eligible ? 'ELIGIBLE' : 'DENIED',
          verificationStatus: params.eligible ? 'VERIFIED' : 'REJECTED',
          eligibilityDecisionId: decisionId,
          cfipreAssessmentId: request.cfipreReadiness?.assessmentId ?? null,
          reasons
        },
        principal
      );

      return { decision, evidence };
    };

    // 1. Single-script & path hygiene guard (reject batch syntax, wildcards, shell metacharacters)
    if (
      !scriptPath ||
      !scriptPath.endsWith('.sh') ||
      /[*?;&|<>`$()\n\r,]/.test(scriptPath) ||
      /\s/.test(scriptPath)
    ) {
      reasons.push(
        `Invalid or batch-like script path '${redactSensitiveOutput(rawPath)}'. Only a single explicit repository .sh script path is permitted.`
      );
      return finalize({
        eligible: false,
        code: 'INVALID_OR_BATCH_SCRIPT_PATH',
        liveSha256: null,
        baselineSha256: null,
        category: 'UNCLASSIFIED',
        risk: 'CRITICAL',
        autoExecPolicy: 'BLOCKED_UNCLASSIFIED',
        requiresHumanApproval: true,
        approvalVerified: false,
        adoptBeforeCreateVerified: false,
        databaseProviderCompliant: false,
        cfipreReadinessVerified: false
      });
    }

    // 2. Strict workspace confinement & file existence
    let absPath: string;
    try {
      absPath = assertSafeWorkspacePath(this.workspaceRoot, scriptPath);
    } catch {
      reasons.push(`Script path '${scriptPath}' escapes the repository workspace boundary.`);
      return finalize({
        eligible: false,
        code: 'SCRIPT_PATH_TRAVERSAL_BLOCKED',
        liveSha256: null,
        baselineSha256: null,
        category: 'UNCLASSIFIED',
        risk: 'CRITICAL',
        autoExecPolicy: 'BLOCKED_UNCLASSIFIED',
        requiresHumanApproval: true,
        approvalVerified: false,
        adoptBeforeCreateVerified: false,
        databaseProviderCompliant: false,
        cfipreReadinessVerified: false
      });
    }

    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      reasons.push(`Script '${scriptPath}' does not exist in the repository.`);
      return finalize({
        eligible: false,
        code: 'SCRIPT_NOT_FOUND',
        liveSha256: null,
        baselineSha256: null,
        category: 'UNCLASSIFIED',
        risk: 'CRITICAL',
        autoExecPolicy: 'BLOCKED_UNCLASSIFIED',
        requiresHumanApproval: true,
        approvalVerified: false,
        adoptBeforeCreateVerified: false,
        databaseProviderCompliant: false,
        cfipreReadinessVerified: false
      });
    }

    const liveSha256 = computeFileSha256(absPath);

    // 3. Explicit classification check against reviewed baseline
    const manifest = this.loadBaselineManifest();
    const record = manifest.scripts.find((s) => normalizeScriptPath(s.path) === scriptPath);
    if (!record || record.category === 'UNCLASSIFIED' || record.autoExecPolicy === 'BLOCKED_UNCLASSIFIED') {
      reasons.push(
        `BLOCKED — UNCLASSIFIED: '${scriptPath}' is absent from the reviewed governance policy and cannot be executed.`
      );
      return finalize({
        eligible: false,
        code: 'SCRIPT_UNCLASSIFIED_BLOCKED',
        liveSha256,
        baselineSha256: null,
        category: 'UNCLASSIFIED',
        risk: 'CRITICAL',
        autoExecPolicy: 'BLOCKED_UNCLASSIFIED',
        requiresHumanApproval: true,
        approvalVerified: false,
        adoptBeforeCreateVerified: false,
        databaseProviderCompliant: false,
        cfipreReadinessVerified: false
      });
    }

    const baselineSha256 = record.sha256;

    // 4. Content-hash tamper / drift verification
    if (liveSha256 !== baselineSha256) {
      reasons.push(
        `MODIFIED — RE-REVIEW REQUIRED: live SHA-256 (${liveSha256.slice(0, 12)}) does not match reviewed baseline (${baselineSha256.slice(0, 12)}).`
      );
      return finalize({
        eligible: false,
        code: 'SCRIPT_CONTENT_DRIFT_DETECTED',
        liveSha256,
        baselineSha256,
        category: record.category,
        risk: record.risk,
        autoExecPolicy: record.autoExecPolicy,
        requiresHumanApproval: true,
        approvalVerified: false,
        adoptBeforeCreateVerified: false,
        databaseProviderCompliant: false,
        cfipreReadinessVerified: false,
        commitVerified: false
      });
    }

    // 4b. Repository commit verification when expectedCommitSha is supplied
    let commitVerified = true;
    if (request.expectedCommitSha?.trim()) {
      const actualCommit = (request.commitSha ?? '').trim();
      if (!actualCommit || actualCommit !== request.expectedCommitSha.trim()) {
        commitVerified = false;
        reasons.push(
          `Repository commit SHA mismatch: expected '${request.expectedCommitSha.trim()}', observed '${actualCommit || 'UNSPECIFIED'}'. Revalidation required.`
        );
        return finalize({
          eligible: false,
          code: 'COMMIT_SHA_MISMATCH',
          liveSha256,
          baselineSha256,
          category: record.category,
          risk: record.risk,
          autoExecPolicy: record.autoExecPolicy,
          requiresHumanApproval: true,
          approvalVerified: false,
          adoptBeforeCreateVerified: false,
          databaseProviderCompliant: false,
          cfipreReadinessVerified: false,
          commitVerified: false
        });
      }
    }

    // 5. Unresolved overlap conflict block (e.g. deploy-central-curriculum-textbook-databases.sh)
    if (record.autoExecPolicy === 'BLOCKED_UNTIL_OVERLAP_RESOLVED') {
      reasons.push(
        `BLOCKED — OVERLAP CONFLICT (${record.conflictStatus}): '${scriptPath}' is blocked from automated execution until overlap with deploy/provision-postgresql-databases.sh is resolved.`
      );
      return finalize({
        eligible: false,
        code: 'SCRIPT_OVERLAP_CONFLICT_BLOCKED',
        liveSha256,
        baselineSha256,
        category: record.category,
        risk: record.risk,
        autoExecPolicy: record.autoExecPolicy,
        requiresHumanApproval: true,
        approvalVerified: false,
        adoptBeforeCreateVerified: false,
        databaseProviderCompliant: false,
        cfipreReadinessVerified: false
      });
    }

    // 6. Composite batch script prohibition (e.g. textbook-system-install.sh)
    if (record.autoExecPolicy === 'PROHIBITED_BATCH_MANUAL_APPROVAL_ONLY') {
      reasons.push(
        `PROHIBITED COMPOSITE BATCH SCRIPT: '${scriptPath}' chains multiple mutating stages without approval breaks. Execute individual stages via CS-IIME + Cloud Build.`
      );
      return finalize({
        eligible: false,
        code: 'SCRIPT_COMPOSITE_BATCH_PROHIBITED',
        liveSha256,
        baselineSha256,
        category: record.category,
        risk: record.risk,
        autoExecPolicy: record.autoExecPolicy,
        requiresHumanApproval: true,
        approvalVerified: false,
        adoptBeforeCreateVerified: false,
        databaseProviderCompliant: false,
        cfipreReadinessVerified: false
      });
    }

    // 7. Operation compatibility checks
    const mutating = isMutatingOperation(request.operation);
    if (record.autoExecPolicy === 'CLOUD_BUILD_READ_ONLY_AUDIT' && mutating) {
      reasons.push(
        `Read-only governance/verification script '${scriptPath}' cannot be invoked with mutating operation '${request.operation}'.`
      );
    }

    if (request.operation === 'dry_run' && DRY_RUN_UNSUPPORTED_SCRIPTS.has(scriptPath)) {
      reasons.push(
        `REMEDIATION REQUIRED: '${scriptPath}' does not implement a genuine --dry-run preview and would mutate bucket metadata.`
      );
    }

    // 8. Environment scope validation
    if (!isEnvironmentAllowed(record.allowedEnv, request.targetEnvironment)) {
      reasons.push(
        `Target environment '${request.targetEnvironment}' is not permitted for '${scriptPath}' (allowed: ${record.allowedEnv}).`
      );
    }

    // 9. Execution identity validation (reject forbidden runtime SAs and enforce canonical SA)
    const normalizedRequestedSa = normalizeIdentityName(request.executionIdentity || '');
    const normalizedAllowedSa = normalizeIdentityName(record.executionIdentity);
    if (
      !normalizedRequestedSa ||
      FORBIDDEN_EXECUTION_IDENTITY_PREFIXES.some((prefix) => normalizedRequestedSa.startsWith(prefix))
    ) {
      reasons.push(
        `Forbidden execution identity '${redactSensitiveOutput(request.executionIdentity)}'. Frontend, legacy, or application runtime identities cannot execute repository shell scripts.`
      );
    } else if (normalizedRequestedSa !== normalizedAllowedSa) {
      reasons.push(
        `Unauthorized execution identity '${normalizedRequestedSa}' for '${scriptPath}'. Required least-privilege identity: '${normalizedAllowedSa}'.`
      );
    }

    // 10. Database provider safeguard (Supabase default; Cloud SQL only for approved dedicated deployments)
    let databaseProviderCompliant = true;
    const isDbGovernedScript = record.databaseProviderRule === 'SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY';
    if (isDbGovernedScript) {
      if (databaseProvider === 'none') {
        databaseProviderCompliant = false;
        reasons.push(
          `Database-governed script '${scriptPath}' requires an explicit databaseProvider ('supabase_postgres' default or approved 'gcp_cloudsql_dedicated').`
        );
      }
      if (mutating && request.usesSeparateMigrationCredentials !== true) {
        databaseProviderCompliant = false;
        reasons.push(
          `Separate migration credentials (MIGRATION_DATABASE_URL != DATABASE_URL) are mandatory before mutating database execution of '${scriptPath}'.`
        );
      }
    }

    // 11. Adopt-before-create safeguard for mutating infrastructure/database operations
    const requiresAdopt = record.adoptBeforeCreate === 'REQUIRED_EXISTING_GUARDED' && mutating;
    const adoptBeforeCreateVerified = requiresAdopt
      ? request.adoptBeforeCreateVerified === true
      : true;
    if (requiresAdopt && !adoptBeforeCreateVerified) {
      reasons.push(
        `Adopt-before-create verification is mandatory before mutating execution of '${scriptPath}' to protect existing manually provisioned resources.`
      );
    }

    // 12. CFIPRE readiness requirement for feature/tenant/textbook/storage provisioning scripts
    const requiresCfipreReadiness = CFIPRE_READINESS_REQUIRED_SCRIPTS.has(scriptPath);
    let cfipreReadinessVerified = true;
    if (requiresCfipreReadiness) {
      if (!request.cfipreReadiness) {
        cfipreReadinessVerified = false;
        reasons.push(
          `CFIPRE provisioning readiness assessment is mandatory before requesting '${scriptPath}'.`
        );
      } else if (!request.cfipreReadiness.ready) {
        cfipreReadinessVerified = false;
        reasons.push(
          `CFIPRE readiness check reported NOT READY (status=${request.cfipreReadiness.status}): ${
            request.cfipreReadiness.blockingReasons.join('; ') || 'readiness prerequisites unsatisfied'
          }.`
        );
      }
    }

    // 13. Human / CS-IIME reviewed approval enforcement
    const requiresHumanApproval =
      record.approvalRequired === 'YES_HUMAN_AND_CSIIME' ||
      (record.approvalRequired === 'YES_FOR_APPLY_NO_FOR_DRY_RUN' && mutating) ||
      (isDbGovernedScript && databaseProvider === 'gcp_cloudsql_dedicated');

    let approvalVerified = !requiresHumanApproval;

    if (requiresHumanApproval) {
      const ref = (request.approvalRef ?? '').trim();
      if (!ref) {
        approvalVerified = false;
        if (scriptPath === 'scripts/provision-tenant-db.sh' && mutating) {
          reasons.push(
            `scripts/provision-tenant-db.sh invokes run-migrations.sh outside --dry-run and requires a reviewed human/CS-IIME migration approval reference.`
          );
        } else if (databaseProvider === 'gcp_cloudsql_dedicated') {
          reasons.push(
            `Cloud SQL dedicated database execution requires an explicit reviewed approval record authorizing 'gcp_cloudsql_dedicated' (Supabase PostgreSQL is the default shared provider).`
          );
        } else {
          reasons.push(
            `Reviewed human/CS-IIME approval reference is required for '${request.operation}' on '${scriptPath}' (risk=${record.risk}).`
          );
        }
      } else {
        const approvalRecord = this.approvals.get(ref);
        if (!approvalRecord) {
          approvalVerified = false;
          reasons.push(`Approval reference '${ref}' was not found in the CS-IIME reviewed approval registry.`);
        } else {
          const approvalFailures: string[] = [];
          if (approvalRecord.status !== 'ACTIVE') {
            approvalFailures.push(`approval status is '${approvalRecord.status}'`);
          }
          if (Date.parse(approvalRecord.expiresAt) <= this.now()) {
            approvalFailures.push(`approval expired at ${approvalRecord.expiresAt}`);
          }
          if (normalizeScriptPath(approvalRecord.scriptPath) !== scriptPath) {
            approvalFailures.push(`approval is bound to '${approvalRecord.scriptPath}', not '${scriptPath}'`);
          }
          if (approvalRecord.approvedSha256 !== liveSha256) {
            approvalFailures.push(
              `approval SHA-256 (${approvalRecord.approvedSha256.slice(0, 12)}) does not match live script SHA-256 (${liveSha256.slice(0, 12)})`
            );
          }
          if (
            approvalRecord.approvedCommitSha &&
            request.commitSha &&
            approvalRecord.approvedCommitSha !== request.commitSha
          ) {
            approvalFailures.push(
              `approval commit (${approvalRecord.approvedCommitSha}) does not match requested commit (${request.commitSha})`
            );
          }
          if (!approvalRecord.approvedOperations.includes(request.operation)) {
            approvalFailures.push(`operation '${request.operation}' is not authorized by approval '${ref}'`);
          }
          if (!approvalRecord.allowedEnvironments.includes(request.targetEnvironment)) {
            approvalFailures.push(`environment '${request.targetEnvironment}' is not authorized by approval '${ref}'`);
          }
          if (normalizeIdentityName(approvalRecord.allowedExecutionIdentity) !== normalizedRequestedSa) {
            approvalFailures.push(
              `execution identity '${normalizedRequestedSa}' does not match approved identity '${approvalRecord.allowedExecutionIdentity}'`
            );
          }
          if (isDbGovernedScript && approvalRecord.allowedDatabaseProvider !== databaseProvider) {
            databaseProviderCompliant = false;
            approvalFailures.push(
              `databaseProvider '${databaseProvider}' does not match approved provider '${approvalRecord.allowedDatabaseProvider}'`
            );
          }
          if (
            approvalRecord.approvedTargetScope &&
            approvalRecord.approvedTargetScope.trim() !== (request.targetResourceScope || '').trim()
          ) {
            approvalFailures.push(
              `targetResourceScope '${request.targetResourceScope}' does not match approved scope '${approvalRecord.approvedTargetScope}'`
            );
          }
          const approverNorm = approvalRecord.approvedBy.trim().toLowerCase();
          const requesterNorm = (request.requestedBy || '').trim().toLowerCase();
          if (approverNorm && requesterNorm && approverNorm === requesterNorm) {
            approvalFailures.push(
              `separation-of-duties violation: requester '${request.requestedBy}' cannot self-approve execution`
            );
          }
          if (/(?:^|[-_.@])(?:gemini|ai|llm|csiime|assistant|auto[-_]?approv|bot|script|workflow|gserviceaccount\.com)/i.test(approverNorm)) {
            approvalFailures.push(
              `unauthorized approving principal '${approvalRecord.approvedBy}': AI, automated, script, or service-account self-approval is prohibited`
            );
          }
          if (requiresAdopt && !approvalRecord.adoptBeforeCreateVerified) {
            approvalFailures.push('approval record does not attest adoptBeforeCreateVerified=true');
          }

          if (approvalFailures.length > 0) {
            approvalVerified = false;
            reasons.push(`Approval '${ref}' rejected: ${approvalFailures.join('; ')}.`);
          } else {
            approvalVerified = true;
          }
        }
      }
    }

    const eligible = reasons.length === 0;
    const code = eligible ? 'ELIGIBLE_FOR_CLOUD_BUILD_EXECUTION' : this.classifyDenialCode(reasons, {
      cfipreReadinessVerified,
      databaseProviderCompliant,
      adoptBeforeCreateVerified,
      approvalVerified,
      scriptPath,
      operation: request.operation
    });

    return finalize({
      eligible,
      code,
      liveSha256,
      baselineSha256,
      category: record.category,
      risk: record.risk,
      autoExecPolicy: record.autoExecPolicy,
      requiresHumanApproval,
      approvalVerified,
      adoptBeforeCreateVerified,
      databaseProviderCompliant,
      cfipreReadinessVerified,
      commitVerified
    });
  }

  async submitControlledCloudBuildExecution(
    request: ShellScriptEligibilityRequest,
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    decision: ShellScriptEligibilityDecision;
    submission: CloudBuildSubmissionResult;
    evidence: ShellScriptExecutionAuditEvidence;
  }> {
    const { decision } = await this.evaluateExecutionEligibility(request, principal);
    if (!decision.eligible || !decision.liveSha256) {
      throw new ShellScriptGovernanceError(
        decision.code,
        `CS-IIME denied shell-script execution for '${decision.scriptPath}': ${decision.reasons.join(' ')}`,
        403,
        { decision }
      );
    }

    const targetProjectId = (request.targetProjectId || this.defaultProjectId).trim();
    const targetRegion = (request.targetRegion || this.defaultRegion).trim();
    const commitSha = (request.commitSha || process.env.BUILD_COMMIT_SHA || 'UNSPECIFIED_COMMIT').trim();
    const databaseProvider: ShellScriptDatabaseProvider =
      request.databaseProvider ?? 'supabase_postgres';
    const requestId = `cb_req_${randomUUID()}`;
    const submittedAt = new Date(this.now()).toISOString();

    const cbRequest: CloudBuildScriptExecutionRequest = {
      requestId,
      eligibilityDecisionId: decision.decisionId,
      executionControlPlane: 'GOOGLE_CLOUD_BUILD',
      triggerName: 'shell-script-controlled-execution',
      configPath: 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
      targetProjectId,
      targetRegion,
      scriptPath: decision.scriptPath,
      scriptSha256: decision.liveSha256,
      commitSha,
      operation: request.operation,
      targetEnvironment: request.targetEnvironment,
      executionIdentity: request.executionIdentity,
      databaseProvider,
      approvalRef: request.approvalRef ?? null,
      targetResourceScope: request.targetResourceScope,
      substitutions: {
        _PROJECT_ID: targetProjectId,
        _REGION: targetRegion,
        _SCRIPT_PATH: decision.scriptPath,
        _SCRIPT_SHA256: decision.liveSha256,
        _OPERATION: request.operation,
        _TARGET_ENV: request.targetEnvironment,
        _DB_PROVIDER: databaseProvider,
        _EXECUTION_IDENTITY: request.executionIdentity,
        _APPROVAL_REF: request.approvalRef ?? 'READ_ONLY_OR_DRY_RUN_NO_APPLY_APPROVAL',
        _TARGET_SCOPE: request.targetResourceScope,
        _CSIIME_DECISION_ID: decision.decisionId,
        _ADOPT_BEFORE_CREATE_VERIFIED: decision.adoptBeforeCreateVerified ? 'true' : 'false'
      },
      submittedAt
    };

    // Atomically claim and mark single-use mutating approval CONSUMED synchronously BEFORE awaiting
    // dispatch so concurrent requests sharing the same approvalRef cannot race or double-dispatch.
    const mutatingApprovalRef =
      isMutatingOperation(request.operation) && request.approvalRef?.trim()
        ? request.approvalRef.trim()
        : null;
    if (mutatingApprovalRef) {
      const existingApproval = this.approvals.get(mutatingApprovalRef);
      if (!existingApproval || existingApproval.status !== 'ACTIVE') {
        throw new ShellScriptGovernanceError(
          'APPROVAL_ENFORCEMENT_FAILED',
          `Single-use approval '${mutatingApprovalRef}' is already consumed, revoked, or inactive (concurrent replay blocked).`,
          409,
          { decision }
        );
      }
      this.approvals.set(mutatingApprovalRef, { ...existingApproval, status: 'CONSUMED' });
    }

    const submission = await this.dispatcher.submit(cbRequest);

    const evidence = await this.recordEvidence(
      {
        scriptPath: decision.scriptPath,
        scriptSha256: decision.liveSha256,
        commitSha,
        classification: decision.category,
        risk: decision.risk,
        requestingWorkflowOrUser: request.requestingWorkflow
          ? `${request.requestingWorkflow}:${request.requestedBy}`
          : request.requestedBy,
        approvalReference: request.approvalRef ?? null,
        executionIdentity: request.executionIdentity,
        cloudBuildId: submission.cloudBuildId,
        targetEnvironment: request.targetEnvironment,
        targetResourceScope: request.targetResourceScope,
        outcome: submission.accepted ? 'SUBMITTED' : 'FAILED',
        verificationStatus: submission.accepted ? 'PENDING_CLOUD_BUILD_EXECUTION' : 'REJECTED',
        eligibilityDecisionId: decision.decisionId,
        cfipreAssessmentId: request.cfipreReadiness?.assessmentId ?? null,
        reasons: [`Submitted single-script controlled execution to Cloud Build (${submission.cloudBuildId}).`]
      },
      principal
    );

    return { decision, submission, evidence };
  }

  private classifyDenialCode(
    reasons: readonly string[],
    flags: {
      cfipreReadinessVerified: boolean;
      databaseProviderCompliant: boolean;
      adoptBeforeCreateVerified: boolean;
      approvalVerified: boolean;
      scriptPath: string;
      operation: ShellScriptOperation;
    }
  ): string {
    const joined = reasons.join(' ');
    if (joined.includes('REMEDIATION REQUIRED') && flags.operation === 'dry_run') {
      return 'SCRIPT_DRY_RUN_UNSUPPORTED_REMEDIATION_REQUIRED';
    }
    if (joined.includes('Forbidden execution identity') || joined.includes('Unauthorized execution identity')) {
      return 'UNAUTHORIZED_EXECUTION_IDENTITY';
    }
    if (joined.includes('Target environment')) {
      return 'ENVIRONMENT_NOT_ALLOWED';
    }
    if (!flags.cfipreReadinessVerified) {
      return 'CFIPRE_READINESS_REQUIRED';
    }
    if (!flags.databaseProviderCompliant) {
      return joined.includes('Separate migration credentials')
        ? 'SEPARATE_MIGRATION_CREDENTIALS_REQUIRED'
        : 'DATABASE_PROVIDER_POLICY_VIOLATION';
    }
    if (!flags.adoptBeforeCreateVerified) {
      return 'ADOPT_BEFORE_CREATE_VERIFICATION_REQUIRED';
    }
    if (!flags.approvalVerified) {
      return flags.scriptPath === 'scripts/provision-tenant-db.sh' && isMutatingOperation(flags.operation)
        ? 'TENANT_DB_MUTATING_APPROVAL_REQUIRED'
        : 'APPROVAL_ENFORCEMENT_FAILED';
    }
    return 'SCRIPT_EXECUTION_DENIED';
  }

  private async recordEvidence(
    input: Omit<ShellScriptExecutionAuditEvidence, 'evidenceId' | 'timestamp'>,
    principal?: VerifiedTenantPrincipal
  ): Promise<ShellScriptExecutionAuditEvidence> {
    const evidence: ShellScriptExecutionAuditEvidence = {
      evidenceId: `sh_ev_${randomUUID()}`,
      timestamp: new Date(this.now()).toISOString(),
      ...input
    };
    this.evidenceStore.push(evidence);

    if (this.ledger) {
      try {
        await this.ledger.appendAuditEvent(
          {
            executionId: evidence.cloudBuildId,
            planId: evidence.eligibilityDecisionId,
            tenantId: principal?.tenantId ?? null,
            targetProjectId: this.defaultProjectId,
            requestedBy: evidence.requestingWorkflowOrUser,
            authorizedBy: evidence.approvalReference,
            executionIdentity: evidence.executionIdentity,
            action: `SHELL_SCRIPT_GOVERNANCE_${evidence.outcome}`,
            adapterOrScriptVersion: evidence.scriptSha256,
            resourceIdentifier: `${evidence.scriptPath}@${evidence.targetResourceScope}`,
            verificationOutcome:
              evidence.verificationStatus === 'VERIFIED'
                ? 'passed'
                : evidence.verificationStatus === 'REJECTED'
                  ? 'failed'
                  : 'not_applicable',
            outcome:
              evidence.outcome === 'ELIGIBLE' || evidence.outcome === 'SUBMITTED'
                ? 'succeeded'
                : evidence.outcome === 'DENIED'
                  ? 'blocked'
                  : 'failed',
            details: {
              evidenceId: evidence.evidenceId,
              scriptPath: evidence.scriptPath,
              scriptSha256: evidence.scriptSha256,
              commitSha: evidence.commitSha,
              classification: evidence.classification,
              risk: evidence.risk,
              approvalReference: evidence.approvalReference,
              executionIdentity: evidence.executionIdentity,
              cloudBuildId: evidence.cloudBuildId,
              targetEnvironment: evidence.targetEnvironment,
              targetResourceScope: evidence.targetResourceScope,
              outcome: evidence.outcome,
              verificationStatus: evidence.verificationStatus,
              cfipreAssessmentId: evidence.cfipreAssessmentId,
              reasons: evidence.reasons
            }
          },
          principal
        );
      } catch {
        // Do not swallow eligibility denials if optional ledger storage is temporarily unavailable;
        // structured Cloud Logging output below still preserves the audit record.
      }
    }

    if (this.emitStructuredLogs) {
      console.info(
        JSON.stringify({
          event: 'SHELL_SCRIPT_EXECUTION_AUDIT_RECORD',
          severity: evidence.outcome === 'DENIED' || evidence.outcome === 'FAILED' ? 'WARNING' : 'INFO',
          ...evidence
        })
      );
    }

    return evidence;
  }
}
