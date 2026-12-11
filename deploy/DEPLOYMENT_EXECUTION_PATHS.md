# Authorized Deployment Execution Paths & Service Account Governance

**Project**: `curious-subject-477114-e4`  
**Region**: `europe-west1`  
**Repository**: `beresdowds-afk/CurriculumServer-`

---

## 1. Canonical Public & Backend Production Destinations

| Destination / Target | Target Cloud Run Service | Application Identity / Role | Runtime Bundle | Canonical Runtime Service Account |
|---|---|---|---|---|
| `https://curriculumserver.com.ng` (`www.`) | `curriculum-server` | `curriculum_server` (Control-plane frontend) | `dist/server-app` + `dist/server-runtime/index.cjs` | `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| `https://curriculumflow.com.ng` (`www.` + `<tenant>.`) | `curriculum-flow` | `curriculum_flow` (School-facing frontend) | `dist/flow-app` + `dist/flow-runtime/index.cjs` | `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| Unified Backend API & AI Gateway | `unified-backend` | `unified-backend` (API, PostgreSQL & Vertex AI) | `dist/server.cjs` + `src/db/migrations/` | `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |

---

## 2. Authorized Execution Paths & Anti-Race Rules

| Execution Path | Trigger Mode | Deployer Identity | Scope |
|---|---|---|---|
| `.github/workflows/deploy-curriculum-server.yml` | Primary automated (`pull_request` validate-only; `push` on `main` with Server path filters, or `workflow_dispatch` with optional `deploy_no_traffic` staged canary toggle) | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` via WIF (`projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/providers/github-actions-provider`) | Builds, pushes, deploys, and verifies **only** `curriculum-server` using immutable `@sha256:` image digest; enforces canonical `cs-frontend-runtime` runtime SA and rejects legacy `vertex-express` or `curriculum-ci-deployer`. |
| `.github/workflows/deploy-curriculum-flow.yml` | Primary automated (`pull_request` validate-only; `push` on `main` with Flow path filters, or `workflow_dispatch`) | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` via WIF | Builds, pushes, deploys, and verifies **only** `curriculum-flow` using immutable `@sha256:` image digest; preserves `cf-frontend-runtime` runtime SA. |
| `.github/workflows/deploy-unified-backend.yml` | Primary automated (`pull_request` validate-only; `push` on `main` with backend path filters, or `workflow_dispatch`) | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` via WIF | Builds, tests, pushes, deploys, and verifies **only** `unified-backend` using immutable `@sha256:` image digest; preserves `backend-runtime` runtime SA, env vars, and Secret Manager bindings. |
| `cloudbuild.yaml` | Secondary manual / emergency only (`gcloud builds submit` or manual trigger) | Dedicated Cloud Build deployer service account configured on the manual invocation | Fail-closed (`_DEPLOY_TARGET=UNSET`). Requires explicit `_DEPLOY_TARGET=curriculum-server`, `_DEPLOY_TARGET=curriculum-flow`, or `_DEPLOY_TARGET=both` with `_COORDINATED_BOTH_APPROVAL=CONFIRMED_COORDINATED_DEPLOY`. |

### Anti-Race Guarantees
1. **GitHub Actions Concurrency**: Each deployment workflow declares an independent `concurrency` group (`deploy-curriculum-server-${{ github.ref }}`, `deploy-curriculum-flow-${{ github.ref }}`, `deploy-unified-backend-${{ github.ref }}`) with `cancel-in-progress: false`.
2. **Cloud Build Fail-Closed Default**: `cloudbuild.yaml` defaults `_DEPLOY_TARGET` to `UNSET` so any accidental push trigger fails immediately before building or deploying. Do **not** enable automatic push-to-`main` Cloud Build triggers while GitHub Actions deployment workflows are active on `main`.
3. **Immutable Image References**: `:latest` is banned across Dockerfiles, GitHub Actions, and `cloudbuild.yaml`. All deployments resolve and deploy immutable Artifact Registry `@sha256:...` digests tagged by `$COMMIT_SHA` / `$GITHUB_SHA`.
4. **Runtime Identity Separation**: The CI deployer SA (`curriculum-ci-deployer`) is never assigned as a Cloud Run runtime service account, and legacy `vertex-express` is rejected as a deployment target for `curriculum-server`.

---

## 3. Required Least-Privilege IAM for `curriculum-ci-deployer`

- `roles/artifactregistry.writer` on Artifact Registry repository `europe-west1 / curriculum-registry`
- `roles/run.developer` on Cloud Run services `curriculum-server`, `curriculum-flow`, and `unified-backend` (note: `unified-backend` binding requires operator approval before first live deploy)
- `roles/iam.serviceAccountUser` on runtime service accounts `cs-frontend-runtime`, `cf-frontend-runtime`, and `backend-runtime` (note: `backend-runtime` `actAs` binding requires operator approval before first live deploy)
- `roles/iam.workloadIdentityUser` on `curriculum-ci-deployer` for `principalSet://iam.googleapis.com/projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/attribute.repository/beresdowds-afk/CurriculumServer-`

---

## 4. Controlled Cutover & Rollback (`curriculum-server` -> `cs-frontend-runtime`)

- **Staged canary option**: Dispatch `.github/workflows/deploy-curriculum-server.yml` with `deploy_no_traffic=true` first to create an unrouted revision running as `cs-frontend-runtime` without disrupting live traffic, inspect logs/revision SA, then shift traffic or run the standard deployment.
- **Pre-migration transition guard**: `snapshot_pre` records `before_cs_revision` and permits the controlled one-way transition from legacy `vertex-express` to canonical `cs-frontend-runtime` while blocking any unexpected service account.
- **Instant rollback & controlled eventual deprecation**: `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` is designated for controlled eventual deprecation (not a permanent general-purpose runtime identity), and **at least one impersonation service is already known to depend on it**. It must **not** be disabled, deleted, detached from remaining dependent workloads, or stripped of required permissions prematurely — preserving both instant rollback (`gcloud run services update-traffic curriculum-server --region=europe-west1 --to-revisions=<before_cs_revision>=100`) during cutover and operational continuity of known dependencies until separately approved migrations and final retirement approval complete.

---

## 5. Verification Command (Read-Only)

```bash
bash scripts/verify-gcp-domain-separation.sh
bash scripts/verify-csiime-governed-readiness.sh --mode=production
```
