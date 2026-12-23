# Cloud Build Application Deployment Migration (Assignment 2)

**Project:** Curriculum Server  
**GitHub Repository:** `beresdowds-afk/CurriculumServer-` (approved production branch: `main`)  
**GCP Project:** `curious-subject-477114-e4` (Project Number: `797788066041`)  
**GCP Region:** `europe-west1`  
**Artifact Registry Repository:** `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry`  
**Authoritative Build & Deployment Engine:** Google Cloud Build  
**GitHub Role:** Source-code repository and version-control system (VCS) only *(all 8 legacy `.github/workflows/*.yml` files and `server/csiime/githubActionsAdapter.ts` are permanently retired and deleted; zero GitHub Actions rollback path exists)*

---

## 1. Migration Matrix (Required Completion Summary)

| Original GitHub Workflow | New Cloud Build Configuration | Existing Service Identity Reused | Target Cloud Run Service (Runtime SA Preserved) | Validation Status | Deployment Verification Evidence | Remaining GitHub Actions Dependencies |
| --- | --- | --- | --- | --- | --- | --- |
| `.github/workflows/deploy-curriculum-server.yml` | `deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml` (trigger: `curriculum-server-deploy`) | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | `curriculum-server` (`cs-frontend-runtime@...`, `ingress: all`, domains `curriculumserver.com.ng` / `www.curriculumserver.com.ng` untouched) | **PASS (local)** — TypeScript strict-null, ESLint 0 warnings, shell governance (18/18, 0 drift), separation tests, landing-page tests, isolated `build:server` + `build:server:runtime`, local `/healthz` smoke, governance suite. | Local bundle, runtime smoke, and CLI audit report verified (`CLOUD_BUILD_DEPLOYMENT_AUDIT_RECORD`). **Live GCP trigger & controlled dry-run/cutover pending operator `gcloud` execution** (sandbox has no live GCP/Docker access). | **None — workflow permanently retired and deleted** (enforced by `scripts/governance/verify-cicd-authority.ts`). |
| `.github/workflows/deploy-curriculum-flow.yml` | `deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml` (trigger: `curriculum-flow-deploy`) | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | `curriculum-flow` (`cf-frontend-runtime@...`, `ingress: all`, domains `curriculumflow.com.ng` / `www.curriculumflow.com.ng` untouched) | **PASS (local)** — TypeScript strict-null, ESLint 0 warnings, shell governance, separation tests, landing-page tests, isolated `build:flow` + `build:flow:runtime`, local `/healthz` smoke, governance suite. | Local bundle, runtime smoke, and CLI audit report verified (`CLOUD_BUILD_DEPLOYMENT_AUDIT_RECORD`). **Live GCP trigger & controlled dry-run/cutover pending operator `gcloud` execution.** | **None — workflow permanently retired and deleted** (enforced by `scripts/governance/verify-cicd-authority.ts`). |
| `.github/workflows/deploy-unified-backend.yml` | `deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml` (trigger: `unified-backend-deploy`) | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | `unified-backend` (`backend-runtime@...`, `ingress: internal`, API-only, existing env vars & Secret Manager mounts preserved) | **PASS (local)** — TypeScript strict-null, ESLint 0 warnings, static migrations, shell governance, backend unit/security/persistence/PG17 tests, isolated `build:backend` (`dist/server.cjs`), live local `/healthz` + `/api/health` + `/` API-only smoke test, governance suite. | Local bundle, API-only runtime smoke, env/secret preservation checks, and CLI audit report verified. **Live GCP trigger & controlled dry-run/cutover pending operator `gcloud` execution.** | **None — workflow permanently retired and deleted** (enforced by `scripts/governance/verify-cicd-authority.ts`). |
| `.github/workflows/deploy-curriculum-scme.yml` | `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` (trigger: `curriculum-scme-deploy`) | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | `curriculum-scme` (`scme-runtime@...`, `--ingress=internal`, `--no-allow-unauthenticated`, canonical AR `curriculum-registry/curriculum-scme`, 4 source-verified Secret Manager bindings + KMS env var) | **PASS (local)** — TypeScript strict-null, ESLint 0 warnings, static migrations, shell governance, SCME manifest invariants, SCME extraction/security/outbox unit tests, isolated `build:scme` (`dist/scme/server.cjs`), governance suite. *(Ephemeral PG17 outbox integration runs in Cloud Build Step 2b.)* | Local bundle, SCME ingress/no-unauth IAM verifier, cross-service isolation verifier, and CLI audit report verified. **Live GCP trigger & controlled dry-run/cutover pending operator `gcloud` execution.** | **None — workflow permanently retired and deleted** (enforced by `scripts/governance/verify-cicd-authority.ts`). |

> **Resource Distinction Preserved:** Obsolete/misnamed services (`curriculumflow`), out-of-scope Cloud Run workloads (`curriculum-provisioning-agent` — explicitly excluded from Stage 4–5 packaging, `curriculum-billing-payments`, `curriculum-payment-provider-provisioner`), and Secret Manager resource management remain separated from application deployment triggers. See `docs/infrastructure/AUTHORITATIVE_DEPLOYMENT_CATALOGUE.md`.

---

## 2. Deliverable Artifacts

| Deliverable | File(s) | Responsibility |
| --- | --- | --- |
| **1. Four Application Cloud Build Configurations** | `deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml`<br>`deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml`<br>`deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml`<br>`deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` | Full 7-stage build, Assignment 1 validation, pre-deploy snapshot, immutable `@sha256:` Artifact Registry publishing, Cloud Run deployment preserving runtime SA/env/secrets, health & cross-service isolation verification, and JSON audit emission. Root `cloudbuild.yaml` also updated for `curriculum-scme` parity. |
| **2. Build & Deployment Trigger Spec** | `deploy/cloud-build/deployment-triggers.yaml` | Declarative routine trigger definitions (`curriculum-server-deploy`, `curriculum-flow-deploy`, `unified-backend-deploy`, `curriculum-scme-deploy`) on `main` (automatic after validation per Decision 2; zero PR access), path scoping, canonical Developer Connect link (`curriculumserver-github`/`curriculumserver-repo`), and reused `curriculum-ci-deployer`. |
| **3–6. Governance, Verification & Audit Helper** | `scripts/cloudbuild/deploymentHelpers.ts` | Strictly typed TypeScript library & CLI enforcing deployer-vs-runtime SA separation, PR/branch gates, `@sha256:` digest immutability, env/Secret Manager preservation diffs, `unified-backend` & `curriculum-scme` internal ingress enforcement, sibling isolation, SCME zero-`allUsers` IAM verification, and `CLOUD_BUILD_DEPLOYMENT_AUDIT_RECORD` JSON logging. |
| **7. Automated Governance & Unit Tests** | `server/verification/cloudBuildDeploymentPipeline.test.ts` | Independently validates all 4 pipelines, triggers, boundary enforcement, config preservation, isolation, SCME IAM restrictions, CLI audit emission, and permanent retirement of legacy GitHub Actions workflows. |
| **8–9. Authoritative Catalogue & Runbook** | `docs/infrastructure/AUTHORITATIVE_DEPLOYMENT_CATALOGUE.md`, `docs/infrastructure/CLOUD_BUILD_DEPLOYMENT_MIGRATION.md` | Single authoritative deployment catalogue (with live GCP reconciliation & Stage 5 prerequisites) plus this migration runbook. |

---

## 3. Service Identity & IAM Reuse Assessment (Zero New Service Accounts)

No new GCP service account is created. Every required role is satisfied by reusing existing verified identities from `docs/infrastructure/IAM_PERMISSION_MATRIX.md` and `server/security/identityAndWifGovernance.ts`:

| Role Category | Reused Existing Service Account | Required Minimum IAM Scope | Explicitly Prohibited |
| --- | --- | --- | --- |
| **Build & Deployment Execution Identity (Assignment 2)** | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | 1. `roles/artifactregistry.writer` on `projects/curious-subject-477114-e4/locations/europe-west1/repositories/curriculum-registry`<br>2. `roles/run.developer` on `{curriculum-server, curriculum-flow, unified-backend, curriculum-scme}`<br>3. `roles/iam.serviceAccountUser` on `{cs-frontend-runtime, cf-frontend-runtime, backend-runtime, scme-runtime}`<br>4. `roles/logging.logWriter` (for Cloud Build `CLOUD_LOGGING_ONLY` — verify on preflight; grant only this single telemetry role if absent) | `roles/owner`, `roles/editor`, `roles/iam.securityAdmin`, `roles/secretmanager.admin`, `roles/cloudkms.admin`, attachment as any Cloud Run runtime SA, execution on pull requests. |
| **PR / Software Validation Identity (Assignment 1)** | `scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com` *(replaces nonexistent `cloudbuild-governance-sa`, subject to Stage 5 resource-level IAM verification)* | Verified project roles: `roles/logging.logWriter`, `roles/storage.objectViewer` only | All Cloud Run deploy, Artifact Registry write, and Secret Manager permissions. Blocked fail-closed in all Assignment 2 pipelines. |
| **Runtime: `curriculum-server`** | `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | `roles/logging.logWriter`, `roles/monitoring.metricWriter` only | Never reused as build/deploy SA; never replaced by `curriculum-ci-deployer` or `vertex-express`. |
| **Runtime: `curriculum-flow`** | `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | `roles/logging.logWriter`, `roles/monitoring.metricWriter` only | Never reused as build/deploy SA; never replaced by `curriculum-ci-deployer`. |
| **Runtime: `unified-backend`** | `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Preserved resource-scoped Supabase runtime secret, KMS audit signer, GCS bucket, SCME `run.invoker`, Gemini SA impersonation | Never reused as build/deploy SA; never given `curriculum-postgres-migration-url` or SCME master key. |
| **Runtime: `curriculum-scme`** | `scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Preserved resource-scoped Supabase runtime secret, SCME KMS master key, scoped `scme-*` secrets | Never reused as build/deploy SA; never exposed externally or unauthenticated (`allUsers`/`allAuthenticatedUsers` forbidden). |

---

## 4. Routine vs. Privileged Approval Policy (Decision 2 — Stage 4 Reconciled)

1. **Routine Shared-Platform Application Automation:** The four routine application triggers in `deploy/cloud-build/deployment-triggers.yaml` (`curriculum-server-deploy`, `curriculum-flow-deploy`, `unified-backend-deploy`, `curriculum-scme-deploy`) deploy automatically on push to `main` after successful validation (no blanket `approvalRequired: true`). Mandatory human approval (`approvalConfig.approvalRequired: true`) remains strictly enforced on all privileged/CS-IIME/PIAM/PostgreSQL/destructive triggers in `deploy/cloud-build/privileged-execution-triggers.yaml` and on all standalone school-instance provisioning.
2. **Pull-Request Isolation:** Zero pull-request triggers point to `deploy/cloud-build/deploy-*.cloudbuild.yaml`, and Step 1 + `deploymentHelpers.ts assert-deploy-boundary` fail closed if `_TRIGGER_CONTEXT=pull_request` or if the active SA is not `curriculum-ci-deployer`.
3. **Fail-Closed Dry-Run Default:** Every `deploy-*.cloudbuild.yaml` sets `_EXECUTE_DEPLOY: 'false'` by default so any ad-hoc `gcloud builds submit` or non-production verification runs validation + Docker build only without pushing images or mutating Cloud Run unless `_EXECUTE_DEPLOY=true` is explicitly supplied by an approved production trigger on `main`.

---

## 5. Operator Live Preflight, Trigger Registration & Controlled Verification Runbook

Because the AI Studio workspace has no live `gcloud` or Docker daemon access, run the following commands from an authorized operator shell after merging/reviewing via a dedicated feature branch and PR:

### 5.1 Read-Only Live Preflight Audit
```bash
PROJECT_ID="curious-subject-477114-e4"
REGION="europe-west1"

# 1. Inspect existing Cloud Run services (confirm actual names, runtime SAs, ingress, revisions)
gcloud run services list --project="${PROJECT_ID}" --region="${REGION}" \
  --format='table(metadata.name,status.latestReadyRevisionName,spec.template.spec.serviceAccountName,metadata.annotations["run.googleapis.com/ingress"])'

# 2. Inspect existing Artifact Registry repository and immutability posture
gcloud artifacts repositories describe curriculum-registry \
  --project="${PROJECT_ID}" --location="${REGION}"

# 3. Verify curriculum-ci-deployer IAM bindings (confirm roles/logging.logWriter is present for Cloud Build)
gcloud projects get-iam-policy "${PROJECT_ID}" \
  --flatten='bindings[].members' \
  --filter='bindings.members:curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com' \
  --format='table(bindings.role,bindings.members)'

# 4. Inspect existing Cloud Build triggers before registering Assignment 2 triggers
gcloud builds triggers list --project="${PROJECT_ID}" --region="${REGION}" \
  --format='table(name,disabled,filename,serviceAccount,approvalConfig.approvalRequired)'
```

*(If `curriculum-ci-deployer` does not yet hold `roles/logging.logWriter`, grant ONLY `roles/logging.logWriter` — do not grant any broad project role.)*

### 5.2 Register the Four Routine Production Deployment Triggers (Stage C)
Reuse the canonical Developer Connect repository link (`curriculumserver-github` / `curriculumserver-repo`) in `europe-west1`:

```bash
PROJECT_ID="curious-subject-477114-e4"
REGION="europe-west1"
DEPLOYER_SA="projects/${PROJECT_ID}/serviceAccounts/curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com"
REPO_LINK="projects/${PROJECT_ID}/locations/${REGION}/connections/curriculumserver-github/gitRepositoryLinks/curriculumserver-repo"

# 1. curriculum-server
gcloud builds triggers create github \
  --project="${PROJECT_ID}" --region="${REGION}" \
  --name="curriculum-server-deploy" \
  --repository="${REPO_LINK}" \
  --branch-pattern="^main$" \
  --build-config="deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml" \
  --service-account="${DEPLOYER_SA}" \
  --included-files="apps/curriculum-server/**,server/security/frontendBackendProxy.ts,vite.server.config.ts,src/**,packages/**,public/**,package.json,package-lock.json,tsconfig.json,.dockerignore,deploy/cloud-run/curriculum-server-service.yaml,deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml,scripts/cloudbuild/deploymentHelpers.ts" \
  --ignored-files="src/db/**,docs/**" \
  --substitutions="_EXECUTE_DEPLOY=true,_TRIGGER_CONTEXT=main_branch"

# 2. curriculum-flow
gcloud builds triggers create github \
  --project="${PROJECT_ID}" --region="${REGION}" \
  --name="curriculum-flow-deploy" \
  --repository="${REPO_LINK}" \
  --branch-pattern="^main$" \
  --build-config="deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml" \
  --service-account="${DEPLOYER_SA}" \
  --included-files="apps/curriculum-flow/**,server/security/frontendBackendProxy.ts,vite.flow.config.ts,src/**,packages/**,public/**,package.json,package-lock.json,tsconfig.json,.dockerignore,deploy/cloud-run/curriculum-flow-service.yaml,deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml,scripts/cloudbuild/deploymentHelpers.ts" \
  --ignored-files="src/db/**,docs/**" \
  --substitutions="_EXECUTE_DEPLOY=true,_TRIGGER_CONTEXT=main_branch"

# 3. unified-backend
gcloud builds triggers create github \
  --project="${PROJECT_ID}" --region="${REGION}" \
  --name="unified-backend-deploy" \
  --repository="${REPO_LINK}" \
  --branch-pattern="^main$" \
  --build-config="deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml" \
  --service-account="${DEPLOYER_SA}" \
  --included-files="server.ts,server/**,apps/unified-backend/**,packages/**,src/db/**,src/data/**,src/services/**,src/types.ts,scripts/verify-migrations-static.ts,scripts/cloudbuild/deploymentHelpers.ts,package.json,package-lock.json,tsconfig.json,.dockerignore,deploy/cloud-run/unified-backend-service.yaml,deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml" \
  --ignored-files="docs/**" \
  --substitutions="_EXECUTE_DEPLOY=true,_TRIGGER_CONTEXT=main_branch"

# 4. curriculum-scme
gcloud builds triggers create github \
  --project="${PROJECT_ID}" --region="${REGION}" \
  --name="curriculum-scme-deploy" \
  --repository="${REPO_LINK}" \
  --branch-pattern="^main$" \
  --build-config="deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml" \
  --service-account="${DEPLOYER_SA}" \
  --included-files="apps/scme/**,server/scme/**,server/authorization/**,server/db/**,server/paymentProviderProvisioning.ts,server/storageAndDatabaseManager.ts,server/tenantTokenService.ts,packages/**,src/db/migrations/**,src/services/tamperEvidentAuditService.ts,scripts/verify-migrations-static.ts,scripts/cloudbuild/validationHelpers.ts,scripts/cloudbuild/deploymentHelpers.ts,package.json,package-lock.json,tsconfig.json,.dockerignore,deploy/cloud-run/curriculum-scme-service.yaml,deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml" \
  --ignored-files="docs/**" \
  --substitutions="_EXECUTE_DEPLOY=true,_TRIGGER_CONTEXT=main_branch"
```

### 5.3 Controlled Non-Production Dry-Run Verification (Zero Production Mutation)
Before authorizing a live production deployment, validate each pipeline end-to-end on the feature branch with `_EXECUTE_DEPLOY=false,_ALLOW_NON_MAIN_DRY_RUN=true` (builds Dockerfile, runs full Assignment 1 validation & PG17 SCME outbox tests, emits `CLOUD_BUILD_DEPLOYMENT_AUDIT_RECORD`, pushes nothing, deploys nothing):

```bash
COMMIT_SHA="$(git rev-parse HEAD)"
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
for APP in curriculum-server curriculum-flow unified-backend curriculum-scme; do
  gcloud builds submit . \
    --project="curious-subject-477114-e4" \
    --region="europe-west1" \
    --service-account="projects/curious-subject-477114-e4/serviceAccounts/curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com" \
    --config="deploy/cloud-build/deploy-${APP}.cloudbuild.yaml" \
    --substitutions="_EXECUTE_DEPLOY=false,_ALLOW_NON_MAIN_DRY_RUN=true,_TRIGGER_CONTEXT=manual,_COMMIT_SHA_OVERRIDE=${COMMIT_SHA}"
done
```

---

## 6. Rollback Procedures

1. **Instant Cloud Run Revision Traffic Rollback (Fastest — <30 seconds, zero rebuild):**
   Every `CLOUD_BUILD_DEPLOYMENT_AUDIT_RECORD` logs `previousRevision` and `immutableImageDigest`. Route 100% traffic back immediately:
   ```bash
   gcloud run services update-traffic "<SERVICE_NAME>" \
     --project="curious-subject-477114-e4" \
     --region="europe-west1" \
     --to-revisions="<PREVIOUS_REVISION>=100"
   ```
2. **Immutable Digest Re-Deploy Rollback:**
   Redeploy the last known-good immutable `@sha256:` digest directly (preserving runtime SA, env vars, Secret Manager bindings, and SCME internal ingress):
   ```bash
   gcloud run deploy "<SERVICE_NAME>" \
     --project="curious-subject-477114-e4" \
     --region="europe-west1" \
     --image="europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/<SERVICE_NAME>@sha256:<LAST_GOOD_SHA256>" \
     --service-account="<CANONICAL_RUNTIME_SA>" \
     --platform=managed
   ```
   *(For `curriculum-scme`, include `--ingress=internal --no-allow-unauthenticated`.)*
3. **Pipeline / Trigger Rollback:**
   - Disable the affected routine Cloud Build trigger (`curriculum-server-deploy`, `curriculum-flow-deploy`, `unified-backend-deploy`, or `curriculum-scme-deploy`) via `gcloud builds triggers update ... --disabled`.
   - Roll back application revisions exclusively via Cloud Run revision traffic splitting or immutable `@sha256:` Artifact Registry digest redeployment in Google Cloud Build. Legacy `.github/workflows/deploy-*.yml` files are permanently retired and deleted and must never be recreated.
