# WP6 Cloud Build Governance Report

- **Repository**: `beresdowds-afk/CurriculumServer-`
- **GCP Project & Region**: `curious-subject-477114-e4` (`europe-west1`)
- **Authoritative Pipeline File**: `cloudbuild.yaml`
- **GitHub Backend Workflow**: `.github/workflows/deploy-unified-backend.yml` (preserved intact and gated pending live Cloud Build trigger cutover)

---

## 1. Unified Backend Governance Added to `cloudbuild.yaml`

WP6 extended `cloudbuild.yaml` to govern `_DEPLOY_TARGET=unified-backend` with the same fail-closed controls already enforced for `curriculum-server` and `curriculum-flow`:

| Governance Control | Implementation in `cloudbuild.yaml` |
|---|---|
| Fail-closed default target | `_DEPLOY_TARGET: UNSET` preserved — rejects any run without explicit `curriculum-server`, `curriculum-flow`, or `unified-backend` |
| Backend service & runtime SA | `_BACKEND_SERVICE: unified-backend`, `_BACKEND_RUNTIME_SA: backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| Privileged / deployer SA rejection | Step 1 (`validate-deploy-target`) explicitly fails if `_BACKEND_RUNTIME_SA` is empty, matches `vertex-express`, or matches `curriculum-ci-deployer` |
| Immutable commit tag conflict guard | Step 1 checks Artifact Registry tags for `_BACKEND_SERVICE` and aborts on `IMMUTABLE_COMMIT_TAG_CONFLICT` |
| Pre-build quality & security gates | Step 2 (`verify-types-and-separation-tests`) runs `npm run typecheck`, `npm run lint:eslint`, and for `unified-backend` runs `npm run test:migrations:static` + `p3SecurityIntegrity.test.ts`, `releasePipelineGovernance.test.ts`, `wp5PersistenceAndHttpErrors.test.ts`, and `wp6DurablePersistence.test.ts` |
| Immutable image digest build | Step 3 (`build-and-push-requested-images`) builds `apps/unified-backend/Dockerfile`, pushes `${_AR_REPO}/${_BACKEND_SERVICE}:${COMMIT_SHA}`, and captures immutable `@sha256:` digest |
| Controlled Cloud Run deploy & verification | Step 4 (`deploy-and-verify-requested-services`) deploys by immutable digest with `--service-account="${_BACKEND_RUNTIME_SA}"`, verifies deployed digest and runtime SA, probes `/healthz`, `/api/health`, and `/` (requiring `"mode":"api_only"` and rejecting `<html`), verifies sibling services (`curriculum-server`, `curriculum-flow`) did not change revisions, and emits `DEPLOYMENT_AUDIT_RECORD` |

---

## 2. Container & `.dockerignore` Hygiene Audit

All 5 Dockerfiles and `.dockerignore` were audited and validated via automated governance tests in `server/releasePipelineGovernance.test.ts`:

- **`.dockerignore` Hardening**:
  - Excluded `public/assets/aistudio` (removing 35+ internal AI Studio prompt text attachments from Vite frontend container build contexts).
  - Excluded `**/*.test.ts`, `**/*.test.tsx`, `**/*.spec.ts`, `**/*.spec.tsx`, `artifacts`, `test-results`, `*.tgz`, `.DS_Store`, and `Thumbs.db`.
  - Explicitly retained `server/serverAuditLedgerTests.ts` and `server/serverAcademicPersistenceTests.ts` because `server.ts` imports them at runtime.
  - Verified zero references to `assets/aistudio` or `*.test.ts` in production source code.
- **Dockerfile Allowlist Audit (All 5 Services)**:
  - `apps/unified-backend/Dockerfile`: explicit `COPY` allowlists, `npm ci --omit=dev`, `USER node` — PASS.
  - `apps/curriculum-server/Dockerfile`: explicit `COPY` allowlists, `npm ci --omit=dev`, `USER node` — PASS.
  - `apps/curriculum-flow/Dockerfile`: explicit `COPY` allowlists, `npm ci --omit=dev`, `USER node` — PASS.
  - `apps/billing-payments/Dockerfile`: explicit `COPY` allowlists, `npm ci --omit=dev`, `USER node` — PASS.
  - `apps/payment-provider-provisioner/Dockerfile`: explicit `COPY` allowlists, `npm ci --omit=dev`, `USER node` — PASS.

---

## 3. Automated Governance Test Evidence

- `server/releasePipelineGovernance.test.ts`: **`10/10 PASS`** (including newly added WP6 tests for `.dockerignore`/Dockerfile hygiene and `cloudbuild.yaml` `unified-backend` governance).

---

## 4. Cutover Boundary & Live Operator Steps Required

- **Not Executed Here**: No GCP Cloud Build triggers, IAM bindings, Artifact Registry images, or Cloud Run revisions were created or modified, and `.github/workflows/deploy-unified-backend.yml` was intentionally NOT weakened or removed.
- **Live Operator Cutover Sequence (When Authorized)**:
  1. Provision a dedicated Cloud Build trigger in `curious-subject-477114-e4` (`europe-west1`) invoking `cloudbuild.yaml` with `_DEPLOY_TARGET=unified-backend` and approved tag/branch filter.
  2. Confirm Cloud Build service account has `roles/iam.serviceAccountUser` ONLY on `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` (never `vertex-express`).
  3. Execute a controlled staging/canary run via Cloud Build and verify `DEPLOYMENT_AUDIT_RECORD`, `/healthz`, `/api/health`, `/readyz`, and sibling-service revision immutability.
  4. Only after live Cloud Build verification passes, submit a separate PR transitioning `.github/workflows/deploy-unified-backend.yml` to validation-only if single-deployment-authority cutover is approved.
