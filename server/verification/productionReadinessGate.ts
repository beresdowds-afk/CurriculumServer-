/**
 * Curriculum Server — Machine-Enforced Fail-Closed Production Readiness Gate (Phase 11).
 *
 * Independently evaluates all four readiness domains:
 *   1. Repository gates (10 checks inspected directly against the workspace)
 *   2. Infrastructure gates (13 checks — strictly fail closed without authoritative live evidence)
 *   3. Operational gates (9 checks — strictly fail closed without live operational evidence)
 *   4. Governance gates (8 checks — strictly fail closed without live PIAM/Cloud Build/ledger evidence)
 *
 * NON-BYPASSABLE SECURITY INVARIANTS:
 *   - Ignores environment variables, arbitrary flags, or override tokens.
 *   - A repository PASS NEVER becomes a live infrastructure, operational, or production PASS.
 *   - Missing, unknown, permission-denied, or blocked evidence ALWAYS fails closed.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  CANONICAL_MIGRATION_REGISTRY,
  CANONICAL_MIGRATION_REGISTRY_VERSION,
  generateF0ToF15MigrationCoverageReport
} from '../cfipre/canonicalMigrationRegistry';
import {
  ALLOWED_GOVERNED_SUBSTITUTION_KEYS,
  MANDATORY_GOVERNED_SUBSTITUTION_KEYS
} from '../csiime/cloudBuildSubmissionAdapter';
import { ShellScriptGovernanceService } from '../csiime/shellScriptGovernanceService';

export type ReadinessGateStatus =
  | 'PASS_REPOSITORY_VERIFIED'
  | 'PASS_LIVE_VERIFIED'
  | 'FAIL'
  | 'BLOCKED_LIVE_AUTHORIZATION'
  | 'BLOCKED_PREREQUISITE'
  | 'BLOCKED_TOOLING'
  | 'BLOCKED_ARCHITECTURE_DECISION'
  | 'PENDING'
  | 'NOT_APPLICABLE';

export type ProductionAcceptanceVerdict =
  | 'REPOSITORY_IMPLEMENTATION_COMPLETE'
  | 'REPOSITORY_IMPLEMENTATION_PARTIALLY_COMPLETE'
  | 'READY_FOR_GOVERNED_LIVE_COMMISSIONING'
  | 'NOT_READY';

export type GateDomain = 'repository' | 'infrastructure' | 'operational' | 'governance';

export interface ProductionReadinessGateCheck {
  readonly gateId: string;
  readonly domain: GateDomain;
  readonly name: string;
  readonly status: ReadinessGateStatus;
  readonly blocking: boolean;
  readonly detail: string;
  readonly evidence: readonly string[];
  readonly owner: string;
}

export interface ProductionReadinessGateEvaluation {
  readonly schemaVersion: '1.0.0';
  readonly evaluatedAt: string;
  readonly projectId: 'curious-subject-477114-e4';
  readonly projectNumber: '797788066041';
  readonly region: 'europe-west1';
  readonly repository: 'beresdowds-afk/CurriculumServer-';
  readonly authoritativeBranch: 'main';
  readonly bypassPermitted: false;
  readonly repositoryReady: boolean;
  readonly liveInfrastructureReady: boolean;
  readonly operationalReady: boolean;
  readonly governanceLiveReady: boolean;
  readonly productionReady: boolean;
  readonly repositoryVerdict:
    | 'REPOSITORY_IMPLEMENTATION_COMPLETE'
    | 'REPOSITORY_IMPLEMENTATION_PARTIALLY_COMPLETE';
  readonly overallProductionVerdict: ProductionAcceptanceVerdict;
  readonly summaryByStatus: Readonly<Record<ReadinessGateStatus, number>>;
  readonly summaryByDomain: Readonly<
    Record<
      GateDomain,
      {
        readonly total: number;
        readonly passedRepo: number;
        readonly passedLive: number;
        readonly failed: number;
        readonly blocked: number;
        readonly pending: number;
      }
    >
  >;
  readonly checks: readonly ProductionReadinessGateCheck[];
}

export interface LiveVerifiedEvidenceInput {
  readonly verifiedGateIds?: Readonly<Record<string, { readonly evidenceRef: string; readonly verifiedAt: string; readonly verifiedBy: string }>>;
}

const REQUIRED_PRODUCTION_READINESS_DOCS = [
  'docs/production-readiness/CURRICULUM_SERVER_PRODUCTION_READINESS_MASTER_REPORT.md',
  'docs/production-readiness/GCP_API_REQUIREMENTS_AND_ENABLEMENT_INVENTORY.md',
  'docs/production-readiness/GCP_INFRASTRUCTURE_DEPLOYMENT_PLAN.md',
  'docs/production-readiness/PRODUCTION_DEPLOYMENT_SEQUENCE.md',
  'docs/production-readiness/PRODUCTION_ACCEPTANCE_MATRIX.md',
  'docs/production-readiness/LIVE_GCP_OPERATOR_HANDOVER.md',
  'docs/production-readiness/PRODUCTION_ROLLBACK_AND_RECOVERY_RUNBOOK.md',
  'docs/production-readiness/PRODUCTION_SECURITY_AND_IAM_MATRIX.md',
  'docs/production-readiness/POSTGRESQL_17_MIGRATION_ACCEPTANCE.md',
  'docs/production-readiness/SCME_PRODUCTION_COMMISSIONING_CHECKLIST.md',
  'docs/production-readiness/UNRESOLVED_ARCHITECTURE_DECISIONS.md',
  'docs/production-readiness/72_HOUR_PRODUCTION_SOAK_TEST_PLAN.md'
] as const;

const REQUIRED_CLOUD_BUILD_CONFIGS = [
  'deploy/cloud-build/validation.cloudbuild.yaml',
  'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml',
  'deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml',
  'deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml',
  'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml',
  'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml',
  'deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml',
  'deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml',
  'deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml',
  'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
  'deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml',
  'deploy/cloud-build/deployment-triggers.yaml',
  'deploy/cloud-build/privileged-execution-triggers.yaml',
  'deploy/cloud-build/validation-triggers.yaml',
  'deploy/cloud-build/shell-script-governance-triggers.yaml'
] as const;

const REQUIRED_CLOUD_RUN_MANIFESTS = [
  'deploy/cloud-run/curriculum-server-service.yaml',
  'deploy/cloud-run/curriculum-flow-service.yaml',
  'deploy/cloud-run/unified-backend-service.yaml',
  'deploy/cloud-run/curriculum-scme-service.yaml'
] as const;

const ALL_STATUSES: readonly ReadinessGateStatus[] = [
  'PASS_REPOSITORY_VERIFIED',
  'PASS_LIVE_VERIFIED',
  'FAIL',
  'BLOCKED_LIVE_AUTHORIZATION',
  'BLOCKED_PREREQUISITE',
  'BLOCKED_TOOLING',
  'BLOCKED_ARCHITECTURE_DECISION',
  'PENDING',
  'NOT_APPLICABLE'
];

function safeReadUtf8(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function countGithubWorkflowFiles(workspaceRoot: string): number {
  const wfDir = path.join(workspaceRoot, '.github', 'workflows');
  if (!fs.existsSync(wfDir)) return 0;
  return fs
    .readdirSync(wfDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml')).length;
}

function resolveLiveGateStatus(
  gateId: string,
  defaultBlockedStatus: Exclude<ReadinessGateStatus, 'PASS_REPOSITORY_VERIFIED' | 'PASS_LIVE_VERIFIED' | 'FAIL'>,
  liveEvidence?: LiveVerifiedEvidenceInput
): { status: ReadinessGateStatus; evidenceRef: string | null } {
  const record = liveEvidence?.verifiedGateIds?.[gateId];
  if (
    record &&
    record.evidenceRef.trim().length >= 8 &&
    record.verifiedBy.trim().length >= 3 &&
    Number.isFinite(Date.parse(record.verifiedAt))
  ) {
    return {
      status: 'PASS_LIVE_VERIFIED',
      evidenceRef: `${record.evidenceRef} (verifiedBy=${record.verifiedBy} at ${record.verifiedAt})`
    };
  }
  return { status: defaultBlockedStatus, evidenceRef: null };
}

export function evaluateProductionReadinessGate(options?: {
  readonly workspaceRoot?: string;
  readonly liveEvidence?: LiveVerifiedEvidenceInput;
  readonly nowIso?: string;
}): ProductionReadinessGateEvaluation {
  const workspaceRoot = path.resolve(options?.workspaceRoot ?? process.cwd());
  const evaluatedAt = options?.nowIso ?? new Date().toISOString();
  const checks: ProductionReadinessGateCheck[] = [];

  // =========================================================================
  // 1. REPOSITORY GATES (10 checks — verified directly against workspace disk)
  // =========================================================================

  // REPO-01: Source integrity & GitHub Actions retirement
  const ghWorkflowCount = countGithubWorkflowFiles(workspaceRoot);
  const cicdVerifierExists = fs.existsSync(
    path.join(workspaceRoot, 'scripts/governance/verify-cicd-authority.ts')
  );
  checks.push({
    gateId: 'REPO-01',
    domain: 'repository',
    name: 'Source integrity & sole Cloud Build authority (zero GitHub Actions workflows)',
    status: ghWorkflowCount === 0 && cicdVerifierExists ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    blocking: true,
    detail:
      ghWorkflowCount === 0 && cicdVerifierExists
        ? '0 executable .github/workflows files present; verify-cicd-authority.ts active.'
        : `Found ${ghWorkflowCount} .github/workflows file(s) or missing verify-cicd-authority.ts.`,
    evidence: ['scripts/governance/verify-cicd-authority.ts'],
    owner: 'DevSecOps'
  });

  // REPO-02: Build & test script completeness in package.json
  const pkgRaw = safeReadUtf8(path.join(workspaceRoot, 'package.json'));
  const pkgScripts = pkgRaw ? (JSON.parse(pkgRaw) as { scripts?: Record<string, string> }).scripts ?? {} : {};
  const requiredScripts = [
    'build',
    'build:all',
    'typecheck',
    'lint:eslint',
    'verify:cicd-authority',
    'test:migrations:static',
    'test:postgres:acceptance',
    'test:cloudbuild:connectivity',
    'test:scme'
  ];
  const missingScripts = requiredScripts.filter((s) => !pkgScripts[s]);
  checks.push({
    gateId: 'REPO-02',
    domain: 'repository',
    name: 'Build, typecheck, lint & verification scripts complete',
    status: missingScripts.length === 0 ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    blocking: true,
    detail:
      missingScripts.length === 0
        ? `All ${requiredScripts.length} authoritative build and verification scripts declared in package.json.`
        : `Missing package.json scripts: ${missingScripts.join(', ')}.`,
    evidence: ['package.json'],
    owner: 'Platform Engineering'
  });

  // REPO-03: Canonical Migration Registry (001–090) & version 2026.12.20-m090
  const migReport = generateF0ToF15MigrationCoverageReport(workspaceRoot);
  const contiguous = CANONICAL_MIGRATION_REGISTRY.every((m, idx) => m.version === idx + 1);
  const migOk =
    CANONICAL_MIGRATION_REGISTRY_VERSION === '2026.12.20-m090' &&
    migReport.totalDiskMigrations === 90 &&
    migReport.totalRegistryMigrations === 90 &&
    migReport.unregisteredDiskFiles.length === 0 &&
    migReport.missingRegistryFiles.length === 0 &&
    migReport.allValid &&
    contiguous;
  checks.push({
    gateId: 'REPO-03',
    domain: 'repository',
    name: 'Canonical migration registry consistency (001–090, v2026.12.20-m090)',
    status: migOk ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    blocking: true,
    detail: migOk
      ? `Version ${CANONICAL_MIGRATION_REGISTRY_VERSION}: 90/90 contiguous SQL migrations verified on disk with zero drift.`
      : `Migration registry mismatch (version=${CANONICAL_MIGRATION_REGISTRY_VERSION}, disk=${migReport.totalDiskMigrations}, registry=${migReport.totalRegistryMigrations}, contiguous=${contiguous}).`,
    evidence: [
      'packages/shared-types/src/canonicalMigrationRegistry.ts',
      'server/cfipre/canonicalMigrationRegistry.ts'
    ],
    owner: 'Database Engineering'
  });

  // REPO-04: Shell Script Governance 18/18 SHA-256 baseline integrity
  const shellGov = new ShellScriptGovernanceService({ workspaceRoot });
  let shellInvOk = false;
  let shellDetail = '';
  try {
    const inv = shellGov.inspectInventory();
    shellInvOk =
      inv.totalScripts >= 18 &&
      inv.unclassifiedScripts.length === 0 &&
      inv.driftedScripts.length === 0 &&
      inv.missingBaselineScripts.length === 0;
    shellDetail = shellInvOk
      ? `${inv.classifiedScripts}/${inv.totalScripts} shell scripts verified against SHA-256 baseline with 0 unclassified and 0 drifted.`
      : `Shell baseline failure: unclassified=${inv.unclassifiedScripts.length}, drifted=${inv.driftedScripts.length}, missing=${inv.missingBaselineScripts.length}.`;
  } catch (err) {
    shellDetail = err instanceof Error ? err.message : 'Shell governance inventory inspection failed.';
  }
  checks.push({
    gateId: 'REPO-04',
    domain: 'repository',
    name: 'Shell Script Governance SHA-256 baseline integrity',
    status: shellInvOk ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    blocking: true,
    detail: shellDetail,
    evidence: [
      'scripts/governance/reviewed-script-baseline.json',
      'server/csiime/shellScriptGovernanceService.ts'
    ],
    owner: 'Security & DevSecOps'
  });

  // REPO-05: Cloud Build configs & trigger specifications
  const missingCbFiles = REQUIRED_CLOUD_BUILD_CONFIGS.filter(
    (rel) => !fs.existsSync(path.join(workspaceRoot, rel))
  );
  const deployTriggersRaw = safeReadUtf8(path.join(workspaceRoot, 'deploy/cloud-build/deployment-triggers.yaml')) ?? '';
  const privTriggersRaw = safeReadUtf8(path.join(workspaceRoot, 'deploy/cloud-build/privileged-execution-triggers.yaml')) ?? '';
  const triggerContractsOk =
    missingCbFiles.length === 0 &&
    deployTriggersRaw.includes('curriculum-server-deploy') &&
    deployTriggersRaw.includes('curriculum-flow-deploy') &&
    deployTriggersRaw.includes('unified-backend-deploy') &&
    deployTriggersRaw.includes('curriculum-scme-deploy') &&
    deployTriggersRaw.includes('curriculum-ci-deployer') &&
    deployTriggersRaw.includes('BLOCKED_PREREQUISITES_NOT_SATISFIED') &&
    privTriggersRaw.includes('approvalRequired: true');
  checks.push({
    gateId: 'REPO-05',
    domain: 'repository',
    name: 'Cloud Build pipeline definitions and trigger governance contracts',
    status: triggerContractsOk ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    blocking: true,
    detail: triggerContractsOk
      ? `All ${REQUIRED_CLOUD_BUILD_CONFIGS.length} Cloud Build configs/triggers present; 4 app triggers bound to curriculum-ci-deployer; privileged triggers enforce approvalRequired=true; provisioning-agent remains blocked.`
      : `Cloud Build config validation failed (missing=${missingCbFiles.join(', ') || 'none'}).`,
    evidence: [
      'deploy/cloud-build/deployment-triggers.yaml',
      'deploy/cloud-build/privileged-execution-triggers.yaml'
    ],
    owner: 'DevSecOps'
  });

  // REPO-06: Cloud Build 21-key substitution binding enforcement
  const subKeysOk =
    ALLOWED_GOVERNED_SUBSTITUTION_KEYS.size === 21 &&
    MANDATORY_GOVERNED_SUBSTITUTION_KEYS.length === 15 &&
    ALLOWED_GOVERNED_SUBSTITUTION_KEYS.has('_OPERATION') &&
    ALLOWED_GOVERNED_SUBSTITUTION_KEYS.has('_DB_PROVIDER') &&
    ALLOWED_GOVERNED_SUBSTITUTION_KEYS.has('_ADOPT_BEFORE_CREATE_VERIFIED') &&
    ALLOWED_GOVERNED_SUBSTITUTION_KEYS.has('_INFRASTRUCTURE_PLAN_SHA256') &&
    ALLOWED_GOVERNED_SUBSTITUTION_KEYS.has('_CAPABILITY_ID');
  checks.push({
    gateId: 'REPO-06',
    domain: 'repository',
    name: 'Cloud Build 21-key substitution contract binding & tamper protection',
    status: subKeysOk ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    blocking: true,
    detail: subKeysOk
      ? 'All 21 governed Cloud Build substitution keys (15 mandatory + 6 contract-bound optional) enforced fail-closed before Cloud Build API calls.'
      : 'Governed substitution allowlist or mandatory key contract incomplete.',
    evidence: ['server/csiime/cloudBuildSubmissionAdapter.ts'],
    owner: 'Security Engineering'
  });

  // REPO-07: Cloud Run manifests valid & internal ingress strictly preserved
  const missingRunFiles = REQUIRED_CLOUD_RUN_MANIFESTS.filter(
    (rel) => !fs.existsSync(path.join(workspaceRoot, rel))
  );
  const backendManifest = safeReadUtf8(path.join(workspaceRoot, 'deploy/cloud-run/unified-backend-service.yaml')) ?? '';
  const scmeManifest = safeReadUtf8(path.join(workspaceRoot, 'deploy/cloud-run/curriculum-scme-service.yaml')) ?? '';
  const internalIngressPreserved =
    missingRunFiles.length === 0 &&
    backendManifest.includes('run.googleapis.com/ingress: internal') &&
    backendManifest.includes('DATABASE_PROVIDER') &&
    backendManifest.includes('supabase_postgres') &&
    scmeManifest.includes('run.googleapis.com/ingress: internal') &&
    scmeManifest.includes('SCME_STANDALONE_MODE');
  checks.push({
    gateId: 'REPO-07',
    domain: 'repository',
    name: 'Cloud Run service manifests & internal-ingress security boundary',
    status: internalIngressPreserved ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    blocking: true,
    detail: internalIngressPreserved
      ? 'All 4 core Cloud Run service manifests present; unified-backend and curriculum-scme strictly preserve run.googleapis.com/ingress: internal; central DB remains Supabase PostgreSQL.'
      : 'Cloud Run service manifest missing or internal ingress boundary weakened.',
    evidence: [...REQUIRED_CLOUD_RUN_MANIFESTS],
    owner: 'Cloud Infrastructure'
  });

  // REPO-08: SCME deployment hard gate preserved closed
  const scmeCb = safeReadUtf8(path.join(workspaceRoot, 'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml')) ?? '';
  const scmeGateClosed =
    scmeCb.includes("_SCME_COMMISSIONING_APPROVED: 'false'") ||
    scmeCb.includes('_SCME_COMMISSIONING_APPROVED: "false"');
  const scmeDeployDisabled =
    scmeCb.includes("_EXECUTE_DEPLOY: 'false'") || scmeCb.includes('_EXECUTE_DEPLOY: "false"');
  checks.push({
    gateId: 'REPO-08',
    domain: 'repository',
    name: 'SCME commissioning deployment gate remains fail-closed',
    status: scmeGateClosed && scmeDeployDisabled ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    blocking: true,
    detail:
      scmeGateClosed && scmeDeployDisabled
        ? 'deploy-curriculum-scme.cloudbuild.yaml keeps _SCME_COMMISSIONING_APPROVED=false and _EXECUTE_DEPLOY=false until ADR and commissioning prerequisites pass.'
        : 'SCME deployment gate is not fail-closed in deploy-curriculum-scme.cloudbuild.yaml.',
    evidence: [
      'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml',
      'server/scme/scmeCommissioningGate.ts'
    ],
    owner: 'Security Architecture'
  });

  // REPO-09: Machine-readable GCP API & infrastructure dependency inventories present & honest
  const apiInvRaw = safeReadUtf8(path.join(workspaceRoot, 'docs/production-readiness/gcp-api-inventory.json'));
  const depInvRaw = safeReadUtf8(path.join(workspaceRoot, 'docs/production-readiness/infrastructure-dependency-inventory.json'));
  let inventoriesValid = false;
  if (apiInvRaw && depInvRaw) {
    try {
      const apiInv = JSON.parse(apiInvRaw) as { apis?: Array<{ liveEnablementStatus?: string; liveFunctionalStatus?: string }> };
      const depInv = JSON.parse(depInvRaw) as { resources?: unknown[] };
      const hasFalseLiveClaim = (apiInv.apis ?? []).some(
        (a) => a.liveEnablementStatus === 'LIVE_ENABLED_VERIFIED' || a.liveFunctionalStatus === 'LIVE_FUNCTIONAL_VERIFIED'
      );
      inventoriesValid =
        Array.isArray(apiInv.apis) &&
        apiInv.apis.length >= 12 &&
        Array.isArray(depInv.resources) &&
        depInv.resources.length >= 10 &&
        !hasFalseLiveClaim;
    } catch {
      inventoriesValid = false;
    }
  }
  checks.push({
    gateId: 'REPO-09',
    domain: 'repository',
    name: 'Machine-readable GCP API and infrastructure dependency inventories',
    status: inventoriesValid ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    blocking: true,
    detail: inventoriesValid
      ? 'gcp-api-inventory.json and infrastructure-dependency-inventory.json parsed cleanly with zero unverified live claims.'
      : 'Machine-readable API/dependency inventory missing, malformed, or makes unverified live claims.',
    evidence: [
      'docs/production-readiness/gcp-api-inventory.json',
      'docs/production-readiness/infrastructure-dependency-inventory.json'
    ],
    owner: 'Platform Engineering'
  });

  // REPO-10: Production readiness documentation package (12 authoritative docs)
  const missingDocs = REQUIRED_PRODUCTION_READINESS_DOCS.filter(
    (rel) => !fs.existsSync(path.join(workspaceRoot, rel))
  );
  checks.push({
    gateId: 'REPO-10',
    domain: 'repository',
    name: 'Production readiness documentation & live handover completeness (12 docs)',
    status: missingDocs.length === 0 ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    blocking: true,
    detail:
      missingDocs.length === 0
        ? 'All 12 required docs/production-readiness/*.md deliverables are present.'
        : `Missing production readiness docs: ${missingDocs.join(', ')}.`,
    evidence: [...REQUIRED_PRODUCTION_READINESS_DOCS],
    owner: 'Release Engineering'
  });

  // =========================================================================
  // 2. INFRASTRUCTURE GATES (13 checks — fail closed without live GCP evidence)
  // =========================================================================
  const infraSpecs: readonly {
    gateId: string;
    name: string;
    defaultStatus: Exclude<ReadinessGateStatus, 'PASS_REPOSITORY_VERIFIED' | 'PASS_LIVE_VERIFIED' | 'FAIL'>;
    detail: string;
    owner: string;
  }[] = [
    {
      gateId: 'INFRA-01',
      name: 'Required GCP APIs live enablement & functional verification',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Live GCP Service Usage inspection not executed from AI Studio; run scripts/gcp-acceptance/verify-live-gcp-readonly.ts in authorized GCP environment.',
      owner: 'GCP Operations'
    },
    {
      gateId: 'INFRA-02',
      name: 'Least-privilege IAM policy & zero broad roles live audit',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Live IAM policy inspection requires authorized GCP project read access.',
      owner: 'Security & IAM'
    },
    {
      gateId: 'INFRA-03',
      name: 'Runtime & CI service identities verified live (no static keys)',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Live verification of cs-frontend-runtime, cf-frontend-runtime, backend-runtime, scme-runtime, curriculum-ci-deployer, scme-build-validator pending.',
      owner: 'Security & IAM'
    },
    {
      gateId: 'INFRA-04',
      name: 'Artifact Registry curriculum-registry repositories & immutable image digests',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Live Artifact Registry repository inspection and signed digest publishing pending Cloud Build execution.',
      owner: 'DevSecOps'
    },
    {
      gateId: 'INFRA-05',
      name: 'Core Cloud Run services (curriculum-server, curriculum-flow, unified-backend, curriculum-scme)',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Core Cloud Run services require governed live Cloud Build rollout and independent read-back verification.',
      owner: 'Cloud Infrastructure'
    },
    {
      gateId: 'INFRA-06',
      name: 'Provisioning Cloud Run Jobs & curriculum-provisioning-agent runtime contracts',
      defaultStatus: 'BLOCKED_PREREQUISITE',
      detail: 'Standalone entrypoints, Dockerfiles, and Cloud Run Job manifests for provisioning-agent, project-factory, infrastructure-deployer, and domain-manager await engineering contract approval.',
      owner: 'Provisioning Engineering'
    },
    {
      gateId: 'INFRA-07',
      name: 'Cloud Workflows provisioning orchestration definitions',
      defaultStatus: 'BLOCKED_PREREQUISITE',
      detail: '0 .workflows.yaml files in repository; blocked until the 4 provisioning component contracts are ratified.',
      owner: 'Provisioning Engineering'
    },
    {
      gateId: 'INFRA-08',
      name: 'Secret Manager bindings & runtime secret consumption (incl. curriculum-control-plane-secret)',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Live IAM accessor verification and authenticated runtime hydration of Secret Manager versions pending live commissioning.',
      owner: 'Security & SCME'
    },
    {
      gateId: 'INFRA-09',
      name: 'Cloud KMS key rings & cryptographic signing/vault key access',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Live Cloud KMS audit-signing and SCME master-key IAM verification pending live commissioning.',
      owner: 'Security & SCME'
    },
    {
      gateId: 'INFRA-10',
      name: 'VPC networking, egress restrictions & private service access',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Live VPC connector / Direct VPC egress configuration for internal services pending GCP Networking execution.',
      owner: 'GCP Networking'
    },
    {
      gateId: 'INFRA-11',
      name: 'Custom domains (curriculumserver.com.ng, curriculumflow.com.ng) & managed TLS',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Live domain mapping, DNS record, and TLS certificate verification pending authorized inspection.',
      owner: 'GCP Networking'
    },
    {
      gateId: 'INFRA-12',
      name: 'Live PostgreSQL 17 migration replay (001–090), RLS verification & SCME DB ADR',
      defaultStatus: 'BLOCKED_TOOLING',
      detail: 'Docker/psql unavailable in AI Studio workspace; live PG17 replay must run on Cloud Build worker and standalone SCME DB provider awaits Architecture ADR (BLOCKED_ARCHITECTURE_DECISION).',
      owner: 'Database & Architecture Governance'
    },
    {
      gateId: 'INFRA-13',
      name: 'Private internal-ingress connectivity verification (unified-backend & curriculum-scme)',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Private Cloud Build worker pool or VPC probe execution required while preserving --ingress=internal.',
      owner: 'GCP Networking & SRE'
    }
  ];

  for (const spec of infraSpecs) {
    const resolved = resolveLiveGateStatus(spec.gateId, spec.defaultStatus, options?.liveEvidence);
    checks.push({
      gateId: spec.gateId,
      domain: 'infrastructure',
      name: spec.name,
      status: resolved.status,
      blocking: true,
      detail: resolved.evidenceRef ? `Live verified: ${resolved.evidenceRef}` : spec.detail,
      evidence: resolved.evidenceRef ? [resolved.evidenceRef] : [],
      owner: spec.owner
    });
  }

  // =========================================================================
  // 3. OPERATIONAL GATES (9 checks — fail closed without live evidence)
  // =========================================================================
  const opsSpecs: readonly { gateId: string; name: string; owner: string }[] = [
    { gateId: 'OPS-01', name: 'Cloud Monitoring dashboards & SLO metrics active live', owner: 'SRE' },
    { gateId: 'OPS-02', name: 'Production alerting policies & notification channels verified', owner: 'SRE' },
    { gateId: 'OPS-03', name: 'Automated database backup schedule confirmed live', owner: 'Database Ops' },
    { gateId: 'OPS-04', name: 'Isolated backup & PITR restore drill completed with RPO/RTO metrics', owner: 'Database Ops' },
    { gateId: 'OPS-05', name: 'Cloud Run revision traffic-rollback drill verified live', owner: 'Release Engineering' },
    { gateId: 'OPS-06', name: 'Incident response escalation & severity playbook signed off', owner: 'SRE' },
    { gateId: 'OPS-07', name: '24/7 on-call ownership & rotation confirmed', owner: 'Engineering Leadership' },
    { gateId: 'OPS-08', name: 'Formal human production deployment approval recorded', owner: 'Release Authority' },
    { gateId: 'OPS-09', name: '72-hour continuous production soak test completed with zero P0/P1 anomalies', owner: 'SRE' }
  ];

  for (const spec of opsSpecs) {
    const resolved = resolveLiveGateStatus(spec.gateId, 'BLOCKED_LIVE_AUTHORIZATION', options?.liveEvidence);
    checks.push({
      gateId: spec.gateId,
      domain: 'operational',
      name: spec.name,
      status: resolved.status,
      blocking: true,
      detail: resolved.evidenceRef
        ? `Live verified: ${resolved.evidenceRef}`
        : 'Live operational acceptance evidence not yet recorded.',
      evidence: resolved.evidenceRef ? [resolved.evidenceRef] : [],
      owner: spec.owner
    });
  }

  // =========================================================================
  // 4. GOVERNANCE GATES (8 checks — fail closed without live/ADR evidence)
  // =========================================================================
  const govSpecs: readonly {
    gateId: string;
    name: string;
    defaultStatus: Exclude<ReadinessGateStatus, 'PASS_REPOSITORY_VERIFIED' | 'PASS_LIVE_VERIFIED' | 'FAIL'>;
    detail: string;
    owner: string;
  }[] = [
    {
      gateId: 'GOV-01',
      name: 'Standalone curriculum-scme database architecture ADR ratified',
      defaultStatus: 'BLOCKED_ARCHITECTURE_DECISION',
      detail: 'Formal ADR required deciding Option A (Supabase SCME with approved secrets) vs Option B (ratified Cloud SQL curriculum_scme exception).',
      owner: 'Architecture Governance'
    },
    {
      gateId: 'GOV-02',
      name: 'Live independent PIAM endpoint handshake & signature verification',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Mocked PIAM tests pass; live external PIAM endpoint verification pending authorized staging/prod connectivity.',
      owner: 'Security & PIAM'
    },
    {
      gateId: 'GOV-03',
      name: 'Live CS-IIME governed execution authorization & single-use lease test',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Requires authorized live non-production Cloud Build execution under CS-IIME + PIAM.',
      owner: 'Platform Governance'
    },
    {
      gateId: 'GOV-04',
      name: 'Live Shell Governance reviewed approval & Cloud Build single-script execution',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Repository enforcement verified; live Cloud Build controlled-execution run pending.',
      owner: 'DevSecOps'
    },
    {
      gateId: 'GOV-05',
      name: 'Human approval records captured for privileged production operations',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Mandatory human approval records required before production commissioning.',
      owner: 'Release Authority'
    },
    {
      gateId: 'GOV-06',
      name: 'Live Cloud Build trigger approvalConfig.approvalRequired=true verification',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Live Cloud Build trigger list & protection inspection pending GCP read access.',
      owner: 'DevSecOps'
    },
    {
      gateId: 'GOV-07',
      name: 'Durable PostgreSQL CS-IIME execution ledger & tamper-evident hash chain live',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Durable PG ledger code verified; live Cloud SQL / Supabase persistence verification pending.',
      owner: 'Platform Engineering'
    },
    {
      gateId: 'GOV-08',
      name: 'Independent post-execution verification & reversible rollback evidence captured',
      defaultStatus: 'BLOCKED_LIVE_AUTHORIZATION',
      detail: 'Disposable non-production resource create -> independent GET verify -> rollback drill pending live GCP authorization.',
      owner: 'SRE & Platform Governance'
    }
  ];

  for (const spec of govSpecs) {
    const resolved = resolveLiveGateStatus(spec.gateId, spec.defaultStatus, options?.liveEvidence);
    checks.push({
      gateId: spec.gateId,
      domain: 'governance',
      name: spec.name,
      status: resolved.status,
      blocking: true,
      detail: resolved.evidenceRef ? `Live verified: ${resolved.evidenceRef}` : spec.detail,
      evidence: resolved.evidenceRef ? [resolved.evidenceRef] : [],
      owner: spec.owner
    });
  }

  // Aggregate status & domain summaries
  const summaryByStatus = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0])) as Record<ReadinessGateStatus, number>;
  for (const check of checks) {
    summaryByStatus[check.status] += 1;
  }

  const domains: readonly GateDomain[] = ['repository', 'infrastructure', 'operational', 'governance'];
  const summaryByDomain = Object.fromEntries(
    domains.map((domain) => {
      const domainChecks = checks.filter((c) => c.domain === domain);
      return [
        domain,
        {
          total: domainChecks.length,
          passedRepo: domainChecks.filter((c) => c.status === 'PASS_REPOSITORY_VERIFIED').length,
          passedLive: domainChecks.filter((c) => c.status === 'PASS_LIVE_VERIFIED').length,
          failed: domainChecks.filter((c) => c.status === 'FAIL').length,
          blocked: domainChecks.filter((c) => c.status.startsWith('BLOCKED_')).length,
          pending: domainChecks.filter((c) => c.status === 'PENDING').length
        }
      ];
    })
  ) as ProductionReadinessGateEvaluation['summaryByDomain'];

  const repositoryReady =
    summaryByDomain.repository.failed === 0 &&
    summaryByDomain.repository.blocked === 0 &&
    summaryByDomain.repository.pending === 0 &&
    summaryByDomain.repository.passedRepo === summaryByDomain.repository.total;

  const liveInfrastructureReady =
    summaryByDomain.infrastructure.passedLive === summaryByDomain.infrastructure.total;
  const operationalReady =
    summaryByDomain.operational.passedLive === summaryByDomain.operational.total;
  const governanceLiveReady =
    summaryByDomain.governance.passedLive === summaryByDomain.governance.total;

  const productionReady =
    repositoryReady && liveInfrastructureReady && operationalReady && governanceLiveReady;

  const repositoryVerdict: ProductionReadinessGateEvaluation['repositoryVerdict'] = repositoryReady
    ? 'REPOSITORY_IMPLEMENTATION_COMPLETE'
    : 'REPOSITORY_IMPLEMENTATION_PARTIALLY_COMPLETE';

  // Overall production verdict NEVER claims production readiness without live evidence.
  // When repository is 100% complete but live GCP/ADR/prerequisite gates remain open,
  // overallProductionVerdict remains strictly `NOT_READY` (honest fail-closed posture).
  const overallProductionVerdict: ProductionAcceptanceVerdict = productionReady
    ? 'READY_FOR_GOVERNED_LIVE_COMMISSIONING'
    : 'NOT_READY';

  return {
    schemaVersion: '1.0.0',
    evaluatedAt,
    projectId: 'curious-subject-477114-e4',
    projectNumber: '797788066041',
    region: 'europe-west1',
    repository: 'beresdowds-afk/CurriculumServer-',
    authoritativeBranch: 'main',
    bypassPermitted: false,
    repositoryReady,
    liveInfrastructureReady,
    operationalReady,
    governanceLiveReady,
    productionReady,
    repositoryVerdict,
    overallProductionVerdict,
    summaryByStatus,
    summaryByDomain,
    checks
  };
}
