# Cloud Build Source Provenance and Identity Governance

**Sole CI/CD Authority:** Google Cloud Build (`curious-subject-477114-e4`, region `europe-west1`)  
**GitHub Actions Workflows:** `0` (verified by `npm run verify:cicd-authority`)  
**Repository:** `beresdowds-afk/CurriculumServer-` (`main`)

---

## 1. Vulnerability Remediated: Manual `main_branch` Impersonation

### Defect Found (Before Remediation)
All four deployment pipelines (`deploy-curriculum-server.cloudbuild.yaml`, `deploy-curriculum-flow.cloudbuild.yaml`, `deploy-unified-backend.cloudbuild.yaml`, `deploy-curriculum-scme.cloudbuild.yaml`) previously:
- Defaulted `_TRIGGER_CONTEXT: main_branch` (allowing ad-hoc `gcloud builds submit` to impersonate a push-to-`main` trigger).
- Defaulted `_APPROVAL_REF: CLOUD_BUILD_NATIVE_APPROVAL`.
- Computed `RESOLVED_SHA="${CB_COMMIT_SHA:-${CB_COMMIT_SHA_OVERRIDE}}"` (accepting arbitrary caller-supplied SHAs even when claiming `main_branch`).
- Defaulted `BRANCH="${CB_BRANCH_NAME:-main}"` (silently claiming branch `main` when `$BRANCH_NAME` was empty).
- Performed no `git rev-parse HEAD`, `git status --porcelain`, or `origin/main` ancestry validation.

### Remediation Applied
1. All four deploy Cloud Build YAMLs now default to:
   - `_TRIGGER_CONTEXT: manual`
   - `_EXECUTE_DEPLOY: 'false'`
   - `_MANUAL_DEPLOY_APPROVED: 'false'`
   - `_APPROVAL_REF: UNSET`
2. Trigger specification (`deploy/cloud-build/deployment-triggers.yaml`) explicitly supplies `_TRIGGER_CONTEXT: main_branch` for automated push-to-`main` triggers.
3. Step 1 (`verify-source-identity-and-tag-immutability`) in all four pipelines now enforces:
   - `main_branch`: requires native 40-hex `$COMMIT_SHA` (no override fallback), rejects disagreeing `_COMMIT_SHA_OVERRIDE`, requires exact native `$BRANCH_NAME == main`.
   - `manual`: rejects disagreeing `$COMMIT_SHA` and `_COMMIT_SHA_OVERRIDE`; requires full 40-hex SHA; for `_EXECUTE_DEPLOY=true` requires explicit `BRANCH_NAME=main`, `_MANUAL_DEPLOY_APPROVED=true`, and an explicit non-default `_APPROVAL_REF` (never `UNSET` or `CLOUD_BUILD_NATIVE_APPROVAL`).
   - Whenever `.git` is present: checks `git rev-parse HEAD == RESOLVED_SHA`, empty `git status --porcelain`, and (for live deploys when `origin/main` ref exists) `git merge-base --is-ancestor RESOLVED_SHA refs/remotes/origin/main`.
4. `scripts/cloudbuild/deploymentHelpers.ts` exports `verifySourceProvenance()`, extends `assertDeploymentExecutionBoundary()`, and exposes CLI subcommand `verify-source-provenance` (tested in `server/verification/cloudBuildDeploymentPipeline.test.ts`).

---

## 2. Least-Privilege Identity & IAM Matrix

| Service Account | Role | Allowed Scope | Forbidden Uses | Live IAM Verification |
|---|---|---|---|---|
| `scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com` | PR / validation builds | Validation-only triggers (`validation.cloudbuild.yaml`) | Zero deploy authority, zero Secret Manager access | `NOT VERIFIED` |
| `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | Cloud Build deployer | `roles/artifactregistry.writer` on `curriculum-registry`; `roles/run.developer` on the 4 services; `roles/iam.serviceAccountUser` on the 4 runtime SAs; `roles/logging.logWriter` | Never a Cloud Run runtime SA | `NOT VERIFIED` |
| `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Cloud Run runtime | `curriculum-server` only | Never a Cloud Build deployer | `NOT VERIFIED` |
| `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Cloud Run runtime | `curriculum-flow` only | Never a Cloud Build deployer | `NOT VERIFIED` |
| `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Cloud Run runtime | `unified-backend` only (`ingress: internal`) | Never a Cloud Build deployer | `NOT VERIFIED` |
| `scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Cloud Run runtime | `curriculum-scme` only (`ingress: internal`, `--no-allow-unauthenticated`) | Never a Cloud Build deployer | `NOT VERIFIED` |
| `vertex-express@...`, default Compute SA, legacy Cloud Build SA | Forbidden | None | Prohibited in all validation & deploy pipelines | Enforced in repo (`PASS`) |

---

## 3. Workspace Source Provenance Limitation

The inspected workspace (`/app/applet`) does **not** contain `.git` metadata. Therefore:
- Current branch name, HEAD commit SHA, working-tree cleanliness, and reachability from `origin/main` are **NOT VERIFIED** inside this environment.
- Live Cloud Build submissions MUST execute from a verified, clean Git checkout of `beresdowds-afk/CurriculumServer-` on `main` (or via native GitHub push-to-`main` Cloud Build triggers).
