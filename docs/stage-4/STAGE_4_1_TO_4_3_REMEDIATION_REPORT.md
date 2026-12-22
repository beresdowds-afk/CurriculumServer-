# Curriculum Server — Stage 4.1–4.3 Remediation & Prerequisite Closure Report

**Programme:** Curriculum Server — Stage 4 Operational Acceptance & Production Readiness  
**Scope:** Stage 4.1, Stage 4.2, and Stage 4.3 (Repository Implementation & Offline Acceptance Only)  
**Repository:** `beresdowds-afk/CurriculumServer-`  
**GCP Project:** `curious-subject-477114-e4` (Project Number: `797788066041`)  
**Primary Region:** `europe-west1`  

> **Live GCP Mutation Statement (Part C2 / Part H7):** **Zero live GCP mutations, Cloud Build submissions, IAM/Secret Manager changes, Cloud Run deployments, or production database connections were executed during this remediation.** All live GCP and external PIAM operations remain strictly `BLOCKED_LIVE_AUTHORIZATION`, and Docker / PostgreSQL 17 replay remains `BLOCKED_TOOLING` in this AI Studio workspace.

---

## 1. Initial Baseline & Repository Preservation (Part C1)
- Workspace `.git` metadata is absent (`ls -la .git` fails with not found); therefore Git branch, commit history, and working-tree diffs cannot be asserted from `.git`. All findings are verified directly against current workspace source files and freshly executed commands.
- Preserved all Stage 1–4 foundations untouched: sole Cloud Build CI/CD authority (`0` `.github/workflows` files), 18/18 shell script baseline SHA-256 hashes (`scripts/governance/reviewed-script-baseline.json`), immutable SQL migrations `001–090` (including checksum-sensitive migration `081`), internal ingress on `unified-backend` and `curriculum-scme`, and fail-closed SCME 15-point commissioning gate.

## 2. Files Inspected
- `cloudbuild.yaml`, `deploy/cloud-build/validation.cloudbuild.yaml`, `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml`, `deploy/cloud-build/privileged-execution-triggers.yaml`, `deploy/cloud-build/deployment-triggers.yaml`
- `deploy/cloud-run/unified-backend-service.yaml`, `deploy/cloud-run/curriculum-scme-service.yaml`
- `server/scme/scmeDatabaseRuntime.ts`, `server/scme/scmeCommissioningGate.ts`, `server/scme/scmeStandaloneExtraction.test.ts`
- `packages/shared-types/src/canonicalMigrationRegistry.ts`, `server/cfipre/canonicalMigrationRegistry.ts`, `src/db/migrations/090_textbook_generator_production_readiness.sql`, `server/provisioning/fiveSuitesProvisioningAcceptance.test.ts`, `server/cfipre/f0ToF15ProductionReadiness.test.ts`
- `server/csiime/discoveryService.ts`, `server/csiime/executionPlanner.ts`, `server/csiime/shellScriptGovernanceService.ts`, `server/csiime/cloudBuildSubmissionAdapter.ts`, `server/csiime/piamGovernanceBridge.ts`, `server/csiime/gcpInfrastructureExecutionService.ts`, `server/csiime/projectProvisioningWorkflow.ts`, `server/piamVerificationAdapter.ts`, `server/cipaAgentService.ts`
- `packages/shared-types/src/csiime.ts`, `packages/shared-types/src/shellScriptGovernance.ts`
- `scripts/cloudbuild/validationHelpers.ts`, `scripts/governance/reviewed-script-baseline.json`, `scripts/gcp-acceptance/live-gcp-acceptance-harness.ts`, `package.json`, `docs/stage-4/*.md`

## 3. Files Modified (Targeted Stage 4.1–4.3 Corrections)
1. `packages/shared-types/src/canonicalMigrationRegistry.ts` — Registered existing additive migration `090_textbook_generator_production_readiness.sql` (`90` total entries, `001–090`); zero SQL migrations modified.
2. `server/provisioning/fiveSuitesProvisioningAcceptance.test.ts` — Updated Scenario 46 migration inventory check from `89` (`001–089`) to `90` (`001–090`) without weakening any assertion.
3. `server/cfipre/f0ToF15ProductionReadiness.test.ts` — Updated Group B3 disk migration coverage check from `89` (`001–089`) to `90` (`001–090`) without weakening any assertion.
4. `packages/shared-types/src/csiime.ts` — Added `INSPECTION_DENIED` and `UNKNOWN` to `CsIimeReconciliationStatus`, `CsIimeDiscoveryProvenance`, and summary counters.
5. `packages/shared-types/src/shellScriptGovernance.ts` — Added `'CONSUMED'` to `ShellScriptReviewedApprovalRecord['status']`.
6. `server/csiime/discoveryService.ts` — Tracked per-target discovery errors (`INSPECTION_DENIED` vs `UNKNOWN` with provenance & `confidence: 'UNVERIFIED'`) so `reconcile()` never misclassifies access-denied or failed inspections as `MISSING`.
7. `server/csiime/executionPlanner.ts` — Added deterministic 7-action `evaluateAdoptBeforeCreatePlan()` (`ADOPT_EXISTING`, `RECONCILE_EXISTING`, `CREATE_NEW`, `REPLACE_EXISTING`, `DELETE_EXISTING`, `NO_ACTION`, `BLOCKED`) and fail-closed `FORBIDDEN_INTERNAL_INGRESS_WEAKENING` guard protecting `unified-backend` and `curriculum-scme`.
8. `server/csiime/shellScriptGovernanceService.ts` — Enforced `approvedTargetScope === request.targetResourceScope`, requester/approver separation of duties (`approvedBy !== requestedBy`), AI/automated approving-principal rejection, and single-use `CONSUMED` marking on accepted mutating submissions.
9. `server/csiime/cloudBuildSubmissionAdapter.ts` — Added `ALLOWED_GOVERNED_SUBSTITUTION_KEYS` and `UNEXPECTED_BUILD_SUBSTITUTION` fail-closed validation blocking unexpected substitution keys, shell metacharacters, and conflicting protected-key overrides.
10. `docs/stage-4/STAGE_4_READINESS_ASSESSMENT.md`, `CS_IIME_DISCOVERY_AND_PLANNING_ACCEPTANCE.md`, `PIAM_AND_SHELL_GOVERNANCE_ACCEPTANCE.md`, `PROVISIONING_COMPONENT_ACCEPTANCE.md`, `SECURITY_RECOVERY_AND_RECONCILIATION.md`, `STAGE_4_PRODUCTION_READINESS_MATRIX.md` — Reconciled and updated with Stage 4.1–4.3 evidence, designs, and approved status vocabulary.

## 4. Files Created
1. `server/verification/stage41To43Remediation.test.ts` — Consolidated Stage 4.1–4.3 regression & 17-case adversarial governance test suite (`REPOSITORY_MOCKED_ACCEPTANCE`, zero live GCP calls).
2. `docs/stage-4/STAGE_4_1_TO_4_3_REMEDIATION_REPORT.md` — This final Stage 4.1–4.3 remediation and prerequisite-closure report.

## 5. Architecture Decisions Resolved & Pending
- **Resolved (Repository Level):**
  - Central Curriculum Server (`unified-backend`) and transitional embedded CS-SCME confirmed on Supabase (`DATABASE_PROVIDER=supabase_postgres`, `DATABASE_POOL_MODE=supavisor_transaction`, `PGSSLMODE=verify-full`).
  - Migration registry drift (`090_textbook_generator_production_readiness.sql`) resolved without touching any SQL migration file.
  - PG17 live replay contract documented against `deploy/cloud-build/validation.cloudbuild.yaml` and `scripts/cloudbuild/validationHelpers.ts`.
  - Minimal least-privilege private connectivity design for `unified-backend` documented (`CS_IIME_DISCOVERY_AND_PLANNING_ACCEPTANCE.md` §6.3) while strictly retaining `--ingress=internal`.
- **Pending Architecture / Engineering Decisions (`BLOCKED_ARCHITECTURE_DECISION` / `BLOCKED_PREREQUISITE`):**
  1. **Standalone `curriculum-scme` Database Provider (`BLOCKED_ARCHITECTURE_DECISION`):** Standalone `curriculum-scme` currently has active, fail-closed Cloud SQL PG17 (`curriculum_scme`, zero Supabase fallback) enforcement across 6 source/CI/test files (`curriculum-scme-service.yaml`, `deploy-curriculum-scme.cloudbuild.yaml`, `scmeDatabaseRuntime.ts`, `scmeCommissioningGate.ts`, `tenantDatabaseProvisioner.ts`, `scmeStandaloneExtraction.test.ts`). No Supabase SCME secret name, schema/project isolation boundary, or Supavisor pool mode exists in the repo. Architecture Governance must formally ratify either Option A (explicit ADR + secrets to move standalone SCME to Supabase) or Option B (ratify existing Cloud SQL `curriculum_scme` exception). Standalone SCME remains gated closed (`NOT_COMMISSIONED_BLOCKED`).
  2. **Provisioning Runtime Contracts & Cloud Workflows (`BLOCKED_PREREQUISITE`):** Engineering approval is required before authoring standalone container entrypoints, Dockerfiles, build configs, Cloud Run Service/Job YAML manifests for `curriculum-provisioning-agent`, `curriculum-project-factory`, `curriculum-infrastructure-deployer`, `curriculum-domain-manager`, and the coordinating Cloud Workflows YAML (`PROVISIONING_COMPONENT_ACCEPTANCE.md` §4.2–4.3).

## 6. Defects Corrected
1. Registered missing migration `090_textbook_generator_production_readiness.sql` in `CANONICAL_MIGRATION_REGISTRY` and resolved stale `89` -> `90` assertions in `fiveSuitesProvisioningAcceptance.test.ts` (Scenario 46) and `f0ToF15ProductionReadiness.test.ts` (Group B3).
2. Closed discovery gap where permission-denied or failed inspections could be misclassified as `MISSING`.
3. Added deterministic 7-action `evaluateAdoptBeforeCreatePlan()` and internal-ingress weakening block (`FORBIDDEN_INTERNAL_INGRESS_WEAKENING`) in `CsIimeExecutionPlanner`.
4. Closed Shell Script Governance approval gaps: enforced `approvedTargetScope` matching, requester/approver separation of duties, AI/automated approver blocking, and single-use `CONSUMED` consumption on mutating submissions.
5. Closed Cloud Build submission gap allowing arbitrary caller substitution keys or protected governance overrides (`UNEXPECTED_BUILD_SUBSTITUTION`).

## 7. Tests Executed & Exact Fresh Results

| Command | Status | Exact Result | Scope / Notes |
| :--- | :---: | :--- | :--- |
| `tsc --noEmit` (`lint_applet`) | **PASS** | Exit 0 (0 TypeScript errors) | Repository static typecheck |
| `npm run lint:eslint` | **PASS** | Exit 0 (0 errors, 0 warnings) | Repository ESLint |
| Production build (`compile_applet`) | **PASS** | Build succeeded | Repository bundle build |
| `npm run verify:cicd-authority` | **PASS** | Exit 0 (`0` `.github/workflows`, 14 invariants) | Repository governance |
| `bash scripts/governance/shell-script-governance.sh check --baseline scripts/governance/reviewed-script-baseline.json` | **PASS** | Exit 0 (`18/18` classified, `0` drifted) | Repository integrity |
| `npm run test:migrations:static` | **PASS** | Exit 0 (`001–090`, `forcedRls: true`, `supabaseCompatible: true`) | Static only (not live PG17) |
| `node --test scripts/piam-governance/*.test.mjs` | **PASS** | `5/5` pass, `0` fail | Mocked/offline governance |
| `npm run test:gcp:live-plan` | **PASS** | `NOT_EXECUTED_BLOCKED_BY_BILLING_OR_AUTHORIZATION` | Zero network calls |
| `npx tsx --test server/verification/stage41To43Remediation.test.ts` | **PASS** | `5/5` pass, `0` fail | Mocked/adversarial Stage 4.1–4.3 |
| `npx tsx --test server/verification/stage4OperationalAcceptance.test.ts` | **PASS** | `5/5` pass, `0` fail | Mocked Stage 4 acceptance |
| `npx tsx --test server/verification/*.test.ts` | **PASS** | `45/45` pass, `0` fail | All verification suites |
| `npx tsx --test server/csiime/*.test.ts` | **PASS** | `84/84` pass, `0` fail | All CS-IIME suites |
| `npx tsx --test server/scme/*.test.ts` | **PASS** | `63/63` pass, `0` fail | All SCME suites |
| `npx tsx --test server/provisioning/*.test.ts` | **PASS** | `87/87` pass, `0` fail | Scenario 46 fixed |
| `npx tsx --test server/cfipre/*.test.ts` | **PASS** | `82/82` pass, `0` fail | Group B3 fixed |
| `npm run test:separation` | **PASS** | `22/22` pass, `0` fail | Surface/app separation |
| `npx tsx --test server/p3SecurityIntegrity.test.ts server/releasePipelineGovernance.test.ts server/stage5ProductionAcceptance.test.ts server/p1PiamVerification.test.ts` | **PASS** | `34/34` pass, `0` fail | Security, PIAM & release gates |
| Live PostgreSQL 17 migration & RLS replay (`npm run test:postgres:acceptance`) | **BLOCKED** | Blocked by tooling (`docker`/`psql` absent) | Ready for Cloud Build worker |
| Live GCP operations (Phases 4.4–4.8) | **NOT EXECUTED** | Blocked by live authorization & scope (Part C2) | Zero live GCP mutation |

## 8. Stage 4.1–4.3 Final Acceptance Table (Part J — 20 Mandatory Workstreams)

| # | Workstream | Required Outcome | Status | Evidence | Outstanding Dependency |
| :-: | :--- | :--- | :---: | :--- | :--- |
| 1 | Repository baseline reconciliation | Verified against live source | `PASS_REPOSITORY_VERIFIED` | Re-inspected all Stage 1–4 files; `.git` absence honestly recorded in `STAGE_4_READINESS_ASSESSMENT.md` | Live GCP baseline inspection |
| 2 | SCME database architecture reconciliation | Resolved or formally isolated | `BLOCKED_ARCHITECTURE_DECISION` | Central/embedded SCME confirmed on Supabase (`unified-backend-service.yaml`); standalone `curriculum-scme` Cloud SQL conflict isolated across 6 files (`STAGE_4_READINESS_ASSESSMENT.md` §6.2) | Architecture Governance ADR (Option A vs Option B) |
| 3 | Migration-count test defect | Fixed narrowly, 0 SQL changes | `PASS_REPOSITORY_VERIFIED` | Registered migration `090` in `CANONICAL_MIGRATION_REGISTRY`; `87/87` provisioning & `82/82` CFIPRE PASS; `test:migrations:static` PASS | None |
| 4 | PG17 replay readiness | Repeatable Cloud Build contract | `BLOCKED_TOOLING` | Full PG17 contract verified against `validation.cloudbuild.yaml` & `validationHelpers.ts` (`STAGE_4_READINESS_ASSESSMENT.md` §6.4); static check PASS | Docker-enabled Cloud Build worker execution |
| 5 | CS-IIME discovery | Access-failure-safe + provenance | `PASS_REPOSITORY_VERIFIED` | `discoveryService.ts` classifies 403/errors as `INSPECTION_DENIED`/`UNKNOWN` (`confidence: UNVERIFIED`, never `MISSING`); `stage41To43Remediation.test.ts` PASS | Live read-only GCP discovery (`BLOCKED_LIVE_AUTHORIZATION`) |
| 6 | Adopt-before-create | 7-action classifier enforced | `PASS_REPOSITORY_VERIFIED` | `evaluateAdoptBeforeCreatePlan()` in `executionPlanner.ts` verified across all 7 actions; never creates over existing/uninspectable resources | Live GCP adoption dry-run |
| 7 | Desired-state & planning contracts | Validated, deterministic, fail-closed | `PASS_REPOSITORY_VERIFIED` | `CsIimeExecutionPlanner` DAG sort, SHA-256 `planHash`, broad IAM block, internal-ingress guard (`FORBIDDEN_INTERNAL_INGRESS_WEAKENING`) PASS | None (repository level) |
| 8 | Provisioning Agent readiness | Gap audit & runtime contract | `BLOCKED_PREREQUISITE` | Audited `cipaAgentService.ts` & trigger stub; proposed minimal contract (`PROVISIONING_COMPONENT_ACCEPTANCE.md` §4.1–4.2) | Engineering approval & standalone container build |
| 9 | Project Factory readiness | Gap audit & Job contract | `BLOCKED_PREREQUISITE` | Audited `projectProvisioningWorkflow.ts`; proposed Job contract (`PROVISIONING_COMPONENT_ACCEPTANCE.md` §4.1–4.2) | Engineering approval & Job Dockerfile/YAML |
| 10 | Infrastructure Deployer readiness | Gap audit & Job contract | `BLOCKED_PREREQUISITE` | Audited `gcpInfrastructureExecutionService.ts`; proposed Job contract (`PROVISIONING_COMPONENT_ACCEPTANCE.md` §4.1–4.2) | Engineering approval & Job Dockerfile/YAML |
| 11 | Domain Manager readiness | Gap audit & Job contract | `BLOCKED_PREREQUISITE` | Audited `gcpDomainAdapters.ts` & DNS TXT verifier; proposed Job contract (`PROVISIONING_COMPONENT_ACCEPTANCE.md` §4.1–4.2) | Engineering approval, Job Dockerfile/YAML & live DNS test |
| 12 | Cloud Workflows readiness | Prerequisite assessment & contract | `BLOCKED_PREREQUISITE` | Confirmed 0 `.workflows.yaml` files; defined fail-closed orchestration contract (`PROVISIONING_COMPONENT_ACCEPTANCE.md` §4.3) | Approval of 4 component contracts first |
| 13 | Private backend connectivity design | Least-privilege design, internal ingress preserved | `BLOCKED_LIVE_AUTHORIZATION` | Grounded minimal design (`CS_IIME_DISCOVERY_AND_PLANNING_ACCEPTANCE.md` §6.3); `unified-backend` retains `ingress: internal` | GCP Networking approval & private worker pool/VPC provisioning |
| 14 | PIAM independence | Fail-closed independent authority | `PASS_REPOSITORY_VERIFIED` | `UnavailablePiamVerificationAdapter`, `5/5` PIAM CLI tests, `34/34` security/PIAM suites PASS | Live PIAM endpoint handshake (`BLOCKED_LIVE_AUTHORIZATION`) |
| 15 | Approval binding | Scope, SoD, plan hash, expiry, single-use | `PASS_REPOSITORY_VERIFIED` | Enforced scope match, SoD, AI-actor rejection, `PLAN_MODIFIED`, expiry, revocation, single-use `CONSUMED` (`stage41To43Remediation.test.ts` PASS) | Live PIAM approval verification |
| 16 | Shell Script Governance integrity | 18/18 SHA-256 baseline verified | `PASS_REPOSITORY_VERIFIED` | `shell-script-governance.sh check` & `inspectInventory()`: 18/18 classified, 0 unclassified, 0 drifted | None |
| 17 | Cloud Build execution contract | Allowlist & tamper protection | `PASS_REPOSITORY_VERIFIED` | `ALLOWED_GOVERNED_SUBSTITUTION_KEYS` & `UNEXPECTED_BUILD_SUBSTITUTION` verified fail-closed (`stage41To43Remediation.test.ts` PASS) | Live Cloud Build trigger execution (`BLOCKED_LIVE_AUTHORIZATION`) |
| 18 | Adversarial tests | All 17 Part F6 negative cases | `PASS_REPOSITORY_VERIFIED` | All 17 adversarial/negative cases implemented and passing in `stage41To43Remediation.test.ts` with 0 unauthorized dispatches | None |
| 19 | Regression tests | Full repository suites green | `PASS_REPOSITORY_VERIFIED` | `45/45` verification, `84/84` CS-IIME, `63/63` SCME, `87/87` provisioning, `82/82` CFIPRE, `22/22` separation, `34/34` security/PIAM, `tsc`, `eslint`, build PASS | Live PG17 & GCP integration tests |
| 20 | Documentation completeness | All Stage 4 docs + remediation report reconciled | `PASS_REPOSITORY_VERIFIED` | Updated 6 `docs/stage-4/*.md` files with Part D5 statuses and created `STAGE_4_1_TO_4_3_REMEDIATION_REPORT.md` | Post-live evidence updates after Phases 4.4–4.8 |

## 9. Completion Decisions & Next Actions
- **Stage 4.1–4.3 Completion Decision:** **`STAGE_4_1_TO_4_3_PARTIALLY_ACCEPTED`** (all repository-level defects, discovery/adopt-before-create gaps, PIAM/Shell/Cloud Build governance hardenings, 17 adversarial tests, regression suites, and documentation are verified and passing, while standalone SCME database alignment remains `BLOCKED_ARCHITECTURE_DECISION` and the 4 provisioning component container runtimes + Cloud Workflows remain `BLOCKED_PREREQUISITE` awaiting explicit governance/engineering sign-off).
- **Overall Curriculum Server Production Readiness Verdict:** **`NOT_READY`** (mandatory until live GCP execution, live PG17 Cloud Build replay, SCME database decision & commissioning, provisioning runtime containers/Workflows, private backend connectivity, and the 72-hour soak test are independently completed).
- **Required Next Actions (with Owners):**
  1. **Architecture Governance:** Issue explicit ADR resolving standalone `curriculum-scme` DB arrangement (Option A Supabase vs Option B Cloud SQL `curriculum_scme`).
  2. **Provisioning Engineering:** Review and approve the 4 minimal component runtime contracts (`PROVISIONING_COMPONENT_ACCEPTANCE.md` §4.2) and Cloud Workflows orchestration contract before container/Workflow implementation.
  3. **DevSecOps / Cloud Build:** Trigger `deploy/cloud-build/validation.cloudbuild.yaml` in `curious-subject-477114-e4` (`europe-west1`) to execute live Docker builds and ephemeral PostgreSQL 17 migration/RLS replay (`001–090`).
  4. **GCP Networking & Operations:** Approve and provision the private probe path for `unified-backend` (retaining `--ingress=internal`), then execute live read-only discovery and the PIAM-approved Phase 4.5 disposable-bucket test + reversible rollback.
  5. **SRE / Release Engineering:** Complete the 72-hour live soak test and promote verified matrix categories to `PASS_LIVE_VERIFIED` prior to production cutover.
