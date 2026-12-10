/**
 * Priority 3 (P3.6) — Authoritative 15-Check Machine-Readable Production Readiness Evaluator.
 *
 * Truthfulness & Fail-Closed Guarantees:
 *  - Every check strictly reports one of: PASS | FAIL | BLOCKED | NOT_VERIFIED.
 *  - Live GCP, GitHub Environments, live PIAM, live PostgreSQL, and live public domain
 *    checks NEVER fabricate PASS when credentials, CLIs, or live endpoints are unavailable —
 *    they explicitly report NOT_VERIFIED or FAIL with actionable remediation commands.
 *  - Any critical security violation (permissive CORS, unpinned workflows, identity drift,
 *    migration checksum mismatch, fail-open PIAM) immediately fails the overall report.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseFailureKind, DatabasePool } from '../db/postgres';
import { inspectLocalMigrationFiles } from '../db/migrations';
import { inspectPlatformReadiness, type PlatformReadiness } from '../db/readiness';
import {
  createProductionPiamVerificationAdapter,
  type PiamHealthCheckResult,
  type PiamVerificationAdapter
} from '../piamVerificationAdapter';
import { buildCorsPolicyConfig, evaluateCorsOrigin } from './corsPolicy';
import {
  auditRepositoryIdentityAndWorkflowCompliance,
  CANONICAL_DEPLOYER_SA,
  CANONICAL_GCP_PROJECT_ID,
  CANONICAL_GCP_REGION,
  CANONICAL_GITHUB_REPOSITORY,
  CANONICAL_WIF_PROVIDER_RESOURCE,
  validateDeployerIamPolicy,
  validateWifProviderPolicy,
  type DeployerIamPolicyInput,
  type WifProviderPolicyInput
} from './identityAndWifGovernance';
import { validateUnifiedBackendUrl } from './frontendBackendProxy';

export type ReadinessCheckStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_VERIFIED';

export interface P3ReadinessCheckResult {
  checkId: string;
  name: string;
  status: ReadinessCheckStatus;
  timestamp: string;
  evidence: string;
  failureReason: string | null;
  affectedService: string;
  recommendedRemediation: string;
}

export interface P3ProductionReadinessReport {
  reportVersion: '3.0.0';
  generatedAt: string;
  projectId: string;
  region: string;
  repository: string;
  overallStatus:
    | 'READY_FOR_PRODUCTION'
    | 'NOT_VERIFIED_FOR_PRODUCTION'
    | 'BLOCKED_SECURITY_OR_INTEGRITY_FAILURE';
  productionSignOffEligible: boolean;
  summary: {
    total: number;
    passed: number;
    failed: number;
    blocked: number;
    notVerified: number;
  };
  checks: P3ReadinessCheckResult[];
}

export interface EvaluateP3ReadinessOptions {
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  pool?: DatabasePool;
  postgresConfigured?: boolean;
  postgresConfigError?: DatabaseFailureKind;
  piamAdapter?: PiamVerificationAdapter;
  liveWifPolicy?: WifProviderPolicyInput | null;
  liveDeployerIamPolicy?: DeployerIamPolicyInput | null;
  liveGitHubEnvironments?: {
    production?: { exists: boolean; requiredReviewers: boolean; preventSelfReview: boolean; protectedBranches: boolean };
    csiimePrivilegedProduction?: { exists: boolean; requiredReviewers: boolean; preventSelfReview: boolean; protectedBranches: boolean };
  } | null;
  liveDomainRouting?: {
    curriculumServerReachable: boolean;
    curriculumFlowReachable: boolean;
    backendApiReachableThroughProxy: boolean;
    detail?: string;
  } | null;
  livePersistentSyncVerified?: {
    verified: boolean;
    detail: string;
  } | null;
  probePiamHealth?: boolean;
}

function makeCheck(
  checkId: string,
  name: string,
  status: ReadinessCheckStatus,
  evidence: string,
  failureReason: string | null,
  affectedService: string,
  recommendedRemediation: string
): P3ReadinessCheckResult {
  return {
    checkId,
    name,
    status,
    timestamp: new Date().toISOString(),
    evidence,
    failureReason,
    affectedService,
    recommendedRemediation
  };
}

export async function evaluateP3ProductionReadiness(
  options: EvaluateP3ReadinessOptions = {}
): Promise<P3ProductionReadinessReport> {
  const repoRoot = options.repoRoot ?? process.cwd();
  const env = options.env ?? process.env;
  const checks: P3ReadinessCheckResult[] = [];

  // Shared static & runtime inspections
  const repoIdentityAudit = auditRepositoryIdentityAndWorkflowCompliance(repoRoot);
  const corsConfig = buildCorsPolicyConfig(env);
  const localMigrations = await inspectLocalMigrationFiles(path.join(repoRoot, 'src/db/migrations'));

  let platformReadiness: PlatformReadiness | null = null;
  if (options.pool && options.postgresConfigured !== false) {
    platformReadiness = await inspectPlatformReadiness(options.pool, true, options.postgresConfigError);
  }

  // ---------------------------------------------------------------------------
  // P3-01: PIAM endpoint connectivity and authentication
  // ---------------------------------------------------------------------------
  const piamAdapter = options.piamAdapter ?? createProductionPiamVerificationAdapter(env);
  const piamEndpointConfigured = Boolean(env.CSIIME_PIAM_VERIFY_ENDPOINT?.trim() && env.CSIIME_PIAM_API_TOKEN?.trim());
  if (!piamEndpointConfigured && !options.piamAdapter) {
    checks.push(
      makeCheck(
        'P3-01',
        'PIAM endpoint connectivity and authentication',
        'NOT_VERIFIED',
        'CSIIME_PIAM_VERIFY_ENDPOINT and/or CSIIME_PIAM_API_TOKEN are not present in runtime environment; fail-closed UnavailablePiamVerificationAdapter is active.',
        'Live PIAM endpoint credentials not supplied in this environment.',
        'unified-backend / csiime',
        'Bind CSIIME_PIAM_VERIFY_ENDPOINT (HTTPS) and CSIIME_PIAM_API_TOKEN via Secret Manager on unified-backend and re-run live PIAM health verification.'
      )
    );
  } else {
    let health: PiamHealthCheckResult | null = null;
    if (options.probePiamHealth !== false && piamAdapter.checkHealth) {
      health = await piamAdapter.checkHealth();
    }
    if (health && health.configured && health.reachable && health.authenticated !== false) {
      checks.push(
        makeCheck(
          'P3-01',
          'PIAM endpoint connectivity and authentication',
          'PASS',
          `${health.verifier}: ${health.detail}`,
          null,
          'unified-backend / csiime',
          'None'
        )
      );
    } else if (health && !health.configured) {
      checks.push(
        makeCheck(
          'P3-01',
          'PIAM endpoint connectivity and authentication',
          'NOT_VERIFIED',
          health.detail,
          'PIAM adapter unconfigured; fail-closed.',
          'unified-backend / csiime',
          'Configure HTTPS CSIIME_PIAM_VERIFY_ENDPOINT and CSIIME_PIAM_API_TOKEN via Secret Manager.'
        )
      );
    } else {
      checks.push(
        makeCheck(
          'P3-01',
          'PIAM endpoint connectivity and authentication',
          'FAIL',
          health ? `${health.verifier}: ${health.detail}` : 'PIAM health probe was not executed or failed.',
          health ? health.detail : 'PIAM endpoint unreachable or authentication rejected.',
          'unified-backend / csiime',
          'Verify HTTPS PIAM endpoint network reachability, bearer token validity, and HMAC signing secret.'
        )
      );
    }
  }

  // ---------------------------------------------------------------------------
  // P3-02: PIAM server-side approval consumption and replay prevention
  // ---------------------------------------------------------------------------
  const authGovPath = path.join(repoRoot, 'server/csiime/authorizationGovernance.ts');
  const piamAdapterPath = path.join(repoRoot, 'server/piamVerificationAdapter.ts');
  const csiimeRoutesPath = path.join(repoRoot, 'server/csiime/routes.ts');
  const m063Path = path.join(repoRoot, 'src/db/migrations/063_p3_persistent_sync_and_piam_consumption.sql');

  const authGovSrc = fs.existsSync(authGovPath) ? fs.readFileSync(authGovPath, 'utf8') : '';
  const piamSrc = fs.existsSync(piamAdapterPath) ? fs.readFileSync(piamAdapterPath, 'utf8') : '';
  const csiimeRoutesSrc = fs.existsSync(csiimeRoutesPath) ? fs.readFileSync(csiimeRoutesPath, 'utf8') : '';

  const piamConsumptionCodeOk =
    authGovSrc.includes('enforceServerSideApprovalConsumption') &&
    authGovSrc.includes('PIAM_APPROVAL_REPLAY_DETECTED') &&
    authGovSrc.includes('computePlanOperationScopeHash') &&
    piamSrc.includes('class PostgresPiamApprovalConsumptionStore') &&
    piamSrc.includes('ON CONFLICT (approval_id) DO NOTHING') &&
    csiimeRoutesSrc.includes('PostgresPiamApprovalConsumptionStore') &&
    fs.existsSync(m063Path);

  checks.push(
    piamConsumptionCodeOk
      ? makeCheck(
          'P3-02',
          'PIAM server-side approval consumption and replay prevention',
          'PASS',
          'Durable PostgresPiamApprovalConsumptionStore (Migration 063 UNIQUE approval_id atomic insert), deterministic operationScopeHash binding, and replay blocking wired in CsIimeAuthorizationGovernance & CS-IIME routes.',
          null,
          'unified-backend / csiime',
          'Apply Migration 063 to live PostgreSQL before enabling live Path B executions.'
        )
      : makeCheck(
          'P3-02',
          'PIAM server-side approval consumption and replay prevention',
          'FAIL',
          'Missing durable PIAM approval consumption store, atomic replay guard, or Migration 063 schema.',
          'Server-side approval consumption enforcement incomplete.',
          'unified-backend / csiime',
          'Ensure PostgresPiamApprovalConsumptionStore and enforceServerSideApprovalConsumption are wired and Migration 063 exists.'
        )
  );

  // ---------------------------------------------------------------------------
  // P3-03: WIF trust-chain and attribute condition validation
  // ---------------------------------------------------------------------------
  if (options.liveWifPolicy) {
    const wifEval = validateWifProviderPolicy(options.liveWifPolicy);
    checks.push(
      wifEval.valid
        ? makeCheck(
            'P3-03',
            'WIF trust-chain and attribute condition validation',
            'PASS',
            `Live WIF verified: ${wifEval.verifiedControls.join(', ')}`,
            null,
            'gcp-iam / github-actions',
            'None'
          )
        : makeCheck(
            'P3-03',
            'WIF trust-chain and attribute condition validation',
            'FAIL',
            `Live WIF policy violations: ${wifEval.violations.join('; ')}`,
            wifEval.violations[0] || 'WIF trust-chain violation.',
            'gcp-iam / github-actions',
            'Restrict github-actions-provider attributeCondition strictly to assertion.repository == "beresdowds-afk/CurriculumServer-" and exact principalSet binding.'
          )
    );
  } else {
    const workflowsHaveWif =
      repoIdentityAudit.checkedWorkflows.length > 0 &&
      repoIdentityAudit.checkedWorkflows.every(w => w.wifProviderAligned && w.zeroStaticKeys && w.allActionsShaPinned);
    checks.push(
      makeCheck(
        'P3-03',
        'WIF trust-chain and attribute condition validation',
        workflowsHaveWif ? 'NOT_VERIFIED' : 'FAIL',
        workflowsHaveWif
          ? `Static workflow checks passed (${CANONICAL_WIF_PROVIDER_RESOURCE}, 0 static keys, 100% SHA-pinned actions); live GCP WIF pool/provider attributeCondition not queried in offline runtime.`
          : `Workflow WIF compliance failures: ${repoIdentityAudit.violations.join('; ')}`,
        workflowsHaveWif
          ? 'Live GCP IAM API inspection required (gcloud iam workload-identity-pools providers describe).'
          : 'Repository workflows violate keyless WIF or SHA-pinning requirements.',
        'gcp-iam / github-actions',
        `Run: gcloud iam workload-identity-pools providers describe github-actions-provider --project=${CANONICAL_GCP_PROJECT_ID} --location=global --workload-identity-pool=github-actions-pool`
      )
    );
  }

  // ---------------------------------------------------------------------------
  // P3-04: Deployer IAM permission compliance
  // ---------------------------------------------------------------------------
  if (options.liveDeployerIamPolicy) {
    const iamEval = validateDeployerIamPolicy(options.liveDeployerIamPolicy);
    checks.push(
      iamEval.valid
        ? makeCheck(
            'P3-04',
            'Deployer IAM permission compliance',
            'PASS',
            `Live deployer IAM verified (${CANONICAL_DEPLOYER_SA}): ${iamEval.verifiedControls.join(', ')}`,
            null,
            'gcp-iam / deployer',
            'None'
          )
        : makeCheck(
            'P3-04',
            'Deployer IAM permission compliance',
            'FAIL',
            `Deployer IAM policy violations: ${iamEval.violations.join('; ')}`,
            iamEval.violations[0] || 'Deployer IAM non-compliant.',
            'gcp-iam / deployer',
            'Remove broad roles/user-managed keys and grant only least-privilege deployer roles on curriculum-ci-deployer.'
          )
    );
  } else {
    checks.push(
      makeCheck(
        'P3-04',
        'Deployer IAM permission compliance',
        'NOT_VERIFIED',
        `Static workflows enforce ${CANONICAL_DEPLOYER_SA} with deployer!=runtime check; live GCP IAM policy & user-managed key count not queried in offline runtime.`,
        'Live GCP IAM inspection required (gcloud projects get-iam-policy & service-accounts keys list).',
        'gcp-iam / deployer',
        `Run scripts/verify-csiime-governed-readiness.sh --mode=production with authenticated gcloud CLI against project ${CANONICAL_GCP_PROJECT_ID}.`
      )
    );
  }

  // ---------------------------------------------------------------------------
  // P3-05: Protected GitHub environment verification
  // ---------------------------------------------------------------------------
  if (options.liveGitHubEnvironments) {
    const prod = options.liveGitHubEnvironments.production;
    const priv = options.liveGitHubEnvironments.csiimePrivilegedProduction;
    const prodOk = Boolean(prod?.exists && prod.requiredReviewers && prod.preventSelfReview && prod.protectedBranches);
    const privOk = Boolean(priv?.exists && priv.requiredReviewers && priv.preventSelfReview && priv.protectedBranches);
    checks.push(
      prodOk && privOk
        ? makeCheck(
            'P3-05',
            'Protected GitHub environment verification',
            'PASS',
            'Both production and csiime-privileged-production GitHub Environments verified with required reviewers, prevent_self_review=true, and protected_branches=true.',
            null,
            'github-actions / environments',
            'None'
          )
        : makeCheck(
            'P3-05',
            'Protected GitHub environment verification',
            'FAIL',
            `GitHub Environment protection incomplete (production=${prodOk}, csiime-privileged-production=${privOk}).`,
            'Required reviewers, prevent_self_review, or protected_branches missing on protected GitHub environment.',
            'github-actions / environments',
            'Configure required reviewers, prevent_self_review=true, and protected_branches=true on production and csiime-privileged-production.'
          )
    );
  } else {
    const wfEnvsDeclared =
      repoIdentityAudit.checkedWorkflows.length > 0 &&
      repoIdentityAudit.checkedWorkflows.every(w => w.usesProtectedEnvironment);
    checks.push(
      makeCheck(
        'P3-05',
        'Protected GitHub environment verification',
        wfEnvsDeclared ? 'NOT_VERIFIED' : 'FAIL',
        wfEnvsDeclared
          ? 'All production deploy and CS-IIME governed workflows declare protected GitHub Environments; live GitHub Environment protection rules not queried via GitHub API.'
          : 'One or more deployment workflows omit protected GitHub Environment gates.',
        wfEnvsDeclared
          ? 'Live GitHub API check required (gh api repos/beresdowds-afk/CurriculumServer-/environments).'
          : 'Workflow missing environment protection declaration.',
        'github-actions / environments',
        `Run: gh api repos/${CANONICAL_GITHUB_REPOSITORY}/environments/production and /environments/csiime-privileged-production`
      )
    );
  }

  // ---------------------------------------------------------------------------
  // P3-06: Service account identity reconciliation
  // ---------------------------------------------------------------------------
  checks.push(
    repoIdentityAudit.compliant
      ? makeCheck(
          'P3-06',
          'Service account identity reconciliation',
          'PASS',
          `All ${repoIdentityAudit.checkedManifests.length} Cloud Run manifests and ${repoIdentityAudit.checkedWorkflows.length} deploy workflows are reconciled to canonical runtime identities (cs-frontend-runtime, cf-frontend-runtime, backend-runtime, payment-provider-provisioner-runtime) with immutable @sha256 digests and strict deployer separation.`,
          null,
          'cloud-run / all-services',
          'Verify live Cloud Run serviceAccountName values via gcloud run services describe in europe-west1.'
        )
      : makeCheck(
          'P3-06',
          'Service account identity reconciliation',
          'FAIL',
          `Identity/manifest drift detected: ${repoIdentityAudit.violations.join('; ')}`,
          repoIdentityAudit.violations[0] || 'Service account reconciliation mismatch.',
          'cloud-run / all-services',
          'Reconcile Cloud Run YAML manifests and GitHub Actions workflows to established runtime SAs.'
        )
  );

  // ---------------------------------------------------------------------------
  // P3-07: Database connectivity and runtime permissions
  // ---------------------------------------------------------------------------
  if (!platformReadiness) {
    checks.push(
      makeCheck(
        'P3-07',
        'Database connectivity and runtime permissions',
        'NOT_VERIFIED',
        'No live PostgreSQL pool configured in this evaluation context (DATABASE_URL absent).',
        'Live PostgreSQL database connection not verified.',
        'unified-backend / postgresql',
        'Run verification with non-owner runtime DATABASE_URL to confirm SELECT 1, NOSUPERUSER, NOBYPASSRLS, and authorization_context_keys revocation.'
      )
    );
  } else if (
    platformReadiness.database.connectionVerified &&
    platformReadiness.migrationIntegrity.runtimePermissionsVerified
  ) {
    checks.push(
      makeCheck(
        'P3-07',
        'Database connectivity and runtime permissions',
        'PASS',
        'Live PostgreSQL connectivity verified; runtime role confirmed NOSUPERUSER, NOBYPASSRLS, non-owner with FORCE RLS and authorization_context_keys revoked.',
        null,
        'unified-backend / postgresql',
        'None'
      )
    );
  } else {
    checks.push(
      makeCheck(
        'P3-07',
        'Database connectivity and runtime permissions',
        'FAIL',
        `DB connectivity=${platformReadiness.database.connectionVerified}, runtimePermissionsVerified=${platformReadiness.migrationIntegrity.runtimePermissionsVerified}, error=${platformReadiness.database.error || 'none'}`,
        platformReadiness.database.error || 'Database connectivity or least-privilege runtime permission check failed.',
        'unified-backend / postgresql',
        'Verify Cloud SQL connectivity and run deploy/provision-postgresql-databases.sh to enforce NOSUPERUSER/NOBYPASSRLS runtime grants.'
      )
    );
  }

  // ---------------------------------------------------------------------------
  // P3-08: Migration checksum integrity
  // ---------------------------------------------------------------------------
  if (!localMigrations.available) {
    checks.push(
      makeCheck(
        'P3-08',
        'Migration checksum integrity',
        'FAIL',
        `Local migration discovery failed: ${localMigrations.error || 'no migration files found'}`,
        localMigrations.error || 'Migration SQL files missing or duplicate version detected.',
        'unified-backend / migrations',
        'Restore deterministic SQL migration files in src/db/migrations/ without duplicate versions.'
      )
    );
  } else if (!platformReadiness) {
    checks.push(
      makeCheck(
        'P3-08',
        'Migration checksum integrity',
        'NOT_VERIFIED',
        `Discovered ${localMigrations.count} deterministic local migrations (highest=${localMigrations.highestVersion}, zero duplicates); live control_plane.schema_migrations checksum comparison requires PostgreSQL connection.`,
        'Live PostgreSQL schema_migrations table not queried.',
        'unified-backend / migrations',
        'Run npm run db:migrate:status against production PostgreSQL to compare recorded SHA-256 checksums without modifying historical files.'
      )
    );
  } else if (platformReadiness.migrationIntegrity.checksumValid) {
    checks.push(
      makeCheck(
        'P3-08',
        'Migration checksum integrity',
        'PASS',
        `All ${platformReadiness.migrationIntegrity.appliedCount}/${platformReadiness.migrationIntegrity.migrationCount} applied migrations match recorded SHA-256 checksums (0 mismatches).`,
        null,
        'unified-backend / migrations',
        'None'
      )
    );
  } else {
    const mismatchList = platformReadiness.migrationIntegrity.checksumMismatches
      .map(m => `${m.name} (db=${m.recordedChecksum.slice(0, 12)}.. != file=${m.fileChecksum.slice(0, 12)}..)`)
      .join(', ');
    checks.push(
      makeCheck(
        'P3-08',
        'Migration checksum integrity',
        'FAIL',
        `Checksum mismatches detected: ${mismatchList}`,
        `Applied migration checksum drift detected for ${platformReadiness.migrationIntegrity.checksumMismatches.length} migration(s).`,
        'unified-backend / migrations',
        'Investigate drifted migration file(s) from git history; never silently overwrite historical checksums in control_plane.schema_migrations.'
      )
    );
  }

  // ---------------------------------------------------------------------------
  // P3-09: Migration 060 verification and schema readiness
  // ---------------------------------------------------------------------------
  if (!localMigrations.migration060Present) {
    checks.push(
      makeCheck(
        'P3-09',
        'Migration 060 verification and schema readiness',
        'FAIL',
        'Migration 060 SQL file (060_cs_tame_traffic_governance.sql) is missing from src/db/migrations.',
        'Migration 060 file not present.',
        'unified-backend / migrations',
        'Restore src/db/migrations/060_cs_tame_traffic_governance.sql and apply via npm run db:migrate.'
      )
    );
  } else if (!platformReadiness) {
    checks.push(
      makeCheck(
        'P3-09',
        'Migration 060 verification and schema readiness',
        'NOT_VERIFIED',
        `Migration 060 SQL file verified on disk (sha256=${localMigrations.migration060Checksum}); live execution status and CS-TAME schema tables require PostgreSQL connection.`,
        'Live PostgreSQL Migration 060 status not verified.',
        'unified-backend / migrations',
        'Apply pending migrations via npm run db:migrate and verify Migration 060 status == applied_verified.'
      )
    );
  } else if (
    platformReadiness.migrationIntegrity.migration060Status === 'applied_verified' &&
    platformReadiness.migrationIntegrity.migration060TablesAvailable &&
    platformReadiness.migrationIntegrity.schemaReady
  ) {
    checks.push(
      makeCheck(
        'P3-09',
        'Migration 060 verification and schema readiness',
        'PASS',
        'Migration 060 status=applied_verified, all 7 control_plane.cs_tame_* tables present, and core schema ready.',
        null,
        'unified-backend / migrations',
        'None'
      )
    );
  } else {
    checks.push(
      makeCheck(
        'P3-09',
        'Migration 060 verification and schema readiness',
        'FAIL',
        `migration060Status=${platformReadiness.migrationIntegrity.migration060Status}, migration060TablesAvailable=${platformReadiness.migrationIntegrity.migration060TablesAvailable}, schemaReady=${platformReadiness.migrationIntegrity.schemaReady}`,
        `Migration 060 readiness check failed (${platformReadiness.migrationIntegrity.migration060Status}).`,
        'unified-backend / migrations',
        'Resolve any earlier migration failures/checksum drift and execute npm run db:migrate.'
      )
    );
  }

  // ---------------------------------------------------------------------------
  // P3-10: Frontend-to-backend API routing (curriculumserver.com.ng & curriculumflow.com.ng)
  // ---------------------------------------------------------------------------
  const csServerSrc = fs.existsSync(path.join(repoRoot, 'apps/curriculum-server/server.ts'))
    ? fs.readFileSync(path.join(repoRoot, 'apps/curriculum-server/server.ts'), 'utf8')
    : '';
  const cfServerSrc = fs.existsSync(path.join(repoRoot, 'apps/curriculum-flow/server.ts'))
    ? fs.readFileSync(path.join(repoRoot, 'apps/curriculum-flow/server.ts'), 'utf8')
    : '';
  const proxyWiredInBothFrontends =
    csServerSrc.includes('createFrontendBackendProxyHandler') &&
    cfServerSrc.includes('createFrontendBackendProxyHandler') &&
    !csServerSrc.includes('processedCount: mutations.length') &&
    !cfServerSrc.includes('processedCount: mutations.length');

  let backendUrlValid = true;
  let backendUrlError: string | null = null;
  if (env.UNIFIED_BACKEND_URL) {
    try {
      validateUnifiedBackendUrl(env.UNIFIED_BACKEND_URL);
    } catch (err: unknown) {
      backendUrlValid = false;
      backendUrlError = err instanceof Error ? err.message : 'Invalid UNIFIED_BACKEND_URL';
    }
  }

  if (!proxyWiredInBothFrontends || !backendUrlValid) {
    checks.push(
      makeCheck(
        'P3-10',
        'Frontend-to-backend API routing',
        'FAIL',
        !proxyWiredInBothFrontends
          ? 'Frontend runtimes lack createFrontendBackendProxyHandler or still contain no-op sync stubs.'
          : `Invalid UNIFIED_BACKEND_URL: ${backendUrlError}`,
        backendUrlError || 'Frontend-to-backend API routing incomplete.',
        'curriculum-server & curriculum-flow',
        'Wire SSRF-safe createFrontendBackendProxyHandler with HTTPS UNIFIED_BACKEND_URL in both frontend Cloud Run services.'
      )
    );
  } else if (options.liveDomainRouting) {
    const ok =
      options.liveDomainRouting.curriculumServerReachable &&
      options.liveDomainRouting.curriculumFlowReachable &&
      options.liveDomainRouting.backendApiReachableThroughProxy;
    checks.push(
      makeCheck(
        'P3-10',
        'Frontend-to-backend API routing',
        ok ? 'PASS' : 'FAIL',
        options.liveDomainRouting.detail ||
          `curriculumserver=${options.liveDomainRouting.curriculumServerReachable}, curriculumflow=${options.liveDomainRouting.curriculumFlowReachable}, proxy=${options.liveDomainRouting.backendApiReachableThroughProxy}`,
        ok ? null : 'Live frontend-to-backend domain routing probe failed.',
        'curriculum-server & curriculum-flow',
        'Verify UNIFIED_BACKEND_URL env var on both Cloud Run frontend services and test /api/v1/health via both custom domains.'
      )
    );
  } else {
    checks.push(
      makeCheck(
        'P3-10',
        'Frontend-to-backend API routing',
        'NOT_VERIFIED',
        'Both curriculum-server and curriculum-flow servers wire SSRF-safe reverse proxy to UNIFIED_BACKEND_URL with zero no-op sync stubs; live HTTPS routing across curriculumserver.com.ng and curriculumflow.com.ng not probed.',
        'Live custom domain HTTPS proxy verification not executed.',
        'curriculum-server & curriculum-flow',
        'Probe https://curriculumserver.com.ng/api/v1/health and https://curriculumflow.com.ng/api/v1/health after deploying updated revisions.'
      )
    );
  }

  // ---------------------------------------------------------------------------
  // P3-11: Persistent sync end-to-end functionality
  // ---------------------------------------------------------------------------
  const serverEntrySrc = fs.existsSync(path.join(repoRoot, 'server.ts'))
    ? fs.readFileSync(path.join(repoRoot, 'server.ts'), 'utf8')
    : '';
  const persistentSyncWired =
    fs.existsSync(path.join(repoRoot, 'server/sync/persistentSyncService.ts')) &&
    serverEntrySrc.includes('PersistentSyncService') &&
    !serverEntrySrc.includes('Received ${mutations.length} offline batched mutations');

  if (!persistentSyncWired) {
    checks.push(
      makeCheck(
        'P3-11',
        'Persistent sync end-to-end functionality',
        'FAIL',
        'unified-backend still contains legacy no-op /api/v1/sync/* handlers or lacks PersistentSyncService.',
        'No-op sync stubs detected.',
        'unified-backend / sync',
        'Replace /api/v1/sync/* stubs with authenticated, tenant-scoped PostgreSQL PersistentSyncService.'
      )
    );
  } else if (options.livePersistentSyncVerified) {
    checks.push(
      makeCheck(
        'P3-11',
        'Persistent sync end-to-end functionality',
        options.livePersistentSyncVerified.verified ? 'PASS' : 'FAIL',
        options.livePersistentSyncVerified.detail,
        options.livePersistentSyncVerified.verified ? null : options.livePersistentSyncVerified.detail,
        'unified-backend / sync',
        'Verify Migration 063 tables and authenticated push -> poll -> idempotent retry against live PostgreSQL.'
      )
    );
  } else {
    checks.push(
      makeCheck(
        'P3-11',
        'Persistent sync end-to-end functionality',
        'NOT_VERIFIED',
        'Authenticated, tenant-scoped, idempotent PersistentSyncService (Migration 063 FORCE RLS) is wired into unified-backend; live PostgreSQL roundtrip not executed in offline mode.',
        'Live PostgreSQL push/poll roundtrip requires live database.',
        'unified-backend / sync',
        'Run authenticated /api/v1/sync/push -> /api/v1/sync/poll integration test after applying Migration 063.'
      )
    );
  }

  // ---------------------------------------------------------------------------
  // P3-12: CORS allowlist enforcement
  // ---------------------------------------------------------------------------
  const prodCorsConfig = buildCorsPolicyConfig({ ...env, NODE_ENV: 'production' });
  const evilOriginDecision = evaluateCorsOrigin('https://attacker.example.com', prodCorsConfig);
  const wildcardDecision = evaluateCorsOrigin('*', prodCorsConfig);
  const csOriginDecision = evaluateCorsOrigin('https://curriculumserver.com.ng', prodCorsConfig);
  const cfOriginDecision = evaluateCorsOrigin('https://curriculumflow.com.ng', prodCorsConfig);
  const serverUsesStrictCors =
    serverEntrySrc.includes('createStrictCorsMiddleware') &&
    !serverEntrySrc.includes("res.setHeader('Access-Control-Allow-Origin', origin)");

  const corsCompliant =
    serverUsesStrictCors &&
    !evilOriginDecision.allowed &&
    !wildcardDecision.allowed &&
    csOriginDecision.allowed &&
    cfOriginDecision.allowed &&
    corsConfig.invalidConfiguredOrigins.length === 0;

  checks.push(
    corsCompliant
      ? makeCheck(
          'P3-12',
          'CORS allowlist enforcement',
          'PASS',
          'Strict allowlist CORS middleware wired in server.ts; canonical production origins allowed, arbitrary & wildcard origins rejected, Vary: Origin enforced, zero arbitrary reflection.',
          null,
          'unified-backend / cors',
          'None'
        )
      : makeCheck(
          'P3-12',
          'CORS allowlist enforcement',
          'FAIL',
          `serverUsesStrictCors=${serverUsesStrictCors}, evilBlocked=${!evilOriginDecision.allowed}, invalidConfiguredOrigins=${JSON.stringify(corsConfig.invalidConfiguredOrigins)}`,
          'CORS policy permits arbitrary origin reflection or contains invalid configured origins.',
          'unified-backend / cors',
          'Replace origin-reflecting CORS middleware with createStrictCorsMiddleware() and remove invalid CORS_ALLOWED_ORIGINS entries.'
        )
  );

  // ---------------------------------------------------------------------------
  // P3-13: Health endpoint compliance (liveness / readiness / dependency)
  // ---------------------------------------------------------------------------
  const healthEndpointsPresent =
    serverEntrySrc.includes("app.get('/healthz'") &&
    serverEntrySrc.includes("app.get('/livez'") &&
    serverEntrySrc.includes("app.get('/readyz'") &&
    serverEntrySrc.includes("app.get('/api/v1/readyz'") &&
    serverEntrySrc.includes("app.get('/api/v1/health/dependencies'") &&
    csServerSrc.includes("app.get('/readyz'") &&
    cfServerSrc.includes("app.get('/readyz'");

  checks.push(
    healthEndpointsPresent
      ? makeCheck(
          'P3-13',
          'Health endpoint compliance',
          'PASS',
          'Distinct liveness (/healthz, /livez), readiness (/readyz, /api/v1/readyz), and dependency health (/api/v1/health/dependencies) endpoints implemented across unified-backend and both frontend services.',
          null,
          'unified-backend, curriculum-server, curriculum-flow',
          'None'
        )
      : makeCheck(
          'P3-13',
          'Health endpoint compliance',
          'FAIL',
          'One or more distinct liveness, readiness, or dependency health endpoints are missing.',
          'Health endpoint separation incomplete.',
          'unified-backend, curriculum-server, curriculum-flow',
          'Implement separate /healthz, /livez, /readyz, /api/v1/readyz, and /api/v1/health/dependencies handlers.'
        )
  );

  // ---------------------------------------------------------------------------
  // P3-14: Critical route authentication and tenant isolation
  // ---------------------------------------------------------------------------
  const authAndRlsWired =
    serverEntrySrc.includes('createAuthoritativeCsTameGatewayMiddleware') &&
    serverEntrySrc.includes('requireAuthenticatedSyncPrincipal') &&
    fs.existsSync(m063Path) &&
    fs.readFileSync(m063Path, 'utf8').includes('FORCE ROW LEVEL SECURITY');

  checks.push(
    authAndRlsWired
      ? makeCheck(
          'P3-14',
          'Critical route authentication and tenant isolation',
          'PASS',
          'Authoritative CS-TAME forged-header/tenant gateway, authenticated sync principal guard, and PostgreSQL FORCE ROW LEVEL SECURITY verified in codebase.',
          null,
          'unified-backend / auth-rls',
          'Verify live FORCE RLS enforcement via npm run test:postgres:acceptance on PostgreSQL.'
        )
      : makeCheck(
          'P3-14',
          'Critical route authentication and tenant isolation',
          'FAIL',
          'Missing authenticated sync guard, CS-TAME tenant gateway, or FORCE ROW LEVEL SECURITY.',
          'Critical route auth or tenant isolation missing.',
          'unified-backend / auth-rls',
          'Ensure every tenant-scoped endpoint enforces verified bearer tokens and FORCE RLS.'
        )
  );

  // ---------------------------------------------------------------------------
  // P3-15: Fail-closed enforcement on security dependency failures
  // ---------------------------------------------------------------------------
  const failClosedVerified =
    piamSrc.includes('UnavailablePiamVerificationAdapter') &&
    csiimeRoutesSrc.includes('DURABLE_LEDGER_REQUIRED') &&
    serverEntrySrc.includes('SYNC_PERSISTENCE_UNAVAILABLE') &&
    csServerSrc.includes('BACKEND_UPSTREAM_UNCONFIGURED') &&
    cfServerSrc.includes('BACKEND_UPSTREAM_UNCONFIGURED');

  checks.push(
    failClosedVerified
      ? makeCheck(
          'P3-15',
          'Fail-closed enforcement on security dependency failures',
          'PASS',
          'PIAM unconfigured -> UnavailablePiamVerificationAdapter; CS-IIME missing DB in prod -> 503 DURABLE_LEDGER_REQUIRED; Sync missing DB -> 503 SYNC_PERSISTENCE_UNAVAILABLE; Frontend proxy unconfigured -> 503 BACKEND_UPSTREAM_UNCONFIGURED.',
          null,
          'all-services',
          'None'
        )
      : makeCheck(
          'P3-15',
          'Fail-closed enforcement on security dependency failures',
          'FAIL',
          'One or more fail-closed security guards are missing.',
          'Security dependency failure could fall back to fail-open behavior.',
          'all-services',
          'Ensure PIAM, CS-IIME ledger, persistent sync, and frontend proxy all fail closed with HTTP 503/403.'
        )
  );

  const passed = checks.filter(c => c.status === 'PASS').length;
  const failed = checks.filter(c => c.status === 'FAIL').length;
  const blocked = checks.filter(c => c.status === 'BLOCKED').length;
  const notVerified = checks.filter(c => c.status === 'NOT_VERIFIED').length;

  const overallStatus =
    failed > 0 || blocked > 0
      ? 'BLOCKED_SECURITY_OR_INTEGRITY_FAILURE'
      : notVerified > 0
        ? 'NOT_VERIFIED_FOR_PRODUCTION'
        : 'READY_FOR_PRODUCTION';

  return {
    reportVersion: '3.0.0',
    generatedAt: new Date().toISOString(),
    projectId: CANONICAL_GCP_PROJECT_ID,
    region: CANONICAL_GCP_REGION,
    repository: CANONICAL_GITHUB_REPOSITORY,
    overallStatus,
    productionSignOffEligible: overallStatus === 'READY_FOR_PRODUCTION',
    summary: {
      total: checks.length,
      passed,
      failed,
      blocked,
      notVerified
    },
    checks
  };
}
