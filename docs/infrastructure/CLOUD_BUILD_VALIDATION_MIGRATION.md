# Cloud Build Software Validation Migration (Assignment 1)

**Project:** Curriculum Server
**GitHub Repository:** `beresdowds-afk/CurriculumServer-` (default branch: `main`)
**GCP Project:** `curious-subject-477114-e4` (Project Number: `797788066041`)
**GCP Region:** `europe-west1`
**Authoritative Execution Control Plane (Software Validation):** Google Cloud Build
**GitHub Role:** Source-code repository and version-control system (VCS) only

> **Stage 4 Live-GCP Reconciliation Note:** Live GCP audit confirmed that `cloudbuild-governance-sa` does not exist and will **not** be created. All active validation triggers (`deploy/cloud-build/validation-triggers.yaml`, `deploy/cloud-build/shell-script-governance-triggers.yaml`) now reuse existing `scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com` (verified project roles: `roles/logging.logWriter`, `roles/storage.objectViewer`; zero deploy/AR/secret/admin roles, subject to Stage 5 resource-level IAM verification). See `docs/infrastructure/AUTHORITATIVE_DEPLOYMENT_CATALOGUE.md` for the authoritative live-vs-repo record.

---

## 1. Scope & Architectural Boundary

### Assignment 1 Scope (Implemented Here)
This assignment establishes **Google Cloud Build** as the authoritative software validation and build-verification execution engine for `Curriculum Server`, replacing the software validation responsibilities currently split across `.github/workflows/*.yml`:

- Source-code retrieval via the existing GitHub repository connection (`beresdowds-afk/CurriculumServer-`, `europe-west1`)
- Reproducible dependency installation (`npm ci` locked to `package-lock.json`)
- TypeScript strict-null compilation and type checking (`npm run typecheck`)
- ESLint static analysis with zero errors and zero warnings (`npm run lint:eslint`)
- Static SQL migration discovery and checksum verification (`npm run test:migrations:static`)
- Read-only shell-script governance baseline & drift verification (`scripts/governance/shell-script-governance.sh check`)
- Read-only PostgreSQL provisioning script syntax verification (`bash -n deploy/provision-postgresql-databases.sh`)
- Static P3 security readiness verification (`scripts/verify-p3-production-readiness.ts`)
- PIAM governance test suite (`scripts/piam-governance/*.test.mjs`)
- Siamese frontend separation & landing-page isolation tests (`npm run test:separation`, `LandingPageFooterAndGenerator.test.tsx`)
- No-Firestore architecture boundary test (`server/security/centralFirebaseArchitecture.test.ts`)
- Full unit, security, workflow, and API test suite (`npm test`)
- Ephemeral PostgreSQL 17 integration testing on the `cloudbuild` Docker network:
  - Full migration execution (`npm run db:migrate`, `npm run db:migrate:status`)
  - Non-owner least-privilege `curriculum_runtime` role (`NOSUPERUSER`, `NOBYPASSRLS`) across all 10 required schemas with `control_plane.authorization_context_keys` explicitly revoked
  - Full test suite with RLS enabled (`npm test`)
  - Mandatory PostgreSQL acceptance suite (`npm run test:postgres:acceptance`, zero skips)
  - SCME durable persistence & outbox PostgreSQL tests (`npm run test:scme`)
  - CS-IIME, verification, and Stage 5 production acceptance tests
- Production bundle compilation (`npm run build:all`), Siamese isolation checks, canonical Cloud Run manifest runtime SA/ingress checks, and standalone runtime `/healthz` smoke tests
- Dockerfile dry-run builds (all 4 service Dockerfiles, **NO push, NO deploy**)
- Machine-readable JSON validation report emission (`CLOUD_BUILD_VALIDATION_REPORT`) to Cloud Logging

### Explicitly Out of Scope (Deferred to Assignment 2 / Preserved Intact)
1. **Production Deployment Responsibilities:** Cloud Run deployment migration (`cloudbuild.yaml`, live `cloudrun-*` triggers, Artifact Registry image pushes, Secret Manager runtime bindings, and production cutover) is explicitly deferred to Assignment 2.
2. **Rollback Preservation:** All eight existing workflows under `.github/workflows/` remain completely intact and unmodified as rollback references until live Cloud Build triggers are verified in `curious-subject-477114-e4`.
3. **Shell Script Governance Baseline:** Zero new `.sh` files were added (maintaining the audited 18-script baseline in `scripts/governance/reviewed-script-baseline.json`).

---

## 2. Deliverable Artifacts Created

| Artifact | Purpose |
| --- | --- |
| `deploy/cloud-build/validation.cloudbuild.yaml` | Authoritative 10-step Cloud Build validation pipeline (validation-only; zero deploy, zero Artifact Registry push, zero Secret Manager mounts). |
| `deploy/cloud-build/validation-triggers.yaml` | Declarative repository integration & non-overlapping trigger specification (`curriculum-pr-validation`, `curriculum-main-validation`, `curriculum-manual-validation`). |
| `scripts/cloudbuild/validationHelpers.ts` | Strictly typed TypeScript CLI & library enforcing the least-privilege validation identity boundary, ephemeral PostgreSQL 17 non-owner runtime role setup across 10 schemas, and structured JSON validation report emission. |
| `server/verification/cloudBuildValidationPipeline.test.ts` | Automated governance and unit test suite enforcing security boundaries, trigger invariants, rollback preservation of all 8 GitHub Actions workflows, and helper correctness. |
| `docs/infrastructure/CLOUD_BUILD_VALIDATION_MIGRATION.md` | This governance document (identity & IAM assessment, 8-workflow mapping, Artifact Registry assessment, and live operator activation checklist). |

---

## 3. Complete Mapping: Existing GitHub Actions Workflows → Cloud Build Validation

All 8 existing workflows under `.github/workflows/` were inspected. Every software validation and build-verification job is mapped below; production deployment and privileged infrastructure execution jobs remain explicitly gated for Assignment 2 or Path B governance.

| # | Existing GitHub Actions Workflow | Existing Validation Jobs / Steps | Cloud Build Replacement (`deploy/cloud-build/validation.cloudbuild.yaml`) | Assignment 1 Status & Scope Boundary |
| --- | --- | --- | --- | --- |
| 1 | `.github/workflows/ci.yml` | `software-validation` (`npm ci`, `typecheck`, `lint:eslint`, `test:migrations:static`, `verify-p3-production-readiness.ts`, `piam-governance/*.test.mjs`, `npm test`, `build:all`) + `postgres-integration` (`postgres:17`, `db:migrate`, `db:migrate:status`, non-owner `curriculum_runtime` on 10 schemas, `npm test`, `test:postgres:acceptance`) | Steps 2–8 (`install-dependencies-reproducibly`, `static-analysis-and-governance-gates`, `software-unit-security-and-piam-tests`, `start-ephemeral-postgres17`, `postgres-migrations-rls-and-acceptance-tests`, `stop-ephemeral-postgres17`, `production-build-and-smoke-validation`) | **Fully replaced** for PR, `main`, and manual runs. Original `.yml` preserved intact as rollback reference. |
| 2 | `.github/workflows/deploy-curriculum-server.yml` | Validation-only: `npm ci`, `npm run lint`, canonical SA check (`cs-frontend-runtime`), `test:separation`, `LandingPageFooterAndGenerator.test.tsx`, `build:server` + `build:server:runtime`, Dockerfile dry-run | Steps 2, 3, 4, 8, 9 (`_VALIDATION_SCOPE=full` or `curriculum-server`) | **Validation fully replaced** (including standalone runtime `/healthz` smoke test + `apps/curriculum-server/Dockerfile` dry-run). Production deployment remains in `cloudbuild.yaml` / Assignment 2. |
| 3 | `.github/workflows/deploy-curriculum-flow.yml` | Validation-only: `npm ci`, `npm run lint`, canonical SA check (`cf-frontend-runtime`), `test:separation`, `LandingPageFooterAndGenerator.test.tsx`, `build:flow` + `build:flow:runtime`, Dockerfile dry-run | Steps 2, 3, 4, 8, 9 (`_VALIDATION_SCOPE=full` or `curriculum-flow`) | **Validation fully replaced** (including standalone runtime `/healthz` smoke test + `apps/curriculum-flow/Dockerfile` dry-run). Production deployment remains in `cloudbuild.yaml` / Assignment 2. |
| 4 | `.github/workflows/deploy-unified-backend.yml` | `validate`: `npm ci`, `lint`, `test:migrations:static`, backend security/persistence tests, `build:backend`, API-only smoke checks, Dockerfile dry-run; `deploy`: gated | Steps 2, 3, 4, 8, 9 (`_VALIDATION_SCOPE=full` or `unified-backend`; `apps/unified-backend/Dockerfile` dry-run + `backend-runtime` manifest assertion) | **Validation replaced.** `deploy` job explicitly **out of scope** (Assignment 2). |
| 5 | `.github/workflows/deploy-curriculum-scme.yml` | `validate`: `typecheck`, `eslint`, `test:migrations:static`, SCME tests, `build:scme`, `scme-runtime` + `ingress: internal` checks, Dockerfile dry-run; `validate-postgres`: `postgres:17-alpine` + `db:migrate` + `test:scme`; `deploy`: gated | Steps 2–9 (`_VALIDATION_SCOPE=full` or `curriculum-scme`; includes `postgres:17-alpine` + `db:migrate` + `npm run test:scme` + `apps/scme/Dockerfile` dry-run + `scme-runtime` & `ingress: internal` checks) | **Validation & PostgreSQL integration replaced.** `deploy` job explicitly **out of scope** (Assignment 2). |
| 6 | `.github/workflows/provision-postgresql-databases.yml` | `verify-postgresql-provisioning`: `postgres:17`, `bash -n deploy/provision-postgresql-databases.sh`, `test:migrations:static`, `centralFirebaseArchitecture.test.ts`, migrations/runtime role verification, `test:postgres:acceptance`, `p3SecurityIntegrity` / `csiime` / `verification` / `stage5ProductionAcceptance`; `provision-target-postgresql`: gated | Steps 3, 4, 5, 6 (`bash -n deploy/provision-postgresql-databases.sh`, `bash -n deploy/deploy-central-curriculum-textbook-databases.sh`, `centralFirebaseArchitecture.test.ts`, ephemeral PG17 migrations + non-owner role + `test:postgres:acceptance` + `p3SecurityIntegrity` / `csiime` / `verification` / `stage5ProductionAcceptance`) | **Pre-provisioning software & PostgreSQL verification replaced.** Live database provisioning (`provision-target-postgresql`) remains out of scope (Path B / operator-approved provisioning). |
| 7 | `.github/workflows/piam-human-in-the-loop.yml` | `preflight`: `piam-governance` tests, `postgres:17` migrations/runtime role/acceptance, `build:all`; human-in-the-loop approval stages | Steps 3, 4, 5, 6, 8 (`_VALIDATION_SCOPE=full` or `piam`) | **Automated preflight software & PostgreSQL verification replaced.** Manual human-approval workflow preserved intact. |
| 8 | `.github/workflows/csiime-governed-execution.yml` | Path B privileged CS-IIME governed infrastructure execution worker | **Not migrated in Assignment 1** (shell-script audit & controlled execution already governed via `deploy/cloud-build/shell-script-governance-*.cloudbuild.yaml`; read-only baseline check runs in Step 3.4) | **Out of scope** for Assignment 1. Preserved intact. |

---

## 4. Service Identity Documentation & IAM Permission Assessment (Deliverables 5 & 6)

### 4.1 Evaluation of Existing Project Identities

No new GCP service account was created during this assignment. Every existing documented identity in `curious-subject-477114-e4` was assessed against the Section 3 Service Identity Policy:

| Service Account | Existing Purpose & Privileges | Suitable for Software / PR Validation? | Rationale |
| --- | --- | --- | --- |
| `cloudbuild-governance-sa@curious-subject-477114-e4.iam.gserviceaccount.com` | Existing documented least-privilege Cloud Build governance audit identity (`deploy/cloud-build/shell-script-governance-triggers.yaml`, `docs/governance/SHELL_SCRIPT_GOVERNANCE_AND_CONTROL_REPORT.md`). Designed for `roles/logging.logWriter` (+ optional bucket-scoped `roles/storage.objectCreator`). | **YES — Primary Reuse Candidate (subject to live GCP preflight verification)** | Holds zero Cloud Run deploy, zero Artifact Registry write, zero Secret Manager access, and zero IAM/database mutation privileges. Safe for PR, `main`, and manual software validation. |
| `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | Privileged CI/CD deployer holding `roles/run.developer` / `roles/run.admin`, `roles/artifactregistry.writer`, `roles/iam.serviceAccountUser` on runtime SAs, and exclusive non-human `roles/secretmanager.secretAccessor` on `curriculum-postgres-migration-url` and `curriculum-control-plane-secret`. | **NO — Explicitly Prohibited (Blocked Fail-Closed in Step 1 & Step 2)** | Allowing pull requests or general software validation to run as `curriculum-ci-deployer` would expose production deployment, Artifact Registry push, and database migration credentials to unreviewed PR code. |
| `797788066041-compute@developer.gserviceaccount.com` | Default Compute Engine service account (broad default project permissions). | **NO — Explicitly Prohibited (Blocked Fail-Closed)** | Violates least privilege; must never execute Cloud Build validation. |
| `797788066041@cloudbuild.gserviceaccount.com` | Legacy default Cloud Build service account. | **NO — Explicitly Prohibited (Blocked Fail-Closed on all validation contexts)** | Historically accumulates broad build/deploy roles (`roles/cloudbuild.builds.builder`, Artifact Registry / Cloud Run bindings). Unsafe for validation builds. |
| `cs-frontend-runtime@`, `cf-frontend-runtime@`, `backend-runtime@`, `scme-runtime@`, `provisioning-agent-runtime@`, `billing-payments-runtime@`, `payment-provider-provisioner-runtime@` | Production Cloud Run runtime identities. | **NO — Protected & Explicitly Prohibited (Blocked Fail-Closed)** | Runtime service identities must never be reused by CI/CD or modified for software validation. |
| `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` | Legacy over-privileged service account slated for retirement. | **NO — Explicitly Prohibited (Blocked Fail-Closed)** | Explicitly banned across all pipelines (`cloudbuild.yaml`, `releasePipelineGovernance.test.ts`, and `validationHelpers.ts`). |
| `project-factory@`, `infrastructure-deployer@`, `domain-manager@`, `provisioning-orchestrator@`, `cloud-billing-operator@`, `ais-gemini-key-896645ef4fc7445@` | Infrastructure automation / billing / scoped key identities. | **NO — Explicitly Prohibited (Blocked Fail-Closed)** | Unrelated privileged scopes; excluded from validation execution. |

### 4.2 Minimum IAM Permissions Required for Validation Execution

Cloud Build runs natively inside GCP with an attached service account — **zero Workload Identity Federation (WIF) configuration is required or introduced** for Cloud Build validation.

| Role | Scope | Required? | Purpose |
| --- | --- | --- | --- |
| `roles/logging.logWriter` | Project `curious-subject-477114-e4` | **Required** | Write build step logs and structured `CLOUD_BUILD_VALIDATION_REPORT` JSON records to Cloud Logging (`options.logging: CLOUD_LOGGING_ONLY`). |
| `roles/storage.objectCreator` | Optional: single governance bucket (`gs://curriculum-governance-audit-logs`) | **Optional** | Only if operators choose to archive validation reports to GCS in addition to Cloud Logging. |

**Explicitly Denied Permissions (Must NOT be granted to the validation identity):**
- `roles/run.admin`, `roles/run.developer`, `roles/run.invoker`
- `roles/artifactregistry.writer`, `roles/artifactregistry.repoAdmin`
- `roles/secretmanager.secretAccessor`, `roles/secretmanager.admin`
- `roles/iam.serviceAccountUser`, `roles/iam.securityAdmin`, `roles/editor`, `roles/owner`
- `roles/cloudsql.admin`, `roles/cloudsql.client`

### 4.3 Mandatory Live Preflight & Human Authorization Gate

Because this AI Studio workspace sandbox does not have `gcloud` or live GCP IAM credentials, an authorized operator MUST run the following read-only inspection commands before creating triggers:

```bash
# 1. Inspect existing service accounts in curious-subject-477114-e4
gcloud iam service-accounts list \
  --project=curious-subject-477114-e4 \
  --format='table(email,displayName,disabled)'

# 2. Verify whether cloudbuild-governance-sa already exists and inspect its exact IAM bindings
gcloud projects get-iam-policy curious-subject-477114-e4 \
  --flatten='bindings[].members' \
  --filter='bindings.members:cloudbuild-governance-sa@curious-subject-477114-e4.iam.gserviceaccount.com' \
  --format='table(bindings.role,bindings.members)'

# 3. Inspect existing Cloud Build repository connections and triggers in both global and europe-west1
gcloud builds connections list --project=curious-subject-477114-e4 --region=europe-west1
gcloud builds triggers list --project=curious-subject-477114-e4 --region=europe-west1 --format='table(name,filename,github.pullRequest.branch,github.push.branch,serviceAccount)'
gcloud builds triggers list --project=curious-subject-477114-e4 --region=global --format='table(name,filename,github.pullRequest.branch,github.push.branch,serviceAccount)'
```

> **HUMAN AUTHORIZATION GATE:**
> - **If `cloudbuild-governance-sa@curious-subject-477114-e4.iam.gserviceaccount.com` exists** and its live IAM policy contains **only** `roles/logging.logWriter` (plus optional single-bucket `roles/storage.objectCreator`), **reuse it** without creating any new service account.
> - **If `cloudbuild-governance-sa` does NOT yet exist in live GCP** (or has unexpected privileged roles), **STOP and obtain explicit human authorization** before executing any `gcloud iam service-accounts create` command. Proposed minimal specification for human approval:
>   - Account ID: `cloudbuild-governance-sa` (or approved equivalent)
>   - Project: `curious-subject-477114-e4`
>   - Sole project IAM role: `roles/logging.logWriter`
>   - Zero deploy, zero Artifact Registry write, zero Secret Manager, and zero runtime SA impersonation permissions.

---

## 5. Artifact Registry & Build Integrity Assessment

- **Existing Artifact Registry:** `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry` (regional Docker repository in `europe-west1`).
- **Assignment 1 Policy:** Validation builds **never** push to Artifact Registry and **never** require `roles/artifactregistry.writer`. Step 9 runs local `docker build` dry-runs for all four Dockerfiles (`apps/curriculum-server/Dockerfile`, `apps/curriculum-flow/Dockerfile`, `apps/unified-backend/Dockerfile`, `apps/scme/Dockerfile`) tagged strictly with the sanitized commit SHA (`<service>-validate:<sha>`), verifying container buildability without mutating any registry.
- **Reproducibility & Provenance:**
  - Every validation run enforces `test -f package-lock.json && npm ci`.
  - Floating `:latest` tags are prohibited.
  - Every validation run captures `$COMMIT_SHA` (or `_COMMIT_SHA_OVERRIDE`), `$BUILD_ID`, active service account identity, trigger context, and per-suite status in a structured JSON `CLOUD_BUILD_VALIDATION_REPORT` event emitted to Cloud Logging.

---

## 6. Repository Integration & Trigger Activation Commands (Operator Runbook)

### 6.1 Non-Overlap Verification
The three validation triggers defined in `deploy/cloud-build/validation-triggers.yaml` do **not** overlap with or alter:
1. Existing shell-script governance triggers (`shell-script-governance-pr-gate`, `shell-script-governance-scheduled-audit`, `shell-script-controlled-execution`).
2. Existing Cloud Run push/deployment triggers observed in `europe-west1` (`cloudrun-curriculumserver--git2-...`, `cloudrun-curriculum-flow-...`, `cloudrun-curriculum-backend-...`, `cloudrun-curriculum-provisioning-agent-...`), which remain out of scope until Assignment 2.

### 6.2 Trigger Registration Commands (Run Only After Section 4.3 Preflight Passes)

Reuse the existing `beresdowds-afk/CurriculumServer-` GitHub repository connection in `europe-west1` (do **not** install a second GitHub App or duplicate repository connection):

```bash
PROJECT_ID="curious-subject-477114-e4"
REGION="europe-west1"
VALIDATION_SA="projects/${PROJECT_ID}/serviceAccounts/cloudbuild-governance-sa@${PROJECT_ID}.iam.gserviceaccount.com"

# 1. Pull Request Validation Trigger (requires comment approval for external contributors)
gcloud builds triggers create github \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --name="curriculum-pr-validation" \
  --description="Authoritative PR software validation (TS, ESLint, unit/security/PIAM, PG17 migrations/RLS/acceptance/SCME, build:all, Docker dry-runs; zero deploy authority)" \
  --repo-owner="beresdowds-afk" \
  --repo-name="CurriculumServer-" \
  --pull-request-pattern="^main$" \
  --comment-control="COMMENTS_ENABLED_FOR_EXTERNAL_CONTRIBUTORS_ONLY" \
  --build-config="deploy/cloud-build/validation.cloudbuild.yaml" \
  --service-account="${VALIDATION_SA}" \
  --substitutions="_PROJECT_ID=${PROJECT_ID},_REGION=${REGION},_TRIGGER_CONTEXT=pull_request,_VALIDATION_SCOPE=full"

# 2. Main Branch Post-Merge Validation Trigger (validation only; zero production deploy)
gcloud builds triggers create github \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --name="curriculum-main-validation" \
  --description="Authoritative main-branch software validation & build verification (zero deploy authority)" \
  --repo-owner="beresdowds-afk" \
  --repo-name="CurriculumServer-" \
  --branch-pattern="^main$" \
  --build-config="deploy/cloud-build/validation.cloudbuild.yaml" \
  --service-account="${VALIDATION_SA}" \
  --substitutions="_PROJECT_ID=${PROJECT_ID},_REGION=${REGION},_TRIGGER_CONTEXT=main_branch,_VALIDATION_SCOPE=full"

# 3. Manual Validation Trigger (full or scoped validation on any reviewed branch/commit)
gcloud builds triggers create manual \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --name="curriculum-manual-validation" \
  --description="Controlled manual software validation supporting full or scoped validation (zero deploy authority)" \
  --repo="https://github.com/beresdowds-afk/CurriculumServer-" \
  --repo-type="GITHUB" \
  --branch="main" \
  --build-config="deploy/cloud-build/validation.cloudbuild.yaml" \
  --service-account="${VALIDATION_SA}" \
  --substitutions="_PROJECT_ID=${PROJECT_ID},_REGION=${REGION},_TRIGGER_CONTEXT=manual,_VALIDATION_SCOPE=full"
```

### 6.3 Live End-to-End Verification Sequence (Operator Executed)

1. **Create Feature Branch & Pull Request (never push directly to `main`):**
   ```bash
   git checkout -b feat/cloud-build-validation-migration
   git add deploy/cloud-build/validation.cloudbuild.yaml \
     deploy/cloud-build/validation-triggers.yaml \
     scripts/cloudbuild/validationHelpers.ts \
     server/verification/cloudBuildValidationPipeline.test.ts \
     docs/infrastructure/CLOUD_BUILD_VALIDATION_MIGRATION.md
   git commit -m "ci(cloud-build): establish Cloud Build as authoritative software validation engine (Assignment 1)"
   git push -u origin feat/cloud-build-validation-migration
   ```
2. **Verify PR Trigger:** Open a PR targeting `main` and confirm `curriculum-pr-validation` executes under `cloudbuild-governance-sa`, passes all 10 steps, and emits `CLOUD_BUILD_VALIDATION_REPORT` with `"status": "PASS"` and `"productionDeploymentAuthority": false`.
3. **Verify Manual Trigger:** Run `gcloud builds triggers run curriculum-manual-validation --project=curious-subject-477114-e4 --region=europe-west1 --branch=feat/cloud-build-validation-migration` and confirm clean completion.
4. **Verify Main Branch Trigger:** After human PR review and merge into `main`, confirm `curriculum-main-validation` executes cleanly on the merged commit SHA and confirm zero Cloud Run revisions were deployed by the validation pipeline.
5. **Preserve Rollback:** Keep all 8 `.github/workflows/*.yml` files intact until post-merge Cloud Build validation reliability is confirmed over multiple commits.
