# Authorized Deployment Execution Paths & Service Account Governance

**Project**: `curious-subject-477114-e4`  
**Region**: `europe-west1`  
**Repository**: `beresdowds-afk/CurriculumServer-`

---

## 1. Canonical Public Production Destinations

| Public Domain | Target Cloud Run Service | Application Identity | Runtime Bundle |
|---|---|---|---|
| `https://curriculumserver.com.ng` | `curriculum-server` | `curriculum_server` | `dist/server-app` + `dist/server-runtime/index.cjs` |
| `https://www.curriculumserver.com.ng` | `curriculum-server` | `curriculum_server` | `dist/server-app` + `dist/server-runtime/index.cjs` |
| `https://curriculumflow.com.ng` | `curriculum-flow` | `curriculum_flow` | `dist/flow-app` + `dist/flow-runtime/index.cjs` |
| `https://www.curriculumflow.com.ng` | `curriculum-flow` | `curriculum_flow` | `dist/flow-app` + `dist/flow-runtime/index.cjs` |
| `https://<tenant>.curriculumflow.com.ng` | `curriculum-flow` | `curriculum_flow` (`instance_homepage` mode) | `dist/flow-app` + `dist/flow-runtime/index.cjs` |

---

## 2. Authorized Execution Paths & Anti-Race Rules

| Execution Path | Trigger Mode | Deployer Identity | Scope |
|---|---|---|---|
| `.github/workflows/deploy-curriculum-server.yml` | Primary automated (`push` on `main` with path filters, or `workflow_dispatch`) | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` via WIF (`projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/providers/github-actions-provider`) | Builds, pushes, deploys, and verifies **only** `curriculum-server` using immutable `@sha256:` image digest. |
| `.github/workflows/deploy-curriculum-flow.yml` | Primary automated (`push` on `main` with path filters, or `workflow_dispatch`) | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` via WIF | Builds, pushes, deploys, and verifies **only** `curriculum-flow` using immutable `@sha256:` image digest. |
| `cloudbuild.yaml` | Secondary manual / emergency only (`gcloud builds submit` or manual trigger) | Dedicated Cloud Build deployer service account configured on the manual invocation | Fail-closed (`_DEPLOY_TARGET=UNSET`). Requires explicit `_DEPLOY_TARGET=curriculum-server`, `_DEPLOY_TARGET=curriculum-flow`, or `_DEPLOY_TARGET=both` with `_COORDINATED_BOTH_APPROVAL=CONFIRMED_COORDINATED_DEPLOY`. |

### Anti-Race Guarantees
1. **GitHub Actions Concurrency**: Each workflow declares an independent `concurrency` group (`deploy-curriculum-server-${{ github.ref }}` and `deploy-curriculum-flow-${{ github.ref }}`) with `cancel-in-progress: false`.
2. **Cloud Build Fail-Closed Default**: `cloudbuild.yaml` defaults `_DEPLOY_TARGET` to `UNSET` so any accidental push trigger fails immediately before building or deploying. Do **not** enable automatic push-to-`main` Cloud Build triggers while GitHub Actions deployment workflows are active on `main`.
3. **Immutable Image References**: `:latest` is banned across Dockerfiles, GitHub Actions, and `cloudbuild.yaml`. All deployments resolve and deploy immutable Artifact Registry `@sha256:...` digests tagged by `$COMMIT_SHA` / `$GITHUB_SHA`.

---

## 3. Preserved Runtime Service Accounts

Per `deploy/provision-curriculum-gcp-foundation.sh`, live Cloud Run runtime service accounts are preserved without modification by CI/CD deployments:
- `curriculum-server` → `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com`
- `curriculum-flow` → `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`

> Note: `deploy/cloud-run/curriculum-server-service.yaml` and `deploy/cloud-run/curriculum-flow-service.yaml` are reference Knative specs and must not be applied directly without confirming runtime `serviceAccountName` alignment and obtaining explicit approval.

---

## 4. Verification Command (Read-Only)

```bash
bash scripts/verify-gcp-domain-separation.sh
```
