# Curriculum Server — Authoritative Deployment Catalogue

- **Repository**: `beresdowds-afk/CurriculumServer-` (approved production branch: `main`)
- **GCP Project**: `curious-subject-477114-e4` (Project Number: `797788066041`)
- **Primary Region**: `europe-west1`
- **Developer Connect Link (Canonical)**: `projects/curious-subject-477114-e4/locations/europe-west1/connections/curriculumserver-github/gitRepositoryLinks/curriculumserver-repo`
- **Authoritative Control Planes**:
  - **GitHub**: Source-code repository and version history only.
  - **Google Cloud Build**: Authoritative validation, build, deployment, and approved provisioning execution plane.
  - **PIAM**: Independent authorization authority (Cloud Build never manufactures, bypasses, or replaces PIAM approval).
  - **CS-IIME**: Governed infrastructure execution and migration authority (strictly separate from SCME).
- **Evidence Snapshot Date**: 17 December 2026 (live GCP read-only observations under `adebayoolusola39@gmail.com`).

> **Evidence Classification Key**: Every entry below explicitly distinguishes **(1) Verified Live GCP State**, **(2) Repository Declaration**, **(3) Access-Restricted / Unverified (`PERMISSION_DENIED`)**, and **(4) Stage 5+ Prerequisite**. A `PERMISSION_DENIED` result is never treated as proof that a resource does not exist.

---

## 1. Authoritative Five-Service Deployment Register

| Service | Runtime Identity | Cloud Build Trigger | Trigger Execution Identity | Image Name | Artifact Registry Destination | Image Digest (Live Observed 17 Dec 2026) | Cloud Run Region | Current Live Revision | Deployment Status |
|---|---|---|---|---|---|---|---|---|---|
| `curriculum-server` | `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | `curriculum-server-deploy` | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | `curriculum-server` | `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-server` | Legacy buildpacks: `cloud-run-source-deploy/curriculumserver/curriculum-server@sha256:b077c4eb...` (canonical image not yet published) | `europe-west1` | `curriculum-server-00018-shn` | **LIVE_LEGACY_IMAGE — awaiting Stage C/D trigger registration & cutover** |
| `curriculum-flow` | `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | `curriculum-flow-deploy` | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | `curriculum-flow` | `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-flow` | `curriculum-registry/curriculum-flow@sha256:e1d9c452...` (tag `flow-candidate-20261211`) | `europe-west1` | `curriculum-flow-00005-hxj` | **LIVE_MANUAL_CANDIDATE — awaiting Stage C/D trigger registration & SHA cutover** |
| `unified-backend` | `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | `unified-backend-deploy` | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | `unified-backend` | `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/unified-backend` | None (`gcr.io/cloudrun/placeholder` only) | `europe-west1` | `unified-backend-00002-k2d` | **PLACEHOLDER_ONLY — blocked on VPC egress, OIDC invoker, env/secrets bootstrap & `actAs`** |
| `curriculum-scme` | `scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | `curriculum-scme-deploy` | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | `curriculum-scme` | `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-scme` | None (`curriculum-scme/scme-api:REPLACE_WITH_BUILD_TAG`; dedicated repo empty) | `europe-west1` | None (not ready / no URL) | **NOT_DEPLOYED — planned 1st Stage D deploy after Secret Manager/KMS/IAM bootstrap** |
| `curriculum-provisioning-agent` | `provisioning-agent-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | `curriculum-provisioning-agent-deploy` *(pending — blocked)* | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | **UNDETERMINED** *(no standalone entrypoint or Dockerfile in repo)* | **UNDETERMINED — do not invent speculative path** | None (`gcr.io/cloudrun/placeholder` only) | `europe-west1` | `curriculum-provisioning-agent-00004-zkf` | **BLOCKED_PREREQUISITES_NOT_SATISFIED — only library `server/cipaAgentService.ts` exists** |

---

## 1B. Detailed Application Specification Matrix (Four Build-Ready Services)

| Attribute | 1. Curriculum Server | 2. Curriculum Flow | 3. Unified Backend | 4. Curriculum SCME |
|---|---|---|---|---|
| **Cloud Run Service & Region** | `curriculum-server` (`europe-west1`) | `curriculum-flow` (`europe-west1`) | `unified-backend` (`europe-west1`) | `curriculum-scme` (`europe-west1`) |
| **Role & Architectural Boundary** | Public frontend (`curriculumserver.com.ng`, `www.curriculumserver.com.ng`) + `/api/*` proxy to `unified-backend` | Public frontend (`curriculumflow.com.ng`, `www.curriculumflow.com.ng`, `*.curriculumflow.com.ng`) + `/api/*` proxy to `unified-backend` | API-only control plane & backend (`UNIFIED_BACKEND_API_ONLY=true`; zero HTML) | Standalone Central Secrets & Credentials Management Engine (**separate from CS-IIME**) |
| **Source Entry Point & Build Script** | `apps/curriculum-server/server.ts` (`npm run build:server && npm run build:server:runtime` → `dist/server-app/` + `dist/server-runtime/index.cjs`) | `apps/curriculum-flow/server.ts` (`npm run build:flow && npm run build:flow:runtime` → `dist/flow-app/` + `dist/flow-runtime/index.cjs`) | `server.ts` (`npm run build:backend` → `dist/server.cjs` + `src/db/migrations/`) | `apps/scme/server.ts` (`npm run build:scme` → `dist/scme/server.cjs` + `src/db/migrations/`) |
| **Dockerfile** | `apps/curriculum-server/Dockerfile` | `apps/curriculum-flow/Dockerfile` | `apps/unified-backend/Dockerfile` | `apps/scme/Dockerfile` |
| **Cloud Build Pipeline** | `deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml` | `deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml` | `deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml` | `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` |
| **Cloud Build Trigger & Location** | `curriculum-server-deploy` (`europe-west1`, push `^main$`, routine automatic post-validation; **pending Stage C creation**) | `curriculum-flow-deploy` (`europe-west1`, push `^main$`, routine automatic post-validation; **pending Stage C creation**) | `unified-backend-deploy` (`europe-west1`, push `^main$`, routine automatic post-validation; **pending Stage C creation**) | `curriculum-scme-deploy` (`europe-west1`, push `^main$`, routine automatic post-validation after bootstrap; **pending Stage C creation**) |
| **Canonical Artifact Registry Image** | `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-server` | `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-flow` | `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/unified-backend` | `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-scme` |
| **Image Tag & Digest Policy (Decision 5)** | Full 40-char Git commit SHA tag; deploy strictly by `@sha256:` digest; **Docker `:latest` strictly prohibited** | Full 40-char Git commit SHA tag; deploy strictly by `@sha256:` digest; **Docker `:latest` strictly prohibited** | Full 40-char Git commit SHA tag; deploy strictly by `@sha256:` digest; **Docker `:latest` strictly prohibited** | Full 40-char Git commit SHA tag; deploy strictly by `@sha256:` digest; **Docker `:latest` strictly prohibited** |
| **Live Cloud Run Revision & Image (Verified 17 Dec 2026)** | `curriculum-server-00018-shn` — `cloud-run-source-deploy/curriculumserver/curriculum-server@sha256:b077c4eb...` (legacy buildpacks image) | `curriculum-flow-00005-hxj` — `curriculum-registry/curriculum-flow@sha256:e1d9c452...` (tag `flow-candidate-20261211`) | `unified-backend-00002-k2d` — **`gcr.io/cloudrun/placeholder`** (never deployed from real app image) | **No ready revision / no URL** — `curriculum-scme/scme-api:REPLACE_WITH_BUILD_TAG` (placeholder; `curriculum-scme` AR repo is empty) |
| **Runtime Service Account (Verified Live = Repo)** | `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` *(Decision 3: retain live SA; `vertex-express` untouched)* | `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | `scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| **Ingress & Invocation Posture** | Live: `all`; IAM: `curriculum-ci-deployer` (`run.developer`), `797788066041-compute` (`run.invoker`, no `allUsers` — preserve untouched pending audit) | Live: `all`; IAM: `curriculum-ci-deployer` (`run.developer`), `allUsers` (`run.invoker`) | **Live & Repo (Decision 4): `internal`**; IAM: `null` (must establish VPC egress + service-to-service OIDC/IAM invocation; never weaken to `all`) | **Live & Repo: `internal`**, `--no-allow-unauthenticated`; IAM: `null` (must grant `backend-runtime` `run.invoker` + enforce OIDC caller allowlist) |
| **Live vs. Repo Env Vars & Secrets** | Live: `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION` only. Repo (`curriculum-server-service.yaml`): adds `NODE_ENV`, `PORT`, `APP_IDENTITY`, `UNIFIED_BACKEND_URL`. Zero secrets. | Live: **none**. Repo (`curriculum-flow-service.yaml`): `NODE_ENV`, `PORT`, `APP_IDENTITY`, `UNIFIED_BACKEND_URL`. Zero secrets. | Live: **0 env vars, 0 secrets**. Repo (`unified-backend-service.yaml`): 40+ non-secret env vars + 11 Secret Manager bindings (`curriculum-postgres-runtime-url`, `curriculum-control-plane-secret`, OIDC, CS-IIME, etc.). | Live: **0 env vars, 0 secrets**. Repo (`curriculum-scme-service.yaml`): 21 non-secret env vars + **4 source-verified Secret Manager bindings** (see Section 5). |
| **Health Checks** | `/healthz` (startup/liveness), `/` (HTML with `data-app-identity="curriculum_server"`) | `/healthz` (startup/liveness), `/` (HTML with `data-app-identity="curriculum_flow"`) | `/healthz` (startup/liveness), `/api/health`, `/` (JSON `"mode":"api_only"`, zero HTML) | `/readyz` (startup/readiness probe: hydration, KMS, DB, outbox, audit), `/api/v1/scme/health` & `/healthz` (liveness) |
| **Planned Live Activation Order** | Stage D (after SCME & backend connectivity verified) | Stage D (after SCME & backend connectivity verified) | Stage D (after SCME, VPC/OIDC connectivity, backend bootstrap & `actAs` verified) | **1st planned Stage D live deployment** (only after all Section 5 prerequisites are verified) |

---

## 2. Authoritative Cloud Build Trigger Register & Approval Policy

| Trigger Name | Trigger ID (Live GCP) | Region | Source Repo | Source Branch / Event | Build Configuration | Target Cloud Run Service | Deployment / Execution SA | Approval Policy | State (17 Dec 2026) |
|---|---|---|---|---|---|---|---|---|---|
| `curriculum-server-deploy` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | Push `^main$` | `deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml` | `curriculum-server` | `curriculum-ci-deployer@...` | Routine automatic post-validation (zero PR) | **NOT_YET_CREATED_IN_GCP** |
| `curriculum-flow-deploy` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | Push `^main$` | `deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml` | `curriculum-flow` | `curriculum-ci-deployer@...` | Routine automatic post-validation (zero PR) | **NOT_YET_CREATED_IN_GCP** |
| `unified-backend-deploy` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | Push `^main$` | `deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml` | `unified-backend` | `curriculum-ci-deployer@...` | Routine automatic post-validation (zero PR) | **NOT_YET_CREATED_IN_GCP** |
| `curriculum-scme-deploy` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | Push `^main$` | `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` | `curriculum-scme` | `curriculum-ci-deployer@...` | Routine automatic post-validation (zero PR; after bootstrap) | **NOT_YET_CREATED_IN_GCP** |
| `curriculum-provisioning-agent-deploy` | *Blocked* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | *TBD* | *None (no entrypoint/Dockerfile)* | `curriculum-provisioning-agent` | `curriculum-ci-deployer@...` | *TBD pending entrypoint & PIAM scope* | **BLOCKED_PREREQUISITES_NOT_SATISFIED** |
| `curriculum-pr-validation` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | PR → `^main$` | `deploy/cloud-build/validation.cloudbuild.yaml` | None (validation-only) | `scme-build-validator@...` | None (read-only; zero deploy authority) | **NOT_YET_CREATED_IN_GCP** |
| `curriculum-main-validation` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | Push `^main$` | `deploy/cloud-build/validation.cloudbuild.yaml` | None (validation-only) | `scme-build-validator@...` | None (read-only; zero deploy authority) | **NOT_YET_CREATED_IN_GCP** |
| `curriculum-manual-validation` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | Manual | `deploy/cloud-build/validation.cloudbuild.yaml` | None (validation-only) | `scme-build-validator@...` | None (read-only; zero deploy authority) | **NOT_YET_CREATED_IN_GCP** |
| `shell-script-governance-pr-gate` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | PR → `^main$` | `deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml` | None (audit-only) | `scme-build-validator@...` | None (read-only audit) | **NOT_YET_CREATED_IN_GCP** |
| `shell-script-governance-scheduled-audit` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | Scheduled / Manual | `deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml` | None (audit-only) | `scme-build-validator@...` | None (read-only audit) | **NOT_YET_CREATED_IN_GCP** |
| `curriculum-csiime-governed-execution` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | Manual `^main$` ONLY | `deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml` | Governed CS-IIME infra | `curriculum-ci-deployer@...` | **MANDATORY (`approvalRequired: true`) + PIAM** | **NOT_YET_CREATED_IN_GCP** |
| `curriculum-provision-postgresql-databases` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | Manual `^main$` ONLY | `deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml` | PostgreSQL 17 DBs | `curriculum-ci-deployer@...` | **MANDATORY (`approvalRequired: true`) + PIAM** | **NOT_YET_CREATED_IN_GCP** |
| `curriculum-piam-governance-coordination` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | Manual `^main$` ONLY | `deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml` | None (read-only PIAM) | `scme-build-validator@...` | **MANDATORY (`approvalRequired: true`)** | **NOT_YET_CREATED_IN_GCP** |
| `shell-script-controlled-execution` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | Manual | `deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml` | Scoped per CS-IIME | Scoped per CS-IIME decision | **MANDATORY (`approvalRequired: true`) + CS-IIME/CFIPRE** | **NOT_YET_CREATED_IN_GCP** |
| `curriculum-csiime-destructive-decommission` | *Pending Stage C* | `europe-west1` | `beresdowds-afk/CurriculumServer-` (`curriculumserver-github`/`curriculumserver-repo`) | Manual `^main$` ONLY | `deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml` | Destructive CS-IIME | `curriculum-ci-deployer@...` | **MANDATORY (`approvalRequired: true`) + short-lived PIAM + destructive token** | **NOT_YET_CREATED_IN_GCP** |
| **`cloudrun-curriculumserver--git2-europe-west1-beresdowds-afk-vtw`** | **`b6347245-d736-4a70-a081-0aed979d91bf`** | `europe-west1` | `beresdowds-afk/CurriculumServer-` | Push `^main$` | Inline buildpacks (`:f0c6b21f...`, zero deploy) | Obsolete `curriculumserver--git2` | Default / legacy | None | **ACTIVE_OBSOLETE — MUST DELETE IN STAGE C** |
| **`cloudrun-curriculum-server-git-africa-south1-east-forte-fabrhfg`** | **`b3b8f0e8-c106-427d-813d-5696d83a300d`** | `europe-west1` *(verify region before delete)* | Legacy | Legacy | Legacy wrong-region config | Wrong region (`africa-south1`) | Default / legacy | None | **DISABLED_OBSOLETE — MUST DELETE IN STAGE C** |
| `cloudrun-curriculum-flow-europe-west1-beresdowds-afk-Curricucdh` | *Verify live ID* | `europe-west1` | `beresdowds-afk/CurriculumServer-` | Push `^main$` | Broken root `Dockerfile` | `curriculum-flow` | Legacy | None | **ACTIVE_LEGACY_FAILING — retire after `curriculum-flow-deploy` verified** |
| `cloudrun-curriculum-backend-europe-west1-beresdowds-afk-Currcyv` | *Verify live ID* | `europe-west1` | `beresdowds-afk/CurriculumServer-` | Push `^main$` | Broken root `Dockerfile` | Wrong target `curriculum-backend` | Legacy | None | **ACTIVE_LEGACY_FAILING — retire after `unified-backend-deploy` verified** |
| `cloudrun-curriculum-provisioning-agent-europe-west1-beresdowami` | *Verify live ID* | `europe-west1` | `beresdowds-afk/CurriculumServer-` | Push `^main$` | Broken root `Dockerfile` + trailing hyphen | `curriculum-provisioning-agent` | Legacy | None | **ACTIVE_LEGACY_FAILING — hold/retire once Provisioning Agent entrypoint established** |

> **Non-Negotiable Boundary**: Automatic shared-platform deployment applies **exclusively** to the routine application triggers above and must **never** weaken approval gates for new shared infrastructure, PostgreSQL provisioning, PIAM coordination, CS-IIME execution, destructive decommission, or any standalone school-instance provisioning.

---

## 3. Validation Service Account Suitability Report (Decision 1)

- **Selected Existing Identity**: `scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com`
- **Nonexistent Identity Retired from Repo Declarations**: `cloudbuild-governance-sa@curious-subject-477114-e4.iam.gserviceaccount.com` (confirmed absent in live GCP; **not created**).
- **Verified Live Project-Level IAM (17 Dec 2026)**:
  - `roles/logging.logWriter`
  - `roles/storage.objectViewer`
- **Suitability Assessment**:
  - Confirmed zero deployment (`roles/run.*`), zero Artifact Registry write (`roles/artifactregistry.*`), zero Secret Manager (`roles/secretmanager.*`), zero Cloud SQL, zero IAM/admin, and zero infrastructure provisioning roles at the project level.
  - Strictly separated from `curriculum-ci-deployer@...` (deployer/privileged execution) and `scme-runtime@...` (SCME workload runtime).
  - Already referenced by the preserved local SCME validation workflow (`~/CurriculumServer-/deploy/cloud-build/curriculum-scme.cloudbuild.yaml`).
- **Remaining Stage 5 Pre-Activation Check (Read-Only)**:
  - Confirm `scme-build-validator@...` has no unexpected resource-level IAM overrides on Cloud Run services, Secret Manager secrets, Artifact Registry repositories, or Cloud SQL instances, and verify Developer Connect source-fetch token mechanics before activating triggers.

---

## 4. Deployer Identity & Runtime `actAs` IAM Gap Report

**Principal**: `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com`

| Capability | Target Resource | Live Evidence (17 Dec 2026) | Status | Stage 5 Prerequisite Action (Requires Separate Authorization) |
|---|---|---|---|---|
| Artifact Registry Publish | `europe-west1/repositories/curriculum-registry` | `roles/artifactregistry.writer` **confirmed** | **VERIFIED** | None required for `curriculum-registry` |
| Cloud Run Deployment | Project `curious-subject-477114-e4` + `curriculum-server`, `curriculum-flow` | Project `roles/run.developer` **confirmed** (plus service-level on `curriculum-server`, `curriculum-flow`) | **VERIFIED** | Verify effective deploy permissions on `curriculum-scme` & `unified-backend` |
| Runtime `actAs` (`cs-frontend-runtime`) | `serviceAccounts/cs-frontend-runtime@...` | `roles/iam.serviceAccountUser` **confirmed** | **VERIFIED** | None required |
| Runtime `actAs` (`cf-frontend-runtime`) | `serviceAccounts/cf-frontend-runtime@...` | `roles/iam.serviceAccountUser` **confirmed** | **VERIFIED** | None required |
| Runtime `actAs` (`backend-runtime`) | `serviceAccounts/backend-runtime@...` | **No binding returned (`null`)** | **IAM GAP** | Verify effective IAM; if absent, authorize scoped `roles/iam.serviceAccountUser` on `backend-runtime@...` only |
| Runtime `actAs` (`scme-runtime`) | `serviceAccounts/scme-runtime@...` | **No binding returned (`null`)** | **IAM GAP (BLOCKS STAGE 5 SCME)** | Verify effective IAM; if absent, authorize scoped `roles/iam.serviceAccountUser` on `scme-runtime@...` only |
| Cloud Build Logging | `projects/curious-subject-477114-e4` | **Not in visible project roles** (only `roles/run.developer`, `roles/iam.dataScientist` visible) | **IAM GAP (BLOCKS STAGE 5 BUILD)** | Verify effective IAM; if absent, authorize `roles/logging.logWriter` for `CLOUD_LOGGING_ONLY` custom build SA |
| Developer Connect Fetch | `curriculumserver-github` / `curriculumserver-repo` | Not yet tested under `curriculum-ci-deployer` | **UNVERIFIED** | Verify whether Cloud Build P4SA handles Developer Connect fetch or scoped `roles/developerconnect.readTokenAccessor` is needed |

> **Preserved Untouched**: `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` is left completely untouched pending a separate evidence-based audit; Gemini/Vertex SDK and authentication verification is deferred to the GitHub Agent migration preflight (Decision 3).

---

## 5. Curriculum SCME Commissioning Readiness, Authoritative Database Allocation & Secret/KMS Reconciliation

- **Live Commissioning Status**: **`NOT COMMISSIONED / BLOCKED BY 15-POINT COMMISSIONING GATE`** (zero live GCP mutations performed; all live GCP prerequisites remain `UNVERIFIED / PENDING HUMAN APPROVAL`).
- **Identity & Role**: `curriculum-scme` is the standalone **Central Secrets & Credentials Management Engine** (`apps/scme/server.ts`), packaged via `apps/scme/Dockerfile` into `dist/scme/server.cjs`, strictly separate from **CS-IIME**.
- **Canonical Image Destination**: `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-scme` (strict 40-char commit SHA + `@sha256:` digest; dedicated empty `curriculum-scme` AR repo is NOT used).
- **Authoritative Database Allocation Decision**:
  - **Central shared Curriculum Server (`unified-backend`)**: Remains on **Supabase PostgreSQL 17** (`DATABASE_PROVIDER=supabase_postgres`, `DATABASE_POOL_MODE=supavisor_transaction`, Secret `curriculum-postgres-runtime-url`, zero Cloud SQL attachment).
  - **Standalone SCME (`curriculum-scme`)**: MUST use a **dedicated PostgreSQL 17 database (`curriculum_scme`)** hosted on the **existing shared-core Google Cloud SQL PostgreSQL 17 instance** (outside Supabase — **NOT** a new Cloud SQL instance, **ZERO Supabase fallback**). Enforced fail-closed in `server/scme/scmeDatabaseRuntime.ts` (`DATABASE_PROVIDER=cloud_sql_postgres`, `DATABASE_POOL_MODE=direct`, `SCME_DATABASE_NAME=curriculum_scme`, dedicated restricted non-owner `scme_runtime_user`, TLS/Cloud SQL encrypted transport, `PG_POOL_MAX <= 3`, maxScale `<= 6`, `<= 18` total connections). Live Cloud SQL instance identifier reconciliation (`curriculum-postgres-prod` vs `curriculum-postgres-primary`) is required before commissioning (`UNVERIFIED`).
  - **Standalone school-instance databases**: Separately governed per tenant provisioning approval. Bidirectional separation guards (`server/tenantDatabaseProvisioner.ts` + `server/scme/scmeDatabaseRuntime.ts`) unconditionally reject any collision with `curriculum_scme`, `scme_*` DB roles, or `curriculum-scme-*` secrets.
- **Source-Verified Secret Manager Dependencies** (reconciled against `apps/scme/server.ts`, `server/scme/scmeDatabaseRuntime.ts`, `server/scme/scmeServiceAuth.ts`, `server/scme/encryptionProvider.ts`, and `deploy/cloud-run/curriculum-scme-service.yaml`):

| Env Var | Source-Verified Secret Manager Name | Live Visibility | Notes |
|---|---|---|---|
| `DATABASE_URL` | `curriculum-scme-postgres-runtime-url` | **UNVERIFIED (PENDING PROVISIONING/BINDING)** | Dedicated restricted non-owner SCME DB user (`scme_runtime_user`) on dedicated Cloud SQL DB `curriculum_scme`; strictly distinct from central Supabase `curriculum-postgres-runtime-url`. Separate migration secret `curriculum-scme-postgres-migration-url` is NEVER mounted in SCME runtime. |
| `STORAGE_VAULT_KEYS` | `curriculum-scme-storage-vault-keys` | **UNVERIFIED** *(verify with Secret Manager viewer)* | Required by `ScmeEncryptionProvider` (`encryptionProvider.ts:50,64,94`) |
| `STORAGE_VAULT_ACTIVE_KEY_ID` | `curriculum-scme-storage-vault-active-key-id` | **UNVERIFIED** *(verify with Secret Manager viewer)* | Active key version identifier for `STORAGE_VAULT_KEYS` |
| `CONTROL_PLANE_SECRET` | `curriculum-control-plane-secret` | **UNVERIFIED** *(verify with Secret Manager viewer)* | Min 32 chars; HMAC-SHA256 principal context binding (`apps/scme/server.ts:143`, `scmeServiceAuth.ts:170`) |

- **Source-Verified Cloud KMS Reference (Non-Secret Env Var)**:
  - `SCME_KMS_KEY_RESOURCE` = `projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key` (`apps/scme/server.ts:141,188–194`; `encryptionProvider.ts:151–182`).
  - Live KMS inspection under `adebayoolusola39@gmail.com` returned `PERMISSION_DENIED` (`cloudkms.keyRings.list` / `cloudkms.cryptoKeys.list`) — **UNVERIFIED**, not assumed absent.
  - Strict separation of duties enforced in `apps/scme/server.ts:130`: refuses boot if `AUDIT_SIGNING_KMS_KEY_VERSION` or `AUDIT_CHAIN_SECRET` is ever present.
- **Fail-Closed 15-Point SCME Commissioning Gate (`server/scme/scmeCommissioningGate.ts`)**:
  - Wired into `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` (Step `2.3b`) before any live deploy (`_EXECUTE_DEPLOY=true`).
  - Blocks live SCME deployment unless all 15 prerequisites are verified AND explicit human commissioning approval (`_SCME_COMMISSIONING_APPROVED=true` + non-empty `_SCME_COMMISSIONING_APPROVAL_REF`) is recorded:
    1. Dedicated `curriculum_scme` PG17 DB provisioned on existing shared-core Cloud SQL instance (reconciled live instance name).
    2. Dedicated restricted non-owner `scme_runtime_user` (`NOBYPASSRLS`, non-superuser) separated from `scme_migrator`.
    3. Zero Supabase fallback verified in manifest and runtime.
    4. Bidirectional standalone school-instance DB separation guard verified.
    5. Dedicated Secret Manager DB secrets (`curriculum-scme-postgres-runtime-url` & `curriculum-scme-postgres-migration-url`) provisioned & bound.
    6. SCME vault and control-plane Secret Manager bindings verified (`curriculum-scme-storage-vault-keys`, `curriculum-scme-storage-vault-active-key-id`, `curriculum-control-plane-secret`).
    7. Cloud KMS `curriculum-scme-master-key` & `scme-runtime` IAM (`roles/cloudkms.cryptoKeyEncrypterDecrypter`) verified.
    8. SCME schema migrations applied to `curriculum_scme` via separate migration credential.
    9. Cloud Run `curriculum-scme` configured with `run.googleapis.com/ingress: internal`, `--no-allow-unauthenticated`, and zero `allUsers`/`allAuthenticatedUsers`.
    10. Backend-to-SCME OIDC caller allowlist (`backend-runtime@...`) and `roles/run.invoker` verified.
    11. Independent PIAM enforcement & central audit-signing separation of duties verified.
    12. Shared-core Cloud SQL connection budget (`PG_POOL_MAX <= 3`, `maxScale <= 6`, `<= 18` total) verified.
    13. Tenant/school credential isolation & negative security tests verified.
    14. Fail-closed `/readyz` startup probe and `SIGTERM` graceful shutdown verified.
    15. Explicit human commissioning approval recorded.

---

## 6. Unified Backend Internal Ingress & Connectivity Blocker Report (Priority 3 & Decision 4)

- **Retained Policy**: `unified-backend` retains **`run.googleapis.com/ingress: internal`** (aligned in `deploy/cloud-run/unified-backend-service.yaml`, `deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml`, and `scripts/cloudbuild/deploymentHelpers.ts`). Ingress must **never** be weakened to `all`.
- **Verified Live & Repository Findings**:
  - `gcloud compute networks vpc-access connectors list` returned `PERMISSION_DENIED` (`vpcaccess.connectors.list`) — **access limitation, not proof that no connector exists**.
  - Live Cloud Run template annotations on `curriculum-server`, `curriculum-flow`, `unified-backend`, and `curriculum-scme` show **no VPC connector (`run.googleapis.com/vpc-access-connector`) and no Direct VPC egress (`run.googleapis.com/network-interfaces`)** configured.
  - `apps/curriculum-server/server.ts:127` and `apps/curriculum-flow/server.ts:127` proxy `/api/*` via `server/security/frontendBackendProxy.ts` to `UNIFIED_BACKEND_URL`, forwarding browser `Authorization` headers without minting a Google OIDC identity token (`X-Serverless-Authorization` / Cloud Run IAM invoker).
  - Live `unified-backend` has `null` Cloud Run IAM bindings, `gcr.io/cloudrun/placeholder`, 0 env vars, and 0 Secret Manager bindings.
  - `deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml:419–445` runs HTTP health checks (`curl`) against `SERVICE_URL`, which default public Cloud Build worker pools cannot reach on an `--ingress=internal` service.
- **Documented Stage 5 Prerequisites (Must Be Resolved, Never Worked Around by Weakening Ingress)**:
  1. Verify with VPC Access / Compute Network viewer permissions whether a VPC connector or Direct VPC egress subnet exists in `europe-west1`.
  2. Establish and attach the frontend-to-backend VPC egress path on `curriculum-server` and `curriculum-flow` so traffic reaches internal `unified-backend`.
  3. Establish a valid Google Cloud Run service-to-service authentication and invocation model (`roles/run.invoker` for `cs-frontend-runtime` and `cf-frontend-runtime` + OIDC identity token minting in `frontendBackendProxy.ts`, distinct from end-user browser `Authorization` headers).
  4. Establish a private Cloud Build worker pool or authorized VPC-connected verification runner for post-deployment `/healthz`, `/api/health`, and `/` checks.
  5. Complete approved `unified-backend` env var & Secret Manager bootstrap and `curriculum-ci-deployer` `actAs` binding on `backend-runtime@...`.

---

## 7. Out-of-Scope Services, Legacy Triggers & Preserved Local Artifacts

- **`curriculum-provisioning-agent` (Decision 6B — Out of Stage 4–5 Scope)**:
  - Live state: `curriculum-provisioning-agent-00004-zkf`, `gcr.io/cloudrun/placeholder`, `provisioning-agent-runtime@...`, `ingress: internal`, `null` IAM.
  - Repository state: only `server/cipaAgentService.ts`; **no speculative HTTP wrapper or Dockerfile created**.
  - Architectural decisions required before future scoping: (1) intended entry point and hosting model, (2) HTTP service vs. worker vs. governed execution component, (3) invocation contract, (4) dependencies and runtime identity, (5) boundary with `provisioning-orchestrator` and CS-IIME, and (6) approval and authorization gates.
- **Obsolete Cloud Run Service (`curriculumflow`)**: Runs `scratch` under `797788066041-compute@...`. Out of scope; untouched unless separately authorized.
- **Legacy Cloud Build Console Triggers Observed Live in `europe-west1` (4 Active + 1 Disabled)**:
  - `cloudrun-curriculum-provisioning-agent-europe-west1-beresdowami` (failing: trailing hyphen in `_REPO_NAME` + missing root `Dockerfile`).
  - `cloudrun-curriculum-flow-europe-west1-beresdowds-afk-Curricucdh` (failing: missing root `Dockerfile`).
  - `cloudrun-curriculum-backend-europe-west1-beresdowds-afk-Currcyv` (failing: missing root `Dockerfile` + wrong target service `curriculum-backend`).
  - `cloudrun-curriculumserver--git2-europe-west1-beresdowds-afk-vtw` (buildpacks push to hardcoded tag `:f0c6b21f...`, zero deploy step).
  - `cloudrun-curriculum-server-git-africa-south1-east-forte-fabrhfg` (`disabled: true`).
  - *Action*: Untouched in Stage 4; disable/retire only under explicit Stage 5/7 operational approval after Cloud Build parity verification.
- **GitHub Actions Workflows & Legacy Execution Adapters — COMPLETELY RETIRED & DELETED**:
  - GitHub is source-code VCS **only**; Google Cloud Build is the **sole CI/CD and infrastructure-execution authority**.
  - All 8 legacy `.github/workflows/*.yml` files and `server/csiime/githubActionsAdapter.ts` have been deleted (`0` workflow files remain), legacy `/api/v1/csiime/github/*` routes return HTTP `410 Gone` (`GITHUB_ACTIONS_EXECUTION_RETIRED`), and `server/csiime/cloudBuildExecutionAdapter.ts` is the sole authoritative Path B execution adapter.
  - Anti-reintroduction enforcement (all 14 invariants) is active in `scripts/governance/verify-cicd-authority.ts` (`npm run verify:cicd-authority`), wired into `deploy/cloud-build/validation.cloudbuild.yaml` and `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml`, and verified by `server/verification/githubActionsRetirementGovernance.test.ts`.
  - See `docs/infrastructure/CLOUD_BUILD_TRIGGER_RECONCILIATION.md` and `docs/security/GITHUB_ACTIONS_WIF_RETIREMENT_RECONCILIATION.md` for live GCP trigger and WIF cleanup reconciliation.
- **Preserved Local Termux Untracked Files on `infra/scme-cloud-build-validation`**:
  - `.scme-validation/`, `deploy/cloud-build/curriculum-scme.cloudbuild.yaml`, `deploy/cloud-build/curriculum-scme.cloudbuild.yaml.backup`.
  - Preserved untouched outside tracked repository state; production pipelines standardize exclusively on **PostgreSQL 17** (`postgres:17-alpine`) and never use test-only credentials in production config, Secret Manager, or deployment defaults.
