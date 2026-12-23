# Curriculum Server — Cloud Build Migration Completion Acceptance Matrix

**Document Status:** Authoritative Acceptance Ledger (WP1–WP11)  
**Repository:** `beresdowds-afk/CurriculumServer-`  
**GCP Project:** `curious-subject-477114-e4` (`797788066041`) | **Region:** `europe-west1`  

Status Legend:
- `PASS` — Implemented and verified in repository with passing automated tests / static governance gates.
- `FAIL` — Non-compliant or broken (none remaining in repository).
- `BLOCKED` — Genuine architectural prerequisite missing (explicitly documented, not faked).
- `NOT VERIFIED` — Live GCP / GitHub Admin state not accessible from this implementation workspace; exact operator commands documented.
- `NOT APPLICABLE` — Explicitly excluded by architectural scope.

---

## 1. Work Package Acceptance Matrix (WP1–WP11)

| WP | Requirement / Acceptance Criterion | Status | Verified Evidence / Honest Boundary |
|---|---|---|---|
| **WP1** | Complete 10-column Cloud Build responsibility audit covering CI, App CD, Infra Config, Infra Provisioning, DB Ops, Privileged Ops, School-Instance Provisioning, Release Management | **PASS** | `docs/infrastructure/CLOUD_BUILD_MIGRATION_COMPLETION_REPORT.md` (15 responsibilities mapped across all 8 domains) |
| **WP2** | All 8 legacy `.github/workflows/*.yml` deleted; zero reusable workflows or composite actions under `.github/` | **PASS** | Verified by `scripts/governance/verify-cicd-authority.ts` (Invariants 1–3) |
| **WP2** | `server/csiime/githubActionsAdapter.ts` permanently deleted; zero `GitHubActionsExecutionAdapter`, `FetchGitHubApiClient`, `api.github.com/.../dispatches`, or `GITHUB_ACTIONS_DISPATCH_TOKEN` in runtime code / `.env.example` | **PASS** | Deleted from disk; verified by `verify-cicd-authority.ts` (Invariants 4, 6) & `githubActionsRetirementGovernance.test.ts` |
| **WP2** | All 6 legacy `/api/v1/csiime/github/*` routes return HTTP `410 Gone` (`GITHUB_ACTIONS_EXECUTION_RETIRED`); worker token restricted exclusively to `/contracts/:contractId` & `/cloud-build/runs/:dispatchId/(claim|reconcile)` | **PASS** | `server/csiime/routes.ts`; live route negative assertions in `githubActionsRetirementGovernance.test.ts` |
| **WP2** | `scripts/csiime-worker/governed-worker.mjs` and `scripts/piam-governance/*` permanently reject `github_actions` execution | **PASS** | Enforced in worker & PIAM CLI; verified by `governance.test.mjs` & `githubActionsRetirementGovernance.test.ts` |
| **WP2** | Live GitHub Actions disabled & legacy GitHub Actions secrets/variables/environments deleted on `beresdowds-afk/CurriculumServer-` | **NOT VERIFIED** | No live GitHub Admin API credentials in workspace; operator steps documented in `GITHUB_ACTIONS_LEGACY_EXECUTION_ELIMINATION.md` |
| **WP3** | Authoritative `server/csiime/cloudBuildExecutionAdapter.ts` (`providerId: 'cloud_build'`, `adapterVersion: 'csiime-cloud-build-v3'`) with all 12 WP3 contract envelope fields | **PASS** | `packages/shared-types/src/csiime.ts`, `server/csiime/cloudBuildExecutionAdapter.ts`, `csiimeTwoPathGoverned.test.ts` |
| **WP4** | Full 10-step governed execution lifecycle (`Cloud Build -> Shell Governance -> PIAM -> CS-IIME -> Adapter -> GCP`), dual control (`preventSelfReview`), trigger protection validation, single-use claim lease, replay protection (`409`), HMAC-SHA256 evidence, `MANUAL_RECOVERY_REQUIRED` partial-failure safety | **PASS** | `server/csiime/cloudBuildExecutionAdapter.ts`, `server/csiime/executionEngine.ts`, `server/csiime/routes.ts`, `csiimeTwoPathGoverned.test.ts`, `csiimeHardeningRemediation.test.ts` |
| **WP5** | Existing 12 Cloud Build pipeline YAMLs & 14 declarative triggers across 4 trigger specs reconciled without duplication; `curriculum-csiime-governed-execution` and `curriculum-csiime-destructive-decommission` aligned 1:1 with adapter constants | **PASS** | `cloudbuild.yaml`, 11 `deploy/cloud-build/*.cloudbuild.yaml`, 4 trigger specs; verified by `verify-cicd-authority.ts` & `cloudBuildPrivilegedExecution.test.ts` |
| **WP5** | `curriculum-provisioning-agent` standalone Cloud Build deployment trigger | **BLOCKED** | Genuine prerequisite gap: only in-process `server/cipaAgentService.ts` exists (no standalone HTTP entrypoint, Dockerfile, or Cloud Run manifest) |
| **WP6** | IAM & WIF specifications reconciled: active `curriculum-ci-deployer` & `scme-build-validator`; preserved runtime & standalone provisioning SAs; `vertex-express` & default SAs excluded; `github-actions-pool` WIF reclassified `RETIRED_LEGACY_WIF_PENDING_LIVE_CLEANUP` (`temporary`) | **PASS** | `server/csiime/iamSpecificationRegistry.ts`, `server/security/identityAndWifGovernance.ts`, `infrastructureRequirementsContract.test.ts` |
| **WP6** | Live GCP IAM verification on `scme-build-validator` & live deletion of `github-actions-pool` WIF pool/binding | **NOT VERIFIED** | No live `gcloud` credentials in workspace; exact operator commands documented in `GITHUB_ACTIONS_WIF_RETIREMENT_RECONCILIATION.md` |
| **WP7** | SCME preserved as sole secrets & cryptographic authority (15-point commissioning gate, internal ingress, `--no-allow-unauthenticated`, `scme-runtime`, `curriculum_scme` DB, KMS master key, OIDC allowlist) | **PASS** | `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml`, `verify-cicd-authority.ts` (Invariant 13), `server/scme/*.test.ts` |
| **WP7** | Live SCME commissioning & production Cloud Run deployment | **NOT VERIFIED** | No live GCP execution performed from workspace; requires 15-point commissioning sign-off in live GCP |
| **WP8** | Repository trigger specs reconciled against 5 documented legacy live GCP triggers (`git2`, `africa-south1`, `flow`, `backend`, `provisioning-agent`) reusing canonical Developer Connect link `curriculumserver-github`/`curriculumserver-repo` | **PASS (Repo)** / **NOT VERIFIED (Live GCP)** | Reconciled in `CLOUD_BUILD_TRIGGER_RECONCILIATION.md`; live trigger inspection and Stage C deletions require operator `gcloud` run |
| **WP9** | `scripts/governance/verify-cicd-authority.ts` enforces all 14 invariants; 6 test suites updated with negative regression checks | **PASS** | Executed in WP11 validation run |
| **WP10** | 7 existing docs reconciled (zero contradictions) + 6 required deliverable markdown files authored | **PASS** | All 7 updated + all 6 authored under `docs/infrastructure/` and `docs/security/` |
| **WP11** | SQL migrations `001–090` untouched & static migration verification passing; shell script baseline valid; all test suites, ESLint, `compile_applet`, and `lint_applet` passing | **PASS** | Verified in WP11 execution |
| **Scope** | Recreation of GitHub Actions workflows or competing CI/CD configs | **NOT APPLICABLE** | Explicitly prohibited by mission directive |
