# Curriculum Server — Final Cloud Build Architecture, Governed Infrastructure Migration & GitHub Actions Retirement Plan

**Project:** `curious-subject-477114-e4` (Project Number: `797788066041`)  
**Region:** `europe-west1`  
**Repository:** `beresdowds-afk/CurriculumServer-` (Protected Branch: `main`)  
**Artifact Registry:** `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry`  
**Scope:** Assignment 3 — Governed Infrastructure Provisioning (CS-IIME), Independent PIAM Governance Coordination, PostgreSQL 17 Database Provisioning, Three-Tier Execution Security, and Controlled Retirement of All 8 GitHub Actions Workflows.

---

## 1. Final Cloud Build Architecture

The completed migration separates responsibilities cleanly across independent control planes so that **GitHub serves exclusively as source-code storage and version history**:

| Control Plane | Authoritative Responsibility | Explicit Prohibition |
| :--- | :--- | :--- |
| **GitHub** (`beresdowds-afk/CurriculumServer-`) | Source-code repository, pull requests, branch protection, and immutable commit history only. | Must NOT build, publish images, deploy Cloud Run services, run CS-IIME workers, or provision databases after post-soak cutover. |
| **Google Cloud Build** (`europe-west1`) | Sole execution engine for software validation, Artifact Registry publishing, Cloud Run deployments, CS-IIME governed infrastructure workers, read-only PIAM coordination, and PostgreSQL 17 database provisioning. | Must NEVER manufacture PIAM approval, self-approve privileged builds, or mutate live resources from pull-request code. |
| **CS-IIME** (`server/csiime/*`) | Immutable SHA-256 execution contract issuer, atomic replay-protected claim authority, live readback policy engine, and HMAC-SHA256 evidence ledger. | Must never trust unsigned worker outputs or unverified external claims. |
| **PIAM** (`server/piamVerificationAdapter.ts`, `scripts/piam-governance/*`) | Independent authorization and governance verifier bound to immutable `contractHash`, requester/approver separation, and MFA assurance. | Never embedded inside or synthesized by Cloud Build. |
| **Human Approvers** | Independent human authorization via native Cloud Build `approvalConfig.approvalRequired: true` and independent PIAM approvals. | Service accounts and Cloud Build identities can never act as human approvers; requester cannot approve own request. |
| **Artifact Registry** (`curriculum-registry`) | Immutable SHA-256 digest-addressed container image storage (`:latest` banned). | No unverified or mutable production image tags. |
| **Cloud Run** (`europe-west1`) | Application runtime (`curriculum-server`, `curriculum-flow`, `unified-backend`, `curriculum-scme`) using isolated per-service runtime identities. | Runtime service accounts are never reused by Cloud Build triggers. |

### Three-Tier Execution Security Model

| Tier | Scope | Cloud Build Pipelines & Trigger Specs | Reused Service Identity | Pull-Request Access | Human Approval |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Tier A — Ordinary Software** | PR & `main` validation, shell-script drift audit | `deploy/cloud-build/validation.cloudbuild.yaml`, `deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml` (`validation-triggers.yaml`, `shell-script-governance-triggers.yaml`) | `scme-build-validator` (read-only; subject to Stage 5 resource-level IAM check) | Yes (PR validation only, zero mutation rights) | Automated on PR / `main` |
| **Tier A — Routine App Delivery** | Build, publish, and deploy the 4 canonical Cloud Run apps (see `AUTHORITATIVE_DEPLOYMENT_CATALOGUE.md`) | `deploy/cloud-build/deploy-{curriculum-server,curriculum-flow,unified-backend,curriculum-scme}.cloudbuild.yaml` (`deployment-triggers.yaml`) | `curriculum-ci-deployer` | **None** (`^main$` push only) | **Automatic after validation on `main`** (Decision 2) |
| **Tier B — Privileged Infrastructure** | CS-IIME governed provisioning, PostgreSQL 17 provisioning, read-only PIAM governance coordination | `deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml`, `deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml`, `deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml` (`privileged-execution-triggers.yaml`) | `curriculum-ci-deployer` (CS-IIME / DB), `scme-build-validator` (read-only PIAM) | **None** (manual `^main$` only) | **Mandatory** (`approvalRequired: true`) + Independent PIAM |
| **Tier C — Destructive Operations** | Isolated destructive infrastructure decommission (`destructive_resource_decommission`) | `deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml` (`privileged-execution-triggers.yaml`) | `curriculum-ci-deployer` | **None** (manual `^main$` only) | **Mandatory** (`approvalRequired: true`) + Short-Lived PIAM + Separate Destructive Confirmation Token |

---

## 2. CS-IIME Governed Infrastructure Migration

**Replaces:** `.github/workflows/csiime-governed-execution.yml`  
**Cloud Build Pipelines:**
- Tier B (Non-Destructive Governed Execution): `deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml` (trigger: `curriculum-csiime-governed-execution`)
- Tier C (Destructive Decommission): `deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml` (trigger: `curriculum-csiime-destructive-decommission`)

### Preserved CS-IIME Security Controls
1. **Minimal Execution Inputs:** Triggers accept only `_DISPATCH_ID`, `_EXECUTION_ID`, `_CONTRACT_ID`, and `_TARGET_ENVIRONMENT` (plus `_PIAM_APPROVAL_ID` and `_DESTRUCTIVE_CONFIRMATION_TOKEN` in Tier C). Authoritative contract payloads are fetched directly from the CS-IIME API and verified via SHA-256 before execution.
2. **Authoritative Cloud Build Worker & Adapter (`scripts/csiime-worker/governed-worker.mjs`, `server/csiime/cloudBuildExecutionAdapter.ts`, `server/csiime/routes.ts`):**
   - `server/csiime/githubActionsAdapter.ts` has been permanently deleted and replaced by `server/csiime/cloudBuildExecutionAdapter.ts` (`CloudBuildExecutionAdapter`, `GoogleCloudBuildApiClient`, `providerId: 'cloud_build'`).
   - All legacy `/api/v1/csiime/github/*` routes return fail-closed HTTP `410 Gone` (`code: 'GITHUB_ACTIONS_EXECUTION_RETIRED'`); `POST /api/v1/csiime/cloud-build/runs/:dispatchId/claim` and `POST /api/v1/csiime/cloud-build/runs/:dispatchId/reconcile` are the sole authoritative worker endpoints, enforcing `executionPlatform: 'GOOGLE_CLOUD_BUILD'`, canonical Cloud Build config paths, atomic single-use claim tokens (`409` on replay), and HMAC-SHA256 evidence reconciliation.
   - `scripts/csiime-worker/governed-worker.mjs` permanently rejects `EXECUTION_PLATFORM=github_actions` (`GITHUB_ACTIONS_EXECUTION_RETIRED`), while preserving typed `execFileSync` provider adapters (`shell: false`) and live provider readback verification.
3. **Deterministic Runtime Handoff:** Step 2 (`node:22-bookworm-slim`) verifies the contract and copies the pinned `node` binary into a shared Cloud Build volume (`node-runtime` mounted at `/opt/node`), giving Step 3 (`gcr.io/google.com/cloudsdktool/cloud-sdk`) both `gcloud` and Node.js 22 with zero external downloads or unpinned container installs.
4. **Tier B vs Tier C Isolation:** `governed-worker.mjs` and `scripts/cloudbuild/privilegedExecutionHelpers.ts` reject `destructive_resource_decommission` in Tier B and reject non-destructive contracts in Tier C. Both pipelines fail closed by default (`_EXECUTE_LIVE: 'false'`).
5. **Secret Management:** `CSIIME_WORKER_AUTH_SECRET` is injected exclusively from Google Secret Manager (`projects/curious-subject-477114-e4/secrets/csiime-worker-auth-secret/versions/latest`) via `availableSecrets` and is never echoed to logs or audit JSON artifacts.

---

## 3. Independent PIAM Integration

**Replaces:** `.github/workflows/piam-human-in-the-loop.yml`  
**Cloud Build Pipeline:** `deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml` (trigger: `curriculum-piam-governance-coordination`)  
**Reused Identity:** `scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com` (read-only; zero deploy or infrastructure mutation rights; subject to Stage 5 resource-level IAM verification).

### Preserved PIAM Independence Invariants
1. **Zero PIAM Fabrication:** Cloud Build never sets or synthesizes `PIAM_VERIFIED`. When PIAM is unconfigured or unreachable, `scripts/piam-governance/cli.mjs piam-status` honestly reports `PIAM_UNAVAILABLE`.
2. **Non-Self-Approval:** A successful Cloud Build execution is never treated as authorization for infrastructure mutations. `scripts/cloudbuild/privilegedExecutionHelpers.ts` explicitly rejects any service account or Cloud Build identity acting as human approver and rejects `requester === approver`.
3. **Cloud Build Native Preflight (`scripts/piam-governance/governance.mjs` & `cli.mjs`):**
   - Added `verifyCloudBuildPreflight` and `verifyCloudBuildTriggerProtection` (enforcing `main` branch, manual trigger context, zero PR access, and `approvalRequired: true`).
   - Cloud Build `verify-reference` validates references natively without requiring the GitHub `gh` CLI.
   - Runs ephemeral PostgreSQL 17 (`postgres:17-alpine`) acceptance tests with non-owner `NOBYPASSRLS` runtime role before emitting a sanitized JSON report containing `executionPlatform: 'cloud_build'` and `cloudBuildId`.
   - Infrastructure remediation mode remains strictly blocked unless independently verified by PIAM.

---

## 4. PostgreSQL 17 Database Provisioning Migration

**Replaces:** `.github/workflows/provision-postgresql-databases.yml`  
**Cloud Build Pipeline:** `deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml` (trigger: `curriculum-provision-postgresql-databases`)  
**Reused Identity:** `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com`

### Preserved Provisioning Capabilities & Safeguards
1. **All Three Provisioning Modes Preserved:**
   - `supabase-postgres` (default external managed PostgreSQL)
   - `direct-postgres` (direct PostgreSQL 17+ endpoint)
   - `gcp-cloudsql` (GCP Cloud SQL PostgreSQL 17 instance — requires explicit `_CONFIRM_GCP_INFRASTRUCTURE: 'true'`)
   - External PostgreSQL integrations are explicitly preserved; the pipeline never assumes every database lives in GCP Cloud SQL.
2. **PostgreSQL 17 Ephemeral Pre-Apply Gate:** Runs static migration checks, shell-script governance baseline checks (18/18 SHA-256 baseline), no-Firestore boundary test (`server/security/centralFirebaseArchitecture.test.ts`), and an ephemeral `postgres:17-alpine` end-to-end migration + non-owner `NOBYPASSRLS` role + RLS acceptance test before any live apply step can execute.
3. **Secret Manager Integration:** Injects `MIGRATION_DATABASE_URL` (`curriculum-postgres-migration-url`), `CONTROL_PLANE_SECRET` (`curriculum-control-plane-secret`), and `RUNTIME_DATABASE_URL` (`curriculum-postgres-runtime-url`) via `availableSecrets` without printing credentials.
4. **Fail-Closed Defaults:** `_DRY_RUN: 'true'`, `_CONFIRM_GCP_INFRASTRUCTURE: 'false'`, `_PIAM_APPROVAL_REF: UNSET`. Live apply requires native Cloud Build human approval, protected `main` branch, zero PR access, and a valid `_PIAM_APPROVAL_REF`.
5. **Instance Naming Discrepancy Preserved Transparently:** `deploy/provision-postgresql-databases.sh` defaults to `curriculum-postgres-prod` (retained as `_CLOUD_SQL_INSTANCE: curriculum-postgres-prod` to prevent silent drift), while Phase 1 planning notes referenced `curriculum-postgres-primary`. Operators can override `_CLOUD_SQL_INSTANCE` explicitly if provisioning a new Cloud SQL instance after approval.

---

## 5. Mandatory Human Approval Implementation

Native Google Cloud Build approval (`approvalConfig.approvalRequired: true`) is configured on **every** privileged, governance, database-provisioning, controlled-script, standalone-school-infra, and destructive trigger (Assignment 3 / Tiers B & C). Routine shared-platform application deploys (`curriculum-server-deploy`, `curriculum-flow-deploy`, `unified-backend-deploy`, `curriculum-scme-deploy`) run automatically on push to `main` after validation passes (Decision 2). No duplicate approval system was built.

### Standalone School Infrastructure Operations Requiring Mandatory Human Approval
All of the following operations are explicitly enforced by `MANDATORY_HUMAN_APPROVAL_OPERATIONS` in `scripts/cloudbuild/privilegedExecutionHelpers.ts` and `deploy/cloud-build/privileged-execution-triggers.yaml`:
- Creating new GCP projects (`new_gcp_project_creation`, `create_customer_project`)
- Associating billing accounts (`cloud_billing_association`)
- Creating dedicated school Cloud Run services (`dedicated_school_cloud_run_service`)
- Creating dedicated school Cloud SQL instances (`dedicated_school_cloud_sql_instance`)
- Creating dedicated school storage buckets (`dedicated_school_storage_provisioning`, `provision_storage`)
- Initializing dedicated tenant databases (`dedicated_school_database_provisioning`, `provision_database`)
- Creating or modifying IAM service accounts or WIF/IAM bindings (`privileged_iam_or_wif_modification`)
- Migrating tenants across projects or to standalone infrastructure (`cross_project_tenant_migration`)
- Destructive infrastructure decommissioning (`destructive_resource_decommission` — additionally isolated to Tier C with a separate destructive confirmation token and short-lived independent PIAM approval)

---

## 6. Complete IAM & Service Identity Inventory

**Zero new GCP service accounts were created.**

| Service Account / Identity | Classification | Status & Assignment 3 Disposition | Allowed Scope |
| :--- | :--- | :--- | :--- |
| `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | Privileged Build / Deploy / Provisioning | **REUSED (Active)** | Tier A app deploys (`deployment-triggers.yaml`), Tier B CS-IIME & PostgreSQL provisioning, Tier C destructive decommission (`privileged-execution-triggers.yaml`). |
| `scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com` | Read-Only Validation & Governance | **REUSED (Preferred — Stage 5 resource IAM check pending)** | Tier A PR/`main` validation (`validation-triggers.yaml`), shell-script governance audit, and read-only PIAM coordination (`curriculum-piam-governance-coordination`). Zero mutation/deploy rights; replaces nonexistent `cloudbuild-governance-sa`. |
| `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Protected App Runtime | **PRESERVED (Protected)** | Cloud Run `curriculum-server` runtime only. Strictly forbidden on Cloud Build triggers. |
| `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Protected App Runtime | **PRESERVED (Protected)** | Cloud Run `curriculum-flow` runtime only. Strictly forbidden on Cloud Build triggers. |
| `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Protected App Runtime | **PRESERVED (Protected)** | Cloud Run `unified-backend` runtime only. Strictly forbidden on Cloud Build triggers. |
| `scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Protected App Runtime | **PRESERVED (Protected)** | Cloud Run `curriculum-scme` internal runtime only. Strictly forbidden on Cloud Build triggers. |
| `provisioning-agent-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Standalone Workload Runtime | **PRESERVED (Out of Scope)** | Dedicated runtime for `curriculum-provisioning-agent`. Never reused by Cloud Build. |
| `provisioning-controller` | Historical Reference | **UNVERIFIED — DO NOT ACTIVATE** | Referenced only in historical notes; verify live IAM before any future use. |
| `provisioning-orchestrator@curious-subject-477114-e4.iam.gserviceaccount.com` | Reserved Orchestration | **PRESERVED (Separate)** | Cloud Workflows orchestration (`curriculum-provisioning-orchestrator`); kept separate from Cloud Build. |
| `project-factory@curious-subject-477114-e4.iam.gserviceaccount.com` | Reserved Project Factory | **PRESERVED (Separate)** | Customer GCP project creation job; requires explicit human + PIAM approval before org/billing grants. |
| `domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com` | Reserved Domain Manager | **PRESERVED (Separate)** | Dedicated DNS/domain management job; isolated from app builds and DB provisioning. |
| `infrastructure-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | Reserved Bootstrap | **PRESERVED (Time-Bounded)** | Temporary PIAM-approved Cloud SQL / VPC bootstrap windows (max 4h IAM condition) per `iamSpecificationRegistry.ts`. |
| `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com` | Dedicated AI Key SA | **PROTECTED / FORBIDDEN** | Excluded from all Cloud Build pipelines. |
| `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` | Legacy Identity | **FORBIDDEN** | Explicitly blocked across all Cloud Build pipelines and helpers. |
| `797788066041@cloudbuild.gserviceaccount.com` & `797788066041-compute@developer.gserviceaccount.com` | Default GCP SAs | **FORBIDDEN** | Explicitly blocked; never used by any Curriculum Server Cloud Build trigger. |

---

## 7. Complete 8-Workflow GitHub Actions Retirement Matrix

All 8 legacy `.github/workflows/*.yml` files and `server/csiime/githubActionsAdapter.ts` have been **permanently retired and deleted from the repository** (`0` GitHub Actions workflows remain; anti-reintroduction enforced by `scripts/governance/verify-cicd-authority.ts`). Live GitHub repository settings/secrets/environments and GCP WIF pool (`github-actions-pool`) decommission remain operator actions tracked in `docs/security/GITHUB_ACTIONS_WIF_RETIREMENT_RECONCILIATION.md`.

| # | Legacy GitHub Workflow | Authoritative Cloud Build Replacement Config | Cloud Build Trigger(s) | Reused SA | Tier | GitHub Secrets / Vars / Envs / WIF Pending Live Cleanup |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `.github/workflows/ci.yml` *(DELETED)* | `deploy/cloud-build/validation.cloudbuild.yaml` | `curriculum-pr-validation`, `curriculum-main-validation` | `scme-build-validator` | Tier A | Update branch protection required check to Cloud Build |
| 2 | `.github/workflows/deploy-curriculum-server.yml` *(DELETED)* | `deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml` | `curriculum-server-deploy` | `curriculum-ci-deployer` | Tier A (App Deploy) | Var: `ENABLE_GCP_DEPLOYMENTS`; Env: `production`; WIF binding |
| 3 | `.github/workflows/deploy-curriculum-flow.yml` *(DELETED)* | `deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml` | `curriculum-flow-deploy` | `curriculum-ci-deployer` | Tier A (App Deploy) | Var: `ENABLE_GCP_DEPLOYMENTS`; Env: `production`; WIF binding |
| 4 | `.github/workflows/deploy-unified-backend.yml` *(DELETED)* | `deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml` | `unified-backend-deploy` | `curriculum-ci-deployer` | Tier A (App Deploy) | Var: `ENABLE_GCP_DEPLOYMENTS`; Env: `production`; WIF binding |
| 5 | `.github/workflows/deploy-curriculum-scme.yml` *(DELETED)* | `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` | `curriculum-scme-deploy` | `curriculum-ci-deployer` | Tier A (App Deploy) | Var: `ENABLE_GCP_DEPLOYMENTS`; Env: `production`; WIF binding |
| 6 | `.github/workflows/csiime-governed-execution.yml` *(DELETED)* | `deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml` & `deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml` | `curriculum-csiime-governed-execution`, `curriculum-csiime-destructive-decommission` | `curriculum-ci-deployer` | Tier B / Tier C | Secret: `CSIIME_WORKER_AUTH_SECRET`; Var: `CSIIME_API_BASE_URL`; Envs: `csiime-privileged-staging`, `csiime-privileged-production`; WIF binding |
| 7 | `.github/workflows/piam-human-in-the-loop.yml` *(DELETED)* | `deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml` | `curriculum-piam-governance-coordination` | `scme-build-validator` | Tier B (Read-Only Governance) | Envs: `piam-review`, `provisioning-staging`, `provisioning-production` |
| 8 | `.github/workflows/provision-postgresql-databases.yml` *(DELETED)* | `deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml` | `curriculum-provision-postgresql-databases` | `curriculum-ci-deployer` | Tier B | Secrets: `MIGRATION_DATABASE_URL`, `CONTROL_PLANE_SECRET`, `RUNTIME_DB_PASSWORD`, `RUNTIME_DATABASE_URL`; Var: `ENABLE_GCP_DEPLOYMENTS`; Env: `provisioning-production`; WIF binding |

---

## 8. Remaining Live GCP & GitHub Configuration Cleanup Plan (Operator Execution)

Repository-side workflow deletion, legacy adapter removal, and anti-reintroduction gates are **COMPLETE**. Execute the remaining live GCP/GitHub cleanup steps in order after explicit human approval:

### Phase 1 — Register Privileged Cloud Build Triggers & Execute Live Dry-Run Soak
1. Ensure Secret Manager secret `csiime-worker-auth-secret` exists and grant `roles/secretmanager.secretAccessor` exclusively on the required secrets to `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` (never project-wide).
2. Create the 4 manual triggers defined in `deploy/cloud-build/privileged-execution-triggers.yaml` in region `europe-west1` with `--require-approval`:
   ```bash
   # Example for Tier B CS-IIME manual trigger (repeat for all 4 triggers per privileged-execution-triggers.yaml)
   gcloud builds triggers create manual \
     --project=curious-subject-477114-e4 \
     --region=europe-west1 \
     --name=curriculum-csiime-governed-execution \
     --repo=https://github.com/beresdowds-afk/CurriculumServer- \
     --repo-type=GITHUB \
     --branch=main \
     --build-config=deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml \
     --service-account=projects/curious-subject-477114-e4/serviceAccounts/curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com \
     --require-approval
   ```
3. Run controlled dry-run verifications on `main` for all 4 triggers (`_EXECUTE_LIVE=false`, `_DRY_RUN=true`) and confirm native Cloud Build human approval pauses each build until an independent human approver approves it.

### Phase 2 — Disable GitHub Actions Execution (Reversible Cutover)
1. In GitHub repository settings (`beresdowds-afk/CurriculumServer-` → Settings → Actions → General), disable all 8 legacy workflows or switch Actions to disabled once Cloud Build triggers have passed soak validation.
2. Update GitHub branch protection required status checks on `main` to require Google Cloud Build (`curriculum-pr-validation`) instead of GitHub Actions `ci.yml`.

### Phase 3 — Delete Legacy Workflow Files (After Explicit Human Approval)
1. In a dedicated pull request (never direct push to `main`), remove `.github/workflows/*.yml` and update legacy test assertions that previously required `.github/workflows/*.yml` files on disk (`releasePipelineGovernance.test.ts`, `cloudBuildValidationPipeline.test.ts`, `cloudBuildDeploymentPipeline.test.ts`, `cloudBuildPrivilegedExecution.test.ts`, `csiimeHardeningRemediation.test.ts`, `centralFirebaseArchitecture.test.ts`).

### Phase 4 — Revoke Redundant GitHub Credentials & WIF Binding
1. Remove retired GitHub Actions repository/environment secrets:
   - `CSIIME_WORKER_AUTH_SECRET`, `MIGRATION_DATABASE_URL`, `CONTROL_PLANE_SECRET`, `RUNTIME_DB_PASSWORD`, `RUNTIME_DATABASE_URL`
2. Remove retired GitHub Actions variables:
   - `ENABLE_GCP_DEPLOYMENTS`, `CSIIME_API_BASE_URL`
3. Archive/remove retired GitHub Environments:
   - `production`, `csiime-privileged-staging`, `csiime-privileged-production`, `piam-review`, `provisioning-staging`, `provisioning-production`
4. Revoke GitHub Actions WIF impersonation binding on `curriculum-ci-deployer` (only after zero GitHub Actions workflows remain active):
   ```bash
   gcloud iam service-accounts remove-iam-policy-binding \
     curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com \
     --project=curious-subject-477114-e4 \
     --role=roles/iam.workloadIdentityUser \
     --member="principalSet://iam.googleapis.com/projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/attribute.repository/beresdowds-afk/CurriculumServer-"
   ```
5. Preserve GitHub repository, protected `main` branch rules, pull request review rules, and full Git commit history untouched.

---

## 9. End-to-End Verification Report (12-Criterion Readiness Matrix)

| # | Verification Criterion | Verification Scope & Status |
| :--- | :--- | :--- |
| 1 | Validation triggers & pipelines active on Cloud Build | **Verified locally** (Assignment 1 `validation.cloudbuild.yaml`, `validation-triggers.yaml`, full test suite); live GCP trigger confirmation performed by operator. |
| 2 | Application deployment pipelines active for all 4 services | **Verified locally** (Assignment 2 `deploy-{curriculum-server,curriculum-flow,unified-backend,curriculum-scme}.cloudbuild.yaml`, `deployment-triggers.yaml`, 4 production bundles); live GCP cutover performed by operator. |
| 3 | CS-IIME governed infrastructure pipeline migrated (Tier B + Tier C) | **Verified locally** (`csiime-governed-execution.cloudbuild.yaml`, `csiime-destructive-decommission.cloudbuild.yaml`, live Express `governed-worker.mjs` + atomic claim + replay rejection + HMAC evidence tests). |
| 4 | Independent PIAM governance preserved without fabrication | **Verified locally** (`piam-governance-coordination.cloudbuild.yaml`, `cli.mjs` tests proving honest `PIAM_UNAVAILABLE`, zero `PIAM_VERIFIED` synthesis, and blocked infra mode). |
| 5 | PostgreSQL 17 provisioning migrated with all 3 modes | **Verified locally** (`provision-postgresql-databases.cloudbuild.yaml`, `assertDatabaseProvisioningBoundary` tests for `supabase-postgres`, `direct-postgres`, `gcp-cloudsql`, Secret Manager, no-Firestore gate). |
| 6 | Mandatory human approval enforced on standalone school infra | **Verified locally** (`approvalRequired: true` on all 4 privileged triggers + `MANDATORY_HUMAN_APPROVAL_OPERATIONS` unit/CLI checks + anti-self-approval checks). |
| 7 | Three-tier execution security enforced | **Verified locally** (Tier A vs Tier B vs Tier C boundary tests; PR blocked unconditionally; destructive ops isolated to Tier C with separate confirmation token). |
| 8 | Zero new GCP service accounts created; runtime SAs protected | **Verified locally** (only existing `curriculum-ci-deployer` and `scme-build-validator` used; all 4 runtime SAs, `vertex-express`, and default SAs explicitly banned). |
| 9 | 18-script shell governance baseline preserved (0 drift) | **Verified locally** (`shell-script-governance.sh check` — 18/18 scripts intact, zero `.sh` files added or removed). |
| 10 | Static type-checking, ESLint, full test suite & 4-app build | **Verified locally** (`tsc --noEmit --strictNullChecks`, `npm run lint:eslint`, full `npm test`, `npm run build:all`). |
| 11 | Complete 8-workflow GitHub Actions retirement inventory & cleanup plan | **Verified locally** (`privileged-execution-triggers.yaml`, `GITHUB_ACTIONS_RETIREMENT_MATRIX`, Section 7 & Section 8 above). |
| 12 | Live GCP trigger execution soak & GitHub Actions disable/cleanup | **Pending operator execution in live GCP/GitHub** (requires live project IAM & explicit human cutover approval). |

---

## 10. Rollback Procedures

1. **Pausing a Faulty Cloud Build Trigger (No GitHub Actions Rollback):**
   - Pause the affected Cloud Build trigger(s) in `europe-west1`:
     ```bash
     gcloud builds triggers update manual <TRIGGER_NAME> \
       --project=curious-subject-477114-e4 \
       --region=europe-west1 \
       --disabled
     ```
   - Never re-enable or recreate legacy GitHub Actions workflows. All rollback, hotfix, and recovery actions execute strictly through Google Cloud Build, Cloud Run revision traffic splitting, or governed CS-IIME remediation contracts.
2. **Failed CS-IIME Contract Execution:**
   - Never force-retry a claimed dispatch; CS-IIME atomic claim prevents duplicate replay (`HTTP 409`). Inspect the HMAC-signed evidence ledger and issue a new immutable rollback/remediation contract through CS-IIME + independent PIAM.
3. **Failed PostgreSQL Migration / Provisioning:**
   - Ephemeral `postgres:17-alpine` validation gates live apply before credentials touch production. If a live apply fails mid-run, restore from the provider's point-in-time recovery (PITR) snapshot and validate schema checksums before re-attempting via an approved dry-run first.
4. **Application Cloud Run Rollback:**
   - Route 100% traffic back to the previous verified Cloud Run revision (`gcloud run services update-traffic <SERVICE> --to-revisions=<PREV_REV>=100 --region=europe-west1`).
