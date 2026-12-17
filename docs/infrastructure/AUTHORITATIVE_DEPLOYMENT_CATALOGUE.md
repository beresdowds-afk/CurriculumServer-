# Curriculum Server — Authoritative Deployment Catalogue

- **Repository**: `beresdowds-afk/CurriculumServer-` (approved production branch: `main`)
- **GCP Project**: `curious-subject-477114-e4` (Project Number: `797788066041`)
- **Primary Region**: `europe-west1`
- **Developer Connect Link (Verified Live)**: `projects/curious-subject-477114-e4/locations/europe-west1/connections/connection-bvijrxk/gitRepositoryLinks/beresdowds-afk-CurriculumServer-`
- **Authoritative Control Planes**:
  - **GitHub**: Source-code repository and version history only.
  - **Google Cloud Build**: Authoritative validation, build, deployment, and approved provisioning execution plane.
  - **PIAM**: Independent authorization authority (Cloud Build never manufactures, bypasses, or replaces PIAM approval).
  - **CS-IIME**: Governed infrastructure execution and migration authority (strictly separate from SCME).
- **Evidence Snapshot Date**: 17 December 2026 (live GCP read-only observations under `adebayoolusola39@gmail.com`).

> **Evidence Classification Key**: Every entry below explicitly distinguishes **(1) Verified Live GCP State**, **(2) Repository Declaration**, **(3) Access-Restricted / Unverified (`PERMISSION_DENIED`)**, and **(4) Stage 5+ Prerequisite**. A `PERMISSION_DENIED` result is never treated as proof that a resource does not exist.

---

## 1. Authoritative Four-Application Deployment Catalogue

| Attribute | 1. Curriculum Server | 2. Curriculum Flow | 3. Unified Backend | 4. Curriculum SCME |
|---|---|---|---|---|
| **Cloud Run Service & Region** | `curriculum-server` (`europe-west1`) | `curriculum-flow` (`europe-west1`) | `unified-backend` (`europe-west1`) | `curriculum-scme` (`europe-west1`) |
| **Role & Architectural Boundary** | Public frontend (`curriculumserver.com.ng`, `www.curriculumserver.com.ng`) + `/api/*` proxy to `unified-backend` | Public frontend (`curriculumflow.com.ng`, `www.curriculumflow.com.ng`, `*.curriculumflow.com.ng`) + `/api/*` proxy to `unified-backend` | API-only control plane & backend (`UNIFIED_BACKEND_API_ONLY=true`; zero HTML) | Standalone Central Secrets & Credentials Management Engine (**separate from CS-IIME**) |
| **Source Entry Point & Build Script** | `apps/curriculum-server/server.ts` (`npm run build:server && npm run build:server:runtime` → `dist/server-app/` + `dist/server-runtime/index.cjs`) | `apps/curriculum-flow/server.ts` (`npm run build:flow && npm run build:flow:runtime` → `dist/flow-app/` + `dist/flow-runtime/index.cjs`) | `server.ts` (`npm run build:backend` → `dist/server.cjs` + `src/db/migrations/`) | `apps/scme/server.ts` (`npm run build:scme` → `dist/scme/server.cjs` + `src/db/migrations/`) |
| **Dockerfile** | `apps/curriculum-server/Dockerfile` | `apps/curriculum-flow/Dockerfile` | `apps/unified-backend/Dockerfile` | `apps/scme/Dockerfile` |
| **Cloud Build Pipeline** | `deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml` | `deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml` | `deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml` | `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` |
| **Cloud Build Trigger & Location** | `curriculum-deploy-curriculum-server` (`europe-west1`, push `^main$`, routine automatic post-validation; **not yet registered live**) | `curriculum-deploy-curriculum-flow` (`europe-west1`, push `^main$`, routine automatic post-validation; **not yet registered live**) | `curriculum-deploy-unified-backend` (`europe-west1`, push `^main$`, routine automatic post-validation; **not yet registered live**) | `curriculum-deploy-curriculum-scme` (`europe-west1`, push `^main$`, routine automatic post-validation after Stage 5 bootstrap; **not yet registered live**) |
| **Canonical Artifact Registry Image** | `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-server` | `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-flow` | `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/unified-backend` | `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-scme` |
| **Image Tag & Digest Policy (Decision 5)** | Full 40-char Git commit SHA tag; deploy strictly by `@sha256:` digest; **Docker `:latest` strictly prohibited** | Full 40-char Git commit SHA tag; deploy strictly by `@sha256:` digest; **Docker `:latest` strictly prohibited** | Full 40-char Git commit SHA tag; deploy strictly by `@sha256:` digest; **Docker `:latest` strictly prohibited** | Full 40-char Git commit SHA tag; deploy strictly by `@sha256:` digest; **Docker `:latest` strictly prohibited** |
| **Live Cloud Run Revision & Image (Verified 17 Dec 2026)** | `curriculum-server-00018-shn` — `cloud-run-source-deploy/curriculumserver/curriculum-server@sha256:b077c4eb...` (legacy buildpacks image) | `curriculum-flow-00005-hxj` — `curriculum-registry/curriculum-flow@sha256:e1d9c452...` (tag `flow-candidate-20261211`) | `unified-backend-00002-k2d` — **`gcr.io/cloudrun/placeholder`** (never deployed from real app image) | **No ready revision / no URL** — `curriculum-scme/scme-api:REPLACE_WITH_BUILD_TAG` (placeholder; `curriculum-scme` AR repo is empty) |
| **Runtime Service Account (Verified Live = Repo)** | `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` *(Decision 3: retain live SA; `vertex-express` untouched)* | `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | `scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| **Ingress & Invocation Posture** | Live: `all`; IAM: `curriculum-ci-deployer` (`run.developer`), `797788066041-compute` (`run.invoker`, no `allUsers` — preserve untouched pending audit) | Live: `all`; IAM: `curriculum-ci-deployer` (`run.developer`), `allUsers` (`run.invoker`) | **Live & Repo (Decision 4): `internal`**; IAM: `null` (must establish VPC egress + service-to-service OIDC/IAM invocation; never weaken to `all`) | **Live & Repo: `internal`**, `--no-allow-unauthenticated`; IAM: `null` (must grant `backend-runtime` `run.invoker` + enforce OIDC caller allowlist) |
| **Live vs. Repo Env Vars & Secrets** | Live: `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION` only. Repo (`curriculum-server-service.yaml`): adds `NODE_ENV`, `PORT`, `APP_IDENTITY`, `UNIFIED_BACKEND_URL`. Zero secrets. | Live: **none**. Repo (`curriculum-flow-service.yaml`): `NODE_ENV`, `PORT`, `APP_IDENTITY`, `UNIFIED_BACKEND_URL`. Zero secrets. | Live: **0 env vars, 0 secrets**. Repo (`unified-backend-service.yaml`): 40+ non-secret env vars + 11 Secret Manager bindings (`curriculum-postgres-runtime-url`, `curriculum-control-plane-secret`, OIDC, CS-IIME, etc.). | Live: **0 env vars, 0 secrets**. Repo (`curriculum-scme-service.yaml`): 21 non-secret env vars + **4 source-verified Secret Manager bindings** (see Section 5). |
| **Health Checks** | `/healthz` (startup/liveness), `/` (HTML with `data-app-identity="curriculum_server"`) | `/healthz` (startup/liveness), `/` (HTML with `data-app-identity="curriculum_flow"`) | `/healthz` (startup/liveness), `/api/health`, `/` (JSON `"mode":"api_only"`, zero HTML) | `/readyz` (startup/readiness probe: hydration, KMS, DB, outbox, audit), `/api/v1/scme/health` & `/healthz` (liveness) |
| **Planned Live Activation Order** | Stage 5/6 (after SCME & backend connectivity verified) | Stage 5/6 (after SCME & backend connectivity verified) | Stage 5/6 (after SCME, VPC/OIDC connectivity, backend bootstrap & `actAs` verified) | **1st planned Stage 5 live deployment** (only after all Section 5 prerequisites are verified) |

---

## 2. Routine vs. Privileged Trigger Policy (Decision 2)

| Tier | Trigger Name | Config File | Execution Identity | Event / Branch | Human Approval Gate | Status in GCP (17 Dec 2026) |
|---|---|---|---|---|---|---|
| **Tier A — Validation** | `curriculum-pr-validation` | `deploy/cloud-build/validation.cloudbuild.yaml` | `scme-build-validator@...` | PR → `^main$` | None (zero mutation authority) | Not yet registered |
| **Tier A — Validation** | `curriculum-main-validation` | `deploy/cloud-build/validation.cloudbuild.yaml` | `scme-build-validator@...` | Push `^main$` | None (zero mutation authority) | Not yet registered |
| **Tier A — Validation** | `curriculum-manual-validation` | `deploy/cloud-build/validation.cloudbuild.yaml` | `scme-build-validator@...` | Manual | None (zero mutation authority) | Not yet registered |
| **Tier A — Shell Audit** | `shell-script-governance-pr-gate` | `deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml` | `scme-build-validator@...` | PR → `^main$` | None (read-only audit) | Not yet registered |
| **Tier A — Shell Audit** | `shell-script-governance-scheduled-audit` | `deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml` | `scme-build-validator@...` | Scheduled / Manual | None (read-only audit) | Not yet registered |
| **Tier A — Routine App Deploy** | `curriculum-deploy-curriculum-server` | `deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml` | `curriculum-ci-deployer@...` | Push `^main$` (zero PR) | **Automatic after validation** (Decision 2) | Not yet registered |
| **Tier A — Routine App Deploy** | `curriculum-deploy-curriculum-flow` | `deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml` | `curriculum-ci-deployer@...` | Push `^main$` (zero PR) | **Automatic after validation** (Decision 2) | Not yet registered |
| **Tier A — Routine App Deploy** | `curriculum-deploy-unified-backend` | `deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml` | `curriculum-ci-deployer@...` | Push `^main$` (zero PR) | **Automatic after validation** (Decision 2) | Not yet registered |
| **Tier A — Routine App Deploy** | `curriculum-deploy-curriculum-scme` | `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` | `curriculum-ci-deployer@...` | Push `^main$` (zero PR) | **Automatic after validation** (Decision 2; after Stage 5 bootstrap) | Not yet registered |
| **Tier B — Privileged Infra** | `curriculum-csiime-governed-execution` | `deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml` | `curriculum-ci-deployer@...` | Manual `^main$` ONLY | **MANDATORY (`approvalRequired: true`) + PIAM** | Not yet registered |
| **Tier B — Privileged DB** | `curriculum-provision-postgresql-databases` | `deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml` | `curriculum-ci-deployer@...` | Manual `^main$` ONLY | **MANDATORY (`approvalRequired: true`) + PIAM** | Not yet registered |
| **Tier B — PIAM Coordination** | `curriculum-piam-governance-coordination` | `deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml` | `scme-build-validator@...` | Manual `^main$` ONLY | **MANDATORY (`approvalRequired: true`)** (read-only; never fabricates PIAM) | Not yet registered |
| **Tier B — Controlled Script** | `shell-script-controlled-execution` | `deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml` | Scoped per CS-IIME decision | Manual | **MANDATORY (`approvalRequired: true`) + CS-IIME/CFIPRE** | Not yet registered |
| **Tier C — Destructive** | `curriculum-csiime-destructive-decommission` | `deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml` | `curriculum-ci-deployer@...` | Manual `^main$` ONLY | **MANDATORY (`approvalRequired: true`) + short-lived PIAM + destructive token** | Not yet registered |

> **Non-Negotiable Boundary**: Automatic shared-platform deployment applies **exclusively** to the four routine application triggers above and must **never** weaken approval gates for new shared infrastructure, PostgreSQL provisioning, PIAM coordination, CS-IIME execution, destructive decommission, or any standalone school-instance provisioning.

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
| Developer Connect Fetch | `connection-bvijrxk` | Not yet tested under `curriculum-ci-deployer` | **UNVERIFIED** | Verify whether Cloud Build P4SA handles Developer Connect fetch or scoped `roles/developerconnect.readTokenAccessor` is needed |

> **Preserved Untouched**: `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` is left completely untouched pending a separate evidence-based audit; Gemini/Vertex SDK and authentication verification is deferred to the GitHub Agent migration preflight (Decision 3).

---

## 5. Curriculum SCME Stage 5 Readiness & Source-Verified Secret/KMS Reconciliation (Priority 4 & Decision 6A)

- **Identity & Role**: `curriculum-scme` is the standalone **Central Secrets & Credentials Management Engine** (`apps/scme/server.ts`), packaged via `apps/scme/Dockerfile` into `dist/scme/server.cjs`, strictly separate from **CS-IIME**.
- **Canonical Image Destination**: `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-scme` (strict 40-char commit SHA + `@sha256:` digest; dedicated empty `curriculum-scme` AR repo is NOT used).
- **Source-Verified Secret Manager Dependencies** (reconciled against `apps/scme/server.ts:133–152`, `server/scme/scmeDatabaseRuntime.ts:125–137`, `server/scme/scmeServiceAuth.ts:170–174`, `server/scme/encryptionProvider.ts:50–182`, and `deploy/cloud-run/curriculum-scme-service.yaml:104–123`):

| Env Var | Source-Verified Secret Manager Name | Live Visibility (`adebayoolusola39@gmail.com`) | Notes |
|---|---|---|---|
| `DATABASE_URL` | `curriculum-postgres-runtime-url` | **CONFIRMED LIVE** | Non-owner runtime DB role (`scmeDatabaseRuntime.ts` forbids `MIGRATION_DATABASE_URL`) |
| `STORAGE_VAULT_KEYS` | `curriculum-scme-storage-vault-keys` | Not returned *(verify with Secret Manager viewer)* | Required by `ScmeEncryptionProvider` (`encryptionProvider.ts:50,64,94`) |
| `STORAGE_VAULT_ACTIVE_KEY_ID` | `curriculum-scme-storage-vault-active-key-id` | Not returned *(verify with Secret Manager viewer)* | Active key version identifier for `STORAGE_VAULT_KEYS` |
| `CONTROL_PLANE_SECRET` | `curriculum-control-plane-secret` | Not returned *(verify with Secret Manager viewer)* | Min 32 chars; HMAC-SHA256 principal context binding (`apps/scme/server.ts:143`, `scmeServiceAuth.ts:170`) |

- **Source-Verified Cloud KMS Reference (Non-Secret Env Var)**:
  - `SCME_KMS_KEY_RESOURCE` = `projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key` (`apps/scme/server.ts:141,188–194`; `encryptionProvider.ts:151–182`).
  - Live KMS inspection under `adebayoolusola39@gmail.com` returned `PERMISSION_DENIED` (`cloudkms.keyRings.list` / `cloudkms.cryptoKeys.list`) — **UNVERIFIED**, not assumed absent.
  - Strict separation of duties enforced in `apps/scme/server.ts:130`: refuses boot if `AUDIT_SIGNING_KMS_KEY_VERSION` is ever present.
- **Stage 5 Mandatory Prerequisites Before First Live SCME Deployment**:
  1. Resolve read-access check with a principal holding `roles/secretmanager.viewer` and `roles/cloudkms.viewer` to verify (or separately approve provisioning of) the 3 non-DB SCME secrets and `curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key`.
  2. Authorize least-privilege IAM for `scme-runtime@...` (currently 0 visible project roles): `roles/logging.logWriter`, `roles/monitoring.metricWriter`, per-secret `roles/secretmanager.secretAccessor` on the 4 SCME secrets, and `roles/cloudkms.cryptoKeyEncrypterDecrypter` on `curriculum-scme-master-key`.
  3. Authorize `curriculum-ci-deployer` `roles/iam.serviceAccountUser` on `scme-runtime@...` and `roles/logging.logWriter`.
  4. Apply approved initial env vars and 4 Secret Manager mounts from `deploy/cloud-run/curriculum-scme-service.yaml` to live `curriculum-scme` (currently 0 env vars, 0 secrets; `deploy-curriculum-scme.cloudbuild.yaml` now fails closed with `SCME_BOOTSTRAP_INCOMPLETE` until attached).
  5. Authorize `roles/run.invoker` on `curriculum-scme` for `backend-runtime@...` (and authorized internal verification caller), keeping zero `allUsers` / `allAuthenticatedUsers` bindings.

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
- **Legacy GitHub Actions Workflows (`.github/workflows/*.yml`, all 8 files)**: Preserved 100% intact during Stage 4; retirement requires Stage 7 soak verification and explicit human approval.
- **Preserved Local Termux Untracked Files on `infra/scme-cloud-build-validation`**:
  - `.scme-validation/`, `deploy/cloud-build/curriculum-scme.cloudbuild.yaml`, `deploy/cloud-build/curriculum-scme.cloudbuild.yaml.backup`.
  - Preserved untouched; note that the local untracked `curriculum-scme.cloudbuild.yaml` uses `postgres:16-alpine` and a test-only `CONTROL_PLANE_SECRET` — keep test-only credentials strictly isolated from production config, Secret Manager, and deployment defaults.
