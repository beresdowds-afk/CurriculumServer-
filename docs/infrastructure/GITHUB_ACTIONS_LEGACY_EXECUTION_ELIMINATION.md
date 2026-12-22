# Curriculum Server — Legacy GitHub Actions Execution Elimination Report

**Document Status:** Authoritative Elimination Record (WP2 / WP9 / WP10)  
**Repository:** `beresdowds-afk/CurriculumServer-`  
**Sole Authoritative CI/CD Platform:** Google Cloud Build  
**GitHub Role:** Source-code storage, version control, pull requests, and change history ONLY  

---

## 1. Mission & Scope

Deleting eight `.github/workflows/*.yml` files in retirement commit `4de6012f0af03d6e605b0e2b084bf2b719361cd3` was necessary but insufficient while application code, API routes, worker scripts, PIAM CLIs, environment templates, and IAM registries still contained active GitHub Actions dispatch logic.

Work Package 2 permanently eliminated every residual runtime, script, route, credential, and governance dependency on GitHub Actions execution across the entire repository.

---

## 2. Complete Inventory of Eliminated Legacy Artifacts

### 2.1 Deleted GitHub Actions Workflows (8 of 8 Permanently Removed)

| # | Deleted Workflow File | Authoritative Cloud Build Replacement | Status |
|---|---|---|---|
| 1 | `.github/workflows/ci.yml` | `deploy/cloud-build/validation.cloudbuild.yaml` (`curriculum-pr-validation`, `curriculum-main-validation`, `curriculum-manual-validation`) | **DELETED & ENFORCED** |
| 2 | `.github/workflows/deploy-curriculum-server.yml` | `deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml` (`curriculum-server-deploy`) | **DELETED & ENFORCED** |
| 3 | `.github/workflows/deploy-curriculum-flow.yml` | `deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml` (`curriculum-flow-deploy`) | **DELETED & ENFORCED** |
| 4 | `.github/workflows/deploy-unified-backend.yml` | `deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml` (`unified-backend-deploy`) | **DELETED & ENFORCED** |
| 5 | `.github/workflows/deploy-curriculum-scme.yml` | `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` (`curriculum-scme-deploy`) | **DELETED & ENFORCED** |
| 6 | `.github/workflows/csiime-governed-execution.yml` | `deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml` (`curriculum-csiime-governed-execution`) & `deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml` (`curriculum-csiime-destructive-decommission`) | **DELETED & ENFORCED** |
| 7 | `.github/workflows/piam-human-in-the-loop.yml` | `deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml` (`curriculum-piam-governance-coordination`) | **DELETED & ENFORCED** |
| 8 | `.github/workflows/provision-postgresql-databases.yml` | `deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml` (`curriculum-provision-postgresql-databases`) | **DELETED & ENFORCED** |

Additional `.github/` hygiene verified:
- Zero reusable workflows (`workflow_call` / `workflow_dispatch`) under `.github/`.
- Zero composite GitHub Actions (`action.yml`, `action.yaml`, or `.github/actions/*`).
- Zero competing CI/CD execution configs (`.gitlab-ci.yml`, `.circleci/config.yml`, `Jenkinsfile`, `azure-pipelines.yml`, `bitbucket-pipelines.yml`, `.travis.yml`, `.drone.yml`, `buildspec.yml`).

### 2.2 Deleted & Refactored Application / Runtime Artifacts

| Legacy Artifact / Symbol | Action Taken | Replacement / Fail-Closed Enforcement |
|---|---|---|
| `server/csiime/githubActionsAdapter.ts` (`GitHubActionsExecutionAdapter`, `FetchGitHubApiClient`) | **PERMANENTLY DELETED** | `server/csiime/cloudBuildExecutionAdapter.ts` (`CloudBuildExecutionAdapter`, `FetchCloudBuildApiClient`) |
| `packages/shared-types/src/csiime.ts` (`providerId: 'github_actions'`) | **REPLACED** | `CsIimeProviderId` uses `'cloud_build'`; `CsIimeResourceType` uses `'cloud_build_run'`; added `'CLOUD_BUILD_GOVERNED_EXECUTION'` and 12-field `CsIimeCloudBuildExecutionContractEnvelope` |
| `server/csiime/executionEngine.ts` (Path B `github_actions` execution) | **REMOVED & BLOCKED** | Wired exclusively to `CloudBuildExecutionAdapter`; any plan step requesting `'github_actions'` fails closed with `LEGACY_EXECUTION_PLATFORM_RETIRED` (HTTP 410) |
| `server/csiime/routes.ts` — 6 legacy `/api/v1/csiime/github/*` endpoints | **RETIRED WITH HTTP 410 GONE** | All 6 routes (`POST /github/dispatch`, `GET /github/runs/:dispatchId`, `POST /github/runs/:dispatchId/environment-approval`, `POST /github/runs/:dispatchId/claim`, `POST /github/runs/:dispatchId/reconcile`, `POST /github/runs/:dispatchId/cancel`) return HTTP `410` with `{ error: 'GITHUB_ACTIONS_EXECUTION_RETIRED', code: 'GITHUB_ACTIONS_EXECUTION_RETIRED', authoritativePlatform: 'GOOGLE_CLOUD_BUILD' }`. `isWorkerEndpoint()` strictly permits ONLY `/contracts/:contractId` and `/cloud-build/runs/:dispatchId/(claim|reconcile)`. |
| `scripts/csiime-worker/governed-worker.mjs` (`github_actions` fallback) | **REMOVED & BLOCKED** | Enforces `'cloud_build'` exclusively; throws `GITHUB_ACTIONS_EXECUTION_RETIRED` if `executionPlatform === 'github_actions'` or `GITHUB_ACTIONS=true`; calls `/api/v1/csiime/cloud-build/runs/:dispatchId/(claim|reconcile)` only |
| `scripts/piam-governance/governance.mjs` & `cli.mjs` (GitHub Actions preflight/env commands) | **RETIRED & BLOCKED** | Permanently rejects GitHub Actions preflight/environment commands with `GITHUB_ACTIONS_EXECUTION_RETIRED`; enforces Google Cloud Build preflight and trigger protection checks |
| `.env.example` (`GITHUB_ACTIONS_DISPATCH_TOKEN=`) | **REMOVED** | Replaced with `CLOUD_BUILD_PROJECT_ID`, `CLOUD_BUILD_REGION`, `CLOUD_BUILD_REPOSITORY` |
| `scripts/verify-csiime-governed-readiness.sh` (Section J) | **UPDATED & RE-BASELINED** | Asserts presence of `server/csiime/cloudBuildExecutionAdapter.ts` and absence of `server/csiime/githubActionsAdapter.ts`; SHA-256 baseline updated in `scripts/governance/reviewed-script-baseline.json` and `scripts/governance/shell-script-control-registry.tsv` |
| `server/csiime/iamSpecificationRegistry.ts` (`iam-ci-wif-federation-trust`) | **RECLASSIFIED TO RETIRED** | Reclassified from active CI trust to `RETIRED_LEGACY_WIF_PENDING_LIVE_CLEANUP` (`temporary`) with operator revocation commands; `validateIamSpecificationRegistry()` fails if any active non-retired `github-actions-pool` WIF binding exists |
| `server/security/identityAndWifGovernance.ts` | **RECONCILED** | Enforces absence of `server/csiime/githubActionsAdapter.ts`, presence of `server/csiime/cloudBuildExecutionAdapter.ts`, `GITHUB_ACTIONS_WIF_RETIREMENT_STATUS`, and `CANONICAL_VALIDATION_SA` (`scme-build-validator`) |

---

## 3. Immutable SQL Migration 059 Compatibility Note

Historical SQL migrations `src/db/migrations/001_*.sql` through `090_*.sql` are **immutable production records** and were **not modified**.

Specifically, Migration `059` created table `cs_iime_github_workflow_runs` and `CHECK` constraints containing enum literals `GITHUB_GOVERNED_EXECUTION` and `GITHUB_APPROVAL_PENDING`. To guarantee zero schema drift and zero breakage against live PostgreSQL 17 databases:
- Repository persistence code retains the SQL table/column mapping solely as an internal database storage compatibility layer.
- At the application, API, contract, worker, execution adapter, and audit layers, execution is **100% `GOOGLE_CLOUD_BUILD`** (`providerId: 'cloud_build'`, `targetExecutionPlatform: 'GOOGLE_CLOUD_BUILD'`, `executionPath: 'CLOUD_BUILD_GOVERNED_EXECUTION'`).
- Zero GitHub API URLs (`api.github.com`), zero GitHub Actions dispatch tokens, and zero workflow dispatch payloads exist anywhere in runtime code.

---

## 4. Automated Anti-Reintroduction Enforcement (WP9)

`scripts/governance/verify-cicd-authority.ts` (`npm run verify:cicd-authority`) and `server/verification/githubActionsRetirementGovernance.test.ts` permanently enforce **14 invariants** on every PR and `main` build inside `deploy/cloud-build/validation.cloudbuild.yaml`:
1. Zero `.github/workflows/*.yml` or `.yaml` files.
2. Zero reusable GitHub workflows (`workflow_call` / `workflow_dispatch`) under `.github/`.
3. Zero composite GitHub Actions (`action.yml` / `action.yaml` / `.github/actions/*`).
4. Absence of `server/csiime/githubActionsAdapter.ts` and zero `GitHubActionsExecutionAdapter`, `FetchGitHubApiClient`, or `actions/workflows/*/dispatches` across `server/` and `scripts/`.
5. Active HTTP `410` retirement (`GITHUB_ACTIONS_EXECUTION_RETIRED`) for all `/github/*` routes and strict `/cloud-build/runs/*` scoping in `isWorkerEndpoint()`.
6. Zero `GITHUB_ACTIONS_DISPATCH_TOKEN` in `.env.example` or runtime code; zero `workflow_dispatch` execution in `scripts/piam-governance/` or `scripts/csiime-worker/`.
7. Zero active GitHub Actions WIF dependency in Cloud Build pipelines or `IAM_GRANT_SPECIFICATIONS`.
8. Presence of `server/csiime/cloudBuildExecutionAdapter.ts`, root `cloudbuild.yaml`, and all 11 `deploy/cloud-build/*.cloudbuild.yaml` pipelines.
9. All 4 canonical app triggers present in `deploy/cloud-build/deployment-triggers.yaml`.
10. Mandatory `approvalRequired: true` on all privileged triggers in `privileged-execution-triggers.yaml` and `shell-script-controlled-execution` in `shell-script-governance-triggers.yaml`.
11. Canonical Cloud Build SA separation (`curriculum-ci-deployer`, `scme-build-validator`); runtime SAs, `vertex-express`, and default Cloud Build/Compute SAs excluded.
12. Shell Governance + PIAM + CS-IIME authorization enforcement across infrastructure pipelines.
13. SCME production commissioning readiness gates enforced in `deploy-curriculum-scme.cloudbuild.yaml`.
14. Zero competing CI/CD execution configs in the repository root.

---

## 5. Pending Live GitHub Repository Admin Cleanup (Operator Action Required)

Because this workspace has no live GitHub Admin API credentials, the following live repository settings are classified as **NOT VERIFIED / OPERATOR ACTION REQUIRED** after live Cloud Build trigger cutover:
1. Disable GitHub Actions execution at repository Settings -> Actions -> General ("Disable actions") on `beresdowds-afk/CurriculumServer-`.
2. Delete obsolete GitHub Actions secrets (including `GITHUB_ACTIONS_DISPATCH_TOKEN`, `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_DEPLOYER_SA`, `CSIIME_WORKER_TOKEN`, `CSIIME_EVIDENCE_HMAC_SECRET`, DB URLs) and obsolete GitHub Actions variables.
3. Delete obsolete GitHub Deployment Environments (`csiime-production`, `csiime-staging`, `piam-governance`) once Cloud Build native human approval is live and verified.
4. Update `main` branch protection rules to require Google Cloud Build validation checks (`curriculum-pr-validation`, `shell-script-governance-pr-gate`) instead of legacy GitHub Actions check names.
